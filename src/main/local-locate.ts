/**
 * 本地轻量层的目标解析与桌面图标匹配：
 * - 只处理明确「某控件在哪」的问题，排除「微信的设置在哪」这类多步/教学问法；
 * - 桌面图标名称归一化 + 精确/前缀/包含打分；
 * - 物理屏幕矩形（LVM）→ overlay 的 DIP 矩形（Electron screen.screenToDipPoint）。
 * 不做任何模型推理。
 */
import { screen } from 'electron';
import type { Rect } from '../shared/types';
import type { DesktopIcon, ForegroundInfo } from './helper-client';

export interface LocateIntent {
  target: string;
  raw: string;
}

const LOCATE_HINT = /(在哪|在哪里|在哪儿|哪里|位置|找一下|找到|指一下|圈一下|哪个是|哪一个是|哪个图标|哪个按钮|在桌面|桌面上的)/;
// 多步/教学/流程类：不进单目标快路径，否则「微信的设置在哪」会错误指向桌面微信
const MULTI_STEP = /(的设置|的菜单|的界面|打开|进入|然后|之后|下一步|步骤|教我|怎么用|如何使用|流程|依次)/;

export function parseLocateIntent(question: string): LocateIntent | null {
  const raw = (question || '').trim();
  if (!raw || !LOCATE_HINT.test(raw) || MULTI_STEP.test(raw)) return null;
  let t = raw
    .replace(/[，。！？?!.,、；;：:\s]+/g, ' ')
    .trim()
    .replace(/^(请|帮我|麻烦|我想|我要|灵标|你能|你可以|给我|帮忙)+/g, '')
    .replace(/(屏幕上的|桌面上的|桌面|屏幕上|图标|按钮|工具|菜单项|菜单|选项|位置|在哪里|在哪儿|在哪|哪里|找一下|找到|指一下|圈一下|哪一个是|哪个是|哪个图标|哪个按钮)/g, '')
    .replace(/的$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t || t.length > 20) return null;
  if (/(和|跟|以及|还有)/.test(t)) return null;
  return { target: t, raw };
}

function normalizeName(s: string): string {
  return (s || '')
    .replace(/\.(lnk|url|exe)$/i, '')
    .replace(/\s*-\s*快捷方式.*$/i, '')
    .replace(/快捷方式/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface DesktopMatch {
  icon: DesktopIcon;
  label: string;
  score: number;
}

/** 桌面图标匹配：完全相等 > 前缀 > 双向包含；目标须≥1字，包含匹配要求名称≥2字 */
export function matchDesktopIcon(target: string, icons: DesktopIcon[]): DesktopMatch | null {
  const t = normalizeName(target).toLowerCase();
  if (!t) return null;
  let best: DesktopMatch | null = null;
  for (const icon of icons) {
    const label = normalizeName(icon.name);
    const n = label.toLowerCase();
    if (!n) continue;
    let score = 0;
    if (n === t) score = 1000;
    else if (n.startsWith(t)) score = 800 + Math.min(99, t.length);
    else if (t.length >= 2 && n.includes(t)) score = 600 + Math.min(99, t.length);
    else if (n.length >= 2 && t.includes(n)) score = 550 + Math.min(99, n.length);
    if (score > (best ? best.score : 0)) best = { icon, label, score };
  }
  return best && best.score >= 550 ? best : null;
}

/** LVM/UIA 的物理屏幕像素矩形 → overlay DIP；只接受主屏（overlay 只覆盖主屏） */
export function physicalRectToDip(icon: DesktopIcon): Rect | null {
  try {
    const a = screen.screenToDipPoint({ x: icon.x, y: icon.y });
    const b = screen.screenToDipPoint({ x: icon.x + icon.w, y: icon.y + icon.h });
    const primary = screen.getPrimaryDisplay().bounds;
    const cx = (a.x + b.x) / 2;
    const cy = (a.y + b.y) / 2;
    if (cx < primary.x || cy < primary.y || cx > primary.x + primary.width || cy > primary.y + primary.height) {
      return null; // 副屏命中暂不支持（overlay 只在主屏）
    }
    const x = Math.max(primary.x, Math.round(a.x));
    const y = Math.max(primary.y, Math.round(a.y));
    const width = Math.max(8, Math.round(b.x - a.x));
    const height = Math.max(8, Math.round(b.y - a.y));
    return { x, y, width, height };
  } catch {
    return null;
  }
}

/** 前台窗口物理矩形 → 屏幕 DIP；窗口不在主屏/最小化/离屏返回 null */
export function foregroundRectToDip(fg: ForegroundInfo): Rect | null {
  if (!fg || fg.minimized || fg.cloaked) return null;
  const r = fg.rect;
  if (!r || r.right <= r.left || r.bottom <= r.top) return null;
  try {
    const a = screen.screenToDipPoint({ x: r.left, y: r.top });
    const b = screen.screenToDipPoint({ x: r.right, y: r.bottom });
    const primary = screen.getPrimaryDisplay().bounds;
    const x = Math.max(primary.x, Math.round(a.x));
    const y = Math.max(primary.y, Math.round(a.y));
    const right = Math.min(primary.x + primary.width, Math.round(b.x));
    const bottom = Math.min(primary.y + primary.height, Math.round(b.y));
    if (right - x < 80 || bottom - y < 60) return null;
    return { x, y, width: right - x, height: bottom - y };
  } catch {
    return null;
  }
}

export function formatDesktopAnswer(label: string, target: string): string {
  const name = label || target;
  return `「${name}」在桌面这里，双击即可打开。完成后按 Ctrl+Alt+N 继续。`;
}

/** 纯文本话术（本地命中、不需要写屏时使用） */
export function shortLocateBubble(label: string, target: string): string {
  const name = label || target;
  return name.length > 30 ? name.slice(0, 30) : name;
}
