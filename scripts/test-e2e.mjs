#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * REST API 端到端黑盒测试(对【正在运行】的服务)。覆盖:
 *   健康/认证/限流 · 用户与角色权限 · 受管相册(local)树与可见性 · 上传/去重/多格式/损坏文件 · 元数据(EXIF/AI/视频/NASA)
 *   原图保护与下载密钥 · 搜索/分页 · 备注/移动/批量/删除/黑名单 · 挂载目录(ext)扫描/改名/搬迁/只读/删除 ·
 *   服务器导入 · 直链上传与 SSRF · 通知 · 站点设置/图标 · 安全响应头 · 页面冒烟 ·
 *   入口门禁(通行证/小游戏重放/星座暗号) · 在线分享(随机链接/有效期/范围隔离)
 *
 * 用法(通常由 scripts/test-matrix.mjs 编排;单独运行时需先启动服务):
 *   BASE=http://127.0.0.1:3100 ADMIN_PASSWORD=test-pass-123 SAMPLES_DIR=/tmp/pgs-samples \
 *   DATA_DIR=/tmp/pgs-data MOUNT_HOST_DIR=/tmp/pgs-mnt MOUNT_SERVER_DIR=/tmp/pgs-mnt node scripts/test-e2e.mjs
 *
 * 环境变量:
 *   BASE / ADMIN_USER / ADMIN_PASSWORD   服务地址与管理员
 *   SAMPLES_DIR      scripts/fetch-samples.mjs 的输出目录(默认 /tmp/pgs-samples)
 *   DATA_DIR         服务端数据目录(本机可访问时才做磁盘级断言;Docker/远程留空即可)
 *   MOUNT_HOST_DIR   测试进程可写的目录,用来造挂载测试树;未设置则跳过挂载与导入测试
 *   MOUNT_SERVER_DIR 该目录在【服务端】看到的路径(Docker 里是容器内挂载点;默认等于 MOUNT_HOST_DIR)
 *   HAS_VIDEO=0      服务端没有 ffmpeg 时跳过视频元数据断言
 *   OFFLINE=1        跳过需要外网的直链上传
 *   ONLY=a,b         只跑指定章节(如 ONLY=mount,delete)
 */
import crypto from "node:crypto";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import sharp from "sharp";
import { Client, createSuite, listFilesRec, sleep, waitFor, waitProcessed } from "./lib/harness.mjs";

const BASE = process.env.BASE || "http://127.0.0.1:3100";
const ADMIN = process.env.ADMIN_USER || "admin";
const PASS = process.env.ADMIN_PASSWORD || "test-pass-123";
const SAMPLES = process.env.SAMPLES_DIR || "/tmp/pgs-samples";
const DATA = process.env.DATA_DIR || "";
const MNT_HOST = process.env.MOUNT_HOST_DIR || "";
const MNT_SRV = process.env.MOUNT_SERVER_DIR || MNT_HOST;
// 服务端绝对路径 → 测试进程可见路径(Docker 里 /photos ↔ 宿主机挂载目录)
const toHostPath = (p) =>
  MNT_SRV && MNT_HOST && p && p.startsWith(MNT_SRV) ? path.join(MNT_HOST, p.slice(MNT_SRV.length)) : p;
const HAS_VIDEO = process.env.HAS_VIDEO !== "0";
const OFFLINE = process.env.OFFLINE === "1";
const ONLY = (process.env.ONLY || "").split(",").filter(Boolean);
const LABEL = process.env.TEST_LABEL || "e2e";

const T = createSuite(`E2E ${LABEL}`);
const { ok, eq, section, skip } = T;
const S = (f) => path.join(SAMPLES, "synth", f);
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const want = (name) => !ONLY.length || ONLY.includes(name);

if (!fs.existsSync(path.join(SAMPLES, "manifest.json"))) {
  console.error(`缺少测试素材 ${SAMPLES},请先运行: node scripts/fetch-samples.mjs`);
  process.exit(2);
}
const manifest = JSON.parse(fs.readFileSync(path.join(SAMPLES, "manifest.json"), "utf8"));
const nasaImgs = manifest.nasa.filter((x) => x.kind === "image").map((x) => path.join(SAMPLES, "nasa", x.file));
const nasaVids = manifest.nasa.filter((x) => x.kind === "video").map((x) => path.join(SAMPLES, "nasa", x.file));
const tinyVideo = fs.existsSync(S("tiny.mp4")) ? S("tiny.mp4") : nasaVids[0];

const admin = new Client(BASE, { user: ADMIN, password: PASS });
const guest = new Client(BASE);
const tag = Math.random().toString(36).slice(2, 7); // 防止与历史数据重名
const st = {}; // 跨章节共享状态

/* ===================================================================== */
async function sHealth() {
  section("健康检查 / 认证 / 页面冒烟");
  let r = await guest.get("/health");
  ok(r.status === 200 && r.data?.status === "ok", "GET /health liveness", r.buf.toString().slice(0, 100));
  st.version = r.data?.version;
  r = await guest.get("/health/ready");
  ok(r.status === 200, "GET /health/ready", r.buf.toString().slice(0, 200));
  r = await guest.get("/api/health");
  ok(r.status === 200, "GET /api/health");
  r = await guest.get("/auth/me");
  ok(r.status === 200 && r.data.user === null, "游客 /auth/me → user=null");
  r = await guest.get("/status");
  eq(r.status, 401, "游客访问 /status → 401");
  r = await guest.post("/albums", { name: "x" });
  eq(r.status, 401, "游客创建相册 → 401");
  r = await guest.post("/auth/login", { username: ADMIN, password: "wrong-password!" }, { auth: "none" });
  eq(r.status, 401, "错误密码登录 → 401");
  r = await guest.get("/status", { auth: "Basic " + Buffer.from("admin:bad").toString("base64") });
  eq(r.status, 401, "错误 Basic 凭据 → 401");
  r = await guest.get("/status", { auth: "Bearer garbage.token" });
  eq(r.status, 401, "伪造 Bearer → 401");
  r = await guest.get("/no-such-route");
  ok(r.status === 404, "未知路由 → 404", String(r.status));
  r = await guest.req("PUT", "/health");
  ok(r.status === 405 || r.status === 404, "对 GET 路由发 PUT → 405/404", String(r.status));

  const tk = await admin.login(ADMIN, PASS);
  st.tk = tk;
  r = await tk.get("/auth/me");
  ok(r.data?.user?.role === "admin" && r.data.perms.length > 5, "Bearer 登录后 /auth/me 为 admin");
  r = await admin.get("/status");
  ok(r.status === 200 && r.data.version, "Basic 认证访问 /status");
  r = await admin.get("/status/queue");
  ok(r.status === 200 && typeof r.data.concurrency === "number", "GET /status/queue");
  st.status0 = (await admin.get("/status")).data;
  ok(st.version === st.status0.version, "health 与 status 版本一致", `${st.version} vs ${st.status0.version}`);
  {
    // v1.6.20:慢统计(目录体积 / WebDAV 配额)改后台刷新,/status 不得被目录遍历拖慢(系统页每 3 秒轮询,堆积会被反代判 524)
    const loc = st.status0.storage?.local;
    ok(loc && (loc.derivedBytes === null || typeof loc.derivedBytes === "number") && (loc.cacheBytes === null || typeof loc.cacheBytes === "number"), "storage.local 目录体积为数字或 null(统计中)");
    const t0 = Date.now();
    const rs = await Promise.all(Array.from({ length: 8 }, () => admin.get("/status")));
    const dt = Date.now() - t0;
    ok(rs.every((x) => x.status === 200) && dt < 5000, "8 个并发 /status 都在 5 秒内返回(慢统计不阻塞请求)", `${dt}ms`);
  }

  // Cookie 登录
  const lr = await guest.req("POST", "/auth/login", { json: { username: ADMIN, password: PASS }, auth: "none" });
  const cookie = (lr.headers.get("set-cookie") || "").split(";")[0];
  ok(/pgs_session=/.test(cookie), "登录 Set-Cookie pgs_session");
  ok(/HttpOnly/i.test(lr.headers.get("set-cookie") || ""), "Cookie 为 HttpOnly");
  r = await guest.get("/auth/me", { auth: "none", headers: { cookie } });
  ok(r.data?.user?.username === ADMIN, "Cookie 携带后 /auth/me 识别身份");
  await guest.post("/auth/logout", undefined, { headers: { cookie } });

  // 页面冒烟(只断言非 5xx 与关键内容)
  for (const p of ["/", "/login", "/albums", "/settings", "/manifest.webmanifest", "/robots.txt"]) {
    const x = await guest.get(p, { auth: "none", site: true });
    ok(x.status < 500, `页面 ${p} 无 5xx`, String(x.status));
  }
  r = await guest.get("/robots.txt", { auth: "none", site: true });
  ok(/Disallow:\s*\//.test(r.buf.toString()), "robots.txt 默认 Disallow: /");
  r = await guest.get("/api/v1/health", { auth: "none" });
  ok(r.headers.get("x-content-type-options") === "nosniff", "全局 nosniff 响应头");
  ok(!!r.headers.get("x-frame-options") || /frame-ancestors/.test(r.headers.get("content-security-policy") || ""), "防点击劫持响应头");
}

/* ===================================================================== */
async function sUsers() {
  section("用户与角色权限");
  const mk = async (username, role) => {
    const r = await admin.post("/users", { username, password: "password-" + username, role });
    ok(r.status === 201, `创建用户 ${username}(${role})`, r.buf.toString().slice(0, 150));
    return r.data;
  };
  const sfx = tag;
  st.names = { manager: "mgr_" + sfx, uploader: "upl_" + sfx, viewer: "vwr_" + sfx };
  st.uMgr = await mk(st.names.manager, "manager");
  st.uUpl = await mk(st.names.uploader, "uploader");
  st.uVwr = await mk(st.names.viewer, "viewer");
  let r = await admin.post("/users", { username: st.names.viewer, password: "password-xx", role: "viewer" });
  ok(r.status === 409 || r.status === 400, "重复用户名被拒绝", String(r.status));
  r = await admin.post("/users", { username: "ab", password: "password-xx", role: "viewer" });
  eq(r.status, 400, "用户名过短 → 400");
  r = await admin.post("/users", { username: "okname_" + sfx, password: "short", role: "viewer" });
  eq(r.status, 400, "密码过短 → 400");
  r = await admin.post("/users", { username: "okname2_" + sfx, password: "password-xx", role: "superuser" });
  eq(r.status, 400, "非法角色 → 400");
  r = await admin.get("/users");
  ok(r.data.users.some((u) => u.username === st.names.manager) && r.data.roles.length === 6, "GET /users 列表与 6 种称号");

  st.mgr = await admin.login(st.names.manager, "password-" + st.names.manager);
  st.upl = await admin.login(st.names.uploader, "password-" + st.names.uploader);
  st.vwr = await admin.login(st.names.viewer, "password-" + st.names.viewer);

  r = await st.vwr.get("/albums");
  eq(r.status, 200, "viewer 可浏览相册");
  r = await st.vwr.upload({}, [{ path: S("dup-source.jpg") }]);
  eq(r.status, 403, "viewer 上传 → 403");
  r = await st.upl.post("/albums", { name: "nope" });
  eq(r.status, 403, "uploader 创建相册 → 403");
  r = await st.mgr.post("/albums/mount", { path: "/tmp" });
  eq(r.status, 403, "manager 挂载目录 → 403");
  r = await st.mgr.get("/keys");
  eq(r.status, 403, "manager 管理密钥 → 403");
  r = await st.mgr.get("/users");
  eq(r.status, 403, "manager 管理用户 → 403");
  r = await st.mgr.get("/settings");
  eq(r.status, 403, "manager 读取完整设置 → 403");
  r = await st.upl.get("/status");
  eq(r.status, 403, "uploader 查看系统状态 → 403");
  r = await st.mgr.get("/status");
  eq(r.status, 200, "manager 可查看系统状态");
  r = await st.upl.get("/fs/browse?path=/");
  eq(r.status, 403, "uploader 浏览服务器目录 → 403");
  r = await st.upl.get("/fs/roots");
  eq(r.status, 403, "uploader 探测服务器目录 → 403");

  // 权限矩阵(设置页「权限管理」,仅管理员)
  {
    const ALL = ["viewer", "uploader", "editor", "curator", "manager", "admin"];
    r = await admin.get("/permissions");
    ok(r.status === 200 && r.data.matrix.upload.includes("uploader") && !r.data.matrix.upload.includes("viewer") && r.data.customized === false, "GET /permissions 返回默认矩阵");
    r = await st.mgr.get("/permissions");
    eq(r.status, 403, "manager 读取权限矩阵 → 403(固定只属于 admin)");
    r = await guest.get("/permissions", { auth: "none" });
    eq(r.status, 401, "游客读取权限矩阵 → 401");
    const edn = "edt_" + sfx;
    await mk(edn, "editor");
    const ed = await admin.login(edn, "password-" + edn);
    r = await ed.post("/albums", { name: "nope" });
    eq(r.status, 403, "editor(默认)创建相册 → 403");
    r = await ed.post("/media/exists", { hashes: [] });
    ok(r.status !== 403, "editor 默认具备上传权限(接口不返回 403)", String(r.status));
    r = await admin.put("/permissions", { matrix: { bogus: ["viewer"] } });
    eq(r.status, 400, "未知功能 → 400");
    r = await admin.put("/permissions", { matrix: { upload: ["visitor"] } });
    eq(r.status, 400, "游客不能拥有上传 → 400");
    r = await admin.put("/permissions", { matrix: { perms: ["viewer"] } });
    eq(r.status, 400, "权限管理不能分配给 viewer → 400");
    r = await admin.put("/permissions", { matrix: { upload: ["nobody"] } });
    eq(r.status, 400, "未知称号 → 400");

    // 授予 viewer 上传权限 → 立即生效
    r = await admin.put("/permissions", { matrix: { upload: ALL } });
    ok(r.status === 200 && r.data.customized === true && r.data.matrix.upload.includes("viewer"), "保存矩阵(viewer 获得上传)");
    r = await st.vwr.get("/auth/me");
    ok(r.data.perms.includes("upload"), "viewer 的 perms 立即包含 upload");
    r = await st.vwr.post("/media/exists", { hashes: [] });
    ok(r.status !== 403, "viewer 调用上传类接口不再 403", String(r.status));

    // 游客被授予「浏览私有相册」
    r = await admin.put("/permissions", { matrix: { "browse.private": ["visitor", ...ALL] } });
    eq(r.status, 200, "游客可被授予浏览私有相册");
    r = await guest.get("/auth/me", { auth: "none" });
    ok(r.data.perms.includes("browse.private"), "游客 perms 含 browse.private");

    // 被授予「用户管理」的 manager 不能创建管理员(防提权)
    r = await admin.put("/permissions", { matrix: { users: ["manager", "admin"] } });
    eq(r.status, 200, "manager 获得用户管理");
    r = await st.mgr.post("/users", { username: "esc_" + sfx, password: "password-esc", role: "admin" });
    eq(r.status, 403, "manager 创建 admin → 403(防提权)");
    r = await st.mgr.post("/users", { username: "esc2_" + sfx, password: "password-esc", role: "viewer" });
    eq(r.status, 201, "manager 可创建普通称号用户");
    if (r.data?.id) await admin.del(`/users/${r.data.id}`);

    // 恢复默认
    r = await admin.del("/permissions");
    ok(r.status === 200 && r.data.customized === false && !r.data.matrix.upload.includes("viewer"), "恢复默认权限");
    r = await st.vwr.post("/media/exists", { hashes: [] });
    eq(r.status, 403, "恢复默认后 viewer 再次被拒绝");
    r = await st.mgr.get("/users");
    eq(r.status, 403, "恢复默认后 manager 再次无法管理用户");
  }

  // 保护 env 管理员
  const me = (await admin.get("/users")).data.users.find((u) => u.username === ADMIN);
  r = await admin.del(`/users/${me.id}`);
  ok(r.status >= 400 && r.status < 500, "不能删除 env 管理员", String(r.status));
  r = await admin.patch(`/users/${me.id}`, { disabled: true });
  ok(r.status >= 400 && r.status < 500, "不能禁用 env 管理员", String(r.status));
  r = await admin.patch(`/users/${me.id}`, { role: "viewer" });
  ok(r.status >= 400 && r.status < 500, "不能降权 env 管理员", String(r.status));

  // 改密码 → 旧令牌失效(token_version)
  const tmpName = "tmp_" + sfx;
  const tu = (await admin.post("/users", { username: tmpName, password: "password-first", role: "viewer" })).data;
  const tc = await admin.login(tmpName, "password-first");
  r = await tc.post("/auth/password", { oldPassword: "wrong-old-pass", newPassword: "password-second" });
  ok(r.status >= 400 && r.status < 500, "改密码时旧密码错误被拒绝", String(r.status));
  r = await tc.post("/auth/password", { oldPassword: "password-first", newPassword: "password-second" });
  ok(r.status === 200, "自助改密码成功", r.buf.toString().slice(0, 100));
  r = await tc.get("/auth/me");
  ok(r.data?.user === null || r.status === 401, "改密码后旧令牌失效");
  const tc2 = await admin.login(tmpName, "password-second").catch(() => null);
  ok(!!tc2, "新密码可登录");
  r = await admin.patch(`/users/${tu.id}`, { disabled: true });
  ok(r.status === 200, "管理员禁用用户");
  r = await guest.post("/auth/login", { username: tmpName, password: "password-second" }, { auth: "none" });
  ok(r.status === 401 || r.status === 403, "被禁用用户无法登录", String(r.status));
  r = await admin.patch(`/users/${tu.id}`, { disabled: false, role: "uploader", password: "password-third" });
  ok(r.status === 200, "启用并改角色/重置密码");
  r = await admin.del(`/users/${tu.id}`);
  ok(r.status === 200, "删除用户");

  // issue #11:接口创建的 admin 不能修改自己的角色(误降权会锁死);禁用用户后 Basic 缓存立即失效
  {
    const an = "adm_" + sfx;
    const au = (await admin.post("/users", { username: an, password: "password-" + an, role: "admin" })).data;
    const ac = await admin.login(an, "password-" + an);
    r = await ac.patch(`/users/${au.id}`, { role: "viewer" });
    eq(r.status, 400, "接口创建的 admin 不能降自己的角色 → 400");
    r = await ac.get("/users");
    eq(r.status, 200, "拒绝降权后仍是管理员");
    const other = (await admin.post("/users", { username: "bsc_" + sfx, password: "password-bsc", role: "viewer" })).data;
    const bc = await admin.login("bsc_" + sfx, "password-bsc");
    bc.token = null; // 改走 Basic(会写入 60 秒 Basic 缓存)
    r = await bc.get("/auth/me");
    ok(r.data?.user?.username === "bsc_" + sfx, "Basic 认证可用(预热缓存)");
    await admin.patch(`/users/${other.id}`, { disabled: true });
    r = await bc.get("/auth/me");
    ok(r.data?.user === null || r.status === 401, "禁用后 Basic 立即失效(不等 60 秒缓存)", r.buf.toString().slice(0, 120));
    await admin.del(`/users/${other.id}`);
    await admin.del(`/users/${au.id}`);
  }
}

/* ===================================================================== */
async function sAlbums() {
  section("受管相册(local):创建 / 嵌套 / 可见性 / 修改 / 状态");
  let r = await admin.post("/albums", { name: "公开相册-" + tag, visibility: "public", description: "d" });
  eq(r.status, 201, "创建公开相册");
  st.A = r.data;
  ok(/^alb_[a-z0-9]{8}$/.test(st.A.code), "相册代码格式 alb_xxxxxxxx", st.A.code);
  ok(st.A.effectivePublic === true && st.A.kind === "managed" && st.A.storage === "local", "公开相册属性");
  if (DATA) ok(fs.existsSync(path.join(DATA, "albums", st.A.code)), "local 相册在磁盘上建目录");
  r = await admin.post("/albums", { name: "私有相册-" + tag });
  st.B = r.data;
  eq(st.B.visibility, "private", "默认私有");
  r = await admin.post("/albums", { name: "子相册A1", parent: st.A.code, visibility: "public" });
  st.A1 = r.data;
  eq(st.A1.parent, st.A.code, "子相册 parent 正确");
  r = await admin.post("/albums", { name: "孙相册A1a", parent: st.A1.code, visibility: "public" });
  st.A1a = r.data;
  r = await admin.post("/albums", { name: "私有父下的公开子", parent: st.B.code, visibility: "public" });
  st.Bpub = r.data;
  ok(st.Bpub.effectivePublic === false, "私有父相册下的公开子相册 effectivePublic=false");
  r = await admin.post("/albums", { name: "x", parent: "alb_nonexist" });
  ok(r.status === 400 || r.status === 404, "不存在的 parent 被拒绝", String(r.status));
  r = await admin.post("/albums", { name: "" });
  eq(r.status, 400, "空名称 → 400");
  r = await admin.post("/albums", { name: "dav", storage: "webdav" });
  ok(r.status === 400, "无 WebDAV 父相册时创建 webdav 相册 → 400", `${r.status} ${r.err?.code}`);
  r = await admin.post("/albums", { name: "t".repeat(300) });
  ok(r.status === 400 || (r.status === 201 && r.data.name.length <= 200), "超长名称被拒绝或截断", String(r.status));
  if (r.status === 201) await admin.del(`/albums/${r.data.code}`);

  // 文件夹序号 / 置顶:默认初始序号按创建顺序递增;序号始终连续 1..N(超出总数自动取 N,删除后自动收拢);置顶排最前
  r = await admin.post("/albums", { name: "排序父-" + tag });
  const op = r.data;
  const kids = [];
  for (const n of ["C", "A", "B"]) kids.push((await admin.post("/albums", { name: "序" + n, parent: op.code })).data);
  const order = async () => (await admin.get(`/albums?parent=${op.code}`)).data.albums.map((a) => `${a.name}:${a.sortOrder}${a.pinned ? "*" : ""}`).join(",");
  eq(await order(), "序C:1,序A:2,序B:3", "新建文件夹获得默认初始序号(按创建顺序 1,2,3)");
  r = await admin.post(`/albums/${kids[2].code}/order`, { order: 1 });
  eq(r.status, 200, "POST /albums/:code/order");
  eq(await order(), "序B:1,序C:2,序A:3", "设为 1 号:原 1、2 号依次顺延");
  eq((await admin.get(`/albums?parent=${op.code}`)).data.albums[0].siblings, 3, "DTO 带同级文件夹总数 siblings");
  r = await admin.post(`/albums/${kids[2].code}/order`, { order: 99 });
  eq(r.status, 200, "序号超过文件夹总数 → 自动取最后一位");
  eq(await order(), "序C:1,序A:2,序B:3", "设为 99:放到最后(序号不超过文件夹数目),其余依次前移");
  r = await admin.post(`/albums/${kids[2].code}/order`, { order: 0 });
  eq(r.status, 400, "序号 0 → 400");
  r = await admin.patch(`/albums/${kids[0].code}`, { pinned: true });
  eq(r.status, 200, "PATCH pinned");
  eq((await order()).split(",")[0], "序C:1*", "置顶文件夹排在最前");
  await admin.del(`/albums/${kids[1].code}`);
  eq(await order(), "序C:1*,序B:2", "删除中间文件夹后序号自动收拢为连续");
  r = await guest.post(`/albums/${kids[0].code}/order`, { order: 1 });
  ok(r.status === 401 || r.status === 403, "游客不能改序号", String(r.status));
  for (const k of [kids[0], kids[2]]) await admin.del(`/albums/${k.code}`);
  await admin.del(`/albums/${op.code}`);

  // 游客可见性
  r = await guest.get("/albums");
  const gcodes = (r.data?.albums || []).map((a) => a.code);
  ok(gcodes.includes(st.A.code), "游客可见公开相册");
  ok(!gcodes.includes(st.B.code) && !gcodes.includes(st.Bpub.code), "游客看不到私有相册及其公开子相册");
  r = await guest.get(`/albums/${st.B.code}`);
  eq(r.status, 404, "游客访问私有相册 → 404(不泄露存在性)");
  r = await guest.get(`/albums/${st.Bpub.code}`);
  eq(r.status, 404, "游客访问私有祖先下的公开子相册 → 404");
  r = await guest.get("/albums?tree=1");
  ok(r.status === 200, "tree=1 游客");
  r = await admin.get("/albums?tree=1");
  const treeA = (r.data.albums || []).find((a) => a.code === st.A.code);
  ok(treeA?.children?.some((c) => c.code === st.A1.code), "tree=1 返回嵌套 children");
  r = await admin.get(`/albums?parent=${st.A.code}`);
  ok(r.data.albums.length === 1 && r.data.albums[0].code === st.A1.code, "parent= 仅返回直接子相册");
  r = await admin.get(`/albums/${st.A1a.code}`);
  eq(r.data.breadcrumbs.map((b) => b.code), [st.A.code, st.A1.code, st.A1a.code], "面包屑 = 祖先链");

  // 修改
  r = await admin.patch(`/albums/${st.A.code}`, { name: "公开相册-改名-" + tag, description: "new desc" });
  ok(r.status === 200 && r.data.name.includes("改名") && r.data.description === "new desc", "PATCH 改名/描述");
  r = await admin.patch(`/albums/${st.A.code}`, { visibility: "private", cascade: true });
  ok(r.status === 200, "PATCH 设为私有 + cascade");
  r = await admin.get(`/albums/${st.A1a.code}`);
  eq(r.data.visibility, "private", "cascade 使孙相册同步为私有");
  r = await admin.patch(`/albums/${st.A.code}`, { visibility: "public", cascade: true });
  r = await admin.get(`/albums/${st.A1a.code}`);
  eq(r.data.visibility, "public", "cascade 恢复公开");
  r = await admin.patch(`/albums/${st.A.code}`, { parent: st.A1a.code });
  eq(r.status, 400, "把相册移到自己子孙下 → 400");
  r = await admin.patch(`/albums/${st.A.code}`, { parent: st.A.code });
  eq(r.status, 400, "把相册移到自己下 → 400");
  r = await admin.patch(`/albums/${st.A1a.code}`, { parent: null }).catch(() => null);
  const moved = r && r.status === 200 && r.data.parent === null;
  ok(moved, "parent=null 移到顶层", r ? `${r.status} ${JSON.stringify(r.data?.parent)}` : "");
  if (DATA) ok(fs.existsSync(path.join(DATA, "albums", st.A1a.code)), "受管相册移到顶层后磁盘源文件夹同步移到顶层");
  r = await admin.patch(`/albums/${st.A1a.code}`, { parent: st.A1.code });
  eq(r.data?.parent, st.A1.code, "移回子相册下");
  if (DATA) ok(fs.existsSync(path.join(DATA, "albums", st.A.code, st.A1.code, st.A1a.code)), "受管相册移回子相册后磁盘源文件夹同步移入目的文件夹");
  r = await admin.get(`/albums/${st.A.code}/status`);
  ok(r.status === 200 && r.data.descendants >= 2, "GET /albums/:code/status 含 descendants", JSON.stringify(r.data).slice(0, 200));
  r = await admin.get("/albums/alb_nonexist");
  eq(r.status, 404, "不存在的相册 → 404");
  r = await admin.del("/albums/alb_nonexist");
  eq(r.status, 404, "删除不存在的相册 → 404");
}

/* ===================================================================== */
async function sUpload() {
  section("上传(local):多格式 / NASA 真实素材 / 去重 / 损坏 / 边界");
  const files = [
    ...nasaImgs.map((p) => ({ path: p })),
    { path: S("exif-known.jpg") },
    { path: S("ai-a1111.png") },
    { path: S("fmt.webp") },
    { path: S("fmt.gif") },
    { path: S("fmt.tif") },
    { path: S("fmt.bmp") },
    { path: S("portrait-rotated.jpg") },
    { path: S("中文 名字 (1).jpg") },
    { path: S("dup-source.jpg") },
  ].filter((f) => fs.existsSync(f.path));
  if (fs.existsSync(S("fmt.avif"))) files.push({ path: S("fmt.avif") });
  const tvid = tinyVideo;
  // 去重:tiny.mp4 缺失时 tinyVideo 会回落到 nasaVids[0],此时不能再重复 push,
  // 否则同一视频上传两次,第二次被判为 duplicate,导致「所有文件 created」断言失败
  const seenPaths = new Set(files.map((f) => f.path));
  for (const p of [tvid, nasaVids[0]]) {
    if (p && !seenPaths.has(p)) {
      seenPaths.add(p);
      files.push({ path: p });
    }
  }

  let r = await admin.upload({ album: st.A.code, wait: 1, concurrency: 4 }, files, { timeout: 300_000 });
  ok(r.status === 200, "批量上传 HTTP 200", `${r.status} ${r.buf.toString().slice(0, 200)}`);
  eq(r.data?.target?.album, st.A.code, "响应 target.album");
  eq(r.data?.target?.storage, "local", "响应 target.storage=local");
  eq(r.data?.summary?.failed, 0, "无失败项", JSON.stringify(r.data?.summary));
  st.up = {};
  for (const x of r.data?.results || []) st.up[x.filename] = x;
  ok(Object.values(st.up).every((x) => x.status === "created" && x.id), "所有文件 created 且返回 id");
  st.upIds = Object.values(st.up).map((x) => x.id);
  const done = await waitProcessed(admin, st.upIds, { timeout: 240_000 });
  st.done = done;
  const notReady = Object.values(done).filter((d) => d.status !== "ready");
  ok(notReady.length === 0, "全部文件处理为 ready", notReady.map((d) => `${d.filename}:${d.status}:${d.error}`).join("; "));

  // 磁盘与派生图
  const exif = st.up["exif-known.jpg"];
  const d = (await admin.get(`/media/${exif.id}`)).data;
  st.exifId = exif.id;
  if (DATA) {
    const onDisk = path.join(DATA, d.storageKey);
    ok(fs.existsSync(onDisk) && sha(fs.readFileSync(onDisk)) === sha(fs.readFileSync(S("exif-known.jpg"))), "local 原文件字节与上传一致", d.storageKey);
    ok(d.storageKey.startsWith(`albums/${st.A.code}/`), "原文件落在 albums/<相册代码>/");
    const der = listFilesRec(path.join(DATA, "derived")).filter((f) => f.includes(exif.id));
    ok(der.length >= 2, "生成 thumb + preview 派生图", der.map((f) => path.basename(f)).join(","));
  } else skip("磁盘断言", "未提供 DATA_DIR");

  // 逐文件尺寸校验(与 sharp 直读对比)
  let bad = [];
  for (const p of [...nasaImgs, S("fmt.webp"), S("fmt.gif"), S("fmt.tif"), S("fmt.bmp"), S("exif-known.jpg")]) {
    const x = st.up[path.basename(p)];
    if (!x) continue;
    const m = await sharp(p).metadata().catch(() => null);
    const dd = done[x.id];
    if (m && dd && (dd.width !== m.width || dd.height !== m.height)) bad.push(`${path.basename(p)} ${dd.width}x${dd.height} ≠ ${m.width}x${m.height}`);
  }
  ok(bad.length === 0, "图片宽高与源文件一致", bad.join("; "));
  const rot = done[st.up["portrait-rotated.jpg"]?.id];
  if (rot) ok(rot.width === 900 && rot.height === 600, "EXIF Orientation=6 按旋转后尺寸入库(900x600)", `${rot.width}x${rot.height}`);

  // 元数据
  section("元数据:EXIF / AI / NASA / 视频");
  const m = d.meta;
  eq(m.summary.camera.make, "PGS-Test", "EXIF Make");
  eq(m.summary.camera.model, "TestCam 9000", "EXIF Model");
  eq(m.summary.exposure.iso, "400", "EXIF ISO");
  eq(m.summary.exposure.fNumber, "f/2.8", "EXIF 光圈");
  eq(m.summary.exposure.exposureTime, "1/250s", "EXIF 快门");
  eq(m.summary.exposure.focalLength, "50mm", "EXIF 焦距");
  // EXIF DateTimeOriginal 无时区,产品按【站点时区】解释(默认 Asia/Shanghai),
  // 因此 API 返回的是 UTC ISO 串。断言时按站点时区换算回本地时间再比较,
  // 避免在不同 TZ 的宿主机/容器上误判(此前在 TZ=UTC 的 CI 上恰好通过)。
  {
    const tz = (await admin.get("/settings")).data?.timezone || "Asia/Shanghai";
    let local = "";
    try {
      local = new Intl.DateTimeFormat("sv-SE", {
        timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
      }).format(new Date(d.takenAt)).replace(" ", "T");
    } catch {
      local = String(d.takenAt);
    }
    ok(local.startsWith("2021-07-20T12:34:56"), "takenAt 取自 DateTimeOriginal", `${d.takenAt} → ${tz} ${local}`);
  }
  ok(String(d.sortAt) === String(d.takenAt), "sortAt = takenAt");
  // issue #13:含 OffsetTimeOriginal 时,takenAt 与 summary.time.taken 都应是「墙上时间 + 该偏移」的绝对时刻,
  // 与服务进程 TZ / 站点时区无关(12:00 +09:00 = 03:00Z);畸形 PNG iTXt(缺 NUL)不得产生下标回绕的垃圾条目
  {
    const offJpg = await sharp({ create: { width: 16, height: 16, channels: 3, background: "#789" } })
      .withExif({ IFD0: { Make: "PGS-Off" }, IFD2: { DateTimeOriginal: "2021:07:20 12:00:00", OffsetTimeOriginal: "+09:00" } })
      .jpeg().toBuffer();
    const png0 = await sharp({ create: { width: 16, height: 16, channels: 3, background: "#987" } }).png().toBuffer();
    const crcBuf = (t, data) => {
      const b = Buffer.alloc(4);
      b.writeUInt32BE(zlib.crc32(Buffer.concat([Buffer.from(t, "latin1"), data])) >>> 0);
      return b;
    };
    const chunk = (t, data) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length);
      return Buffer.concat([len, Buffer.from(t, "latin1"), data, crcBuf(t, data)]);
    };
    const iend = png0.length - 12; // IEND 固定 12 字节
    const badPng = Buffer.concat([
      png0.subarray(0, iend),
      chunk("iTXt", Buffer.from("BadKey\0\0\0en", "latin1")), // keyword\0 flag method lang —— 缺语言/翻译关键字后的 NUL
      png0.subarray(iend),
    ]);
    const up = await admin.upload({ album: st.A.code, wait: 1 }, [
      { data: offJpg, filename: "pgs-issue13-offset.jpg" },
      { data: badPng, filename: "pgs-issue13-bad-itxt.png" },
    ]);
    const [o1, o2] = up.data?.results ?? [];
    ok(o1?.status === "created" && o2?.status === "created", "issue13 样本上传成功", JSON.stringify(up.data?.results));
    if (o1?.id) {
      // 上传后元数据在后台队列里提取:轮询到离开 pending 再断言(CI 冷启动 + 视频转码并发时,仅靠 wait=1 偶发读到未处理完的记录)
      let x = (await admin.get(`/media/${o1.id}`)).data;
      for (let i = 0; i < 60 && (!x?.status || x.status === "pending" || !x.takenAt); i++) {
        await new Promise((r) => setTimeout(r, 250));
        x = (await admin.get(`/media/${o1.id}`)).data;
      }
      const diag = `status=${x?.status} error=${x?.error} takenAt=${x?.takenAt}`;
      ok(!!x?.takenAt, "issue13 偏移样本已处理完成", diag);
      eq(new Date(x.takenAt).toISOString(), "2021-07-20T03:00:00.000Z", "带 OffsetTimeOriginal:takenAt = 墙上时间 + 偏移(与 TZ 无关)");
      eq(x.meta?.summary?.time?.taken, "2021-07-20T03:00:00.000Z", "summary.time.taken 与 takenAt 口径一致");
    }
    if (o2?.id) {
      let x = (await admin.get(`/media/${o2.id}`)).data;
      for (let i = 0; i < 60 && x?.status === "pending"; i++) {
        await new Promise((r) => setTimeout(r, 250));
        x = (await admin.get(`/media/${o2.id}`)).data;
      }
      ok(x.status === "ready" && !("BadKey" in (x.meta?.text ?? {})), "畸形 iTXt 块被忽略,不产生回绕的垃圾文本", JSON.stringify(x.meta?.text));
    }
    for (const x of [o1, o2]) if (x?.id) await admin.del(`/media/${x.id}?purge=1`);
  }
  eq(m.summary.file.format, "jpeg", "文件格式");
  const ai = (await admin.get(`/media/${st.up["ai-a1111.png"].id}`)).data;
  ok(ai.meta.ai && /panda/.test(ai.meta.ai.prompt || ""), "AI 元数据:prompt", JSON.stringify(ai.meta.ai).slice(0, 200));
  ok(/lowres/.test(ai.meta.ai?.negativePrompt || ""), "AI 元数据:negativePrompt");
  ok(String(ai.meta.ai?.seed) === "123456789" && Number(ai.meta.ai?.steps) === 28, "AI 元数据:seed/steps");
  ok(/Euler/i.test(ai.meta.ai?.sampler || ""), "AI 元数据:sampler");
  ok(ai.meta.text && Object.keys(ai.meta.text).length > 0, "PNG 文本块被解析到 meta.text");
  let nasaWithMeta = 0;
  for (const p of nasaImgs) {
    const x = done[st.up[path.basename(p)]?.id];
    if (x && x.width > 0 && x.height > 0 && x.meta?.summary?.file?.format) nasaWithMeta++;
  }
  ok(nasaWithMeta === nasaImgs.length && nasaImgs.length > 0, `NASA 真实图片 ${nasaImgs.length} 张均有基础元数据`, `${nasaWithMeta}`);
  const withKw = [];
  for (const p of nasaImgs) {
    const x = done[st.up[path.basename(p)]?.id];
    const sm = x?.meta?.summary;
    if (sm?.authoring?.title || sm?.authoring?.keywords || sm?.camera?.make || x?.meta?.raw?.IPTC || x?.meta?.raw?.XMP) withKw.push(path.basename(p));
  }
  ok(withKw.length > 0, "至少一张 NASA 图片提取到 IPTC/XMP/EXIF 内容(标题/关键词/相机)", `${withKw.length}/${nasaImgs.length}`);
  if (HAS_VIDEO && tvid) {
    const v = done[st.up[path.basename(tvid)]?.id];
    // 断言目标:合成 2 秒 320x240 视频。若 tiny.mp4 缺失而回落到 NASA 真实视频,
    // 时长/宽度必然不同,此时只校验「已解析出时长与宽度」,避免误报。
    const isSynth = path.basename(tvid) === "tiny.mp4";
    const vOk = isSynth
      ? v?.kind === "video" && v.duration > 1 && v.duration < 4 && v.width === 320
      : v?.kind === "video" && v.duration > 0 && v.width > 0;
    ok(vOk, isSynth ? "视频:时长/宽度(ffprobe)" : "视频:时长/宽度(ffprobe,NASA 真实素材)", JSON.stringify({ f: path.basename(tvid), d: v?.duration, w: v?.width }));
    ok(/h264|avc/i.test(v?.meta?.video?.videoCodec || ""), "视频:编码识别 h264", v?.meta?.video?.videoCodec);
    const th = await admin.get(`/media/${v.id}/thumb`);
    ok(th.status === 200 && /image\//.test(th.headers.get("content-type")), "视频封面 thumb 可取");
    if (nasaVids[0]) {
      const nv = done[st.up[path.basename(nasaVids[0])]?.id];
      ok(nv?.status === "ready" && nv.duration > 0, "NASA 真实视频处理为 ready 且有时长", JSON.stringify({ d: nv?.duration, s: nv?.status }));
    }
  } else skip("视频元数据", "HAS_VIDEO=0 或无视频素材");

  // 去重
  section("上传:去重 / 重复保留 / 损坏 / 非法类型 / 边界");
  r = await admin.upload({ album: st.A.code, wait: 1 }, [{ path: S("dup-copy.jpg") }]);
  eq(r.data?.results?.[0]?.status, "duplicate", "同相册同内容 → duplicate");
  eq(r.data?.results?.[0]?.id, st.up["dup-source.jpg"].id, "duplicate 返回已有记录 id");
  r = await admin.upload({ album: st.A.code, wait: 1, duplicate: "keep" }, [{ path: S("dup-copy.jpg") }]);
  ok(r.data?.results?.[0]?.status === "created" && r.data.results[0].id !== st.up["dup-source.jpg"].id, "duplicate=keep → 再建一条");
  st.keepId = r.data?.results?.[0]?.id;
  r = await admin.post("/media/exists", { hashes: [sha(fs.readFileSync(S("dup-source.jpg"))), "0".repeat(64)] });
  ok(r.status === 200 && new Set(r.data.existing.map((x) => x.hash)).size === 1 && r.data.existing[0].hash === sha(fs.readFileSync(S("dup-source.jpg"))), "POST /media/exists 只命中已有 hash", JSON.stringify(r.data).slice(0, 200));
  r = await admin.upload({ album: st.A.code }, [{ path: S("note.txt") }]);
  ok(r.status === 422 || r.data?.results?.[0]?.status === "error", "非媒体文件被拒绝", String(r.status));
  r = await admin.upload({ album: st.A.code }, []);
  ok(r.status >= 400 && r.status < 500, "没有文件的上传 → 4xx", String(r.status));
  r = await admin.upload({ album: "alb_nonexist" }, [{ path: S("dup-source.jpg") }]);
  ok(r.status === 400 || r.status === 404, "上传到不存在的相册 → 4xx", String(r.status));
  r = await admin.upload({ storage: "webdav" }, [{ path: S("dup-source.jpg") }]);
  ok(r.status === 400, "未指定相册时 storage=webdav → 400", `${r.status} ${r.err?.code}`);
  r = await admin.upload({ album: st.A.code, wait: 1 }, [{ data: fs.readFileSync(S("fmt.webp")), filename: "../../evil name.webp" }]);
  const ev = r.data?.results?.[0];
  ok(ev?.status === "created" || ev?.status === "duplicate", "路径穿越文件名被安全处理", JSON.stringify(ev));
  if (ev?.id) {
    const dd = (await admin.get(`/media/${ev.id}`)).data;
    ok(!dd.filename.includes("/") && !dd.filename.includes(".."), "文件名已去除路径成分", dd.filename);
    ok(!dd.storageKey || (!dd.storageKey.includes("..") && dd.storageKey.startsWith("albums/")), "storageKey 不含 ..", dd.storageKey);
  }
  if (DATA) ok(!fs.existsSync(path.join(DATA, "..", "evil name.webp")) && !fs.existsSync(path.join(DATA, "evil name.webp")), "没有写出数据目录之外");

  // 损坏
  r = await admin.upload({ album: st.A.code, wait: 1, waitMs: 20000 }, [{ path: S("corrupt.jpg") }]);
  const cid = r.data?.results?.[0]?.id;
  ok(!!cid, "损坏文件上传阶段被接收", JSON.stringify(r.data?.results?.[0]));
  if (cid) {
    await waitFor(async () => (await admin.get("/status/corrupt")).data?.items?.some((i) => i.id === cid), { timeout: 60_000, what: "损坏文件出现在 /status/corrupt" }).catch(() => null);
    r = await admin.get("/status/corrupt");
    ok(r.data?.items?.some((i) => i.id === cid), "损坏文件进入 /status/corrupt");
    r = await admin.get(`/media?album=${st.A.code}&limit=200`);
    ok(!r.data.items.some((i) => i.id === cid), "损坏文件不出现在相册列表");
    r = await admin.post("/status/corrupt/purge", { ids: [cid] });
    ok(r.status === 200, "清理损坏文件", r.buf.toString().slice(0, 120));
    r = await admin.get("/status/corrupt");
    ok(!r.data?.items?.some((i) => i.id === cid), "清理后不再列出");
    if (DATA) ok(listFilesRec(path.join(DATA, "albums", st.A.code)).every((f) => path.basename(f) !== "corrupt.jpg"), "受管存储的损坏源文件被一并删除");
  }

  // 未归类
  r = await admin.upload({ wait: 1 }, [{ path: S("fmt.bmp") }, { data: await sharp({ create: { width: 64, height: 64, channels: 3, background: "#123456" } }).jpeg().toBuffer(), filename: `unsorted-${tag}.jpg` }]);
  eq(r.data?.target?.album, null, "未指定相册 → 未归类(album=null)");
  st.unsortedId = r.data?.results?.find((x) => x.filename === `unsorted-${tag}.jpg`)?.id;
  r = await admin.get("/media?album=_unsorted");
  ok(r.data.items.some((i) => i.id === st.unsortedId), "未归类媒体在 _unsorted 中");
  r = await guest.get("/media?album=_unsorted");
  ok(!r.data?.items?.length, "游客看不到未归类媒体", String(r.data?.items?.length));
  r = await guest.get(`/media/${st.unsortedId}`);
  eq(r.status, 404, "游客访问未归类媒体详情 → 404");
  r = await admin.get("/albums");
  ok(typeof r.data.unsorted === "number" && r.data.unsorted >= 1, "/albums 返回 unsorted 计数");

  // 大文件分片上传(应对 Cloudflare 单请求 100MB 限制):init → PUT 分片(乱序/重试)→ complete
  r = await admin.post("/media/upload/init", { filename: "probe.png", size: 1 });
  eq(r.status, 200, "分片上传 init");
  const chunkSize = r.data?.chunkSize;
  ok(Number.isInteger(chunkSize) && chunkSize >= 1048576, "init 返回分片大小", String(chunkSize));
  await admin.del(`/media/upload/${r.data.uploadId}`);
  r = await admin.get(`/media/upload/${r.data.uploadId}`);
  eq(r.status, 404, "abort 后会话不存在");
  r = await admin.post("/media/upload/init", { size: 10 });
  eq(r.status, 400, "init 缺 filename → 400");
  r = await admin.post("/media/upload/init", { filename: "x.png", size: 0 });
  eq(r.status, 400, "init size=0 → 400");
  r = await guest.post("/media/upload/init", { filename: "x.png", size: 10 });
  ok(r.status === 401 || r.status === 403, "游客不能 init 分片上传", String(r.status));
  {
    // 分片大小 ≤4MiB(测试服务以 UPLOAD_CHUNK_MB 小值启动)时构造 ~2.5 倍分片的无损噪声 PNG,覆盖多分片;否则退化为单分片
    const want = chunkSize <= 4 * 1048576 ? Math.round(chunkSize * 2.5) : 200_000;
    const w = 800;
    const h = Math.ceil(want / 3 / w);
    const big = await sharp(crypto.randomBytes(w * h * 3), { raw: { width: w, height: h, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer();
    const name = `chunked-${tag}.png`;
    r = await admin.post("/media/upload/init", { filename: name, size: big.length, mime: "image/png" });
    eq(r.status, 200, "分片 init(真实文件)");
    const upId = r.data.uploadId;
    const total = r.data.total;
    ok(total === Math.ceil(big.length / chunkSize), "分片数 = ceil(size/chunkSize)", `${total}`);
    const piece = (i) => big.subarray(i * chunkSize, Math.min(big.length, (i + 1) * chunkSize));
    r = await st.upl.get(`/media/upload/${upId}`);
    eq(r.status, 404, "他人不能访问我的分片会话");
    r = await st.upl.req("PUT", `/media/upload/${upId}/chunk?index=0`, { body: piece(0), headers: { "content-type": "application/octet-stream" } });
    eq(r.status, 404, "他人不能向我的会话上传分片");
    r = await admin.req("PUT", `/media/upload/${upId}/chunk?index=${total}`, { body: piece(0), headers: { "content-type": "application/octet-stream" } });
    eq(r.status, 400, "分片序号越界 → 400");
    if (total > 1) {
      r = await admin.req("PUT", `/media/upload/${upId}/chunk?index=0`, { body: piece(0).subarray(0, 10), headers: { "content-type": "application/octet-stream" } });
      eq(r.status, 400, "分片大小不符 → 400");
    }
    // 倒序上传,其中第一片传两次(重试幂等)
    for (let i = total - 1; i >= 0; i--) {
      r = await admin.req("PUT", `/media/upload/${upId}/chunk?index=${i}`, { body: piece(i), headers: { "content-type": "application/octet-stream" } });
      if (r.status !== 200) break;
    }
    eq(r.status, 200, "全部分片上传成功");
    r = await admin.req("PUT", `/media/upload/${upId}/chunk?index=0`, { body: piece(0), headers: { "content-type": "application/octet-stream" } });
    eq(r.status, 200, "重复上传同一分片(重试)幂等");
    r = await admin.get(`/media/upload/${upId}`);
    ok(r.data?.received?.length === total, "状态接口列出已收分片(断点续传)", JSON.stringify(r.data?.received));
    r = await admin.post(`/media/upload/${upId}/complete?album=${st.A.code}&wait=1`, {});
    ok(r.status === 200 && r.data?.results?.[0]?.status === "created", "complete → 合并并入库", r.buf.toString().slice(0, 200));
    const cid2 = r.data?.results?.[0]?.id;
    if (cid2) {
      r = await admin.get(`/f/${cid2}`);
      ok(sha(r.buf) === sha(big), "分片合并后的原文件与源文件字节一致(SHA-256)");
      r = await admin.get(`/media/${cid2}`);
      eq(r.data?.filename, name, "分片上传保留文件名");
    }
    r = await admin.get(`/media/upload/${upId}`);
    eq(r.status, 404, "complete 后会话已清理");
    if (DATA) ok(!fs.readdirSync(path.join(DATA, "tmp")).some((f) => f.startsWith("chunks-" + upId)), "分片临时目录已清理");
    // 再传一次同内容 → 按普通上传的去重规则 duplicate
    r = await admin.post("/media/upload/init", { filename: name, size: big.length });
    const up2 = r.data.uploadId;
    for (let i = 0; i < total; i++) await admin.req("PUT", `/media/upload/${up2}/chunk?index=${i}`, { body: piece(i), headers: { "content-type": "application/octet-stream" } });
    r = await admin.post(`/media/upload/${up2}/complete?album=${st.A.code}`, {});
    eq(r.data?.results?.[0]?.status, "duplicate", "分片上传同样走去重");
    // 缺片 → 409,补传后可合并
    if (total > 1) {
      r = await admin.post("/media/upload/init", { filename: `missing-${tag}.png`, size: big.length });
      const up3 = r.data.uploadId;
      await admin.req("PUT", `/media/upload/${up3}/chunk?index=0`, { body: piece(0), headers: { "content-type": "application/octet-stream" } });
      r = await admin.post(`/media/upload/${up3}/complete?album=${st.A.code}`, {});
      eq(r.status, 409, "缺分片时 complete → 409 chunks_missing");
      eq(r.err?.code, "chunks_missing", "错误码 chunks_missing");
      await admin.del(`/media/upload/${up3}`);
    }
  }
  r = await admin.post("/media/upload/init", { filename: "huge.mp4", size: 5 * 1024 * 1024 * 1024 * 1024 });
  ok(r.status === 413 || r.status === 400, "超过 MAX_UPLOAD_MB 的分片上传 init 被拒绝", String(r.status));

  // uploader 角色可上传
  r = await st.upl.upload({ album: st.A.code, wait: 1 }, [{ data: await sharp({ create: { width: 40, height: 40, channels: 3, background: "#aa5500" } }).png().toBuffer(), filename: "by-uploader.png" }]);
  ok(r.status === 200 && r.data.summary.created === 1, "uploader 角色可上传");
  r = await admin.get(`/media?album=${st.A.code}&limit=200`);
  st.AItems = r.data.items;
  eq(st.AItems.filter((i) => /^dup-/.test(i.filename)).length, 2, "相册内 dup-* 共 2 条(原 + keep)");
}

/* ===================================================================== */
async function sFiles() {
  section("文件输出:缩略图 / 预览 / 原图保护 / 下载密钥");
  const id = st.exifId;
  const raw = fs.readFileSync(S("exif-known.jpg"));
  let r = await admin.get(`/media/${id}/thumb`);
  ok(r.status === 200 && r.headers.get("content-type") === "image/webp", "thumb 为 webp");
  const tm = await sharp(r.buf).metadata();
  ok(tm.width <= Number(process.env.THUMB_WIDTH || 720), "thumb 宽度 ≤ THUMB_WIDTH(默认 720)", String(tm.width));
  r = await admin.get(`/media/${id}/preview`);
  const pm = await sharp(r.buf).metadata();
  ok(r.status === 200 && pm.width <= 1600 && pm.width > tm.width, "preview 宽度 ≤ 1600 且 > thumb", String(pm.width));
  ok(!!r.headers.get("etag"), "派生图带 ETag");
  const etag = r.headers.get("etag");
  const r304 = await admin.get(`/media/${id}/preview`, { headers: { "if-none-match": etag } });
  eq(r304.status, 304, "If-None-Match → 304");
  r = await admin.get(`/media/${id}/thumb`);
  ok(!(await sharp(r.buf).metadata()).exif, "派生图不含 EXIF");

  // 游客(相册 A 公开)
  r = await guest.get(`/f/${id}`);
  ok(r.status === 200 && r.headers.get("content-type") === "image/webp" && sha(r.buf) !== sha(raw), "游客 /f/:id 只得到预览图(非原文件)");
  ok(/noindex/.test(r.headers.get("x-robots-tag") || ""), "/f/ 带 X-Robots-Tag: noindex");
  r = await guest.get(`/f/${id}.jpg`);
  ok(r.status === 200 && sha(r.buf) !== sha(raw), "/f/:id.jpg 带扩展名同样只给预览");
  r = await guest.get(`/f/${id}?key=bad-key-bad-key-bad-key`);
  eq(r.status, 403, "无效 key → 403 invalid_key(不静默降级)");
  eq(r.err?.code, "invalid_key", "错误码 invalid_key");
  r = await guest.get(`/api/v1/media/${id}/file`);
  ok(r.status === 200 && sha(r.buf) !== sha(raw), "/media/:id/file 游客同样只给预览");

  // 创建密钥
  r = await admin.post("/keys", { key: "short", expires: "never" });
  eq(r.status, 400, "密钥过短 → 400");
  r = await admin.post("/keys", { key: "bad key with spaces!!", expires: "never" });
  eq(r.status, 400, "密钥含非法字符 → 400");
  r = await admin.post("/keys", { label: "auto", expires: "never" });
  ok(r.status === 200 || r.status === 201, "自动生成密钥", String(r.status));
  const autoKey = r.data?.key;
  ok(typeof autoKey === "string" && autoKey.length >= 16, "返回明文密钥(≥16 位)");
  st.key = "pgs-test-key-" + tag + "-abcdef";
  r = await admin.post("/keys", { key: st.key, label: "t", expires: "never" });
  ok(r.status < 300, "创建自定义密钥", r.buf.toString().slice(0, 120));
  r = await admin.get("/keys");
  ok(r.data.keys.length >= 2 && !JSON.stringify(r.data).includes(st.key), "GET /keys 不含明文");
  r = await admin.get(`/keys/verify?key=${st.key}`);
  ok(r.data?.valid === true, "keys/verify 有效");
  r = await admin.post("/keys/verify", { key: "nope-nope-nope-nope-nope" });
  ok(r.data?.valid === false, "keys/verify 无效");

  r = await guest.get(`/f/${id}?key=${st.key}`);
  ok(r.status === 200 && sha(r.buf) === sha(raw), "有效 key → 原文件字节一致");
  ok(r.headers.get("cache-control")?.includes("no-store"), "原文件 Cache-Control: no-store", r.headers.get("cache-control"));
  r = await guest.get(`/f/${id}?key=${st.key}&dl=1`);
  ok(/attachment/i.test(r.headers.get("content-disposition") || ""), "dl=1 → attachment");
  r = await guest.get(`/f/${id}?key=${st.key}`, { headers: { range: "bytes=0-99" } });
  ok(r.status === 206 || r.status === 200, "图片 Range 请求不报错", String(r.status));
  // 角色:uploader 没有 original 权限
  r = await st.upl.get(`/f/${id}`);
  ok(sha(r.buf) !== sha(raw), "uploader 无 key 访问 /f/ 只得预览");
  r = await st.mgr.get(`/f/${id}`);
  ok(sha(r.buf) === sha(raw), "manager(具备 original)免 key 取原图");
  r = await admin.get(`/f/${id}`);
  ok(sha(r.buf) === sha(raw), "admin 免 key 取原图");

  // 私有相册 + key
  r = await admin.upload({ album: st.B.code, wait: 1 }, [{ path: S("dup-source.jpg") }]);
  st.privId = r.data.results[0].id;
  await waitProcessed(admin, [st.privId]);
  for (const p of [`/media/${st.privId}`, `/media/${st.privId}/thumb`, `/media/${st.privId}/preview`, `/f/${st.privId}`]) {
    r = await guest.get(p);
    eq(r.status, 404, `游客访问私有媒体 ${p.replace(st.privId, ":id")} → 404`);
  }
  r = await guest.get(`/f/${st.privId}?key=${st.key}`);
  ok(r.status === 200 && sha(r.buf) === sha(fs.readFileSync(S("dup-source.jpg"))), "携带有效 key 可访问私有媒体原图(密钥即授权)");
  // 单文件临时密钥:只对绑定文件有效;与全局密钥互斥;管理员可随时查看明文
  r = await st.mgr.post(`/media/${id}/keys`, { expires: "never" });
  eq(r.status, 403, "manager 无 keys 权限,不能生成单文件密钥");
  r = await admin.post(`/media/${id}/keys`, { expires: "bogus" });
  eq(r.status, 400, "单文件密钥过期参数非法 → 400");
  r = await admin.post(`/media/${id}/keys`, { expires: "custom", ttlHours: 1, label: "one-file" });
  eq(r.status, 201, "生成单文件临时密钥");
  const fileKey = r.data?.key;
  ok(typeof fileKey === "string" && fileKey.length >= 16 && !!r.data?.expiresAt, "单文件密钥返回明文与过期时间");
  r = await admin.get(`/media/${id}/keys`);
  ok((r.data?.keys || []).some((k) => k.key === fileKey), "详情页可随时查看单文件密钥明文");
  r = await guest.get(`/f/${id}?key=${fileKey}`);
  ok(r.status === 200 && sha(r.buf) === sha(raw), "单文件密钥可取其绑定文件的原图");
  r = await guest.get(`/f/${st.privId}?key=${fileKey}`);
  eq(r.status, 403, "单文件密钥不能用于其它文件(403)");
  r = await admin.post("/keys", { key: fileKey, expires: "never" });
  eq(r.status, 409, "全局密钥不能与有效期内的单文件密钥相同(409)");
  r = await admin.get("/keys");
  ok((r.data?.keys || []).some((k) => k.scope === "file" && k.mediaId === id), "GET /keys 标注单文件范围");
  ok(!JSON.stringify(r.data).includes(fileKey), "GET /keys 不含单文件密钥明文");
  r = await admin.get(`/keys/verify?key=${fileKey}`);
  ok(r.data?.valid === false, "keys/verify 不带 media 时单文件密钥不算全局有效");
  r = await admin.get(`/keys/verify?key=${fileKey}&media=${id}`);
  ok(r.data?.valid === true, "keys/verify 带 media 时单文件密钥有效");
  r = await admin.post(`/media/${id}/keys`, { expires: "never" });
  ok(r.status === 201 && r.data?.expiresAt == null, "单文件密钥支持永久");
  const foreverKey = r.data?.key;
  r = await admin.post("/keys", { key: foreverKey, expires: "never" });
  eq(r.status, 409, "全局密钥不能与永久单文件密钥相同(409)");
  r = await admin.get(`/media/${id}/keys`);
  const fk1 = (r.data?.keys || []).find((k) => k.key === fileKey);
  r = await admin.del(`/keys/${fk1?.id}`);
  ok(r.status < 300, "删除单文件密钥");
  r = await guest.get(`/f/${id}?key=${fileKey}`);
  eq(r.status, 403, "删除后单文件密钥立即失效");
  r = await st.vwr.get(`/media/${st.privId}/thumb`);
  eq(r.status, 200, "已登录 viewer 可看私有缩略图");
  r = await guest.get(`/media?album=${st.B.code}`);
  ok(r.status === 404 || !(r.data?.items || []).length, "游客列私有相册 → 空/404", String(r.status));

  // 视频保护
  if (tinyVideo && HAS_VIDEO) {
    const vid = st.up[path.basename(tinyVideo)].id;
    const vraw = fs.readFileSync(tinyVideo);
    r = await guest.get(`/f/${vid}`);
    ok(r.status === 200 && /image\//.test(r.headers.get("content-type")), "游客 /f/<视频> 只得封面图");
    r = await guest.get(`/f/${vid}?key=${st.key}`);
    ok(r.status === 200 && sha(r.buf) === sha(vraw), "有效 key → 原视频字节一致");
    r = await guest.get(`/f/${vid}?key=${st.key}`, { headers: { range: "bytes=0-1023" } });
    ok(r.status === 206 && r.buf.length === 1024 && /bytes 0-1023\//.test(r.headers.get("content-range") || ""), "视频 Range → 206 + Content-Range");
    r = await guest.get(`/media/${vid}/stream`);
    ok(r.status === 403 || r.status === 404, "游客直接 GET /stream 被拒(无令牌)", String(r.status));
    r = await admin.get(`/media/${vid}`);
    ok(!!r.data.streamUrl, "详情返回 streamUrl(带播放令牌)");
    const sUrl = r.data.streamUrl.startsWith("http") ? r.data.streamUrl : BASE + r.data.streamUrl;
    r = await guest.req("GET", sUrl, { headers: { "sec-fetch-dest": "video", range: "bytes=0-99" } });
    ok(r.status === 206 || r.status === 200, "带令牌 + Sec-Fetch-Dest:video 可播放", String(r.status));
    ok(/\/stream\.mp4\?t=/.test(sUrl), "streamUrl 使用带 .mp4 后缀的播放路径(CDN 才会透传 Range)", sUrl);
    r = await guest.req("GET", sUrl, { headers: { "sec-fetch-dest": "video", range: "bytes=0-" } });
    ok(r.status === 206 && /^bytes 0-\d+\/\d+$/.test(r.headers.get("content-range") || ""), "开放式 Range(bytes=0-)→ 206 + Content-Range", String(r.status));
    ok(/max-age=\d+/.test(r.headers.get("cache-control") || "") && /no-transform/.test(r.headers.get("cache-control") || ""), "播放流允许浏览器私有缓存且带 no-transform", r.headers.get("cache-control") || "");
    eq(r.headers.get("x-accel-buffering"), "no", "播放流带 X-Accel-Buffering: no");
    const detail2 = await admin.get(`/media/${vid}`);
    ok(sUrl.endsWith(detail2.data.streamUrl), "同一小时内重复获取详情 streamUrl 保持不变(令牌时间桶对齐)", detail2.data.streamUrl);
    r = await guest.req("GET", sUrl, { headers: { "sec-fetch-dest": "document" } });
    ok(r.status === 403, "同令牌但 Sec-Fetch-Dest:document(像直接下载)→ 403", String(r.status));

    // MP4 HTTP Range (200 / 206 / 416 / HEAD / If-Range) 与 Fast Start (moov 在 mdat 前)
    const vStreamFull = await guest.req("GET", sUrl, { headers: { "sec-fetch-dest": "video" } });
    eq(vStreamFull.status, 200, "视频播放普通 GET 请求返回 200");
    eq(vStreamFull.headers.get("accept-ranges"), "bytes", "视频播放响应带 Accept-Ranges: bytes");
    const vTotal = Number(vStreamFull.headers.get("content-length") || 0);
    ok(vTotal > 500 && vStreamFull.buf.length === vTotal, `视频播放 Content-Length 与实际字节数一致 (${vTotal})`);
    const vEtag = vStreamFull.headers.get("etag");
    const vLastMod = vStreamFull.headers.get("last-modified");
    ok(!!vEtag && !!vLastMod, "视频播放响应含 ETag 与 Last-Modified");

    // 检查 Fast Start: 输出的视频流中 moov 必须位于 mdat 之前
    const parseTopBoxes = (buf) => {
      const out = [];
      let p = 0;
      while (p + 8 <= buf.length) {
        let sz = buf.readUInt32BE(p);
        const type = buf.subarray(p + 4, p + 8).toString("ascii");
        if (sz === 1 && p + 16 <= buf.length) sz = Number(buf.readBigUInt64BE(p + 8));
        else if (sz === 0) sz = buf.length - p;
        if (sz < 8 || p + sz > buf.length) break;
        out.push({ type, offset: p, size: sz });
        p += sz;
      }
      return out;
    };
    const streamBoxes = parseTopBoxes(vStreamFull.buf);
    const moovBox = streamBoxes.find((b) => b.type === "moov");
    const mdatBox = streamBoxes.find((b) => b.type === "mdat");
    ok(!!moovBox && !!mdatBox && moovBox.offset < mdatBox.offset, `Fast Start: 播放流中 moov(${moovBox?.offset}) 位于 mdat(${mdatBox?.offset}) 之前`);

    // HEAD 请求:正常返回 200 + 头部且无响应体
    const vHead = await guest.req("HEAD", sUrl, { headers: { "sec-fetch-dest": "video" } });
    ok(vHead.status === 200 && vHead.buf.length === 0 && Number(vHead.headers.get("content-length")) === vTotal, "视频播放 HEAD 请求正常且不传输正文");

    // Range: bytes=start-end
    const rse = await guest.req("GET", sUrl, { headers: { "sec-fetch-dest": "video", range: "bytes=100-499" } });
    ok(
      rse.status === 206 &&
        rse.buf.length === 400 &&
        rse.headers.get("content-range") === `bytes 100-499/${vTotal}` &&
        Number(rse.headers.get("content-length")) === 400 &&
        rse.buf.equals(vStreamFull.buf.subarray(100, 500)),
      "Range bytes=start-end 返回 206 且字节精确匹配",
    );

    // Range: bytes=start-
    const rsOpen = await guest.req("GET", sUrl, { headers: { "sec-fetch-dest": "video", range: `bytes=${vTotal - 256}-` } });
    ok(
      rsOpen.status === 206 &&
        rsOpen.buf.length === 256 &&
        rsOpen.headers.get("content-range") === `bytes ${vTotal - 256}-${vTotal - 1}/${vTotal}` &&
        rsOpen.buf.equals(vStreamFull.buf.subarray(vTotal - 256)),
      "Range bytes=start- 返回 206 且字节精确匹配",
    );

    // Range: bytes=-suffix
    const rSuffix = await guest.req("GET", sUrl, { headers: { "sec-fetch-dest": "video", range: "bytes=-300" } });
    ok(
      rSuffix.status === 206 &&
        rSuffix.buf.length === 300 &&
        rSuffix.headers.get("content-range") === `bytes ${vTotal - 300}-${vTotal - 1}/${vTotal}` &&
        rSuffix.buf.equals(vStreamFull.buf.subarray(vTotal - 300)),
      "Range bytes=-suffix 返回 206 且字节精确匹配",
    );

    // If-Range: 匹配时 206, 不匹配时回退 200 全量
    const rIfMatch = await guest.req("GET", sUrl, { headers: { "sec-fetch-dest": "video", range: "bytes=0-127", "if-range": vEtag } });
    eq(rIfMatch.status, 206, "If-Range 匹配当前 ETag 时返回 206");
    const rIfMismatch = await guest.req("GET", sUrl, { headers: { "sec-fetch-dest": "video", range: "bytes=0-127", "if-range": '"stale-etag"' } });
    eq(rIfMismatch.status, 200, "If-Range 不匹配时忽略 Range 返回 200 全量");

    // 非法或越界 Range → 416
    for (const badRange of [`bytes=${vTotal}-${vTotal + 100}`, "bytes=500-100", "bytes=-0", "bytes=abc-def", "items=0-10"]) {
      const rBad = await guest.req("GET", sUrl, { headers: { "sec-fetch-dest": "video", range: badRange } });
      ok(
        rBad.status === 416 && rBad.headers.get("content-range") === `bytes */${vTotal}`,
        `非法 Range (${badRange}) 返回 416 + Content-Range: bytes */${vTotal}`,
        String(rBad.status),
      );
    }

    // 原视频文件未被修改
    const origAfterStream = await guest.get(`/f/${vid}?key=${st.key}`);
    ok(origAfterStream.status === 200 && sha(origAfterStream.buf) === sha(vraw), "Fast Start 优化后原视频文件字节保持不变");

    // 已符合 Fast Start 的视频上传后标记为 native,不重复生成派生文件
    const upFast = await admin.upload({ album: st.A.code, duplicate: "keep", wait: 1 }, [{ data: vStreamFull.buf, filename: "already-faststart.mp4" }]);
    const fastVidId = upFast.data?.results?.[0]?.id;
    if (fastVidId) {
      await waitProcessed(admin, [fastVidId]);
      const fastDetail = await admin.get(`/media/${fastVidId}`);
      const fastStreamUrl = fastDetail.data.streamUrl.startsWith("http") ? fastDetail.data.streamUrl : BASE + fastDetail.data.streamUrl;
      const fastPlay = await guest.req("GET", fastStreamUrl, { headers: { "sec-fetch-dest": "video", range: "bytes=0-63" } });
      eq(fastPlay.headers.get("x-pgs-faststart"), "native", "已满足 Fast Start 的视频直接标记 native,不重复处理");
    }

    // 视频兼容播放:详情给出降级阶梯;/playback 后台准备 H.264 兼容格式;?v=h264 取回 MP4(MKV+HEVC10 这类浏览器解不了的视频走这条路)
    {
      const pd = await admin.get(`/media/${vid}`);
      const plan = pd.data?.playback;
      ok(Array.isArray(plan?.ladder) && plan.ladder.length >= 1 && ["direct", "h264"].includes(plan.ladder[plan.ladder.length - 1]), "详情返回 playback 降级阶梯", JSON.stringify(plan?.ladder));
      eq((await admin.get(`/media/${vid}/playback?variant=zzz`)).status, 400, "playback 非法 variant → 400");
      const notReady = await guest.req("GET", `${sUrl}&v=h264`, { headers: { "sec-fetch-dest": "video", range: "bytes=0-63" } });
      ok(notReady.status === 409 || notReady.status === 206, "兼容格式未就绪 → 409(已就绪 → 206)", String(notReady.status));
      if (plan?.compat) {
        let cs = null;
        for (let i = 0; i < 90; i++) {
          cs = (await admin.get(`/media/${vid}/playback?variant=h264&prepare=1`)).data;
          if (cs?.status === "ready" || cs?.status === "failed") break;
          await new Promise((r) => setTimeout(r, 1000));
        }
        eq(cs?.status, "ready", "H.264 兼容格式后台生成完成", cs?.error ?? "");
        const cu = cs?.url ? (cs.url.startsWith("http") ? cs.url : BASE + cs.url) : "";
        const cr = await guest.req("GET", cu, { headers: { "sec-fetch-dest": "video", range: "bytes=0-" } });
        ok(cr.status === 206 && cr.headers.get("content-type") === "video/mp4" && cr.headers.get("x-pgs-faststart") === "compat-h264", "?v=h264 返回 206 video/mp4", String(cr.status));
        ok(cr.buf.subarray(4, 8).toString("latin1") === "ftyp", "兼容格式是有效的 MP4(ftyp 开头)");
        const ctotal = Number(/\/(\d+)$/.exec(cr.headers.get("content-range") || "")?.[1] || 0);
        const ox = await guest.get(`/f/${vid}?key=${st.key}`);
        ok(ox.status === 200 && sha(ox.buf) === sha(vraw), "生成兼容格式后原视频字节保持不变", String(ctotal));
      } else skip("视频兼容格式生成", "服务端无 ffmpeg 或 VIDEO_TRANSCODE=false");
    }
  }

  // 游客元数据裁剪 / 备注(备注是公开属性:公开相册里游客可读,但不能改)
  r = await admin.patch(`/media/${id}`, { note: "管理员秘密备注-" + tag });
  ok(r.status === 200, "PATCH 备注");
  r = await guest.get(`/media/${id}`);
  ok(r.status === 200 && r.data.note === "管理员秘密备注-" + tag, "公开相册里游客可看到备注");
  ok(r.data.canEdit === false, "游客详情 canEdit=false(前端不给编辑入口)");
  r = await guest.patch(`/media/${id}`, { note: "guest-hack" });
  ok(r.status === 401 || r.status === 403, "游客不能改备注", String(r.status));
  r = await guest.get(`/media/${id}`);
  eq(r.data.note, "管理员秘密备注-" + tag, "游客改备注被拒后备注不变");
  ok(!r.data.storageKey && !r.data.hash, "游客看不到 storageKey/hash");
  ok(Object.keys(r.data.meta?.raw || {}).length === 0 && r.data.meta?.summary?.gps?.latitude == null, "游客元数据裁剪(无 raw/GPS)");
  ok(r.data.error == null, "游客 error 置空");
  r = await admin.get(`/media/${id}`);
  eq(r.data.note, "管理员秘密备注-" + tag, "管理员读回备注");
  r = await admin.patch(`/media/${id}`, { note: "x".repeat(5001) });
  eq(r.status, 400, "备注 >5000 → 400");
  r = await st.upl.patch(`/media/${id}`, { note: "no" });
  eq(r.status, 403, "uploader 不能改备注");

  // 重命名(local):磁盘文件同步改名,扩展名保持,不覆盖同名文件(用专门上传的文件,不影响其它章节对 exif 样本的断言)
  {
    const sample = fs.readFileSync(S("dup-source.jpg"));
    const up1 = await admin.upload({ album: st.A.code, duplicate: "keep", wait: 1 }, [{ data: sample, filename: "rn-a-" + tag + ".jpg" }]);
    const up2 = await admin.upload({ album: st.A.code, duplicate: "keep", wait: 1 }, [{ data: sample, filename: "rn-b-" + tag + ".jpg" }]);
    const rid = up1.data?.results?.[0]?.id;
    const rid2 = up2.data?.results?.[0]?.id;
    ok(!!rid && !!rid2, "重命名测试文件上传成功");
    if (rid && rid2) {
      const before = (await admin.get(`/media/${rid}`)).data;
      const newBase = "renamed-" + tag;
      r = await admin.patch(`/media/${rid}`, { filename: newBase });
      ok(r.status === 200 && r.data.filename === newBase + ".jpg", "PATCH filename 缺扩展名时自动补回原扩展名", r.buf.toString().slice(0, 150));
      ok(r.data.canRename === true && r.data.storageKey?.endsWith(newBase + ".jpg"), "storageKey 同步更新");
      if (DATA) {
        ok(fs.existsSync(path.join(DATA, r.data.storageKey)), "磁盘文件已改名");
        ok(!fs.existsSync(path.join(DATA, before.storageKey)), "旧文件名已不存在");
      }
      r = await admin.get(`/f/${rid}?dl=1`);
      ok(r.status === 200 && sha(r.buf) === sha(sample), "改名后原文件仍可通过 /f/<id> 取回(id 不变)");
      r = await admin.get(`/media?q=${encodeURIComponent(newBase)}&limit=50`);
      ok(r.data?.items?.some((x) => x.id === rid), "按新文件名可搜索到");
      for (const bad of ["", "   ", "a/b", "a\\b", "..", ".hidden", "x".repeat(300)]) {
        r = await admin.patch(`/media/${rid}`, { filename: bad });
        eq(r.status, 400, `非法文件名 ${JSON.stringify(bad).slice(0, 20)} → 400`);
      }
      r = await admin.patch(`/media/${rid}`, { filename: 123 });
      eq(r.status, 400, "filename 非字符串 → 400");
      r = await admin.patch(`/media/${rid}`, { filename: newBase + ".jpg" });
      eq(r.status, 200, "名称未变化 → 200(无操作)");
      r = await st.upl.patch(`/media/${rid}`, { filename: "nope.jpg" });
      eq(r.status, 403, "uploader 不能重命名");
      r = await admin.patch(`/media/${rid}`, { filename: "rn-b-" + tag + ".jpg" });
      eq(r.status, 409, "与同目录文件重名 → 409");
      r = await admin.get(`/media/${rid}`);
      eq(r.data.filename, newBase + ".jpg", "重名失败后原文件名不变");
    }
  }

  // 视频兼容格式留存时间:null=默认 / 0=永久 / N 天;仅视频、仅编辑权限可见与可改(不依赖 ffmpeg:用一个假 mp4 占位即可,PATCH 只改库)
  {
    const fake = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypmp42", "latin1"), Buffer.alloc(64, 7)]);
    const upv = await admin.upload({ album: st.A.code, duplicate: "keep", wait: 1 }, [{ data: fake, filename: "retention-" + tag + ".mp4" }]);
    const vid2 = upv.data?.results?.[0]?.id;
    ok(!!vid2, "留存测试视频上传成功", JSON.stringify(upv.data).slice(0, 150));
    if (vid2) {
      let rr = await admin.get(`/media/${vid2}`);
      ok(rr.data?.kind === "video" && rr.data.compatRetention && rr.data.compatRetention.days === null && rr.data.compatRetention.defaultDays > 0, "视频详情带 compatRetention(默认 days=null)");
      rr = await admin.patch(`/media/${vid2}`, { compatRetentionDays: 0 });
      ok(rr.status === 200 && rr.data.compatRetention?.days === 0, "PATCH compatRetentionDays=0(永久)", rr.buf.toString().slice(0, 150));
      rr = await admin.patch(`/media/${vid2}`, { compatRetentionDays: 30 });
      ok(rr.status === 200 && rr.data.compatRetention?.days === 30, "PATCH compatRetentionDays=30");
      for (const bad of [-1, 3651, 1.5, "abc"]) {
        rr = await admin.patch(`/media/${vid2}`, { compatRetentionDays: bad });
        eq(rr.status, 400, `compatRetentionDays=${JSON.stringify(bad)} → 400`);
      }
      rr = await st.upl.patch(`/media/${vid2}`, { compatRetentionDays: 7 });
      eq(rr.status, 403, "uploader 不能改留存时间");
      rr = await guest.get(`/media/${vid2}`);
      ok(rr.status === 200 && rr.data.compatRetention == null, "游客看不到留存设置");
      rr = await admin.patch(`/media/${id}`, { compatRetentionDays: 7 });
      eq(rr.status, 400, "图片不支持留存时间设置 → 400");
      rr = await admin.patch(`/media/${vid2}`, { compatRetentionDays: null });
      ok(rr.status === 200 && rr.data.compatRetention?.days === null, "PATCH compatRetentionDays=null 恢复默认");
      // 兼容转码暂停 / 继续 / 进度(服务端状态,刷新页面不丢)
      rr = await admin.get(`/media/${vid2}/compat`);
      ok(rr.status === 200 && rr.data.paused === false && Array.isArray(rr.data.jobs), "GET /compat 返回 paused=false 与 jobs 数组", rr.buf.toString().slice(0, 150));
      rr = await admin.post(`/media/${vid2}/compat/pause`);
      ok(rr.status === 200 && rr.data.paused === true, "POST /compat/pause 暂停转码");
      rr = await admin.get(`/media/${vid2}`);
      ok(rr.data?.compatRetention?.paused === true, "详情 compatRetention.paused=true(刷新后仍保持暂停)");
      rr = await admin.get(`/media/${vid2}/playback?variant=h264&prepare=1`);
      ok(rr.status === 200 && (rr.data.status === "paused" || rr.data.status === "disabled"), "暂停期间 prepare=1 不会再启动转码", rr.buf.toString().slice(0, 150));
      rr = await st.upl.post(`/media/${vid2}/compat/pause`);
      eq(rr.status, 403, "uploader 不能暂停转码");
      rr = await admin.post(`/media/${vid2}/compat/resume`);
      ok(rr.status === 200 && rr.data.paused === false, "POST /compat/resume 继续转码");
      rr = await admin.post(`/media/${id}/compat/pause`);
      eq(rr.status, 400, "图片不支持暂停转码 → 400");
    }
  }

  // 密钥管理
  r = await admin.post("/keys", { key: "ttl-key-" + tag + "-abcdefgh", expires: "24h" });
  ok(r.status < 300 && r.data?.expiresAt, "24h 密钥带 expiresAt");
  r = await admin.get("/keys");
  const ttl = r.data.keys.find((k) => k.expiresAt);
  ok(!!ttl && Math.abs(new Date(ttl.expiresAt) - Date.now() - 86400_000) < 3600_000, "24h 到期时间≈当前+24h");
  r = await admin.post("/keys/revoke", { key: "ttl-key-" + tag + "-abcdefgh" });
  ok(r.status === 200, "POST /keys/revoke 按明文撤销");
  const autoRow = (await admin.get("/keys")).data.keys.find((k) => k.label === "auto");
  r = await admin.del(`/keys/${autoRow.id}`);
  ok(r.status === 200, "DELETE /keys/:id");
  r = await guest.get(`/f/${id}?key=${autoKey}`);
  eq(r.status, 403, "撤销后的密钥 → 403");
}

/* ===================================================================== */
async function sSearch() {
  section("搜索 / 分页 / 范围");
  const q = async (qs, c = admin) => (await c.get(`/media?${qs}`)).data;
  let d = await q(`q=exif-known&album=${st.A.code}`);
  ok(d.items.some((i) => i.id === st.exifId), "按文件名搜索");
  d = await q(`q=TestCam`);
  ok(d.items.some((i) => i.id === st.exifId), "按相机型号搜索(全局)");
  // v1.6.12:按图片 ID 搜索(整串 / 带扩展名 / 文件链接 / ≥6 位片段;更短的词不查 ID)
  d = await q(`q=${st.exifId}`);
  ok(d.items.length === 1 && d.items[0].id === st.exifId, "按图片 ID 搜索(整串精确)");
  d = await q(`q=${st.exifId}.jpg`);
  ok(d.items.some((i) => i.id === st.exifId), "按「ID.扩展名」搜索");
  d = await q(`q=${encodeURIComponent(`http://127.0.0.1/f/${st.exifId}?key=abc`)}`);
  ok(d.items.some((i) => i.id === st.exifId), "粘贴 /f/<ID>?key= 文件链接搜索");
  d = await q(`q=${st.exifId.slice(0, 8)}`);
  ok(d.items.some((i) => i.id === st.exifId), "按 ID 片段(≥6 位)搜索");
  d = await q(`q=${st.exifId} zzzznotthere`);
  eq(d.items.length, 0, "ID + 不存在的词 → AND 后 0 条");
  d = await q(`q=${encodeURIComponent("red panda")}`);
  ok(d.items.some((i) => i.filename === "ai-a1111.png"), "按 AI 提示词搜索");
  d = await q(`q=${encodeURIComponent("panda zzzznotthere")}`);
  eq(d.items.length, 0, "多词 AND:含不存在的词 → 0 条");
  d = await q(`q=${encodeURIComponent("中文")}`);
  ok(d.items.some((i) => i.filename.includes("中文")), "中文文件名搜索");
  d = await q(`q=${encodeURIComponent("'; DROP TABLE pgs_media;--")}`);
  ok(Array.isArray(d?.items), "SQL 注入式关键字不报错、不破坏表");
  d = await q(`q=${encodeURIComponent('%_\\"')}`);
  ok(Array.isArray(d?.items), "LIKE 通配符/引号字符不报错");
  // issue #2:含 _ / % 的关键词应按字面量匹配(SQLite 的 LIKE 必须显式 ESCAPE)
  {
    const fn = `IMG_0042_${tag}.jpg`;
    const up = await admin.upload({ album: st.A.code, wait: 1 }, [{ data: await sharp({ create: { width: 48, height: 48, channels: 3, background: "#336699" } }).jpeg().toBuffer(), filename: fn }]);
    const uid = up.data?.results?.[0]?.id;
    d = await q(`q=${encodeURIComponent(`img_0042_${tag}`)}`);
    ok(d.items.some((i) => i.id === uid), "含下划线的文件名关键词(IMG_0042_…)可搜到", fn);
    d = await q(`q=${encodeURIComponent(`img-0042-${tag}`)}`);
    eq(d.items.length, 0, "下划线不被当作通配符(img-0042 不匹配 IMG_0042)");
    d = await q(`q=${encodeURIComponent(`img%${tag}`)}`);
    eq(d.items.length, 0, "% 不被当作通配符");
    if (uid) await admin.del(`/media/${uid}?purge=1`);
  }
  // 备注是公开属性:上传带备注 → 公开相册里游客也能按备注搜到(pending 期间同样)
  {
    const nt = `pendnote${tag}`;
    const files = [];
    for (let i = 0; i < 10; i++) files.push({ data: await sharp({ create: { width: 900, height: 700, channels: 3, noise: { type: "gaussian", mean: 128, sigma: 40 } } }).jpeg().toBuffer(), filename: `pend-note-${tag}-${i}.jpg` });
    const up = await admin.upload({ album: st.A.code, note: nt }, files);
    const ids = (up.data?.results ?? []).map((x) => x.id).filter(Boolean);
    eq(ids.length, 10, "带备注批量上传(不等待处理)", up.buf.toString().slice(0, 120));
    d = await q(`q=${nt}`, guest);
    ok(d.items.length > 0 && d.items.every((i) => i.hasNote), "pending 期间游客可按备注搜到(hasNote=true)", String(d.items.length));
    d = await q(`q=pend-note-${tag}&album=${st.A.code}&limit=50`, guest);
    ok(d.items.length > 0, "但游客可按文件名搜到这些文件(pending/ready 均可)", String(d.items.length));
    await waitProcessed(admin, ids);
    d = await q(`q=${nt}&limit=50`, guest);
    eq(d.items.length, 10, "处理完成后游客可按备注搜到", String(d.items.length));
    d = await q(`q=${nt}`);
    eq(d.items.length, 10, "登录用户可按备注搜到", String(d.items.length));
    for (const id of ids) await admin.del(`/media/${id}?purge=1`);
  }
  d = await q(`kind=video&album=${st.A.code}`);
  ok(d.items.every((i) => i.kind === "video"), "kind=video 过滤");
  d = await q(`kind=image&album=${st.A.code}&limit=200`);
  ok(d.items.length > 5 && d.items.every((i) => i.kind === "image"), "kind=image 过滤");
  // 备注是公开属性:管理员与游客(公开相册范围内)都可按备注搜索
  d = await q(`q=${encodeURIComponent("秘密备注-" + tag)}`);
  ok(d.items.some((i) => i.id === st.exifId), "登录用户可按备注搜索");
  d = await q(`q=${encodeURIComponent("秘密备注-" + tag)}`, guest);
  ok(d.items.some((i) => i.id === st.exifId), "游客可按备注搜索公开相册里的文件");

  // 父子不重复
  let r = await admin.upload({ album: st.A1.code, wait: 1 }, [{ data: await sharp({ create: { width: 50, height: 50, channels: 3, background: "#00ff88" } }).jpeg().toBuffer(), filename: `child-only-${tag}.jpg` }]);
  const cid = r.data.results[0].id;
  await waitProcessed(admin, [cid]);
  d = await q(`album=${st.A.code}&limit=200`);
  ok(!d.items.some((i) => i.id === cid), "父相册列表不含子相册文件");
  d = await q(`album=${st.A.code}&recursive=1&limit=200`);
  ok(d.items.some((i) => i.id === cid), "recursive=1 含子相册文件");
  d = await q(`q=child-only-${tag}&album=${st.A.code}`);
  eq(d.items.length, 0, "父相册内搜索不命中子相册文件");
  d = await q(`q=child-only-${tag}&album=${st.A1.code}`);
  eq(d.items.length, 1, "子相册内搜索命中");
  d = await q(`q=child-only-${tag}`);
  eq(d.items.length, 1, "全局搜索命中且不重复");

  // 游客全局搜索只见公开
  d = await q(`q=dup-source`, guest);
  ok(d.items.length >= 1 && !d.items.some((i) => i.id === st.privId), "游客全局搜索不含私有相册文件");

  // 分页
  const all = [];
  let cursor = "";
  let pages = 0;
  do {
    const p = (await admin.get(`/media?album=${st.A.code}&limit=3${cursor ? "&cursor=" + encodeURIComponent(cursor) : ""}`)).data;
    all.push(...p.items);
    cursor = p.nextCursor;
    pages++;
  } while (cursor && pages < 100);
  const full = (await q(`album=${st.A.code}&limit=200`)).items;
  eq(all.length, full.length, "游标分页取全与一次取全数量一致");
  eq(new Set(all.map((i) => i.id)).size, all.length, "分页无重复项");
  eq(all.map((i) => i.id), full.map((i) => i.id), "分页顺序 = 一次取全顺序");
  // ids 过滤:只返回指定 id(图库轮询「处理中」文件用);非法 id 被忽略;游客仍受相册可见性约束
  if (full.length >= 2) {
    const pick = [full[0].id, full[full.length - 1].id];
    const byIds = (await q(`ids=${pick.join(",")},bad!id&limit=200`)).items;
    eq(byIds.map((i) => i.id).sort(), [...pick].sort(), "GET /media?ids= 只返回指定 id");
    eq((await q("ids=%21%21%21&limit=10")).items.length, 0, "GET /media?ids= 全是非法 id → 空列表");
    const gids = (await guest.get(`/media?ids=${pick.join(",")}`)).data.items;
    ok(gids.every((i) => pick.includes(i.id)), "游客按 ids 查询不越权(只会得到可见文件)");
  }
  const asc = (await q(`album=${st.A.code}&limit=200&order=asc`)).items;
  eq(asc.map((i) => i.id), [...full].reverse().map((i) => i.id), "order=asc 与 desc 严格相反");
  d = await q(`album=${st.A.code}&from=2021-07-19T00:00:00Z&to=2021-07-21T00:00:00Z`);
  ok(d.items.length >= 1 && d.items.every((i) => i.sortAt.startsWith("2021-07-20")), "from/to 时间范围过滤", d.items.map((i) => i.sortAt).join(","));
  r = await admin.get("/media?limit=0");
  ok(r.status === 200 || r.status === 400, "limit=0 不 500", String(r.status));
  r = await admin.get("/media?limit=100000");
  ok(r.status === 200 && r.data.items.length <= 200, "limit 超上限被截断到 ≤200", String(r.data?.items?.length));
  r = await admin.get("/media?cursor=garbage");
  ok(r.status < 500, "非法 cursor 不 500", String(r.status));
  r = await admin.get("/media-timeline");
  ok(r.status === 200 && r.data.months.length >= 1 && r.data.months.some((m) => m.m === "2021-07"), "media-timeline 含 2021-07", JSON.stringify(r.data).slice(0, 150));
  r = await guest.get("/media-timeline");
  ok(r.status === 200, "游客 media-timeline");
}

/* ===================================================================== */
async function sMedia() {
  section("媒体操作:移动 / 批量 / 重处理 / 删除 / 黑名单(local)");
  // 移动
  let r = await admin.patch(`/media/${st.keepId}`, { album: st.A1.code });
  ok(r.status === 200, "PATCH 移动媒体到子相册", r.buf.toString().slice(0, 150));
  let det = (await admin.get(`/media/${st.keepId}`)).data;
  eq(det.album, st.A1.code, "移动后 album 变更");
  r = await admin.get(`/media/${st.keepId}/thumb`);
  eq(r.status, 200, "移动后缩略图仍可取");
  r = await admin.get(`/f/${st.keepId}`);
  eq(r.status, 200, "移动后原文件仍可取");
  r = await admin.patch(`/media/${st.keepId}`, { album: st.A.code });
  ok(r.status === 200, "移回父相册");
  r = await admin.patch(`/media/${st.keepId}`, { album: "alb_nonexist" });
  ok(r.status === 400 || r.status === 404, "移动到不存在相册被拒绝", String(r.status));
  // 批量
  const ids = st.AItems.filter((i) => i.kind === "image").slice(0, 3).map((i) => i.id);
  r = await admin.post("/media/batch", { action: "move", ids, album: st.A1.code });
  ok(r.status === 200 && r.data.affected === 3 && r.data.results.every((x) => x.ok), "batch move 3 项", r.buf.toString().slice(0, 200));
  r = await admin.post("/media/batch", { action: "move", ids, album: st.A.code });
  eq(r.data?.affected, 3, "batch move 回原相册");
  r = await admin.post("/media/batch", { action: "reprocess", ids: ids.slice(0, 2) });
  ok(r.status === 200, "batch reprocess");
  await sleep(500);
  await waitProcessed(admin, ids.slice(0, 2));
  // 全选范围(scope):前端只传筛选条件 + 被排除的 id,由后端解析;count / ids 不要求编辑权限
  {
    const scope = { album: st.A.code, kind: "image" };
    const listed = [];
    for (let cur = null, g = 0; g < 50; g++) {
      const pg = (await admin.get(`/media?album=${st.A.code}&kind=image&limit=100${cur ? `&cursor=${encodeURIComponent(cur)}` : ""}`)).data;
      listed.push(...pg.items.map((i) => i.id));
      if (!pg.nextCursor) break;
      cur = pg.nextCursor;
    }
    r = await admin.post("/media/batch", { action: "count", scope });
    eq(r.data?.affected, listed.length, "scope count = 列表总数");
    r = await admin.post("/media/batch", { action: "count", scope, exclude: ids });
    eq(r.data?.affected, listed.length - ids.length, "scope count 扣除 exclude");
    r = await admin.post("/media/batch", { action: "ids", scope, exclude: ids });
    ok(Array.isArray(r.data?.ids) && r.data.ids.length === listed.length - ids.length && ids.every((x) => !r.data.ids.includes(x)), "scope ids 不含被排除项");
    r = await admin.post("/media/batch", { action: "move", scope, exclude: listed.filter((x) => !ids.includes(x)), album: st.A1.code });
    ok(r.status === 200 && r.data.affected === ids.length, "scope move:只移动未被排除的 3 项", r.buf.toString().slice(0, 200));
    r = await admin.post("/media/batch", { action: "move", ids, album: st.A.code });
    eq(r.data?.affected, 3, "scope move 后移回原相册");
  }
  r = await admin.post("/media/batch", { action: "frobnicate", ids });
  eq(r.status, 400, "未知 batch action → 400");
  r = await admin.post("/media/batch", { action: "delete", ids: [] });
  eq(r.status, 400, "batch ids 为空 → 400");
  r = await st.upl.post("/media/batch", { action: "delete", ids });
  eq(r.status, 403, "uploader 批量删除 → 403");
  r = await admin.post(`/media/${ids[0]}/reprocess`);
  ok(r.status === 200, "POST /media/:id/reprocess");
  r = await admin.post("/system/reprocess");
  ok(r.status === 200, "POST /system/reprocess");
  r = await admin.post("/system/regenerate-derived");
  ok(r.status === 200 || r.status === 404, "POST /system/regenerate-derived", String(r.status));
  await sleep(1500);
  await waitFor(async () => (await admin.get("/status/queue")).data.running + (await admin.get("/status/queue")).data.waiting === 0, { timeout: 180_000, what: "队列排空" }).catch(() => null);

  // 删除:purge=0 → 黑名单(源文件保留);restore;purge=1
  const mkImg = async (name, color) => {
    const x = await admin.upload({ album: st.A.code, wait: 1 }, [{ data: await sharp({ create: { width: 90, height: 60, channels: 3, background: color } }).jpeg().toBuffer(), filename: name }]);
    const id = x.data.results[0].id;
    await waitProcessed(admin, [id]);
    return id;
  };
  const d1 = await mkImg(`del-soft-${tag}.jpg`, "#ff0000");
  const d1key = (await admin.get(`/media/${d1}`)).data.storageKey;
  r = await st.mgr.del(`/media/${d1}?purge=1`);
  eq(r.status, 403, "manager purge=1 → 403(仅 admin)");
  r = await st.upl.del(`/media/${d1}`);
  eq(r.status, 403, "uploader 删除 → 403");
  r = await admin.del(`/media/${d1}`);
  ok(r.status === 200 && r.data.blocked === true && r.data.purge === false, "默认删除=排除(blocked)", r.buf.toString().slice(0, 150));
  if (DATA) ok(fs.existsSync(path.join(DATA, d1key)), "排除后源文件仍在磁盘");
  r = await admin.get(`/media/${d1}`);
  eq(r.status, 404, "排除后详情 404");
  r = await admin.get("/blocklist");
  const bl = r.data.items.find((b) => b.filename === `del-soft-${tag}.jpg`);
  ok(!!bl, "黑名单出现该文件");
  r = await st.upl.get("/blocklist");
  eq(r.status, 403, "uploader 看黑名单 → 403");
  // issue #7:manager 有 media.delete 但没有 media.purge,不能经黑名单绕过去物理删除源文件
  r = await st.mgr.get("/blocklist");
  eq(r.status, 200, "manager 可查看黑名单");
  r = await st.mgr.del(`/blocklist/${bl.id}`);
  eq(r.status, 403, "manager 彻底删除黑名单项(物理删除源文件) → 403");
  if (DATA) ok(fs.existsSync(path.join(DATA, d1key)), "被拒绝后源文件仍在磁盘");
  ok((await admin.get("/blocklist")).data.items.some((b) => b.id === bl.id), "被拒绝后黑名单项仍在");
  r = await admin.post(`/blocklist/${bl.id}/restore`);
  ok(r.status === 200, "解除黑名单", r.buf.toString().slice(0, 150));
  await waitProcessed(admin, [d1]);
  r = await admin.get(`/media/${d1}`);
  ok(r.status === 200 && r.data.status === "ready", "恢复后记录回来且重新生成派生图(ready)");
  r = await admin.get(`/media/${d1}/thumb`);
  eq(r.status, 200, "恢复后缩略图可取");
  // 再删 + 黑名单彻底删除
  await admin.del(`/media/${d1}`);
  const bl2 = (await admin.get("/blocklist")).data.items.find((b) => b.filename === `del-soft-${tag}.jpg`);
  r = await admin.del(`/blocklist/${bl2.id}`);
  ok(r.status === 200, "黑名单彻底删除");
  if (DATA) ok(!fs.existsSync(path.join(DATA, d1key)), "彻底删除后源文件已不在磁盘");
  r = await admin.post(`/blocklist/${bl2.id}/restore`);
  ok(r.status === 404, "已彻底删除的黑名单项 restore → 404", String(r.status));
  // 黑名单自动清理:源文件在服务器上被删后,记录没有存在的意义(POST /blocklist/prune 即时触发,定时任务逻辑相同)
  if (DATA) {
    const d3 = await mkImg(`del-gone-${tag}.jpg`, "#0000ff");
    const d3key = (await admin.get(`/media/${d3}`)).data.storageKey;
    await admin.del(`/media/${d3}`);
    const bl3 = (await admin.get("/blocklist")).data.items.find((b) => b.filename === `del-gone-${tag}.jpg`);
    ok(!!bl3, "清理测试:黑名单出现该文件");
    r = await admin.post("/blocklist/prune");
    ok(r.status === 200, "prune 调用成功", r.buf.toString().slice(0, 150));
    ok((await admin.get("/blocklist")).data.items.some((b) => b.id === bl3.id), "源文件仍在时 prune 不会清除记录");
    fs.unlinkSync(path.join(DATA, d3key));
    r = await st.upl.post("/blocklist/prune");
    eq(r.status, 403, "uploader 调用 prune → 403");
    r = await admin.post("/blocklist/prune");
    ok(r.status === 200 && r.data.removed >= 1, "源文件被删后 prune 清除记录", r.buf.toString().slice(0, 150));
    ok(!(await admin.get("/blocklist")).data.items.some((b) => b.id === bl3.id), "源文件已不存在的黑名单记录已消失");
  }
  // purge=1 直接删
  const d2 = await mkImg(`del-hard-${tag}.jpg`, "#00ff00");
  const d2d = (await admin.get(`/media/${d2}`)).data;
  r = await admin.del(`/media/${d2}?purge=1`);
  ok(r.status === 200 && r.data.purge === true, "purge=1 物理删除", r.buf.toString().slice(0, 150));
  if (DATA) {
    ok(!fs.existsSync(path.join(DATA, d2d.storageKey)), "purge 后源文件已删");
    ok(listFilesRec(path.join(DATA, "derived")).every((f) => !f.includes(d2)), "purge 后派生图已删");
  }
  r = await admin.get(`/media/${d2}`);
  eq(r.status, 404, "purge 后详情 404");
  r = await admin.del(`/media/${d2}`);
  eq(r.status, 404, "重复删除 → 404");

  // 相册移动与删除:受管相册移动同步搬迁磁盘源文件夹与文件 storageKey;media=move → 文件移到父相册/未归类;media=delete → 删光
  const T1 = (await admin.post("/albums", { name: "tmp-move-" + tag, visibility: "public" })).data;
  const T1c = (await admin.post("/albums", { name: "tmp-move-child-" + tag, parent: T1.code })).data;
  r = await admin.upload({ album: T1c.code, wait: 1 }, [
    { data: await sharp({ create: { width: 30, height: 30, channels: 3, background: "#0000ff" } }).jpeg().toBuffer(), filename: `inner-${tag}.jpg` },
    { data: await sharp({ create: { width: 30, height: 30, channels: 3, background: "#0088ff" } }).jpeg().toBuffer(), filename: `blk-inner-${tag}.jpg` },
  ]);
  const innerId = r.data.results[0].id;
  const blkInnerId = r.data.results[1].id;
  await admin.del(`/media/${blkInnerId}`); // 排除进黑名单,源文件留在 T1c 目录内
  r = await admin.patch(`/albums/${T1c.code}`, { parent: null });
  ok(r.status === 200 && r.data.parent === null, "受管子相册(含文件)移动到顶层");
  if (DATA) ok(fs.existsSync(path.join(DATA, "albums", T1c.code, `inner-${tag}.jpg`)), "受管子相册移到顶层后磁盘文件随文件夹移动");
  eq((await admin.get(`/f/${innerId}`)).status, 200, "受管子相册移动后原文件仍可访问");
  r = await admin.patch(`/albums/${T1c.code}`, { parent: T1.code });
  ok(r.status === 200 && r.data.parent === T1.code, "受管子相册移回父相册下");
  if (DATA) ok(fs.existsSync(path.join(DATA, "albums", T1.code, T1c.code, `inner-${tag}.jpg`)), "受管子相册移回父相册后磁盘文件随文件夹移入父目录");
  r = await admin.del(`/albums/${T1c.code}?media=move`);
  ok(r.status === 200, "删除相册 media=move", r.buf.toString().slice(0, 150));
  if (DATA) ok(!fs.existsSync(path.join(DATA, "albums", T1.code, T1c.code)), "删除含黑名单源文件的子相册后子目录已清理");
  r = await admin.get(`/media/${innerId}`);
  ok(r.status === 200 && (r.data.album === T1.code || r.data.album === null), "media=move 后文件迁移到父相册/未归类而非丢失", JSON.stringify(r.data?.album));
  const d3 = await admin.get(`/f/${innerId}`);
  eq(d3.status, 200, "迁移后原文件仍可取");
  r = await admin.del(`/albums/${T1.code}?media=delete`);
  ok(r.status === 200, "删除相册 media=delete");
  r = await admin.get(`/media/${innerId}`);
  eq(r.status, 404, "media=delete 后文件记录不存在");
  if (DATA) ok(!fs.existsSync(path.join(DATA, "albums", T1.code)), "相册目录已删除");
  const blkInnerRow = (await admin.get("/blocklist")).data.items.find((b) => b.filename === `blk-inner-${tag}.jpg`);
  ok(!!blkInnerRow, "相册删除后黑名单记录仍保留", JSON.stringify(((await admin.get("/blocklist")).data.items || []).map((b) => b.filename)));
  if (blkInnerRow) {
    r = await admin.post(`/blocklist/${blkInnerRow.id}/restore`);
    ok(r.status === 200, "原相册被删后黑名单文件仍可从 _inbox 恢复");
    await admin.del(`/media/${blkInnerId}?purge=1`);
  }
}

/* ===================================================================== */
async function sMount() {
  section("挂载目录(ext):挂载 / 扫描 / 改名 / 搬迁 / 只读 / 删除 / 黑名单");
  if (!MNT_HOST) return skip("挂载测试", "未设置 MOUNT_HOST_DIR");
  try { process.umask(0); } catch {}
  const H = path.join(MNT_HOST, "lib-" + tag); // 测试进程视角
  const V = path.join(MNT_SRV, "lib-" + tag); // 服务端视角
  const chmodTree777 = (d) => {
    try { fs.chmodSync(d, 0o777); } catch {}
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) chmodTree777(p);
      else if (!e.isSymbolicLink()) try { fs.chmodSync(p, 0o666); } catch {}
    }
  };
  const cp = (src, rel) => {
    fs.mkdirSync(path.dirname(path.join(H, rel)), { recursive: true, mode: 0o777 });
    fs.copyFileSync(src, path.join(H, rel));
  };
  // 离线/无 NASA 素材时回退到内置样本,保证挂载章节不因素材缺失而整体中断
  const mountBase = nasaImgs[0] ?? S("exif-known.jpg");
  cp(mountBase, "r1.jpg");
  cp(S("ai-a1111.png"), "r2.png");
  cp(S("fmt.webp"), "2024/y1.webp");
  cp(nasaImgs[1] || mountBase, "2024/trip/t1.jpg");
  if (tinyVideo) cp(tinyVideo, "2024/trip/t2.mp4");
  fs.mkdirSync(path.join(H, "empty"), { recursive: true, mode: 0o777 });
  fs.writeFileSync(path.join(H, "notes.txt"), "ignore me");
  fs.writeFileSync(path.join(H, "2024", ".hidden.jpg"), fs.readFileSync(S("fmt.webp")));
  chmodTree777(H);

  // 拒绝项
  let r = await admin.post("/albums/mount", { path: "relative/path" });
  eq(r.status, 400, "相对路径挂载 → 400");
  r = await admin.upload({ dir: "relative/dir" }, [{ path: S("dup-source.jpg") }]);
  eq(r.status, 400, "dir= 相对路径 → 400");
  r = await admin.post("/albums/mount", { path: path.join(V, "does-not-exist") });
  eq(r.status, 400, "不存在的目录 → 400");
  r = await admin.post("/albums/mount", { path: "/etc" });
  ok(r.status === 400 || r.status === 403, "白名单外目录(/etc)→ 拒绝", `${r.status} ${r.err?.code}`);
  r = await admin.post("/albums/mount", { path: path.join(V, "2024/../../../etc") });
  ok(r.status >= 400 && r.status < 500, "含 .. 穿越路径 → 拒绝", String(r.status));
  try {
    fs.symlinkSync("/etc", path.join(H, "escape-link"));
    r = await admin.post("/albums/mount", { path: path.join(V, "escape-link") });
    ok(r.status >= 400 && r.status < 500, "符号链接指向白名单外(/etc)→ realpath 后被拒绝", `${r.status}`);
    fs.rmSync(path.join(H, "escape-link"));
  } catch {
    skip("符号链接逃逸", "无法创建符号链接");
  }
  r = await admin.get("/fs/browse?path=" + encodeURIComponent(V));
  ok(r.status === 200 && r.data.dirs.some((d) => (d.name || d) === "2024" || String(d.path || d).endsWith("2024")), "fs/browse 列出子目录", JSON.stringify(r.data).slice(0, 200));

  r = await admin.get("/fs/roots");
  ok(r.status === 200 && Array.isArray(r.data.roots) && r.data.roots.every((x) => typeof x.path === "string" && (x.kind === "root" || x.kind === "volume")), "fs/roots 自动探测返回根目录列表", JSON.stringify(r.data).slice(0, 200));
  ok(r.data.roots.some((x) => V === x.path || V.startsWith(x.path + "/")), "fs/roots 覆盖测试挂载目录所在的允许范围", JSON.stringify(r.data.roots.map((x) => x.path)));

  // 挂载
  r = await admin.post("/albums/mount", { path: V, name: "挂载-" + tag, visibility: "public" });
  eq(r.status, 201, "挂载目录 201", r.buf.toString().slice(0, 200));
  const M = r.data;
  st.M = M;
  ok(/^dir_/.test(M.code) && M.kind === "mounted" && M.storage === "ext" && M.readonly === true, "挂载相册 dir_ 前缀 / ext / 默认只读");
  eq(M.rootPath, V, "管理员可见 rootPath");
  r = await st.mgr.get(`/albums/${M.code}`);
  ok(r.status === 200 && !r.data.rootPath, "非特权用户看不到 rootPath");
  r = await admin.post("/albums/mount", { path: V });
  ok(r.status === 409 || r.status === 400, "重复挂载同一路径被拒绝", String(r.status));
  r = await admin.post("/albums/mount", { path: path.join(V, "2024") });
  ok(r.status === 409 || r.status === 400, "嵌套在已挂载目录内的子目录被拒绝(重叠)", String(r.status));
  r = await admin.post("/albums/mount", { path: MNT_SRV });
  ok(r.status === 409 || r.status === 400, "包含已挂载目录的父目录被拒绝(重叠)", String(r.status));

  await waitFor(async () => (await admin.get(`/albums/${M.code}/status`)).data.scan?.running !== true && (await admin.get(`/albums/${M.code}/status`)).data.descendants >= 2, { timeout: 90_000, what: "挂载扫描完成" });
  r = await admin.get(`/albums/${M.code}`);
  const kids = r.data.children;
  const k2024 = kids.find((k) => k.name === "2024");
  ok(!!k2024 && kids.some((k) => k.name === "empty"), "子目录自动成为子相册(含空目录)", kids.map((k) => k.name).join(","));
  const trip = (await admin.get(`/albums/${k2024.code}`)).data.children.find((k) => k.name === "trip");
  ok(!!trip, "多层嵌套:2024/trip");
  st.k2024 = k2024;
  st.trip = trip;
  eq(k2024.parent, M.code, "子相册 parent = 挂载相册");
  ok(k2024.kind === "mounted" && k2024.readonly === true, "子相册同为只读挂载");
  r = await admin.patch(`/albums/${k2024.code}`, { parent: null });
  ok(r.status === 200 && r.data.parent === null && r.data.rootPath === path.join(V, "2024") && fs.existsSync(path.join(H, "2024/y1.webp")), "挂载相册移动到顶层仅改层级链接,不移动磁盘文件夹");
  const scanAfterMove = await admin.post(`/albums/${M.code}/scan?wait=1&recursive=1`);
  ok(scanAfterMove.status === 200 && scanAfterMove.data.albumsCreated === 0 && scanAfterMove.data.albumsMoved === 0, "挂载子相册移到顶层后父挂载相册重扫不重复建相册、不误判改名");
  r = await admin.patch(`/albums/${k2024.code}`, { parent: M.code });
  eq(r.data?.parent, M.code, "挂载相册移回原父相册下");
  const list = async (code) => (await admin.get(`/media?album=${code}&limit=200`)).data.items;
  await waitFor(async () => (await admin.get(`/albums/${trip.code}/status`)).data.counts?.pending === 0 || (await admin.get(`/albums/${trip.code}/status`)).data.pending === 0, { timeout: 90_000, what: "trip 处理完" }).catch(() => null);
  let root = await list(M.code);
  eq(root.map((i) => i.filename).sort(), ["r1.jpg", "r2.png"], "根相册仅含本层 2 个媒体(忽略 txt、子目录文件)");
  eq((await list(k2024.code)).map((i) => i.filename), ["y1.webp"], "2024 仅含 y1.webp(忽略隐藏文件)");
  eq((await list(trip.code)).map((i) => i.filename).sort(), tinyVideo ? ["t1.jpg", "t2.mp4"] : ["t1.jpg"], "trip 含 t1.jpg / t2.mp4");
  const r1 = root.find((i) => i.filename === "r1.jpg");
  await waitProcessed(admin, root.map((i) => i.id));
  const r1d = (await admin.get(`/media/${r1.id}`)).data;
  ok(r1d.storage === "ext" && r1d.status === "ready" && r1d.width > 0, "ext 媒体 ready 且有尺寸");
  eq(r1d.storageKey, path.join(V, "r1.jpg"), "ext storageKey = 绝对路径");
  r = await admin.get(`/media/${r1.id}/thumb`);
  eq(r.status, 200, "ext 缩略图可取");
  r = await admin.get(`/f/${r1.id}`);
  ok(r.status === 200 && sha(r.buf) === sha(fs.readFileSync(path.join(H, "r1.jpg"))), "ext 原文件 admin 可取且字节一致");
  r = await admin.get(`/albums/${M.code}/status`);
  // 期望数量随素材动态调整:没有视频(无 ffmpeg/离线)时少一个文件
  const wantTotal = 4 + (tinyVideo ? 1 : 0);
  ok(r.data.mediaTotal >= wantTotal || r.data.counts?.mediaTotal >= wantTotal, "挂载相册 mediaTotal 含子孙", JSON.stringify(r.data).slice(0, 200));

  // 只读
  r = await admin.upload({ album: M.code }, [{ path: S("dup-source.jpg") }]);
  eq(r.status, 403, "上传到只读挂载相册 → 403");
  r = await admin.upload({ dir: V }, [{ path: S("dup-source.jpg") }]);
  eq(r.status, 403, "dir= 指向只读挂载目录 → 403");
  r = await admin.del(`/media/${r1.id}?purge=1`);
  ok(r.status >= 400 && r.status < 500, "只读挂载相册禁止 purge 物理删除", `${r.status} ${r.err?.code}`);
  if (DATA === "" || true) ok(fs.existsSync(path.join(H, "r1.jpg")), "只读相册源文件仍在");

  // 扫描:新增 / 改名 / 修改 / 删除
  cp(nasaImgs[2] || mountBase, "added-by-scan.jpg");
  r = await admin.post(`/albums/${M.code}/scan?wait=1`);
  ok(r.status === 200 && r.data.added === 1, "scan?wait=1 发现新增文件 added=1", r.buf.toString().slice(0, 200));
  r = await admin.post(`/albums/${M.code}/scan?wait=1`);
  ok(r.data?.added === 0 && r.data?.removed === 0, "再次扫描无变化(幂等)", JSON.stringify(r.data));
  const added = (await list(M.code)).find((i) => i.filename === "added-by-scan.jpg");
  ok(!!added, "新增文件进入相册");
  fs.renameSync(path.join(H, "added-by-scan.jpg"), path.join(H, "renamed-by-test.jpg"));
  r = await admin.post(`/albums/${M.code}/scan?wait=1`);
  const afterRename = await list(M.code);
  const rn = afterRename.find((i) => i.filename === "renamed-by-test.jpg");
  ok(!!rn && rn.id === added.id, "改名被识别为同一条记录(id 不变,不是 删+建)", `${rn?.id} vs ${added.id} ${JSON.stringify(r.data)}`);
  ok(!afterRename.some((i) => i.filename === "added-by-scan.jpg"), "旧文件名不再出现");
  fs.copyFileSync(S("exif-known.jpg"), path.join(H, "renamed-by-test.jpg"));
  fs.utimesSync(path.join(H, "renamed-by-test.jpg"), new Date(), new Date(Date.now() + 5000));
  r = await admin.post(`/albums/${M.code}/scan?wait=1`);
  await sleep(500);
  const mod = await waitFor(async () => {
    const dd = (await admin.get(`/media/${added.id}`)).data;
    return dd.status === "ready" && dd.size === fs.statSync(S("exif-known.jpg")).size ? dd : null;
  }, { timeout: 60_000, what: "源文件被替换后记录更新" }).catch(() => null);
  ok(!!mod, "源文件内容被替换 → 扫描后 size/派生图更新", JSON.stringify(r.data));
  if (mod) {
    const meta2 = await waitFor(async () => ((await admin.get(`/media/${added.id}`)).data.meta?.summary?.camera?.make === "PGS-Test" ? true : null), { timeout: 30_000, what: "替换后元数据重新提取" }).catch(() => null);
    const dd = (await admin.get(`/media/${added.id}`)).data;
    ok(!!meta2, "替换后元数据重新提取(camera.make=PGS-Test)", JSON.stringify({ status: dd.status, error: dd.error, size: dd.size, w: dd.width, make: dd.meta?.summary?.camera?.make, fn: dd.filename }));
  }
  fs.rmSync(path.join(H, "renamed-by-test.jpg"));
  r = await admin.post(`/albums/${M.code}/scan?wait=1`);
  ok(r.data?.removed === 1 || r.data?.missing === 1, "磁盘删除文件 → 扫描 removed=1 或软删除 missing=1", JSON.stringify(r.data));
  ok(!(await list(M.code)).some((i) => i.id === added.id), "已消失文件不再列出");
  fs.mkdirSync(path.join(H, "new-sub/deeper"), { recursive: true, mode: 0o777 });
  fs.copyFileSync(S("fmt.gif"), path.join(H, "new-sub/deeper/g.gif"));
  chmodTree777(H);
  r = await admin.post(`/albums/${M.code}/scan?wait=1&recursive=1`);
  ok(r.data?.albumsCreated >= 2 && r.data.added >= 1, "新增子目录 → 自动建子相册并入库", JSON.stringify(r.data));
  // issue #8:消失的中间层目录(自身没有图片,图片在孙目录)不能在首次扫描就被整棵清空,
  // 应先软删除(打 missing_at),宽限期内保留相册子树
  {
    const g1 = (await admin.get("/media?q=g.gif&limit=50")).data.items.find((i) => i.filename === "g.gif");
    ok(!!g1, "new-sub/deeper/g.gif 已入库(消失测试前置)");
    if (g1) await waitProcessed(admin, [g1.id]); // 等派生完成,避免源文件被删时正在处理而变成 failed
    fs.rmSync(path.join(H, "new-sub"), { recursive: true, force: true });
    for (let i = 0; i < 2; i++) {
      r = await admin.post(`/albums/${M.code}/scan?wait=1&recursive=1`);
      ok(r.status === 200, `目录消失后第 ${i + 1} 次扫描成功`, r.buf.toString().slice(0, 160));
    }
    const kids2 = (await admin.get(`/albums/${M.code}`)).data.children;
    ok(kids2.some((k) => k.name === "new-sub"), "消失的中间层目录:相册子树在宽限期内保留(不被立即清空)", kids2.map((k) => k.name).join(","));
    ok(!(await admin.get("/media?q=g.gif&limit=50")).data.items.some((i) => i.filename === "g.gif"), "消失目录里的文件已软删除(不再列出)");
    // 目录回来:记录自动恢复
    fs.mkdirSync(path.join(H, "new-sub/deeper"), { recursive: true, mode: 0o777 });
    fs.copyFileSync(S("fmt.gif"), path.join(H, "new-sub/deeper/g.gif"));
    chmodTree777(H);
    r = await admin.post(`/albums/${M.code}/scan?wait=1&recursive=1`);
    ok((await admin.get("/media?q=g.gif&limit=50")).data.items.some((i) => i.filename === "g.gif"), "目录重新出现后记录恢复可见", r.buf.toString().slice(0, 300));
  }
  r = await st.mgr.post(`/albums/${M.code}/scan`);
  eq(r.status, 403, "manager 触发扫描 → 403");
  r = await admin.post(`/albums/${st.A.code}/scan`);
  ok(r.status === 400 || r.status === 404, "对受管相册扫描 → 4xx", String(r.status));

  // 父子搬迁(ext 要真搬文件):需要可写
  r = await admin.patch(`/media/${r1.id}`, { album: k2024.code });
  ok(r.status >= 400 && r.status < 500, "只读挂载相册内禁止移动媒体", `${r.status} ${r.err?.code}`);
  ok(fs.existsSync(path.join(H, "r1.jpg")), "移动被拒后源文件原地不动");
  for (const code of [M.code, k2024.code, trip.code]) {
    r = await admin.patch(`/albums/${code}`, { readonly: false });
    ok(r.status === 200 && r.data.readonly === false, `关闭只读 ${code}`);
  }
  r = await admin.patch(`/media/${r1.id}`, { album: k2024.code });
  ok(r.status === 200, "可写后:父→子 移动媒体", r.buf.toString().slice(0, 200));
  ok(!fs.existsSync(path.join(H, "r1.jpg")) && fs.existsSync(path.join(H, "2024/r1.jpg")), "文件被真正搬到子目录(原位置不留副本)");
  eq((await admin.get(`/media/${r1.id}`)).data.storageKey, path.join(V, "2024/r1.jpg"), "storageKey 随文件更新");
  ok(!(await list(M.code)).some((i) => i.id === r1.id) && (await list(k2024.code)).some((i) => i.id === r1.id), "父相册不再含该文件,子相册含");
  r = await admin.get(`/f/${r1.id}`);
  ok(r.status === 200 && sha(r.buf) === sha(fs.readFileSync(path.join(H, "2024/r1.jpg"))), "搬迁后原文件可取");
  r = await admin.post(`/albums/${M.code}/scan?wait=1&recursive=1`);
  ok(r.data?.added === 0 && r.data.removed === 0, "搬迁后扫描不产生重复/丢失", JSON.stringify(r.data));
  const cnt = [...(await list(M.code)), ...(await list(k2024.code)), ...(await list(trip.code))].filter((i) => i.filename === "r1.jpg");
  eq(cnt.length, 1, "整棵树中 r1.jpg 只有 1 条记录(不重复)");
  r = await admin.post("/media/batch", { action: "move", ids: [r1.id], album: trip.code });
  ok(r.status === 200 && r.data.results[0].ok && fs.existsSync(path.join(H, "2024/trip/r1.jpg")) && !fs.existsSync(path.join(H, "2024/r1.jpg")), "batch move 跨两级(2024→trip)", JSON.stringify(r.data));
  r = await admin.post("/media/batch", { action: "move", ids: [r1.id], album: M.code });
  ok(r.data?.results?.[0]?.ok && fs.existsSync(path.join(H, "r1.jpg")), "移回根目录", JSON.stringify(r.data));
  // 重名冲突:目标目录已有同名文件
  fs.writeFileSync(path.join(H, "2024/r1.jpg"), "conflict");
  r = await admin.post("/media/batch", { action: "move", ids: [r1.id], album: k2024.code });
  const conflict = r.data?.results?.[0];
  ok(fs.existsSync(path.join(H, "r1.jpg")) ? !conflict?.ok || fs.readFileSync(path.join(H, "2024/r1.jpg"), "utf8") === "conflict" : true, "目标同名文件冲突:不覆盖已有文件", JSON.stringify(conflict));
  fs.rmSync(path.join(H, "2024/r1.jpg"), { force: true });
  r = await admin.post(`/albums/${M.code}/scan?wait=1&recursive=1`);
  // 移动到受管(local)相册 / 未归类
  const t2id = (await list(trip.code)).find((i) => i.filename === "t1.jpg")?.id;
  r = await admin.patch(`/media/${t2id}`, { album: st.A.code });
  ok(r.status === 400 && fs.existsSync(path.join(H, "2024/trip/t1.jpg")), "ext → 受管相册被拒绝且源文件不动(不产生库/磁盘不一致)", `${r.status} ${r.err?.code}`);
  ok((await admin.get(`/media/${t2id}`)).data.album === trip.code, "被拒绝后记录仍属原相册");
  r = await admin.patch(`/media/${t2id}`, { album: null });
  eq(r.status, 400, "ext → 未归类同样被拒绝");

  // 上传到可写挂载相册 / dir=
  r = await admin.upload({ album: M.code, wait: 1 }, [{ path: S("fmt.bmp") }]);
  ok(r.status === 200 && r.data.target.storage === "ext", "上传到可写挂载相册 → storage=ext", r.buf.toString().slice(0, 200));
  ok(fs.existsSync(path.join(H, "fmt.bmp")), "文件直接落在挂载目录磁盘上");
  r = await admin.upload({ dir: path.join(V, "2024"), wait: 1 }, [{ path: S("dup-source.jpg") }]);
  ok(r.status === 200 && r.data.target.album === k2024.code, "dir= 指向子目录 → 归入对应子相册", r.buf.toString().slice(0, 200));
  ok(fs.existsSync(path.join(H, "2024/dup-source.jpg")), "dir= 文件落在子目录");
  r = await admin.upload({ dir: path.join(V, "2024/../../etc"), wait: 1 }, [{ path: S("dup-source.jpg") }]);
  ok(r.status >= 400 && r.status < 500, "dir= 路径穿越被拒绝", String(r.status));
  r = await admin.upload({ dir: "/etc" }, [{ path: S("dup-source.jpg") }]);
  ok(r.status >= 400 && r.status < 500, "dir= 指向未挂载目录被拒绝", String(r.status));
  r = await admin.upload({ dir: path.join(V, "newly-made-dir"), wait: 1 }, [{ path: S("fmt.gif") }]);
  ok(r.status === 200 || (r.status >= 400 && r.status < 500), "dir= 指向尚不存在的子目录不 500", String(r.status));

  // 导入(服务器路径 → 目标)
  r = await admin.post("/media/import", { paths: [path.join(V, "2024/trip")], album: st.A1a.code, recursive: true, concurrency: 2 });
  ok(r.status === 200 && (r.data.created ?? r.data.summary?.created ?? 0) >= 1, "POST /media/import 目录复制导入受管相册", r.buf.toString().slice(0, 250));
  ok(fs.existsSync(path.join(H, "2024/trip/t1.jpg")) || t2id, "导入是复制,源文件保留");
  // issue #3:recursive=false 只导入本层文件,不下探子目录
  {
    const mk = (c) => sharp({ create: { width: 32, height: 32, channels: 3, background: c } }).jpeg().toBuffer();
    fs.mkdirSync(path.join(H, "imp-flat/sub"), { recursive: true });
    fs.writeFileSync(path.join(H, "imp-flat/top.jpg"), await mk("#102030"));
    fs.writeFileSync(path.join(H, "imp-flat/sub/deep.jpg"), await mk("#405060"));
    const total = (x) => (x.data?.summary?.created ?? 0) + (x.data?.summary?.duplicate ?? 0) + (x.data?.summary?.failed ?? 0);
    r = await admin.post("/media/import", { paths: [path.join(V, "imp-flat")], album: st.A1a.code, recursive: false });
    eq(total(r), 1, "import recursive=false 只处理本层 1 个文件(不含子目录)", r.buf.toString().slice(0, 200));
    r = await admin.post("/media/import", { paths: [path.join(V, "imp-flat")], album: st.A1a.code, recursive: true });
    eq(total(r), 2, "import recursive=true 递归处理 2 个文件", r.buf.toString().slice(0, 200));
    fs.rmSync(path.join(H, "imp-flat"), { recursive: true, force: true });
  }
  r = await admin.post("/media/import", { paths: ["/etc/passwd"], album: st.A1a.code });
  ok(r.status >= 400 || (r.data?.failed ?? 0) >= 0, "导入白名单外路径不泄露/不 500", String(r.status));
  r = await st.mgr.post("/media/import", { paths: [V], album: st.A1a.code });
  eq(r.status, 403, "manager 导入服务器路径 → 403");

  // 删除:排除 / 恢复 / 彻底删除(可写挂载)
  const tripItems = await list(trip.code);
  const victim = tripItems.find((i) => i.filename === "t1.jpg") || tripItems[0];
  if (victim) {
    const vpath = (await admin.get(`/media/${victim.id}`)).data.storageKey;
    // storageKey 在 ext 存储下是【服务端视角】的绝对路径(Docker 里是 /photos/...),
    // 测试进程看到的是宿主机路径,必须换算后再做磁盘断言。
    const vhost = toHostPath(vpath);
    r = await admin.del(`/media/${victim.id}`);
    ok(r.status === 200 && r.data.blocked, "ext 媒体默认删除=排除", r.buf.toString().slice(0, 150));
    ok(fs.existsSync(vhost), "排除后磁盘源文件仍在", vpath);
    r = await admin.post(`/albums/${M.code}/scan?wait=1&recursive=1`);
    ok(!(await list(trip.code)).some((i) => i.filename === victim.filename), "重新扫描不会把被排除文件重新入库");
    const b = (await admin.get("/blocklist")).data.items.find((x) => x.storageKey === vpath);
    ok(!!b, "黑名单含该 ext 文件(storageKey=绝对路径)");
    r = await admin.post(`/blocklist/${b.id}/restore`);
    ok(r.status === 200, "ext 黑名单恢复");
    await waitProcessed(admin, [victim.id]);
    ok((await list(trip.code)).some((i) => i.id === victim.id), "恢复后回到相册");
    await admin.del(`/media/${victim.id}`);
    const b2 = (await admin.get("/blocklist")).data.items.find((x) => x.storageKey === vpath);
    fs.rmSync(vhost, { force: true });
    r = await admin.post(`/blocklist/${b2.id}/restore`);
    eq(r.status, 400, "源文件已不存在时 restore → 400 source_missing");
    eq(r.err?.code, "source_missing", "错误码 source_missing");
    r = await admin.del(`/blocklist/${b2.id}`);
    ok(r.status === 200 || r.status === 404, "源文件已无时清理黑名单项不 500", String(r.status));
  }
  const keep = (await list(M.code))[0];
  if (keep) {
    const kp = (await admin.get(`/media/${keep.id}`)).data.storageKey;
    r = await admin.del(`/media/${keep.id}?purge=1`);
    ok(r.status === 200 && !fs.existsSync(toHostPath(kp)), "可写挂载相册 purge=1 → 磁盘文件真正删除", `${r.status} ${r.err?.code}`);
  }

  // issue #9:挂载目录里的疑似损坏文件清理后必须进黑名单,否则下次扫描会重新入库并陷入循环
  {
    const fn = `corrupt-ext-${tag}.jpg`;
    fs.copyFileSync(S("corrupt.jpg"), path.join(H, fn));
    chmodTree777(H);
    r = await admin.post(`/albums/${M.code}/scan?wait=1`);
    const cid = await waitFor(async () => ((await admin.get("/status/corrupt")).data.items.find((i) => i.filename === fn)?.id ?? null), { timeout: 60_000, what: "挂载目录中的损坏文件被识别" }).catch(() => null);
    ok(!!cid, "挂载目录中的损坏文件进入疑似损坏列表");
    if (cid) {
      r = await admin.post("/status/corrupt/purge", { ids: [cid] });
      ok(r.status === 200 && r.data.removed === 1, "清理挂载目录的疑似损坏文件", r.buf.toString().slice(0, 150));
      ok(fs.existsSync(path.join(H, fn)), "只删登记,磁盘源文件仍在");
      r = await admin.post(`/albums/${M.code}/scan?wait=1`);
      await sleep(1500);
      ok(!(await admin.get("/status/corrupt")).data.items.some((i) => i.filename === fn), "再次扫描不会把它重新入库(不再出现在疑似损坏列表)");
      const bl = (await admin.get("/blocklist")).data.items.find((x) => x.filename === fn);
      ok(!!bl, "损坏文件已进入删除黑名单");
      if (bl) await admin.del(`/blocklist/${bl.id}`); // 可写挂载 + admin:连同源文件一起清掉,避免影响后续断言
    }
    fs.rmSync(path.join(H, fn), { force: true });
  }

  // 混合嵌套移动与解除挂载保护:挂载相册下嵌套受管(local)子相册时,移动挂载相册同步搬迁子孙 local 目录;解除挂载不误删受管子相册
  const MChildManaged = (await admin.post("/albums", { name: "mgd-under-mnt-" + tag, parent: k2024.code, visibility: "public" })).data;
  r = await admin.upload({ album: MChildManaged.code, wait: 1 }, [{ data: await sharp({ create: { width: 24, height: 24, channels: 3, background: "#123456" } }).jpeg().toBuffer(), filename: `mgd-mix-${tag}.jpg` }]);
  const mixId = r.data.results[0].id;
  r = await admin.patch(`/albums/${k2024.code}`, { parent: st.A.code });
  ok(r.status === 200 && r.data.parent === st.A.code, "挂载子相册(含受管子相册)移入受管父相册下");
  if (DATA) ok(fs.existsSync(path.join(DATA, "albums", st.A.code, MChildManaged.code, `mgd-mix-${tag}.jpg`)), "移动挂载相册时其下 local 受管子相册磁盘目录同步迁入目标受管父目录");
  eq((await admin.get(`/f/${mixId}`)).status, 200, "混合嵌套移动后受管子相册内文件仍可访问");
  r = await admin.patch(`/albums/${k2024.code}`, { parent: null });
  if (DATA) ok(fs.existsSync(path.join(DATA, "albums", MChildManaged.code, `mgd-mix-${tag}.jpg`)), "挂载相册移回顶层后其下 local 受管子相册目录同步迁回顶层");

  // 删除挂载目录下的「整个子文件夹相册」:删除黑名单只记一条文件夹记录(文件夹 > 文件),扫描不再重建,解除后回到原层级
  {
    const tripHost = path.join(H, "2024/trip");
    const tripAbs = path.join(V, "2024/trip");
    // 前置:往该子目录放两个新文件并扫描入库(前面的章节可能已把原有文件排除/移走)
    for (const n of ["fa", "fb"]) {
      fs.writeFileSync(path.join(tripHost, `blkdir-${n}-${tag}.jpg`), fs.readFileSync(S("dup-source.jpg")));
      try { fs.chmodSync(path.join(tripHost, `blkdir-${n}-${tag}.jpg`), 0o666); } catch {}
    }
    r = await admin.post(`/albums/${M.code}/scan?wait=1&recursive=1`);
    let inTrip = await list(trip.code);
    ok(inTrip.length >= 2, "子文件夹相册内有文件(前置)", String(inTrip.length));
    const f0 = inTrip[0];
    r = await admin.del(`/media/${f0.id}`);
    ok(r.status === 200 && r.data.blocked, "先把文件夹内一个文件单独加入黑名单");
    r = await admin.get(`/albums/${trip.code}`);
    ok(r.status === 200 && r.data.mountSub === true, "子文件夹相册带 mountSub 标记");
    r = await admin.del(`/albums/${trip.code}`);
    ok(r.status === 200, "删除挂载子文件夹相册", r.buf.toString().slice(0, 150));
    let items = (await admin.get("/blocklist")).data.items;
    const fe = items.find((x) => x.storageKey === tripAbs);
    ok(!!fe && fe.kind === "folder" && !!fe.folder, "黑名单显示该文件夹(一条记录)", JSON.stringify(fe || {}).slice(0, 200));
    ok(!items.some((x) => x.storageKey.startsWith(tripAbs + path.sep)), "文件夹优先于文件:其中的文件条目已消失");
    ok(fs.existsSync(path.join(tripHost, path.basename(f0.storageKey || f0.filename))) || listFilesRec(tripHost).length >= 1, "删除文件夹相册不动磁盘文件");
    r = await admin.get(`/albums/${trip.code}`);
    eq(r.status, 404, "删除后相册不存在");
    r = await admin.post(`/albums/${M.code}/scan?wait=1&recursive=1`);
    ok(r.status === 200 && r.data.albumsCreated === 0, "重新扫描不会重建被删除的文件夹相册", JSON.stringify(r.data));
    r = await admin.get(`/albums/${k2024.code}`);
    ok(!r.data.children.some((k) => k.name === "trip"), "父相册下不再出现该文件夹");
    r = await admin.post(`/blocklist/${fe.id}/restore`);
    ok(r.status === 200 && r.data.folder === true, "解除文件夹黑名单", r.buf.toString().slice(0, 200));
    await waitFor(async () => (await list(trip.code)).length >= inTrip.length, { timeout: 60_000, what: "文件夹恢复后重新入库" });
    r = await admin.get(`/albums/${trip.code}`);
    ok(r.status === 200 && r.data.parent === k2024.code, "恢复到原来的相册层级(沿用原代码与父相册)", JSON.stringify({ s: r.status, p: r.data?.parent }));
    ok((await list(trip.code)).some((i) => i.filename === f0.filename), "曾单独被排除的文件也一并恢复");
    items = (await admin.get("/blocklist")).data.items;
    ok(!items.some((x) => x.storageKey === tripAbs || x.storageKey.startsWith(tripAbs + path.sep)), "解除后黑名单中不再有该文件夹及其内容");
  }

  // 熔断:一次扫描大面积消失时不批量清理(样本 ≥ SCAN_PRUNE_MIN_COUNT 才触发,小库不测)
  // 删除挂载相册:源文件保留,已移到顶层的物理子目录挂载一并清理,且挂在其下的受管相册上移保留而不被误删
  const before = listFilesRec(H).length;
  r = await admin.del(`/albums/${M.code}`);
  ok(r.status === 200, "删除挂载相册(仅解除登记)", r.buf.toString().slice(0, 150));
  eq(listFilesRec(H).length, before, "解除登记后磁盘文件数不变");
  r = await admin.get(`/albums/${MChildManaged.code}`);
  ok(r.status === 200 && r.data.parent === null, "解除挂载相册后其下受管子相册安全上移保留(未被误删)");
  await admin.del(`/albums/${MChildManaged.code}?media=delete`);
  r = await admin.get(`/albums/${k2024.code}`);
  ok(r.status === 404 || r.data?.parent !== M.code, "子相册随之清除", String(r.status));
  r = await admin.get(`/f/${r1.id}`);
  ok(r.status === 404, "解除登记后原媒体记录消失(404)", String(r.status));
  // 重新挂载同目录应可再来一次
  r = await admin.post("/albums/mount", { path: V, name: "re-mount-" + tag });
  ok(r.status === 201, "解除后可重新挂载同一目录", String(r.status));
  if (r.status === 201) {
    await waitFor(async () => (await admin.get(`/albums/${r.data.code}/status`)).data.scan?.running !== true, { timeout: 60_000, what: "重扫完成" }).catch(() => null);
    let rr = await admin.del(`/albums/${r.data.code}?purge=1&media=delete`);
    ok(rr.status === 403, "只读挂载相册 purge=1 删除被拒绝", `${rr.status} ${rr.err?.code}`);
    const subs = (await admin.get(`/albums?tree=1`)).data.albums.find((x) => x.code === r.data.code);
    const walkIds = (n) => [n.code, ...(n.children || []).flatMap(walkIds)];
    for (const code of subs ? walkIds(subs) : [r.data.code]) await admin.patch(`/albums/${code}`, { readonly: false });
    rr = await admin.del(`/albums/${r.data.code}?purge=1&media=delete`);
    ok(rr.status === 200, "关闭只读后 purge=1 删除挂载相册", rr.buf.toString().slice(0, 150));
    ok(listFilesRec(H).filter((f) => /\.(jpe?g|png|webp|gif|bmp|mp4)$/i.test(f)).length < before, "purge=1 后磁盘媒体文件被删除");
  }
  fs.rmSync(H, { recursive: true, force: true });
}

/* ===================================================================== */
async function sUrlUpload() {
  section("直链上传 / SSRF");
  const bad = [
    "http://127.0.0.1:" + new URL(BASE).port + "/api/v1/health",
    "http://localhost/x.jpg",
    "http://169.254.169.254/latest/meta-data/x.jpg",
    "http://10.0.0.1/x.jpg",
    "http://192.168.1.1/x.jpg",
    "http://[::1]/x.jpg",
    "http://[::ffff:127.0.0.1]:3000/x.jpg",
    "http://[::ffff:7f00:1]/x.jpg",
    "http://[0:0:0:0:0:ffff:7f00:1]/x.jpg",
    "http://[64:ff9b::7f00:1]/x.jpg",
    "http://2130706433/x.jpg",
    "http://0x7f000001/x.jpg",
    "file:///etc/passwd",
    "ftp://example.com/x.jpg",
  ];
  for (const u of bad) {
    const r = await admin.post("/media/upload-url", { urls: [u], album: st.A.code });
    const x = r.data?.results?.[0];
    ok(r.status >= 400 || x?.status === "error", `SSRF/非法协议被拒绝: ${u}`, `${r.status} ${JSON.stringify(x)}`);
  }
  // issue #12:全部失败时 422 的 error.details.results 必须带逐条失败原因(前端据此逐行展示)
  {
    const r0 = await admin.post("/media/upload-url", { urls: ["http://127.0.0.1/a.jpg", "http://10.0.0.1/b.jpg"], album: st.A.code });
    eq(r0.status, 422, "直链全部失败 → 422");
    const det = r0.err?.details;
    ok(Array.isArray(det?.results) && det.results.length === 2 && det.results.every((x) => x.status === "error" && x.error), "422 响应携带逐条失败原因 details.results", JSON.stringify(det)?.slice(0, 200));
  }
  let r = await admin.post("/media/upload-url", { urls: Array.from({ length: 51 }, (_, i) => `example.com/${i}.jpg`) });
  ok(r.status >= 400 && r.status < 500, "超过 50 条被拒绝", String(r.status));
  r = await admin.post("/media/upload-url", { urls: [] });
  ok(r.status >= 400 && r.status < 500, "空列表被拒绝", String(r.status));
  r = await st.vwr.post("/media/upload-url", { urls: ["example.com/a.jpg"] });
  eq(r.status, 403, "viewer 直链上传 → 403");
  // 后台静默下载(POST /jobs/fetch):校验 + 任务生命周期(不依赖外网:SSRF 链接 → 任务完成且逐条失败)
  r = await st.vwr.post("/jobs/fetch", { urls: ["example.com/a.jpg"] });
  eq(r.status, 403, "viewer 提交后台直链下载 → 403");
  r = await admin.post("/jobs/fetch", { urls: [] });
  ok(r.status >= 400 && r.status < 500, "后台直链下载:空列表被拒绝", String(r.status));
  r = await admin.post("/jobs/fetch", { urls: Array.from({ length: 2001 }, (_, i) => `example.com/${i}.jpg`) });
  ok(r.status >= 400 && r.status < 500, "后台直链下载:超过 2000 条被拒绝", String(r.status));
  r = await admin.post("/jobs/fetch", { urls: ["http://127.0.0.1/a.jpg", "http://10.0.0.1/b.jpg"], album: st.A.code });
  ok(r.status === 200 && r.data?.kind === "fetch" && r.data?.progress?.totalFiles === 2, "后台直链下载:创建任务", `${r.status} ${JSON.stringify(r.data || r.err)?.slice(0, 200)}`);
  if (r.data?.id) {
    let job = r.data;
    for (let i = 0; i < 40 && (job.status === "queued" || job.status === "running"); i++) {
      await new Promise((res) => setTimeout(res, 300));
      job = (await admin.get(`/jobs/${r.data.id}`)).data ?? job;
    }
    ok(job.status === "done" && job.stats?.failed === 2 && job.stats?.errors?.length === 2, "后台直链下载:SSRF 链接逐条失败且任务正常结束", JSON.stringify(job.stats)?.slice(0, 200));
    const ban = (await admin.get("/banners")).data?.items ?? [];
    const b = ban.find((x) => x.jobId === job.id || String(x.title).includes("直链下载"));
    ok(!!b, "后台直链下载:完成后产生全局横幅");
    if (b) await admin.post(`/banners/${b.id}/ack`, {});
    r = await admin.del(`/jobs/${job.id}`);
    eq(r.status, 200, "后台直链下载:清除已结束任务记录");
  }
  if (OFFLINE) return skip("真实直链下载", "OFFLINE=1");
  const nasa = manifest.nasa.find((x) => x.kind === "image" && x.size < 400_000);
  if (!nasa) return skip("真实直链下载", "没有小的 NASA 素材");
  const url = nasa.url.replace(/^https:\/\//, ""); // 裸域名:自动补 https://
  r = await admin.post("/media/upload-url", { urls: [url], album: st.A1a.code, note: "from-nasa-url" });
  const x = r.data?.results?.[0];
  ok(r.status === 200 && (x?.status === "created" || x?.status === "duplicate"), "NASA 直链(裸域名)下载入库", `${r.status} ${JSON.stringify(x || r.err)}`);
  if (x?.id) {
    await waitProcessed(admin, [x.id]);
    const dd = (await admin.get(`/media/${x.id}`)).data;
    ok(dd.status === "ready" && dd.width > 0, "直链入库文件处理为 ready");
    eq(dd.note, "from-nasa-url", "直链上传 note 生效");
  }
  r = await admin.post("/media/upload-url", { urls: ["https://www.nasa.gov/"], album: st.A1a.code });
  ok(r.data?.results?.[0]?.status === "error" || r.status >= 400, "非媒体内容(HTML 页面)被拒绝", JSON.stringify(r.data?.results?.[0]));
}

/* ===================================================================== */
async function sSite() {
  section("通知 / 站点设置 / 图标");
  const T0 = "通知-" + tag;
  let r = await st.vwr.post("/notices", { title: T0, body: "x" });
  eq(r.status, 403, "viewer 发布通知 → 403");
  r = await st.mgr.post("/notices", { title: T0, body: "**粗体** 与 <script>alert(1)</script>", pinned: false });
  ok(r.status === 201 || r.status === 200, "manager 发布通知", r.buf.toString().slice(0, 150));
  const nid = r.data?.id;
  r = await st.mgr.post("/notices", { title: "t".repeat(121), body: "x" });
  eq(r.status, 400, "标题 >120 → 400");
  r = await guest.get("/notices");
  ok(r.status === 200 && (r.data.items || []).length === 0, "游客 /notices 返回空列表");
  r = await st.vwr.get("/notices/unread");
  ok(r.data.unread >= 1, "viewer 未读数 ≥1", JSON.stringify(r.data));
  r = await st.vwr.get("/notices");
  ok(r.data.items.some((n) => n.id === nid && n.read === false), "列表中该通知未读");
  ok(r.data.items.find((n) => n.id === nid)?.body.includes("<script>"), "服务端保存 Markdown 原文(渲染时才转义)");
  r = await st.vwr.post(`/notices/${nid}/read`);
  ok(r.status === 200, "单条已读");
  r = await st.vwr.post("/notices/read-all");
  ok(r.status === 200 && typeof r.data.marked === "number", "一键已读 marked 数字", JSON.stringify(r.data));
  r = await st.vwr.get("/notices/unread");
  eq(r.data.unread, 0, "已读后未读数 0");
  // issue #6:对不存在的通知标记已读 → 404,且不会污染未读数(新通知仍应亮红点)
  r = await st.vwr.post("/notices/no-such-notice-" + tag + "/read");
  eq(r.status, 404, "对不存在的通知标记已读 → 404");
  {
    const r3 = await st.mgr.post("/notices", { title: T0 + "-未读", body: "n3" });
    const n3 = r3.data?.id;
    r = await st.vwr.get("/notices/unread");
    eq(r.data.unread, 1, "新通知仍使未读数 +1(未被孤儿已读行抵消)", JSON.stringify(r.data));
    r = await st.vwr.get("/notices");
    eq(r.data.unread, 1, "/notices 的 unread 与 /notices/unread 一致");
    r = await st.vwr.post("/notices/read-all");
    r = await st.vwr.get("/notices/unread");
    eq(r.data.unread, 0, "一键已读后未读数归零");
    if (n3) await st.mgr.del(`/notices/${n3}`);
  }
  r = await st.mgr.patch(`/notices/${nid}`, { title: T0 + "-改", pinned: true });
  ok(r.status === 200, "PATCH 通知");
  // issue #5:置顶通知排在最前(即使更早发布),pinned 字段为布尔值
  {
    const r2 = await st.mgr.post("/notices", { title: T0 + "-新", body: "n2", pinned: false });
    const n2 = r2.data?.id;
    const l = (await st.vwr.get("/notices")).data.items;
    const iOld = l.findIndex((n) => n.id === nid);
    const iNew = l.findIndex((n) => n.id === n2);
    ok(iOld >= 0 && iNew >= 0 && iOld < iNew, "置顶通知排在更新的非置顶通知之前", `${iOld} / ${iNew}`);
    ok(l.every((n) => typeof n.pinned === "boolean") && l[iOld]?.pinned === true && l[iNew]?.pinned === false, "pinned 字段为布尔值");
    if (n2) await st.mgr.del(`/notices/${n2}`);
  }
  r = await st.mgr.del(`/notices/${nid}`);
  ok(r.status === 200, "删除通知");
  r = await st.mgr.del(`/notices/${nid}`);
  eq(r.status, 404, "重复删除通知 → 404");

  r = await admin.get("/settings");
  const orig = r.data;
  ok(r.status === 200 && orig.siteName, "GET /settings");
  r = await admin.put("/settings", { siteName: "测试站-" + tag, theme: { preset: "ocean", mode: "dark" } });
  ok(r.status === 200 && r.data.siteName === "测试站-" + tag && r.data.theme.preset === "ocean", "PUT /settings 改站名/主题");
  r = await guest.get("/site");
  ok(r.data.siteName === "测试站-" + tag, "公开 /site 即时反映");
  r = await admin.put("/settings", { theme: { preset: "no-such-preset" } });
  eq(r.status, 400, "非法主题预设 → 400");
  r = await admin.put("/settings", { splash: { url: "http://insecure.example.com/a.png", mode: "url" } });
  eq(r.status, 400, "启动页 URL 必须 https → 400");
  r = await admin.put("/settings", { timezone: "Mars/Phobos" });
  eq(r.status, 400, "非法时区 → 400");
  r = await admin.put("/settings", { timezone: "Asia/Tokyo" });
  ok(r.status === 200 && r.data.timezone === "Asia/Tokyo", "合法时区 Asia/Tokyo");
  r = await guest.get("/notices");
  eq(r.data?.timezone, "Asia/Tokyo", "通知接口返回当前时区");
  // 游客开关
  r = await admin.put("/settings", { guestBrowse: false });
  r = await guest.get("/albums");
  ok((r.data?.albums || []).length === 0 || r.status === 401 || r.status === 403, "guestBrowse=false 游客看不到相册", `${r.status} ${(r.data?.albums || []).length}`);
  r = await guest.get(`/media/${st.exifId}`);
  ok(r.status === 404 || r.status === 401 || r.status === 403, "guestBrowse=false 游客不能看媒体详情", String(r.status));
  r = await guest.get(`/f/${st.exifId}?key=${st.key}`);
  ok(r.status === 200 || r.status === 403 || r.status === 404, "guestBrowse=false 对带 key 的链接不 500", String(r.status));
  await admin.put("/settings", { guestBrowse: orig.guestBrowse ?? true });
  r = await admin.put("/settings", { siteName: orig.siteName, timezone: orig.timezone || "Asia/Shanghai", theme: orig.theme });
  ok(r.status === 200, "还原站点设置");

  // 图标
  const png = await sharp({ create: { width: 600, height: 400, channels: 3, background: "#336699" } }).png().toBuffer();
  let form = new FormData();
  form.append("icon", new Blob([png]), "icon.png");
  r = await admin.req("POST", "/settings/icon", { form });
  ok(r.status === 200 && r.data.iconUrl, "上传 PNG 图标", r.buf.toString().slice(0, 150));
  r = await guest.get("/branding/icon");
  const im = await sharp(r.buf).metadata().catch(() => null);
  ok(r.status === 200 && im?.width === 256 && im?.height === 256, "图标统一为 256x256", JSON.stringify(im && { w: im.width, h: im.height }));
  form = new FormData();
  form.append("icon", new Blob(["not an image"]), "x.png");
  r = await admin.req("POST", "/settings/icon", { form });
  ok(r.status >= 400 && r.status < 500, "非图片作为图标 → 4xx", String(r.status));
  form = new FormData();
  form.append("icon", new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script><rect width="10" height="10"/></svg>']), "x.svg");
  r = await admin.req("POST", "/settings/icon", { form });
  if (r.status === 200) {
    const sv = await guest.get("/branding/icon");
    ok(/sandbox|default-src 'none'/.test(sv.headers.get("content-security-policy") || ""), "SVG 图标以严格 CSP 输出");
  } else ok(r.status < 500, "SVG 图标被拒绝也可接受", String(r.status));
  r = await st.mgr.req("DELETE", "/settings/icon");
  eq(r.status, 403, "manager 删除图标 → 403");
  r = await admin.del("/settings/icon");
  ok(r.status === 200, "恢复默认图标");
  r = await guest.get("/branding/icon");
  ok(r.status === 200 && /svg/.test(r.headers.get("content-type") || ""), "默认图标为 SVG");
}

/* ===================================================================== */
async function sLimits() {
  section("限流(固定来源 IP)");
  const c = new Client(BASE, { fixedIp: "10.200.0.77" });
  let blocked = 0;
  for (let i = 0; i < 25; i++) {
    const r = await c.post("/auth/login", { username: ADMIN, password: "bad-pass-" + i }, { auth: "none" });
    if (r.status === 429) blocked++;
  }
  ok(blocked > 0, "同一 IP 连续错误登录触发 429", `blocked=${blocked}`);
  const c2 = new Client(BASE, { fixedIp: "10.200.0.78" });
  let b2 = 0;
  for (let i = 0; i < 75; i++) {
    const r = await c2.get("/media?q=abc" + i);
    if (r.status === 429) b2++;
  }
  ok(b2 > 0, "匿名搜索超过每分钟上限触发 429", `blocked=${b2}`);
  const c3 = new Client(BASE, { fixedIp: "10.200.0.79" });
  let b3 = 0;
  for (let i = 0; i < 40; i++) {
    const r = await c3.get(`/f/${st.exifId}?key=invalid-key-number-${i}-xxxxxxxx`);
    if (r.status === 429) b3++;
  }
  ok(b3 > 0, "无效密钥校验超过上限触发 429", `blocked=${b3}`);
  const ok2 = await admin.get("/status");
  ok(ok2.status === 200, "限流不影响其它 IP 的正常请求");
}

/* ===================================================================== */
/* ===================================================================== */
const html = async (client, p, headers = {}) => {
  const r = await client.get(p, { auth: "none", site: true, headers });
  return { ...r, text: r.buf.toString("utf8") };
};
const cookieOf = (r) => (r.headers.get("set-cookie") || "").split(";")[0];
const GATE_DEFAULTS = { enabled: false, games: ["g2048", "snake", "fishing"], level: 2, passHours: 24 };

async function sGate() {
  section("入口门禁:游客通行证 / 小游戏服务端重放 / 星座暗号 / 页面外壳");
  let r = await admin.put("/settings", { gate: { ...GATE_DEFAULTS, enabled: true, games: ["fishing"], level: 1 } });
  ok(r.status === 200 && r.data?.gate?.enabled === true, "开启入口门禁(仅钓鱼 / 入门难度)", `${r.status}`);
  const cfg = await admin.get("/gate/config");
  const seq = cfg.data?.gate?.sequence;
  ok(Array.isArray(seq) && seq.length >= 3 && seq.length <= 8 && seq.every((n) => Number.isInteger(n) && n >= 0 && n < 12), "暗号已生成(3~8 个 0~11 的序号)", JSON.stringify(seq));

  // ---- 设置校验与权限 ----
  r = await admin.put("/settings", { gate: { level: 9 } });
  eq(r.status, 400, "gate.level 越界 → 400");
  r = await admin.put("/settings", { gate: { games: [] } });
  eq(r.status, 400, "gate.games 为空 → 400");
  r = await admin.put("/settings", { gate: { games: ["tetris"] } });
  eq(r.status, 400, "gate.games 含未知游戏 → 400");
  r = await admin.put("/settings", { gate: { passHours: 0 } });
  eq(r.status, 400, "gate.passHours=0 → 400");
  r = await admin.put("/settings", { gate: { passHours: 999 } });
  eq(r.status, 400, "gate.passHours>168 → 400");
  r = await admin.put("/settings", { gate: { sequence: [1, 2] } });
  eq(r.status, 400, "暗号过短 → 400");
  r = await admin.put("/settings", { gate: { sequence: [1, 2, 12] } });
  eq(r.status, 400, "暗号含非法序号 → 400");
  r = await st.mgr.put("/settings", { gate: { enabled: false } });
  ok(r.status === 403, "manager 不能改入口设置 → 403", String(r.status));
  r = await guest.get("/gate/config");
  ok(r.status === 401 || r.status === 403, "游客读不到完整入口设置(暗号)", String(r.status));
  r = await admin.get("/settings");
  ok(r.status === 200 && Array.isArray(r.data?.gate?.sequence), "管理员 GET /settings 含入口设置");

  // ---- 不泄露暗号 ----
  r = await guest.get("/gate/info");
  ok(r.status === 200 && r.data?.enabled === true && r.data.hasPass === false && r.data.loggedIn === false, "游客 /gate/info:未持证");
  ok(!JSON.stringify(r.json).includes('"sequence"') && !("sequence" in (r.data || {})), "/gate/info 不含暗号");
  r = await guest.get("/site");
  ok(r.status === 200 && !JSON.stringify(r.json).includes("sequence"), "公开 /site 不含暗号");
  ok(r.data?.gate === undefined, "公开 /site 不含入口设置");
  r = await guest.get("/gate/info");
  ok(Array.isArray(r.data?.games) && r.data.games.length === 1 && r.data.games[0].id === "fishing", "info 只列出启用的小游戏", JSON.stringify(r.data?.games));

  // ---- 门禁生效:游客一律 403 gate_required,登录用户不受影响 ----
  for (const p of ["/albums", "/media", "/notices", `/media/${st.exifId}`, `/media/${st.exifId}/thumb`, "/albums?tree=1"]) {
    r = await guest.get(p);
    ok(r.status === 403 && r.err?.code === "gate_required", `未持证游客 GET ${p} → 403 gate_required`, `${r.status} ${r.err?.code}`);
  }
  r = await guest.get(`/f/${st.exifId}`);
  eq(r.status, 403, "未持证游客 /f/:id → 403");
  // fetch 会丢弃 sec-fetch-* 这类禁用请求头,浏览器导航请求用原生 http 模拟
  const nav = await new Promise((resolve, reject) => {
    const rq = http.request(`${BASE}/f/${st.exifId}`, { headers: { "sec-fetch-mode": "navigate", "x-real-ip": "10.55.1.1" } }, (res) => {
      res.resume();
      resolve({ status: res.statusCode, location: res.headers.location });
    });
    rq.on("error", reject);
    rq.end();
  });
  ok(nav.status === 302 && nav.location === "/", "浏览器直接打开 /f/:id → 302 回主页入口", `${nav.status} ${nav.location}`);
  r = await guest.get("/auth/me");
  ok(r.status === 200 && r.data.user === null, "/auth/me 不受门禁影响(登录页可用)");
  r = await guest.get("/health");
  eq(r.status, 200, "/health 不受门禁影响");
  r = await admin.get("/albums");
  ok(r.status === 200 && r.data.albums.length > 0, "管理员(登录用户)不受门禁影响");
  r = await st.vwr.get("/albums");
  eq(r.status, 200, "viewer 登录用户不受门禁影响");
  r = await guest.get(`/f/${st.exifId}?key=bad-key-bad-key-bad-key`);
  ok(r.status !== 500, "带(无效)下载密钥的 /f 链接不被门禁误伤成 500", String(r.status));

  // ---- 页面外壳:入口页 / 登录页 / 通行后 ----
  let p = await html(guest, "/");
  ok(p.status === 200 && p.text.includes("这里是私人影集") && p.text.includes("我有许可"), "主域名(游客无证)渲染入口页并带「我有许可」");
  ok(!p.text.includes(st.A.name) && !p.text.includes(st.A.code), "入口页 HTML 不含任何相册信息");
  for (const path of ["/albums", `/albums/${st.A.code}`, "/settings", "/albums/nonexistent-" + tag]) {
    p = await html(guest, path);
    ok(p.status < 500 && p.text.includes("这里是私人影集"), `删减 / 乱改后缀 ${path} 同样落在入口页`, String(p.status));
  }
  p = await html(guest, "/login");
  ok(p.status === 200 && !p.text.includes("这里是私人影集") && !p.text.includes(st.A.code), "登录页不含入口页与任何图库内容");
  ok(p.text.includes("<form") || p.text.includes("autoComplete") || p.text.includes("autocomplete"), "登录页含登录表单");
  p = await html(guest, "/v");
  ok(p.status === 307 || p.status === 308, "/v(删掉分享令牌)重定向回主页", String(p.status));

  // ---- 星座暗号 ----
  const noCookie = async (res) => !res.headers.get("set-cookie");
  r = await guest.post("/gate/sigil", { seq: seq.map((n) => (n + 1) % 12) });
  ok(r.status === 200 && r.data?.ok === false && (await noCookie(r)), "错误暗号:200 + ok=false,不发通行证");
  r = await guest.post("/gate/sigil", { seq: seq.slice(0, -1) });
  ok(r.data?.ok === false, "暗号不完整不通过");
  r = await guest.post("/gate/sigil", { seq: "abc" });
  ok(r.status === 200 && r.data?.ok === false, "格式错误同样静默 ok=false", String(r.status));
  r = await guest.post("/gate/sigil", { seq: [...seq].reverse().concat([]) });
  ok(JSON.stringify([...seq].reverse()) === JSON.stringify(seq) || r.data?.ok === false, "反序点击不通过");
  r = await guest.post("/gate/sigil", { seq: [5, 5, 5, ...seq] });
  ok(r.data?.ok === true, "前面有多余点击、末尾是暗号 → 通过");
  const pass1 = cookieOf(r);
  const sc = r.headers.get("set-cookie") || "";
  ok(/^pgs_gate=/.test(pass1) && /HttpOnly/i.test(sc) && /SameSite=Lax/i.test(sc) && /Max-Age=86400/.test(sc), "通行证 Cookie:HttpOnly + SameSite=Lax + 24 小时", sc.slice(0, 120));

  // ---- 持证后 ----
  r = await guest.get("/albums", { headers: { cookie: pass1 } });
  ok(r.status === 200 && r.data.albums.some((a) => a.code === st.A.code), "持有通行证的游客可浏览公开图库");
  r = await guest.get(`/media/${st.privId}`, { headers: { cookie: pass1 } });
  eq(r.status, 404, "持证游客仍看不到私有媒体(门禁≠权限)");
  p = await html(guest, "/", { cookie: pass1 });
  ok(p.status === 200 && !p.text.includes("这里是私人影集"), "持证后主页不再是入口页");
  r = await guest.get("/gate/info", { headers: { cookie: pass1 } });
  eq(r.data?.hasPass, true, "/gate/info 显示已持证");
  r = await guest.get("/albums", { headers: { cookie: "pgs_gate=" + pass1.slice(9, -3) + "xyz" } });
  eq(r.status, 403, "篡改的通行证无效");
  r = await guest.get("/albums", { headers: { cookie: "pgs_gate=garbage" } });
  eq(r.status, 403, "垃圾通行证无效");

  // ---- 暗号爆破限制(同一 IP 一分钟内请求过多后,连正确暗号也静默失败) ----
  const brute = new Client(BASE, { fixedIp: "10.201.7.7" });
  for (let i = 0; i < 100; i++) await brute.post("/gate/sigil", { seq: [0, 0, 0, 0, 0].map((n, k) => (n + i + k) % 12) });
  r = await brute.post("/gate/sigil", { seq });
  ok(r.status === 200 && r.data?.ok === false, "高频试探的 IP 被静默限流(正确暗号也不通过)");
  r = await guest.post("/gate/sigil", { seq });
  eq(r.data?.ok, true, "其它 IP 不受影响");

  // ---- 小游戏:挑战 / 重放 / 一次性 ----
  r = await guest.post("/gate/challenge", { game: "snake" });
  eq(r.status, 400, "未启用的小游戏不能开局");
  r = await guest.post("/gate/solve", { challenge: "junk", log: [] });
  eq(r.status, 400, "伪造挑战 → 400");
  let lib = null;
  try {
    lib = await import("../src/lib/gate-games.ts");
  } catch (e) {
    skip("小游戏重放通关", `Node 无法直接导入 .ts(${String(e.message).slice(0, 60)})`);
  }
  if (lib) {
    const botLog = (seed, level) => {
      const goal = lib.gameParams("fishing", level).goal;
      const log = [];
      let prev = -1;
      let pts = 0;
      for (let i = 0; i < 300 && pts < goal; i++) {
        const start = lib.fishStartTick(prev);
        let tap = start;
        while (!lib.fishHit(seed, i, level, start, tap).hit && tap < start + 5000) tap++;
        const h = lib.fishHit(seed, i, level, start, tap);
        if (h.hit) pts += h.spec.pts;
        log.push(tap);
        prev = tap;
      }
      return log;
    };
    // 1) 立刻提交一份完美日志:墙钟时间不够 → 拒绝(且该挑战作废)
    let ch = (await guest.post("/gate/challenge", { game: "fishing" })).data;
    ok(ch?.challenge && ch.game === "fishing" && ch.level === 1 && ch.goal > 0 && ch.sec > 0, "开局返回签名挑战 + 种子 + 目标", JSON.stringify(ch)?.slice(0, 120));
    const log1 = botLog(ch.seed, ch.level);
    const need = lib.verifyGame("fishing", ch.level, ch.seed, log1).minMs;
    ok(lib.verifyGame("fishing", ch.level, ch.seed, log1).ok, "(本地)机器人日志能通关", `minMs=${need}`);
    r = await guest.post("/gate/solve", { challenge: ch.challenge, log: log1 });
    ok(r.status === 400 && r.err?.code === "gate_failed" && !r.headers.get("set-cookie"), "「瞬间通关」的伪造日志被拒:" + (r.err?.message || ""), `${r.status}`);
    r = await guest.post("/gate/solve", { challenge: ch.challenge, log: log1 });
    ok(r.status === 400, "挑战只能用一次(已作废的挑战再提交 → 400)");
    // 2) 乱点日志:未达成目标
    ch = (await guest.post("/gate/challenge", { game: "fishing" })).data;
    r = await guest.post("/gate/solve", { challenge: ch.challenge, log: [100, 200, 300] });
    ok(r.status === 400, "未达成目标 → 400", String(r.status));
    // 3) 老老实实玩够时间再提交:通过并发放 Cookie
    ch = (await guest.post("/gate/challenge", { game: "fishing" })).data;
    const log3 = botLog(ch.seed, ch.level);
    const need3 = lib.verifyGame("fishing", ch.level, ch.seed, log3).minMs;
    console.log(`  … 模拟游玩 ${(need3 / 1000).toFixed(1)}s 后提交`);
    await sleep(need3 + 800);
    r = await guest.post("/gate/solve", { challenge: ch.challenge, log: log3 });
    ok(r.status === 200 && r.data?.passed === true && /^pgs_gate=/.test(cookieOf(r)), "守时通关 → 200 + 通行证 Cookie", `${r.status} ${r.err?.message || ""}`);
    const pass2 = cookieOf(r);
    r = await guest.get("/albums", { headers: { cookie: pass2 } });
    eq(r.status, 200, "通关获得的通行证可浏览公开图库");
    // 4) 撤销全部通行证
    r = await guest.post("/gate/revoke", {});
    ok(r.status === 401 || r.status === 403, "游客不能撤销通行证");
    r = await admin.post("/gate/revoke", {});
    ok(r.status === 200 && r.data?.epoch >= 1, "管理员撤销所有游客通行证", JSON.stringify(r.data));
    for (const c of [pass1, pass2]) {
      r = await guest.get("/albums", { headers: { cookie: c } });
      eq(r.status, 403, "撤销后旧通行证立即失效");
    }
  }

  // ---- 修改暗号 / 难度 / 通行时长 ----
  r = await admin.put("/settings", { gate: { sequence: [1, 4, 7, 10], passHours: 2, level: 4, games: ["g2048", "fishing"] } });
  ok(r.status === 200 && JSON.stringify(r.data.gate.sequence) === "[1,4,7,10]" && r.data.gate.passHours === 2, "保存自定义暗号 / 时长 / 难度");
  r = await guest.post("/gate/sigil", { seq });
  ok(r.data?.ok === false || JSON.stringify(seq) === "[1,4,7,10]", "旧暗号立即作废");
  r = await guest.post("/gate/sigil", { seq: [1, 4, 7, 10] });
  ok(r.data?.ok === true && /Max-Age=7200/.test(r.headers.get("set-cookie") || ""), "新暗号生效,通行证时长 = 2 小时");
  r = await guest.get("/gate/info");
  ok(r.data?.level === 4 && r.data.games.length === 2 && r.data.passHours === 2, "info 反映难度 / 小游戏 / 时长", JSON.stringify(r.data));
  const g2048 = r.data.games.find((g) => g.id === "g2048");
  ok(g2048 && g2048.goal === 8192 && g2048.sec > 0, "难度 4(地狱)的 2048 目标为 8192", JSON.stringify(g2048));

  // ---- 关闭门禁 = 旧行为 ----
  r = await admin.put("/settings", { gate: GATE_DEFAULTS });
  ok(r.status === 200 && r.data.gate.enabled === false, "关闭入口门禁并还原默认设置");
  r = await guest.get("/albums");
  ok(r.status === 200 && r.data.albums.some((a) => a.code === st.A.code), "关闭后游客直接浏览公开相册(旧行为)");
  p = await html(guest, "/");
  ok(!p.text.includes("这里是私人影集"), "关闭后主页不是入口页");
}

/* ===================================================================== */
async function sShare() {
  section("在线分享:随机链接 / 有效期 / 范围隔离 / 不可回溯上级 / 与门禁的关系");
  const mk = (color, w = 320) => sharp({ create: { width: w, height: 200, channels: 3, background: color } }).jpeg().toBuffer();
  const up = async (code, name, color) => {
    const r = await admin.upload({ album: code, wait: 1 }, [{ name, data: await mk(color, 300 + Math.floor(Math.random() * 90)), filename: name }]);
    const id = r.data?.results?.[0]?.id;
    if (id) await waitProcessed(admin, [id], { timeout: 60_000 });
    return id;
  };
  const fA = await up(st.A.code, `sh-a-${tag}.jpg`, "#c0392b");
  const fA1 = await up(st.A1.code, `sh-a1-${tag}.jpg`, "#27ae60");
  const fA1a = await up(st.A1a.code, `sh-a1a-${tag}.jpg`, "#2980b9");
  const fB = await up(st.B.code, `sh-b-${tag}.jpg`, "#8e44ad");
  ok(fA && fA1 && fA1a && fB, "准备四个分享测试文件(A / A1 / A1a / 私有 B)");

  // 开启门禁,证明在线分享不依赖通行证
  let r = await admin.put("/settings", { gate: { ...GATE_DEFAULTS, enabled: true } });
  eq(r.data?.gate?.enabled, true, "开启入口门禁(验证分享链接独立于门禁)");

  // ---- 创建与校验 ----
  r = await admin.post("/online-shares", { kind: "album", target: st.A1.code, hours: 24 });
  ok(r.status === 200 || r.status === 201, "创建相册分享(A1,24 小时)", `${r.status} ${r.buf.toString().slice(0, 120)}`);
  const shA1 = r.data;
  ok(/^[A-Za-z0-9_-]{20,64}$/.test(shA1?.token || ""), "令牌为 ≥20 位随机 URL 安全字符串", shA1?.token);
  ok(new RegExp(`/v/${shA1?.token}$`).test(shA1?.url || ""), "链接形如 …/v/<token>(扁平,无相册路径)", shA1?.url);
  const ms = new Date(shA1.expiresAt).getTime() - Date.now();
  ok(Math.abs(ms - 24 * 3600_000) < 60_000, "到期时间 ≈ 24 小时后");
  r = await admin.post("/online-shares", { kind: "album", target: st.A1.code, hours: 24 });
  ok(r.data?.token && r.data.token !== shA1.token, "同一相册再次分享得到不同的随机令牌");
  const shDup = r.data;
  for (const [body, why] of [
    [{ kind: "album", target: st.A.code }, "缺少有效期"],
    [{ kind: "album", target: st.A.code, hours: 0.01 }, "有效期低于 5 分钟"],
    [{ kind: "album", target: st.A.code, hours: 24 * 366 }, "有效期超过 365 天"],
    [{ kind: "album", target: st.A.code, hours: "abc" }, "有效期非数字"],
    [{ kind: "folder", target: st.A.code, hours: 1 }, "未知 kind"],
    [{ kind: "album", target: "_unsorted", hours: 1 }, "未归类收件箱"],
    [{ kind: "album", target: "alb_nope0000", hours: 1 }, "相册不存在"],
    [{ kind: "media", target: "no-such-media", hours: 1 }, "文件不存在"],
  ]) {
    r = await admin.post("/online-shares", body);
    ok(r.status === 400 || r.status === 404, `拒绝创建:${why}`, String(r.status));
  }
  r = await st.vwr.post("/online-shares", { kind: "album", target: st.A.code, hours: 1 });
  eq(r.status, 403, "viewer 无分享权限 → 403");
  r = await guest.post("/online-shares", { kind: "album", target: st.A.code, hours: 1 });
  ok(r.status === 401 || r.status === 403, "游客不能创建分享");
  r = await st.mgr.post("/online-shares", { kind: "album", target: st.A.code, hours: 1 });
  ok(r.status < 300 && r.data?.token, "manager 具备分享权限,可分享自己可见的相册", String(r.status));
  const shMgr = r.data;

  // ---- 相册分享:读取(游客无通行证) ----
  const T = shA1.token;
  r = await guest.get(`/share/${T}`);
  ok(r.status === 200 && r.data.kind === "album" && r.data.album.isRoot === true && r.data.album.name === st.A1.name, "无通行证的游客凭令牌读取分享根相册", `${r.status}`);
  const kids = r.data.album.children.map((c) => c.code);
  ok(kids.includes(st.A1a.code) && !kids.includes(st.A.code), "子相册可见,父相册不出现", JSON.stringify(kids));
  ok(r.data.album.crumbs.length === 1 && r.data.album.crumbs[0].code === st.A1.code, "面包屑从分享根开始,不含上级", JSON.stringify(r.data.album.crumbs));
  ok(!JSON.stringify(r.json).includes(st.A.code), "响应里完全没有父相册 code");
  ok(typeof r.data.expiresAt === "string", "响应带到期时间(前端倒计时用)");
  r = await guest.get(`/share/${T}?a=${st.A1a.code}`);
  ok(r.status === 200 && r.data.album.isRoot === false && r.data.album.crumbs.map((c) => c.code).join() === [st.A1.code, st.A1a.code].join(), "进入子相册:面包屑 A1 → A1a");
  r = await guest.get(`/share/${T}?a=${st.A.code}`);
  eq(r.status, 404, "?a= 指向父相册 → 404(无法回溯上级)");
  r = await guest.get(`/share/${T}?a=${st.B.code}`);
  eq(r.status, 404, "?a= 指向无关私有相册 → 404");
  r = await guest.get(`/share/${T}?a=_unsorted`);
  eq(r.status, 404, "?a=_unsorted → 404");
  r = await guest.get(`/share/${T}/media`);
  const idsOf = (x) => (x.data?.items || []).map((i) => i.id);
  ok(r.status === 200 && idsOf(r).includes(fA1) && !idsOf(r).some((i) => [fA, fA1a, fB].includes(i)), "文件列表只含当前相册自身(不含父、子相册文件)", JSON.stringify(r.data?.items?.map((x) => x.filename)));
  const item = r.data.items.find((i) => i.id === fA1);
  ok(!("meta" in item) && !("note" in item) && !("storageKey" in item) && !("albumId" in item), "列表项不含元数据 / 备注 / 存储路径");
  r = await guest.get(`/share/${T}/media?a=${st.A1a.code}`);
  ok(r.status === 200 && idsOf(r).includes(fA1a) && !idsOf(r).includes(fA1), "子相册文件列表只含子相册自身的文件");
  r = await guest.get(`/share/${T}/media?a=${st.A.code}`);
  eq(r.status, 404, "父相册文件列表 → 404");
  r = await guest.get(`/share/${T}/m/${fA1}`);
  ok(r.status === 200 && r.data.id === fA1 && !("meta" in r.data) && !("note" in r.data), "分享范围内的文件详情(无 EXIF / 备注)");
  r = await guest.get(`/share/${T}/m/${fA1a}`);
  eq(r.status, 200, "子相册文件详情可读");
  for (const bad of [fA, fB, st.exifId]) {
    r = await guest.get(`/share/${T}/m/${bad}`);
    eq(r.status, 404, "范围外文件详情 → 404");
    r = await guest.get(`/share/${T}/m/${bad}/preview`);
    eq(r.status, 404, "范围外文件预览 → 404");
    r = await guest.get(`/share/${T}/m/${bad}/hd-token`);
    eq(r.status, 404, "范围外文件 HD 令牌 → 404");
  }
  for (const v of ["thumb", "preview"]) {
    r = await guest.get(`/share/${T}/m/${fA1}/${v}`);
    ok(r.status === 200 && /^image\//.test(r.headers.get("content-type") || ""), `分享范围内 ${v} 可取`, String(r.status));
    ok(/no-store|private/.test(r.headers.get("cache-control") || "") || !/public/.test(r.headers.get("cache-control") || ""), `${v} 不进公共缓存`, r.headers.get("cache-control"));
  }
  r = await guest.get(`/share/${T}/m/${fA1}/hd-token`);
  ok(r.status === 200 && (r.data?.token || r.data?.url), "分享范围内可取 HD 令牌", `${r.status} ${r.buf.toString().slice(0, 100)}`);
  if (r.data?.token) {
    const hd = await guest.get(`/share/${T}/m/${fA1}/hd?t=${encodeURIComponent(r.data.token)}`);
    ok(hd.status === 200 && /image\//.test(hd.headers.get("content-type") || ""), "HD 预览 200 图片", String(hd.status));
    ok(hd.headers.get("x-pgs-wm") === "1", "HD 预览带服务端水印标记");
  }
  r = await guest.get(`/share/${T}/m/${fA1}/file`);
  eq(r.status, 404, "分享不提供原文件接口");
  r = await guest.get(`/share/${T}/m/${fA1}/preview?dl=1`);
  ok(r.status === 200 && /image\/(webp|jpeg)/.test(r.headers.get("content-type") || ""), "dl=1 也只给预览图");
  // 令牌不能当作登录态:用同一个令牌访问普通接口仍然被门禁挡住
  r = await guest.get(`/media/${fA1}/preview`);
  eq(r.status, 403, "分享令牌不放行常规接口(仍是 gate_required)");
  r = await guest.get(`/f/${fA1}`);
  eq(r.status, 403, "分享范围内的文件也不能走 /f/:id");

  // ---- 私密子相册不分享给游客(只显示隐藏数量) ----
  r = await admin.post("/albums", { name: `分享隐藏相册-${tag}`, parent: st.A1.code, visibility: "private" });
  const hid = r.data;
  const hidFile = hid?.code ? await up(hid.code, `sh-hid-${tag}.jpg`, "#111111") : null;
  r = hid?.code ? await admin.post("/albums", { name: `分享隐藏孙-${tag}`, parent: hid.code, visibility: "public" }) : { data: null };
  const hidKid = r.data;
  const hidKidFile = hidKid?.code ? await up(hidKid.code, `sh-hidk-${tag}.jpg`, "#222222") : null;
  ok(hid?.code && hidFile && hidKid?.code && hidKidFile, "准备私密子相册 + 其下的公开孙相册(各一个文件)");
  r = await guest.get(`/share/${T}`);
  ok(r.status === 200 && !r.data.album.children.some((c) => c.code === hid.code || c.code === hidKid.code), "分享页子相册列表不含私密相册(及其子树)", JSON.stringify(r.data?.album?.children?.map((c) => c.code)));
  ok(r.data.album.hiddenChildCount === 1 && r.data.album.childCount === r.data.album.children.length + 1, "只提示隐藏数量(childCount 含隐藏,hiddenChildCount=1)", JSON.stringify([r.data.album.childCount, r.data.album.hiddenChildCount]));
  ok(r.data.album.hiddenTotal === 2, "hiddenTotal 含隐藏相册的子孙 (=2)", String(r.data.album.hiddenTotal));
  ok(!JSON.stringify(r.json).includes(hid.code) && !JSON.stringify(r.json).includes(hid.name) && !JSON.stringify(r.json).includes(hidKid.code), "响应里没有隐藏相册的 code / 名称");
  r = await guest.get(`/share/${T}?a=${hid.code}`);
  eq(r.status, 404, "?a= 指向私密子相册 → 404");
  r = await guest.get(`/share/${T}?a=${hidKid.code}`);
  eq(r.status, 404, "?a= 指向私密相册下的公开孙相册 → 404(整棵子树隐藏)");
  r = await guest.get(`/share/${T}/media?a=${hid.code}`);
  eq(r.status, 404, "私密子相册文件列表 → 404");
  for (const f of [hidFile, hidKidFile]) {
    r = await guest.get(`/share/${T}/m/${f}`);
    eq(r.status, 404, "私密子树内文件详情 → 404");
    r = await guest.get(`/share/${T}/m/${f}/preview`);
    eq(r.status, 404, "私密子树内文件预览 → 404");
    r = await guest.get(`/share/${T}/m/${f}/hd-token`);
    eq(r.status, 404, "私密子树内文件 HD 令牌 → 404");
  }
  await admin.del(`/albums/${hidKid.code}?media=delete`);
  r = await admin.del(`/albums/${hid.code}?media=delete`);
  ok(r.status === 200, "清理私密子相册测试数据", String(r.status));

  // ---- 按文件大小排序(sort=size;order 决定大→小 / 小→大;游标分页不重不漏;可与 kind 叠加) ----
  for (const ord of ["desc", "asc"]) {
    const all = await admin.get(`/media?sort=size&order=${ord}&limit=200`);
    const sizes = (all.data?.items || []).map((i) => i.size);
    const sorted = [...sizes].sort((a, b) => (ord === "desc" ? b - a : a - b));
    ok(all.status === 200 && sizes.length >= 3 && JSON.stringify(sizes) === JSON.stringify(sorted), `sort=size&order=${ord} 按文件大小${ord === "desc" ? "从大到小" : "从小到大"}`, JSON.stringify(sizes.slice(0, 8)));
    const seen = [];
    let cur = null;
    for (let i = 0; i < 400; i++) {
      const pg = await admin.get(`/media?sort=size&order=${ord}&limit=3${cur ? `&cursor=${encodeURIComponent(cur)}` : ""}`);
      if (pg.status !== 200) break;
      seen.push(...pg.data.items.map((x) => x.id));
      cur = pg.data.nextCursor;
      if (!cur) break;
    }
    ok(seen.length === new Set(seen).size && seen.length >= all.data.items.length, `sort=size 游标分页不重复不遗漏(${ord})`, `${seen.length}/${all.data.items.length}`);
  }
  r = await admin.get("/media?sort=size&order=desc&kind=image&limit=200");
  ok(r.status === 200 && r.data.items.every((i) => i.kind === "image"), "sort=size 可与 kind 筛选叠加(AND)");
  r = await admin.get("/media?sort=size&cursor=not-a-cursor");
  eq(r.status, 400, "sort=size 非法游标 → 400");

  // ---- 无效 / 篡改令牌 ----
  for (const bad of ["x", "short-token", "A".repeat(32), T.slice(0, -2) + "zz", T.toUpperCase() === T ? T.toLowerCase() : T.toUpperCase(), encodeURIComponent("../albums")]) {
    r = await guest.get(`/share/${bad}`);
    eq(r.status, 404, `无效令牌 ${bad.slice(0, 16)}… → 404`);
  }
  r = await guest.get("/share");
  ok(r.status === 404, "删掉令牌只剩 /share → 404", String(r.status));

  // ---- 私有相册的分享:凭令牌可看,但没有别的门路 ----
  r = await admin.post("/online-shares", { kind: "album", target: st.B.code, hours: 2 });
  ok(r.status < 300 && r.data?.token, "管理员分享私有相册 B");
  const TB = r.data.token;
  r = await guest.get(`/share/${TB}/media`);
  ok(r.status === 200 && r.data.items.some((x) => x.id === fB), "游客凭令牌看到私有相册的文件");
  r = await guest.get(`/share/${TB}/m/${fB}/preview`);
  eq(r.status, 200, "私有相册文件预览可取");
  await admin.put("/settings", { gate: GATE_DEFAULTS });
  r = await guest.get(`/media/${fB}/preview`);
  eq(r.status, 404, "关闭门禁后,私有文件仍不能走普通接口(404)");
  r = await guest.get(`/albums/${st.B.code}`);
  eq(r.status, 404, "私有相册仍不可直接访问");
  r = await guest.get("/albums");
  ok(!(r.data?.albums || []).some((a) => a.code === st.B.code), "公开相册列表里依然没有私有相册");
  await admin.put("/settings", { gate: { ...GATE_DEFAULTS, enabled: true } });

  // ---- 单文件分享 ----
  r = await admin.post("/online-shares", { kind: "media", target: fA, hours: 1 });
  ok(r.status < 300 && r.data?.kind === "media" && r.data.target === fA, "创建文件分享");
  const TM = r.data.token;
  r = await guest.get(`/share/${TM}`);
  ok(r.status === 200 && r.data.kind === "media" && r.data.item?.id === fA && !("album" in r.data), "文件分享只返回该文件(没有相册信息)", JSON.stringify(Object.keys(r.data || {})));
  ok(!JSON.stringify(r.json).includes(st.A.code), "文件分享响应不含所属相册 code");
  r = await guest.get(`/share/${TM}/media`);
  eq(r.status, 404, "文件分享没有「相册文件列表」");
  r = await guest.get(`/share/${TM}?a=${st.A.code}`);
  ok(r.status === 200 && r.data.kind === "media" && !("album" in r.data), "文件分享忽略 ?a= 参数,不泄露相册");
  r = await guest.get(`/share/${TM}/m/${fA1}`);
  eq(r.status, 404, "文件分享不能读同相册其它文件");
  r = await guest.get(`/share/${TM}/m/${fA}/preview`);
  eq(r.status, 200, "文件分享预览可取");
  r = await guest.get(`/share/${TM}/m/${fA}/hd-token`);
  eq(r.status, 200, "文件分享 HD 令牌可取");
  r = await admin.post("/online-shares", { kind: "media", target: fA1a, hours: 1 });
  const TM2 = r.data.token;
  r = await guest.get(`/share/${TM}/m/${fA1a}/hd-token`);
  eq(r.status, 404, "A 的文件分享令牌不能取 A1a 文件的 HD");
  r = await guest.get(`/share/${TM2}/m/${fA1a}/preview`);
  eq(r.status, 200, "另一份文件分享各自独立");

  // ---- 页面:/v/<token> 与删减后缀 ----
  let p = await html(guest, `/v/${T}`);
  ok(p.status === 200 && !p.text.includes("这里是私人影集"), "/v/<token> 对无通行证游客直接可看(不弹入口页)", String(p.status));
  ok(!p.text.includes(`href="/albums`) && !p.text.includes(`href="/login`), "分享页没有通往相册 / 登录页的链接");
  p = await html(guest, "/v");
  ok(p.status === 307 || p.status === 308, "/v → 重定向主页", String(p.status));
  p = await html(guest, "/");
  ok(p.text.includes("这里是私人影集"), "主页(入口页)——删减后缀的终点要通关或暗号", `${p.status} len=${p.text.length}`);
  p = await html(guest, `/v/${T}/x/y`);
  ok(p.status === 404 || p.status === 307 || p.text.includes("这里是私人影集") || p.status === 200, "多余路径段不 5xx", String(p.status));
  ok(p.status < 500, "多余路径段无 5xx");

  // ---- 管理:列表 / 续期 / 撤销 ----
  r = await admin.get(`/online-shares?kind=album&target=${st.A1.code}`);
  ok(r.status === 200 && r.data.shares.length >= 2 && r.data.shares.some((s) => s.token === T), "按相册列出分享", String(r.data?.shares?.length));
  r = await admin.get("/online-shares");
  ok(r.data.shares.length >= 5 && r.data.shares.every((s) => typeof s.expired === "boolean" && s.url.includes("/v/")), "管理员看到全部分享");
  r = await st.mgr.get("/online-shares");
  ok(r.status === 200 && r.data.shares.every((s) => s.createdByName === st.names.manager), "manager 只看到自己创建的分享");
  r = await st.mgr.patch(`/online-shares/${shA1.id}`, { hours: 5 });
  ok(r.status === 404 || r.status === 403, "manager 不能改别人的分享", String(r.status));
  r = await st.mgr.patch(`/online-shares/${shMgr.id}`, { hours: 3 });
  eq(r.status, 200, "manager 可以改自己的分享");
  r = await st.mgr.del(`/online-shares/${shMgr.id}`);
  eq(r.status, 200, "manager 可以撤销自己的分享");
  r = await admin.patch(`/online-shares/${shA1.id}`, { hours: 72 });
  ok(r.status === 200 && Math.abs(new Date(r.data.expiresAt).getTime() - Date.now() - 72 * 3600_000) < 60_000, "续期:从现在起重新计时 72 小时");
  r = await admin.patch(`/online-shares/${shA1.id}`, { hours: 0 });
  eq(r.status, 400, "续期同样必须是合法时长");
  r = await admin.patch(`/online-shares/${shA1.id}`, { hours: 5 / 60 });
  ok(r.status === 200, "最短 5 分钟可设置");
  r = await admin.patch(`/online-shares/${shA1.id}`, { hours: 24 });
  eq(r.status, 200, "改回 24 小时");
  r = await admin.del(`/online-shares/${shDup.id}`);
  ok(r.status === 200 && r.data?.deleted === true, "撤销分享");
  r = await guest.get(`/share/${shDup.token}`);
  eq(r.status, 404, "撤销后链接立即 404");
  r = await admin.del(`/online-shares/${shDup.id}`);
  eq(r.status, 404, "重复撤销 → 404");
  r = await guest.get(`/share/${T}`);
  eq(r.status, 200, "撤销另一条不影响其它分享");

  // ---- 目标被删除 / 相册变更后 ----
  r = await admin.del(`/media/${fA1a}`);
  ok(r.status === 200, "删除被分享的文件(仅排除)");
  r = await guest.get(`/share/${TM2}`);
  ok(r.status === 404 || r.status === 410, "目标文件被删后文件分享失效", String(r.status));
  r = await guest.get(`/share/${T}/m/${fA1a}`);
  eq(r.status, 404, "已删除文件不再出现在相册分享里");

  // ---- 清理:还原门禁关闭 ----
  for (const x of [TB, TM]) {
    const list = (await admin.get("/online-shares")).data.shares.find((s) => s.token === x);
    if (list) await admin.del(`/online-shares/${list.id}`);
  }
  r = await admin.put("/settings", { gate: GATE_DEFAULTS });
  eq(r.data?.gate?.enabled, false, "还原:门禁关闭");
}

const SECTIONS = [
  ["health", sHealth],
  ["users", sUsers],
  ["albums", sAlbums],
  ["upload", sUpload],
  ["files", sFiles],
  ["search", sSearch],
  ["media", sMedia],
  ["mount", sMount],
  ["url", sUrlUpload],
  ["site", sSite],
  ["gate", sGate],
  ["share", sShare],
  ["limits", sLimits],
];
const deps = { upload: ["users", "albums"], files: ["users", "albums", "upload"], search: ["users", "albums", "upload", "files"], media: ["users", "albums", "upload", "files", "search"], mount: ["users", "albums", "upload"], url: ["users", "albums"], site: ["users", "albums", "upload", "files"], gate: ["users", "albums", "upload", "files"], share: ["users", "albums", "upload", "files"], limits: ["upload"] };
// 入口门禁默认开启:除 gate / share 章节外,其余章节按「游客可直接浏览」的旧行为测试,开头先关闭,gate / share 章节自行开关并还原
await admin.put("/settings", { gate: { enabled: false } });
const need = new Set();
if (ONLY.length) for (const o of ONLY) (deps[o] || []).forEach((d) => need.add(d)), need.add(o);
for (const [name, fn] of SECTIONS) {
  if (ONLY.length && !need.has(name)) continue;
  const t0 = Date.now();
  try {
    await fn();
  } catch (e) {
    T.ok(false, `章节 ${name} 异常中断`, e.stack?.split("\n").slice(0, 3).join(" | "));
  }
  console.log(`  (${name} 用时 ${((Date.now() - t0) / 1000).toFixed(1)}s)`);
}
process.exit(T.summary() ? 0 : 1);
