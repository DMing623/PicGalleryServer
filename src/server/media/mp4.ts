// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import fs from "node:fs/promises";

/**
 * MP4(ISOBMFF)顶层 Box 随机读取解析与 HTTP Range 字节范围工具(纯 Node 实现,无项目内依赖,可直接单测)。
 *  - inspectMp4File: 仅在每个顶层 Box 偏移处读取 16 字节头部并跳转,不将视频载入内存(GB 级文件仅读取数十字节)
 *  - parseMp4BoxesFromBuffer: 支持完整 Buffer 或 S3 前缀分片(64KB)快速判断 moov 与 mdat 顺序
 *  - parseByteRange / shouldHonorRange: 严格遵循 RFC 9110 §14.1.2 / §13.1.5
 *  - isOpenEndedRange / clampOpenRange: 在线播放时把浏览器 <video> 的开放式 Range(bytes=start-)裁剪成有界窗口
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

/** 在线播放:拖动进度条(start>0)时单次开放式响应的最大字节数 */
export const SEEK_CHUNK_BYTES = 4 * 1024 * 1024;
/** 在线播放:首段(start=0)开放式响应至少覆盖的字节数 */
export const INITIAL_WINDOW_MIN_BYTES = 4 * 1024 * 1024;
/** 首段窗口在 moov 之后额外多给的字节(覆盖 moov 后紧随的首块音视频交织数据) */
export const INITIAL_WINDOW_TAIL_BYTES = 512 * 1024;
/** moov 位置未知(例如 mkv/webm、未登记布局)时的首段窗口 */
export const INITIAL_WINDOW_UNKNOWN_BYTES = 16 * 1024 * 1024;

/** 是否为开放式单范围 `bytes=start-`(不含 `bytes=-suffix` 与 `bytes=start-end`) */
export function isOpenEndedRange(header: string | null | undefined): boolean {
  return !!header && /^\s*bytes\s*=\s*\d+\s*-\s*$/i.test(header);
}

/**
 * 把开放式范围裁剪为有界窗口,避免一次拖动进度条就推送「剩余整部视频」:
 *  - start=0(起播):窗口 = max(4MiB, moovEnd + 512KiB),确保单次请求就拿到完整 moov 与首块音视频;moovEnd 未知取 16MiB
 *  - start>0(Seek / 续读):窗口 = 4MiB;若 start 仍落在 moov 内,则补足到 moovEnd + 512KiB
 * 浏览器消费完一个窗口后会自动发起下一段 Range(206 合法地返回比请求更短的范围)。
 * 显式闭合范围(bytes=a-b)与 bytes=-N 不应调用本函数。
 */
export function clampOpenRange(range: ByteRange, totalSize: number, moovEnd?: number | null): ByteRange {
  let window: number;
  if (range.start === 0) {
    window = moovEnd && moovEnd > 0 ? Math.max(INITIAL_WINDOW_MIN_BYTES, moovEnd + INITIAL_WINDOW_TAIL_BYTES) : INITIAL_WINDOW_UNKNOWN_BYTES;
  } else {
    window = SEEK_CHUNK_BYTES;
    if (moovEnd && range.start < moovEnd) window = Math.max(window, moovEnd + INITIAL_WINDOW_TAIL_BYTES - range.start);
  }
  const end = Math.min(range.end, totalSize - 1, range.start + window - 1);
  return { start: range.start, end };
}

/**
 * 浏览器 `<video>`/`<audio>` 发起的媒体请求(`Sec-Fetch-Dest: video|audio`)**一定**携带 `Range`
 * (Chrome/Firefox 为 `bytes=0-`,Safari 为 `bytes=0-1`)。若到达应用时没有 `Range`,说明链路上的
 * 反向代理 / CDN 把它剥掉了(典型:Nginx 开启 `proxy_cache`、`proxy_set_header Range ""`、CDN 对非媒体扩展名/可压缩响应回源取全量),
 * 播放会退化成 200 全量下载,拖动进度条无效。HEAD 请求不计(预检不一定带 Range)。
 */
export function isMediaElementMissingRange(
  method: string,
  secFetchDest: string | null | undefined,
  rangeHeader: string | null | undefined,
): boolean {
  if (method !== "GET") return false;
  const dest = (secFetchDest ?? "").toLowerCase();
  if (dest !== "video" && dest !== "audio") return false;
  return !rangeHeader || !rangeHeader.trim();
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
