// SPDX-License-Identifier: MIT
import fs from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { db } from "@/db";
import { users } from "@/db/schema";
import {
  bumpTokenVersion, can, checkLoginRate, checkUserRate, clearCookie, clearLoginFailures, recordLoginFailure, hashPassword, invalidateUserCache, issueSession, permsOf,
  sessionCookie, validatePasswordStrength, verifyCredentials, verifyPassword,
} from "../auth";
import { config, dirs } from "../config";
import { deviceCookie, forgetNewerDevices, identifyDevice, listDevices, removeDevice, renameDevice } from "../devices";
import { E, ok, readJson, str } from "../http";
import { parseUpload } from "../media/upload";
import { unreadCount } from "../notices";
import { route } from "../router";
import { bindSessionDevice, createSession, listSessions, revokeSession, unboundSince } from "../sessions";
import { getSite, patchSite, publicSite, setIcon } from "../settings";

/** 认证、站点公开配置、品牌图标、站点设置 */

/** 对外只输出白名单字段(不含 tokenVersion 等内部字段) */
function userView(u: { id: string; username: string; role: string } | null) {
  return u ? { id: u.id, username: u.username, role: u.role } : null;
}

route("POST", "/auth/login", "public", async (ctx) => {
  const body = await readJson(ctx.req);
  // 限流在 verifyCredentials 内部完成(IP + 用户名双维度),Basic 认证走同一条路径
  const user = await verifyCredentials(str(body.username, "username", { max: 64 }), str(body.password, "password", { max: 200 }), ctx.ip);
  if (!user) throw E.unauthorized("用户名或密码错误");
  // 必须在更新 lastLoginAt 之前识别设备(首次登录不告警靠它判断)
  const device = await identifyDevice(user, ctx.req, ctx.ip, { alert: true, requestId: ctx.requestId });
  await db.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, user.id));
  const sid = await createSession(user.id, ctx.req.headers.get("user-agent") ?? "", ctx.ip, device.deviceId);
  const { token, maxAge } = issueSession(user.id, user.tokenVersion, sid);
  return ok({ user: userView(user), perms: permsOf(user), token, expiresInSec: maxAge }, { headers: [["set-cookie", sessionCookie(token, maxAge)], ["set-cookie", deviceCookie(device.token)]] });
});

route("POST", "/auth/logout", "public", async (ctx) => {
  if (ctx.user?.sid) await revokeSession(ctx.user.id, ctx.user.sid);
  return ok(null, { headers: { "set-cookie": clearCookie() } });
});

/** 我的登录设备(S6) */
route("GET", "/auth/sessions", "user", async (ctx) => ({ sessions: await listSessions(ctx.user!.id, ctx.user!.sid) }));

route("DELETE", "/auth/sessions/:id", "user", async (ctx) => {
  if (!(await revokeSession(ctx.user!.id, ctx.params.id))) throw E.notFound("会话不存在");
  return { revoked: true };
});

/** 受信任设备(与 IP 无关的设备令牌) */
route("GET", "/auth/devices", "user", async (ctx) => ({ devices: await listDevices(ctx.user!.id, ctx.user!.sid) }));

route("PATCH", "/auth/devices/:id", "user", async (ctx) => {
  const body = await readJson(ctx.req);
  if (typeof body.name !== "string") throw E.badRequest("name 必须是字符串");
  if (!(await renameDevice(ctx.user!.id, ctx.params.id, body.name.trim()))) throw E.notFound("设备不存在");
  return { renamed: true };
});

route("DELETE", "/auth/devices/:id", "user", async (ctx) => {
  const r = await removeDevice(ctx.user!.id, ctx.params.id, ctx.user!.sid);
  if (r === "older") throw E.forbidden("不能移除当前设备,或比当前设备更早受信任的设备");
  if (!r) throw E.notFound("设备不存在");
  return { removed: true };
});

/** 退出所有设备:使该账户已签发的全部令牌(Cookie / Bearer / CLI)立即失效 */
route("POST", "/auth/logout-all", "user", async (ctx) => {
  await forgetNewerDevices(ctx.user!.id, ctx.user!.sid);
  await bumpTokenVersion(ctx.user!.id);
  return ok({ revoked: true }, { headers: { "set-cookie": clearCookie() } });
});

route("GET", "/auth/me", "public", async (ctx) => {
  const site = await getSite();
  const data = {
    user: userView(ctx.user),
    perms: permsOf(ctx.user),
    site: publicSite(site),
    features: { thumbConcurrency: config.thumbConcurrency, uploadChunkMb: config.uploadChunkMb },
    unread: await unreadCount(ctx.user),
  };
  // 升级前就已登录的浏览器:静默绑定设备(不告警),避免升级后被当成新设备
  if (ctx.user?.sid && !ctx.req.headers.get("authorization")) {
    const since = await unboundSince(ctx.user.sid);
    if (since) {
      const device = await identifyDevice(ctx.user, ctx.req, ctx.ip, { alert: false, since });
      await bindSessionDevice(ctx.user.sid, device.deviceId);
      return ok(data, { headers: { "set-cookie": deviceCookie(device.token) } });
    }
  }
  return data;
});

route("POST", "/auth/password", "user", async (ctx) => {
  const body = await readJson(ctx.req);
  const [row] = await db.select().from(users).where(eq(users.id, ctx.user!.id)).limit(1);
  if (row.source === "env") throw E.badRequest("环境变量管理员的密码由 ADMIN_PASSWORD 控制,请修改 .env 后重启");
  // 旧密码校验与登录共用失败限流,防止持有被盗会话的人在线爆破当前密码
  checkLoginRate(ctx.ip);
  checkUserRate(row.username);
  if (!(await verifyPassword(str(body.oldPassword, "oldPassword"), row.passwordHash))) {
    recordLoginFailure(ctx.ip, row.username);
    throw E.badRequest("原密码错误", "wrong_password");
  }
  clearLoginFailures(ctx.ip, row.username);
  const np = str(body.newPassword, "newPassword");
  validatePasswordStrength(np);
  await db.update(users).set({ passwordHash: await hashPassword(np) }).where(eq(users.id, row.id));
  // 改密码后让所有旧令牌失效,并取消比本机更新的设备的信任
  await forgetNewerDevices(row.id, ctx.user!.sid);
  await bumpTokenVersion(row.id);
  return { changed: true, reloginRequired: true };
});

/* ---------- 站点配置 / 图标 ---------- */

route("GET", "/site", "public", async () => publicSite(await getSite()));

export const DEFAULT_ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#e8946f"/><stop offset="1" stop-color="#c15f3c"/></linearGradient></defs><rect width="128" height="128" rx="30" fill="url(#g)"/><g fill="none" stroke="#fff" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"><rect x="26" y="40" width="76" height="52" rx="12"/><circle cx="64" cy="66" r="14"/><path d="M48 40l6-9h20l6 9"/></g></svg>`;

route("GET", "/branding/icon", "public", async () => {
  const site = await getSite();
  const headers: Record<string, string> = {
    "cache-control": "public, max-age=86400",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  };
  if (site.iconVersion > 0) {
    const buf = await fs.readFile(path.join(dirs.branding, "icon")).catch(() => null);
    if (buf) return new Response(new Uint8Array(buf), { headers: { ...headers, "content-type": site.iconMime || "image/png" } });
  }
  return new Response(DEFAULT_ICON, { headers: { ...headers, "content-type": "image/svg+xml" } });
});

route("POST", "/settings/icon", "settings", async (ctx) => {
  // 边收边截断:图标上限 2MB,不先写完整文件再检查
  const { files } = await parseUpload(ctx.req, 2 * 1024 * 1024);
  const f = files[0];
  if (!f) throw E.badRequest("缺少图标文件(multipart 字段名任意)");
  try {
    if (f.size > 2 * 1024 * 1024 || f.truncated) throw E.badRequest("图标不能超过 2MB");
    const head = (await fs.readFile(f.tmp)).subarray(0, 4096);
    const isSvg = /\.svg$/i.test(f.name) && /<svg[\s>]/i.test(head.toString("utf8"));
    let out: Buffer;
    let mime: string;
    if (isSvg) {
      out = await fs.readFile(f.tmp);
      mime = "image/svg+xml";
    } else {
      // 统一转 256x256 PNG,同时剥离任何内嵌脚本/元数据
      out = await sharp(f.tmp, { failOn: "none" }).resize(256, 256, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
      mime = "image/png";
    }
    await fs.mkdir(dirs.branding, { recursive: true });
    await fs.writeFile(path.join(dirs.branding, "icon"), out);
    const s = await setIcon(Date.now(), mime);
    return { iconUrl: publicSite(s).iconUrl };
  } catch (e) {
    if (e instanceof Error && e.name === "Error" && /Input|unsupported|Invalid/i.test(e.message)) throw E.badRequest("不支持的图片格式(请使用 PNG/JPG/WebP/SVG)");
    throw e;
  } finally {
    await Promise.all(files.map((x) => fs.unlink(x.tmp).catch(() => undefined)));
  }
});

route("DELETE", "/settings/icon", "settings", async () => {
  await fs.unlink(path.join(dirs.branding, "icon")).catch(() => undefined);
  const s = await setIcon(0, "");
  return { iconUrl: publicSite(s).iconUrl };
});

route("GET", "/settings", "settings", async () => getSite());

route("PUT", "/settings", "settings", async (ctx) => {
  const s = await patchSite(await readJson(ctx.req));
  return { ...s, can: can(ctx.user, "settings") };
});
