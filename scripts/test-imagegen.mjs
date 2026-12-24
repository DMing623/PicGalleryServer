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
  r = await admin.put("/imagegen/config", { baseUrl: "http://127.0.0.2:9/v1" });
  s.eq(r.data?.hasKey, false, "更换服务器地址后旧 Key 被清除");
} catch (e) {
  s.ok(false, "测试异常", e.stack);
} finally {
  mock.close();
}
process.exit(s.summary() ? 0 : 1);
