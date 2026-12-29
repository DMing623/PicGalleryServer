// SPDX-License-Identifier: MIT
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import { lookup } from "node:dns/promises";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { dirs, config } from "../config";
import { ApiError as ApiErrorCtor, E } from "../http";
import { isPrivateAddress } from "./ip-guard";
import { SNIFF_BYTES, sniffExt } from "./sniff";
import { detectKind } from "./types";
import type { UploadedTmp } from "./upload";

/**
 * 直链上传:把远端 URL 的图片/视频下载到临时文件,再走正常的入库流程。
 *
 * 安全要点(SSRF):
 *  - 只允许 http/https;
 *  - 每一跳(含重定向)都解析域名并拒绝环回 / 私有 / 链路本地 / 组播地址;
 *  - 限制重定向次数、总时长与体积(MAX_UPLOAD_MB);
 *  - 只接受图片/视频:先看扩展名 / Content-Type,**都不可靠时(无扩展名、application/octet-stream)嗅探文件头魔数**,
 *    并据此给文件补上正确的扩展名(很多 CDN 直链形如 `https://cdn/xxx/yyy/`,既无扩展名又不给明确类型)。
 */

const MAX_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 120_000;

/** 补全协议头并转义空格等字符(用户常直接粘贴 images-assets.nasa.gov/... 这种裸域名) */
export function normalizeUrl(raw: string): string {
  let s = String(raw ?? "").trim();
  if (!s) throw E.badRequest("链接为空");
  // 去掉可能粘贴进来的引号/尖括号
  s = s.replace(/^[<"']+|[>"']+$/g, "");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s.replace(/^\/+/, "")}`;
  // 空格与中文字符需要编码,否则 URL 解析会失败
  s = s.replace(/ /g, "%20");
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw E.badRequest(`链接格式无效:${raw}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw E.badRequest("只支持 http/https 直链");
  return u.toString();
}

/**
 * 解析主机名并只保留公网地址;返回应当直连的那个 IP(调用方用它建立连接,避免「校验一次、连接再解析一次」的 DNS 重绑定)。
 * 混合记录(同时含内网与公网)只会使用公网地址,绝不会连到内网地址。
 */
async function resolvePublicHost(u: URL): Promise<{ address: string; family: 4 | 6 }> {
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host)) {
    if (isPrivateAddress(host)) throw E.badRequest("不允许访问内网地址");
    return { address: host, family: net.isIPv6(host) ? 6 : 4 };
  }
  let addrs: Array<{ address: string; family: number }>;
  try {
    addrs = await lookup(host, { all: true });
  } catch {
    throw E.badRequest(`无法解析域名:${host}`);
  }
  if (!addrs.length) throw E.badRequest(`无法解析域名:${host}`);
  const pub = addrs.filter((a) => !isPrivateAddress(a.address));
  if (!pub.length) throw E.badRequest("不允许访问内网地址");
  const pick = pub.find((a) => a.family === 4) ?? pub[0];
  return { address: pick.address, family: pick.family === 6 ? 6 : 4 };
}

/** 浏览器式请求头:很多 CDN 拒绝「非浏览器 UA」或缺少 Referer 的请求(防盗链) */
const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/** 依次尝试的请求头方案:① 浏览器 UA + 同源 Referer;② 浏览器 UA + Range: bytes=0-(部分 CDN 只对 Range 请求出流) */
function headerPlans(url: URL): Array<Record<string, string>> {
  const base = { "user-agent": BROWSER_UA, accept: "*/*", "accept-language": "zh-CN,zh;q=0.9,en;q=0.8" };
  return [{ ...base, referer: `${url.origin}/` }, { ...base, range: "bytes=0-" }];
}

/** 用已校验的 IP 直连发起 GET(Host / SNI 仍使用原域名),不跟随重定向 */
function pinnedGet(url: URL, pin: { address: string; family: 4 | 6 }, signal: AbortSignal, headers: Record<string, string>): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === "https:" ? https : http;
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const req = mod.request(
      url,
      {
        method: "GET",
        signal,
        headers,
        servername: net.isIP(host) ? undefined : host,
        lookup: (_h, opts, cb) => {
          if ((opts as { all?: boolean }).all) (cb as unknown as (e: null, a: Array<{ address: string; family: number }>) => void)(null, [{ address: pin.address, family: pin.family }]);
          else cb(null, pin.address, pin.family);
        },
      },
      resolve,
    );
    req.on("error", reject);
    req.end();
  });
}

const NAME_QUERY_KEYS = ["filename", "file_name", "fname", "fn", "name", "title", "response-content-disposition"];

/** 文件名是否带有受支持的图片/视频扩展名 */
const hasMediaExt = (name: string): boolean => !!detectKind(name);

/** 从 URL / Content-Disposition 推断文件名(可能没有扩展名,扩展名由嗅探补全) */
export function guessName(u: URL, disposition: string | null): string {
  const cd = disposition ? /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition) : null;
  if (cd?.[1]) {
    try {
      return decodeURIComponent(cd[1]).replace(/[/\\]/g, "_");
    } catch {
      return cd[1].replace(/[/\\]/g, "_");
    }
  }
  const last = u.pathname.split("/").filter(Boolean).pop() ?? "";
  let name = last;
  try {
    name = decodeURIComponent(last);
  } catch {
    /* 保留原样 */
  }
  name = name.replace(/[/\\]/g, "_").trim();
  if (!hasMediaExt(name)) {
    // 路径里没有扩展名时,看看查询参数里有没有带扩展名的文件名(如 ?filename=a.mp4)
    for (const k of NAME_QUERY_KEYS) {
      const v = u.searchParams.get(k);
      if (!v) continue;
      const m = /([^/\\=;"']+\.[a-z0-9]{2,5})(?:["';]|$)/i.exec(v);
      if (m && hasMediaExt(m[1])) return m[1].replace(/[/\\]/g, "_");
    }
  }
  if (!name) name = `remote-${randomBytes(4).toString("hex")}`;
  return name;
}

const EXT_BY_MIME: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/pjpeg": "jpg",
  "image/png": "png",
  "image/apng": "apng",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/bmp": "bmp",
  "image/x-ms-bmp": "bmp",
  "image/tiff": "tif",
  "video/mp4": "mp4",
  "video/x-m4v": "m4v",
  "application/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "video/x-matroska": "mkv",
  "application/x-matroska": "mkv",
  "video/x-msvideo": "avi",
  "video/avi": "avi",
  "video/x-ms-wmv": "wmv",
  "video/x-flv": "flv",
  "video/3gpp": "3gp",
  "video/mpeg": "mpg",
  "video/mp2t": "ts",
};

/** 明确不是媒体的类型:不必下载就可以拒绝(其余类型——含 octet-stream / 缺失 / 未知——都交给文件头嗅探) */
const NON_MEDIA_CTYPE = /^(text\/|application\/(json|xml|xhtml|javascript|x-javascript|pdf|zip|x-zip|x-rar|gzip|x-gzip|x-tar|x-7z|vnd\.apple\.mpegurl|x-mpegurl)|font\/)/;

/** 把嗅探出的扩展名套到文件名上:无支持扩展名 → 追加;已有扩展名但种类(图/视频)与内容不符 → 替换 */
function applyExt(name: string, ext: string): string {
  const cur = detectKind(name);
  const want = detectKind(`x.${ext}`)!;
  if (!cur) return `${name}.${ext}`;
  if (cur.kind !== want.kind) return `${name.slice(0, name.lastIndexOf("."))}.${ext}`;
  return name;
}

const BMFF = new Set(["mp4", "mov", "m4v", "3gp"]);

const RETRY_STATUS = new Set([400, 401, 403, 405, 406, 416, 418, 429]);

/** 发起请求并跟随重定向;被拒绝(403 等)时换一套请求头重试同一跳 */
export async function openResponse(startUrl: string, signal: AbortSignal): Promise<{ res: IncomingMessage; url: string }> {
  let url = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const u = new URL(url);
    const pin = await resolvePublicHost(u);
    const plans = headerPlans(u);
    let res: IncomingMessage | null = null;
    for (let i = 0; i < plans.length; i++) {
      try {
        res = await pinnedGet(u, pin, signal, plans[i]);
      } catch (e) {
        throw E.badRequest(`下载失败:${(e as Error).message}`);
      }
      const st = res.statusCode ?? 0;
      if (i < plans.length - 1 && RETRY_STATUS.has(st)) {
        res.resume();
        continue;
      }
      break;
    }
    const status = res!.statusCode ?? 0;
    if ([301, 302, 303, 307, 308].includes(status)) {
      const loc = res!.headers.location;
      res!.resume();
      if (!loc) throw E.badRequest("重定向缺少 Location");
      url = new URL(loc, url).toString();
      continue;
    }
    return { res: res!, url };
  }
  throw E.badRequest("重定向次数过多");
}

/** 下载远端文件到临时目录,返回与 multipart 上传一致的结构 */
export interface DownloadOptions {
  /** 外部中止信号(后台任务被取消时使用):连接阶段与下载阶段都会响应 */
  signal?: AbortSignal;
  /** 下载进度回调:已下载字节、远端声明的总字节(未知为 0) */
  onProgress?: (done: number, total: number) => void;
}

/** 单个直链正文下载的总时长上限(连接 + 响应头另有 FETCH_TIMEOUT_MS) */
const BODY_TOTAL_MS = 30 * 60_000;

export async function downloadToTmp(rawUrl: string, opts: DownloadOptions = {}): Promise<UploadedTmp> {
  const ctrl = new AbortController();
  const onExternalAbort = () => ctrl.abort();
  if (opts.signal?.aborted) throw E.badRequest("已取消");
  opts.signal?.addEventListener("abort", onExternalAbort, { once: true });
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  let opened: { res: IncomingMessage; url: string };
  try {
    opened = await openResponse(normalizeUrl(rawUrl), ctrl.signal);
  } catch (e) {
    opts.signal?.removeEventListener("abort", onExternalAbort);
    if (opts.signal?.aborted) throw E.badRequest("已取消");
    throw e;
  } finally {
    clearTimeout(timer);
  }
  const { res, url } = opened;
  const status = res.statusCode ?? 0;
  if (status < 200 || status >= 300) {
    res.destroy();
    throw E.badRequest(`远端返回 HTTP ${status}`);
  }
  const hdr = (k: string): string | null => {
    const v = res.headers[k];
    return Array.isArray(v) ? v[0] : v ?? null;
  };

  const ctype = (hdr("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (NON_MEDIA_CTYPE.test(ctype) && !hasMediaExt(guessName(new URL(url), hdr("content-disposition")))) {
    res.destroy();
    throw E.badRequest(`远端内容类型不是图片/视频(${ctype})`);
  }
  const baseName = guessName(new URL(url), hdr("content-disposition"));
  const namedKind = detectKind(baseName);
  const mediaCtype = ctype.startsWith("image/") || ctype.startsWith("video/");

  const limitBytes = config.maxUploadMb > 0 ? config.maxUploadMb * 1024 * 1024 : Infinity;
  const declared = Number(hdr("content-length") ?? "");
  if (Number.isFinite(declared) && declared > limitBytes) {
    res.destroy();
    throw E.payloadTooLarge("远端文件超过 MAX_UPLOAD_MB 限制");
  }

  await fs.mkdir(dirs.tmp, { recursive: true });
  const tmp = path.join(dirs.tmp, `url-${randomBytes(8).toString("hex")}`);
  const hash = createHash("sha256");
  let size = 0;
  let truncated = false;
  let notMedia = false;
  let head: Buffer = Buffer.alloc(0);
  let headChecked = false;

  /** 凑够文件头后立刻判断:既无可信扩展名、类型也不是图片/视频、又嗅探不出 → 提前中止,不下载整个文件 */
  const checkHead = () => {
    headChecked = true;
    if (!namedKind && !mediaCtype && !sniffExt(head, false)) notMedia = true;
  };

  // 下载过程空闲超时:对端卡住不发数据时不无限等待
  res.setTimeout(30_000, () => res.destroy(new Error("下载超时(30 秒无数据)")));
  // 正文总时长上限:空闲超时挡不住「每 29 秒吐一个字节」的慢速占用
  const bodyTimer = setTimeout(() => res.destroy(new Error(`下载超时(总时长超过 ${BODY_TOTAL_MS / 60000} 分钟)`)), BODY_TOTAL_MS);
  bodyTimer.unref?.();
  const minFreeBytes = config.minFreeDiskMb * 1048576;
  let nextDiskCheck = 64 * 1048576;
  let diskFull = false;
  const counter = new (await import("node:stream")).Transform({
    transform(chunk: Buffer, _enc, cb) {
      size += chunk.length;
      if (size > limitBytes) {
        truncated = true;
        cb(new Error("超过体积上限"));
        return;
      }
      if (diskFull) {
        cb(new Error("下载过程中服务器剩余空间不足,已中止"));
        return;
      }
      if (minFreeBytes > 0 && size >= nextDiskCheck) {
        // 全程周期性复查剩余磁盘(多个并发下载各自只在开始时查一次会同时通过)
        nextDiskCheck = size + 64 * 1048576;
        void freeBytesOf(path.dirname(tmp)).then((f) => {
          if (f !== null && f < minFreeBytes) diskFull = true;
        });
      }
      if (!headChecked) {
        head = Buffer.concat([head, chunk.subarray(0, SNIFF_BYTES - head.length)]);
        if (head.length >= SNIFF_BYTES) {
          checkHead();
          if (notMedia) {
            cb(new Error("不是图片/视频"));
            return;
          }
        }
      }
      hash.update(chunk);
      opts.onProgress?.(size, Number.isFinite(declared) && declared > 0 ? declared : 0);
      cb(null, chunk);
    },
  });

  const onAbort = () => res.destroy(new Error("已取消"));
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await pipeline(res, counter, createWriteStream(tmp));
    clearTimeout(bodyTimer);
  } catch (e) {
    clearTimeout(bodyTimer);
    await fs.unlink(tmp).catch(() => undefined);
    if (opts.signal?.aborted) throw E.badRequest("已取消");
    if (truncated) throw E.payloadTooLarge("远端文件超过 MAX_UPLOAD_MB 限制");
    if (notMedia) throw E.badRequest(`不是受支持的图片/视频(远端类型 ${ctype || "未知"},文件头无法识别)`);
    throw E.badRequest(`下载中断:${(e as Error).message}`);
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
    opts.signal?.removeEventListener("abort", onExternalAbort);
  }
  if (size === 0) {
    await fs.unlink(tmp).catch(() => undefined);
    throw E.badRequest("远端文件为空");
  }
  if (!headChecked) checkHead(); // 小于 SNIFF_BYTES 的小文件

  // 决定最终文件名与类型:嗅探结果优先于 Content-Type,Content-Type 优先于「无扩展名」
  const sniffed = sniffExt(head, mediaCtype);
  let ext = sniffed ?? null;
  // ISO-BMFF 家族(mp4/mov/m4v/3gp)文件头几乎一样,很多 CDN 的 mp4 带 qt 品牌 → 此时信任远端声明的 Content-Type
  const mimeExt = EXT_BY_MIME[ctype];
  if (ext && mimeExt && BMFF.has(ext) && BMFF.has(mimeExt)) ext = mimeExt;
  if (!ext && !namedKind) ext = EXT_BY_MIME[ctype] ?? null;
  let name = baseName;
  if (ext) name = applyExt(name, ext);
  const kind = detectKind(name);
  if (!kind) {
    await fs.unlink(tmp).catch(() => undefined);
    throw E.badRequest(`不是受支持的图片/视频:${baseName}(远端类型 ${ctype || "未知"},文件头无法识别)`);
  }

  return { name, mime: kind.mime, tmp, size, hash: hash.digest("hex"), truncated: false };
}

/* ---------------------------------------------------------------------------------------------
 * 压缩包直链下载(上传对话框「压缩包 → 直链下载」):与图片/视频直链共用同一套 SSRF 防护(逐跳解析并固定公网 IP 直连、
 * 重定向上限、空闲超时),但落盘到调用方指定的文件(任务目录 jobs/<id>/data.part),不做媒体嗅探,改为:
 *  - 校验文件头必须是 ZIP 魔数(PK\x03\x04 / PK\x05\x06 / PK\x07\x08),网页或其它格式立即中止,不下载整个文件;
 *  - 受 ARCHIVE_MAX_MB 与剩余磁盘空间(MIN_FREE_DISK_MB)约束,下载过程中每 128MB 复查一次磁盘。
 * 注意:这里**不**检查压缩包内容是否恶意(需由使用者自行确保来源可信),只保证下载本身安全、格式正确。
 * ------------------------------------------------------------------------------------------- */

export interface ArchiveDownloadOptions {
  signal?: AbortSignal;
  /** 已下载字节、远端声明的总字节(未知为 0) */
  onProgress?: (done: number, total: number) => void;
}

const ZIP_MAGICS = [Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.from([0x50, 0x4b, 0x07, 0x08])];
const isZipHead = (b: Buffer) => b.length >= 4 && ZIP_MAGICS.some((m) => b.subarray(0, 4).equals(m));

async function freeBytesOf(dir: string): Promise<number | null> {
  const st = await fs.statfs(dir).catch(() => null);
  return st ? Number(st.bavail) * Number(st.bsize) : null;
}

/** 把远端 .zip 下载到 destPart,返回推断出的文件名(保证以 .zip 结尾)与字节数;失败时已清理 destPart */
export async function downloadArchive(rawUrl: string, destPart: string, opts: ArchiveDownloadOptions = {}): Promise<{ name: string; size: number }> {
  const ctrl = new AbortController();
  const onExternalAbort = () => ctrl.abort();
  if (opts.signal?.aborted) throw E.badRequest("已取消");
  opts.signal?.addEventListener("abort", onExternalAbort, { once: true });
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  let opened: { res: IncomingMessage; url: string };
  try {
    opened = await openResponse(normalizeUrl(rawUrl), ctrl.signal);
  } catch (e) {
    opts.signal?.removeEventListener("abort", onExternalAbort);
    if (opts.signal?.aborted) throw E.badRequest("已取消");
    throw e;
  } finally {
    clearTimeout(timer);
  }
  const { res, url } = opened;
  const status = res.statusCode ?? 0;
  if (status < 200 || status >= 300) {
    res.destroy();
    opts.signal?.removeEventListener("abort", onExternalAbort);
    throw E.badRequest(`远端返回 HTTP ${status}`);
  }
  const hdr = (k: string): string | null => {
    const v = res.headers[k];
    return Array.isArray(v) ? v[0] : v ?? null;
  };
  const reject = (e: Error): never => {
    res.destroy();
    opts.signal?.removeEventListener("abort", onExternalAbort);
    throw e;
  };

  const ctype = (hdr("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (ctype === "text/html" || ctype === "application/xhtml+xml") reject(E.badRequest("链接返回的是网页(HTML)而不是文件。请确认填写的是 .zip 文件的直链(网盘分享页、跳转页一般不是直链)"));
  let name = guessName(new URL(url), hdr("content-disposition")).replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 200);
  if (!name || /^remote-[0-9a-f]{8}$/.test(name)) name = `remote-${randomBytes(4).toString("hex")}`;
  if (!/\.zip$/i.test(name)) name = `${name}.zip`;

  const limitBytes = config.archiveMaxMb > 0 ? config.archiveMaxMb * 1024 * 1024 : Infinity;
  const minFree = config.minFreeDiskMb * 1048576;
  const declared = Number(hdr("content-length") ?? "");
  const total = Number.isFinite(declared) && declared > 0 ? declared : 0;
  if (total > limitBytes) reject(E.payloadTooLarge(`压缩包超过 ARCHIVE_MAX_MB(${config.archiveMaxMb}MB)限制`));
  await fs.mkdir(path.dirname(destPart), { recursive: true });
  const free0 = await freeBytesOf(path.dirname(destPart));
  if (free0 !== null && free0 < total + minFree) {
    reject(new ApiErrorCtor(507, "insufficient_storage", `服务器剩余空间不足(${Math.round(free0 / 1048576)}MB),已拒绝下载`));
  }

  let size = 0;
  let nextDiskCheck = 128 * 1048576;
  let head: Buffer = Buffer.alloc(0);
  let headOk = false;
  let failure: Error | null = null;
  res.setTimeout(30_000, () => res.destroy(new Error("下载超时(30 秒无数据)")));
  const counter = new (await import("node:stream")).Transform({
    transform(chunk: Buffer, _enc, cb) {
      size += chunk.length;
      if (size > limitBytes) {
        failure = E.payloadTooLarge(`压缩包超过 ARCHIVE_MAX_MB(${config.archiveMaxMb}MB)限制`);
        cb(failure);
        return;
      }
      if (!headOk) {
        head = Buffer.concat([head, chunk.subarray(0, 4 - head.length)]);
        if (head.length >= 4) {
          if (!isZipHead(head)) {
            failure = E.badRequest("下载到的文件不是 ZIP 压缩包(文件头不符,可能是 rar / 7z / 网页等其它格式)。请确认链接指向的是 .zip 文件");
            cb(failure);
            return;
          }
          headOk = true;
        }
      }
      opts.onProgress?.(size, total);
      if (size >= nextDiskCheck) {
        nextDiskCheck = size + 128 * 1048576;
        void freeBytesOf(path.dirname(destPart)).then((f) => {
          if (f !== null && f < minFree) {
            failure = new ApiErrorCtor(507, "insufficient_storage", `下载过程中服务器剩余空间不足(${Math.round(f / 1048576)}MB),已中止`);
            cb(failure);
          } else cb(null, chunk);
        });
        return;
      }
      cb(null, chunk);
    },
  });

  const onAbort = () => res.destroy(new Error("已取消"));
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await pipeline(res, counter, createWriteStream(destPart));
  } catch (e) {
    await fs.unlink(destPart).catch(() => undefined);
    if (opts.signal?.aborted) throw E.badRequest("已取消");
    if (failure) throw failure;
    throw E.badRequest(`下载中断:${(e as Error).message}`);
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
    opts.signal?.removeEventListener("abort", onExternalAbort);
  }
  if (size === 0) {
    await fs.unlink(destPart).catch(() => undefined);
    throw E.badRequest("远端文件为空");
  }
  if (!headOk) {
    await fs.unlink(destPart).catch(() => undefined);
    throw E.badRequest("下载到的文件不是 ZIP 压缩包(文件过小或文件头不符)");
  }
  if (total > 0 && size < total) {
    await fs.unlink(destPart).catch(() => undefined);
    throw E.badRequest(`下载不完整(已收 ${size} / ${total} 字节),请重试`);
  }
  return { name, size };
}
