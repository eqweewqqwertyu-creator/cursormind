(function () {
  const searchPanel = document.getElementById('searchPanel');
  const settingsPanel = document.getElementById('settingsPanel');
  const q = document.getElementById('q');
  const reply = document.getElementById('reply');
  const reset = document.getElementById('reset');
  const attachRow = document.getElementById('attachRow');
  const addBtn = document.getElementById('addBtn');
  const api = window.cursormind;
  if (!api) return;

  // 图片附件视图状态（主进程是唯一权威，这里只渲染快照）
  let attachItems = [];
  let pendingResize = false;
  let picking = false;
  let captureTimer = 0;
  const ATTACH_ROW_H = 74; // 64 缩略图 + 10 顶部 padding

  // ================= MorphEngine：高阻尼弹簧（fluid morph） =================
  // 过阻尼弹簧积分器：快速起步 → 长尾缓慢沉降，无回弹振荡（高阻尼特征）。
  // 同一进度 t 驱动 width/height/radius/x 四个属性，幂次微差产生"流体错位感"。
  const PANEL_W = 540; // 搜索面板展开宽度
  const PANEL_R = 16;  // 展开圆角（单舞台卡片：16px）
  const SETTINGS_W = 480; // 设置面板展开宽度（调大；高度内容自适应）
  // 打字模式（Gemini 式）：横向小卡贴鼠标右下——只剩可拖动的输入行（无预设问题排）
  const COMPACT_W = 460;
  const COMPACT_H = 74; // askrow：34 内容 + 12×2 padding + 8×2 margin

  function createMorph(el) {
    let raf = 0;
    let cur = null; // { w, h, r, x } 当前几何
    let t = 1, v = 0;
    let last = 0;
    let startAt = 0;
    // 过阻尼参数：k=210 c=30（ζ≈1.4~1.7），快起慢贴无振荡
    const K = 210, C = 30;
    let onDone = null;
    let from = null, to = null;

    function apply() {
      el.style.width = cur.w.toFixed(1) + 'px';
      el.style.height = cur.h.toFixed(1) + 'px';
      el.style.borderRadius = cur.r.toFixed(1) + 'px';
      // x = 面板中心相对舞台中心的偏移
      el.style.transform = 'translateX(calc(-50% + ' + cur.x.toFixed(1) + 'px))';
    }

    function lerp(a, b, k) { return a + (b - a) * k; }

    function settleNow() {
      t = 1; v = 0;
      cur = { ...to };
      apply();
      raf = 0;
      if (onDone) { const cb = onDone; onDone = null; cb(); }
    }

    function frame(now) {
      const dt = Math.min(0.05, (now - last) / 1000 || 0.016);
      last = now;
      const F = K * (1 - t) - C * v;
      v += F * dt;
      t += v * dt;
      if (t > 1) { t = 1; v = 0; }
      // 尺寸先动、圆角慢半拍 → 流体层次
      const kSize = Math.pow(Math.max(0, t), 0.9);
      const kRadius = Math.pow(Math.max(0, t), 1.35);
      const kX = Math.pow(Math.max(0, t), 1.1);
      cur.w = lerp(from.w, to.w, kSize);
      cur.h = lerp(from.h, to.h, kSize * 0.98);
      cur.r = lerp(from.r, to.r, kRadius);
      cur.x = lerp(from.x, to.x, kX);
      apply();
      const settled = (1 - t) < 0.001 && Math.abs(v) < 0.02;
      const timedOut = now - startAt > 900; // 兜底：超时强制落定（防回调悬挂）
      if (settled || timedOut) {
        settleNow();
        return;
      }
      raf = requestAnimationFrame(frame);
    }

    return {
      go(fromGeo, toGeo, done) {
        from = { ...fromGeo };
        to = { ...toGeo };
        cur = { ...fromGeo };
        t = 0; v = 1.6; // 初速冲量：一点"弹出"的启动感
        last = performance.now();
        startAt = performance.now();
        onDone = done || null;
        if (raf) cancelAnimationFrame(raf);
        raf = requestAnimationFrame(frame);
      },
      stop() {
        if (raf) { cancelAnimationFrame(raf); raf = 0; }
        onDone = null;
      },
      get current() { return cur; },
    };
  }

  // ================= 状态机：hidden / search / settings =================
  // dock 栏已删除：面板从底部中央小圆点 morph 展开，收回后窗口隐藏（「不用时窗口不存在」）
  let mode = 'hidden';
  const searchMorph = createMorph(searchPanel);
  const settingsMorph = createMorph(settingsPanel);

  /** morph 起点几何：底部中央 56px 小圆点（dock 删除前的圆钮位置） */
  const DOCK_GEO = { w: 56, h: 56, r: 28, x: 0 };

  /** 量出面板目标高度（内容自适应，隐形测量） */
  function measurePanelH(panel, width) {
    const prev = panel.style.cssText;
    panel.style.visibility = 'hidden';
    panel.style.width = (width || PANEL_W) + 'px';
    panel.style.height = 'auto';
    panel.style.borderRadius = PANEL_R + 'px';
    panel.style.transform = 'translateX(-50%)';
    const h = panel.scrollHeight;
    panel.style.cssText = prev;
    // 窗口固定 760 高：内容不能无限长，超出交给 #reply 内部滚动
    return Math.min(700, Math.max(h, 92));
  }

  // ================= 图片附件行 =================
  function renderAttachRow() {
    if (!attachRow) return;
    attachRow.textContent = '';
    for (const a of attachItems) {
      const wrap = document.createElement('div');
      wrap.className = 'att' + (a.status === 'pending' ? ' pending' : '');
      wrap.setAttribute('data-id', a.id);
      if (a.status !== 'pending' && a.thumbDataUrl) {
        const img = document.createElement('img');
        img.src = a.thumbDataUrl;
        img.alt = '';
        wrap.appendChild(img);
      }
      const x = document.createElement('button');
      x.className = 'att-x hit';
      x.setAttribute('data-id', a.id);
      x.setAttribute('title', '移除');
      x.innerHTML = '<svg viewBox="0 0 16 16"><line x1="4" y1="4" x2="12" y2="12"/><line x1="12" y1="4" x2="4" y2="12"/></svg>';
      wrap.appendChild(x);
      attachRow.appendChild(wrap);
    }
    attachRow.classList.toggle('show', attachItems.length > 0);
    attachRow.setAttribute('aria-hidden', attachItems.length ? 'false' : 'true');
  }

  function applyAttachments(json) {
    let list = [];
    try { list = JSON.parse(json); } catch (err) { list = []; }
    attachItems = Array.isArray(list) ? list : [];
    renderAttachRow();
    relayoutSearch();
  }

  function pullAttachments() {
    if (!api.getAttachments) return;
    api.getAttachments().then(applyAttachments).catch(() => {});
  }

  function relayoutSearch() {
    if (mode !== 'search') return;
    if (!searchPanel.classList.contains('landed')) { pendingResize = true; return; }
    const compact = searchPanel.classList.contains('compact');
    const w = compact ? COMPACT_W : PANEL_W;
    const h = compact
      ? COMPACT_H + (attachItems.length ? ATTACH_ROW_H : 0)
      : measurePanelH(searchPanel);
    const cur = searchMorph.current || DOCK_GEO;
    if (Math.abs(cur.w - w) < 0.5 && Math.abs(cur.h - h) < 0.5) { reportHitRects(true); return; }
    searchMorph.go({ w: cur.w, h: cur.h, r: cur.r, x: cur.x }, { w, h, r: PANEL_R, x: 0 }, function () {
      reportHitRects(true);
    });
  }

  // 实时截图兜底：把面板内容临时透明（不 display:none，避免焦点/白条问题）
  function setCaptureHidden(on) {
    const stage = document.getElementById('stage');
    if (!stage) return;
    stage.style.opacity = on ? '0' : '';
    if (on) {
      clearTimeout(captureTimer);
      captureTimer = setTimeout(() => { stage.style.opacity = ''; }, 1500);
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (api.panelCaptureReady) api.panelCaptureReady();
      }));
    }
  }
  if (api.onPanelCaptureMode) api.onPanelCaptureMode(setCaptureHidden);

  if (api.onPanelAttachments) api.onPanelAttachments(applyAttachments);
  if (attachRow) {
    attachRow.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('.att-x') : null;
      if (!btn) return;
      e.stopPropagation();
      const id = btn.getAttribute('data-id');
      if (id && api.removeAttachment) api.removeAttachment(id);
    });
  }
  if (addBtn) {
    addBtn.addEventListener('click', () => {
      if (attachItems.length >= 4) { q.focus(); return; }
      if (picking || !api.pickImage) return;
      picking = true;
      api.pickImage().then(() => {
        picking = false;
        q.focus();
      }).catch(() => {
        picking = false;
        q.focus();
      });
    });
  }

  function openSearch(autoFocus) {
    if (mode === 'search') {
      if (autoFocus) q.focus();
      return;
    }
    closeOther('search');
    mode = 'search';
    searchPanel.classList.add('visible');
    searchPanel.classList.remove('landed');
    // 打字直达（autoFocus=true）→ Gemini 式紧凑小卡（贴鼠标右下）；回复拉回（false）→ 大卡
    const compact = autoFocus === true;
    searchPanel.classList.toggle('compact', compact);
    const compactH = COMPACT_H + (attachItems.length ? ATTACH_ROW_H : 0);
    const from = DOCK_GEO;
    const to = compact
      ? { w: COMPACT_W, h: compactH, r: PANEL_R, x: 0 }
      : { w: PANEL_W, h: measurePanelH(searchPanel), r: PANEL_R, x: 0 };
    searchMorph.go(from, to, () => {
      searchPanel.classList.add('landed');
      if (pendingResize) {
        pendingResize = false;
        relayoutSearch();
      }
      reportHitRects(true);
      if (autoFocus !== false) q.focus();
    });
  }

  function openSettings() {
    if (mode === 'settings') return;
    closeOther('settings');
    mode = 'settings';
    settingsPanel.classList.add('visible');
    settingsPanel.classList.remove('landed');
    if (api.mcpGet) api.mcpGet(); // 打开设置时拉 MCP 配置（开关/token 回显）
    loadSkillsList(); // 打开设置时拉技能清单（含启用态回显）
    const from = DOCK_GEO;
    // 设置面板展开到至少 700 高（不只看内容，保证面板本身大气、内容完整平铺）
    const to = { w: SETTINGS_W, h: Math.max(measurePanelH(settingsPanel, SETTINGS_W), 700), r: PANEL_R, x: 0 };
    settingsMorph.go(from, to, () => {
      settingsPanel.classList.add('landed');
      reportHitRects(true);
    });
  }

  function closePanel() {
    const panel = mode === 'search' ? searchPanel : mode === 'settings' ? settingsPanel : null;
    if (!panel) return;
    const morph = mode === 'search' ? searchMorph : settingsMorph;
    const cur = morph.current || DOCK_GEO;
    panel.classList.remove('landed');
    morph.go({ w: cur.w, h: cur.h, r: cur.r, x: cur.x }, DOCK_GEO, () => {
      panel.classList.remove('visible');
      reportHitRects(true);
      // 收回后窗口直接隐藏（dock 已删，没有常驻形态）
      if (api.requestHide) api.requestHide();
      q.blur();
    });
    mode = 'hidden';
  }

  function closeOther(next) {
    if (next === 'search') {
      settingsMorph.stop();
      settingsPanel.classList.remove('visible', 'landed');
    } else {
      searchMorph.stop();
      searchPanel.classList.remove('visible', 'landed');
    }
  }

  // ================= 交互绑定 =================
  // 设置面板右上角关闭钮（dock 删除后的独立关闭途径）
  const btnCloseSettings = document.getElementById('btnCloseSettings');
  if (btnCloseSettings) btnCloseSettings.addEventListener('click', () => closePanel());
  // 面板空白处双击收起
  searchPanel.addEventListener('dblclick', (e) => { if (e.target === searchPanel) closePanel(); });
  settingsPanel.addEventListener('dblclick', (e) => { if (e.target === settingsPanel) closePanel(); });

  function doReset() {
    if (api.resetConversation) api.resetConversation();
    reply.classList.remove('show');
    reply.textContent = '';
    q.value = '';
    attachItems = [];
    renderAttachRow();
    relayoutSearch();
    q.focus();
  }
  if (reset) reset.addEventListener('click', doReset);
  const btnResetConv = document.getElementById('btnResetConv');
  if (btnResetConv) btnResetConv.addEventListener('click', doReset);
  const btnTestFly = document.getElementById('btnTestFly');
  if (btnTestFly && api.testFly) btnTestFly.addEventListener('click', () => api.testFly());

  // ================= 语音：听写（搜索行内麦克风）+ 播报（主进程 TTS） =================
  // dock 麦克风已随 dock 删除；此处的 Web Speech 听写仅剩行内入口（国内网络不可用，实际语音走 ~ 键胶囊链路）
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const micInline = document.getElementById('micInline');
  let rec = null;
  let recActive = false;
  let finalTranscript = '';

  function supported() { return !!SR; }

  /** 开始听写：持续模式（可多次暂停续录），Esc/再按停止并提交 */
  function startListen() {
    if (!supported()) { q.placeholder = '此浏览器不支持语音识别'; return; }
    if (recActive) { stopListen(); return; }
    rec = new SR();
    rec.lang = 'zh-CN';
    rec.continuous = true;
    rec.interimResults = true;
    finalTranscript = '';
    recActive = true;
    micInline.classList.add('rec');
    q.classList.add('listening');
    q.placeholder = '在听…说完按麦克风提交';

    rec.onresult = function (e) {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) finalTranscript += r[0].transcript;
        else interim += r[0].transcript;
      }
      q.value = (finalTranscript + interim).trim();
    };
    rec.onerror = function (e) {
      if (e.error !== 'no-speech' && e.error !== 'aborted') {
        q.placeholder = '语音识别出错：' + e.error;
      }
      cleanup();
    };
    rec.onend = function () {
      // continuous 模式自动断开（静音超时）→ 若仍在录音态就重启续录
      if (recActive && supported()) {
        try { rec.start(); } catch (err) { cleanup(); }
      }
    };
    try { rec.start(); } catch (err) { cleanup(); }
  }

  function stopListen() {
    if (!recActive) return;
    recActive = false;
    const text = q.value.trim();
    if (rec) { try { rec.stop(); } catch (err) {} }
    cleanup();
    if (text || attachItems.length > 0) {
      api.submitQuestion(text);
      q.value = '';
      reply.classList.remove('show');
      reply.textContent = '';
    }
  }

  function cleanup() {
    micInline.classList.remove('rec');
    q.classList.remove('listening');
    q.placeholder = '问一句，比如「微信设置在哪」';
  }

  // 搜索行内麦克风：点击开始/停止
  if (micInline) {
    micInline.addEventListener('click', () => startListen());
  }

  // 发送按钮（打字模式）：点击即提交
  function askNow(text) {
    const t = String(text || '').trim();
    if (!t && attachItems.length === 0) return;
    api.submitQuestion(t);
    q.value = '';
    reply.classList.remove('show');
    reply.textContent = '';
  }
  const btnSend = document.getElementById('btnSend');
  if (btnSend) btnSend.addEventListener('click', () => askNow(q.value));

  // ================= 对话栏拖动（把手） =================
  // 与 board 同款：pointerdown 固定相对窗口的偏移，pointermove 让主进程按
  // 光标位置 - offset 移动窗口；pointer capture 保证拖出窗口后事件仍回来。
  const dragHandle = document.getElementById('dragHandle');
  let dragging = false;
  let dragOffset = null;
  if (dragHandle && api.panelDrag) {
    dragHandle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      dragging = true;
      dragOffset = { x: e.clientX, y: e.clientY };
      dragHandle.classList.add('dragging');
      try { dragHandle.setPointerCapture(e.pointerId); } catch (_) { /* 忽略 */ }
    });
    dragHandle.addEventListener('pointermove', (e) => {
      if (!dragging || !dragOffset) return;
      api.panelDrag(dragOffset);
    });
    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      dragOffset = null;
      dragHandle.classList.remove('dragging');
      if (api.panelDragEnd) api.panelDragEnd();
    };
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);
    window.addEventListener('blur', endDrag);
  }

  // 语音播报开关（设置面板）→ 主进程 TTS 开关
  const chkVoice = document.getElementById('chkVoice');
  if (chkVoice && api.setVoice) {
    chkVoice.addEventListener('change', () => api.setVoice(chkVoice.checked));
  }

  // 灵标球可见性开关（设置面板）→ 主进程 setOrbVisible（隐藏跟随球，功能链路保留）
  const chkOrb = document.getElementById('chkOrb');
  if (chkOrb && api.setOrbVisible) {
    chkOrb.addEventListener('change', () => api.setOrbVisible(chkOrb.checked));
  }

  // ================= MCP 能力开关（统一列表） =================
  const chkMcpMaster = document.getElementById('chkMcpMaster');
  const mcpSummary = document.getElementById('mcpSummary');
  const mcpList = document.getElementById('mcpList');
  const mcpEditor = document.getElementById('mcpEditor');
  const mcpEditorTitle = document.getElementById('mcpEditorTitle');
  const mcpName = document.getElementById('mcpName');
  const mcpServerName = document.getElementById('mcpServerName');
  const mcpTransport = document.getElementById('mcpTransport');
  const mcpCommand = document.getElementById('mcpCommand');
  const mcpArgs = document.getElementById('mcpArgs');
  const mcpEnv = document.getElementById('mcpEnv');
  const mcpUrl = document.getElementById('mcpUrl');
  const mcpToken = document.getElementById('mcpToken');
  const mcpTools = document.getElementById('mcpTools');
  const mcpServerEnabled = document.getElementById('mcpServerEnabled');
  const mcpDelete = document.getElementById('mcpDelete');
  const mcpSaveBtn = document.getElementById('mcpSave');
  const mcpCancel = document.getElementById('mcpCancel');
  const mcpEditorClose = document.getElementById('mcpEditorClose');
  const btnMcpAdd = document.getElementById('btnMcpAdd');
  const btnMcpInstall = document.getElementById('btnMcpInstall');
  const mcpStdioFields = document.getElementById('mcpStdioFields');
  const mcpHttpFields = document.getElementById('mcpHttpFields');
  const mcpTpls = document.getElementById('mcpTpls');

  let mcpState = { enabled: false, servers: [] };
  let mcpEditingId = null;
  /** 编辑器不显示的字段（模板带入或原配置保留，如 toolTimeoutMs） */
  let mcpEditingExtra = {};

  const MCP_TEMPLATES = {
    feishu: {
      name: '飞书', serverName: 'feishu', transport: 'streamable-http',
      url: 'https://mcp.feishu.cn/mcp', tools: 'fetch-doc,search-doc,create-doc,update-doc,list-docs',
      note: '飞书云文档：搜索/创建/更新文档',
    },
    blender: {
      name: 'Blender', serverName: 'blender', transport: 'stdio',
      command: 'uvx', args: ['blender-mcp'],
      // 建模/AI 生成（Hyper3D、Poly Haven）单次调用常超过 2 分钟
      toolTimeoutMs: 600000,
      note: '需 uvx（uv）+ blender-mcp 插件；Blender 侧栏点 Start MCP Server',
    },
    playwright: {
      name: '浏览器', serverName: 'browser', transport: 'stdio',
      command: 'npx', args: ['-y', '@playwright/mcp@latest'], note: 'Playwright MCP（需 Node）',
    },
    filesystem: {
      name: '文件系统', serverName: 'fs', transport: 'stdio',
      command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem'],
      note: '在参数里补一个允许访问的目录',
    },
    github: {
      name: 'GitHub', serverName: 'github', transport: 'stdio',
      command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'],
      env: { GITHUB_TOKEN: '' }, note: '环境变量填 GITHUB_TOKEN',
    },
    notion: {
      name: 'Notion', serverName: 'notion', transport: 'stdio',
      command: 'npx', args: ['-y', '@notionhq/notion-mcp-server'],
      env: { NOTION_API_TOKEN: '' }, note: '环境变量填 NOTION_API_TOKEN',
    },
    figma: {
      name: 'Figma', serverName: 'figma', transport: 'streamable-http',
      url: 'http://127.0.0.1:3845/mcp', note: 'Figma Dev Mode MCP 本地服务',
    },
  };

  function renderMcp() {
    if (!mcpList || !mcpSummary) return;
    if (chkMcpMaster) chkMcpMaster.checked = !!mcpState.enabled;
    const list = Array.isArray(mcpState.servers) ? mcpState.servers : [];
    const active = list.filter((s) => s && s.enabled).length;
    mcpSummary.textContent = (mcpState.enabled ? '总开关已开' : '总开关已关') + ' · 已启用 ' + active + ' / ' + list.length;
    mcpList.textContent = '';
    if (list.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'mcp-empty';
      empty.textContent = '还没有 MCP，点下面的模板或「添加 MCP」';
      mcpList.appendChild(empty);
      return;
    }
    for (const s of list) {
      if (!s) continue;
      const row = document.createElement('div');
      row.className = 'mcp-row' + ((mcpState.enabled && s.enabled) ? '' : ' off');

      const name = document.createElement('div');
      name.className = 'mcp-name';
      const title = document.createElement('div');
      title.className = 'mcp-row-title';
      title.textContent = s.name || s.serverName || 'MCP';
      const meta = document.createElement('div');
      meta.className = 'mcp-meta';
      meta.textContent = (s.transport === 'stdio' ? 'stdio · ' + (s.command || '') : 'HTTP · ' + (s.url || '')) +
        ' · mcp__' + (s.serverName || '') + '__*';
      name.appendChild(title);
      name.appendChild(meta);

      const badge = document.createElement('span');
      badge.className = 'mcp-badge';
      badge.textContent = s.transport === 'stdio' ? 'stdio' : 'HTTP';

      const sw = document.createElement('label');
      sw.className = 'switch hit';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = !!s.enabled;
      cb.setAttribute('data-id', s.id);
      const slider = document.createElement('span');
      slider.className = 'slider';
      sw.appendChild(cb);
      sw.appendChild(slider);

      const acts = document.createElement('div');
      acts.className = 'mcp-row-actions';
      const edit = document.createElement('button');
      edit.className = 'icon-btn hit';
      edit.title = '编辑';
      edit.setAttribute('data-act', 'edit');
      edit.setAttribute('data-id', s.id);
      edit.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 20h4L18 10l-4-4L4 16v4Z"/><path d="M14 6l4 4"/></svg>';
      const del = document.createElement('button');
      del.className = 'icon-btn hit';
      del.title = '删除';
      del.setAttribute('data-act', 'delete');
      del.setAttribute('data-id', s.id);
      del.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M6 7l1 13h10l1-13"/></svg>';
      acts.appendChild(edit);
      acts.appendChild(del);

      row.appendChild(name);
      row.appendChild(badge);
      row.appendChild(sw);
      row.appendChild(acts);
      mcpList.appendChild(row);
    }
  }

  function saveMcpState() {
    if (api.mcpSave) api.mcpSave({ enabled: !!mcpState.enabled, servers: mcpState.servers });
    renderMcp();
  }

  function mcpFieldValue(s) {
    if (!s) return '';
    return s.token || (s.headers && (s.headers['X-Lark-MCP-TAT'] || s.headers['X-Lark-MCP-UAT'] ||
      String(s.headers.Authorization || '').replace(/^Bearer\s+/i, ''))) || '';
  }

  function toggleMcpFields() {
    if (!mcpTransport) return;
    const stdio = mcpTransport.value === 'stdio';
    if (mcpStdioFields) mcpStdioFields.style.display = stdio ? '' : 'none';
    if (mcpHttpFields) mcpHttpFields.style.display = stdio ? 'none' : '';
  }

  function openMcpEditor(server) {
    if (!mcpEditor) return;
    mcpEditingId = server && server.id ? server.id : null;
    mcpEditingExtra = server && server.toolTimeoutMs ? { toolTimeoutMs: server.toolTimeoutMs } : {};
    if (mcpEditorTitle) mcpEditorTitle.textContent = mcpEditingId ? '编辑 MCP' : '添加 MCP';
    if (mcpName) mcpName.value = (server && server.name) || '';
    if (mcpServerName) mcpServerName.value = (server && server.serverName) || '';
    if (mcpTransport) mcpTransport.value = (server && server.transport === 'stdio') ? 'stdio' : 'streamable-http';
    if (mcpCommand) mcpCommand.value = (server && server.command) || '';
    if (mcpArgs) mcpArgs.value = (server && Array.isArray(server.args)) ? server.args.join(', ') : '';
    if (mcpEnv) mcpEnv.value = (server && server.env) ? Object.entries(server.env).map(([k, v]) => k + '=' + v).join('\n') : '';
    if (mcpUrl) mcpUrl.value = (server && server.url) || '';
    if (mcpToken) mcpToken.value = mcpFieldValue(server);
    if (mcpTools) mcpTools.value = (server && server.tools) || '';
    if (mcpServerEnabled) mcpServerEnabled.checked = server ? !!server.enabled : true;
    if (mcpDelete) mcpDelete.hidden = !mcpEditingId;
    toggleMcpFields();
    mcpEditor.hidden = false;
    setTimeout(() => { if (mcpName) mcpName.focus(); }, 30);
  }

  function closeMcpEditor() {
    if (mcpEditor) mcpEditor.hidden = true;
    mcpEditingId = null;
    mcpEditingExtra = {};
  }

  function parseEnvText(text) {
    const out = {};
    for (const line of String(text || '').split(/\r?\n/)) {
      const i = line.indexOf('=');
      if (i > 0) {
        const k = line.slice(0, i).trim();
        if (k) out[k] = line.slice(i + 1).trim();
      }
    }
    return out;
  }

  function saveMcpEditor() {
    const name = mcpName ? mcpName.value.trim() : '';
    if (!name) { if (mcpName) mcpName.focus(); return; }
    if (!Array.isArray(mcpState.servers)) mcpState.servers = [];
    const transport = mcpTransport && mcpTransport.value === 'stdio' ? 'stdio' : 'streamable-http';
    const argsText = mcpArgs ? mcpArgs.value.trim() : '';
    const server = {
      name,
      serverName: mcpServerName ? mcpServerName.value.trim() : '',
      transport,
      command: mcpCommand && mcpCommand.value.trim() ? mcpCommand.value.trim() : undefined,
      args: argsText ? argsText.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
      env: mcpEnv ? parseEnvText(mcpEnv.value) : undefined,
      url: mcpUrl && mcpUrl.value.trim() ? mcpUrl.value.trim() : undefined,
      token: mcpToken && mcpToken.value.trim() ? mcpToken.value.trim() : undefined,
      tools: mcpTools && mcpTools.value.trim() ? mcpTools.value.trim() : undefined,
      enabled: mcpServerEnabled ? mcpServerEnabled.checked : true,
    };
    // 模板带入的超时（编辑器里没有输入框，直接透传保存）
    if (mcpEditingExtra.toolTimeoutMs) server.toolTimeoutMs = mcpEditingExtra.toolTimeoutMs;
    if (mcpEditingId) {
      const idx = mcpState.servers.findIndex((s) => s.id === mcpEditingId);
      if (idx >= 0) mcpState.servers[idx] = { ...mcpState.servers[idx], ...server, id: mcpEditingId };
      else mcpState.servers.push(server);
    } else {
      mcpState.servers.push(server);
    }
    saveMcpState();
    closeMcpEditor();
  }

  if (api.onMcpData) {
    api.onMcpData((cfg) => {
      mcpState = {
        enabled: !!(cfg && cfg.enabled),
        servers: (cfg && Array.isArray(cfg.servers)) ? cfg.servers : [],
      };
      renderMcp();
    });
  }
  if (chkMcpMaster) {
    chkMcpMaster.addEventListener('change', () => {
      mcpState.enabled = chkMcpMaster.checked;
      saveMcpState();
    });
  }
  if (mcpList) {
    mcpList.addEventListener('change', (e) => {
      const cb = e.target && e.target.closest ? e.target.closest('input[type=checkbox][data-id]') : null;
      if (!cb) return;
      const s = mcpState.servers.find((x) => x.id === cb.getAttribute('data-id'));
      if (!s) return;
      s.enabled = cb.checked;
      saveMcpState();
    });
    mcpList.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('button[data-act]') : null;
      if (!btn) return;
      const id = btn.getAttribute('data-id');
      const s = mcpState.servers.find((x) => x.id === id);
      if (!s) return;
      if (btn.getAttribute('data-act') === 'edit') openMcpEditor(s);
      else if (btn.getAttribute('data-act') === 'delete') {
        mcpState.servers = mcpState.servers.filter((x) => x.id !== id);
        saveMcpState();
      }
    });
  }
  if (btnMcpAdd) btnMcpAdd.addEventListener('click', () => openMcpEditor(null));
  if (mcpTpls) {
    mcpTpls.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('button[data-tpl]') : null;
      if (!btn) return;
      const tpl = MCP_TEMPLATES[btn.getAttribute('data-tpl')];
      if (!tpl) return;
      const existing = mcpState.servers.find((s) =>
        s && (s.serverName === tpl.serverName || (tpl.serverName === 'feishu' &&
          (s.id === 'feishu' || s.url === 'https://mcp.feishu.cn/mcp'))));
      if (existing) { openMcpEditor(existing); return; }
      openMcpEditor({ ...tpl, enabled: true });
    });
  }
  if (mcpTransport) mcpTransport.addEventListener('change', toggleMcpFields);
  if (mcpSaveBtn) mcpSaveBtn.addEventListener('click', saveMcpEditor);
  if (mcpCancel) mcpCancel.addEventListener('click', closeMcpEditor);
  if (mcpEditorClose) mcpEditorClose.addEventListener('click', closeMcpEditor);
  if (mcpDelete) {
    mcpDelete.addEventListener('click', () => {
      if (!mcpEditingId) return;
      mcpState.servers = mcpState.servers.filter((s) => s.id !== mcpEditingId);
      saveMcpState();
      closeMcpEditor();
    });
  }
  if (mcpEditor) {
    mcpEditor.addEventListener('click', (e) => {
      if (e.target === mcpEditor) closeMcpEditor();
    });
  }
  if (btnMcpInstall) {
    btnMcpInstall.addEventListener('click', () => {
      const flash = () => {
        const old = btnMcpInstall.textContent;
        btnMcpInstall.textContent = '已复制';
        setTimeout(() => { btnMcpInstall.textContent = old; }, 1200);
      };
      if (api.mcpPath) {
        api.mcpPath().then((p) => {
          if (p && api.copyText) api.copyText(p);
          flash();
        }).catch(() => {});
      } else if (api.copyText) {
        api.copyText('');
        flash();
      }
    });
  }

  // ================= SKILL 技能开关 =================
  const skillList = document.getElementById('skillList');
  const skillSummary = document.getElementById('skillSummary');
  const btnSkillRescan = document.getElementById('btnSkillRescan');
  const btnSkillOpenDir = document.getElementById('btnSkillOpenDir');
  const chkSkillMaster = document.getElementById('chkSkillMaster');
  let skillState = [];
  let skillMaster = true; // 总开关：关 = 全部不再注入（不逐个改写各自的开关）

  function renderSkills() {
    if (!skillList || !skillSummary) return;
    const list = Array.isArray(skillState) ? skillState : [];
    const active = list.filter((s) => s && s.enabled).length;
    skillSummary.textContent = skillMaster
      ? ('已启用 ' + active + ' / ' + list.length)
      : ('总开关已关 · 已启用 ' + active + ' / ' + list.length);
    if (chkSkillMaster) chkSkillMaster.checked = skillMaster;
    skillList.textContent = '';
    if (list.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'mcp-empty';
      empty.textContent = 'skills/ 目录里还没有技能，点「打开技能目录」放一个 SKILL.md 进去';
      skillList.appendChild(empty);
      return;
    }
    for (const s of list) {
      if (!s) continue;
      const row = document.createElement('div');
      row.className = 'mcp-row' + ((skillMaster && s.enabled) ? '' : ' off');
      row.setAttribute('data-dir', s.dir); // 行自身带 dir：点击行/开关都能定位

      const name = document.createElement('div');
      name.className = 'mcp-name';
      const title = document.createElement('div');
      title.className = 'mcp-row-title';
      title.textContent = s.name || s.dir;
      const meta = document.createElement('div');
      meta.className = 'mcp-meta';
      meta.textContent = s.description || s.keywords || '';
      meta.title = s.keywords || '';
      name.appendChild(title);
      name.appendChild(meta);

      const badge = document.createElement('span');
      badge.className = 'mcp-badge';
      badge.textContent = (s.bodyChars || 0) >= 1000
        ? Math.round(s.bodyChars / 100) / 10 + 'k 字'
        : (s.bodyChars || 0) + ' 字';

      // 开关：纯视觉 label（无 input），点击由容器 click 处理器按行 data-dir 翻转。
      // 不用 input checkbox：透明窗口的点击转发链路上 label→input 的 activation 不可靠。
      const sw = document.createElement('button');
      sw.type = 'button';
      sw.className = 'switch hit';
      sw.setAttribute('aria-checked', String(!!s.enabled));
      sw.setAttribute('data-dir', s.dir);
      sw.dataset.on = s.enabled ? '1' : '0';
      sw.title = '启用/停用 ' + (s.name || s.dir);
      const slider = document.createElement('span');
      slider.className = 'slider';
      sw.appendChild(slider);

      row.appendChild(name);
      row.appendChild(badge);
      row.appendChild(sw);
      skillList.appendChild(row);
    }
  }

  function loadSkillsList() {
    if (!api.listSkills) return;
    api.listSkills().then((list) => {
      skillState = Array.isArray(list) ? list : [];
      renderSkills();
    }).catch(() => {});
  }
  if (skillList) {
    // 点开关/点整行都能切换（事件委托到容器，按钮 type=button 零默认行为干扰）
    skillList.addEventListener('click', (e) => {
      const target = e.target && e.target.closest ? e.target.closest('.switch[data-dir]') : null;
      if (!target) return;
      const dir = target.getAttribute('data-dir');
      if (!dir || !api.setSkillEnabled) return;
      const goingOn = target.dataset.on !== '1';
      // 乐观更新视觉，失败时回滚重渲染
      target.dataset.on = goingOn ? '1' : '0';
      target.setAttribute('aria-checked', String(goingOn));
      api.setSkillEnabled(dir, goingOn).then((list) => {
        skillState = Array.isArray(list) ? list : [];
        renderSkills();
      }).catch(() => { loadSkillsList(); });
    });
  }
  if (chkSkillMaster) {
    chkSkillMaster.addEventListener('change', () => {
      skillMaster = chkSkillMaster.checked;
      renderSkills();
    });
  }
  if (btnSkillRescan) btnSkillRescan.addEventListener('click', loadSkillsList);
  if (btnSkillOpenDir && api.openSkillsDir) {
    btnSkillOpenDir.addEventListener('click', () => { api.openSkillsDir().catch(() => {}); });
  }

  // 语音热词输入（设置面板）：失焦或回车即保存
  const inHotwords = document.getElementById('inHotwords');
  if (inHotwords && api.setHotwords) {
    const commitHotwords = () => api.setHotwords(inHotwords.value);
    inHotwords.addEventListener('change', commitHotwords);
    inHotwords.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); commitHotwords(); inHotwords.blur(); }
    });
  }

  // 接收主进程 TTS 音频（URL 或流式 WAV 小块）。
  // 双 <audio> 预加载：当前块在播时把下一块塞进另一只元素，播完直接切换，减少块间停顿。
  let audioQueue = [];
  let audioPlaying = false;
  let audioEndedNotified = false;
  let audioStartedOnce = false;
  let audioActive = 0;
  const audioEls = [new Audio(), new Audio()];

  // 流式 PCM：WebAudio 按 currentTime 排程（主音量恢复后时钟正常推进）
  let pcmCtx = null;
  let pcmNext = 0;
  let pcmActive = false;
  let pcmEnded = true;
  let pcmStarted = false;
  let pcmDebugCount = 0;
  const pcmSources = new Set();

  function pcmEnsureCtx() {
    if (!pcmCtx) {
      const Ctor = window.AudioContext || window.webkitAudioContext;
      if (!Ctor) return null;
      pcmCtx = new Ctor();
    }
    if (pcmCtx.state === 'suspended') pcmCtx.resume().catch(function () {});
    return pcmCtx;
  }

  function pcm16ToFloat32(u8) {
    const samples = Math.floor(u8.byteLength / 2);
    const out = new Float32Array(samples);
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    for (let i = 0; i < samples; i++) out[i] = view.getInt16(i * 2, true) / 32768;
    return out;
  }

  function pcmMaybeFinish() {
    if (pcmSources.size > 0) return;
    pcmActive = false;
    pcmStarted = false;
    if (audioQueue.length > 0) {
      audioPlayNext();
      return;
    }
    audioNotifyEnded();
  }

  function pushPcm(data, sampleRate) {
    if (!data || !data.length) return;
    const ctx = pcmEnsureCtx();
    if (!ctx) return;
    const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
    const f32 = pcm16ToFloat32(u8);
    if (!f32.length) return;
    if (pcmDebugCount < 2 && api.audioDebug) {
      let sum = 0;
      for (let i = 0; i < f32.length; i++) sum += f32[i] * f32[i];
      api.audioDebug('pcm ctx=' + ctx.state + ' sr=' + (sampleRate || 24000) + ' bytes=' + u8.length +
        ' rms=' + Math.sqrt(sum / f32.length).toFixed(4) + ' t=' + ctx.currentTime.toFixed(2));
      pcmDebugCount++;
    }
    const rate = sampleRate || 24000;
    const buf = ctx.createBuffer(1, f32.length, rate);
    buf.copyToChannel(f32, 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    const now = ctx.currentTime;
    if (pcmNext < now + 0.12) pcmNext = now + 0.12;
    src.start(pcmNext);
    pcmNext += buf.duration;
    pcmActive = true;
    pcmEnded = false;
    audioEndedNotified = false;
    pcmSources.add(src);
    if (!pcmStarted) {
      pcmStarted = true;
      if (!audioStartedOnce) {
        audioStartedOnce = true;
        if (api.audioStarted) api.audioStarted();
      }
    }
    src.onended = function () {
      pcmSources.delete(src);
      if (pcmSources.size === 0 && pcmEnded) pcmMaybeFinish();
    };
  }

  function endPcm() {
    pcmEnded = true;
    if (pcmSources.size === 0) pcmMaybeFinish();
  }

  function stopPcm() {
    pcmSources.forEach(function (s) { try { s.stop(); } catch (_) {} });
    pcmSources.clear();
    pcmActive = false;
    pcmEnded = true;
    pcmStarted = false;
    pcmNext = pcmCtx ? pcmCtx.currentTime : 0;
  }

  function audioNotifyEnded() {
    if (audioEndedNotified) return;
    audioEndedNotified = true;
    audioStartedOnce = false;
    if (api.audioEnded) api.audioEnded();
  }

  function audioPreloadIdle() {
    const idle = audioEls[1 - audioActive];
    if (audioQueue.length) {
      const src = audioQueue[0];
      if (idle.__src !== src) {
        idle.__src = src;
        idle.src = src;
        try { idle.load(); } catch (_) {}
      }
    } else {
      idle.__src = '';
      idle.removeAttribute('src');
      try { idle.load(); } catch (_) {}
    }
  }

  function audioPlayNext() {
    if (pcmActive) return; // PCM 排程优先，URL 回退等 PCM 播完
    if (!audioQueue.length) {
      audioPlaying = false;
      audioNotifyEnded();
      return;
    }
    const el = audioEls[audioActive];
    const src = audioQueue.shift();
    el.__src = src;
    el.src = src;
    audioPlaying = true;
    audioEndedNotified = false;
    const p = el.play();
    if (p && p.catch) p.catch(function () { audioPlaying = false; });
    audioPreloadIdle();
  }

  function audioOnEnded(idx) {
    if (idx !== audioActive) return;
    if (!audioQueue.length) {
      audioPlaying = false;
      audioNotifyEnded();
      return;
    }
    // 另一只元素已预加载队列头，直接切换，避免等 src 加载
    const idle = audioEls[1 - audioActive];
    const nextSrc = audioQueue[0];
    if (idle.__src !== nextSrc) {
      idle.__src = nextSrc;
      idle.src = nextSrc;
    }
    audioActive = 1 - audioActive;
    audioQueue.shift();
    const el = audioEls[audioActive];
    audioPlaying = true;
    audioEndedNotified = false;
    try { el.currentTime = 0; } catch (_) {}
    const p = el.play();
    if (p && p.catch) p.catch(function () { audioPlaying = false; });
    audioPreloadIdle();
  }

  function stopAudio() {
    audioQueue = [];
    audioPlaying = false;
    audioStartedOnce = false;
    audioEndedNotified = true; // 主动停止不触发“播完”
    stopPcm();
    audioEls.forEach(function (el) {
      try { el.pause(); } catch (_) {}
      el.removeAttribute('src');
      try { el.load(); } catch (_) {}
      el.__src = '';
    });
    audioActive = 0;
  }

  audioEls.forEach(function (el, idx) {
    el.preload = 'auto';
    el.addEventListener('ended', function () { audioOnEnded(idx); });
    el.addEventListener('playing', function () {
      if (audioStartedOnce) return; // 一条回答可能拆成多个 WAV 包，只报首声
      audioStartedOnce = true;
      if (api.audioStarted) api.audioStarted();
    });
  });

  if (api.onPanelAudio) {
    api.onPanelAudio(function (src) {
      if (!src) return;
      audioQueue.push(src);
      if (audioQueue.length > 200) audioQueue = audioQueue.slice(-200);
      if (!audioPlaying) {
        audioPlayNext();
      } else {
        const idle = audioEls[1 - audioActive];
        if (!idle.__src) audioPreloadIdle();
      }
    });
  }
  if (api.onPanelAudioPcmStart) {
    api.onPanelAudioPcmStart(function () {
      pcmEnded = false;
      audioEndedNotified = false;
      pcmDebugCount = 0;
    });
  }
  if (api.onPanelAudioPcm) {
    api.onPanelAudioPcm(function (data) {
      if (!data || !data.pcm) return;
      pushPcm(data.pcm, data.sampleRate);
    });
  }
  if (api.onPanelAudioPcmEnd) {
    api.onPanelAudioPcmEnd(function () { endPcm(); });
  }
  if (api.onPanelAudioStop) api.onPanelAudioStop(stopAudio);

  q.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') {
      const text = q.value.trim();
      if (text || attachItems.length > 0) {
        api.submitQuestion(text);
        q.value = '';
        reply.classList.remove('show');
        reply.textContent = '';
      }
      e.preventDefault();
    } else if (e.key === 'Escape') {
      if (recActive) {
        recActive = false; // Esc 只停录音不提交
        if (rec) { try { rec.stop(); } catch (err) {} }
        cleanup();
      } else if (mode === 'search' || mode === 'settings') {
        closePanel(); // 面板态：收回并隐藏窗口
      } else {
        api.dismiss(); // 空态：退场
      }
      e.preventDefault();
    } else if (e.key.toLowerCase() === 'r' && (e.ctrlKey || e.metaKey)) {
      doReset();
      e.preventDefault();
    }
  });

  // ================= 与主进程的消息 =================
  // 召唤（Ctrl+Alt+E / 托盘左键）：dock 已删，直接展开搜索面板
  api.onPanelOpen(function () {
    searchMorph.stop(); settingsMorph.stop();
    searchPanel.classList.remove('visible', 'landed');
    settingsPanel.classList.remove('visible', 'landed');
    reply.classList.remove('show');
    reply.textContent = '';
    q.value = '';
    mode = 'hidden';
    pendingResize = false;
    pullAttachments();
    openSearch(true);
  });

  // 长按 ~ 直达打字：重置一切后直接展开搜索面板并聚焦输入框
  if (api.onPanelSearch) {
    api.onPanelSearch(function () {
      searchMorph.stop(); settingsMorph.stop();
      settingsPanel.classList.remove('visible', 'landed');
      searchPanel.classList.remove('visible', 'landed');
      reply.classList.remove('show');
      reply.textContent = '';
      q.value = '';
      mode = 'hidden';
      pendingResize = false;
      pullAttachments();
      openSearch(true);
    });
  }

  // 托盘右键菜单「设置」：展开设置面板
  if (api.onPanelSettings) {
    api.onPanelSettings(function () {
      searchMorph.stop(); settingsMorph.stop();
      searchPanel.classList.remove('visible', 'landed');
      settingsPanel.classList.remove('visible', 'landed');
      mode = 'hidden';
      openSettings();
    });
  }

  api.onPanelReply(function (text) {
    const t = String(text || '');
    if (!t) return;
    reply.textContent = t;
    reply.classList.add('show');
    reply.scrollTop = 0;
    searchPanel.classList.remove('compact'); // 回复展示 → 大卡形态
    if (mode !== 'search') {
      openSearch(false); // 隐藏态被回复拉回：morph 展开，不抢输入焦点
    } else {
      const cur = searchMorph.current || { w: PANEL_W, h: 92, r: PANEL_R, x: 0 };
      searchMorph.go(
        { w: cur.w, h: cur.h, r: cur.r, x: cur.x },
        { w: PANEL_W, h: measurePanelH(searchPanel), r: PANEL_R, x: 0 }
      );
    }
  });

  if (api.onPanelCollapse) {
    api.onPanelCollapse(function () {
      if (mode === 'search' || mode === 'settings') closePanel();
    });
  }

  if (api.onPanelMeta) {
    api.onPanelMeta(function (meta) {
      try {
        const m = typeof meta === 'string' ? JSON.parse(meta) : meta;
        const brain = document.getElementById('metaBrain');
        const eye = document.getElementById('metaEye');
        if (brain) brain.innerHTML = m.brain
          ? '<span class="pill ok">deepseek-flash · 已配置</span>'
          : '<span class="pill no">未配置 Key</span>';
        if (eye) eye.innerHTML = m.eye
          ? '<span class="pill ok">qwen3.8-max · 已配置</span>'
          : '<span class="pill no">未配置 Key</span>';
        // 开关真实状态同步（主进程为源，面板只反映；修复：重开后显示旧默认值）
        if (chkVoice && typeof m.voice === 'boolean') chkVoice.checked = m.voice;
        if (chkAutoReplace && typeof m.autoReplace === 'boolean') chkAutoReplace.checked = m.autoReplace;
        if (chkOrb && typeof m.orbVisible === 'boolean') chkOrb.checked = m.orbVisible;
        const hw = document.getElementById('inHotwords');
        if (hw && typeof m.hotwords === 'string' && document.activeElement !== hw) hw.value = m.hotwords;
      } catch (e) { /* 忽略 */ }
    });
  }

  // ================= 文字优化卡片 =================
  const textcard = document.getElementById('textcard');
  const tcTitle = document.getElementById('tcTitle');
  const tcOrig = document.getElementById('tcOrig');
  const tcNew = document.getElementById('tcNew');
  const tcReplace = document.getElementById('tcReplace');
  const tcCancel = document.getElementById('tcCancel');
  let cardMode = false; // 卡片可见时 mode 视为扩展态（穿透判定用）

  if (textcard && api.onTextCard) {
    api.onTextCard(function (data) {
      try {
        const d = typeof data === 'string' ? JSON.parse(data) : data;
        tcTitle.textContent = d.title || '优化结果';
        if (d.original) {
          tcOrig.style.display = 'block';
          tcOrig.textContent = d.original;
        } else {
          tcOrig.style.display = 'none';
        }
        tcNew.textContent = d.optimized || '';
        tcReplace.style.display = d.hasAction ? '' : 'none';
        textcard.classList.add('show');
        cardMode = true;
        reportHitRects(true);
      } catch (e) { /* 忽略坏数据 */ }
    });
    if (api.onTextCardHide) {
      api.onTextCardHide(function () {
        textcard.classList.remove('show');
        cardMode = false;
        reportHitRects(true);
      });
    }
    if (tcReplace) tcReplace.addEventListener('click', () => api.textCardReplace());
    if (tcCancel) tcCancel.addEventListener('click', () => api.textCardCancel());
  }

  // 划选自动替换开关（设置面板）
  const chkAutoReplace = document.getElementById('chkAutoReplace');
  if (chkAutoReplace && api.setAutoReplace) {
    chkAutoReplace.addEventListener('change', () => api.setAutoReplace(chkAutoReplace.checked));
  }

  // ================= 点击区域上报（主进程按光标位置切换穿透） =================
  // 不再依赖 Windows 的 forward mousemove 转发（多屏/不同缩放下会丢事件，
  // 表现为主屏上的面板点不动、副屏正常）。这里只上报「当前可见卡片」的矩形，
  // 主进程 25ms 采样光标位置，决定接收点击还是穿透。
  let lastHitJson = '';
  function computeHitRects() {
    const rects = [];
    const el = mode === 'search' ? searchPanel : mode === 'settings' ? settingsPanel : null;
    if (el && el.classList.contains('visible')) {
      const r = el.getBoundingClientRect();
      if (r.width > 1 && r.height > 1) {
        rects.push({ x: r.left, y: r.top, width: r.width, height: r.height });
      }
    }
    if (cardMode && textcard) {
      const r = textcard.getBoundingClientRect();
      if (r.width > 1 && r.height > 1) {
        rects.push({ x: r.left, y: r.top, width: r.width, height: r.height });
      }
    }
    return rects;
  }
  function reportHitRects(force) {
    if (!api.setHitRects) return;
    const rects = computeHitRects();
    const json = JSON.stringify(rects);
    if (!force && json === lastHitJson) return;
    lastHitJson = json;
    api.setHitRects(rects);
  }
  // 动画/测量期间尺寸连续变化：120ms 兜底上报一次
  setInterval(function () {
    if (mode !== 'hidden' || cardMode) reportHitRects(false);
  }, 120);
  reportHitRects(true);

  pullAttachments(); // 初始同步一次附件快照
})();
