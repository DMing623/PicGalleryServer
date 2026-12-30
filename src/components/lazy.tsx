"use client";
// SPDX-License-Identifier: MIT

/**
 * 按需加载(code splitting):借鉴 Astro「岛屿 / 按需水合」的思路——首屏只下载并解析图库本身,
 * 弹窗、详情查看器、设置页、生图工作台、Prompt 记录这些「点了才用」的大块代码拆成独立 chunk,
 * 低配手机的首屏 JS 解析量因此大幅下降。
 *
 *  - 全部 ssr:false:它们只在用户交互后出现,服务端无需输出。
 *  - preloadIdle():首屏稳定后在浏览器空闲时预取(只下载、不执行渲染),点开时几乎无等待;
 *    省电档 / 省流量 / 慢网络下不预取,真正点击时再加载。
 */
import { isConstrainedConn, type ConnLike } from "@/lib/perf-boot";
import dynamic from "next/dynamic";
import { useEffect, useState } from "react";
import { isLite } from "@/lib/perf-tier";

/**
 * 路由级视图的加载占位:前 400ms 什么都不画(代码已预取时只需一个微任务,画占位框会「闪一下」),
 * 确实慢时才显示与全站一致的「加载中…」。所有性能档位行为相同。
 */
function ViewLoading() {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSlow(true), 400);
    return () => clearTimeout(t);
  }, []);
  return (
    <div className="min-h-[40vh]" aria-busy="true">
      {slow && <p className="muted py-10 text-center text-sm">加载中…</p>}
    </div>
  );
}

export const LazyViewer = dynamic(() => import("./Viewer"), { ssr: false });
export const LazyAlbumPickerDialog = dynamic(() => import("./AlbumPickerDialog"), { ssr: false });
export const LazyPackDialog = dynamic(() => import("./PackDialog"), { ssr: false });
export const LazyUploadDialog = dynamic(() => import("./UploadDialog"), { ssr: false });
export const LazySettingsView = dynamic(() => import("./settings/SettingsView"), { ssr: false, loading: ViewLoading });
export const LazyImageStudio = dynamic(() => import("./studio/ImageStudio"), { ssr: false, loading: ViewLoading });
export const LazySimilarDialog = dynamic(() => import("./similar/SimilarDialog"), { ssr: false });
export const LazyPromptLibrary = dynamic(() => import("./prompts/PromptLibrary"), { ssr: false, loading: ViewLoading });

type Loader = () => Promise<unknown>;
const LOADERS: Record<string, Loader> = {
  viewer: () => import("./Viewer"),
  picker: () => import("./AlbumPickerDialog"),
  upload: () => import("./UploadDialog"),
  settings: () => import("./settings/SettingsView"),
  studio: () => import("./studio/ImageStudio"),
  prompts: () => import("./prompts/PromptLibrary"),
};

/**
 * 空闲时预取代码块(只下载解析,不渲染)。省电档也照常预取(否则首次点开设置 / 详情会出现空白等待,与完整档行为不一致),
 * 只是等待更久、逐个加载以避开首屏;省流量 / 慢网络(下行 ≤ 0.7 Mbps 等)仍跳过。
 */
export function preloadIdle(...names: Array<keyof typeof LOADERS>): void {
  if (typeof window === "undefined") return;
  const conn = (navigator as Navigator & { connection?: ConnLike }).connection;
  if (isConstrainedConn(conn)) return;
  const lite = isLite();
  const run = () => {
    if (!lite) {
      for (const n of names) void LOADERS[n]?.().catch(() => undefined);
      return;
    }
    // 省电档:串行加载,一个解析完再取下一个,避免集中占用主线程
    void names.reduce<Promise<unknown>>((p, n) => p.then(() => LOADERS[n]?.()).catch(() => undefined), Promise.resolve());
  };
  const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number };
  if (w.requestIdleCallback) w.requestIdleCallback(run, { timeout: lite ? 8000 : 5000 });
  else setTimeout(run, 2500);
}
