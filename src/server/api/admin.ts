// SPDX-License-Identifier: MIT
import { deleteFavoritesForUser } from "../favorites";
import { hdCacheInfo } from "../hd/cache";
import { compatInfo } from "../media/compat";
import { videoCacheInfo } from "../media/faststart";
import { playbackInfo } from "../media/playback";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db, dbKind, pingDb, rawQuery } from "@/db";
import { users } from "@/db/schema";
import { hashPassword, invalidateUserCache, isRole, ROLES, validatePasswordStrength, type AuthUser } from "../auth";
import { config, dirs } from "../config";
import { getMount, listMounts, quotaOf } from "../storage/webdav";
import { E, json, readJson, str, intParam } from "../http";
import { createFileKey, createKey, deleteKeyById, deleteKeyByValue, listFileKeys, listKeys, verifyKey } from "../keys";
import { probeTools } from "../media/metadata";
import { corruptSummary, purgeCorrupt } from "../media/corrupt";
import { invalidateAlbums, invalidateMediaCaches } from "../albums";
import { gateStats, queueStats } from "../queue";
import { runtimeSnapshot } from "../metrics";
import { route } from "../router";

/** 下载密钥、用户账户、系统状态 */

/* ---------- 下载密钥 ---------- */

route("GET", "/keys", "keys", async () => ({ keys: await listKeys() }));

/** 创建或更新全局密钥(相同密钥重复提交 = 更新有效期;不能与有效期内的单文件密钥相同,409)。 body: {key?, label?, expires: never|24h|custom, ttlHours?} */
route("POST", "/keys", "keys", async (ctx) => {
  const b = await readJson(ctx.req);
  return json({ ok: true, data: await createKey({ ...b, createdBy: ctx.user!.id }) }, { status: 201 });
});

route("DELETE", "/keys/:id", "keys", async (ctx) => {
  if (!(await deleteKeyById(ctx.params.id))) throw E.notFound("密钥不存在");
  return { deleted: true };
});

/** 按明文密钥删除: DELETE /keys?key=xxxx(兼容旧写法) */
route("DELETE", "/keys", "keys", async (ctx) => {
  const k = ctx.q.get("key");
  if (!k) throw E.badRequest("缺少 key 参数");
  if (!(await deleteKeyByValue(k))) throw E.notFound("密钥不存在");
  return { deleted: true };
});

/** 推荐写法:密钥放 body,避免明文进访问日志(issue §1.5) */
route("POST", "/keys/revoke", "keys", async (ctx) => {
  const b = await readJson(ctx.req);
  const k = typeof b.key === "string" ? b.key : "";
  if (!k) throw E.badRequest("缺少 key");
  if (!(await deleteKeyByValue(k))) throw E.notFound("密钥不存在");
  return { deleted: true };
});

route("GET", "/keys/verify", "keys", async (ctx) => ({ valid: await verifyKey(ctx.q.get("key"), false, ctx.q.get("media")) }));

route("POST", "/keys/verify", "keys", async (ctx) => {
  const b = await readJson(ctx.req);
  return { valid: await verifyKey(typeof b.key === "string" ? b.key : null, false, typeof b.media === "string" ? b.media : null) };
});

/**
 * 单文件临时密钥(只对该文件有效):
 *  GET  /media/:id/keys  列出该文件未过期的单文件密钥(含明文,管理员可随时查看,不像全局密钥只显示一次)
 *  POST /media/:id/keys  生成。body: {label?, expires: never|24h|custom, ttlHours?}(最长永久)
 * 删除沿用 DELETE /keys/:id。
 */
route("GET", "/media/:id/keys", "keys", async (ctx) => ({ keys: await listFileKeys(ctx.params.id) }));

route("POST", "/media/:id/keys", "keys", async (ctx) => {
  const b = await readJson(ctx.req);
  return json({ ok: true, data: await createFileKey({ ...b, mediaId: ctx.params.id, createdBy: ctx.user!.id }) }, { status: 201 });
});

/* ---------- 用户 ---------- */

const USERNAME = /^[A-Za-z0-9_.-]{3,32}$/;

/**
 * 称号高低校验(防垂直越权):非 admin 的操作者(被授予了「用户管理」)只能创建/修改/禁用/删除/重置
 * **严格低于自己称号**的账户,也只能授予严格低于自己的称号;admin 不受限(环境变量管理员另有保护)。
 */
function assertAdminTarget(actor: AuthUser | null, ...roles: (string | undefined)[]) {
  if (actor?.role === "admin") return;
  const mine = actor ? ROLES.indexOf(actor.role) : -1;
  for (const r of roles) {
    if (r === undefined) continue;
    const idx = ROLES.indexOf(r as (typeof ROLES)[number]);
    if (idx < 0 || idx >= mine) throw E.forbidden("只能操作或授予严格低于自己称号的账户");
  }
}

const userDto = (u: typeof users.$inferSelect) => ({
  id: u.id, username: u.username, role: u.role, disabled: u.disabled, source: u.source, createdAt: u.createdAt, lastLoginAt: u.lastLoginAt,
});
route("GET", "/users", "users", async () => {
  const rows = await db.select().from(users).orderBy(users.createdAt);
  return { users: rows.map(userDto), roles: ROLES };
});

route("POST", "/users", "users", async (ctx) => {
  const b = await readJson(ctx.req);
  const username = str(b.username, "username");
  if (!USERNAME.test(username)) throw E.badRequest("用户名只能含字母数字 _ . -,长度 3~32");
  const role = b.role ?? "viewer";
  if (!isRole(role)) throw E.badRequest(`role 只能是 ${ROLES.join(" | ")}`);
  assertAdminTarget(ctx.user, role);
  const password = str(b.password, "password");
  validatePasswordStrength(password);
  // 用户名大小写不敏感地唯一:避免 admin / ADMIN 并存造成冒充
  const [dup] = await db.select({ id: users.id }).from(users).where(sql`lower(${users.username}) = ${username.toLowerCase()}`).limit(1);
  if (dup) throw E.conflict("用户名已存在");
  const [row] = await db.insert(users).values({ id: randomUUID(), username, passwordHash: await hashPassword(password), role, source: "api" }).returning();
  return json({ ok: true, data: userDto(row) }, { status: 201 });
});

route("PATCH", "/users/:id", "users", async (ctx) => {
  const b = await readJson(ctx.req);
  const [row] = await db.select().from(users).where(eq(users.id, ctx.params.id)).limit(1);
  if (!row) throw E.notFound("用户不存在");
  assertAdminTarget(ctx.user, row.role, typeof b.role === "string" ? b.role : undefined);
  const set: Partial<typeof users.$inferInsert> = {};
  if (b.role !== undefined) {
    if (!isRole(b.role)) throw E.badRequest("role 无效");
    if (row.source === "env") throw E.badRequest("环境变量管理员的角色不可修改");
    // 不能改自己的角色:接口创建的 admin 误降权会立即失去管理权限且无法自救(与禁用/删除自身的限制一致)
    if (row.id === ctx.user!.id && b.role !== row.role) throw E.badRequest("不能修改自己的角色");
    set.role = b.role;
  }
  if (b.disabled !== undefined) {
    if (row.source === "env" || row.id === ctx.user!.id) throw E.badRequest("不能禁用该账户");
    set.disabled = !!b.disabled;
  }
  if (b.password !== undefined) {
    if (row.source === "env") throw E.badRequest("环境变量管理员的密码由 ADMIN_PASSWORD 控制");
    const pw = str(b.password, "password");
    validatePasswordStrength(pw);
    set.passwordHash = await hashPassword(pw);
    // 管理员重置密码后,该用户的所有旧令牌立即失效(issue §1.4)
    set.tokenVersion = (row.tokenVersion ?? 0) + 1;
  }
  if (!Object.keys(set).length) throw E.badRequest("没有可更新的字段");
  await db.update(users).set(set).where(eq(users.id, row.id));
  invalidateUserCache();
  const [out] = await db.select().from(users).where(eq(users.id, row.id)).limit(1);
  return userDto(out);
});

route("DELETE", "/users/:id", "users", async (ctx) => {
  const [row] = await db.select().from(users).where(eq(users.id, ctx.params.id)).limit(1);
  if (!row) throw E.notFound("用户不存在");
  assertAdminTarget(ctx.user, row.role);
  if (row.source === "env" || row.id === ctx.user!.id) throw E.badRequest("不能删除该账户");
  await db.delete(users).where(eq(users.id, row.id));
  await deleteFavoritesForUser(row.id).catch(() => undefined); // 其收藏夹与分类一并清除
  invalidateUserCache();
  return { deleted: true };
});

/* ---------- 系统 ---------- */

/**
 * 健康检查(issue §3.1/§10.6):
 *  - /health       liveness:进程活着就返回 ok(供容器 HEALTHCHECK 用,不依赖数据库)
 *  - /health/ready readiness:数据库连通 + DATA_DIR 可写 + 磁盘剩余空间
 */
route("GET", "/health", "public", async () => ({ status: "ok", version: config.version }));

route("GET", "/health/ready", "public", async () => {
  const checks: Record<string, { ok: boolean; detail?: string }> = {};
  try {
    await pingDb();
    checks.db = { ok: true };
  } catch (e) {
    checks.db = { ok: false, detail: String((e as Error)?.message ?? e).slice(0, 200) };
  }
  try {
    await fs.access(config.dataDir, fs.constants.W_OK);
    checks.dataDir = { ok: true };
  } catch {
    checks.dataDir = { ok: false, detail: "DATA_DIR 不可写" };
  }
  const disk = await fs.statfs(config.dataDir).catch(() => null);
  if (disk) {
    const freeMb = Math.round((Number(disk.bavail) * Number(disk.bsize)) / 1048576);
    // 与上传保护同一阈值:低于 MIN_FREE_DISK_MB 时上传已被拒绝(507),
    // readiness 也应随之降级,否则编排系统无法感知"服务已无法接收新文件"
    const floor = Math.max(64, config.minFreeDiskMb);
    checks.disk = { ok: freeMb > floor, detail: `剩余 ${freeMb}MB(阈值 ${floor}MB)` };
  }
  const ok = Object.values(checks).every((c) => c.ok);
  return json({ ok, data: { status: ok ? "ready" : "degraded", version: config.version, checks } }, { status: ok ? 200 : 503 });
});

/** 存储用量拆分:本地(DATA_DIR + 挂载目录)与 WebDAV(按连接:文件数 / 体积 / 服务器配额)分别统计 */
let quotaCache: { at: number; map: Map<string, { used: number | null; available: number | null } | null> } | null = null;

const dirSizeCache = new Map<string, { at: number; n: number }>();

async function storageSplit(disk: Awaited<ReturnType<typeof fs.statfs>> | null) {
  const rows = (
    await rawQuery(sql`SELECT storage, CAST(count(*) AS INTEGER) AS files, CAST(coalesce(sum(size),0) AS DOUBLE PRECISION) AS bytes,
      CAST(count(*) FILTER (WHERE kind='video') AS INTEGER) AS videos FROM pgs_media WHERE missing_at IS NULL GROUP BY storage`)
  ).rows as Array<{ storage: string; files: number; bytes: number; videos: number }>;
  const by = (k: string) => rows.find((r) => r.storage === k) ?? { storage: k, files: 0, bytes: 0, videos: 0 };
  const dirBytes = async (d: string) => {
    const hit = dirSizeCache.get(d);
    if (hit && Date.now() - hit.at < 300_000) return hit.n; // 目录遍历较贵:缓存 5 分钟
    let n = 0;
    const walk = async (p: string, depth: number): Promise<void> => {
      for (const e of await fs.readdir(p, { withFileTypes: true }).catch(() => [])) {
        const f = `${p}/${e.name}`;
        if (e.isDirectory()) {
          if (depth < 6) await walk(f, depth + 1);
        } else n += (await fs.stat(f).catch(() => null))?.size ?? 0;
      }
    };
    await walk(d, 0);
    dirSizeCache.set(d, { at: Date.now(), n });
    return n;
  };
  const local = by("local");
  const ext = by("ext");
  const mounts = await listMounts();
  if (!quotaCache || Date.now() - quotaCache.at > 60_000) {
    const map = new Map<string, { used: number | null; available: number | null } | null>();
    await Promise.all(mounts.map(async (m) => {
      const c = await getMount(m.id);
      map.set(m.id, c ? await quotaOf(c) : null);
    }));
    quotaCache = { at: Date.now(), map };
  }
  const dav = await Promise.all(
    mounts.map(async (m) => {
      const r = (await rawQuery(sql`SELECT CAST(count(*) AS INTEGER) AS files, CAST(coalesce(sum(size),0) AS DOUBLE PRECISION) AS bytes
        FROM pgs_media WHERE storage='webdav' AND missing_at IS NULL AND storage_key LIKE ${`${m.id}/%`}`)).rows[0] as { files: number; bytes: number };
      return { id: m.id, url: m.url, username: m.username, files: r.files, bytes: r.bytes, derived: m.derived, derivedDir: m.derivedDir, quota: quotaCache?.map.get(m.id) ?? null };
    }),
  );
  return {
    local: {
      disk: disk ? { freeBytes: Number(disk.bavail) * Number(disk.bsize), totalBytes: Number(disk.blocks) * Number(disk.bsize) } : null,
      managedFiles: local.files, managedBytes: local.bytes, mountedFiles: ext.files, mountedBytes: ext.bytes,
      derivedBytes: await dirBytes(dirs.derived), cacheBytes: await dirBytes(`${config.dataDir}/cache`),
    },
    webdav: { files: by("webdav").files, bytes: by("webdav").bytes, mounts: dav },
  };
}

let statusCache: { at: number; value: Record<string, unknown> } | null = null;

route("GET", "/status", "status", async () => {
  // 系统页每 3 秒轮询一次,全表聚合很贵:缓存 5 秒(issue §6.3)
  if (statusCache && Date.now() - statusCache.at < 5000) return statusCache.value;
  const ffCache = await probeTools();
  const r = await rawQuery(sql`
    SELECT CAST(count(*) AS INTEGER) AS total,
      CAST(count(*) FILTER (WHERE kind='image') AS INTEGER) AS images, CAST(count(*) FILTER (WHERE kind='video') AS INTEGER) AS videos,
      CAST(count(*) FILTER (WHERE status='pending') AS INTEGER) AS pending, CAST(count(*) FILTER (WHERE status='failed') AS INTEGER) AS failed,
      CAST(count(*) FILTER (WHERE album_id IS NULL) AS INTEGER) AS unsorted,
      CAST(coalesce(sum(size),0) AS DOUBLE PRECISION) AS bytes,
      (SELECT CAST(count(*) AS INTEGER) FROM pgs_albums) AS albums,
      (SELECT CAST(count(*) AS INTEGER) FROM pgs_users) AS users,
      (SELECT CAST(count(*) AS INTEGER) FROM pgs_download_keys) AS keys
    FROM pgs_media WHERE missing_at IS NULL`);
  const disk = await fs.statfs(config.dataDir).catch(() => null);
  const rt = runtimeSnapshot();
  const storage = await storageSplit(disk);
  const value = {
    storage,
    app: config.appName,
    version: config.version,
    uptimeSec: Math.round(process.uptime()),
    node: process.version,
    counts: r.rows[0],
    queue: { ...queueStats(), gates: gateStats() },
    hd: await hdCacheInfo(),
    videoCache: await videoCacheInfo(),
    videoCompat: await compatInfo(),
    playback: playbackInfo(),
    tools: { ffmpeg: ffCache.ffmpeg, ffprobe: ffCache.ffprobe },
    memory: rt.memory,
    sharp: rt.sharp,
    eventLoop: rt.eventLoop,
    disk: disk ? { freeBytes: Number(disk.bavail) * Number(disk.bsize), totalBytes: Number(disk.blocks) * Number(disk.bsize) } : null,
    config: {
      dataDir: config.dataDir, thumbConcurrency: config.thumbConcurrency, videoConcurrency: config.videoConcurrency,
      heicConcurrency: config.heicConcurrency, thumbWidth: config.thumbWidth, previewWidth: config.previewWidth,
      hdWidth: config.hd.width, hdCacheMaxMb: Math.round(config.hd.cacheMaxBytes / 1048576), hdCacheTtlDays: config.hd.cacheTtlMs / 86400000,
      mediaMaxInputMp: config.media.maxInputMp, mediaMaxStreamMp: config.media.maxStreamMp, sharpConcurrency: config.media.sharpConcurrency, mediaPressureGuard: config.media.pressureGuard,
      mediaBudget: { budgetMB: config.media.budgetMB, hardMaxMB: config.media.hardMaxMB, heavyMB: config.media.heavyMB, derivation: config.media.derivation },
      hdConcurrency: config.hd.concurrency, maxUploadMb: config.maxUploadMb, scanIntervalMin: config.scanIntervalMin,
      guestMeta: config.guestMeta, trustProxy: config.trustProxy, sessionSecretSource: config.sessionSecretSource,
    },
  };
  statusCache = { at: Date.now(), value };
  return value;
});

route("GET", "/status/queue", "status", async () => queueStats());

/* ---------- 疑似损坏文件(处理失败) ---------- */

route("GET", "/status/corrupt", "status", async (ctx) => corruptSummary(intParam(ctx.q.get("limit"), 20, 1, 200)));

route("POST", "/status/corrupt/purge", "media.delete", async (ctx) => {
  const body = await readJson(ctx.req).catch(() => ({}) as Record<string, unknown>);
  const ids = Array.isArray(body.ids) ? body.ids.map(String).slice(0, 5000) : undefined;
  const r = await purgeCorrupt(ids?.length ? ids : undefined);
  invalidateMediaCaches();
  invalidateAlbums();
  return r;
});
