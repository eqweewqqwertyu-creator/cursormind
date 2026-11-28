#!/usr/bin/env node
/**
 * 路由评测（无测试框架版）。
 *
 *   node scripts/router-eval.mjs --offline   # 只测快路径/参数校验，不调模型
 *   node scripts/router-eval.mjs --llm       # 调真实分发器（需 .env 里的 key）
 *
 * 依赖编译产物 dist/main/*.js：先 `npm run build`。
 */
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

function loadEnv() {
  const file = path.join(root, '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf-8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || process.env[m[1]]) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    process.env[m[1]] = v;
  }
}
loadEnv();

const offline = process.argv.includes('--offline');
const llm = process.argv.includes('--llm');
if (!offline && !llm) {
  console.error('用法：node scripts/router-eval.mjs --offline | --llm');
  process.exit(2);
}

const dist = path.join(root, 'dist', 'main');
const { fastRoute } = require(path.join(dist, 'fastRoute.js'));
const { dispatchTurn } = require(path.join(dist, 'dispatcher.js'));
const { EXEC_MARK_RE } = require(path.join(dist, 'textIntents.js'));

const cfg = {
  mode: 'on',
  provider: process.env.ROUTER_EVAL_PROVIDER === 'qwen' ? 'qwen' : 'deepseek',
  model: process.env.CURSORMIND_ROUTER_MODEL || (process.env.ROUTER_EVAL_PROVIDER === 'qwen' ? 'qwen-plus' : 'deepseek-flash'),
  timeoutMs: Number(process.env.ROUTER_EVAL_TIMEOUT || 3200),
  budgetMs: Number(process.env.ROUTER_EVAL_BUDGET || 4500),
  confidence: 0.72,
  maxRetries: 1,
  guideFast: true,
  attachPriority: true,
  log: false,
  maxTools: 8,
  strict: true,
};

function makeTurn(c) {
  const ctx = c.ctx || {};
  const ready = Number(ctx.attachments?.ready ?? 0);
  const total = Number(ctx.attachments?.total ?? ready);
  const legacyAttach = !!ctx.legacyAttach;
  return {
    id: c.id,
    seq: 1,
    source: c.source || 'voice',
    text: c.text,
    askedAt: 0,
    attachments: {
      total,
      ready,
      pending: Math.max(0, total - ready),
      kinds: ready > 0 ? ['lasso'] : [],
      role: 'primary',
      execMarker: EXEC_MARK_RE.test(c.text),
    },
    foreground: ctx.foreground || null,
    cursor: null,
    screen: { shotAvailable: false, inflight: false },
    clipboard: { hasText: ctx.clipboard?.hasText ?? true },
    keys: { deepseek: true, qwen: true },
    mcpServers: ctx.mcpServers || [],
    skills: [],
    history: [],
    workspace: 'C:\\tmp',
    flags: {
      legacyAttach,
      legacyLasso: legacyAttach && !!ctx.lassoAvailable,
      attachPriority: true,
      routerMode: 'on',
      guideFast: true,
    },
  };
}

function makeCtx(c) {
  return {
    lassoAvailable: () => !!c.ctx?.lassoAvailable,
    clipboardHasText: () => c.ctx?.clipboard?.hasText ?? true,
  };
}

function sortJson(v) {
  if (Array.isArray(v)) return v.map(sortJson);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = sortJson(v[k]);
    return out;
  }
  return v;
}

function sameParams(actual, expected) {
  return JSON.stringify(sortJson(actual || {})) === JSON.stringify(sortJson(expected || {}));
}

const cases = fs
  .readFileSync(path.join(root, 'scripts', 'router-golden.jsonl'), 'utf-8')
  .split(/\r?\n/)
  .filter((l) => l.trim())
  .map((l) => JSON.parse(l));

let failures = 0;

if (offline) {
  let fastCases = 0;
  let fastCorrect = 0;
  let paramMismatch = 0;
  let falseFast = 0;
  let missedFast = 0;

  for (const c of cases) {
    const turn = makeTurn(c);
    const d = fastRoute(turn, makeCtx(c), cfg);
    const actual = d ? d.capability : 'none';
    const expectedFast = c.expect.fast === true;
    if (expectedFast) fastCases++;
    if (!expectedFast && d) {
      falseFast++;
      console.log(`FAIL[false-fast] ${c.id} "${c.text}" -> ${actual}`);
      continue;
    }
    if (expectedFast && !d) {
      missedFast++;
      console.log(`FAIL[missed-fast] ${c.id} "${c.text}"`);
      continue;
    }
    if (!expectedFast) continue;
    if (actual !== c.expect.capability) {
      console.log(`FAIL[cap] ${c.id} "${c.text}" expect=${c.expect.capability} actual=${actual}`);
      continue;
    }
    if (c.expect.capability !== 'clarify' && c.expect.params !== undefined) {
      if (!sameParams(d.params, c.expect.params)) {
        paramMismatch++;
        console.log(
          `FAIL[params] ${c.id} "${c.text}" expect=${JSON.stringify(c.expect.params)} actual=${JSON.stringify(d.params)}`
        );
        continue;
      }
    }
    fastCorrect++;
  }

  failures = falseFast + missedFast + paramMismatch;
  const rate = fastCases ? ((fastCorrect / fastCases) * 100).toFixed(1) : '0.0';
  console.log(
    `\n[offline] cases=${cases.length} fastCases=${fastCases} correct=${fastCorrect} (${rate}%) ` +
      `falseFast=${falseFast} missedFast=${missedFast} paramMismatch=${paramMismatch}`
  );
  process.exit(failures ? 1 : 0);
}

if (llm) {
  const ac = new AbortController();
  let checked = 0;
  let correct = 0;
  let paramCorrect = 0;
  let skippedFast = 0;
  const latencies = [];

  for (const c of cases) {
    if (c.expect.capability === 'lasso_qa') continue; // 回滚能力不对模型暴露
    const turn = makeTurn(c);
    // 生产链路里快路径命中就不会调模型；评测也只评「真正交给模型」的样本
    if (fastRoute(turn, makeCtx(c), cfg)) {
      skippedFast++;
      continue;
    }
    const t0 = Date.now();
    let outcome;
    try {
      outcome = await dispatchTurn(turn, cfg, ac.signal);
    } catch (e) {
      console.log(`FAIL[throw] ${c.id} ${String(e)}`);
      checked++;
      continue;
    }
    const ms = Date.now() - t0;
    latencies.push(ms);
    checked++;
    if (!outcome.ok) {
      console.log(`FAIL[router] ${c.id} "${c.text}" ${outcome.error}`);
      continue;
    }
    const d = outcome.decision;
    const accept = Array.isArray(c.expect.accept) ? c.expect.accept : [c.expect.capability];
    if (!accept.includes(d.capability)) {
      console.log(
        `FAIL[cap] ${c.id} "${c.text}" expect=${accept.join('|')} actual=${d.capability} conf=${d.confidence}`
      );
      continue;
    }
    correct++;
    if (d.capability === c.expect.capability && c.expect.capability !== 'clarify' && c.expect.params !== undefined) {
      if (sameParams(d.params, c.expect.params)) {
        paramCorrect++;
      } else {
        console.log(`FAIL[params] ${c.id} expect=${JSON.stringify(c.expect.params)} actual=${JSON.stringify(d.params)}`);
      }
    }
  }

  latencies.sort((a, b) => a - b);
  const p50 = latencies[Math.floor(latencies.length * 0.5)] || 0;
  const p95 = latencies[Math.floor(latencies.length * 0.95)] || 0;
  const acc = checked ? ((correct / checked) * 100).toFixed(1) : '0.0';
  console.log(
    `\n[llm] checked=${checked} skippedFast=${skippedFast} capability=${correct}/${checked} (${acc}%) ` +
      `params=${paramCorrect} p50=${p50}ms p95=${p95}ms provider=${cfg.provider} timeout=${cfg.timeoutMs}ms`
  );
  process.exit(correct / checked >= 0.9 ? 0 : 1);
}