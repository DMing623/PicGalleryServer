"use client";
// SPDX-License-Identifier: MIT

import Link from "next/link";
import { useRouter } from "next/navigation";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { api } from "@/lib/api";
import { installScrollWatcher } from "@/lib/perf";
import AlbumsView from "./AlbumsView";
import { getSavedScrollY, navigateApp, replaceAppUrl, useApp, useAppLocation } from "./AppProvider";
import { Icon } from "./Icon";
import { KindMenu, SortMenu, type SortState } from "./DockMenus";
import { FavPickerHost } from "./Favorites";
import SimilarHost from "./SimilarHost";
import GalleryHome from "./GalleryHome";
import NoticeBell from "./NoticeBell";
import { PerfDockButton } from "./PerfSwitch";
import { useInstall } from "./Pwa";
import ScopeChip from "./ScopeChip";
import TaskCenter from "./TaskCenter";
import UploadBall from "./UploadBall";
import { LazyImageStudio as ImageStudio, LazyPromptLibrary as PromptLibrary, LazySettingsView as SettingsView, LazyUploadDialog as UploadDialog, preloadIdle } from "./lazy";
import { isLite, startFrameProbe } from "@/lib/perf-tier";

const IS_DEV = process.env.NODE_ENV !== "production";

/**
 * 独立搜索表单:将输入框受控状态隔离在表单内部,
 * 避免每次按键输入时连带重渲染整页 Shell(NoticeBell、main、底部 dock)。
 */
const SearchForm = memo(function SearchForm({
  scope,
  kind,
  order,
  sort,
  urlQuery,
  homeHref,
}: {
  homeHref: string;
  scope: string | null;
  kind: string;
  order: "asc" | "desc";
  sort: "time" | "size";
  urlQuery: string;
}) {
  const [text, setText] = useState(urlQuery);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setText(urlQuery);
  }, [urlQuery]);

  function buildTarget(q: string) {
    const base = scope ? `/albums/${encodeURIComponent(scope)}` : "/";
    const p = new URLSearchParams();
    if (q) p.set("q", q);
    if (kind) p.set("kind", kind);
    if (sort === "size") p.set("sort", "size");
    if (order === "asc") p.set("order", "asc");
    const s = p.toString();
    return s ? `${base}?${s}` : base;
  }

  function search(e: React.FormEvent) {
    e.preventDefault();
    navigateApp(buildTarget(text.trim()));
  }

  function clearSearch() {
    setText("");
    if (urlQuery) {
      navigateApp(buildTarget(""));
    } else {
      inputRef.current?.focus();
    }
  }

  const hasText = text.length > 0 || urlQuery.length > 0;

  return (
    <form noValidate onSubmit={search} className="flex min-w-0 flex-1 items-center gap-1.5">
      <div className="relative flex min-w-0 flex-1 items-center">
        <input
          ref={inputRef}
          className={`field compact-field min-w-0 flex-1 ${hasText ? "!pr-7" : ""}`}
          type="text"
          enterKeyHint="search"
          placeholder={scope ? "本相册内搜索…" : "搜索 文件名/备注/相机/提示词"}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        {hasText && (
          <button type="button" className="search-clear" aria-label="清空搜索词" title="清空搜索词" onClick={clearSearch}>
            <Icon name="x" size={12} strokeWidth={2.2} />
          </button>
        )}
      </div>
      <ScopeChip scope={scope} homeHref={homeHref} />
      <button type="submit" className="dbtn shrink-0" aria-label="搜索" title="搜索">
        <Icon name="search" size={15} />
      </button>
    </form>
  );
});

/** 相册浏览页:向下滚动后在右侧显示「一键回到顶部」双箭头按钮 */
function ScrollTopButton() {
  const [show, setShow] = useState(false);
  useEffect(() => {
    let raf = 0;
    const update = () => {
      raf = 0;
      const next = window.scrollY > 480;
      setShow((prev) => (prev === next ? prev : next));
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, []);
  return (
    <button
      type="button"
      className={`scrolltop glass ${show ? "show" : ""}`}
      aria-label="回到顶部"
      title="回到顶部"
      tabIndex={show ? 0 : -1}
      onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })}
    >
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="M6 11l6-6 6 6" />
        <path d="M6 19l6-6 6 6" />
      </svg>
    </button>
  );
}

const useIsoLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

/**
 * 应用外壳:
 *  - 顶部:仅一条搜索栏(相册页内自动限定为当前相册)
 *  - 底部:紧凑的毛玻璃工具栏(导航 / 类型筛选 / 排序 / 账户);上传是右下角常驻的「+」悬浮球,开发模式下紧靠左下角 Next 悬浮球
 *  - 主体:图库 / 相册 / 设置三大主视图常驻保活(Keep-Alive),点击底栏零网络等待、同帧切换
 */
export default function Shell({ children }: { children: ReactNode }) {
  const { me, loading: appLoading, can, reload } = useApp();
  const { pathname, search } = useAppLocation();
  const router = useRouter();
  const install = useInstall();
  const sp = useMemo(() => new URLSearchParams(search), [search]);

  const albumMatch = /^\/albums\/([^/]+)/.exec(pathname);
  const scope = albumMatch ? decodeURIComponent(albumMatch[1]) : null;
  const isHome = pathname === "/";
  const isAlbumsRoot = pathname === "/albums";
  const isSettings = pathname.startsWith("/settings");
  const isStudio = pathname === "/studio";
  const isPrompts = pathname === "/prompts";
  const isGallery = isHome || !!scope;

  const [upload, setUpload] = useState(false);
  // 滚动期间暂停无限动画、推迟后台轮询的 setState,让滚动只剩合成器工作(见 lib/perf.ts 与 globals.css)
  useEffect(() => installScrollWatcher(), []);
  // 启动实测卡顿程度:明显卡顿的设备下次起自动进入省电档(见 lib/perf-tier.ts)
  useEffect(() => startFrameProbe(), []);
  /** 已挂载的主标签页:SSR 与首屏水合仅挂载当前页,水合完成后空闲预热其余标签页并常驻保活 */
  const [mounted, setMounted] = useState<{ home: boolean; albums: boolean; settings: boolean }>({
    home: false,
    albums: false,
    settings: false,
  });

  const canImagegen = can("imagegen");
  // 任何登录账户都有「站点管理 → 其他设置」(登录设备 / 通知偏好),所以底栏都显示「设置」
  const canSettings = !!me?.user || ["settings", "album.manage", "notice.publish", "media.delete", "keys", "users", "perms", "status", "share", "imagegen"].some((p) => can(p));

  useEffect(() => {
    setMounted((prev) => {
      const next = {
        home: prev.home || isHome,
        albums: prev.albums || isAlbumsRoot,
        settings: prev.settings || isSettings,
      };
      return next.home === prev.home && next.albums === prev.albums && next.settings === prev.settings ? prev : next;
    });
  }, [isHome, isAlbumsRoot, isSettings]);

  // 首屏就绪后在浏览器空闲帧后台预挂载其余底栏标签页,首次点击即可同帧秒开
  useEffect(() => {
    if (appLoading) return;
    // 所有性能档位都预挂载(切换行为一致,不出现空白占位);省电档只是推迟更久,避开首屏主线程高峰
    const t = setTimeout(
      () => {
        setMounted((prev) => {
          const next = { home: true, albums: true, settings: prev.settings || canSettings };
          return next.home === prev.home && next.albums === prev.albums && next.settings === prev.settings ? prev : next;
        });
      },
      isLite() ? 1500 : 150,
    );
    // 查看器 / 选择相册 / 上传弹窗 / 设置页等代码在空闲时预取(仅慢网络与省流量时跳过)
    preloadIdle("viewer", "picker", "upload", ...(canSettings ? (["settings"] as const) : []), ...(canImagegen ? (["studio", "prompts"] as const) : []));
    return () => clearTimeout(t);
  }, [appLoading, canSettings, canImagegen]);

  // 切换主视图时在浏览器绘制前同步恢复目标页的滚动位置
  useIsoLayoutEffect(() => {
    window.scrollTo(0, getSavedScrollY(pathname));
  }, [pathname]);

  // 同一路径下搜索 / 类型筛选 / 排序 / 清空筛选只改 query:列表会重置到第一页,滚动位置也要回到顶部,否则停在旧的滚动高度
  const lastLoc = useRef({ pathname, search });
  useIsoLayoutEffect(() => {
    const p = lastLoc.current;
    lastLoc.current = { pathname, search };
    if (p.pathname === pathname && p.search !== search) window.scrollTo(0, 0);
  }, [pathname, search]);

  const urlQuery = sp.get("q") ?? "";
  const kind = sp.get("kind") ?? "";
  const order: "asc" | "desc" = sp.get("order") === "asc" ? "asc" : "desc";
  const sort: "time" | "size" = sp.get("sort") === "size" ? "size" : "time";

  /** 一次改多个 URL 参数(空串 = 删除);类型筛选与排序是 AND 关系,各自独立写入 URL */
  function setParams(patch: Record<string, string>) {
    const p = new URLSearchParams(search);
    for (const [k, v] of Object.entries(patch)) {
      if (v) p.set(k, v);
      else p.delete(k);
    }
    const s = p.toString();
    replaceAppUrl(s ? `${pathname}?${s}` : pathname);
  }
  const pickSort = (v: SortState) => setParams({ sort: v.sort === "size" ? "size" : "", order: v.order === "asc" ? "asc" : "" });

  async function logout() {
    await api("/auth/logout", { method: "POST" });
    await reload();
    navigateApp("/");
    router.refresh();
  }

  function onNavClick(e: React.MouseEvent<HTMLAnchorElement>, href: string) {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    if (pathname === href) {
      if (href === "/" && (urlQuery || kind || order !== "desc" || sort !== "time")) {
        navigateApp("/");
      } else if (window.scrollY > 0) {
        window.scrollTo({ top: 0, behavior: "smooth" });
      }
      return;
    }
    navigateApp(href);
  }

  const nav = [
    { href: "/", label: "图库", icon: <Icon name="image" size={15} /> },
    { href: "/albums", label: "相册", icon: <Icon name="folder" size={15} /> },
    ...(canSettings ? [{ href: "/settings", label: "设置", icon: <Icon name="settings" size={15} /> }] : []),
  ];
  // 生图工作台 / Prompt 记录是从「设置 → 其他」进入的子页,底栏仍高亮「设置」
  const activeIndex = nav.findIndex((n) => (n.href === "/" ? pathname === "/" : pathname.startsWith(n.href) || (n.href === "/settings" && (isStudio || isPrompts))));

  const showHome = isHome || mounted.home;
  const showAlbums = isAlbumsRoot || mounted.albums;
  const showSettings = isSettings || mounted.settings;
  // 生图工作台:打开过一次后常驻保活(表单与任务列表切页不丢),不做预挂载
  const [studioSeen, setStudioSeen] = useState(false);
  if (isStudio && !studioSeen) setStudioSeen(true);
  // Prompt 记录同样:打开过一次后保活(展开状态与筛选条件切页不丢)
  const [promptsSeen, setPromptsSeen] = useState(false);
  if (isPrompts && !promptsSeen) setPromptsSeen(true);

  return (
    <div className="min-h-screen">
      <div className="topbar glass">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={me?.site.iconUrl ?? "/api/v1/branding/icon"} alt="" className="h-6 w-6 shrink-0 rounded-md" />
        <NoticeBell />
        <SearchForm scope={scope} kind={kind} order={order} sort={sort} urlQuery={urlQuery} homeHref={isAlbumsRoot ? "/albums" : "/"} />
      </div>

      <main className="pb-[calc(env(safe-area-inset-bottom,0px)+72px)] pt-[calc(env(safe-area-inset-top,0px)+1mm+36px+1mm)]" style={{ paddingInline: 0 }}>
        {showHome && (
          <div hidden={!isHome}>
            <GalleryHome active={isHome} />
          </div>
        )}
        {showAlbums && (
          <div hidden={!isAlbumsRoot}>
            <AlbumsView active={isAlbumsRoot} />
          </div>
        )}
        {scope && (
          <div>
            <AlbumsView key={scope} code={scope} active />
          </div>
        )}
        {showSettings && (
          <div hidden={!isSettings}>
            <SettingsView active={isSettings} />
          </div>
        )}
        {(isStudio || studioSeen) && (
          <div hidden={!isStudio}>
            <ImageStudio active={isStudio} />
          </div>
        )}
        {(isPrompts || promptsSeen) && (
          <div hidden={!isPrompts}>
            <PromptLibrary active={isPrompts} />
          </div>
        )}
        {children}
      </main>

      <nav className={`dock glass ${IS_DEV ? "dev" : ""}`} aria-label="底部工具栏">
        <div className="dtabs" style={{ "--n": nav.length } as CSSProperties}>
          <span className="dtabs-pill" aria-hidden style={{ transform: `translateX(${Math.max(0, activeIndex) * 100}%)`, opacity: activeIndex < 0 ? 0 : 1 }} />
          {nav.map((n, i) => (
            <Link key={n.href} href={n.href} prefetch draggable={false} aria-current={i === activeIndex ? "page" : undefined} onClick={(e) => onNavClick(e, n.href)} className="dtab">
              <span className="inline-flex items-center" aria-hidden>{n.icon}</span>
              <span>{n.label}</span>
            </Link>
          ))}
        </div>
        {isGallery && (
          <>
            <span className="dsep" />
            <KindMenu kind={kind} onPick={(v) => setParams({ kind: v })} />
            <SortMenu value={{ sort, order }} onPick={pickSort} />
          </>
        )}
        <span className="flex-1" />
        <PerfDockButton />
        {install.can && <button className="dbtn" onClick={() => void install.install()}>⤓ 安装</button>}
        {me?.user ? (
          <>
            <span className="muted hidden px-1 text-[11px] md:inline">{me.user.username}</span>
            <button className="dbtn" onClick={logout}>退出</button>
          </>
        ) : (
          <Link href="/login" prefetch className="dbtn">登录</Link>
        )}
      </nav>

      {(scope || isHome) && <ScrollTopButton key={scope ?? "home"} />}

      {/* 上传:右下角常驻「+」悬浮球(设置页的吸附保存条在同一位置,故该页不显示) */}
      {can("upload") && !isSettings && !isStudio && !isPrompts && <UploadBall onClick={() => setUpload(true)} />}

      {upload && <UploadDialog defaultAlbum={scope} onClose={() => setUpload(false)} />}

      <TaskCenter />

      {me?.user && <FavPickerHost />}

      <SimilarHost />
    </div>
  );
}
