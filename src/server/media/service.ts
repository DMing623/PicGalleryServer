// SPDX-License-Identifier: MIT
import { totalCache } from "../async-cache";
import { and, asc, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { favorites, media } from "@/db/schema";
import { can, issueStreamToken, type AuthUser } from "../auth";
import { breadcrumbs, deleteMediaByIds, invalidateAlbums, loadTree, assertWebdavMovable, relocateExtFile, relocateLocalFile, renameMediaFile, resolveAlbum, scopeIds, visibleIds } from "../albums";
import { config } from "../config";
import { applyCompatRetention, compatRetentionInfo, describePlayback, parseRetentionDays } from "./compat";
import { E } from "../http";
import { favIdsOf } from "../favorites";
import { addDaysYmd, daysInMonth, zonedDayStartMs } from "@/lib/tzday";
import { enqueue } from "../queue";
import { keyedAsyncCache } from "../async-cache";
import { createHash } from "node:crypto";
import { markForce } from "./limits";
import { buildSearchText, type MediaMeta, type Scalar } from "./metadata";

/** 媒体查询、DTO 与更新。所有读取都经过可见性过滤。 */

type Row = typeof media.$inferSelect;

const listCols = {
  id: media.id, albumId: media.albumId, kind: media.kind, filename: media.filename, mime: media.mime, size: media.size,
  width: media.width, height: media.height, duration: media.duration, takenAt: media.takenAt, sortAt: media.sortAt,
  status: media.status, color: media.color, note: media.note, createdAt: media.createdAt,
};
type ListRow = Pick<Row, keyof typeof listCols>;

export function mediaDto(r: ListRow, albumCode: string | null, fav = false) {
  return {
    id: r.id, kind: r.kind, filename: r.filename, mime: r.mime, size: r.size, width: r.width, height: r.height,
    duration: r.duration, takenAt: r.takenAt, sortAt: r.sortAt, createdAt: r.createdAt, status: r.status, color: r.color,
    fav,
    album: albumCode, hasNote: !!r.note,
    thumbUrl: `/api/v1/media/${r.id}/thumb`, previewUrl: `/api/v1/media/${r.id}/preview`,
  };
}

const enc = (ts: Date, id: string) => Buffer.from(JSON.stringify([ts.toISOString(), id])).toString("base64url");
function dec(c: string): [string, string] {
  try {
    const v = JSON.parse(Buffer.from(c, "base64url").toString("utf8"));
    if (Array.isArray(v) && typeof v[0] === "string" && typeof v[1] === "string" && !v[1].includes("\u0000") && v[1].length <= 64) {
      const iso = safeIso(v[0]);
      if (iso) return [iso, v[1]];
    }
  } catch {
    /* fallthrough */
  }
  throw E.badRequest("cursor 无效");
}

/** 按文件大小排序的游标:[大小(字节), id](与按时间的 [ISO, id] 游标互不通用,切换排序方式时前端会重置游标) */
const encSize = (size: number, id: string) => Buffer.from(JSON.stringify([Number(size), id])).toString("base64url");
function decSize(c: string): [number, string] {
  try {
    const v = JSON.parse(Buffer.from(c, "base64url").toString("utf8"));
    if (Array.isArray(v) && typeof v[0] === "number" && Number.isFinite(v[0]) && v[0] >= 0 && typeof v[1] === "string" && !v[1].includes("\u0000") && v[1].length <= 64) {
      return [Math.floor(v[0]), v[1]];
    }
  } catch {
    /* fallthrough */
  }
  throw E.badRequest("cursor 无效");
}

/** 只接受 1900~2999 年内的合法时间,其余(含超范围年份)视为未提供,避免数据库抛 22008 */
function safeIso(v: string | null | undefined): string | null {
  if (!v) return null;
  const ms = Date.parse(v);
  if (Number.isNaN(ms)) return null;
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  return y >= 1900 && y <= 2999 ? d.toISOString() : null;
}

export interface ListOptions {
  user: AuthUser | null;
  /** 相册代码;"_unsorted" = 未归类(需登录);空 = 全局 */
  album?: string | null;
  q?: string | null;
  kind?: string | null;
  /** 是否包含子相册。默认 false:父相册只显示自身文件,子相册文件仅在子相册内显示 */
  recursive?: boolean;
  cursor?: string | null;
  limit?: number;
  /** 只返回这些 id(≤200,仍受相册可见性约束;图库轮询「处理中」文件的最新状态用,不必盲查前 N 条) */
  ids?: string[] | null;
  order?: "asc" | "desc";
  from?: string | null;
  to?: string | null;
  /** 是否包含处理失败(疑似损坏)的记录。默认 false:这类文件没有缩略图也不可看,统一在系统状态页处理 */
  includeFailed?: boolean;
  /**
   * 排序/游标/时间范围所用的时间:`sort`(默认,拍摄时间优先,缺失用文件/上传时间)或 `upload`(入库/上传时间 created_at,
   * 图库「上传时间」视图使用;from/to 也按它过滤)
   */
  by?: "sort" | "upload";
  /** 排序依据:`time`(默认,见 by)或 `size`(文件大小;order=desc 从大到小,asc 从小到大) */
  sort?: "time" | "size";
  /** 页码式翻页:跳过前 N 条(与 cursor 互斥,给了 offset 就忽略 cursor);上限 100000 */
  offset?: number;
  /** 同时返回满足条件的总数 `total`(页码式翻页用;不受 cursor / offset 影响) */
  withTotal?: boolean;
}

/** 列表与搜索共用的过滤条件(类型、软删除、失败记录、搜索词) */
function pushCommonFilters(conds: SQL[], o: { user: AuthUser | null; kind?: string | null; q?: string | null; includeFailed?: boolean }) {
  if (o.kind === "image" || o.kind === "video") conds.push(eq(media.kind, o.kind));
  // 软删除(扫描时暂时消失)的记录不参与列表与搜索
  conds.push(sql`${media.missingAt} IS NULL`);
  // 处理失败的记录(损坏/伪造文件)默认不展示:没有缩略图、也打不开,
  // 集中到「系统状态 → 疑似损坏文件」里一键清理(见 media/corrupt.ts)
  if (!o.includeFailed) conds.push(sql`${media.status} <> 'failed'`);
  const terms = (o.q ?? "").toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
  for (const term of terms) {
    const pat = `%${term.replace(/[\\%_]/g, "\\$&")}%`;
    // 备注是公开属性(v1.6.10):与文件详情的可见范围一致,所有访问者(含游客)都可按备注搜索;
    // 范围限制由相册可见性(visibleIds)保证,游客搜不到私有相册里的文件,也就探测不到其备注
    // 必须显式 ESCAPE '\':PostgreSQL 默认以反斜杠转义,而 SQLite 的 LIKE 默认没有转义符,
    // 否则含 _ / % 的词(IMG_001)在 SQLite 下永远匹配不到
    // 图片 ID(v1.6.12):可直接粘贴 ID、带扩展名的 ID 或 /f/<id>?key=… 链接;12 位整串精确匹配,≥6 位按片段匹配(更短的词不查 ID,避免噪声)
    const idc = idCandidate(term);
    const byId = idc ? (idc.length >= 12 ? sql` OR ${media.id} = ${idc}` : sql` OR ${media.id} LIKE ${`%${idc}%`} ESCAPE '\\'`) : sql``;
    conds.push(sql`(${media.searchText} LIKE ${pat} ESCAPE '\\' OR lower(${media.note}) LIKE ${pat} ESCAPE '\\'${byId})`);
  }
}

/** 从搜索词里提取可能的图片 ID(小写字母+数字,6~12 位)。支持 `abc123def456`、`abc123def456.webp`、`https://host/f/abc123def456?key=…`。无则 null。 */
export function idCandidate(term: string): string | null {
  const t = term.trim().toLowerCase();
  const url = /\/f\/([a-z0-9]{6,12})(?=[.?#/&]|$)/.exec(t);
  if (url) return url[1];
  const m = /^([a-z0-9]{6,12})(?:\.[a-z0-9]{1,8})?$/.exec(t);
  return m ? m[1] : null;
}

export async function listMedia(o: ListOptions & { idsOnly?: number }) {
  const { t, allowed } = await visibleIds(o.user);
  const conds: SQL[] = [];

  if (o.album === "_unsorted") {
    if (!can(o.user, "browse.private")) throw E.notFound("相册不存在");
    conds.push(sql`${media.albumId} IS NULL`);
  } else if (o.album) {
    // 相册内搜索/浏览:范围严格限定在该相册(及可选的子相册)
    const { album } = await resolveAlbum(o.album, o.user);
    const ids = scopeIds(t, album, o.recursive === true, allowed);
    if (!ids.length) return { items: [], nextCursor: null };
    conds.push(inArray(media.albumId, ids));
  } else if (allowed) {
    if (!allowed.size) return { items: [], nextCursor: null };
    conds.push(inArray(media.albumId, [...allowed]));
  }

  const tcol = o.by === "upload" ? media.createdAt : media.sortAt;
  const from = safeIso(o.from);
  const to = safeIso(o.to);
  if (from) conds.push(sql`${tcol} >= ${from}`);
  if (to) conds.push(sql`${tcol} <= ${to}`);
  pushCommonFilters(conds, o);
  if (o.ids) {
    const ids = o.ids.slice(0, 200);
    if (!ids.length) return { items: [], nextCursor: null };
    conds.push(inArray(media.id, ids));
  }

  const asc_ = o.order === "asc";
  const bySize = o.sort === "size";
  if (o.idsOnly) {
    const ids = await db.select({ id: media.id }).from(media).where(and(...conds)).orderBy(desc(tcol), desc(media.id)).limit(o.idsOnly);
    return { items: ids as unknown as ReturnType<typeof mediaDto>[], nextCursor: null };
  }
  // P4:总数按「用户 + 筛选条件」缓存 10 秒,媒体变化时清空
  const total = o.withTotal
    ? await totalCache.get(JSON.stringify([o.user?.id ?? "", o.user?.role ?? "", o.album, o.recursive, o.q, o.kind, o.by, from, to, o.ids, o.includeFailed, allowed ? allowed.size : -1]), async () =>
        Number((await db.select({ n: sql<number>`count(*)` }).from(media).where(and(...conds)))[0]?.n ?? 0))
    : undefined;
  const offset = o.offset !== undefined ? Math.min(100000, Math.max(0, Math.floor(o.offset) || 0)) : undefined;
  if (o.cursor && offset === undefined) {
    if (bySize) {
      const [sz, id] = decSize(o.cursor);
      conds.push(asc_ ? sql`(${media.size}, ${media.id}) > (${sz}, ${id})` : sql`(${media.size}, ${media.id}) < (${sz}, ${id})`);
    } else {
      const [ts, id] = dec(o.cursor);
      conds.push(asc_ ? sql`(${tcol}, ${media.id}) > (${ts}, ${id})` : sql`(${tcol}, ${media.id}) < (${ts}, ${id})`);
    }
  }
  const limit = Math.min(200, Math.max(1, o.limit ?? 60));
  const ocol = bySize ? media.size : tcol;
  const rows = await db
    .select(listCols)
    .from(media)
    .where(and(...conds))
    .orderBy(asc_ ? asc(ocol) : desc(ocol), asc_ ? asc(media.id) : desc(media.id))
    .limit(limit + 1)
    .offset(offset ?? 0);
  const more = rows.length > limit;
  const page = more ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  const favSet = o.user ? await favIdsOf(o.user.id, page.map((r) => r.id)) : null;
  return {
    ...(total !== undefined ? { total } : {}),
    // 分页语义回显(A4):offset 与 cursor 互斥(给了 offset 就忽略 cursor);mode=offset 时用 offset+items.length 翻页,
    // mode=cursor 用 nextCursor。页码式 UI 用 offset,无限滚动用 cursor;total 需 ?total=1,是额外一次 count,请前端缓存
    mode: offset !== undefined ? ("offset" as const) : ("cursor" as const),
    offset: offset ?? 0,
    limit,
    hasMore: more,
    items: page.map((r) => mediaDto(r, r.albumId ? t.byId.get(r.albumId)?.code ?? null : null, favSet?.has(r.id) ?? false)),
    nextCursor: more && last ? (bySize ? encSize(last.size, last.id) : enc(o.by === "upload" ? last.createdAt : last.sortAt, last.id)) : null,
  };
}

export interface FavListOptions {
  user: AuthUser;
  /** 缺省 / "all" = 全部收藏;"_none" = 未分类;其它 = 分类 id */
  folder?: string | null;
  kind?: string | null;
  q?: string | null;
  order?: "asc" | "desc";
  /** `time`(默认,收藏时间)或 `size`(文件大小) */
  sort?: "time" | "size";
  cursor?: string | null;
  limit?: number;
}

/**
 * 当前用户的收藏列表(按「收藏时间」排序,最近收藏在前)。
 * 只返回当前仍存在、且该用户现在仍有权查看的媒体(可见性与普通列表一致);一个媒体归入多个分类时「全部」里只出现一次。
 */
export async function listFavoriteMedia(o: FavListOptions) {
  const { t, allowed } = await visibleIds(o.user);
  if (allowed && !allowed.size) return { items: [], nextCursor: null };
  const conds: SQL[] = [];
  if (allowed) conds.push(inArray(media.albumId, [...allowed]));
  pushCommonFilters(conds, o);

  const where = [eq(favorites.userId, o.user.id)];
  if (o.folder === "_none") where.push(eq(favorites.folderId, ""));
  else if (o.folder && o.folder !== "all") where.push(eq(favorites.folderId, o.folder));
  const fav = db
    .select({ mediaId: favorites.mediaId, favAt: sql<string>`max(${favorites.createdAt})`.as("fav_at") })
    .from(favorites)
    .where(and(...where))
    .groupBy(favorites.mediaId)
    .as("fav");

  const asc_ = o.order === "asc";
  const bySize = o.sort === "size";
  if (o.cursor) {
    if (bySize) {
      const [sz, id] = decSize(o.cursor);
      conds.push(asc_ ? sql`(${media.size}, ${media.id}) > (${sz}, ${id})` : sql`(${media.size}, ${media.id}) < (${sz}, ${id})`);
    } else {
      const [ts, id] = dec(o.cursor);
      conds.push(asc_ ? sql`(${fav.favAt}, ${media.id}) > (${ts}, ${id})` : sql`(${fav.favAt}, ${media.id}) < (${ts}, ${id})`);
    }
  }
  const limit = Math.min(200, Math.max(1, o.limit ?? 60));
  const rows = await db
    .select({ ...listCols, favAt: fav.favAt })
    .from(fav)
    .innerJoin(media, eq(media.id, fav.mediaId))
    .where(and(...conds))
    .orderBy(...(bySize ? [asc_ ? asc(media.size) : desc(media.size)] : [asc_ ? asc(fav.favAt) : desc(fav.favAt)]), asc_ ? asc(media.id) : desc(media.id))
    .limit(limit + 1);
  const more = rows.length > limit;
  const page = more ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  return {
    items: page.map((r) => mediaDto(r, r.albumId ? t.byId.get(r.albumId)?.code ?? null : null, true)),
    nextCursor: more && last ? (bySize ? encSize(last.size, last.id) : enc(new Date(last.favAt as unknown as string), last.id)) : null,
  };
}

/**
 * 某个月里每天的文件数(时间线日历用):「一天」按 tz 时区计算;by=upload 按上传时间,否则按 sort_at。
 * 同时返回可见范围内最早/最晚的时间(用于限定日历可翻页的月份范围)。
 */
const daysCache = keyedAsyncCache<Awaited<ReturnType<typeof mediaDaysUncached>>>(5000, 128);

/** 带 5s 分桶缓存(key = 可见相册集合 + 月份 + 时区 + 口径):日历翻页每次都是 31 个 CASE 的聚合,大库下是稳定的 CPU 消耗点 */
/** 时间线按相册过滤(F4):返回该相册(可含子相册)与可见范围的交集;无 album 返回 null */
export async function albumFilterIds(user: AuthUser | null, album: string | null, recursive: boolean): Promise<string[] | null> {
  if (!album) return null;
  const { t, allowed } = await visibleIds(user);
  const found = await resolveAlbum(album, user);
  return scopeIds(t, found.album, recursive, allowed);
}

export async function mediaDays(user: AuthUser | null, month: string, tz: string, by: "sort" | "upload", albumIds: string[] | null = null) {
  const { allowed } = await visibleIds(user);
  const vis = allowed ? createHash("sha1").update([...allowed].sort().join(",")).digest("hex") : "*";
  const scope = albumIds ? createHash("sha1").update([...albumIds].sort().join(",")).digest("hex") : "";
  return daysCache.get(`${vis}|${scope}|${month}|${tz}|${by}`, () => mediaDaysUncached(user, month, tz, by, albumIds));
}

async function mediaDaysUncached(user: AuthUser | null, month: string, tz: string, by: "sort" | "upload", albumIds: string[] | null) {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
  if (!m || Number(m[1]) < 1970 || Number(m[1]) > 2999) throw E.badRequest("month 格式应为 YYYY-MM");
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const { allowed } = await visibleIds(user);
  const empty = { month, days: {} as Record<string, number>, min: null as string | null, max: null as string | null };
  if (allowed && !allowed.size) return empty;
  const col = by === "upload" ? media.createdAt : media.sortAt;
  const base: SQL[] = [sql`${media.missingAt} IS NULL`, sql`${media.status} <> 'failed'`];
  if (albumIds) {
    if (!albumIds.length) return empty;
    base.push(inArray(media.albumId, albumIds));
  } else if (allowed) base.push(inArray(media.albumId, [...allowed]));

  const n = daysInMonth(y, mo);
  const first = `${m[1]}-${m[2]}-01`;
  const bounds: number[] = [];
  for (let d = 1; d <= n + 1; d++) bounds.push(zonedDayStartMs(addDaysYmd(first, d - 1), tz));
  const cols: Record<string, SQL<number>> = {};
  for (let d = 1; d <= n; d++) {
    const s0 = new Date(bounds[d - 1]).toISOString();
    const e0 = new Date(bounds[d]).toISOString();
    // 必须各自起别名:SQLite 代理按列名取值,同名表达式列会被合并(整个日历变空)
    cols[`d${d}`] = sql<number>`CAST(coalesce(sum(CASE WHEN ${col} >= ${s0} AND ${col} < ${e0} THEN 1 ELSE 0 END), 0) AS INTEGER)`.as(`d${d}`) as unknown as SQL<number>;
  }
  const monthStart = new Date(bounds[0]).toISOString();
  const monthEnd = new Date(bounds[n]).toISOString();
  const [row] = await db.select(cols).from(media).where(and(...base, sql`${col} >= ${monthStart}`, sql`${col} < ${monthEnd}`));
  const days: Record<string, number> = {};
  for (let d = 1; d <= n; d++) {
    const c = Number((row as Record<string, unknown>)?.[`d${d}`] ?? 0);
    if (c > 0) days[String(d).padStart(2, "0")] = c;
  }
  const [mm] = await db.select({ lo: sql<string>`min(${col})`, hi: sql<string>`max(${col})` }).from(media).where(and(...base));
  const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
  return { month, days, min: iso(mm?.lo), max: iso(mm?.hi) };
}

/** 按 id 批量取图片列表项(可见性过滤 + 保持传入顺序):「找相似」结果用 */
export async function visibleMediaByIds(user: AuthUser | null, ids: string[]) {
  if (!ids.length) return [];
  const { t, allowed } = await visibleIds(user);
  if (allowed && !allowed.size) return [];
  const out = new Map<string, ReturnType<typeof mediaDto>>();
  for (let i = 0; i < ids.length; i += 200) {
    const conds: SQL[] = [inArray(media.id, ids.slice(i, i + 200))];
    if (allowed) conds.push(inArray(media.albumId, [...allowed]));
    pushCommonFilters(conds, { user, kind: "image" });
    const rows = await db.select(listCols).from(media).where(and(...conds));
    const favSet = user ? await favIdsOf(user.id, rows.map((r) => r.id)) : null;
    for (const r of rows) out.set(r.id, mediaDto(r, r.albumId ? t.byId.get(r.albumId)?.code ?? null : null, favSet?.has(r.id) ?? false));
  }
  return ids.flatMap((id) => (out.has(id) ? [out.get(id)!] : []));
}

/** 取媒体行并校验可见性 */
export async function getVisible(id: string, user: AuthUser | null): Promise<Row> {
  const [row] = await db.select().from(media).where(eq(media.id, id)).limit(1);
  if (!row || row.missingAt) throw E.notFound("文件不存在");
  if (!(await canSee(row.albumId, user))) throw E.notFound("文件不存在");
  return row;
}

export async function canSee(albumId: string | null, user: AuthUser | null): Promise<boolean> {
  if (can(user, "browse.private")) return true;
  if (!albumId) return false;
  const { allowed } = await visibleIds(null);
  return !!allowed?.has(albumId);
}

/**
 * 生成对外链接的基地址。
 * 未配置 PUBLIC_BASE_URL 时用请求头拼,但必须经过 ALLOWED_HOSTS / PUBLIC_BASE_URL 白名单校验,
 * 防止攻击者用伪造 Host 让接口返回指向恶意域名的链接(链接投毒),也防止水印层缓存被刷爆。
 */
export function baseUrl(req: Request): string {
  if (config.publicBaseUrl) return config.publicBaseUrl;
  const proto = req.headers.get("x-forwarded-proto") ?? new URL(req.url).protocol.replace(":", "");
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? new URL(req.url).host;
  const allowed = config.allowedHosts.length ? config.allowedHosts : [new URL(req.url).host.toLowerCase()];
  const bare = host.toLowerCase().split(":")[0];
  if (!allowed.includes(host.toLowerCase()) && !allowed.includes(bare)) {
    // 不在白名单:回落到请求自身 host(而不是攻击者提供的值)
    return `${proto}://${new URL(req.url).host}`;
  }
  return `${proto}://${host}`;
}

/**
 * 请求域名是否可信(可用于「按域名分桶」的缓存键):配置了 PUBLIC_BASE_URL,或最终采用的 host 命中 ALLOWED_HOSTS。
 * 未配置任何白名单时返回 false —— 此时任何 Host 头都会被接受,不能让它决定缓存键,否则会被伪造 Host 撑爆缓存。
 */
export function hostTrusted(req: Request): boolean {
  if (config.publicBaseUrl) return true;
  if (!config.allowedHosts.length) return false;
  try {
    const host = new URL(baseUrl(req)).host.toLowerCase();
    return config.allowedHosts.includes(host) || config.allowedHosts.includes(host.split(":")[0]);
  } catch {
    return false;
  }
}

/**
 * 按角色裁剪元数据:
 *  - 登录用户:完整 meta;
 *  - 游客 basic:去掉 GPS、机身序列号、原始段 raw、作者/版权邮箱等敏感字段;
 *  - 游客 none:不返回 meta。
 */
function guestMetaView(meta: MediaMeta | null): MediaMeta | null {
  if (!meta || config.guestMeta === "full") return meta;
  if (config.guestMeta === "none") return null;
  const summary = meta.summary;
  // 字段名与 metadata.ts 的 summary 结构保持一致
  const camera: Record<string, Scalar> = { ...summary.camera };
  delete camera.serial;
  const authoring: Record<string, Scalar> = { ...summary.authoring };
  for (const k of ["artist", "copyright", "userComment"]) delete authoring[k];
  return {
    summary: { ...summary, camera, authoring, gps: {} },
    ai: meta.ai,
    video: meta.video,
    text: {},
    raw: {},
  };
}

export async function mediaDetail(id: string, user: AuthUser | null, req: Request) {
  const row = await getVisible(id, user);
  const t = await loadTree();
  const album = row.albumId ? t.byId.get(row.albumId) : undefined;
  const base = baseUrl(req);
  const fileUrl = `${base}/f/${row.id}`;
  const privileged = can(user, "album.mount");
  const isGuest = !user;
  return {
    ...mediaDto(row, album?.code ?? null, user ? (await favIdsOf(user.id, [row.id])).has(row.id) : false),
    // 备注是公开属性:能看到该文件(相册公开,或具备 browse.private)的人都能读到;编辑仍需 media.edit(PATCH 路由 + canEdit)。
    // 错误信息可能含服务器路径,只给登录用户
    note: row.note,
    error: isGuest ? null : row.error,
    meta: isGuest ? guestMetaView((row.meta as MediaMeta | null) ?? null) : ((row.meta as MediaMeta | null) ?? null),
    storage: row.storage,
    storageKey: privileged ? row.storageKey : null,
    hash: privileged ? row.hash : null,
    createdAt: row.createdAt,
    breadcrumbs: album ? breadcrumbs(t, album) : [],
    canEdit: can(user, "media.edit"),
    // 只读挂载目录里的文件不属于本系统,不能重命名
    canRename: can(user, "media.edit") && !(row.storage === "ext" && album?.readonly),
    canOriginal: can(user, "original"),
    links: {
      file: fileUrl,
      thumb: `${base}/api/v1/media/${row.id}/thumb`,
      preview: `${base}/api/v1/media/${row.id}/preview`,
      /** 原文件需追加 ?key=<下载密钥> */
      originalTemplate: `${fileUrl}?key=<KEY>`,
      html: row.kind === "video" ? `<video src="${fileUrl}?key=<KEY>" controls></video>` : `<img src="${fileUrl}" alt="${row.filename.replace(/"/g, "&quot;")}">`,
      markdown: row.kind === "video" ? `[${row.filename}](${fileUrl}?key=<KEY>)` : `![${row.filename}](${fileUrl})`,
    },
    streamUrl: row.kind === "video" ? `/api/v1/media/${row.id}/stream.mp4?t=${issueStreamToken(row.id)}` : null,
    // 浏览器能否直接播放、降级阶梯与 canPlayType 探测串(见 lib/playback-plan.ts);非视频为 null
    playback: row.kind === "video" ? await describePlayback(row) : null,
    // 兼容格式(转码 MP4)派生缓存的留存设置与现有文件;仅有编辑权限的用户可见
    compatRetention: row.kind === "video" && can(user, "media.edit") ? await compatRetentionInfo(row.id, row.compatRetentionDays ?? null) : null,
  };
}

export async function updateMedia(id: string, patch: Record<string, unknown>, user: AuthUser | null) {
  // 不可见即不存在:先校验对象级可见性,再写库(否则无 browse.private 的编辑者能改看不见的私有文件)
  const row = await getVisible(id, user);
  const set: Partial<typeof media.$inferInsert> = {};
  if (patch.note !== undefined) {
    if (typeof patch.note !== "string") throw E.badRequest("note 必须是字符串");
    if (patch.note.length > 5000) throw E.badRequest("备注过长(最多 5000 字符)");
    set.note = patch.note;
  }
  let retention: number | null | undefined;
  if (patch.compatRetentionDays !== undefined) {
    if (row.kind !== "video") throw E.badRequest("仅视频支持设置兼容格式留存时间");
    try {
      retention = parseRetentionDays(patch.compatRetentionDays);
    } catch (e) {
      throw E.badRequest((e as Error).message);
    }
    set.compatRetentionDays = retention;
  }
  if (patch.filename !== undefined) {
    if (typeof patch.filename !== "string") throw E.badRequest("filename 必须是字符串");
    // 磁盘文件先改名,成功后才写库(与移动相册同一原则);名称不变时直接忽略
    const renamed = await renameMediaFile(row, patch.filename);
    if (renamed) {
      set.filename = renamed.filename;
      set.storageKey = renamed.storageKey;
      set.searchText = buildSearchText(renamed.filename, (row.meta as MediaMeta | null) ?? null);
    }
  }
  if (patch.album !== undefined) {
    if (patch.album === null || patch.album === "") set.albumId = null;
    else {
      const t = await loadTree();
      const a = t.byCode.get(String(patch.album));
      const { allowed } = await visibleIds(user);
      if (!a || (allowed && !allowed.has(a.id))) throw E.badRequest("目标相册不存在", "album_not_found");
      if (a.readonly) throw E.forbidden("目标相册是只读挂载目录,不能移入文件");
      set.albumId = a.id;
    }
  }
  if (!Object.keys(set).length) {
    if (patch.filename !== undefined) return; // 名称未变化
    throw E.badRequest("没有可更新的字段");
  }
  // 先移动文件、成功后再改库:搬失败时记录仍指向旧路径,不会被下一次扫描误删
  if (set.albumId !== undefined && set.albumId !== row.albumId) {
    assertWebdavMovable(row, set.albumId);
    if (row.storage === "ext") {
      const moved = await relocateExtFile(row, set.albumId);
      if (moved) {
        set.storageKey = moved.storageKey;
        set.filename = moved.filename;
      }
    } else if (row.storage === "local") {
      const moved = await relocateLocalFile(row, set.albumId);
      if (moved) {
        set.storageKey = moved.storageKey;
        set.filename = moved.filename;
      }
    }
  }
  await db.update(media).set(set).where(eq(media.id, id));
  if (retention !== undefined) applyCompatRetention(id, retention);
  invalidateAlbums();
}

/** 只保留当前用户看得见的媒体 id(具备 browse.private 时仅过滤掉不存在的) */
export async function filterVisibleIds(ids: string[], user: AuthUser | null): Promise<string[]> {
  const out: string[] = [];
  const priv = can(user, "browse.private");
  const allowed = priv ? null : (await visibleIds(null)).allowed;
  for (let i = 0; i < ids.length; i += 500) {
    const rows = await db.select({ id: media.id, albumId: media.albumId }).from(media).where(inArray(media.id, ids.slice(i, i + 500)));
    for (const r of rows) if (priv || (r.albumId && allowed?.has(r.albumId))) out.push(r.id);
  }
  return out;
}

/** 「全选」范围:与列表查询同一组筛选参数(由后端解析成 id 列表,前端不必把所有页都加载下来) */
export interface BatchScope {
  album?: string | null;
  q?: string | null;
  kind?: string | null;
  recursive?: boolean;
  by?: "sort" | "upload";
  from?: string | null;
  to?: string | null;
}

/** 范围选择的上限:与列表翻页同一套可见性规则,避免一次操作拖垮进程 */
export const SCOPE_MAX = 20_000;

function parseScope(raw: unknown): BatchScope {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const s = (k: string) => (typeof o[k] === "string" && o[k] ? String(o[k]) : null);
  return { album: s("album"), q: s("q"), kind: s("kind"), recursive: o.recursive === true || o.recursive === 1 || o.recursive === "1", by: o.by === "upload" ? "upload" : "sort", from: s("from"), to: s("to") };
}

/** 按范围逐页(200/页)翻出所有可见文件 id,去掉 exclude;不返回完整对象,内存只占 id */
export async function resolveScopeIds(scope: BatchScope, exclude: Set<string>, user: AuthUser): Promise<string[]> {
  // P2:与列表同一套 where 条件,一次 SQL 只取 id(不再 200/页翻几百次)
  const page = await listMedia({ user, ...scope, order: "desc", sort: "time", includeFailed: can(user, "media.edit"), idsOnly: SCOPE_MAX + Math.min(exclude.size, SCOPE_MAX) });
  return page.items.map((x) => x.id).filter((id) => !exclude.has(id)).slice(0, SCOPE_MAX);
}

export async function batchAction(body: { action?: unknown; ids?: unknown; album?: unknown; purge?: unknown; scope?: unknown; exclude?: unknown; note?: unknown; compatRetentionDays?: unknown }, user: AuthUser) {
  // 权限校验先于任何「结果为空」的早退(B4/A1):请求能否成功不应取决于数据状态
  if (body.action === "delete") {
    if (!can(user, "media.delete")) throw E.forbidden("需要权限: media.delete");
    if (body.purge === true && !can(user, "media.purge")) throw E.forbidden("物理删除源文件需要管理员权限");
  }
  if ((body.action === "note" || body.action === "retention") && !can(user, "media.edit")) throw E.forbidden("需要权限: media.edit");
  // 范围模式(前端「全选」):不传 ids,而是传列表筛选条件 + 被反选掉的 exclude,由后端解析成 id
  if (body.scope && typeof body.scope === "object") {
    const exclude = new Set(Array.isArray(body.exclude) ? body.exclude.slice(0, 20_000).map(String) : []);
    const resolved = await resolveScopeIds(parseScope(body.scope), exclude, user);
    if (body.action === "count") return { affected: resolved.length, capped: resolved.length >= SCOPE_MAX };
    if (body.action === "ids") return { affected: resolved.length, ids: resolved.slice(0, 5000), capped: resolved.length > 5000 };
    if (!resolved.length) {
      if (body.action === "delete") return { affected: 0, purge: body.purge === true, failed: [] as Array<{ id: string; error: string }>, results: [] as Array<{ id: string; ok: boolean; error?: string }> };
      return { affected: 0, results: [] as Array<{ id: string; ok: boolean; error?: string }> };
    }
    // 分块执行,避免单条 SQL 参数过多(pg 上限 65535 / sqlite 32766)
    let affected = 0;
    const failed: Array<{ id: string; error: string }> = [];
    const results: Array<{ id: string; ok: boolean; error?: string }> = [];
    for (let i = 0; i < resolved.length; i += 1000) {
      const r = (await batchAction({ action: body.action, ids: resolved.slice(i, i + 1000), album: body.album, purge: body.purge, note: body.note, compatRetentionDays: body.compatRetentionDays }, user)) as { affected: number; failed?: typeof failed; results?: typeof results };
      affected += r.affected;
      if (r.failed) failed.push(...r.failed);
      if (r.results) results.push(...r.results);
    }
    // 所有动作统一返回逐项 results[](A3);delete 额外保留 purge / failed
    if (body.action === "delete") return { affected, purge: body.purge === true, failed, results };
    return { affected, results };
  }
  if (!Array.isArray(body.ids) || !body.ids.length || body.ids.length > 2000) throw E.badRequest("ids 必须是 1~2000 个 id 的数组");
  const requested = [...new Set(body.ids.map(String))];
  // 对象级可见性:看不见的文件视同不存在(静默忽略,不泄露存在性)
  const ids = await filterVisibleIds(requested, user);
  if (!ids.length) {
    if (body.action === "delete") return { affected: 0, purge: body.purge === true, failed: [] as Array<{ id: string; error: string }>, results: [] as Array<{ id: string; ok: boolean; error?: string }> };
    return { affected: 0, results: [] as Array<{ id: string; ok: boolean; error?: string }> };
  }
  switch (body.action) {
    case "delete": {
      if (!can(user, "media.delete")) throw E.forbidden("需要权限: media.delete");
      // 物理删除源文件需要更高权限(admin),manager 的"删除"保持"排除/回收站"语义
      if (body.purge === true && !can(user, "media.purge")) throw E.forbidden("物理删除源文件需要管理员权限");
      const r = await deleteMediaByIds(ids, body.purge === true, { user });
      const bad = new Map(r.failed.map((f: { id: string; error: string }) => [f.id, f.error]));
      return { affected: r.removed, purge: body.purge === true, failed: r.failed, results: ids.map((id) => (bad.has(id) ? { id, ok: false, error: bad.get(id) } : { id, ok: true })) };
    }
    case "move": {
      const t = await loadTree();
      let albumId: string | null = null;
      if (body.album) {
        const a = t.byCode.get(String(body.album));
        const { allowed } = await visibleIds(user);
        if (!a || (allowed && !allowed.has(a.id))) throw E.badRequest("目标相册不存在", "album_not_found");
        if (a.readonly) throw E.forbidden("目标相册是只读挂载目录,不能移入文件");
        albumId = a.id;
      }
      const rows = await db.select().from(media).where(inArray(media.id, ids));
      // 逐项结果:某个文件搬失败不影响其它文件,调用方能看到具体原因
      const results: Array<{ id: string; ok: boolean; error?: string }> = [];
      for (const r of rows) {
        try {
          const set: Partial<typeof media.$inferInsert> = { albumId };
          assertWebdavMovable(r, albumId);
          if (r.storage === "ext" && albumId !== r.albumId) {
            const moved = await relocateExtFile(r, albumId);
            if (moved) {
              set.storageKey = moved.storageKey;
              set.filename = moved.filename;
            }
          } else if (r.storage === "local" && albumId !== r.albumId) {
            // 受管相册的文件也要真正搬到目标目录,否则目录与归属脱节(与 §2.6 同理)
            const moved = await relocateLocalFile(r, albumId);
            if (moved) {
              set.storageKey = moved.storageKey;
              set.filename = moved.filename;
            }
          }
          await db.update(media).set(set).where(eq(media.id, r.id));
          results.push({ id: r.id, ok: true });
        } catch (e) {
          results.push({ id: r.id, ok: false, error: String((e as Error)?.message ?? e) });
        }
      }
      invalidateAlbums();
      return { affected: results.filter((r) => r.ok).length, results };
    }
    case "reprocess":
      markForce(ids); // 用户手动重新处理:放宽像素 / 内存上限,独占处理一次(media/limits.ts)
      await db.update(media).set({ status: "pending", error: null, attempts: 0, processingStartedMs: null }).where(inArray(media.id, ids));
      ids.forEach((i) => enqueue(i, true));
      return { affected: ids.length, results: ids.map((id) => ({ id, ok: true })) };
    case "note":
    case "retention": {
      // 批量写同一备注 / 兼容播放缓存留存天数:逐项调用 updateMedia(与单个 PATCH 同一套校验),失败不影响其它文件
      const patch = body.action === "note" ? { note: body.note } : { compatRetentionDays: body.compatRetentionDays };
      if (body.action === "note" && typeof body.note !== "string") throw E.badRequest("note 必须是字符串");
      if (body.action === "retention" && body.compatRetentionDays === undefined) throw E.badRequest("缺少 compatRetentionDays(\"default\" | \"forever\" | 1~3650)");
      const results: Array<{ id: string; ok: boolean; error?: string }> = [];
      for (const id of ids) {
        try {
          await updateMedia(id, patch, user);
          results.push({ id, ok: true });
        } catch (e) {
          results.push({ id, ok: false, error: String((e as Error)?.message ?? e) });
        }
      }
      return { affected: results.filter((r) => r.ok).length, results };
    }
    default:
      throw E.badRequest("action 只能是 delete | move | reprocess | note | retention | count | ids");
  }
}

export interface ReprocessSummary {
  /** 本次重新入队的文件总数 */
  total: number;
  /** 其中此前因 [LIMIT] 超限失败、本次按放宽上限强制尝试的文件数 */
  limited: number;
  /** 其中此前因 [INTERRUPTED] 多次中断而停止重试的文件数 */
  interrupted: number;
}

/**
 * 「重新处理失败/待处理文件」:
 *  - 先读出失败原因再清空 error,否则无法区分哪些是 [LIMIT] 超限(它们要按放宽后的上限强制尝试一次)
 *  - 只对 [LIMIT] / [INTERRUPTED] 的文件标记 force:这两类是「保守策略挡住的正常文件」,值得放宽重试;
 *    普通失败(文件损坏、格式不支持)按常规流程重试即可,不应放宽安全阀
 *  - 强制重试的任务会在队列里独占启动(其他图片任务跑完才开始),装得进物理内存才真正解码,否则仍以 [LIMIT] 失败并说明需要多大内存
 */
export async function reprocessFailed(): Promise<ReprocessSummary> {
  const rows = await db.select({ id: media.id, status: media.status, error: media.error }).from(media).where(inArray(media.status, ["failed", "pending"]));
  const limited = rows.filter((r) => r.status === "failed" && String(r.error ?? "").startsWith("[LIMIT]")).map((r) => r.id);
  const interrupted = rows.filter((r) => r.status === "failed" && String(r.error ?? "").startsWith("[INTERRUPTED]")).map((r) => r.id);
  markForce([...limited, ...interrupted]);
  // 用户主动「重新处理」:清零中断计数,[INTERRUPTED] / [LIMIT] 的文件也给一次机会
  await db.update(media).set({ status: "pending", error: null, attempts: 0, processingStartedMs: null }).where(inArray(media.status, ["failed"]));
  // 强制重试的大图排在最后:普通文件先快速处理完,大图再独占内存逐张处理
  const forcedSet = new Set([...limited, ...interrupted]);
  rows.filter((r) => !forcedSet.has(r.id)).forEach((r) => enqueue(r.id));
  rows.filter((r) => forcedSet.has(r.id)).forEach((r) => enqueue(r.id));
  return { total: rows.length, limited: limited.length, interrupted: interrupted.length };
}
