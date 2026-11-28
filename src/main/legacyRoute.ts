/**
 * 旧规则链（原 routeVoice 的 8 级先到先得）。
 *
 * 用途：
 *  - CURSORMIND_LLM_ROUTER=0 时作为唯一执行路径（行为与旧版一致）；
 *  - 模型分发失败时作为兜底；
 *  - 影子模式下只「判」不「做」，用于和模型分发结果对比。
 */
import type {
  BasicOp,
  CapabilityId,
  ExecutionContext,
  LegacyBranch,
  TurnSpec,
} from './routerTypes';
import {
  LASSO_QUESTION_RE,
  extractInputText,
  extractSearchPaste,
  isPasteIntent,
  isPolishIntent,
  isSpreadsheetForeground,
  isTableEditIntent,
  matchBasicOpId,
} from './textIntents';
import { isMcpTaskIntent, isWorkTaskIntent } from './intentRules';

export interface LegacyPlan {
  branch: LegacyBranch;
  capability: CapabilityId;
  params: Record<string, unknown>;
}

export interface LegacyResult {
  branch: LegacyBranch;
  handled: boolean;
}

/** 只判定，不执行（影子模式 / 日志对照用）。skipLasso 用于执行时圈选恰好失效后的二次判定。 */
export function legacyDecide(turn: TurnSpec, ctx: ExecutionContext, skipLasso = false): LegacyPlan {
  const t = turn.text.trim();

  // 圈选表格 + 修改指令：优先走表格编辑，而不是图片问答。
  if (turn.attachments.ready > 0 && isTableEditIntent(t) && isSpreadsheetForeground(turn)) {
    return { branch: 'table_edit', capability: 'table_edit', params: { instruction: t } };
  }
  // 圈选图 + 明确点名 MCP：图作为任务上下文交给 dsh，而不是走图片问答。
  if (turn.attachments.ready > 0 && isMcpTaskIntent(t, turn.mcpServers)) {
    return { branch: 'desktop_task', capability: 'desktop_task', params: { task: t } };
  }
  if (turn.attachments.ready > 0) {
    return { branch: 'image_qa', capability: 'image_qa', params: { question: t } };
  }
  if (!skipLasso && ctx.lassoAvailable() && LASSO_QUESTION_RE.test(t)) {
    return { branch: 'lasso', capability: 'lasso_qa', params: { question: t } };
  }
  if (isPolishIntent(t)) {
    return { branch: 'polish', capability: 'polish', params: { mode: 'polish' } };
  }
  const basic = matchBasicOpId(t);
  if (basic) {
    return { branch: 'basic_edit', capability: 'basic_edit', params: { op: basic } };
  }
  const direct = extractInputText(t);
  if (direct) {
    return { branch: 'input_text', capability: 'input_text', params: { text: direct } };
  }
  if (isPasteIntent(t)) {
    // 粘贴类在旧链里先调 qwen-plus 三分类；影子模式不额外发网络请求，只标 paste_llm
    return { branch: 'paste_llm', capability: 'paste', params: {} };
  }
  if (isWorkTaskIntent(t) || isMcpTaskIntent(t, turn.mcpServers)) {
    return { branch: 'desktop_task', capability: 'desktop_task', params: { task: t } };
  }
  return { branch: 'screen_guide', capability: 'screen_guide', params: { question: t } };
}

/** 执行旧链（行为与旧 routeVoice 对齐，不改写业务函数）。 */
export async function legacyExecute(
  turn: TurnSpec,
  ctx: ExecutionContext,
  signal: AbortSignal,
  skipLasso = false
): Promise<LegacyResult> {
  const plan = legacyDecide(turn, ctx, skipLasso);
  if (signal.aborted) return { branch: plan.branch, handled: false };
  const t = turn.text;
  const p = plan.params;

  switch (plan.branch) {
    case 'table_edit': {
      const ok = await ctx.tableEdit(t, turn, signal);
      return { branch: plan.branch, handled: ok };
    }

    case 'image_qa':
      await ctx.imageQa(t, turn.source);
      return { branch: plan.branch, handled: true };

    case 'lasso': {
      const ok = ctx.lassoQa(t);
      if (ok) return { branch: plan.branch, handled: true };
      // 圈选在判定与执行之间被 TTL/消费清掉：按旧链语义继续往下走
      return legacyExecute(turn, ctx, signal, true);
    }

    case 'polish':
      void ctx.polish();
      return { branch: plan.branch, handled: true };

    case 'basic_edit':
      void ctx.basicOp(String(p.op || 'copy') as BasicOp);
      return { branch: plan.branch, handled: true };

    case 'input_text':
      void ctx.inputText(String(p.text || ''));
      return { branch: plan.branch, handled: true };

    case 'paste_llm': {
      // 完全复刻旧链：LLM 分类失败 → 正则搜索降级 → 最后才贴剪贴板。
      // 但用户取消/新轮次打断时绝不能把 abort 当成“分类失败”去降级粘贴。
      const c = await ctx.classifyPaste(t, signal);
      if (signal.aborted) return { branch: plan.branch, handled: false };
      if (c && c.kind === 'input' && c.text) {
        void ctx.inputText(c.text);
      } else if (c && c.kind === 'search' && c.query) {
        void ctx.searchPaste(c.query);
      } else if (c && c.kind === 'clipboard') {
        void ctx.paste();
      } else {
        if (signal.aborted) return { branch: plan.branch, handled: false };
        const sq = extractSearchPaste(t);
        if (sq) void ctx.searchPaste(sq);
        else void ctx.paste();
      }
      return { branch: plan.branch, handled: true };
    }

    case 'desktop_task':
      ctx.desktopTask(t, { turnId: turn.id });
      return { branch: plan.branch, handled: true };

    case 'screen_guide':
    default:
      await ctx.screenGuide(t, { turnId: turn.id });
      return { branch: 'screen_guide', handled: true };
  }
}