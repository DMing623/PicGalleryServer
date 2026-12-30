// SPDX-License-Identifier: MIT
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import sharp from "sharp";
import { db } from "@/db";
import { media, mediaPhash } from "@/db/schema";
import { hamming, hexWords, popcount32 } from "@/lib/phash";
import { resolveAlbum, scopeIds } from "../albums";
import type { AuthUser } from "../auth";
import { can } from "../auth";
import { dirs } from "../config";
import { E } from "../http";
import { computeHash, policyBlocks, pressure, saveHash, thumbBuffer } from "./index";

/**
 * 两个相册之间的相似度对比(project.md §6.19):找出 A 里「B 已经有同样或更好版本」的图片。
 *
 * 两级判定:pHash 初筛(快,但分不清画师系列里的「差分」)→ 缩略图 64×64 分块像素复核
 * (缩放 / 重压缩只会带来均匀的小误差;改了表情、文字、配色会让某些分块差异很大)。
 * 只有复核一致、且 B 中版本不差于 A 的,才进 redundantIds;其余交给人确认。
 */
const SIDE_LIMIT = 10_000;
const HASH_BUDGET = 600;
const MATCHES_PER_IMAGE = 20;
const VERIFY_LIMIT = 4000;
const SIG = 64;
const BLOCK = 8;
/** 分块平均差 / 整体平均差(0~255)超过任一阈值视为「差分 / 改动版」 */
const BLOCK_DIFF_MAX = 22;
const MEAN_DIFF_MAX = 10;
export const REPORT_TTL_MS = 24 * 3600_000;

const columns = {
  id: media.id, albumId: media.albumId, filename: media.filename, mime: media.mime, size: media.size,
  width: media.width, height: media.height, hash: media.hash,
};
interface Row { id: string; albumId: string | null; filename: string; mime: string | null; size: number; width: number | null; height: number | null; hash: string | null }

export interface CompareOptions {
  a: string;
  b: string;
  minSimilarity: number;
  recursive: boolean;
}

/** 解析一侧:相册代码或 _unsorted(未归类,需能浏览私有相册);返回可见范围内的图片 */
async function side(code: string, user: AuthUser, recursive: boolean) {
  const base = and(eq(media.kind, "image"), eq(media.status, "ready"), isNull(media.missingAt));
  if (code === "_unsorted") {
    if (!can(user, "browse.private")) throw E.notFound("相册不存在");
    const rows: Row[] = await db.select(columns).from(media).where(and(base, isNull(media.albumId))).orderBy(asc(media.id)).limit(SIDE_LIMIT + 1);
    return { code, name: "未归类", rows, codeOf: () => null as string | null };
  }
  const { t, album, allowed } = await resolveAlbum(code, user);
  const ids = scopeIds(t, album, recursive, allowed);
  const rows: Row[] = [];
  for (let i = 0; i < ids.length && rows.length <= SIDE_LIMIT; i += 200) {
    rows.push(...(await db.select(columns).from(media).where(and(base, inArray(media.albumId, ids.slice(i, i + 200)))).orderBy(asc(media.id)).limit(SIDE_LIMIT + 1 - rows.length)));
  }
  return { code: album.code, name: album.name, rows, codeOf: (id: string | null) => (id ? t.byId.get(id)?.code ?? null : null) };
}

/** 取指纹;缺的就地补算(总量受 budget 限制) */
async function hashes(rows: Row[], budget: { left: number }) {
  const out = new Map<string, string>();
  const known = new Set<string>();
  for (let i = 0; i < rows.length; i += 500) {
    const found = await db.select({ id: mediaPhash.mediaId, h: mediaPhash.hash }).from(mediaPhash).where(inArray(mediaPhash.mediaId, rows.slice(i, i + 500).map((r) => r.id)));
    for (const f of found) {
      known.add(f.id);
      if (f.h) out.set(f.id, f.h);
    }
  }
  const blocks = await policyBlocks();
  for (const r of rows) {
    if (known.has(r.id) || budget.left <= 0 || pressure() !== "normal") continue;
    budget.left--;
    const hex = await computeHash(r.id, blocks).catch(() => "");
    if (hex === null) continue;
    await saveHash(r.id, hex).catch(() => undefined);
    if (hex) out.set(r.id, hex);
  }
  return out;
}

function signatures() {
  const cache = new Map<string, Buffer | null>();
  return async (id: string): Promise<Buffer | null> => {
    const hit = cache.get(id);
    if (hit !== undefined) return hit;
    let sig: Buffer | null = null;
    try {
      const buf = await thumbBuffer(id);
      if (buf) sig = await sharp(buf, { failOn: "none", limitInputPixels: 64_000_000 }).flatten({ background: "#ffffff" }).toColourspace("srgb").resize(SIG, SIG, { fit: "fill" }).raw().toBuffer();
    } catch {
      sig = null;
    }
    cache.set(id, sig);
    if (cache.size > 1500) cache.delete(cache.keys().next().value as string);
    return sig;
  };
}

export function pixelDiff(x: Buffer, y: Buffer): { mean: number; block: number } {
  const ch = x.length / (SIG * SIG);
  const n = SIG / BLOCK;
  const sums = new Float64Array(n * n);
  for (let p = 0; p < SIG * SIG; p++) {
    let d = 0;
    for (let c = 0; c < ch; c++) d += Math.abs(x[p * ch + c] - y[p * ch + c]);
    sums[Math.floor(Math.floor(p / SIG) / BLOCK) * n + Math.floor((p % SIG) / BLOCK)] += d / ch;
  }
  let total = 0;
  let block = 0;
  for (const s of sums) {
    total += s;
    block = Math.max(block, s / (BLOCK * BLOCK));
  }
  return { mean: total / (SIG * SIG), block };
}

const pixels = (r: Row) => (r.width ?? 0) * (r.height ?? 0);
const ratio = (r: Row) => (r.width && r.height ? r.width / r.height : 0);

type Match = "same" | "variant" | "unverified";
interface Pair { a: Row; b: Row; similarity: number; identical: boolean; match: Match; aspectDiffers: boolean; quality: "a_lower" | "equal" | "a_higher" }

/** 以 A 为基准比较画质:像素数优先(2% 容差),同分辨率看文件体积 */
export function quality(a: { width: number | null; height: number | null; size: number }, b: { width: number | null; height: number | null; size: number }): Pair["quality"] {
  const pa = (a.width ?? 0) * (a.height ?? 0);
  const pb = (b.width ?? 0) * (b.height ?? 0);
  if (pb > pa * 1.02) return "a_lower";
  if (pa > pb * 1.02) return "a_higher";
  return b.size > a.size ? "a_lower" : b.size === a.size ? "equal" : "a_higher";
}

export async function compareAlbums(user: AuthUser, opts: CompareOptions) {
  if (opts.a === opts.b) throw E.badRequest("a 与 b 不能是同一个相册");
  if (pressure() === "high" || pressure() === "critical") throw E.tooMany("服务器内存紧张,请稍后再试", 30);
  const [A, B] = [await side(opts.a, user, opts.recursive), await side(opts.b, user, opts.recursive)];
  const truncated = A.rows.length > SIDE_LIMIT || B.rows.length > SIDE_LIMIT;
  let rowsA = A.rows.slice(0, SIDE_LIMIT);
  let rowsB = B.rows.slice(0, SIDE_LIMIT);
  // 递归且一方包含另一方时:重叠图片归给范围更小(更具体)的一侧,避免自己和自己配对
  const inA = new Set(rowsA.map((r) => r.id));
  const overlap = new Set(rowsB.filter((r) => inA.has(r.id)).map((r) => r.id));
  if (overlap.size) {
    if (rowsA.length >= rowsB.length) rowsA = rowsA.filter((r) => !overlap.has(r.id));
    else rowsB = rowsB.filter((r) => !overlap.has(r.id));
  }
  const budget = { left: HASH_BUDGET };
  const hb = await hashes(rowsB, budget); // B(系列相册)通常较小,优先补齐
  const ha = await hashes(rowsA, budget);

  const maxDist = 1 - opts.minSimilarity / 100;
  const listB = rowsB.filter((r) => hb.has(r.id)).map((r) => ({ r, h: hb.get(r.id)!, w: hexWords(hb.get(r.id)!.slice(0, 16)) }));
  const byContent = new Map<string, Row[]>();
  for (const r of rowsB) if (r.hash) byContent.set(r.hash, [...(byContent.get(r.hash) ?? []), r]);
  const sig = signatures();
  const pairs: Pair[] = [];
  let verified = 0;
  let work = 0;
  for (const a of rowsA) {
    const h = ha.get(a.id);
    const found = new Map<string, { b: Row; sim: number }>();
    for (const b of (a.hash && byContent.get(a.hash)) || []) found.set(b.id, { b, sim: 100 });
    if (h) {
      const w = hexWords(h.slice(0, 16));
      for (const x of listB) {
        // 64 位前缀粗筛(宽松阈值保证召回),命中再比完整指纹
        if ((popcount32(w[0] ^ x.w[0]) + popcount32(w[1] ^ x.w[1])) / 64 > maxDist + 0.12) continue;
        const { dist, bits } = hamming(h, x.h);
        if (bits && dist / bits <= maxDist && !found.has(x.r.id)) found.set(x.r.id, { b: x.r, sim: Math.round((1 - dist / bits) * 100) });
      }
      work += listB.length;
    }
    for (const { b, sim } of [...found.values()].sort((p, q) => q.sim - p.sim).slice(0, MATCHES_PER_IMAGE)) {
      const identical = !!a.hash && a.hash === b.hash;
      const aspectDiffers = !!ratio(a) && !!ratio(b) && Math.abs(ratio(a) / ratio(b) - 1) > 0.03;
      let match: Match = identical ? "same" : "unverified";
      if (!identical && verified < VERIFY_LIMIT) {
        verified++;
        const [x, y] = [await sig(a.id), await sig(b.id)];
        if (x && y && x.length === y.length) {
          const d = pixelDiff(x, y);
          match = d.block > BLOCK_DIFF_MAX || d.mean > MEAN_DIFF_MAX ? "variant" : "same";
        }
      }
      pairs.push({ a, b, similarity: sim, identical, match, aspectDiffers, quality: identical ? "equal" : quality(a, b) });
    }
    if (work > 200_000) {
      work = 0;
      await new Promise((r) => setImmediate(r));
    }
  }

  // A 侧结论只看它自己的直接匹配(不沿分组传递,避免「差分链」误删)
  const verdict = new Map<string, "redundant" | "review" | "keep">();
  for (const p of pairs) {
    const v = p.match === "same" && !p.aspectDiffers ? (p.identical || p.quality !== "a_higher" ? "redundant" : "keep") : "review";
    const prev = verdict.get(p.a.id);
    if (prev !== "redundant" && (v === "redundant" || v === "keep" || !prev)) verdict.set(p.a.id, v);
  }

  // 连通分量分组
  const parent = new Map<string, string>();
  const find = (k: string): string => {
    let r = k;
    while (parent.has(r)) r = parent.get(r)!;
    if (r !== k) parent.set(k, r);
    return r;
  };
  for (const p of pairs) {
    const x = find(`a${p.a.id}`);
    const y = find(`b${p.b.id}`);
    if (x !== y) parent.set(x, y);
  }
  const item = (r: Row, codeOf: (id: string | null) => string | null) => ({
    id: r.id, filename: r.filename, albumCode: codeOf(r.albumId), width: r.width, height: r.height, pixels: pixels(r), size: r.size, mime: r.mime,
    thumbUrl: `/api/v1/media/${r.id}/thumb`,
  });
  type Item = ReturnType<typeof item>;
  const groups = new Map<string, { a: Map<string, Item & { verdict: string }>; b: Map<string, Item>; pairs: Array<Record<string, unknown>> }>();
  for (const p of pairs) {
    const root = find(`a${p.a.id}`);
    let g = groups.get(root);
    if (!g) groups.set(root, (g = { a: new Map(), b: new Map(), pairs: [] }));
    g.a.set(p.a.id, { ...item(p.a, A.codeOf), verdict: verdict.get(p.a.id)! });
    g.b.set(p.b.id, item(p.b, B.codeOf));
    g.pairs.push({ a: p.a.id, b: p.b.id, similarity: p.similarity, identical: p.identical, match: p.match, aspectDiffers: p.aspectDiffers, quality: p.quality });
  }
  const ids = (v: string) => [...verdict].filter(([, x]) => x === v).map(([id]) => id);
  const redundantIds = ids("redundant");
  const unindexed = { a: rowsA.filter((r) => !ha.has(r.id)).length, b: rowsB.filter((r) => !hb.has(r.id)).length };
  return {
    a: { code: A.code, name: A.name },
    b: { code: B.code, name: B.name },
    params: { minSimilarity: opts.minSimilarity, recursive: opts.recursive },
    compared: { a: rowsA.length, b: rowsB.length },
    unindexed,
    truncated,
    summary: { groups: groups.size, pairs: pairs.length, redundant: redundantIds.length, review: ids("review").length, keep: ids("keep").length },
    redundantIds,
    hint:
      "redundantIds 是相册 a 中可删除的图片(b 里已有内容一致且不差于它的版本);verdict=review 的是差分 / 裁剪 / 未复核,请看图确认。删除:POST /api/v1/media/batch {\"action\":\"delete\",\"ids\":[…]}(需 media.delete)。" +
      (unindexed.a || unindexed.b ? " 仍有图片未建指纹(unindexed),稍后再调用一次可补齐。" : ""),
    groups: [...groups.values()].map((g) => ({ a: [...g.a.values()], b: [...g.b.values()], pairs: g.pairs })),
  };
}

/* ---------- 大结果写文件 ---------- */

const owner = (userId: string) => createHash("sha256").update(userId).digest("hex").slice(0, 16);
const reportFile = (userId: string, id: string) => path.join(dirs.reports, `${owner(userId)}-${id}.json`);

export async function saveReport(userId: string, json: string) {
  await fs.mkdir(dirs.reports, { recursive: true });
  for (const name of await fs.readdir(dirs.reports)) {
    const f = path.join(dirs.reports, name);
    const st = await fs.stat(f).catch(() => null);
    if (st && Date.now() - st.mtimeMs > REPORT_TTL_MS) await fs.rm(f, { force: true });
  }
  const id = randomBytes(12).toString("hex");
  await fs.writeFile(reportFile(userId, id), json, { mode: 0o600 });
  return { id, url: `/api/v1/similar/reports/${id}`, bytes: Buffer.byteLength(json), expiresAt: new Date(Date.now() + REPORT_TTL_MS).toISOString() };
}

/** 只有生成者能读;过期按不存在处理 */
export async function readReport(userId: string, id: string): Promise<string> {
  if (!/^[0-9a-f]{24}$/.test(id)) throw E.notFound("报告不存在");
  const f = reportFile(userId, id);
  const st = await fs.stat(f).catch(() => null);
  if (!st || Date.now() - st.mtimeMs > REPORT_TTL_MS) throw E.notFound("报告不存在或已过期");
  return fs.readFile(f, "utf8");
}
