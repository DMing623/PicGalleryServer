#!/usr/bin/env node
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
/**
 * 视频拖动进度条(HTTP Range)链路诊断 —— 零依赖,Node >= 22。
 *
 * 用途:定位「拖动进度条无效 / 播放退化成 200 全量下载」到底是哪一层吞了 Range
 *   浏览器 → [Cloudflare/CDN] → [VPS 上的 Nginx/宝塔/1Panel] → 应用(PicGalleryServer)
 *
 * 用法:
 *   node scripts/check-range.mjs https://pgs.example.com --user admin --password '***'
 *   node scripts/check-range.mjs https://pgs.example.com --user admin --password '***' --origin-ip 1.2.3.4
 *   PGS_USER=admin PGS_PASSWORD=*** node scripts/check-range.mjs https://pgs.example.com --id <mediaId>
 *
 * 选项:
 *   --user/--password   管理员(或有原文件权限的用户)Basic 认证;也可用环境变量 PGS_USER / PGS_PASSWORD
 *   --id <mediaId>      指定要测的视频,默认取第一个视频
 *   --origin-ip <ip>    同时绕过 CDN 直连源站(保持 Host/SNI 为站点域名,跳过证书校验),与公网结果对比
 *   --insecure          公网探测也跳过证书校验
 *   --json              额外输出 JSON 结果
 *
 * 只读取响应头(拿到头就断开连接),不会下载视频本体。
 * 注意:首次请求某个 MP4 时,服务端可能需要 FFmpeg 生成 Fast Start 派生文件(耗时 + 占用 cache/video/)。
 *
 * 退出码:0 全部通过;1 有探测失败;2 参数/认证/网络错误。
 */
import http from "node:http";
import https from "node:https";
import { parseArgs } from "node:util";

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    user: { type: "string" },
    password: { type: "string" },
    id: { type: "string" },
    "origin-ip": { type: "string" },
    insecure: { type: "boolean", default: false },
    json: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (opt.help || positionals.length < 1) {
  console.log("用法: node scripts/check-range.mjs <站点URL> [--user u --password p] [--id mediaId] [--origin-ip IP] [--insecure] [--json]");
  process.exit(opt.help ? 0 : 2);
}

const BASE = new URL(positionals[0]);
const USER = opt.user ?? process.env.PGS_USER ?? "";
const PASS = opt.password ?? process.env.PGS_PASSWORD ?? "";
const AUTH = USER ? "Basic " + Buffer.from(`${USER}:${PASS}`).toString("base64") : "";
const say = (...a) => console.log(...a);

/** 发请求,只读响应头(可选读取正文),随后立刻断开。ip 指定时绕过 DNS 直连该 IP(SNI/Host 仍为站点域名) */
function request(url, { method = "GET", headers = {}, ip, insecure = false, readBody = false, timeoutMs = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === "https:" ? https : http;
    const req = lib.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === "https:" ? 443 : 80),
        path: u.pathname + u.search,
        method,
        headers: { host: u.host, "accept-encoding": "identity", ...headers },
        servername: u.hostname,
        rejectUnauthorized: !insecure,
        lookup: ip
          ? (_h, o, cb) => {
              const family = ip.includes(":") ? 6 : 4;
              // Node 20+ 的 autoSelectFamily 会以 all:true 调用 lookup,必须返回数组
              if (o && o.all) cb(null, [{ address: ip, family }]);
              else cb(null, ip, family);
            }
          : undefined,
        timeout: timeoutMs,
      },
      (res) => {
        const h = Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : String(v)]));
        if (!readBody) {
          res.destroy();
          return resolve({ status: res.statusCode ?? 0, headers: h, body: "" });
        }
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: h, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end();
  });
}

async function api(target, path) {
  const r = await request(new URL(path, BASE).toString(), { ...target.net, headers: { authorization: AUTH }, readBody: true });
  if (r.status !== 200) throw new Error(`${path} → HTTP ${r.status}(检查 --user/--password)`);
  const j = JSON.parse(r.body);
  if (!j.ok) throw new Error(`${path} → ${j.error?.message ?? "api error"}`);
  return j.data;
}

const HINT_HEADERS = ["server", "via", "cf-ray", "cf-cache-status", "x-cache", "x-pgs-range", "x-pgs-faststart", "content-encoding", "age"];

async function probeTarget(target, media) {
  const results = [];
  const detail = await api(target, `/api/v1/media/${media.id}`);
  const streamUrl = new URL(detail.streamUrl, BASE).toString();
  const size = Number(media.size) || 0;
  const mid = size > 8 * 1024 * 1024 ? Math.floor(size / 2) : 1024;
  const browser = { authorization: AUTH, "sec-fetch-dest": "video", referer: BASE.origin + "/", "user-agent": "Mozilla/5.0 PGS-check-range" };

  const add = (name, ok, note, r) =>
    results.push({
      name,
      ok,
      note,
      status: r?.status,
      hints: r ? Object.fromEntries(HINT_HEADERS.filter((k) => r.headers[k] !== undefined).map((k) => [k, r.headers[k]])) : undefined,
    });

  let r = await request(streamUrl, { ...target.net, headers: { ...browser, range: "bytes=0-" } });
  add("起播 Range: bytes=0-", r.status === 206 && !!r.headers["content-range"], `HTTP ${r.status} content-range=${r.headers["content-range"] ?? "(无)"} content-length=${r.headers["content-length"] ?? "?"}`, r);

  r = await request(streamUrl, { ...target.net, headers: { ...browser, range: `bytes=${mid}-` } });
  const m = /^bytes (\d+)-/.exec(r.headers["content-range"] ?? "");
  add(`拖动 Range: bytes=${mid}-`, r.status === 206 && !!m && Number(m[1]) === mid, `HTTP ${r.status} content-range=${r.headers["content-range"] ?? "(无)"}`, r);

  r = await request(streamUrl, { ...target.net, method: "HEAD", headers: { ...browser, range: "bytes=0-1" } });
  add("HEAD + Range: bytes=0-1", r.status === 206, `HTTP ${r.status}`, r);

  // 条件头指纹:应用对匹配的 If-None-Match 必回 304。得不到 304 ⇒ 链路整站剥离了请求条件头(典型 Nginx proxy_cache)
  const thumbUrl = new URL(`/api/v1/media/${media.id}/thumb`, BASE).toString();
  const t1 = await request(thumbUrl, { ...target.net, headers: { authorization: AUTH } });
  if (t1.headers.etag && t1.status === 200) {
    const t2 = await request(thumbUrl, { ...target.net, headers: { authorization: AUTH, "if-none-match": t1.headers.etag } });
    add("条件头透传 If-None-Match → 304", t2.status === 304, `HTTP ${t2.status}(应用对匹配 ETag 必回 304)`, t2);
  }
  return results;
}

function printTarget(title, results) {
  say(`\n=== ${title} ===`);
  for (const r of results) {
    say(`${r.ok ? "  ✓" : "  ✗"} ${r.name}\n      ${r.note}`);
    if (!r.ok && r.hints) say(`      头: ${JSON.stringify(r.hints)}`);
  }
}

async function main() {
  const pub = { name: `公网 ${BASE.host}`, net: { insecure: opt.insecure } };
  const targets = [pub];
  if (opt["origin-ip"]) targets.push({ name: `源站直连 ${opt["origin-ip"]}(绕过 CDN)`, net: { ip: opt["origin-ip"], insecure: true } });

  let media;
  if (opt.id) {
    const d = await api(pub, `/api/v1/media/${opt.id}`);
    media = { id: opt.id, size: d.size ?? 0, filename: d.filename };
  } else {
    const list = await api(pub, "/api/v1/media?kind=video&limit=1");
    media = list.items?.[0];
    if (!media) throw new Error("站点里没有视频可测");
  }
  say(`目标视频: ${media.id} ${media.filename ?? ""} (${media.size} bytes)`);

  const out = {};
  for (const t of targets) {
    out[t.name] = await probeTarget(t, media);
    printTarget(t.name, out[t.name]);
  }

  const pass = (rs) => rs.every((x) => x.ok);
  const rangeOk = (rs) => rs.filter((x) => x.name.includes("Range")).every((x) => x.ok);
  const [pubR, orgR] = targets.map((t) => out[t.name]);
  const server = (pubR[0]?.hints?.server ?? "").toLowerCase();
  const viaCf = server.includes("cloudflare") || !!pubR[0]?.hints?.["cf-ray"];
  let verdict;
  if (pass(pubR) && (!orgR || pass(orgR))) {
    verdict = "OK:Range 全链路正常,拖动进度条应当有效。";
  } else if (orgR) {
    if (!pass(orgR)) {
      verdict =
        "【源站这一层就有问题】绕过 CDN 直连源站同样不是 206/304 → 吞 Range 的是 VPS 上的 Nginx/宝塔/1Panel 等反代(或更靠前的一层),改 Cloudflare 规则无效。\n" +
        "  请在 VPS 上执行:  nginx -T 2>/dev/null | grep -n -E 'proxy_cache|proxy_set_header +(Range|If-)|slice|server_name'\n" +
        "  (宝塔:/www/server/nginx/conf/proxy.conf 在 http 级默认 `proxy_cache cache_one`,面板缓存开关显示关闭也不会覆盖,站点内须显式 proxy_cache off;)\n" +
        "  处理:站点内显式 proxy_cache off,并给 /api/v1/media/ 单独 location 透传 Range、再加 `location = /api/v1/media` 避免 301(见 README「首次用域名反代」)。";
    } else if (!rangeOk(pubR)) {
      verdict = `【公网这一层有问题】源站直连正常、经公网域名异常 → 吞 Range 的是 CDN${viaCf ? "(Cloudflare)" : ""}:检查缓存规则是否对 /api/v1/media/ 设为 Bypass、是否有压缩/Polish/Rocket Loader/Transform 规则。`;
    } else {
      verdict = "Range 正常,但条件头(If-None-Match)在公网链路未被透传,检查 CDN/反代的缓存设置。";
    }
  } else {
    verdict = "有探测失败。加上 --origin-ip <源站公网IP> 重跑可自动区分是「CDN」还是「源站反代」吞的 Range。" + (viaCf ? "(响应来自 Cloudflare)" : "");
  }
  say(`\n结论: ${verdict}\n`);
  if (opt.json) console.log(JSON.stringify({ media: media.id, results: out, verdict }, null, 2));
  process.exit(targets.every((t) => pass(out[t.name])) ? 0 : 1);
}

main().catch((e) => {
  console.error("错误:", e.message);
  process.exit(2);
});
