# 灵标（CursorMind）

> 有意识的光标，会指路的精灵——问一句「环切在哪」「微信设置在哪」，它飞过去圈住目标按钮、弹一句话提示，一步步带你操作。**不替你干，只教你下次自己干。**

教学型桌面 Agent：纯视觉方案（截图 + 视觉定位），对屏幕上**任何软件**生效，不要求目标软件开调试端口。

## 快速开始

### 环境要求

- Windows 10/11
- Node.js 18+（建议 20/22）
- DeepSeek API Key + 阿里云百炼（DashScope）API Key

### 三步跑起来

```bash
# 1. 安装依赖（Electron 二进制已配国内镜像，无需科学上网）
npm install

# 2. 配置密钥：复制模板，填入你自己的两个 key
cp .env.example .env    # Windows CMD 用: copy .env.example .env

# 3. 编译并启动
npm start
```

`.env` 内容（**每人自己的 key，此文件不进仓库**）：

```ini
DEEPSEEK_API_KEY=sk-...        # https://platform.deepseek.com
QWEN_API_KEY=sk-...            # https://bailian.console.aliyun.com
```

没有 key 也能启动，但会降级为本地知识库兜底，不是真 Agent。

### 使用

| 热键 | 作用 |
|---|---|
| `Ctrl+Alt+E` | 召唤精灵 + 弹出提问面板 |
| `Enter` | 提交问题 |
| `Ctrl+Alt+N` | **连续引导**：做完当前一步后按它，精灵重新看屏、指下一步 |
| `Ctrl+R` / 面板 `↺` | 重置对话，开始新任务 |
| `Esc` | 精灵退场 |

典型用法：问「帮我找到微信的设置界面」→ 精灵圈住微信图标 → 你双击打开 → 按 `Ctrl+Alt+N` → 它看到微信已开、圈住左下角菜单 → 你点开 → 再按 N → 指到「设置」项 → 任务完成。

### 语音/打字圈选图片（默认开启，无确认步骤）

1. 按 `~` 单击进入语音态（或长按 `~` 打开打字小卡；两种输入态都支持）；
2. **不按任何键，拖着鼠标在屏幕上画一个圈**（圈住想问的东西）——全程只有蓝色拖尾，没有橙圈、没有「圈好了」；
   > `~` 是**轻点**（<0.45 秒松开）= 语音小图标（星芒原位变竖条音频可视化）；**按住** >0.45 秒 = 打字卡。不要按住等语音，按住会被判成长按。
   > **快速双击 `~`** = 继续下一步（等价 `Ctrl+Alt+N`），只在**已有引导会话**时有效；重启后需先提一个问题建立引导。
3. 停住不动约 0.6 秒自动收笔，圈住区域**立刻变成图片附件**：
   - 打字卡：缩略图出现在输入行上方，右上角 X 可删，最多 4 张；左侧 `+` 可打开本地文件选择器添加图片；
   - 语音态：圈选图片叠成一摞照片，浮在语音小图标上方（只展示、不可点），长按 `~` 切到打字卡即可逐张删除；
4. 直接提问「这个是什么」「这两张有什么区别」（说话或打字）→ 灵标把**文字问题 + 所有附件图片**一起发给多模态模型，
   回答经面板 + 语音 + 气泡反馈。提交成功后附件清空；失败保留可重试。

**无 UI 入镜**：打字长按打开输入卡时，会在面板出现前预热一张全屏帧，收笔时直接从这张没有任何灵标 UI 的帧裁图；语音轻点**不预热**（避免吞掉双击窗口），收笔时实时截图并临时隐藏自己的 UI。两种方式裁出的缩略图都不会带蓝色拖尾、语音小图标或输入卡。

**手势识别**：只有同时满足「速度够 + 窗口内净转角够大（真的在绕圈）+ 圈够大」才记录为一次圈选；
普通拖动、路过、直线甩动都不会被误判。参数在 `renderer.js` 的
`RIDE_SPEED_MIN / RIDE_TURN_MIN / RIDE_MIN_DIAG`。

### MCP 能力开关（设置面板 → MCP）

设置面板底部是统一的 MCP 管理：一个总开关 + 每个服务器独立开关，列表里可直接编辑/删除，也内置了飞书、Blender、浏览器（Playwright）、文件系统、GitHub、Notion、Figma 模板。

- **生效范围**：MCP 工具由 DSH 后台任务调用（「帮我干」类任务），不影响即时指路快路径；问句里点到某个已启用的服务器名（如「用 Blender 建个模型」）也会路由到后台任务，教学类问句（教我/在哪/是什么）仍走视觉引擎；
- **注入方式**：每次后台任务启动前，主进程按当前启用的服务器重写 `.temp/mcp-servers.yml`，用 dsh 的 `--patch` + `insert:` 把 `@deepseek-ai/dsh-mcp-client` 条目挂进 headless profile（该插件随 dsh 一起安装，无需额外装）；
- **stdio 服务器**：填命令与参数（如 `uvx blender-mcp`、`npx -y @playwright/mcp@latest`），首次运行由 npx/uvx 自动拉取；
- **HTTP 服务器**：填 URL + Token（飞书按 `t-`/`u-` 前缀自动转成 `X-Lark-MCP-TAT` / `X-Lark-MCP-UAT` 头，其它服务走 `Authorization: Bearer`）；
- **配置持久化**：`%APPDATA%\cursormind\mcp.json`，按钮「复制配置路径」可拿到实际路径排查；
- **超时**：默认单次工具调用 120s、任务整体 180s；带 MCP 的任务整体放宽到 600s（`CURSORMIND_DSH_MCP_TIMEOUT_MS` 可调），单服务器可用 `toolTimeoutMs` 覆盖（Blender 模板给 600s）。

### 意图分发（阶段 1：快路径 + 模型兜底，默认关闭）

语音/打字不再只靠 `routeVoice` 的 if 链，而是：
**TurnSpec 上下文快照 → 窄快路径 →（未命中）一次模型分发 → 单能力执行 / clarify 追问 / 旧链回退**。

- 快路径：复制/删除/全选/撤销/重做、划选优化、明确的「X 个字」输入、纯粘贴、搜索粘贴、旧窄规则命中的后台任务、强教学问句直通视觉引擎；
- 模型分发：一次 DeepSeek function call，从**本轮可用能力**里选一个并抽参数；有图、剪贴板为空、复合意图、低置信、缺参数都走 `clarify`，不赌动作；
- 图文冲突：有图又要求「整理成文档」时先追问，不再被图片问答静默吞掉；
- 回退：模型超时/HTTP/解析失败 → 旧规则链；`CURSORMIND_LLM_ROUTER=0` 完全回旧链。

启用/灰度（`.env`）：

```ini
CURSORMIND_LLM_ROUTER=1       # 总开关（默认 0）
CURSORMIND_ROUTER_SHADOW=1    # 影子：旧链照常执行，只记录模型判断
CURSORMIND_ROUTER_TIMEOUT_MS=3200
CURSORMIND_ROUTER_CONF=0.72
```

观测：

- `.temp/router.jsonl`：每轮一条结构化决策（turn id、快路径、模型结果、旧链分支、是否回退、耗时），跨重启保留；
- `.temp/hotkey.log`：一行 `[route] turn=... mode=... fast=... router=... exec=...`。

评测（需先 `npm run build`）：

```bash
node scripts/router-eval.mjs --offline   # 快路径/参数，不调模型
node scripts/router-eval.mjs --llm       # 真实分发（消耗少量额度）
```

真机自检：`CURSORMIND_ROUTER_TEST=1` 启动后，向 `.temp/router-ask.txt` 写一句话，当前现场会只判不执行，结果写 `.temp/router-last.json`。

### 圈选表格编辑（Excel / WPS，默认可用）

在 Excel/WPS 里**先选中要改的多单元格区域**（推荐），或直接圈选表格区域，然后说「把这一列单价乘以 1.1」「表头标红加粗」「保留两位小数」：

- 走 `table_edit` 能力：读当前区域 → 模型生成修改计划 → 预览卡片显示实际 `address` 与改动 → 点「替换」才写入；
- 只改用户要求的单元格/行列，写前备份、写后回读校验；**不自动保存**（保留用户的 Ctrl+S）；
- 删除行列前会先在桌面 `灵标工作区` 落一份工作簿副本；`Ctrl+Z` 或「撤销」优先恢复表格修改的数值/公式；
- 复用 `tools/office-kit` 的 `live_excel.py` 与 `scripts/table-com.ps1`；WPS 的 `RangeFromPoint` 坐标可能偏一格，所以「表格内已选区域」优先，圈选矩形只做兜底。

需要时可用 `CURSORMIND_PYTHON` 指定 Python，`CURSORMIND_LIVE_EXCEL` / `CURSORMIND_TABLE_COM` 覆盖脚本路径。

### 逐字语音流水线（流式 LLM + 流式 TTS，默认开启）

回答不再等“整段生成 → 整段合成 → 下载 → 播放”，而是：

```text
LLM token 流 → 句子切分（首句 8–24 字）→ 每句 SSE 流式 TTS（PCM16）→ WebAudio 按时间轴排程
```

- **LLM 流**：Agent 的 chat 用 `stream:true` 读 delta；如果模型转向 `tool_calls`，立即停播已流出的过程文字。
- **TTS 流**：百炼 `qwen3-tts-flash` + `X-DashScope-SSE: enable` + `response_format:"pcm"`，拿到的是 24k 单声道 PCM16。
- **播放**：本机 Electron 的 WebAudio `AudioContext` 在隐藏/透明窗口里 `currentTime` 恒为 0（实测），所以实际播放走**面板的 `<audio>` 队列**：首块 0.32s 立即播，后续 PCM 合并成约 1.28s 的 WAV 包；面板用**双 `<audio>` 预加载**下一包，播完直接切换，减少块间停顿。URL/WAV 旧路径保留为流式失败回退。
- WebAudio 播放器代码仍保留在面板/overlay 里，等换环境或 Chromium 修复后可重新启用。
- **不念标签**：`[POINT:...]` 与完整代码块会从流式文本里剔除。

实测（2026-11-28，本机）：

- TTS SSE 首块 **250–390ms**；每块 15,360B ≈ 0.32s 音频；
- Agent 真机：`vstream start` → `play-start` **+485ms**；
- LLM 首 token：`deepseek-flash` 约 **0.6–1.1s**，`deepseek-v4-flash-vision-exp` 约 **0.9–1.3s**（冷启动偶发更慢）。
- 因此把 Agent 主脑默认设为 `deepseek-flash`（支持图像），可用 `CURSORMIND_AGENT_MODEL` 覆盖。

配置/回滚：

```ini
CURSORMIND_LLM_STREAM=1     # =0 关闭 LLM token 流
CURSORMIND_TTS_STREAM=1     # =0 回滚整段 URL WAV
CURSORMIND_AGENT_MODEL=deepseek-flash
```

自检：`CURSORMIND_TTS_TEST=1` 启动后自动说一句；`CURSORMIND_AGENT_STREAM_TEST=1` 自动问一句。日志看 `.temp/hotkey.log` 的 `[tts] stream first`、`vstream start/first/end`、`play-start`。

### 光标 UI 小样（实验，默认关闭）

```bash
# PowerShell
$env:CURSORMIND_CURSOR_UI='1'; npm start
# Git Bash / CMD
CURSORMIND_CURSOR_UI=1 npm start
```

- 系统标准箭头替换为蓝箭头（`SetSystemCursor`，零延迟；文本 I-beam/小手不变）；
- `~` 单击进入语音：**不藏系统光标**，光标周围出现彩色辉光 + 散射粒子，大小/密度随麦克风音量变化；语音小图标显示；
- `~` 长按仍是光标旁的扁平打字卡；
- 关闭应用或托盘「恢复系统光标」还原；去掉环境变量重启即恢复原样。
- 这是实验开关：只覆盖主屏；崩溃后下次启动自愈还原；强杀后若光标残留，重启应用或托盘还原即可。

### 光标蓝色拖尾（只在语音/打字态出现）

进入语音态（`~` 单击）或打字态（`~` 长按）后，鼠标身后会跟一条蓝色柔光拖尾；退出输入态立即消失：

- 头部（光标处）宽而亮 → 尾部收窄、透明度递减，自然消失（默认约 0.5 秒轨迹，尾巴比较长）；
- **连续无分段**：沿平滑后的路径按 4.5 DIP 间距盖预先渲染好的柔光笔刷，相邻戳完全重叠；
  外加一条渐变亮芯线把整条串起来；
- **性能**：不再用逐帧 `ctx.filter` 模糊（那是"桌面卡、语音栏不跟手"的元凶）；
  画布静止时不重绘、拖尾重绘限速 ~60fps、只有球真正可见时才写 DOM transform；
- 125Hz 鼠标轮询（8ms）+ 弹簧跟随（`SPRING_K=700`），稳态滞后约速度的 5%，语音小图标跟手；
- 瞬移保护（>220 DIP 的单帧跳变清空重来），全屏无跳点；
- **系统原生鼠标箭头始终显示在拖尾最前方**（不替换、不隐藏系统光标）。

可调参数（`renderer.js`）：`TRAIL_MS`（尾巴长短，默认 520）/ `TRAIL_MIN_STEP`（采样密度）/
`SPRING_K / SPRING_C`（跟手快慢）。
设置面板关掉「灵标球」时拖尾一起隐藏。

细节：只在语音/打字态采集、只读轮询鼠标位置（无钩子无拦截，普通拖动零影响）；附件默认保留 10 分钟，
`Esc` / 重置 / 关闭面板 / 提交成功时清理。需要临时关闭画圈采集：启动前设 `CURSORMIND_LASSO=0`；
需要回滚旧的「单圈 VQA」链路：设 `CURSORMIND_ATTACH=0`。

## 架构（本地轻量快路径 + 云端双模型）

```
提问/语音提交 → 预取 DIP 截图 + 前台窗口（面板出现前 / ASR 并行）
  → 本地轻量层（零模型，CPU 短时）
       ① 桌面/资源管理器：SysListView32 LVM → 图标名称 + 物理矩形 → DIP
       ② 标准控件：UIA + Windows OCR（P1，helper 内）
  → 高置信命中 → 精灵直接 flyTo + 话术 + 写入引导历史（<0.5s，不调云端）
  → 未命中/PS 纯图标 → 一次 qwen3.8-max（关闭思考）看「前台窗口裁剪图」
       → bbox + label + 短话术 → flyTo + 话术 + seed（不再跑 DeepSeek 首轮）
  → 复杂多步/失败 → DeepSeek Agent（复用预取截图，不重截）
```

桌面图标 LVM 已实测：`Progman → SysListView32` 可读出 125 个图标名称与屏幕矩形
（例：微信 `152,409,75,75` 物理 @125% → `122,327,60,60` DIP）。

```
src/main/
├── agent.ts            # ReAct + 快路径 fastLocate + 引导 seed/finalAnswer
├── local-locate.ts     # 意图解析、桌面图标匹配、物理→DIP、前台窗口矩形
├── helper-client.ts    # 本地 C# helper 的 JSONL 客户端（超时/重启/回退）
├── screenPrefetch.ts   # 输入阶段 DIP 截图 + 前台信息预取
├── vlm-locator.ts      # Qwen3.8-Max：locate（旧）/ locateQuestion（快路径，裁剪坐标）
├── brain.ts            # 入口：fastLocate → Agent
├── overlay.ts          # 透明置顶覆盖层 + 点击穿透
└── screenshot.ts       # desktopCapturer（DIP）+ cropShot
renderer/               # Canvas 精灵 + 提问面板
shared/types.ts

helper/CursorMindHelper/Program.cs   # LVM 桌面图标 + foreground（C# net48，无模型）
helpers 构建产物：dist/helper/CursorMindHelper.exe（npm run build:helper）
```

回滚：`CURSORMIND_FAST_GUIDE=0` 关闭快路径，恢复原 DeepSeek Agent 链路；本地 helper 缺失/失败时自动回落云端，不影响启动。

技术决策与完整需求见《项目概述.md》。参考过 MudrikNow（Auto-Guide 状态机思路）与 Clicky（POINT 协议、取消模型）两个 MIT 项目，均为借鉴未 fork。

## 协作约定

- **开工先 `git pull`，完工马上 `git add → commit → push`**
- 小团队直接推 `main`；要并行改同一文件时开分支（`git switch -c feat-xxx`），合并回 main
- `.env` 永远不提交（`.gitignore` 已挡）；泄露过的 key 立刻去平台吊销换新
- 提交信息用中文说清楚改了什么

## 常用命令

```bash
npm run build:helper  # 编译 C# net48 本地 helper → dist/helper（无 csc 时告警跳过）
npm run build         # helper + tsc
npm start             # 编译 + 启动
npm run dev           # 直接启动（不重编译）
```

## 已知问题与修复

### 光标图标接管（默认关闭）

之前会用蓝箭头替换系统光标（语音/思考时再切成透明、由 overlay 画「箭头 + 流光」接管视觉）。
**现在是关闭状态**：`npm start` 后系统光标保持原样，overlay 也不画流光。

- 重新启用：启动前设环境变量 `CURSORMIND_CURSOR=1`
  （PowerShell：`$env:CURSORMIND_CURSOR='1'; npm start`；CMD：`set CURSORMIND_CURSOR=1 && npm start`）
- 关闭时仍保留**启动自愈**：如果上一次运行把光标换成了蓝箭头、标志文件还留着，下次启动会自动还原成系统默认，
  不会出现"鼠标一直是蓝箭头回不去"的情况。
- 相关代码：`src/main/cursor-takeover.ts`（`CURSOR_TAKEOVER_ENABLED`）、`src/main/index.ts` 启动段、
  `src/renderer/renderer.js` 的 `CURSOR_TAKEOVER_ENABLED` 与 `setCursorFX()`。
- 注意：关闭后待机时看不到「精灵本体」（原设计是"光标即灵标本体"，球态 DOM 一直 `opacity:0`）；
  召唤后的胶囊、指路透镜、气泡不受影响。若想恢复精灵伴随，需要把 `#orb` 的 ball 态重新显示出来。

### 屏幕顶部出现一条写着 `cursormind overlay` 的白条

**现象**：召唤/切窗口之后，屏幕最上方冒出一条白色横带，左边有灰色小字 `cursormind overlay`，过一会儿或移动一下窗口又自己消失。

**真因**：这是 Electron 在 Win11 24H2/25H2 上的已知问题（electron#47440 / #47946 / #39959）——
`transparent: true` + `frame: false` 的窗口在某些焦点/合成变化后，DWM 会把「非客户区」的旧帧
（标题栏）残留并合成出来。它**不是页面内容**：窗口样式里其实没有 `WS_CAPTION`，是 DWM 侧的缓存帧。
面板窗以前也中过同款（`panel.ts` 的 `dismissed` 注释），所以光靠 `roundedCorners` / `thickFrame` 关不干净。

**现在的修法**（`src/main/frameless-harden.ts`，双保险）：

1. **加固**：创建后摘掉能画标题栏的样式位（`WS_CAPTION / WS_THICKFRAME / WS_SYSMENU / MIN|MAXBOX / BORDER / DLGFRAME`），
   并让 DWM 关闭该窗口的非客户区渲染（`DWMWA_NCRENDERING_POLICY = DISABLED`）；
2. **刷新**：覆盖层改为「首帧就绪后再 `showInactive`」（不让 DWM 先看到一个带标题栏的窗口），
   并在**任何窗口的显示/隐藏/焦点变化**后对覆盖层强制一次 `SWP_FRAMECHANGED` + `RedrawWindow(FRAME)`，
   把可能已经冒出来的白条当场擦掉（微秒级、不动位置、不抢焦点）。

覆盖层 / 提问面板 / 看板 / 后台任务条四个窗口都接入了这套加固。若仍偶发，优先看
`.temp/hotkey.log` 与 `%APPDATA%\cursormind\cursor-debug.log`，并记下触发前的操作序列。

> AI生成
