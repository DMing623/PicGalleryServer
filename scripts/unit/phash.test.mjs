// SPDX-License-Identifier: MIT
import test from "node:test";
import assert from "node:assert/strict";
import { GRID, blocksOf, hamming, hexWords, maxRatio, phashHex, pickBlocks, popcount32, zigzagOrder } from "../../src/lib/phash.ts";

/** 合成「图像」:低频渐变 + 若干色块,seed 不同则内容不同 */
function synth(seed, noise = 0, gain = 1, bias = 0) {
  let s = seed * 9301 + 49297;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const f = [rnd() * 3 + 0.5, rnd() * 3 + 0.5, rnd() * 6.28, rnd() * 6.28, rnd() * 2 + 0.5];
  const rects = Array.from({ length: 4 }, () => [rnd() * 24, rnd() * 24, 4 + rnd() * 10, 4 + rnd() * 10, rnd() * 200 - 100]);
  const nrnd = (() => { let q = 12345 + seed; return () => ((q = (q * 1103515245 + 12345) >>> 0) / 2 ** 32 - 0.5); })();
  const g = new Float64Array(GRID * GRID);
  for (let y = 0; y < GRID; y++) for (let x = 0; x < GRID; x++) {
    let v = 128 + 60 * Math.sin((x / GRID) * f[0] * 6.28 + f[2]) * Math.cos((y / GRID) * f[1] * 6.28 + f[3]) * f[4] / 2;
    for (const [rx, ry, rw, rh, a] of rects) if (x >= rx && x < rx + rw && y >= ry && y < ry + rh) v += a;
    v = (v - 128) * gain + 128 + bias + noise * nrnd() * 255;
    g[y * GRID + x] = Math.max(0, Math.min(255, v));
  }
  return g;
}

test("popcount32 / hexWords", () => {
  assert.equal(popcount32(0), 0);
  assert.equal(popcount32(0xffffffff), 32);
  assert.equal(popcount32(0x80000001), 2);
  assert.deepEqual([...hexWords("00000001ffffffff")], [1, 0xffffffff]);
});

test("zigzag 去掉直流且长度正确", () => {
  const z = zigzagOrder();
  assert.equal(z.length, GRID * GRID - 1);
  assert.equal(z[0], 1); // (row0,col1) 或 (row1,col0)
  assert.equal(new Set(z).size, z.length);
});

test("哈希长度 = 16 * blocks;确定性", () => {
  const g = synth(1);
  for (const b of [1, 2, 4]) assert.equal(phashHex(g, b).length, 16 * b);
  assert.equal(phashHex(g, 4), phashHex(g, 4));
  assert.equal(blocksOf(phashHex(g, 4)), 4);
});

test("前缀兼容:大哈希的前 k 块 = 小哈希", () => {
  const g = synth(7);
  assert.equal(phashHex(g, 4).slice(0, 16), phashHex(g, 1));
  assert.equal(phashHex(g, 4).slice(0, 32), phashHex(g, 2));
});

test("同一张图 + 亮度 / 对比度 / 轻微噪声 → 距离很小;不同图 → 距离大", () => {
  const base = phashHex(synth(3), 4);
  const tweaks = [synth(3, 0.01), synth(3, 0, 0.9, 6), synth(3, 0.02, 1.1, -8)];
  for (const t of tweaks) {
    const { dist, bits } = hamming(base, phashHex(t, 4));
    assert.ok(dist / bits < maxRatio(bits) * 0.6, `变体距离过大 ${dist}/${bits}`);
  }
  let far = 0;
  for (let k = 20; k < 60; k++) {
    const { dist, bits } = hamming(base, phashHex(synth(k), 4));
    if (dist / bits > maxRatio(bits)) far++;
  }
  assert.ok(far >= 36, `无关图片应基本都在阈值之外,实际 ${far}/40`);
});

test("不同块数的哈希按公共前缀比较", () => {
  const g = synth(9);
  const r = hamming(phashHex(g, 4), phashHex(synth(9, 0.01), 1));
  assert.equal(r.bits, 64);
  assert.ok(r.dist <= 10);
});

test("pickBlocks:库越大 / 内存越小,哈希越短", () => {
  assert.equal(pickBlocks(1000, null), 4);
  assert.equal(pickBlocks(500_000, null), 2);
  assert.equal(pickBlocks(3_000_000, null), 1);
  assert.equal(pickBlocks(1000, 256 * 1048576), 1);
  assert.equal(pickBlocks(1000, 512 * 1048576), 2);
  assert.equal(pickBlocks(1000, 2048 * 1048576), 4);
});
