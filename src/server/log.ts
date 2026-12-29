// SPDX-License-Identifier: MIT
import { AsyncLocalStorage } from "node:async_hooks";
import { format } from "node:util";

/**
 * 结构化日志(O5):LOG_FORMAT=json 时把 console 输出改为单行 JSON,并自动带上当前请求的 requestId。
 * 默认 text(原样输出),升级不影响现有日志习惯。
 */
const g = globalThis as typeof globalThis & { __pgsAls?: AsyncLocalStorage<{ requestId: string }>; __pgsLogPatched?: boolean };
export const requestContext = (g.__pgsAls ??= new AsyncLocalStorage<{ requestId: string }>());

export function setupLogging(fmt: "text" | "json"): void {
  if (fmt !== "json" || g.__pgsLogPatched) return;
  g.__pgsLogPatched = true;
  for (const [method, level] of [["log", "info"], ["info", "info"], ["warn", "warn"], ["error", "error"]] as const) {
    const raw = console[method].bind(console);
    console[method] = (...args: unknown[]) => {
      raw(JSON.stringify({ at: new Date().toISOString(), level, requestId: requestContext.getStore()?.requestId, msg: format(...args) }));
    };
  }
}
