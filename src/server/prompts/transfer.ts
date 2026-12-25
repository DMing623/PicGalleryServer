// SPDX-License-Identifier: MIT
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { configure, Uint8ArrayReader, ZipReader, type FileEntry } from "@zip.js/zip.js";
import { buildExport, cleanTags, cleanTitle, fromMarkdown, isPromptId, parseXml, planImport, PROMPT_LIMITS, type ImportMode, type ParsedPrompt, type PromptDto, type XmlPrompt } from "@/lib/prompts";
import { writeZip, type ZipSource } from "../archive/zipwrite";
import { dirs } from "../config";
import { ApiError, E } from "../http";
import type { UploadedTmp } from "../media/upload";
import { newPromptId, promptFile, readPrompts, removePromptFile, withPromptLock, writePrompt } from "./store";

/** Prompt 记录的导出(复用打包分享的 ZIP 写入器)与导入(ZIP 或单个 .md)。 */

const MAX_ENTRIES = PROMPT_LIMITS.count * 2 + 100;
/** 单个条目与解压总量上限(防 zip 炸弹) */
const MAX_ENTRY = 512 * 1024;
const MAX_TOTAL = 64 * 1024 * 1024;

/** ids 非空时只导出这些条目(父级不在其中的条目按根导出) */
export function exportZip(userId: string, ids?: Set<string>): Promise<Response> {
  return withPromptLock(userId, async () => {
    const all = await readPrompts(userId);
    const list = ids ? all.filter((p) => ids.has(p.id)) : all;
    if (!list.length) throw E.badRequest("没有可导出的提示词");
    const { files, xml } = buildExport(list);
    await fs.mkdir(dirs.tmp, { recursive: true });
    const base = path.join(dirs.tmp, `prompts-${randomBytes(8).toString("hex")}`);
    const xmlPath = `${base}.xml`;
    const zipPath = `${base}.zip`;
    try {
      await fs.writeFile(xmlPath, xml, "utf8");
      const src = (name: string, file: string, mtime: Date): ZipSource => ({ name, mtime, open: async () => ({ path: file, cleanup: async () => undefined }) });
      await writeZip(zipPath, [src("prompts.xml", xmlPath, new Date()), ...files.map((f) => src(f.path, promptFile(userId, f.prompt.id), new Date(f.prompt.updatedAt)))]);
      const data = await fs.readFile(zipPath);
      const stamp = new Date().toISOString().slice(0, 10);
      return new Response(new Uint8Array(data), {
        headers: {
          "content-type": "application/zip",
          "content-length": String(data.length),
          "content-disposition": `attachment; filename="prompts-${stamp}.zip"`,
          "cache-control": "no-store",
        },
      });
    } finally {
      await Promise.all([fs.rm(xmlPath, { force: true }), fs.rm(zipPath, { force: true })]);
    }
  });
}

/** 读取单个条目,超过上限立即中止(不信任 ZIP 头里声明的大小) */
async function entryText(entry: FileEntry, budget: { left: number }): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  await entry.getData(
    new WritableStream<Uint8Array>({
      write(c) {
        size += c.length;
        budget.left -= c.length;
        if (size > MAX_ENTRY || budget.left < 0) throw new Error("too large");
        chunks.push(c.slice());
      },
    }),
  );
  return Buffer.concat(chunks).toString("utf8");
}

function toPrompt(md: ParsedPrompt, x: XmlPrompt | undefined, fallbackTitle: string): PromptDto | null {
  const content = md.content.slice(0, PROMPT_LIMITS.content);
  if (!content.trim()) return null;
  const createdAt = x?.createdAt ?? md.createdAt ?? new Date().toISOString();
  const id = x?.id ?? md.id;
  return {
    id: isPromptId(id) ? id : newPromptId(),
    title: cleanTitle(x?.title ?? md.title ?? fallbackTitle, content),
    content,
    tags: cleanTags(x ? x.tags : (md.tags ?? [])),
    parentId: x ? x.parentId : (md.parentId ?? null),
    createdAt,
    updatedAt: x?.updatedAt ?? md.updatedAt ?? createdAt,
  };
}

const baseTitle = (name: string) => path.posix.basename(name).replace(/\.md$/i, "").replace(/-[a-f0-9]{12}$/, "");

async function parseArchive(data: Uint8Array): Promise<PromptDto[]> {
  configure({ useWebWorkers: false });
  const reader = new ZipReader(new Uint8ArrayReader(data));
  try {
    const entries = await reader.getEntries();
    if (entries.length > MAX_ENTRIES) throw E.badRequest("压缩包内文件过多");
    const files = new Map<string, FileEntry>();
    for (const e of entries) {
      if (e.directory || e.filename.startsWith("__MACOSX/") || path.posix.basename(e.filename).startsWith("._")) continue;
      if (e.encrypted) throw E.badRequest("不支持加密的压缩包");
      files.set(e.filename.replace(/\\/g, "/"), e);
    }
    const budget = { left: MAX_TOTAL };
    const xmlName = [...files.keys()].filter((n) => path.posix.basename(n) === "prompts.xml").sort((a, b) => a.length - b.length)[0];
    const out: PromptDto[] = [];
    const used = new Set<string>();
    if (xmlName) {
      const prefix = xmlName.slice(0, -"prompts.xml".length);
      for (const x of parseXml(await entryText(files.get(xmlName)!, budget))) {
        const name = prefix + x.file;
        const e = files.get(name);
        if (!e || used.has(name)) continue;
        used.add(name);
        const p = toPrompt(fromMarkdown(await entryText(e, budget)), x, baseTitle(name));
        if (p) out.push(p);
      }
    }
    // 没有 XML,或用户手工往包里添加的 md:按文件自身的 front matter 导入
    for (const [name, e] of files) {
      if (used.has(name) || !/\.md$/i.test(name)) continue;
      const p = toPrompt(fromMarkdown(await entryText(e, budget)), undefined, baseTitle(name));
      if (p) out.push(p);
    }
    return out;
  } finally {
    await reader.close().catch(() => undefined);
  }
}

export async function importFile(userId: string, file: UploadedTmp, mode: ImportMode) {
  if (file.truncated) throw E.payloadTooLarge("导入文件不能超过 20MB");
  const data = await fs.readFile(file.tmp);
  let incoming: PromptDto[];
  if (/\.md$/i.test(file.name)) {
    const p = toPrompt(fromMarkdown(data.toString("utf8")), undefined, baseTitle(file.name));
    incoming = p ? [p] : [];
  } else {
    try {
      incoming = await parseArchive(new Uint8Array(data));
    } catch (e) {
      if (e instanceof ApiError) throw e;
      throw E.badRequest("无法解析压缩包(文件损坏、格式不支持或解压后过大)");
    }
  }
  if (!incoming.length) throw E.badRequest("没有找到可导入的提示词(.md)");
  // 包内重复 ID(手工复制的文件)换新 ID,避免互相覆盖
  const ids = new Set<string>();
  for (const p of incoming) {
    if (ids.has(p.id)) p.id = newPromptId();
    ids.add(p.id);
  }
  return withPromptLock(userId, async () => {
    const plan = planImport(await readPrompts(userId), incoming, mode, newPromptId);
    // 先写后删:中途失败时旧数据仍在
    for (const p of plan.writes) await writePrompt(userId, p);
    for (const id of plan.deletes) await removePromptFile(userId, id);
    return { added: plan.added, updated: plan.updated, skipped: plan.skipped, conflicts: plan.conflicts, removed: plan.deletes.length };
  });
}
