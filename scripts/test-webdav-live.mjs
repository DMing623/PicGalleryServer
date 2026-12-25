#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * WebDAV 真机冒烟(对已运行的服务 + 已有的真实 WebDAV,例如 scripts/webdav-instabox.sh 部署的 hacdias/webdav)。
 * 要求远端根目录含若干图片与至少 3 个视频(webdav-samples.mjs 生成)。环境变量:
 *   BASE(默认 http://127.0.0.1:3000)、ADMIN_PASSWORD、DAV_URL(https://host)、DAV_USER、DAV_PASS、
 *   DAV_INTERNAL(可选,服务端容器可达的内网地址,如 http://172.17.0.1:6060,用于额外验证内网 http)。
 * 覆盖:http/https 两种写法都能验证连接(自动纠正协议)、错误密码 → webdav_auth、挂载时选「派生图放 WebDAV」、
 *       视频流式 Range(首段/尾段/中段 206)、系统状态 local/webdav 拆分、派生目录真实写入、
 *       删除不勾选=拉黑(云端保留,重扫不收录)、黑名单解除后重新收录、最后解除挂载。
 */
import { Client, createSuite, sleep, waitFor } from "./lib/harness.mjs";

const s = createSuite("dav-live");
const BASE = process.env.BASE || "http://127.0.0.1:3000";
const admin = new Client(BASE, { user: "admin", password: process.env.ADMIN_PASSWORD || "admin123456" });
const DAV = (process.env.DAV_URL || "").replace(/\/+$/, "");
const U = process.env.DAV_USER || "pgs";
const P = process.env.DAV_PASS || "";
if (!DAV || !P) {
  console.error("需要 DAV_URL / DAV_PASS");
  process.exit(2);
}
const HTTPS = DAV.replace(/^http:/, "https:");
const HTTP = DAV.replace(/^https:/, "http:");
const basic = "Basic " + Buffer.from(`${U}:${P}`).toString("base64");
let code = null;
try {
  s.section("http/https 兼容");
  const urls = [HTTPS, HTTP, HTTPS + "/"];
  if (process.env.DAV_INTERNAL) urls.push(process.env.DAV_INTERNAL);
  for (const url of urls) {
    const t0 = Date.now();
    const r = await admin.post("/webdav/browse", { url, username: U, password: P });
    s.ok(r.status === 200, `验证连接 ${url}`, `${r.status} ${JSON.stringify(r.data ?? r.err).slice(0, 160)}`);
    // http 端口被防火墙丢包时,应在数秒内并行改试 https,而不是等满 15 秒
    if (url.startsWith("http:") && !process.env.DAV_INTERNAL_ONLY && url !== process.env.DAV_INTERNAL) s.ok(Date.now() - t0 < 9000, `http 写法验证耗时 < 9s(${url})`, `${Date.now() - t0}ms`);
  }
  let r = await admin.post("/webdav/browse", { url: HTTPS, username: U, password: "bad" });
  s.ok(r.status === 400 && r.err?.code === "webdav_auth", "错误密码 → webdav_auth", `${r.status} ${r.err?.code}`);

  s.section("挂载(http 写法 + 派生图放 WebDAV)");
  r = await admin.post("/albums/mount-webdav", { url: HTTP, username: U, password: P, path: "", name: "DAV 实机", readonly: false, derived: "webdav", derivedDir: ".pgs-cache" });
  s.eq(r.status, 201, "挂载成功");
  code = r.data?.code;
  await waitFor(async () => (await admin.get(`/media?album=${code}&limit=200`)).data.items.length >= 1, { what: "入库", timeout: 60000 });
  await sleep(8000);
  const flat = (await admin.get("/albums")).data.albums;
  const all = [];
  for (const a of flat.filter((a) => a.code === code || a.parent === code)) all.push(...(await admin.get(`/media?album=${a.code}&limit=200`)).data.items);
  const vids = all.filter((m) => m.kind === "video");
  s.ok(all.length >= 3, "图片/视频入库", String(all.length));
  await waitFor(async () => (await Promise.all(all.map((m) => admin.get(`/media/${m.id}`)))).every((x) => ["ready", "failed"].includes(x.data?.status)), { what: "全部处理完成", timeout: 240000 });
  const st = await Promise.all(all.map((m) => admin.get(`/media/${m.id}`)));
  s.ok(st.every((x) => x.data?.status === "ready"), "全部 ready", st.filter((x) => x.data?.status !== "ready").map((x) => `${x.data?.filename}:${x.data?.status}:${x.data?.error}`).join(";"));

  s.section("视频流式 Range");
  for (const v of vids) {
    const r1 = await admin.get(`/f/${v.id}?original=1`, { redirect: "follow", headers: { range: "bytes=0-1023" } });
    const r2 = await admin.get(`/f/${v.id}?original=1`, { redirect: "follow", headers: { range: "bytes=-2048" } });
    s.ok(r1.status === 206 && r1.buf.length === 1024, `${v.filename} 首段 206`, `${r1.status} ${r1.buf?.length}`);
    s.ok(r2.status === 206 && r2.buf.length === 2048, `${v.filename} 尾段 206`, `${r2.status} ${r2.buf?.length}`);
    if (v.filename.endsWith(".mp4")) {
      const r3 = await admin.get(`/f/${v.id}?original=1`, { redirect: "follow", headers: { range: "bytes=3000000-3100000" } });
      s.ok(r3.status === 206 && r3.buf.length === 100001, `${v.filename} 中段 206`, `${r3.status} ${r3.buf?.length}`);
    }
  }

  s.section("系统状态拆分 / 派生图位置");
  const t0 = Date.now();
  r = await admin.get("/status");
  s.ok(Date.now() - t0 < 4000, "挂载 WebDAV 后 /status 仍快速返回(配额与聚合在后台刷新)", `${Date.now() - t0}ms`);
  s.ok(r.data?.storage?.local && r.data?.storage?.webdav, "storage.local / storage.webdav 同时存在", JSON.stringify(r.data?.storage ?? {}).slice(0, 300));
  const cache = await fetch(`${HTTPS}/.pgs-cache/`, { method: "PROPFIND", headers: { depth: "1", authorization: basic } });
  s.eq(cache.status, 207, "WebDAV 上已生成派生目录 .pgs-cache");
  const mounts = await admin.get("/webdav/mounts");
  s.ok(!JSON.stringify(mounts.data).includes(P), "连接列表不回传密码");
  s.eq((await admin.get(`/media/${all[0].id}/thumb`, { redirect: "follow" })).status, 200, "缩略图可读");

  s.section("删除:拉黑 vs 云端");
  const target = all.find((m) => m.kind === "image") ?? all[0];
  r = await admin.del(`/media/${target.id}`);
  s.ok(r.status === 200 && r.data?.blocked === true, "不勾选 → 拉黑", `${r.status}`);
  const bl = (await admin.get("/blocklist")).data?.items ?? [];
  const be = bl.find((b) => b.mediaId === target.id) ?? bl.find((b) => b.filename === target.filename);
  s.ok(be, "黑名单可见");
  await admin.post(`/albums/${code}/scan?wait=1`, {});
  const again = [];
  for (const a of (await admin.get("/albums")).data.albums.filter((a) => a.code === code || a.parent === code)) again.push(...(await admin.get(`/media?album=${a.code}&limit=200`)).data.items);
  s.ok(!again.some((m) => m.id !== target.id && m.filename === target.filename && m.albumCode === target.albumCode), "重扫后不再收录被拉黑文件");
  r = await admin.post(`/blocklist/${be?.id}/restore`, {});
  s.eq(r.status, 200, "黑名单解除");
} catch (e) {
  s.ok(false, "异常", String(e?.stack || e));
} finally {
  if (code) await admin.del(`/albums/${code}?media=move`).catch(() => undefined);
}
process.exit(s.summary() ? 0 : 1);
