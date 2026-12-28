// SPDX-License-Identifier: MIT
/**
 * 设备性能分级(省电模式 / lite)。
 *
 * 目标:2020 年前后的低配手机、或把网页缩成浏览器小窗/悬浮窗时,界面仍然流畅,且不拖慢手机其它应用。
 *
 *  - PERF_BOOT_SCRIPT:由根布局内联到 <head>,首屏绘制之前同步执行,在 <html> 上写入
 *      data-perf="lite|full"      当前档位(CSS 据此关闭毛玻璃 / 无限动画 / 3D 启动页等,见 globals.css 末尾「省电模式」)
 *      data-perf-why="…"          触发原因(memory / cpu / network / saveData / reduced-motion / mini-window / probe / manual)
 *      data-splash-seen="1"       本标签页会话已看过启动页:CSS 直接隐藏服务端输出的启动页标记,不等水合
 *      data-hidden="1"            页面不可见(后台标签 / 被切走)时存在,CSS 暂停一切动画
 *    并暴露 window.__pgsPerf = { pref, apply, setPref, markProbe }。
 *  - 用户偏好存 localStorage["pgs-perf"]:auto(默认,自动判断)/ lite(强制省电)/ full(强制完整)。
 *  - 自动判断依据:数据流量节省、网络带宽低于 4G 档(effectiveType 为 3g 及以下:下行 ≤ 0.7 Mbps 或 RTT ≥ 270 ms)、deviceMemory ≤ 4GB、CPU 核数 ≤ 4、系统「减少动态效果」、
 *    窗口很小(悬浮小窗)、以及启动后实测卡顿(startFrameProbe,结果缓存 7 天)。
 *  - 档位纯客户端决定,不影响服务端、不影响任何接口与数据。
 */
import { useSyncExternalStore } from "react";

export type PerfPref = "auto" | "lite" | "full";

interface PerfApi {
  pref(): PerfPref;
  why(): string;
  apply(): void;
  setPref(v: PerfPref): void;
  markProbe(slow: boolean): void;
}
const api = (): PerfApi | undefined => (typeof window === "undefined" ? undefined : (window as unknown as { __pgsPerf?: PerfApi }).__pgsPerf);

/** 当前是否处于省电档(服务端渲染时恒为 false) */
export function isLite(): boolean {
  return typeof document !== "undefined" && document.documentElement.dataset.perf === "lite";
}

export function getPerfPref(): PerfPref {
  return api()?.pref() ?? "auto";
}

export function setPerfPref(v: PerfPref): void {
  api()?.setPref(v);
}

function subscribe(cb: () => void): () => void {
  window.addEventListener("pgs:perf", cb);
  return () => window.removeEventListener("pgs:perf", cb);
}
const snapshot = () => `${document.documentElement.dataset.perf ?? "full"}|${document.documentElement.dataset.perfWhy ?? ""}|${getPerfPref()}`;

/** 订阅当前档位:{ tier, why, pref } */
export function usePerfTier(): { tier: "lite" | "full"; why: string; pref: PerfPref } {
  const s = useSyncExternalStore(subscribe, snapshot, () => "full||auto");
  const [tier, why, pref] = s.split("|");
  return { tier: tier === "lite" ? "lite" : "full", why, pref: pref as PerfPref };
}

let probed = false;
/**
 * 启动实测:外壳挂载后观察 6 秒的长任务总阻塞时间与帧间隔中位数。
 * 明显卡顿 → 记入 localStorage 7 天,下次起自动进入省电档;表现良好且之前因实测进入省电档 → 解除。
 * 仅 pref=auto 时生效;页面在观察期内被切到后台则作废。
 */
export function startFrameProbe(): void {
  if (probed || typeof window === "undefined") return;
  probed = true;
  const p = api();
  if (!p || p.pref() !== "auto") return;
  const alreadyLiteByHardware = isLite() && p.why() !== "probe";
  if (alreadyLiteByHardware) return;
  let tbt = 0;
  let po: PerformanceObserver | null = null;
  try {
    po = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) tbt += Math.max(0, e.duration - 50);
    });
    po.observe({ type: "longtask", buffered: true });
  } catch {
    /* 浏览器不支持 longtask:仅用帧间隔 */
  }
  const deltas: number[] = [];
  let last = 0;
  let spoiled = false;
  const t0 = performance.now();
  const onVis = () => {
    if (document.hidden) spoiled = true;
  };
  document.addEventListener("visibilitychange", onVis);
  const frame = (now: number) => {
    if (last) deltas.push(now - last);
    last = now;
    if (now - t0 < 6000 && !spoiled) requestAnimationFrame(frame);
    else finish();
  };
  const finish = () => {
    document.removeEventListener("visibilitychange", onVis);
    po?.disconnect();
    if (spoiled || deltas.length < 20) return;
    const sorted = deltas.slice(3).sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)] ?? 16;
    if (tbt > 1500 || median > 30) p.markProbe(true);
    else if (tbt < 500 && median < 20) p.markProbe(false);
  };
  requestAnimationFrame(frame);
}
