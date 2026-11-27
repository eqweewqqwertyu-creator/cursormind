import { BrowserWindow, screen } from 'electron';
import * as path from 'path';
import type { SpriteCommand } from '../shared/types';
import { hardenFramelessWindow, refreshWindowFrame } from './frameless-harden';

let win: BrowserWindow | null = null;
let cursorTimer: NodeJS.Timeout | null = null;

/**
 * 创建覆盖层窗口：透明、置顶、无边框、点击穿透、不抢焦点。
 * 参考 MudrikNow 的透明置顶 overlay，但用更轻的自实现。
 */
export function createOverlay(): BrowserWindow {
  const display = screen.getPrimaryDisplay();
  const { width, height, x, y } = display.bounds;

  // 顶部白条修复（真因：Win11 给透明无边框窗口绘制的 DWM 装饰带——半透明白、横贯全屏、
  // 左上角带窗口标题文字"cursorMind overlay"，非页面内容）：
  //   roundedCorners: false  → 关掉 Win11 DWM 装饰（含那条带标题的 caption band），根治
  //   backgroundColor 透明   → 兜底：不给 DWM 留默认白底
  //   顶部 1px 内缩          → 上一轮的边缘线保险，无害保留
  const TOP_TRIM = 1;
  const trimY = y + TOP_TRIM;
  const trimH = Math.max(1, height - TOP_TRIM);

  win = new BrowserWindow({
    width,
    height: trimH,
    x,
    y: trimY,
    transparent: true,
    frame: false,
    resizable: false,
    movable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    fullscreenable: false,
    focusable: false,
    roundedCorners: false,        // Win11：关 DWM 装饰带（顶部白条+标题文字的来源）
    thickFrame: false,            // 去 WS_THICKFRAME：标题栏样式根源；点击触发 DWM 重绘后会把
                                  //   caption 标题栏画出来（"点一下鼠标白条出现"的真因），去掉即无 caption 可绘
    backgroundColor: '#00000000', // 显式透明底色，兜底默认白底残留
    show: false,                  // 先不显示：等首帧就绪再 showInactive，避免 DWM 缓存「带标题栏」的旧帧
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // 覆盖层永远不获得焦点（focusable:false），默认背景节流会把它当后台页：
      // rAF 被降频/暂停 → 精灵跟随发飘。覆盖层必须关掉节流。
      backgroundThrottling: false,
    },
  });

  win.setAlwaysOnTop(true, 'screen-saver');
  // 点击穿透。**不再传 forward: true**：渲染层不消费 DOM mousemove（坐标由主进程轮询推送），
  // forward 会在 Windows 上装全局低级鼠标钩子，每次鼠标移动都同步回调主进程，
  // 是「鼠标在桌面移动时整机发飘/卡顿」的已知诱因。去掉后输入链路零钩子。
  win.setIgnoreMouseEvents(true);

  // ===== 顶部白条（cursormind overlay）治理 =====
  // Electron 在 Win11 24H2/25H2 上的已知问题：transparent + frameless 窗口在焦点/合成变化后
  // 会冒出一条带窗口标题的白条（#47440 / #47946 / #39959）。这里做三件事：
  //   1) 首帧就绪后再 showInactive（不让 DWM 先看到一个「有标题栏」的窗口）；
  //   2) 加固样式 + 关 DWM 非客户区渲染（frameless-harden.ts）；
  //   3) 每次显示/像素级重绘后强制刷新窗口框，把已经冒出的白条擦掉。
  win.once('ready-to-show', () => {
    if (!win || win.isDestroyed()) return;
    win.showInactive();
    hardenFramelessWindow(win);
  });
  // 兜底：个别环境 ready-to-show 不触发，1.5s 后仍未显示就强制显示
  setTimeout(() => {
    if (win && !win.isDestroyed() && !win.isVisible()) {
      win.showInactive();
      hardenFramelessWindow(win);
    }
  }, 1500);
  win.on('show', () => hardenFramelessWindow(win));
  // 注意：透明窗口不能用 setContentProtection/WDA —— DWM 会直接丢弃合成，窗口彻底不显示

  // 页面重载/渲染进程重启后重新进入排队态
  win.webContents.on('did-start-loading', () => { rendererReady = false; });
  win.webContents.on('render-process-gone', () => { rendererReady = false; });

  // 开发期直接加载源码目录里的 renderer（不参与 tsc 编译）
  const rendererHtml = path.join(__dirname, '..', '..', 'src', 'renderer', 'index.html');
  win.loadFile(rendererHtml);

  // 高频轮询全局鼠标位置，推给渲染层做惯性跟随（窗口点击穿透，收不到可靠的 mousemove）
  startCursorPolling();

  win.on('closed', () => {
    win = null;
    stopCursorPolling();
  });

  return win;
}

/** 轮询间隔：常态 16ms(≈60Hz)；语音/圈选等精细场景 8ms(≈125Hz，120Hz 屏上胶囊/拖尾不跳格)。
 *  只移动才推 IPC：静止时零消息，避免 125Hz 的无效唤醒把渲染层一直叫醒。 */
let pollMs = 16;
let lastX = NaN, lastY = NaN;

/** 切换精细采集（语音/圈选开始时 true；结束回 false） */
export function setCursorPollingPrecise(on: boolean): void {
  const next = on ? 8 : 16;
  if (next === pollMs && cursorTimer) return;
  pollMs = next;
  if (win && !win.isDestroyed()) startCursorPolling();
}

/** 全局鼠标位置轮询，坐标 = DIP（与窗口坐标一致）。 */
function startCursorPolling(): void {
  stopCursorPolling();
  lastX = NaN; lastY = NaN;
  cursorTimer = setInterval(() => {
    if (!win || win.isDestroyed()) return;
    try {
      const p = screen.getCursorScreenPoint();
      if (p.x === lastX && p.y === lastY) return; // 静止：不重复推 IPC
      lastX = p.x; lastY = p.y;
      // 鼠标喂点钩子（语音圈选轨迹收集用；由 index.ts 注入，避免 overlay↔lasso 循环依赖）
      if (cursorHook) cursorHook(p.x, p.y);
      win.webContents.send('cursor', { x: p.x, y: p.y });
    } catch {
      // 忽略瞬时错误，下一拍重试
    }
  }, pollMs);
}

/** 注入/移除全局鼠标喂点钩子（index.ts 启动时挂 lasso.feedVoiceCursor） */
let cursorHook: ((x: number, y: number) => void) | null = null;
export function setCursorHook(fn: ((x: number, y: number) => void) | null): void {
  cursorHook = fn;
}

function stopCursorPolling(): void {
  if (cursorTimer) {
    clearInterval(cursorTimer);
    cursorTimer = null;
  }
  lastX = NaN; lastY = NaN;
}

/** 切换点击穿透（圈选时临时关闭）。同样不装 forward 钩子——overlay 不消费 DOM 鼠标事件。 */
export function setClickThrough(through: boolean): void {
  if (win && !win.isDestroyed()) {
    win.setIgnoreMouseEvents(through);
  }
}

/** 球可见性（设置面板「灵标球」开关）：隐藏时球 DOM display:none，语音/指路/优化链路全保留 */
let orbVisible = true;
export function setOrbVisible(v: boolean): void {
  orbVisible = !!v;
  sendCommand({ type: 'setOrbVisible', visible: orbVisible });
}
export function isOrbVisible(): boolean {
  return orbVisible;
}

/**
 * 渲染层就绪前到达的指令必须排队，否则会被静默丢弃：
 * 本机 GPU 合成异常时覆盖层首帧可能延迟数秒，此时按 `~` 的 toggleVoice 会丢失，
 * 表现就是「~ 没反应，先按 Ctrl+Alt+E 之后才好」。
 */
let rendererReady = false;
const pendingCommands: SpriteCommand[] = [];

/** 渲染层上报 sprite:ready 后调用：补发排队指令 */
export function markOverlayReady(): void {
  rendererReady = true;
  const w = win;
  if (!w || w.isDestroyed()) return;
  if (!w.isVisible()) {
    w.showInactive();
    hardenFramelessWindow(w);
  }
  const queued = pendingCommands.splice(0);
  for (const cmd of queued) {
    try { w.webContents.send('sprite:command', cmd); } catch { /* 忽略 */ }
  }
}

/** 向渲染进程下发精灵指令（渲染层未就绪时排队，最多保留 80 条） */
export function sendCommand(cmd: SpriteCommand): void {
  const w = win;
  if (w && !w.isDestroyed()) {
    if (!w.isVisible()) w.showInactive(); // 窗口被隐藏时补显示，否则指令画不出来
    if (rendererReady) {
      try { w.webContents.send('sprite:command', cmd); return; } catch { /* 落到队列 */ }
    }
  }
  pendingCommands.push(cmd);
  if (pendingCommands.length > 80) pendingCommands.shift();
}

export function getOverlay(): BrowserWindow | null {
  return win;
}

/** 外部（面板/看板/任务条显示隐藏、焦点切换）调用：强制刷新覆盖层窗口框，
 *  把 Win11 可能残留的标题栏白条擦掉。开销微秒级，可放心高频调用。 */
export function refreshOverlayFrame(): void {
  refreshWindowFrame(win);
}
