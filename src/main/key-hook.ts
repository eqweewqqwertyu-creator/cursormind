/**
 * `~` 键检测客户端（2026-11-27 v5：文件事件 + 启动器 WMI 旁车）。
 *
 * 实测结论（本机 Win11 26200）：
 *  - globalShortcut/RegisterHotKey 对 `~` 注册成功但回调永不触发（输入驱动抢键）；
 *  - 低级键盘钩子（Electron+koffi / 独立 node / C# 消息泵）都收不到按键回调；
 *  - GetAsyncKeyState 轮询在「启动器 PowerShell 通过 WMI 拉起的进程」里工作正常，
 *    但在 **Electron 自己 spawn 的子进程**里恒为 0（本机特殊环境，已实测对比）；
 *  - Electron 主进程里同样恒为 0。
 *
 * 所以：`~` 轮询由 `scripts/start.ps1` 通过 WMI 拉起 `scripts/tilde-sidecar.ps1`，
 * 旁车把 down/up 写进 `.temp/tilde-events.log`；本模块轮询该文件并转发给 index.ts。
 * 主进程每 5s 刷新 `.temp/tilde-heartbeat`，旁车 20s 收不到心跳就自行退出（不留孤儿）。
 *
 * 兜底：旁车不存在时（比如直接 npm start），index.ts 里的 ` 全局热键与主进程轮询仍会在支持的环境下生效。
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
  // 清事件文件、启动心跳（旁车据此判断主进程存活）
  try { fs.writeFileSync(eventFile(), ''); } catch { /* 忽略 */ }
  seen = 0;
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
      log('~ 旁车就绪 pid=' + pid);
    } else {
      log('未检测到 ~ 旁车（请用 灵标.lnk 启动，~ 才可用）');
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
