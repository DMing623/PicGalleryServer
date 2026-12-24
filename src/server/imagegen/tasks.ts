// SPDX-License-Identifier: MIT
import { createHash, randomBytes, randomInt } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { and, desc, eq, inArray, isNull, ne } from "drizzle-orm";
import sharp from "sharp";
import { db } from "@/db";
import { media } from "@/db/schema";
import { LIMITS, type RefInfo, type TaskDto, type TaskItemDto, type TaskParams } from "@/lib/imagegen";
import { resolveAlbum, scopeIds } from "../albums";
import type { AuthUser } from "../auth";
import { config, dirs } from "../config";
import { E } from "../http";
import { derivedPath } from "../media/derive";
import { ingestOne, resolveTarget } from "../media/ingest";
import { materialize } from "../storage";
import { generate, UpstreamError, type RefFile } from "./client";
import { getConfig } from "./config";

/**
 * 生图任务队列(单进程):任务在服务端执行,与浏览器页面无关,刷新 / 关闭页面不影响进度。
 * 任务记录落盘到 DATA_DIR/imagegen/tasks.json;服务重启时未完成的任务标记为「已中断」,可手动重试。
 */

const GLOBAL_CONCURRENCY = 8;
const KEEP_TASKS = 100;
const REF_TTL_MS = 7 * 24 * 3600_000;

const root = () => path.join(config.dataDir, "imagegen");
const refsDir = () => path.join(root(), "refs");
const storeFile = () => path.join(root(), "tasks.json");

interface State {
  tasks?: Promise<TaskDto[]>;
  aborts: Map<string, AbortController>;
  active: number;
  waiters: Array<() => void>;
  saving: Promise<void>;
}

const holder = globalThis as typeof globalThis & { __pgsImagegen?: State };
const state: State = (holder.__pgsImagegen ??= { aborts: new Map(), active: 0, waiters: [], saving: Promise.resolve() });

function load(): Promise<TaskDto[]> {
  return (state.tasks ??= (async () => {
    let list: TaskDto[] = [];
    try {
      list = JSON.parse(await fs.readFile(storeFile(), "utf8"));
    } catch {
      /* 首次使用 */
    }
    for (const t of list) {
      if (t.status !== "running") continue;
      t.status = "interrupted";
      for (const i of t.items) {
        if (i.status === "queued" || i.status === "running") Object.assign(i, { status: "canceled", error: "服务重启,任务中断" });
      }
    }
    return list;
  })());
}

function save(): void {
  state.saving = state.saving
    .then(async () => {
      const list = await load();
      await fs.mkdir(root(), { recursive: true });
      await fs.writeFile(`${storeFile()}.tmp`, JSON.stringify(list), { mode: 0o600 });
      await fs.rename(`${storeFile()}.tmp`, storeFile());
    })
    .catch((e) => console.error("[imagegen] 保存任务记录失败", e));
}

export async function listTasks(): Promise<TaskDto[]> {
  return load();
}

/* ---------- 参考图 ---------- */

const UPLOAD_ID = /^[a-f0-9]{24}$/;

export function uploadPath(id: string): string {
  if (!UPLOAD_ID.test(id)) throw E.badRequest("参考图标识无效");
  return path.join(refsDir(), `${id}.png`);
}

/** 统一转成接口友好的 PNG/JPEG,长边 ≤2048 */
async function encodeRef(input: string): Promise<{ data: Buffer; mime: string; ext: string }> {
  const img = sharp(input, { limitInputPixels: 120_000_000 }).rotate().resize({ width: 2048, height: 2048, fit: "inside", withoutEnlargement: true });
  const meta = await sharp(input).metadata();
  return meta.hasAlpha
    ? { data: await img.png().toBuffer(), mime: "image/png", ext: "png" }
    : { data: await img.jpeg({ quality: 92 }).toBuffer(), mime: "image/jpeg", ext: "jpg" };
}

export async function storeUpload(tmp: string): Promise<string> {
  await fs.mkdir(refsDir(), { recursive: true });
  for (const f of await fs.readdir(refsDir())) {
    const full = path.join(refsDir(), f);
    const st = await fs.stat(full).catch(() => null);
    if (st && Date.now() - st.mtimeMs > REF_TTL_MS) await fs.rm(full, { force: true });
  }
  const id = randomBytes(12).toString("hex");
  try {
    await sharp(tmp, { limitInputPixels: 120_000_000 })
      .rotate()
      .resize({ width: 2048, height: 2048, fit: "inside", withoutEnlargement: true })
      .png()
      .toFile(uploadPath(id));
  } catch {
    throw E.badRequest("无法识别的图片文件(支持 JPG / PNG / WebP / GIF / TIFF / AVIF)");
  }
  return id;
}

async function readRef(ref: string, index: number): Promise<RefFile> {
  const [kind, id] = [ref.slice(0, 1), ref.slice(2)];
  if (kind === "u") {
    const e = await encodeRef(uploadPath(id)).catch(() => {
      throw new UpstreamError("上传的参考图已过期,请重新上传");
    });
    return { name: `ref${index}.${e.ext}`, mime: e.mime, data: e.data };
  }
  const [row] = await db.select().from(media).where(eq(media.id, id)).limit(1);
  if (!row) throw new UpstreamError("参考图已被删除");
  const local = await materialize(row.storage, row.storageKey);
  try {
    // HEIC / BMP 等 sharp 解不了的格式回退到已生成的预览图
    const e = await encodeRef(local.path).catch(() => encodeRef(derivedPath(row.id, "preview")));
    return { name: `ref${index}.${e.ext}`, mime: e.mime, data: e.data };
  } finally {
    await local.cleanup();
  }
}

/** 抽图相册里的全部图片(用户可见范围内) */
async function poolOf(album: string, recursive: boolean, user: AuthUser): Promise<RefInfo[]> {
  let where;
  if (album === "_unsorted") where = isNull(media.albumId);
  else {
    const { t, album: a, allowed } = await resolveAlbum(album, user);
    const ids = scopeIds(t, a, recursive, allowed);
    if (!ids.length) return [];
    where = inArray(media.albumId, ids);
  }
  const rows = await db
    .select({ id: media.id, name: media.filename })
    .from(media)
    .where(and(where, eq(media.kind, "image"), ne(media.status, "failed")))
    .orderBy(desc(media.sortAt))
    .limit(LIMITS.pool);
  return rows.map((r) => ({ ref: `m:${r.id}`, name: r.name }));
}

/** 洗牌发牌式抽取:整个相册抽完一遍之前不重复;单轮内不重复 */
export function drawRounds<T>(pool: T[], rounds: number, k: number, rand: (n: number) => number = (n) => randomInt(n)): T[][] {
  const per = Math.min(k, pool.length);
  let deck: T[] = [];
  return Array.from({ length: per > 0 ? rounds : 0 }, () => {
    const hand: T[] = [];
    while (hand.length < per) {
      if (!deck.length) {
        deck = [...pool];
        for (let i = deck.length - 1; i > 0; i--) {
          const j = rand(i + 1);
          [deck[i], deck[j]] = [deck[j], deck[i]];
        }
      }
      const at = deck.findIndex((x) => !hand.includes(x));
      if (at < 0) deck = [];
      else hand.push(deck.splice(at, 1)[0]);
    }
    return hand;
  });
}

/* ---------- 任务 ---------- */

const int = (v: unknown, min: number, max: number, dflt: number) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt;
};
const word = (v: unknown) => (typeof v === "string" && /^[a-z0-9_-]{0,20}$/i.test(v) ? v : "");

function parseExtra(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const v = JSON.parse(raw);
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
  } catch {
    /* 落到下面的报错 */
  }
  throw E.badRequest('附加参数必须是 JSON 对象,例如 {"seed": 1}');
}

export async function createTask(body: Record<string, unknown>, user: AuthUser): Promise<TaskDto> {
  const cfg = await getConfig();
  if (!cfg.baseUrl) throw E.badRequest("请先填写并保存接口地址");
  const prompt = String(body.prompt ?? "").trim().slice(0, LIMITS.prompt);
  if (!prompt) throw E.badRequest("请填写提示词");
  const model = String(body.model ?? cfg.model).trim().slice(0, 200);
  if (!model) throw E.badRequest("请选择模型");
  const size = String(body.size ?? "");
  if (size && !/^\d{2,5}x\d{2,5}$/.test(size)) throw E.badRequest("尺寸格式应为 宽x高,例如 1024x1024");
  const extra = String(body.extra ?? "").slice(0, 4000);
  parseExtra(extra);

  const fixedRefs: RefInfo[] = (Array.isArray(body.fixedRefs) ? body.fixedRefs : []).slice(0, LIMITS.refsPerRequest).map((r) => {
    const x = r as Partial<RefInfo>;
    if (!/^(m:[a-z0-9]{6,32}|u:[a-f0-9]{24})$/i.test(String(x?.ref))) throw E.badRequest("参考图标识无效");
    return { ref: String(x.ref), name: String(x.name ?? "").slice(0, 200) };
  });

  const poolAlbum = String(body.poolAlbum ?? "");
  const poolRecursive = body.poolRecursive === true;
  const perRound = int(body.perRound, 1, LIMITS.refsPerRequest, 1);
  const rounds = int(body.rounds, 1, LIMITS.rounds, 1);
  const targetAlbum = String(body.targetAlbum ?? "");
  // 提前校验目标相册(不存在 / 只读时直接报错,而不是生成完才丢图)
  await resolveTarget({ album: targetAlbum || null });

  let drawn: RefInfo[][] = [];
  if (poolAlbum) {
    const pool = await poolOf(poolAlbum, poolRecursive, user);
    if (!pool.length) throw E.badRequest("抽图相册里没有可用的图片");
    drawn = drawRounds(pool, rounds, perRound);
  }

  const params: TaskParams = {
    prompt,
    model,
    size,
    quality: word(body.quality),
    background: word(body.background),
    outputFormat: word(body.outputFormat),
    n: int(body.n, 1, LIMITS.n, 1),
    extra,
    rounds,
    concurrency: int(body.concurrency, 1, LIMITS.concurrency, 2),
    fixedRefs,
    poolAlbum,
    poolRecursive,
    perRound,
    targetAlbum,
    saveNote: body.saveNote !== false,
  };
  const task: TaskDto = {
    id: randomBytes(12).toString("hex"),
    createdAt: new Date().toISOString(),
    status: "running",
    params,
    items: Array.from({ length: rounds }, (_, index) => ({
      index,
      status: "queued" as const,
      refs: [...fixedRefs, ...(drawn[index] ?? [])].slice(0, LIMITS.refsPerRequest).map((r) => r.ref),
      results: [],
    })),
  };
  const list = await load();
  list.unshift(task);
  while (list.length > KEEP_TASKS && list[list.length - 1].status !== "running") list.pop();
  save();
  void run(task, user);
  return task;
}

async function acquire() {
  while (state.active >= GLOBAL_CONCURRENCY) await new Promise<void>((r) => state.waiters.push(r));
  state.active++;
}
function release() {
  state.active--;
  state.waiters.shift()?.();
}

async function run(task: TaskDto, user: AuthUser) {
  const abort = new AbortController();
  state.aborts.set(task.id, abort);
  const queue = task.items.filter((i) => i.status === "queued");
  const worker = async () => {
    for (let item = queue.shift(); item && !abort.signal.aborted; item = queue.shift()) {
      await acquire();
      try {
        if (!abort.signal.aborted) await runItem(task, item, user, abort.signal);
      } finally {
        release();
        save();
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(task.params.concurrency, queue.length) }, worker));
  state.aborts.delete(task.id);
  for (const i of task.items) if (i.status === "queued") i.status = "canceled";
  task.status = abort.signal.aborted ? "canceled" : task.items.every((i) => i.status === "failed") ? "failed" : "done";
  save();
}

/** 限流(429)时退避重试;其它错误不自动重试,避免重复计费 */
async function withRetry<T>(fn: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof UpstreamError) || e.status !== 429 || attempt >= 2 || signal.aborted) throw e;
      await new Promise((r) => setTimeout(r, 5000 * (attempt + 1)));
    }
  }
}

async function runItem(task: TaskDto, item: TaskItemDto, user: AuthUser, signal: AbortSignal) {
  const started = Date.now();
  item.status = "running";
  item.error = undefined;
  try {
    const p = task.params;
    const refs: RefFile[] = [];
    for (const [i, ref] of item.refs.entries()) refs.push(await readRef(ref, i));
    const cfg = await getConfig();
    const images = await withRetry(() => generate(cfg, { ...p, extra: parseExtra(p.extra) }, refs, signal), signal);
    for (const data of images) item.results.push(await keep(data, task, user));
    item.status = "done";
  } catch (e) {
    item.status = signal.aborted ? "canceled" : "failed";
    item.error = signal.aborted ? "已取消" : (e instanceof Error ? e.message : String(e)).slice(0, 600);
  }
  item.ms = Date.now() - started;
}

/** 生成结果入库:默认进「未归类」,指定了相册则进相册 */
async function keep(data: Buffer, task: TaskDto, user: AuthUser): Promise<string> {
  const format = (await sharp(data).metadata().catch(() => null))?.format;
  const ext = format === "jpeg" ? "jpg" : format;
  if (!ext || !["jpg", "png", "webp", "gif", "avif", "tiff"].includes(ext)) throw new UpstreamError("接口返回的内容不是可识别的图片");
  await fs.mkdir(dirs.tmp, { recursive: true });
  const tmp = path.join(dirs.tmp, `ai-${randomBytes(8).toString("hex")}`);
  await fs.writeFile(tmp, data);
  try {
    const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
    const res = await ingestOne(
      { name: `ai_${stamp}_${randomBytes(3).toString("hex")}.${ext}`, mime: `image/${format}`, tmp, size: data.length, hash: createHash("sha256").update(data).digest("hex"), truncated: false },
      await resolveTarget({ album: task.params.targetAlbum || null }),
      { user, duplicate: "keep", note: task.params.saveNote ? task.params.prompt.slice(0, 2000) : "" },
    );
    if (!res.id) throw new UpstreamError(res.error || "图片入库失败");
    return res.id;
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

async function find(id: string): Promise<TaskDto> {
  const t = (await load()).find((x) => x.id === id);
  if (!t) throw E.notFound("任务不存在");
  return t;
}

export async function cancelTask(id: string): Promise<TaskDto> {
  const t = await find(id);
  state.aborts.get(id)?.abort();
  return t;
}

export async function retryTask(id: string, user: AuthUser): Promise<TaskDto> {
  const t = await find(id);
  if (t.status === "running" || state.aborts.has(id)) throw E.conflict("任务仍在进行中");
  const again = t.items.filter((i) => i.status === "failed" || i.status === "canceled");
  if (!again.length) throw E.badRequest("没有需要重试的项目");
  for (const i of again) Object.assign(i, { status: "queued", error: undefined, results: [] });
  t.status = "running";
  save();
  void run(t, user);
  return t;
}

export async function deleteTask(id: string): Promise<void> {
  const t = await find(id);
  if (t.status === "running") throw E.conflict("请先取消任务");
  const list = await load();
  list.splice(list.indexOf(t), 1);
  save();
}
