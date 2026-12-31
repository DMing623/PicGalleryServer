// SPDX-License-Identifier: MIT
import fs from "node:fs/promises";
import { E, boolParam, readJson } from "../http";
import { listModels, UpstreamError } from "../imagegen/client";
import type { ModelGroup } from "@/lib/imagegen";
import { deleteProfile, getConfig, listProfiles, normalizeBaseUrl, publicConfig, saveConfig, saveProfile } from "../imagegen/config";
import { cancelTask, createTask, deleteTask, listTasks, readUpload, retryTask, storeUpload } from "../imagegen/tasks";
import { parseUpload } from "../media/upload";
import { route } from "../router";

/** 生图工作台接口。全部需要 imagegen 权限(默认仅管理员):按账户隔离配置 / 任务 / 上传参考图,会用该账户自己保存的 API Key 访问外部接口。 */

route("GET", "/imagegen/config", "imagegen", async (ctx) => publicConfig(ctx.user!));

route("PUT", "/imagegen/config", "imagegen", async (ctx) => saveConfig(ctx.user!, await readJson(ctx.req)));

/** 新增 / 更新一个接口配置:{id?, name, baseUrl, apiKey?, clearKey?, models?, activate?} */
route("POST", "/imagegen/profiles", "imagegen", async (ctx) => saveProfile(ctx.user!, await readJson(ctx.req)));

route("DELETE", "/imagegen/profiles/:id", "imagegen", async (ctx) => deleteProfile(ctx.user!, ctx.params.id));

/** 获取模型列表;body 可带 profileId(缺省=当前配置)与尚未保存的 {baseUrl, apiKey} 用于测试连通性 */
route("POST", "/imagegen/models", "imagegen", async (ctx) => {
  const b = await readJson(ctx.req);
  const cfg = await getConfig(ctx.user!, typeof b.profileId === "string" ? b.profileId : undefined);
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
route("POST", "/imagegen/models/all", "imagegen", async (ctx) => {
  const l = await listProfiles(ctx.user!);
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
route("POST", "/imagegen/refs", "imagegen", async (ctx) => {
  const { files } = await parseUpload(ctx.req, 30 * 1024 * 1024);
  try {
    const maxBytes = (await listProfiles(ctx.user!)).refMaxMB * 1024 * 1024;
    const refs: Array<{ ref: string; name: string; hd: boolean }> = [];
    for (const f of files.slice(0, 16)) {
      if (f.truncated) throw E.payloadTooLarge("单张参考图不能超过 30MB");
      const { id, hd } = await storeUpload(f.tmp, ctx.user!, maxBytes);
      refs.push({ ref: `u:${id}`, name: f.name, hd });
    }
    if (!refs.length) throw E.badRequest("没有收到图片");
    return { refs };
  } finally {
    await Promise.all(files.map((f) => fs.rm(f.tmp, { force: true })));
  }
});

route("GET", "/imagegen/refs/:id", "imagegen", async (ctx) => {
  // 默认回缩略图(界面宫格用,省流量);?full=1 取实际会发送的那一份
  const f = await readUpload(ctx.params.id, ctx.user!, !boolParam(ctx.q.get("full")));
  if (!f) throw E.notFound("参考图已过期");
  return new Response(new Uint8Array(f.data), { headers: { "content-type": f.mime, "cache-control": "private, max-age=3600" } });
});

route("GET", "/imagegen/tasks", "imagegen", async (ctx) => ({ tasks: await listTasks(ctx.user!) }));

route("POST", "/imagegen/tasks", "imagegen", async (ctx) => createTask(await readJson(ctx.req), ctx.user!));

route("POST", "/imagegen/tasks/:id/cancel", "imagegen", async (ctx) => cancelTask(ctx.params.id, ctx.user!));

route("POST", "/imagegen/tasks/:id/retry", "imagegen", async (ctx) => retryTask(ctx.params.id, ctx.user!));

route("DELETE", "/imagegen/tasks/:id", "imagegen", async (ctx) => {
  // ?files=1:同时物理删除该任务生成的图片(需 media.purge)
  const r = await deleteTask(ctx.params.id, ctx.user!, { purgeFiles: boolParam(ctx.q.get("files")) });
  return { deleted: true, files: r.files };
});
