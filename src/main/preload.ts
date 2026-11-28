import { contextBridge, ipcRenderer } from 'electron';

// 通过 contextBridge 暴露给渲染进程的窄接口
// overlay（精灵）与 panel（提问/设置 dock）共用同一份 preload
contextBridge.exposeInMainWorld('cursormind', {
  // —— 覆盖层 / 精灵 ——
  onCommand(cb: (cmd: unknown) => void): void {
    ipcRenderer.on('sprite:command', (_e, cmd) => cb(cmd));
  },
  ready(): void {
    ipcRenderer.send('sprite:ready');
  },
  /** 全局鼠标位置（主进程 60Hz 推送，用于惯性跟随） */
  onCursor(cb: (p: { x: number; y: number }) => void): void {
    ipcRenderer.on('cursor', (_e, p) => cb(p));
  },
  /** 光标动效接管：藏系统光标（overlay 画箭头+流光） */
  cursorBlank(): void {
    ipcRenderer.send('cursor:blank');
  },
  /** 光标动效结束：切回静态蓝箭头（系统级保底） */
  cursorImage(): void {
    ipcRenderer.send('cursor:image');
  },
  /** 语音胶囊态识别完成后提交问题（走 Agent 链路） */
  submitVoice(text: string): void {
    ipcRenderer.send('sprite:voice', text);
  },
  /** 录音数据送主进程识别（百炼 qwen3-asr-flash） */
  sendAsrAudio(dataUrl: string): void {
    ipcRenderer.send('sprite:asr', dataUrl);
  },
  /** 圈选 2.0：dwell 收笔成功 → 主进程暂存轨迹（提问时才合成带墨截图） */
  strokeFinish(points: Array<{ x: number; y: number }>): void {
    ipcRenderer.send('sprite:strokeFinish', points);
  },
  /** pointerRideStop 已结算完（可能补发最后一次 strokeFinish）后回 ack */
  pointerRideStopped(): void {
    ipcRenderer.send('sprite:rideStopped');
  },
  /** 实时截图兜底：overlay 已隐藏并完成一帧合成 */
  captureReady(): void {
    ipcRenderer.send('sprite:captureReady');
  },

  // —— 提问/设置 dock ——
  onPanelOpen(cb: () => void): void {
    ipcRenderer.on('panel:open', () => cb());
  },
  /** 长按 ~ 直达打字：直接展开提问输入框 */
  onPanelSearch(cb: () => void): void {
    ipcRenderer.on('panel:search', () => cb());
  },
  /** 托盘右键菜单「设置」：展开设置面板 */
  onPanelSettings(cb: () => void): void {
    ipcRenderer.on('panel:settings', () => cb());
  },
  /** 面板收回动画完成：请求主进程隐藏窗口（dock 已删，无常驻形态） */
  requestHide(): void {
    ipcRenderer.send('panel:request-hide');
  },
  onPanelReply(cb: (text: string) => void): void {
    ipcRenderer.on('panel:reply', (_e, text) => cb(text));
  },
  onPanelCollapse(cb: () => void): void {
    ipcRenderer.on('panel:collapse', () => cb());
  },
  onPanelMeta(cb: (meta: string) => void): void {
    ipcRenderer.on('panel:meta', (_e, meta) => cb(meta));
  },
  /** 图片附件快照（JSON 字符串；主进程全量推送） */
  onPanelAttachments(cb: (json: string) => void): void {
    ipcRenderer.on('panel:attachments', (_e, json) => cb(json));
  },
  /** 面板打开/加载时主动拉一次当前附件快照 */
  getAttachments(): Promise<string> {
    return ipcRenderer.invoke('panel:attachments-get');
  },
  removeAttachment(id: string): void {
    ipcRenderer.send('panel:attachment-remove', id);
  },
  /** 打开本地文件选择器（返回加入/拒绝数量） */
  pickImage(): Promise<{ ok: boolean; added?: number; rejected?: number; reason?: string }> {
    return ipcRenderer.invoke('panel:pick-image');
  },
  /** 实时截图兜底：临时隐藏输入卡 */
  onPanelCaptureMode(cb: (on: boolean) => void): void {
    ipcRenderer.on('panel:capture-mode', (_e, on) => cb(on));
  },
  panelCaptureReady(): void {
    ipcRenderer.send('panel:captureReady');
  },
  submitQuestion(text: string): void {
    ipcRenderer.send('panel:question', text);
  },
  resetConversation(): void {
    ipcRenderer.send('panel:reset');
  },
  testFly(): void {
    ipcRenderer.send('panel:test');
  },
  /** 语音开关（设置面板） */
  setVoice(on: boolean): void {
    ipcRenderer.send('panel:voice', on);
  },
  /** 接收主进程推送的 TTS 音频并播放 */
  onPanelAudio(cb: (src: string) => void): void {
    ipcRenderer.on('panel:audio', (_e, src) => cb(src));
  },
  /** 流式 PCM 开始（新一轮 TTS 的起始标记） */
  onPanelAudioPcmStart(cb: (data: { id: string; sampleRate: number }) => void): void {
    ipcRenderer.on('panel:audio-pcm-start', (_e, data) => cb(data));
  },
  /** 流式 PCM 音频块（PCM16LE 单声道） */
  onPanelAudioPcm(cb: (data: { id: string; pcm: Uint8Array; sampleRate: number }) => void): void {
    ipcRenderer.on('panel:audio-pcm', (_e, data) => cb(data));
  },
  /** 流式 PCM 发送结束（播放队列排空后回 audioEnded） */
  onPanelAudioPcmEnd(cb: (data: { id: string }) => void): void {
    ipcRenderer.on('panel:audio-pcm-end', (_e, data) => cb(data));
  },
  /** 立即停止当前语音并清空队列（新一轮提问 / Ctrl+Alt+N / Esc） */
  onPanelAudioStop(cb: () => void): void {
    ipcRenderer.on('panel:audio-stop', () => cb());
  },
  /** 音频真正开始播放：主进程据此记录端到端首声延迟 */
  audioStarted(): void {
    ipcRenderer.send('panel:audio-started');
  },
  /** 音频队列播完：主进程复位“正在播报”状态 */
  audioEnded(): void {
    ipcRenderer.send('panel:audio-ended');
  },
  /** 音频诊断（WebAudio 状态 / PCM 能量），写主进程日志 */
  audioDebug(msg: string): void {
    ipcRenderer.send('panel:audio-debug', msg);
  },
  /** 透明区域穿透切换（旧通道；新逻辑由主进程按光标位置判定） */
  setIgnore(v: boolean): void {
    ipcRenderer.send('panel:set-ignore', v);
  },
  /** 上报当前可见卡片矩形（窗口内坐标），主进程据此决定接收点击还是穿透 */
  setHitRects(rects: Array<{ x: number; y: number; width: number; height: number }>): void {
    ipcRenderer.send('panel:hit-rects', rects);
  },
  /** 拖动对话栏：offset 是 pointerdown 时鼠标相对窗口内容的偏移 */
  panelDrag(offset: { x: number; y: number }): void {
    ipcRenderer.send('panel:drag', offset);
  },
  panelDragEnd(): void {
    ipcRenderer.send('panel:drag-end');
  },

  // —— 文字操作卡片 ——
  onTextCard(cb: (data: string) => void): void {
    ipcRenderer.on('textcard:show', (_e, data) => cb(data));
  },
  onTextCardHide(cb: () => void): void {
    ipcRenderer.on('textcard:hide', () => cb());
  },
  textCardReplace(): void {
    ipcRenderer.send('textcard:replace');
  },
  textCardCancel(): void {
    ipcRenderer.send('textcard:cancel');
  },
  /** 划选自动替换开关（设置面板） */
  setAutoReplace(on: boolean): void {
    ipcRenderer.send('panel:auto-replace', on);
  },
  /** 灵标球可见性开关（设置面板；隐藏 = 只关跟随球，功能链路保留） */
  setOrbVisible(on: boolean): void {
    ipcRenderer.send('panel:orb-visible', on);
  },
  /** 语音热词表（设置面板，逗号分隔字符串） */
  setHotwords(words: string): void {
    ipcRenderer.send('panel:hotwords', words);
  },

  // —— 通用 ——
  dismiss(): void {
    ipcRenderer.send('sprite:dismiss');
  },
  /** 渲染层错误上报（主进程写日志，用于诊断） */
  reportError(msg: string): void {
    ipcRenderer.send('sprite:error', String(msg).slice(0, 4000));
  },

  // —— 灵标看板（便签）——
  onBoardData(cb: (data: unknown) => void): void {
    ipcRenderer.on('board:data', (_e, data) => cb(data));
  },
  onBoardSynced(cb: (data: unknown) => void): void {
    ipcRenderer.on('board:synced', (_e, data) => cb(data));
  },
  onBoardState(cb: (s: { docked?: boolean; expanded?: boolean }) => void): void {
    ipcRenderer.on('board:state', (_e, s) => cb(s));
  },
  boardLoad(): void {
    ipcRenderer.send('board:load');
  },
  boardSave(tasks: unknown): void {
    ipcRenderer.send('board:save', tasks);
  },
  boardDrag(offset: { x: number; y: number }): void {
    ipcRenderer.send('board:drag', offset);
  },
  boardDrop(): void {
    ipcRenderer.send('board:drop');
  },
  boardExpand(): void {
    ipcRenderer.send('board:expand');
  },
  boardCollapse(): void {
    ipcRenderer.send('board:collapse');
  },
  boardHide(): void {
    ipcRenderer.send('board:hide');
  },

  // —— 顶部灵动岛（后台任务控制台 + 语音态）——
  onIslandData(cb: (json: string) => void): void {
    ipcRenderer.on('island:data', (_e, json) => cb(json));
  },
  onIslandCursor(cb: (inside: boolean) => void): void {
    ipcRenderer.on('island:cursor', (_e, inside) => cb(inside));
  },
  onIslandOpen(cb: () => void): void {
    ipcRenderer.on('island:open', () => cb());
  },
  onIslandCollapse(cb: () => void): void {
    ipcRenderer.on('island:collapse', () => cb());
  },
  onIslandBlur(cb: () => void): void {
    ipcRenderer.on('island:blur', () => cb());
  },
  islandLoad(): void {
    ipcRenderer.send('island:load');
  },
  islandReady(): void {
    ipcRenderer.send('island:ready');
  },
  islandBounds(rect: { x: number; y: number; width: number; height: number }): void {
    ipcRenderer.send('island:bounds', rect);
  },
  islandEngage(): void {
    ipcRenderer.send('island:engage');
  },
  islandCancel(id: string): void {
    ipcRenderer.send('island:cancel', id);
  },
  islandView(id: string): void {
    ipcRenderer.send('island:view', id);
  },
  islandRemove(id: string): void {
    ipcRenderer.send('island:remove', id);
  },
  islandClearFinished(): void {
    ipcRenderer.send('island:clear-finished');
  },
  islandHide(): void {
    ipcRenderer.send('island:hide');
  },
  islandOpenPanel(): void {
    ipcRenderer.send('island:open-panel');
  },
  islandOpenSettings(): void {
    ipcRenderer.send('island:open-settings');
  },

  // —— 后台任务条（多 Agent 作业小提示）——
  onTaskData(cb: (json: string, expandedJson: string) => void): void {
    ipcRenderer.on('taskstrip:data', (_e, json, expandedJson) => cb(json, expandedJson));
  },
  taskstripLoad(): void {
    ipcRenderer.send('taskstrip:load');
  },
  taskstripExpandToggle(): void {
    ipcRenderer.send('taskstrip:expand');
  },
  taskstripCancel(id: string): void {
    ipcRenderer.send('taskstrip:cancel', id);
  },
  taskstripView(id: string): void {
    ipcRenderer.send('taskstrip:view', id);
  },
  taskstripRemove(id: string): void {
    ipcRenderer.send('taskstrip:remove', id);
  },
  taskstripClearDone(): void {
    ipcRenderer.send('taskstrip:clear-done');
  },

  // —— MCP（飞书）——
  onMcpData(cb: (cfg: { enabled: boolean; feishu: { token: string; tools: string } }) => void): void {
    ipcRenderer.on('mcp:data', (_e, cfg) => cb(cfg));
  },
  mcpGet(): void {
    ipcRenderer.send('mcp:get');
  },
  mcpSave(partial: unknown): void {
    ipcRenderer.send('mcp:save', partial);
  },
  /** 复制文本到剪贴板（MCP 安装命令等） */
  copyText(text: string): void {
    ipcRenderer.send('app:copy', text);
  },
  /** MCP 配置文件路径（设置面板排查用） */
  mcpPath(): Promise<string> {
    return ipcRenderer.invoke('mcp:path');
  },

  // —— 技能（SKILL）开关 ——
  /** 技能清单（含描述/关键词/启用态），设置面板渲染用 */
  listSkills(): Promise<Array<{ dir: string; name: string; description: string; keywords: string; enabled: boolean; bodyChars: number }>> {
    return ipcRenderer.invoke('skills:list');
  },
  /** 开关一个技能，返回刷新后的清单（下一次任务即生效，无需重启） */
  setSkillEnabled(dir: string, enabled: boolean): Promise<Array<{ dir: string; name: string; description: string; keywords: string; enabled: boolean; bodyChars: number }>> {
    return ipcRenderer.invoke('skills:set-enabled', dir, enabled);
  },
  /** 打开 skills 目录（资源管理器） */
  openSkillsDir(): Promise<string> {
    return ipcRenderer.invoke('skills:open-dir');
  },
});
