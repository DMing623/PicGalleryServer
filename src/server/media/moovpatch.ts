// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/**
 * `moov` 原地无损规范化(纯 Node 实现,无项目内依赖,可直接单测)。
 *
 * 背景:部分封装器(如 "Twitter-vork muxer")在 `major_brand=isom` 的文件里写入了
 *   - `ctts` version=1(有符号负偏移),
 *   - `cslg` Box,
 *   - 且完全没有 `edts/elst`,
 * 对依赖 isom 规范或 edit list 校准负偏移的解复用器(Safari/WebKit、部分移动端硬件解码器)会造成 PTS 跳变、
 * 画面定格或无法起播。这类文件的 `moov` 往往已经位于 `mdat` 之前(通过了 Fast Start 检测),
 * 因此只需把 `moov` 本身改成标准结构,而不必拷贝数 GB 的 `mdat`。
 *
 * 关键不变量:**修补后的 `moov` 字节数与原来精确相等**,因此 `mdat` 起始位置与全部 `stco/co64` 偏移保持有效。
 *
 * 两种修补方式(按优先级):
 *  1. `edts`:把 `ctts` 降级为 version 0 并整体平移 `shift = -minOffset`,在该 trak 中插入标准
 *     `edts/elst(v0)`(media_time = shift)把首帧显示时间对齐回原值;所需的 36 字节由移除 `cslg`(32B)与
 *     `iods`(21B,可选 Box)腾出,剩余空间用 `free` Box 补齐。无法恰好补齐(余量 1~7 字节或为负)时退回方式 2。
 *  2. `inplace`:`ctts` 降级为 version 0 并平移,`cslg` 类型名原地改为 `free`(长度不变)。
 *     不含 edit list,整体显示时间相对音频后移 `shift`(通常 30~70ms)。
 */

export interface MoovPatchResult {
  /** 与输入等长的 moov 字节(未修补时与输入内容相同) */
  buf: Buffer;
  changed: boolean;
  mode: "none" | "edts" | "inplace";
  /** 被修补的 trak 数量 */
  tracks: number;
  /** 第一个被修补 trak 的平移量(该 trak 的 mdhd 时间刻度) */
  shift: number;
}

interface Node {
  type: string;
  /** 叶子 Box 的负载;容器 Box 为 null */
  payload: Buffer | null;
  children: Node[] | null;
}

const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts"]);
const MAX_DEPTH = 8;

function parseBoxes(buf: Buffer, start: number, end: number, depth: number): Node[] | null {
  if (depth > MAX_DEPTH) return null;
  const out: Node[] = [];
  let pos = start;
  while (pos < end) {
    if (pos + 8 > end) return null;
    const size = buf.readUInt32BE(pos);
    // size=0(延伸到末尾)与 size=1(64 位长度)在 moov 内部极少出现:直接放弃修补,保持原样
    if (size < 8 || pos + size > end) return null;
    const type = buf.toString("latin1", pos + 4, pos + 8);
    if (CONTAINERS.has(type)) {
      const children = parseBoxes(buf, pos + 8, pos + size, depth + 1);
      if (!children) return null;
      out.push({ type, payload: null, children });
    } else {
      out.push({ type, payload: buf.subarray(pos + 8, pos + size), children: null });
    }
    pos += size;
  }
  return out;
}

function sizeOf(n: Node): number {
  if (n.payload) return 8 + n.payload.length;
  let s = 8;
  for (const c of n.children ?? []) s += sizeOf(c);
  return s;
}

function writeNode(n: Node, out: Buffer, pos: number): number {
  const size = sizeOf(n);
  out.writeUInt32BE(size, pos);
  out.write(n.type, pos + 4, 4, "latin1");
  let p = pos + 8;
  if (n.payload) {
    n.payload.copy(out, p);
    p += n.payload.length;
  } else {
    for (const c of n.children ?? []) p = writeNode(c, out, p);
  }
  return p;
}

const child = (n: Node | undefined, type: string): Node | undefined => n?.children?.find((c) => c.type === type);

/** mdhd / mvhd 的 timescale(两者 version 与时间字段布局相同) */
function readTimescale(box: Buffer | null | undefined): number {
  if (!box || box.length < 16) return 0;
  if (box[0] === 1) return box.length >= 24 ? box.readUInt32BE(20) : 0;
  return box.readUInt32BE(12);
}

function readTkhdDuration(tkhd: Buffer | null | undefined): number {
  if (!tkhd) return 0;
  if (tkhd[0] === 1) {
    if (tkhd.length < 36) return 0;
    const big = tkhd.readBigUInt64BE(28);
    return big > BigInt(Number.MAX_SAFE_INTEGER) ? 0 : Number(big);
  }
  return tkhd.length >= 24 ? tkhd.readUInt32BE(20) : 0;
}

interface CttsFix {
  trak: Node;
  ctts: Buffer;
  entries: number;
  shift: number;
}

const stblOf = (trak: Node) => child(child(child(trak, "mdia"), "minf"), "stbl");

/** 在 trak 中查找需要修补的 ctts(version=1 且存在负偏移,且 trak 尚无 edts) */
function findCttsFix(trak: Node): CttsFix | null {
  if (child(trak, "edts")) return null;
  const ctts = child(stblOf(trak), "ctts")?.payload;
  if (!ctts || ctts.length < 8 || ctts[0] !== 1) return null;
  const entries = ctts.readUInt32BE(4);
  if (entries === 0 || 8 + entries * 8 > ctts.length) return null;
  let min = 0;
  for (let i = 0; i < entries; i++) {
    const off = ctts.readInt32BE(8 + i * 8 + 4);
    if (off < min) min = off;
  }
  if (min >= 0) return null;
  const shift = -min;
  if (shift > 0x7fffffff) return null;
  return { trak, ctts, entries, shift };
}

function applyCtts(fix: CttsFix) {
  const { ctts, entries, shift } = fix;
  for (let i = 0; i < entries; i++) {
    const p = 8 + i * 8 + 4;
    ctts.writeUInt32BE((ctts.readInt32BE(p) + shift) >>> 0, p);
  }
  ctts[0] = 0; // version 1 → 0(偏移均已非负)
}

function makeEdts(segmentDuration: number, mediaTime: number): Node {
  const p = Buffer.alloc(20);
  p.writeUInt32BE(0, 0); // version/flags
  p.writeUInt32BE(1, 4); // entry_count
  p.writeUInt32BE(segmentDuration >>> 0, 8);
  p.writeInt32BE(mediaTime, 12);
  p.writeUInt16BE(1, 16); // media_rate_integer
  p.writeUInt16BE(0, 18); // media_rate_fraction
  return { type: "edts", payload: null, children: [{ type: "elst", payload: p, children: null }] };
}

function parseMoov(buf: Buffer): Node | null {
  if (buf.length < 16 || buf.toString("latin1", 4, 8) !== "moov" || buf.readUInt32BE(0) !== buf.length) return null;
  const root = parseBoxes(buf, 0, buf.length, 0);
  return root && root.length === 1 && root[0].type === "moov" ? root[0] : null;
}

const fixesOf = (moovNode: Node) =>
  (moovNode.children ?? []).filter((c) => c.type === "trak").map(findCttsFix).filter((f): f is CttsFix => !!f);

/**
 * 规范化一个完整的 `moov` Box(含 8 字节头)。输入不会被修改;输出始终与输入等长。
 * 无需修补、结构异常或任何一步不满足约束时返回 `changed=false` 与输入的拷贝。
 */
export function normalizeMoov(moov: Buffer): MoovPatchResult {
  const none = (): MoovPatchResult => ({ buf: Buffer.from(moov), changed: false, mode: "none", tracks: 0, shift: 0 });

  // ---- 方式 1:edts(在独立拷贝上重建 Box 树) ----
  const planE = Buffer.from(moov);
  const moovE = parseMoov(planE);
  if (!moovE) return none();
  const fixesE = fixesOf(moovE);
  if (!fixesE.length) return none();

  const mvTs = readTimescale(child(moovE, "mvhd")?.payload);
  let ok = mvTs > 0;
  for (const fix of fixesE) {
    if (!ok) break;
    const mdTs = readTimescale(child(child(fix.trak, "mdia"), "mdhd")?.payload);
    const dur = readTkhdDuration(child(fix.trak, "tkhd")?.payload);
    const seg = mdTs > 0 ? dur - Math.round((fix.shift * mvTs) / mdTs) : 0;
    if (dur <= 0 || seg <= 0 || seg > 0xffffffff) {
      ok = false;
      break;
    }
    applyCtts(fix);
    const stbl = stblOf(fix.trak)!;
    stbl.children = (stbl.children ?? []).filter((c) => c.type !== "cslg");
    const kids = fix.trak.children ?? [];
    const at = kids.findIndex((c) => c.type === "mdia");
    kids.splice(at < 0 ? kids.length : at, 0, makeEdts(seg, fix.shift));
    fix.trak.children = kids;
  }
  if (ok) {
    moovE.children = (moovE.children ?? []).filter((c) => c.type !== "iods");
    const pad = moov.length - sizeOf(moovE);
    if (pad === 0 || pad >= 8) {
      if (pad >= 8) (moovE.children ??= []).push({ type: "free", payload: Buffer.alloc(pad - 8), children: null });
      const out = Buffer.alloc(moov.length);
      if (writeNode(moovE, out, 0) === moov.length) {
        return { buf: out, changed: true, mode: "edts", tracks: fixesE.length, shift: fixesE[0].shift };
      }
    }
  }

  // ---- 方式 2:inplace(长度恒等,不插入 edit list) ----
  const planA = Buffer.from(moov);
  const moovA = parseMoov(planA);
  if (!moovA) return none();
  const fixesA = fixesOf(moovA);
  if (!fixesA.length) return none();
  for (const fix of fixesA) {
    applyCtts(fix);
    const cslg = child(stblOf(fix.trak), "cslg");
    if (cslg?.payload) {
      // payload 是 planA 的子视图:Box 类型名位于其前 4 字节
      planA.write("free", cslg.payload.byteOffset - planA.byteOffset - 4, 4, "latin1");
    }
  }
  return { buf: planA, changed: true, mode: "inplace", tracks: fixesA.length, shift: fixesA[0].shift };
}

/** 判断一个 moov 是否需要规范化(仅解析,不产生输出拷贝) */
export function moovNeedsNormalize(moov: Buffer): boolean {
  const node = parseMoov(moov);
  return !!node && fixesOf(node).length > 0;
}
