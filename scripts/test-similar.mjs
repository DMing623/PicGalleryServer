#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * 「找相似」端到端:对运行中的服务(默认 http://127.0.0.1:3000,admin 账号)上传一张合成「照片」、
 * 它的几种变体(缩放 / 重新压缩 / 调亮 / 轻微噪声 / 镜头裁边)与若干无关图片,等待后台索引器补算指纹,
 * 然后检验:变体全部命中且排在无关图前面、分页、游客可见性过滤、非图片 / 不存在的 id 的错误码。
 *
 *   BASE=http://127.0.0.1:3111 ADMIN_PASSWORD=xxx node scripts/test-similar.mjs
 */
import sharp from "sharp";
import { Client, createSuite, waitFor, waitProcessed } from "./lib/harness.mjs";

const s = createSuite("similar");
const BASE = process.env.BASE || "http://127.0.0.1:3000";
const admin = new Client(BASE, { user: "admin", password: process.env.ADMIN_PASSWORD || "admin123456" });
const anon = new Client(BASE);

/** 合成「照片」:渐变背景 + 几个色块 + 圆(seed 决定内容) */
function scene(seed, w = 640, h = 480) {
  let r = seed * 7919 + 13;
  const rnd = () => ((r = (r * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const c = () => `rgb(${Math.floor(rnd() * 255)},${Math.floor(rnd() * 255)},${Math.floor(rnd() * 255)})`;
  const shapes = Array.from({ length: 7 }, () => (rnd() > 0.5 ? `<rect x="${rnd() * w * 0.7}" y="${rnd() * h * 0.7}" width="${60 + rnd() * 220}" height="${50 + rnd() * 180}" fill="${c()}"/>` : `<circle cx="${rnd() * w}" cy="${rnd() * h}" r="${30 + rnd() * 120}" fill="${c()}"/>`)).join("");
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${c()}"/><stop offset="1" stop-color="${c()}"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/>${shapes}</svg>`);
}
const jpg = (buf, q = 88) => sharp(buf).jpeg({ quality: q }).toBuffer();

const base = await sharp(scene(1)).png().toBuffer();
const variants = {
  small: await sharp(base).resize(320, 240).jpeg({ quality: 70 }).toBuffer(),
  bright: await sharp(base).modulate({ brightness: 1.12 }).jpeg().toBuffer(),
  recomp: await jpg(base, 35),
  blur: await sharp(base).blur(1.2).jpeg().toBuffer(),
};
const unrelated = [];
for (let i = 2; i < 9; i++) unrelated.push(await jpg(scene(i)));

s.section("上传");
const names = { src: "sim-src.jpg", ...Object.fromEntries(Object.keys(variants).map((k) => [k, `sim-${k}.jpg`])) };
const ids = {};
async function up(name, data) {
  const r = await admin.upload({}, [{ name, data, filename: `${Date.now()}-${name}` }]);
  const it = r.data?.results?.[0];
  s.ok(!!it?.id, `上传 ${name}`, JSON.stringify(r.json)?.slice(0, 200));
  return it?.id;
}
ids.src = await up(names.src, await jpg(base));
for (const [k, d] of Object.entries(variants)) ids[k] = await up(names[k], d);
const unIds = [];
for (let i = 0; i < unrelated.length; i++) unIds.push(await up(`sim-un${i}.jpg`, unrelated[i]));
const all = [...Object.values(ids), ...unIds].filter(Boolean);
await waitProcessed(admin, all);

s.section("相似搜索(等待后台索引器补算指纹)");
let res;
await waitFor(
  async () => {
    res = await admin.get(`/media/${ids.src}/similar?size=6`);
    const hit = new Set((res.data?.items ?? []).map((x) => x.id));
    return res.status === 200 && Object.keys(variants).every((k) => hit.has(ids[k]));
  },
  { timeout: 120_000, interval: 3000, what: "变体全部出现在相似结果里" },
);
s.eq(res.status, 200, "GET /media/:id/similar → 200");
const ranked = res.data.items.map((x) => x.id);
for (const k of Object.keys(variants)) s.ok(ranked.includes(ids[k]), `变体 ${k} 命中`);
s.ok(!ranked.includes(ids.src), "结果不包含自己");
s.ok(unIds.every((id) => !ranked.includes(id)), "无关图片不在结果里");
s.ok(res.data.items.every((x, i, a) => i === 0 || x.similarity <= a[i - 1].similarity), "按相似度降序");
s.ok(["memory", "stream"].includes(res.data.state.tier), `tier=${res.data.state.tier}`);
s.ok(res.data.items[0].thumbUrl && res.data.items[0].similarity >= 70, "条目带 thumbUrl 与相似度");

s.section("分页");
const p1 = await admin.get(`/media/${ids.src}/similar?size=6&page=1`);
const p2 = await admin.get(`/media/${ids.src}/similar?size=6&page=2`);
s.eq(p1.data.size, 6, "size=6");
s.ok(p1.data.total >= 4 && p1.data.pages === Math.ceil(p1.data.total / 6), "total/pages 一致");
s.eq(p2.data.page, 1, "页码越界时回落到最后一页");
const tiny = await admin.get(`/media/${ids.src}/similar?size=6`);
s.ok(tiny.data.items.length <= 6, "每页不超过 size");

s.section("可见性与错误");
const g = await anon.get(`/media/${ids.src}/similar`);
s.ok([404, 403].includes(g.status), `游客访问未公开图片的相似搜索被拒绝(${g.status})`);
const nf = await admin.get(`/media/zzzzzzzzzzzz/similar`);
s.eq(nf.status, 404, "不存在的 id → 404");

s.section("相册间对比");
const mk = async (name, visibility) => (await admin.post("/albums", { name: `${name}-${Date.now()}`, visibility })).data.code;
const loose = await mk("cmp-loose", "public");
const series = await mk("cmp-series", "public");
const secret = await mk("cmp-secret", "private");
const art = await sharp(scene(41, 1200, 900)).png().toBuffer();
// 「差分」:同一张图上改一小块(约 4% 面积),指纹几乎一致,但不能当重复删掉
const diff = await sharp(art).composite([{ input: Buffer.from('<svg width="240" height="180" xmlns="http://www.w3.org/2000/svg"><rect width="240" height="180" rx="40" fill="#101010"/><circle cx="120" cy="90" r="60" fill="#fafafa"/></svg>'), left: 480, top: 360 }]).jpeg({ quality: 92 }).toBuffer();
const put = async (album, name, data) => (await admin.upload({ album }, [{ name, data, filename: `${Date.now()}-${name}` }])).data?.results?.[0]?.id;
const low = await put(loose, "low.jpg", await sharp(art).resize(600, 450).jpeg({ quality: 70 }).toBuffer());
const variant = await put(loose, "variant.jpg", diff);
const other = await put(loose, "other.jpg", await jpg(scene(77)));
const orig = await put(series, "orig.png", art);
const hidden = await put(secret, "hidden.jpg", await sharp(art).resize(500, 375).jpeg().toBuffer());
await waitProcessed(admin, [low, variant, other, orig, hidden]);
const cmp = await admin.get(`/similar/compare?a=${loose}&b=${series}`);
s.eq(cmp.status, 200, "GET /similar/compare → 200");
s.ok(cmp.data.redundantIds.includes(low), "低分辨率版本列入可删除", JSON.stringify(cmp.data.summary));
s.ok(!cmp.data.redundantIds.includes(variant), "差分图不列入可删除", JSON.stringify(cmp.data.groups?.[0]?.pairs));
s.ok(!cmp.data.redundantIds.includes(other) && !cmp.data.redundantIds.includes(orig), "无关图 / B 中原图不列入");
const rev = await admin.get(`/similar/compare?a=${series}&b=${loose}`);
s.ok(!rev.data.redundantIds.includes(orig), "反向对比:高清原图不会被建议删除");
const filed = await admin.get(`/similar/compare?a=${loose}&b=${series}&file=1`);
s.ok(!!filed.data.file?.url && !filed.data.groups, "file=1 只回摘要与下载地址");
const dl = await admin.get(filed.data.file.url.replace("/api/v1", ""));
s.eq(dl.status, 200, "下载对比报告 → 200");
s.eq((await admin.get(`/similar/compare?a=${loose}&b=${loose}`)).status, 400, "同一相册 → 400");
s.ok([401, 403].includes((await anon.get(`/similar/compare?a=${loose}&b=${series}`)).status), "游客不可用");
const vname = `cmpv${Date.now() % 1e8}`;
await admin.post("/users", { username: vname, password: "Cmp-viewer-12345", role: "viewer" });
const viewer = new Client(BASE, { user: vname, password: "Cmp-viewer-12345" });
const vr = await viewer.get(`/similar/compare?a=${loose}&b=${secret}`);
const canPrivate = (await viewer.get("/auth/me")).data?.perms?.includes("browse.private");
s.eq(vr.status, canPrivate ? 200 : 404, "不可见相册按不存在处理");
s.eq((await viewer.get(filed.data.file.url.replace("/api/v1", ""))).status, 404, "他人的报告读不到");

process.exit(s.summary() ? 0 : 1);
