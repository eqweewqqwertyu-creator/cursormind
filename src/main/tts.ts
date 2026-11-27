/**
 * 语音输出：调阿里百炼 Qwen-TTS 合成语音，推送到面板渲染层播放。
 * 无 Key 或失败时静默降级（纯文字回复），符合"无 Key 走兜底"的项目原则。
 *
 * 2026-11 提速改造：
 *  - 分句流水线：首句单独成段、先合成先播；其余句并行合成、按序推送，不再等整段 120 字。
 *  - 常用短句缓存（userData/tts-cache）+ 启动预热，短确认命中缓存 <100ms。
 *  - 每段请求 8s 超时 + AbortController；stopSpeech() 可在新一轮/下一步/Esc 时立即打断旧语音。
 *  - 优先使用接口返回的 base64 data（面板零二次下载）；只有 url 时先播，再后台下载补缓存。
 */
import { app } from 'electron';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { getPanel } from './panel';

const TTS_URL = 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation';
const TTS_MODEL = 'qwen3-tts-flash';
const TTS_VOICE = 'Cherry';

const MAX_TTS_CHARS = 120;   // 保持原有截断（按字符计费，演示场景短句为主）
const FIRST_SEG_MAX = 48;    // 首段上限：首句越短，第一声越早
const NEXT_SEG_MAX = 72;     // 后续段合并上限
const MAX_SEGMENTS = 4;
const SYNTH_TIMEOUT_MS = 8000;
const CACHE_MAX_FILES = 300;
const CACHE_MAX_BYTES = 20 * 1024 * 1024;
const MEMORY_CACHE_MAX = 80; // 内存只留热点，磁盘才是全量
const PREWARM_GAP_MS = 250;

/** 固定短确认（与 textops.ts 的 speak 文案一一对应）——启动后静默预热，之后命中缓存近零延迟 */
const PREWARM_PHRASES = [
  '已复制',
  '已删除',
  '已全选',
  '已撤销',
  '已重做',
  '已替换',
  '已输入',
  '已粘贴',
  '没检测到划选的文字',
  '没检测到划选的文字，先划选一段再试',
  '优化失败，模型不可用',
  '搜索失败，再试一次',
];

interface TtsResponse {
  output?: { audio?: { url?: string; data?: string } };
}

let voiceOn = true;
/** 语音代次：stopSpeech 后，旧代次的合成结果全部丢弃 */
let speechGen = 0;
let lastSpeakAt = 0;
let lastSpeakText = '';
let writesSinceEvict = 0;

const controllers = new Set<AbortController>();
const inflight = new Map<string, Promise<string | null>>();
const memoryCache = new Map<string, string>();

const logFile = path.join(__dirname, '..', '..', '.temp', 'hotkey.log');
function log(msg: string): void {
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, '[tts] ' + msg + '\n');
  } catch { /* 忽略 */ }
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ================= 设置 =================

export function setVoice(on: boolean): void {
  const next = !!on;
  if (voiceOn && !next) stopSpeech('voice-off');
  const wasOn = voiceOn;
  voiceOn = next;
  // 重新打开语音时补一次短句预热（已缓存的会跳过）
  if (!wasOn && next) setTimeout(() => warmUpTtsCache(), 300);
}

export function isVoiceOn(): boolean {
  return voiceOn;
}

// ================= 对外：说话 / 停止 / 播放上报 =================

/**
 * 说话（默认排队）。新一轮开始应显式 stopSpeech()；同一文本 500ms 内重复调用会被去重。
 * @param opts.interrupt 先停掉当前语音再播（少数需要立刻抢占的场景）
 */
export function speak(text: string, opts?: { interrupt?: boolean }): void {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t || !voiceOn) return;
  if (!key()) return; // 无 Key 静默降级：文字已有，不播语音
  if (opts && opts.interrupt) stopSpeech('interrupt');
  if (t === lastSpeakText && Date.now() - lastSpeakAt < 500) return; // 防同一句被重复调用播两遍

  const segs = splitSpeech(t);
  if (!segs.length) return;

  const gen = speechGen;
  lastSpeakAt = Date.now();
  lastSpeakText = t;
  log('speak chars=' + t.length + ' segs=' + segs.length + ' gen=' + gen);

  // 所有分段同时发起合成；按原顺序 await + 推送，保证面板队列顺序
  const jobs = segs.map((s, i) => synthesizeSegment(s, i));
  void (async () => {
    for (let i = 0; i < jobs.length; i++) {
      const src = await jobs[i];
      if (gen !== speechGen) return; // 已被 stopSpeech 取消
      if (!src) continue;
      pushAudio(src);
      log('push seg=' + i + ' +' + (Date.now() - lastSpeakAt) + 'ms');
    }
  })();
}

/** 立即停止当前播放与所有在途合成（新一轮提问 / Ctrl+Alt+N / Esc / 关闭语音） */
export function stopSpeech(reason: string): void {
  speechGen++;
  const pending = [...controllers];
  controllers.clear();
  inflight.clear();
  for (const c of pending) {
    try { c.abort(); } catch { /* 忽略 */ }
  }
  const panel = getPanel();
  if (panel && !panel.isDestroyed()) {
    try { panel.webContents.send('panel:audio-stop'); } catch { /* 忽略 */ }
  }
  log('stop reason=' + reason);
}

/** 面板真正开始播放时上报：记录从 speak() 到出声的端到端延迟 */
export function noteAudioStarted(): void {
  if (!lastSpeakAt) return;
  log('play-start +' + (Date.now() - lastSpeakAt) + 'ms text="' + lastSpeakText.slice(0, 24) + '"');
}

// ================= 分句 =================

/**
 * 把回答切成 TTS 段：首句尽量短（<=48 字，超长按逗号切），其余句合并到 <=72 字。
 * 总长保持原有 120 字截断。纯函数，便于单测。
 */
export function splitSpeech(text: string, maxChars = MAX_TTS_CHARS): string[] {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const clipped = clean.length > maxChars ? clean.slice(0, maxChars) : clean;

  // 按句末标点/换行切；无标点时整段作为一句
  const sentences = (clipped.match(/[^。！？!?；;\n]+[。！？!?；;]?/g) || [clipped])
    .map((s) => s.trim())
    .filter(Boolean);
  if (!sentences.length) return [clipped];

  const out: string[] = [];
  let rest: string[];

  const first = sentences[0];
  if (first.length > FIRST_SEG_MAX) {
    const cut = lastBreak(first, FIRST_SEG_MAX);
    const head = first.slice(0, cut).trim();
    const tail = first.slice(cut).trim();
    if (head) out.push(head);
    rest = tail ? [tail, ...sentences.slice(1)] : sentences.slice(1);
  } else {
    out.push(first);
    rest = sentences.slice(1);
  }

  let buf = '';
  for (const s of rest) {
    if (!buf) buf = s;
    else if (buf.length + s.length <= NEXT_SEG_MAX) buf += s;
    else {
      out.push(buf);
      buf = s;
    }
  }
  if (buf) out.push(buf);

  // 段数上限：多余尾部并入最后一段（总长本就有 120 字上限，不会失控）
  if (out.length > MAX_SEGMENTS) {
    const head = out.slice(0, MAX_SEGMENTS - 1);
    const tail = out.slice(MAX_SEGMENTS - 1).join('');
    head.push(tail);
    return head.filter(Boolean);
  }
  return out.filter(Boolean);
}

/** 在 max 之前找最后一个自然的断点（标点/空白），找不到就硬切 */
function lastBreak(s: string, max: number): number {
  const seg = s.slice(0, max);
  for (let i = seg.length - 1; i > 0; i--) {
    if ('，,、。！？!?；;：: '.includes(seg[i])) return i + 1;
  }
  return Math.max(1, max);
}

// ================= 合成 =================

/** 单段合成：命中缓存直接返回；在途去重；8s 超时；url 结果后台补缓存 */
function synthesizeSegment(text: string, segIndex: number): Promise<string | null> {
  const key = cacheKey(text);
  const hit = readCache(key);
  if (hit) {
    log('synth seg=' + segIndex + ' cache=hit chars=' + text.length);
    return Promise.resolve(hit);
  }
  const existing = inflight.get(key);
  if (existing) return existing;

  const p = (async (): Promise<string | null> => {
    const controller = new AbortController();
    controllers.add(controller);
    const timer = setTimeout(() => {
      try { controller.abort(); } catch { /* 忽略 */ }
    }, SYNTH_TIMEOUT_MS);
    const t0 = Date.now();
    try {
      const src = await synthesize(text, controller.signal);
      log('synth seg=' + segIndex + ' ms=' + (Date.now() - t0) + ' chars=' + text.length +
        ' result=' + (src ? (src.startsWith('data:') ? 'data' : 'url') : 'null'));
      if (!src) return null;
      if (src.startsWith('data:')) {
        writeCache(key, src);
        return src;
      }
      // 只有 url：立即交给面板播放（不增加首声延迟），同时后台下载补缓存
      void downloadToCache(src, key);
      return src;
    } finally {
      clearTimeout(timer);
      controllers.delete(controller);
      inflight.delete(key);
    }
  })();

  inflight.set(key, p);
  return p;
}

async function synthesize(text: string, signal: AbortSignal): Promise<string | null> {
  try {
    const resp = await fetch(TTS_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key()}`,
      },
      body: JSON.stringify({
        model: TTS_MODEL,
        input: { text },
        parameters: { voice: TTS_VOICE },
      }),
      signal,
    });
    if (!resp.ok) {
      log('synth HTTP ' + resp.status);
      return null;
    }
    const data = (await resp.json()) as TtsResponse;
    const raw = data.output?.audio?.data || data.output?.audio?.url || '';
    return normalizeSrc(raw);
  } catch (e) {
    log('synth error ' + String(e).slice(0, 120));
    return null;
  }
}

/** 兼容裸 base64 / data URL / http(s) URL；裸 base64 按文件头补正确 MIME */
function normalizeSrc(raw: string): string | null {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (s.startsWith('data:') || s.startsWith('http://') || s.startsWith('https://') || s.startsWith('file:')) return s;
  try {
    const buf = Buffer.from(s, 'base64');
    if (!buf.length) return null;
    const mime = buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'RIFF' ? 'audio/wav' : 'audio/mpeg';
    return 'data:' + mime + ';base64,' + buf.toString('base64');
  } catch {
    return null;
  }
}

function pushAudio(src: string): void {
  const panel = getPanel();
  if (!panel || panel.isDestroyed()) return;
  try { panel.webContents.send('panel:audio', src); } catch { /* 忽略 */ }
}

function key(): string {
  return process.env.QWEN_API_KEY || '';
}

// ================= 缓存 =================

function cacheDir(): string {
  return path.join(app.getPath('userData'), 'tts-cache');
}

function cacheKey(text: string): string {
  return crypto.createHash('sha1').update(TTS_MODEL + '|' + TTS_VOICE + '|' + text).digest('hex');
}

function readCache(keyStr: string): string | null {
  const mem = memoryCache.get(keyStr);
  if (mem) return mem;
  try {
    const p = path.join(cacheDir(), keyStr + '.b64');
    if (!fs.existsSync(p)) return null;
    const s = fs.readFileSync(p, 'utf-8').trim();
    if (!s.startsWith('data:')) return null;
    memoryCache.set(keyStr, s);
    if (memoryCache.size > MEMORY_CACHE_MAX) memoryCache.clear();
    return s;
  } catch {
    return null;
  }
}

function writeCache(keyStr: string, dataUrl: string): void {
  try {
    fs.mkdirSync(cacheDir(), { recursive: true });
    fs.writeFileSync(path.join(cacheDir(), keyStr + '.b64'), dataUrl, 'utf-8');
    memoryCache.set(keyStr, dataUrl);
    if (memoryCache.size > MEMORY_CACHE_MAX) memoryCache.clear();
    if (++writesSinceEvict >= 20) {
      writesSinceEvict = 0;
      void evictCache();
    }
  } catch { /* 缓存写失败不影响播放 */ }
}

/** 后台把 URL 音频下载成 data URL 落缓存（供下一次命中）；不参与 stopSpeech 取消 */
function downloadToCache(url: string, keyStr: string): void {
  if (readCache(keyStr)) return;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    try { controller.abort(); } catch { /* 忽略 */ }
  }, 10_000);
  void (async () => {
    try {
      const resp = await fetch(url, { signal: controller.signal });
      if (!resp.ok) return;
      const ct = resp.headers.get('content-type') || 'audio/mpeg';
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length > 0) writeCache(keyStr, 'data:' + ct + ';base64,' + buf.toString('base64'));
    } catch { /* 忽略 */ } finally {
      clearTimeout(timer);
    }
  })();
}

/** 缓存淘汰：超过 300 个文件或 20MB 时按 mtime 删最旧 */
async function evictCache(): Promise<void> {
  try {
    const dir = cacheDir();
    const names = (await fs.promises.readdir(dir)).filter((n) => n.endsWith('.b64'));
    const files: Array<{ p: string; size: number; mtime: number }> = [];
    for (const n of names) {
      const p = path.join(dir, n);
      try {
        const st = await fs.promises.stat(p);
        files.push({ p, size: st.size, mtime: st.mtimeMs });
      } catch { /* 文件刚被删 */ }
    }
    files.sort((a, b) => a.mtime - b.mtime);
    let total = files.reduce((s, f) => s + f.size, 0);
    let count = files.length;
    for (const f of files) {
      if (count <= CACHE_MAX_FILES && total <= CACHE_MAX_BYTES) break;
      try { await fs.promises.unlink(f.p); } catch { /* 忽略 */ }
      total -= f.size;
      count--;
    }
  } catch { /* 忽略 */ }
}

// ================= 预热 =================

/** 启动后静默预热固定短确认（只写缓存、不播放）；已缓存的跳过，250ms 间隔防限流 */
export function warmUpTtsCache(): void {
  if (process.env.CURSORMIND_TTS_PREWARM === '0') return;
  if (!voiceOn || !key()) return;
  const missing = PREWARM_PHRASES.filter((p) => !readCache(cacheKey(p)));
  if (!missing.length) {
    log('prewarm all cached n=' + PREWARM_PHRASES.length);
    return;
  }
  log('prewarm start n=' + missing.length + ' / ' + PREWARM_PHRASES.length);
  void (async () => {
    for (const p of missing) {
      if (!voiceOn) return;
      await synthesizeSegment(p, -1);
      await delay(PREWARM_GAP_MS);
    }
    log('prewarm done');
  })();
}