#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * 从 src/server/api/*.ts 的 route() 生成接口骨架(D2)与 docs/openapi.json(D5)。
 *   node scripts/gen-api-doc.mjs              打印「方法 路径 | 权限 | 注释首行」表格
 *   node scripts/gen-api-doc.mjs --check      列出 docs/api.md 里缺失的路由(只告警,退出码恒 0)
 *   node scripts/gen-api-doc.mjs --openapi    写 docs/openapi.json(仅路径 / 参数 / 权限的粗描述)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { collectRoutes, documented } from "./lib/routes.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const routes = collectRoutes(ROOT);

if (process.argv.includes("--openapi")) {
  const paths = {};
  for (const r of routes) {
    const p = `/api/v1${r.path}`.replace(/:([A-Za-z]+)/g, "{$1}");
    (paths[p] ??= {})[r.method.toLowerCase()] = {
      summary: r.comment || `${r.method} ${r.path}`,
      tags: [r.path.split("/")[1]],
      "x-permission": r.access,
      parameters: [...r.path.matchAll(/:([A-Za-z]+)/g)].map((m) => ({ name: m[1], in: "path", required: true, schema: { type: "string" } })),
      ...(r.access === "public" ? { security: [] } : {}),
      responses: { 200: { description: "{ ok: true, data } 或二进制文件" }, default: { description: "{ ok: false, error: { code, message } }" } },
    };
  }
  const doc = {
    openapi: "3.0.3",
    info: { title: "PicGalleryServer API", version: "v1", description: "由 scripts/gen-api-doc.mjs 生成;参数与响应细节见 docs/api.md" },
    components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" }, basic: { type: "http", scheme: "basic" } } },
    security: [{ bearer: [] }, { basic: [] }],
    paths,
  };
  fs.writeFileSync(path.join(ROOT, "docs/openapi.json"), `${JSON.stringify(doc, null, 1)}\n`);
  console.log(`✓ docs/openapi.json(${routes.length} 条路由)`);
} else if (process.argv.includes("--check")) {
  const api = fs.readFileSync(path.join(ROOT, "docs/api.md"), "utf8");
  const miss = routes.filter((r) => !documented(api, r));
  for (const r of miss) console.log(`⚠ docs/api.md 未提及 ${r.method} ${r.path}`);
  console.log(miss.length ? `${miss.length} 条待补` : "✓ docs/api.md 覆盖全部路由");
} else {
  console.log("| 路由 | 权限 | 说明 |\n|---|---|---|");
  for (const r of routes) console.log(`| ${r.method} \`${r.path}\` | ${r.access} | ${r.comment.replace(/\|/g, "\\|")} |`);
}
