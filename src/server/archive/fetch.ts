// SPDX-License-Identifier: MIT
import fs from "node:fs/promises";
import { eq, and, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { jobs } from "@/db/schema";
import { invalidateAlbums, invalidateMediaCaches } from "../albums";
import { can, loadUser, type AuthUser } from "../auth";
import { E } from "../http";
import { type IngestTarget, ingestOne, resolveTarget } from "../media/ingest";
import { downloadToTmp, normalizeUrl } from "../media/fetch-url";
import { abortOf, addBanner, mergeBanner, dropLive, getJob, inLane, insertJob, jobLog, newJobId, paramsOf, patchJob, progress, type JobRow, type JobStats } from "./jobs";

/**
 * 直链后台下载(kind = fetch,串行泳道 fetch,一次只跑一个任务,任务内 2 路并发下载):
 *   POST /jobs/fetch 登记任务 → 泳道逐条 downloadToTmp(SSRF 校验 / 固定 IP 直连 / 体积与超时限制,与前台直链上传同一套)
 *   → ingestOne(与普通上传同一入库流程:去重、重命名规则、派生图入队)→ 全局横幅 + 静默刷新。
 * 与压缩包解压共用任务表、进度叠加、取消、托盘与横幅;不占用 extract / pack 泳道。
 * 重启恢复:queued/running 的任务重新入队,按内容哈希跳过已入库文件(强制 duplicate=skip),幂等。
 */

export const FETCH_MAX_URLS = 2000;

/**
 * 完成通知级别(A10 P0):
 *   none    不写横幅(任务托盘 / GET /jobs 仍可查进度与失败详情)
 *   errors  仅有失败时写横幅(默认);同一用户同目标的失败横幅会合并累加
 *   summary 成功/失败都写,但同用户同目标未确认的横幅合并成一张汇总卡
 *   each    旧行为:每个任务一条横幅
 */
export type FetchNotify = "none" | "errors" | "summary" | "each";
export function parseNotify(v: unknown): FetchNotify {
  return v === "none" || v === "summary" || v === "each" || v === "errors" ? v : "errors";
}
function notifyOf(p: Record<string, unknown>): FetchNotify {
  return parseNotify(p.notify);
}
const FETCH_USER_ACTIVE_MAX = 10;
const FETCH_CONCURRENCY = 2;

/** 取一个人读的短名(文件名或域名),用于任务标题与进度文案 */
export function urlLabel(raw: string): string {
  try {
    const u = new URL(normalizeUrl(raw));
    const last = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() ?? "");
    return (last || u.hostname).slice(0, 80);
  } catch {
    return raw.slice(0, 80);
  }
}

/** 解析请求里的链接:数组或多行文本,去空、去重 */
function parseUrls(b: Record<string, unknown>): string[] {
  const raw = Array.isArray(b.urls) ? b.urls.map(String) : typeof b.urls === "string" ? b.urls.split(/\r?\n/) : typeof b.url === "string" ? [b.url] : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of raw) {
    const t = s.trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

export async function createFetchJob(user: AuthUser, b: Record<string, unknown>): Promise<JobRow> {
  const urls = parseUrls(b);
  if (!urls.length) throw E.badRequest("缺少 urls");
  if (urls.length > FETCH_MAX_URLS) throw E.badRequest(`单个后台任务最多 ${FETCH_MAX_URLS} 条链接,请分批提交`);
  // 提前校验目标(相册可见 / 非只读 / 存储可用),比下载到一半才失败友好
  const target = await resolveTarget({ album: b.album as string, dir: b.dir as string, storage: b.storage as string }, user);
  const [act] = await db
    .select({ n: sql<number>`count(*)` })
    .from(jobs)
    .where(and(eq(jobs.kind, "fetch"), eq(jobs.ownerId, user.id), inArray(jobs.status, ["queued", "running"])));
  if (Number(act?.n ?? 0) >= FETCH_USER_ACTIVE_MAX) throw E.conflict(`进行中的后台下载任务已达上限(${FETCH_USER_ACTIVE_MAX} 个),请等待部分完成`);

  const id = newJobId();
  const title = urls.length === 1 ? urlLabel(urls[0]) : `${urls.length} 个直链文件`;
  await insertJob({
    id,
    kind: "fetch",
    ownerId: user.id,
    ownerName: user.username,
    status: "queued",
    title,
    stage: "等待下载",
    totalFiles: urls.length,
    params: {
      urls,
      album: target.album?.code ?? null,
      albumName: target.album?.name ?? null,
      storage: target.storage,
      duplicate: b.duplicate === "keep" ? "keep" : "skip",
      keepName: b.keepName === true || b.keepName === "1" || b.keepName === "true",
      note: can(user, "media.edit") && typeof b.note === "string" ? b.note.slice(0, 4000) : "",
      background: true,
      notify: parseNotify(b.notify),
      batchId: typeof b.batchId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(b.batchId) ? b.batchId : null,
    },
  });
  scheduleFetch(id);
  return (await getJob(id))!;
}

export function scheduleFetch(id: string): void {
  abortOf(id); // 先登记中止句柄:排队期间也可取消
  inLane("fetch", () => runFetch(id));
}

async function fail(row: JobRow, message: string): Promise<void> {
  await patchJob(row.id, { status: "failed", error: message, stage: "", finishedAt: new Date(), clearedAt: new Date() });
  dropLive(row.id);
  const mode = notifyOf(paramsOf(row));
  if (mode === "each") {
    await addBanner({ userId: row.ownerId, kind: "error", title: `直链下载失败:${row.title}`, body: message, jobId: row.id }).catch(() => undefined);
  } else if (mode !== "none") {
    const p = paramsOf(row);
    await mergeBanner({
      userId: row.ownerId,
      dedupeKey: p.batchId ? `fetch:batch:${String(p.batchId)}` : `fetch:${String(p.album ?? "_")}`,
      title: (a) => (a.tasks === 1 ? `直链下载失败:${row.title}` : `直链下载:${a.tasks} 个任务已结束,失败 ${a.failed} 个文件`),
      body: (a) => aggBody(a, p),
      link: p.album ? `/albums/${String(p.album)}` : "/",
      add: { failed: Math.max(1, Number(row.totalFiles) || 1), errors: [{ name: row.title, error: message }] },
    }).catch(() => undefined);
  }
  await jobLog("fetch.failed", { id: row.id, message });
}

function aggBody(a: { tasks: number; created: number; duplicate: number; failed: number; errors: Array<{ name: string; error: string }> }, p: Record<string, unknown>): string {
  const where = p.albumName ? `「${String(p.albumName)}」` : "「未归类(收件箱)」";
  const parts = [`新增 ${a.created} 个`, a.duplicate ? `内容相同已跳过 ${a.duplicate} 个` : "", a.failed ? `失败 ${a.failed} 个` : ""].filter(Boolean);
  const lines = a.errors.map((x) => `· ${urlLabel(x.name)}:${x.error}`);
  return `已保存到${where}(共 ${a.tasks} 个任务):${parts.join(",")}。${a.failed ? `\n${lines.join("\n")}${a.failed > lines.length ? `\n…前 ${lines.length} 条失败详情,完整列表见任务托盘` : ""}` : "缩略图正在后台生成。"}`;
}

const fmtBytes = (n: number) => (n >= 1073741824 ? `${(n / 1073741824).toFixed(2)} GB` : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

async function runFetch(id: string): Promise<void> {
  const row0 = await getJob(id);
  if (!row0 || (row0.status !== "queued" && row0.status !== "running")) {
    dropLive(id);
    return;
  }
  const ctl = abortOf(id);
  const p = paramsOf(row0);
  const urls = Array.isArray(p.urls) ? (p.urls as unknown[]).map(String) : [];
  await patchJob(id, { status: "running", stage: "准备下载…", error: null });
  progress(id, { stage: "准备下载…", doneFiles: 0, totalFiles: urls.length, doneBytes: 0 });
  if (!urls.length) return fail(row0, "任务里没有链接");
  const user = await loadUser(row0.ownerId);
  if (!user) return fail(row0, "任务所属用户不存在或已被禁用");

  let target: IngestTarget;
  try {
    const album = typeof p.album === "string" && p.album ? p.album : null;
    target = await resolveTarget({ album, storage: album ? null : String(p.storage ?? "local") }, user);
  } catch (e) {
    return fail(row0, (e as Error).message);
  }
  const duplicate = p.duplicate === "keep" ? "keep" : "skip";
  const keepName = p.keepName === true;
  const note = typeof p.note === "string" && can(user, "media.edit") ? p.note : "";

  const stats: JobStats = { created: 0, duplicate: 0, failed: 0, errors: [] };
  const active = new Map<number, { frac: number; bytes: number }>();
  let doneFiles = 0;
  let doneBytes = 0;
  const report = (stage: string) => {
    let frac = 0;
    let cur = 0;
    for (const a of active.values()) {
      frac += a.frac;
      cur += a.bytes;
    }
    progress(id, { stage, doneFiles, totalFiles: urls.length, doneBytes: doneBytes + cur, stats: { ...stats, curPct: frac } });
  };

  let cursor = 0;
  const worker = async () => {
    while (!ctl.signal.aborted) {
      const i = cursor++;
      if (i >= urls.length) return;
      const u = urls[i];
      const label = urlLabel(u);
      active.set(i, { frac: 0, bytes: 0 });
      report(`${label} · 连接中…`);
      let size = 0;
      try {
        const f = await downloadToTmp(u, {
          signal: ctl.signal,
          onProgress: (d, t) => {
            active.set(i, { frac: t > 0 ? Math.min(0.98, d / t) : 0, bytes: d });
            report(`${label} · ${t > 0 ? `${Math.round((d / t) * 100)}%` : fmtBytes(d)}`);
          },
        });
        size = f.size;
        active.set(i, { frac: 0.98, bytes: f.size });
        report(`${label} · 入库中…`);
        let r;
        try {
          r = await ingestOne(f, target, { user, note, duplicate, keepName });
        } catch (e) {
          await fs.unlink(f.tmp).catch(() => undefined);
          throw e;
        }
        if (r.status === "created") stats.created!++;
        else if (r.status === "duplicate") stats.duplicate!++;
        else throw new Error(r.error ?? "入库失败");
      } catch (e) {
        if (ctl.signal.aborted) return;
        stats.failed!++;
        if (stats.errors!.length < FETCH_MAX_URLS) stats.errors!.push({ name: u, error: String((e as Error)?.message ?? e) });
      } finally {
        active.delete(i);
        if (!ctl.signal.aborted) {
          doneFiles++;
          doneBytes += size;
          report(label);
        }
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.min(FETCH_CONCURRENCY, urls.length) }, worker));
    invalidateAlbums();
    invalidateMediaCaches();

    const cur = await getJob(id);
    if (ctl.signal.aborted || !cur || cur.status === "canceled") {
      await patchJob(id, { status: "canceled", stage: "", stats, doneFiles, doneBytes, finishedAt: new Date(), clearedAt: new Date() });
      dropLive(id);
      await jobLog("fetch.canceled", { id, ...stats, errors: undefined });
      return;
    }
    const allOk = stats.failed === 0;
    await patchJob(id, { status: "done", stage: "", stats, doneFiles, totalFiles: urls.length, doneBytes, finishedAt: new Date(), clearedAt: new Date() });
    dropLive(id);
    const mode = notifyOf(p);
    const where = target.album ? `「${target.album.name}」` : "「未归类(收件箱)」";
    const parts = [`新增 ${stats.created} 个`, stats.duplicate ? `内容相同已跳过 ${stats.duplicate} 个` : "", stats.failed ? `失败 ${stats.failed} 个` : ""].filter(Boolean);
    const errs = stats.errors ?? [];
    const failLines = errs.slice(0, 5).map((x) => `· ${urlLabel(x.name)}:${x.error}`);
    const link = target.album ? `/albums/${target.album.code}` : "/";
    if (mode === "each") {
      await addBanner({
        userId: row0.ownerId,
        kind: allOk ? "success" : "error",
        title: allOk ? `直链下载完成:${row0.title}` : `直链下载完成,但有 ${stats.failed} 个失败:${row0.title}`,
        body: `已保存到${where}:${parts.join(",")}。${allOk ? "缩略图正在后台生成。" : `\n${failLines.join("\n")}${errs.length > 5 ? `\n…另有 ${errs.length - 5} 个失败` : ""}`}`,
        link,
        jobId: id,
      }).catch(() => undefined);
    } else if (mode === "summary" || (mode === "errors" && !allOk)) {
      const pp = { album: target.album?.code ?? null, albumName: target.album?.name ?? null };
      await mergeBanner({
        userId: row0.ownerId,
        dedupeKey: p.batchId ? `fetch:batch:${String(p.batchId)}` : `fetch:${pp.album ?? "_"}`,
        title: (a) => (a.tasks === 1 ? (allOk ? `直链下载完成:${row0.title}` : `直链下载完成,但有 ${stats.failed} 个失败:${row0.title}`) : `直链下载:${a.tasks} 个任务已结束${a.failed ? `,失败 ${a.failed} 个文件` : ""}`),
        body: (a) => aggBody(a, pp),
        link,
        add: { created: stats.created, duplicate: stats.duplicate, failed: stats.failed, errors: errs },
      }).catch(() => undefined);
    }
    await jobLog("fetch.done", { id, title: row0.title, ...stats, errors: undefined });
  } catch (e) {
    const cur = await getJob(id);
    if (cur && cur.status !== "canceled") await fail(cur, `下载中断:${(e as Error).message}`);
  } finally {
    dropLive(id);
  }
}

/** 重试失败的链接(任务已结束且有失败项):只重下失败的那几条 */
export async function retryFetch(row: JobRow): Promise<boolean> {
  if (row.kind !== "fetch" || (row.status !== "done" && row.status !== "failed")) return false;
  const failed = ((row.stats as JobStats | null)?.errors ?? []).map((x) => x.name);
  if (!failed.length) return false;
  await patchJob(row.id, {
    status: "queued",
    error: null,
    stage: "等待下载",
    finishedAt: null,
    clearedAt: null,
    doneFiles: 0,
    doneBytes: 0,
    totalFiles: failed.length,
    stats: null,
    params: { ...paramsOf(row), urls: failed, duplicate: "skip" },
  });
  scheduleFetch(row.id);
  return true;
}
