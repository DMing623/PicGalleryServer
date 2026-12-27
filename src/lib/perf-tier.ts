// SPDX-License-Identifier: MIT
/**
 * 设备性能分级(省电模式 / lite)。
 *
 * 目标:2020 年前后的低配手机、或把网页缩成浏览器小窗/悬浮窗时,界面仍然流畅,且不拖慢手机其它应用。
 *
 *  - PERF_BOOT_SCRIPT:由根布局内联到 <head>,首屏绘制之前同步执行,在 <html> 上写入
 *      data-perf="lite|full"      当前档位(CSS 据此关闭毛玻璃 / 无限动画 / 3D 启动页等,见 globals.css 末尾「省电模式」)
 *      data-perf-why="…"          触发原因(memory / cpu / network / saveData / reduced-motion / mini-window / probe / manual)
 *      data-hidden="1"            页面不可见(后台标签 / 被切走)时存在,CSS 暂停一切动画
 *    并暴露 window.__pgsPerf = { pref, apply, setPref, markProbe }。
 *  - 用户偏好存 localStorage["pgs-perf"]:auto(默认,自动判断)/ lite(强制省电)/ full(强制完整)。
 *  - 自动判断依据:数据流量节省、2G/3G 网络、deviceMemory ≤ 4GB、CPU 核数 ≤ 4、系统「减少动态效果」、
 *    窗口很小(悬浮小窗)、以及启动后实测卡顿(startFrameProbe,结果缓存 7 天)。
 *  - 档位纯客户端决定,不影响服务端、不影响任何接口与数据。
 */
import { useSyncExternalStore } from "react";

export type PerfPref = "auto" | "lite" | "full";

/** 内联脚本(ES5 风格、全部 try/catch,任何环境下失败都只是退回完整档) */
export const PERF_BOOT_SCRIPT = `(function(){try{
var w=window,d=document,h=d.documentElement,P={};
function get(k){try{return w.localStorage.getItem(k)}catch(e){return null}}
function put(k,v){try{if(v==null)w.localStorage.removeItem(k);else w.localStorage.setItem(k,v)}catch(e){}}
P.pref=function(){var v=get('pgs-perf');return v==='lite'||v==='full'?v:'auto'};
P.why=function(){
var n=w.navigator,c=n.connection||{};
if(c.saveData)return 'saveData';
if(/^(slow-2g|2g|3g)$/.test(c.effectiveType||''))return 'network';
if(n.deviceMemory&&n.deviceMemory<=4)return 'memory';
if(n.hardwareConcurrency&&n.hardwareConcurrency<=4)return 'cpu';
try{if(w.matchMedia('(prefers-reduced-motion: reduce)').matches)return 'reduced-motion'}catch(e){}
if(w.innerWidth<=520&&w.innerHeight<=560)return 'mini-window';
var t=+get('pgs-perf-probe');if(t&&Date.now()-t<6048e5)return 'probe';
return ''};
P.apply=function(){
var p=P.pref(),why=p==='lite'?'manual':p==='full'?'':P.why();
var tier=why?'lite':'full',wy=why||(p==='full'?'manual':'');
if(h.dataset.perf===tier&&h.dataset.perfWhy===wy)return;
h.dataset.perf=tier;h.dataset.perfWhy=wy;
try{w.dispatchEvent(new Event('pgs:perf'))}catch(e){}};
P.setPref=function(v){put('pgs-perf',v==='lite'||v==='full'?v:null);P.apply()};
P.markProbe=function(slow){put('pgs-perf-probe',slow?String(Date.now()):null);P.apply()};
w.__pgsPerf=P;P.apply();
var rt=0;w.addEventListener('resize',function(){clearTimeout(rt);rt=setTimeout(P.apply,300)});
function vis(){if(d.hidden)h.dataset.hidden='1';else delete h.dataset.hidden}
d.addEventListener('visibilitychange',vis);vis();
}catch(e){}})();`;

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
