// SPDX-License-Identifier: MIT
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { jobs, media } from "@/db/schema";
import { type AlbumRow, resolveAlbum, visibleIds } from "../albums";
import { type AuthUser, can, loadUser } from "../auth";
import { config, dirs } from "../config";
import { ApiError, E } from "../http";
import { filterVisibleIds } from "../media/service";
import { materialize } from "../storage";
import { abortOf, addBanner, cleanPassword, dropLive, getJob, inLane, insertJob, jobLog, newJobId, openSecret, paramsOf, patchJob, progress, sealSecret, type JobRow } from "./jobs";
import { type ZipSource, writeZip } from "./zipwrite";

/**
 * 相册 / 所选文件打包(只打包不压缩:stored ZIP,见 zipwrite.ts)。
 *  - 目录结构完全按页面上看到的相册层级(相册名),不使用服务器上的文件夹 ID/路径;挂载目录相册、受管相册、WebDAV 相册混合嵌套同样处理;
 *  - 只包含调用者可见的相册与文件;含子相册时递归(同样受可见性限制);
 *  - 产物落在 DATA_DIR/shares/<jobId>.zip,完成后生成直链令牌 /s/<token>/<文件名>,按过期时间自动清除(maintenance.ts)。
 */

export interface PackBody {
  ids?: unknown;
  album?: unknown;
  includeSub?: unknown;
  /** 相册打包时是否包含「私有」子相册(默认否:与在线分享口径一致,只递归 public 子相册;需要调用者本身可见) */
  includePrivate?: unknown;
  password?: unknown;
  /** 过期小时数;null = 永久;缺省 24 */
  expireHours?: unknown;
}

interface PlanEntry {
  rowId: string;
  name: string;
  size: number;
  storage: string;
  key: string;
  mtime: Date;
}

interface FolderStat {
  path: string;
  files: number;
  bytes: number;
}

interface Plan {
  entries: PlanEntry[];
  folders: FolderStat[];
  title: string;
  zipName: string;
  albumName: string | null;
  images: number;
  videos: number;
}

const MAX_FILES = 200_000;
const MAX_IDS = 5000;
const MAX_HOURS = 24 * 3650;
const COL = new Intl.Collator("zh");

const stamp = (d = new Date()) => {
  const z = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}`;
};

/** 压缩包内的文件/文件夹名:去掉路径分隔符与 Windows 非法字符 */
const cleanEntry = (s: string, fallback: string) => s.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "_").replace(/[. ]+$/g, "").trim().slice(0, 150) || fallback;

/** 同一文件夹内重名 → 自动加 (2)(3)…,不覆盖 */
function uniqueName(used: Set<string>, name: string): string {
  let n = name;
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 2; used.has(n.toLowerCase()); i++) n = `${stem} (${i})${ext}`;
  used.add(n.toLowerCase());
  return n;
}

const rowCols = { id: media.id, filename: media.filename, size: media.size, storage: media.storage, key: media.storageKey, sortAt: media.sortAt, albumId: media.albumId, kind: media.kind };

async function rowsByAlbums(albumIds: string[]) {
  const out: Array<{ id: string; filename: string; size: number; storage: string; key: string; sortAt: Date; albumId: string | null; kind: string }> = [];
  for (let i = 0; i < albumIds.length; i += 400) {
    const part = await db.select(rowCols).from(media).where(and(inArray(media.albumId, albumIds.slice(i, i + 400)), isNull(media.missingAt))).orderBy(media.sortAt, media.id);
    out.push(...part);
  }
  return out;
}

/** 生成打包计划(创建任务时与真正执行时各算一次,保证以执行时刻的相册内容为准) */
export async function planPack(user: AuthUser, p: { mode: "files" | "album"; ids?: string[]; album?: string; includeSub?: boolean; includePrivate?: boolean }): Promise<Plan> {
  const entries: PlanEntry[] = [];
  const folderMap = new Map<string, FolderStat>();
  const addFolder = (pth: string) => {
    if (!folderMap.has(pth)) folderMap.set(pth, { path: pth, files: 0, bytes: 0 });
    return folderMap.get(pth)!;
  };
  let images = 0;
  let videos = 0;

  if (p.mode === "files") {
    const ids = await filterVisibleIds([...new Set(p.ids ?? [])], user);
    const rows: Awaited<ReturnType<typeof rowsByAlbums>> = [];
    for (let i = 0; i < ids.length; i += 400) {
      rows.push(...(await db.select(rowCols).from(media).where(and(inArray(media.id, ids.slice(i, i + 400)), isNull(media.missingAt)))));
    }
    rows.sort((a, b) => COL.compare(a.filename, b.filename));
    const used = new Set<string>();
    const f = addFolder("/");
    for (const r of rows) {
      entries.push({ rowId: r.id, name: uniqueName(used, cleanEntry(r.filename, r.id)), size: r.size, storage: r.storage, key: r.key, mtime: new Date(r.sortAt) });
      f.files++;
      f.bytes += r.size;
      if (r.kind === "video") videos++;
      else images++;
    }
    return { entries, folders: [...folderMap.values()], title: `选中的 ${entries.length} 个文件`, zipName: `图库文件-${stamp()}.zip`, albumName: null, images, videos };
  }

  const { t, album } = await resolveAlbum(String(p.album), user);
  const { allowed } = await visibleIds(user);
  /** 先按相册树展开出 (相册, zip 内文件夹路径) 列表 */
  const order: Array<{ a: AlbumRow; dir: string }> = [];
  const walk = (a: AlbumRow, dir: string) => {
    order.push({ a, dir });
    if (p.includeSub === false) return;
    const used = new Set<string>();
    for (const c of t.children.get(a.id) ?? []) {
      if (allowed && !allowed.has(c.id)) continue;
      // 打包产物是持链接即可下载的公开直链:默认只含 public 子相册(与 shares.ts#sharedAlbumIds 同口径),私有子相册需显式 includePrivate
      if (c.visibility !== "public" && !p.includePrivate) continue;
      walk(c, `${dir}/${uniqueName(used, cleanEntry(c.name, "未命名相册"))}`);
    }
  };
  const rootName = cleanEntry(album.name, "相册");
  walk(album, rootName);
  const dirOf = new Map(order.map((o) => [o.a.id, o.dir]));
  for (const o of order) addFolder(o.dir);
  const rows = await rowsByAlbums(order.map((o) => o.a.id));
  const usedBy = new Map<string, Set<string>>();
  rows.sort((a, b) => COL.compare(a.filename, b.filename));
  for (const r of rows) {
    const dir = dirOf.get(r.albumId ?? "") ?? rootName;
    const used = usedBy.get(dir) ?? usedBy.set(dir, new Set()).get(dir)!;
    entries.push({ rowId: r.id, name: `${dir}/${uniqueName(used, cleanEntry(r.filename, r.id))}`, size: r.size, storage: r.storage, key: r.key, mtime: new Date(r.sortAt) });
    const f = addFolder(dir);
    f.files++;
    f.bytes += r.size;
    if (r.kind === "video") videos++;
    else images++;
  }
  const folders = [...folderMap.values()].sort((a, b) => COL.compare(a.path, b.path));
  return { entries, folders, title: album.name, zipName: `${rootName}-${stamp()}.zip`, albumName: album.name, images, videos };
}

function expiryOf(hours: unknown, fallback: number | null): Date | null {
  const h = hours === undefined ? fallback : hours === null || hours === "never" ? null : Number(hours);
  if (h === null) return null;
  if (!Number.isFinite(h) || h < 1 / 60 || h > MAX_HOURS) throw E.badRequest(`过期时间必须在 1 分钟 ~ ${MAX_HOURS} 小时之间,或选择「永久」`);
  return new Date(Date.now() + h * 3600_000);
}

/** 创建打包任务(同步完成校验与计划,真正的打包在串行泳道 pack 里后台执行) */
export async function createPack(user: AuthUser, body: PackBody): Promise<JobRow> {
  const mode: "files" | "album" = typeof body.album === "string" && body.album ? "album" : "files";
  let ids: string[] | undefined;
  if (mode === "files") {
    if (!Array.isArray(body.ids) || !body.ids.length || body.ids.length > MAX_IDS) throw E.badRequest(`ids 必须是 1~${MAX_IDS} 个文件 id 的数组`);
    ids = [...new Set(body.ids.map(String))];
  }
  const pw = cleanPassword(body.password);
  if (pw === "") throw E.badRequest("密码无效(1~128 个字符,不含控制字符)");
  const expires = expiryOf(body.expireHours, 24);
  const includeSub = body.includeSub !== false;
  const includePrivate = body.includePrivate === true;
  // 打包读取的是原文件字节:等价于「下载原图/原视频」,必须同时具备 original 权限,否则 share 权限可绕过原文件保护
  if (!can(user, "original")) throw E.forbidden("打包会包含原图/原视频,需要「下载原图」(original)权限");

  const active = await db.select({ n: sql<number>`count(*)` }).from(jobs).where(and(eq(jobs.kind, "pack"), eq(jobs.ownerId, user.id), inArray(jobs.status, ["queued", "running"])));
  if (Number(active[0]?.n ?? 0) >= 5) throw E.tooMany("同时进行的打包任务过多(上限 5 个),请等待完成", 10);

  const plan = await planPack(user, { mode, ids, album: typeof body.album === "string" ? body.album : undefined, includeSub, includePrivate });
  if (!plan.entries.length) throw E.badRequest("没有可打包的文件(相册为空或文件不可见)");
  if (plan.entries.length > MAX_FILES) throw E.badRequest(`文件过多(${plan.entries.length} > ${MAX_FILES}),请分批打包`);
  const total = plan.entries.reduce((n, e) => n + e.size, 0);
  await fs.mkdir(dirs.shares, { recursive: true });
  const st = await fs.statfs(dirs.shares).catch(() => null);
  const free = st ? Number(st.bavail) * Number(st.bsize) : null;
  if (free !== null && free < total + config.minFreeDiskMb * 1048576) {
    throw new ApiError(507, "insufficient_storage", `服务器剩余空间不足(需要 ${Math.ceil(total / 1048576)}MB + 预留 ${config.minFreeDiskMb}MB,剩余 ${Math.round(free / 1048576)}MB)`);
  }

  const id = newJobId();
  await insertJob({
    id, kind: "pack", ownerId: user.id, ownerName: user.username, status: "queued", title: plan.title, stage: "排队中",
    totalFiles: plan.entries.length, totalBytes: total, fileName: plan.zipName, expiresAt: expires,
    params: { mode, ids, album: typeof body.album === "string" ? body.album : null, albumName: plan.albumName, includeSub, includePrivate, hasPw: !!pw, ...(pw ? { pw: sealSecret(pw) } : {}), expireHours: body.expireHours === undefined ? 24 : body.expireHours, background: false },
    detail: { source: mode, albumName: plan.albumName, includeSub: mode === "album" ? includeSub : null, files: plan.entries.length, bytes: total, images: plan.images, videos: plan.videos, folders: plan.folders.slice(0, 500), foldersTruncated: plan.folders.length > 500 },
  });
  await jobLog("pack.create", { id, user: user.username, mode, files: plan.entries.length, bytes: total });
  schedulePack(id);
  return (await getJob(id))!;
}

export function schedulePack(id: string): void {
  abortOf(id);
  inLane("pack", () => runPack(id));
}

export const shareFile = (id: string) => path.join(dirs.shares, `${id}.zip`);

async function runPack(id: string): Promise<void> {
  const row = await getJob(id);
  if (!row || (row.status !== "queued" && row.status !== "running")) return;
  const ctl = abortOf(id);
  const p = paramsOf(row);
  const part = `${shareFile(id)}.part`;
  const failIt = async (msg: string) => {
    await fs.unlink(part).catch(() => undefined);
    if (await getJob(id)) await patchJob(id, { status: "failed", error: msg, stage: "", finishedAt: new Date() });
    dropLive(id);
    await addBanner({ userId: row.ownerId, kind: "error", title: `打包失败:${row.title}`, body: msg, link: "/settings", jobId: id }).catch(() => undefined);
    await jobLog("pack.failed", { id, msg });
  };
  try {
    await patchJob(id, { status: "running", stage: "正在生成打包计划…", error: null });
    const user = await loadUser(row.ownerId);
    if (!user) return await failIt("任务所属用户不存在或已被禁用");
    const plan = await planPack(user, { mode: p.mode === "album" ? "album" : "files", ids: p.ids as string[] | undefined, album: (p.album as string) ?? undefined, includeSub: p.includeSub !== false, includePrivate: p.includePrivate === true });
    if (!plan.entries.length) return await failIt("没有可打包的文件(内容已被移除或不可见)");
    // 创建后到执行前相册可能变大:重算计划后必须复查文件数与磁盘,与创建时同口径
    if (plan.entries.length > MAX_FILES) return await failIt(`文件过多(${plan.entries.length} > ${MAX_FILES}),请分批打包`);
    const total = plan.entries.reduce((n, e) => n + e.size, 0);
    {
      await fs.mkdir(dirs.shares, { recursive: true });
      const fst = await fs.statfs(dirs.shares).catch(() => null);
      const free = fst ? Number(fst.bavail) * Number(fst.bsize) : null;
      if (free !== null && free < total + config.minFreeDiskMb * 1048576) {
        return await failIt(`服务器剩余空间不足(需要 ${Math.ceil(total / 1048576)}MB + 预留 ${config.minFreeDiskMb}MB,剩余 ${Math.round(free / 1048576)}MB)`);
      }
    }
    progress(id, { totalFiles: plan.entries.length, totalBytes: total, doneFiles: 0, doneBytes: 0, stage: "开始打包…" });

    // 创建时要求加密:解不出密码(secret.key 丢失 / SESSION_SECRET 轮换 / 库迁移)必须失败,绝不能静默降级成无密码 ZIP
    const pwPlain = p.pw ? openSecret(p.pw) ?? undefined : undefined;
    if (p.pw && !pwPlain) return await failIt("无法解密打包密码(密钥已变更),为避免生成未加密的压缩包已中止,请重新创建打包任务");

    let doneBytes = 0;
    async function* sources(): AsyncGenerator<ZipSource> {
      for (let i = 0; i < plan.entries.length; i++) {
        const e = plan.entries[i];
        progress(id, { doneFiles: i, stage: e.name });
        yield { name: e.name, mtime: e.mtime, open: async () => materialize(e.storage, e.key) };
      }
    }
    const r = await writeZip(part, sources(), {
      password: pwPlain,
      signal: ctl.signal,
      onProgress: (x) => {
        doneBytes += x.bytes;
        progress(id, { doneBytes });
      },
    });
    if (!(await getJob(id))) {
      await fs.unlink(part).catch(() => undefined); // 任务已被用户删除
      return;
    }
    if (!r.entries) return await failIt("所有源文件都已不可读,未生成压缩包");
    await fs.rename(part, shareFile(id));
    const hours = p.expireHours;
    const expiresAt = hours === null || hours === "never" ? null : new Date(Date.now() + Number(hours ?? 24) * 3600_000);
    await patchJob(id, {
      status: "done", stage: "", token: randomBytes(24).toString("base64url"), fileSize: r.size, fileName: plan.zipName, expiresAt,
      doneFiles: r.entries, totalFiles: plan.entries.length, doneBytes: total, finishedAt: new Date(),
      stats: { missing: r.skipped.length, errors: r.skipped.slice(0, 50).map((n) => ({ name: n, error: "源文件不可读,已跳过" })) },
      detail: { ...((row.detail as object) ?? {}), files: plan.entries.length, bytes: total, folders: plan.folders.slice(0, 500), foldersTruncated: plan.folders.length > 500 },
    });
    dropLive(id);
    const fresh = await getJob(id);
    if (fresh && paramsOf(fresh).background === true) {
      await addBanner({ userId: row.ownerId, kind: "success", title: `打包完成:${plan.title}`, body: `共 ${r.entries} 个文件,${Math.ceil(r.size / 1048576)} MB。请到「设置 → 相册管理 → 分享」复制直链${expiresAt ? "(该压缩包将在到期后自动清除)" : ""}。`, link: "/settings", jobId: id }).catch(() => undefined);
    }
    await jobLog("pack.done", { id, files: r.entries, size: r.size, missing: r.skipped.length });
  } catch (e) {
    if (ctl.signal.aborted) {
      await fs.unlink(part).catch(() => undefined);
      dropLive(id);
      return;
    }
    await failIt(`打包失败:${(e as Error).message}`);
  } finally {
    dropLive(id);
  }
}

/** 修改过期时间(从现在起算);hours = null → 永久 */
export async function setShareExpiry(row: JobRow, hours: unknown): Promise<void> {
  if (row.kind !== "pack" || row.status !== "done") throw E.conflict("只有已完成且未清除的压缩包可以修改过期时间");
  await patchJob(row.id, { expiresAt: expiryOf(hours, null) });
}

/** 清除打包产物(过期自动清除 / 手动),保留记录供设置页查看 */
export async function expireShare(row: JobRow, reason: string): Promise<void> {
  await fs.unlink(shareFile(row.id)).catch(() => undefined);
  await patchJob(row.id, { status: "expired", token: null, clearedAt: new Date(), stage: "" });
  await jobLog("share.expired", { id: row.id, title: row.title, owner: row.ownerName, size: row.fileSize, reason });
}

/** 删除打包任务与产物(运行中则先中止) */
export async function deletePack(row: JobRow): Promise<void> {
  const { abortJob, deleteJobRow } = await import("./jobs");
  abortJob(row.id);
  await fs.unlink(shareFile(row.id)).catch(() => undefined);
  await fs.unlink(`${shareFile(row.id)}.part`).catch(() => undefined);
  await deleteJobRow(row.id);
  await jobLog("share.deleted", { id: row.id, title: row.title, owner: row.ownerName });
}

export async function findShareByToken(token: string): Promise<JobRow | null> {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return null;
  const [row] = await db.select().from(jobs).where(and(eq(jobs.token, token), eq(jobs.kind, "pack"), eq(jobs.status, "done"))).limit(1);
  return row ?? null;
}
