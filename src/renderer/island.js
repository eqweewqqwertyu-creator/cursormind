/**
 * 灵标灵动岛渲染层（原生 JS，无框架）。
 *
 * 数据由主进程全量推送（island:data JSON），本层只渲染 + 上抛操作；
 * hover 由主进程 25ms 光标记结果 island:cursor 驱动——因为主进程会
 * setIgnoreMouseEvents 切换穿透，DOM 的 mouseenter/leave 不可靠。
 */
(function () {
  'use strict';

  const api = window.cursormind;
  if (!api) return;

  const island = document.getElementById('island');
  const pill = document.getElementById('pill');
  const pillText = document.getElementById('pillText');
  const pillCount = document.getElementById('pillCount');
  const pillDot = document.getElementById('pillDot');
  const panel = document.getElementById('panel');
  const stateDot = document.getElementById('stateDot');
  const headTitle = document.getElementById('headTitle');
  const headCount = document.getElementById('headCount');
  const taskList = document.getElementById('taskList');
  const btnCollapse = document.getElementById('btnCollapse');
  const btnHide = document.getElementById('btnHide');
  const btnAsk = document.getElementById('btnAsk');
  const btnClear = document.getElementById('btnClear');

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
  let baseShape = 'idle'; // idle | peek
  let peekTimer = null;
  let hoverTimer = null;
  let leaveTimer = null;
  let boundsFrame = null;
  let lastBoundsJson = '';
  let lastDoneCount = -1;
  let armedId = '';
  let armedUntil = 0;
  let armTimer = null;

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
      case 'failed': return '失败' + (t.lastError ? ' · ' + t.lastError : '');
      case 'blocked': return '已拦下' + (t.lastError ? ' · ' + t.lastError : '');
      case 'cancelled': return '已取消';
      default: return '';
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

  function primaryTask() {
    const list = snap.tasks || [];
    for (let i = 0; i < list.length; i++) if (list[i].status === 'running') return list[i];
    for (let i = 0; i < list.length; i++) if (list[i].status === 'queued') return list[i];
    return list.length ? list[0] : null;
  }

  function voiceActive() {
    return snap.voice === 'listening' || snap.voice === 'recognizing' || snap.thinking;
  }

  function desiredShape() {
    if (expanded) return 'expanded';
    if (voiceActive()) return 'voice';
    return baseShape === 'peek' ? 'peek' : 'idle';
  }

  // ── 边界上报（主进程据此决定点击穿透） ────────────────────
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
    const until = performance.now() + (ms || 600);
    const tick = function () {
      reportBounds(true);
      if (performance.now() < until) boundsFrame = requestAnimationFrame(tick);
    };
    tick();
  }

  function applyShape() {
    const next = desiredShape();
    if (island.dataset.shape !== next) {
      island.dataset.shape = next;
      trackTransition(600);
    }
    island.dataset.expanded = String(expanded);
    pill.setAttribute('aria-expanded', String(expanded));
    panel.inert = !expanded;
    reportBounds(true);
  }

  // ── 展开/收起 ─────────────────────────────────────────────
  function clearHoverTimers() {
    if (peekTimer) { clearTimeout(peekTimer); peekTimer = null; }
    if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
    if (leaveTimer) { clearTimeout(leaveTimer); leaveTimer = null; }
  }

  function expand(pin) {
    clearHoverTimers();
    expanded = true;
    pinned = !!pin;
    baseShape = 'peek';
    applyShape();
    renderTasks();
  }

  function collapse() {
    clearHoverTimers();
    expanded = false;
    pinned = false;
    baseShape = 'idle';
    applyShape();
  }

  function onCursor(inside) {
    if (inside) {
      if (leaveTimer) { clearTimeout(leaveTimer); leaveTimer = null; }
      if (expanded) return;
      if (!peekTimer && baseShape !== 'peek') {
        peekTimer = setTimeout(function () {
          peekTimer = null;
          baseShape = 'peek';
          applyShape();
        }, 320);
      }
      if (!hoverTimer) {
        hoverTimer = setTimeout(function () {
          hoverTimer = null;
          if (!expanded) expand(false);
        }, 500);
      }
      return;
    }

    if (peekTimer) { clearTimeout(peekTimer); peekTimer = null; }
    if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
    if (leaveTimer) { clearTimeout(leaveTimer); leaveTimer = null; }
    if (expanded && !pinned) {
      leaveTimer = setTimeout(function () {
        leaveTimer = null;
        if (expanded && !pinned) collapse();
      }, 400);
    } else if (baseShape === 'peek') {
      leaveTimer = setTimeout(function () {
        leaveTimer = null;
        if (!expanded) {
          baseShape = 'idle';
          applyShape();
        }
      }, 400);
    }
  }

  // ── 渲染 ─────────────────────────────────────────────────
  function stateOf() {
    if (snap.voice === 'listening' || snap.voice === 'recognizing') return 'voice';
    if (snap.thinking) return 'busy';
    const active = activeTasks();
    if (active.length) return 'busy';
    const finished = finishedTasks();
    let hasError = false;
    for (let i = 0; i < finished.length; i++) {
      if (finished[i].status === 'failed' || finished[i].status === 'blocked') { hasError = true; break; }
    }
    if (hasError) return 'error';
    if (finished.length) return 'done';
    return 'idle';
  }

  function renderPill() {
    const active = activeTasks();
    const finished = finishedTasks();
    const primary = primaryTask();
    const now = Date.now();

    let text = '灵标';
    if (snap.voice === 'listening') text = '在听…';
    else if (snap.voice === 'recognizing') text = '识别中…';
    else if (snap.thinking) text = snap.thinkingText || '看屏幕找…';
    else if (active.length) {
      const running = active.filter(function (t) { return t.status === 'running'; });
      if (running.length) {
        text = '后台 ' + active.length + ' · 正在执行';
      } else {
        text = '后台 ' + active.length + ' · 排队中';
      }
    } else if (finished.length) {
      let hasError = false;
      for (let i = 0; i < finished.length; i++) {
        if (finished[i].status === 'failed' || finished[i].status === 'blocked') { hasError = true; break; }
      }
      text = hasError ? '需要留意' : '完成 · ' + (primary ? primary.title : '后台任务');
    }

    pillText.textContent = text;
    island.dataset.state = stateOf();
    island.dataset.voice = snap.voice;

    const badge = active.length;
    if (badge > 0) {
      pillCount.hidden = false;
      pillCount.textContent = String(badge);
    } else {
      pillCount.hidden = true;
      pillCount.textContent = '';
    }

    // 完成闪烁：完成数增加时轻闪一次；初始加载不闪
    const doneCount = finished.filter(function (t) { return t.status === 'done'; }).length;
    if (lastDoneCount >= 0 && doneCount > lastDoneCount) {
      island.dataset.flash = '1';
      setTimeout(function () { island.dataset.flash = '0'; }, 1150);
    }
    lastDoneCount = doneCount;

    headTitle.textContent = snap.thinking
      ? (snap.thinkingText || '看屏幕找…')
      : (active.length && primary ? primary.title : (finished.length ? '后台任务' : '还没有后台任务'));
    const runningN = active.filter(function (t) { return t.status === 'running'; }).length;
    const queuedN = active.length - runningN;
    headCount.textContent = runningN || queuedN
      ? (runningN ? runningN + ' 运行中' : '') + (queuedN ? (runningN ? ' · ' : '') + queuedN + ' 排队' : '')
      : (finished.length ? finished.length + ' 已结束' : '');
    stateDot.setAttribute('data-state', stateOf());
  }

  function actionButton(label, cls, onClick, opts) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'tbtn' + (cls ? ' ' + cls : '');
    b.textContent = label;
    if (opts && opts.title) b.title = opts.title;
    if (opts && opts.disabled) b.disabled = true;
    if (opts && opts.armed) b.setAttribute('data-armed', 'true');
    b.addEventListener('click', function (e) {
      e.stopPropagation();
      onClick();
    });
    return b;
  }

  function taskCard(t, now) {
    const card = document.createElement('div');
    card.className = 'task-card' + (t.status === 'done' ? ' is-done' : '');

    const top = document.createElement('div');
    top.className = 'task-top';

    const dot = document.createElement('span');
    dot.className = 'task-dot';
    dot.setAttribute('data-phase', t.phase);

    const title = document.createElement('span');
    title.className = 'task-title';
    title.textContent = t.title || t.id;
    title.title = t.title || t.id;

    const actions = document.createElement('span');
    actions.className = 'task-actions';

    if (t.status === 'running' || t.status === 'queued') {
      if (t.status === 'queued') {
        // 排队中的任务还没开始，直接取消，不需要二次确认
        actions.appendChild(actionButton('取消', 'danger', function () {
          api.islandCancel(t.id);
        }));
      } else {
        const armed = armedId === t.id && Date.now() < armedUntil;
        const label = t.cancelRequested ? '停止中…' : (armed ? '确认停止' : '停止');
        actions.appendChild(actionButton(label, 'danger', function () {
          if (t.cancelRequested) return;
          if (!armed) {
            armedId = t.id;
            armedUntil = Date.now() + 2500;
            if (armTimer) clearTimeout(armTimer);
            armTimer = setTimeout(function () {
              armedId = '';
              armedUntil = 0;
              armTimer = null;
              renderTasks();
            }, 2500);
            renderTasks();
            return;
          }
          armedId = '';
          armedUntil = 0;
          if (armTimer) { clearTimeout(armTimer); armTimer = null; }
          api.islandCancel(t.id);
        }, { armed: armed, disabled: t.cancelRequested, title: armed ? '再点一次确认停止' : '' }));
      }
    }

    if (t.hasResult && t.status !== 'running' && t.status !== 'queued') {
      actions.appendChild(actionButton('看结果', 'view', function () {
        api.islandView(t.id);
      }));
    }

    actions.appendChild(actionButton('×', '', function () {
      api.islandRemove(t.id);
    }, { title: '从列表移除' }));

    top.appendChild(dot);
    top.appendChild(title);
    top.appendChild(actions);
    card.appendChild(top);

    const meta = document.createElement('div');
    meta.className = 'task-meta';
    const parts = [phaseLabel(t, now)];
    if (t.step) parts.push('第 ' + t.step + ' 步');
    const tok = fmtTokens(Number(t.inTok || 0) + Number(t.outTok || 0));
    if (tok) parts.push(tok + ' tokens');
    meta.textContent = parts.filter(Boolean).join(' · ');
    card.appendChild(meta);

    if (t.lastError) {
      const err = document.createElement('div');
      err.className = 'task-tool err';
      err.textContent = t.lastError;
      card.appendChild(err);
    } else if (t.currentToolLabel) {
      const tool = document.createElement('div');
      tool.className = 'task-tool' + (t.toolState === 'err' ? ' err' : '');
      tool.textContent = '最近：' + t.currentToolLabel;
      card.appendChild(tool);
    }

    if (t.status === 'running' && !t.cancelRequested) {
      const prog = document.createElement('div');
      prog.className = 'task-progress';
      prog.appendChild(document.createElement('i'));
      card.appendChild(prog);
    }

    return card;
  }

  function renderTasks() {
    const list = snap.tasks || [];
    const now = Date.now();
    const scrollTop = taskList.scrollTop;
    taskList.textContent = '';

    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      const a = document.createElement('div');
      a.className = 'empty-title';
      a.textContent = '暂无后台任务';
      const b = document.createElement('div');
      b.className = 'empty-hint';
      b.textContent = '按 ~ 语音下任务，或点「问灵标」';
      empty.appendChild(a);
      empty.appendChild(b);
      taskList.appendChild(empty);
    } else {
      for (let i = 0; i < list.length; i++) {
        taskList.appendChild(taskCard(list[i], now));
      }
    }

    taskList.scrollTop = scrollTop;
    const finished = finishedTasks();
    btnClear.disabled = finished.length === 0;
    btnClear.textContent = finished.length ? '清除已结束' : '清除已结束';
  }

  function render() {
    renderPill();
    renderTasks();
    applyShape();
  }

  // ── 数据/光标推送 ─────────────────────────────────────────
  function onData(json) {
    let next;
    try { next = JSON.parse(json); } catch (e) { return; }
    if (!next || !Array.isArray(next.tasks)) return;
    snap = {
      tasks: next.tasks,
      voice: next.voice || 'off',
      voiceText: next.voiceText || '',
      thinking: !!next.thinking,
      thinkingText: next.thinkingText || '',
      enabled: next.enabled !== false,
      demo: !!next.demo,
    };
    render();
  }

  // ── 事件 ─────────────────────────────────────────────────
  pill.addEventListener('click', function () {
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

  pill.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      pill.click();
    }
  });

  island.addEventListener('pointerdown', function () {
    if (api.islandEngage) api.islandEngage();
  }, true);

  btnCollapse.addEventListener('click', collapse);
  btnHide.addEventListener('click', function () { api.islandHide(); });
  btnAsk.addEventListener('click', function () { api.islandOpenPanel(); });
  btnClear.addEventListener('click', function () { api.islandClearFinished(); });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && expanded) {
      e.preventDefault();
      collapse();
    }
  });

  // 主进程推送
  if (api.onIslandData) api.onIslandData(onData);
  if (api.onIslandCursor) api.onIslandCursor(onCursor);
  if (api.onIslandOpen) api.onIslandOpen(function () { expand(true); });
  if (api.onIslandCollapse) api.onIslandCollapse(collapse);
  if (api.onIslandBlur) api.onIslandBlur(function () {
    if (pinned) collapse();
  });

  // 尺寸/形变期间持续上报命中矩形
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(function () { reportBounds(true); }).observe(island);
  }
  setInterval(function () { reportBounds(false); }, 120);

  // 本地 1s 刷新耗时/token（不依赖主进程每秒推）
  setInterval(function () {
    if (expanded || activeTasks().length) renderTasks();
  }, 1000);

  window.addEventListener('error', function (e) {
    if (api.reportError) {
      api.reportError('island: ' + (e && e.message ? e.message : String(e)));
    }
  });

  // 首帧就绪：先订阅再拉数据
  applyShape();
  reportBounds(true);
  api.islandLoad();
  if (api.islandReady) api.islandReady();
})();