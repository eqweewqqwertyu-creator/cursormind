/**
 * 一轮请求的上下文快照 + 轮次句柄 + 轻量会话历史。
 *
 * 原则：只收集「路由决策需要、且获取不阻塞」的事实。
 *  - 截图只 peek，不 await；
 *  - 剪贴板只取布尔，不取全文；
 *  - 附件只取数量/来源，不读 dataURL；
 *  - 技能只取摘要，不读正文。
 */
import { clipboard, screen } from 'electron';
import * as attachments from './attachments';
import { getRecentForeground, peekRecentShot } from './screenPrefetch';
import { enabledMcpServers } from './mcpConfig';
import { listEnabledSkillBriefs, workspaceDirPath } from './dshRunner';
import { hasLasso } from './lasso';
import { effectiveRouterMode, getRouterConfig } from './routerConfig';
import { EXEC_MARK_RE } from './textIntents';
import type {
  TurnHandle,
  TurnHistoryEntry,
  TurnSource,
  TurnSpec,
} from './routerTypes';

interface MutableTurnHandle extends TurnHandle {
  cancel(reason: string): void;
}

let seq = 0;
let active: MutableTurnHandle | null = null;

/** 开始新一轮：取消上一轮未完成的路由/分发 */
export function beginTurn(): TurnHandle {
  if (active && !active.cancelled) active.cancel('new-turn');
  const s = ++seq;
  const ac = new AbortController();
  let cancelled = false;
  const handle: MutableTurnHandle = {
    id: 'turn-' + s + '-' + Date.now(),
    seq: s,
    signal: ac.signal,
    get cancelled(): boolean {
      return cancelled;
    },
    cancel(reason: string): void {
      if (cancelled) return;
      cancelled = true;
      ac.abort(reason);
    },
  };
  active = handle;
  return handle;
}

export function cancelActiveTurn(reason: string): void {
  active?.cancel(reason);
  active = null;
}

export function currentTurnId(): string | null {
  return active ? active.id : null;
}

// ================= 轻量路由历史（最多 6 条） =================

let history: TurnHistoryEntry[] = [];
const HISTORY_MAX = 6;

export function getTurnHistory(): TurnHistoryEntry[] {
  return history.slice();
}

export function recordTurnHistory(entry: TurnHistoryEntry): void {
  history.push(entry);
  if (history.length > HISTORY_MAX) history = history.slice(history.length - HISTORY_MAX);
}

export function resetTurnHistory(): void {
  history = [];
}

// ================= TurnSpec =================

export function buildTurnSpec(handle: TurnHandle, source: TurnSource, text: string): TurnSpec {
  const views = attachments.snapshot();
  const ready = views.filter((v) => v.status === 'ready').length;
  const cfg = getRouterConfig();
  const peek = peekRecentShot();

  const fg = getRecentForeground(30_000);
  let cursor: { x: number; y: number } | null = null;
  try {
    const p = screen.getCursorScreenPoint();
    cursor = { x: p.x, y: p.y };
  } catch {
    cursor = null;
  }

  let clipHasText = false;
  try {
    clipHasText = clipboard.readText().trim().length > 0;
  } catch {
    clipHasText = false;
  }

  const legacyAttach = process.env.CURSORMIND_ATTACH === '0';
  const lassoOn = hasLasso();

  return {
    id: handle.id,
    seq: handle.seq,
    source,
    text,
    askedAt: Date.now(),
    attachments: {
      total: views.length,
      ready,
      pending: views.length - ready,
      kinds: Array.from(new Set(views.map((v) => v.source))),
      role: cfg.attachPriority ? 'primary' : 'context',
      execMarker: EXEC_MARK_RE.test(text),
    },
    foreground: fg
      ? {
          title: fg.title || '',
          className: fg.className || '',
          isDesktop: !!fg.isDesktop,
          minimized: !!fg.minimized,
          cloaked: Number(fg.cloaked || 0),
        }
      : null,
    cursor,
    screen: {
      shotAvailable: !!peek.shot,
      width: peek.shot?.width,
      height: peek.shot?.height,
      ageMs: peek.ageMs ?? undefined,
      inflight: peek.inflight,
    },
    clipboard: { hasText: clipHasText },
    keys: {
      deepseek: !!process.env.DEEPSEEK_API_KEY,
      qwen: !!process.env.QWEN_API_KEY,
    },
    mcpServers: enabledMcpServers().map((s) => ({ name: s.name, serverName: s.serverName })),
    skills: listEnabledSkillBriefs(),
    history: getTurnHistory(),
    workspace: workspaceDirPath(),
    flags: {
      legacyAttach,
      legacyLasso: legacyAttach && lassoOn,
      attachPriority: cfg.attachPriority,
      routerMode: effectiveRouterMode(),
      guideFast: cfg.guideFast,
    },
  };
}