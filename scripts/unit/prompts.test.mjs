// SPDX-License-Identifier: MIT
import test from "node:test";
import assert from "node:assert/strict";
import { buildExport, buildTree, cleanTags, fromMarkdown, parseXml, planImport, toMarkdown } from "../../src/lib/prompts.ts";

const at = (n) => new Date(Date.UTC(2026, 0, n)).toISOString();
const P = (id, over = {}) => ({ id: id.repeat(12), title: `标题${id}`, content: `内容${id}`, tags: [], parentId: null, createdAt: at(1), updatedAt: at(1), ...over });
let seq = 0;
const newId = () => (++seq).toString(16).padStart(12, "0");

test("md 往返:正文逐字保留(含前后空行、--- 与引号)", () => {
  const p = P("a", { title: 'x: "y"', tags: ["人像", "a,b"], parentId: "b".repeat(12), content: "\n---\n第二行 \n\n" });
  const r = fromMarkdown(toMarkdown(p));
  assert.equal(r.content, p.content);
  assert.equal(r.title, p.title);
  assert.equal(r.parentId, p.parentId);
  assert.deepEqual(r.tags, ["人像", "a,b"]);
  assert.equal(fromMarkdown("没有头部的手写内容").content, "没有头部的手写内容");
});

test("标签清洗:去重不分大小写、去空", () => {
  assert.deepEqual(cleanTags(" A, a,, b "), ["A", "b"]);
});

test("分支树:子节点命中时保留祖先;多标签 all / any", () => {
  const list = [P("a", { tags: ["x"] }), P("b", { parentId: "a".repeat(12), tags: ["x", "y"] })];
  const f = { q: "", tags: ["x", "y"], match: "all" };
  const [root] = buildTree(list, f, { by: "updated", order: "desc" });
  assert.equal(root.hit, false);
  assert.equal(root.children[0].hit, true);
  assert.equal(buildTree(list, { ...f, match: "any" }, { by: "updated", order: "desc" })[0].hit, true);
});

test("导出 XML 能还原父子关系、标签与特殊字符", () => {
  const list = [P("a", { title: '<根> & "引号"', tags: ["a<b"] }), P("b", { parentId: "a".repeat(12) })];
  const { files, xml } = buildExport(list);
  const nodes = parseXml(xml);
  assert.equal(nodes.length, 2);
  assert.equal(nodes[0].title, list[0].title);
  assert.deepEqual(nodes[0].tags, ["a<b"]);
  assert.equal(nodes[1].parentId, "a".repeat(12));
  assert.deepEqual(nodes.map((n) => n.file), files.map((f) => f.path));
  assert.equal(files[0].path.split("/")[0], files[1].path.split("/")[0]);
});

test("智能合并:冲突另存为分支,重复导入结果不变", () => {
  const have = [P("a")];
  const incoming = [P("a", { content: "改过的内容", updatedAt: at(5) }), P("b", { parentId: "a".repeat(12) })];
  const first = planImport(have, incoming, "merge", newId);
  assert.deepEqual([first.added, first.conflicts, first.deletes.length], [2, 1, 0]);
  assert.ok(first.writes.every((p) => p.id !== "a".repeat(12)), "原记录不被改写");
  const again = planImport([...have, ...first.writes], incoming, "merge", newId);
  assert.deepEqual([again.added, again.updated, again.writes.length], [0, 0, 0]);
});

test("覆盖导入:删除包里没有的记录;父引用成环时断开", () => {
  const plan = planImport([P("a"), P("c")], [P("a", { parentId: "b".repeat(12) }), P("b", { parentId: "a".repeat(12) })], "overwrite", newId);
  assert.deepEqual(plan.deletes, ["c".repeat(12)]);
  assert.ok(plan.writes.some((p) => p.parentId === null));
});
