import { desktopCapturer, screen, nativeImage } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { setIslandCaptureHidden } from './island';

/**
 * 截图安全模式：本机 GPU 合成链路损坏时（GPU 进程反复 0xC0000005），
 * desktopCapturer 会把主进程一起带崩（JS 层 try/catch 拦不住原生崩溃）。
 * 策略：截图前落一个「进行中」标记，成功后删除；启动时发现标记残留，
 * 说明上次正是死在截图里 → 本次运行禁用截图，应用照常可用（只是无法指路）。
 * 也可用 CURSORMIND_CAPTURE=0 手动禁用。
 */
const INFLIGHT = path.join(__dirname, '..', '..', '.temp', 'capture-inflight');
const DISABLED_FLAG = path.join(__dirname, '..', '..', '.temp', 'capture-disabled');
let captureDisabled = process.env.CURSORMIND_CAPTURE === '0';
let inflightArmed = false;

export function isCaptureDisabled(): boolean {
  return captureDisabled;
}

/** 启动时调用：
 *  - 有 capture-disabled 标记 → 持续禁用（修好机器后删掉该文件即可恢复）；
 *  - 上次死在截图里（inflight 残留）→ 写入 capture-disabled，本次起禁用；
 *  - CURSORMIND_CAPTURE=1 → 强制恢复并清标记。 */
export function initCaptureGuard(): void {
  const forceOn = process.env.CURSORMIND_CAPTURE === '1';
  try {
    if (forceOn) {
      if (fs.existsSync(DISABLED_FLAG)) fs.unlinkSync(DISABLED_FLAG);
      if (fs.existsSync(INFLIGHT)) fs.unlinkSync(INFLIGHT);
      captureDisabled = false;
    } else {
      if (fs.existsSync(INFLIGHT)) {
        fs.unlinkSync(INFLIGHT);
        fs.writeFileSync(DISABLED_FLAG, String(Date.now()));
      }
      if (fs.existsSync(DISABLED_FLAG)) captureDisabled = true;
    }
  } catch { /* 忽略 */ }
  if (captureDisabled) {
    try {
      fs.appendFileSync(path.join(__dirname, '..', '..', '.temp', 'hotkey.log'),
        '[capture] 截图已禁用（上次死在截图或 CURSORMIND_CAPTURE=0）：指路/圈选不可用；' +
        '恢复：删除 .temp\\capture-disabled，或用 CURSORMIND_CAPTURE=1 启动\n');
    } catch { /* 忽略 */ }
  }
}

function armInflight(): void {
  try { fs.mkdirSync(path.dirname(INFLIGHT), { recursive: true }); fs.writeFileSync(INFLIGHT, String(Date.now())); inflightArmed = true; } catch { /* 忽略 */ }
}
function disarmInflight(): void {
  if (!inflightArmed) return;
  inflightArmed = false;
  try { if (fs.existsSync(INFLIGHT)) fs.unlinkSync(INFLIGHT); } catch { /* 忽略 */ }
}


export interface ScreenShot {
  /** data URL（data:image/jpeg;base64,...） */
  dataUrl: string;
  /** 截图的像素尺寸（发送给模型时作为坐标系声明） */
  width: number;
  height: number;
  /** 屏幕逻辑尺寸（DIP，用于坐标换算） */
  screenWidth: number;
  screenHeight: number;
  /** 裁剪图左上角在屏幕上的 DIP 偏移（全屏图为 0/undefined） */
  originX?: number;
  originY?: number;
}

/**
 * 从一张 DIP 截图里裁出屏幕 DIP 矩形区域，返回带 origin 的新 ScreenShot。
 * 用于给 Qwen 发「前台窗口局部图」；坐标映射只认 screenWidth/Height + origin。
 */
export function cropShot(
  shot: ScreenShot,
  rectDip: { x: number; y: number; width: number; height: number },
  pad = 16
): ScreenShot | null {
  try {
    const img = nativeImage.createFromDataURL(shot.dataUrl);
    if (img.isEmpty()) return null;
    const size = img.getSize();
    const baseX = shot.originX || 0;
    const baseY = shot.originY || 0;
    // rectDip 是屏幕 DIP；先转成该截图内的局部 DIP（截图 DIP 尺寸 = screenWidth/Height）
    const scaleX = size.width / Math.max(1, shot.screenWidth);
    const scaleY = size.height / Math.max(1, shot.screenHeight);
    let x = Math.floor((rectDip.x - baseX - pad) * scaleX);
    let y = Math.floor((rectDip.y - baseY - pad) * scaleY);
    let w = Math.ceil((rectDip.width + pad * 2) * scaleX);
    let h = Math.ceil((rectDip.height + pad * 2) * scaleY);
    x = Math.max(0, Math.min(x, size.width - 8));
    y = Math.max(0, Math.min(y, size.height - 8));
    w = Math.max(8, Math.min(w, size.width - x));
    h = Math.max(8, Math.min(h, size.height - y));
    let cropped = img.crop({ x, y, width: w, height: h });
    const maxSide = Math.max(w, h);
    if (maxSide > 1600) {
      const k = 1600 / maxSide;
      cropped = cropped.resize({ width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)) });
    }
    const out = cropped.getSize();
    const jpeg = cropped.toJPEG(90);
    return {
      dataUrl: 'data:image/jpeg;base64,' + jpeg.toString('base64'),
      width: out.width,
      height: out.height,
      screenWidth: w / scaleX,
      screenHeight: h / scaleY,
      originX: baseX + x / scaleX,
      originY: baseY + y / scaleY,
    };
  } catch {
    return null;
  }
}

interface RawGrab {
  image: Electron.NativeImage;
  /** 实际图像像素尺寸（≈DIP 尺寸） */
  width: number;
  height: number;
  /** 屏幕 DIP 尺寸 */
  screenWidth: number;
  screenHeight: number;
}

/**
 * 底层捕获：返回原生 NativeImage（未编码）。
 * 供圈选等需要「在原始位图上裁剪」的调用方使用——避免 dataUrl 路径的
 * 全屏 JPEG 编码 → 解码 → 再编码 双重损耗（约省 100-200ms 且画质无损）。
 */
async function grabRaw(): Promise<RawGrab | null> {
  if (captureDisabled) return null;
  const display = screen.getPrimaryDisplay();
  const { width, height } = display.size;
  // 灵动岛常驻顶部中央：截图前先藏起来，避免它进入视觉图/挡住顶部控件。
  // 计数器支持并发截图；等 16ms 让 DWM 合成一帧后再抓。
  setIslandCaptureHidden(true);
  try {
    await new Promise((r) => setTimeout(r, 16));
    // 按 DIP 尺寸取图（实测 1536×864 下模型估坐标精准；物理像素大图反而劣化估读）
    armInflight();
    let sources: Electron.DesktopCapturerSource[] = [];
    try {
      sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width, height },
      });
    } finally {
      disarmInflight();
    }
    if (!sources || sources.length === 0) return null;
  const primary =
    sources.find((s) => s.display_id === String(display.id)) || sources[0];
  if (!primary) return null;
  const thumb = primary.thumbnail;
  if (thumb.isEmpty()) return null;
  const size = thumb.getSize();
  return {
      image: thumb,
      width: size.width,
      height: size.height,
      screenWidth: width,
      screenHeight: height,
    };
  } finally {
    setIslandCaptureHidden(false);
  }
}

/**
 * 截取主屏幕。
 *
 * 性能要点（对标 heyClicky DXGI 常驻通道的等效优化）：
 * - JPEG 编码替代 PNG：1920×1080 的 PNG 编码约 600-900ms，JPEG q82 约 50-150ms；
 *   模型侧图片本就会缩到 ~800×800，JPEG 质量无感知损失。
 * - 缩略图按物理屏尺寸取，避免二次缩放。
 * - 启动时调一次 warmupCapture() 预热 GPU 捕获通道，首次提问不再承担初始化开销。
 * - 多屏时按 display_id 找主屏。
 */
const JPEG_QUALITY = 92;

export async function captureScreen(): Promise<ScreenShot | null> {
  try {
    const raw = await grabRaw();
    if (!raw) return null;
    const jpeg = raw.image.toJPEG(JPEG_QUALITY);
    return {
      dataUrl: 'data:image/jpeg;base64,' + jpeg.toString('base64'),
      width: raw.width,
      height: raw.height,
      screenWidth: raw.screenWidth,
      screenHeight: raw.screenHeight,
    };
  } catch {
    return null;
  }
}

/**
 * 圈选区域截图：全屏原生位图 → 按 DIP rect 裁剪 → 裁剪图 JPEG 编码。
 * 与截图像素坐标同尺度（thumbnail 按 DIP 尺寸取图），小区域自动放大提升可读性。
 */
export async function captureRegionImage(rect: { x: number; y: number; width: number; height: number }): Promise<{ dataUrl: string; width: number; height: number } | null> {
  try {
    const raw = await grabRaw();
    if (!raw) return null;
    const pad = 8;
    let x = Math.max(0, Math.floor(rect.x - pad));
    let y = Math.max(0, Math.floor(rect.y - pad));
    let w = Math.min(raw.width - x, Math.ceil(rect.width + pad * 2));
    let h = Math.min(raw.height - y, Math.ceil(rect.height + pad * 2));
    if (w < 4 || h < 4) return null;
    let img: Electron.NativeImage = raw.image.crop({ x, y, width: w, height: h });
    if (img.isEmpty()) return null;
    // 小区域放大提升模型可读性（vision 模型对小图分辨力有限）
    const maxSide = Math.max(w, h);
    if (maxSide < 280) {
      const k = Math.min(3, Math.ceil(280 / maxSide));
      img = img.resize({ width: w * k, height: h * k });
    }
    const outSize = img.getSize();
    const jpeg = img.toJPEG(JPEG_QUALITY);
    return {
      dataUrl: 'data:image/jpeg;base64,' + jpeg.toString('base64'),
      width: outSize.width,
      height: outSize.height,
    };
  } catch {
    return null;
  }
}

/** 预热捕获通道（启动时调用；结果丢弃，只为把 GPU/编码路径热起来） */
export async function warmupCapture(): Promise<void> {
  try {
    await grabRaw();
  } catch { /* 预热失败不影响正式截图 */ }
}
