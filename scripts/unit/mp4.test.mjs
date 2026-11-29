// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { inspectMp4File, isMp4Candidate, parseByteRange, parseMp4BoxesFromBuffer, shouldHonorRange } from "../../src/server/media/mp4.ts";

function makeBox(type, payloadSize) {
  const buf = Buffer.alloc(8 + payloadSize);
  buf.writeUInt32BE(8 + payloadSize, 0);
  buf.write(type, 4, 4, "ascii");
  return buf;
}

test("parseByteRange: 支持 bytes=start-end / bytes=start- / bytes=-suffix 与边界裁剪", () => {
  assert.equal(parseByteRange(null, 1000), null);
  assert.equal(parseByteRange("", 1000), null);

  assert.deepEqual(parseByteRange("bytes=0-499", 1000), { start: 0, end: 499 });
  assert.deepEqual(parseByteRange("bytes=500-999", 1000), { start: 500, end: 999 });
  assert.deepEqual(parseByteRange("bytes=500-5000", 1000), { start: 500, end: 999 });
  assert.deepEqual(parseByteRange("bytes=200-", 1000), { start: 200, end: 999 });
  assert.deepEqual(parseByteRange("bytes=-300", 1000), { start: 700, end: 999 });
  assert.deepEqual(parseByteRange("bytes=-2000", 1000), { start: 0, end: 999 });
});

test("parseByteRange: 对不合法或超出文件范围的请求返回 'invalid' (416)", () => {
  assert.equal(parseByteRange("items=0-10", 1000), "invalid");
  assert.equal(parseByteRange("bytes=", 1000), "invalid");
  assert.equal(parseByteRange("bytes=-", 1000), "invalid");
  assert.equal(parseByteRange("bytes=-0", 1000), "invalid");
  assert.equal(parseByteRange("bytes=abc-def", 1000), "invalid");
  assert.equal(parseByteRange("bytes=500-100", 1000), "invalid");
  assert.equal(parseByteRange("bytes=1000-1001", 1000), "invalid");
  assert.equal(parseByteRange("bytes=1000-", 1000), "invalid");
  assert.equal(parseByteRange("bytes=0-10, 20-30", 1000), "invalid");
  assert.equal(parseByteRange("bytes=0-0", 0), "invalid");
});

test("shouldHonorRange: 兼容 ETag 与 Last-Modified (If-Range)", () => {
  const etag = '"vid123-fs-abc123456789-4096"';
  const mtimeMs = Date.UTC(2026, 2, 15, 10, 20, 30);
  const httpDate = new Date(mtimeMs).toUTCString();

  assert.equal(shouldHonorRange(null, etag, mtimeMs), true);
  assert.equal(shouldHonorRange(etag, etag, mtimeMs), true);
  assert.equal(shouldHonorRange('"other-etag"', etag, mtimeMs), false);
  assert.equal(shouldHonorRange(`W/${etag}`, etag, mtimeMs), false);
  assert.equal(shouldHonorRange(httpDate, etag, mtimeMs), true);
  assert.equal(shouldHonorRange(new Date(mtimeMs - 5000).toUTCString(), etag, mtimeMs), false);
  assert.equal(shouldHonorRange(new Date(mtimeMs + 5000).toUTCString(), etag, mtimeMs), false);
});

test("isMp4Candidate: 识别 mp4 / m4v / mov", () => {
  assert.equal(isMp4Candidate("clip.mp4"), true);
  assert.equal(isMp4Candidate("clip.MOV"), true);
  assert.equal(isMp4Candidate("video.bin", "video/mp4"), true);
  assert.equal(isMp4Candidate("clip.webm", "video/webm"), false);
});

test("MP4 顶层 Box 检测: 区分 Fast Start (moov < mdat) 与非 Fast Start (mdat < moov)", async () => {
  const normalBuf = Buffer.concat([makeBox("ftyp", 16), makeBox("free", 8), makeBox("mdat", 4000), makeBox("moov", 600)]);
  const fastBuf = Buffer.concat([makeBox("ftyp", 16), makeBox("moov", 600), makeBox("free", 8), makeBox("mdat", 4000)]);

  const nInfo = parseMp4BoxesFromBuffer(normalBuf);
  assert.equal(nInfo.valid, true);
  assert.equal(nInfo.fastStart, false);
  assert.equal(nInfo.needsFastStart, true);
  assert.ok(nInfo.mdatOffset < nInfo.moovOffset);

  const fInfo = parseMp4BoxesFromBuffer(fastBuf);
  assert.equal(fInfo.valid, true);
  assert.equal(fInfo.fastStart, true);
  assert.equal(fInfo.needsFastStart, false);
  assert.ok(fInfo.moovOffset < fInfo.mdatOffset);

  // S3 64KB 前缀切片模式:只给前 1024 字节但传入真实总大小
  const prefixFast = parseMp4BoxesFromBuffer(fastBuf.subarray(0, 1024), fastBuf.length);
  assert.equal(prefixFast.valid, true);
  assert.equal(prefixFast.fastStart, true);

  const prefixNormal = parseMp4BoxesFromBuffer(normalBuf.subarray(0, 1024), normalBuf.length);
  assert.equal(prefixNormal.valid, true);
  assert.equal(prefixNormal.fastStart, false);
  assert.equal(prefixNormal.needsFastStart, true);

  // 磁盘文件随机偏移读取检测
  const tmpNormal = path.join(os.tmpdir(), `pgs-mp4-n-${process.pid}.mp4`);
  const tmpFast = path.join(os.tmpdir(), `pgs-mp4-f-${process.pid}.mp4`);
  await fs.writeFile(tmpNormal, normalBuf);
  await fs.writeFile(tmpFast, fastBuf);
  try {
    const fn = await inspectMp4File(tmpNormal);
    assert.equal(fn.valid, true);
    assert.equal(fn.fastStart, false);
    assert.equal(fn.needsFastStart, true);

    const ff = await inspectMp4File(tmpFast);
    assert.equal(ff.valid, true);
    assert.equal(ff.fastStart, true);
    assert.equal(ff.needsFastStart, false);
  } finally {
    await fs.unlink(tmpNormal).catch(() => undefined);
    await fs.unlink(tmpFast).catch(() => undefined);
  }
});

test("截断或损坏的 MP4 文件识别为 valid=false", () => {
  const fastBuf = Buffer.concat([makeBox("ftyp", 16), makeBox("moov", 600), makeBox("mdat", 4000)]);
  const truncated = fastBuf.subarray(0, fastBuf.length - 100);
  const info = parseMp4BoxesFromBuffer(truncated);
  assert.equal(info.isMp4, true);
  assert.equal(info.valid, false);
  assert.equal(info.fastStart, false);

  // 前缀分片模式下:ftyp(24) + moov(608) = 632 字节,而总文件长度为 636 字节(尾部仅剩 4 字节残骸且无 mdat)
  const noMdatPrefix = Buffer.concat([makeBox("ftyp", 16), makeBox("moov", 600)]).subarray(0, 200);
  const noMdatInfo = parseMp4BoxesFromBuffer(noMdatPrefix, 636);
  assert.equal(noMdatInfo.isMp4, true);
  assert.equal(noMdatInfo.valid, false);
  assert.equal(noMdatInfo.fastStart, false);
});
