// SPDX-License-Identifier: MIT
import fs from "node:fs/promises";
import { and, eq, like } from "drizzle-orm";
import { db } from "@/db";
import { media } from "@/db/schema";
import { davDriver, getMount, getMountOpts, splitKey } from "./webdav";

/**
 * WebDAV 媒体的派生文件(缩略图 / 预览图)可选存放在同一 WebDAV 服务器的某个文件夹里(挂载时选择),
 * 避免本机磁盘被派生图占满。路径:`<派生目录>/<id前2位>/<id>.<thumb|preview>.webp`。
 * 生成完成后上传并删除本地副本;读取时本地没有就从云端取(带小型内存 LRU)。
 * 视频转码 / Fast Start / 高清预览缓存是带容量上限的 LRU 缓存,固定在本机 cache/ 下,不受此选项影响。
 */

export type DerivedVariant = "thumb" | "preview";
const VARIANTS: DerivedVariant[] = ["thumb", "preview"];

const relOf = (dir: string, id: string, v: DerivedVariant) => `${dir}/${id.slice(0, 2)}/${id}.${v}.webp`;

async function target(storage: string, key: string, anyMode: boolean): Promise<{ mountId: string; dir: string } | null> {
  if (storage !== "webdav") return null;
  const { mountId } = splitKey(key);
  const o = await getMountOpts(mountId);
  if (!anyMode && o.derived !== "webdav") return null;
  if (!(await getMount(mountId))) return null;
  return { mountId, dir: o.derivedDir };
}

/** 派生图生成后调用:该连接配置为「放在 WebDAV」时上传并删除本地副本(失败则保留本地,不影响显示) */
export async function offloadDerived(id: string, storage: string, key: string, localOf: (v: DerivedVariant) => string): Promise<boolean> {
  const t = await target(storage, key, false).catch(() => null);
  if (!t) return false;
  try {
    for (const v of VARIANTS) {
      const local = localOf(v);
      if (!(await fs.stat(local).catch(() => null))) continue;
      await davDriver.put(`${t.mountId}/${relOf(t.dir, id, v)}`, local, "image/webp");
    }
    for (const v of VARIANTS) await fs.unlink(localOf(v)).catch(() => undefined);
    return true;
  } catch (e) {
    console.warn("[derived] 上传到 WebDAV 失败,保留本地副本:", (e as Error)?.message ?? e);
    return false;
  }
}

const lru = new Map<string, { buf: Buffer; mtimeMs: number }>();
let lruBytes = 0;
const LRU_MAX_BYTES = 24 * 1024 * 1024;

/** 本地没有派生图时,尝试从媒体所在 WebDAV 连接的派生目录读取 */
export async function fetchRemoteDerived(id: string, variant: DerivedVariant): Promise<{ buf: Buffer; mtimeMs: number } | null> {
  const [row] = await db.select({ storage: media.storage, key: media.storageKey }).from(media).where(eq(media.id, id)).limit(1);
  if (!row) return null;
  const t = await target(row.storage, row.key, true).catch(() => null);
  if (!t) return null;
  const key = `${t.mountId}/${relOf(t.dir, id, variant)}`;
  try {
    const st = await davDriver.stat(key);
    if (!st) return null;
    const ck = `${id}.${variant}`;
    const hit = lru.get(ck);
    if (hit && hit.mtimeMs === st.mtimeMs) {
      lru.delete(ck);
      lru.set(ck, hit);
      return hit;
    }
    const out = await davDriver.open(key, undefined, st.size);
    const chunks: Buffer[] = [];
    for await (const c of out.stream) chunks.push(c as Buffer);
    const entry = { buf: Buffer.concat(chunks), mtimeMs: st.mtimeMs };
    if (entry.buf.length < LRU_MAX_BYTES / 8) {
      const old = lru.get(ck);
      if (old) lruBytes -= old.buf.length;
      lru.set(ck, entry);
      lruBytes += entry.buf.length;
      while (lruBytes > LRU_MAX_BYTES) {
        const first = lru.keys().next().value as string | undefined;
        if (!first) break;
        lruBytes -= lru.get(first)!.buf.length;
        lru.delete(first);
      }
    }
    return entry;
  } catch {
    return null;
  }
}

/** 删除媒体时顺带清理云端派生图(尽力而为) */
export async function removeRemoteDerived(id: string, storage: string, key: string): Promise<void> {
  const t = await target(storage, key, true).catch(() => null);
  if (!t) return;
  for (const v of VARIANTS) {
    lru.delete(`${id}.${v}`);
    await davDriver.remove(`${t.mountId}/${relOf(t.dir, id, v)}`).catch(() => undefined);
  }
}

/** 把某连接下已存在的本地派生图批量迁到 WebDAV(后台串行执行,返回待处理数量) */
const migrating = new Set<string>();
export async function migrateDerivedToRemote(mountId: string, localOf: (id: string, v: DerivedVariant) => string): Promise<{ queued: number; running: boolean }> {
  if (migrating.has(mountId)) return { queued: 0, running: true };
  const rows = await db
    .select({ id: media.id, key: media.storageKey })
    .from(media)
    .where(and(eq(media.storage, "webdav"), like(media.storageKey, `${mountId}/%`), eq(media.status, "ready")));
  migrating.add(mountId);
  void (async () => {
    try {
      for (const r of rows) await offloadDerived(r.id, "webdav", r.key, (v) => localOf(r.id, v));
    } finally {
      migrating.delete(mountId);
    }
  })();
  return { queued: rows.length, running: false };
}
