/**
 * 圈选表格 → 按指令修改（Excel / WPS 实时 COM）。
 *
 * 复用 office-kit 的 live_excel.py 做读/写/公式/样式/重算/保存；
 * 本文件只补三件它没包的事：
 *  1. 把圈选矩形映射成单元格区域（scripts/table-com.ps1）；
 *  2. 让模型输出结构化的修改计划；
 *  3. 预览确认、备份、撤销。
 *
 * 原则：改的是用户眼前打开的文档（不启动新实例），写前先读，写后回读校验，
 * 默认不自动保存（保留用户的 Ctrl+S），删除行列前先落一份副本。
 */
import { app, screen } from 'electron';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getRecentForeground } from './screenPrefetch';
import { getLastReadyLasso } from './attachments';
import { showTextCard } from './textcard';
import { sendCommand } from './overlay';
import { speak } from './tts';
import { isAutoReplace } from './textops';
import type { TurnSpec } from './routerTypes';

const ROOT = path.join(__dirname, '..', '..');
const LIVE_SCRIPT =
  process.env.CURSORMIND_LIVE_EXCEL ||
  path.join(ROOT, 'tools', 'office-kit', 'assets', 'skills', 'excel-live-control', 'container_tools', 'live_excel.py');
const COM_SCRIPT = process.env.CURSORMIND_TABLE_COM || path.join(ROOT, 'scripts', 'table-com.ps1');
const BACKUP_FILE = path.join(ROOT, '.temp', 'table-edit-backup.json');
const LOG_FILE = path.join(ROOT, '.temp', 'hotkey.log');
const MAX_CELLS = 2000;
const MODEL_TIMEOUT_MS = 30000;

interface Target {
  workbook: string;
  sheet: string;
  address: string;
  rows: number;
  cols: number;
  via?: string;
}

interface RangeRead {
  address: string;
  rows: number;
  cols: number;
  values: unknown[][];
  formulas: string[][];
  formulaCells: number;
  errors: string[];
  merged: string[];
}

interface EditOp {
  type: string;
  range?: string;
  values?: unknown[][];
  formula?: string;
  style?: Record<string, unknown>;
  row?: number;
  col?: string;
  count?: number;
}

interface EditPlan {
  ops: EditOp[];
  summary: string;
}

interface ProcResult {
  code: number;
  stdout: string;
  stderr: string;
}

interface BackupRange {
  address: string;
  values: unknown[][];
  formulas: string[][];
}

interface Backup {
  workbook: string;
  sheet: string;
  ranges: BackupRange[];
  copy?: string;
  at: number;
}

function log(msg: string): void {
  try { fs.appendFileSync(LOG_FILE, '[table-edit] ' + msg + '\n'); } catch { /* 忽略 */ }
}

function bubble(text: string): void {
  sendCommand({ type: 'bubble', text });
}

function workspaceDir(): string {
  const dir = path.join(app.getPath('desktop'), '灵标工作区');
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* 已存在/无权限 */ }
  return dir;
}

/** 可用的 Python：优先用户已有的 TeleAgent 运行时（live_excel.py 只用标准库）。 */
function pythonPath(): string | null {
  const cands: Array<string | undefined> = [
    process.env.CURSORMIND_PYTHON,
    process.env.USERPROFILE
      ? path.join(process.env.USERPROFILE, '.local', 'share', 'TeleAgent', 'runtimes', 'python', 'python.exe')
      : undefined,
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Python', 'Python312', 'python.exe')
      : undefined,
    path.join(ROOT, 'tools', 'office-kit', '.venv', 'Scripts', 'python.exe'),
  ];
  for (const c of cands) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

function runProcess(
  cmd: string,
  args: string[],
  input: string | null,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<ProcResult> {
  return new Promise((resolve) => {
    let done = false;
    let timer: NodeJS.Timeout | null = null;
    let out = '';
    let err = '';
    let proc: import('child_process').ChildProcess | undefined;
    const finish = (code: number): void => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      try { signal?.removeEventListener('abort', onAbort); } catch { /* ignore */ }
      resolve({ code, stdout: out, stderr: err });
    };
    const onAbort = (): void => {
      try { proc?.kill(); } catch { /* ignore */ }
      finish(-2);
    };
    try {
      proc = spawn(cmd, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      err = String(e);
      finish(-1);
      return;
    }
    proc.stdout?.setEncoding('utf-8');
    proc.stderr?.setEncoding('utf-8');
    proc.stdout?.on('data', (d: string) => { out += d; });
    proc.stderr?.on('data', (d: string) => { err += d; });
    proc.on('error', (e) => { err += String(e); finish(-1); });
    proc.on('close', (code) => finish(code ?? -1));
    timer = setTimeout(() => {
      try { proc?.kill(); } catch { /* ignore */ }
      finish(-1);
    }, timeoutMs);
    if (input !== null && proc.stdin) {
      try { proc.stdin.write(input, 'utf-8'); proc.stdin.end(); } catch { /* ignore */ }
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseJson(text: string): any | null {
  const s = (text || '').trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch { /* continue */ }
  const i = s.indexOf('{');
  const j = s.lastIndexOf('}');
  if (i >= 0 && j > i) {
    try { return JSON.parse(s.slice(i, j + 1)); } catch { /* continue */ }
  }
  return null;
}

async function runLive(args: string[], signal?: AbortSignal, timeoutMs = 45000): Promise<any> {
  const py = pythonPath();
  if (!py) throw new Error('NO_PYTHON');
  if (!fs.existsSync(LIVE_SCRIPT)) throw new Error('NO_LIVE_SCRIPT');
  log('live ' + args.join(' ').slice(0, 180));
  const r = await runProcess(py, [LIVE_SCRIPT, ...args], null, timeoutMs, signal);
  const parsed = parseJson(r.stdout) || parseJson(r.stderr);
  if (!parsed) throw new Error('LIVE_JSON: ' + (r.stderr || r.stdout).slice(-300));
  return parsed;
}

let comSeq = 0;
async function runCom(req: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
  if (!fs.existsSync(COM_SCRIPT)) throw new Error('NO_COM_SCRIPT');
  const file = path.join(os.tmpdir(), 'cursormind-table-' + process.pid + '-' + (++comSeq) + '.json');
  fs.writeFileSync(file, JSON.stringify(req), 'utf-8');
  try {
    const r = await runProcess(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', COM_SCRIPT, '-RequestFile', file],
      null,
      20000,
      signal
    );
    const parsed = parseJson(r.stdout) || parseJson(r.stderr);
    if (!parsed) throw new Error('COM_JSON: ' + (r.stderr || r.stdout).slice(-300));
    return parsed;
  } finally {
    try { fs.unlinkSync(file); } catch { /* ignore */ }
  }
}

/** 定位目标：优先用户在表格里的多单元格选区，否则用圈选矩形反推单元格区域。 */
async function getTarget(signal?: AbortSignal): Promise<{ target?: Target; error?: string }> {
  const lasso = getLastReadyLasso();
  const fg = getRecentForeground(30_000);
  let scale = 1;
  try { scale = screen.getPrimaryDisplay().scaleFactor || 1; } catch { scale = 1; }
  const r = await runCom({
    action: 'selection',
    hwnd: fg?.hwnd || '',
    rect: lasso?.rect || null,
    scale,
  }, signal);
  if (!r || r.ok !== true) {
    if (r && r.stage === 'attach') return { error: '请先打开一个 Excel 或 WPS 表格，并保持窗口打开' };
    return { error: '没能连上当前表格：' + (r?.error || '未知错误') };
  }
  const rows = Number(r.rows || 0);
  const cols = Number(r.cols || 0);
  const address = String(r.address || '');
  if (!address || rows < 1 || cols < 1) return { error: '没定位到要修改的单元格区域' };
  if (rows * cols > MAX_CELLS) {
    return { error: `圈选区域有 ${rows}×${cols} 个单元格，太大了，请圈小一点（上限 ${MAX_CELLS}）` };
  }
  return {
    target: {
      workbook: String(r.workbook || ''),
      sheet: String(r.sheet || ''),
      address,
      rows,
      cols,
      via: String(r.via || ''),
    },
  };
}

async function readRange(target: Target, signal?: AbortSignal): Promise<RangeRead> {
  const r = await runLive([
    'read_range',
    '--workbook', target.workbook,
    '--sheet', target.sheet,
    '--range', target.address,
    '--formulas',
    '--max-cells', String(MAX_CELLS),
  ], signal);
  if (!r.ok) throw new Error('READ: ' + (r.error || r.stage || 'unknown'));
  return {
    address: String(r.address || target.address),
    rows: Number(r.rows || 0),
    cols: Number(r.columns || 0),
    values: Array.isArray(r.values) ? r.values : [],
    formulas: Array.isArray(r.formulas) ? r.formulas : [],
    formulaCells: Number(r.formula_cells || 0),
    errors: Array.isArray(r.errors) ? r.errors : [],
    merged: Array.isArray(r.merged) ? r.merged : [],
  };
}

interface ChatMessage { role: 'system' | 'user'; content: string; }

async function callModel(messages: ChatMessage[], signal?: AbortSignal): Promise<string | null> {
  const key = process.env.DEEPSEEK_API_KEY;
  if (!key) return null;
  const base = process.env.DEEPSEEK_API_BASE || 'https://api.deepseek.com';
  const model = process.env.DEEPSEEK_MODEL || 'deepseek-flash';
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), MODEL_TIMEOUT_MS);
  const onAbort = (): void => ctl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const resp = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({ model, messages, temperature: 0.1, max_tokens: 4096 }),
      signal: ctl.signal,
    });
    if (!resp.ok) {
      log('model HTTP ' + resp.status);
      return null;
    }
    const data = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
    return data.choices?.[0]?.message?.content || null;
  } catch (e) {
    log('model error: ' + String(e).slice(0, 140));
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

function buildPlanPrompt(target: Target, read: RangeRead, instruction: string): ChatMessage[] {
  const sys = [
    '你是 Excel/WPS 表格编辑助手。用户在表格中圈选了区域，你要按用户要求生成一个可执行的修改计划。',
    '只输出一个 JSON 对象，不要 markdown、不要解释。',
    '格式：{"ops":[...],"summary":"一句话说明"}',
    '可用 op：',
    '1. 写值：{"type":"set","range":"B2:B4","values":[[11],[21],[16]]}  // range 矩形；values 行×列必须与 range 一致',
    '2. 写公式：{"type":"formula","range":"D2:D4","formula":"=B2*C2"}  // 公式应用到整个 range，相对引用会填充',
    '3. 设置格式：{"type":"style","range":"A1:D1","style":{"bold":true,"fill":"#FFF2CC","number_format":"#,##0","h_align":"center"}}',
    '   允许的 style 键：font_name, font_size, bold, italic, color, fill, number_format, h_align, v_align, indent, wrap, column_width, border',
    '4. 插入/删除行列：',
    '   {"type":"insert_rows","row":5,"count":1} / {"type":"delete_rows","row":6,"count":1}',
    '   {"type":"insert_cols","col":"E","count":1} / {"type":"delete_cols","col":"F","count":1}',
    '规则：',
    '- 只改用户要求涉及的单元格/行列；不要动未提及的内容，不要重排或重命名。',
    '- 涉及计算（乘以/加上/合计/求和/百分比等）时，优先用 formula 写公式（例如整列乘 1.1 用 =B2*1.1），除非用户明确要固定数值。',
    '- 不要编造数据；不确定就让 ops 为空，在 summary 里说明。',
    '- 公式必须以 = 开头；禁止 WEBSERVICE/HYPERLINK/DDE/EXEC/RTD/CALL/REGISTER.ID 等外部或危险函数。',
    '- range 用 A1 记法，必须在当前工作表内，尽量限制在圈选区域附近。',
    '- 数值用 number，文本用 string；日期用 Excel 能识别的字符串。',
  ].join('\n');
  const user = [
    `工作表：${target.sheet}`,
    `圈选区域：${target.address}（${read.rows} 行 × ${read.cols} 列）`,
    `当前值（二维数组，按行）：${JSON.stringify(read.values)}`,
    `当前公式（二维数组，空串表示普通值）：${read.formulaCells > 0 ? JSON.stringify(read.formulas) : '（无公式）'}`,
    `用户要求：${instruction}`,
  ].join('\n');
  return [
    { role: 'system', content: sys },
    { role: 'user', content: user },
  ];
}

function colNum(letters: string): number {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

function colLetter(n: number): string {
  let s = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function parseA1(addr: string): { r1: number; c1: number; r2: number; c2: number } | null {
  const m = /^\$?([A-Z]{1,3})\$?(\d+)(?::\$?([A-Z]{1,3})\$?(\d+))?$/i.exec((addr || '').trim());
  if (!m) return null;
  const c1 = colNum(m[1]);
  const r1 = Number(m[2]);
  const c2 = m[3] ? colNum(m[3]) : c1;
  const r2 = m[4] ? Number(m[4]) : r1;
  if (!c1 || !c2 || !r1 || !r2) return null;
  return { r1: Math.min(r1, r2), c1: Math.min(c1, c2), r2: Math.max(r1, r2), c2: Math.max(c1, c2) };
}

function a1(r1: number, c1: number, r2 = r1, c2 = c1): string {
  return colLetter(c1) + r1 + ':' + colLetter(c2) + r2;
}

const STYLE_KEYS = new Set([
  'font_name', 'font_size', 'bold', 'italic', 'color', 'fill', 'number_format',
  'h_align', 'v_align', 'indent', 'wrap', 'column_width', 'border',
]);
const FORMULA_DENY = /(WEBSERVICE|HYPERLINK|DDE|EXEC|RTD|CALL|REGISTER\.ID|FILTERXML|IMPORTXML|IMPORTRANGE)/i;

function nearSelection(
  p: { r1: number; c1: number; r2: number; c2: number },
  sel: { r1: number; c1: number; r2: number; c2: number }
): boolean {
  const rowGap = Math.max(0, Math.max(sel.r1 - p.r2, p.r1 - sel.r2));
  const colGap = Math.max(0, Math.max(sel.c1 - p.c2, p.c1 - sel.c2));
  return rowGap <= 100 && colGap <= 20;
}

function nearRow(row: number, sel: { r1: number; r2: number }): boolean {
  return Math.abs(row - sel.r1) <= 200 || Math.abs(row - sel.r2) <= 200;
}

function nearCol(c: number, sel: { c1: number; c2: number }): boolean {
  return Math.abs(c - sel.c1) <= 20 || Math.abs(c - sel.c2) <= 20;
}

function validatePlan(raw: any, target: Target, read: RangeRead): { plan?: EditPlan; error?: string } {
  if (!raw || typeof raw !== 'object') return { error: '模型没有返回修改方案' };
  const opsRaw = Array.isArray(raw.ops) ? raw.ops : [];
  if (!opsRaw.length) return { error: String(raw.summary || '没有需要修改的内容') };
  const sel = parseA1(target.address);
  if (!sel) return { error: '圈选区域地址无法解析' };
  const ops: EditOp[] = [];
  for (const o of opsRaw) {
    if (!o || typeof o !== 'object') continue;
    const type = String(o.type || '');
    if (type === 'set') {
      const range = String(o.range || '');
      const p = parseA1(range);
      if (!p) return { error: '修改范围不合法：' + range };
      const values = Array.isArray(o.values) ? o.values : null;
      const wantRows = p.r2 - p.r1 + 1;
      const wantCols = p.c2 - p.c1 + 1;
      if (
        !values ||
        values.length !== wantRows ||
        values.some((row: unknown) => !Array.isArray(row) || row.length !== wantCols)
      ) {
        return { error: '写值行列数与范围不匹配：' + range };
      }
      if (wantRows * wantCols > MAX_CELLS) return { error: '修改区域过大' };
      if (!nearSelection(p, sel)) return { error: '修改范围离圈选区域太远：' + range };
      ops.push({ type, range: a1(p.r1, p.c1, p.r2, p.c2), values });
    } else if (type === 'formula') {
      const range = String(o.range || '');
      const p = parseA1(range);
      const formula = String(o.formula || '');
      if (!p || !formula.startsWith('=')) return { error: '公式不合法：' + range };
      if (FORMULA_DENY.test(formula)) return { error: '公式包含不允许的函数' };
      if (!nearSelection(p, sel)) return { error: '公式范围离圈选区域太远：' + range };
      ops.push({ type, range: a1(p.r1, p.c1, p.r2, p.c2), formula });
    } else if (type === 'style') {
      const range = String(o.range || '');
      const p = parseA1(range);
      const style = o.style && typeof o.style === 'object' ? (o.style as Record<string, unknown>) : null;
      if (!p || !style) return { error: '格式修改不合法：' + range };
      for (const k of Object.keys(style)) {
        if (!STYLE_KEYS.has(k)) return { error: '不支持的格式键：' + k };
      }
      if (!nearSelection(p, sel)) return { error: '格式范围离圈选区域太远：' + range };
      ops.push({ type, range: a1(p.r1, p.c1, p.r2, p.c2), style });
    } else if (type === 'insert_rows' || type === 'delete_rows') {
      const row = Number(o.row || 0);
      const count = Math.max(1, Math.min(100, Number(o.count || 1)));
      if (row < 1 || row > 1048576) return { error: '行号不合法' };
      if (!nearRow(row, sel)) return { error: '行号离圈选区域太远' };
      ops.push({ type, row, count });
    } else if (type === 'insert_cols' || type === 'delete_cols') {
      const col = String(o.col || '').toUpperCase();
      const count = Math.max(1, Math.min(50, Number(o.count || 1)));
      if (!/^[A-Z]{1,3}$/.test(col)) return { error: '列号不合法' };
      const c = colNum(col);
      if (!nearCol(c, sel)) return { error: '列号离圈选区域太远' };
      ops.push({ type, col, count });
    } else {
      return { error: '不支持的修改类型：' + type };
    }
  }
  if (!ops.length) return { error: String(raw.summary || '没有需要修改的内容') };
  return { plan: { ops, summary: String(raw.summary || '') } };
}

function previewText(
  target: Target,
  read: RangeRead,
  plan: EditPlan
): { title: string; original: string; optimized: string } {
  const title = `表格修改预览 · ${target.sheet}!${target.address}`;
  const oldLines: string[] = [];
  const maxRows = Math.min(read.values.length, 12);
  const maxCols = Math.min(read.values[0]?.length || 0, 8);
  for (let r = 0; r < maxRows; r++) {
    const row = read.values[r] || [];
    oldLines.push(row.slice(0, maxCols).map((v) => String(v ?? '')).join(' | '));
  }
  if (read.values.length > maxRows || (read.values[0]?.length || 0) > maxCols) oldLines.push('…');
  if (read.errors.length) oldLines.push('现有错误：' + read.errors.slice(0, 3).join('; '));

  const newLines: string[] = [];
  for (const op of plan.ops) {
    if (op.type === 'set') {
      const p = parseA1(op.range || '');
      if (!p) continue;
      const flat: string[] = [];
      (op.values || []).forEach((row, i) => {
        (row as unknown[]).forEach((v, j) => {
          const old = read.values[p.r1 - 1 + i]?.[p.c1 - 1 + j];
          const nv = String(v ?? '');
          if (String(old ?? '') !== nv) {
            flat.push(colLetter(p.c1 + j) + (p.r1 + i) + ': ' + String(old ?? '(空)') + ' → ' + nv);
          }
        });
      });
      newLines.push(op.range + ': ' + (flat.length ? flat.slice(0, 12).join('; ') : '值无变化'));
      if (flat.length > 12) newLines.push('…共 ' + flat.length + ' 处');
    } else if (op.type === 'formula') {
      newLines.push(op.range + ' ← ' + op.formula);
    } else if (op.type === 'style') {
      newLines.push(op.range + ' ← 格式 ' + JSON.stringify(op.style));
    } else if (op.type === 'insert_rows') {
      newLines.push('第 ' + op.row + ' 行起插入 ' + op.count + ' 行');
    } else if (op.type === 'delete_rows') {
      newLines.push('删除第 ' + op.row + ' 行起的 ' + op.count + ' 行');
    } else if (op.type === 'insert_cols') {
      newLines.push(op.col + ' 列起插入 ' + op.count + ' 列');
    } else if (op.type === 'delete_cols') {
      newLines.push('删除 ' + op.col + ' 列起的 ' + op.count + ' 列');
    }
  }
  if (plan.summary) newLines.unshift(plan.summary);
  newLines.push('（确认后写入当前打开的表；不会自动保存）');
  return { title, original: oldLines.join('\n'), optimized: newLines.join('\n') };
}

function saveBackup(b: Backup): void {
  fs.mkdirSync(path.dirname(BACKUP_FILE), { recursive: true });
  fs.writeFileSync(BACKUP_FILE, JSON.stringify(b), 'utf-8');
}

async function applyPlan(
  target: Target,
  read: RangeRead,
  plan: EditPlan,
  signal?: AbortSignal
): Promise<{ ok: boolean; message: string }> {
  // 1) 备份：写前读取所有受影响区域；删除行列前再存一份工作簿副本。
  const ranges: BackupRange[] = [];
  const seen = new Set<string>();
  for (const op of plan.ops) {
    if (!op.range || seen.has(op.range)) continue;
    seen.add(op.range);
    try {
      const rr = await readRange({ ...target, address: op.range }, signal);
      ranges.push({ address: op.range, values: rr.values, formulas: rr.formulas });
    } catch { /* 读不到就不备份该范围 */ }
  }
  let copy: string | undefined;
  if (plan.ops.some((o) => o.type === 'delete_rows' || o.type === 'delete_cols')) {
    copy = path.join(workspaceDir(), `表格编辑备份-${Date.now()}.xlsx`);
    const saved = await runLive(['save', '--workbook', target.workbook, '--path', copy], signal, 60000);
    if (!saved.ok) {
      return { ok: false, message: '删除行列前保存副本失败：' + (saved.error || saved.stage || '') };
    }
  }
  saveBackup({ workbook: target.workbook, sheet: target.sheet, ranges, copy, at: Date.now() });

  // 2) 执行
  const affected: string[] = [];
  for (const op of plan.ops) {
    if (op.type === 'set') {
      const file = path.join(os.tmpdir(), 'cursormind-table-values-' + Date.now() + '.json');
      fs.writeFileSync(file, JSON.stringify(op.values), 'utf-8');
      const r = await runLive(
        ['write_range', '--workbook', target.workbook, '--sheet', target.sheet, '--range', op.range!, '--data-file', file],
        signal
      );
      try { fs.unlinkSync(file); } catch { /* ignore */ }
      if (!r.ok) return { ok: false, message: '写值失败：' + (r.error || r.stage || '') };
      affected.push(op.range!);
    } else if (op.type === 'formula') {
      const r = await runLive(
        ['set_formula', '--workbook', target.workbook, '--sheet', target.sheet, '--range', op.range!, '--formula', op.formula!],
        signal
      );
      if (!r.ok) return { ok: false, message: '写公式失败：' + (r.error || r.stage || '') };
      affected.push(op.range!);
    } else if (op.type === 'style') {
      const file = path.join(os.tmpdir(), 'cursormind-table-style-' + Date.now() + '.json');
      fs.writeFileSync(file, JSON.stringify(op.style), 'utf-8');
      const r = await runLive(
        ['style_range', '--workbook', target.workbook, '--sheet', target.sheet, '--range', op.range!, '--style-file', file],
        signal
      );
      try { fs.unlinkSync(file); } catch { /* ignore */ }
      if (!r.ok) return { ok: false, message: '设置格式失败：' + (r.error || r.stage || '') };
      affected.push(op.range!);
    } else {
      const req: Record<string, unknown> = { action: op.type, workbook: target.workbook, sheet: target.sheet };
      if (op.row) req.row = op.row;
      if (op.col) req.col = op.col;
      if (op.count) req.count = op.count;
      const r = await runCom(req, signal);
      if (!r.ok) return { ok: false, message: '行列操作失败：' + (r.error || r.stage || '') };
      affected.push(op.type + ' ' + (op.row || op.col || ''));
    }
  }
  if (plan.ops.some((o) => o.type === 'formula')) {
    await runLive(['recalc', '--workbook', target.workbook], signal).catch(() => null);
  }

  // 3) 回读校验
  const errors: string[] = [];
  for (const addr of Array.from(new Set(affected))) {
    if (!parseA1(addr)) continue;
    try {
      const rr = await readRange({ ...target, address: addr }, signal);
      if (rr.errors.length) errors.push(addr + ': ' + rr.errors.slice(0, 3).join('; '));
    } catch { /* ignore */ }
  }
  const hasStyle = plan.ops.some((o) => o.type === 'style');
  const msg =
    `已修改 ${target.sheet}!${target.address}（${read.rows * read.cols} 个单元格）` +
    (errors.length ? `；注意错误单元格：${errors.slice(0, 2).join('；')}` : '') +
    '。文件未保存，Ctrl+S 保存' +
    (hasStyle ? '；格式修改如需还原可用 Ctrl+Z' : '') +
    (copy ? `；删除行列前副本：${copy}` : '');
  return { ok: true, message: msg };
}

export function hasUndo(): boolean {
  try {
    if (!fs.existsSync(BACKUP_FILE)) return false;
    const b = JSON.parse(fs.readFileSync(BACKUP_FILE, 'utf-8')) as Backup;
    // 只接管最近 10 分钟内的表格修改；之后的普通「撤销」仍走 Ctrl+Z。
    return Date.now() - Number(b.at || 0) < 10 * 60 * 1000;
  } catch {
    return false;
  }
}

export async function undoLast(): Promise<void> {
  try {
    const b = JSON.parse(fs.readFileSync(BACKUP_FILE, 'utf-8')) as Backup;
    for (const r of b.ranges) {
      const p = parseA1(r.address);
      if (!p) continue;
      const vf = path.join(os.tmpdir(), 'cursormind-table-undo-' + Date.now() + '.json');
      fs.writeFileSync(vf, JSON.stringify(r.values), 'utf-8');
      await runLive(
        ['write_range', '--workbook', b.workbook, '--sheet', b.sheet, '--range', r.address, '--data-file', vf]
      ).catch(() => null);
      try { fs.unlinkSync(vf); } catch { /* ignore */ }

      const cells: Record<string, string> = {};
      (r.formulas || []).forEach((row, i) => {
        (row || []).forEach((f, j) => {
          const s = String(f || '');
          if (s.startsWith('=')) cells[colLetter(p.c1 + j) + (p.r1 + i)] = s;
        });
      });
      if (Object.keys(cells).length) {
        const cf = path.join(os.tmpdir(), 'cursormind-table-undo-f-' + Date.now() + '.json');
        fs.writeFileSync(cf, JSON.stringify(cells), 'utf-8');
        await runLive(
          ['set_formula', '--workbook', b.workbook, '--sheet', b.sheet, '--cells-file', cf]
        ).catch(() => null);
        try { fs.unlinkSync(cf); } catch { /* ignore */ }
      }
    }
    fs.unlinkSync(BACKUP_FILE);
    bubble(b.copy ? `已恢复数值/公式；删除行列请用副本：${b.copy}` : '已恢复这次表格修改');
    speak('已恢复表格修改');
  } catch (e) {
    bubble('撤销表格修改失败：' + String(e).slice(0, 80));
  }
}

/** 能力执行入口：圈选区域 + 指令 → 预览 → 写回。返回 true 表示本轮已被接管。 */
export async function run(instruction: string, _turn: TurnSpec, signal: AbortSignal): Promise<boolean> {
  if (!instruction.trim()) return false;
  sendCommand({ type: 'thinking', text: '改表格' });
  try {
    const got = await getTarget(signal);
    if (!got.target) {
      bubble(got.error || '没找到可写的 Excel/WPS 表格');
      speak(got.error || '没找到可写的表格');
      return false;
    }
    const target = got.target;
    const read = await readRange(target, signal);
    const raw = await callModel(buildPlanPrompt(target, read, instruction), signal);
    const checked = validatePlan(parseJson(raw || ''), target, read);
    if (!checked.plan) {
      bubble(checked.error || '没生成修改方案');
      speak(checked.error || '没生成修改方案');
      return false;
    }
    const plan = checked.plan;
    const preview = previewText(target, read, plan);
    const doApply = async (): Promise<void> => {
      const res = await applyPlan(target, read, plan);
      bubble(res.message);
      speak(res.ok ? '表格已修改' : res.message);
    };
    if (isAutoReplace()) {
      await doApply();
    } else {
      showTextCard(preview.title, preview.original, preview.optimized, () => { void doApply(); });
      bubble('修改预览已弹出，点「替换」确认');
    }
    return true;
  } catch (e) {
    const msg = String(e).slice(0, 140);
    log('run error: ' + msg);
    bubble('表格编辑失败：' + msg);
    return false;
  } finally {
    sendCommand({ type: 'clear' });
  }
}