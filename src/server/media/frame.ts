// SPDX-License-Identifier: MIT
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { AuthUser } from "../auth";
import { childEnv, config, dirs } from "../config";
import { E } from "../http";
import { limiter } from "../queue";
import { getSite } from "../settings";
import { materialize } from "../storage";
import { ingestOne, resolveTarget, type IngestResult } from "./ingest";
import { probeTools } from "./metadata";
import type { UploadedTmp } from "./upload";

/**
 * 视频截图(原画质无损 PNG 抽帧)。
 *  1. extractFrame:前端传来播放器的真实时间点 → ffmpeg 对**原视频**抽一帧(不缩放、PNG 无损),
 *     结果暂存 DATA_DIR/tmp/frame-<token>.png,等待用户选择保存到哪个相册;
 *  2. saveFrame:用户选好相册后走与普通上传完全相同的 ingestOne 入库流程(去重/唯一文件名/派生图);
 *  3. cancelFrame:抽帧中取消 = 立即杀死 ffmpeg 并删除残留;抽帧完成后放弃 = 删除暂存文件。
 * token 由前端生成(便于抽帧尚未返回时就能发起取消),格式 [a-z0-9]{16,40};任务只属于创建者。
 * 暂存超过 FRAME_TTL_MS 未保存会自动清理(进程内定时器;重启时 ready.ts 清空 tmp/)。
 */

const FRAME_TTL_MS = 30 * 60_000;
const FRAME_TIMEOUT_MS = 5 * 60_000;
const TOKEN_RE = /^[a-z0-9]{16,40}$/;

interface FrameJob {
  token: string;
  owner: string;
  out: string;
  stage: "running" | "ready";
  cancelled: boolean;
  saving: boolean;
  child: ChildProcess | null;
  filename: string;
  size: number;
  timer: NodeJS.Timeout | null;
}

interface FrameState {
  jobs: Map<string, FrameJob>;
  /** 取消请求先于任务登记到达时的墓碑(token → 时间戳) */
  tombs: Map<string, number>;
}

const g = globalThis as unknown as { __pgsFrames?: FrameState };
const state: FrameState = (g.__pgsFrames ??= { jobs: new Map(), tombs: new Map() });

/** 抽帧同时进行的上限:与视频派生并发一致,但独立计数(交互式操作不被后台队列饿死) */
/** 抽帧成品暂存上限:每人条数 / 全局条数 / 全局总字节 */
const FRAME_MAX_PER_USER = 6;
const FRAME_MAX_TOTAL = 40;
const FRAME_MAX_BYTES = 1024 * 1048576;

const frameGate = limiter(Math.max(1, Math.min(2, config.videoConcurrency)));

export function isFrameToken(v: unknown): v is string {
  return typeof v === "string" && TOKEN_RE.test(v);
}

function pad(n: number, w = 2): string {
  return String(n).padStart(w, "0");
}

/** 秒 → HH-MM-SS.mmm(文件名安全,不含冒号) */
export function timeLabel(sec: number): string {
  const ms = Math.round(sec * 1000);
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  return `${pad(h)}-${pad(m)}-${pad(s)}.${pad(ms % 1000, 3)}`;
}

/** 当前时间 → YYYYMMDD-HHMMSS(按站点时区) */
export function shotLabel(d: Date, tz: string): string {
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-GB", {
        timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
      })
        .formatToParts(d)
        .map((p) => [p.type, p.value]),
    ) as Record<string, string>;
    return `${parts.year}${parts.month}${parts.day}-${parts.hour}${parts.minute}${parts.second}`;
  } catch {
    return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  }
}

/** 文件名规则:文件名_抽帧截图_时间点_截图时间.png */
export function frameFilename(videoFilename: string, sec: number, shotAt: Date, tz: string): string {
  const stem = path.parse(videoFilename).name.replace(/[\\/\u0000-\u001f<>:"|?*]/g, "_").slice(0, 100) || "video";
  return `${stem}_抽帧截图_${timeLabel(sec)}_${shotLabel(shotAt, tz)}.png`;
}

function dispose(job: FrameJob, removeFile = true) {
  if (job.timer) clearTimeout(job.timer);
  job.timer = null;
  if (state.jobs.get(job.token) === job) state.jobs.delete(job.token);
  if (removeFile) void fs.unlink(job.out).catch(() => undefined);
}

function killChild(job: FrameJob) {
  const c = job.child;
  job.child = null;
  if (c && c.exitCode === null && !c.killed) {
    try {
      c.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }
}

function pruneTombs() {
  const now = Date.now();
  for (const [k, t] of state.tombs) if (now - t > 120_000) state.tombs.delete(k);
  while (state.tombs.size > 500) state.tombs.delete(state.tombs.keys().next().value as string);
}

/** 取消抽帧 / 放弃已抽好的截图:杀 ffmpeg、删残留。任务不属于该用户时按「不存在」处理 */
export function cancelFrame(token: string, user: AuthUser): { cancelled: boolean } {
  const job = state.jobs.get(token);
  if (!job) {
    pruneTombs();
    state.tombs.set(token, Date.now());
    return { cancelled: true };
  }
  if (job.owner !== user.id) throw E.notFound("截图任务不存在");
  if (job.saving) throw E.conflict("截图正在保存,无法取消");
  job.cancelled = true;
  killChild(job);
  dispose(job);
  return { cancelled: true };
}

interface FrameSource {
  id: string;
  filename: string;
  kind: string;
  storage: string;
  storageKey: string;
  duration: number | null;
}

function runFfmpeg(job: FrameJob, file: string, sec: number): Promise<void> {
  return new Promise((resolve, reject) => {
    // 原画质:不缩放、不改像素格式,PNG 无损编码;-ss 放在 -i 前 + 转码输出 = 帧精确定位
    const args = [
      "-nostdin", "-hide_banner", "-loglevel", "error",
      "-ss", sec.toFixed(3), "-i", file,
      "-map", "0:v:0", "-frames:v", "1", "-an", "-sn", "-dn",
      "-c:v", "png", "-compression_level", "6", "-update", "1",
      "-y", job.out,
    ];
    const child = spawn(config.ffmpeg, args, { stdio: ["ignore", "ignore", "pipe"], env: childEnv(), windowsHide: true });
    job.child = child;
    let err = "";
    child.stderr?.on("data", (b: Buffer) => {
      if (err.length < 2000) err += b.toString();
    });
    const timer = setTimeout(() => {
      killChild(job);
    }, FRAME_TIMEOUT_MS);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`无法启动 ffmpeg:${e.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      job.child = null;
      if (job.cancelled) return reject(new Error("cancelled"));
      if (code === 0) return resolve();
      reject(new Error(err.trim().split("\n").slice(-2).join(" ") || `ffmpeg 退出码 ${code}`));
    });
  });
}

export async function extractFrame(
  row: FrameSource,
  user: AuthUser,
  p: { token: string; time: number },
): Promise<{ token: string; filename: string; size: number; time: number }> {
  if (!isFrameToken(p.token)) throw E.badRequest("job 必须是 16~40 位小写字母或数字");
  if (row.kind !== "video") throw E.badRequest("只有视频支持截图");
  if (!Number.isFinite(p.time) || p.time < 0) throw E.badRequest("time 必须是 ≥0 的秒数");
  if (state.jobs.has(p.token)) throw E.conflict("该截图任务已存在");
  // 成品是原分辨率无损 PNG 且保留 FRAME_TTL:限制每人 / 全局条目数与总字节,防止循环抽帧堆满 DATA_DIR/tmp
  let mine = 0;
  let bytes = 0;
  for (const j of state.jobs.values()) {
    if (j.owner === user.id) mine++;
    bytes += j.size;
  }
  if (mine >= FRAME_MAX_PER_USER) throw E.tooMany(`未处理的截图过多(上限 ${FRAME_MAX_PER_USER} 张),请先保存或取消已有截图`, 30);
  if (state.jobs.size >= FRAME_MAX_TOTAL || bytes >= FRAME_MAX_BYTES) throw E.tooMany("服务器暂存的截图已达上限,请稍后再试", 60);
  if (state.tombs.delete(p.token)) throw E.conflict("截图已取消");
  if (!(await probeTools()).ffmpeg) throw E.badRequest("服务器未安装 ffmpeg,无法截图", "ffmpeg_missing");

  // 时间点超出片尾时回退到最后一帧附近(播放器 currentTime 可能等于 duration)
  const sec = row.duration && row.duration > 0 ? Math.min(p.time, Math.max(0, row.duration - 0.05)) : p.time;
  await fs.mkdir(dirs.tmp, { recursive: true });
  const job: FrameJob = {
    token: p.token, owner: user.id, out: path.join(dirs.tmp, `frame-${p.token}.png`), stage: "running",
    cancelled: false, saving: false, child: null, filename: "", size: 0, timer: null,
  };
  state.jobs.set(job.token, job);

  try {
    await frameGate(async () => {
      if (job.cancelled) throw new Error("cancelled");
      const src = await materialize(row.storage, row.storageKey);
      try {
        if (job.cancelled) throw new Error("cancelled");
        await runFfmpeg(job, src.path, sec);
      } finally {
        await src.cleanup();
      }
    });
    if (job.cancelled) throw new Error("cancelled");
    const st = await fs.stat(/* turbopackIgnore: true */ job.out).catch(() => null);
    if (!st || st.size === 0) throw new Error("没有抽到画面(时间点可能超出视频范围)");
    const site = await getSite().catch(() => null);
    job.filename = frameFilename(row.filename, sec, new Date(), site?.timezone ?? config.defaultTimezone);
    job.size = st.size;
    job.stage = "ready";
    job.timer = setTimeout(() => dispose(job), FRAME_TTL_MS);
    job.timer.unref();
    return { token: job.token, filename: job.filename, size: job.size, time: sec };
  } catch (e) {
    killChild(job);
    dispose(job);
    if (job.cancelled) throw E.conflict("截图已取消");
    if (e instanceof Error && e.message !== "cancelled") {
      if ((e as { status?: number }).status) throw e;
      throw E.badRequest(`抽帧失败:${e.message}`, "frame_failed");
    }
    throw E.conflict("截图已取消");
  }
}

async function sha256File(file: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(/* turbopackIgnore: true */ file)) h.update(chunk as Buffer);
  return h.digest("hex");
}

/** 把已抽好的截图保存进指定相册(album 为空 = 未归类收件箱);失败时暂存文件保留,可改选别的相册重试 */
export async function saveFrame(token: string, user: AuthUser, album: string | null): Promise<IngestResult> {
  const job = state.jobs.get(token);
  if (!job || job.owner !== user.id) throw E.notFound("截图不存在或已过期,请重新截图");
  if (job.stage !== "ready") throw E.conflict("截图尚未完成");
  if (job.saving) throw E.conflict("截图正在保存");
  job.saving = true;
  try {
    const target = await resolveTarget({ album }, user);
    const file: UploadedTmp = { name: job.filename, mime: "image/png", tmp: job.out, size: job.size, hash: await sha256File(job.out), truncated: false };
    const r = await ingestOne(file, target, { user, note: "", duplicate: "keep" });
    if (r.status === "error") throw E.conflict(r.error ?? "保存失败");
    // 本地/挂载存储已移走临时文件;WebDAV 的临时副本由派生任务负责清理
    dispose(job, target.storage !== "webdav");
    return r;
  } finally {
    job.saving = false;
  }
}
