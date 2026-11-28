/**
 * 路由编排：off / shadow / on 三态。
 *
 * on:
 *   快路径命中 → 执行
 *   否则一次模型分发 → 高置信执行 / 歧义 clarify / 失败回退旧链
 * off:
 *   完全走旧链
 * shadow:
 *   旧链照常执行；模型分发只算不做，结果写 router.jsonl 对比
 */
import type {
  CapabilityId,
  DispatchOutcome,
  ExecutionContext,
  LegacyBranch,
  RouteDecision,
  RouterConfig,
  TurnSpec,
} from './routerTypes';
import { getRouterConfig } from './routerConfig';
import { fastRoute } from './fastRoute';
import { dispatchTurn } from './dispatcher';
import { legacyDecide, legacyExecute, type LegacyPlan } from './legacyRoute';
import { executeCapability } from './capabilities';
import { appendRouterLog, logRouteLine } from './routerLog';
import { recordTurnHistory } from './turnContext';

export async function decideTurn(
  turn: TurnSpec,
  ctx: ExecutionContext,
  cfg: RouterConfig,
  signal: AbortSignal
): Promise<DispatchOutcome> {
  const f = fastRoute(turn, ctx, cfg);
  if (f) return { ok: true, decision: f };
  return dispatchTurn(turn, cfg, signal);
}

function capabilityOf(plan: LegacyPlan): CapabilityId {
  return plan.capability;
}

function agreeLabel(decision: RouteDecision | null, legacy: LegacyBranch): string {
  if (!decision) return 'none';
  const legacyCap = legacy === 'paste_llm' ? 'paste' : legacy;
  if (decision.capability === legacyCap) return 'exact';
  if (
    legacy === 'paste_llm' &&
    (decision.capability === 'paste' || decision.capability === 'input_text' || decision.capability === 'search_paste')
  ) {
    return 'partial';
  }
  return 'diff';
}

function summarizeDecision(d: RouteDecision): Record<string, unknown> {
  return {
    ok: true,
    capability: d.capability,
    params: d.params,
    confidence: d.confidence,
    source: d.source,
    provider: d.provider,
    model: d.model,
    ms: d.latencyMs,
    attempt: d.attempt,
    reason: d.reason,
  };
}

function baseRecord(turn: TurnSpec, mode: string): Record<string, unknown> {
  return {
    v: 1,
    ts: Date.now(),
    turnId: turn.id,
    seq: turn.seq,
    source: turn.source,
    mode,
    text: turn.text.slice(0, 200),
    textLen: turn.text.length,
    attach: {
      total: turn.attachments.total,
      ready: turn.attachments.ready,
      pending: turn.attachments.pending,
      role: turn.attachments.role,
      execMarker: turn.attachments.execMarker,
    },
    fg: turn.foreground
      ? { title: turn.foreground.title, className: turn.foreground.className, isDesktop: turn.foreground.isDesktop }
      : null,
    cursor: turn.cursor,
    screen: { available: turn.screen.shotAvailable, ageMs: turn.screen.ageMs },
    clipboard: turn.clipboard,
    mcp: turn.mcpServers.length,
    skills: turn.skills.map((s) => s.name),
  };
}

function recordHistory(turn: TurnSpec, decision: RouteDecision): void {
  recordTurnHistory({
    role: 'user',
    text: turn.text,
    capability: decision.capability,
    at: Date.now(),
  });
  if (decision.capability === 'clarify') {
    recordTurnHistory({
      role: 'assistant',
      text: String(decision.params.question || ''),
      capability: 'clarify',
      at: Date.now(),
    });
  } else {
    recordTurnHistory({
      role: 'assistant',
      text: decision.reason,
      capability: decision.capability,
      at: Date.now(),
    });
  }
}

async function execute(
  decision: RouteDecision,
  turn: TurnSpec,
  ctx: ExecutionContext,
  signal: AbortSignal
): Promise<boolean> {
  if (signal.aborted) return true; // 已取消：视为消费，绝不回退重放
  const res = await executeCapability(decision, turn, ctx, signal);
  if (signal.aborted) return true; // 执行途中被取消：不再 clarify/回退
  if (res.handled) return true;
  if (res.started) {
    // 执行器已经真正跑过（如 attachments.ask 失败）：不回退、不重复调用，也不补一条噪音澄清
    return true;
  }
  if (decision.source === 'fast') {
    // 仅 availability/参数校验阶段失败：说明快路径规则误判，允许旧链兜底
    return false;
  }
  ctx.clarify(res.message || '这个操作没完成，换个说法再试？');
  return true;
}

export async function routeTurn(
  turn: TurnSpec,
  ctx: ExecutionContext,
  signal: AbortSignal,
  cfg: RouterConfig = getRouterConfig()
): Promise<void> {
  const started = Date.now();
  const mode = cfg.mode;

  try {
    if (mode === 'off') {
      const plan = legacyDecide(turn, ctx);
      const res = await legacyExecute(turn, ctx, signal);
      const executed = signal.aborted || !res.handled ? 'cancelled' : res.branch;
      const record = baseRecord(turn, 'off');
      record.legacy = { branch: plan.branch };
      record.executed = executed;
      record.totalMs = Date.now() - started;
      appendRouterLog(record);
      logRouteLine(`turn=${turn.id} mode=off legacy=${plan.branch} exec=${executed} ms=${record.totalMs}`);
      if (!signal.aborted && res.handled) {
        recordHistory(turn, {
          schemaVersion: 1,
          capability: capabilityOf(plan),
          params: plan.params,
          confidence: 1,
          reason: 'legacy',
          source: 'fallback',
          legacyBranch: plan.branch,
        });
      }
      return;
    }

    if (mode === 'shadow') {
      const plan = legacyDecide(turn, ctx);
      const routerP = decideTurn(turn, ctx, cfg, signal).catch(
        (): DispatchOutcome => ({ ok: false, error: 'exception' })
      );
      const res = await legacyExecute(turn, ctx, signal);
      const routerOut = await routerP;
      const routerDecision = routerOut.ok ? routerOut.decision : null;

      const record = baseRecord(turn, 'shadow');
      record.router = routerOut.ok
        ? summarizeDecision(routerOut.decision)
        : { ok: false, error: routerOut.error };
      record.legacy = { branch: plan.branch };
      record.agree = agreeLabel(routerDecision, plan.branch);
      record.executed = signal.aborted || !res.handled ? 'cancelled' : res.branch;
      record.totalMs = Date.now() - started;
      appendRouterLog(record);
      logRouteLine(
        `turn=${turn.id} mode=shadow router=${routerDecision ? routerDecision.capability : 'fail'} ` +
          `legacy=${plan.branch} agree=${record.agree} exec=${record.executed} ms=${record.totalMs}`
      );
      if (!signal.aborted && res.handled) {
        recordHistory(turn, {
          schemaVersion: 1,
          capability: capabilityOf(plan),
          params: plan.params,
          confidence: 1,
          reason: 'legacy',
          source: 'fallback',
          legacyBranch: plan.branch,
        });
      }
      return;
    }

    // on
    const fast = fastRoute(turn, ctx, cfg);
    let routerOut: DispatchOutcome | null = null;
    let decision: RouteDecision | null = fast;

    if (!decision) {
      routerOut = await dispatchTurn(turn, cfg, signal);
      if (routerOut.ok) decision = routerOut.decision;
    }

    // 分发途中被新轮次/Esc 取消：直接结束，绝不回退（否则会把 abort 当成失败去粘贴）
    if (signal.aborted || (routerOut && !routerOut.ok && routerOut.cancelled)) {
      const record = baseRecord(turn, 'on');
      record.fast = fast
        ? { hit: true, capability: fast.capability, rule: fast.rule }
        : { hit: false };
      record.router = routerOut
        ? routerOut.ok
          ? summarizeDecision(routerOut.decision)
          : { ok: false, error: routerOut.error, cancelled: routerOut.cancelled === true }
        : { skipped: 'fast' };
      record.executed = 'cancelled';
      record.totalMs = Date.now() - started;
      appendRouterLog(record);
      logRouteLine(`turn=${turn.id} mode=on exec=cancelled ms=${record.totalMs}`);
      return;
    }

    let legacyPlan: LegacyPlan | null = null;
    let executed = '';
    let fallback = false;

    if (signal.aborted) {
      executed = 'cancelled';
    } else if (decision) {
      const ok = await execute(decision, turn, ctx, signal);
      if (signal.aborted) {
        executed = 'cancelled';
      } else if (ok) {
        executed = decision.capability;
      } else {
        fallback = true;
        legacyPlan = legacyDecide(turn, ctx);
        const res = await legacyExecute(turn, ctx, signal);
        executed = signal.aborted || !res.handled ? 'cancelled' : res.branch;
      }
    } else {
      fallback = true;
      legacyPlan = legacyDecide(turn, ctx);
      const res = await legacyExecute(turn, ctx, signal);
      executed = signal.aborted || !res.handled ? 'cancelled' : res.branch;
    }

    const record = baseRecord(turn, 'on');
    record.fast = fast
      ? { hit: true, capability: fast.capability, rule: fast.rule }
      : { hit: false };
    record.router = routerOut
      ? routerOut.ok
        ? summarizeDecision(routerOut.decision)
        : { ok: false, error: routerOut.error }
      : { skipped: 'fast' };
    record.legacy = legacyPlan ? { branch: legacyPlan.branch } : undefined;
    record.fallback = fallback;
    record.executed = executed;
    record.totalMs = Date.now() - started;
    appendRouterLog(record);
    logRouteLine(
      `turn=${turn.id} mode=on fast=${fast ? fast.capability : '-'} ` +
        `router=${routerOut ? (routerOut.ok ? routerOut.decision.capability : 'fail:' + routerOut.error) : '-'} ` +
        `exec=${executed} fallback=${fallback} ms=${record.totalMs}`
    );

    // 历史：优先记录实际执行的能力；fallback 记录旧链分支；取消轮次不写假历史
    if (!signal.aborted && executed !== 'cancelled') {
      if (fallback && legacyPlan) {
        recordHistory(turn, {
          schemaVersion: 1,
          capability: capabilityOf(legacyPlan),
          params: legacyPlan.params,
          confidence: 1,
          reason: 'legacy-fallback',
          source: 'fallback',
          legacyBranch: legacyPlan.branch,
        });
      } else if (decision) {
        recordHistory(turn, decision);
      }
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    appendRouterLog({ ...baseRecord(turn, mode), error: msg, totalMs: Date.now() - started });
    logRouteLine(`turn=${turn.id} mode=${mode} error=${msg}`);
    if (signal.aborted) return; // 取消导致的异常不再对用户播报
    try {
      ctx.clarify('路由出错了，再说一次试试？');
    } catch {
      // 兜底提示也失败：只留日志
    }
  }
}