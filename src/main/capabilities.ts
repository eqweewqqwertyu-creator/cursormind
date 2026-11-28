/**
 * 能力注册表（阶段 1）。
 *
 * 每个用户能力声明：模型可读描述、参数 schema、本轮可用性、执行映射、副作用与确认级别。
 * 本文件只依赖 routerTypes / textIntents，不 import electron 或业务模块；
 * 真正的执行器由 index.ts 通过 ExecutionContext 注入。
 */
import type {
  BasicOp,
  CapabilityDef,
  CapabilityId,
  CapabilityResult,
  ExecutionContext,
  RouteDecision,
  TurnSpec,
} from './routerTypes';
import { extractInputText, extractSearchPaste, isInputTextGrounded, isSpreadsheetForeground } from './textIntents';
import { isMcpTaskIntent } from './intentRules';

function str(v: unknown, min: number, max: number): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (s.length < min || s.length > max) return null;
  return s;
}

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

const BASIC_OPS: BasicOp[] = ['copy', 'delete', 'select_all', 'undo', 'redo'];

function always(): { ok: boolean } {
  return { ok: true };
}

export const CAPABILITIES: CapabilityDef[] = [
  {
    id: 'image_qa',
    title: '看图片/圈选图回答',
    description:
      '当本轮有就绪图片（圈选截图或用户选择的本地图片）时，回答图片内容、比较图片、识别图中元素。不用于生成文件或执行桌面任务。',
    params: {
      type: 'object',
      properties: { question: { type: 'string', minLength: 0, maxLength: 500 } },
    },
    availability: (turn) => {
      if (turn.attachments.ready <= 0) return { ok: false, reason: '没有就绪图片' };
      if (turn.attachments.execMarker && turn.flags.attachPriority) {
        return { ok: false, reason: '图片是参考，但文本要求生成交付物；阶段 1 不支持按图生成文件' };
      }
      return { ok: true };
    },
    execute: async (args, turn, ctx) => {
      const q = str(args.question, 1, 500) || turn.text;
      const handled = await ctx.imageQa(q, turn.source);
      return { handled, message: handled ? undefined : '图片问答未接管' };
    },
    sideEffect: 'none',
    confirm: 'none',
    fastPath: true,
    modelVisible: true,
    legacyBranch: 'image_qa',
  },
  {
    id: 'table_edit',
    title: '圈选表格并按指令修改',
    description:
      '当本轮有圈选图片，且用户要求修改 Excel/WPS 表格里的内容时使用：改值、替换文字、写公式、设置格式、插入/删除行列。不是解释表格内容（那用 image_qa），也不是生成新的表格文件（那用 desktop_task）。',
    params: {
      type: 'object',
      properties: { instruction: { type: 'string', minLength: 1, maxLength: 500 } },
      required: ['instruction'],
    },
    availability: (turn) => {
      if (turn.attachments.ready <= 0) return { ok: false, reason: '没有就绪的圈选图片' };
      if (!turn.attachments.kinds.includes('lasso')) return { ok: false, reason: '本次附件不是圈选图片' };
      if (!isSpreadsheetForeground(turn)) return { ok: false, reason: '当前前台不像 Excel/WPS 表格' };
      return { ok: true };
    },
    execute: async (args, turn, ctx, signal) => {
      const instruction = str(args.instruction, 1, 500) || turn.text;
      const handled = await ctx.tableEdit(instruction, turn, signal);
      return { handled, message: handled ? undefined : '当前没有可写的 Excel/WPS 表格' };
    },
    sideEffect: 'danger',
    confirm: 'explicit',
    fastPath: false,
    modelVisible: true,
  },
  {
    id: 'polish',
    title: '划选优化/润色',
    description:
      '优化、润色、改写当前选中的文本并替换回原文。用户说「优化这段/润色这句」时用；不用于教用户怎么写，也不用于没有划选的场景。',
    params: {
      type: 'object',
      properties: { mode: { type: 'string', enum: ['polish'] } },
    },
    availability: always,
    execute: async (_args, _turn, ctx) => {
      // 与旧链一致：划选优化自管 UI/耗时，不阻塞本轮路由收尾
      void ctx.polish();
      return { handled: true };
    },
    sideEffect: 'input',
    confirm: 'implicit',
    fastPath: true,
    modelVisible: true,
    legacyBranch: 'polish',
  },
  {
    id: 'basic_edit',
    title: '基础编辑（复制/删除/全选/撤销/重做）',
    description:
      '对当前选中的文本执行复制、删除、全选、撤销、重做。复制（Ctrl+C）不是粘贴；粘贴请用 paste。只在用户给出明确整句口令时用；提问句（怎么复制）不要用。',
    params: {
      type: 'object',
      properties: { op: { type: 'string', enum: BASIC_OPS } },
      required: ['op'],
    },
    availability: always,
    execute: async (args, _turn, ctx) => {
      const op = String(args.op || '') as BasicOp;
      void ctx.basicOp(op);
      return { handled: true };
    },
    sideEffect: 'input',
    confirm: 'implicit',
    fastPath: true,
    modelVisible: true,
    legacyBranch: 'basic_edit',
  },
  {
    id: 'input_text',
    title: '把明确文字输入到光标',
    description:
      '把用户明确说出的一段文字原样输入到当前光标处。text 必须取自用户原话，不搜索、不改写、不翻译。用户只说粘贴/贴、没给出具体文字时不要选它。',
    params: {
      type: 'object',
      properties: { text: { type: 'string', minLength: 1, maxLength: 500 } },
      required: ['text'],
    },
    availability: always,
    execute: async (args, _turn, ctx) => {
      void ctx.inputText(String(args.text || ''));
      return { handled: true };
    },
    sideEffect: 'input',
    confirm: 'implicit',
    fastPath: true,
    modelVisible: true,
    legacyBranch: 'input_text',
  },
  {
    id: 'paste',
    title: '粘贴剪贴板',
    description:
      '把剪贴板现有内容粘贴到当前光标。用户只说「粘贴/贴到这」、没有要搜索或输入的具体文字时用。不是复制，也不是输入新文字。',
    params: { type: 'object', properties: {} },
    availability: (turn) => (turn.clipboard.hasText ? { ok: true } : { ok: false, reason: '剪贴板没有文本' }),
    execute: async (_args, _turn, ctx) => {
      void ctx.paste();
      return { handled: true };
    },
    sideEffect: 'input',
    confirm: 'implicit',
    fastPath: true,
    modelVisible: true,
    legacyBranch: 'paste_llm',
  },
  {
    id: 'search_paste',
    title: '联网搜索并粘贴',
    description:
      '联网搜索一个简短查询，把唯一答案（网址/电话/天气等）粘贴到当前光标。仅当用户明确要求把搜索结果粘贴到光标时用；纯搜索（没说要粘贴）不要选它，走 clarify。',
    params: {
      type: 'object',
      properties: { query: { type: 'string', minLength: 1, maxLength: 80 } },
      required: ['query'],
    },
    availability: (turn) => (turn.keys.qwen ? { ok: true } : { ok: false, reason: '未配置 QWEN_API_KEY' }),
    execute: async (args, _turn, ctx) => {
      void ctx.searchPaste(String(args.query || ''));
      return { handled: true };
    },
    sideEffect: 'network',
    confirm: 'implicit',
    fastPath: true,
    modelVisible: true,
    legacyBranch: 'paste_llm',
  },
  {
    id: 'desktop_task',
    title: '后台执行/交付文件',
    description:
      '实际交付一个文件、脚本、代码、文档、表格、报告、清单、PPT、PDF、周报、CSV，或使用已启用的 MCP 服务器（Blender、浏览器等）完成任务。一个交付物包含多个步骤也用它。不用于教用户怎么操作，也不用于回答图片内容。',
    params: {
      type: 'object',
      properties: {
        task: { type: 'string', minLength: 1, maxLength: 2000 },
        mcp: { type: 'boolean' },
      },
      required: ['task'],
    },
    availability: (turn) => {
      if (!turn.keys.deepseek) return { ok: false, reason: '未配置 DEEPSEEK_API_KEY' };
      // 有圈选图时，只有用户明确点名 MCP 服务器才允许后台任务；
      // 圈选图会作为文件上下文交给 dsh（见 dshRunner.composeTaskInput）。
      const mcpIntent = isMcpTaskIntent(turn.text, turn.mcpServers);
      if (turn.attachments.ready > 0 && turn.flags.attachPriority && !mcpIntent) {
        return { ok: false, reason: '当前有图片附件；请先处理图片，或点名要用的 MCP 服务器' };
      }
      return { ok: true };
    },
    execute: async (args, turn, ctx) => {
      const task = String(args.task || '');
      ctx.desktopTask(task, { turnId: turn.id, mcp: args.mcp === true });
      return { handled: true };
    },
    sideEffect: 'file',
    confirm: 'implicit',
    fastPath: true,
    modelVisible: true,
    legacyBranch: 'desktop_task',
  },
  {
    id: 'screen_guide',
    title: '视觉教学/指路/问答',
    description:
      '教学、指路和一般问答：找按钮、菜单、功能在哪、怎么操作、下一步点什么；打开/点开/切换界面也属于指路；也可回答知识或闲聊。教用户自己做，不代替用户操作。',
    params: {
      type: 'object',
      properties: {
        question: { type: 'string', minLength: 1, maxLength: 500 },
        target: { type: 'string', minLength: 1, maxLength: 40 },
      },
      required: ['question'],
    },
    availability: always,
    execute: async (args, turn, ctx) => {
      const q = str(args.question, 1, 500) || turn.text;
      await ctx.screenGuide(q, { turnId: turn.id });
      return { handled: true };
    },
    sideEffect: 'none',
    confirm: 'none',
    fastPath: true,
    modelVisible: true,
    legacyBranch: 'screen_guide',
  },
  {
    id: 'clarify',
    title: '追问澄清',
    description:
      '当请求有歧义、缺少关键参数，或想用的能力当前不可用时，只问一个最短的问题；不执行任何操作。',
    params: {
      type: 'object',
      properties: {
        question: { type: 'string', minLength: 1, maxLength: 80 },
        options: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 30 }, maxItems: 4 },
      },
      required: ['question'],
    },
    availability: always,
    execute: async (args, _turn, ctx) => {
      ctx.clarify(str(args.question, 1, 80) || '能再说具体一点吗？');
      return { handled: true };
    },
    sideEffect: 'none',
    confirm: 'none',
    fastPath: false,
    modelVisible: true,
  },
  {
    id: 'lasso_qa',
    title: '旧圈选区域问答（回滚）',
    description: '回滚能力：对旧版圈选区域做看图问答，仅 CURSORMIND_ATTACH=0 时可用。',
    params: {
      type: 'object',
      properties: { question: { type: 'string', minLength: 1, maxLength: 500 } },
    },
    availability: (turn) =>
      turn.flags.legacyAttach && turn.flags.legacyLasso
        ? { ok: true }
        : { ok: false, reason: '旧圈选链路未启用' },
    execute: async (_args, turn, ctx) => {
      const ok = ctx.lassoQa(turn.text);
      return { handled: ok, message: ok ? undefined : '旧圈选未接管' };
    },
    sideEffect: 'none',
    confirm: 'none',
    fastPath: true,
    modelVisible: false,
    legacyBranch: 'lasso',
  },
];

export const CAPABILITY_BY_ID: Record<string, CapabilityDef> = Object.fromEntries(
  CAPABILITIES.map((c) => [c.id, c])
) as Record<string, CapabilityDef>;

export interface CatalogEntry {
  def: CapabilityDef;
  available: boolean;
  reason?: string;
}

export function getCatalog(turn: TurnSpec): CatalogEntry[] {
  return CAPABILITIES.map((def) => {
    const a = def.availability(turn);
    return { def, available: a.ok, reason: a.reason };
  });
}

export interface ParamCheck {
  ok: boolean;
  params: Record<string, unknown>;
  error?: string;
}

/** 严格参数校验：多余字段丢弃；非法枚举/长度/编造输入文字一律拒绝。 */
export function validateParams(id: CapabilityId, raw: unknown, turn: TurnSpec): ParamCheck {
  const a = obj(raw);
  switch (id) {
    case 'image_qa': {
      // 问题以用户原话为准，避免模型改写；空文本交给执行器的默认问题
      return { ok: true, params: turn.text ? { question: turn.text } : {} };
    }
    case 'table_edit': {
      // 修改指令以用户原话为准，避免模型改写丢条件
      const instruction = str(turn.text, 1, 500);
      if (!instruction) return { ok: false, params: {}, error: '表格修改指令为空或过长' };
      return { ok: true, params: { instruction } };
    }
    case 'polish':
      return { ok: true, params: { mode: 'polish' } };
    case 'basic_edit': {
      const op = String(a.op || '') as BasicOp;
      if (!BASIC_OPS.includes(op)) return { ok: false, params: {}, error: 'op 非法' };
      const verb: Record<BasicOp, RegExp> = {
        copy: /复制|拷贝/,
        delete: /删除|删掉|移除|去掉/,
        select_all: /全选|选择全部|选中全部/,
        undo: /撤销|撤回|后退一步|取消上一步|上一步/,
        redo: /重做|恢复上一步/,
      };
      if (!verb[op].test(turn.text)) return { ok: false, params: {}, error: '文本没有对应的编辑动作' };
      return { ok: true, params: { op } };
    }
    case 'input_text': {
      // 正则能抽出「X 个字/这个词」时以抽取结果为准；模型只负责判断走哪条能力。
      const extracted = extractInputText(turn.text);
      if (extracted) return { ok: true, params: { text: extracted } };
      const text = str(a.text, 1, 500);
      if (!text) return { ok: false, params: {}, error: 'text 缺失或过长' };
      if (text === turn.text.trim()) return { ok: false, params: {}, error: '不能把整句指令当输入文字' };
      if (/^(?:把|帮我|给我|请|输入|粘贴|贴|发|填|到|在|往)/.test(text)) {
        return { ok: false, params: {}, error: 'text 带有指令词，未抽出真正的输入内容' };
      }
      if (!isInputTextGrounded(turn.text, text)) {
        return { ok: false, params: {}, error: 'text 不是用户原句中的内容（疑似编造）' };
      }
      return { ok: true, params: { text } };
    }
    case 'paste':
      return { ok: true, params: {} };
    case 'search_paste': {
      // 正则能抽出明确搜索词时以抽取结果为准；否则模型给的 query 必须来自用户原话，防编造。
      const extracted = extractSearchPaste(turn.text);
      if (extracted) return { ok: true, params: { query: extracted } };
      const query = str(a.query, 1, 80);
      if (!query) return { ok: false, params: {}, error: 'query 缺失或过长' };
      if (/^(?:这个|那个|它|这段|这句|这些|那些|这里|那里|东西)$/.test(query)) {
        return { ok: false, params: {}, error: 'query 是泛指，未说明要搜什么' };
      }
      if (!isInputTextGrounded(turn.text, query)) {
        return { ok: false, params: {}, error: 'query 不是用户原句中的内容（疑似编造）' };
      }
      return { ok: true, params: { query } };
    }
    case 'desktop_task': {
      // 任务原文以用户原话为准：模型改写会破坏技能关键词与风险正则
      const task = str(turn.text, 1, 2000);
      if (!task) return { ok: false, params: {}, error: '任务为空或过长' };
      // mcp 以文本命中的已启用服务器为准，不信任模型自报（否则会把 MCP 任务降回 180s 超时）
      const mcp = isMcpTaskIntent(turn.text, turn.mcpServers);
      return { ok: true, params: { task, mcp } };
    }
    case 'screen_guide': {
      // 问题原文以用户原话为准，避免模型改写成"如何打开微信？"这类二次加工；
      // target 只是模型提示，执行器不用它，统一不输出，减少参数漂移。
      const q = str(turn.text, 1, 500);
      if (!q) return { ok: false, params: {}, error: '问题为空或过长' };
      return { ok: true, params: { question: q } };
    }
    case 'clarify': {
      const q = str(a.question, 1, 80);
      if (!q) return { ok: false, params: {}, error: 'question 缺失或过长' };
      const options = Array.isArray(a.options)
        ? a.options.map((x) => str(x, 1, 30)).filter((x): x is string => !!x).slice(0, 4)
        : [];
      return { ok: true, params: options.length ? { question: q, options } : { question: q } };
    }
    case 'lasso_qa': {
      return { ok: true, params: { question: turn.text } };
    }
    default:
      return { ok: false, params: {}, error: '未知能力' };
  }
}

export async function executeCapability(
  decision: RouteDecision,
  turn: TurnSpec,
  ctx: ExecutionContext,
  signal: AbortSignal
): Promise<CapabilityResult> {
  const def = CAPABILITY_BY_ID[decision.capability];
  if (!def) return { handled: false, message: '未知能力: ' + decision.capability };

  const availability = def.availability(turn);
  if (!availability.ok) return { handled: false, message: availability.reason || '能力不可用' };

  const checked = validateParams(decision.capability, decision.params, turn);
  if (!checked.ok) return { handled: false, message: checked.error || '参数非法' };

  const result = await def.execute(checked.params, turn, ctx, signal);
  // 执行器已被调用：即使 handled:false 也不再回退/重放（见 router.execute）
  return { ...result, started: true };
}