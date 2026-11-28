/**
 * 意图分发器配置。
 *
 * 注意：必须每次调用时读取 process.env——.env 由 index.ts 的 loadEnv() 在模块加载后注入，
 * 模块顶层常量会永远看不到 .env 的值（项目里已有 DSH_PACKAGE 这类历史坑）。
 */
import type { RouterConfig, RouterMode } from './routerTypes';

function num(v: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function bool(v: string | undefined, fallback: boolean): boolean {
  if (v === '1') return true;
  if (v === '0') return false;
  return fallback;
}

export function getRouterMode(): RouterMode {
  if (process.env.CURSORMIND_LLM_ROUTER !== '1') return 'off';
  return process.env.CURSORMIND_ROUTER_SHADOW === '1' ? 'shadow' : 'on';
}

export function getRouterConfig(): RouterConfig {
  const mode = getRouterMode();
  const provider = process.env.CURSORMIND_ROUTER_PROVIDER === 'qwen' ? 'qwen' : 'deepseek';
  const model = process.env.CURSORMIND_ROUTER_MODEL || (provider === 'qwen' ? 'qwen-plus' : 'deepseek-flash');
  return {
    mode,
    provider,
    model,
    timeoutMs: num(process.env.CURSORMIND_ROUTER_TIMEOUT_MS, 3200, 400, 8000),
    budgetMs: num(process.env.CURSORMIND_ROUTER_BUDGET_MS, 4500, 500, 15000),
    confidence: num(process.env.CURSORMIND_ROUTER_CONF, 0.72, 0.1, 0.99),
    maxRetries: Math.round(num(process.env.CURSORMIND_ROUTER_RETRY, 1, 0, 3)),
    guideFast: bool(process.env.CURSORMIND_ROUTER_GUIDE_FAST, true),
    attachPriority: bool(process.env.CURSORMIND_ROUTER_ATTACH_PRIORITY, true),
    log: bool(process.env.CURSORMIND_ROUTER_LOG, true),
    maxTools: Math.round(num(process.env.CURSORMIND_ROUTER_MAX_TOOLS, 8, 1, 16)),
    strict: bool(process.env.CURSORMIND_ROUTER_STRICT, true),
  };
}

export function routerModeLabel(): string {
  const m = getRouterMode();
  return m === 'on' ? '模型分发' : m === 'shadow' ? '影子' : '关';
}

/** 运行期覆盖（阶段 1 只读 env；预留给设置面板/自检） */
let runtimeMode: RouterMode | null = null;
export function setRuntimeRouterMode(mode: RouterMode | null): void {
  runtimeMode = mode;
}
export function effectiveRouterMode(): RouterMode {
  return runtimeMode ?? getRouterMode();
}