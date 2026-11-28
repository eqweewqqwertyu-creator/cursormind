/**
 * 纯文本意图解析（无 electron / 无业务依赖）。
 *
 * 这里集中放原来散在 textops.ts 的正则与解析函数，供：
 *  - textops.ts 继续复用（re-export，行为不变）；
 *  - fastRoute / router-eval 在不启动 Electron 的情况下直接调用。
 *
 * 约束：本文件不得 import electron / koffi / 其他主进程模块。
 */
import type { BasicOp, PasteClass, TurnSpec } from './routerTypes';

export type { BasicOp, PasteClass };

/** 去掉句末标点，和旧 textops 行为保持一致 */
export function trimTail(text: string): string {
  return (text || '').trim().replace(/[。！!？?，,~]+$/g, '');
}

// ================= 粘贴类 =================

/** 语音「搜索X并粘贴到这」意图：返回搜索词，null = 不命中。 */
export function extractSearchPaste(text: string): string | null {
  const t = trimTail(text);
  if (!t || !/(粘贴|贴|发|填)/.test(t)) return null;
  const HEAD = '(?:把|帮我|给我|请|搜索|搜一下|搜|查一下|查找|查|查询)*';
  const TAIL = '(?:这|这里|这儿|此|此处|这边|当前光标|光标处|光标|输入框|文本框|框里|框内|对话框)+$';
  let m = t.match(new RegExp('^' + HEAD + '(.{1,40}?)(?:给)?(?:粘贴|贴|发|填)(?:到|在|过来)?' + TAIL));
  let q = m ? m[1].trim() : '';
  if (!q) {
    m = t.match(/^(?:把|帮我|给我|请|搜索|搜一下|搜|查一下|查找|查|查询)(.{1,40}?)(?:并|然后|再)?(?:粘贴|贴上?|发|填)$/);
    q = m ? m[1].trim() : '';
  }
  q = q.replace(/^(一下|一个|个)/, '').trim();
  q = q.replace(/^(?:把|帮我|给我|请|搜索|搜一下|搜|查一下|查找|查|查询)+/, '').trim();
  const stop = ['一下', '这段', '这句', '这个', '这段话', '这句话', '内容', '结果', '文本', '它', '剪贴板', '粘', '帮', '把', ''];
  if (!q || stop.includes(q)) return null;
  return q;
}

/** 「把X三个字/N个字/这个词粘贴到这」→ 直接输入文字 X。 */
export function extractInputText(text: string): string | null {
  const t = trimTail(text);
  if (!t || !/(粘贴|贴|发|填|输入|打)/.test(t)) return null;
  const HEAD = '(?:把|帮我|给我|请|输入|打|搜索)*';
  const TAIL = '(?:这|这里|这儿|此|此处|这边|当前光标|光标处|光标|输入框|文本框|框里|框内|对话框)+$';
  let m = t.match(new RegExp('^' + HEAD + '(.{1,60}?)(?:给)?(?:粘贴|贴|发|填|输入|打)(?:到|在|过来|进|进去)?' + TAIL));
  if (!m) return null;
  const q = m[1].trim().replace(/^(?:把|帮我|给我|请|输入|打)+/, '').trim();
  const wm = q.match(/^(.{1,50}?)(?:这)?(?:一个字|两个字|三个字|四个字|五个字|六个字|七个字|八个字|个字|这几个字|这些字|这个词|这个字|这句话|这段文字)$/);
  if (wm) return wm[1].trim();
  return null;
}

/** 粘贴类模糊意图判定：含粘贴/输入动词且非提问。 */
export function isPasteIntent(text: string): boolean {
  const t = trimTail(text);
  if (!t || !/(粘贴|贴|发|填|输入)/.test(t)) return false;
  const ask = ['怎么', '如何', '为什么', '为啥', '什么是'];
  return !ask.some((k) => t.includes(k));
}

/** 「粘贴剪贴板」意图（旧链路使用；保留以兼容）。 */
export function isPasteClipboardIntent(text: string): boolean {
  const t = trimTail(text);
  if (!/(粘贴|贴|发|填)/.test(t)) return false;
  const ask = ['怎么', '如何', '为什么', '为啥', '什么是'];
  if (ask.some((k) => t.includes(k))) return false;
  return /(到这|到这里|这儿|一下|粘贴|贴上)/.test(t);
}

// ================= 基础编辑 / 优化 =================

/** 明确的基础编辑口令 → op；提问词或长句不命中。 */
export function matchBasicOpId(text: string): BasicOp | null {
  const t = trimTail(text);
  if (!t) return null;
  const ask = ['怎么', '如何', '为什么', '为啥', '什么是', '什么意思'];
  if (ask.some((k) => t.includes(k))) return null;
  if (/^(?:帮我|请)?(?:复制|拷贝)(?:一下|这段|这个|所选|选中的?|内容|文字)?$/.test(t)) return 'copy';
  if (/^(?:帮我|请)?(?:删除|删掉|删了|去掉|移除)(?:一下|这段|这个|所选|选中的?|内容|文字|它)?$/.test(t)) return 'delete';
  if (/^(?:帮我|请)?(?:全选|选择全部|选中全部)(?:一下)?$/.test(t)) return 'select_all';
  if (/^(?:帮我|请)?(?:撤销|撤回|后退一步|取消上一步|上一步)$/.test(t)) return 'undo';
  if (/^(?:帮我|请)?(?:重做|恢复上一步)$/.test(t)) return 'redo';
  return null;
}

/** 划选优化意图（已移除提问句）。 */
export function isPolishIntent(text: string): boolean {
  const t = (text || '').trim();
  if (!t) return false;
  const action = ['优化', '润色', '书面化', '改写', '精炼', '改一下', '改这段', '改这句'];
  if (!action.some((k) => t.includes(k))) return false;
  return !ASK_RE.test(t);
}

// ================= 快路径用的整句锚定 =================

export const POLISH_EXACT_RE =
  /^(?:(?:帮我|请)?(?:优化|润色|书面化|改写|精炼|改一下|改这段|改这句)(?:一下)?(?:这段|这句|这个|所选|选中的?|内容|文字|这段话|这句话)?|(?:帮我|请)?把(?:这段|这句|这个|所选|选中的?|内容|文字|这段话|这句话)(?:优化|润色|书面化|改写|精炼)(?:一下)?)$/;

export const PASTE_EXACT_RE =
  /^(?:帮我|请)?(?:粘贴|贴上?|贴)(?:一下)?(?:到这|到这里|这儿|此处|这边|当前光标|光标处|输入框|文本框|框里|框内|对话框)?$/;

// ================= 否决 / 提示词 =================

export const ASK_RE = /怎么|如何|为什么|为啥|什么是|什么意思/;

// ================= 表格编辑（圈选 + 指令） =================

/** 表格修改动作词：改值/替换/计算/格式/增删行列。提问句由 ASK_RE 排除。 */
export const TABLE_EDIT_RE =
  /(改一下|改这|改那|改成|改为|修改|调整|替换|换成|变成|设为|设置为|乘以|除以|加上|减去|加\d|减\d|计算|四舍五入|保留\d+位|大写|小写|标红|加粗|居中|填充|填0|补全|合计|求和|插入.{0,3}(行|列)|删除.{0,3}(行|列)|删掉.{0,3}(行|列)|清空|(行|列).{0,4}(删|去掉|移除)|加一列|加一行|增加一列|增加一行|提高|降低|上调|下调)/;

/** 是否是「圈选表格后按指令修改」的语义（不含提问句）。 */
export function isTableEditIntent(text: string): boolean {
  const t = trimTail(text);
  if (!t) return false;
  if (ASK_RE.test(t)) return false;
  return TABLE_EDIT_RE.test(t);
}

/** 前台是否像 Excel/WPS 表格；标题/类名认不出时，允许文本里出现表格指代词。 */
export function isSpreadsheetForeground(turn: TurnSpec): boolean {
  const cls = turn.foreground?.className || '';
  const title = turn.foreground?.title || '';
  if (cls === 'XLMAIN' || cls === 'ETMainFrame' || cls === 'KETMainFrame') return true;
  if (/(WPS|Excel|表格|工作簿|Workbook|Spreadsheet)/i.test(title)) return true;
  return /(表格|单元格|这一列|这一行|这列|这行|表头|工作表)/.test(turn.text);
}
export const GUIDE_HINT_RE = /在哪|哪里|在哪儿|怎么用|怎么操作|如何|是什么|什么意思|教我|下一步|怎么找/;

/** 句子里出现其它能力动作 → 不交给单能力快路径，交给模型澄清/判定 */
export const CROSS_CAP_RE = /复制|拷贝|优化|润色|改写|翻译|译成|粘贴|贴上|输入|搜索|撤销|重做|全选|删除/;

/** 输入类自己的动词（输入/粘贴/贴）不算跨能力；只否决其它动作 */
export const INPUT_CROSS_RE = /复制|拷贝|优化|润色|改写|翻译|译成|搜索|撤销|重做|全选|删除/;

export const TRANSFORM_RE = /翻译|译成|英文|中文|日文|润色|改写|总结|概括|精简|扩写/;

/** 明确交付物标记：写/生成/整理成 … 文档/脚本/表格/报告 等 */
export const EXEC_MARK_RE =
  /(?:写|生成|创建|新建|做一个|做一份|做个|整理成|整理到|导出|保存为|保存成|转成|做成|输出到).{0,20}(?:文档|文件|表格|脚本|代码|报告|清单|列表|ppt|word|excel|md|html|csv|json)/i;

/** 圈选指代命中（与 lasso.ts 共用） */
export const LASSO_QUESTION_RE = /(圈|这块|这个|这里|里面|区域内|选的|划的|那是|那是啥|它是|它是什么|那个东西|该区域)/;

/**
 * 教学问句守卫：出现「怎么/如何/教我/怎样」且没有明确代做词（帮我/给我/替我/直接/帮忙）
 * → 视为教学，模型若选了执行类能力（复制/粘贴/润色/输入/搜索/后台任务）要被纠正为 screen_guide。
 */
export function isTeachingQuestion(text: string): boolean {
  const t = (text || '').trim();
  if (!/(怎么|如何|教我|怎样)/.test(t)) return false;
  if (/(帮我|给我|替我|直接|帮忙)/.test(t)) return false;
  return true;
}

/** 明确的「代做 + 交付物」请求：帮我/给我/替我 + 写/生成/整理…文档/脚本 */
export function isDelegatedTask(text: string): boolean {
  const t = (text || '').trim();
  if (!/(帮我|给我|替我|帮忙)/.test(t)) return false;
  if (/(怎么|如何|教我|怎样)/.test(t)) return false;
  return EXEC_MARK_RE.test(t);
}

/** 规范化后判断模型给的输入文字是否确实来自用户原句（防编造） */
export function isInputTextGrounded(sourceText: string, candidate: string): boolean {
  const norm = (s: string): string => (s || '').replace(/[\s"'“”‘’「」『』]/g, '');
  const src = norm(sourceText);
  const cand = norm(candidate);
  if (!cand) return false;
  return src.includes(cand);
}