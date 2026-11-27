/**
 * 本地轻量 helper 客户端：spawn C# net48 helper（dist/helper/CursorMindHelper.exe），
 * stdin/stdout JSON lines，串行请求 + 超时重启。只在本机做 LVM/UIA/前台查询，
 * 不加载模型、不联网、不占 GPU。helper 缺失/失败时所有调用返回 null，主链路回落云端。
 */
import { app } from 'electron';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { createInterface, type Interface } from 'readline';

const logFile = path.join(__dirname, '..', '..', '.temp', 'hotkey.log');
function log(msg: string): void {
  try { fs.appendFileSync(logFile, '[local] ' + msg + '\n'); } catch { /* 忽略 */ }
}

export interface ForegroundInfo {
  hwnd: string;
  pid: number;
  className: string;
  title: string;
  isDesktop: boolean;
  minimized: boolean;
  visible: boolean;
  cloaked: number;
  rect: { left: number; top: number; right: number; bottom: number };
}

export interface DesktopIcon {
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Pending {
  line: string;
  resolve: (v: unknown) => void;
  timer: NodeJS.Timeout | null;
}

let proc: ChildProcessWithoutNullStreams | null = null;
let rl: Interface | null = null;
let current: Pending | null = null;
let queue: Pending[] = [];
let missingLogged = false;
let disabledUntil = 0;

function helperExe(): string | null {
  const packed = path.join(process.resourcesPath || '', 'helper', 'CursorMindHelper.exe');
  // 编译产物在 dist/helper；dist/main/helper-client.js → ../../dist/helper? 实际是 dist/helper
  const dev = path.join(__dirname, '..', 'helper', 'CursorMindHelper.exe');
  const p = app.isPackaged ? packed : dev;
  return fs.existsSync(p) ? p : null;
}

function ensureProc(): boolean {
  if (proc && !proc.killed) return true;
  if (Date.now() < disabledUntil) return false;
  const exe = helperExe();
  if (!exe) {
    if (!missingLogged) {
      missingLogged = true;
      log('helper 未编译（dist/helper/CursorMindHelper.exe 不存在），本地层禁用');
    }
    return false;
  }
  try {
    proc = spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) {
    log('helper spawn 失败: ' + String(e));
    disabledUntil = Date.now() + 30_000;
    return false;
  }
  proc.stdout.setEncoding('utf8');
  rl = createInterface({ input: proc.stdout });
  rl.on('line', (line) => {
    const req = current;
    current = null;
    if (req) {
      if (req.timer) clearTimeout(req.timer);
      try { req.resolve(JSON.parse(line)); } catch { req.resolve(null); }
    }
    pump();
  });
  proc.stderr.on('data', (d) => log('helper stderr: ' + String(d).slice(0, 200)));
  proc.on('error', (e) => {
    log('helper error: ' + String(e));
    failCurrent();
    proc = null;
    disabledUntil = Date.now() + 30_000;
  });
  proc.on('exit', (code) => {
    log('helper exit code=' + code);
    failCurrent();
    proc = null;
    rl = null;
  });
  return true;
}

function failCurrent(): void {
  if (current) {
    if (current.timer) clearTimeout(current.timer);
    current.resolve(null);
    current = null;
  }
}

function pump(): void {
  if (current || queue.length === 0) return;
  if (!ensureProc() || !proc) {
    const pending = queue.splice(0);
    for (const p of pending) p.resolve(null);
    return;
  }
  const req = queue.shift() as Pending;
  current = req;
  try {
    proc.stdin.write(req.line + '\n');
  } catch (e) {
    log('helper write 失败: ' + String(e));
    failCurrent();
    proc = null;
    disabledUntil = Date.now() + 30_000;
    pump();
    return;
  }
  req.timer = setTimeout(() => {
    log('helper 超时: ' + req.line);
    failCurrent();
    try { proc?.kill(); } catch { /* 忽略 */ }
    proc = null;
    disabledUntil = Date.now() + 15_000;
    pump();
  }, req.line === 'desktop-icons' ? 1200 : 500);
}

function request(line: string): Promise<unknown> {
  return new Promise((resolve) => {
    queue.push({ line, resolve, timer: null });
    pump();
  });
}

/** 预热 helper（可选；首次请求也会懒启动） */
export function prewarmHelper(): void {
  void request('ping');
}

export async function getForeground(): Promise<ForegroundInfo | null> {
  const r = await request('foreground');
  if (!r || (r as { ok?: boolean }).ok !== true) return null;
  return r as ForegroundInfo;
}

export async function listDesktopIcons(): Promise<DesktopIcon[] | null> {
  const r = (await request('desktop-icons')) as { ok?: boolean; items?: DesktopIcon[] } | null;
  if (!r || r.ok !== true || !Array.isArray(r.items)) return null;
  return r.items;
}

export function closeHelper(): void {
  try { rl?.close(); } catch { /* 忽略 */ }
  rl = null;
  try { proc?.kill(); } catch { /* 忽略 */ }
  proc = null;
  failCurrent();
  queue = [];
}
