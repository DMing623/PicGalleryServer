// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import { visibleIds } from "../albums";
import { createFolder, deleteFolder, favState, listFolders, removeFavorite, removeFavorites, renameFolder, setFavorite } from "../favorites";
import { E, intParam, readJson } from "../http";
import { getVisible, listFavoriteMedia } from "../media/service";
import { route } from "../router";

/**
 * 收藏夹接口(全部需要登录,数据按用户隔离:每个用户只能读写自己的分类与收藏)。
 * 收藏只记录「用户 → 媒体 (→ 分类)」的指向,不复制也不移动源文件。
 */

/** 分类列表 + 各分类数量 + 全部/未分类数量 */
route("GET", "/favorites/folders", "user", async (ctx) => {
  const { allowed } = await visibleIds(ctx.user);
  return listFolders(ctx.user!, allowed);
});

route("POST", "/favorites/folders", "user", async (ctx) => {
  const b = await readJson(ctx.req);
  return createFolder(ctx.user!, b.name);
});

route("PATCH", "/favorites/folders/:id", "user", async (ctx) => {
  const b = await readJson(ctx.req);
  await renameFolder(ctx.user!, ctx.params.id, b.name);
  return { id: ctx.params.id, name: String(b.name).trim() };
});

/** 删除分类:只删标识,文件不受影响;不在其它分类里的收藏退回「未分类」 */
route("DELETE", "/favorites/folders/:id", "user", async (ctx) => deleteFolder(ctx.user!, ctx.params.id));

/** 收藏列表(图库「收藏夹」视图):folder=all|_none|<分类id>,支持 kind/q/order/cursor/limit */
route("GET", "/favorites/media", "user", async (ctx) =>
  listFavoriteMedia({
    user: ctx.user!,
    folder: ctx.q.get("folder"),
    kind: ctx.q.get("kind"),
    q: ctx.q.get("q"),
    order: ctx.q.get("order") === "asc" ? "asc" : "desc",
    sort: ctx.q.get("sort") === "size" ? "size" : "time",
    cursor: ctx.q.get("cursor"),
    limit: intParam(ctx.q.get("limit"), 60, 1, 200),
  }),
);

/** 批量取消收藏:{ids[1..2000]} */
route("POST", "/favorites/remove", "user", async (ctx) => {
  const b = await readJson(ctx.req);
  const ids = Array.isArray(b.ids) ? b.ids.map(String).slice(0, 2000) : [];
  if (!ids.length) throw E.badRequest("缺少 ids");
  return { removed: await removeFavorites(ctx.user!, ids) };
});

/** 某个媒体的收藏状态:{fav, folders[]} */
route("GET", "/favorites/item/:mediaId", "user", async (ctx) => favState(ctx.user!.id, ctx.params.mediaId));

/** 收藏 / 修改归类:body {folders?: string[]}(缺省保持原归类;[] = 未分类);媒体必须对当前用户可见 */
route("PUT", "/favorites/item/:mediaId", "user", async (ctx) => {
  await getVisible(ctx.params.mediaId, ctx.user);
  const b = await readJson(ctx.req);
  if (b.folders !== undefined && !Array.isArray(b.folders)) throw E.badRequest("folders 必须是数组");
  return setFavorite(ctx.user!, ctx.params.mediaId, b.folders as string[] | undefined);
});

route("DELETE", "/favorites/item/:mediaId", "user", async (ctx) => {
  await removeFavorite(ctx.user!, ctx.params.mediaId);
  return { fav: false };
});
