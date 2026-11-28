/**
 * Verify the app's default MCP config + generated dsh patch.
 *   electron scripts/mcp-default-selftest.js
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

if (process.env.APPDATA) app.setPath('userData', path.join(process.env.APPDATA, 'cursormind'));
loadEnv();

app.whenReady().then(() => {
  const mcp = require('../dist/main/mcpConfig');
  mcp.loadMcp();
  console.log('MCP ' + JSON.stringify(mcp.getMcp()));
  const dsh = require('../dist/main/dshRunner');
  const patch = dsh.buildMcpPatch();
  console.log('PATCH ' + patch);
  if (patch && fs.existsSync(patch)) {
    console.log('--- patch content ---');
    console.log(fs.readFileSync(patch, 'utf-8'));
  }
  setTimeout(() => app.quit(), 500);
});