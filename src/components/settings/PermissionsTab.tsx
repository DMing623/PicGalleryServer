"use client";
// SPDX-License-Identifier: MIT

import { Icon } from "../Icon";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "@/lib/api";
import {
  ACTORS, ACTOR_DEFS, GROUP_DEFS, PERM_DEFS, actorRank, lockReason,
  type Actor, type Perm, type PermDef, type PermMatrix,
} from "@/lib/perms";
import { useApp } from "../AppProvider";
import { useDialog } from "../DialogProvider";

/**
 * 权限管理(仅管理员):问卷式多选界面。
 * 每个「功能」是一道多选题,点击展开后看到简介与一排称号,圆圈被勾选的称号拥有该功能。
 * 管理员列、游客不适用的项目为锁定状态;修改需点「保存」才生效。
 */

type Resp = { matrix: PermMatrix; defaults: PermMatrix; customized: boolean };

const sortActors = (a: Actor[]) => [...a].sort((x, y) => actorRank(x) - actorRank(y));
const same = (a: Actor[], b: Actor[]) => a.length === b.length && sortActors(a).every((x, i) => x === sortActors(b)[i]);

function Circle({ checked, locked, onClick, label }: { checked: boolean; locked: string | null; onClick: () => void; label: string }) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      disabled={!!locked}
      title={locked ?? undefined}
      onClick={onClick}
      className="inline-flex h-[22px] w-[22px] flex-none items-center justify-center rounded-full border-2 transition"
      style={{
        borderColor: checked ? "var(--accent)" : "var(--border)",
        background: checked ? "var(--accent)" : "transparent",
        color: "var(--accent-fg)",
        opacity: locked ? 0.55 : 1,
        cursor: locked ? "not-allowed" : "pointer",
      }}
    >
      {checked && (
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M5 12.5l4.5 4.5L19 7.5" />
        </svg>
      )}
    </button>
  );
}

function Option({
  def, owners, defaults, open, onToggleOpen, onToggleActor,
}: {
  def: PermDef;
  owners: Actor[];
  defaults: Actor[];
  open: boolean;
  onToggleOpen: () => void;
  onToggleActor: (a: Actor) => void;
}) {
  const changed = !same(owners, defaults);
  const names = sortActors(owners).map((a) => ACTOR_DEFS[a].label);
  return (
    <li className="border-t border-line/40 first:border-t-0">
      <button type="button" aria-expanded={open} onClick={onToggleOpen} className="flex w-full items-start gap-3 px-1 py-3 text-left">
        <span className="mt-0.5 inline-block flex-none transition-transform" style={{ transform: open ? "rotate(90deg)" : "none" }} aria-hidden>▸</span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-medium">{def.label}</span>
            {def.risk && <span className="chip" style={{ color: "#c0392b" }}><Icon name="alert" size={11} /> 敏感</span>}
            {changed && <span className="chip" style={{ color: "var(--accent)" }}>已自定义</span>}
          </span>
          <span className="muted block text-xs">{def.summary}</span>
          {!open && (
            <span className="muted mt-1 block text-xs">
              拥有:{names.length === ACTORS.length ? "所有人" : names.join("、")}
            </span>
          )}
        </span>
      </button>
      {open && (
        <div className="pb-4 pl-6 pr-1">
          <p className="text-sm leading-relaxed">{def.detail}</p>
          {def.risk && <p className="mt-1 text-xs" style={{ color: "#c0392b" }}><Icon name="alert" size={12} /> {def.risk}</p>}
          <div className="mt-3 flex flex-wrap gap-x-4 gap-y-3" role="group" aria-label={`${def.label}:拥有该功能的称号`}>
            {ACTORS.map((a) => {
              const locked = lockReason(def, a);
              const checked = owners.includes(a);
              return (
                <label
                  key={a}
                  className="flex items-center gap-1.5 text-sm"
                  style={{ cursor: locked ? "not-allowed" : "pointer", opacity: locked && !checked ? 0.45 : 1 }}
                  title={locked ?? ACTOR_DEFS[a].brief}
                >
                  <Circle checked={checked} locked={locked} label={ACTOR_DEFS[a].label} onClick={() => onToggleActor(a)} />
                  <span>{ACTOR_DEFS[a].label}</span>
                  {locked && !checked && <span className="muted text-[10px]"><Icon name="lock" size={10} /></span>}
                </label>
              );
            })}
          </div>
        </div>
      )}
    </li>
  );
}

export default function PermissionsTab() {
  const dlg = useDialog();
  const { reload } = useApp();
  const [saved, setSaved] = useState<Resp | null>(null);
  const [draft, setDraft] = useState<PermMatrix | null>(null);
  const [open, setOpen] = useState<Set<Perm>>(new Set());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [onlyDiff, setOnlyDiff] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await api<Resp>("/permissions");
      setSaved(r);
      setDraft(r.matrix);
      setErr("");
    } catch (e) {
      setErr((e as Error).message);
    }
  }, []);
  useEffect(() => void load(), [load]);

  const dirtyIds = useMemo(
    () => (saved && draft ? PERM_DEFS.filter((d) => !same(saved.matrix[d.id], draft[d.id])).map((d) => d.id) : []),
    [saved, draft],
  );

  if (!saved || !draft) return <p className="muted py-10 text-center text-sm">{err || "加载中…"}</p>;

  const toggleActor = (perm: Perm, a: Actor) => {
    setMsg("");
    setDraft((cur) => {
      if (!cur) return cur;
      const has = cur[perm].includes(a);
      return { ...cur, [perm]: sortActors(has ? cur[perm].filter((x) => x !== a) : [...cur[perm], a]) };
    });
  };
  const toggleOpen = (perm: Perm) =>
    setOpen((cur) => {
      const n = new Set(cur);
      if (n.has(perm)) n.delete(perm);
      else n.add(perm);
      return n;
    });

  const save = async () => {
    setBusy(true);
    setErr("");
    try {
      const r = await api<Resp>("/permissions", { method: "PUT", json: { matrix: draft } });
      setSaved(r);
      setDraft(r.matrix);
      setMsg("已保存,立即生效");
      await reload();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const reset = async () => {
    const ok = await dlg.confirm({
      title: "恢复默认权限",
      message: "所有称号的功能勾选将恢复为系统默认值,已有的自定义设置会丢失。账户的称号不受影响。",
      confirmText: "恢复默认",
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    setErr("");
    try {
      const r = await api<Resp>("/permissions", { method: "DELETE" });
      setSaved(r);
      setDraft(r.matrix);
      setMsg("已恢复默认");
      await reload();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const allOpen = open.size === PERM_DEFS.length;

  const exportJson = () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([JSON.stringify({ matrix: draft }, null, 2)], { type: "application/json" }));
    a.download = "pgs-permissions.json";
    a.click();
    URL.revokeObjectURL(a.href);
  };
  const importJson = async (file: File) => {
    setErr("");
    try {
      const m = (JSON.parse(await file.text()) as { matrix?: PermMatrix }).matrix;
      if (!m || PERM_DEFS.some((d) => m[d.id] !== undefined && !Array.isArray(m[d.id]))) throw new Error("不是权限矩阵 JSON");
      setDraft((cur) => (cur ? { ...cur, ...m } : cur));
      setMsg("已载入,检查后点「保存」生效");
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  return (
    <div className="space-y-4 pb-24">
      <section className="panel rounded-2xl p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="font-semibold">权限管理</h2>
            <p className="muted mt-1 text-sm">
              像做问卷一样分配权限:点开一个功能,勾选圆圈表示该称号拥有它。称号从游客到管理员由低到高排列,用户的称号在「用户与权限」里指定。仅管理员可见本页。
            </p>
          </div>
          {/* 窄屏:按钮组独占一行并自动换行、均分宽度,避免撑出卡片;sm 起恢复右侧单行 */}
          <div className="flex w-full min-w-0 flex-wrap gap-2 *:flex-auto sm:w-auto sm:*:flex-none">
            <button className="btn !py-1 text-xs" onClick={() => setOpen(allOpen ? new Set() : new Set(PERM_DEFS.map((d) => d.id)))}>{allOpen ? "全部收起" : "全部展开"}</button>
            <button className="btn !py-1 text-xs" disabled={busy || (!saved.customized && !dirtyIds.length)} onClick={reset}>恢复默认</button>
            <button className="btn !py-1 text-xs" aria-pressed={onlyDiff} onClick={() => setOnlyDiff((v) => !v)}>{onlyDiff ? "显示全部" : "只看与默认不同"}</button>
            <button className="btn !py-1 text-xs" onClick={exportJson}>导出 JSON</button>
            <label className="btn cursor-pointer !py-1 text-xs">
              导入 JSON
              <input type="file" accept="application/json,.json" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void importJson(f); }} />
            </label>
          </div>
        </div>
        <ol className="mt-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {ACTORS.map((a, i) => (
            <li key={a} className="flex items-start gap-2 rounded-xl border border-line/40 px-3 py-2 text-xs">
              <span className="chip flex-none">{i + 1}</span>
              <span><b className="text-sm">{ACTOR_DEFS[a].label}</b><span className="muted block">{ACTOR_DEFS[a].brief}</span></span>
            </li>
          ))}
        </ol>
      </section>

      {GROUP_DEFS.map((g) => (
        <section key={g.id} className="panel rounded-2xl p-5">
          <h3 className="font-semibold">{g.title}</h3>
          <p className="muted mb-1 text-xs">{g.brief}</p>
          <ul>
            {PERM_DEFS.filter((d) => d.group === g.id && (!onlyDiff || !same(saved.defaults[d.id], draft[d.id]))).map((d) => (
              <Option
                key={d.id}
                def={d}
                owners={draft[d.id]}
                defaults={saved.defaults[d.id]}
                open={open.has(d.id)}
                onToggleOpen={() => toggleOpen(d.id)}
                onToggleActor={(a) => toggleActor(d.id, a)}
              />
            ))}
          </ul>
        </section>
      ))}

      <div className="set-savebar">
        <span className="min-w-0 flex-1 text-sm sm:truncate" role="status">
          {err ? <span className="text-red-600">{err}</span> : dirtyIds.length ? `有 ${dirtyIds.length} 项未保存的修改` : msg || "没有未保存的修改"}
        </span>
        <span className="flex shrink-0 gap-2">
          <button className="btn" disabled={busy || !dirtyIds.length} onClick={() => { setDraft(saved.matrix); setErr(""); }}>放弃修改</button>
          <button className="btn btn-primary" disabled={busy || !dirtyIds.length} onClick={save}>{busy ? "保存中…" : "保存"}</button>
        </span>
      </div>
    </div>
  );
}
