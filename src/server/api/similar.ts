// SPDX-License-Identifier: MIT
import { E, intParam } from "../http";
import { getVisible, visibleMediaByIds } from "../media/service";
import { can } from "../auth";
import { hit } from "../rate";
import { clientIp, route } from "../router";
import { rankSimilar } from "../similar";

/**
 * 找相似(感知哈希,见 server/similar 与 project.md §6.19)。与文件详情同样的可见范围:能看到这张图就能找它的相似图,
 * 结果只包含当前身份可见的图片。公开接口(游客可用),按 IP / 用户限流。
 */
route("GET", "/media/:id/similar", "public", async (ctx) => {
  hit(`similar:${ctx.user?.id ?? clientIp(ctx.req)}`, 60, "相似搜索过于频繁,请稍后再试");
  const row = await getVisible(ctx.params.id, ctx.user);
  if (row.kind !== "image") throw E.badRequest("只有图片支持「找相似」");
  const size = intParam(ctx.q.get("size"), 24, 6, 60);
  const { ranked, state } = await rankSimilar(row.id);
  // 先按可见性过滤整份排名(≤200 个 id),再分页:总数与页码都是用户真正能看到的
  const rows = await visibleMediaByIds(ctx.user, ranked.map((r) => r.id));
  const by = new Map(ranked.map((r) => [r.id, r]));
  const total = rows.length;
  const pages = Math.max(1, Math.ceil(total / size));
  const page = Math.min(pages, intParam(ctx.q.get("page"), 1, 1, 100000));
  const items = rows.slice((page - 1) * size, page * size).map((m) => {
    const r = by.get(m.id)!;
    return { ...m, distance: r.dist, similarity: Math.round((1 - r.dist / r.bits) * 100) };
  });
  // 索引进度/图片总数是全库口径(含私有相册):只对能浏览私有相册的账户返回,游客一律置 0,避免探测实例规模
  const safeState = can(ctx.user, "browse.private") ? state : { ...state, indexed: 0, total: 0 };
  return { items, total, page, pages, size, state: safeState };
});
