"use client";
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { useEffect } from "react";
import { createPortal } from "react-dom";

const svg = { viewBox: "0 0 24 24", width: 18, height: 18, fill: "none", stroke: "currentColor", strokeWidth: 2.2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true } as const;

/**
 * 相册详情右下角常驻小黑球(与「回到顶部」按钮同列,但始终显示):
 *  - 点击进入多选模式(预览图出现圆圈选框),小黑球「分裂」出 全选 / 反选 / 全不选 / 移动 四个功能球;
 *  - 再次点击(此时显示 ✕)退出多选并清空选择。
 * 必须 Portal 到 body,避免被带 backdrop-filter 的祖先改变 fixed 的包含块。
 */
export default function SelectionBall({
  selecting,
  count,
  busy,
  onToggle,
  onSelectAll,
  onInvert,
  onClear,
  onMove,
}: {
  selecting: boolean;
  count: number;
  busy: boolean;
  onToggle: () => void;
  onSelectAll: () => void;
  onInvert: () => void;
  onClear: () => void;
  onMove: () => void;
}) {
  // 通知样式层:回到顶部按钮需要给小黑球让位
  useEffect(() => {
    const el = document.documentElement;
    el.dataset.pgsBall = "1";
    return () => {
      delete el.dataset.pgsBall;
      delete el.dataset.pgsSelecting;
    };
  }, []);
  useEffect(() => {
    const el = document.documentElement;
    if (selecting) el.dataset.pgsSelecting = "1";
    else delete el.dataset.pgsSelecting;
  }, [selecting]);

  const acts: Array<{ key: string; label: string; onClick: () => void; disabled?: boolean; primary?: boolean; icon: React.ReactNode }> = [
    {
      key: "all",
      label: "全选",
      onClick: onSelectAll,
      disabled: busy,
      icon: (
        <svg {...svg}>
          <path d="M3 12l4 4 6-8" />
          <path d="M11 16l2 2 8-11" />
        </svg>
      ),
    },
    {
      key: "invert",
      label: "反选",
      onClick: onInvert,
      disabled: busy,
      icon: (
        <svg {...svg}>
          <path d="M7 4v12m0 0l-3-3m3 3l3-3" />
          <path d="M17 20V8m0 0l-3 3m3-3l3 3" />
        </svg>
      ),
    },
    {
      key: "none",
      label: "全不选",
      onClick: onClear,
      disabled: busy || count === 0,
      icon: (
        <svg {...svg}>
          <circle cx="12" cy="12" r="8" />
          <path d="M8 12h8" />
        </svg>
      ),
    },
    {
      key: "move",
      label: count ? `移动 (${count})` : "移动",
      onClick: onMove,
      disabled: busy || count === 0,
      primary: true,
      icon: (
        <svg {...svg}>
          <path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" />
          <path d="M10 13h6m0 0l-2.5-2.5M16 13l-2.5 2.5" />
        </svg>
      ),
    },
  ];

  const node = (
    <div className={`selball ${selecting ? "open" : ""}`} data-nodrag>
      {acts.map((a, i) => (
        <div key={a.key} className="selball-item" style={{ ["--i" as string]: acts.length - i }}>
          <span className="selball-label">{a.label}</span>
          <button
            type="button"
            className={`selball-btn ${a.primary ? "primary" : ""}`}
            aria-label={a.label}
            title={a.label}
            disabled={a.disabled || !selecting}
            tabIndex={selecting ? 0 : -1}
            onClick={a.onClick}
          >
            {a.icon}
          </button>
        </div>
      ))}
      <button
        type="button"
        className="selball-btn selball-main"
        aria-label={selecting ? "退出多选" : "多选"}
        title={selecting ? "退出多选" : "多选 / 移动文件"}
        aria-pressed={selecting}
        onClick={onToggle}
      >
        {selecting ? (
          <svg {...svg}>
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        ) : (
          <svg {...svg}>
            <circle cx="12" cy="12" r="8.5" />
            <path d="M8.5 12.2l2.4 2.4 4.6-5" />
          </svg>
        )}
        {selecting && count > 0 && <span className="selball-badge">{count > 999 ? "999+" : count}</span>}
      </button>
    </div>
  );

  return typeof document === "undefined" ? null : createPortal(node, document.body);
}
