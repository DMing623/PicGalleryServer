// SPDX-License-Identifier: MIT
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { cleanTags, cleanTitle, fixParents, fromMarkdown, isPromptId, PROMPT_LIMITS, toMarkdown, type PromptDto } from "@/lib/prompts";
import { dirs } from "../config";
import { ApiError, E } from "../http";

/**
 * Prompt 记录的存储:每条一个 Markdown 文件 DATA_DIR/prompts/<用户 id>/<提示词 id>.md,
 * 文件即唯一数据源(不入库)。按账户分目录,天然隔离;写入走「临时文件 + rename」,
 * 同一账户的写操作(及导出)串行化。
 */

const g = globalThis as unknown as { __pgsPromptLocks?: Map<string, Promise<unknown>> };
const locks = (g.__pgsPromptLocks ??= new Map());

export function withPromptLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const run = (locks.get(userId) ?? Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => undefined);
  locks.set(userId, tail);
  void tail.then(() => locks.get(userId) === tail && locks.delete(userId));
  return run;
}

export function userDir(userId: string): string {
  if (!/^[\w-]{1,64}$/.test(userId)) throw E.badRequest("账户标识无效");
  return path.join(dirs.prompts, userId);
}

export const promptFile = (userId: string, id: string) => path.join(userDir(userId), `${id}.md`);

export const newPromptId = () => randomBytes(6).toString("hex");

export async function readPrompts(userId: string): Promise<PromptDto[]> {
  const dir = userDir(userId);
  const names = await fs.readdir(dir).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return [] as string[];
    throw e;
  });
  const out: PromptDto[] = [];
  for (let i = 0; i < names.length; i += 64) {
    const batch = await Promise.all(
      names.slice(i, i + 64).map(async (name): Promise<PromptDto | null> => {
        const id = name.slice(0, -3);
        if (!name.endsWith(".md") || !isPromptId(id)) return null;
        try {
          const file = path.join(dir, name);
          const m = fromMarkdown(await fs.readFile(file, "utf8"));
          const createdAt = m.createdAt ?? (await fs.stat(file)).mtime.toISOString();
          return {
            id,
            title: cleanTitle(m.title, m.content),
            content: m.content,
            tags: m.tags ?? [],
            parentId: m.parentId ?? null,
            createdAt,
            updatedAt: m.updatedAt ?? createdAt,
          };
        } catch {
          return null; // 刚被删除或不可读:跳过,不影响整库
        }
      }),
    );
    for (const p of batch) if (p) out.push(p);
  }
  return fixParents(out);
}

export async function writePrompt(userId: string, p: PromptDto): Promise<void> {
  await fs.mkdir(userDir(userId), { recursive: true });
  const file = promptFile(userId, p.id);
  const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await fs.writeFile(tmp, toMarkdown(p), { encoding: "utf8", mode: 0o600 });
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

export const removePromptFile = (userId: string, id: string) => fs.rm(promptFile(userId, id), { force: true });

function checkContent(v: unknown): string {
  if (typeof v !== "string" || !v.trim()) throw E.badRequest("提示词内容不能为空");
  if (v.length > PROMPT_LIMITS.content) throw E.badRequest(`提示词内容不能超过 ${PROMPT_LIMITS.content} 字`);
  return v;
}

export async function getPrompt(userId: string, id: string): Promise<PromptDto> {
  const p = (await readPrompts(userId)).find((x) => x.id === id);
  if (!p) throw E.notFound("提示词不存在或已删除");
  return p;
}

export function createPrompt(userId: string, b: Record<string, unknown>): Promise<PromptDto> {
  const content = checkContent(b.content);
  return withPromptLock(userId, async () => {
    const all = await readPrompts(userId);
    if (all.length >= PROMPT_LIMITS.count) throw E.badRequest(`最多保存 ${PROMPT_LIMITS.count} 条提示词`);
    const parentId = typeof b.parentId === "string" && b.parentId ? b.parentId : null;
    if (parentId && !all.some((x) => x.id === parentId)) throw E.notFound("原提示词不存在或已删除");
    const now = new Date().toISOString();
    const p: PromptDto = { id: newPromptId(), title: cleanTitle(b.title, content), content, tags: cleanTags(b.tags), parentId, createdAt: now, updatedAt: now };
    await writePrompt(userId, p);
    return p;
  });
}

/** 部分更新;带 expectedUpdatedAt 时做乐观并发检查(多端同时编辑不会静默互相覆盖) */
export function updatePrompt(userId: string, id: string, b: Record<string, unknown>): Promise<PromptDto> {
  return withPromptLock(userId, async () => {
    const cur = (await readPrompts(userId)).find((x) => x.id === id);
    if (!cur) throw E.notFound("提示词不存在或已删除");
    if (typeof b.expectedUpdatedAt === "string" && b.expectedUpdatedAt !== cur.updatedAt) {
      throw new ApiError(409, "conflict", "该提示词已在别处被修改,请刷新后重试");
    }
    const next: PromptDto = { ...cur };
    if (b.content !== undefined) next.content = checkContent(b.content);
    if (b.title !== undefined) next.title = cleanTitle(b.title, next.content);
    if (b.tags !== undefined) next.tags = cleanTags(b.tags);
    next.updatedAt = new Date().toISOString();
    await writePrompt(userId, next);
    return next;
  });
}

/** withBranches 连同全部分支删除;否则分支上移一层(挂到被删条目的父级) */
export function deletePrompt(userId: string, id: string, withBranches: boolean): Promise<{ deleted: number }> {
  return withPromptLock(userId, async () => {
    const all = await readPrompts(userId);
    const cur = all.find((x) => x.id === id);
    if (!cur) throw E.notFound("提示词不存在或已删除");
    const doomed = new Set([id]);
    if (withBranches) {
      for (let grew = true; grew; ) {
        grew = false;
        for (const p of all) {
          if (p.parentId && doomed.has(p.parentId) && !doomed.has(p.id)) {
            doomed.add(p.id);
            grew = true;
          }
        }
      }
    } else {
      for (const p of all) if (p.parentId === id) await writePrompt(userId, { ...p, parentId: cur.parentId });
    }
    for (const d of doomed) await removePromptFile(userId, d);
    return { deleted: doomed.size };
  });
}

export async function deletePromptsForUser(userId: string): Promise<void> {
  await withPromptLock(userId, () => fs.rm(userDir(userId), { recursive: true, force: true }));
}
