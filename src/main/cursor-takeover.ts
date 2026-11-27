/**
 * 系统光标替换 v2：静态保底 + 动态接管（双层光标架构的底层）。
 *
 * 三态：
 *   image  —— assets/cursor-base.png（用户提供的圆润蓝箭头）成为系统箭头。
 *             nativeImage.createFromPath → resize 56 → BGRA → RT_GROUP_CURSOR
 *             资源落盘 .cur → LoadImageW(LR_LOADFROMFILE) → SetSystemCursor。
 *             常态 idle 用它；系统级渲染零延迟，动效层挂了也有保底。
 *   blank  —— 全透明光标（CreateCursor AND全1 XOR全0）。语音/思考动效期间切到此态，
 *             overlay 渲染层在指针位画「箭头 PNG + 流光动效」接管视觉。
 *   restore—— SPI_SETCURSORS 从注册表 scheme 重载（保留用户自定义方案）。
 *
 * 热点：原图 512×584 尖端 (74,0)，56px 光标上换算 (8,1)。
 *
 * 崩溃安全（三重保险）：
 *   1. 启动自愈：userData/cursor-takeover.flag 残留（上次崩溃/强杀未还原）→ 启动立即重载 scheme；
 *   2. will-quit 正常退出还原；
 *   3. 托盘「恢复系统光标」手动兜底（空闲执行无害）。
 */
import * as fs from 'fs';
import * as path from 'path';
import { app, nativeImage } from 'electron';
import koffi from 'koffi';

const user32 = koffi.load('user32.dll');
const kernel32 = koffi.load('kernel32.dll');

/**
 * 总开关：是否启用「替换系统光标」这套功能。
 * 默认关闭（用户要求换回系统自带光标）；需要启用时设环境变量 CURSORMIND_CURSOR=1 再启动。
 * CURSORMIND_CURSOR_UI=1 = 小样模式：保留系统光标，只叠加音量辉光（渲染层 glow）。
 *
 * 关闭时的行为：
 *  - takeCursor / blankCursor 变成空操作（不再改系统光标，也不藏光标）；
 *  - 渲染层收到 enabled=false 后不画流光/辉光（系统光标原样）；
 *  - 但 initCursorTakeover 的「启动自愈」与 releaseCursor 仍保留 ——
 *    因为旧版本可能已经把系统光标换成了蓝箭头、标志文件还留在磁盘上，
 *    下次启动必须能自动还原成系统默认，否则用户的鼠标会一直是那只蓝箭头。
 */
const CURSOR_TAKEOVER_ENABLED =
  process.env.CURSORMIND_CURSOR === '1' || process.env.CURSORMIND_CURSOR_UI === '1';
/** 光标 UI 小样：保留系统光标（自定义静态图），overlay 只画音量辉光，不 blank */
const CURSOR_GLOW_ONLY = process.env.CURSORMIND_CURSOR_UI === '1';

/** 供 index.ts / 渲染层日志判断用 */
export function isCursorTakeoverEnabled(): boolean {
  return CURSOR_TAKEOVER_ENABLED;
}

export function isCursorGlowOnly(): boolean {
  return CURSOR_GLOW_ONLY;
}

// HCURSOR CreateIconFromResourceEx(PBYTE, DWORD, BOOL fIcon, DWORD dwVer, int cx, int cy, UINT Flags)
const CreateIconFromResourceEx = user32.func(
  'void* CreateIconFromResourceEx(const void* presbits, uint32_t dwResSize, int32_t fIcon, uint32_t dwVer, int32_t cxDesired, int32_t cyDesired, uint32_t Flags)'
);
// HCURSOR LoadImageW(NULL, path, IMAGE_CURSOR, 0, 0, LR_LOADFROMFILE)——落盘 .cur 加载（稳定通道）
const LoadImageW = user32.func(
  'void* LoadImageW(void* hInst, str16 name, uint32_t type, int32_t cx, int32_t cy, uint32_t fuLoad)'
);
// BOOL SetSystemCursor(HCURSOR hcur, DWORD id) —— 句柄所有权移交系统，勿手动 DestroyIcon
const SetSystemCursor = user32.func('int32_t SetSystemCursor(void* hcur, uint32_t id)');
// BOOL SystemParametersInfoW(UINT uiAction, UINT uiParam, PVOID pvParam, UINT fWinIni)
const SystemParametersInfo = user32.func(
  'int32_t SystemParametersInfoW(uint32_t uiAction, uint32_t uiParam, void* pvParam, uint32_t fWinIni)'
);
// HCURSOR CreateCursor(HINSTANCE, xHotSpot, yHotSpot, nWidth, nHeight, AND, XOR)——造全透明光标
const CreateCursor = user32.func(
  'void* CreateCursor(void* hInst, int32_t xHotSpot, int32_t yHotSpot, int32_t nWidth, int32_t nHeight, const void* pvANDPlane, const void* pvXORPlane)'
);
// GetLastError 在 kernel32（user32 无此导出）；仅诊断用
const GetLastError = kernel32.func('uint32_t GetLastError()');

const OCR_NORMAL = 32512;        // 标准箭头（唯一替换目标：I-beam/小手保持系统行为）
const SPI_SETCURSORS = 0x0057;  // 从注册表 scheme 重载全部系统光标 = 标准还原手段
const IMAGE_CURSOR = 2;
const LR_LOADFROMFILE = 0x00000010;

const CURSOR_SIZE = 56;          // 光标位图尺寸
const HOT_X = 8, HOT_Y = 1;      // 热点 = 尖端（原图 512×584 尖 (74,0) 按比例换算）

/** 光标态：image=蓝箭头（保底）blank=透明（动效接管）none=系统默认 */
type CursorMode = 'image' | 'blank' | 'none';
let mode: CursorMode = 'none';
let flagFile = '';
let curFile = '';

/** ============ RT_GROUP_CURSOR 资源构造（BGRA top-down → bottom-up DIB + AND 掩码） ============ */
function buildCursorResource(bgra: Buffer, size: number, hx: number, hy: number): Buffer {
  const andStride = Math.ceil(size / 32) * 4;  // 1bpp 行 4 字节对齐
  const andSize = andStride * size;
  const imageSize = 40 + size * size * 4 + andSize;
  const offset = 6 + 16;                        // 目录头 6B + 目录项 16B（GRPCURDIR entry）
  const res = Buffer.alloc(offset + imageSize);

  // GRPCURDIR：Reserved=0, Type=2(cursor), Count=1
  res.writeUInt16LE(0, 0);
  res.writeUInt16LE(2, 2);
  res.writeUInt16LE(1, 4);
  // 目录项：宽、高、颜色数、保留、热点、图像字节数、图像偏移
  res.writeUInt8(size & 0xff, 6);
  res.writeUInt8(size & 0xff, 7);
  res.writeUInt8(0, 8);
  res.writeUInt8(0, 9);
  res.writeUInt16LE(hx, 10);
  res.writeUInt16LE(hy, 12);
  res.writeUInt32LE(imageSize, 14);
  res.writeUInt32LE(offset, 18);

  // BITMAPINFOHEADER：biHeight = 2*size（XOR + AND 各一半）
  let p = offset;
  res.writeUInt32LE(40, p);
  res.writeUInt32LE(size, p + 4);
  res.writeUInt32LE(size * 2, p + 8);
  res.writeUInt16LE(1, p + 12);
  res.writeUInt16LE(32, p + 14);
  res.writeUInt32LE(0, p + 16);
  res.writeUInt32LE(imageSize, p + 20);
  p += 40;

  // XOR 位图：bottom-up DIB → 行序反转（getBitmap 是 top-down BGRA）
  for (let y = size - 1; y >= 0; y--) {
    bgra.copy(res, p, y * size * 4, (y + 1) * size * 4);
    p += size * 4;
  }
  // AND 掩码全 0（Buffer 已清零；32bpp 光标透明度归 alpha 通道）
  return res;
}

/** 造 HCURSOR：用户图片（assets/cursor-base.png）→ 56×56 光标 */
function makeImageCursor(): unknown | null {
  try {
    const src = nativeImage.createFromPath(
      path.join(__dirname, '..', '..', 'src', 'renderer', 'assets', 'cursor-base.png')
    );
    if (src.isEmpty()) return null;
    // 512×584 → 56 画布等比：宽 49 高 56，居中放置
    const W = Math.round(512 / 584 * CURSOR_SIZE); // ≈49
    const canvas = nativeImage.createEmpty();
    const resized = src.resize({ width: W, height: CURSOR_SIZE });
    const bgra = Buffer.alloc(CURSOR_SIZE * CURSOR_SIZE * 4, 0);
    const rb = resized.getBitmap();
    // 居中拷贝（x 偏移 = (56-49)/2 ≈ 3；热点随之 +3）
    const offX = Math.floor((CURSOR_SIZE - W) / 2);
    for (let y = 0; y < CURSOR_SIZE; y++) {
      rb.copy(bgra, (y * CURSOR_SIZE + offX) * 4, y * W * 4, (y + 1) * W * 4);
    }
    const hx = Math.round(74 / 512 * W) + offX; // ≈ 8+3=11 → 尖端热点
    const hy = 1;
    const res = buildCursorResource(bgra, CURSOR_SIZE, hx, hy);
    // 落盘通道（LoadImageW 稳定；文件也便于外部工具验证）
    fs.writeFileSync(curFile, res);
    const h = LoadImageW(null, curFile, IMAGE_CURSOR, 0, 0, LR_LOADFROMFILE);
    return h || null;
  } catch {
    return null;
  }
}

/** 造 HCURSOR：全透明 16×16（AND 全 1 + XOR 全 0 = 不可见）——动效接管期用 */
function makeBlankCursor(): unknown | null {
  try {
    const andMask = Buffer.alloc(32, 0xff); // 16px 宽 = 2 字节/行 × 16 行
    const xorMask = Buffer.alloc(32, 0x00);
    return CreateCursor(null, 0, 0, 16, 16, andMask, xorMask) || null;
  } catch {
    return null;
  }
}

/** ============ 生命周期 ============ */

const log = (m: string) => {
  try { fs.appendFileSync(path.join(app.getPath('userData'), 'cursor-debug.log'), m + '\n'); } catch { /* 忽略 */ }
};

/** 从注册表 scheme 重载系统光标（用户自定义方案不受损）+ 清接管标志 */
function restoreSystemCursors(): void {
  try {
    SystemParametersInfo(SPI_SETCURSORS, 0, null, 0);
  } catch { /* API 失败也不阻塞：下次启动自愈仍会尝试 */ }
  try {
    if (flagFile && fs.existsSync(flagFile)) fs.unlinkSync(flagFile);
  } catch { /* 标志残留只影响下次自愈（无害） */ }
  mode = 'none';
}

/** 启动自愈 + 初始化（app.whenReady 内尽早调用，userData 路径就绪后） */
export function initCursorTakeover(): void {
  flagFile = path.join(app.getPath('userData'), 'cursor-takeover.flag');
  curFile = path.join(app.getPath('userData'), 'cursormind-blue.cur');
  if (fs.existsSync(flagFile)) {
    restoreSystemCursors(); // 上次崩溃/被强杀时正处替换态：立即重载系统光标
  }
}

/** 应用光标态（幂等）：image=蓝箭头保底 blank=透明（动效接管） none=不动 */
function applyMode(target: CursorMode): boolean {
  if (target === 'none' || mode === target) return true;
  try {
    let hcur: unknown | null = null;
    if (target === 'image') hcur = makeImageCursor();
    else if (target === 'blank') hcur = makeBlankCursor();
    if (!hcur) { log('applyMode(' + target + ') 造柄失败 GetLastError=' + GetLastError()); return false; }
    if (!SetSystemCursor(hcur, OCR_NORMAL)) {
      log('applyMode(' + target + ') SetSystemCursor=0 GetLastError=' + GetLastError());
      return false;
    }
    mode = target;
    if (mode === 'image') {
      // 进入「已替换」要立标志（自愈语义）；blank 是 image 的瞬态，标志已存在
      try { fs.writeFileSync(flagFile, String(Date.now())); } catch { /* 自愈尽力而为 */ }
    }
    return true;
  } catch (e) {
    log('applyMode 异常: ' + String(e));
    return false;
  }
}

/** 替换：蓝箭头成为系统箭头（常开保底；幂等） */
export function takeCursor(): boolean {
  if (!CURSOR_TAKEOVER_ENABLED) return false; // 已停用：不碰系统光标
  return applyMode('image');
}

/** 透明：动效接管期藏掉系统光标（幂等；overlay 画箭头+流光） */
export function blankCursor(): boolean {
  if (!CURSOR_TAKEOVER_ENABLED) return false; // 已停用：不藏光标
  if (CURSOR_GLOW_ONLY) return false; // 光标 UI 小样：系统光标保持可见，只叠加辉光
  return applyMode('blank');
}

/** 还原：重载系统光标（幂等；未替换时无副作用） */
export function releaseCursor(): void {
  if (mode === 'none') {
    try { if (flagFile && fs.existsSync(flagFile)) fs.unlinkSync(flagFile); } catch { /* 忽略 */ }
    return;
  }
  restoreSystemCursors();
}

/** 手动兜底（托盘菜单）：无论是否替换态都强制重载 scheme —— 空闲时执行也无害 */
export function forceRestoreSystemCursor(): void {
  restoreSystemCursors();
}
