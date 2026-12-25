"use client";
// SPDX-License-Identifier: MIT

import { useRef, useState } from "react";
import { api } from "@/lib/api";
import { cleanTags, PROMPT_LIMITS, type PromptDto } from "@/lib/prompts";
import { useDialog } from "../DialogProvider";
import { Chips, Field, Modal } from "../studio/parts";
import { FilterBar, notifyPrompts, PromptTree, TagInput, usePromptFilter, usePrompts } from "./shared";

export type EditorTarget =
  | { kind: "new"; content?: string }
  | { kind: "edit"; prompt: PromptDto }
  | { kind: "branch"; from: PromptDto };

/** 新建 / 编辑 / 建分支 */
export function PromptEditor({ target, suggestions, onClose }: { target: EditorTarget; suggestions: string[]; onClose: () => void }) {
  const dialog = useDialog();
  const base = target.kind === "edit" ? target.prompt : target.kind === "branch" ? target.from : null;
  const init = {
    title: target.kind === "edit" ? base!.title : target.kind === "branch" ? `${base!.title} · 分支`.slice(0, PROMPT_LIMITS.title) : "",
    content: base?.content ?? (target.kind === "new" ? (target.content ?? "") : ""),
    tags: base?.tags ?? [],
  };
  const [title, setTitle] = useState(init.title);
  const [content, setContent] = useState(init.content);
  const [tags, setTags] = useState(init.tags);
  const [tagText, setTagText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const asking = useRef(false);

  const close = async () => {
    if (asking.current || busy) return;
    const dirty = title !== init.title || content !== init.content || tags.join("\n") !== init.tags.join("\n");
    if (dirty) {
      asking.current = true;
      const ok = await dialog.confirm({ title: "放弃未保存的修改?", confirmText: "放弃", danger: true });
      asking.current = false;
      if (!ok) return;
    }
    onClose();
  };

  const save = async () => {
    setBusy(true);
    setErr("");
    try {
      const body = { title, content, tags: cleanTags([...tags, tagText]) };
      if (target.kind === "edit") await api(`/prompts/${target.prompt.id}`, { method: "PATCH", json: { ...body, expectedUpdatedAt: target.prompt.updatedAt } });
      else await api("/prompts", { method: "POST", json: { ...body, parentId: target.kind === "branch" ? target.from.id : null } });
      notifyPrompts();
      onClose();
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <Modal
      title={target.kind === "edit" ? "编辑提示词" : target.kind === "branch" ? `基于「${target.from.title}」新建分支` : "新建提示词"}
      onClose={() => void close()}
      footer={
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 text-xs text-red-600" role="alert">{err}</span>
          <button type="button" className="btn" onClick={() => void close()}>取消</button>
          <button type="button" className="btn btn-primary" disabled={busy || !content.trim()} onClick={() => void save()}>{busy ? "保存中…" : "保存"}</button>
        </div>
      }
    >
      <div className="space-y-3 p-0.5">
        <Field label="标题">
          <input className="field" placeholder="留空则取内容开头" maxLength={PROMPT_LIMITS.title} value={title} onChange={(e) => setTitle(e.target.value)} />
        </Field>
        <Field label="提示词" hint={`${content.length} / ${PROMPT_LIMITS.content}`}>
          <textarea className="field min-h-52 resize-y" maxLength={PROMPT_LIMITS.content} value={content} onChange={(e) => setContent(e.target.value)} />
        </Field>
        <Field label="标签">
          <TagInput value={tags} onChange={setTags} suggestions={suggestions} text={tagText} onText={setTagText} />
        </Field>
      </div>
    </Modal>
  );
}

/** 生图页:从 Prompt 记录中挑一条填入文本框 */
export function PromptPicker({ onPick, onClose }: { onPick: (p: PromptDto) => void; onClose: () => void }) {
  const { list, error } = usePrompts(true);
  const state = usePromptFilter(list);
  return (
    <Modal title="从 Prompt 记录导入" onClose={onClose}>
      <div className="space-y-3 p-0.5">
        <FilterBar state={state} />
        {error && <p className="text-xs text-red-600">{error}</p>}
        {!list && !error && <p className="muted py-8 text-center text-sm">加载中…</p>}
        {list && !state.tree.length && <p className="muted py-8 text-center text-sm">{list.length ? "没有符合条件的提示词" : "还没有记录,可在「设置 → 其他 → Prompt 记录」中添加"}</p>}
        <PromptTree
          nodes={state.tree}
          actions={(p) => (
            <button type="button" className="btn btn-primary !px-2.5 !py-1 text-xs" onClick={() => onPick(p)}>使用此提示词</button>
          )}
        />
      </div>
    </Modal>
  );
}

type SaveMode = "new" | "overwrite" | "branch";

/** 生图页:把文本框里的提示词存回记录(覆盖原条目 / 作为分支 / 新建) */
export function SaveToLibrary({ content, sourceId, onSaved, onClose }: { content: string; sourceId: string; onSaved: (p: PromptDto) => void; onClose: () => void }) {
  const { list, error } = usePrompts(true);
  const source = list?.find((p) => p.id === sourceId);
  return (
    <Modal title="保存到 Prompt 记录" onClose={onClose}>
      {!list ? (
        <p className="muted py-8 text-center text-sm">{error || "加载中…"}</p>
      ) : (
        <SaveForm content={content} source={source} suggestions={[...new Set(list.flatMap((p) => p.tags))]} onSaved={onSaved} onClose={onClose} />
      )}
    </Modal>
  );
}

function SaveForm({ content, source, suggestions, onSaved, onClose }: { content: string; source?: PromptDto; suggestions: string[]; onSaved: (p: PromptDto) => void; onClose: () => void }) {
  const [mode, setMode] = useState<SaveMode>(source ? "branch" : "new");
  const branchTitle = source ? `${source.title} · 分支`.slice(0, PROMPT_LIMITS.title) : "";
  const [title, setTitle] = useState(branchTitle);
  const [tags, setTags] = useState(source?.tags ?? []);
  const [tagText, setTagText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const pickMode = (m: string) => {
    setMode(m as SaveMode);
    setTitle(m === "overwrite" ? (source?.title ?? "") : m === "branch" ? branchTitle : "");
  };

  const save = async () => {
    setBusy(true);
    setErr("");
    try {
      const body = { title, content, tags: cleanTags([...tags, tagText]) };
      const p =
        mode === "overwrite" && source
          ? await api<PromptDto>(`/prompts/${source.id}`, { method: "PATCH", json: { ...body, expectedUpdatedAt: source.updatedAt } })
          : await api<PromptDto>("/prompts", { method: "POST", json: { ...body, parentId: mode === "branch" ? source?.id : null } });
      notifyPrompts();
      onSaved(p);
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3 p-0.5">
      {source && (
        <Field label="保存方式" hint={`来源:${source.title}`}>
          <Chips label="保存方式" value={mode} onChange={pickMode} options={[["branch", "作为分支"], ["overwrite", "覆盖原提示词"], ["new", "新建独立记录"]]} />
        </Field>
      )}
      <Field label="标题">
        <input className="field" placeholder="留空则取内容开头" maxLength={PROMPT_LIMITS.title} value={title} onChange={(e) => setTitle(e.target.value)} />
      </Field>
      <Field label="标签">
        <TagInput value={tags} onChange={setTags} suggestions={suggestions} text={tagText} onText={setTagText} />
      </Field>
      <pre className="pbody !max-h-32">{content}</pre>
      {err && <p className="text-xs text-red-600" role="alert">{err}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn" onClick={onClose}>取消</button>
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void save()}>{busy ? "保存中…" : mode === "overwrite" ? "覆盖保存" : "保存"}</button>
      </div>
    </div>
  );
}
