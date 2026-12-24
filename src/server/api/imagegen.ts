// SPDX-License-Identifier: MIT
import fs from "node:fs/promises";
import { E, readJson } from "../http";
import { listModels, UpstreamError } from "../imagegen/client";
import { getConfig, normalizeBaseUrl, publicConfig, saveConfig } from "../imagegen/config";
import { cancelTask, createTask, deleteTask, listTasks, retryTask, storeUpload, uploadPath } from "../imagegen/tasks";
import { parseUpload } from "../media/upload";
import { route } from "../router";

/** 生图工作台接口。全部需要 settings 权限(默认仅管理员):会用服务端保存的 API Key 访问外部接口。 */

route("GET", "/imagegen/config", "settings", async () => publicConfig());

route("PUT", "/imagegen/config", "settings", async (ctx) => saveConfig(await readJson(ctx.req)));

/** 获取模型列表;body 可带尚未保存的 {baseUrl, apiKey} 用于测试连通性 */
route("POST", "/imagegen/models", "settings", async (ctx) => {
  const b = await readJson(ctx.req);
  const cfg = await getConfig();
  if (typeof b.baseUrl === "string" && b.baseUrl.trim()) {
    const url = normalizeBaseUrl(b.baseUrl);
    // 已保存的 Key 只发给已保存的那台服务器
    if (!cfg.baseUrl || new URL(url).origin !== new URL(cfg.baseUrl).origin) cfg.apiKey = "";
    cfg.baseUrl = url;
  }
  if (typeof b.apiKey === "string" && b.apiKey.trim()) cfg.apiKey = b.apiKey.trim();
  if (!cfg.baseUrl) throw E.badRequest("请先填写接口地址");
  try {
    return { models: await listModels(cfg) };
  } catch (e) {
    if (e instanceof UpstreamError) throw E.badRequest(e.message, "upstream_error");
    throw e;
  }
});

/** 本地上传参考图(multipart),返回 {refs:[{ref,name}]} */
route("POST", "/imagegen/refs", "settings", async (ctx) => {
  const { files } = await parseUpload(ctx.req, 30 * 1024 * 1024);
  try {
    const refs: Array<{ ref: string; name: string }> = [];
    for (const f of files.slice(0, 16)) {
      if (f.truncated) throw E.payloadTooLarge("单张参考图不能超过 30MB");
      refs.push({ ref: `u:${await storeUpload(f.tmp)}`, name: f.name });
    }
    if (!refs.length) throw E.badRequest("没有收到图片");
    return { refs };
  } finally {
    await Promise.all(files.map((f) => fs.rm(f.tmp, { force: true })));
  }
});

route("GET", "/imagegen/refs/:id", "settings", async (ctx) => {
  const data = await fs.readFile(uploadPath(ctx.params.id)).catch(() => null);
  if (!data) throw E.notFound("参考图已过期");
  return new Response(new Uint8Array(data), { headers: { "content-type": "image/png", "cache-control": "private, max-age=3600" } });
});

route("GET", "/imagegen/tasks", "settings", async () => ({ tasks: await listTasks() }));

route("POST", "/imagegen/tasks", "settings", async (ctx) => createTask(await readJson(ctx.req), ctx.user!));

route("POST", "/imagegen/tasks/:id/cancel", "settings", async (ctx) => cancelTask(ctx.params.id));

route("POST", "/imagegen/tasks/:id/retry", "settings", async (ctx) => retryTask(ctx.params.id, ctx.user!));

route("DELETE", "/imagegen/tasks/:id", "settings", async (ctx) => {
  await deleteTask(ctx.params.id);
  return { deleted: true };
});
