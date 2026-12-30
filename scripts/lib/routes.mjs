// SPDX-License-Identifier: MIT
/** 扫描 src/server/api/*.ts 的 route() 清单;check-docs 与 gen-api-doc 共用 */
import fs from "node:fs";
import path from "node:path";

export function collectRoutes(root) {
  const dir = path.join(root, "src/server/api");
  const out = new Map();
  const add = (method, p, access, file, comment) => out.set(`${method} ${p}`, { method, path: p, access, file, comment });
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".ts")).sort()) {
    const src = fs.readFileSync(path.join(dir, f), "utf8");
    for (const m of src.matchAll(/(?:\/\*\*((?:(?!\*\/)[\s\S])*)\*\/\s*)?\broute\(\s*"([A-Z]+)"\s*,\s*"([^"]+)"\s*,\s*"([^"]+)"/g)) {
      const comment = (m[1] ?? "").split("\n").map((l) => l.replace(/^\s*\*?\s?/, "").trim()).find(Boolean) ?? "";
      add(m[2], m[3], m[4], f, comment);
    }
    for (const m of src.matchAll(/for\s*\(\s*const\s+(\w+)\s+of\s+\[([^\]]+)\][^{]*\{\s*route\(\s*"([A-Z]+)"\s*,\s*`([^`]+)`\s*,\s*"([^"]+)"/g)) {
      for (const item of m[2].matchAll(/"([^"]+)"/g)) add(m[3], m[4].replace(`\${${m[1]}}`, item[1]), m[5], f, "");
    }
  }
  return [...out.values()];
}

/** 文档里是否提到该路由(允许分组合并写法:只要求路径出现) */
export function documented(text, r) {
  const variants = [r.path];
  const last = r.path.split("/").pop();
  if (["thumb", "preview", "file", "stream"].includes(last)) variants.push(r.path.slice(0, -last.length));
  return variants.some((v) => text.includes(v));
}
