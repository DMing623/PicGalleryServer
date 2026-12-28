// SPDX-License-Identifier: MIT
/**
 * 设备性能分级:首屏内联脚本(服务端安全,不含任何 React / 浏览器 API,供根布局引用;客户端逻辑见 perf-tier.ts)。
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

/** 网络状态(Network Information API 的子集) */
export interface ConnLike {
  saveData?: boolean;
  effectiveType?: string;
  /** 估算下行带宽 Mbps(0 / 缺失 = 未知) */
  downlink?: number;
  /** 估算往返延迟 ms(0 / 缺失 = 未知) */
  rtt?: number;
}

/**
 * 网络「低于 4G 档」的统一判定(与下面内联脚本的 `P.slow` 同一规则,改一处必须改两处):
 * effectiveType 为 slow-2g / 2g / 3g,或下行 ≤ 0.7 Mbps,或 RTT ≥ 270 ms。数值缺失 / 为 0 视为未知,不算慢。
 * 不含 saveData(它是用户显式意愿,调用方单独判断,见 `isConstrainedConn`)。
 */
export function isSlowConn(c?: ConnLike | null): boolean {
  if (!c) return false;
  if (/^(slow-2g|2g|3g)$/.test(c.effectiveType ?? "")) return true;
  if (c.downlink && c.downlink > 0 && c.downlink <= 0.7) return true;
  return !!(c.rtt && c.rtt > 0 && c.rtt >= 270);
}

/** 省流量(saveData)或低带宽网络:预取 / 预加载 / 邻图预热等「可有可无」的流量一律跳过 */
export function isConstrainedConn(c?: ConnLike | null): boolean {
  return !!c && (!!c.saveData || isSlowConn(c));
}

/** 内联脚本(ES5 风格、全部 try/catch,任何环境下失败都只是退回完整档) */
export const PERF_BOOT_SCRIPT = `(function(){try{
var w=window,d=document,h=d.documentElement,P={};
function get(k){try{return w.localStorage.getItem(k)}catch(e){return null}}
function put(k,v){try{if(v==null)w.localStorage.removeItem(k);else w.localStorage.setItem(k,v)}catch(e){}}
P.pref=function(){var v=get('pgs-perf');return v==='lite'||v==='full'?v:'auto'};
P.slow=function(c){c=c||{};return /^(slow-2g|2g|3g)$/.test(c.effectiveType||'')||(c.downlink>0&&c.downlink<=0.7)||(c.rtt>0&&c.rtt>=270)};
P.why=function(){
var n=w.navigator,c=n.connection||{};
if(c.saveData)return 'saveData';
if(P.slow(c))return 'network';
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
try{if(w.sessionStorage.getItem('pgs-splash')==='1')h.dataset.splashSeen='1'}catch(e){}
var rt=0;w.addEventListener('resize',function(){clearTimeout(rt);rt=setTimeout(P.apply,300)});
function vis(){if(d.hidden)h.dataset.hidden='1';else delete h.dataset.hidden}
d.addEventListener('visibilitychange',vis);vis();
}catch(e){}})();`;
