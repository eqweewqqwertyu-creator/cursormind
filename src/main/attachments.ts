/**
 * 图片附件（圈选 / 本地文件）：主进程是唯一状态源。
 *
 * 流程：strokeFinish → addPending(rect) 同步占位 → 串行裁图（预热帧优先，
 * 未命中则实时截图 + 临时隐藏 overlay/面板）→ complete(ready) → 广播快照。
 * 面板/语音浮条只拿 64px 缩略图；全尺寸 dataURL 只留在主进程，提交时多图问模型。
 */
import { BrowserWindow, dialog, nativeImage } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { sendCommand } from './overlay';
import { collapsePanel, getPanel } from './panel';
import { speak } from './tts';
import { setTrayBusy } from './tray';
import { captureRegion, type CroppedShot } from './lasso';
import { clearFrame, cropCached, type CachedCrop } from './frameCache';
import type { AttachmentSource, AttachmentView } from '../shared/types';

const logFile = path.join(__dirname, '..', '..', '.temp', 'hotkey.log');
function log(msg: string): void {
  try { fs.appendFileSync(logFile, '[attach] ' + msg + '\n'); } catch { /* 忽略 */ }
}
function bubble(text: string): void {
  sendCommand({ type: 'bubble', text });
}

export const MAX_ATTACHMENTS = 4;
const ATTACH_TTL_MS = 10 * 60_000;
const THUMB_SIZE = 64;
const CROP_PAD_ATTACH = 32;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_SIDE = 1600;
const DEFAULT_QUESTION = '请看看这些图片，告诉我它们是什么，我接下来可以怎么操作。';

interface AttachmentRecord extends AttachmentView {
  dataUrl: string; // 全尺寸 JPEG，只在主进程
  rect?: { x: number; y: number; width: number; height: number };
  createdAt: number;
  cancelled: boolean;
  ttlTimer: NodeJS.Timeout | null;
}

let records: AttachmentRecord[] = [];
let seq = 0;
let listener: ((views: AttachmentView[]) => void) | null = null;
let sessionSubmitted = false;
let askGen = 0;

let pendingIds = new Set<string>();
let settleWaiters: Array<() => void> = [];
let settleTimer: NodeJS.Timeout | null = null;

let captureQueue: Promise<void> = Promise.resolve();
let overlayAckWaiters: Array<() => void> = [];
let panelAckWaiters: Array<() => void> = [];

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function toDataUrl(jpeg: Buffer): string {
  return 'data:image/jpeg;base64,' + jpeg.toString('base64');
}

function makeThumb(img: Electron.NativeImage): string {
  try {
    const s = img.getSize();
    const side = Math.min(s.width, s.height);
    if (!side) return '';
    const square = img.crop({
      x: Math.floor((s.width - side) / 2),
      y: Math.floor((s.height - side) / 2),
      width: side,
      height: side,
    });
    const t = square.resize({ width: THUMB_SIZE, height: THUMB_SIZE });
    return toDataUrl(t.toJPEG(80));
  } catch {
    return '';
  }
}

function makeThumbFromDataUrl(dataUrl: string): string {
  try {
    const img = nativeImage.createFromDataURL(dataUrl);
    return img.isEmpty() ? '' : makeThumb(img);
  } catch {
    return '';
  }
}

export function setAttachmentsListener(cb: (views: AttachmentView[]) => void): void {
  listener = cb;
}

function notify(): void {
  if (!listener) return;
  try { listener(snapshot()); } catch { /* 广播失败不影响状态 */ }
}

export function snapshot(): AttachmentView[] {
  return records.map((r) => ({
    id: r.id,
    thumbDataUrl: r.thumbDataUrl,
    width: r.width,
    height: r.height,
    source: r.source,
    status: r.status,
  }));
}

export function getSnapshotJson(): string {
  return JSON.stringify(snapshot());
}

export function hasAny(): boolean {
  return records.length > 0;
}

export function hasReady(): boolean {
  return records.some((r) => r.status === 'ready' && !r.cancelled);
}

/** 最近一次就绪的圈选附件（主进程内部用：表格编辑需要它的屏幕矩形）。 */
export function getLastReadyLasso(): {
  rect: { x: number; y: number; width: number; height: number };
  dataUrl: string;
  width: number;
  height: number;
} | null {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r.status === 'ready' && !r.cancelled && r.source === 'lasso' && r.rect) {
      return { rect: { ...r.rect }, dataUrl: r.dataUrl, width: r.width, height: r.height };
    }
  }
  return null;
}

/** 所有就绪圈选图（主进程内部用：传给 dsh 作为任务文件上下文）。 */
export function getReadyLassos(): Array<{
  id: string;
  dataUrl: string;
  width: number;
  height: number;
  rect?: { x: number; y: number; width: number; height: number };
}> {
  return records
    .filter((r) => r.status === 'ready' && !r.cancelled && r.source === 'lasso')
    .map((r) => ({
      id: r.id,
      dataUrl: r.dataUrl,
      width: r.width,
      height: r.height,
      rect: r.rect ? { ...r.rect } : undefined,
    }));
}

export function readyCount(): number {
  return records.filter((r) => r.status === 'ready' && !r.cancelled).length;
}

export function count(): number {
  return records.length;
}

export function readyItems(): AttachmentRecord[] {
  return records.filter((r) => r.status === 'ready' && !r.cancelled);
}

export function isSessionSubmitted(): boolean {
  return sessionSubmitted;
}

export function noteSubmit(): void {
  sessionSubmitted = true;
}

export function endAsk(): void {
  sessionSubmitted = false;
}

export function cancelAsk(): void {
  askGen++;
}

function clearTtl(rec: AttachmentRecord): void {
  if (rec.ttlTimer) {
    clearTimeout(rec.ttlTimer);
    rec.ttlTimer = null;
  }
}

function armTtl(rec: AttachmentRecord): void {
  clearTtl(rec);
  rec.ttlTimer = setTimeout(() => {
    const i = records.findIndex((r) => r.id === rec.id);
    if (i >= 0) {
      records[i].cancelled = true;
      records.splice(i, 1);
      pendingIds.delete(rec.id);
      log('TTL 移除 ' + rec.id);
      notify();
      resolveSettleIfIdle();
    }
  }, ATTACH_TTL_MS);
}

/** 同步占位：立刻返回 id 并广播 pending，裁图稍后替换 */
export function addPending(rect: { x: number; y: number; width: number; height: number }): string | null {
  if (records.length >= MAX_ATTACHMENTS) return null;
  const id = 'a' + (++seq);
  const rec: AttachmentRecord = {
    id,
    thumbDataUrl: '',
    width: 0,
    height: 0,
    source: 'lasso',
    status: 'pending',
    dataUrl: '',
    rect,
    createdAt: Date.now(),
    cancelled: false,
    ttlTimer: null,
  };
  records.push(rec);
  armTtl(rec);
  log('pending ' + id + ' 区域=' + Math.round(rect.width) + 'x' + Math.round(rect.height) + '@' + Math.round(rect.x) + ',' + Math.round(rect.y));
  notify();
  return id;
}

export function complete(
  id: string,
  shot: CachedCrop | CroppedShot
): boolean {
  const rec = records.find((r) => r.id === id && !r.cancelled);
  if (!rec) return false;
  rec.dataUrl = shot.dataUrl;
  rec.width = shot.width;
  rec.height = shot.height;
  rec.thumbDataUrl = shot.image ? makeThumb(shot.image) : makeThumbFromDataUrl(shot.dataUrl);
  rec.status = 'ready';
  log('ready ' + id + ' ' + shot.width + 'x' + shot.height);
  notify();
  return true;
}

export function fail(id: string, reason = 'crop failed'): void {
  const i = records.findIndex((r) => r.id === id);
  if (i >= 0) {
    records[i].cancelled = true;
    clearTtl(records[i]);
    records.splice(i, 1);
    pendingIds.delete(id);
    log('失败移除 ' + id + ' (' + reason + ')');
    notify();
    resolveSettleIfIdle();
  }
}

export function remove(id: string): void {
  const i = records.findIndex((r) => r.id === id);
  if (i < 0) return;
  const rec = records[i];
  rec.cancelled = true;
  clearTtl(rec);
  records.splice(i, 1);
  pendingIds.delete(id);
  log('删除 ' + id);
  notify();
  resolveSettleIfIdle();
}

export function clear(reason: string): void {
  const had = records.length;
  for (const r of records) {
    r.cancelled = true;
    clearTtl(r);
  }
  records = [];
  pendingIds.clear();
  sessionSubmitted = false;
  askGen++;
  clearFrame();
  if (had) log('清空 ' + had + ' 张 (' + reason + ')');
  resolveSettleIfIdle();
  notify();
}

function resolveSettleIfIdle(): void {
  if (pendingIds.size > 0) return;
  if (settleTimer) {
    clearTimeout(settleTimer);
    settleTimer = null;
  }
  const ws = settleWaiters;
  settleWaiters = [];
  for (const w of ws) w();
}

/** 提交前等待所有 pending 裁图结束；超时则取消剩余 pending */
export function whenSettled(timeoutMs: number): Promise<void> {
  if (pendingIds.size === 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    settleWaiters.push(resolve);
    if (settleTimer) return;
    settleTimer = setTimeout(() => {
      settleTimer = null;
      // 超时：取消未完成的 pending（裁图晚到时 complete 会因记录不存在而丢弃）
      records = records.filter((r) => {
        if (r.status !== 'pending') return true;
        r.cancelled = true;
        clearTtl(r);
        log('提交超时取消 pending ' + r.id);
        return false;
      });
      pendingIds.clear();
      notify();
      resolveSettleIfIdle();
    }, timeoutMs);
  });
}

// ================= 收笔裁图 =================

function rectsIntersect(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number }
): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function waitOverlayAck(ms: number): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      overlayAckWaiters = overlayAckWaiters.filter((w) => w !== finish);
      resolve();
    };
    overlayAckWaiters.push(finish);
    setTimeout(finish, ms);
  });
}

function waitPanelAck(ms: number): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      panelAckWaiters = panelAckWaiters.filter((w) => w !== finish);
      resolve();
    };
    panelAckWaiters.push(finish);
    setTimeout(finish, ms);
  });
}

export function ackCaptureReady(): void {
  const ws = overlayAckWaiters;
  overlayAckWaiters = [];
  for (const w of ws) w();
}

export function ackPanelCaptureReady(): void {
  const ws = panelAckWaiters;
  panelAckWaiters = [];
  for (const w of ws) w();
}

/** 实时截图兜底：临时隐藏 overlay 视觉与（相交时的）输入卡 */
async function hideForCapture(rect: { x: number; y: number; width: number; height: number }): Promise<() => void> {
  sendCommand({ type: 'captureMode', on: true });
  await waitOverlayAck(180);
  await delay(35); // 等 DWM 合成新帧

  let panelHidden = false;
  const panel = getPanel();
  if (panel && !panel.isDestroyed() && panel.isVisible()) {
    const b = panel.getBounds();
    const padded = {
      x: rect.x - CROP_PAD_ATTACH,
      y: rect.y - CROP_PAD_ATTACH,
      width: rect.width + CROP_PAD_ATTACH * 2,
      height: rect.height + CROP_PAD_ATTACH * 2,
    };
    if (rectsIntersect(b, padded)) {
      panel.webContents.send('panel:capture-mode', true);
      panelHidden = true;
      await waitPanelAck(180);
    }
  }

  return (): void => {
    if (panelHidden && panel && !panel.isDestroyed()) {
      panel.webContents.send('panel:capture-mode', false);
    }
    sendCommand({ type: 'captureMode', on: false });
  };
}

/** 收笔后异步裁图：预热帧优先，未命中走实时截图兜底；串行队列 */
export function captureAttachment(
  rect: { x: number; y: number; width: number; height: number },
  id: string
): void {
  pendingIds.add(id);
  const exists = (): boolean => records.some((r) => r.id === id && !r.cancelled);
  captureQueue = captureQueue.then(async () => {
    try {
      if (!exists()) return; // 排队期间已被删除/清空：不再浪费截图
      let shot: CachedCrop | CroppedShot | null = await cropCached(rect, CROP_PAD_ATTACH);
      if (!exists()) return;
      if (!shot) {
        const restore = await hideForCapture(rect);
        try {
          if (exists()) shot = await captureRegion(rect, CROP_PAD_ATTACH);
        } finally {
          restore();
        }
        log(shot ? '实时兜底成功 ' + id : '实时兜底失败 ' + id);
      }
      if (!shot) {
        fail(id, 'capture');
        bubble('截图失败，重新圈一下');
        return;
      }
      complete(id, shot);
    } catch (e) {
      log('裁图异常 ' + id + ' ' + String(e));
      fail(id, 'exception');
    } finally {
      pendingIds.delete(id);
      resolveSettleIfIdle();
    }
  }).catch((e) => {
    log('裁图队列异常 ' + String(e));
    fail(id, 'queue');
    pendingIds.delete(id);
    resolveSettleIfIdle();
  });
}

// ================= 文件选择器 =================

export interface PickResult {
  ok: boolean;
  added?: number;
  rejected?: number;
  reason?: string;
}

function addReadyImage(img: Electron.NativeImage, source: AttachmentSource): boolean {
  if (records.length >= MAX_ATTACHMENTS) return false;
  try {
    const s = img.getSize();
    if (!s.width || !s.height) return false;
    const full = toDataUrl(img.toJPEG(85));
    const id = 'a' + (++seq);
    const rec: AttachmentRecord = {
      id,
      thumbDataUrl: makeThumb(img),
      width: s.width,
      height: s.height,
      source,
      status: 'ready',
      dataUrl: full,
      createdAt: Date.now(),
      cancelled: false,
      ttlTimer: null,
    };
    records.push(rec);
    armTtl(rec);
    log('文件附件 ready ' + id + ' ' + s.width + 'x' + s.height);
    return true;
  } catch {
    return false;
  }
}

export async function pickImages(parent: BrowserWindow | null): Promise<PickResult> {
  if (records.length >= MAX_ATTACHMENTS) {
    bubble('最多 4 张图片，先删一张');
    return { ok: false, reason: 'max' };
  }
  let result: Electron.OpenDialogReturnValue;
  try {
    const opts: Electron.OpenDialogOptions = {
      title: '添加图片',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg'] }],
    };
    result = parent ? await dialog.showOpenDialog(parent, opts) : await dialog.showOpenDialog(opts);
  } catch (e) {
    log('文件选择器失败 ' + String(e));
    return { ok: false, reason: 'dialog' };
  }
  if (result.canceled) return { ok: true, added: 0, rejected: 0 };

  let added = 0;
  let rejected = 0;
  for (const file of result.filePaths) {
    if (records.length >= MAX_ATTACHMENTS) { rejected++; continue; }
    try {
      const stat = fs.statSync(file);
      if (stat.size > MAX_FILE_BYTES) { rejected++; log('文件过大 ' + path.basename(file)); continue; }
      let img = nativeImage.createFromPath(file);
      if (img.isEmpty()) { rejected++; log('图片读取失败 ' + path.basename(file)); continue; }
      const s = img.getSize();
      const maxSide = Math.max(s.width, s.height);
      if (maxSide > MAX_IMAGE_SIDE) {
        const k = MAX_IMAGE_SIDE / maxSide;
        img = img.resize({ width: Math.round(s.width * k), height: Math.round(s.height * k) });
      }
      if (addReadyImage(img, 'file')) added++; else rejected++;
    } catch (e) {
      rejected++;
      log('文件处理失败 ' + String(e));
    }
  }
  notify();
  log('文件选择完成 added=' + added + ' rejected=' + rejected);
  if (added > 0 && rejected > 0) bubble('已添加 ' + added + ' 张，' + rejected + ' 张未添加');
  else if (added === 0 && rejected > 0) bubble('图片读取失败');
  return { ok: true, added, rejected };
}

// ================= 多图问答 =================

const ATTACH_SYSTEM_PROMPT =
  '你是灵标——桌面软件教学助手。用户发来 1~4 张图片，可能是他在屏幕上圈住的局部截图，也可能是本地图片。' +
  '先理解每张图里的界面/内容，再结合用户问题回答；若图片不足以回答，如实说明，不臆测不虚构。' +
  '教学为先：告诉用户「是什么、在哪、下一步怎么操作」，必要时给 2-4 步最短路径。' +
  '回答简洁口语，不铺垫不重复问题，150 字内，不用 emoji。';

interface ChatResponse {
  choices?: Array<{ message?: { content?: string } }>;
}

async function requestAnswer(
  baseUrl: string,
  apiKey: string,
  model: string,
  system: string,
  imageUrls: string[],
  text: string
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);
  const content: Array<Record<string, unknown>> = imageUrls.map((url) => ({
    type: 'image_url',
    image_url: { url },
  }));
  content.push({ type: 'text', text });
  try {
    return await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content },
        ],
        temperature: 0.2,
      }),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/** 问题 + 所有 ready 图片一起问多模态模型；成功清空本次附件，失败保留 */
export async function ask(question: string, source: 'typing' | 'voice'): Promise<boolean> {
  const items = readyItems();
  if (!items.length) return false;
  const ids = items.map((r) => r.id);
  const gen = ++askGen;
  const q = (question || '').trim() || DEFAULT_QUESTION;

  setTrayBusy(true, '看图片');
  sendCommand({ type: 'thinking', text: '看图片' });
  if (source === 'typing') collapsePanel(); // 提交后先让出桌面；回答用右下角字幕气泡直接呈现，不弹面板
  try {
    const apiKey = process.env.DEEPSEEK_API_KEY || '';
    const baseUrl = process.env.DEEPSEEK_API_BASE || 'https://api.deepseek.com';
    const model = process.env.DEEPSEEK_MODEL || 'deepseek-flash';
    if (!apiKey) {
      bubble('未配置 DeepSeek API Key');
      return false;
    }

    const note =
      `\n\n[附件说明：共 ${items.length} 张，按发送顺序编号；圈选图来自屏幕局部截图，其他为用户选择的本地图片。]`;
    const t0 = Date.now();
    let resp = await requestAnswer(
      baseUrl,
      apiKey,
      model,
      ATTACH_SYSTEM_PROMPT,
      items.map((r) => r.dataUrl),
      q + note
    );

    // 多图被接口拒绝时降级为第一张，只重试一次
    if (!resp.ok && items.length > 1 && [400, 413, 422].includes(resp.status)) {
      log('多图被拒 HTTP ' + resp.status + '，降级单图重试');
      resp = await requestAnswer(
        baseUrl,
        apiKey,
        model,
        ATTACH_SYSTEM_PROMPT,
        [items[0].dataUrl],
        q + '\n\n[其余 ' + (items.length - 1) + ' 张图片因接口限制未发送]'
      );
    }

    if (!resp.ok) {
      if (gen === askGen) bubble('模型调用失败（' + resp.status + '）');
      return false;
    }
    const data = (await resp.json()) as ChatResponse;
    const answer = String(data.choices?.[0]?.message?.content || '').trim();
    if (gen !== askGen) return false; // Esc/清空后迟到的回复不展示
    log('问答[' + source + '] ' + (Date.now() - t0) + 'ms model=' + model + ' 图=' + items.length + ' 回复=' + answer.replace(/\s+/g, ' ').slice(0, 60));
    if (!answer) {
      bubble('没看明白，再问一次或换个说法');
      return false;
    }

    // 图片问答不弹面板（避免与右下角字幕同屏）：气泡承载更多字，防长回答只剩摘要
    speak(answer);
    sendCommand({ type: 'bubble', text: answer.replace(/\s+/g, ' ').slice(0, 160) });

    // 只删除本次快照里的附件；期间新增的不受影响
    let changed = false;
    for (const id of ids) {
      const i = records.findIndex((r) => r.id === id);
      if (i >= 0) {
        records[i].cancelled = true;
        clearTtl(records[i]);
        records.splice(i, 1);
        pendingIds.delete(id);
        changed = true;
      }
    }
    if (changed) {
      notify();
      resolveSettleIfIdle();
    }
    clearFrame();
    return true;
  } catch (e) {
    log('问答异常 ' + String(e));
    if (gen === askGen) bubble('模型连接失败');
    return false;
  } finally {
    // 不要在这里 sendCommand clear：成功气泡是在 try 内刚发出的，clear 会立即把它抹掉。
    // thinking 由成功/失败气泡的 setBubble 停止；Esc 路径由 brain.cancel 的 flyOut 停止。
    setTrayBusy(false);
  }
}
