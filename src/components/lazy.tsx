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
import dynamic from "next/dynamic";
import { isLite } from "@/lib/perf-tier";

const Skeleton = () => <div className="panel mx-3 mt-3 h-40 rounded-2xl" aria-hidden />;

export const LazyViewer = dynamic(() => import("./Viewer"), { ssr: false });
export const LazyAlbumPickerDialog = dynamic(() => import("./AlbumPickerDialog"), { ssr: false });
export const LazyPackDialog = dynamic(() => import("./PackDialog"), { ssr: false });
export const LazyUploadDialog = dynamic(() => import("./UploadDialog"), { ssr: false });
export const LazySettingsView = dynamic(() => import("./settings/SettingsView"), { ssr: false, loading: Skeleton });
export const LazyImageStudio = dynamic(() => import("./studio/ImageStudio"), { ssr: false, loading: Skeleton });
export const LazySimilarDialog = dynamic(() => import("./similar/SimilarDialog"), { ssr: false });
export const LazyPromptLibrary = dynamic(() => import("./prompts/PromptLibrary"), { ssr: false, loading: Skeleton });

type Loader = () => Promise<unknown>;
const LOADERS: Record<string, Loader> = {
  viewer: () => import("./Viewer"),
  picker: () => import("./AlbumPickerDialog"),
  upload: () => import("./UploadDialog"),
  settings: () => import("./settings/SettingsView"),
};

/** 空闲时预取;省电档 / 省流量 / 带宽低于 4G 档(下行 ≤ 0.7 Mbps)直接跳过 */
export function preloadIdle(...names: Array<keyof typeof LOADERS>): void {
  if (typeof window === "undefined") return;
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  if (isLite() || conn?.saveData || /^(slow-2g|2g|3g)$/.test(conn?.effectiveType ?? "")) return;
  const run = () => {
    for (const n of names) void LOADERS[n]?.().catch(() => undefined);
  };
  const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number };
  if (w.requestIdleCallback) w.requestIdleCallback(run, { timeout: 5000 });
  else setTimeout(run, 2500);
}
