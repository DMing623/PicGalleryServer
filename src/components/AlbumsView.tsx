"use client";
// SPDX-License-Identifier: MIT

import { Icon } from "./Icon";
import Link from "next/link";
import { Fragment, memo, Suspense, useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { api } from "@/lib/api";
import { keepStable } from "@/lib/perf";
import { bytes } from "@/lib/format";
import AlbumActions, { type AlbumDto } from "./AlbumActions";
import AlbumNote from "./AlbumNote";
import AlbumOrderBar from "./AlbumOrderBar";
import { LazyPackDialog as PackDialog } from "./lazy";
import ShareDialog, { ShareIcon } from "./ShareDialog";
import { navigateApp, useApp } from "./AppProvider";
import { useDialog } from "./DialogProvider";
import Gallery from "./Gallery";

interface Detail extends AlbumDto {
  breadcrumbs: Array<{ code: string; name: string }>;
  children: AlbumDto[];
}

interface RootAlbumsCache {
  userId: string | null;
  albums: AlbumDto[];
  unsorted: number | null;
}

/** 会话级相册列表与详情缓存:切换相册页或进入子相册时首帧即刻展示,后台静默刷新 */
let rootCache: RootAlbumsCache | null = null;
const detailCache = new Map<string, Detail>();

function onAlbumLinkClick(e: React.MouseEvent<HTMLAnchorElement>, href: string) {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
  e.preventDefault();
  navigateApp(href);
}

/** 路径层级下划线的七色荧光色盘(红橙黄绿青蓝紫),随层级依次循环 */
const CRUMB_COLORS = ["#ff3b5c", "#ff9f1a", "#ffe600", "#2cff6b", "#19e6ff", "#3b82ff", "#c13bff"];

/** 相册路径:每个层级名称带闪烁的单色荧光下划线(提示可点击跳转),颜色按层级循环;`/` 不加下划线 */
function Crumbs({ crumbs, compact = false }: { crumbs: Array<{ code: string; name: string }>; compact?: boolean }) {
  const items = [{ code: "", name: "相册", href: "/albums" }, ...crumbs.map((b) => ({ ...b, href: `/albums/${b.code}` }))];
  return (
    <nav className={`muted flex items-center gap-1 text-sm ${compact ? "crumbs-scroll" : "mb-1 flex-wrap"}`} aria-label="相册路径">
      {items.map((b, i) => (
        <Fragment key={b.code || "root"}>
          {i > 0 && <span aria-hidden className="shrink-0">/</span>}
          <Link
            href={b.href}
            onClick={(e) => onAlbumLinkClick(e, b.href)}
            className={`crumb ${compact ? "shrink-0" : ""} ${i === 0 ? "" : compact ? "" : "break-all"}`}
            style={{ "--crumb": CRUMB_COLORS[i % CRUMB_COLORS.length], animationDelay: `${-(i % CRUMB_COLORS.length) * 0.23}s` } as CSSProperties}
          >
            {b.name}
          </Link>
        </Fragment>
      ))}
    </nav>
  );
}

/** 相册标题行(相册名 + 公开/类型标签 + 数量体积);完整头部与常驻吸顶条共用,`actions` 仅完整头部传入 */
function AlbumTitleRow({ detail, showManage, compact = false, actions }: { detail: Detail; showManage: boolean; compact?: boolean; actions?: React.ReactNode }) {
  return (
    <div className={`flex items-center gap-x-3 ${compact ? "flex-nowrap gap-y-0" : "flex-wrap gap-y-3"}`}>
      <h1 className={`min-w-0 font-semibold ${compact ? "truncate text-base" : "break-all text-xl"}`}>{detail.name}</h1>
      {showManage && (
        <>
          <span className="chip shrink-0">{detail.visibility === "public" ? "公开" : "私有"}</span>
          <span className="chip shrink-0">{detail.kind === "mounted" ? "挂载目录" : detail.storage === "webdav" ? "受管 · WebDAV" : "受管 · 本地"}</span>
        </>
      )}
      <span className="muted shrink-0 text-sm">{detail.counts.mediaTotal} 项 · {bytes(detail.counts.sizeTotal)}</span>
      {actions && <div className="ml-auto">{actions}</div>}
    </div>
  );
}

/** 监听目标元素是否已完全滚出顶栏(搜索栏)下沿:是 → 返回 true,用于显示常驻相册条 */
function useScrolledPast(ref: React.RefObject<HTMLElement | null>, enabled: boolean): boolean {
  const [past, setPast] = useState(false);
  useEffect(() => {
    if (!enabled) {
      setPast(false);
      return;
    }
    let raf = 0;
    const update = () => {
      raf = 0;
      const el = ref.current;
      if (!el) return;
      const bar = document.querySelector(".topbar");
      const edge = bar ? bar.getBoundingClientRect().bottom : 40;
      const next = el.getBoundingClientRect().bottom <= edge + 2;
      setPast((prev) => (prev === next ? prev : next));
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [ref, enabled]);
  return past;
}

const Card = memo(function Card({ a, showManage }: { a: AlbumDto; showManage: boolean }) {
  const href = `/albums/${a.code}`;
  return (
    <div className="tile panel cv-card group flex flex-col overflow-hidden rounded-2xl">
    <Link href={href} onClick={(e) => onAlbumLinkClick(e, href)} className="block min-w-0 flex-1">
      <div className="relative aspect-[4/3] w-full overflow-hidden" style={{ background: "linear-gradient(135deg, var(--bg2), color-mix(in srgb, var(--accent) 25%, var(--bg)))" }}>
        {a.pinned && <span className="chip absolute right-2 top-2 z-10" style={{ background: "rgba(0,0,0,.5)", color: "#fff" }} title="已置顶"><Icon name="pin" size={13} /></span>}
        {a.coverId ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={`/api/v1/media/${a.coverId}/thumb`}
            alt=""
            loading="lazy"
            decoding="async"
            draggable={false}
            className="cover-zoom h-full w-full object-cover"
          />
        ) : (
          <div className="flex h-full items-center justify-center opacity-60"><Icon name="folder" size={36} /></div>
        )}
        {showManage && (
          <span className="absolute left-2 top-2 flex gap-1">
            <span className="chip" style={{ background: "rgba(0,0,0,.5)", color: "#fff" }}>{a.visibility === "public" ? "公开" : "私有"}</span>
            {a.kind === "mounted" && <span className="chip" style={{ background: "rgba(0,0,0,.5)", color: "#fff" }}>目录</span>}
          </span>
        )}
      </div>
      <div className="p-3">
        <div className="truncate font-medium" title={a.name}>{a.name}</div>
        <div className="muted mt-0.5 text-xs">
          {a.counts.mediaTotal} 项 · {bytes(a.counts.sizeTotal)}
          {a.counts.children > 0 && ` · ${a.counts.children} 个子相册`}
        </div>
      </div>
    </Link>
    {showManage && <AlbumOrderBar a={a} />}
    </div>
  );
});

type ViewMode = "grid" | "list";
const VIEW_KEY = "pgs-albums-view";

/** 相册分类的显示方式(卡片网格 / 列表),存 localStorage,多个相册视图实例之间通过自定义事件同步 */
function useAlbumViewMode(): [ViewMode, (m: ViewMode) => void] {
  const [mode, setMode] = useState<ViewMode>("grid");
  useEffect(() => {
    const read = () => {
      try {
        setMode(localStorage.getItem(VIEW_KEY) === "list" ? "list" : "grid");
      } catch {
        /* 隐私模式等:保持默认 */
      }
    };
    read();
    window.addEventListener("pgs:albumview", read);
    return () => window.removeEventListener("pgs:albumview", read);
  }, []);
  const set = useCallback((m: ViewMode) => {
    setMode(m);
    try {
      localStorage.setItem(VIEW_KEY, m);
    } catch {
      /* ignore */
    }
    window.dispatchEvent(new Event("pgs:albumview"));
  }, []);
  return [mode, set];
}

function ViewToggle({ mode, onChange }: { mode: ViewMode; onChange: (m: ViewMode) => void }) {
  return (
    <div className="flex shrink-0 items-center gap-0.5" role="group" aria-label="相册显示方式">
      <button className={`dbtn ${mode === "grid" ? "on" : ""}`} onClick={() => onChange("grid")} title="卡片" aria-label="卡片显示" aria-pressed={mode === "grid"}><Icon name="grid" /></button>
      <button className={`dbtn ${mode === "list" ? "on" : ""}`} onClick={() => onChange("list")} title="列表" aria-label="列表显示" aria-pressed={mode === "list"}><Icon name="list" /></button>
    </div>
  );
}

const Row = memo(function Row({ a, showManage }: { a: AlbumDto; showManage: boolean }) {
  const href = `/albums/${a.code}`;
  return (
    <div className="panel cv-row overflow-hidden rounded-xl p-2">
    <Link href={href} onClick={(e) => onAlbumLinkClick(e, href)} className="flex min-w-0 items-center gap-3">
      <div className="h-12 w-12 shrink-0 overflow-hidden rounded-lg" style={{ background: "linear-gradient(135deg, var(--bg2), color-mix(in srgb, var(--accent) 25%, var(--bg)))" }}>
        {a.coverId ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={`/api/v1/media/${a.coverId}/thumb`} alt="" loading="lazy" decoding="async" draggable={false} className="h-full w-full object-cover" />
        ) : (
          <div className="flex h-full items-center justify-center opacity-60"><Icon name="folder" size={22} /></div>
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          {a.pinned && <span className="shrink-0 text-xs" title="已置顶"><Icon name="pin" size={13} /></span>}
          <span className="min-w-0 truncate font-medium" title={a.name}>{a.name}</span>
          {showManage && <span className="chip shrink-0">{a.visibility === "public" ? "公开" : "私有"}</span>}
          {showManage && a.kind === "mounted" && <span className="chip shrink-0">目录</span>}
        </div>
        <div className="muted mt-0.5 truncate text-xs">
          {a.counts.mediaTotal} 项 · {bytes(a.counts.sizeTotal)}
          {a.counts.children > 0 && ` · ${a.counts.children} 个子相册`}
        </div>
      </div>
      <span className="muted shrink-0 pr-1" aria-hidden>›</span>
    </Link>
    {showManage && <AlbumOrderBar a={a} inline />}
    </div>
  );
});

const UnsortedRow = ({ count }: { count: number }) => (
  <Link href="/albums/_unsorted" onClick={(e) => onAlbumLinkClick(e, "/albums/_unsorted")} className="panel cv-row flex items-center gap-3 overflow-hidden rounded-xl p-2">
    <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg opacity-80" style={{ background: "linear-gradient(135deg, var(--bg2), color-mix(in srgb, var(--accent) 25%, var(--bg)))" }}><Icon name="inbox" size={22} /></div>
    <div className="min-w-0 flex-1">
      <div className="truncate font-medium">未归类</div>
      <div className="muted mt-0.5 text-xs">{count} 项</div>
    </div>
    <span className="muted shrink-0 pr-1" aria-hidden>›</span>
  </Link>
);

export default function AlbumsView({ code, active = true }: { code?: string; active?: boolean }) {
  const { loading, can, me } = useApp();
  const dlg = useDialog();
  const userId = me?.user?.id ?? null;
  const [detail, setDetail] = useState<Detail | null>(() => (code && code !== "_unsorted" ? detailCache.get(code) ?? null : null));
  const [list, setList] = useState<AlbumDto[] | null>(() => (!code && rootCache && rootCache.userId === userId ? rootCache.albums : null));
  const [unsorted, setUnsorted] = useState<number | null>(() => ((!code || code === "_unsorted") && rootCache && rootCache.userId === userId ? rootCache.unsorted : null));
  const [err, setErr] = useState("");
  const [viewMode, setViewMode] = useAlbumViewMode();
  const showManage = can("album.manage");
  const canShare = can("share");
  const [packOpen, setPackOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const headRef = useRef<HTMLDivElement>(null);
  const isUnsorted = code === "_unsorted";
  const pinned = useScrolledPast(headRef, !!code && (isUnsorted || !!detail));

  const load = useCallback(async () => {
    try {
      if (code === "_unsorted") {
        // 「未归类」也是一个相册属性:只取数量用于头部展示(与根相册列表共用同一接口与缓存)
        const r = await api<{ albums: AlbumDto[]; unsorted: number | null }>("/albums?parent=root");
        rootCache = { userId, albums: r.albums, unsorted: r.unsorted };
        setUnsorted(r.unsorted);
      } else if (code) {
        const d = await api<Detail>(`/albums/${code}`);
        detailCache.set(code, d);
        for (const c of d.children) {
          if (!detailCache.has(c.code)) {
            detailCache.set(c.code, {
              ...c,
              breadcrumbs: [...d.breadcrumbs, { code: c.code, name: c.name }],
              children: [],
            });
          }
        }
        setDetail((prev) => keepStable(prev, d));
      } else {
        const r = await api<{ albums: AlbumDto[]; unsorted: number | null }>("/albums?parent=root");
        rootCache = { userId, albums: r.albums, unsorted: r.unsorted };
        for (const a of r.albums) {
          if (!detailCache.has(a.code)) {
            detailCache.set(a.code, { ...a, breadcrumbs: [{ code: a.code, name: a.name }], children: [] });
          }
        }
        setList((prev) => keepStable(prev, r.albums)); // 数据没变就沿用旧引用,memo 卡片不重渲染
        setUnsorted(r.unsorted);
      }
      setErr("");
    } catch (e) {
      setErr((e as Error).message);
    }
  }, [code, userId]);

  useEffect(() => {
    if (loading) return;
    void load();
    const h = () => {
      rootCache = null;
      detailCache.clear();
      void load();
    };
    window.addEventListener("pgs:albums", h);
    return () => window.removeEventListener("pgs:albums", h);
  }, [load, loading, userId]);

  // 静默刷新:Keep-Alive 的相册页从其它标签切回来、或浏览器标签页重新可见时,在后台重新拉取数量(不闪烁、不清空)
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  }, [load]);
  const wasActive = useRef(active);
  useEffect(() => {
    const was = wasActive.current;
    wasActive.current = active;
    if (active && !was && !loading) void loadRef.current();
  }, [active, loading]);
  useEffect(() => {
    if (!active || loading) return;
    const h = () => document.visibilityState === "visible" && void loadRef.current();
    document.addEventListener("visibilitychange", h);
    return () => document.removeEventListener("visibilitychange", h);
  }, [active, loading]);

  if (err) {
    return (
      <div className="panel mx-auto mt-10 max-w-md rounded-3xl p-10 text-center">
        <p className="font-medium">{err}</p>
        <Link href="/albums" onClick={(e) => onAlbumLinkClick(e, "/albums")} className="btn mt-4">返回相册列表</Link>
      </div>
    );
  }

  if (!code) {
    return (
      <div className="px-2">
        {/* 顶部常驻工具条:新建相册在左,显示方式切换在右;滚动时吸附在搜索栏下方 */}
        <div className="subbar glass">
          {showManage ? (
            <button
              className="btn btn-primary !py-1 text-xs"
              onClick={async () => {
                const name = await dlg.prompt({ title: "新建相册", label: "相册名称", placeholder: "例如:旅行", confirmText: "创建", validate: (v) => (v ? (v.length > 80 ? "名称过长(最多 80 字)" : null) : "请输入相册名称") });
                if (!name) return;
                try {
                  await api("/albums", { method: "POST", json: { name, visibility: "private" } });
                  await load();
                } catch (e) {
                  await dlg.alert((e as Error).message, "创建失败");
                }
              }}
            >
              ＋ 新建相册
            </button>
          ) : (
            <span className="muted px-1 text-xs">{list ? `${list.length} 个相册` : ""}</span>
          )}
          <span className="flex-1" />
          <ViewToggle mode={viewMode} onChange={setViewMode} />
        </div>
        {viewMode === "grid" ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6">
            {unsorted !== null && (
              <Link href="/albums/_unsorted" onClick={(e) => onAlbumLinkClick(e, "/albums/_unsorted")} className="tile panel cv-card group block overflow-hidden rounded-2xl">
                <div className="relative flex aspect-[4/3] w-full items-center justify-center overflow-hidden" style={{ background: "linear-gradient(135deg, var(--bg2), color-mix(in srgb, var(--accent) 25%, var(--bg)))" }}>
                  <span className="opacity-60"><Icon name="inbox" size={36} /></span>
                </div>
                <div className="p-3">
                  <div className="truncate font-medium">未归类</div>
                  <div className="muted mt-0.5 text-xs">{unsorted} 项</div>
                </div>
              </Link>
            )}
            {list?.map((a) => <Card key={a.code} a={a} showManage={showManage} />)}
          </div>
        ) : (
          <div className="mx-auto flex max-w-3xl flex-col gap-2">
            {unsorted !== null && <UnsortedRow count={unsorted} />}
            {list?.map((a) => <Row key={a.code} a={a} showManage={showManage} />)}
          </div>
        )}
        {list && list.length === 0 && (
          <div className="panel mx-auto mt-10 max-w-md rounded-3xl p-10 text-center">
            <div className="flex justify-center opacity-60"><Icon name="folder" size={36} /></div>
            <p className="mt-2 font-medium">暂无可见相册</p>
            <p className="muted mt-1 text-sm">{me?.user ? "点击「新建相册」或到设置中挂载服务器目录" : "管理员尚未开放任何相册"}</p>
          </div>
        )}
      </div>
    );
  }

  if (code === "_unsorted") {
    const crumbs = [{ code: "_unsorted", name: "未归类" }];
    const countText = unsorted === null ? "" : `${unsorted} 项`;
    return (
      <div>
        {pinned && (
          <div className="albumbar glass">
            <Crumbs crumbs={crumbs} compact />
            <div className="flex flex-nowrap items-center gap-x-3">
              <h1 className="min-w-0 truncate text-base font-semibold">未归类</h1>
              <span className="muted shrink-0 text-sm">{countText}</span>
            </div>
          </div>
        )}
        <div ref={headRef} className="panel mx-2 mb-3 overflow-hidden rounded-2xl p-3">
          <Crumbs crumbs={crumbs} />
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h1 className="min-w-0 break-all text-xl font-semibold"><Icon name="inbox" size={20} /> 未归类</h1>
            <span className="chip shrink-0">收件箱</span>
            <span className="muted shrink-0 text-sm">{countText}</span>
          </div>
          <p className="muted mt-1 text-xs">未放入任何相册的文件(上传时未选相册、生图默认保存位置等),仅具备「浏览私有相册」权限的账户可见。</p>
        </div>
        <Suspense fallback={null}><Gallery album="_unsorted" active={active} /></Suspense>
      </div>
    );
  }

  if (!detail) return <p className="muted py-10 text-center text-sm">加载中…</p>;

  return (
    <div>
      {pinned && (
        <div className="albumbar glass">
          <Crumbs crumbs={detail.breadcrumbs} compact />
          <AlbumTitleRow detail={detail} showManage={showManage} compact />
        </div>
      )}
      <div ref={headRef} className="panel mx-2 mb-3 overflow-hidden rounded-2xl p-3">
        <Crumbs crumbs={detail.breadcrumbs} />
        <AlbumTitleRow
          detail={detail}
          showManage={showManage}
          actions={
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              {canShare && (
                <button className="btn !px-2.5 !py-1 text-xs" title="生成在线分享链接(随机链接、限时有效,持链接者免登录只读浏览)" aria-label="分享相册" onClick={() => setShareOpen(true)}>
                  <ShareIcon size={15} />
                </button>
              )}
              {canShare && (
                <button className="btn !py-1 text-xs" title="打包该相册(只打包不压缩,可设密码与有效期)" aria-label="打包相册" onClick={() => setPackOpen(true)}>
                  <Icon name="archive" /> 压缩包
                </button>
              )}
              <AlbumActions album={detail} onChanged={load} onDeleted={() => navigateApp(detail.parent ? `/albums/${detail.parent}` : "/albums")} />
            </div>
          }
        />
        {detail.rootPath && <p className="muted mt-1 break-all text-xs"><Icon name="folderOpen" /> {detail.rootPath}</p>}
        {shareOpen && <ShareDialog kind="album" target={detail.code} title={detail.name} onClose={() => setShareOpen(false)} />}
        {packOpen && <PackDialog target={{ mode: "album", code: detail.code, name: detail.name, hasChildren: detail.children.length > 0 }} onClose={() => setPackOpen(false)} />}
        {/* 备注:默认折叠在详情面板最底部,点开可看全文 / 复制 / 编辑;只在完整详情头部出现,不进滚动后的常驻路径栏 */}
        <AlbumNote key={detail.code} code={detail.code} note={detail.description} canEdit={showManage} onSaved={load} />
      </div>

      {detail.children.length > 0 && (
        <div className="mx-2 mb-4">
          <div className="mb-1.5 flex items-center gap-2">
            <span className="muted text-xs">子相册 · {detail.children.length}</span>
            <span className="flex-1" />
            <ViewToggle mode={viewMode} onChange={setViewMode} />
          </div>
          {viewMode === "grid" ? (
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5 xl:grid-cols-7">
              {detail.children.map((a) => <Card key={a.code} a={a} showManage={showManage} />)}
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              {detail.children.map((a) => <Row key={a.code} a={a} showManage={showManage} />)}
            </div>
          )}
        </div>
      )}
      {/* hasSubAlbums 同时看 counts.children:从相册列表点进来时 detail 先是只有 children: [] 的缓存桩,完整详情要等请求返回,否则会在这 2~3 秒里闪过「这个相册还是空的」 */}
      <Suspense fallback={null}>
        <Gallery album={code} active={active} hasSubAlbums={detail.children.length > 0 || detail.counts.children > 0} />
      </Suspense>
    </div>
  );
}
