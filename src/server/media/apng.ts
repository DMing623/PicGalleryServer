// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import fs from "node:fs/promises";

/**
 * APNG(动态 PNG)解析与逐帧合成(纯 Node 实现 + 调用方传入的单帧 PNG 解码函数,可单测)。
 *  - libvips/sharp 的 PNG 加载器只读默认图像(首帧),不支持 APNG 动画,所以这里自己解析 acTL / fcTL / fdAT:
 *    每帧重组为一张独立 PNG(改写 IHDR 宽高,保留 PLTE/tRNS 等前置块,IDAT/fdAT 数据原样复用),交给 sharp 解码,
 *    再按 dispose_op / blend_op 合成到全尺寸 RGBA 画布,得到每帧「完整画面」。
 *  - 探测只做块头跳转(fd 随机读取,不整文件读入、不触发 mmap),静态 PNG 在遇到首个 IDAT 时立即返回。
 */

export interface ApngFrame {
  width: number;
  height: number;
  x: number;
  y: number;
  /** 帧延迟毫秒(已按浏览器规则规整:≤10ms 视为 100ms) */
  delayMs: number;
  /** 0 = NONE,1 = BACKGROUND,2 = PREVIOUS */
  dispose: number;
  /** 0 = SOURCE,1 = OVER */
  blend: number;
  /** 该帧压缩数据块(IDAT 或 fdAT 去掉 4 字节序号后的数据)在文件中的位置 */
  data: Array<{ pos: number; len: number }>;
}

export interface ApngInfo {
  isPng: boolean;
  /** 含 acTL 动画控制块 */
  isApng: boolean;
  valid: boolean;
  /** 多帧动图(valid && frames.length > 1) */
  animated: boolean;
  width: number;
  height: number;
  pages: number;
  /** 循环次数(0 = 无限) */
  loop: number;
  delays: number[];
  hasAlpha: boolean;
  frames: ApngFrame[];
  /** IHDR 数据(13 字节) */
  ihdr: Buffer;
  /** IHDR 之后、首个 IDAT 之前需保留的辅助块(PLTE/tRNS/gAMA/sRGB/iCCP…;不含 acTL/fcTL) */
  pre: Array<{ type: string; data: Buffer }>;
  reason?: string;
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_CHUNKS = 400_000;
const MAX_PRE_BYTES = 1 << 20;

const EMPTY: ApngInfo = { isPng: false, isApng: false, valid: false, animated: false, width: 0, height: 0, pages: 0, loop: 0, delays: [], hasAlpha: false, frames: [], ihdr: Buffer.alloc(0), pre: [] };

export function normalizeApngDelay(num: number, den: number): number {
  const ms = Math.round((num * 1000) / (den === 0 ? 100 : den));
  return ms <= 10 ? 100 : ms;
}

/** 解析 APNG 结构。非 PNG 或静态 PNG 返回 isApng=false(静态 PNG 在首个 IDAT 处即停止扫描) */
export async function probeApngFile(file: string): Promise<ApngInfo> {
  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(file, "r");
    const size = (await fh.stat()).size;
    const sig = Buffer.alloc(8);
    const r0 = await fh.read(sig, 0, 8, 0);
    if (r0.bytesRead < 8 || !sig.equals(PNG_SIG)) return EMPTY;

    const hdr = Buffer.alloc(8);
    let pos = 8;
    let ihdr: Buffer | null = null;
    let sawActl = false;
    let actlFrames = 0;
    let loop = 0;
    let sawIdat = false;
    let reason: string | undefined;
    const frames: ApngFrame[] = [];
    const pre: Array<{ type: string; data: Buffer }> = [];
    let preBytes = 0;
    let cur: ApngFrame | null = null;
    let hasAlpha = false;

    for (let n = 0; n < MAX_CHUNKS; n++) {
      if (pos + 8 > size) {
        reason = "truncated";
        break;
      }
      const r = await fh.read(hdr, 0, 8, pos);
      if (r.bytesRead < 8) {
        reason = "truncated";
        break;
      }
      const len = hdr.readUInt32BE(0);
      const type = hdr.subarray(4, 8).toString("latin1");
      const dataPos = pos + 8;
      if (dataPos + len + 4 > size) {
        reason = "truncated";
        break;
      }
      if (type === "IHDR" && len === 13) {
        ihdr = Buffer.alloc(13);
        await fh.read(ihdr, 0, 13, dataPos);
        const ct = ihdr[9];
        hasAlpha = ct === 4 || ct === 6;
      } else if (type === "acTL" && len === 8 && !sawIdat) {
        const b = Buffer.alloc(8);
        await fh.read(b, 0, 8, dataPos);
        sawActl = true;
        actlFrames = b.readUInt32BE(0);
        loop = b.readUInt32BE(4);
      } else if (type === "fcTL" && len === 26) {
        const b = Buffer.alloc(26);
        await fh.read(b, 0, 26, dataPos);
        cur = {
          width: b.readUInt32BE(4),
          height: b.readUInt32BE(8),
          x: b.readUInt32BE(12),
          y: b.readUInt32BE(16),
          delayMs: normalizeApngDelay(b.readUInt16BE(20), b.readUInt16BE(22)),
          dispose: b[24],
          blend: b[25],
          data: [],
        };
        frames.push(cur);
      } else if (type === "IDAT") {
        if (!sawActl) break; // 静态 PNG:不必再往后扫
        sawIdat = true;
        // fcTL 在 IDAT 之前 → 默认图像属于动画第 1 帧;否则默认图像不参与动画
        if (cur && frames.length === 1) cur.data.push({ pos: dataPos, len });
      } else if (type === "fdAT" && len > 4) {
        if (cur) cur.data.push({ pos: dataPos + 4, len: len - 4 });
      } else if (type === "IEND") {
        break;
      } else if (!sawIdat && type !== "IHDR" && type !== "acTL" && type !== "fcTL" && len <= MAX_PRE_BYTES && preBytes + len <= MAX_PRE_BYTES) {
        const d = Buffer.alloc(len);
        if (len) await fh.read(d, 0, len, dataPos);
        pre.push({ type, data: d });
        preBytes += len;
      }
      pos = dataPos + len + 4; // 跳过数据与 CRC
    }

    if (!ihdr) return { ...EMPTY, isPng: true, reason: "no_ihdr" };
    const width = ihdr.readUInt32BE(0);
    const height = ihdr.readUInt32BE(4);
    if (!sawActl) return { ...EMPTY, isPng: true, width, height, hasAlpha, ihdr, pre, reason: "static_png" };

    // 校验:每帧必须有数据且区域不越界
    const good = frames.filter((f) => f.data.length > 0 && f.width > 0 && f.height > 0 && f.x + f.width <= width && f.y + f.height <= height);
    const valid = good.length >= 1 && good.length === frames.length && width > 0 && height > 0;
    const pages = good.length;
    return {
      isPng: true,
      isApng: true,
      valid,
      animated: valid && pages > 1,
      width,
      height,
      pages,
      loop,
      delays: good.map((f) => f.delayMs),
      hasAlpha,
      frames: good,
      ihdr,
      pre,
      reason: valid ? (actlFrames && actlFrames !== pages ? "frame_count_mismatch" : undefined) : (reason ?? "bad_frames"),
    };
  } catch {
    return EMPTY;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

/* ---------- 逐帧合成 ---------- */

let crcTable: Uint32Array | null = null;
function crc32(buf: Buffer): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "latin1");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** 把一帧的压缩数据重组为独立 PNG(与整图同位深/颜色类型/隔行方式,仅宽高为该帧区域) */
export function buildFramePng(info: ApngInfo, f: ApngFrame, data: Buffer): Buffer {
  const ihdr = Buffer.from(info.ihdr);
  ihdr.writeUInt32BE(f.width, 0);
  ihdr.writeUInt32BE(f.height, 4);
  return Buffer.concat([PNG_SIG, chunk("IHDR", ihdr), ...info.pre.map((c) => chunk(c.type, c.data)), chunk("IDAT", data), chunk("IEND", Buffer.alloc(0))]);
}

async function readFrameData(fh: fs.FileHandle, f: ApngFrame): Promise<Buffer> {
  const total = f.data.reduce((n, d) => n + d.len, 0);
  const out = Buffer.alloc(total);
  let off = 0;
  for (const d of f.data) {
    const r = await fh.read(out, off, d.len, d.pos);
    if (r.bytesRead !== d.len) throw new Error("APNG 帧数据被截断");
    off += d.len;
  }
  return out;
}

/** 把解码后的帧像素(RGBA,非预乘)按 blend_op 写入画布 */
function drawFrame(canvas: Buffer, cw: number, f: ApngFrame, rgba: Buffer): void {
  for (let row = 0; row < f.height; row++) {
    let s = row * f.width * 4;
    let d = ((f.y + row) * cw + f.x) * 4;
    if (f.blend === 0) {
      rgba.copy(canvas, d, s, s + f.width * 4);
      continue;
    }
    for (let col = 0; col < f.width; col++, s += 4, d += 4) {
      const sa = rgba[s + 3];
      if (sa === 255) {
        canvas[d] = rgba[s];
        canvas[d + 1] = rgba[s + 1];
        canvas[d + 2] = rgba[s + 2];
        canvas[d + 3] = 255;
      } else if (sa !== 0) {
        const da = canvas[d + 3];
        if (da === 0) {
          canvas[d] = rgba[s];
          canvas[d + 1] = rgba[s + 1];
          canvas[d + 2] = rgba[s + 2];
          canvas[d + 3] = sa;
        } else {
          const dw = (da * (255 - sa)) / 255;
          const oa = sa + dw;
          canvas[d] = Math.round((rgba[s] * sa + canvas[d] * dw) / oa);
          canvas[d + 1] = Math.round((rgba[s + 1] * sa + canvas[d + 1] * dw) / oa);
          canvas[d + 2] = Math.round((rgba[s + 2] * sa + canvas[d + 2] * dw) / oa);
          canvas[d + 3] = Math.round(oa);
        }
      }
    }
  }
}

function clearRegion(canvas: Buffer, cw: number, f: ApngFrame): void {
  for (let row = 0; row < f.height; row++) {
    const d = ((f.y + row) * cw + f.x) * 4;
    canvas.fill(0, d, d + f.width * 4);
  }
}

export interface ApngRender {
  /** 全部帧纵向堆叠的 RGBA(每帧 width×height×4 字节) */
  data: Buffer;
  width: number;
  height: number;
  pages: number;
  delays: number[];
  loop: number;
}

/**
 * 解码并合成全部帧。
 * @param decode 把单帧 PNG 解码为 RGBA 像素(调用方用 sharp 实现,保证 8 位 4 通道)
 * @param target 可选:把合成后的整幅 RGBA 画面逐帧缩放到目标尺寸(避免同时持有全部原尺寸帧)
 */
export async function renderApngFrames(
  file: string,
  info: ApngInfo,
  decode: (png: Buffer, width: number, height: number) => Promise<Buffer>,
  target?: { width: number; height: number; resize: (rgba: Buffer) => Promise<Buffer> },
): Promise<ApngRender> {
  const W = info.width;
  const H = info.height;
  const outW = target?.width ?? W;
  const outH = target?.height ?? H;
  const canvas = Buffer.alloc(W * H * 4);
  const out = Buffer.alloc(outW * outH * 4 * info.frames.length);
  // 首帧的 PREVIOUS 按规范视为 BACKGROUND
  const dispose = info.frames.map((f, i) => (i === 0 && f.dispose === 2 ? 1 : f.dispose));
  let saved: Buffer | null = null;
  const fh = await fs.open(file, "r");
  try {
    for (let i = 0; i < info.frames.length; i++) {
      const f = info.frames[i];
      if (i > 0) {
        if (dispose[i - 1] === 1) clearRegion(canvas, W, info.frames[i - 1]);
        else if (dispose[i - 1] === 2 && saved) saved.copy(canvas);
      }
      saved = dispose[i] === 2 ? Buffer.from(canvas) : null;
      const png = buildFramePng(info, f, await readFrameData(fh, f));
      const rgba = await decode(png, f.width, f.height);
      if (rgba.length !== f.width * f.height * 4) throw new Error("APNG 帧解码尺寸不符");
      drawFrame(canvas, W, f, rgba);
      const shot = target ? await target.resize(Buffer.from(canvas)) : canvas;
      if (shot.length !== outW * outH * 4) throw new Error("APNG 缩放结果尺寸不符");
      shot.copy(out, i * outW * outH * 4);
    }
  } finally {
    await fh.close().catch(() => undefined);
  }
  return { data: out, width: outW, height: outH, pages: info.frames.length, delays: info.delays, loop: info.loop };
}
