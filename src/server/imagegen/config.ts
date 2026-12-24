// SPDX-License-Identifier: MIT
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { settings } from "@/db/schema";
import type { ImageGenConfigDto } from "@/lib/imagegen";
import { openSecret, sealSecret } from "../archive/jobs";
import { E } from "../http";

/** 生图接口配置,存 pgs_settings 的 key="imagegen";API Key 以 AES-GCM 加密保存,任何接口都不回传明文。 */

interface Stored {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  timeoutSec?: number;
}

export interface ImageGenConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutSec: number;
}

const KEY = "imagegen";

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

async function stored(): Promise<Stored> {
  const [row] = await db.select().from(settings).where(eq(settings.key, KEY)).limit(1);
  return (row?.value as Stored | undefined) ?? {};
}

export async function getConfig(): Promise<ImageGenConfig> {
  const s = await stored();
  return { baseUrl: s.baseUrl ?? "", apiKey: openSecret(s.apiKey) ?? "", model: s.model ?? "", timeoutSec: s.timeoutSec ?? 600 };
}

export async function publicConfig(): Promise<ImageGenConfigDto> {
  const c = await getConfig();
  return { baseUrl: c.baseUrl, model: c.model, timeoutSec: c.timeoutSec, hasKey: !!c.apiKey, keyHint: c.apiKey ? `••••${c.apiKey.slice(-4)}` : "" };
}

export async function saveConfig(patch: Record<string, unknown>): Promise<ImageGenConfigDto> {
  const next: Stored = { ...(await stored()) };
  if (typeof patch.baseUrl === "string") {
    const url = normalizeBaseUrl(patch.baseUrl);
    // 换了服务器地址却没重新填 Key:清掉旧 Key,避免把它发给另一台服务器
    if (next.baseUrl && url && new URL(url).origin !== new URL(next.baseUrl).origin) delete next.apiKey;
    next.baseUrl = url;
  }
  if (typeof patch.apiKey === "string" && patch.apiKey.trim()) {
    const k = patch.apiKey.trim();
    if (k.length > 500 || !/^[\x21-\x7e]+$/.test(k)) throw E.badRequest("API Key 含有非法字符");
    next.apiKey = sealSecret(k);
  }
  if (patch.clearKey === true) delete next.apiKey;
  if (typeof patch.model === "string") next.model = patch.model.trim().slice(0, 200);
  if (patch.timeoutSec !== undefined) next.timeoutSec = Math.min(1800, Math.max(30, Math.floor(Number(patch.timeoutSec)) || 600));
  await db
    .insert(settings)
    .values({ key: KEY, value: next, updatedAt: new Date() })
    .onConflictDoUpdate({ target: settings.key, set: { value: next, updatedAt: new Date() } });
  return publicConfig();
}
