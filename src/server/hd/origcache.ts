// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import fs from "node:fs/promises";
import path from "node:path";
import { dirs } from "../config";

/**
 * 原图原画「切片金字塔」磁盘缓存(仅 admin 的原图预览使用,见 original.ts)。
 *  - 目录:`DATA_DIR/cache/orig/<id前2位>/<id>.<ver12>/`,里面是 `info.json` 与 `p_files/<层级>/<列>_<行>.<jpeg|png>`(DeepZoom 布局);
 *  - 生成在 `<id>.<ver>.tmp-<随机>` 临时目录里完成后一次 rename,读者永远看不到半成品;
 *  - 与 `cache/hd/`(HD_CACHE_*)完全分离,容量/过期用本文件的硬编码常量(项目 §10.2);
 *  - 本文件只依赖 config,供 hd/cache.ts#invalidateHd 在不产生循环依赖的前提下清理。
 */

export const ORIG_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** 缓存总量上限与最长保留时间(最久未访问的先删) */
export const ORIG_CACHE_MAX_BYTES = 8 * 1024 * 1024 * 1024;
export const ORIG_CACHE_TTL_MS = 3 * 24 * 3600 * 1000;
/** 遗留的临时目录(进程崩溃时产生)超过此时长即清除 */
const STALE_TMP_MS = 30 * 60 * 1000;

export interface OrigInfo {
  width: number;
  height: number;
  tileSize: number;
  /** 最高层级序号(= 原图分辨率层);层级 l 的尺寸为 ceil(size / 2^(maxLevel-l)) */
  maxLevel: number;
  /** 瓦片扩展名(libvips dzsave 的实际后缀) */
  ext: "jpeg" | "png";
  bytes: number;
  createdAt: number;
}

export const origShard = (id: string) => path.join(dirs.origCache, id.slice(0, 2));
export const origDirOf = (id: string, ver: string) => path.join(origShard(id), `${id}.${ver}`);

type G = typeof globalThis & {
  __pgsOrigBusy?: Set<string>;
  __pgsOrigTouch?: Map<string, number>;
  __pgsOrigInfo?: Map<string, OrigInfo>;
};
const g = globalThis as G;
/** 正在生成的目录集合(由 original.ts 登记,清理时跳过) */
export const busyDirs = (g.__pgsOrigBusy ??= new Set<string>());
const touched = (g.__pgsOrigTouch ??= new Map<string, number>());
/** info.json 的内存副本(瓦片请求量大,避免每块都读盘);删除目录时同步清除 */
const infoMem = (g.__pgsOrigInfo ??= new Map<string, OrigInfo>());

export async function readOrigInfo(dir: string): Promise<OrigInfo | null> {
  const hit = infoMem.get(dir);
  if (hit) return hit;
  try {
    const j = JSON.parse(await fs.readFile(path.join(dir, "info.json"), "utf8")) as OrigInfo;
    if (!(j.width > 0 && j.height > 0 && j.tileSize > 0 && j.maxLevel >= 0) || (j.ext !== "jpeg" && j.ext !== "png")) return null;
    if (infoMem.size > 200) infoMem.clear();
    infoMem.set(dir, j);
    return j;
  } catch {
    return null;
  }
}

/** 记录一次访问(更新 info.json 的 mtime 作为 LRU 依据;每目录 60 秒最多一次) */
export function touchOrig(dir: string): void {
  const now = Date.now();
  if ((touched.get(dir) ?? 0) > now - 60_000) return;
  touched.set(dir, now);
  if (touched.size > 500) touched.clear();
  const f = path.join(dir, "info.json");
  void fs.utimes(f, new Date(), new Date()).catch(() => undefined);
}

async function rmDir(dir: string) {
  infoMem.delete(dir);
  touched.delete(dir);
  await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

/** 原文件变化 / 删除 / 重处理时:清除该图片全部切片缓存 */
export async function removeOrigFor(id: string): Promise<void> {
  if (!ORIG_ID_RE.test(id)) return;
  const shard = origShard(id);
  for (const name of await fs.readdir(shard).catch(() => [] as string[])) {
    if (name.startsWith(`${id}.`) && !busyDirs.has(path.join(shard, name))) await rmDir(path.join(shard, name));
  }
}

/** 过期 / 超量(LRU)/ 遗留临时目录清理;`keep` = 刚生成、不能删的目录 */
export async function pruneOrigCache(keep?: string): Promise<void> {
  const now = Date.now();
  const live: Array<{ dir: string; bytes: number; at: number }> = [];
  for (const shard of await fs.readdir(dirs.origCache).catch(() => [] as string[])) {
    const sp = path.join(dirs.origCache, shard);
    for (const name of await fs.readdir(sp).catch(() => [] as string[])) {
      const dir = path.join(sp, name);
      if (busyDirs.has(dir) || dir === keep) continue;
      const st = await fs.stat(dir).catch(() => null);
      if (!st) continue;
      if (name.includes(".tmp-")) {
        if (now - st.mtimeMs > STALE_TMP_MS) await rmDir(dir);
        continue;
      }
      const info = await readOrigInfo(dir);
      if (!info) {
        await rmDir(dir); // 没有有效 info.json 的残骸
        continue;
      }
      const at = (await fs.stat(path.join(dir, "info.json")).catch(() => null))?.mtimeMs ?? st.mtimeMs;
      if (now - at > ORIG_CACHE_TTL_MS) {
        await rmDir(dir);
        continue;
      }
      live.push({ dir, bytes: info.bytes, at });
    }
  }
  let total = live.reduce((s, e) => s + e.bytes, 0);
  live.sort((a, b) => a.at - b.at);
  for (const e of live) {
    if (total <= ORIG_CACHE_MAX_BYTES) break;
    await rmDir(e.dir);
    total -= e.bytes;
  }
}

export async function origCacheInfo(): Promise<{ dirs: number; bytes: number }> {
  let n = 0;
  let bytes = 0;
  for (const shard of await fs.readdir(dirs.origCache).catch(() => [] as string[])) {
    const sp = path.join(dirs.origCache, shard);
    for (const name of await fs.readdir(sp).catch(() => [] as string[])) {
      if (name.includes(".tmp-")) continue;
      const info = await readOrigInfo(path.join(sp, name));
      if (info) {
        n++;
        bytes += info.bytes;
      }
    }
  }
  return { dirs: n, bytes };
}
