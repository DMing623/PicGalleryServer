"use client";
// SPDX-License-Identifier: MIT

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import { PROMPT_LIMITS, type PromptDto, type PromptNode } from "@/lib/prompts";
import { navigateApp, useApp } from "../AppProvider";
import { useDialog } from "../DialogProvider";
import { PromptEditor, type EditorTarget } from "./dialogs";
import { CopyButton, FilterBar, notifyPrompts, PromptTree, usePromptFilter, usePrompts } from "./shared";
import { sendToStudio } from "./handoff";

/** 设置 → 其他 → Prompt 记录 */
export default function PromptLibrary({ active = true }: { active?: boolean }) {
  const { me, loading, can } = useApp();
  if (loading) return <p className="muted py-10 text-center text-sm">加载中…</p>;
  if (!me?.user || !can("imagegen")) {
    return (
      <div className="panel mx-auto mt-10 max-w-md rounded-3xl p-10 text-center">
        <p className="font-medium">需要「AI 生图工作台」权限</p>
        <Link href="/login" prefetch className="btn btn-primary mt-4">去登录</Link>
      </div>
    );
  }
  // 换账户时整体重建,上一个账户的数据不会残留
  return <Library key={me.user.id} active={active} />;
}

function Library({ active }: { active: boolean }) {
  const dialog = useDialog();
  const { list, error } = usePrompts(active);
  const state = usePromptFilter(list);
  const [editor, setEditor] = useState<EditorTarget | null>(null);
  const [busy, setBusy] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<PromptDto[]>([]);
  useEffect(() => {
    listRef.current = list ?? [];
  }, [list]);

  const remove = useCallback(
    async (p: PromptDto) => {
      const hasBranch = listRef.current.some((x) => x.parentId === p.id);
      let all = false;
      if (hasBranch) {
        const c = await dialog.choose({
          title: `删除「${p.title}」?`,
          message: "这条提示词有分支。",
          options: [
            { value: "keep", label: "只删它,保留分支", kind: "primary" },
            { value: "all", label: "连同全部分支删除", kind: "danger" },
          ],
        });
        if (!c) return;
        all = c === "all";
      } else if (!(await dialog.confirm({ title: `删除「${p.title}」?`, message: "删除后无法恢复。", confirmText: "删除", danger: true }))) return;
      try {
        await api(`/prompts/${p.id}${all ? "?branches=all" : ""}`, { method: "DELETE" });
      } catch (e) {
        await dialog.alert((e as Error).message, "删除失败");
      }
      notifyPrompts();
    },
    [dialog],
  );

  const actions = useCallback(
    (p: PromptDto) => (
      <>
        <CopyButton text={p.content} />
        <button type="button" className="btn btn-primary !px-2.5 !py-1 text-xs" onClick={() => sendToStudio(p)}>去生图 →</button>
      </>
    ),
    [],
  );
  const more = useCallback(
    (p: PromptDto) => (
      <>
        <button type="button" className="btn !px-2.5 !py-1 text-xs" onClick={() => setEditor({ kind: "edit", prompt: p })}>✎ 编辑</button>
        <button type="button" className="btn !px-2.5 !py-1 text-xs" onClick={() => setEditor({ kind: "branch", from: p })}>⑂ 新建分支</button>
        <button type="button" className="btn btn-danger !px-2.5 !py-1 text-xs" onClick={() => void remove(p)}>删除</button>
      </>
    ),
    [remove],
  );

  async function download(ids?: string[]) {
    setBusy("export");
    try {
      const res = await fetch(`/api/v1/prompts/export${ids ? `?ids=${ids.join(",")}` : ""}`, { credentials: "same-origin" });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error?.message ?? `导出失败 (${res.status})`);
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = `prompts-${new Date().toISOString().slice(0, 10)}.zip`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e) {
      await dialog.alert((e as Error).message, "导出失败");
    } finally {
      setBusy("");
    }
  }

  async function exportPrompts() {
    if (!state.filtering) return download();
    const ids: string[] = [];
    const walk = (n: PromptNode) => {
      if (n.hit) ids.push(n.p.id);
      n.children.forEach(walk);
    };
    state.tree.forEach(walk);
    const c = await dialog.choose({
      title: "导出哪些提示词?",
      options: [
        { value: "all", label: `全部(${listRef.current.length})`, kind: "primary" },
        ...(ids.length && ids.length <= 500 ? [{ value: "hit", label: `仅筛选结果(${ids.length})` }] : []),
      ],
    });
    if (c) await download(c === "hit" ? ids : undefined);
  }

  async function importPicked(file: File) {
    if (file.size > PROMPT_LIMITS.importBytes) return dialog.alert("导入文件不能超过 20MB", "无法导入");
    const mode = await dialog.choose({
      title: `导入「${file.name}」`,
      message: "智能合并:保留现有记录,只添加新内容;同一条内容有改动时另存为分支。覆盖:清空现有记录,整库替换为导入内容。",
      options: [
        { value: "merge", label: "智能合并", kind: "primary" },
        { value: "overwrite", label: "覆盖", kind: "danger" },
      ],
    });
    if (!mode) return;
    if (mode === "overwrite" && listRef.current.length && !(await dialog.confirm({ title: "确认覆盖?", message: `现有的 ${listRef.current.length} 条记录中,不在导入文件里的会被永久删除。建议先导出备份。`, confirmText: "覆盖", danger: true }))) return;
    setBusy("import");
    try {
      const form = new FormData();
      form.append("mode", mode);
      form.append("file", file, file.name);
      const r = await api<{ added: number; updated: number; skipped: number; conflicts: number; removed: number }>("/prompts/import", { method: "POST", body: form });
      notifyPrompts();
      await dialog.alert(
        `新增 ${r.added} 条,更新 ${r.updated} 条,跳过重复 ${r.skipped} 条${r.conflicts ? `,其中 ${r.conflicts} 条内容冲突已存为分支` : ""}${r.removed ? `,删除 ${r.removed} 条` : ""}。`,
        "导入完成",
      );
    } catch (e) {
      await dialog.alert((e as Error).message, "导入失败");
    } finally {
      setBusy("");
    }
  }

  return (
    <div className="mx-auto max-w-3xl space-y-3 px-3">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="btn !px-3 !py-1.5 text-sm" onClick={() => navigateApp("/settings#other")}>← 返回设置</button>
        <h1 className="min-w-[10rem] flex-1 truncate text-lg font-semibold">
          Prompt 记录
          {list && <span className="muted ml-2 text-xs font-normal">{list.length} 条</span>}
        </h1>
        <button type="button" className="btn btn-primary !px-3 !py-1.5 text-sm" onClick={() => setEditor({ kind: "new" })}>＋ 新建</button>
        <button type="button" className="btn !px-3 !py-1.5 text-sm" disabled={!!busy} onClick={() => fileRef.current?.click()}>{busy === "import" ? "导入中…" : "导入"}</button>
        <button type="button" className="btn !px-3 !py-1.5 text-sm" disabled={!!busy || !list?.length} onClick={() => void exportPrompts()}>{busy === "export" ? "导出中…" : "导出"}</button>
        <input
          ref={fileRef}
          type="file"
          accept=".zip,.md,application/zip,text/markdown"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) void importPicked(f);
          }}
        />
      </div>

      <FilterBar state={state} />

      {error && <p className="text-center text-xs text-red-600" role="alert">{error}</p>}
      {!list && !error && <p className="muted py-10 text-center text-sm">加载中…</p>}
      {list && !state.tree.length && (
        <p className="muted panel rounded-2xl py-14 text-center text-sm">{list.length ? "没有符合条件的提示词" : "还没有记录。点「＋ 新建」写下第一条生图提示词。"}</p>
      )}
      <PromptTree nodes={state.tree} actions={actions} more={more} />

      {editor && <PromptEditor target={editor} suggestions={state.tags.map((t) => t.name)} onClose={() => setEditor(null)} />}
    </div>
  );
}
