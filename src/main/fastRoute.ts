/**
 * 确定性快路径（阶段 1）。
 *
 * 只处理「整句紧匹配」的高置信指令；任何多意图/跨能力迹象都返回 null 交给模型。
 * 纯函数：只读 TurnSpec / ExecutionContext 的同步查询接口，不发起网络、不写状态。
 */
import type { ExecutionContext, RouteDecision, RouterConfig, TurnSpec } from './routerTypes';
import {
  ASK_RE,
  CROSS_CAP_RE,
  EXEC_MARK_RE,
  GUIDE_HINT_RE,
  INPUT_CROSS_RE,
  LASSO_QUESTION_RE,
  PASTE_EXACT_RE,
  POLISH_EXACT_RE,
  TRANSFORM_RE,
  extractInputText,
  extractSearchPaste,
  isSpreadsheetForeground,
  isTableEditIntent,
  isTeachingQuestion,
  matchBasicOpId,
} from './textIntents';
import { isMcpTaskIntent, isWorkTaskIntent } from './intentRules';
import { CAPABILITY_BY_ID } from './capabilities';

function fast(
  capability: RouteDecision['capability'],
  params: Record<string, unknown>,
  rule: string,
  reason: string,
  flags?: string[]
): RouteDecision {
  return {
    schemaVersion: 1,
    capability,
    params,
    confidence: 1,
    reason,
    source: 'fast',
    rule,
    flags,
  };
}

export function clarifyDecision(
  question: string,
  options: string[] | undefined,
  rule: string,
  reason: string,
  flags?: string[]
): RouteDecision {
  return {
    schemaVersion: 1,
    capability: 'clarify',
    params: options && options.length ? { question, options } : { question },
    confidence: 1,
    reason,
    source: 'clarify',
    rule,
    flags,
  };
}

export function fastRoute(
  turn: TurnSpec,
  ctx: ExecutionContext,
  cfg: RouterConfig
): RouteDecision | null {
  const t = turn.text.trim();
  const hasReady = turn.attachments.ready > 0;

  // 0) 明确点名已启用 MCP 服务器：优先于图片问答/交付冲突/搜索/教学。
  //    有圈选图也优先；图会作为文件上下文交给 dsh（见 dshRunner.composeTaskInput）。
  {
    const mcp = isMcpTaskIntent(t, turn.mcpServers);
    if (mcp && CAPABILITY_BY_ID.desktop_task.availability(turn).ok) {
      return fast('desktop_task', { task: t, mcp: true }, 'desktop_task.mcp', '点名已启用 MCP 服务器');
    }
  }

  // 1) 图文冲突：有图 + 明确交付要求 → 不吞掉，先追问（阶段 1 不支持按图生成文件）
  if (hasReady && turn.attachments.execMarker && turn.flags.attachPriority) {
    return clarifyDecision(
      '图片已作为参考。阶段 1 先支持问图片内容；要生成文件请先保存图片，再用文字告诉我。',
      ['问图片内容', '知道了'],
      'attach.exec_conflict',
      '有就绪图片且文本要求生成交付物',
      ['attach_exec_conflict']
    );
  }

  // 2) 圈选表格 + 修改指令：先于图片问答；执行器负责找 Excel/WPS 实例。
  if (
    hasReady &&
    turn.attachments.kinds.includes('lasso') &&
    isTableEditIntent(t) &&
    isSpreadsheetForeground(turn)
  ) {
    return fast('table_edit', { instruction: t }, 'table_edit.lasso', '圈选表格 + 修改指令');
  }

  // 3) 附件问答：有就绪图片且阶段 1 仍以附件为主能力
  if (hasReady && turn.flags.attachPriority) {
    return fast('image_qa', { question: t }, 'attach.primary', '有就绪图片，按图片问答处理');
  }

  // 3) 旧圈选回滚（保持旧链顺序：圈选在优化/编辑之前）
  if (
    turn.flags.legacyAttach &&
    turn.flags.legacyLasso &&
    ctx.lassoAvailable() &&
    LASSO_QUESTION_RE.test(t)
  ) {
    return fast('lasso_qa', { question: t }, 'lasso.legacy', '旧圈选链路命中指代');
  }

  // 4) 基础编辑：现有整句锚定正则
  const basic = matchBasicOpId(t);
  if (basic) return fast('basic_edit', { op: basic }, 'basic_edit.exact', '明确的基础编辑口令');

  // 5) 划选优化：整句紧匹配
  if (POLISH_EXACT_RE.test(t) && !ASK_RE.test(t)) {
    return fast('polish', { mode: 'polish' }, 'polish.exact', '明确的划选优化口令');
  }

  // 6) 直接输入：必须来自用户原句，且没有其它能力动作
  const directText = extractInputText(t);
  if (directText && !INPUT_CROSS_RE.test(t)) {
    return fast('input_text', { text: directText }, 'input_text.exact', '明确的「把 X 输入到光标」');
  }

  // 7) 搜索并粘贴：没有翻译/改写等二次加工
  const searchQuery = extractSearchPaste(t);
  if (searchQuery && !TRANSFORM_RE.test(t)) {
    return fast('search_paste', { query: searchQuery }, 'search_paste.exact', '明确的搜索并粘贴');
  }

  // 8) 纯粘贴剪贴板：整句紧匹配
  if (PASTE_EXACT_RE.test(t)) {
    if (!turn.clipboard.hasText) {
      return clarifyDecision('剪贴板是空的，要我先搜点什么再粘贴吗？', ['搜索', '换一段文字'], 'paste.empty', '纯粘贴但剪贴板为空');
    }
    return fast('paste', {}, 'paste.exact', '明确的粘贴剪贴板');
  }

  // 9) 后台任务：只接旧窄规则命中的明确交付；新的口语表达交给模型。
  //    纯交付任务若带裸「怎么」（如「怎么整理桌面文件」）交给模型判教学；MCP 任务保持旧直通。
  const workTask = isWorkTaskIntent(t);
  const mcpTask = isMcpTaskIntent(t, turn.mcpServers);
  if (
    turn.attachments.total === 0 &&
    (workTask || mcpTask) &&
    !CROSS_CAP_RE.test(t) &&
    !(workTask && !mcpTask && isTeachingQuestion(t))
  ) {
    if (CAPABILITY_BY_ID.desktop_task.availability(turn).ok) {
      return fast('desktop_task', { task: t, mcp: mcpTask }, 'desktop_task.exact', '旧规则命中的明确交付任务');
    }
  }

  // 10) 教学直通：强教学标记 + 无交付/跨能力动作 → 不调路由模型，直接视觉引擎
  if (
    cfg.guideFast &&
    turn.attachments.total === 0 &&
    GUIDE_HINT_RE.test(t) &&
    !CROSS_CAP_RE.test(t) &&
    !EXEC_MARK_RE.test(t)
  ) {
    return fast('screen_guide', { question: t }, 'guide.hint', '强教学标记且无交付/跨能力动作');
  }

  return null;
}