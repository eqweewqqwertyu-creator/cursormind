/**
 * Pure routing self test for explicit MCP intents (no Electron).
 *   node scripts/mcp-route-selftest.js
 */
const { fastRoute } = require('../dist/main/fastRoute');
const { legacyDecide } = require('../dist/main/legacyRoute');

const servers = [
  { name: 'Blender', serverName: 'blender' },
  { name: 'Edge 浏览器', serverName: 'browser' },
];
const ctx = { lassoAvailable: () => false };
const cfg = { guideFast: true, attachPriority: true };

function turn(text) {
  return {
    id: 't', seq: 1, source: 'typing', text, askedAt: 0,
    attachments: { total: 0, ready: 0, pending: 0, kinds: [], role: 'primary', execMarker: false },
    foreground: null,
    cursor: null,
    screen: { shotAvailable: false, inflight: false },
    clipboard: { hasText: false },
    keys: { deepseek: true, qwen: true },
    mcpServers: servers,
    skills: [],
    history: [],
    workspace: '',
    flags: { legacyAttach: false, legacyLasso: false, attachPriority: true, routerMode: 'on', guideFast: true },
  };
}

function turnLasso(text) {
  const t = turn(text);
  t.attachments = { total: 1, ready: 1, pending: 0, kinds: ['lasso'], role: 'primary', execMarker: false };
  return t;
}

const cases = [
  ['火山-浏览器', '把火山引擎相关信息在浏览器上打开。'],
  ['天气-浏览器', '用浏览器搜索今天的天气。'],
  ['教学-微信', '我该如何打开微信的设置？'],
  ['Blender', '用 blender 建一个立方体。'],
  ['搜索粘贴-无浏览器', '搜索今天天气并粘贴到光标。'],
  ['浏览器-搜索粘贴', '用浏览器搜索今天天气并粘贴到光标。'],
  ['圈选+浏览器', '用浏览器打开这个。', true],
  ['圈选+火山', '把火山引擎相关信息在浏览器上打开。', true],
  ['圈选+提问', '这个图片是什么？', true],
];

for (const [label, text, lasso] of cases) {
  const t = lasso ? turnLasso(text) : turn(text);
  const fast = fastRoute(t, ctx, cfg);
  const legacy = legacyDecide(t, ctx);
  console.log(
    label + ' | fast=' + (fast ? fast.capability + '/' + fast.rule : '-') +
    ' | legacy=' + legacy.branch
  );
}