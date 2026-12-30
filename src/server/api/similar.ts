// SPDX-License-Identifier: MIT
import fs from "node:fs/promises";
import { resolveAlbum } from "../albums";
import { E, intParam } from "../http";
import { parseUpload } from "../media/upload";
import { getVisible, visibleMediaByIds } from "../media/service";
import { can } from "../auth";
import { hit } from "../rate";
import { clientIp, route } from "../router";
import { rebuildSimilarIndex, findDuplicates, rankSimilar, rankUploaded } from "../similar";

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

/** 以图搜图(A6):multipart 临时图,不落库 */
route("POST", "/similar/by-upload", "user", async (ctx) => {
  hit(`similar:${ctx.user!.id}`, 60, "相似搜索过于频繁,请稍后再试");
  const { files } = await parseUpload(ctx.req, 40 * 1024 * 1024);
  try {
    if (!files.length) throw E.badRequest("缺少图片文件");
    const ranked = await rankUploaded(files[0].tmp);
    const rows = await visibleMediaByIds(ctx.user, ranked.map((r) => r.id));
    const by = new Map(ranked.map((r) => [r.id, r]));
    return { items: rows.slice(0, 60).map((m) => ({ ...m, similarity: Math.round((1 - by.get(m.id)!.dist / by.get(m.id)!.bits) * 100) })) };
  } finally {
    await Promise.all(files.map((f) => fs.unlink(f.tmp).catch(() => undefined)));
  }
});

/** 库内查重与去重建议(A6):每组第一项为建议保留(分辨率最高、体积最大) */
route("GET", "/similar/duplicates", "user", async (ctx) => {
  hit(`dupes:${ctx.user!.id}`, 6, "查重过于频繁,请稍后再试");
  const code = ctx.q.get("album");
  const albumId = code ? (await resolveAlbum(code, ctx.user)).album.id : null;
  const r = await findDuplicates(albumId);
  const visible = new Map((await visibleMediaByIds(ctx.user, r.groups.flat())).map((m) => [m.id, m]));
  const groups = r.groups
    .map((g) => g.flatMap((id) => visible.get(id) ?? []).sort((a, b) => (b.width ?? 0) * (b.height ?? 0) - (a.width ?? 0) * (a.height ?? 0) || b.size - a.size))
    .filter((g) => g.length > 1)
    .map((items) => ({ keep: items[0].id, items }));
  return { groups, compared: r.compared, truncated: r.truncated };
});

route("POST", "/similar/rebuild", "status", async () => rebuildSimilarIndex());
