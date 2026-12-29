// SPDX-License-Identifier: MIT
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { can, type AuthUser } from "../auth";
import { config } from "../config";
import { ApiError, E } from "../http";
import { AdmissionAbortError, AdmissionTimeoutError } from "../admission";
import { bmpInput, heicToJpeg } from "../media/derive";
import { estimateMemory, limitMessage, type ProbeMeta } from "../media/estimate";
import { hardLimitMB, physicalCeilingMB } from "../media/limits";
import { metaForRow } from "../media/probe";
import { extOf } from "../media/types";
import { getScheduler, limiter } from "../queue";
import { materialize } from "../storage";
import { genOf, invalidateHd } from "./cache";
import { securityLog } from "./guard";
import { ORIG_ID_RE, busyDirs, origDirOf, origShard, pruneOrigCache, readOrigInfo, touchOrig, type OrigInfo } from "./origcache";
import { loadVisibleImage, versionOf, type Row } from "./service";

/**
 * 原图原画预览(仅管理员,perm `original.view`,该权限 adminOnly,矩阵里不可分配给其他称号)。
 *
 *  GET /media/:id/original-info    → 判定模式并返回尺寸;大图时顺带触发后台切片生成
 *  GET /media/:id/original-tile    → 切片(DeepZoom 金字塔里的一块,`l`=层级 `x`/`y`=列/行)
 *  GET /media/:id/original-file    → 小图里浏览器不能直接显示的格式(HEIC/BMP/TIFF…)转成无损 PNG
 *
 * 模式:
 *  - direct:小图(≤16MP 且 ≤48MB)或动图,整张加载。浏览器原生格式直接走 /media/:id/file(原字节);其余格式走 original-file 转 PNG;
 *  - tiles :大图。首次访问由后台任务(串行 + 内存准入)用 sharp/libvips dzsave 逐行流式切成 512px 金字塔缓存到 cache/orig/,
 *            前端按当前视野与缩放只请求需要的层级与方块,先显示低层级再逐步细化(渐进式)。
 *
 * 安全:每个接口都在入口 requireOriginalView(服务端按称号判定,不接受下载密钥 / 令牌 / 前端自述),
 *       并且仍然走 loadVisibleImage(可见性 + missingAt);切片文件路径只由数字参数拼成,不接收任何路径字符串。
 */

export const ORIG_TILE_SIZE = 512;
const DIRECT_MAX_MP = 16;
const DIRECT_MAX_BYTES = 48 * 1024 * 1024;
const NATIVE_EXT = new Set(["jpg", "jpeg", "png", "apng", "gif", "webp", "avif"]);
const FAILED_KEEP_MS = 10 * 60 * 1000;

interface Job {
  state: "running" | "failed";
  startedAt: number;
  error?: string;
  code?: string;
  finishedAt?: number;
}
const g = globalThis as typeof globalThis & { __pgsOrigJobs?: Map<string, Job> };
/** 进程内切片任务表(key = `<id>.<ver>`);重启即丢,缓存目录里已完成的金字塔仍然有效 */
const jobs = (g.__pgsOrigJobs ??= new Map<string, Job>());
const gate = limiter(1, "orig");

/** 唯一的权限判定入口:称号经权限矩阵判定为 original.view(= 仅 admin)。游客/其它称号一律 403 */
export function requireOriginalView(user: AuthUser | null): asserts user is AuthUser {
  if (!user || !can(user, "original.view")) throw E.forbidden("原图原画预览仅管理员可用");
}

type Mode = "direct" | "tiles";

interface Prepared {
  row: Row;
  ver: string;
  meta: ProbeMeta;
  heic: boolean;
  bmp: boolean;
  mode: Mode;
  width: number | null;
  height: number | null;
}

async function prepare(id: string, user: AuthUser | null): Promise<Prepared> {
  requireOriginalView(user);
  if (!ORIG_ID_RE.test(id)) throw E.notFound("文件不存在");
  const row = await loadVisibleImage(id, user);
  if (!row) throw E.notFound("文件不存在");
  if (row.kind !== "image") throw E.badRequest("仅图片支持原图预览");
  const ver = await versionOf(row);
  if (!ver) {
    await invalidateHd(row.id);
    throw E.notFound("原文件不存在或已被移除");
  }
  const { meta, heic, bmp } = await metaForRow(row);
  const width = meta.width ?? row.width ?? null;
  const height = meta.height ?? row.height ?? null;
  const animated = (meta.pages ?? 1) > 1;
  const mp = width && height ? (width * height) / 1e6 : 0;
  const big = row.size > DIRECT_MAX_BYTES || mp > DIRECT_MAX_MP;
  return { row, ver, meta, heic, bmp, width, height, mode: animated || !big ? "direct" : "tiles" };
}

function directUrl(p: Prepared): string {
  const native = NATIVE_EXT.has(extOf(p.row.filename)) && !p.heic && !p.bmp;
  return native ? `/api/v1/media/${p.row.id}/file` : `/api/v1/media/${p.row.id}/original-file?v=${p.ver}`;
}

const noStore = {
  "cache-control": "private, no-store, max-age=0",
  vary: "Cookie, Authorization",
  "x-content-type-options": "nosniff",
  "x-robots-tag": "noindex, noimageindex",
  "cross-origin-resource-policy": "same-origin",
};

function admissionError(e: unknown): never {
  if (e instanceof AdmissionTimeoutError) throw new ApiError(503, "hd_busy", "服务器正忙(内存预算紧张),请稍后重试", { "retry-after": "5" });
  if (e instanceof AdmissionAbortError) throw new ApiError(499, "client_closed", "请求已取消");
  throw e;
}

/* ---------------------------------------------------------------- */
/* 切片金字塔生成                                                      */
/* ---------------------------------------------------------------- */

async function dirBytes(dir: string): Promise<number> {
  let total = 0;
  for (const ent of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) total += await dirBytes(p);
    else total += (await fs.stat(p).catch(() => null))?.size ?? 0;
  }
  return total;
}

/** 无损来源(PNG/TIFF/BMP/GIF 等)输出 PNG 瓦片,有损来源(JPEG/HEIC/AVIF/WebP)输出 q95 的 4:4:4 JPEG 瓦片(带透明通道一律 PNG) */
async function buildPyramid(p: Prepared, dir: string, gen0: number): Promise<void> {
  const { row } = p;
  const shard = origShard(row.id);
  await fs.mkdir(shard, { recursive: true });
  const tmp = `${dir}.tmp-${randomBytes(4).toString("hex")}`;
  busyDirs.add(tmp);
  await fs.mkdir(tmp, { recursive: true });
  const mat = await materialize(row.storage, row.storageKey);
  let bmpCleanup: (() => Promise<void>) | null = null;
  try {
    let input: string | Buffer = mat.path;
    if (p.heic) input = await heicToJpeg(mat.path, true);
    else if (p.bmp) {
      const b = await bmpInput(mat.path);
      input = b.input;
      bmpCleanup = b.cleanup;
    }
    const md = await sharp(input, { failOn: "none", limitInputPixels: false }).metadata();
    const lossy = ["jpeg", "heif", "avif", "webp"].includes(md.format ?? "") || p.heic;
    const png = !lossy || !!md.hasAlpha;
    const out = path.join(tmp, "p");
    const run = (sequentialRead: boolean) => {
      const s = sharp(input, { failOn: "none", limitInputPixels: false, sequentialRead }).rotate();
      return (png ? s.png({ compressionLevel: 3 }) : s.jpeg({ quality: 95, chromaSubsampling: "4:4:4" }))
        .tile({ size: ORIG_TILE_SIZE, overlap: 0, layout: "dz" })
        .toFile(`${out}.dz`);
    };
    try {
      await run(true);
    } catch (e) {
      // 需要随机访问的 EXIF 旋转(5~8)在顺序读下会报 out-of-order,退回整图随机读(内存由准入预算覆盖)
      if (!/out of order|sequential|vips/i.test(String((e as Error)?.message))) throw e;
      await fs.rm(path.join(tmp, "p_files"), { recursive: true, force: true });
      await run(false);
    }
    const dzi = await fs.readFile(`${out}.dzi`, "utf8");
    const width = Number(/Width="(\d+)"/.exec(dzi)?.[1]);
    const height = Number(/Height="(\d+)"/.exec(dzi)?.[1]);
    const fmt = /Format="(\w+)"/.exec(dzi)?.[1];
    if (!(width > 0 && height > 0) || (fmt !== "jpeg" && fmt !== "png")) throw new Error("切片结果校验失败");
    const info: OrigInfo = {
      width,
      height,
      tileSize: ORIG_TILE_SIZE,
      maxLevel: Math.ceil(Math.log2(Math.max(width, height))),
      ext: fmt,
      bytes: await dirBytes(tmp),
      createdAt: Date.now(),
    };
    await fs.rm(`${out}.dzi`, { force: true });
    await fs.writeFile(path.join(tmp, "info.json"), JSON.stringify(info));
    if (genOf(row.id) !== gen0) throw new Error("文件在切片期间发生了变化,请重试");
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rename(tmp, dir);
  } finally {
    busyDirs.delete(tmp);
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    if (bmpCleanup) await bmpCleanup();
    await mat.cleanup();
  }
}

function startJob(p: Prepared, user: AuthUser, ip: string, retry: boolean): Job {
  const key = `${p.row.id}.${p.ver}`;
  const old = jobs.get(key);
  if (old && (old.state === "running" || (!retry && Date.now() - (old.finishedAt ?? 0) < FAILED_KEEP_MS))) return old;
  const job: Job = { state: "running", startedAt: Date.now() };
  jobs.set(key, job);
  if (jobs.size > 200) for (const [k, j] of jobs) if (j.state === "failed") jobs.delete(k);
  const dir = origDirOf(p.row.id, p.ver);
  busyDirs.add(dir);
  const gen0 = genOf(p.row.id);
  void securityLog("original_prepare", { ip, user: user.id, media: p.row.id, detail: `${p.width ?? "?"}x${p.height ?? "?"} ${p.row.size}B` }, `orig:${p.row.id}`);
  void (async () => {
    try {
      const est = estimateMemory({ ...p.meta, pages: 1 }, p.heic ? "heic" : p.bmp ? "bmp" : "hd-miss", { filename: p.row.filename });
      const hard = hardLimitMB(true); // 管理员手动查看:与「重新处理」一样放宽到物理内存上限
      if (hard > 0 && est.estMB > hard) throw Object.assign(new Error(limitMessage(est, hard, { force: true, ceilingMB: physicalCeilingMB() })), { code: "orig_too_large" });
      await gate(() =>
        getScheduler().withHd(est.estMB, () => buildPyramid(p, dir, gen0), { timeoutMs: 180_000 }),
      );
      jobs.delete(key);
      void pruneOrigCache(dir).catch(() => undefined);
    } catch (e) {
      job.state = "failed";
      job.finishedAt = Date.now();
      job.code = (e as { code?: string }).code ?? "orig_failed";
      job.error =
        e instanceof AdmissionTimeoutError ? "服务器正忙(内存预算紧张),请稍后重试" : e instanceof AdmissionAbortError ? "已取消" : (e as Error).message || "切片生成失败";
      console.error("[orig] pyramid failed", p.row.id, job.error);
    } finally {
      busyDirs.delete(dir);
    }
  })();
  return job;
}

/* ---------------------------------------------------------------- */
/* 对外入口                                                           */
/* ---------------------------------------------------------------- */

export async function originalInfo(id: string, user: AuthUser | null, ip: string, retry: boolean) {
  const p = await prepare(id, user);
  const base = { id: p.row.id, version: p.ver, size: p.row.size, format: extOf(p.row.filename), width: p.width, height: p.height, mode: p.mode };
  if (p.mode === "direct") return { ...base, state: "ready" as const, url: directUrl(p) };
  const dir = origDirOf(p.row.id, p.ver);
  const info = await readOrigInfo(dir);
  if (info) {
    touchOrig(dir);
    return {
      ...base,
      width: info.width,
      height: info.height,
      state: "ready" as const,
      tiles: { tileSize: info.tileSize, maxLevel: info.maxLevel, ext: info.ext, bytes: info.bytes },
    };
  }
  const job = startJob(p, user!, ip, retry);
  if (job.state === "failed") return { ...base, state: "failed" as const, error: job.error ?? "切片生成失败", errorCode: job.code ?? "orig_failed" };
  return { ...base, state: "preparing" as const, startedAt: job.startedAt, elapsedMs: Date.now() - job.startedAt };
}

const INT = /^\d{1,6}$/;

export async function serveOriginalTile(id: string, user: AuthUser | null, q: URLSearchParams): Promise<Response> {
  const p = await prepare(id, user);
  const l = q.get("l") ?? "";
  const x = q.get("x") ?? "";
  const y = q.get("y") ?? "";
  if (!INT.test(l) || !INT.test(x) || !INT.test(y)) throw E.badRequest("切片参数无效");
  const dir = origDirOf(p.row.id, p.ver);
  const info = await readOrigInfo(dir);
  if (!info) throw new ApiError(404, "original_not_ready", "原图切片尚未生成");
  const [L, X, Y] = [Number(l), Number(x), Number(y)];
  if (L > info.maxLevel) throw E.notFound("切片不存在");
  const k = 2 ** (info.maxLevel - L);
  const cols = Math.ceil(Math.ceil(info.width / k) / info.tileSize);
  const rows = Math.ceil(Math.ceil(info.height / k) / info.tileSize);
  if (X >= cols || Y >= rows) throw E.notFound("切片不存在");
  let buf: Buffer;
  try {
    buf = await fs.readFile(path.join(dir, "p_files", String(L), `${X}_${Y}.${info.ext}`));
  } catch {
    throw E.notFound("切片不存在");
  }
  touchOrig(dir);
  return new Response(buf as unknown as BodyInit, {
    headers: {
      "content-type": info.ext === "png" ? "image/png" : "image/jpeg",
      "content-length": String(buf.length),
      // 管理员专属内容:只允许浏览器私有缓存(URL 含版本号,文件变化后 URL 自动变化);共享缓存不得保存
      "cache-control": "private, max-age=600",
      vary: "Cookie, Authorization",
      "x-content-type-options": "nosniff",
      "x-robots-tag": "noindex, noimageindex",
      "cross-origin-resource-policy": "same-origin",
    },
  });
}

/** 小图里浏览器不能直接显示的格式:转成无损 PNG(带 EXIF 方向校正) */
export async function serveOriginalFile(id: string, user: AuthUser | null): Promise<Response> {
  const p = await prepare(id, user);
  if (p.mode !== "direct") throw new ApiError(413, "original_use_tiles", "该图片较大,请使用切片模式查看");
  const est = estimateMemory({ ...p.meta, pages: 1 }, p.heic ? "heic" : p.bmp ? "bmp" : "hd-miss", { filename: p.row.filename });
  const hard = hardLimitMB(true);
  if (hard > 0 && est.estMB > hard) throw new ApiError(413, "hd_too_large", limitMessage(est, hard, { force: true, ceilingMB: physicalCeilingMB() }));
  let out: Buffer;
  try {
    out = await getScheduler().withHd(
      est.estMB,
      () =>
        gate(async () => {
          const mat = await materialize(p.row.storage, p.row.storageKey);
          let cleanup: (() => Promise<void>) | null = null;
          try {
            let input: string | Buffer;
            if (p.heic) input = await heicToJpeg(mat.path, true);
            else if (p.bmp) {
              const b = await bmpInput(mat.path);
              input = b.input;
              cleanup = b.cleanup;
            } else input = await fs.readFile(mat.path); // ≤48MB:读入内存,避免外部程序截断文件导致 mmap SIGBUS
            return await sharp(input, { failOn: "none", limitInputPixels: Math.max(64, config.media.maxInputMp) * 1_000_000 })
              .rotate()
              .png({ compressionLevel: 6 })
              .toBuffer();
          } finally {
            if (cleanup) await cleanup();
            await mat.cleanup();
          }
        }),
      { timeoutMs: 60_000 },
    );
  } catch (e) {
    admissionError(e);
  }
  return new Response(out as unknown as BodyInit, {
    // B7:这是 sharp 重编码后的显示用 PNG,不是原始字节;x-pgs-rendered 让脚本能识别(要原始字节请用 GET /media/:id/file)
    headers: { ...noStore, "content-type": "image/png", "content-length": String(out.length), "content-disposition": `inline; filename="${p.row.id}-original.png"`, "x-pgs-rendered": "1", "x-pgs-source": "derived" },
  });
}
