"use client";
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { useEffect } from "react";
import { createPortal } from "react-dom";

/**
 * 右下角常驻的「+」上传悬浮球(取代原底部工具栏里的「上传」按钮)。
 * 位于右下角球列的最底层,紧贴底部工具栏上方;「多选球 / 视图球 / 回到顶部」整体上移一格(样式 `html[data-pgs-upball]`)。
 * 必须 Portal 到 body:避免被带 backdrop-filter 的祖先改变 fixed 的包含块。
 */
export default function UploadBall({ onClick }: { onClick: () => void }) {
  useEffect(() => {
    const el = document.documentElement;
    el.dataset.pgsUpball = "1";
    return () => {
      delete el.dataset.pgsUpball;
    };
  }, []);
  if (typeof document === "undefined") return null;
  return createPortal(
    <button type="button" className="upball" aria-label="上传" title="上传文件" onClick={onClick} data-nodrag>
      <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" aria-hidden>
        <path d="M12 5v14M5 12h14" />
      </svg>
    </button>,
    document.body,
  );
}
