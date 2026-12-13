// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import { ApiError, E, ok, readJson } from "../http";
import { gateInfo, gateSequence, hasGatePass, checkSigil, issuePass, newChallenge, solveChallenge } from "../gate";
import { hit } from "../rate";
import { route } from "../router";
import { getSite, patchSite } from "../settings";

/**
 * 入口(游客门禁)接口,全部不受门禁限制(见 server/gate.ts):
 *   GET  /gate/info        入口配置(启用的小游戏、难度、通行证时长)与当前是否已持证 —— 不含暗号
 *   POST /gate/challenge   开始一局小游戏,返回种子与签名挑战
 *   POST /gate/solve       提交操作日志,服务端重放核验,通过后发放通行证 Cookie
 *   POST /gate/sigil       提交最近的点击历史;匹配暗号则发放通行证。无论成败都返回 200,且不泄露任何线索
 *   GET  /gate/config      完整入口设置(含暗号,需 settings 权限;暗号尚未生成时先随机生成)
 *   POST /gate/revoke      撤销所有游客通行证(需 settings 权限)
 */

route("GET", "/gate/info", "public", async (ctx) => ({
  ...(await gateInfo()),
  hasPass: await hasGatePass(ctx.req),
  loggedIn: !!ctx.user,
}));

route("POST", "/gate/challenge", "public", async (ctx) => {
  hit(`gate:ch:${ctx.ip}`, 40, "开局太频繁了,稍后再试");
  const body = await readJson(ctx.req);
  return newChallenge(body.game);
});

route("POST", "/gate/solve", "public", async (ctx) => {
  hit(`gate:solve:${ctx.ip}`, 20, "提交太频繁了,稍后再试");
  const body = await readJson(ctx.req);
  const r = solveChallenge(body.challenge, body.log);
  if (!r.ok) throw new ApiError(400, "gate_failed", r.reason ?? "未通过");
  const pass = await issuePass("game");
  return ok({ passed: true, hours: pass.hours }, { headers: { "set-cookie": pass.cookie } });
});

route("POST", "/gate/sigil", "public", async (ctx) => {
  let good = false;
  try {
    hit(`gate:sigil:${ctx.ip}`, 90);
    const body = await readJson(ctx.req);
    good = await checkSigil(ctx.ip, body.seq);
  } catch {
    good = false; // 限流 / 格式错误也一律静默为 false,不给任何提示
  }
  if (!good) return ok({ ok: false });
  const pass = await issuePass("sigil");
  return ok({ ok: true }, { headers: { "set-cookie": pass.cookie } });
});

route("POST", "/gate/revoke", "settings", async () => {
  const site = await getSite();
  const s = await patchSite({ gate: { epoch: site.gate.epoch + 1 } });
  if (!s) throw E.badRequest("撤销失败");
  return { epoch: s.gate.epoch };
});

route("GET", "/gate/config", "settings", async () => {
  await gateSequence();
  return { gate: (await getSite()).gate };
});
