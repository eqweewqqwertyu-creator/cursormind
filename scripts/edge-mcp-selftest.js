/**
 * Edge MCP self test: spawn scripts/edge-mcp.ps1 (resident Edge via CDP 9222),
 * initialize, list tools, navigate example.com, read the title.
 *   node scripts/edge-mcp-selftest.js
 */
const { spawn } = require('child_process');
const path = require('path');

const CMD = 'powershell.exe';
const ARGS = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'edge-mcp.ps1')];
const URL = 'https://example.com/?edge-mcp=1';

const child = spawn(CMD, ARGS, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
let buf = '';
let nextId = 1;
const pending = new Map();
let stderrText = '';

function send(method, params, isNotification) {
  const msg = { jsonrpc: '2.0', method };
  if (params !== undefined) msg.params = params;
  if (!isNotification) msg.id = nextId++;
  child.stdin.write(JSON.stringify(msg) + '\n');
  if (isNotification) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    pending.set(msg.id, { resolve, reject });
    setTimeout(() => {
      if (pending.delete(msg.id)) reject(new Error('timeout: ' + method));
    }, 120000);
  });
}

child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line.startsWith('{')) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  }
});
child.stderr.setEncoding('utf8');
child.stderr.on('data', (d) => { stderrText += d; });
child.on('error', (e) => { console.error('SPAWN_ERR ' + e.message); process.exit(3); });

(async () => {
  try {
    const init = await send('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'cursormind-edge-probe', version: '1.0.0' },
    });
    console.log('SERVER ' + JSON.stringify(init.serverInfo || {}));
    await send('notifications/initialized', undefined, true);

    const list = await send('tools/list', {});
    const tools = (list && list.tools) || [];
    console.log('TOOLS ' + tools.length);

    const nav = await send('tools/call', { name: 'browser_navigate', arguments: { url: URL } });
    console.log('NAVIGATE ' + JSON.stringify(nav).slice(0, 500));

    const title = await send('tools/call', {
      name: 'browser_evaluate',
      arguments: { function: '() => ({ href: location.href, title: document.title })' },
    });
    console.log('TITLE ' + JSON.stringify(title).slice(0, 500));
    console.log('OK');
    child.kill();
    process.exit(0);
  } catch (e) {
    console.error('FAIL ' + e.message);
    if (stderrText) console.error('STDERR:\n' + stderrText.slice(-2000));
    child.kill();
    process.exit(1);
  }
})();