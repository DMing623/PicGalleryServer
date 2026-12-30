// SPDX-License-Identifier: MIT
import { createHash, createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { users } from "@/db/schema";
import { extendSession, revokeAllSessions, sessionAlive } from "./sessions";
import { forgetAllDevices, noteBasicClient } from "./devices";
import { config } from "./config";
import { isRole, ROLES, type Perm, type Role } from "@/lib/perms";
import { E } from "./http";
import { actorCan, permsFor } from "./permissions";

/** 账户、角色权限、密码哈希、会话令牌。 */

export { ROLES, isRole };
export type { Perm, Role };

export interface AuthUser {
  id: string;
  username: string;
  role: Role;
  /** 令牌版本:改密码/重置/强制下线时自增,使旧令牌立即失效 */
  tokenVersion: number;
  /** 当前请求所用会话 id(S6);Basic / 旧令牌没有 */
  sid?: string;
}

/**
 * 功能权限判定。权限矩阵可由管理员在设置页「权限管理」调整(见 permissions.ts);
 * 未登录(user=null)按「游客」称号判定,游客默认没有任何登录类功能。
 */
export function can(user: AuthUser | null, perm: Perm): boolean {
  return actorCan(user ? user.role : "visitor", perm);
}

export function permsOf(user: AuthUser | null): Perm[] {
  return permsFor(user ? user.role : "visitor");
}

/* ---------- 密码 ---------- */

function scryptAsync(pw: string, salt: Buffer, len: number): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(pw, salt, len, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(pw, salt, 32);
  return `scrypt$${salt.toString("base64")}$${key.toString("base64")}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [alg, saltB64, keyB64] = stored.split("$");
  if (alg !== "scrypt" || !saltB64 || !keyB64) return false;
  const expected = Buffer.from(keyB64, "base64");
  const actual = await scryptAsync(pw, Buffer.from(saltB64, "base64"), expected.length);
  return timingSafeEqual(expected, actual);
}

/**
 * 时序均衡:用户名不存在时也要跑一次 scrypt,避免用户名枚举。
 * 这里复用同一个「随机密码的哈希」,每次失败只消耗 1 次 scrypt
 * (旧实现每次现算 hashPassword,失败路径 = 2 次 scrypt,可被当作 DoS 放大器,)。
 */
let timingHash: Promise<string> | null = null;
async function timingEqualizer(pw: string): Promise<void> {
  timingHash ??= hashPassword(randomBytes(16).toString("hex"));
  const h = await timingHash.catch(() => null);
  if (h) await verifyPassword(pw, h).catch(() => false);
}

export function validatePasswordStrength(pw: string) {
  if (typeof pw !== "string" || pw.length < 8) throw E.badRequest("密码至少 8 位");
  if (pw.length > 200) throw E.badRequest("密码过长");
}

/* ---------- 令牌(HMAC 签名,无状态) ---------- */

const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");

function mac(body: string): string {
  return createHmac("sha256", config.sessionSecret).update(body).digest("base64url");
}

export function signToken(payload: Record<string, unknown>): string {
  const body = b64u(JSON.stringify(payload));
  return `${body}.${mac(body)}`;
}

export function verifyToken<T = Record<string, unknown>>(token: string): T | null {
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const expect = mac(body);
  const a = Buffer.from(sig);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as T & { exp?: number };
    if (typeof payload.exp === "number" && payload.exp < Date.now() / 1000) return null;
    return payload;
  } catch {
    return null;
  }
}

export const SESSION_COOKIE = "pgs_session";

export function issueSession(userId: string, tokenVersion = 0, sid?: string): { token: string; maxAge: number } {
  const maxAge = config.sessionDays * 86400;
  return { token: signToken({ uid: userId, v: tokenVersion, ...(sid ? { sid } : {}), exp: Math.floor(Date.now() / 1000) + maxAge }), maxAge };
}

/** 从会话令牌还原用户:校验令牌版本与会话是否被踢下线 */
async function userFromToken(token: string): Promise<AuthUser | null> {
  const p = verifyToken<{ uid?: string; v?: number; sid?: string }>(token);
  if (!p?.uid) return null;
  const user = await loadUser(p.uid);
  // 令牌版本不匹配 = 密码已改/已被强制下线
  if (!user || (typeof p.v === "number" && p.v !== user.tokenVersion)) return null;
  if (!p.sid) return user;
  return (await sessionAlive(p.sid, user.id)) ? { ...user, sid: p.sid } : null;
}

/** 滑动续期(S6):会话 Cookie 剩余寿命不足一半时重签,返回新的 Set-Cookie 值 */
export async function renewCookie(req: Request): Promise<string | null> {
  if (req.headers.get("authorization")) return null;
  const cookie = cookieValue(req.headers.get("cookie"), SESSION_COOKIE);
  if (!cookie) return null;
  const p = verifyToken<{ uid?: string; v?: number; sid?: string; exp?: number }>(cookie);
  if (!p?.uid || !p.exp) return null;
  if (p.exp - Date.now() / 1000 > (config.sessionDays * 86400) / 2) return null;
  const user = await userFromToken(cookie);
  if (!user) return null;
  if (p.sid) await extendSession(p.sid);
  const next = issueSession(user.id, user.tokenVersion, p.sid);
  return sessionCookie(next.token, next.maxAge);
}

export function sessionCookie(token: string, maxAge: number): string {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${config.cookieSecure ? "; Secure" : ""}`;
}

export function clearCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

/** 播放令牌时间桶(秒):同一小时内签发的令牌到期时间一致 */
export const STREAM_TOKEN_BUCKET_SEC = 3600;

/**
 * 视频播放令牌:绑定媒体 id,短时有效。
 * 到期时间向上对齐到整点时间桶(exp = ceil(now/1h)*1h + ttl):同一视频一小时内多次获取详情得到完全相同的 streamUrl,
 * 浏览器的 HTTP 206 稀疏缓存与 <video> 不会因保存备注/重新打开详情而失效或重载;剩余有效期始终 ≥ ttlSec。
 */
export function issueStreamToken(mediaId: string, ttlSec = 6 * 3600): string {
  const bucket = Math.ceil(Date.now() / 1000 / STREAM_TOKEN_BUCKET_SEC) * STREAM_TOKEN_BUCKET_SEC;
  return signToken({ m: mediaId, exp: bucket + ttlSec });
}

export function verifyStreamToken(token: string | null, mediaId: string): boolean {
  if (!token) return false;
  const p = verifyToken<{ m?: string; s?: string }>(token);
  // 带 scope 的令牌(如高清预览令牌)不得当作播放令牌使用,保证权限隔离
  return !!p && p.s === undefined && p.m === mediaId;
}

/* ---------- 请求鉴权 ---------- */

const USER_CACHE_MAX = 2000;
const BASIC_CACHE_MAX = 1000;

const userCache = new Map<string, { user: AuthUser | null; at: number }>();
/** key = sha256(username\0password),只缓存成功校验;带条目上限 + 惰性过期 */
const basicCache = new Map<string, { id: string; at: number }>();

/** 真 LRU(B3):写入时先删后插以刷新位置,满了淘汰最久未用;读取用 lruGet 命中后重插 */
function lruSet<K, V>(map: Map<K, V>, key: K, value: V, max: number) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= max) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
  map.set(key, value);
}

function lruGet<K, V>(map: Map<K, V>, key: K): V | undefined {
  const v = map.get(key);
  if (v !== undefined) {
    map.delete(key);
    map.set(key, v);
  }
  return v;
}

export function invalidateUserCache() {
  userCache.clear();
  basicCache.clear();
}

export async function loadUser(id: string): Promise<AuthUser | null> {
  const hit = lruGet(userCache, id);
  if (hit && Date.now() - hit.at < 15_000) return hit.user;
  const [row] = await db.select().from(users).where(eq(users.id, id)).limit(1);
  const user =
    row && !row.disabled && isRole(row.role)
      ? { id: row.id, username: row.username, role: row.role, tokenVersion: row.tokenVersion ?? 0 }
      : null;
  lruSet(userCache, id, { user, at: Date.now() }, USER_CACHE_MAX);
  return user;
}

function cookieValue(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

/**
 * 依次尝试: Bearer 令牌 → Basic(用户名密码) → 会话 Cookie。
 * Basic 与登录接口共用同一套失败限流:任何一次密码校验失败都会计入 IP 与用户名维度。
 */
export async function authenticate(req: Request, ip = "local"): Promise<AuthUser | null> {
  const header = req.headers.get("authorization");
  if (header) {
    const sp = header.indexOf(" ");
    const scheme = sp < 0 ? header : header.slice(0, sp);
    const value = sp < 0 ? "" : header.slice(sp + 1);
    if (/^bearer$/i.test(scheme)) return userFromToken(value.trim());
    if (/^basic$/i.test(scheme)) {
      const decoded = Buffer.from(value.trim(), "base64").toString("utf8");
      const i = decoded.indexOf(":");
      if (i < 0) return null;
      const u = await verifyCredentials(decoded.slice(0, i), decoded.slice(i + 1), ip);
      if (u) await noteBasicClient(u, req, ip).catch((e) => console.warn("[auth] 记录 Basic 客户端失败:", (e as Error).message));
      return u;
    }
  }
  const cookie = cookieValue(req.headers.get("cookie"), SESSION_COOKIE);
  if (cookie) return userFromToken(cookie);
  return null;
}

/**
 * 校验用户名密码(带 60 秒成功缓存,便于 CLI 高频调用)。
 * 失败路径:先查限流 → 1 次 scrypt(时序均衡或真实校验)→ 计入 IP 与用户名失败计数。
 */
export async function verifyCredentials(username: string, password: string, ip = "local"): Promise<AuthUser | null> {
  checkLoginRate(ip);

  const ck = createHash("sha256").update(`${username}\u0000${password}`).digest("hex");
  const hit = lruGet(basicCache, ck);
  if (hit && Date.now() - hit.at < 60_000) return loadUser(hit.id);
  // 账户维度限流只拦「陌生来源」:曾用正确密码从该 IP 登录过的来源不受影响,
  // 否则匿名攻击者只要刷错误密码就能把真正的用户(含 env 管理员)锁在门外。
  try {
    checkUserRate(username);
  } catch (e) {
    if (!isTrustedSource(username, ip)) throw e;
  }

  const [row] = await db.select().from(users).where(eq(users.username, username)).limit(1);
  if (!row || row.disabled) {
    await timingEqualizer(password);
    recordLoginFailure(ip, username);
    await failDelay();
    return null;
  }
  if (!(await verifyPassword(password, row.passwordHash))) {
    recordLoginFailure(ip, username);
    await failDelay();
    return null;
  }
  clearLoginFailures(ip, username);
  markTrustedSource(username, ip);
  lruSet(basicCache, ck, { id: row.id, at: Date.now() }, BASIC_CACHE_MAX);
  return loadUser(row.id);
}

/** 让某个用户的全部令牌失效(改密码 / 管理员重置 / 强制下线) */
export async function bumpTokenVersion(userId: string): Promise<void> {
  const [row] = await db.select({ v: users.tokenVersion, name: users.username }).from(users).where(eq(users.id, userId)).limit(1);
  if (row?.name) forgetTrustedSources(row.name);
  await db
    .update(users)
    .set({ tokenVersion: (row?.v ?? 0) + 1 })
    .where(eq(users.id, userId));
  await revokeAllSessions(userId);
  invalidateUserCache();
}

/* ---------- 启动时同步 env 管理员 ---------- */

export async function syncEnvAdmin(): Promise<void> {
  const hash = await hashPassword(config.adminPassword);
  const [envRow] = await db.select().from(users).where(eq(users.source, "env")).limit(1);
  if (envRow) {
    const patch: Partial<typeof users.$inferInsert> = {};
    if (envRow.username !== config.adminUser) patch.username = config.adminUser;
    if (!(await verifyPassword(config.adminPassword, envRow.passwordHash))) patch.passwordHash = hash;
    if (envRow.role !== "admin") patch.role = "admin";
    if (envRow.disabled) patch.disabled = false;
    if (Object.keys(patch).length) {
      // 改名冲突时拒绝启动,绝不删除已有账户(旧实现会 delete 同名用户,)
      if (patch.username) {
        const [clash] = await db.select({ id: users.id }).from(users).where(eq(users.username, patch.username)).limit(1);
        if (clash && clash.id !== envRow.id) {
          throw new Error(
            `ADMIN_USER=${patch.username} 已被另一个账户占用。请改用其它用户名,或先删除/改名该账户后再启动。`,
          );
        }
      }
      await db.update(users).set(patch).where(eq(users.id, envRow.id));
      if (patch.passwordHash) await forgetAllDevices(envRow.id);
    }
  } else {
    const [same] = await db.select().from(users).where(eq(users.username, config.adminUser)).limit(1);
    if (same) {
      // 不再静默接管同名账户(会覆盖其密码并提权为 admin):与「改名撞名拒绝启动」保持一致
      throw new Error(
        `ADMIN_USER=${config.adminUser} 与已有的非 env 账户同名,拒绝接管(会覆盖其密码并提升为 admin)。请改用其它 ADMIN_USER,或先删除/改名该账户后再启动。`,
      );
    } else {
      await db.insert(users).values({ id: randomUUID(), username: config.adminUser, passwordHash: hash, role: "admin", source: "env" });
    }
  }
  invalidateUserCache();
}

/* ---------- 登录失败限流(内存,IP + 用户名双维度) ---------- */

const FAIL_WINDOW_MS = 10 * 60_000;
const FAIL_MAX_IP = 10;
const FAIL_MAX_USER = 20;
const FAIL_MAP_MAX = 10_000;

const fails = new Map<string, { n: number; first: number }>();
const userFails = new Map<string, { n: number; first: number }>();

function bump(map: Map<string, { n: number; first: number }>, key: string, max: number) {
  const f = map.get(key);
  if (!f || Date.now() - f.first > FAIL_WINDOW_MS) {
    if (map.size >= FAIL_MAP_MAX) {
      const oldest = map.keys().next();
      if (!oldest.done) map.delete(oldest.value);
    }
    map.set(key, { n: 1, first: Date.now() });
  } else {
    f.n += 1;
    if (f.n > max * 4) f.first = Date.now(); // 长期攻击时滚动窗口,避免条目永不过期
  }
}

/** 曾成功登录过的 (用户名, IP) 组合;仅用于在账户被刷失败计数时放行真实用户(进程内存,重启清空) */
const trustedSources = new Map<string, number>();
/** B2:信任期缩到 1 天;改密码 / 强制下线(bumpTokenVersion)时清掉该用户名的全部记录 */
const TRUSTED_TTL_MS = 86_400_000;
/** (用户名, IP) 组合失败桶:成功只清这一个桶;组合桶自身超限则不再享受「信任来源」放行(S1) */
const comboFails = new Map<string, { n: number; first: number }>();
const FAIL_MAX_COMBO = 10;
function trustKey(username: string, ip: string) {
  return `${username.toLowerCase()}\u0000${ip}`;
}
function markTrustedSource(username: string, ip: string) {
  lruSet(trustedSources, trustKey(username, ip), Date.now(), 5000);
}
function isTrustedSource(username: string, ip: string): boolean {
  const k = trustKey(username, ip);
  const at = lruGet(trustedSources, k);
  if (!at || Date.now() - at >= TRUSTED_TTL_MS) return false;
  const c = comboFails.get(k);
  return !(c && Date.now() - c.first <= FAIL_WINDOW_MS && c.n >= FAIL_MAX_COMBO);
}

/** 清掉某用户名的全部信任来源与失败桶(改密码 / 强制下线 / 删号时调用) */
export function forgetTrustedSources(username: string) {
  const prefix = `${username.toLowerCase()}\u0000`;
  for (const k of [...trustedSources.keys()]) if (k.startsWith(prefix)) trustedSources.delete(k);
  for (const k of [...comboFails.keys()]) if (k.startsWith(prefix)) comboFails.delete(k);
}

/** 失败响应统一加 150~400ms 抖动延迟,避免用响应时间区分「用户不存在」与「密码错误」(S1) */
async function failDelay() {
  await new Promise((r) => setTimeout(r, 150 + Math.floor(Math.random() * 250)));
}

export function checkLoginRate(ip: string) {
  const f = fails.get(ip);
  if (f && Date.now() - f.first > FAIL_WINDOW_MS) fails.delete(ip);
  const cur = fails.get(ip);
  if (cur && cur.n >= FAIL_MAX_IP) throw E.tooMany("登录失败次数过多,请 10 分钟后再试", 600);
}

export function checkUserRate(username: string) {
  const key = username.toLowerCase();
  const f = userFails.get(key);
  if (f && Date.now() - f.first > FAIL_WINDOW_MS) userFails.delete(key);
  const cur = userFails.get(key);
  if (cur && cur.n >= FAIL_MAX_USER) throw E.tooMany("该账户失败次数过多,请稍后再试", 600);
}

export function recordLoginFailure(ip: string, username?: string) {
  bump(fails, ip, FAIL_MAX_IP);
  if (username) {
    bump(userFails, username.toLowerCase(), FAIL_MAX_USER);
    bump(comboFails, trustKey(username, ip), FAIL_MAX_COMBO);
  }
}

/**
 * 登录成功只清 (用户名, IP) 组合桶与该用户名桶(证明了持有该账户密码);
 * 跨账户的 IP 桶只随窗口自然衰减,否则攻击者拿任意一个有效账户成功一次就能把 IP 限流清零(B1)。
 */
export function clearLoginFailures(ip: string, username?: string) {
  if (!username) return;
  userFails.delete(username.toLowerCase());
  comboFails.delete(trustKey(username, ip));
}
