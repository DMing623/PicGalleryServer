// SPDX-License-Identifier: MIT
/**
 * 滚动流畅度工具(仅浏览器端使用)。
 *
 * 目标:手指 / 滚轮滚动期间主线程与合成线程只做滚动本身,不被「定时轮询 → setState → 整页重渲染」或无限动画打断。
 *  - installScrollWatcher():在 window 上以 capture + passive 监听所有滚动(含弹窗内部容器),
 *    滚动开始时给 <html> 设置 data-scrolling,停止 160ms 后移除。CSS 据此暂停无限动画(见 globals.css)。
 *  - deferWhileScrolling(fn):包装轮询回调;滚动中不执行,滚动结束后补跑一次(去重),轮询不会丢。
 *  - keepStable(prev, next, eq?):数据没变就返回旧引用(数组逐项复用),避免轮询返回相同数据时整列表重渲染;
 *    默认用递归结构比较(不做 JSON 序列化,无临时字符串分配),热点列表可传入显式字段比较函数。
 */

import { isLite } from "./perf-tier";

const END_DELAY_MS = 160;
let installed = false;
let scrolling = false;
let timer: ReturnType<typeof setTimeout> | null = null;
const afterQueue = new Set<() => void>();

export function isScrolling(): boolean {
  return scrolling;
}

function endScroll() {
  timer = null;
  scrolling = false;
  delete document.documentElement.dataset.scrolling;
  const fns = [...afterQueue];
  afterQueue.clear();
  for (const fn of fns) {
    try {
      fn();
    } catch {
      /* 补跑失败不影响其它回调 */
    }
  }
}

/** 幂等:整个应用只装一次 */
export function installScrollWatcher(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  window.addEventListener(
    "scroll",
    () => {
      if (!scrolling) {
        scrolling = true;
        document.documentElement.dataset.scrolling = "1";
      }
      if (timer) clearTimeout(timer);
      timer = setTimeout(endScroll, END_DELAY_MS);
    },
    { passive: true, capture: true },
  );
}

/** 滚动中不执行 fn,滚动结束后补跑一次;同一个 fn 在一次滚动期间只会补跑一次(补跑时返回值被忽略) */
export function deferWhileScrolling<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R | undefined {
  const pending = () => fn(...(lastArgs as A));
  let lastArgs: unknown[] = [];
  return (...args: A) => {
    if (!scrolling) return fn(...args);
    lastArgs = args;
    afterQueue.add(pending);
    return undefined;
  };
}

/** 递归结构比较(JSON 语义:忽略值为 undefined 的键),不分配临时字符串 */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  const aa = Array.isArray(a);
  if (aa !== Array.isArray(b)) return false;
  if (aa) {
    const x = a as unknown[];
    const y = b as unknown[];
    if (x.length !== y.length) return false;
    for (let i = 0; i < x.length; i++) if (!deepEqual(x[i], y[i])) return false;
    return true;
  }
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  let n = 0;
  for (const k in x) {
    if (x[k] === undefined) continue;
    n++;
    if (!deepEqual(x[k], y[k])) return false;
  }
  let m = 0;
  for (const k in y) if (y[k] !== undefined) m++;
  return n === m;
}

/** 内容相同则返回旧引用;数组按下标逐项复用未变化的元素(配合 memo 的卡片 / 行不会重渲染) */
export function keepStable<T>(prev: T, next: T, eq: (a: unknown, b: unknown) => boolean = deepEqual): T {
  if (Array.isArray(prev) && Array.isArray(next)) {
    let allSame = prev.length === next.length;
    const merged = next.map((item, i) => {
      if (i < prev.length && eq(prev[i], item)) return prev[i];
      allSame = false;
      return item;
    });
    return (allSame ? prev : merged) as T;
  }
  return eq(prev, next) ? prev : next;
}

/**
 * 「只在页面可见时才跑」的定时器,替代后台轮询里的 setInterval:
 *  - 页面不可见(切到后台 / 小窗被盖住 / 锁屏)时完全停表,不唤醒 CPU;重新可见时立刻补跑一次再继续
 *    (业务组件不要再自己监听 visibilitychange 重复加载);
 *  - 省电档下周期自动翻倍;
 *  - 用 setTimeout 链而不是 setInterval;回调返回 Promise 时等它结束(最多 30 秒)后才排下一轮,
 *    慢接口不会并发重叠、响应也不会乱序。
 * 返回句柄,用 clearVisibleInterval 取消。
 */
const vTimers = new Map<number, () => void>();
let vSeq = 0;
const V_MAX_WAIT_MS = 30_000;
export function visibleInterval(fn: () => unknown, ms: number): number {
  const id = ++vSeq;
  let t: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let busy = false;
  const arm = () => {
    if (stopped || t !== null) return;
    t = setTimeout(run, isLite() ? ms * 2 : ms);
  };
  const run = () => {
    t = null;
    if (stopped || busy || document.hidden) return; // 暂停,等 visibilitychange 唤醒
    let r: unknown;
    try {
      r = fn();
    } catch {
      /* 单次失败不影响后续 */
    }
    if (r && typeof (r as Promise<unknown>).then === "function") {
      busy = true;
      let done = false;
      const fin = () => {
        if (done) return;
        done = true;
        busy = false;
        arm();
      };
      const guard = setTimeout(fin, V_MAX_WAIT_MS);
      (r as Promise<unknown>).then(
        () => (clearTimeout(guard), fin()),
        () => (clearTimeout(guard), fin()),
      );
      return;
    }
    arm();
  };
  const onVis = () => {
    if (stopped || document.hidden || busy) return;
    if (t !== null) {
      clearTimeout(t);
      t = null;
    }
    run();
  };
  document.addEventListener("visibilitychange", onVis);
  vTimers.set(id, () => {
    stopped = true;
    if (t !== null) clearTimeout(t);
    t = null;
    document.removeEventListener("visibilitychange", onVis);
  });
  arm();
  return id;
}

export function clearVisibleInterval(id: number): void {
  const stop = vTimers.get(id);
  if (stop) {
    stop();
    vTimers.delete(id);
  }
}
