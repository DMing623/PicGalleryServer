// SPDX-License-Identifier: MIT
/**
 * Prompt 记录的纯逻辑(前后端共用,无 IO、不引用项目内其它模块,单测直接导入):
 * 类型与上限、标签清洗、筛选与分支树、单条 .md 格式、导出用 XML、导入合并计划。
 */

export const PROMPT_LIMITS = {
  content: 32000,
  title: 100,
  tags: 20,
  tag: 30,
  count: 2000,
  /** 导入文件(压缩包或单个 md)大小上限 */
  importBytes: 20 * 1024 * 1024,
} as const;

export interface PromptDto {
  id: string;
  title: string;
  content: string;
  tags: string[];
  /** 非空 = 基于该提示词的分支 */
  parentId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PromptFilter {
  q: string;
  tags: string[];
  /** any = 命中任一标签;all = 同时具备全部 */
  match: "any" | "all";
  /** 创建时间范围(毫秒,含端点) */
  from?: number;
  to?: number;
}

export interface PromptSort {
  by: "updated" | "created" | "title";
  order: "asc" | "desc";
}

export interface PromptNode {
  p: PromptDto;
  /** false = 本身未命中筛选,只因后代命中而保留 */
  hit: boolean;
  children: PromptNode[];
}

export const isPromptId = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{12}$/.test(v);

export function cleanTitle(v: unknown, content = ""): string {
  const s = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
  return (s || content.replace(/\s+/g, " ").trim().slice(0, 24) || "未命名提示词").slice(0, PROMPT_LIMITS.title);
}

/** 去空白、去重(不区分大小写)、限长限量;接受数组或逗号分隔的字符串 */
export function cleanTags(v: unknown): string[] {
  const list = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[,,]/) : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    const t = String(raw).replace(/\s+/g, " ").trim().slice(0, PROMPT_LIMITS.tag);
    if (!t || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
    if (out.length >= PROMPT_LIMITS.tags) break;
  }
  return out;
}

export function tagCounts(list: PromptDto[]): Array<{ name: string; count: number }> {
  const m = new Map<string, number>();
  for (const p of list) for (const t of p.tags) m.set(t, (m.get(t) ?? 0) + 1);
  return [...m].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

export function matchPrompt(p: PromptDto, f: PromptFilter): boolean {
  const created = Date.parse(p.createdAt);
  if (f.from !== undefined && created < f.from) return false;
  if (f.to !== undefined && created > f.to) return false;
  if (f.tags.length) {
    const has = (t: string) => p.tags.includes(t);
    if (f.match === "all" ? !f.tags.every(has) : !f.tags.some(has)) return false;
  }
  const q = f.q.trim().toLowerCase();
  return !q || [p.title, p.content, ...p.tags].some((s) => s.toLowerCase().includes(q));
}

/** 把父引用指向不存在的记录或成环的条目改为根(就地修改并返回) */
export function fixParents<T extends { id: string; parentId: string | null }>(list: T[]): T[] {
  const byId = new Map(list.map((p) => [p.id, p]));
  for (const p of list) {
    if (p.parentId && !byId.has(p.parentId)) p.parentId = null;
    const seen = new Set([p.id]);
    let cur: T = p;
    while (cur.parentId) {
      const next = byId.get(cur.parentId);
      if (!next || seen.has(next.id)) {
        cur.parentId = null;
        break;
      }
      seen.add(next.id);
      cur = next;
    }
  }
  return list;
}

/** 分支树:只保留「自身或后代命中」的节点;同级按整棵子树里最新(升序时最早)的时间排列 */
export function buildTree(list: PromptDto[], f: PromptFilter, sort: PromptSort): PromptNode[] {
  const kids = new Map<string | null, PromptDto[]>();
  const ids = new Set(list.map((p) => p.id));
  for (const p of list) {
    const k = p.parentId && ids.has(p.parentId) ? p.parentId : null;
    const arr = kids.get(k);
    if (arr) arr.push(p);
    else kids.set(k, [p]);
  }
  const desc = sort.order === "desc";
  const keys = new Map<PromptNode, string>();
  const cmp = (a: PromptNode, b: PromptNode) => {
    const r = sort.by === "title" ? a.p.title.localeCompare(b.p.title) : keys.get(a)!.localeCompare(keys.get(b)!);
    return desc ? -r : r;
  };
  const walk = (parent: string | null): PromptNode[] => {
    const out: PromptNode[] = [];
    for (const p of kids.get(parent) ?? []) {
      const children = walk(p.id);
      const hit = matchPrompt(p, f);
      if (!hit && !children.length) continue;
      const node: PromptNode = { p, hit, children };
      let key = sort.by === "created" ? p.createdAt : p.updatedAt;
      for (const c of children) {
        const ck = keys.get(c)!;
        if (desc ? ck > key : ck < key) key = ck;
      }
      keys.set(node, key);
      out.push(node);
    }
    return out.sort(cmp);
  };
  return walk(null);
}

/* ================= 单条 .md 格式 ================= */

/** front matter 的值一律用 JSON 编码(同时是合法 YAML);正文原样保存,不增删任何字符 */
export function toMarkdown(p: PromptDto): string {
  const head = [
    ["id", p.id],
    ["title", p.title],
    ["tags", p.tags],
    ["parent", p.parentId],
    ["created", p.createdAt],
    ["updated", p.updatedAt],
  ]
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
    .join("\n");
  return `---\n${head}\n---\n${p.content}`;
}

export interface ParsedPrompt {
  id?: string;
  title?: string;
  tags?: string[];
  parentId?: string | null;
  createdAt?: string;
  updatedAt?: string;
  content: string;
}

const isoOrUndef = (v: unknown) => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : undefined);

/** 解析 .md;没有本项目的 front matter 时整个文件都是正文(支持导入手写的 md) */
export function fromMarkdown(text: string): ParsedPrompt {
  const src = text.replace(/^\uFEFF/, "");
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(src);
  if (!m) return { content: src };
  const meta: Record<string, unknown> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i < 1) continue;
    const raw = line.slice(i + 1).trim();
    let v: unknown = raw;
    try {
      v = JSON.parse(raw);
    } catch {
      /* 手写的裸值 */
    }
    meta[line.slice(0, i).trim()] = v;
  }
  return {
    id: isPromptId(meta.id) ? meta.id : undefined,
    title: typeof meta.title === "string" ? meta.title : undefined,
    tags: meta.tags === undefined ? undefined : cleanTags(typeof meta.tags === "string" ? meta.tags.replace(/^\[|\]$/g, "") : meta.tags),
    parentId: isPromptId(meta.parent) ? meta.parent : null,
    createdAt: isoOrUndef(meta.created),
    updatedAt: isoOrUndef(meta.updated),
    content: src.slice(m[0].length),
  };
}

/* ================= 导出目录与 XML 关系文件 ================= */

export function safeName(s: string): string {
  return s.replace(/[\u0000-\u001f<>:"/\\|?*]+/g, "_").replace(/^[.\s]+|[.\s]+$/g, "").slice(0, 40) || "prompt";
}

const XML_ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

const xmlEsc = (s: string) =>
  s
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replace(/[&<>"\n\r\t]/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : `&#${c.charCodeAt(0)};`));

const xmlUnesc = (s: string) => s.replace(/&(#\d+|amp|lt|gt|quot|apos);/g, (all, e: string) => (e[0] === "#" ? String.fromCodePoint(Math.min(0x10ffff, Number(e.slice(1)))) : (XML_ENT[e] ?? all)));

/** 每棵分支树一个文件夹;prompts.xml 用嵌套的 <prompt> 表达父子关系 */
export function buildExport(list: PromptDto[]): { files: Array<{ path: string; prompt: PromptDto }>; xml: string } {
  const tree = buildTree(list, { q: "", tags: [], match: "any" }, { by: "created", order: "asc" });
  const files: Array<{ path: string; prompt: PromptDto }> = [];
  const lines: string[] = [];
  const walk = (n: PromptNode, folder: string, depth: number) => {
    const { p } = n;
    const path = `${folder}/${safeName(p.title)}-${p.id}.md`;
    files.push({ path, prompt: p });
    const pad = "  ".repeat(depth);
    lines.push(`${pad}<prompt id="${p.id}" file="${xmlEsc(path)}" title="${xmlEsc(p.title)}" created="${p.createdAt}" updated="${p.updatedAt}">`);
    for (const t of p.tags) lines.push(`${pad}  <tag name="${xmlEsc(t)}"/>`);
    for (const c of n.children) walk(c, folder, depth + 1);
    lines.push(`${pad}</prompt>`);
  };
  for (const root of tree) walk(root, `${safeName(root.p.title)}-${root.p.id}`, 1);
  const xml = [`<?xml version="1.0" encoding="UTF-8"?>`, `<promptLibrary version="1" count="${files.length}">`, ...lines, `</promptLibrary>`, ""].join("\n");
  return { files, xml };
}

export interface XmlPrompt {
  id?: string;
  parentId: string | null;
  file: string;
  title?: string;
  tags: string[];
  createdAt?: string;
  updatedAt?: string;
}

export function parseXml(xml: string): XmlPrompt[] {
  const out: XmlPrompt[] = [];
  const stack: XmlPrompt[] = [];
  for (const m of xml.matchAll(/<(\/?)(prompt|tag)(?=[\s/>])([^>]*)>/g)) {
    const [, close, name, rest] = m;
    if (close) {
      if (name === "prompt") stack.pop();
      continue;
    }
    const attr: Record<string, string> = {};
    for (const a of rest.matchAll(/([\w-]+)\s*=\s*"([^"]*)"/g)) attr[a[1]] = xmlUnesc(a[2]);
    if (name === "tag") {
      if (attr.name) stack[stack.length - 1]?.tags.push(attr.name);
      continue;
    }
    const node: XmlPrompt = {
      id: isPromptId(attr.id) ? attr.id : undefined,
      parentId: stack[stack.length - 1]?.id ?? (isPromptId(attr.parent) ? attr.parent : null),
      file: attr.file ?? "",
      title: attr.title,
      tags: [],
      createdAt: isoOrUndef(attr.created),
      updatedAt: isoOrUndef(attr.updated),
    };
    out.push(node);
    if (!/\/\s*$/.test(rest)) stack.push(node);
  }
  return out;
}

/* ================= 导入计划 ================= */

export type ImportMode = "merge" | "overwrite";

export interface ImportPlan {
  writes: PromptDto[];
  deletes: string[];
  added: number;
  updated: number;
  skipped: number;
  /** 智能合并时内容冲突、另存为分支的条数(已计入 added) */
  conflicts: number;
}

/**
 * overwrite:整库替换为导入内容。
 * merge(智能合并,绝不删除或改写已有正文):
 *  - 同 ID 同正文 → 合并标签,标题取较新的一方;
 *  - 同 ID 不同正文 → 库里已有该正文则跳过,否则作为原提示词的分支保存;
 *  - 新 ID 但标题与正文都已存在 → 合并标签(其分支挂到已有记录下);
 *  - 其余直接新增。重复导入同一个包结果不变。
 */
export function planImport(existing: PromptDto[], incoming: PromptDto[], mode: ImportMode, newId: () => string): ImportPlan {
  const plan: ImportPlan = { writes: [], deletes: [], added: 0, updated: 0, skipped: 0, conflicts: 0 };
  const byId = new Map<string, PromptDto>(mode === "merge" ? existing.map((p) => [p.id, { ...p }]) : []);
  const written = new Set<string>();
  const idMap = new Map<string, string>();
  const inById = new Map(incoming.map((p) => [p.id, p]));

  // 父节点先处理,子节点才能拿到它的最终 ID
  const ordered: PromptDto[] = [];
  const seen = new Set<PromptDto>();
  const visit = (p: PromptDto) => {
    if (seen.has(p)) return;
    seen.add(p);
    const parent = p.parentId ? inById.get(p.parentId) : undefined;
    if (parent) visit(parent);
    ordered.push(p);
  };
  incoming.forEach(visit);

  const put = (p: PromptDto) => {
    byId.set(p.id, p);
    written.add(p.id);
  };
  const absorb = (target: PromptDto, from: PromptDto) => {
    const tags = cleanTags([...target.tags, ...from.tags]);
    const title = from.id === target.id && from.updatedAt > target.updatedAt ? from.title : target.title;
    if (tags.length === target.tags.length && title === target.title) {
      plan.skipped++;
      return;
    }
    put({ ...target, tags, title, updatedAt: from.updatedAt > target.updatedAt ? from.updatedAt : target.updatedAt });
    plan.updated++;
  };

  for (const p of ordered) {
    const parentId = p.parentId ? (idMap.get(p.parentId) ?? (byId.has(p.parentId) ? p.parentId : null)) : null;
    const same = byId.get(p.id);
    let conflict = false;
    if (mode === "merge") {
      const values = [...byId.values()];
      const dup =
        same?.content === p.content
          ? same
          : same
            ? values.find((x) => x.content === p.content)
            : values.find((x) => x.content === p.content && x.title === p.title);
      if (dup) {
        idMap.set(p.id, dup.id);
        absorb(dup, p);
        continue;
      }
      conflict = !!same;
    }
    if (byId.size >= PROMPT_LIMITS.count) {
      plan.skipped++;
      continue;
    }
    const id = byId.has(p.id) ? newId() : p.id;
    idMap.set(p.id, id);
    if (conflict) {
      put({ ...p, id, parentId: same!.id, title: `${p.title.slice(0, PROMPT_LIMITS.title - 7)} (导入版本)` });
      plan.conflicts++;
    } else put({ ...p, id, parentId });
    plan.added++;
  }

  // 覆盖模式下父节点可能排在子节点之后(成环数据),最后统一校正
  const final = fixParents([...byId.values()]);
  plan.writes = final.filter((p) => written.has(p.id));
  if (mode === "overwrite") plan.deletes = existing.filter((p) => !byId.has(p.id)).map((p) => p.id);
  return plan;
}
