"use client";
// SPDX-License-Identifier: MIT

import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/api";
import { copyText } from "@/lib/jobs";
import { dateTime } from "@/lib/format";
import { SaveBar, SetCard, SetRow, Switch } from "./ui";

const REPO_URL = "https://github.com/DMing623/PicGalleryServer";
const UPGRADE_CMD = "docker compose pull && docker compose up -d";

interface Wm {
  enabled: boolean;
  text: string;
}

export interface UpdateInfo {
  currentVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  source: "ghcr" | "github" | null;
  imageTag: string;
  imageDigest: string | null;
  imageCreatedAt: string | null;
  revision: string | null;
  releaseUrl: string;
  checkedAt: string;
  error: string | null;
}

/** 设置 → 关于:项目地址、版本、main 镜像最新版本检测提醒,以及高清预览水印的开关与自定义内容 */
export default function AboutTab() {
  const [version, setVersion] = useState("");
  const [upd, setUpd] = useState<UpdateInfo | null>(null);
  const [checking, setChecking] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const [wm, setWm] = useState<Wm | null>(null);
  const [savedText, setSavedText] = useState("");
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const checkUpdate = useCallback(async (force = false) => {
    setChecking(true);
    try {
      const r = await api<UpdateInfo>(force ? "/system/update?force=1" : "/system/update");
      setUpd(r);
      if (r.currentVersion) setVersion(r.currentVersion);
      try {
        sessionStorage.setItem("pgs-update-check", JSON.stringify({ at: Date.now(), data: r }));
      } catch {
        /* 忽略隐私模式 storage 异常 */
      }
      window.dispatchEvent(new CustomEvent("pgs:update-status", { detail: r }));
    } catch (e) {
      setUpd((prev) => ({
        currentVersion: prev?.currentVersion ?? version,
        latestVersion: prev?.latestVersion ?? null,
        hasUpdate: prev?.hasUpdate ?? false,
        source: prev?.source ?? null,
        imageTag: "ghcr.io/dming623/picgalleryserver:latest",
        imageDigest: prev?.imageDigest ?? null,
        imageCreatedAt: prev?.imageCreatedAt ?? null,
        revision: prev?.revision ?? null,
        releaseUrl: `${REPO_URL}/releases/latest`,
        checkedAt: new Date().toISOString(),
        error: (e as Error).message || "检测失败",
      }));
    } finally {
      setChecking(false);
    }
  }, [version]);

  useEffect(() => {
    api<{ version: string }>("/health").then((r) => setVersion(r.version)).catch(() => undefined);
    void checkUpdate(false);
    api<{ watermark?: Wm }>("/settings")
      .then((r) => {
        const w = r.watermark ?? { enabled: true, text: "" };
        setWm(w);
        setSavedText(w.text);
      })
      .catch((e) => setErr((e as Error).message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function put(patch: Partial<Wm>) {
    setBusy(true);
    setMsg("");
    setErr("");
    try {
      const r = await api<{ watermark: Wm }>("/settings", { method: "PUT", json: { watermark: patch } });
      setWm(r.watermark);
      setSavedText(r.watermark.text);
      setMsg("✓ 已保存");
      return true;
    } catch (e) {
      setErr((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function toggle(v: boolean) {
    if (!wm) return;
    const prev = wm;
    setWm({ ...wm, enabled: v });
    if (!(await put({ enabled: v }))) setWm(prev);
  }

  async function copyUpgrade() {
    if (await copyText(UPGRADE_CMD)) {
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 1800);
    }
  }

  const displayVer = upd?.currentVersion || version;

  return (
    <div className="space-y-4">
      <SetCard title="PicGalleryServer" desc="自托管图片 / 视频相册画廊服务。">
        <SetRow label="当前版本" desc="当前服务端运行的版本号">
          <span className="chip">{displayVer ? `v${displayVer}` : "…"}</span>
          {upd && !upd.error && upd.latestVersion && (
            upd.hasUpdate ? (
              <span className="chip font-medium" style={{ background: "var(--accent)", color: "var(--accent-fg)" }}>
                发现新版本 v{upd.latestVersion}
              </span>
            ) : (
              <span className="muted text-xs">已是最新版本</span>
            )
          )}
        </SetRow>

        <SetRow
          label="版本更新检测"
          desc={
            <>
              检测 GitHub <code>main</code> 最新镜像(<code>ghcr.io/dming623/picgalleryserver:latest</code>)版本。
              {upd?.checkedAt && !checking && (
                <span className="block text-[11px] opacity-80">
                  上次检测:{dateTime(upd.checkedAt)}
                  {upd.source === "ghcr" && upd.imageCreatedAt ? ` · 镜像构建于 ${dateTime(upd.imageCreatedAt)}` : ""}
                  {upd.revision ? ` · ${upd.revision.slice(0, 7)}` : ""}
                </span>
              )}
            </>
          }
        >
          <div className="flex flex-wrap items-center gap-2">
            {upd?.latestVersion && !upd.error && (
              <span className="muted text-xs">main 最新:v{upd.latestVersion}</span>
            )}
            <button type="button" className="btn" disabled={checking} onClick={() => void checkUpdate(true)}>
              {checking ? "检测中…" : "检测更新"}
            </button>
          </div>
        </SetRow>

        {upd?.hasUpdate && upd.latestVersion && (
          <div
            className="my-2 rounded-2xl border p-3.5 text-sm"
            style={{
              borderColor: "color-mix(in srgb, var(--accent) 45%, transparent)",
              background: "color-mix(in srgb, var(--accent) 8%, transparent)",
            }}
            role="status"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-medium">
                发现新版本 v{upd.latestVersion}
                <span className="muted ml-2 text-xs font-normal">当前运行 v{displayVer}</span>
              </div>
              <a className="btn btn-primary !py-1 text-xs" href={upd.releaseUrl} target="_blank" rel="noopener noreferrer">
                查看 Release ↗
              </a>
            </div>
            <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs">
              <span className="muted">更新命令:</span>
              <code className="rounded-lg px-2 py-1 text-[11px]" style={{ background: "color-mix(in srgb, var(--fg) 8%, transparent)" }}>
                {UPGRADE_CMD}
              </code>
              <button type="button" className="btn !px-2.5 !py-1 text-xs" onClick={copyUpgrade}>
                {copiedCmd ? "✓ 已复制" : "复制"}
              </button>
            </div>
          </div>
        )}

        {upd?.error && (
          <p className="muted pb-2 text-xs" role="status">
            ⚠ {upd.error}(可点击右侧「项目地址」前往 GitHub 手动查看)
          </p>
        )}

        <SetRow label="项目地址" desc="源码、Issue 与发布说明">
          <a className="btn btn-primary" href={REPO_URL} target="_blank" rel="noopener noreferrer">
            GitHub · DMing623/PicGalleryServer ↗
          </a>
        </SetRow>
      </SetCard>

      <SetCard title="高清预览水印" desc="控制放大查看(高清预览)时,服务端是否把水印合成进图片像素。原图下载不受影响。">
        <SetRow label="添加水印" desc="关闭后高清预览不再带任何水印(登录用户的动态标识也一并关闭)。">
          <Switch checked={!!wm?.enabled} disabled={!wm || busy} onChange={toggle} label="是否开启水印" />
        </SetRow>
        {wm?.enabled && (
          <>
            <SetRow
              stack
              label="水印内容"
              desc={
                <>
                  留空则使用默认:<code>Source: 站点域名 · github.com/DMing623/PicGalleryServer</code>。可用宏 <code>{"{host}"}</code>(站点域名)、<code>{"{project}"}</code>(项目地址);最长 120 字符。
                  水印使用 DejaVu Sans 字体,中文需要配置 <code>HD_WM_FONT_FILE</code>。
                </>
              }
            >
              <input
                className="field w-full"
                maxLength={120}
                placeholder="默认:Source: {host} · {project}"
                value={wm.text}
                onChange={(e) => setWm({ ...wm, text: e.target.value })}
              />
            </SetRow>
            <SaveBar
              label="保存水印内容"
              inline
              busy={busy}
              msg={msg}
              err={err}
              dirty={wm.text.trim() !== savedText ? 1 : 0}
              onSave={() => put({ text: wm.text })}
              onDiscard={() => setWm({ ...wm, text: savedText })}
            />
          </>
        )}
        {!wm?.enabled && (msg || err) && <p className={`mt-2 text-sm ${err ? "text-red-600" : ""}`}>{err || msg}</p>}
      </SetCard>
    </div>
  );
}
