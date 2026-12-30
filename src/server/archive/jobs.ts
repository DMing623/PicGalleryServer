// SPDX-License-Identifier: MIT
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { and, desc, eq, gt, inArray, isNull, lt, ne, notLike, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { banners, jobs } from "@/db/schema";
import { observerSince, securityFloor } from "../devices";
import type { AuthUser } from "../auth";
import { config, dirs } from "../config";

/**
 * 后台任务公共设施:任务表读写、进程内实时进度、串行泳道、密码加密保存、全局横幅、任务日志。
 * 任务种类:extract(压缩包上传 + 解压入库)、pack(相册/文件打包分享)、fetch(直链后台下载入库)。
 */

export type JobRow = typeof jobs.$inferSelect;
export type JobKind = "extract" | "pack" | "fetch" | "import";
export type JobStatus = "uploading" | "downloading" | "queued" | "running" | "done" | "failed" | "canceled" | "expired";

export interface JobStats {
  created?: number;
  duplicate?: number;
  skipped?: number;
  failed?: number;
  albums?: number;
  missing?: number;
  /** 压缩包是否仍保留在服务器(部分失败时保留 24 小时供重试) */
  archiveRetained?: boolean;
  errors?: Array<{ name: string; error: string }>;
  /** fetch 任务:正在下载的各文件完成度之和(0..并发数),与 doneFiles 合成总进度 */
  curPct?: number;
  /** 压缩包直链下载:当前下载速度(字节/秒,指数平滑) */
  speed?: number;
}

interface Live {
  stage?: string;
  doneFiles?: number;
  totalFiles?: number;
  doneBytes?: number;
  totalBytes?: number;
  stats?: JobStats;
  dirty: boolean;
}

interface Registry {
  live: Map<string, Live>;
  aborts: Map<string, AbortController>;
  flushTimer: NodeJS.Timeout | null;
  lanes: Map<string, Promise<unknown>>;
}

const g = globalThis as typeof globalThis & { __pgsJobs?: Registry };
const reg: Registry = (g.__pgsJobs ??= { live: new Map(), aborts: new Map(), flushTimer: null, lanes: new Map() });

export const DAY_MS = 24 * 3600_000;

export const newJobId = () => randomBytes(12).toString("hex");
export const isJobId = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{24}$/.test(v);

/* ---------- 任务表 ---------- */

export async function getJob(id: string): Promise<JobRow | null> {
  const [row] = await db.select().from(jobs).where(eq(jobs.id, id)).limit(1);
  return row ?? null;
}

export async function patchJob(id: string, patch: Partial<typeof jobs.$inferInsert>): Promise<void> {
  await db.update(jobs).set({ ...patch, updatedAt: new Date() }).where(eq(jobs.id, id));
}

export async function insertJob(values: typeof jobs.$inferInsert): Promise<void> {
  await db.insert(jobs).values(values);
}

export async function deleteJobRow(id: string): Promise<void> {
  reg.live.delete(id);
  await db.delete(jobs).where(eq(jobs.id, id));
}

/** 任务所属者或管理员才能操作 */
export function mayTouch(row: JobRow, user: AuthUser): boolean {
  return row.ownerId === user.id || user.role === "admin";
}

export function paramsOf(row: JobRow): Record<string, unknown> {
  return (row.params && typeof row.params === "object" ? row.params : {}) as Record<string, unknown>;
}

export async function patchParams(row: JobRow, patch: Record<string, unknown>): Promise<void> {
  await patchJob(row.id, { params: { ...paramsOf(row), ...patch } });
}

/* ---------- 实时进度(内存)+ 节流落库 ---------- */

export function progress(id: string, p: Omit<Live, "dirty">): void {
  const cur = reg.live.get(id) ?? { dirty: false };
  Object.assign(cur, p, { dirty: true });
  reg.live.set(id, cur);
  if (!reg.flushTimer) {
    reg.flushTimer = setInterval(() => void flushLive().catch(() => undefined), 2000);
    reg.flushTimer.unref?.();
  }
}

async function flushLive(): Promise<void> {
  for (const [id, l] of reg.live) {
    if (!l.dirty) continue;
    l.dirty = false;
    await db
      .update(jobs)
      .set({
        stage: l.stage ?? "",
        ...(l.doneFiles !== undefined ? { doneFiles: l.doneFiles } : {}),
        ...(l.totalFiles !== undefined ? { totalFiles: l.totalFiles } : {}),
        ...(l.doneBytes !== undefined ? { doneBytes: l.doneBytes } : {}),
        ...(l.totalBytes !== undefined ? { totalBytes: l.totalBytes } : {}),
        ...(l.stats ? { stats: l.stats } : {}),
        updatedAt: new Date(),
      })
      .where(eq(jobs.id, id))
      .catch(() => undefined);
  }
}

/** 任务结束:丢弃实时状态(之后以数据库为准) */
export function dropLive(id: string): void {
  reg.live.delete(id);
  reg.aborts.delete(id);
}

/** 把进程内的实时进度叠加到数据库行上 */
export function overlay(row: JobRow): JobRow {
  const l = reg.live.get(row.id);
  if (!l || (row.status !== "running" && row.status !== "queued" && row.status !== "downloading")) return row;
  return {
    ...row,
    stage: l.stage ?? row.stage,
    doneFiles: l.doneFiles ?? row.doneFiles,
    totalFiles: l.totalFiles ?? row.totalFiles,
    doneBytes: l.doneBytes ?? row.doneBytes,
    totalBytes: l.totalBytes ?? row.totalBytes,
    stats: (l.stats ?? row.stats) as typeof row.stats,
  };
}

export function abortOf(id: string): AbortController {
  let c = reg.aborts.get(id);
  if (!c) {
    c = new AbortController();
    reg.aborts.set(id, c);
  }
  return c;
}

export function abortJob(id: string): boolean {
  const c = reg.aborts.get(id);
  if (!c) return false;
  c.abort();
  return true;
}

export const isRunningHere = (id: string) => reg.aborts.has(id);

/** 串行泳道:同一泳道里的任务一个接一个执行(解压 / 打包各一条,避免 CPU 与磁盘被同时打满) */
export function inLane(name: string, fn: () => Promise<void>): void {
  const prev = reg.lanes.get(name) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  reg.lanes.set(name, next);
  void next.catch(() => undefined).finally(() => {
    if (reg.lanes.get(name) === next) reg.lanes.delete(name);
  });
}

/* ---------- 密码:加密后保存(重启可继续),不在任何接口返回 ---------- */

function sealKey(): Buffer {
  return createHash("sha256").update(`pgs-job-seal\0${config.sessionSecret}`).digest();
}

export function sealSecret(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", sealKey(), iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"), ct.toString("base64url")].join(".");
}

export function openSecret(sealed: unknown): string | null {
  if (typeof sealed !== "string") return null;
  const [v, iv, tag, ct] = sealed.split(".");
  if (v !== "v1" || !iv || !tag || !ct) return null;
  try {
    const d = createDecipheriv("aes-256-gcm", sealKey(), Buffer.from(iv, "base64url"));
    d.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([d.update(Buffer.from(ct, "base64url")), d.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/** 密码校验:1~128 个字符,不含控制字符 */
export function cleanPassword(v: unknown): string | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string" || v.length > 128 || /[\u0000-\u001f\u007f]/.test(v)) return "";
  return v;
}

/* ---------- 全局横幅 ---------- */

export async function addBanner(b: { userId: string; kind: "success" | "error" | "info"; title: string; body?: string; link?: string | null; jobId?: string }): Promise<void> {
  await db.insert(banners).values({ id: randomBytes(10).toString("hex"), userId: b.userId, kind: b.kind, title: b.title.slice(0, 200), body: (b.body ?? "").slice(0, 2000), link: b.link ?? null, jobId: b.jobId ?? null });
}

/** 成功类横幅保留 24 小时后自动过期(不再弹出);错误必须保留到人工确认 */
const SUCCESS_BANNER_TTL_MS = 24 * 3600_000;

export interface BannerAgg {
  tasks: number;
  created: number;
  duplicate: number;
  failed: number;
  errors: Array<{ name: string; error: string }>;
}

const BANNER_ERR_KEEP = 5;

/** 合并横幅:同一用户下同 dedupeKey 且未确认的横幅只保留一条,新事件累加(A10 P0:100 个任务 → 1 张汇总卡) */
export async function mergeBanner(b: {
  userId: string;
  dedupeKey: string;
  title: (a: BannerAgg) => string;
  body: (a: BannerAgg) => string;
  link?: string | null;
  add: Partial<Omit<BannerAgg, "tasks">> & { errors?: BannerAgg["errors"] };
}): Promise<void> {
  const [cur] = await db
    .select()
    .from(banners)
    .where(and(eq(banners.userId, b.userId), eq(banners.dedupeKey, b.dedupeKey), isNull(banners.ackedAt)))
    .limit(1);
  const prev = (cur?.meta ?? null) as Partial<BannerAgg> | null;
  const agg: BannerAgg = {
    tasks: (prev?.tasks ?? 0) + 1,
    created: (prev?.created ?? 0) + (b.add.created ?? 0),
    duplicate: (prev?.duplicate ?? 0) + (b.add.duplicate ?? 0),
    failed: (prev?.failed ?? 0) + (b.add.failed ?? 0),
    errors: [...(prev?.errors ?? []), ...(b.add.errors ?? [])].slice(0, BANNER_ERR_KEEP),
  };
  const kind = agg.failed > 0 ? "error" : "success";
  const patch = { kind, title: b.title(agg).slice(0, 200), body: b.body(agg).slice(0, 2000), link: b.link ?? null, meta: agg };
  if (cur) await db.update(banners).set({ ...patch, createdAt: new Date() }).where(eq(banners.id, cur.id));
  else await db.insert(banners).values({ id: randomBytes(10).toString("hex"), userId: b.userId, dedupeKey: b.dedupeKey, ...patch });
}

function bannerWhere(userId: string, observer: number) {
  // 安全告警(sec:…)只给比该新设备更早受信任的会话看,见 server/devices.ts
  const visible = or(isNull(banners.dedupeKey), notLike(banners.dedupeKey, "sec:%"), gt(banners.dedupeKey, securityFloor(observer)));
  const cutoff = new Date(Date.now() - SUCCESS_BANNER_TTL_MS);
  return and(eq(banners.userId, userId), isNull(banners.ackedAt), or(ne(banners.kind, "success"), gt(banners.createdAt, cutoff)), visible);
}

/** 未确认横幅:最新在前,支持 limit(1~200,默认 50)与游标分页(cursor = 上一页最后一条的 createdAt ISO) */
export async function listBanners(userId: string, opts: { limit?: number; cursor?: string | null; sid?: string } = {}) {
  const observer = await observerSince(userId, opts.sid);
  const limit = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 50)));
  const cur = opts.cursor ? new Date(opts.cursor) : null;
  const where = cur && !Number.isNaN(cur.getTime()) ? and(bannerWhere(userId, observer), lt(banners.createdAt, cur)) : bannerWhere(userId, observer);
  const rows = await db.select().from(banners).where(where).orderBy(desc(banners.createdAt)).limit(limit + 1);
  const [t] = await db.select({ n: sql<number>`count(*)` }).from(banners).where(bannerWhere(userId, observer));
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return { items, total: Number(t?.n ?? 0), nextCursor: rows.length > limit && last ? new Date(last.createdAt as unknown as string).toISOString() : null };
}

export async function ackBanner(userId: string, id: string, sid?: string): Promise<boolean> {
  const observer = await observerSince(userId, sid);
  const rows = await db.select({ id: banners.id, key: banners.dedupeKey }).from(banners).where(and(eq(banners.id, id), eq(banners.userId, userId))).limit(1);
  if (rows[0]?.key?.startsWith("sec:") && !(rows[0].key > securityFloor(observer))) return false;
  if (!rows.length) return false;
  await db.update(banners).set({ ackedAt: new Date() }).where(eq(banners.id, id));
  return true;
}

/** 全部确认(可按 kind 过滤;before = 只确认 createdAt 不晚于该时刻的,避免误清刚到的失败通知) */
export async function ackAllBanners(userId: string, opts: { kind?: string | null; before?: string | null; sid?: string } = {}): Promise<number> {
  const observer = await observerSince(userId, opts.sid);
  // 本会话看不到的安全告警不能被「全部确认」顺带清掉
  const conds = [eq(banners.userId, userId), isNull(banners.ackedAt), or(isNull(banners.dedupeKey), notLike(banners.dedupeKey, "sec:%"), gt(banners.dedupeKey, securityFloor(observer)))!];
  if (opts.kind === "success" || opts.kind === "error" || opts.kind === "info") conds.push(eq(banners.kind, opts.kind));
  if (opts.before) {
    const d = new Date(opts.before);
    if (!Number.isNaN(d.getTime())) conds.push(lt(banners.createdAt, new Date(d.getTime() + 1)));
  }
  const open = await db.select({ id: banners.id }).from(banners).where(and(...conds));
  if (!open.length) return 0;
  const now = new Date();
  for (let i = 0; i < open.length; i += 500) {
    const ids = open.slice(i, i + 500).map((r) => r.id);
    await db.update(banners).set({ ackedAt: now }).where(and(eq(banners.userId, userId), inArray(banners.id, ids)));
  }
  return open.length;
}

/* ---------- 任务日志(logs/jobs.log,JSON Lines,>5MB 轮转一次) ---------- */

export async function jobLog(event: string, data: Record<string, unknown>): Promise<void> {
  try {
    const file = path.join(dirs.logs, "jobs.log");
    const st = await fs.stat(file).catch(() => null);
    if (st && st.size > 5 * 1024 * 1024) await fs.rename(file, `${file}.1`).catch(() => undefined);
    await fs.mkdir(dirs.logs, { recursive: true });
    await fs.appendFile(file, `${JSON.stringify({ t: new Date().toISOString(), event, ...data })}\n`);
  } catch {
    /* 日志失败不影响业务 */
  }
}

/* ---------- 对外 DTO ---------- */

export function jobDto(raw: JobRow) {
  const row = overlay(raw);
  const p = paramsOf(row);
  const expired = row.status === "expired";
  const ready = row.kind === "pack" && row.status === "done" && !!row.token;
  return {
    id: row.id,
    kind: row.kind as JobKind,
    status: row.status as JobStatus,
    title: row.title,
    stage: row.stage,
    progress: { doneFiles: row.doneFiles, totalFiles: row.totalFiles, doneBytes: row.doneBytes, totalBytes: row.totalBytes },
    stats: (row.stats ?? {}) as JobStats,
    error: row.error,
    owner: { id: row.ownerId, name: row.ownerName },
    background: p.background === true,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    finishedAt: row.finishedAt,
    clearedAt: row.clearedAt,
    params: {
      album: (p.album as string | null | undefined) ?? null,
      albumName: (p.albumName as string | null | undefined) ?? null,
      autoSub: p.autoSub === true,
      hasPassword: p.hasPw === true,
      mode: (p.mode as string | undefined) ?? null,
      includeSub: p.includeSub === true,
      filename: (p.filename as string | undefined) ?? null,
      source: p.source === "url" ? "url" : "upload",
      batchId: (p.batchId as string | null | undefined) ?? null,
    },
    detail: row.detail ?? null,
    share:
      row.kind === "pack"
        ? {
            ready,
            expired,
            url: ready ? `/s/${row.token}/${encodeURIComponent(row.fileName ?? "download.zip")}` : null,
            fileName: row.fileName,
            fileSize: row.fileSize,
            expiresAt: row.expiresAt,
            downloads: row.downloads,
            lastDownloadAt: row.lastDownloadAt,
          }
        : null,
  };
}
