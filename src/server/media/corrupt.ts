// SPDX-License-Identifier: MIT
import { and, desc, inArray, sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { media } from "@/db/schema";
import { deleteMediaByIds } from "../albums";
import { config } from "../config";
import { NON_CORRUPT_ERROR_PREFIXES } from "./estimate";

/**
 * 疑似损坏文件(处理失败)的集中管理。
 *
 * 背景:上传损坏/伪造文件(如 4KB 随机字节改名 .mp4)时,派生图与元数据无法生成,
 * 记录会被置为 `status='failed'`。这类记录既没有缩略图也没有可看的内容,
 * 留在图库里只会干扰浏览,逐个手动删除又很麻烦。
 *
 * 因此:
 *  - 图库列表默认**不展示** failed 记录(见 media/service.ts 的 listMedia);
 *  - 系统状态页集中显示数量与前 20 个文件名,可一键清理;
 *  - 若用户一直不处理,在「停止上传满 CORRUPT_AUTO_PURGE_HOURS 小时」后自动清理。
 */

/**
 * 「疑似损坏」的判定:status='failed' 且 error 不是非损坏类前缀。
 * 因超出内存/像素上限([LIMIT])或多次处理中断([INTERRUPTED])而失败的文件是正常文件,
 * 绝不能进入清理列表,更不能被自动清理物理删除原文件(用户调大配置后点「重新处理」即可恢复)。
 */
function corruptWhere(): SQL {
  const notPrefix = NON_CORRUPT_ERROR_PREFIXES.map((p) => sql`${media.error} NOT LIKE ${p + "%"}`);
  return sql`${media.status} = 'failed' AND (${media.error} IS NULL OR (${sql.join(notPrefix, sql` AND `)}))`;
}

/** 因超限/中断而失败、但不属于「损坏」的文件数(系统页单独提示) */
async function limitedCount(): Promise<number> {
  const [r] = await db
    .select({ n: sql<number>`CAST(count(*) AS INTEGER)` })
    .from(media)
    .where(sql`${media.status} = 'failed' AND NOT (${corruptWhere()})`);
  return Number(r?.n ?? 0);
}

/** 最近一次上传活动时间:自动清理的计时基准 */
let lastUploadAt = Date.now();

/** 每次入库(含失败)都调用,重置自动清理倒计时 */
export function noteUploadActivity() {
  lastUploadAt = Date.now();
}

export interface CorruptItem {
  id: string;
  filename: string;
  kind: string;
  size: number;
  error: string | null;
  createdAt: string;
}

export interface CorruptSummary {
  count: number;
  /** 仅返回最近的若干条,前端只展示前 20 个名字 */
  items: CorruptItem[];
  /** 因超出内存/像素上限等原因被拒绝(未损坏、不会被自动清理)的文件数 */
  limited: number;
  /** 自动清理的小时数,0 = 已关闭 */
  autoPurgeHours: number;
  /** 距自动清理还剩多少秒(未开启时为 null) */
  purgeInSec: number | null;
}

export async function corruptSummary(limit = 20): Promise<CorruptSummary> {
  const [total] = await db
    .select({ n: sql<number>`CAST(count(*) AS INTEGER)` })
    .from(media)
    .where(corruptWhere());
  const rows = await db
    .select({ id: media.id, filename: media.filename, kind: media.kind, size: media.size, error: media.error, createdAt: media.createdAt })
    .from(media)
    .where(corruptWhere())
    .orderBy(desc(media.createdAt))
    .limit(Math.max(1, Math.min(200, limit)));
  const hours = config.corruptAutoPurgeHours;
  const idleMs = Date.now() - lastUploadAt;
  return {
    count: Number(total?.n ?? 0),
    items: rows.map((r) => ({
      id: r.id,
      filename: r.filename,
      kind: r.kind,
      size: r.size,
      error: r.error ?? null,
      createdAt: r.createdAt.toISOString(),
    })),
    limited: await limitedCount(),
    autoPurgeHours: hours,
    purgeInSec: hours > 0 ? Math.max(0, Math.round((hours * 3600_000 - idleMs) / 1000)) : null,
  };
}

/**
 * 删除疑似损坏文件。ids 为空 = 删除全部 failed 记录。
 * 只有 local(受管本地存储)且调用方具备物理删除资格(physical=true,即 media.purge / 自动清理)时才连源文件一并删除;
 * ext(挂载目录)与 webdav(用户云盘)一律只删登记并加入删除黑名单(扫描不再入库),**绝不**物理删除用户自己的文件。
 */
export async function purgeCorrupt(ids?: string[], opts: { physical?: boolean; actor?: string } = {}): Promise<{ removed: number; failed: number }> {
  const physical = opts.physical !== false;
  const where = ids?.length ? and(corruptWhere(), inArray(media.id, ids)) : corruptWhere();
  const rows = await db.select({ id: media.id, storage: media.storage, filename: media.filename }).from(media).where(where);
  if (!rows.length) return { removed: 0, failed: 0 };

  const owned = physical ? rows.filter((r) => r.storage === "local").map((r) => r.id) : [];
  const ownedSet = new Set(owned);
  const others = rows.filter((r) => !ownedSet.has(r.id)).map((r) => r.id);

  let removed = 0;
  let failed = 0;
  // 受管本地存储:记录与源文件一起删(文件已随记录消失,不存在重复入库问题,所以 block: false)
  if (owned.length) {
    const r = await deleteMediaByIds(owned, true, { user: null, block: false });
    removed += r.removed;
    failed += r.failed.length;
  }
  // 其余(挂载目录 / WebDAV / 无物理删除权限):只删登记。
  // 必须写入删除黑名单(block: true):源文件仍留在原处,否则下一次扫描会把它当新文件重新入库 →
  // 再次解码失败 → 再次进入「疑似损坏」→ 再次清理,形成无限循环。
  if (others.length) {
    const r = await deleteMediaByIds(others, false, { user: null, block: true });
    removed += r.removed;
    failed += r.failed.length;
  }
  // 审计日志:谁在什么时候物理删除/移除了什么(进程日志;actor 为空 = 自动清理)
  console.log(
    "[audit] corrupt.purge",
    JSON.stringify({
      at: new Date().toISOString(),
      by: opts.actor ?? "system:auto-purge",
      physicalDeleted: owned.length,
      recordOnly: others.length,
      removed,
      failed,
      sample: rows.slice(0, 10).map((r) => `${r.storage}:${r.filename}`),
    }),
  );
  return { removed, failed };
}

/**
 * 自动清理:停止上传满 N 小时后清空疑似损坏文件。
 * 每 10 分钟检查一次;进程启动时 lastUploadAt = 当前时间,因此不会一上线就清。
 */
export function startCorruptSweeper() {
  if (config.corruptAutoPurgeHours <= 0) return;
  const tick = () => {
    void sweep().catch((e) => console.error("[corrupt] 自动清理失败", e));
  };
  const t = setInterval(tick, 10 * 60_000);
  t.unref?.();
}

async function sweep() {
  const hours = config.corruptAutoPurgeHours;
  if (hours <= 0) return;
  if (Date.now() - lastUploadAt < hours * 3600_000) return;
  const rows = await db.select({ id: media.id }).from(media).where(corruptWhere());
  if (!rows.length) return;
  const r = await purgeCorrupt(rows.map((x) => x.id));
  if (r.removed) {
    console.log(`[corrupt] 停止上传已超过 ${hours} 小时,自动清理 ${r.removed} 个疑似损坏文件`);
  }
}
