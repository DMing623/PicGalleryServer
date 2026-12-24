// SPDX-License-Identifier: MIT
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { childEnv, config, dirs } from "../config";
import { limiter } from "../queue";
import { driverFor, materialize } from "../storage";
import { inspectMp4File, isMp4Candidate, parseMp4BoxesFromBuffer } from "./mp4";
import { moovNeedsNormalize, normalizeMoov } from "./moovpatch";

/**
 * MP4 Fast Start 派生文件缓存与无损重封装服务:
 *  - 派生文件位置: DATA_DIR/cache/video/<id前2位>/<id>.<ver12>.faststart.mp4
 *  - 缓存键版本 <ver12>: 由「内容哈希 + 记录大小 + 存储实测大小 + 修改时间(mtimeMs)」SHA-1 前 12 位决定,不依赖文件名;
 *    原文件被替换或修改后版本自动变化,旧派生文件立即清理
 *  - 原文件只读保护: 永远不覆盖或修改 local / ext / webdav 原文件
 *  - 已符合 Fast Start(moov 在 mdat 之前)且容器规范的视频标记为 native,不重复执行 FFmpeg、不产生冗余副本
 *  - moov 已前置但容器非标(如 Twitter-vork muxer:ctts v1 负偏移 + cslg + 缺失 edts/elst)的视频:
 *    · 大体积(> FASTSTART_REMUX_PREFER_MAX_BYTES)走 patched 模式:内存里对 moov 做等长无损规范化(media/moovpatch.ts),
 *      播放时 [0, moovEnd) 由修补后的 moov 提供,其余字节零拷贝直读原文件,不占用 cache/video 磁盘空间;
 *    · 中小体积优先用 FFmpeg 重封装(同时重新交织音视频),失败时回退 patched 模式
 *  - 并发合并(inflight): 同一 (id, ver) 的并发播放/后台预处理共享同一个 Promise
 *  - 失败重试与回退: 记录任务状态与指数退避重试冷却(最多 3 次),FFmpeg 缺失/超时/异常时无缝回退到原视频流式输出
 */

export const VIDEO_CACHE_MAX_BYTES = 4096 * 1024 * 1024;
export const FASTSTART_SYNC_MAX_BYTES = 256 * 1024 * 1024;
export const FASTSTART_WAIT_MS = 10_000;
/** 非标容器(需 moov 规范化)且不超过该体积的 MP4 优先用 FFmpeg 重封装,超过则只做 moov 原地规范化(零拷贝) */
export const FASTSTART_REMUX_PREFER_MAX_BYTES = 128 * 1024 * 1024;
/** moov 超过该体积时不做内存规范化(极端异常文件) */
export const MOOV_PATCH_MAX_BYTES = 32 * 1024 * 1024;
/** 内存里保留的修补后 moov 总字节预算(超出后按 LRU 丢弃缓冲,下次播放按需重建) */
export const MOOV_PATCH_BUDGET_BYTES = 64 * 1024 * 1024;
export const FASTSTART_MAX_RETRIES = 3;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface VideoCacheEntry {
  key: string;
  id: string;
  ver: string;
  file: string;
  size: number;
  createdAt: number;
  lastAccess: number;
  /** 派生文件中 moov 的结束偏移(用于在线播放首段 Range 窗口扩展) */
  moovEnd?: number;
}

export interface FastStartTaskState {
  status: "running" | "ready" | "native" | "failed";
  attempts: number;
  nextRetryAt: number;
  lastError: string | null;
  updatedAt: number;
}

export type FastStartMode = "hit" | "miss" | "coalesced" | "native" | "patched" | "fallback" | "not-mp4" | "compat-remux" | "compat-h264";

/** patched 模式:修补后的 moov(与原 moov 等长,位于原文件 [offset, offset+size)) */
export interface PatchedMoov {
  offset: number;
  size: number;
  buf: Buffer;
}

export interface ResolvedVideoSource {
  kind: "derived" | "original" | "patched";
  /** kind === "patched" 时:修补后的 moov,其余字节直接读取原文件 */
  moov?: PatchedMoov;
  /** kind === "derived" 时为本地 Fast Start 派生文件绝对路径 */
  filePath?: string;
  size: number;
  mtimeMs: number;
  ver: string;
  fastStart: FastStartMode;
  /** moov 结束偏移(已知时):在线播放按它扩展首段开放式 Range 窗口 */
  moovEnd?: number;
  /** ETag 类型标记(缺省按 kind 推导);兼容播放派生用 `c-remux` / `c-h264`,避免与 Fast Start 派生的 ETag 混淆 */
  tag?: string;
}

interface InternalOutcome {
  kind: "derived" | "native" | "patched" | "fallback";
  filePath?: string;
  size?: number;
  mtimeMs?: number;
  error?: string;
}

interface PatchedEntry {
  offset: number;
  size: number;
  mode: "edts" | "inplace";
  buf: Buffer | null;
  lastAccess: number;
}

interface VideoCacheState {
  index: Map<string, VideoCacheEntry>;
  total: number;
  loaded: Promise<void> | null;
  gen: Map<string, number>;
  /** 已知原文件本身满足 moov < mdat 的 (id.ver) 集合 */
  native: Map<string, number>;
  /** 需要 moov 规范化的 (id.ver):缓冲可能被 LRU 丢弃(buf=null),播放时按需重建 */
  patched: Map<string, PatchedEntry>;
  /** 原文件(native/patched)的 moov 结束偏移,key = id.ver */
  layout: Map<string, number>;
  inflight: Map<string, Promise<InternalOutcome>>;
  tasks: Map<string, FastStartTaskState>;
  stats: {
    hits: number;
    misses: number;
    native: number;
    coalesced: number;
    conversions: number;
    patched: number;
    failed: number;
    fallbacks: number;
    evicted: number;
    expired: number;
    invalidated: number;
    corruptDropped: number;
  };
}

const g = globalThis as typeof globalThis & { __pgsVideoCache?: VideoCacheState };
const st: VideoCacheState = (g.__pgsVideoCache ??= {
  index: new Map(),
  total: 0,
  loaded: null,
  gen: new Map(),
  native: new Map(),
  patched: new Map(),
  layout: new Map(),
  inflight: new Map(),
  tasks: new Map(),
  stats: {
    hits: 0,
    misses: 0,
    native: 0,
    coalesced: 0,
    conversions: 0,
    patched: 0,
    failed: 0,
    fallbacks: 0,
    evicted: 0,
    expired: 0,
    invalidated: 0,
    corruptDropped: 0,
  },
});

// 热更新/旧版本遗留的全局状态可能缺少新字段
st.patched ??= new Map();
st.layout ??= new Map();
st.stats.patched ??= 0;

export const videoCacheStats = st.stats;

const fastStartGate = limiter(config.videoConcurrency, "video-faststart");

const keyOf = (id: string, ver: string) => `${id}.${ver}`;
const fileOf = (id: string, ver: string) => path.join(dirs.videoCache, id.slice(0, 2), `${id}.${ver}.faststart.mp4`);

function effectiveMaxBytes(): number {
  return Math.min(VIDEO_CACHE_MAX_BYTES, Math.max(64 * 1024 * 1024, config.hd.cacheMaxBytes * 2));
}

/** 视频派生缓存容量上限(Fast Start 与兼容播放 compat.ts 各自独立计容,上限相同) */
export function videoCacheMaxBytes(): number {
  return effectiveMaxBytes();
}

/**
 * 失效钩子:compat.ts 等同目录的其它派生缓存在此登记,原视频删除/替换/重处理时同步终止任务并清内存索引。
 * 挂在 globalThis 上,避免 Next 把本模块打进多个 chunk 后各持一份钩子表。
 */
type InvalidateHook = (id: string) => void | Promise<void>;
const gh = globalThis as typeof globalThis & { __pgsVideoInvalidateHooks?: Set<InvalidateHook> };
const invalidateHooks = (gh.__pgsVideoInvalidateHooks ??= new Set());
export function onVideoInvalidate(fn: InvalidateHook): void {
  invalidateHooks.add(fn);
}

async function unlinkQuiet(file: string) {
  await fs.unlink(file).catch(() => undefined);
}

function dropEntry(e: VideoCacheEntry) {
  if (st.index.delete(e.key)) st.total = Math.max(0, st.total - e.size);
}

export function genOfVideo(id: string): number {
  return st.gen.get(id) ?? 0;
}

export interface VideoRowRef {
  id: string;
  filename: string;
  mime: string;
  size?: number | null;
  hash?: string | null;
  storage: string;
  storageKey: string;
}

export function videoVersionOf(row: VideoRowRef, stat: { size: number; mtimeMs: number }): string {
  return createHash("sha1")
    .update(`${row.hash ?? ""}|${row.size ?? stat.size}|${stat.size}|${Math.round(stat.mtimeMs)}`)
    .digest("hex")
    .slice(0, 12);
}

/** 首次使用时扫描 DATA_DIR/cache/video 重建索引,并清除遗留的 .tmp 文件 */
export function ensureVideoCacheReady(): Promise<void> {
  return ensureVideoIndex();
}

function ensureVideoIndex(): Promise<void> {
  if (!st.loaded) {
    st.loaded = (async () => {
      await fs.mkdir(dirs.videoCache, { recursive: true });
      for (const shard of await fs.readdir(dirs.videoCache).catch(() => [] as string[])) {
        const dir = path.join(dirs.videoCache, shard);
        for (const f of await fs.readdir(dir).catch(() => [] as string[])) {
          const file = path.join(dir, f);
          if (f.endsWith(".tmp")) {
            await unlinkQuiet(file);
            continue;
          }
          const m = /^([A-Za-z0-9_-]+)\.([0-9a-f]{12})\.faststart\.mp4$/.exec(f);
          const s = await fs.stat(file).catch(() => null);
          if (!m || !s || !s.isFile()) continue;
          const e: VideoCacheEntry = {
            key: keyOf(m[1], m[2]),
            id: m[1],
            ver: m[2],
            file,
            size: s.size,
            createdAt: s.mtimeMs,
            lastAccess: s.atimeMs || s.mtimeMs,
          };
          st.index.set(e.key, e);
          st.total += e.size;
        }
      }
    })().catch((err) => {
      st.loaded = null;
      throw err;
    });
  }
  return st.loaded;
}

/** 读取并校验已缓存的 Fast Start 派生文件(验证文件存在、未过期、大小匹配且 moov 确实位于 mdat 之前) */
export async function getCachedFastStart(id: string, ver: string): Promise<VideoCacheEntry | null> {
  await ensureVideoIndex();
  const e = st.index.get(keyOf(id, ver));
  if (!e) return null;
  if (Date.now() - e.createdAt > config.hd.cacheTtlMs) {
    dropEntry(e);
    st.stats.expired++;
    await unlinkQuiet(e.file);
    return null;
  }
  const s = await fs.stat(e.file).catch(() => null);
  if (!s || !s.isFile() || s.size < 32) {
    dropEntry(e);
    await unlinkQuiet(e.file);
    return null;
  }
  const check = await inspectMp4File(e.file);
  if (!check.valid || !check.fastStart) {
    dropEntry(e);
    st.stats.corruptDropped++;
    await unlinkQuiet(e.file);
    return null;
  }
  e.size = s.size;
  if (check.moovOffset !== null && check.moovSize !== null) e.moovEnd = check.moovOffset + check.moovSize;
  e.lastAccess = Date.now();
  void fs.utimes(e.file, new Date(e.lastAccess), new Date(e.createdAt)).catch(() => undefined);
  return e;
}

/** @param keepKey 刚生成/正在使用的条目键:LRU 淘汰时跳过,避免"刚生成即自删"导致返回已不存在的文件 */
async function evictVideoCache(keepKey?: string) {
  const maxBytes = effectiveMaxBytes();
  if (st.total <= maxBytes) return;
  const list = [...st.index.values()].sort((a, b) => a.lastAccess - b.lastAccess);
  for (const e of list) {
    if (st.total <= maxBytes) break;
    if (e.key === keepKey) continue;
    dropEntry(e);
    st.stats.evicted++;
    await unlinkQuiet(e.file);
  }
}

function runFfmpegRemux(srcPath: string, outTmpPath: string, args: string[], timeoutMs = 120_000): Promise<{ ok: boolean; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      config.ffmpeg,
      ["-nostdin", "-hide_banner", "-loglevel", "error", "-i", srcPath, ...args, "-c", "copy", "-movflags", "+faststart", "-f", "mp4", "-y", outTmpPath],
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true, env: childEnv() },
      (err, _stdout, stderr) => resolve({ ok: !err, stderr: String(stderr ?? "").slice(0, 500) }),
    );
  });
}

/** 读取 WebDAV 对象的前 64KB 头部用于快速判断 MP4 是否已经满足 Fast Start,避免盲目下载整个大视频 */
async function probeRemoteMp4Prefix(storage: string, storageKey: string, totalSize: number): Promise<Buffer | null> {
  if (totalSize < 32) return null;
  try {
    const driver = await driverFor(storage);
    const end = Math.min(65535, totalSize - 1);
    const { stream } = await driver.open(storageKey, { start: 0, end }, totalSize);
    const chunks: Buffer[] = [];
    let read = 0;
    try {
      for await (const chunk of stream) {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        chunks.push(b);
        read += b.length;
        if (read >= 65536) break;
      }
    } finally {
      if (!stream.destroyed) stream.destroy();
    }
    return Buffer.concat(chunks);
  } catch {
    return null;
  }
}

/** 读取原文件中 [offset, offset+size) 的字节(本地路径直读,否则经存储驱动 Range 读取) */
async function readFileRange(
  row: VideoRowRef,
  totalSize: number,
  localPath: string | null,
  offset: number,
  size: number,
): Promise<Buffer | null> {
  try {
    if (localPath) {
      const fh = await fs.open(localPath, "r");
      try {
        const buf = Buffer.alloc(size);
        const { bytesRead } = await fh.read(buf, 0, size, offset);
        return bytesRead === size ? buf : null;
      } finally {
        await fh.close().catch(() => undefined);
      }
    }
    const driver = await driverFor(row.storage);
    const { stream } = await driver.open(row.storageKey, { start: offset, end: offset + size - 1 }, totalSize);
    const chunks: Buffer[] = [];
    let read = 0;
    try {
      for await (const chunk of stream) {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        chunks.push(b);
        read += b.length;
      }
    } finally {
      if (!stream.destroyed) stream.destroy();
    }
    return read === size ? Buffer.concat(chunks) : null;
  } catch {
    return null;
  }
}

function noteLayout(key: string, moovOffset: number | null, moovSize: number | null) {
  if (moovOffset === null || moovSize === null) return;
  if (st.layout.size > 10_000) st.layout.clear();
  st.layout.set(key, moovOffset + moovSize);
}

function trimPatchedBuffers() {
  let total = 0;
  for (const e of st.patched.values()) total += e.buf?.length ?? 0;
  if (total <= MOOV_PATCH_BUDGET_BYTES) return;
  const list = [...st.patched.values()].filter((e) => e.buf).sort((a, b) => a.lastAccess - b.lastAccess);
  for (const e of list) {
    if (total <= MOOV_PATCH_BUDGET_BYTES) break;
    total -= e.buf!.length;
    e.buf = null;
  }
}

/**
 * 读取 moov 并判断是否需要规范化;需要则登记到 st.patched 并返回条目,不需要(或无法修补)返回 null。
 * moov 位于 mdat 之前是调用前提(保证 mdat 偏移不受影响)。
 */
async function analyzeMoovPatch(
  row: VideoRowRef,
  key: string,
  totalSize: number,
  localPath: string | null,
  moovOffset: number,
  moovSize: number,
): Promise<PatchedEntry | null> {
  if (moovSize < 16 || moovSize > MOOV_PATCH_MAX_BYTES || moovOffset + moovSize > totalSize) return null;
  const buf = await readFileRange(row, totalSize, localPath, moovOffset, moovSize);
  if (!buf || !moovNeedsNormalize(buf)) return null;
  const res = normalizeMoov(buf);
  if (!res.changed || res.mode === "none" || res.buf.length !== moovSize) return null;
  const entry: PatchedEntry = { offset: moovOffset, size: moovSize, mode: res.mode, buf: res.buf, lastAccess: Date.now() };
  st.patched.set(key, entry);
  if (st.patched.size > 10_000) {
    for (const k of st.patched.keys()) {
      if (k !== key) {
        st.patched.delete(k);
        break;
      }
    }
  }
  trimPatchedBuffers();
  return entry;
}

/** 取修补后的 moov;缓冲已被 LRU 丢弃时按需重建(毫秒级) */
async function getPatchedMoov(
  row: VideoRowRef,
  key: string,
  statInfo: { size: number },
): Promise<PatchedMoov | null> {
  const e = st.patched.get(key);
  if (!e) return null;
  e.lastAccess = Date.now();
  if (!e.buf) {
    st.patched.delete(key);
    const raw = await readFileRange(row, statInfo.size, null, e.offset, e.size);
    if (!raw || !moovNeedsNormalize(raw)) return null;
    const res = normalizeMoov(raw);
    if (!res.changed || res.buf.length !== e.size) return null;
    e.buf = res.buf;
    e.mode = res.mode === "edts" ? "edts" : "inplace";
    st.patched.set(key, e);
    trimPatchedBuffers();
  }
  return { offset: e.offset, size: e.size, buf: e.buf };
}

async function generateFastStart(
  row: VideoRowRef,
  ver: string,
  statInfo: { size: number; mtimeMs: number },
  localHint?: string | null,
): Promise<InternalOutcome> {
  await ensureVideoIndex();
  const key = keyOf(row.id, ver);
  const gen0 = genOfVideo(row.id);
  const prevTask = st.tasks.get(key);
  const attempt = (prevTask?.attempts ?? 0) + 1;
  st.tasks.set(key, { status: "running", attempts: attempt, nextRetryAt: 0, lastError: null, updatedAt: Date.now() });

  let mat: { path: string; cleanup: () => Promise<void> } | null = null;
  let tmpFile: string | null = null;
  /** 原文件 moov 已前置但需规范化,且体积适合 FFmpeg 重封装(失败时回退 patched 模式) */
  let patchedFallback = false;
  try {
    // 1) WebDAV 存储且无本地临时副本时,先用 Range 读取前 64KB 判断是否已满足 Fast Start(零整文件下载)
    if (!localHint && row.storage === "webdav") {
      const prefix = await probeRemoteMp4Prefix(row.storage, row.storageKey, statInfo.size);
      if (prefix) {
        const prefixCheck = parseMp4BoxesFromBuffer(prefix, statInfo.size);
        if (!prefixCheck.isMp4) {
          st.tasks.set(key, { status: "failed", attempts: attempt, nextRetryAt: Date.now() + 60_000, lastError: "not_mp4", updatedAt: Date.now() });
          return { kind: "fallback", error: "not_mp4" };
        }
        if (prefixCheck.fastStart) {
          noteLayout(key, prefixCheck.moovOffset, prefixCheck.moovSize);
          if (prefixCheck.moovOffset !== null && prefixCheck.moovSize !== null) {
            const pe = await analyzeMoovPatch(row, key, statInfo.size, null, prefixCheck.moovOffset, prefixCheck.moovSize);
            if (pe) {
              st.stats.patched++;
              st.tasks.set(key, { status: "ready", attempts: attempt, nextRetryAt: 0, lastError: null, updatedAt: Date.now() });
              return { kind: "patched" };
            }
          }
          st.native.set(key, Date.now());
          if (st.native.size > 10_000) st.native.clear();
          st.tasks.set(key, { status: "native", attempts: attempt, nextRetryAt: 0, lastError: null, updatedAt: Date.now() });
          st.stats.native++;
          return { kind: "native" };
        }
      }
    }

    // 2) 获取本地可读路径并检测 moov 与 mdat 顺序
    const srcPath = localHint ?? (mat = await materialize(row.storage, row.storageKey)).path;
    const srcCheck = await inspectMp4File(srcPath);
    if (!srcCheck.isMp4 || !srcCheck.valid) {
      throw new Error(srcCheck.reason || "invalid_mp4_source");
    }
    if (srcCheck.fastStart) {
      noteLayout(key, srcCheck.moovOffset, srcCheck.moovSize);
      // 原文件 moov 已前置:检查容器是否非标(ctts v1 负偏移等),需要时做 moov 规范化
      const pe =
        srcCheck.moovOffset !== null && srcCheck.moovSize !== null
          ? await analyzeMoovPatch(row, key, statInfo.size, srcPath, srcCheck.moovOffset, srcCheck.moovSize)
          : null;
      if (pe && statInfo.size > FASTSTART_REMUX_PREFER_MAX_BYTES) {
        // 大文件:零拷贝 patched 模式(不生成 GB 级派生副本)
        st.stats.patched++;
        st.tasks.set(key, { status: "ready", attempts: attempt, nextRetryAt: 0, lastError: null, updatedAt: Date.now() });
        return { kind: "patched" };
      }
      patchedFallback = !!pe; // 中小文件:优先 FFmpeg 重封装,失败时回退 patched
    }
    if (srcCheck.fastStart && !patchedFallback) {
      // 原文件本身已满足 moov < mdat 且容器规范,无需重复执行 FFmpeg 或生成派生文件
      st.native.set(key, Date.now());
      if (st.native.size > 10_000) st.native.clear();
      st.tasks.set(key, { status: "native", attempts: attempt, nextRetryAt: 0, lastError: null, updatedAt: Date.now() });
      st.stats.native++;
      return { kind: "native" };
    }

    // 派生文件体积≈源文件:超过缓存容量上限时不生成(写满后只会被立刻淘汰)。
    // 非标容器可回退到零拷贝 patched 模式;mdat 在 moov 之后的超大文件无法在线修复,回退原文件。
    if (statInfo.size > effectiveMaxBytes()) {
      if (patchedFallback && st.patched.has(key)) {
        st.stats.patched++;
        st.tasks.set(key, { status: "ready", attempts: attempt, nextRetryAt: 0, lastError: null, updatedAt: Date.now() });
        return { kind: "patched" };
      }
      throw new Error("faststart_source_exceeds_cache_limit");
    }

    // 3) 使用 FFmpeg 无损重封装(-c copy -movflags +faststart),不重编码音视频
    const dstFile = fileOf(row.id, ver);
    await fs.mkdir(path.dirname(dstFile), { recursive: true });
    tmpFile = `${dstFile}.${randomBytes(4).toString("hex")}.tmp`;

    const remuxRes = await fastStartGate(async () => {
      st.stats.conversions++;
      // 优先保留全部视频/音频/字幕流;若包含 Apple QuickTime 专有数据流(如 tmcd)导致 mp4 封装报错,自动退回仅映射主视频与音频流
      // 非标容器(负 ctts)重封装时让 FFmpeg 把时间戳归零,由 mp4 muxer 写出标准 edts/elst
      const extra = patchedFallback ? ["-avoid_negative_ts", "make_zero"] : [];
      let r = await runFfmpegRemux(srcPath, tmpFile!, ["-map", "0:v", "-map", "0:a?", "-map", "0:s?", ...extra]);
      if (!r.ok) {
        await unlinkQuiet(tmpFile!);
        r = await runFfmpegRemux(srcPath, tmpFile!, ["-map", "0:v:0", "-map", "0:a?", ...extra]);
      }
      return r;
    });

    if (!remuxRes.ok) {
      throw new Error(remuxRes.stderr || "ffmpeg_faststart_failed");
    }

    // 4) 校验生成的临时文件确实有效且 moov 位于 mdat 之前
    const outStat = await fs.stat(tmpFile).catch(() => null);
    if (!outStat || !outStat.isFile() || outStat.size < 32) {
      throw new Error("faststart_output_empty");
    }
    const outCheck = await inspectMp4File(tmpFile);
    if (!outCheck.valid || !outCheck.fastStart) {
      throw new Error(`faststart_verification_failed(${outCheck.reason ?? "moov_not_before_mdat"})`);
    }

    // 若生成期间源文件已被删除/替换/失效,丢弃本次产物
    if (genOfVideo(row.id) !== gen0) {
      await unlinkQuiet(tmpFile);
      tmpFile = null;
      return { kind: "fallback", error: "invalidated_during_build" };
    }

    // 清理同一媒体旧版本的缓存文件
    for (const e of [...st.index.values()]) {
      if (e.id === row.id && e.ver !== ver) {
        dropEntry(e);
        await unlinkQuiet(e.file);
      }
    }

    await fs.rename(tmpFile, dstFile);
    tmpFile = null;
    st.patched.delete(key); // 派生文件已就绪,不再需要 patched 缓冲

    const old = st.index.get(key);
    if (old) dropEntry(old);
    const now = Date.now();
    const entry: VideoCacheEntry = {
      key,
      id: row.id,
      ver,
      file: dstFile,
      size: outStat.size,
      createdAt: now,
      lastAccess: now,
      moovEnd: outCheck.moovOffset !== null && outCheck.moovSize !== null ? outCheck.moovOffset + outCheck.moovSize : undefined,
    };
    st.index.set(key, entry);
    st.total += entry.size;
    st.tasks.set(key, { status: "ready", attempts: attempt, nextRetryAt: 0, lastError: null, updatedAt: now });
    await evictVideoCache(key);

    return { kind: "derived", filePath: dstFile, size: entry.size, mtimeMs: now };
  } catch (e) {
    const msg = String((e as Error)?.message ?? e).slice(0, 300);
    if (patchedFallback && st.patched.has(key)) {
      // FFmpeg 重封装失败(缺失/超时/异常):回退到零拷贝 moov 规范化,仍可正常播放
      st.stats.patched++;
      st.tasks.set(key, { status: "ready", attempts: attempt, nextRetryAt: 0, lastError: msg, updatedAt: Date.now() });
      return { kind: "patched" };
    }
    st.stats.failed++;
    const backoffMs = Math.min(60_000, 2000 * Math.pow(2, Math.max(0, attempt - 1)));
    st.tasks.set(key, {
      status: "failed",
      attempts: attempt,
      nextRetryAt: Date.now() + backoffMs,
      lastError: msg,
      updatedAt: Date.now(),
    });
    return { kind: "fallback", error: msg };
  } finally {
    if (tmpFile) await unlinkQuiet(tmpFile);
    if (mat) await mat.cleanup();
  }
}

function startOrCoalesce(
  row: VideoRowRef,
  ver: string,
  statInfo: { size: number; mtimeMs: number },
  localHint?: string | null,
): { promise: Promise<InternalOutcome>; coalesced: boolean } {
  const key = keyOf(row.id, ver);
  const existing = st.inflight.get(key);
  if (existing) {
    st.stats.coalesced++;
    return { promise: existing, coalesced: true };
  }
  st.stats.misses++;
  const p = generateFastStart(row, ver, statInfo, localHint).finally(() => {
    st.inflight.delete(key);
  });
  p.catch(() => undefined);
  st.inflight.set(key, p);
  return { promise: p, coalesced: false };
}

/**
 * 后台入库阶段(processMedia)预热 Fast Start:
 *  - 中小体积 MP4(≤ FASTSTART_SYNC_MAX_BYTES)直接复用已物化的本地路径完成检测/重封装(通常 <100ms,且避免 WebDAV 二次下载)
 *  - 超大体积 MP4 异步触发后台处理,不拖慢入库状态切换
 *  - 任何失败均静默捕获并记录任务状态,绝不影响媒体标记为 ready
 */
export async function prewarmVideoFastStart(row: VideoRowRef, localPath?: string | null): Promise<void> {
  if (!isMp4Candidate(row.filename, row.mime)) return;
  try {
    let statInfo: { size: number; mtimeMs: number } | null = null;
    if (localPath && row.storage !== "webdav") {
      const s = await fs.stat(localPath).catch(() => null);
      if (s) statInfo = { size: s.size, mtimeMs: s.mtimeMs };
    }
    if (!statInfo) {
      const driver = await driverFor(row.storage);
      statInfo = await driver.stat(row.storageKey);
    }
    if (!statInfo) return;
    const ver = videoVersionOf(row, statInfo);
    const key = keyOf(row.id, ver);
    if (st.native.has(key) || st.patched.has(key)) return;
    const cached = await getCachedFastStart(row.id, ver);
    if (cached) return;

    if (statInfo.size <= FASTSTART_SYNC_MAX_BYTES) {
      const { promise } = startOrCoalesce(row, ver, statInfo, localPath);
      await promise;
    } else {
      // 超大视频异步后台生成(不传即将被 derive.ts 清理的临时 localPath,由后台自行安全读取)
      void startOrCoalesce(row, ver, statInfo, row.storage === "webdav" ? null : localPath);
    }
  } catch {
    /* 预热失败不影响入库主流程 */
  }
}

/**
 * 播放或原视频读取时解析最佳视频源:
 *  1) 命中有效的 Fast Start 派生缓存 → 直接返回派生文件(hit)
 *  2) 已知原文件需要 moov 规范化 → 返回 patched(修补后的 moov + 原文件其余字节);
 *     已知原文件本身满足 moov < mdat 且容器规范 → 直接返回原文件(native)
 *  3) 未命中时触发或合并 Fast Start 任务:
 *     - 在等待窗口内完成 → 返回派生文件(miss / coalesced)或原文件(native)
 *     - 任务失败 / 处于退避冷却 / 超大文件后台处理中 → 立即安全回退到原文件(fallback)
 */
export async function resolveVideoPlaybackSource(
  row: VideoRowRef,
  statInfo: { size: number; mtimeMs: number },
  opts: { waitMs?: number } = {},
): Promise<ResolvedVideoSource> {
  const ver = videoVersionOf(row, statInfo);
  if (!isMp4Candidate(row.filename, row.mime)) {
    return { kind: "original", size: statInfo.size, mtimeMs: statInfo.mtimeMs, ver, fastStart: "not-mp4" };
  }

  const key = keyOf(row.id, ver);
  const cached = await getCachedFastStart(row.id, ver);
  if (cached) {
    st.stats.hits++;
    return {
      kind: "derived",
      filePath: cached.file,
      size: cached.size,
      mtimeMs: cached.createdAt,
      ver,
      fastStart: "hit",
      moovEnd: cached.moovEnd,
    };
  }

  if (st.patched.has(key)) {
    const moov = await getPatchedMoov(row, key, statInfo);
    if (moov) {
      st.stats.patched++;
      return { kind: "patched", size: statInfo.size, mtimeMs: statInfo.mtimeMs, ver, fastStart: "patched", moov };
    }
  }

  if (st.native.has(key)) {
    // 若本地/挂载原文件在磁盘上可直接复核,快速确认;WebDAV 直接信任同版本(id+ver)记录
    st.stats.native++;
    return { kind: "original", size: statInfo.size, mtimeMs: statInfo.mtimeMs, ver, fastStart: "native", moovEnd: st.layout.get(key) };
  }

  // 检查是否处于失败退避冷却期
  const task = st.tasks.get(key);
  if (task && task.status === "failed" && Date.now() < task.nextRetryAt) {
    st.stats.fallbacks++;
    return { kind: "original", size: statInfo.size, mtimeMs: statInfo.mtimeMs, ver, fastStart: "fallback" };
  }

  const { promise, coalesced } = startOrCoalesce(row, ver, statInfo);
  const waitMs = opts.waitMs ?? (statInfo.size <= FASTSTART_SYNC_MAX_BYTES ? FASTSTART_WAIT_MS : 1500);

  let timer: ReturnType<typeof setTimeout> | null = null;
  const outcome = await Promise.race<InternalOutcome | "timeout">([
    promise,
    new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), waitMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });

  if (outcome !== "timeout") {
    if (outcome.kind === "derived" && outcome.filePath && outcome.size) {
      return {
        kind: "derived",
        filePath: outcome.filePath,
        size: outcome.size,
        mtimeMs: outcome.mtimeMs ?? statInfo.mtimeMs,
        ver,
        fastStart: coalesced ? "coalesced" : "miss",
        moovEnd: st.index.get(key)?.moovEnd,
      };
    }
    if (outcome.kind === "patched") {
      const moov = await getPatchedMoov(row, key, statInfo);
      if (moov) return { kind: "patched", size: statInfo.size, mtimeMs: statInfo.mtimeMs, ver, fastStart: "patched", moov };
    }
    if (outcome.kind === "native") {
      return { kind: "original", size: statInfo.size, mtimeMs: statInfo.mtimeMs, ver, fastStart: "native", moovEnd: st.layout.get(key) };
    }
  }

  st.stats.fallbacks++;
  return { kind: "original", size: statInfo.size, mtimeMs: statInfo.mtimeMs, ver, fastStart: "fallback" };
}

/** 原视频删除 / 替换 / 重处理时调用:立即清除该视频的所有 Fast Start 派生缓存与任务状态 */
export async function invalidateVideoCache(id: string): Promise<void> {
  if (!ID_RE.test(id)) return;
  for (const hook of invalidateHooks) {
    try {
      await hook(id);
    } catch {
      /* 钩子失败不影响主流程 */
    }
  }
  st.gen.set(id, genOfVideo(id) + 1);
  if (st.gen.size > 5000) st.gen.clear();
  for (const k of [...st.native.keys()]) if (k.startsWith(`${id}.`)) st.native.delete(k);
  for (const k of [...st.patched.keys()]) if (k.startsWith(`${id}.`)) st.patched.delete(k);
  for (const k of [...st.layout.keys()]) if (k.startsWith(`${id}.`)) st.layout.delete(k);
  for (const k of [...st.tasks.keys()]) if (k.startsWith(`${id}.`)) st.tasks.delete(k);
  try {
    await ensureVideoIndex();
    for (const e of [...st.index.values()]) {
      if (e.id === id) {
        dropEntry(e);
        st.stats.invalidated++;
        await unlinkQuiet(e.file);
      }
    }
    const dir = path.join(dirs.videoCache, id.slice(0, 2));
    for (const f of await fs.readdir(dir).catch(() => [] as string[])) {
      if (f.startsWith(`${id}.`)) await unlinkQuiet(path.join(dir, f));
    }
  } catch {
    /* 缓存清理失败不影响主流程 */
  }
}

/** 定时清理:过期条目、LRU 超量条目与超过 1 小时的遗留临时文件 */
export async function sweepVideoCache(): Promise<void> {
  await ensureVideoIndex();
  const now = Date.now();
  for (const e of [...st.index.values()]) {
    if (now - e.createdAt > config.hd.cacheTtlMs) {
      dropEntry(e);
      st.stats.expired++;
      await unlinkQuiet(e.file);
    }
  }
  await evictVideoCache();
  for (const shard of await fs.readdir(dirs.videoCache).catch(() => [] as string[])) {
    const dir = path.join(dirs.videoCache, shard);
    for (const f of await fs.readdir(dir).catch(() => [] as string[])) {
      if (!f.endsWith(".tmp")) continue;
      const s = await fs.stat(path.join(dir, f)).catch(() => null);
      if (s && now - s.mtimeMs > 3600_000) await unlinkQuiet(path.join(dir, f));
    }
  }
}

export async function videoCacheInfo() {
  await ensureVideoIndex();
  return {
    files: st.index.size,
    bytes: st.total,
    maxBytes: effectiveMaxBytes(),
    ttlDays: config.hd.cacheTtlMs / 86_400_000,
    ...st.stats,
  };
}
