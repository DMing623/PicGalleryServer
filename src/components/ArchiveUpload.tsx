"use client";
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import { bytes } from "@/lib/format";
import { type JobDto, jobFraction } from "@/lib/jobs";
import { scanZip, type ZipScan } from "@/lib/zipscan";
import { IMAGE_EXT, VIDEO_EXT } from "@/server/media/types";
import PasswordDialog from "./PasswordDialog";

const MEDIA_RE = new RegExp(`\\.(${[...Object.keys(IMAGE_EXT), ...Object.keys(VIDEO_EXT)].join("|")})$`, "i");
const isMedia = (n: string) => MEDIA_RE.test(n);
const PARALLEL = 3;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Phase = "idle" | "uploading" | "extracting" | "done" | "failed";

interface Init {
  jobId: string;
  chunkSize: number;
  total: number;
  size: number;
  received: number[];
  resumed: boolean;
}

function putChunk(url: string, blob: Blob, onLoaded: (n: number) => void, signal: AbortSignal): Promise<{ status: number; error?: string }> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.upload.onprogress = (e) => e.lengthComputable && onLoaded(e.loaded);
    xhr.onload = () => {
      let error: string | undefined;
      if (xhr.status >= 300) {
        try {
          error = JSON.parse(xhr.responseText)?.error?.message;
        } catch {
          /* 非 JSON(如 CDN 错误页) */
        }
      }
      resolve({ status: xhr.status, error: error ?? (xhr.status >= 300 ? `HTTP ${xhr.status}` : undefined) });
    };
    xhr.onerror = () => resolve({ status: 0, error: "网络错误" });
    xhr.ontimeout = () => resolve({ status: 0, error: "上传超时" });
    xhr.onabort = () => resolve({ status: -1, error: "已取消" });
    signal.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(blob);
  });
}

/**
 * 「压缩包」上传模式(UploadDialog 的第三个标签):分片上传(3 路并行,断线自动重连续传)→ 服务器解压入库 → 进度可见,
 * 解压阶段可「后台执行」。返回 body / footer 两段 JSX 供 UploadDialog 拼装,busy=true 时不可关闭对话框。
 */
export function useArchiveUpload(opts: { album: string; storage: string; dupSkip: boolean; keepName: boolean; canSub: boolean; blocked: boolean; onViewAlbum: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [scan, setScan] = useState<ZipScan | null>(null);
  const [autoSub, setAutoSub] = useState(false);
  const [hasPw, setHasPw] = useState(false);
  const [password, setPassword] = useState("");
  const [pwOpen, setPwOpen] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [pct, setPct] = useState(0);
  const [netMsg, setNetMsg] = useState("");
  const [resumed, setResumed] = useState(false);
  const [error, setError] = useState("");
  const [job, setJob] = useState<JobDto | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const ctl = useRef<AbortController | null>(null);
  const jobId = useRef<string | null>(null);
  const cancelled = useRef(false);
  const phaseRef = useRef<Phase>("idle");
  phaseRef.current = phase;

  const pick = useCallback(async (f: File | undefined) => {
    if (!f || phaseRef.current === "uploading") return;
    if (!/\.zip$/i.test(f.name)) {
      setError("目前仅支持 .zip 压缩包(含 ZIP64 与加密 ZIP)");
      return;
    }
    setError("");
    setFile(f);
    setScan(null);
    setJob(null);
    setPhase("idle");
    setScan(await scanZip(f, isMedia));
  }, []);

  /** 上传期间禁止刷新/关闭标签页 */
  useEffect(() => {
    if (phase !== "uploading") return;
    const h = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [phase]);

  /** 解压阶段:轮询任务进度;结束后静默刷新相册与图库 */
  useEffect(() => {
    if (phase !== "extracting" || !jobId.current) return;
    let stop = false;
    const id = jobId.current;
    (async () => {
      while (!stop) {
        try {
          const j = await api<JobDto>(`/jobs/${id}`);
          if (stop) return;
          setJob(j);
          if (j.status === "done" || j.status === "failed" || j.status === "canceled") {
            setPhase(j.status === "done" ? "done" : "failed");
            if (j.status !== "failed") {
              window.dispatchEvent(new Event("pgs:changed"));
              window.dispatchEvent(new Event("pgs:albums"));
            }
            window.dispatchEvent(new Event("pgs:jobs"));
            return;
          }
        } catch {
          /* 网络抖动:下一轮重试 */
        }
        await sleep(1000);
      }
    })();
    return () => {
      stop = true;
    };
  }, [phase]);

  /** 对话框被关闭时若仍在解压,标记为后台任务(完成后由全局横幅提示) */
  useEffect(
    () => () => {
      if (phaseRef.current === "extracting" && jobId.current) void api(`/jobs/${jobId.current}/background`, { method: "POST" }).catch(() => undefined);
    },
    [],
  );

  async function start() {
    if (!file) return;
    setError("");
    setNetMsg("");
    cancelled.current = false;
    const ac = new AbortController();
    ctl.current = ac;
    setPhase("uploading");
    setPct(0);
    try {
      const init = await api<Init>("/jobs/archive/init", {
        method: "POST",
        json: { filename: file.name, size: file.size, lastModified: file.lastModified, album: opts.album || null, storage: opts.storage, autoSub: opts.canSub && autoSub, duplicate: opts.dupSkip ? "skip" : "keep", keepName: opts.keepName },
      });
      jobId.current = init.jobId;
      setResumed(init.resumed);
      const { chunkSize, total } = init;
      const have = new Set(init.received);
      const sizeOf = (i: number) => Math.min(chunkSize, file.size - i * chunkSize);
      const loaded = new Map<number, number>();
      let done = 0;
      for (const i of have) done += sizeOf(i);
      const report = () => {
        let cur = done;
        for (const v of loaded.values()) cur += v;
        setPct(Math.min(99, Math.floor((cur / file.size) * 100)));
      };
      report();
      const queue: number[] = [];
      for (let i = 0; i < total; i++) if (!have.has(i)) queue.push(i);
      let fatal = "";
      const worker = async () => {
        while (!fatal && !cancelled.current) {
          const i = queue.shift();
          if (i === undefined) return;
          const blob = file.slice(i * chunkSize, i * chunkSize + sizeOf(i));
          for (let attempt = 0; ; attempt++) {
            if (cancelled.current) return;
            const r = await putChunk(`/api/v1/jobs/archive/${init.jobId}/chunk?index=${i}`, blob, (n) => {
              loaded.set(i, n);
              report();
            }, ac.signal);
            loaded.delete(i);
            if (r.status >= 200 && r.status < 300) {
              done += blob.size;
              setNetMsg("");
              report();
              break;
            }
            if (r.status === -1) return;
            // 断网 / 限流 / 5xx:无限次退避重连(上限 15 秒),直到恢复或用户取消;其它错误(4xx)为致命
            if (r.status === 0 || r.status === 408 || r.status === 429 || r.status >= 500) {
              setNetMsg(`连接中断,正在自动重连…(${r.error ?? ""})`);
              if (r.status === 0 && typeof navigator !== "undefined" && navigator.onLine === false) {
                await new Promise<void>((res) => {
                  const t = setTimeout(res, 15000);
                  window.addEventListener("online", () => { clearTimeout(t); res(); }, { once: true });
                });
              } else await sleep(Math.min(15000, 1000 * 2 ** Math.min(attempt, 4)));
              continue;
            }
            fatal = `第 ${i + 1}/${total} 片失败:${r.error ?? `HTTP ${r.status}`}`;
            return;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(PARALLEL, Math.max(1, queue.length)) }, worker));
      if (cancelled.current) return;
      if (fatal) throw new Error(fatal);
      setPct(100);
      const j = await api<JobDto>(`/jobs/archive/${init.jobId}/complete`, {
        method: "POST",
        json: { password: hasPw ? password : undefined, album: opts.album || null, autoSub: opts.canSub && autoSub, duplicate: opts.dupSkip ? "skip" : "keep", keepName: opts.keepName },
      });
      setJob(j);
      setPhase("extracting");
    } catch (e) {
      if (cancelled.current) return;
      setError((e as Error).message);
      setPhase("idle");
      setNetMsg("");
    }
  }

  async function cancelUpload() {
    cancelled.current = true;
    ctl.current?.abort();
    const id = jobId.current;
    if (id) await api(`/jobs/${id}`, { method: "DELETE" }).catch(() => undefined);
    jobId.current = null;
    setPhase("idle");
    setPct(0);
    setNetMsg("");
  }

  async function cancelExtract() {
    const id = jobId.current;
    if (id) await api(`/jobs/${id}`, { method: "DELETE" }).catch(() => undefined);
    reset();
  }

  async function background() {
    const id = jobId.current;
    if (id) await api(`/jobs/${id}/background`, { method: "POST" }).catch(() => undefined);
    window.dispatchEvent(new Event("pgs:jobs"));
    reset();
  }

  async function retry() {
    const id = jobId.current;
    if (!id) return;
    try {
      setJob(await api<JobDto>(`/jobs/${id}/retry`, { method: "POST" }));
      setPhase("extracting");
    } catch (e) {
      setError((e as Error).message);
    }
  }

  function reset() {
    jobId.current = null;
    setFile(null);
    setScan(null);
    setJob(null);
    setPhase("idle");
    setPct(0);
    setError("");
    setHasPw(false);
    setPassword("");
  }

  const busy = phase === "uploading";
  const frac = job ? jobFraction(job) : 0;
  const bar = (v: number) => (
    <div className="h-2 flex-1 overflow-hidden rounded-full" style={{ background: "color-mix(in srgb, var(--fg) 10%, transparent)" }}>
      <div className="h-full rounded-full transition-all" style={{ width: `${Math.round(v * 100)}%`, background: "var(--accent)" }} />
    </div>
  );

  const body = (
    <div className="mt-3 space-y-3 text-sm">
      {phase === "idle" && (
        <div
          className={`rounded-2xl border-2 border-dashed border-line p-5 text-center transition ${opts.blocked ? "cursor-not-allowed opacity-50" : "cursor-pointer hover:border-[var(--accent)]"}`}
          onClick={() => !opts.blocked && input.current?.click()}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            if (!opts.blocked) void pick(e.dataTransfer.files[0]);
          }}
        >
          {file ? <span className="font-medium">{file.name}</span> : "拖拽 .zip 压缩包到这里,或点击选择"}
          {file && <span className="muted ml-2 text-xs">{bytes(file.size)}</span>}
          <input ref={input} type="file" accept=".zip,application/zip" hidden onClick={(e) => e.stopPropagation()} onChange={(e) => { void pick(e.target.files?.[0]); e.target.value = ""; }} />
        </div>
      )}

      {phase === "idle" && file && (
        <>
          {scan && (
            <p className="muted text-xs">
              🔍 压缩包内共 {scan.files} 个文件,其中图片/视频 {scan.media} 个{scan.nested ? `,分布在 ${scan.folders.length} 个文件夹中` : ",没有嵌套文件夹"}
              {scan.encrypted ? ",检测到已加密(请勾选「压缩包有密码」)" : ""}。
            </p>
          )}
          <label className="flex items-start gap-2" title="勾选后:压缩包里的文件夹会自动变成同名子相册(多层嵌套逐层创建);不勾选:所有图片/视频不论在哪个文件夹,都统一放进当前相册">
            <input type="checkbox" className="mt-1" checked={autoSub} disabled={!opts.canSub} onChange={(e) => setAutoSub(e.target.checked)} />
            <span>
              自动创建与压缩包内文件夹同名的子相册
              <span className="muted block text-xs">
                {scan?.nested ? `检测到嵌套文件夹(${scan.folders.slice(0, 3).join("、")}${scan.folders.length > 3 ? " 等" : ""})。` : ""}
                勾选:文件夹 → 同名子相册(挂载目录相册则在服务器目录下建同名文件夹并链接为子相册);不勾选:所有文件统一放入当前相册。
                {!opts.canSub ? "(需要「管理相册」权限)" : ""}
              </span>
            </span>
          </label>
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
              压缩包有密码
            </label>
            {hasPw && password && (
              <button className="btn !py-0.5 text-xs" onClick={() => setPwOpen(true)}>
                🔑 已设置 · 修改
              </button>
            )}
          </div>
        </>
      )}

      {phase === "uploading" && (
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate font-medium">{file?.name}</span>
            <span className="muted text-xs">{pct}%</span>
          </div>
          <div className="flex items-center gap-2">{bar(pct / 100)}</div>
          <p className="muted text-xs">
            {resumed ? "已检测到 24 小时内未传完的同一压缩包,从断点继续,只补传缺失的分片。" : ""}
            上传期间请<b>不要关闭或刷新页面</b>。断线会自动重连;若中途离开,服务器保留残留 24 小时,24 小时内再次上传同一压缩包可继续,否则自动清除。
          </p>
          {netMsg && <p className="rounded-xl p-2 text-xs" style={{ background: "rgba(245,158,11,.18)" }}>⚠️ {netMsg}</p>}
        </div>
      )}

      {phase === "extracting" && job && (
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate font-medium">📦 {job.title}</span>
            <span className="muted text-xs">{job.status === "queued" ? "排队中" : `解压中 ${Math.round(frac * 100)}%`}</span>
          </div>
          <div className="flex items-center gap-2">{bar(frac)}</div>
          <p className="muted truncate text-xs" title={job.stage}>
            {job.progress.totalFiles ? `${job.progress.doneFiles}/${job.progress.totalFiles} 个文件 · ` : ""}
            {job.progress.totalBytes ? `${bytes(job.progress.doneBytes)}/${bytes(job.progress.totalBytes)} · ` : ""}
            {job.stage || "处理中…"}
          </p>
          <p className="muted text-xs">上传已完成。解压在服务器后台进行,可点「后台执行」关闭本窗口,完成后会弹出全局横幅提示。</p>
        </div>
      )}

      {(phase === "done" || phase === "failed") && job && (
        <div className="space-y-2 rounded-2xl p-3" style={{ background: phase === "done" && !job.stats.failed ? "color-mix(in srgb, var(--accent) 18%, transparent)" : "rgba(245,158,11,.18)" }}>
          <div className="font-medium">
            {phase === "done" ? (job.stats.failed ? `⚠️ 解压完成,但有 ${job.stats.failed} 个文件失败` : "✅ 解压完成") : `❌ ${job.status === "canceled" ? "已取消" : "解压失败"}`}
          </div>
          {phase === "done" && (
            <p className="text-xs">
              新增 {job.stats.created ?? 0} 个 · 内容相同已跳过 {job.stats.duplicate ?? 0} 个
              {job.stats.albums ? ` · 创建子相册 ${job.stats.albums} 个` : ""}
              {job.stats.skipped ? ` · 忽略非图片/视频 ${job.stats.skipped} 个` : ""}。缩略图正在后台生成。{job.stats.archiveRetained ? "压缩包已保留 24 小时,可重试失败项。" : "压缩包已自动删除。"}
            </p>
          )}
          {job.error && <p className="text-xs text-red-600">{job.error}</p>}
          {job.stats.errors?.slice(0, 5).map((e) => (
            <p key={e.name} className="truncate text-[11px] text-red-600" title={`${e.name}:${e.error}`}>
              {e.name}:{e.error}
            </p>
          ))}
        </div>
      )}

      {error && <p className="rounded-xl p-2 text-xs" style={{ background: "rgba(220,38,38,.12)", color: "#b91c1c" }}>{error}</p>}
      {pwOpen && (
        <PasswordDialog
          title="输入压缩包密码"
          hint="密码只用于服务器解压,加密后临时保存在任务中,完成即丢弃。"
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
  );

  const footer = (
    <>
      {phase === "idle" && (
        <>
          <button className="btn ml-auto" onClick={reset} disabled={!file}>
            清空
          </button>
          <button className="btn btn-primary" onClick={() => void start()} disabled={!file || opts.blocked || (hasPw && !password)}>
            开始上传并解压
          </button>
        </>
      )}
      {phase === "uploading" && (
        <button className="btn btn-danger ml-auto" onClick={() => void cancelUpload()}>
          取消上传(清除残留)
        </button>
      )}
      {phase === "extracting" && (
        <>
          <button className="btn btn-danger ml-auto" onClick={() => void cancelExtract()}>
            取消解压
          </button>
          <button className="btn btn-primary" onClick={() => void background()}>
            后台执行
          </button>
        </>
      )}
      {(phase === "done" || phase === "failed") && (
        <>
          {phase === "failed" || job?.stats.archiveRetained ? (
            <button className="btn ml-auto" onClick={() => void retry()}>
              重试
            </button>
          ) : (
            <span className="ml-auto" />
          )}
          {phase === "done" && (
            <button className="btn btn-primary" onClick={opts.onViewAlbum}>
              查看相册
            </button>
          )}
          <button className="btn" onClick={reset}>
            继续上传其它压缩包
          </button>
        </>
      )}
    </>
  );

  return { body, footer, busy };
}
