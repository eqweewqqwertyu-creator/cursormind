/**
 * 顶部灵动岛（CursorMind Island）主进程层。
 *
 * 设计要点（与任务条 taskstrip 的区别）：
 *  - 一个固定 480×620 的透明「舞台」窗口，顶部居中；可见内容在窗口内用 CSS 从
 *    168×36 长到 460×500，窗口 bounds 不动，避免 setBounds 与 CSS 动画互相打架；
 *  - 透明区域点击穿透：渲染层上报 #island 可见矩形，主进程 25ms 轮询光标 +
 *    setIgnoreMouseEvents。刻意不用 forward:true（会装全局低级鼠标钩子）。
 *  - 任务数据不在这里维护：dshRunner 是唯一 source of truth，index.ts 把
 *    setBgTaskListener(syncIslandTasks) 接进来；这里只做视图快照/排序/节流。
 *  - 语音/思考是临时态，由 index.ts 在 ~ / ASR / 路由点写入；不影响后台任务。
 */
import { BrowserWindow, ipcMain, screen } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { hardenFramelessWindow, refreshWindowFrame } from './frameless-harden';
import { refreshOverlayFrame } from './overlay';
import type { BgTaskView } from './dshRunner';

export type IslandVoice = 'off' | 'listening' | 'recognizing' | 'thinking';

export interface IslandTask {
  id: string;
  title: string;
  status: BgTaskView['status'];
  phase: BgTaskView['phase'];
  step: number;
  currentToolLabel: string;
  toolState: BgTaskView['toolState'];
  skills: string[];
  startedAt: number;
  endedAt: number | null;
  inTok: number;
  outTok: number;
  hasResult: boolean;
  cancelRequested: boolean;
  lastError: string;
}

export interface IslandSnapshot {
  tasks: IslandTask[];
  voice: IslandVoice;
  voiceText: string;
  thinking: boolean;
  thinkingText: string;
  enabled: boolean;
  demo: boolean;
  ts: number;
}

export interface IslandHandlers {
  onCancel(id: string): void;
  onView(id: string): void;
  onRemove(id: string): void;
  onClearFinished(): void;
  onOpenPanel(): void;
  onOpenSettings(): void;
}

const STAGE_W = 480;
const STAGE_H = 620;
const POLL_MS = 25;
const SEND_COALESCE_MS = 40;
const VOICE_WATCHDOG_MS = 30_000;

const logFile = path.join(__dirname, '..', '..', '.temp', 'hotkey.log');
function ilog(msg: string): void {
  try { fs.appendFileSync(logFile, '[island] ' + msg + '\n'); } catch { /* 忽略 */ }
}

let win: BrowserWindow | null = null;
let handlers: IslandHandlers | null = null;
let ipcInited = false;
let rendererReady = false;

let tasks: IslandTask[] = [];
let voice: IslandVoice = 'off';
let voiceText = '';
let thinking = false;
let thinkingText = '';
let enabled = true;
let demo = process.env.CURSORMIND_ISLAND_DEMO === '1';
let lastSentJson = '';

let sendTimer: NodeJS.Timeout | null = null;
let pollTimer: NodeJS.Timeout | null = null;
let voiceWatchdog: NodeJS.Timeout | null = null;
let demoTimer: NodeJS.Timeout | null = null;

interface HitBox { x: number; y: number; width: number; height: number }
let hitbox: HitBox | null = null;
let insideNow = false;
let ignoringNow = true;

// 截图隔离：计数器，支持并发截图；只有真正可见的岛才恢复
let captureHideCount = 0;
let captureWasVisible = false;

let screenBound = false;

function workArea(): Electron.Rectangle {
  return screen.getPrimaryDisplay().workArea;
}

function position(): void {
  if (!win || win.isDestroyed()) return;
  const wa = workArea();
  win.setBounds({
    x: wa.x + Math.round((wa.width - STAGE_W) / 2),
    y: wa.y - 4,
    width: STAGE_W,
    height: STAGE_H,
  }, false);
}

function refreshAll(): void {
  if (!win || win.isDestroyed()) return;
  hardenFramelessWindow(win);
  setTimeout(() => {
    if (!win || win.isDestroyed()) return;
    hardenFramelessWindow(win);
    refreshWindowFrame(win);
    refreshOverlayFrame();
  }, 80);
}

/** 显示/焦点变化后补几拍刷新：DWM 可能在 show/moveTop 之后才把旧的非客户区帧合成出来。
 *  只重绘窗口框，不动位置/大小、不抢焦点。 */
function refreshBurst(): void {
  if (!win || win.isDestroyed()) return;
  [0, 60, 180, 420, 900].forEach((ms) => {
    setTimeout(() => {
      if (!win || win.isDestroyed()) return;
      hardenFramelessWindow(win);
      refreshWindowFrame(win);
    }, ms);
  });
}

function snapshot(): IslandSnapshot {
  return {
    tasks,
    voice,
    voiceText,
    thinking,
    thinkingText,
    enabled,
    demo,
    ts: Date.now(),
  };
}

function sendNow(): void {
  if (!win || win.isDestroyed() || !rendererReady) return;
  const json = JSON.stringify(snapshot());
  if (json === lastSentJson) return;
  lastSentJson = json;
  try { win.webContents.send('island:data', json); } catch { /* 忽略 */ }
}

function scheduleSend(): void {
  if (sendTimer) return;
  sendTimer = setTimeout(() => {
    sendTimer = null;
    sendNow();
  }, SEND_COALESCE_MS);
}

function rank(t: IslandTask): number {
  if (t.status === 'running') return 0;
  if (t.status === 'queued') return 1;
  return 2;
}

function toIslandTask(v: BgTaskView): IslandTask {
  return {
    id: v.id,
    title: v.title,
    status: v.status,
    phase: v.phase,
    step: v.step,
    currentToolLabel: v.currentToolLabel || '',
    toolState: v.toolState || '',
    skills: Array.isArray(v.skills) ? v.skills.slice(0, 3) : [],
    startedAt: v.startedAt,
    endedAt: v.endedAt,
    inTok: v.inTok,
    outTok: v.outTok,
    hasResult: !!v.finalText,
    cancelRequested: !!v.cancelRequested,
    lastError: v.lastError || '',
  };
}

/** dshRunner → island：全量任务视图（40ms 合并，渲染层只拿精简副本） */
export function syncIslandTasks(views: BgTaskView[]): void {
  const next = views.map(toIslandTask);
  next.sort((a, b) => {
    const r = rank(a) - rank(b);
    if (r !== 0) return r;
    if (a.status === 'running' && b.status === 'running') return a.startedAt - b.startedAt;
    return (b.endedAt || 0) - (a.endedAt || 0);
  });
  tasks = next;
  if (next.length > 0 && demo) {
    // 真实任务出现时演示数据立即让位
    demo = false;
    if (demoTimer) { clearInterval(demoTimer); demoTimer = null; }
  }
  scheduleSend();
}

/** 语音态：listening / recognizing / thinking / off（30s 看门狗防卡住） */
export function setIslandVoice(phase: IslandVoice, text = ''): void {
  voice = phase;
  voiceText = String(text || '').slice(0, 40);
  if (voiceWatchdog) { clearTimeout(voiceWatchdog); voiceWatchdog = null; }
  if (phase !== 'off') {
    const at = phase;
    voiceWatchdog = setTimeout(() => {
      voiceWatchdog = null;
      if (voice === at) {
        ilog('语音态看门狗复位 ' + at);
        voice = 'off';
        voiceText = '';
        scheduleSend();
      }
    }, VOICE_WATCHDOG_MS);
  }
  scheduleSend();
}

/** 视觉/agent 思考态：只影响灵动岛 pill，不影响后台任务。
 *  进入/退出思考都清掉语音瞬态，避免 ASR 的 recognizing 卡在 pill 上。 */
export function setIslandThinking(on: boolean, text = ''): void {
  thinking = !!on;
  thinkingText = String(text || '').slice(0, 60);
  voice = 'off';
  voiceText = '';
  if (voiceWatchdog) { clearTimeout(voiceWatchdog); voiceWatchdog = null; }
  scheduleSend();
}

export function setIslandHandlers(h: IslandHandlers | null): void {
  handlers = h;
}

export function showIsland(opts?: { expand?: boolean }): void {
  enabled = true;
  if (!win || win.isDestroyed()) {
    createIsland();
    if (!win || win.isDestroyed()) return;
  }
  position();
  if (!win.isVisible()) win.showInactive();
  hardenFramelessWindow(win);
  startPolling();
  // 不在轮询里 moveTop：moveTop 会让 DWM 重新评估非客户区，可能把旧标题栏帧合成出来
  refreshBurst();
  sendNow();
  if (opts?.expand) {
    win.webContents.send('island:open');
    try { win.focus(); } catch { /* 忽略 */ }
  }
  ilog('显示' + (opts?.expand ? '（展开）' : ''));
}

export function hideIsland(): void {
  enabled = false;
  if (win && !win.isDestroyed()) {
    win.webContents.send('island:collapse');
    win.hide();
  }
  stopPolling();
  ilog('隐藏');
}

export function collapseIsland(): void {
  if (win && !win.isDestroyed()) win.webContents.send('island:collapse');
}

/**
 * 截图隔离：grabRaw / warmFrame 抓屏前把岛藏起来，抓完恢复。
 * 计数器支持并发截图；只有岛本来可见才恢复（用户主动隐藏时不打扰）。
 */
export function setIslandCaptureHidden(on: boolean): void {
  if (process.env.CURSORMIND_ISLAND_CAPTURE_HIDE === '0') return;
  if (!win || win.isDestroyed()) return;
  if (on) {
    captureHideCount++;
    if (captureHideCount === 1 && win.isVisible()) {
      captureWasVisible = true;
      win.hide();
      stopPolling();
      ilog('截图隔离：隐藏');
    }
    return;
  }
  captureHideCount = Math.max(0, captureHideCount - 1);
  if (captureHideCount === 0 && captureWasVisible) {
    captureWasVisible = false;
    if (enabled) {
      win.showInactive();
      hardenFramelessWindow(win);
      startPolling();
      ilog('截图隔离：恢复');
    }
  }
}

function startPolling(): void {
  if (!win || win.isDestroyed()) return;
  if (!pollTimer) {
    ignoringNow = false;
    win.setIgnoreMouseEvents(false);
    pollTimer = setInterval(pollCursor, POLL_MS);
  }
  pollCursor();
}

function stopPolling(): void {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  hitbox = null;
  insideNow = false;
  ignoringNow = true;
  if (win && !win.isDestroyed()) win.setIgnoreMouseEvents(true);
}

function pollCursor(): void {
  if (!win || win.isDestroyed() || !win.isVisible()) {
    stopPolling();
    return;
  }
  if (!hitbox) {
    // 渲染层还没上报可见矩形：先整体穿透
    if (!ignoringNow) { ignoringNow = true; win.setIgnoreMouseEvents(true); }
    return;
  }
  const p = screen.getCursorScreenPoint();
  const b = win.getBounds();
  const lx = p.x - b.x;
  const ly = p.y - b.y;
  // 进/出滞回：进入用 -1px 收缩，离开用 +2px 扩张，避免边缘抖动
  const pad = insideNow ? 2 : -1;
  const hit =
    lx >= hitbox.x - pad && lx <= hitbox.x + hitbox.width + pad &&
    ly >= hitbox.y - pad && ly <= hitbox.y + hitbox.height + pad;

  if (hit !== insideNow) {
    insideNow = hit;
    try { win.webContents.send('island:cursor', hit); } catch { /* 忽略 */ }
  }
  const ignore = !hit;
  if (ignore !== ignoringNow) {
    ignoringNow = ignore;
    win.setIgnoreMouseEvents(ignore);
  }
}

function reposition(): void {
  position();
  pollCursor();
}

function bindScreen(): void {
  if (screenBound) return;
  screenBound = true;
  screen.on('display-metrics-changed', reposition);
  screen.on('display-added', reposition);
  screen.on('display-removed', reposition);
}

function unbindScreen(): void {
  if (!screenBound) return;
  screenBound = false;
  screen.removeListener('display-metrics-changed', reposition);
  screen.removeListener('display-added', reposition);
  screen.removeListener('display-removed', reposition);
}

function initIpc(): void {
  if (ipcInited) return;
  ipcInited = true;

  ipcMain.on('island:load', () => { sendNow(); });
  ipcMain.on('island:ready', () => {
    rendererReady = true;
    sendNow();
  });
  ipcMain.on('island:bounds', (_e, rect: unknown) => {
    const r = rect as { x?: unknown; y?: unknown; width?: unknown; height?: unknown };
    const x = Number(r && r.x), y = Number(r && r.y);
    const w = Number(r && r.width), h = Number(r && r.height);
    if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return;
    hitbox = {
      x: Math.max(0, x),
      y: Math.max(0, y),
      width: Math.min(STAGE_W, w),
      height: Math.min(STAGE_H, h),
    };
  });
  ipcMain.on('island:engage', () => {
    if (win && !win.isDestroyed()) {
      try { win.focus(); } catch { /* 忽略 */ }
    }
  });
  ipcMain.on('island:cancel', (_e, id: unknown) => handlers?.onCancel(String(id || '')));
  ipcMain.on('island:view', (_e, id: unknown) => {
    handlers?.onView(String(id || ''));
    collapseIsland();
  });
  ipcMain.on('island:remove', (_e, id: unknown) => handlers?.onRemove(String(id || '')));
  ipcMain.on('island:clear-finished', () => handlers?.onClearFinished());
  ipcMain.on('island:hide', () => hideIsland());
  ipcMain.on('island:open-panel', () => {
    handlers?.onOpenPanel();
    collapseIsland();
  });
  ipcMain.on('island:open-settings', () => {
    handlers?.onOpenSettings();
    collapseIsland();
  });
}

export function createIsland(): BrowserWindow | null {
  if (win && !win.isDestroyed()) return win;
  if (process.env.CURSORMIND_ISLAND === '0') return null;

  try {
    const wa = workArea();
    win = new BrowserWindow({
      width: STAGE_W,
      height: STAGE_H,
      x: wa.x + Math.round((wa.width - STAGE_W) / 2),
      y: wa.y - 4,
      transparent: true,
      frame: false,
      resizable: false,
      movable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      hasShadow: false,
      fullscreenable: false,
      roundedCorners: false,
      thickFrame: false,
      backgroundColor: '#00000000',
      focusable: true, // 点击岛体/按钮时能 focus；启动用 showInactive 不抢焦点
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        // 常驻动效不能因为窗口不聚焦被 Chromium 节流
        backgroundThrottling: false,
      },
    });

    win.setAlwaysOnTop(true, 'screen-saver');
    win.setIgnoreMouseEvents(true);
    hardenFramelessWindow(win);

    win.once('ready-to-show', () => {
      if (!win || win.isDestroyed()) return;
      showIsland();
    });
    // 兜底：个别环境 ready-to-show 不触发
    setTimeout(() => {
      if (win && !win.isDestroyed() && !win.isVisible()) showIsland();
    }, 1500);

    win.on('show', () => {
      if (!win || win.isDestroyed()) return;
      hardenFramelessWindow(win);
      startPolling();
      refreshAll();
      refreshBurst();
    });
    win.on('hide', () => {
      stopPolling();
      refreshAll();
    });
    win.on('focus', () => { refreshAll(); refreshBurst(); });
    win.on('blur', () => {
      refreshAll();
      refreshBurst();
      if (win && !win.isDestroyed()) win.webContents.send('island:blur');
    });
    win.webContents.on('did-start-loading', () => { rendererReady = false; });
    win.webContents.on('render-process-gone', () => { rendererReady = false; });
    win.on('closed', () => {
      win = null;
      stopPolling();
      unbindScreen();
    });

    bindScreen();
    initIpc();
    win.loadFile(path.join(__dirname, '..', '..', 'src', 'renderer', 'island.html'));
    startDemoIfNeeded();
    ilog('创建 stage=' + STAGE_W + 'x' + STAGE_H);
    return win;
  } catch (e) {
    ilog('创建失败: ' + String(e));
    if (win && !win.isDestroyed()) win.destroy();
    win = null;
    return null;
  }
}

export function destroyIsland(): void {
  if (sendTimer) { clearTimeout(sendTimer); sendTimer = null; }
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  if (voiceWatchdog) { clearTimeout(voiceWatchdog); voiceWatchdog = null; }
  if (demoTimer) { clearInterval(demoTimer); demoTimer = null; }
  unbindScreen();
  if (win && !win.isDestroyed()) win.destroy();
  win = null;
  rendererReady = false;
  ilog('销毁');
}

// ── demo 模式：不调模型，循环假任务/假语音，给截图和比赛演示用 ──

function startDemoIfNeeded(): void {
  if (!demo || demoTimer) return;
  let tick = 0;
  const fake = (phase: IslandTask['phase'], status: IslandTask['status'], title: string, tool = '', step = 1): IslandTask => ({
    id: 'demo-1',
    title,
    status,
    phase,
    step,
    currentToolLabel: tool,
    toolState: phase === 'working' ? 'run' : phase === 'done' ? 'ok' : '',
    skills: ['code-writer'],
    startedAt: Date.now() - 42_000,
    endedAt: status === 'running' || status === 'queued' ? null : Date.now() - 4_000,
    inTok: 41_200 + tick * 300,
    outTok: 8_100 + tick * 120,
    hasResult: phase === 'done',
    cancelRequested: false,
    lastError: '',
  });
  const step = (): void => {
    tick++;
    const n = tick % 4;
    if (n === 0) {
      tasks = [fake('working', 'running', '重构登录模块并补齐测试', '终端 npm test', 4)];
      voice = 'off'; voiceText = ''; thinking = false; thinkingText = '';
    } else if (n === 1) {
      tasks = [fake('working', 'running', '生成本周竞品简报', '写文件 brief.md', 2)];
      voice = 'off'; voiceText = ''; thinking = true; thinkingText = '看屏幕找…';
    } else if (n === 2) {
      tasks = [fake('done', 'done', '重构登录模块并补齐测试', '写文件 auth.ts', 7)];
      voice = 'off'; voiceText = ''; thinking = false; thinkingText = '';
    } else {
      tasks = [fake('thinking', 'running', '整理下载目录', '读取文件', 1)];
      voice = 'listening'; voiceText = '在听…'; thinking = false; thinkingText = '';
    }
    scheduleSend();
  };
  step();
  demoTimer = setInterval(step, 4500);
  ilog('demo 模式启动');
}