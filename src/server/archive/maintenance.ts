// SPDX-License-Identifier: MIT
import { scheduleImport } from "./import";
import fs from "node:fs/promises";
import path from "node:path";
import { and, eq, inArray, isNotNull, lt, sql } from "drizzle-orm";
import { db } from "@/db";
import { banners, jobs } from "@/db/schema";
import { dirs } from "../config";
import { purgeExpiredShares } from "../shares";
import { scheduleExtract } from "./extract";
import { scheduleFetch } from "./fetch";
import { recoverZipFetch } from "./zipfetch";
import { DAY_MS, deleteJobRow, getJob, isRunningHere, jobLog, paramsOf, patchJob } from "./jobs";
import { expireShare, schedulePack } from "./pack";
import { archivePath, sessionDir, sweepStaleUploads } from "./session";

/**
 * 后台任务维护(启动时恢复 + 每分钟清扫):
 *  - 恢复:重启时仍是 queued/running 的解压任务(压缩包还在)与打包任务重新入队;解压按内容哈希幂等,不会重复入库;
 *  - 直链后台下载(fetch)重启后同样重新入队(链接在任务参数里,按内容哈希幂等),结束 3 天后的记录清理;
 *  - 24 小时内没有再次上传的未完成压缩包上传(分片残留)→ 删除分片与记录;
 *  - 部分失败而保留的压缩包超过 24 小时 → 删除;
 *  - 打包分享过期 → 删除压缩包文件,记录保留为「已过期 · 已自动清除」并写入 logs/jobs.log;
 *  - 孤儿目录/文件(没有对应任务记录)、已确认的横幅与陈旧的任务记录 → 清理。
 */

let sweeping = false;

async function recoverJobs(): Promise<void> {
  const rows = await db.select().from(jobs).where(inArray(jobs.status, ["queued", "running"]));
  for (const r of rows) {
    if (isRunningHere(r.id)) continue;
    if (r.kind === "extract") {
      if (await fs.stat(archivePath(r.id)).then((s) => s.isFile(), () => false)) {
        await patchJob(r.id, { status: "queued", stage: "服务重启,自动恢复解压" });
        scheduleExtract(r.id);
      } else {
        await patchJob(r.id, { status: "failed", error: "服务重启时压缩包已不存在", finishedAt: new Date() });
      }
    } else if (r.kind === "fetch") {
      // 直链下载:链接保存在任务参数里,重新入队;按内容哈希跳过已入库文件(retry 时 duplicate 以任务参数为准,这里强制 skip 保证幂等)
      await patchJob(r.id, { status: "queued", stage: "服务重启,自动恢复下载", params: { ...paramsOf(r), duplicate: "skip" } });
      scheduleFetch(r.id);
    } else if (r.kind === "import") {
      await patchJob(r.id, { status: "queued", stage: "服务重启,自动恢复导入", params: { ...paramsOf(r), duplicate: "skip" } });
      scheduleImport(r.id);
    } else if (r.kind === "pack") {
      await patchJob(r.id, { status: "queued", stage: "服务重启,自动重新打包" });
      schedulePack(r.id);
    }
  }
  // 压缩包直链下载:重启时下载被中断,链接在任务参数里 → 从头重新下载
  const dl = await db.select().from(jobs).where(and(eq(jobs.kind, "extract"), eq(jobs.status, "downloading")));
  for (const r of dl) {
    if (isRunningHere(r.id)) continue;
    if (typeof paramsOf(r).url === "string") await recoverZipFetch(r);
    else await patchJob(r.id, { status: "failed", error: "服务重启时下载链接已丢失", finishedAt: new Date(), clearedAt: new Date() });
  }
  if (rows.length + dl.length) console.log(`[jobs] 已恢复 ${rows.length + dl.length} 个未完成的后台任务`);
}

export async function sweepJobs(): Promise<void> {
  if (sweeping) return;
  sweeping = true;
  try {
    const now = new Date();
    await sweepStaleUploads();
    await purgeExpiredShares(); // 在线分享:过期 3 天后清除记录

    // 打包分享过期
    const due = await db.select().from(jobs).where(and(eq(jobs.kind, "pack"), eq(jobs.status, "done"), isNotNull(jobs.expiresAt), lt(jobs.expiresAt, now)));
    for (const r of due) await expireShare(r, "已过期,自动清除压缩包");

    // 部分失败而保留的压缩包:超过 24 小时清除
    const old = await db.select().from(jobs).where(and(eq(jobs.kind, "extract"), inArray(jobs.status, ["done", "failed"]), isNotNull(jobs.finishedAt), lt(jobs.finishedAt, new Date(now.getTime() - DAY_MS)), sql`${jobs.clearedAt} IS NULL`));
    for (const r of old) {
      await fs.rm(sessionDir(r.id), { recursive: true, force: true }).catch(() => undefined);
      await patchJob(r.id, { clearedAt: now, stats: { ...((r.stats as object) ?? {}), archiveRetained: false } });
      await jobLog("archive.retained_cleared", { id: r.id, filename: paramsOf(r).filename, reason: "保留满 24 小时,压缩包已自动清除" });
    }

    // 陈旧记录:解压任务(完成/取消 3 天后、失败 7 天后)、失败/取消的打包(7 天后)、已过期记录(180 天后)、已确认横幅(30 天后)
    const days = (n: number) => new Date(now.getTime() - n * DAY_MS);
    const stale = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        sql`(${jobs.kind} = 'extract' AND ${jobs.status} IN ('done','canceled') AND ${jobs.finishedAt} < ${days(3)} AND ${jobs.clearedAt} IS NOT NULL)
         OR (${jobs.kind} = 'extract' AND ${jobs.status} = 'failed' AND ${jobs.finishedAt} < ${days(7)} AND ${jobs.clearedAt} IS NOT NULL)
         OR (${jobs.kind} = 'fetch' AND ${jobs.status} IN ('done','canceled','failed') AND ${jobs.finishedAt} < ${days(3)})
         OR (${jobs.kind} = 'pack' AND ${jobs.status} IN ('failed','canceled') AND ${jobs.finishedAt} < ${days(7)})
         OR (${jobs.status} = 'expired' AND ${jobs.clearedAt} < ${days(180)})`,
      );
    for (const r of stale) await deleteJobRow(r.id);
    await db.delete(banners).where(and(isNotNull(banners.ackedAt), lt(banners.ackedAt, days(30))));

    // 孤儿目录 / 文件(超过 1 小时且没有任务记录)
    for (const [dir, strip] of [[dirs.jobs, false], [dirs.shares, true]] as const) {
      for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
        const id = strip ? name.replace(/\.zip(\.part)?$/, "") : name;
        const p = path.join(dir, name);
        const st = await fs.stat(p).catch(() => null);
        if (!st || now.getTime() - st.mtimeMs < 3600_000) continue;
        if (isRunningHere(id) || (await getJob(id))) continue;
        await fs.rm(p, { recursive: true, force: true }).catch(() => undefined);
        await jobLog("orphan.cleared", { path: name });
      }
    }
  } catch (e) {
    console.warn("[jobs] 清扫失败", (e as Error).message);
  } finally {
    sweeping = false;
  }
}

export async function startJobMaintenance(): Promise<void> {
  await recoverJobs().catch((e) => console.warn("[jobs] 恢复失败", (e as Error).message));
  const t = setInterval(() => void sweepJobs(), 60_000);
  t.unref();
  setTimeout(() => void sweepJobs(), 5000).unref();
}
