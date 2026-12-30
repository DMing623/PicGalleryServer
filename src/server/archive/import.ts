// SPDX-License-Identifier: MIT
import { can, loadUser, type AuthUser } from "../auth";
import { invalidateAlbums, invalidateMediaCaches } from "../albums";
import { copyToTmp, ingestOne, resolveTarget, type IngestTarget } from "../media/ingest";
import { abortOf, addBanner, dropLive, getJob, inLane, insertJob, newJobId, paramsOf, patchJob, progress, type JobRow, type JobStats } from "./jobs";

/** 服务器本地路径导入的后台任务版本(A2):kind=import,与直链下载共用串行泳道 */
export async function createImportJob(user: AuthUser, target: IngestTarget, files: string[], b: Record<string, unknown>): Promise<JobRow> {
  const id = newJobId();
  await insertJob({
    id,
    kind: "import",
    ownerId: user.id,
    ownerName: user.username,
    status: "queued",
    title: `导入 ${files.length} 个文件`,
    stage: "等待导入",
    totalFiles: files.length,
    params: {
      files,
      album: target.album?.code ?? null,
      albumName: target.album?.name ?? null,
      storage: target.storage,
      duplicate: b.duplicate === "keep" ? "keep" : "skip",
      note: can(user, "media.edit") && typeof b.note === "string" ? b.note.slice(0, 4000) : "",
    },
  });
  scheduleImport(id);
  return (await getJob(id))!;
}

export function scheduleImport(id: string): void {
  abortOf(id);
  inLane("fetch", () => runImport(id));
}

async function runImport(id: string): Promise<void> {
  const row = await getJob(id);
  if (!row || (row.status !== "queued" && row.status !== "running")) return dropLive(id);
  const ctl = abortOf(id);
  const p = paramsOf(row);
  const files = Array.isArray(p.files) ? p.files.map(String) : [];
  const stats: JobStats = { created: 0, duplicate: 0, failed: 0, errors: [] };
  let done = 0;
  try {
    const user = await loadUser(row.ownerId);
    if (!user) throw new Error("任务所属用户不存在或已被禁用");
    const album = typeof p.album === "string" && p.album ? p.album : null;
    const target = await resolveTarget({ album, storage: album ? null : String(p.storage ?? "local") }, user);
    await patchJob(id, { status: "running", stage: "导入中" });
    for (const file of files) {
      if (ctl.signal.aborted) break;
      try {
        const r = await ingestOne(await copyToTmp(file), target, { user, note: String(p.note ?? ""), duplicate: p.duplicate === "keep" ? "keep" : "skip" });
        if (r.status === "created") stats.created!++;
        else if (r.status === "duplicate") stats.duplicate!++;
        else throw new Error(r.error ?? "入库失败");
      } catch (e) {
        stats.failed!++;
        if (stats.errors!.length < 200) stats.errors!.push({ name: file, error: String((e as Error)?.message ?? e) });
      }
      progress(id, { stage: "导入中", doneFiles: ++done, totalFiles: files.length, doneBytes: 0, stats });
    }
    invalidateAlbums();
    invalidateMediaCaches();
    const canceled = ctl.signal.aborted;
    await patchJob(id, { status: canceled ? "canceled" : "done", stage: "", stats, doneFiles: done, finishedAt: new Date(), clearedAt: new Date() });
    if (!canceled && stats.failed) {
      await addBanner({ userId: row.ownerId, kind: "error", title: `导入完成,但有 ${stats.failed} 个失败`, body: stats.errors!.slice(0, 5).map((x) => `· ${x.name}:${x.error}`).join("\n"), jobId: id });
    }
  } catch (e) {
    await patchJob(id, { status: "failed", error: (e as Error).message, stage: "", finishedAt: new Date(), clearedAt: new Date() });
  } finally {
    dropLive(id);
  }
}
