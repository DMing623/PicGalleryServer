"use client";
// SPDX-License-Identifier: MIT

import { Icon } from "./Icon";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, qs } from "@/lib/api";
import { duration } from "@/lib/format";
import { seedFavs } from "@/lib/favstore";
import { isLite } from "@/lib/perf-tier";
import { dropFromPages, emptyStore, evictHead, evictTail, layoutAll, liveCap, reconcileTail, segmentsOf, silentWant, visibleRange, type WinStore } from "@/lib/gallery-window";
import { clearVisibleInterval, keepStable, visibleInterval } from "@/lib/perf";
import { useApp, useAppLocation } from "./AppProvider";
import { useDialog } from "./DialogProvider";
import { FavHeart } from "./Favorites";
import SelectionBall from "./SelectionBall";
import { LazyAlbumPickerDialog as AlbumPickerDialog, LazyPackDialog as PackDialog, LazyViewer as Viewer } from "./lazy";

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
  /** 当前登录用户是否已收藏(游客恒为 false) */
  fav?: boolean;
  createdAt?: string | null;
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
/** 省电档:预渲染范围缩小到 ±0.8 屏,低内存手机上同时存活的 <img> 与解码位图更少 */
const OVERSCAN_LITE = 0.8;
const WINDOW_STEP = 240;
/** 淘汰页时与视口 / 查看器当前图至少保持的条目数(≥ 4 行×8 列),避免刚淘汰就又要加载回来 */
const EVICT_MARGIN = 40;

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
  selecting,
  checked,
  canFav,
  onSelect,
}: {
  it: MediaItem;
  idx: number;
  ar: number;
  /** 多选模式:显示左上角圆圈选框,点击改为勾选 */
  selecting: boolean;
  checked: boolean;
  /** 已登录:显示右上角收藏按钮(多选模式下隐藏) */
  canFav: boolean;
  onSelect: (idx: number) => void;
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onSelect(idx)}
      onKeyDown={(e) => {
        if ((e.key === "Enter" || e.key === " ") && e.target === e.currentTarget) {
          e.preventDefault();
          onSelect(idx);
        }
      }}
      className={`mtile ${checked ? "checked" : ""}`}
      style={{ aspectRatio: String(ar), background: it.color ?? "var(--border)" }}
      title={it.filename}
      aria-label={it.filename}
      aria-pressed={selecting ? checked : undefined}
    >
      {selecting && (
        <span className="selmark" aria-hidden>
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M5 12.5l4.5 4.5L19 7.5" />
          </svg>
        </span>
      )}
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
          <Icon name="play" size={9} filled /> {duration(it.duration)}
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
      {canFav && !selecting && it.status !== "failed" && <FavHeart id={it.id} name={it.filename} fav={it.fav} className="favbtn" />}
    </div>
  );
});

function sameMediaRow(a: MediaItem, b: MediaItem): boolean {
  return (
    a.status === b.status &&
    a.width === b.width &&
    a.height === b.height &&
    a.color === b.color &&
    a.duration === b.duration &&
    a.hasNote === b.hasNote &&
    a.filename === b.filename &&
    a.id === b.id &&
    a.kind === b.kind &&
    a.size === b.size &&
    a.sortAt === b.sortAt &&
    a.album === b.album &&
    !!a.fav === !!b.fav &&
    a.createdAt === b.createdAt &&
    a.thumbUrl === b.thumbUrl &&
    a.previewUrl === b.previewUrl
  );
}

/**
 * 图库首页的数据源(与顶栏「选择相册」跳转不同:这里只是换一批纯媒体来展示,没有文件夹属性、没有多选球):
 *  - upload:按上传时间(created_at)倒序/正序,可限定 [from, to](ISO,含端点,由「时间线」按站点时区的整天换算);
 *  - album:某个相册里的文件(recursive=包含子相册);
 *  - fav:当前用户的收藏夹(folder: all | _none | 分类 id)。
 */
export type GallerySource =
  | { mode: "upload"; from?: string; to?: string }
  | { mode: "album"; code: string; recursive: boolean }
  | { mode: "fav"; folder: string };

export default function Gallery({ album, active = true, source, hasSubAlbums = false }: { album?: string; active?: boolean; source?: GallerySource; /** 相册页:该相册有子相册时,自身没有文件也不提示「空」(内容在子相册里) */ hasSubAlbums?: boolean }) {
  const { search } = useAppLocation();
  const [activeSearch, setActiveSearch] = useState(search);

  useEffect(() => {
    if (active) setActiveSearch(search);
  }, [active, search]);

  const effectiveSearch = active ? search : activeSearch;
  const sp = useMemo(() => new URLSearchParams(effectiveSearch), [effectiveSearch]);
  const q = sp.get("q") ?? "";
  // 「普通空状态」:没在搜索,也不是收藏夹 / 限定了日期区间的上传时间视图
  const plainEmpty = !q && source?.mode !== "fav" && !(source?.mode === "upload" && (source.from || source.to));
  const kind = sp.get("kind") ?? "";
  const order: "asc" | "desc" = sp.get("order") === "asc" ? "asc" : "desc";
  /** 排序依据:time(默认)或 size(文件大小);与 kind 筛选是 AND 关系 */
  const sortBy: "time" | "size" = sp.get("sort") === "size" ? "size" : "time";
  const { loading: appLoading, me, can } = useApp();
  const dlg = useDialog();
  const [items, setItems] = useState<MediaItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<number | null>(null);
  const [width, setWidth] = useState(1000);
  const [cols, setCols] = useState(2);
  /** 当前应渲染的纵向范围(相对于瀑布流容器顶部的像素) */
  const [win, setWin] = useState({ top: -1e9, bottom: 1e9 });
  const box = useRef<HTMLDivElement>(null);
  const boxDocTop = useRef(0);
  const sentinel = useRef<HTMLDivElement>(null);
  const reqId = useRef(0);
  const listRequest = useRef<AbortController | null>(null);
  const viewGeneration = useRef(0);
  const cancelView = useCallback(() => {
    viewGeneration.current++;
    reqId.current++;
    listRequest.current?.abort();
    listRequest.current = null;
  }, []);
  const startRequest = useCallback(() => {
    listRequest.current?.abort();
    const controller = new AbortController();
    listRequest.current = controller;
    return { id: ++reqId.current, signal: controller.signal };
  }, []);
  const cursorRef = useRef<string | null>(null);
  const busy = useRef(false);
  const activeRef = useRef(active);
  const calcWinRef = useRef<(measureTop?: boolean) => void>(() => undefined);

  useEffect(() => {
    activeRef.current = active;
    if (!active) setOpen(null);
  }, [active]);

  const listPath = source?.mode === "fav" ? "/favorites/media" : "/media";
  const srcKey = source ? JSON.stringify(source) : "";
  const params = useMemo(() => {
    const src = srcKey ? (JSON.parse(srcKey) as GallerySource) : undefined;
    const sort = sortBy === "size" ? "size" : undefined;
    if (src?.mode === "fav") return { folder: src.folder, q, kind, order, sort, limit: 80 };
    if (src?.mode === "album") return { album: src.code, recursive: src.recursive ? 1 : 0, q, kind, order, sort, limit: 80 };
    if (src?.mode === "upload") return { by: "upload", from: src.from, to: src.to, q, kind, order, sort, limit: 80 };
    return { album, q, kind, order, sort, limit: 80 };
  }, [album, q, kind, order, sortBy, srcKey]);

  /* ---------- 多选 / 移动 / 删除(仅具体相册内;移动需 media.edit,删除需 media.delete) ---------- */
  const canMove = can("media.edit");
  const canDelete = can("media.delete");
  const canShare = can("share");
  const selectable = !!album && (canMove || canDelete || canShare);
  const [packing, setPacking] = useState(false);
  const [packIds, setPackIds] = useState<string[] | null>(null);
  /** 挂载相册(dir_ 开头,含自动生成的子目录相册):删除只会进黑名单,不会动服务器文件 */
  const isMounted = !!album && album.startsWith("dir_");
  const [selecting, setSelecting] = useState(false);
  /**
   * 选择模型:selAll=false 时 selected 是「被选中的 id」;selAll=true(全选范围)时 selected 是「被反选掉的 id」,
   * 其余当前筛选下的所有文件都算选中——包括还没加载的分页,是否选中完全由后端按筛选条件解析,前端不展开、不翻页。
   */
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [selAll, setSelAll] = useState(false);
  /** 全选范围时,当前筛选下的文件总数(后端统计;未返回前为 null) */
  const [scopeTotal, setScopeTotal] = useState<number | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [moving, setMoving] = useState(false);
  const itemsRef = useRef<MediaItem[]>([]);
  /**
   * 长列表数据窗口(lib/gallery-window.ts):items 只保留最多 liveCap() 条完整条目,被淘汰的页只留游标 + 宽高比。
   * st 是可变的权威副本;store 是同内容的浅拷贝状态,仅用来触发重新排版。
   */
  const st = useRef<WinStore>(emptyStore());
  const [store, setStore] = useState<WinStore>(emptyStore);
  const syncStore = useCallback(() => setStore({ ...st.current }), []);
  const commitItems = useCallback(
    (next: MediaItem[]) => {
      itemsRef.current = next;
      setItems(next);
      syncStore();
    },
    [syncStore],
  );
  const resetStore = useCallback(() => {
    st.current = emptyStore();
    itemsRef.current = [];
    setItems([]);
    syncStore();
  }, [syncStore]);
  const layoutRef = useRef<ReturnType<typeof layoutAll<MediaItem>> | null>(null);
  const winRef = useRef({ top: -1e9, bottom: 1e9 });
  const openRef = useRef<number | null>(null);
  const selectingRef = useRef(false);
  /** 删除确认框打开期间,Esc 只关闭确认框,不退出多选 */
  const confirmingRef = useRef(false);
  useEffect(() => {
    itemsRef.current = items;
  }, [items]);
  useEffect(() => {
    selectingRef.current = selecting;
  }, [selecting]);

  const toggleId = useCallback((id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleSelect = useCallback(
    (idx: number) => {
      if (selectingRef.current) {
        const it = itemsRef.current[idx];
        if (it) toggleId(it.id);
        return;
      }
      setOpen(idx);
    },
    [toggleId],
  );

  const exitSelect = useCallback(() => {
    setSelecting(false);
    setSelected(new Set());
    setSelAll(false);
    setScopeTotal(null);
  }, []);

  // 离开相册 / 切换视图 / 无权限时退出多选;Esc 退出
  useEffect(() => {
    if (!selectable || !active) exitSelect();
  }, [selectable, active, exitSelect]);
  useEffect(() => {
    if (!selecting) return;
    const h = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !moving && open === null && !confirmingRef.current) exitSelect();
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [selecting, moving, open, exitSelect]);

  /** 当前视口 / 查看器占用的 live 下标区间(淘汰页时避开) */
  const protectRange = useCallback(() => {
    const v = visibleRange(layoutRef.current, winRef.current.top, winRef.current.bottom);
    const o = openRef.current;
    return { min: o === null ? v.min : Math.min(v.min, o), max: o === null ? v.max : Math.max(v.max, o) };
  }, []);

  /** 超过上限时按页淘汰离视口最远的一端;返回新的 items(open 下标同步平移) */
  const evictSide = useCallback(
    (list: MediaItem[], side: "head" | "tail"): MediaItem[] => {
      const memGB = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
      const cap = liveCap({ lite: isLite(), memGB });
      const r = protectRange();
      if (side === "head") {
        const cut = evictHead(list, st.current, cap, r.min - EVICT_MARGIN);
        if (!cut) return list;
        setOpen((o) => (o === null ? o : Math.max(0, o - cut)));
        openRef.current = openRef.current === null ? null : Math.max(0, openRef.current - cut);
        return list.slice(cut);
      }
      const t = evictTail(list, st.current, cap, r.max + EVICT_MARGIN);
      if (t.keep >= list.length) return list;
      cursorRef.current = t.nextCursor;
      setCursor(t.nextCursor);
      return list.slice(0, t.keep);
    },
    [protectRange],
  );

  const fetchPage = useCallback(
    async (reset: boolean) => {
      if (busy.current && !reset) return;
      if (!reset && !cursorRef.current) return;
      const { id, signal } = startRequest();
      busy.current = true;
      setLoading(true);
      const reqCursor = reset ? null : cursorRef.current;
      try {
        const page = await api<Page>(`${listPath}${qs({ ...params, cursor: reqCursor ?? undefined })}`, { signal });
        if (id !== reqId.current) return;
        seedFavs(page.items);
        setError("");
        if (reset) {
          st.current = { ...emptyStore(), livePages: [{ cursor: null, n: page.items.length }] };
          commitItems(page.items);
        } else {
          const S = st.current;
          const cur = itemsRef.current;
          const have = new Set(cur.map((x) => x.id));
          const fresh = page.items.filter((x) => !have.has(x.id));
          // 正在重新加载此前被淘汰的尾部页:从尾部占位里扣掉已加载的条数
          const t = S.tailPages[0];
          if (t) {
            const used = Math.min(t.n, page.items.length);
            S.tailAr.splice(0, used);
            t.n -= used;
            t.cursor = page.nextCursor;
            if (t.n <= 0) S.tailPages.shift();
          }
          S.livePages.push({ cursor: reqCursor, n: fresh.length });
          commitItems(evictSide(cur.concat(fresh), "head"));
        }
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
    [params, listPath, startRequest, commitItems, evictSide],
  );

  /** 向上滚回到被淘汰的头部:按当初记录的游标重新拉取最近一页并接到最前面(同时淘汰最远的尾部) */
  const loadHead = useCallback(async () => {
    const S0 = st.current;
    if (busy.current || !S0.headPages.length) return;
    const hp = S0.headPages[S0.headPages.length - 1];
    const { id, signal } = startRequest();
    busy.current = true;
    try {
      const page = await api<Page>(`${listPath}${qs({ ...params, limit: Math.min(200, hp.n + 8), cursor: hp.cursor ?? undefined })}`, { signal });
      if (id !== reqId.current) return;
      seedFavs(page.items);
      const S = st.current;
      const cur = itemsRef.current;
      const have = new Set(cur.map((x) => x.id));
      const fresh = page.items.filter((x) => !have.has(x.id));
      S.headPages.pop();
      S.headAr.length = Math.max(0, S.headAr.length - hp.n);
      S.livePages.unshift({ cursor: hp.cursor, n: fresh.length });
      setOpen((o) => (o === null ? o : o + fresh.length));
      openRef.current = openRef.current === null ? null : openRef.current + fresh.length;
      commitItems(evictSide(fresh.concat(cur), "tail"));
    } catch (e) {
      if (id === reqId.current) setError((e as Error).message);
    } finally {
      if (id === reqId.current) busy.current = false;
    }
  }, [params, listPath, startRequest, commitItems, evictSide]);

  /** 删除 / 移走若干条目:同步扣减页账目,保持 livePages 与 items 一致 */
  const removeIds = useCallback(
    (gone: Set<string>) => {
      const cur = itemsRef.current;
      dropFromPages(cur, st.current, gone);
      commitItems(cur.filter((x) => !gone.has(x.id)));
    },
    [commitItems],
  );

  /** 后端解析「全选范围」所用的筛选条件(与列表查询同一组参数) */
  const scopeOf = useCallback(() => {
    const p = params as Record<string, unknown>;
    const o: Record<string, unknown> = {};
    for (const k of ["album", "recursive", "q", "kind", "by", "from", "to"]) if (p[k] !== undefined && p[k] !== "" && p[k] !== null) o[k] = p[k];
    if (o.recursive === 1) o.recursive = true;
    if (o.recursive === 0) delete o.recursive;
    return o;
  }, [params]);

  /** 当前选择对应的批量接口请求体片段:全选范围 → scope + exclude;否则 ids */
  const selectionBody = useCallback(
    () => (selAll ? { scope: scopeOf(), exclude: [...selected] } : { ids: [...selected] }),
    [selAll, selected, scopeOf],
  );

  const fetchScopeTotal = useCallback(async () => {
    const gen = viewGeneration.current;
    try {
      const r = await api<{ affected: number }>("/media/batch", { method: "POST", json: { action: "count", scope: scopeOf() } });
      if (gen === viewGeneration.current) setScopeTotal(r.affected);
    } catch {
      /* 统计失败不影响选择本身 */
    }
  }, [scopeOf]);

  /** 全选:立刻生效(只是切换一个标记,当前看到的这一片瞬间打勾),总数与实际操作都交给后端 */
  const selectAll = useCallback(() => {
    setSelected(new Set());
    setSelAll(true);
    void fetchScopeTotal();
  }, [fetchScopeTotal]);

  /** 反选:翻转模型即可(被选 ↔ 被排除),无需遍历任何文件 */
  const invertSelect = useCallback(() => {
    setSelAll((v) => {
      if (!v) void fetchScopeTotal();
      return !v;
    });
  }, [fetchScopeTotal]);

  const clearSelect = useCallback(() => {
    setSelected(new Set());
    setSelAll(false);
  }, []);

  // 筛选条件变了:全选范围随之失效
  useEffect(() => {
    setSelAll(false);
    setScopeTotal(null);
    setSelected(new Set());
  }, [params]);

  const selCount = selAll ? Math.max(0, (scopeTotal ?? items.length) - selected.size) : selected.size;
  const isChecked = (id: string) => (selAll ? !selected.has(id) : selected.has(id));

  /** 打包:全选范围时先让后端把范围解析成 id(最多 5000 个,与打包接口上限一致) */
  async function startPack() {
    if (!selCount) return;
    if (!selAll) {
      setPackIds([...selected]);
      setPacking(true);
      return;
    }
    setBulkBusy(true);
    try {
      const r = await api<{ ids: string[]; capped: boolean }>("/media/batch", { method: "POST", json: { action: "ids", ...selectionBody() } });
      if (!r.ids.length) return void dlg.alert("当前选择里没有可打包的文件。");
      if (r.capped) void dlg.alert("单次最多打包 5000 个文件,已选取前 5000 个;其余请分批打包。");
      setPackIds(r.ids);
      setPacking(true);
    } catch (e) {
      void dlg.alert((e as Error).message, "打包失败");
    } finally {
      setBulkBusy(false);
    }
  }

  /** 弹出删除确认框:返回是否物理删除源文件;取消返回 null */
  async function askDeleteMode(n: number, canPurge: boolean): Promise<boolean | null> {
    // WebDAV 相册:单独的文案,说明勾选 = 同时删云端,不勾选 = 拉黑(进删除黑名单)
    const dav = album && !isMounted && album !== "_unsorted" ? await api<{ storage?: string; readonly?: boolean }>(`/albums/${album}`).catch(() => null) : null;
    if (dav?.storage === "webdav") {
      const cloud = canPurge && !dav.readonly;
      const pick = await dlg.confirmCheck({
        title: "删除所选文件",
        message: `即将删除 ${n} 个 WebDAV 文件。`,
        checkLabel: cloud ? "同时删除云端 WebDAV 上的原文件(不可恢复)" : dav.readonly ? "同时删除云端原文件(该相册为只读,需先改为可写)" : "同时删除云端原文件(需要管理员权限)",
        checkHint: "不勾选 = 拉黑:这些文件仅从本项目排除(加入删除黑名单,扫描不再收录),云端原文件保持不变;之后可在 设置 → 相册管理 → 删除黑名单 解除。",
        confirmText: "删除",
        danger: true,
      });
      if (!pick) return null;
      if (pick.checked && !cloud) void dlg.alert("无法删除云端文件(只读或权限不足);已按「拉黑」处理。");
      return pick.checked && cloud;
    }
    if (isMounted) {
      const ok = await dlg.confirm({
        title: "删除所选文件",
        message: `即将删除 ${n} 个文件。这些文件位于挂载的服务器目录中:只会加入「删除黑名单」(本项目不再显示、扫描不再入库),服务器上的源文件保持原样;之后可在 设置 → 相册管理 → 删除黑名单 中恢复。`,
        confirmText: "加入黑名单",
        danger: true,
      });
      return ok ? false : null;
    }
    const pick = await dlg.confirmCheck({
      title: "删除所选文件",
      message: `即将删除 ${n} 个文件。`,
      checkLabel: canPurge ? "同时删除服务器上的原文件(彻底删除,不可恢复)" : "同时删除服务器上的原文件(需要管理员权限)",
      checkHint: "不勾选时:仅把这些文件从本项目排除(加入删除黑名单),服务器上的源文件保持原样;之后可在 设置 → 相册管理 → 删除黑名单 中解除并恢复。",
      confirmText: "删除",
      danger: true,
    });
    if (!pick) return null;
    if (pick.checked && !canPurge) void dlg.alert("物理删除源文件需要管理员权限;已按「仅排除」(加入删除黑名单)处理。");
    return pick.checked && canPurge;
  }

  /** 批量删除:受管相册可勾选「同时删除服务器文件」(需 media.purge);挂载相册一律只进删除黑名单 */
  async function deleteSelected() {
    const n = selCount;
    if (!n || !canDelete) return;
    const canPurge = can("media.purge") && !isMounted;
    // 确认框打开期间,Esc 只关闭确认框,不退出多选
    confirmingRef.current = true;
    let purge: boolean | null;
    try {
      purge = await askDeleteMode(n, canPurge);
    } finally {
      // 延后一拍释放,避免关闭确认框的那次 Esc 同时触发退出多选
      setTimeout(() => {
        confirmingRef.current = false;
      }, 0);
    }
    if (purge === null) return;
    setBulkBusy(true);
    try {
      const names = new Map(itemsRef.current.map((i) => [i.id, i.filename]));
      const wasAll = selAll;
      const body = selectionBody();
      const r = await api<{ affected: number; failed: Array<{ id: string; error: string }> }>("/media/batch", {
        method: "POST",
        json: { action: "delete", ...body, purge },
      });
      // 记录已删除(即使源文件删除失败,记录也已移除);全部从当前列表移除
      if (wasAll) void fetchPage(true);
      else {
        removeIds(new Set((body as { ids: string[] }).ids));
      }
      setSelected(new Set());
      setSelAll(false);
      setScopeTotal(null);
      setSelecting(false);
      window.dispatchEvent(new Event("pgs:albums"));
      if (r.failed?.length) {
        void dlg.alert(
          <div className="space-y-1 text-sm">
            <p>
              已删除 {r.affected ?? n} 项记录,其中 {r.failed.length} 个源文件未能从服务器删除:
            </p>
            <ul className="max-h-48 list-disc space-y-0.5 overflow-y-auto pl-5 text-xs">
              {r.failed.slice(0, 20).map((f) => (
                <li key={f.id} className="break-all">
                  {names.get(f.id) ?? f.id}:{f.error}
                </li>
              ))}
            </ul>
          </div>,
          "部分源文件删除失败",
        );
      }
    } catch (e) {
      void dlg.alert((e as Error).message, "删除失败");
    } finally {
      setBulkBusy(false);
    }
  }

  async function moveSelected(target: string | null) {
    if (!selCount) return;
    const wasAll = selAll;
    const r = await api<{ affected: number; results: Array<{ id: string; ok: boolean; error?: string }> }>("/media/batch", {
      method: "POST",
      json: { action: "move", ...selectionBody(), album: target },
    });
    const okIds = new Set(r.results.filter((x) => x.ok).map((x) => x.id));
    const failed = r.results.filter((x) => !x.ok);
    // 已移走的文件从当前相册的列表中移除(它们现在属于别的相册)
    if (wasAll) void fetchPage(true);
    else removeIds(okIds);
    setSelAll(false);
    setScopeTotal(null);
    setSelected(new Set(failed.map((x) => x.id)));
    setMoving(false);
    if (!failed.length) setSelecting(false);
    window.dispatchEvent(new Event("pgs:albums"));
    if (failed.length) {
      const names = new Map(itemsRef.current.map((i) => [i.id, i.filename]));
      void dlg.alert(
        <div className="space-y-1 text-sm">
          <p>
            已移动 {okIds.size} 项,{failed.length} 项失败(失败项保持选中,可重试):
          </p>
          <ul className="max-h-48 list-disc space-y-0.5 overflow-y-auto pl-5 text-xs">
            {failed.slice(0, 20).map((f) => (
              <li key={f.id} className="break-all">
                {names.get(f.id) ?? f.id}:{f.error ?? "未知错误"}
              </li>
            ))}
          </ul>
        </div>,
        "部分文件移动失败",
      );
    }
  }

  useEffect(() => {
    if (appLoading) return;
    cursorRef.current = null;
    busy.current = false;
    resetStore();
    setCursor(null);
    void fetchPage(true);
    return cancelView;
  }, [fetchPage, appLoading, me?.user?.id, cancelView, resetStore]);

  /**
   * 静默刷新:外部变更(上传完成、截图入库、相册操作等)后在后台重新拉取「已加载的这一段」,
   * 拿到结果再一次性对账替换(未变化的项保持原引用,瓦片不重渲染)。
   * 不清空列表、不触发 loading、不改变滚动位置,瀑布流不会闪。
   */
  const silentRefresh = useCallback(async () => {
    if (appLoading) return;
    const { id, signal } = startRequest(); // 使在途的普通分页请求作废,避免旧数据覆盖
    busy.current = true;
    try {
      // 只对账「内存里保留的这一段」:从 live 窗口第一页的游标开始(窗口已淘汰过头部时不会回到列表最前面),
      // 条数不超过 liveCap,所以静默刷新本身也不会让内存随浏览量增长
      const memGB = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
      const liveBefore = itemsRef.current.length;
      const want = silentWant(st.current, liveBefore, params.limit, liveCap({ lite: isLite(), memGB }));
      const startCursor = st.current.livePages[0]?.cursor ?? null;
      const acc: MediaItem[] = [];
      const pages: Array<{ cursor: string | null; n: number }> = [];
      let cur: string | null = startCursor;
      let first = true;
      for (let guard = 0; guard < 40 && acc.length < want; guard++) {
        const reqCur: string | null = first ? startCursor : cur;
        first = false;
        const page: Page = await api<Page>(`${listPath}${qs({ ...params, limit: Math.min(200, want - acc.length), cursor: reqCur ?? undefined })}`, { signal });
        if (id !== reqId.current) return;
        acc.push(...page.items);
        pages.push({ cursor: reqCur, n: page.items.length });
        cur = page.nextCursor;
        if (!cur) break;
      }
      if (id !== reqId.current) return;
      seedFavs(acc);
      st.current.livePages = pages.length ? pages : [{ cursor: startCursor, n: 0 }];
      // 有被淘汰的尾部时对账其页账目(条数 / 游标对不上就丢弃占位),避免版面重复计入与分页游标错位
      const tailKept = reconcileTail(st.current, acc.length, liveBefore, cur);
      const merged = keepStable(itemsRef.current, acc, (a, b) => sameMediaRow(a as MediaItem, b as MediaItem));
      itemsRef.current = merged;
      setItems(merged);
      syncStore();
      if (!tailKept) {
        cursorRef.current = cur;
        setCursor(cur);
      }
      setError("");
    } catch {
      /* 静默刷新失败不打扰用户,下一次变更或手动刷新会再试 */
    } finally {
      if (id === reqId.current) {
        busy.current = false;
        setLoading(false);
      }
    }
  }, [appLoading, params, listPath, startRequest, syncStore]);
  const silentRef = useRef(silentRefresh);
  useEffect(() => {
    silentRef.current = silentRefresh;
  }, [silentRefresh]);
  useEffect(() => {
    openRef.current = open;
  }, [open]);
  const pendingRefresh = useRef(false);

  // 上传完成/外部变更后静默刷新;查看器打开期间先记账,关闭后再刷新(避免正在看的图被替换)
  useEffect(() => {
    const h = () => {
      if (openRef.current !== null) {
        pendingRefresh.current = true;
        return;
      }
      void silentRef.current();
    };
    window.addEventListener("pgs:changed", h);
    return () => window.removeEventListener("pgs:changed", h);
  }, []);
  // 静默刷新:从其它标签切回来 / 浏览器标签页重新可见时,后台对账一次(其它途径新增的文件无需手动刷新页面)
  const wasActive = useRef(active);
  useEffect(() => {
    const was = wasActive.current;
    wasActive.current = active;
    if (active && !was && openRef.current === null) void silentRef.current();
  }, [active]);
  useEffect(() => {
    if (!active) return;
    const h = () => {
      if (document.visibilityState !== "visible") return;
      if (openRef.current !== null) pendingRefresh.current = true;
      else void silentRef.current();
    };
    document.addEventListener("visibilitychange", h);
    return () => document.removeEventListener("visibilitychange", h);
  }, [active]);
  // 收藏夹视图:收藏/取消/归类变化后静默刷新(查看器打开期间先记账,关闭后再刷新)
  const isFavView = source?.mode === "fav";
  useEffect(() => {
    if (!isFavView) return;
    const h = () => {
      if (openRef.current !== null) {
        pendingRefresh.current = true;
        return;
      }
      void silentRef.current();
    };
    window.addEventListener("pgs:favchanged", h);
    return () => window.removeEventListener("pgs:favchanged", h);
  }, [isFavView]);
  useEffect(() => {
    if (open === null && pendingRefresh.current) {
      pendingRefresh.current = false;
      void silentRef.current();
    }
  }, [open]);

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
      const margin = vh * (isLite() ? OVERSCAN_LITE : OVERSCAN_VIEWPORTS);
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
    let polling = false;
    const controller = new AbortController();
    const t = visibleInterval(async () => {
      if (polling || busy.current) return;
      if (!activeRef.current || (typeof document !== "undefined" && document.visibilityState === "hidden")) return;
      // 处理很久的大文件:前 40 次(约 2 分钟)全速,之后放慢到每 4 轮查一次,但只要还有处理中的项就不停止
      if (++n > 40 && n % 4 !== 0) return;
      // 直接按「处理中」项的 id 查最新状态(不再盲查前 80 条:排序 / 滚动很深时 pending 项不在第一页也能刷新)
      const ids = itemsRef.current.filter((i) => i.status === "pending").map((i) => i.id).slice(0, 100);
      if (!ids.length) return;
      const id = reqId.current;
      polling = true;
      try {
        const page = await api<Page>(`/media${qs({ ids: ids.join(","), limit: ids.length })}`, { signal: controller.signal });
        if (controller.signal.aborted || id !== reqId.current) return;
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
      } finally {
        polling = false;
      }
    }, 3000);
    return () => {
      clearVisibleInterval(t);
      controller.abort();
    };
  }, [pending, params, active, listPath, me?.user?.id]);

  /**
   * 瀑布流分列:每张图放进当前最矮的列,所有列等宽;图片按真实宽高比显示;同时算出每张图在列内的位置(供窗口化)。
   * 被淘汰的头 / 尾部条目只以宽高比参与排版(lib/gallery-window.ts#layoutAll),整体版面与全量在内存时完全一致。
   */
  const layout = useMemo(() => {
    const colW = Math.max(40, (width - MM * 2 - MM * (cols - 1)) / cols);
    return layoutAll(items, store, cols, colW, MM);
  }, [items, store, cols, width]);

  useEffect(() => {
    layoutRef.current = layout;
    winRef.current = win;
  }, [layout, win]);

  const columnSegments = useMemo(
    () => layout.cols.map((col, c) => segmentsOf(col, win.top, win.bottom, layout.headGap[c], layout.tailGap[c], MM)),
    [layout, win.top, win.bottom],
  );

  // 滚动进入被淘汰区域:向上 → 重新加载头部页;向下 → 继续加载(尾部页被淘汰时哨兵在占位块之后,需要由滚动位置驱动)
  useEffect(() => {
    if (!active || appLoading) return;
    const S = st.current;
    if (S.headPages.length && win.top < layout.liveTop) void loadHead();
    else if (S.tailPages.length && win.bottom > layout.liveBottom) void fetchPage(false);
  }, [win, layout, active, appLoading, loadHead, fetchPage]);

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
              return <MasonryTile key={it.id} it={it} idx={idx} ar={ar} selecting={selecting} checked={selecting && isChecked(it.id)} canFav={!!me?.user} onSelect={handleSelect} />;
            })}
          </div>
        ))}
      </div>

      <div ref={sentinel} className="h-10" />
      {loading && <p className="muted py-4 text-center text-xs">加载中…</p>}
      {error && <p className="py-4 text-center text-sm text-red-600">{error}</p>}
      {/* 普通空状态(没搜索、不是收藏夹 / 时间段):不再用大方块;该相册有子相册时完全不提示(内容在子相册里),否则只给一行轻提示 */}
      {!loading && !error && items.length === 0 && plainEmpty && (kind || !hasSubAlbums) && (
        <p className="muted mx-auto mt-6 max-w-md px-4 text-center text-sm">
          {kind ? `没有符合筛选条件的${kind === "video" ? "视频" : "图片"}` : album ? "这个相册还是空的" : "还没有内容"}
          {!kind && " · "}
          {!kind && (me?.user ? "点击底部「上传」添加图片或视频" : "游客仅可浏览管理员开放的相册,可登录后查看更多")}
        </p>
      )}
      {!loading && !error && items.length === 0 && !plainEmpty && (
        <div className="panel mx-auto mt-10 max-w-md rounded-3xl p-8 text-center">
          <div className="flex justify-center opacity-60"><Icon name={source?.mode === "fav" ? "heart" : "image"} size={36} /></div>
          <p className="mt-3 font-medium">{q ? "没有找到匹配的内容" : source?.mode === "fav" ? "这个收藏夹还是空的" : "这段时间没有上传内容"}</p>
          <p className="muted mt-1 text-sm">
            {q
              ? album
                ? "搜索范围仅限当前相册(不含子相册)"
                : source?.mode === "fav"
                  ? "仅在当前收藏范围内搜索"
                  : source?.mode === "album"
                    ? "仅在所选相册内搜索"
                    : "已在全部可见相册中搜索"
              : source?.mode === "fav"
                ? "点击预览图右上角的 ♡ 即可收藏,还可以归入自己创建的分类"
                : "换一个日期范围,或在右下角的视图球里选择「全部时间」"}
          </p>
        </div>
      )}

      {selectable && active && (
        <SelectionBall
          selecting={selecting}
          count={selCount}
          busy={bulkBusy}
          onToggle={() => (selecting ? exitSelect() : setSelecting(true))}
          onSelectAll={selectAll}
          onInvert={invertSelect}
          onClear={clearSelect}
          onMove={canMove ? () => setMoving(true) : undefined}
          onPack={canShare ? () => void startPack() : undefined}
          onDelete={canDelete ? () => void deleteSelected() : undefined}
        />
      )}

      {packing && packIds && <PackDialog target={{ mode: "files", ids: packIds }} onClose={() => { setPacking(false); setPackIds(null); }} />}

      {moving && (
        <AlbumPickerDialog
          title={`移动 ${selCount} 个文件`}
          description="选择目标相册:受管相册的文件会同步移动到目标相册在服务器上的目录;挂载相册(非只读)的文件会真正移动到对应目录。只读相册不可选。"
          disabledCode={album && album !== "_unsorted" ? album : null}
          rootLabel={album === "_unsorted" ? null : "未归类 (收件箱)"}
          confirmLabel="确定移动"
          busyLabel="移动中…"
          onConfirm={moveSelected}
          onClose={() => setMoving(false)}
        />
      )}

      {open !== null && items[open] && (
        <Viewer
          items={items}
          index={open}
          setIndex={(i) => {
            setOpen(i);
            if (i >= items.length - 6 && cursorRef.current) void fetchPage(false);
            if (i < 6 && st.current.headPages.length) void loadHead();
          }}
          onClose={() => setOpen(null)}
          onRemoved={(id) => {
            removeIds(new Set([id]));
            setOpen(null);
            window.dispatchEvent(new Event("pgs:albums"));
          }}
          onRenamed={(id, filename) => setItems((p) => p.map((x) => (x.id === id ? { ...x, filename } : x)))}
          onNoteChanged={(id, hasNote) => setItems((p) => p.map((x) => (x.id === id && x.hasNote !== hasNote ? { ...x, hasNote } : x)))}
          hasMore={!!cursor}
        />
      )}
    </div>
  );
}
