/**
 * 覆盖层渲染：跟随鼠标的液态玻璃智能球 + 语音胶囊（声波可视化）+ 教学指路层。
 *
 * 状态模型：
 *   mode: 'follow'  默认 —— 球弹簧惯性跟随鼠标右下角（语音/打字时也跟随：鼠标伴侣不离手）
 *         'guide'   教学态 —— 召唤后球飞到目标按钮圈住指路
 *   shape: 'ball' | 'capsule'
 *
 * 球是 DOM #orb（CSS 玻璃 + backdrop-filter 兜底 + SVG 折射），内部 #wave canvas 画声波；
 * 高亮圈 / 气泡 / 思考三点画在 #stage canvas 上。
 * 球中心位置由弹簧积分器逐帧写 transform（不参与 CSS transition）。
 */
(function () {
  // ---- 错误上报（渲染层无 Node，走 IPC 让主进程写日志） ----
  function report(tag, e) {
    try {
      if (window.cursormind && window.cursormind.reportError) {
        window.cursormind.reportError(tag + ': ' + String(e));
      }
    } catch (_) {}
  }
  window.addEventListener('error', function (ev) {
    report('[renderer error]', (ev.error && ev.error.stack) || ev.message);
  });
  window.addEventListener('unhandledrejection', function (ev) {
    report('[renderer reject]', ev.reason);
  });

  const stage = document.getElementById('stage');
  const orb = document.getElementById('orb');
  const wave = document.getElementById('wave');
  const glassBody = orb.querySelector('.glass-body');
  const bdEl = glassBody ? glassBody.querySelector('.backdrop') : null;
  if (!stage || !orb || !wave || !glassBody || !bdEl) { report('init', 'missing #stage/#orb/#wave/.glass-body/.backdrop'); return; }
  const sctx = stage.getContext('2d');
  const wctx = wave.getContext('2d');

  // ---- 常量 ----
  const ORB_R = 11;                 // 星芒半径（直径 22px：四角星角细腰窄，视觉重量 ≈ 16px 圆球，随行不抢镜）
  const CAPSULE_W = 160, CAPSULE_H = 44; // 语音胶囊不变小（可读性优先：声波+文字是功能件）
  const FOLLOW_DX = 18, FOLLOW_DY = 18;  // 跟随偏移随球同缩（球小了贴太近会盖住光标热点）
  const SPRING_K = 140;             // 弹簧刚度（跟手度）
  const SPRING_C = 18;              // 阻尼（惯性/回弹）
  // 纯白玻璃体系（与球/面板同源）：墨灰主文字 + 灰蓝交互色；橙仅留给改写动作（DOM 层）
  const COLORS = { ink: '#3F3F46', mute: '#8C8C8C', glassEdge: 'rgba(124, 147, 184, 0.55)' };

  // ---- 弹簧物理 ----
  let px = -200, py = -200;   // 当前位置（球中心，DIP）
  let vx = 0, vy = 0;         // 速度
  let tx = 0, ty = 0;         // 目标
  let mouse = { x: -200, y: -200 };
  let lastT = 0;
  let hoverPhase = 0;

  // ---- 模式 / 形状 ----
  let mode = 'follow';        // follow | guide（语音态也 follow：胶囊大间距贴鼠标右下）
  let guideState = 'idle';    // guide 内部：idle | flying | pointing
  let shape = 'ball';

  // ---- 指路层状态 ----
  let targetRect = null;
  let bubbleText = '';
  let thinking = false, thinkText = '', thinkStart = 0;

  // ---- 语音状态 ----
  let listening = false;
  let audioCtx = null, analyser = null, micStream = null;
  let volSmooth = 0;

  // ---- 圈选 2.0 墨迹（复刻 heyClicky：采集器发点 → dwell 收笔 + 闭合粗检） ----
  let rideTrail = null;      // 本次笔画点列 [{x,y,t}]（DIP，主进程 pointerRide 发来）
  let rideTrailAlpha = 0;   // 渐隐透明度（非闭合墨迹丢弃用）
  let dwellTimer = null;    // 静止收笔计时器
  const DWELL_MS = 600;     // 静止 600ms → 收笔（任务书 §5）

  // ---- 鼠标画圈（lasso）状态：用户笔迹层，与精灵白色指路圈区分 ----
  let lassoPts = null;        // 轨迹点（DIP）
  let lassoRect = null;       // 包围盒
  let lassoBubble = '';
  let lassoStart = 0;         // 激活时刻（气泡显示窗口用）
  let lassoAlpha = 0;
  let lassoDying = false;     // 渐隐中（收到 lassoClear）

  // ---- 球可见性（设置面板开关；隐藏 = 球 DOM display:none，指令/指路层/语音链路全保留） ----
  let orbVisible = true;
  function applyOrbVisible() {
    orb.style.display = orbVisible ? '' : 'none';
  }

  // ================= 尺寸 =================
  function resize() {
    stage.width = window.innerWidth;
    stage.height = window.innerHeight;
    sizeWave();
  }
  function sizeWave() {
    const dpr = window.devicePixelRatio || 1;
    // 胶囊态 CSS 里 wave 只占 55% 高（下半留给文本），量实际渲染盒
    wave.width = Math.max(1, Math.round(wave.clientWidth * dpr));
    wave.height = Math.max(1, Math.round(wave.clientHeight * dpr));
  }
  resize();
  window.addEventListener('resize', resize);

  const api = window.cursormind;

  // ================= 指令 =================
  if (api) {
    api.onCommand(function (cmd) {
      if (!cmd) return;
      switch (cmd.type) {
        case 'flyIn': flyIn(cmd.fromEdge || 'left'); break;
        case 'flyTo': goTo(cmd.rect, cmd.bubble); break;
        case 'highlight': goTo(cmd.rect, cmd.bubble); break;
        case 'flyToPosition': goToPosition(cmd.position, cmd.bubble); break;
        case 'thinking': startThinking(cmd.text); break;
        case 'bubble': setBubble(cmd.text); break;
        case 'clear': clear(); break;
        case 'flyOut': flyOut(); break;
        case 'idle': setIdle(); break;
        case 'follow': setFollow(); break; // 打字卡等输入场景：回跟随态，球贴鼠标右下
        case 'toggleVoice': toggleVoice(); break;
        case 'voiceAbort': abortListening(); break; // 进入打字/面板前撤胶囊，防两种模式同屏
        case 'dblNext': abortListening(); break; // 双击 ~ 的第二击：取消录音态，下一步由主进程 nextStep 推进
        case 'setOrbVisible': setOrbVisible(cmd.visible); break;
        case 'asrResult': onAsrResult(cmd.text); break;
        case 'lasso': startLasso(cmd.points, cmd.rect, cmd.bubble); break;
        case 'lassoClear': fadeOutLasso(); break;
        case 'pointerRidePoint': onRidePoint(cmd.point); break; // 圈选 2.0 采集发点
        case 'pointerRideStop': onRideStop(); break;            // 采集停：终段清理墨迹
        case 'envFrame': break; // 球迁 DOM 后折射已由 CSS 处理，环境帧弃用
      }
    });
    api.onCursor(function (p) {
      if (p && typeof p.x === 'number') mouse = { x: p.x, y: p.y };
    });
  }

  // 球可见性指令（设置面板开关）：隐藏时球消失，语音/指路/优化链路不受影响
  function setOrbVisible(v) {
    orbVisible = !!v;
    applyOrbVisible();
  }

  // ================= iOS 液态玻璃实层（orb / 气泡共用；透镜不铺实层） =================
  // 透明窗口里 backdrop-filter 采不到桌面（Chromium 只采本页合成树），
  // 真磨砂/折射必须由「截屏实层」承载（同 panel 玻璃机制）：
  //   .backdrop 层吃主进程截屏（orb:capture-backdrop），随元素移动平移 background-position。
  // 玻璃材质库（两套预设，后续可扩展）：
  //   「磨砂玻璃」frostChain —— 低通透高可读（重磨砂+增饱和）：语音胶囊/指导气泡/思考气泡；
  //   「纯透明镜片」（无 chain）—— 零模糊零折射零染色，中心直透真实桌面（清晰度 100%）：
  //     指路透镜。玻璃性格只留在边缘（CSS specular 镜面环 + 白描边环）。
  //     不铺实层的根因：折射链位移会扭曲目标 + 截屏有 DPI 缩放误差，都会让目标看不清。
  let glassHandle = null;      // orb 折射链 handle
  let bubbleHandle = null;     // 指路文字气泡折射链
  let thinkHandle = null;      // 思考气泡折射链
  let backdropUrl = '';         // 共享截屏（一次截屏喂所有玻璃实层）
  let curW = ORB_R * 2, curH = ORB_R * 2; // orb 当前盒尺寸（rect 态随目标变，实层定位用）

  function applyBackdrop(bd) {
    if (!bd || !backdropUrl) return;
    bd.style.backgroundImage = 'url(' + backdropUrl + ')';
    bd.style.backgroundSize = window.innerWidth + 'px ' + window.innerHeight + 'px';
  }
  /** 请求主进程截屏喂玻璃实层（失败静默：染色玻璃仍可用）；一张图喂 orb + 气泡 */
  function refreshBackdrop() {
    if (!api || !api.captureBackdrop) return;
    api.captureBackdrop().then(function (url) {
      if (!url) return;
      backdropUrl = url;
      applyBackdrop(bdEl);
      if (bubbleShown) applyBackdrop(bubbleBd);
      if (thinkShown) applyBackdrop(thinkBd);
    }).catch(function () {});
  }
  function detachChain(h) { if (h) h.detach(); return null; }
  /** 「磨砂玻璃」：折射链（liquid-glass.js）+ 重磨砂叠其上（iOS Vibrancy）——低通透高可读 */
  function frostChain(body, bd, blurPx) {
    if (!body || !bd) return null;
    bd.style.display = '';
    bd.style.filter = '';
    var h = window.LiquidGlass ? window.LiquidGlass.apply(body, bd) : null;
    bd.style.filter += ' blur(' + blurPx + 'px) saturate(180%) brightness(1.06)';
    return h;
  }
  function setGlassFrost(mode) {
    glassHandle = detachChain(glassHandle);
    if (mode === 'ball') {
      bdEl.style.display = '';
      bdEl.style.filter = 'blur(3px) saturate(180%) brightness(1.08)';
      applyBackdrop(bdEl); // 从透镜回球态：实层被清过，重铺
    } else if (mode === 'capsule') {
      glassHandle = frostChain(glassBody, bdEl, 6);
      // 截屏延后 600ms：错开进语音瞬间的峰值（getUserMedia 麦克风冷启动 + pointerRide 启动
      // + desktopCapturer 同步编码会卡主进程 → 鼠标轮询断流 → 指针「卡一下」；旧图先顶着用）
      setTimeout(function () {
        if (shape === 'capsule') refreshBackdrop(); // 仍在胶囊态才刷（磨砂内容与真实桌面同步）
      }, 600);
    } else if (mode === 'rect') {
      // 指路透镜：「纯透明镜片」——不铺实层：中心 100% 直透真实桌面（零模糊零折射），
      // 目标像素级清晰。玻璃性格只在边缘（CSS specular 镜面环 + 白描边环）。
      bdEl.style.display = 'none';
      bdEl.style.filter = '';
      bdEl.style.backgroundImage = '';
    } else {
      bdEl.style.filter = '';
    }
  }
  /** 玻璃实层跟随元素：bd 显示的恰好是元素盖住的屏幕区域（旧图平移，磨砂下无感）。
   *  尺寸由调用方缓存传入（60fps 读 offsetWidth 会强制 layout） */
  function syncBackdropPos(bd, x, y, w, h) {
    if (!bd || !bd.style.backgroundImage) return;
    bd.style.backgroundPosition = Math.round(-(x - w / 2)) + 'px ' + Math.round(-(y - h / 2)) + 'px';
  }

  // ================= 指路/思考文字气泡（玻璃 DOM，替代 canvas 绘制） =================
  const bubbleEl = document.getElementById('bubble');
  const bubbleBody = bubbleEl ? bubbleEl.querySelector('.glass-body') : null;
  const bubbleBd = bubbleBody ? bubbleBody.querySelector('.backdrop') : null;
  const bubbleTxt = bubbleEl ? bubbleEl.querySelector('.btxt') : null;
  const thinkEl = document.getElementById('thinkbubble');
  const thinkBody = thinkEl ? thinkEl.querySelector('.glass-body') : null;
  const thinkBd = thinkBody ? thinkBody.querySelector('.backdrop') : null;
  const thinkTxtEl = thinkEl ? thinkEl.querySelector('.btxt') : null;
  let bubbleShown = false, bubbleW = 0, bubbleH = 0, bubbleMeasure = false;
  let thinkShown = false, thinkW = 0, thinkH = 0, thinkMeasure = false;

  // ================= 改动一：逐词浮现（打字机节奏，复刻 heyClicky RevealChunks） =================
  // 中英文分词用 Intl.Segmenter（中文无空格，split(' ') 会整句一个 span 失效）；
  // 老内核兕底整段直出。动画只动 opacity/transform 不动布局 → 测量/折射链/背板全不受影响。
  const WORD_STEP_MS = 56;   // 词间阶梯节奏；中文词比英文短，48~64ms 手感区间

  function renderBubbleWords(host, text) {
    host.textContent = '';
    if (!window.Intl || !Intl.Segmenter) { host.textContent = text; return; } // 老内核兕底整段直出
    const seg = new Intl.Segmenter(undefined, { granularity: 'word' });
    let i = 0;
    for (const { segment: s } of seg.segment(text)) {
      if (/^\s+$/.test(s)) { host.appendChild(document.createTextNode(s)); continue; } // 保留原空白，不干扰排版
      const el = document.createElement('span');
      el.className = 'bw';
      el.textContent = s;
      el.style.animationDelay = (i++ * WORD_STEP_MS) + 'ms';
      host.appendChild(el);
    }
  }

  function showTextBubble(text) {
    if (!bubbleEl || !bubbleTxt || !text) { hideTextBubble(); return; }
    if (bubbleEl.__t !== text) {
      bubbleEl.__t = text;
      renderBubbleWords(bubbleTxt, text); // 逐词浮现：词 span 阶梯淡入（CSS .bw）
      bubbleHandle = detachChain(bubbleHandle); // 尺寸变了：重建折射链
      bubbleMeasure = true;
    }
    if (!bubbleShown) {
      bubbleShown = true;
      bubbleMeasure = true;
      refreshBackdrop(); // 新一轮显示：截屏换新
      bubbleEl.style.display = 'inline-flex';
    }
    if (bubbleMeasure) {
      bubbleMeasure = false;
      bubbleW = Math.round(bubbleEl.offsetWidth);
      bubbleH = Math.round(bubbleEl.offsetHeight);
      if (!bubbleHandle) bubbleHandle = frostChain(bubbleBody, bubbleBd, 5);
      applyBackdrop(bubbleBd);
    }
  }
  function hideTextBubble() {
    if (!bubbleShown) return;
    bubbleShown = false;
    if (bubbleEl) bubbleEl.style.display = 'none';
  }
  function showThinkBubble(text) {
    if (!thinkEl || !thinkTxtEl) { hideThinkBubble(); return; }
    if (thinkEl.__t !== text) {
      thinkEl.__t = text;
      thinkTxtEl.textContent = text || '';
      thinkTxtEl.style.display = text ? '' : 'none';
      thinkHandle = detachChain(thinkHandle);
      thinkMeasure = true;
    }
    if (!thinkShown) {
      thinkShown = true;
      thinkMeasure = true;
      refreshBackdrop();
      thinkEl.style.display = 'inline-flex';
    }
    if (thinkMeasure) {
      thinkMeasure = false;
      thinkW = Math.round(thinkEl.offsetWidth);
      thinkH = Math.round(thinkEl.offsetHeight);
      if (!thinkHandle) thinkHandle = frostChain(thinkBody, thinkBd, 4);
      applyBackdrop(thinkBd);
    }
  }
  function hideThinkBubble() {
    if (!thinkShown) return;
    thinkShown = false;
    if (thinkEl) thinkEl.style.display = 'none';
  }
  /** 气泡定位 + 实层平移（draw 循环里逐帧；clamp 防出屏） */
  function placeBubble(el, bd, w, h, bx, by) {
    if (!el) return;
    bx = Math.max(8, Math.min(window.innerWidth - w - 8, bx));
    by = Math.max(8, Math.min(window.innerHeight - h - 8, by));
    el.style.transform = 'translate3d(' + Math.round(bx) + 'px,' + Math.round(by) + 'px,0)';
    syncBackdropPos(bd, bx, by, w, h);
  }

  // ================= 改动二：翻转滞回定位（复刻 heyClicky CursorAdjacentPlacement） =================
  // 常量直读：EdgeMarginPoints=8（边缘最小距），FlipBackSlackPoints=24（翻转回位滞回）。
  // 翻转 = 气泡换到锚点另一侧（右→左、下→上）；滞回 = 翻走后需反向多移 24px 才允许翻回，
  // 两阈值中间是「维持现状区」，吃掉边缘抖动（纯 clamp 的卡边横跳根治）。
  // homeX/homeY：家侧（guide 右/下；lasso、think 默认悬上方 = -1）；异侧翻回家需家侧富余 SLACK。
  const EDGE = 8, SLACK = 24;
  const flipStates = {};
  function placeAdjacent(key, ax, ay, w, h, dxR, dxL, dyD, dyU, mirrorX, mirrorY, homeX, homeY) {
    if (homeX !== -1) homeX = 1;
    if (homeY !== -1) homeY = 1;
    const st = flipStates[key] || (flipStates[key] = { x: homeX, y: homeY });
    const W = window.innerWidth, H = window.innerHeight;
    // 各侧放置坐标与容纳判定（边距 EDGE）
    const bxR = ax + dxR, bxL = ax - dxL - w;
    const byD = ay + dyD, byU = ay - dyU - h;
    const fitR = bxR + w <= W - EDGE, fitL = bxL >= EDGE;
    const fitD = byD + h <= H - EDGE, fitU = byU >= EDGE;
    // 家侧富余 SLACK（滞回带：异侧要翻回家，家侧需比「刚好放下」多出 SLACK）
    const slackR = bxR + w + SLACK <= W - EDGE, slackL = bxL - SLACK >= EDGE;
    const slackD = byD + h + SLACK <= H - EDGE, slackU = byU - SLACK >= EDGE;
    if (mirrorX) {
      if (st.x === homeX) { if (homeX > 0 ? !fitR : !fitL) st.x = -homeX; }        // 家侧放不下才翻走
      else { if (homeX > 0 ? (!fitL || slackR) : (!fitR || slackL)) st.x = homeX; } // 异侧也放不下，或家侧富余 24px 才翻回
    }
    if (mirrorY) {
      if (st.y === homeY) { if (homeY > 0 ? !fitD : !fitU) st.y = -homeY; }
      else { if (homeY > 0 ? (!fitU || slackD) : (!fitD || slackU)) st.y = homeY; }
    }
    const bx = !mirrorX ? ax - w / 2 : (st.x > 0 ? bxR : bxL);
    const by = !mirrorY ? ay - h / 2 : (st.y > 0 ? byD : byU);
    return { bx: bx, by: by };
  }

  function setShape(s, w, h) {
    if (s === 'rect') {
      // 指路透镜态：贴合目标元素的整片 iOS 玻璃（磨砂+折射+镜面环），白描边负责「指」
      shape = 'rect';
      orb.classList.remove('capsule');
      orb.classList.add('rect');
      orb.style.width = w + 'px';
      orb.style.height = h + 'px';
      orb.style.borderRadius = '12px';
      orb.style.marginLeft = (-w / 2) + 'px';
      orb.style.marginTop = (-h / 2) + 'px';
      curW = w; curH = h;
      setGlassFrost('rect');
      scheduleWave();
      return;
    }
    if (shape === s) return;
    shape = s;
    orb.classList.remove('rect');
    if (s === 'capsule') {
      orb.classList.add('capsule');
      orb.style.width = CAPSULE_W + 'px';
      orb.style.height = CAPSULE_H + 'px';
      orb.style.borderRadius = (CAPSULE_H / 2) + 'px';
      orb.style.marginLeft = (-CAPSULE_W / 2) + 'px';
      orb.style.marginTop = (-CAPSULE_H / 2) + 'px';
      setGlassFrost('capsule');
      curW = CAPSULE_W; curH = CAPSULE_H;
    } else {
      orb.classList.remove('capsule');
      orb.style.width = (ORB_R * 2) + 'px';
      orb.style.height = (ORB_R * 2) + 'px';
      orb.style.borderRadius = '50%';
      orb.style.marginLeft = (-ORB_R) + 'px';
      orb.style.marginTop = (-ORB_R) + 'px';
      setGlassFrost('ball');
      curW = ORB_R * 2; curH = ORB_R * 2;
    }
    scheduleWave();
  }
  function scheduleWave() {
    // 尺寸变了 350ms 后重测声波画布（等 morph 完成）
    clearTimeout(sizeTimer);
    sizeTimer = setTimeout(sizeWave, 380);
    sizeWave();
  }
  let sizeTimer = 0;

  /** 指路/退场/待命前把球复原为圆形（除非正在语音态，语音态由 abortListening 处理） */
  function resetToBall() {
    if (shape !== 'ball') setShape('ball');
  }

  // ================= 教学指路指令 =================
  function flyIn(edge) {
    if (listening) abortListening(); // 语音态下进入指路：先退出语音态
    else resetToBall();
    const cx = window.innerWidth / 2, cy = window.innerHeight / 2;
    const starts = {
      left: { x: -40, y: cy },
      right: { x: window.innerWidth + 40, y: cy },
      top: { x: cx, y: -40 },
      bottom: { x: cx, y: window.innerHeight + 40 },
    };
    const s = starts[edge] || starts.left;
    px = s.x; py = s.y; vx = 0; vy = 0;
    tx = cx; ty = cy - 120;
    targetRect = null;
    bubbleText = '';
    mode = 'guide';
    guideState = 'flying';
  }

  function goTo(rect, bubble) {
    if (listening) abortListening();
    else resetToBall();
    refreshBackdrop(); // 起飞前截屏：透镜本体已不需实层（纯透明），此屏供指路文字气泡用
    tx = rect.x + rect.width / 2;
    ty = rect.y + rect.height / 2;
    targetRect = rect;
    bubbleText = bubble || '';
    stopThinking();
    mode = 'guide';
    guideState = 'flying';
  }

  function goToPosition(position, bubble) {
    if (listening) abortListening();
    else resetToBall();
    refreshBackdrop(); // 同 goTo：起飞前截屏供指路气泡
    tx = position.x; ty = position.y;
    targetRect = null;
    bubbleText = bubble || '';
    stopThinking();
    mode = 'guide';
    guideState = 'flying';
  }

  function startThinking(text) {
    thinking = true;
    thinkText = text || '';
    thinkStart = performance.now();
    orb.classList.add('busy'); // 星芒缓旋（#orb.busy #spark：spark-spin）
    if (mode === 'follow') {
      // 异常时序：未召唤先思考，飞入中心待命
      flyIn('left');
    }
  }
  function stopThinking() {
    thinking = false;
    thinkText = '';
    orb.classList.remove('busy');
  }
  function setBubble(text) { bubbleText = text || ''; stopThinking(); }
  function clear() { targetRect = null; bubbleText = ''; }

  function flyOut() {
    if (listening) abortListening();
    else resetToBall();
    tx = px < window.innerWidth / 2 ? -80 : window.innerWidth + 80;
    ty = py;
    targetRect = null;
    bubbleText = '';
    stopThinking();
    mode = 'guide';
    guideState = 'flying';
  }

  function setIdle() {
    if (listening) abortListening();
    else resetToBall();
    mode = 'guide';
    guideState = 'idle';
    targetRect = null;
    bubbleText = '';
  }

  /** 回跟随态：清指路残留，球继续贴鼠标右下角（打字卡打开时用） */
  function setFollow() {
    if (listening) abortListening(); // 防御：正常流程 voiceAbort 已先撤胶囊
    else resetToBall();
    targetRect = null;
    bubbleText = '';
    stopThinking();
    mode = 'follow';
    guideState = 'idle';
  }

  // ================= 鼠标画圈（lasso）：橙色用户笔迹 + 渐隐 =================
  // 橙 #F97316 = 用户主动发起的动作色（与 textcard 替换按钮同源）；
  // 精灵自己的指路圈是白色——「用户圈」和「精灵圈」一眼可分。
  function startLasso(points, rect, bubble) {
    if (!points || points.length < 2) return;
    rideTrail = null; // 收笔成功：进行中墨迹交给正式橙圈，避免双线
    lassoPts = points;
    lassoRect = rect || null;
    lassoBubble = bubble || '';
    lassoStart = performance.now();
    lassoAlpha = 1;
    lassoDying = false;
  }

  // ================= 圈选 2.0：dwell 收笔 + 闭合粗检（任务书 §4.2/§4.3） =================
  // 采集为「移动触发制」：静止即断流，dwell = DWELL_MS 内无新点 → 收笔。
  // 第二收笔通道：pointerRideStop（开口说话后 ASR 提交/双击/Esc）→ 未闭合墨迹直接渐隐。
  function onRidePoint(pt) {
    if (!pt || typeof pt.x !== 'number') return;
    if (rideTrailAlpha < 1) rideTrailAlpha = 1; // 首点即亮（初始 0 的坑）；渐隐中被新笔画覆盖也拉回
    if (!rideTrail) rideTrail = [];
    rideTrail.push(pt);
    clearTimeout(dwellTimer);
    dwellTimer = setTimeout(function () {
      dwellTimer = null;
      if (rideTrail && rideTrail.length >= 10 && closesLikeLoop(rideTrail)) {
        // 收笔成功 → 主进程暂存轨迹 + 永久橙圈反馈（新 lasso 指令接管渲染）
        if (api && api.strokeFinish) api.strokeFinish(rideTrail.map(function (p) { return { x: p.x, y: p.y }; }));
        rideTrail = null;
      } else {
        // 非圈墨迹：渐隐丢弃，不打扰用户
        rideTrailAlpha = 1; // draw 循环里按非活跃渐隐
      }
    }, DWELL_MS);
  }

  /** 采集停止（语音回合结束/双击/Esc/撤胶囊）：未闭合墨迹渐隐丢弃 */
  function onRideStop() {
    clearTimeout(dwellTimer);
    dwellTimer = null;
    if (rideTrail && rideTrail.length >= 10 && closesLikeLoop(rideTrail)) {
      // 停止前刚好静止收笔：也结算一次（防用户画完圈立即提交语音的竞态）
      if (api && api.strokeFinish) api.strokeFinish(rideTrail.map(function (p) { return { x: p.x, y: p.y }; }));
      rideTrail = null;
      return;
    }
    rideTrailAlpha = 1; // draw 循环里渐隐
  }

  /** 闭合粗检（本地预检，只挡明显无效墨迹，不做识别——任务书 §4.3） */
  function closesLikeLoop(pts) {
    if (!pts || pts.length < 10) return false;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of pts) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    const diag = Math.hypot(maxX - minX, maxY - minY);
    if (diag < 40) return false; // 太小不成圈（屏幕像素）
    const a = pts[0], b = pts[pts.length - 1];
    return Math.hypot(a.x - b.x, a.y - b.y) < diag * 0.25; // 起终点距离 < 对角线 25% → 视作闭合
  }

  function fadeOutLasso() {
    if (lassoPts) lassoDying = true; // draw 循环里逐帧衰减至消失
  }

  function drawLasso() {
    if (!lassoPts || lassoPts.length < 2) return;
    if (lassoDying) {
      lassoAlpha -= 0.06; // 60fps 下约 0.3s 消失
      if (lassoAlpha <= 0) {
        lassoPts = null; lassoRect = null; lassoBubble = '';
        lassoDying = false; lassoAlpha = 0;
        return;
      }
    }
    const a = lassoAlpha;
    sctx.save();
    sctx.beginPath();
    sctx.moveTo(lassoPts[0].x, lassoPts[0].y);
    for (let i = 1; i < lassoPts.length; i++) sctx.lineTo(lassoPts[i].x, lassoPts[i].y);
    sctx.closePath();
    // 极淡暖色填充：提示“圈住的区域”，不遮挡内容
    sctx.fillStyle = 'rgba(249,115,22,' + (0.05 * a).toFixed(3) + ')';
    sctx.fill();
    // 笔迹：橙描边 + 自发光
    sctx.lineWidth = 3;
    sctx.lineJoin = 'round';
    sctx.lineCap = 'round';
    sctx.strokeStyle = 'rgba(249,115,22,' + (0.85 * a).toFixed(3) + ')';
    sctx.shadowColor = 'rgba(249,115,22,0.35)';
    sctx.shadowBlur = 6;
    sctx.stroke();
    sctx.restore();
  }

  // ================= 语音胶囊态（MediaRecorder 录音 → 主进程百炼 ASR） =================
  const sttEl = document.getElementById('stt');
  let mediaRec = null;      // MediaRecorder 实例
  let audioChunks = [];     // 录音分片

  function toggleVoice() {
    if (listening) finishListening();
    else startListening();
  }

  async function startListening() {
    listening = true;
    setShape('capsule');
    // 语音态也跟随：胶囊贴鼠标右下（大间距，不盖光标/圈画区）；不再停原地
    mode = 'follow';
    guideState = 'idle';
    if (sttEl) sttEl.textContent = '在听…说完再按一次提交';
    await initMic();
    if (!listening) return; // initMic 期间被双击第二击 abort：不启动录音，避免麦克风泄漏
    startRecording();
  }

  /** 松开提交：停录音 → 拼块 → base64 → 主进程识别 → asrResult 回来后提交 Agent */
  function finishListening() {
    if (!listening) return;
    listening = false;
    if (mediaRec && mediaRec.state === 'recording') {
      mediaRec.onstop = function () {
        const blob = new Blob(audioChunks, { type: mediaRec.mimeType || 'audio/webm' });
        blobToWavDataUrl(blob, function (dataUrl) {
          if (api && api.sendAsrAudio) {
            if (sttEl) sttEl.textContent = '识别中…';
            api.sendAsrAudio(dataUrl);
          }
          releaseMic();
        });
      };
      try { mediaRec.stop(); } catch (_) { releaseMic(); }
    } else {
      releaseMic();
    }
  }

  /** 中止语音态（不提交）：进入指路/退场/改用打字时调用；未在录音则无副作用 */
  function abortListening() {
    if (!listening) return; // 幂等护栏：非录音态不动形状，避免误碰指路透镜等状态
    listening = false;
    if (mediaRec && mediaRec.state === 'recording') {
      mediaRec.onstop = null;
      try { mediaRec.stop(); } catch (_) {}
    }
    releaseMic();
    if (sttEl) sttEl.textContent = '';
    setShape('ball');
  }

  function startRecording() {
    if (!micStream) return;
    audioChunks = [];
    try {
      mediaRec = new MediaRecorder(micStream);
      mediaRec.ondataavailable = function (e) {
        if (e.data && e.data.size > 0) audioChunks.push(e.data);
      };
      mediaRec.start(250); // 250ms 分片，降低峰值内存
    } catch (e) {
      report('voice', 'MediaRecorder 失败: ' + e);
    }
  }

  function blobToDataUrl(blob, cb) {
    const fr = new FileReader();
    fr.onload = function () { cb(String(fr.result)); };
    fr.onerror = function () { cb(''); };
    fr.readAsDataURL(blob);
  }

  /** webm/opus → 16k 单声道 wav：MediaRecorder 只能录 webm，但百炼接口声明 format:'wav'，渲染层转码对齐 */
  function blobToWavDataUrl(blob, cb) {
    if (!audioCtx) { blobToDataUrl(blob, cb); return; }
    blob.arrayBuffer().then(function (ab) {
      audioCtx.decodeAudioData(ab).then(function (src) {
        const target = 16000;
        const len = Math.max(1, Math.ceil(src.duration * target));
        const mix = new Float32Array(len);
        const ratio = src.sampleRate / target;
        for (let c = 0; c < src.numberOfChannels; c++) {
          const data = src.getChannelData(c);
          for (let i = 0; i < len; i++) {
            mix[i] += data[Math.min(data.length - 1, Math.floor(i * ratio))] / src.numberOfChannels;
          }
        }
        const buf = new ArrayBuffer(44 + len * 2);
        const v = new DataView(buf);
        const ws = function (off, s) { for (let j = 0; j < s.length; j++) v.setUint8(off + j, s.charCodeAt(j)); };
        ws(0, 'RIFF'); v.setUint32(4, 36 + len * 2, true); ws(8, 'WAVE');
        ws(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
        v.setUint32(24, target, true); v.setUint32(28, target * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
        ws(36, 'data'); v.setUint32(40, len * 2, true);
        for (let k = 0; k < len; k++) {
          const s = Math.max(-1, Math.min(1, mix[k]));
          v.setInt16(44 + k * 2, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
        }
        blobToDataUrl(new Blob([buf], { type: 'audio/wav' }), cb);
      }).catch(function () { blobToDataUrl(blob, cb); }); // 解不了时原样发，不阻塞链路
    }).catch(function () { cb(''); });
  }

  /** 百炼 ASR 识别结果：胶囊显示后提交 Agent 链路，随后回球 */
  function onAsrResult(text) {
    const t = String(text || '').trim();
    if (sttEl) sttEl.textContent = t ? '收到：' + t : '没听到，再试一次';
    if (t && api && api.submitVoice) api.submitVoice(t);
    setTimeout(function () {
      setShape('ball');
      if (sttEl) sttEl.textContent = '';
    }, 900);
  }

  // ================= 麦克风 / 声波 =================
  async function initMic() {
    if (audioCtx) { if (audioCtx.state === 'suspended') audioCtx.resume(); return; }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      micStream = stream;
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.7;
      audioCtx.createMediaStreamSource(stream).connect(analyser);
      // 不 connect(destination)：不播放监听，避免回授
    } catch (e) {
      report('mic', e && e.name ? e.name : e);
    }
  }

  function releaseMic() {
    if (micStream) {
      micStream.getTracks().forEach(function (t) { t.stop(); });
      micStream = null;
    }
    if (audioCtx) {
      audioCtx.close().catch(function () {});
      audioCtx = null; analyser = null;
    }
  }

  /** 当前音量 0~1（时域 RMS，低通平滑） */
  function readVolume() {
    if (!analyser) return 0;
    const buf = new Uint8Array(analyser.fftSize);
    analyser.getByteTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) {
      const v = (buf[i] - 128) / 128;
      sum += v * v;
    }
    return Math.min(1, Math.sqrt(sum / buf.length) * 4);
  }

  /** 声波可视化：4 条正弦波，振幅随音量变化（静音平缓、说话活跃） */
  function drawWave(now) {
    if (wave.width === 0 || wave.height === 0) return;
    wctx.clearRect(0, 0, wave.width, wave.height);
    if (!listening) return;
    const dpr = window.devicePixelRatio || 1;
    const W = wave.width, H = wave.height;
    const targetVol = readVolume();
    volSmooth += (targetVol - volSmooth) * 0.25; // 低通，防跳
    orb.style.setProperty('--vol', volSmooth.toFixed(3)); // 音量光环（#orb.capsule::before）随说话膨胀

    const N = 4;
    const amp = (2.0 + volSmooth * 15.0) * dpr; // 振幅：安静 ~2px，说话 ~17px
    for (let k = 0; k < N; k++) {
      const freq = 0.55 + k * 0.4;              // 各条频率错开
      const phase = now * 0.004 * (1 + k * 0.25) + k * 1.9;
      const yMid = H / 2;
      const yAmp = amp * (0.55 + 0.45 * Math.sin(now * 0.0015 + k * 2.1));
      wctx.beginPath();
      for (let x = 0; x <= W; x += 2) {
        const t = x / W;
        const y = yMid + Math.sin(t * Math.PI * 2 * freq + phase) * yAmp;
        if (x === 0) wctx.moveTo(x, y); else wctx.lineTo(x, y);
      }
      wctx.strokeStyle = 'rgba(90,105,130,' + (0.32 + 0.38 * (1 - k / N)).toFixed(3) + ')';
      wctx.lineWidth = 1.3 * dpr;
      wctx.lineCap = 'round';
      wctx.stroke();
    }
  }

  // ================= 主循环 =================
  function update(now) {
    const dt = Math.min(0.05, (now - lastT) / 1000 || 0.016);
    lastT = now;
    hoverPhase += dt * 2.2;

    // 目标：follow 跟鼠标右下角；guide 由指令设置。
    // 胶囊态（语音）用大间距：胶囊 160×44，小偏移会盖住光标和圈画区；
    // 屏幕右/下缘 clamp 防胶囊出屏。
    if (mode === 'follow') {
      if (shape === 'capsule') {
        tx = Math.min(mouse.x + CAPSULE_W / 2 + 24, window.innerWidth - CAPSULE_W / 2 - 6);
        ty = Math.min(mouse.y + 84, window.innerHeight - CAPSULE_H / 2 - 6);
      } else {
        tx = mouse.x + FOLLOW_DX;
        ty = mouse.y + FOLLOW_DY;
      }
    }

    // 弹簧-阻尼：v += (target - pos)*K - v*C
    vx += ((tx - px) * SPRING_K - vx * SPRING_C) * dt;
    vy += ((ty - py) * SPRING_K - vy * SPRING_C) * dt;
    px += vx * dt;
    py += vy * dt;

    // guide 到达判定：距离近且动能小 → flying 转 pointing；flyingOut 回 follow
    if (mode === 'guide' && guideState === 'flying') {
      const dx = tx - px, dy = ty - py;
      const d2 = dx * dx + dy * dy;
      const sp2 = vx * vx + vy * vy;
      if (d2 < 9 && sp2 < 2500) {
        px = tx; py = ty; vx = 0; vy = 0;
        const outOfScreen = px < -40 || px > window.innerWidth + 40;
        if (outOfScreen) {
          mode = 'follow'; // 退场完成，回跟随
        } else {
          guideState = 'pointing';
          // 视情况变形状：有矩形目标 → 球 morph 成贴合目标的液态玻璃圆角矩形；
          // 无矩形（纯定位大区域）→ 保持圆形
          if (targetRect) {
            const pad = 6;
            setShape('rect', targetRect.width + pad * 2, targetRect.height + pad * 2);
          } else {
            setShape('ball');
          }
        }
      }
    }

    // 写球位置（弹簧逐帧，不参与 CSS transition）；玻璃实层同步平移看「真实桌面区域」
    orb.style.transform = 'translate3d(' + px.toFixed(1) + 'px,' + py.toFixed(1) + 'px,0)';
    syncBackdropPos(bdEl, px, py, curW, curH);
  }

  function draw() {
    sctx.clearRect(0, 0, stage.width, stage.height);
    // 指路反馈：不再画跟随鼠标的高亮框（指路靠精灵球飞行定位）；
    // 文字气泡 = 玻璃 DOM（磨砂+折射+镜面环），贴鼠标右下角（不挡鼠标本体）
    if (bubbleText && mode === 'guide' && (guideState === 'pointing' || guideState === 'idle')) {
      showTextBubble(bubbleText);
      // 滞回定位：默认鼠标右下（净空 24/18 对称），贴边翻另一侧后需反向 24px 才翻回
      const pg = placeAdjacent('guide', mouse.x, mouse.y, bubbleW, bubbleH, 24, 24, 18, 18, true, true);
      placeBubble(bubbleEl, bubbleBd, bubbleW, bubbleH, pg.bx, pg.by);
    } else if (lassoPts && !lassoDying && lassoBubble && performance.now() - lassoStart < 8000) {
      // 圈选气泡：X 居中不翻；Y 默认圈上方（间隙 12），贴上缘翻圈下方（圈底 +12），富余 24px 翻回
      showTextBubble(lassoBubble);
      if (lassoRect) {
        const pl = placeAdjacent('lasso', lassoRect.x + lassoRect.width / 2, lassoRect.y,
                                 bubbleW, bubbleH, 0, 0, lassoRect.height + 12, 12, false, true, 1, -1);
        placeBubble(bubbleEl, bubbleBd, bubbleW, bubbleH, pl.bx, pl.by);
      } else {
        // 无锚点圈（罕见兕底）：随鼠标右下
        placeBubble(bubbleEl, bubbleBd, bubbleW, bubbleH, mouse.x + 24, mouse.y + 18);
      }
    } else {
      hideTextBubble();
    }
    // 思考气泡：X 居中不翻；Y 默认悬精灵上方（间隙 44），贴上缘翻下方（间隙 12），富余 24px 翻回
    if (thinking && mode !== 'follow') {
      showThinkBubble(thinkText);
      const pt = placeAdjacent('think', px, py, thinkW, thinkH, 0, 0, 12, 44, false, true, 1, -1);
      placeBubble(thinkEl, thinkBd, thinkW, thinkH, pt.bx, pt.by);
    } else {
      hideThinkBubble();
    }
    // 用户画圈层：最上层（用户输入优先于精灵反馈）
    if (lassoPts) {
      drawLasso();
    }
    // 圈选 2.0 进行中墨迹：浅橙细线实时跟随；
    // dwellTimer 存活 = 笔画仍在进行（保持亮）；计时器已清 = 判定完毕/停止 → 渐隐归零
    // （收笔成功时 strokeFinish 上报后主进程下发 lasso 指令 → startLasso 已清 rideTrail，正式橙圈接管）
    if (rideTrail && rideTrail.length > 1) {
      if (!dwellTimer) {
        rideTrailAlpha -= 0.03; // 约 0.55s 消失
        if (rideTrailAlpha <= 0) { rideTrail = null; }
      }
      if (rideTrail) {
        // 进行中墨迹：与正式橙圈同视觉强度（3.5px + 0.8 透明度 + 发光）——
        // 之前 2.5px@0.55 在杂色桌面上几乎看不见（用户实测「不显示橙色轨迹」的根因，
        // 链路本身是通的：Playwright 实证橙色像素渲染正常）
        sctx.save();
        sctx.strokeStyle = 'rgba(249, 115, 22, ' + (0.8 * Math.max(0, rideTrailAlpha)).toFixed(3) + ')';
        sctx.lineWidth = 3.5;
        sctx.lineJoin = 'round';
        sctx.lineCap = 'round';
        sctx.shadowColor = 'rgba(249, 115, 22, 0.3)';
        sctx.shadowBlur = 5;
        sctx.beginPath();
        sctx.moveTo(rideTrail[0].x, rideTrail[0].y);
        for (let i = 1; i < rideTrail.length; i++) sctx.lineTo(rideTrail[i].x, rideTrail[i].y);
        sctx.stroke();
        sctx.restore();
      }
    }
  }

  function loop(now) {
    update(now);
    draw();
    drawWave(now);
    requestAnimationFrame(loop);
  }

  // 初始 ball 态：挂 iOS 液态玻璃磨砂 + 截一次屏供实层（setShape 初始不触发；
  // 放尾部避开 let 声明的 TDZ）
  setGlassFrost('ball');
  refreshBackdrop();

  if (api) api.ready();
  requestAnimationFrame(loop);
})();
