"use client";
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { api, ApiErr } from "@/lib/api";
import { bytes } from "@/lib/format";
import AlbumPickerDialog from "./AlbumPickerDialog";
import { useDialog } from "./DialogProvider";

/** 前端生成抽帧任务标识(getRandomValues 在非 HTTPS 下同样可用;randomUUID 不行) */
function newToken(): string {
  const a = new Uint8Array(16);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, "0")).join("");
}

function fmtTime(sec: number): string {
  const ms = Math.round(sec * 1000);
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(h)}:${p(m)}:${p(s)}.${p(ms % 1000, 3)}`;
}

type Phase =
  | { kind: "idle" }
  | { kind: "extracting"; token: string; time: number }
  | { kind: "pick"; token: string; time: number; filename: string; size: number };

/**
 * 视频查看器顶栏的「截图」按钮 + 抽帧蒙版 + 保存相册选择:
 *  点击 → 暂停视频并读取播放器真实时间点 → 后端对原视频原画质无损 PNG 抽帧(蒙版提示进行中,可取消并清除残留)
 *  → 抽帧成功后弹出相册文件树,选择截图存放的相册(取消 = 放弃截图并清除暂存文件)。
 */
export default function VideoFrameCapture({
  mediaId,
  videoRef,
  defaultAlbum,
  buttonClass,
  onSaved,
}: {
  mediaId: string;
  videoRef: RefObject<HTMLVideoElement | null>;
  /** 视频所在相册代码(相册选择对话框的默认选中项) */
  defaultAlbum: string | null;
  buttonClass: string;
  /** 截图已保存(Viewer 关闭时据此刷新图库) */
  onSaved?: () => void;
}) {
  const dlg = useDialog();
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [toast, setToast] = useState("");
  const abortRef = useRef<AbortController | null>(null);
  const phaseRef = useRef<Phase>(phase);
  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  /** 取消:中止请求 + 通知后端杀 ffmpeg 并删除暂存文件 */
  const discard = useCallback((token: string) => {
    abortRef.current?.abort();
    abortRef.current = null;
    void api(`/media/frame/${token}`, { method: "DELETE", keepalive: true }).catch(() => undefined);
  }, []);

  const cancel = useCallback(() => {
    const p = phaseRef.current;
    if (p.kind !== "idle") discard(p.token);
    setPhase({ kind: "idle" });
  }, [discard]);

  // 切换视频 / 关闭查看器时清理进行中的任务
  useEffect(
    () => () => {
      const p = phaseRef.current;
      if (p.kind !== "idle") discard(p.token);
    },
    [discard],
  );
  useEffect(() => {
    const p = phaseRef.current;
    if (p.kind === "idle") return;
    discard(p.token);
    setPhase({ kind: "idle" });
  }, [mediaId, discard]);

  // 抽帧进行中:Esc = 取消;屏蔽其它快捷键,避免误切换/关闭查看器
  useEffect(() => {
    if (phase.kind === "idle") return;
    const h = (e: KeyboardEvent) => {
      const t = (e.target as HTMLElement | null)?.tagName;
      if (phase.kind === "extracting") {
        e.stopPropagation();
        if (e.key === "Escape") cancel();
      } else if (t !== "INPUT" && t !== "TEXTAREA" && e.key !== "Escape") {
        e.stopPropagation();
      }
    };
    window.addEventListener("keydown", h, true);
    return () => window.removeEventListener("keydown", h, true);
  }, [phase.kind, cancel]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(""), 4500);
    return () => clearTimeout(t);
  }, [toast]);

  async function start() {
    if (phaseRef.current.kind !== "idle") return;
    const el = videoRef.current;
    if (!el) {
      void dlg.alert("视频尚未加载,请等待播放器就绪后再截图。");
      return;
    }
    // 真实时间点:截图瞬间播放器的 currentTime;抽帧期间暂停播放
    const time = Math.max(0, el.currentTime || 0);
    try {
      el.pause();
    } catch {
      /* ignore */
    }
    const token = newToken();
    const ac = new AbortController();
    abortRef.current = ac;
    setPhase({ kind: "extracting", token, time });
    try {
      const r = await api<{ token: string; filename: string; size: number; time: number }>(`/media/${mediaId}/frame`, {
        method: "POST",
        json: { time, job: token },
        signal: ac.signal,
      });
      if (ac.signal.aborted) return;
      abortRef.current = null;
      setPhase({ kind: "pick", token, time: r.time, filename: r.filename, size: r.size });
    } catch (e) {
      if (ac.signal.aborted || (e as Error).name === "AbortError") return; // 用户取消,已清理
      abortRef.current = null;
      discard(token);
      setPhase({ kind: "idle" });
      void dlg.alert((e as ApiErr).message || "截图失败", "截图失败");
    }
  }

  async function save(album: string | null) {
    const p = phaseRef.current;
    if (p.kind !== "pick") return;
    const r = await api<{ id: string; filename: string }>(`/media/frame/${p.token}/save`, { method: "POST", json: { album } });
    setPhase({ kind: "idle" });
    setToast(`截图已保存:${r.filename}`);
    onSaved?.();
    window.dispatchEvent(new Event("pgs:albums"));
  }

  const busy = phase.kind !== "idle";
  const overlay =
    typeof document === "undefined"
      ? null
      : createPortal(
          <>
            {phase.kind === "extracting" && (
              <div
                className="fixed inset-0 z-[120] flex items-center justify-center p-6 text-white"
                style={{ background: "rgba(8,8,8,.55)", backdropFilter: "blur(10px)", WebkitBackdropFilter: "blur(10px)" }}
                role="alertdialog"
                aria-modal="true"
                aria-label="截图抽帧进行中"
              >
                <div className="flex w-full max-w-xs flex-col items-center gap-3 rounded-2xl bg-black/55 px-6 py-6 text-center shadow-2xl">
                  <span className="hd-spinner" />
                  <p className="text-sm font-medium">截图抽帧进行中…</p>
                  <p className="text-xs leading-relaxed text-white/70">
                    正在对原视频 {fmtTime(phase.time)} 处进行原画质无损 PNG 抽帧,视频已暂停。
                  </p>
                  <button type="button" className="btn !border-white/30 !bg-white/15 !text-white hover:!bg-white/25" onClick={cancel}>
                    取消
                  </button>
                </div>
              </div>
            )}
            {toast && (
              <div
                role="status"
                className="pointer-events-none fixed inset-x-0 z-[125] mx-auto w-fit max-w-[90%] break-all rounded-full bg-black/80 px-4 py-2 text-xs text-white shadow-lg"
                style={{ bottom: "calc(env(safe-area-inset-bottom,0px) + 24px)" }}
              >
                ✓ {toast}
              </div>
            )}
          </>,
          document.body,
        );

  return (
    <>
      <button className={buttonClass} onClick={() => void start()} disabled={busy} aria-label="截图" title="截图:原画质无损 PNG 抽帧">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M4 8a2 2 0 012-2h1.5l1.2-1.8A1 1 0 019.5 4h5a1 1 0 01.8.2L16.5 6H18a2 2 0 012 2v9a2 2 0 01-2 2H6a2 2 0 01-2-2V8z" />
          <circle cx="12" cy="12.5" r="3.4" />
        </svg>
      </button>
      {overlay}
      {phase.kind === "pick" && (
        <AlbumPickerDialog
          title="保存截图到相册"
          description={`${phase.filename}(PNG · ${bytes(phase.size)} · 时间点 ${fmtTime(phase.time)})。选择截图存放的相册,取消则放弃本次截图。`}
          initialCode={defaultAlbum}
          rootLabel="未归类 (收件箱)"
          confirmLabel="保存截图"
          busyLabel="保存中…"
          onConfirm={save}
          onClose={cancel}
        />
      )}
    </>
  );
}
