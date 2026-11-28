/**
 * `~` 键检测客户端（2026-11-28 v6：低级键盘钩子 + 文件事件）。
 *
 * `scripts/start.ps1` 启动 `dist/helper/CursorMindHook.exe`（WH_KEYBOARD_LL，独立进程 +
 * Win32 消息泵）。钩子把 `~` 吞掉（return 1），所以输入法/前台应用收不到这个键，
 * 不会再打出 `·`；同时把 down/up 追加到 `.temp/tilde-events.log`，本模块轮询该文件。
 * 钩子写 `.temp/tilde-sidecar.alive`（PID）；主进程每 5s 刷 `.temp/tilde-heartbeat`，
 * 钩子 20s 收不到心跳就退出（不留孤儿）。
 *
 * 兜底：钩子 exe 缺失时 start.ps1 退回 `scripts/tilde-sidecar.ps1` 轮询（只观察不吞键，
 * 输入法仍可能打出 `·`）；index.ts 的 ` 全局热键仍保留。
 */
import * as fs from 'fs';
import * as path from 'path';

const logFile = path.join(__dirname, '..', '..', '.temp', 'hotkey.log');
function log(msg: string): void {
  try { fs.appendFileSync(logFile, '[keyhook] ' + msg + '\n'); } catch { /* 忽略 */ }
}

function tempDir(): string {
  return path.join(__dirname, '..', '..', '.temp');
}
function eventFile(): string {
  return path.join(tempDir(), 'tilde-events.log');
}
function markerFile(): string {
  return path.join(tempDir(), 'tilde-sidecar.alive');
}
function heartbeatFile(): string {
  return path.join(tempDir(), 'tilde-heartbeat');
}

let onDown: (() => void) | null = null;
let onUp: (() => void) | null = null;
let pollTimer: NodeJS.Timeout | null = null;
let beatTimer: NodeJS.Timeout | null = null;
let seen = 0;

function readMarkerPid(): number | null {
  try {
    const n = parseInt(fs.readFileSync(markerFile(), 'utf-8').trim(), 10);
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

function dispatch(line: string): void {
  if (!line) return;
  if (line === 'down') {
    try { if (onDown) onDown(); } catch (e) { log('down 回调异常: ' + String(e)); }
  } else if (line === 'up') {
    try { if (onUp) onUp(); } catch (e) { log('up 回调异常: ' + String(e)); }
  }
}

function pollEvents(): void {
  try {
    const file = eventFile();
    if (!fs.existsSync(file)) return;
    const lines = fs.readFileSync(file, 'utf-8').split(/\r?\n/);
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    if (lines.length <= seen) return;
    const fresh = lines.slice(seen);
    seen = lines.length;
    for (const line of fresh) dispatch(line.trim());
  } catch { /* 忽略 */ }
}

/** 安装 `~` 事件转发（旁车由启动器拉起）；返回 true 表示客户端已就绪（旁车异步检查）。 */
export function installTildeHook(cbDown: () => void, cbUp: () => void): boolean {
  onDown = cbDown;
  onUp = cbUp;
  try { fs.mkdirSync(tempDir(), { recursive: true }); } catch { /* 忽略 */ }
  // 低级钩子先写 ready；不要清空事件文件（会破坏钩子的追加偏移）。
  // 只跳过安装前已有的行，安装后的 down/up 才处理。
  let existing = 0;
  try {
    if (fs.existsSync(eventFile())) {
      existing = fs.readFileSync(eventFile(), 'utf-8').split(/\r?\n/).filter((l) => l.length > 0).length;
    }
  } catch { existing = 0; }
  seen = existing;
  const beat = (): void => {
    try { fs.writeFileSync(heartbeatFile(), String(Date.now())); } catch { /* 忽略 */ }
  };
  beat();
  if (beatTimer) clearInterval(beatTimer);
  beatTimer = setInterval(beat, 5000);
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(pollEvents, 80);

  setTimeout(() => {
    const pid = readMarkerPid();
    if (pid !== null && pidAlive(pid)) {
      log('~ 低级钩子就绪 pid=' + pid);
    } else {
      log('未检测到 ~ 低级钩子（请用 灵标.lnk 启动，~ 才可用）');
    }
  }, 2500);
  return true;
}

export function uninstallTildeHook(): void {
  onDown = null;
  onUp = null;
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  if (beatTimer) { clearInterval(beatTimer); beatTimer = null; }
  // 删心跳：旁车 20s 内自行退出
  try { fs.unlinkSync(heartbeatFile()); } catch { /* 忽略 */ }
}

/** 诊断用：旁车是否存活 */
export function isTildeHookReady(): boolean {
  const pid = readMarkerPid();
  return pid !== null && pidAlive(pid);
}
