"use client";
// SPDX-License-Identifier: MIT

import { ZodiacGlyph } from "./ZodiacGlyph";
import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type PointerEvent as RPointerEvent } from "react";
import { isLite } from "@/lib/perf-tier";
import { SIGNS, type Sign } from "@/lib/zodiac";

/**
 * 入口页背景:缓缓旋转的星盘 + 黄道十二宫星座图。
 * 所有星座(以及空白处)一视同仁:点击只会触发各自的星光特效,看起来就是单纯的装饰。
 * 其中「某个顺序」的点击是入口之一 —— 页面上没有任何提示:每次点击只是把最近的点击历史静默交给服务端核对,
 * 服务端无论对错都返回同样的响应,正确与否只有在通行证发放后才会表现为一场「全星座点亮」的转场。
 */

export interface ZodiacSceneHandle {
  /** 通关 / 暗号正确后的转场动画 */
  finale: () => void;
}

interface Props {
  /** 把最近的点击历史交给上层(上层静默提交服务端);返回 true 表示通过 */
  onClickSequence: (seq: number[]) => void;
  finaleActive: boolean;
}

interface Particle {
  t0: number;
  dur: number;
  color: string;
  kind: "dot" | "ring" | "ray";
  size: number;
  trail: number;
  fn: (u: number) => { x: number; y: number; a: number; r?: number; x2?: number; y2?: number };
}

interface Slot {
  x: number;
  y: number;
  size: number;
}

const TAU = Math.PI * 2;
const easeOut = (u: number) => 1 - (1 - u) * (1 - u);

function layoutSlots(w: number, h: number): Slot[] {
  if (w >= 900 && h >= 640) {
    const size = Math.max(64, Math.min(98, h / 8.6));
    const rx = w / 2 - size * 0.75 - 10;
    const ry = h / 2 - size * 0.62 - 6;
    return SIGNS.map((_, i) => {
      const a = -Math.PI / 2 + (i / 12) * TAU + Math.PI / 12;
      return { x: w / 2 + Math.cos(a) * rx, y: h / 2 + Math.sin(a) * ry, size };
    });
  }
  const size = Math.max(40, Math.min(76, w / 6.4));
  const gap = (w - size * 6) / 7;
  return SIGNS.map((_, i) => {
    const col = i % 6;
    const top = i < 6;
    return { x: gap + size / 2 + col * (size + gap), y: top ? size / 2 + 10 : h - size / 2 - 10, size };
  });
}

/** 当前布局下顶部/底部被星座占用的高度(供上层限制卡片高度) */
export function reservedBand(w: number, h: number): number {
  const s = layoutSlots(w, h);
  return w >= 900 && h >= 640 ? s[0].size + 24 : s[0].size + 26;
}

function pathPoints(sign: Sign, slot: Slot): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const p = (i: number): [number, number] => [slot.x - slot.size / 2 + (sign.stars[i][0] / 100) * slot.size, slot.y - slot.size / 2 + (sign.stars[i][1] / 100) * slot.size];
  for (const [a, b] of sign.links) {
    out.push(p(a), p(b));
  }
  return out;
}

const SIGN_ANIMS: Array<{ kf: Keyframe[]; ms: number }> = [
  { kf: [{ transform: "scale(1)" }, { transform: "scale(1.28)" }, { transform: "scale(0.94)" }, { transform: "scale(1)" }], ms: 700 },
  { kf: [{ transform: "rotate(0)" }, { transform: "rotate(-7deg)" }, { transform: "rotate(6deg)" }, { transform: "rotate(-3deg)" }, { transform: "rotate(0)" }], ms: 650 },
  { kf: [{ transform: "rotateY(0)" }, { transform: "rotateY(360deg)" }], ms: 900 },
  { kf: [{ transform: "translateX(0)" }, { transform: "translateX(-9px)" }, { transform: "translateX(9px)" }, { transform: "translateX(-5px)" }, { transform: "translateX(0)" }], ms: 700 },
  { kf: [{ transform: "scale(1)", filter: "brightness(1)" }, { transform: "scale(1.22)", filter: "brightness(2.2)" }, { transform: "scale(1)", filter: "brightness(1)" }], ms: 750 },
  { kf: [{ transform: "rotate(0)" }, { transform: "rotate(360deg)" }], ms: 1100 },
  { kf: [{ transform: "rotate(0)" }, { transform: "rotate(-16deg)" }, { transform: "rotate(13deg)" }, { transform: "rotate(-7deg)" }, { transform: "rotate(0)" }], ms: 900 },
  { kf: [{ transform: "skewX(0) scale(1)" }, { transform: "skewX(-18deg) scale(1.1)" }, { transform: "skewX(14deg) scale(1.05)" }, { transform: "skewX(0) scale(1)" }], ms: 650 },
  { kf: [{ transform: "translate(0,0)" }, { transform: "translate(-8px,7px)" }, { transform: "translate(10px,-10px)" }, { transform: "translate(0,0)" }], ms: 650 },
  { kf: [{ transform: "translateY(0)" }, { transform: "translateY(-16px)" }, { transform: "translateY(0)" }, { transform: "translateY(-7px)" }, { transform: "translateY(0)" }], ms: 800 },
  { kf: [{ transform: "scaleY(1)" }, { transform: "scaleY(1.25) scaleX(0.9)" }, { transform: "scaleY(0.88) scaleX(1.08)" }, { transform: "scaleY(1)" }], ms: 750 },
  { kf: [{ transform: "rotateX(0)" }, { transform: "rotateX(360deg)" }], ms: 950 },
];

function makeFx(i: number, slot: Slot, sign: Sign, W: number, H: number, now: number): Particle[] {
  const { x, y, size } = slot;
  const R = size * 1.3;
  const c = sign.color;
  const out: Particle[] = [];
  const add = (p: Omit<Particle, "t0"> & { delay?: number }) => out.push({ ...p, t0: now + (p.delay ?? 0) });
  const rnd = Math.random;
  switch (i) {
    case 0: // 白羊:火焰涟漪 + 上扬火星
      for (let k = 0; k < 3; k++) add({ delay: k * 140, dur: 900, color: c, kind: "ring", size: 2, trail: 0, fn: (u) => ({ x, y, r: easeOut(u) * R * 1.5, a: (1 - u) * 0.8 }) });
      for (let k = 0; k < 16; k++) {
        const a = -Math.PI / 2 + (rnd() - 0.5) * 1.9;
        const d = R * (0.8 + rnd() * 1.2);
        add({ dur: 800 + rnd() * 400, color: k % 2 ? "#ffd27a" : c, kind: "dot", size: 2 + rnd() * 2.5, trail: 3, fn: (u) => ({ x: x + Math.cos(a) * d * easeOut(u), y: y + Math.sin(a) * d * easeOut(u) + u * u * 30, a: 1 - u }) });
      }
      break;
    case 1: // 金牛:金色星尘飘落
      for (let k = 0; k < 22; k++) {
        const a = rnd() * TAU;
        const r0 = size * (0.2 + rnd() * 0.45);
        add({ delay: rnd() * 200, dur: 1300 + rnd() * 600, color: k % 3 ? c : "#fff3c4", kind: "dot", size: 1.6 + rnd() * 2.2, trail: 0, fn: (u) => ({ x: x + Math.cos(a) * (r0 + u * 26), y: y + Math.sin(a) * r0 * 0.6 + u * 60, a: Math.sin(Math.PI * u) }) });
      }
      for (let k = 0; k < 2; k++) add({ delay: k * 180, dur: 700, color: c, kind: "ring", size: 2, trail: 0, fn: (u) => ({ x, y: y + size * 0.3, r: easeOut(u) * R, a: (1 - u) * 0.7 }) });
      break;
    case 2: // 双子:双星对舞
      for (let k = 0; k < 2; k++) {
        const dir = k ? -1 : 1;
        add({ dur: 1300, color: k ? "#ffffff" : c, kind: "dot", size: 4, trail: 10, fn: (u) => ({ x: x + Math.cos(u * TAU * 2 * dir + k * Math.PI) * Math.sin(Math.PI * u) * R, y: y + Math.sin(u * TAU * 2 * dir + k * Math.PI) * Math.sin(Math.PI * u) * R, a: 1 - u * 0.3 }) });
      }
      break;
    case 3: // 巨蟹:气泡上浮
      for (let k = 0; k < 13; k++) {
        const x0 = x + (rnd() - 0.5) * size * 0.9;
        const ph = rnd() * TAU;
        add({ delay: rnd() * 350, dur: 1400 + rnd() * 500, color: c, kind: "ring", size: 1.4, trail: 0, fn: (u) => ({ x: x0 + Math.sin(u * 7 + ph) * 9, y: y + size * 0.3 - u * R * 1.5, r: 3 + u * 9 * (0.6 + (k % 3) * 0.3), a: Math.sin(Math.PI * u) * 0.9 }) });
      }
      break;
    case 4: // 狮子:放射光芒
      add({ dur: 500, color: "#fff2c0", kind: "dot", size: 16, trail: 0, fn: (u) => ({ x, y, a: 1 - u }) });
      for (let k = 0; k < 26; k++) {
        const a = (k / 26) * TAU + rnd() * 0.1;
        const len = R * (0.7 + rnd() * 0.6);
        add({ dur: 750, color: k % 2 ? c : "#ffe08a", kind: "ray", size: 2, trail: 0, fn: (u) => ({ x: x + Math.cos(a) * len * 0.25 * easeOut(u) * 2, y: y + Math.sin(a) * len * 0.25 * easeOut(u) * 2, x2: x + Math.cos(a) * len * easeOut(u), y2: y + Math.sin(a) * len * easeOut(u), a: 1 - u }) });
      }
      break;
    case 5: {
      // 处女:星光沿连线流转
      const pts = pathPoints(sign, slot);
      const n = pts.length;
      add({
        dur: 1500, color: c, kind: "dot", size: 4.5, trail: 12,
        fn: (u) => {
          const f = u * (n - 1);
          const k = Math.min(n - 2, Math.floor(f));
          const t = f - k;
          return { x: pts[k][0] + (pts[k + 1][0] - pts[k][0]) * t, y: pts[k][1] + (pts[k + 1][1] - pts[k][1]) * t, a: 1 };
        },
      });
      for (let k = 0; k < n; k += 2) add({ delay: (k / n) * 1400, dur: 600, color: "#e9ffd9", kind: "ring", size: 1.5, trail: 0, fn: (u) => ({ x: pts[k][0], y: pts[k][1], r: 2 + u * 14, a: 1 - u }) });
      break;
    }
    case 6: // 天秤:左右摇摆的光点
      for (let k = 0; k < 12; k++) {
        const side = k % 2 ? 1 : -1;
        add({ delay: k * 60, dur: 1100, color: k % 3 ? c : "#fff", kind: "dot", size: 2.4, trail: 4, fn: (u) => ({ x: x + side * Math.sin(u * 5) * R * 0.5 * (1 - u * 0.4), y: y - size * 0.2 + u * R * 1.3, a: Math.sin(Math.PI * u) }) });
      }
      break;
    case 7: {
      // 天蝎:蝎尾甩出
      const dx = x < W / 2 ? 1 : -1;
      for (let k = 0; k < 20; k++) {
        add({ delay: k * 22, dur: 900, color: k === 19 ? "#fff" : c, kind: "dot", size: k === 19 ? 4.5 : 2.6, trail: 0, fn: (u) => ({ x: x + dx * easeOut(u) * R * 2.2, y: y + Math.sin(u * 11 + k * 0.3) * 24 * (1 - u * 0.5), a: (1 - u) * (0.35 + (k / 20) * 0.65) }) });
      }
      break;
    }
    case 8: {
      // 射手:一支光箭射向画面中央
      const ang = Math.atan2(H / 2 - y, W / 2 - x) + (rnd() - 0.5) * 0.25;
      const dist = Math.min(W, H) * 0.85;
      add({ dur: 900, color: "#fff2c8", kind: "dot", size: 4.5, trail: 20, fn: (u) => ({ x: x + Math.cos(ang) * dist * Math.pow(u, 0.7), y: y + Math.sin(ang) * dist * Math.pow(u, 0.7), a: 1 - Math.pow(u, 3) }) });
      for (let k = 0; k < 10; k++) {
        const a2 = rnd() * TAU;
        add({ delay: 640, dur: 500, color: c, kind: "dot", size: 2.2, trail: 2, fn: (u) => ({ x: x + Math.cos(ang) * dist * Math.pow(0.7, 0.7) + Math.cos(a2) * u * 36, y: y + Math.sin(ang) * dist * Math.pow(0.7, 0.7) + Math.sin(a2) * u * 36, a: 1 - u }) });
      }
      break;
    }
    case 9: // 摩羯:旋涡
      for (let k = 0; k < 32; k++) {
        const base = (k / 32) * TAU;
        add({ delay: k * 12, dur: 1100, color: k % 2 ? c : "#d4ffe0", kind: "dot", size: 2.4, trail: 3, fn: (u) => ({ x: x + Math.cos(base + u * 4 * Math.PI) * u * R * 1.35, y: y + Math.sin(base + u * 4 * Math.PI) * u * R * 1.35, a: Math.sin(Math.PI * u) }) });
      }
      break;
    case 10: // 水瓶:水滴坠落
      for (let k = 0; k < 15; k++) {
        const x0 = x + (rnd() - 0.5) * size * 0.8;
        const fall = Math.min(H * 0.4, 260);
        add({ delay: rnd() * 400, dur: 800 + rnd() * 400, color: c, kind: "dot", size: 2.4 + rnd() * 1.6, trail: 5, fn: (u) => ({ x: x0, y: y + u * u * fall, a: 1 - u * 0.5 }) });
        if (k % 4 === 0) add({ delay: 700 + k * 20, dur: 500, color: c, kind: "ring", size: 1.3, trail: 0, fn: (u) => ({ x: x0, y: y + fall, r: u * 16, a: (1 - u) * 0.8 }) });
      }
      break;
    default: // 双鱼:双鱼绕 8 字游动
      for (let k = 0; k < 2; k++) {
        add({ dur: 1500, color: k ? "#ffffff" : c, kind: "dot", size: 4, trail: 12, fn: (u) => {
          const th = u * TAU * 1.5 + k * Math.PI;
          return { x: x + Math.sin(th) * R * 0.95, y: y + Math.sin(2 * th) * R * 0.5, a: Math.sin(Math.PI * Math.min(1, u * 1.1)) };
        } });
      }
  }
  return out;
}

const ZodiacScene = forwardRef<ZodiacSceneHandle, Props>(function ZodiacScene({ onClickSequence, finaleActive }, ref) {
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const particles = useRef<Particle[]>([]);
  const raf = useRef(0);
  const figs = useRef<Array<SVGSVGElement | null>>([]);
  const hist = useRef<number[]>([]);
  const lastClick = useRef(0);
  const slotsRef = useRef<Slot[]>([]);
  const sizeRef = useRef(size);

  const slots = useMemo(() => (size.w ? layoutSlots(size.w, size.h) : []), [size]);

  useEffect(() => {
    slotsRef.current = slots;
    sizeRef.current = size;
  }, [slots, size]);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const draw = useCallback(() => {
    const cv = canvasRef.current;
    const ctx = cv?.getContext("2d");
    if (!cv || !ctx) return;
    const dpr = cv.width / Math.max(1, sizeRef.current.w);
    const now = performance.now();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cv.width / dpr, cv.height / dpr);
    ctx.globalCompositeOperation = "lighter";
    const alive: Particle[] = [];
    for (const p of particles.current) {
      const u = (now - p.t0) / p.dur;
      if (u >= 1) continue;
      alive.push(p);
      if (u < 0) continue;
      const steps = p.kind === "dot" ? p.trail : 0;
      for (let k = steps; k >= 0; k--) {
        const uu = u - k * 0.018;
        if (uu < 0) continue;
        const s = p.fn(uu);
        const fade = k === 0 ? 1 : (1 - k / (steps + 1)) * 0.5;
        const alpha = Math.max(0, Math.min(1, s.a)) * fade;
        if (alpha <= 0.01) continue;
        ctx.globalAlpha = alpha;
        if (p.kind === "dot") {
          const r = p.size * (k === 0 ? 1 : 1 - k / (steps + 2));
          const g = ctx.createRadialGradient(s.x, s.y, 0, s.x, s.y, r * 3);
          g.addColorStop(0, "#fff");
          g.addColorStop(0.25, p.color);
          g.addColorStop(1, "rgba(0,0,0,0)");
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(s.x, s.y, r * 3, 0, TAU);
          ctx.fill();
        } else if (p.kind === "ring") {
          ctx.strokeStyle = p.color;
          ctx.lineWidth = p.size;
          ctx.beginPath();
          ctx.arc(s.x, s.y, Math.max(0.1, s.r ?? 1), 0, TAU);
          ctx.stroke();
        } else {
          const g = ctx.createLinearGradient(s.x, s.y, s.x2 ?? s.x, s.y2 ?? s.y);
          g.addColorStop(0, "rgba(255,255,255,0)");
          g.addColorStop(1, p.color);
          ctx.strokeStyle = g;
          ctx.lineWidth = p.size;
          ctx.lineCap = "round";
          ctx.beginPath();
          ctx.moveTo(s.x, s.y);
          ctx.lineTo(s.x2 ?? s.x, s.y2 ?? s.y);
          ctx.stroke();
        }
      }
    }
    ctx.globalAlpha = 1;
    particles.current = alive;
    raf.current = alive.length ? requestAnimationFrame(draw) : 0;
  }, []);

  const spawn = useCallback(
    (ps: Particle[]) => {
      particles.current.push(...ps);
      if (!raf.current) raf.current = requestAnimationFrame(draw);
    },
    [draw],
  );

  // 画布尺寸随容器与 DPR 变化
  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv || !size.w) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    cv.width = Math.round(size.w * dpr);
    cv.height = Math.round(size.h * dpr);
  }, [size]);

  useEffect(
    () => () => {
      if (raf.current) cancelAnimationFrame(raf.current);
    },
    [],
  );

  const ripple = useCallback(
    (x: number, y: number, color = "#9fb4ff") => {
      const now = performance.now();
      spawn([0, 1].map((k) => ({ t0: now + k * 120, dur: 800, color, kind: "ring" as const, size: 1.4, trail: 0, fn: (u: number) => ({ x, y, r: easeOut(u) * 70, a: (1 - u) * 0.6 }) })));
    },
    [spawn],
  );

  const clickSign = useCallback(
    (i: number) => {
      const slot = slotsRef.current[i];
      const sign = SIGNS[i];
      if (!slot) return;
      const now = performance.now();
      const { w, h } = sizeRef.current;
      // 省电档:粒子特效只保留一小部分,且不跑 Web Animations 的缩放 / 旋转(它们不受 CSS animation:none 控制)
      const lite = isLite();
      const fx = makeFx(i, slot, sign, w, h, now);
      spawn(lite ? fx.slice(0, 8) : fx);
      const fig = figs.current[i];
      if (fig && !lite) {
        const a = SIGN_ANIMS[i];
        fig.animate(a.kf, { duration: a.ms, easing: "cubic-bezier(.3,.7,.3,1)" });
      }
      // 静默记录点击历史,交给上层核对
      if (now - lastClick.current > 9000) hist.current = [];
      lastClick.current = now;
      hist.current.push(i);
      if (hist.current.length > 16) hist.current.shift();
      if (hist.current.length >= 3) onClickSequence([...hist.current]);
    },
    [onClickSequence, spawn],
  );

  const onRootDown = (e: RPointerEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget && !(e.target as HTMLElement).dataset.bg) return;
    const r = rootRef.current!.getBoundingClientRect();
    ripple(e.clientX - r.left, e.clientY - r.top);
  };

  useImperativeHandle(
    ref,
    () => ({
      finale: () => {
        const { w, h } = sizeRef.current;
        const now = performance.now();
        const ps: Particle[] = [];
        slotsRef.current.forEach((s, i) => {
          const col = SIGNS[i].color;
          const d = i * 85;
          ps.push({ t0: now + d, dur: 900, color: col, kind: "ring", size: 2.2, trail: 0, fn: (u) => ({ x: s.x, y: s.y, r: easeOut(u) * s.size * 0.9, a: 1 - u }) });
          ps.push({ t0: now + d, dur: 1000, color: "#fff", kind: "dot", size: 5, trail: 0, fn: (u) => ({ x: s.x, y: s.y, a: Math.sin(Math.PI * u) }) });
          ps.push({ t0: now + d + 200, dur: 1000, color: col, kind: "dot", size: 3.5, trail: 8, fn: (u) => ({ x: s.x + (w / 2 - s.x) * easeOut(u), y: s.y + (h / 2 - s.y) * easeOut(u), a: 1 - u * 0.4 }) });
          const fig = figs.current[i];
          if (fig) fig.animate([{ filter: "brightness(1)" }, { filter: "brightness(2.6) drop-shadow(0 0 12px " + col + ")" }, { filter: "brightness(1.4)" }], { duration: 900, delay: d, fill: "forwards" });
        });
        for (let k = 0; k < 4; k++) ps.push({ t0: now + 900 + k * 160, dur: 1100, color: "#ffe9a8", kind: "ring", size: 3, trail: 0, fn: (u) => ({ x: w / 2, y: h / 2, r: easeOut(u) * Math.hypot(w, h) * 0.55, a: (1 - u) * 0.8 }) });
        ps.push({ t0: now + 900, dur: 900, color: "#fff4cf", kind: "dot", size: 34, trail: 0, fn: (u) => ({ x: w / 2, y: h / 2, a: Math.sin(Math.PI * u) }) });
        spawn(ps);
      },
    }),
    [spawn],
  );

  return (
    <div ref={rootRef} className={`gate-sky${finaleActive ? " gate-finale" : ""}`} onPointerDown={onRootDown} data-bg="1">
      <div className="gate-nebula" aria-hidden />
      <div className="gate-stars gate-stars-a" aria-hidden />
      <div className="gate-stars gate-stars-b" aria-hidden />
      <div className="gate-stars gate-stars-c" aria-hidden />
      <svg className="gate-dial" viewBox="-100 -100 200 200" aria-hidden>
        <circle r="96" fill="none" stroke="currentColor" strokeWidth="0.25" />
        <circle r="78" fill="none" stroke="currentColor" strokeWidth="0.2" strokeDasharray="1 3" />
        <circle r="60" fill="none" stroke="currentColor" strokeWidth="0.2" />
        {Array.from({ length: 72 }, (_, k) => (
          <line key={k} x1="0" y1={-96} x2="0" y2={k % 6 === 0 ? -89 : -93} transform={`rotate(${k * 5})`} stroke="currentColor" strokeWidth={k % 6 === 0 ? 0.5 : 0.25} />
        ))}
      </svg>
      <i className="gate-shoot gate-shoot-1" aria-hidden />
      <i className="gate-shoot gate-shoot-2" aria-hidden />
      <canvas ref={canvasRef} className="gate-fx" style={{ width: size.w, height: size.h }} aria-hidden />
      {slots.map((s, i) => {
        const sign = SIGNS[i];
        return (
          <div
            key={sign.key}
            className="gate-sign"
            aria-hidden
            onPointerDown={(e) => {
              e.stopPropagation();
              clickSign(i);
            }}
            style={{ left: s.x - s.size / 2, top: s.y - s.size / 2, width: s.size, height: s.size, ["--sc" as string]: sign.color, ["--sz" as string]: `${s.size}px`, animationDelay: `${-i * 0.9}s` }}
          >
            <svg ref={(el) => void (figs.current[i] = el)} viewBox="0 0 100 100" className="gate-sign-svg">
              {sign.links.map(([a, b], k) => (
                <line key={k} x1={sign.stars[a][0]} y1={sign.stars[a][1]} x2={sign.stars[b][0]} y2={sign.stars[b][1]} stroke={sign.color} strokeWidth="1.1" strokeLinecap="round" opacity="0.55" />
              ))}
              {sign.stars.map(([px, py], k) => (
                <circle key={k} cx={px} cy={py} r={k % 3 === 0 ? 3 : 2} fill="#fff" className="gate-twinkle" style={{ animationDelay: `${((i * 7 + k * 3) % 11) * -0.5}s` }} />
              ))}
            </svg>
            <span className="gate-glyph"><ZodiacGlyph id={sign.id} /></span>
          </div>
        );
      })}
    </div>
  );
});

export default ZodiacScene;
