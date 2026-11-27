/**
 * 预热全屏帧：在用户按下 ~（面板/胶囊出现之前）截一张完整屏幕，
 * 圈选收笔时直接从这张「无灵标 UI」的帧裁图，避免拖尾/胶囊/输入卡入镜。
 *
 * 透明窗口不能用 setContentProtection（DWM 会丢弃合成），所以不能靠内容保护；
 * 也不在截图时隐藏 UI（会闪烁）。预热帧是零闪烁路径；缓存未命中时才由调用方走实时截图兜底。
 */
import { desktopCapturer, screen } from 'electron';
import { isCaptureDisabled } from './screenshot';
import { setIslandCaptureHidden } from './island';
import * as fs from 'fs';
import * as path from 'path';
import type { ScreenShot } from './screenshot';

const logFile = path.join(__dirname, '..', '..', '.temp', 'hotkey.log');
function log(msg: string): void {
  try { fs.appendFileSync(logFile, '[attach] ' + msg + '\n'); } catch { /* 忽略 */ }
}

const JPEG_QUALITY = 88;
const FRAME_WAIT_MS = 1200;

interface CachedFrame {
  displayId: string;
  displayBounds: { x: number; y: number; width: number; height: number };
  displayW: number;
  displayH: number;
  image: Electron.NativeImage;
  at: number;
}

export interface CachedCrop {
  dataUrl: string;
  width: number;
  height: number;
  image: Electron.NativeImage;
}

let frame: CachedFrame | null = null;
let pending: Promise<CachedFrame | null> | null = null;
let generation = 0;

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 按当前光标所在屏预热一张全屏帧（异步；返回的 Promise 在截图完成/失败后 resolve） */
export function warmFrame(): Promise<void> {
  if (isCaptureDisabled()) { frame = null; return Promise.resolve(); } // 截图安全模式
  const myGen = ++generation;
  frame = null; // 新一轮：旧帧作废；新帧失败则走实时兜底，不能误用上一轮旧画面
  const started = Date.now();
  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  log('预热帧 start display=' + display.id + ' ' + display.size.width + 'x' + display.size.height + '@' + display.scaleFactor);
  pending = (async (): Promise<CachedFrame | null> => {
    // 预热帧是「无灵标 UI」的干净帧：截图前把灵动岛也藏起来，等一帧合成后再抓。
    setIslandCaptureHidden(true);
    try {
      await delay(16);
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: {
          width: Math.round(display.size.width * display.scaleFactor),
          height: Math.round(display.size.height * display.scaleFactor),
        },
      });
      if (!sources || sources.length === 0) return null;
      const target = sources.find((s) => s.display_id === String(display.id)) || sources[0];
      if (!target || target.thumbnail.isEmpty()) return null;
      return {
        displayId: String(display.id),
        displayBounds: { ...display.bounds },
        displayW: display.size.width,
        displayH: display.size.height,
        image: target.thumbnail,
        at: Date.now(),
      };
    } catch (e) {
      log('预热帧失败 ' + String(e));
      return null;
    } finally {
      setIslandCaptureHidden(false);
    }
  })();
  const mine = pending;
  return mine.then((f) => {
    if (myGen !== generation) return; // 已被新一轮覆盖/清理
    if (f) {
      frame = f;
      log('预热帧 ready ' + (Date.now() - started) + 'ms ' + f.image.getSize().width + 'x' + f.image.getSize().height);
    } else {
      log('预热帧 null');
    }
  });
}

async function waitFrame(): Promise<CachedFrame | null> {
  if (pending) {
    const f = await Promise.race([pending, delay(FRAME_WAIT_MS).then(() => null)]);
    if (f) return f;
  }
  return frame;
}

/** 从预热帧裁出圈选区域；display 不一致/帧缺失返回 null（调用方走实时兜底） */
export async function cropCached(
  rect: { x: number; y: number; width: number; height: number },
  pad = 32
): Promise<CachedCrop | null> {
  const f = await waitFrame();
  if (!f) return null;
  const center = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  const display = screen.getDisplayNearestPoint(center);
  if (String(display.id) !== f.displayId) {
    log('帧 miss：display 不一致 ' + display.id + '≠' + f.displayId);
    return null;
  }
  try {
    const size = f.image.getSize();
    const sx = size.width / f.displayW;
    const sy = size.height / f.displayH;
    const x0 = Math.round((rect.x - display.bounds.x - pad) * sx);
    const y0 = Math.round((rect.y - display.bounds.y - pad) * sy);
    const w0 = Math.round((rect.width + pad * 2) * sx);
    const h0 = Math.round((rect.height + pad * 2) * sy);
    const cx = Math.max(0, Math.min(x0, size.width - 8));
    const cy = Math.max(0, Math.min(y0, size.height - 8));
    const cw = Math.max(8, Math.min(w0, size.width - cx));
    const ch = Math.max(8, Math.min(h0, size.height - cy));
    let cropped = f.image.crop({ x: cx, y: cy, width: cw, height: ch });
    const cs = cropped.getSize();
    const maxSide = Math.max(cs.width, cs.height);
    if (maxSide < 320) {
      const k = Math.min(3, Math.ceil(320 / Math.max(1, maxSide)));
      if (k > 1) cropped = cropped.resize({ width: cs.width * k, height: cs.height * k });
    }
    const out = cropped.getSize();
    const jpeg = cropped.toJPEG(JPEG_QUALITY);
    log('帧命中 ' + out.width + 'x' + out.height + ' 帧龄=' + (Date.now() - f.at) + 'ms');
    return {
      dataUrl: 'data:image/jpeg;base64,' + jpeg.toString('base64'),
      width: out.width,
      height: out.height,
      image: cropped,
    };
  } catch (e) {
    log('帧裁图失败 ' + String(e));
    return null;
  }
}

/**
 * 把预热帧（物理像素）按 display.size 缩成 DIP 尺寸，作为 Agent/Qwen 的 ScreenShot。
 * 打字态不必再截一次全屏（预热帧本就是面板出现前、星芒隐藏时抓的）。
 */
export async function getCachedShot(maxAgeMs = 15_000): Promise<ScreenShot | null> {
  const f = await waitFrame();
  if (!f || Date.now() - f.at > maxAgeMs) return null;
  try {
    let img = f.image;
    const size = img.getSize();
    const w = Math.max(1, Math.round(f.displayW));
    const h = Math.max(1, Math.round(f.displayH));
    if (size.width !== w || size.height !== h) img = img.resize({ width: w, height: h });
    const out = img.getSize();
    const jpeg = img.toJPEG(88);
    return {
      dataUrl: 'data:image/jpeg;base64,' + jpeg.toString('base64'),
      width: out.width,
      height: out.height,
      screenWidth: f.displayW,
      screenHeight: f.displayH,
      originX: 0,
      originY: 0,
    };
  } catch {
    return null;
  }
}

/** 释放预热帧（Esc/提交/清空时；下一轮 warmFrame 会覆盖） */
export function clearFrame(): void {
  generation++;
  frame = null;
  pending = null;
}
