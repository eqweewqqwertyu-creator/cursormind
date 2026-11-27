/**
 * `~` 键低级键盘钩子旁车（独立 Node 进程）。
 *
 * 为什么不在 Electron 主进程里装钩子：实测 koffi 注册的 WH_KEYBOARD_LL 回调在
 * Electron 主进程里一次都不会触发（钩子装得上、按键被吞掉，但 JS 回调不来）；
 * 同样的代码在纯 Node 进程里完全正常。所以把钩子放到独立 node 子进程里跑。
 *
 * 协议（stdout 逐行）：
 *   ready           钩子安装成功
 *   fail            安装失败（父进程可退回 globalShortcut）
 *   down / up       `~` 按下 / 松开（钩子已吞掉该键，不会输入到其它应用）
 *
 * 用法：node tilde-hook.js <projectRoot> [--accept-injected]
 * 注入事件默认忽略；--accept-injected 或项目根 .temp/accept-injected 存在时放行（自动化测试用）。
 */
const path = require('path');
const fs = require('fs');

const root = process.argv[2] || process.cwd();
const acceptArg = process.argv.includes('--accept-injected');
const injectedFlagFile = path.join(root, '.temp', 'accept-injected');

function out(line) {
  try { process.stdout.write(line + '\n'); } catch { /* 忽略 */ }
}
function acceptInjected() {
  if (acceptArg) return true;
  try { return fs.existsSync(injectedFlagFile); } catch { return false; }
}

let koffi;
try {
  koffi = require(path.join(root, 'node_modules', 'koffi'));
} catch (e) {
  out('fail');
  process.exit(2);
}

const user32 = koffi.load('user32.dll');
const KBDLL = koffi.struct('KBDLLHOOKSTRUCTTag', {
  vkCode: 'uint32_t',
  scanCode: 'uint32_t',
  flags: 'uint32_t',
  time: 'uint32_t',
  dwExtraInfo: 'uintptr_t',
});
const HookProcProto = koffi.proto('intptr_t KeyboardHookProc(int32_t nCode, uintptr_t wParam, void* lParam)');
const HookProcPtr = koffi.pointer(HookProcProto);
const SetWindowsHookExW = user32.func('void* SetWindowsHookExW(int32_t idHook, KeyboardHookProc* lpfn, void* hmod, uint32_t dwThreadId)');
const CallNextHookEx = user32.func('intptr_t CallNextHookEx(void* hhk, int32_t nCode, uintptr_t wParam, void* lParam)');
const UnhookWindowsHookEx = user32.func('int32_t UnhookWindowsHookEx(void* hhk)');

const WH_KEYBOARD_LL = 13;
const WM_KEYDOWN = 0x0100;
const WM_KEYUP = 0x0101;
const WM_SYSKEYDOWN = 0x0104;
const WM_SYSKEYUP = 0x0105;
const VK_OEM_3 = 0xc0;
const LLKHF_INJECTED = 0x10;

let hook = null;
let hookCb = null;
let isDown = false;

function hookProc(nCode, wParam, lParam) {
  try {
    if (nCode >= 0) {
      const msg = Number(wParam);
      const info = koffi.decode(lParam, KBDLL);
      if (info.vkCode === VK_OEM_3 && (acceptInjected() || (info.flags & LLKHF_INJECTED) === 0)) {
        if (msg === WM_KEYDOWN || msg === WM_SYSKEYDOWN) {
          if (!isDown) { isDown = true; out('down'); }
        } else if (msg === WM_KEYUP || msg === WM_SYSKEYUP) {
          if (isDown) { isDown = false; out('up'); }
        }
        return 1; // 吞掉该键
      }
    }
  } catch { /* 解码失败：放行 */ }
  try {
    return CallNextHookEx(hook, nCode, wParam, lParam);
  } catch {
    return 0;
  }
}

try {
  hookCb = koffi.register(hookProc, HookProcPtr);
  hook = SetWindowsHookExW(WH_KEYBOARD_LL, hookCb, null, 0);
  if (!hook) {
    out('fail');
    process.exit(3);
  }
  out('ready');
} catch (e) {
  out('fail');
  process.exit(4);
}

// 保活；父进程关闭 stdin 后退出，避免留下孤儿钩子进程。
setInterval(() => { /* keep alive */ }, 1000);
process.stdin.on('end', () => {
  try { if (hook) UnhookWindowsHookEx(hook); } catch { /* 忽略 */ }
  try { if (hookCb) koffi.unregister(hookCb); } catch { /* 忽略 */ }
  process.exit(0);
});
process.stdin.resume();
