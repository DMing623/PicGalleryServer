// SPDX-License-Identifier: MIT
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import { Readable } from "node:stream";
import { can, verifyStreamToken, type AuthUser } from "./auth";
import { config } from "./config";
import { ApiError, E } from "./http";
import { verifyKey } from "./keys";
import { fetchRemoteDerived } from "./storage/derived-remote";
import { derivedPath, type Variant } from "./media/derive";
import { resolveCompatFile, type CompatKind } from "./media/compat";
import { invalidateVideoCache, resolveVideoPlaybackSource, videoVersionOf, type ResolvedVideoSource } from "./media/faststart";
import { clampOpenRange, isOpenEndedRange, parseByteRange, shouldHonorRange } from "./media/mp4";
import { noteStreamRequest } from "./media/playback";
import { canSee } from "./media/service";
import { count, overLimit } from "./rate";
import { clientIp } from "./router";
import { driverFor } from "./storage";
import { db } from "@/db";
import { media } from "@/db/schema";
import { eq } from "drizzle-orm";

/**
 * 文件输出与原文件保护:
 *  thumb / preview : 派生图(webp),按相册可见性放行
 *  file (/f/:id)   : 带有效 ?key= 或登录用户具备 original 权限 → 原文件;否则 → 预览图(视频为封面图)
 *  stream          : 视频在线播放。需要原文件授权,或 [可见 + 短时播放令牌 + 浏览器 <video> 请求特征]
 */

/** 文件读取流水位:64KB,避免 Node 默认流瞬间预读过多数据块 */
const STREAM_HWM = 64 * 1024;

const PLACEHOLDER = Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="320"><rect width="480" height="320" fill="#d9d4c5"/><text x="240" y="165" fill="#83827d" font-size="20" text-anchor="middle" font-family="sans-serif">processing…</text></svg>`,
);

/**
 * 将 Node Readable 包装为 Web ReadableStream:
 *  - 拉模式(pull-driven)背压:源流先暂停,仅在消费者 pull 时恢复读取,队列满(desiredSize <= 0)立即暂停;
 *    客户端暂停播放或慢速消费时服务端不会预读/堆积整部视频
 *  - 客户端断开连接(AbortSignal)或取消流(cancel)时立即 destroy 底层文件句柄 / WebDAV HTTP 流
 */
function toWeb(stream: Readable, signal?: AbortSignal): ReadableStream {
  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (!stream.destroyed) stream.destroy();
  };
  if (signal) {
    if (signal.aborted) {
      cleanup();
    } else {
      signal.addEventListener("abort", cleanup, { once: true });
      stream.once("close", () => signal.removeEventListener("abort", cleanup));
    }
  }
  // 拉模式:先暂停,由 pull() 按消费速率恢复读取(on("data") 不会自动恢复已显式暂停的流)
  stream.pause();
  return new ReadableStream({
    start(controller) {
      stream.on("data", (chunk: Buffer | Uint8Array) => {
        if (closed) return;
        try {
          controller.enqueue(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
          if (controller.desiredSize !== null && controller.desiredSize <= 0) {
            stream.pause();
          }
        } catch {
          cleanup();
        }
      });
      stream.once("end", () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          /* ignore */
        }
      });
      stream.once("error", (err) => {
        if (closed || signal?.aborted) return;
        closed = true;
        try {
          controller.error(err);
        } catch {
          /* ignore */
        }
      });
      stream.once("close", () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          /* ignore */
        }
      });
    },
    pull() {
      if (!closed && stream.isPaused()) {
        stream.resume();
      }
    },
    cancel() {
      cleanup();
    },
  });
}

/**
 * patched 模式的输出流:[moov.offset, moov.offset+moov.size) 区间取内存里修补后的 moov,
 * 其余区间经存储驱动零拷贝直读原文件;客户端断开(流被 destroy)时立即关闭底层句柄。
 */
function patchedStream(
  driver: Awaited<ReturnType<typeof driverFor>>,
  storageKey: string,
  moov: { offset: number; size: number; buf: Buffer },
  range: { start: number; end: number },
  totalSize: number,
): Readable {
  const moovEnd = moov.offset + moov.size;
  async function* gen() {
    let pos = range.start;
    while (pos <= range.end) {
      if (pos >= moov.offset && pos < moovEnd) {
        const to = Math.min(range.end, moovEnd - 1);
        yield moov.buf.subarray(pos - moov.offset, to - moov.offset + 1);
        pos = to + 1;
        continue;
      }
      const segEnd = pos < moov.offset ? Math.min(range.end, moov.offset - 1) : range.end;
      const out = await driver.open(storageKey, { start: pos, end: segEnd }, totalSize);
      try {
        for await (const chunk of out.stream) yield chunk;
      } finally {
        if (!out.stream.destroyed) out.stream.destroy();
      }
      pos = segEnd + 1;
    }
  }
  return Readable.from(gen(), { objectMode: false });
}

const cd = (name: string, attach: boolean) =>
  `${attach ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(name).replace(/['()]/g, escape)}`;

async function serveDerived(req: Request, id: string, variant: Variant, filename: string, publicCache: boolean, inlineName?: string) {
  const p = derivedPath(id, variant);
  const st = await fs.stat(p).catch(() => null);
  if (!st) {
    // 派生图可能放在 WebDAV 上(挂载时选择):本地没有就去云端取
    const remote = await fetchRemoteDerived(id, variant);
    if (remote) {
      const etag = `"${id}-${variant}-r${remote.mtimeMs.toString(36)}-${remote.buf.length}"`;
      const h: Record<string, string> = {
        etag, "content-type": "image/webp", "cache-control": publicCache ? "public, max-age=300" : "private, max-age=300",
        "x-content-type-options": "nosniff", "x-robots-tag": "noindex, noimageindex", "referrer-policy": "no-referrer", "x-pgs-derived": "webdav",
      };
      if (inlineName) h["content-disposition"] = cd(inlineName, false);
      if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: h });
      h["content-length"] = String(remote.buf.length);
      return new Response(req.method === "HEAD" ? null : new Uint8Array(remote.buf), { headers: h });
    }
    // P3:占位图带弱 ETag + 1 秒缓存,轮询可拿 304
    const ph = { etag: `W/"ph-${id}-${variant}"`, "content-type": "image/svg+xml", "cache-control": "private, max-age=1", "x-pgs-state": "processing" };
    if (req.headers.get("if-none-match") === ph.etag) return new Response(null, { status: 304, headers: ph });
    return new Response(req.method === "HEAD" ? null : new Uint8Array(PLACEHOLDER), { headers: ph });
  }
  const etag = `"${id}-${variant}-${st.mtimeMs.toString(36)}-${st.size}"`;
  const lastModified = new Date(Math.floor(st.mtimeMs / 1000) * 1000).toUTCString();
  const headers: Record<string, string> = {
    etag,
    "last-modified": lastModified,
    "content-type": "image/webp",
    // 5 分钟:内容变化后很快失效,同时保留 ETag/304 回源校验
    "cache-control": publicCache ? "public, max-age=300" : "private, max-age=300",
    "x-content-type-options": "nosniff",
    // 自托管相册不应被搜索引擎索引
    "x-robots-tag": "noindex, noimageindex",
    "referrer-policy": "no-referrer",
  };
  if (inlineName) headers["content-disposition"] = cd(inlineName, false);
  void filename;
  if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
  headers["content-length"] = String(st.size);
  if (req.method === "HEAD") return new Response(null, { status: 200, headers });
  return new Response(toWeb(createReadStream(p, { highWaterMark: STREAM_HWM }), req.signal), { headers });
}

interface FileRow {
  id: string;
  kind: string;
  size: number;
  hash: string | null;
  storage: string;
  storageKey: string;
  mime: string;
  filename: string;
}

async function serveOriginal(req: Request, row: FileRow, attach: boolean, useFastStart = false, compat?: CompatKind) {
  const driver = await driverFor(row.storage);
  const info = await driver.stat(row.storageKey);
  if (!info) {
    if (row.kind === "video") await invalidateVideoCache(row.id);
    throw E.notFound("原文件不存在或已被移除");
  }

  // 网页视频在线播放(/media/:id/stream)自动使用 MP4 Fast Start 派生文件(moov 位于 mdat 前);
  // 原文件接口(/f/:id?key= 与 /media/:id/file)始终返回未经修改的原始文件字节
  let resolved: ResolvedVideoSource;
  if (row.kind === "video" && useFastStart && compat) {
    // 兼容播放(?v=remux|h264):浏览器无法直接解码的视频已被后台转成 MP4 派生文件;未就绪返回 409,客户端按 /playback 状态轮询
    const hit = await resolveCompatFile(row, info, compat);
    if (!hit) {
      throw new ApiError(409, "compat_not_ready", "兼容播放格式尚未生成,请先通过 /media/:id/playback?prepare=1 准备", { "retry-after": "3", "cache-control": "no-store" });
    }
    resolved = {
      kind: "derived",
      filePath: hit.entry.file,
      size: hit.entry.size,
      mtimeMs: hit.entry.createdAt,
      ver: hit.ver,
      fastStart: compat === "remux" ? "compat-remux" : "compat-h264",
      moovEnd: hit.entry.moovEnd,
      tag: compat === "remux" ? "c-remux" : "c-h264",
    };
  } else
    resolved =
    row.kind === "video" && useFastStart
      ? await resolveVideoPlaybackSource(row, info)
      : {
          kind: "original",
          size: info.size,
          mtimeMs: info.mtimeMs,
          ver: videoVersionOf(row, info),
          fastStart: "not-mp4",
        };

  // 播放源一致性:浏览器已按「原文件」解析了 moov 并带 If-Range: "<id>-orig-…" 续传时,即使后台派生文件/修补结果刚好就绪,
  // 本次仍继续用原文件响应 206(原文件始终可用),避免 ETag 不匹配退化成 200 全量下载,
  // 也避免在同一次 <video> 会话中途混用原文件与派生文件的 stco 偏移。
  if (row.kind === "video" && useFastStart && !compat && resolved.kind !== "original") {
    const ir = req.headers.get("if-range")?.trim();
    if (ir && ir === `"${row.id}-orig-${resolved.ver}-${info.size}"`) {
      resolved = {
        kind: "original",
        size: info.size,
        mtimeMs: info.mtimeMs,
        ver: resolved.ver,
        fastStart: resolved.fastStart,
        moovEnd: resolved.moov ? resolved.moov.offset + resolved.moov.size : resolved.moovEnd,
      };
    }
  }

  const totalSize = resolved.size;
  const mtimeMs = resolved.mtimeMs;
  const etag = `"${row.id}-${resolved.tag ?? (resolved.kind === "derived" ? "fs" : resolved.kind === "patched" ? "mp" : "orig")}-${resolved.ver}-${totalSize}"`;
  const lastModified = new Date(Math.floor(mtimeMs / 1000) * 1000).toUTCString();

  const headers: Record<string, string> = {
    "content-type": resolved.kind === "derived" ? "video/mp4" : row.mime,
    "accept-ranges": "bytes",
    "content-disposition": cd(compat ? row.filename.replace(/\.[^.]+$/, "") + ".mp4" : row.filename, attach),
    // 在线播放流允许浏览器私有缓存(启用 HTTP 206 稀疏范围缓存,来回拖动进度条不重复下载;共享 CDN 不得缓存);
    // 原文件接口(/f、/file)保持 no-store。no-transform 禁止中间代理压缩或改写字节流,保证 Range 与字节 1:1 对应
    "cache-control": useFastStart ? "private, max-age=3600, no-transform" : "private, no-store, no-transform",
    // 禁止 Nginx/OpenResty 等反代在后台全速预读整部大视频
    "x-accel-buffering": "no",
    etag,
    "last-modified": lastModified,
    "x-content-type-options": "nosniff",
    "x-robots-tag": "noindex, noimageindex",
    "referrer-policy": "no-referrer",
  };
  if (row.kind === "video") {
    headers["x-pgs-faststart"] = useFastStart ? resolved.fastStart : "original";
  }
  // 自检:浏览器 <video> 请求却没有 Range → 上游代理/CDN 吞了 Range(响应头 x-pgs-range: missing 便于在 DevTools 直接看到)
  if (useFastStart && noteStreamRequest(req)) headers["x-pgs-range"] = "missing";

  const rangeHeader = req.headers.get("range");
  if (req.headers.get("if-none-match") === etag) {
    return new Response(null, { status: 304, headers });
  }

  const honorRange = shouldHonorRange(req.headers.get("if-range"), etag, mtimeMs);
  let range = rangeHeader && honorRange ? parseByteRange(rangeHeader, totalSize) : null;
  if (range === "invalid") {
    return new Response(null, {
      status: 416,
      headers: {
        ...headers,
        "content-range": `bytes */${totalSize}`,
        "content-length": "0",
      },
    });
  }

  // 在线播放:浏览器 <video> 几乎只发开放式 Range(bytes=start-)。若原样返回「剩余整个文件」,
  // 拖动进度条时旧连接会继续灌入大量数据(Scrubbing 风暴 / 大文件下行流量激增)。
  // 起播段按 moov 扩窗,Seek 段钳制为 4MiB;显式闭合范围与 bytes=-N 严格按请求返回;原文件下载接口不裁剪。
  if (range && row.kind === "video" && useFastStart && isOpenEndedRange(rangeHeader)) {
    const moovEnd = resolved.moov ? resolved.moov.offset + resolved.moov.size : resolved.moovEnd;
    range = clampOpenRange(range, totalSize, moovEnd);
  }

  if (range) {
    headers["content-range"] = `bytes ${range.start}-${range.end}/${totalSize}`;
    headers["content-length"] = String(range.end - range.start + 1);
    if (req.method === "HEAD") {
      return new Response(null, { status: 206, headers });
    }
    if (resolved.kind === "derived" && resolved.filePath) {
      const stream = createReadStream(resolved.filePath, { start: range.start, end: range.end, highWaterMark: STREAM_HWM });
      return new Response(toWeb(stream, req.signal), { status: 206, headers });
    }
    if (resolved.kind === "patched" && resolved.moov) {
      return new Response(toWeb(patchedStream(driver, row.storageKey, resolved.moov, range, totalSize), req.signal), { status: 206, headers });
    }
    const out = await driver.open(row.storageKey, range, totalSize);
    return new Response(toWeb(out.stream, req.signal), { status: 206, headers });
  }

  headers["content-length"] = String(totalSize);
  if (req.method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }
  if (resolved.kind === "derived" && resolved.filePath) {
    const stream =
      totalSize === 0
        ? createReadStream(resolved.filePath, { start: 0, end: -1 })
        : createReadStream(resolved.filePath, { highWaterMark: STREAM_HWM });
    return new Response(toWeb(stream, req.signal), { status: 200, headers });
  }
  if (resolved.kind === "patched" && resolved.moov && totalSize > 0) {
    const whole = { start: 0, end: totalSize - 1 };
    return new Response(toWeb(patchedStream(driver, row.storageKey, resolved.moov, whole, totalSize), req.signal), { status: 200, headers });
  }
  const out = await driver.open(row.storageKey, undefined, totalSize);
  return new Response(toWeb(out.stream, req.signal), { status: 200, headers });
}

function looksLikeMediaElement(req: Request): boolean {
  const dest = req.headers.get("sec-fetch-dest");
  if (dest) return dest === "video" || dest === "audio";
  const ref = req.headers.get("referer");
  const host = req.headers.get("host");
  try {
    return !!ref && !!host && new URL(ref).host === host;
  } catch {
    return false;
  }
}

/** 文件输出只需要这几列:避免每次缩略图请求都 select 整行(含大 jsonb meta),*/
const FILE_COLS = {
  id: media.id,
  albumId: media.albumId,
  kind: media.kind,
  size: media.size,
  hash: media.hash,
  mime: media.mime,
  filename: media.filename,
  storage: media.storage,
  storageKey: media.storageKey,
  missingAt: media.missingAt,
};

export async function serveMedia(
  req: Request,
  id: string,
  variant: "thumb" | "preview" | "file" | "stream",
  user: AuthUser | null,
  /** shareOk:调用方(在线分享接口)已确认该文件在分享范围内 → 跳过相册可见性;只用于 thumb / preview / stream,绝不用于原文件 */
  opts: { shareOk?: boolean; shareDownload?: boolean } = {},
): Promise<Response> {
  const url = new URL(req.url);
  if (id.includes("\u0000")) throw E.notFound("文件不存在");
  const [row] = await db.select(FILE_COLS).from(media).where(eq(media.id, id)).limit(1);
  // 分享下载的 ?key= 是分享级密钥,已由分享接口校验,这里不能再当全局密钥处理
  const key = opts.shareDownload ? null : url.searchParams.get("key");
  if (!row || row.missingAt) {
    // 带了密钥时,「不存在」与「密钥不适用」对外表现一致(403),避免借错误密钥探测文件是否存在
    if (key && !key.includes("\u0000")) {
      count(`key:${clientIp(req)}`);
      throw new ApiError(403, "invalid_key", "下载密钥无效、已过期或不适用于该文件");
    }
    throw E.notFound("文件不存在");
  }
  const rangeStart = /^bytes=(\d+)-/.exec(req.headers.get("range") ?? "");
  let keyOk = false;
  if (key) {
    // 无效密钥限流:只对「校验失败」计数,正常带 key 下载不受影响
    const ip = clientIp(req);
    if (overLimit(`key:${ip}`, config.keyRatePerMin)) {
      throw E.tooMany("密钥校验失败次数过多,请稍后再试", 60);
    }
    keyOk = await verifyKey(key, req.method !== "HEAD" && (!rangeStart || rangeStart[1] === "0"), row.id);
    if (!keyOk) {
      count(`key:${ip}`);
      throw new ApiError(403, "invalid_key", "下载密钥无效、已过期或不适用于该文件");
    }
  }
  const privileged = can(user, "original");
  const visible = keyOk || opts.shareOk === true || (await canSee(row.albumId, user));
  if (!visible) throw E.notFound("文件不存在");
  const publicCache = !user && !keyOk && !opts.shareOk;

  if (variant === "thumb" || variant === "preview") {
    return serveDerived(req, id, variant, row.filename, publicCache);
  }
  if (variant === "file") {
    if (opts.shareOk && !opts.shareDownload) throw E.notFound("文件不存在"); // 在线分享默认不提供原文件(A5 开启下载时例外)
    if (keyOk || privileged || opts.shareDownload) return serveOriginal(req, row, opts.shareDownload === true || url.searchParams.get("dl") === "1");
    const stem = row.filename.replace(/\.[^.]+$/, "");
    return serveDerived(req, id, "preview", row.filename, publicCache, `${stem}.webp`);
  }
  // stream
  if (row.kind !== "video") throw E.badRequest("仅视频支持在线播放接口");
  const v = url.searchParams.get("v");
  const compat: CompatKind | undefined = v === "remux" || v === "h264" ? v : undefined;
  if (keyOk || privileged) return serveOriginal(req, row, false, true, compat);
  if (verifyStreamToken(url.searchParams.get("t"), id) && looksLikeMediaElement(req)) return serveOriginal(req, row, false, true, compat);
  throw new ApiError(403, "stream_forbidden", "视频仅支持在页面内播放;下载原视频需要下载密钥");
}
