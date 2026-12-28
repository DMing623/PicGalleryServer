"use client";
// SPDX-License-Identifier: MIT

import { usePathname, useSearchParams } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { api } from "@/lib/api";
import { manifestHref } from "@/lib/site-sig";

export interface SiteInfo {
  siteName: string;
  theme: { preset: string; mode: "light" | "dark" | "auto"; accent: string; background: string };
  splash: { enabled: boolean; mode: "builtin" | "url"; url: string; durationMs: number; title: string; subtitle?: string };
  iconUrl: string;
  guestBrowse: boolean;
  /** 站点时区(IANA),通知时间按它换算 */
  timezone: string;
}

export interface Me {
  user: { id: string; username: string; role: string } | null;
  perms: string[];
  site: SiteInfo;
  features: { thumbConcurrency: number; uploadChunkMb?: number };
  /** 未读通知数(铃铛红点) */
  unread: number;
}

interface Ctx {
  me: Me | null;
  loading: boolean;
  can: (perm: string) => boolean;
  reload: () => Promise<void>;
}

const AppCtx = createContext<Ctx>({ me: null, loading: true, can: () => false, reload: async () => undefined });

export function AppProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);

  const reload = useCallback(async () => {
    try {
      setMe(await api<Me>("/auth/me"));
    } catch {
      // 服务重启 / 网络抖动时不要让 Promise 未捕获(会刷屏 unhandledRejection)
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  // 站点名 / 图标一改,立即同步到标签页标题、PWA 清单链接与 iOS 主屏标题(无需刷新页面)
  const siteName = me?.site.siteName;
  const iconUrl = me?.site.iconUrl;
  useEffect(() => {
    if (!siteName) return;
    const ver = /[?&]v=(\d+)/.exec(iconUrl ?? "")?.[1] ?? "0";
    document.title = siteName;
    const setMeta = (name: string) => {
      let m = document.head.querySelector<HTMLMetaElement>(`meta[name="${name}"]`);
      if (!m) {
        m = document.createElement("meta");
        m.name = name;
        document.head.appendChild(m);
      }
      if (m.content !== siteName) m.content = siteName;
    };
    setMeta("application-name");
    setMeta("apple-mobile-web-app-title");
    const href = manifestHref(siteName, ver);
    const link = document.head.querySelector<HTMLLinkElement>('link[rel="manifest"]');
    if (link && link.getAttribute("href") !== href) link.setAttribute("href", href);
  }, [siteName, iconUrl]);

  const value = useMemo<Ctx>(() => ({ me, loading, reload, can: (p) => !!me?.perms.includes(p) }), [me, loading, reload]);
  return <AppCtx.Provider value={value}>{children}</AppCtx.Provider>;
}

export const useApp = () => useContext(AppCtx);

/* ============ 零延迟客户端路由与滚动记忆(供 Shell / Gallery / AlbumsView 共用) ============ */

export interface AppLocation {
  pathname: string;
  search: string;
}

/*
 * 客户端位置是一个单一的外部 store(useSyncExternalStore),所有组件在同一帧读到同一个值。
 * Next 的 usePathname / useSearchParams 是过渡更新,会晚于本地导航到达;如果照单全收,
 * 快速点击底栏时旧路由的「回声」会把界面拉回上一页,表现为两个按钮之间来回闪烁。
 * 因此自己发起的导航记入 pendingEchoes,对应的回声直接忽略;只有真正来自 Next 的导航
 * (router.push / <Link>)才采纳。
 */
let clientLoc: AppLocation | null = null;
const locListeners = new Set<() => void>();
const scrollMemory = new Map<string, number>();
let pendingEchoes: string[] = [];
let lastNextKey = "";

const locKey = (pathname: string, search: string) => `${pathname}?${new URLSearchParams(search).toString()}`;

function setClientLoc(pathname: string, search: string) {
  if (clientLoc && clientLoc.pathname === pathname && clientLoc.search === search) return;
  clientLoc = { pathname, search };
  for (const fn of locListeners) fn();
}

function readWindowLoc() {
  setClientLoc(window.location.pathname || "/", window.location.search.replace(/^\?/, ""));
}

function onPopState() {
  pendingEchoes = [];
  readWindowLoc();
}

function subscribeLoc(fn: () => void) {
  if (!locListeners.size) window.addEventListener("popstate", onPopState);
  locListeners.add(fn);
  return () => {
    locListeners.delete(fn);
    if (locListeners.size) return;
    window.removeEventListener("popstate", onPopState);
    // 外壳卸载(登录页等):丢弃缓存,重新挂载时以地址栏为准
    clientLoc = null;
    pendingEchoes = [];
    lastNextKey = "";
  };
}

/** Next 路由状态变化时调用(多个组件重复调用是幂等的) */
function syncFromNext(pathname: string, search: string) {
  const key = locKey(pathname, search);
  if (key === lastNextKey && clientLoc) return;
  lastNextKey = key;
  // 与地址栏一致的一定是最新状态(含回声合并后又真正导航到同一页),直接采纳
  const i = key === locKey(window.location.pathname, window.location.search) ? -1 : pendingEchoes.indexOf(key);
  if (i >= 0) {
    pendingEchoes.splice(0, i + 1);
    return;
  }
  pendingEchoes = [];
  readWindowLoc();
}

export function getSavedScrollY(pathname: string): number {
  return scrollMemory.get(pathname) ?? 0;
}

function go(href: string, mode: "push" | "replace") {
  if (typeof window === "undefined") return;
  const u = new URL(href, window.location.origin);
  const nextSearch = u.search.replace(/^\?/, "");
  const curPath = clientLoc?.pathname ?? window.location.pathname;
  const curSearch = clientLoc?.search ?? window.location.search.replace(/^\?/, "");
  if (u.pathname === curPath && nextSearch === curSearch) {
    // 同页只改 hash(如已在 /settings 时跳 /settings#other):写入历史并通知监听者(pushState 不会触发 hashchange)
    if (u.hash !== window.location.hash) {
      window.history[mode === "push" ? "pushState" : "replaceState"](null, "", u.pathname + u.search + u.hash);
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    }
    return;
  }
  if (mode === "push") scrollMemory.set(curPath, window.scrollY);
  pendingEchoes.push(locKey(u.pathname, nextSearch));
  if (pendingEchoes.length > 20) pendingEchoes.shift();
  window.history[mode === "push" ? "pushState" : "replaceState"](null, "", u.pathname + u.search + u.hash);
  setClientLoc(u.pathname, nextSearch);
}

/**
 * 同步切换应用内路由:
 * 直接在离散点击事件(SyncLane)中更新客户端路径并写入 History,
 * 避免 Next.js force-dynamic 布局下每次切换都发起服务端 _rsc 请求与 startTransition 挂起。
 */
export function navigateApp(href: string) {
  go(href, "push");
}

/**
 * 同步替换当前 URL 查询参数(如切换全部/图片/视频、排序方向):
 * 零网络往返,按钮文案与列表筛选在同一帧立即响应。
 */
export function replaceAppUrl(href: string) {
  go(href, "replace");
}

const getLoc = () => clientLoc;
const getServerLoc = () => null;

export function useAppLocation(): AppLocation {
  const nextPathname = usePathname();
  const nextSearch = useSearchParams().toString();
  const loc = useSyncExternalStore(subscribeLoc, getLoc, getServerLoc);

  useEffect(() => {
    syncFromNext(nextPathname, nextSearch);
  }, [nextPathname, nextSearch]);

  return loc ?? { pathname: nextPathname, search: nextSearch };
}
