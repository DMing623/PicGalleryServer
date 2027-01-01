"use client";
// SPDX-License-Identifier: MIT

import { Icon } from "../Icon";
import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/api";
import { clearVisibleInterval, deferWhileScrolling, keepStable, visibleInterval } from "@/lib/perf";
import { bytes } from "@/lib/format";
import { EXPIRY_CHOICES, type JobDto, absUrl, copyText, jobActive, jobFraction } from "@/lib/jobs";
import { useApp } from "../AppProvider";
import { useDialog } from "../DialogProvider";
import { OnlineShareList } from "../ShareDialog";

/**
 * 设置 → 相册管理 → 分享:打包分享的管理页。
 *  - 被观察(标签页处于前台且页面可见)时才轮询:有进行中的打包 1 秒一次(实时进度),否则 6 秒一次;
 *  - 每条显示被打包内容的详细信息(来源相册/文件、含子相册、文件数/体积/图片视频数、文件夹明细);
 *  - 完成后直链明文展示、可无限次复制;可随时修改有效期(最长永久),过期由服务端自动删除压缩包并保留「已自动清除」记录。
 */

function Share({ j, tz, onChanged }: { j: JobDto; tz: string; onChanged: () => void }) {
  const dlg = useDialog();
  const [copied, setCopied] = useState(false);
  const [detail, setDetail] = useState<JobDto["detail"]>(j.detail);
  const [custom, setCustom] = useState("");
  const fmt = (v: string | null) => (v ? new Date(v).toLocaleString("zh-CN", { timeZone: tz, hour12: false }) : "—");
  const s = j.share;
  const url = s?.url ? absUrl(s.url) : "";
  const running = jobActive(j);
  const f = jobFraction(j);
  const d = detail ?? j.detail;

  async function setExpiry(hours: number | null) {
    try {
      await api(`/shares/${j.id}`, { method: "PATCH", json: { expireHours: hours } });
      onChanged();
    } catch (e) {
      await dlg.alert((e as Error).message, "修改失败");
    }
  }

  const chip = running ? (j.status === "queued" ? "排队中" : "打包中") : j.status === "done" ? "可下载" : j.status === "expired" ? "已过期 · 已自动清除" : j.status === "canceled" ? "已取消" : "失败";
  const chipCls = j.status === "done" ? "" : j.status === "failed" ? "text-red-600" : "muted";

  return (
    <div className="panel rounded-2xl p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 break-all font-medium"><Icon name="archive" /> {j.title}</span>
        <span className={`chip ${chipCls}`}>{chip}</span>
        {j.params.hasPassword && <span className="chip"><Icon name="key" size={12} /> 已加密</span>}
        <span className="muted ml-auto text-xs">
          {j.owner.name} · {fmt(j.createdAt)}
        </span>
      </div>

      {d && (
        <p className="muted mt-1 text-xs">
          来源:{d.source === "album" ? `相册「${d.albumName}」${d.includeSub ? "(含子相册)" : "(仅本相册)"}` : "所选文件"} · {d.files} 个文件(图片 {d.images} / 视频 {d.videos}) · {bytes(d.bytes)}
        </p>
      )}
      {d && d.folders.length > 0 && (
        <details
          className="mt-1 text-xs"
          onToggle={async (e) => {
            if ((e.target as HTMLDetailsElement).open && d.foldersTruncated && detail === j.detail) {
              try {
                setDetail((await api<JobDto>(`/jobs/${j.id}`)).detail);
              } catch {
                /* 保持摘要 */
              }
            }
          }}
        >
          <summary className="cursor-pointer select-none">被压缩的文件夹明细({d.folders.length}{d.foldersTruncated ? "+" : ""} 个)</summary>
          <ul className="mt-1 max-h-48 space-y-0.5 overflow-y-auto overscroll-contain rounded-xl p-2" style={{ background: "color-mix(in srgb, var(--surface) 60%, transparent)" }}>
            {d.folders.map((x) => (
              <li key={x.path} className="flex gap-2">
                <span className="min-w-0 flex-1 break-all"><Icon name="folder" /> {x.path === "/" ? "(压缩包根目录)" : x.path}</span>
                <span className="muted shrink-0">{x.files} 个 · {bytes(x.bytes)}</span>
              </li>
            ))}
          </ul>
        </details>
      )}

      {running && (
        <div className="mt-2 space-y-1">
          <div className="flex items-center gap-2">
            <div className="h-2 flex-1 overflow-hidden rounded-full" style={{ background: "color-mix(in srgb, var(--fg) 10%, transparent)" }}>
              <div className="h-full rounded-full transition-all" style={{ width: `${Math.round(f * 100)}%`, background: "var(--accent)" }} />
            </div>
            <span className="muted w-10 text-right text-xs">{Math.round(f * 100)}%</span>
          </div>
          <p className="muted truncate text-xs" title={j.stage}>
            {j.progress.doneFiles}/{j.progress.totalFiles} 个文件 · {bytes(j.progress.doneBytes)}/{bytes(j.progress.totalBytes)} · {j.stage}
          </p>
        </div>
      )}

      {j.status === "done" && s?.url && (
        <div className="mt-2 space-y-2">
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
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span>
              {bytes(s.fileSize)} · 下载 {s.downloads} 次{s.lastDownloadAt ? `(最近 ${fmt(s.lastDownloadAt)})` : ""}
            </span>
            <span className="muted">· {s.expiresAt ? `到期 ${fmt(s.expiresAt)}` : "永久有效"}</span>
            <span className="flex-1" />
            <select
              className="field !w-auto !py-1 text-xs"
              value=""
              onChange={(e) => {
                const v = e.target.value;
                if (!v) return;
                void setExpiry(v === "never" ? null : Number(v));
              }}
              aria-label="修改有效期(从现在起算)"
            >
              <option value="">修改有效期…</option>
              {EXPIRY_CHOICES.map((c) => (
                <option key={c.value} value={c.value}>
                  从现在起 {c.label}
                </option>
              ))}
            </select>
            <input className="field !w-20 !py-1 text-xs" type="number" min={1} placeholder="小时" value={custom} onChange={(e) => setCustom(e.target.value)} />
            <button className="btn !py-1 text-xs" disabled={!custom || Number(custom) < 1} onClick={() => void setExpiry(Number(custom)).then(() => setCustom(""))}>
              自定义
            </button>
          </div>
          {j.stats.missing ? <p className="text-xs text-amber-600">有 {j.stats.missing} 个源文件已不可读,打包时已跳过。</p> : null}
        </div>
      )}

      {j.status === "expired" && <p className="muted mt-2 text-xs">压缩包已于 {fmt(j.clearedAt)} 到期并由服务器自动删除({bytes(s?.fileSize ?? 0)}),此条为清除记录。下载 {s?.downloads ?? 0} 次。</p>}
      {(j.status === "failed" || j.status === "canceled") && <p className="mt-2 text-xs text-red-600">{j.error ?? "任务未完成"}</p>}

      <div className="mt-2 flex justify-end">
        <button
          className="btn btn-danger !py-1 text-xs"
          onClick={async () => {
            const msg = running ? "中止打包并删除该任务?" : j.status === "done" ? "删除压缩包和这条记录?直链将立即失效。" : "删除这条记录?";
            if (!(await dlg.confirm({ title: running ? "中止打包" : "删除", message: msg, confirmText: "删除", danger: true }))) return;
            try {
              await api(`/shares/${j.id}`, { method: "DELETE" });
              onChanged();
            } catch (e) {
              await dlg.alert((e as Error).message, "删除失败");
            }
          }}
        >
          {running ? "中止并删除" : "删除"}
        </button>
      </div>
    </div>
  );
}

export default function ShareTab({ active }: { active: boolean }) {
  const { me } = useApp();
  const [items, setItems] = useState<JobDto[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const anyRunning = items.some(jobActive);

  const load = useCallback(async () => {
    try {
      const r = await api<{ items: JobDto[] }>("/shares");
      setItems((prev) => keepStable(prev, r.items));
      setError("");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoaded(true);
    }
  }, []);

  // 被观察时才轮询:标签页在前台且文档可见
  useEffect(() => {
    if (!active) return;
    void load();
    const tick = deferWhileScrolling(() => load()); // 返回 Promise:任务运行时 1s 周期也不会并发叠加
    const t = visibleInterval(tick, anyRunning ? 1000 : 6000);
    const onJobs = () => void load();
    window.addEventListener("pgs:jobs", onJobs);
    return () => {
      clearVisibleInterval(t);
      window.removeEventListener("pgs:jobs", onJobs);
    };
  }, [active, anyRunning, load]);

  return (
    <div className="space-y-3 py-3">
      <OnlineShareList active={active} />
      <div className="panel rounded-2xl p-3 text-sm">
        <div className="font-medium"><Icon name="archive" /> 打包分享</div>
        <p className="muted mt-1 text-xs">
          在相册页顶部的压缩包图标、或图库多选球里的压缩包图标发起打包。这里是只打包、不压缩的 ZIP(不浪费 CPU / 内存);完成后给出免登录直链,可随时复制,
          到期后服务器自动删除压缩包并保留清除记录。持有直链即可下载,请按需设置有效期与密码。
        </p>
      </div>
      {error && <p className="text-sm text-red-600">{error}</p>}
      {!loaded && <p className="muted py-6 text-center text-sm">加载中…</p>}
      {loaded && !items.length && !error && <p className="muted py-6 text-center text-sm">还没有打包记录</p>}
      {items.map((j) => (
        <Share key={j.id} j={j} tz={me?.site.timezone ?? "Asia/Shanghai"} onChanged={load} />
      ))}
    </div>
  );
}
