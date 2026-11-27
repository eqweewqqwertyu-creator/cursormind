# 灵标 × Blender MCP：让内置 DeepSeek Harness 直接建模

> 目标：对灵标说「用 Blender 建一个蓝色立方体并渲染」，灵标把任务交给内置的 DeepSeek Harness，
> Harness 通过 MCP 调用 `blender-mcp`，`blender-mcp` 再经本机 socket（默认 9876）驱动已打开的 Blender。

## 0. 链路

```
语音/打字
  └─ 意图路由（isWorkTaskIntent / isMcpTaskIntent）
       └─ runDshTask（后台任务，独立 dsh 进程）
            └─ --patch .temp/mcp-servers.yml（insert: @deepseek-ai/dsh-mcp-client）
                 └─ stdio: uvx blender-mcp（MCP server）
                      └─ TCP localhost:9876（Blender 插件 BlenderMCPServer）
                           └─ bpy：建对象 / 材质 / 渲染 / Hyper3D 生成
```

工具在模型侧的名字是 `mcp__blender__<tool>`，常见有 `get_scene_info`、`get_object_info`、
`execute_blender_code`（跑 bpy 脚本）、`get_viewport_screenshot`，以及按开关启用的
Poly Haven / Hyper3D Rodin / Sketchfab / Poly Pizza / Hunyuan3D 资源工具。

## 1. 前置条件（本机已具备）

| 组件 | 本机状态 | 说明 |
|---|---|---|
| Blender 4.2 | `C:\Program Files\Blender Foundation\Blender 4.2\blender.exe` | 已装 |
| blender-mcp 插件 | `%APPDATA%\Blender Foundation\Blender\4.2\scripts\addons\addon.py` | 已存在，`ADDON_PROTOCOL_VERSION = 5`，与服务端期望一致；插件启用后**自动启动** 9876 服务 |
| uv / uvx | `C:\Users\eqwee\.local\bin\uvx.exe` | 已在 uv 缓存里拉过 `blender-mcp` |
| 灵标 MCP 配置 | `%APPDATA%\cursormind\mcp.json` 已有 Blender 条目（`uvx blender-mcp`） | 总开关是关的 |

## 2. 三步开跑

1. **Blender 侧**：`Edit → Preferences → Add-ons` 搜 `Blender MCP` 并勾选启用（首次启用后建议重启 Blender）。
   右下角 3D 视图按 `N`，侧栏出现 `BlenderMCP`，确认 **Auto-Start Server** 已勾选或手点一次
   `Connect to MCP server`。端口保持 9876。
2. **灵标侧**：`~` 长按打开设置（或托盘 → 设置）→ MCP 区：
   - 打开 **MCP 总开关**；
   - `Blender` 一行保持启用（命令 `uvx`、参数 `blender-mcp`）；
   - 没配 token 的飞书条目先关掉，避免每次任务都白连一次；
   - 点保存。
3. **触发**：长按 `~` 打字或短按 `~` 说话，例如：
   - 「用 Blender 建一个蓝色立方体，加太阳光并渲染一张图」
   - 「Blender 里把场景里的物体列出来」
   - 「用 Blender 生成一个低多边形机器人模型」（走 Hyper3D/Rodin，需在插件里开对应开关并配 key）

任务会出现在右上角任务条，完成后可点「看结果」。

## 3. 验证链路（不花模型额度）

仓库内探针脚本走的是同一条 stdio 协议，只验证 MCP ↔ Blender 这一段：

```bash
# 1) 握手 + 列工具（Blender 不必开着也能出工具列表）
node .temp/mcp-probe.js

# 2) 真正读一次场景（这一步要求 Blender 已开且 9876 在监听）
node .temp/mcp-probe.js --call get_scene_info
```

判据：

- `TOOLS n: ...` 里能看到 `get_scene_info, execute_blender_code, ...` → MCP server 正常；
- `CALL get_scene_info → {"status":"success",...}` 里有物体列表 → Blender 侧连通；
- 报 `connect refused / timeout` → Blender 没开、插件没启用，或端口不是 9876。

机器不同、uvx 不在 PATH 时，可显式指定：
`node .temp/mcp-probe.js --cmd "C:/Users/<你>/.local/bin/uvx.exe"`。

## 4. 排障

| 现象 | 原因 | 处理 |
|---|---|---|
| 任务里模型说「没有可用工具」 | 灵标 MCP 总开关关着 / 条目未启用 | 打开总开关并保存；确认 `.temp/mcp-servers.yml` 里出现 `mcp-blender` |
| `uvx: command not found` | Electron 进程的 PATH 没有 `~/.local/bin` | 把条目命令改成 `C:\Users\<你>\.local\bin\uvx.exe`，或从含 uv 的终端启动灵标 |
| 工具调用了但超时 | Blender 端卡在长任务（AI 生成） | Blender 模板已给 `toolTimeoutMs: 600000`；整体超时 `CURSORMIND_DSH_MCP_TIMEOUT_MS`（默认 600s） |
| 插件提示协议版本不一致 | 插件文件是旧拷贝 | `uvx blender-mcp install-addon` 后重启 Blender；若生成出重复副本（`addon.py` 与 `blender_mcp.py` 并存），只保留一个并重新启用 |
| 每次任务都慢一拍 | 还启用了连不上的 HTTP MCP（如无 token 的飞书） | 在面板里关掉它 |
| 想看 Harness 侧日志 | — | 灵标日志 `.temp/hotkey.log`，搜 `[dsh] MCP 注入`、`stderr` |

## 5. 设计取舍

- **为什么走后台任务通道**：MCP 工具只在 dsh 进程里注册（`ctx.tools`），视觉指路引擎看不到它们；
  因此「用 blender 做 X」必须进 `runDshTask`。`isMcpTaskIntent` 用「已启用服务器的 name/serverName
  出现在问句里」作为判据，且教学类问句（教我/在哪/是什么）优先走视觉引擎，除非用户显式提到 MCP。
- **为什么每次任务重写 patch**：dsh 的 patch 是启动期加载的，重写文件 + 每次 spawn 保证面板改动立即生效。
- **为什么默认不 failOnStartupError**：Blender 没开时 MCP 连不上只应导致「没有该工具」，
  不该让整个后台任务无法启动。