// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import { E, readJson } from "../http";
import { currentMatrix, resetPermissions, savePermissions } from "../permissions";
import { route } from "../router";
import { securityLog } from "../hd/guard";

/**
 * 权限管理(仅管理员,`perms` 功能固定只属于 admin,不可分配):
 *  GET    /permissions   当前生效矩阵 {matrix, defaults, customized}(功能 → 拥有该功能的称号列表)
 *  PUT    /permissions   整张矩阵保存 body: {matrix: {<perm>: <actor>[]}};admin 恒拥有全部,非法组合 400
 *  DELETE /permissions   恢复默认
 * 功能与称号的定义见 lib/perms.ts;设置页「权限管理」是问卷式的多选界面。
 */

route("GET", "/permissions", "perms", async () => currentMatrix());

route("PUT", "/permissions", "perms", async (ctx) => {
  const b = await readJson(ctx.req);
  if (!b.matrix || typeof b.matrix !== "object") throw E.badRequest("缺少 matrix");
  const out = await savePermissions(b.matrix);
  await securityLog("permissions_updated", { user: ctx.user!.username, ip: ctx.ip });
  return out;
});

route("DELETE", "/permissions", "perms", async (ctx) => {
  const out = await resetPermissions();
  await securityLog("permissions_reset", { user: ctx.user!.username, ip: ctx.ip });
  return out;
});
