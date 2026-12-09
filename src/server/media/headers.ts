// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
/**
 * 大图友好的「文件头探测」纯函数(无项目内依赖,可单测)。
 *
 * 为什么需要它:
 *  1. 艺术扫描图常带巨大的 ICC / Photoshop / XMP / 内嵌缩略图,JPEG 的 SOF(尺寸)段可能落在 256KB 之后,
 *     只喂文件头给 libvips 会读不出尺寸 → 退化成「按文件大小反推像素」(500MB ⇒ 估成上千 MP)→ 被误判超限。
 *     这里按 JPEG 段长度逐段跳转(fd 随机读,不 mmap、不整文件载入)直到 SOF。
 *  2. 只有「逐行流式解码」的编码,内存才与像素数无关。这里同时判定 `streamSafe`:
 *       JPEG:基线/扩展 Huffman(SOF0/1)、8 位、1 或 3 分量(非渐进、非 CMYK、非算术编码)
 *       PNG :非隔行(Adam7 隔行必须整图缓冲)
 *       TIFF:经典 TIFF、条带/瓦片单块 ≤32MB、非 CMYK、8/16 位(整图只有一条巨大条带的扫描仪文件不算)
 *     判定为 streamSafe 的大图走低内存通道(estimate.ts),不再按 2.2MB/MP 估算。
 *     判不准一律返回 streamSafe=false(保守,沿用旧估算)。
 */
import fs from "node:fs/promises";

export type ReadAt = (offset: number, length: number) => Promise<Buffer>;

export interface RasterInfo {
  format: "jpeg" | "png" | "tiff";
  width: number;
  height: number;
  progressive: boolean;
  depth: "uchar" | "ushort";
  channels: number;
  space?: string;
  /** 已校验为逐行流式解码:内存基本与像素数无关 */
  streamSafe: boolean;
}

/** 单个条带 / 瓦片未压缩字节数上限(超过则视为整块解码,不算流式) */
export const TIFF_STREAM_BLOCK_BYTES = 32 * 1024 * 1024;

const JPEG_SOF_ALL = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
const JPEG_PROGRESSIVE = new Set([0xc2, 0xc6, 0xca, 0xce]);

/** JPEG:沿段链跳转到 SOF,取宽高 / 精度 / 分量数 / 是否渐进。找不到(损坏或 SOF 前就进入扫描数据)返回 null */
export async function jpegInfo(read: ReadAt): Promise<RasterInfo | null> {
  const sig = await read(0, 2);
  if (sig.length < 2 || sig[0] !== 0xff || sig[1] !== 0xd8) return null;
  let pos = 2;
  for (let i = 0; i < 4096; i++) {
    const h = await read(pos, 4);
    if (h.length < 2 || h[0] !== 0xff) return null;
    const marker = h[1];
    if (marker === 0xff) {
      pos += 1; // 填充字节
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      pos += 2; // 无长度的独立标记
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null; // EOI / SOS:数据开始前没有 SOF
    if (h.length < 4) return null;
    const len = h.readUInt16BE(2);
    if (len < 2) return null;
    if (JPEG_SOF_ALL.has(marker)) {
      const b = await read(pos + 4, 6);
      if (b.length < 6) return null;
      const precision = b[0];
      const height = b.readUInt16BE(1);
      const width = b.readUInt16BE(3);
      const comps = b[5];
      if (width <= 0 || height <= 0 || comps < 1) return null; // height=0(DNL 延后定义)等罕见情况交给 libvips
      return {
        format: "jpeg",
        width,
        height,
        progressive: JPEG_PROGRESSIVE.has(marker),
        depth: "uchar",
        channels: comps,
        space: comps === 4 ? "cmyk" : comps === 1 ? "b-w" : "srgb",
        streamSafe: (marker === 0xc0 || marker === 0xc1) && precision === 8 && (comps === 1 || comps === 3),
      };
    }
    pos += 2 + len;
  }
  return null;
}

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 3, 4: 2, 6: 4 };

/** PNG:IHDR 固定在文件开头 33 字节内;interlace=1(Adam7)必须整图缓冲 */
export function pngInfo(head: Buffer): RasterInfo | null {
  if (head.length < 29 || PNG_SIG.some((v, i) => head[i] !== v)) return null;
  if (head.readUInt32BE(8) !== 13 || head.toString("latin1", 12, 16) !== "IHDR") return null;
  const width = head.readUInt32BE(16);
  const height = head.readUInt32BE(20);
  const bitDepth = head[24];
  const colorType = head[25];
  const interlace = head[28];
  if (width <= 0 || height <= 0) return null;
  return {
    format: "png",
    width,
    height,
    progressive: interlace === 1,
    depth: bitDepth === 16 ? "ushort" : "uchar",
    channels: PNG_CHANNELS[colorType] ?? 3,
    streamSafe: interlace === 0,
  };
}

/** 经典 TIFF 第一页的 IFD:宽高 / 位深 / 分量 / 条带或瓦片大小 / 光度解释。BigTIFF、读不全返回 null(调用方回退 libvips 元数据,按非流式保守估算) */
export async function tiffInfo(read: ReadAt): Promise<RasterInfo | null> {
  const head = await read(0, 8);
  if (head.length < 8) return null;
  const le = head[0] === 0x49 && head[1] === 0x49;
  const be = head[0] === 0x4d && head[1] === 0x4d;
  if (!le && !be) return null;
  const u16 = (b: Buffer, o: number) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o));
  const u32 = (b: Buffer, o: number) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o));
  if (u16(head, 2) !== 42) return null; // 43 = BigTIFF
  const ifdOff = u32(head, 4);
  const cntBuf = await read(ifdOff, 2);
  if (cntBuf.length < 2) return null;
  const count = u16(cntBuf, 0);
  if (count < 1 || count > 512) return null;
  const ents = await read(ifdOff + 2, count * 12);
  if (ents.length < count * 12) return null;

  const tags = new Map<number, number>();
  const sizes = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8];
  for (let i = 0; i < count; i++) {
    const o = i * 12;
    const tag = u16(ents, o);
    const type = u16(ents, o + 2);
    const n = u32(ents, o + 4);
    const unit = sizes[type] ?? 0;
    if (!unit || n < 1) continue;
    let val: number | null = null;
    if (unit * n <= 4) {
      val = type === 3 ? u16(ents, o + 8) : type === 4 ? u32(ents, o + 8) : type === 1 ? ents[o + 8] : null;
    } else if (tag === 258 && type === 3) {
      const arr = await read(u32(ents, o + 8), 2); // BitsPerSample 多分量:取第一个
      val = arr.length >= 2 ? u16(arr, 0) : null;
    }
    if (val !== null) tags.set(tag, val);
  }
  const width = tags.get(256) ?? 0;
  const height = tags.get(257) ?? 0;
  if (width <= 0 || height <= 0) return null;
  const bps = tags.get(258) ?? 1;
  const spp = tags.get(277) ?? 1;
  const photometric = tags.get(262) ?? 1;
  const planar = tags.get(284) ?? 1;
  const tiled = tags.has(322) && tags.has(323);
  let blockBytes: number;
  if (tiled) {
    blockBytes = (tags.get(322)! * tags.get(323)! * spp * bps) / 8;
  } else {
    const rows = Math.min(tags.get(278) ?? height, height);
    blockBytes = (rows * width * spp * bps) / 8;
  }
  if (planar === 2) blockBytes /= Math.max(1, spp);
  const cmyk = photometric === 5;
  return {
    format: "tiff",
    width,
    height,
    progressive: false,
    depth: bps > 8 ? "ushort" : "uchar",
    channels: spp,
    space: cmyk ? "cmyk" : undefined,
    streamSafe: !cmyk && (bps === 8 || bps === 16) && blockBytes > 0 && blockBytes <= TIFF_STREAM_BLOCK_BYTES,
  };
}

/** 按魔数分派;只处理 JPEG / PNG / TIFF,其它格式返回 null */
export async function rasterInfo(read: ReadAt): Promise<RasterInfo | null> {
  const head = await read(0, 64);
  if (head.length < 8) return null;
  if (head[0] === 0xff && head[1] === 0xd8) return jpegInfo(read);
  if (head[0] === 0x89 && head[1] === 0x50) return pngInfo(head);
  if ((head[0] === 0x49 && head[1] === 0x49) || (head[0] === 0x4d && head[1] === 0x4d)) return tiffInfo(read);
  return null;
}

/** 对本地文件做 rasterInfo:只开一个 fd 做 pread,不 mmap、不整文件载入;任何 IO 错误返回 null */
export async function rasterInfoFile(file: string): Promise<RasterInfo | null> {
  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(file, "r");
    const h = fh;
    return await rasterInfo(async (offset, length) => {
      const buf = Buffer.alloc(length);
      const { bytesRead } = await h.read(buf, 0, length, offset);
      return buf.subarray(0, bytesRead);
    });
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}
