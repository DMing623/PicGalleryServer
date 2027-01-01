"use client";
// SPDX-License-Identifier: MIT

import { Icon } from "./Icon";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, createContext, useContext } from "react";
import { api, qs } from "@/lib/api";
import { duration as fmtDuration } from "@/lib/format";
import { remainText } from "./ShareDialog";
import ZoomStage from "./ZoomStage";
import Markdown from "./Markdown";
import { clearVisibleInterval, visibleInterval } from "@/lib/perf";
import { useBodyLock } from "@/lib/modal-lock";

/**
 * 在线分享页(/v/<token>):只读浏览一个相册(含子相册)或单个文件的高清预览。
 * - 全部数据走 /api/v1/share/:token/**,令牌即授权;页面内没有任何通往上级相册 / 公开图库的入口;
 * - 子相册导航只改查询参数 ?a=<code>,不产生可「删减后缀」回溯的路径;
 * - 图片只显示带水印的高清预览(不提供原文件);视频用播放令牌在页内播放。
 */

interface Item {
  id: string;
  kind: "image" | "video";
  filename: string;
  width: number | null;
  height: number | null;
  duration: number | null;
  color: string | null;
  thumbUrl: string;
  previewUrl: string;
  streamUrl?: string | null;
}
interface Child {
  code: string;
  name: string;
  description: string;
  mediaTotal: number;
  coverUrl: string | null;
}
interface Info {
  kind: "album" | "media";
  siteName: string;
  iconUrl: string;
  title: string;
  expiresAt: string;
  allowDownload?: boolean;
  item?: Item;
  album?: { code: string; name: string; description: string; isRoot: boolean; mediaCount: number; childCount: number; hiddenChildCount: number; hiddenTotal: number; crumbs: Array<{ code: string; name: string }>; children: Child[] };
}

const PAGE = 80;
/** 瓦片间距 1mm,与主图库(Gallery.tsx 的 MM)一致 */
const MM = 96 / 25.4;

/**
 * 分享页瀑布流列数(与主图库规则一致:手机恒为 2 列,不随宽度退化成「一行一个」)。
 *  - 手机(宽 < 640,或触屏设备且短边 < 640 的横屏)恒 2 列;
 *  - 其余按「内容区宽度」分档(内容区最宽 72rem),所有列等宽。
 */
function shareCols(contentW: number, winW: number, winH: number): number {
  const coarse = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
  if (winW < 640 || (coarse && Math.min(winW, winH) < 640)) return 2;
  if (contentW < 760) return 3;
  if (contentW < 1000) return 4;
  return 5;
}

const ShareTile = memo(function ShareTile({ it, idx, ar, onOpen }: { it: Item; idx: number; ar: number; onOpen: (i: number) => void }) {
  return (
    <div
      role="button"
      tabIndex={0}
      className="mtile"
      style={{ aspectRatio: String(ar), background: it.color || "var(--border)" }}
      title={it.filename}
      aria-label={it.filename}
      onClick={() => onOpen(idx)}
      onKeyDown={(e) => {
        if ((e.key === "Enter" || e.key === " ") && e.target === e.currentTarget) {
          e.preventDefault();
          onOpen(idx);
        }
      }}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={it.thumbUrl} alt={it.filename} loading="lazy" decoding="async" draggable={false} />
      {it.kind === "video" && <span className="absolute bottom-1 left-1 rounded bg-black/70 px-1 py-px text-[10px] text-white"><Icon name="play" size={9} filled /> {it.duration ? fmtDuration(it.duration) : ""}</span>}
    </div>
  );
});

/** 瀑布流:每张图放进当前最矮的列,所有列等宽,按真实宽高比显示(与主图库同一套 .masonry / .mtile 样式) */
function ShareMasonry({ items, onOpen }: { items: Item[]; onOpen: (i: number) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(360);
  const [cols, setCols] = useState(2);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const update = () => {
      const cw = el.clientWidth;
      if (cw > 0) setWidth((p) => (Math.abs(p - cw) < 0.5 ? p : cw));
      const c = shareCols(cw > 0 ? cw : window.innerWidth, window.innerWidth, window.innerHeight);
      setCols((p) => (p === c ? p : c));
    };
    const ro = new ResizeObserver(update);
    ro.observe(el);
    window.addEventListener("orientationchange", update);
    update();
    return () => {
      ro.disconnect();
      window.removeEventListener("orientationchange", update);
    };
  }, []);

  const columns = useMemo(() => {
    const colW = Math.max(40, (width - MM * 2 - MM * (cols - 1)) / cols);
    const heights = new Array<number>(cols).fill(0);
    const out: Array<Array<{ it: Item; idx: number; ar: number }>> = Array.from({ length: cols }, () => []);
    items.forEach((it, idx) => {
      const raw = it.width && it.height ? it.width / it.height : 1;
      const ar = Math.min(3, Math.max(0.35, raw));
      let c = 0;
      for (let i = 1; i < cols; i++) if (heights[i] < heights[c] - 0.5) c = i;
      out[c].push({ it, idx, ar });
      heights[c] += colW / ar + MM;
    });
    return out;
  }, [items, cols, width]);

  return (
    <div ref={box} className="masonry mt-3 w-full">
      {columns.map((col, ci) => (
        <div key={ci} className="masonry-col">
          {col.map(({ it, idx, ar }) => (
            <ShareTile key={it.id} it={it} idx={idx} ar={ar} onOpen={onOpen} />
          ))}
        </div>
      ))}
    </div>
  );
}

function wantWidth(): number {
  const dpr = Math.min(3, window.devicePixelRatio || 1);
  return Math.round(Math.max(window.innerWidth * dpr, window.innerHeight * dpr * 0.75));
}

/** 高清预览加载:hd-token → 带水印的 WebP → Blob URL */
function useShareHd(token: string, item: Item | null) {
  const [st, setSt] = useState<{ id: string; status: "loading" | "ready" | "error"; url?: string; error?: string; n: number } | null>(null);
  const [n, setN] = useState(0);
  const id = item?.kind === "image" ? item.id : null;
  useEffect(() => {
    if (!id) return;
    let alive = true;
    let objUrl = "";
    setSt({ id, status: "loading", n });
    (async () => {
      try {
        const t = await api<{ token: string; width: number }>(`/share/${token}/m/${id}/hd-token${qs({ w: wantWidth() })}`);
        const res = await fetch(`/api/v1/share/${token}/m/${id}/hd${qs({ t: t.token, w: t.width })}`, { credentials: "same-origin" });
        if (!res.ok) {
          let msg = `加载失败 (${res.status})`;
          try {
            msg = ((await res.json()) as { error?: { message?: string } }).error?.message ?? msg;
          } catch {
            /* 非 JSON */
          }
          throw new Error(msg);
        }
        const blob = await res.blob();
        objUrl = URL.createObjectURL(blob);
        if (alive) setSt({ id, status: "ready", url: objUrl, n });
        else URL.revokeObjectURL(objUrl);
      } catch (e) {
        if (alive) setSt({ id, status: "error", error: (e as Error).message, n });
      }
    })();
    return () => {
      alive = false;
      if (objUrl) URL.revokeObjectURL(objUrl);
    };
  }, [token, id, n]);
  return { state: st && st.id === id ? st : null, retry: () => setN((x) => x + 1) };
}

const DownloadCtx = createContext(false);

function DownloadButton({ token, id }: { token: string; id: string }) {
  if (!useContext(DownloadCtx)) return null;
  return (
    <button
      className="btn absolute bottom-4 left-4 z-[220] !py-1 text-xs"
      onClick={() => {
        const key = window.prompt("输入该分享的下载密钥");
        if (key) window.location.assign(`/api/v1/share/${token}/m/${id}/file${qs({ key: key.trim() })}`);
      }}
    >
      <Icon name="download" /> 下载原图
    </button>
  );
}

function Stage({ token, item, onSwipe }: { token: string; item: Item; onSwipe: (d: 1 | -1) => void }) {
  const hd = useShareHd(token, item);
  const [stream, setStream] = useState<{ id: string; url: string | null } | null>(null);
  const [vErr, setVErr] = useState<string | null>(null);

  useEffect(() => {
    if (item.kind !== "video") return;
    let alive = true;
    setVErr(null);
    if (item.streamUrl) setStream({ id: item.id, url: item.streamUrl });
    else
      api<Item>(`/share/${token}/m/${item.id}`)
        .then((d) => alive && setStream({ id: item.id, url: d.streamUrl ?? null }))
        .catch(() => alive && setStream({ id: item.id, url: null }));
    return () => {
      alive = false;
    };
  }, [token, item]);

  if (item.kind === "video") {
    const url = stream?.id === item.id ? stream.url : null;
    return (
      <div className="absolute inset-0 flex items-center justify-center">
        <DownloadButton token={token} id={item.id} />
        {url && !vErr ? (
          <video key={item.id} className="max-h-full max-w-full" src={url} poster={item.previewUrl} controls playsInline autoPlay onError={() => setVErr("该视频的格式暂不支持在线播放")} />
        ) : (
          <div className="flex flex-col items-center gap-3 px-6 text-center text-white/90">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={item.previewUrl} alt="" className="max-h-[60vh] max-w-full rounded-xl opacity-80" />
            <p className="text-sm">{vErr ?? (stream ? "该视频暂时无法播放" : "加载中…")}</p>
          </div>
        )}
      </div>
    );
  }

  const s = hd.state;
  if (s?.status === "ready" && s.url) {
    return (
      <>
        <ZoomStage key={item.id} src={s.url} natW={item.width} natH={item.height} zoomable alt={item.filename} onSwipe={onSwipe} />
        <DownloadButton token={token} id={item.id} />
      </>
    );
  }
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center text-white">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={item.thumbUrl} alt="" className="absolute inset-0 h-full w-full object-contain opacity-30 blur-md" />
      {s?.status === "error" ? (
        <div className="relative flex flex-col items-center gap-3">
          <Icon name="alert" size={30} />
          <p className="max-w-sm break-words text-sm">高清图加载失败:{s.error}</p>
          <button className="btn btn-primary !py-1 text-xs" onClick={hd.retry}>重试</button>
        </div>
      ) : (
        <div className="relative flex flex-col items-center gap-3">
          <span className="hd-spinner" />
          <p className="text-xs opacity-80">正在加载高清预览…</p>
        </div>
      )}
    </div>
  );
}

const circle = "grid h-9 w-9 shrink-0 place-items-center rounded-full bg-black/45 text-white backdrop-blur transition hover:bg-black/65 disabled:opacity-30";

function Lightbox({ token, items, index, setIndex, onClose, single }: { token: string; items: Item[]; index: number; setIndex: (i: number) => void; onClose?: () => void; single?: boolean }) {
  const cur = items[index];
  const prev = useCallback(() => setIndex(Math.max(0, index - 1)), [index, setIndex]);
  const next = useCallback(() => setIndex(Math.min(items.length - 1, index + 1)), [index, items.length, setIndex]);

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === "Escape" && onClose) onClose();
      else if (e.key === "ArrowLeft") prev();
      else if (e.key === "ArrowRight") next();
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [onClose, prev, next]);

  useBodyLock(!single);

  if (!cur) return null;
  return (
    <div className="fixed inset-0 z-[200] bg-black/92 text-white" style={{ background: "rgba(5,6,10,.94)" }}>
      <div className="absolute inset-0 top-0">
        <Stage key={cur.id} token={token} item={cur} onSwipe={(d) => (d > 0 ? next() : prev())} />
      </div>
      <div className="pointer-events-none absolute inset-x-0 top-0 flex items-center gap-2 p-2" style={{ paddingTop: "calc(env(safe-area-inset-top,0px) + 8px)" }}>
        {onClose && <button className={`${circle} pointer-events-auto`} onClick={onClose} aria-label="关闭">✕</button>}
        <div className="min-w-0 flex-1 pt-0.5">
          <div className="truncate text-sm font-medium drop-shadow">{cur.filename}</div>
          {!single && <div className="text-[11px] opacity-70">{index + 1} / {items.length}</div>}
        </div>
        {!single && (
          <div className="pointer-events-auto flex gap-1.5">
            <button className={circle} onClick={prev} disabled={index === 0} aria-label="上一张">‹</button>
            <button className={circle} onClick={next} disabled={index >= items.length - 1} aria-label="下一张">›</button>
          </div>
        )}
      </div>
    </div>
  );
}

function Gone() {
  return (
    <main className="flex min-h-screen items-center justify-center p-6">
      <div className="panel fade-in max-w-sm rounded-3xl p-10 text-center">
        <div className="flex justify-center"><Icon name="hourglass" size={44} /></div>
        <h1 className="mt-3 text-lg font-semibold">链接已失效</h1>
        <p className="muted mt-2 text-sm leading-relaxed">这个分享链接不存在或已过期。请向分享者索取新的链接。</p>
      </div>
    </main>
  );
}

export default function ShareView({ token }: { token: string }) {
  const [info, setInfo] = useState<Info | null>(null);
  const [locked, setLocked] = useState(false);
  const [pw, setPw] = useState("");
  const [pwErr, setPwErr] = useState("");
  const [gone, setGone] = useState(false);
  const [code, setCode] = useState<string | null | undefined>(undefined);
  const [items, setItems] = useState<Item[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [open, setOpen] = useState<number | null>(null);
  const [, setTick] = useState(0);
  const first = useRef(true);
  const sentinel = useRef<HTMLDivElement>(null);
  const gen = useRef(0);

  // 初始相册:读 ?a=
  useEffect(() => {
    const read = () => setCode(new URLSearchParams(window.location.search).get("a"));
    read();
    window.addEventListener("popstate", read);
    return () => window.removeEventListener("popstate", read);
  }, []);

  const loadInfo = useCallback(
    async (a: string | null) => {
      try {
        const r = await api<Info>(`/share/${token}${qs({ a, count: first.current && !a ? 1 : undefined })}`);
        first.current = false;
        setInfo(r);
      } catch (e) {
        const status = (e as { status?: number }).status;
        if (status === 401) setLocked(true);
        else if (status === 404 && !a) setGone(true);
        else if (status === 404) setCode(null); // 子相册不在范围内:回到分享根
        else if (!info) setGone(true);
      }
    },
    [token, info],
  );

  useEffect(() => {
    if (code === undefined) return;
    void loadInfo(code);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code, token]);

  const albumCode = info?.album?.code ?? null;
  const loadItems = useCallback(
    async (a: string | null, offset: number, g: number) => {
      setLoadingMore(true);
      try {
        const r = await api<{ items: Item[]; next: number | null }>(`/share/${token}/media${qs({ a, offset, limit: PAGE })}`);
        if (g !== gen.current) return;
        setItems((prev) => (offset === 0 ? r.items : [...prev, ...r.items]));
        setNext(r.next);
      } catch {
        if (g === gen.current) setNext(null);
      } finally {
        if (g === gen.current) setLoadingMore(false);
      }
    },
    [token],
  );

  useEffect(() => {
    if (info?.kind !== "album" || !albumCode) return;
    gen.current++;
    setItems([]);
    setNext(null);
    setOpen(null);
    void loadItems(albumCode, 0, gen.current);
  }, [info?.kind, albumCode, loadItems]);

  // 无限滚动
  useEffect(() => {
    const el = sentinel.current;
    if (!el || next === null || !albumCode) return;
    const io = new IntersectionObserver((es) => {
      if (es.some((e) => e.isIntersecting) && !loadingMore) void loadItems(albumCode, next, gen.current);
    }, { rootMargin: "600px" });
    io.observe(el);
    return () => io.disconnect();
  }, [next, loadingMore, albumCode, loadItems]);

  // 每 30 秒刷新剩余时间;到期立即显示失效页
  useEffect(() => {
    const t = visibleInterval(() => {
      setTick((x) => x + 1);
      if (info && new Date(info.expiresAt).getTime() <= Date.now()) setGone(true);
    }, 30_000);
    return () => clearVisibleInterval(t);
  }, [info]);

  const go = useCallback((a: string | null) => {
    window.history.pushState(null, "", `/v/${token}${a ? `?a=${encodeURIComponent(a)}` : ""}`);
    setCode(a);
    window.scrollTo({ top: 0 });
  }, [token]);

  const single = useMemo(() => (info?.kind === "media" && info.item ? [info.item] : []), [info]);

  if (gone) return <Gone />;
  if (locked)
    return (
      <form
        className="panel mx-auto mt-24 flex w-[min(90vw,340px)] flex-col gap-3 rounded-3xl p-5"
        onSubmit={async (e) => {
          e.preventDefault();
          setPwErr("");
          try {
            await api(`/share/${token}/unlock`, { method: "POST", json: { password: pw } });
            setLocked(false);
            void loadInfo(code ?? null);
          } catch (err) {
            setPwErr((err as Error).message);
          }
        }}
      >
        <b><Icon name="lock" /> 该分享需要访问口令</b>
        <input className="field" type="password" value={pw} maxLength={32} onChange={(e) => setPw(e.target.value)} placeholder="访问口令" autoFocus />
        {pwErr && <p className="text-xs text-red-600">{pwErr}</p>}
        <button className="btn btn-primary" disabled={!pw}>进入</button>
      </form>
    );
  if (!info) return <p className="muted py-24 text-center text-sm">加载中…</p>;

  const remain = remainText(info.expiresAt);
  const header = (
    <header className="glass sticky top-0 z-30 flex items-center gap-2.5 px-3 py-2" style={{ paddingTop: "calc(env(safe-area-inset-top,0px) + 8px)" }}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={info.iconUrl} alt="" className="h-8 w-8 rounded-lg" />
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-semibold">{info.title}</div>
        <div className="muted truncate text-[11px]">{info.siteName} · 只读分享</div>
      </div>
      <span className="chip shrink-0"><Icon name="clock" size={12} /> {remain}</span>
    </header>
  );

  if (info.kind === "media" && single.length) {
    return (
      <DownloadCtx.Provider value={!!info.allowDownload}>
      <div>
        <Lightbox token={token} items={single} index={0} setIndex={() => undefined} single />
        <div className="fixed inset-x-0 top-0 z-[210]">{header}</div>
      </div>
      </DownloadCtx.Provider>
    );
  }

  const a = info.album!;
  return (
    <div className="min-h-screen pb-10">
      {header}
      <div className="mx-auto max-w-6xl px-3 pt-3">
        <nav className="flex flex-wrap items-center gap-1 text-sm" aria-label="相册路径">
          {a.crumbs.map((c, i) => {
            const last = i === a.crumbs.length - 1;
            return (
              <span key={c.code} className="flex items-center gap-1">
                {i > 0 && <span className="muted">/</span>}
                {last ? <b className="font-semibold">{c.name}</b> : <button className="underline decoration-dotted underline-offset-4" onClick={() => go(i === 0 ? null : c.code)}>{c.name}</button>}
              </span>
            );
          })}
          <span className="muted ml-2 text-xs">
            {a.mediaCount} 个文件,{a.childCount} 个子相册
            {a.hiddenChildCount > 0 && `(其中 ${a.hiddenChildCount} 个为隐藏相册,未分享)`}
            {a.hiddenChildCount === 0 && a.hiddenTotal > 0 && `(下级另有 ${a.hiddenTotal} 个隐藏相册未分享)`}
          </span>
        </nav>
        {a.description && <Markdown text={a.description} className="muted mt-1 break-words text-sm" />}

        {a.children.length > 0 && (
          <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-4">
            {a.children.map((c) => (
              <button key={c.code} className="panel group overflow-hidden rounded-2xl text-left transition hover:-translate-y-0.5" onClick={() => go(c.code)}>
                <div className="relative aspect-[4/3] w-full bg-black/10">
                  {c.coverUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={c.coverUrl} alt="" loading="lazy" className="h-full w-full object-cover" onError={(e) => (e.currentTarget.style.display = "none")} />
                  ) : (
                    <div className="grid h-full place-items-center"><Icon name="folder" size={30} /></div>
                  )}
                </div>
                <div className="p-2">
                  <div className="truncate text-sm font-medium">{c.name}</div>
                  <div className="muted text-[11px]">{c.mediaTotal} 个文件</div>
                </div>
              </button>
            ))}
          </div>
        )}

        <ShareMasonry items={items} onOpen={setOpen} />
        <div ref={sentinel} className="h-6" />
        {loadingMore && <p className="muted py-3 text-center text-xs">加载中…</p>}
        {!loadingMore && !items.length && !a.children.length && <p className="muted py-16 text-center text-sm">这个相册里暂时没有文件</p>}
      </div>
      {open !== null && (
        <DownloadCtx.Provider value={!!info.allowDownload}>
          <Lightbox token={token} items={items} index={open} setIndex={setOpen} onClose={() => setOpen(null)} />
        </DownloadCtx.Provider>
      )}
    </div>
  );
}
