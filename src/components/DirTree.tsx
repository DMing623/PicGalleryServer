"use client";
// SPDX-License-Identifier: MIT

import { Icon } from "./Icon";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import { bytes } from "@/lib/format";

interface RootDto {
  path: string;
  kind: "root" | "volume";
  label: string;
  fstype?: string;
  total?: number;
  free?: number;
}

interface NodeState {
  loading: boolean;
  dirs?: string[];
  err?: string;
}

const childPath = (p: string, name: string) => `${p === "/" ? "" : p}/${name}`;
const isWithin = (child: string, parent: string) => child === parent || child.startsWith(parent === "/" ? "/" : parent + "/");

/**
 * 服务器目录文件树(挂载对话框用):
 *  - 根节点来自 `GET /fs/roots` 的自动探测(允许挂载的根目录 + 系统挂载卷);
 *  - 点击 ▸ 展开 / 收起,子目录按需请求 `GET /fs/browse`;点击目录名选中;
 *  - `locate` 变化时(手动输入路径后)沿根节点一路展开到目标目录;
 *  - 已挂载 / 位于已挂载目录内 / 包含已挂载目录的节点显示标记且不可选(与服务端的重叠校验一致)。
 */
export default function DirTree({
  selected,
  mountedPaths,
  locate,
  onSelect,
}: {
  selected: string;
  mountedPaths: string[];
  /** 需要在树中定位并展开的路径;`tick` 每次变化触发一次定位 */
  locate: { path: string; tick: number } | null;
  onSelect: (path: string) => void;
}) {
  const [roots, setRoots] = useState<RootDto[] | null>(null);
  const [rootErr, setRootErr] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [nodes, setNodes] = useState<Record<string, NodeState>>({});
  const cache = useRef(new Map<string, string[]>());
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    api<{ roots: RootDto[] }>("/fs/roots")
      .then((r) => alive && setRoots(r.roots))
      .catch((e) => {
        if (!alive) return;
        setRoots([]);
        setRootErr((e as Error).message);
      });
    return () => {
      alive = false;
    };
  }, []);

  const load = useCallback(async (p: string): Promise<string[] | null> => {
    const hit = cache.current.get(p);
    if (hit) return hit;
    setNodes((n) => ({ ...n, [p]: { loading: true } }));
    try {
      const r = await api<{ dirs: string[] }>(`/fs/browse?path=${encodeURIComponent(p)}`);
      cache.current.set(p, r.dirs);
      setNodes((n) => ({ ...n, [p]: { loading: false, dirs: r.dirs } }));
      return r.dirs;
    } catch (e) {
      setNodes((n) => ({ ...n, [p]: { loading: false, err: (e as Error).message } }));
      return null;
    }
  }, []);

  const toggle = useCallback(
    (p: string) => {
      setExpanded((s) => {
        const next = new Set(s);
        if (next.has(p)) next.delete(p);
        else next.add(p);
        return next;
      });
      if (!cache.current.has(p)) void load(p);
    },
    [load],
  );

  // 手动输入路径后:沿最长匹配的根节点逐级展开到目标目录
  useEffect(() => {
    if (!locate || !roots) return;
    const target = locate.path.replace(/\/+$/, "") || "/";
    const root = roots.filter((r) => isWithin(target, r.path)).sort((a, b) => b.path.length - a.path.length)[0];
    if (!root) return;
    let alive = true;
    void (async () => {
      const chain = [root.path];
      let cur = root.path;
      for (const seg of target.slice(root.path.length).split("/").filter(Boolean)) {
        cur = childPath(cur, seg);
        chain.push(cur);
      }
      for (const p of chain.slice(0, -1)) {
        if (!alive) return;
        const dirs = await load(p);
        if (!dirs) return;
        setExpanded((s) => new Set(s).add(p));
      }
      if (alive) {
        // 等 DOM 更新后把选中行滚到可见位置
        setTimeout(() => scroller.current?.querySelector<HTMLElement>('[data-sel="1"]')?.scrollIntoView({ block: "nearest" }), 80);
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locate?.tick, roots]);

  const mountState = (p: string): "mounted" | "inside" | "contains" | null => {
    for (const m of mountedPaths) {
      if (m === p) return "mounted";
      if (isWithin(p, m)) return "inside";
    }
    for (const m of mountedPaths) if (isWithin(m, p)) return "contains";
    return null;
  };

  const renderRow = (p: string, label: string, depth: number, root?: RootDto) => {
    const st = nodes[p];
    const open = expanded.has(p);
    const ms = mountState(p);
    const disabled = ms !== null;
    const isSel = selected === p;
    return (
      <div key={p}>
        <div
          data-sel={isSel ? "1" : undefined}
          className={`flex items-center gap-1 rounded-lg py-1 pr-2 text-sm ${isSel ? "font-medium" : "hover:bg-black/5"}`}
          style={{ paddingLeft: 4 + depth * 16, background: isSel ? "color-mix(in srgb, var(--accent) 22%, transparent)" : undefined }}
        >
          <button className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-xs hover:bg-black/10" onClick={() => toggle(p)} aria-label={open ? "收起" : "展开"} aria-expanded={open}>
            {st?.loading ? "…" : open ? "▾" : "▸"}
          </button>
          <button
            className={`flex min-w-0 flex-1 items-center gap-1.5 text-left ${disabled ? "opacity-60" : ""}`}
            title={p}
            onClick={() => {
              if (!disabled) onSelect(p);
              if (!open) toggle(p);
            }}
          >
            <Icon name={root ? (root.kind === "volume" ? "drive" : "folderOpen") : "folder"} />
            <span className="truncate">{label}</span>
          </button>
          {root?.fstype && <span className="chip shrink-0 text-[10px]">{root.fstype}</span>}
          {root?.total ? (
            <span className="muted hidden shrink-0 text-[10px] sm:inline">
              {bytes(root.free ?? 0)} 可用 / {bytes(root.total)}
            </span>
          ) : null}
          {ms === "mounted" && <span className="chip shrink-0 text-[10px]">已挂载</span>}
          {ms === "inside" && <span className="chip shrink-0 text-[10px]">已在挂载内</span>}
          {ms === "contains" && <span className="chip shrink-0 text-[10px]">含已挂载目录</span>}
        </div>
        {open && st?.err && (
          <p className="py-1 text-xs text-red-600" style={{ paddingLeft: 28 + depth * 16 }}>
            {st.err}
          </p>
        )}
        {open && st?.dirs && st.dirs.length === 0 && (
          <p className="muted py-1 text-xs" style={{ paddingLeft: 28 + depth * 16 }}>
            没有子目录
          </p>
        )}
        {open && st?.dirs?.map((d) => renderRow(childPath(p, d), d, depth + 1))}
      </div>
    );
  };

  const rootList = roots?.filter((r) => r.kind === "root") ?? [];
  const volumes = roots?.filter((r) => r.kind === "volume") ?? [];

  return (
    <div ref={scroller} className="panel max-h-64 min-h-28 overflow-y-auto overscroll-contain rounded-xl p-1.5">
      {roots === null && <p className="muted p-2 text-xs">正在探测服务器目录…</p>}
      {rootErr && <p className="p-2 text-xs text-red-600">{rootErr}</p>}
      {roots && !rootErr && roots.length === 0 && (
        <p className="muted p-2 text-xs">没有探测到可挂载的目录。请先把宿主机目录映射进容器(如 /photos、/mnt/xxx),或配置 ALLOWED_MOUNT_ROOTS;也可在下方手动输入绝对路径。</p>
      )}
      {rootList.length > 0 && <p className="muted px-2 pb-0.5 pt-1 text-[11px]">允许挂载的位置</p>}
      {rootList.map((r) => renderRow(r.path, r.label === r.path ? r.path : `${r.label}  ${r.path}`, 0, r))}
      {volumes.length > 0 && <p className="muted px-2 pb-0.5 pt-2 text-[11px]">探测到的挂载卷</p>}
      {volumes.map((r) => renderRow(r.path, r.path, 0, r))}
    </div>
  );
}
