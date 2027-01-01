// SPDX-License-Identifier: MIT
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { db } from "@/db";
import { media, shares } from "@/db/schema";
import { albumDtos, breadcrumbs, descendants, loadTree, resolveAlbum, type AlbumRow } from "./albums";
import { hashPassword, issueStreamToken, signToken, verifyPassword, verifyToken, type AuthUser } from "./auth";
import { config } from "./config";
import { iconTag } from "./default-icon";
import { E } from "./http";
import { baseUrl, getVisible } from "./media/service";
import { randomId } from "./media/types";
import { getSite } from "./settings";

/**
 * 在线分享(浏览分享):给相册 / 单个文件生成随机链接 /v/<token>,持链接者无需登录、无需通过入口即可只读浏览。
 *  - 相册分享:该相册 + 其全部子相册(只读;不含原文件、不含 EXIF 元数据与备注);
 *  - 文件分享:仅该文件的高清预览(带游客水印的 HD);视频给播放器(沿用播放令牌);
 *  - 链接必有过期时间(5 分钟 ~ 1 年),到期即 404;创建者 / 管理员可随时改期限或撤销;
 *  - 授权只在 /api/v1/share/:token/** 内完成:每个请求先确认目标仍在分享范围内,再以「已授权」身份复用现有输出逻辑。
 */

export const MIN_SHARE_MIN = 5;
export const MAX_SHARE_MIN = 365 * 24 * 60;
const TOKEN_RE = /^[A-Za-z0-9_-]{20,64}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

type ShareRow = typeof shares.$inferSelect;

export function minutesOf(hours: unknown): number {
  const h = Number(hours);
  const m = Math.round(h * 60);
  if (!Number.isFinite(h) || m < MIN_SHARE_MIN || m > MAX_SHARE_MIN) throw E.badRequest("有效期需在 5 分钟 ~ 365 天之间(必须设置失效时长)");
  return m;
}

const isAdmin = (u: AuthUser) => u.role === "admin";

/* ---------- 管理(需要 share 权限) ---------- */

export async function createShare(user: AuthUser, req: Request, body: { kind?: unknown; target?: unknown; hours?: unknown; password?: unknown; only?: unknown; allowDownload?: unknown }) {
  const password = body.password === undefined || body.password === null || body.password === "" ? null : body.password;
  if (password !== null && !(typeof password === "string" && password.length >= 4 && password.length <= 32)) throw E.badRequest("访问口令应为 4~32 位");
  const only = body.only === undefined || body.only === null || body.only === "" ? null : body.only;
  if (only !== null && only !== "image" && only !== "video") throw E.badRequest("only 只能是 image 或 video");
  const allowDownload = body.allowDownload === true;
  const downloadKey = allowDownload ? randomBytes(18).toString("base64url") : null;
  const kind = body.kind;
  const target = typeof body.target === "string" ? body.target : "";
  if ((kind !== "album" && kind !== "media") || !target) throw E.badRequest("需要 kind(album|media)与 target");
  const minutes = minutesOf(body.hours);
  let albumId: string | null = null;
  let mediaId: string | null = null;
  let title = "";
  if (kind === "album") {
    if (target === "_unsorted") throw E.badRequest("未归类收件箱不能分享");
    const { album } = await resolveAlbum(target, user); // 创建者本人必须能看到它
    albumId = album.id;
    title = album.name;
  } else {
    const row = await getVisible(target, user);
    if (row.status !== "ready") throw E.badRequest("文件尚未处理完成,暂时不能分享");
    mediaId = row.id;
    title = row.filename;
  }
  await purgeExpiredShares();
  const row = {
    id: randomId(12),
    token: randomBytes(24).toString("base64url"),
    kind,
    albumId,
    mediaId,
    title: title.slice(0, 200),
    createdBy: user.id,
    createdByName: user.username,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + minutes * 60_000),
    views: 0,
    lastViewAt: null,
    passwordHash: password ? await hashPassword(password) : null,
    only,
    allowDownload,
    downloadKeyHash: downloadKey ? sha(downloadKey) : null,
  } satisfies ShareRow;
  await db.insert(shares).values(row);
  // 分享级下载密钥只在创建时返回一次(与全局密钥独立,撤销分享即失效)
  return { ...shareDto(row, req, await loadTree()), ...(downloadKey ? { downloadKey } : {}) };
}

const sha = (v: string) => createHash("sha256").update(v).digest("hex");

export function checkShareDownloadKey(s: OpenShare, key: string | null): boolean {
  if (!s.row.allowDownload || !s.row.downloadKeyHash || !key || key.length > 200) return false;
  return timingSafeEqual(Buffer.from(sha(key)), Buffer.from(s.row.downloadKeyHash));
}

const shareCookieName = (s: OpenShare) => `pgs_share_${s.row.id}`;

/** 口令分享:是否已解锁(Cookie 绑定口令哈希,改分享即失效) */
export function shareUnlocked(s: OpenShare, req: Request): boolean {
  if (!s.row.passwordHash) return true;
  const name = `${shareCookieName(s)}=`;
  const raw = (req.headers.get("cookie") ?? "").split(";").map((x) => x.trim()).find((x) => x.startsWith(name))?.slice(name.length);
  const p = raw ? verifyToken<{ k?: string; s?: string; p?: string }>(raw) : null;
  return !!p && p.k === "sh" && p.s === s.row.id && p.p === sha(s.row.passwordHash).slice(0, 16);
}

/** 校验口令,成功返回短期 Cookie(口令不进 URL) */
export async function unlockShare(s: OpenShare, password: unknown): Promise<string | null> {
  if (!s.row.passwordHash) return null;
  if (typeof password !== "string" || password.length > 32 || !(await verifyPassword(password, s.row.passwordHash))) return null;
  const maxAge = Math.max(60, Math.min(12 * 3600, Math.floor((new Date(s.row.expiresAt).getTime() - Date.now()) / 1000)));
  const token = signToken({ k: "sh", s: s.row.id, p: sha(s.row.passwordHash).slice(0, 16), exp: Math.floor(Date.now() / 1000) + maxAge });
  return `${shareCookieName(s)}=${token}; Path=/api/v1/share/${s.row.token}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${config.cookieSecure ? "; Secure" : ""}`;
}

async function shareDtoList(rows: ShareRow[], req: Request) {
  const t = await loadTree();
  const ids = rows.map((r) => r.mediaId).filter((x): x is string => !!x);
  const names = new Map<string, string>();
  if (ids.length) {
    const found = await db.select({ id: media.id, filename: media.filename, missingAt: media.missingAt }).from(media).where(inArray(media.id, ids));
    for (const f of found) if (!f.missingAt) names.set(f.id, f.filename);
  }
  return rows.map((r) => shareDto(r, req, t, names));
}

function shareDto(r: ShareRow, req: Request, t: Awaited<ReturnType<typeof loadTree>>, names?: Map<string, string>) {
  const album = r.albumId ? t.byId.get(r.albumId) : undefined;
  const alive = r.kind === "album" ? !!album : names ? names.has(r.mediaId ?? "") : true;
  const exp = new Date(r.expiresAt).getTime();
  return {
    id: r.id,
    kind: r.kind as "album" | "media",
    target: r.kind === "album" ? album?.code ?? null : r.mediaId,
    title: (r.kind === "album" ? album?.name : r.mediaId ? names?.get(r.mediaId) : undefined) ?? r.title,
    token: r.token,
    url: `${baseUrl(req)}/v/${r.token}`,
    createdAt: r.createdAt,
    createdByName: r.createdByName,
    expiresAt: r.expiresAt,
    expired: exp <= Date.now(),
    views: r.views,
    lastViewAt: r.lastViewAt,
    targetMissing: !alive,
    hasPassword: !!r.passwordHash,
    only: r.only,
    allowDownload: r.allowDownload,
  };
}

export async function listShares(user: AuthUser, req: Request, filter: { kind?: string | null; target?: string | null }) {
  const conds = [];
  if (!isAdmin(user)) conds.push(eq(shares.createdBy, user.id));
  if (filter.kind === "album" || filter.kind === "media") conds.push(eq(shares.kind, filter.kind));
  if (filter.target) {
    if (filter.kind === "media") conds.push(eq(shares.mediaId, filter.target));
    else {
      const a = (await loadTree()).byCode.get(filter.target);
      if (!a) return [];
      conds.push(eq(shares.albumId, a.id));
    }
  }
  const rows = await db.select().from(shares).where(conds.length ? and(...conds) : undefined).orderBy(desc(shares.createdAt)).limit(500);
  return shareDtoList(rows, req);
}

async function ownedShare(user: AuthUser, id: string): Promise<ShareRow> {
  const [row] = await db.select().from(shares).where(eq(shares.id, id)).limit(1);
  if (!row || (!isAdmin(user) && row.createdBy !== user.id)) throw E.notFound("分享不存在");
  return row;
}

export async function updateShare(user: AuthUser, req: Request, id: string, body: { hours?: unknown }) {
  const row = await ownedShare(user, id);
  const minutes = minutesOf(body.hours);
  const expiresAt = new Date(Date.now() + minutes * 60_000);
  await db.update(shares).set({ expiresAt }).where(eq(shares.id, id));
  return (await shareDtoList([{ ...row, expiresAt }], req))[0];
}

export async function deleteShare(user: AuthUser, id: string) {
  await ownedShare(user, id);
  await db.delete(shares).where(eq(shares.id, id));
  return { deleted: true };
}

/** 过期 3 天后彻底清除记录(此前保留为「已过期」,管理列表可见) */
export async function purgeExpiredShares(): Promise<void> {
  await db.delete(shares).where(lt(shares.expiresAt, new Date(Date.now() - 3 * 86_400_000))).catch(() => undefined);
}

/* ---------- 公开访问(凭令牌) ---------- */

export interface OpenShare {
  row: ShareRow;
  tree: Awaited<ReturnType<typeof loadTree>>;
  root: AlbumRow | null;
  /** 相册分享的范围:根相册及其「公开」的子孙相册 id(私密相册及其整棵子树不在范围内) */
  ids: Set<string>;
}

/**
 * 相册分享的可见范围:从根相册出发向下遍历,只进入 visibility=public 的子相册;
 * 私密子相册连同它的整棵子树都不分享给游客(根相册是创建者明确选择的分享目标,本身不受此限)。
 */
export function sharedAlbumIds(tree: Awaited<ReturnType<typeof loadTree>>, rootId: string): Set<string> {
  const out = new Set<string>([rootId]);
  const stack = [rootId];
  while (stack.length) {
    const cur = stack.pop()!;
    for (const c of tree.children.get(cur) ?? []) {
      if (c.visibility !== "public" || out.has(c.id)) continue;
      out.add(c.id);
      stack.push(c.id);
    }
  }
  return out;
}

/** 解析令牌;无效 / 已过期 / 目标已不存在 → null(调用方统一返回 404) */
export async function openShare(token: string): Promise<OpenShare | null> {
  if (!TOKEN_RE.test(token)) return null;
  const [row] = await db.select().from(shares).where(eq(shares.token, token)).limit(1);
  if (!row || new Date(row.expiresAt).getTime() <= Date.now()) return null;
  const tree = await loadTree();
  if (row.kind === "album") {
    const root = row.albumId ? tree.byId.get(row.albumId) : undefined;
    if (!root) return null;
    return { row, tree, root, ids: sharedAlbumIds(tree, root.id) };
  }
  return { row, tree, root: null, ids: new Set() };
}

export async function countView(id: string) {
  await db.update(shares).set({ views: sql`${shares.views} + 1`, lastViewAt: new Date() }).where(eq(shares.id, id)).catch(() => undefined);
}

const MEDIA_COLS = {
  id: media.id, albumId: media.albumId, kind: media.kind, filename: media.filename, mime: media.mime, size: media.size,
  width: media.width, height: media.height, duration: media.duration, takenAt: media.takenAt, sortAt: media.sortAt,
  status: media.status, color: media.color, missingAt: media.missingAt,
};

/** 取分享范围内的文件;范围外 / 不存在 / 未就绪 一律 404 */
export async function shareMedia(s: OpenShare, id: string) {
  if (!ID_RE.test(id)) throw E.notFound("文件不存在");
  if (s.row.kind === "media" && s.row.mediaId !== id) throw E.notFound("文件不存在");
  const [row] = await db.select(MEDIA_COLS).from(media).where(eq(media.id, id)).limit(1);
  if (!row || row.missingAt || row.status !== "ready") throw E.notFound("文件不存在");
  if (s.row.kind === "album" && !(row.albumId && s.ids.has(row.albumId))) throw E.notFound("文件不存在");
  if (s.row.only && row.kind !== s.row.only) throw E.notFound("文件不存在");
  return row;
}

const urls = (token: string, id: string) => ({
  thumbUrl: `/api/v1/share/${token}/m/${id}/thumb`,
  previewUrl: `/api/v1/share/${token}/m/${id}/preview`,
});

type MRow = Awaited<ReturnType<typeof shareMedia>>;
function dto(token: string, r: MRow) {
  return { id: r.id, kind: r.kind, filename: r.filename, width: r.width, height: r.height, duration: r.duration, takenAt: r.takenAt, color: r.color, ...urls(token, r.id) };
}

export function shareMediaDetail(token: string, r: MRow) {
  return {
    ...dto(token, r),
    mime: r.mime,
    size: r.size,
    streamUrl: r.kind === "video" ? `/api/v1/share/${token}/m/${r.id}/stream?t=${issueStreamToken(r.id)}` : null,
  };
}

function currentAlbum(s: OpenShare, code: string | null): AlbumRow {
  if (!code) return s.root!;
  const a = s.tree.byCode.get(code);
  if (!a || !s.ids.has(a.id)) throw E.notFound("相册不存在");
  return a;
}

export async function shareInfo(s: OpenShare, code: string | null) {
  const site = await getSite();
  const base = { siteName: site.siteName, iconUrl: `/api/v1/branding/icon?v=${iconTag(site.iconVersion)}`, expiresAt: s.row.expiresAt, kind: s.row.kind as "album" | "media", allowDownload: s.row.allowDownload, only: s.row.only };
  const token = s.row.token;
  if (s.row.kind === "media") {
    const r = await shareMedia(s, s.row.mediaId ?? "");
    return { ...base, title: r.filename, item: shareMediaDetail(token, r) };
  }
  const cur = currentAlbum(s, code);
  const allKids = s.tree.children.get(cur.id) ?? [];
  const kids = allKids.filter((c) => s.ids.has(c.id));
  // 统计与封面一律只按「分享范围」(s.ids)计算,隐藏相册里的文件数 / 封面不会泄露给游客
  const [self] = await albumDtos([cur], s.tree, null, s.ids);
  const kidDtos = await albumDtos(kids, s.tree, null, s.ids);
  // 当前相册以下被排除(私密)的相册总数,含隐藏相册自身的全部子孙
  let hiddenTotal = 0;
  const walk = [cur.id];
  while (walk.length) {
    for (const c of s.tree.children.get(walk.pop()!) ?? []) {
      if (s.ids.has(c.id)) walk.push(c.id);
      else hiddenTotal += descendants(s.tree, c.id).length;
    }
  }
  const crumbs = breadcrumbs(s.tree, cur);
  const from = crumbs.findIndex((c) => c.code === s.root!.code);
  return {
    ...base,
    title: s.root!.name,
    album: {
      code: cur.code,
      name: cur.name,
      description: cur.description,
      isRoot: cur.id === s.root!.id,
      mediaCount: self.counts.media,
      /** 当前相册的直接子相册总数(含隐藏的),名称旁提示「N 个文件,M 个子相册(其中 K 个隐藏相册未分享)」 */
      childCount: allKids.length,
      /** 其中被隐藏(私密、不分享给游客)的直接子相册数;只给数量,不给名称 / code / 内容 */
      hiddenChildCount: allKids.length - kids.length,
      /** 当前相册以下全部被隐藏的相册数(含更深层) */
      hiddenTotal,
      crumbs: crumbs.slice(Math.max(0, from)),
      children: kidDtos.map((k) => ({
        code: k.code, name: k.name, description: k.description, mediaTotal: k.counts.mediaTotal,
        coverUrl: k.coverId ? `/api/v1/share/${token}/m/${k.coverId}/thumb` : null,
      })),
    },
  };
}

export async function shareList(s: OpenShare, code: string | null, offset: number, limit: number) {
  if (s.row.kind !== "album") throw E.notFound("资源不存在");
  const cur = currentAlbum(s, code);
  const lim = Math.min(200, Math.max(1, limit));
  const rows = await db
    .select(MEDIA_COLS)
    .from(media)
    .where(and(eq(media.albumId, cur.id), isNull(media.missingAt), eq(media.status, "ready"), s.row.only ? eq(media.kind, s.row.only) : undefined))
    .orderBy(desc(media.sortAt), desc(media.id))
    .limit(lim + 1)
    .offset(Math.max(0, offset));
  const more = rows.length > lim;
  return { items: (more ? rows.slice(0, lim) : rows).map((r) => dto(s.row.token, r)), next: more ? offset + lim : null };
}
