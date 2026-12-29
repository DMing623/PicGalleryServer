// SPDX-License-Identifier: MIT
import { listBlocklist, pruneMissingBlocked, purgeBlocked, unblock } from "../blocklist";
import { intParam } from "../http";
import { route } from "../router";

/**
 * 删除黑名单接口(管理者及以上:media.delete 权限;其中「彻底删除」会物理删除源文件,需要 media.purge,仅管理员)。
 *   GET    /blocklist              列出被排除的源文件
 *   POST   /blocklist/:id/restore  解除黑名单 → 恢复记录并重新生成缩略图
 *   DELETE /blocklist/:id          彻底删除(移除服务器源文件)
 *   POST   /blocklist/prune        立即检测并清除「源文件已不存在」的记录(服务器每 10 分钟也会自动做一次)
 */

/** 默认最多返回最近 5000 条;更多用 ?limit=(1~20000)&offset= 分页 */
route("GET", "/blocklist", "media.delete", async (ctx) => {
  const limit = intParam(ctx.q.get("limit"), 5000, 1, 20_000);
  const offset = intParam(ctx.q.get("offset"), 0, 0, 10_000_000);
  return { items: await listBlocklist(limit, offset), limit, offset };
});

route("POST", "/blocklist/:id/restore", "media.delete", async (ctx) => unblock(ctx.params.id));

route("DELETE", "/blocklist/:id", "media.purge", async (ctx) => purgeBlocked(ctx.params.id));

route("POST", "/blocklist/prune", "media.delete", async () => pruneMissingBlocked({ force: true }));
