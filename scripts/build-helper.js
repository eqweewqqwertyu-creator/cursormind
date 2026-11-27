// 编译 Windows 本地轻量 helper（C# net48，无外部依赖/无模型）。
// 找不到 csc 或编译失败时只告警，不阻断 tsc/应用启动（helper 自动禁用）。
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'helper', 'CursorMindHelper', 'Program.cs');
const MANIFEST = path.join(ROOT, 'helper', 'CursorMindHelper', 'helper.manifest');
const OUT_DIR = path.join(ROOT, 'dist', 'helper');
const OUT = path.join(OUT_DIR, 'CursorMindHelper.exe');
// 先编译到临时文件再替换：旧实例可能正占用 helper.exe（CS0016），
// 直接覆盖会整次编译失败；临时文件方案在「占用了」时保留旧版本，不影响启动。
const OUT_TEMP = path.join(OUT_DIR, 'CursorMindHelper.new.exe');

function findCsc() {
  const candidates = [
    path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function wpfRef(name) {
  const base = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'WPF');
  return path.join(base, name);
}

function main() {
  const csc = findCsc();
  if (!csc || !fs.existsSync(SRC)) {
    console.warn('[build-helper] 跳过：未找到 csc 或 helper 源码（本地 helper 将禁用）');
    return;
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const args = [
    '/nologo',
    '/target:exe',
    '/platform:x64',
    '/optimize+',
    `/win32manifest:${MANIFEST}`,
    '/reference:System.dll',
    '/reference:System.Core.dll',
    `/reference:${wpfRef('UIAutomationClient.dll')}`,
    `/reference:${wpfRef('UIAutomationTypes.dll')}`,
    `/reference:${wpfRef('WindowsBase.dll')}`,
    `/out:${OUT_TEMP}`,
    SRC,
  ];
  const r = spawnSync(csc, args, { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0 || !fs.existsSync(OUT_TEMP)) {
    console.warn('[build-helper] 编译失败，helper 将禁用（不影响 tsc）：');
    console.warn((r.stdout || '') + (r.stderr || ''));
    try { if (fs.existsSync(OUT_TEMP)) fs.unlinkSync(OUT_TEMP); } catch { /* 忽略 */ }
    return;
  }
  try {
    fs.renameSync(OUT_TEMP, OUT);
    console.log('[build-helper] OK ' + OUT);
  } catch {
    // 旧实例仍占用 CursorMindHelper.exe：保留旧版本，下次重启后再替换
    try { fs.unlinkSync(OUT_TEMP); } catch { /* 忽略 */ }
    if (fs.existsSync(OUT)) {
      console.log('[build-helper] helper 正在使用中，保留旧版本（不影响启动）');
    } else {
      console.warn('[build-helper] 无法写入 ' + OUT);
    }
  }

  // ---- 第二个 helper：`~` 低级键盘钩子（Win32 消息泵，见 helper/CursorMindHook/Hook.cs）----
  const HOOK_SRC = path.join(ROOT, 'helper', 'CursorMindHook', 'Hook.cs');
  const HOOK_OUT = path.join(OUT_DIR, 'CursorMindHook.exe');
  const HOOK_TEMP = path.join(OUT_DIR, 'CursorMindHook.new.exe');
  if (fs.existsSync(HOOK_SRC)) {
    const hargs = [
      '/nologo',
      '/target:exe',
      '/platform:x64',
      '/optimize+',
      `/out:${HOOK_TEMP}`,
      HOOK_SRC,
    ];
    const hr = spawnSync(csc, hargs, { encoding: 'utf8', windowsHide: true });
    if (hr.status !== 0 || !fs.existsSync(HOOK_TEMP)) {
      console.warn('[build-helper] Hook 编译失败，~ 钩子将退回 globalShortcut：');
      console.warn((hr.stdout || '') + (hr.stderr || ''));
      try { if (fs.existsSync(HOOK_TEMP)) fs.unlinkSync(HOOK_TEMP); } catch { /* 忽略 */ }
    } else {
      try {
        fs.renameSync(HOOK_TEMP, HOOK_OUT);
        console.log('[build-helper] OK ' + HOOK_OUT);
      } catch {
        try { fs.unlinkSync(HOOK_TEMP); } catch { /* 忽略 */ }
        console.log('[build-helper] Hook 正在使用中，保留旧版本');
      }
    }
  }
}

main();
