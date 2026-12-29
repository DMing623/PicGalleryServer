// SPDX-License-Identifier: MIT
import fs from "node:fs/promises";
import path from "node:path";
import { and, desc, eq, inArray } from "drizzle-orm";
import { db, isUniqueViolation } from "@/db";
import { albums, blocklist, media } from "@/db/schema";
import type { AuthUser } from "./auth";
import { config } from "./config";
import { E } from "./http";
import { randomId } from "./media/types";
import { enqueue } from "./queue";
import { driverFor } from "./storage";

/**
 * 删除黑名单(排除名单)。
 *
 * 删除媒体时若未勾选「同时删除源文件」,原文件保留在服务器上,只把记录移入本表:
 *  - 挂载目录扫描时按 (storage='ext', storage_key=绝对路径) 跳过,文件不会被重新入库
 *  - 设置页「删除黑名单」可解除(恢复记录并重新生成缩略图),或彻底删除源文件
 *
 * 本模块刻意不 import ./albums,避免与 albums.ts(需要调用 addToBlocklist)形成循环依赖。
 */

type Row = typeof media.$inferSelect;
type BlockRow = typeof blocklist.$inferSelect;

/**
 * 文件夹条目:删除挂载目录下的整个子相册(文件夹)时,黑名单只记录这一个文件夹,不再逐个列出其中的文件。
 *  - 复用 pgs_blocklist 表(无需改表结构):kind = "folder",storage = "ext",storage_key = 文件夹绝对路径;
 *    meta.folder 保存原相册信息(代码/名称/父相册/可见性/只读/文件数/总大小),用于解除时原样恢复层级;
 *  - 优先级:文件夹 > 文件。整个文件夹入黑名单时,其中已有的文件条目(及更深层的文件夹条目)一并消失;
 *  - 解除文件夹:恢复相册到原层级,其中全部内容(含曾单独被排除的文件)重新参与扫描。
 */
export const FOLDER_KIND = "folder";

export interface FolderInfo {
  code: string;
  name: string;
  description?: string;
  parentId: string | null;
  parentCode: string | null;
  visibility: "public" | "private";
  readonly: boolean;
  sortOrder?: number;
  /** 删除时该文件夹(含子相册)内的文件数 / 总字节数 / 相册数 */
  files: number;
  size: number;
  albums: number;
}

function folderInfoOf(b: Pick<BlockRow, "meta">): FolderInfo | null {
  const m = b.meta as { folder?: FolderInfo } | null;
  return m && typeof m === "object" && m.folder ? m.folder : null;
}

function isInside(child: string, dir: string): boolean {
  return child === dir || child.startsWith(dir + path.sep);
}

/** 当前黑名单中的文件夹条目路径 */
export async function blockedFolderRoots(): Promise<string[]> {
  const rows = await db
    .select({ k: blocklist.storageKey })
    .from(blocklist)
    .where(and(eq(blocklist.storage, "ext"), eq(blocklist.kind, FOLDER_KIND)));
  return rows.map((r) => r.k);
}

/** 找出黑名单中位于 dir 之内(不含 dir 本身)的全部条目 id(文件与更深层文件夹),供「文件夹优先级更高」时清理 */
export async function nestedBlockIds(dir: string, storage: "ext" | "webdav" = "ext"): Promise<string[]> {
  const rows = await db
    .select({ id: blocklist.id, k: blocklist.storageKey })
    .from(blocklist)
    .where(eq(blocklist.storage, storage));
  return rows.filter((r) => r.k !== dir && (storage === "webdav" ? r.k.startsWith(`${dir}/`) : isInside(r.k, dir))).map((r) => r.id);
}

/** 扫描时用于快速跳过的 ext 路径集合(5 秒内存缓存) */
let extCache: { at: number; keys: Set<string> } | null = null;

export function invalidateBlocklist() {
  extCache = null;
}

export async function blockedExtKeys(): Promise<Set<string>> {
  if (extCache && Date.now() - extCache.at < 5000) return extCache.keys;
  // ext(绝对路径)与 webdav(`<连接id>/<路径>`)的键格式不会冲突,合并成一个集合
  const rows = await db.select({ k: blocklist.storageKey }).from(blocklist).where(inArray(blocklist.storage, ["ext", "webdav"]));
  extCache = { at: Date.now(), keys: new Set(rows.map((r) => r.k)) };
  return extCache.keys;
}

/** 把即将删除的媒体记录写入黑名单(同 (storage,key) 已存在则忽略) */
export async function addToBlocklist(rows: Row[], user: AuthUser | null) {
  if (!rows.length) return;
  const values: Array<typeof blocklist.$inferInsert> = rows.map((r) => ({
    id: randomId(14),
    mediaId: r.id,
    albumId: r.albumId,
    albumCode: null,
    kind: r.kind,
    filename: r.filename,
    mime: r.mime,
    size: r.size,
    storage: r.storage,
    storageKey: r.storageKey,
    hash: r.hash,
    takenAt: r.takenAt,
    sortAt: r.sortAt,
    meta: r.meta,
    note: r.note,
    createdBy: user?.id ?? null,
  }));
  // 相册代码随记录一起保存,便于相册被删除后仍能说明来源
  const ids = [...new Set(rows.map((r) => r.albumId).filter((v): v is string => !!v))];
  if (ids.length) {
    const names = await db.select({ id: albums.id, code: albums.code }).from(albums);
    const byId = new Map(names.map((a) => [a.id, a.code]));
    for (const v of values) v.albumCode = v.albumId ? byId.get(v.albumId) ?? null : null;
  }
  await db.insert(blocklist).values(values).onConflictDoNothing();
  invalidateBlocklist();
}

export async function listBlocklist(limit = 5000, offset = 0) {
  const rows = await db
    .select({
      id: blocklist.id,
      mediaId: blocklist.mediaId,
      albumId: blocklist.albumId,
      albumCode: blocklist.albumCode,
      kind: blocklist.kind,
      filename: blocklist.filename,
      mime: blocklist.mime,
      size: blocklist.size,
      storage: blocklist.storage,
      storageKey: blocklist.storageKey,
      note: blocklist.note,
      createdBy: blocklist.createdBy,
      createdAt: blocklist.createdAt,
      albumName: albums.name,
      meta: blocklist.meta,
    })
    .from(blocklist)
    .leftJoin(albums, eq(blocklist.albumId, albums.id))
    .orderBy(desc(blocklist.createdAt))
    .limit(limit)
    .offset(offset);
  // 文件条目的 meta 体积大且列表用不到,只对文件夹条目提取摘要
  return rows.map(({ meta, ...r }) => {
    if (r.kind !== FOLDER_KIND) return { ...r, folder: null as null | { files: number; albums: number; size: number } };
    const f = folderInfoOf({ meta });
    return { ...r, folder: { files: f?.files ?? 0, albums: f?.albums ?? 1, size: f?.size ?? r.size } };
  });
}

async function getEntry(id: string) {
  const [b] = await db.select().from(blocklist).where(eq(blocklist.id, id)).limit(1);
  if (!b) throw E.notFound("黑名单记录不存在");
  return b;
}

/** 解除黑名单:恢复媒体记录(状态 pending)并重新生成缩略图/预览图 */
export async function unblock(id: string) {
  const b = await getEntry(id);
  if (b.kind === FOLDER_KIND) return unblockFolder(b);
  const driver = await driverFor(b.storage);
  const info = await driver.stat(b.storageKey);
  if (!info) throw E.badRequest("源文件已不存在,无法恢复(可直接彻底删除该记录)", "source_missing");

  let albumId: string | null = null;
  if (b.albumId) {
    const [a] = await db.select({ id: albums.id }).from(albums).where(eq(albums.id, b.albumId)).limit(1);
    albumId = a?.id ?? null;
  }
  // 复用原 id:删除→反悔后 /f/<id> 外链仍然有效(issue §2.5)
  const reuseId = b.mediaId;
  let newId = reuseId && reuseId.length ? reuseId : randomId(12);
  const values = {
    albumId,
    kind: b.kind,
    filename: b.filename,
    mime: b.mime,
    size: info.size,
    mtimeMs: Math.round(info.mtimeMs), // 恢复后「同尺寸覆盖」检测依赖 mtime,缺失会让它失效
    hash: b.hash,
    takenAt: b.takenAt,
    sortAt: b.sortAt ?? new Date(),
    storage: b.storage,
    storageKey: b.storageKey,
    status: "pending" as const,
    note: b.note,
    meta: b.meta,
    searchText: b.filename.toLowerCase(),
  };
  try {
    await db.insert(media).values({ id: newId, ...values });
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    // id 或 (storage,storage_key) 冲突:先换新 id 再试一次;仍冲突说明同一源文件已有记录
    newId = randomId(12);
    try {
      await db.insert(media).values({ id: newId, ...values });
    } catch (e2) {
      if (isUniqueViolation(e2)) throw E.conflict("该文件已存在于相册中,无需恢复");
      throw e2;
    }
  }
  await db.delete(blocklist).where(eq(blocklist.id, id));
  invalidateBlocklist();
  enqueue(newId, true); // 重新生成缩略图与元数据
  return { id: newId, albumId };
}

/**
 * 解除文件夹黑名单:把相册恢复到原来的层级,并重新扫描该文件夹(其中所有内容、含曾单独被排除的文件都恢复)。
 * 原相册代码尽量沿用(外链/书签不失效);原父相册已不存在时回落到物理上级目录对应的挂载相册。
 */
async function unblockDavFolder(b: BlockRow) {
  const { splitKey, davRootPath, getMount, statRemote } = await import("./storage/webdav");
  const { mountId, rel } = splitKey(b.storageKey);
  const m = await getMount(mountId);
  if (!m) throw E.badRequest("该文件夹所属的 WebDAV 连接已不存在,无法恢复(请重新挂载其上级目录,或直接删除该记录)", "mount_missing");
  const st = await statRemote(m, rel);
  if (!st?.isDir) throw E.badRequest("云端文件夹已不存在,无法恢复(可直接彻底删除该记录)", "source_missing");
  const info = folderInfoOf(b);
  const rootPath = davRootPath(mountId, rel);
  const all = await db.select({ id: albums.id, code: albums.code, rootPath: albums.rootPath, visibility: albums.visibility, readonly: albums.readonly }).from(albums);
  const existing = all.find((a) => a.rootPath === rootPath);
  const parentRel = rel.split("/").slice(0, -1).join("/");
  const parent =
    (info?.parentId ? all.find((a) => a.id === info.parentId) : undefined) ??
    all.find((a) => a.rootPath === davRootPath(mountId, parentRel)) ??
    null;
  if (!existing && !parent) throw E.badRequest("该文件夹的上级 WebDAV 相册已不在登记中,无法恢复(请先重新挂载其上级目录,或直接删除该记录)", "mount_missing");
  const nested = await nestedBlockIds(b.storageKey, "webdav");
  let albumId = existing?.id ?? null;
  let albumCode = existing?.code ?? null;
  await db.transaction(async (tx) => {
    await tx.delete(blocklist).where(eq(blocklist.id, b.id));
    if (nested.length) await tx.delete(blocklist).where(inArray(blocklist.id, nested));
    if (existing) return;
    let code = info?.code && /^alb_[A-Za-z0-9]+$/.test(info.code) ? info.code : `alb_${randomId(8)}`;
    if (all.some((a) => a.code === code)) code = `alb_${randomId(8)}`;
    albumId = randomId(14);
    albumCode = code;
    await tx.insert(albums).values({
      id: albumId, code, name: info?.name || rel.split("/").pop() || rel, description: info?.description ?? "",
      parentId: parent?.id ?? null, kind: "managed", storage: "webdav", rootPath,
      visibility: info?.visibility ?? (parent?.visibility as "public" | "private" | undefined) ?? "private",
      readonly: info?.readonly ?? parent?.readonly ?? true, sortOrder: info?.sortOrder ?? 0,
    });
  });
  invalidateBlocklist();
  const alb = await import("./albums");
  alb.invalidateAlbums();
  if (albumCode) void alb.scanAlbum(albumCode, true).catch((e) => console.warn("[blocklist] 恢复 WebDAV 文件夹后扫描未执行,将由定时扫描补齐:", (e as Error)?.message ?? e));
  return { id: albumId, albumId, albumCode, folder: true };
}

async function unblockFolder(b: BlockRow) {
  if (b.storage === "webdav") return unblockDavFolder(b);
  const dir = b.storageKey;
  const st = await fs.stat(dir).catch(() => null);
  if (!st?.isDirectory()) throw E.badRequest("文件夹已不存在,无法恢复(可直接彻底删除该记录)", "source_missing");
  const info = folderInfoOf(b);

  const all = await db
    .select({ id: albums.id, code: albums.code, kind: albums.kind, rootPath: albums.rootPath, visibility: albums.visibility, readonly: albums.readonly })
    .from(albums);
  const mounts = all.filter((a) => a.kind === "mounted" && a.rootPath);
  const existing = mounts.find((a) => a.rootPath === dir);
  const covering = mounts
    .filter((a) => isInside(dir, a.rootPath as string) && a.rootPath !== dir)
    .sort((x, y) => (y.rootPath as string).length - (x.rootPath as string).length)[0];
  if (!existing && !covering) {
    throw E.badRequest("该文件夹所属的挂载目录已不在登记中,无法恢复(请先重新挂载其上级目录,或直接删除该记录)", "mount_missing");
  }
  const parent =
    (info?.parentId ? all.find((a) => a.id === info.parentId) : undefined) ??
    mounts.find((a) => a.rootPath === path.dirname(dir)) ??
    covering ??
    null;

  const nested = await nestedBlockIds(dir);
  let albumId = existing?.id ?? null;
  let albumCode = existing?.code ?? null;
  await db.transaction(async (tx) => {
    await tx.delete(blocklist).where(eq(blocklist.id, b.id));
    if (nested.length) await tx.delete(blocklist).where(inArray(blocklist.id, nested));
    if (existing) return;
    let code = info?.code && /^dir_[A-Za-z0-9]+$/.test(info.code) ? info.code : `dir_${randomId(8)}`;
    if (all.some((a) => a.code === code)) code = `dir_${randomId(8)}`;
    albumId = randomId(14);
    albumCode = code;
    await tx.insert(albums).values({
      id: albumId,
      code,
      name: info?.name || path.basename(dir) || dir,
      description: info?.description ?? "",
      parentId: parent?.id ?? null,
      kind: "mounted",
      storage: "ext",
      rootPath: dir,
      visibility: info?.visibility ?? (parent?.visibility as "public" | "private" | undefined) ?? "private",
      readonly: info?.readonly ?? parent?.readonly ?? true,
      sortOrder: info?.sortOrder ?? 0,
    });
  });
  invalidateBlocklist();

  // 动态引入:albums.ts 静态依赖本模块,这里避免循环引用
  const alb = await import("./albums");
  alb.invalidateAlbums();
  if (albumCode) void alb.scanAlbum(albumCode, true).catch((e) => console.warn("[blocklist] 恢复文件夹后扫描未执行,将由定时扫描补齐:", (e as Error)?.message ?? e));
  return { id: albumId, albumId, albumCode, folder: true };
}

/** 彻底删除:移除服务器上的源文件并删除黑名单记录 */
export async function purgeBlocked(id: string) {
  const b = await getEntry(id);
  // 挂载目录里的文件不归本系统管:只读挂载拒绝物理删除(issue §1.10)。
  // 不能只按 album_id 查 readonly:挂载登记被移除后相册行已不存在,会得到 undefined 而误放行。
  // 因此按源文件路径找覆盖它的已登记挂载(取最深的一层);找不到(登记已移除)同样拒绝。
  if (b.storage === "ext") {
    const mounts = await db.select({ rootPath: albums.rootPath, readonly: albums.readonly }).from(albums).where(eq(albums.kind, "mounted"));
    let best: { root: string; readonly: boolean } | null = null;
    for (const m of mounts) {
      if (!m.rootPath) continue;
      const root = path.resolve(m.rootPath);
      if ((b.storageKey === root || b.storageKey.startsWith(root + path.sep)) && (!best || root.length > best.root.length)) {
        best = { root, readonly: !!m.readonly };
      }
    }
    if (!best) throw E.forbidden("该文件所在的挂载目录已不在登记中,无法确认是否可写,不能物理删除(请先重新挂载为可写目录)");
    if (best.readonly) throw E.forbidden("该文件位于只读挂载目录,不能物理删除");
    // 文件夹条目:绝不允许删除挂载根目录本身
    if (b.kind === FOLDER_KIND && best.root === b.storageKey) throw E.forbidden("不能物理删除挂载根目录");
  }
  if (b.storage === "webdav") {
    // 云端文件:找覆盖它的 WebDAV 相册,只读 / 找不到登记都拒绝物理删除
    const { splitKey } = await import("./storage/webdav");
    const { mountId, rel } = splitKey(b.storageKey);
    const dav = await db.select({ rootPath: albums.rootPath, readonly: albums.readonly }).from(albums).where(eq(albums.storage, "webdav"));
    let best: { len: number; readonly: boolean } | null = null;
    for (const a of dav) {
      const m = a.rootPath ? /^dav:\/\/([^/]+)\/?(.*)$/.exec(a.rootPath) : null;
      if (!m || m[1] !== mountId) continue;
      const root = m[2];
      if ((rel === root || !root || rel.startsWith(`${root}/`)) && (!best || root.length > best.len)) best = { len: root.length, readonly: !!a.readonly };
    }
    if (!best) throw E.forbidden("该文件所在的 WebDAV 相册已不在登记中,无法确认是否可写,不能物理删除");
    if (best.readonly) throw E.forbidden("该文件位于只读 WebDAV 相册,不能删除云端文件;请先把相册改为可写");
  }
  try {
    if (b.kind === FOLDER_KIND && b.storage === "webdav") {
      const { splitKey, removeDavDir } = await import("./storage/webdav");
      const { mountId, rel } = splitKey(b.storageKey);
      await removeDavDir(mountId, rel);
      const nested = await nestedBlockIds(b.storageKey, "webdav");
      if (nested.length) await db.delete(blocklist).where(inArray(blocklist.id, nested));
    } else if (b.kind === FOLDER_KIND) {
      if (b.storage !== "ext" || !path.isAbsolute(b.storageKey) || b.storageKey === path.parse(b.storageKey).root) throw new Error("非法的文件夹路径");
      await fs.rm(b.storageKey, { recursive: true, force: true });
      // 文件夹内部残留的黑名单条目一并清理
      const nested = await nestedBlockIds(b.storageKey);
      if (nested.length) await db.delete(blocklist).where(inArray(blocklist.id, nested));
    } else {
      await (await driverFor(b.storage)).remove(b.storageKey);
    }
  } catch (e) {
    console.error("[blocklist] remove source failed", b.storageKey, e);
    throw E.conflict(`删除源文件失败:${(e as Error)?.message ?? e}`);
  }
  await db.delete(blocklist).where(eq(blocklist.id, id));
  invalidateBlocklist();
  return { deleted: true };
}

/* ---------- 源文件已不存在的黑名单记录:自动清理 ---------- */

/** 连续几次检测都「确认缺失」才清理(定时任务;手动清理不受此限) */
export const BLOCKLIST_PRUNE_STRIKES = 2;
/** 定时检测间隔 */
export const BLOCKLIST_PRUNE_INTERVAL_MS = 10 * 60_000;

const g = globalThis as typeof globalThis & { __pgsBlockPrune?: { strikes: Map<string, number>; running: boolean } };
const prune = (g.__pgsBlockPrune ??= { strikes: new Map(), running: false });

type Presence = "exists" | "missing" | "unknown";

/** 只有 ENOENT / ENOTDIR 才算「确认缺失」;权限、IO 等错误一律 unknown(宁可保留记录) */
async function probeFile(abs: string, dir = false): Promise<Presence> {
  try {
    const st = await fs.stat(abs);
    return (dir ? st.isDirectory() : st.isFile()) ? "exists" : "missing";
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unknown";
  }
}

function localAbsOrNull(key: string): string | null {
  const abs = path.resolve(config.dataDir, key);
  return abs === config.dataDir || abs.startsWith(config.dataDir + path.sep) ? abs : null;
}

/**
 * 检测黑名单里每条记录的源文件是否还在,不在了就删除记录(源文件都没了,谈不上「解除」)。
 *  - 典型场景:挂载相册里被排除的文件,之后在服务器上被直接删掉。
 *  - 保护:① 挂载目录本身不可访问 / 是空目录(疑似磁盘没挂上)→ 该挂载下的记录一律跳过;
 *          ② 定时模式要连续 BLOCKLIST_PRUNE_STRIKES 次确认缺失才删;`force`(设置页手动「立即清理」)只需一次;
 *          ③ 只认 ENOENT/ENOTDIR 为缺失;WebDAV 不检测(网络错误无法与「不存在」区分)。
 */
export async function pruneMissingBlocked(opts: { force?: boolean } = {}): Promise<{ checked: number; removed: number; skipped: number }> {
  if (prune.running) return { checked: 0, removed: 0, skipped: 0 };
  prune.running = true;
  try {
    const rows = await db
      .select({ id: blocklist.id, storage: blocklist.storage, storageKey: blocklist.storageKey, kind: blocklist.kind })
      .from(blocklist);
    const mounts = (await db.select({ rootPath: albums.rootPath }).from(albums).where(eq(albums.kind, "mounted")))
      .map((m) => (m.rootPath ? path.resolve(m.rootPath) : ""))
      .filter(Boolean)
      .sort((a, b) => b.length - a.length); // 最深的一层优先
    const rootOk = new Map<string, boolean>();
    const rootUsable = async (root: string) => {
      let v = rootOk.get(root);
      if (v === undefined) {
        try {
          const st = await fs.stat(root);
          v = st.isDirectory() && (await fs.readdir(root)).length > 0;
        } catch {
          v = false;
        }
        rootOk.set(root, v);
      }
      return v;
    };

    const alive = new Set(rows.map((r) => r.id));
    for (const k of [...prune.strikes.keys()]) if (!alive.has(k)) prune.strikes.delete(k);

    const toRemove: string[] = [];
    let checked = 0;
    let skipped = 0;
    for (const r of rows) {
      let abs: string | null = null;
      if (r.storage === "ext") {
        if (!path.isAbsolute(r.storageKey)) continue;
        abs = path.resolve(r.storageKey);
        const root = mounts.find((m) => abs === m || abs!.startsWith(m + path.sep));
        if (root && !(await rootUsable(root))) {
          skipped++;
          continue;
        }
      } else if (r.storage === "local") {
        abs = localAbsOrNull(r.storageKey);
      }
      if (!abs) continue; // webdav / 非法路径:不检测
      checked++;
      const p = await probeFile(abs, r.kind === FOLDER_KIND);
      if (p === "missing") {
        const n = (prune.strikes.get(r.id) ?? 0) + 1;
        if (opts.force || n >= BLOCKLIST_PRUNE_STRIKES) toRemove.push(r.id);
        else prune.strikes.set(r.id, n);
      } else {
        prune.strikes.delete(r.id);
        if (p === "unknown") skipped++;
      }
    }
    for (let i = 0; i < toRemove.length; i += 200) {
      const part = toRemove.slice(i, i + 200);
      await db.delete(blocklist).where(inArray(blocklist.id, part));
      for (const id of part) prune.strikes.delete(id);
    }
    if (toRemove.length) {
      invalidateBlocklist();
      console.log(`[blocklist] 源文件已不存在,自动清理 ${toRemove.length} 条黑名单记录`);
    }
    return { checked, removed: toRemove.length, skipped };
  } finally {
    prune.running = false;
  }
}
