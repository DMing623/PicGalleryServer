// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import test from "node:test";
import assert from "node:assert/strict";
import { moovNeedsNormalize, normalizeMoov } from "../../src/server/media/moovpatch.ts";

/* ---------- 合成 moov 的小工具 ---------- */
const box = (type, ...parts) => {
  const body = Buffer.concat(parts);
  const b = Buffer.alloc(8 + body.length);
  b.writeUInt32BE(b.length, 0);
  b.write(type, 4, 4, "latin1");
  body.copy(b, 8);
  return b;
};
const u32 = (...v) => {
  const b = Buffer.alloc(v.length * 4);
  v.forEach((x, i) => (x < 0 ? b.writeInt32BE(x, i * 4) : b.writeUInt32BE(x, i * 4)));
  return b;
};

function cttsV1(entries) {
  return box("ctts", u32(0x01000000, entries.length), ...entries.map(([c, o]) => u32(c, o)));
}

function buildMoov({ ctts, cslg = true, iods = true, edts = false, mvTs = 1000, mdTs = 3000, dur = 10000 } = {}) {
  const mvhd = box("mvhd", u32(0, 0, 0, mvTs, dur), Buffer.alloc(80));
  const tkhd = box("tkhd", u32(0x03, 0, 0, 1, 0, dur), Buffer.alloc(60));
  const mdhd = box("mdhd", u32(0, 0, 0, mdTs, dur * 3, 0));
  const hdlr = box("hdlr", u32(0, 0), Buffer.from("vide"), Buffer.alloc(12), Buffer.from("Twitter-vork muxer\0"));
  const stts = box("stts", u32(0, 1, 100, 100));
  const stbl = box(
    "stbl",
    stts,
    ctts ?? cttsV1([[1, 0], [1, 300], [1, 0], [1, -200], [1, -100]]),
    ...(cslg ? [box("cslg", u32(0, 0, -200, 0, 0, 0).subarray(0, 24))] : []),
    box("stco", u32(0, 1, 5000)),
  );
  const trak = box(
    "trak",
    tkhd,
    ...(edts ? [box("edts", box("elst", u32(0, 1, dur, 0, 0x00010000)))] : []),
    box("mdia", mdhd, hdlr, box("minf", stbl)),
  );
  return box("moov", mvhd, ...(iods ? [box("iods", Buffer.alloc(13))] : []), trak);
}

/** 只用于断言:在 buf 中递归查找首个 type 的 payload */
function find(buf, type, start = 8, end = buf.length) {
  const CONT = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts"]);
  let pos = start;
  while (pos + 8 <= end) {
    const size = buf.readUInt32BE(pos);
    const t = buf.toString("latin1", pos + 4, pos + 8);
    if (t === type) return buf.subarray(pos + 8, pos + size);
    if (CONT.has(t)) {
      const r = find(buf, type, pos + 8, pos + size);
      if (r) return r;
    }
    pos += size;
  }
  return null;
}

function cttsOffsets(buf) {
  const p = find(buf, "ctts");
  const n = p.readUInt32BE(4);
  return Array.from({ length: n }, (_, i) => p.readUInt32BE(8 + i * 8 + 4));
}

test("normalizeMoov(edts): ctts 降级 v0 并平移,插入 edts/elst,移除 cslg/iods,总长度不变", () => {
  const src = buildMoov();
  assert.equal(moovNeedsNormalize(src), true);
  const r = normalizeMoov(src);
  assert.equal(r.changed, true);
  assert.equal(r.mode, "edts");
  assert.equal(r.shift, 200);
  assert.equal(r.tracks, 1);
  assert.equal(r.buf.length, src.length, "moov 长度必须恒等(保证 stco 偏移有效)");
  assert.equal(r.buf.readUInt32BE(0), src.length);

  const ctts = find(r.buf, "ctts");
  assert.equal(ctts[0], 0, "ctts version 必须降为 0");
  assert.deepEqual(cttsOffsets(r.buf), [200, 500, 200, 0, 100]);
  assert.equal(find(r.buf, "cslg"), null);
  assert.equal(find(r.buf, "iods"), null);
  assert.ok(find(r.buf, "free"));

  const elst = find(r.buf, "elst");
  assert.equal(elst.length, 20);
  assert.equal(elst.readUInt32BE(4), 1);
  // segment_duration = tkhd.duration - shift * mvTs / mdTs = 10000 - round(200*1000/3000) = 9933
  assert.equal(elst.readUInt32BE(8), 9933);
  assert.equal(elst.readInt32BE(12), 200, "media_time = shift");
  assert.equal(elst.readUInt16BE(16), 1);
  // stco 原样保留
  assert.equal(find(r.buf, "stco").readUInt32BE(8), 5000);
  // 输入不被修改
  assert.equal(find(src, "ctts")[0], 1);
  // 再次规范化不再改动
  assert.equal(moovNeedsNormalize(r.buf), false);
  assert.equal(normalizeMoov(r.buf).changed, false);
});

test("normalizeMoov(inplace): 余量无法补齐时 cslg 原地改名 free,仍保持长度恒等", () => {
  const src = buildMoov({ iods: false });
  const r = normalizeMoov(src);
  assert.equal(r.changed, true);
  assert.equal(r.mode, "inplace");
  assert.equal(r.buf.length, src.length);
  assert.equal(find(r.buf, "cslg"), null);
  assert.equal(find(r.buf, "ctts")[0], 0);
  assert.deepEqual(cttsOffsets(r.buf), [200, 500, 200, 0, 100]);
  assert.equal(find(r.buf, "edts"), null);
});

test("normalizeMoov: 无负偏移 / v0 / 已有 edts / 非 moov 输入保持不变", () => {
  const noNeg = buildMoov({ ctts: cttsV1([[1, 0], [1, 300]]) });
  assert.equal(moovNeedsNormalize(noNeg), false);
  assert.equal(normalizeMoov(noNeg).changed, false);
  assert.deepEqual(normalizeMoov(noNeg).buf, noNeg);

  const withEdts = buildMoov({ edts: true });
  assert.equal(normalizeMoov(withEdts).changed, false);

  const v0 = buildMoov({ ctts: box("ctts", u32(0, 1, 1, 5)) });
  assert.equal(normalizeMoov(v0).changed, false);

  const junk = Buffer.from("not a moov box at all, definitely");
  assert.equal(normalizeMoov(junk).changed, false);
  assert.equal(moovNeedsNormalize(junk), false);
});

test("normalizeMoov: 损坏的 ctts(entry_count 超界)与 timescale/duration 缺失时不崩溃", () => {
  const bad = buildMoov({ ctts: box("ctts", u32(0x01000000, 1000, 1, -5)) });
  assert.equal(normalizeMoov(bad).changed, false);

  // duration=0 → 无法构造 elst,应退回 inplace 方式
  const noDur = buildMoov({ dur: 0 });
  const r = normalizeMoov(noDur);
  assert.equal(r.changed, true);
  assert.equal(r.mode, "inplace");
  assert.equal(r.buf.length, noDur.length);
});

test("normalizeMoov: 平移量对应 issue 实测样本(timescale 9,000,000,ctts -300300)", () => {
  const src = buildMoov({
    mvTs: 1000,
    mdTs: 9_000_000,
    dur: 2_057_000,
    ctts: cttsV1([[1, 0], [1, 450400], [1, 0], [1, -300300], [1, -150100]]),
  });
  const r = normalizeMoov(src);
  assert.equal(r.mode, "edts");
  assert.equal(r.shift, 300300);
  assert.deepEqual(cttsOffsets(r.buf), [300300, 750700, 300300, 0, 150200]);
  const elst = find(r.buf, "elst");
  assert.equal(elst.readInt32BE(12), 300300);
  assert.equal(elst.readUInt32BE(8), 2_057_000 - Math.round((300300 * 1000) / 9_000_000));
});
