// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  INITIAL_WINDOW_MIN_BYTES,
  INITIAL_WINDOW_UNKNOWN_BYTES,
  SEEK_CHUNK_BYTES,
  clampOpenRange,
  inspectMp4File,
  isMediaElementMissingRange,
  isMp4Candidate,
  isOpenEndedRange,
  parseByteRange,
  parseMp4BoxesFromBuffer,
  shouldHonorRange,
} from "../../src/server/media/mp4.ts";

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

test("isOpenEndedRange: 仅 bytes=start- 为开放式,闭合范围与后缀范围不是", () => {
  assert.equal(isOpenEndedRange("bytes=0-"), true);
  assert.equal(isOpenEndedRange("bytes=1048576-"), true);
  assert.equal(isOpenEndedRange(" bytes = 10 - "), true);
  assert.equal(isOpenEndedRange("bytes=0-1023"), false);
  assert.equal(isOpenEndedRange("bytes=-500"), false);
  assert.equal(isOpenEndedRange("bytes=0-1,5-"), false);
  assert.equal(isOpenEndedRange("items=0-"), false);
  assert.equal(isOpenEndedRange(null), false);
  assert.equal(isOpenEndedRange(""), false);
});

test("clampOpenRange: 起播段按 moov 扩窗,Seek 段钳制为 4MiB,不越过文件末尾", () => {
  const MiB = 1024 * 1024;
  const total = 1000 * MiB;
  // 起播:moov 很小 → 最少 4MiB
  assert.deepEqual(clampOpenRange({ start: 0, end: total - 1 }, total, 400 * 1024), { start: 0, end: INITIAL_WINDOW_MIN_BYTES - 1 });
  // 起播:moov 4.03MiB(issue 样本 2yec4aswy6yo)→ moovEnd + 512KiB 完整覆盖 moov 与首块音视频
  const moovEnd = 4_229_568 + 24;
  assert.deepEqual(clampOpenRange({ start: 0, end: total - 1 }, total, moovEnd), { start: 0, end: moovEnd + 512 * 1024 - 1 });
  // 起播:moov 12.24MiB(sp949y5w9vz7)
  const big = 12_839_682 + 24;
  assert.equal(clampOpenRange({ start: 0, end: total - 1 }, total, big).end, big + 512 * 1024 - 1);
  // 起播:moov 位置未知 → 16MiB
  assert.equal(clampOpenRange({ start: 0, end: total - 1 }, total, null).end, INITIAL_WINDOW_UNKNOWN_BYTES - 1);
  // Seek:钳制 4MiB
  assert.deepEqual(clampOpenRange({ start: 500 * MiB, end: total - 1 }, total, moovEnd), { start: 500 * MiB, end: 500 * MiB + SEEK_CHUNK_BYTES - 1 });
  // Seek 落在 moov 内:补足到 moovEnd + 512KiB
  assert.equal(clampOpenRange({ start: 1024, end: total - 1 }, total, moovEnd).end, moovEnd + 512 * 1024 - 1);
  // 文件末尾:不越界
  assert.deepEqual(clampOpenRange({ start: total - 100, end: total - 1 }, total, moovEnd), { start: total - 100, end: total - 1 });
  // 小文件:窗口大于文件时取文件末尾
  assert.deepEqual(clampOpenRange({ start: 0, end: 999 }, 1000, 100), { start: 0, end: 999 });
});

test("isMediaElementMissingRange: 仅「浏览器媒体元素 GET 且无 Range」判定为 Range 被上游剥掉", () => {
  assert.equal(isMediaElementMissingRange("GET", "video", null), true);
  assert.equal(isMediaElementMissingRange("GET", "audio", ""), true);
  assert.equal(isMediaElementMissingRange("GET", "Video", "  "), true);
  // 带 Range(Chrome/Firefox bytes=0-、Safari bytes=0-1)→ 正常
  assert.equal(isMediaElementMissingRange("GET", "video", "bytes=0-"), false);
  assert.equal(isMediaElementMissingRange("GET", "video", "bytes=0-1"), false);
  // 非媒体元素(fetch/curl/导航)与 HEAD 不计
  assert.equal(isMediaElementMissingRange("GET", "empty", null), false);
  assert.equal(isMediaElementMissingRange("GET", "document", null), false);
  assert.equal(isMediaElementMissingRange("GET", null, null), false);
  assert.equal(isMediaElementMissingRange("HEAD", "video", null), false);
});
