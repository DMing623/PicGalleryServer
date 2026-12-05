"use client";
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/api";
import { dateTime } from "@/lib/format";
import { useDialog } from "./DialogProvider";

interface FileKey {
  id: string;
  key: string | null;
  label: string;
  expiresAt: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  useCount: number;
}

/** 过期时间选项:value 为小时数,never = 永久(最长) */
const CHOICES: Array<[string, string]> = [
  ["1", "1 小时"],
  ["24", "24 小时"],
  ["168", "7 天"],
  ["720", "30 天"],
  ["never", "永久"],
  ["custom", "自定义小时"],
];

function LinkLine({ value }: { value: string }) {
  const [ok, setOk] = useState(false);
  return (
    <div className="flex items-center gap-2">
      <input readOnly className="field !py-1 text-xs" value={value} onFocus={(e) => e.currentTarget.select()} />
      <button
        className="btn !px-2 !py-1 text-xs"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setOk(true);
            setTimeout(() => setOk(false), 1200);
          } catch {
            /* 剪贴板不可用时静默失败 */
          }
        }}
      >
        {ok ? "✓" : "复制"}
      </button>
    </div>
  );
}

/**
 * 详情页「单文件临时链接」:只对当前这一个文件有效的源文件链接,可选过期时间(最长永久)。
 * 与管理员全局密钥不同:即使别人拿到这个密钥,也只能取这一个文件,不能偷下其它文件;
 * 管理员可随时在这里查看完整链接(不像全局密钥只显示一次)。仅 `keys` 权限可见,由父组件控制。
 */
export default function FileKeyPanel({ mediaId, fileUrl }: { mediaId: string; fileUrl: string }) {
  const dlg = useDialog();
  const [keys, setKeys] = useState<FileKey[]>([]);
  const [choice, setChoice] = useState("24");
  const [hours, setHours] = useState(48);
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    try {
      const r = await api<{ keys: FileKey[] }>(`/media/${mediaId}/keys`);
      setKeys(r.keys);
      setErr("");
    } catch (e) {
      setErr((e as Error).message);
    }
  }, [mediaId]);

  useEffect(() => {
    setKeys([]);
    void load();
  }, [load]);

  async function create() {
    setBusy(true);
    setErr("");
    try {
      const h = choice === "custom" ? hours : Number(choice);
      if (choice !== "never" && (!Number.isFinite(h) || h <= 0 || h > 8760)) throw new Error("自定义小时数应在 1 ~ 8760 之间");
      await api(`/media/${mediaId}/keys`, {
        method: "POST",
        json: { label: label.trim() || undefined, expires: choice === "never" ? "never" : "custom", ttlHours: choice === "never" ? undefined : h },
      });
      setLabel("");
      await load();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function remove(k: FileKey) {
    const ok = await dlg.confirm({ title: "删除单文件链接", message: "删除后该链接立即失效,已分享出去的人将无法再下载。", confirmText: "删除", danger: true });
    if (!ok) return;
    try {
      await api(`/keys/${k.id}`, { method: "DELETE" });
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  return (
    <div className="mt-3 border-t pt-3" style={{ borderColor: "var(--border)" }}>
      <h5 className="mb-1 text-xs font-semibold">单文件临时链接</h5>
      <p className="muted mb-2 text-xs">只对这一个文件有效:别人即使拿到链接中的密钥,也无法用它下载其它文件。可选过期时间,最长永久;此处始终可查看完整链接。</p>
      <div className="flex flex-wrap items-center gap-2">
        <select className="field !w-auto !py-1 text-xs" value={choice} onChange={(e) => setChoice(e.target.value)} aria-label="过期时间">
          {CHOICES.map(([v, l]) => <option key={v} value={v}>{v === "never" ? "永久有效" : v === "custom" ? l : `${l}后过期`}</option>)}
        </select>
        {choice === "custom" && (
          <input className="field !w-24 !py-1 text-xs" type="number" min={1} max={8760} value={hours} onChange={(e) => setHours(Number(e.target.value))} aria-label="自定义小时数" />
        )}
        <input className="field !w-32 !py-1 text-xs" placeholder="备注(可选)" maxLength={80} value={label} onChange={(e) => setLabel(e.target.value)} />
        <button className="btn btn-primary !py-1 text-xs" disabled={busy} onClick={create}>{busy ? "生成中…" : "生成临时链接"}</button>
      </div>
      {err && <p className="mt-1.5 text-xs text-red-600">{err}</p>}
      <div className="mt-2 space-y-2">
        {keys.map((k) => {
          const link = k.key ? `${fileUrl}?key=${encodeURIComponent(k.key)}` : "";
          return (
            <div key={k.id} className="rounded-xl p-2" style={{ background: "color-mix(in srgb, var(--accent) 8%, transparent)" }}>
              <div className="muted mb-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px]">
                <span>{k.expiresAt ? `${dateTime(k.expiresAt)} 过期` : "永久有效"}</span>
                {k.label && <span>备注:{k.label}</span>}
                <span>已用 {k.useCount} 次</span>
                <span className="flex-1" />
                {link && <a className="underline" href={`${link}&dl=1`}>下载</a>}
                <button className="text-red-600 underline" onClick={() => void remove(k)}>删除</button>
              </div>
              {link ? <LinkLine value={link} /> : <p className="muted text-xs">明文不可用</p>}
            </div>
          );
        })}
        {!keys.length && <p className="muted text-xs">暂无单文件临时链接</p>}
      </div>
    </div>
  );
}
