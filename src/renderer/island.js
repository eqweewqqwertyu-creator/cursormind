/**
 * 灵标灵动岛渲染层 v2（原生 JS）。
 *
 * 形变尺寸/状态指示器/部分动效参考 dsh-island (MIT)，已改写为灵标的白色主题、
 * 数据模型和 IPC。见 third_party/dsh-island-NOTICE.md。
 *
 * 主进程推 island:data（全量快照），island:cursor（光标是否在命中区）。
 * hover 以主进程 25ms 轮询为准：主进程会切换 setIgnoreMouseEvents，DOM mouseenter 不可靠。
 */
(function () {
  'use strict';

  const api = window.cursormind;
  if (!api) return;

  const island = document.getElementById('island');
  const capsule = document.getElementById('capsule');
  const statusLabel = document.getElementById('statusLabel');
  const statusSub = document.getElementById('statusSub');
  const badge = document.getElementById('badge');
  const panel = document.getElementById('panel');
  const taskCard = document.getElementById('taskCard');
  const taskTitle = document.getElementById('taskTitle');
  const taskTime = document.getElementById('taskTime');
  const taskDetail = document.getElementById('taskDetail');
  const plan = document.getElementById('plan');
  const planCount = document.getElementById('planCount');
  const planBar = document.getElementById('planBar');
  const trail = document.getElementById('trail');
  const meta = document.getElementById('meta');
  const others = document.getElementById('others');
  const otherList = document.getElementById('otherList');
  const empty = document.getElementById('empty');
  const stop = document.getElementById('stop');
  const stopLabel = document.getElementById('stopLabel');
  const viewBtn = document.getElementById('viewBtn');
  const askBtn = document.getElementById('askBtn');
  const clearBtn = document.getElementById('clearBtn');
  const hideBtn = document.getElementById('hideBtn');
  const settingsBtn = document.getElementById('settingsBtn');

  let snap = {
    tasks: [],
    voice: 'off',
    voiceText: '',
    thinking: false,
    thinkingText: '',
    enabled: true,
    demo: false,
  };

  let expanded = false;
  let pinned = false;
  let burstUntil = 0;
  let burstTimer = null;
  let hoverTimer = null;
  let leaveTimer = null;
  let boundsFrame = null;
  let lastBoundsJson = '';
  let lastFitH = 0;
  let lastRunning = -1;
  let lastDone = -1;
  let lastErrors = -1;
  let armed = false;
  let armTimer = null;

  const BURST = { thinking: 1700, waiting: 3600, completed: 3000, error: 3800 };

  // ── 格式化 ────────────────────────────────────────────────
  function fmtDur(ms) {
    const s = Math.max(0, Math.round(Number(ms || 0) / 1000));
    if (s < 60) return s + '秒';
    return Math.floor(s / 60) + '分' + (s % 60) + '秒';
  }

  function fmtTokens(n) {
    const v = Number(n || 0);
    if (v <= 0) return '';
    if (v < 1000) return String(v);
    if (v < 1000000) return (v / 1000).toFixed(v < 10000 ? 1 : 0) + 'K';
    return (v / 1000000).toFixed(1) + 'M';
  }

  function phaseLabel(t, now) {
    switch (t.phase) {
      case 'queued': return '排队中';
      case 'starting': return '启动引擎…';
      case 'thinking': return '思考中';
      case 'working': return t.toolState === 'err' ? '工具失败' : '执行中';
      case 'cancelling': return '正在停止…';
      case 'done': return '完成 · ' + fmtDur((t.endedAt || now) - t.startedAt);
      case 'failed': return '失败';
      case 'blocked': return '已拦下';
      case 'cancelled': return '已取消';
      default: return '';
    }
  }

  function shortPhase(t) {
    switch (t.status) {
      case 'done': return '完成';
      case 'failed': return '失败';
      case 'blocked': return '拦下';
      case 'cancelled': return '取消';
      default: return phaseLabel(t, Date.now());
    }
  }

  function activeTasks() {
    return (snap.tasks || []).filter(function (t) {
      return t.status === 'running' || t.status === 'queued';
    });
  }

  function finishedTasks() {
    return (snap.tasks || []).filter(function (t) {
      return t.status !== 'running' && t.status !== 'queued';
    });
  }

  /** 大卡片只显示「进行中/排队中」的任务；已完成任务归到底部「已完成」组 */
  function primaryTask() {
    const list = snap.tasks || [];
    for (let i = 0; i < list.length; i++) if (list[i].status === 'running') return list[i];
    for (let i = 0; i < list.length; i++) if (list[i].status === 'queued') return list[i];
    return null;
  }

  /** 最近完成的任务（仅用于胶囊副文案/头部提示，不再占用大卡片） */
  function latestFinished() {
    const list = finishedTasks();
    return list.length ? list[0] : null;
  }

  function computeState() {
    if (snap.voice === 'listening' || snap.voice === 'recognizing') return 'streaming';
    if (snap.thinking) return 'thinking';
    const active = activeTasks();
    if (active.some(function (t) { return t.phase === 'working' || t.phase === 'starting'; })) return 'tools';
    if (active.some(function (t) { return t.phase === 'thinking'; })) return 'thinking';
    if (active.some(function (t) { return t.phase === 'cancelling'; })) return 'waiting';
    if (active.some(function (t) { return t.status === 'queued'; })) return 'paused';
    const finished = finishedTasks();
    if (finished.some(function (t) { return t.status === 'blocked' || t.status === 'failed'; })) return 'error';
    if (finished.some(function (t) { return t.status === 'done'; })) return 'completed';
    return 'idle';
  }

  function shapeFor() {
    if (expanded) return 'expanded';
    if (Date.now() < burstUntil) return 'burst';
    const state = computeState();
    return state === 'idle' ? 'idle' : 'compact';
  }

  // ── 边界上报 ────────────────────────────────────────────
  function reportBounds(force) {
    if (!api.islandBounds) return;
    const r = island.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    const b = {
      x: Math.round(r.left),
      y: Math.round(r.top),
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
    const json = JSON.stringify(b);
    if (!force && json === lastBoundsJson) return;
    lastBoundsJson = json;
    api.islandBounds(b);
  }

  function trackTransition(ms) {
    cancelAnimationFrame(boundsFrame);
    const until = performance.now() + (ms || 680);
    const tick = function () {
      reportBounds(true);
      if (performance.now() < until) boundsFrame = requestAnimationFrame(tick);
    };
    tick();
  }

  function fitPanel() {
    if (!expanded) {
      island.style.height = '';
      lastFitH = 0;
      return;
    }
    // 面板内容高度 + 头部 + 上下留白；上限留出 125% DPI 下的安全空间
    const panelH = panel.scrollHeight;
    const h = Math.min(470, Math.max(210, 62 + panelH + 14));
    if (h === lastFitH) return;
    lastFitH = h;
    island.style.height = h + 'px';
    trackTransition(720);
  }

  function applyShape() {
    const shape = shapeFor();
    const state = computeState();
    island.dataset.state = state;
    if (island.dataset.shape !== shape) {
      island.dataset.shape = shape;
    }
    island.dataset.expanded = String(expanded);
    capsule.setAttribute('aria-expanded', String(expanded));
    panel.inert = !expanded;
    if (expanded) {
      fitPanel();
    } else {
      island.style.height = '';
    }
    reportBounds(true);
    trackTransition(720);
  }

  // ── 展开/收起/弹出 ──────────────────────────────────────
  function clearTimers() {
    if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
    if (leaveTimer) { clearTimeout(leaveTimer); leaveTimer = null; }
  }

  function expand(pin) {
    clearTimers();
    expanded = true;
    pinned = !!pin;
    burstUntil = 0;
    if (burstTimer) { clearTimeout(burstTimer); burstTimer = null; }
    render();
    applyShape();
  }

  function collapse() {
    clearTimers();
    expanded = false;
    pinned = false;
    armed = false;
    render();
    applyShape();
  }

  function showBurst(state, ms) {
    if (expanded || pinned) return;
    const duration = ms || BURST[state] || 2600;
    burstUntil = Date.now() + duration;
    if (burstTimer) clearTimeout(burstTimer);
    burstTimer = setTimeout(function () {
      burstTimer = null;
      burstUntil = 0;
      applyShape();
    }, duration + 30);
    applyShape();
  }

  function onCursor(inside) {
    if (inside) {
      if (leaveTimer) { clearTimeout(leaveTimer); leaveTimer = null; }
      if (expanded) return;
      if (!hoverTimer) {
        hoverTimer = setTimeout(function () {
          hoverTimer = null;
          if (!expanded) expand(false);
        }, 550);
      }
      return;
    }

    if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
    if (leaveTimer) { clearTimeout(leaveTimer); leaveTimer = null; }
    if (expanded && !pinned) {
      leaveTimer = setTimeout(function () {
        leaveTimer = null;
        if (expanded && !pinned) collapse();
      }, 220);
    }
  }

  // ── 渲染 ────────────────────────────────────────────────
  function chip(text) {
    const el = document.createElement('span');
    el.className = 'chip';
    el.textContent = text;
    return el;
  }

  function renderCapsule(state) {
    const active = activeTasks();
    const finished = finishedTasks();
    const primary = primaryTask();
    const now = Date.now();

    let label = '随时待命';
    let sub = '灵标';
    if (snap.voice === 'listening') {
      label = '在听…';
      sub = '松开结束';
    } else if (snap.voice === 'recognizing') {
      label = '识别中…';
      sub = '正在转写';
    } else if (snap.thinking) {
      label = snap.thinkingText || '看屏幕找…';
      sub = '灵标正在理解';
    } else if (active.length) {
      const running = active.filter(function (t) { return t.status === 'running'; });
      if (running.length) {
        label = '后台 ' + active.length + ' · 执行中';
        sub = primary ? primary.title : '';
      } else {
        label = '排队 ' + active.length;
        sub = primary ? primary.title : '';
      }
    } else if (finished.length) {
      const bad = finished.filter(function (t) { return t.status === 'blocked' || t.status === 'failed'; });
      const doneN = finished.filter(function (t) { return t.status === 'done'; }).length;
      const latest = latestFinished();
      if (bad.length) {
        label = '需要留意';
        sub = bad[0].lastError || bad[0].title;
      } else if (doneN) {
        label = '完成';
        sub = latest ? latest.title : '';
      } else {
        label = '任务已结束';
        sub = latest ? latest.title : '';
      }
    }

    statusLabel.textContent = label;
    statusSub.textContent = sub;

    if (active.length > 0) {
      badge.hidden = false;
      badge.textContent = String(active.length);
    } else {
      badge.hidden = true;
      badge.textContent = '';
    }
  }

  function renderTaskCard() {
    const primary = primaryTask();
    const active = primary && (primary.status === 'running' || primary.status === 'queued');
    const now = Date.now();

    if (!primary) {
      taskCard.hidden = true;
      return;
    }
    taskCard.hidden = false;
    taskTitle.textContent = primary.title || primary.id;
    taskTime.textContent = primary.startedAt
      ? fmtDur((primary.endedAt || now) - primary.startedAt)
      : '';

    const detail = phaseLabel(primary, now);
    const tool = primary.currentToolLabel || '';
    if (primary.lastError) {
      taskDetail.textContent = primary.lastError;
      taskDetail.style.color = 'var(--danger)';
    } else {
      const hint = !active && primary.hasResult ? ' · 点「看结果」查看交付' : '';
      taskDetail.textContent = (tool ? detail + (detail ? ' · ' : '') + tool : detail) + hint;
      taskDetail.style.color = '';
    }

    const showPlan = active && primary.status === 'running' && primary.step > 0;
    plan.hidden = !showPlan;
    if (showPlan) {
      planCount.textContent = '第 ' + primary.step + ' 步';
      planBar.style.width = '38%';
      planBar.classList.add('live');
    } else {
      planBar.classList.remove('live');
      planBar.style.width = '0';
    }

    trail.textContent = '';
    const chips = [];
    if (tool) chips.push(tool);
    if (primary.step) chips.push('第 ' + primary.step + ' 步');
    if (primary.skills && primary.skills.length) chips.push(primary.skills.slice(0, 2).join('/'));
    if (chips.length) {
      trail.hidden = false;
      chips.slice(0, 3).forEach(function (c) { trail.appendChild(chip(c)); });
    } else {
      trail.hidden = true;
    }

    meta.textContent = '';
    const parts = [];
    const tok = fmtTokens(Number(primary.inTok || 0) + Number(primary.outTok || 0));
    if (tok) parts.push(tok + ' tokens');
    if (primary.step) parts.push(primary.step + ' 次工具');
    if (primary.skills && primary.skills.length) parts.push(primary.skills.join('/'));
    parts.forEach(function (p) {
      const s = document.createElement('span');
      s.textContent = p;
      meta.appendChild(s);
    });
  }

  function rowButton(label, cls, onClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'act' + (cls ? ' ' + cls : '');
    b.textContent = label;
    b.addEventListener('click', function (e) {
      e.stopPropagation();
      onClick();
    });
    return b;
  }

  function renderOthers() {
    otherList.textContent = '';
    const primary = primaryTask();
    const list = (snap.tasks || []).filter(function (t) {
      return !primary || t.id !== primary.id;
    });
    if (!list.length) {
      others.hidden = true;
      return;
    }
    others.hidden = false;
    const activeN = activeTasks().length;
    const finished = finishedTasks();
    const allDone = finished.length > 0 && finished.every(function (t) { return t.status === 'done'; });
    const groupTitle = others.querySelector('.group-head');
    if (groupTitle) {
      groupTitle.textContent = activeN === 0 && allDone
        ? '已完成 ' + finished.length
        : '其他任务';
    }
    list.slice(0, 4).forEach(function (t) {
      const li = document.createElement('li');
      li.className = 'row';
      const dot = document.createElement('span');
      dot.className = 'dot' + (t.status === 'running' ? ' live' : '');
      const color = t.status === 'done' ? 'var(--ok)'
        : (t.status === 'failed' || t.status === 'blocked') ? 'var(--danger)'
        : t.status === 'running' ? 'var(--accent)' : 'var(--ink-3)';
      dot.style.setProperty('--c', color);
      const title = document.createElement('span');
      title.className = 't';
      title.textContent = t.title || t.id;
      const s = document.createElement('span');
      s.className = 's';
      s.textContent = shortPhase(t);
      li.appendChild(dot);
      li.appendChild(title);
      li.appendChild(s);
      if (t.hasResult) {
        li.appendChild(rowButton('看', 'view', function () { api.islandView(t.id); }));
      }
      li.appendChild(rowButton('×', '', function () { api.islandRemove(t.id); }));
      otherList.appendChild(li);
    });
  }

  function renderFooter() {
    const active = activeTasks();
    const running = active.filter(function (t) { return t.status === 'running'; });
    const queued = active.filter(function (t) { return t.status === 'queued'; });
    const target = running[0] || queued[0] || null;
    // 有进行中的任务时大卡片用它；否则「看结果」指向最近完成的一条，方便直接从底部打开
    const latest = latestFinished();
    const viewTarget = target && target.hasResult ? target : latest;
    viewBtn.hidden = !(viewTarget && viewTarget.hasResult);
    stop.hidden = !target;
    stop.dataset.armed = String(armed);
    if (target) {
      if (target.status === 'queued') {
        stopLabel.textContent = '取消排队';
      } else if (target.cancelRequested) {
        stopLabel.textContent = '停止中…';
      } else {
        stopLabel.textContent = armed ? '确认停止' : '停止任务';
      }
      stop.disabled = !!target.cancelRequested;
    } else {
      stopLabel.textContent = '停止任务';
    }
    clearBtn.disabled = finishedTasks().length === 0;
  }

  function render() {
    const state = computeState();
    renderCapsule(state);
    renderTaskCard();
    renderOthers();
    renderFooter();
    empty.hidden = (snap.tasks || []).length > 0;
    island.dataset.state = state;
    applyShape();
  }

  // ── 数据 ────────────────────────────────────────────────
  function onData(json) {
    let next;
    try { next = JSON.parse(json); } catch (e) { return; }
    if (!next || !Array.isArray(next.tasks)) return;

    const prevRunning = lastRunning;
    const prevDone = lastDone;
    const prevErrors = lastErrors;

    snap = {
      tasks: next.tasks,
      voice: next.voice || 'off',
      voiceText: next.voiceText || '',
      thinking: !!next.thinking,
      thinkingText: next.thinkingText || '',
      enabled: next.enabled !== false,
      demo: !!next.demo,
    };

    const active = activeTasks();
    const running = active.filter(function (t) { return t.status === 'running'; }).length;
    const done = finishedTasks().filter(function (t) { return t.status === 'done'; }).length;
    const errors = finishedTasks().filter(function (t) { return t.status === 'blocked' || t.status === 'failed'; }).length;

    lastRunning = running;
    lastDone = done;
    lastErrors = errors;

    render();

    // 新任务 / 完成 / 异常 → burst 弹出提醒（不抢已有展开面板；终态优先）
    if (prevErrors >= 0 && errors > prevErrors) showBurst('error', 3800);
    else if (prevDone >= 0 && done > prevDone) showBurst('completed', 3000);
    else if (prevRunning >= 0 && running > prevRunning) showBurst('thinking', 1700);
  }

  // ── 交互 ────────────────────────────────────────────────
  capsule.addEventListener('click', function () {
    if (!expanded) {
      expand(true);
      if (api.islandEngage) api.islandEngage();
      return;
    }
    if (!pinned) {
      pinned = true;
      if (api.islandEngage) api.islandEngage();
      return;
    }
    collapse();
  });

  island.addEventListener('pointerdown', function () {
    if (api.islandEngage) api.islandEngage();
  }, true);

  stop.addEventListener('click', function () {
    const active = activeTasks();
    const target = active.filter(function (t) { return t.status === 'running'; })[0]
      || active.filter(function (t) { return t.status === 'queued'; })[0];
    if (!target) return;
    if (target.status === 'queued' || target.cancelRequested) {
      api.islandCancel(target.id);
      return;
    }
    if (!armed) {
      armed = true;
      if (armTimer) clearTimeout(armTimer);
      armTimer = setTimeout(function () {
        armed = false;
        armTimer = null;
        renderFooter();
      }, 2500);
      renderFooter();
      return;
    }
    armed = false;
    if (armTimer) { clearTimeout(armTimer); armTimer = null; }
    api.islandCancel(target.id);
  });

  viewBtn.addEventListener('click', function () {
    const primary = primaryTask();
    const target = primary && primary.hasResult ? primary : latestFinished();
    if (target && target.hasResult) api.islandView(target.id);
  });
  askBtn.addEventListener('click', function () { api.islandOpenPanel(); });
  clearBtn.addEventListener('click', function () { api.islandClearFinished(); });
  hideBtn.addEventListener('click', function () { api.islandHide(); });
  settingsBtn.addEventListener('click', function () {
    if (api.islandOpenSettings) api.islandOpenSettings();
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && expanded) {
      e.preventDefault();
      collapse();
    }
  });

  if (api.onIslandData) api.onIslandData(onData);
  if (api.onIslandCursor) api.onIslandCursor(onCursor);
  if (api.onIslandOpen) api.onIslandOpen(function () { expand(true); });
  if (api.onIslandCollapse) api.onIslandCollapse(collapse);
  if (api.onIslandBlur) api.onIslandBlur(function () { if (pinned) collapse(); });

  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(function () {
      // 只上报命中区；高度由 fitPanel/render 主动设置，避免 ResizeObserver 自触发循环
      reportBounds(true);
    }).observe(island);
  }
  setInterval(function () { reportBounds(false); }, 120);

  // 本地 1s 刷新耗时/计时（不依赖主进程每秒推）
  setInterval(function () {
    if (expanded || activeTasks().length) {
      renderTaskCard();
      if (expanded) fitPanel();
    }
  }, 1000);

  window.addEventListener('error', function (e) {
    if (api.reportError) api.reportError('island: ' + (e && e.message ? e.message : String(e)));
  });

  applyShape();
  reportBounds(true);
  api.islandLoad();
  if (api.islandReady) api.islandReady();
})();