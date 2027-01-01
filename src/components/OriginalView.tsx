"use client";
// SPDX-License-Identifier: MIT

import { Icon } from "./Icon";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "@/lib/api";
import { bytes } from "@/lib/format";
import { clearVisibleInterval, visibleInterval } from "@/lib/perf";
import ZoomStage, { type StageGeom, type View } from "./ZoomStage";

/**
 * 原图原画查看(仅 admin 可见入口;服务端对 original-info / original-tile / original-file 每次请求都按称号判定)。
 *  - 小图(direct):整张加载。浏览器原生格式直接取原文件字节,HEIC/BMP/TIFF 等由服务端转成无损 PNG;
 *  - 大图(tiles):服务端把原图切成 512px 的 DeepZoom 金字塔(首次生成后缓存)。这里只请求「当前视野 × 当前缩放对应层级」的方块:
 *      先铺最低清的整图底图,再按需叠加更高层级;放大 / 平移时旧层级的已加载方块继续垫底,新层级加载完成后覆盖(渐进式细化),
 *      视野之外的方块立即卸载,内存与请求量都只与屏幕大小有关,与原图像素数无关。
 */

interface TilesInfo {
  tileSize: number;
  maxLevel: number;
  ext: "jpeg" | "png";
  bytes: number;
}
interface OriginalInfo {
  id: string;
  version: string;
  mode: "direct" | "tiles";
  state: "ready" | "preparing" | "failed";
  width: number | null;
  height: number | null;
  size: number;
  format: string;
  url?: string;
  tiles?: TilesInfo;
  startedAt?: number;
  elapsedMs?: number;
  error?: string;
  errorCode?: string;
}

const POLL_MS = 1500;

function Spinner({ text, sub }: { text: string; sub?: string }) {
  return (
    <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center">
      <span className="hd-spinner" />
      <p className="text-xs opacity-80">{text}</p>
      {sub && <p className="max-w-xs text-[11px] opacity-55">{sub}</p>}
    </div>
  );
}

function Badge({ children }: { children: React.ReactNode }) {
  return (
    <div className="pointer-events-none absolute bottom-3 left-3 max-w-[70%] truncate rounded-full bg-black/60 px-2.5 py-1 text-[11px] text-white/85">
      {children}
    </div>
  );
}

export default function OriginalView({
  id, alt, hdUrl, onSwipe,
}: {
  id: string;
  alt: string;
  /** 高清预览(带水印)已就绪时用作切片生成期间的占位,让画面不空白 */
  hdUrl: string | null;
  onSwipe: (dir: 1 | -1) => void;
}) {
  const [info, setInfo] = useState<OriginalInfo | null>(null);
  const [err, setErr] = useState("");
  const [nonce, setNonce] = useState(0);
  const [retry, setRetry] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async (withRetry: boolean) => {
      try {
        const x = await api<OriginalInfo>(`/media/${id}/original-info${withRetry ? "?retry=1" : ""}`);
        if (!alive) return;
        setInfo(x);
        setErr("");
        if (x.state === "preparing") timer = setTimeout(() => void tick(false), POLL_MS);
      } catch (e) {
        if (alive) setErr((e as Error).message || "读取原图信息失败");
      }
    };
    void tick(retry);
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [id, nonce, retry]);

  const preparing = info?.state === "preparing";
  useEffect(() => {
    if (!preparing) return;
    const t = visibleInterval(() => setNow(Date.now()), 1000); // 后台标签页停表
    return () => clearVisibleInterval(t);
  }, [preparing]);

  const again = () => {
    setInfo(null);
    setErr("");
    setRetry(true);
    setNonce((n) => n + 1);
  };

  if (err || info?.state === "failed") {
    return (
      <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center">
        <Icon name="alert" size={30} />
        <p className="max-w-sm break-words text-sm">原图加载失败:{err || info?.error}</p>
        <button className="btn btn-primary !py-1 text-xs" onClick={again}>重试</button>
      </div>
    );
  }
  if (!info) return <Spinner text="正在读取原图信息…" />;
  if (info.state === "preparing") {
    const sec = Math.max(0, Math.round((now - (info.startedAt ?? now)) / 1000));
    return (
      <div className="absolute inset-0">
        {hdUrl && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={hdUrl} alt="" className="absolute inset-0 h-full w-full object-contain p-2 opacity-35" draggable={false} />
        )}
        <Spinner
          text={`正在为大图生成原图切片… 已用时 ${sec}s`}
          sub={`${info.width && info.height ? `${info.width} × ${info.height} · ` : ""}${bytes(info.size)}。首次需要生成,完成后会缓存,之后秒开`}
        />
      </div>
    );
  }
  if (info.mode === "tiles" && info.tiles && info.width && info.height) {
    return <TileStage key={info.version} id={id} ver={info.version} w={info.width} h={info.height} tiles={info.tiles} alt={alt} onSwipe={onSwipe} />;
  }
  return <DirectStage info={info} alt={alt} onSwipe={onSwipe} />;
}

/* ---------------- 小图:整张加载 ---------------- */

function DirectStage({ info, alt, onSwipe }: { info: OriginalInfo; alt: string; onSwipe: (dir: 1 | -1) => void }) {
  const [loaded, setLoaded] = useState(false);
  return (
    <>
      {!loaded && <Spinner text="正在加载原图…" sub={bytes(info.size)} />}
      <ZoomStage
        src={info.url ?? ""}
        natW={info.width}
        natH={info.height}
        zoomable
        crisp
        maxPixelRatio={2}
        alt={alt}
        onSwipe={onSwipe}
        onLoaded={() => setLoaded(true)}
      >
        {loaded && <Badge>原图原画 · {info.width ?? "?"} × {info.height ?? "?"} · {bytes(info.size)}</Badge>}
      </ZoomStage>
    </>
  );
}

/* ---------------- 大图:切片 + 渐进式加载 ---------------- */

const levelDims = (w: number, h: number, maxLevel: number, l: number) => {
  const k = 2 ** (maxLevel - l);
  return { w: Math.ceil(w / k), h: Math.ceil(h / k) };
};

/** 整张图能装进一块切片的最高层级(最低清的底图) */
function baseLevelOf(w: number, h: number, t: TilesInfo): number {
  for (let l = t.maxLevel; l > 0; l--) {
    const d = levelDims(w, h, t.maxLevel, l);
    if (Math.max(d.w, d.h) <= t.tileSize) return l;
  }
  return 0;
}

interface TileRef {
  key: string;
  l: number;
  x: number;
  y: number;
  /** 在图片面上的位置与大小(0..1) */
  left: number;
  top: number;
  width: number;
  height: number;
}

/** 当前视野需要的方块(含两侧各 ~15% 预取边距),按层级从粗到细排序 */
function visibleTiles(w: number, h: number, t: TilesInfo, base: number, v: View, g: StageGeom, dpr: number) {
  if (!(g.baseW > 0 && g.baseH > 0 && g.stageW > 0 && v.s > 0)) return { cur: base, list: [] as TileRef[], ppp: 0 };
  // 每个原图像素在屏幕上占多少设备像素(>1 = 已超过 1:1)
  const ppp = (g.baseW * v.s * dpr) / w;
  const k = Math.max(0, Math.floor(Math.log2(1 / Math.max(ppp, 1e-6)) + 0.25));
  const cur = Math.max(base, t.maxLevel - k);
  // 视野在图片面上的范围(0..1):屏幕偏移 = s·(p - 中心) + (x,y)
  const ux0 = (-g.stageW / 2 - v.x) / v.s / g.baseW + 0.5;
  const ux1 = (g.stageW / 2 - v.x) / v.s / g.baseW + 0.5;
  const uy0 = (-g.stageH / 2 - v.y) / v.s / g.baseH + 0.5;
  const uy1 = (g.stageH / 2 - v.y) / v.s / g.baseH + 0.5;
  const mx = (ux1 - ux0) * 0.15;
  const my = (uy1 - uy0) * 0.15;
  const x0 = Math.max(0, ux0 - mx);
  const x1 = Math.min(1, ux1 + mx);
  const y0 = Math.max(0, uy0 - my);
  const y1 = Math.min(1, uy1 + my);
  const list: TileRef[] = [];
  if (x1 <= x0 || y1 <= y0) return { cur, list, ppp };
  for (let l = base + 1; l <= cur; l++) {
    const d = levelDims(w, h, t.maxLevel, l);
    const cols = Math.ceil(d.w / t.tileSize);
    const rows = Math.ceil(d.h / t.tileSize);
    const i0 = Math.min(cols - 1, Math.floor((x0 * d.w) / t.tileSize));
    const i1 = Math.min(cols - 1, Math.floor((Math.max(x0, x1 - 1e-9) * d.w) / t.tileSize));
    const j0 = Math.min(rows - 1, Math.floor((y0 * d.h) / t.tileSize));
    const j1 = Math.min(rows - 1, Math.floor((Math.max(y0, y1 - 1e-9) * d.h) / t.tileSize));
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const px = i * t.tileSize;
        const py = j * t.tileSize;
        list.push({
          key: `${l}/${i}_${j}`,
          l,
          x: i,
          y: j,
          left: px / d.w,
          top: py / d.h,
          width: Math.min(t.tileSize, d.w - px) / d.w,
          height: Math.min(t.tileSize, d.h - py) / d.h,
        });
      }
    }
  }
  return { cur, list, ppp };
}

const TileImg = memo(function TileImg({
  t, src, pixelated, onLoaded,
}: {
  t: TileRef;
  src: string;
  pixelated: boolean;
  onLoaded: (key: string) => void;
}) {
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={src}
      alt=""
      draggable={false}
      decoding="async"
      onLoad={() => onLoaded(t.key)}
      style={{
        position: "absolute",
        left: `${t.left * 100}%`,
        top: `${t.top * 100}%`,
        // 加 0.5px 压住相邻方块之间因亚像素定位产生的缝
        width: `calc(${t.width * 100}% + 0.5px)`,
        height: `calc(${t.height * 100}% + 0.5px)`,
        maxWidth: "none",
        userSelect: "none",
        pointerEvents: "none",
        imageRendering: pixelated ? "pixelated" : "auto",
      }}
    />
  );
});

function TileStage({
  id, ver, w, h, tiles, alt, onSwipe,
}: {
  id: string;
  ver: string;
  w: number;
  h: number;
  tiles: TilesInfo;
  alt: string;
  onSwipe: (dir: 1 | -1) => void;
}) {
  const base = useMemo(() => baseLevelOf(w, h, tiles), [w, h, tiles]);
  const urlOf = useCallback((l: number, x: number, y: number) => `/api/v1/media/${id}/original-tile?v=${ver}&l=${l}&x=${x}&y=${y}`, [id, ver]);
  const [vg, setVg] = useState<{ v: View; g: StageGeom } | null>(null);
  const pending = useRef<{ v: View; g: StageGeom } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [loaded, setLoaded] = useState<ReadonlySet<string>>(() => new Set());
  const dpr = typeof window === "undefined" ? 1 : Math.min(3, window.devicePixelRatio || 1);

  // 视图变化节流:首次立即更新,其后每 100ms 至多更新一次(手势每帧都会触发,不能每帧重算方块)
  const flushRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    flushRef.current = () => {
      const p = pending.current;
      if (!p) {
        timer.current = null;
        return;
      }
      pending.current = null;
      setVg(p);
      timer.current = setTimeout(() => flushRef.current(), 100);
    };
  }, []);
  const onView = useCallback((v: View, g: StageGeom) => {
    pending.current = { v, g };
    if (!timer.current) flushRef.current();
  }, []);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const { cur, list, ppp } = useMemo(() => (vg ? visibleTiles(w, h, tiles, base, vg.v, vg.g, dpr) : { cur: base, list: [] as TileRef[], ppp: 0 }), [vg, w, h, tiles, base, dpr]);

  // 只挂载:当前层级的全部可见方块 + 更粗层级里「已加载完」的方块(垫底,避免放大时出现空洞)
  const mounted = list.filter((t) => t.l === cur || loaded.has(t.key));

  // 卸载的方块同时从「已加载」里清除(再次挂载时需要重新走一遍加载)
  useEffect(() => {
    const keep = new Set(list.map((t) => t.key));
    setLoaded((prev) => {
      let drop = false;
      for (const k of prev) if (!keep.has(k)) drop = true;
      return drop ? new Set([...prev].filter((k) => keep.has(k))) : prev;
    });
  }, [list]);

  const onLoaded = useCallback((key: string) => {
    setLoaded((prev) => (prev.has(key) ? prev : new Set(prev).add(key)));
  }, []);

  const pct = ppp > 0 ? Math.round(ppp * 100) : 0;
  const overlay = (
    <div className="pointer-events-none absolute inset-0" aria-hidden>
      {mounted.map((t) => (
        <TileImg key={t.key} t={t} src={urlOf(t.l, t.x, t.y)} pixelated={ppp > 2} onLoaded={onLoaded} />
      ))}
    </div>
  );

  return (
    <ZoomStage
      src={urlOf(base, 0, 0)}
      natW={w}
      natH={h}
      lockNat
      crisp
      zoomable
      maxPixelRatio={2}
      alt={alt}
      onSwipe={onSwipe}
      overlay={overlay}
      onViewChange={onView}
    >
      <Badge>
        原图原画 · {w} × {h} · 切片 · 显示比例 {pct}%
      </Badge>
    </ZoomStage>
  );
}
