import { app, BrowserWindow, globalShortcut, ipcMain, session, Notification, clipboard, shell } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { createOverlay, sendCommand, setOrbVisible, isOrbVisible, refreshOverlayFrame, markOverlayReady } from './overlay';
import { createPanel, openSettingsPanel, openSearchPanel, hidePanel, getPanel } from './panel';
import { Brain } from './brain';
import { features } from './features-data';
import { setVoice, stopSpeech, speak, noteAudioStarted, noteAudioEnded, isSpeaking, warmUpTtsCache, warmUpStream } from './tts';
import { textPolish, pasteFromClipboard, setAutoReplace, searchAndPaste, inputText, classifyPasteIntent, copySelectionNow, deleteSelectionNow, selectAllNow, undoNow, redoNow } from './textops';
import { consumeReplaceAction, cancelReplaceAction } from './textcard';
import { isTildeDown } from './win-keys';
import { installMouseTrail, uninstallMouseTrail } from './win-mouse';
import { installTildeHook, uninstallTildeHook, isTildeHookReady } from './key-hook';
import { tryLasso, clearLasso, finishStroke, computeStrokeRect, cancelLassoAnswer, hasLasso } from './lasso';
import { startPointerRide, stopPointerRide, getPointerRideMode, isPointerRideActive, ackPointerRideStopped } from './pointerRide';
import * as attachments from './attachments';
import * as tableEdit from './tableEdit';
import { clearFrame, warmFrame } from './frameCache';
import { prefetchScreen } from './screenPrefetch';
import { closeHelper, prewarmHelper } from './helper-client';
import { runDshTask, cancelBgTask, removeBgTask, clearDoneBgTasks, viewBgTaskResult, cancelAllBgTasks, listSkillsForPanel, setSkillEnabled, skillsRootPath, getBgTasks, setBgTaskListener, workspaceDirPath } from './dshRunner';
import { saveHotwords } from './hotwords';
import { createTaskStrip, setTaskstripHandlers, showTaskStrip, destroyTaskStrip } from './taskstrip';
import { createIsland, destroyIsland, setIslandHandlers, setIslandVoice, setIslandThinking, syncIslandTasks, showIsland, collapseIsland } from './island';
import { ensureEyeService, closeEyeService, localEyeEnabled } from './localEye';
import { warmupCapture, initCaptureGuard, isCaptureDisabled } from './screenshot';
import { initCursorTakeover, takeCursor, blankCursor, releaseCursor, isCursorTakeoverEnabled, isCursorGlowOnly } from './cursor-takeover';
import { transcribe } from './asr';
import { initTray, setTrayBusy } from './tray';
import { createBoard, toggleBoard, showBoard, destroyBoard, startBoardReminderLoop } from './board';
import { loadMcp, getMcp, saveMcp, mcpConfigPath } from './mcpConfig';
import { routeTurn, decideTurn } from './router';
import { beginTurn, buildTurnSpec, cancelActiveTurn, resetTurnHistory } from './turnContext';
import { getRouterConfig } from './routerConfig';
import type { ExecutionContext } from './routerTypes';

/** 读取项目根目录的 .env（避免把 key 写死在代码里） */
function loadEnv(): void {
  try {
    const envPath = path.join(__dirname, '..', '..', '.env');
    if (!fs.existsSync(envPath)) return;
    const content = fs.readFileSync(envPath, 'utf-8');
    for (const line of content.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) {
        let v = m[2].trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
          v = v.slice(1, -1);
        }
        process.env[m[1]] = v;
      }
    }
  } catch {
    // .env 读取失败不阻塞启动
  }
}
loadEnv();

// 透明置顶覆盖层：关闭 Chromium「原生窗口遮挡计算」。
// 否则 Windows 可能把全屏透明窗判为被遮挡而节流渲染，精灵在桌面上的跟随会发飘/卡顿。
// 必须在 app ready 之前设置。
// 默认启用 GPU 硬件加速（复原）；若本机 GPU 再次出现 0xC0000005，
// 可用 CURSORMIND_HWACCEL=0 强制软件渲染。
if (process.env.CURSORMIND_HWACCEL === '0') app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
// 面板是隐藏/非聚焦窗口，Chromium 默认会挂起 WebAudio/媒体；显式放行自动播放与后台媒体
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-background-media-suspend');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

// 同步热键日志（console.log 重定向到文件有缓冲，会骗人）
const logFile = path.join(__dirname, '..', '..', '.temp', 'hotkey.log');
try { fs.writeFileSync(logFile, ''); } catch { /* 忽略 */ }
try {
  fs.appendFileSync(logFile, '[boot] env router=' + (process.env.CURSORMIND_LLM_ROUTER || '-') +
    ' shadow=' + (process.env.CURSORMIND_ROUTER_SHADOW || '-') +
    ' test=' + (process.env.CURSORMIND_ROUTER_TEST || '-') + '\n');
} catch { /* 忽略 */ }
// 启动/崩溃诊断：主进程异常、渲染进程消失、子进程消失都同步落盘
process.on('uncaughtException', (e) => {
  try { fs.appendFileSync(logFile, '[crash] uncaught: ' + ((e && (e.stack || e.message)) || String(e)) + '\n'); } catch { /* 忽略 */ }
});
process.on('unhandledRejection', (e) => {
  try { fs.appendFileSync(logFile, '[crash] rejection: ' + String(e) + '\n'); } catch { /* 忽略 */ }
});
app.on('render-process-gone', (_e, _wc, d) => {
  try { fs.appendFileSync(logFile, '[crash] renderer gone: ' + JSON.stringify(d) + '\n'); } catch { /* 忽略 */ }
});
app.on('child-process-gone', (_e, d) => {
  try { fs.appendFileSync(logFile, '[crash] child gone: ' + JSON.stringify(d) + '\n'); } catch { /* 忽略 */ }
});

let brain: Brain;

app.whenReady().then(() => {
  fs.appendFileSync(logFile, '[boot] whenReady start\n');
  initCaptureGuard(); // 上次若死在截图里 → 本次禁用截图，避免一按热键就崩
  // 麦克风权限：getUserMedia 需显式放行（session 只能 app ready 后访问）
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(permission === 'media');
  });
  // 权限检查通道（新 Chromium 会先走 check handler；不设时个别版本会对 media 直接拒绝）
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === 'media');

  // ===== 图片附件 IPC（面板可能很快加载，先注册） =====
  ipcMain.on('sprite:rideStopped', () => ackPointerRideStopped());
  ipcMain.on('sprite:captureReady', () => attachments.ackCaptureReady());
  ipcMain.on('panel:captureReady', () => attachments.ackPanelCaptureReady());
  ipcMain.on('panel:attachment-remove', (_e, id: unknown) => attachments.remove(String(id || '')));
  ipcMain.handle('panel:attachments-get', () => attachments.getSnapshotJson());
  ipcMain.handle('panel:pick-image', async (e) => {
    const parent = BrowserWindow.fromWebContents(e.sender);
    const prevMode = getPointerRideMode();
    const wasRiding = isPointerRideActive();
    if (wasRiding) await stopPointerRide(); // 文件对话框期间不画蓝色拖尾
    try {
      return await attachments.pickImages(parent);
    } finally {
      if (wasRiding && getPanel()?.isVisible()) startPointerRide(prevMode);
    }
  });
  // 用户主动关闭面板（非提交后的自动收起）→ 清空附件
  ipcMain.on('panel:request-hide', () => {
    if (!attachments.isSessionSubmitted()) attachments.clear('面板关闭');
  });

  function broadcastAttachments(): void {
    const views = attachments.snapshot();
    sendCommand({ type: 'attachments', items: views });
    const p = getPanel();
    if (p && !p.isDestroyed()) {
      p.webContents.send('panel:attachments', JSON.stringify(views));
    }
  }
  attachments.setAttachmentsListener(broadcastAttachments);

  createOverlay();
  // 焦点切换是「透明窗口冒标题栏白条」的典型触发点（Electron #47440）：任何窗口拿/失焦后
  // 强制刷新一次覆盖层的窗口框，把可能出现的白条当场擦掉（微秒级，无感）。
  app.on('browser-window-focus', () => refreshOverlayFrame());
  app.on('browser-window-blur', () => refreshOverlayFrame());
  createPanel();
  createBoard();
  startBoardReminderLoop(); // 待办到期提醒轮询（5s 一查）
  // 后台任务 UI：默认顶部灵动岛；taskstrip 仅在显式回滚/岛创建失败时启用
  const islandOn = process.env.CURSORMIND_ISLAND !== '0';
  const stripOn = process.env.CURSORMIND_TASKSTRIP === '1' || !islandOn;
  let islandReady = false;
  if (islandOn) {
    islandReady = !!createIsland();
    if (islandReady) {
      setIslandHandlers({
        onCancel: cancelBgTask,
        onView: viewBgTaskResult,
        onRemove: removeBgTask,
        onClearFinished: clearDoneBgTasks,
        onOpenPanel: () => { collapseIsland(); openSearchPanel(); },
        onOpenSettings: () => { collapseIsland(); openSettingsPanel(); },
      });
      setBgTaskListener(syncIslandTasks);
      syncIslandTasks(getBgTasks());
    }
  }
  if (stripOn || !islandReady) {
    createTaskStrip(); // 回滚/兜底：右上角后台任务条
    // 任务条操作接线到 dshRunner 的任务管理
    setTaskstripHandlers({
      onCancel: cancelBgTask,
      onView: viewBgTaskResult,
      onRemove: removeBgTask,
      onClearDone: clearDoneBgTasks,
    });
  }
  loadMcp(); // 启动读 MCP 配置（飞书开关 + token）
  // MCP 配置读写（设置面板）
  ipcMain.on('mcp:get', (e) => { fs.appendFileSync(logFile, '[mcp] 面板请求配置\n'); e.sender.send('mcp:data', getMcp()); });
  ipcMain.on('mcp:save', (e, p: unknown) => { e.sender.send('mcp:data', saveMcp(p as Parameters<typeof saveMcp>[0])); });
  // 设置面板：复制命令/配置文本（MCP 安装命令等）
  ipcMain.on('app:copy', (_e, text: unknown) => { clipboard.writeText(String(text || '')); });
  // MCP 配置文件路径（排查/备份）
  ipcMain.handle('mcp:path', () => mcpConfigPath());

  // 技能（SKILL）清单与开关（设置面板）：开关写盘 + 失效缓存，下一次任务即生效
  ipcMain.handle('skills:list', () => listSkillsForPanel());
  ipcMain.handle('skills:set-enabled', (_e, dir: unknown, on: unknown) => {
    setSkillEnabled(String(dir || ''), !!on);
    return listSkillsForPanel();
  });
  ipcMain.handle('skills:open-dir', () => {
    const dir = skillsRootPath();
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* 已存在 */ }
    return shell.openPath(dir);
  });

  brain = new Brain(features);

  // 意图分发层的能力执行器：集中注入现有业务函数，避免 router/capabilities 反向依赖 index。
  const execCtx: ExecutionContext = {
    imageQa: async (q, source) => {
      setIslandThinking(true, q.slice(0, 20) || '看图');
      try {
        return await attachments.ask(q, source);
      } finally {
        setIslandThinking(false);
      }
    },
    tableEdit: (instruction, turn, signal) => tableEdit.run(instruction, turn, signal),
    polish: () => textPolish('polish', true),
    basicOp: async (op) => {
      switch (op) {
        case 'copy': await copySelectionNow(); break;
        case 'delete': await deleteSelectionNow(); break;
        case 'select_all': selectAllNow(); break;
        case 'undo':
          if (tableEdit.hasUndo()) await tableEdit.undoLast();
          else undoNow();
          break;
        case 'redo': redoNow(); break;
      }
    },
    inputText: (text) => inputText(text),
    paste: () => pasteFromClipboard(),
    searchPaste: (query) => searchAndPaste(query),
    desktopTask: (task, opts) => {
      setIslandVoice('off');
      setIslandThinking(false);
      runDshTask(task, { turnId: opts.turnId, mcp: opts.mcp });
    },
    screenGuide: async (q, _opts) => {
      setIslandThinking(true, q.slice(0, 20) || '看屏幕找…');
      try {
        await brain.ask(q);
      } finally {
        setIslandThinking(false);
      }
    },
    clarify: (text) => {
      sendCommand({ type: 'bubble', text });
      speak(text);
    },
    classifyPaste: (text, signal) => classifyPasteIntent(text, { signal }),
    lassoQa: (q) => tryLasso(q),
    lassoAvailable: () => hasLasso(),
    clipboardHasText: () => {
      try { return clipboard.readText().trim().length > 0; } catch { return false; }
    },
    workspacePath: () => workspaceDirPath(),
  };

  // 路由自检：CURSORMIND_ROUTER_TEST=1 时轮询 .temp/router-ask.txt，
  // 用当前现场构建 TurnSpec 调 decideTurn（只判不执行），结果写 .temp/router-last.json。
  if (process.env.CURSORMIND_ROUTER_TEST === '1') {
    const askFile = path.join(__dirname, '..', '..', '.temp', 'router-ask.txt');
    const outFile = path.join(__dirname, '..', '..', '.temp', 'router-last.json');
    fs.appendFileSync(logFile, '[router-test] 等待 .temp/router-ask.txt（只判不执行）\n');
    let busy = false;
    const timer = setInterval(() => {
      if (busy) return;
      try {
        if (!fs.existsSync(askFile)) return;
        const q = fs.readFileSync(askFile, 'utf-8').trim();
        fs.unlinkSync(askFile);
        if (!q) return;
        busy = true;
        const handle = beginTurn();
        const spec = buildTurnSpec(handle, 'typing', q);
        void decideTurn(spec, execCtx, getRouterConfig(), handle.signal)
          .then((out) => fs.writeFileSync(outFile, JSON.stringify({ q, out }, null, 2), 'utf-8'))
          .catch((e) => fs.writeFileSync(outFile, JSON.stringify({ q, error: String(e) }, null, 2), 'utf-8'))
          .finally(() => { busy = false; });
      } catch {
        // 文件竞争/坏文件：下一拍重试
      }
    }, 500);
    setTimeout(() => clearInterval(timer), 180_000);
  }

  // 托盘：任务栏状态区常驻；左键召唤、右键菜单（含设置）；busy 时橙弧旋转暗示正在跑
  initTray({
    onSummon: () => {
      cancelActiveTurn('summon');
      resetTurnHistory();
      setIslandVoice('off');
      setIslandThinking(false);
      brain.invoke();
    },
    onNewChat: () => {
      cancelActiveTurn('new-chat');
      resetTurnHistory();
      attachments.clear('新对话');
      brain.newConversation();
    },
    onDemo: () => brain.testFly(),
    onSettings: () => openSettingsPanel(),
    onBoard: () => showBoard(),
    onBgTasks: () => { if (islandReady) showIsland({ expand: true }); else showTaskStrip(); },
    onQuit: () => app.quit(),
  });

  // 召唤（精灵飞入 + 提问面板） / 退场；Esc 清圈选与面板——后台任务独立作业，不受 Esc 影响
  // （后台任务取消走任务条列表，避免误触丢活）
  // 指路环还在且语音仍在播时，第一次 Esc 只停语音/收面板，保留指路环；
// 语音结束后再按 Esc 直接退场（避免“按两次都退不掉”）。
  function handleDismiss(reason: 'esc' | 'dismiss'): void {
    const tag = reason === 'esc' ? 'Esc' : 'sprite:dismiss';
    const guideActive = brain.hasActiveGuide();
    const speakingNow = isSpeaking();
    fs.appendFileSync(logFile, '[hotkey] ' + tag + ' state guide=' + guideActive + ' speaking=' + speakingNow + '\n');
    if (guideActive && speakingNow) {
      stopSpeech('esc-mute');
      hidePanel();
      void stopPointerRide();
      setIslandVoice('off');
      setIslandThinking(false);
      collapseIsland();
      fs.appendFileSync(logFile, '[hotkey] ' + tag + ': 收面板/停语音，保留指路（再按 Esc 退场）\n');
      return;
    }
    fs.appendFileSync(logFile, '[hotkey] ' + tag + ' → cancel guide\n');
    cancelActiveTurn(reason);
    resetTurnHistory();
    attachments.cancelAsk();
    attachments.clear(reason === 'esc' ? 'Esc' : '退场');
    clearLasso(reason === 'esc' ? 'Esc' : '退场');
    void stopPointerRide(); // 语音态中途退出：停采集并清理墨迹
    setIslandVoice('off');
    setIslandThinking(false);
    collapseIsland();
    brain.cancel();
  }

  globalShortcut.register('Escape', () => {
    handleDismiss('esc');
  });
  // 连续引导："我做完了这一步，继续"（Clicky 的语音入口等价物：全局可用）
  const okN = globalShortcut.register('Control+Alt+K', () => {
    fs.appendFileSync(logFile, '[hotkey] Ctrl+Alt+K pressed\n');
    cancelActiveTurn('next-step');
    void brain.nextStep();
  });
  const okN2 = globalShortcut.register('Control+Alt+N', () => {
    fs.appendFileSync(logFile, '[hotkey] Ctrl+Alt+N pressed\n');
    cancelActiveTurn('next-step');
    void brain.nextStep();
  });
  const okE2 = globalShortcut.register('Control+Alt+E', () => {
    fs.appendFileSync(logFile, '[hotkey] Ctrl+Alt+E pressed\n');
    cancelActiveTurn('invoke');
    resetTurnHistory();
    setIslandVoice('off');
    setIslandThinking(false);
    try { brain.invoke(); } catch (e) { fs.appendFileSync(logFile, '[hotkey] invoke error: ' + String(e) + '\n'); }
  });
  // ~ 键（Esc 下方）：单击 = 语音胶囊，双击 = 引导下一步（等价 Ctrl+Alt+N），长按 = 打字面板。
  // globalShortcut 只有按下事件，短/长按靠 GetAsyncKeyState 轮询物理键态区分。
  let tildeWatch = false;
  let lastTildeTap = 0;      // 上一次短按松开的时间戳（双击判定用）
  let lastTapHandledAt = 0;  // 同一次按键去重（旁车轮询 + 主进程兜底轮询可能各报一次）
  const DOUBLE_TAP_MS = 400; // 双击判定窗口

  // 预热帧采集：**必须等短/长按判定完成后再做**，否则桌面截图会拖慢 25ms 轮询，
  // 导致短按被误判成长按（语音模式消失）。这里先藏星芒 60ms → 启动预热帧 → 再执行 UI 动作；
  // 截图调用发生在面板/胶囊出现之前，所以缩略图仍干净。
  let warmHideCount = 0;
  let tildeUiToken = 0;
  function warmThenShow(ui: () => void): void {
    const token = ++tildeUiToken;
    if (warmHideCount++ === 0) sendCommand({ type: 'warmCapture', on: true });
    void (async () => {
      try {
        await new Promise((r) => setTimeout(r, 60)); // 等星芒隐藏合成到屏幕
        if (token !== tildeUiToken) return; // 双击/新按键已取消本次 UI
        const p = warmFrame(); // 在 UI 出现前开始截图
        ui();
        await p.catch(() => {});
      } catch {
        // 预热失败不阻塞；收笔时走实时截图兜底
      } finally {
        if (--warmHideCount === 0) sendCommand({ type: 'warmCapture', on: false });
      }
    })();
  }

  function handleTildeTap(): void {
    const now = Date.now();
    // 同一次物理按键可能被旁车钩子和主进程兜底轮询各报一次：120ms 内视为重复，
    // 不能当作双击（双击窗口 400ms；真实双击通常 >150ms）。
    if (now - lastTapHandledAt < 120) return;
    lastTapHandledAt = now;
    if (now - lastTildeTap <= DOUBLE_TAP_MS) {
      // 双击：第一击已触发（或将触发）语音态，先取消未执行的 UI，再走下一步引导
      lastTildeTap = 0;
      tildeUiToken++;
      fs.appendFileSync(logFile, '[hotkey] ~ double-tap → nextStep\n');
      cancelActiveTurn('next-step');
      setIslandVoice('off');
      setIslandThinking(true, '继续下一步');
      void stopPointerRide();
      sendCommand({ type: 'dblNext' });
      void brain.nextStep().finally(() => setIslandThinking(false));
      return;
    }
    lastTildeTap = now;
    cancelActiveTurn('voice-start');
    // 开始录音前先停掉正在播的语音：一是避免旧回答继续拖，二是防止 TTS 声音被麦克风录进去
    stopSpeech('voice-start');
    // 语音快捷键必须立即响应：**不做预热截图**。预热约 0.5s，会吞掉双击的 400ms 窗口，
    // 导致「快速双击 ~ 教我下一步」失效。语音圈选收笔时走实时截图兜底（临时隐藏 UI）。
    clearFrame();
    setIslandVoice('listening');
    if (process.env.CURSORMIND_LASSO !== '0') {
      startPointerRide('voice');
      fs.appendFileSync(logFile, '[lasso] 语音态启动圈选采集\n');
    } else {
      fs.appendFileSync(logFile, '[lasso] 圈选已按环境变量关闭（CURSORMIND_LASSO=0）\n');
    }
    sendCommand({ type: 'toggleVoice' }); // 单击：语音胶囊（立即出现，不等截图）
  }

  function handleTildeLong(): void {
    lastTildeTap = 0; // 长按中断双击序列
    cancelActiveTurn('typing-start');
    fs.appendFileSync(logFile, '[hotkey] ~ long-press → typing\n');
    setIslandVoice('off');
    setIslandThinking(false);
    warmThenShow(() => brain.invokeTyping());
  }

  const startTildeWatch = (): void => {
    if (tildeWatch) return; // 按住期间的热键自动重复触发：全吞掉
    tildeWatch = true;
    const LONG_PRESS_MS = 450;
    const start = Date.now();
    let longFired = false; // 长按已触发：等物理松开才复位
    const timer = setInterval(() => {
      if (!longFired) {
        const elapsed = Date.now() - start;
        // 先看物理键是否已经松开：即使轮询被拖到 450ms 之后，松开也应算短按（修复语音误判长按）
        if (!isTildeDown()) {
          clearInterval(timer);
          tildeWatch = false;
          handleTildeTap();
        } else if (elapsed >= LONG_PRESS_MS) {
          longFired = true;
          handleTildeLong(); // 长按：直达打字（保持占用到物理松开，防松开被误判单击）
        }
      } else if (!isTildeDown()) {
        // 长按已触发，等物理松开：复位判定状态，本次按压周期干净收尾
        clearInterval(timer);
        tildeWatch = false;
      }
    }, 25);
  };
  let lastShortcutAt = 0;
  const okTilde = globalShortcut.register('`', () => {
    // 与低级钩子去重：钩子 down 已记 lastShortcutAt 时忽略（避免语音被开/关双触发）
    if (Date.now() - lastShortcutAt < 300) return;
    lastShortcutAt = Date.now();
    fs.appendFileSync(logFile, '[hotkey] ~ pressed\n');
    startTildeWatch();
  });
  // `~` 的检测策略（2026-11-27 实测结论）：
  //  - 本机 globalShortcut/RegisterHotKey 对 `~` 注册成功但不触发；
  //  - 低级键盘钩子（Electron+koffi / 独立 node / C# 消息泵）在本机都收不到按键回调；
  //  - `~` 由独立 C# 低级键盘钩子（CursorMindHook.exe）捕获并吞掉，事件写文件；
  //    客户端见 key-hook.ts。
  let hookLongTimer: NodeJS.Timeout | null = null;
  let hookLongFired = false;
  const wantHook = process.env.CURSORMIND_KEYHOOK !== '0';
  const hookOk = wantHook && installTildeHook(
    () => {
      lastShortcutAt = Date.now();
      hookLongFired = false;
      fs.appendFileSync(logFile, '[hotkey] ~ hook down\n');
      if (hookLongTimer) clearTimeout(hookLongTimer);
      hookLongTimer = setTimeout(() => {
        hookLongFired = true;
        fs.appendFileSync(logFile, '[hotkey] ~ hook long\n');
        handleTildeLong();
      }, 450);
    },
    () => {
      if (hookLongTimer) { clearTimeout(hookLongTimer); hookLongTimer = null; }
      if (!hookLongFired) {
        fs.appendFileSync(logFile, '[hotkey] ~ hook up\n');
        handleTildeTap();
      }
      hookLongFired = false;
    }
  );
  fs.appendFileSync(logFile, '[hotkey] tilde hook=' + hookOk + ' (低级钩子)\n');
  // 低级钩子就绪后注销 ` 全局热键：物理 ~ 若同时命中 RegisterHotKey，会和钩子双触发（语音开了又关）
  setTimeout(() => {
    if (!isTildeHookReady()) return;
    globalShortcut.unregister('`');
    fs.appendFileSync(logFile, '[hotkey] 低级钩子就绪 → 注销 ~ 全局热键\n');
  }, 1500);
  // 兜底轮询（主进程内；本机实测恒为 0，留着是为了换机器/换环境时仍可用）
  {
    let tildeWasDown = false;
    let lastPolledAt = 0;
    let pollTicks = 0;
    const tildePoller = setInterval(() => {
      // 旁车已就绪 → 停掉主进程兜底轮询：两路同时检测会把一次单击判成双击，
      // 语音刚开就被 nextStep 取消（本机 2026-11-28 实测）。
      if (++pollTicks % 10 === 0 && isTildeHookReady()) {
        clearInterval(tildePoller);
        fs.appendFileSync(logFile, '[hotkey] 低级钩子就绪 → 停止主进程轮询兜底\n');
        return;
      }
      const down = isTildeDown();
      if (down && !tildeWasDown) {
        const now = Date.now();
        if (now - lastShortcutAt > 300 && now - lastPolledAt > 300) {
          lastPolledAt = now;
          fs.appendFileSync(logFile, '[hotkey] ~ polled\n');
          startTildeWatch();
        }
      }
      tildeWasDown = down;
    }, 25);
    fs.appendFileSync(logFile, '[hotkey] tilde poller started\n');
  }
  // 备用语音热键：万一 `~` 被输入法/远程软件整键占用且物理键态也读不到，
  // 用 Ctrl+Alt+Space 可以直接触发一次语音（单击语义）。
  const okVoiceAlt = globalShortcut.register('Control+Alt+Space', () => {
    fs.appendFileSync(logFile, '[hotkey] voice alt (Ctrl+Alt+Space)\n');
    handleTildeTap();
  });
  void okVoiceAlt;
  // 划选优化（Ctrl+Alt+O）与剪切（Ctrl+Alt+X）；基础编辑：复制 C / 删除 D / 撤销 Z；粘贴 Ctrl+Alt+V
  const okPolish = globalShortcut.register('Control+Alt+O', () => {
    fs.appendFileSync(logFile, '[hotkey] Ctrl+Alt+O pressed\n');
    void textPolish('polish');
  });
  const okCut = globalShortcut.register('Control+Alt+X', () => {
    fs.appendFileSync(logFile, '[hotkey] Ctrl+Alt+X pressed\n');
    void textPolish('cut');
  });
  const okCopy = globalShortcut.register('Control+Alt+C', () => {
    fs.appendFileSync(logFile, '[hotkey] Ctrl+Alt+C pressed\n');
    void copySelectionNow();
  });
  const okDelete = globalShortcut.register('Control+Alt+D', () => {
    fs.appendFileSync(logFile, '[hotkey] Ctrl+Alt+D pressed\n');
    void deleteSelectionNow();
  });
  const okUndo = globalShortcut.register('Control+Alt+Z', () => {
    fs.appendFileSync(logFile, '[hotkey] Ctrl+Alt+Z pressed\n');
    void undoNow();
  });
  const okPaste = globalShortcut.register('Control+Alt+V', () => {
    fs.appendFileSync(logFile, '[hotkey] Ctrl+Alt+V pressed\n');
    void pasteFromClipboard();
  });
  // 看板：开关（展开/收起切换；隐藏时显示）
  const okBoard = globalShortcut.register('Control+Alt+B', () => {
    fs.appendFileSync(logFile, '[hotkey] Ctrl+Alt+B pressed\n');
    toggleBoard();
  });
  void okE2; void okN; void okN2; void okTilde; void okPolish; void okCut; void okCopy; void okDelete; void okUndo; void okPaste; void okBoard;
  fs.appendFileSync(logFile, '[hotkeys] startup OK (E=' + okE2 + ',N=' + (okN && okN2) + ',~=' + okTilde + ',O=' + okPolish + ',X=' + okCut + ',C=' + okCopy + ',D=' + okDelete + ',Z=' + okUndo + ',V=' + okPaste + ',B=' + okBoard + ')\n');
  fs.appendFileSync(logFile, '[boot] windows+ipc+mcp+hotkeys ok\n');

  // 系统光标替换：启动自愈（上次崩溃/强杀未还原 → 立即重载 scheme）
  initCursorTakeover();
  if (!isCursorTakeoverEnabled()) {
    // 功能已停用：把上一次运行残留的光标替换还原掉（幂等；没替换过则无副作用）
    releaseCursor();
    fs.appendFileSync(logFile, '[cursor] 光标图标接管已停用，系统光标保持原样（CURSORMIND_CURSOR=1 / CURSORMIND_CURSOR_UI=1 可启用）\n');
  } else if (isOrbVisible() || isCursorGlowOnly()) {
    // 新鼠标本体：蓝箭头常开替换系统箭头（静态保底层；cursor UI 模式即使球隐藏也替换）
    const curOk = takeCursor();
    fs.appendFileSync(logFile, '[cursor] 蓝色箭头光标替换' + (curOk ? '成功' : '未生效（API 失败），使用系统默认') + '\n');
  } else {
    fs.appendFileSync(logFile, '[cursor] 光标替换跳过（球隐藏）\n');
  }
  // 动效接管：语音/思考期间藏掉系统光标，overlay 画「箭头+流光」；结束切回静态蓝箭头
  ipcMain.on('cursor:blank', () => { blankCursor(); });
  ipcMain.on('cursor:image', () => { takeCursor(); });

  // 提问面板提交：与语音同一条意图路由（打字「优化这段」同样执行而非教学问答）
  ipcMain.on('panel:question', (_e, text: unknown) => {
    void handleUserQuestion(String(text || ''), 'typing');
  });

  // 提问面板：重置对话（清空上下文与附件，开始新对话；不影响后台作业）
  ipcMain.on('panel:reset', () => {
    cancelActiveTurn('reset');
    resetTurnHistory();
    attachments.cancelAsk();
    attachments.clear('重置');
    void stopPointerRide();
    setIslandVoice('off');
    setIslandThinking(false);
    collapseIsland();
    brain.newConversation();
  });

  // 设置面板：精灵自检按钮
  ipcMain.on('panel:test', () => {
    brain.testFly();
  });

  // 语音输出开关（设置面板）
  ipcMain.on('panel:voice', (_e: Electron.IpcMainEvent, v: unknown) => {
    setVoice(!!v);
  });
  // 面板真正出声：记录端到端首声延迟（排查看 .temp/hotkey.log 的 [tts] play-start）
  ipcMain.on('panel:audio-started', (e) => {
    noteAudioStarted();
    try {
      const wc = e.sender;
      fs.appendFileSync(logFile, '[audio-state] muted=' + wc.isAudioMuted() +
        ' audible=' + wc.isCurrentlyAudible() + ' url=' + wc.getURL() + '\n');
    } catch { /* 忽略 */ }
  });
  ipcMain.on('panel:audio-ended', () => {
    noteAudioEnded();
  });
  // 面板音频诊断（WebAudio 状态 / PCM RMS），排查无声用
  ipcMain.on('panel:audio-debug', (_e, msg: unknown) => {
    try { fs.appendFileSync(logFile, '[panel-audio] ' + String(msg || '') + '\n'); } catch { /* 忽略 */ }
  });

  // 划选优化：自动替换开关（设置面板；关 = 卡片确认模式）
  ipcMain.on('panel:auto-replace', (_e: Electron.IpcMainEvent, v: unknown) => {
    setAutoReplace(!!v);
  });

  // 灵标球可见性开关：关球 = 回归纯净系统体验 → 还原系统光标；再开球 → 重新替换蓝箭头
  // （光标接管停用时两步都是空操作/幂等还原，不会动用户光标）
  ipcMain.on('panel:orb-visible', (_e: Electron.IpcMainEvent, v: unknown) => {
    if (isCursorTakeoverEnabled()) {
      if (v) { takeCursor(); } else { releaseCursor(); }
    }
    setOrbVisible(!!v);
  });

  // 语音热词表（设置面板）：逗号分隔保存，ASR 转写后做近似校正
  ipcMain.on('panel:hotwords', (_e: Electron.IpcMainEvent, v: unknown) => {
    const words = String(v || '').split(/[,，]/).map((s) => s.trim()).filter(Boolean);
    saveHotwords(words);
    fs.appendFileSync(logFile, '[hotwords] 保存 ' + words.length + ' 个热词: ' + words.join(',') + '\n');
  });

  // 文字卡片：替换 / 取消
  ipcMain.on('textcard:replace', () => {
    consumeReplaceAction();
  });
  ipcMain.on('textcard:cancel', () => {
    cancelReplaceAction();
  });

  // 语音输入：胶囊态识别完成后提交。打字与语音同一条意图路由（routeVoice）。
  // 意图路由（递进）：①优化（正则快路径）②基础编辑（复制/删除/全选/撤销/重做）
  // ③「X三个字」直接输入 ④粘贴类模糊意图 → LLM 分类，失败降级旧正则 ⑤其余 → brain.ask。
  ipcMain.on('sprite:voice', (_e: Electron.IpcMainEvent, text: unknown) => {
    void handleUserQuestion(String(text || ''), 'voice');
  });

  /** 统一提交入口：先结算迟到 stroke / 等待 pending 裁图，再决定附件问答或普通意图路由 */
  async function handleUserQuestion(text: string, source: 'voice' | 'typing'): Promise<void> {
    // 新一轮开始：先打断上一轮还没说完/还没合成完的语音，避免旧回答拖到下一步才开口
    stopSpeech('new-question');
    attachments.cancelAsk(); // 作废在途图片问答（旧回复到达后不再播报）
    cancelLassoAnswer();     // 作废在途圈选 VQA（回滚链路同样不串台）
    const t = text.trim();
    if (!t && !attachments.hasAny()) return;

    // 新轮次句柄：取消上一轮还在分发/执行的路由，并给本轮的模型调用提供 AbortSignal
    const handle = beginTurn();
    brain.abortInFlight(); // 旧视觉 Agent 循环作废（保留历史）；新路由若接管也不会被旧回答串台
    setIslandVoice('off');
    setIslandThinking(false);
    const hadAttach = attachments.hasAny();
    attachments.noteSubmit();
    await stopPointerRide();               // renderer 先补发最后一次 strokeFinish，再回 ack
    await attachments.whenSettled(2500);   // pending 裁图完成（或超时取消）
    if (hadAttach && !attachments.hasReady()) {
      sendCommand({ type: 'bubble', text: '图片没准备好，再圈一次' });
      attachments.endAsk();
      handle.cancel('no-ready-attachment');
      return;
    }
    if (!t && !attachments.hasReady()) {
      attachments.endAsk();
      handle.cancel('empty-question');
      return;
    }
    try {
      const spec = buildTurnSpec(handle, source, t);
      await routeTurn(spec, execCtx, handle.signal);
    } finally {
      attachments.endAsk();
    }
  }

  // 语音识别：渲染层录音 → 百炼 qwen3-asr-flash → 文本回传
  ipcMain.on('sprite:asr', async (_e: Electron.IpcMainEvent, audio: unknown) => {
    const dataUrl = String(audio || '');
    if (!dataUrl.startsWith('data:')) return;
    setIslandVoice('recognizing');
    prefetchScreen(); // 与 ASR 并行预取，转写回来时截图/前台已就绪
    setTrayBusy(true, '识别语音');
    let text = '';
    let err = '';
    try {
      const [asrText, asrErr] = await transcribe(dataUrl);
      text = asrText || '';
      err = asrErr || '';
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
    } finally {
      setTrayBusy(false);
    }
    setIslandVoice(text ? 'thinking' : 'off', text ? text.slice(0, 20) : '');
    void stopPointerRide(); // 识别完成 = 语音回合结束：停采集（已收笔的圈不受影响）
    sendCommand({ type: 'asrResult', text: text || '' });
    fs.appendFileSync(logFile, '[asr] ' + (text ? 'OK: ' + text.slice(0, 60) : 'FAILED: ' + (err || 'unknown')) + '\n');
  });

  ipcMain.on('sprite:ready', () => {
    // 渲染进程就绪：补发一次当前附件快照，避免启动/重载后浮条缺数据
    fs.appendFileSync(logFile, '[renderer] sprite:ready\n');
    // 渲染层就绪：先把排队中的指令补发出去（~ 语音等在首帧前到达的指令不再丢失）
    markOverlayReady();
    broadcastAttachments();
    // 光标 UI 配置：主进程 env 是唯一真相，渲染层据此决定是否画辉光/是否 blank
    sendCommand({
      type: 'cursorConfig',
      enabled: isCursorTakeoverEnabled(),
      glowOnly: isCursorGlowOnly(),
    });
  });
  // 圈选 2.0：收笔 → 图片附件（预热帧裁图）；CURSORMIND_ATTACH=0 回滚旧单圈 VQA
  ipcMain.on('sprite:strokeFinish', (_e: Electron.IpcMainEvent, points: unknown) => {
    if (!Array.isArray(points)) return;
    const pts = points as Array<{ x: number; y: number }>;
    if (process.env.CURSORMIND_ATTACH === '0') {
      finishStroke(pts);
      return;
    }
    const rect = computeStrokeRect(pts);
    if (!rect) return;
    const id = attachments.addPending(rect);
    if (!id) {
      sendCommand({ type: 'bubble', text: '最多 4 张图片，先删一张再圈' });
      return;
    }
    attachments.captureAttachment(rect, id);
    clearLasso('已转附件');
  });
  // 渲染层错误上报 → 同步落盘（renderer.js 无 Node 环境，只能走 IPC）
  ipcMain.on('sprite:error', (_e: Electron.IpcMainEvent, msg: unknown) => {
    fs.appendFileSync(logFile, '[renderer] ' + String(msg) + '\n');
  });
  ipcMain.on('sprite:dismiss', () => {
    handleDismiss('dismiss');
  });

  // 自检模式：CURSORMIND_TEST=1 时启动后自动演示飞行 + 圈 + 气泡
  if (process.env.CURSORMIND_TEST === '1') {
    setTimeout(() => brain.testFly(), 2000);
  }
  // 引擎自检：CURSORMIND_DSH_TEST=1 时启动后自动跑一个 dsh headless 真任务
  // （「写个脚本」命中 code-writer + cursormind-workspace 双技能，验证注入链路）
  if (process.env.CURSORMIND_DSH_TEST === '1') {
    setTimeout(() => {
      void runDshTask('写个脚本 codex-demo.js，输出「通道验证OK」，然后运行验证。');
    }, 3000);
  }
  // 流式 TTS 自检：CURSORMIND_TTS_TEST=1 时启动后自动说一句（验证 SSE PCM + WebAudio）
  if (process.env.CURSORMIND_TTS_TEST === '1') {
    setTimeout(() => {
      try { fs.appendFileSync(logFile, '[tts-test] speak streaming\n'); } catch { /* 忽略 */ }
      speak('这是灵标流式语音的实时测试，用来确认音频块能够正常播放。');
    }, 6000);
  }
  // Agent 流式自检：CURSORMIND_AGENT_STREAM_TEST=1 时自动问一句，验证 LLM token → 逐句 TTS
  if (process.env.CURSORMIND_AGENT_STREAM_TEST === '1') {
    setTimeout(() => {
      try { fs.appendFileSync(logFile, '[agent-test] ask streaming\n'); } catch { /* 忽略 */ }
      void brain.ask('请帮我找一下当前窗口右上角的关闭按钮在哪里。');
    }, 7000);
  }
  // 视觉链路自检：CURSORMIND_VISION_TEST=1 时自动提一个指路问题（验证 vision-exp 主脑 + 本地眼睛）
  if (process.env.CURSORMIND_VISION_TEST === '1') {
    setTimeout(() => {
      void brain.ask('即时通讯在哪');
    }, 40000);
  }
  // 画圈自检：CURSORMIND_LASSO_TEST=1 时（配合 CURSORMIND_ACCEPT_INJECTED=1 + 外部注入画圈脚本）
  // 轮询 .temp/lasso-ask.txt：外部编排确认圈选激活后写入问题 → 触发圈选 VQA
  // （文件触发解耦时序：AI 工具调用间隙不可控，定时器编排会错位）
  if (process.env.CURSORMIND_LASSO_TEST === '1') {
    const askFile = path.join(__dirname, '..', '..', '.temp', 'lasso-ask.txt');
    fs.appendFileSync(logFile, '[lasso-test] 自检模式：等待 .temp/lasso-ask.txt 触发提问\n');
    const askTimer = setInterval(() => {
      try {
        if (fs.existsSync(askFile)) {
          const q = fs.readFileSync(askFile, 'utf-8').trim();
          fs.unlinkSync(askFile);
          if (q) {
            const ok = tryLasso(q);
            fs.appendFileSync(logFile, '[lasso-test] file-ask "' + q.slice(0, 20) + '" tryLasso=' + ok + '\n');
          }
        }
      } catch { /* 轮询失败忽略，下一拍重试 */ }
    }, 500);
    setTimeout(() => clearInterval(askTimer), 180_000); // 3 分钟后停止轮询
  }
  // 本地眼睛：CURSORMIND_LOCAL_EYE=1 时异步预热常驻检测服务（不阻塞启动，模型加载约 6-10s 只发生一次）
  if (localEyeEnabled()) {
    fs.appendFileSync(logFile, '[eye] 本地眼睛启用，后台预热检测服务\n');
    void ensureEyeService().then((ok) => {
      try { fs.appendFileSync(logFile, '[eye] 检测服务就绪: ' + ok + '\n'); } catch { /* 忽略 */ }
    });
  }

  // 语音短句预热：5s 后后台合成常用短确认（只写缓存不播放），首次使用也能接近零延迟
  setTimeout(() => {
    try { warmUpTtsCache(); } catch { /* 预热失败不影响主链路 */ }
    try { warmUpStream(); } catch { /* 流式预热失败不影响主链路 */ }
  }, 5000);

  // 启动预热：先拉起本地 helper；截屏预热默认关闭（CURSORMIND_WARMUP=1 才开）。
  // 原因：部分机器/GPU 状态下 desktopCapturer 启动预热会让主进程原生崩溃，
  // 应用还没出窗口就退出；首次提问时再截屏即可，代价只有一次初始化。
  setTimeout(() => {
    try { fs.appendFileSync(logFile, '[boot] warmup start\n'); } catch { /* 忽略 */ }
    prewarmHelper(); // 本地 LVM/UIA helper 懒启动预热（无模型，几十 MB）
    try { fs.appendFileSync(logFile, '[boot] prewarm helper sent\n'); } catch { /* 忽略 */ }
    if (process.env.CURSORMIND_WARMUP !== '1' || isCaptureDisabled()) {
      try { fs.appendFileSync(logFile, '[boot] warmup skipped (capture disabled or CURSORMIND_WARMUP!=1)\n'); } catch { /* 忽略 */ }
      return;
    }
    void warmupCapture().then(() => {
      try { fs.appendFileSync(logFile, '[shot] 截屏通道预热完成\n[boot] warmup done\n'); } catch { /* 忽略 */ }
    });
  }, 1500);
  fs.appendFileSync(logFile, '[boot] whenReady done\n');

  // 圈选 2.0：旧鼠标钩子方案（CURSORMIND_LASSO 环境变量 + installMouseTrail）已由
  // pointerRide 纯轮询采集替代（任务书 §2：钩子干扰普通拖动是 v1 停用根因，新方案零干扰默认启用）。
  // uninstallMouseTrail 保留在 will-quit：防旧配置机器上钩子残留。

  // 截图预热：启动即空跑一次捕获，把 GPU 通道与 JPEG 编码路径热起来（对标 heyClicky DXGI prewarm）
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  releaseCursor(); // 系统光标接管还原（正常退出路径；强杀由下次启动自愈兜底）
  uninstallMouseTrail();
  uninstallTildeHook();
  closeHelper(); // 本地轻量 helper 子进程
  closeEyeService();
  destroyBoard();
  destroyTaskStrip();
  destroyIsland();
  cancelAllBgTasks(); // 杀掉在跑的后台 dsh 进程树，不留孤儿
});
