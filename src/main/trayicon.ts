/**
 * 托盘图标：纯代码绘制 + 零依赖 PNG 编码（无外部图片资源）。
 * 视觉语言与界面一致——蓝色四角星芒 + 扁平：
 *   idle：蓝色星芒（白色细边保证深色任务栏可见）
 *   busy：小星芒 + 蓝色进度弧，4 帧旋转（暗示正在跑）
 * 在 128px 高清画布上绘制，再盒滤波降采样到目标尺寸（抗锯齿）。
 */
import * as zlib from 'zlib';

const HI = 128; // 高清画布边长

// ---------- PNG 编码（8bit RGBA） ----------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(8 + data.length + 4);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), data])), 8 + data.length);
  return out;
}

export function encodePng(width: number, height: number, rgba: Buffer): Buffer {
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0; // filter: none
    rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------- 绘制 ----------

interface P { x: number; y: number }

const BLUE = { r: 59, g: 111, b: 245 }; // #3B6FF5 与 UI accent 一致
const WHITE = { r: 255, g: 255, b: 255 };

/** source-over 混合一个像素（浮点画布，非预乘） */
function blend(buf: Float32Array, x: number, y: number, r: number, g: number, b: number, a: number): void {
  if (a <= 0) return;
  const i = (y * HI + x) * 4;
  const da = buf[i + 3];
  const outA = a + da * (1 - a);
  if (outA <= 0) return;
  buf[i] = (r * a + buf[i] * da * (1 - a)) / outA;
  buf[i + 1] = (g * a + buf[i + 1] * da * (1 - a)) / outA;
  buf[i + 2] = (b * a + buf[i + 2] * da * (1 - a)) / outA;
  buf[i + 3] = outA;
}

function blendDot(buf: Float32Array, cx: number, cy: number, rad: number, c: { r: number; g: number; b: number }, alpha: number): void {
  for (let y = Math.max(0, Math.floor(cy - rad)); y <= Math.min(HI - 1, Math.ceil(cy + rad)); y++) {
    for (let x = Math.max(0, Math.floor(cx - rad)); x <= Math.min(HI - 1, Math.ceil(cx + rad)); x++) {
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      if (d <= rad) blend(buf, x, y, c.r, c.g, c.b, alpha);
    }
  }
}

/** 与 index.html/board.html 同源的 Gemini 四角星路径（M + 16 段三次贝塞尔，52×52 视图） */
const STAR_CENTER = 25.6028;
const STAR_START: P = { x: 23.554, y: 41.2204 };
const STAR_SEGS: number[][] = [
  [24.92, 44.3354, 25.603, 47.6638, 25.603, 51.2055],
  [25.603, 47.6638, 26.264, 44.3354, 27.587, 41.2204],
  [28.952, 38.1054, 30.787, 35.3958, 33.091, 33.0916],
  [35.396, 30.7873, 38.105, 28.9738, 41.22, 27.651],
  [44.335, 26.2855, 47.664, 25.6028, 51.205, 25.6028],
  [47.664, 25.6028, 44.335, 24.9414, 41.22, 23.6185],
  [38.105, 22.2531, 35.396, 20.4182, 33.091, 18.114],
  [30.787, 15.8097, 28.952, 13.1001, 27.587, 9.98507],
  [26.264, 6.87007, 25.603, 3.54171, 25.603, 0],
  [25.603, 3.54171, 24.92, 6.87007, 23.554, 9.98507],
  [22.232, 13.1001, 20.418, 15.8097, 18.114, 18.114],
  [15.81, 20.4182, 13.1, 22.2531, 9.985, 23.6185],
  [6.87, 24.9414, 3.542, 25.6028, 0, 25.6028],
  [3.542, 25.6028, 6.87, 26.2855, 9.985, 27.651],
  [13.1, 28.9738, 15.81, 30.7873, 18.114, 33.0916],
  [20.418, 35.3958, 22.232, 38.1054, 23.554, 41.2204],
];

/** 把 16 段贝塞尔采样成闭合多边形（每条 12 步，128px 下足够平滑） */
const STAR_POLY: P[] = (() => {
  const pts: P[] = [{ ...STAR_START }];
  let cur = { ...STAR_START };
  for (const s of STAR_SEGS) {
    const [c1x, c1y, c2x, c2y, x, y] = s;
    for (let i = 1; i <= 12; i++) {
      const t = i / 12, mt = 1 - t;
      pts.push({
        x: mt * mt * mt * cur.x + 3 * mt * mt * t * c1x + 3 * mt * t * t * c2x + t * t * t * x,
        y: mt * mt * mt * cur.y + 3 * mt * mt * t * c1y + 3 * mt * t * t * c2y + t * t * t * y,
      });
    }
    cur = { x, y };
  }
  return pts;
})();

/** 扫描线填充简单多边形（星形无自交，成对填 span） */
function fillPolygon(buf: Float32Array, poly: P[], col: { r: number; g: number; b: number }, alpha: number): void {
  const n = poly.length;
  for (let y = 0; y < HI; y++) {
    const yc = y + 0.5;
    const xs: number[] = [];
    for (let i = 0; i < n; i++) {
      const a = poly[i], b = poly[(i + 1) % n];
      if ((a.y <= yc && b.y > yc) || (b.y <= yc && a.y > yc)) {
        xs.push(a.x + ((yc - a.y) * (b.x - a.x)) / (b.y - a.y));
      }
    }
    if (!xs.length) continue;
    xs.sort((u, v) => u - v);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const x0 = Math.max(0, Math.ceil(xs[k] - 0.5));
      const x1 = Math.min(HI - 1, Math.floor(xs[k + 1] - 0.5));
      for (let x = x0; x <= x1; x++) blend(buf, x, y, col.r, col.g, col.b, alpha);
    }
  }
}

/** 画一颗四角星：half 为星芒半宽（像素），按 52×52 路径等比映射 */
function drawStar(buf: Float32Array, cx: number, cy: number, half: number, col: { r: number; g: number; b: number }, alpha = 1): void {
  const sc = half / STAR_CENTER;
  const poly = STAR_POLY.map((p) => ({ x: cx + (p.x - STAR_CENTER) * sc, y: cy + (p.y - STAR_CENTER) * sc }));
  fillPolygon(buf, poly, col, alpha);
}

/** 在高清画布上画一帧：蓝色星芒（idle） / 蓝星 + 蓝色进度弧（busy） */
function drawHi(kind: 'idle' | number): Float32Array {
  const buf = new Float32Array(HI * HI * 4);
  const c = HI / 2;

  if (kind === 'idle') {
    // 白色底星留一圈细边：深色任务栏有分隔，浅色任务栏白边不可见
    drawStar(buf, c, c, HI * 0.46, WHITE, 0.95);
    drawStar(buf, c, c, HI * 0.40, BLUE, 1);
  } else {
    drawStar(buf, c, c, HI * 0.28, BLUE, 1);
    // 进度弧：120° 蓝弧绕星旋转（kind = 起始角度）
    const rr = HI * 0.43;
    const w2 = HI * 0.045;
    const start = (Number(kind) * Math.PI) / 2;
    const sweep = (120 * Math.PI) / 180;
    const arc = (ang: number): boolean => {
      let a = ang - start;
      while (a < 0) a += Math.PI * 2;
      return a <= sweep;
    };
    const capA: P = { x: c + rr * Math.cos(start), y: c + rr * Math.sin(start) };
    const capB: P = { x: c + rr * Math.cos(start + sweep), y: c + rr * Math.sin(start + sweep) };
    for (let y = 0; y < HI; y++) {
      for (let x = 0; x < HI; x++) {
        const dx = x + 0.5 - c;
        const dy = y + 0.5 - c;
        const d = Math.hypot(dx, dy);
        if (Math.abs(d - rr) <= w2 && arc(Math.atan2(dy, dx))) {
          blend(buf, x, y, BLUE.r, BLUE.g, BLUE.b, 0.95);
        }
      }
    }
    blendDot(buf, capA.x, capA.y, w2, BLUE, 0.95);
    blendDot(buf, capB.x, capB.y, w2, BLUE, 0.95);
  }
  return buf;
}

/** 盒滤波降采样（预乘 alpha 平均，避免透明边缘泛白） */
function downscale(hi: Float32Array, size: number): Buffer {
  const out = Buffer.alloc(size * size * 4);
  const f = HI / size;
  for (let ty = 0; ty < size; ty++) {
    const y0 = ty * f;
    const y1 = y0 + f;
    for (let tx = 0; tx < size; tx++) {
      const x0 = tx * f;
      const x1 = x0 + f;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let y = Math.floor(y0); y < Math.min(HI, Math.ceil(y1)); y++) {
        const wy = Math.min(y1, y + 1) - Math.max(y0, y);
        if (wy <= 0) continue;
        for (let x = Math.floor(x0); x < Math.min(HI, Math.ceil(x1)); x++) {
          const wx = Math.min(x1, x + 1) - Math.max(x0, x);
          if (wx <= 0) continue;
          const w = wx * wy;
          const i = (y * HI + x) * 4;
          const al = hi[i + 3];
          r += hi[i] * al * w;
          g += hi[i + 1] * al * w;
          b += hi[i + 2] * al * w;
          a += al * w;
        }
      }
      const o = (ty * size + tx) * 4;
      const area = f * f;
      const av = Math.min(1, a / area);
      if (a > 0) {
        out[o] = Math.max(0, Math.min(255, Math.round(r / a)));
        out[o + 1] = Math.max(0, Math.min(255, Math.round(g / a)));
        out[o + 2] = Math.max(0, Math.min(255, Math.round(b / a)));
      }
      out[o + 3] = Math.round(av * 255);
    }
  }
  return out;
}

export type FrameKind = 'idle' | 0 | 1 | 2 | 3;

/** 渲染一帧并输出 PNG（size 为目标像素边长） */
export function renderFramePng(kind: FrameKind, size: number): Buffer {
  const hi = drawHi(kind === 'idle' ? 'idle' : Number(kind));
  return encodePng(size, size, downscale(hi, size));
}
