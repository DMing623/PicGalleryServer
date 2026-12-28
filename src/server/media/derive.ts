// SPDX-License-Identifier: MIT
import { offloadDerived } from "../storage/derived-remote";
import { similarInvalidate } from "../similar";
import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { db } from "@/db";
import { media } from "@/db/schema";
import { childEnv, config, dirs } from "../config";
import { materialize } from "../storage";
import { buildSearchText, extractImageMeta, grabVideoFrame, probeVideo, type MediaMeta } from "./metadata";
import { invalidateVideoCache, prewarmVideoFastStart } from "./faststart";
import { invalidateHd } from "../hd/cache";
import { getSite } from "../settings";
import { decodeBmp, isBmp } from "./bmp";
import { estimateMemory, limitMessage, pixelLimitMessage } from "./estimate";
import { clearForce, hardLimitMB, inputOptions, isForced, physicalCeilingMB, pixelCapMp } from "./limits";
import { rasterInfoFile } from "./headers";
import { isHeic } from "./types";
import { limiter } from "../queue";

/**
 * 派生图生成与元数据入库。由 queue 调度,并发受 THUMB_CONCURRENCY 限制。
 * 产物: DATA_DIR/derived/<id前2位>/<id>.thumb.webp 与 <id>.preview.webp
 */

sharp.cache(false);
sharp.concurrency(config.media.sharpConcurrency); // 每个 sharp 任务内部线程数(SHARP_CONCURRENCY);总并行度与内存由 queue/admission 控制

export type Variant = "thumb" | "preview";

export function derivedPath(id: string, variant: Variant): string {
  return path.join(dirs.derived, id.slice(0, 2), `${id}.${variant}.webp`);
}

export async function removeDerived(id: string) {
  await Promise.all([
    invalidateHd(id),
    invalidateVideoCache(id),
    ...(["thumb", "preview"] as Variant[]).map((v) => fs.unlink(derivedPath(id, v)).catch(() => undefined)),
  ]);
}

/** 上传到远程存储时保留的本地副本路径,避免再下载一次;处理后删除 */
const localHints = new Map<string, string>();
export function hintLocalCopy(id: string, file: string) {
  localHints.set(id, file);
}
/** 探测阶段读取本地副本路径(不触发任何下载) */
export function localHintFor(id: string): string | null {
  return localHints.get(id) ?? null;
}
/** 丢弃本地副本提示(记录已被删除时调用,避免 Map 与临时文件泄漏,见 issue §2.7) */
export async function dropLocalHint(id: string) {
  const p = localHints.get(id);
  localHints.delete(id);
  if (p) await fs.unlink(p).catch(() => undefined);
}

/** 解压炸弹防护 + 顺序读(降低内存峰值);不要从原图 clone 两次,见 issue §10.3 */
const INPUT_OPTS = inputOptions(config.media.maxInputMp);

/** `opts`:原图输入选项(像素上限随「流式安全 / 手动强制重试」变化,见 limits.ts);第二步以预览图为输入,恒用默认选项 */
async function makeDerived(id: string, input: string | Buffer, opts: ReturnType<typeof inputOptions> = INPUT_OPTS) {
  const previewDst = derivedPath(id, "preview");
  const thumbDst = derivedPath(id, "thumb");
  await fs.mkdir(path.dirname(previewDst), { recursive: true });
  const suffix = randomBytes(4).toString("hex");
  const previewTmp = `${previewDst}.${suffix}.tmp`;
  const thumbTmp = `${thumbDst}.${suffix}.tmp`;
  try {
    await sharp(input, opts)
      .rotate()
      .resize({ width: config.previewWidth, height: config.previewWidth, fit: "inside", withoutEnlargement: true })
      .webp({ quality: 84 }) // 不调用 keepMetadata/withMetadata:输出不含 EXIF/XMP/ICC 等元数据
      .toFile(previewTmp);
    await sharp(previewTmp, INPUT_OPTS)
      .resize({ width: config.thumbWidth, height: config.thumbWidth * 2, fit: "inside", withoutEnlargement: true })
      .webp({ quality: 84 })
      .toFile(thumbTmp);
    const px = await sharp(thumbTmp).resize(1, 1, { fit: "cover" }).removeAlpha().raw().toBuffer();
    const color = `#${[px[0], px[1], px[2]].map((n) => n.toString(16).padStart(2, "0")).join("")}`;
    await Promise.all([fs.rename(previewTmp, previewDst), fs.rename(thumbTmp, thumbDst)]);
    return color;
  } catch (e) {
    await Promise.all([fs.unlink(previewTmp).catch(() => undefined), fs.unlink(thumbTmp).catch(() => undefined)]);
    throw e;
  }
}

/**
 * HEIC 解码是最吃内存/CPU 的路径,单独限流(issue §6.1)。
 * 后台队列的 HEIC 并发已由 queue 的类别池约束(HEIC_CONCURRENCY),不再嵌套占槽等闸门;
 * 这两个闸门只做兜底,并让交互式 HD 的 HEIC 转换有自己的容量,不必排在后台批量任务之后。
 */
const heicGate = limiter(config.heicConcurrency, "heic");
const heicHdGate = limiter(1, "heic-hd");
/** 视频探测/抽帧(ffmpeg 子进程)单独限流 */
const videoGate = limiter(config.videoConcurrency, "video");

/** BMP:libvips 预编译版没有加载器,内置解码器转成 PNG Buffer(作为无 ffmpeg 时的回退) */
export async function bmpToPng(file: string): Promise<Buffer> {
  const d = decodeBmp(await fs.readFile(file));
  return sharp(d.data, { raw: { width: d.width, height: d.height, channels: 4 } }).png().toBuffer();
}

/** BMP 文件进文件出:优先调 ffmpeg 转成临时 PNG 文件(避免大图产生整文件+RGBA+PNG 三份 Node Buffer),失败回退 decodeBmp */
export async function bmpInput(file: string): Promise<{ input: string | Buffer; cleanup: () => Promise<void> }> {
  await fs.mkdir(dirs.tmp, { recursive: true });
  const tmpPng = path.join(dirs.tmp, `bmp-${randomBytes(6).toString("hex")}.png`);
  const ok = await new Promise<boolean>((resolve) => {
    execFile(
      config.ffmpeg,
      ["-nostdin", "-hide_banner", "-loglevel", "error", "-i", file, "-frames:v", "1", "-threads", "1", "-y", tmpPng],
      { timeout: 30_000, env: childEnv() },
      (err) => resolve(!err),
    );
  });
  if (ok) {
    try {
      const st = await fs.stat(tmpPng);
      if (st.size > 0) return { input: tmpPng, cleanup: () => fs.unlink(tmpPng).catch(() => undefined) };
    } catch {
      /* 回退到内置解码器 */
    }
  }
  await fs.unlink(tmpPng).catch(() => undefined);
  return { input: await bmpToPng(file), cleanup: async () => undefined };
}

export async function heicToJpeg(file: string, interactive = false): Promise<Buffer> {
  return (interactive ? heicHdGate : heicGate)(async () => {
    const convert = (await import("heic-convert")).default;
    const input = await fs.readFile(file);
    const out = await convert({ buffer: input as unknown as ArrayBufferLike, format: "JPEG", quality: 0.92 } as never);
    return Buffer.from(out as unknown as ArrayBuffer);
  });
}

const PLACEHOLDER = (label: string) =>  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#2b2a28"/><circle cx="320" cy="180" r="58" fill="none" stroke="#d97757" stroke-width="6"/><path d="M302 148 L352 180 L302 212 Z" fill="#d97757"/><text x="320" y="300" fill="#a8a69b" font-size="22" text-anchor="middle" font-family="sans-serif">${label}</text></svg>`,
  );

/**
 * 判断抽出的帧是否接近纯色(片头黑场/白场)。
 * 用 1x1 缩放取不到方差,改用极小尺寸的统计量:标准差极低即视为纯色。
 */
async function isBlankFrame(file: string): Promise<boolean> {
  try {
    const st = await sharp(file).resize(64, 64, { fit: "inside" }).stats();
    const maxStd = Math.max(...st.channels.slice(0, 3).map((c) => c.stdev));
    const maxMean = Math.max(...st.channels.slice(0, 3).map((c) => c.mean));
    const minMean = Math.min(...st.channels.slice(0, 3).map((c) => c.mean));
    return maxStd < 3 || (maxMean < 8 && minMean < 8);
  } catch {
    return false;
  }
}

/** 超限拒绝(探测阶段发现):不解码、不重试,以 [LIMIT] 前缀标记失败;corrupt.ts 绝不自动清理这类记录 */
export async function rejectMedia(id: string, reason: string): Promise<void> {
  clearForce(id);
  await db.update(media).set({ status: "failed", processingStartedMs: null, error: reason.slice(0, 500) }).where(eq(media.id, id));
  await dropLocalHint(id);
}

/** 只取处理所需的列(避免每次都拉取 meta jsonb / search_text 等大字段) */
const PROCESS_COLS = {
  id: media.id, albumId: media.albumId, kind: media.kind, filename: media.filename, mime: media.mime, size: media.size,
  hash: media.hash, storage: media.storage, storageKey: media.storageKey,
};

export async function processMedia(id: string): Promise<void> {
  const [row] = await db.select(PROCESS_COLS).from(media).where(eq(media.id, id)).limit(1);
  if (!row) {
    // 记录已被删除:清掉本地副本与 Map 条目,避免泄漏(issue §2.7)
    await dropLocalHint(id);
    return;
  }
  await Promise.all([invalidateHd(id), invalidateVideoCache(id)]); // 重新处理 = 原文件可能已变化,旧高清与视频缓存作废
  // 开始处理的标记:若进程在处理中崩溃(OOM / SIGBUS),下次启动据此识别并限制重试次数
  await db.update(media).set({ processingStartedMs: Date.now() }).where(eq(media.id, id));
  const hint = localHints.get(id);
  let mat: { path: string; cleanup: () => Promise<void> } | null = null;
  // 挂载目录(ext)里的文件可能被外部程序(同步工具、用户)原地覆盖/截断。libvips 对 webp/heif 等格式
  // 会 mmap 源文件,文件在读取途中被截断会让整个 Node 进程收到 SIGBUS 直接崩溃,
  // 所以 ext 图片先复制一份私有副本再交给 sharp(支持 reflink 的文件系统上几乎零成本)。
  let privateCopy: string | null = null;
  // 用户手动「重新处理」→ 放宽像素 / 内存上限(limits.ts);下面记录实际生效的像素上限,供失败文案使用
  const force = isForced(id);
  let capUsed = pixelCapMp(false, force);
  let streamUsed = false;
  let bmpCleanup: (() => Promise<void>) | null = null;
  try {
    mat = hint
      ? { path: hint, cleanup: () => fs.unlink(hint).then(() => void localHints.delete(id), () => void localHints.delete(id)) }
      : await materialize(row.storage, row.storageKey);
    const file = mat.path;
    const patch: Partial<typeof media.$inferInsert> = {};
    let meta: MediaMeta;
    let takenAt: Date | null = null;

    if (row.kind === "image") {
      let src = file;
      if (row.storage === "ext" && !isHeic(row.filename) && !isBmp(row.filename)) {
        await fs.mkdir(dirs.tmp, { recursive: true });
        // 数百 MB 的艺术扫描图复制一份私有副本要占同样大的临时空间:剩余空间不够、且是按 read() 逐行流式读取的格式
        // (JPEG / PNG / TIFF,libvips 不对它们 mmap)时,直接读原文件,不让「复制失败」把大图判为失败
        const st = await fs.statfs(dirs.tmp).catch(() => null);
        const free = st ? Number(st.bavail) * Number(st.bsize) : null;
        const noRoom = free !== null && free < row.size + config.minFreeDiskMb * 1048576;
        if (!(noRoom && /\.(jpe?g|png|tiff?)$/i.test(row.filename))) {
          privateCopy = path.join(dirs.tmp, `src-${randomBytes(6).toString("hex")}`);
          await fs.copyFile(file, privateCopy, fsConstants.COPYFILE_FICLONE);
          src = privateCopy;
        }
      }
      let input: string | Buffer = src;
      if (isHeic(row.filename)) input = await heicToJpeg(file);
      else if (isBmp(row.filename)) {
        const b = await bmpInput(file);
        input = b.input;
        bmpCleanup = b.cleanup;
      }
      // 先按文件头判定「是否流式安全」(决定像素上限与内存估算口径),再读元数据
      const ri = !isHeic(row.filename) && !isBmp(row.filename) && typeof input === "string" ? await rasterInfoFile(input) : null;
      capUsed = pixelCapMp(ri?.streamSafe, force);
      streamUsed = !!ri?.streamSafe;
      const opts = inputOptions(capUsed);
      const m = await sharp(input, opts).metadata();
      const swap = (m.orientation ?? 1) >= 5 && (m.orientation ?? 1) <= 8;
      const width = (swap ? m.height : m.width) ?? 0;
      const height = (swap ? m.width : m.height) ?? 0;
      // 探测阶段读不出尺寸的文件(只能按文件大小反推,不会被拒绝)到这里才第一次知道真实尺寸与编码布局:
      // 用真实估算再把关。超限在解码之前以 [LIMIT] 失败(不重试、不判为损坏);已校验流式解码的大图则放行。
      // 手动重试放宽到物理内存上限(hardLimitMB(true))
      const hardMax = hardLimitMB(force);
      if (width > 0 && height > 0 && (width * height) / 1e6 > capUsed) throw new Error(pixelLimitMessage(width, height, capUsed, { streamSafe: streamUsed, force }));
      if (hardMax > 0 && !isHeic(row.filename) && !isBmp(row.filename)) {
        const est = estimateMemory(
          { format: m.format, width, height, progressive: !!m.isProgressive, depth: m.depth, space: m.space, channels: m.channels, streamSafe: ri?.streamSafe },
          "derive",
          { filename: row.filename },
        );
        if (est.estMB > hardMax) throw new Error(limitMessage(est, hardMax, { force, ceilingMB: physicalCeilingMB() }));
      }
      patch.width = width;
      patch.height = height;
      patch.color = await makeDerived(id, input, opts);
      const r = await extractImageMeta(file, {
        format: isHeic(row.filename) ? "heic" : isBmp(row.filename) ? "bmp" : m.format,
        width, height, space: m.space, depth: m.depth, hasAlpha: m.hasAlpha, density: m.density,
        orientation: m.orientation, channels: m.channels, isPng: m.format === "png" && !isBmp(row.filename),
      }, (await getSite()).timezone);
      meta = r.meta;
      takenAt = r.takenAt;
    } else {
      const p = await videoGate(() => probeVideo(file, row.mime, row.size));
      // ffprobe 失败(伪造/损坏的视频)时不应标记 ready:没有时长、没有分辨率,
      // 封面也只是占位图,对用户是"看起来正常但打不开"的坏数据
      if (p.width === null && p.height === null && p.duration === null) {
        throw new Error("无法解析视频(ffprobe 失败,文件可能已损坏或不是有效视频)");
      }
      meta = p.meta;
      takenAt = p.takenAt;
      patch.width = p.width;
      patch.height = p.height;
      patch.duration = p.duration;
      const tmpPng = path.join(dirs.tmp, `frame-${randomBytes(6).toString("hex")}.png`);
      try {
        await fs.mkdir(dirs.tmp, { recursive: true });
        // 取第 1 秒的帧可能正好是黑场(片头黑帧),检测到纯黑就换时间点重试
        const candidates = [p.duration ? Math.min(1, p.duration / 2) : 0, 0];
        if (p.duration && p.duration > 4) candidates.push(p.duration * 0.25, p.duration * 0.75);
        let got = false;
        for (const at of candidates) {
          await videoGate(() => grabVideoFrame(file, tmpPng, at));
          if (!(await isBlankFrame(tmpPng))) {
            got = true;
            break;
          }
        }
        patch.color = await makeDerived(id, got ? tmpPng : PLACEHOLDER("VIDEO"));
      } catch {
        patch.color = await makeDerived(id, PLACEHOLDER("VIDEO"));
      } finally {
        await fs.unlink(tmpPng).catch(() => undefined);
      }
      // 趁本地物化路径仍在,检查 MP4 是否满足 Fast Start(moov 在 mdat 前),不满足则无损重封装到派生缓存
      await prewarmVideoFastStart(row, file);
    }

    if (takenAt && takenAt.getFullYear() >= 1990 && takenAt.getTime() < Date.now() + 86_400_000) {
      patch.takenAt = takenAt;
      patch.sortAt = takenAt;
    }
    await db
      .update(media)
      .set({ ...patch, meta, status: "ready", error: null, attempts: 0, processingStartedMs: null, searchText: buildSearchText(row.filename, meta) })
      .where(eq(media.id, id));
    clearForce(id); // 成功:这次手动重试的放宽标记用完即弃
    similarInvalidate(id); // 内容可能变化:旧指纹作废,索引器稍后重算(「找相似」)
    // WebDAV 媒体:连接配置了「派生文件放 WebDAV」时,上传缩略图/预览图并删除本地副本(失败保留本地)
    if (row.storage === "webdav") await offloadDerived(id, row.storage, row.storageKey, (v) => derivedPath(id, v)).catch(() => undefined);
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    // 触发输入像素上限(例如探测阶段读不到尺寸的格式):属于「超限」而非「损坏」,
    // 以 [LIMIT] 标记、不重试,并保证 corrupt.ts 不会自动物理删除原文件
    if (msg.startsWith("[LIMIT]")) {
      clearForce(id);
      await db.update(media).set({ status: "failed", processingStartedMs: null, error: msg.slice(0, 500) }).where(eq(media.id, id));
      return;
    }
    if (/pixel limit/i.test(msg)) {
      clearForce(id);
      const knob = streamUsed ? "MEDIA_MAX_STREAM_MP" : "MEDIA_MAX_INPUT_MP";
      await db
        .update(media)
        .set({ status: "failed", processingStartedMs: null, error: force ? `[LIMIT] 图片超过手动重试的像素上限 ${capUsed}MP,已无法再放宽` : `[LIMIT] 图片超过输入像素上限 ${capUsed}MP(可调大 ${knob},或点击「重新处理」放宽后再试一次)` })
        .where(eq(media.id, id));
      return;
    }
    await db
      .update(media)
      .set({ status: "failed", processingStartedMs: null, error: msg.slice(0, 500) })
      .where(eq(media.id, id));
    throw e;
  } finally {
    if (bmpCleanup) await bmpCleanup();
    if (privateCopy) await fs.unlink(privateCopy).catch(() => undefined);
    if (mat) await mat.cleanup();
  }
}
