// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
/**
 * 压缩包上传解压 / 打包分享 端到端冒烟(对已运行的 SQLite 模式服务发请求):
 *   BASE=http://127.0.0.1:3100 ADMIN_USER=admin ADMIN_PASSWORD=... DATA_DIR=/tmp/pgs-data node scripts/test-archive.mjs
 * 依赖:系统 `zip`、`unzip` 命令、项目自带的 sharp(生成测试图片)。服务端建议 UPLOAD_CHUNK_MB=1 以覆盖多分片。
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import sharp from "sharp";

const BASE = process.env.BASE || "http://127.0.0.1:3100";
const DATA = process.env.DATA_DIR || "/tmp/pgs-data";
const AUTH = "Basic " + Buffer.from(`${process.env.ADMIN_USER || "admin"}:${process.env.ADMIN_PASSWORD || "admin"}`).toString("base64");
let failed = 0;
const ok = (c, m) => {
  if (c) console.log("  ✓", m);
  else {
    failed++;
    console.error("  ✗", m);
  }
};
const call = async (method, p, body, raw) => {
  const r = await fetch(`${BASE}/api/v1${p}`, { method, headers: { authorization: AUTH, ...(body && !raw ? { "content-type": "application/json" } : {}) }, body: raw ?? (body ? JSON.stringify(body) : undefined) });
  const j = await r.json().catch(() => null);
  return { status: r.status, data: j?.data, error: j?.error };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitJob(id, ms = 60000) {
  const t0 = Date.now();
  for (;;) {
    const r = await call("GET", `/jobs/${id}`);
    if (["done", "failed", "canceled", "expired"].includes(r.data.status)) return r.data;
    if (Date.now() - t0 > ms) throw new Error(`任务超时:${JSON.stringify(r.data)}`);
    await sleep(300);
  }
}
async function uploadZip(file, params, password) {
  const st = fs.statSync(file);
  const init = await call("POST", "/jobs/archive/init", { filename: path.basename(file), size: st.size, lastModified: Math.floor(st.mtimeMs), ...params });
  if (!init.data) throw new Error(`init 失败:${JSON.stringify(init.error)}`);
  const { jobId, chunkSize, total } = init.data;
  const buf = fs.readFileSync(file);
  for (let i = 0; i < total; i++) {
    const r = await call("PUT", `/jobs/archive/${jobId}/chunk?index=${i}`, null, buf.subarray(i * chunkSize, Math.min(buf.length, (i + 1) * chunkSize)));
    if (r.status !== 200) throw new Error(`分片 ${i} 失败 ${JSON.stringify(r.error)}`);
  }
  const done = await call("POST", `/jobs/archive/${jobId}/complete`, { password, ...params });
  if (!done.data) throw new Error(`complete 失败:${JSON.stringify(done.error)}`);
  return { jobId, total };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pgs-arc-"));
const img = (c, w = 640, h = 480) =>
  sharp({ create: { width: w, height: h, channels: 3, background: c } })
    .composite([{ input: crypto.randomBytes(w * h * 3), raw: { width: w, height: h, channels: 3 }, blend: "over" }])
    .png({ compressionLevel: 0 })
    .toBuffer();
const root = path.join(tmp, "src");
for (const d of ["旅行/海边", "旅行/山上", "杂项"]) fs.mkdirSync(path.join(root, d), { recursive: true });
const a = await img("#f00");
const b = await img("#0f0");
const c = await img("#00f");
fs.writeFileSync(path.join(root, "top.png"), a);
fs.writeFileSync(path.join(root, "旅行/海边/same.png"), b);
fs.writeFileSync(path.join(root, "旅行/山上/same.png"), c); // 同名不同内容 → 都保留
fs.writeFileSync(path.join(root, "旅行/山上/copy-of-b.png"), b); // 与海边/same.png 内容相同
fs.writeFileSync(path.join(root, "杂项/readme.txt"), "not media");
const zipPath = path.join(tmp, "测试包.zip");
execFileSync("zip", ["-qr", zipPath, "."], { cwd: root });
const pwZip = path.join(tmp, "加密包.zip");
execFileSync("zip", ["-qr", "-P", "s3cret", pwZip, "."], { cwd: root });

console.log("# 1. 压缩包分片上传 + 自动建子相册");
const flat = (await call("POST", "/albums", { name: `arc-flat-${Date.now()}`, visibility: "private" })).data;
const nest = (await call("POST", "/albums", { name: `arc-nest-${Date.now()}`, visibility: "private" })).data;
const up1 = await uploadZip(zipPath, { album: nest.code, autoSub: true });
ok(up1.total >= 1, `分片上传 ${up1.total} 片`);
let j = await waitJob(up1.jobId);
ok(j.status === "done", `解压完成 status=${j.status} ${j.error ?? ""}`);
ok(j.stats.created === 4 && j.stats.duplicate === 0, `新增 ${j.stats.created} / 重复 ${j.stats.duplicate}(不同子相册内容相同各自入库)`);
ok(j.stats.skipped === 1, "非图片 readme.txt 被忽略");
ok(j.stats.albums === 3, `自动创建子相册 ${j.stats.albums} 个(旅行、海边、山上;只含 txt 的「杂项」不建)`);
const d1 = (await call("GET", `/albums/${nest.code}`)).data;
ok(d1.children.some((x) => x.name === "旅行"), "根下出现同名子相册「旅行」");
ok(!fs.existsSync(path.join(DATA, "jobs", up1.jobId)), "解压成功后压缩包已删除");
const ban = (await call("GET", "/banners")).data.items;
const mine = ban.find((x) => x.jobId === up1.jobId);
ok(!!mine, "生成了全局横幅(未确认前一直存在)");
ok((await call("GET", "/banners")).data.items.some((x) => x.jobId === up1.jobId), "再次读取横幅仍在");
await call("POST", `/banners/${mine.id}/ack`);
ok(!(await call("GET", "/banners")).data.items.some((x) => x.jobId === up1.jobId), "点击确认后横幅消失");

console.log("# 2. 不建子相册:全部放入当前相册,同名不覆盖,哈希相同才跳过");
const up2 = await uploadZip(zipPath, { album: flat.code, autoSub: false });
j = await waitJob(up2.jobId);
ok(j.status === "done" && j.stats.created === 3 && j.stats.duplicate === 1, `新增 ${j.stats.created} 个,哈希相同跳过 ${j.stats.duplicate} 个`);
await sleep(500);
const list = (await call("GET", `/media?album=${flat.code}&limit=50`)).data.items;
const names = list.map((x) => x.filename).sort();
ok(list.length === 3 && names.filter((n) => n.startsWith("same")).length === 2, `同名文件未覆盖:${names.join(", ")}`);
ok(j.stats.albums === 0, "未创建子相册");

console.log("# 3. 加密压缩包");
const flat2 = (await call("POST", "/albums", { name: `arc-pw-${Date.now()}`, visibility: "private" })).data;
let up3 = await uploadZip(pwZip, { album: flat2.code }, "wrong");
j = await waitJob(up3.jobId);
ok(j.status === "failed" || (j.stats.failed ?? 0) > 0, `错误密码不会成功:status=${j.status} ${j.error ?? ""}`);
ok(fs.existsSync(path.join(DATA, "jobs", up3.jobId, "archive.zip")), "失败时压缩包保留以便重试");
await call("DELETE", `/jobs/${up3.jobId}`);
up3 = await uploadZip(pwZip, { album: flat2.code }, "s3cret");
j = await waitJob(up3.jobId);
ok(j.status === "done" && j.stats.created === 3, `正确密码解压成功 新增 ${j.stats.created}`);

console.log("# 4. 断点续传:同一压缩包 24 小时内再次 init 命中旧会话");
const st = fs.statSync(zipPath);
const body = { filename: "测试包.zip", size: st.size, lastModified: 12345, album: flat.code };
const i1 = await call("POST", "/jobs/archive/init", body);
const i2 = await call("POST", "/jobs/archive/init", body);
ok(i1.data.jobId === i2.data.jobId && i2.data.resumed === true, "相同指纹命中同一会话(resumed)");
await call("DELETE", `/jobs/${i1.data.jobId}`);

console.log("# 5. 打包分享(相册含子相册,按相册名建文件夹)");
let pk = await call("POST", "/jobs/pack", { album: nest.code, includeSub: true, expireHours: 1 });
ok(!!pk.data, `创建打包任务 ${pk.error?.message ?? ""}`);
let pj = await waitJob(pk.data.id);
ok(pj.status === "done" && pj.share.url, "打包完成并生成直链");
const dl = await fetch(BASE + pj.share.url);
const zbuf = Buffer.from(await dl.arrayBuffer());
fs.writeFileSync(path.join(tmp, "dl.zip"), zbuf);
ok(dl.status === 200 && zbuf.length === pj.share.fileSize, `直链可下载 ${zbuf.length} 字节`);
const lst = execFileSync("unzip", ["-Z1", path.join(tmp, "dl.zip")]).toString();
ok(lst.includes(`${nest.name}/旅行/海边/same.png`) && !/alb_|dir_/.test(lst), "压缩包内按相册名层级,不含服务器 ID");
execFileSync("unzip", ["-tq", path.join(tmp, "dl.zip")]);
ok(true, "unzip -t 校验通过");
const rg = await fetch(BASE + pj.share.url, { headers: { range: "bytes=0-99" } });
ok(rg.status === 206 && (await rg.arrayBuffer()).byteLength === 100, "支持 Range 断点续传");
ok((await fetch(`${BASE}/s/AAAAAAAAAAAAAAAAAAAAAAAA/x.zip`)).status === 404, "无效令牌 404");

console.log("# 6. 选中文件打包 + 密码 + 修改有效期");
pk = await call("POST", "/jobs/pack", { ids: list.map((x) => x.id), password: "pw123", expireHours: null });
pj = await waitJob(pk.data.id);
ok(pj.status === "done" && pj.params.hasPassword && pj.share.expiresAt === null, "永久 + 加密");
const ex = await call("PATCH", `/shares/${pj.id}`, { expireHours: 2 });
ok(!!ex.data?.share.expiresAt, "可修改有效期");
const lst2 = (await call("GET", "/shares")).data.items;
ok(lst2.some((x) => x.id === pj.id) && lst2.some((x) => x.detail?.folders?.length), "分享列表含文件夹详情");

console.log("# 7. 过期自动清除(把到期时间改到过去 → 访问直链惰性清除并保留记录)");
const dbh = new DatabaseSync(path.join(DATA, "pgs.sqlite"));
dbh.prepare("UPDATE pgs_jobs SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), pj.id);
dbh.close();
const r7 = await fetch(BASE + pj.share.url);
ok(r7.status === 404, "到期后直链 404");
const after = (await call("GET", `/jobs/${pj.id}`)).data;
ok(after.status === "expired" && after.share.expired, "记录保留为 expired(已自动清除)");
ok(!fs.existsSync(path.join(DATA, "shares", `${pj.id}.zip`)), "服务器上的压缩包已删除");

console.log("# 8. 压缩包直链下载(不依赖外网:校验与 SSRF 失败路径)");
let fr = await call("POST", "/jobs/archive/fetch", { url: "" });
ok(fr.status === 400, "空链接 400");
fr = await call("POST", "/jobs/archive/fetch", { url: "http://127.0.0.1/a.zip", password: "x".repeat(200) });
ok(fr.status === 400, "密码无效 400");
fr = await call("POST", "/jobs/archive/fetch", { url: "http://127.0.0.1/a.zip", album: "no-such-album" });
ok(fr.status >= 400 && fr.status < 500, "目标相册不存在被拒绝");
fr = await call("POST", "/jobs/archive/fetch", { url: "http://10.0.0.1/a.zip" });
ok(fr.status === 200 && ["downloading", "failed"].includes(fr.data?.status) && fr.data.params.source === "url", "内网链接:任务登记成功(source=url)");
const fj = await waitJob(fr.data.id);
ok(fj.status === "failed" && /内网/.test(fj.error ?? ""), "内网地址下载失败并给出原因");
ok(!fs.existsSync(path.join(DATA, "jobs", fj.id)), "失败后任务目录已清理");

for (const x of (await call("GET", "/shares")).data.items) await call("DELETE", `/shares/${x.id}`);
console.log(failed ? `\n✗ ${failed} 项失败` : "\n✓ 压缩包上传/打包分享 全部通过");
process.exit(failed ? 1 : 0);
