/**
 * 圈选 2.0（复刻 heyClicky 语音圈选判定，任务书 v1.0）：
 * 采集（pointerRide 轮询）→ renderer dwell 收笔 + 闭合粗检 → 收笔事件驱动
 * finishStroke（橙圈反馈）→ 用户开口提问才发 VQA（带墨截图 + 轨迹数据）。
 *
 * 与 v1 的本质差异：识别智能放模型侧，本地只做采集、收笔、证据合成；
 * 截图带橙色墨迹（轨迹烧进图，100% 稳定），不赌透明窗被 desktopCapturer 截到。
 * 截图在用户提问时才合成（模型调用最小化：收笔只展示气泡，不调模型）。
 *
 * 状态生命周期：收笔成功 → 暂存轨迹 → 60s 超时 / 被消费（一次问答）/ Esc / 新圈覆盖。
 */
import * as fs from 'fs';
import * as path from 'path';
import { desktopCapturer, nativeImage, screen } from 'electron';
import { sendCommand } from './overlay';
import { showReply } from './panel';
import { speak } from './tts';
import { setTrayBusy } from './tray';

const logFile = path.join(__dirname, '..', '..', '.temp', 'hotkey.log');
function lassoLog(msg: string): void {
  try { fs.appendFileSync(logFile, '[lasso] ' + msg + '\n'); } catch { /* 忽略 */ }
}

/** 圈住状态有效期（ms）：画完圈不问，60 秒后自动失效 */
const LASSO_TTL_MS = 60_000;
/** 带墨截图 JPEG 质量（视觉判定够用，任务书 §5） */
const JPEG_QUALITY = 85;
/** 轨迹发送降采样点数（控制上下文体积，任务书 §5） */
const SEND_POINTS = 40;

export interface StrokePoint {
  x: number;
  y: number;
}

interface LassoStroke {
  /** 降采样后的轨迹（DIP），供 VQA 轨迹补充数据 */
  points: StrokePoint[];
  /** 包围盒（DIP） */
  rect: { x: number; y: number; width: number; height: number };
}

let lassoStroke: LassoStroke | null = null;
let ttlTimer: NodeJS.Timeout | null = null;

/**
 * 收笔成功（renderer dwell 判定 + 闭合粗检通过后上报）：
 * 暂存轨迹（截图合成推迟到用户提问时），立即橙圈反馈 + 气泡。
 * 新圈覆盖旧圈（旧圈的暂存作废）。
 */
export function finishStroke(points: StrokePoint[]): void {
  if (!points || points.length < 2) return;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const rect = { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
  lassoStroke = { points: downsample(points, SEND_POINTS), rect };
  if (ttlTimer) clearTimeout(ttlTimer);
  ttlTimer = setTimeout(() => clearLasso('超时'), LASSO_TTL_MS);

  sendCommand({
    type: 'lasso',
    rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
    points: lassoStroke.points,
    bubble: '圈好了，问它吧',
  });
  lassoLog(
    '收笔成功 区域=' + Math.round(rect.width) + 'x' + Math.round(rect.height) + '@' +
    Math.round(rect.x) + ',' + Math.round(rect.y) + ' 点数=' + lassoStroke.points.length +
    '（轨迹已暂存，提问时才合成截图）'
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
const LASSO_QUESTION_RE = /(圈|这块|这个|这里|里面|区域内|选的|划的|那是|那是啥|它是|它是什么|那个东西|该区域)/;

/**
 * 路由入口（routeVoice 最前）：有活跃圈选且问题指向圈 → 回答。
 * 圈选在回答成功后才清除（失败保留可重问）。
 * @returns true 表示已接管该问题
 */
export function tryLasso(question: string): boolean {
  if (!lassoStroke) return false;
  if (!LASSO_QUESTION_RE.test(question)) return false;
  void answerLasso(question, lassoStroke);
  return true;
}

/** 清除圈选（Esc / 超时 / 消费 / 新圈覆盖） */
export function clearLasso(reason: string): void {
  const had = lassoStroke !== null;
  lassoStroke = null;
  if (ttlTimer) {
    clearTimeout(ttlTimer);
    ttlTimer = null;
  }
  if (had) {
    sendCommand({ type: 'lassoClear' });
    lassoLog('圈选清除: ' + reason);
  }
}

// ================= 带墨截图合成（任务书 §4.4/§4.5 的主进程侧落地） =================
// renderer 无屏幕像素权限，合成放主进程：nativeImage 位图上直接描橙色轨迹
// （等价 canvas 烧图，且省一次 IPC 传全屏图）。DIP → 像素换算见 scale。

interface InkedShot {
  dataUrl: string;
  width: number;
  height: number;
  rect: { x: number; y: number; width: number; height: number };
  points: StrokePoint[];
}

/**
 * 合成带墨截图：按光标所在屏截屏（物理像素），把轨迹（DIP×scale）描成橙色墨迹。
 * 任务书 DPI 坑：getCursorScreenPoint 是 DIP，thumbnailSize 按物理像素请求 → 乘 scale。
 */
async function captureInked(stroke: LassoStroke): Promise<InkedShot | null> {
  try {
    const display = screen.getDisplayNearestPoint(
      screen.getCursorScreenPoint()
    );
    const { width, height } = display.size; // DIP
    const scale = display.scaleFactor;     // 125% 机器 = 1.25
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: Math.round(width * scale), height: Math.round(height * scale) },
    });
    if (!sources || sources.length === 0) return null;
    const target =
      sources.find((s) => s.display_id === String(display.id)) || sources[0];
    if (!target || target.thumbnail.isEmpty()) return null;

    // 在原生位图上描墨迹（逐像素画粗线段：lineWidth/2 邻域圆点近似）
    const img = target.thumbnail;
    const size = img.getSize();
    const buf = img.getBitmap(); // BGRA，物理像素
    const W = size.width;
    const H = size.height;
    const LINE_W = Math.max(4, Math.round(6 * scale)); // 橙线宽 ≈6 DIP
    const ORANGE_B = 22, ORANGE_G = 115, ORANGE_R = 249; // #F97316 BGRA

    // 坐标换算：DIP → 该屏物理像素（display.bounds 原点 + scale）
    const ox = display.bounds.x;
    const oy = display.bounds.y;
    const pts = stroke.points.map((p) => ({
      x: Math.round((p.x - ox) * scale),
      y: Math.round((p.y - oy) * scale),
    }));

    const put = (x: number, y: number, alpha: number): void => {
      if (x < 0 || y < 0 || x >= W || y >= H) return;
      const i = (y * W + x) * 4;
      // 半透明橙叠加（alpha∈[0,1]，仅墨迹层）
      buf[i] = Math.round(ORANGE_B * alpha + buf[i] * (1 - alpha));
      buf[i + 1] = Math.round(ORANGE_G * alpha + buf[i + 1] * (1 - alpha));
      buf[i + 2] = Math.round(ORANGE_R * alpha + buf[i + 2] * (1 - alpha));
      buf[i + 3] = 255;
    };

    // 线段光栅化：沿线插值 + 半径 LINE_W/2 圆盘（笔宽）
    const r2 = (LINE_W / 2) * (LINE_W / 2);
    const stamp = (x: number, y: number): void => {
      const ri = Math.ceil(LINE_W / 2);
      for (let dy = -ri; dy <= ri; dy++) {
        for (let dx = -ri; dx <= ri; dx++) {
          const dd = dx * dx + dy * dy;
          if (dd <= r2) put(x + dx, y + dy, 0.92);
        }
      }
    };
    const line = (x0: number, y0: number, x1: number, y1: number): void => {
      const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0)));
      for (let s = 0; s <= steps; s++) {
        const k = s / steps;
        stamp(Math.round(x0 + (x1 - x0) * k), Math.round(y0 + (y1 - y0) * k));
      }
    };
    for (let i = 1; i < pts.length; i++) {
      line(pts[i - 1].x, pts[i - 1].y, pts[i].x, pts[i].y);
    }

    const out = nativeImage.createFromBitmap(Buffer.from(buf), { width: W, height: H });
    const jpeg = out.toJPEG(JPEG_QUALITY);
    return {
      dataUrl: 'data:image/jpeg;base64,' + jpeg.toString('base64'),
      width: W,
      height: H,
      rect: stroke.rect,
      points: stroke.points,
    };
  } catch {
    return null;
  }
}

interface ChatResponse {
  choices?: Array<{ message?: { content?: string } }>;
}

/** VQA Prompt（任务书 §7 模板，教学宗旨回答） */
const LASSO_SYSTEM_PROMPT =
  '你是灵标——桌面软件教学助手。用户刚才在屏幕上徒手画了一个圈（图中橙色笔迹），随后提问。' +
  '请完成：1. 判断橙色圈内被圈住的界面元素是什么（控件类型、名称/文本、所属应用窗口）；' +
  '2. 用一句话确认你的理解（例：「你圈的是 Chrome 的地址栏」）；' +
  '3. 按教学宗旨回答：不替用户执行操作，而是教他下次自己完成——给出到达该功能的最短路径' +
  '（菜单/快捷键/设置项名称），必要时给 2-4 步操作序列；' +
  '4. 若圈选目标与问题无关，指出并请用户重新圈选。' +
  '回答简洁口语，不铺垫不重复问题，看不清或不确定就如实说，不臆测不虚构，120 字内，不用 emoji。';

/** 圈选问答：提问时才合成带墨截图 → 单轮 VQA（无工具循环，最短路径） */
async function answerLasso(question: string, stroke: LassoStroke): Promise<void> {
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
    const shot = await captureInked(stroke);
    if (!shot) {
      sendCommand({ type: 'bubble', text: '截图失败，重新画一下' });
      return;
    }
    lassoLog('带墨截图合成 ' + shot.width + 'x' + shot.height + ' 耗时=' + (Date.now() - tShot) + 'ms');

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
        `[用户画的橙色圈圈住了界面元素；截图尺寸 ${shot.width}x${shot.height} 像素（物理像素）]\n` +
        `轨迹补充数据（屏幕坐标系，DIP）：起点 ${Math.round(first.x)},${Math.round(first.y)}；` +
        `包围盒 ${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}×${Math.round(r.height)}；` +
        `圈住区域中心约 ${c.x},${c.y}。`;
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
    lassoLog('问答 ' + (Date.now() - tChat) + 'ms model=' + model + ' 回复=' + text.replace(/\s+/g, ' ').slice(0, 60));

    if (!text) {
      // 失败：圈保留（可重问），如实告知
      sendCommand({ type: 'bubble', text: '没看明白，再问一次或重新画圈' });
      return;
    }
    showReply(text);
    speak(text);
    sendCommand({ type: 'bubble', text: text.replace(/\s+/g, ' ').slice(0, 30) });
    // 成功后清圈：答案已给，语境消费完毕
    clearLasso('消费');
  } finally {
    setTrayBusy(false);
  }
}
