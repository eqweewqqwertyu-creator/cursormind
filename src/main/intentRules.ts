/**
 * 纯意图规则（无 electron / 无 mcpConfig 依赖）。
 *
 * dshRunner 与 fastRoute 共用；dshRunner 保留同名包装函数，
 * 内部读取实时启用的 MCP 服务器，行为与原版一致。
 */

/** 工作任务意图：直接动手类（写/建/生成 + 文件/脚本/代码等宾语） */
const TASK_RE =
  /(写|创建|生成|新建|做个|做一份|建立一个|整理|导出|批量)(一个|一份|个|一下)?[^。？！?]{0,24}(脚本|代码|文件|文件夹|目录|程序|网页|页面|html|excel|word|txt|json|csv|md|文档|清单|列表|报告|表格|demo|示例)/i;

/** 教学词：出现即优先视觉引导，除非用户显式要求代做 */
// 与旧 dshRunner.TEACH_RE 逐字一致（off 模式 parity）；裸「怎么」的教学守卫只在 fastRoute/dispatcher 里用。
const TEACH_RE = /(教我|怎么教|怎么用|如何|怎么操作|在哪|哪里|是什么|什么意思|什么用)/;

export function isWorkTaskIntent(text: string): boolean {
  if (TEACH_RE.test(text)) return false; // 「教我怎么写脚本」→ 视觉引导，不代干
  return TASK_RE.test(text);
}

export type McpServerBrief = { name: string; serverName: string };

/**
 * MCP 任务意图：文本点到某个「已启用」的 MCP 服务器 → 后台 dsh。
 * 「用 blender 做个房子」靠服务器名命中；教学句除非显式说 MCP 否则仍走视觉。
 */
export function isMcpTaskIntent(text: string, servers: McpServerBrief[]): boolean {
  if (!servers || servers.length === 0) return false;
  const t = String(text || '');
  const explicitMcp = /mcp/i.test(t);
  if (!explicitMcp && TEACH_RE.test(t)) return false;
  const low = t.toLowerCase();
  // 服务器名按分隔符拆词：「Edge 浏览器」里的「浏览器」也要能命中；
  // 同时保留完整名与 serverName（browser / blender）。
  const keys = new Set<string>();
  for (const s of servers) {
    for (const raw of [s.name, s.serverName]) {
      const v = String(raw || '').trim();
      if (!v) continue;
      keys.add(v);
      for (const part of v.split(/[\s/|&·,，、()（）]+/)) {
        const p = part.trim();
        if (p) keys.add(p);
      }
    }
  }
  return Array.from(keys)
    .filter((k) => k.length >= 2)
    .some((k) => low.includes(k.toLowerCase()));
}