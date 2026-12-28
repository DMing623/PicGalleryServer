// SPDX-License-Identifier: MIT
/**
 * 感知哈希(pHash)纯函数,前后端无关、无 IO,供 server/similar 与单元测试使用。
 *
 * 设计(参考 pHash.org / ImageHash(DCT pHash)/ Meta PDQ 的「低频 DCT + 中位数二值化」,并针对本项目做了三点改造):
 *  1. **分块可前缀比较**:哈希由 B 个 64 位「频带块」组成(B = 1 / 2 / 4,即 64 / 128 / 256 位)。
 *     第 b 块 = 32×32 灰度图 DCT 的「之字形(zigzag)顺序第 64b+1 … 64b+64 个系数」(去掉直流分量)各自与**本块**中位数比较。
 *     因为每块的阈值只取决于本块自己,所以任何哈希的前 k 块就是一个完整的 64k 位哈希:
 *     不同大小的哈希可以互相比较(取公共前缀),库大了 / 内存紧了降到 64 位,不需要重算旧数据,也不需要迁移。
 *  2. **粗排 + 精排**:内存索引只放每张图第 0 块(64 位,8 字节),先用它做汉明距离粗筛,
 *     候选再取完整哈希精排(低频块最稳健,既是粗筛的依据,也让「受限时只用 64 位」成为自然的降级而不是另一套算法)。
 *  3. 阈值随位数缩放:位数越多,无关图片的距离越集中在 0.5 附近(标准差 ≈ 0.5/√bits),所以允许的比例阈值略宽。
 */

export const GRID = 32;
export const BLOCK_BITS = 64;
export type Blocks = 1 | 2 | 4;

let ZZ: Int32Array | null = null;

/** GRID×GRID 之字形顺序(从低频到高频)的下标(row*GRID+col),已去掉直流分量(第 0 个),共 GRID*GRID-1 个 */
export function zigzagOrder(): Int32Array {
  if (ZZ) return ZZ;
  const n = GRID;
  const out: number[] = [];
  for (let s = 0; s <= 2 * (n - 1); s++) {
    const lo = Math.max(0, s - (n - 1));
    const hi = Math.min(s, n - 1);
    if (s % 2 === 0) for (let i = hi; i >= lo; i--) out.push(i * n + (s - i));
    else for (let i = lo; i <= hi; i++) out.push(i * n + (s - i));
  }
  ZZ = Int32Array.from(out.slice(1));
  return ZZ;
}

let COS: Float64Array | null = null;
function cosTable(): Float64Array {
  if (COS) return COS;
  const n = GRID;
  const t = new Float64Array(n * n);
  for (let k = 0; k < n; k++) for (let x = 0; x < n; x++) t[k * n + x] = Math.cos(((2 * x + 1) * k * Math.PI) / (2 * n));
  COS = t;
  return t;
}

/** 二维 DCT-II(可分离,O(n³) = 65k 次乘加,约 0.2 ms);只用于 32×32 小图 */
export function dct2(gray: ArrayLike<number>): Float64Array {
  const n = GRID;
  const c = cosTable();
  const tmp = new Float64Array(n * n);
  const out = new Float64Array(n * n);
  for (let y = 0; y < n; y++) {
    for (let k = 0; k < n; k++) {
      let s = 0;
      for (let x = 0; x < n; x++) s += gray[y * n + x] * c[k * n + x];
      tmp[y * n + k] = s;
    }
  }
  for (let k = 0; k < n; k++) {
    for (let x = 0; x < n; x++) {
      let s = 0;
      for (let y = 0; y < n; y++) s += tmp[y * n + x] * c[k * n + y];
      out[k * n + x] = s;
    }
  }
  return out;
}

/** 由 32×32 灰度像素(0~255,行优先)计算 `blocks*64` 位哈希,返回 `blocks*16` 个十六进制字符 */
export function phashHex(gray: ArrayLike<number>, blocks: Blocks): string {
  if (gray.length !== GRID * GRID) throw new Error(`需要 ${GRID}×${GRID} 灰度图`);
  const d = dct2(gray);
  const zz = zigzagOrder();
  let hex = "";
  for (let b = 0; b < blocks; b++) {
    const co = new Float64Array(BLOCK_BITS);
    for (let i = 0; i < BLOCK_BITS; i++) co[i] = d[zz[b * BLOCK_BITS + i]];
    const sorted = Float64Array.from(co).sort();
    const med = (sorted[BLOCK_BITS / 2 - 1] + sorted[BLOCK_BITS / 2]) / 2;
    let hi = 0;
    let lo = 0;
    for (let i = 0; i < 32; i++) if (co[i] > med) hi |= 1 << (31 - i);
    for (let i = 0; i < 32; i++) if (co[32 + i] > med) lo |= 1 << (31 - i);
    hex += (hi >>> 0).toString(16).padStart(8, "0") + (lo >>> 0).toString(16).padStart(8, "0");
  }
  return hex;
}

export function popcount32(x: number): number {
  x = x - ((x >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  x = (x + (x >>> 4)) & 0x0f0f0f0f;
  return Math.imul(x, 0x01010101) >>> 24;
}

/** 十六进制哈希 → 32 位字数组(每块 2 个字) */
export function hexWords(hex: string): Uint32Array {
  const n = Math.floor(hex.length / 8);
  const w = new Uint32Array(n);
  for (let i = 0; i < n; i++) w[i] = parseInt(hex.slice(i * 8, i * 8 + 8), 16) >>> 0;
  return w;
}

export function blocksOf(hex: string): number {
  return Math.floor(hex.length / 16);
}

/** 两个哈希在公共前缀块上的汉明距离与公共位数(块数不同也能比较) */
export function hamming(a: string, b: string): { dist: number; bits: number } {
  const blocks = Math.min(blocksOf(a), blocksOf(b));
  const wa = hexWords(a);
  const wb = hexWords(b);
  let d = 0;
  for (let i = 0; i < blocks * 2; i++) d += popcount32(wa[i] ^ wb[i]);
  return { dist: d, bits: blocks * BLOCK_BITS };
}

/**
 * 判定「相似」的最大距离比例(dist / bits)。随机无关图片约为 0.5;pHash 对缩放 / 压缩 / 轻微调色的距离通常 < 0.12。
 * 位数越多分布越集中,阈值可以略宽而不增加误报。
 */
export function maxRatio(bits: number): number {
  if (bits >= 256) return 0.26;
  if (bits >= 128) return 0.24;
  return 0.22;
}

/** 内存索引粗筛阈值(只比较 64 位前缀,比精排宽松,保证召回) */
export const COARSE_MAX_DIST = 22;

/** 按图片总数与内存上限选择哈希块数:越大的库 / 越小的内存,哈希越短(旧哈希仍可与新哈希按前缀比较) */
export function pickBlocks(imageCount: number, memLimitBytes: number | null): Blocks {
  let b: Blocks = imageCount <= 150_000 ? 4 : imageCount <= 1_000_000 ? 2 : 1;
  const mb = memLimitBytes === null ? Infinity : memLimitBytes / 1048576;
  if (mb < 384 && b > 1) b = 1;
  else if (mb < 768 && b > 2) b = 2;
  return b;
}
