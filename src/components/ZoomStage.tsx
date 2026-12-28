"use client";
// SPDX-License-Identifier: MIT

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

/* ------------------------------------------------------------------ */
/* 缩放舞台:滚轮缩放 / 双击(双击触屏)放大 / 鼠标拖动 / 触屏双指缩放 / 触屏滑动切换   */
/* ------------------------------------------------------------------ */

export interface View {
  s: number;
  x: number;
  y: number;
}

const MAX_SCALE = 8;

function applyTransform(el: HTMLDivElement | null, v: View, animate: boolean) {
  if (!el) return;
  el.style.transition = animate ? "transform .2s cubic-bezier(0.22, 1, 0.36, 1)" : "none";
  el.style.transform = `translate3d(-50%, -50%, 0) translate3d(${v.x}px, ${v.y}px, 0) scale(${v.s})`;
}

/** 缩放上限的绝对封顶(超大图按「设备像素/原图像素」放宽上限时使用) */
const MAX_SCALE_ABS = 400;

export interface StageGeom {
  /** 适配后内容盒的 CSS 像素尺寸(缩放 = 1 时) */
  baseW: number;
  baseH: number;
  /** 舞台可视区的 CSS 像素尺寸 */
  stageW: number;
  stageH: number;
}

export default function ZoomStage({
  src, natW, natH, zoomable, alt, onSwipe, children,
  maxPixelRatio, lockNat, crisp, overlay, onViewChange, onLoaded,
}: {
  src: string;
  natW: number | null;
  natH: number | null;
  zoomable: boolean;
  alt: string;
  onSwipe: (dir: 1 | -1) => void;
  children?: ReactNode;
  /** 原图预览:允许放大到「每个设备像素对应 N 个原图像素的倒数」,即至少能放大到 N 倍的 1:1(不低于默认 8×) */
  maxPixelRatio?: number;
  /** true = natW/natH 即真实尺寸,不被 <img> 的天然尺寸覆盖(切片模式的 src 只是低清底图) */
  lockNat?: boolean;
  /** true = 内容层不加 will-change: transform,放大后由浏览器按新比例重新栅格化,保证放大后清晰 */
  crisp?: boolean;
  /** 渲染在缩放内容盒里(随图片一起缩放/平移,坐标系为 0..100% 的图片面)的覆盖层,如切片 */
  overlay?: ReactNode;
  /** 视图(缩放/平移)变化回调,手势每帧都会触发;使用方自行节流 */
  onViewChange?: (v: View, g: StageGeom) => void;
  /** 主图加载完成 */
  onLoaded?: () => void;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const rectRef = useRef<{ left: number; top: number; width: number; height: number }>({ left: 0, top: 0, width: 0, height: 0 });
  const viewRef = useRef<View>({ s: 1, x: 0, y: 0 });
  const [zoomed, setZoomed] = useState(false);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [nat, setNat] = useState({ w: natW ?? 0, h: natH ?? 0 });
  const ptrs = useRef(new Map<number, { x: number; y: number }>());
  const gest = useRef<{ kind: "none" | "pan" | "pinch"; sx: number; sy: number; v: View; dist: number; cx: number; cy: number; moved: number; t: number; type: string }>({
    kind: "none", sx: 0, sy: 0, v: { s: 1, x: 0, y: 0 }, dist: 0, cx: 0, cy: 0, moved: 0, t: 0, type: "mouse",
  });
  const lastTap = useRef({ t: 0, x: 0, y: 0 });
  const [grabbing, setGrabbing] = useState(false);
  const grabbingRef = useRef(false);
  const geomRef = useRef<StageGeom>({ baseW: 0, baseH: 0, stageW: 0, stageH: 0 });
  const onViewRef = useRef(onViewChange);
  useEffect(() => {
    onViewRef.current = onViewChange;
  });

  const setGrabState = useCallback((next: boolean) => {
    if (grabbingRef.current === next) return;
    grabbingRef.current = next;
    setGrabbing(next);
  }, []);

  const setContentNode = useCallback((node: HTMLDivElement | null) => {
    contentRef.current = node;
    if (node) applyTransform(node, viewRef.current, false);
  }, []);

  const commit = useCallback((v: View, animate = false) => {
    const prevZoomed = viewRef.current.s > 1.001;
    const nextZoomed = v.s > 1.001;
    viewRef.current = v;
    applyTransform(contentRef.current, v, animate);
    if (prevZoomed !== nextZoomed) setZoomed(nextZoomed);
    onViewRef.current?.(v, geomRef.current);
  }, []);

  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const syncRect = () => {
      const r = el.getBoundingClientRect();
      rectRef.current = { left: r.left, top: r.top, width: r.width, height: r.height };
      setSize((prev) => (prev.w === el.clientWidth && prev.h === el.clientHeight ? prev : { w: el.clientWidth, h: el.clientHeight }));
    };
    const ro = new ResizeObserver(syncRect);
    ro.observe(el);
    syncRect();
    return () => ro.disconnect();
  }, []);

  // 适配尺寸:占满舞台的大部分(四周留 8px),极小图最多放大 3 倍
  const pad = 8;
  const fit = nat.w && nat.h && size.w ? Math.min(3, Math.max(0.0005, Math.min((size.w - pad * 2) / nat.w, (size.h - pad * 2) / nat.h))) : 0;
  const baseW = nat.w * fit;
  const baseH = nat.h * fit;
  const dpr = typeof window === "undefined" ? 1 : window.devicePixelRatio || 1;
  const maxS = maxPixelRatio && fit > 0 ? Math.min(MAX_SCALE_ABS, Math.max(MAX_SCALE, maxPixelRatio / (fit * dpr))) : MAX_SCALE;

  // 内容盒尺寸 / 舞台尺寸变化(含首次就绪)时通知使用方,切片据此确定首批视野
  useEffect(() => {
    const geom = { baseW, baseH, stageW: size.w, stageH: size.h };
    geomRef.current = geom;
    if (baseW > 0) onViewRef.current?.(viewRef.current, geom);
  }, [baseW, baseH, size.w, size.h]);

  const clamp = useCallback(
    (v: View): View => {
      const s = Math.min(maxS, Math.max(1, v.s));
      const mx = Math.max(0, (baseW * s - size.w) / 2);
      const my = Math.max(0, (baseH * s - size.h) / 2);
      return { s, x: Math.min(mx, Math.max(-mx, v.x)), y: Math.min(my, Math.max(-my, v.y)) };
    },
    [baseW, baseH, size.w, size.h, maxS],
  );

  /** 以舞台坐标 (px,py)(相对舞台中心)为不动点缩放到 newS */
  const zoomAt = useCallback(
    (newS: number, px: number, py: number, animate = false) => {
      const v = viewRef.current;
      const s = Math.min(maxS, Math.max(1, newS));
      const r = s / v.s;
      commit(clamp({ s, x: px - r * (px - v.x), y: py - r * (py - v.y) }), animate);
    },
    [clamp, commit, maxS],
  );

  /** factor=0 表示还原到 1× */
  const zoomBy = (factor: number) => zoomAt(factor === 0 ? 1 : viewRef.current.s * factor, 0, 0, true);

  const rel = (e: { clientX: number; clientY: number }) => {
    let r = rectRef.current;
    if (!r.width && stage.current) {
      const b = stage.current.getBoundingClientRect();
      r = rectRef.current = { left: b.left, top: b.top, width: b.width, height: b.height };
    }
    return { x: e.clientX - r.left - r.width / 2, y: e.clientY - r.top - r.height / 2 };
  };

  // 滚轮缩放(需要非被动监听才能 preventDefault)
  useEffect(() => {
    const el = stage.current;
    if (!el || !zoomable) return;
    const h = (e: WheelEvent) => {
      e.preventDefault();
      const p = rel(e);
      const k = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0018));
      zoomAt(viewRef.current.s * k, p.x, p.y, false);
    };
    el.addEventListener("wheel", h, { passive: false });
    return () => el.removeEventListener("wheel", h);
  }, [zoomable, zoomAt]);

  // 键盘 + / - / 0
  useEffect(() => {
    if (!zoomable) return;
    const h = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t?.tagName === "TEXTAREA" || t?.tagName === "INPUT") return;
      if (e.key === "+" || e.key === "=") zoomAt(viewRef.current.s * 1.4, 0, 0, true);
      else if (e.key === "-") zoomAt(viewRef.current.s / 1.4, 0, 0, true);
      else if (e.key === "0") zoomAt(1, 0, 0, true);
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [zoomable, zoomAt]);

  function down(e: React.PointerEvent) {
    if ((e.target as HTMLElement).closest("[data-nodrag]")) return;
    if (stage.current) {
      const b = stage.current.getBoundingClientRect();
      rectRef.current = { left: b.left, top: b.top, width: b.width, height: b.height };
      stage.current.setPointerCapture(e.pointerId);
    }
    ptrs.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (contentRef.current) contentRef.current.style.transition = "none";
    const g = gest.current;
    g.type = e.pointerType;
    if (ptrs.current.size === 1) {
      Object.assign(g, { kind: "pan", sx: e.clientX, sy: e.clientY, v: viewRef.current, moved: 0, t: Date.now() });
    } else if (ptrs.current.size === 2 && zoomable) {
      const [a, b] = [...ptrs.current.values()];
      const c = rel({ clientX: (a.x + b.x) / 2, clientY: (a.y + b.y) / 2 });
      Object.assign(g, { kind: "pinch", dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, cx: c.x, cy: c.y, v: viewRef.current, moved: 99 });
    }
  }

  function move(e: React.PointerEvent) {
    if (!ptrs.current.has(e.pointerId)) return;
    ptrs.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gest.current;
    if (g.kind === "pinch" && ptrs.current.size >= 2 && zoomable) {
      const [a, b] = [...ptrs.current.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const c = rel({ clientX: (a.x + b.x) / 2, clientY: (a.y + b.y) / 2 });
      const s = Math.min(maxS, Math.max(1, g.v.s * (dist / g.dist)));
      const r = s / g.v.s;
      // 以起始双指中心为不动点缩放,再叠加双指中心的平移
      commit(clamp({ s, x: g.cx - r * (g.cx - g.v.x) + (c.x - g.cx), y: g.cy - r * (g.cy - g.v.y) + (c.y - g.cy) }), false);
      setGrabState(true);
    } else if (g.kind === "pan") {
      const dx = e.clientX - g.sx;
      const dy = e.clientY - g.sy;
      g.moved = Math.max(g.moved, Math.hypot(dx, dy));
      if (zoomable && g.v.s > 1.001) {
        setGrabState(true);
        commit(clamp({ s: g.v.s, x: g.v.x + dx, y: g.v.y + dy }), false);
      }
    }
  }

  /** cancelled=true:浏览器 / 系统接管了手势(pointercancel),只清理状态,不做点按 / 双击 / 横滑翻页判定(此时坐标不可信) */
  function up(e: React.PointerEvent, cancelled = false) {
    const g = gest.current;
    const had = ptrs.current.delete(e.pointerId);
    if (!had) return;
    if (ptrs.current.size === 1 && g.kind === "pinch") {
      // 双指变单指:以剩余手指继续拖动
      const [rest] = [...ptrs.current.values()];
      Object.assign(g, { kind: "pan", sx: rest.x, sy: rest.y, v: viewRef.current, moved: 99 });
      return;
    }
    if (ptrs.current.size > 0) return;
    const wasPan = g.kind === "pan";
    g.kind = "none";
    setGrabState(false);
    if (cancelled) {
      lastTap.current = { t: 0, x: 0, y: 0 };
      return;
    }
    if (!wasPan) return;
    const dx = e.clientX - g.sx;
    const dy = e.clientY - g.sy;
    const isTap = g.moved < 8 && Date.now() - g.t < 350;
    if (isTap && zoomable) {
      const now = Date.now();
      const lt = lastTap.current;
      if (now - lt.t < 320 && Math.hypot(e.clientX - lt.x, e.clientY - lt.y) < 40) {
        // 双击 / 双击触屏:1× ↔ 2.5×
        const p = rel(e);
        zoomAt(viewRef.current.s > 1.05 ? 1 : 2.5, p.x, p.y, true);
        lastTap.current = { t: 0, x: 0, y: 0 };
      } else lastTap.current = { t: now, x: e.clientX, y: e.clientY };
      return;
    }
    // 未放大时,触屏横滑切换上/下一张
    if (g.type === "touch" && viewRef.current.s <= 1.001 && Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.6) onSwipe(dx < 0 ? 1 : -1);
  }

  return (
    <div
      ref={stage}
      className="viewer-stage absolute inset-0 overflow-hidden"
      style={{ cursor: zoomable ? (zoomed ? (grabbing ? "grabbing" : "grab") : "zoom-in") : "default" }}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={(e) => up(e)}
      onPointerCancel={(e) => up(e, true)}
      onContextMenu={(e) => e.preventDefault()}
    >
      {fit > 0 && (
        <div
          ref={setContentNode}
          style={{
            position: "absolute",
            left: "50%",
            top: "50%",
            width: baseW,
            height: baseH,
            transformOrigin: "center",
            willChange: crisp ? undefined : "transform",
          }}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={src}
            alt={alt}
            decoding="async"
            draggable={false}
            onLoad={(e) => {
              const im = e.currentTarget;
              if (im.naturalWidth && !lockNat && (!nat.w || zoomable)) {
                setNat((prev) => (prev.w === im.naturalWidth && prev.h === im.naturalHeight ? prev : { w: im.naturalWidth, h: im.naturalHeight }));
              }
              onLoaded?.();
            }}
            className="fade-in h-full w-full select-none object-fill"
          />
          {overlay}
        </div>
      )}
      {/* 尺寸未知时先用隐藏图片取得天然尺寸 */}
      {fit === 0 && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={src} alt="" className="invisible absolute" onLoad={(e) => (lockNat ? undefined : setNat({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight }))} />
      )}
      {children}
      {zoomable && (
        <div data-nodrag className="absolute bottom-3 right-3 flex flex-col gap-1">
          <button className="grid h-8 w-8 place-items-center rounded-full bg-black/55 text-sm text-white hover:bg-black/75" onClick={() => zoomBy(1.5)} aria-label="放大">＋</button>
          <button className="grid h-8 w-8 place-items-center rounded-full bg-black/55 text-sm text-white hover:bg-black/75" onClick={() => zoomBy(1 / 1.5)} aria-label="缩小">－</button>
          <button className="grid h-8 w-8 place-items-center rounded-full bg-black/55 text-sm text-white hover:bg-black/75" onClick={() => zoomBy(0)} aria-label="还原">⤢</button>
        </div>
      )}
    </div>
  );
}

