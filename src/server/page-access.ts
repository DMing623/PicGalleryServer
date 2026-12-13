// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import { headers } from "next/headers";
import { authenticate, type AuthUser } from "./auth";
import { gateBlocks } from "./gate";
import { ensureReady } from "./ready";

/**
 * 服务端组件(layout / page)用:按当前请求头判断访问者是否被入口门禁挡住。
 * blocked=true 时应渲染入口页(小游戏),不得输出任何图库内容。出错时按「未挡住」处理 ——
 * 真正的授权在 /api/v1 与 /f/:id 里强制,页面外壳本身不含图库数据。
 */
export async function pageAccess(): Promise<{ user: AuthUser | null; blocked: boolean }> {
  try {
    await ensureReady();
    const req = new Request("http://internal.invalid/", { headers: new Headers(await headers()) });
    const user = await authenticate(req, "local");
    return { user, blocked: await gateBlocks(req, user) };
  } catch {
    return { user: null, blocked: false };
  }
}
