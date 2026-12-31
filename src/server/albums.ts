// SPDX-License-Identifier: MIT
import { albumTotals } from "./album-totals";
import { asyncCache, totalCache } from "./async-cache";
import { deleteFavoritesForMedia } from "./favorites";
import fs from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db, rawQuery } from "@/db";
import { albums, blocklist, media } from "@/db/schema";
import { can, type AuthUser } from "./auth";
import { blockedExtKeys, blockedFolderRoots, FOLDER_KIND, invalidateBlocklist, nestedBlockIds, type FolderInfo } from "./blocklist";
import { config, dirs } from "./config";
import { E } from "./http";
import { removeDerived } from "./media/derive";
import { removeRemoteDerived } from "./storage/derived-remote";
import { detectKind, randomId } from "./media/types";
import { cancelRetry, enqueue } from "./queue";
import { driverFor, isStorageCode } from "./storage";
import { browseDav, cleanRel, davRootPath, dropMountIfUnused, ensureDir, getMount, getMountOpts, listDir, normalizeDavUrl, parseDavRoot, registerMount, removeDavDir, resolveDavUrl, type DavDerivedOpts } from "./storage/webdav";
import { getSite } from "./settings";
import { deleteKeysForMedia } from "./keys";

/**
 * 相册分类:树结构、可见性、挂载目录扫描。
 * 相册代码: alb_xxxxxxxx = 受管相册(数据存放于 DATA_DIR,或 storage=webdav 时对应远端 WebDAV 目录,rootPath=dav://…); dir_xxxxxxxx = 挂载的服务器绝对路径目录。
 * 可见性: 游客仅可见 "自身及全部祖先均为 public" 的相册;登录用户(任意角色)可见全部。
 */

export type AlbumRow = typeof albums.$inferSelect;

interface Tree {
  rows: AlbumRow[];
  byId: Map<string, AlbumRow>;
  byCode: Map<string, AlbumRow>;
  children: Map<string | null, AlbumRow[]>;
  /** 游客可见(自身及全部祖先 public)的相册 id 集合,随树一起缓存 */
  publicIds: Set<string>;
  at: number;
}

interface Stats {
  at: number;
  counts: Map<string, AlbumCounts>;
  covers: Map<string, string>;
}

/** 相册结构变化(建/改/删/挂载):立即失效 */
export function invalidateAlbums() {
  treeCache.invalidate();
  statsCache.invalidate();
}

/**
 * 媒体数量变化(每个文件入库都会调用):防抖失效,避免批量上传期间
 * 每个文件都触发一次全表聚合。
 */
let statsTimer: NodeJS.Timeout | null = null;
export function invalidateMediaCaches() {
  totalCache.clear();
  if (statsTimer) return;
  statsTimer = setTimeout(() => {
    statsTimer = null;
    statsCache.invalidate();
  }, 2000);
  statsTimer.unref?.();
}

const collator = new Intl.Collator("zh");

/** 同级文件夹排序:置顶优先 → 序号从小到大 → 名称(序号相同时的兜底) */
function albumCmp(a: AlbumRow, b: AlbumRow): number {
  return (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || a.sortOrder - b.sortOrder || collator.compare(a.name, b.name);
}

/** 同级序号比较:已有序号(>0)按序号从小到大,未分配(<=0)排在最后;相同时按名称、id 兜底 */
function orderCmp(a: AlbumRow, b: AlbumRow): number {
  return (a.sortOrder > 0 ? 0 : 1) - (b.sortOrder > 0 ? 0 : 1) || a.sortOrder - b.sortOrder || collator.compare(a.name, b.name) || a.id.localeCompare(b.id);
}

/**
 * 把每个同级分组的序号规整为连续的 1..N(N = 该分组的文件夹数):
 * - 未分配(sort_order<=0)的新建 / 扫描出 / 移入的文件夹接在末尾(多个时按名称顺序);
 * - 删除、移走文件夹留下的空档、序号重复、超出文件夹总数的大序号,加载树时都会自动收拢;
 * - 只回写发生变化的行;补号失败不影响读取(内存里仍按规整结果排序,下次加载重试)。
 */
async function normalizeOrders(rows: AlbumRow[]): Promise<void> {
  const ids = new Set(rows.map((r) => r.id));
  const groups = new Map<string | null, AlbumRow[]>();
  for (const r of rows) {
    const k = r.parentId && ids.has(r.parentId) ? r.parentId : null;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(r);
  }
  for (const g of groups.values()) {
    g.sort(orderCmp);
    for (let i = 0; i < g.length; i++) {
      const r = g[i];
      const want = i + 1;
      if (r.sortOrder === want) continue;
      try {
        await db.update(albums).set({ sortOrder: want }).where(eq(albums.id, r.id));
      } catch (e) {
        console.error("[albums] 规整文件夹序号失败", e);
      }
      r.sortOrder = want;
    }
  }
}

const treeCache = asyncCache<Tree>(10_000, async () => {
  const rows = await db.select().from(albums);
  await normalizeOrders(rows);
  rows.sort(albumCmp);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const byCode = new Map(rows.map((r) => [r.code, r]));
  const children = new Map<string | null, AlbumRow[]>();
  for (const r of rows) {
    const k = r.parentId && byId.has(r.parentId) ? r.parentId : null;
    (children.get(k) ?? children.set(k, []).get(k)!).push(r);
  }
  const t: Tree = { rows, byId, byCode, children, publicIds: new Set(), at: Date.now() };
  for (const r of rows) if (effectivelyPublic(t, r)) t.publicIds.add(r.id);
  return t;
});

export function loadTree(): Promise<Tree> {
  return treeCache.get();
}

export function effectivelyPublic(t: Tree, a: AlbumRow): boolean {
  let cur: AlbumRow | undefined = a;
  let guard = 0;
  while (cur && guard++ < 64) {
    if (cur.visibility !== "public") return false;
    cur = cur.parentId ? t.byId.get(cur.parentId) : undefined;
  }
  return true;
}

export function descendants(t: Tree, id: string): string[] {
  const out: string[] = [];
  const stack = [id];
  while (stack.length) {
    const cur = stack.pop()!;
    out.push(cur);
    for (const c of t.children.get(cur) ?? []) stack.push(c.id);
  }
  return out;
}

export function breadcrumbs(t: Tree, a: AlbumRow): Array<{ code: string; name: string }> {
  const out: Array<{ code: string; name: string }> = [];
  let cur: AlbumRow | undefined = a;
  let guard = 0;
  while (cur && guard++ < 64) {
    out.unshift({ code: cur.code, name: cur.name });
    cur = cur.parentId ? t.byId.get(cur.parentId) : undefined;
  }
  return out;
}

/** 当前访问者可见的相册 id 集合;null 表示不受限(含未归类媒体) */
export async function visibleIds(user: AuthUser | null): Promise<{ t: Tree; allowed: Set<string> | null }> {
  const t = await loadTree();
  // 能浏览私有相册的称号(含被授权的游客)看到全部;其余按「游客」规则只看公开相册
  if (can(user, "browse.private")) return { t, allowed: null };
  const site = await getSite();
  if (!site.guestBrowse) return { t, allowed: EMPTY_SET };
  return { t, allowed: t.publicIds };
}

/** 相册备注(`pgs_albums.description`)最大长度,与前端 AlbumNote.tsx 的 ALBUM_NOTE_MAX 一致 */
export const ALBUM_NOTE_MAX = 5000;

const EMPTY_SET: Set<string> = new Set();

/** 按代码取相册并校验可见性;不可见一律 404(不泄露存在性) */
export async function resolveAlbum(code: string, user: AuthUser | null): Promise<{ t: Tree; album: AlbumRow; allowed: Set<string> | null }> {
  const { t, allowed } = await visibleIds(user);
  const album = t.byCode.get(code);
  if (!album || (allowed && !allowed.has(album.id))) throw E.notFound("相册不存在");
  return { t, album, allowed };
}

/** 展开 album(+后代) 的 id 列表,并与可见集合求交 */
export function scopeIds(t: Tree, album: AlbumRow, recursive: boolean, allowed: Set<string> | null): string[] {
  const ids = recursive ? descendants(t, album.id) : [album.id];
  return allowed ? ids.filter((i) => allowed.has(i)) : ids;
}

/* ---------- 统计 ---------- */

interface AlbumCounts {
  media: number;
  size: number;
  pending: number;
  failed: number;
  images: number;
  videos: number;
}

const statsCache = asyncCache<Stats>(5000, async () => {
  // 用 CAST(...) 而不是 pg 专有的 ::int / ::float8,让同一条 SQL 在 SQLite 上也能跑
  const rows = await rawQuery(sql`
    SELECT album_id,
           CAST(count(*) AS INTEGER) AS media,
           CAST(coalesce(sum(size),0) AS DOUBLE PRECISION) AS size,
           CAST(count(*) FILTER (WHERE status='pending') AS INTEGER) AS pending,
           CAST(count(*) FILTER (WHERE status='failed') AS INTEGER) AS failed,
           CAST(count(*) FILTER (WHERE kind='image') AS INTEGER) AS images,
           CAST(count(*) FILTER (WHERE kind='video') AS INTEGER) AS videos
    FROM pgs_media WHERE album_id IS NOT NULL AND missing_at IS NULL GROUP BY album_id`);
  const counts = new Map<string, AlbumCounts>();
  for (const r of rows.rows as Array<Record<string, unknown>>) {
    counts.set(String(r.album_id), {
      media: Number(r.media), size: Number(r.size), pending: Number(r.pending), failed: Number(r.failed),
      images: Number(r.images), videos: Number(r.videos),
    });
  }
  // 封面:每个相册取 sort_at 最新的一条(用窗口函数替代 pg 专有的 DISTINCT ON)
  const cov = await rawQuery(sql`
    SELECT album_id, id FROM (
      SELECT album_id, id, row_number() OVER (PARTITION BY album_id ORDER BY sort_at DESC) AS rn
      FROM pgs_media WHERE album_id IS NOT NULL AND status='ready' AND missing_at IS NULL
    ) AS ranked WHERE rn = 1`);
  const covers = new Map<string, string>();
  for (const r of cov.rows as Array<Record<string, unknown>>) covers.set(String(r.album_id), String(r.id));
  const v = { at: Date.now(), counts, covers };
  return v;
});

function loadStats(): Promise<Stats> {
  return statsCache.get();
}

const ZERO: AlbumCounts = { media: 0, size: 0, pending: 0, failed: 0, images: 0, videos: 0 };

export async function unsortedCount(): Promise<number> {
  const r = await rawQuery(sql`SELECT CAST(count(*) AS INTEGER) AS n FROM pgs_media WHERE album_id IS NULL AND missing_at IS NULL`);
  return Number((r.rows[0] as { n: number }).n);
}

export async function albumDtos(
  rows: AlbumRow[],
  t: Tree,
  user: AuthUser | null,
  allowed: Set<string> | null,
) {
  if (!rows.length) return [];
  const st = await loadStats();
  const totalFor = albumTotals(t.children, st.counts, allowed);
  const showPath = can(user, "album.mount");
  const mountRoots = mountRootMap(t);
  const coverOf = (a: AlbumRow, depth = 0): string | null => {
    if (a.coverMediaId) return a.coverMediaId;
    const own = st.covers.get(a.id);
    if (own) return own;
    if (depth > 6) return null;
    for (const c of t.children.get(a.id) ?? []) {
      if (allowed && !allowed.has(c.id)) continue;
      const v = coverOf(c, depth + 1);
      if (v) return v;
    }
    return null;
  };
  return rows.map((a) => {
    const total = totalFor(a.id);
    const own = st.counts.get(a.id) ?? ZERO;
    const parent = a.parentId ? t.byId.get(a.parentId) : undefined;
    return {
      code: a.code,
      name: a.name,
      description: a.description,
      parent: parent?.code ?? null,
      kind: a.kind,
      storage: a.storage,
      rootPath: showPath ? a.rootPath : null,
      /** 挂载目录下的子文件夹相册:删除时整个文件夹进入删除黑名单(只占一条记录) */
      mountSub: a.kind === "mounted" && !!ancestorMountOf(mountRoots, a.rootPath),
      /** WebDAV 相册下的子文件夹相册:删除时可选「同时删云端」,不勾选则整个文件夹进删除黑名单 */
      davSub: isDavAlbum(a) && davParentOf(t, a) !== null,
      visibility: a.visibility,
      readonly: a.readonly,
      effectivePublic: t.publicIds.has(a.id),
      coverId: coverOf(a),
      sortOrder: a.sortOrder,
      /** 同级文件夹总数(序号的有效范围是 1..siblings) */
      siblings: (t.children.get(parent?.id ?? null) ?? []).length,
      pinned: a.pinned,
      counts: {
        media: own.media, images: own.images, videos: own.videos, size: own.size,
        mediaTotal: total.media, sizeTotal: total.size,
        pending: own.pending, failed: own.failed,
        children: (t.children.get(a.id) ?? []).filter((c) => !allowed || allowed.has(c.id)).length,
      },
      lastScanAt: a.lastScanAt,
      createdAt: a.createdAt,
    };
  });
}

/** 列出相册。parent: undefined=全部(平铺) | null=顶层 | code=某相册的直接子相册 */
export async function listAlbums(user: AuthUser | null, parent?: string | null) {
  const { t, allowed } = await visibleIds(user);
  let rows = t.rows;
  if (parent === null) rows = t.children.get(null) ?? [];
  else if (typeof parent === "string") {
    const p = t.byCode.get(parent);
    if (!p || (allowed && !allowed.has(p.id))) throw E.notFound("父相册不存在");
    rows = t.children.get(p.id) ?? [];
  }
  if (allowed) rows = rows.filter((r) => allowed.has(r.id));
  return albumDtos(rows, t, user, allowed);
}

export async function albumDetail(code: string, user: AuthUser | null) {
  const { t, album, allowed } = await resolveAlbum(code, user);
  const kids = (t.children.get(album.id) ?? []).filter((c) => !allowed || allowed.has(c.id));
  const [dto, ...children] = await albumDtos([album, ...kids], t, user, allowed);
  return { ...dto, breadcrumbs: breadcrumbs(t, album), children };
}

/* ---------- 创建 / 修改 / 删除 ---------- */

function parentOf(t: Tree, code: string | null | undefined): AlbumRow | null {
  if (!code) return null;
  const p = t.byCode.get(code);
  if (!p) throw E.badRequest(`父相册不存在: ${code}`, "parent_not_found");
  return p;
}

function cleanName(v: unknown): string {
  if (typeof v !== "string") throw E.badRequest("相册名称不能为空");
  // 去掉控制字符(含 NUL):PostgreSQL 的 text 不接受 \x00,会让 insert 抛 22021 并留下孤儿目录
  const n = v.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!n) throw E.badRequest("相册名称不能为空");
  if (n.length > 80) throw E.badRequest("相册名称过长(最多 80 字符)");
  return n;
}

function cleanVisibility(v: unknown, def: "public" | "private" = "private"): "public" | "private" {
  if (v === undefined || v === null || v === "") return def;
  if (v !== "public" && v !== "private") throw E.badRequest("visibility 只能是 public 或 private");
  return v;
}

/**
 * 计算受管相册(local)在 DATA_DIR 下的相对目录路径(如 albums/alb_parent/alb_child)。
 * 沿父链向上拼接所有 local 受管祖先的 code,使磁盘目录层级与相册树保持一致。
 */
export function managedRelDir(byId: Map<string, AlbumRow>, a: Pick<AlbumRow, "code" | "parentId">): string {
  const segs = [a.code];
  let curId = a.parentId;
  let guard = 0;
  while (curId && guard++ < 64) {
    const p = byId.get(curId);
    if (!p) break;
    if (p.kind === "managed" && p.storage === "local") segs.unshift(p.code);
    curId = p.parentId;
  }
  return `albums/${segs.join("/")}`;
}

/** 解析受管相册当前在磁盘上的实际相对路径(兼容旧版平铺在 albums/<code> 下的目录及混合层级目录) */
async function resolveActualManagedRelDir(t: Tree, a: AlbumRow): Promise<string> {
  const expected = managedRelDir(t.byId, a);
  const expectedSt = await fs.stat(path.join(config.dataDir, expected)).catch(() => null);
  if (expectedSt?.isDirectory()) return expected;
  const flat = `albums/${a.code}`;
  if (flat !== expected) {
    const flatSt = await fs.stat(path.join(config.dataDir, flat)).catch(() => null);
    if (flatSt?.isDirectory()) return flat;
  }
  const [m] = await db
    .select({ storageKey: media.storageKey })
    .from(media)
    .where(and(eq(media.albumId, a.id), eq(media.storage, "local")))
    .limit(1);
  if (m?.storageKey) {
    const dir = path.posix.dirname(m.storageKey);
    if (dir.startsWith("albums/") && (dir === flat || dir.endsWith(`/${a.code}`))) {
      const st = await fs.stat(path.join(config.dataDir, dir)).catch(() => null);
      if (st?.isDirectory()) return dir;
    }
  }
  return expected;
}

/** 移动或合并目录(同盘优先 rename,目标已存在或跨盘时递归搬移内容后清理源目录) */
async function moveDirectory(srcAbs: string, dstAbs: string): Promise<void> {
  if (srcAbs === dstAbs) return;
  const srcSt = await fs.stat(srcAbs).catch(() => null);
  if (!srcSt?.isDirectory()) {
    await fs.mkdir(dstAbs, { recursive: true });
    return;
  }
  await fs.mkdir(path.dirname(dstAbs), { recursive: true });
  const dstSt = await fs.stat(dstAbs).catch(() => null);
  if (!dstSt) {
    try {
      await fs.rename(srcAbs, dstAbs);
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
    }
  }
  await fs.mkdir(dstAbs, { recursive: true });
  const entries = await fs.readdir(srcAbs, { withFileTypes: true });
  for (const entry of entries) {
    const s = path.join(srcAbs, entry.name);
    const d = path.join(dstAbs, entry.name);
    if (entry.isDirectory()) {
      await moveDirectory(s, d);
    } else if (entry.isFile()) {
      await moveNoOverwrite(s, d).catch(async (e) => {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        const ext = path.extname(entry.name);
        const stem = entry.name.slice(0, entry.name.length - ext.length);
        await moveNoOverwrite(s, path.join(dstAbs, `${stem}-${randomId(4)}${ext}`));
      });
    }
  }
  await fs.rm(srcAbs, { recursive: true, force: true }).catch(() => undefined);
}

/**
 * 移动相册层级时,同步把该相册及其子孙中所有受管相册(local)在 VPS 数据目录中的源文件夹搬到目标目录,
 * 并更新子树下所有 local 媒体与黑名单记录的 storageKey(兼容上层为挂载/WebDAV 相册、子孙为 local 受管相册的混合嵌套)。
 */
async function relocateManagedAlbum(t: Tree, a: AlbumRow, nextParentId: string | null): Promise<void> {
  const nextById = new Map(t.byId);
  nextById.set(a.id, { ...a, parentId: nextParentId });

  const subIds = descendants(t, a.id);
  const localSub = subIds
    .map((id) => nextById.get(id))
    .filter((d): d is AlbumRow => !!d && d.kind === "managed" && d.storage === "local");
  if (!localSub.length) return;

  const oldDirs = new Map<string, string>();
  for (const d of localSub) {
    oldDirs.set(d.id, await resolveActualManagedRelDir(t, t.byId.get(d.id) ?? d));
  }

  let blockUpdated = false;
  for (const d of localSub) {
    const dOldRel = oldDirs.get(d.id)!;
    const dNewRel = managedRelDir(nextById, d);
    const dstDirAbs = path.join(config.dataDir, dNewRel);
    if (dOldRel !== dNewRel) {
      const srcDirAbs = path.join(config.dataDir, dOldRel);
      const srcSt = await fs.stat(srcDirAbs).catch(() => null);
      if (srcSt?.isDirectory() || d.id === a.id) {
        await moveDirectory(srcDirAbs, dstDirAbs);
      }
    }
    const dFlat = `albums/${d.code}`;
    if (dFlat !== dNewRel && dFlat !== dOldRel) {
      const flatAbs = path.join(config.dataDir, dFlat);
      const flatSt = await fs.stat(flatAbs).catch(() => null);
      if (flatSt?.isDirectory()) {
        await moveDirectory(flatAbs, dstDirAbs);
      }
    }
    const mRows = await db
      .select({ id: media.id, storageKey: media.storageKey, filename: media.filename })
      .from(media)
      .where(and(eq(media.albumId, d.id), eq(media.storage, "local")));
    for (const r of mRows) {
      const base = path.posix.basename(r.storageKey);
      const nextKey = `${dNewRel}/${base}`;
      if (nextKey === r.storageKey) continue;
      const curAbs = localAbs(r.storageKey);
      const dstAbs = localAbs(nextKey);
      const curExists = await fs.stat(curAbs).then((s) => s.isFile()).catch(() => false);
      if (curExists && curAbs !== dstAbs) {
        await fs.mkdir(path.dirname(dstAbs), { recursive: true });
        await moveNoOverwrite(curAbs, dstAbs).catch(() => undefined);
      }
      await db.update(media).set({ storageKey: nextKey }).where(eq(media.id, r.id));
    }
    const bRows = await db
      .select({ id: blocklist.id, storageKey: blocklist.storageKey })
      .from(blocklist)
      .where(and(eq(blocklist.albumId, d.id), eq(blocklist.storage, "local")));
    for (const b of bRows) {
      const base = path.posix.basename(b.storageKey);
      const nextKey = `${dNewRel}/${base}`;
      if (nextKey === b.storageKey) continue;
      const curAbs = localAbs(b.storageKey);
      const dstAbs = localAbs(nextKey);
      const curExists = await fs.stat(curAbs).then((s) => s.isFile()).catch(() => false);
      if (curExists && curAbs !== dstAbs) {
        await fs.mkdir(path.dirname(dstAbs), { recursive: true });
        await moveNoOverwrite(curAbs, dstAbs).catch(() => undefined);
      }
      await db.update(blocklist).set({ storageKey: nextKey }).where(eq(blocklist.id, b.id));
      blockUpdated = true;
    }
  }
  if (blockUpdated) invalidateBlocklist();
}

/** 新建时若指定了序号(≥1),按「插入到第 n 位」处理;失败不影响创建结果 */
async function applyCreateOrder(code: string, order: unknown): Promise<void> {
  const n = Number(order);
  if (order === undefined || order === null || order === "" || !Number.isInteger(n) || n < 1) return;
  await setAlbumOrder(code, n).catch((e) => console.error("[albums] 新建后设置序号失败", e));
}

export async function createManaged(input: {
  name: unknown; parent?: string | null; visibility?: unknown; description?: unknown; storage?: unknown; sortOrder?: unknown;
}) {
  const t = await loadTree();
  const parent = parentOf(t, input.parent);
  const storage = input.storage === undefined || input.storage === "" ? parent && parent.kind === "managed" ? parent.storage : "local" : input.storage;
  if (!isStorageCode(storage) || storage === "ext") throw E.badRequest("受管相册的 storage 只能是 local 或 webdav");
  if (storage === "webdav") {
    // WebDAV 相册只能经「挂载 WebDAV」创建,或在已有 WebDAV 相册下新建子相册(同步创建远端目录)
    if (!parent || !isDavAlbum(parent)) throw E.badRequest("WebDAV 相册请使用「挂载 WebDAV」创建,或在已挂载的 WebDAV 相册下新建子相册", "webdav_use_mount");
    return createDavChild(t, parent, input);
  }
  const code = `alb_${randomId(8)}`;
  const row: typeof albums.$inferInsert = {
    id: randomId(14), code, name: cleanName(input.name), parentId: parent?.id ?? null, kind: "managed", storage,
    visibility: cleanVisibility(input.visibility), description: typeof input.description === "string" ? input.description.slice(0, ALBUM_NOTE_MAX) : "",
    sortOrder: 0, // 先接在同级末尾;若指定了序号,入库后再按「插入到第 n 位」处理
  };
  const relDir = storage === "local" ? managedRelDir(t.byId, { code, parentId: parent?.id ?? null }) : null;
  const dir = relDir ? path.join(config.dataDir, relDir) : null;
  if (dir) await fs.mkdir(dir, { recursive: true });
  try {
    await db.insert(albums).values(row);
  } catch (e) {
    // 建目录成功但入库失败:回滚目录,避免磁盘上留下数据库不可见的孤儿目录
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw e;
  }
  invalidateAlbums();
  await applyCreateOrder(code, input.sortOrder);
  return code;
}

/** 解析真实路径(消除符号链接),失败时回落到原路径 */
export async function realPath(p: string): Promise<string> {
  return fs.realpath(p).catch(() => path.resolve(p));
}

/** 判断 child 是否位于 parent 之内(含相等) */
function within(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent + path.sep);
}

/** 已登记挂载相册:绝对路径 → 相册行 */
function mountRootMap(t: Tree): Map<string, AlbumRow> {
  const m = new Map<string, AlbumRow>();
  for (const r of t.rows) if (r.kind === "mounted" && r.rootPath) m.set(r.rootPath, r);
  return m;
}

/** 某挂载相册的物理路径之上是否还有另一个已登记的挂载相册(即它是挂载目录下的「子文件夹」相册) */
function ancestorMountOf(roots: Map<string, AlbumRow>, rootPath: string | null): AlbumRow | null {
  if (!rootPath) return null;
  let cur = path.dirname(rootPath);
  for (let i = 0; i < 64; i++) {
    const hit = roots.get(cur);
    if (hit) return hit;
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return null;
}

/**
 * 挂载路径白名单校验:
 *  - 先 realpath,避免用符号链接逃出白名单;
 *  - 白名单为空时不再"完全不限制",而是只允许 DATA_DIR 与约定目录(/photos、/mnt、/media、/srv、/home、/volume1)
 *    以及它们的子目录;确实需要更宽范围请显式配置 ALLOWED_MOUNT_ROOTS。
 */
export async function assertMountAllowed(abs: string): Promise<string> {
  if (!path.isAbsolute(abs)) throw E.badRequest("路径必须是服务器上的绝对路径");
  const real = await realPath(abs);
  const roots = config.mountRoots.length
    ? await Promise.all(config.mountRoots.map((r) => realPath(r)))
    : [config.dataDir, "/photos", "/mnt", "/media", "/srv", "/home", "/volume1"];
  if (!roots.some((r) => within(real, r))) {
    throw E.forbidden(
      config.mountRoots.length
        ? "该路径不在 ALLOWED_MOUNT_ROOTS 允许范围内"
        : "该路径不在默认允许范围(数据目录、/photos、/mnt、/media、/srv、/home、/volume1);如需其它目录请配置 ALLOWED_MOUNT_ROOTS",
    );
  }
  return real;
}

/** 检查是否与已挂载目录存在祖先/后代重叠(两棵树会互相抢文件,) */
async function assertNoOverlap(real: string) {
  const rows = await db.select({ rootPath: albums.rootPath, name: albums.name }).from(albums).where(eq(albums.kind, "mounted"));
  for (const r of rows) {
    if (!r.rootPath) continue;
    const other = await realPath(r.rootPath);
    if (within(real, other) || within(other, real)) {
      throw E.conflict(`该目录与已挂载相册「${r.name}」(${r.rootPath})存在重叠,请勿嵌套挂载`);
    }
  }
}

export async function mountDir(input: {
  path: unknown; name?: unknown; parent?: string | null; recursive?: boolean; visibility?: unknown; scan?: boolean; readonly?: unknown;
}) {
  if (typeof input.path !== "string" || !input.path.trim()) throw E.badRequest("缺少 path");
  if (!path.isAbsolute(input.path.trim())) throw E.badRequest("路径必须是服务器上的绝对路径");
  const abs = await assertMountAllowed(path.resolve(input.path.trim()));
  const st = await fs.stat(abs).catch(() => null);
  if (!st?.isDirectory()) throw E.badRequest("目录不存在或不是文件夹");
  const t = await loadTree();
  if (t.rows.some((r) => r.rootPath === abs)) throw E.conflict("该目录已挂载为相册");
  await assertNoOverlap(abs);
  // 位于「删除黑名单」文件夹之内的目录不能挂载(否则会绕过黑名单把内容重新索引)
  const blockedDirs = await blockedFolderRoots();
  if (blockedDirs.some((d) => within(abs, d))) throw E.conflict("该目录位于删除黑名单中的文件夹内,请先在「设置 → 相册管理 → 删除黑名单」解除后再挂载");
  const parent = parentOf(t, input.parent);
  const code = `dir_${randomId(8)}`;
  await db.insert(albums).values({
    id: randomId(14), code, name: input.name ? cleanName(input.name) : path.basename(abs) || abs, parentId: parent?.id ?? null,
    kind: "mounted", storage: "ext", rootPath: abs, visibility: cleanVisibility(input.visibility),
    // 默认只读:挂载的是用户自己的照片目录,不应被本系统改写
    readonly: input.readonly === undefined ? true : !!input.readonly,
  });
  invalidateAlbums();
  if (input.scan !== false) void scanAlbum(code, input.recursive !== false).catch((e) => console.error("[scan]", e));
  return code;
}

export async function updateAlbum(code: string, patch: Record<string, unknown>, opts: { canMount?: boolean } = {}) {
  const t = await loadTree();
  const a = t.byCode.get(code);
  if (!a) throw E.notFound("相册不存在");
  const set: Partial<typeof albums.$inferInsert> = { updatedAt: new Date() };
  if (patch.name !== undefined) set.name = cleanName(patch.name);
  if (patch.description !== undefined) set.description = String(patch.description).slice(0, ALBUM_NOTE_MAX);
  if (patch.visibility !== undefined) set.visibility = cleanVisibility(patch.visibility);
  if (patch.pinned !== undefined) set.pinned = patch.pinned === true || patch.pinned === "true" || patch.pinned === 1;
  if (patch.readonly !== undefined) set.readonly = !!patch.readonly;
  if (patch.cover !== undefined) {
    if (!patch.cover) set.coverMediaId = null;
    else {
      // 封面必须是本相册(或其子孙相册)里真实存在的文件,否则 coverId 会把任意(含私有)媒体 id 暴露给游客
      const coverId = String(patch.cover);
      const [m] = coverId.includes("\u0000") ? [] : await db.select({ albumId: media.albumId }).from(media).where(eq(media.id, coverId)).limit(1);
      if (!m?.albumId || !descendants(t, a.id).includes(m.albumId)) throw E.badRequest("封面必须是该相册内的文件", "cover_invalid");
      set.coverMediaId = coverId;
    }
  }
  if (patch.parent !== undefined) {
    const p = parentOf(t, patch.parent as string | null);
    if (p && descendants(t, a.id).includes(p.id)) throw E.badRequest("不能把相册移动到自己的子相册下");
    const nextParentId = p?.id ?? null;
    if (nextParentId !== (a.parentId ?? null)) {
      await relocateManagedAlbum(t, a, nextParentId);
    }
    set.parentId = nextParentId;
    // 换了父相册:序号清零,加载时自动接在新同级的末尾(旧同级的空档也会自动收拢)
    if (nextParentId !== (a.parentId ?? null)) set.sortOrder = 0;
  }
  await db.update(albums).set(set).where(eq(albums.id, a.id));
  let cascadeSkipped = 0;
  // 可见性变更时,同步子孙(便于“整树公开/私有”);用 cascade=true 触发
  if (patch.visibility !== undefined && patch.cascade === true) {
    // 没有 album.mount 权限时,级联不触及挂载边界内的相册(含 WebDAV,其 kind 为 managed),
    // 否则能借父相册把宿主机目录 / 云盘内容一并公开。未显式传 canMount 时按无权限处理。
    const all = descendants(t, a.id);
    const ids = all.filter((id) => {
      const d = t.byId.get(id);
      return opts.canMount === true || !d || !isMountBoundary(d);
    });
    cascadeSkipped = all.length - ids.length;
    if (ids.length) await db.update(albums).set({ visibility: set.visibility! }).where(inArray(albums.id, ids));
  }
  invalidateAlbums();
  // 显式给了序号:走统一的「插入到第 n 位」逻辑(超出同级总数自动取最后一位)
  const wantOrder = Number(patch.sortOrder);
  if (patch.sortOrder !== undefined && Number.isInteger(wantOrder) && wantOrder >= 1) await setAlbumOrder(code, wantOrder);
  return { cascadeSkipped };
}

/**
 * 设置文件夹在同级中的序号(1..N,N = 同级文件夹总数):该文件夹被放到第 `order` 位,
 * 其它同级文件夹顺次让位,序号始终保持连续;`order` 超过 N 时自动取 N(最后一位)。
 * 只影响同一父相册下的兄弟文件夹;置顶状态不变。
 */
export async function setAlbumOrder(code: string, order: unknown) {
  const n = Number(order);
  if (!Number.isInteger(n) || n < 1) throw E.badRequest("序号必须是不小于 1 的整数", "order_invalid");
  const t = await loadTree();
  const a = t.byCode.get(code);
  if (!a) throw E.notFound("相册不存在");
  const pid = a.parentId && t.byId.has(a.parentId) ? a.parentId : null;
  const list = (t.children.get(pid) ?? []).filter((x) => x.id !== a.id).sort(orderCmp);
  list.splice(Math.min(n, list.length + 1) - 1, 0, a);
  const changes = list.map((r, i) => ({ r, want: i + 1 })).filter((x) => x.r.sortOrder !== x.want);
  if (changes.length) {
    await db.transaction(async (tx) => {
      for (const { r, want } of changes) {
        await tx.update(albums).set(r.id === a.id ? { sortOrder: want, updatedAt: new Date() } : { sortOrder: want }).where(eq(albums.id, r.id));
      }
    });
  }
  invalidateAlbums();
}

export async function deleteMediaByIds(
  ids: string[],
  purge: boolean,
  opts: { user?: AuthUser | null; block?: boolean } = {},
) {
  if (!ids.length) return { removed: 0, failed: [] as Array<{ id: string; error: string }> };
  // 未勾选「同时删除源文件」时,默认把记录移入黑名单(源文件保留在服务器上)
  const block = opts.block ?? !purge;
  const failed: Array<{ id: string; error: string }> = [];
  // 只读挂载目录里的文件不属于本系统,即使管理员勾了 purge 也不能物理删除。
  // 这里直接整体拒绝,而不是「删记录、留文件」——后者会让用户以为已删除,且下次扫描又把文件重新入库。
  if (purge) {
    const t = await loadTree();
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const rows = await db.select({ id: media.id, storage: media.storage, albumId: media.albumId }).from(media).where(inArray(media.id, chunk));
      for (const r of rows) {
        if (r.storage !== "ext" && r.storage !== "webdav") continue;
        const owner = r.albumId ? t.byId.get(r.albumId) : undefined;
        if (owner?.readonly) throw E.forbidden("源文件位于只读挂载目录,不能物理删除;如需删除请先在相册设置里关闭只读");
      }
    }
  }
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const rows = await db.select().from(media).where(inArray(media.id, chunk));
    if (!rows.length) continue;
    // 1) 先把「黑名单 + 删除记录」放进同一事务:任何一步失败都不会留下半截状态
    await db.transaction(async (tx) => {
      if (block) {
        // 文件优先级低于文件夹:已被整个文件夹屏蔽的路径不再单独写入黑名单
        const folders = rows.some((r) => r.storage === "ext") ? await blockedFolderRoots() : [];
        const blockRows = folders.length ? rows.filter((r) => !(r.storage === "ext" && folders.some((d) => within(r.storageKey, d)))) : rows;
        const values: Array<typeof blocklist.$inferInsert> = blockRows.map((r) => ({
          id: randomId(14), mediaId: r.id, albumId: r.albumId, albumCode: null, kind: r.kind, filename: r.filename,
          mime: r.mime, size: r.size, storage: r.storage, storageKey: r.storageKey, hash: r.hash,
          takenAt: r.takenAt, sortAt: r.sortAt, meta: r.meta, note: r.note, createdBy: opts.user?.id ?? null,
        }));
        const albumIds = [...new Set(blockRows.map((r) => r.albumId).filter((v): v is string => !!v))];
        if (albumIds.length) {
          const codes = await tx.select({ id: albums.id, code: albums.code }).from(albums);
          const byId = new Map(codes.map((a) => [a.id, a.code]));
          for (const v of values) v.albumCode = v.albumId ? byId.get(v.albumId) ?? null : null;
        }
        if (values.length) await tx.insert(blocklist).values(values).onConflictDoNothing();
      }
      await tx.delete(media).where(inArray(media.id, chunk));
    });
    cancelRetry(chunk); // 退避重试中的已删除媒体不再入队
    await deleteKeysForMedia(chunk).catch(() => undefined); // 该文件的单文件密钥随之失效
    await deleteFavoritesForMedia(chunk).catch(() => undefined); // 各用户收藏夹里指向它的标识随之清除
    // 2) 事务提交后再动物理文件:失败只记录并返回,不再"静默继续"
    for (const r of rows) {
      if (purge) {
        try {
          await (await driverFor(r.storage)).remove(r.storageKey);
        } catch (e) {
          failed.push({ id: r.id, error: String((e as Error)?.message ?? e) });
          console.error("[delete] remove original failed", r.id, e);
        }
      }
      await removeDerived(r.id).catch(() => undefined);
      if (r.storage === "webdav") await removeRemoteDerived(r.id, r.storage, r.storageKey).catch(() => undefined);
    }
  }
  if (block) invalidateBlocklist();
  invalidateAlbums();
  return { removed: ids.length - failed.length, failed };
}

/**
 * 把受管相册(local)里的文件真正移动到目标相册目录。
 * 返回新的 storageKey/filename;不需要移动时返回 null;移动失败会抛错。
 *
 * 与 relocateExtFile 同理:必须先搬文件、成功后再由调用方更新数据库,
 * 否则库里指向旧目录,原目录被清理后记录就成了孤儿。
 *
 * 注意:local 存储的 storageKey 是【相对 DATA_DIR 的路径】(如 albums/<code>/x.jpg),
 * 不能直接当文件系统路径用,必须经 localAbs() 解析。
 */
export async function relocateLocalFile(
  row: typeof media.$inferSelect,
  targetAlbumId: string | null,
): Promise<{ storageKey: string; filename: string } | null> {
  return withMoveLock(row.id, () => relocateLocalFileInner(row, targetAlbumId));
}

async function relocateLocalFileInner(
  row: typeof media.$inferSelect,
  targetAlbumId: string | null,
): Promise<{ storageKey: string; filename: string } | null> {
  if (row.storage !== "local") return null;
  const t = await loadTree();
  const target = targetAlbumId ? t.byId.get(targetAlbumId) : undefined;
  // 目标是挂载相册或非本地受管相册(如 webdav):文件仍留在原数据目录内,不跨存储搬动
  if (target && (target.kind === "mounted" || target.storage !== "local")) return null;
  const dstDir = target ? path.join(config.dataDir, managedRelDir(t.byId, target)) : path.join(dirs.albums, "_inbox");
  const src = localAbs(row.storageKey);
  if (path.dirname(src) === dstDir) return null;
  await fs.mkdir(dstDir, { recursive: true });
  const base = path.basename(src);
  const ext = path.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  let dst = path.join(dstDir, base);
  for (let i = 0; i < 50; i++) {
    try {
      await moveNoOverwrite(src, dst);
      return { storageKey: localKey(dst), filename: path.basename(dst) };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      dst = path.join(dstDir, `${stem}-${randomId(4)}${ext}`);
    }
  }
  throw E.conflict("目标目录重名文件过多,无法移动");
}

/** local 存储的相对 key → 绝对路径(与 storage/index.ts 的 localDriver 保持同一规则) */
function localAbs(key: string): string {
  const abs = path.resolve(config.dataDir, key);
  if (abs !== config.dataDir && !abs.startsWith(config.dataDir + path.sep)) throw E.badRequest("非法存储路径");
  return abs;
}

/** 绝对路径 → local 存储的相对 key */
function localKey(abs: string): string {
  return path.relative(config.dataDir, abs).split(path.sep).join("/");
}

/**
 * 把挂载相册(ext)里的文件真正移动到目标相册所在目录。
 * 返回新的 storageKey/filename;不需要移动时返回 null;移动失败会抛错。
 *
 * 顺序很重要:先移动文件,成功后才由调用方更新数据库。旧实现先改库后搬文件,
 * 搬失败时库里指向旧目录,下一次扫描会把记录当成"消失"而删掉。
 */
export async function relocateExtFile(
  row: typeof media.$inferSelect,
  targetAlbumId: string | null,
): Promise<{ storageKey: string; filename: string } | null> {
  return withMoveLock(row.id, () => relocateExtFileInner(row, targetAlbumId));
}

async function relocateExtFileInner(
  row: typeof media.$inferSelect,
  targetAlbumId: string | null,
): Promise<{ storageKey: string; filename: string } | null> {
  if (row.storage !== "ext" || !path.isAbsolute(row.storageKey)) return null;
  const t = await loadTree();
  const target = targetAlbumId ? t.byId.get(targetAlbumId) : undefined;
  // 挂载目录里的文件只能在挂载相册之间搬动;移到受管相册/未归类时若只改库不搬文件,
  // 记录会指向挂载目录却归属受管相册,造成"目录里有文件、相册里看不到"的不一致状态
  if (!target || target.kind !== "mounted" || !target.rootPath) {
    throw E.badRequest("挂载目录中的文件只能移动到其他挂载相册;如需放入受管相册,请使用「导入」复制一份");
  }
  if (target.readonly) throw E.forbidden("目标相册是只读挂载目录,不能写入文件");
  const srcAlbum = row.albumId ? t.byId.get(row.albumId) : undefined;
  if (srcAlbum?.readonly) throw E.forbidden("源相册是只读挂载目录,不能移动其中的文件");

  const dstDir = target.rootPath;
  const src = row.storageKey;
  if (path.dirname(src) === dstDir) return null;

  const base = path.basename(src);
  const ext = path.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  await fs.mkdir(dstDir, { recursive: true });
  let dst = path.join(dstDir, base);
  for (let i = 0; i < 50; i++) {
    // 用 link/copyFile(EXCL) 保证"目标已存在就失败",彻底消除 stat→rename 的 TOCTOU 覆盖窗口
    try {
      await moveNoOverwrite(src, dst);
      return { storageKey: dst, filename: path.basename(dst) };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      dst = path.join(dstDir, `${stem}-${randomId(4)}${ext}`);
    }
  }
  throw E.conflict("目标目录重名文件过多,无法移动");
}

/**
 * 重命名单个文件(详情页「图片名称」旁的铅笔按钮)。
 *  - local(受管/上传/链接上传)与未只读的 ext(挂载)文件:先在磁盘上原目录内改名(不覆盖同名文件),成功后由调用方写库;
 *  - 其它存储(如 webdav):只改显示名,对象 key 不变;
 *  - 只读挂载相册里的文件一律拒绝(源文件不属于本系统)。
 * 扩展名始终保留:新名称不以原扩展名结尾时自动补上,避免 MIME 与后缀脱节。
 * 返回新的 storageKey/filename;名称无变化返回 null;失败抛错。
 */
export async function renameMediaFile(
  row: typeof media.$inferSelect,
  rawName: string,
): Promise<{ storageKey: string; filename: string } | null> {
  const filename = normalizeNewFilename(rawName, row.filename);
  if (filename === row.filename) return null;
  return withMoveLock(row.id, async () => {
    if (row.storage === "ext") {
      if (!path.isAbsolute(row.storageKey)) throw E.badRequest("非法存储路径");
      const t = await loadTree();
      const owner = row.albumId ? t.byId.get(row.albumId) : undefined;
      if (owner?.readonly) throw E.forbidden("该文件位于只读挂载目录,不能重命名;如需修改请先在相册设置里关闭只读");
      return renameOnDisk(row.storageKey, filename, (abs) => abs);
    }
    if (row.storage === "local") {
      return renameOnDisk(localAbs(row.storageKey), filename, localKey);
    }
    if (row.storage === "webdav") {
      throw E.badRequest("WebDAV 相册里的文件不支持重命名(远端不会同步改名,只改库会造成名称与云端不一致);如需改名请在云盘端操作后重新扫描", "webdav_unsupported");
    }
    return { storageKey: row.storageKey, filename };
  });
}

/** WebDAV 文件(原件在用户云盘)不支持「移到其它相册」:只改库会让文件显示在 A 相册、实际躺在 B 的远端目录,且之后的删除会误删远端 */
export function assertWebdavMovable(row: Pick<typeof media.$inferSelect, "storage" | "albumId">, targetAlbumId: string | null): void {
  if (row.storage === "webdav" && targetAlbumId !== row.albumId) {
    throw E.badRequest("WebDAV 相册里的文件不支持移动到其它相册(远端不会同步搬迁);请在云盘端移动后重新扫描", "webdav_unsupported");
  }
}

/** 校验并规范化新文件名(不含路径分隔符、控制字符、前导点;保留原扩展名) */
function normalizeNewFilename(raw: string, current: string): string {
  let name = String(raw).normalize("NFC").trim();
  if (!name || /[\u0000-\u001f\u007f/\\]/.test(name)) throw E.badRequest("文件名不能为空,且不能包含 / \\ 或控制字符");
  if (name === "." || name === ".." || name.startsWith(".")) throw E.badRequest("文件名不能以 . 开头");
  const ext = path.extname(current);
  if (ext && !name.toLowerCase().endsWith(ext.toLowerCase())) name += ext;
  if (ext && name.length <= ext.length) throw E.badRequest("文件名不能为空");
  if (Buffer.byteLength(name) > 255) throw E.badRequest("文件名过长(最多 255 字节)");
  return name;
}

async function renameOnDisk(
  src: string,
  filename: string,
  toKey: (abs: string) => string,
): Promise<{ storageKey: string; filename: string }> {
  const dst = path.join(path.dirname(src), filename);
  try {
    await moveNoOverwrite(src, dst);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EEXIST") throw E.conflict("同一目录下已存在同名文件");
    if (code === "ENOENT") throw E.notFound("源文件不存在,无法重命名");
    throw e;
  }
  return { storageKey: toKey(dst), filename };
}

/** 不覆盖已有文件的移动:优先硬链接(同盘,原子),跨盘时用 COPYFILE_EXCL 复制 */
async function moveNoOverwrite(src: string, dst: string): Promise<void> {
  try {
    await fs.link(src, dst);
    // 链接已建立,源文件的删除失败不应让整个移动失败:
    // 并发搬同一文件时另一个请求可能已经删掉了源(ENOENT),此时目标文件是有效的
    await fs.unlink(src).catch((e) => {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    });
    return;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EEXIST") throw e;
    if (code === "EXDEV" || code === "EPERM" || code === "ENOTSUP" || code === "EACCES" || code === "EMLINK") {
      await fs.copyFile(src, dst, fsConstants.COPYFILE_EXCL);
      await fs.unlink(src).catch((e2) => {
        if ((e2 as NodeJS.ErrnoException).code !== "ENOENT") throw e2;
      });
      return;
    }
    throw e;
  }
}

/**
 * 同一媒体的搬移串行化(键控互斥)。
 * 并发请求同时搬同一个文件时,link→unlink 会互相穿插:一方 link 成功后另一方 unlink 掉源,
 * 结果旧目录残留硬链接(nlink=2)而数据库已指向新路径,形成看不见的孤儿文件。
 */
const moveLocks = new Map<string, Promise<unknown>>();

export async function withMoveLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const prev = moveLocks.get(id) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const next = prev.then(() => gate).catch(() => gate);
  moveLocks.set(id, next);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (moveLocks.get(id) === next) moveLocks.delete(id);
  }
}

/**
 * 删除 WebDAV 相册(v1.6.19):
 *  - 勾选「同时删除云端」(purge):相册必须可写;递归删除远端目录,再清理相册与记录(挂载根不允许物理删除整个服务器目录);
 *  - 不勾选:子文件夹整体写入删除黑名单(`kind='folder'`,storage=webdav,key=`<连接>/<路径>`),云端保留、扫描不再收录,可在设置 → 相册管理 → 删除黑名单 解除;
 *    挂载根只解除登记。
 */
async function deleteDavAlbum(t: Tree, a: AlbumRow, opts: { purge: boolean; user?: AuthUser | null }) {
  const root = parseDavRoot(a.rootPath)!;
  const sub = davParentOf(t, a);
  const parent = a.parentId ?? null;
  const parentRow = parent ? t.byId.get(parent) : undefined;
  if (opts.purge) {
    if (!sub) throw E.forbidden("不能物理删除挂载根目录对应的整个 WebDAV 目录;请不勾选「同时删除云端」仅解除挂载");
    if (a.readonly) throw E.forbidden("该 WebDAV 相册是只读的,不能删除云端文件;请先在相册设置里改为可写");
  }
  const all = descendants(t, a.id);
  // 用户放在其下的非 WebDAV 子相册(如本地受管相册)上移到父级,不随之删除
  const davIds = all.filter((id) => {
    const n = t.byId.get(id);
    return n && isDavAlbum(n);
  });
  const davSet = new Set(davIds);
  for (const id of all) {
    const m = t.byId.get(id);
    if (m && !davSet.has(id) && m.parentId && davSet.has(m.parentId)) {
      await relocateManagedAlbum(t, m, parent);
      await db.update(albums).set({ parentId: parent }).where(eq(albums.id, m.id));
    }
  }
  const rows = await db.select({ id: media.id, size: media.size }).from(media).where(inArray(media.albumId, davIds));
  if (opts.purge) await removeDavDir(root.mountId, root.rel); // 先删云端:失败就整体中止,不留半截状态
  if (rows.length) await deleteMediaByIds(rows.map((r) => r.id), false, { user: opts.user, block: false });
  if (!opts.purge && sub) {
    const folderKey = `${root.mountId}/${root.rel}`;
    const info: FolderInfo = {
      code: a.code, name: a.name, description: a.description, parentId: parent, parentCode: parentRow?.code ?? null,
      visibility: a.visibility === "public" ? "public" : "private", readonly: a.readonly, sortOrder: a.sortOrder,
      files: rows.length, size: rows.reduce((n, r) => n + Number(r.size || 0), 0), albums: davIds.length,
    };
    const nested = await nestedBlockIds(folderKey, "webdav");
    await db.transaction(async (tx) => {
      if (nested.length) await tx.delete(blocklist).where(inArray(blocklist.id, nested));
      await tx.delete(albums).where(inArray(albums.id, davIds));
      await tx
        .insert(blocklist)
        .values({
          id: randomId(14), mediaId: null, albumId: parent, albumCode: parentRow?.code ?? null, kind: FOLDER_KIND,
          filename: a.name, mime: "inode/directory", size: info.size, storage: "webdav", storageKey: folderKey,
          meta: { folder: info }, note: a.description ?? "", createdBy: opts.user?.id ?? null,
        })
        .onConflictDoNothing();
    });
    invalidateBlocklist();
  } else {
    await db.delete(albums).where(inArray(albums.id, davIds));
  }
  invalidateAlbums();
  if (!sub) {
    // 挂载根被移除:没有别的相册引用该连接时清理登记
    const left = (await loadTree()).rows.some((r) => parseDavRoot(r.rootPath)?.mountId === root.mountId);
    await dropMountIfUnused(root.mountId, left).catch(() => undefined);
  }
}

type DeleteAlbumOpts = { media: "move" | "delete"; purge: boolean; user?: AuthUser | null };

export async function deleteAlbum(code: string, opts: DeleteAlbumOpts) {
  const release = await lockScansForDelete(code);
  try {
    invalidateAlbums(); // 扫描刚结束:丢掉缓存,按最新的子相册树删除
    return await deleteAlbumLocked(code, opts);
  } finally {
    release();
  }
}

async function deleteAlbumLocked(code: string, opts: DeleteAlbumOpts) {
  const t = await loadTree();
  const a = t.byCode.get(code);
  if (!a) throw E.notFound("相册不存在");
  if (isDavAlbum(a)) return deleteDavAlbum(t, a, opts);
  if (a.kind === "mounted") {
    // 挂载相册:仅解除登记(连同自动生成的挂载子相册,含已被调整过 parent 层级的物理子目录挂载),绝不删除服务器上的文件(除非 purge);
    // 若用户曾把受管相册移动/创建到该挂载相册子树下,将其上移到父级(或顶层)而不能随挂载一并删除。
    const parent = a.parentId ?? null;
    const seedIds = new Set<string>(descendants(t, a.id));
    if (a.rootPath) {
      for (const r of t.rows) {
        if (r.kind === "mounted" && r.rootPath && within(r.rootPath, a.rootPath)) {
          for (const dId of descendants(t, r.id)) seedIds.add(dId);
        }
      }
    }
    const allSub = [...seedIds];
    const mountedIds = allSub.filter((id) => {
      const node = t.byId.get(id);
      return node?.kind === "mounted" && (!a.rootPath || !node.rootPath || within(node.rootPath, a.rootPath) || descendants(t, a.id).includes(id));
    });
    const mountedSet = new Set(mountedIds);
    for (const id of allSub) {
      const m = t.byId.get(id);
      if (m && m.kind === "managed" && m.parentId && mountedSet.has(m.parentId)) {
        await relocateManagedAlbum(t, m, parent);
        await db.update(albums).set({ parentId: parent }).where(eq(albums.id, m.id));
      }
    }
    const rows = mountedIds.length ? await db.select({ id: media.id, size: media.size }).from(media).where(inArray(media.albumId, mountedIds)) : [];
    // 挂载目录下的子文件夹相册:整个文件夹进入删除黑名单(只记一条,不逐个列出文件),扫描不再重建它;
    // 挂载根相册:只清理登记信息(重新挂载该目录时文件仍会被索引);只有 media=delete + purge=1 才会真删源文件
    // B9:挂载相册只有「media=delete 且 purge=1」才会物理删除源文件;其余一律只是解除登记
    const purgeFiles = opts.media === "delete" && opts.purge;
    const folderBlock = !purgeFiles && a.rootPath && ancestorMountOf(mountRootMap(t), a.rootPath) ? a.rootPath : null;
    if (rows.length) await deleteMediaByIds(rows.map((r) => r.id), purgeFiles, { user: opts.user, block: false });
    if (folderBlock) {
      const parentRow = parent ? t.byId.get(parent) : undefined;
      const info: FolderInfo = {
        code: a.code, name: a.name, description: a.description, parentId: parent, parentCode: parentRow?.code ?? null,
        visibility: a.visibility === "public" ? "public" : "private", readonly: a.readonly, sortOrder: a.sortOrder,
        files: rows.length, size: rows.reduce((n, r) => n + Number(r.size || 0), 0), albums: mountedIds.length,
      };
      const nested = await nestedBlockIds(folderBlock); // 文件夹优先级高于文件:其中已有的文件/子文件夹条目一并消失
      await db.transaction(async (tx) => {
        if (nested.length) await tx.delete(blocklist).where(inArray(blocklist.id, nested));
        if (mountedIds.length) await tx.delete(albums).where(inArray(albums.id, mountedIds));
        await tx
          .insert(blocklist)
          .values({
            id: randomId(14), mediaId: null, albumId: parent, albumCode: parentRow?.code ?? null, kind: FOLDER_KIND,
            filename: a.name, mime: "inode/directory", size: info.size, storage: "ext", storageKey: folderBlock,
            meta: { folder: info }, note: a.description ?? "", createdBy: opts.user?.id ?? null,
          })
          .onConflictDoNothing();
      });
      invalidateBlocklist();
    } else if (mountedIds.length) {
      await db.delete(albums).where(inArray(albums.id, mountedIds));
    }
  } else {
    const parent = a.parentId ?? null;
    const aRelDir = a.storage === "local" ? await resolveActualManagedRelDir(t, a) : null;
    // 先把直接子相册(及其子孙中的 local 受管相册)的物理目录上移到父级(或顶层),避免随父目录被清理或悬空
    for (const child of t.children.get(a.id) ?? []) {
      await relocateManagedAlbum(t, child, parent);
    }
    const parentAlbum = parent ? t.byId.get(parent) : undefined;
    const mediaTargetAlbumId = parentAlbum && parentAlbum.kind === "managed" ? parent : null;
    const dstDir =
      parentAlbum && parentAlbum.kind === "managed" && parentAlbum.storage === "local"
        ? path.join(config.dataDir, managedRelDir(t.byId, parentAlbum))
        : path.join(dirs.albums, "_inbox");
    if (opts.media === "delete") {
      const rows = await db.select({ id: media.id }).from(media).where(eq(media.albumId, a.id));
      // 受管相册的文件属于本系统自己的数据,删除相册时一并物理删除(不进入黑名单)
      await deleteMediaByIds(rows.map((r) => r.id), true, { user: opts.user, block: false });
    } else {
      // 媒体移交父相册:受管相册(local)必须真正搬文件,否则目录与归属脱节且永远无法清理
      const rows = await db.select().from(media).where(eq(media.albumId, a.id));
      for (const r of rows) {
        let storageKey = r.storageKey;
        let filename = r.filename;
        if (r.storage === "local") {
          await fs.mkdir(dstDir, { recursive: true });
          // storageKey 是相对 DATA_DIR 的路径,必须先解析成绝对路径
          const srcAbs = localAbs(r.storageKey);
          const base = path.basename(srcAbs);
          const ext = path.extname(base);
          const stem = base.slice(0, base.length - ext.length);
          let dst = path.join(dstDir, base);
          let done = false;
          // 目标已有同名文件时换名重试,避免 moveNoOverwrite 抛 EEXIST 导致整个移交中断
          for (let i = 0; i < 50 && !done; i++) {
            try {
              await moveNoOverwrite(srcAbs, dst);
              storageKey = localKey(dst);
              filename = path.basename(dst);
              done = true;
            } catch (e) {
              if ((e as NodeJS.ErrnoException).code !== "EEXIST") {
                console.error("[album] 移交文件失败,记录保持原归属", r.id, e);
                break;
              }
              dst = path.join(dstDir, `${stem}-${randomId(4)}${ext}`);
            }
          }
          if (!done) continue;
        }
        await db.update(media).set({ albumId: mediaTargetAlbumId, storageKey, filename }).where(eq(media.id, r.id));
      }
    }
    // 清理该相册下残留的 local 删除黑名单源文件:移入目标目录(或 _inbox)并同步更新 storageKey,
    // 避免源文件残留在被删相册目录中阻塞 rmdir,同时保证「删除黑名单 → 恢复」依然可用
    const bRows = await db
      .select({ id: blocklist.id, storageKey: blocklist.storageKey, filename: blocklist.filename })
      .from(blocklist)
      .where(and(eq(blocklist.albumId, a.id), eq(blocklist.storage, "local")));
    if (bRows.length) {
      const blockDstDir = opts.media === "move" ? dstDir : path.join(dirs.albums, "_inbox");
      const blockTargetAlbumId = opts.media === "move" ? mediaTargetAlbumId : null;
      await fs.mkdir(blockDstDir, { recursive: true });
      for (const b of bRows) {
        let storageKey = b.storageKey;
        let filename = b.filename;
        const srcAbs = localAbs(b.storageKey);
        const srcExists = await fs.stat(srcAbs).then((s) => s.isFile()).catch(() => false);
        if (srcExists) {
          const base = path.basename(srcAbs);
          const ext = path.extname(base);
          const stem = base.slice(0, base.length - ext.length);
          let dst = path.join(blockDstDir, base);
          for (let i = 0; i < 50; i++) {
            try {
              await moveNoOverwrite(srcAbs, dst);
              storageKey = localKey(dst);
              filename = path.basename(dst);
              break;
            } catch (e) {
              if ((e as NodeJS.ErrnoException).code !== "EEXIST") break;
              dst = path.join(blockDstDir, `${stem}-${randomId(4)}${ext}`);
            }
          }
        }
        await db.update(blocklist).set({ albumId: blockTargetAlbumId, storageKey, filename }).where(eq(blocklist.id, b.id));
      }
      invalidateBlocklist();
    }
    await db.update(albums).set({ parentId: parent }).where(eq(albums.parentId, a.id));
    await db.delete(albums).where(eq(albums.id, a.id));
    if (aRelDir) await fs.rmdir(path.join(config.dataDir, aRelDir)).catch(() => undefined);
  }
  invalidateAlbums();
}

export async function albumStatus(code: string, user: AuthUser | null) {
  const { t, album } = await resolveAlbum(code, user);
  const { allowed } = await visibleIds(user);
  const [dto] = await albumDtos([album], t, user, allowed);
  return { ...dto, scan: scanStates.get(album.id) ?? null, descendants: descendants(t, album.id).filter((id) => id !== album.id && (!allowed || allowed.has(id))).length };
}

/* ---------- 挂载目录扫描 ---------- */

interface ScanState {
  running: boolean;
  startedAt: string;
  finishedAt: string | null;
  added: number;
  removed: number;
  updated: number;
  renamed: number;
  missing: number;
  albumsCreated: number;
  /** 目录消失后一并移除的相册数(含其子相册) */
  albumsRemoved: number;
  /** 目录改名后沿用原相册(保留记录与缩略图)的数量 */
  albumsMoved: number;
  /** 因超过 SCAN_MAX_DEPTH 而未下探的子目录数(非 0 时提示用户) */
  truncated: number;
  error: string | null;
}

const g = globalThis as typeof globalThis & { __pgsScan?: Map<string, ScanState>; __pgsScanLocks?: Set<string> };
export const scanStates: Map<string, ScanState> = (g.__pgsScan ??= new Map());
/** 扫描互斥锁(按相册代码)。必须在任何 await 之前同步占位,否则并发请求会同时通过检查。 */
const scanLocks: Set<string> = (g.__pgsScanLocks ??= new Set());

const SKIP_DIR = /^(\.|@eaDir|#recycle|\$RECYCLE\.BIN|System Volume Information|node_modules$|lost\+found)/i;

/** 软删除宽限期:文件连续缺失超过该时长才真正清理记录 */
const MISSING_GRACE_MS = 7 * 86_400_000;

interface ScannedFile {
  abs: string;
  name: string;
  size: number;
  mtimeMs: number;
  kind: string;
  mime: string;
}

/**
 * 目录的"内容指纹":直接子文件的 (size:mtime) 多重集(排序后的数组)。
 * 用于识别"目录被改名"——改名不会改变文件大小与 mtime,因此指纹完全一致。
 * 注意必须用数组而不是 Set:同一目录里常有多个同尺寸同 mtime 的文件,
 * 用 Set 去重会让指纹数量对不上而漏判。
 * 只读一层(不递归),避免为每个候选目录做一次全量遍历。
 */
async function dirSignature(dir: string): Promise<string[] | null> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => null);
  if (!entries) return null;
  const files = entries.filter((e) => e.isFile() && !e.name.startsWith(".") && detectKind(e.name)).map((e) => path.join(dir, e.name));
  if (!files.length) return null;
  const stats = await statAll(files);
  if (stats.length !== files.length) return null;
  return stats.map((x) => `${x.size}:${x.mtimeMs}`).sort();
}

/**
 * 把挂载相册的根路径迁移到新目录(目录改名场景),并同步更新其所有子孙相册的 rootPath 前缀。
 * 保留相册代码、记录与已生成的缩略图,用户不会看到"相册消失又新建"。
 */
async function moveAlbumRoot(album: AlbumRow, newRoot: string) {
  const oldRoot = album.rootPath!;
  const t = await loadTree();
  const sub = descendants(t, album.id);
  const rows = sub.map((id) => t.byId.get(id)).filter((r): r is AlbumRow & { rootPath: string } => !!r && !!r.rootPath);
  for (const r of rows) {
    const next = r.id === album.id ? newRoot : newRoot + r.rootPath.slice(oldRoot.length);
    // 目标路径可能已被别的相册占用(极端情况),跳过该条以免撞唯一索引
    const [dup] = await db.select({ id: albums.id }).from(albums).where(eq(albums.rootPath, next)).limit(1);
    if (dup && dup.id !== r.id) continue;
    await db.update(albums).set({ rootPath: next, name: r.id === album.id ? path.basename(newRoot) : r.name }).where(eq(albums.id, r.id));
    // ext 存储的 storage_key 就是绝对路径,必须一起改,否则缩略图仍在、但原图指向旧路径。
    // 用「新前缀 + 去掉旧前缀的剩余部分」而不是全局 replace,避免路径中段恰好含相同片段时被误替换。
    await db
      .update(media)
      .set({ storageKey: sql`${next} || substr(${media.storageKey}, ${r.rootPath.length + 1})`, missingAt: null })
      .where(and(eq(media.albumId, r.id), eq(media.storage, "ext")));
  }
  invalidateAlbums();
}

/** 受限并发地 stat 一批文件(网络文件系统上串行 stat 是扫描最慢的部分) */
async function statAll(paths: string[], concurrency = 8): Promise<Array<{ abs: string; size: number; mtimeMs: number }>> {
  const out: Array<{ abs: string; size: number; mtimeMs: number }> = [];
  let i = 0;
  const worker = async () => {
    while (i < paths.length) {
      const p = paths[i++];
      const st = await fs.stat(p).catch(() => null);
      if (st?.isFile()) out.push({ abs: p, size: st.size, mtimeMs: Math.round(st.mtimeMs) });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, paths.length) }, worker));
  return out;
}

async function scanOne(a: AlbumRow, recursive: boolean, s: ScanState, depth: number, blocked: Set<string>): Promise<void> {
  if (!a.rootPath) return;
  const entries = await fs.readdir(a.rootPath, { withFileTypes: true });
  const candidates: Array<{ abs: string; name: string; kind: string; mime: string }> = [];
  const subdirs: string[] = [];
  for (const e of entries) {
    const abs = path.join(a.rootPath, e.name);
    if (e.isDirectory()) {
      if (!recursive || SKIP_DIR.test(e.name)) continue;
      // 已加入删除黑名单的整个文件夹:不进入、不建相册
      if (blocked.has(abs)) continue;
      if (depth >= config.scanMaxDepth) {
        // 超过深度上限:不再下探,但要计数并提示,避免"文件在却搜不到"的静默丢失
        s.truncated++;
        continue;
      }
      subdirs.push(abs);
    } else if (e.isFile() && !e.name.startsWith(".")) {
      const k = detectKind(e.name);
      if (!k) continue;
      // 已加入删除黑名单的文件:扫描时跳过,不会被重新入库
      if (blocked.has(abs)) continue;
      candidates.push({ abs, name: e.name, kind: k.kind, mime: k.mime });
    }
  }

  const stats = await statAll(candidates.map((c) => c.abs));
  const statByPath = new Map(stats.map((x) => [x.abs, x]));
  const files: ScannedFile[] = [];
  for (const c of candidates) {
    const st = statByPath.get(c.abs);
    if (st) files.push({ ...c, size: st.size, mtimeMs: st.mtimeMs });
  }

  const existing = await db
    .select({ id: media.id, key: media.storageKey, size: media.size, mtimeMs: media.mtimeMs, missingAt: media.missingAt })
    .from(media)
    .where(and(eq(media.albumId, a.id), eq(media.storage, "ext")));
  const known = new Map(existing.map((r) => [r.key, r]));
  const seen = new Set<string>();
  const fresh: Array<typeof media.$inferInsert> = [];
  const changed: string[] = [];
  const revived: string[] = [];
  for (const f of files) {
    seen.add(f.abs);
    const old = known.get(f.abs);
    if (!old) {
      fresh.push({
        id: randomId(12), albumId: a.id, kind: f.kind, filename: f.name, mime: f.mime, size: f.size, mtimeMs: f.mtimeMs,
        sortAt: new Date(f.mtimeMs), storage: "ext", storageKey: f.abs, searchText: f.name.toLowerCase(), status: "pending",
      });
    } else if (old.missingAt) {
      revived.push(old.id);
    } else if (old.size !== f.size || (old.mtimeMs !== null && old.mtimeMs !== f.mtimeMs)) {
      // 变更检测用 (size, mtime):同尺寸覆盖也能被发现
      changed.push(old.id);
      await db.update(media).set({ size: f.size, mtimeMs: f.mtimeMs, status: "pending" }).where(eq(media.id, old.id));
    }
  }
  if (revived.length) {
    // 文件重新出现:清掉缺失标记,记录与备注都保留
    await db.update(media).set({ missingAt: null }).where(inArray(media.id, revived));
  }

  // 重命名识别:消失的与新增的按 (size, mtime) 一对一配对,命中就改 storage_key 而不是删+建
  const goneRows = existing.filter((r) => !seen.has(r.key));
  const paired = new Set<string>();
  const renamePairs: Array<{ id: string; from: string; to: string; name: string }> = [];
  if (goneRows.length && fresh.length) {
    const bySig = new Map<string, typeof fresh>();
    for (const f of fresh) {
      const sig = `${f.size}:${f.mtimeMs}`;
      (bySig.get(sig) ?? bySig.set(sig, []).get(sig)!).push(f);
    }
    for (const r of goneRows) {
      if (r.mtimeMs === null) continue;
      const bucket = bySig.get(`${r.size}:${r.mtimeMs}`);
      const hit = bucket?.find((f) => !paired.has(f.storageKey as string));
      if (!hit) continue;
      paired.add(hit.storageKey as string);
      renamePairs.push({ id: r.id, from: r.key, to: hit.storageKey as string, name: path.basename(hit.storageKey as string) });
    }
  }

  // 消失的文件:先做熔断判断(在写入任何改动之前),再软删除,超过宽限期才真正清理。
  // 熔断只统计「本次新消失」的文件:已标记 missing_at 的记录属于既有状态,
  // 若把它们算进比例,一次合法的大批量删除会让后续每次扫描都超阈值而永久失败。
  const gone = goneRows.filter((r) => !renamePairs.some((p) => p.id === r.id));
  const newlyGone = gone.filter((r) => !r.missingAt);
  if (newlyGone.length) {
    const total = existing.length;
    const ratio = total ? newlyGone.length / total : 0;
    if (total >= config.scanPruneMinCount && ratio > config.scanPruneMaxRatio) {
      // 目录暂时为空 / 盘没挂上:中止清理,保留全部记录,让管理员确认
      throw new Error(
        `检测到 ${newlyGone.length}/${total} 个文件消失(${Math.round(ratio * 100)}%),已中止清理并保留现有记录。` +
          `若确属预期(如批量删除),请调大 SCAN_PRUNE_MAX_RATIO 或手动删除后再扫描。`,
      );
    }
  }

  for (const p of renamePairs) {
    await db.update(media).set({ storageKey: p.to, filename: p.name }).where(eq(media.id, p.id));
    s.renamed++;
  }

  const toInsert = fresh.filter((f) => !paired.has(f.storageKey as string));
  for (let i = 0; i < toInsert.length; i += 500) {
    const ins = await db.insert(media).values(toInsert.slice(i, i + 500)).onConflictDoNothing().returning({ id: media.id });
    s.added += ins.length;
    ins.forEach((r) => enqueue(r.id));
  }
  changed.forEach((id) => enqueue(id));
  s.updated += changed.length;

  // 软删除:首次缺失只打标记,超过宽限期才真正清理
  if (gone.length) {
    const now = Date.now();
    const expired: string[] = [];
    const newlyMissing: string[] = [];
    for (const r of gone) {
      if (r.missingAt && now - r.missingAt.getTime() > MISSING_GRACE_MS) expired.push(r.id);
      else if (!r.missingAt) newlyMissing.push(r.id);
    }
    if (newlyMissing.length) {
      await db.update(media).set({ missingAt: new Date() }).where(inArray(media.id, newlyMissing));
      s.missing += newlyMissing.length;
    }
    if (expired.length) {
      // 超过宽限期仍缺失:仅清理记录,不进入删除黑名单
      await deleteMediaByIds(expired, false, { block: false });
      s.removed += expired.length;
    }
  }

  // 子目录:递归扫描存在的;消失的清理相册(避免幽灵相册);改名的沿用原相册(保留记录与缩略图)
  if (recursive) {
    const t = await loadTree();
    const kids = t.children.get(a.id) ?? [];
    // 兼顾已通过移动功能调整了 parent 层级但物理路径仍为本目录直接子目录的挂载相册
    const dirKids = t.rows.filter((c) => c.kind === "mounted" && c.rootPath && path.dirname(c.rootPath) === a.rootPath);
    const candidateKids = [...new Map([...kids, ...dirKids].map((c) => [c.id, c])).values()];
    const seenDirs = new Set(subdirs);
    /** 目录已确实消失(ENOENT)的子相册 */
    const goneKids: AlbumRow[] = [];
    for (const child of candidateKids) {
      if (child.kind !== "mounted" || !child.rootPath) continue;
      if (seenDirs.has(child.rootPath)) continue;
      const st = await fs.stat(child.rootPath).catch((e: NodeJS.ErrnoException) => e);
      if (st instanceof Error) {
        // 只有"确实不存在"才算消失;权限/IO 错误(网络盘抖动)一律保留,避免误删相册
        if (st.code === "ENOENT" || st.code === "ENOTDIR") goneKids.push(child);
        continue;
      }
      if (st.isDirectory()) continue; // 存在但本轮被跳过(SKIP_DIR / 深度上限),保留
      goneKids.push(child);
    }

    /** 本轮新出现、尚无对应相册的子目录(排除已移动层级但仍登记在册的挂载子相册) */
    const newDirs = subdirs.filter((d) => !t.rows.some((c) => c.rootPath === d));

    // 1) 目录改名识别:文件签名集合(数量 + size:mtime 多重集)完全一致 → 视为同一目录改名
    const claimed = new Set<string>();
    for (const dir of newDirs) {
      if (!goneKids.length) break;
      const sig = await dirSignature(dir);
      if (!sig) continue;
      for (const g of goneKids) {
        if (claimed.has(g.id) || !g.rootPath) continue;
        // 连同"已标记缺失"的记录一起比对:文件可能因网络盘短暂不可用被标记过,
        // 若把它们排除在外,改名就会识别失败并退化成"删旧建新"。
        const rows = await db
          .select({ size: media.size, mtimeMs: media.mtimeMs })
          .from(media)
          .where(and(eq(media.albumId, g.id), eq(media.storage, "ext")));
        if (!rows.length || rows.length !== sig.length) continue;
        const have = rows.map((r) => `${r.size}:${r.mtimeMs ?? 0}`).sort().join(",");
        if (have !== sig.join(",")) continue;
        await moveAlbumRoot(g, dir);
        claimed.add(g.id);
        s.albumsMoved++;
        break;
      }
    }

    // 2) 其余消失目录:按【整棵子树】处理,与文件级一致 —— 先软删除(打 missing_at)、
    //    受熔断保护,子树内所有记录都已缺失超过宽限期(或子树本来就没有任何记录)才移除相册子树。
    //    只看目录本层会误判:按年/月分层的中间目录自身没有图片,会被当成"空相册"在第一次扫描就整棵清空。
    const pending = goneKids.filter((g) => !claimed.has(g.id));
    if (pending.length) {
      const plans: Array<{ g: AlbumRow; allSub: string[]; sub: string[]; rows: Array<{ id: string; missingAt: Date | null }> }> = [];
      for (const g of pending) {
        const allSub = descendants(t, g.id);
        const sub = allSub.filter((id) => t.byId.get(id)?.kind === "mounted");
        const rows = sub.length ? await db.select({ id: media.id, missingAt: media.missingAt }).from(media).where(inArray(media.albumId, sub)) : [];
        plans.push({ g, allSub, sub, rows });
      }
      // 熔断(写入任何改动之前):本次新消失的记录占本相册子树全部记录的比例过高 → 多半是盘没挂上,中止并保留
      const newly = plans.reduce((n, p) => n + p.rows.filter((r) => !r.missingAt).length, 0);
      if (newly) {
        const [tot] = await db
          .select({ n: sql<number>`CAST(count(*) AS INTEGER)` })
          .from(media)
          .where(inArray(media.albumId, descendants(t, a.id)));
        const total = Number(tot?.n ?? 0);
        const ratio = total ? newly / total : 0;
        if (total >= config.scanPruneMinCount && ratio > config.scanPruneMaxRatio) {
          throw new Error(
            `检测到子目录消失导致 ${newly}/${total} 个文件缺失(${Math.round(ratio * 100)}%),已中止清理并保留现有记录。` +
              `若确属预期(如批量删除),请调大 SCAN_PRUNE_MAX_RATIO 或手动删除后再扫描。`,
          );
        }
      }
      const now = Date.now();
      for (const { allSub, sub, rows } of plans) {
        const fresh = rows.filter((r) => !r.missingAt);
        if (fresh.length) {
          await db.update(media).set({ missingAt: new Date() }).where(inArray(media.id, fresh.map((r) => r.id)));
          s.missing += fresh.length;
        }
        // 子树里每条记录都已缺失超过宽限期(空子树自然满足)→ 目录确实没了,移除挂载相册子树(记录一并清理,不进黑名单)
        const expired = rows.every((r) => r.missingAt && now - r.missingAt.getTime() > MISSING_GRACE_MS);
        if (expired && sub.length) {
          const subSet = new Set(sub);
          for (const id of allSub) {
            const m = t.byId.get(id);
            if (m && m.kind === "managed" && m.parentId && subSet.has(m.parentId)) {
              await relocateManagedAlbum(t, m, a.id);
              await db.update(albums).set({ parentId: a.id }).where(eq(albums.id, m.id));
            }
          }
          if (rows.length) await deleteMediaByIds(rows.map((r) => r.id), false, { block: false });
          await db.delete(albums).where(inArray(albums.id, sub));
          s.albumsRemoved += sub.length;
          invalidateAlbums();
        }
      }
    }

    // 3) 递归扫描(改名后的相册用新路径)
    for (const dir of subdirs) {
      let child = kids.find((c) => c.rootPath === dir);
      if (!child) {
        const [dup] = await db.select().from(albums).where(eq(albums.rootPath, dir)).limit(1);
        if (dup) child = dup;
        else {
          const [created] = await db
            .insert(albums)
            .values({
              id: randomId(14), code: `dir_${randomId(8)}`, name: path.basename(dir), parentId: a.id, kind: "mounted", storage: "ext",
              rootPath: dir, visibility: a.visibility, readonly: a.readonly,
            })
            .returning();
          child = created;
          s.albumsCreated++;
          invalidateAlbums();
        }
      }
      await scanOne(child, recursive, s, depth + 1, blocked);
    }
  }
  await db.update(albums).set({ lastScanAt: new Date() }).where(eq(albums.id, a.id));
}

/* ---------- WebDAV 挂载 ---------- */

/** 同一 WebDAV 连接下的上级 WebDAV 相册(没有 = 它是挂载根) */
export function davParentOf(t: Tree, a: AlbumRow): AlbumRow | null {
  const me = parseDavRoot(a.rootPath);
  const p = a.parentId ? t.byId.get(a.parentId) : undefined;
  const po = p ? parseDavRoot(p.rootPath) : null;
  return p && me && po && po.mountId === me.mountId && isDavAlbum(p) ? p : null;
}

/**
 * 是否处于「挂载服务器目录」安全边界内(改只读 / 可见性 / 层级 / 级联需要 album.mount)。
 * 不能只看 kind:WebDAV 相册落库为 kind=managed / storage=webdav。
 */
export function isMountBoundary(a: Pick<AlbumRow, "kind" | "storage">): boolean {
  return a.kind === "mounted" || a.storage === "ext" || a.storage === "webdav";
}

/** 该相册是否是 WebDAV 相册(storage=webdav 且 rootPath 为 dav://…) */
export function isDavAlbum(a: Pick<AlbumRow, "storage" | "rootPath">): boolean {
  return a.storage === "webdav" && !!parseDavRoot(a.rootPath);
}

function davFolderName(name: string): string {
  const n = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim().replace(/^\.+/, "");
  if (!n) throw E.badRequest("相册名称不能作为 WebDAV 目录名");
  return n.slice(0, 120);
}

/** 挂载一个 WebDAV 目录为相册:先验证连接与目录,再登记连接并创建(受管 · WebDAV)相册,可选立即扫描 */
export async function mountWebdav(input: {
  url: unknown; username?: unknown; password?: unknown; path?: unknown; name?: unknown; parent?: string | null;
  visibility?: unknown; readonly?: unknown; scan?: boolean; derived?: unknown; derivedDir?: unknown;
}) {
  const creds = {
    url: normalizeDavUrl(input.url),
    username: typeof input.username === "string" ? input.username : "",
    password: typeof input.password === "string" ? input.password : "",
  };
  const rel = cleanRel(typeof input.path === "string" ? input.path : "");
  // 连接 / 认证 / 目录存在性校验(失败直接抛出具体原因);同时纠正 http↔https 与重定向,登记最终可用的地址
  const probed = await browseDav(creds, rel);
  creds.url = probed.url;
  const t = await loadTree();
  const mountId = await registerMount(creds, { derived: input.derived === "webdav" ? "webdav" : "local", derivedDir: typeof input.derivedDir === "string" ? input.derivedDir : undefined } as Partial<DavDerivedOpts>);
  const rootPath = davRootPath(mountId, rel);
  for (const r of t.rows) {
    const o = parseDavRoot(r.rootPath);
    if (!o || o.mountId !== mountId) continue;
    const a = o.rel, b = rel;
    if (a === b || a.startsWith(b ? b + "/" : "") || b.startsWith(a ? a + "/" : "")) {
      throw E.conflict(`该目录与已挂载的 WebDAV 相册「${r.name}」重叠或相同,请勿重复/嵌套挂载`);
    }
  }
  const parent = parentOf(t, input.parent);
  const code = `alb_${randomId(8)}`;
  await db.insert(albums).values({
    id: randomId(14), code, name: input.name ? cleanName(input.name) : rel.split("/").pop() || new URL(creds.url).host,
    parentId: parent?.id ?? null, kind: "managed", storage: "webdav", rootPath,
    visibility: cleanVisibility(input.visibility),
    // 默认只读:不写入、不物理删除远端文件(可在相册设置里关闭)
    readonly: input.readonly === undefined ? true : !!input.readonly,
  });
  invalidateAlbums();
  if (input.scan !== false) void scanAlbum(code, true).catch((e) => console.error("[scan]", e));
  return code;
}

/** 在 WebDAV 相册下新建子相册:同步在远端创建同名目录 */
async function createDavChild(t: Tree, parent: AlbumRow, input: { name: unknown; visibility?: unknown; description?: unknown; sortOrder?: unknown }) {
  const root = parseDavRoot(parent.rootPath);
  if (!root) throw E.badRequest("父相册不是 WebDAV 相册");
  if (parent.readonly) throw E.forbidden("该 WebDAV 相册是只读的,不能新建子相册(可在相册设置里关闭只读)");
  const name = cleanName(input.name);
  const rel = cleanRel(`${root.rel}/${davFolderName(name)}`);
  const rootPath = davRootPath(root.mountId, rel);
  if (t.rows.some((r) => r.rootPath === rootPath)) throw E.conflict("该 WebDAV 目录已对应一个相册");
  const m = await getMount(root.mountId);
  if (!m) throw E.badRequest("WebDAV 连接已不存在,请重新挂载", "webdav_mount_missing");
  await ensureDir(m, rel);
  const code = `alb_${randomId(8)}`;
  await db.insert(albums).values({
    id: randomId(14), code, name, parentId: parent.id, kind: "managed", storage: "webdav", rootPath,
    visibility: cleanVisibility(input.visibility),
    description: typeof input.description === "string" ? input.description.slice(0, ALBUM_NOTE_MAX) : "",
    sortOrder: 0, // 先接在同级末尾;若指定了序号,入库后再按「插入到第 n 位」处理
    readonly: parent.readonly,
  });
  invalidateAlbums();
  await applyCreateOrder(code, input.sortOrder);
  return code;
}

/** 扫描一个 WebDAV 相册(对应远端一个目录):按 (size, mtime) 同步媒体记录,子目录映射为子相册 */
async function scanDavOne(a: AlbumRow, recursive: boolean, s: ScanState, depth: number, blocked: Set<string>): Promise<void> {
  const root = parseDavRoot(a.rootPath);
  if (!root) return;
  const mount = await getMount(root.mountId);
  if (!mount) throw new Error("WebDAV 连接已不存在,请重新挂载(为避免误删,已保留现有记录)");
  // 列目录失败(网络 / 认证 / 目录不存在)会直接抛出,此时不动任何记录
  const items = await listDir(mount, root.rel);
  const keyOf = (p: string) => `${root.mountId}/${p}`;
  const files = items.filter((x) => !x.isDir && !x.name.startsWith(".") && detectKind(x.name) && !blocked.has(keyOf(x.path)));
  const derivedDir = (await getMountOpts(root.mountId)).derivedDir;
  const subdirs = items.filter((x) => x.isDir && !x.name.startsWith(".") && !SKIP_DIR.test(x.name) && !blocked.has(keyOf(x.path)) && x.path !== derivedDir);

  const existing = await db
    .select({ id: media.id, key: media.storageKey, size: media.size, mtimeMs: media.mtimeMs, missingAt: media.missingAt })
    .from(media)
    .where(and(eq(media.albumId, a.id), eq(media.storage, "webdav")));
  const known = new Map(existing.map((r) => [r.key, r]));
  const seen = new Set<string>();
  const fresh: Array<typeof media.$inferInsert> = [];
  const changed: string[] = [];
  const revived: string[] = [];
  for (const f of files) {
    const key = keyOf(f.path);
    seen.add(key);
    const old = known.get(key);
    const k = detectKind(f.name)!;
    if (!old) {
      fresh.push({
        id: randomId(12), albumId: a.id, kind: k.kind, filename: f.name, mime: k.mime, size: f.size, mtimeMs: Math.round(f.mtimeMs) || null,
        sortAt: new Date(f.mtimeMs || Date.now()), storage: "webdav", storageKey: key, searchText: f.name.toLowerCase(), status: "pending",
      });
    } else if (old.missingAt) {
      revived.push(old.id);
    } else if (old.size !== f.size || (old.mtimeMs !== null && f.mtimeMs && old.mtimeMs !== Math.round(f.mtimeMs))) {
      changed.push(old.id);
      await db.update(media).set({ size: f.size, mtimeMs: Math.round(f.mtimeMs) || null, status: "pending" }).where(eq(media.id, old.id));
    }
  }
  if (revived.length) await db.update(media).set({ missingAt: null }).where(inArray(media.id, revived));

  const gone = existing.filter((r) => !seen.has(r.key));
  const newlyGone = gone.filter((r) => !r.missingAt);
  if (newlyGone.length) {
    const total = existing.length;
    const ratio = total ? newlyGone.length / total : 0;
    if (total >= config.scanPruneMinCount && ratio > config.scanPruneMaxRatio) {
      throw new Error(
        `检测到 ${newlyGone.length}/${total} 个文件消失(${Math.round(ratio * 100)}%),已中止清理并保留现有记录。` +
          `若确属预期(如批量删除),请调大 SCAN_PRUNE_MAX_RATIO 或手动删除后再扫描。`,
      );
    }
  }
  for (let i = 0; i < fresh.length; i += 500) {
    const ins = await db.insert(media).values(fresh.slice(i, i + 500)).onConflictDoNothing().returning({ id: media.id });
    s.added += ins.length;
    ins.forEach((r) => enqueue(r.id));
  }
  changed.forEach((id) => enqueue(id));
  s.updated += changed.length;
  if (gone.length) {
    const now = Date.now();
    const expired: string[] = [];
    const newlyMissing: string[] = [];
    for (const r of gone) {
      if (r.missingAt && now - r.missingAt.getTime() > MISSING_GRACE_MS) expired.push(r.id);
      else if (!r.missingAt) newlyMissing.push(r.id);
    }
    if (newlyMissing.length) {
      await db.update(media).set({ missingAt: new Date() }).where(inArray(media.id, newlyMissing));
      s.missing += newlyMissing.length;
    }
    if (expired.length) {
      await deleteMediaByIds(expired, false, { block: false });
      s.removed += expired.length;
    }
  }

  if (recursive) {
    const t = await loadTree();
    const seenRoots = new Set<string>();
    for (const d of subdirs) {
      if (depth >= config.scanMaxDepth) {
        s.truncated++;
        continue;
      }
      const rp = davRootPath(root.mountId, d.path);
      seenRoots.add(rp);
      let child = t.rows.find((c) => c.rootPath === rp);
      if (!child) {
        const [created] = await db
          .insert(albums)
          .values({
            id: randomId(14), code: `alb_${randomId(8)}`, name: d.name, parentId: a.id, kind: "managed", storage: "webdav", rootPath: rp,
            visibility: a.visibility, readonly: a.readonly,
          })
          .returning();
        child = created;
        s.albumsCreated++;
        invalidateAlbums();
      }
      await scanDavOne(child, recursive, s, depth + 1, blocked);
    }
    // 远端目录已消失(上级列目录成功却没有它)的子相册:清理相册与记录(不进黑名单,不动远端)
    if (depth < config.scanMaxDepth) {
      const selfPrefix = root.rel ? root.rel + "/" : "";
      const vanished = t.rows.filter((c) => {
        const o = parseDavRoot(c.rootPath);
        return c.id !== a.id && o && o.mountId === root.mountId && o.rel.startsWith(selfPrefix) && !o.rel.slice(selfPrefix.length).includes("/") && o.rel !== root.rel && !seenRoots.has(c.rootPath!);
      });
      for (const v of vanished) {
        const ids = descendants(t, v.id);
        const rows = await db.select({ id: media.id }).from(media).where(inArray(media.albumId, ids));
        if (rows.length) await deleteMediaByIds(rows.map((r) => r.id), false, { block: false });
        await db.delete(albums).where(inArray(albums.id, ids));
        s.albumsRemoved++;
        invalidateAlbums();
      }
    }
  }
  await db.update(albums).set({ lastScanAt: new Date() }).where(eq(albums.id, a.id));
}

/** 与 a 的扫描互斥的其它相册:子孙、祖先,以及物理路径与之互相包含的挂载相册 */
function scanRelated(t: Tree, a: AlbumRow): Set<string> {
  const dav = isDavAlbum(a);
  const related = new Set<string>(descendants(t, a.id).filter((id) => id !== a.id).map((id) => t.byId.get(id)?.code ?? ""));
  for (let p = a.parentId ? t.byId.get(a.parentId) : undefined; p; p = p.parentId ? t.byId.get(p.parentId) : undefined) related.add(p.code);
  for (const r of t.rows) {
    if (!dav && a.rootPath && r.id !== a.id && r.kind === "mounted" && r.rootPath && (within(r.rootPath, a.rootPath) || within(a.rootPath, r.rootPath))) {
      related.add(r.code);
    }
  }
  return related;
}

const DELETE_SCAN_WAIT_MS = 60_000;

/**
 * 删除相册前等相关扫描结束并占住扫描锁,返回释放函数。
 * 挂载接口返回时首次扫描仍在后台:此时直接删除会漏掉尚未入库的文件(purge 返回成功但源文件还在),
 * 扫描也可能在删除过程中继续写记录。超时返回 409。
 */
async function lockScansForDelete(code: string): Promise<() => void> {
  const deadline = Date.now() + DELETE_SCAN_WAIT_MS;
  for (;;) {
    const t = await loadTree();
    const a = t.byCode.get(code);
    if (!a) throw E.notFound("相册不存在");
    // 检查与占位之间不能有 await
    if (![code, ...scanRelated(t, a)].some((c) => scanLocks.has(c))) {
      scanLocks.add(code);
      return () => void scanLocks.delete(code);
    }
    if (Date.now() >= deadline) throw E.conflict("该相册(或其父/子相册)正在扫描中,请等扫描完成后再删除");
    await new Promise((r) => setTimeout(r, 200));
  }
}

export async function scanAlbum(code: string, recursive = true): Promise<ScanState> {
  // 竞态修复:先同步占位再 await。原先在 await loadTree() 之后才检查 running,
  // 多个并发请求会同时通过检查,导致同一目录被并行扫描(重复建相册/重复入队)。
  if (scanLocks.has(code)) throw E.conflict("该相册正在扫描中");
  scanLocks.add(code);
  let s: ScanState | null = null;
  try {
    const t = await loadTree();
    const a = t.byCode.get(code);
    if (!a) throw E.notFound("相册不存在");
    const dav = isDavAlbum(a);
    if (!dav && (a.kind !== "mounted" || !a.rootPath)) throw E.badRequest("只有挂载的目录相册(含 WebDAV 相册)可以扫描");
    // 互斥范围是整棵相册树与物理路径包含链:祖先正在递归扫描、或子孙正在扫描时,同一目录会被两个任务并发处理
    // (重复建相册/重复入队/重复标记缺失),所以祖先、子孙或物理路径重叠的挂载相册任一在扫描都拒绝
    const related = scanRelated(t, a);
    for (const c of related) {
      if (c && scanLocks.has(c)) {
        throw E.conflict("该相册的父相册或子相册正在扫描中");
      }
    }
    s = {
      running: true, startedAt: new Date().toISOString(), finishedAt: null, added: 0, removed: 0, updated: 0, renamed: 0,
      missing: 0, albumsCreated: 0, albumsRemoved: 0, albumsMoved: 0, truncated: 0, error: null,
    };
    scanStates.set(a.id, s);
    if (!dav) {
      const st = await fs.stat(a.rootPath!).catch(() => null);
      if (!st?.isDirectory()) throw new Error(`目录不可访问: ${a.rootPath}(为避免误删,已保留现有记录)`);
    }
    // 扫描开始时一次性取黑名单,避免长扫描里反复过期重查
    const blocked = await blockedExtKeys();
    if (dav) await scanDavOne(a, recursive, s, 0, blocked);
    else await scanOne(a, recursive, s, 0, blocked);
  } catch (e) {
    if (s) s.error = String((e as Error).message ?? e);
    else throw e;
  } finally {
    if (s) {
      s.running = false;
      s.finishedAt = new Date().toISOString();
    }
    scanLocks.delete(code);
    invalidateAlbums();
  }
  if (s?.error) throw E.badRequest(s.error, "scan_failed");
  return s!;
}

/** 目录浏览(挂载对话框用):列出子目录 */
export async function browseDirs(p: string) {
  const abs = await assertMountAllowed(path.resolve(p || "/"));
  const entries = await fs.readdir(abs, { withFileTypes: true }).catch(() => {
    throw E.badRequest("无法读取该目录");
  });
  return {
    path: abs,
    parent: path.dirname(abs) === abs ? null : path.dirname(abs),
    dirs: entries.filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name).sort((a, b) => collator.compare(a, b)),
  };
}

/** 挂载对话框「自动探测」返回的一个起点目录 */
export interface MountRoot {
  path: string;
  /** root=允许挂载的根目录;volume=从系统挂载表探测到的挂载卷(磁盘 / NAS / 容器 bind mount) */
  kind: "root" | "volume";
  label: string;
  fstype?: string;
  total?: number;
  free?: number;
}

/** 不可能存放相册的伪文件系统 / 容器内部挂载 */
const PSEUDO_FS = new Set([
  "proc", "sysfs", "devtmpfs", "devpts", "tmpfs", "cgroup", "cgroup2", "mqueue", "securityfs", "debugfs", "tracefs", "configfs",
  "fusectl", "pstore", "bpf", "autofs", "binfmt_misc", "hugetlbfs", "overlay", "squashfs", "ramfs", "nsfs", "selinuxfs",
]);

function unescapeMountField(s: string): string {
  return s.replace(/\\([0-7]{3})/g, (_m, o: string) => String.fromCharCode(parseInt(o, 8)));
}

/** 读取 /proc/self/mountinfo,返回 [挂载点, 文件系统类型](非 Linux 或读取失败返回空) */
async function readMountPoints(): Promise<Array<[string, string]>> {
  const text = await fs.readFile("/proc/self/mountinfo", "utf8").catch(() => "");
  const out: Array<[string, string]> = [];
  for (const line of text.split("\n")) {
    const sep = line.indexOf(" - ");
    if (sep < 0) continue;
    const left = line.slice(0, sep).split(" ");
    const right = line.slice(sep + 3).split(" ");
    if (left.length < 5 || !right[0]) continue;
    out.push([unescapeMountField(left[4]), right[0]]);
  }
  return out;
}

async function diskSpace(p: string): Promise<{ total?: number; free?: number }> {
  try {
    const st = await Promise.race([
      fs.statfs(p),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 1500)),
    ]);
    const total = Number(st.blocks) * Number(st.bsize);
    return total > 0 ? { total, free: Number(st.bavail) * Number(st.bsize) } : {};
  } catch {
    return {};
  }
}

/**
 * 自动探测可挂载的起点目录(挂载对话框的文件树根节点):
 *  1. 允许范围内真实存在的根目录(ALLOWED_MOUNT_ROOTS,留空时为默认白名单);
 *  2. 系统挂载表里位于允许范围内的挂载卷(过滤伪文件系统与数据目录内部挂载),附带文件系统类型与磁盘空间。
 * 返回的路径都已通过 assertMountAllowed 同款白名单约束,可直接交给 /fs/browse。
 */
export async function detectMountRoots(): Promise<{ roots: MountRoot[] }> {
  const allowedRaw = config.mountRoots.length ? config.mountRoots : [config.dataDir, "/photos", "/mnt", "/media", "/srv", "/home", "/volume1"];
  const dataReal = await realPath(config.dataDir);
  const allowed: string[] = [];
  for (const r of allowedRaw) {
    const real = await realPath(r);
    const st = await fs.stat(real).catch(() => null);
    if (st?.isDirectory() && !allowed.includes(real)) allowed.push(real);
  }
  const mountPoints = await readMountPoints();
  const roots: MountRoot[] = [];
  const seen = new Set<string>();
  for (const real of allowed) {
    seen.add(real);
    const mp = mountPoints.find(([m]) => m === real);
    roots.push({
      path: real,
      kind: "root",
      label: real === dataReal ? "数据目录" : path.basename(real) || real,
      fstype: mp && !PSEUDO_FS.has(mp[1]) ? mp[1] : undefined,
      ...(await diskSpace(real)),
    });
  }
  for (const [mp, fstype] of mountPoints) {
    if (seen.has(mp) || PSEUDO_FS.has(fstype)) continue;
    if (within(mp, dataReal)) continue;
    if (!allowed.some((r) => within(mp, r))) continue;
    seen.add(mp);
    roots.push({ path: mp, kind: "volume", label: path.basename(mp) || mp, fstype, ...(await diskSpace(mp)) });
    if (roots.length >= 64) break;
  }
  return { roots };
}

/** 周期扫描所有顶层挂载相册 */
export async function scanAllMounted() {
  const t = await loadTree();
  for (const a of t.rows) {
    // WebDAV 相册:只扫「最上层的 WebDAV 相册」(子目录由递归扫描覆盖)
    if (isDavAlbum(a)) {
      const p = a.parentId ? t.byId.get(a.parentId) : undefined;
      if (!(p && isDavAlbum(p) && parseDavRoot(p.rootPath)?.mountId === parseDavRoot(a.rootPath)?.mountId)) await scanAlbum(a.code, true).catch(() => undefined);
      continue;
    }
    if (a.kind !== "mounted" || !a.rootPath) continue;
    const parent = a.parentId ? t.byId.get(a.parentId) : undefined;
    const coveredByAncestor =
      (parent && parent.kind === "mounted") ||
      t.rows.some((other) => other.id !== a.id && other.kind === "mounted" && other.rootPath && within(a.rootPath!, other.rootPath));
    if (!coveredByAncestor) {
      await scanAlbum(a.code, true).catch(() => undefined);
    }
  }
}
