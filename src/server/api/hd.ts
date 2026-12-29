// SPDX-License-Identifier: MIT
import { db } from "@/db";
import { users } from "@/db/schema";
import { json } from "../http";
import { asyncCache } from "../async-cache";
import { RateLimited, recentSecurityEvents } from "../hd/guard";
import { originalInfo, serveOriginalFile, serveOriginalTile } from "../hd/original";
import { requestHdToken, serveHd } from "../hd/service";
import { userMarkCode } from "../hd/watermark";
import { route } from "../router";

/**
 * 高清预览接口(与原图下载 /f/:id、?key= 完全分离):
 *   GET /media/:id/hd-token?w=   申请 90 秒短期令牌(绑定媒体 id + 范围 + 用户)
 *   GET /media/:id/hd?t=&w=      凭令牌取得带水印的高清 WebP(每次请求都重新校验访问权限)
 *   GET /security/events         最近的安全事件(需 status 权限)
 *   GET /security/watermark?code=U-XXXXXX   反查动态水印对应的用户(需 users 权限)
 */

function limited(e: RateLimited): Response {
  return json(
    { ok: false, error: { code: "too_many_requests", message: e.message } },
    { status: 429, headers: { "retry-after": String(e.retryAfter), "cache-control": "private, no-store" } },
  );
}

route("GET", "/media/:id/hd-token", "public", async (ctx) => {
  try {
    return await requestHdToken(ctx.req, ctx.params.id, ctx.user, ctx.ip, ctx.q.get("w"));
  } catch (e) {
    if (e instanceof RateLimited) return limited(e);
    throw e;
  }
});

route("GET", "/media/:id/hd", "public", async (ctx) => {
  try {
    return await serveHd(ctx.req, ctx.params.id, ctx.user, ctx.ip);
  } catch (e) {
    if (e instanceof RateLimited) return limited(e);
    throw e;
  }
});

route("GET", "/security/events", "status", async (ctx) => ({ events: recentSecurityEvents(Math.min(300, Number(ctx.q.get("limit")) || 100)) }));

/** 水印短码 → 用户 的反查表,缓存 30s:避免每次反查都全表载入 users 并逐个计算短码(用户量大时的 CPU 放大) */
const markIndex = asyncCache(30_000, async () => {
  const rows = await db.select({ id: users.id, username: users.username, role: users.role }).from(users);
  const m = new Map<string, Array<{ id: string; username: string; role: string }>>();
  for (const u of rows) {
    const c = userMarkCode(u.id);
    const list = m.get(c);
    if (list) list.push(u);
    else m.set(c, [u]);
  }
  return m;
});

route("GET", "/security/watermark", "users", async (ctx) => {
  const code = (ctx.q.get("code") ?? "").trim().toUpperCase();
  return { matches: (await markIndex.get()).get(code) ?? [] };
});

/**
 * 原图原画预览(仅管理员,perm `original.view` 为 adminOnly;handler 内 requireOriginalView 再判一次,双保险)。
 * 与 HD 不同:不使用令牌(每次请求都按登录称号判定),不加水印,不接受下载密钥。
 */
route("GET", "/media/:id/original-info", "original.view", async (ctx) => originalInfo(ctx.params.id, ctx.user, ctx.ip, ctx.q.get("retry") === "1"));
route("GET", "/media/:id/original-tile", "original.view", async (ctx) => serveOriginalTile(ctx.params.id, ctx.user, ctx.q));
route("GET", "/media/:id/original-file", "original.view", async (ctx) => serveOriginalFile(ctx.params.id, ctx.user));
