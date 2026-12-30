// SPDX-License-Identifier: MIT
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, desc, eq, gt, inArray, isNull, like, lt } from "drizzle-orm";
import { db } from "@/db";
import { banners, devices, sessions, users } from "@/db/schema";
import { uaLabel } from "@/lib/ua";
import { audit } from "./audit";
import { config } from "./config";
import { revokeSessionsOfDevice } from "./sessions";

/**
 * 设备识别与「新设备登录」告警(project.md §6.20)。
 *
 *  - 首次登录成功时服务端生成 256 位随机令牌写入长期 HttpOnly Cookie,库里只存其 SHA-256;
 *    识别只看令牌,与 IP / UA 无关(换 VPN 节点、浏览器升级都不会误报)。
 *  - 安全告警横幅只对「比该新设备更早受信任」的会话可见、可确认:用盗来的密码登录的设备看不到也关不掉自己的告警。
 *  - 同理,只能移除不比自己更早受信任的设备。
 */
export const DEVICE_COOKIE = "pgs_device";
/** Chrome 等浏览器把 Cookie 有效期上限定为 400 天;每次登录续期 */
const DEVICE_MAX_AGE = 400 * 86400;
const MAX_DEVICES = 50;
const SEC_PREFIX = "sec:";

export function readDeviceToken(req: Request): string | null {
  const m = /(?:^|;\s*)pgs_device=([A-Za-z0-9_-]{43})(?:;|$)/.exec(req.headers.get("cookie") ?? "");
  return m ? m[1] : null;
}

export function deviceCookie(token: string): string {
  return `${DEVICE_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${DEVICE_MAX_AGE}${config.cookieSecure ? "; Secure" : ""}`;
}

const sha = (v: string) => createHash("sha256").update(v).digest("hex");

/** 告警横幅的 dedupeKey:`sec:<新设备首次出现毫秒,定宽>:<设备 id>`,字符串比较即时间比较(PG / SQLite 通用) */
export const securityKey = (since: number, deviceId: string) => `${SEC_PREFIX}${String(since).padStart(16, "0")}:${deviceId}`;
export const securityFloor = (observerSince: number) => `${SEC_PREFIX}${String(observerSince).padStart(16, "0")}:~`;
const NOBODY = 9_999_999_999_999_999;

/** 当前会话「从何时起受信任」:会话所绑设备的首次出现时间;无会话(Basic / 旧令牌)视为最新,看不到任何安全告警 */
export async function observerSince(userId: string, sid?: string): Promise<number> {
  if (!sid) return NOBODY;
  const [s] = await db.select().from(sessions).where(and(eq(sessions.id, sid), eq(sessions.userId, userId))).limit(1);
  if (!s) return NOBODY;
  if (s.deviceId) {
    const [d] = await db.select({ at: devices.createdAt }).from(devices).where(and(eq(devices.id, s.deviceId), eq(devices.userId, userId))).limit(1);
    if (d) return d.at.getTime();
  }
  return s.createdAt.getTime();
}

async function findDevice(userId: string, tokenHash: string) {
  const [row] = await db.select().from(devices).where(and(eq(devices.userId, userId), eq(devices.tokenHash, tokenHash))).limit(1);
  return row;
}

async function pruneDevices(userId: string, keepId: string) {
  await db.delete(devices).where(and(eq(devices.userId, userId), lt(devices.lastSeenAt, new Date(Date.now() - DEVICE_MAX_AGE * 1000))));
  const rows = await db.select({ id: devices.id }).from(devices).where(eq(devices.userId, userId)).orderBy(desc(devices.createdAt));
  if (rows.length <= MAX_DEVICES) return;
  // 超额时淘汰「最新注册」的(刷 Cookie 批量登录产生的),保护长期受信任的老设备
  const drop = rows.filter((r) => r.id !== keepId).slice(0, rows.length - MAX_DEVICES).map((r) => r.id);
  await db.delete(devices).where(inArray(devices.id, drop));
}

async function hasHistory(userId: string): Promise<boolean> {
  const [d] = await db.select({ id: devices.id }).from(devices).where(eq(devices.userId, userId)).limit(1);
  if (d) return true;
  const [u] = await db.select({ at: users.lastLoginAt }).from(users).where(eq(users.id, userId)).limit(1);
  return !!u?.at;
}

async function raiseAlert(userId: string, username: string, deviceId: string, at: Date, ua: string, ip: string, via: string, requestId: string) {
  const ipText = ip.startsWith("noip:") ? "IP 未知" : `IP ${ip}`;
  const when = new Intl.DateTimeFormat("zh-CN", { timeZone: process.env.TZ || "Asia/Shanghai", dateStyle: "medium", timeStyle: "medium", hour12: false }).format(at);
  await db.insert(banners).values({
    id: randomBytes(10).toString("hex"),
    userId,
    kind: "error",
    title: `新设备登录了账户 ${username}`,
    body: `${uaLabel(ua)} · ${ipText} · ${when}${via}\n如果不是你本人:请立即修改密码,并到「设置 → 站点管理 → 其他设置」移除该设备。`,
    link: "/settings#site/prefs",
    dedupeKey: securityKey(at.getTime(), deviceId),
    createdAt: at,
  });
  audit({ actor: username, ip, action: "auth.new_device", target: deviceId, result: "ok", requestId });
}

export interface Identified {
  deviceId: string;
  token: string;
  isNew: boolean;
}

/**
 * 识别(或登记)发起请求的浏览器。alert=true(密码登录)时,陌生设备且账户此前已登录过 → 发告警。
 * since 用于把升级前已存在的会话静默绑定为设备(保留其原始时间,不告警)。
 */
export async function identifyDevice(user: { id: string; username: string }, req: Request, ip: string, opts: { alert: boolean; since?: Date; requestId?: string }): Promise<Identified> {
  const ua = (req.headers.get("user-agent") ?? "").slice(0, 300);
  const now = new Date();
  let token = readDeviceToken(req);
  if (token) {
    const known = await findDevice(user.id, sha(token));
    if (known) {
      await db.update(devices).set({ lastSeenAt: now, lastIp: ip.slice(0, 80), ua }).where(eq(devices.id, known.id));
      return { deviceId: known.id, token, isNew: false };
    }
    // 只沿用本站确实签发过的令牌(同一浏览器登录第二个账户);其它一律换新,客户端不能自选令牌
    const [other] = await db.select({ id: devices.id }).from(devices).where(eq(devices.tokenHash, sha(token))).limit(1);
    if (!other) token = null;
  }
  token ??= randomBytes(32).toString("base64url");
  const history = opts.alert && (await hasHistory(user.id));
  const id = randomUUID();
  const createdAt = opts.since ?? now;
  await db
    .insert(devices)
    .values({ id, userId: user.id, tokenHash: sha(token), ua, firstIp: ip.slice(0, 80), lastIp: ip.slice(0, 80), createdAt, lastSeenAt: now })
    .onConflictDoNothing();
  const row = await findDevice(user.id, sha(token));
  const deviceId = row?.id ?? id;
  if (deviceId !== id) return { deviceId, token, isNew: false }; // 并发登录:另一个请求已登记
  await pruneDevices(user.id, id);
  if (history) await raiseAlert(user.id, user.username, id, createdAt, ua, ip, "", opts.requestId ?? "");
  return { deviceId, token, isNew: true };
}

/* ---------- Basic 直连 ---------- */

const g = globalThis as typeof globalThis & { __pgsBasicClients?: Set<string> };
const basicSeen = (g.__pgsBasicClients ??= new Set<string>());

/**
 * 用账号密码直接调接口(Basic)不会经过登录、也没有 Cookie,否则就是绕过告警的后门。
 * 按客户端程序(去掉版本号的 UA)记一次:首次出现的新程序告警;与 IP 无关。
 */
export async function noteBasicClient(user: { id: string; username: string }, req: Request, ip: string): Promise<void> {
  const ua = (req.headers.get("user-agent") ?? "").slice(0, 300);
  const hash = sha(`basic:${ua.replace(/\/[\d.]+/g, "")}`);
  const key = `${user.id}:${hash}`;
  if (basicSeen.has(key)) return;
  if (basicSeen.size > 2000) basicSeen.clear();
  basicSeen.add(key);
  if (await findDevice(user.id, hash)) return;
  const history = await hasHistory(user.id);
  const id = randomUUID();
  const now = new Date();
  await db
    .insert(devices)
    .values({ id, userId: user.id, tokenHash: hash, name: "接口直连(Basic)", ua, firstIp: ip.slice(0, 80), lastIp: ip.slice(0, 80), createdAt: now, lastSeenAt: now })
    .onConflictDoNothing();
  if ((await findDevice(user.id, hash))?.id !== id) return;
  await pruneDevices(user.id, id);
  if (history) await raiseAlert(user.id, user.username, id, now, ua, ip, "(账号密码直接调用接口)", "");
}

/* ---------- 管理 ---------- */

export async function listDevices(userId: string, sid?: string) {
  const since = await observerSince(userId, sid);
  const rows = await db.select().from(devices).where(eq(devices.userId, userId)).orderBy(desc(devices.lastSeenAt));
  const live = (await db.select().from(sessions).where(and(eq(sessions.userId, userId), gt(sessions.expiresAt, new Date())))) as Array<typeof sessions.$inferSelect>;
  const current = live.find((s) => s.id === sid)?.deviceId;
  return rows.map((d) => ({
    id: d.id,
    name: d.name,
    ua: d.ua,
    firstIp: d.firstIp,
    lastIp: d.lastIp,
    createdAt: d.createdAt,
    lastSeenAt: d.lastSeenAt,
    current: d.id === current,
    sessions: live.filter((s) => s.deviceId === d.id).length,
    removable: d.id !== current && d.createdAt.getTime() >= since,
  }));
}

export async function renameDevice(userId: string, id: string, name: string): Promise<boolean> {
  const r = await db.update(devices).set({ name: name.slice(0, 60) }).where(and(eq(devices.id, id), eq(devices.userId, userId))).returning({ id: devices.id });
  return r.length > 0;
}

async function dropDevices(userId: string, ids: string[]) {
  for (const id of ids) {
    await revokeSessionsOfDevice(userId, id);
    await db.update(banners).set({ ackedAt: new Date() }).where(and(eq(banners.userId, userId), like(banners.dedupeKey, `${SEC_PREFIX}%:${id}`), isNull(banners.ackedAt)));
    await db.delete(devices).where(and(eq(devices.id, id), eq(devices.userId, userId)));
  }
  basicSeen.clear();
}

/** 移除设备:下线其全部会话并取消信任。返回 false=不存在;"older"=比当前会话更早受信任,拒绝 */
export async function removeDevice(userId: string, id: string, sid?: string): Promise<boolean | "older"> {
  const [d] = await db.select().from(devices).where(and(eq(devices.id, id), eq(devices.userId, userId))).limit(1);
  if (!d) return false;
  if (d.createdAt.getTime() < (await observerSince(userId, sid))) return "older";
  await dropDevices(userId, [id]);
  return true;
}

/** 用户改密码 / 退出所有设备:取消比当前设备更新的设备的信任(可能是攻击者),当前及更早的保留 */
export async function forgetNewerDevices(userId: string, sid?: string): Promise<void> {
  const since = await observerSince(userId, sid);
  const rows = await db.select({ id: devices.id }).from(devices).where(and(eq(devices.userId, userId), gt(devices.createdAt, new Date(Math.min(since, 8.6e15)))));
  if (since !== NOBODY) await dropDevices(userId, rows.map((r) => r.id));
}

/** 管理员重置密码 / 删除账户:全部取消信任 */
export async function forgetAllDevices(userId: string): Promise<void> {
  await db.delete(devices).where(eq(devices.userId, userId));
  basicSeen.clear();
}
