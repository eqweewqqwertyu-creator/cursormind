import { BrowserWindow, ipcMain, screen } from 'electron';
import * as path from 'path';
import { isVoiceOn } from './tts';
import { isAutoReplace } from './textops';
import { isOrbVisible, refreshOverlayFrame } from './overlay';
import { hardenFramelessWindow } from './frameless-harden';

let panel: BrowserWindow | null = null;
/** 退场中标志：cancel 后到达的迟到回复不再拉回窗口（白条 bug 根治） */
let dismissed = false;
/** 退场期间到达的回复：下次召唤时补展示，避免静默丢失 */
let pendingReply: string | null = null;

const PANEL_W = 620;
const PANEL_H = 760; // 大窗口：设置面板内容多（含 MCP 区），需要足够高才能完整展开不滚动

/**
 * 提问/设置面板：大透明窗口，平时隐藏（dock 已删，「不用时窗口不存在」），
 * 召唤/长按 ~/托盘设置时显示，面板从底部中央小圆点 fluid morph 展开。
 * 透明区域通过 setIgnoreMouseEvents(true, {forward:true}) 穿透，
 * 渲染层 mousemove 检测命中 .hit/.panel 元素时经 IPC 关闭穿透。
 */
export function createPanel(): BrowserWindow {
  if (panel && !panel.isDestroyed()) return panel;

  const display = screen.getPrimaryDisplay();
  const { width, height } = display.workAreaSize;
  // 窗口底边离屏幕底 ~130px（与旧输入面板位置一致），向上扩展
  const x = Math.round((width - PANEL_W) / 2);
  const y = Math.max(0, height - 130 - PANEL_H);

  panel = new BrowserWindow({
    width: PANEL_W,
    height: PANEL_H,
    x,
    y,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // 隐藏面板也要持续播放 TTS；默认后台节流会让 <audio> 静音/暂停
      backgroundThrottling: false,
    },
  });

  panel.setAlwaysOnTop(true, 'screen-saver');
  // 默认整体穿透；forward 只在面板可见时由 armPanelInput() 开启（隐藏期不装全局鼠标钩子）
  panel.setIgnoreMouseEvents(true);
  // 注意：透明窗口不能用 setContentProtection/WDA —— DWM 会丢弃合成导致窗口不显示

  // ===== 透明窗口标题栏残留治理（面板自身以前也出过「白条」，见顶部 dismissed 注释）=====
  // 1) 创建即加固：摘掉标题栏样式位 + 关 DWM 非客户区渲染；
  // 2) 每次显示/隐藏/焦点变化后刷新一次（含覆盖层），把 DWM 残留帧擦掉。
  hardenFramelessWindow(panel);
  const refreshAfterEvent = (): void => {
    hardenFramelessWindow(panel);
    setTimeout(() => {
      hardenFramelessWindow(panel);
      refreshOverlayFrame();
    }, 80);
  };
  panel.on('show', refreshAfterEvent);
  panel.on('hide', () => { stopHitPolling(); setTimeout(refreshOverlayFrame, 80); });
  panel.on('focus', () => setTimeout(refreshOverlayFrame, 80));
  panel.on('blur', () => setTimeout(refreshOverlayFrame, 80));

  panel.loadFile(path.join(__dirname, '..', '..', 'src', 'renderer', 'panel.html'));

  // 渲染层上报可见卡片矩形（窗口内坐标），用于主进程命中轮询
  ipcMain.on('panel:hit-rects', (_e, rects: unknown) => {
    if (!Array.isArray(rects)) { hitRects = []; return; }
    const out: HitRect[] = [];
    for (const raw of rects) {
      const r = raw as { x?: number; y?: number; width?: number; height?: number };
      const x = Number(r && r.x), y = Number(r && r.y);
      const w = Number(r && r.width), h = Number(r && r.height);
      if ([x, y, w, h].every((n) => Number.isFinite(n)) && w > 0 && h > 0) out.push({ x, y, width: w, height: h });
    }
    hitRects = out;
  });

  // 对话栏拖动：按「光标 - pointerdown 偏移」移动窗口；拖动期间保持可交互
  ipcMain.on('panel:drag', (_e, offset: unknown) => {
    if (!panel || panel.isDestroyed()) return;
    const o = (offset || {}) as { x?: number; y?: number };
    panelDragging = true;
    setPanelIgnore(false);
    const p = screen.getCursorScreenPoint();
    panel.setPosition(
      Math.round(p.x - (typeof o.x === 'number' ? o.x : 0)),
      Math.round(p.y - (typeof o.y === 'number' ? o.y : 0))
    );
  });
  ipcMain.on('panel:drag-end', () => {
    panelDragging = false;
    pollHit();
  });

  // 兼容旧渲染层：forward 只在旧通道上使用，新逻辑不依赖它
  ipcMain.on('panel:set-ignore', (_e, v: unknown) => {
    if (panel && !panel.isDestroyed() && hitRects.length === 0) {
      panel.setIgnoreMouseEvents(!!v, { forward: true });
    }
  });

  // 面板收回动画完成后：隐藏窗口（dock 已删，无常驻形态）
  ipcMain.on('panel:request-hide', () => {
    if (panel && !panel.isDestroyed()) panel.hide();
  });

  panel.on('closed', () => {
    panel = null;
  });

  // 推送模型配置状态（设置面板显示用）
  panel.webContents.once('did-finish-load', () => {
    sendMeta();
  });

  return panel;
}

import { loadHotwords } from './hotwords';

function sendMeta(): void {
  if (!panel || panel.isDestroyed()) return;
  panel.webContents.send('panel:meta', JSON.stringify({
    brain: !!process.env.DEEPSEEK_API_KEY,
    eye: !!process.env.QWEN_API_KEY,
    voice: isVoiceOn(),            // 开关真实状态同步（修复：重开后显示旧默认值）
    autoReplace: isAutoReplace(),
    orbVisible: isOrbVisible(),    // 球可见性同步（设置面板「灵标球」开关）
    hotwords: loadHotwords().join(', '), // 语音热词回显
  }));
}

/** 收起隐藏的竞态令牌：collapse 后 420ms 内被重新 show/回复到达则取消隐藏 */
let collapseToken = 0;
function cancelPendingHide(): void {
  collapseToken++;
}

/**
 * 点击穿透改为「主进程按光标位置判定」：
 * 渲染层上报可见卡片矩形（panel:hit-rects），主进程 25ms 采样一次光标，
 * 在卡片内 → 接收点击；在卡片外 → 穿透给下层应用。
 *
 * 为什么不用 setIgnoreMouseEvents(true, {forward:true})：
 * 该模式依赖 Windows 低级鼠标钩子转发 mousemove，多屏/不同缩放的主副屏下
 * 会出现「主屏上的面板点不动、副屏正常」这类丢事件问题。轮询与显示器无关。
 */
interface HitRect { x: number; y: number; width: number; height: number }
let hitRects: HitRect[] = [];
let hitTimer: NodeJS.Timeout | null = null;
let ignoringNow = true;
let panelDragging = false; // 对话栏拖动期间强制可交互，避免窗口跟随光标时被命中轮询切回穿透

function setPanelIgnore(ignore: boolean): void {
  const w = panel;
  if (!w || w.isDestroyed()) return;
  if (ignore === ignoringNow) return;
  ignoringNow = ignore;
  w.setIgnoreMouseEvents(ignore);
}

function pollHit(): void {
  const w = panel;
  if (!w || w.isDestroyed() || !w.isVisible()) { stopHitPolling(); return; }
  if (panelDragging) {
    setPanelIgnore(false);
    return;
  }
  const p = screen.getCursorScreenPoint();
  const b = w.getBounds();
  const lx = p.x - b.x;
  const ly = p.y - b.y;
  let hit = false;
  for (const r of hitRects) {
    if (lx >= r.x && lx <= r.x + r.width && ly >= r.y && ly <= r.y + r.height) { hit = true; break; }
  }
  setPanelIgnore(!hit);
}

function startHitPolling(): void {
  if (!panel || panel.isDestroyed()) return;
  ignoringNow = false;
  panel.setIgnoreMouseEvents(false); // 先允许交互，随后按光标位置修正
  if (!hitTimer) hitTimer = setInterval(pollHit, 25);
}

function stopHitPolling(): void {
  if (hitTimer) { clearInterval(hitTimer); hitTimer = null; }
  hitRects = [];
  ignoringNow = true;
  panelDragging = false;
  if (panel && !panel.isDestroyed()) panel.setIgnoreMouseEvents(true);
}

/** 面板可见期间开启命中轮询（文字卡片也复用） */
export function armPanelInput(): void {
  startHitPolling();
}
function parkPanelInput(): void {
  stopHitPolling();
}

function flushPendingReply(): void {
  if (!pendingReply || !panel || panel.isDestroyed()) return;
  const text = pendingReply;
  pendingReply = null;
  panel.webContents.send('panel:reply', text);
}

/** 显示面板（召唤：直接展开搜索面板；dock 形态已删除） */
export function showPanel(): void {
  dismissed = false;
  cancelPendingHide();
  if (!panel) createPanel();
  if (!panel || panel.isDestroyed()) return;
  movePanelNearCursor(); // 提问面板从鼠标右下角展开
  if (!panel.isVisible()) panel.show();
  armPanelInput();
  panel.webContents.send('panel:open');
  flushPendingReply();
  sendMeta();
}

/** 长按 ~ ：召唤直达打字（显示窗口 + 直接展开提问输入框并聚焦） */
export function openSearchPanel(): void {
  dismissed = false;
  cancelPendingHide();
  if (!panel) createPanel();
  if (!panel || panel.isDestroyed()) return;
  movePanelNearCursor(); // 打字区从鼠标右下角展开（不固定屏幕中间）
  if (!panel.isVisible()) panel.show();
  armPanelInput();
  panel.webContents.send('panel:search');
  flushPendingReply();
  sendMeta();
}

/** 托盘右键菜单「设置」：展开设置面板（语音播报/自动替换等开关） */
export function openSettingsPanel(): void {
  dismissed = false;
  cancelPendingHide();
  if (!panel) createPanel();
  if (!panel || panel.isDestroyed()) return;
  movePanelDefault(); // 设置面板回屏幕中央（全局操作，不跟鼠标）
  if (!panel.isVisible()) panel.show();
  armPanelInput();
  panel.webContents.send('panel:settings');
  sendMeta();
}

/** 提问/打字面板跟随鼠标：把窗口的「底部中央」（morph 起点）对准鼠标右下角偏移处，
 *  面板即从鼠标右下角长出；clamp 在工作区内避免出屏。 */
function movePanelNearCursor(): void {
  if (!panel || panel.isDestroyed()) return;
  try {
    const cursor = screen.getCursorScreenPoint();
    const [winW, winH] = panel.getSize();
    // 打字卡 460×74（只剩输入行）贴光标右下 16px；贴边时翻到左/上侧，再夹到工作区。
    // 窗口本身是 620×760 的透明舞台，允许部分移出屏幕，只要卡在屏幕内即可。
    const CARD_W = 460, CARD_H = 74, PAD = 8, GAP = 16;
    const wa = screen.getDisplayNearestPoint(cursor).workArea;
    let cardLeft = cursor.x + GAP;
    if (cardLeft + CARD_W > wa.x + wa.width - PAD) cardLeft = cursor.x - GAP - CARD_W;
    let cardTop = cursor.y + GAP;
    if (cardTop + CARD_H > wa.y + wa.height - PAD) cardTop = cursor.y - GAP - CARD_H;
    cardLeft = Math.max(wa.x + PAD, Math.min(cardLeft, wa.x + wa.width - CARD_W - PAD));
    cardTop = Math.max(wa.y + PAD, Math.min(cardTop, wa.y + wa.height - CARD_H - PAD));
    // 卡在窗口内是底部居中：left offset=(winW-CARD_W)/2，top offset=winH-CARD_H
    const x = Math.round(cardLeft - (winW - CARD_W) / 2);
    const y = Math.round(cardTop - (winH - CARD_H));
    panel.setPosition(x, y);
  } catch { /* 定位失败不阻塞面板展开 */ }
}

/** 面板回默认位置（屏幕底部居中，与创建时一致） */
function movePanelDefault(): void {
  if (!panel || panel.isDestroyed()) return;
  try {
    const wa = screen.getPrimaryDisplay().workArea;
    const x = Math.round(wa.x + (wa.width - PANEL_W) / 2);
    const y = Math.max(wa.y, wa.y + wa.height - 130 - PANEL_H);
    panel.setPosition(x, y);
  } catch { /* 忽略 */ }
}

/** morph 收起并隐藏窗口（提交问题后调用：视线回到球，面板整体退场） */
export function collapsePanel(): void {
  if (panel && !panel.isDestroyed()) {
    panel.webContents.send('panel:collapse');
    const token = ++collapseToken;
    setTimeout(() => {
      if (token !== collapseToken) return; // 期间被重新 show/回复到达 → 取消隐藏
      // 等 morph 动画（约 0.4s）结束后再隐藏窗口，避免动画中途窗口消失的生硬感
      if (panel && !panel.isDestroyed() && !panel.webContents.isDestroyed()) {
        parkPanelInput(); // 先撤 forward 钩子再隐藏
        panel.hide();
      }
    }, 420);
  }
}

export function hidePanel(): void {
  dismissed = true;
  if (panel && !panel.isDestroyed()) {
    parkPanelInput();
    panel.hide();
  }
}

/** 显示长回答：退场中（dismissed）迟到回复静默丢弃，不把窗口拉回成白条；
 *  提问后窗口已隐藏但用户在等回复 → 拉回展开 */
export function showReply(text: string): void {
  if (!panel || panel.isDestroyed()) return;
  if (dismissed) {
    // 用户已按 Esc 退场：不把窗口拉回；保留到下次召唤时展示（修复“回答有时有、有时没有”）
    pendingReply = text;
    return;
  }
  cancelPendingHide(); // 回复在 collapse 的 420ms 隐藏窗口内到达：取消隐藏，否则刚展开就被藏
  if (!panel.isVisible()) {
    // 回复是只读展示：showInactive 不抢用户当前应用的键盘焦点
    panel.showInactive();
    armPanelInput();
  }
  panel.webContents.send('panel:reply', text);
}

export function getPanel(): BrowserWindow | null {
  return panel;
}
