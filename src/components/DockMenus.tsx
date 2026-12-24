"use client";
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * 底部工具栏的两个筛选 / 排序按钮及其弹出小菜单(类似任务栏图标上方弹出的小选择 UI):
 *  - 类型按钮:全部 / 图片 / 视频(单级);
 *  - 日历按钮:多级菜单(类似右键菜单)——「时间」(从新到旧 / 从旧到新)与「大小」(从大到小 / 从小到大);
 *  类型与排序是 AND 关系(URL 参数 kind + sort + order 同时生效)。
 * 弹层必须 Portal 到 body:`.dock` 带 backdrop-filter,会成为 fixed 后代的包含块(见 project.md §13)。
 */

export type SortKey = "time" | "size";
export type SortDir = "desc" | "asc";
export interface SortState {
  sort: SortKey;
  order: SortDir;
}

const svgp = { viewBox: "0 0 24 24", width: 16, height: 16, fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true } as const;

const KIND_OPTIONS: Array<{ v: string; label: string; icon: ReactNode }> = [
  {
    v: "",
    label: "全部",
    icon: (
      <svg {...svgp}>
        <rect x="3" y="3" width="7" height="7" rx="1.5" />
        <rect x="14" y="3" width="7" height="7" rx="1.5" />
        <rect x="3" y="14" width="7" height="7" rx="1.5" />
        <rect x="14" y="14" width="7" height="7" rx="1.5" />
      </svg>
    ),
  },
  {
    v: "image",
    label: "图片",
    icon: (
      <svg {...svgp}>
        <rect x="3" y="4" width="18" height="16" rx="2.5" />
        <circle cx="9" cy="10" r="1.6" />
        <path d="M21 16l-5-5-8 9" />
      </svg>
    ),
  },
  {
    v: "video",
    label: "视频",
    icon: (
      <svg {...svgp}>
        <rect x="3" y="5" width="18" height="14" rx="2.5" />
        <path d="M10.5 9.5v5l4.5-2.5z" />
      </svg>
    ),
  },
];

const SORT_GROUPS: Array<{ key: SortKey; label: string; icon: ReactNode; items: Array<{ order: SortDir; label: string }> }> = [
  {
    key: "time",
    label: "时间",
    icon: (
      <svg {...svgp}>
        <circle cx="12" cy="12" r="8.5" />
        <path d="M12 7.5V12l3 2" />
      </svg>
    ),
    items: [
      { order: "desc", label: "从新到旧" },
      { order: "asc", label: "从旧到新" },
    ],
  },
  {
    key: "size",
    label: "大小",
    icon: (
      <svg {...svgp}>
        <path d="M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8z" />
        <path d="M14 3v5h5" />
        <path d="M9 13h6M9 17h4" />
      </svg>
    ),
    items: [
      { order: "desc", label: "从大到小" },
      { order: "asc", label: "从小到大" },
    ],
  },
];

const MAIN_W = 132;
const SUB_W = 150;
const GAP = 6;

function useClose(open: boolean, close: () => void) {
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("keydown", key);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("keydown", key);
      window.removeEventListener("resize", close);
    };
  }, [open, close]);
}

/**
 * 遮罩(z-index 70)盖在底栏(z-index 40)之上:再次点击触发按钮时实际点中的是遮罩,
 * 遮罩的 pointerdown 先把菜单关掉,随后(触屏的合成 click / 鼠标抬起)又落到按钮上,
 * 按钮的 onClick 看到「已关闭」就把它重新打开,表现为「点开后再点一次收不回去」。
 * 解决:遮罩关闭时记一个时间戳,紧随其后的这次按钮点击视为「收起」的一部分,忽略掉。
 */
function useMaskGuard(close: () => void) {
  const at = useRef(0);
  const maskClose = useCallback(() => {
    at.current = Date.now();
    close();
  }, [close]);
  const canToggle = useCallback(() => Date.now() - at.current > 450, []);
  return { maskClose, canToggle };
}

/** 以按钮为锚点,在其正上方弹出;`width` 为弹层总宽,水平方向夹在视口内 */
function Pop({ anchor, width, onClose, children, label }: { anchor: DOMRect; width: number; onClose: () => void; children: ReactNode; label: string }) {
  const vw = typeof window === "undefined" ? 360 : window.innerWidth;
  const vh = typeof window === "undefined" ? 640 : window.innerHeight;
  const left = Math.max(8, Math.min(anchor.left + anchor.width / 2 - MAIN_W / 2, vw - width - 8));
  const bottom = vh - anchor.top + 8;
  return createPortal(
    <>
      <div className="dockpop-mask" onPointerDown={onClose} />
      <div className="dockpop" role="menu" aria-label={label} style={{ left, bottom }} data-nodrag>
        {children}
      </div>
    </>,
    document.body,
  );
}

function Check() {
  return (
    <svg {...svgp} width={14} height={14} strokeWidth={2.6} className="dockpop-check">
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </svg>
  );
}

export function KindMenu({ kind, onPick }: { kind: string; onPick: (v: string) => void }) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const close = useCallback(() => setAnchor(null), []);
  useClose(!!anchor, close);
  const { maskClose, canToggle } = useMaskGuard(close);
  const cur = KIND_OPTIONS.find((k) => k.v === kind) ?? KIND_OPTIONS[0];
  return (
    <>
      <button
        type="button"
        className={`dbtn ${kind ? "on" : ""}`}
        aria-haspopup="menu"
        aria-expanded={!!anchor}
        title="筛选类型:全部 / 图片 / 视频"
        onClick={(e) => {
          if (!canToggle()) return;
          setAnchor(anchor ? null : e.currentTarget.getBoundingClientRect());
        }}
      >
        {cur.icon}
        <span>{cur.label}</span>
      </button>
      {anchor && (
        <Pop anchor={anchor} width={MAIN_W} onClose={maskClose} label="筛选类型">
          <div className="dockpop-col" style={{ width: MAIN_W }}>
            {KIND_OPTIONS.map((o) => (
              <button
                key={o.v || "all"}
                type="button"
                role="menuitemradio"
                aria-checked={o.v === kind}
                className={`dockpop-item ${o.v === kind ? "cur" : ""}`}
                onClick={() => {
                  onPick(o.v);
                  close();
                }}
              >
                {o.icon}
                <span className="flex-1 text-left">{o.label}</span>
                {o.v === kind && <Check />}
              </button>
            ))}
          </div>
        </Pop>
      )}
    </>
  );
}

export function SortMenu({ value, onPick }: { value: SortState; onPick: (v: SortState) => void }) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [group, setGroup] = useState<SortKey>(value.sort);
  const rowRefs = useRef<Partial<Record<SortKey, HTMLButtonElement | null>>>({});
  const colRef = useRef<HTMLDivElement>(null);
  const [subTop, setSubTop] = useState(0);
  const close = useCallback(() => setAnchor(null), []);
  useClose(!!anchor, close);
  const { maskClose, canToggle } = useMaskGuard(close);

  // 二级菜单与当前一级项顶部对齐(像右键菜单的飞出子菜单)
  useEffect(() => {
    if (!anchor) return;
    const row = rowRefs.current[group];
    const col = colRef.current;
    if (row && col) setSubTop(row.offsetTop - 5);
  }, [anchor, group]);

  const active = SORT_GROUPS.find((g) => g.key === group) ?? SORT_GROUPS[0];
  const isDefault = value.sort === "time" && value.order === "desc";
  const curLabel = SORT_GROUPS.find((g) => g.key === value.sort)?.items.find((i) => i.order === value.order)?.label ?? "";
  return (
    <>
      <button
        type="button"
        className={`dbtn ${isDefault ? "" : "on"}`}
        aria-haspopup="menu"
        aria-expanded={!!anchor}
        title={`排序:${value.sort === "time" ? "时间" : "大小"} · ${curLabel}`}
        aria-label={`排序方式:${curLabel}`}
        onClick={(e) => {
          if (!canToggle()) return;
          if (!anchor) setGroup(value.sort);
          setAnchor(anchor ? null : e.currentTarget.getBoundingClientRect());
        }}
      >
        <svg {...svgp}>
          <rect x="3.5" y="5" width="17" height="15.5" rx="2.5" />
          <path d="M3.5 10h17M8 3v4M16 3v4" />
          {value.sort === "size" ? <path d="M9 15h6M9 18h3" /> : <circle cx="12" cy="15" r="1.4" fill="currentColor" stroke="none" />}
        </svg>
        <span aria-hidden>{value.order === "desc" ? "↓" : "↑"}</span>
      </button>
      {anchor && (
        <Pop anchor={anchor} width={MAIN_W + GAP + SUB_W} onClose={maskClose} label="排序方式">
          <div className="relative" style={{ width: MAIN_W + GAP + SUB_W, height: "auto" }}>
            <div ref={colRef} className="dockpop-col" style={{ width: MAIN_W }}>
              {SORT_GROUPS.map((g) => (
                <button
                  key={g.key}
                  ref={(el) => {
                    rowRefs.current[g.key] = el;
                  }}
                  type="button"
                  role="menuitem"
                  aria-haspopup="menu"
                  aria-expanded={group === g.key}
                  className={`dockpop-item ${group === g.key ? "cur" : ""}`}
                  onPointerEnter={(e) => e.pointerType === "mouse" && setGroup(g.key)}
                  onClick={() => setGroup(g.key)}
                >
                  {g.icon}
                  <span className="flex-1 text-left">{g.label}</span>
                  {value.sort === g.key && <span className="dockpop-dot" aria-hidden />}
                  <svg {...svgp} width={12} height={12} className="muted">
                    <path d="M9 6l6 6-6 6" />
                  </svg>
                </button>
              ))}
            </div>
            <div className="dockpop-col dockpop-sub" role="menu" aria-label={`${active.label}排序`} style={{ width: SUB_W, left: MAIN_W + GAP, top: subTop }}>
              {active.items.map((it) => {
                const on = value.sort === active.key && value.order === it.order;
                return (
                  <button
                    key={it.order}
                    type="button"
                    role="menuitemradio"
                    aria-checked={on}
                    className={`dockpop-item ${on ? "cur" : ""}`}
                    onClick={() => {
                      onPick({ sort: active.key, order: it.order });
                      close();
                    }}
                  >
                    <span className="flex-1 text-left">{it.label}</span>
                    {on && <Check />}
                  </button>
                );
              })}
            </div>
          </div>
        </Pop>
      )}
    </>
  );
}
