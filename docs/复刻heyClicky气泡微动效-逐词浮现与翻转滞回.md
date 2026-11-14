# 灵标 CursorMind · 气泡微动效二改：逐词浮现 + 翻转滞回

> 交付对象：灵标项目组（renderer.js 改动，两处小改，互不依赖）
> 来源：heyClicky 光标气泡层逆向常量（`CursorMessageBubble` / `CursorAdjacentPlacement` 元数据 Constant 表直读）
> 上游文档：《复刻heyClicky语音圈选判定任务书.md》附录级补充
> 版本：v1.0 · 2026-11-12

## 0. 逆向依据（数值非猜测）

| 常量 | 值 | 含义 |
|---|---|---|
| `CursorAdjacentPlacement.EdgeMarginPoints` | 8 | 气泡离屏幕边缘最小距离 |
| `CursorAdjacentPlacement.FlipBackSlackPoints` | 24 | **翻转回位滞回**：翻走后需反向多移 24px 才翻回，防边缘横跳 |
| `CursorMessageBubble.WordSpacing` | 3 | 词间距 |
| （词浮现节奏） | 逐词 WinComp Visual + `RevealChunks` 分块 | 打字机式逐词出现，非整段淡入 |

## 1. 改动一：逐词浮现（打字机节奏）

### 现状（renderer.js 真实行号）

```
228-232: showTextBubble() → bubbleTxt.textContent = text   // 整段一次性直出
240:     bubbleEl.style.display = 'inline-flex'            // 瞬时出现，无入场动画
```

指导语整段「啪」地全亮，与精灵球的弹簧动画气质不符。

### 方案

文字按词切成 `<span>`，CSS 动画阶梯淡入（56ms/词 · 0.18s 单词缓出）。**中英文自动分词用 `Intl.Segmenter`**——中文无空格，`split(' ')` 会整句一个 span 失效；Segmenter 把「圈好了问它吧」切成「圈好了/问它/吧」，英文按空格词，标点单独成段，一行通吃。

### 代码

**renderer.js**（`showTextBubble` 内 232 行替换）：

```js
const WORD_STEP_MS = 56;   // 词间阶梯节奏；中文词比英文短，48~64ms 手感区间

function renderBubbleWords(host, text) {
  host.textContent = '';
  if (!window.Intl || !Intl.Segmenter) { host.textContent = text; return; } // 老内核兜底整段直出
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
```

**CSS**（气泡样式块）：

```css
.btxt .bw { display: inline-block; opacity: 0; transform: translateY(2px);
            animation: bw-in .18s ease-out forwards; }
@keyframes bw-in { to { opacity: 1; transform: none; } }
```

### 兼容性红线（勿碰既有机制）

1. **动画只动 `opacity`/`transform`，不动布局** → `offsetWidth` 测量、`frostChain` 折射链、`applyBackdrop` 背板全不用改（`opacity:0` 不影响占位测量）；
2. **`bubbleEl.__t` 去重逻辑保留**（230 行）→ draw 循环每帧调 `showTextBubble` 不会重播动画，只在文字变化时重新渲染；
3. 词的 `translateY(2px)` 是内容内部微动，不参与气泡整体 `translate3d` 定位与背板同步，无折射错位风险；
4. 默认同句重弹**不重播**（`__t` 未变即不渲染）；若未来需要同句重播，调用前显式 `bubbleEl.__t = null`，别在 draw 循环里加时间判断。

## 2. 改动二：翻转滞回（边缘不再横跳）

### 现状（renderer.js 真实行号）

```
286-287: bx = Math.max(8, Math.min(innerWidth - w - 8, bx));   // 纯瞬时 clamp
790:     placeBubble(..., mouse.x + 24, mouse.y + 18);          // guide 气泡贴鼠标右下
797:     if (ay < 8) ay = 圈下方                                  // lasso 已有上下翻雏形，无滞回
```

瞬时 clamp 的问题：鼠标在屏幕右缘附近**水平晃动 ±10px** 时，气泡被夹在边界上来回贴死——视觉上「卡边抖动」；797 行的翻转判定每帧重算，临界处同样来回跳。

### 方案（复刻 heyClicky 两级机制）

翻转 = 气泡换到锚点另一侧（右→左、下→上）；**滞回 = 翻走之后，锚点反向多移 24px 才允许翻回**。两个阈值差 24px，中间是「维持现状区」，边缘抖动被吃掉。

### 代码

**renderer.js**（新增，替换 790 / 798 / 808 三个调用点的期望坐标计算）：

```js
/** 翻转滞回定位（复刻 heyClicky CursorAdjacentPlacement：边缘 8px + 滞回 24px）
 *  key: 气泡身份（滞回状态按身份独立记忆）
 *  ax/ay: 锚点（guide=鼠标、lasso=圈顶、think=精灵）
 *  dxR/dxL: 右/左放置时锚点到气泡的净空；dyD/dyU: 下/上放置的净空
 *  mirrorX/Y: 该轴是否参与翻转（think 的 X 居中则 mirrorX=false） */
const EDGE = 8, SLACK = 24;
const flipStates = {};
function placeAdjacent(key, ax, ay, w, h, dxR, dxL, dyD, dyU, mirrorX, mirrorY) {
  const st = flipStates[key] || (flipStates[key] = { x: 1, y: 1 });
  const W = window.innerWidth, H = window.innerHeight;
  if (mirrorX) {
    if (st.x > 0) { if (ax + dxR + w > W - EDGE) st.x = -1; }              // 右侧放不下 → 翻左
    else { if (ax - dxL < EDGE || ax + dxR + w + SLACK <= W - EDGE) st.x = 1; } // 左侧也贴边，或右侧富余 24px 才翻回
  }
  if (mirrorY) {
    if (st.y > 0) { if (ay + dyD + h > H - EDGE) st.y = -1; }
    else { if (ay - dyU < EDGE || ay + dyD + h + SLACK <= H - EDGE) st.y = 1; }
  }
  const bx = !mirrorX ? ax - w / 2 : (st.x > 0 ? ax + dxR : ax - dxL - w);
  const by = !mirrorY ? ay - h / 2 : (st.y > 0 ? ay + dyD : ay - dyU - h);
  return { bx, by };
}
```

**调用点改写**（draw 循环内）：

```js
// 790 行 guide 气泡（对称净空 24/18）：
const pg = placeAdjacent('guide', mouse.x, mouse.y, bubbleW, bubbleH, 24, 24, 18, 18, true, true);
placeBubble(bubbleEl, bubbleBd, bubbleW, bubbleH, pg.bx, pg.by);

// 795-798 行 lasso 气泡（X 居中不翻，Y 上下翻：圈上方 12 / 下方 12）：
const pl = placeAdjacent('lasso', lassoRect.x + lassoRect.width / 2, lassoRect.y,
                         bubbleW, bubbleH, 0, 0, 12, 12, false, true);
placeBubble(bubbleEl, bubbleBd, bubbleW, bubbleH, pl.bx, pl.by);

// 808 行 think 气泡（X 居中，Y 翻转：上方 44 / 下方 12）：
const pt = placeAdjacent('think', px, py, thinkW, thinkH, 0, 0, 12, 44, false, true);
placeBubble(thinkEl, thinkBd, thinkW, thinkH, pt.bx, pt.by);
```

`placeBubble` 本体（284-290 行）**保留不动**——翻转后极端情况（超宽气泡）仍靠它 clamp 兜底，双保险。

### 顺手项（可选，非本任务范围）

738-742 行胶囊（follow 态）的 clamp 同模式可套 `placeAdjacent('capsule', mouse.x, mouse.y, CAPSULE_W, CAPSULE_H, 24, 24, 84, 84, true, true)`；胶囊贴边跳变感知比气泡更明显，建议二期顺手做。

## 3. 验收

1. **逐词浮现**：`~` 语音态指路时指导语逐词亮出，英文按词、中文按词（Segmenter 切分）阶梯 56ms；draw 循环反复调用不重播；同句不重播、换句立即重渲染；
2. **翻转滞回**：把鼠标移到屏幕右缘 10px 内水平晃动 ±10px——气泡翻到左侧后**稳定不动**；鼠标向屏内回移 ≥24px 才翻回右侧，边缘无横跳；lasso 圈顶贴近上缘时气泡落圈下方，圈下移富余 24px 后翻回上方；
3. **布局零回归**：折射背板与文字层不错位（词动画不动布局）；气泡测量、`frostChain` 重建逻辑无改动；
4. **语法与编译**：renderer.js 语法校验通过（如需 tsc 同步 types 则 `tsc=0`），重启灵标实测 1920×1080 @125%。

## 4. 不做清单

- 不引入动画库 / Web Animations API 驱动（CSS 动画足够，且不占 draw 循环帧）；
- 不做逐词回调音效、不做与 TTS 音轨逐字对齐（节奏同拍是「量级同拍」不是「帧对齐」，别过度设计）；
- 不给 `placeAdjacent` 加弹簧/缓动（翻转由状态机瞬时换位，平滑交给现有的跟随动画链）；
- 不动 `placeBubble` 本体与三个既有气泡的 DOM 结构。

> AI生成
