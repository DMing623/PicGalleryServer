// SPDX-License-Identifier: MIT
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { settings } from "@/db/schema";
import { REF_MB, type ImageGenConfigDto } from "@/lib/imagegen";
import { openSecret, sealSecret } from "../archive/jobs";
import type { AuthUser } from "../auth";
import { E } from "../http";

/** 生图接口配置,存 pgs_settings 的 key="imagegen";API Key 以 AES-GCM 加密保存,任何接口都不回传明文。 */

interface StoredProfile {
  id: string;
  name: string;
  baseUrl: string;
  /** AES-GCM 密文 */
  apiKey?: string;
  /** 手动填写的模型名(可多个);为空时点「模型列表」统一向接口请求 */
  models?: string[];
}

interface Stored {
  profiles?: StoredProfile[];
  activeId?: string;
  model?: string;
  timeoutSec?: number;
  refMaxMB?: number;
  /** 旧版单配置字段:首次读取时迁移为名为「默认」的配置 */
  baseUrl?: string;
  apiKey?: string;
}

/** 供 client.ts 使用的「单次请求配置」(已解出 Key) */
export interface ImageGenConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutSec: number;
}

export interface ProfileFull {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  models: string[];
}

/** 旧版全局配置的 key;v1.6.19 起每个账户使用 `imagegen:<用户 id>`,旧配置由第一位读取它的管理员认领 */
const LEGACY_KEY = "imagegen";
const keyOf = (u: AuthUser) => `${LEGACY_KEY}:${u.id}`;
const MAX_PROFILES = 20;

/** 只接受 http/https;没有路径时补 /v1;容忍用户把完整接口地址粘进来 */
export function normalizeBaseUrl(raw: string): string {
  const s = raw.trim();
  if (!s) return "";
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw E.badRequest("接口地址格式无效(应以 http:// 或 https:// 开头)");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw E.badRequest("接口地址只支持 http / https");
  if (u.username || u.password) throw E.badRequest("接口地址中不要携带账号密码");
  let p = u.pathname.replace(/\/+$/, "").replace(/\/(images\/(generations|edits)|models|chat\/completions)$/, "");
  if (!p) p = "/v1";
  return `${u.origin}${p}`;
}

async function stored(user: AuthUser): Promise<Stored> {
  let [row] = await db.select().from(settings).where(eq(settings.key, keyOf(user))).limit(1);
  if (!row && user.role === "admin") {
    // 旧版全局配置:第一位管理员读取时认领(复制到自己名下并在旧行上打标记),其他账户永远看不到
    const [old] = await db.select().from(settings).where(eq(settings.key, LEGACY_KEY)).limit(1);
    const ov = old?.value as (Stored & { claimedBy?: string }) | undefined;
    if (old && ov && (!ov.claimedBy || ov.claimedBy === user.id)) {
      const { claimedBy: _c, ...copy } = ov;
      void _c;
      await db.insert(settings).values({ key: keyOf(user), value: copy, updatedAt: new Date() }).onConflictDoNothing();
      await db.update(settings).set({ value: { ...ov, claimedBy: user.id } }).where(eq(settings.key, LEGACY_KEY));
      [row] = await db.select().from(settings).where(eq(settings.key, keyOf(user))).limit(1);
    }
  }
  const s = { ...((row?.value as Stored | undefined) ?? {}) };
  if (!s.profiles) {
    s.profiles = s.baseUrl ? [{ id: "default", name: "默认", baseUrl: s.baseUrl, apiKey: s.apiKey, models: [] }] : [];
    s.activeId = s.profiles[0]?.id;
    delete s.baseUrl;
    delete s.apiKey;
  }
  return s;
}

async function persist(user: AuthUser, next: Stored): Promise<void> {
  await db
    .insert(settings)
    .values({ key: keyOf(user), value: next, updatedAt: new Date() })
    .onConflictDoUpdate({ target: settings.key, set: { value: next, updatedAt: new Date() } });
}

const full = (p: StoredProfile): ProfileFull => ({ id: p.id, name: p.name, baseUrl: p.baseUrl, apiKey: openSecret(p.apiKey) ?? "", models: p.models ?? [] });

export async function listProfiles(user: AuthUser): Promise<{ profiles: ProfileFull[]; activeId: string; model: string; timeoutSec: number; refMaxMB: number }> {
  const s = await stored(user);
  const profiles = (s.profiles ?? []).map(full);
  const activeId = profiles.find((p) => p.id === s.activeId)?.id ?? profiles[0]?.id ?? "";
  return { profiles, activeId, model: s.model ?? "", timeoutSec: s.timeoutSec ?? 600, refMaxMB: s.refMaxMB ?? REF_MB.default };
}

/** 取某个配置(缺省 = 当前选中的配置)的请求参数;配置不存在时 baseUrl 为空串 */
export async function getConfig(user: AuthUser, profileId?: string): Promise<ImageGenConfig> {
  const l = await listProfiles(user);
  const p = l.profiles.find((x) => x.id === (profileId || l.activeId));
  return { baseUrl: p?.baseUrl ?? "", apiKey: p?.apiKey ?? "", model: l.model, timeoutSec: l.timeoutSec };
}

export async function getProfile(user: AuthUser, id: string): Promise<ProfileFull | null> {
  return (await listProfiles(user)).profiles.find((p) => p.id === id) ?? null;
}

export async function publicConfig(user: AuthUser): Promise<ImageGenConfigDto> {
  const l = await listProfiles(user);
  const act = l.profiles.find((p) => p.id === l.activeId);
  const hint = (k: string) => (k ? `••••${k.slice(-4)}` : "");
  return {
    baseUrl: act?.baseUrl ?? "",
    model: l.model,
    timeoutSec: l.timeoutSec,
    refMaxMB: l.refMaxMB,
    hasKey: !!act?.apiKey,
    keyHint: hint(act?.apiKey ?? ""),
    activeId: l.activeId,
    profiles: l.profiles.map((p) => ({ id: p.id, name: p.name, baseUrl: p.baseUrl, models: p.models, hasKey: !!p.apiKey, keyHint: hint(p.apiKey) })),
  };
}

function cleanModels(v: unknown): string[] {
  const arr = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[\s,;,、]+/) : [];
  return [...new Set(arr.map((x) => String(x).trim().slice(0, 200)).filter(Boolean))].slice(0, 100);
}

function checkKey(raw: string): string {
  const k = raw.trim();
  if (k.length > 500 || !/^[\x21-\x7e]+$/.test(k)) throw E.badRequest("API Key 含有非法字符");
  return k;
}

/** 新增或更新一个配置(body.id 存在且已有 → 更新,否则新增) */
export async function saveProfile(user: AuthUser, body: Record<string, unknown>): Promise<ImageGenConfigDto> {
  const next = await stored(user);
  const list = (next.profiles ??= []);
  const id = typeof body.id === "string" ? body.id : "";
  let p = list.find((x) => x.id === id);
  if (!p) {
    if (list.length >= MAX_PROFILES) throw E.badRequest(`最多保存 ${MAX_PROFILES} 个配置`);
    p = { id: randomBytes(6).toString("hex"), name: "", baseUrl: "", models: [] };
    list.push(p);
  }
  if (typeof body.baseUrl === "string") {
    const url = normalizeBaseUrl(body.baseUrl);
    // 换了服务器地址却没重新填 Key:清掉旧 Key,避免把它发给另一台服务器
    if (p.baseUrl && url && new URL(url).origin !== new URL(p.baseUrl).origin) delete p.apiKey;
    p.baseUrl = url;
  }
  if (!p.baseUrl) throw E.badRequest("请填写接口地址");
  if (typeof body.apiKey === "string" && body.apiKey.trim()) p.apiKey = sealSecret(checkKey(body.apiKey));
  if (body.clearKey === true) delete p.apiKey;
  if (body.models !== undefined) p.models = cleanModels(body.models);
  if (typeof body.name === "string") p.name = body.name.trim().slice(0, 40);
  if (!p.name) p.name = `配置${list.length}`;
  if (!next.activeId || !list.some((x) => x.id === next.activeId) || body.activate === true) next.activeId = p.id;
  await persist(user, next);
  return publicConfig(user);
}

export async function deleteProfile(user: AuthUser, id: string): Promise<ImageGenConfigDto> {
  const next = await stored(user);
  const list = next.profiles ?? [];
  const at = list.findIndex((x) => x.id === id);
  if (at < 0) throw E.notFound("配置不存在");
  list.splice(at, 1);
  if (next.activeId === id) next.activeId = list[0]?.id;
  await persist(user, next);
  return publicConfig(user);
}

/** 兼容旧接口:baseUrl / apiKey / clearKey 作用于当前配置(没有则新建「默认」),model / timeoutSec / activeId 为全局项 */
export async function saveConfig(user: AuthUser, patch: Record<string, unknown>): Promise<ImageGenConfigDto> {
  const hasConn = typeof patch.baseUrl === "string" || (typeof patch.apiKey === "string" && patch.apiKey.trim()) || patch.clearKey === true;
  if (hasConn) {
    const cur = await stored(user);
    const active = (cur.profiles ?? []).find((p) => p.id === cur.activeId) ?? cur.profiles?.[0];
    await saveProfile(user, { id: active?.id, name: active ? undefined : "默认", baseUrl: typeof patch.baseUrl === "string" ? patch.baseUrl : active?.baseUrl, apiKey: patch.apiKey, clearKey: patch.clearKey });
  }
  const next = await stored(user);
  if (typeof patch.activeId === "string" && (next.profiles ?? []).some((p) => p.id === patch.activeId)) next.activeId = patch.activeId;
  if (typeof patch.model === "string") next.model = patch.model.trim().slice(0, 200);
  if (patch.refMaxMB !== undefined) {
    const mb = Number(patch.refMaxMB);
    if (!Number.isFinite(mb) || mb < REF_MB.min || mb > REF_MB.max) throw E.badRequest(`参考图大小上限应在 ${REF_MB.min}–${REF_MB.max} MB 之间`);
    next.refMaxMB = Math.round(mb * 10) / 10;
  }
  if (patch.timeoutSec !== undefined) next.timeoutSec = Math.min(1800, Math.max(30, Math.floor(Number(patch.timeoutSec)) || 600));
  await persist(user, next);
  return publicConfig(user);
}
