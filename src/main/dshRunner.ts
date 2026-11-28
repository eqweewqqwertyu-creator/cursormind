import { spawn, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { app, Notification } from 'electron';
import { sendCommand } from './overlay';
import { showReply, getPanel } from './panel';
import { speak } from './tts';
import { setTrayBusy } from './tray';
import { getMemoryBrief, recordTask, learnFromTask } from './userMemory';
import { enabledMcpServers, type McpServer } from './mcpConfig';
import { syncTaskstrip } from './taskstrip';
import { getReadyLassos } from './attachments';
import {
  isWorkTaskIntent as isWorkTaskIntentPure,
  isMcpTaskIntent as isMcpTaskIntentPure,
} from './intentRules';

/**
 * DeepSeek Harness 执行引擎（dsh headless + DeepSeek API）——多 Agent 后台作业版。
 *
 * 官方开源框架 @deepseek-ai/dsh（MIT，「一切皆插件」架构，Cordis 微内核驱动），
 * headless profile 一次性应答任务：答案上 stdout、诊断上 stderr，
 * --json 输出 NDJSON 事件流（session/status/thinking/tool_call/tool_result/text/final）。
 *
 * 与 agent.ts（视觉教学引擎）分工：
 *  - agent.ts：屏幕上的「教我用」——截图、locate、指路，人在回路；
 *  - dshRunner：机器上的「帮我干」——建文件、写代码、跑命令，harness 交付。
 *
 * 多任务模型（v2）：单任务互斥 → 多 Agent 并行后台作业。
 *  - 每个 BgTask 一个独立 dsh 进程（独立模型会话、独立安全闸、独立超时），互不取消；
 *  - 并发上限 MAX_RUNNING（默认 3，CURSORMIND_BG_MAX 可调），超出的排队，完成自动补位；
 *  - 屏幕右上角有后台任务条（taskstrip.ts）实时展示进度；
 *  - 完成反馈低干扰：系统通知 + 语音短播报 + 任务条；面板在看才直接推结果，
 *    面板隐藏时不弹窗打断（点任务条「看结果」再展开）；
 *  - Esc / 新对话 不杀后台任务（后台作业独立生命周期），取消走任务条或托盘。
 *
 * 引擎唤起：项目依赖固化（npm i @deepseek-ai/dsh），spawn node 直调
 * node_modules/@deepseek-ai/dsh/lib/bin.js，跳过 npx 解析层与 cmd /c 外壳；
 * 依赖缺失时降级 npx（首次冷启动慢但可用）。
 *
 * 技能注入：skills 目录下的 <技能名>/SKILL.md（frontmatter 带 name/description/keywords），
 * 任务文本命中关键词的技能拼进 stdin 任务头（对标 heyClicky SynchronizeSkills
 * 的按需加载：不常驻全部，只注入相关的）。
 */

const DSH_PACKAGE = process.env.CURSORMIND_DSH_PACKAGE || '@deepseek-ai/dsh';

/**
 * MCP 注入：把设置面板里启用的 MCP 服务器写成 dsh 的 `--patch` 文件。
 *
 * dsh 的 patch 语义（@deepseek-ai/dsh-app-boot 的 applyEntryPatches）：
 *  - 裸条目 `{id, name, config}` 只能**覆盖已存在**的插件条目；
 *  - 新增条目必须用 `{ insert: [ ...entries ] }`（不带 id = 追加到根）。
 * 所以这里生成的是 insert 形式的 patch。
 */
const MCP_PATCH_FILE = path.join(__dirname, '..', '..', '.temp', 'mcp-servers.yml');

/** MCP 工具调用默认超时：Blender 建模、Hyper3D 生成这类操作常超过 60s */
const DEFAULT_MCP_TOOL_TIMEOUT_MS = 120000;

function yamlScalar(v: string): string {
  // 统一单引号（YAML 里单引号内只需把 ' 写成 ''）
  return "'" + String(v).replace(/'/g, "''") + "'";
}

function yamlIndent(lines: string[], n: number): string[] {
  const pad = ' '.repeat(n);
  return lines.map((l) => pad + l);
}

function serverToYaml(s: McpServer, indent: number): string[] | null {
  const id = 'mcp-' + s.serverName;
  const cfg: string[] = [];
  cfg.push('serverName: ' + yamlScalar(s.serverName));
  if (s.transport === 'stdio') {
    if (!s.command) return null;
    cfg.push('transport: stdio');
    cfg.push('command: ' + yamlScalar(s.command));
    if (s.args && s.args.length) {
      cfg.push('args:');
      for (const a of s.args) cfg.push('  - ' + yamlScalar(a));
    }
    if (s.env && Object.keys(s.env).length) {
      cfg.push('env:');
      for (const [k, v] of Object.entries(s.env)) cfg.push('  ' + k + ': ' + yamlScalar(v));
    }
  } else {
    if (!s.url) return null;
    cfg.push('transport: streamable-http');
    cfg.push('url: ' + yamlScalar(s.url));
    if (s.headers && Object.keys(s.headers).length) {
      cfg.push('headers:');
      for (const [k, v] of Object.entries(s.headers)) cfg.push('  ' + k + ': ' + yamlScalar(v));
    }
  }
  // 超时按服务器配置：建模/生成类 MCP（如 Blender）一次调用可能数分钟，默认 120s 不够
  const toolTimeout = s.toolTimeoutMs && s.toolTimeoutMs > 0 ? s.toolTimeoutMs : DEFAULT_MCP_TOOL_TIMEOUT_MS;
  cfg.push('toolCallTimeoutMs: ' + toolTimeout);

  const out: string[] = [];
  out.push('- id: ' + yamlScalar(id));
  out.push('  name: ' + yamlScalar('@deepseek-ai/dsh-mcp-client'));
  out.push('  config:');
  out.push(...yamlIndent(cfg, 4));
  return out.map((l) => ' '.repeat(indent) + l);
}

/** 生成 MCP patch 文件路径；没有启用任何 MCP 时返回 null（并清理旧文件） */
export function buildMcpPatch(): string | null {
  const servers = enabledMcpServers();
  const entries: string[] = [];
  for (const s of servers) {
    const y = serverToYaml(s, 4);
    if (y) entries.push(...y);
    else logEvent('MCP 跳过不完整配置: ' + s.name);
  }
  if (entries.length === 0) {
    try { if (fs.existsSync(MCP_PATCH_FILE)) fs.unlinkSync(MCP_PATCH_FILE); } catch { /* 忽略 */ }
    return null;
  }
  const lines: string[] = ['# 由灵标设置面板生成（MCP 能力开关）——每次任务启动前重写', '- insert:'];
  lines.push(...entries);
  try {
    fs.mkdirSync(path.dirname(MCP_PATCH_FILE), { recursive: true });
    fs.writeFileSync(MCP_PATCH_FILE, lines.join('\n') + '\n', 'utf-8');
    logEvent('MCP 注入 ' + servers.length + ' 个服务器 → ' + MCP_PATCH_FILE);
    return MCP_PATCH_FILE;
  } catch (e) {
    logEvent('MCP patch 写盘失败: ' + String(e));
    return null;
  }
}

type DshLaunchKind = 'direct' | 'dsh' | 'npx';

interface DshLaunch {
  kind: DshLaunchKind;
  cmd: string;
  args: string[];
}

/** PATH 上找一个可执行文件（Windows 按 PATHEXT 补扩展名，文件系统大小写不敏感） */
function findOnPath(name: string): string | null {
  const exts = (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean);
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of ['', ...exts]) {
      const p = path.join(dir, name + ext);
      try { if (fs.existsSync(p)) return p; } catch { /* 忽略坏路径 */ }
    }
  }
  return null;
}

/**
 * 组装 dsh 启动参数：启动器参数（--profile / --patch）必须排在应用参数
 * （--json / 任务 `-`）之前。新版 dsh（0.2.2+）把 --patch 当启动器参数，
 * 放在 --json 后面会被应用层当成未知选项直接报错。
 */
function dshArgs(prefix: string[], patch: string | null): string[] {
  const args = [...prefix, '--profile', 'headless'];
  if (patch) args.push('--patch', patch);
  args.push('--json', '-');
  return args;
}

/** dsh 入口解析：显式配置 > 项目依赖直调 > PATH 上的 dsh 启动器 > npx 兜底。
 *  直调用系统 node（PATH 解析）；不能用 process.execPath——Electron 主进程里它是
 *  electron.exe，且本构建 ELECTRON_RUN_AS_NODE 被 fuses 禁用。 */
function resolveDshCommand(): DshLaunch {
  const patch = buildMcpPatch();

  // 1) 显式指定（CURSORMIND_DSH_BIN 指向 bin.js 或 dsh 启动器）
  const explicit = (process.env.CURSORMIND_DSH_BIN || '').trim();
  if (explicit && fs.existsSync(explicit)) {
    if (/\.(cmd|bat)$/i.test(explicit)) {
      return { kind: 'dsh', cmd: 'cmd.exe', args: ['/c', explicit, ...dshArgs([], patch)] };
    }
    return { kind: 'direct', cmd: 'node', args: [explicit, ...dshArgs([], patch)] };
  }

  // 2) 项目依赖（dist/main/index.js → ../../node_modules/@deepseek-ai/dsh/lib/bin.js）
  const binJs = path.join(__dirname, '..', '..', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  if (fs.existsSync(binJs)) {
    return { kind: 'direct', cmd: 'node', args: [binJs, ...dshArgs([], patch)] };
  }

  // 3) PATH 上的 dsh（DeepSeek Harness 桌面版安装的启动器；npm/npx 不可用时也能跑）
  let dshBin = findOnPath('dsh');
  // WMI 启动的 Electron 有时拿不到用户 PATH：再试 DSH 桌面版的固定安装位置
  if (!dshBin) {
    const localDsh = path.join(process.env.LOCALAPPDATA || '', 'deepseek-harness', 'bin', 'dsh.cmd');
    if (fs.existsSync(localDsh)) dshBin = localDsh;
  }
  if (dshBin) {
    // .cmd/.bat 不能由 Node 20+ 直接 spawn，经 cmd /c 中转
    if (/\.(cmd|bat)$/i.test(dshBin)) {
      return { kind: 'dsh', cmd: 'cmd.exe', args: ['/c', dshBin, ...dshArgs([], patch)] };
    }
    return { kind: 'dsh', cmd: dshBin, args: dshArgs([], patch) };
  }

  // 4) 兜底：npx（慢，且依赖 npm；某些 DSH 桌面安装会把 npm 换成空壳）
  return { kind: 'npx', cmd: 'cmd.exe', args: ['/c', 'npx', '-y', DSH_PACKAGE, ...dshArgs([], patch)] };
}

// ── 技能加载（对标 heyClicky SynchronizeSkills：任务时按需挑选，不常驻）──
interface SkillEntry {
  dir: string;
  name: string;
  description: string;
  keywords: string[];
  body: string;
}

/** skills 根目录（与打包后的 dist/main 相对定位，和 loadSkills 同源） */
export function skillsRootPath(): string {
  return path.join(__dirname, '..', '..', 'skills');
}

/** 从 frontmatter 里宽容地取一个字段：支持单行值与 `>` / `|` 折叠块（取缩进续行拼一句） */
function fmField(fm: string, field: string): string {
  const lines = fm.split(/\r?\n/);
  const head = new RegExp('^' + field + ':[ \\t]*(.*)$');
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(head);
    if (!m) continue;
    let val = m[1].trim();
    if (['>', '>-', '|', '|-'].includes(val)) {
      const parts: string[] = [];
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j];
        if (/^[ \t]{2,}\S/.test(l)) parts.push(l.trim());
        else break;
      }
      val = parts.join(' ');
    }
    return val.replace(/^["']+|["']+$/g, '').trim();
  }
  return '';
}

/** 扫描 skills 下各技能目录的 SKILL.md，解析 frontmatter；首次读取后缓存（技能文件极少变） */
let skillCache: SkillEntry[] | null = null;
function loadSkills(): SkillEntry[] {
  if (skillCache) return skillCache;
  const skillsRoot = skillsRootPath();
  const entries: SkillEntry[] = [];
  try {
    for (const d of fs.readdirSync(skillsRoot)) {
      const md = path.join(skillsRoot, d, 'SKILL.md');
      if (!fs.existsSync(md)) continue;
      const raw = fs.readFileSync(md, 'utf-8');
      const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
      if (!m) continue;
      const name = (m[1].match(/^name:\s*(.+)$/m) || [])[1]?.trim() || d;
      const kwLine = (m[1].match(/^keywords:\s*(.+)$/m) || [])[1] || '';
      const keywords = kwLine.split(/[,，]/).map(s => s.trim()).filter(Boolean);
      entries.push({ dir: d, name, description: fmField(m[1], 'description'), keywords, body: m[2].trim() });
    }
  } catch { /* skills 目录不存在：零技能，纯任务直跑 */ }
  skillCache = entries;
  return entries;
}

// —— 技能启用开关（设置面板）：关闭的技能不再注入任务头 ——
// 持久化在 userData/skills-disabled.json（目录名数组）；与技能缓存分离，
// 开关切换后同时失效两个缓存，下一次任务即生效，无需重启。
let disabledCache: Set<string> | null = null;
function disabledFile(): string {
  return path.join(app.getPath('userData'), 'skills-disabled.json');
}
function loadDisabled(): Set<string> {
  if (disabledCache) return disabledCache;
  const set = new Set<string>();
  try {
    if (fs.existsSync(disabledFile())) {
      const j = JSON.parse(fs.readFileSync(disabledFile(), 'utf-8'));
      if (Array.isArray(j)) for (const x of j) set.add(String(x));
    }
  } catch { /* 坏文件按全启用处理 */ }
  disabledCache = set;
  return set;
}
function saveDisabled(set: Set<string>): void {
  disabledCache = set;
  try {
    fs.mkdirSync(path.dirname(disabledFile()), { recursive: true });
    fs.writeFileSync(disabledFile(), JSON.stringify([...set], null, 2), 'utf-8');
  } catch { /* 写盘失败静默：开关最多本次会话内回退 */ }
}

/** 任务文本命中哪些技能：任一关键词出现在任务里即命中；被关闭的技能不参与 */
function matchSkills(question: string): SkillEntry[] {
  const disabled = loadDisabled();
  return loadSkills().filter(s => !disabled.has(s.dir) && s.keywords.some(k => k && question.includes(k)));
}

// —— 设置面板：技能清单与开关 ——
export interface SkillPanelInfo {
  dir: string;
  name: string;
  description: string;
  keywords: string;
  enabled: boolean;
  bodyChars: number;
}

/** 面板用技能清单（含描述/关键词/启用态），启用的排前面 */
export function listSkillsForPanel(): SkillPanelInfo[] {
  const disabled = loadDisabled();
  return loadSkills().map(s => ({
    dir: s.dir,
    name: s.name,
    description: s.description,
    keywords: s.keywords.join('、'),
    enabled: !disabled.has(s.dir),
    bodyChars: s.body.length,
  })).sort((a, b) => (a.enabled === b.enabled ? a.name.localeCompare(b.name, 'zh') : a.enabled ? -1 : 1));
}

/** 路由快照用：已启用技能的轻量摘要（不读正文，避免 TurnSpec 膨胀） */
export interface SkillBrief {
  name: string;
  description: string;
  keywords: string[];
}

export function listEnabledSkillBriefs(): SkillBrief[] {
  const disabled = loadDisabled();
  return loadSkills()
    .filter((s) => !disabled.has(s.dir))
    .map((s) => ({ name: s.name, description: s.description, keywords: s.keywords }));
}

/** 开关一个技能：写盘 + 失效缓存（下一次任务即生效） */
export function setSkillEnabled(dir: string, enabled: boolean): void {
  const set = loadDisabled();
  if (enabled) set.delete(dir);
  else set.add(dir);
  saveDisabled(set);
  skillCache = null; // 顺带重扫 SKILL.md：面板里改完技能文件也能即刻生效
}

/** 把圈选图落到工作区，作为 dsh 任务的文件上下文（模型用 read_image 读取）。 */
function saveLassoImagesForTask(): string[] {
  const items = getReadyLassos();
  if (!items.length) return [];
  const dir = workspaceDir();
  const out: string[] = [];
  items.forEach((it, i) => {
    const m = /^data:image\/([a-z0-9+.-]+);base64,/i.exec(it.dataUrl || '');
    if (!m) return;
    const ext = m[1].toLowerCase().includes('png') ? 'png' : m[1].toLowerCase().includes('webp') ? 'webp' : 'jpg';
    const file = path.join(dir, `lasso-${Date.now()}-${i + 1}.${ext}`);
    try {
      fs.writeFileSync(file, Buffer.from((it.dataUrl || '').slice(m[0].length), 'base64'));
      out.push(file);
    } catch { /* 写盘失败忽略 */ }
  });
  return out;
}

/** 拼接技能上下文与任务文本，作为 stdin 任务头（含用户档案摘要） */
function composeTaskInput(question: string): { task: string; skills: string[] } {
  const hits = matchSkills(question);
  const memory = getMemoryBrief();
  const parts: string[] = [];
  if (memory) parts.push(`【用户档案——按此称呼与偏好行事】\n\n${memory}`);
  if (hits.length > 0) {
    // 单技能正文上限（默认 16000 字符，CURSORMIND_SKILL_MAX 可调）：导入的社区技能
    // 有的正文 4 万字符级，整段注入会把 stdin 任务头撑爆。截断后附完整文件路径，
    // 引擎有文件读取能力，需要细节时自行打开原文件。上限须容得下 office-kit
    // 技能正文（约 12KB）+ 末尾的 Office runtime 块。
    const bodyMax = Number(process.env.CURSORMIND_SKILL_MAX || 16000);
    parts.push(`【灵标技能规范——遵循后再干活】\n\n${hits.map(s => {
      const fullPath = path.join(__dirname, '..', '..', 'skills', s.dir, 'SKILL.md');
      const body = s.body.length > bodyMax
        ? s.body.slice(0, bodyMax) + `\n\n（本技能正文过长已截断；完整规范与配套脚本/参考文件都在技能目录里，需要时直接读取：${fullPath}）`
        : s.body;
      return `# 技能：${s.name}\n\n${body}`;
    }).join('\n\n---\n\n')}`);
  }
  const lassoImages = saveLassoImagesForTask();
  if (lassoImages.length) {
    parts.push(
      `【用户圈选的图片】已保存到本机（需要时用 read_image 读取；图里的网址/文字就是用户要打开或搜索的对象）：\n` +
      lassoImages.map((p) => '- ' + p).join('\n')
    );
  }
  parts.push(`【用户任务】\n${question}`);
  return { task: parts.join('\n\n---\n\n'), skills: hits.map(s => s.name) };
}

/** 引擎事件同步落盘（与 hotkey.log 同源，便于无 GUI 验证） */
const logFile = path.join(__dirname, '..', '..', '.temp', 'hotkey.log');
function logEvent(msg: string): void {
  try { fs.appendFileSync(logFile, '[dsh] ' + msg + '\n'); } catch { /* 忽略 */ }
}

/** 任务默认工作目录：桌面下的专属工作目录（用户能直接看到交付物） */
export function workspaceDirPath(): string {
  return path.join(app.getPath('desktop'), '灵标工作区');
}

function workspaceDir(): string {
  const dir = workspaceDirPath();
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function killTree(pid: number): void {
  try {
    // cmd /c npx 是进程树外壳（cmd→node→dsh），只 kill 外壳会留孤儿，须树杀
    spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
  } catch { /* 已退出 */ }
}

/** 工作任务意图（纯规则在 intentRules.ts；这里保留同名导出供旧调用方使用）。 */
export function isWorkTaskIntent(t: string): boolean {
  return isWorkTaskIntentPure(t);
}

/**
 * MCP 任务意图（纯规则在 intentRules.ts）：问句里点到某个「已启用」的 MCP 服务器 → dsh 通道。
 * 包装函数读取实时启用的服务器，行为与原版一致。
 */
export function isMcpTaskIntent(t: string): boolean {
  return isMcpTaskIntentPure(t, enabledMcpServers());
}

function truncate(s: string, n: number): string {
  const t = (s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

/** 风险闸：删除/外发类命令。任务文本已明确要求且带「确认」则放行（用户说了就干）。 */
const DANGER_RE = /(Remove-Item|\brm\s+-|\bdel\s+|\brd\s+\/s|format\s+[a-z]:|Clear-Content|Invoke-RestMethod\s+.*-Method\s+Post|Invoke-WebRequest\s+.*-Method\s+Post|curl\s+.*-X\s*POST|Send-MailMessage)/i;

function isConfirmed(t: string): boolean {
  return /确认|已经确认|确认删除|确认发送|同意/.test(t);
}

/** 工具调用摘要给用户看：write→文件名、pwsh→命令、read/glob→目标；MCP 去掉前缀 */
function toolDigest(tool: string, input: Record<string, unknown>): string {
  const file = (): string => path.basename(String(input.file_path || input.path || ''));
  switch (tool) {
    case 'write':
      return '写文件 ' + (file() || '新文件');
    case 'read':
      return '读 ' + (file() || '文件');
    case 'edit':
    case 'apply_patch':
      return '编辑 ' + (file() || '文件');
    case 'delete':
      return '删除 ' + (file() || '文件');
    case 'glob':
      return '找 ' + String(input.pattern || '文件');
    case 'grep':
      return '搜索 ' + truncate(String(input.pattern || input.query || ''), 28);
    case 'web_search':
      return '联网搜索 ' + truncate(String(input.query || ''), 28);
    case 'web_fetch':
    case 'browser':
      return '打开网页 ' + truncate(String(input.url || ''), 32);
    case 'pwsh':
    case 'bash':
      return truncate(String(input.command || input.description || ''), 36);
    default: {
      // MCP: mcp__<server>__<tool> → 只显示工具名，不展示参数全文
      if (tool.startsWith('mcp__')) {
        const rest = tool.replace(/^mcp__[^_]+__/, '');
        return rest.replace(/_/g, ' ');
      }
      return tool;
    }
  }
}

/** 语音朗读前剥掉 markdown 代码围栏（代码块读音会怪） */
function stripCodeFences(text: string): string {
  return (text || '').replace(/```[\s\S]*?```/g, '').trim();
}

// ── 多任务后台作业 ──────────────────────────────────────────

export type BgTaskStatus = 'queued' | 'running' | 'done' | 'failed' | 'blocked' | 'cancelled';
/** 细粒度阶段：status 只表达“排队/运行/终态”，phase 让灵动岛能显示“启动/思考/执行/停止中”。 */
export type BgTaskPhase =
  | 'queued'
  | 'starting'
  | 'thinking'
  | 'working'
  | 'cancelling'
  | 'done'
  | 'failed'
  | 'blocked'
  | 'cancelled';

/** 后台任务（多 Agent 作业单元：一个任务 = 一个独立 dsh 进程 = 一个独立模型会话） */
export interface BgTask {
  id: string;
  /** 展示标题（问题截断） */
  title: string;
  /** 原始任务文本（记忆回写与安全闸用） */
  question: string;
  status: BgTaskStatus;
  /** 灵动岛用的细粒度阶段；taskstrip 忽略 */
  phase: BgTaskPhase;
  /** 已执行到第几步（tool_call 计数） */
  step: number;
  finalText: string;
  inTok: number;
  outTok: number;
  skills: string[];
  /** 当前/最近一次工具调用（原始名 + 人话摘要）；灵动岛展示用 */
  currentTool: string;
  currentToolLabel: string;
  toolState: 'run' | 'ok' | 'err' | '';
  /** 失败/超时/安全拦截的短原因 */
  lastError: string;
  startedAt: number;
  endedAt: number | null;
  /** 进程引用（取消用；不出窗口） */
  proc: ChildProcess | null;
  /** 内部标记：用户请求取消 / 已从列表移除（收尾静默） */
  cancelRequested: boolean;
  removed: boolean;
  /** 本任务硬超时（ms）；MCP 建模这类慢任务比默认 180s 长，省略时用默认 */
  timeoutMs?: number;
}

/** 推给任务条/灵动岛的任务视图（剥掉进程引用等主进程内部字段） */
export interface BgTaskView {
  id: string;
  title: string;
  status: BgTaskStatus;
  phase: BgTaskPhase;
  step: number;
  finalText: string;
  inTok: number;
  outTok: number;
  skills: string[];
  currentTool: string;
  currentToolLabel: string;
  toolState: BgTask['toolState'];
  lastError: string;
  startedAt: number;
  endedAt: number | null;
  cancelRequested: boolean;
}

/** 任务列表（source of truth）；已完成的留在列表里等用户「清除已完成」 */
const tasks: BgTask[] = [];
/** 并发上限：默认 3 个 dsh 进程并行（各自独立模型会话）；CURSORMIND_BG_MAX 可调 */
const MAX_RUNNING = Math.max(1, Number(process.env.CURSORMIND_BG_MAX || 3));
let nextSeq = 1;

function view(t: BgTask): BgTaskView {
  return {
    id: t.id, title: t.title, status: t.status, phase: t.phase, step: t.step, finalText: t.finalText,
    inTok: t.inTok, outTok: t.outTok, skills: t.skills,
    currentTool: t.currentTool, currentToolLabel: t.currentToolLabel,
    toolState: t.toolState, lastError: t.lastError,
    startedAt: t.startedAt, endedAt: t.endedAt, cancelRequested: t.cancelRequested,
  };
}

/** 任务视图变更监听器（灵动岛/其他 UI 订阅；null 取消） */
export type BgTaskListener = (views: BgTaskView[]) => void;
let bgTaskListener: BgTaskListener | null = null;

export function setBgTaskListener(fn: BgTaskListener | null): void {
  bgTaskListener = fn;
}

function syncAll(): void {
  const views = tasks.map(view);
  syncTaskstrip(views);
  try {
    bgTaskListener?.(views);
  } catch {
    // 订阅方异常不能拖垮后台任务
  }
}

/** 派发任务（路由入口，签名与旧单任务版一致）：
 *  立即反馈「后台开工」，任务进列表；有空槽位就开跑，满员则排队。
 *  opts.turnId 仅用于日志追踪；opts.mcp 由分发器提供时作为超时语义权威。 */
export function runDshTask(
  question: string,
  opts?: { turnId?: string; mcp?: boolean }
): void {
  if (!process.env.DEEPSEEK_API_KEY) {
    sendCommand({ type: 'bubble', text: '未配置 DeepSeek API Key' });
    return;
  }
  const running = tasks.filter(t => t.status === 'running').length;
  const queued = running >= MAX_RUNNING;
  // MCP 任务：blender 建模 / AI 网格生成常超过 3 分钟，放宽整体超时（可 env 覆盖）。
  // 文本命中了已启用服务器就以 MCP 为准，防止分发器漏填/误填 mcp:false 把超时降回 180s。
  const mcpTask = opts?.mcp === true || isMcpTaskIntent(question);
  const timeoutMs = mcpTask
    ? Number(process.env.CURSORMIND_DSH_MCP_TIMEOUT_MS || 600000)
    : undefined;
  const task: BgTask = {
    id: 'bg-' + nextSeq++,
    title: truncate(question, 16),
    question,
    status: 'queued',
    phase: 'queued',
    step: 0,
    finalText: '',
    inTok: 0,
    outTok: 0,
    skills: [],
    currentTool: '',
    currentToolLabel: '',
    toolState: '',
    lastError: '',
    startedAt: 0,
    endedAt: null,
    proc: null,
    cancelRequested: false,
    removed: false,
    timeoutMs,
  };
  tasks.push(task);
  syncAll(); // 新任务立即出现在任务条/灵动岛（不必等第一次 tool_call）
  logEvent('派发 #' + task.id + (opts?.turnId ? ' turn=' + opts.turnId : '')
    + (queued ? '（排队，' + running + '/' + MAX_RUNNING + ' 满员）' : '')
    + ': ' + truncate(question, 40));
  sendCommand({
    type: 'bubble',
    text: queued ? '收到，排队中：' + task.title : '收到，后台开工：' + task.title,
  });
  dispatchNext();
}

/** 调度：空槽位补位启动排队任务（保持到达顺序） */
function dispatchNext(): void {
  let running = tasks.filter(t => t.status === 'running').length;
  for (const t of tasks) {
    if (running >= MAX_RUNNING) break;
    if (t.status !== 'queued') continue;
    running++;
    void startTask(t);
  }
}

/** 启动一个任务：独立进程跑 dsh headless；直调未连上自动降级 npx 重试一次 */
async function startTask(task: BgTask): Promise<void> {
  task.status = 'running';
  task.phase = 'starting';
  task.startedAt = Date.now();
  task.lastError = '';
  task.currentTool = '';
  task.currentToolLabel = '';
  task.toolState = '';
  setTrayBusy(true, '后台作业');
  const cwd = workspaceDir();
  const { task: input, skills } = composeTaskInput(task.question);
  task.skills = skills;
  syncAll(); // 从 queued 变 running 立即反馈
  logEvent('#' + task.id + ' 启动: ' + (skills.length ? 'skills=' + skills.join(',') : 'skills=无')
    + ' task=' + truncate(task.question, 40));

  let dshCmd = resolveDshCommand();
  let out = await execOnce(task, dshCmd, input, cwd);

  // 未连上会话（依赖损坏/启动器失败）→ 若还没试过 npx，降级 npx 重跑一次
  if (!out.sessionLogged && !task.cancelRequested && !task.removed && dshCmd.kind !== 'npx') {
    logEvent('#' + task.id + ' ' + dshCmd.kind + ' 未连上，降级 npx 重试');
    const npxCmd: DshLaunch = {
      kind: 'npx', cmd: 'cmd.exe',
      args: ['/c', 'npx', '-y', DSH_PACKAGE, ...dshArgs([], buildMcpPatch())],
    };
    out = await execOnce(task, npxCmd, input, cwd);
  }

  finishTask(task, out);
}

interface DshUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  totalTokens?: number;
}
interface DshEvent {
  type?: string;
  sessionId?: string;
  phase?: string;
  text?: string;
  callId?: string;
  tool?: string;
  input?: Record<string, unknown>;
  status?: string;
  error?: unknown;
  usage?: DshUsage;
}

interface RunOutcome {
  sessionLogged: boolean; // dsh 是否真正连上（区分「跑完」与「根本没起来」）
  blocked?: boolean; // 安全闸中止
  finalText: string;
  inTok: number;
  outTok: number;
}

/** 子进程环境：补上 GUI 启动时常常缺失的 node / uvx / winget 目录，
 *  让 MCP 的 `node`/`npx`/`uvx` 不依赖父进程 PATH。 */
function execEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  const candidates = [
    path.join(process.env.USERPROFILE || '', '.local', 'node'),
    path.join(process.env.USERPROFILE || '', '.local', 'bin'),
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links'),
  ].filter((p) => p && fs.existsSync(p));
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  const cur = env[pathKey] || '';
  const missing = candidates.filter((p) => !cur.split(path.delimiter).includes(p));
  if (missing.length) env[pathKey] = missing.join(path.delimiter) + path.delimiter + cur;
  return env;
}

/** 单任务 spawn 执行：NDJSON 事件流实时更新任务对象（步骤/结果/token），
 *  安全闸与超时按任务独立；取消经 cancelRequested 标记。 */
function execOnce(task: BgTask, dshCmd: DshLaunch, input: string, cwd: string): Promise<RunOutcome> {
  const cancelled = (): boolean => task.cancelRequested;
  // 每一次 spawn 都是独立会话：实时 token 归零，防 npx 降级重跑重复累计
  task.inTok = 0;
  task.outTok = 0;
  const kindNote = dshCmd.kind === 'direct' ? 'bin.js直调' : dshCmd.kind === 'dsh' ? 'dsh启动器' : 'npx';
  logEvent('#' + task.id + ' spawn ' + dshCmd.kind + '（' + kindNote + '）');

  return new Promise<RunOutcome>((resolve) => {
    const outcome: RunOutcome = { sessionLogged: false, finalText: '', inTok: 0, outTok: 0 };
    let proc: ChildProcess;
    try {
      task.proc = proc = spawn(dshCmd.cmd, dshCmd.args, {
        cwd, env: execEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      logEvent('#' + task.id + ' spawn 异常: ' + truncate(String(e), 60));
      resolve(outcome);
      return;
    }

    const t0 = Date.now();
    try {
      if (proc.stdin) {
        proc.stdin.write(input, 'utf-8');
        proc.stdin.end();
      }
    } catch { /* stdin 关闭异常不阻塞 */ }

    const onLine = (line: string): void => {
      const s = line.trim();
      if (!s.startsWith('{')) return;
      let ev: DshEvent;
      try { ev = JSON.parse(s); } catch { return; }

      switch (ev.type) {
        case 'session':
          outcome.sessionLogged = true;
          task.phase = 'thinking';
          syncAll();
          logEvent('#' + task.id + ' session ' + (ev.sessionId || ''));
          break;
        case 'thinking':
          // 模型思考中（assistant message 提交后发出；不是逐 token 流）
          task.phase = 'thinking';
          syncAll();
          break;
        case 'tool_call':
          if (ev.tool) {
            task.step++;
            task.currentTool = ev.tool;
            task.currentToolLabel = toolDigest(ev.tool, ev.input || {});
            task.toolState = 'run';
            task.phase = 'working';
            logEvent('#' + task.id + ' 执行: ' + task.currentToolLabel);
            syncAll(); // 任务条/灵动岛步骤实时更新
            // A4 安全闸：删除/外发类命令且任务未明确确认 → 中止该任务（不影响其他任务）
            const cmd = String((ev.input || {}).command || '');
            if (ev.tool === 'pwsh' && DANGER_RE.test(cmd) && !isConfirmed(task.question)) {
              logEvent('#' + task.id + ' 安全拦截: ' + truncate(cmd, 80));
              outcome.blocked = true;
              task.lastError = '已拦下：检测到删除/外发操作';
              task.phase = 'cancelling';
              syncAll();
              if (proc.pid) killTree(proc.pid);
            }
          }
          break;
        case 'tool_result': {
          const err = !!ev.error
            || /error|fail/i.test(String(ev.status || ''));
          task.toolState = err ? 'err' : 'ok';
          task.phase = 'thinking';
          if (err) task.lastError = truncate(String(ev.error || '工具执行失败'), 80);
          syncAll();
          break;
        }
        case 'text':
          if (ev.text) outcome.finalText = ev.text; // 中间叙述，最终由 final 覆盖
          break;
        case 'final':
          outcome.finalText = ev.text || outcome.finalText;
          logEvent('#' + task.id + ' final: ' + truncate(outcome.finalText, 80));
          break;
        case 'status':
          if (ev.phase === 'step_end' && ev.usage) {
            outcome.inTok += ev.usage.inputTokens || 0;
            outcome.outTok += ev.usage.outputTokens || 0;
            // 实时 token（任务条不依赖，但灵动岛需要）
            task.inTok += ev.usage.inputTokens || 0;
            task.outTok += ev.usage.outputTokens || 0;
            syncAll();
          } else if (ev.phase === 'turn_start' || ev.phase === 'step_start') {
            task.phase = 'thinking';
            syncAll();
          }
          break;
        case 'error':
          task.lastError = truncate(String(ev.error || ev.text || '引擎错误'), 80);
          task.phase = 'failed';
          syncAll();
          break;
      }
    };

    let buf = '';
    if (proc.stdout) {
      proc.stdout.setEncoding('utf-8');
      proc.stdout.on('data', (chunk: string) => {
        if (cancelled()) return;
        buf += chunk;
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || '';
        for (const l of lines) onLine(l);
      });
    }
    if (proc.stderr) {
      proc.stderr.setEncoding('utf-8');
      proc.stderr.on('data', (chunk: string) => {
        const t = (chunk || '').trim();
        if (t) logEvent('#' + task.id + ' stderr: ' + truncate(t, 100));
      });
    }

    // 硬超时：harness 卡死不拖垮精灵（默认 3 分钟，MCP 任务按任务放宽）
    const timeoutMs = task.timeoutMs || Number(process.env.CURSORMIND_DSH_TIMEOUT_MS || 180000);
    const timer = setTimeout(() => {
      if (!cancelled() && proc.pid) {
        logEvent('#' + task.id + ' 超时终止');
        task.lastError = '超时终止';
        task.phase = 'cancelling';
        syncAll();
        killTree(proc.pid);
      }
    }, timeoutMs);

    proc.on('error', (e) => {
      clearTimeout(timer);
      task.lastError = truncate(e.message, 80);
      task.phase = 'failed';
      syncAll();
      logEvent('#' + task.id + ' 进程错误: ' + truncate(e.message, 60));
      resolve(outcome);
    });

    proc.on('close', (code) => {
      clearTimeout(timer);
      task.proc = null;
      logEvent('#' + task.id + ' 进程退出: code=' + code + ' 耗时=' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
      resolve(outcome);
    });
  });
}

/** 任务收尾：归档状态 + 低干扰反馈（系统通知 + 语音短播报 + 任务条；
 *  面板可见才直接推结果，隐藏时不弹窗打断——点任务条「看结果」再看）。 */
function finishTask(task: BgTask, out: RunOutcome): void {
  task.endedAt = Date.now();
  task.finalText = (out.finalText || '').trim();
  task.inTok = out.inTok;
  task.outTok = out.outTok;
  if (task.status === 'running') {
    if (task.cancelRequested) task.status = 'cancelled';
    else if (out.blocked) task.status = 'blocked';
    else if (task.finalText) task.status = 'done';
    else task.status = 'failed';
  }
  task.phase = (task.status as BgTaskStatus) === 'running' ? 'failed' : (task.status as BgTaskPhase);
  if (task.status === 'failed' && !task.lastError) task.lastError = '引擎未产出结果';
  if (task.status === 'cancelled' && !task.lastError) task.lastError = '已取消';
  logEvent('#' + task.id + ' 收尾: ' + task.status + ' in=' + task.inTok + ' out=' + task.outTok);

  if (task.removed) {
    // 用户已从列表删除：安静收尾，不发通知
    setTrayBusy(false);
    syncAll();
    dispatchNext();
    return;
  }

  const tokens = task.inTok + task.outTok;
  const usageNote = tokens > 0 ? `（${tokens.toLocaleString()} tokens）` : '';

  switch (task.status) {
    case 'done': {
      const full = task.finalText + (usageNote ? `\n\n${usageNote}` : '');
      // 面板在看 → 直接推结果；面板隐藏 → 不弹窗打断，通知 + 语音 + 任务条提示
      const panel = getPanel();
      if (panel && !panel.isDestroyed() && panel.isVisible()) {
        showReply(full);
      }
      notify('后台任务完成：' + task.title, '点任务条可看结果' + (usageNote ? ' ' + usageNote : ''));
      speak('后台任务完成：' + task.title);
      sendCommand({ type: 'bubble', text: truncate('完成：' + task.title, 30) });
      // A1 记忆回写：最近任务同步追记，档案主体异步由 DeepSeek 更新（fire-and-forget）
      recordTask(task.question, stripCodeFences(task.finalText));
      learnFromTask(task.question, task.finalText);
      break;
    }
    case 'blocked':
      notify('后台任务已拦下：' + task.title, '检测到删除或外发操作，该任务已中止');
      sendCommand({ type: 'bubble', text: '检测到删除或外发，任务已拦下' });
      break;
    case 'failed':
      notify('后台任务失败：' + task.title, '引擎未产出结果（检查 node 或依赖）');
      sendCommand({ type: 'bubble', text: truncate('失败：' + task.title, 30) });
      break;
    case 'cancelled':
      sendCommand({ type: 'bubble', text: truncate('已取消：' + task.title, 30) });
      break;
  }

  setTrayBusy(false);
  syncAll();
  dispatchNext(); // 空出槽位，补位排队任务
}

function notify(title: string, body: string): void {
  try {
    if (Notification.isSupported()) new Notification({ title: '灵标 · ' + title, body }).show();
  } catch { /* 通知失败静默 */ }
}

// ── 任务管理（任务条 / 托盘调用）──────────────────────────────

export function getBgTasks(): BgTaskView[] {
  return tasks.map(view);
}

function findTask(id: string): BgTask | null {
  return tasks.find(t => t.id === id) || null;
}

/** 取消单个任务：排队中直接撤，运行中树杀进程（close 回调安静归档） */
export function cancelBgTask(id: string): void {
  const task = findTask(id);
  if (!task) return;
  if (task.status === 'queued') {
    task.status = 'cancelled';
    task.phase = 'cancelled';
    task.lastError = '已取消';
    task.endedAt = Date.now();
    logEvent('#' + id + ' 排队撤销');
    syncAll();
    return;
  }
  if (task.status === 'running') {
    task.cancelRequested = true;
    task.phase = 'cancelling';
    syncAll();
    if (task.proc && task.proc.pid) killTree(task.proc.pid);
    logEvent('#' + id + ' 用户取消');
  }
}

/** 从列表移除（运行中的先取消；收尾静默不通知） */
export function removeBgTask(id: string): void {
  const task = findTask(id);
  if (!task) return;
  task.removed = true;
  if (task.status === 'running') {
    task.cancelRequested = true;
    if (task.proc && task.proc.pid) killTree(task.proc.pid);
  }
  tasks.splice(tasks.indexOf(task), 1);
  logEvent('#' + id + ' 从列表移除');
  syncAll();
}

/** 清除已完成/已取消的任务（运行中与排队中的保留） */
export function clearDoneBgTasks(): void {
  for (let i = tasks.length - 1; i >= 0; i--) {
    const s = tasks[i].status;
    if (s !== 'running' && s !== 'queued') tasks.splice(i, 1);
  }
  syncAll();
}

/** 看结果：用户主动点击 → 展开提问面板展示该任务的完整交付 */
export function viewBgTaskResult(id: string): void {
  const task = findTask(id);
  if (!task) return;
  const tokens = task.inTok + task.outTok;
  const usageNote = tokens > 0 ? `（${tokens.toLocaleString()} tokens）` : '';
  showReply((task.finalText || '（该任务没有产出文本）') + (usageNote ? `\n\n${usageNote}` : ''));
}

/** 全部取消并清空列表（仅退出时调用） */
export function cancelAllBgTasks(): void {
  for (const t of tasks) {
    if (t.status === 'running' || t.status === 'queued') {
      t.cancelRequested = true;
      t.removed = true;
      if (t.proc && t.proc.pid) killTree(t.proc.pid);
    }
  }
  tasks.length = 0;
}
