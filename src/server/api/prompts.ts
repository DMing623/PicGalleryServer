// SPDX-License-Identifier: MIT
import fs from "node:fs/promises";
import { buildTree, isPromptId, PROMPT_LIMITS, tagCounts, type PromptDto, type PromptNode, type PromptSort } from "@/lib/prompts";
import { E, readJson } from "../http";
import { parseUpload } from "../media/upload";
import { createPrompt, deletePrompt, getPrompt, readPrompts, updatePrompt } from "../prompts/store";
import { exportZip, importFile } from "../prompts/transfer";
import { route } from "../router";

/** Prompt 记录接口。与生图工作台共用 imagegen 权限;数据按账户隔离,任何人都读不到别人的提示词。 */

/**
 * 列表:q、tag(可重复)、match=any|all、from/to(创建时间,ISO 或 YYYY-MM-DD)、sort=updated|created|title、order。
 * 返回扁平数组(按分支树的先序),tags 为全库标签计数(不受筛选影响)。
 */
route("GET", "/prompts", "imagegen", async (ctx) => {
  const all = await readPrompts(ctx.user!.id);
  const time = (v: string | null, end: boolean) => {
    if (!v) return undefined;
    const t = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T${end ? "23:59:59.999" : "00:00:00"}Z` : v);
    if (!Number.isFinite(t)) throw E.badRequest("时间格式无效");
    return t;
  };
  const by = ctx.q.get("sort");
  const sort: PromptSort = { by: by === "created" || by === "title" ? by : "updated", order: ctx.q.get("order") === "asc" ? "asc" : "desc" };
  const filter = {
    q: ctx.q.get("q") ?? "",
    tags: ctx.q.getAll("tag"),
    match: ctx.q.get("match") === "all" ? ("all" as const) : ("any" as const),
    from: time(ctx.q.get("from"), false),
    to: time(ctx.q.get("to"), true),
  };
  const prompts: PromptDto[] = [];
  const walk = (n: PromptNode) => {
    if (n.hit) prompts.push(n.p);
    n.children.forEach(walk);
  };
  buildTree(all, filter, sort).forEach(walk);
  return { prompts, tags: tagCounts(all), total: all.length };
});

/** 导出 ZIP:每棵分支树一个文件夹(内含 .md)+ 根目录 prompts.xml;ids=逗号分隔时只导出这些 */
route("GET", "/prompts/export", "imagegen", async (ctx) => {
  const raw = ctx.q.get("ids");
  return exportZip(ctx.user!.id, raw ? new Set(raw.split(",").filter(isPromptId)) : undefined);
});

/** 导入(multipart:file = .zip 或 .md;mode = merge 智能合并(默认)| overwrite 覆盖整库) */
route("POST", "/prompts/import", "imagegen", async (ctx) => {
  const { files, fields } = await parseUpload(ctx.req, PROMPT_LIMITS.importBytes);
  try {
    if (!files.length) throw E.badRequest("没有收到文件");
    const mode = fields.mode || "merge";
    if (mode !== "merge" && mode !== "overwrite") throw E.badRequest("mode 只能是 merge 或 overwrite");
    return await importFile(ctx.user!.id, files[0], mode);
  } finally {
    await Promise.all(files.map((f) => fs.rm(f.tmp, { force: true })));
  }
});

route("GET", "/prompts/:id", "imagegen", async (ctx) => getPrompt(ctx.user!.id, ctx.params.id));

/** 新建:{content, title?, tags?, parentId?}(带 parentId = 建立分支) */
route("POST", "/prompts", "imagegen", async (ctx) => createPrompt(ctx.user!.id, await readJson(ctx.req)));

/** 修改:{title?, content?, tags?, expectedUpdatedAt?} */
route("PATCH", "/prompts/:id", "imagegen", async (ctx) => updatePrompt(ctx.user!.id, ctx.params.id, await readJson(ctx.req)));

/** 删除;?branches=all 连同分支一起删,缺省分支上移一层 */
route("DELETE", "/prompts/:id", "imagegen", async (ctx) => deletePrompt(ctx.user!.id, ctx.params.id, ctx.q.get("branches") === "all"));
