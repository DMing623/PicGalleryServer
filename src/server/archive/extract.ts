// SPDX-License-Identifier: MIT
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { openAsBlob } from "node:fs";
import type { Entry, FileEntry } from "@zip.js/zip.js";
import { type AlbumRow, createManaged, invalidateAlbums, invalidateMediaCaches, loadTree } from "../albums";
import { loadUser } from "../auth";
import { config, dirs } from "../config";
import { type IngestTarget, ingestOne, resolveTarget } from "../media/ingest";
import { detectKind } from "../media/types";
import { abortOf, addBanner, dropLive, getJob, inLane, jobLog, openSecret, paramsOf, patchJob, progress, type JobRow, type JobStats } from "./jobs";
import { archivePath, sessionDir } from "./session";

/**
 * 压缩包解压入库(串行泳道 extract,一次只解一个包):
 *   读取 ZIP 中央目录 → 过滤(目录/__MACOSX/隐藏文件/不支持类型/空文件)→ 逐个条目流式解到 tmp(边写边算 SHA-256)
 *   → 按「是否自动建子相册」决定目标相册 → ingestOne(与普通上传同一入库流程:内容哈希相同才跳过,同名不同内容自动改名,不覆盖)
 *   → 全部成功后删除压缩包并发出全局横幅;有失败项则保留压缩包 24 小时供重试。
 * 解压后的缩略图 / 元数据由 ingestOne 入队的派生任务自动生成。
 */

let zipMod: typeof import("@zip.js/zip.js") | null = null;
async function zipjs() {
  if (!zipMod) {
    zipMod = await import("@zip.js/zip.js");
    zipMod.configure({ useWebWorkers: false });
  }
  return zipMod;
}

const MAX_ENTRIES = 100_000;
const JUNK = new Set(["thumbs.db", "desktop.ini", ".ds_store"]);

/** ZIP 文件名解码:带 UTF-8 标志 / 合法 UTF-8 直接用;否则按 GB18030 解(Windows 中文压缩软件的常见产物) */
function entryName(e: Entry): string {
  if (e.filenameUTF8) return e.filename;
  const raw = e.rawFilename;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    try {
      return new TextDecoder("gb18030").decode(raw);
    } catch {
      return e.filename;
    }
  }
}

const cleanSeg = (s: string) => s.replace(/[\u0000-\u001f\u007f\\/]/g, "").replace(/[. ]+$/g, "").trim().slice(0, 80);

interface PlanItem {
  entry: FileEntry;
  dirs: string[];
  name: string;
  size: number;
}

function hashingSink(tmp: string, hash: ReturnType<typeof createHash>) {
  const ws = createWriteStream(tmp);
  ws.on("error", () => undefined);
  return new WritableStream<Uint8Array>({
    write(chunk) {
      hash.update(chunk);
      return new Promise<void>((res, rej) => ws.write(chunk, (err) => (err ? rej(err) : res())));
    },
    close() {
      return new Promise<void>((res, rej) => ws.end((err?: Error | null) => (err ? rej(err) : res())));
    },
    abort() {
      ws.destroy();
    },
  });
}

/** 单个压缩包最多自动创建的(含文件的)不同目录数 */
const MAX_AUTO_SUB_DIRS = 2000;

export function scheduleExtract(id: string): void {
  abortOf(id); // 先登记中止句柄:排队期间也可取消
  inLane("extract", () => runExtract(id));
}

async function fail(row: JobRow, message: string, keepArchive = true): Promise<void> {
  const owner = row.ownerId;
  const name = String(paramsOf(row).filename ?? row.title);
  if (!keepArchive) await fs.rm(sessionDir(row.id), { recursive: true, force: true }).catch(() => undefined);
  await patchJob(row.id, { status: "failed", error: message, stage: "", finishedAt: new Date(), ...(keepArchive ? {} : { clearedAt: new Date() }) });
  dropLive(row.id);
  await addBanner({ userId: owner, kind: "error", title: `压缩包解压失败:${name}`, body: `${message}${keepArchive ? "\n压缩包已保留 24 小时,可在任务面板中重试或取消。" : ""}`, jobId: row.id }).catch(() => undefined);
  await jobLog("archive.failed", { id: row.id, name, message });
}

async function runExtract(id: string): Promise<void> {
  const row0 = await getJob(id);
  if (!row0 || (row0.status !== "queued" && row0.status !== "running")) return;
  const ctl = abortOf(id);
  const p = paramsOf(row0);
  const filename = String(p.filename ?? row0.title);
  await patchJob(id, { status: "running", stage: "读取压缩包目录…", error: null });
  progress(id, { stage: "读取压缩包目录…", doneFiles: 0, doneBytes: 0 });
  const file = archivePath(id);
  if (!(await fs.stat(file).then((s) => s.isFile(), () => false))) return fail(row0, "服务器上找不到压缩包(可能已被清理),请重新上传", false);
  const user = await loadUser(row0.ownerId);
  if (!user) return fail(row0, "任务所属用户不存在或已被禁用", false);

  const zip = await zipjs();
  const reader = new zip.ZipReader(new zip.BlobReader(await openAsBlob(file)));
  const stats: JobStats = { created: 0, duplicate: 0, skipped: 0, failed: 0, albums: 0, errors: [], archiveRetained: false };
  try {
    let entries: Entry[];
    try {
      entries = await reader.getEntries();
    } catch (e) {
      return await fail(row0, `不是有效的 ZIP 压缩包或文件已损坏(${(e as Error).message})`, false);
    }
    if (entries.length > MAX_ENTRIES) return await fail(row0, `压缩包内条目过多(${entries.length} > ${MAX_ENTRIES})`, false);

    /* ---- 过滤并生成计划 ---- */
    const plan: PlanItem[] = [];
    for (const e of entries) {
      if (e.directory) continue;
      const full = entryName(e).replace(/\\/g, "/");
      const segs = full.split("/").filter((s) => s && s !== ".");
      if (!segs.length || segs.includes("..") || segs.some((s) => s.startsWith(".") || s.toLowerCase() === "__macosx") || JUNK.has(segs[segs.length - 1].toLowerCase())) {
        stats.skipped!++;
        continue;
      }
      const name = segs[segs.length - 1];
      if (!detectKind(name) || e.uncompressedSize === 0) {
        stats.skipped!++;
        continue;
      }
      plan.push({ entry: e as FileEntry, dirs: segs.slice(0, -1).map(cleanSeg).map((s) => s || "未命名"), name, size: e.uncompressedSize });
    }
    plan.sort((a, b) => a.dirs.join("/").localeCompare(b.dirs.join("/"), "zh") || a.name.localeCompare(b.name, "zh"));
    const totalBytes = plan.reduce((n, i) => n + i.size, 0);
    progress(id, { totalFiles: plan.length, totalBytes, stats: { ...stats }, stage: plan.length ? "准备解压…" : "压缩包内没有可入库的图片/视频" });
    await patchJob(id, { totalFiles: plan.length, totalBytes });

    /* ---- 密码 ---- */
    const encrypted = plan.find((i) => i.entry.encrypted);
    const password = openSecret(p.pw) ?? undefined;
    if (encrypted) {
      if (!password) return await fail(row0, "压缩包已加密,但没有提供密码。请重新上传并勾选「压缩包有密码」");
      try {
        await encrypted.entry.getData(new WritableStream({ write() {} }), { password, checkPasswordOnly: true });
      } catch {
        return await fail(row0, "压缩包密码错误");
      }
    }

    /* ---- 目标相册 ---- */
    const tree0 = await loadTree();
    const albumCode = typeof p.album === "string" && p.album ? p.album : null;
    const baseAlbum = albumCode ? tree0.byCode.get(albumCode) ?? null : null;
    if (albumCode && !baseAlbum) return await fail(row0, "目标相册不存在或已被删除", false);
    const storage = typeof p.storage === "string" ? p.storage : "local";
    const autoSub = p.autoSub === true;
    const dupMode = p.duplicate === "keep" ? "keep" : "skip";
    const keepName = p.keepName === true;
    const albumsBefore = tree0.rows.length;
    let baseTarget: IngestTarget;
    try {
      baseTarget = await resolveTarget({ album: albumCode, storage: albumCode ? null : storage }, "internal");
    } catch (e) {
      return await fail(row0, (e as Error).message, false);
    }
    const cache = new Map<string, IngestTarget>();
    const childOf = async (parent: AlbumRow | null, name: string): Promise<AlbumRow> => {
      const t = await loadTree();
      const hit = (t.children.get(parent?.id ?? null) ?? []).find((k) => k.name === name);
      if (hit) return hit;
      const code = await createManaged({ name, parent: parent?.code ?? null, visibility: parent?.visibility ?? "private", storage: parent ? undefined : storage });
      return (await loadTree()).byCode.get(code)!;
    };
    const targetFor = async (segs: string[]): Promise<IngestTarget> => {
      if (!autoSub || !segs.length) return baseTarget;
      const key = segs.join("\u0000");
      const cached = cache.get(key);
      if (cached) return cached;
      // 自动建子相册上限:每个新目录都要 createManaged + loadTree(全表读),不设上限时数万目录的 ZIP 会 O(n²) 并建出海量相册行
      if (cache.size >= MAX_AUTO_SUB_DIRS) throw new Error(`自动创建的子相册目录超过上限(${MAX_AUTO_SUB_DIRS} 个),该文件未入库;请拆分压缩包或关闭「自动创建子相册」`);
      let cur: AlbumRow | null = baseAlbum;
      let target: IngestTarget | null = null;
      for (let i = 0; i < segs.length && !target; i++) {
        if (cur && cur.kind === "mounted") {
          // 挂载相册:在服务器目录下建同名文件夹,并在相册 UI 中以子相册链接显示(resolveTarget 负责 mkdir + 建挂载子相册)
          target = await resolveTarget({ dir: path.join(cur.rootPath!, ...segs.slice(i)) }, "internal");
        } else cur = await childOf(cur, segs[i]);
      }
      target ??= await resolveTarget({ album: cur!.code }, "internal");
      cache.set(key, target);
      return target;
    };

    /* ---- 逐个解压入库 ---- */
    let doneBytes = 0;
    let doneFiles = 0;
    const note = (name: string, error: string) => {
      stats.failed!++;
      if (stats.errors!.length < 50) stats.errors!.push({ name, error });
    };
    await fs.mkdir(dirs.tmp, { recursive: true });
    for (const item of plan) {
      if (ctl.signal.aborted) break;
      const rel = [...item.dirs, item.name].join("/");
      progress(id, { stage: rel, doneFiles, doneBytes, stats: { ...stats } });
      const tmp = path.join(dirs.tmp, `ex-${randomBytes(8).toString("hex")}`);
      try {
        if (config.maxUploadMb > 0 && item.size > config.maxUploadMb * 1048576) throw new Error(`文件超过 MAX_UPLOAD_MB(${config.maxUploadMb}MB)限制`);
        const st = await fs.statfs(dirs.tmp).catch(() => null);
        if (st && Number(st.bavail) * Number(st.bsize) < item.size * 2 + config.minFreeDiskMb * 1048576) throw new Error("服务器剩余磁盘空间不足");
        const hash = createHash("sha256");
        await item.entry.getData(hashingSink(tmp, hash), {
          password,
          signal: ctl.signal,
          onprogress: async (done: number, total: number) => {
            if (total > 0) progress(id, { doneBytes: doneBytes + Math.round((done / total) * item.size) });
          },
        });
        const target = await targetFor(item.dirs);
        const r = await ingestOne({ name: item.name, mime: detectKind(item.name)?.mime ?? "application/octet-stream", tmp, size: item.size, hash: hash.digest("hex"), truncated: false }, target, { user, duplicate: dupMode, keepName });
        if (r.status === "created") stats.created!++;
        else if (r.status === "duplicate") stats.duplicate!++;
        else note(rel, r.error ?? "入库失败");
      } catch (e) {
        if (ctl.signal.aborted) break;
        const msg = String((e as Error)?.message ?? e);
        note(rel, /password/i.test(msg) ? "解密失败(密码错误或数据损坏)" : msg);
      } finally {
        await fs.unlink(tmp).catch(() => undefined);
      }
      doneFiles++;
      doneBytes += item.size;
    }

    stats.albums = Math.max(0, (await loadTree()).rows.length - albumsBefore);
    invalidateAlbums();
    invalidateMediaCaches();

    /* ---- 收尾 ---- */
    const cur = await getJob(id);
    if (ctl.signal.aborted || !cur || cur.status === "canceled") {
      await fs.rm(sessionDir(id), { recursive: true, force: true }).catch(() => undefined);
      await patchJob(id, { status: "canceled", stage: "", stats, finishedAt: new Date(), clearedAt: new Date() });
      dropLive(id);
      return;
    }
    const allOk = stats.failed === 0;
    if (allOk) {
      await fs.rm(sessionDir(id), { recursive: true, force: true }).catch(() => undefined); // 全部成功:删除压缩包
      stats.archiveRetained = false;
    } else stats.archiveRetained = true;
    await patchJob(id, { status: "done", stage: "", stats, doneFiles, doneBytes, totalFiles: plan.length, totalBytes, finishedAt: new Date(), ...(allOk ? { clearedAt: new Date() } : {}) });
    dropLive(id);
    const where = baseAlbum ? `「${baseAlbum.name}」` : "「未归类(收件箱)」";
    const parts = [`新增 ${stats.created} 个`, stats.duplicate ? `内容相同已跳过 ${stats.duplicate} 个` : "", stats.albums ? `自动创建子相册 ${stats.albums} 个` : "", stats.skipped ? `忽略非图片/视频或空文件 ${stats.skipped} 个` : "", stats.failed ? `失败 ${stats.failed} 个` : ""].filter(Boolean);
    await addBanner({
      userId: row0.ownerId,
      kind: allOk ? "success" : "error",
      title: allOk ? `压缩包解压完成:${filename}` : `压缩包解压完成,但有 ${stats.failed} 个文件失败:${filename}`,
      body: `已解压到${where}:${parts.join(",")}。${allOk ? "压缩包已自动删除,缩略图正在后台生成。" : "压缩包已保留 24 小时,可在任务面板重试。"}`,
      link: baseAlbum ? `/albums/${baseAlbum.code}` : "/",
      jobId: id,
    }).catch(() => undefined);
    await jobLog("archive.done", { id, filename, ...stats, errors: undefined });
  } catch (e) {
    const cur = await getJob(id);
    if (cur && cur.status !== "canceled") await fail(cur, `解压中断:${(e as Error).message}`);
    else await fs.rm(sessionDir(id), { recursive: true, force: true }).catch(() => undefined); // 取消后的异常路径也要清掉 archive.zip,否则永久占盘
  } finally {
    await reader.close().catch(() => undefined);
    dropLive(id);
  }
}

/** 重试解压(失败/部分失败且压缩包仍保留):已成功入库的文件按内容哈希自动跳过 */
export async function retryExtract(row: JobRow): Promise<boolean> {
  if (row.kind !== "extract") return false;
  const ok = await fs.stat(archivePath(row.id)).then((s) => s.isFile(), () => false);
  if (!ok) return false;
  await patchJob(row.id, { status: "queued", error: null, stage: "等待解压", finishedAt: null, clearedAt: null, doneFiles: 0, doneBytes: 0, params: { ...paramsOf(row), duplicate: "skip" } });
  scheduleExtract(row.id);
  return true;
}
