// SPDX-License-Identifier: MIT
/**
 * 平台/容器健康检查(liveness):只要进程还能响应就返回 200。
 * 不查数据库 —— 数据库短暂抖动不应让容器被判死重启(issue §3.1)。
 * 需要"数据库连通 + 数据目录可写"的 readiness 检查请用 /api/v1/health/ready。
 */
export const dynamic = "force-dynamic";

import { fatalConfigError } from "@/server/ready";

export async function GET() {
  // 启动期发现致命配置错误(如生产环境仍用占位管理员密码)时,所有 /api/v1 都会 500;
  // 此时 liveness 也返回 503,容器/编排层才能看到「配置不安全」而不是一直 healthy
  const fatal = fatalConfigError();
  if (fatal) return Response.json({ ok: false, status: "config_error", error: fatal }, { status: 503 });
  return Response.json({ ok: true, status: "ok" });
}
