// SPDX-License-Identifier: MIT
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureWritableFontCache as ensureFontCache, readCgroup } from "./cgroup";
import { resolveSessionSecret } from "./secret";

/** 环境变量统一解析入口。其它模块只允许从这里读取配置。 */

/** 应用版本号:以仓库根目录的 VERSION 文件为唯一来源(package.json / compose / 文档都不再写死版本号) */
function readVersion(): string {
  for (const dir of [process.cwd(), path.resolve(process.cwd(), "..")]) {
    try {
      const v = fs.readFileSync(path.join(dir, "VERSION"), "utf8").trim();
      if (/^\d+\.\d+\.\d+/.test(v)) return v;
    } catch {
      /* 试下一个位置 */
    }
  }
  return "0.0.0";
}
const appVersion = readVersion();

/** 配置解析告警:拼写错误 / 越界被钳制等「静默生效」的情况都记录在这里,启动时打印并在 /api/v1/health/ready 暴露 */
const configWarnings: string[] = [];

function clampWarn(name: string, n: number, min: number, max: number): number {
  const c = Math.min(max, Math.max(min, n));
  if (c !== n) configWarnings.push(`${name}=${n} 超出允许范围 [${min}, ${max}],已钳制为 ${c}`);
  return c;
}

function int(name: string, def: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return def;
  // 严格整数:`0abc` 不再被 parseInt 部分解析成 0(0 往往意味着「不限 / 关闭」)
  if (!/^[+-]?\d+$/.test(raw.trim())) {
    configWarnings.push(`${name}="${raw}" 不是合法整数,已使用默认值 ${def}`);
    return def;
  }
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return def;
  return clampWarn(name, n, min, max);
}

function list(name: string): string[] {
  return (process.env[name] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function num(name: string, def: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return def;
  if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(raw.trim())) {
    configWarnings.push(`${name}="${raw}" 不是合法数字,已使用默认值 ${def}`);
    return def;
  }
  const n = Number.parseFloat(raw);
  if (!Number.isFinite(n)) return def;
  return clampWarn(name, n, min, max);
}

function flag(name: string, def: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return def;
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "no", "off"].includes(raw)) return false;
  // 拼错的值(如 ture)不再静默当作 false 而关闭转码 / 压力保护等开关
  configWarnings.push(`${name}="${process.env[name]}" 不是合法布尔值(1/true/yes/on 或 0/false/no/off),已使用默认值 ${def}`);
  return def;
}

function enumOf<T extends string>(name: string, def: T, allowed: readonly T[]): T {
  const raw = process.env[name]?.trim().toLowerCase();
  return (allowed as readonly string[]).includes(raw ?? "") ? (raw as T) : def;
}

/**
 * ffmpeg / ffprobe 子进程使用的环境变量:容器为 Node/sharp 设置的 LD_PRELOAD(jemalloc)不应注入外部二进制,
 * 否则会拖慢冷启动并增加额外内存占用(1GiB cgroup 下还会挤占页缓存)。
 */
export function childEnv(): NodeJS.ProcessEnv {
  return { ...process.env, LD_PRELOAD: "" };
}

/** 项目地址:来源水印使用它(域名会变,GitHub 地址不会变) */
export const PROJECT_URL = "github.com/DMing623/PicGalleryServer";

const adminPassword = process.env.ADMIN_PASSWORD?.trim() || "admin123456";
const dataDir = path.resolve(/* turbopackIgnore: true */ process.env.DATA_DIR?.trim() || "./data");
const isProduction = process.env.NODE_ENV === "production";
const isBuild = process.env.NEXT_PHASE === "phase-production-build";

/**
 * 确保当前进程拥有可写的 Fontconfig 缓存目录(XDG_CACHE_HOME/fontconfig 与 HOME):
 * 容器以 setpriv 降权或 --user 非 root 运行、或宿主机服务无可写 $HOME 时,libfontconfig 默认探测
 * /var/cache/fontconfig、$XDG_CACHE_HOME/fontconfig、$HOME/.cache/fontconfig 会全部因无写权限失败,
 * 在 sharp(Pango/librsvg)渲染文字水印或 SVG 时反复打印 "Fontconfig error: No writable cache directories"。
 */
export function ensureWritableFontCache(targetDataDir = dataDir): string {
  return ensureFontCache({ dataDir: targetDataDir, isBuild, env: process.env });
}

ensureWritableFontCache(dataDir);

const secret = resolveSessionSecret({
  explicit: process.env.SESSION_SECRET,
  dataDir,
  adminPassword,
  isProduction,
  isBuild,
});

/** 图片/视频/HEIC 分池并发:默认按 CPU 核数收敛,避免大批量导入时 OOM */
const cpu = Math.max(1, os.availableParallelism?.() ?? os.cpus().length ?? 1);


/**
 * 数据库驱动:
 *  - 显式 DB_DRIVER=sqlite → 使用内置 SQLite(单文件,无需外部服务)
 *  - 显式 DB_DRIVER=postgres → 使用 PostgreSQL
 *  - 未设置 → 有 DATABASE_URL 就用 PostgreSQL,否则回落到 SQLite
 */
const dbDriverRaw = process.env.DB_DRIVER?.trim().toLowerCase();
const dbDriver: "postgres" | "sqlite" =
  dbDriverRaw === "sqlite" || dbDriverRaw === "postgres"
    ? dbDriverRaw
    : process.env.DATABASE_URL?.trim()
      ? "postgres"
      : "sqlite";

/**
 * 媒体内存预算(软预算):可用 = 上限 × (1 − 安全余量) − 基础 RSS;预算 = clamp(可用 × f, 256, 2048)。
 * 上限取 cgroup 内存上限,无限制时取宿主机内存。推导过程会在 /status 展示。
 * 系数(余量 0.15 / 基础 RSS 250MB / f 0.7)是起点,以 scripts/bench 的基线与 /status 观测为准。
 */
const cg = readCgroup();
const memLimitMb = Math.round((cg?.max ?? os.totalmem()) / 1048576);
const BUDGET_MARGIN = 0.15;
const BASE_RSS_MB = 250;
const BUDGET_FACTOR = 0.7;
const autoBudgetMb = Math.min(2048, Math.max(256, Math.round((memLimitMb * (1 - BUDGET_MARGIN) - BASE_RSS_MB) * BUDGET_FACTOR)));
const budgetMb = int("MEDIA_BUDGET_MB", autoBudgetMb, 0, 65_536);
/** 硬限制默认 = 预算 × 1.5,且不超过上限的 80%(预算关闭时默认不设硬限制) */
const autoHardMb = budgetMb > 0 ? Math.max(budgetMb, Math.min(Math.round(budgetMb * 1.5), Math.round(memLimitMb * 0.8))) : 0;

/** 站点默认时区(可被设置页覆盖;通知发布时间、日期分组都按它换算) */
const defaultTimezone = process.env.TZ?.trim() || process.env.PGS_TIMEZONE?.trim() || "Asia/Shanghai";

export const config = {
  appName: "PicGalleryServer",
  // 版本号以根目录 VERSION 文件为唯一来源,避免"发了新版但 health 仍报旧版本"
  version: appVersion,
  /** 环境变量解析告警(拼写错误 / 越界钳制),启动日志与 /api/v1/health/ready 可见 */
  warnings: configWarnings,
  adminUser: process.env.ADMIN_USER?.trim() || "admin",
  adminPassword,
  /** 会话/令牌签名密钥来源:env | file | generated | derived(见 secret.ts) */
  sessionSecret: secret.secret,
  sessionSecretSource: secret.source,
  sessionDays: int("SESSION_DAYS", 30, 1, 365),
  /** 日志格式(O5):text(默认)| json */
  logFormat: (process.env.LOG_FORMAT?.trim().toLowerCase() === "json" ? "json" : "text") as "text" | "json",
  /** 忽略单实例锁冲突(O3) */
  allowMultiInstance: flag("ALLOW_MULTI_INSTANCE", false),
  /** 门禁通行证绑定来源(S5):ua(默认) | ip | off */
  gateBind: (["ip", "off"].includes(process.env.GATE_BIND?.trim().toLowerCase() ?? "") ? process.env.GATE_BIND!.trim().toLowerCase() : "ua") as "ua" | "ip" | "off",
  // 未显式设置时:PUBLIC_BASE_URL 是 https 就默认给会话 Cookie 加 Secure
  cookieSecure: flag("COOKIE_SECURE", /^https:\/\//i.test(process.env.PUBLIC_BASE_URL?.trim() ?? "")),
  dataDir,
  /** 缩略图/预览图(图片)生成并发数 */
  thumbConcurrency: int("THUMB_CONCURRENCY", Math.min(4, cpu), 1, 128),
  /** 分池并发:视频(ffmpeg)与 HEIC 解码单独限流 */
  videoConcurrency: int("VIDEO_CONCURRENCY", 2, 1, 32),
  heicConcurrency: int("HEIC_CONCURRENCY", 1, 1, 16),
  /**
   * 视频兼容播放(media/compat.ts):浏览器无法直接解码的视频(MKV 容器、HEVC 10-bit、DivX、AC-3 音轨等)
   * 由服务端无损重封装(remux)或转码为 H.264+AAC 的 MP4 派生缓存。关闭后这类视频只能原样输出。
   */
  videoTranscode: flag("VIDEO_TRANSCODE", true),
  /** 同时进行的 H.264 转码任务数(CPU 密集;默认 1,小机器不要调大) */
  videoTranscodeConcurrency: int("VIDEO_TRANSCODE_CONCURRENCY", 1, 1, 4),
  /** 媒体处理(缩略图/预览图/HD/水印)的内存治理 */
  media: {
    /** libvips 每个任务内部的线程数(低内存机器设 1);总并行度由队列控制 */
    sharpConcurrency: int("SHARP_CONCURRENCY", 2, 1, 16),
    /**
     * 派生图输入像素上限(MP);超过的文件以 [LIMIT] 拒绝(不进入解码,也不会被自动清理删除原图)。
     * 默认 1000:内存安全由「估算 + 硬限制」负责——已校验逐行流式解码的大图(基线 JPEG / 非隔行 PNG / 条带或瓦片 TIFF)
     * 内存与像素数基本无关(300MP 实测峰值 ≈270MB),渐进 / 隔行 / CMYK 等不能流式的大图则会被内存硬限制拦下。
     */
    maxInputMp: int("MEDIA_MAX_INPUT_MP", 1000, 10, 5000),
    /**
     * 流式安全大图(基线 JPEG / 非隔行 PNG / 条带或瓦片 TIFF)的像素上限(MP)。这类编码内存与像素数基本无关
     * (490MP 实测峰值 RSS ≈240MB),只多花 CPU 时间,所以上限比 MEDIA_MAX_INPUT_MP 宽得多;实际取两者较大者。
     * 仍保留上限是为了挡住「几 MB 的文件声明 10 万×10 万像素」之类的解压炸弹。
     */
    maxStreamMp: int("MEDIA_MAX_STREAM_MP", 4000, 10, 20_000),
    /** 软预算(MB):并发任务估算内存之和的上限;0 = 关闭预算,只按并发数 */
    budgetMB: budgetMb,
    /** 硬限制(MB):单任务估算超过它直接拒绝(0 = 不设) */
    hardMaxMB: int("MEDIA_MAX_EST_MB", autoHardMb, 0, 131_072),
    /** 「重型任务」门槛(MB):内存压力 high 时被暂停 */
    heavyMB: Math.max(64, Math.round((budgetMb || 512) * 0.25)),
    /** 动态内存压力保护(水位 = cgroup 工作集 / 上限) */
    pressureGuard: flag("MEDIA_PRESSURE_GUARD", true),
    /** 预算推导过程(给 /status 展示) */
    derivation: { limitMb: memLimitMb, cgroup: cg ? cg.version : null, margin: BUDGET_MARGIN, baseRssMb: BASE_RSS_MB, factor: BUDGET_FACTOR, autoBudgetMb },
  },
  thumbWidth: int("THUMB_WIDTH", 720, 120, 1600),
  previewWidth: int("PREVIEW_WIDTH", 1600, 640, 4096),
  /** EXIF 只读文件头的字节数(超出后按需放大,见 metadata.ts) */
  exifReadBytes: int("EXIF_READ_BYTES", 1024 * 1024, 64 * 1024, 64 * 1024 * 1024),
  /** 单文件上传上限(MB),0 = 不限 */
  maxUploadMb: int("MAX_UPLOAD_MB", 2048, 0, 1024 * 100),
  /** 大文件分片上传的分片大小(MB):应对 Cloudflare 橙/黄云单次请求体 100MB 限制;大于该值的文件由浏览器分片上传,0 = 关闭分片 */
  uploadChunkMb: int("UPLOAD_CHUNK_MB", 50, 0, 512),
  /** 压缩包上传(网页「压缩包」模式)的体积上限(MB),0 = 不限。压缩包恒走分片上传,单个文件仍受 MAX_UPLOAD_MB 限制 */
  archiveMaxMb: int("ARCHIVE_MAX_MB", 20480, 0, 1024 * 1024),
  /** 上传前要求的最小剩余磁盘(MB),0 = 不检查 */
  minFreeDiskMb: int("MIN_FREE_DISK_MB", 1024, 0, 1024 * 1024),
  /** JSON 请求体上限(KB) */
  jsonBodyMaxKb: int("JSON_BODY_MAX_KB", 1024, 8, 64 * 1024),
  /** 允许挂载的根目录白名单,空 = 不限制(仅管理员可挂载) */
  mountRoots: list("ALLOWED_MOUNT_ROOTS").map((p) => path.resolve(/* turbopackIgnore: true */ p)),
  /** 自动重扫挂载相册的间隔(分钟),0 = 关闭 */
  scanIntervalMin: int("SCAN_INTERVAL_MIN", 0, 0, 60 * 24 * 7),
  /**
   * 递归扫描的最大目录深度(含根为 0)。超过该深度的子目录不再下探,
   * 并在扫描结果里给出 truncated 提示,避免"文件明明在却搜不到"的静默丢失。
   */
  scanMaxDepth: int("SCAN_MAX_DEPTH", 32, 1, 128),
  /** 扫描熔断:一次扫描允许清理的最大消失比例 */
  scanPruneMaxRatio: num("SCAN_PRUNE_MAX_RATIO", 0.3, 0, 1),
  /** 扫描熔断:已知记录数低于该值时不做比例熔断(小相册正常删文件) */
  scanPruneMinCount: int("SCAN_PRUNE_MIN_COUNT", 20, 1, 100_000),
  /**
   * 疑似损坏文件(处理失败)的自动清理:停止上传超过该小时数后自动删除,0 = 关闭。
   * 默认 5 小时:用户批量导入时偶尔会有损坏文件,处理完一段时间后自动清掉,免去手动删除。
   */
  corruptAutoPurgeHours: num("CORRUPT_AUTO_PURGE_HOURS", 5, 0, 24 * 30),
  ffmpeg: process.env.FFMPEG_PATH?.trim() || "ffmpeg",
  ffprobe: process.env.FFPROBE_PATH?.trim() || "ffprobe",
  /** 生成文件链接时使用的对外地址,空则使用请求来源 */
  publicBaseUrl: (process.env.PUBLIC_BASE_URL?.trim() || "").replace(/\/+$/, ""),
  /** 允许用于生成链接/水印的 Host 白名单(空 = 取 PUBLIC_BASE_URL 的 host,再空 = 不校验) */
  allowedHosts: list("ALLOWED_HOSTS").map((h) => h.toLowerCase()),
  /** 信任几层反向代理(0 = 只信 X-Real-IP,由反代覆盖) */
  trustProxy: int("TRUST_PROXY", 0, 0, 10),
  /** 游客可见的元数据级别:full | basic | none */
  guestMeta: enumOf("GUEST_META", "basic", ["full", "basic", "none"] as const),
  /** 匿名搜索限流(每 IP 每分钟) */
  searchRatePerMin: int("SEARCH_RATE_PER_MIN", 60, 1, 100_000),
  /** 无效下载密钥限流(每 IP 每分钟),挡住未认证的 key 校验放大 */
  keyRatePerMin: int("KEY_RATE_PER_MIN", 30, 1, 100_000),
  /** 数据库连接池 */
  db: {
    /** postgres | sqlite(见上方解析规则) */
    driver: dbDriver,
    /** SQLite 数据文件(DB_DRIVER=sqlite 时使用),默认 DATA_DIR/pgs.sqlite */
    sqliteFile: path.resolve(
      /* turbopackIgnore: true */ process.env.SQLITE_FILE?.trim() || path.join(dataDir, "pgs.sqlite"),
    ),
    poolMax: int("DB_POOL_MAX", 10, 1, 200),
    statementTimeoutMs: int("DB_STATEMENT_TIMEOUT_MS", 20_000, 0, 600_000),
    connectionTimeoutMs: int("DB_CONNECT_TIMEOUT_MS", 5_000, 500, 60_000),
    ssl: flag("DATABASE_SSL", false),
  },
  /** 默认时区(设置页可覆盖,默认 Asia/Shanghai;容器里可用 TZ 环境变量指定) */
  defaultTimezone,
  /**
   * 高清预览(HD):按需生成、临时磁盘缓存、短期令牌、服务端水印、独立限流。
   * 全部可由 HD_* 环境变量配置,说明见 .env.example
   */
  hd: {
    /** 高清图最大宽度 */
    width: int("HD_WIDTH", 2560, 1024, 4096),
    /** 高清图最大高度(防止超长图消耗资源) */
    maxHeight: int("HD_MAX_HEIGHT", 4096, 1024, 8192),
    quality: int("HD_QUALITY", 82, 40, 95),
    /** 单张原图允许的最大输入像素(MP),超过将拒绝转换 */
    maxInputMp: int("HD_MAX_INPUT_MP", 200, 10, 1000),
    /** 同时进行的高清转换数 */
    concurrency: int("HD_CONCURRENCY", 3, 1, 32),
    cacheDir: path.resolve(/* turbopackIgnore: true */ process.env.HD_CACHE_DIR?.trim() || path.join(dataDir, "cache", "hd")),
    cacheMaxBytes: Math.round(num("HD_CACHE_MAX_MB", 2048, 16, 1024 * 1024) * 1024 * 1024),
    cacheTtlMs: Math.round(num("HD_CACHE_TTL_DAYS", 7, 0.01, 365) * 86_400_000),
    /** 高清访问令牌有效期(秒) */
    tokenTtlSec: int("HD_TOKEN_TTL_SEC", 90, 15, 3600),
    rate: {
      ipPerMin: int("HD_RATE_IP_PER_MIN", 30, 1, 100_000),
      userPerMin: int("HD_RATE_USER_PER_MIN", 40, 1, 100_000),
      /** 同一张图片每分钟总请求数 */
      mediaPerMin: int("HD_RATE_MEDIA_PER_MIN", 120, 1, 100_000),
      /** 申请令牌(授权)每 IP 每分钟 */
      tokenIpPerMin: int("HD_RATE_TOKEN_PER_MIN", 60, 1, 100_000),
      /** 异常批量访问:窗口内访问的不同图片数上限 */
      scanDistinct: int("HD_SCAN_DISTINCT", 150, 5, 100_000),
      scanWindowSec: int("HD_SCAN_WINDOW_SEC", 300, 30, 86_400),
      /** 触发异常检测后的封禁时长(秒) */
      blockSec: int("HD_SCAN_BLOCK_SEC", 300, 10, 86_400),
    },
    wm: {
      enabled: flag("HD_WM_ENABLED", true),
      /** 水印文字模板。宏: {host} 站点域名(随请求域名/PUBLIC_BASE_URL 变化)、{project} 项目地址 */
      text: process.env.HD_WM_TEXT?.trim() || "Source: {host} · {project}",
      opacity: num("HD_WM_OPACITY", 8, 1, 100),
      fontSize: int("HD_WM_FONT_SIZE", 16, 8, 96),
      angle: num("HD_WM_ANGLE", -30, -90, 90),
      /** 重复密度 1(稀疏)~5(密集) */
      density: int("HD_WM_DENSITY", 3, 1, 5),
      /** 为登录用户叠加动态标识(不可逆短码,不含 IP/用户名) */
      userMark: flag("HD_WM_USER", true),
      /** 水印字体文件(默认使用随依赖安装的 DejaVu Sans;需要中文水印请指定 CJK 字体) */
      fontFile: process.env.HD_WM_FONT_FILE?.trim() || "",
    },
  },
} as const;

export const dirs = {
  albums: path.join(config.dataDir, "albums"),
  derived: path.join(config.dataDir, "derived"),
  tmp: path.join(config.dataDir, "tmp"),
  branding: path.join(config.dataDir, "branding"),
  /** Prompt 记录(每个账户一个子目录,每条提示词一个 .md;是用户数据,不可清理) */
  prompts: path.join(config.dataDir, "prompts"),
  /** 高清预览临时缓存(独立于永久派生图,不通过任何静态 URL 暴露) */
  hdCache: config.hd.cacheDir,
  /** 原图原画切片金字塔缓存(仅 admin 的原图预览使用;独立于 hdCache,LRU + TTL,常量见 hd/origcache.ts) */
  origCache: path.join(config.dataDir, "cache", "orig"),
  /** 视频 Fast Start 派生缓存(独立于原文件与永久派生图,LRU+TTL 管理) */
  videoCache: path.join(config.dataDir, "cache", "video"),
  /** Fontconfig 字体索引缓存(供 Pango/librsvg 水印与图标渲染使用,避免非 root 容器无缓存目录写权限) */
  fontCache: path.join(config.dataDir, "cache", "fontconfig"),
  logs: path.join(config.dataDir, "logs"),
  /** 压缩包上传会话(分片 + 压缩包本体,断点续传保留 24 小时;启动时不清理,与 tmp/ 区分) */
  jobs: path.join(config.dataDir, "jobs"),
  /** 打包分享产物(.zip),按过期时间自动清除 */
  shares: path.join(config.dataDir, "shares"),
  /** 相似度对比的大结果文件(JSON,24 小时后清理) */
  reports: path.join(config.dataDir, "reports"),
};
