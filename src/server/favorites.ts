// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { favFolders, favorites, media } from "@/db/schema";
import { E } from "./http";
import type { AuthUser } from "./auth";
import { randomId } from "./media/types";

/**
 * 收藏夹(按用户隔离):
 *  - 收藏只是「标识指向」(pgs_favorites 一行 = 用户 × 媒体 × 分类),不复制、不移动源文件;
 *  - 分类(pgs_fav_folders)属于创建它的用户,所有读写都带 user_id 条件,用户之间互不可见;
 *  - folder_id='' = 未分类。同一 (用户, 媒体) 要么只有一行 '' ,要么只有若干真实分类行(见 schema.ts)。
 *  (可见范围由调用方传入 allowed,避免与 albums.ts 循环依赖。)列表查询见 media/service.ts#listFavoriteMedia(需要媒体 DTO)。
 */

export const UNCAT = "";
export const MAX_FOLDERS = 100;
export const MAX_FOLDER_NAME = 30;

export interface FolderDto {
  id: string;
  name: string;
  count: number;
}

function cleanName(v: unknown): string {
  const name = typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim() : "";
  if (!name) throw E.badRequest("分类名称不能为空");
  if ([...name].length > MAX_FOLDER_NAME) throw E.badRequest(`分类名称最长 ${MAX_FOLDER_NAME} 个字符`);
  return name;
}

/** 这批媒体里当前用户已收藏的 id 集合(给媒体列表打「已收藏」标记) */
export async function favIdsOf(userId: string, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const rows = await db
    .selectDistinct({ id: favorites.mediaId })
    .from(favorites)
    .where(and(eq(favorites.userId, userId), inArray(favorites.mediaId, ids)));
  return new Set(rows.map((r) => r.id));
}

/** 当前用户对某媒体的收藏状态:是否已收藏 + 归入的分类 id(未分类时为空数组) */
export async function favState(userId: string, mediaId: string): Promise<{ fav: boolean; folders: string[] }> {
  const rows = await db.select({ f: favorites.folderId }).from(favorites).where(and(eq(favorites.userId, userId), eq(favorites.mediaId, mediaId)));
  return { fav: rows.length > 0, folders: rows.map((r) => r.f).filter((f) => f !== UNCAT) };
}

/** 分类列表 + 各分类的有效收藏数(只统计当前仍存在且该用户仍有权查看的媒体) */
export async function listFolders(user: AuthUser, allowed: Set<string> | null): Promise<{ folders: FolderDto[]; total: number; uncategorized: number }> {
  const folders = await db.select().from(favFolders).where(eq(favFolders.userId, user.id)).orderBy(asc(favFolders.sortOrder), asc(favFolders.createdAt), asc(favFolders.id));
  const empty = !!allowed && !allowed.size;
  const counts = new Map<string, number>();
  let total = 0;
  if (!empty) {
    const vis = allowed ? inArray(media.albumId, [...allowed]) : sql`true`;
    const base = and(eq(favorites.userId, user.id), sql`${media.missingAt} IS NULL`, vis);
    const per = await db
      .select({ f: favorites.folderId, n: sql<number>`count(*)` })
      .from(favorites)
      .innerJoin(media, eq(media.id, favorites.mediaId))
      .where(base)
      .groupBy(favorites.folderId);
    for (const r of per) counts.set(r.f, Number(r.n));
    const [t] = await db
      .select({ n: sql<number>`count(distinct ${favorites.mediaId})` })
      .from(favorites)
      .innerJoin(media, eq(media.id, favorites.mediaId))
      .where(base);
    total = Number(t?.n ?? 0);
  }
  return { folders: folders.map((f) => ({ id: f.id, name: f.name, count: counts.get(f.id) ?? 0 })), total, uncategorized: counts.get(UNCAT) ?? 0 };
}

export async function createFolder(user: AuthUser, nameRaw: unknown): Promise<FolderDto> {
  const name = cleanName(nameRaw);
  const mine = await db.select().from(favFolders).where(eq(favFolders.userId, user.id));
  if (mine.length >= MAX_FOLDERS) throw E.badRequest(`最多创建 ${MAX_FOLDERS} 个分类`);
  if (mine.some((f) => f.name.toLowerCase() === name.toLowerCase())) throw E.conflict(`分类「${name}」已存在`);
  const sortOrder = mine.reduce((m, f) => Math.max(m, f.sortOrder), 0) + 1;
  const row = { id: randomId(12), userId: user.id, name, sortOrder, createdAt: new Date() };
  await db.insert(favFolders).values(row);
  return { id: row.id, name, count: 0 };
}

async function ownFolder(user: AuthUser, id: string) {
  const [f] = await db.select().from(favFolders).where(and(eq(favFolders.id, id), eq(favFolders.userId, user.id))).limit(1);
  if (!f) throw E.notFound("分类不存在");
  return f;
}

export async function renameFolder(user: AuthUser, id: string, nameRaw: unknown): Promise<void> {
  const f = await ownFolder(user, id);
  const name = cleanName(nameRaw);
  const mine = await db.select().from(favFolders).where(eq(favFolders.userId, user.id));
  if (mine.some((x) => x.id !== f.id && x.name.toLowerCase() === name.toLowerCase())) throw E.conflict(`分类「${name}」已存在`);
  await db.update(favFolders).set({ name }).where(eq(favFolders.id, f.id));
}

/** 删除分类:只删除「标识」,媒体本身不受影响;因此被删分类里的收藏若不在其它分类中,则退回「未分类」 */
export async function deleteFolder(user: AuthUser, id: string): Promise<{ released: number }> {
  const f = await ownFolder(user, id);
  return db.transaction(async (tx) => {
    const rows = await tx.select({ m: favorites.mediaId, at: favorites.createdAt }).from(favorites).where(and(eq(favorites.userId, user.id), eq(favorites.folderId, f.id)));
    await tx.delete(favorites).where(and(eq(favorites.userId, user.id), eq(favorites.folderId, f.id)));
    await tx.delete(favFolders).where(eq(favFolders.id, f.id));
    let released = 0;
    for (let i = 0; i < rows.length; i += 400) {
      const chunk = rows.slice(i, i + 400);
      const still = await tx.selectDistinct({ m: favorites.mediaId }).from(favorites).where(and(eq(favorites.userId, user.id), inArray(favorites.mediaId, chunk.map((r) => r.m))));
      const keep = new Set(still.map((r) => r.m));
      const orphan = chunk.filter((r) => !keep.has(r.m));
      if (orphan.length) {
        await tx.insert(favorites).values(orphan.map((r) => ({ userId: user.id, mediaId: r.m, folderId: UNCAT, createdAt: new Date(r.at) })));
        released += orphan.length;
      }
    }
    return { released };
  });
}

/**
 * 收藏 / 修改归类。folders 缺省:已收藏则保持原归类,否则放入「未分类」;
 * folders=[](空数组)= 放回「未分类」。调用方须先校验媒体对该用户可见。
 */
export async function setFavorite(user: AuthUser, mediaId: string, folders?: string[]): Promise<{ fav: true; folders: string[] }> {
  let ids: string[] | undefined;
  if (folders !== undefined) {
    ids = [...new Set(folders.map(String))].filter((x) => x !== UNCAT);
    if (ids.length > MAX_FOLDERS) throw E.badRequest("分类数量过多");
    if (ids.length) {
      const own = await db.select({ id: favFolders.id }).from(favFolders).where(and(eq(favFolders.userId, user.id), inArray(favFolders.id, ids)));
      if (own.length !== ids.length) throw E.badRequest("包含不存在的分类");
    }
  }
  return db.transaction(async (tx) => {
    const cur = await tx.select({ f: favorites.folderId, at: favorites.createdAt }).from(favorites).where(and(eq(favorites.userId, user.id), eq(favorites.mediaId, mediaId)));
    if (ids === undefined && cur.length) return { fav: true as const, folders: cur.map((r) => r.f).filter((f) => f !== UNCAT) };
    // 保留最早的收藏时间(改分类不改变「最近收藏」排序)
    const at = cur.length ? new Date(Math.min(...cur.map((r) => new Date(r.at).getTime()))) : new Date();
    const next = ids && ids.length ? ids : [UNCAT];
    if (cur.length) await tx.delete(favorites).where(and(eq(favorites.userId, user.id), eq(favorites.mediaId, mediaId)));
    await tx.insert(favorites).values(next.map((folderId) => ({ userId: user.id, mediaId, folderId, createdAt: at })));
    return { fav: true as const, folders: next.filter((f) => f !== UNCAT) };
  });
}

export async function removeFavorite(user: AuthUser, mediaId: string): Promise<void> {
  await db.delete(favorites).where(and(eq(favorites.userId, user.id), eq(favorites.mediaId, mediaId)));
}

/** 批量取消收藏(收藏夹视图里的多选 / 清理) */
export async function removeFavorites(user: AuthUser, ids: string[]): Promise<number> {
  let n = 0;
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    await db.delete(favorites).where(and(eq(favorites.userId, user.id), inArray(favorites.mediaId, chunk)));
    n += chunk.length;
  }
  return n;
}

/** 媒体被删除时清掉所有用户对它的收藏标识 */
export async function deleteFavoritesForMedia(ids: string[]): Promise<void> {
  for (let i = 0; i < ids.length; i += 400) await db.delete(favorites).where(inArray(favorites.mediaId, ids.slice(i, i + 400)));
}

/** 用户被删除时清掉其全部分类与收藏 */
export async function deleteFavoritesForUser(userId: string): Promise<void> {
  await db.delete(favorites).where(eq(favorites.userId, userId));
  await db.delete(favFolders).where(eq(favFolders.userId, userId));
}
