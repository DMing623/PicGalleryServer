// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readTiffTexts, tiffOfExif, webpAsJpeg, webpTextFromTags, readWebpMeta } from "../../src/server/media/webpmeta.ts";
import { detectAi } from "../../src/server/media/ai.ts";

/** 造一个大端 TIFF:IFD0{ImageDescription, Software, ExifIFD} + ExifIFD{UserComment} —— 与 NovelAI 的 WebP 同构 */
function makeTiff({ desc, software, userComment, prefix = "ASCII\0\0\0" }) {
  const strDesc = Buffer.from(desc + "\0", "utf8");
  const strSw = Buffer.from(software + "\0", "utf8");
  const uc = Buffer.concat([Buffer.from(prefix, "latin1"), Buffer.from(userComment, "utf8")]);
  const ifd0 = 8;
  const ifd0Len = 2 + 3 * 12 + 4;
  const exifIfd = ifd0 + ifd0Len;
  const exifLen = 2 + 12 + 4;
  const dataStart = exifIfd + exifLen;
  const head = Buffer.alloc(8);
  head.write("MM", 0, "latin1");
  head.writeUInt16BE(42, 2);
  head.writeUInt32BE(8, 4);
  const ent = (tag, type, count, val) => {
    const b = Buffer.alloc(12);
    b.writeUInt16BE(tag, 0);
    b.writeUInt16BE(type, 2);
    b.writeUInt32BE(count, 4);
    b.writeUInt32BE(val, 8);
    return b;
  };
  const a = dataStart;
  const bOff = a + strDesc.length;
  const cOff = bOff + strSw.length;
  const n = Buffer.alloc(2);
  n.writeUInt16BE(3);
  const n1 = Buffer.alloc(2);
  n1.writeUInt16BE(1);
  const zero = Buffer.alloc(4);
  return Buffer.concat([
    head, n, ent(0x010e, 2, strDesc.length, a), ent(0x0131, 2, strSw.length, bOff), ent(0x8769, 4, 1, exifIfd), zero,
    n1, ent(0x9286, 7, uc.length, cOff), zero,
    strDesc, strSw, uc,
  ]);
}

function chunk(tag, payload) {
  const h = Buffer.alloc(8);
  h.write(tag, 0, "ascii");
  h.writeUInt32LE(payload.length, 4);
  return Buffer.concat([h, payload, payload.length & 1 ? Buffer.from([0]) : Buffer.alloc(0)]);
}
function riff(chunks) {
  const body = Buffer.concat([Buffer.from("WEBP"), ...chunks]);
  const h = Buffer.alloc(8);
  h.write("RIFF", 0, "ascii");
  h.writeUInt32LE(body.length, 4);
  return Buffer.concat([h, body]);
}

const comment = JSON.stringify({ prompt: "1girl, 提示词 mixed 中英文", steps: 28, seed: 123, width: 832, height: 1216, uc: "lowres" });
const uc = JSON.stringify({ Description: "1girl, 提示词 mixed 中英文", Software: "NovelAI", Source: "NovelAI Diffusion V4.5 4BDE2A90", "Generation time": 1.5, Comment: comment });

test("readTiffTexts:IFD0 与 Exif 子 IFD 的文本标签(含 UTF-8 UserComment)", () => {
  const t = readTiffTexts(makeTiff({ desc: "提示词 prompt", software: "NovelAI Diffusion V4.5 4BDE2A90", userComment: uc }));
  assert.equal(t.ImageDescription, "提示词 prompt");
  assert.equal(t.Software, "NovelAI Diffusion V4.5 4BDE2A90");
  assert.equal(t.UserComment, uc);
});

test("tiffOfExif:兼容 Exif\\0\\0 前缀,拒绝非 TIFF", () => {
  const tiff = makeTiff({ desc: "a", software: "b", userComment: "{}" });
  assert.equal(tiffOfExif(Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff])).length, tiff.length);
  assert.equal(tiffOfExif(Buffer.from("not a tiff at all")), null);
});

test("webpTextFromTags + detectAi:NovelAI WebP 还原出提示词 / 种子 / 模型", () => {
  const text = webpTextFromTags({ ImageDescription: "1girl, 提示词 mixed 中英文", Software: "NovelAI Diffusion V4.5 4BDE2A90", UserComment: uc });
  const ai = detectAi(text, null);
  assert.equal(ai.tool, "NovelAI");
  assert.equal(ai.prompt, "1girl, 提示词 mixed 中英文");
  assert.equal(ai.seed, "123");
  assert.equal(ai.steps, "28");
  assert.equal(ai.size, "832x1216");
  assert.equal(ai.model, "NovelAI Diffusion V4.5 4BDE2A90");
});

test("webpTextFromTags:没有 UserComment 时回落到 ImageDescription + Software", () => {
  const ai = detectAi(webpTextFromTags({ ImageDescription: "a cat", Software: "NovelAI Diffusion V3 ABC" }), null);
  assert.equal(ai.tool, "NovelAI");
  assert.equal(ai.prompt, "a cat");
});

test("webpTextFromTags:A1111 风格 UserComment → parameters", () => {
  const ai = detectAi(webpTextFromTags({ UserComment: "a dog\nNegative prompt: bad\nSteps: 20, Sampler: Euler a, CFG scale: 7, Seed: 5, Size: 512x512" }), null);
  assert.equal(ai.tool, "Stable Diffusion WebUI");
  assert.equal(ai.prompt, "a dog");
});

test("readWebpMeta:真实 RIFF 容器里的 EXIF 块(含奇数长度补齐)", async () => {
  const tiff = makeTiff({ desc: "p", software: "NovelAI", userComment: uc });
  const buf = riff([chunk("VP8X", Buffer.alloc(10)), chunk("VP8 ", Buffer.alloc(7)), chunk("EXIF", tiff)]);
  const f = path.join(os.tmpdir(), `webpmeta-${process.pid}.webp`);
  await fs.writeFile(f, buf);
  try {
    const m = await readWebpMeta(f);
    assert.equal(m.text.Source, "NovelAI Diffusion V4.5 4BDE2A90");
    assert.ok(m.jpeg && m.jpeg[0] === 0xff && m.jpeg[1] === 0xd8);
    assert.equal(webpAsJpeg({ exif: null, xmp: null, icc: null }), null);
  } finally {
    await fs.rm(f, { force: true });
  }
});

test("readWebpMeta:非 WebP / 无元数据安全返回空", async () => {
  const f = path.join(os.tmpdir(), `webpmeta-bad-${process.pid}.bin`);
  await fs.writeFile(f, Buffer.from("not a webp file at all"));
  try {
    assert.deepEqual(await readWebpMeta(f), { text: {}, jpeg: null });
  } finally {
    await fs.rm(f, { force: true });
  }
});
