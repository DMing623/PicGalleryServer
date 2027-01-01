"use client";
// SPDX-License-Identifier: MIT

import { Icon } from "./Icon";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

/** 压缩包密码输入弹窗(上传压缩包勾选「有密码」/ 打包设置密码时弹出)。Portal 到 body,层级高于上传/打包对话框 */
export default function PasswordDialog({
  title,
  hint,
  initial = "",
  confirmText = "确定",
  onConfirm,
  onCancel,
}: {
  title: string;
  hint?: string;
  initial?: string;
  confirmText?: string;
  onConfirm: (pw: string) => void;
  onCancel: () => void;
}) {
  const [pw, setPw] = useState(initial);
  const [show, setShow] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  const bad = pw.length > 128 || /[\u0000-\u001f\u007f]/.test(pw);
  const submit = () => {
    if (pw && !bad) onConfirm(pw);
  };
  const node = (
    <div
      className="fixed inset-0 z-[260] flex items-center justify-center p-4"
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") onCancel();
        if (e.key === "Enter") submit();
      }}
    >
      <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={onCancel} />
      <div className="glass-strong fade-in relative w-full max-w-sm rounded-3xl p-5 shadow-2xl" role="dialog" aria-modal="true" aria-label={title}>
        <h3 className="text-base font-semibold"><Icon name="key" size={16} /> {title}</h3>
        {hint && <p className="muted mt-1 text-xs">{hint}</p>}
        <div className="mt-3 flex gap-2">
          <input ref={input} className="field flex-1" type={show ? "text" : "password"} value={pw} onChange={(e) => setPw(e.target.value)} placeholder="输入压缩包密码" autoComplete="off" maxLength={128} />
          <button type="button" className="btn !py-1 text-xs" onClick={() => setShow((v) => !v)}>
            {show ? "隐藏" : "显示"}
          </button>
        </div>
        {bad && <p className="mt-1 text-xs text-red-600">密码不能超过 128 个字符,且不能包含控制字符</p>}
        <div className="mt-4 flex justify-end gap-2">
          <button className="btn" onClick={onCancel}>
            取消
          </button>
          <button className="btn btn-primary" onClick={submit} disabled={!pw || bad}>
            {confirmText}
          </button>
        </div>
      </div>
    </div>
  );
  return typeof document === "undefined" ? null : createPortal(node, document.body);
}
