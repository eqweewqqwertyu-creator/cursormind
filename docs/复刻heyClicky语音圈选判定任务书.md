# 灵标 CursorMind · 复刻 heyClicky「语音圈选判定」任务书

> 交付对象：灵标项目组
> 来源：对 heyClicky（.NET WinUI 语音助手，`C:\Users\eqwee\AppData\Local\HeyClickyApp`）的 REA 静态逆向结论
> 上游文档：《复刻heyClicky总体方针与项目计划.md》
> 版本：v1.0 · 2026-11-12

---

## 0. 一句话目标

语音会话激活期间，用户**不按任何键、纯移动鼠标**徒手画圈；系统靠「dwell 静止」收笔，把**带橙色墨迹的截图**发给多模态模型，由模型视觉判定圈选了什么并回答，灵标按教学宗旨给出操作路径。

## 1. 被复刻对象的机制（逆向结论浓缩）

heyClicky 的圈选**没有本地圆形识别算法**——程序集里不存在 lasso / circle-detection 逻辑。它的三段式结构：

1. **采集**：语音会话激活时，全局只读获取鼠标坐标流（无按键判定 = `IsAnyButtonDown` 为 false 时仍持续采点），移动超阈值才开始记点；
2. **收笔**：dwell 判定（悬停静止 = 笔画结束），**不依赖点击**，另设「开口说话即截断」第二收笔通道；
3. **判定**：截取**带墨迹的屏幕**发给多模态模型，模型直接「看」手绘圈判断圈住了什么；辅以 UIA 文本增强（沿轨迹采样点取圈内文字）。

复刻的核心认知：**识别智能放在模型侧，本地只做采集、收笔、证据合成。**

## 2. 路线决策（相对灵标圈选 v1 的变更）

| 项 | v1（已停用） | 2.0（本任务） |
|---|---|---|
| 采集源 | 鼠标喂点钩子（`setCursorHook`） | **主进程 `screen.getCursorScreenPoint()` 轮询**——只读查询、零拦截，对系统鼠标零干扰。v1 停用根因（钩子干扰普通拖动）就此消除 |
| 收笔判定 | `isCircleGesture`（4s 尾段几何判定圈手势） | **dwell 断流收笔 + 闭合粗检**（见 §4.2 / §4.3），复杂判定移交给模型 |
| 判定圈住了什么 | 无（v1 只画圈） | 带墨截图 → 多模态 VQA（见 §7 prompt） |
| 触发模型 | — | 收笔仅展示「圈好了，问它吧」气泡，**用户开口提问才发起调用**（模型调用最小化） |
| 开关 | `CURSORMIND_LASSO=1` 手动启用 | 新方案零干扰，建议**默认启用**；过渡期可保留环境变量做灰度 |

交互入口不变：仍是 **~ 单击进入语音态时激活采集**，双击 / Esc / ASR 完成 / voiceAbort 停止，五个接线点语义全部保留。

## 3. 模块改造清单

| 文件 | 改动 |
|---|---|
| `main/pointerRide.ts`（新建，或并入 `overlay.ts`） | 轮询采集器（§4.1），替换 v1 的 `setCursorHook` 职责 |
| `index.ts` | 五个接线点把 `setCursorHook` / `feedVoiceCursor` 换成 `PointerRide.start()/stop()`；新增 `lasso:capture-screen` invoke handler（§4.5） |
| `lasso.ts` | 删 `isCircleGesture` 几何判定；`activateLasso` 触发条件改为收笔事件；新增 `finishStroke`（收笔 → 橙圈 + 截图暂存 + 气泡）与 `fadeTrail`（非闭合墨迹渐隐丢弃） |
| `renderer.js` | 墨迹渲染保留；新增 dwell 监视（§4.2）与闭合粗检（§4.3）；提问时合成带墨截图（§4.4） |
| `brain.ts` | 撤胶囊同步停的挂点不变；新增 drawing turn 类型（附截图 + 轨迹数据） |
| `types.ts` | 若需新增 IPC 指令则同步定义 |

## 4. 代码

### 4.1 主进程采集器（TypeScript）

```ts
// main/pointerRide.ts —— 复刻 heyClicky PointerMoveFeed + PointerInput
// 依赖 electron.screen；只读查询，无钩子无拦截，非语音会话期零开销
import { screen, BrowserWindow } from 'electron';

export interface RidePoint { x: number; y: number; t: number }

const POLL_MS = 16;           // ~60Hz
const SAMPLE_DIST_PX = 4;     // 移动 ≥4px 才记点（沿用 v1 采样密度）
const ARM_DIST_PX = 24;       // 累计移动 ≥24px 才开始发点：普通路过不画墨

export class PointerRide {
  private timer: NodeJS.Timeout | null = null;
  private last: RidePoint | null = null;
  private armed = false;
  private ink: BrowserWindow | null = null;   // 墨迹窗引用

  constructor(inkWindow: BrowserWindow) { this.ink = inkWindow; }

  start() {
    if (this.timer) return;
    this.last = null; this.armed = false;
    this.timer = setInterval(() => this.tick(), POLL_MS);
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.ink?.webContents.send('pointer-ride:stop');
    this.last = null; this.armed = false;
  }

  private tick() {
    const p = screen.getCursorScreenPoint();          // DIP 坐标
    const now = Date.now();
    const pt: RidePoint = { x: p.x, y: p.y, t: now };
    if (!this.last) { this.last = pt; return; }
    const d = Math.hypot(pt.x - this.last.x, pt.y - this.last.y);
    if (d < SAMPLE_DIST_PX) return;                    // 静止断流 → renderer 侧 dwell 由「无新点超时」判定
    this.last = pt;
    if (!this.armed) {
      // 累计移动量在此简化为逐点累计；如需精确可存累加器
      if (Math.hypot(pt.x - this.origin.x, pt.y - this.origin.y) < ARM_DIST_PX) return;
      this.armed = true;
    }
    this.ink?.webContents.send('pointer-ride:point', pt);
  }

  private origin: RidePoint = { x: 0, y: 0, t: 0 };     // start() 时置首点
}
```

> 实现注意：`armed` 累计判定请补一个 `accrued += d` 累加器写法，上面为示意；重点是**未达阈值前的移动不进 renderer**。

### 4.2 renderer dwell 收笔（JavaScript，墨迹窗内）

```js
// 复刻 heyClicky HighlightLayer.FinalizeOpenDwell。
// 采样为「移动触发制」：静止即断流，故 dwell 判定简化为「DWELL_MS 内无新点」——语义等价于
// heyClicky 的「滑窗内所有点都在 DwellRadius 内」，工程量减到十行。
const DWELL_MS = 600;          // 静止 600ms → 收笔
let dwellTimer = null;
let trail = [];               // 本次笔画点列（DIP）

ipcRenderer.on('pointer-ride:point', (_e, pt) => {
  trail.push(pt);
  drawTrailSegment(pt);                 // 现有浅橙笔迹渲染，颜色 #F97316
  scheduleDwellWatch();
});

function scheduleDwellWatch() {
  clearTimeout(dwellTimer);
  dwellTimer = setTimeout(() => {
    if (trail.length >= 10 && closesLikeLoop(trail)) {
      finishStroke(trail);              // → 橙圈 + 截图暂存 + 「圈好了，问它吧」气泡
    } else {
      fadeTrail();                      // 非圈墨迹渐隐丢弃，不打扰用户
    }
    trail = [];
  }, DWELL_MS);
}

// 第二收笔通道：ASR 首帧语音活动即截断采笔（对应 heyClicky「开口说话即收笔」）
onAsrFirstAudio(() => { clearTimeout(dwellTimer); if (trail.length >= 10) { trail = []; fadeTrail(); } });
```

### 4.3 闭合粗检（本地预检，只挡明显无效墨迹，不做识别）

```js
function closesLikeLoop(pts) {
  if (pts.length < 10) return false;
  const xs = pts.map(p => p.x), ys = pts.map(p => p.y);
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  const diag = Math.hypot(maxX - minX, maxY - minY);
  if (diag < 40) return false;                          // 太小不成圈（屏幕像素）
  const a = pts[0], b = pts[pts.length - 1];
  return Math.hypot(a.x - b.x, a.y - b.y) < diag * 0.25; // 起终点距离 < 对角线 25% → 视作闭合
}
```

### 4.4 提问时合成「带墨截图」（renderer，仅用户开口提问才执行）

```js
// 关键：不要赌透明 alwaysOnTop 墨迹窗会被 desktopCapturer 截进去（WGC/DXGI 对透明置顶窗有边缘情况），
// 自己把轨迹烧进截图，100% 稳定。对应 heyClicky 的 CaptureDrawingForModel（ScreenJpeg + PenStrokes 双通道）。
async function captureWithInk(pts) {
  const { scaleFactor } = await ipcRenderer.invoke('lasso:capture-meta'); // 目标屏缩放（125% 环境 = 1.25）
  const jpeg = await ipcRenderer.invoke('lasso:capture-screen');         // 主进程 desktopCapturer，物理像素
  const img = await loadBlob(jpeg);
  const cvs = document.createElement('canvas');
  cvs.width = img.width; cvs.height = img.height;
  const ctx = cvs.getContext('2d');
  ctx.drawImage(img, 0, 0);
  ctx.strokeStyle = '#F97316';               // 灵标改写动作色，与精灵球视觉语言统一
  ctx.lineWidth = 6 * scaleFactor; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.beginPath();
  const sampled = downsample(pts, 40);      // ~40 点均匀重采样，控制 prompt 体积
  sampled.forEach((p, i) => i ? ctx.lineTo(p.x * scaleFactor, p.y * scaleFactor)
                              : ctx.moveTo(p.x * scaleFactor, p.y * scaleFactor));
  ctx.stroke();
  return toJpeg(cvs, 0.85);
}
```

> **DPI 坑（必测）**：`getCursorScreenPoint` 返回 DIP，截图是物理像素，125% 缩放机器上轨迹烧图前必须乘 `scaleFactor`，否则墨迹在图上偏移 25%。多显示器按 `screen.getDisplayNearestPoint` 归到目标屏再截该屏。

### 4.5 主进程截屏 handler（index.ts 新增）

```ts
ipcMain.handle('lasso:capture-screen', async () => {
  const primary = screen.getPrimaryDisplay();          // 或按光标所在屏
  const sources = await desktopCapturer.getSources({
    types: ['screen'], thumbnailSize: { width: primary.size.width * 1.25, height: primary.size.height * 1.25 }
  });
  return sources[0].thumbnail.toJPEG(85);              // 物理像素 JPEG buffer
});
```

## 5. 参数表（默认值，全部可调）

| 参数 | 值 | 来源 / 理由 |
|---|---|---|
| 轮询间隔 | 16ms | ~60Hz，一跳 IPC 无压力 |
| 采点间距 | ≥4px | 沿用 v1 手写采样密度 |
| 激活阈值（累计移动） | 24px | 普通路过不画墨 |
| dwell 时长 | 600ms | heyClicky `DwellMinimumDuration` 同量级 |
| 闭合判定 | 起终点 < 对角线 25%，点数 ≥10，包围盒对角线 ≥40px | 只挡无效墨迹，不挡歪圈 |
| 发送轨迹降采样 | 40 点 | 控制上下文体积 |
| 截图 JPEG 质量 | 0.85 | 视觉判定够用 |

## 6. IPC 协议（新增三条）

| 通道 | 方向 | 载荷 |
|---|---|---|
| `pointer-ride:point` | main → renderer | `{x, y, t}`，DIP 坐标 |
| `pointer-ride:stop` | main → renderer | 终段清理墨迹 |
| `lasso:capture-screen` | invoke（renderer → main） | 返回物理像素 JPEG；配套 `lasso:capture-meta` 返回 `{scaleFactor}` |

## 7. VQA Prompt 模板（brain.ts 的 drawing turn）

```text
你是灵标——桌面软件教学助手。用户刚才在屏幕上徒手画了一个圈（图中橙色笔迹），随后口头提问：「{question}」。

请完成：
1. 判断橙色圈内被圈住的界面元素是什么（控件类型、名称/文本、所属应用窗口）；
2. 用一句话确认你的理解（例：「你圈的是 Chrome 的地址栏」）；
3. 按灵标的教学宗旨回答：不替用户执行操作，而是教他下次自己完成——给出到达该功能的最短路径（菜单/快捷键/设置项名称），必要时给 2-4 步操作序列；
4. 若圈选目标与问题无关，指出并请用户重新圈选。

轨迹补充数据（屏幕坐标系，DIP）：起点 {sx},{sy}；包围盒 {x},{y},{w}×{h}；圈住区域中心约 {cx},{cy}。
若提供了 UIA/CDP 文本证据（见第三层），优先采信。
```

## 8. 第三层（可选增强，额度宽裕再做）

- **浏览器目标走 CDP**（推荐先做）：灵标已用 Chrome for Testing，按圈心坐标调 `DOM.getNodeForLocation` 直接拿到节点选择器与文本，比截图判定更准且省 token；
- **任意窗口走 UIA 边车**：PowerShell 子进程调 `IUIAutomationTextRange.ExpandToEnclosingUnit`（复刻 heyClicky `HighlightTextHarvester`），沿轨迹采样点取圈内文字 + 外层链接 URL，作为文本证据附在 prompt。

## 9. 验收标准与测试

**验收**：

1. 非语音会话期：轮询器完全停止，任务管理器 CPU 0% 增量；
2. 语音态画圈（无按键）→ 静止 600ms → 橙圈 +「圈好了，问它吧」；开口提问 → 答案正确指代被圈元素（实测 Chrome 地址栏、学习通页面各一例）；
3. 普通移动鼠标路过（累计 <24px）不产生墨迹；开口说话立即截断采笔；
4. 双击 / Esc / voiceAbort 墨迹全清理，无残留；
5. 125% 缩放实测：墨迹在发送截图上的位置与屏幕所见一致；
6. `tsc=0` 编译通过，需重启灵标实测。

**测试纪律（离线先行）**：dwell 收笔、闭合粗检边界（开口 U 形拒绝 / 近闭合 O 接受）、DPI 换算、降采样，全部先写离线单测 + 蒙特卡洛（随机轨迹上闭合误报率）；端到端只烧 1-2 次额度验证视觉判定。

## 10. 禁止事项

1. **禁止**用 WH_MOUSE_LL 等低级鼠标钩子实现采集（v1 停用根因）；只用 `screen.getCursorScreenPoint()` 轮询；
2. **禁止**本地实现圆形度 / 手势分类器等复杂识别——判定交给多模态模型，本地只做 dwell + 闭合粗检；
3. **禁止**收笔后自动发起模型调用——必须经「圈好了，问它吧」确认，用户开口才调用；
4. **禁止**在非语音会话期启动任何轮询。

## 附注（来自逆向分析方）

1. §2 的开关决策（默认启用 vs 保留 `CURSORMIND_LASSO` 灰度）按发布节奏定，建议直接默认启用并删除旧开关；
2. §4.1 采集器里 `armed` 判定是示意写法，落地时改成累加器，别照抄；
3. 需要 Chrome CDP 文本证据通道的完整接线代码，找逆向分析方补第二份任务书。

> AI生成
