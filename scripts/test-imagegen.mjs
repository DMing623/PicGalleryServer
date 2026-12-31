#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * 生图工作台端到端测试:进程内起一个 OpenAI 兼容的 mock 接口,验证配置 / 模型列表 / 文生图 / 图生图 /
 * 相册抽图批量 / 并发 / 取消 / 重试 / 删除。环境变量:BASE、ADMIN_PASSWORD、DATA_DIR。
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import sharp from "sharp";
import { Client, createSuite, sleep, waitFor } from "./lib/harness.mjs";

import { randomBytes } from "node:crypto";

const s = createSuite("imagegen");
const BASE = process.env.BASE || "http://127.0.0.1:3000";
const admin = new Client(BASE, { user: "admin", password: process.env.ADMIN_PASSWORD || "admin123456" });
const anon = new Client(BASE);

const png = (i = 0) => sharp({ create: { width: 64, height: 48, channels: 3, background: { r: (i * 53) % 255, g: 120, b: 200 } } }).png().toBuffer();

/* ---------- mock ---------- */
const calls = [];
let inflight = 0;
let peak = 0;
let seq = 0;
let failOn = true;
const mock = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks).toString("latin1");
  const send = (status, data) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(data));
  };
  if (req.url === "/v1/models") return send(200, { data: [{ id: "gpt-text" }, { id: "gpt-image-mock" }] });
  if (req.url.startsWith("/files/")) {
    res.writeHead(200, { "content-type": "image/png" });
    return res.end(await png(++seq));
  }
  calls.push({ url: req.url, auth: req.headers.authorization, type: req.headers["content-type"], body });
  peak = Math.max(peak, ++inflight);
  if (req.headers.authorization === "Bearer sk-empty-0000") {
    inflight--;
    return send(402, { error: { message: "insufficient_quota: 余额不足" } });
  }
  await sleep(body.includes("SLOW") ? 5000 : 250);
  inflight--;
  if (body.includes("FAILME") && failOn) return send(400, { error: { message: "mock rejected sk-test-secret-1234" } });
  if (body.includes("BYURL")) return send(200, { data: [{ url: `http://127.0.0.1:${mock.address().port}/files/a.png` }] });
  send(200, { data: [{ b64_json: (await png(++seq)).toString("base64") }] });
});
await new Promise((r) => mock.listen(0, "127.0.0.1", r));
const mockBase = `http://127.0.0.1:${mock.address().port}`;

const tasks = async () => (await admin.get("/imagegen/tasks")).data.tasks;
const create = (body) => admin.post("/imagegen/tasks", { model: "gpt-image-mock", ...body });
const finished = (id) => waitFor(async () => (await tasks()).find((t) => t.id === id && t.status !== "running"), { what: "生图任务结束", interval: 200 });
const mediaOf = async (album) => (await admin.get(`/media?album=${album}&limit=200`)).data.items;

try {
  s.section("权限与配置");
  s.ok([401, 403].includes((await anon.get("/imagegen/config")).status), "游客不可读取配置");
  s.ok([401, 403].includes((await anon.post("/imagegen/tasks", { prompt: "x" })).status), "游客不可创建任务");
  s.eq((await admin.put("/imagegen/config", { baseUrl: "ftp://x" })).status, 400, "只接受 http/https");
  let r = await admin.put("/imagegen/config", { baseUrl: mockBase, apiKey: "sk-test-secret-1234" });
  s.eq(r.data?.baseUrl, `${mockBase}/v1`, "无路径时自动补 /v1");
  s.ok(r.data?.hasKey && !r.buf.toString().includes("sk-test-secret"), "接口不回传 API Key 明文");
  r = await admin.post("/imagegen/models", {});
  s.eq(r.data?.models?.[0], "gpt-image-mock", "模型列表:生图模型排在前面");

  s.section("文生图");
  r = await create({ prompt: "a red fox", size: "1024x1024", quality: "high" });
  s.eq(r.status, 200, "创建任务");
  let t = await finished(r.data.id);
  s.eq(t.status, "done", "任务完成");
  s.eq(t.items[0].results.length, 1, "返回 1 张图");
  const call = calls.at(-1);
  s.eq(call.url, "/v1/images/generations", "走 generations 接口");
  s.eq(call.auth, "Bearer sk-test-secret-1234", "携带 API Key");
  s.ok(JSON.parse(call.body).size === "1024x1024" && JSON.parse(call.body).quality === "high", "参数透传");
  s.ok((await mediaOf("_unsorted")).some((m) => m.id === t.items[0].results[0]), "默认存入未归类");

  s.section("图生图");
  const form = new FormData();
  form.append("file", new Blob([await png(9)]), "ref.png");
  r = await admin.req("POST", "/imagegen/refs", { form });
  const up = r.data?.refs?.[0];
  s.ok(up?.ref.startsWith("u:"), "本地上传参考图");
  s.eq((await admin.get(`/imagegen/refs/${up.ref.slice(2)}`)).status, 200, "上传参考图可预览");
  r = await create({ prompt: "edit it", fixedRefs: [up, { ref: `m:${t.items[0].results[0]}`, name: "prev" }] });
  t = await finished(r.data.id);
  s.eq(t.status, "done", "图生图完成");
  s.eq(calls.at(-1).url, "/v1/images/edits", "走 edits 接口");
  s.eq((calls.at(-1).body.match(/name="image\[\]"/g) || []).length, 2, "多参考图以 image[] 提交");

  s.section("参考图大小上限与随记录保留");
  {
    s.eq((await admin.get("/imagegen/config")).data?.refMaxMB, 4, "参考图上限默认 4MB");
    s.eq((await admin.put("/imagegen/config", { refMaxMB: 99 })).status, 400, "超出范围的上限被拒绝");
    s.eq((await admin.put("/imagegen/config", { refMaxMB: 0.5 })).data?.refMaxMB, 0.5, "可手动设置上限");
    const big = await sharp(randomBytes(1200 * 900 * 3), { raw: { width: 1200, height: 900, channels: 3 } }).png().toBuffer();
    const f = new FormData();
    f.append("file", new Blob([big]), "big.png");
    f.append("file", new Blob([await png(11)]), "small.png");
    const refs = (await admin.req("POST", "/imagegen/refs", { form: f })).data?.refs ?? [];
    s.ok(refs[0]?.hd === true && refs[1]?.hd === false, "超限的转高清预览,未超限的保留原分辨率", JSON.stringify(refs));
    const rid = refs[0].ref.slice(2);
    const full = await admin.get(`/imagegen/refs/${rid}?full=1`);
    s.ok(full.buf.length <= 512 * 1024, "实际发送的参考图不超过上限", String(full.buf.length));
    const thumb = await admin.get(`/imagegen/refs/${rid}`);
    s.ok((await sharp(thumb.buf).metadata()).width <= 480, "默认返回缩略图");
    await admin.put("/imagegen/config", { refMaxMB: 4 });
    const first = await finished((await create({ prompt: "keep", fixedRefs: [refs[0]] })).data.id);
    for (let i = 0; i < 5; i++) await finished((await create({ prompt: `fill ${i}` })).data.id);
    s.eq((await admin.get(`/imagegen/refs/${rid}`)).status, 200, "记录还在时参考图保留");
    await finished((await create({ prompt: "evict" })).data.id);
    s.ok(!(await tasks()).some((x) => x.id === first.id), "超出历史条数的记录被淘汰");
    await waitFor(async () => (await admin.get(`/imagegen/refs/${rid}`)).status === 404, { what: "参考图清除", interval: 100, timeout: 5000 });
    s.eq((await admin.get(`/imagegen/refs/${rid}?full=1`)).status, 404, "淘汰记录的参考图与缩略图一起清除");
  }

  s.section("相册抽图批量");
  const src = (await admin.post("/albums", { name: "ig-src" })).data.code;
  const dst = (await admin.post("/albums", { name: "ig-dst" })).data.code;
  await admin.upload({ album: src }, await Promise.all([1, 2, 3].map(async (i) => ({ name: `r${i}.png`, data: await png(i + 20) }))));
  peak = 0;
  const before = calls.length;
  r = await create({ prompt: "batch", poolAlbum: src, perRound: 2, rounds: 4, concurrency: 2, targetAlbum: dst });
  t = await finished(r.data.id);
  s.eq(t.items.filter((i) => i.status === "done").length, 4, "4 批全部完成");
  s.ok(t.items.every((i) => i.refs.length === 2 && new Set(i.refs).size === 2), "每批抽 2 张且不重复");
  s.eq(new Set(t.items.flatMap((i) => i.refs)).size, 3, "相册里的图都被用到");
  s.eq(peak, 2, "并发数受控");
  s.eq(calls.length - before, 4, "请求 4 次");
  s.eq((await mediaOf(dst)).length, 4, "结果存入指定相册");

  s.section("URL 结果 / 失败重试 / 取消 / 删除");
  r = await create({ prompt: "BYURL" });
  s.eq((await finished(r.data.id)).status, "done", "url 形式的结果可下载入库");
  r = await create({ prompt: "FAILME" });
  t = await finished(r.data.id);
  s.eq(t.status, "failed", "接口报错 → 任务失败");
  s.ok(/mock rejected \*\*\*/.test(t.items[0].error), "错误信息已脱敏", t.items[0].error);
  failOn = false;
  await admin.post(`/imagegen/tasks/${t.id}/retry`);
  s.eq((await finished(t.id)).status, "done", "重试成功");
  r = await create({ prompt: "SLOW", rounds: 3, concurrency: 1 });
  s.eq((await admin.del(`/imagegen/tasks/${r.data.id}`)).status, 409, "进行中不可删除");
  await sleep(300);
  await admin.post(`/imagegen/tasks/${r.data.id}/cancel`);
  t = await finished(r.data.id);
  s.ok(t.status === "canceled" && t.items.every((i) => i.status === "canceled"), "取消后全部停止");
  s.eq((await admin.del(`/imagegen/tasks/${t.id}`)).status, 200, "删除任务记录");
  s.ok(!(await tasks()).some((x) => x.id === t.id), "列表中已移除");
  if (process.env.DATA_DIR) {
    await sleep(300);
    s.ok(fs.existsSync(path.join(process.env.DATA_DIR, "imagegen/tasks.json")), "任务记录已落盘");
  }
  s.section("文件名 / 多配置 / 备选 / 目标数 / 批量不写历史 / 历史上限");
  const mine = (await mediaOf("_unsorted")).find((m) => m.filename.startsWith("gpt-image-mock_"));
  s.ok(/^gpt-image-mock_\d{14}_[0-9a-f]{6}\.png$/.test(mine?.filename ?? ""), "文件名含模型名:模型_时间戳_随机串.扩展名", mine?.filename);
  r = await admin.post("/imagegen/profiles", { name: "无额度", baseUrl: mockBase, apiKey: "sk-empty-0000", models: "m-empty, m-empty-2" });
  s.eq(r.data?.profiles?.length, 2, "新增第二个配置");
  const prof2 = r.data.profiles.find((p) => p.name === "无额度");
  s.eq(prof2?.models?.length, 2, "配置可填写多个模型名");
  s.ok(!r.buf.toString().includes("sk-empty-0000"), "配置接口不回传 Key 明文");
  const prof1 = r.data.profiles.find((p) => p.id !== prof2.id);
  r = await admin.post("/imagegen/models/all", {});
  s.ok(r.data?.groups?.length === 2 && r.data.groups.find((g) => g.profileId === prof2.id)?.source === "manual" && r.data.groups.find((g) => g.profileId === prof1.id)?.source === "remote", "统一模型列表:手填的直接列出,没填的向接口请求");
  // 目标数:最多 10 批,累计 3 张即停
  failOn = false;
  let b0 = calls.length;
  r = await create({ prompt: "target", batch: true, rounds: 10, concurrency: 2, n: 1, targetCount: 3, profileId: prof1.id });
  t = await finished(r.data.id);
  s.eq(t.status, "done", "目标数任务完成");
  s.eq(t.items.flatMap((i) => i.results).length, 3, "达到目标数 3 张即停止");
  s.eq(calls.length - b0, 3, "没有多发请求");
  // 备选:主配置 402(无额度) → 顺序调用下一个配置
  b0 = calls.length;
  r = await create({ prompt: "fallback", batch: true, rounds: 3, concurrency: 1, profileId: prof2.id, fallbackIds: [prof1.id], model: "m-empty" });
  t = await finished(r.data.id);
  s.eq(t.status, "done", "主配置无额度时自动用备选配置完成");
  s.ok(t.items.every((i) => i.status === "done" && /gpt-image-mock|m-empty/.test(i.via ?? "")), "记录实际使用的配置", JSON.stringify(t.items.map((i) => i.via)));
  s.eq(calls.length - b0, 4, "无额度的配置只试一次(1 次 402)后被跳过,3 批都由备选完成(3 次)");
  r = await create({ prompt: "noback", batch: true, profileId: prof2.id, model: "m-empty" });
  t = await finished(r.data.id);
  s.eq(t.status, "failed", "没有备选时无额度 → 失败");
  if (process.env.DATA_DIR) {
    await sleep(300);
    const saved = JSON.parse(fs.readFileSync(path.join(process.env.DATA_DIR, "imagegen/tasks.json"), "utf8"));
    s.ok(saved.length > 0 && saved.every((x) => !x.params.batch), "批量任务不写入历史文件");
  }
  for (let i = 0; i < 8; i++) {
    r = await create({ prompt: `hist ${i}`, profileId: prof1.id });
    await finished(r.data.id);
  }
  s.ok((await tasks()).filter((x) => !x.params.batch).length <= 6, "历史只保留最近一次 + 之前 5 次,更早的自动删除");
  r = await admin.del(`/imagegen/profiles/${prof2.id}`);
  s.eq(r.data?.profiles?.length, 1, "删除配置");
  await admin.put("/imagegen/config", { activeId: prof1.id });

  r = await admin.put("/imagegen/config", { baseUrl: "http://127.0.0.2:9/v1" });
  s.eq(r.data?.hasKey, false, "更换服务器地址后旧 Key 被清除");

  /* ---------- 多账户隔离 / 权限收回 / 上传目录清理回归 ---------- */
  s.section("多账户隔离");
  const sfx = Date.now().toString(36);
  const ALL = ["viewer", "uploader", "editor", "curator", "manager", "admin"];
  const mkUser = async (name) => {
    const r = await admin.post("/users", { username: name, password: "password-" + name, role: "manager" });
    s.eq(r.status, 201, `创建账户 ${name}`);
    return admin.login(name, "password-" + name);
  };
  const ua = await mkUser("iga_" + sfx);
  const ub = await mkUser("igb_" + sfx);
  s.eq((await ua.get("/imagegen/config")).status, 403, "默认无 imagegen 权限的称号 → 403");
  const origMatrix = (await admin.get("/permissions")).data.matrix;
  s.eq((await admin.put("/permissions", { matrix: { imagegen: ["manager", "admin"] } })).status, 200, "管理员把生图授予 manager");
  s.eq((await ua.get("/imagegen/config")).status, 200, "授权后账户 A 可用");
  await ua.put("/imagegen/config", { baseUrl: mockBase, apiKey: "sk-user-a-1111" });
  s.eq((await ub.get("/imagegen/config")).data?.hasKey, false, "账户 B 看不到账户 A 的接口配置/Key");
  s.eq((await ub.get("/imagegen/config")).data?.baseUrl ?? "", "", "账户 B 看不到账户 A 的接口地址");
  await ub.put("/imagegen/config", { baseUrl: mockBase, apiKey: "sk-user-b-2222" });

  // 上传目录回归:新账户首次上传不能因清理而失败;并发上传都成功
  const upl = async (c, i) => {
    const f = new FormData();
    f.append("file", new Blob([await png(i)]), `a${i}.png`);
    return c.req("POST", "/imagegen/refs", { form: f });
  };
  const ups = await Promise.all([1, 2, 3].map((i) => upl(ua, 40 + i)));
  s.ok(ups.every((r) => r.status === 200 && r.data?.refs?.[0]?.ref), "新账户并发上传参考图均成功(清理不会删掉刚建的上传目录)", ups.map((r) => r.status).join());
  const aRef = ups[0].data.refs[0];
  s.eq((await ua.get(`/imagegen/refs/${aRef.ref.slice(2)}`)).status, 200, "A 可预览自己的上传参考图");
  s.eq((await ub.get(`/imagegen/refs/${aRef.ref.slice(2)}`)).status, 404, "B 读不到 A 的上传参考图");
  s.ok((await ub.post("/imagegen/tasks", { prompt: "steal", model: "gpt-image-mock", fixedRefs: [aRef], targetAlbum: dst })).status >= 400, "B 不能引用 A 的上传参考图");

  const ta = await ua.post("/imagegen/tasks", { prompt: "from A", model: "gpt-image-mock", fixedRefs: [aRef], targetAlbum: dst });
  s.eq(ta.status, 200, "A 创建图生图任务");
  const tidA = ta.data.id;
  await waitFor(async () => (await ua.get("/imagegen/tasks")).data.tasks.find((t) => t.id === tidA && t.status !== "running"), { what: "A 的任务结束", interval: 200 });
  s.ok(!(await ub.get("/imagegen/tasks")).data.tasks.some((t) => t.id === tidA), "B 的任务列表里没有 A 的任务");
  s.eq((await ub.post(`/imagegen/tasks/${tidA}/cancel`)).status, 404, "B 操作 A 的任务 → 404");
  s.eq((await ub.del(`/imagegen/tasks/${tidA}`)).status, 404, "B 删除 A 的任务 → 404");
  s.ok(!(await admin.get("/imagegen/tasks")).data.tasks.some((t) => t.id === tidA), "管理员的列表也只含自己的任务");
  s.eq((await ua.del(`/imagegen/tasks/${tidA}`)).status, 200, "A 删除自己的任务");
  s.eq((await ua.get(`/imagegen/refs/${aRef.ref.slice(2)}`)).status, 404, "任务删除后其独占的上传参考图立即清除");
  s.eq((await ua.get(`/imagegen/refs/${ups[1].data.refs[0].ref.slice(2)}`)).status, 200, "未被引用的其它上传图暂时保留(定时清理)");

  s.section("权限收回:参考图目录随之不可见");
  const pubDst = (await admin.post("/albums", { name: "ig-pubdst-" + sfx, visibility: "public" })).data.code;
  const priv = (await admin.post("/albums", { name: "ig-private-" + sfx, visibility: "private" })).data.code;
  await admin.upload({ album: priv }, [{ name: "secret.png", data: await png(77) }]);
  const privItem = (await mediaOf(priv))[0];
  s.ok(privItem, "私有相册里有一张图");
  let r2 = await ua.post("/imagegen/tasks", { prompt: "pool", model: "gpt-image-mock", poolAlbum: priv, targetAlbum: pubDst });
  s.eq(r2.status, 200, "有「浏览私有相册」时可抽取私有相册");
  await waitFor(async () => (await ua.get("/imagegen/tasks")).data.tasks.find((t) => t.id === r2.data.id && t.status !== "running"), { what: "任务结束", interval: 200 });
  s.eq((await admin.put("/permissions", { matrix: { imagegen: ["manager", "admin"], "browse.private": ALL.filter((x) => x !== "manager") } })).status, 200, "管理员收回 manager 的「浏览私有相册」");
  r2 = await ua.post("/imagegen/tasks", { prompt: "pool", model: "gpt-image-mock", poolAlbum: priv, targetAlbum: pubDst });
  s.ok(r2.status >= 400 && !/imagegen|保存|目标/.test(r2.buf.toString()), "收回后:私有相册不能再作抽图目录", r2.buf.toString().slice(0, 120));
  r2 = await ua.post("/imagegen/tasks", { prompt: "pool", model: "gpt-image-mock", poolAlbum: "_unsorted", targetAlbum: pubDst });
  s.ok(r2.status === 403 && /未归类/.test(r2.buf.toString()), "收回后:未归类不能作抽图目录");
  r2 = await ua.post("/imagegen/tasks", { prompt: "fixed", model: "gpt-image-mock", fixedRefs: [{ ref: `m:${privItem.id}`, name: "x" }], targetAlbum: pubDst });
  s.ok(r2.status >= 400 && /参考图|相册/.test(r2.buf.toString()) && !/imagegen/.test(r2.buf.toString()), "收回后:私有相册里的图不能作固定参考图", r2.buf.toString().slice(0, 120));
  const tree = (await ua.get("/albums")).data;
  s.ok(!JSON.stringify(tree).includes(priv), "收回后相册树里也看不到私有相册(参考图目录同步不可见)");
  await admin.put("/permissions", { matrix: { "browse.private": origMatrix["browse.private"], imagegen: origMatrix.imagegen } });
} catch (e) {
  s.ok(false, "测试异常", e.stack);
} finally {
  mock.close();
}
process.exit(s.summary() ? 0 : 1);
