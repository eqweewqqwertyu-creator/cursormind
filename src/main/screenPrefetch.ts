/**
 * 输入阶段预取 DIP 截图 + 前台窗口信息。
 *
 * 关键：captureScreen 是 DIP（与 overlay/Agent/Qwen 坐标一致）；frameCache 是物理像素，
 * 不要混用。打字在面板出现前预取；语音在 ASR 音频到达时与转写并行预取。
 * 面板获得焦点后 GetForegroundWindow 会返回本应用，因此必须保留预取时的前台信息。
 */
import * as fs from 'fs';
import * as path from 'path';
import { captureScreen, type ScreenShot } from './screenshot';
import { getForeground, type ForegroundInfo } from './helper-client';
import { getCachedShot } from './frameCache';

const logFile = path.join(__dirname, '..', '..', '.temp', 'hotkey.log');
function log(msg: string): void {
  try { fs.appendFileSync(logFile, '[prefetch] ' + msg + '\n'); } catch { /* 忽略 */ }
}

interface Snapshot {
  shot: ScreenShot | null;
  fg: ForegroundInfo | null;
  at: number;
}

let recent: Snapshot | null = null;
let inflight: Promise<Snapshot> | null = null;
let lastFg: ForegroundInfo | null = null;
let lastFgAt = 0;

/** 只记录当前前台窗口，不截图（打字态已有 frameCache 预热帧，避免重复截屏） */
export function recordForeground(): void {
  void getForeground().then((fg) => {
    if (fg) { lastFg = fg; lastFgAt = Date.now(); }
  }).catch(() => { /* 忽略 */ });
}

/** 启动一次预取（异步；重复调用幂等，已有 1.5s 内快照则跳过） */
export function prefetchScreen(): void {
  if (inflight) return;
  if (recent && Date.now() - recent.at < 1500) return;
  const started = Date.now();
  inflight = (async (): Promise<Snapshot> => {
    const [shot, fg] = await Promise.all([
      captureScreen().catch(() => null),
      getForeground().catch(() => null),
    ]);
    const s: Snapshot = { shot, fg, at: Date.now() };
    recent = s;
    if (fg) { lastFg = fg; lastFgAt = s.at; }
    log('预取完成 ' + (s.at - started) + 'ms shot=' + (shot ? shot.width + 'x' + shot.height : 'null') +
      ' fg=' + (fg ? fg.className + (fg.isDesktop ? ' desktop' : '') : 'null'));
    return s;
  })();
  void inflight.finally(() => { inflight = null; });
}

/** 最近一张 DIP 截图；优先显式预取，其次复用 frameCache 预热帧（转 DIP） */
export async function getRecentShot(maxAgeMs = 15_000): Promise<ScreenShot | null> {
  if (inflight) await inflight.catch(() => null);
  if (recent && recent.shot && Date.now() - recent.at <= maxAgeMs) return recent.shot;
  const cached = await getCachedShot(maxAgeMs);
  if (cached) {
    log('截图复用预热帧 ' + cached.width + 'x' + cached.height + '（DIP ' + Math.round(cached.screenWidth) + 'x' + Math.round(cached.screenHeight) + '）');
    return cached;
  }
  return null;
}

/** 预取/记录时的前台窗口（面板抢焦点后仍可用） */
export function getRecentForeground(maxAgeMs = 30_000): ForegroundInfo | null {
  if (recent && Date.now() - recent.at <= maxAgeMs && recent.fg) return recent.fg;
  if (lastFg && Date.now() - lastFgAt <= maxAgeMs) return lastFg;
  return null;
}

export interface ShotPeek {
  shot: ScreenShot | null;
  ageMs: number | null;
  inflight: boolean;
}

/**
 * 非阻塞查看最近截图：只读现有快照，不等在途预取，不读 frameCache。
 * 路由决策只需要「有没有截图/多大/多旧」，绝不能在这里 await 截图。
 */
export function peekRecentShot(maxAgeMs = 15_000): ShotPeek {
  const now = Date.now();
  const fresh = recent && recent.shot && now - recent.at <= maxAgeMs ? recent.shot : null;
  return {
    shot: fresh,
    ageMs: recent ? now - recent.at : null,
    inflight: !!inflight,
  };
}

export function clearPrefetch(): void {
  recent = null;
}
