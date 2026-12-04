"use client";
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, qs } from "@/lib/api";
import { duration } from "@/lib/format";
import { useApp, useAppLocation } from "./AppProvider";
import Viewer from "./Viewer";

export interface MediaItem {
  id: string;
  kind: "image" | "video";
  filename: string;
  width: number | null;
  height: number | null;
  duration: number | null;
  sortAt: string;
  status: string;
  color: string | null;
  hasNote: boolean;
  album: string | null;
  size: number;
  thumbUrl: string;
  previewUrl: string;
}

interface Page {
  items: MediaItem[];
  nextCursor: string | null;
}

/** 1mm ≈ 3.78 CSS px:瀑布流图片间距与两侧边距 */
const MM = 96 / 25.4;

/** 窗口化:视口上下各多渲染 N 个视口高度;滚动位置按 STEP 像素量化,避免每个像素都重渲染 */
const OVERSCAN_VIEWPORTS = 1.5;
const WINDOW_STEP = 240;

interface Tile {
  it: MediaItem;
  idx: number;
  ar: number;
  /** 相对于列顶部的位置与高度(列宽 / 宽高比,与 CSS aspect-ratio 的结果一致) */
  top: number;
  h: number;
}

type Segment = { kind: "tile"; t: Tile } | { kind: "gap"; key: string; h: number };

/**
 * 固定列数:
 *  - 手机(竖屏或横屏,按短边判断)恒为 2 列;
 *  - 电脑/平板按屏宽分档,档位固定,所有列等宽。
 */
function columnsFor(w: number, h: number): number {
  const coarse = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
  if (w < 640 || (coarse && Math.min(w, h) < 640)) return 2;
  if (w < 1100) return 4;
  if (w < 1500) return 5;
  if (w < 1900) return 6;
  if (w < 2400) return 7;
  return 8;
}

/**
 * 单个瀑布流瓦片(Memo 化):
 * 窗口滚动步进时,已在视口内的瓦片 props 引用不变,跳过 React 重渲染与 DOM 调和。
 */
const MasonryTile = memo(function MasonryTile({
  it,
  idx,
  ar,
  onSelect,
}: {
  it: MediaItem;
  idx: number;
  ar: number;
  onSelect: (idx: number) => void;
}) {
  return (
    <button
      onClick={() => onSelect(idx)}
      className="mtile"
      style={{ aspectRatio: String(ar), background: it.color ?? "var(--border)" }}
      title={it.filename}
      aria-label={it.filename}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        key={it.status}
        src={`${it.thumbUrl}?s=${it.status}`}
        alt={it.filename}
        loading="lazy"
        decoding="async"
        draggable={false}
      />
      {it.kind === "video" && (
        <span className="absolute bottom-1 left-1 rounded bg-black/70 px-1 py-px text-[10px] text-white">
          ▶ {duration(it.duration)}
        </span>
      )}
      {it.status === "pending" && (
        <span className="absolute inset-x-0 bottom-0 bg-black/50 py-0.5 text-center text-[10px] text-white">
          处理中…
        </span>
      )}
      {it.status === "failed" && (
        <span className="absolute inset-x-0 bottom-0 bg-red-700/70 py-0.5 text-center text-[10px] text-white">
          处理失败
        </span>
      )}
    </button>
  );
});

/**
 * 利用列内瓦片纵向坐标严格递增的单调性,通过二分查找在 O(log N) 时间内定位可见区间,
 * 将不可见的上下区域分别合并为单个等高占位块,保持列高与布局完全不变。
 */
function segmentsOf(col: Tile[], winTop: number, winBottom: number): Segment[] {
  const n = col.length;
  if (n === 0) return [];

  // 二分查找第一个满足 t.top + t.h >= winTop 的索引
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (col[mid].top + col[mid].h < winTop) lo = mid + 1;
    else hi = mid;
  }
  const firstVis = lo;

  // 二分查找最后一个满足 t.top <= winBottom 的索引
  lo = firstVis;
  hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (col[mid].top <= winBottom) lo = mid + 1;
    else hi = mid;
  }
  const lastVis = lo - 1;

  if (firstVis > lastVis) {
    const first = col[0];
    const last = col[n - 1];
    return [{ kind: "gap", key: `g${first.it.id}`, h: last.top + last.h - first.top }];
  }

  const segs: Segment[] = [];
  if (firstVis > 0) {
    const first = col[0];
    const last = col[firstVis - 1];
    segs.push({ kind: "gap", key: `gt-${first.it.id}`, h: last.top + last.h - first.top });
  }
  for (let i = firstVis; i <= lastVis; i++) {
    segs.push({ kind: "tile", t: col[i] });
  }
  if (lastVis < n - 1) {
    const first = col[lastVis + 1];
    const last = col[n - 1];
    segs.push({ kind: "gap", key: `gb-${first.it.id}`, h: last.top + last.h - first.top });
  }
  return segs;
}

function sameMediaRow(a: MediaItem, b: MediaItem): boolean {
  return (
    a.status === b.status &&
    a.width === b.width &&
    a.height === b.height &&
    a.color === b.color &&
    a.duration === b.duration &&
    a.hasNote === b.hasNote &&
    a.filename === b.filename
  );
}

export default function Gallery({ album, active = true }: { album?: string; active?: boolean }) {
  const { search } = useAppLocation();
  const [activeSearch, setActiveSearch] = useState(search);

  useEffect(() => {
    if (active) setActiveSearch(search);
  }, [active, search]);

  const effectiveSearch = active ? search : activeSearch;
  const sp = useMemo(() => new URLSearchParams(effectiveSearch), [effectiveSearch]);
  const q = sp.get("q") ?? "";
  const kind = sp.get("kind") ?? "";
  const order: "asc" | "desc" = sp.get("order") === "asc" ? "asc" : "desc";
  const { loading: appLoading, me } = useApp();
  const [items, setItems] = useState<MediaItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<number | null>(null);
  const [width, setWidth] = useState(1000);
  const [cols, setCols] = useState(2);
  const [version, setVersion] = useState(0);
  /** 当前应渲染的纵向范围(相对于瀑布流容器顶部的像素) */
  const [win, setWin] = useState({ top: -1e9, bottom: 1e9 });
  const box = useRef<HTMLDivElement>(null);
  const boxDocTop = useRef(0);
  const sentinel = useRef<HTMLDivElement>(null);
  const reqId = useRef(0);
  const cursorRef = useRef<string | null>(null);
  const busy = useRef(false);
  const activeRef = useRef(active);
  const calcWinRef = useRef<(measureTop?: boolean) => void>(() => undefined);

  useEffect(() => {
    activeRef.current = active;
    if (!active) setOpen(null);
  }, [active]);

  const params = useMemo(() => ({ album, q, kind, order, limit: 80 }), [album, q, kind, order]);
  const handleSelect = useCallback((idx: number) => setOpen(idx), []);

  const fetchPage = useCallback(
    async (reset: boolean) => {
      if (busy.current && !reset) return;
      const id = ++reqId.current;
      busy.current = true;
      setLoading(true);
      try {
        const page = await api<Page>(`/media${qs({ ...params, cursor: reset ? undefined : cursorRef.current })}`);
        if (id !== reqId.current) return;
        setError("");
        setItems((prev) => (reset ? page.items : [...prev, ...page.items]));
        cursorRef.current = page.nextCursor;
        setCursor(page.nextCursor);
      } catch (e) {
        if (id === reqId.current) setError((e as Error).message);
      } finally {
        if (id === reqId.current) {
          busy.current = false;
          setLoading(false);
        }
      }
    },
    [params],
  );

  useEffect(() => {
    if (appLoading) return;
    cursorRef.current = null;
    busy.current = false;
    setItems([]);
    setCursor(null);
    void fetchPage(true);
  }, [fetchPage, version, appLoading, me?.user?.id]);

  // 上传完成/外部变更后刷新
  useEffect(() => {
    const h = () => setVersion((v) => v + 1);
    window.addEventListener("pgs:changed", h);
    return () => window.removeEventListener("pgs:changed", h);
  }, []);

  // 无限滚动(仅当当前标签页可见时触发追加)
  useEffect(() => {
    if (!active) return;
    const el = sentinel.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (es) => es[0].isIntersecting && activeRef.current && cursorRef.current && void fetchPage(false),
      { rootMargin: "1200px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [fetchPage, items.length, active]);

  // 容器宽度与列数(当 Keep-Alive 容器处于 hidden 状态时 clientWidth 为 0,直接忽略以避免列宽归零重算)
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    let lastW = -1;
    const update = () => {
      const cw = el.clientWidth;
      if (cw <= 0 && lastW > 0) return;
      if (cw > 0) {
        boxDocTop.current = el.getBoundingClientRect().top + window.scrollY;
      }
      const w = cw > 0 ? cw : Math.max(320, window.innerWidth);
      if (Math.abs(w - lastW) >= 0.5) {
        lastW = w;
        setWidth((prev) => (Math.abs(prev - w) < 0.5 ? prev : w));
      }
      const nextCols = columnsFor(window.innerWidth, window.innerHeight);
      setCols((prev) => (prev === nextCols ? prev : nextCols));
    };
    const ro = new ResizeObserver(update);
    ro.observe(el);
    window.addEventListener("orientationchange", update);
    update();
    return () => {
      ro.disconnect();
      window.removeEventListener("orientationchange", update);
    };
  }, []);

  // 窗口化:只渲染视口附近的瓦片,其余用等高占位;隐藏态冻结窗口区间,切回时无需重新挂载瓦片
  useEffect(() => {
    let raf = 0;
    const calc = (measureTop = false) => {
      raf = 0;
      if (!activeRef.current) return;
      const el = box.current;
      if (!el || el.clientWidth <= 0) return;
      if (measureTop) {
        boxDocTop.current = el.getBoundingClientRect().top + window.scrollY;
      }
      const vh = window.innerHeight;
      const rel = window.scrollY - boxDocTop.current; // 视口顶部相对容器顶部(零同步布局回流)
      const margin = vh * OVERSCAN_VIEWPORTS;
      const top = Math.floor((rel - margin) / WINDOW_STEP) * WINDOW_STEP;
      const bottom = Math.ceil((rel + vh + margin) / WINDOW_STEP) * WINDOW_STEP;
      setWin((p) => (p.top === top && p.bottom === bottom ? p : { top, bottom }));
    };
    calcWinRef.current = calc;
    const onScroll = () => {
      if (!activeRef.current) return;
      if (!raf) raf = requestAnimationFrame(() => calc(false));
    };
    const onResize = () => {
      if (!activeRef.current) return;
      if (!raf) raf = requestAnimationFrame(() => calc(true));
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onResize, { passive: true });
    calc(true);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onResize);
      if (raf) cancelAnimationFrame(raf);
    };
  }, []);

  useEffect(() => {
    if (!active) return;
    const id = requestAnimationFrame(() => calcWinRef.current(true));
    return () => cancelAnimationFrame(id);
  }, [active]);

  // 有处理中的文件时轮询前几十项的状态(仅当当前视图可见且字段实际变化时才更新对应项引用)
  const pending = useMemo(() => items.some((i) => i.status === "pending"), [items]);
  useEffect(() => {
    if (!pending || !active) return;
    let n = 0;
    const t = setInterval(async () => {
      if (!activeRef.current || (typeof document !== "undefined" && document.visibilityState === "hidden")) return;
      if (++n > 40) return clearInterval(t);
      try {
        const page = await api<Page>(`/media${qs({ ...params, limit: 80 })}`);
        const map = new Map(page.items.map((i) => [i.id, i]));
        setItems((prev) => {
          let changed = false;
          const next = prev.map((i) => {
            const u = map.get(i.id);
            if (!u || sameMediaRow(i, u)) return i;
            changed = true;
            return u;
          });
          return changed ? next : prev;
        });
      } catch {
        /* 忽略 */
      }
    }, 3000);
    return () => clearInterval(t);
  }, [pending, params, active]);

  /** 瀑布流分列:每张图放进当前最矮的列,所有列等宽;图片按真实宽高比显示;同时算出每张图在列内的位置(供窗口化) */
  const columns = useMemo(() => {
    const colW = Math.max(40, (width - MM * 2 - MM * (cols - 1)) / cols);
    const heights = new Array<number>(cols).fill(0);
    const out: Tile[][] = Array.from({ length: cols }, () => []);
    items.forEach((it, idx) => {
      const raw = it.width && it.height ? it.width / it.height : 1;
      const ar = Math.min(3, Math.max(0.35, raw));
      let c = 0;
      for (let i = 1; i < cols; i++) if (heights[i] < heights[c] - 0.5) c = i;
      const h = colW / ar;
      out[c].push({ it, idx, ar, top: heights[c], h });
      heights[c] += h + MM;
    });
    return out;
  }, [items, cols, width]);

  const columnSegments = useMemo(
    () => columns.map((col) => segmentsOf(col, win.top, win.bottom)),
    [columns, win.top, win.bottom],
  );

  return (
    <div>
      {q && (
        <p className="muted px-2 pb-1 text-[11px]">
          {album ? "当前相册内" : "全局"}搜索:「{q}」
        </p>
      )}

      <div ref={box} className="masonry w-full">
        {columnSegments.map((segs, ci) => (
          <div key={ci} className="masonry-col">
            {segs.map((seg) => {
              if (seg.kind === "gap") return <div key={seg.key} aria-hidden style={{ height: seg.h, flex: "none" }} />;
              const { it, idx, ar } = seg.t;
              return <MasonryTile key={it.id} it={it} idx={idx} ar={ar} onSelect={handleSelect} />;
            })}
          </div>
        ))}
      </div>

      <div ref={sentinel} className="h-10" />
      {loading && <p className="muted py-4 text-center text-xs">加载中…</p>}
      {error && <p className="py-4 text-center text-sm text-red-600">{error}</p>}
      {!loading && !error && items.length === 0 && (
        <div className="glass mx-auto mt-10 max-w-md rounded-3xl p-8 text-center">
          <div className="text-4xl">🖼️</div>
          <p className="mt-3 font-medium">{q ? "没有找到匹配的内容" : "这里还没有内容"}</p>
          <p className="muted mt-1 text-sm">
            {q ? (album ? "搜索范围仅限当前相册(不含子相册)" : "已在全部可见相册中搜索") : me?.user ? "点击底部「上传」添加图片或视频" : "游客仅可浏览管理员开放的相册,可登录后查看更多"}
          </p>
        </div>
      )}

      {open !== null && items[open] && (
        <Viewer
          items={items}
          index={open}
          setIndex={(i) => {
            setOpen(i);
            if (i >= items.length - 6 && cursorRef.current) void fetchPage(false);
          }}
          onClose={() => setOpen(null)}
          onRemoved={(id) => {
            setItems((p) => p.filter((x) => x.id !== id));
            setOpen(null);
            window.dispatchEvent(new Event("pgs:albums"));
          }}
          onRenamed={(id, filename) => setItems((p) => p.map((x) => (x.id === id ? { ...x, filename } : x)))}
          hasMore={!!cursor}
        />
      )}
    </div>
  );
}
