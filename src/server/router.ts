// SPDX-License-Identifier: MIT
import { createHash, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { AUDITED, audit, type AuditSpec } from "./audit";
import { authenticate, can, renewCookie, type AuthUser, type Perm } from "./auth";
import { config } from "./config";
import { gateBlocks, gateDenied, isGateExempt } from "./gate";
import { ApiError, E, fail, hasNul, ok } from "./http";
import { requestContext } from "./log";
import { ensureReady } from "./ready";

/** 极简路由器:method + 路径模板 + 访问级别。所有 /api/v1 路由在 src/server/api/* 中注册。 */

export type Access = "public" | "user" | Perm;

export interface Ctx {
  req: Request;
  url: URL;
  q: URLSearchParams;
  params: Record<string, string>;
  /** 当前用户,游客为 null */
  user: AuthUser | null;
  ip: string;
  /** 请求 id,便于串联日志与错误响应 */
  requestId: string;
}

type Handler = (ctx: Ctx) => unknown | Promise<unknown>;

interface Route {
  method: string;
  segs: string[];
  access: Access;
  handler: Handler;
  /** 命中 audit.ts 的 AUDITED 表时为对应规格 */
  audit?: AuditSpec;
}

const routes: Route[] = [];

export function route(method: string, pattern: string, access: Access, handler: Handler) {
  routes.push({ method, segs: pattern.split("/").filter(Boolean), access, handler, audit: AUDITED[`${method} ${pattern}`] });
}

function match(segs: string[], parts: string[]): Record<string, string> | null {
  if (segs.length !== parts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < segs.length; i++) {
    if (segs[i].startsWith(":")) {
      try {
        params[segs[i].slice(1)] = decodeURIComponent(parts[i]);
      } catch {
        // 非法的 % 转义:返回 400 而不是 500(issue §3.1)
        throw E.badRequest("路径参数编码无效");
      }
    } else if (segs[i] !== parts[i]) return null;
  }
  return params;
}

/**
 * 客户端 IP。
 *  - TRUST_PROXY=0(默认):只信任反代「覆盖写入」且格式合法的 X-Real-IP;**绝不读**客户端可伪造的 X-Forwarded-For;
 *  - TRUST_PROXY=n:信任 n 层反代,取 X-Forwarded-For 的倒数第 n 段(而不是第一段),且必须是合法 IP;
 *  - 取不到合法 IP(反代漏写头 / 直接暴露端口)时不再回落到全站共享的 "local" 桶(否则 10 次错误密码即可锁死所有人),
 *    而是按「UA + 语言」指纹分桶并告警一次。直接暴露在公网时 X-Real-IP 可被伪造,生产务必只经反代访问。
 * Next.js 的 Route Handler 拿不到 socket 地址,所以只能依赖反代覆盖写入的头。
 */
let warnedNoIp = false;
export function clientIp(req: Request): string {
  const real = req.headers.get("x-real-ip")?.trim() ?? "";
  const n = config.trustProxy;
  if (n > 0) {
    const hops = (req.headers.get("x-forwarded-for") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const h = hops.length >= n ? hops[hops.length - n] : "";
    if (h && isIP(h)) return h.slice(0, 64);
  }
  if (real && isIP(real)) return real.slice(0, 64);
  if (!warnedNoIp) {
    warnedNoIp = true;
    console.warn("[router] 请求缺少可用的客户端 IP(X-Real-IP / TRUST_PROXY 配置有误或直接暴露了端口):限流将按 UA 指纹分桶,请检查反向代理配置");
  }
  const fp = `${req.headers.get("user-agent") ?? ""}|${req.headers.get("accept-language") ?? ""}`;
  return `noip:${createHash("sha1").update(fp).digest("hex").slice(0, 12)}`;
}

/** 当前请求的客户端 IP 来源(S3):x-forwarded-for(TRUST_PROXY>0 且命中)/ x-real-ip / fingerprint(UA 指纹兜底,限流粒度很粗) */
export function clientIpMode(req: Request): "xff" | "x-real-ip" | "fingerprint" {
  const ip = clientIp(req);
  if (ip.startsWith("noip:")) return "fingerprint";
  const n = config.trustProxy;
  if (n > 0) {
    const hops = (req.headers.get("x-forwarded-for") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    if (hops.length >= n && hops[hops.length - n] === ip) return "xff";
  }
  return "x-real-ip";
}

export function dispatch(req: Request, parts: string[]): Promise<Response> {
  const requestId = req.headers.get("x-request-id")?.slice(0, 64) || randomUUID();
  return requestContext.run({ requestId }, () => handle(req, parts, requestId));
}

async function handle(req: Request, parts: string[], requestId: string): Promise<Response> {
  try {
    await ensureReady();
    const method = req.method === "HEAD" ? "GET" : req.method;
    let pathMatched = false;
    for (const r of routes) {
      let params: Record<string, string> | null = null;
      try {
        params = match(r.segs, parts);
      } catch (e) {
        return fail(e, requestId);
      }
      if (!params) continue;
      pathMatched = true;
      if (r.method !== method) continue;
      const ip = clientIp(req);
      // 登录接口本身不需要先鉴权:避免"用 Basic 登录"时先跑一次 scrypt 再跑一次
      const skipAuth = r.access === "public" && parts[0] === "auth" && parts[1] === "login";
      const user = skipAuth ? null : await authenticate(req, ip);
      // 入口门禁:游客(未登录)必须持有通行证才能访问图库类接口(登录 / 入口 / 在线分享等豁免)
      // 例外:GET/HEAD /media/:id/file?key=… 带下载密钥的原文件请求与 /f/:id?key= 一致不过门禁(密钥无效时 serveMedia 直接 403,不会回落成预览图)
      const keyedFile = (req.method === "GET" || req.method === "HEAD") && parts.length === 3 && parts[0] === "media" && parts[2] === "file" && !!new URL(req.url).searchParams.get("key");
      if (!user && !keyedFile && !isGateExempt(parts) && (await gateBlocks(req, null))) throw gateDenied();
      if (r.access !== "public") {
        if (!user) throw E.unauthorized();
        if (r.access !== "user" && !can(user, r.access)) throw E.forbidden(`需要权限: ${r.access}`);
      }
      const url = new URL(req.url);
      for (const [k, v] of url.searchParams) if (hasNul(k) || hasNul(v)) throw E.badRequest("查询参数包含非法字符");
      for (const v of Object.values(params)) if (hasNul(v)) throw E.badRequest("路径参数包含非法字符");
      const hctx: Ctx = { req, url, q: url.searchParams, params, user, ip, requestId };
      let out: unknown;
      if (r.audit) {
        // 审计(S2):处理完成后统一落一条;读请求体用 clone,不影响 handler
        const spec = r.audit;
        const body = spec.peek ? await req.clone().json().catch(() => ({})) : {};
        const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
        const wanted = !spec.when || spec.when(hctx, b);
        const rec = (result: string) => {
          if (wanted) audit({ actor: user?.username ?? null, ip, action: spec.action, target: spec.target ? spec.target(hctx, b) : null, result, requestId });
        };
        try {
          out = await r.handler(hctx);
        } catch (e) {
          rec(`error:${e instanceof ApiError ? e.code : "internal"}`);
          throw e;
        }
        rec("ok");
      } else {
        out = await r.handler(hctx);
      }
      const res = out instanceof Response ? out : ok(out);
      if (!res.headers.has("x-request-id")) res.headers.set("x-request-id", requestId);
      // 会话滑动续期(S6):只对常规接口,登录/登出自己管理 Cookie
      if (user?.sid && parts[0] !== "auth" && !res.headers.has("set-cookie")) {
        const renewed = await renewCookie(req);
        if (renewed) res.headers.append("set-cookie", renewed);
      }
      return res;
    }
    if (pathMatched) return fail(new ApiError(405, "method_not_allowed", "不支持的请求方法"), requestId);
    throw E.notFound("接口不存在");
  } catch (err) {
    return fail(err, requestId);
  }
}
