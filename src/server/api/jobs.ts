// SPDX-License-Identifier: MIT
import fs from "node:fs/promises";
import { and, desc, eq, gt, inArray, lt, or } from "drizzle-orm";
import { db } from "@/db";
import { jobs } from "@/db/schema";
import { can } from "../auth";
import { resolveAlbum } from "../albums";
import { retryExtract, scheduleExtract } from "../archive/extract";
import { createFetchJob, retryFetch } from "../archive/fetch";
import { abortJob, ackAllBanners, ackBanner, getJob, isJobId, jobDto, listBanners, mayTouch, paramsOf, patchJob, patchParams, type JobRow } from "../archive/jobs";
import { createZipFetchJob } from "../archive/zipfetch";
import { createPack, deletePack, setShareExpiry } from "../archive/pack";
import { archiveStatus, cancelUpload, completeArchive, initArchive, saveArchiveChunk, sessionDir } from "../archive/session";
import { E, boolParam, intParam, readJson } from "../http";
import { resolveTarget } from "../media/ingest";
import { route, type Ctx } from "../router";

/**
 * 后台任务接口:压缩包上传 + 解压、相册/文件打包分享、全局横幅。流程与契约见 project.md §6.16 / §7.7 / §7.8 / §8.12。
 */

async function mine(ctx: Ctx, id: string): Promise<JobRow> {
  if (!isJobId(id)) throw E.notFound("任务不存在");
  const row = await getJob(id);
  if (!row || !mayTouch(row, ctx.user!)) throw E.notFound("任务不存在");
  return row;
}

/** 校验压缩包的目标:相册可见、非只读、自动建子相册需 album.manage;提前失败比解压到一半才失败友好 */
async function checkArchiveTarget(ctx: Ctx, album: unknown, storage: unknown, autoSub: unknown) {
  if (album !== undefined && album !== null && typeof album !== "string") throw E.badRequest("album 必须是相册代码字符串");
  const code = typeof album === "string" && album ? album : null;
  if (code) await resolveAlbum(code, ctx.user);
  if (autoSub === true && !can(ctx.user, "album.manage")) throw E.forbidden("自动创建子相册需要「管理相册」权限");
  await resolveTarget({ album: code, storage: code ? null : typeof storage === "string" && storage ? storage : "local" }, ctx.user);
}

/* ---------- 压缩包上传(分片 + 断点续传)与解压 ---------- */

route("POST", "/jobs/archive/init", "upload", async (ctx) => {
  const b = await readJson(ctx.req);
  await checkArchiveTarget(ctx, b.album, b.storage, b.autoSub);
  return initArchive(ctx.user!, b);
});

route("GET", "/jobs/archive/:id", "upload", async (ctx) => archiveStatus(ctx.params.id, ctx.user!));

route("PUT", "/jobs/archive/:id/chunk", "upload", async (ctx) => saveArchiveChunk(ctx.params.id, ctx.user!, ctx.q.get("index"), ctx.req));

route("POST", "/jobs/archive/:id/complete", "upload", async (ctx) => {
  const b = await readJson(ctx.req);
  const row = await mine(ctx, ctx.params.id);
  const p = paramsOf(row);
  await checkArchiveTarget(ctx, b.album ?? p.album, p.storage, b.autoSub ?? p.autoSub);
  const done = await completeArchive(ctx.params.id, ctx.user!, b);
  scheduleExtract(done.id);
  return jobDto(done);
});

/** 压缩包直链下载:服务器直接下载远端 .zip 到项目目录(显示进度),完成后与本地上传走同一条解压入库流程;body { url, password?, album?, storage?, autoSub?, duplicate?, keepName? } */
route("POST", "/jobs/archive/fetch", "upload", async (ctx) => {
  const b = await readJson(ctx.req);
  await checkArchiveTarget(ctx, b.album, b.storage, b.autoSub);
  return jobDto(await createZipFetchJob(ctx.user!, b));
});

/* ---------- 直链后台下载 ---------- */

/** 提交后台直链下载任务(「后台静默下载」):body { urls[], album?, storage?, duplicate?, keepName?, note? },立即返回任务 */
route("POST", "/jobs/fetch", "upload", async (ctx) => jobDto(await createFetchJob(ctx.user!, await readJson(ctx.req))));

/* ---------- 通用任务 ---------- */

/** 我的任务:进行中 + 最近 5 分钟内结束的(供全局任务托盘与完成后的静默刷新) */
route("GET", "/jobs", "user", async (ctx) => {
  // 批次视图(A10):?batch=<batchId> 返回该批全部任务与汇总
  const batch = ctx.q.get("batch");
  if (batch) {
    const all = await db.select().from(jobs).where(and(eq(jobs.ownerId, ctx.user!.id), eq(jobs.kind, "fetch"))).orderBy(desc(jobs.createdAt)).limit(500);
    const items = all.filter((r) => paramsOf(r).batchId === batch).map((r) => ({ ...jobDto(r), detail: null }));
    const summary = { jobs: items.length, active: 0, totalFiles: 0, doneFiles: 0, failed: 0 };
    for (const x of items) {
      if (x.status === "queued" || x.status === "running") summary.active++;
      summary.totalFiles += x.progress.totalFiles;
      summary.doneFiles += x.progress.doneFiles;
      summary.failed += (x.stats as { failed?: number } | null)?.failed ?? 0;
    }
    return { items, summary };
  }
  const recent = new Date(Date.now() - 5 * 60_000);
  // 已停止推进(>60s 没收到分片)的未完成上传也列出,用户才能在托盘里看到并取消;上传中的分片会每 5s 刷新 updatedAt,不会误列
  const stale = new Date(Date.now() - 60_000);
  const rows = await db
    .select()
    .from(jobs)
    .where(and(eq(jobs.ownerId, ctx.user!.id), or(inArray(jobs.status, ["downloading", "queued", "running"]), and(eq(jobs.status, "uploading"), lt(jobs.updatedAt, stale)), and(inArray(jobs.status, ["done", "failed"]), gt(jobs.finishedAt, recent)))))
    .orderBy(desc(jobs.createdAt))
    .limit(30);
  return { items: rows.map((r) => ({ ...jobDto(r), detail: null })) };
});

route("GET", "/jobs/:id", "user", async (ctx) => jobDto(await mine(ctx, ctx.params.id)));

/** 「后台执行」:关闭对话框后继续运行;完成时(打包)用全局横幅提示 */
route("POST", "/jobs/:id/background", "user", async (ctx) => {
  const row = await mine(ctx, ctx.params.id);
  await patchParams(row, { background: true });
  return jobDto((await getJob(row.id))!);
});

route("POST", "/jobs/:id/retry", "user", async (ctx) => {
  const row = await mine(ctx, ctx.params.id);
  if (row.kind === "fetch") {
    if (!(await retryFetch(row))) throw E.conflict("该任务没有可重试的失败链接");
    return jobDto((await getJob(row.id))!);
  }
  if (row.kind !== "extract" || (row.status !== "failed" && row.status !== "done")) throw E.conflict("该任务不能重试");
  if (!(await retryExtract(row))) throw E.conflict("压缩包已被清除,请重新上传");
  return jobDto((await getJob(row.id))!);
});

/** 取消 / 清除:上传中 = 放弃并删除分片;解压 / 直链下载中 = 中止(已入库的文件保留);已结束 = 删除记录与残留 */
route("DELETE", "/jobs/:id", "user", async (ctx) => {
  const row = await mine(ctx, ctx.params.id);
  if (row.kind === "pack") {
    await deletePack(row);
    return { deleted: true };
  }
  if (row.status === "uploading" || row.status === "downloading") {
    if (row.status === "downloading") abortJob(row.id); // 中止下载流;残留目录与记录随即清除
    await cancelUpload(row);
  } else if (row.status === "queued" || row.status === "running") {
    abortJob(row.id);
    await patchJob(row.id, { status: "canceled", stage: "已取消", finishedAt: new Date() });
    if (row.status === "queued") {
      await fs.rm(sessionDir(row.id), { recursive: true, force: true }).catch(() => undefined);
      await patchJob(row.id, { clearedAt: new Date() });
    }
  } else {
    await fs.rm(sessionDir(row.id), { recursive: true, force: true }).catch(() => undefined);
    await db.delete(jobs).where(eq(jobs.id, row.id));
  }
  return { deleted: true };
});

/* ---------- 打包分享 ---------- */

route("POST", "/jobs/pack", "share", async (ctx) => jobDto(await createPack(ctx.user!, await readJson(ctx.req))));

/** 分享列表:自己创建的(管理员看全部);含实时打包进度;列表里文件夹详情只带前 60 项,完整详情用 GET /jobs/:id */
route("GET", "/shares", "share", async (ctx) => {
  const all = ctx.user!.role === "admin" && boolParam(ctx.q.get("all"), true);
  const rows = await db
    .select()
    .from(jobs)
    .where(all ? eq(jobs.kind, "pack") : and(eq(jobs.kind, "pack"), eq(jobs.ownerId, ctx.user!.id)))
    .orderBy(desc(jobs.createdAt))
    .limit(200);
  const items = rows.map((r) => {
    const d = jobDto(r);
    const det = d.detail as { folders?: unknown[] } | null;
    if (det?.folders && det.folders.length > 60) d.detail = { ...det, folders: det.folders.slice(0, 60), foldersTruncated: true } as typeof d.detail;
    return d;
  });
  return { items, serverTime: Date.now(), maxHours: 24 * 3650 };
});

route("PATCH", "/shares/:id", "share", async (ctx) => {
  const row = await mine(ctx, ctx.params.id);
  const b = await readJson(ctx.req);
  if (!("expireHours" in b)) throw E.badRequest("缺少 expireHours(小时数;null = 永久)");
  await setShareExpiry(row, b.expireHours);
  return jobDto((await getJob(row.id))!);
});

route("DELETE", "/shares/:id", "share", async (ctx) => {
  const row = await mine(ctx, ctx.params.id);
  if (row.kind !== "pack") throw E.notFound("分享不存在");
  await deletePack(row);
  return { deleted: true };
});

/* ---------- 全局横幅(需点击确认才消失) ---------- */

/** 未确认横幅:?limit=1~200(默认 50)&cursor=<上一页 nextCursor>;返回 {items,total,nextCursor}。成功类 24 小时后自动过期 */
route("GET", "/banners", "user", async (ctx) => listBanners(ctx.user!.id, { limit: intParam(ctx.q.get("limit"), 50, 1, 200), cursor: ctx.q.get("cursor"), sid: ctx.user!.sid }));

/** 全部确认:body 可带 {kind:"success|error|info"} 只确认某类、{before:ISO} 只确认该时刻之前的 */
route("POST", "/banners/ack-all", "user", async (ctx) => {
  const b = await readJson(ctx.req).catch(() => ({}) as Record<string, unknown>);
  return { acked: await ackAllBanners(ctx.user!.id, { kind: typeof b.kind === "string" ? b.kind : null, before: typeof b.before === "string" ? b.before : null, sid: ctx.user!.sid }) };
});

route("POST", "/banners/:id/ack", "user", async (ctx) => {
  if (!(await ackBanner(ctx.user!.id, ctx.params.id, ctx.user!.sid))) throw E.notFound("横幅不存在");
  return { acked: true };
});
