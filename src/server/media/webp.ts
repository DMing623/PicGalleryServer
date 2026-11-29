// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import fs from "node:fs/promises";

/**
 * WebP 容器(RIFF/WEBP)轻量解析与动图识别(纯 Node 实现,无项目内依赖,可直接单测)。
 *  - 精确区分静态 WebP(单帧 VP8 / VP8L / VP8X 单帧)与动态 WebP(VP8X 动画标志 + ANMF 多帧 > 1)
 *  - 文件探测采用随机偏移读取各块 24 字节头部,不整文件读入内存、不触发 libvips mmap(避免 ext 挂载目录截断引发 SIGBUS)
 *  - 同时校验 RIFF 与各块边界完整性,识别截断或损坏的 WebP
 */

export interface WebpInfo {
  isWebp: boolean;
  valid: boolean;
  /** 是否为多帧动态 WebP(valid && pages > 1) */
  animated: boolean;
  width: number;
  height: number;
  /** 帧数(静态 WebP 为 1) */
  pages: number;
  /** 循环次数(0 表示无限循环) */
  loop: number;
  /** 每帧延迟毫秒数 */
  delays: number[];
  hasAlpha: boolean;
  /** 仅读取了头部缓冲区、尚未遍历完所有 ANMF 块时为 true */
  partial?: boolean;
  reason?: string;
}

const NOT_WEBP: WebpInfo = {
  isWebp: false,
  valid: false,
  animated: false,
  width: 0,
  height: 0,
  pages: 0,
  loop: 0,
  delays: [],
  hasAlpha: false,
  reason: "not_webp",
};

export function isWebpCandidate(filename: string, mime?: string | null): boolean {
  return /\.webp$/i.test(filename) || (mime ?? "").toLowerCase() === "image/webp";
}

function readUInt24LE(buf: Buffer, offset: number): number {
  return buf[offset] | (buf[offset + 1] << 8) | (buf[offset + 2] << 16);
}

/**
 * 从内存 Buffer 解析 WebP 结构。
 * @param buf 文件完整 Buffer 或头部切片
 * @param totalFileSize 已知文件总字节数(当 buf 仅为头部切片时传入)
 */
export function parseWebpBuffer(buf: Buffer, totalFileSize?: number): WebpInfo {
  if (!buf || buf.length < 20) return NOT_WEBP;
  if (buf.subarray(0, 4).toString("ascii") !== "RIFF" || buf.subarray(8, 12).toString("ascii") !== "WEBP") {
    return NOT_WEBP;
  }

  const riffSize = buf.readUInt32LE(4);
  const riffEnd = riffSize + 8;
  const fileSize = totalFileSize ?? buf.length;
  if (fileSize < 20 || riffSize < 12) {
    return { ...NOT_WEBP, isWebp: true, reason: "invalid_riff_size" };
  }
  const truncatedRiff = riffEnd > fileSize;

  const firstTag = buf.subarray(12, 16).toString("ascii");
  const firstSize = buf.readUInt32LE(16);

  if (firstTag === "VP8 ") {
    if (buf.length < 30 || firstSize < 10) {
      return { ...NOT_WEBP, isWebp: true, reason: "truncated_vp8_header" };
    }
    const keyframe = (buf[20] & 0x01) === 0;
    const startCodeOk = buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a;
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    const valid = keyframe && startCodeOk && width > 0 && height > 0 && !truncatedRiff && 20 + firstSize <= riffEnd && 20 + firstSize <= fileSize;
    return {
      isWebp: true,
      valid,
      animated: false,
      width,
      height,
      pages: valid ? 1 : 0,
      loop: 0,
      delays: [],
      hasAlpha: false,
      reason: valid ? undefined : "corrupt_vp8",
    };
  }

  if (firstTag === "VP8L") {
    if (buf.length < 25 || firstSize < 5) {
      return { ...NOT_WEBP, isWebp: true, reason: "truncated_vp8l_header" };
    }
    const sigOk = buf[20] === 0x2f;
    const bits = buf.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    const hasAlpha = Boolean((bits >>> 28) & 0x01);
    const valid = sigOk && width > 0 && height > 0 && !truncatedRiff && 20 + firstSize <= riffEnd && 20 + firstSize <= fileSize;
    return {
      isWebp: true,
      valid,
      animated: false,
      width,
      height,
      pages: valid ? 1 : 0,
      loop: 0,
      delays: [],
      hasAlpha,
      reason: valid ? undefined : "corrupt_vp8l",
    };
  }

  if (firstTag === "VP8X") {
    if (buf.length < 30 || firstSize !== 10) {
      return { ...NOT_WEBP, isWebp: true, reason: "invalid_vp8x_header" };
    }
    const flags = buf[20];
    const animFlag = (flags & 0x02) !== 0;
    let hasAlpha = (flags & 0x10) !== 0;
    const width = readUInt24LE(buf, 24) + 1;
    const height = readUInt24LE(buf, 27) + 1;
    if (width <= 0 || height <= 0) {
      return { ...NOT_WEBP, isWebp: true, reason: "invalid_vp8x_dims" };
    }
    if (!animFlag) {
      if (truncatedRiff || fileSize < 38 || riffEnd < 38) {
        return {
          isWebp: true,
          valid: false,
          animated: false,
          width,
          height,
          pages: 0,
          loop: 0,
          delays: [],
          hasAlpha,
          reason: "truncated_vp8x",
        };
      }
      // 若传入了完整或较大 Buffer,进一步校验 VP8X 后续块边界并确认存在 VP8/VP8L 图像块
      let pos = 30;
      let hasBitstream = false;
      let partialStatic = false;
      const staticEnd = Math.min(fileSize, riffEnd);
      while (pos < staticEnd) {
        if (pos + 8 > buf.length) {
          if (buf.length < fileSize) partialStatic = true;
          else return { isWebp: true, valid: false, animated: false, width, height, pages: 0, loop: 0, delays: [], hasAlpha, reason: "truncated_vp8x_chunk" };
          break;
        }
        const tag = buf.subarray(pos, pos + 4).toString("ascii");
        const sz = buf.readUInt32LE(pos + 4);
        const payload = pos + 8;
        if (payload + sz > riffEnd || payload + sz > fileSize) {
          return { isWebp: true, valid: false, animated: false, width, height, pages: 0, loop: 0, delays: [], hasAlpha, reason: "truncated_vp8x_payload" };
        }
        if (tag === "VP8 " || tag === "VP8L") hasBitstream = true;
        else if (tag === "ALPH") hasAlpha = true;
        pos = payload + sz + (sz & 1);
      }
      const valid = partialStatic || hasBitstream;
      return {
        isWebp: true,
        valid,
        animated: false,
        width,
        height,
        pages: valid ? 1 : 0,
        loop: 0,
        delays: [],
        hasAlpha,
        reason: valid ? undefined : "missing_vp8x_bitstream",
      };
    }

    let pos = 12 + 8 + firstSize + (firstSize & 1);
    let loop = 0;
    let pages = 0;
    const delays: number[] = [];
    let corrupt = truncatedRiff;
    let partial = false;
    const targetEnd = Math.min(fileSize, riffEnd);

    while (pos < targetEnd) {
      if (pos + 8 > buf.length) {
        if (buf.length < fileSize) partial = true;
        else corrupt = true;
        break;
      }
      const tag = buf.subarray(pos, pos + 4).toString("ascii");
      const sz = buf.readUInt32LE(pos + 4);
      const payload = pos + 8;
      const nextPos = payload + sz + (sz & 1);
      if (payload + sz > riffEnd || payload + sz > fileSize) {
        corrupt = true;
        break;
      }
      if (tag === "ANIM") {
        if (sz < 6) {
          corrupt = true;
          break;
        }
        if (payload + 6 <= buf.length) {
          loop = buf.readUInt16LE(payload + 4);
        } else if (buf.length < fileSize) {
          partial = true;
          break;
        }
      } else if (tag === "ANMF") {
        if (sz < 16) {
          corrupt = true;
          break;
        }
        if (payload + 16 <= buf.length) {
          pages++;
          delays.push(readUInt24LE(buf, payload + 12));
          if (!hasAlpha && payload + 20 <= buf.length) {
            const subTag = buf.subarray(payload + 16, payload + 20).toString("ascii");
            if (subTag === "ALPH") hasAlpha = true;
          }
        } else if (buf.length < fileSize) {
          partial = true;
          break;
        } else {
          corrupt = true;
          break;
        }
      }
      pos = nextPos;
    }

    if (corrupt || (!partial && pages === 0)) {
      return {
        isWebp: true,
        valid: false,
        animated: false,
        width,
        height,
        pages,
        loop,
        delays,
        hasAlpha,
        reason: "corrupt_animated_webp",
      };
    }

    return {
      isWebp: true,
      valid: true,
      animated: partial ? true : pages > 1,
      width,
      height,
      pages: partial && pages < 2 ? 2 : pages,
      loop,
      delays,
      hasAlpha,
      partial,
    };
  }

  return { ...NOT_WEBP, isWebp: true, reason: "unknown_webp_chunk" };
}

/**
 * 轻量探测磁盘上的 WebP 文件:
 *  - 先读前 32 字节判断是否为 WebP 及是否带 VP8X 动画标志;
 *  - 若为静态 WebP,32 字节即完成全部探测;
 *  - 若为 VP8X 动画 WebP,仅按块偏移读取每个块头的 24 字节,遍历统计全部 ANMF 帧数、延迟与循环次数,不将整文件载入内存。
 */
export async function probeWebpFile(filePath: string): Promise<WebpInfo> {
  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(filePath, "r");
    const st = await fh.stat();
    if (!st.isFile() || st.size < 20) return NOT_WEBP;

    const head = Buffer.alloc(32);
    const { bytesRead } = await fh.read(head, 0, 32, 0);
    const initial = parseWebpBuffer(head.subarray(0, bytesRead), st.size);
    if (!initial.isWebp) return NOT_WEBP;
    if (!initial.partial) return initial;

    const riffSize = head.readUInt32LE(4);
    const riffEnd = riffSize + 8;
    if (riffEnd > st.size) {
      return { ...initial, valid: false, animated: false, partial: false, reason: "truncated_riff" };
    }

    let pos = 30;
    let loop = 0;
    let pages = 0;
    let hasAlpha = initial.hasAlpha;
    const delays: number[] = [];
    const chunkBuf = Buffer.alloc(28);
    let maxIterations = 20_000;

    while (pos < riffEnd && maxIterations-- > 0) {
      if (pos + 8 > riffEnd) {
        return { ...initial, valid: false, animated: false, partial: false, reason: "truncated_chunk_header" };
      }
      const { bytesRead: n } = await fh.read(chunkBuf, 0, 28, pos);
      if (n < 8) {
        return { ...initial, valid: false, animated: false, partial: false, reason: "unexpected_eof" };
      }
      const tag = chunkBuf.subarray(0, 4).toString("ascii");
      const sz = chunkBuf.readUInt32LE(4);
      const payload = pos + 8;
      if (payload + sz > riffEnd || payload + sz > st.size) {
        return { ...initial, valid: false, animated: false, partial: false, reason: "truncated_chunk_payload" };
      }
      if (tag === "ANIM") {
        if (sz < 6 || n < 14) {
          return { ...initial, valid: false, animated: false, partial: false, reason: "invalid_anim_chunk" };
        }
        loop = chunkBuf.readUInt16LE(12);
      } else if (tag === "ANMF") {
        if (sz < 16 || n < 24) {
          return { ...initial, valid: false, animated: false, partial: false, reason: "invalid_anmf_chunk" };
        }
        pages++;
        delays.push(readUInt24LE(chunkBuf, 20));
        if (!hasAlpha && n >= 28) {
          const subTag = chunkBuf.subarray(24, 28).toString("ascii");
          if (subTag === "ALPH") hasAlpha = true;
        }
      }
      pos = payload + sz + (sz & 1);
    }

    if (pos < riffEnd) {
      return { ...initial, valid: false, animated: false, partial: false, pages, reason: "too_many_chunks" };
    }
    if (pages <= 0) {
      return { ...initial, valid: false, animated: false, partial: false, pages: 0, reason: "no_anmf_frames" };
    }

    return {
      isWebp: true,
      valid: true,
      animated: pages > 1,
      width: initial.width,
      height: initial.height,
      pages,
      loop,
      delays,
      hasAlpha,
    };
  } catch {
    return NOT_WEBP;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

/**
 * 从尾部截断或损坏的 WebP 文件/Buffer 中抢救首个完整帧:
 * libwebp 在 RIFF 声明长度大于实际文件长度或尾部 ANMF 块截断时会直接报错拒绝解码,
 * 此函数扫描前序合法块直至拿到第一个完整的 ANMF / VP8 / VP8L 帧块,并重写 RIFF 长度头生成合法单帧 WebP Buffer。
 */
export async function salvageWebpFirstFrame(input: string | Buffer): Promise<Buffer | null> {
  try {
    const buf = typeof input === "string" ? await fs.readFile(input) : input;
    if (!buf || buf.length < 30) return null;
    if (buf.subarray(0, 4).toString("ascii") !== "RIFF" || buf.subarray(8, 12).toString("ascii") !== "WEBP") {
      return null;
    }
    let pos = 12;
    const chunks: Buffer[] = [Buffer.from("WEBP", "ascii")];
    let hasFrame = false;
    while (pos + 8 <= buf.length) {
      const tag = buf.subarray(pos, pos + 4).toString("ascii");
      const sz = buf.readUInt32LE(pos + 4);
      const payloadEnd = pos + 8 + sz;
      if (payloadEnd > buf.length) break;
      const chunkBuf = buf.subarray(pos, payloadEnd);
      const pad = sz & 1 ? Buffer.from([0]) : Buffer.alloc(0);
      chunks.push(chunkBuf, pad);
      if (tag === "ANMF" || tag === "VP8 " || tag === "VP8L") {
        hasFrame = true;
        break;
      }
      pos = payloadEnd + (sz & 1);
    }
    if (!hasFrame) return null;
    const body = Buffer.concat(chunks);
    const riffHead = Buffer.alloc(8);
    riffHead.write("RIFF", 0, 4, "ascii");
    riffHead.writeUInt32LE(body.length, 4);
    return Buffer.concat([riffHead, body]);
  } catch {
    return null;
  }
}
