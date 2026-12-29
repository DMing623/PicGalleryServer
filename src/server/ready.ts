// SPDX-License-Identifier: MIT
import fs from "node:fs/promises";
import path from "node:path";
import { eq, desc } from "drizzle-orm";
import { db } from "@/db";
import { runBootstrap } from "@/db/bootstrap";
import { media } from "@/db/schema";
import { scanAllMounted } from "./albums";
import { syncEnvAdmin } from "./auth";
import { loadPermissions } from "./permissions";
import { config, dirs } from "./config";
import { isWeakAdminPassword } from "./secret";
import { BLOCKLIST_PRUNE_INTERVAL_MS, pruneMissingBlocked } from "./blocklist";
import { purgeExpiredKeys } from "./keys";
import { sweepHdCache } from "./hd/cache";
import { sweepCompatCache } from "./media/compat";
import { sweepVideoCache } from "./media/faststart";
import { probeTools } from "./media/metadata";
import { processMedia, rejectMedia } from "./media/derive";
import { probeMedia } from "./media/probe";
import { startCorruptSweeper } from "./media/corrupt";
import { startJobMaintenance } from "./archive/maintenance";
import { startMetrics } from "./metrics";
import { startSimilarIndexer } from "./similar";
import { acquireInstanceLock } from "./instance-lock";
import { setupLogging } from "./log";
import { enqueue, setProber, setRunner } from "./queue";

/**
 * 进程启动初始化(幂等,只执行一次): 建表 → 目录 → 同步 env 管理员 → 恢复未完成任务 → 定时器。
 * 由 instrumentation.ts 与每个 API 请求(await ensureReady())触发。
 */

const g = globalThis as typeof globalThis & { __pgsReady?: Promise<void>; __pgsFatal?: string };

/** 配置不安全等「不应继续对外服务」的致命错误:/api/health 与 /health/ready 会据此返回 503,让编排层看得见 */
export class ConfigFatalError extends Error {}

/** 启动期致命配置错误信息(无 = 正常) */
export function fatalConfigError(): string | null {
  return g.__pgsFatal ?? null;
}

/**
 * 启动安全校验(issue §1.3):生产环境不允许用仓库里公开的占位密码上线。
 * SESSION_SECRET 缺失/占位时会自动生成并持久化(见 secret.ts),这里只拦管理员密码。
 */
function assertSecureConfig() {
  if (process.env.NODE_ENV !== "production") return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  const pw = config.adminPassword;
  if (isWeakAdminPassword(pw)) {
    throw new ConfigFatalError("ADMIN_PASSWORD 仍是默认/占位/弱口令值,拒绝在生产环境启动。请在 .env 中设置一个足够强的管理员密码(至少 8 位,不要以 admin/password/changeme 等开头加数字)后重启。");
  }
  if (config.sessionSecretSource === "derived") {
    console.warn("[ready] 未能持久化 SESSION_SECRET,当前使用由管理员密码派生的密钥(修改密码会使所有会话失效)");
  }
}

async function init() {
  setupLogging(config.logFormat);
  assertSecureConfig();
  for (const w of config.warnings) console.warn(`[config] ${w}`);
  startMetrics();
  await runBootstrap();
  await loadPermissions();
  await Promise.all(Object.values(dirs).map((d) => fs.mkdir(d, { recursive: true })));
  await syncEnvAdmin();
  await acquireInstanceLock(config.dataDir);
  // 先清理上次进程遗留的临时文件,再启动队列:启动即恢复的任务会立刻在 tmp/ 里创建私有副本,
  // 若清理(异步)晚于入队,可能把刚创建的临时文件删掉。进程刚启动时不可能有正在进行的上传,
  // tmp/ 里的文件必然是异常中断(崩溃、kill -9)留下的残骸。
  await cleanTmp(0).catch(() => undefined);
  // 预热 ffmpeg/ffprobe 可用性缓存(首次探测在冷页缓存下可能较慢),避免 /status 偶发显示不可用
  void probeTools().catch(() => undefined);
  setProber(probeMedia, rejectMedia);
  setRunner(processMedia);

  // 恢复上次未处理完的任务:分批入队,避免一次性把几十万 id 塞进内存(issue §2.9)
  const pending = await db
    .select({ id: media.id, attempts: media.attempts, startedMs: media.processingStartedMs })
    .from(media)
    .where(eq(media.status, "pending"))
    .orderBy(desc(media.createdAt))
    .limit(20_000);
  // 崩溃回路保护:processing_started_ms 非空 = 上次进程在处理它的途中消失(OOM / SIGBUS / kill -9)。
  // 累计中断 MAX_INTERRUPTS 次仍未完成的文件不再自动重试,标记 [INTERRUPTED](不会被疑似损坏清理删除原图)。
  const MAX_INTERRUPTS = 3;
  let stopped = 0;
  for (const r of pending) {
    if (r.startedMs == null) {
      enqueue(r.id);
      continue;
    }
    const n = (r.attempts ?? 0) + 1;
    if (n >= MAX_INTERRUPTS) {
      await db
        .update(media)
        .set({ status: "failed", attempts: n, processingStartedMs: null, error: "[INTERRUPTED] 处理多次中断(疑似导致进程崩溃),已停止自动重试;确认原文件无误后可点击「重新处理」" })
        .where(eq(media.id, r.id));
      stopped++;
    } else {
      await db.update(media).set({ attempts: n, processingStartedMs: null }).where(eq(media.id, r.id));
      enqueue(r.id);
    }
  }
  if (stopped) console.warn(`[ready] ${stopped} 个文件因多次处理中断(疑似导致崩溃)已停止自动重试`);
  if (pending.length >= 20_000) {
    console.warn("[ready] pending 任务超过 20000 条,已优先恢复最近的 20000 条;其余请用「重新处理」触发");
  }

  const hourly = setInterval(() => {
    void purgeExpiredKeys().catch(() => undefined);
    void cleanTmp().catch(() => undefined);
    void sweepHdCache().catch(() => undefined);
    void sweepVideoCache().catch(() => undefined);
    void sweepCompatCache().catch(() => undefined);
  }, 3600_000);
  void sweepHdCache().catch(() => undefined);
  void sweepVideoCache().catch(() => undefined);
  void sweepCompatCache().catch(() => undefined);
  hourly.unref();
  // 删除黑名单:源文件已不存在的记录自动清除(连续两次确认缺失才删,见 blocklist.ts#pruneMissingBlocked)
  const blockPrune = setInterval(() => void pruneMissingBlocked().catch(() => undefined), BLOCKLIST_PRUNE_INTERVAL_MS);
  blockPrune.unref();
  setTimeout(() => void pruneMissingBlocked().catch(() => undefined), 60_000).unref();
  void purgeExpiredKeys().catch(() => undefined);
  // 疑似损坏文件的自动清理(停止上传满 CORRUPT_AUTO_PURGE_HOURS 小时后)
  startCorruptSweeper();
  // 相似图指纹索引器(自适应批量 + 压力退避,启动 30 秒后才开始工作)
  startSimilarIndexer();
  // 后台任务:恢复未完成的解压/打包,定时清扫过期分享与 24 小时未续传的压缩包残留
  await startJobMaintenance();

  if (config.scanIntervalMin > 0) {
    const t = setInterval(() => void scanAllMounted().catch(() => undefined), config.scanIntervalMin * 60_000);
    t.unref();
  }
}

/**
 * 清理遗留的临时文件(异常中断的上传等)。
 * @param olderThanMs 只清理修改时间早于该阈值的文件;0 = 全部清理(启动时用)
 */
async function cleanTmp(olderThanMs = 6 * 3600_000) {
  const now = Date.now();
  let removed = 0;
  for (const f of await fs.readdir(dirs.tmp).catch(() => [] as string[])) {
    const p = path.join(dirs.tmp, f);
    const st = await fs.stat(p).catch(() => null);
    if (st?.isFile() && now - st.mtimeMs > olderThanMs) {
      await fs.unlink(p).catch(() => undefined);
      removed++;
    } else if (st?.isDirectory() && f.startsWith("chunks-")) {
      // 分片上传会话目录(media/chunks.ts):目录 mtime 随分片写入刷新,6h 无活动即视为废弃;
      // 另有创建后 24h 的硬上限,避免「每 6h 补传一片」把会话永久保活
      let expired = now - st.mtimeMs > olderThanMs;
      if (!expired) {
        const created = await fs.readFile(path.join(p, "meta.json"), "utf8").then((t) => Number((JSON.parse(t) as { createdAt?: number }).createdAt), () => NaN);
        expired = Number.isFinite(created) && now - created > 24 * 3600_000;
      }
      if (expired) {
        await fs.rm(p, { recursive: true, force: true }).catch(() => undefined);
        removed++;
      }
    }
  }
  if (removed) console.log(`[ready] 已清理 ${removed} 个遗留临时文件`);
}

export function ensureReady(): Promise<void> {
  if (!g.__pgsReady) {
    g.__pgsReady = init().catch((e) => {
      g.__pgsReady = undefined;
      if (e instanceof ConfigFatalError) g.__pgsFatal = e.message;
      console.error("[ready] init failed", e);
      throw e;
    });
  }
  return g.__pgsReady;
}
