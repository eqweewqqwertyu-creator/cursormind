/**
 * MCP 能力配置：统一开关 + 多服务器列表。
 * 持久化到 userData/mcp.json（本地单用户文件）。
 *
 * 支持：
 *  - stdio：command/args/env（本地 MCP 进程）
 *  - streamable-http：url/headers（远程 MCP，如飞书）
 *  - 总开关 enabled + 每项 enabled；实际生效 = 总开关 && 该项
 *  - 兼容旧版 { enabled, feishu:{token,tools} }：自动迁移成一条飞书 server
 */
import * as fs from 'fs';
import * as path from 'path';
import { app } from 'electron';

export interface FeishuMcp {
  token: string;
  tools: string;
}

export type McpTransport = 'stdio' | 'streamable-http';

export interface McpServer {
  id: string;
  name: string;
  /** DSH 工具命名空间：mcp__<serverName>__<tool>，[A-Za-z0-9_-]{1,32} */
  serverName: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  /** HTTP 便捷字段；保存时会展开进 headers */
  token?: string;
  /** 工具白名单（飞书 X-Lark-MCP-Allowed-Tools 或自定义） */
  tools?: string;
  /** 单次工具调用超时（ms）；省略用默认 120s。Blender 建模/生成类工具可调大 */
  toolTimeoutMs?: number;
  enabled: boolean;
  builtin?: boolean;
  note?: string;
}

export interface McpConfig {
  enabled: boolean;
  servers: McpServer[];
  /** 旧版字段：保留给 dshRunner / 迁移，不再作为 UI 主入口 */
  feishu: FeishuMcp;
}

/** 常用云文档工具白名单（飞书当前支持「云文档」场景） */
export const DEFAULT_FEISHU_TOOLS =
  'fetch-doc,search-doc,create-doc,update-doc,list-docs,get-user,search-user,get-comments,add-comments';

const FEISHU_URL = 'https://mcp.feishu.cn/mcp';

/** 内置默认服务器：Blender MCP 默认开启，不依赖用户在面板里手动打开。
 *  Blender 没开时 MCP 客户端会连不上，但 dsh 任务仍能启动（failOnStartupError=false）；
 *  开 Blender + 插件后无需再进设置面板。 */
const BLENDER_DEFAULT: McpServer = {
  id: 'blender',
  name: 'Blender',
  serverName: 'blender',
  transport: 'stdio',
  command: 'uvx',
  args: ['blender-mcp'],
  toolTimeoutMs: 600000,
  enabled: true,
  builtin: true,
  note: '内置默认开启：需 uvx（uv）+ blender-mcp 插件；Blender 侧栏 Start MCP Server',
};

/** 内置 Edge 浏览器 MCP：常驻一个 Edge（CDP 9222），后续任务复用同一窗口/登录态。 */
const EDGE_DEFAULT: McpServer = {
  id: 'edge',
  name: 'Edge 浏览器',
  serverName: 'browser',
  transport: 'stdio',
  command: 'powershell.exe',
  args: [
    '-NoProfile',
    '-ExecutionPolicy', 'Bypass',
    '-File', path.join(__dirname, '..', '..', 'scripts', 'edge-mcp.ps1'),
  ],
  toolTimeoutMs: 180000,
  enabled: true,
  builtin: true,
  note: '常驻 Edge：CDP 9222 + %APPDATA%\\cursormind\\edge-profile；浏览器窗口/标签/登录态跨任务保留',
};

function defaultMcpConfig(): McpConfig {
  return {
    enabled: true,
    servers: [
      { ...BLENDER_DEFAULT, args: ['blender-mcp'] },
      { ...EDGE_DEFAULT, args: [...(EDGE_DEFAULT.args || [])] },
    ],
    feishu: { token: '', tools: DEFAULT_FEISHU_TOOLS },
  };
}

let cfg: McpConfig = defaultMcpConfig();

function cfgFile(): string {
  return path.join(app.getPath('userData'), 'mcp.json');
}

function slug(s: string): string {
  const v = String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return v || '';
}

function asArgs(v: unknown): string[] | undefined {
  if (Array.isArray(v)) return v.map((x) => String(x)).filter((x) => x.length > 0);
  if (typeof v === 'string' && v.trim()) return v.split(/\s+/).filter(Boolean);
  return undefined;
}

function asRecord(v: unknown): Record<string, string> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    const key = String(k).trim();
    if (key) out[key] = String(val ?? '');
  }
  return out;
}

function asNumber(v: unknown): number | undefined {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;
}

function normalizeServer(raw: unknown, idx: number, usedNames: Set<string>, usedIds: Set<string>): McpServer | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const name = String(r.name || '').trim() || 'MCP ' + (idx + 1);
  const transport: McpTransport = String(r.transport || '').toLowerCase() === 'stdio' ? 'stdio' : 'streamable-http';
  const url = String(r.url || '').trim();
  const token = String(r.token || '').trim();
  const tools = String(r.tools || '').trim();
  let serverName = slug(String(r.serverName || '')) || slug(name) || 'mcp' + (idx + 1);
  if (usedNames.has(serverName)) {
    let n = 2;
    while (usedNames.has(serverName + '-' + n)) n++;
    serverName = serverName + '-' + n;
  }
  usedNames.add(serverName);
  let id = String(r.id || '').trim() || 'mcp_' + Date.now().toString(36) + '_' + idx;
  if (usedIds.has(id)) id = id + '_' + idx;
  usedIds.add(id);

  const headers = asRecord(r.headers) || {};
  if (transport === 'streamable-http' && token && !headers.Authorization && !headers['X-Lark-MCP-TAT'] && !headers['X-Lark-MCP-UAT']) {
    if (url.includes('mcp.feishu.cn')) {
      headers[token.startsWith('u-') ? 'X-Lark-MCP-UAT' : 'X-Lark-MCP-TAT'] = token;
      if (tools) headers['X-Lark-MCP-Allowed-Tools'] = tools;
    } else {
      headers.Authorization = 'Bearer ' + token;
    }
  }

  return {
    id,
    name,
    serverName,
    transport,
    command: String(r.command || '').trim() || undefined,
    args: asArgs(r.args),
    env: asRecord(r.env),
    url: url || undefined,
    headers: Object.keys(headers).length ? headers : undefined,
    token: token || undefined,
    tools: tools || undefined,
    toolTimeoutMs: asNumber(r.toolTimeoutMs),
    enabled: r.enabled !== false && r.enabled !== 0,
    builtin: !!r.builtin,
    note: r.note ? String(r.note) : undefined,
  };
}

function normalizeServers(list: unknown[]): McpServer[] {
  const usedNames = new Set<string>();
  const usedIds = new Set<string>();
  const out: McpServer[] = [];
  for (let i = 0; i < list.length; i++) {
    const s = normalizeServer(list[i], i, usedNames, usedIds);
    if (s) out.push(s);
  }
  return out;
}

function findFeishu(): McpServer | undefined {
  return cfg.servers.find((s) => s.id === 'feishu' || s.serverName === 'feishu' || s.url === FEISHU_URL);
}

function syncFeishuLegacy(): void {
  const f = findFeishu();
  if (!f) return;
  if (f.token) cfg.feishu.token = f.token;
  if (f.tools) cfg.feishu.tools = f.tools;
  // 旧字段没有 token 时，从 headers 里回填
  if (!cfg.feishu.token) {
    cfg.feishu.token = f.headers?.['X-Lark-MCP-TAT'] || f.headers?.['X-Lark-MCP-UAT'] || '';
  }
  if (!cfg.feishu.tools) {
    cfg.feishu.tools = f.headers?.['X-Lark-MCP-Allowed-Tools'] || cfg.feishu.tools;
  }
  f.token = cfg.feishu.token || f.token;
  f.tools = cfg.feishu.tools || f.tools;
}

function ensureFeishuServer(): void {
  if (findFeishu() || !cfg.feishu.token) return;
  const headers: Record<string, string> = {};
  headers[cfg.feishu.token.startsWith('u-') ? 'X-Lark-MCP-UAT' : 'X-Lark-MCP-TAT'] = cfg.feishu.token;
  if (cfg.feishu.tools) headers['X-Lark-MCP-Allowed-Tools'] = cfg.feishu.tools;
  cfg.servers.unshift({
    id: 'feishu',
    name: '飞书',
    serverName: 'feishu',
    transport: 'streamable-http',
    url: FEISHU_URL,
    headers,
    token: cfg.feishu.token,
    tools: cfg.feishu.tools,
    enabled: true,
    builtin: true,
    note: '飞书云文档：搜索/创建/更新文档',
  });
}

function ensureBuiltinBlender(): void {
  if (!cfg.servers.some((s) => s.serverName === 'blender' || s.id === 'blender')) {
    cfg.servers.unshift({ ...BLENDER_DEFAULT, args: ['blender-mcp'] });
  }
}

function ensureBuiltinEdge(): void {
  if (!cfg.servers.some((s) => s.serverName === 'browser' || s.id === 'edge')) {
    cfg.servers.push({ ...EDGE_DEFAULT, args: [...(EDGE_DEFAULT.args || [])] });
  }
}

function persistDefaults(): void {
  try {
    fs.mkdirSync(path.dirname(cfgFile()), { recursive: true });
    fs.writeFileSync(cfgFile(), JSON.stringify(cfg, null, 2), 'utf-8');
  } catch { /* 忽略 */ }
}

export function loadMcp(): void {
  cfg = defaultMcpConfig();
  try {
    if (!fs.existsSync(cfgFile())) { persistDefaults(); return; }
    const j = JSON.parse(fs.readFileSync(cfgFile(), 'utf-8'));
    // 旧配置没有 enabled 字段时按默认开启处理
    cfg.enabled = j.enabled === undefined ? true : !!j.enabled;
    cfg.feishu.token = String(j.feishu?.token || '');
    cfg.feishu.tools = String(j.feishu?.tools || DEFAULT_FEISHU_TOOLS);
    if (Array.isArray(j.servers)) {
      cfg.servers = normalizeServers(j.servers);
    } else {
      // 旧版配置：把 feishu token 迁移成一条 server
      ensureFeishuServer();
    }
    ensureBuiltinBlender();
    ensureBuiltinEdge();
    syncFeishuLegacy();
    persistDefaults();
  } catch { cfg = defaultMcpConfig(); }
}

export function saveMcp(partial: Partial<McpConfig>): McpConfig {
  if (partial.enabled !== undefined) cfg.enabled = !!partial.enabled;
  if (Array.isArray(partial.servers)) cfg.servers = normalizeServers(partial.servers);
  if (partial.feishu) {
    if (partial.feishu.token !== undefined) cfg.feishu.token = String(partial.feishu.token).trim();
    if (partial.feishu.tools !== undefined) cfg.feishu.tools = String(partial.feishu.tools).trim();
    ensureFeishuServer();
    const f = findFeishu();
    if (f) {
      f.token = cfg.feishu.token;
      f.tools = cfg.feishu.tools;
      f.headers = { ...(f.headers || {}) };
      for (const k of ['X-Lark-MCP-TAT', 'X-Lark-MCP-UAT', 'X-Lark-MCP-Allowed-Tools']) delete f.headers[k];
      if (cfg.feishu.token) {
        f.headers[cfg.feishu.token.startsWith('u-') ? 'X-Lark-MCP-UAT' : 'X-Lark-MCP-TAT'] = cfg.feishu.token;
      }
      if (cfg.feishu.tools) f.headers['X-Lark-MCP-Allowed-Tools'] = cfg.feishu.tools;
    }
  }
  syncFeishuLegacy();
  // 新版列表里删掉飞书后，清掉旧 token，避免下次 load 又被迁移回来
  if (Array.isArray(partial.servers) && !findFeishu() && !partial.feishu) cfg.feishu.token = '';
  try {
    fs.mkdirSync(path.dirname(cfgFile()), { recursive: true });
    fs.writeFileSync(cfgFile(), JSON.stringify(cfg, null, 2), 'utf-8');
  } catch { /* 保存失败静默 */ }
  return getMcp();
}

/** 配置文件路径（设置面板「复制配置路径」用，便于排查） */
export function mcpConfigPath(): string {
  return cfgFile();
}

export function getMcp(): McpConfig {
  return {
    enabled: cfg.enabled,
    servers: cfg.servers.map((s) => ({
      ...s,
      args: s.args ? [...s.args] : undefined,
      env: s.env ? { ...s.env } : undefined,
      headers: s.headers ? { ...s.headers } : undefined,
    })),
    feishu: { token: cfg.feishu.token, tools: cfg.feishu.tools },
  };
}

/** 是否真正启用飞书 MCP（总开关 + 飞书项 + token） */
export function feishuActive(): boolean {
  const f = findFeishu();
  return cfg.enabled && !!f && f.enabled && !!cfg.feishu.token;
}

/** 根据 token 前缀判断 Header 名（t- → TAT 应用身份；u- → UAT 用户身份） */
export function feishuAuthHeader(): { name: string; value: string } | null {
  const t = cfg.feishu.token.trim();
  if (!t) return null;
  const name = t.startsWith('u-') ? 'X-Lark-MCP-UAT' : 'X-Lark-MCP-TAT';
  return { name, value: t };
}

/** 当前实际生效的服务器（总开关 && server.enabled） */
export function enabledMcpServers(): McpServer[] {
  if (!cfg.enabled) return [];
  return cfg.servers.filter((s) => s.enabled);
}

export { FEISHU_URL };
