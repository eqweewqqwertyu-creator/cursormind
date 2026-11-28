import { sendCommand } from './overlay';
import { showPanel, hidePanel, collapsePanel, openSearchPanel } from './panel';
import { Agent } from './agent';
import { VlmLocator } from './vlm-locator';
import { captureScreen } from './screenshot';
import { stopPointerRide, startPointerRide } from './pointerRide';
import { getRecentShot, prefetchScreen, recordForeground } from './screenPrefetch';
import { appendFileSync } from 'fs';
import * as path from 'path';
import type { Feature } from '../shared/types';
import { stopSpeech } from './tts';

const bootLog = path.join(__dirname, '..', '..', '.temp', 'hotkey.log');
function step(msg: string): void {
  try { appendFileSync(bootLog, '[invoke] ' + msg + '\n'); } catch { /* 忽略 */ }
}

/**
 * 引导大脑（纯视觉方案）：热键 → 提问 → DeepSeek 意图理解 → Qwen3.8-Max 视觉定位 → 指路。
 * 保留"教你"内核：Agent 只指路，不代操作。
 */
export class Brain {
  private agent: Agent;
  private locator: VlmLocator;
  private features: Feature[];
  /** 对话轮次：新问题/召唤/下一步/退场都会作废旧轮次的后续动作 */
  private turn = 0;

  constructor(features: Feature[]) {
    this.features = features;
    this.locator = new VlmLocator();
    this.agent = new Agent(this.locator);
  }

  /** 召唤：精灵飞入 + 弹出提问面板 */
  invoke(): void {
    this.turn++;
    stopSpeech('invoke'); // 新召唤：旧语音不再继续
    step('start');
    this.agent.reset();
    step('reset ok');
    stopPointerRide(); // 撤胶囊同步停圈选采集并清理墨迹
    step('stopRide ok');
    prefetchScreen(); // 面板出现前预取 DIP 截图 + 前台窗口（不阻塞）
    step('prefetch ok');
    sendCommand({ type: 'voiceAbort' }); // 若语音胶囊在录音：先撤下，防语音+面板同屏
    sendCommand({ type: 'flyIn', fromEdge: 'left' });
    step('flyIn ok');
    showPanel();
    step('showPanel ok');
  }

  /** 长按 ~ ：召唤并直接展开提问输入框（打字模式） */
  invokeTyping(): void {
    this.turn++;
    stopSpeech('typing');
    this.agent.reset();
    // 打字态已有 warmThenShow 抓的 frameCache 预热帧：这里只记录前台窗口，不再重复截屏
    recordForeground();
    sendCommand({ type: 'voiceAbort' }); // 若语音胶囊在录音：先撤下，防语音+打字卡同屏
    sendCommand({ type: 'follow' }); // 打字时球继续贴鼠标右下角（打字卡就在鼠标旁，伴侣不离手）
    openSearchPanel();
    // 打字态同样支持「快速画圈」圈选：慢速移动不出墨迹（renderer 侧手势门控），
    // 只有快速绕圈才亮墨迹；收笔在 index.ts 转成图片附件。
    startPointerRide('typing');
  }

  /** 用户提交问题：收回面板（窗口隐藏，回复到达时若在召唤态自动再展开） */
  async ask(question: string): Promise<void> {
    // 先收面板（提问后视线回到球上，面板让位）
    const turn = ++this.turn;
    stopSpeech('ask');
    collapsePanel();
    // ① 本地轻量快路径（桌面 LVM）：命中直接指路 + 写引导历史，不调云端、不跑 DeepSeek
    if (await this.agent.fastLocate(question)) {
      return;
    }
    // 快路径返回时可能已经有新问题/下一步开始：别再为旧问题跑 Agent 或出声
    if (turn !== this.turn) return;
    // ② 原云端 Agent；复用输入阶段预取的 DIP 截图，省掉重截
    if (this.agent.enabled) {
      const shot = await getRecentShot(15_000);
      if (turn !== this.turn) return;
      await this.agent.run(question, { shot: shot ?? undefined });
    } else {
      await this.answerFallback(question);
    }
  }

  /** 连续引导："我做完了这一步，继续"（Ctrl+Alt+N） */
  async nextStep(): Promise<void> {
    // 用户已进入下一步：立即停掉上一步的语音，避免"下一步都开始了上一句才开口"
    this.turn++;
    stopSpeech('next-step');
    if (this.agent.enabled) {
      await this.agent.nextStep();
    }
  }

  /** 无 API Key 时的本地知识库兜底（仅文本提示） */
  private async answerFallback(question: string): Promise<void> {
    const feature = this.matchFeature(question);
    if (!feature) {
      sendCommand({ type: 'bubble', text: '没听懂，且未配置模型 Key' });
      return;
    }
    sendCommand({ type: 'bubble', text: feature.bubble });
  }

  private matchFeature(question: string): Feature | null {
    const q = question.toLowerCase();
    let best: Feature | null = null;
    let bestScore = 0;
    for (const f of this.features) {
      for (const name of f.names) {
        const n = name.toLowerCase();
        if (q.includes(n) && n.length > bestScore) {
          bestScore = n.length;
          best = f;
        }
      }
    }
    return best;
  }

  /** 作废在途轮次但保留历史/不触发退场 UI（新问题提交、路由接管时用） */
  abortInFlight(): void {
    this.turn++;
    this.agent.abortInFlight();
  }

  /** 重置对话：清空历史、取消进行中的轮次，开始新对话 */
  newConversation(): void {
    this.turn++;
    stopSpeech('new-conversation');
    this.agent.reset(); // generation++ 使旧循环静默失效
    sendCommand({ type: 'clear' });
    sendCommand({ type: 'bubble', text: '新对话已开始' });
    setTimeout(() => {
      sendCommand({ type: 'clear' });
    }, 1600);
  }

  /** 最近是否已经指过路（Esc 停语音时保留指路环） */
  hasActiveGuide(): boolean {
    return this.agent.hasActiveGuide();
  }

  /** 退场（Esc 触发） */
  cancel(): void {
    this.turn++;
    stopSpeech('cancel');
    stopPointerRide(); // 停止画圈采集并清理未收笔墨迹
    hidePanel();
    sendCommand({ type: 'flyOut' });
    this.agent.reset();
  }

  /** 自检模式：不依赖模型，验证视觉链路 */
  testFly(): void {
    sendCommand({ type: 'flyIn', fromEdge: 'left' });
    setTimeout(() => {
      sendCommand({ type: 'flyTo', rect: { x: 680, y: 260, width: 460, height: 220 }, bubble: '先点这儿' });
    }, 1000);
  }
}
