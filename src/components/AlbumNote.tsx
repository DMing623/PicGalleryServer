"use client";
// SPDX-License-Identifier: MIT

import { Icon } from "./Icon";
import { useRef, useState } from "react";
import { api } from "@/lib/api";
import Markdown from "./Markdown";
import { NoteCopyButton } from "./NotePanel";

/** 相册备注上限(与服务端 `albums.ts#ALBUM_NOTE_MAX` 一致) */
export const ALBUM_NOTE_MAX = 5000;

/**
 * 相册详情顶部面板最底部的「备注」:默认折叠,点标题行展开;展开后可浏览全文、复制,有 `album.manage` 权限时带「编辑」按钮。
 * 只用在完整详情头部,**不要**放进滚动后弹出的常驻相册路径栏(`.albumbar`)。
 * 备注存放在 `pgs_albums.description`(沿用原列,免迁移)。
 */
export default function AlbumNote({ code, note, canEdit, onSaved }: { code: string; note: string; canEdit: boolean; onSaved: () => void | Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const area = useRef<HTMLTextAreaElement>(null);

  // 没有备注且无权编辑:整块不显示
  if (!note && !canEdit) return null;

  const startEdit = () => {
    setDraft(note);
    setErr("");
    setOpen(true);
    setEditing(true);
    setTimeout(() => area.current?.focus(), 0);
  };
  const cancel = () => {
    setEditing(false);
    setErr("");
  };
  const save = async () => {
    const next = draft.trim();
    if (next === note.trim()) {
      setEditing(false);
      return;
    }
    setBusy(true);
    setErr("");
    try {
      await api(`/albums/${code}`, { method: "PATCH", json: { description: next } });
      await onSaved();
      setEditing(false);
    } catch (e) {
      setErr((e as Error).message || "保存失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-2 border-t pt-1.5" style={{ borderColor: "color-mix(in srgb, var(--border) 80%, transparent)" }}>
      <div className="flex items-center gap-2">
        <button
          type="button"
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-lg py-1 text-left text-sm"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          title={open ? "收起备注" : "展开备注"}
        >
          <span aria-hidden className="muted inline-block w-3 text-xs transition-transform" style={{ transform: open ? "rotate(90deg)" : "none" }}><Icon name="chevronRight" size={12} /></span>
          <span className="font-medium">备注</span>
          {note ? <span className="muted shrink-0 text-[11px]">{note.length} 字</span> : <span className="muted shrink-0 text-[11px]">暂无</span>}
        </button>
        {open && !editing && (
          <>
            {note && <NoteCopyButton text={note} />}
            {canEdit && (
              <button type="button" className="btn !px-2 !py-0.5 text-xs" onClick={startEdit} aria-label="编辑相册备注" title="编辑相册备注">
                ✎ 编辑
              </button>
            )}
          </>
        )}
      </div>
      {open && (
        <div className="pb-1 pt-1">
          {editing ? (
            <div>
              <textarea
                ref={area}
                className="field min-h-28 resize-y leading-relaxed"
                value={draft}
                maxLength={ALBUM_NOTE_MAX}
                placeholder="给这个相册写点备注…"
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") cancel();
                  else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) void save();
                }}
                disabled={busy}
              />
              <div className="mt-1.5 flex items-center gap-2">
                <span className="muted text-[11px]">{draft.length}/{ALBUM_NOTE_MAX} · Ctrl/⌘+Enter 保存</span>
                <span className="flex-1" />
                <button type="button" className="btn !px-2.5 !py-1 text-xs" onClick={cancel} disabled={busy}>取消</button>
                <button type="button" className="btn btn-primary !px-2.5 !py-1 text-xs" onClick={() => void save()} disabled={busy}>{busy ? "保存中…" : "保存"}</button>
              </div>
              {err && <p className="mt-1 text-xs" style={{ color: "#c0392b" }}>{err}</p>}
            </div>
          ) : note ? (
            <Markdown text={note} className="break-words text-sm leading-relaxed" />
          ) : (
            <p className="muted text-sm">还没有备注,点「编辑」添加。</p>
          )}
        </div>
      )}
    </div>
  );
}
