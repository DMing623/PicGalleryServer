// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import test from "node:test";
import assert from "node:assert/strict";
import { sniffExt } from "../../src/server/media/sniff.ts";

const buf = (...parts) => Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p, "latin1") : Buffer.from(p))));
const pad = (b, n = 512) => Buffer.concat([b, Buffer.alloc(Math.max(0, n - b.length))]);
const ftyp = (brand, extra = "") => pad(buf([0, 0, 0, 0x20], "ftyp", brand, [0, 0, 0, 0], extra));

test("图片魔数", () => {
  assert.equal(sniffExt(pad(buf([0xff, 0xd8, 0xff, 0xe0]))), "jpg");
  assert.equal(sniffExt(pad(buf([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))), "png");
  assert.equal(sniffExt(pad(buf("GIF89a"))), "gif");
  assert.equal(sniffExt(pad(buf("RIFF", [0, 0, 0, 0], "WEBP"))), "webp");
  assert.equal(sniffExt(pad(buf([0x49, 0x49, 0x2a, 0x00, 8, 0, 0, 0]))), "tif");
});

test("ISO BMFF:mp4 / mov / heic / avif / 3gp", () => {
  assert.equal(sniffExt(ftyp("isom")), "mp4");
  assert.equal(sniffExt(ftyp("mp42")), "mp4");
  assert.equal(sniffExt(ftyp("qt  ")), "mov");
  assert.equal(sniffExt(ftyp("heic")), "heic");
  assert.equal(sniffExt(ftyp("avif")), "avif");
  assert.equal(sniffExt(ftyp("mif1", "avif")), "avif");
  assert.equal(sniffExt(ftyp("mif1")), "heic");
  assert.equal(sniffExt(ftyp("3gp4")), "3gp");
});

test("视频容器:webm / mkv / avi / flv", () => {
  assert.equal(sniffExt(pad(buf([0x1a, 0x45, 0xdf, 0xa3], [0x42, 0x82], "webm"))), "webm");
  assert.equal(sniffExt(pad(buf([0x1a, 0x45, 0xdf, 0xa3], [0x42, 0x82], "matroska"))), "mkv");
  assert.equal(sniffExt(pad(buf("RIFF", [0, 0, 0, 0], "AVI "))), "avi");
  assert.equal(sniffExt(pad(buf("FLV", [1, 5]))), "flv");
});

test("无 ftyp 的 MP4 仅在 loose 时识别;HTML / 空 / 过短不识别", () => {
  const raw = pad(buf([0, 0, 0, 8], "free"));
  assert.equal(sniffExt(raw), null);
  assert.equal(sniffExt(raw, true), "mp4");
  assert.equal(sniffExt(pad(buf("<!DOCTYPE html><html>"))), null);
  assert.equal(sniffExt(Buffer.alloc(0)), null);
  assert.equal(sniffExt(Buffer.from([1, 2])), null);
});
