// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import fs from "node:fs/promises";

/**
 * MP4(ISOBMFF)顶层 Box 随机读取解析与 HTTP Range 字节范围工具(纯 Node 实现,无项目内依赖,可直接单测)。
 *  - inspectMp4File: 仅在每个顶层 Box 偏移处读取 16 字节头部并跳转,不将视频载入内存(GB 级文件仅读取数十字节)
 *  - parseMp4BoxesFromBuffer: 支持完整 Buffer 或 S3 前缀分片(64KB)快速判断 moov 与 mdat 顺序
 *  - parseByteRange / shouldHonorRange: 严格遵循 RFC 9110 §14.1.2 / §13.1.5
 */

export interface ByteRange {
  start: number;
  end: number;
}

/**
 * 解析 HTTP Range 请求头(仅单范围 bytes=start-end / bytes=start- / bytes=-suffix)。
 * @returns
 *  - `null`      未携带 Range 头
 *  - `"invalid"` 语法不合法、单位非 bytes、含多段范围、或范围超出文件大小(应返回 416)
 *  - `{start, end}` 合法闭区间 [start, end]
 */
export function parseByteRange(header: string | null | undefined, size: number): ByteRange | "invalid" | null {
  if (header === null || header === undefined) return null;
  const raw = header.trim();
  if (!raw) return null;
  if (!raw.toLowerCase().startsWith("bytes=")) return "invalid";
  const spec = raw.slice(6).trim();
  if (!spec || spec.includes(",")) return "invalid";
  const m = /^(\d*)-(\d*)$/.exec(spec);
  if (!m || (m[1] === "" && m[2] === "")) return "invalid";
  if (!Number.isSafeInteger(size) || size <= 0) return "invalid";

  if (m[1] === "") {
    // bytes=-suffix(取文件末尾 suffix 字节;suffix=0 不合法)
    const suffix = Number(m[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return "invalid";
    const start = Math.max(0, size - suffix);
    return { start, end: size - 1 };
  }

  const start = Number(m[1]);
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return "invalid";

  if (m[2] === "") {
    // bytes=start-
    return { start, end: size - 1 };
  }

  const rawEnd = Number(m[2]);
  if (!Number.isSafeInteger(rawEnd) || rawEnd < start) return "invalid";
  const end = Math.min(rawEnd, size - 1);
  return { start, end };
}

/**
 * 评估 If-Range 条件请求头(RFC 9110 §13.1.5):
 *  - 未携带 If-Range → true(正常执行 Range 返回 206)
 *  - 携带强 ETag 且与当前 ETag 一致 → true;不一致或弱 ETag → false(忽略 Range,返回 200 完整文件)
 *  - 携带 HTTP-date 且与资源修改时间一致(秒级精度) → true;否则 → false
 */
export function shouldHonorRange(ifRangeHeader: string | null | undefined, etag: string, mtimeMs: number): boolean {
  if (!ifRangeHeader) return true;
  const ir = ifRangeHeader.trim();
  if (!ir) return true;
  if (ir.startsWith("W/")) return false;
  if (ir.startsWith('"')) return ir === etag;
  const parsedMs = Date.parse(ir);
  if (Number.isNaN(parsedMs)) return false;
  const resourceSecMs = Math.floor(mtimeMs / 1000) * 1000;
  const headerSecMs = Math.floor(parsedMs / 1000) * 1000;
  return resourceSecMs === headerSecMs;
}

export interface Mp4BoxInfo {
  type: string;
  offset: number;
  size: number;
  headerSize: number;
}

export interface Mp4Inspection {
  isMp4: boolean;
  valid: boolean;
  /** moov 存在且位于第一个 mdat 之前 */
  fastStart: boolean;
  /** 明确检测到 mdat 位于 moov 之前,需要进行 Fast Start 重封装 */
  needsFastStart: boolean;
  moovOffset: number | null;
  moovSize: number | null;
  mdatOffset: number | null;
  mdatSize: number | null;
  boxes: Mp4BoxInfo[];
  partial?: boolean;
  reason?: string;
}

const NOT_MP4: Mp4Inspection = {
  isMp4: false,
  valid: false,
  fastStart: false,
  needsFastStart: false,
  moovOffset: null,
  moovSize: null,
  mdatOffset: null,
  mdatSize: null,
  boxes: [],
  reason: "not_mp4",
};

const KNOWN_FIRST_BOXES = new Set(["ftyp", "styp", "moov", "mdat", "free", "skip", "wide", "pdin", "uuid", "moof"]);

function isAsciiFourCC(s: string): boolean {
  if (s.length !== 4) return false;
  for (let i = 0; i < 4; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) return false;
  }
  return true;
}

export function isMp4Candidate(filename: string, mime?: string | null): boolean {
  return /\.(mp4|m4v|mov)$/i.test(filename) || /^video\/(mp4|x-m4v|quicktime)$/i.test((mime ?? "").trim());
}

/**
 * 从内存 Buffer(完整文件或前 64KB 头部切片)解析顶层 MP4 Box。
 */
export function parseMp4BoxesFromBuffer(buf: Buffer, totalFileSize?: number): Mp4Inspection {
  if (!buf || buf.length < 8) return NOT_MP4;
  const fileSize = totalFileSize ?? buf.length;
  if (fileSize < 8) return NOT_MP4;

  const boxes: Mp4BoxInfo[] = [];
  let pos = 0;
  let moovOffset: number | null = null;
  let moovSize: number | null = null;
  let mdatOffset: number | null = null;
  let mdatSize: number | null = null;
  let partial = false;
  let corrupt = false;
  let reason: string | undefined;

  while (pos < fileSize) {
    if (pos + 8 > fileSize) {
      corrupt = true;
      reason = "truncated_box_header";
      break;
    }
    if (pos + 8 > buf.length) {
      partial = true;
      break;
    }
    const sz32 = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString("latin1");
    if (!isAsciiFourCC(type)) {
      if (boxes.length === 0) return NOT_MP4;
      corrupt = true;
      reason = "invalid_box_type";
      break;
    }
    if (boxes.length === 0 && !KNOWN_FIRST_BOXES.has(type)) {
      return NOT_MP4;
    }

    let boxSize = sz32;
    let headerSize = 8;
    if (sz32 === 1) {
      if (pos + 16 > fileSize) {
        corrupt = true;
        reason = "truncated_largesize_header";
        break;
      }
      if (pos + 16 > buf.length) {
        partial = true;
        break;
      }
      const big = buf.readBigUInt64BE(pos + 8);
      if (big < BigInt(16) || big > BigInt(Number.MAX_SAFE_INTEGER)) {
        corrupt = true;
        reason = "invalid_largesize";
        break;
      }
      boxSize = Number(big);
      headerSize = 16;
    } else if (sz32 === 0) {
      boxSize = fileSize - pos;
    } else if (sz32 < 8) {
      corrupt = true;
      reason = "box_size_too_small";
      break;
    }

    if (pos + boxSize > fileSize) {
      corrupt = true;
      reason = "box_exceeds_file_size";
      break;
    }

    boxes.push({ type, offset: pos, size: boxSize, headerSize });
    if (type === "moov" && moovOffset === null) {
      moovOffset = pos;
      moovSize = boxSize;
    } else if (type === "mdat" && mdatOffset === null) {
      mdatOffset = pos;
      mdatSize = boxSize;
    }

    pos += boxSize;
  }

  const isMp4 = boxes.some((b) => KNOWN_FIRST_BOXES.has(b.type));
  if (!isMp4) return NOT_MP4;

  // 在前缀分片模式下:
  //  - 若已读到 moov 且 (尚未出现 mdat 或 moovOffset < mdatOffset),即可确定 moov 在 mdat 之前(fastStart=true)
  //  - 若已读到 mdat 且 moov 尚未出现(mdat 跨出分片边界),即可确定 mdat 在 moov 之前(needsFastStart=true)
  if (partial && !corrupt) {
    if (moovOffset !== null && (mdatOffset === null || moovOffset < mdatOffset)) {
      return {
        isMp4: true,
        valid: true,
        fastStart: true,
        needsFastStart: false,
        moovOffset,
        moovSize,
        mdatOffset,
        mdatSize,
        boxes,
        partial: true,
      };
    }
    if (mdatOffset !== null && moovOffset === null) {
      return {
        isMp4: true,
        valid: true,
        fastStart: false,
        needsFastStart: true,
        moovOffset: null,
        moovSize: null,
        mdatOffset,
        mdatSize,
        boxes,
        partial: true,
      };
    }
  }

  const valid = !corrupt && moovOffset !== null && mdatOffset !== null;
  const fastStart = valid && moovOffset! < mdatOffset!;
  const needsFastStart = valid && mdatOffset! < moovOffset!;

  return {
    isMp4: true,
    valid,
    fastStart,
    needsFastStart,
    moovOffset,
    moovSize,
    mdatOffset,
    mdatSize,
    boxes,
    partial,
    reason: valid ? undefined : reason ?? (moovOffset === null ? "missing_moov" : "missing_mdat"),
  };
}

/**
 * 轻量随机读取磁盘 MP4 文件的顶层 Box 列表:
 * 每个顶层 Box 只读取 16 字节头部并按 boxSize 跳转,不将视频内容读入内存。
 */
export async function inspectMp4File(filePath: string): Promise<Mp4Inspection> {
  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(filePath, "r");
    const st = await fh.stat();
    if (!st.isFile() || st.size < 8) return NOT_MP4;

    const boxes: Mp4BoxInfo[] = [];
    const buf = Buffer.alloc(16);
    let pos = 0;
    let moovOffset: number | null = null;
    let moovSize: number | null = null;
    let mdatOffset: number | null = null;
    let mdatSize: number | null = null;
    let maxBoxes = 4096;

    while (pos < st.size && maxBoxes-- > 0) {
      if (pos + 8 > st.size) {
        return {
          isMp4: boxes.length > 0,
          valid: false,
          fastStart: false,
          needsFastStart: false,
          moovOffset,
          moovSize,
          mdatOffset,
          mdatSize,
          boxes,
          reason: "truncated_box_header",
        };
      }
      const { bytesRead } = await fh.read(buf, 0, 16, pos);
      if (bytesRead < 8) {
        return {
          isMp4: boxes.length > 0,
          valid: false,
          fastStart: false,
          needsFastStart: false,
          moovOffset,
          moovSize,
          mdatOffset,
          mdatSize,
          boxes,
          reason: "unexpected_eof",
        };
      }
      const sz32 = buf.readUInt32BE(0);
      const type = buf.subarray(4, 8).toString("latin1");
      if (!isAsciiFourCC(type)) {
        if (boxes.length === 0) return NOT_MP4;
        return {
          isMp4: true,
          valid: false,
          fastStart: false,
          needsFastStart: false,
          moovOffset,
          moovSize,
          mdatOffset,
          mdatSize,
          boxes,
          reason: "invalid_box_type",
        };
      }
      if (boxes.length === 0 && !KNOWN_FIRST_BOXES.has(type)) {
        return NOT_MP4;
      }

      let boxSize = sz32;
      let headerSize = 8;
      if (sz32 === 1) {
        if (bytesRead < 16) {
          return {
            isMp4: true,
            valid: false,
            fastStart: false,
            needsFastStart: false,
            moovOffset,
            moovSize,
            mdatOffset,
            mdatSize,
            boxes,
            reason: "truncated_largesize_header",
          };
        }
        const big = buf.readBigUInt64BE(8);
        if (big < BigInt(16) || big > BigInt(Number.MAX_SAFE_INTEGER)) {
          return {
            isMp4: true,
            valid: false,
            fastStart: false,
            needsFastStart: false,
            moovOffset,
            moovSize,
            mdatOffset,
            mdatSize,
            boxes,
            reason: "invalid_largesize",
          };
        }
        boxSize = Number(big);
        headerSize = 16;
      } else if (sz32 === 0) {
        boxSize = st.size - pos;
      } else if (sz32 < 8) {
        return {
          isMp4: true,
          valid: false,
          fastStart: false,
          needsFastStart: false,
          moovOffset,
          moovSize,
          mdatOffset,
          mdatSize,
          boxes,
          reason: "box_size_too_small",
        };
      }

      if (pos + boxSize > st.size) {
        return {
          isMp4: true,
          valid: false,
          fastStart: false,
          needsFastStart: false,
          moovOffset,
          moovSize,
          mdatOffset,
          mdatSize,
          boxes,
          reason: "box_exceeds_file_size",
        };
      }

      boxes.push({ type, offset: pos, size: boxSize, headerSize });
      if (type === "moov" && moovOffset === null) {
        moovOffset = pos;
        moovSize = boxSize;
      } else if (type === "mdat" && mdatOffset === null) {
        mdatOffset = pos;
        mdatSize = boxSize;
      }

      pos += boxSize;
    }

    const isMp4 = boxes.some((b) => KNOWN_FIRST_BOXES.has(b.type));
    if (!isMp4) return NOT_MP4;
    const valid = moovOffset !== null && mdatOffset !== null && pos === st.size;
    const fastStart = valid && moovOffset! < mdatOffset!;
    const needsFastStart = valid && mdatOffset! < moovOffset!;

    return {
      isMp4: true,
      valid,
      fastStart,
      needsFastStart,
      moovOffset,
      moovSize,
      mdatOffset,
      mdatSize,
      boxes,
      reason: valid ? undefined : moovOffset === null ? "missing_moov" : mdatOffset === null ? "missing_mdat" : "incomplete_boxes",
    };
  } catch {
    return NOT_MP4;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}
