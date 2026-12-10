// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { jobs } from "@/db/schema";
import type { AuthUser } from "../auth";
import { config, dirs } from "../config";
import { ApiError, E } from "../http";
import { DAY_MS, cleanPassword, deleteJobRow, getJob, insertJob, isJobId, jobLog, mayTouch, newJobId, patchJob, patchParams, paramsOf, sealSecret, type JobRow } from "./jobs";

/**
 * 压缩包分片上传会话(落盘在 DATA_DIR/jobs/<jobId>/):
 *   data.part   预分配的稀疏文件,每个分片按偏移直接写入(无需合并,合并 = 一次 rename)
 *   ok/<序号>   分片写完整后的标记(断点续传以它为准)
 *   archive.zip 全部分片到齐后改名得到的压缩包本体;解压全部成功后删除
 *
 * 断点续传:init 时按「用户 + 文件名 + 大小 + 修改时间」指纹查找 24 小时内未完成的同一压缩包,命中则只补传缺失分片;
 * 24 小时内没有再次上传 → maintenance.ts 的清扫器删除残留(分片与记录)。
 */

export const sessionDir = (id: string) => path.join(dirs.jobs, id);
export const archivePath = (id: string) => path.join(sessionDir(id), "archive.zip");
const partFile = (id: string) => path.join(sessionDir(id), "data.part");
const okDir = (id: string) => path.join(sessionDir(id), "ok");

const MAX_PER_USER = 4;
const MAX_TOTAL = 40;
const MAX_CHUNKS = 100_000;

export const archiveChunkBytes = () => (config.uploadChunkMb > 0 ? config.uploadChunkMb : 50) * 1024 * 1024;

/** 最近一次落库活动时间(节流:同一任务 5 秒内只写一次库) */
const lastTouch = new Map<string, number>();

export type ArchiveInit = Record<string, unknown>;

async function freeBytes(): Promise<number | null> {
  const st = await fs.statfs(dirs.jobs).catch(() => null);
  return st ? Number(st.bavail) * Number(st.bsize) : null;
}

async function receivedOf(id: string): Promise<number[]> {
  const names = await fs.readdir(okDir(id)).catch(() => [] as string[]);
  return names.filter((n) => /^\d+$/.test(n)).map(Number).sort((a, b) => a - b);
}

function publicSession(row: JobRow, received: number[], resumed: boolean) {
  const p = paramsOf(row);
  return { jobId: row.id, chunkSize: Number(p.chunkSize), total: Number(p.total), size: Number(p.size), received, resumed };
}

/** 声明一个压缩包上传:命中 24 小时内的同一压缩包 → 断点续传;否则新建会话 */
export async function initArchive(user: AuthUser, input: ArchiveInit) {
  const filename = typeof input.filename === "string" ? input.filename.trim().slice(0, 255) : "";
  if (!filename) throw E.badRequest("缺少 filename");
  if (!/\.zip$/i.test(filename)) throw E.badRequest("目前仅支持 .zip 压缩包(支持 ZIP64 与加密 ZIP)", "archive_type");
  const size = Number(input.size);
  if (!Number.isSafeInteger(size) || size <= 0) throw E.badRequest("size 必须是正整数(字节)");
  if (config.archiveMaxMb > 0 && size > config.archiveMaxMb * 1024 * 1024) throw E.payloadTooLarge(`压缩包超过 ARCHIVE_MAX_MB(${config.archiveMaxMb}MB)限制`);
  const chunkSize = archiveChunkBytes();
  const total = Math.ceil(size / chunkSize);
  if (total > MAX_CHUNKS) throw E.badRequest(`分片数过多(${total}),请调大 UPLOAD_CHUNK_MB`);
  const album = typeof input.album === "string" && input.album ? input.album : null;
  const storage = typeof input.storage === "string" && input.storage ? input.storage : "local";
  const autoSub = input.autoSub === true;
  const duplicate = input.duplicate === "keep" ? "keep" : "skip";
  const keepName = input.keepName === true;
  const fingerprint = createHash("sha256").update([user.id, filename, size, String(input.lastModified ?? "")].join("\0")).digest("hex");

  await fs.mkdir(dirs.jobs, { recursive: true });
  const since = new Date(Date.now() - DAY_MS);
  const [hit] = await db
    .select()
    .from(jobs)
    .where(and(eq(jobs.kind, "extract"), eq(jobs.status, "uploading"), eq(jobs.fingerprint, fingerprint), eq(jobs.ownerId, user.id), gt(jobs.updatedAt, since)))
    .limit(1);
  if (hit) {
    if (await fs.stat(partFile(hit.id)).then((s) => s.isFile(), () => false)) {
      // 续传时目标参数以最新一次为准(用户可能换了相册/选项)
      await patchParams(hit, { album, storage, autoSub, duplicate, keepName });
      await patchJob(hit.id, { title: filename });
      return publicSession({ ...hit, params: { ...paramsOf(hit), album, storage, autoSub, duplicate, keepName } }, await receivedOf(hit.id), true);
    }
    await deleteJobRow(hit.id); // 残留记录但数据已丢:作废后新建
  }

  const mine = await db.select({ n: sql<number>`count(*)` }).from(jobs).where(and(eq(jobs.kind, "extract"), eq(jobs.status, "uploading"), eq(jobs.ownerId, user.id)));
  if (Number(mine[0]?.n ?? 0) >= MAX_PER_USER) throw E.tooMany(`未完成的压缩包上传过多(上限 ${MAX_PER_USER} 个),请先完成或取消`, 30);
  const all = await db.select({ n: sql<number>`count(*)` }).from(jobs).where(and(eq(jobs.kind, "extract"), eq(jobs.status, "uploading")));
  if (Number(all[0]?.n ?? 0) >= MAX_TOTAL) throw E.tooMany("同时进行的压缩包上传过多,请稍后再试", 30);
  // 峰值占用 ≈ 压缩包本体 + 解压中单个文件(+ 入库复制),要求留出 minFreeDiskMb
  const free = await freeBytes();
  if (free !== null && free < size + config.minFreeDiskMb * 1048576) {
    throw new ApiError(507, "insufficient_storage", `服务器剩余空间不足(${Math.round(free / 1048576)}MB),已拒绝上传`);
  }

  const id = newJobId();
  await fs.mkdir(okDir(id), { recursive: true });
  const fh = await fs.open(partFile(id), "w");
  try {
    await fh.truncate(size); // 稀疏预分配
  } finally {
    await fh.close();
  }
  await insertJob({
    id, kind: "extract", ownerId: user.id, ownerName: user.username, status: "uploading", title: filename, fingerprint,
    totalBytes: size, params: { filename, size, chunkSize, total, album, storage, autoSub, duplicate, keepName, background: false },
  });
  await jobLog("archive.init", { id, user: user.username, filename, size });
  const row = (await getJob(id))!;
  return publicSession(row, [], false);
}

async function loadUploading(id: string, user: AuthUser): Promise<JobRow> {
  if (!isJobId(id)) throw E.notFound("上传会话不存在或已过期");
  const row = await getJob(id);
  if (!row || row.kind !== "extract" || !mayTouch(row, user)) throw E.notFound("上传会话不存在或已过期");
  if (row.status !== "uploading") throw E.conflict("该压缩包已上传完成");
  return row;
}

/** 已收分片(断点续传) */
export async function archiveStatus(id: string, user: AuthUser) {
  const row = await loadUploading(id, user);
  return publicSession(row, await receivedOf(id), false);
}

/** 接收一个分片:按偏移流式写入预分配文件,长度严格等于应有大小才写入完成标记;同序号重传幂等,可并行、可乱序 */
export async function saveArchiveChunk(id: string, user: AuthUser, indexRaw: string | null, req: Request) {
  const row = await loadUploading(id, user);
  const p = paramsOf(row);
  const total = Number(p.total);
  const chunkSize = Number(p.chunkSize);
  const size = Number(p.size);
  const index = Number(indexRaw);
  if (indexRaw === null || !Number.isInteger(index) || index < 0 || index >= total) throw E.badRequest(`index 必须是 0..${total - 1} 的整数`);
  const expected = index === total - 1 ? size - chunkSize * (total - 1) : chunkSize;
  const declared = req.headers.get("content-length");
  if (declared !== null && Number(declared) !== expected) throw E.badRequest(`第 ${index} 片大小应为 ${expected} 字节,实际声明 ${declared}`, "chunk_size_mismatch");
  if (!req.body) throw E.badRequest("缺少分片数据");

  // 重传:先撤销旧标记,写完再补上
  await fs.unlink(path.join(okDir(id), String(index))).catch(() => undefined);
  let got = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      got += chunk.length;
      if (got > expected) cb(E.payloadTooLarge(`第 ${index} 片超过应有大小(${expected} 字节)`));
      else cb(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(req.body as never), counter, createWriteStream(partFile(id), { flags: "r+", start: index * chunkSize }));
  if (got !== expected) throw E.badRequest(`第 ${index} 片大小应为 ${expected} 字节,实际收到 ${got}`, "chunk_size_mismatch");
  await fs.writeFile(path.join(okDir(id), String(index)), "");
  const now = Date.now();
  if (now - (lastTouch.get(id) ?? 0) > 5000) {
    lastTouch.set(id, now);
    await patchJob(id, {});
  }
  return { index, size: got };
}

/** 分片到齐:改名为 archive.zip、记录密码与目标选项,返回待解压的任务行(由调用方入队) */
export async function completeArchive(id: string, user: AuthUser, body: { password?: unknown; album?: unknown; autoSub?: unknown; duplicate?: unknown; keepName?: unknown }): Promise<JobRow> {
  const row = await loadUploading(id, user);
  const p = paramsOf(row);
  const have = new Set(await receivedOf(id));
  const missing: number[] = [];
  for (let i = 0; i < Number(p.total); i++) if (!have.has(i)) missing.push(i);
  if (missing.length) throw new ApiError(409, "chunks_missing", `还缺 ${missing.length} 个分片(如第 ${missing.slice(0, 5).join(", ")} 片),请补传后重试`);
  const pw = cleanPassword(body.password);
  if (pw === "") throw E.badRequest("密码无效(1~128 个字符,不含控制字符)");
  const st = await fs.stat(partFile(id)).catch(() => null);
  if (!st || st.size !== Number(p.size)) throw E.conflict("服务器上的压缩包数据不完整,请重新上传");
  await fs.rename(partFile(id), archivePath(id));
  await fs.rm(okDir(id), { recursive: true, force: true }).catch(() => undefined);
  lastTouch.delete(id);
  const next: Record<string, unknown> = { ...p, hasPw: !!pw };
  if (typeof body.album === "string") next.album = body.album || null;
  if (typeof body.autoSub === "boolean") next.autoSub = body.autoSub;
  if (body.duplicate === "keep" || body.duplicate === "skip") next.duplicate = body.duplicate;
  if (typeof body.keepName === "boolean") next.keepName = body.keepName;
  if (pw) next.pw = sealSecret(pw);
  else delete next.pw;
  await patchJob(id, { status: "queued", stage: "上传完成,等待解压", params: next, doneBytes: 0, totalBytes: 0 });
  await jobLog("archive.uploaded", { id, user: user.username, filename: p.filename, size: p.size });
  return (await getJob(id))!;
}

/** 取消上传:删除分片与记录 */
export async function cancelUpload(row: JobRow): Promise<void> {
  await fs.rm(sessionDir(row.id), { recursive: true, force: true }).catch(() => undefined);
  lastTouch.delete(row.id);
  await deleteJobRow(row.id);
  await jobLog("archive.cancel", { id: row.id, filename: paramsOf(row).filename });
}

/** 清扫器用:删除超过 24 小时没有再次上传的未完成会话 */
export async function sweepStaleUploads(): Promise<number> {
  const stale = await db
    .select()
    .from(jobs)
    .where(and(eq(jobs.kind, "extract"), inArray(jobs.status, ["uploading"]), sql`${jobs.updatedAt} < ${new Date(Date.now() - DAY_MS)}`));
  for (const row of stale) {
    await fs.rm(sessionDir(row.id), { recursive: true, force: true }).catch(() => undefined);
    await deleteJobRow(row.id);
    await jobLog("archive.stale_cleared", { id: row.id, user: row.ownerName, filename: paramsOf(row).filename, reason: "超过 24 小时未续传,压缩包残留已自动清除" });
  }
  return stale.length;
}
