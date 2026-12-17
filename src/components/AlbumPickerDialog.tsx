"use client";
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "@/lib/api";
import type { AlbumDto } from "./AlbumActions";

/**
 * 通用「选择目标相册」对话框(文件管理器式可展开文件树,背景毛玻璃蒙版,确定 / 取消两个按钮)。
 * 复用场景:图库多选「移动」、视频截图「保存到哪个相册」。
 *  - 只读挂载相册不可选(不能写入文件);
 *  - `disabledCode` 指定当前所在相册(不可选,避免原地移动);
 *  - `rootLabel` 非空时顶部多出一个「无相册」根选项(对应 album=null,即未归类收件箱)。
 * 浏览模式(顶栏「全局 / 当前相册」标签打开的「跳转到相册」):`allowReadonly` 放开只读相册的选择、`currentCode` 仅给当前相册打「当前所在」标记(不禁用)、
 * `initialRoot` 让顶部根选项初始即选中。
 * `expandMode`:`top`(默认,展开顶层有子级的相册)/ `path`(默认全部收起,只展开已选相册的祖先链,层级多时更好找);
 * 打开后会把已选相册滚动到可视区中间。`path` 模式下点击行只选中,展开 / 收起靠左侧箭头或双击。
 * 必须 Portal 到 body(祖先带 backdrop-filter 时 fixed 会塌缩,见 project.md §13)。
 */
export default function AlbumPickerDialog({
  title,
  description,
  initialCode = null,
  disabledCode = null,
  currentCode = null,
  allowReadonly = false,
  initialRoot = false,
  rootLabel = null,
  expandMode = "top",
  confirmLabel = "确定",
  busyLabel = "处理中…",
  onConfirm,
  onClose,
}: {
  title: string;
  description?: string;
  /** 初始选中的相册代码;不传 = 未选择(必须手动点选后才能确定,避免误操作) */
  initialCode?: string | null;
  disabledCode?: string | null;
  /** 当前所在相册:只显示「当前所在」标记,不禁用选择(浏览模式) */
  currentCode?: string | null;
  /** 允许选择只读挂载相册(浏览模式只读不写,所以可选) */
  allowReadonly?: boolean;
  /** 根选项(rootLabel)是否初始选中 */
  initialRoot?: boolean;
  rootLabel?: string | null;
  /** 初始展开方式:top = 展开顶层有子级的相册;path = 全部收起,只展开已选相册的祖先链 */
  expandMode?: "top" | "path";
  confirmLabel?: string;
  busyLabel?: string;
  /** 返回后对话框由调用方关闭;抛错时对话框保持打开并显示错误 */
  onConfirm: (code: string | null) => Promise<void>;
  onClose: () => void;
}) {
  const [albums, setAlbums] = useState<AlbumDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<string | null | undefined>(initialCode ?? (initialRoot ? null : undefined));
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [shown, setShown] = useState(false);

  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    setShown(true);
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", h, true);
    return () => window.removeEventListener("keydown", h, true);
  }, [onClose, busy]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    api<{ albums: AlbumDto[] }>("/albums")
      .then((r) => {
        if (!alive) return;
        setAlbums(r.albums);
        const byCode = new Map(r.albums.map((a) => [a.code, a]));
        const hasKids = new Set<string>();
        for (const a of r.albums) if (a.parent) hasKids.add(a.parent);
        const init = new Set<string>();
        if (expandMode === "top") for (const a of r.albums) if (!a.parent && hasKids.has(a.code)) init.add(a.code);
        // 展开初始选中相册 / 当前相册的整条祖先链
        for (const start of [initialCode, disabledCode, currentCode]) {
          let cur = start ? byCode.get(start) : undefined;
          let guard = 0;
          while (cur?.parent && guard++ < 64) {
            init.add(cur.parent);
            cur = byCode.get(cur.parent);
          }
        }
        setExpanded(init);
        setErr("");
      })
      .catch((e) => alive && setErr((e as Error).message))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [initialCode, disabledCode, currentCode, expandMode]);

  // 文件树加载完成后,把已选相册滚动到可视区中间(层级多时不用自己翻找)
  const bodyRef = useRef<HTMLDivElement>(null);
  const scrolledOnce = useRef(false);
  useEffect(() => {
    if (loading || scrolledOnce.current || !initialCode) return;
    scrolledOnce.current = true;
    const id = requestAnimationFrame(() => {
      const el = bodyRef.current?.querySelector<HTMLElement>(`[data-code="${CSS.escape(initialCode)}"]`);
      el?.scrollIntoView({ block: "center" });
    });
    return () => cancelAnimationFrame(id);
  }, [loading, initialCode]);

  const byCode = useMemo(() => new Map(albums.map((a) => [a.code, a])), [albums]);

  const childrenMap = useMemo(() => {
    const m = new Map<string | null, AlbumDto[]>();
    for (const a of albums) {
      const p = a.parent && byCode.has(a.parent) ? a.parent : null;
      const list = m.get(p);
      if (list) list.push(a);
      else m.set(p, [a]);
    }
    return m;
  }, [albums, byCode]);

  const visibleCodes = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return null;
    const vis = new Set<string>();
    for (const a of albums) {
      if (a.name.toLowerCase().includes(q) || a.code.toLowerCase().includes(q)) {
        let cur: AlbumDto | undefined = a;
        let guard = 0;
        while (cur && guard++ < 64) {
          vis.add(cur.code);
          cur = cur.parent ? byCode.get(cur.parent) : undefined;
        }
      }
    }
    return vis;
  }, [albums, byCode, filter]);

  const toggleExpand = useCallback((code: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(code)) next.delete(code);
      else next.add(code);
      return next;
    });
  }, []);

  const expandAll = useCallback(() => {
    const all = new Set<string>();
    for (const a of albums) if ((childrenMap.get(a.code)?.length ?? 0) > 0) all.add(a.code);
    setExpanded(all);
  }, [albums, childrenMap]);

  const targetPathText = useMemo(() => {
    if (selected === undefined) return "请选择目标相册";
    if (selected === null) return rootLabel ?? "";
    const names: string[] = [];
    let cur = byCode.get(selected);
    let guard = 0;
    while (cur && guard++ < 64) {
      names.unshift(cur.name);
      cur = cur.parent ? byCode.get(cur.parent) : undefined;
    }
    return names.join(" / ");
  }, [selected, byCode, rootLabel]);

  const canConfirm = selected !== undefined && selected !== disabledCode && !loading && !busy;

  async function confirm() {
    if (selected === undefined) return;
    setBusy(true);
    setErr("");
    try {
      await onConfirm(selected);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function renderNodes(parentCode: string | null, depth: number): React.ReactNode {
    return (childrenMap.get(parentCode) ?? []).map((node) => {
      if (visibleCodes && !visibleCodes.has(node.code)) return null;
      const kids = childrenMap.get(node.code) ?? [];
      const hasKids = kids.length > 0;
      const isOpen = visibleCodes ? true : expanded.has(node.code);
      const isCurrent = node.code === disabledCode;
      const blocked = isCurrent || (!!node.readonly && !allowReadonly);
      const isSelected = selected === node.code;
      return (
        <div key={node.code}>
          <div
            data-code={node.code}
            role="treeitem"
            aria-selected={isSelected}
            aria-expanded={hasKids ? isOpen : undefined}
            className={`flex items-center gap-1.5 rounded-xl px-2 py-1.5 text-sm transition ${
              blocked ? "cursor-not-allowed opacity-45" : isSelected ? "font-medium" : "cursor-pointer hover:bg-black/5"
            }`}
            style={{
              paddingLeft: `${depth * 18 + 8}px`,
              background: isSelected ? "color-mix(in srgb, var(--accent) 18%, transparent)" : undefined,
              color: isSelected ? "var(--accent)" : undefined,
            }}
            onClick={() => {
              if (blocked) return;
              setSelected(node.code);
              if (expandMode === "top" && hasKids && !expanded.has(node.code)) toggleExpand(node.code);
            }}
            onDoubleClick={() => {
              if (hasKids && !visibleCodes) toggleExpand(node.code);
            }}
          >
            {hasKids ? (
              <button
                type="button"
                className="grid h-5 w-5 shrink-0 place-items-center rounded hover:bg-black/10"
                onClick={(e) => {
                  e.stopPropagation();
                  toggleExpand(node.code);
                }}
                aria-label={isOpen ? "折叠子文件夹" : "展开子文件夹"}
              >
                {isOpen ? "▾" : "▸"}
              </button>
            ) : (
              <span className="inline-block h-5 w-5 shrink-0" />
            )}
            <span className="shrink-0 text-base">{isOpen && hasKids ? "📂" : "📁"}</span>
            <span className="min-w-0 flex-1 break-all text-left">{node.name}</span>
            {node.kind === "mounted" && <span className="chip shrink-0">目录</span>}
            {node.kind === "managed" && node.storage === "s3" && <span className="chip shrink-0">S3</span>}
            {node.readonly && <span className="chip shrink-0">只读</span>}
            {(isCurrent || node.code === currentCode) && <span className="chip shrink-0">当前所在</span>}
            {hasKids && <span className="muted shrink-0 text-xs">{kids.length}</span>}
          </div>
          {hasKids && isOpen && renderNodes(node.code, depth + 1)}
        </div>
      );
    });
  }

  const panel = (
    <div
      className="fixed inset-0 z-[130]"
      style={{
        paddingTop: "calc(env(safe-area-inset-top, 0px) + 1mm + 36px + 8px)",
        paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 14px + 40px + 8px)",
        paddingLeft: "0.5rem",
        paddingRight: "0.5rem",
      }}
    >
      {/* 毛玻璃蒙版 */}
      <div
        className="absolute inset-0 transition-opacity duration-200"
        style={{
          background: "color-mix(in srgb, var(--fg) 28%, transparent)",
          backdropFilter: "blur(14px) saturate(1.2)",
          WebkitBackdropFilter: "blur(14px) saturate(1.2)",
          opacity: shown ? 1 : 0,
        }}
        onClick={() => !busy && onClose()}
      />
      <div
        className="glass-strong relative mx-auto flex h-full w-full max-w-xl flex-col overflow-hidden rounded-3xl shadow-2xl transition-all duration-200"
        style={{ opacity: shown ? 1 : 0, transform: shown ? "none" : "translateY(10px) scale(0.985)" }}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="shrink-0 px-5 pt-4">
          <div className="mb-1 flex items-center gap-2">
            <h2 className="min-w-0 flex-1 break-all text-base font-semibold">{title}</h2>
            <button className="btn shrink-0 !py-1 text-xs" onClick={onClose} disabled={busy} aria-label="关闭">
              ✕
            </button>
          </div>
          {description && <p className="muted mb-2 text-xs leading-relaxed">{description}</p>}
          <div className="mb-2 flex items-center gap-1.5">
            <input className="field !py-1 text-xs" placeholder="筛选相册名称…" value={filter} onChange={(e) => setFilter(e.target.value)} />
            <button type="button" className="btn shrink-0 !px-2.5 !py-1 text-xs" onClick={expandAll}>
              展开全部
            </button>
            <button type="button" className="btn shrink-0 !px-2.5 !py-1 text-xs" onClick={() => setExpanded(new Set())}>
              折叠全部
            </button>
          </div>
        </div>

        <div ref={bodyRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-1" style={{ WebkitOverflowScrolling: "touch" }}>
          <div className="panel rounded-2xl p-2">
            {rootLabel !== null && (
              <>
                <div
                  className={`flex cursor-pointer items-center gap-2 rounded-xl px-2.5 py-2 text-sm transition ${selected === null ? "font-medium" : "hover:bg-black/5"}`}
                  style={{
                    background: selected === null ? "color-mix(in srgb, var(--accent) 18%, transparent)" : undefined,
                    color: selected === null ? "var(--accent)" : undefined,
                  }}
                  onClick={() => setSelected(null)}
                >
                  <span className="shrink-0 text-base">🏠</span>
                  <span className="min-w-0 flex-1 text-left">{rootLabel}</span>
                </div>
                <div className="my-1 border-t border-line/40" />
              </>
            )}
            {loading ? (
              <p className="muted py-6 text-center text-xs">正在加载相册文件树…</p>
            ) : (childrenMap.get(null)?.length ?? 0) > 0 ? (
              <div className="space-y-0.5" role="tree">{renderNodes(null, 0)}</div>
            ) : (
              <p className="muted py-4 text-center text-xs">暂无相册</p>
            )}
          </div>
          {err && <p className="mt-2 break-words text-sm text-red-600">{err}</p>}
        </div>

        <div className="shrink-0 border-t border-line/60 px-5 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="muted min-w-0 flex-1 break-all text-xs">目标:{targetPathText}</span>
            <button className="btn shrink-0" onClick={onClose} disabled={busy}>
              取消
            </button>
            <button className="btn btn-primary shrink-0" disabled={!canConfirm} onClick={() => void confirm()}>
              {busy ? busyLabel : confirmLabel}
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  return typeof document === "undefined" ? panel : createPortal(panel, document.body);
}
