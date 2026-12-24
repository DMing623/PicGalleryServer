// SPDX-License-Identifier: MIT
import fs from "node:fs/promises";
import { E, readJson } from "../http";
import { listModels, UpstreamError } from "../imagegen/client";
import type { ModelGroup } from "@/lib/imagegen";
import { deleteProfile, getConfig, listProfiles, normalizeBaseUrl, publicConfig, saveConfig, saveProfile } from "../imagegen/config";
import { cancelTask, createTask, deleteTask, listTasks, retryTask, storeUpload, uploadPath } from "../imagegen/tasks";
import { parseUpload } from "../media/upload";
import { route } from "../router";

/** 生图工作台接口。全部需要 settings 权限(默认仅管理员):会用服务端保存的 API Key 访问外部接口。 */

route("GET", "/imagegen/config", "settings", async () => publicConfig());

route("PUT", "/imagegen/config", "settings", async (ctx) => saveConfig(await readJson(ctx.req)));

/** 新增 / 更新一个接口配置:{id?, name, baseUrl, apiKey?, clearKey?, models?, activate?} */
route("POST", "/imagegen/profiles", "settings", async (ctx) => saveProfile(await readJson(ctx.req)));

route("DELETE", "/imagegen/profiles/:id", "settings", async (ctx) => deleteProfile(ctx.params.id));

/** 获取模型列表;body 可带 profileId(缺省=当前配置)与尚未保存的 {baseUrl, apiKey} 用于测试连通性 */
route("POST", "/imagegen/models", "settings", async (ctx) => {
  const b = await readJson(ctx.req);
  const cfg = await getConfig(typeof b.profileId === "string" ? b.profileId : undefined);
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

/**
 * 统一模型列表:每个配置一组。配置里手动填了模型名的直接列出;没填的并行向各自接口请求 /models
 * (单个配置失败只在该组报 error,不影响其他组)。
 */
route("POST", "/imagegen/models/all", "settings", async () => {
  const l = await listProfiles();
  const groups: ModelGroup[] = await Promise.all(
    l.profiles.map(async (p): Promise<ModelGroup> => {
      if (p.models.length) return { profileId: p.id, name: p.name, models: p.models, source: "manual" };
      try {
        return { profileId: p.id, name: p.name, models: await listModels({ baseUrl: p.baseUrl, apiKey: p.apiKey, model: "", timeoutSec: l.timeoutSec }), source: "remote" };
      } catch (e) {
        return { profileId: p.id, name: p.name, models: [], source: "remote", error: e instanceof Error ? e.message : String(e) };
      }
    }),
  );
  return { groups, activeId: l.activeId };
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
