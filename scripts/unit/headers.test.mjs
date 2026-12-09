// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import test from "node:test";
import assert from "node:assert/strict";
import { jpegInfo, pngInfo, tiffInfo, rasterInfo } from "../../src/server/media/headers.ts";
import { estimateMemory } from "../../src/server/media/estimate.ts";

const reader = (buf) => async (off, len) => buf.subarray(off, Math.min(buf.length, off + len));

function seg(marker, payload) {
  const h = Buffer.alloc(4);
  h[0] = 0xff;
  h[1] = marker;
  h.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([h, payload]);
}
function sof(marker, w, h, comps = 3, precision = 8) {
  const p = Buffer.alloc(6 + comps * 3);
  p[0] = precision;
  p.writeUInt16BE(h, 1);
  p.writeUInt16BE(w, 3);
  p[5] = comps;
  return seg(marker, p);
}
/** 若干个 64KB-1 的 APP2(模拟巨大 ICC / Photoshop 数据)+ SOF + 假扫描数据 */
function jpeg(sofSeg, appBlocks = 0) {
  const parts = [Buffer.from([0xff, 0xd8])];
  for (let i = 0; i < appBlocks; i++) parts.push(seg(0xe2, Buffer.alloc(65_533, 7)));
  parts.push(sofSeg, seg(0xda, Buffer.alloc(8)), Buffer.alloc(32, 1), Buffer.from([0xff, 0xd9]));
  return Buffer.concat(parts);
}

test("JPEG:SOF 落在 256KB 之后(巨大 ICC/APPn)仍能取到宽高", async () => {
  const buf = jpeg(sof(0xc0, 22000, 16000), 6); // ≈393KB 的 APP 段
  assert.ok(buf.length > 256 * 1024);
  const r = await jpegInfo(reader(buf));
  assert.ok(r);
  assert.equal(r.width, 22000);
  assert.equal(r.height, 16000);
  assert.equal(r.streamSafe, true);
  assert.equal(r.progressive, false);
});

test("JPEG:渐进(SOF2)/ CMYK(4 分量)/ 12 位 / 算术编码都不算 streamSafe", async () => {
  assert.equal((await jpegInfo(reader(jpeg(sof(0xc2, 4000, 3000))))).streamSafe, false);
  assert.equal((await jpegInfo(reader(jpeg(sof(0xc2, 4000, 3000))))).progressive, true);
  const cmyk = await jpegInfo(reader(jpeg(sof(0xc0, 4000, 3000, 4))));
  assert.equal(cmyk.streamSafe, false);
  assert.equal(cmyk.space, "cmyk");
  assert.equal((await jpegInfo(reader(jpeg(sof(0xc0, 4000, 3000, 3, 12))))).streamSafe, false);
  assert.equal((await jpegInfo(reader(jpeg(sof(0xc9, 4000, 3000))))).streamSafe, false);
});

test("JPEG:损坏 / 非 JPEG / 没有 SOF 返回 null", async () => {
  assert.equal(await jpegInfo(reader(Buffer.from("not a jpeg"))), null);
  assert.equal(await jpegInfo(reader(Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 2, 0, 0]))), null);
  assert.equal(await jpegInfo(reader(Buffer.from([0xff, 0xd8, 0x12, 0x34]))), null);
});

function png(w, h, bit = 8, color = 2, interlace = 0) {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "latin1");
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  b[24] = bit;
  b[25] = color;
  b[28] = interlace;
  return b;
}

test("PNG:IHDR 宽高 / 位深 / 隔行", () => {
  const a = pngInfo(png(20000, 15000));
  assert.equal(a.width, 20000);
  assert.equal(a.streamSafe, true);
  assert.equal(a.depth, "uchar");
  const b = pngInfo(png(8000, 6000, 16, 6, 1));
  assert.equal(b.streamSafe, false);
  assert.equal(b.progressive, true);
  assert.equal(b.depth, "ushort");
  assert.equal(b.channels, 4);
  assert.equal(pngInfo(Buffer.from("nope")), null);
});

/** 构造经典 TIFF(单 IFD,所有值内联于 12 字节条目) */
function tiff({ le = true, w, h, bps = 8, spp = 3, rows, tile, photometric = 2, big = false }) {
  const entries = [
    [256, 4, w],
    [257, 4, h],
    [258, 3, bps],
    [262, 3, photometric],
    [277, 3, spp],
  ];
  if (rows) entries.push([278, 4, rows]);
  if (tile) entries.push([322, 4, tile], [323, 4, tile]);
  entries.sort((x, y) => x[0] - y[0]);
  const buf = Buffer.alloc(8 + 2 + entries.length * 12 + 4);
  const w16 = (v, o) => (le ? buf.writeUInt16LE(v, o) : buf.writeUInt16BE(v, o));
  const w32 = (v, o) => (le ? buf.writeUInt32LE(v, o) : buf.writeUInt32BE(v, o));
  buf.write(le ? "II" : "MM", 0, "latin1");
  w16(big ? 43 : 42, 2);
  w32(8, 4);
  w16(entries.length, 8);
  entries.forEach(([tag, type, val], i) => {
    const o = 10 + i * 12;
    w16(tag, o);
    w16(type, o + 2);
    w32(1, o + 4);
    if (type === 3) w16(val, o + 8);
    else w32(val, o + 8);
  });
  return buf;
}

test("TIFF:小条带 / 瓦片为 streamSafe;整图单条带 / CMYK / BigTIFF 不是", async () => {
  const strips = await tiffInfo(reader(tiff({ w: 14000, h: 10000, rows: 8 })));
  assert.equal(strips.width, 14000);
  assert.equal(strips.streamSafe, true);
  const tiles = await tiffInfo(reader(tiff({ le: false, w: 14000, h: 10000, tile: 256 })));
  assert.equal(tiles.streamSafe, true);
  const oneStrip = await tiffInfo(reader(tiff({ w: 14000, h: 10000 }))); // 没有 RowsPerStrip = 整图一条
  assert.equal(oneStrip.streamSafe, false);
  const cmyk = await tiffInfo(reader(tiff({ w: 4000, h: 3000, spp: 4, rows: 8, photometric: 5 })));
  assert.equal(cmyk.streamSafe, false);
  assert.equal(cmyk.space, "cmyk");
  assert.equal(await tiffInfo(reader(tiff({ w: 4000, h: 3000, big: true }))), null);
});

test("rasterInfo 按魔数分派", async () => {
  assert.equal((await rasterInfo(reader(jpeg(sof(0xc0, 100, 50))))).format, "jpeg");
  assert.equal((await rasterInfo(reader(png(10, 10)))).format, "png");
  assert.equal((await rasterInfo(reader(tiff({ w: 10, h: 10, rows: 8 })))).format, "tiff");
  assert.equal(await rasterInfo(reader(Buffer.from("GIF89a-not-handled-here"))), null);
});

test("估算:streamSafe 大图走低内存通道,500MB 级艺术扫描图不再被估成上千 MB", () => {
  const meta = { format: "jpeg", width: 20000, height: 15000 }; // 300MP
  const normal = estimateMemory(meta, "derive");
  const fast = estimateMemory({ ...meta, streamSafe: true }, "derive");
  assert.equal(normal.streamSafe, undefined);
  assert.equal(fast.streamSafe, true);
  assert.ok(fast.estMB < normal.estMB / 1.5, `${fast.estMB} < ${normal.estMB}`);
  assert.ok(fast.estMB >= 272, `不低估实测 272MB:${fast.estMB}`);
  assert.ok(fast.estMB < 500, `${fast.estMB}`);
});

test("估算:小图 streamSafe 不改变既有估算(取较小者);渐进/CMYK 不受影响", () => {
  const small = { format: "jpeg", width: 4000, height: 3000 };
  assert.equal(estimateMemory({ ...small, streamSafe: true }, "derive").estMB, estimateMemory(small, "derive").estMB);
  const prog = { format: "jpeg", width: 12000, height: 8000, progressive: true, streamSafe: true };
  assert.equal(estimateMemory(prog, "derive").streamSafe, undefined); // layout=buffered 不适用
  assert.ok(estimateMemory(prog, "derive").estMB > 300);
});
