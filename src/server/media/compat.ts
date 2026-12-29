// SPDX-License-Identifier: MIT
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isNotNull } from "drizzle-orm";
import { db } from "@/db";
import { media } from "@/db/schema";
import { planPlayback, type PlaybackPlan } from "@/lib/playback-plan";
import { childEnv, config, dirs } from "../config";
import { limiter } from "../queue";
import { materialize } from "../storage";
import { ensureVideoCacheReady, onVideoInvalidate, videoCacheMaxBytes, videoVersionOf, type VideoRowRef } from "./faststart";
import { probeTools } from "./metadata";
import { inspectMp4File } from "./mp4";

/**
 * 视频兼容播放(兼容派生缓存):把浏览器无法直接解码的视频转成它一定能播的 MP4。
 *
 * 起因:MKV + HEVC Main10 的视频,元数据能读到、音频能解码,`<video>` 的进度条照常走,
 * 但视频轨没有解码器,画面只剩封面图(且没有 error 事件)。判断「能不能直接播」见 `lib/playback-plan.ts`。
 *
 *  kind = "remux":视频 `-c copy` 无损重封装为 MP4(音频是 AC-3/DTS 等不兼容编码时转 AAC);秒级、不耗 CPU
 *  kind = "h264" :视频转 H.264 High 8-bit yuv420p(最高 1080p,HDR 尝试色调映射到 SDR)+ AAC 立体声;CPU 密集
 *
 * 派生文件: DATA_DIR/cache/video/<id前2位>/<id>.<ver12>.compat-<kind>.mp4(与 Fast Start 派生共目录、共版本号 ver,
 *   原文件被替换/重处理/删除时由 faststart.invalidateVideoCache 的钩子终止任务并清理);
 *   与 Fast Start 缓存各自独立计容(上限相同),LRU 按「最近访问」淘汰,TTL 默认同 HD_CACHE_TTL_DAYS(按最近访问计,常看的不会过期)。
 *   每个视频可单独设置留存时间(pgs_media.compat_retention_days:null=默认;0=永久;N=最近访问后保留 N 天),
 *   永久留存的派生不受 TTL 影响,容量超限时也最后才被 LRU 淘汰。
 * 任务:后台异步执行,调用方只查询状态(idle/queued/running/ready/failed/disabled)+ 进度,不阻塞请求;
 *   同 (id, ver, kind) 并发合并;失败带指数退避;原文件永远只读。
 */

export type CompatKind = "remux" | "h264";
export type CompatState = "idle" | "queued" | "running" | "ready" | "failed" | "disabled" | "paused";

export interface CompatStatus {
  variant: CompatKind;
  status: CompatState;
  /** 0..1;未知为 null */
  progress: number | null;
  error: string | null;
}

export interface CompatEntry {
  key: string;
  id: string;
  ver: string;
  kind: CompatKind;
  file: string;
  size: number;
  createdAt: number;
  lastAccess: number;
  moovEnd?: number;
  verified: boolean;
}

interface Job {
  key: string;
  id: string;
  ver: string;
  kind: CompatKind;
  queued: boolean;
  progress: number;
  child: ChildProcess | null;
  cancelled: boolean;
  startedAt: number;
}

interface CompatGlobal {
  index: Map<string, CompatEntry>;
  total: number;
  loaded: Promise<void> | null;
  jobs: Map<string, Job>;
  /** 视频 id → 单独设置的留存天数(0 = 永久);未出现 = 使用默认 TTL。启动后首次使用索引时从数据库加载 */
  retention: Map<string, number>;
  retentionLoaded: Promise<void> | null;
  failed: Map<string, { error: string; attempts: number; nextRetryAt: number }>;
  /** 用户在详情页点了「暂停转码」的视频 id:暂停期间任何播放请求都不会再自动启动转码,直到点「继续转码」(进程内状态,重启后清空) */
  paused: Set<string>;
  stats: { started: number; completed: number; failed: number; cancelled: number; evicted: number; expired: number; hits: number };
}

const g = globalThis as typeof globalThis & { __pgsVideoCompat?: CompatGlobal };
const st: CompatGlobal = (g.__pgsVideoCompat ??= {
  index: new Map(),
  total: 0,
  loaded: null,
  jobs: new Map(),
  retention: new Map(),
  retentionLoaded: null,
  failed: new Map(),
  paused: new Set(),
  stats: { started: 0, completed: 0, failed: 0, cancelled: 0, evicted: 0, expired: 0, hits: 0 },
});

st.retention ??= new Map();
st.retentionLoaded ??= null;
st.paused ??= new Set();

/** 留存天数合法范围:0 = 永久,否则 1~3650 天 */
export const COMPAT_RETENTION_MAX_DAYS = 3650;

/** 排队/运行中的兼容任务总数上限(防止匿名访客对大量视频发起转码) */
export const COMPAT_MAX_JOBS = 32;
/** H.264 转码最高输出高度(超过则缩小,不放大) */
export const COMPAT_MAX_HEIGHT = 1080;
export const COMPAT_CRF = 23;
/** ffmpeg 无进度输出超过该时间视为卡死并强杀;单任务总时长上限 */
export const COMPAT_STALL_MS = 180_000;
export const COMPAT_MAX_RUN_MS = 6 * 3600_000;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const FILE_RE = /^([A-Za-z0-9_-]+)\.([0-9a-f]{12})\.compat-(remux|h264)\.mp4$/;

const transcodeGate = limiter(config.videoTranscodeConcurrency, "video-transcode");
const remuxGate = limiter(config.videoConcurrency, "video-remux");

const keyOf = (id: string, ver: string, kind: CompatKind) => `${id}.${ver}.${kind}`;
const fileOf = (id: string, ver: string, kind: CompatKind) => path.join(dirs.videoCache, id.slice(0, 2), `${id}.${ver}.compat-${kind}.mp4`);
const unlinkQuiet = (f: string) => fs.unlink(f).catch(() => undefined);

export async function compatAvailable(): Promise<boolean> {
  if (!config.videoTranscode) return false;
  const t = await probeTools();
  return t.ffmpeg && t.ffprobe;
}

function dropEntry(e: CompatEntry) {
  if (st.index.delete(e.key)) st.total = Math.max(0, st.total - e.size);
}

function ensureRetention(): Promise<void> {
  if (!st.retentionLoaded) {
    st.retentionLoaded = (async () => {
      const rows = await db.select({ id: media.id, days: media.compatRetentionDays }).from(media).where(isNotNull(media.compatRetentionDays));
      for (const r of rows) if (r.days !== null) st.retention.set(r.id, r.days);
    })().catch((err) => {
      st.retentionLoaded = null;
      throw err;
    });
  }
  return st.retentionLoaded;
}

/** 某视频派生缓存的有效 TTL(毫秒);Infinity = 永久 */
function ttlMsOf(id: string): number {
  const d = st.retention.get(id);
  if (d === undefined) return config.hd.cacheTtlMs;
  return d === 0 ? Infinity : d * 86_400_000;
}

/** 设置/清除某视频的留存时间(内存部分;数据库由调用方写入)。days: null = 恢复默认,0 = 永久 */
export function applyCompatRetention(id: string, days: number | null): void {
  if (days === null) st.retention.delete(id);
  else st.retention.set(id, days);
}

/** 校验并规范化请求里的留存天数:null/空 = 默认;0 = 永久;1~3650 的整数 */
export function parseRetentionDays(v: unknown): number | null {
  if (v === null || v === "" || v === "default") return null;
  if (v === "forever") return 0;
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < 0 || n > COMPAT_RETENTION_MAX_DAYS) throw new RangeError(`留存天数必须是 0(永久)或 1~${COMPAT_RETENTION_MAX_DAYS} 的整数`);
  return n;
}

function ensureIndex(): Promise<void> {
  if (!st.loaded) {
    st.loaded = (async () => {
      await ensureRetention().catch(() => undefined); // 数据库暂不可用时退回默认 TTL,下次再试
      await ensureVideoCacheReady(); // Fast Start 索引加载时会清理 .tmp,必须先于任何兼容任务完成
      for (const shard of await fs.readdir(dirs.videoCache).catch(() => [] as string[])) {
        const dir = path.join(dirs.videoCache, shard);
        for (const f of await fs.readdir(dir).catch(() => [] as string[])) {
          const m = FILE_RE.exec(f);
          if (!m) continue;
          const file = path.join(dir, f);
          const s = await fs.stat(file).catch(() => null);
          if (!s || !s.isFile()) continue;
          const kind = m[3] as CompatKind;
          const e: CompatEntry = {
            key: keyOf(m[1], m[2], kind),
            id: m[1],
            ver: m[2],
            kind,
            file,
            size: s.size,
            createdAt: s.mtimeMs,
            lastAccess: s.atimeMs || s.mtimeMs,
            verified: false,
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

/** 取已就绪且校验通过(有效 MP4、moov 前置)的兼容派生文件;过期/损坏则清除并返回 null */
export async function getCompatFile(id: string, ver: string, kind: CompatKind): Promise<CompatEntry | null> {
  await ensureIndex();
  const e = st.index.get(keyOf(id, ver, kind));
  if (!e) return null;
  const now = Date.now();
  if (now - e.lastAccess > ttlMsOf(id)) {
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
  if (!e.verified) {
    const check = await inspectMp4File(e.file);
    if (!check.valid || !check.fastStart) {
      dropEntry(e);
      await unlinkQuiet(e.file);
      return null;
    }
    e.verified = true;
    if (check.moovOffset !== null && check.moovSize !== null) e.moovEnd = check.moovOffset + check.moovSize;
  }
  e.size = s.size;
  if (now - e.lastAccess > 60_000) {
    e.lastAccess = now;
    void fs.utimes(e.file, new Date(now), new Date(e.createdAt)).catch(() => undefined);
  }
  st.stats.hits++;
  return e;
}

async function evictCompat(keepKey?: string) {
  const max = videoCacheMaxBytes();
  if (st.total <= max) return;
  // 永久留存的条目排在最后:容量吃紧时先淘汰其它,实在不够才动它们
  const pinned = (e: CompatEntry) => (ttlMsOf(e.id) === Infinity ? 1 : 0);
  for (const e of [...st.index.values()].sort((a, b) => pinned(a) - pinned(b) || a.lastAccess - b.lastAccess)) {
    if (st.total <= max) break;
    if (e.key === keepKey) continue;
    dropEntry(e);
    st.stats.evicted++;
    await unlinkQuiet(e.file);
  }
}

/* ---------- ffprobe / ffmpeg ---------- */

interface SourceInfo {
  duration: number;
  video: { index: number; codec: string; pixFmt: string | null; hdr: boolean } | null;
  audio: { index: number; codec: string; channels: number } | null;
}

function probeSource(file: string): Promise<SourceInfo> {
  return new Promise((resolve, reject) => {
    execFile(
      config.ffprobe,
      ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file],
      { timeout: 60_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, env: childEnv() },
      (err, stdout) => {
        if (err) return reject(new Error("ffprobe_failed"));
        try {
          const j = JSON.parse(String(stdout)) as {
            format?: { duration?: string };
            streams?: Array<{ index: number; codec_type?: string; codec_name?: string; pix_fmt?: string; channels?: number; color_transfer?: string; disposition?: { attached_pic?: number } }>;
          };
          const ss = j.streams ?? [];
          const v = ss.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
          const a = ss.find((s) => s.codec_type === "audio");
          resolve({
            duration: Number(j.format?.duration) || 0,
            video: v
              ? {
                  index: v.index,
                  codec: String(v.codec_name ?? ""),
                  pixFmt: v.pix_fmt ?? null,
                  hdr: v.color_transfer === "smpte2084" || v.color_transfer === "arib-std-b67",
                }
              : null,
            audio: a ? { index: a.index, codec: String(a.codec_name ?? ""), channels: Number(a.channels) || 2 } : null,
          });
        } catch {
          reject(new Error("ffprobe_bad_output"));
        }
      },
    );
  });
}

/** 只缩小不放大;宽高取偶数(yuv420p 要求) */
const SCALE_FILTER = `scale=w='if(gt(ih,${COMPAT_MAX_HEIGHT}),-2,trunc(iw/2)*2)':h='if(gt(ih,${COMPAT_MAX_HEIGHT}),${COMPAT_MAX_HEIGHT},trunc(ih/2)*2)'`;
/** HDR(PQ/HLG)→ SDR 色调映射;需要 ffmpeg 带 zscale(libzimg),不可用时由调用方退回无映射的普通转换 */
const TONEMAP_FILTER = "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv";

function buildArgs(kind: CompatKind, src: string, out: string, info: SourceInfo, tonemap: boolean): string[] {
  const v = info.video!;
  const a = info.audio;
  const args = ["-nostdin", "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1", "-i", src];
  args.push("-map", `0:${v.index}`);
  if (a) args.push("-map", `0:${a.index}`);
  args.push("-sn", "-dn", "-map_chapters", "-1");
  if (kind === "remux") {
    args.push("-c:v", "copy");
    if (/^(hevc|h265)$/i.test(v.codec)) args.push("-tag:v", "hvc1"); // Safari 只认 hvc1 标签
    if (a) {
      if (/^(aac|mp3)$/i.test(a.codec)) args.push("-c:a", "copy");
      else args.push("-c:a", "aac", "-b:a", "192k", "-ac", String(Math.min(2, a.channels)));
    }
    args.push("-avoid_negative_ts", "make_zero");
  } else {
    const threads = Math.max(1, Math.min(4, (os.availableParallelism?.() ?? os.cpus().length) - 1));
    args.push(
      "-vf", [...(tonemap ? [TONEMAP_FILTER] : []), SCALE_FILTER, "format=yuv420p"].join(","),
      "-c:v", "libx264", "-preset", "veryfast", "-crf", String(COMPAT_CRF), "-profile:v", "high", "-pix_fmt", "yuv420p",
      "-threads", String(threads),
    );
    if (a) args.push("-c:a", "aac", "-b:a", "160k", "-ac", String(Math.min(2, a.channels)));
  }
  args.push("-movflags", "+faststart", "-max_muxing_queue_size", "2048", "-f", "mp4", "-y", out);
  return args;
}

function runFfmpeg(job: Job, args: string[], durationSec: number): Promise<{ ok: boolean; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(config.ffmpeg, args, { env: childEnv(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    job.child = child;
    try {
      if (child.pid) os.setPriority(child.pid, 10); // 转码让位于 Web/API 请求
    } catch {
      /* 平台不支持 */
    }
    const t0 = Date.now();
    let last = t0;
    let errBuf = "";
    let outBuf = "";
    const watchdog = setInterval(() => {
      const now = Date.now();
      if (now - last > COMPAT_STALL_MS || now - t0 > COMPAT_MAX_RUN_MS) child.kill("SIGKILL");
    }, 5000);
    child.stdout!.on("data", (d: Buffer) => {
      outBuf += d.toString();
      let i: number;
      while ((i = outBuf.indexOf("\n")) >= 0) {
        const line = outBuf.slice(0, i).trim();
        outBuf = outBuf.slice(i + 1);
        const m = /^out_time_(?:us|ms)=(\d+)$/.exec(line);
        if (m) {
          last = Date.now();
          if (durationSec > 0) job.progress = Math.min(0.99, Number(m[1]) / 1e6 / durationSec);
        } else if (line.startsWith("progress=")) {
          last = Date.now();
        }
      }
    });
    child.stderr!.on("data", (d: Buffer) => {
      errBuf = (errBuf + d.toString()).slice(-2000);
    });
    child.on("error", (e) => {
      clearInterval(watchdog);
      job.child = null;
      resolve({ ok: false, stderr: String(e.message) });
    });
    child.on("close", (code) => {
      clearInterval(watchdog);
      job.child = null;
      resolve({ ok: code === 0 && !job.cancelled, stderr: errBuf.slice(-500).trim() });
    });
  });
}

/* ---------- 任务 ---------- */

async function runJob(job: Job, row: VideoRowRef, statInfo: { size: number; mtimeMs: number }): Promise<void> {
  await ensureIndex();
  const kind = job.kind;
  if (kind === "remux" && statInfo.size > videoCacheMaxBytes()) throw new Error("source_exceeds_cache_limit");
  const dst = fileOf(row.id, job.ver, kind);
  await fs.mkdir(path.dirname(dst), { recursive: true });
  const tmp = `${dst}.${randomBytes(4).toString("hex")}.tmp`;
  let mat: { path: string; cleanup: () => Promise<void> } | null = null;
  try {
    await (kind === "h264" ? transcodeGate : remuxGate)(async () => {
      job.queued = false;
      if (job.cancelled) throw new Error("cancelled");
      mat = await materialize(row.storage, row.storageKey);
      const info = await probeSource(mat.path);
      if (!info.video) throw new Error("no_video_stream");
      const attempts = kind === "h264" && info.video.hdr ? [true, false] : [false];
      let last = { ok: false, stderr: "" };
      for (const tonemap of attempts) {
        last = await runFfmpeg(job, buildArgs(kind, mat.path, tmp, info, tonemap), info.duration);
        if (last.ok || job.cancelled) break;
        await unlinkQuiet(tmp);
      }
      if (job.cancelled) throw new Error("cancelled");
      if (!last.ok) throw new Error(last.stderr || "ffmpeg_failed");
    });
    const s = await fs.stat(tmp).catch(() => null);
    if (!s || !s.isFile() || s.size < 32) throw new Error("compat_output_empty");
    const check = await inspectMp4File(tmp);
    if (!check.valid || !check.fastStart) throw new Error(`compat_verification_failed(${check.reason ?? "moov_not_before_mdat"})`);
    if (job.cancelled) throw new Error("cancelled");
    // 同一视频的旧版本(原文件已变)派生一并清掉
    for (const e of [...st.index.values()]) {
      if (e.id === row.id && e.kind === kind && e.ver !== job.ver) {
        dropEntry(e);
        await unlinkQuiet(e.file);
      }
    }
    await fs.rename(tmp, dst);
    const old = st.index.get(job.key);
    if (old) dropEntry(old);
    const now = Date.now();
    const entry: CompatEntry = {
      key: job.key,
      id: row.id,
      ver: job.ver,
      kind,
      file: dst,
      size: s.size,
      createdAt: now,
      lastAccess: now,
      moovEnd: check.moovOffset !== null && check.moovSize !== null ? check.moovOffset + check.moovSize : undefined,
      verified: true,
    };
    st.index.set(entry.key, entry);
    st.total += entry.size;
    await evictCompat(entry.key);
  } finally {
    await unlinkQuiet(tmp);
    const m = mat as { cleanup: () => Promise<void> } | null;
    if (m) await m.cleanup();
  }
}

function startJob(row: VideoRowRef, ver: string, statInfo: { size: number; mtimeMs: number }, kind: CompatKind): Job {
  const key = keyOf(row.id, ver, kind);
  const job: Job = { key, id: row.id, ver, kind, queued: true, progress: 0, child: null, cancelled: false, startedAt: Date.now() };
  st.jobs.set(key, job);
  st.stats.started++;
  void runJob(job, row, statInfo)
    .then(() => {
      st.stats.completed++;
      st.failed.delete(key);
    })
    .catch((e: unknown) => {
      const msg = String((e as Error)?.message ?? e).slice(0, 300);
      if (job.cancelled) {
        st.stats.cancelled++;
        return;
      }
      st.stats.failed++;
      const attempts = (st.failed.get(key)?.attempts ?? 0) + 1;
      st.failed.set(key, { error: msg, attempts, nextRetryAt: Date.now() + Math.min(60_000, 5000 * 2 ** (attempts - 1)) });
      if (st.failed.size > 2000) st.failed.delete(st.failed.keys().next().value as string);
      console.warn(`[compat] ${kind} 任务失败 id=${row.id}: ${msg}`);
    })
    .finally(() => {
      if (st.jobs.get(key) === job) st.jobs.delete(key);
    });
  return job;
}

/**
 * 查询(并按需启动)兼容播放任务。永不阻塞:任务在后台跑,调用方轮询。
 * @param prepare true = 没有就启动;false = 只读状态
 */
export async function compatStatus(
  row: VideoRowRef,
  statInfo: { size: number; mtimeMs: number },
  kind: CompatKind,
  prepare: boolean,
  /** 即将真正启动转码任务时调用(可抛 429);只在新建任务时触发,轮询已有任务不触发 */
  onStart?: () => void,
): Promise<CompatStatus> {
  const mk = (status: CompatState, progress: number | null = null, error: string | null = null): CompatStatus => ({ variant: kind, status, progress, error });
  if (!(await compatAvailable())) {
    return mk("disabled", null, config.videoTranscode ? "服务器未安装 ffmpeg/ffprobe,无法转换视频格式" : "管理员已关闭视频兼容转换(VIDEO_TRANSCODE=false)");
  }
  const ver = videoVersionOf(row, statInfo);
  if (await getCompatFile(row.id, ver, kind)) return mk("ready", 1);
  const key = keyOf(row.id, ver, kind);
  const job = st.jobs.get(key);
  if (job) return mk(job.queued ? "queued" : "running", job.queued ? 0 : job.progress);
  if (st.paused.has(row.id)) return mk("paused");
  const fail = st.failed.get(key);
  if (fail && (!prepare || Date.now() < fail.nextRetryAt)) return mk("failed", null, fail.error);
  if (!prepare) return mk("idle");
  if (st.jobs.size >= COMPAT_MAX_JOBS) return mk("failed", null, "兼容转换队列已满,请稍后再试");
  onStart?.();
  startJob(row, ver, statInfo, kind);
  return mk("queued", 0);
}

/** 播放链路取兼容派生文件(未就绪返回 null,由调用方回 409 让客户端继续轮询) */
export async function resolveCompatFile(row: VideoRowRef, statInfo: { size: number; mtimeMs: number }, kind: CompatKind) {
  const ver = videoVersionOf(row, statInfo);
  const e = await getCompatFile(row.id, ver, kind);
  return e ? { entry: e, ver } : null;
}

/** 详情接口用:按已入库的元数据生成播放方案(不触碰文件) */
export async function describePlayback(row: {
  filename: string;
  mime: string;
  width: number | null;
  height: number | null;
  meta: unknown;
}): Promise<PlaybackPlan & { compat: boolean }> {
  const compat = await compatAvailable();
  const v = ((row.meta as { video?: Record<string, unknown> } | null)?.video ?? {}) as Record<string, unknown>;
  const str = (x: unknown) => (typeof x === "string" && x ? x : null);
  const plan = planPlayback(
    {
      filename: row.filename,
      mime: row.mime,
      container: str(v.container),
      videoCodec: str(v.videoCodec),
      pixFmt: str(v.pixelFormat),
      audioCodec: str(v.audioCodec),
      width: row.width,
      height: row.height,
    },
    { compat },
  );
  return { ...plan, compat };
}

/** 终止该视频进行中的兼容任务,并清除它的失败记录与已生成的兼容派生文件 */
function cancelAndClear(id: string): void {
  for (const [k, j] of st.jobs) {
    if (j.id !== id) continue;
    j.cancelled = true;
    try {
      j.child?.kill("SIGKILL");
    } catch {
      /* ignore */
    }
    st.jobs.delete(k);
  }
  for (const k of [...st.failed.keys()]) if (k.startsWith(`${id}.`)) st.failed.delete(k);
  for (const e of [...st.index.values()]) {
    if (e.id === id) {
      dropEntry(e);
      void unlinkQuiet(e.file);
    }
  }
}

/** 原视频删除/替换/重处理:终止进行中的任务并清除该视频的兼容派生 */
export function invalidateCompat(id: string): void {
  if (!ID_RE.test(id)) return;
  cancelAndClear(id);
  st.paused.delete(id);
}

/** 暂停转码:立刻终止进行中/排队的任务(ffmpeg 子进程强杀,临时文件由 runJob 的 finally 删除),并清除已生成的兼容文件 */
export function pauseCompat(id: string): { cancelled: number } {
  if (!ID_RE.test(id)) return { cancelled: 0 };
  let cancelled = 0;
  for (const j of st.jobs.values()) if (j.id === id) cancelled++;
  cancelAndClear(id);
  st.paused.add(id);
  return { cancelled };
}

/** 继续转码:解除暂停标记;下一次播放请求(prepare=1)会从头重新开始转码 */
export function resumeCompat(id: string): void {
  st.paused.delete(id);
}

export const isCompatPaused = (id: string): boolean => st.paused.has(id);

/** 该视频当前进行中的兼容任务(详情页「转码进度」用) */
export function compatJobsOf(id: string): Array<{ variant: CompatKind; status: "queued" | "running"; progress: number }> {
  const out: Array<{ variant: CompatKind; status: "queued" | "running"; progress: number }> = [];
  for (const j of st.jobs.values()) if (j.id === id) out.push({ variant: j.kind, status: j.queued ? "queued" : "running", progress: j.queued ? 0 : j.progress });
  return out;
}
onVideoInvalidate(invalidateCompat);

/** 定时清理:过期条目与超量条目 */
export async function sweepCompatCache(): Promise<void> {
  await ensureIndex();
  const now = Date.now();
  for (const e of [...st.index.values()]) {
    if (now - e.lastAccess > ttlMsOf(e.id)) {
      dropEntry(e);
      st.stats.expired++;
      await unlinkQuiet(e.file);
    }
  }
  await evictCompat();
}

/**
 * 详情页「兼容格式留存」信息:当前设置 + 该视频已生成的派生文件及到期时间。
 * days: null = 跟随默认;0 = 永久。expiresAt 为 null 表示永久不过期。
 */
export async function compatRetentionInfo(id: string, days: number | null) {
  await ensureIndex();
  const ttl = days === null ? config.hd.cacheTtlMs : days === 0 ? Infinity : days * 86_400_000;
  const files = [...st.index.values()]
    .filter((e) => e.id === id)
    .map((e) => ({
      variant: e.kind,
      size: e.size,
      lastAccess: new Date(e.lastAccess).toISOString(),
      expiresAt: ttl === Infinity ? null : new Date(e.lastAccess + ttl).toISOString(),
    }));
  return {
    days,
    defaultDays: Math.round((config.hd.cacheTtlMs / 86_400_000) * 100) / 100,
    files,
    paused: st.paused.has(id),
    jobs: compatJobsOf(id),
  };
}

export async function compatInfo() {
  await ensureIndex();
  let running = 0;
  let queued = 0;
  for (const j of st.jobs.values()) j.queued ? queued++ : running++;
  return {
    enabled: config.videoTranscode,
    files: st.index.size,
    bytes: st.total,
    maxBytes: videoCacheMaxBytes(),
    running,
    queued,
    ...st.stats,
  };
}
