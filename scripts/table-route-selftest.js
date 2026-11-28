/**
 * Pure routing self test for table_edit (no Electron).
 *   node scripts/table-route-selftest.js
 */
const { fastRoute } = require('../dist/main/fastRoute');
const { legacyDecide } = require('../dist/main/legacyRoute');

const ctx = { lassoAvailable: () => false };
const cfg = { guideFast: true, attachPriority: true };

function turn(text, extra = {}) {
  return {
    id: 't', seq: 1, source: 'typing', text, askedAt: Date.now(),
    attachments: { total: 1, ready: 1, pending: 0, kinds: ['lasso'], role: 'primary', execMarker: false },
    foreground: { title: '表格编辑测试.csv - WPS Office', className: '', isDesktop: false, minimized: false, cloaked: 0 },
    cursor: null,
    screen: { shotAvailable: false, inflight: false },
    clipboard: { hasText: false },
    keys: { deepseek: true, qwen: true },
    mcpServers: [], skills: [], history: [], workspace: '',
    flags: { legacyAttach: false, legacyLasso: false, attachPriority: true, routerMode: 'off', guideFast: true },
    ...extra,
  };
}

const cases = [
  ['表格修改', '把这一列单价乘以1.1'],
  ['表格格式', '把这一行表头标红加粗'],
  ['表格提问', '这个表格是什么'],
  ['教学问句', '教我如何把这一列改成白色'],
];

for (const [label, text] of cases) {
  const t = turn(text);
  const fast = fastRoute(t, ctx, cfg);
  const legacy = legacyDecide(t, ctx);
  console.log(label + ' | fast=' + (fast ? fast.capability + '/' + fast.rule : '-') + ' | legacy=' + legacy.branch);
}