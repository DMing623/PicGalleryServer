// SPDX-License-Identifier: MIT
import { useCallback, useEffect, useRef, type RefObject } from "react";

/**
 * 浮层统一管理(所有弹窗 / 查看器都必须走这里,不要再直接改 document.body.style.overflow):
 *  - 背景滚动锁:引用计数,多层叠加只在最后一层关闭时恢复;
 *  - 浮层栈:记录当前打开的浮层顺序,`useBodyLock()` 返回的 `isTop()` 告诉调用方自己是不是最上层
 *    (Viewer 据此判断是否响应 Esc / 方向键,上层有确认框、分享框、备注框、相似图弹窗时一律不响应);
 *  - `useModalLock(overlay)` 在以上基础上加:蒙版 touchmove / wheel 非被动守卫(杜绝滚动穿透)、
 *    Tab 焦点陷阱与关闭后焦点还原。
 */

let locks = 0;
let prevOverflow = "";
let seq = 0;
const stack: number[] = [];

function lockBody(): { id: number; release: () => void } {
  const id = ++seq;
  stack.push(id);
  if (locks++ === 0) {
    prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    document.documentElement.setAttribute("data-pgs-modal", "1");
  }
  return {
    id,
    release() {
      const i = stack.indexOf(id);
      if (i >= 0) stack.splice(i, 1);
      if (--locks === 0) {
        document.body.style.overflow = prevOverflow;
        document.documentElement.removeAttribute("data-pgs-modal");
      }
    },
  };
}

/**
 * 仅锁背景滚动并登记到浮层栈(不加触摸守卫,用于自带滚动处理的全屏层如 Viewer、或简单弹窗)。
 * 返回 `isTop()`:当前浮层是否在最上层(可在事件回调里随时调用)。`active=false` 时不锁。
 */
export function useBodyLock(active = true): () => boolean {
  const idRef = useRef(0);
  useEffect(() => {
    if (!active) return;
    const l = lockBody();
    idRef.current = l.id;
    return () => {
      l.release();
      idRef.current = 0;
    };
  }, [active]);
  return useCallback(() => idRef.current !== 0 && stack[stack.length - 1] === idRef.current, []);
}

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

/** 记住打开前的焦点元素(autoFocus 已落在蒙版内时不记),蒙版内没有焦点时聚焦到蒙版本身 */
function takeFocus(el: HTMLElement): HTMLElement | null {
  const a = document.activeElement as HTMLElement | null;
  if (el.contains(a)) return null;
  if (!el.hasAttribute("tabindex")) el.setAttribute("tabindex", "-1");
  el.style.outline = "none";
  el.focus({ preventScroll: true });
  return a;
}

function focusables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((n) => n.offsetParent !== null || n === document.activeElement);
}

/**
 * 弹窗期间的「背景冻结」:
 *  1. 锁住 body 滚动(引用计数)并登记到浮层栈;
 *  2. 在蒙版上挂「非被动」touchmove / wheel 守卫:弹窗内部能滚就放行,滚到顶 / 底或落在不可滚区域时一律 preventDefault,
 *     杜绝滚动链穿透到背后页面(iOS Safari 对 overflow:hidden 不完全生效,必须靠守卫);
 *  3. Tab 焦点陷阱:焦点只在蒙版内循环;关闭时把焦点还原给打开前的元素;
 *  4. 给 <html> 标记 data-pgs-modal,供样式 / 脚本判断。
 * 蒙版自身还应在 React 层 stopPropagation(Portal 的事件会沿 React 树冒泡到背后页面的处理函数)。
 */
export function useModalLock(overlay: RefObject<HTMLElement | null>): () => boolean {
  const idRef = useRef(0);
  useEffect(() => {
    const l = lockBody();
    idRef.current = l.id;
    const el = overlay.current;
    let startY = 0;

    const opener = el ? takeFocus(el) : null;

    /** 从事件目标向上找到蒙版内最近的、在垂直方向确实可滚的容器 */
    const scroller = (t: EventTarget | null): HTMLElement | null => {
      let n = t instanceof HTMLElement ? t : null;
      while (n && n !== el) {
        const oy = getComputedStyle(n).overflowY;
        if ((oy === "auto" || oy === "scroll") && n.scrollHeight > n.clientHeight + 1) return n;
        n = n.parentElement;
      }
      return null;
    };
    const canScroll = (s: HTMLElement, dy: number) => (dy < 0 ? s.scrollTop > 0 : s.scrollTop + s.clientHeight < s.scrollHeight - 1);
    const onStart = (e: TouchEvent) => {
      startY = e.touches[0]?.clientY ?? 0;
    };
    const onMove = (e: TouchEvent) => {
      const dy = (e.touches[0]?.clientY ?? 0) - startY; // >0 手指下移 = 内容向上回滚
      const s = scroller(e.target);
      if (!s || !canScroll(s, -dy)) {
        if (e.cancelable) e.preventDefault();
      }
    };
    const onWheel = (e: WheelEvent) => {
      const s = scroller(e.target);
      if (!s || !canScroll(s, e.deltaY)) e.preventDefault();
    };
    const onTab = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || !el || stack[stack.length - 1] !== l.id) return;
      const list = focusables(el);
      if (!list.length) {
        e.preventDefault();
        el.focus({ preventScroll: true });
        return;
      }
      const first = list[0];
      const last = list[list.length - 1];
      const a = document.activeElement;
      if (!el.contains(a) || a === el) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && a === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && a === last) {
        e.preventDefault();
        first.focus();
      }
    };
    el?.addEventListener("touchstart", onStart, { passive: true });
    el?.addEventListener("touchmove", onMove, { passive: false });
    el?.addEventListener("wheel", onWheel, { passive: false });
    window.addEventListener("keydown", onTab, true);
    return () => {
      el?.removeEventListener("touchstart", onStart);
      el?.removeEventListener("touchmove", onMove);
      el?.removeEventListener("wheel", onWheel);
      window.removeEventListener("keydown", onTab, true);
      l.release();
      idRef.current = 0;
      // 还原焦点(仅当焦点已丢失到 body 或仍在即将卸载的蒙版内时,不抢用户已转移的焦点)
      const a = document.activeElement;
      if (opener && opener.isConnected && (!a || a === document.body || (el && el.contains(a)))) {
        try {
          opener.focus({ preventScroll: true });
        } catch {
          /* ignore */
        }
      }
    };
  }, [overlay]);
  return useCallback(() => idRef.current !== 0 && stack[stack.length - 1] === idRef.current, []);
}

/** 蒙版上拦截 React 合成事件的冒泡(Portal 事件会冒泡到背后的 React 祖先) */
export const STOP_BUBBLE = {
  onTouchStart: (e: { stopPropagation: () => void }) => e.stopPropagation(),
  onTouchMove: (e: { stopPropagation: () => void }) => e.stopPropagation(),
  onTouchEnd: (e: { stopPropagation: () => void }) => e.stopPropagation(),
  onWheel: (e: { stopPropagation: () => void }) => e.stopPropagation(),
  onScroll: (e: { stopPropagation: () => void }) => e.stopPropagation(),
  onKeyDown: (e: { stopPropagation: () => void }) => e.stopPropagation(),
};
