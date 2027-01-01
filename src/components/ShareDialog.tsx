"use client";
// SPDX-License-Identifier: MIT

import { Icon } from "./Icon";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, qs } from "@/lib/api";
import { copyText } from "@/lib/jobs";
import { useDialog } from "./DialogProvider";
import { Sheet } from "./Favorites";
import { clearVisibleInterval, visibleInterval } from "@/lib/perf";

/** 在线分享的前端 DTO(与 server/shares.ts#shareDto 对应) */
export interface OnlineShare {
  id: string;
  kind: "album" | "media";
  target: string | null;
  title: string;
  token: string;
  url: string;
  createdAt: string;
  createdByName: string;
  expiresAt: string;
  expired: boolean;
  views: number;
  lastViewAt: string | null;
  targetMissing: boolean;
  hasPassword?: boolean;
  only?: string | null;
  allowDownload?: boolean;
  downloadKey?: string;
}

export const SHARE_PRESETS: Array<{ label: string; hours: number }> = [
  { label: "1 小时", hours: 1 },
  { label: "6 小时", hours: 6 },
  { label: "24 小时", hours: 24 },
  { label: "3 天", hours: 72 },
  { label: "7 天", hours: 168 },
  { label: "30 天", hours: 720 },
];

/** 分享图标(三点连线) */
export function ShareIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="18" cy="5" r="3" />
      <circle cx="6" cy="12" r="3" />
      <circle cx="18" cy="19" r="3" />
      <path d="M8.6 13.5l6.8 4M15.4 6.5l-6.8 4" />
    </svg>
  );
}

export function remainText(expiresAt: string): string {
  const ms = new Date(expiresAt).getTime() - Date.now();
  if (ms <= 0) return "已过期";
  const m = Math.floor(ms / 60000);
  if (m < 60) return `剩余 ${Math.max(1, m)} 分钟`;
  const h = Math.floor(m / 60);
  if (h < 48) return `剩余 ${h} 小时 ${m % 60} 分`;
  return `剩余 ${Math.floor(h / 24)} 天 ${h % 24} 小时`;
}

/** 复制按钮的反馈状态:idle → ok(已复制 ✓)/ fail(复制失败),1.6 秒后自动恢复 */
type CopyState = "idle" | "ok" | "fail";
function useCopyFeedback(): [CopyState, (text: string) => Promise<boolean>] {
  const [state, setState] = useState<CopyState>("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const run = useCallback(async (text: string) => {
    const ok = await copyText(text);
    setState(ok ? "ok" : "fail");
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("idle"), 1600);
    return ok;
  }, []);
  return [state, run];
}

const copyLabel = (st: CopyState) => (st === "ok" ? "已复制 ✓" : st === "fail" ? "复制失败" : "复制");

const fmtTime = (v: string | null, tz?: string) => (v ? new Date(v).toLocaleString("zh-CN", { hour12: false, timeZone: tz }) : "—");

/** 单条分享:复制 / 续期 / 撤销 */
export function ShareItem({ s, onChanged, showTarget = false }: { s: OnlineShare; onChanged: () => void; showTarget?: boolean }) {
  const dlg = useDialog();
  const [copyState, doCopy] = useCopyFeedback();
  async function renew() {
    const v = await dlg.choose({
      title: "修改有效期",
      message: "从现在起重新计时(同一个链接,无需重新发送)",
      options: SHARE_PRESETS.map((p) => ({ value: String(p.hours), label: p.label })),
    });
    if (!v) return;
    try {
      await api(`/online-shares/${s.id}`, { method: "PATCH", json: { hours: Number(v) } });
      onChanged();
    } catch (e) {
      await dlg.alert((e as Error).message);
    }
  }
  async function revoke() {
    if (!(await dlg.confirm({ title: "撤销分享链接", message: "撤销后该链接立即失效,已打开的页面也无法继续加载内容。", confirmText: "撤销", danger: true }))) return;
    try {
      await api(`/online-shares/${s.id}`, { method: "DELETE" });
      onChanged();
    } catch (e) {
      await dlg.alert((e as Error).message);
    }
  }

  return (
    <div className="rounded-xl border border-line p-2.5 text-xs" style={s.expired || s.targetMissing ? { opacity: 0.65 } : undefined}>
      <div className="flex flex-wrap items-center gap-1.5">
        {showTarget && (
          <span className="min-w-0 truncate font-medium text-sm">
            <Icon name={s.kind === "album" ? "folder" : "image"} /> {s.title}
          </span>
        )}
        <span className={`chip ${s.expired ? "" : "chip-ok"}`}>{s.targetMissing ? "目标已删除" : remainText(s.expiresAt)}</span>
        <span className="muted"><Icon name="eye" size={12} /> {s.views}{s.hasPassword && <> · <Icon name="lock" size={12} className="mx-0.5" /></>}{s.allowDownload && <> · <Icon name="download" size={12} /></>}</span>
        <span className="muted ml-auto">{s.createdByName} · {fmtTime(s.createdAt)}</span>
      </div>
      <div className="mt-1.5 flex items-center gap-1.5">
        <input className="field !py-1 text-xs" readOnly value={s.url} onFocus={(e) => e.currentTarget.select()} />
        <button className="btn !py-1 text-xs" onClick={() => void doCopy(s.url)} disabled={s.expired} aria-live="polite">{copyLabel(copyState)}</button>
        <button className="btn !py-1 text-xs" onClick={() => void renew()}>改期限</button>
        <button className="btn btn-danger !py-1 text-xs" onClick={() => void revoke()}>撤销</button>
      </div>
      {s.lastViewAt && <p className="muted mt-1">最近访问:{fmtTime(s.lastViewAt)}</p>}
    </div>
  );
}

/** 设置页「分享」里的在线分享总览(admin 看全部,其余看自己创建的) */
export function OnlineShareList({ active = true }: { active?: boolean }) {
  const [items, setItems] = useState<OnlineShare[] | null>(null);
  const [err, setErr] = useState("");
  const load = useCallback(() => {
    api<{ shares: OnlineShare[] }>("/online-shares")
      .then((r) => setItems(r.shares))
      .catch((e) => setErr((e as Error).message));
  }, []);
  useEffect(() => {
    if (!active) return;
    load();
    const t = visibleInterval(load, 20_000);
    return () => clearVisibleInterval(t);
  }, [active, load]);

  return (
    <div className="panel rounded-2xl p-3 text-sm">
      <div className="font-medium"><Icon name="link" /> 在线分享链接</div>
      <p className="muted mt-1 text-xs">
        在相册页头的分享图标、或文件详情里生成。持链接者免登录、免入口即可只读浏览(相册含子相册 / 单个文件的高清预览),且无法回到上级相册或公开图库;到期自动失效。
      </p>
      {err && <p className="mt-2 text-xs text-red-600">{err}</p>}
      {items && !items.length && <p className="muted mt-3 text-center text-xs">还没有分享链接</p>}
      <div className="mt-2 space-y-2">{items?.map((s) => <ShareItem key={s.id} s={s} onChanged={load} showTarget />)}</div>
    </div>
  );
}

/** 生成分享链接弹窗(相册 / 文件共用) */
export default function ShareDialog({ kind, target, title, onClose }: { kind: "album" | "media"; target: string; title: string; onClose: () => void }) {
  const dlg = useDialog();
  const [list, setList] = useState<OnlineShare[] | null>(null);
  const [hours, setHours] = useState(24);
  const [custom, setCustom] = useState(false);
  const [cv, setCv] = useState("24");
  const [unit, setUnit] = useState<"h" | "d">("h");
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState<OnlineShare | null>(null);
  const [password, setPassword] = useState("");
  const [only, setOnly] = useState("");
  const [allowDownload, setAllowDownload] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyState, doCopy] = useCopyFeedback();

  const load = useCallback(() => {
    api<{ shares: OnlineShare[] }>(`/online-shares${qs({ kind, target })}`)
      .then((r) => setList(r.shares))
      .catch(() => setList([]));
  }, [kind, target]);
  useEffect(load, [load]);

  const customHours = (Number(cv) || 0) * (unit === "d" ? 24 : 1);
  const effective = custom ? customHours : hours;

  async function create() {
    setBusy(true);
    try {
      const s = await api<OnlineShare>("/online-shares", { method: "POST", json: { kind, target, hours: effective, password: password || undefined, only: only || undefined, allowDownload } });
      setFresh(s);
      setCopied(await doCopy(s.url));
      load();
    } catch (e) {
      await dlg.alert((e as Error).message, "生成失败");
    } finally {
      setBusy(false);
    }
  }

  const others = (list ?? []).filter((s) => s.id !== fresh?.id);

  return (
    <Sheet title={<span className="flex items-center gap-2"><ShareIcon /> 分享{kind === "album" ? "相册" : "文件"}</span>} onClose={onClose} z={320} wide>
      <p className="muted text-xs leading-relaxed">
        「{title}」将生成一个随机链接。持链接者<b>免登录</b>即可只读浏览{kind === "album" ? "该相册及其公开的子相册(不含原文件;私密子相册不会分享,只在分享页显示隐藏数量)" : "该文件的高清预览"}
        ,无法通过删减网址回到上级相册或公开图库;到期自动失效,随时可撤销。
      </p>

      <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
        <input className="field !w-40 !py-1" value={password} maxLength={32} onChange={(e) => setPassword(e.target.value)} placeholder="访问口令(可选,4~32 位)" autoComplete="off" />
        {kind === "album" && (
          <select className="field !w-auto !py-1" value={only} onChange={(e) => setOnly(e.target.value)}>
            <option value="">图片和视频</option>
            <option value="image">仅图片</option>
            <option value="video">仅视频</option>
          </select>
        )}
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={allowDownload} onChange={(e) => setAllowDownload(e.target.checked)} /> 允许下载原图
        </label>
      </div>
      {fresh?.downloadKey && (
        <p className="mt-2 break-all text-xs">下载密钥(仅显示一次):<code className="select-all font-semibold">{fresh.downloadKey}</code></p>
      )}
      <div className="mt-3 text-xs font-medium">有效期(必选)</div>
      <div className="mt-1.5 flex flex-wrap gap-1.5">
        {SHARE_PRESETS.map((p) => (
          <button key={p.hours} className="btn !py-1 text-xs" style={!custom && hours === p.hours ? { background: "var(--accent)", color: "var(--accent-fg)", borderColor: "transparent" } : undefined} onClick={() => { setCustom(false); setHours(p.hours); }}>
            {p.label}
          </button>
        ))}
        <button className="btn !py-1 text-xs" style={custom ? { background: "var(--accent)", color: "var(--accent-fg)", borderColor: "transparent" } : undefined} onClick={() => setCustom(true)}>自定义</button>
      </div>
      {custom && (
        <div className="mt-2 flex items-center gap-1.5 text-xs">
          <input className="field !w-24 !py-1" type="number" min={1} value={cv} onChange={(e) => setCv(e.target.value)} />
          <select className="field !w-20 !py-1" value={unit} onChange={(e) => setUnit(e.target.value as "h" | "d")}>
            <option value="h">小时</option>
            <option value="d">天</option>
          </select>
          <span className="muted">最长 365 天</span>
        </div>
      )}
      <button className="btn btn-primary mt-3 w-full" disabled={busy || !(effective > 0)} onClick={() => void create()}>
        {busy ? "生成中…" : "生成分享链接"}
      </button>

      {fresh && (
        <div className="fade-in mt-3 rounded-xl border p-2.5 text-xs" style={{ borderColor: "var(--accent)", background: "color-mix(in srgb, var(--accent) 8%, transparent)" }}>
          <div className="mb-1.5 font-medium"><Icon name="checkCircle" /> 链接已生成{copied ? "并复制到剪贴板" : ""}({remainText(fresh.expiresAt)})</div>
          <div className="flex gap-1.5">
            <input className="field !py-1 text-xs" readOnly value={fresh.url} onFocus={(e) => e.currentTarget.select()} />
            <button className="btn btn-primary !py-1 text-xs" onClick={async () => { setCopied(await doCopy(fresh.url)); }} aria-live="polite">{copyLabel(copyState)}</button>
            <a className="btn !py-1 text-xs" href={fresh.url} target="_blank" rel="noreferrer">打开</a>
          </div>
        </div>
      )}

      {list === null && <p className="muted mt-4 text-center text-xs">加载中…</p>}
      {others.length > 0 && (
        <>
          <div className="mt-4 text-xs font-medium">此{kind === "album" ? "相册" : "文件"}的其它链接({others.length})</div>
          <div className="mt-1.5 space-y-2">{others.map((s) => <ShareItem key={s.id} s={s} onChanged={load} />)}</div>
        </>
      )}
    </Sheet>
  );
}
