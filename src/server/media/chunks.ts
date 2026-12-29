// SPDX-License-Identifier: MIT
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { config, dirs } from "../config";
import { ApiError, E } from "../http";
import type { UploadedTmp } from "./upload";

/**
 * 大文件分片上传(应对 Cloudflare 橙/黄云等对单次请求体 100MB 的限制)。
 *
 * 流程(全部走 /api/v1/media/upload/*,见 api/media.ts):
 *   init      声明文件名/大小 → 返回 uploadId、分片大小 chunkSize、分片数 total
 *   chunk     PUT 原始二进制(application/octet-stream),每片 ≤ chunkSize,可重试、可乱序、可续传
 *   complete  服务端按序拼接 + 计算 SHA-256 → 交给与普通上传相同的 ingestOne 入库
 *   abort     DELETE 放弃并清理
 *
 * 会话落盘在 DATA_DIR/tmp/chunks-<uploadId>/(meta.json + 每片一个 p<序号> 文件);
 * 不占进程内存;ready.ts#cleanTmp 启动时整体清理,之后每小时清理 6h 无活动的会话目录。
 */

interface ChunkMeta {
  id: string;
  owner: string;
  filename: string;
  mime: string;
  size: number;
  chunkSize: number;
  total: number;
  createdAt: number;
}

const ID_RE = /^[a-f0-9]{24}$/;
/** 同时存在的分片会话总数上限(防止被刷满磁盘) */
const MAX_SESSIONS = 200;
/** 单个用户同时存在的分片会话上限 */
const MAX_SESSIONS_PER_USER = 8;
/** 单文件最大分片数 */
const MAX_CHUNKS = 20000;
/** 正在拼接的会话:同一会话不允许并发 complete */
const assembling = new Set<string>();

const sessionDir = (id: string) => path.join(dirs.tmp, `chunks-${id}`);
const partPath = (id: string, index: number) => path.join(sessionDir(id), `p${String(index).padStart(6, "0")}`);

export const chunkingEnabled = () => config.uploadChunkMb > 0;
export const chunkSizeBytes = () => config.uploadChunkMb * 1024 * 1024;

async function freeBytes(): Promise<number | null> {
  const st = await fs.statfs(dirs.tmp).catch(() => null);
  return st ? Number(st.bavail) * Number(st.bsize) : null;
}

async function loadMeta(id: string, owner: string): Promise<ChunkMeta> {
  if (!ID_RE.test(id)) throw E.notFound("上传会话不存在或已过期");
  let meta: ChunkMeta;
  try {
    meta = JSON.parse(await fs.readFile(path.join(sessionDir(id), "meta.json"), "utf8")) as ChunkMeta;
  } catch {
    throw E.notFound("上传会话不存在或已过期");
  }
  // 会话只属于创建者(用户之间不互通,避免串用)
  if (meta.owner !== owner) throw E.notFound("上传会话不存在或已过期");
  return meta;
}

/** 声明一个分片上传会话 */
const cg = globalThis as typeof globalThis & { __pgsChunkInit?: Promise<unknown> };

/** init 串行化:「读目录计数 → 判断配额 → 建目录」不再被并发请求同时穿过(原先 read-then-check 可突破每用户/全局会话上限) */
export function initChunked(input: { owner: string; filename: unknown; size: unknown; mime?: unknown }) {
  const run = (cg.__pgsChunkInit ?? Promise.resolve()).then(() => initChunkedLocked(input));
  cg.__pgsChunkInit = run.catch(() => undefined);
  return run;
}

async function initChunkedLocked(input: { owner: string; filename: unknown; size: unknown; mime?: unknown }) {
  if (!chunkingEnabled()) throw E.badRequest("分片上传已关闭(UPLOAD_CHUNK_MB=0),请直接上传", "chunk_disabled");
  const filename = typeof input.filename === "string" ? input.filename.trim().slice(0, 255) : "";
  if (!filename) throw E.badRequest("缺少 filename");
  const size = Number(input.size);
  if (!Number.isSafeInteger(size) || size <= 0) throw E.badRequest("size 必须是正整数(字节)");
  if (config.maxUploadMb > 0 && size > config.maxUploadMb * 1024 * 1024) {
    throw E.payloadTooLarge(`文件超过 MAX_UPLOAD_MB(${config.maxUploadMb}MB)限制`);
  }
  const chunkSize = chunkSizeBytes();
  const total = Math.ceil(size / chunkSize);
  if (total > MAX_CHUNKS) throw E.badRequest(`分片数过多(${total} > ${MAX_CHUNKS}),请调大 UPLOAD_CHUNK_MB`);

  await fs.mkdir(dirs.tmp, { recursive: true });
  const dirsList = (await fs.readdir(dirs.tmp).catch(() => [] as string[])).filter((f) => f.startsWith("chunks-"));
  // 每个用户各自有并发会话配额:单个账户不能占满全站的名额(全局上限只做兜底)
  let mine = 0;
  for (let i = 0; i < dirsList.length; i += 50) {
    const metas = await Promise.all(
      dirsList.slice(i, i + 50).map((d) => fs.readFile(path.join(dirs.tmp, d, "meta.json"), "utf8").then((t) => (JSON.parse(t) as ChunkMeta).owner, () => null)),
    );
    mine += metas.filter((o) => o === input.owner).length;
  }
  if (mine >= MAX_SESSIONS_PER_USER) throw E.tooMany(`你同时进行的分片上传过多(上限 ${MAX_SESSIONS_PER_USER} 个),请等待完成或取消未完成的上传`, 30);
  if (dirsList.length >= MAX_SESSIONS) throw E.tooMany("同时进行的分片上传过多,请稍后再试", 30);
  // 峰值占用 ≈ 文件大小(分片) + 1 个分片(拼接时边拼边删分片)
  const free = await freeBytes();
  if (free !== null && free < size + chunkSize + config.minFreeDiskMb * 1048576) {
    throw new ApiError(507, "insufficient_storage", `服务器剩余空间不足(${Math.round(free / 1048576)}MB),已拒绝上传`);
  }

  const id = randomBytes(12).toString("hex");
  const meta: ChunkMeta = {
    id, owner: input.owner, filename, mime: typeof input.mime === "string" ? input.mime.slice(0, 120) : "",
    size, chunkSize, total, createdAt: Date.now(),
  };
  await fs.mkdir(sessionDir(id), { recursive: true });
  await fs.writeFile(path.join(sessionDir(id), "meta.json"), JSON.stringify(meta));
  return { uploadId: id, chunkSize, total, size };
}

/** 已收到的分片序号(用于断点续传) */
export async function chunkStatus(id: string, owner: string) {
  const meta = await loadMeta(id, owner);
  const names = await fs.readdir(sessionDir(id)).catch(() => [] as string[]);
  const received = names.filter((n) => /^p\d{6}$/.test(n)).map((n) => Number(n.slice(1))).sort((a, b) => a - b);
  return { uploadId: id, filename: meta.filename, size: meta.size, chunkSize: meta.chunkSize, total: meta.total, received };
}

/** 接收一个分片:流式写入临时名,长度校验通过后原子改名,可安全重试(同序号覆盖) */
export async function saveChunk(id: string, owner: string, indexRaw: string | null, req: Request) {
  const meta = await loadMeta(id, owner);
  const index = Number(indexRaw);
  if (indexRaw === null || !Number.isInteger(index) || index < 0 || index >= meta.total) {
    throw E.badRequest(`index 必须是 0..${meta.total - 1} 的整数`);
  }
  const expected = index === meta.total - 1 ? meta.size - meta.chunkSize * (meta.total - 1) : meta.chunkSize;
  const declared = req.headers.get("content-length");
  if (declared !== null && Number(declared) !== expected) {
    throw E.badRequest(`第 ${index} 片大小应为 ${expected} 字节,实际声明 ${declared}`, "chunk_size_mismatch");
  }
  if (!req.body) throw E.badRequest("缺少分片数据");

  const tmp = path.join(sessionDir(id), `.w-${index}-${randomBytes(4).toString("hex")}`);
  let got = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      got += chunk.length;
      if (got > expected) cb(E.payloadTooLarge(`第 ${index} 片超过应有大小(${expected} 字节)`));
      else cb(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(req.body as never), counter, createWriteStream(tmp));
    if (got !== expected) throw E.badRequest(`第 ${index} 片大小应为 ${expected} 字节,实际收到 ${got}`, "chunk_size_mismatch");
    await fs.rename(tmp, partPath(id, index));
  } catch (e) {
    await fs.unlink(tmp).catch(() => undefined);
    throw e;
  }
  return { index, size: got };
}

/** 按序拼接全部分片并计算 SHA-256,返回与 parseUpload 同形的临时文件描述(交给 ingestOne);成功后清理会话目录 */
export async function assembleChunks(id: string, owner: string): Promise<UploadedTmp> {
  const meta = await loadMeta(id, owner);
  if (assembling.has(id)) throw E.conflict("该上传会话正在合并中");
  const st = await chunkStatus(id, owner);
  const have = new Set(st.received);
  const missing: number[] = [];
  for (let i = 0; i < meta.total; i++) if (!have.has(i)) missing.push(i);
  if (missing.length) {
    throw new ApiError(409, "chunks_missing", `还缺 ${missing.length} 个分片(如第 ${missing.slice(0, 5).join(", ")} 片),请补传后重试`);
  }

  assembling.add(id);
  const out = path.join(dirs.tmp, `up-${randomBytes(8).toString("hex")}`);
  const ws = createWriteStream(out);
  let wsErr: Error | null = null;
  ws.on("error", (e) => {
    wsErr = e;
  });
  const hash = createHash("sha256");
  let size = 0;
  try {
    for (let i = 0; i < meta.total; i++) {
      await new Promise<void>((resolve, reject) => {
        const rs = createReadStream(partPath(id, i));
        const onWsErr = (e: Error) => reject(e);
        ws.once("error", onWsErr);
        rs.on("data", (c) => {
          hash.update(c);
          size += c.length;
        });
        rs.on("error", reject);
        rs.on("end", () => {
          ws.removeListener("error", onWsErr);
          resolve();
        });
        rs.pipe(ws, { end: false });
      });
      if (wsErr) throw wsErr;
      await fs.unlink(partPath(id, i)).catch(() => undefined); // 边拼边删,降低磁盘峰值
    }
    await new Promise<void>((resolve, reject) => {
      ws.once("error", reject);
      ws.end(resolve);
    });
    if (size !== meta.size) throw E.badRequest(`合并后大小 ${size} 与声明的 ${meta.size} 不一致`, "chunk_size_mismatch");
  } catch (e) {
    ws.destroy();
    await fs.unlink(out).catch(() => undefined);
    throw e;
  } finally {
    assembling.delete(id);
  }
  await fs.rm(sessionDir(id), { recursive: true, force: true }).catch(() => undefined);
  return { name: meta.filename, mime: meta.mime, tmp: out, size, hash: hash.digest("hex"), truncated: false };
}

/** 放弃上传并清理已收到的分片 */
export async function abortChunked(id: string, owner: string): Promise<void> {
  await loadMeta(id, owner);
  await fs.rm(sessionDir(id), { recursive: true, force: true }).catch(() => undefined);
}
