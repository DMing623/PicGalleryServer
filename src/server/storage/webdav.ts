// SPDX-License-Identifier: MIT
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { settings } from "@/db/schema";
import { config } from "../config";
import { E } from "../http";
import type { OpenResult, StorageDriver } from "./index";

/**
 * WebDAV 存储(替代原对象存储)。
 *  - 连接信息(服务器 URL / 用户名 / 密码)保存在 pgs_settings(key = "webdav"),密码用会话密钥派生的密钥 AES-256-GCM 加密;
 *  - 存储键(storage_key)= `<挂载 id>/<相对服务器 URL 的路径>`,例如 `w_ab12cd34/travel/japan/a.jpg`;
 *  - 相册的 rootPath 形如 `dav://<挂载 id>/<目录>`,用于区分「相册对应远端哪个目录」。
 * 只依赖 Node 内置 fetch,不引入任何第三方 SDK。
 */

export interface DavCreds {
  url: string;
  username: string;
  password: string;
}

/** 派生文件(缩略图 / 预览图)的存放位置:local = 本机 DATA_DIR;webdav = 同一 WebDAV 服务器上的某个文件夹 */
export interface DavDerivedOpts {
  derived: "local" | "webdav";
  /** 相对服务器根的目录(derived=webdav 时有效),默认 `.pgs-cache`;以 . 开头的目录扫描时自动忽略 */
  derivedDir: string;
}

export const DEFAULT_DERIVED_DIR = ".pgs-cache";

interface StoredMount {
  id: string;
  url: string;
  username: string;
  /** iv.tag.data(base64url) */
  pass: string;
  createdAt: string;
  derived?: "local" | "webdav";
  derivedDir?: string;
}

export function cleanDerivedOpts(raw: Partial<DavDerivedOpts> | null | undefined): DavDerivedOpts {
  const mode = raw?.derived === "webdav" ? "webdav" : "local";
  const dir = cleanRel(typeof raw?.derivedDir === "string" ? raw.derivedDir : "") || DEFAULT_DERIVED_DIR;
  if (dir.length > 200) throw E.badRequest("派生文件目录过长");
  return { derived: mode, derivedDir: dir };
}

export interface DavEntry {
  /** 相对挂载 URL 的路径(无首尾斜杠,根为空串) */
  path: string;
  name: string;
  isDir: boolean;
  size: number;
  mtimeMs: number;
}

const DAV_TIMEOUT_MS = 30_000;
const SETTINGS_KEY = "webdav";

/* ---------- 凭据加解密与挂载登记 ---------- */

function cryptoKey(): Buffer {
  return createHash("sha256").update(`pgs-webdav:${config.sessionSecret}`).digest();
}

function encryptPass(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", cryptoKey(), iv);
  const data = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return [iv, c.getAuthTag(), data].map((b) => b.toString("base64url")).join(".");
}

function decryptPass(enc: string): string {
  const [iv, tag, data] = enc.split(".").map((s) => Buffer.from(s, "base64url"));
  const d = createDecipheriv("aes-256-gcm", cryptoKey(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString("utf8");
}

const holder = globalThis as typeof globalThis & { __pgsDavMounts?: { at: number; list: StoredMount[] } };

async function loadMounts(): Promise<StoredMount[]> {
  const c = holder.__pgsDavMounts;
  if (c && Date.now() - c.at < 3000) return c.list;
  const [row] = await db.select().from(settings).where(eq(settings.key, SETTINGS_KEY)).limit(1);
  const list = ((row?.value as { mounts?: StoredMount[] } | undefined)?.mounts ?? []).filter((m) => m && m.id && m.url);
  holder.__pgsDavMounts = { at: Date.now(), list };
  return list;
}

async function saveMounts(list: StoredMount[]) {
  const value = { mounts: list };
  await db
    .insert(settings)
    .values({ key: SETTINGS_KEY, value, updatedAt: new Date() })
    .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: new Date() } });
  holder.__pgsDavMounts = { at: Date.now(), list };
}

/** 规范化服务器 URL:必须是 http(s),去掉查询串/片段/内嵌凭据与末尾斜杠 */
export function normalizeDavUrl(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) throw E.badRequest("请填写 WebDAV 地址");
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw E.badRequest("WebDAV 地址格式不正确(应形如 https://dav.example.com/path)");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw E.badRequest("WebDAV 地址必须以 http:// 或 https:// 开头");
  u.search = "";
  u.hash = "";
  u.username = "";
  u.password = "";
  return u.toString().replace(/\/+$/, "");
}

/** 登记(或复用同地址+同用户名的)挂载连接,返回挂载 id;密码有变化时更新 */
export async function registerMount(c: DavCreds, opts?: Partial<DavDerivedOpts>): Promise<string> {
  const url = normalizeDavUrl(c.url);
  const list = [...(await loadMounts())];
  const hit = list.find((m) => m.url === url && m.username === c.username);
  const o = opts ? cleanDerivedOpts(opts) : null;
  if (hit) {
    hit.pass = encryptPass(c.password);
    if (o) Object.assign(hit, o);
    await saveMounts(list);
    return hit.id;
  }
  const id = `w_${randomBytes(4).toString("hex")}`;
  list.push({ id, url, username: c.username, pass: encryptPass(c.password), createdAt: new Date().toISOString(), ...(o ?? {}) });
  await saveMounts(list);
  return id;
}

export async function getMount(id: string): Promise<(DavCreds & { id: string }) | null> {
  const m = (await loadMounts()).find((x) => x.id === id);
  if (!m) return null;
  try {
    return { id: m.id, url: m.url, username: m.username, password: decryptPass(m.pass) };
  } catch {
    return null;
  }
}

export async function getMountOpts(id: string): Promise<DavDerivedOpts> {
  const m = (await loadMounts()).find((x) => x.id === id);
  return cleanDerivedOpts({ derived: m?.derived, derivedDir: m?.derivedDir });
}

/** 修改某连接的派生文件存放位置(只影响之后生成的派生文件) */
export async function setMountOpts(id: string, opts: Partial<DavDerivedOpts>): Promise<DavDerivedOpts> {
  const list = [...(await loadMounts())];
  const m = list.find((x) => x.id === id);
  if (!m) throw E.notFound("WebDAV 连接不存在");
  const o = cleanDerivedOpts({ derived: opts.derived ?? m.derived, derivedDir: opts.derivedDir ?? m.derivedDir });
  Object.assign(m, o);
  await saveMounts(list);
  return o;
}

/** 已登记的连接(不含密码) */
export async function listMounts(): Promise<Array<{ id: string; url: string; username: string; createdAt: string } & DavDerivedOpts>> {
  return (await loadMounts()).map((m) => ({ id: m.id, url: m.url, username: m.username, createdAt: m.createdAt, ...cleanDerivedOpts({ derived: m.derived, derivedDir: m.derivedDir }) }));
}

/** 没有任何相册再引用某连接时清理其登记(删除相册后调用) */
export async function dropMountIfUnused(id: string, stillUsed: boolean) {
  if (stillUsed) return;
  const list = await loadMounts();
  const next = list.filter((m) => m.id !== id);
  if (next.length !== list.length) await saveMounts(next);
}

/* ---------- 键 / 路径 ---------- */

export function cleanRel(rel: string): string {
  return rel.split("/").filter((s) => s && s !== "." && s !== "..").join("/");
}

export function splitKey(key: string): { mountId: string; rel: string } {
  const i = key.indexOf("/");
  return i < 0 ? { mountId: key, rel: "" } : { mountId: key.slice(0, i), rel: cleanRel(key.slice(i + 1)) };
}

export function davRootPath(mountId: string, rel: string): string {
  return `dav://${mountId}/${cleanRel(rel)}`.replace(/\/+$/, "");
}

export function parseDavRoot(rootPath: string | null | undefined): { mountId: string; rel: string } | null {
  if (!rootPath || !rootPath.startsWith("dav://")) return null;
  const { mountId, rel } = splitKey(rootPath.slice(6));
  return mountId ? { mountId, rel } : null;
}

function encodePath(rel: string): string {
  return cleanRel(rel).split("/").filter(Boolean).map(encodeURIComponent).join("/");
}

function authHeader(c: DavCreds): Record<string, string> {
  if (!c.username && !c.password) return {};
  return { authorization: `Basic ${Buffer.from(`${c.username}:${c.password}`, "utf8").toString("base64")}` };
}

function target(c: DavCreds, rel: string, isDir = false): string {
  const base = c.url.replace(/\/+$/, "");
  const p = encodePath(rel);
  return p ? `${base}/${p}${isDir ? "/" : ""}` : `${base}/`;
}

/**
 * 是否允许把 Basic 凭据带到 url(start 是本次请求的起始地址):
 *  - 同源(协议+主机+端口一致)→ 允许;
 *  - 仅允许「升级」:起始是 http、目标是同主机的 https(80→443 换端口属正常);
 *  - https→http 降级、同协议换端口(同主机另一端口上可能是别的服务)一律不带凭据,避免被 MITM / 其它服务截获口令。
 */
function credsAllowed(url: string, start: string): boolean {
  const u = new URL(url);
  const s = new URL(start);
  if (u.hostname !== s.hostname) return false;
  if (u.origin === s.origin) return true;
  return s.protocol === "http:" && u.protocol === "https:";
}

const dav = { inflight: 0, lastError: null as null | { at: string; message: string } };
/** 进行中的请求数与最近一次连接错误(P6,/status 展示) */
export function davStatus() {
  return { inflight: dav.inflight, lastError: dav.lastError };
}

async function davFetch(c: DavCreds, rel: string, init: RequestInit & { dir?: boolean; timeoutMs?: number } = {}): Promise<Response> {
  const { dir, timeoutMs, ...rest } = init;
  dav.inflight++;
  try {
    const start = target(c, rel, dir);
    let url = start;
    // 手动跟随重定向:http→https(或换端口)时 fetch 会因「跨源」丢掉 Authorization 导致 401;
    // 这里在主机名不变时保留凭据。带请求体的流式上传无法重放,不跟随(请把挂载地址改成最终地址)。
    const canFollow = rest.body == null;
    for (let hop = 0; ; hop++) {
      const res = await fetch(url, {
        ...rest,
        redirect: canFollow ? "manual" : "follow",
        headers: { ...(credsAllowed(url, start) ? authHeader(c) : {}), ...(rest.headers as Record<string, string> | undefined) },
        signal: rest.signal ?? AbortSignal.timeout(timeoutMs ?? DAV_TIMEOUT_MS),
      });
      const loc = res.headers.get("location");
      if (canFollow && res.status >= 300 && res.status < 400 && loc && hop < 5) {
        await res.body?.cancel().catch(() => undefined);
        url = new URL(loc, url).toString();
        continue;
      }
      return res;
    }
  } catch (e) {
    const err = e as Error & { cause?: { code?: string; message?: string } };
    const reason = err.cause?.code || err.cause?.message || err.message;
    dav.lastError = { at: new Date().toISOString(), message: String(reason).slice(0, 200) };
    throw E.badRequest(`无法连接 WebDAV 服务器:${reason}`, "webdav_unreachable");
  } finally {
    dav.inflight--;
  }
}

/**
 * 挂载 / 浏览前先探测「真正可用的地址」:
 *  - 用户填 http 但服务器强制跳转 https(或相反)→ 采用跳转后的协议与端口;
 *  - 连接失败(如在 https 端口上走 http,TLS 握手失败)→ 自动换另一种协议再试一次。
 * 返回最终地址与一条给用户看的说明(未调整时为空)。
 */
export async function resolveDavUrl(c: DavCreds): Promise<{ url: string; note: string }> {
  const first = normalizeDavUrl(c.url);
  const probe = async (base: string, outer?: AbortSignal): Promise<{ status: number; final: URL }> => {
    let cur = `${base}/`;
    for (let hop = 0; hop < 6; hop++) {
      const res = await fetch(cur, {
        method: "PROPFIND",
        redirect: "manual",
        headers: { depth: "0", ...(credsAllowed(cur, base) ? authHeader(c) : {}) },
        signal: outer ? AbortSignal.any([outer, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
      });
      await res.body?.cancel().catch(() => undefined);
      const loc = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && loc) {
        cur = new URL(loc, cur).toString();
        continue;
      }
      return { status: res.status, final: new URL(cur) };
    }
    throw new Error("重定向次数过多");
  };
  const adopt = (base: string, final: URL): string => {
    const b = new URL(base);
    // 只采用协议 / 主机 / 端口的变化;路径被改写成别的位置(如登录页)时保留原路径
    const same = final.pathname.replace(/\/+$/, "") === b.pathname.replace(/\/+$/, "");
    b.protocol = final.protocol;
    b.host = final.host;
    if (same) b.pathname = final.pathname;
    return b.toString().replace(/\/+$/, "");
  };
  const alt = new URL(first);
  alt.protocol = alt.protocol === "https:" ? "http:" : "https:";
  const altUrl = alt.toString().replace(/\/+$/, "");
  const fail = (e: unknown): never => {
    const err = e as Error & { cause?: { code?: string; message?: string } };
    throw E.badRequest(`无法连接 WebDAV 服务器:${err.cause?.code || err.cause?.message || err.message}(已同时尝试 http 与 https)`, "webdav_unreachable");
  };

  // 用户填的是 http:公网 http 端口常被防火墙「丢包」(不拒绝也不应答),等满 15 秒才换 https 体验很差。
  // 这里 2.5 秒仍无结果就并行再试 https,谁先成功用谁(升级到 https 不会泄露凭据);另一路立即取消。
  if (new URL(first).protocol === "http:") {
    const acFirst = new AbortController();
    const acAlt = new AbortController();
    let trigger: () => void = () => undefined;
    let altStarted = false;
    const delayed = new Promise<{ r: { status: number; final: URL }; base: string }>((resolve, reject) => {
      trigger = () => {
        if (altStarted) return;
        altStarted = true;
        probe(altUrl, acAlt.signal).then((r) => resolve({ r, base: altUrl }), reject);
      };
    });
    const timer = setTimeout(() => trigger(), 2500);
    const primary = probe(first, acFirst.signal).then((r) => ({ r, base: first }));
    primary.catch(() => trigger());
    try {
      const won = await Promise.any([primary, delayed]);
      const viaAlt = won.base === altUrl;
      (viaAlt ? acFirst : acAlt).abort();
      const url = adopt(won.base, won.r.final);
      if (viaAlt) return { url, note: `${first} 无法连接,已自动改用 ${url}` };
      return { url, note: url !== first ? `服务器把 ${first} 重定向到了 ${url},已自动改用后者` : "" };
    } catch (e) {
      return fail((e as AggregateError).errors?.[0] ?? e);
    } finally {
      clearTimeout(timer);
      acFirst.abort();
      acAlt.abort();
    }
  }

  let firstErr: unknown = null;
  try {
    const r = await probe(first);
    const url = adopt(first, r.final);
    return { url, note: url !== first ? `服务器把 ${first} 重定向到了 ${url},已自动改用后者` : "" };
  } catch (e) {
    firstErr = e;
  }
  // 用户明确填写 https 时,绝不回退到 http:TLS 握手失败可能正是主动 MITM 在逼口令走明文;需要 http 请显式填写 http:// 地址
  if (new URL(first).protocol === "https:") {
    const err = firstErr as Error & { cause?: { code?: string; message?: string } };
    throw E.badRequest(
      `无法通过 https 连接 WebDAV 服务器:${err?.cause?.code || err?.cause?.message || err?.message}(为避免口令明文传输,不会自动回退 http;如服务器确实只提供 http,请直接填写 http:// 地址)`,
      "webdav_unreachable",
    );
  }
  try {
    const r = await probe(altUrl);
    const url = adopt(altUrl, r.final);
    return { url, note: `${first} 无法连接,已自动改用 ${url}` };
  } catch {
    return fail(firstErr);
  }
}

/** 查询服务器配额(RFC 4331);服务器不支持时返回 null */
export async function quotaOf(c: DavCreds): Promise<{ used: number | null; available: number | null } | null> {
  try {
    const res = await davFetch(c, "", {
      method: "PROPFIND",
      headers: { depth: "0", "content-type": "application/xml" },
      body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:quota-used-bytes/><d:quota-available-bytes/></d:prop></d:propfind>',
      timeoutMs: 8000,
    });
    if (res.status !== 207 && res.status !== 200) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    const xml = await res.text();
    const n = (name: string) => {
      const v = tag(xml, name);
      const x = v === null ? NaN : Number(unxml(v.trim()));
      return Number.isFinite(x) && x >= 0 ? x : null;
    };
    const used = n("quota-used-bytes");
    const available = n("quota-available-bytes");
    return used === null && available === null ? null : { used, available };
  } catch {
    return null;
  }
}

/** 递归删除远端目录(DELETE 集合) */
export async function removeDavDir(mountId: string, rel: string): Promise<void> {
  const m = await getMount(mountId);
  if (!m) throw E.badRequest("WebDAV 连接已不存在,请重新挂载", "webdav_mount_missing");
  if (!cleanRel(rel)) throw E.forbidden("不能删除 WebDAV 服务器根目录");
  const res = await davFetch(m, rel, { method: "DELETE", dir: true, timeoutMs: 120_000 });
  await res.body?.cancel().catch(() => undefined);
  if (res.status >= 300 && res.status !== 404) httpFail(res, `删除目录 ${rel}`);
}

/* ---------- PROPFIND ---------- */

const XML_ENT: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'" };
function unxml(s: string): string {
  return s.replace(/&(amp|lt|gt|quot|apos);/g, (m) => XML_ENT[m]).replace(/&#(\d+);/g, (_m, n: string) => String.fromCharCode(Number(n)));
}

function tag(block: string, name: string): string | null {
  const m = new RegExp(`<(?:[\\w-]+:)?${name}(?:\\s[^>]*)?(?:/>|>([\\s\\S]*?)</(?:[\\w-]+:)?${name}>)`, "i").exec(block);
  return m ? (m[1] ?? "") : null;
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** 解析 207 多状态响应 → 条目(自动剔除被请求目录自身) */
function parseMultistatus(xml: string, c: DavCreds, selfRel: string): DavEntry[] {
  const basePath = decodeURIComponentSafe(new URL(c.url.replace(/\/+$/, "") + "/").pathname).replace(/\/+$/, "");
  const out: DavEntry[] = [];
  const blocks = xml.split(/<(?:[\w-]+:)?response[\s>]/i).slice(1);
  for (const b of blocks) {
    const hrefRaw = tag(b, "href");
    if (hrefRaw === null) continue;
    let hp = unxml(hrefRaw.trim());
    try {
      hp = /^https?:/i.test(hp) ? new URL(hp).pathname : hp;
    } catch {
      continue;
    }
    hp = decodeURIComponentSafe(hp);
    if (!hp.startsWith(basePath)) continue;
    const rel = cleanRel(hp.slice(basePath.length));
    if (rel === cleanRel(selfRel)) continue;
    const rt = tag(b, "resourcetype") ?? "";
    const isDir = /collection/i.test(rt) || hp.endsWith("/");
    const len = Number(unxml((tag(b, "getcontentlength") ?? "0").trim())) || 0;
    const lm = unxml((tag(b, "getlastmodified") ?? "").trim());
    const t = lm ? Date.parse(lm) : NaN;
    out.push({ path: rel, name: rel.split("/").pop() ?? "", isDir, size: len, mtimeMs: Number.isFinite(t) ? t : 0 });
  }
  return out;
}

function httpFail(res: Response, what: string): never {
  if (res.status === 401 || res.status === 403) throw E.badRequest(`WebDAV 认证失败(${res.status}):请检查用户名与密码`, "webdav_auth");
  if (res.status === 404) throw E.badRequest(`WebDAV 路径不存在:${what}`, "webdav_not_found");
  throw E.badRequest(`WebDAV 请求失败(HTTP ${res.status}):${what}`, "webdav_failed");
}

/** 列出一层(Depth: 1) */
export async function listDir(c: DavCreds, rel: string): Promise<DavEntry[]> {
  const res = await davFetch(c, rel, { method: "PROPFIND", headers: { depth: "1", "content-type": "application/xml" }, dir: true });
  if (res.status !== 207 && res.status !== 200) {
    await res.body?.cancel().catch(() => undefined);
    httpFail(res, rel || "/");
  }
  return parseMultistatus(await res.text(), c, rel);
}

/** 验证连接并列出某目录下的子目录(rel 为空 = 服务器根) */
export async function browseDav(c: DavCreds, rel: string): Promise<{ path: string; dirs: string[]; files: number; url: string; note: string }> {
  const r = await resolveDavUrl(c);
  const items = await listDir({ ...c, url: r.url }, rel);
  return {
    url: r.url,
    note: r.note,
    path: cleanRel(rel),
    dirs: items.filter((x) => x.isDir).map((x) => x.name).sort((a, b) => a.localeCompare(b, "zh")),
    files: items.filter((x) => !x.isDir).length,
  };
}

export async function statRemote(c: DavCreds, rel: string): Promise<{ size: number; mtimeMs: number; isDir: boolean } | null> {
  const res = await davFetch(c, rel, { method: "PROPFIND", headers: { depth: "0", "content-type": "application/xml" } });
  if (res.status === 404) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  if (res.status !== 207 && res.status !== 200) {
    await res.body?.cancel().catch(() => undefined);
    httpFail(res, rel);
  }
  const xml = await res.text();
  const blocks = xml.split(/<(?:[\w-]+:)?response[\s>]/i).slice(1);
  if (!blocks.length) return null;
  const b = blocks[0];
  const lm = Date.parse(unxml((tag(b, "getlastmodified") ?? "").trim()));
  return {
    size: Number(unxml((tag(b, "getcontentlength") ?? "0").trim())) || 0,
    mtimeMs: Number.isFinite(lm) ? lm : 0,
    isDir: /collection/i.test(tag(b, "resourcetype") ?? ""),
  };
}

/** 逐级创建远端目录(已存在视为成功) */
export async function ensureDir(c: DavCreds, rel: string): Promise<void> {
  const segs = cleanRel(rel).split("/").filter(Boolean);
  let cur = "";
  for (const s of segs) {
    cur = cur ? `${cur}/${s}` : s;
    const res = await davFetch(c, cur, { method: "MKCOL", dir: true });
    await res.body?.cancel().catch(() => undefined);
    // 201 已创建;405/409 多为「已存在」;只对认证类错误报错
    if (res.status === 401 || res.status === 403) httpFail(res, cur);
  }
}

/* ---------- 存储驱动 ---------- */

export async function credsOfKey(key: string): Promise<{ c: DavCreds; mountId: string; rel: string }> {
  const { mountId, rel } = splitKey(key);
  const m = await getMount(mountId);
  if (!m) throw E.badRequest("该文件所属的 WebDAV 连接已不存在,请重新挂载", "webdav_mount_missing");
  return { c: m, mountId, rel };
}

export const davDriver: StorageDriver = {
  async put(key, srcPath, mime) {
    const { c, rel } = await credsOfKey(key);
    const st = await fs.stat(srcPath);
    const parent = rel.split("/").slice(0, -1).join("/");
    if (parent) await ensureDir(c, parent);
    const res = await davFetch(c, rel, {
      method: "PUT",
      headers: { "content-type": mime || "application/octet-stream", "content-length": String(st.size) },
      body: Readable.toWeb(createReadStream(srcPath)) as unknown as BodyInit,
      duplex: "half",
      timeoutMs: 30 * 60_000,
    } as RequestInit & { timeoutMs: number });
    await res.body?.cancel().catch(() => undefined);
    if (res.status >= 300) httpFail(res, `上传 ${rel}`);
  },
  async open(key, range, knownSize): Promise<OpenResult> {
    const { c, rel } = await credsOfKey(key);
    let size = knownSize;
    if (size === undefined) {
      const head = await statRemote(c, rel);
      if (!head || head.isDir) throw E.notFound("原文件不存在于 WebDAV 服务器");
      size = head.size;
    }
    const start = range?.start ?? 0;
    const end = Math.min(range?.end ?? size - 1, size - 1);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), DAV_TIMEOUT_MS);
    const res = await davFetch(c, rel, { method: "GET", headers: range ? { range: `bytes=${start}-${end}` } : {}, signal: ac.signal });
    clearTimeout(timer);
    if (res.status === 404) {
      await res.body?.cancel().catch(() => undefined);
      throw E.notFound("原文件不存在于 WebDAV 服务器");
    }
    if (res.status >= 300 || !res.body) httpFail(res, `读取 ${rel}`);
    let body = Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]);
    // 服务器忽略 Range(返回 200 整个文件)时,在本地跳过前缀并截断,保证语义一致
    if (res.status === 200 && (start > 0 || end < size - 1)) {
      const full = body;
      body = Readable.from(
        (async function* () {
          let pos = 0;
          for await (const chunk of full as AsyncIterable<Buffer>) {
            const next = pos + chunk.length;
            if (next > start && pos <= end) yield chunk.subarray(Math.max(0, start - pos), Math.min(chunk.length, end + 1 - pos));
            pos = next;
            if (pos > end) break;
          }
          full.destroy();
        })(),
      );
    }
    body.on("close", () => ac.abort());
    return { stream: body, size, start, end };
  },
  async stat(key) {
    const { c, rel } = await credsOfKey(key);
    const s = await statRemote(c, rel);
    return s && !s.isDir ? { size: s.size, mtimeMs: s.mtimeMs } : null;
  },
  async remove(key) {
    const { c, rel } = await credsOfKey(key);
    const res = await davFetch(c, rel, { method: "DELETE" });
    await res.body?.cancel().catch(() => undefined);
    if (res.status >= 300 && res.status !== 404) httpFail(res, `删除 ${rel}`);
  },
  localPath: () => null,
};
