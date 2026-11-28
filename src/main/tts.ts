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
import { sendCommand } from './overlay';

const TTS_URL = 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation';
const TTS_MODEL = 'qwen3-tts-flash';
const TTS_VOICE = 'Cherry';

const MAX_TTS_CHARS = 120;   // 保持原有截断（按字符计费，演示场景短句为主）
const FIRST_SEG_MAX = 48;    // 首段上限：首句越短，第一声越早
const NEXT_SEG_MAX = 72;     // 后续段合并上限
const MAX_SEGMENTS = 4;
const SYNTH_TIMEOUT_MS = 8000;
const STREAM_SAMPLE_RATE = 24000; // 百炼流式 PCM 默认 24k 单声道 16bit

/** 流式 TTS：SSE + response_format=pcm；CURSORMIND_TTS_STREAM=0 可回滚到整段 URL */
function streamEnabled(): boolean {
  return process.env.CURSORMIND_TTS_STREAM !== '0';
}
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
/** 是否正在播报（含尚未出声的合成阶段）；Esc 据此决定“只停语音”还是“退场” */
let speaking = false;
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

  const wasSpeaking = speaking;
  speaking = true;
  const gen = speechGen;
  lastSpeakAt = Date.now();
  lastSpeakText = t;
  log('speak chars=' + t.length + ' segs=' + segs.length + ' gen=' + gen);

  // 已经在播上一段时，本轮走 URL 队列（面板会在 PCM 播完后接着播），避免两路流式 PCM 互相叠加。
  // 单段/多段全部命中缓存时也走旧路径：短确认仍保持 <100ms 的缓存命中。
  const allCached = segs.every((s) => !!readCache(cacheKey(s)));
  if (streamEnabled() && !wasSpeaking && !allCached && getPanel()) {
    void speakStreaming(segs, gen);
    return;
  }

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
  speaking = false;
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
  sendCommand({ type: 'audioStop' }); // overlay 上的 PCM 播放也一并停
  log('stop reason=' + reason);
}

/** 是否正在播报（面板队列播完会调 noteAudioEnded 复位） */
export function isSpeaking(): boolean {
  return speaking && Date.now() - lastSpeakAt < 120_000;
}

/** 面板音频队列播完：允许下一次 Esc 正常退场 */
export function noteAudioEnded(): void {
  speaking = false;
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

// ================= 流式 TTS（SSE PCM） =================

/** 百炼 SSE 流式请求：response_format=pcm 返回裸 PCM16；首块若仍是 WAV 则剥掉 RIFF 头。 */
async function streamSegment(
  text: string,
  onPcm: (pcm: Buffer) => void,
  signal: AbortSignal
): Promise<boolean> {
  const resp = await fetch(TTS_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key()}`,
      'X-DashScope-SSE': 'enable',
    },
    body: JSON.stringify({
      model: TTS_MODEL,
      input: { text },
      parameters: { voice: TTS_VOICE, response_format: 'pcm', sample_rate: STREAM_SAMPLE_RATE },
    }),
    signal,
  });
  if (!resp.ok) {
    log('stream HTTP ' + resp.status);
    return false;
  }
  const reader = resp.body?.getReader();
  if (!reader) return false;
  const dec = new TextDecoder();
  let raw = '';
  let got = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    raw += dec.decode(value, { stream: true });
    const lines = raw.split('\n');
    raw = lines.pop() || '';
    for (const line of lines) {
      const s = line.trim();
      if (!s.startsWith('data:')) continue;
      const payload = s.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const j = JSON.parse(payload) as { output?: { audio?: { data?: string } } };
        const b64 = j.output?.audio?.data;
        if (typeof b64 === 'string' && b64) {
          const pcm = pcmPayload(Buffer.from(b64, 'base64'));
          if (pcm.length) {
            got = true;
            onPcm(pcm);
          }
        }
      } catch {
        // 单个事件解析失败不影响后续块
      }
    }
  }
  return got;
}

/** 把 0.32s 的 SSE 小块合并成 ~0.64s 的 WAV 包，减少 <audio> 分块之间的微停顿。 */
class PcmPacketizer {
  private pending: Buffer[] = [];
  private bytes = 0;
  private sentFirst = false;

  constructor(private onPacket: (pcm: Buffer) => void, private targetBytes = 61440) {}

  push(buf: Buffer): void {
    if (!buf.length) return;
    if (!this.sentFirst) {
      this.sentFirst = true;
      this.onPacket(buf); // 首块立即发，保首声
      return;
    }
    this.pending.push(buf);
    this.bytes += buf.length;
    if (this.bytes >= this.targetBytes) this.flush();
  }

  flush(): void {
    if (!this.bytes) return;
    const pcm = Buffer.concat(this.pending);
    this.pending = [];
    this.bytes = 0;
    this.onPacket(pcm);
  }

  reset(): void {
    this.pending = [];
    this.bytes = 0;
  }
}

/** 把裸 PCM16 块包成最小 WAV data URL，交给 <audio> 播放（本机 WebAudio 时钟不推进）。 */
function wavChunkSrc(pcm: Buffer, sampleRate: number): string {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);                 // PCM
  header.writeUInt16LE(1, 22);                 // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);    // byte rate
  header.writeUInt16LE(2, 32);                 // block align
  header.writeUInt16LE(16, 34);                // bits
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return 'data:audio/wav;base64,' + Buffer.concat([header, pcm]).toString('base64');
}

/** 首块可能带 44 字节 RIFF 头（response_format 未生效时）；剥成裸 PCM。 */
function pcmPayload(buf: Buffer): Buffer {
  if (buf.length > 44 && buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WAVE') {
    const i = buf.indexOf('data', 12);
    if (i >= 0 && i + 8 <= buf.length) return buf.subarray(i + 8);
    return buf.subarray(44);
  }
  return buf;
}

/** 逐段 SSE 合成并推 PCM；失败段回退 URL WAV（面板会在 PCM 队列播完后接上）。 */
async function speakStreaming(segs: string[], gen: number): Promise<void> {
  const id = 'pcm-' + gen + '-' + Date.now();
  const t0 = Date.now();
  let first = true;
  let sentPcm = false;
  let usedFallback = false;

  sendPcmStart(id);
  const sendPcm = (buf: Buffer): void => {
    if (gen !== speechGen) return;
    sentPcm = true;
    if (first) {
      first = false;
      log('stream first +' + (Date.now() - t0) + 'ms segs=' + segs.length);
    }
    sendPcmChunk(id, buf);
  };

  for (let i = 0; i < segs.length; i++) {
    if (gen !== speechGen) return;
    const controller = new AbortController();
    controllers.add(controller);
    const timer = setTimeout(() => {
      try { controller.abort('timeout'); } catch { /* 忽略 */ }
    }, SYNTH_TIMEOUT_MS);
    try {
      const ok = await streamSegment(segs[i], sendPcm, controller.signal);
      if (gen !== speechGen) return;
      if (!ok) {
        log('stream seg=' + i + ' failed → url fallback');
        usedFallback = true;
        sendPanelStop(); // 停掉不确定的 PCM，再用 URL 兜底
        for (let j = i; j < segs.length; j++) {
          const src = await synthesizeSegment(segs[j], j);
          if (gen !== speechGen) return;
          if (src) pushAudio(src);
        }
        break;
      }
      log('stream seg=' + i + ' done +' + (Date.now() - t0) + 'ms chars=' + segs[i].length);
    } catch (e) {
      if (gen !== speechGen) return;
      log('stream error: ' + String(e).slice(0, 120));
      usedFallback = true;
      sendPanelStop();
      for (let j = i; j < segs.length; j++) {
        const src = await synthesizeSegment(segs[j], j);
        if (gen !== speechGen) return;
        if (src) pushAudio(src);
      }
      break;
    } finally {
      clearTimeout(timer);
      controllers.delete(controller);
    }
  }

  if (gen === speechGen) {
    if (!usedFallback) sendPcmEnd(id);
    if (sentPcm) log('stream end +' + (Date.now() - t0) + 'ms');
  }
}

// ================= LLM token → 逐句 TTS 的流式发声器 =================

export interface VoiceStreamHandle {
  /** 追加一段 LLM 文本增量（会自动按句切分并逐句合成） */
  push(delta: string): void;
  /** LLM 结束：把残余半句也送出去并收尾 */
  end(): void;
  /** 中断（模型转向工具调用 / 新轮次）：停播并清队列 */
  abort(): void;
}

/** 在 max 之前找句末；首句用更短的 min/max，后续句更宽松 */
function findSentenceCut(s: string, min: number, max: number): number {
  const punct = '。！？!?；;';
  const limit = Math.min(s.length, max);
  for (let i = Math.max(0, min - 1); i < limit; i++) {
    if (punct.includes(s[i]) || s[i] === '\n') return i + 1;
  }
  if (s.length < max) return 0;
  for (let i = max; i > 0; i--) {
    if ('，,、 ：:'.includes(s[i - 1])) return i;
  }
  return max;
}

class VoiceStream implements VoiceStreamHandle {
  private gen = speechGen;
  private id = 'pcm-live-' + Date.now();
  private queue: string[] = [];
  private buf = '';
  private first = true;
  private closed = false;
  private running = false;
  private ended = false;
  private anyPcm = false;
  private useUrl = false;
  private t0 = Date.now();
  private controllers = new Set<AbortController>();

  constructor() {
    speaking = true;
    lastSpeakAt = Date.now();
    lastSpeakText = '';
    sendPcmStart(this.id);
    log('vstream start id=' + this.id + ' gen=' + this.gen);
  }

  push(delta: string): void {
    if (this.gen !== speechGen || this.ended) return;
    this.buf += delta;
    lastSpeakText = (lastSpeakText + delta).slice(-80);
    // POINT 标签只会出现在最终话术末尾；出现即丢弃其后内容，避免把坐标念出来
    const tag = this.buf.indexOf('[POINT:');
    if (tag >= 0) this.buf = this.buf.slice(0, tag);
    // 完整代码块不朗读（流式下只处理已闭合的块）
    this.buf = this.buf.replace(/```[\s\S]*?```/g, '');
    this.extractSentences();
    void this.pump();
  }

  end(): void {
    if (this.closed || this.ended) return;
    this.closed = true;
    const rest = this.buf.trim();
    this.buf = '';
    if (rest) this.queue.push(rest);
    void this.pump();
  }

  abort(): void {
    if (this.ended) return;
    this.ended = true;
    this.gen = -1;
    for (const c of this.controllers) {
      try { c.abort('voice-abort'); } catch { /* 忽略 */ }
    }
    this.controllers.clear();
    this.queue = [];
    this.buf = '';
    stopSpeech('voice-stream-abort');
  }

  private extractSentences(): void {
    for (;;) {
      const max = this.first ? 24 : 48;
      const min = this.first ? 8 : 0;
      const cut = findSentenceCut(this.buf, min, max);
      if (cut <= 0) break;
      const s = this.buf.slice(0, cut).trim();
      this.buf = this.buf.slice(cut);
      if (s) {
        this.queue.push(s);
        this.first = false;
      }
    }
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    if (this.gen !== speechGen) {
      this.finish();
      return;
    }
    this.running = true;
    try {
      while (this.queue.length && this.gen === speechGen && !this.ended) {
        const s = this.queue.shift()!;
        await this.streamOne(s);
      }
    } finally {
      this.running = false;
    }
    if (this.closed && this.queue.length === 0 && this.gen === speechGen && !this.ended) this.finish();
  }

  private async streamOne(text: string): Promise<void> {
    if (this.gen !== speechGen || this.ended) return;
    if (this.useUrl) {
      const src = await synthesizeSegment(text, 0);
      if (this.gen === speechGen && !this.ended && src) pushAudio(src);
      return;
    }
    const controller = new AbortController();
    this.controllers.add(controller);
    const timer = setTimeout(() => {
      try { controller.abort('timeout'); } catch { /* 忽略 */ }
    }, SYNTH_TIMEOUT_MS);
    try {
      const ok = await streamSegment(text, (pcm) => {
        if (this.gen !== speechGen || this.ended) return;
        this.anyPcm = true;
        this.sendPcm(pcm);
      }, controller.signal);
      if (this.gen !== speechGen || this.ended) return;
      if (!ok) {
        log('vstream seg failed → url fallback: ' + text.slice(0, 20));
        if (!this.useUrl) sendPanelStop();
        this.useUrl = true;
        const src = await synthesizeSegment(text, 0);
        if (src && this.gen === speechGen && !this.ended) pushAudio(src);
      }
    } catch {
      if (this.gen !== speechGen || this.ended) return;
      if (!this.useUrl) sendPanelStop();
      this.useUrl = true;
      const src = await synthesizeSegment(text, 0);
      if (src && this.gen === speechGen && !this.ended) pushAudio(src);
    } finally {
      clearTimeout(timer);
      this.controllers.delete(controller);
    }
  }

  private sendPcm(buf: Buffer): void {
    if (!this.anyPcm) log('vstream first +' + (Date.now() - this.t0) + 'ms');
    sendPcmChunk(this.id, buf);
  }

  private finish(): void {
    if (this.ended) return;
    this.ended = true;
    sendPcmEnd(this.id);
    log('vstream end +' + (Date.now() - this.t0) + 'ms');
  }
}

/** 创建一个跨句的流式发声器；无 Key/关闭流式时返回 null，由调用方回退普通 speak()。 */
export function createVoiceStream(): VoiceStreamHandle | null {
  if (!streamEnabled() || !key() || !voiceOn || !getPanel()) return null;
  return new VoiceStream();
}

/** 启动预热点：建立 SSE 连接、暖模型；只合成不播放 */
export function warmUpStream(): void {
  if (!streamEnabled() || !key()) return;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    try { controller.abort('timeout'); } catch { /* 忽略 */ }
  }, 8000);
  void streamSegment('你好', () => { /* 丢弃预热音频 */ }, controller.signal)
    .then((ok) => log('stream warm ' + (ok ? 'ok' : 'empty')))
    .catch(() => log('stream warm failed'))
    .finally(() => clearTimeout(timer));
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

/** 音频统一走面板 <audio>：面板隐藏但元素照常出声，是改造前已验证可用的播放窗口。 */
function sendPanelSrc(src: string): void {
  const panel = getPanel();
  if (!panel || panel.isDestroyed()) return;
  try { panel.webContents.send('panel:audio', src); } catch { /* 忽略 */ }
}

function pushAudio(src: string): void {
  sendPanelSrc(src);
}

function sendPanel(channel: string, payload: unknown): void {
  const panel = getPanel();
  if (!panel || panel.isDestroyed()) return;
  try { panel.webContents.send(channel, payload); } catch { /* 忽略 */ }
}

function sendPcmStart(id: string): void {
  sendPanel('panel:audio-pcm-start', { id, sampleRate: STREAM_SAMPLE_RATE });
}

function sendPcmChunk(id: string, pcm: Buffer): void {
  sendPanel('panel:audio-pcm', { id, pcm: new Uint8Array(pcm), sampleRate: STREAM_SAMPLE_RATE });
}

function sendPcmEnd(id: string): void {
  sendPanel('panel:audio-pcm-end', { id });
}

function sendPanelStop(): void {
  sendPanel('panel:audio-stop', undefined);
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