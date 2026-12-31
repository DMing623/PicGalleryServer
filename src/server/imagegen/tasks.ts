// SPDX-License-Identifier: MIT
import { createHash, randomBytes, randomInt } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { and, desc, eq, inArray, isNull, ne } from "drizzle-orm";
import sharp from "sharp";
import { db } from "@/db";
import { media } from "@/db/schema";
import { HISTORY_KEEP, LIMITS, REF_TOTAL_MB, type RefInfo, type TaskDto, type TaskItemDto, type TaskParams } from "@/lib/imagegen";
import { deleteMediaByIds, resolveAlbum, scopeIds } from "../albums";
import { can, loadUser, type AuthUser } from "../auth";
import { config, dirs } from "../config";
import { E } from "../http";
import { derivedPath } from "../media/derive";
import { hdBaseForRef, loadVisibleImage } from "../hd/service";
import { ingestOne, resolveTarget } from "../media/ingest";
import { materialize } from "../storage";
import { generate, UpstreamError, type RefFile } from "./client";
import { fitRef } from "./fit";
import { getConfig, getProfile, listProfiles } from "./config";

/**
 * 生图任务队列(单进程):任务在服务端执行,与浏览器页面无关,刷新 / 关闭页面不影响进度。
 * 任务记录落盘到 DATA_DIR/imagegen/tasks.json;服务重启时未完成的任务标记为「已中断」,可手动重试。
 */

const GLOBAL_CONCURRENCY = 8;
/** 历史(按账户分别计数):最近一次任务 + 之前的 HISTORY_KEEP 条;超出自动删除。批量任务只留内存、不入历史 */
const KEEP_HISTORY = HISTORY_KEEP + 1;
const KEEP_BATCH = 5;
/** 上传参考图跟随任务记录保留;只上传、没被任何任务引用的 6 小时后删除 */
const REF_ORPHAN_TTL_MS = 6 * 3600_000;
/** 每个账户同时保留的上传参考图上限,防止占满存储 */
const REF_MAX_PER_USER = 200;
const REF_THUMB_EDGE = 480;

const root = () => path.join(config.dataDir, "imagegen");
const refsDir = () => path.join(root(), "refs");
/** 账户隔离:上传参考图放在 refs/<账户目录>/ 下,别的账户即使猜到文件 id 也读不到 */
const ownerDir = (ownerId: string) => createHash("sha1").update(ownerId).digest("hex").slice(0, 16);
const userRefsDir = (ownerId: string) => path.join(refsDir(), ownerDir(ownerId));
/** 任务归属:旧版任务没有 ownerId,只对管理员可见 */
const owns = (t: TaskDto, u: AuthUser) => (t.ownerId ? t.ownerId === u.id : u.role === "admin");
const storeFile = () => path.join(root(), "tasks.json");

interface State {
  tasks?: Promise<TaskDto[]>;
  aborts: Map<string, AbortController>;
  active: number;
  waiters: Array<() => void>;
  saving: Promise<void>;
  /** 正在创建中的任务所引用的参考图(尚未进任务列表),清理时跳过 */
  pins?: Set<string[]>;
}

const holder = globalThis as typeof globalThis & { __pgsImagegen?: State };
const state: State = (holder.__pgsImagegen ??= { aborts: new Map(), active: 0, waiters: [], saving: Promise.resolve() });

function load(): Promise<TaskDto[]> {
  return (state.tasks ??= (async () => {
    let list: TaskDto[] = [];
    try {
      list = (JSON.parse(await fs.readFile(storeFile(), "utf8")) as TaskDto[]).filter((t) => !t.params.batch);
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
    prune(list);
    startRefSweeper();
    return list;
  })());
}

const refKey = (ownerId: string, id: string) => `${ownerDir(ownerId)}/${id}`;
const refKeys = (t: TaskDto) => t.items.flatMap((i) => i.refs).filter((r) => r.startsWith("u:")).map((r) => refKey(t.ownerId ?? "", r.slice(2)));

/**
 * 列表按创建时间倒序:每个账户已结束的普通任务只保留 KEEP_HISTORY 条、批量任务只保留 KEEP_BATCH 条,更旧的自动删除,
 * 随记录淘汰的上传参考图(及其缩略图)立即清理。
 */
function prune(list: TaskDto[]): void {
  const counts = new Map<string, number>();
  const gone = new Set<string>();
  for (let i = 0; i < list.length; i++) {
    const t = list[i];
    if (t.status === "running") continue;
    const k = `${t.ownerId ?? ""}|${t.params.batch ? "b" : "h"}`;
    const n = (counts.get(k) ?? 0) + 1;
    counts.set(k, n);
    if (n > (t.params.batch ? KEEP_BATCH : KEEP_HISTORY)) {
      for (const r of refKeys(t)) gone.add(r);
      list.splice(i, 1);
      i--;
    }
  }
  if (gone.size) void sweepRefs(gone).catch(() => undefined);
}

function save(): void {
  state.saving = state.saving
    .then(async () => {
      const list = await load();
      await fs.mkdir(root(), { recursive: true });
      // 批量任务不写历史:只保存普通任务
      await fs.writeFile(`${storeFile()}.tmp`, JSON.stringify(list.filter((t) => !t.params.batch)), { mode: 0o600 });
      await fs.rename(`${storeFile()}.tmp`, storeFile());
    })
    .catch((e) => console.error("[imagegen] 保存任务记录失败", e));
}

export async function listTasks(user: AuthUser): Promise<TaskDto[]> {
  return (await load()).filter((t) => owns(t, user));
}

/* ---------- 参考图 ---------- */

const UPLOAD_ID = /^[a-f0-9]{24}$/;

function uploadFile(id: string, user: AuthUser, suffix: string): string {
  if (!UPLOAD_ID.test(id)) throw E.badRequest("参考图标识无效");
  return path.join(userRefsDir(user.id), `${id}${suffix}`);
}

const sniffMime = (b: Buffer) => (b[0] === 0xff ? "image/jpeg" : b[0] === 0x89 ? "image/png" : "image/webp");

/** 读取当前账户的一张上传参考图;thumb=true 优先返回缩略图。`.png` 是旧版本的存储名 */
export async function readUpload(id: string, user: AuthUser, thumb = false): Promise<{ data: Buffer; mime: string } | null> {
  for (const suffix of [...(thumb ? [".thumb.webp"] : []), ".img", ".png"]) {
    const data = await fs.readFile(uploadFile(id, user, suffix)).catch(() => null);
    if (data) return { data, mime: sniffMime(data) };
  }
  return null;
}

/**
 * 清理上传参考图(按账户目录):仍被任务记录引用的一律保留;没被引用的 6 小时后删。
 * `only` 指定时只处理这些「账户目录/参考图 id」且立即删除未被引用的(任务记录被删除 / 淘汰时调用)。
 * 触发:启动后首次读取任务、每小时定时、每次上传、删除 / 淘汰任务。
 */
async function sweepRefs(only?: Set<string>): Promise<void> {
  const used = new Set((await load()).flatMap(refKeys));
  const dirsList = await fs.readdir(refsDir(), { withFileTypes: true }).catch(() => []);
  for (const d of dirsList) {
    const full = path.join(refsDir(), d.name);
    if (!d.isDirectory()) {
      // 旧版平铺文件:已无法归属,过期即删
      const st = await fs.stat(full).catch(() => null);
      if (st && Date.now() - st.mtimeMs > REF_ORPHAN_TTL_MS) await fs.rm(full, { force: true });
      continue;
    }
    for (const f of await fs.readdir(full).catch(() => [] as string[])) {
      const key = `${d.name}/${f.split(".")[0]}`;
      if ((only && !only.has(key)) || used.has(key) || [...(state.pins ?? [])].some((p) => p.includes(key))) continue;
      if (!only) {
        const st = await fs.stat(path.join(full, f)).catch(() => null);
        if (!st || Date.now() - st.mtimeMs <= REF_ORPHAN_TTL_MS) continue;
      }
      await fs.rm(path.join(full, f), { force: true });
    }
    // 空目录才会回收,且至少闲置 10 分钟:否则会把「刚 mkdir、尚未写入」的上传目录删掉,导致参考图上传失败
    const dst = await fs.stat(full).catch(() => null);
    if (dst && Date.now() - dst.mtimeMs > 600_000) await fs.rmdir(full).catch(() => undefined);
  }
}

function startRefSweeper(): void {
  const h = globalThis as typeof globalThis & { __pgsRefSweep?: NodeJS.Timeout };
  if (h.__pgsRefSweep) return;
  h.__pgsRefSweep = setInterval(() => void sweepRefs().catch(() => undefined), 3600_000);
  h.__pgsRefSweep.unref?.();
  setTimeout(() => void sweepRefs().catch(() => undefined), 30_000).unref?.();
}

export async function storeUpload(tmp: string, user: AuthUser, maxBytes: number): Promise<{ id: string; hd: boolean }> {
  const dir = userRefsDir(user.id);
  await sweepRefs().catch(() => undefined);
  await fs.mkdir(dir, { recursive: true }); // 必须在清理之后创建,且写入前再确保一次
  const count = (await fs.readdir(dir).catch(() => [] as string[])).filter((f) => !f.endsWith(".thumb.webp")).length;
  if (count >= REF_MAX_PER_USER) throw E.badRequest(`上传的参考图已达上限(${REF_MAX_PER_USER} 张),请先删除旧任务或等待自动清理`);
  const id = randomBytes(12).toString("hex");
  try {
    const fitted = await fitRef(tmp, (await fs.stat(tmp)).size, maxBytes);
    const thumb = await sharp(fitted.data).resize({ width: REF_THUMB_EDGE, height: REF_THUMB_EDGE, fit: "inside", withoutEnlargement: true }).webp({ quality: 80 }).toBuffer();
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(uploadFile(id, user, ".img"), fitted.data);
    await fs.writeFile(uploadFile(id, user, ".thumb.webp"), thumb);
    return { id, hd: fitted.hd };
  } catch {
    throw E.badRequest("无法识别的图片文件(支持 JPG / PNG / WebP / GIF / TIFF / AVIF)");
  }
}

/**
 * 读取一张参考图。相册图片:每次都按「当前账户」重新校验可见性(管理员事后收回 browse.private 立即生效),
 * 内容取服务端高清预览基图(无水印;原图字节不会送出),取不到时退回已生成的预览图。
 */
async function readRef(ref: string, index: number, user: AuthUser, maxBytes: number): Promise<RefFile> {
  const [kind, id] = [ref.slice(0, 1), ref.slice(2)];
  const file = (e: { data: Buffer; mime: string }): RefFile => ({ name: `ref${index}.${e.mime === "image/jpeg" ? "jpg" : e.mime.slice(6)}`, mime: e.mime, data: e.data });
  if (kind === "u") {
    const u = await readUpload(id, user);
    if (!u) throw new UpstreamError("上传的参考图已过期,请重新上传");
    // 上传时已按当时的上限处理过;上限之后被调小(或旧版本存下的大 PNG)时发送前再压一次
    return file(u.data.length <= maxBytes ? u : await fitRef(u.data, u.data.length, maxBytes));
  }
  const live = await loadUser(user.id);
  if (!live) throw new UpstreamError("账户已被禁用或删除");
  const row = await loadVisibleImage(id, live);
  if (!row) throw new UpstreamError("参考图已被删除,或其所在相册对当前账户已不可见");
  const base = await hdBaseForRef(row).catch(() => null);
  try {
    const src = base ?? (await fs.readFile(derivedPath(row.id, "preview")));
    return file(await fitRef(src, src.length, maxBytes));
  } catch {
    throw new UpstreamError("参考图的预览尚未生成,请稍后重试");
  }
}

/** 抽图相册里的全部图片(用户可见范围内) */
async function poolOf(album: string, recursive: boolean, user: AuthUser): Promise<RefInfo[]> {
  let where;
  if (album === "_unsorted") {
    if (!can(user, "browse.private")) throw E.forbidden("你没有权限使用「未归类」里的图片作参考图");
    where = isNull(media.albumId);
  }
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
  const all = await listProfiles(user);
  if (!can(user, "upload")) throw E.forbidden("生成结果按上传入库,需要「上传文件」权限");
  const profileId = typeof body.profileId === "string" && all.profiles.some((p) => p.id === body.profileId) ? body.profileId : all.activeId;
  const prof = all.profiles.find((p) => p.id === profileId);
  if (!prof?.baseUrl) throw E.badRequest("请先填写并保存接口地址");
  const fallbackIds = [...new Set((Array.isArray(body.fallbackIds) ? body.fallbackIds : []).map(String))]
    .filter((id) => id !== profileId && all.profiles.some((p) => p.id === id))
    .slice(0, LIMITS.fallbacks);
  const prompt = String(body.prompt ?? "").trim().slice(0, LIMITS.prompt);
  if (!prompt) throw E.badRequest("请填写提示词");
  const model = String(body.model || all.model || prof.models[0] || "").trim().slice(0, 200);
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

  const pin = fixedRefs.filter((r) => r.ref.startsWith("u:")).map((r) => refKey(user.id, r.ref.slice(2)));
  const pins = (state.pins ??= new Set());
  pins.add(pin);
  try {
    for (const r of fixedRefs) {
      if (r.ref.startsWith("m:")) {
        if (!(await loadVisibleImage(r.ref.slice(2), user))) throw E.badRequest("参考图不存在,或其所在相册对你不可见");
      } else if (!(await readUpload(r.ref.slice(2), user, true))) throw E.badRequest("上传的参考图已过期,请重新上传");
    }

    const poolAlbum = String(body.poolAlbum ?? "");
    const poolRecursive = body.poolRecursive === true;
    const perRound = int(body.perRound, 1, LIMITS.refsPerRequest, 1);
    const rounds = int(body.rounds, 1, LIMITS.rounds, 1);
    const targetAlbum = String(body.targetAlbum ?? "");
    // 提前校验目标相册(不存在 / 只读时直接报错,而不是生成完才丢图)
    await resolveTarget({ album: targetAlbum || null }, user);
    if (targetAlbum) await resolveAlbum(targetAlbum, user); // 目标相册必须对自己可见
    else if (!can(user, "browse.private")) throw E.badRequest("你无权查看「未归类」,请选择一个保存相册");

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
      profileId,
      fallbackIds,
      batch: body.batch === true,
      targetCount: int(body.targetCount, 0, LIMITS.target, 0),
    };
    const task: TaskDto = {
      id: randomBytes(12).toString("hex"),
      createdAt: new Date().toISOString(),
      status: "running",
      ownerId: user.id,
      ownerName: user.username,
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
    prune(list);
    save();
    void run(task, user);
    return task;
  } finally {
    pins.delete(pin);
  }
}

async function acquire() {
  while (state.active >= GLOBAL_CONCURRENCY) await new Promise<void>((r) => state.waiters.push(r));
  state.active++;
}
function release() {
  state.active--;
  state.waiters.shift()?.();
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const producedOf = (task: TaskDto) => task.items.reduce((n, i) => n + i.results.length, 0);

async function run(task: TaskDto, user: AuthUser) {
  const abort = new AbortController();
  state.aborts.set(task.id, abort);
  const p = task.params;
  const target = p.targetCount ?? 0;
  const queue = task.items.filter((i) => i.status === "queued");
  /** 本次运行中已确认「额度不足 / 被拒绝」的配置:后续请求直接跳过 */
  const dead = new Set<string>();
  /** 已发出但尚未返回的张数:与已生成张数一起决定还需要多少,避免超出目标数 */
  let planned = 0;
  const worker = async () => {
    for (;;) {
      if (abort.signal.aborted) return;
      if (target && producedOf(task) >= target) return;
      let idle = false;
      await acquire();
      try {
        if (abort.signal.aborted) return;
        let want = p.n;
        if (target) {
          const room = target - producedOf(task) - planned;
          if (room <= 0) {
            // 目标数已被在途请求「预订」完:等它们返回(失败了还要补上)
            if (planned === 0) return;
            idle = true;
          } else want = Math.min(p.n, room);
        }
        if (!idle) {
          const item = queue.shift();
          if (!item) return;
          planned += want;
          try {
            await runItem(task, item, user, abort.signal, want, dead);
          } finally {
            planned -= want;
          }
        }
      } finally {
        release();
        save();
      }
      if (idle) await sleep(250);
    }
  };
  await Promise.all(Array.from({ length: Math.min(p.concurrency, queue.length) }, worker));
  state.aborts.delete(task.id);
  const reached = !!target && producedOf(task) >= target;
  if (reached && !abort.signal.aborted) {
    // 达到目标数:没发出去的批次直接移除,不当作「已取消」
    task.items = task.items.filter((i) => i.status !== "queued");
  }
  for (const i of task.items) if (i.status === "queued") i.status = "canceled";
  task.status = abort.signal.aborted ? "canceled" : reached || !task.items.every((i) => i.status === "failed") ? "done" : "failed";
  prune(await load());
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

/** 是否「额度不足 / 凭据被拒」:这类错误换一个备选配置重试才有意义 */
function isQuotaError(e: unknown): boolean {
  if (!(e instanceof UpstreamError)) return false;
  if ([401, 402, 403].includes(e.status)) return true;
  return /quota|insufficient|balance|billing|credit|exhaust|payment|额度|余额|欠费|充值|用尽/i.test(e.message);
}

/** 备选配置没有该模型时,改用它自己填写的第一个模型 */
const modelFor = (models: string[], wanted: string) => (models.length && !models.includes(wanted) ? models[0] : wanted);

/** 文件名里的模型名:只留字母数字和 ._-,其余折成 - */
const fileModel = (m: string) => m.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "ai";

async function runItem(task: TaskDto, item: TaskItemDto, user: AuthUser, signal: AbortSignal, want: number, dead: Set<string>) {
  const started = Date.now();
  item.status = "running";
  item.error = undefined;
  try {
    const p = task.params;
    const refs: RefFile[] = [];
    const mb = Math.min((await listProfiles(user)).refMaxMB, REF_TOTAL_MB / Math.max(1, item.refs.length));
    for (const [i, ref] of item.refs.entries()) refs.push(await readRef(ref, i, user, mb * 1024 * 1024));
    const base = await getConfig(user);
    const chain = [p.profileId ?? "", ...(p.fallbackIds ?? [])];
    let images: Buffer[] | null = null;
    let usedModel = p.model;
    let lastErr: unknown = null;
    for (const [idx, pid] of chain.entries()) {
      if (signal.aborted) break;
      if (idx > 0 && dead.has(pid)) continue;
      if (idx === 0 && pid && dead.has(pid)) continue;
      const prof = pid ? await getProfile(user, pid) : null;
      const cfg = pid ? { ...base, baseUrl: prof?.baseUrl ?? "", apiKey: prof?.apiKey ?? "" } : base;
      if (!cfg.baseUrl) {
        dead.add(pid);
        lastErr = new UpstreamError("配置已被删除或没有接口地址");
        continue;
      }
      const model = modelFor(prof?.models ?? [], p.model);
      try {
        images = await withRetry(() => generate(cfg, { ...p, model, n: want, extra: parseExtra(p.extra) }, refs, signal), signal);
        usedModel = model;
        item.via = chain.length > 1 ? `${prof?.name ?? "配置"} · ${model}` : undefined;
        break;
      } catch (e) {
        lastErr = e;
        if (signal.aborted || !(e instanceof UpstreamError)) throw e;
        const hasNext = chain.slice(idx + 1).some((x) => !dead.has(x));
        if (isQuotaError(e)) dead.add(pid);
        // 额度不足 / 限流:有备选配置就顺序换下一个;没有就按原样报错
        else if (!(e.status === 429 && hasNext)) throw e;
        if (!hasNext) throw e;
      }
    }
    if (!images) throw lastErr ?? new UpstreamError("所有配置都不可用(额度不足或已被删除)");
    for (const data of images) item.results.push(await keep(data, task, user, usedModel));
    item.status = "done";
  } catch (e) {
    item.status = signal.aborted ? "canceled" : "failed";
    item.error = signal.aborted ? "已取消" : (e instanceof Error ? e.message : String(e)).slice(0, 600);
  }
  item.ms = Date.now() - started;
}

/** 生成结果入库:默认进「未归类」,指定了相册则进相册;文件名 = 模型名_时间戳_随机串.扩展名 */
async function keep(data: Buffer, task: TaskDto, user: AuthUser, model: string): Promise<string> {
  const format = (await sharp(data).metadata().catch(() => null))?.format;
  const ext = format === "jpeg" ? "jpg" : format;
  if (!ext || !["jpg", "png", "webp", "gif", "avif", "tiff"].includes(ext)) throw new UpstreamError("接口返回的内容不是可识别的图片");
  await fs.mkdir(dirs.tmp, { recursive: true });
  const tmp = path.join(dirs.tmp, `ai-${randomBytes(8).toString("hex")}`);
  await fs.writeFile(tmp, data);
  try {
    const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
    const res = await ingestOne(
      { name: `${fileModel(model)}_${stamp}_${randomBytes(3).toString("hex")}.${ext}`, mime: `image/${format}`, tmp, size: data.length, hash: createHash("sha256").update(data).digest("hex"), truncated: false },
      await resolveTarget({ album: task.params.targetAlbum || null }, "internal"),
      { user, duplicate: "keep", note: task.params.saveNote ? task.params.prompt.slice(0, 2000) : "" },
    );
    if (!res.id) throw new UpstreamError(res.error || "图片入库失败");
    return res.id;
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

async function find(id: string, user: AuthUser): Promise<TaskDto> {
  const t = (await load()).find((x) => x.id === id);
  if (!t || !owns(t, user)) throw E.notFound("任务不存在"); // 别人的任务一律当不存在
  return t;
}

export async function cancelTask(id: string, user: AuthUser): Promise<TaskDto> {
  const t = await find(id, user);
  state.aborts.get(id)?.abort();
  return t;
}

export async function retryTask(id: string, user: AuthUser): Promise<TaskDto> {
  const t = await find(id, user);
  if (t.status === "running" || state.aborts.has(id)) throw E.conflict("任务仍在进行中");
  const again = t.items.filter((i) => i.status === "failed" || i.status === "canceled");
  if (!again.length) throw E.badRequest("没有需要重试的项目");
  for (const i of again) Object.assign(i, { status: "queued", error: undefined, results: [] });
  t.status = "running";
  save();
  void run(t, user);
  return t;
}

/**
 * 删除任务记录。`purgeFiles` 为真时同时物理删除该任务生成的全部图片(走 `deleteMediaByIds(purge=true, block=false)`,
 * 不进黑名单、不留源文件);需要 `media.purge` 权限。先删文件再删记录:文件删除被拒绝(如只读挂载目录)时整体中止,记录保留。
 */
export async function deleteTask(id: string, user: AuthUser, opts: { purgeFiles?: boolean } = {}): Promise<{ files: { requested: number; removed: number; failed: Array<{ id: string; error: string }> } | null }> {
  const t = await find(id, user);
  if (t.status === "running") throw E.conflict("请先取消任务");
  let files: { requested: number; removed: number; failed: Array<{ id: string; error: string }> } | null = null;
  if (opts.purgeFiles) {
    if (!can(user, "media.purge")) throw E.forbidden("同时删除本地文件需要「物理删除文件」(media.purge)权限");
    const ids = [...new Set(t.items.flatMap((i) => i.results))];
    const r = await deleteMediaByIds(ids, true, { user, block: false });
    files = { requested: ids.length, removed: r.removed, failed: r.failed };
  }
  const list = await load();
  list.splice(list.indexOf(t), 1);
  save();
  // 任务没了:它独占的上传参考图立即删除
  const mine = new Set(refKeys(t));
  if (mine.size) await sweepRefs(mine).catch(() => undefined);
  return { files };
}
