// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import fs from "node:fs/promises";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { jobs } from "@/db/schema";
import type { AuthUser } from "../auth";
import { E } from "../http";
import { resolveTarget } from "../media/ingest";
import { downloadArchive, normalizeUrl } from "../media/fetch-url";
import { abortOf, addBanner, cleanPassword, dropLive, getJob, inLane, insertJob, jobLog, newJobId, paramsOf, patchJob, progress, sealSecret, type JobRow } from "./jobs";
import { scheduleExtract } from "./extract";
import { urlLabel } from "./fetch";
import { archivePath, sessionDir } from "./session";

/**
 * 压缩包直链下载(上传对话框「压缩包 → 直链下载」,kind = extract,status = downloading):
 *   POST /jobs/archive/fetch 登记任务 → 串行泳道 zipfetch(一次只下一个,保护机械盘与带宽)
 *   → downloadArchive(与图片/视频直链同一套 SSRF 防护;校验 ZIP 文件头;受 ARCHIVE_MAX_MB / 剩余磁盘约束)
 *   落盘到 DATA_DIR/jobs/<jobId>/data.part → 改名 archive.zip → 转 queued → 复用本地上传的解压入库流程(extract.ts,含密码、自动子相册)。
 * 进度:doneBytes/totalBytes(远端未声明大小时 totalBytes=0,前端显示已下载量)+ stats.speed(字节/秒,指数平滑)。
 * 重启恢复:downloading 状态的任务重新从头下载(maintenance.ts#recoverJobs)。取消 = DELETE /jobs/:id(中止并清除残留)。
 * 安全边界:只保证「下载过程」安全与格式正确;不防范压缩包内容恶意,界面已提示使用者只处理可信来源。
 */

const USER_ACTIVE_MAX = 3;
const TOTAL_ACTIVE_MAX = 10;

const partPath = (id: string) => path.join(sessionDir(id), "data.part");

const fmtBytes = (n: number) => (n >= 1073741824 ? `${(n / 1073741824).toFixed(2)} GB` : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

export async function createZipFetchJob(user: AuthUser, b: Record<string, unknown>): Promise<JobRow> {
  const raw = typeof b.url === "string" ? b.url.trim() : "";
  if (!raw) throw E.badRequest("缺少 url(.zip 文件直链)");
  if (raw.length > 4096) throw E.badRequest("链接过长");
  const url = normalizeUrl(raw);
  const target = await resolveTarget({ album: b.album as string, dir: b.dir as string, storage: b.storage as string });
  const pw = cleanPassword(b.password);
  if (pw === "") throw E.badRequest("密码无效(1~128 个字符,不含控制字符)");

  const [mine] = await db.select({ n: sql<number>`count(*)` }).from(jobs).where(and(eq(jobs.kind, "extract"), eq(jobs.status, "downloading"), eq(jobs.ownerId, user.id)));
  if (Number(mine?.n ?? 0) >= USER_ACTIVE_MAX) throw E.tooMany(`正在下载的压缩包已达上限(${USER_ACTIVE_MAX} 个),请等待完成或取消`, 30);
  const [all] = await db.select({ n: sql<number>`count(*)` }).from(jobs).where(and(eq(jobs.kind, "extract"), eq(jobs.status, "downloading")));
  if (Number(all?.n ?? 0) >= TOTAL_ACTIVE_MAX) throw E.tooMany("同时进行的压缩包下载过多,请稍后再试", 30);

  const id = newJobId();
  const title = urlLabel(url);
  const params: Record<string, unknown> = {
    source: "url",
    url,
    filename: title,
    album: target.album?.code ?? null,
    albumName: target.album?.name ?? null,
    storage: target.storage,
    autoSub: b.autoSub === true,
    duplicate: b.duplicate === "keep" ? "keep" : "skip",
    keepName: b.keepName === true,
    hasPw: !!pw,
    background: false,
  };
  if (pw) params.pw = sealSecret(pw);
  await fs.mkdir(sessionDir(id), { recursive: true });
  await insertJob({ id, kind: "extract", ownerId: user.id, ownerName: user.username, status: "downloading", title, stage: "排队等待下载", params });
  await jobLog("archive.fetch.create", { id, user: user.username, host: new URL(url).hostname });
  scheduleZipFetch(id);
  return (await getJob(id))!;
}

export function scheduleZipFetch(id: string): void {
  abortOf(id); // 先登记中止句柄:排队期间也可取消
  inLane("zipfetch", () => runZipFetch(id));
}

async function cleanup(id: string): Promise<void> {
  await fs.rm(sessionDir(id), { recursive: true, force: true }).catch(() => undefined);
  dropLive(id);
}

async function failDownload(row: JobRow, message: string): Promise<void> {
  await fs.rm(sessionDir(row.id), { recursive: true, force: true }).catch(() => undefined);
  await patchJob(row.id, { status: "failed", error: message, stage: "", finishedAt: new Date(), clearedAt: new Date() });
  dropLive(row.id);
  const fresh = (await getJob(row.id)) ?? row;
  // 对话框还开着时前端直接显示错误;只有「后台执行」的任务才用全局横幅通知
  if (paramsOf(fresh).background === true) {
    await addBanner({ userId: row.ownerId, kind: "error", title: `压缩包下载失败:${row.title}`, body: message, jobId: row.id }).catch(() => undefined);
  }
  await jobLog("archive.fetch.failed", { id: row.id, message });
}

async function runZipFetch(id: string): Promise<void> {
  const row0 = await getJob(id);
  if (!row0 || row0.status !== "downloading") {
    dropLive(id);
    return;
  }
  const ctl = abortOf(id);
  if (ctl.signal.aborted) return cleanup(id);
  const p = paramsOf(row0);
  const url = String(p.url ?? "");
  if (!url) return failDownload(row0, "任务里没有下载链接");

  await patchJob(id, { stage: "连接服务器…", error: null });
  progress(id, { stage: "连接服务器…", doneBytes: 0, totalBytes: 0, stats: { speed: 0 } });

  let lastAt = 0;
  let lastBytes = 0;
  let lastTick = Date.now();
  let speed = 0;
  try {
    const r = await downloadArchive(url, partPath(id), {
      signal: ctl.signal,
      onProgress: (done, total) => {
        const now = Date.now();
        if (now - lastAt < 400) return;
        const dt = (now - lastTick) / 1000;
        if (dt > 0) {
          const inst = (done - lastBytes) / dt;
          speed = speed > 0 ? speed * 0.7 + inst * 0.3 : inst;
        }
        lastAt = now;
        lastTick = now;
        lastBytes = done;
        const pct = total > 0 ? ` ${Math.min(99, Math.floor((done / total) * 100))}%` : "";
        progress(id, { stage: `下载中${pct} · ${fmtBytes(done)}${total > 0 ? ` / ${fmtBytes(total)}` : ""} · ${fmtBytes(speed)}/s`, doneBytes: done, totalBytes: total, stats: { speed: Math.round(speed) } });
      },
    });

    const cur = await getJob(id);
    if (ctl.signal.aborted || !cur || cur.status !== "downloading") return cleanup(id);
    await fs.rename(partPath(id), archivePath(id));
    dropLive(id); // 先丢弃下载阶段的实时进度,解压阶段重新计
    await patchJob(id, { status: "queued", stage: "下载完成,等待解压", title: r.name, doneBytes: 0, totalBytes: 0, stats: null, params: { ...paramsOf(cur), filename: r.name, size: r.size } });
    await jobLog("archive.fetch.done", { id, filename: r.name, size: r.size });
    scheduleExtract(id);
  } catch (e) {
    const cur = await getJob(id);
    if (ctl.signal.aborted || !cur || cur.status !== "downloading") return cleanup(id);
    await failDownload(cur, e instanceof Error ? e.message : String(e));
  }
}

/** 重启后重新下载(从头开始):由 maintenance.ts#recoverJobs 调用 */
export async function recoverZipFetch(row: JobRow): Promise<void> {
  await fs.rm(partPath(row.id), { force: true }).catch(() => undefined);
  await patchJob(row.id, { stage: "服务重启,重新下载", doneBytes: 0, totalBytes: 0 });
  scheduleZipFetch(row.id);
}
