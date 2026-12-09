// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import fs from "node:fs/promises";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { db } from "@/db";
import { media } from "@/db/schema";
import { config } from "../config";
import type { ProbeResult } from "../queue";
import { driverFor } from "../storage";
import { localHintFor } from "./derive";
import { isBmp } from "./bmp";
import { estimateMemory, limitMessage, pixelLimitMessage, type ProbeMeta } from "./estimate";
import { rasterInfoFile } from "./headers";
import { hardLimitMB, isForced, physicalCeilingMB, pixelCapMp } from "./limits";
import { isHeic } from "./types";
import { probeApngFile } from "./apng";
import { isGifHeader, probeGifFile } from "./gif";
import { isWebpCandidate, parseWebpBuffer, probeWebpFile } from "./webp";

/**
 * 解码前的轻量探测:只读文件头(KB 级),绝不解码整图,也绝不为探测去下载远程(S3)文件。
 *  - 本地 / 挂载(ext)图片:读前 256KB 交给 sharp().metadata()(从 Buffer 读,不 mmap 源文件)
 *  - BMP:读前 26 字节的头直接取宽高
 *  - HEIC:扫描 `ispe` box 取最大的宽高
 *  - 视频:不读像素,固定经验估算
 *  - 没有本地副本的 S3 文件:用数据库里已有的 width/height(重新处理时),否则按 size + mime 低置信度估算
 * 探测结果决定:类别(分池)、估算内存(预算准入)、是否超过硬限制(直接以 [LIMIT] 拒绝)。
 */

const HEAD_BYTES = 256 * 1024;

async function readHead(file: string, n: number): Promise<Buffer | null> {
  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(file, "r");
    const buf = Buffer.alloc(n);
    const { bytesRead } = await fh.read(buf, 0, n, 0);
    return buf.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

/** BMP 头:偏移 18 宽(int32)、22 高(int32,负数表示自上而下) */
export function bmpDims(head: Buffer): { width: number; height: number } | null {
  if (head.length < 26 || head[0] !== 0x42 || head[1] !== 0x4d) return null;
  const width = head.readInt32LE(18);
  const height = Math.abs(head.readInt32LE(22));
  return width > 0 && height > 0 ? { width, height } : null;
}

/** HEIC:meta/iprp/ipco 里的 ispe box(size,'ispe',ver/flags,宽 u32,高 u32);取面积最大者(排除缩略图/瓦片) */
export function heicDims(head: Buffer): { width: number; height: number } | null {
  let best: { width: number; height: number } | null = null;
  let from = 0;
  for (;;) {
    const i = head.indexOf("ispe", from, "latin1");
    if (i < 0 || i + 16 > head.length) break;
    const width = head.readUInt32BE(i + 8);
    const height = head.readUInt32BE(i + 12);
    if (width > 0 && height > 0 && width < 200_000 && height < 200_000 && (!best || width * height > best.width * best.height)) best = { width, height };
    from = i + 4;
  }
  return best;
}

async function headerMeta(file: string, ext: boolean, filename: string): Promise<ProbeMeta | null> {
  // WebP(尤其 >256KB 的多帧动态 WebP):libwebp 对截断的 256KB Buffer 会直接报 unable to parse image,
  // 这里优先用 RIFF/WEBP 块头流式跳转探测(静态 WebP 仅读 32B,动态 WebP 仅按块偏移读 28B,不整文件载入内存、不触发 libvips mmap)
  if (isWebpCandidate(filename)) {
    const w = await probeWebpFile(file);
    if (w.isWebp && w.valid && w.width > 0 && w.height > 0) {
      return { format: "webp", width: w.width, height: w.height, pages: w.pages, channels: w.hasAlpha ? 4 : 3 };
    }
  }
  const head = await readHead(file, HEAD_BYTES);
  if (!head || !head.length) return null;
  if (!isWebpCandidate(filename) && head.length >= 12 && head.subarray(0, 4).toString("ascii") === "RIFF" && head.subarray(8, 12).toString("ascii") === "WEBP") {
    const w = head.length < HEAD_BYTES ? parseWebpBuffer(head) : await probeWebpFile(file);
    if (w.isWebp && w.valid && w.width > 0 && w.height > 0) {
      return { format: "webp", width: w.width, height: w.height, pages: w.pages, channels: w.hasAlpha ? 4 : 3 };
    }
  }
  // GIF / APNG:libvips 对截断的头部缓冲拿不到真实帧数(APNG 更是完全不认动画),按文件块结构流式探测帧数(fd 读取,不 mmap)
  if (isGifHeader(head)) {
    const g = await probeGifFile(file);
    if (g.valid && g.width > 0 && g.height > 0) return { format: "gif", width: g.width, height: g.height, pages: g.pages, channels: 4 };
  } else if (head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) {
    const a = await probeApngFile(file);
    if (a.isApng && a.valid && a.width > 0 && a.height > 0) {
      return { format: "png", width: a.width, height: a.height, pages: a.pages, progressive: a.ihdr[12] === 1, depth: a.ihdr[8] === 16 ? "ushort" : "uchar", channels: a.hasAlpha ? 4 : 3 };
    }
  }
  // JPEG / PNG / 经典 TIFF:按段链 / IHDR / IFD 精确取宽高与编码布局(不受 256KB 文件头限制,也不 mmap 源文件),
  // 同时判定是否逐行流式解码(streamSafe)——艺术扫描大图(数百 MB)据此走低内存通道而不是被误判超限
  const ri = await rasterInfoFile(file);
  if (ri) {
    return { format: ri.format, width: ri.width, height: ri.height, pages: 1, progressive: ri.progressive, depth: ri.depth, space: ri.space, channels: ri.channels, streamSafe: ri.streamSafe };
  }
  try {
    const m = await sharp(head, { failOn: "none", limitInputPixels: false }).metadata();
    if (m.width && m.height) {
      const swap = (m.orientation ?? 1) >= 5 && (m.orientation ?? 1) <= 8;
      return {
        format: m.format,
        width: swap ? m.height : m.width,
        height: swap ? m.width : m.height,
        pages: m.pages && m.pages > 1 ? m.pages : 1,
        progressive: !!m.isProgressive,
        depth: m.depth,
        space: m.space,
        channels: m.channels,
      };
    }
  } catch {
    /* 头部不足以解析(例如 TIFF 的 IFD 在文件末尾)→ 下面按路径回退 */
  }
  // 路径回退:挂载目录(ext)只对 TIFF 这种不 mmap 的格式允许,避免外部截断引发 SIGBUS
  if (ext && !/\.tiff?$/i.test(filename)) return null;
  try {
    const m = await sharp(file, { failOn: "none", limitInputPixels: false }).metadata();
    if (m.width && m.height) {
      const swap = (m.orientation ?? 1) >= 5 && (m.orientation ?? 1) <= 8;
      return {
        format: m.format,
        width: swap ? m.height : m.width,
        height: swap ? m.width : m.height,
        pages: m.pages && m.pages > 1 ? m.pages : 1,
        progressive: !!m.isProgressive,
        depth: m.depth,
        space: m.space,
        channels: m.channels,
      };
    }
  } catch {
    /* 损坏文件:交给 processMedia 报错 */
  }
  return null;
}

export interface ProbeRow {
  id: string;
  filename: string;
  mime: string;
  size: number;
  storage: string;
  storageKey: string;
  width: number | null;
  height: number | null;
}

/** 取得一行媒体的头部元信息(不解码、不下载远程文件);HD 与后台派生共用 */
export async function metaForRow(row: ProbeRow): Promise<{ meta: ProbeMeta; heic: boolean; bmp: boolean }> {
  const heic = isHeic(row.filename);
  const bmp = isBmp(row.filename);
  let local = localHintFor(row.id);
  if (!local) {
    try {
      local = (await driverFor(row.storage)).localPath(row.storageKey);
    } catch {
      local = null;
    }
  }

  let meta: ProbeMeta | null = null;
  if (local) {
    if (bmp || heic) {
      const head = await readHead(local, bmp ? 64 : 1024 * 1024);
      const d = head ? (bmp ? bmpDims(head) : heicDims(head)) : null;
      if (d) meta = { ...d, format: bmp ? "bmp" : "heif" };
    } else meta = await headerMeta(local, row.storage === "ext", row.filename);
  }
  if (!meta && row.width && row.height) meta = { width: row.width, height: row.height, format: bmp ? "bmp" : heic ? "heif" : undefined };
  if (!meta) meta = { sizeBytes: row.size, mime: row.mime };
  if (meta.sizeBytes === undefined) meta.sizeBytes = row.size;
  meta.mime = row.mime;
  return { meta, heic, bmp };
}

export async function probeMedia(id: string): Promise<ProbeResult | null> {
  const [row] = await db
    .select({ id: media.id, kind: media.kind, filename: media.filename, mime: media.mime, size: media.size, storage: media.storage, storageKey: media.storageKey, width: media.width, height: media.height })
    .from(media)
    .where(eq(media.id, id))
    .limit(1);
  if (!row) return null;

  if (row.kind === "video") {
    const e = estimateMemory({}, "video");
    return { cls: "video", estMB: e.estMB, confidence: e.confidence };
  }

  const { meta, heic, bmp } = await metaForRow(row);
  const est = estimateMemory(meta, heic ? "heic" : bmp ? "bmp" : "derive", { filename: row.filename });
  const cls = heic ? "heic" : "image";

  const known = !!(meta.width && meta.height);
  // 用户手动「重新处理」的任务(limits.ts#markForce)按放宽后的上限探测:像素上限放宽、内存上限放宽到物理内存
  const force = isForced(id);
  // 硬限制 1:输入像素上限(只在确实知道宽高时判断,不拿「按大小反推」的估计去误杀)。
  // 流式安全大图(基线 JPEG / 非隔行 PNG / 条带或瓦片 TIFF)内存与像素数无关,上限比普通图宽得多(MEDIA_MAX_STREAM_MP)
  const capMp = pixelCapMp(est.streamSafe, force);
  if (known && (meta.width! * meta.height!) / 1e6 > capMp) {
    return { cls, estMB: est.estMB, confidence: est.confidence, reject: pixelLimitMessage(meta.width!, meta.height!, capMp, { streamSafe: !!est.streamSafe, force }) };
  }
  // 硬限制 2:单任务估算内存。尺寸已知时按估算拒绝;尺寸未知(头部读不出宽高,只能按文件大小反推)时
  // 绝不据此拒绝——数百 MB 的艺术扫描图按大小反推必然「估成上千 MP」,属于误杀。此时改为独占启动(估算压到软预算),
  // 由 processMedia 读到真实尺寸后用真实估算把关(超限同样以 [LIMIT] 失败,且不会真的解码)。
  // 手动重试时放宽到物理内存上限:任务独占启动,装得进物理内存就值得真正试一次
  const hard = hardLimitMB(force);
  if (hard > 0 && est.estMB > hard) {
    if (known) return { cls, estMB: est.estMB, confidence: est.confidence, reject: limitMessage(est, hard, { force, ceilingMB: physicalCeilingMB() }) };
    return { cls, estMB: Math.min(est.estMB, config.media.budgetMB || hard), confidence: "low" };
  }
  return { cls, estMB: est.estMB, confidence: est.confidence };
}
