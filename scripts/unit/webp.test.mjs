// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isWebpCandidate, parseWebpBuffer, probeWebpFile, salvageWebpFirstFrame } from "../../src/server/media/webp.ts";

function u24le(n) {
  const b = Buffer.alloc(3);
  b[0] = n & 0xff;
  b[1] = (n >>> 8) & 0xff;
  b[2] = (n >>> 16) & 0xff;
  return b;
}

function makeChunk(tag, payload) {
  const pad = payload.length & 1 ? Buffer.from([0]) : Buffer.alloc(0);
  const head = Buffer.alloc(8);
  head.write(tag, 0, 4, "ascii");
  head.writeUInt32LE(payload.length, 4);
  return Buffer.concat([head, payload, pad]);
}

function makeRiffWebp(chunks) {
  const body = Buffer.concat([Buffer.from("WEBP", "ascii"), ...chunks]);
  const head = Buffer.alloc(8);
  head.write("RIFF", 0, 4, "ascii");
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

function makeVp8Static(w, h) {
  const payload = Buffer.alloc(14);
  payload[0] = 0x00; // keyframe
  payload[3] = 0x9d;
  payload[4] = 0x01;
  payload[5] = 0x2a;
  payload.writeUInt16LE(w & 0x3fff, 6);
  payload.writeUInt16LE(h & 0x3fff, 8);
  return makeRiffWebp([makeChunk("VP8 ", payload)]);
}

function makeVp8LStatic(w, h, alpha = true) {
  const payload = Buffer.alloc(8);
  payload[0] = 0x2f;
  const bits = ((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14) | ((alpha ? 1 : 0) << 28);
  payload.writeUInt32LE(bits >>> 0, 1);
  return makeRiffWebp([makeChunk("VP8L", payload)]);
}

function makeAnimWebp(w, h, delays, loop = 0, alpha = true) {
  const vp8x = Buffer.alloc(10);
  vp8x[0] = 0x02 | (alpha ? 0x10 : 0x00);
  u24le(w - 1).copy(vp8x, 4);
  u24le(h - 1).copy(vp8x, 7);

  const anim = Buffer.alloc(6);
  anim.writeUInt16LE(loop, 4);

  const anmfs = delays.map((d) => {
    const p = Buffer.alloc(24);
    u24le(w - 1).copy(p, 6);
    u24le(h - 1).copy(p, 9);
    u24le(d).copy(p, 12);
    p.write("VP8 ", 16, 4, "ascii");
    return makeChunk("ANMF", p);
  });

  return makeRiffWebp([makeChunk("VP8X", vp8x), makeChunk("ANIM", anim), ...anmfs]);
}

test("isWebpCandidate: 按扩展名或 MIME 识别 WebP", () => {
  assert.equal(isWebpCandidate("photo.webp"), true);
  assert.equal(isWebpCandidate("ANIM.WEBP"), true);
  assert.equal(isWebpCandidate("file.bin", "image/webp"), true);
  assert.equal(isWebpCandidate("photo.jpg", "image/jpeg"), false);
});

test("非 WebP 或过短 Buffer 正确返回 isWebp=false", () => {
  assert.equal(parseWebpBuffer(Buffer.alloc(0)).isWebp, false);
  assert.equal(parseWebpBuffer(Buffer.from("not a webp file at all")).isWebp, false);
});

test("静态 VP8 / VP8L / VP8X 单帧 WebP 识别为 animated=false, pages=1", () => {
  const lossy = parseWebpBuffer(makeVp8Static(640, 480));
  assert.equal(lossy.isWebp, true);
  assert.equal(lossy.valid, true);
  assert.equal(lossy.animated, false);
  assert.equal(lossy.pages, 1);
  assert.equal(lossy.width, 640);
  assert.equal(lossy.height, 480);
  assert.equal(lossy.hasAlpha, false);

  const lossless = parseWebpBuffer(makeVp8LStatic(320, 200, true));
  assert.equal(lossless.valid, true);
  assert.equal(lossless.animated, false);
  assert.equal(lossless.pages, 1);
  assert.equal(lossless.width, 320);
  assert.equal(lossless.height, 200);
  assert.equal(lossless.hasAlpha, true);

  // 带 VP8X 动画标志但仅 1 个 ANMF 帧 → 仍视为单帧静态 WebP
  const oneFrame = parseWebpBuffer(makeAnimWebp(400, 300, [100], 0, false));
  assert.equal(oneFrame.valid, true);
  assert.equal(oneFrame.animated, false);
  assert.equal(oneFrame.pages, 1);
});

test("多帧动态 WebP 保留全部帧数、不规则帧延迟、有限/无限循环次数与透明通道", async () => {
  const buf = makeAnimWebp(800, 600, [40, 120, 80, 300], 3, true);
  const info = parseWebpBuffer(buf);
  assert.equal(info.isWebp, true);
  assert.equal(info.valid, true);
  assert.equal(info.animated, true);
  assert.equal(info.width, 800);
  assert.equal(info.height, 600);
  assert.equal(info.pages, 4);
  assert.equal(info.loop, 3);
  assert.deepEqual(info.delays, [40, 120, 80, 300]);
  assert.equal(info.hasAlpha, true);

  // 落盘后通过 probeWebpFile 随机偏移块头探测(包含头部截断分支)
  const tmpFile = path.join(os.tmpdir(), `pgs-webp-test-${ process.pid }-${ Date.now() }.webp`);
  await fs.writeFile(tmpFile, buf);
  try {
    const fileInfo = await probeWebpFile(tmpFile);
    assert.equal(fileInfo.valid, true);
    assert.equal(fileInfo.animated, true);
    assert.equal(fileInfo.pages, 4);
    assert.equal(fileInfo.loop, 3);
    assert.deepEqual(fileInfo.delays, [40, 120, 80, 300]);
  } finally {
    await fs.unlink(tmpFile).catch(() => undefined);
  }
});

test("截断或损坏的动态 WebP 识别为 valid=false, 且 salvageWebpFirstFrame 可提取首个完整帧", async () => {
  const buf = makeAnimWebp(500, 400, [100, 100, 100], 0, true);
  const truncated = buf.subarray(0, buf.length - 10);
  const res = parseWebpBuffer(truncated);
  assert.equal(res.isWebp, true);
  assert.equal(res.valid, false);
  assert.equal(res.animated, false);

  const salvaged = await salvageWebpFirstFrame(truncated);
  assert.ok(salvaged, "应能从仅尾部帧截断的动态 WebP 中抢救出首帧");
  const sInfo = parseWebpBuffer(salvaged);
  assert.equal(sInfo.isWebp, true);
  assert.equal(sInfo.valid, true);
  assert.equal(sInfo.pages, 1);
  assert.equal(sInfo.animated, false);
});
