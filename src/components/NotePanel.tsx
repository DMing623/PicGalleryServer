"use client";
// SPDX-License-Identifier: MIT

import { Icon } from "./Icon";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { copyText } from "@/lib/jobs";
import { STOP_BUBBLE, useModalLock } from "@/lib/modal-lock";

/**
 * 详情页的「备注」:不再作为基本信息表格里的一行(备注很长时手机上表格会被撑得难以阅读),而是独立成项:
 *  - `NoteCard`:详情面板里的独立卡片——标题行(字数 / 复制 / 浏览·编辑)+ 最多 4 行的预览;
 *  - `NoteModal`:点「浏览 / 编辑」弹出的居中毛玻璃弹窗,背后整屏模糊遮罩;可完整浏览长备注、切换到编辑、复制。
 * 两者都是受控组件:草稿、保存(乐观更新 + 失败回滚)与关闭前的「放弃修改」确认都在 Viewer.tsx 里。
 */

export const NOTE_MAX = 5000;

/** 备注是公开属性:能看到该文件的人(相册公开时包括游客)都能读;只有具备编辑权限的账户能改 */
export const NOTE_PUBLIC_HINT = "备注是公开属性:能看到此文件的人(相册公开时包括游客)都可以查看;只有具备编辑权限的账户才能修改。";

/** 复制按钮:优先 Clipboard API,不可用(非 HTTPS 等)时回退 execCommand;点击后短暂显示对勾 */
export function NoteCopyButton({ text, className = "btn !px-2 !py-0.5 text-xs" }: { text: string; className?: string }) {
  const [state, setState] = useState<"idle" | "ok" | "fail">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  return (
    <button
      type="button"
      className={className}
      disabled={!text}
      title={text ? "复制全部备注" : "没有可复制的备注"}
      onClick={async () => {
        const ok = await copyText(text);
        setState(ok ? "ok" : "fail");
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setState("idle"), 1600);
      }}
    >
      {state === "ok" ? "✓ 已复制" : state === "fail" ? "复制失败" : "⧉ 复制"}
    </button>
  );
}

export function NoteCard({
  note,
  canEdit,
  loading,
  onOpen,
}: {
  note: string;
  canEdit: boolean;
  /** 详情还没加载完 */
  loading: boolean;
  /** edit=true:直接以编辑状态打开弹窗 */
  onOpen: (edit: boolean) => void;
}) {
  const long = note.length > 140 || note.split("\n").length > 4;
  return (
    <section className="panel cv-item rounded-2xl p-3" aria-label="备注">
      <div className="flex items-center gap-2">
        <h4 className="text-sm font-semibold">备注</h4>
        <span className="chip !py-0 text-[10px]" title={NOTE_PUBLIC_HINT}>
          公开
        </span>
        {note && <span className="muted text-[11px]">{note.length} 字</span>}
        <span className="flex-1" />
        <NoteCopyButton text={note} />
        <button type="button" className="btn !px-2 !py-0.5 text-xs" onClick={() => onOpen(false)} disabled={loading} title="在弹窗中完整浏览与编辑备注" aria-label="浏览或编辑备注">
          ⤢ {canEdit ? "浏览 / 编辑" : "浏览"}
        </button>
      </div>
      {loading ? (
        <p className="muted mt-2 text-[13px]">…</p>
      ) : note ? (
        <button type="button" className="mt-2 block w-full cursor-pointer text-left" onClick={() => onOpen(false)} aria-label="展开备注全文">
          <p className="line-clamp-4 whitespace-pre-wrap break-words text-[13px] leading-relaxed">{note}</p>
          {long && (
            <span className="mt-1 block text-[11px]" style={{ color: "var(--accent)" }}>
              展开全文 ›
            </span>
          )}
        </button>
      ) : (
        <p className="muted mt-2 text-[13px]">
          暂无备注
          {canEdit && (
            <button type="button" className="ml-2 underline underline-offset-2" style={{ color: "var(--accent)" }} onClick={() => onOpen(true)}>
              ＋ 添加备注
            </button>
          )}
        </p>
      )}
    </section>
  );
}

export function NoteModal({
  fileName,
  saved,
  draft,
  editing,
  canEdit,
  error,
  suspendKeys,
  onDraft,
  onEdit,
  onCancelEdit,
  onSave,
  onClose,
}: {
  fileName: string;
  /** 已保存的备注 */
  saved: string;
  draft: string;
  editing: boolean;
  canEdit: boolean;
  error: string;
  /** 有确认框在上层时暂停本弹窗的快捷键,避免同一次 Esc 同时关掉两层 */
  suspendKeys: boolean;
  onDraft: (v: string) => void;
  onEdit: () => void;
  onCancelEdit: () => void;
  onSave: () => void;
  onClose: () => void;
}) {
  const area = useRef<HTMLTextAreaElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  useModalLock(overlay);
  const cbs = useRef({ editing, suspendKeys, onCancelEdit, onSave, onClose });
  useEffect(() => {
    cbs.current = { editing, suspendKeys, onCancelEdit, onSave, onClose };
  });

  // 快捷键走 window 捕获阶段:先于查看器自己的 Esc / 方向键处理,且不让事件继续传给它
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const c = cbs.current;
      if (c.suspendKeys) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (c.editing) c.onCancelEdit();
        else c.onClose();
      } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && c.editing) {
        e.preventDefault();
        e.stopPropagation();
        c.onSave();
      }
    };
    window.addEventListener("keydown", h, true);
    return () => window.removeEventListener("keydown", h, true);
  }, []);

  // 进入编辑:聚焦并把光标放到末尾
  useEffect(() => {
    if (!editing) return;
    const el = area.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [editing]);

  if (typeof document === "undefined") return null;
  const near = draft.length > NOTE_MAX - 200;
  return createPortal(
    <div
      ref={overlay}
      {...STOP_BUBBLE}
      className="fixed inset-0 z-[200] flex items-center justify-center px-3"
      style={{ paddingTop: "calc(env(safe-area-inset-top, 0px) + 12px)", paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 12px)" }}
      role="dialog"
      aria-modal="true"
      aria-label="备注"
    >
      {/* 背后内容整屏模糊:先压暗再高斯模糊,弹窗文字清晰可读 */}
      <div className="absolute inset-0 bg-black/45 backdrop-blur-xl" style={{ WebkitBackdropFilter: "blur(20px)" }} onClick={() => (editing ? onCancelEdit() : onClose())} />
      <div
        className="glass-strong fade-in relative flex w-full max-w-2xl flex-col overflow-hidden rounded-3xl text-[var(--fg)] shadow-2xl"
        style={{ maxHeight: "100%", height: editing ? "min(78vh, 640px)" : undefined }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-line/50 px-5 py-3">
          <Icon name="note" size={16} />
          <div className="min-w-0 flex-1">
            <h3 className="text-base font-semibold leading-tight">{editing ? "编辑备注" : "备注"}</h3>
            <p className="muted truncate text-[11px]" title={fileName}>
              {fileName}
              {canEdit ? "" : " · 只读"}
            </p>
          </div>
          <button type="button" className="btn !px-2.5 !py-1 text-xs" onClick={onClose} aria-label="关闭">
            ✕
          </button>
        </div>

        {editing ? (
          <div className="flex min-h-0 flex-1 flex-col p-4">
            <textarea
              ref={area}
              className="field min-h-[40vh] w-full flex-1 resize-none text-[14px] leading-relaxed"
              value={draft}
              maxLength={NOTE_MAX}
              placeholder="公开备注:相册公开时游客也能看到;仅用于展示,不会写入原文件"
              onChange={(e) => onDraft(e.target.value)}
            />
          </div>
        ) : (
          <div className="min-h-0 flex-1 select-text overflow-y-auto overscroll-contain px-5 py-4" style={{ WebkitOverflowScrolling: "touch" }}>
            {saved ? <p className="whitespace-pre-wrap break-words text-[14px] leading-relaxed">{saved}</p> : <p className="muted text-sm">暂无备注{canEdit ? ",点下方「编辑」添加" : ""}</p>}
          </div>
        )}

        {editing && <p className="muted shrink-0 px-5 pb-1 text-[11px]"><Icon name="globe" size={12} /> {NOTE_PUBLIC_HINT}</p>}

        {error && (
          <p role="alert" className="shrink-0 px-5 pb-1 text-xs text-red-600">
            {error}
          </p>
        )}

        <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-line/50 px-5 py-3">
          {editing ? (
            <>
              <span className={`text-xs ${near ? "text-red-600" : "muted"}`}>
                {draft.length} / {NOTE_MAX}
              </span>
              <span className="muted hidden text-[11px] sm:inline">Ctrl / ⌘ + Enter 保存</span>
              <span className="flex-1" />
              <button type="button" className="btn !py-1 text-xs" onClick={onCancelEdit}>
                取消
              </button>
              <button type="button" className="btn btn-primary !py-1 text-xs" onClick={onSave}>
                保存
              </button>
            </>
          ) : (
            <>
              <span className="muted text-xs">{saved ? `${saved.length} 字` : ""}</span>
              <span className="flex-1" />
              <NoteCopyButton text={saved} className="btn !py-1 text-xs" />
              {canEdit && (
                <button type="button" className="btn btn-primary !py-1 text-xs" onClick={onEdit}>
                  ✎ 编辑
                </button>
              )}
              <button type="button" className="btn !py-1 text-xs" onClick={onClose}>
                关闭
              </button>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
