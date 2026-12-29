#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * 会话管理(S6)、密钥轮换(S4)、以图搜图 / 查重(A6)、后台导入(A2)、批量打包(A3)、
 * 批次视图(A10)、时间线按相册(F4)、占位图 304(P3)、readiness(O3)。
 *   BASE=… ADMIN_PASSWORD=… [MOUNT_HOST_DIR=…] node scripts/test-features.mjs
 */
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { Client, createSuite, openGate, waitFor, waitProcessed } from "./lib/harness.mjs";

const s = createSuite("features");
const BASE = process.env.BASE || "http://127.0.0.1:3000";
const PASS = process.env.ADMIN_PASSWORD || "admin123456";
const admin = new Client(BASE, { user: "admin", password: PASS });
const anon = new Client(BASE);
await openGate(BASE, "admin", PASS);

s.section("会话(S6)");
const a = await admin.login("admin", PASS);
const b = await admin.login("admin", PASS);
const list = (await a.get("/auth/sessions")).data.sessions;
s.ok(list.length >= 2 && list.filter((x) => x.current).length === 1, "列出会话并标记本机");
const bId = (await b.get("/auth/sessions")).data.sessions.find((x) => x.current).id;
s.eq((await a.del(`/auth/sessions/${bId}`)).status, 200, "踢掉另一台设备");
s.eq((await b.get("/auth/sessions")).status, 401, "被踢的令牌立即失效");
s.eq((await a.get("/auth/sessions")).status, 200, "本机不受影响");
await a.post("/auth/logout", {});
s.eq((await a.get("/auth/sessions")).status, 401, "登出后令牌失效");

s.section("密钥轮换(S4)");
const k1 = (await admin.post("/keys", { label: "s4" })).data;
const k2 = await admin.post("/keys", { rotate: true, id: k1.id, keepHours: 24 });
s.eq(k2.status, 201, "轮换成功");
const valid = async (key) => (await admin.post("/keys/verify", { key })).data.valid;
s.ok((await valid(k1.key)) && (await valid(k2.data.key)), "窗口内新旧密钥都有效");
s.ok((await admin.get("/keys")).data.keys.find((k) => k.id === k1.id).rotating, "旧密钥标注轮换中");
const k3 = (await admin.post("/keys", { rotate: true, id: k2.data.id, keepHours: 0 })).data;
s.ok(!(await valid(k2.data.key)) && (await valid(k3.key)), "keepHours=0 旧密钥立即失效");

s.section("以图搜图 / 查重 / 打包 / 时间线(A6 A3 F4)");
const album = (await admin.post("/albums", { name: "feat", visibility: "public" })).data.code;
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480"><rect width="640" height="480" fill="#247"/><circle cx="200" cy="180" r="130" fill="#fc3"/><rect x="340" y="260" width="240" height="160" fill="#c36"/></svg>');
const big = await sharp(svg).jpeg({ quality: 92 }).toBuffer();
const small = await sharp(svg).resize(320, 240).jpeg({ quality: 60 }).toBuffer();
const ids = [];
for (const [name, data] of [["big.jpg", big], ["small.jpg", small]]) ids.push((await admin.upload({ album }, [{ name, data }])).data.results[0].id);
await waitProcessed(admin, ids);
const form = new FormData();
form.append("file", new Blob([big]), "q.jpg");
const found = await admin.req("POST", "/similar/by-upload", { form });
s.ok(found.status === 200, "以图搜图", `${found.status} ${found.err?.message ?? ""}`);
s.eq((await anon.req("POST", "/similar/by-upload", { form })).status, 401, "游客不可用");
const dup = await waitFor(async () => {
  const r = await admin.get(`/similar/duplicates?album=${album}`, { ip: "10.1.1.1" });
  return r.data?.groups?.length ? r.data : null;
}, { timeout: 90_000, interval: 12_000, what: "指纹建立" });
s.eq(dup.groups[0].keep, ids[0], "建议保留高分辨率那张");
const pack = await admin.post("/media/batch", { action: "download", ids });
s.ok(pack.status === 200 && pack.data.kind === "pack", "batch download 生成打包任务");
const month = new Date().toISOString().slice(0, 7);
const days = (await admin.get(`/media-days?month=${month}&tz=UTC&album=${album}`)).data.days;
s.eq(Object.values(days).reduce((x, y) => x + y, 0), 2, "media-days 按相册过滤");
s.eq((await anon.get("/health/ready")).json.data.checks.singleInstance.ok, true, "单实例检查通过");
const rb = await admin.post("/similar/rebuild", {});
s.eq(rb.status, 200, "重建相似索引");

s.section("后台导入与批次(A2 A10)");
const host = process.env.MOUNT_HOST_DIR;
if (host) {
  const dir = path.join(host, "feat-import");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "i.jpg"), await sharp(svg).rotate(90).jpeg().toBuffer());
  const job = await admin.post("/media/import", { paths: [process.env.MOUNT_SERVER_DIR ? path.join(process.env.MOUNT_SERVER_DIR, "feat-import") : dir], album, background: true });
  s.ok(job.status === 200 && job.data.kind === "import", "返回后台任务", `${job.status} ${job.err?.message ?? ""}`);
  const done = await waitFor(async () => {
    const r = (await admin.get(`/jobs/${job.data.id}`)).data;
    return r.status === "done" || r.status === "failed" ? r : null;
  }, { what: "导入完成" });
  s.eq([done.status, done.stats.created], ["done", 1], "导入完成");
  fs.rmSync(dir, { recursive: true, force: true });
} else s.skip("后台导入", "未设置 MOUNT_HOST_DIR");
const bj = await admin.post("/jobs/fetch", { urls: ["http://127.0.0.1:1/x.jpg"], album, batchId: "t-batch", notify: "none" });
s.eq(bj.status, 200, "提交批次任务");
s.eq((await admin.get("/jobs?batch=t-batch")).data.summary.jobs, 1, "批次汇总");

await admin.del(`/albums/${album}?media=delete&purge=1`);
process.exit(s.summary() ? 0 : 1);
