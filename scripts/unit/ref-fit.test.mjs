// SPDX-License-Identifier: MIT
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import sharp from "sharp";
import { fitRef, FULL_EDGE, HD_EDGE } from "../../src/server/imagegen/fit.ts";

const MB = 1024 * 1024;
const noise = (width, height, channels = 3) => sharp(randomBytes(width * height * channels), { raw: { width, height, channels } });
const size = async (b) => { const m = await sharp(b).metadata(); return [m.width, m.height]; };

test("未超过上限:保留原分辨率", async () => {
  const src = await noise(2400, 1200).jpeg({ quality: 70 }).toBuffer();
  const r = await fitRef(src, src.length, 20 * MB);
  assert.equal(r.hd, false);
  assert.deepEqual(await size(r.data), [2400, 1200]);
});

test("超过上限:转为高清预览且不超过上限", async () => {
  const src = await noise(3000, 2000).png().toBuffer();
  const r = await fitRef(src, src.length, 1 * MB);
  assert.equal(r.hd, true);
  assert.ok(r.data.length <= MB);
  assert.ok(Math.max(...(await size(r.data))) <= HD_EDGE);
});

test("体积小但尺寸过大:同样转为高清预览", async () => {
  const src = await sharp({ create: { width: FULL_EDGE + 100, height: 200, channels: 3, background: "#888" } }).png().toBuffer();
  const r = await fitRef(src, src.length, 4 * MB);
  assert.equal(r.hd, true);
  assert.equal((await size(r.data))[0], HD_EDGE);
});

test("透明图超限后保留透明通道;元数据与方向被归一", async () => {
  const src = await noise(1600, 1600, 4).png().toBuffer();
  const r = await fitRef(src, src.length, 0.5 * MB);
  assert.ok(r.data.length <= 0.5 * MB);
  assert.equal((await sharp(r.data).metadata()).hasAlpha, true);
  const rotated = await noise(300, 200).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const o = await fitRef(rotated, rotated.length, 4 * MB);
  assert.deepEqual(await size(o.data), [200, 300]);
  assert.equal((await sharp(o.data).metadata()).exif, undefined);
});
