#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * 分享范围 / 可见性(D7)与分享口令、类型过滤、原图下载(A5):
 * A(public) > B(private) > C(public) 分享 A 只能看到 A;B 改 public 后 B、C 出现;分享私有根只含自身。
 *   BASE=… ADMIN_PASSWORD=… node scripts/test-share-scope.mjs
 */
import sharp from "sharp";
import { Client, createSuite, openGate, waitProcessed } from "./lib/harness.mjs";

const s = createSuite("share-scope");
const BASE = process.env.BASE || "http://127.0.0.1:3000";
const PASS = process.env.ADMIN_PASSWORD || "admin123456";
const admin = new Client(BASE, { user: "admin", password: PASS });
const anon = new Client(BASE);
await openGate(BASE, "admin", PASS);

const mk = async (name, parent, visibility) => (await admin.post("/albums", { name, parent, visibility })).data.code;
const put = async (album, color) => {
  const data = await sharp({ create: { width: 64, height: 48, channels: 3, background: color } }).jpeg().toBuffer();
  const r = await admin.upload({ album, duplicate: "keep" }, [{ name: `${album}.jpg`, data }]);
  const id = r.data.results[0].id;
  await waitProcessed(admin, [id]);
  return id;
};
const share = async (body) => (await admin.post("/online-shares", { hours: 1, ...body })).data;
const view = (t, a) => anon.get(`/share/${t}${a ? `?a=${a}` : ""}`);

const A = await mk("d7-A", undefined, "public");
const B = await mk("d7-B", A, "private");
const C = await mk("d7-C", B, "public");
const idA = await put(A, "#a11");
const idC = await put(C, "#1a1");

s.section("可见范围");
const sh = await share({ kind: "album", target: A });
let v = await view(sh.token);
s.eq(v.data.album.children.map((c) => c.code), [], "私密子相册不出现");
s.eq((await view(sh.token, C)).status, 404, "C 不可达");
s.eq((await anon.get(`/share/${sh.token}/m/${idC}`)).status, 404, "C 的文件不可见");
await admin.patch(`/albums/${B}`, { visibility: "public" });
v = await view(sh.token);
s.eq(v.data.album.children.map((c) => c.code), [B], "B 改 public 后出现");
s.eq((await view(sh.token, C)).status, 200, "C 可达");
await admin.patch(`/albums/${B}`, { visibility: "private" });
const priv = await share({ kind: "album", target: B });
s.eq((await view(priv.token)).data.album.children.map((c) => c.code), [C], "分享私有根:public 子相册按规则进入");

s.section("口令 / 类型 / 下载");
const locked = await share({ kind: "album", target: A, password: "secret1", allowDownload: true });
s.ok(!!locked.downloadKey && locked.hasPassword === true, "返回分享级下载密钥");
s.eq((await view(locked.token)).status, 401, "未解锁 401");
s.eq((await anon.post(`/share/${locked.token}/unlock`, { password: "nope" })).status, 401, "错误口令 401");
const un = await anon.post(`/share/${locked.token}/unlock`, { password: "secret1" });
const cookie = (un.headers.get("set-cookie") || "").split(";")[0];
const h = { headers: { cookie } };
s.eq((await anon.get(`/share/${locked.token}`, h)).status, 200, "解锁后可访问");
s.eq((await anon.get(`/share/${locked.token}/m/${idA}/file?key=wrong-key`, h)).status, 403, "错误下载密钥 403");
const file = await anon.get(`/share/${locked.token}/m/${idA}/file?key=${locked.downloadKey}`, h);
s.ok(file.status === 200 && file.headers.get("content-type") === "image/jpeg", "原图下载", `${file.status} ${file.headers.get("content-type")}`);
s.eq((await anon.get(`/share/${sh.token}/m/${idA}/file?key=${locked.downloadKey}`)).status, 404, "未开启下载的分享不提供原文件");
const other = await share({ kind: "album", target: A, allowDownload: true });
s.eq((await anon.get(`/share/${other.token}/m/${idA}/file?key=${locked.downloadKey}`)).status, 403, "密钥不能跨分享使用");
const videoOnly = await share({ kind: "album", target: A, only: "video" });
s.eq((await anon.get(`/share/${videoOnly.token}/media`)).data.items.length, 0, "only=video 过滤图片");
s.eq((await anon.get(`/share/${videoOnly.token}/m/${idA}`)).status, 404, "only=video 下图片 404");

for (const a of [C, B, A]) await admin.del(`/albums/${a}?media=delete&purge=1`);
process.exit(s.summary() ? 0 : 1);
