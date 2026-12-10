"use client";
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

export type HomeMode = "upload" | "album" | "fav";

const svg = { viewBox: "0 0 24 24", width: 18, height: 18, fill: "none", stroke: "currentColor", strokeWidth: 2.2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true } as const;

/**
 * 图库首页右下角的「视图球」(样式与相册里的多选小黑球一致,位置相同):
 * 点击后分裂出 上传时间 / 相册 / 收藏夹 三个功能球,选择图库的展示方式。
 * 它只切换「展示哪一批图片视频」,没有文件夹属性,也没有文件多选/移动/删除功能。
 * 必须 Portal 到 body(祖先带 backdrop-filter 时 fixed 会塌缩,见 project.md §13)。
 */
export default function ViewBall({
  mode,
  canFav,
  onPick,
}: {
  mode: HomeMode;
  /** 已登录才有收藏夹;游客点击收藏夹球时不可用 */
  canFav: boolean;
  onPick: (m: HomeMode) => void;
}) {
  const [open, setOpen] = useState(false);

  // 通知样式层:回到顶部按钮需要给小黑球让位
  useEffect(() => {
    const el = document.documentElement;
    el.dataset.pgsBall = "1";
    return () => {
      delete el.dataset.pgsBall;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const h = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [open]);

  const acts: Array<{ key: HomeMode; label: string; disabled?: boolean; icon: React.ReactNode }> = [
    {
      key: "upload",
      label: "上传时间",
      icon: (
        <svg {...svg}>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M12 7.5V12l3 2" />
        </svg>
      ),
    },
    {
      key: "album",
      label: "相册",
      icon: (
        <svg {...svg}>
          <path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" />
        </svg>
      ),
    },
    {
      key: "fav",
      label: canFav ? "收藏夹" : "收藏夹(登录后可用)",
      disabled: !canFav,
      icon: (
        <svg {...svg}>
          <path d="M12 20.5s-7.5-4.6-9.4-9.3C1.2 7.8 3.3 4.5 6.6 4.5c2 0 3.4 1.1 5.4 3.2 2-2.1 3.4-3.2 5.4-3.2 3.3 0 5.4 3.3 4 6.7-1.9 4.7-9.4 9.3-9.4 9.3z" />
        </svg>
      ),
    },
  ];

  const node = (
    <>
      {open && <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} aria-hidden />}
      <div className={`selball viewball ${open ? "open" : ""}`} data-nodrag>
        {acts.map((a, i) => (
          <div key={a.key} className="selball-item" style={{ ["--i" as string]: acts.length - i }}>
            <span className="selball-label">{a.key === mode ? `${a.label} · 当前` : a.label}</span>
            <button
              type="button"
              className={`selball-btn ${a.key === mode ? "primary" : ""}`}
              aria-label={a.label}
              title={a.label}
              disabled={a.disabled || !open}
              tabIndex={open ? 0 : -1}
              onClick={() => {
                setOpen(false);
                onPick(a.key);
              }}
            >
              {a.icon}
            </button>
          </div>
        ))}
        <button
          type="button"
          className="selball-btn selball-main"
          aria-label={open ? "收起视图选项" : "切换图库展示方式"}
          title={open ? "收起" : "切换展示方式:上传时间 / 相册 / 收藏夹"}
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? (
            <svg {...svg}>
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          ) : (
            <svg {...svg}>
              <rect x="3.5" y="3.5" width="7" height="9" rx="1.6" />
              <rect x="13.5" y="3.5" width="7" height="5" rx="1.6" />
              <rect x="13.5" y="11.5" width="7" height="9" rx="1.6" />
              <rect x="3.5" y="15.5" width="7" height="5" rx="1.6" />
            </svg>
          )}
        </button>
      </div>
    </>
  );

  return typeof document === "undefined" ? null : createPortal(node, document.body);
}
