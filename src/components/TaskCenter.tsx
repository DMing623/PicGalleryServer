"use client";
// SPDX-License-Identifier: MIT

import { Icon } from "./Icon";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "@/lib/api";
import { clearVisibleInterval, deferWhileScrolling, keepStable, visibleInterval } from "@/lib/perf";
import { bytes } from "@/lib/format";
import { type JobDto, jobActive, jobFraction, groupBatches } from "@/lib/jobs";
import { navigateApp, useApp } from "./AppProvider";
import { useDialog } from "./DialogProvider";

interface BannerDto {
  id: string;
  kind: "success" | "error" | "info";
  title: string;
  body: string;
  link: string | null;
  createdAt: string;
}

/**
 * 全局任务中心(挂在 Shell):
 *  1. 全局横幅:解压完成 / 后台打包完成等通知,存数据库,**只有点「确认」才消失**,刷新页面、退出再登录都还在;
 *  2. 后台任务托盘:进行中的解压 / 打包(含已点「后台执行」的),显示进度,可取消;任务完成时静默刷新相册与图库。
 */
export default function TaskCenter() {
  const { me } = useApp();
  const dlg = useDialog();
  const uid = me?.user?.id ?? null;
  const [items, setItems] = useState<BannerDto[]>([]);
  const [total, setTotal] = useState(0);
  const [jobs, setJobs] = useState<JobDto[]>([]);
  const [open, setOpen] = useState(false);
  const [acking, setAcking] = useState(false);
  const handled = useRef<Set<string> | null>(null);
  const hadBanner = useRef(0);
  const fetchDone = useRef<Map<string, number>>(new Map());

  const loadBanners = useCallback(async () => {
    try {
      const r = await api<{ items: BannerDto[]; total?: number }>("/banners");
      setItems((prev) => keepStable(prev, r.items));
      setTotal(r.total ?? r.items.length);
    } catch {
      /* 网络抖动 */
    }
  }, []);

  const loadJobs = useCallback(async () => {
    try {
      const r = await api<{ items: JobDto[] }>("/jobs");
      setJobs((prev) => keepStable(prev, r.items));
      // 首次加载:已结束的任务只记录不刷新;之后从「进行中」变成「完成」的解压任务 → 静默刷新
      if (!handled.current) handled.current = new Set(r.items.filter((j) => !jobActive(j)).map((j) => j.id));
      let refresh = false;
      // 直链后台下载:每完成一个文件就静默刷新一次图库(不清空列表、不动滚动位置),新图片陆续出现
      for (const j of r.items) {
        if (j.kind !== "fetch" || !jobActive(j)) continue;
        const prev = fetchDone.current.get(j.id);
        fetchDone.current.set(j.id, j.progress.doneFiles);
        if (prev !== undefined && j.progress.doneFiles > prev) refresh = true;
      }
      for (const j of r.items) {
        if (!jobActive(j) && !handled.current.has(j.id)) {
          handled.current.add(j.id);
          if ((j.kind === "extract" && j.status === "done") || ((j.kind === "fetch" || j.kind === "import") && j.status !== "failed")) refresh = true;
        }
      }
      if (refresh) {
        window.dispatchEvent(new Event("pgs:changed"));
        window.dispatchEvent(new Event("pgs:albums"));
      }
    } catch {
      /* 网络抖动 */
    }
  }, []);

  useEffect(() => {
    if (!uid) {
      setItems([]);
      setJobs([]);
      handled.current = null;
      return;
    }
    void loadBanners();
    void loadJobs();
    const onEvt = () => {
      void loadBanners();
      void loadJobs();
    };
    window.addEventListener("pgs:jobs", onEvt);
    window.addEventListener("focus", onEvt);
    const tickBanners = deferWhileScrolling(() => loadBanners()); // 切回标签页由 visibleInterval 自己补跑,不再重复监听 visibilitychange
    const t = visibleInterval(tickBanners, 20_000);
    return () => {
      window.removeEventListener("pgs:jobs", onEvt);
      window.removeEventListener("focus", onEvt);
      clearVisibleInterval(t);
    };
  }, [uid, loadBanners, loadJobs]);

  const active = jobs.filter(jobActive);
  const anyActive = active.length > 0;
  useEffect(() => {
    if (!uid) return;
    const tickJobs = deferWhileScrolling(() => loadJobs()); // 返回 Promise:慢响应时不并发叠加
    const t = visibleInterval(tickJobs, anyActive ? 2000 : 15_000);
    return () => clearVisibleInterval(t);
  }, [uid, anyActive, loadJobs]);

  // 出现新横幅时立即刷新任务列表(横幅意味着有任务刚结束)
  useEffect(() => {
    if (items.length > hadBanner.current) void loadJobs();
    hadBanner.current = items.length;
  }, [items.length, loadJobs]);

  if (!uid || typeof document === "undefined") return null;
  const b = items[items.length - 1] ?? null; // 最早的一条优先(列表按时间倒序)
  const first = items.length ? items[items.length - 1] : null;

  /** 托盘里点 ✕:先弹确认框;解压 = 中止并删除压缩包(已入库的文件保留),打包 = 中止并清除产物 */
  async function cancelJob(j: JobDto) {
    const stalled = j.kind === "extract" && j.status === "uploading";
    const downloading = j.kind === "extract" && j.status === "downloading";
    const extract = j.kind === "extract" && !downloading && !stalled;
    const fetching = j.kind === "fetch" || j.kind === "import";
    const ok = await dlg.confirm({
      title: stalled ? "放弃未完成的上传?" : downloading ? "取消压缩包下载?" : extract ? "取消解压并删除压缩包?" : fetching ? "取消后台下载?" : "取消打包?",
      message: stalled
        ? `是否放弃「${j.title}」的上传?已上传的分片会被清除。`
        : downloading
        ? `是否取消「${j.title}」的下载?已下载的部分会被清除。`
        : extract
        ? `是否取消「${j.title}」的解压,并删除已上传的压缩包?\n已经解压入库的文件会保留,压缩包删除后无法继续解压或重试。`
        : fetching
          ? `是否取消「${j.title}」的后台下载?\n已经下载入库的文件会保留,尚未完成的链接将被放弃。`
          : `是否取消「${j.title}」的打包并清除已生成的内容?`,
      confirmText: stalled ? "放弃上传" : downloading ? "取消下载" : extract ? "取消解压并删除压缩包" : fetching ? "取消下载" : "取消打包",
      cancelText: "继续执行",
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/jobs/${j.id}`, { method: "DELETE" });
    } catch {
      /* 任务可能刚好结束,刷新列表即可 */
    }
    await loadJobs();
    window.dispatchEvent(new Event("pgs:jobs"));
  }

  /** 全部确认:一次清掉所有待确认横幅(服务端按用户批量置已确认) */
  async function ackAll() {
    setAcking(true);
    try {
      await api("/banners/ack-all", { method: "POST", json: {} });
      setItems([]);
      setTotal(0);
    } catch {
      /* 失败则保留,用户可再次点击 */
    } finally {
      setAcking(false);
    }
  }

  async function ack(id: string) {
    setAcking(true);
    try {
      await api(`/banners/${id}/ack`, { method: "POST" });
      setItems((l) => l.filter((x) => x.id !== id));
    } catch {
      /* 失败则保留,用户可再次点击 */
    } finally {
      setAcking(false);
    }
  }

  const colors = { success: "color-mix(in srgb, #16a34a 34%, var(--surface))", error: "color-mix(in srgb, #f59e0b 38%, var(--surface))", info: "color-mix(in srgb, var(--accent) 30%, var(--surface))" };
  const node = (
    <>
      {first && b && (
        <div className="fixed inset-x-0 top-0 z-[300] flex justify-center px-3" style={{ paddingTop: "calc(env(safe-area-inset-top, 0px) + 8px)" }} role="alertdialog" aria-live="assertive" aria-label="全局通知">
          <div className="glass-strong fade-in flex max-h-[calc(100dvh-1.5rem)] w-full min-w-0 max-w-xl flex-col self-start overflow-y-auto overscroll-contain rounded-2xl p-4 shadow-2xl" style={{ background: colors[b.kind], border: "1px solid color-mix(in srgb, var(--fg) 18%, transparent)", backdropFilter: "blur(16px)" }}>
            <div className="flex shrink-0 items-start gap-3">
              <Icon name={b.kind === "success" ? "checkCircle" : b.kind === "error" ? "alert" : "info"} size={20} />
              <div className="min-w-0 flex-1">
                <div className="font-semibold [overflow-wrap:anywhere]">{b.title}</div>
                {b.body && <p className="mt-1 whitespace-pre-line text-sm [overflow-wrap:anywhere]">{b.body}</p>}
                {Math.max(total, items.length) > 1 && <p className="muted mt-1 text-xs">还有 {Math.max(total, items.length) - 1} 条待确认通知</p>}
              </div>
            </div>
            <div className="mt-3 flex shrink-0 flex-wrap justify-end gap-2">
              {b.link && (
                <button
                  className="btn !py-1 text-xs"
                  onClick={() => {
                    navigateApp(b.link!);
                  }}
                >
                  查看
                </button>
              )}
              {Math.max(total, items.length) > 1 && (
                <button className="btn !py-1 text-xs" disabled={acking} onClick={() => void ackAll()}>
                  全部确认({Math.max(total, items.length)})
                </button>
              )}
              <button className="btn btn-primary !py-1 text-xs" disabled={acking} onClick={() => void ack(b.id)}>
                确认
              </button>
            </div>
          </div>
        </div>
      )}

      {anyActive && (
        <div className="fixed left-3 z-[110]" style={{ bottom: "calc(env(safe-area-inset-bottom, 0px) + 66px)" }}>
          {open && (
            <div className="glass-strong fade-in mb-2 w-[min(22rem,calc(100vw-1.5rem))] space-y-2 rounded-2xl p-3 text-sm shadow-2xl">
              {groupBatches(active).map((j) => {
                const f = jobFraction(j);
                return (
                  <div key={j.id} className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate font-medium"><Icon name={j.kind === "extract" ? (j.status === "uploading" ? "pause" : j.status === "downloading" ? "download" : "archive") : j.kind === "fetch" ? "download" : j.kind === "import" ? "inbox" : "archive"} />{" "}
                    {j.kind === "extract" ? (j.status === "uploading" ? "未完成的上传" : j.status === "downloading" ? "下载压缩包" : "解压") : j.kind === "fetch" ? "直链下载" : j.kind === "import" ? "导入" : "打包"} · {j.title}</span>
                      <span className="muted text-xs">{j.status === "queued" ? "排队" : j.status === "uploading" ? "待续传" : j.status === "downloading" && j.progress.totalBytes <= 0 ? bytes(j.progress.doneBytes) : `${Math.round(f * 100)}%`}</span>
                      <button className="btn !px-1.5 !py-0 text-xs" title="取消" onClick={() => void cancelJob(j)}>
                        ✕
                      </button>
                    </div>
                    <div className="h-1.5 overflow-hidden rounded-full" style={{ background: "color-mix(in srgb, var(--fg) 10%, transparent)" }}>
                      <div className="h-full rounded-full transition-all" style={{ width: `${Math.round(f * 100)}%`, background: "var(--accent)" }} />
                    </div>
                    <div className="muted truncate text-[11px]" title={j.stage}>
                      {j.status === "downloading" || j.status === "uploading"
                        ? j.stage
                        : j.kind === "fetch"
                        ? `${j.progress.doneFiles}/${j.progress.totalFiles} 个 · 已下载 ${bytes(j.progress.doneBytes)} · ${j.stage}`
                        : `${j.progress.doneFiles}/${j.progress.totalFiles} · ${bytes(j.progress.doneBytes)}/${bytes(j.progress.totalBytes)} · ${j.stage}`}
                    </div>
                  </div>
                );
              })}
              {active.some((j) => j.kind === "pack") && (
                <button className="btn !py-0.5 text-xs" onClick={() => navigateApp("/settings")}>
                  到「设置 → 相册管理 → 分享」查看
                </button>
              )}
            </div>
          )}
          <button className="btn glass shadow-lg" onClick={() => setOpen((v) => !v)} aria-expanded={open} title="后台任务">
            <span className="inline-block animate-pulse"><Icon name="hourglass" size={14} /></span> 后台任务 {active.length} 项 · {Math.round((active.reduce((n, j) => n + jobFraction(j), 0) / active.length) * 100)}%
          </button>
        </div>
      )}
    </>
  );
  return createPortal(node, document.body);
}
