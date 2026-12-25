// SPDX-License-Identifier: MIT
/**
 * 称号(角色)与功能权限的静态定义。服务端(server/permissions.ts)与前端(设置页「权限管理」)共用,
 * 本文件不得依赖任何服务端模块。
 *
 * 模型:称号按「从低到高」排成一条阶梯(visitor → viewer → … → admin);
 * 每个功能(Perm)有一个默认最低称号,管理员可在设置页逐项勾选哪些称号拥有该功能,结果存数据库(pgs_settings.permissions)。
 */

/** 登录用户的称号(存入 pgs_users.role) */
export type Role = "viewer" | "uploader" | "editor" | "curator" | "manager" | "admin";
/** 权限主体:未登录的访客 + 登录称号 */
export type Actor = "visitor" | Role;

/** 从低到高 */
export const ACTORS: Actor[] = ["visitor", "viewer", "uploader", "editor", "curator", "manager", "admin"];
/** 可分配给账户的称号(不含 visitor),从低到高 */
export const ROLES: Role[] = ["viewer", "uploader", "editor", "curator", "manager", "admin"];

export const ACTOR_DEFS: Record<Actor, { label: string; brief: string }> = {
  visitor: { label: "游客", brief: "未登录。只能看管理员公开的相册,看不到原文件" },
  viewer: { label: "浏览者", brief: "只读账户,可浏览私有相册的缩略图与预览" },
  uploader: { label: "上传者", brief: "在浏览基础上可以上传文件" },
  editor: { label: "编辑者", brief: "可整理文件:备注、重命名、移动、重新处理" },
  curator: { label: "策展人", brief: "可管理相册结构并删除文件(删除默认进黑名单)" },
  manager: { label: "管理者", brief: "日常运营:免密钥看原文件、发布通知、查看系统状态" },
  admin: { label: "管理员", brief: "最高权限,拥有全部功能且不可削减" },
};

export type Perm =
  | "browse.private"
  | "original"
  | "original.view"
  | "share"
  | "upload"
  | "media.edit"
  | "media.delete"
  | "media.purge"
  | "album.manage"
  | "album.mount"
  | "notice.publish"
  | "status"
  | "keys"
  | "users"
  | "settings"
  | "imagegen"
  | "perms";

export type PermGroup = "browse" | "contribute" | "albums" | "ops" | "system";

export const GROUP_DEFS: { id: PermGroup; title: string; brief: string }[] = [
  { id: "browse", title: "一、浏览与下载", brief: "谁能看到什么、谁能直接拿到原文件" },
  { id: "contribute", title: "二、上传与整理", brief: "谁能往图库里放东西、改东西、删东西" },
  { id: "albums", title: "三、相册与存储", brief: "相册结构与服务器目录相关的能力" },
  { id: "ops", title: "四、站点运营", brief: "通知、状态监控等日常运营能力" },
  { id: "system", title: "五、系统管理", brief: "密钥、账户、站点设置等高敏感能力" },
];

export interface PermDef {
  id: Perm;
  group: PermGroup;
  label: string;
  /** 一句话简介(折叠状态下也显示) */
  summary: string;
  /** 展开后的说明:包含哪些具体操作 */
  detail: string;
  /** 默认拥有该功能的最低称号(阶梯向上全部拥有) */
  min: Actor;
  /** 是否允许授予游客(未登录)。涉及账户身份的功能一律不允许 */
  visitorAllowed?: boolean;
  /** 高风险提示 */
  risk?: string;
  /** 永远只属于管理员,界面显示为锁定 */
  adminOnly?: boolean;
}

export const PERM_DEFS: PermDef[] = [
  {
    id: "browse.private",
    group: "browse",
    label: "浏览私有相册",
    summary: "查看未公开的相册、未归类收件箱",
    detail: "可看到全部相册(含私有、未归类)的缩略图、预览图与元数据。原文件仍受下载密钥保护。关闭后该称号只能看到公开相册。",
    min: "viewer",
    visitorAllowed: true,
    risk: "授予游客等于私有相册对所有人开放",
  },
  {
    id: "original",
    group: "browse",
    label: "免密钥获取原文件",
    summary: "不需要下载密钥即可取原图 / 原视频",
    detail: "包含:原图下载、原视频在线播放与下载、视频原画质截图。没有此权限的称号只能拿到预览图,取原文件必须带下载密钥。",
    min: "manager",
    visitorAllowed: true,
    risk: "授予游客等于原文件保护失效",
  },
  {
    id: "original.view",
    group: "browse",
    label: "原图原画预览",
    summary: "在查看器里切换到未压缩、不加水印的原图原画(大图自动切片渐进加载)",
    detail:
      "固定只属于管理员,不能分配给其他称号。包含:详情查看器里的「原图」切换按钮,以及 /media/:id/original-info、/original-tile、/original-file 三个接口;每次请求都在服务端校验称号,下载密钥与「免密钥获取原文件」都不能绕过。",
    min: "admin",
    adminOnly: true,
  },
  {
    id: "share",
    group: "browse",
    label: "分享",
    summary: "打包分享(压缩包直链)与在线分享(只读浏览链接),都必须设置过期时间",
    detail: "包含:相册 / 文件的「在线分享」(随机链接 /v/<令牌>,只读浏览相册及其子相册或单个文件的高清预览,不含原文件与元数据,无法回溯上级,可续期 / 撤销);相册/多选文件的「压缩包」打包(只打包不压缩,可设密码,可后台执行)、设置页「分享」(查看进度、复制直链、修改过期时间、删除)。直链持有者无需登录即可下载,等同于分发原文件;只会打包该用户自己可见的相册与文件。",
    min: "manager",
    risk: "直链对持有者免登录开放,等于分发原文件",
  },
  {
    id: "upload",
    group: "contribute",
    label: "上传文件",
    summary: "网页 / CLI / 链接上传与分片续传",
    detail: "包含:拖拽上传、大文件分片上传、从链接导入、视频截图存入相册。上传的文件会记录上传者。",
    min: "uploader",
  },
  {
    id: "media.edit",
    group: "contribute",
    label: "编辑文件",
    summary: "备注、重命名、移动、重新处理",
    detail: "包含:管理员备注、文件重命名、单个/批量移动到其它相册、重新生成缩略图、视频兼容缓存留存设置。",
    min: "editor",
  },
  {
    id: "media.delete",
    group: "contribute",
    label: "删除文件与黑名单",
    summary: "删除文件(只排除、源文件保留)并管理黑名单",
    detail: "包含:删除单个/批量文件(默认只排除出本项目并进入黑名单,源文件保留)、恢复或清理黑名单记录、清理疑似损坏文件。",
    min: "curator",
  },
  {
    id: "media.purge",
    group: "contribute",
    label: "物理删除源文件",
    summary: "不可恢复地删除磁盘 / 对象存储上的源文件",
    detail: "删除时勾选「同时删除源文件」、从黑名单彻底删除都需要此权限。操作不可撤销。",
    min: "admin",
    risk: "不可恢复",
  },
  {
    id: "album.manage",
    group: "albums",
    label: "管理相册",
    summary: "创建、改名、改可见性、删除受管相册",
    detail: "包含:新建相册与子相册、修改名称/说明/封面、切换公开或私有、删除受管相册。挂载相册的移除另需「挂载服务器目录」。",
    min: "curator",
  },
  {
    id: "album.mount",
    group: "albums",
    label: "挂载服务器目录",
    summary: "把服务器上的目录挂载为相册、扫描、按路径导入",
    detail: "包含:浏览服务器目录、挂载 / 移除挂载相册、重新扫描、按服务器路径导入,以及在文件详情中看到存储路径与哈希。",
    min: "admin",
    risk: "可读取服务器上任意可访问目录",
  },
  {
    id: "notice.publish",
    group: "ops",
    label: "发布站点通知",
    summary: "发布、编辑、删除站点通知",
    detail: "通知以 Markdown 书写,可置顶。所有登录用户都能收到并标记已读,此处只控制谁能发布。",
    min: "manager",
  },
  {
    id: "status",
    group: "ops",
    label: "查看系统状态",
    summary: "队列、内存、缓存、疑似损坏文件、安全事件",
    detail: "设置页「系统状态」:处理队列、资源占用、缓存统计、疑似损坏文件列表、高清预览安全事件。",
    min: "manager",
  },
  {
    id: "keys",
    group: "system",
    label: "下载密钥管理",
    summary: "创建、撤销全局密钥与单文件临时密钥",
    detail: "全局密钥对所有原文件有效;单文件临时密钥只对一个文件有效且可设过期时间。",
    min: "admin",
    risk: "持有者可发放原文件访问权",
  },
  {
    id: "users",
    group: "system",
    label: "用户管理",
    summary: "添加、禁用、删除用户,重置密码,改称号",
    detail: "只有管理员本人能创建、修改或删除管理员账户,其他称号被授予此权限后也无法提权到管理员。",
    min: "admin",
    risk: "可改变他人的称号与密码",
  },
  {
    id: "settings",
    group: "system",
    label: "站点设置",
    summary: "外观、启动页、站点图标、时区、游客浏览开关",
    detail: "包含:主题与配色、启动页、站点名称与图标、站点时区、是否允许游客浏览公开相册。",
    min: "admin",
  },
  {
    id: "imagegen",
    group: "system",
    label: "AI 生图工作台",
    summary: "使用自己的接口配置生图;任务、参考图、配置按账户隔离",
    detail:
      "包含:生图工作台页面、接口配置(每个账户各自保存自己的接口地址 / API Key,互相看不到)、任务与历史(只看得到自己的)、本地上传参考图(按账户隔离,自动过期清理)。参考图只能取自该称号当前可见的相册:收回「浏览私有相册」后,私有相册与未归类自动不可作参考;参考图使用服务端高清预览基图(无水印、最长边 ≤2048),原图不会被送出。生成结果按「上传」入库,因此还需要「上传文件」。",
    min: "admin",
    risk: "会使用该账户自己配置的外部接口 / Key 发起请求并产生费用",
  },
  {
    id: "perms",
    group: "system",
    label: "权限管理",
    summary: "本页:分配每个称号拥有哪些功能",
    detail: "为防止权限被转授或误操作锁死系统,此功能固定只属于管理员,不能分配给其他称号。",
    min: "admin",
    adminOnly: true,
  },
];

export const PERM_IDS: Perm[] = PERM_DEFS.map((p) => p.id);

/** 阶梯中 actor 的序号 */
export const actorRank = (a: Actor) => ACTORS.indexOf(a);

/** 某功能的默认拥有者(从最低称号起向上全部拥有) */
export function defaultActors(def: PermDef): Actor[] {
  if (def.adminOnly) return ["admin"];
  const from = actorRank(def.min);
  return ACTORS.filter((a) => actorRank(a) >= from);
}

/** 某个(称号, 功能)组合是否允许被勾选/取消:返回 null 表示可编辑,否则返回锁定原因 */
export function lockReason(def: PermDef, actor: Actor): string | null {
  if (actor === "admin") return "管理员始终拥有全部功能";
  if (def.adminOnly) return "该功能固定只属于管理员";
  if (actor === "visitor" && !def.visitorAllowed) return "游客没有账户身份,不能拥有该功能";
  return null;
}

export type PermMatrix = Record<Perm, Actor[]>;

export function defaultMatrix(): PermMatrix {
  const m = {} as PermMatrix;
  for (const d of PERM_DEFS) m[d.id] = defaultActors(d);
  return m;
}

export function isActor(v: unknown): v is Actor {
  return typeof v === "string" && (ACTORS as string[]).includes(v);
}

export function isRole(v: unknown): v is Role {
  return typeof v === "string" && (ROLES as string[]).includes(v);
}
