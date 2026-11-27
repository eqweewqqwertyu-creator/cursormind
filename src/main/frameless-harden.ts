/**
 * 无边框透明窗口「标题栏残留」治理（Windows）。
 *
 * 背景：Win11 24H2/25H2 + Electron 35 上，transparent + frame:false 的窗口
 * 在某些焦点/合成变化后会冒出一条带窗口标题的白条（Electron 已知问题：
 * #47440 / #47946 / #39959）。样式里其实没有 WS_CAPTION，属于 DWM 侧的残留帧。
 *
 * 对策（双保险，都不改窗口位置/大小，不闪）：
 *   1. hardenFramelessWindow()：启动时把「可画非客户区」的样式位全部摘掉，
 *      并让 DWM 关闭非客户区渲染（DWMWA_NCRENDERING_POLICY = DISABLED）；
 *   2. refreshWindowFrame()：在窗口显示/隐藏/焦点切换后强制一次 SWP_FRAMECHANGED，
 *      让 DWM 丢弃旧的非客户区缓存 —— 这一步能把已经冒出来的白条擦掉。
 *
 * 所有调用都要 try/catch：拿不到 HWND 或 API 失败时静默跳过，不影响主链路。
 */
import { BrowserWindow } from 'electron';
import koffi from 'koffi';

const user32 = koffi.load('user32.dll');
const dwmapi = koffi.load('dwmapi.dll');

const GetWindowLongW = user32.func('int32_t GetWindowLongW(uint64_t hWnd, int32_t nIndex)');
const SetWindowLongW = user32.func('int32_t SetWindowLongW(uint64_t hWnd, int32_t nIndex, int32_t dwNewLong)');
const SetWindowPos = user32.func(
  'int32_t SetWindowPos(uint64_t hWnd, uint64_t hWndInsertAfter, int32_t X, int32_t Y, int32_t cx, int32_t cy, uint32_t uFlags)'
);
const RedrawWindow = user32.func('int32_t RedrawWindow(uint64_t hWnd, void* lprcUpdate, void* hrgnUpdate, uint32_t flags)');
const DwmSetWindowAttribute = dwmapi.func(
  'int32_t DwmSetWindowAttribute(uint64_t hwnd, uint32_t dwAttribute, void* pvAttribute, uint32_t cbAttribute)'
);

const GWL_STYLE = -16;
const WS_CAPTION = 0x00c00000;
const WS_THICKFRAME = 0x00040000;
const WS_SYSMENU = 0x00080000;
const WS_MINIMIZEBOX = 0x00020000;
const WS_MAXIMIZEBOX = 0x00010000;
const WS_BORDER = 0x00800000;
const WS_DLGFRAME = 0x00400000;
const STYLE_MASK = WS_CAPTION | WS_THICKFRAME | WS_SYSMENU | WS_MINIMIZEBOX | WS_MAXIMIZEBOX | WS_BORDER | WS_DLGFRAME;

const SWP_NOSIZE = 0x0001;
const SWP_NOMOVE = 0x0002;
const SWP_NOZORDER = 0x0004;
const SWP_NOACTIVATE = 0x0010;
const SWP_FRAMECHANGED = 0x0020;
const SWP_FLAGS = SWP_NOSIZE | SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED;

const RDW_INVALIDATE = 0x0001;
const RDW_ALLCHILDREN = 0x0080;
const RDW_FRAME = 0x0400;
const RDW_UPDATENOW = 0x0100;

const DWMWA_NCRENDERING_POLICY = 2;
const DWMNCRP_DISABLED = 1;

function hwndOf(win: BrowserWindow | null | undefined): bigint | null {
  try {
    if (!win || win.isDestroyed()) return null;
    const buf = win.getNativeWindowHandle();
    if (buf.length < 8) return null;
    return buf.readBigUInt64LE(0);
  } catch {
    return null;
  }
}

/** 一次性加固：摘掉能画标题栏的样式位 + 关闭 DWM 非客户区渲染。幂等，可重复调用。 */
export function hardenFramelessWindow(win: BrowserWindow | null | undefined): void {
  const h = hwndOf(win);
  if (h === null) return;
  try {
    const style = GetWindowLongW(h, GWL_STYLE);
    const stripped = style & ~STYLE_MASK;
    if (stripped !== style) SetWindowLongW(h, GWL_STYLE, stripped);
  } catch {
    /* 样式读写失败：不阻塞 */
  }
  try {
    const policy = Buffer.alloc(4);
    policy.writeInt32LE(DWMNCRP_DISABLED, 0);
    DwmSetWindowAttribute(h, DWMWA_NCRENDERING_POLICY, policy, 4);
  } catch {
    /* 老系统/驱动不支持该属性：忽略 */
  }
  refreshWindowFrame(win);
}

/** 强制 DWM 重建非客户区并重绘窗口框（只重绘帧，不动位置/大小、不抢焦点）。 */
export function refreshWindowFrame(win: BrowserWindow | null | undefined): void {
  const h = hwndOf(win);
  if (h === null) return;
  try {
    SetWindowPos(h, 0n, 0, 0, 0, 0, SWP_FLAGS);
  } catch {
    /* 忽略 */
  }
  try {
    // 注意：不要带 RDW_ERASE —— 透明窗口被擦背景会闪白
    RedrawWindow(h, null, null, RDW_FRAME | RDW_INVALIDATE | RDW_ALLCHILDREN | RDW_UPDATENOW);
  } catch {
    /* 忽略 */
  }
}
