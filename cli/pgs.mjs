#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * PicGalleryServer 命令行管理工具(零依赖,需要 Node 22+)。
 *
 * 认证(按优先级):
 *   1. PGS_TOKEN / --token:个人登录令牌(Bearer,推荐;用 `pgs login` 获取并保存)
 *   2. PGS_USER + PGS_PASSWORD / --password / --password-stdin / PGS_PASSWORD_FILE(HTTP Basic)
 * 密码走命令行参数会出现在 ps 与 shell 历史里,建议用 --password-stdin 或环境变量。
 * 用法见 `node cli/pgs.mjs help`。
 */
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

/** 版本号以仓库根目录的 VERSION 文件为准(随仓库/镜像一起分发);读不到时回退到 unknown */
const VERSION = (() => {
  try {
    const p = new URL("../VERSION", import.meta.url);
    return fs.readFileSync(p, "utf8").trim() || "unknown";
  } catch {
    return "unknown";
  }
})();

/* ---------- 参数解析(util.parseArgs:未知参数直接报错,支持 --k=v 与 -- 结束符) ---------- */

const OPTIONS = {
  url: { type: "string" },
  user: { type: "string" },
  password: { type: "string" },
  "password-stdin": { type: "boolean" },
  token: { type: "string" },
  album: { type: "string" },
  dir: { type: "string" },
  storage: { type: "string" },
  concurrency: { type: "string", short: "c" },
  q: { type: "string", short: "q" },
  recursive: { type: "boolean", short: "r" },
  "no-recursive": { type: "boolean" },
  readonly: { type: "boolean" },
  "no-readonly": { type: "boolean" },
  public: { type: "boolean" },
  private: { type: "boolean" },
  cascade: { type: "boolean" },
  purge: { type: "boolean" },
  "delete-media": { type: "boolean" },
  json: { type: "boolean" },
  wait: { type: "boolean" },
  tree: { type: "boolean" },
  links: { type: "boolean" },
  watch: { type: "boolean" },
  disable: { type: "boolean" },
  enable: { type: "boolean" },
  name: { type: "string" },
  parent: { type: "string" },
  role: { type: "string" },
  pw: { type: "string" },
  key: { type: "string" },
  ttl: { type: "string" },
  label: { type: "string" },
  kind: { type: "string" },
  limit: { type: "string" },
  cursor: { type: "string" },
  all: { type: "boolean" },
  "dry-run": { type: "boolean" },
  duplicate: { type: "string" },
  "keep-name": { type: "boolean" },
  note: { type: "string" },
  "chunk-mb": { type: "string" },
  yes: { type: "boolean", short: "y" },
  "auto-sub": { type: "boolean" },
  "zip-password": { type: "string" },
  out: { type: "string" },
  min: { type: "string" },
  "no-failed": { type: "boolean" },
  background: { type: "boolean" },
  "share-password": { type: "string" },
  only: { type: "string" },
  "allow-download": { type: "boolean" },
  hours: { type: "string" },
  "keep-hours": { type: "string" },
  target: { type: "string" },
  expire: { type: "string" },
  "pack-password": { type: "string" },
  notify: { type: "string" },
  batch: { type: "string" },
  to: { type: "string" },
  media: { type: "string" },
  force: { type: "boolean" },
  version: { type: "boolean", short: "v" },
  help: { type: "boolean", short: "h" },
};

let parsed;
try {
  parsed = parseArgs({ args: process.argv.slice(2), options: OPTIONS, allowPositionals: true, strict: true });
} catch (e) {
  console.error(`参数错误: ${e.message}\n用 \`pgs help\` 查看用法`);
  process.exit(2);
}
const flags = parsed.values;
const pos = parsed.positionals;

if (flags.version) {
  console.log(`pgs ${VERSION}`);
  process.exit(0);
}

const CRED_FILE = path.join(process.env.HOME ?? ".", ".config", "pgs", "credentials.json");
// 设备令牌单独保存(logout 不删):否则每次重新登录都会被当成新设备并触发告警
const DEVICE_FILE = path.join(path.dirname(CRED_FILE), "devices.json");
function readDevices() {
  try {
    return JSON.parse(fs.readFileSync(DEVICE_FILE, "utf8"));
  } catch {
    return {};
  }
}
const trimUrl = (u) => String(u).replace(/\/+$/, "");

function readCredFile() {
  try {
    const j = JSON.parse(fs.readFileSync(CRED_FILE, "utf8"));
    return j && typeof j.token === "string" ? j : null;
  } catch {
    return null;
  }
}

// 服务器地址:--url / PGS_URL > 登录时保存的 url > 默认本机。
const SAVED = readCredFile();
const BASE = trimUrl(flags.url ?? process.env.PGS_URL ?? SAVED?.url ?? "http://127.0.0.1:3000");
const USER = flags.user ?? process.env.PGS_USER ?? "admin";

function readPassword() {
  if (flags["password-stdin"]) {
    const s = fs.readFileSync(0, "utf8").trim();
    if (!s) throw new Error("--password-stdin 没有读到内容");
    return s;
  }
  if (flags.password) return flags.password;
  if (process.env.PGS_PASSWORD_FILE) {
    return fs.readFileSync(process.env.PGS_PASSWORD_FILE, "utf8").trim();
  }
  return process.env.PGS_PASSWORD ?? "";
}

// `pgs login` 必须用密码换新令牌:忽略本地已保存/环境里的旧令牌(否则已登录过就永远报"缺少密码",也无法切换账号/服务器)
const IS_LOGIN = pos[0] === "login";
// 已保存的令牌只发给它当初登录的那个服务器:BASE 与保存的 url 不一致时绝不发送(防止令牌被误发/钓鱼地址截获)。
// 显式的 --token / PGS_TOKEN 视为用户明确意图,不受此限制。
const savedUsable = !!SAVED && !!SAVED.url && trimUrl(SAVED.url) === BASE;
if (!IS_LOGIN && SAVED && !flags.token && !process.env.PGS_TOKEN && !savedUsable) {
  console.error(`警告:已保存的令牌属于 ${SAVED.url ?? "未知服务器"},与当前服务器 ${BASE} 不同,未发送;请先 \`pgs login --url ${BASE}\`。`);
}
const TOKEN = IS_LOGIN ? "" : (flags.token ?? process.env.PGS_TOKEN ?? (savedUsable ? SAVED.token : "") ?? "");
const PASS = TOKEN ? "" : readPassword();

if (!TOKEN && !PASS && !["login", "help", "version", undefined].includes(pos[0])) {
  console.error("缺少凭据:请先 `pgs login`,或设置 PGS_PASSWORD / 使用 --password-stdin");
  process.exit(2);
}
if (TOKEN && /^http:\/\//i.test(BASE) && !/^http:\/\/(127\.|localhost|\[::1\]|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(BASE)) {
  console.error("警告:正在用 http:// 明文连接远程服务器,令牌将以明文发送。建议改用 HTTPS。");
}
if (!TOKEN && PASS && /^http:\/\//i.test(BASE) && !/^http:\/\/(127\.|localhost|\[::1\]|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(BASE)) {
  console.error("警告:正在用 http:// 明文连接远程服务器,密码将以明文发送。建议改用 HTTPS。");
}

const AUTH = TOKEN ? `Bearer ${TOKEN}` : "Basic " + Buffer.from(`${USER}:${PASS}`).toString("base64");

/** 带超时与指数退避重试的请求(429/5xx/网络错误重试,) */
async function call(method, p, body, { retries = 3, timeoutMs = 120_000 } = {}) {
  // 登录请求自带用户名/密码,不附带 Authorization(避免过期/失效的旧凭据干扰)
  const headers = p === "/auth/login" ? {} : { authorization: AUTH };
  headers["user-agent"] = `pgs-cli/${VERSION}`;
  if (p === "/auth/login" && readDevices()[BASE]) headers.cookie = `pgs_device=${readDevices()[BASE]}`;
  let payload = body;
  if (body instanceof Uint8Array) {
    headers["content-type"] = "application/octet-stream"; // 分片上传:原始二进制
  } else if (body && !(body instanceof FormData)) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  // 非幂等请求(创建相册/用户/密钥…)超时但服务端已成功时重试会产生重复资源:只在 429(服务端明确未处理)时重试;
  // 上传相关 POST 有按哈希去重,仍允许重试。
  const idempotent = !["POST", "PATCH"].includes(method) || p.startsWith("/media/upload");
  const retryable5xx = idempotent;
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(`${BASE}/api/v1${p}`, {
        method, headers, body: payload, signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let j;
      try {
        j = JSON.parse(text);
      } catch {
        throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
      if (!j.ok) {
        const e = new Error(j.error?.message ?? `HTTP ${res.status}`);
        e.status = res.status;
        if ((res.status === 429 || (retryable5xx && res.status >= 500)) && attempt < retries) {
          lastErr = e;
          await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
          continue;
        }
        throw e;
      }
      const device = p === "/auth/login" && /pgs_device=([A-Za-z0-9_-]+)/.exec(res.headers.get("set-cookie") ?? "");
      if (device) {
        fs.mkdirSync(path.dirname(DEVICE_FILE), { recursive: true });
        fs.writeFileSync(DEVICE_FILE, JSON.stringify({ ...readDevices(), [BASE]: device[1] }, null, 2), { mode: 0o600 });
      }
      return j.data;
    } catch (e) {
      lastErr = e;
      const retryable = e.status ? e.status === 429 || (retryable5xx && e.status >= 500) : retryable5xx;
      if (!retryable || attempt >= retries) throw e;
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
  }
  throw lastErr;
}

const qs = (o) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== "") p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : "";
};
const out = (v) => console.log(typeof v === "string" ? v : JSON.stringify(v, null, 2));
const table = (rows, cols) => {
  if (flags.json) return out(rows);
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? "").length)));
  console.log(cols.map((c, i) => c.padEnd(w[i])).join("  "));
  for (const r of rows) console.log(cols.map((c, i) => String(r[c] ?? "").padEnd(w[i])).join("  "));
};

const EXT = /\.(jpe?g|a?png|gif|webp|avif|bmp|tiff?|heic|heif|hif|mp4|m4v|mov|webm|mkv|avi|wmv|flv|3gp|mpe?g|ts)$/i;
/** 收集文件:损坏的符号链接 / 无权限的文件只跳过,不让整个命令崩溃 */
function collect(inputs, recursive) {
  const files = [];
  const skipped = [];
  const walk = (p, depth) => {
    let st;
    try {
      st = fs.lstatSync(p);
    } catch (e) {
      skipped.push(`${p}: ${e.code ?? e.message}`);
      return;
    }
    if (st.isSymbolicLink()) {
      skipped.push(`${p}: 符号链接(已跳过)`);
      return;
    }
    if (st.isFile()) {
      if (EXT.test(p)) files.push(p);
    } else if (st.isDirectory() && depth < 12 && (depth === 0 || recursive)) {
      let entries;
      try {
        entries = fs.readdirSync(p);
      } catch (e) {
        skipped.push(`${p}: ${e.code ?? e.message}`);
        return;
      }
      for (const e of entries) {
        if (e.startsWith(".")) continue;
        walk(path.join(p, e), depth + 1);
      }
    }
  };
  inputs.forEach((p) => walk(path.resolve(p), 0));
  return { files, skipped };
}

/** 流式计算 SHA-256(用于先查后传的幂等同步) */
async function sha256File(file) {
  const { createHash } = await import("node:crypto");
  const h = createHash("sha256");
  await new Promise((resolve, reject) => {
    const rs = fs.createReadStream(file);
    rs.on("data", (c) => h.update(c));
    rs.on("error", reject);
    rs.on("end", resolve);
  });
  return h.digest("hex");
}

/** 大文件分片上传(Cloudflare 橙/黄云等单请求 100MB 限制):init → 逐片 PUT(带重试)→ complete;返回与普通上传相同的 {results:[…]} */
async function uploadChunked(file, query, chunkMb) {
  const size = fs.statSync(file).size;
  const init = await call("POST", "/media/upload/init", { filename: path.basename(file), size });
  const fh = await fs.promises.open(file, "r");
  try {
    for (let i = 0; i < init.total; i++) {
      const len = Math.min(init.chunkSize, size - i * init.chunkSize);
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, i * init.chunkSize);
      await call("PUT", `/media/upload/${init.uploadId}/chunk?index=${i}`, buf, { retries: 4, timeoutMs: 600_000 });
    }
  } catch (e) {
    await call("DELETE", `/media/upload/${init.uploadId}`).catch(() => undefined);
    throw e;
  } finally {
    await fh.close();
  }
  return call("POST", `/media/upload/${init.uploadId}/complete${query}`, {}, { retries: 0, timeoutMs: 900_000 });
}

async function upload(inputs) {
  const createdIds = [];
  if (!inputs.length) throw new Error("用法: upload <文件或目录...> [--album 代码 | --dir /绝对路径] [--storage local] [-c 并发] [--duplicate skip|keep] [--keep-name] [--note 文本] [--chunk-mb N] [-r] [--dry-run]");
  const { files, skipped } = collect(inputs, !!flags.recursive);
  if (!files.length) throw new Error("没有找到可上传的图片/视频");
  if (skipped.length) console.error(`跳过 ${skipped.length} 个路径:\n  ${skipped.slice(0, 20).join("\n  ")}`);
  if (flags["dry-run"]) {
    console.log(`将上传 ${files.length} 个文件(试运行,未发送任何请求)`);
    return;
  }

  // 幂等同步:先算本地 hash,批量查询服务端是否已存在,只传缺的
  let pending = files;
  if (flags.duplicate !== "keep" && !flags.dir) {
    // --dir 目标会在服务端创建目录/子相册,预检不能带副作用,直接上传由服务端按相册去重
    try {
      const hashes = await Promise.all(files.map(sha256File));
      // 带上目标相册:只把「目标相册里已有」的文件当作已存在(不同相册允许放同一张图)
      const { existing } = await call("POST", "/media/exists", { hashes, ...(flags.album ? { album: flags.album } : flags.dir ? { dir: flags.dir } : { album: null }) });
      const have = new Set(existing.map((x) => x.hash));
      pending = files.filter((_, i) => !have.has(hashes[i]));
      if (pending.length < files.length) console.log(`已存在 ${files.length - pending.length} 个文件,跳过`);
    } catch {
      /* 服务端不支持 /media/exists 时退回全量上传 */
    }
  }
  if (!pending.length) {
    console.log("全部文件已存在,无需上传");
    return;
  }

  const conc = Math.max(1, Math.min(32, Number(flags.concurrency) || 4));
  const q = qs({ album: flags.album, dir: flags.dir, storage: flags.storage, duplicate: flags.duplicate, keepName: flags["keep-name"] ? "1" : undefined, note: flags.note, concurrency: flags.concurrency });
  // 分片大小:--chunk-mb 优先,否则取服务端配置(UPLOAD_CHUNK_MB);0 = 不分片
  let chunkMb = flags["chunk-mb"] !== undefined ? Number(flags["chunk-mb"]) : NaN;
  if (!Number.isFinite(chunkMb)) {
    try {
      chunkMb = Number((await call("GET", "/auth/me")).features?.uploadChunkMb) || 0;
    } catch {
      chunkMb = 0;
    }
  }
  let idx = 0;
  let ok = 0;
  let dup = 0;
  const failed = [];
  const worker = async () => {
    while (idx < pending.length) {
      const f = pending[idx++];
      try {
        let r;
        if (chunkMb > 0 && fs.statSync(f).size > chunkMb * 1048576) {
          r = await uploadChunked(f, q, chunkMb);
        } else {
          const fd = new FormData();
          const blob = await fs.openAsBlob(f);
          fd.append("file", blob, path.basename(f));
          r = await call("POST", `/media/upload${q}`, fd);
        }
        const x = r.results[0];
        if (x.status === "created") {
          ok++;
          createdIds.push(x.id);
          console.log(`✓ ${f} -> ${x.link}`);
        } else if (x.status === "duplicate") {
          dup++;
          console.log(`= ${f} (已存在 ${x.link})`);
        } else {
          failed.push({ file: f, error: x.error });
          console.log(`✗ ${f}: ${x.error}`);
        }
      } catch (e) {
        failed.push({ file: f, error: e.message });
        console.log(`✗ ${f}: ${e.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: conc }, worker));
  console.log(`完成: 成功 ${ok}, 重复 ${dup}, 失败 ${failed.length}, 共 ${pending.length}`);
  if (flags.wait && createdIds.length) out(await waitMedia(createdIds));
  if (failed.length) {
    console.log("失败清单:");
    for (const x of failed.slice(0, 50)) console.log(`  ${x.file}: ${x.error}`);
    process.exitCode = ok + dup > 0 ? 3 : 1; // C3:部分失败 = 3,全部失败 = 1
  }
}

const HELP = `PicGalleryServer CLI ${VERSION}
认证: PGS_URL + (PGS_TOKEN 或 PGS_USER/PGS_PASSWORD)
      --password-stdin 从标准输入读密码;PGS_PASSWORD_FILE 从文件读
      pgs login 会把令牌保存到 ~/.config/pgs/credentials.json(权限 0600)

  login [--user 用户名] [--password-stdin]      登录并保存令牌
  logout [--all]                               删除本地保存的令牌;--all 同时让该账户所有设备的令牌失效
  status                                       系统状态(队列/空间/工具)
  status queue [--watch]                       队列状态(可 2 秒刷新)
  update-check [--force]                       检测 GitHub main 最新镜像版本(需 settings 权限)
  album list [--tree] [--parent 代码]          相册列表 / 树
  album info <code> | album status <code>      相册详情 / 状态
  album create <名称> [--parent 代码] [--public] [--storage local]
  album mount <绝对路径> [--name 名] [--parent 代码] [--public] [--no-recursive] [--no-readonly]
  album set <code> [--name 名] [--public|--private] [--cascade] [--parent 代码|root] [--readonly|--no-readonly] [--pin|--unpin] [--order N]
  album rm <code> [--delete-media [--purge --yes]]
         受管相册:默认文件移到上级;--delete-media 删除记录(受管文件会物理删除,需 media.purge)
         挂载相册:默认只解除挂载、保留源文件;只有 --delete-media --purge --yes 才删除真实文件(只读挂载须先 album set --no-readonly)
         WebDAV 相册:挂载根 --purge 一律拒绝;子相册 --purge 会删除云端目录
  album scan <code> [--wait]
  upload <文件/目录...> [--album 代码|--dir /绝对路径] [--storage local] [-c 并发]
         [--duplicate skip|keep] [--keep-name] [--note 文本] [--chunk-mb N] [-r] [--dry-run]
         注意:不带 --album/--dir 时,幂等去重是「全库比对」(只看你有权查看的相册),可能跳过本相册其实没有的文件;要按目标相册去重请显式给 --album
  import <服务器路径...> [--album|--dir|--storage] [-c 并发] [--background]   服务器本地路径复制导入(--background 转后台任务)
  similar <本地图片> | dupes [--album 代码]        以图搜图 / 库内查重
  compare <相册A> <相册B> [--min 90] [--recursive] [--out 文件.json]
                                   对比两个相册,找出 A 里 B 已有同样或更好版本的图片 ID
  media list [--album 代码] [-q 关键词] [--kind image|video] [--limit N] [--cursor C] [--all] [--json]
  media get <id> [--links] | media note <id> <文本> | media rename <id> <新文件名> | media rm <id> [--purge]
  media retention <id> default|forever|<天数1-3650>   视频兼容格式(转码 MP4)缓存留存时间
  media move <id,id,..> --album 代码|none | media reprocess <id,id,..>
  blocklist list | blocklist restore <id> | blocklist purge <id> | blocklist prune   清除源文件已不存在的记录
  key list | key set [--key 密钥] [--ttl never|24h|<小时>] [--label 标签] | key rm <id> | key rm --key 密钥 | key verify <密钥> [--media id]
  key rotate [id] [--keep-hours 24] [--key 新密钥]   轮换全局密钥,旧值在窗口内继续有效
  key file <媒体id> [--ttl never|24h|<小时>] [--label 标签]   为单个文件生成临时密钥(只对该文件有效) | key files <媒体id>   查看该文件的单文件密钥(含明文)
  share create --album <code> [--hours 24] [--share-password P] [--only image|video] [--allow-download] | share create --kind media --target <id> | share list | share rm <id>   在线分享(输出链接)
  pack --album <code> [--pack-password P] [--expire 48h|never] [--wait] | pack <id,id..> | pack ls | pack rm <id>   打包分享(ZIP 直链)
  jobs list | jobs get <id> | jobs retry <id> | jobs rm <id>                        后台任务
  fetch <urls.txt|-> [--album 代码] [--batch 200] [--notify none|errors|summary|each] [--wait] [--json]   直链批量入库(自动分批)
  batch delete|move|reprocess|note --album <code> [-q 词] [--kind k] [--to 代码|none] [--purge --yes] [--dry-run]   批量操作(先 count)
  mount ls | dav-check <url> [--user U] [--pw P]                                     挂载 / WebDAV 排查
  退出码: 0 成功 · 1 失败 · 2 用法错误 · 3 部分失败(upload / fetch / batch 有失败项但也有成功项)
  user list | user add <用户名> --pw 密码 [--role viewer|uploader|editor|curator|manager|admin]
  user set <用户名> [--role r] [--pw 新密码] [--disable|--enable] | user rm <用户名>
  settings get | settings set '<JSON补丁>' | settings icon <文件> | settings icon-reset
  reprocess                                    重新处理失败/待处理文件
  regenerate-derived                           重新生成全部缩略图/预览图
  version                                      显示版本
  archive upload <file.zip> | archive url <链接> [--album 代码] [--auto-sub] [--zip-password P] [--wait]   压缩包解压入库
  media wait <id...>                           等待处理完成(upload --wait 同样生效)
  profile add|use|rm <名> | profile list        多实例凭据
  backup [--out 清单.json]                      备份清单与一致性检查(不打包数据)

常用但容易忽略:duplicate=skip|keep 与 keepName;上传 ?wait=1;includeFailed=1 排查「传了看不到」;album=_unsorted 收件箱;
  GET /auth/me 的 features.uploadChunkMb;POST /auth/logout-all 全设备下线;x-request-id 报障定位。
`;

/** 轮询 GET /media?ids= 直到这些文件处理完(ready / failed) */
async function waitMedia(ids, timeoutMs = 30 * 60_000) {
  const end = Date.now() + timeoutMs;
  const done = new Map();
  const all = [...new Set(ids)];
  while (done.size < all.length) {
    const rest = all.filter((x) => !done.has(x)).slice(0, 200);
    const r = await call("GET", `/media${qs({ ids: rest.join(","), limit: 200, includeFailed: flags["no-failed"] ? undefined : 1 })}`);
    for (const m of r.items) if (m.status !== "pending") done.set(m.id, m.status);
    if (done.size >= all.length) break;
    if (Date.now() > end) throw new Error(`等待超时,仍有 ${all.length - done.size} 个文件未处理完`);
    await new Promise((res) => setTimeout(res, 1500));
  }
  const failed = [...done].filter(([, s]) => s === "failed").map(([id]) => id);
  if (failed.length) process.exitCode = failed.length < all.length ? 3 : 1;
  return { ready: done.size - failed.length, failed };
}

/** 压缩包:url 直链或本地 zip(自动分片、断点续传) */
async function archive(action, src) {
  const target = { album: flags.album, storage: flags.album ? undefined : flags.storage, autoSub: !!flags["auto-sub"] };
  if (!src || (action !== "upload" && action !== "url")) throw new Error("用法: archive upload <file.zip> | archive url <链接> [--album 代码] [--auto-sub] [--zip-password P] [--wait]");
  let job;
  if (action === "url") job = await call("POST", "/jobs/archive/fetch", { url: src, password: flags["zip-password"], ...target });
  else {
    const st = fs.statSync(src);
    const s = await call("POST", "/jobs/archive/init", { filename: path.basename(src), size: st.size, lastModified: st.mtimeMs, ...target });
    const have = new Set(s.received);
    const fd = fs.openSync(src, "r");
    try {
      for (let i = 0; i < s.total; i++) {
        if (have.has(i)) continue;
        const buf = Buffer.alloc(Math.min(s.chunkSize, st.size - i * s.chunkSize));
        fs.readSync(fd, buf, 0, buf.length, i * s.chunkSize);
        await call("PUT", `/jobs/archive/${s.jobId}/chunk?index=${i}`, buf, { timeoutMs: 600_000 });
        process.stderr.write(`\r分片 ${i + 1}/${s.total} `);
      }
    } finally {
      fs.closeSync(fd);
    }
    job = await call("POST", `/jobs/archive/${s.jobId}/complete`, { password: flags["zip-password"], album: flags.album, autoSub: !!flags["auto-sub"] });
  }
  out(flags.wait ? await waitJob(job.id) : job);
}

/** 多实例管理:把当前登录凭据按名字保存 / 切换 */
function profile(action, name) {
  const file = path.join(path.dirname(CRED_FILE), "profiles.json");
  let all = {};
  try {
    all = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    /* 尚无配置 */
  }
  const save = (p, v) => {
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
    fs.writeFileSync(p, JSON.stringify(v, null, 2), { mode: 0o600 });
    fs.chmodSync(p, 0o600);
  };
  if (action === "list" || !action) return out(Object.entries(all).map(([n, v]) => ({ name: n, url: v.url, current: SAVED?.token === v.token })));
  if (!name) throw new Error("用法: profile add <名> | profile use <名> | profile rm <名> | profile list");
  if (action === "add") {
    if (!SAVED) throw new Error("请先 pgs login,再 profile add");
    all[name] = SAVED;
  } else if (action === "use") {
    if (!all[name]) throw new Error(`没有这个 profile: ${name}`);
    save(CRED_FILE, all[name]);
    return out(`已切换到 ${name}(${all[name].url})`);
  } else if (action === "rm") delete all[name];
  else throw new Error("未知 profile 子命令");
  save(file, all);
  out("已保存");
}

/** 备份清单与一致性检查(不打包用户数据,见 README「备份与恢复」) */
async function backup() {
  const s = await call("GET", "/status");
  const list = {
    at: new Date().toISOString(), server: BASE, version: s.version, counts: s.counts, dataDir: s.config?.dataDir,
    include: ["数据库:PostgreSQL 用 pg_dump;SQLite 停服后拷贝 pgs.sqlite", "DATA_DIR/albums", "DATA_DIR/derived", "DATA_DIR/orig(如有)", "DATA_DIR/prompts", "DATA_DIR/branding", "DATA_DIR/secret.key", "挂载相册的源目录(在 DATA_DIR 之外,需单独备份)"],
    warnings: [...(s.counts?.pending ? [`仍有 ${s.counts.pending} 个文件处理中`] : []), ...(s.counts?.failed ? [`${s.counts.failed} 个文件处理失败`] : [])],
  };
  if (flags.out) fs.writeFileSync(flags.out, JSON.stringify(list, null, 2));
  out(flags.out ? `清单已写入 ${flags.out}` : list);
}

/** 轮询任务直到结束(done/failed/canceled/expired);完成后返回 jobDto */
async function waitJob(id) {
  for (;;) {
    const j = await call("GET", `/jobs/${encodeURIComponent(id)}`);
    if (["done", "failed", "canceled", "expired"].includes(j.status)) return j;
    if (!flags.json) process.stderr.write(`\r${j.title} ${j.status} ${j.progress?.doneFiles ?? 0}/${j.progress?.totalFiles ?? 0}   `);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

async function userByName(name) {
  const { users } = await call("GET", "/users");
  const u = users.find((x) => x.username === name || x.id === name);
  if (!u) throw new Error(`用户不存在: ${name}`);
  return u;
}

async function main() {
  const [cmd, sub, a1, ...more] = pos;
  switch (cmd) {
    case undefined:
    case "help":
      return console.log(HELP);
    case "version":
      return console.log(`pgs ${VERSION}`);
    case "login": {
      const body = { username: flags.user ?? process.env.PGS_USER ?? "admin", password: PASS };
      if (!body.password) throw new Error("请用 --password-stdin 或 PGS_PASSWORD 提供密码");
      const r = await call("POST", "/auth/login", body);
      fs.mkdirSync(path.dirname(CRED_FILE), { recursive: true });
      fs.writeFileSync(CRED_FILE, JSON.stringify({ url: BASE, token: r.token, username: r.user.username }, null, 2), { mode: 0o600 });
      console.log(`已登录 ${r.user.username}(${r.user.role}),令牌已保存到 ${CRED_FILE}`);
      return;
    }
    case "logout":
      if (flags.all) await call("POST", "/auth/logout-all", {});
      fs.rmSync(CRED_FILE, { force: true });
      return console.log("已删除本地保存的令牌");
    case "status":
      if (sub === "queue") {
        if (!flags.watch) return out(await call("GET", "/status/queue"));
        for (;;) {
          const q = await call("GET", "/status/queue");
          console.log(`${new Date().toLocaleTimeString()} 运行 ${q.running} / 等待 ${q.waiting} / 完成 ${q.done} / 失败 ${q.failed}`);
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
      return out(await call("GET", "/status"));
    case "update-check":
      return out(await call("GET", `/system/update${qs({ force: flags.force ? 1 : "" })}`));
    case "upload":
      return upload(pos.slice(1));
    case "import":
      return out(
        await call("POST", "/media/import", {
          paths: pos.slice(1), album: flags.album, dir: flags.dir, storage: flags.storage, concurrency: Number(flags.concurrency) || 4,
          duplicate: flags.duplicate, note: flags.note, recursive: !flags["no-recursive"], background: flags.background,
        }),
      );
    case "reprocess":
      return out(await call("POST", "/system/reprocess"));
    case "regenerate-derived":
      return out(await call("POST", "/system/regenerate-derived"));
    case "blocklist":
      switch (sub) {
        case undefined:
        case "list": {
          const r = await call("GET", "/blocklist");
          if (flags.json) return out(r.items);
          return table(
            r.items.map((b) => ({ id: b.id, filename: b.filename, album: b.albumName ?? b.albumCode ?? "", size: b.size, createdAt: b.createdAt })),
            ["id", "filename", "album", "size", "createdAt"],
          );
        }
        case "restore":
          return out(await call("POST", `/blocklist/${encodeURIComponent(a1)}/restore`));
        case "purge":
          return out(await call("DELETE", `/blocklist/${encodeURIComponent(a1)}`));
        case "prune":
          return out(await call("POST", "/blocklist/prune"));
        default:
          throw new Error("未知 blocklist 子命令");
      }
    case "album":
      switch (sub) {
        case undefined:
        case "list": {
          const r = await call("GET", `/albums${flags.tree ? "?tree=1" : flags.parent !== undefined ? `?parent=${encodeURIComponent(flags.parent)}` : ""}`);
          if (flags.tree) {
            const walk = (list, d) =>
              list.forEach((a) => {
                console.log(`${"  ".repeat(d)}${a.name}  [${a.code}] ${a.visibility} ${a.counts.media}项`);
                walk(a.children, d + 1);
              });
            return walk(r.albums, 0);
          }
          return table(
            r.albums.map((a) => ({ code: a.code, name: a.name, kind: a.kind, visibility: a.visibility, media: a.counts.media, parent: a.parent ?? "" })),
            ["code", "name", "kind", "visibility", "media", "parent"],
          );
        }
        case "info":
          return out(await call("GET", `/albums/${encodeURIComponent(a1)}`));
        case "status":
          return out(await call("GET", `/albums/${encodeURIComponent(a1)}/status`));
        case "create": {
          const r = await call("POST", "/albums", { name: a1, parent: flags.parent, storage: flags.storage, visibility: flags.public ? "public" : "private" });
          // C2:--json 只输出 {code,name},方便 `jq -r .code`
          return out(flags.json ? { code: r.code, name: r.name } : r);
        }
        case "mount":
          return out(await call("POST", "/albums/mount", { path: a1, name: flags.name, parent: flags.parent, visibility: flags.public ? "public" : "private", recursive: !flags["no-recursive"], readonly: flags["no-readonly"] ? false : flags.readonly === undefined ? true : flags.readonly }));
        case "set": {
          const patch = {};
          if (flags.name) patch.name = flags.name;
          if (flags.public) patch.visibility = "public";
          if (flags.private) patch.visibility = "private";
          if (flags.cascade) patch.cascade = true;
          if (flags.readonly !== undefined) patch.readonly = flags.readonly;
          if (flags["no-readonly"]) patch.readonly = false;
          if (flags.parent) patch.parent = flags.parent === "root" ? null : flags.parent;
          if (flags.pin) patch.pinned = true;
          if (flags.unpin) patch.pinned = false;
          // --order N:设置同级序号(该文件夹取 N,同级序号 ≥ N 的其它文件夹自动 +1)
          if (flags.order !== undefined) await call("POST", `/albums/${encodeURIComponent(a1)}/order`, { order: Number(flags.order) });
          if (!Object.keys(patch).length && flags.order !== undefined) return out(await call("GET", `/albums/${encodeURIComponent(a1)}`));
          const res = await call("PATCH", `/albums/${encodeURIComponent(a1)}`, patch);
          // 提示走 stderr,不污染 --json 的标准输出
          if (res?.cascadeSkipped) console.error(`提示:级联跳过了 ${res.cascadeSkipped} 个挂载 / WebDAV 相册(需要「挂载服务器目录」权限)`);
          return out(res);
        }
        case "rm": {
          // C4:--purge 会物理删除源文件(挂载相册仅当 --delete-media --purge 同时给出;WebDAV 子相册会删云端目录),必须 --yes 确认
          if (flags.purge && !flags["delete-media"]) throw new Error("--purge 必须与 --delete-media 一起使用(挂载相册默认只解除挂载、保留源文件)");
          if (flags.purge && !flags.yes) throw new Error("--purge 会物理删除真实文件且不可恢复,请加 --yes 确认。只读挂载请去掉 --purge 或先 album set --no-readonly 关闭只读");
          return out(await call("DELETE", `/albums/${encodeURIComponent(a1)}${qs({ media: flags["delete-media"] ? "delete" : "move", purge: flags.purge ? 1 : 0 })}`));
        }
        case "scan":
          return out(await call("POST", `/albums/${encodeURIComponent(a1)}/scan${qs({ wait: flags.wait ? 1 : 0 })}`));
        default:
          throw new Error("未知 album 子命令");
      }
    case "media":
      switch (sub) {
        case undefined:
        case "list": {
          const rows = [];
          let cursor = flags.cursor;
          for (;;) {
            const r = await call("GET", `/media${qs({ album: flags.album, q: flags.q, kind: flags.kind, limit: flags.limit ?? 50, cursor })}`);
            rows.push(...r.items);
            if (!flags.all || !r.nextCursor) break;
            cursor = r.nextCursor;
          }
          if (flags.json) return out(rows);
          return table(rows.map((i) => ({ id: i.id, kind: i.kind, filename: i.filename, album: i.album ?? "", status: i.status })), ["id", "kind", "filename", "album", "status"]);
        }
        case "get": {
          const d = await call("GET", `/media/${encodeURIComponent(a1)}`);
          if (flags.links) return out(d.links);
          return out(d);
        }
        case "wait":
          return out(await waitMedia([a1, ...more].filter(Boolean).flatMap((x) => x.split(","))));
        case "note":
          return out(await call("PATCH", `/media/${encodeURIComponent(a1)}`, { note: more.join(" ") }));
        case "rename":
          return out(await call("PATCH", `/media/${encodeURIComponent(a1)}`, { filename: more.join(" ") }));
        case "retention": {
          const v = more[0];
          if (v === undefined) throw new Error("用法: media retention <id> default|forever|<天数>");
          const days = v === "default" ? null : v === "forever" ? 0 : Number(v);
          return out(await call("PATCH", `/media/${encodeURIComponent(a1)}`, { compatRetentionDays: days }));
        }
        case "rm":
          return out(await call("DELETE", `/media/${encodeURIComponent(a1)}${qs({ purge: flags.purge ? 1 : 0 })}`));
        case "move":
          return out(await call("POST", "/media/batch", { action: "move", ids: a1.split(","), album: flags.album === "none" ? null : flags.album }));
        case "reprocess":
          return out(await call("POST", "/media/batch", { action: "reprocess", ids: a1.split(",") }));
        default:
          throw new Error("未知 media 子命令");
      }
    case "key":
      switch (sub) {
        case undefined:
        case "list":
          return table(
            (await call("GET", "/keys")).keys.map((k) => ({ id: k.id, hint: k.hint, label: k.label, expiresAt: k.expiresAt ?? "never", uses: k.useCount })),
            ["id", "hint", "label", "expiresAt", "uses"],
          );
        case "set": {
          const ttl = flags.ttl ?? "never";
          return out(
            await call("POST", "/keys", {
              key: flags.key, label: flags.label, expires: ttl === "never" ? "never" : ttl === "24h" ? "24h" : "custom", ttlHours: /^\d+$/.test(ttl) ? Number(ttl) : undefined,
            }),
          );
        }
        case "files": {
          if (!a1) throw new Error("用法: key files <媒体id>");
          return table(
            (await call("GET", `/media/${encodeURIComponent(a1)}/keys`)).keys.map((k) => ({ id: k.id, key: k.key, label: k.label, expiresAt: k.expiresAt ?? "never", uses: k.useCount })),
            ["id", "key", "label", "expiresAt", "uses"],
          );
        }
        case "file": {
          if (!a1) throw new Error("用法: key file <媒体id> [--ttl never|24h|<小时>] [--label 标签]");
          const ttl = flags.ttl ?? "24h";
          return out(
            await call("POST", `/media/${encodeURIComponent(a1)}/keys`, {
              label: flags.label, expires: ttl === "never" ? "never" : ttl === "24h" ? "24h" : "custom", ttlHours: /^\d+$/.test(ttl) ? Number(ttl) : undefined,
            }),
          );
        }
        case "rotate":
          return out(await call("POST", "/keys", { rotate: true, id: a1, keepHours: flags["keep-hours"] === undefined ? undefined : Number(flags["keep-hours"]), key: flags.key }));
        case "verify": {
          // 走 POST:明文密钥不进访问日志(B6)
          const k = flags.key ?? a1;
          if (!k) throw new Error("用法: key verify <密钥> [--media 媒体id]");
          return out(await call("POST", "/keys/verify", { key: k, media: flags.media }));
        }
        case "rm":
          return out(flags.key ? await call("POST", "/keys/revoke", { key: flags.key }) : await call("DELETE", `/keys/${encodeURIComponent(a1)}`));
        default:
          throw new Error("未知 key 子命令");
      }
    case "share": {
      // 在线分享(/online-shares)
      switch (sub) {
        case "create": {
          const album = flags.album ?? (flags.kind === "media" ? undefined : a1);
          const kind = flags.kind === "media" ? "media" : "album";
          const target = kind === "media" ? flags.target ?? a1 : album;
          if (!target) throw new Error("用法: share create --album <code> [--hours 24] [--share-password P] [--only image|video] [--allow-download] | share create --kind media --target <id>");
          const r = await call("POST", "/online-shares", { password: flags["share-password"], only: flags.only, allowDownload: flags["allow-download"], kind, target, hours: flags.hours ? Number(flags.hours) : undefined });
          return flags.json ? out(r) : console.log(r.url ?? r.share?.url ?? JSON.stringify(r));
        }
        case undefined:
        case "list": {
          const r = await call("GET", `/online-shares${qs({ kind: flags.kind, target: flags.target ?? flags.album })}`);
          return table(r.shares.map((x) => ({ id: x.id, kind: x.kind, target: x.target ?? x.title, expiresAt: x.expiresAt, views: x.views ?? x.viewCount, url: x.url })), ["id", "kind", "target", "expiresAt", "views", "url"]);
        }
        case "rm":
          if (!a1) throw new Error("用法: share rm <id>");
          return out(await call("DELETE", `/online-shares/${encodeURIComponent(a1)}`));
        default:
          throw new Error("未知 share 子命令");
      }
    }
    case "pack": {
      // 打包分享(/jobs/pack + /shares):相册或文件列表 → ZIP 直链,可加密码与过期
      switch (sub) {
        case "ls":
        case "list": {
          const r = await call("GET", "/shares");
          return table((r.items ?? r.shares ?? []).map((x) => ({ id: x.id, title: x.title, status: x.status, expiresAt: x.expiresAt ?? "never" })), ["id", "title", "status", "expiresAt"]);
        }
        case "rm":
          if (!a1) throw new Error("用法: pack rm <id>");
          return out(await call("DELETE", `/shares/${encodeURIComponent(a1)}`));
        default: {
          const body = {
            album: flags.album,
            ids: flags.album ? undefined : [sub, a1, ...more].filter(Boolean).flatMap((x) => String(x).split(",")),
            password: flags["pack-password"],
            expireHours: flags.expire === "never" ? null : flags.expire ? Number(String(flags.expire).replace(/h$/i, "")) : undefined,
          };
          if (!body.album && !body.ids.length) throw new Error("用法: pack --album <code> [--pack-password P] [--expire 48h|never] | pack <id,id..> | pack ls | pack rm <id>");
          const job = await call("POST", "/jobs/pack", body);
          if (!flags.wait) return out(job);
          return out(await waitJob(job.id));
        }
      }
    }
    case "jobs": {
      switch (sub) {
        case undefined:
        case "list":
          return table((await call("GET", "/jobs")).items.map((j) => ({ id: j.id, kind: j.kind, status: j.status, title: j.title, done: `${j.progress.doneFiles}/${j.progress.totalFiles}` })), ["id", "kind", "status", "title", "done"]);
        case "get":
          return out(await call("GET", `/jobs/${encodeURIComponent(a1)}`));
        case "retry":
          return out(await call("POST", `/jobs/${encodeURIComponent(a1)}/retry`, {}));
        case "rm":
          return out(await call("DELETE", `/jobs/${encodeURIComponent(a1)}`));
        default:
          throw new Error("未知 jobs 子命令");
      }
    }
    case "fetch": {
      // 直链批量入库:fetch urls.txt --album <code> [--batch 200] [--notify errors] [--wait] [--json]
      const file = sub;
      if (!file) throw new Error("用法: fetch <urls.txt|-> [--album 代码] [--batch 200] [--notify none|errors|summary|each] [--duplicate skip|keep] [--wait] [--json]");
      const text = file === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(file, "utf8");
      const urls = text.split(/\r?\n/).map((x) => x.trim()).filter((x) => x && !x.startsWith("#"));
      const size = Math.min(2000, Math.max(1, Number(flags.batch) || 2000));
      const created = [];
      const batchId = `cli-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const summary = { created: 0, duplicate: 0, failed: 0, jobs: 0 };
      for (let i = 0; i < urls.length; i += size) {
        // 每用户进行中最多 10 个 fetch 任务:满了就等一等再提交
        for (;;) {
          try {
            created.push(await call("POST", "/jobs/fetch", { urls: urls.slice(i, i + size), album: flags.album, dir: flags.dir, storage: flags.storage, duplicate: flags.duplicate, keepName: flags["keep-name"], note: flags.note, notify: flags.notify ?? "errors", batchId }));
            break;
          } catch (e) {
            if (e.status === 409 && flags.wait) await new Promise((r) => setTimeout(r, 3000));
            else throw e;
          }
        }
        if (!flags.json) console.log(`已提交 ${Math.min(i + size, urls.length)}/${urls.length}`);
      }
      if (!flags.wait) return out(flags.json ? created.map((j) => j.id) : `共 ${created.length} 个任务;pgs jobs list 查看进度`);
      for (const j of created) {
        const r = await waitJob(j.id);
        summary.jobs++;
        summary.created += r.stats?.created ?? 0;
        summary.duplicate += r.stats?.duplicate ?? 0;
        summary.failed += r.stats?.failed ?? 0;
        if (r.status === "failed") summary.failed += r.progress?.totalFiles ?? 0;
      }
      out(summary);
      if (summary.failed) process.exitCode = summary.created || summary.duplicate ? 3 : 1;
      return;
    }
    case "batch": {
      // 批量操作(/media/batch 的 scope 模式):batch delete|move|note --album <code> [-q 词] [--kind] [--to 代码|none] [--purge --yes] [--dry-run]
      if (!["delete", "move", "note", "reprocess"].includes(sub)) throw new Error("用法: batch delete|move|reprocess|note --album <code> [-q 关键词] [--kind image|video] [--to 代码|none] [--purge --yes] [--dry-run]");
      const scope = { album: flags.album, q: flags.q, kind: flags.kind, recursive: flags.recursive === true };
      const { affected, capped } = await call("POST", "/media/batch", { action: "count", scope });
      if (flags["dry-run"] || !affected) return out({ dryRun: !!flags["dry-run"], affected, capped });
      if (sub === "delete" && flags.purge && !flags.yes) throw new Error(`将物理删除 ${affected} 个文件,不可恢复;确认请加 --yes`);
      const body = { action: sub, scope, purge: sub === "delete" ? !!flags.purge : undefined, album: sub === "move" ? (flags.to === "none" ? null : flags.to) : undefined, note: sub === "note" ? a1 : undefined };
      if (sub === "move" && flags.to === undefined) throw new Error("batch move 需要 --to <相册代码|none>");
      const r = await call("POST", "/media/batch", body);
      out(r);
      const bad = (r.results ?? []).filter((x) => !x.ok).length || (r.failed ?? []).length;
      if (bad) process.exitCode = r.affected ? 3 : 1;
      return;
    }
    case "mount":
      if (sub === "ls" || sub === undefined) {
        const albums = await call("GET", "/albums");
        const rows = (albums.albums ?? albums.items ?? []).filter((x) => x.kind === "mounted" || x.storage === "webdav");
        const dav = await call("GET", "/webdav/mounts").catch(() => ({ mounts: [] }));
        if (flags.json) return out({ albums: rows, webdav: dav.mounts });
        table(rows.map((x) => ({ code: x.code, name: x.name, kind: x.kind, storage: x.storage, root: x.rootPath ?? "" })), ["code", "name", "kind", "storage", "root"]);
        if (dav.mounts?.length) {
          console.log("\nWebDAV 连接:");
          table(dav.mounts.map((m) => ({ id: m.id, url: m.url, username: m.username })), ["id", "url", "username"]);
        }
        return;
      }
      throw new Error("用法: mount ls");
    case "similar": {
      const fd = new FormData();
      fd.append("file", await fs.openAsBlob(sub), path.basename(sub));
      return out(await call("POST", "/similar/by-upload", fd));
    }
    case "compare": {
      if (!sub || !a1) throw new Error("用法: pgs compare <相册A> <相册B> [--min 90] [--recursive] [--out 文件]");
      let r = await call("GET", `/similar/compare${qs({ a: sub, b: a1, min: flags.min, recursive: flags.recursive ? 1 : "", file: flags.out ? 1 : "" })}`, undefined, { timeoutMs: 600_000 });
      if (r.file) {
        const full = await fetch(`${BASE}${r.file.url}`, { headers: { authorization: AUTH, "user-agent": `pgs-cli/${VERSION}` } });
        if (!full.ok) throw new Error(`下载对比报告失败: HTTP ${full.status}`);
        const text = await full.text();
        if (!flags.out) r = JSON.parse(text);
        else {
          fs.writeFileSync(flags.out, text);
          console.error(`完整结果已写入 ${flags.out}`);
          delete r.file;
        }
      }
      return out(r);
    }
    case "dupes":
      return out(await call("GET", `/similar/duplicates${qs({ album: flags.album })}`));
    case "archive":
      return archive(sub, a1);
    case "profile":
      return profile(sub, a1);
    case "backup":
      return backup();
    case "dav-check": {
      // 复用 POST /webdav/browse 做连通性与权限自检;密码走 --pw 或环境变量 PGS_DAV_PASSWORD
      if (!sub) throw new Error("用法: dav-check <url> [--user 用户名] [--pw 密码] [--name 子路径]");
      const r = await call("POST", "/webdav/browse", { url: sub, username: flags.user ?? "", password: flags.pw ?? process.env.PGS_DAV_PASSWORD ?? "", path: flags.name ?? "" });
      return out(flags.json ? r : { ok: true, path: r.path, dirs: (r.dirs ?? r.entries ?? []).length });
    }
    case "user":
      switch (sub) {
        case undefined:
        case "list":
          return table(
            (await call("GET", "/users")).users.map((u) => ({ id: u.id, username: u.username, role: u.role, disabled: u.disabled, source: u.source })),
            ["id", "username", "role", "disabled", "source"],
          );
        case "add":
          return out(await call("POST", "/users", { username: a1, password: flags.pw, role: flags.role ?? "viewer" }));
        case "set": {
          const u = await userByName(a1);
          const patch = {};
          if (flags.role) patch.role = flags.role;
          if (flags.pw) patch.password = flags.pw;
          if (flags.disable) patch.disabled = true;
          if (flags.enable) patch.disabled = false;
          return out(await call("PATCH", `/users/${u.id}`, patch));
        }
        case "rm":
          return out(await call("DELETE", `/users/${(await userByName(a1)).id}`));
        default:
          throw new Error("未知 user 子命令");
      }
    case "settings":
      switch (sub) {
        case undefined:
        case "get":
          return out(await call("GET", "/settings"));
        case "set":
          return out(await call("PUT", "/settings", JSON.parse(a1)));
        case "icon": {
          const fd = new FormData();
          fd.append("icon", new Blob([fs.readFileSync(a1)]), path.basename(a1));
          return out(await call("POST", "/settings/icon", fd));
        }
        case "icon-reset":
          return out(await call("DELETE", "/settings/icon"));
        default:
          throw new Error("未知 settings 子命令");
      }
    default:
      console.log(HELP);
      process.exitCode = 2;
  }
}

main().catch((e) => {
  console.error(`错误: ${e.message}`);
  process.exit(1);
});
