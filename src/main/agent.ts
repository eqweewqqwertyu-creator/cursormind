import { screen } from 'electron';
import type { Rect } from '../shared/types';
import { sendCommand } from './overlay';
import { speak, createVoiceStream, type VoiceStreamHandle } from './tts';
import { captureScreen, cropShot } from './screenshot';
import { setTrayBusy } from './tray';
import { parsePointing } from './point-protocol';
import type { VlmLocator } from './vlm-locator';
import { getForeground, listDesktopIcons } from './helper-client';
import { parseLocateIntent, matchDesktopIcon, physicalRectToDip, foregroundRectToDip, formatDesktopAnswer } from './local-locate';
import { getRecentForeground, getRecentShot } from './screenPrefetch';
import { appendFileSync } from 'fs';
import * as path from 'path';

const logFile = path.join(__dirname, '..', '..', '.temp', 'hotkey.log');
function agentLog(msg: string): void {
  try { appendFileSync(logFile, '[agent] ' + msg + '\n'); } catch { /* 忽略 */ }
}

/** 指路/讲解回答：默认只出精灵气泡 + 语音，不弹提问面板（面板只在用户召唤时出现）。
 *  气泡承载 160 字，语音朗读全文；避免底部输入对话框与指路气泡同屏。 */
export function finalAnswer(text: string, opts?: { spoken?: boolean }): void {
  const t = (text || '').trim();
  if (!t) return;
  if (!opts?.spoken) speak(t); // LLM token 流已经边生成边播时不再重复合成
  sendCommand({ type: 'bubble', text: truncate(t, 160) });
}

interface ToolDef {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | ContentPart[] | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

interface ChatResponse {
  choices?: Array<{ message?: ChatMessage }>;
}

const SYSTEM_PROMPT = `你是"灵标"，一个教学型鼠标精灵助手。你有一双眼睛：每轮都会收到当前屏幕的截图（带尺寸标注），你能直接看图理解界面并给出坐标。

工作流程（重要）：
1. 先认真看你收到的截图，理解用户当前在哪个应用/界面、处于什么状态。
2. 用户想找屏幕上的某个功能/按钮/面板时：【必须先调用 locate(target)】让专职视觉模型给出精确边界框，精灵会飞过去圈住它。你负责判断"找什么、怎么讲"，坐标一律交给 locate——不要自己估坐标（你的坐标估计不稳定）。
3. locate 返回成功：你的回答只需补充"这是什么、下一步怎么操作"，不要再给坐标标签。
4. locate 返回 NOT_FOUND：如实用文字描述位置（"在屏幕左上角导航栏"等），若需要粗略指路，可在回复最末尾追加坐标标签 [POINT:x,y:标签]（坐标系 = 截图标签注明的像素尺寸）。
5. 闲聊或知识类问题：直接用 answer 回答，不指路。
6. 你只指路和讲解，绝不替用户点击或输入。教学为先：告诉用户"是什么、在哪、下一步点什么"。

连续引导（多步任务，重要）：
- 用户的请求往往需要多步操作才能完成（如"找到微信的设置界面"需要：双击图标 → 打开微信 → 点左下角设置）。
- 每次只指【当前这一步】。指完后在回复末尾明确告诉用户："完成后按 Ctrl+Alt+N 继续"。
- 每一步都要给出位置：先调 locate(target) 拿精确框。不要只给文字描述——用户需要看到框才知道点哪。
- 用户按 Ctrl+Alt+N 后，系统会重新截图并附上"[用户已完成上一步]"发给你。你要：
  a) 看最新截图确认上一步是否真的完成（用户可能点错了，如没完成就再指一遍纠正）；
  b) 完成了就继续指下一步；
  c) 看到目标已达成（如设置界面已打开），明确说"任务完成"，不再要求按 N。
- 每一步都基于【当前截图的真实状态】判断，不要死板依赖预设步骤：用户抄近路了就顺着来，点错了就纠正。

文风：简洁、像朋友提醒，不说教，不用 emoji。answer 的 text 控制在 80 字内，说要点。`;

export class Agent {
  private locator: VlmLocator;
  private apiKey: string;
  private baseUrl: string;
  private model: string;
  private history: ChatMessage[] = [];
  private tools: ToolDef[];
  /** 单任务模型：新一轮开始时取消上一轮 */
  private generation = 0;
  /** 快路径 seed 的 tool_call id 计数 */
  private fastSeq = 0;
  /** 本轮截图（工具执行时可复用） */
  private currentShot: Awaited<ReturnType<typeof captureScreen>> = null;
  /** 本轮是否真的调用过 locate（区分“纯问答”与“引导”） */
  private didLocate = false;
  /** 最近一次指路（flyTo/flyToPosition）的时间：Esc 停语音时据此保留指路环 */
  private lastGuideAt = 0;

  constructor(locator: VlmLocator) {
    this.locator = locator;
    this.apiKey = process.env.DEEPSEEK_API_KEY || '';
    this.baseUrl = process.env.DEEPSEEK_API_BASE || 'https://api.deepseek.com';
    // 视觉教学主脑可单独选模型：deepseek-flash 首 token 明显快于 vision-exp，且支持图像
    this.model = process.env.CURSORMIND_AGENT_MODEL || process.env.DEEPSEEK_MODEL || 'deepseek-flash';
    this.tools = buildTools();
  }

  get enabled(): boolean {
    return !!this.apiKey;
  }

  reset(): void {
    this.history = [];
    this.generation++; // 使旧循环失效
    this.currentShot = null;
    this.didLocate = false;
    this.lastGuideAt = 0;
  }

  /** 最近是否有仍然可见的指路目标（Esc 退场判断用） */
  hasActiveGuide(maxAgeMs = 60_000): boolean {
    return this.lastGuideAt > 0 && Date.now() - this.lastGuideAt < maxAgeMs;
  }

  private markGuide(): void {
    this.lastGuideAt = Date.now();
  }

  /** 作废在途 ReAct 循环，但保留对话历史（新问题/新路由接管时用） */
  abortInFlight(): void {
    this.generation++;
  }

  /** 引导循环中（连续引导会话进行时） */
  get inGuideSession(): boolean {
    return this.history.length > 0;
  }

  /** 连续引导：用户按 Ctrl+Alt+N，表示已完成上一步，继续指下一步 */
  async nextStep(): Promise<void> {
    // 先作废旧轮次（含还在途的快路径定位）：防止旧答案在新一步开始后才返回并播报
    this.generation++;
    if (!this.enabled) return;
    if (this.history.length === 0) {
      sendCommand({ type: 'bubble', text: '没有进行中的引导，先提问吧' });
      return;
    }
    // 不清历史（引导会话延续上下文），只取消可能在跑的旧轮次
    await this.run('[用户已完成上一步，按了 Ctrl+Alt+N] 请看最新截图：确认上一步是否完成，然后继续指下一步，或宣布任务完成。');
  }

  /**
   * P0 本地快路径：桌面图标 LVM。
   * 只处理明确「单目标在哪」的问法 + 前台是桌面；命中直接 flyTo + 话术 + seed，不调云端。
   * 未命中/非桌面返回 false，由上层回落原 Agent。
   */
  async fastLocate(question: string): Promise<boolean> {
    if (process.env.CURSORMIND_FAST_GUIDE === '0') return false;
    if (process.env.CURSORMIND_LOCAL_LAYER === '0') return false;
    const intent = parseLocateIntent(question);
    if (!intent) return false;

    // 轮次令牌：新问题/下一步会使其失效；过期后不再指路、也不再出声
    const gen = ++this.generation;
    const stale = (): boolean => gen !== this.generation;

    // 面板打开后 GetForegroundWindow 会指向本应用：优先用预取时记录的前台窗口
    let fg = getRecentForeground();
    if (!fg) {
      const cur = await getForeground();
      if (cur && cur.pid !== process.pid) fg = cur;
    }
    if (stale()) { agentLog('快路径已过期（新轮次）'); return true; }

    // 用户明确问桌面/桌面图标，但前台不是桌面：不要飞向被窗口遮挡的图标，先提示回桌面
    if (/桌面/.test(question) && (!fg || !fg.isDesktop)) {
      finalAnswer('先按 Win+D 回到桌面，再问我一次。');
      return true;
    }

    // ① 桌面图标：本地 LVM，零模型
    if (fg && fg.isDesktop) {
      const icons = await listDesktopIcons();
      if (stale()) { agentLog('快路径已过期（新轮次）'); return true; }
      if (icons && icons.length > 0) {
        const hit = matchDesktopIcon(intent.target, icons);
        if (hit) {
          const rect = physicalRectToDip(hit.icon);
          if (rect) {
            const answer = formatDesktopAnswer(hit.label, intent.target);
            sendCommand({ type: 'flyTo', rect, bubble: truncate(hit.label, 30) });
            this.markGuide();
            finalAnswer(answer);
            this.seedLocateStep(question, intent.target, rect, hit.label, answer);
            agentLog('快路径桌面命中 "' + intent.target + '" → ' + hit.label +
              ' ' + rect.x + ',' + rect.y + ' ' + rect.width + 'x' + rect.height);
            return true;
          }
        }
      }
    }

    // ② PS/未知应用纯图标：一次大 Qwen-VL，输入前台窗口裁剪图，跳过 DeepSeek 首轮
    if (!this.locator.enabled) return false;
    const shot = await getRecentShot(15_000);
    if (stale()) { agentLog('快路径已过期（新轮次）'); return true; }
    if (!shot) {
      agentLog('快路径 Qwen 跳过：没有可复用的预取截图');
      return false;
    }
    let qShot = shot;
    if (fg && !fg.isDesktop && !fg.minimized && !fg.cloaked) {
      const fgDip = foregroundRectToDip(fg);
      if (fgDip) {
        const cropped = cropShot(shot, fgDip, 16);
        if (cropped) qShot = cropped;
      }
    }
    const q = await this.locator.locateQuestion(question, qShot, {
      target: intent.target,
      windowTitle: fg ? fg.title : '',
    });
    if (stale()) { agentLog('快路径已过期（新轮次）'); return true; }
    if (!q) {
      agentLog('快路径 Qwen 未命中 "' + intent.target + '"');
      return false;
    }
    const label = q.label || intent.target;
    const primary = screen.getPrimaryDisplay().workAreaSize;
    const areaRatio = (q.rect.width * q.rect.height) / Math.max(1, primary.width * primary.height);
    if (areaRatio < 0.4) {
      sendCommand({ type: 'flyTo', rect: q.rect, bubble: truncate(label, 30) });
    } else {
      sendCommand({
        type: 'flyToPosition',
        position: { x: q.rect.x + q.rect.width / 2, y: q.rect.y + q.rect.height / 2 },
        bubble: truncate(label + '在这片', 30),
      });
    }
    this.markGuide();
    let answer = (q.hint || `这是「${label}」，点它即可。`).trim();
    if (!/Ctrl\+Alt\+N/i.test(answer)) answer += ' 完成后按 Ctrl+Alt+N 继续。';
    finalAnswer(answer);
    this.seedLocateStep(question, intent.target, q.rect, label, answer);
    agentLog('快路径 Qwen 命中 "' + intent.target + '" → ' + label +
      ' ' + q.rect.x + ',' + q.rect.y + ' ' + q.rect.width + 'x' + q.rect.height +
      ' model=' + q.model + ' ' + q.latencyMs + 'ms');
    return true;
  }

  /** ReAct 主循环：思考 → 调工具 → 观察 → 再思考（托盘同步置忙，暗示正在跑） */
  async run(question: string, opts?: { shot?: Awaited<ReturnType<typeof captureScreen>> }): Promise<void> {
    setTrayBusy(true);
    try {
      await this.runLoop(question, opts?.shot);
    } finally {
      setTrayBusy(false);
    }
  }

  private async runLoop(question: string, prefetched?: Awaited<ReturnType<typeof captureScreen>>): Promise<void> {
    if (!this.enabled) {
      sendCommand({ type: 'bubble', text: '未配置 DeepSeek API Key' });
      return;
    }

    const gen = ++this.generation; // 新一轮：旧循环全部失效
    const cancelled = (): boolean => gen !== this.generation;
    this.didLocate = false;

    this.history.push({ role: 'user', content: question });
    this.trimHistory();

    // 思考中反馈：提交即触发，让用户知道正在处理
    sendCommand({ type: 'thinking', text: '思考中' });

    // 自动截图：优先复用输入阶段预取的 DIP 帧，省掉 0.6s 固定成本
    const tShot = Date.now();
    const shot = prefetched ?? (await captureScreen());
    agentLog('截图 ' + (prefetched ? '(预取) ' : '') + (Date.now() - tShot) + 'ms size=' + (shot ? shot.width + 'x' + shot.height : 'null'));
    if (cancelled()) return; // 检查点：截图之后
    this.currentShot = shot;
    if (shot) {
      this.history[this.history.length - 1] = {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: shot.dataUrl } },
          {
            type: 'text',
            text: `${question}\n\n[截图尺寸: ${shot.width}x${shot.height} 像素，作为坐标指路的空间]`,
          },
        ],
      };
    }

    const useStream = process.env.CURSORMIND_LLM_STREAM !== '0';
    for (let step = 0; step < 8; step++) {
      const tChat = Date.now();
      // 用 holder 而不是局部变量：voice 在 chatStream 的回调里创建，TS 不会把回调赋值算进流分析
      const voiceRef: { current: VoiceStreamHandle | null } = { current: null };
      const stopVoice = (): void => {
        if (voiceRef.current) {
          voiceRef.current.abort();
          voiceRef.current = null;
        }
      };
      let voiceBlocked = false;
      let resp: ChatResponse | null;
      if (useStream) {
        resp = await this.chatStream(
          (delta) => {
            if (voiceBlocked) return;
            if (!voiceRef.current) voiceRef.current = createVoiceStream();
            if (voiceRef.current) voiceRef.current.push(delta);
          },
          () => {
            // 模型转向工具调用：已经流出的文字可能是过程叙述，立即停播并丢弃
            voiceBlocked = true;
            stopVoice();
          }
        );
      } else {
        resp = await this.chat();
      }
      const chatMs = Date.now() - tChat;
      if (cancelled()) {
        stopVoice();
        return; // 检查点：API 响应之后
      }
      if (!resp) {
        stopVoice();
        agentLog('模型调用失败 step=' + step);
        return;
      }
      const msg = resp.choices?.[0]?.message;
      if (!msg) {
        stopVoice();
        return;
      }
      agentLog('模型 ' + this.model + ' step=' + step + ' ' + chatMs + 'ms stream=' + useStream +
        ' tools=' + (msg.tool_calls ? msg.tool_calls.length : 0));

      let contentStr = '';
      if (typeof msg.content === 'string') contentStr = msg.content;

      const toolCalls = msg.tool_calls || [];
      if (toolCalls.length > 0) {
        stopVoice();
        // answer 工具是终止型：本轮工具执行完就直接收尾，避免下一轮 content 再播一遍
        const answerCall = toolCalls.find((tc) => tc.function.name === 'answer');
        let answerText = '';
        if (answerCall) {
          try {
            answerText = String((JSON.parse(answerCall.function.arguments || '{}') as { text?: string }).text || '');
          } catch {
            answerText = '';
          }
        }
        // 历史防污染：入历史的文本剥离 POINT 标签；只保留必要字段（剥 reasoning_content 等，
        // API 返回的附加字段回传可能导致 400）
        this.history.push({
          role: 'assistant',
          content: contentStr ? stripPointTag(contentStr) : null,
          tool_calls: toolCalls,
        });
        for (const tc of toolCalls) {
          // 视觉定位阶段提示更新
          if (tc.function.name === 'locate') {
            sendCommand({ type: 'thinking', text: '看屏幕找' });
          }
          const result = await this.executeTool(tc.function.name, tc.function.arguments, cancelled);
          if (cancelled()) return; // 检查点：工具执行之后
          this.history.push({ role: 'tool', tool_call_id: tc.id, content: result });
        }
        if (answerCall && answerText) {
          this.applyFinal(answerText);
          return;
        }
        continue;
      }

      // 无工具调用 → 最终回答（再检查一次：回答返回途中可能已被新轮次取消）
      if (cancelled()) {
        stopVoice();
        return;
      }
      if (contentStr) {
        const voice = voiceRef.current;
        if (voice) {
          voice.end();
          voiceRef.current = null;
          this.applyFinal(contentStr, { spoken: true });
        } else {
          this.applyFinal(contentStr);
        }
      } else if (voiceRef.current) {
        voiceRef.current.end();
        voiceRef.current = null;
      }
      return;
    }

    sendCommand({ type: 'bubble', text: '想得有点久，先停一下' });
  }

  /** 最终回答处理：locate 已指路则只补充话术；否则解析 POINT 粗指路兜底 */
  private applyFinal(text: string, opts?: { spoken?: boolean }): void {
    agentLog('最终回答: ' + text.replace(/\s+/g, ' ').slice(0, 60));
    const parsed = parsePointing(text);

    // POINT 粗指路（仅 locate 失败时的兜底路径）。
    // locate 已成功时忽略模型附带的 [POINT:x,y]，否则 flyToPosition 会清掉 targetRect，
    // 把精确的指路环换成一个小点——这正是“指引消失”的原因。
    if (parsed.coordinate && this.didLocate) {
      agentLog('locate 已成功，忽略模型附带的 POINT 粗指路，保留精确指路环');
    }
    if (parsed.coordinate && this.currentShot && !this.didLocate) {
      const shot = this.currentShot;
      const p = {
        x: (parsed.coordinate.x / shot.width) * shot.screenWidth,
        y: (parsed.coordinate.y / shot.height) * shot.screenHeight,
      };
      const label = parsed.elementLabel || '';
      sendCommand({
        type: 'flyToPosition',
        position: { x: Math.round(p.x), y: Math.round(p.y) },
        bubble: truncate(`${label}大概在这`, 30),
      });
      this.markGuide();
    }

    finalAnswer(parsed.spokenText, opts); // 指路/问答都只出精灵气泡 + 语音，不弹面板
    // 历史存剥离标签后的文本（防污染）；若上一轮以 tool 结束，必须补一条 assistant，
    // 否则 nextStep 看不到上一轮最终话术（旧逻辑只改已有 assistant，locate 后最后是 tool → 丢失）。
    const last = this.history[this.history.length - 1];
    if (last && last.role === 'assistant' && !last.tool_calls && typeof last.content === 'string') {
      last.content = parsed.spokenText;
    } else {
      this.history.push({ role: 'assistant', content: parsed.spokenText });
    }
  }

  /** 快路径成功后写入引导历史，保证 Ctrl+Alt+N / 双击 ~ 的 nextStep 有上下文。
   *  序列必须合法：user → assistant(tool_calls locate) → tool → assistant(final)。 */
  seedLocateStep(question: string, target: string, rect: Rect, label: string | null, answer: string): void {
    const id = 'fast_' + (++this.fastSeq);
    this.history.push({ role: 'user', content: question });
    this.history.push({
      role: 'assistant',
      content: null,
      tool_calls: [{
        id,
        type: 'function',
        function: { name: 'locate', arguments: JSON.stringify({ target }) },
      }],
    });
    this.history.push({
      role: 'tool',
      tool_call_id: id,
      content: `FOUND: 已定位 "${label || target}"，bbox=${Math.round(rect.x)},${Math.round(rect.y)},${Math.round(rect.width)}x${Math.round(rect.height)}。精灵已圈住它，你的回答只需说明这是什么、下一步怎么操作。`,
    });
    this.history.push({ role: 'assistant', content: answer });
    agentLog('快路径 seed: ' + target + ' → ' + Math.round(rect.width) + 'x' + Math.round(rect.height));
    this.trimHistory();
  }

  /** 历史裁剪：多轮教学后 history 超限。切点必须落在「轮次边界」（user 消息开头），
   *  否则会切出孤立的 tool 消息（assistant(tool_calls) 被切掉、tool 悬空）——
   *  DeepSeek 对消息序列严格校验，直接 400。这就是「教学七八步后调用失败(400)」的根因。 */
  private trimHistory(): void {
    const MAX = 20;
    if (this.history.length <= MAX) return;
    let start = this.history.length - MAX;
    while (start < this.history.length && this.history[start].role !== 'user') start++;
    this.history = this.history.slice(start);
    // 请求体瘦身：只保留最近 2 张截图，更早的图片消息降级为纯文本（防请求体膨胀）
    let imgBudget = 2;
    for (let i = this.history.length - 1; i >= 0; i--) {
      const m = this.history[i];
      if (m.role !== 'user' || !Array.isArray(m.content)) continue;
      const parts = m.content as ContentPart[];
      if (!parts.some((p) => p.type === 'image_url')) continue;
      if (imgBudget > 0) { imgBudget--; continue; }
      const text = parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
      this.history[i] = { role: 'user', content: text || '（此前的屏幕截图已省略）' };
    }
    agentLog('历史裁剪 → ' + this.history.length + ' 条（切点=user 边界，旧截图已瘦身）');
  }

  private async chat(): Promise<ChatResponse | null> {
    try {
      const resp = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...this.history],
          tools: this.tools,
          tool_choice: 'auto',
          temperature: 0.2,
        }),
      });
      if (!resp.ok) {
        const body = await resp.text().catch(() => '');
        agentLog('HTTP ' + resp.status + ': ' + truncate(body, 300));
        sendCommand({ type: 'bubble', text: '模型调用失败（' + resp.status + '）' });
        return null;
      }
      return (await resp.json()) as ChatResponse;
    } catch {
      sendCommand({ type: 'bubble', text: '模型连接失败' });
      return null;
    }
  }

  /** 流式 chat：只把 content 增量交给 onDelta；一旦出现 tool_calls 立刻通知 onToolCall 停播。 */
  private async chatStream(
    onDelta: (delta: string) => void,
    onToolCall: () => void
  ): Promise<ChatResponse | null> {
    let gotDelta = false;
    try {
      const resp = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...this.history],
          tools: this.tools,
          tool_choice: 'auto',
          temperature: 0.2,
          stream: true,
        }),
      });
      if (!resp.ok) {
        const body = await resp.text().catch(() => '');
        agentLog('stream HTTP ' + resp.status + ': ' + truncate(body, 300));
        sendCommand({ type: 'bubble', text: '模型调用失败（' + resp.status + '）' });
        return null;
      }
      const reader = resp.body?.getReader();
      if (!reader) return this.chat();

      const dec = new TextDecoder();
      let raw = '';
      let content = '';
      let toolStarted = false;
      const tools = new Map<number, ToolCall>();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        raw += dec.decode(value, { stream: true });
        const lines = raw.split('\n');
        raw = lines.pop() || '';
        for (const line of lines) {
          const s = line.trim();
          if (!s.startsWith('data:')) continue;
          const payload = s.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          let j: { choices?: Array<{ delta?: { content?: string; tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }> } }> };
          try { j = JSON.parse(payload); } catch { continue; }
          const delta = j.choices?.[0]?.delta;
          if (!delta) continue;
          if (typeof delta.content === 'string' && delta.content) {
            gotDelta = true;
            content += delta.content;
            onDelta(delta.content);
          }
          if (Array.isArray(delta.tool_calls)) {
            if (!toolStarted) {
              toolStarted = true;
              onToolCall();
            }
            for (const tc of delta.tool_calls) {
              const idx = Number.isFinite(tc.index) ? Number(tc.index) : 0;
              let cur = tools.get(idx);
              if (!cur) {
                cur = { id: '', type: 'function', function: { name: '', arguments: '' } };
                tools.set(idx, cur);
              }
              if (tc.id && !cur.id) cur.id = String(tc.id);
              const fn = tc.function || {};
              if (fn.name) {
                const name = String(fn.name);
                if (!cur.function.name) cur.function.name = name;
                else if (!cur.function.name.endsWith(name)) cur.function.name += name;
              }
              if (fn.arguments) cur.function.arguments += String(fn.arguments);
            }
          }
        }
      }

      const msg: ChatMessage = { role: 'assistant', content: content || null };
      const calls = [...tools.values()].filter((tc) => !!tc.function.name);
      if (calls.length) msg.tool_calls = calls;
      return { choices: [{ message: msg }] };
    } catch (e) {
      agentLog('stream error: ' + String(e).slice(0, 160));
      if (!gotDelta) {
        agentLog('stream failed before first delta → fallback chat()');
        return this.chat();
      }
      sendCommand({ type: 'bubble', text: '模型连接中断' });
      return null;
    }
  }

  private async executeTool(name: string, argsStr: string, cancelled: () => boolean): Promise<string> {
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(argsStr || '{}');
    } catch {
      // 参数解析失败就用空对象
    }
    try {
      switch (name) {
        case 'locate':
          return await this.toolLocate(String(args.target || ''), cancelled);
        case 'answer':
          if (cancelled()) return 'CANCELLED';
          // 这里只回执；真正的播报由 runLoop 在工具轮结束时统一做一次
          return 'ANSWERED: ' + String(args.text || '').slice(0, 300);
        default:
          return '未知工具: ' + name;
      }
    } catch (e) {
      return '工具执行失败: ' + (e instanceof Error ? e.message : String(e));
    }
  }

  /** 视觉定位：调 Qwen3.8-Max 拿 bbox → 精灵精确指路 */
  private async toolLocate(target: string, cancelled: () => boolean): Promise<string> {
    if (!target) return '缺少 target 参数';
    if (!this.locator.enabled) return 'LOCATOR_UNAVAILABLE: 视觉定位模型未配置（QWEN_API_KEY），请用文字描述位置';
    if (!this.currentShot) return 'LOCATOR_UNAVAILABLE: 本轮没有截图，请用文字描述位置';

    const result = await this.locator.locate(target, this.currentShot);
    if (cancelled()) return 'CANCELLED'; // 定位途中已进入新轮次：不再指路
    if (!result) return 'NOT_FOUND: 截图里没找到该元素。请如实用文字描述它的大致位置（如"在屏幕左上角导航栏"），或用文末 [POINT:x,y:标签] 粗指。';

    this.didLocate = true;
    // 指路：小目标画框，大目标只飞中心
    const { rect, label } = result;
    const area = rect.width * rect.height;
    const screenArea = this.currentShot.screenWidth * this.currentShot.screenHeight;
    if (area < screenArea * 0.4) {
      sendCommand({ type: 'flyTo', rect, bubble: truncate(label || target, 30) });
    } else {
      sendCommand({
        type: 'flyToPosition',
        position: { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 },
        bubble: truncate(`${label || target}在这片`, 30),
      });
    }
    this.markGuide();
    return `FOUND: 已定位 "${label || target}"，bbox=${Math.round(rect.x)},${Math.round(rect.y)},${Math.round(rect.width)}x${Math.round(rect.height)}。精灵已圈住它，你的回答只需说明这是什么、下一步怎么操作。`;
  }
}

function stripPointTag(text: string): string {
  return text.replace(/\s*\[POINT:[^\]]*\]\s*$/, '').trim();
}

function truncate(s: string, n: number): string {
  const t = (s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) : t;
}

function buildTools(): ToolDef[] {
  return [
    {
      type: 'function',
      function: {
        name: 'locate',
        description:
          '屏幕元素定位必调：用户问「X在哪 / 怎么找到 X / 哪个是 X」时，先调用它拿到精确边界框，精灵会飞过去圈住目标。不要自己估坐标；只有它返回 NOT_FOUND 时才用 [POINT:x,y:标签] 兜底。',
        parameters: {
          type: 'object',
          properties: {
            target: { type: 'string', description: '要定位的目标描述，如 "微信发送按钮"、"浏览器地址栏"' },
          },
          required: ['target'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'answer',
        description:
          '不需要指路时（闲聊、知识问答），用一段文字直接回答用户。若用户问的是屏幕元素位置，应先调 locate。',
        parameters: {
          type: 'object',
          properties: {
            text: { type: 'string', description: '回答内容，80 字内，说要点' },
          },
          required: ['text'],
        },
      },
    },
  ];
}
