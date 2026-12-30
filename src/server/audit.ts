// SPDX-License-Identifier: MIT
import fs from "node:fs/promises";
import path from "node:path";
import { dirs } from "./config";
import type { Ctx } from "./router";

/**
 * 统一审计日志(issue S2):`DATA_DIR/logs/audit.log`,JSON Lines,超过 5MB 轮转为 `audit.log.1`。
 * 字段:at / actor / ip / action / target / result / requestId。
 *
 * 不在每个业务点手写:路由器按 `METHOD pattern` 查 AUDITED 表,命中的请求在处理完成后统一落一条
 * (result=ok 或 error:<code>)。绝不记录密码 / 密钥明文,target 只放 id / 相册代码 / 用户 id。
 */

export interface AuditEntry {
  at: string;
  actor: string | null;
  ip: string;
  action: string;
  target: string | null;
  result: string;
  requestId: string;
}

export interface AuditSpec {
  action: string;
  /** 需要读请求体(clone 后解析 JSON)才能判断 / 取 target 时置 true */
  peek?: boolean;
  /** 返回 false 则不记(例如只记 purge=true 的删除) */
  when?: (ctx: Ctx, body: Record<string, unknown>) => boolean;
  target?: (ctx: Ctx, body: Record<string, unknown>) => string | null;
}

const byParam = (k: string) => (ctx: Ctx) => ctx.params[k] ?? null;
const truthy = (v: unknown) => v === true || v === "1" || v === "true";

/** 「METHOD 路由模板」→ 审计规格。新增敏感写接口时在这里登记(并同步 docs/file.md) */
export const AUDITED: Record<string, AuditSpec> = {
  "PUT /permissions": { action: "permissions.save" },
  "DELETE /permissions": { action: "permissions.reset" },
  "POST /keys": { action: "keys.create" },
  "DELETE /keys/:id": { action: "keys.revoke", target: byParam("id") },
  "DELETE /keys": { action: "keys.revoke" },
  "POST /keys/revoke": { action: "keys.revoke" },
  "POST /media/:id/keys": { action: "keys.create", target: byParam("id") },
  "POST /users": { action: "users.create" },
  "PATCH /users/:id": { action: "users.update", target: byParam("id") },
  "DELETE /users/:id": { action: "users.delete", target: byParam("id") },
  "POST /auth/logout-all": { action: "auth.logout_all" },
  "DELETE /auth/devices/:id": { action: "auth.device_remove", target: byParam("id") },
  "POST /albums/mount": { action: "album.mount", peek: true, target: (_c, b) => (typeof b.path === "string" ? b.path.slice(0, 300) : null) },
  "POST /albums/mount-webdav": { action: "album.mount" },
  "DELETE /albums/:code": { action: "album.delete", target: byParam("code") },
  "DELETE /media/:id": { action: "media.purge", target: byParam("id"), when: (c) => truthy(c.q.get("purge")) },
  "POST /media/batch": {
    action: "media.purge",
    peek: true,
    when: (_c, b) => b.action === "delete" && b.purge === true,
    target: (_c, b) => (Array.isArray(b.ids) ? `${b.ids.length} ids` : b.scope ? "scope" : null),
  },
  "DELETE /blocklist/:id": { action: "media.purge", target: byParam("id") },
  "POST /online-shares": { action: "share.create" },
  "PATCH /online-shares/:id": { action: "share.update", target: byParam("id") },
  "DELETE /online-shares/:id": { action: "share.revoke", target: byParam("id") },
  "PATCH /shares/:id": { action: "pack.update", target: byParam("id") },
  "DELETE /shares/:id": { action: "pack.revoke", target: byParam("id") },
  "POST /gate/revoke": { action: "gate.revoke" },
  "PUT /settings": { action: "settings.save" },
};

const MAX_BYTES = 5 * 1024 * 1024;
let chain: Promise<void> = Promise.resolve();

/** 串行追加(避免并发写交错);失败只告警,不影响业务 */
export function audit(e: Omit<AuditEntry, "at"> & { at?: string }): void {
  const line = `${JSON.stringify({ ...e, at: e.at ?? new Date().toISOString() })}\n`;
  chain = chain
    .then(async () => {
      const file = path.join(dirs.logs, "audit.log");
      await fs.mkdir(dirs.logs, { recursive: true });
      const st = await fs.stat(file).catch(() => null);
      if (st && st.size > MAX_BYTES) await fs.rename(file, `${file}.1`).catch(() => undefined);
      await fs.appendFile(file, line);
    })
    .catch((err) => console.warn("[audit] 写入失败:", (err as Error)?.message));
}

/** 读最近 N 条(新→旧);day = YYYY-MM-DD(按 at 前缀过滤,日志里的时间为 UTC) */
export async function readAudit(opts: { limit: number; day?: string | null; action?: string | null }): Promise<AuditEntry[]> {
  const out: AuditEntry[] = [];
  for (const name of ["audit.log", "audit.log.1"]) {
    const txt = await fs.readFile(path.join(dirs.logs, name), "utf8").catch(() => "");
    if (!txt) continue;
    const lines = txt.split("\n").filter(Boolean);
    for (let i = lines.length - 1; i >= 0 && out.length < opts.limit; i--) {
      try {
        const e = JSON.parse(lines[i]) as AuditEntry;
        if (opts.day && !e.at.startsWith(opts.day)) continue;
        if (opts.action && e.action !== opts.action) continue;
        out.push(e);
      } catch {
        /* 跳过损坏行 */
      }
    }
    if (out.length >= opts.limit) break;
  }
  return out;
}
