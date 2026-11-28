/**
 * 覆盖层渲染：跟随鼠标的蓝色星芒精灵 + 语音胶囊（声波可视化）+ 教学指路层。
 *
 * 状态模型：
 *   mode: 'follow'  默认 —— 星芒弹簧惯性跟随鼠标右下角（语音/打字时也跟随：鼠标伴侣不离手）
 *         'guide'   教学态 —— 召唤后精灵飞到目标按钮圈住指路
 *   shape: 'ball' | 'capsule' | 'rect'
 *
 * 精灵是 DOM #orb（白底扁平：ball 纯蓝星芒 / voice 原位竖条音频 / rect 蓝环；
 * 旧 capsule 白卡保留但语音不再使用），内部 #wave 画声波/竖条；
 * 拖尾画在 #stage canvas 上，气泡是独立白卡 DOM。
 * 中心位置由弹簧积分器逐帧写 transform（不参与 CSS transition）。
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
  const attachStrip = document.getElementById('attachstrip');
  if (!stage || !orb || !wave) { report('init', 'missing #stage/#orb/#wave'); return; }
  const sctx = stage.getContext('2d');
  const wctx = wave.getContext('2d');

  // ---- 常量 ----
  const ORB_R = 11;                 // 星芒半径（直径 22px：四角星角细腰窄，视觉重量 ≈ 16px 圆球，随行不抢镜）
  const CAPSULE_W = 160, CAPSULE_H = 44; // 旧语音胶囊尺寸（保留回滚；新语音态用 ball + #orb.voice 小图标）
  const FOLLOW_DX = 24, FOLLOW_DY = 24;  // 跟随偏移：星芒中心在光标右下 24px，离箭头热点更远、不挡点击
  const SPRING_K = 700;             // 弹簧刚度（跟手度：越大越贴手；稳态滞后≈速度×C/K≈5%）
  const SPRING_C = 38;              // 阻尼（惯性/回弹；ζ≈0.72，跟得快又不过冲）

  // ---- 弹簧物理 ----
  let px = -200, py = -200;   // 当前位置（球中心，DIP）
  let vx = 0, vy = 0;         // 速度
  let tx = 0, ty = 0;         // 目标
  let mouse = { x: -200, y: -200 };
  let lastT = 0;
  let lastDrawX = -999, lastDrawY = -999; // 上次写入 DOM 的位置（0.5px 阈值节流）

  // ---- 蓝色鼠标拖尾（只在语音/打字态出现，2026-11-25 v2：更长、更连续、去掉逐帧模糊）----
  // 手感：尾巴长短改 TRAIL_MS；粗细/亮度改下面 stamp 参数（trailSprite 的半径/透明度）。
  const TRAIL_MS = 520;            // 拖尾记忆时长（ms）：越长尾巴越长
  const TRAIL_MAX_PTS = 64;        // 采样点上限
  const TRAIL_MIN_STEP = 2;        // 移动 ≥2 DIP 才记点（滤掉抖动）
  const TRAIL_TELEPORT = 220;      // 单帧跳变 >220 DIP 视为瞬移：清空重来（防跨屏拉一条直线）
  let trailPts = [];               // [{x,y,t}]（DIP）
  let trailLast = null;

  // 预渲染柔光笔刷（radial gradient）。拖尾用「沿路径盖章」的方式画：
  //  - 连续（相邻 stamp 间距 5 DIP，半径到 10 DIP，完全重叠 → 不再一段一段）；
  //  - 柔光（笔刷自带高斯式渐变），且**零逐帧 ctx.filter 模糊**——
  //    之前每帧 blur 一次全屏描边是"桌面卡、语音栏不跟手"的根因。
  let trailSprite = null;
  function initTrailSprite() {
    const S = 64;
    const c = document.createElement('canvas');
    c.width = S; c.height = S;
    const g = c.getContext('2d');
    const grad = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
    grad.addColorStop(0, 'rgba(150,185,255,0.95)');
    grad.addColorStop(0.35, 'rgba(59,111,245,0.55)');
    grad.addColorStop(0.72, 'rgba(42,91,224,0.20)');
    grad.addColorStop(1, 'rgba(42,91,224,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, S, S);
    trailSprite = c;
  }
  initTrailSprite();

  // ---- 模式 / 形状 ----
  let mode = 'follow';        // follow | guide（语音态也 follow：胶囊大间距贴鼠标右下）
  let guideState = 'idle';    // guide 内部：idle | flying | pointing
  let shape = 'ball';

  // ---- 指路层状态 ----
  let targetRect = null;
  let bubbleText = '';
  let thinking = false, thinkText = '', thinkStart = 0;

  // ---- 光标动效（双层光标的动态层）：鼠标即灵标本体，流光溢彩（豆包风格） ----
  // idle=静态蓝箭头（系统 .cur 保底，overlay 不画）；listen=流光随音量呼吸扩散；think=高亮弧加速旋转。
  // 实现：色环描边/双层发光 = 启动时预生成位图（零逐帧开销）；每帧只 drawImage + 3 段高亮弧。
  let cursorFX = 'idle';
  // 光标接管总开关（与 main/cursor-takeover.ts 的 CURSORMIND_CURSOR 保持一致）：
  // 关闭时既不隐藏系统光标、也不在 overlay 上画「箭头+流光」——否则会和真光标叠成两只。
  let CURSOR_TAKEOVER_ENABLED = false;
  // 光标 UI 小样：保留系统光标（静态自定义图），overlay 只画音量辉光，不 blank
  let CURSOR_GLOW_ONLY = false;
  const cursorImg = new Image();
  cursorImg.src = './assets/cursor-base.png'; // 圆润蓝箭头（与系统 .cur 同图）
  const CURSOR_W = 49, CURSOR_H = 56;         // 原图 512×584 等比；热点 = 尖端 (7,0)
  // —— 色相序列：青→蓝→紫→深粉→粉→橙→黄（沿轮廓循环）——
  const FX_HUES = [186, 225, 265, 300, 330, 20, 50];
  function fxHueAt(t) {
    const p = t * FX_HUES.length;
    const i = Math.floor(p) % FX_HUES.length;
    const j = (i + 1) % FX_HUES.length;
    const f = p - Math.floor(p);
    const a = FX_HUES[i], b = FX_HUES[j];
    const d = ((b - a + 540) % 360) - 180;
    return (a + d * f + 360) % 360;
  }
  const FX_PAD = 12;
  let CUR_OUTLINE = null;   // 真实轮廓（PNG 像素追踪，img.onload 后就绪）
  let fxRing = null, fxSoft = null, fxInner = null; // 色环位图（轮廓就绪后生成）
  let fxLine = null, FX_NORMALS = null;             // 散射母线位图 / 轮廓外法线表（粒子飞散方向）

  function fxBlur(src, blurPx) {
    const c = document.createElement('canvas');
    c.width = src.width; c.height = src.height;
    const g = c.getContext('2d');
    g.filter = 'blur(' + blurPx + 'px)';
    g.drawImage(src, 0, 0);
    return c;
  }
  function makeRing(width, light, alpha) {
    const c = document.createElement('canvas');
    c.width = CURSOR_W + FX_PAD * 2; c.height = CURSOR_H + FX_PAD * 2;
    const g = c.getContext('2d');
    g.translate(FX_PAD, FX_PAD);
    g.lineWidth = width; g.lineCap = 'round'; g.lineJoin = 'round';
    g.globalAlpha = alpha;
    for (let i = 0; i < CUR_OUTLINE.length; i++) {
      const p0 = CUR_OUTLINE[i], p1 = CUR_OUTLINE[(i + 1) % CUR_OUTLINE.length];
      g.strokeStyle = 'hsl(' + fxHueAt(i / CUR_OUTLINE.length).toFixed(0) + ', 100%, ' + light + '%)';
      g.beginPath(); g.moveTo(p0[0], p0[1]); g.lineTo(p1[0], p1[1]); g.stroke();
    }
    return c;
  }

  /** 从 PNG 像素追踪真实外轮廓：逐行扫 alpha 左右边界（箭头每行单连续段，
   *  左链+右链反转拼闭环）→ 等弧长重采样 160 点 → 缩放到 49×56 显示坐标。
   *  手工顶点近似已弃（描边歪进本体里的根因——PNG 圆角比近似顶点夸张得多）。 */
  function traceCursorOutline() {
    try {
      const c = document.createElement('canvas');
      c.width = 512; c.height = 584;
      const g = c.getContext('2d', { willReadFrequently: true });
      g.drawImage(cursorImg, 0, 0);
      const d = g.getImageData(0, 0, 512, 584).data;
      const left = [], right = [];
      for (let y = 0; y < 584; y++) {
        let xl = -1, xr = -1;
        for (let x = 0; x < 512; x++) {
          if (d[(y * 512 + x) * 4 + 3] > 96) { if (xl < 0) xl = x; xr = x; }
        }
        if (xl >= 0) { left.push([xl, y]); right.push([xr, y]); }
      }
      if (left.length < 8) return;
      const ringRaw = left.concat(right.slice().reverse()); // 顺时针闭环
      // 等弧长重采样 → 160 点，同时缩放到显示坐标
      const k = CURSOR_W / 512;
      const lens = []; let total = 0;
      for (let i = 0; i < ringRaw.length; i++) {
        const a = ringRaw[i], b = ringRaw[(i + 1) % ringRaw.length];
        const l = Math.hypot((b[0] - a[0]) * k, (b[1] - a[1]) * k);
        lens.push(l); total += l;
      }
      const STEP = total / 160;
      const out = [];
      let acc = 0, si = 0;
      for (let dd = 0; dd < total; dd += STEP) {
        while (acc + lens[si] < dd && si < lens.length) { acc += lens[si]; si++; }
        const a = ringRaw[si], b = ringRaw[(si + 1) % ringRaw.length];
        const t = (dd - acc) / (lens[si] || 1);
        out.push([(a[0] + (b[0] - a[0]) * t) * k, (a[1] + (b[1] - a[1]) * t) * k]);
      }
      CUR_OUTLINE = out;
      fxRing = makeRing(2.2, 66, 0.92);
      fxSoft = fxBlur(fxRing, 9);
      fxInner = fxBlur(fxRing, 3);
      fxLine = makeRing(1.5, 70, 1.0);  // 细亮彩线：散射扩散波的母本（每波一次 drawImage 缩放）
      // 外向法线表：切线旋转 90°，dot 中心校正朝外，归一化（粒子沿法线飞散）
      let cx = 0, cy = 0;
      for (let i = 0; i < CUR_OUTLINE.length; i++) { cx += CUR_OUTLINE[i][0]; cy += CUR_OUTLINE[i][1]; }
      cx /= CUR_OUTLINE.length; cy /= CUR_OUTLINE.length;
      FX_NORMALS = CUR_OUTLINE.map(function (p, i) {
        const a = CUR_OUTLINE[(i - 1 + CUR_OUTLINE.length) % CUR_OUTLINE.length];
        const b = CUR_OUTLINE[(i + 1) % CUR_OUTLINE.length];
        let nx = b[1] - a[1], ny = -(b[0] - a[0]);
        if (nx * (p[0] - cx) + ny * (p[1] - cy) < 0) { nx = -nx; ny = -ny; }
        const l = Math.hypot(nx, ny) || 1;
        return [nx / l, ny / l];
      });
    } catch (e) {
      report('cursorfx', 'outline trace 失败: ' + e);
    }
  }
  /** 主进程配置：enabled=替换系统光标；glowOnly=保留系统光标，只叠加音量辉光 */
  function applyCursorConfig(cmd) {
    CURSOR_TAKEOVER_ENABLED = !!cmd.enabled;
    CURSOR_GLOW_ONLY = !!cmd.glowOnly;
    document.body.classList.toggle('cursor-ui', CURSOR_TAKEOVER_ENABLED);
    document.body.classList.toggle('cursor-glow-only', CURSOR_GLOW_ONLY);
    if (CURSOR_TAKEOVER_ENABLED && !CURSOR_GLOW_ONLY) {
      if (cursorImg.complete && cursorImg.naturalWidth > 0) traceCursorOutline();
      else cursorImg.onload = traceCursorOutline;
    }
  }

  if (CURSOR_TAKEOVER_ENABLED) {
    if (cursorImg.complete && cursorImg.naturalWidth > 0) traceCursorOutline();
    else cursorImg.onload = traceCursorOutline;
  }

  let fxOffset = 0;   // 高亮弧相位（draw 循环推进）
  // —— 散射流光：轮廓形扩散波 + 法线粒子飞散（listen 音量驱动节奏；think 恒速环绕甩出）——
  // 可调手感：波间隔 waveGap（1.15-vol*0.55 s）、粒子速率（2+vol*40 /s）、外飞速度 sp（20-50 px/s）、
  //           粒子寿命（0.55-0.9s）、波扩散速率（s += 1.1/s）——实测偏弱/偏强单点改这里
  let fxParts = [];      // 粒子 [{x,y,vx,vy,hue,life,max,w}]（stage 坐标）
  let fxWaves = [];      // 扩散波 [{s,a}]（s=轮廓缩放倍数，a=透明度）
  let fxWaveAcc = 0;     // 波发射计时（s）
  let fxEmitAcc = 0;     // 粒子发射累积器（个）
  let fxLastT = 0;       // 上一帧时间戳（drawCursorFX 自算 dt）

  // ===== 光标 UI 小样：保留系统自定义光标，只在它周围叠加音量辉光 =====
  let glowHalo = null;
  let glowParts = [], glowWaves = [], glowLastT = 0, glowEmitAcc = 0, glowWaveAcc = 0, glowHue = 0;
  function makeGlowHalo() {
    const c = document.createElement('canvas');
    const S = 256; c.width = S; c.height = S;
    const g = c.getContext('2d');
    const gr = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
    gr.addColorStop(0, 'rgba(130, 230, 255, 0.95)');
    gr.addColorStop(0.22, 'rgba(90, 150, 255, 0.55)');
    gr.addColorStop(0.5, 'rgba(185, 110, 255, 0.28)');
    gr.addColorStop(0.76, 'rgba(255, 110, 190, 0.12)');
    gr.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = gr; g.fillRect(0, 0, S, S);
    return c;
  }
  /** 音量驱动的彩色辉光 + 散射粒子/圆环（不画箭头，不碰系统光标） */
  function drawCursorGlow(now) {
    if (!glowHalo) glowHalo = makeGlowHalo();
    const vol = Math.max(0, Math.min(1, volSmooth || 0));
    const dt = glowLastT ? Math.min(0.05, (now - glowLastT) / 1000) : 0.016;
    glowLastT = now;
    const mx = mouse.x, my = mouse.y;
    sctx.save();
    sctx.globalCompositeOperation = 'lighter';
    // 柔光晕：说话越大越亮、越铺开
    const size = 150 + vol * 190;
    sctx.globalAlpha = 0.30 + vol * 0.5;
    sctx.drawImage(glowHalo, mx - size / 2, my - size / 2, size, size);
    // 第二层小核心，增强“炸开”感
    const core = 46 + vol * 60;
    sctx.globalAlpha = 0.18 + vol * 0.35;
    sctx.drawImage(glowHalo, mx - core / 2, my - core / 2, core, core);
    // 扩散圆环：音量越大越快
    glowWaveAcc += dt;
    const waveGap = 1.05 - vol * 0.55;
    if (glowWaveAcc >= waveGap) {
      glowWaveAcc = 0;
      glowWaves.push({ r: 18, a: 0.55, hue: (glowHue += 37) % 360 });
    }
    // 粒子：从光标周围向外散射
    glowEmitAcc += (3 + vol * 55) * dt;
    if (glowEmitAcc > 20) glowEmitAcc = 20;
    let budget = 14;
    while (glowEmitAcc >= 1 && glowParts.length < 80 && budget-- > 0) {
      glowEmitAcc -= 1;
      const a = Math.random() * Math.PI * 2;
      const r = 10 + Math.random() * 10;
      const sp = 35 + Math.random() * 60 + vol * 90;
      glowParts.push({
        x: mx + Math.cos(a) * r, y: my + Math.sin(a) * r,
        vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
        hue: (a * 180 / Math.PI + 190 + Math.random() * 40) % 360,
        life: 0.45 + Math.random() * 0.35, max: 0.8, w: 1 + Math.random() * 1.2,
      });
    }
    glowParts = glowParts.filter((q) => {
      q.x += q.vx * dt; q.y += q.vy * dt;
      q.vx *= (1 - dt * 0.9); q.vy *= (1 - dt * 0.9);
      q.life -= dt;
      return q.life > 0;
    });
    glowWaves = glowWaves.filter((w) => { w.r += dt * (60 + vol * 90); w.a -= dt * 0.75; return w.a > 0; });
    for (const w of glowWaves) {
      sctx.globalAlpha = Math.max(0, w.a);
      sctx.strokeStyle = 'hsl(' + Math.round(w.hue) + ', 100%, 72%)';
      sctx.lineWidth = 1.6;
      sctx.beginPath(); sctx.arc(mx, my, w.r, 0, Math.PI * 2); sctx.stroke();
    }
    sctx.lineCap = 'round';
    for (const q of glowParts) {
      sctx.globalAlpha = Math.max(0, q.life / q.max) * 0.85;
      sctx.strokeStyle = 'hsl(' + Math.round(q.hue) + ', 100%, 74%)';
      sctx.lineWidth = q.w;
      sctx.beginPath(); sctx.moveTo(q.x, q.y); sctx.lineTo(q.x - q.vx * 0.06, q.y - q.vy * 0.06); sctx.stroke();
    }
    sctx.restore();
  }

  function setCursorFX(fx) {
    if (!CURSOR_TAKEOVER_ENABLED) return; // 功能已停用：不动系统光标、不画流光
    if (fx === cursorFX) return;
    cursorFX = fx;
    if (!orbVisible || !api) return;
    if (fx === 'idle') {
      fxParts = []; fxWaves = []; fxWaveAcc = 0; fxEmitAcc = 0; // 散射残留清空（idle 不画，防闪残影）
      glowParts = []; glowWaves = []; glowEmitAcc = 0; glowWaveAcc = 0; glowLastT = 0;
      if (api.cursorImage) api.cursorImage();
    }
    else if (!CURSOR_GLOW_ONLY) {
      if (api.cursorBlank) api.cursorBlank(); // 老模式：藏系统光标，overlay 画箭头+流光
    }
  }
  /** 画光标本体 + 流光溢彩（draw 循环顶层；listen/think 态才画）
   *  三层：预生成双层发光位图 → 3 段白亮高亮弧（生长/旋转）→ 箭头 PNG → 色环描边。 */
  function drawCursorFX(now) {
    if (cursorFX === 'idle') return;
    if (CURSOR_GLOW_ONLY) { drawCursorGlow(now); return; } // 系统光标保留，只叠辉光
    if (!CUR_OUTLINE || !fxRing) return;
    const mx = mouse.x, my = mouse.y;
    const vol = volSmooth || 0;
    const isThink = cursorFX === 'think';
    sctx.save();
    // 热点 (7,0) 对齐鼠标位；绘制原点 = 光标左上角
    const ox = mx - 7, oy = my - 0;
    // —— ③ 双层发光（预生成位图，lighter）——
    sctx.globalCompositeOperation = 'lighter';
    const breath = isThink ? 0.95 : (0.8 + vol * 0.45); // 听：随音量呼吸；思考：恒亮
    sctx.globalAlpha = 0.42 * breath;
    sctx.drawImage(fxSoft, ox - FX_PAD, oy - FX_PAD);
    sctx.globalAlpha = 0.78 * breath;
    sctx.drawImage(fxInner, ox - FX_PAD, oy - FX_PAD);
    // —— ② 生长高亮弧：3 段白亮弧沿轮廓移动（听=随音量加速；思考=快速环绕）——
    const speed = isThink ? 0.0028 : (0.0011 + vol * 0.0016);
    fxOffset = (fxOffset + speed) % 1;
    const N = CUR_OUTLINE.length;
    const SEGLEN = 14;
    sctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
    sctx.lineWidth = 2.4;
    sctx.lineCap = 'round';
    for (let k = 0; k < 3; k++) {
      const head = Math.floor(((k / 3) + fxOffset) * N) % N;
      sctx.beginPath();
      for (let i = 0; i <= SEGLEN; i++) {
        const p = CUR_OUTLINE[(head + i) % N];
        if (i === 0) sctx.moveTo(ox + p[0], oy + p[1]); else sctx.lineTo(ox + p[0], oy + p[1]);
      }
      sctx.stroke();
    }
    // —— ②' 散射流光：轮廓形扩散波 + 法线粒子（lighter 继承高亮弧的混合态）——
    if (fxLine && FX_NORMALS) {
      const fxdt = fxLastT ? Math.min(0.05, (now - fxLastT) / 1000) : 0.016;
      fxLastT = now;
      // 波发射：listen 音量越大间隔越短（1.15s→0.6s）；think 0.5s 恒速环绕扩散
      fxWaveAcc += fxdt;
      const waveGap = isThink ? 0.5 : (1.15 - vol * 0.55);
      if (fxWaveAcc >= waveGap) { fxWaveAcc = 0; fxWaves.push({ s: 1.02, a: 0.5 }); }
      // 粒子发射：listen 静音 2/s → 说话 42/s（音量驱动散射强度）；think 26/s 恒速
      fxEmitAcc += (isThink ? 26 : 2 + vol * 40) * fxdt;
      if (fxEmitAcc > 20) fxEmitAcc = 20; // 卡顿恢复防雪崩
      let budget = 12;                     // 单帧发射上限
      while (fxEmitAcc >= 1 && fxParts.length < 90 && budget-- > 0) {
        fxEmitAcc -= 1;
        const idx = (Math.random() * N) | 0;
        const p = CUR_OUTLINE[idx], n = FX_NORMALS[idx];
        const sp = 20 + Math.random() * 30;                 // 法向外飞速度 px/s
        let vx2 = n[0] * sp + (Math.random() - 0.5) * 14;   // + 随机扰动
        let vy2 = n[1] * sp + (Math.random() - 0.5) * 14;
        if (isThink) {                                      // 思考态：切向甩出（环绕感）
          const sgn = Math.random() < 0.5 ? -1 : 1;
          vx2 += n[1] * 55 * sgn; vy2 += -n[0] * 55 * sgn;
        }
        fxParts.push({ x: ox + p[0], y: oy + p[1], vx: vx2, vy: vy2,
          hue: (fxHueAt(idx / N) + Math.random() * 24 - 12 + 360) % 360, // 与发射点轮廓色同源
          life: 0.55 + Math.random() * 0.35, max: 0.9, w: 1 + Math.random() });
      }
      fxParts = fxParts.filter(function (q) {
        q.x += q.vx * fxdt; q.y += q.vy * fxdt;
        q.vx *= (1 - fxdt * 0.7); q.vy *= (1 - fxdt * 0.7); // 散射减速，飘散感
        q.life -= fxdt;
        return q.life > 0;
      });
      fxWaves = fxWaves.filter(function (w2) {
        w2.s += fxdt * 1.1; w2.a -= fxdt * 0.5;
        return w2.a > 0;
      });
      // 波：细彩线母本围绕光标中心等比放大（每波一次 drawImage，零逐段开销）
      for (let wi = 0; wi < fxWaves.length; wi++) {
        const w2 = fxWaves[wi];
        sctx.globalAlpha = w2.a;
        sctx.drawImage(fxLine,
          ox + CURSOR_W / 2 - (FX_PAD + CURSOR_W / 2) * w2.s,
          oy + CURSOR_H / 2 - (FX_PAD + CURSOR_H / 2) * w2.s,
          (CURSOR_W + FX_PAD * 2) * w2.s, (CURSOR_H + FX_PAD * 2) * w2.s);
      }
      // 粒子：沿速度反向拖尾短线（轮廓色相，渐隐）
      sctx.lineCap = 'round';
      for (let pi = 0; pi < fxParts.length; pi++) {
        const q = fxParts[pi];
        sctx.globalAlpha = Math.max(0, q.life / q.max) * 0.85;
        sctx.strokeStyle = 'hsl(' + q.hue.toFixed(0) + ', 100%, 72%)';
        sctx.lineWidth = q.w;
        sctx.beginPath();
        sctx.moveTo(q.x, q.y);
        sctx.lineTo(q.x - q.vx * 0.08, q.y - q.vy * 0.08);
        sctx.stroke();
      }
    }
    // —— ① 箭头本体（PNG）——
    sctx.globalCompositeOperation = 'source-over';
    sctx.globalAlpha = 1;
    sctx.drawImage(cursorImg, ox, oy, CURSOR_W, CURSOR_H);
    // —— ①' 色环描边（贴顶，lighter）——
    sctx.globalCompositeOperation = 'lighter';
    sctx.globalAlpha = 0.9;
    sctx.drawImage(fxRing, ox - FX_PAD, oy - FX_PAD);
    sctx.restore();
  }

  // ---- 语音状态 ----
  let listening = false;
  let voiceFading = false;    // 语音结束的 260ms 视觉交叉淡化：白底/竖条先留住，星芒淡入后再撤
  let voiceFadeTimer = 0;
  let audioCtx = null, analyser = null, micStream = null;
  let volSmooth = 0;

  // ---- 圈选手势识别（2026-11-25 重构）----
  // 语音/打字态期间采集鼠标轨迹，静默识别"绕圈"手势；识别到就静默记下这一笔（不上报视觉反馈），
  // 等用户提问时把圈住区域裁图发给大模型。蓝色拖尾只在这两个输入态出现（rideSession）。
  let rideTrail = null;      // 本次手势的轨迹点列 [{x,y,t}]（DIP，主进程 pointerRide 发来）
  let dwellTimer = null;    // 静止收笔计时器
  const DWELL_MS = 600;     // 静止 600ms → 收笔（任务书 §5）
  const RIDE_SPEED_MIN = 240;       // DIP/s：圈选手势的最小速度（普通拖动够不到净转角，不会误判）
  const RIDE_TURN_MIN = 150;        // 度：窗口内净转角（直线≈0、来回≈0，绕圈才够）
  const RIDE_TURN_WINDOW_MS = 900;  // 转角/包围盒统计窗口
  const RIDE_ARC_MS = 900;          // 激活时回填多久的轨迹（保证整圈都在）
  const RIDE_BUF_MAX = 400;         // 静默缓冲上限（约 6s）
  const RIDE_MIN_DIAG = 70;         // DIP：圈的最小包围盒对角线（太小不算）
  const RIDE_TELEPORT = 5000;       // DIP/s：超过视为"光标瞬移"（脚本注入/切换显示器），该段轨迹作废
  let rideBuf = [];                 // 静默缓冲：全部点（不画）
  let rideAngles = [];              // [{t,a}] 净转角样本（滑动窗口）
  let rideTurn = 0;                 // 窗口内净转角（度）
  let rideActive = false;           // 圈选手势已激活（正在绕圈）
  let rideSession = false;          // 圈选采集会话中（语音/打字态）：蓝色拖尾只在这期间显示

  // ---- 图片附件照片堆（语音态；只展示，不可点） ----
  let attachItems = [];
  let attachEls = new Map();
  let lastAttachCount = 0;
  let capturing = false;
  let captureTimer = 0;
  let lastStripKey = '';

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

  // ================= 语音播放（overlay 始终可见；隐藏面板里的 WebAudio 会被冻结） =================
  let ttsQueue = [];
  let ttsPlaying = false;
  let ttsEndedNotified = false;
  let ttsStarted = false;
  const ttsEl = new Audio();
  ttsEl.preload = 'auto';
  ttsEl.addEventListener('ended', ttsPlayNext);
  ttsEl.addEventListener('playing', function () {
    if (ttsStarted) return; // 一条回答分多个 WAV 包，首声只上报一次
    ttsStarted = true;
    if (api && api.audioStarted) api.audioStarted();
  });

  let ttsCtx = null;
  let ttsNext = 0;
  let ttsPcmActive = false;
  let ttsPcmEnded = true;
  let ttsPcmStarted = false;
  let ttsDebugCount = 0;
  const ttsSources = new Set();

  function ttsNotifyEnded() {
    if (ttsEndedNotified) return;
    ttsEndedNotified = true;
    ttsStarted = false;
    if (api && api.audioEnded) api.audioEnded();
  }

  function ttsEnsureCtx() {
    if (!ttsCtx) {
      const Ctor = window.AudioContext || window.webkitAudioContext;
      if (!Ctor) return null;
      ttsCtx = new Ctor();
    }
    if (ttsCtx.state === 'suspended') {
      ttsCtx.resume().then(function () {
        if (api && api.audioDebug) api.audioDebug('overlay resume ok state=' + ttsCtx.state);
      }).catch(function (e) {
        if (api && api.audioDebug) api.audioDebug('overlay resume fail ' + String(e));
      });
    }
    return ttsCtx;
  }

  function ttsPcmToFloat(u8) {
    const samples = Math.floor(u8.byteLength / 2);
    const out = new Float32Array(samples);
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    for (let i = 0; i < samples; i++) out[i] = view.getInt16(i * 2, true) / 32768;
    return out;
  }

  function ttsMaybeFinishPcm() {
    if (ttsSources.size > 0) return;
    ttsPcmActive = false;
    ttsPcmStarted = false;
    if (ttsQueue.length > 0) {
      ttsPlayNext();
      return;
    }
    ttsNotifyEnded();
  }

  function ttsPushPcm(data, sampleRate) {
    if (!data || !data.length) return;
    const ctx = ttsEnsureCtx();
    if (!ctx) return;
    const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
    const f32 = ttsPcmToFloat(u8);
    if (!f32.length) return;
    if (ttsDebugCount < 3 && api && api.audioDebug) {
      let sum = 0;
      for (let i = 0; i < f32.length; i++) sum += f32[i] * f32[i];
      api.audioDebug('overlay ctx=' + ctx.state + ' sr=' + (sampleRate || 24000) + ' bytes=' + u8.length +
        ' rms=' + Math.sqrt(sum / f32.length).toFixed(4) + ' t=' + ctx.currentTime.toFixed(2));
      ttsDebugCount++;
    }
    const rate = sampleRate || 24000;
    const buf = ctx.createBuffer(1, f32.length, rate);
    buf.copyToChannel(f32, 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    const now = ctx.currentTime;
    if (ttsNext < now + 0.12) ttsNext = now + 0.12;
    src.start(ttsNext);
    ttsNext += buf.duration;
    ttsPcmActive = true;
    ttsPcmEnded = false;
    ttsEndedNotified = false;
    ttsSources.add(src);
    if (!ttsPcmStarted) {
      ttsPcmStarted = true;
      if (api && api.audioStarted) api.audioStarted();
    }
    src.onended = function () {
      ttsSources.delete(src);
      if (ttsSources.size === 0 && ttsPcmEnded) ttsMaybeFinishPcm();
    };
  }

  function ttsEndPcm() {
    ttsPcmEnded = true;
    if (ttsSources.size === 0) ttsMaybeFinishPcm();
  }

  function ttsStopAll() {
    ttsQueue = [];
    ttsPlaying = false;
    ttsStarted = false;
    ttsEndedNotified = true; // 主动停止不触发“播完”
    ttsSources.forEach(function (s) { try { s.stop(); } catch (_) {} });
    ttsSources.clear();
    ttsPcmActive = false;
    ttsPcmEnded = true;
    ttsPcmStarted = false;
    ttsNext = ttsCtx ? ttsCtx.currentTime : 0;
    try { ttsEl.pause(); } catch (_) {}
    ttsEl.removeAttribute('src');
    try { ttsEl.load(); } catch (_) {}
  }

  function ttsPlayNext() {
    if (ttsPcmActive) return;
    if (ttsQueue.length === 0) {
      ttsPlaying = false;
      ttsNotifyEnded();
      return;
    }
    ttsPlaying = true;
    ttsEndedNotified = false;
    ttsEl.src = ttsQueue.shift();
    ttsEl.play().catch(function () { ttsPlaying = false; });
  }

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
        case 'pointerRidePoint': onRidePoint(cmd.point); break; // 圈选 2.0 采集发点
        case 'pointerRideStop': onRideStop(); break;            // 采集停：终段清理墨迹
        case 'attachments': onAttachments(cmd.items); break;    // 附件快照（语音浮条）
        case 'captureMode': setCaptureMode(!!cmd.on); break;    // 实时截图兜底：隐藏整层
        case 'warmCapture': document.body.classList.toggle('warm-capture', !!cmd.on); break;
        case 'audioSrc':
          if (cmd.src) {
            ttsQueue.push(cmd.src);
            if (ttsQueue.length > 200) ttsQueue = ttsQueue.slice(-200);
            if (!ttsPlaying && !ttsPcmActive) ttsPlayNext();
          }
          break;
        case 'audioPcmStart':
          ttsPcmEnded = false;
          ttsEndedNotified = false;
          ttsDebugCount = 0;
          break;
        case 'audioPcm':
          ttsPushPcm(cmd.pcm, cmd.sampleRate);
          break;
        case 'audioPcmEnd':
          ttsEndPcm();
          break;
        case 'audioStop':
          ttsStopAll();
          break;
        case 'cursorConfig': applyCursorConfig(cmd); break;
      }
    });
    api.onCursor(function (p) {
      if (p && typeof p.x === 'number') {
        mouse = { x: p.x, y: p.y };
        // 首次收到坐标：星芒直接贴到手边，避免从屏幕左上角飞入
        if (px < -100) { px = p.x + FOLLOW_DX; py = p.y + FOLLOW_DY; }
      }
    });
  }

  // 球可见性指令（设置面板开关）：隐藏时球消失，语音/指路/优化链路不受影响
  function setOrbVisible(v) {
    orbVisible = !!v;
    applyOrbVisible();
  }

  // ================= 指路/思考文字气泡（白底扁平卡，替代 canvas 绘制） =================
  const bubbleEl = document.getElementById('bubble');
  const bubbleTxt = bubbleEl ? bubbleEl.querySelector('.btxt') : null;
  const thinkEl = document.getElementById('thinkbubble');
  const thinkTxtEl = thinkEl ? thinkEl.querySelector('.btxt') : null;
  let bubbleShown = false, bubbleW = 0, bubbleH = 0, bubbleMeasure = false;
  let thinkShown = false, thinkW = 0, thinkH = 0, thinkMeasure = false;
  /** 回复接力：思考气泡（三点）的位置 → 回复气泡日常位置，让回复「从打字气泡里冒出来」 */
  let bubbleHandoff = null;
  const BUBBLE_HANDOFF_MS = 320;      // 接力滑行时长
  const BUBBLE_HANDOFF_MAX_DELAY = 900; // 思考气泡消失太久就不做接力（避免隔空飞）

  // ===== 回复浮现：打字气泡 → 逐词长出来 =====
  // 不再是「整段先占满、词逐个亮」：词一段段插进 DOM，气泡随行增长；
  // 三颗打字点始终挂在文字末尾，折行后自动跟到下一行行末；
  // 超过 max-height 时卡内用 rAF 指数缓动跟随最新一行（不整块跳变）。
  const BUBBLE_WORD_MS = 40;         // 每批词的节奏
  const BUBBLE_MAX_REVEAL_MS = 2800; // 长回复总时长上限（批次自动加密）
  const BUBBLE_CARET_TAIL_MS = 520;  // 出完后打字点停留时长
  let bubbleRevealToken = 0;
  let bubbleScrollRaf = 0;

  /** 中英文统一分词；无 Segmenter 的老内核按「汉字单字 / 拉丁词块 / 空白」兜底 */
  function segmentBubbleText(text) {
    const s = String(text || '');
    const out = [];
    if (window.Intl && Intl.Segmenter) {
      const seg = new Intl.Segmenter(undefined, { granularity: 'word' });
      for (const part of seg.segment(s)) out.push(part.segment);
      return out;
    }
    const re = /[一-鿿]|[^\s一-鿿]+|\s+/g;
    let m;
    while ((m = re.exec(s))) out.push(m[0]);
    return out;
  }

  function stopBubbleScroll() {
    if (bubbleScrollRaf) { cancelAnimationFrame(bubbleScrollRaf); bubbleScrollRaf = 0; }
  }

  function cancelBubbleReveal() {
    bubbleRevealToken++;
    stopBubbleScroll();
  }

  /** 卡内平滑跟随最新一行：气泡不可点，永远贴底；指数缓动，帧率无关 */
  function smoothBubbleToBottom() {
    if (!bubbleEl || bubbleScrollRaf) return;
    const tick = () => {
      bubbleScrollRaf = 0;
      const max = Math.max(0, bubbleEl.scrollHeight - bubbleEl.clientHeight);
      const delta = max - bubbleEl.scrollTop;
      // 2.5px 内直接吸附：scrollTop 会被取整，缓动残留 1~2px 会原地空转
      if (delta <= 2.5) { bubbleEl.scrollTop = max; return; }
      bubbleEl.scrollTop += delta * 0.34;
      bubbleScrollRaf = requestAnimationFrame(tick);
    };
    bubbleScrollRaf = requestAnimationFrame(tick);
  }

  /** 把一个词段插到打字点之前；换行转 <br>，纯空白保留为文本节点（不干扰折行） */
  function appendBubblePart(part, caret) {
    if (!bubbleTxt || part == null) return;
    for (const chunk of String(part).split(/(\r?\n)/)) {
      if (!chunk) continue;
      if (chunk === '\n' || chunk === '\r\n') {
        bubbleTxt.insertBefore(document.createElement('br'), caret);
      } else if (/^\s+$/.test(chunk)) {
        bubbleTxt.insertBefore(document.createTextNode(chunk), caret);
      } else {
        const span = document.createElement('span');
        span.className = 'bw';
        span.textContent = chunk;
        bubbleTxt.insertBefore(span, caret);
      }
    }
  }

  /** 打字点气泡：先只有三点，回复从它前面逐词长出来 */
  function revealBubbleText(text) {
    cancelBubbleReveal();
    const token = bubbleRevealToken;
    const parts = segmentBubbleText(text);
    bubbleTxt.textContent = '';
    bubbleTxt.style.transform = '';
    bubbleEl.scrollTop = 0;

    const caret = document.createElement('span');
    caret.className = 'bubble-caret';
    caret.setAttribute('aria-hidden', 'true');
    caret.innerHTML = '<i></i><i></i><i></i>';
    bubbleTxt.appendChild(caret);
    bubbleMeasure = true;
    smoothBubbleToBottom();

    if (parts.length === 0) { caret.classList.add('done'); return; }

    const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced) {
      for (const p of parts) appendBubblePart(p, caret);
      caret.classList.add('done');
      bubbleMeasure = true;
      return;
    }

    // 长回复按批浮现：总时长不超过上限，短回复一批一个词
    const maxTicks = Math.max(1, Math.ceil(BUBBLE_MAX_REVEAL_MS / BUBBLE_WORD_MS));
    const batch = Math.max(1, Math.ceil(parts.length / maxTicks));
    let i = 0;

    const tick = () => {
      if (token !== bubbleRevealToken) return;
      for (let n = 0; n < batch && i < parts.length; n++) {
        appendBubblePart(parts[i++], caret);
      }
      bubbleMeasure = true; // 尺寸变了：下个绘制帧重新测量并跟随定位
      smoothBubbleToBottom();
      if (i < parts.length) {
        setTimeout(tick, BUBBLE_WORD_MS);
        return;
      }
      // 收尾：点停留片刻后淡出；节点留在原地不摘除（移除末尾节点会触发滚动归位）
      setTimeout(() => {
        if (token !== bubbleRevealToken) return;
        caret.classList.add('done');
        // 补几拍贴底，防浏览器在动画收尾时把 scrollTop 归位到顶部
        const pin = () => {
          if (token !== bubbleRevealToken) return;
          bubbleEl.scrollTop = Math.max(0, bubbleEl.scrollHeight - bubbleEl.clientHeight);
        };
        pin();
        setTimeout(pin, 120);
        setTimeout(pin, 360);
      }, BUBBLE_CARET_TAIL_MS);
    };
    setTimeout(tick, 40);
  }

  function showTextBubble(text) {
    if (!bubbleEl || !bubbleTxt || !text) { hideTextBubble(); return; }
    if (bubbleEl.__t !== text) {
      bubbleEl.__t = text;
      revealBubbleText(text); // 逐词长出来 + 行尾打字点
      bubbleMeasure = true;
    }
    if (!bubbleShown) {
      bubbleShown = true;
      bubbleMeasure = true;
      bubbleEl.style.display = 'block';
    }
    if (bubbleMeasure) {
      bubbleMeasure = false;
      bubbleW = Math.round(bubbleEl.offsetWidth);
      bubbleH = Math.round(bubbleEl.offsetHeight);
    }
    // 接力起跑：第一次真正显示时，从思考气泡中心开始（延迟过久则放弃）
    if (bubbleHandoff && !bubbleHandoff.started) {
      if (performance.now() - bubbleHandoff.at <= BUBBLE_HANDOFF_MAX_DELAY) {
        bubbleHandoff.started = true;
        bubbleHandoff.startAt = performance.now();
      } else {
        bubbleHandoff = null;
      }
    }
  }
  function hideTextBubble() {
    if (!bubbleShown) return;
    cancelBubbleReveal();
    bubbleHandoff = null;
    bubbleShown = false;
    if (bubbleEl) {
      bubbleEl.style.display = 'none';
      bubbleEl.__t = null; // 下次同文本重新浮现（气泡内容已清空）
    }
    if (bubbleTxt) bubbleTxt.textContent = '';
  }
  function showThinkBubble(text) {
    if (!thinkEl || !thinkTxtEl) { hideThinkBubble(); return; }
    if (thinkEl.__t !== text) {
      thinkEl.__t = text;
      thinkTxtEl.textContent = text || '';
      thinkTxtEl.style.display = text ? '' : 'none';
      thinkMeasure = true;
    }
    if (!thinkShown) {
      thinkShown = true;
      thinkMeasure = true;
      thinkEl.style.display = 'inline-flex';
    }
    if (thinkMeasure) {
      thinkMeasure = false;
      thinkW = Math.round(thinkEl.offsetWidth);
      thinkH = Math.round(thinkEl.offsetHeight);
    }
  }
  function hideThinkBubble() {
    if (!thinkShown) return;
    thinkShown = false;
    if (thinkEl) thinkEl.style.display = 'none';
  }
  /** 气泡定位（draw 循环里逐帧；clamp 防出屏） */
  function placeBubble(el, w, h, bx, by) {
    if (!el) return;
    bx = Math.max(8, Math.min(window.innerWidth - w - 8, bx));
    by = Math.max(8, Math.min(window.innerHeight - h - 8, by));
    const tx = Math.round(bx), ty = Math.round(by);
    // 位置未变不写 style：避免每帧触发样式重算 + 透明窗重合成
    if (el.__bx === tx && el.__by === ty) return;
    el.__bx = tx;
    el.__by = ty;
    el.style.transform = 'translate3d(' + tx + 'px,' + ty + 'px,0)';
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
      // 指路环：贴合目标元素，蓝色描边负责「指」
      shape = 'rect';
      orb.classList.remove('ball', 'capsule');
      orb.classList.add('rect');
      orb.style.width = w + 'px';
      orb.style.height = h + 'px';
      orb.style.borderRadius = '12px';
      orb.style.marginLeft = (-w / 2) + 'px';
      orb.style.marginTop = (-h / 2) + 'px';
      scheduleWave();
      return;
    }
    if (shape === s) return;
    shape = s;
    orb.classList.remove('rect');
    if (s === 'capsule') {
      orb.classList.remove('ball');
      orb.classList.add('capsule');
      orb.style.width = CAPSULE_W + 'px';
      orb.style.height = CAPSULE_H + 'px';
      orb.style.borderRadius = (CAPSULE_H / 2) + 'px';
      orb.style.marginLeft = (-CAPSULE_W / 2) + 'px';
      orb.style.marginTop = (-CAPSULE_H / 2) + 'px';
    } else {
      orb.classList.remove('capsule');
      orb.classList.add('ball');
      orb.style.width = (ORB_R * 2) + 'px';
      orb.style.height = (ORB_R * 2) + 'px';
      orb.style.borderRadius = '50%';
      orb.style.marginLeft = (-ORB_R) + 'px';
      orb.style.marginTop = (-ORB_R) + 'px';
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
    orb.classList.add('busy'); // 星芒旋转：正在想
    setCursorFX('think'); // 光标动效：AI 在转（旋转弧光接管指针）
    if (mode === 'follow') {
      // 异常时序：未召唤先思考，飞入中心待命
      flyIn('left');
    }
  }
  function stopThinking() {
    thinking = false;
    thinkText = '';
    orb.classList.remove('busy');
    setCursorFX('idle'); // 回静态蓝箭头（系统保底）
  }
  function setBubble(text) {
    // 正在显示的三点气泡 → 记下它的位置，回复气泡从这里「冒出来」，再滑到日常位置
    bubbleHandoff = null;
    if (thinking && thinkShown && thinkEl) {
      bubbleHandoff = {
        x: thinkEl.__bx || 0,
        y: thinkEl.__by || 0,
        w: thinkW,
        h: thinkH,
        at: performance.now(),
        started: false,
        startAt: 0,
      };
    }
    bubbleText = text || '';
    stopThinking();
  }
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

  // ================= 圈选 2.0：手势识别 + dwell 收笔 + 闭合粗检 =================
  // 语音/打字态才采集（rideSession）；静默识别绕圈手势，收笔成功就静默上报主进程暂存，
  // 不上报任何视觉反馈（没有橙圈、没有"圈好了"气泡）。用户随后提问时由主进程裁图问答。
  // 第二收笔通道：pointerRideStop（ASR 提交 / 双击 / Esc / 撤胶囊）。
  function resetRide(keepBuf) {
    rideAngles = [];
    rideTurn = 0;
    rideActive = false;
    if (!keepBuf) rideBuf = [];
  }

  /** 静默缓冲里「这次快速笔画」的起点：从最近往前扫，遇到停顿或慢速段就截断，
   *  避免把用户移动到目标位置的慢速路径也画进圈里。 */
  function fastBurstStart() {
    for (let i = rideBuf.length - 1; i >= 1; i--) {
      const a = rideBuf[i - 1], b = rideBuf[i];
      const dt = Math.max(0.008, (b.t - a.t) / 1000);
      const sp = Math.hypot(b.x - a.x, b.y - a.y) / dt;
      if (b.t - a.t > 140 || sp < 260) return i; // 慢速/停顿之后的第一个点 = 快速笔画起点
    }
    return 0;
  }

  function onRidePoint(pt) {
    if (!pt || typeof pt.x !== 'number') return;
    rideSession = true; // 语音/打字态采集会话进行中（蓝色拖尾据此显示）
    const p = { x: pt.x, y: pt.y, t: (typeof pt.t === 'number' ? pt.t : Date.now()) };

    // 断点保护：光标瞬移（脚本注入 / 切换显示器 / 极端甩动）时上一段轨迹作废——
    // 否则一次跳变会被算成"高速转弯"，误触发手势。
    if (rideBuf.length) {
      const prev = rideBuf[rideBuf.length - 1];
      const gap = p.t - prev.t;
      const jumpSpeed = Math.hypot(p.x - prev.x, p.y - prev.y) / Math.max(0.008, gap / 1000);
      if (jumpSpeed > RIDE_TELEPORT || gap > 220) {
        rideBuf = [p];
        rideAngles = [];
        rideTurn = 0;
        rideActive = false;
        clearTimeout(dwellTimer);
        dwellTimer = null;
        return;
      }
    }

    rideBuf.push(p);
    if (rideBuf.length > RIDE_BUF_MAX) rideBuf.splice(0, rideBuf.length - RIDE_BUF_MAX);

    // —— 速度 / 净转角（最近 3 点；停顿后角度样本作废，防静止把转角算歪）——
    const n = rideBuf.length;
    let speed = 0;
    if (n >= 2) {
      const a = rideBuf[n - 2], b = rideBuf[n - 1];
      const dt = Math.max(0.008, (b.t - a.t) / 1000);
      speed = Math.hypot(b.x - a.x, b.y - a.y) / dt;
    }
    if (n >= 3) {
      const a = rideBuf[n - 3], b = rideBuf[n - 2], c = rideBuf[n - 1];
      if (c.t - b.t > 200) { rideAngles = []; rideTurn = 0; }
      const v1x = b.x - a.x, v1y = b.y - a.y;
      const v2x = c.x - b.x, v2y = c.y - b.y;
      if (Math.hypot(v1x, v1y) > 1 && Math.hypot(v2x, v2y) > 1) {
        const ang = Math.atan2(v1x * v2y - v1y * v2x, v1x * v2x + v1y * v2y) * 180 / Math.PI;
        rideAngles.push({ t: c.t, a: ang });
        rideTurn += ang;
      }
      const cut = c.t - RIDE_TURN_WINDOW_MS;
      while (rideAngles.length && rideAngles[0].t < cut) rideTurn -= rideAngles.shift().a;
    }

    // —— 窗口内包围盒对角线（判断"圈得够大"）——
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, cnt = 0;
    const cutT = p.t - RIDE_TURN_WINDOW_MS;
    for (let i = rideBuf.length - 1; i >= 0; i--) {
      const q = rideBuf[i];
      if (q.t < cutT) break;
      cnt++;
      if (q.x < minX) minX = q.x;
      if (q.x > maxX) maxX = q.x;
      if (q.y < minY) minY = q.y;
      if (q.y > maxY) maxY = q.y;
    }
    const diag = cnt >= 2 ? Math.hypot(maxX - minX, maxY - minY) : 0;

    // —— 手势激活：速度够 + 在绕圈 + 圈够大（静默，不做视觉反馈）——
    if (!rideActive && speed >= RIDE_SPEED_MIN && Math.abs(rideTurn) >= RIDE_TURN_MIN &&
        diag >= RIDE_MIN_DIAG && cnt >= 8) {
      rideActive = true;
      const from = rideBuf[fastBurstStart()];
      const fromT = from ? from.t : p.t - RIDE_ARC_MS;
      rideTrail = rideBuf.filter(function (q) { return q.t >= fromT; }).slice(-160);
      report('lasso', '手势识别 speed=' + speed.toFixed(0) + ' turn=' + rideTurn.toFixed(0) +
        ' diag=' + diag.toFixed(0) + ' pts=' + cnt);
    }

    if (rideActive) {
      if (!rideTrail) rideTrail = [];
      const last = rideTrail[rideTrail.length - 1];
      if (!last || last.x !== p.x || last.y !== p.y) {
        rideTrail.push({ x: p.x, y: p.y, t: p.t });
        if (rideTrail.length > 300) rideTrail.splice(0, rideTrail.length - 300);
      }
    }

    // —— dwell 收笔（静止 600ms）：手势闭合就静默上报，供提问时裁图问答 ——
    clearTimeout(dwellTimer);
    dwellTimer = setTimeout(function () {
      dwellTimer = null;
      if (rideActive) {
        const closed = !!(rideTrail && rideTrail.length >= 10 && closesLikeLoop(rideTrail));
        report('lasso', 'dwell 收笔 pts=' + (rideTrail ? rideTrail.length : 0) + ' closed=' + closed);
        if (closed) {
          // 只上报数据，不做任何视觉反馈（没有橙圈/气泡）；用户提问时再裁图问答
          if (api && api.strokeFinish) api.strokeFinish(rideTrail.map(function (q) { return { x: q.x, y: q.y }; }));
          rideTrail = null;
        }
      }
      resetRide(false);
    }, DWELL_MS);
  }

  /** 采集停止（ASR 提交 / 双击 / Esc / 撤胶囊 / 打字提交）：结束会话 + 结算未收笔的圈 */
  function onRideStop() {
    rideSession = false; // 蓝色拖尾只在语音/打字态显示：会话结束即停采样并立即消失
    trailPts.length = 0;
    trailLast = null;
    clearTimeout(dwellTimer);
    dwellTimer = null;
    if (rideActive && rideTrail && rideTrail.length >= 10 && closesLikeLoop(rideTrail)) {
      // 停止前刚好静止收笔：也结算一次（防用户画完圈立即提交语音的竞态）
      if (api && api.strokeFinish) api.strokeFinish(rideTrail.map(function (q) { return { x: q.x, y: q.y }; }));
      rideTrail = null;
    }
    resetRide(false);
    // 必须在本函数最后回 ack：主进程收到后才会等待裁图/进入提交，确保补发的 strokeFinish 先到
    if (api && api.pointerRideStopped) api.pointerRideStopped();
  }

  // ================= 图片附件照片堆（语音态，只展示） =================
  function renderAttachStrip() {
    if (!attachStrip) return;
    const nextIds = new Set(attachItems.map(function (a) { return a.id; }));
    // 删掉已经不存在的照片
    attachEls.forEach(function (el, id) {
      if (!nextIds.has(id)) {
        el.remove();
        attachEls.delete(id);
      }
    });

    const grow = attachItems.length > lastAttachCount;
    for (let i = 0; i < attachItems.length; i++) {
      const a = attachItems[i];
      let d = attachEls.get(a.id);
      const isNew = grow && i === attachItems.length - 1;
      if (!d) {
        d = document.createElement('div');
        d.className = 'astrip-thumb';
        attachEls.set(a.id, d);
        if (isNew) d.classList.add('is-new');
      }
      d.classList.toggle('pending', a.status === 'pending');
      d.classList.toggle('is-new', isNew);

      if (a.status !== 'pending' && a.thumbDataUrl) {
        let img = d.querySelector('img');
        if (!img) {
          img = document.createElement('img');
          img.alt = '';
          d.appendChild(img);
        }
        if (img.getAttribute('src') !== a.thumbDataUrl) img.setAttribute('src', a.thumbDataUrl);
      } else {
        const img = d.querySelector('img');
        if (img) img.remove();
      }

      // 复用同一个元素并重新 append 调整顺序：nth-last-child 变化会触发 transform 过渡，
      // 新加的照片滑入最上面，旧照片往后退成露边的下一张。
      attachStrip.appendChild(d);
    }

    lastAttachCount = attachItems.length;
    lastStripKey = '';
  }

  function onAttachments(items) {
    attachItems = Array.isArray(items) ? items : [];
    renderAttachStrip();
  }

  function setCaptureMode(on) {
    capturing = !!on;
    document.body.classList.toggle('capturing', capturing);
    if (on) {
      trailPts.length = 0;
      trailLast = null;
      clearTimeout(captureTimer);
      captureTimer = setTimeout(function () {
        capturing = false;
        document.body.classList.remove('capturing');
      }, 1500);
      requestAnimationFrame(function () {
        requestAnimationFrame(function () {
          if (api && api.captureReady) api.captureReady();
        });
      });
    } else {
      clearTimeout(captureTimer);
    }
  }

  /** 照片堆跟随语音小图标：默认在上方，顶部空间不足翻到下方；中心对齐、屏内 clamp */
  function updateAttachStrip() {
    if (!attachStrip) return;
    const show = !!(listening && orbVisible && attachItems.length > 0 && !capturing);
    if (!show) {
      if (attachStrip.classList.contains('show')) {
        attachStrip.classList.remove('show');
        lastStripKey = '';
      }
      return;
    }
    // 照片堆是固定 84×84 的舞台，照片在内部绝对定位叠放；不再按张数横向铺开
    const w = 84;
    const h = 84;
    let top = py - ORB_R - h - 12;
    if (top < 8) top = py + ORB_R + 12;
    const left = Math.max(w / 2 + 8, Math.min(window.innerWidth - w / 2 - 8, px));
    if (!attachStrip.classList.contains('show')) attachStrip.classList.add('show');
    const key = attachItems.length + ':' + left.toFixed(1) + ':' + top.toFixed(1);
    if (key !== lastStripKey) {
      attachStrip.style.transform = 'translate3d(' + left.toFixed(1) + 'px,' + top.toFixed(1) + 'px,0) translateX(-50%)';
      lastStripKey = key;
    }
  }

  /** 闭合粗检（本地预检，只挡明显无效墨迹，不做识别——任务书 §4.3）
   *  2026-11-25 优化：墨迹是从"快速笔画起点"回填的，圈可能从半路开始（起点≠绝对起笔点），
   *  所以不只比"最后一点 vs 轨迹首点"，而是比"最后一点 vs 轨迹前 35% 里最近的点"，
   *  否则画了 3/4 圈收笔会被误判成不闭合（实测：打字态快速圈选收不了笔）。 */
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
    const last = pts[pts.length - 1];
    const headN = Math.max(3, Math.floor(pts.length * 0.35));
    let best = Infinity;
    for (let i = 0; i < headN; i++) {
      const d = Math.hypot(pts[i].x - last.x, pts[i].y - last.y);
      if (d < best) best = d;
    }
    return best < diag * 0.3; // 收笔点回到轨迹前段的 30% 对角线内 → 视作闭合
  }

  // ================= 语音胶囊态（MediaRecorder 录音 → 主进程百炼 ASR） =================
  const sttEl = document.getElementById('stt');
  let mediaRec = null;      // MediaRecorder 实例
  let audioChunks = [];     // 录音分片

  function toggleVoice() {
    if (listening) finishListening();
    else startListening();
  }

  /** 语音结束的视觉交叉淡化：
   *  白底和竖条先留 260ms，星芒同时淡入；最后再摘 voice 白底并清画布，
   *  避免「星芒先透明、竖条先清空」造成中间一小段完全消失的断层。 */
  function beginVoiceFadeOut() {
    if (!orb.classList.contains('voice')) return;
    voiceFading = true;
    orb.classList.add('voice-out');
    if (voiceFadeTimer) clearTimeout(voiceFadeTimer);
    voiceFadeTimer = setTimeout(function () {
      voiceFadeTimer = 0;
      voiceFading = false;
      orb.classList.remove('voice-out');
      orb.classList.remove('voice');
      sizeWave(); // 去掉 1px 边框后恢复 22px 画布
      if (wave.width && wave.height) {
        wctx.clearRect(0, 0, wave.width, wave.height);
        waveClean = true;
      }
    }, 260);
  }

  async function startListening() {
    listening = true;
    if (voiceFadeTimer) { clearTimeout(voiceFadeTimer); voiceFadeTimer = 0; }
    voiceFading = false;
    orb.classList.remove('voice-out');
    volSmooth = 0;
    // 语音态不再膨胀成胶囊：星芒原位变身为小型竖条音频可视化（#wave 在 22px 球内画 bars）
    setShape('ball');
    orb.classList.add('voice');
    sizeWave(); // 语音态多了 1px 边框，重测 20px 内容区的画布
    setCursorFX('listen'); // 光标动效：流光扩散接管指针，鼠标在听
    // 语音态也跟随：小图标贴鼠标右下，不盖光标/圈画区
    mode = 'follow';
    guideState = 'idle';
    if (sttEl) sttEl.textContent = '在听…说完再按一次提交';
    await initMic();
    if (!listening) return; // initMic 期间被双击第二击 abort：不启动录音，避免麦克风泄漏
    // 光标：主进程已常开替换系统箭头为星芒（cursor-takeover.ts），此处无需再加活儿
    startRecording();
  }

  /** 松开提交：停录音 → 拼块 → base64 → 主进程识别 → asrResult 回来后提交 Agent */
  function finishListening() {
    if (!listening) return;
    listening = false;
    beginVoiceFadeOut();
    setCursorFX('idle'); // 光标先回保底（识别过渡期用户可正常用鼠标）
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
    beginVoiceFadeOut();
    setCursorFX('idle'); // 中止：光标回保底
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

  /** 百炼 ASR 识别结果：提交 Agent 链路，随后回球（语音态不再显示胶囊） */
  function onAsrResult(text) {
    const t = String(text || '').trim();
    if (sttEl) sttEl.textContent = t ? '收到：' + t : '没听到，再试一次';
    if (t && api && api.submitVoice) api.submitVoice(t);
    setTimeout(function () {
      beginVoiceFadeOut();
      setShape('ball');
      if (sttEl) sttEl.textContent = '';
    }, 900);
  }

  // ================= 麦克风 / 声波 =================
  /** 打开麦克风（带自愈降级）：
   *  默认设备被禁用/是已断开的虚拟设备时，chromium 会直接 NotFoundError；
   *  这里按「默认 → 关处理音效 → 逐个枚举输入设备」三级降级，尽量抢到一个能用的麦。 */
  async function openMicStream() {
    const relaxed = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
    let lastErr = null;
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) { lastErr = e; }
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: relaxed });
    } catch (e) { lastErr = e; }
    // Chromium 的两个伪设备 id：默认 / 通信设备（默认设备失效时换这条常常能救回来）
    for (const id of ['default', 'communications']) {
      try {
        return await navigator.mediaDevices.getUserMedia({ audio: Object.assign({ deviceId: { exact: id } }, relaxed) });
      } catch (e) { lastErr = e; }
    }
    try {
      const devs = await navigator.mediaDevices.enumerateDevices();
      for (const d of devs) {
        if (d.kind !== 'audioinput' || !d.deviceId) continue;
        try {
          const stream = await navigator.mediaDevices.getUserMedia({
            audio: Object.assign({ deviceId: { exact: d.deviceId } }, relaxed),
          });
          report('mic', 'fallback 设备：' + (d.label || d.deviceId));
          return stream;
        } catch (e) { lastErr = e; }
      }
    } catch (e) { lastErr = lastErr || e; }
    throw lastErr || new Error('无可用麦克风');
  }

  async function initMic() {
    if (audioCtx) { if (audioCtx.state === 'suspended') audioCtx.resume(); return; }
    try {
      const stream = await openMicStream();
      micStream = stream;
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.7;
      audioCtx.createMediaStreamSource(stream).connect(analyser);
      // 不 connect(destination)：不播放监听，避免回授
    } catch (e) {
      const name = e && e.name ? e.name : String(e);
      report('mic', name + '（三级降级均失败）');
      if (sttEl) sttEl.textContent = name === 'NotFoundError' ? '没有可用麦克风，检查系统录音设备' : '麦克风打不开：' + name;
      // 别让胶囊卡死在录音态：2.6s 后自动退回球，用户可以直接再按一次重试
      setTimeout(function () { if (listening) abortListening(); }, 2600);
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
  let waveClean = true;
  function drawWave(now) {
    if (wave.width === 0 || wave.height === 0) return;
    if (!listening) {
      // 语音结束的交叉淡化期间保留最后一帧竖条，由 CSS 淡出；不要先清空造成断层
      if (voiceFading) return;
      // 非语音态：只在需要时清一次，避免每帧清小画布触发无谓重绘
      if (!waveClean) {
        wctx.clearRect(0, 0, wave.width, wave.height);
        waveClean = true;
      }
      return;
    }
    const targetVol = readVolume();
    volSmooth += (targetVol - volSmooth) * 0.25; // 低通，防跳
    // 光标 UI 小样：语音胶囊隐藏，声波画布不画，但音量仍要更新给辉光用
    if (CURSOR_GLOW_ONLY) {
      if (!waveClean) { wctx.clearRect(0, 0, wave.width, wave.height); waveClean = true; }
      return;
    }
    // 语音态：星芒原位的小型竖条音频可视化（22px 球内 5 根 bars，随音量缩放）
    if (orb.classList.contains('voice')) {
      drawVoiceBars(now);
      return;
    }
    waveClean = false;
    wctx.clearRect(0, 0, wave.width, wave.height);
    const dpr = window.devicePixelRatio || 1;
    const W = wave.width, H = wave.height;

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
      wctx.strokeStyle = 'rgba(59,111,245,' + (0.32 + 0.42 * (1 - k / N)).toFixed(3) + ')';
      wctx.lineWidth = 1.3 * dpr;
      wctx.lineCap = 'round';
      wctx.stroke();
    }
  }

  /** 语音态小图标：5 根竖向音频条，高度随 volSmooth 缩放（安静也有微呼吸） */
  function drawVoiceBars(now) {
    waveClean = false;
    const dpr = window.devicePixelRatio || 1;
    const W = wave.width, H = wave.height;
    if (W <= 1 || H <= 1) return;
    wctx.clearRect(0, 0, W, H);
    const N = 5;
    const gap = 2.2 * dpr;
    const bw = 2.2 * dpr;
    const total = N * bw + (N - 1) * gap;
    const x0 = (W - total) / 2;
    const midY = H / 2;
    const vol = Math.max(0, Math.min(1, volSmooth));
    const maxH = H * 0.78;
    for (let i = 0; i < N; i++) {
      const phase = now * 0.006 + i * 0.9;
      const env = 0.55 + 0.45 * Math.abs(Math.sin(phase));
      const h = Math.max(2.4 * dpr, maxH * (0.16 + 0.84 * vol) * env);
      const x = x0 + i * (bw + gap);
      const y = midY - h / 2;
      const r = bw / 2;
      wctx.beginPath();
      if (typeof wctx.roundRect === 'function') wctx.roundRect(x, y, bw, h, r);
      else wctx.rect(x, y, bw, h);
      wctx.fillStyle = i === N - 1 ? 'rgba(47,91,234,0.62)' : 'rgba(47,91,234,0.95)';
      wctx.fill();
    }
  }

  // ================= 主循环 =================
  function update(now) {
    const dt = Math.min(0.05, (now - lastT) / 1000 || 0.016);
    lastT = now;

    // —— 蓝色拖尾采样：只在语音/打字（圈选采集会话）期间 ——
    if (rideSession && orbVisible && mouse.x > -40 && mouse.y > -40) {
      if (!trailLast) {
        trailLast = { x: mouse.x, y: mouse.y };
      }
      const td = Math.hypot(mouse.x - trailLast.x, mouse.y - trailLast.y);
      if (td > TRAIL_TELEPORT) {
        // 光标瞬移（切屏/脚本注入）：清空，不要在屏幕上拉一条长直线
        trailPts.length = 0;
        trailLast = { x: mouse.x, y: mouse.y };
      } else if (td >= TRAIL_MIN_STEP) {
        trailPts.push({ x: mouse.x, y: mouse.y, t: now });
        trailLast = { x: mouse.x, y: mouse.y };
        if (trailPts.length > TRAIL_MAX_PTS) trailPts.splice(0, trailPts.length - TRAIL_MAX_PTS);
      }
    }
    const trailCut = now - TRAIL_MS;
    while (trailPts.length && trailPts[0].t < trailCut) trailPts.shift();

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
          // 视情况变形状：有矩形目标 → 贴合目标的蓝色指路环；
          // 无矩形（纯定位大区域）→ 保持星芒
          if (targetRect) {
            const pad = 6;
            setShape('rect', targetRect.width + pad * 2, targetRect.height + pad * 2);
          } else {
            setShape('ball');
          }
        }
      }
    }

    // 写球位置（弹簧逐帧，不参与 CSS transition）。三形态都可见（ball 星芒常显），
    // 用 0.5px 位移阈值减少无意义的样式重算。
    if (orbVisible) {
      if (Math.abs(px - lastDrawX) > 0.5 || Math.abs(py - lastDrawY) > 0.5) {
        orb.style.transform = 'translate3d(' + px.toFixed(1) + 'px,' + py.toFixed(1) + 'px,0)';
        lastDrawX = px;
        lastDrawY = py;
      }
    }
    updateAttachStrip();
  }

  // ================= 蓝色鼠标拖尾绘制（stamp 叠加版） =================
  // 沿平滑后的路径按固定间距盖柔光笔刷：相邻戳完全重叠 → 连续不断线；
  // 半径/透明度从尾到头递增 → 彗尾收窄渐隐；**不再用 ctx.filter 逐帧模糊**（卡顿根因）。
  function drawMouseTrail(now) {
    if (!orbVisible || !rideSession) return; // 只在语音/打字态显示
    if (!trailSprite || trailPts.length < 2) return;
    const hx = mouse.x, hy = mouse.y;
    const raw = trailPts.concat([{ x: hx, y: hy }]);
    // 3 点加权滑动平均：抹掉 60Hz 采样折角，路径更顺
    const n = raw.length;
    const path = [];
    for (let i = 0; i < n; i++) {
      const a = raw[Math.max(0, i - 1)], b = raw[i], c = raw[Math.min(n - 1, i + 1)];
      path.push({ x: (a.x + b.x * 2 + c.x) / 4, y: (a.y + b.y * 2 + c.y) / 4 });
    }
    // 累计弧长：按距离盖章（不按点数）→ 快慢移动粗细一致，不会一段一段
    const cum = [0];
    for (let i = 1; i < path.length; i++) {
      cum.push(cum[i - 1] + Math.hypot(path[i].x - path[i - 1].x, path[i].y - path[i - 1].y));
    }
    const L = cum[cum.length - 1];
    if (L < 5) return;

    const STAMP_GAP = 4.5;                       // DIP：间距远小于半径 → 视觉连续
    const stamps = Math.max(3, Math.min(84, Math.ceil(L / STAMP_GAP)));

    sctx.save();
    sctx.globalCompositeOperation = 'lighter';
    let seg = 1;
    for (let k = 1; k <= stamps; k++) {
      const d = (L * k) / stamps;
      while (seg < cum.length - 1 && cum[seg] < d) seg++;
      const d0 = cum[seg - 1], d1 = cum[seg];
      const t = d1 > d0 ? (d - d0) / (d1 - d0) : 0;
      const x = path[seg - 1].x + (path[seg].x - path[seg - 1].x) * t;
      const y = path[seg - 1].y + (path[seg].y - path[seg - 1].y) * t;
      const f = k / stamps;                      // 0=尾 1=头
      const rad = 1.6 + 9.0 * Math.pow(f, 0.55); // 半径 1.6 → 10.6 DIP
      sctx.globalAlpha = 0.55 * Math.pow(f, 0.85); // 尾部也保留 10~20% 亮度 → 视觉尾巴更长
      sctx.drawImage(trailSprite, x - rad, y - rad, rad * 2, rad * 2);
    }
    // 头部补一笔更实的亮蓝：让拖尾"咬住"箭头
    sctx.globalAlpha = 0.42;
    sctx.drawImage(trailSprite, hx - 11, hy - 11, 22, 22);
    sctx.globalAlpha = 1;
    sctx.globalCompositeOperation = 'source-over';

    // 细亮芯线：一条连续曲线把 stamp 串成"一整条"，消除分段感
    const grad = sctx.createLinearGradient(path[0].x, path[0].y, hx, hy);
    grad.addColorStop(0, 'rgba(124,157,255,0)');
    grad.addColorStop(0.5, 'rgba(92,133,248,0.30)');
    grad.addColorStop(1, 'rgba(59,111,245,0.62)');
    sctx.strokeStyle = grad;
    sctx.lineWidth = 2.2;
    sctx.lineCap = 'round';
    sctx.lineJoin = 'round';
    sctx.beginPath();
    sctx.moveTo(path[0].x, path[0].y);
    for (let i = 1; i < path.length - 1; i++) {
      const mx = (path[i].x + path[i + 1].x) * 0.5;
      const my = (path[i].y + path[i + 1].y) * 0.5;
      sctx.quadraticCurveTo(path[i].x, path[i].y, mx, my);
    }
    sctx.lineTo(path[path.length - 1].x, path[path.length - 1].y);
    sctx.stroke();
    sctx.restore();
  }

  let stageClean = true; // 画布是否已是"干净透明"：避免每帧 clearRect 触发透明窗全屏重合成（桌面卡顿根因）
  let lastTrailPaint = 0;
  function draw() {
    const now = performance.now();
    const wantTrail = rideSession && orbVisible && trailPts.length >= 2;
    const wantCfx = orbVisible && cursorFX !== 'idle';
    // 拖尾重绘限速 ~60fps：120Hz 屏逐帧重绘收益感知不到，却多花一倍 CPU/GPU
    const paintTrail = wantTrail && (now - lastTrailPaint >= 15);
    if (paintTrail || wantCfx) {
      sctx.clearRect(0, 0, stage.width, stage.height);
      if (paintTrail) {
        drawMouseTrail(now); // 蓝色鼠标拖尾（最底层）
        lastTrailPaint = now;
      }
      drawCursorFX(now);     // 光标动效顶层（默认关闭）
      stageClean = false;
    } else if (!wantTrail && !wantCfx && !stageClean) {
      // 上帧有内容、这帧没有了：清一次让画布回到透明，之后不再重复清
      sctx.clearRect(0, 0, stage.width, stage.height);
      stageClean = true;
    }
    // 指路反馈：不再画跟随鼠标的高亮框（指路靠精灵飞行定位）；
    // 文字气泡 = 白底扁平卡，贴鼠标右下角（不挡鼠标本体）
    if (bubbleText && mode === 'guide' && (guideState === 'pointing' || guideState === 'idle')) {
      showTextBubble(bubbleText);
      // 滞回定位：默认鼠标右下（净空 24/18 对称），贴边翻另一侧后需反向 24px 才翻回
      const pg = placeAdjacent('guide', mouse.x, mouse.y, bubbleW, bubbleH, 24, 24, 18, 18, true, true);
      let bx = pg.bx, by = pg.by;
      // 回复接力：从三点气泡的中心缓出到定位点（气泡会同时长大，起点按当前尺寸对齐中心）
      if (bubbleHandoff && bubbleHandoff.started) {
        const p = Math.min(1, (now - bubbleHandoff.startAt) / BUBBLE_HANDOFF_MS);
        if (p >= 1) {
          bubbleHandoff = null;
        } else {
          const e = 1 - Math.pow(1 - p, 3);
          const sx = bubbleHandoff.x + bubbleHandoff.w / 2 - bubbleW / 2;
          const sy = bubbleHandoff.y + bubbleHandoff.h / 2 - bubbleH / 2;
          bx = sx + (bx - sx) * e;
          by = sy + (by - sy) * e;
        }
      }
      placeBubble(bubbleEl, bubbleW, bubbleH, bx, by);
    } else {
      hideTextBubble();
    }
    // 思考气泡：X 居中不翻；Y 默认悬精灵上方（间隙 44），贴上缘翻下方（间隙 12），富余 24px 翻回
    if (thinking && mode !== 'follow') {
      showThinkBubble(thinkText);
      const pt = placeAdjacent('think', px, py, thinkW, thinkH, 0, 0, 12, 44, false, true, 1, -1);
      placeBubble(thinkEl, thinkW, thinkH, pt.bx, pt.by);
    } else {
      hideThinkBubble();
    }
    // 圈选手势不做任何视觉反馈（没有橙圈/气泡）：圈住区域在用户提问时由主进程裁图问模型。
  }

  // 帧率上限：120Hz 屏上 rAF 会跑满 120fps，透明置顶窗口每帧都要提交一次合成，
  // 对 DWM/桌面合成压力大，而跟随手感在 60fps 已无感知差异 → 统一按 60fps 渲染
  // （120Hz 屏隔帧画；语音声波、拖尾同样受益）。
  const FRAME_MS = 1000 / 60;
  let lastPaint = 0;
  function loop(now) {
    requestAnimationFrame(loop);
    if (document.hidden) return;                 // 窗口不可见时不做任何绘制
    if (now - lastPaint < FRAME_MS - 1) return;  // 60fps 上限
    lastPaint = now;
    update(now);
    draw();
    drawWave(now);
  }

  if (api) api.ready();
  requestAnimationFrame(loop);
})();
