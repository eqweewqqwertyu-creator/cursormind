/**
 * 路由决策日志。
 *
 * - .temp/router.jsonl：结构化、跨重启保留（每次启动不清空），用于评测与回放；
 * - .temp/hotkey.log：一行 [route] 摘要，沿用现有现场排查习惯（该文件启动即清空）。
 */
import * as fs from 'fs';
import * as path from 'path';
import { getRouterConfig } from './routerConfig';

const MAX_BYTES = 4 * 1024 * 1024;

function tempDir(): string {
  return path.join(__dirname, '..', '..', '.temp');
}

export function routerLogPath(): string {
  return path.join(tempDir(), 'router.jsonl');
}

function rotateIfNeeded(file: string): void {
  try {
    const st = fs.statSync(file);
    if (st.size <= MAX_BYTES) return;
    const backup = file + '.1';
    try { fs.unlinkSync(backup); } catch { /* 不存在 */ }
    fs.renameSync(file, backup);
  } catch {
    // 文件不存在/不可读：忽略
  }
}

export function appendRouterLog(record: Record<string, unknown>): void {
  if (!getRouterConfig().log) return;
  try {
    fs.mkdirSync(tempDir(), { recursive: true });
    const file = routerLogPath();
    rotateIfNeeded(file);
    fs.appendFileSync(file, JSON.stringify(record) + '\n', 'utf-8');
  } catch {
    // 日志失败不影响主链路
  }
}

export function logRouteLine(msg: string): void {
  try {
    fs.appendFileSync(path.join(tempDir(), 'hotkey.log'), '[route] ' + msg + '\n');
  } catch {
    // 忽略
  }
}