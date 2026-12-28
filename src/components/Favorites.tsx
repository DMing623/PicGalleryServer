"use client";
// SPDX-License-Identifier: MIT

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "@/lib/api";
import { favChanged, favToast, unfav, useFav, toggleFav } from "@/lib/favstore";
import { STOP_BUBBLE, useModalLock } from "@/lib/modal-lock";
import { useDialog } from "./DialogProvider";

export interface FolderInfo {
  id: string;
  name: string;
  count: number;
}
export interface FolderList {
  folders: FolderInfo[];
  total: number;
  uncategorized: number;
}

/** 心形图标(实心 = 已收藏) */
export function HeartIcon({ filled, size = 16 }: { filled: boolean; size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill={filled ? "currentColor" : "none"} stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 20.5s-7.5-4.6-9.4-9.3C1.2 7.8 3.3 4.5 6.6 4.5c2 0 3.4 1.1 5.4 3.2 2-2.1 3.4-3.2 5.4-3.2 3.3 0 5.4 3.3 4 6.7-1.9 4.7-9.4 9.3-9.4 9.3z" />
    </svg>
  );
}

/** 瓦片 / 查看器上的收藏按钮 */
export function FavHeart({ id, name, fav, className = "" }: { id: string; name: string; fav?: boolean; className?: string }) {
  const on = useFav(id, fav);
  return (
    <button
      type="button"
      className={`${className} ${on ? "on" : ""}`}
      aria-label={on ? "已收藏(点击修改分类或取消)" : "收藏"}
      aria-pressed={on}
      title={on ? "已收藏 · 点击修改分类 / 取消收藏" : "收藏"}
      onClick={(e) => {
        e.stopPropagation();
        void toggleFav(id, name, fav);
      }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <HeartIcon filled={on} size={className.includes("favbtn") ? 15 : 18} />
    </button>
  );
}

/** 居中毛玻璃弹窗外壳(Portal 到 body;点击蒙版关闭) */
export function Sheet({ title, onClose, children, footer, z = 250, wide = false }: { title: React.ReactNode; onClose: () => void; children: React.ReactNode; footer?: React.ReactNode; z?: number; wide?: boolean }) {
  const [shown, setShown] = useState(false);
  const overlay = useRef<HTMLDivElement>(null);
  useModalLock(overlay);
  useEffect(() => {
    const id = requestAnimationFrame(() => setShown(true));
    const h = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", h, true);
    return () => {
      cancelAnimationFrame(id);
      window.removeEventListener("keydown", h, true);
    };
  }, [onClose]);
  const node = (
    <div ref={overlay} {...STOP_BUBBLE} className="fixed inset-0 grid place-items-center p-3" style={{ zIndex: z }} role="dialog" aria-modal="true">
      <div
        className="absolute inset-0 transition-opacity duration-200"
        style={{ background: "color-mix(in srgb, var(--fg) 32%, transparent)", backdropFilter: "blur(10px)", WebkitBackdropFilter: "blur(10px)", opacity: shown ? 1 : 0 }}
        onClick={onClose}
      />
      <div
        className={`glass-strong relative flex max-h-[min(86vh,640px)] w-full ${wide ? "max-w-md" : "max-w-sm"} flex-col overflow-hidden rounded-3xl shadow-2xl transition-all duration-200`}
        style={{ opacity: shown ? 1 : 0, transform: shown ? "none" : "translateY(10px) scale(.98)" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-center gap-2 px-4 pt-3.5">
          <h3 className="min-w-0 flex-1 truncate text-base font-semibold">{title}</h3>
          <button className="btn !px-2.5 !py-1 text-xs" onClick={onClose} aria-label="关闭">
            ✕
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-2.5">{children}</div>
        {footer && <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-line/60 px-4 py-2.5">{footer}</div>}
      </div>
    </div>
  );
  return typeof document === "undefined" ? null : createPortal(node, document.body);
}

/** 新建分类的内联输入行 */
export function NewFolderRow({ onCreated }: { onCreated: (f: FolderInfo) => void }) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  async function create() {
    const n = name.trim();
    if (!n || busy) return;
    setBusy(true);
    setErr("");
    try {
      const f = await api<FolderInfo>("/favorites/folders", { method: "POST", json: { name: n } });
      setName("");
      onCreated(f);
      favChanged();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div>
      <div className="flex gap-1.5">
        <input
          className="field !py-1.5 text-sm"
          placeholder="新建分类名称…"
          value={name}
          maxLength={30}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && void create()}
        />
        <button className="btn btn-primary shrink-0 !py-1.5 text-sm" disabled={!name.trim() || busy} onClick={() => void create()}>
          ＋ 创建
        </button>
      </div>
      {err && <p className="mt-1 text-xs text-red-600">{err}</p>}
    </div>
  );
}

/**
 * 全局「收藏归类」面板宿主(Shell 里挂一次):响应 `pgs:favpick`,
 * 勾选分类立即保存(可多选;不勾选 = 未分类),可新建分类、取消收藏。同时承载轻量提示 `pgs:favtoast`。
 */
export function FavPickerHost() {
  const [target, setTarget] = useState<{ id: string; name: string; added?: boolean } | null>(null);
  const [toast, setToast] = useState("");
  useEffect(() => {
    const onPick = (e: Event) => setTarget((e as CustomEvent).detail);
    let t: ReturnType<typeof setTimeout> | undefined;
    const onToast = (e: Event) => {
      const d = (e as CustomEvent).detail as string | { msg?: string; ms?: number } | undefined;
      setToast(typeof d === "object" && d ? String(d.msg ?? "") : String(d ?? ""));
      clearTimeout(t);
      t = setTimeout(() => setToast(""), typeof d === "object" && d?.ms ? d.ms : 3200);
    };
    window.addEventListener("pgs:favpick", onPick);
    window.addEventListener("pgs:favtoast", onToast);
    return () => {
      window.removeEventListener("pgs:favpick", onPick);
      window.removeEventListener("pgs:favtoast", onToast);
      clearTimeout(t);
    };
  }, []);
  return (
    <>
      {target && <PickerBody key={target.id} target={target} onClose={() => setTarget(null)} />}
      {toast && typeof document !== "undefined" &&
        createPortal(
          <div className="glass-strong pointer-events-none fixed left-1/2 z-[400] max-w-[90vw] -translate-x-1/2 rounded-2xl px-4 py-2 text-center text-sm whitespace-pre-line shadow-lg" style={{ bottom: "calc(env(safe-area-inset-bottom,0px) + 74px)" }} role="status">
            {toast}
          </div>,
          document.body,
        )}
    </>
  );
}

function PickerBody({ target, onClose }: { target: { id: string; name: string; added?: boolean }; onClose: () => void }) {
  const [folders, setFolders] = useState<FolderInfo[] | null>(null);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [err, setErr] = useState("");
  const seq = useRef(0);

  useEffect(() => {
    let dead = false;
    Promise.all([api<FolderList>("/favorites/folders"), api<{ fav: boolean; folders: string[] }>(`/favorites/item/${encodeURIComponent(target.id)}`)])
      .then(([fl, st]) => {
        if (dead) return;
        setFolders(fl.folders);
        setSel(new Set(st.folders));
      })
      .catch((e) => !dead && setErr((e as Error).message));
    return () => {
      dead = true;
    };
  }, [target.id]);

  const save = useCallback(
    async (next: Set<string>) => {
      const mine = ++seq.current;
      setSel(next);
      try {
        await api(`/favorites/item/${encodeURIComponent(target.id)}`, { method: "PUT", json: { folders: [...next] } });
        if (mine === seq.current) {
          setErr("");
          favChanged();
        }
      } catch (e) {
        if (mine === seq.current) setErr((e as Error).message);
      }
    },
    [target.id],
  );
  function toggle(id: string) {
    const next = new Set(sel);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    void save(next);
  }

  async function remove() {
    onClose();
    await unfav(target.id);
    favToast("已取消收藏");
  }

  return (
    <Sheet
      title={
        <span className="flex items-center gap-1.5">
          <span style={{ color: "#e5484d" }}>
            <HeartIcon filled size={18} />
          </span>
          {target.added ? "已加入收藏夹" : "收藏到分类"}
        </span>
      }
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-danger text-sm" onClick={() => void remove()}>
            取消收藏
          </button>
          <button className="btn btn-primary ml-auto text-sm" onClick={onClose}>
            完成
          </button>
        </>
      }
    >
      <p className="muted truncate text-xs" title={target.name}>
        {target.name}
      </p>
      <p className="muted mt-1 text-xs">勾选要归入的分类(可多选);都不勾选则放在「未分类」。收藏只是标记,不会复制或移动原文件。</p>
      <div className="mt-2 space-y-1">
        {folders === null && !err && <p className="muted py-3 text-center text-xs">加载分类…</p>}
        {folders?.length === 0 && <p className="muted py-2 text-center text-xs">还没有分类,在下方新建一个吧</p>}
        {folders?.map((f) => {
          const on = sel.has(f.id);
          return (
            <button
              key={f.id}
              type="button"
              className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-sm transition hover:bg-black/5"
              style={on ? { background: "color-mix(in srgb, var(--accent) 16%, transparent)" } : undefined}
              onClick={() => toggle(f.id)}
              aria-pressed={on}
            >
              <span className="grid h-5 w-5 shrink-0 place-items-center rounded-md border text-[12px]" style={on ? { background: "var(--accent)", color: "var(--accent-fg)", borderColor: "transparent" } : { borderColor: "var(--border)" }}>
                {on ? "✓" : ""}
              </span>
              <span className="min-w-0 flex-1 truncate">{f.name}</span>
              <span className="muted text-xs">{f.count}</span>
            </button>
          );
        })}
        {folders && sel.size === 0 && <p className="muted px-1 pt-1 text-xs">当前位置:未分类</p>}
      </div>
      <div className="mt-3">
        <NewFolderRow
          onCreated={(f) => {
            setFolders((p) => [...(p ?? []), f]);
            void save(new Set([...sel, f.id]));
          }}
        />
      </div>
      {err && <p className="mt-2 break-words text-xs text-red-600">{err}</p>}
    </Sheet>
  );
}


/**
 * 「管理分类」弹窗(图库收藏夹视图):新建 / 重命名 / 删除自己的分类。
 * 删除分类只删除「标识」:里面的收藏若不在其它分类中会退回「未分类」,原文件不受任何影响。
 */
export function FolderManager({ folders, onClose, onChanged }: { folders: FolderInfo[]; onClose: () => void; onChanged: () => void }) {
  const dlg = useDialog();
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");

  async function rename(f: FolderInfo) {
    const name = await dlg.prompt({
      title: "重命名分类",
      label: "分类名称",
      defaultValue: f.name,
      confirmText: "保存",
      validate: (v) => (v ? ([...v].length > 30 ? "名称最长 30 个字符" : null) : "请输入分类名称"),
    });
    if (!name || name === f.name) return;
    setBusy(f.id);
    try {
      await api(`/favorites/folders/${encodeURIComponent(f.id)}`, { method: "PATCH", json: { name } });
      setErr("");
      favChanged();
      onChanged();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function remove(f: FolderInfo) {
    const ok = await dlg.confirm({
      title: `删除分类「${f.name}」?`,
      message: "只会删除这个分类标签,不会删除任何图片或视频;里面的收藏若不在其它分类中,将回到「未分类」。",
      confirmText: "删除分类",
      danger: true,
    });
    if (!ok) return;
    setBusy(f.id);
    try {
      await api(`/favorites/folders/${encodeURIComponent(f.id)}`, { method: "DELETE" });
      setErr("");
      favChanged();
      onChanged();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy("");
    }
  }

  return (
    <Sheet title="管理收藏分类" onClose={onClose} footer={<button className="btn btn-primary ml-auto text-sm" onClick={onClose}>完成</button>}>
      <p className="muted text-xs">分类只属于你自己,其他用户看不到。删除分类不会删除文件。</p>
      <div className="mt-2 space-y-1">
        {folders.length === 0 && <p className="muted py-3 text-center text-xs">还没有分类,在下方新建一个吧</p>}
        {folders.map((f) => (
          <div key={f.id} className="flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-sm" style={{ background: "color-mix(in srgb, var(--fg) 5%, transparent)" }}>
            <span className="min-w-0 flex-1 truncate">{f.name}</span>
            <span className="muted text-xs">{f.count}</span>
            <button className="btn !px-2 !py-0.5 text-xs" disabled={busy === f.id} onClick={() => void rename(f)}>
              重命名
            </button>
            <button className="btn btn-danger !px-2 !py-0.5 text-xs" disabled={busy === f.id} onClick={() => void remove(f)}>
              删除
            </button>
          </div>
        ))}
      </div>
      <div className="mt-3">
        <NewFolderRow onCreated={() => onChanged()} />
      </div>
      {err && <p className="mt-2 break-words text-xs text-red-600">{err}</p>}
    </Sheet>
  );
}
