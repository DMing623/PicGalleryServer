// SPDX-License-Identifier: MIT
import { useEffect, type RefObject } from "react";

let locks = 0;
let prevOverflow = "";

/**
 * 弹窗期间的「背景冻结」:
 *  1. 锁住 body 滚动(引用计数,多层弹窗叠加也只恢复一次);
 *  2. 在蒙版上挂「非被动」touchmove / wheel 守卫:弹窗内部能滚就放行,滚到顶 / 底或落在不可滚区域时一律 preventDefault,
 *     杜绝滚动链穿透到背后页面(iOS Safari 对 overflow:hidden 不完全生效,必须靠守卫);
 *  3. 给 <html> 标记 data-pgs-modal,供样式 / 脚本判断。
 * 蒙版自身还应在 React 层 stopPropagation(Portal 的事件会沿 React 树冒泡到背后页面的处理函数)。
 */
export function useModalLock(overlay: RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (locks++ === 0) {
      prevOverflow = document.body.style.overflow;
      document.body.style.overflow = "hidden";
      document.documentElement.setAttribute("data-pgs-modal", "1");
    }
    const el = overlay.current;
    let startY = 0;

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
    el?.addEventListener("touchstart", onStart, { passive: true });
    el?.addEventListener("touchmove", onMove, { passive: false });
    el?.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el?.removeEventListener("touchstart", onStart);
      el?.removeEventListener("touchmove", onMove);
      el?.removeEventListener("wheel", onWheel);
      if (--locks === 0) {
        document.body.style.overflow = prevOverflow;
        document.documentElement.removeAttribute("data-pgs-modal");
      }
    };
  }, [overlay]);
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
