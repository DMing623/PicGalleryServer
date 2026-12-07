"use client";
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { useEffect } from "react";
import { createPortal } from "react-dom";

const svg = { viewBox: "0 0 24 24", width: 18, height: 18, fill: "none", stroke: "currentColor", strokeWidth: 2.2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true } as const;

/**
 * 相册详情右下角常驻小黑球(与「回到顶部」按钮同列,但始终显示):
 *  - 点击进入多选模式(预览图出现圆圈选框),小黑球「分裂」出 全选 / 反选 / 全不选 / 移动 / 删除(垃圾桶)功能球
 *    (移动需 media.edit、删除需 media.delete,没有对应权限时该球不出现);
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
  onPack,
  onDelete,
}: {
  selecting: boolean;
  count: number;
  busy: boolean;
  onToggle: () => void;
  onSelectAll: () => void;
  onInvert: () => void;
  onClear: () => void;
  /** 不传 = 没有移动权限,不显示移动球 */
  onMove?: () => void;
  /** 不传 = 没有打包分享权限,不显示压缩包球 */
  onPack?: () => void;
  /** 不传 = 没有删除权限,不显示垃圾桶球 */
  onDelete?: () => void;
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

  const acts: Array<{ key: string; label: string; onClick: () => void; disabled?: boolean; primary?: boolean; danger?: boolean; icon: React.ReactNode }> = [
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
    ...(onMove
      ? [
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
        ]
      : []),
    ...(onPack
      ? [
          {
            key: "pack",
            label: count ? `压缩包 (${count})` : "压缩包",
            onClick: onPack,
            disabled: busy || count === 0,
            primary: true,
            icon: (
              <svg {...svg}>
                <path d="M5 4h14a1 1 0 011 1v15a1 1 0 01-1 1H5a1 1 0 01-1-1V5a1 1 0 011-1z" />
                <path d="M12 4v3m0 2v2m0 2v2" />
                <rect x="10" y="15" width="4" height="4" rx="1" />
              </svg>
            ),
          },
        ]
      : []),
    ...(onDelete
      ? [
          {
            key: "delete",
            label: count ? `删除 (${count})` : "删除",
            onClick: onDelete,
            disabled: busy || count === 0,
            danger: true,
            icon: (
              <svg {...svg}>
                <path d="M4 7h16" />
                <path d="M10 11v6M14 11v6" />
                <path d="M6 7l1 12a2 2 0 002 2h6a2 2 0 002-2l1-12" />
                <path d="M9 7V4.5A1.5 1.5 0 0110.5 3h3A1.5 1.5 0 0115 4.5V7" />
              </svg>
            ),
          },
        ]
      : []),
  ];

  const node = (
    <div className={`selball ${selecting ? "open" : ""}`} data-nodrag>
      {acts.map((a, i) => (
        <div key={a.key} className="selball-item" style={{ ["--i" as string]: acts.length - i }}>
          <span className="selball-label">{a.label}</span>
          <button
            type="button"
            className={`selball-btn ${a.primary ? "primary" : ""} ${a.danger ? "danger" : ""}`}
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
        title={selecting ? "退出多选" : "多选 / 移动 / 删除文件"}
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
