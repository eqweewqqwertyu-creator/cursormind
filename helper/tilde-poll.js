/**
 * `~` 键轮询旁车（独立 node 进程，2026-11-27）。
 *
 * 为什么用"轮询"而不是低级键盘钩子：
 *   实测本机（Win11 26200）上三种钩子写法（Electron 主进程 koffi / 独立 node / C# 消息泵）
 *   都收不到按键回调（钩子装上了、键也被吞了，回调就是不来）；
 *   而 GetAsyncKeyState 轮询在任何独立进程里都能稳定读到 `~` 的物理键态，包括输入法抢键场景。
 *   注意：Electron 主进程里直接调 GetAsyncKeyState 读到的恒为 0（实测），
 *   所以必须由这个独立 node 子进程来轮询，主进程只接收 down/up 事件。
 *
 * 协议（stdout 逐行）：ready / down / up
 * 用法：node tilde-poll.js <projectRoot>
 */
const path = require('path');
const fs = require('fs');

const root = process.argv[2] || process.cwd();

function out(line) {
  try { process.stdout.write(line + '\n'); } catch { /* 忽略 */ }
}

let koffi;
try {
  koffi = require(path.join(root, 'node_modules', 'koffi'));
} catch (e) {
  out('fail');
  process.exit(2);
}
let GetAsyncKeyState;
try {
  const user32 = koffi.load('user32.dll');
  GetAsyncKeyState = user32.func('int16_t GetAsyncKeyState(int32_t)');
  const s = GetAsyncKeyState(0xc0);
  if (typeof s !== 'number') throw new Error('bad return');
} catch (e) {
  out('fail');
  process.exit(3);
}
out('ready');

let wasDown = false;
let stdinClosedAt = 0;
let lastStateAt = 0;
let ticks = 0;
const timer = setInterval(() => {
  ticks++;
  if (ticks % 50 === 0) out('tick'); // 诊断：每 1s 一次心跳
  let raw = 0;
  let down = false;
  try {
    raw = GetAsyncKeyState(0xc0);
    down = (raw & 0x8000) !== 0;
  } catch { /* 忽略 */ }
  // 诊断：键态非零时每秒上报一次原始值（排查"旁车读不到按键"）
  if (raw !== 0 && Date.now() - lastStateAt > 1000) {
    lastStateAt = Date.now();
    out('state ' + raw);
  }
  if (down && !wasDown) {
    wasDown = true;
    out('down');
  } else if (!down && wasDown) {
    wasDown = false;
    out('up');
  }
  // 父进程关掉 stdin（= 主进程退出）：留 5s 宽限后自行退出（启动时 stdin 可能已 EOF，不立即退）
  if (stdinClosedAt > 0 && Date.now() - stdinClosedAt > 5000) {
    clearInterval(timer);
    process.exit(0);
  }
}, 20);

process.stdin.on('end', () => { stdinClosedAt = Date.now(); });
process.stdin.on('close', () => { if (stdinClosedAt === 0) stdinClosedAt = Date.now(); });
process.stdin.resume();
