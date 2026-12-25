"use client";
// SPDX-License-Identifier: MIT

import type { ReactNode } from "react";

/**
 * 设置页通用的小组件(参考 Google / Vercel / GitHub 的设置页:分区卡片 + 「左边说明、右边控件」的设置行)。
 * 样式类 `.set-*` 定义在 globals.css;其余各标签页沿用 `.panel` 分区并由 `.set-main` 作用域统一美化。
 */

export type IconName = "appearance" | "gate" | "albums" | "share" | "notices" | "blocklist" | "keys" | "users" | "perms" | "system" | "other" | "about";

const ICONS: Record<IconName, string[]> = {
  appearance: ["M12 3a9 9 0 1 0 0 18c1.2 0 1.9-.9 1.6-1.9-.3-1 .3-2.1 1.4-2.1h2a4 4 0 0 0 4-4c0-5-4.5-10-9-10z", "M7.5 11h.01", "M10 7.5h.01", "M14.5 7.5h.01"],
  gate: ["M12 3l8 3v6c0 4.5-3.2 8.3-8 9-4.8-.7-8-4.5-8-9V6l8-3z", "M9 12l2 2 4-4"],
  albums: ["M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"],
  share: ["M4 12v7a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-7", "M16 6l-4-4-4 4", "M12 2v13"],
  notices: ["M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9", "M10.3 21a1.9 1.9 0 0 0 3.4 0"],
  blocklist: ["M3 6h18", "M8 6V4h8v2", "M6 6l1 14h10l1-14", "M10 11v6", "M14 11v6"],
  keys: ["M21 2l-9.6 9.6", "M15.5 7.5l3 3", "M7.5 10.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11z"],
  users: ["M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2", "M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z", "M22 21v-2a4 4 0 0 0-3-3.9", "M16 3.1a4 4 0 0 1 0 7.8"],
  perms: ["M4 21v-7", "M4 10V3", "M12 21v-9", "M12 8V3", "M20 21v-5", "M20 12V3", "M1 14h6", "M9 8h6", "M17 16h6"],
  system: ["M22 12h-4l-3 9L9 3l-3 9H2"],
  about: ["M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z", "M12 11v5", "M12 7.5h.01"],
  other: ["M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z", "M19 17v4", "M17 19h4"],
};

export function SetIcon({ name, size = 18 }: { name: IconName; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden className="shrink-0">
      {ICONS[name].map((d, i) => (
        <path key={i} d={d} />
      ))}
    </svg>
  );
}

/** 分区卡片:标题 + 说明 + 右上角操作,内容区自由布局 */
export function SetCard({ title, desc, right, children }: { title: string; desc?: ReactNode; right?: ReactNode; children: ReactNode }) {
  return (
    <section className="set-card">
      <header className="set-card-head">
        <div className="min-w-0 flex-1">
          <h2 className="set-card-title">{title}</h2>
          {desc && <p className="set-card-desc">{desc}</p>}
        </div>
        {right && <div className="shrink-0">{right}</div>}
      </header>
      <div className="set-card-body">{children}</div>
    </section>
  );
}

/** 设置行:左侧名称 + 说明,右侧控件(窄屏自动上下排列);同一卡片里的多行之间有分隔线 */
export function SetRow({ label, desc, children, stack = false }: { label: ReactNode; desc?: ReactNode; children: ReactNode; stack?: boolean }) {
  return (
    <div className={`set-row ${stack ? "set-row-stack" : ""}`}>
      <div className="set-row-text">
        <div className="set-row-label">{label}</div>
        {desc && <div className="set-row-desc">{desc}</div>}
      </div>
      <div className="set-row-ctl">{children}</div>
    </div>
  );
}

/** 开关(role=switch):比原生复选框更像「立即生效的偏好」 */
export function Switch({ checked, onChange, disabled, label }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled} className="set-switch" data-on={checked ? "1" : "0"} onClick={() => onChange(!checked)}>
      <span className="set-switch-knob" />
    </button>
  );
}

/** 分段选择(如 明暗:跟随系统 / 浅色 / 深色) */
export function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: ReadonlyArray<readonly [T, string]>; onChange: (v: T) => void; label: string }) {
  return (
    <div className="set-seg" role="radiogroup" aria-label={label}>
      {options.map(([v, l]) => (
        <button key={v} type="button" role="radio" aria-checked={value === v} data-on={value === v ? "1" : "0"} onClick={() => onChange(v)}>
          {l}
        </button>
      ))}
    </div>
  );
}

/**
 * 页面底部吸附的保存条。
 *  - 不传 `dirty`:旧行为(按钮常亮,有消息时显示在左侧);
 *  - 传 `dirty`(改动处数):与「权限管理」一致——无改动时按钮置灰并显示「没有未保存的修改」,
 *    有改动时亮起并提示「有 N 处改动未保存」;传 `onDiscard` 时多一个「放弃修改」。
 */
export function SaveBar({
  onSave, busy, msg, err, label = "保存设置", dirty, onDiscard, inline = false,
}: { onSave: () => void; busy?: boolean; msg?: string; err?: string; label?: string; dirty?: number; onDiscard?: () => void; inline?: boolean }) {
  const tracked = dirty !== undefined;
  const none = tracked && dirty === 0;
  return (
    <div className={`set-savebar ${inline ? "set-savebar-inline" : ""}`}>
      <span className="min-w-0 flex-1 truncate text-sm" role="status">
        {err ? (
          <span className="text-red-600">{err}</span>
        ) : tracked ? (
          dirty! > 0 ? `有 ${dirty} 处改动未保存` : msg || <span className="muted">没有未保存的修改</span>
        ) : (
          msg || <span className="muted">修改后记得点「{label}」</span>
        )}
      </span>
      <span className="flex shrink-0 gap-2">
        {onDiscard && (
          <button className="btn" disabled={busy || none} onClick={onDiscard}>放弃修改</button>
        )}
        <button className="btn btn-primary" onClick={onSave} disabled={busy || none}>
          {busy ? "保存中…" : label}
        </button>
      </span>
    </div>
  );
}
