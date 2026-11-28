/**
 * Table-edit self test (Electron main process).
 * Requires an open Excel/WPS workbook with the target range selected.
 *   electron scripts/table-edit-selftest.js
 * Env: CURSORMIND_TABLE_TEST_TEXT (default: 把单价这一列乘以1.1)
 */
const { app } = require('electron');
const fs = require('fs');
const path = require('path');

function loadEnv() {
  const p = path.join(__dirname, '..', '.env');
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, 'utf-8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) {
      let v = m[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      process.env[m[1]] = v;
    }
  }
}

app.whenReady().then(async () => {
  loadEnv();
  const textops = require('../dist/main/textops');
  textops.setAutoReplace(true);
  const tableEdit = require('../dist/main/tableEdit');
  const { executeCapability } = require('../dist/main/capabilities');

  if (process.env.CURSORMIND_TABLE_TEST_UNDO === '1') {
    console.log('HAS_UNDO ' + tableEdit.hasUndo());
    await tableEdit.undoLast();
    console.log('UNDO_DONE');
    setTimeout(() => app.quit(), 800);
    return;
  }

  const instruction = process.env.CURSORMIND_TABLE_TEST_TEXT || '把单价这一列乘以1.1';
  const turn = {
    id: 'table-selftest', seq: 1, source: 'typing', text: instruction, askedAt: Date.now(),
    attachments: { total: 1, ready: 1, pending: 0, kinds: ['lasso'], role: 'primary', execMarker: false },
    foreground: { title: '表格编辑测试.csv - WPS Office', className: '', isDesktop: false, minimized: false, cloaked: 0 },
    cursor: null,
    screen: { shotAvailable: false, inflight: false },
    clipboard: { hasText: false },
    keys: { deepseek: true, qwen: true },
    mcpServers: [], skills: [], history: [], workspace: '',
    flags: { legacyAttach: false, legacyLasso: false, attachPriority: true, routerMode: 'off', guideFast: true },
  };
  const ctx = { tableEdit: (i, t, s) => tableEdit.run(i, t, s) };
  const decision = {
    schemaVersion: 1, capability: 'table_edit',
    params: { instruction }, confidence: 1, reason: 'selftest', source: 'llm',
  };
  const ac = new AbortController();
  try {
    const res = await executeCapability(decision, turn, ctx, ac.signal);
    console.log('SELFTEST_RESULT ' + JSON.stringify(res));
  } catch (e) {
    console.log('SELFTEST_ERROR ' + String((e && e.stack) || e));
  }
  setTimeout(() => app.quit(), 800);
});