"use client";
// SPDX-License-Identifier: MIT

import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { STOP_BUBBLE, useModalLock } from "@/lib/modal-lock";

/** 生图工作台的内置小控件(不使用任何原生下拉 / 数字框)。 */

export function Chips({ value, options, onChange, label }: { value: string; options: ReadonlyArray<readonly [string, string]>; onChange: (v: string) => void; label: string }) {
  return (
    <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label={label}>
      {options.map(([v, l]) => (
        <button key={v} type="button" role="radio" aria-checked={value === v} className={`btn !px-2.5 !py-1 text-xs ${value === v ? "btn-primary" : ""}`} onClick={() => onChange(v)}>
          {l}
        </button>
      ))}
    </div>
  );
}

export function Stepper({ value, min, max, onChange, label }: { value: number; min: number; max: number; onChange: (v: number) => void; label: string }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const set = (n: number) => onChange(Math.min(max, Math.max(min, Math.floor(n) || min)));
  return (
    <div className="flex items-center gap-1">
      <button type="button" className="btn !px-2.5 !py-1" aria-label={`${label}减一`} disabled={value <= min} onClick={() => set(value - 1)}>−</button>
      <input
        className="field !w-16 !py-1 text-center"
        inputMode="numeric"
        aria-label={label}
        value={text}
        onChange={(e) => setText(e.target.value.replace(/\D/g, ""))}
        onBlur={() => { set(Number(text)); setText(String(value)); }}
        onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
      />
      <button type="button" className="btn !px-2.5 !py-1" aria-label={`${label}加一`} disabled={value >= max} onClick={() => set(value + 1)}>+</button>
    </div>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="min-w-0 space-y-1.5">
      <div className="text-xs font-semibold">
        {label}
        {hint && <span className="muted ml-2 font-normal">{hint}</span>}
      </div>
      {children}
    </div>
  );
}

/**
 * Portal 到 body 的弹窗;z-index 低于 AlbumPickerDialog(130),便于在弹窗里再选相册。
 * 弹出期间:蒙版毛玻璃模糊背景;锁住背景滚动并拦截触摸 / 滚轮穿透(`useModalLock`);
 * 蒙版层拦截 React 事件冒泡,背后的页面收不到任何手势。
 */
export function Modal({ title, onClose, children, footer }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode }) {
  const overlay = useRef<HTMLDivElement>(null);
  useModalLock(overlay);
  useEffect(() => {
    const h = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [onClose]);
  return createPortal(
    <div ref={overlay} {...STOP_BUBBLE} className="fixed inset-0 z-[110] flex items-center justify-center bg-black/45 p-3 backdrop-blur-md" style={{ touchAction: "none" }} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="panel flex max-h-[85vh] w-full max-w-2xl flex-col gap-3 rounded-3xl p-4" style={{ background: "var(--surface)" }} role="dialog" aria-modal="true" aria-label={title}>
        <div className="flex items-center gap-2">
          <h3 className="min-w-0 flex-1 truncate font-semibold">{title}</h3>
          <button type="button" className="btn !px-2.5 !py-1" onClick={onClose} aria-label="关闭">✕</button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain" style={{ touchAction: "pan-y", WebkitOverflowScrolling: "touch" }}>{children}</div>
        {footer}
      </div>
    </div>,
    document.body,
  );
}

/** 页码翻页条:上一页 / 下一页 + 「第 [输入] / N 页」,输入页码回车或失焦即跳转 */
export function Pager({ page, pages, onPage, disabled }: { page: number; pages: number; onPage: (p: number) => void; disabled?: boolean }) {
  const [text, setText] = useState(String(page));
  useEffect(() => setText(String(page)), [page]);
  const go = (n: number) => {
    const p = Math.min(pages, Math.max(1, Math.floor(n) || page));
    setText(String(p));
    if (p !== page) onPage(p);
  };
  return (
    <div className="flex flex-wrap items-center justify-center gap-1.5 text-sm">
      <button type="button" className="btn !px-2.5 !py-1" disabled={disabled || page <= 1} onClick={() => go(page - 1)} aria-label="上一页">‹</button>
      <span className="flex items-center gap-1">
        第
        <input
          className="field !w-14 !py-1 text-center"
          inputMode="numeric"
          aria-label="跳转到页码"
          value={text}
          disabled={disabled}
          onChange={(e) => setText(e.target.value.replace(/\D/g, ""))}
          onFocus={(e) => e.currentTarget.select()}
          onBlur={() => go(Number(text))}
          onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
        />
        / {pages} 页
      </span>
      <button type="button" className="btn !px-2.5 !py-1" disabled={disabled || page >= pages} onClick={() => go(page + 1)} aria-label="下一页">›</button>
    </div>
  );
}

/**
 * 静默刷新的图片:派生图还没生成好时服务端返回「processing…」占位 SVG(状态码 200、头 x-pgs-state: processing),
 * 普通 <img> 无法察觉,会一直停在占位图。这里先 fetch 判断,处理中就悄悄重试,就绪后无感替换成真实图片。
 * 进入视口才开始加载(任务里可能有上百张结果)。
 */
export function ProcImg({ src, alt, className = "h-full w-full object-cover" }: { src: string; alt: string; className?: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useState(false);
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    const el = box.current;
    if (!el || typeof IntersectionObserver === "undefined") return setSeen(true);
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && (setSeen(true), io.disconnect()), { rootMargin: "200px" });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    if (!seen) return;
    let dead = false;
    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let obj: string | null = null;
    let tries = 0;
    const retry = () => {
      if (!dead && ++tries < 80) timer = setTimeout(load, tries < 6 ? 1000 : 3000);
    };
    const load = async () => {
      try {
        const r = await fetch(src, { signal: ac.signal });
        if (dead) return;
        if (!r.ok || r.headers.get("x-pgs-state") === "processing") return retry();
        const blob = await r.blob();
        if (dead) return;
        obj = URL.createObjectURL(blob);
        setUrl(obj);
      } catch {
        retry();
      }
    };
    void load();
    return () => {
      dead = true;
      ac.abort();
      clearTimeout(timer);
      if (obj) URL.revokeObjectURL(obj);
    };
  }, [src, seen]);

  // eslint-disable-next-line @next/next/no-img-element
  if (url) return <img src={url} alt={alt} decoding="async" className={className} />;
  return <div ref={box} role="img" aria-label={alt} className="h-full min-h-8 w-full animate-pulse" style={{ background: "color-mix(in srgb, var(--fg) 10%, transparent)" }} />;
}

/** 缩略图(静默刷新,见 ProcImg) */
export function Thumb({ src, alt }: { src: string; alt: string }) {
  return <ProcImg src={src} alt={alt} />;
}

/** 内置下拉(不用原生 select):按钮 + 浮层列表,点外部 / Esc 关闭 */
export function Dropdown({ value, options, onChange, label, placeholder = "请选择" }: { value: string; options: ReadonlyArray<readonly [string, string]>; onChange: (v: string) => void; label: string; placeholder?: string }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  }, [open]);
  const cur = options.find(([v]) => v === value);
  return (
    <div ref={box} className="relative">
      <button type="button" className="field flex w-full items-center gap-2 text-left" aria-haspopup="listbox" aria-expanded={open} aria-label={label} onClick={() => setOpen((v) => !v)}>
        <span className="min-w-0 flex-1 truncate">{cur?.[1] ?? placeholder}</span>
        <span className="muted text-xs">▾</span>
      </button>
      {open && (
        <ul role="listbox" aria-label={label} className="panel absolute left-0 right-0 z-20 mt-1 max-h-60 overflow-y-auto rounded-xl p-1" style={{ background: "var(--surface)" }}>
          {options.map(([v, l]) => (
            <li key={v} role="option" aria-selected={v === value}>
              <button type="button" className={`btn w-full !justify-start text-left text-sm ${v === value ? "btn-primary" : ""}`} onClick={() => { setOpen(false); onChange(v); }}>
                <span className="truncate">{l}</span>
              </button>
            </li>
          ))}
          {!options.length && <li className="muted px-2 py-3 text-center text-xs">还没有配置,点右侧 ＋ 新增</li>}
        </ul>
      )}
    </div>
  );
}

export const refThumb = (ref: string) => (ref.startsWith("m:") ? `/api/v1/media/${ref.slice(2)}/thumb` : `/api/v1/imagegen/refs/${ref.slice(2)}`);
