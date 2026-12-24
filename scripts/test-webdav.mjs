#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * WebDAV 挂载端到端测试。环境变量:BASE、ADMIN_PASSWORD。
 *  - 默认:进程内起一个最小 WebDAV 服务(Basic 认证,支持 PROPFIND/GET(Range)/PUT/MKCOL/DELETE),完全自包含;
 *  - 真机:设置 DAV_URL / DAV_USER / DAV_PASS 则改测外部服务(例如 scripts/webdav-instabox.sh 部署的 hacdias/webdav),
 *    此时要求远端根目录里至少有一张图片,且测试会在其下创建并删除 pgs-test-<随机> 子目录。
 * 覆盖:认证失败/不可达的错误码 → 验证连接并浏览目录 → 挂载并扫描(嵌套子相册、缩略图、原图、Range)→
 *       向 WebDAV 相册上传(远端落盘)→ 只读拒绝写入 → 新建子相册(远端 MKCOL)→ 远端删除后重扫(软删除)→ purge 删除远端文件。
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { Client, createSuite, sleep, waitFor } from "./lib/harness.mjs";

const s = createSuite("webdav");
const BASE = process.env.BASE || "http://127.0.0.1:3000";
const admin = new Client(BASE, { user: "admin", password: process.env.ADMIN_PASSWORD || "admin123456" });
const anon = new Client(BASE);

const png = (i = 0) => sharp({ create: { width: 80, height: 60, channels: 3, background: { r: (i * 61) % 255, g: 100, b: 180 } } }).png().toBuffer();

/* ---------- 进程内最小 WebDAV ---------- */
const USER = process.env.DAV_USER || "tester";
const PASS = process.env.DAV_PASS || "p@ss:w0rd";
let dav = null;
let davUrl = process.env.DAV_URL || "";
const external = !!davUrl;
let root = "";
if (!external) {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "pgs-dav-"));
  fs.mkdirSync(path.join(root, "trip", "alps"), { recursive: true });
  fs.writeFileSync(path.join(root, "a.png"), await png(1));
  fs.writeFileSync(path.join(root, "trip", "b.png"), await png(2));
  fs.writeFileSync(path.join(root, "trip", "alps", "c.png"), await png(3));
  fs.writeFileSync(path.join(root, "trip", "notes.txt"), "not an image");
  const esc = (x) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  dav = http.createServer(async (req, res) => {
    const want = "Basic " + Buffer.from(`${USER}:${PASS}`).toString("base64");
    if (req.headers.authorization !== want) {
      res.writeHead(401, { "www-authenticate": 'Basic realm="t"' });
      return res.end();
    }
    const rel = decodeURIComponent(new URL(req.url, "http://x").pathname);
    const abs = path.join(root, rel);
    if (!abs.startsWith(root)) {
      res.writeHead(403);
      return res.end();
    }
    const st = fs.statSync(abs, { throwIfNoEntry: false });
    const entry = (p, stt) =>
      `<D:response><D:href>${esc(encodeURI(p))}</D:href><D:propstat><D:prop>` +
      (stt.isDirectory() ? "<D:resourcetype><D:collection/></D:resourcetype>" : `<D:resourcetype/><D:getcontentlength>${stt.size}</D:getcontentlength>`) +
      `<D:getlastmodified>${stt.mtime.toUTCString()}</D:getlastmodified></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
    if (req.method === "PROPFIND") {
      if (!st) {
        res.writeHead(404);
        return res.end();
      }
      let body = entry(rel, st);
      if (st.isDirectory() && req.headers.depth !== "0") {
        for (const n of fs.readdirSync(abs)) body += entry(path.posix.join(rel, n) + (fs.statSync(path.join(abs, n)).isDirectory() ? "/" : ""), fs.statSync(path.join(abs, n)));
      }
      res.writeHead(207, { "content-type": "application/xml" });
      return res.end(`<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">${body}</D:multistatus>`);
    }
    if (req.method === "GET" || req.method === "HEAD") {
      if (!st || st.isDirectory()) {
        res.writeHead(404);
        return res.end();
      }
      const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
      if (m) {
        const a = Number(m[1]), b = m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
        res.writeHead(206, { "content-range": `bytes ${a}-${b}/${st.size}`, "content-length": b - a + 1, "accept-ranges": "bytes" });
        return fs.createReadStream(abs, { start: a, end: b }).pipe(res);
      }
      res.writeHead(200, { "content-length": st.size, "accept-ranges": "bytes" });
      return req.method === "HEAD" ? res.end() : fs.createReadStream(abs).pipe(res);
    }
    if (req.method === "PUT") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      if (!fs.existsSync(path.dirname(abs))) {
        res.writeHead(409);
        return res.end();
      }
      fs.writeFileSync(abs, Buffer.concat(chunks));
      res.writeHead(201);
      return res.end();
    }
    if (req.method === "MKCOL") {
      if (st) {
        res.writeHead(405);
        return res.end();
      }
      fs.mkdirSync(abs);
      res.writeHead(201);
      return res.end();
    }
    if (req.method === "DELETE") {
      fs.rmSync(abs, { recursive: true, force: true });
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(405);
    res.end();
  });
  await new Promise((r) => dav.listen(0, "127.0.0.1", r));
  davUrl = `http://127.0.0.1:${dav.address().port}`;
}
const creds = { url: davUrl, username: USER, password: PASS };
const remote = (rel, init = {}) =>
  fetch(`${davUrl.replace(/\/+$/, "")}/${rel}`, { ...init, headers: { authorization: "Basic " + Buffer.from(`${USER}:${PASS}`).toString("base64"), ...(init.headers || {}) } });

const albumsFlat = async () => (await admin.get("/albums")).data.albums;
const mediaOf = async (album) => (await admin.get(`/media?album=${album}&limit=200`)).data.items;
let mountedCode = null;

try {
  s.section("权限与错误码");
  s.ok([401, 403].includes((await anon.post("/webdav/browse", creds)).status), "游客不可浏览 WebDAV");
  let r = await admin.post("/webdav/browse", { ...creds, password: "wrong-password" });
  s.ok(r.status === 400 && r.err?.code === "webdav_auth", "密码错误 → webdav_auth", `${r.status} ${r.err?.code}`);
  r = await admin.post("/webdav/browse", { ...creds, url: "http://127.0.0.1:9" });
  s.ok(r.status === 400 && r.err?.code === "webdav_unreachable", "地址不可达 → webdav_unreachable", `${r.status} ${r.err?.code}`);
  s.eq((await admin.post("/webdav/browse", { ...creds, url: "ftp://x" })).status, 400, "只接受 http/https 地址");
  s.eq((await admin.post("/albums", { name: "dav", storage: "webdav" })).status, 400, "不能直接创建顶层 webdav 相册");

  s.section("验证连接与浏览");
  r = await admin.post("/webdav/browse", creds);
  s.eq(r.status, 200, "验证连接成功");
  s.ok(Array.isArray(r.data?.dirs), "返回子目录列表");
  if (!external) {
    s.ok(r.data.dirs.includes("trip") && r.data.files === 1, "根目录:1 个子目录 trip、1 个文件", JSON.stringify(r.data));
    r = await admin.post("/webdav/browse", { ...creds, path: "trip" });
    s.eq(r.data?.dirs, ["alps"], "进入 trip:子目录 alps");
  }

  s.section("挂载并扫描");
  const subRel = external ? "" : "trip";
  r = await admin.post("/albums/mount-webdav", { ...creds, path: subRel, name: "DAV 测试", readonly: false });
  s.eq(r.status, 201, "挂载成功");
  mountedCode = r.data?.code;
  s.eq(r.data?.storage, "webdav", "相册存储为 webdav");
  s.ok(!JSON.stringify(r.data).includes(PASS), "接口不回传密码");
  s.eq((await admin.post("/albums/mount-webdav", { ...creds, path: subRel })).status, 409, "重复挂载 → 409");
  await waitFor(async () => (await albumsFlat()).some((a) => a.parent === mountedCode) || external, { what: "子相册生成", timeout: 60_000 });
  await waitFor(async () => (await mediaOf(mountedCode)).length > 0, { what: "媒体入库", timeout: 60_000 });
  const items = await mediaOf(mountedCode);
  if (!external) {
    s.eq(items.length, 1, "trip 下 1 张图(notes.txt 被忽略)");
    const kids = (await albumsFlat()).filter((a) => a.parent === mountedCode);
    s.eq(kids.map((k) => k.name), ["alps"], "子目录映射为子相册 alps");
    s.eq((await mediaOf(kids[0].code)).length, 1, "子相册里有 c.png");
  }
  const id = items[0].id;
  await waitFor(async () => (await admin.get(`/media/${id}`)).data?.status === "ready", { what: "派生图完成", timeout: 90_000 });
  r = await admin.get(`/f/${id}`, { redirect: "follow" });
  s.ok(r.status === 200 && /image\//.test(r.headers?.get?.("content-type") ?? "image/"), "预览图可读", String(r.status));
  r = await admin.get(`/f/${id}?original=1`, { redirect: "follow" });
  s.eq(r.status, 200, "原图可读(经 WebDAV 回源)");
  const full = r.buf?.length ?? 0;
  r = await admin.get(`/f/${id}?original=1`, { redirect: "follow", headers: { range: "bytes=0-9" } });
  s.ok(r.status === 206 && r.buf.length === 10 && full > 10, "Range 回源返回 206 / 10 字节", `${r.status} ${r.buf?.length}`);

  s.section("上传 / 只读 / 子相册 / 删除");
  const up = await admin.upload({ album: mountedCode }, [{ data: await png(9), filename: "uploaded.png" }]);
  s.ok(up.data?.summary?.created === 1, "上传到 WebDAV 相册成功", JSON.stringify(up.data?.summary ?? up.err));
  const upKey = (await admin.get(`/media/${up.data?.results?.[0]?.id}`)).data;
  const upRemote = await remote(`${subRel ? subRel + "/" : ""}uploaded.png`, { method: "PROPFIND", headers: { depth: "0" } });
  s.eq(upRemote.status, 207, "文件已真实写入远端");
  r = await admin.post("/albums", { name: "新建子相册", parent: mountedCode });
  s.eq(r.status, 201, "在 WebDAV 相册下新建子相册");
  const childCode = r.data?.code;
  const childDir = await remote(`${subRel ? subRel + "/" : ""}${encodeURIComponent("新建子相册")}`, { method: "PROPFIND", headers: { depth: "0" } });
  s.eq(childDir.status, 207, "远端同步创建了目录(MKCOL)");
  s.eq((await admin.patch(`/albums/${mountedCode}`, { readonly: true })).status, 200, "切换为只读");
  const up2 = await admin.upload({ album: mountedCode }, [{ data: await png(10), filename: "nope.png" }]);
  s.ok(up2.status === 403 || up2.data?.summary?.failed === 1 || up2.data?.results?.[0]?.error, "只读 WebDAV 相册拒绝写入", `${up2.status}`);
  s.eq((await admin.post("/albums", { name: "只读下", parent: mountedCode })).status, 403, "只读下不能新建子相册");
  await admin.patch(`/albums/${mountedCode}`, { readonly: false });

  await remote(`${subRel ? subRel + "/" : ""}uploaded.png`, { method: "DELETE" });
  r = await admin.post(`/albums/${mountedCode}/scan?wait=1`, {});
  s.eq(r.status, 200, "重扫成功");
  s.ok((r.data?.missing ?? 0) >= 1, "远端被删的文件先被软删除标记 missing", JSON.stringify(r.data));
  r = await admin.del(`/media/${upKey?.id ?? "x"}?purge=1`);
  s.ok([200, 204, 404].includes(r.status), "对已不存在的远端文件 purge 不报错", String(r.status));

  if (!external) {
    // 仅自包含模式下物理删除示例文件;外部真机不删除其已有文件
    const victim = items.find((i) => i.id !== id) ?? items[0];
    r = await admin.del(`/media/${victim.id}?purge=1`);
    s.ok(r.status === 200 || r.status === 204, "purge 删除记录与远端文件", String(r.status));
    await sleep(300);
    s.ok(!fs.existsSync(path.join(root, subRel, victim.filename)), "远端文件已被物理删除");
  }

  s.section("删除相册");
  r = await admin.del(`/albums/${childCode}?media=move`);
  s.ok([200, 204].includes(r.status), "删除子相册", String(r.status));
  if (external) await remote(`${encodeURIComponent("新建子相册")}`, { method: "DELETE" });
} catch (e) {
  s.ok(false, "测试异常", String(e?.stack || e));
} finally {
  if (mountedCode) await admin.del(`/albums/${mountedCode}?media=move`).catch(() => undefined);
  dav?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
}
process.exit(s.summary() ? 0 : 1);
