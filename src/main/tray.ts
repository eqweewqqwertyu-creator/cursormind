/**
 * 托盘：任务栏状态区常驻入口 + 运行状态暗示。
 * idle：蓝色星芒静默；busy（AI 思考/识别/优化中）：蓝色进度弧旋转 + tooltip 变化。
 * 左键 = 召唤精灵；右键 = 菜单（召唤/新对话/自检/退出）。
 */
import { app, Menu, nativeImage, Tray } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import { renderFramePng } from './trayicon';
import { forceRestoreSystemCursor } from './cursor-takeover';

/** Windows 常见 DPI 档，全部点对点出图（托盘逻辑尺寸 16px） */
const SCALES = [1, 1.25, 1.5, 2];
const BUSY_FRAMES = [0, 1, 2, 3] as const;
const BUSY_MS = 140;

export interface TrayCallbacks {
  onSummon: () => void;
  onNewChat: () => void;
  onDemo: () => void;
  onSettings: () => void;
  onBoard: () => void;
  onBgTasks: () => void;
  onQuit: () => void;
}

let tray: Tray | null = null;
let idleImg: Electron.NativeImage;
let busyImgs: Electron.NativeImage[] = [];
let busyCount = 0; // 并发链路计数（agent / asr / textops 可能同时跑）
let busyLabel = '';
let timer: NodeJS.Timeout | null = null;
let frame = 0;

// ===== 托盘旁车（WinForms NotifyIcon）=====
// 背景：Electron 自带 Tray 在本机 Win11 26200 上会被 Shell 接受但不显示
//（最小 Electron 复现，PowerShell NotifyIcon 正常）。用 PS 旁车做托盘更可靠。
let sidecarCb: TrayCallbacks | null = null;
let sidecarStateFile = '';
let sidecarEventsFile = '';
let sidecarRunning = false;
let sidecarSeen = 0;
let sidecarPoll: NodeJS.Timeout | null = null;
let heartbeat: NodeJS.Timeout | null = null;
let sidecarProc: ChildProcess | null = null;
let sidecarWatchdog: NodeJS.Timeout | null = null;
let sidecarRespawnAt = 0;
/** 托盘模式：默认走 Electron 原生 Tray（跨机器通用）；本机 Win11 原生托盘不显示时，
 *  在 .env / 环境变量里设 CURSORMIND_TRAY=sidecar 切到 PowerShell 旁车。
 *  必须运行时读取：index.ts 的 loadEnv() 在 import 之后才执行。 */
function useSidecarTray(): boolean {
  return process.env.CURSORMIND_TRAY === 'sidecar';
}

function makeImage(kind: 0 | 1 | 2 | 3 | 'idle'): Electron.NativeImage {
  // Win11 新版任务栏对「多倍率凑图」的托盘图标兼容性变差（可能整枚空白），
  // 改为单张 32px 位图，让系统自己缩放：更稳，肉眼差别可忽略。
  const buf = renderFramePng(kind, 32);
  const img = nativeImage.createFromBuffer(buf);
  if (!img.isEmpty()) return img;
  // 兜底：多倍率凑图（旧路径）
  const fallback = nativeImage.createEmpty();
  for (const s of SCALES) {
    const size = Math.round(16 * s);
    fallback.addRepresentation({ scaleFactor: s, width: size, height: size, buffer: renderFramePng(kind, size) });
  }
  return fallback;
}

function applyState(): void {
  if (sidecarRunning) {
    if (busyCount > 0) {
      writeSidecarState({ tooltip: '灵标 CursorMind · ' + (busyLabel || '正在思考') + '…', icon: 'busy' });
    } else {
      writeSidecarState({ tooltip: '灵标 CursorMind · 待命中', icon: 'idle' });
    }
    return;
  }
  if (!tray) return;
  if (busyCount > 0) {
    if (!timer) {
      frame = 0;
      tray.setImage(busyImgs[0]);
      timer = setInterval(() => {
        if (!tray) return;
        frame = (frame + 1) % BUSY_FRAMES.length;
        tray.setImage(busyImgs[frame]);
      }, BUSY_MS);
    }
    tray.setToolTip('灵标 CursorMind · ' + (busyLabel || '正在思考') + '…');
  } else {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    tray.setImage(idleImg);
    tray.setToolTip('灵标 CursorMind · 待命中');
  }
}

/** 置忙/解除（可并发；label 是本次忙态的 tooltip 副文案，如"正在优化文字"） */
export function setTrayBusy(on: boolean, label?: string): void {
  busyCount = Math.max(0, busyCount + (on ? 1 : -1));
  if (on && label) busyLabel = label;
  if (busyCount === 0) busyLabel = '';
  applyState();
}

/** 忙态中更新 tooltip 文案（不改变忙态计数；非忙态时静默忽略）。
 *  对标 heyClicky 的 activity strip：agent 执行时显示当前步骤数。 */
export function setTrayLabel(label: string): void {
  if ((!tray && !sidecarRunning) || busyCount === 0) return;
  busyLabel = label;
  applyState();
}

function trayLog(msg: string): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fs = require('fs') as typeof import('fs');
    const path = require('path') as typeof import('path');
    fs.appendFileSync(path.join(__dirname, '..', '..', '.temp', 'hotkey.log'), '[tray] ' + msg + '\n');
  } catch { /* 忽略 */ }
}

let forceElectronTray = false;

export function initTray(cb: TrayCallbacks): void {
  if (useSidecarTray() && !forceElectronTray) {
    startSidecar(cb);
    return;
  }
  if (tray || sidecarRunning) return;
  idleImg = makeImage('idle');
  busyImgs = BUSY_FRAMES.map((f) => makeImage(f));
  try {
    tray = new Tray(idleImg);
  } catch (e) {
    trayLog('创建失败: ' + String(e));
    return;
  }
  trayLog('创建成功 size=' + JSON.stringify(idleImg.getSize()) + ' empty=' + idleImg.isEmpty());
  tray.setToolTip('灵标 CursorMind · 待命中');
  // 左键直接召唤；右键弹菜单（不 setContextMenu，否则左键也会弹菜单）
  tray.on('click', () => cb.onSummon());
  tray.on('right-click', () => {
    if (!tray) return;
    tray.popUpContextMenu(
      Menu.buildFromTemplate([
        { label: '召唤灵标', click: () => cb.onSummon() },
        { label: '新对话', click: () => cb.onNewChat() },
        { label: '看板', click: () => cb.onBoard() },
        { label: '后台任务', click: () => cb.onBgTasks() },
        { label: '自检演示', click: () => cb.onDemo() },
        { label: '设置…', click: () => cb.onSettings() },
        { label: '恢复系统光标', click: () => forceRestoreSystemCursor() }, // 星芒光标异常的手动兜底（重载 scheme；空闲执行无害）
        { type: 'separator' },
        { label: '退出', click: () => cb.onQuit() },
      ]),
    );
  });
}

export function destroyTray(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  if (tray) {
    tray.destroy();
    tray = null;
  }
  stopSidecar();
}

// ===== 旁车实现 =====

function sidecarScript(): string {
  const dev = path.join(__dirname, '..', '..', 'scripts', 'tray-sidecar.ps1');
  if (fs.existsSync(dev)) return dev;
  return path.join(process.resourcesPath || '', 'scripts', 'tray-sidecar.ps1');
}

function writeSidecarState(patch: Record<string, unknown>): void {
  if (!sidecarStateFile) return;
  try {
    let cur: Record<string, unknown> = {};
    if (fs.existsSync(sidecarStateFile)) {
      try { cur = JSON.parse(fs.readFileSync(sidecarStateFile, 'utf-8')); } catch { cur = {}; }
    }
    fs.writeFileSync(sidecarStateFile, JSON.stringify({ ...cur, ...patch }));
  } catch { /* 忽略 */ }
}

function handleSidecarLine(line: string): void {
  const a = line.trim();
  if (!a || !sidecarCb) return;
  trayLog('旁车事件: ' + a);
  switch (a) {
    case 'summon': sidecarCb.onSummon(); break;
    case 'newchat': sidecarCb.onNewChat(); break;
    case 'board': sidecarCb.onBoard(); break;
    case 'bgtasks': sidecarCb.onBgTasks(); break;
    case 'demo': sidecarCb.onDemo(); break;
    case 'settings': sidecarCb.onSettings(); break;
    case 'quit': sidecarCb.onQuit(); break;
    default: break;
  }
}

function sidecarMarkerPath(): string {
  return path.join(__dirname, '..', '..', '.temp', 'tray-sidecar.alive');
}

function sidecarMarkerPid(): number | null {
  try {
    const n = parseInt(fs.readFileSync(sidecarMarkerPath(), 'utf-8').trim(), 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 旁车是否真的活着：标记文件里的 PID 进程存在才算（用户手动关掉 powershell 时能立刻发现） */
function sidecarAlive(): boolean {
  const pid = sidecarMarkerPid();
  return pid !== null && pidAlive(pid);
}

function sidecarAsset(name: string): string {
  return path.join(__dirname, '..', '..', 'src', 'renderer', 'assets', name);
}

/** 主进程自己拉起旁车（start.ps1 没拉、或旁车被关掉时用） */
function spawnSidecar(): void {
  if (sidecarProc && !sidecarProc.killed) return; // 已有一个在启动中/运行中：别重复拉起
  const script = sidecarScript();
  if (!fs.existsSync(script)) return;
  try {
    sidecarProc = spawn(
      'powershell.exe',
      [
        '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', script,
        '-IdlePng', sidecarAsset('tray-idle.png'),
        '-BusyPng', sidecarAsset('tray-busy.png'),
        '-StateFile', sidecarStateFile,
        '-EventFile', sidecarEventsFile,
        '-MarkerFile', sidecarMarkerPath(),
      ],
      { windowsHide: true, stdio: 'ignore' },
    );
    trayLog('已拉起旁车 pid=' + (sidecarProc.pid || '?'));
    sidecarProc.on('exit', (code) => {
      trayLog('旁车进程退出 code=' + code);
      sidecarProc = null;
    });
  } catch (e) {
    trayLog('拉起旁车失败: ' + String(e));
    sidecarProc = null;
  }
}

function startSidecar(cb: TrayCallbacks): void {
  if (sidecarRunning) return;
  sidecarCb = cb;
  const base = path.join(__dirname, '..', '..', '.temp');
  sidecarStateFile = path.join(base, 'tray-state.json');
  sidecarEventsFile = path.join(base, 'tray-events.log');
  try { fs.writeFileSync(sidecarEventsFile, ''); } catch { /* 忽略 */ }
  sidecarSeen = 0;
  writeSidecarState({ tooltip: '灵标 CursorMind · 待命中', icon: 'idle', quit: false });
  const script = sidecarScript();
  if (!fs.existsSync(script)) {
    trayLog('旁车脚本缺失: ' + script + ' → 回退 Electron Tray');
    sidecarFallback();
    return;
  }
  try { fs.mkdirSync(base, { recursive: true }); } catch { /* 忽略 */ }
  sidecarRunning = true;
  // 心跳：主进程每 5s 刷新状态文件 mtime；旁车 45s 收不到心跳就自行退出，
  // 避免主进程被强杀后留下一个「点了没反应」的孤儿托盘图标。
  if (heartbeat) clearInterval(heartbeat);
  heartbeat = setInterval(() => {
    if (!sidecarRunning) return;
    writeSidecarState({});
  }, 5000);
  sidecarPoll = setInterval(pollSidecarEvents, 300);

  // 启动器（start.ps1）通常会先拉起旁车；没有的话（比如直接 npm start）主进程自己拉。
  if (!sidecarAlive()) spawnSidecar();

  let tries = 0;
  let spawnedRetry = false;
  const checkMarker = (): void => {
    if (!sidecarRunning) return;
    if (sidecarAlive()) {
      trayLog('旁车存活（事件: ' + sidecarEventsFile + '）');
      return;
    }
    if (!spawnedRetry && tries >= 2) {
      spawnedRetry = true;
      spawnSidecar(); // 再拉一次（可能 WMI/启动器竞态）
    }
    if (++tries >= 10) {
      trayLog('旁车仍不可用 → 回退 Electron Tray（本机不显示）');
      sidecarFallback();
      return;
    }
    setTimeout(checkMarker, 1000);
  };
  setTimeout(checkMarker, 1000);

  // 看门狗：用户手动结束 powershell 旁车 / 旁车崩溃后自动拉起（3s 内恢复托盘图标）
  if (sidecarWatchdog) clearInterval(sidecarWatchdog);
  sidecarWatchdog = setInterval(() => {
    if (!sidecarRunning) return;
    if (sidecarAlive()) return;
    const now = Date.now();
    if (now < sidecarRespawnAt) return;
    sidecarRespawnAt = now + 3000;
    trayLog('旁车失联 → 自动重新拉起');
    spawnSidecar();
  }, 2000);
}

function pollSidecarEvents(): void {
  if (!sidecarRunning || !sidecarEventsFile) return;
  try {
    if (!fs.existsSync(sidecarEventsFile)) return;
    const lines = fs.readFileSync(sidecarEventsFile, 'utf-8').split(/\r?\n/);
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    if (lines.length <= sidecarSeen) return;
    const fresh = lines.slice(sidecarSeen);
    sidecarSeen = lines.length;
    for (const line of fresh) handleSidecarLine(line);
  } catch { /* 忽略 */ }
}

/** 旁车缺失时回退到 Electron Tray（本机不显示，仅保留程序化兜底） */
function sidecarFallback(): void {
  const cb = sidecarCb;
  sidecarRunning = false;
  if (!cb) return;
  forceElectronTray = true;
  initTray(cb);
}

function stopSidecar(): void {
  if (sidecarPoll) { clearInterval(sidecarPoll); sidecarPoll = null; }
  if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
  if (sidecarWatchdog) { clearInterval(sidecarWatchdog); sidecarWatchdog = null; }
  if (sidecarRunning && sidecarStateFile) {
    writeSidecarState({ quit: true }); // 让旁车自己优雅退出（Dispose 图标）
  }
  sidecarRunning = false;
  sidecarCb = null;
  // 若旁车是本进程 spawn 的，兜底 kill 掉（WMI/启动器拉起的由 quit 状态自行退出）
  if (sidecarProc) {
    try { sidecarProc.kill(); } catch { /* 忽略 */ }
    sidecarProc = null;
  }
  // 清理存活标记，避免下次启动误判
  try { fs.unlinkSync(sidecarMarkerPath()); } catch { /* 忽略 */ }
}

// 进程退出兜底清理
app.on('will-quit', () => destroyTray());
