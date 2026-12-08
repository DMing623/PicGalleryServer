// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import sharp from "sharp";
import { isGifHeader, normalizeFrameDelay, probeGifFile } from "../../src/server/media/gif.ts";
import { normalizeApngDelay, probeApngFile, renderApngFrames } from "../../src/server/media/apng.ts";

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pgs-anim-"));
test.after(() => fs.rm(tmp, { recursive: true, force: true }));

/* ---------- 构造素材 ---------- */

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "latin1");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
function rgbaIdat(w, h, [r, g, b, a]) {
  const row = Buffer.alloc(1 + w * 4);
  for (let x = 0; x < w; x++) row.set([r, g, b, a], 1 + x * 4);
  return zlib.deflateSync(Buffer.concat(Array.from({ length: h }, () => row)));
}
function fctl(seq, w, h, x, y, delayNum, delayDen, dispose, blend) {
  const b = Buffer.alloc(26);
  b.writeUInt32BE(seq, 0);
  b.writeUInt32BE(w, 4);
  b.writeUInt32BE(h, 8);
  b.writeUInt32BE(x, 12);
  b.writeUInt32BE(y, 16);
  b.writeUInt16BE(delayNum, 20);
  b.writeUInt16BE(delayDen, 22);
  b[24] = dispose;
  b[25] = blend;
  return chunk("fcTL", b);
}
function fdat(seq, data) {
  const s = Buffer.alloc(4);
  s.writeUInt32BE(seq, 0);
  return chunk("fdAT", Buffer.concat([s, data]));
}
/** 4×4:帧0 红色整图(IDAT,200ms,dispose NONE);帧1 蓝色 2×2 @(1,1)(OVER,500ms,dispose BACKGROUND);帧2 绿色 2×2 @(0,0)(SOURCE,0 延迟) */
function makeApng({ withDefaultAsFrame = true } = {}) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(4, 0);
  ihdr.writeUInt32BE(4, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const actl = Buffer.alloc(8);
  actl.writeUInt32BE(withDefaultAsFrame ? 3 : 2, 0);
  actl.writeUInt32BE(0, 4);
  const parts = [sig, chunk("IHDR", ihdr), chunk("acTL", actl)];
  let seq = 0;
  if (withDefaultAsFrame) {
    parts.push(fctl(seq++, 4, 4, 0, 0, 20, 100, 0, 0), chunk("IDAT", rgbaIdat(4, 4, [255, 0, 0, 255])));
  } else {
    parts.push(chunk("IDAT", rgbaIdat(4, 4, [9, 9, 9, 255])));
    parts.push(fctl(seq++, 4, 4, 0, 0, 20, 100, 0, 0), fdat(seq++, rgbaIdat(4, 4, [255, 0, 0, 255])));
  }
  parts.push(fctl(seq++, 2, 2, 1, 1, 1, 2, 1, 1), fdat(seq++, rgbaIdat(2, 2, [0, 0, 255, 255])));
  parts.push(fctl(seq++, 2, 2, 0, 0, 0, 0, 0, 0), fdat(seq++, rgbaIdat(2, 2, [0, 255, 0, 255])));
  parts.push(chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}

const decode = async (png) => (await sharp(png).toColourspace("srgb").ensureAlpha().raw({ depth: "uchar" }).toBuffer());
const px = (data, w, frame, x, y) => Array.from(data.subarray((frame * w * w + y * w + x) * 4, (frame * w * w + y * w + x) * 4 + 4));

/* ---------- GIF ---------- */

test("GIF:帧数 / 延迟 / 循环次数 / 尺寸", async () => {
  const w = 8;
  const h = 6;
  const frames = Buffer.concat([0, 80, 160].map((v) => Buffer.alloc(w * h * 3, v)));
  const buf = await sharp(frames, { raw: { width: w, height: h * 3, channels: 3, pageHeight: h } })
    .gif({ delay: [120, 200, 50], loop: 3 })
    .toBuffer();
  const file = path.join(tmp, "a.gif");
  await fs.writeFile(file, buf);
  assert.equal(isGifHeader(buf), true);
  const info = await probeGifFile(file);
  assert.equal(info.isGif, true);
  assert.equal(info.valid, true);
  assert.equal(info.animated, true);
  assert.equal(info.pages, 3);
  assert.equal(info.width, w);
  assert.equal(info.height, h);
  assert.equal(info.complete, true);
  assert.equal(info.loop, 3);
  assert.deepEqual(info.delays, [120, 200, 50]);
});

test("GIF:单帧不算动图;截断文件按已完整帧处理;非 GIF 返回 isGif=false", async () => {
  const one = await sharp({ create: { width: 5, height: 5, channels: 3, background: "#f00" } }).gif().toBuffer();
  const f1 = path.join(tmp, "one.gif");
  await fs.writeFile(f1, one);
  const i1 = await probeGifFile(f1);
  assert.equal(i1.valid, true);
  assert.equal(i1.animated, false);
  assert.equal(i1.pages, 1);

  const w = 16;
  const h = 16;
  const frames = Buffer.concat([0, 90, 180, 250].map((v) => Buffer.alloc(w * h * 3, v)));
  const full = await sharp(frames, { raw: { width: w, height: h * 4, channels: 3, pageHeight: h } }).gif({ delay: 100 }).toBuffer();
  const f2 = path.join(tmp, "cut.gif");
  await fs.writeFile(f2, full.subarray(0, full.length - 20));
  const i2 = await probeGifFile(f2);
  assert.equal(i2.isGif, true);
  assert.equal(i2.complete, false);
  assert.ok(i2.pages >= 1 && i2.pages < 4);

  const f3 = path.join(tmp, "x.png");
  await fs.writeFile(f3, await sharp({ create: { width: 2, height: 2, channels: 3, background: "#000" } }).png().toBuffer());
  assert.equal((await probeGifFile(f3)).isGif, false);
});

test("GIF 延迟规整:≤10ms 按 100ms", () => {
  assert.equal(normalizeFrameDelay(0), 100);
  assert.equal(normalizeFrameDelay(10), 100);
  assert.equal(normalizeFrameDelay(20), 20);
});

/* ---------- APNG ---------- */

test("APNG:识别帧数 / 延迟 / 区域,默认图像参与动画", async () => {
  const file = path.join(tmp, "a.png");
  await fs.writeFile(file, makeApng());
  const info = await probeApngFile(file);
  assert.equal(info.isApng, true);
  assert.equal(info.valid, true);
  assert.equal(info.animated, true);
  assert.equal(info.pages, 3);
  assert.equal(info.loop, 0);
  assert.deepEqual(info.delays, [200, 500, 100]); // 第 3 帧延迟 0 → 100ms
  assert.equal(info.hasAlpha, true);
  assert.deepEqual([info.frames[1].x, info.frames[1].y, info.frames[1].width, info.frames[1].height], [1, 1, 2, 2]);
});

test("APNG:默认图像不参与动画时只数 fcTL 帧", async () => {
  const file = path.join(tmp, "b.png");
  await fs.writeFile(file, makeApng({ withDefaultAsFrame: false }));
  const info = await probeApngFile(file);
  assert.equal(info.valid, true);
  assert.equal(info.pages, 3);
  assert.equal(info.frames[0].data.length, 1);
});

test("APNG:静态 PNG / 非 PNG 不是动图", async () => {
  const f1 = path.join(tmp, "s.png");
  await fs.writeFile(f1, await sharp({ create: { width: 3, height: 3, channels: 4, background: "#0f0" } }).png().toBuffer());
  const i1 = await probeApngFile(f1);
  assert.equal(i1.isPng, true);
  assert.equal(i1.isApng, false);
  assert.equal(i1.animated, false);
  const f2 = path.join(tmp, "n.gif");
  await fs.writeFile(f2, await sharp({ create: { width: 3, height: 3, channels: 3, background: "#0f0" } }).gif().toBuffer());
  assert.equal((await probeApngFile(f2)).isPng, false);
});

test("APNG:逐帧合成(blend OVER / dispose BACKGROUND / SOURCE)", async () => {
  const file = path.join(tmp, "a.png");
  await fs.writeFile(file, makeApng());
  const info = await probeApngFile(file);
  const r = await renderApngFrames(file, info, decode);
  assert.equal(r.pages, 3);
  assert.equal(r.data.length, 4 * 4 * 4 * 3);
  // 帧0:全红
  assert.deepEqual(px(r.data, 4, 0, 3, 3), [255, 0, 0, 255]);
  // 帧1:(1,1)-(2,2) 蓝色覆盖红色,其余仍为红
  assert.deepEqual(px(r.data, 4, 1, 1, 1), [0, 0, 255, 255]);
  assert.deepEqual(px(r.data, 4, 1, 0, 0), [255, 0, 0, 255]);
  // 帧2:上一帧 dispose=BACKGROUND → 蓝色区域清成透明;本帧 (0,0)-(1,1) 绿色 SOURCE
  assert.deepEqual(px(r.data, 4, 2, 0, 0), [0, 255, 0, 255]);
  assert.deepEqual(px(r.data, 4, 2, 2, 2), [0, 0, 0, 0]);
  assert.deepEqual(px(r.data, 4, 2, 3, 3), [255, 0, 0, 255]);
});

test("APNG 延迟换算", () => {
  assert.equal(normalizeApngDelay(1, 2), 500);
  assert.equal(normalizeApngDelay(0, 0), 100);
  assert.equal(normalizeApngDelay(3, 0), 30); // den=0 视为 100(3/100 秒)
});
