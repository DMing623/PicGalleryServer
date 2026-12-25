"use client";
// SPDX-License-Identifier: MIT

import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { SaveBar, SetCard, SetRow, Switch } from "./ui";

const REPO_URL = "https://github.com/DMing623/PicGalleryServer";

interface Wm {
  enabled: boolean;
  text: string;
}

/** 设置 → 关于:项目地址、版本,以及高清预览水印的开关与自定义内容 */
export default function AboutTab() {
  const [version, setVersion] = useState("");
  const [wm, setWm] = useState<Wm | null>(null);
  const [savedText, setSavedText] = useState("");
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<{ version: string }>("/health").then((r) => setVersion(r.version)).catch(() => undefined);
    api<{ watermark?: Wm }>("/settings")
      .then((r) => {
        const w = r.watermark ?? { enabled: true, text: "" };
        setWm(w);
        setSavedText(w.text);
      })
      .catch((e) => setErr((e as Error).message));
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

  return (
    <div className="space-y-4">
      <SetCard title="PicGalleryServer" desc="自托管图片 / 视频相册画廊服务。">
        <SetRow label="版本" desc="当前运行的版本号">
          <span className="chip">{version ? `v${version}` : "…"}</span>
        </SetRow>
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
