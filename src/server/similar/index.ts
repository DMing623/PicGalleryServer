// SPDX-License-Identifier: MIT
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, asc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import sharp from "sharp";
import { db } from "@/db";
import { media, mediaPhash } from "@/db/schema";
import { BLOCK_BITS, COARSE_MAX_DIST, GRID, hamming, hexWords, maxRatio, phashHex, pickBlocks, popcount32, type Blocks } from "@/lib/phash";
import { dirs } from "../config";
import { E } from "../http";
import { memoryLimitBytes } from "../metrics";
import { queueStats } from "../queue";
import { fetchRemoteDerived } from "../storage/derived-remote";

/**
 * 「找相似」服务(感知哈希 pHash,算法与取舍见 lib/phash.ts 与 project.md §6.19)。
 *
 * 三层结构与降级:
 *  - 索引器(后台):给 status=ready 的图片补算哈希(只读 thumb 小图,不碰原文件)。自适应批量(AIMD:事件循环被拖慢就减半),
 *    转码队列忙时只做小批量,内存压力 elevated 时放慢,high / critical 时完全暂停;
 *  - 内存索引(首选):每张图仅 24 字节(8 字节 64 位前缀 + 16 字节 id),预算 = 内存上限的 3%(8~96MB),
 *    典型 1GB 容器可容纳百万级;粗筛(汉明距离 ≤22)→ 取完整哈希精排;
 *  - 流式扫描(降级):图片多到放不进预算 / 内存压力 high 时不建索引,从数据库按主键分页(每页 4000)流式比较,常数内存,
 *    带时间预算(1.2~2.5 秒),超时返回已扫描部分并标记 partial;critical 时直接提示稍后重试(不做任何计算)。
 * 哈希位数(64/128/256)随图片总数与内存上限自动选择,新旧哈希按公共前缀可比较,所以不需要迁移或全量重算。
 */

const ID_SLOT = 16;
const SLOT_BYTES = 8 + ID_SLOT;
const CANDIDATES = 400;
const MAX_RESULTS = 200;
const RANK_TTL_MS = 90_000;
const STREAM_PAGE = 4000;

interface Idx {
  n: number;
  cap: number;
  w: Uint32Array;
  ids: Uint8Array;
  builtAt: number;
}

interface Ranked {
  id: string;
  dist: number;
  bits: number;
}

export interface SimilarState {
  tier: "memory" | "stream" | "busy";
  /** 流式扫描超时,只比较了一部分图片 */
  partial: boolean;
  /** 已建立指纹的图片数 / 图片总数(后台索引器仍在补算时 indexed < total) */
  indexed: number;
  total: number;
  bits: number;
  pressure: string;
  note?: string;
}

interface Ix {
  timer: ReturnType<typeof setTimeout> | null;
  expectedAt: number;
  delay: number;
  batch: number;
  errors: number;
  afterId: string;
  lastOrphanSweep: number;
  /** 本轮从头扫描开始后又收到过唤醒:轮末不能长睡眠(新图 id 可能落在游标之前) */
  pending: boolean;
}

interface State {
  idx: Idx | null;
  building: Promise<void> | null;
  stale: boolean;
  gen: number;
  rank: Map<string, { at: number; gen: number; ranked: Ranked[]; tier: SimilarState["tier"]; partial: boolean; bits: number }>;
  counts: { at: number; images: number; hashed: number };
  ix: Ix;
}

const g = globalThis as typeof globalThis & { __pgsSimilar?: State };
const S: State = (g.__pgsSimilar ??= {
  idx: null,
  building: null,
  stale: false,
  gen: 0,
  rank: new Map(),
  counts: { at: 0, images: 0, hashed: 0 },
  ix: { timer: null, expectedAt: 0, delay: 0, batch: 8, errors: 0, afterId: "", lastOrphanSweep: 0, pending: false },
});

/* ---------- 环境感知 ---------- */

export function pressure(): string {
  try {
    return String(queueStats().admission.pressureState);
  } catch {
    return "normal";
  }
}

function memLimit(): number {
  return memoryLimitBytes() ?? os.totalmem();
}

/** 内存索引预算:内存上限的 3%,夹在 8~96MB */
function indexBudgetBytes(): number {
  return Math.min(96 * 1048576, Math.max(8 * 1048576, Math.floor(memLimit() * 0.03)));
}

function maxSlots(): number {
  return Math.floor(indexBudgetBytes() / SLOT_BYTES);
}

async function counts(force = false): Promise<State["counts"]> {
  const c = S.counts;
  if (!force && Date.now() - c.at < 30_000) return c;
  const [a] = await db
    .select({ n: sql<number>`CAST(count(*) AS INTEGER)` })
    .from(media)
    .where(and(eq(media.kind, "image"), eq(media.status, "ready"), isNull(media.missingAt)));
  const [b] = await db
    .select({ n: sql<number>`CAST(count(*) AS INTEGER)` })
    .from(mediaPhash)
    .where(gt(mediaPhash.bits, 0));
  S.counts = { at: Date.now(), images: Number(a?.n ?? 0), hashed: Number(b?.n ?? 0) };
  return S.counts;
}

export async function policyBlocks(): Promise<Blocks> {
  const c = await counts();
  return pickBlocks(c.images, memLimit());
}

/* ---------- 计算与存储 ---------- */

export async function thumbBuffer(id: string): Promise<Buffer | null> {
  try {
    return await fs.readFile(path.join(dirs.derived, id.slice(0, 2), `${id}.thumb.webp`));
  } catch {
    const r = await fetchRemoteDerived(id, "thumb").catch(() => null);
    return r?.buf ?? null;
  }
}

/** 读取 thumb → 32×32 灰度 → pHash;读不到派生图返回 null(稍后重试),解码失败抛错(记为无法计算) */
export async function computeHash(id: string, blocks: Blocks): Promise<string | null> {
  const buf = await thumbBuffer(id);
  return buf ? hashBuffer(buf, blocks) : null;
}

async function hashBuffer(buf: Buffer | string, blocks: Blocks): Promise<string> {
  const { data, info } = await sharp(buf, { failOn: "none", limitInputPixels: 64_000_000 })
    .flatten({ background: "#ffffff" })
    .resize(GRID, GRID, { fit: "fill", kernel: "lanczos3" })
    .toColourspace("b-w")
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.channels !== 1 || data.length !== GRID * GRID) throw new Error("unexpected raw layout");
  return phashHex(data, blocks);
}

export async function saveHash(id: string, hex: string) {
  const row = { mediaId: id, bits: hex ? hex.length * 4 : 0, hash: hex, computedAt: new Date() };
  await db.insert(mediaPhash).values(row).onConflictDoUpdate({ target: mediaPhash.mediaId, set: { bits: row.bits, hash: row.hash, computedAt: row.computedAt } });
  if (hex) {
    S.counts.hashed++;
    appendIndex(id, hex);
  }
}

/** 往索引里加一项;超过内存预算返回 false */
function addTo(ix: Idx, id: string, hex: string): boolean {
  if (id.length > ID_SLOT || !/^[\x20-\x7e]+$/.test(id)) return true; // 不适合定长槽的 id 不入索引(流式扫描仍能找到)
  if (ix.n >= ix.cap) {
    const next = Math.min(maxSlots(), Math.max(1024, ix.cap * 2));
    if (ix.cap >= next) return false;
    const w = new Uint32Array(next * 2);
    w.set(ix.w);
    const ids = new Uint8Array(next * ID_SLOT);
    ids.set(ix.ids);
    ix.w = w;
    ix.ids = ids;
    ix.cap = next;
  }
  const words = hexWords(hex.slice(0, 16));
  ix.w[ix.n * 2] = words[0];
  ix.w[ix.n * 2 + 1] = words[1];
  ix.ids.fill(0, ix.n * ID_SLOT, (ix.n + 1) * ID_SLOT);
  ix.ids.set(Buffer.from(id, "latin1"), ix.n * ID_SLOT);
  ix.n++;
  return true;
}

function appendIndex(id: string, hex: string) {
  if (S.building) S.stale = true; // 构建期间算出的新哈希可能没赶上这次构建,稍后补建
  if (S.idx && !addTo(S.idx, id, hex)) S.idx = null; // 超过预算:放弃内存索引,查询改走流式扫描
}

/** 媒体被重新处理 / 内容可能变化:删除旧指纹,让索引器重算;内存索引标记为过期(后台重建,期间仍可用) */
export function similarInvalidate(id: string): void {
  S.gen++;
  S.stale = true;
  S.rank.clear();
  void db.delete(mediaPhash).where(eq(mediaPhash.mediaId, id)).then(() => wake(), () => undefined);
}

/* ---------- 内存索引 ---------- */

async function buildIndex(): Promise<void> {
  const c = await counts(true);
  const slots = maxSlots();
  S.stale = false;
  if (c.hashed > slots) {
    S.idx = null; // 放不下:走流式扫描
    return;
  }
  const cap = Math.max(1024, Math.min(slots, Math.ceil(c.hashed * 1.25) + 256));
  const ix: Idx = { n: 0, cap, w: new Uint32Array(cap * 2), ids: new Uint8Array(cap * ID_SLOT), builtAt: Date.now() };
  let last = "";
  for (;;) {
    const rows = await db
      .select({ id: mediaPhash.mediaId, h: sql<string>`substr(${mediaPhash.hash}, 1, 16)` })
      .from(mediaPhash)
      .where(and(gt(mediaPhash.bits, 0), gt(mediaPhash.mediaId, last)))
      .orderBy(asc(mediaPhash.mediaId))
      .limit(STREAM_PAGE);
    if (!rows.length) break;
    for (const r of rows) {
      if (!addTo(ix, r.id, r.h)) {
        S.idx = null;
        return;
      }
    }
    last = rows[rows.length - 1].id;
    await new Promise((r) => setImmediate(r));
  }
  ix.builtAt = Date.now();
  S.idx = ix;
}

async function ensureIndex(): Promise<Idx | null> {
  if (S.idx && S.stale && Date.now() - S.idx.builtAt > 60_000 && !S.building && pressure() === "normal") {
    S.building = buildIndex().finally(() => (S.building = null));
  }
  if (S.idx) return S.idx;
  if (!S.building) S.building = buildIndex().finally(() => (S.building = null));
  await S.building.catch(() => undefined);
  return S.idx;
}

/** 内存压力 high:释放内存索引 */
function dropIndexIfPressured(p: string) {
  if ((p === "high" || p === "critical") && S.idx) S.idx = null;
}

/* ---------- 查询 ---------- */

async function ensureQueryHash(id: string): Promise<string> {
  const [row] = await db.select().from(mediaPhash).where(eq(mediaPhash.mediaId, id)).limit(1);
  if (row && row.bits > 0) return row.hash;
  if (row && row.bits === 0) throw E.badRequest("这张图片无法计算相似指纹(可能已损坏或没有缩略图)");
  const [m] = await db.select({ kind: media.kind, status: media.status }).from(media).where(eq(media.id, id)).limit(1);
  if (!m || m.kind !== "image") throw E.badRequest("只有图片支持「找相似」");
  if (m.status !== "ready") throw E.conflict("图片仍在处理中,稍后再试");
  let hex: string | null;
  try {
    hex = await computeHash(id, await policyBlocks());
  } catch {
    await saveHash(id, "").catch(() => undefined);
    throw E.badRequest("这张图片无法计算相似指纹(可能已损坏或没有缩略图)");
  }
  if (!hex) throw E.conflict("缩略图尚未就绪,稍后再试");
  await saveHash(id, hex);
  return hex;
}

/** 在内存索引里按 64 位前缀粗筛,返回按距离升序的候选 id */
function coarseScan(ix: Idx, q0: number, q1: number, selfId: string): string[] {
  const buckets: number[][] = Array.from({ length: COARSE_MAX_DIST + 1 }, () => []);
  const w = ix.w;
  for (let i = 0, n = ix.n; i < n; i++) {
    const d = popcount32(w[i * 2] ^ q0) + popcount32(w[i * 2 + 1] ^ q1);
    if (d <= COARSE_MAX_DIST) {
      const b = buckets[d];
      if (b.length < CANDIDATES) b.push(i);
    }
  }
  const out: string[] = [];
  for (const b of buckets) {
    for (const slot of b) {
      const id = Buffer.from(ix.ids.buffer, ix.ids.byteOffset + slot * ID_SLOT, ID_SLOT).toString("latin1").replace(/\0+$/, "");
      if (id !== selfId) out.push(id);
      if (out.length >= CANDIDATES) return out;
    }
  }
  return out;
}

/** 从数据库流式分页比较(常数内存),带时间预算 */
async function streamScan(q0: number, q1: number, selfId: string, budgetMs: number): Promise<{ ids: string[]; partial: boolean }> {
  const deadline = Date.now() + budgetMs;
  const buckets: string[][] = Array.from({ length: COARSE_MAX_DIST + 1 }, () => []);
  let last = "";
  let partial = false;
  for (;;) {
    const rows = await db
      .select({ id: mediaPhash.mediaId, h: sql<string>`substr(${mediaPhash.hash}, 1, 16)` })
      .from(mediaPhash)
      .where(and(gt(mediaPhash.bits, 0), gt(mediaPhash.mediaId, last)))
      .orderBy(asc(mediaPhash.mediaId))
      .limit(STREAM_PAGE);
    if (!rows.length) break;
    for (const r of rows) {
      if (r.id === selfId) continue;
      const a = parseInt(r.h.slice(0, 8), 16) >>> 0;
      const b = parseInt(r.h.slice(8, 16), 16) >>> 0;
      const d = popcount32(a ^ q0) + popcount32(b ^ q1);
      if (d <= COARSE_MAX_DIST && buckets[d].length < CANDIDATES) buckets[d].push(r.id);
    }
    last = rows[rows.length - 1].id;
    if (rows.length < STREAM_PAGE) break;
    if (Date.now() > deadline) {
      partial = true;
      break;
    }
    await new Promise((r) => setImmediate(r));
  }
  return { ids: buckets.flat().slice(0, CANDIDATES), partial };
}

export async function rankSimilar(id: string): Promise<{ ranked: Ranked[]; state: SimilarState }> {
  const c = await counts();
  const p = pressure();
  const base = { indexed: c.hashed, total: c.images, pressure: p };
  const hit = S.rank.get(id);
  if (hit && hit.gen === S.gen && Date.now() - hit.at < RANK_TTL_MS) {
    return { ranked: hit.ranked, state: { tier: hit.tier, partial: hit.partial, bits: hit.bits, ...base } };
  }
  if (p === "critical") {
    return { ranked: [], state: { tier: "busy", partial: false, bits: 0, ...base, note: "服务器内存非常紧张,已暂停相似搜索,请稍后再试" } };
  }
  dropIndexIfPressured(p);
  const qhex = await ensureQueryHash(id);
  const { ranked: top, tier, partial } = await rankHash(qhex, id, p);
  S.rank.set(id, { at: Date.now(), gen: S.gen, ranked: top, tier, partial, bits: qhex.length * 4 });
  if (S.rank.size > 40) S.rank.delete(S.rank.keys().next().value as string);
  const note = partial ? "图片很多,本次只比较了一部分,结果可能不完整" : c.hashed < c.images ? `指纹仍在后台建立(${c.hashed}/${c.images}),结果会逐步更完整` : undefined;
  return { ranked: top, state: { tier, partial, bits: qhex.length * 4, ...base, ...(note ? { note } : {}) } };
}

/** 用给定指纹在库里排名(库内图片与临时上传图共用) */
async function rankHash(qhex: string, id: string, p: string): Promise<{ ranked: Ranked[]; tier: SimilarState["tier"]; partial: boolean }> {
  const qw = hexWords(qhex);
  let ids: string[];
  let tier: SimilarState["tier"] = "memory";
  let partial = false;
  const ix = p === "high" ? null : await ensureIndex();
  if (ix) ids = coarseScan(ix, qw[0], qw[1], id);
  else {
    tier = "stream";
    const r = await streamScan(qw[0], qw[1], id, p === "high" ? 1200 : 2500);
    ids = r.ids;
    partial = r.partial;
  }
  // 精排:取完整哈希,按公共前缀块比较
  const ranked: Ranked[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const rows = await db.select({ id: mediaPhash.mediaId, h: mediaPhash.hash }).from(mediaPhash).where(inArray(mediaPhash.mediaId, chunk));
    for (const r of rows) {
      if (!r.h) continue;
      const { dist, bits } = hamming(qhex, r.h);
      if (bits >= BLOCK_BITS && dist / bits <= maxRatio(bits)) ranked.push({ id: r.id, dist, bits });
    }
  }
  ranked.sort((a, b) => a.dist / a.bits - b.dist / b.bits || (a.id < b.id ? -1 : 1));
  return { ranked: ranked.slice(0, MAX_RESULTS), tier, partial };
}

/** 以图搜图(A6):临时图片只算指纹,不落库 */
export async function rankUploaded(file: string): Promise<Ranked[]> {
  const p = pressure();
  if (p === "critical") throw E.tooMany("服务器内存非常紧张,请稍后再试", 30);
  let qhex: string;
  try {
    qhex = await hashBuffer(file, await policyBlocks());
  } catch {
    throw E.badRequest("无法解码这张图片");
  }
  return (await rankHash(qhex, "", p)).ranked;
}

/** 库内查重(A6):指纹距离比 ≤ 4% 的图片归为一组;一次最多比较 5000 张 */
export async function findDuplicates(albumId: string | null | undefined): Promise<{ groups: string[][]; compared: number; truncated: boolean }> {
  const LIMIT = 5000;
  // 后台索引器还没补到的图片就地补算(每次最多 300 张),结果不依赖索引进度
  const missing = await db
    .select({ id: media.id })
    .from(media)
    .leftJoin(mediaPhash, eq(media.id, mediaPhash.mediaId))
    .where(and(eq(media.kind, "image"), eq(media.status, "ready"), isNull(media.missingAt), isNull(mediaPhash.mediaId), albumId ? eq(media.albumId, albumId) : undefined))
    .limit(300);
  if (missing.length && pressure() === "normal") {
    const blocks = await policyBlocks();
    for (const m of missing) {
      const hex = await computeHash(m.id, blocks).catch(() => "");
      if (hex !== null) await saveHash(m.id, hex).catch(() => undefined);
    }
  }
  const rows = await db
    .select({ id: mediaPhash.mediaId, h: mediaPhash.hash })
    .from(mediaPhash)
    .innerJoin(media, eq(media.id, mediaPhash.mediaId))
    .where(and(gt(mediaPhash.bits, 0), eq(media.status, "ready"), isNull(media.missingAt), albumId ? eq(media.albumId, albumId) : undefined))
    .limit(LIMIT + 1);
  const list = rows.slice(0, LIMIT);
  const words = list.map((r) => hexWords(r.h));
  const parent = list.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < list.length; i++) {
    for (let k = i + 1; k < list.length; k++) {
      // 先用 64 位前缀粗筛,命中再做完整比较
      if (popcount32(words[i][0] ^ words[k][0]) + popcount32(words[i][1] ^ words[k][1]) > 4) continue;
      const { dist, bits } = hamming(list[i].h, list[k].h);
      if (bits && dist / bits <= 0.04) parent[find(k)] = find(i);
    }
    if (i % 200 === 199) await new Promise((r) => setImmediate(r));
  }
  const groups = new Map<number, string[]>();
  list.forEach((r, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), r.id]));
  return { groups: [...groups.values()].filter((g) => g.length > 1), compared: list.length, truncated: rows.length > LIMIT };
}

/* ---------- 后台索引器 ---------- */

async function hashOne(id: string, blocks: Blocks): Promise<void> {
  try {
    const hex = await computeHash(id, blocks);
    if (hex) await saveHash(id, hex);
  } catch {
    await saveHash(id, "").catch(() => undefined); // 无法解码:记为不可计算,不再重试
  }
}

function schedule(ms: number) {
  if (S.ix.timer) clearTimeout(S.ix.timer);
  S.ix.delay = ms;
  S.ix.expectedAt = Date.now() + ms;
  S.ix.timer = setTimeout(() => void tick(), ms);
  S.ix.timer.unref?.();
}

/** 有新图片 / 重新处理后唤醒索引器(若它正在长睡眠) */
export function wake(): void {
  S.ix.pending = true;
  if (S.ix.timer && S.ix.delay > 4000) schedule(3000);
}

async function tick(): Promise<void> {
  const ix = S.ix;
  const lateness = Date.now() - ix.expectedAt;
  let next = 2000;
  try {
    const p = pressure();
    dropIndexIfPressured(p);
    if (p === "high" || p === "critical") return void (next = 30_000);
    const qs = queueStats();
    const busy = qs.running + qs.waiting > 0;
    let batch = ix.batch;
    // AIMD:定时器被明显拖慢(事件循环忙)→ 减半;顺畅 → 缓增
    if (lateness > 250) batch = ix.batch = Math.max(4, batch >> 1);
    else ix.batch = Math.min(48, batch + 4);
    if (p === "elevated" || busy) batch = Math.min(batch, 4);
    if (!ix.afterId) ix.pending = false; // 从头开始的一轮:此前的唤醒都会被这轮覆盖
    const rows = await db
      .select({ id: media.id })
      .from(media)
      .leftJoin(mediaPhash, eq(mediaPhash.mediaId, media.id))
      .where(and(eq(media.kind, "image"), eq(media.status, "ready"), isNull(media.missingAt), isNull(mediaPhash.mediaId), gt(media.id, ix.afterId)))
      .orderBy(asc(media.id))
      .limit(batch);
    if (!rows.length) {
      ix.afterId = ""; // 扫完一轮:下一轮从头(会重试之前因缩略图缺失而跳过的)
      next = ix.pending ? 3000 : 300_000;
      await sweepOrphans();
      await counts(true);
      return;
    }
    const blocks = await policyBlocks();
    const t0 = Date.now();
    for (const r of rows) {
      await hashOne(r.id, blocks);
      ix.afterId = r.id;
      if (Date.now() - t0 > 400) break;
    }
    ix.errors = 0;
    next = p === "elevated" ? 10_000 : busy ? 5000 : 250;
  } catch {
    ix.errors = Math.min(6, ix.errors + 1);
    next = Math.min(120_000, 2000 * 2 ** ix.errors); // 指数退避
  } finally {
    schedule(next);
  }
}

async function sweepOrphans() {
  if (Date.now() - S.ix.lastOrphanSweep < 3600_000) return;
  S.ix.lastOrphanSweep = Date.now();
  await db.delete(mediaPhash).where(sql`${mediaPhash.mediaId} NOT IN (SELECT id FROM pgs_media)`);
}

/** 启动后台索引器(ready.ts 调用;启动 30 秒后才开始,避免和启动期恢复任务抢资源) */
export function startSimilarIndexer(): void {
  if (S.ix.timer) return;
  schedule(30_000);
}

/** 供 /status 或测试观察 */
export function similarStatus() {
  const p = pressure();
  return { indexed: S.counts.hashed, total: S.counts.images, tier: S.idx ? "memory" : "stream", pausedReason: p === "normal" ? null : `内存压力 ${p}`, indexSlots: S.idx?.n ?? 0, indexCap: S.idx?.cap ?? 0, budgetMB: Math.round(indexBudgetBytes() / 1048576), batch: S.ix.batch, ...S.counts };
}

/** 重建内存索引(P5):丢弃索引与排名缓存,下次查询按库内指纹重建;同时清掉「无法计算」记录让后台重试 */
export async function rebuildSimilarIndex(): Promise<{ retried: number }> {
  S.idx = null;
  S.rank.clear();
  S.counts.at = 0;
  const r = await db.delete(mediaPhash).where(eq(mediaPhash.bits, 0)).returning({ id: mediaPhash.mediaId });
  wake();
  return { retried: r.length };
}
