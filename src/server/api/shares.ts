// SPDX-License-Identifier: MIT
import { audit } from "../audit";
import { config } from "../config";
import { serveMedia } from "../files";
import { RateLimited } from "../hd/guard";
import { requestHdToken, serveHd } from "../hd/service";
import { ApiError, E, intParam, json, ok, readJson } from "../http";
import { count, overLimit } from "../rate";
import { route, type Ctx } from "../router";
import { checkShareDownloadKey, shareUnlocked, unlockShare, countView, createShare, deleteShare, listShares, openShare, shareInfo, shareList, shareMedia, shareMediaDetail, updateShare } from "../shares";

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

async function open(ctx: Ctx, allowLocked = false) {
  const bad = `sharebad:${ctx.ip}`;
  if (overLimit(bad, config.keyRatePerMin)) throw E.tooMany("请求过于频繁,请稍后再试", 30);
  const s = await openShare(ctx.params.token);
  if (!s) {
    count(bad);
    throw E.notFound("分享链接无效或已失效");
  }
  if (!allowLocked && !shareUnlocked(s, ctx.req)) throw new ApiError(401, "share_password_required", "该分享需要访问口令");
  return s;
}

route("POST", "/share/:token/unlock", "public", async (ctx) => {
  const s = await open(ctx, true);
  const rk = `shareunlock:${ctx.ip}:${s.row.id}`;
  if (overLimit(rk, 10)) throw E.tooMany("口令尝试过于频繁,请稍后再试", 60);
  const cookie = await unlockShare(s, (await readJson(ctx.req)).password);
  if (!cookie) {
    count(rk);
    throw new ApiError(401, "share_password_wrong", "访问口令错误");
  }
  return ok({ unlocked: true }, { headers: { "set-cookie": cookie } });
});

/** 原图下载(A5):仅当分享开启了下载,且给出分享级密钥;留审计 */
route("GET", "/share/:token/m/:id/file", "public", async (ctx) => {
  const s = await open(ctx);
  // 未开启下载的分享与「不提供原文件」保持一致:404
  if (!s.row.allowDownload) throw E.notFound("文件不存在");
  const r = await shareMedia(s, ctx.params.id);
  if (!checkShareDownloadKey(s, ctx.q.get("key"))) {
    count(`sharebad:${ctx.ip}`);
    throw E.forbidden("下载密钥错误");
  }
  audit({ actor: null, ip: ctx.ip, action: "share.download", target: `${s.row.id}:${r.id}`, result: "ok", requestId: ctx.requestId });
  return serveMedia(ctx.req, r.id, "file", null, { shareOk: true, shareDownload: true });
});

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
    return await requestHdToken(ctx.req, r.id, null, ctx.ip, ctx.q.get("w"), true, s.row.id);
  } catch (e) {
    if (e instanceof RateLimited) return limited(e);
    throw e;
  }
});

route("GET", "/share/:token/m/:id/hd", "public", async (ctx) => {
  const s = await open(ctx);
  const r = await shareMedia(s, ctx.params.id);
  try {
    return await serveHd(ctx.req, r.id, null, ctx.ip, true, s.row.id);
  } catch (e) {
    if (e instanceof RateLimited) return limited(e);
    throw e;
  }
});
