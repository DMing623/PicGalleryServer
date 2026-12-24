// SPDX-License-Identifier: MIT
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import { randomBytes } from "node:crypto";
import { config, dirs } from "../config";
import { E } from "../http";
import { davDriver } from "./webdav";

/**
 * 存储抽象。存储代码(storage code)是仅用于标识字节存放位置的字符串:
 *   local = DATA_DIR 内(key 为相对路径)
 *   webdav = WebDAV 远端(key 为 `<连接id>/<相对路径>`,见 storage/webdav.ts)
 *   ext   = 挂载的服务器绝对路径(key 为绝对路径文件)
 */
export type StorageCode = "local" | "webdav" | "ext";
export const STORAGE_CODES: StorageCode[] = ["local", "webdav", "ext"];

export function isStorageCode(v: unknown): v is StorageCode {
  return typeof v === "string" && (STORAGE_CODES as string[]).includes(v);
}

export interface OpenResult {
  stream: Readable;
  size: number;
  start: number;
  end: number;
}

export interface StorageDriver {
  put(key: string, srcPath: string, mime: string): Promise<void>;
  open(key: string, range?: { start: number; end: number }, knownSize?: number): Promise<OpenResult>;
  stat(key: string): Promise<{ size: number; mtimeMs: number } | null>;
  remove(key: string): Promise<void>;
  localPath(key: string): string | null;
}

export async function moveFile(src: string, dst: string): Promise<void> {
  await fs.mkdir(path.dirname(dst), { recursive: true });
  try {
    await fs.rename(src, dst);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
    await pipeline(createReadStream(src), createWriteStream(dst));
    await fs.unlink(src);
  }
}

function fsDriver(resolve: (key: string) => string): StorageDriver {
  return {
    async put(key, srcPath) {
      await moveFile(srcPath, resolve(key));
    },
    async open(key, range, knownSize) {
      const p = resolve(key);
      let size = knownSize;
      if (size === undefined) {
        const st = await fs.stat(p).catch(() => null);
        if (!st || !st.isFile()) throw E.notFound("原文件不存在或已被移除");
        size = st.size;
      }
      const start = range?.start ?? 0;
      const end = Math.min(range?.end ?? size - 1, size - 1);
      // 64KB 水位:配合 files.ts#toWeb 的拉模式背压,避免预读过多数据块
      const stream = size === 0 ? createReadStream(p, { start: 0, end: -1 }) : createReadStream(p, { start, end, highWaterMark: 64 * 1024 });
      return { stream, size, start, end };
    },
    async stat(key) {
      const st = await fs.stat(resolve(key)).catch(() => null);
      return st && st.isFile() ? { size: st.size, mtimeMs: st.mtimeMs } : null;
    },
    async remove(key) {
      await fs.unlink(resolve(key)).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "ENOENT") throw e;
      });
    },
    localPath: (key) => resolve(key),
  };
}

/** local: 防止 key 穿越出 DATA_DIR */
const localDriver = fsDriver((key) => {
  const abs = path.resolve(config.dataDir, key);
  if (abs !== config.dataDir && !abs.startsWith(config.dataDir + path.sep)) throw E.badRequest("非法存储路径");
  return abs;
});

const extDriver = fsDriver((key) => {
  if (!path.isAbsolute(key)) throw E.badRequest("ext 存储要求绝对路径");
  return path.resolve(key);
});

export async function driverFor(code: string): Promise<StorageDriver> {
  if (code === "local") return localDriver;
  if (code === "ext") return extDriver;
  if (code === "webdav") return davDriver;
  throw E.badRequest(`未知存储代码: ${code}`);
}

/** 取得可供 sharp/ffmpeg 读取的本地文件路径;远程存储会下载到临时目录 */
export async function materialize(
  code: string,
  key: string,
): Promise<{ path: string; cleanup: () => Promise<void> }> {
  const d = await driverFor(code);
  const local = d.localPath(key);
  if (local) return { path: local, cleanup: async () => undefined };
  await fs.mkdir(dirs.tmp, { recursive: true });
  const tmp = path.join(dirs.tmp, `dl-${randomBytes(6).toString("hex")}${path.extname(key)}`);
  const { stream } = await d.open(key);
  await pipeline(stream, createWriteStream(tmp));
  return { path: tmp, cleanup: () => fs.unlink(tmp).catch(() => undefined) };
}
