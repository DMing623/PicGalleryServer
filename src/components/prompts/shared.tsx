"use client";
// SPDX-License-Identifier: MIT

import { Icon } from "../Icon";
import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api } from "@/lib/api";
import { buildTree, cleanTags, tagCounts, type PromptDto, type PromptNode, type PromptSort } from "@/lib/prompts";
import { copyText } from "@/lib/jobs";
import { Chips } from "../studio/parts";

/** Prompt 记录页与生图页导入弹窗共用:数据加载、筛选栏、分支树、复制按钮、标签输入。 */

export const PROMPTS_EVENT = "pgs:prompts";
export const notifyPrompts = () => window.dispatchEvent(new Event(PROMPTS_EVENT));

export function usePrompts(active: boolean) {
  const [list, setList] = useState<PromptDto[] | null>(null);
  const [error, setError] = useState("");
  const seq = useRef(0);
  const json = useRef("");
  const reload = useCallback(async () => {
    const id = ++seq.current;
    try {
      const r = await api<{ prompts: PromptDto[] }>("/prompts");
      if (id !== seq.current) return;
      setError("");
      // 数据没变就保持原引用,避免切回页面时整棵树重渲染
      const next = JSON.stringify(r.prompts);
      if (next === json.current) return;
      json.current = next;
      setList(r.prompts);
    } catch (e) {
      if (id === seq.current) setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    if (!active) return;
    void reload();
    const h = () => void reload();
    window.addEventListener(PROMPTS_EVENT, h);
    return () => window.removeEventListener(PROMPTS_EVENT, h);
  }, [active, reload]);
  return { list, error, reload };
}

type TimeRange = "all" | "today" | "7d" | "30d" | "custom";

const NO_FILTER = { q: "", tags: [] as string[], match: "any" as "any" | "all", time: "all" as TimeRange, from: "", to: "", sort: "updated:desc" };
export type FilterState = typeof NO_FILTER;

function rangeOf(f: FilterState): { from?: number; to?: number } {
  const day = new Date();
  day.setHours(0, 0, 0, 0);
  if (f.time === "today") return { from: day.getTime() };
  if (f.time === "7d" || f.time === "30d") return { from: day.getTime() - (f.time === "7d" ? 6 : 29) * 86400000 };
  if (f.time === "custom") {
    return {
      from: f.from ? new Date(`${f.from}T00:00:00`).getTime() : undefined,
      to: f.to ? new Date(`${f.to}T23:59:59.999`).getTime() : undefined,
    };
  }
  return {};
}

/** 本地筛选(与 GET /prompts 用同一套纯函数),点标签即时响应 */
export function usePromptFilter(list: PromptDto[] | null) {
  const [filter, setFilter] = useState<FilterState>(NO_FILTER);
  const deferred = useDeferredValue(filter);
  const tree = useMemo(() => {
    const [by, order] = deferred.sort.split(":") as [PromptSort["by"], PromptSort["order"]];
    return buildTree(list ?? [], { q: deferred.q, tags: deferred.tags, match: deferred.match, ...rangeOf(deferred) }, { by, order });
  }, [list, deferred]);
  const tags = useMemo(() => tagCounts(list ?? []), [list]);
  // 某个已选标签的提示词被删光后自动取消选中,避免出现看不见的筛选条件
  useEffect(() => {
    if (!list) return;
    setFilter((f) => {
      const keep = f.tags.filter((t) => tags.some((x) => x.name === t));
      return keep.length === f.tags.length ? f : { ...f, tags: keep };
    });
  }, [list, tags]);
  const filtering = !!(filter.q || filter.tags.length || filter.time !== "all");
  return { filter, setFilter, tree, tags, filtering, reset: () => setFilter((f) => ({ ...NO_FILTER, sort: f.sort })) };
}

export function FilterBar({ state }: { state: ReturnType<typeof usePromptFilter> }) {
  const { filter: f, setFilter, tags, filtering, reset } = state;
  const set = (patch: Partial<FilterState>) => setFilter((p) => ({ ...p, ...patch }));
  const toggle = (t: string) => set({ tags: f.tags.includes(t) ? f.tags.filter((x) => x !== t) : [...f.tags, t] });
  return (
    <div className="space-y-2">
      <input className="field" type="search" placeholder="搜索标题 / 内容 / 标签…" value={f.q} onChange={(e) => set({ q: e.target.value })} />
      {tags.length > 0 && (
        <div className="flex max-h-24 flex-wrap items-center gap-1.5 overflow-y-auto" role="group" aria-label="按标签筛选(可多选)">
          {tags.map((t) => (
            <button key={t.name} type="button" className="ptag" aria-pressed={f.tags.includes(t.name)} onClick={() => toggle(t.name)}>
              #{t.name}
              <span className="opacity-60">{t.count}</span>
            </button>
          ))}
          {f.tags.length > 1 && (
            <button type="button" className="ptag !border-dashed" onClick={() => set({ match: f.match === "any" ? "all" : "any" })}>
              {f.match === "any" ? "命中任一" : "同时包含"} ⇄
            </button>
          )}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Chips label="按创建时间筛选" value={f.time} onChange={(v) => set({ time: v as TimeRange })} options={[["all", "全部时间"], ["today", "今天"], ["7d", "7 天"], ["30d", "30 天"], ["custom", "自定义"]]} />
        <Chips label="排序" value={f.sort} onChange={(v) => set({ sort: v })} options={[["updated:desc", "最近修改"], ["created:desc", "最新创建"], ["created:asc", "最早创建"], ["title:asc", "标题"]]} />
        {filtering && (
          <button type="button" className="btn !px-2.5 !py-1 text-xs" onClick={reset}>清除筛选</button>
        )}
      </div>
      {f.time === "custom" && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <input type="date" className="field !w-auto !py-1" aria-label="创建日期起" value={f.from} max={f.to || undefined} onChange={(e) => set({ from: e.target.value })} />
          <span className="muted">至</span>
          <input type="date" className="field !w-auto !py-1" aria-label="创建日期止" value={f.to} min={f.from || undefined} onChange={(e) => set({ to: e.target.value })} />
        </div>
      )}
    </div>
  );
}

export function CopyButton({ text, className = "" }: { text: string; className?: string }) {
  const [state, setState] = useState<"" | "ok" | "fail">("");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <button
      type="button"
      className={`btn !px-2.5 !py-1 text-xs ${state === "ok" ? "pcopied" : ""} ${className}`}
      aria-live="polite"
      onClick={async () => {
        setState((await copyText(text)) ? "ok" : "fail");
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setState(""), 1600);
      }}
    >
      {state === "ok" ? "✓ 已复制" : state === "fail" ? "复制失败" : "⧉ 复制"}
    </button>
  );
}

interface TreeProps {
  /** 收起状态下常驻的按钮 */
  actions: (p: PromptDto) => ReactNode;
  /** 常驻在卡片表面、排在 actions 之后的按钮(编辑 / 分支 / 删除),不必展开笔记就能看到 */
  more?: (p: PromptDto) => ReactNode;
}

/** 默认全部收起;正文在第一次展开时才挂载,几百条也不卡。分支按树状缩进连线显示 */
const Item = memo(function Item({ node, actions, more }: TreeProps & { node: PromptNode }) {
  const { p, children, hit } = node;
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [branches, setBranches] = useState(true);
  return (
    <li>
      <div className={`panel cv-item rounded-2xl p-3 ${hit ? "" : "opacity-55"}`}>
        <button type="button" className="block w-full cursor-pointer text-left" aria-expanded={open} onClick={() => { setMounted(true); setOpen((v) => !v); }}>
          <span className="flex items-center gap-2">
            <span className={`muted text-xs transition-transform duration-200 ${open ? "rotate-90" : ""}`} aria-hidden><Icon name="chevronRight" size={12} /></span>
            <span className="min-w-0 flex-1 truncate text-sm font-semibold">{p.title}</span>
            <span className="muted shrink-0 text-[11px]">{new Date(p.createdAt).toLocaleDateString()}</span>
          </span>
          {!open && <span className="muted mt-1 line-clamp-1 break-all text-xs">{p.content.slice(0, 160)}</span>}
        </button>
        {p.tags.length > 0 && (
          <div className="mt-1.5 flex flex-wrap gap-1">
            {p.tags.map((t) => (
              <span key={t} className="ptag !cursor-default !py-0.5 !text-[11px]">#{t}</span>
            ))}
          </div>
        )}
        <div className="pfold" data-open={open ? "1" : "0"}>
          <div inert={!open}>
            {mounted && <pre className="pbody">{p.content}</pre>}
            <p className="muted mt-1 text-[11px]">{p.content.length} 字 · 修改于 {new Date(p.updatedAt).toLocaleString()}</p>
          </div>
        </div>
        <div className="pacts mt-2 flex flex-wrap items-center gap-1">
          {actions(p)}
          {more?.(p)}
        </div>
      </div>
      {children.length > 0 && (
        <>
          <button type="button" className="muted ml-3 mt-1 cursor-pointer text-xs" aria-expanded={branches} onClick={() => setBranches((v) => !v)}>
            {branches ? "▾" : "▸"} {children.length} 个分支
          </button>
          {branches && <PromptTree nodes={children} actions={actions} more={more} branch />}
        </>
      )}
    </li>
  );
});

export function PromptTree({ nodes, actions, more, branch }: TreeProps & { nodes: PromptNode[]; branch?: boolean }) {
  // 根节点分批渲染,记录很多时首屏依旧即时
  const [limit, setLimit] = useState(60);
  return (
    <ul className={branch ? "ptree" : "space-y-2"}>
      {nodes.slice(0, limit).map((n) => (
        <Item key={n.p.id} node={n} actions={actions} more={more} />
      ))}
      {nodes.length > limit && (
        <li>
          <button type="button" className="btn w-full text-xs" onClick={() => setLimit((v) => v + 60)}>显示更多({nodes.length - limit})</button>
        </li>
      )}
    </ul>
  );
}

export function TagInput({ value, onChange, suggestions, text, onText }: { value: string[]; onChange: (v: string[]) => void; suggestions: string[]; text: string; onText: (v: string) => void }) {
  const add = (raw: string) => {
    onChange(cleanTags([...value, ...cleanTags(raw)]));
    onText("");
  };
  const rest = suggestions.filter((t) => !value.includes(t) && t.toLowerCase().includes(text.trim().toLowerCase())).slice(0, 12);
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        {value.map((t) => (
          <button key={t} type="button" className="ptag" aria-pressed="true" aria-label={`移除标签 ${t}`} onClick={() => onChange(value.filter((x) => x !== t))}>
            #{t} ✕
          </button>
        ))}
        <input
          className="field !w-40 !py-1 text-xs"
          placeholder="输入标签后回车"
          value={text}
          onChange={(e) => (/[,,]/.test(e.target.value) ? add(e.target.value) : onText(e.target.value))}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
            e.preventDefault();
            if (text.trim()) add(text);
          }}
        />
      </div>
      {rest.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {rest.map((t) => (
            <button key={t} type="button" className="ptag !border-dashed !text-[11px]" onClick={() => add(t)}>+ {t}</button>
          ))}
        </div>
      )}
    </div>
  );
}
