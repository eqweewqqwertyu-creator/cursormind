/**
 * 圈选（语音/打字态绕圈 → 提问 → 裁图问答）2026-11-25 重构版
 *
 * 流程：
 *   1. 语音态（~ 单击）或打字态（长按 ~）期间，主进程 pointerRide 只读采集鼠标轨迹；
 *   2. renderer 静默识别「绕圈手势」→ 静止 600ms 收笔 → 闭合粗检通过 → strokeFinish 上报；
 *   3. 本模块暂存这一笔（**不做任何视觉反馈**：没有橙圈、没有"圈好了"气泡，蓝色拖尾是唯一视觉）；
 *   4. 用户随后提问（"这个是什么"）→ routeVoice 命中指代 → 本模块把圈住区域**裁图**发给多模态模型；
 *   5. 模型回答 → 语音播报 + 气泡短摘要（不弹面板，避免与右下角字幕同屏）→ 清掉这一笔（失败保留可重问）。
 *
 * 状态生命周期：收笔成功 → 暂存 → 60s 超时 / 被消费（一次问答）/ Esc / 新圈覆盖。
 */
import * as fs from 'fs';
import * as path from 'path';
import { desktopCapturer, screen } from 'electron';
import { isCaptureDisabled } from './screenshot';
import { sendCommand } from './overlay';
import { speak } from './tts';
import { setTrayBusy } from './tray';
import { LASSO_QUESTION_RE } from './textIntents';

const logFile = path.join(__dirname, '..', '..', '.temp', 'hotkey.log');
function lassoLog(msg: string): void {
  try { fs.appendFileSync(logFile, '[lasso] ' + msg + '\n'); } catch { /* 忽略 */ }
}

/** 圈住状态有效期（ms）：画完圈不问，60 秒后自动失效 */
const LASSO_TTL_MS = 60_000;
/** 裁剪图 JPEG 质量（视觉判定够用） */
const JPEG_QUALITY = 88;
/** 轨迹发送降采样点数（控制 prompt 体积） */
const SEND_POINTS = 40;
/** 裁图外扩边距（DIP）：给模型一点上下文，避免只截到一个孤立图标 */
const CROP_PAD = 80;

export interface StrokePoint {
  x: number;
  y: number;
}

/** 由轨迹点算 DIP 包围盒（<8×8 的退化区域返回 null） */
export function computeStrokeRect(points: StrokePoint[]): { x: number; y: number; width: number; height: number } | null {
  if (!points || points.length < 2) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of points) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const width = maxX - minX;
  const height = maxY - minY;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 8 || height < 8) return null;
  return { x: minX, y: minY, width, height };
}

interface LassoStroke {
  /** 降采样后的轨迹（DIP），供 prompt 里做坐标补充 */
  points: StrokePoint[];
  /** 包围盒（DIP） */
  rect: { x: number; y: number; width: number; height: number };
}

let lassoStroke: LassoStroke | null = null;
let ttlTimer: NodeJS.Timeout | null = null;
/** 问答代次：新一轮问题 / Esc / 新圈到达时作废在途的圈选回答，避免旧回复稍后出声 */
let answerGen = 0;

/** 只作废在途回答，不清圈（新一轮提问时调用；当前问题若仍需圈选会重新发起） */
export function cancelLassoAnswer(): void {
  answerGen++;
}

/**
 * 收笔成功（renderer 手势识别 + 闭合粗检通过后上报）：
 * 只暂存轨迹与包围盒，**不做视觉反馈**——用户提问时才裁图调模型。
 * 新圈覆盖旧圈（旧圈的暂存作废）。
 */
export function finishStroke(points: StrokePoint[]): void {
  const rect = computeStrokeRect(points);
  if (!rect) return;
  lassoStroke = { points: downsample(points, SEND_POINTS), rect };
  if (ttlTimer) clearTimeout(ttlTimer);
  ttlTimer = setTimeout(() => clearLasso('超时'), LASSO_TTL_MS);
  lassoLog(
    '圈选已记录（静默） 区域=' + Math.round(rect.width) + 'x' + Math.round(rect.height) + '@' +
    Math.round(rect.x) + ',' + Math.round(rect.y) + ' 点数=' + lassoStroke.points.length
  );
}

/** 轨迹降采样：均匀重采样到 max 点（控制 prompt 体积） */
function downsample(pts: StrokePoint[], max: number): StrokePoint[] {
  if (max <= 0 || pts.length <= max) return pts.map((p) => ({ x: p.x, y: p.y }));
  const step = (pts.length - 1) / (max - 1);
  const out: StrokePoint[] = [];
  for (let i = 0; i < max; i++) {
    out.push(pts[Math.round(i * step)]);
  }
  return out;
}

/** 是否有活跃圈选（轨迹已暂存待提问） */
export function hasLasso(): boolean {
  return lassoStroke !== null;
}

/** 圈指代命中（问题里提到圈/这/那/它 等指代词——有圈时短指代默认指向圈内） */
// LASSO_QUESTION_RE 已移到 textIntents.ts（纯函数层），lasso 与快路径共用同一份。

/**
 * 路由入口（routeVoice 最前）：有活跃圈选且问题指向圈 → 裁图问答。
 * 圈选在回答成功后才清除（失败保留可重问）。
 * @returns true 表示已接管该问题
 */
export function tryLasso(question: string): boolean {
  if (!lassoStroke) return false;
  if (!LASSO_QUESTION_RE.test(question)) return false;
  void answerLasso(question, lassoStroke);
  return true;
}

/** 清除圈选（Esc / 超时 / 消费 / 新圈覆盖）。没有视觉层，只清状态。 */
export function clearLasso(reason: string): void {
  answerGen++; // 圈都没了，在途回答也不再播
  const had = lassoStroke !== null;
  lassoStroke = null;
  if (ttlTimer) {
    clearTimeout(ttlTimer);
    ttlTimer = null;
  }
  if (had) lassoLog('圈选清除: ' + reason);
}

// ================= 圈住区域裁剪（只把"相应部分"发给模型，不烧墨迹、不带整屏） =================

export interface CroppedShot {
  dataUrl: string;
  width: number;
  height: number;
  displayW: number;
  displayH: number;
  image: Electron.NativeImage;
}

/**
 * 按圈选包围盒裁剪截图（外扩 pad）。
 * 坑：getCursorScreenPoint / 圈轨迹都是 DIP，截图是物理像素 → 统一乘 scaleFactor；
 * 多显示器按圈中心归到目标屏再截该屏。
 * 附件缩略图用 pad=32；旧 lasso VQA 用默认 80。
 */
export async function captureRegion(
  rect: LassoStroke['rect'],
  pad = CROP_PAD
): Promise<CroppedShot | null> {
  if (isCaptureDisabled()) return null; // 截图安全模式：GPU 坏时截屏会把主进程带崩
  try {
    const center = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    const display = screen.getDisplayNearestPoint(center);
    const scale = display.scaleFactor; // 125% 机器 = 1.25
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: {
        width: Math.round(display.size.width * scale),
        height: Math.round(display.size.height * scale),
      },
    });
    if (!sources || sources.length === 0) return null;
    const target = sources.find((s) => s.display_id === String(display.id)) || sources[0];
    if (!target || target.thumbnail.isEmpty()) return null;

    const full = target.thumbnail;
    const fs0 = full.getSize();
    const fw = fs0.width, fh = fs0.height;

    // DIP（屏幕绝对） → 该屏物理像素（减去该屏原点，再乘缩放）
    const x0 = Math.round((rect.x - display.bounds.x - pad) * scale);
    const y0 = Math.round((rect.y - display.bounds.y - pad) * scale);
    const w0 = Math.round((rect.width + pad * 2) * scale);
    const h0 = Math.round((rect.height + pad * 2) * scale);

    const cx = Math.max(0, Math.min(x0, fw - 8));
    const cy = Math.max(0, Math.min(y0, fh - 8));
    const cw = Math.max(8, Math.min(w0, fw - cx));
    const ch = Math.max(8, Math.min(h0, fh - cy));

    let cropped = full.crop({ x: cx, y: cy, width: cw, height: ch });
    // 小区域放大：附件/模型都更易读
    const cropSize = cropped.getSize();
    const maxSide = Math.max(cropSize.width, cropSize.height);
    if (maxSide < 320) {
      const k = Math.min(3, Math.ceil(320 / Math.max(1, maxSide)));
      if (k > 1) cropped = cropped.resize({ width: cropSize.width * k, height: cropSize.height * k });
    }
    const outSize = cropped.getSize();
    const jpeg = cropped.toJPEG(JPEG_QUALITY);
    return {
      dataUrl: 'data:image/jpeg;base64,' + jpeg.toString('base64'),
      width: outSize.width,
      height: outSize.height,
      displayW: display.size.width,
      displayH: display.size.height,
      image: cropped,
    };
  } catch {
    return null;
  }
}

interface ChatResponse {
  choices?: Array<{ message?: { content?: string } }>;
}

/** VQA Prompt：输入是"圈住区域"的裁剪图，按教学宗旨回答 */
const LASSO_SYSTEM_PROMPT =
  '你是灵标——桌面软件教学助手。用户先在屏幕上圈出了一块区域，下图是这块区域向外扩了一点边距的裁剪截图' +
  '（不含圈形笔迹），随后提问。请完成：' +
  '1. 判断这块区域里的界面元素是什么（控件类型、名称/文本、所属应用/窗口）；' +
  '2. 用一句话确认你的理解（例：「这是微信左下角的设置菜单」）；' +
  '3. 按教学宗旨回答：不替用户执行操作，而是教他下次自己完成——给出到达该功能的最短路径' +
  '（菜单/快捷键/设置项名称），必要时给 2-4 步操作序列；' +
  '4. 若这块区域与问题无关，指出并请用户重新圈选。' +
  '回答简洁口语，不铺垫不重复问题，看不清或不确定就如实说，不臆测不虚构，120 字内，不用 emoji。';

/** 圈选问答：裁出圈住区域 → 单轮 VQA（无工具循环，最短路径） */
async function answerLasso(question: string, stroke: LassoStroke): Promise<void> {
  const gen = ++answerGen;
  const stale = (): boolean => gen !== answerGen;
  setTrayBusy(true, '看圈里的东西');
  try {
    const apiKey = process.env.DEEPSEEK_API_KEY || '';
    const baseUrl = process.env.DEEPSEEK_API_BASE || 'https://api.deepseek.com';
    const model = process.env.DEEPSEEK_MODEL || 'deepseek-flash';
    if (!apiKey) {
      sendCommand({ type: 'bubble', text: '未配置 DeepSeek API Key' });
      return;
    }

    sendCommand({ type: 'thinking', text: '看圈里' });
    const tShot = Date.now();
    const shot = await captureRegion(stroke.rect);
    if (stale()) return;
    if (!shot) {
      sendCommand({ type: 'bubble', text: '截图失败，重新圈一下' });
      return;
    }
    lassoLog(
      '圈区裁图 ' + shot.width + 'x' + shot.height + ' 耗时=' + (Date.now() - tShot) + 'ms' +
      '（屏幕 ' + shot.displayW + 'x' + shot.displayH + ' DIP）'
    );

    const tChat = Date.now();
    let text = '';
    try {
      const r = stroke.rect;
      const c = {
        x: Math.round(r.x + r.width / 2),
        y: Math.round(r.y + r.height / 2),
      };
      const first = stroke.points[0];
      const textPart =
        `${question}\n\n` +
        `[这是用户圈住区域的裁剪图（向外扩了边距）；屏幕为 ${shot.displayW}x${shot.displayH}（DIP 逻辑像素）]\n` +
        `轨迹补充数据（屏幕 DIP 坐标）：起点 ${Math.round(first.x)},${Math.round(first.y)}；` +
        `圈住区域 ${Math.round(r.x)},${Math.round(r.y)} 大小 ${Math.round(r.width)}×${Math.round(r.height)}；` +
        `区域中心约 ${c.x},${c.y}。`;
      const resp = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: LASSO_SYSTEM_PROMPT },
            {
              role: 'user',
              content: [
                { type: 'image_url', image_url: { url: shot.dataUrl } },
                { type: 'text', text: textPart },
              ],
            },
          ],
          temperature: 0.2,
        }),
      });
      if (!resp.ok) {
        sendCommand({ type: 'bubble', text: '模型调用失败（' + resp.status + '）' });
        return;
      }
      const data = (await resp.json()) as ChatResponse;
      text = String(data.choices?.[0]?.message?.content || '').trim();
    } catch {
      sendCommand({ type: 'bubble', text: '模型连接失败' });
      return;
    } finally {
      sendCommand({ type: 'clear' });
    }
    if (stale()) return;
    lassoLog('问答 ' + (Date.now() - tChat) + 'ms model=' + model + ' 回复=' + text.replace(/\s+/g, ' ').slice(0, 60));

    if (!text) {
      // 失败：圈保留（可重问），如实告知
      sendCommand({ type: 'bubble', text: '没看明白，再问一次或重新圈一下' });
      return;
    }
    speak(text);
    sendCommand({ type: 'bubble', text: text.replace(/\s+/g, ' ').slice(0, 160) });
    // 成功后清圈：答案已给，语境消费完毕
    clearLasso('消费');
  } finally {
    setTrayBusy(false);
  }
}
