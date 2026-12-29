// SPDX-License-Identifier: MIT
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { db } from "@/db";
import { media } from "@/db/schema";
import { signToken, verifyToken, type AuthUser } from "../auth";
import { config, dirs } from "../config";
import { getSite, wmRuntime } from "../settings";
import { ApiError, E } from "../http";
import { AdmissionAbortError, AdmissionTimeoutError } from "../admission";
import { bmpInput, heicToJpeg } from "../media/derive";
import { isBmp } from "../media/bmp";
import { estimateMemory, limitMessage, pixelLimitMessage } from "../media/estimate";
import { pixelCapMp } from "../media/limits";
import { metaForRow } from "../media/probe";
import { baseUrl, canSee, hostTrusted } from "../media/service";
import { isHeic } from "../media/types";
import { isGifHeader, probeGifFile } from "../media/gif";
import { probeApngFile, renderApngFrames, type ApngInfo } from "../media/apng";
import { isWebpCandidate, parseWebpBuffer, probeWebpFile, salvageWebpFirstFrame } from "../media/webp";
import { getScheduler, limiter } from "../queue";
import { driverFor, materialize } from "../storage";
import { ID_RE, genOf, getCached, getCachedWm, hdStats, invalidateHd, putCached, putCachedWm } from "./cache";
import { guardHd, hdStrike } from "./guard";
import { applyWatermark, wmDependsOnHost, wmFingerprint } from "./watermark";

/**
 * 高清预览服务:令牌签发 → 权限校验 → 缓存/按需转换 → 水印 → 输出。
 * 与原图下载(/f/:id、?key=)完全分离:不接受下载密钥,不返回原文件,不暴露存储路径。
 */

/** HD 只需要这些列(不拉 meta jsonb / search_text 等大字段) */
const HD_COLS = {
  id: media.id, albumId: media.albumId, kind: media.kind, filename: media.filename, mime: media.mime, size: media.size,
  hash: media.hash, storage: media.storage, storageKey: media.storageKey, width: media.width, height: media.height, missingAt: media.missingAt,
};
export type Row = Pick<typeof media.$inferSelect, "id" | "albumId" | "kind" | "filename" | "mime" | "size" | "hash" | "storage" | "storageKey" | "width" | "height" | "missingAt">;

/** 允许的输出宽度档位(客户端按屏幕分辨率选择,服务端吸附到档位以提高缓存命中) */
export function hdWidths(): number[] {
  const max = config.hd.width;
  return [...new Set([1280, 1600, 1920, 2560, 3840].filter((w) => w < max).concat(max))].sort((a, b) => a - b);
}

export function snapWidth(raw: string | null | undefined): number {
  const list = hdWidths();
  const want = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(want) || want <= 0) return list[list.length - 1];
  return list.find((w) => w >= want) ?? list[list.length - 1];
}

/* ---------- 令牌 ---------- */

interface HdTokenPayload {
  m: string;
  s: "hd";
  u: string | null;
  w: number;
  exp: number;
  /** 在线分享 id(B8):分享签发的令牌只能在该分享的 /share/:token/m/:id/hd 路径使用,且每次请求都会重新校验分享是否仍有效 */
  sh?: string;
}

export function issueHdToken(mediaId: string, user: AuthUser | null, width: number, shareId: string | null = null) {
  const exp = Math.floor(Date.now() / 1000) + config.hd.tokenTtlSec;
  const payload: HdTokenPayload = { m: mediaId, s: "hd", u: user?.id ?? null, w: width, exp };
  if (shareId) payload.sh = shareId;
  return { token: signToken(payload as unknown as Record<string, unknown>), expiresIn: config.hd.tokenTtlSec, width };
}

type TokenCheck = { ok: true; payload: HdTokenPayload } | { ok: false; reason: string };

export function checkHdToken(token: string | null, mediaId: string, user: AuthUser | null, shareId: string | null = null): TokenCheck {
  if (!token) return { ok: false, reason: "missing_token" };
  const p = verifyToken<HdTokenPayload>(token); // 验签 + 过期
  if (!p) return { ok: false, reason: "bad_or_expired_token" };
  if (p.s !== "hd") return { ok: false, reason: "wrong_scope" };
  if (p.m !== mediaId) return { ok: false, reason: "cross_media_token" };
  if (p.u && p.u !== user?.id) return { ok: false, reason: "token_user_mismatch" };
  if ((p.sh ?? null) !== shareId) return { ok: false, reason: "share_scope_mismatch" };
  return { ok: true, payload: p };
}

/* ---------- 权限 ---------- */

/** bypassVisibility:在线分享接口已校验过分享范围,跳过相册可见性判断 */
export async function loadVisibleImage(id: string, user: AuthUser | null, bypassVisibility = false): Promise<Row | null> {
  if (!ID_RE.test(id)) return null;
  const [row] = await db.select(HD_COLS).from(media).where(eq(media.id, id)).limit(1);
  if (!row) return null;
  // 挂载目录里已消失(宽限期内)的文件不再提供高清预览
  if (row.missingAt) return null;
  // 游客:仅公开相册;登录用户:需具备浏览权限
  if (!bypassVisibility && !(await canSee(row.albumId, user))) return null;
  return row;
}

/* ---------- 转换 ---------- */

/** 动态 WebP 高清预览最大允许帧数(超出时安全降级为首帧静态高清预览,防止极端多帧动图打满内存/CPU) */
export const HD_ANIM_MAX_FRAMES = 300;
/** WebP 高清缓存代数标识:升级后自动使旧版单帧静态 WebP 缓存失效并重建为多帧动画 */
const HD_WEBP_CACHE_TAG = "anim-v2";
/** GIF / APNG 同理:升级前它们被当作静态图只取首帧并写入了正常缓存 */
const HD_GIF_CACHE_TAG = "gif-anim-v1";
const HD_APNG_CACHE_TAG = "apng-anim-v1";

export interface ConvertResult {
  buf: Buffer;
  animated: boolean;
  degradedReason: string | null;
}

const gate = limiter(config.hd.concurrency, "hd");
const inflight = new Map<string, Promise<ConvertResult>>();

async function convertStatic(input: string | Buffer, width: number): Promise<Buffer> {
  // sequentialRead:逐行流式读取。大图(艺术扫描、数百 MP)不会被 libvips 整张载入内存或落临时盘;
  // 像素上限的第一道闸在 convert 之前(按估算与 streamSafe 判定),这里取 HD 与派生图两个上限中较大者作为兜底
  const out = await sharp(input, { failOn: "none", limitInputPixels: Math.max(config.hd.maxInputMp, pixelCapMp(true)) * 1_000_000, sequentialRead: true })
    .rotate()
    .resize({ width, height: config.hd.maxHeight, fit: "inside", withoutEnlargement: true })
    .webp({ quality: config.hd.quality }) // 不保留任何元数据(EXIF/XMP/ICC/GPS 全部剥离)
    .toBuffer();
  const check = parseWebpBuffer(out);
  if (!check.valid || check.width <= 0 || check.height <= 0) {
    throw new Error("高清图编码结果校验失败");
  }
  return out;
}

/** 动图输入的帧信息(WebP / GIF 探测结果的公共子集) */
interface AnimHint {
  pages: number;
  loop: number;
  delays: number[];
}

/** WebP / GIF 多帧输入 → 多帧动态 WebP(libvips 把全部帧作为纵向长条一起缩放);preferHint=true 时延迟/循环以自行解析的结果为准 */
async function convertAnimatedWebp(src: string, width: number, info: AnimHint, preferHint = false): Promise<Buffer> {
  const maxPixels = config.hd.maxInputMp * 1_000_000;
  const m = await sharp(src, { animated: true, failOn: "none", limitInputPixels: maxPixels }).metadata();
  const pages = m.pages && m.pages > 1 ? m.pages : info.pages;
  const loop = preferHint ? info.loop : (m.loop ?? info.loop ?? 0);
  const hintDelay = info.delays.length === pages ? info.delays : undefined;
  const delay = preferHint && hintDelay ? hintDelay : m.delay && m.delay.length === pages ? m.delay : (hintDelay ?? m.delay);

  let out = await sharp(src, { animated: true, failOn: "none", limitInputPixels: maxPixels })
    .resize({ width, height: config.hd.maxHeight, fit: "inside", withoutEnlargement: true })
    .webp({ quality: config.hd.quality, alphaQuality: 100, loop, delay })
    .toBuffer();

  let check = parseWebpBuffer(out);
  // 若有损量化使相邻极相近帧被 libwebp 合并(导致帧数少于原图),回退无损 + 角落像素 1LSB 微调以完整保留全部帧与每帧延迟
  if (check.valid && check.pages < pages) {
    const raw = await sharp(src, { animated: true, failOn: "none", limitInputPixels: maxPixels })
      .resize({ width, height: config.hd.maxHeight, fit: "inside", withoutEnlargement: true })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const frameH = Math.floor(raw.info.height / pages);
    const frameBytes = raw.info.width * frameH * raw.info.channels;
    for (let p = 1; p < pages; p += 2) {
      const idx = p * frameBytes;
      if (idx < raw.data.length) raw.data[idx] ^= 1;
    }
    out = await sharp(raw.data, {
      raw: { width: raw.info.width, height: raw.info.height, channels: raw.info.channels, pageHeight: frameH },
      limitInputPixels: maxPixels,
    })
      .webp({ lossless: true, loop, delay })
      .toBuffer();
    check = parseWebpBuffer(out);
  }

  if (!check.valid || !check.animated || check.pages !== pages || check.width <= 0 || check.height <= 0) {
    throw new Error(`动态 WebP 输出校验未通过(expected=${pages}, actual=${check.pages})`);
  }
  return out;
}

/** 最终输出尺寸:与 resize({fit:"inside", withoutEnlargement:true}) 一致 */
function fitInside(w: number, h: number, width: number): { width: number; height: number } {
  const scale = Math.min(1, width / w, config.hd.maxHeight / h);
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

/** APNG → 多帧动态 WebP:自行解析 acTL/fcTL/fdAT 并合成每帧完整画面(libvips 的 PNG 加载器只会读到首帧) */
async function convertAnimatedApng(src: string, width: number, info: ApngInfo): Promise<Buffer> {
  const maxPixels = config.hd.maxInputMp * 1_000_000;
  const tgt = fitInside(info.width, info.height, width);
  const same = tgt.width === info.width && tgt.height === info.height;
  const r = await renderApngFrames(
    src,
    info,
    async (png, w, h) => {
      const { data, info: di } = await sharp(png, { failOn: "none", limitInputPixels: maxPixels })
        .toColourspace("srgb")
        .ensureAlpha()
        .raw({ depth: "uchar" })
        .toBuffer({ resolveWithObject: true });
      if (di.channels !== 4 || di.width !== w || di.height !== h) throw new Error("APNG 帧解码格式异常");
      return data;
    },
    {
      width: tgt.width,
      height: tgt.height,
      resize: same
        ? async (rgba) => rgba
        : (rgba) =>
            sharp(rgba, { raw: { width: info.width, height: info.height, channels: 4 }, limitInputPixels: maxPixels })
              .resize({ width: tgt.width, height: tgt.height, fit: "fill" })
              .raw()
              .toBuffer(),
    },
  );
  const pages = r.pages;
  const delay = r.delays;
  const loop = r.loop;
  const encode = (lossless: boolean) =>
    sharp(r.data, { raw: { width: r.width, height: r.height * pages, channels: 4, pageHeight: r.height }, limitInputPixels: maxPixels }).webp(
      lossless ? { lossless: true, loop, delay } : { quality: config.hd.quality, alphaQuality: 100, loop, delay },
    ).toBuffer();
  let out = await encode(false);
  let check = parseWebpBuffer(out);
  // 相邻极相近帧被 libwebp 合并时,回退无损 + 偶数帧角落像素 1LSB 微调,完整保留全部帧与每帧延迟
  if (check.valid && check.pages < pages) {
    const frameBytes = r.width * r.height * 4;
    for (let p = 1; p < pages; p += 2) r.data[p * frameBytes] ^= 1;
    out = await encode(true);
    check = parseWebpBuffer(out);
  }
  if (!check.valid || !check.animated || check.pages !== pages || check.width <= 0 || check.height <= 0) {
    throw new Error(`APNG 转动态 WebP 输出校验未通过(expected=${pages}, actual=${check.pages})`);
  }
  return out;
}

/**
 * GIF / APNG 的多帧安全边界与降级(与动态 WebP 一致):超帧数 / 总像素 / 外部内存预算降级 → 带水印首帧静态预览;
 * 动画处理异常同样降级为首帧,绝不伪装成正常动图。
 */
async function animatedOrDegrade(
  src: string,
  width: number,
  info: { width: number; height: number; pages: number },
  forceDegradeReason: string | null,
  run: () => Promise<Buffer>,
): Promise<ConvertResult> {
  const frameMp = (info.width * info.height) / 1e6;
  if (frameMp > config.hd.maxInputMp) {
    throw new ApiError(413, "hd_too_large", pixelLimitMessage(info.width, info.height, config.hd.maxInputMp));
  }
  const degradeWhy = forceDegradeReason ?? (info.pages > HD_ANIM_MAX_FRAMES ? "frame_limit_exceeded" : frameMp * info.pages > config.hd.maxInputMp ? "anim_pixel_limit_exceeded" : null);
  if (degradeWhy) return { buf: await convertStatic(src, width), animated: false, degradedReason: degradeWhy };
  try {
    return { buf: await run(), animated: true, degradedReason: null };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    return { buf: await convertStatic(src, width), animated: false, degradedReason: "anim_process_failed" };
  }
}

async function convert(row: Row, width: number, forceDegradeReason: string | null = null): Promise<ConvertResult> {
  hdStats.conversions++;
  const mat = await materialize(row.storage, row.storageKey); // 远程存储会下载到临时文件,finally 中必定清理
  // 挂载目录(ext)里的文件可能被外部程序原地截断;libvips 对 webp/heif 等格式会 mmap 源文件,
  // 读取途中被截断会让整个进程收到 SIGBUS。与派生图一致:先复制私有副本(支持 reflink 的文件系统上几乎零成本)
  let privateCopy: string | null = null;
  let bmpCleanup: (() => Promise<void>) | null = null;
  try {
    const heic = isHeic(row.filename);
    const bmp = isBmp(row.filename);
    let src = mat.path;
    if (row.storage === "ext" && !heic && !bmp) {
      await fs.mkdir(dirs.tmp, { recursive: true });
      privateCopy = path.join(dirs.tmp, `hd-${randomBytes(6).toString("hex")}`);
      await fs.copyFile(mat.path, privateCopy, fsConstants.COPYFILE_FICLONE);
      src = privateCopy;
    }
    if (heic) {
      const input = await heicToJpeg(mat.path, true);
      return { buf: await convertStatic(input, width), animated: false, degradedReason: null };
    }
    if (bmp) {
      const b = await bmpInput(mat.path);
      bmpCleanup = b.cleanup;
      return { buf: await convertStatic(b.input, width), animated: false, degradedReason: null };
    }

    // 精确区分静态 WebP 与动态 WebP(同时识别内容为 WebP 但扩展名不符的情况)
    const webpInfo = await probeWebpFile(src);
    if (webpInfo.isWebp) {
      if (!webpInfo.valid) {
        // 动画块截断或损坏:优先尝试抢救首个完整帧并降级为首帧静态高清图,若首帧也无法解码则抛错拒绝
        const salvaged = await salvageWebpFirstFrame(src);
        const fallbackBuf = await convertStatic(salvaged ?? src, width);
        return { buf: fallbackBuf, animated: false, degradedReason: "corrupt_animated_webp" };
      }
      if (!webpInfo.animated) {
        // 单帧静态 WebP:完全沿用原有静态处理流程
        return { buf: await convertStatic(src, width), animated: false, degradedReason: null };
      }
      // 多帧动态 WebP:先检查单帧尺寸硬限制
      const frameMp = (webpInfo.width * webpInfo.height) / 1e6;
      if (frameMp > config.hd.maxInputMp) {
        throw new ApiError(413, "hd_too_large", pixelLimitMessage(webpInfo.width, webpInfo.height, config.hd.maxInputMp));
      }
      // 检查多帧动画专属安全边界(超帧数 / 总像素超限 / 外部传入的内存预算降级原因)
      const totalMp = frameMp * webpInfo.pages;
      const degradeWhy =
        forceDegradeReason ??
        (webpInfo.pages > HD_ANIM_MAX_FRAMES
          ? "frame_limit_exceeded"
          : totalMp > config.hd.maxInputMp
            ? "anim_pixel_limit_exceeded"
            : null);
      if (degradeWhy) {
        const fallbackBuf = await convertStatic(src, width);
        return { buf: fallbackBuf, animated: false, degradedReason: degradeWhy };
      }
      try {
        const animBuf = await convertAnimatedWebp(src, width, webpInfo);
        return { buf: animBuf, animated: true, degradedReason: null };
      } catch (err) {
        if (err instanceof ApiError) throw err;
        // 动画多帧处理异常时安全降级为首帧静态预览,绝不破坏原文件或静默伪装成正常动图
        let fallbackBuf: Buffer;
        try {
          fallbackBuf = await convertStatic(src, width);
        } catch {
          const salvaged = await salvageWebpFirstFrame(src);
          if (!salvaged) throw err;
          fallbackBuf = await convertStatic(salvaged, width);
        }
        return { buf: fallbackBuf, animated: false, degradedReason: "anim_process_failed" };
      }
    }

    // GIF / APNG:按文件内容识别(不看扩展名),多帧时与动态 WebP 一样输出多帧动图;单帧走静态流程
    const magic = Buffer.alloc(8);
    const mh = await fs.open(src, "r");
    try {
      await mh.read(magic, 0, 8, 0);
    } finally {
      await mh.close().catch(() => undefined);
    }
    if (isGifHeader(magic)) {
      const gif = await probeGifFile(src);
      if (gif.valid && gif.animated) {
        return animatedOrDegrade(src, width, gif, forceDegradeReason, () => convertAnimatedWebp(src, width, gif, true));
      }
    } else if (magic[0] === 0x89 && magic[1] === 0x50) {
      const apng = await probeApngFile(src);
      if (apng.isApng && apng.valid && apng.animated) {
        return animatedOrDegrade(src, width, apng, forceDegradeReason, () => convertAnimatedApng(src, width, apng));
      }
    }

    // 其余格式(单帧 GIF/PNG/JPEG/AVIF/TIFF 等):静态处理
    return {
      buf: await convertStatic(src, width),
      animated: false,
      degradedReason: forceDegradeReason,
    };
  } finally {
    if (bmpCleanup) await bmpCleanup();
    if (privateCopy) await fs.unlink(privateCopy).catch(() => undefined);
    await mat.cleanup();
  }
}

/** HD 水印阶段的内存估算:按「输出尺寸」而不是原图尺寸(动态 WebP 按帧数加权) */
function wmEstimate(row: Row, width: number, pages = 1) {
  const ow = row.width && row.height ? Math.min(width, row.width) : width;
  const oh = row.width && row.height ? Math.min(config.hd.maxHeight, Math.round((ow * row.height) / row.width)) : Math.round(width * 0.75);
  return estimateMemory({ width: ow, height: oh, pages }, "hd-wm");
}

/** 把准入控制的失败翻译成对客户端友好的响应 */
function admissionError(e: unknown): never {
  if (e instanceof AdmissionTimeoutError) throw new ApiError(503, "hd_busy", "服务器正忙(内存预算紧张),请稍后重试", { "retry-after": "5" });
  if (e instanceof AdmissionAbortError) throw new ApiError(499, "client_closed", "请求已取消");
  throw e;
}

/** 缓存版本标签:动图格式升级后自动使旧版「首帧静态」HD 缓存失效(WebP / GIF / APNG 各自独立) */
function animTagOf(row: Row): string {
  if (isWebpCandidate(row.filename, row.mime)) return `|${HD_WEBP_CACHE_TAG}`;
  if (/\.gif$/i.test(row.filename) || (row.mime ?? "").toLowerCase() === "image/gif") return `|${HD_GIF_CACHE_TAG}`;
  if (/\.a?png$/i.test(row.filename) || /^image\/a?png$/i.test(row.mime ?? "")) return `|${HD_APNG_CACHE_TAG}`;
  return "";
}

export async function versionOf(row: Row): Promise<string | null> {
  const driver = await driverFor(row.storage);
  const info = await driver.stat(row.storageKey);
  if (!info) return null;
  const tag = animTagOf(row);
  return createHash("sha1").update(`${row.hash ?? ""}|${row.size}|${info.size}|${Math.round(info.mtimeMs)}${tag}`).digest("hex").slice(0, 12);
}

/**
 * 生图参考图专用:返回「无水印的高清预览基图」(最长边 ≤ 2048 档位,WebP),绝不返回原文件字节。
 * 复用 HD 基图缓存(与查看器同一份),未命中时走 convert 并写缓存。调用方负责先校验可见性(loadVisibleImage)。
 */
export async function hdBaseForRef(row: Row): Promise<Buffer | null> {
  const ver = await versionOf(row);
  if (!ver) return null;
  const widths = hdWidths();
  const width = widths.filter((w) => w >= 1920)[0] ?? widths[widths.length - 1];
  const hit = await getCached(row.id, ver, width);
  if (hit && parseWebpBuffer(hit).valid) return hit;
  const gen0 = genOf(row.id);
  const r = await gate(() => convert(row, width));
  await putCached(row.id, ver, width, r.buf, gen0).catch(() => undefined);
  return r.buf;
}

/* ---------- 对外入口 ---------- */

export async function requestHdToken(req: Request, id: string, user: AuthUser | null, ip: string, widthRaw: string | null, bypassVisibility = false, shareId: string | null = null) {
  await guardHd({ ip, userId: user?.id ?? null, mediaId: id }, "token");
  const row = await loadVisibleImage(id, user, bypassVisibility);
  if (!row) {
    await hdStrike(ip, user?.id ?? null, id, "token_for_invisible_media");
    throw E.notFound("文件不存在");
  }
  if (row.kind !== "image") throw E.badRequest("仅图片支持高清预览");
  const width = snapWidth(widthRaw);
  void req;
  return { ...issueHdToken(row.id, user, width, shareId), id: row.id };
}

export async function serveHd(req: Request, id: string, user: AuthUser | null, ip: string, bypassVisibility = false, shareId: string | null = null): Promise<Response> {
  const url = new URL(req.url);
  const uid = user?.id ?? null;

  // 1) 令牌:绑定媒体 id / 访问范围 / 过期时间 / 用户
  const tk = checkHdToken(url.searchParams.get("t"), id, user, shareId);
  if (!tk.ok) {
    await hdStrike(ip, uid, id, tk.reason);
    throw new (await import("../http")).ApiError(403, "hd_token_invalid", "高清访问令牌无效或已过期,请重新打开图片");
  }
  // 2) 独立限流 + 异常检测(IP / 用户 / 媒体)
  await guardHd({ ip, userId: uid, mediaId: id }, "serve");
  // 3) 每次请求重新校验媒体与相册访问权限(缓存命中同样适用)
  const row = await loadVisibleImage(id, user, bypassVisibility);
  if (!row) {
    await hdStrike(ip, uid, id, "invisible_media");
    throw E.notFound("文件不存在");
  }
  if (row.kind !== "image") throw E.badRequest("仅图片支持高清预览");

  const width = snapWidth(url.searchParams.get("w") ?? String(tk.payload.w));
  // 失效代数必须在任何耗时操作之前取得:此后若该图被替换/删除/重处理,本次结果不得写入缓存
  let gen0 = genOf(row.id);
  const ver = await versionOf(row);
  if (!ver) {
    await invalidateHd(row.id); // 原文件已不存在:旧缓存立即失效
    throw E.notFound("原文件不存在或已被移除");
  }

  const sched = getScheduler();
  // 水印开关与文字来自设置页(关于);先载入设置缓存,下游同步函数 wmRuntime() 才读得到最新值
  await getSite();
  const wmOn = wmRuntime().enabled;
  const host = (() => {
    try {
      return new URL(baseUrl(req)).host;
    } catch {
      return "unknown";
    }
  })();
  const signal = req.signal;
  const waitOpts = { signal, timeoutMs: 15_000 };
  const singleWmEst = wmOn ? wmEstimate(row, width, 1).estMB : 1;
  const watermark = (buf: Buffer) => (wmOn ? gate(() => applyWatermark(buf, { host, userId: uid })) : Promise.resolve(buf));
  const maybeWebp = isWebpCandidate(row.filename, row.mime);

  /** 校验磁盘缓存文件是否有效:若源文件是动态 WebP 而磁盘缓存是旧版单帧静态图,视为过期并触发重建 */
  const validateCachedWebp = async (buf: Buffer): Promise<{ ok: boolean; pages: number; animated: boolean }> => {
    const info = parseWebpBuffer(buf);
    if (!info.valid) return { ok: false, pages: 0, animated: false };
    if (maybeWebp && !info.animated) {
      const { meta } = await metaForRow(row);
      if ((meta.pages ?? 1) > 1) return { ok: false, pages: 1, animated: false };
    }
    return { ok: true, pages: Math.max(1, info.pages), animated: info.animated };
  };

  // 游客水印成品缓存(P1-4):游客水印不含用户标识,结果由「图 + 版本 + 宽度 + 水印指纹」唯一确定。
  // 登录用户带动态标识(U-XXXXXX),永不读写;水印文字含 {host} 而域名不可信(未配置 PUBLIC_BASE_URL / ALLOWED_HOSTS)时也不缓存。
  // 到这里令牌、限流、可见性、missingAt 都已校验完毕 —— 缓存的是处理结果,不是访问权限。
  type WmCache = "off" | "skip-user" | "untrusted-host" | "hit" | "miss";
  let wmCache: WmCache = !wmOn ? "off" : uid ? "skip-user" : wmDependsOnHost() && !hostTrusted(req) ? "untrusted-host" : "miss";
  const wmFp = wmCache === "miss" ? wmFingerprint(host) : null;

  // 预算按三路分流(绝不在查缓存/inflight 之前无条件申请「未命中」的全量预算):
  //  hit        缓存命中 → 只需申请水印阶段的轻量预算
  //  coalesced  同一张图已有请求在转换 → 先等它产出基图(期间不重复占预算),再申请水印阶段预算
  //  miss       覆盖「转换 + 水印 + 响应」整条流水线的一次预算;转换完成后收缩为水印阶段预算
  let state: "hit" | "miss" | "coalesced" = "miss";
  let out: Buffer | null = null;
  let animated = false;
  let degradedReason: string | null = null;
  try {
    if (wmFp) {
      const done = await getCachedWm(row.id, ver, width, wmFp);
      if (done) {
        const chk = await validateCachedWebp(done);
        if (chk.ok) {
          out = done;
          animated = chk.animated;
          state = "hit";
          wmCache = "hit";
          hdStats.hits++;
        } else {
          // 缓存损坏:清除后刷新代数,否则本次重新转换的结果会被 putCached 当作「过期」拒绝,该图此后永远 miss
          gen0 = await invalidateHd(row.id);
        }
      }
    }
    if (!out) {
      const key = `${row.id}.${ver}.${width}`;
      const cached = await getCached(row.id, ver, width);
      let baseConv: ConvertResult | null = null;
      if (cached) {
        const chk = await validateCachedWebp(cached);
        if (chk.ok) {
          baseConv = { buf: cached, animated: chk.animated, degradedReason: null };
          state = "hit";
          hdStats.hits++;
        } else {
          gen0 = await invalidateHd(row.id);
        }
      }
      if (!baseConv) {
        const running = inflight.get(key);
        if (running) {
          hdStats.coalesced++;
          state = "coalesced";
          baseConv = await running;
        }
      }
      if (baseConv) {
        const b = baseConv;
        animated = b.animated;
        degradedReason = b.degradedReason;
        const pages = b.animated ? Math.max(2, parseWebpBuffer(b.buf).pages) : 1;
        const hitWmEst = wmOn ? wmEstimate(row, width, pages).estMB : 1;
        out = await sched.withHd(hitWmEst, () => watermark(b.buf), waitOpts);
      } else {
        state = "miss";
        hdStats.misses++;
        // 必须在任何 await 之前同步登记 inflight,否则并发请求会各自转换(合并失效)
        let settle!: { resolve: (r: ConvertResult) => void; reject: (e: unknown) => void };
        const shared = new Promise<ConvertResult>((resolve, reject) => (settle = { resolve, reject }));
        shared.catch(() => undefined); // 没有合并请求时不产生未处理的 rejection
        inflight.set(key, shared);
        try {
          // 估算:优先用数据库里已有的宽高;WebDAV 原图绝不为估算而提前下载
          const { meta, heic, bmp } = await metaForRow(row);
          const singleMeta = { ...meta, pages: 1 };
          const singleEst = estimateMemory(singleMeta, heic ? "heic" : bmp ? "bmp" : "hd-miss", { filename: row.filename });
          const hard = config.media.hardMaxMB;
          // 已校验逐行流式解码的大图(艺术扫描等)内存与像素数基本无关:像素上限放宽到派生图上限(MEDIA_MAX_INPUT_MP),
          // 其余编码(渐进 / 隔行 / CMYK / 未知)仍按 HD_MAX_INPUT_MP 与内存硬限制把关
          const pixelCap = singleEst.streamSafe ? Math.max(config.hd.maxInputMp, pixelCapMp(true)) : config.hd.maxInputMp;
          if (meta.width && meta.height && (meta.width * meta.height) / 1e6 > pixelCap) {
            throw new ApiError(413, "hd_too_large", pixelLimitMessage(meta.width, meta.height, pixelCap));
          }
          if (hard > 0 && singleEst.estMB > hard) throw new ApiError(413, "hd_too_large", limitMessage(singleEst, hard));

          const pages = meta.pages && meta.pages > 1 ? meta.pages : 1;
          const isWebp = meta.format === "webp" || maybeWebp;
          // GIF / APNG 与动态 WebP 一样支持多帧 HD(帧数由 probe.ts 按文件结构探测)
          const animatable = isWebp || meta.format === "gif" || meta.format === "png";
          let forceDegrade: string | null = null;
          let runEstMB = singleEst.estMB;
          let runWmEstMB = singleWmEst;

          if (pages > 1) {
            if (!animatable) {
              forceDegrade = "unsupported_anim_format";
            } else {
              const totalMp = meta.width && meta.height ? (meta.width * meta.height * pages) / 1e6 : 0;
              const animEst = estimateMemory(meta, "hd-miss", { filename: row.filename });
              const animWmEst = wmOn ? wmEstimate(row, width, pages).estMB : 1;
              if (pages > HD_ANIM_MAX_FRAMES) forceDegrade = "frame_limit_exceeded";
              else if (totalMp > config.hd.maxInputMp) forceDegrade = "anim_pixel_limit_exceeded";
              else if (hard > 0 && (animEst.estMB > hard || animWmEst > hard)) forceDegrade = "anim_memory_limit_exceeded";
              else {
                runEstMB = animEst.estMB;
                runWmEstMB = animWmEst;
              }
            }
          }

          out = await sched.withHd(
            Math.max(runEstMB, runWmEstMB),
            async (res) => {
              const conv = await gate(() => convert(row, width, forceDegrade));
              animated = conv.animated;
              degradedReason = conv.degradedReason;
              // 降级结果不写入正常 HD 缓存,避免把降级静态图永久当作正常高清图缓存
              if (!conv.degradedReason) {
                await putCached(row.id, ver, width, conv.buf, gen0).catch((e) => console.error("[hd] cache write failed", e));
              }
              settle.resolve(conv);
              res.adjust(conv.animated ? runWmEstMB : singleWmEst); // 解码工作集已释放,只需保留水印阶段所需
              return watermark(conv.buf);
            },
            waitOpts,
          );
        } catch (e) {
          settle.reject(e);
          throw e;
        } finally {
          inflight.delete(key);
        }
      }
      // 游客成品写入缓存(异步、失败不影响响应;降级结果不写成品缓存)
      if (wmFp && !degradedReason) {
        void putCachedWm(row.id, ver, width, wmFp, out, gen0).catch((e) => console.error("[hd] wm cache write failed", e));
      }
    }
  } catch (e) {
    admissionError(e);
  }
  if (!out) throw new ApiError(500, "hd_failed", "高清图生成失败");

  const headers: Record<string, string> = {
    "content-type": "image/webp",
    "content-length": String(out.length),
    "content-disposition": `inline; filename="${row.id}-hd.webp"`,
    // 禁止浏览器/CDN/Nginx 等任何缓存层保存,保证每次都回源做权限校验
    "cache-control": "private, no-store, max-age=0",
    pragma: "no-cache",
    vary: "Cookie, Authorization",
    "x-content-type-options": "nosniff",
    "x-robots-tag": "noindex, noimageindex",
    "cross-origin-resource-policy": "same-origin",
    "x-pgs-cache": state,
    "x-pgs-wm-cache": wmCache,
    "x-pgs-wm": wmOn ? "1" : "0",
    "x-pgs-hd-width": String(width),
    "x-pgs-animated": degradedReason ? "degraded" : animated ? "1" : "0",
  };
  if (degradedReason) headers["x-pgs-degraded-reason"] = degradedReason;

  return new Response(out as unknown as BodyInit, { headers });
}
