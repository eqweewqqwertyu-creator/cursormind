import type { Rect } from '../shared/types';
import type { ScreenShot } from './screenshot';
import { listElements, matchElement, localEyeEnabled } from './localEye';
import { appendFileSync } from 'fs';
import * as path from 'path';

function eyeLog(msg: string): void {
  try { appendFileSync(path.join(__dirname, '..', '..', '.temp', 'hotkey.log'), '[eye] ' + msg + '\n'); } catch { /* 忽略 */ }
}
function locLog(msg: string): void {
  try { appendFileSync(path.join(__dirname, '..', '..', '.temp', 'hotkey.log'), '[locate] ' + msg + '\n'); } catch { /* 忽略 */ }
}

/**
 * 视觉定位器：Qwen3.8-Max（DashScope API，OpenAI 兼容）。
 * 输入截图 + 目标描述，输出元素 bbox（控件级精度）。
 *
 * Qwen 的 grounding 输出为 0-1000 相对坐标（归一化），
 * 客户端按实际图宽高换算回像素 —— 天然免疫 DPI/分辨率差异。
 */

interface QwenBox {
  bbox_2d?: [number, number, number, number];
  label?: string;
}

export interface LocateResult {
  rect: Rect; // 屏幕 DIP 坐标矩形
  label: string | null;
}

export interface QuestionLocateResult {
  rect: Rect; // 屏幕 DIP
  label: string | null;
  hint: string | null;
  model: string;
  latencyMs: number;
}

const QUESTION_GROUNDING_PROMPT = `You are a precise GUI grounding engine for a Chinese desktop teaching assistant.
Given an image (a crop of a Windows screen or one window) and a target description, find the single best-matching UI element.

Return ONLY minified JSON, no markdown, no fence, no explanation:
{"found":true,"items":[{"bbox_2d":[x1,y1,x2,y2],"label":"short name","hint":"one short Chinese sentence"}]}

Rules:
- bbox_2d are integers 0-1000 relative to THIS image, origin top-left, x right, y down.
- The bbox must tightly cover the icon/button itself, not the whole toolbar/panel.
- For icon-only controls, use tooltip, shape, or standard UI meaning to identify it.
- Return up to 3 candidates sorted best-first; the first must be the most likely.
- If the target is not visible or you are not confident, return {"found":false,"items":[]}.
- hint: <= 40 Chinese characters, say what it is and a shortcut if known; no multi-step tutorial, no coordinates, no emoji.`;

const SYSTEM_PROMPT = `You are a GUI grounding assistant. Find the UI element the user describes in the screenshot and return its bounding box.

Rules:
- Reply ONLY with a JSON array. No markdown, no explanation.
- Each item: {"bbox_2d": [x1, y1, x2, y2], "label": "short name"}
- Coordinates are relative: 0-1000 on both axes, origin at top-left, x rightward, y downward.
- Return exactly one most-matching element unless the user asks for several.
- If nothing matches, return [].`;

export class VlmLocator {
  private apiKey = '';
  private baseUrl = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
  // 百炼旗舰多模态（2.4T MoE）：图标/控件 grounding 实测优于 qwen3-vl-plus。
  // 默认会进入思考模式（一次 30s+），所以下方请求必须带 enable_thinking:false。
  private model = 'qwen3.8-max';

  constructor() {
    this.apiKey = process.env.QWEN_API_KEY || '';
    const m = process.env.QWEN_VL_MODEL || process.env.QWEN_MODEL;
    if (m) this.model = m;
  }

  get enabled(): boolean {
    return !!this.apiKey;
  }

  /**
   * 在截图中定位目标。
   * 优先本地眼睛（OmniParser 检测 + OCR 标签，离线快检）；未命中回落 Qwen3.8-Max。
   * @param target 目标描述（如 "微信发送按钮"、"Issues 标签"）
   * @returns 屏幕 DIP 矩形；未找到 / 调用失败返回 null
   */
  async locate(target: string, shot: ScreenShot): Promise<LocateResult | null> {
    // ① 本地预检（CURSORMIND_LOCAL_EYE=1 生效）：命中直接回，200-500ms 零 API 成本
    if (localEyeEnabled()) {
      try {
        const t0 = Date.now();
        const els = await listElements(shot);
        const hit = matchElement(target, els);
        if (hit) {
          eyeLog('本地命中 "' + target + '" → ' + (hit.label || '(无标签)') + ' 共' + els.length + '元素 ' + (Date.now() - t0) + 'ms');
          const x1 = (hit.x1 / 1000) * shot.screenWidth;
          const y1 = (hit.y1 / 1000) * shot.screenHeight;
          const x2 = (hit.x2 / 1000) * shot.screenWidth;
          const y2 = (hit.y2 / 1000) * shot.screenHeight;
          return {
            rect: {
              x: Math.round(x1),
              y: Math.round(y1),
              width: Math.max(8, Math.round(x2 - x1)),
              height: Math.max(8, Math.round(y2 - y1)),
            },
            label: hit.label || null,
          };
        }
        eyeLog('本地未命中 "' + target + '"，回落Qwen3.8-Max（元素' + els.length + '个）');
      } catch (e) { eyeLog('本地异常回落: ' + (e instanceof Error ? e.message : String(e))); }
    }

    // ② Qwen3.8-Max 云端定位（原有逻辑）
    if (!this.apiKey) return null;
    const tCloud = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const resp = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            {
              role: 'user',
              content: [
                { type: 'image_url', image_url: { url: shot.dataUrl } },
                { type: 'text', text: `Find: ${target}` },
              ],
            },
          ],
          temperature: 0,
          max_tokens: 400,
          enable_thinking: false,
        }),
        signal: controller.signal,
      });
      if (!resp.ok) {
        locLog('legacy cloud HTTP ' + resp.status + ' ' + (Date.now() - tCloud) + 'ms model=' + this.model);
        return null;
      }
      const data = (await resp.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const text = data?.choices?.[0]?.message?.content?.trim();
      const boxes = this.parseBoxes(text || '');
      locLog('legacy cloud ' + (Date.now() - tCloud) + 'ms model=' + this.model + ' target="' + target.slice(0, 20) +
        '" boxes=' + boxes.length + ' text=' + (text || '').replace(/\s+/g, ' ').slice(0, 100));
      if (!text) return null;
      if (boxes.length === 0) return null;

      // 相对坐标(0-1000)/绝对像素 → 统一归一化到 0-1000 → 屏幕 DIP
      const b = boxes[0].bbox_2d;
      if (!b || b.length !== 4) return null;
      const norm = this.normalizeBox(b.map(Number), shot.width, shot.height);
      if (!norm) return null;
      const [rx1, ry1, rx2, ry2] = norm;
      const x1 = (rx1 / 1000) * shot.screenWidth;
      const y1 = (ry1 / 1000) * shot.screenHeight;
      const x2 = (rx2 / 1000) * shot.screenWidth;
      const y2 = (ry2 / 1000) * shot.screenHeight;
      const rect: Rect = {
        x: Math.round(x1),
        y: Math.round(y1),
        width: Math.max(8, Math.round(x2 - x1)),
        height: Math.max(8, Math.round(y2 - y1)),
      };
      return { rect, label: boxes[0].label || null };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 快路径：直接对「用户问题 + 一张裁剪图」做 grounding，一次调用返回 bbox + label + 短话术。
   * 与 locate() 的区别：locate 用整屏 screenWidth/Height 映射；这里只认 shot.origin + 裁剪 DIP，
   * 裁剪图不会被错误映射到整屏。
   */
  async locateQuestion(
    question: string,
    shot: ScreenShot,
    opts?: { target?: string; windowTitle?: string }
  ): Promise<QuestionLocateResult | null> {
    if (!this.apiKey) return null;
    const target = (opts?.target || question || '').trim();
    if (!target) return null;
    const model = process.env.QWEN_VL_MODEL || process.env.QWEN_MODEL || this.model;
    const imageW = Math.max(1, shot.width);
    const imageH = Math.max(1, shot.height);
    const originX = shot.originX || 0;
    const originY = shot.originY || 0;
    const userText =
      `目标：${target}\n用户问题：${question}\n` +
      (opts?.windowTitle ? `窗口：${opts.windowTitle}\n` : '') +
      `图像：${imageW}x${imageH} 像素，对应屏幕 DIP 区域 ${Math.round(originX)},${Math.round(originY)} ` +
      `${Math.round(shot.screenWidth)}x${Math.round(shot.screenHeight)}。只找一个最匹配元素，返回 JSON。`;

    const t0 = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const resp = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: QUESTION_GROUNDING_PROMPT },
            {
              role: 'user',
              content: [
                { type: 'image_url', image_url: { url: shot.dataUrl } },
                { type: 'text', text: userText },
              ],
            },
          ],
          temperature: 0,
          max_tokens: 400,
          enable_thinking: false,
        }),
        signal: controller.signal,
      });
      const ms = Date.now() - t0;
      if (!resp.ok) {
        locLog('cloud HTTP ' + resp.status + ' ' + ms + 'ms model=' + model);
        return null;
      }
      const data = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
      const text = data?.choices?.[0]?.message?.content?.trim() || '';
      const parsed = this.parseQuestionResult(text, imageW, imageH);
      locLog('cloud ' + ms + 'ms model=' + model + ' target="' + target.slice(0, 24) + '" ' +
        (parsed ? 'bbox=' + parsed.bbox.map((v) => Math.round(v)).join(',') + ' label=' + parsed.label : 'no-box'));
      if (!parsed) return null;

      const [rx1, ry1, rx2, ry2] = parsed.bbox;
      let rect: Rect = {
        x: Math.round(originX + (rx1 / 1000) * shot.screenWidth),
        y: Math.round(originY + (ry1 / 1000) * shot.screenHeight),
        width: Math.max(8, Math.round(((rx2 - rx1) / 1000) * shot.screenWidth)),
        height: Math.max(8, Math.round(((ry2 - ry1) / 1000) * shot.screenHeight)),
      };
      // 小图标：至少 28x28 DIP，否则指路环看不见
      if (rect.width < 28 || rect.height < 28) {
        const cx = rect.x + rect.width / 2;
        const cy = rect.y + rect.height / 2;
        rect = {
          x: Math.round(cx - Math.max(28, rect.width) / 2),
          y: Math.round(cy - Math.max(28, rect.height) / 2),
          width: Math.max(28, rect.width),
          height: Math.max(28, rect.height),
        };
      }
      return {
        rect,
        label: parsed.label || null,
        hint: parsed.hint || null,
        model,
        latencyMs: ms,
      };
    } catch (e) {
      locLog('cloud 异常 ' + (Date.now() - t0) + 'ms ' + String(e));
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** 解析 locateQuestion 的容错 JSON（围栏/单对象/数组/特殊 box token/0-1/0-1000/绝对像素） */
  private parseQuestionResult(
    text: string,
    imageW: number,
    imageH: number
  ): { bbox: [number, number, number, number]; label: string; hint: string } | null {
    let t = (text || '').trim();
    if (!t) return null;
    const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fence) t = fence[1].trim();

    // Qwen grounding 特殊 token：<|box_start|>(x1,y1),(x2,y2)<|box_end|>
    const token = t.match(/<\|box_start\|>\s*\(?([\d.]+)\s*,\s*([\d.]+)\)?\s*[,\s]+\(?([\d.]+)\s*,\s*([\d.]+)\)?/);
    if (token) {
      const b = this.normalizeBox([+token[1], +token[2], +token[3], +token[4]], imageW, imageH);
      return b ? { bbox: b, label: '', hint: '' } : null;
    }

    // 容错：模型只回一个裸 bbox 数组 / 元组（如 [719,106,734,129]、[[...]]、
    // [{"bbox_2d":[...]}] 之外的形态）。Qwen grounding 常见此输出，之前会被当成
    // 4 个数字条目解析失败 → NOT_FOUND → 精确指路环退化成一个小点（“指路消失”）。
    const bare = this.parseBareBox(t, imageW, imageH);
    if (bare) return { bbox: bare, label: '', hint: '' };

    const objStart = t.indexOf('{');
    const arrStart = t.indexOf('[');
    let start = -1;
    let end = -1;
    let obj: unknown = null;
    if (objStart >= 0 && (arrStart < 0 || objStart < arrStart)) {
      start = objStart;
      end = t.lastIndexOf('}');
    } else if (arrStart >= 0) {
      start = arrStart;
      end = t.lastIndexOf(']');
    }
    if (start >= 0 && end > start) {
      try { obj = JSON.parse(t.slice(start, end + 1)); } catch { obj = null; }
    }
    if (!obj) return null;

    const root = obj as { found?: boolean; items?: unknown[]; bbox_2d?: unknown; label?: string; hint?: string; answer?: string };
    if (root.found === false) return null;
    let items: unknown[] = [];
    if (Array.isArray(obj)) items = obj;
    else if (Array.isArray(root.items)) items = root.items;
    else if (root.bbox_2d) items = [root];
    if (items.length === 0) return null;

    type Cand = { bbox: [number, number, number, number]; label: string; hint: string; area: number };
    const candidates: Cand[] = [];
    for (const raw of items) {
      const it = raw as { bbox_2d?: unknown; bbox?: unknown; box_2d?: unknown; label?: string; name?: string; hint?: string; answer?: string };
      const bRaw = (it.bbox_2d || it.bbox || it.box_2d) as unknown;
      if (!Array.isArray(bRaw) || bRaw.length < 4) continue;
      const b = this.normalizeBox(bRaw.map((v) => Number(v)), imageW, imageH);
      if (!b) continue;
      const area = ((b[2] - b[0]) / 1000) * ((b[3] - b[1]) / 1000);
      candidates.push({
        bbox: b,
        label: String(it.label || it.name || root.label || ''),
        hint: String(it.hint || it.answer || root.hint || root.answer || ''),
        area,
      });
    }
    if (candidates.length === 0) return null;
    // 优先第一个；若第一块过大（>40% 裁剪图），取一个更小的候选
    let chosen = candidates[0];
    if (chosen.area > 0.4) {
      const smaller = candidates.find((c) => c.area <= 0.4 && c.area > 0);
      if (smaller) chosen = smaller;
    }
    return { bbox: chosen.bbox, label: chosen.label, hint: chosen.hint };
  }

  /** 容错解析裸 bbox：[x1,y1,x2,y2] / [[x1,y1,x2,y2]] / "(x1,y1),(x2,y2)"。
   *  Qwen grounding 经常只吐坐标、不包 JSON 对象，旧解析器会把它当成 4 个数字条目丢掉。 */
  private parseBareBox(
    text: string,
    imageW: number,
    imageH: number
  ): [number, number, number, number] | null {
    const t = (text || '').trim();
    if (!t || t.includes('{')) return null; // 带 {} 的交给结构化解析，避免抢标签
    const m = t.match(/\[?\s*\(?\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)?\s*[,，]\s*\(?\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)?\s*\]?/);
    if (!m) return null;
    return this.normalizeBox([+m[1], +m[2], +m[3], +m[4]], imageW, imageH);
  }

  private normalizeBox(
    b: number[],
    imageW: number,
    imageH: number
  ): [number, number, number, number] | null {
    if (b.length < 4 || b.some((v) => !Number.isFinite(v))) return null;
    let [x1, y1, x2, y2] = b;
    const max = Math.max(x1, y1, x2, y2);
    if (max <= 1.0001) {
      x1 *= 1000; y1 *= 1000; x2 *= 1000; y2 *= 1000;
    } else if (max > 1000) {
      // 模型给了图像绝对像素
      x1 = (x1 / imageW) * 1000; x2 = (x2 / imageW) * 1000;
      y1 = (y1 / imageH) * 1000; y2 = (y2 / imageH) * 1000;
    }
    if (x1 > x2) { const tmp = x1; x1 = x2; x2 = tmp; }
    if (y1 > y2) { const tmp = y1; y1 = y2; y2 = tmp; }
    x1 = Math.max(0, Math.min(1000, x1));
    x2 = Math.max(0, Math.min(1000, x2));
    y1 = Math.max(0, Math.min(1000, y1));
    y2 = Math.max(0, Math.min(1000, y2));
    const w = x2 - x1;
    const h = y2 - y1;
    if (w < 2 || h < 2) return null;
    if ((w * h) / 1_000_000 > 0.9) return null;
    return [x1, y1, x2, y2];
  }

  /** 解析模型输出（容忍 ```json 围栏、前后杂文本、裸 bbox 数组） */
  private parseBoxes(text: string): QwenBox[] {
    let t = text.trim();
    const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fence) t = fence[1].trim();
    const start = t.indexOf('[');
    const end = t.lastIndexOf(']');
    if (start !== -1 && end > start) {
      try {
        const arr = JSON.parse(t.slice(start, end + 1));
        if (Array.isArray(arr)) {
          // 模型只回一个裸 bbox：[x1,y1,x2,y2]（0-1000 或绝对像素）
          if (arr.length >= 4 && arr.every((v) => typeof v === 'number')) {
            return [{ bbox_2d: [arr[0], arr[1], arr[2], arr[3]] }];
          }
          // 嵌套裸 bbox：[[x1,y1,x2,y2]] / [[x1,y1,x2,y2], ...]
          if (arr.length > 0 && arr.every((v) => Array.isArray(v) && v.length >= 4 && v.every((n) => typeof n === 'number'))) {
            return (arr as number[][]).map((v) => ({
              bbox_2d: [v[0], v[1], v[2], v[3]] as [number, number, number, number],
            }));
          }
          return (arr as QwenBox[]).filter((it) => it && Array.isArray(it.bbox_2d));
        }
      } catch { /* 落到下方正则容错 */ }
    }
    const m = t.match(/\[?\s*\(?\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)?\s*[,，]\s*\(?\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)?\s*\]?/);
    if (m) return [{ bbox_2d: [+m[1], +m[2], +m[3], +m[4]] }];
    return [];
  }
}
