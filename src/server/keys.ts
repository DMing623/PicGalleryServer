// SPDX-License-Identifier: MIT
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { desc, eq, inArray, isNotNull, lt, and, sql } from "drizzle-orm";
import { db, rawQuery } from "@/db";
import { downloadKeys, media } from "@/db/schema";
import { E } from "./http";

/**
 * 原文件下载密钥。数据库只保存 SHA-256 哈希与提示(前 2 位),明文仅在创建时返回一次。
 * 过期(24h 模式)的密钥会被自动删除:验证时惰性删除 + 每小时定时清理。
 */

const hashKey = (k: string) => createHash("sha256").update(k).digest("hex");
/** 密钥最小长度:挡住低熵爆破(issue §1.5/§10.5) */
const KEY_RE = /^[A-Za-z0-9_-]{16,128}$/;

/** 解析过期参数(全局密钥与单文件密钥共用):never | 24h | custom(+ttlHours) */
function parseExpiry(input: { expires?: unknown; ttlHours?: unknown }): Date | null {
  const mode = input.expires === undefined || input.expires === "" ? "never" : String(input.expires);
  if (mode === "24h") return new Date(Date.now() + 24 * 3600_000);
  if (mode === "never") return null;
  if (mode === "custom") {
    const h = Number(input.ttlHours);
    if (!Number.isFinite(h) || h <= 0 || h > 24 * 365) throw E.badRequest("ttlHours 应在 (0, 8760]");
    return new Date(Date.now() + h * 3600_000);
  }
  throw E.badRequest("expires 只能是 never | 24h | custom");
}

const hintOf = (key: string) => `${key.slice(0, 2)}${"*".repeat(Math.max(0, key.length - 2))}`.slice(0, 12);
const isExpired = (d: Date | null | undefined) => !!d && d.getTime() <= Date.now();

/**
 * 创建 / 更新**全局**密钥(对所有文件有效)。
 * 与单文件密钥互斥:全局密钥不能与「仍在有效期内(含永久)」的单文件密钥相同;
 * 同值的单文件密钥已过期则先清除,再创建全局密钥。
 */
export async function createKey(input: {
  key?: unknown; label?: unknown; expires?: unknown; ttlHours?: unknown; createdBy: string;
}) {
  const custom = !(input.key === undefined || input.key === null || input.key === "");
  if (custom && !(typeof input.key === "string" && KEY_RE.test(input.key))) {
    throw E.badRequest("自定义密钥只能含字母数字 _ -,长度 16~128");
  }
  const expiresAt = parseExpiry(input);
  const label = typeof input.label === "string" ? input.label.slice(0, 80) : "";

  let key = custom ? (input.key as string) : randomBytes(18).toString("base64url");
  for (let attempt = 0; ; attempt++) {
    const [existing] = await db.select().from(downloadKeys).where(eq(downloadKeys.keyHash, hashKey(key))).limit(1);
    if (!existing || !existing.mediaId) break; // 无冲突,或同值全局密钥(= 更新标签与有效期)
    if (isExpired(existing.expiresAt)) {
      await db.delete(downloadKeys).where(eq(downloadKeys.id, existing.id));
      break;
    }
    if (custom) throw E.conflict("该密钥已被某个文件的单文件密钥占用(仍在有效期内),请换一个全局密钥");
    if (attempt >= 5) throw E.conflict("生成密钥失败,请重试");
    key = randomBytes(18).toString("base64url"); // 自动生成的密钥撞上单文件密钥:重新生成
  }

  const hash = hashKey(key);
  // 相同密钥重复设置 = 更新其标签与有效期
  const [row] = await db
    .insert(downloadKeys)
    .values({ id: randomUUID(), keyHash: hash, hint: hintOf(key), label, expiresAt, createdBy: input.createdBy })
    .onConflictDoUpdate({ target: downloadKeys.keyHash, set: { label, expiresAt } })
    .returning();
  return { id: row.id, key, hint: row.hint, label, expiresAt: row.expiresAt };
}

/**
 * 全局密钥轮换(S4):生成新值,旧值在 keepHours 窗口内继续有效。
 * id 省略时要求当前只有一把未轮换的全局密钥。
 */
export async function rotateKey(input: { id?: unknown; keepHours?: unknown; key?: unknown; expires?: unknown; ttlHours?: unknown; createdBy: string }) {
  const keep = input.keepHours === undefined ? 24 : Number(input.keepHours);
  if (!Number.isFinite(keep) || keep < 0 || keep > 720) throw E.badRequest("keepHours 应在 [0, 720]");
  const rows = (await db.select().from(downloadKeys)).filter((r) => !r.mediaId && !r.rotatedAt && !isExpired(r.expiresAt));
  const targets = typeof input.id === "string" && input.id ? rows.filter((r) => r.id === input.id) : rows;
  if (!targets.length) throw E.notFound("没有可轮换的全局密钥");
  if (targets.length > 1) throw E.badRequest("存在多把全局密钥,请用 id 指定要轮换的那一把");
  const old = targets[0];
  if (typeof input.key === "string" && hashKey(input.key) === old.keyHash) throw E.badRequest("新密钥不能与旧密钥相同");
  const created = await createKey({ key: input.key, label: old.label, expires: input.expires, ttlHours: input.ttlHours, createdBy: input.createdBy });
  const until = new Date(Date.now() + keep * 3600_000);
  const oldUntil = old.expiresAt && old.expiresAt < until ? old.expiresAt : until;
  await db.update(downloadKeys).set({ rotatedAt: new Date(), expiresAt: oldUntil }).where(eq(downloadKeys.id, old.id));
  return { ...created, rotated: { id: old.id, hint: old.hint, expiresAt: oldUntil } };
}

/** 每个文件最多同时存在的单文件密钥数(防滥用) */
const MAX_FILE_KEYS = 50;

/**
 * 为某一个文件生成单文件临时密钥:只能下载该文件,即使别人拿到也无法用它取其它文件。
 * 密钥随机生成(永不覆盖已有密钥),明文保存以便管理员在详情页随时查看链接。
 */
export async function createFileKey(input: {
  mediaId: string; label?: unknown; expires?: unknown; ttlHours?: unknown; createdBy: string;
}) {
  const [m] = await db.select({ id: media.id }).from(media).where(eq(media.id, input.mediaId)).limit(1);
  if (!m) throw E.notFound("文件不存在");
  const expiresAt = parseExpiry(input);
  const label = typeof input.label === "string" ? input.label.slice(0, 80) : "";
  await purgeFileKeysOf(input.mediaId); // 先清掉该文件已过期的密钥,再计数
  const cnt = await rawQuery(sql`SELECT CAST(count(*) AS INTEGER) AS n FROM pgs_download_keys WHERE media_id = ${input.mediaId}`);
  if (Number((cnt.rows[0] as { n?: number } | undefined)?.n ?? 0) >= MAX_FILE_KEYS) {
    throw E.conflict(`该文件的单文件密钥已达上限(${MAX_FILE_KEYS}),请先删除不用的`);
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    const key = randomBytes(24).toString("base64url");
    const hash = hashKey(key);
    const [dup] = await db.select({ id: downloadKeys.id }).from(downloadKeys).where(eq(downloadKeys.keyHash, hash)).limit(1);
    if (dup) continue; // 与任何已有密钥(全局或单文件)相同则重新生成
    const [row] = await db
      .insert(downloadKeys)
      .values({ id: randomUUID(), keyHash: hash, hint: hintOf(key), label, expiresAt, createdBy: input.createdBy, mediaId: input.mediaId, plainKey: key })
      .returning();
    return { id: row.id, key, hint: row.hint, label, expiresAt: row.expiresAt, mediaId: input.mediaId };
  }
  throw E.conflict("生成密钥失败,请重试");
}

/** 某文件现有的(未过期)单文件密钥,含明文——仅供有 `keys` 权限的管理员 */
export async function listFileKeys(mediaId: string) {
  await purgeFileKeysOf(mediaId);
  const rows = await db.select().from(downloadKeys).where(eq(downloadKeys.mediaId, mediaId)).orderBy(desc(downloadKeys.createdAt));
  return rows.map((r) => ({
    id: r.id, key: r.plainKey, hint: r.hint, label: r.label, expiresAt: r.expiresAt, createdAt: r.createdAt,
    lastUsedAt: r.lastUsedAt, useCount: r.useCount,
  }));
}

async function purgeFileKeysOf(mediaId: string) {
  await db.delete(downloadKeys).where(and(eq(downloadKeys.mediaId, mediaId), isNotNull(downloadKeys.expiresAt), lt(downloadKeys.expiresAt, new Date())));
}

/** 媒体被删除时同步删掉它的单文件密钥 */
export async function deleteKeysForMedia(ids: string[]): Promise<void> {
  if (!ids.length) return;
  await db.delete(downloadKeys).where(inArray(downloadKeys.mediaId, ids));
}

export async function listKeys() {
  const rows = await db
    .select({ k: downloadKeys, filename: media.filename })
    .from(downloadKeys)
    .leftJoin(media, eq(downloadKeys.mediaId, media.id))
    .orderBy(desc(downloadKeys.createdAt));
  const now = Date.now();
  return rows.map(({ k: r, filename }) => ({
    id: r.id, hint: r.hint, label: r.label, expiresAt: r.expiresAt, createdAt: r.createdAt,
    lastUsedAt: r.lastUsedAt, useCount: r.useCount, expired: !!r.expiresAt && r.expiresAt.getTime() < now,
    rotating: !!r.rotatedAt && !!r.expiresAt && r.expiresAt.getTime() >= now,
    scope: r.mediaId ? ("file" as const) : ("global" as const), mediaId: r.mediaId, filename: filename ?? null,
  }));
}

export async function deleteKeyById(id: string): Promise<boolean> {
  const r = await db.delete(downloadKeys).where(eq(downloadKeys.id, id)).returning({ id: downloadKeys.id });
  return r.length > 0;
}

export async function deleteKeyByValue(key: string): Promise<boolean> {
  const r = await db.delete(downloadKeys).where(eq(downloadKeys.keyHash, hashKey(key))).returning({ id: downloadKeys.id });
  return r.length > 0;
}

/**
 * 验证密钥。countUse=false 用于 Range 续传请求,避免重复计数。一次往返同时完成校验与计数(issue §1.5)。
 * mediaId:正在访问的文件。全局密钥对任何文件有效;单文件密钥只对其绑定的文件有效。
 * 不传 mediaId 时只认全局密钥(单文件密钥无法脱离文件验证)。
 */
export async function verifyKey(key: string | null | undefined, countUse = true, mediaId?: string | null): Promise<boolean> {
  if (!key || key.length > 200) return false;
  const hash = hashKey(key);
  const nowIso = new Date().toISOString();
  const scope = mediaId ? sql`(media_id IS NULL OR media_id = ${mediaId})` : sql`media_id IS NULL`;
  if (countUse) {
    const r = await rawQuery(sql`
      UPDATE pgs_download_keys
         SET use_count = use_count + 1, last_used_at = ${nowIso}
       WHERE key_hash = ${hash} AND ${scope} AND (expires_at IS NULL OR expires_at > ${nowIso})
      RETURNING id`);
    if (r.rows.length) return true;
  } else {
    const r = await rawQuery(sql`
      SELECT id FROM pgs_download_keys
       WHERE key_hash = ${hash} AND ${scope} AND (expires_at IS NULL OR expires_at > ${nowIso}) LIMIT 1`);
    if (r.rows.length) return true;
  }
  // 未命中:若是过期密钥则顺手清理
  void db
    .delete(downloadKeys)
    .where(and(eq(downloadKeys.keyHash, hash), isNotNull(downloadKeys.expiresAt), lt(downloadKeys.expiresAt, new Date())))
    .catch(() => undefined);
  return false;
}

export async function purgeExpiredKeys(): Promise<number> {
  const r = await db
    .delete(downloadKeys)
    .where(and(isNotNull(downloadKeys.expiresAt), lt(downloadKeys.expiresAt, new Date())))
    .returning({ id: downloadKeys.id });
  // 顺带清理已不存在的文件遗留的单文件密钥
  await rawQuery(sql`DELETE FROM pgs_download_keys WHERE media_id IS NOT NULL AND media_id NOT IN (SELECT id FROM pgs_media)`).catch(() => undefined);
  return r.length;
}
