"use client";
// SPDX-License-Identifier: MIT

import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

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

/** Portal 到 body 的弹窗;z-index 低于 AlbumPickerDialog(130),便于在弹窗里再选相册 */
export function Modal({ title, onClose, children, footer }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode }) {
  useEffect(() => {
    const h = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [onClose]);
  return createPortal(
    <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/45 p-3" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="panel flex max-h-[85vh] w-full max-w-2xl flex-col gap-3 rounded-3xl p-4" style={{ background: "var(--surface)" }} role="dialog" aria-modal="true" aria-label={title}>
        <div className="flex items-center gap-2">
          <h3 className="min-w-0 flex-1 truncate font-semibold">{title}</h3>
          <button type="button" className="btn !px-2.5 !py-1" onClick={onClose} aria-label="关闭">✕</button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
        {footer}
      </div>
    </div>,
    document.body,
  );
}

/** 缩略图:新生成的图片派生图可能还没处理完,失败后自动重试几次 */
export function Thumb({ src, alt }: { src: string; alt: string }) {
  const [attempt, setAttempt] = useState(0);
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={attempt ? `${src}?retry=${attempt}` : src}
      alt={alt}
      loading="lazy"
      decoding="async"
      className="h-full w-full object-cover"
      onError={() => { if (attempt < 8) setTimeout(() => setAttempt((a) => a + 1), 1500); }}
    />
  );
}

export const refThumb = (ref: string) => (ref.startsWith("m:") ? `/api/v1/media/${ref.slice(2)}/thumb` : `/api/v1/imagegen/refs/${ref.slice(2)}`);
