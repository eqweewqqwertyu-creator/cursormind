/**
 * 模型分发器（阶段 1）。
 *
 * 一次 DeepSeek / Qwen 函数调用，从本轮可用能力中选恰好一个并抽参数。
 * 失败（超时/HTTP/解析/未知能力）返回 ok:false，由 router.ts 回退旧规则链；
 * 歧义/低置信/参数非法则返回 clarify 决策，不执行任何操作。
 *
 * 本文件不 import electron；可在 Node 评测脚本中直接加载。
 */
import type {
  CapabilityId,
  DispatchOutcome,
  RouteDecision,
  RouterConfig,
  TurnSpec,
} from './routerTypes';
import {
  CAPABILITY_BY_ID,
  getCatalog,
  validateParams,
  type CatalogEntry,
} from './capabilities';
import { isTeachingQuestion, isDelegatedTask } from './textIntents';
import { isMcpTaskIntent } from './intentRules';

const ROUTE_TOOL_NAME = 'route_turn';

interface Provider {
  name: 'deepseek' | 'qwen';
  url: string;
  key: string;
  model: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function resolveProviders(cfg: RouterConfig): Provider[] {
  const dsKey = process.env.DEEPSEEK_API_KEY || '';
  const qwKey = process.env.QWEN_API_KEY || '';
  const override = process.env.CURSORMIND_ROUTER_MODEL || '';
  const ds: Provider = {
    name: 'deepseek',
    url: (process.env.DEEPSEEK_API_BASE || 'https://api.deepseek.com') + '/chat/completions',
    key: dsKey,
    model: override || 'deepseek-flash',
  };
  const qw: Provider = {
    name: 'qwen',
    url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    key: qwKey,
    model: override || 'qwen-plus',
  };
  const primary = cfg.provider === 'qwen' ? qw : ds;
  const backup = cfg.provider === 'qwen' ? ds : qw;
  return [primary, backup].filter((p) => p.key && p.model);
}

function availableCatalog(turn: TurnSpec): CatalogEntry[] {
  return getCatalog(turn).filter((e) => e.available && e.def.modelVisible);
}

function factsForPrompt(turn: TurnSpec): Record<string, unknown> {
  return {
    source: turn.source,
    text: turn.text,
    attachments: {
      total: turn.attachments.total,
      ready: turn.attachments.ready,
      pending: turn.attachments.pending,
      kinds: turn.attachments.kinds,
      role: turn.attachments.role,
      execMarker: turn.attachments.execMarker,
    },
    foreground: turn.foreground,
    cursor: turn.cursor,
    screen: turn.screen,
    clipboard: turn.clipboard,
    keys: turn.keys,
    mcpServers: turn.mcpServers.map((s) => s.name),
    skills: turn.skills.map((s) => s.name),
    history: turn.history.map((h) => ({ role: h.role, text: h.text, capability: h.capability })),
  };
}

function buildSystemPrompt(): string {
  return [
    '你是灵标的「能力分发器」。你只做一件事：根据本轮事实，从可用能力中选恰好一个，并抽取参数。',
    '你不回答用户问题，不执行操作，不解释能力清单之外的东西。',
    '',
    '判断规则：',
    '1. 只选一个能力；不要合并多个动作。',
    '2. 用户想学、想找、问在哪/怎么用/是什么/下一步 → screen_guide（教用户自己做）。',
    '3. 「如何/怎么/教我 + 动作」是教学 → screen_guide；只有明确说「帮我/给我/替我/直接」做才考虑代做。',
    '4. 「打开/点开/切换界面/找到某菜单」→ screen_guide；只有明确要交付文件、运行命令或使用 MCP 才 desktop_task。',
    '5. 代做并交付文件/脚本/代码/文档/表格/报告/清单/PPT/PDF/周报/CSV → desktop_task；task 原样保留用户任务，不改写。',
    '6. 一个交付物包含多个步骤（写脚本并复制到桌面）仍是一个 desktop_task；只有两个不同能力串起来（润色这段再发微信）才 clarify。',
    '7. 复制/拷贝 → basic_edit.copy，不是 paste；粘贴 → paste，不是复制。',
    '8. 明确要输入的文字 → input_text，text 必须是用户原话中的文字；用户只说粘贴/贴、没给出具体文字时不要选 input_text。',
    '9. 粘贴类：明确要联网查再粘贴 → search_paste；只说「粘贴/贴到这」→ paste；对象是「这个/它」或没指明内容/搜索词 → clarify。',
    '10. 纯搜索（没说要粘贴）→ clarify，问是否要把结果粘贴到光标。',
    '11. 删除文件、发消息、发红包等无对应能力或高风险动作 → clarify，不要猜。',
    '12. 有就绪图片：问图片内容 → image_qa；若文本要求生成文件，但当前附件是主能力 → clarify。',
    '13. 用户点名前缀已启用的 MCP 服务器并让你做事 → desktop_task，mcp=true。',
    '14. 复合意图、指代不明、缺参数、两种解释都合理、置信度低 → clarify，只问一个最短问题。',
    '15. 不要臆造能力清单之外的能力；不要编造 input_text 的文字或 desktop_task 的任务。',
    '',
    '只通过 route_turn 工具输出，不要输出普通文本。',
  ].join('\n');
}

function buildUserPrompt(turn: TurnSpec, catalog: CatalogEntry[]): string {
  const abilities = catalog.map((e) => ({
    id: e.def.id,
    title: e.def.title,
    description: e.def.description,
    params: e.def.params,
  }));
  return [
    '【本轮事实】',
    JSON.stringify(factsForPrompt(turn), null, 2),
    '',
    '【本轮可用能力】',
    JSON.stringify(abilities, null, 2),
    '',
    '【输出要求】',
    '调用 route_turn：capability 必须是上面某个 id；params 按该能力参数；confidence 0~1；reason 不超过 120 字。',
    '若无法确定，capability=clarify，params.question 给出一个最短追问。',
  ].join('\n');
}

function routeTool(catalog: CatalogEntry[]): Record<string, unknown> {
  const ids = catalog.map((e) => e.def.id);
  return {
    type: 'function',
    function: {
      name: ROUTE_TOOL_NAME,
      description: '为灵标本轮请求选择唯一能力并抽取参数',
      parameters: {
        type: 'object',
        properties: {
          capability: { type: 'string', enum: ids },
          params: { type: 'object' },
          confidence: { type: 'number', minimum: 0, maximum: 1 },
          reason: { type: 'string', maxLength: 120 },
          alternatives: {
            type: 'array',
            items: { type: 'string', enum: ids },
            maxItems: 2,
          },
        },
        required: ['capability', 'params', 'confidence', 'reason'],
      },
    },
  };
}

function parseJsonObject(text: string): unknown | null {
  const raw = String(text || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
      return JSON.parse(raw.slice(start, end + 1));
    } catch {
      return null;
    }
  }
}

function extractRouteJson(data: unknown): unknown | null {
  const d = data as {
    choices?: Array<{ message?: { content?: string; tool_calls?: Array<{ function?: { name?: string; arguments?: string } }> } }>;
  };
  const msg = d?.choices?.[0]?.message;
  const tc = msg?.tool_calls?.[0];
  if (tc?.function?.arguments) {
    const parsed = parseJsonObject(tc.function.arguments);
    if (parsed) return parsed;
  }
  if (typeof msg?.content === 'string') return parseJsonObject(msg.content);
  return null;
}

function truncate(s: string, n: number): string {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) : t;
}

function clarify(question: string, options?: string[], reason = ''): RouteDecision {
  const q = truncate(question, 80) || '能再说具体一点吗？';
  return {
    schemaVersion: 1,
    capability: 'clarify',
    params: options && options.length ? { question: q, options: options.slice(0, 4) } : { question: q },
    confidence: 1,
    reason: truncate(reason, 120),
    source: 'clarify',
  };
}

function clarifyForUnavailable(entry: CatalogEntry): RouteDecision {
  const reason = entry.reason || '当前不可用';
  return clarify(`「${entry.def.title}」现在用不了：${reason}。换个方式吗？`, undefined, reason);
}

function clarifyForInvalid(error: string): RouteDecision {
  return clarify(`还差一点信息：${error}。能再说具体一点吗？`, undefined, error);
}

type Validation =
  | { kind: 'decision'; decision: RouteDecision }
  | { kind: 'clarify'; decision: RouteDecision }
  | { kind: 'error'; error: string };

function validateRouterOutput(
  raw: unknown,
  turn: TurnSpec,
  catalog: CatalogEntry[],
  cfg: RouterConfig,
  provider: string,
  model: string,
  latencyMs: number,
  attempt: number
): Validation {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  if (!r) return { kind: 'error', error: 'invalid_output' };

  const cap = String(r.capability || '');
  const def = CAPABILITY_BY_ID[cap];
  if (!def) return { kind: 'error', error: 'unknown_capability:' + cap };

  const entry = catalog.find((e) => e.def.id === cap);
  if (!entry) return { kind: 'clarify', decision: clarifyForUnavailable({ def, available: false }) };

  // 教学问句守卫：「怎么/如何 + 动作」哪怕模型选了执行能力，也纠正为教学指路
  const ACTION_CAPS = new Set(['polish', 'basic_edit', 'input_text', 'paste', 'search_paste', 'desktop_task']);
  if (ACTION_CAPS.has(def.id) && isTeachingQuestion(turn.text)) {
    return {
      kind: 'decision',
      decision: {
        schemaVersion: 1,
        capability: 'screen_guide',
        params: { question: turn.text },
        confidence: 1,
        reason: '教学问句，纠正为视觉指路',
        source: 'llm',
        rule: 'teach.override',
        provider,
        model,
        latencyMs,
        attempt,
      },
    };
  }

  // 纯搜索没有要求粘贴：search_paste 会误把结果贴进光标，改为追问
  if (def.id === 'search_paste' && !/(粘贴|贴|发|填)/.test(turn.text)) {
    return {
      kind: 'clarify',
      decision: clarify('要我把搜索结果粘贴到光标，还是只告诉你？', ['粘贴到光标', '只告诉我'], '纯搜索未要求粘贴'),
    };
  }

  // 粘贴能力与文本动作不符（把「复制这行字」「把你好输入到框里」误选成 paste）→ 先追问
  if (
    def.id === 'paste' &&
    /(复制|拷贝|删除|全选|撤销|重做|优化|润色|翻译|搜索|输入)/.test(turn.text) &&
    !/(粘贴|贴)/.test(turn.text)
  ) {
    return {
      kind: 'clarify',
      decision: clarify('你是想复制/输入文字，还是把剪贴板内容粘贴出来？', ['粘贴剪贴板', '复制/输入'], '粘贴意图不明确'),
    };
  }

  // 模型把「帮我写脚本并复制到桌面」拆成多能力而想追问：同一交付物的多步骤应算一个 desktop_task
  if (def.id === 'clarify' && isDelegatedTask(turn.text)) {
    const avail = CAPABILITY_BY_ID.desktop_task.availability(turn);
    if (avail.ok) {
      return {
        kind: 'decision',
        decision: {
          schemaVersion: 1,
          capability: 'desktop_task',
          params: { task: turn.text, mcp: isMcpTaskIntent(turn.text, turn.mcpServers) },
          confidence: 1,
          reason: '同一交付物的多步骤任务，合并为后台执行',
          source: 'llm',
          rule: 'delegated_task.override',
          provider,
          model,
          latencyMs,
          attempt,
        },
      };
    }
  }

  const checked = validateParams(def.id, r.params, turn);
  if (!checked.ok) return { kind: 'clarify', decision: clarifyForInvalid(checked.error || '参数不完整') };

  const confidenceNum = Number(r.confidence);
  const confidence = Number.isFinite(confidenceNum) ? Math.min(1, Math.max(0, confidenceNum)) : 0;
  const reason = truncate(String(r.reason || ''), 120);

  if (confidence < cfg.confidence) {
    const alts = Array.isArray(r.alternatives)
      ? r.alternatives
          .map((x) => String(x))
          .filter((x): x is CapabilityId => !!CAPABILITY_BY_ID[x])
          .slice(0, 2)
      : [];
    const options = alts.map((id) => CAPABILITY_BY_ID[id].title);
    return {
      kind: 'clarify',
      decision: clarify(
        '我没太分清，你是想让我教你怎么操作，还是直接帮你做？',
        options.length >= 2 ? options : undefined,
        reason || 'low_confidence'
      ),
    };
  }

  const alternatives = Array.isArray(r.alternatives)
    ? r.alternatives.map((x) => String(x)).filter((x): x is CapabilityId => !!CAPABILITY_BY_ID[x]).slice(0, 2)
    : undefined;

  const decision: RouteDecision = {
    schemaVersion: 1,
    capability: def.id,
    params: checked.params,
    confidence,
    reason: reason || def.title,
    source: def.id === 'clarify' ? 'clarify' : 'llm',
    provider,
    model,
    latencyMs,
    attempt,
    alternatives,
  };
  return { kind: 'decision', decision };
}

export async function dispatchTurn(
  turn: TurnSpec,
  cfg: RouterConfig,
  signal: AbortSignal
): Promise<DispatchOutcome> {
  const catalog = availableCatalog(turn);
  if (catalog.length === 0) {
    return {
      ok: true,
      decision: clarify('当前没有可用的能力，请检查 API Key 或稍后再试。', undefined, 'no_capability'),
    };
  }

  const providers = resolveProviders(cfg);
  if (providers.length === 0) return { ok: false, error: 'no_provider' };

  const startedAll = Date.now();
  let lastError = '';

  for (const p of providers) {
    for (let attempt = 0; attempt <= cfg.maxRetries; attempt++) {
      if (signal.aborted) return { ok: false, error: 'turn_cancelled', cancelled: true };
      const remaining = cfg.budgetMs - (Date.now() - startedAll);
      if (remaining < 250) return { ok: false, error: lastError || 'budget_exhausted' };

      // 单次超时不能超过剩余总预算，否则主/备 provider 各跑满会远超 budgetMs
      const thisTimeout = Math.min(cfg.timeoutMs, remaining);
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort('timeout'), thisTimeout);
      const onTurnAbort = (): void => ac.abort('turn_cancelled');
      signal.addEventListener('abort', onTurnAbort, { once: true });

      try {
        const resp = await fetch(p.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${p.key}`,
          },
          body: JSON.stringify({
            model: p.model,
            messages: [
              { role: 'system', content: buildSystemPrompt() },
              { role: 'user', content: buildUserPrompt(turn, catalog) },
            ],
            tools: [routeTool(catalog)],
            tool_choice: { type: 'function', function: { name: ROUTE_TOOL_NAME } },
            temperature: 0,
            max_tokens: 300,
            stream: false,
          }),
          signal: ac.signal,
        });

        if (resp.status === 429 || resp.status >= 500) {
          lastError = 'http_' + resp.status;
          if (attempt < cfg.maxRetries) {
            await sleep(200);
            continue;
          }
          break;
        }
        if (!resp.ok) {
          lastError = 'http_' + resp.status;
          break;
        }

        const raw = extractRouteJson(await resp.json());
        const v = validateRouterOutput(
          raw,
          turn,
          catalog,
          cfg,
          p.name,
          p.model,
          Date.now() - startedAll,
          attempt
        );
        if (v.kind === 'error') {
          lastError = v.error;
          break;
        }
        return { ok: true, decision: v.decision };
      } catch {
        if (signal.aborted) return { ok: false, error: 'turn_cancelled', cancelled: true };
        if (ac.signal.aborted) {
          lastError = 'timeout';
          break; // 超时不重试，直接换下一个 provider 或回退
        }
        lastError = 'network';
        if (attempt < cfg.maxRetries) {
          await sleep(200);
          continue;
        }
        break;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', onTurnAbort);
      }
    }
  }

  return { ok: false, error: lastError || 'router_unavailable' };
}