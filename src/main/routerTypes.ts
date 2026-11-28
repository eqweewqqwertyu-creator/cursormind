/**
 * 意图分发层共享类型（阶段 1）。
 *
 * 设计约束：
 *  - 本文件不依赖 electron / 其他业务模块，便于 Node 评测脚本直接加载；
 *  - 能力执行器由 index.ts 通过 ExecutionContext 注入，避免 capabilities → index 的循环依赖；
 *  - 单轮单能力；歧义走 clarify。
 */

export type TurnSource = 'voice' | 'typing';

export type BasicOp = 'copy' | 'delete' | 'select_all' | 'undo' | 'redo';

export interface PasteClass {
  kind: 'input' | 'search' | 'clipboard';
  text?: string;
  query?: string;
}

export type CapabilityId =
  | 'image_qa'
  | 'table_edit'
  | 'polish'
  | 'basic_edit'
  | 'input_text'
  | 'paste'
  | 'search_paste'
  | 'desktop_task'
  | 'screen_guide'
  | 'clarify'
  | 'lasso_qa';

/** 旧规则链的分支标签（影子对照 / 日志用） */
export type LegacyBranch =
  | 'image_qa'
  | 'table_edit'
  | 'lasso'
  | 'polish'
  | 'basic_edit'
  | 'input_text'
  | 'paste_llm'
  | 'desktop_task'
  | 'screen_guide';

export type RouterMode = 'off' | 'shadow' | 'on';

export interface TurnHistoryEntry {
  role: 'user' | 'assistant';
  text: string;
  capability?: CapabilityId;
  at: number;
}

export interface TurnSpec {
  id: string;
  seq: number;
  source: TurnSource;
  text: string;
  askedAt: number;

  attachments: {
    total: number;
    ready: number;
    pending: number;
    kinds: Array<'lasso' | 'file'>;
    role: 'primary' | 'context';
    execMarker: boolean;
  };

  foreground: {
    title: string;
    className: string;
    isDesktop: boolean;
    minimized: boolean;
    cloaked: number;
  } | null;

  cursor: { x: number; y: number } | null;

  screen: {
    shotAvailable: boolean;
    width?: number;
    height?: number;
    ageMs?: number;
    inflight: boolean;
  };

  clipboard: { hasText: boolean };
  keys: { deepseek: boolean; qwen: boolean };
  mcpServers: Array<{ name: string; serverName: string }>;
  skills: Array<{ name: string; description: string; keywords: string[] }>;
  history: TurnHistoryEntry[];
  workspace: string;

  flags: {
    legacyAttach: boolean;
    legacyLasso: boolean;
    attachPriority: boolean;
    routerMode: RouterMode;
    guideFast: boolean;
  };
}

export interface RouteDecision {
  schemaVersion: 1;
  capability: CapabilityId;
  params: Record<string, unknown>;
  /** 快路径固定 1；模型输出原值；fallback 固定 1 */
  confidence: number;
  reason: string;
  source: 'fast' | 'llm' | 'fallback' | 'clarify';
  rule?: string;
  provider?: string;
  model?: string;
  latencyMs?: number;
  attempt?: number;
  alternatives?: CapabilityId[];
  legacyBranch?: LegacyBranch;
  flags?: string[];
}

export type JsonSchemaObject = Record<string, unknown>;

export interface CapabilityResult {
  handled: boolean;
  /** 执行器已经真正被调用（即使返回 handled:false）；此类失败不允许回退重放，防双重副作用 */
  started?: boolean;
  message?: string;
}

export interface ExecutionContext {
  imageQa(question: string, source: TurnSource): Promise<boolean>;
  /** 圈选表格 + 指令 → 读取选中区域、生成修改计划、预览确认后写回 Excel/WPS。 */
  tableEdit(instruction: string, turn: TurnSpec, signal: AbortSignal): Promise<boolean>;
  polish(): Promise<void>;
  basicOp(op: BasicOp): Promise<void> | void;
  inputText(text: string): Promise<void>;
  paste(): Promise<void>;
  searchPaste(query: string): Promise<void>;
  desktopTask(task: string, opts: { turnId: string; mcp?: boolean }): void;
  screenGuide(question: string, opts: { turnId: string }): Promise<void>;
  clarify(text: string): void;
  /** legacy 粘贴链路用：qwen-plus 三分类（失败返回 null） */
  classifyPaste(text: string, signal?: AbortSignal): Promise<PasteClass | null>;
  lassoQa(question: string): boolean;
  lassoAvailable(): boolean;
  clipboardHasText(): boolean;
  workspacePath(): string;
}

export interface CapabilityDef {
  id: CapabilityId;
  title: string;
  /** 面向模型的描述：做什么 / 何时用 / 不用于什么 */
  description: string;
  params: JsonSchemaObject;
  availability(turn: TurnSpec): { ok: boolean; reason?: string };
  execute(
    args: Record<string, unknown>,
    turn: TurnSpec,
    ctx: ExecutionContext,
    signal: AbortSignal
  ): Promise<CapabilityResult>;
  sideEffect: 'none' | 'clipboard' | 'input' | 'file' | 'network' | 'danger';
  confirm: 'none' | 'implicit' | 'explicit';
  fastPath: boolean;
  modelVisible: boolean;
  legacyBranch?: LegacyBranch;
}

export interface RouterConfig {
  mode: RouterMode;
  provider: 'deepseek' | 'qwen';
  model: string;
  timeoutMs: number;
  budgetMs: number;
  confidence: number;
  maxRetries: number;
  guideFast: boolean;
  attachPriority: boolean;
  log: boolean;
  maxTools: number;
  strict: boolean;
}

export interface TurnHandle {
  readonly id: string;
  readonly seq: number;
  readonly signal: AbortSignal;
  readonly cancelled: boolean;
  cancel(reason: string): void;
}

export type DispatchOutcome =
  | { ok: true; decision: RouteDecision }
  | { ok: false; error: string; cancelled?: boolean };