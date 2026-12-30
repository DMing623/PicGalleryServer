#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * 挂载相册删除语义的集成测试(D6 / bug B9):media=move 不删源文件、media=delete 只删记录、
 * delete+purge 才真删;只读挂载拒绝写入与 purge。WebDAV 根 / 子相册 purge 由 test-webdav.mjs 覆盖。
 *   BASE=… ADMIN_PASSWORD=… MOUNT_HOST_DIR=<本机路径> [MOUNT_SERVER_DIR=<服务端看到的路径>] node scripts/test-mount.mjs
 */
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { Client, createSuite, openGate } from "./lib/harness.mjs";

const s = createSuite("mount");
const BASE = process.env.BASE || "http://127.0.0.1:3000";
const PASS = process.env.ADMIN_PASSWORD || "admin123456";
const host = process.env.MOUNT_HOST_DIR;
if (!host) {
  console.log("未设置 MOUNT_HOST_DIR,跳过");
  process.exit(0);
}
const server = process.env.MOUNT_SERVER_DIR || host;
const admin = new Client(BASE, { user: "admin", password: PASS });
await openGate(BASE, "admin", PASS);

async function prepare(name, readonly) {
  const dir = path.join(host, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "a.jpg");
  await sharp({ create: { width: 32, height: 32, channels: 3, background: "#369" } }).jpeg().toFile(file);
  const r = await admin.post("/albums/mount", { path: path.join(server, name), name, readonly });
  s.eq(r.status, 201, `挂载 ${name}`);
  return { dir, file, code: r.data?.code };
}

for (const [name, query, kept] of [
  ["d6-move", "media=move&purge=0", true],
    ["d6-delete", "media=delete&purge=0", true],
  ["d6-delete-purge", "media=delete&purge=1", false],
]) {
  s.section(query);
  const m = await prepare(name, false);
  const r = await admin.del(`/albums/${m.code}?${query}`);
  s.eq(r.status, 200, `删除相册(${query})`);
  s.eq(fs.existsSync(m.file), kept, kept ? "源文件保留" : "源文件已删除");
  fs.rmSync(m.dir, { recursive: true, force: true });
}

s.section("media=move&purge=1 被拒绝(--purge 不能单独删源文件)");
const mp = await prepare("d6-move-purge", false);
s.eq((await admin.del(`/albums/${mp.code}?media=move&purge=1`)).status, 400, "返回 400");
s.ok(fs.existsSync(mp.file), "源文件保留");
await admin.del(`/albums/${mp.code}?media=move`);
fs.rmSync(mp.dir, { recursive: true, force: true });

s.section("只读挂载");
const ro = await prepare("d6-readonly", true);
const up = await admin.upload({ album: ro.code }, [{ name: "b.jpg", data: fs.readFileSync(ro.file) }]);
s.ok(up.status === 403, "只读挂载拒绝上传", String(up.status));
const del = await admin.del(`/albums/${ro.code}?media=delete&purge=1`);
s.eq(del.status, 403, "只读挂载 purge 403");
s.ok(fs.existsSync(ro.file), "源文件仍在");
s.eq((await admin.del(`/albums/${ro.code}?media=move`)).status, 200, "解除挂载");
fs.rmSync(ro.dir, { recursive: true, force: true });

process.exit(s.summary() ? 0 : 1);
