// SPDX-License-Identifier: MIT
import { randomUUID } from "node:crypto";
import { and, desc, eq, lt } from "drizzle-orm";
import { db } from "@/db";
import { sessions } from "@/db/schema";
import { config } from "./config";

/**
 * 登录会话(S6):设备列表、单独踢下线、滑动续期。
 * 只有带 sid 的令牌受会话表约束;升级前签发的旧令牌(无 sid)仍按 tokenVersion 判定。
 */
const CACHE_MS = 15_000;
const TOUCH_MS = 5 * 60_000;
const cache = new Map<string, { ok: boolean; at: number; seen: number }>();

export async function createSession(userId: string, ua: string, ip: string, deviceId: string | null = null): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  await db.delete(sessions).where(and(eq(sessions.userId, userId), lt(sessions.expiresAt, now)));
  await db.insert(sessions).values({ id, userId, deviceId, ua: ua.slice(0, 300), ip: ip.slice(0, 80), createdAt: now, lastSeenAt: now, expiresAt: new Date(now.getTime() + config.sessionDays * 86400_000) });
  return id;
}

/** 会话是否仍有效;顺带节流更新最后使用时间 */
export async function sessionAlive(sid: string, userId: string): Promise<boolean> {
  const now = Date.now();
  const hit = cache.get(sid);
  if (hit && now - hit.at < CACHE_MS) return hit.ok;
  const [row] = await db.select().from(sessions).where(eq(sessions.id, sid)).limit(1);
  const ok = !!row && row.userId === userId && row.expiresAt.getTime() > now;
  if (cache.size > 2000) cache.clear();
  cache.set(sid, { ok, at: now, seen: hit?.seen ?? 0 });
  if (ok && now - row.lastSeenAt.getTime() > TOUCH_MS) {
    await db.update(sessions).set({ lastSeenAt: new Date(now) }).where(eq(sessions.id, sid));
  }
  return ok;
}

export async function extendSession(sid: string): Promise<void> {
  await db.update(sessions).set({ expiresAt: new Date(Date.now() + config.sessionDays * 86400_000), lastSeenAt: new Date() }).where(eq(sessions.id, sid));
}

export async function listSessions(userId: string, currentSid?: string) {
  const rows = await db.select().from(sessions).where(eq(sessions.userId, userId)).orderBy(desc(sessions.lastSeenAt)).limit(100);
  return rows
    .filter((r) => r.expiresAt.getTime() > Date.now())
    .map((r) => ({ id: r.id, ua: r.ua, ip: r.ip, createdAt: r.createdAt, lastSeenAt: r.lastSeenAt, current: r.id === currentSid }));
}

export async function revokeSession(userId: string, sid: string): Promise<boolean> {
  const r = await db.delete(sessions).where(and(eq(sessions.id, sid), eq(sessions.userId, userId))).returning({ id: sessions.id });
  cache.delete(sid);
  return r.length > 0;
}

export async function revokeAllSessions(userId: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.userId, userId));
  cache.clear();
}

/** 下线某台设备上的全部会话 */
export async function revokeSessionsOfDevice(userId: string, deviceId: string): Promise<void> {
  await db.delete(sessions).where(and(eq(sessions.userId, userId), eq(sessions.deviceId, deviceId)));
  cache.clear();
}

/** 升级前的会话(没有 deviceId)返回其创建时间,否则 null */
export async function unboundSince(sid: string): Promise<Date | null> {
  const [row] = await db.select({ d: sessions.deviceId, at: sessions.createdAt }).from(sessions).where(eq(sessions.id, sid)).limit(1);
  return row && !row.d ? row.at : null;
}

export async function bindSessionDevice(sid: string, deviceId: string): Promise<void> {
  await db.update(sessions).set({ deviceId }).where(eq(sessions.id, sid));
}
