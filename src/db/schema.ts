// SPDX-License-Identifier: MIT
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

/** 账户。role: admin | manager | curator | editor | uploader | viewer(权限矩阵见 lib/perms.ts) */
export const users = pgTable("pgs_users", {
  id: text("id").primaryKey(),
  username: text("username").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  role: text("role").notNull().default("viewer"),
  disabled: boolean("disabled").notNull().default(false),
  /** env = 由环境变量同步的超级管理员, api = 经接口创建 */
  source: text("source").notNull().default("api"),
  /** 令牌版本:改密码/重置/强制下线时自增,旧令牌立即失效 */
  tokenVersion: integer("token_version").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
});

/** 相册分类。kind: managed(data 目录内) | mounted(挂载的绝对路径) */
export const albums = pgTable(
  "pgs_albums",
  {
    id: text("id").primaryKey(),
    /** 对外使用的相册代码: alb_xxxxxx(受管) / dir_xxxxxx(挂载) */
    code: text("code").notNull().unique(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    parentId: text("parent_id"),
    kind: text("kind").notNull().default("managed"),
    /** 存储代码: local | webdav | ext */
    storage: text("storage").notNull().default("local"),
    rootPath: text("root_path"),
    /** public | private */
    visibility: text("visibility").notNull().default("private"),
    /** 挂载相册是否只读:只读时拒绝上传/移动/物理删除 */
    readonly: boolean("readonly").notNull().default(false),
    coverMediaId: text("cover_media_id"),
    /** 同级文件夹序号(从 1 起;0 = 尚未分配,由 albums.ts#assignInitialOrder 自动补号) */
    sortOrder: integer("sort_order").notNull().default(0),
    /** 置顶:置顶文件夹排在同级最前,置顶组内部仍按序号 */
    pinned: boolean("pinned").notNull().default(false),
    lastScanAt: timestamp("last_scan_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("pgs_albums_parent_idx").on(t.parentId), uniqueIndex("pgs_albums_root_uq").on(t.rootPath)],
);

/** 媒体文件(图片/视频) */
export const media = pgTable(
  "pgs_media",
  {
    id: text("id").primaryKey(),
    albumId: text("album_id"),
    /** image | video */
    kind: text("kind").notNull(),
    filename: text("filename").notNull(),
    mime: text("mime").notNull(),
    size: bigint("size", { mode: "number" }).notNull().default(0),
    /** 源文件修改时间(毫秒):与 size 一起做变更检测,并用于重命名配对 */
    mtimeMs: bigint("mtime_ms", { mode: "number" }),
    /** 处理中断计数:启动恢复时发现「上次处理到一半进程就没了」则 +1,达到 3 次不再自动重试(崩溃回路保护) */
    attempts: integer("attempts").notNull().default(0),
    /** 开始处理的时间(毫秒);完成/失败时清空。启动时若 pending 记录仍有值 = 上次进程在处理它时崩溃/被杀 */
    processingStartedMs: bigint("processing_started_ms", { mode: "number" }),
    width: integer("width"),
    height: integer("height"),
    duration: real("duration"),
    takenAt: timestamp("taken_at", { withTimezone: true }),
    /** 排序时间 = takenAt ?? 文件修改时间 */
    sortAt: timestamp("sort_at", { withTimezone: true }).notNull().defaultNow(),
    storage: text("storage").notNull(),
    storageKey: text("storage_key").notNull(),
    hash: text("hash"),
    color: text("color"),
    /** pending | ready | failed */
    status: text("status").notNull().default("pending"),
    error: text("error"),
    note: text("note").notNull().default(""),
    meta: jsonb("meta"),
    searchText: text("search_text").notNull().default(""),
    /** 软删除标记:扫描发现文件暂时消失时只打标记,连续缺失超过阈值才真正清理 */
    missingAt: timestamp("missing_at", { withTimezone: true }),
    /** 视频兼容播放派生缓存(转码 MP4)的留存天数:null = 跟随 HD_CACHE_TTL_DAYS 默认值;0 = 永久保留;N = 最近一次访问后保留 N 天 */
    compatRetentionDays: integer("compat_retention_days"),
    uploadedBy: text("uploaded_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("pgs_media_sort_idx").on(t.sortAt, t.id),
    index("pgs_media_album_sort_idx").on(t.albumId, t.sortAt, t.id),
    uniqueIndex("pgs_media_storage_uq").on(t.storage, t.storageKey),
    index("pgs_media_hash_idx").on(t.hash),
    index("pgs_media_status_idx").on(t.status),
    index("pgs_media_missing_idx").on(t.missingAt),
  ],
);

/**
 * 删除黑名单:从相册中删除但保留源文件的记录。
 *  - 扫描挂载目录时按 (storage, storage_key) 跳过这些文件,不再重新入库
 *  - 可在设置页「删除黑名单」中解除,解除后重新生成缩略图并回到原相册
 */
export const blocklist = pgTable(
  "pgs_blocklist",
  {
    id: text("id").primaryKey(),
    /** 原媒体 id(仅用于追溯;解除黑名单时优先复用它,保证 /f/<id> 外链不失效) */
    mediaId: text("media_id"),
    albumId: text("album_id"),
    /** 删除时所属相册代码(相册被删后仍可读) */
    albumCode: text("album_code"),
    kind: text("kind").notNull(),
    filename: text("filename").notNull(),
    mime: text("mime").notNull(),
    size: bigint("size", { mode: "number" }).notNull().default(0),
    storage: text("storage").notNull(),
    storageKey: text("storage_key").notNull(),
    hash: text("hash"),
    takenAt: timestamp("taken_at", { withTimezone: true }),
    sortAt: timestamp("sort_at", { withTimezone: true }),
    meta: jsonb("meta"),
    note: text("note").notNull().default(""),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("pgs_blocklist_key_uq").on(t.storage, t.storageKey), index("pgs_blocklist_album_idx").on(t.albumId)],
);

/** 原文件下载密钥(仅存哈希) */
export const downloadKeys = pgTable("pgs_download_keys", {
  id: text("id").primaryKey(),
  keyHash: text("key_hash").notNull().unique(),
  hint: text("hint").notNull(),
  label: text("label").notNull().default(""),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  createdBy: text("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  useCount: integer("use_count").notNull().default(0),
  /** 非空 = 单文件临时密钥,只对该媒体 id 有效;空 = 管理员全局密钥 */
  mediaId: text("media_id"),
  /** 单文件密钥的明文(管理员可在详情页随时查看链接);全局密钥永远为空,只存哈希 */
  plainKey: text("plain_key"),
  /** 非空 = 已被轮换的旧全局密钥,窗口期(expiresAt)内仍有效(S4) */
  rotatedAt: timestamp("rotated_at", { withTimezone: true }),
});

/** 键值设置 */
export const settings = pgTable("pgs_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * 站点通知(管理者及以上可发布)。
 * body 为 Markdown 原文;发布时间按「设置 → 系统状态 → 时区」换算展示。
 */
export const notices = pgTable(
  "pgs_notices",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    body: text("body").notNull().default(""),
    /** 置顶(在通知面板里优先展示) */
    pinned: boolean("pinned").notNull().default(false),
    createdBy: text("created_by"),
    /** 发布者用户名快照(用户被删后仍可显示) */
    createdByName: text("created_by_name").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("pgs_notices_created_idx").on(t.createdAt)],
);

/** 已读记录:按用户 × 通知,存在即已读 */
export const noticeReads = pgTable(
  "pgs_notice_reads",
  {
    userId: text("user_id").notNull(),
    noticeId: text("notice_id").notNull(),
    readAt: timestamp("read_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.noticeId] }), index("pgs_notice_reads_user_idx").on(t.userId)],
);


/**
 * 后台任务(压缩包上传/解压 kind=extract、相册/文件打包分享 kind=pack),见 server/archive/*。
 * status: uploading(分片上传中) | downloading(压缩包直链下载中) | assembling | queued | running | done | failed | canceled | expired(打包文件已按期清除)
 * 进度的实时值在进程内存(jobs.ts#live),这里每 ~2 秒落库一次,重启后用于恢复展示。
 */
export const jobs = pgTable(
  "pgs_jobs",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    ownerId: text("owner_id").notNull(),
    ownerName: text("owner_name").notNull().default(""),
    status: text("status").notNull().default("queued"),
    title: text("title").notNull().default(""),
    /** 当前阶段 / 正在处理的文件名(人读) */
    stage: text("stage").notNull().default(""),
    totalFiles: integer("total_files").notNull().default(0),
    doneFiles: integer("done_files").notNull().default(0),
    totalBytes: bigint("total_bytes", { mode: "number" }).notNull().default(0),
    doneBytes: bigint("done_bytes", { mode: "number" }).notNull().default(0),
    /** 计数与结果:created/duplicate/skipped/failed/albums/missing/errors[] … */
    stats: jsonb("stats"),
    /** 任务参数(目标相册、是否建子相册、过期策略、被加密保存的密码、后台标记等) */
    params: jsonb("params"),
    /** 打包任务的来源详情(相册/文件夹树、数量与体积),设置页「分享」展示 */
    detail: jsonb("detail"),
    error: text("error"),
    /** 压缩包上传的断点续传指纹(用户 + 文件名 + 大小 + 修改时间) */
    fingerprint: text("fingerprint"),
    /** 打包产物下载令牌(直链 /s/<token>/<文件名>),未完成/已清除为空 */
    token: text("token").unique(),
    /** 打包产物文件名(下载时的 Content-Disposition) */
    fileName: text("file_name"),
    fileSize: bigint("file_size", { mode: "number" }).notNull().default(0),
    downloads: integer("downloads").notNull().default(0),
    lastDownloadAt: timestamp("last_download_at", { withTimezone: true }),
    /** 打包产物过期时间,null = 永久 */
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    /** 压缩包残留 / 打包产物被清除的时间(自动或手动) */
    clearedAt: timestamp("cleared_at", { withTimezone: true }),
  },
  (t) => [index("pgs_jobs_owner_idx").on(t.ownerId, t.createdAt), index("pgs_jobs_status_idx").on(t.status), index("pgs_jobs_fp_idx").on(t.fingerprint)],
);

/**
 * 全局横幅(需用户点击「确认」才消失,刷新页面 / 重新登录都不会丢):压缩包解压完成、后台打包完成等。
 * 按用户隔离;acked_at 非空 = 已确认。
 */
export const banners = pgTable(
  "pgs_banners",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    /** success | error | info */
    kind: text("kind").notNull().default("success"),
    title: text("title").notNull(),
    body: text("body").notNull().default(""),
    /** 站内跳转链接(可选) */
    link: text("link"),
    jobId: text("job_id"),
    /** 同键合并(A10):同一用户下存在同键的未确认横幅时,新事件累加进它而不是再插一条 */
    dedupeKey: text("dedupe_key"),
    /** 合并横幅的累计数据 {tasks,created,duplicate,failed,errors[]} */
    meta: jsonb("meta"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    ackedAt: timestamp("acked_at", { withTimezone: true }),
  },
  (t) => [index("pgs_banners_user_idx").on(t.userId, t.createdAt)],
);

/**
 * 收藏夹分类(按用户隔离,每个用户只能看到/改动自己的分类)。
 * 收藏只是「标识指向」:不复制、不移动源文件,删除分类也不会影响文件本身。
 */
export const favFolders = pgTable(
  "pgs_fav_folders",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    name: text("name").notNull(),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("pgs_fav_folders_user_idx").on(t.userId, t.sortOrder)],
);

/**
 * 收藏记录:(用户, 媒体, 分类) 三元组,一个媒体可同时归入多个分类。
 * folder_id = '' 表示「未分类」;不变量:同一 (用户, 媒体) 要么只有一行 folder_id=''(未分类),要么只有若干真实分类行。
 * 「已收藏」= 该用户对该媒体至少有一行。
 */
export const favorites = pgTable(
  "pgs_favorites",
  {
    userId: text("user_id").notNull(),
    mediaId: text("media_id").notNull(),
    folderId: text("folder_id").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.mediaId, t.folderId] }), index("pgs_favorites_user_idx").on(t.userId, t.createdAt), index("pgs_favorites_media_idx").on(t.mediaId)],
);

/**
 * 在线分享链接(浏览分享,区别于 pgs_jobs 的打包下载分享):
 * 随机令牌 → 只读浏览一个相册(含其子相册)或单个文件的高清预览;必有过期时间;
 * 链接是扁平的 /v/<token>,没有「上一级」可以回溯。kind = album | media,对应 album_id / media_id 二选一。
 */
export const shares = pgTable(
  "pgs_shares",
  {
    id: text("id").primaryKey(),
    token: text("token").notNull(),
    kind: text("kind").notNull(),
    albumId: text("album_id"),
    mediaId: text("media_id"),
    /** 创建时的目标名称快照(相册名 / 文件名),管理列表展示用 */
    title: text("title").notNull().default(""),
    createdBy: text("created_by").notNull(),
    createdByName: text("created_by_name").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    views: integer("views").notNull().default(0),
    lastViewAt: timestamp("last_view_at", { withTimezone: true }),
    /** A5:访问口令哈希 / 只分享某类文件(image|video)/ 是否允许凭分享级密钥下载原图 / 该密钥哈希 */
    passwordHash: text("password_hash"),
    only: text("only_kind"),
    allowDownload: boolean("allow_download").notNull().default(false),
    downloadKeyHash: text("download_key_hash"),
  },
  (t) => [uniqueIndex("pgs_shares_token_uq").on(t.token), index("pgs_shares_target_idx").on(t.kind, t.albumId, t.mediaId), index("pgs_shares_expires_idx").on(t.expiresAt)],
);

/**
 * 图片感知哈希(「找相似」):每张图片一行。hash = blocks×16 位十六进制(64/128/256 位,每 64 位一个频带块,可按前缀互相比较);
 * bits = 0 表示无法计算(损坏 / 缺少派生图),不再重试。由 server/similar 后台索引器写入,媒体被重新处理时删除重算。
 */
export const mediaPhash = pgTable("pgs_media_phash", {
  mediaId: text("media_id").primaryKey(),
  bits: integer("bits").notNull().default(0),
  hash: text("hash").notNull().default(""),
  computedAt: timestamp("computed_at", { withTimezone: true }).notNull().defaultNow(),
});

/** 登录会话(S6):会话令牌带 sid,删掉对应行即单独踢掉该设备 */
export const sessions = pgTable("pgs_sessions", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull(),
  ua: text("ua").notNull().default(""),
  ip: text("ip").notNull().default(""),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  /** 发起登录的设备(pgs_devices.id);升级前的会话为空,首次访问时静默绑定 */
  deviceId: text("device_id"),
});
/** 受信任设备:浏览器持有随机令牌(HttpOnly Cookie),这里只存 SHA-256;与 IP 无关(§6.20) */
export const devices = pgTable(
  "pgs_devices",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    tokenHash: text("token_hash").notNull(),
    /** 用户自定义名称 */
    name: text("name").notNull().default(""),
    ua: text("ua").notNull().default(""),
    firstIp: text("first_ip").notNull().default(""),
    lastIp: text("last_ip").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("pgs_devices_user_token_uq").on(t.userId, t.tokenHash)],
);

