// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import { config } from "../config";
import { serveMedia } from "../files";
import { RateLimited } from "../hd/guard";
import { requestHdToken, serveHd } from "../hd/service";
import { E, intParam, json, readJson } from "../http";
import { count, overLimit } from "../rate";
import { route, type Ctx } from "../router";
import { countView, createShare, deleteShare, listShares, openShare, shareInfo, shareList, shareMedia, shareMediaDetail, updateShare } from "../shares";

/**
 * 在线分享(见 server/shares.ts)
 * 管理(需 share 权限):
 *   POST   /online-shares            {kind:"album"|"media", target:<相册code|文件id>, hours}  创建(必须带有效期)
 *   GET    /online-shares?kind=&target=  列表(admin 看全部,其余只看自己创建的)
 *   PATCH  /online-shares/:id        {hours}  从现在起重新计时
 *   DELETE /online-shares/:id        撤销
 * 公开(凭令牌,不受入口门禁限制;无效 / 过期统一 404,按 IP 对无效令牌限流):
 *   GET /share/:token[?a=<子相册code>&count=1]     分享信息(相册:当前相册、子相册、面包屑[仅分享范围内];文件:详情)
 *   GET /share/:token/media?a=&offset=&limit=      相册分享的文件列表(当前相册自身)
 *   GET /share/:token/m/:id                        文件详情(无 EXIF / 备注 / 路径)
 *   GET /share/:token/m/:id/thumb|preview          缩略图 / 预览图
 *   GET /share/:token/m/:id/hd-token | hd          高清预览(带水印,与 /media/:id/hd 同一套限流与缓存)
 *   GET /share/:token/m/:id/stream                 视频播放(沿用播放令牌 t=)
 */

route("POST", "/online-shares", "share", async (ctx) => createShare(ctx.user!, ctx.req, await readJson(ctx.req)));
route("GET", "/online-shares", "share", async (ctx) => ({ shares: await listShares(ctx.user!, ctx.req, { kind: ctx.q.get("kind"), target: ctx.q.get("target") }) }));
route("PATCH", "/online-shares/:id", "share", async (ctx) => updateShare(ctx.user!, ctx.req, ctx.params.id, await readJson(ctx.req)));
route("DELETE", "/online-shares/:id", "share", async (ctx) => deleteShare(ctx.user!, ctx.params.id));

async function open(ctx: Ctx) {
  const bad = `sharebad:${ctx.ip}`;
  if (overLimit(bad, config.keyRatePerMin)) throw E.tooMany("请求过于频繁,请稍后再试", 30);
  const s = await openShare(ctx.params.token);
  if (!s) {
    count(bad);
    throw E.notFound("分享链接无效或已失效");
  }
  return s;
}

route("GET", "/share/:token", "public", async (ctx) => {
  const s = await open(ctx);
  const info = await shareInfo(s, ctx.q.get("a"));
  if (ctx.q.get("count") === "1") void countView(s.row.id);
  return info;
});

route("GET", "/share/:token/media", "public", async (ctx) => {
  const s = await open(ctx);
  return shareList(s, ctx.q.get("a"), intParam(ctx.q.get("offset"), 0, 0, 1_000_000), intParam(ctx.q.get("limit"), 80, 1, 200));
});

route("GET", "/share/:token/m/:id", "public", async (ctx) => {
  const s = await open(ctx);
  return shareMediaDetail(s.row.token, await shareMedia(s, ctx.params.id));
});

for (const v of ["thumb", "preview"] as const) {
  route("GET", `/share/:token/m/:id/${v}`, "public", async (ctx) => {
    const s = await open(ctx);
    const r = await shareMedia(s, ctx.params.id);
    return serveMedia(ctx.req, r.id, v, null, { shareOk: true });
  });
}

route("GET", "/share/:token/m/:id/stream", "public", async (ctx) => {
  const s = await open(ctx);
  const r = await shareMedia(s, ctx.params.id);
  return serveMedia(ctx.req, r.id, "stream", null, { shareOk: true });
});

function limited(e: RateLimited): Response {
  return json(
    { ok: false, error: { code: "too_many_requests", message: e.message } },
    { status: 429, headers: { "retry-after": String(e.retryAfter), "cache-control": "private, no-store" } },
  );
}

route("GET", "/share/:token/m/:id/hd-token", "public", async (ctx) => {
  const s = await open(ctx);
  const r = await shareMedia(s, ctx.params.id);
  try {
    return await requestHdToken(ctx.req, r.id, null, ctx.ip, ctx.q.get("w"), true);
  } catch (e) {
    if (e instanceof RateLimited) return limited(e);
    throw e;
  }
});

route("GET", "/share/:token/m/:id/hd", "public", async (ctx) => {
  const s = await open(ctx);
  const r = await shareMedia(s, ctx.params.id);
  try {
    return await serveHd(ctx.req, r.id, null, ctx.ip, true);
  } catch (e) {
    if (e instanceof RateLimited) return limited(e);
    throw e;
  }
});
