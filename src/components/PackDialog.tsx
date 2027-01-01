"use client";
// SPDX-License-Identifier: MIT

import { Icon } from "./Icon";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "@/lib/api";
import { bytes } from "@/lib/format";
import { EXPIRY_CHOICES, type JobDto, absUrl, copyText, jobFraction } from "@/lib/jobs";
import { navigateApp } from "./AppProvider";
import PasswordDialog from "./PasswordDialog";
import { useBodyLock } from "@/lib/modal-lock";

export type PackTarget = { mode: "files"; ids: string[] } | { mode: "album"; code: string; name: string; hasChildren: boolean };

/**
 * 打包确认 / 进度弹窗(多选球的「压缩包」图标、相册页头的压缩包图标共用):
 *  确认(可选密码、过期时间、是否含子相册)→ 进度条(可「后台执行」)→ 完成后直接给出可复制的直链。
 * 只打包不压缩:服务端写入 stored ZIP,几乎不占 CPU/内存。
 */
export default function PackDialog({ target, onClose }: { target: PackTarget; onClose: () => void }) {
  const [includeSub, setIncludeSub] = useState(true);
  const [includePrivate, setIncludePrivate] = useState(false);
  const [hasPw, setHasPw] = useState(false);
  const [password, setPassword] = useState("");
  const [pwOpen, setPwOpen] = useState(false);
  const [expiry, setExpiry] = useState("24");
  const [custom, setCustom] = useState("48");
  const [job, setJob] = useState<JobDto | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const jobId = useRef<string | null>(null);

  useBodyLock();

  const running = !!job && (job.status === "queued" || job.status === "running");
  useEffect(() => {
    if (!running || !jobId.current) return;
    let stop = false;
    (async () => {
      while (!stop) {
        await new Promise((r) => setTimeout(r, 800));
        try {
          const j = await api<JobDto>(`/jobs/${jobId.current}`);
          if (stop) return;
          setJob(j);
          if (j.status !== "queued" && j.status !== "running") {
            window.dispatchEvent(new Event("pgs:jobs"));
            return;
          }
        } catch {
          /* 下一轮重试 */
        }
      }
    })();
    return () => {
      stop = true;
    };
  }, [running]);

  async function confirm() {
    setBusy(true);
    setError("");
    try {
      const hours = expiry === "custom" ? Number(custom) : expiry === "never" ? null : Number(expiry);
      if (expiry === "custom" && (!Number.isFinite(hours) || (hours as number) < 1)) throw new Error("请输入有效的过期小时数(≥1)");
      const j = await api<JobDto>("/jobs/pack", {
        method: "POST",
        json: target.mode === "files" ? { ids: target.ids, password: hasPw ? password : undefined, expireHours: hours } : { album: target.code, includeSub: target.hasChildren ? includeSub : false, includePrivate: target.hasChildren && includeSub ? includePrivate : undefined, password: hasPw ? password : undefined, expireHours: hours },
      });
      jobId.current = j.id;
      setJob(j);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function background() {
    if (jobId.current) await api(`/jobs/${jobId.current}/background`, { method: "POST" }).catch(() => undefined);
    window.dispatchEvent(new Event("pgs:jobs"));
    onClose();
  }

  async function cancel() {
    if (jobId.current) await api(`/jobs/${jobId.current}`, { method: "DELETE" }).catch(() => undefined);
    window.dispatchEvent(new Event("pgs:jobs"));
    onClose();
  }

  const frac = job ? jobFraction(job) : 0;
  const title = target.mode === "files" ? `打包 ${target.ids.length} 个文件` : `打包相册「${target.name}」`;
  const url = job?.share?.url ? absUrl(job.share.url) : "";
  const bar = (v: number) => (
    <div className="h-2 flex-1 overflow-hidden rounded-full" style={{ background: "color-mix(in srgb, var(--fg) 10%, transparent)" }}>
      <div className="h-full rounded-full transition-all" style={{ width: `${Math.round(v * 100)}%`, background: "var(--accent)" }} />
    </div>
  );

  const node = (
    <div className="fixed inset-0 z-[130] flex items-center justify-center p-3" onKeyDown={(e) => e.key === "Escape" && !running && !pwOpen && onClose()}>
      <div className="absolute inset-0 bg-black/45 backdrop-blur-sm" onClick={() => !running && !busy && onClose()} />
      <div className="glass-strong fade-in relative flex max-h-full w-full max-w-md flex-col overflow-y-auto rounded-3xl p-5 shadow-2xl" role="dialog" aria-modal="true" aria-label={title}>
        <h2 className="text-lg font-semibold"><Icon name="archive" size={18} /> {title}</h2>

        {!job && (
          <div className="mt-3 space-y-3 text-sm">
            <p>
              确认把{target.mode === "files" ? "所选文件" : "该相册的全部内容"}打包成一个 ZIP 压缩包?
              <span className="muted block text-xs">只打包、不压缩,不占用多余 CPU 与内存;压缩包内的文件夹按页面上看到的相册层级命名,不会出现服务器上的目录 ID。完成后可在「设置 → 相册管理 → 分享」查看进度、复制直链。</span>
            </p>
            {target.mode === "album" && target.hasChildren && (
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={includeSub} onChange={(e) => setIncludeSub(e.target.checked)} /> 包含子相册中的内容(保留子相册的文件夹层级)
              </label>
            )}
            {target.mode === "album" && target.hasChildren && includeSub && (
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={includePrivate} onChange={(e) => setIncludePrivate(e.target.checked)} /> 同时包含「私有」子相册(默认只含公开子相册;直链持有者都能下载,请谨慎)
              </label>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={hasPw}
                  onChange={(e) => {
                    setHasPw(e.target.checked);
                    if (e.target.checked) setPwOpen(true);
                    else setPassword("");
                  }}
                />
                设置压缩包密码(AES-256)
              </label>
              {hasPw && password && (
                <button className="btn !py-0.5 text-xs" onClick={() => setPwOpen(true)}>
                  <Icon name="key" /> 已设置 · 修改
                </button>
              )}
            </div>
            <label className="block">
              <span className="muted mb-1 block text-xs">压缩包有效期(到期后服务器自动删除)</span>
              <div className="flex gap-2">
                <select className="field" value={expiry} onChange={(e) => setExpiry(e.target.value)}>
                  {EXPIRY_CHOICES.map((c) => (
                    <option key={c.value} value={c.value}>
                      {c.label}
                    </option>
                  ))}
                  <option value="custom">自定义小时数…</option>
                </select>
                {expiry === "custom" && <input className="field w-28" type="number" min={1} max={87600} value={custom} onChange={(e) => setCustom(e.target.value)} />}
              </div>
            </label>
            {error && <p className="rounded-xl p-2 text-xs" style={{ background: "rgba(220,38,38,.12)", color: "#b91c1c" }}>{error}</p>}
            <div className="flex justify-end gap-2 pt-1">
              <button className="btn" onClick={onClose} disabled={busy}>
                取消
              </button>
              <button className="btn btn-primary" onClick={() => void confirm()} disabled={busy || (hasPw && !password)}>
                {busy ? "正在创建…" : "确认打包"}
              </button>
            </div>
          </div>
        )}

        {job && running && (
          <div className="mt-3 space-y-2 text-sm">
            <div className="flex items-center gap-2">
              {bar(frac)}
              <span className="muted w-24 text-right text-xs">{job.status === "queued" ? "排队中" : `${Math.round(frac * 100)}%`}</span>
            </div>
            <p className="muted truncate text-xs" title={job.stage}>
              {job.progress.doneFiles}/{job.progress.totalFiles} 个文件 · {bytes(job.progress.doneBytes)}/{bytes(job.progress.totalBytes)} · {job.stage}
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <button className="btn btn-danger" onClick={() => void cancel()}>
                取消打包
              </button>
              <button className="btn btn-primary" onClick={() => void background()}>
                后台执行
              </button>
            </div>
          </div>
        )}

        {job && job.status === "done" && job.share?.url && (
          <div className="mt-3 space-y-2 text-sm">
            <p><Icon name="checkCircle" /> 打包完成:{job.progress.doneFiles} 个文件 · {bytes(job.share.fileSize)}{job.params.hasPassword ? " · 已加密" : ""}</p>
            <div className="flex gap-2">
              <input className="field flex-1 font-mono text-[12px]" readOnly value={url} onFocus={(e) => e.currentTarget.select()} />
              <button
                className="btn btn-primary shrink-0"
                onClick={async () => {
                  setCopied(await copyText(url));
                  setTimeout(() => setCopied(false), 1500);
                }}
              >
                {copied ? "已复制 ✓" : "复制直链"}
              </button>
            </div>
            <p className="muted text-xs">{job.share.expiresAt ? `有效期至 ${new Date(job.share.expiresAt).toLocaleString()},到期后自动删除。` : "永久有效,可在「设置 → 相册管理 → 分享」随时删除或修改有效期。"}</p>
            {job.stats.missing ? <p className="text-xs text-amber-600">有 {job.stats.missing} 个源文件已不可读,已跳过。</p> : null}
            <div className="flex justify-end gap-2 pt-2">
              <button
                className="btn"
                onClick={() => {
                  onClose();
                  navigateApp("/settings");
                }}
              >
                前往分享页
              </button>
              <button className="btn btn-primary" onClick={onClose}>
                关闭
              </button>
            </div>
          </div>
        )}

        {job && (job.status === "failed" || job.status === "canceled" || job.status === "expired") && (
          <div className="mt-3 space-y-2 text-sm">
            <p className="text-red-600"><Icon name="xCircle" /> {job.error ?? "打包未完成"}</p>
            <div className="flex justify-end pt-2">
              <button className="btn btn-primary" onClick={onClose}>
                关闭
              </button>
            </div>
          </div>
        )}

        {pwOpen && (
          <PasswordDialog
            title="设置压缩包密码"
            hint="下载后解压需要输入此密码(WinZip AES-256,7-Zip / Bandizip / WinRAR / macOS Keka 均可解压)。请自行牢记,服务器不会明文展示。"
            initial={password}
            onConfirm={(pw) => {
              setPassword(pw);
              setPwOpen(false);
            }}
            onCancel={() => {
              setPwOpen(false);
              if (!password) setHasPw(false);
            }}
          />
        )}
      </div>
    </div>
  );
  return typeof document === "undefined" ? null : createPortal(node, document.body);
}
