"use client";
// SPDX-License-Identifier: MIT

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, qs } from "@/lib/api";
import { STOP_BUBBLE, useModalLock } from "@/lib/modal-lock";
import type { MediaItem } from "../Gallery";
import { Pager } from "../studio/parts";
import { LazyViewer as Viewer } from "../lazy";
import { backSimilar, rebaseSimilar, type SimilarSession } from "./state";

const SIZE = 24;

type SimilarItem = MediaItem & { similarity: number; distance: number };

interface SimilarResp {
  items: SimilarItem[];
  total: number;
  page: number;
  pages: number;
  size: number;
  state: { tier: "memory" | "stream" | "busy"; partial: boolean; indexed: number; total: number; bits: number; pressure: string; note?: string };
}

/**
 * 相似图弹窗:列出预览图(分页),点击进入该图的高清预览页;预览页的 ✕ 只回到这个弹窗(预览页是弹窗自己的一层,
 * 不会回到相册 / 图库)。弹窗只在手动点右上角 ✕ 时关闭,状态(基准图、页码)存在 sessionStorage,刷新不丢。
 */
export default function SimilarDialog({ session, onPage, onClose }: { session: SimilarSession; onPage: (p: number) => void; onClose: () => void }) {
  const [data, setData] = useState<SimilarResp | null>(null);
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(true);
  const [viewing, setViewing] = useState<number | null>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const seq = useRef(0);
  const isTop = useModalLock(overlay); // 浮层栈:其下的详情页只在自己位于最上层时才响应键盘
  const onPageRef = useRef(onPage);
  useEffect(() => {
    onPageRef.current = onPage;
  });

  const load = useCallback(async () => {
    const mine = ++seq.current;
    setLoading(true);
    setErr("");
    try {
      const r = await api<SimilarResp>(`/media/${session.id}/similar${qs({ page: session.page, size: SIZE })}`);
      if (mine !== seq.current) return;
      if (r.page !== session.page) return void onPageRef.current(r.page); // 页码越界(结果变少)→ 纠正并重新加载
      setData(r);
    } catch (e) {
      if (mine === seq.current) setErr((e as Error).message);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [session.id, session.page]);

  useEffect(() => {
    void load();
  }, [load]);

  // 基准图换了(在相似图的详情页里再点「找相似」):回到列表
  const lastId = useRef(session.id);
  useEffect(() => {
    if (lastId.current !== session.id) {
      lastId.current = session.id;
      setViewing(null);
      setData(null);
    }
  }, [session.id]);

  // 列表界面按 Esc 关闭;详情页打开时 Esc 只关详情页
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || viewing !== null || !isTop()) return;
      const t = (e.target as HTMLElement)?.tagName;
      if (t === "INPUT" || t === "TEXTAREA") return;
      onClose();
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [viewing, onClose, isTop]);

  const items = data?.items ?? [];
  const st = data?.state;

  const panel = (
    <div ref={overlay} className="fixed inset-0 z-[120] flex items-center justify-center bg-black/55 p-2 backdrop-blur-sm sm:p-4" role="dialog" aria-modal="true" aria-label="相似图片" {...STOP_BUBBLE}>
      <div className="glass-strong flex max-h-[94vh] min-h-0 w-full max-w-5xl flex-col overflow-hidden rounded-3xl">
        <div className="flex items-center gap-3 border-b border-line/50 px-4 py-3">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={`/api/v1/media/${session.id}/thumb`} alt="" className="h-11 w-11 shrink-0 rounded-lg object-cover" draggable={false} />
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold">相似图片</h3>
            <p className="muted truncate text-xs" title={session.name}>
              以「{session.name || session.id}」为基准{data ? ` · 共 ${data.total} 张 · 第 ${data.page}/${data.pages} 页` : ""}
            </p>
          </div>
          {!!session.history?.length && (
            <button type="button" className="btn !py-1 text-xs" onClick={backSimilar}>
              ← 上一张基准
            </button>
          )}
          <button type="button" className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-black/10 text-lg hover:bg-black/20" aria-label="关闭相似图片弹窗" title="关闭" onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3">
          {err && <p className="py-10 text-center text-sm text-red-600">{err}</p>}
          {!err && loading && !data && <p className="muted py-10 text-center text-sm">正在查找相似图片…</p>}
          {!err && st?.note && <p className="mb-2 rounded-xl px-3 py-1.5 text-xs" style={{ background: "color-mix(in srgb, var(--accent) 14%, transparent)" }}>{st.note}</p>}
          {!err && st?.tier === "stream" && !st.partial && <p className="muted mb-2 text-[11px]">当前为低内存模式(逐批比对,速度稍慢)</p>}
          {!err && data && items.length === 0 && !loading && <p className="muted py-10 text-center text-sm">{st?.tier === "busy" ? "服务器繁忙,请稍后再试" : "没有找到足够相似的图片"}</p>}
          {items.length > 0 && (
            <div className={`grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 ${loading ? "opacity-60" : ""}`}>
              {items.map((it, i) => (
                <div key={it.id} className="relative">
                <button type="button" className="group relative block aspect-square w-full overflow-hidden rounded-xl" style={{ background: it.color ?? "var(--border)" }} title={`${it.filename} · 相似度 ${it.similarity}%`} aria-label={it.filename} onClick={() => setViewing(i)}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={`${it.thumbUrl}?s=${it.status}`} alt={it.filename} loading="lazy" decoding="async" draggable={false} className="h-full w-full object-cover" />
                  <span className="absolute left-1 top-1 rounded bg-black/65 px-1.5 py-px text-[10px] font-medium text-white">{it.similarity}%</span>
                </button>
                  <button type="button" className="absolute bottom-1 right-1 rounded bg-black/65 px-1.5 py-0.5 text-[10px] text-white" title="以它为基准继续找" onClick={() => rebaseSimilar(it.id, it.filename)}>
                    以它为基准
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        {data && data.pages > 1 && (
          <div className="border-t border-line/50 px-3 py-2">
            <Pager page={data.page} pages={data.pages} disabled={loading} onPage={onPage} />
          </div>
        )}
      </div>

      {viewing !== null && items[viewing] && (
        <div className="fixed inset-0 z-[130]">
          <Viewer
            items={items}
            index={viewing}
            setIndex={setViewing}
            onClose={() => setViewing(null)}
            onRemoved={(id) => {
              setViewing(null);
              setData((d) => (d ? { ...d, items: d.items.filter((x) => x.id !== id), total: Math.max(0, d.total - 1) } : d));
              window.dispatchEvent(new Event("pgs:albums"));
              window.dispatchEvent(new Event("pgs:changed"));
            }}
            onRenamed={(id, filename) => setData((d) => (d ? { ...d, items: d.items.map((x) => (x.id === id ? { ...x, filename } : x)) } : d))}
            onNoteChanged={(id, hasNote) => setData((d) => (d ? { ...d, items: d.items.map((x) => (x.id === id ? { ...x, hasNote } : x)) } : d))}
            hasMore={false}
            inSimilar
          />
        </div>
      )}
    </div>
  );
  return typeof document === "undefined" ? panel : createPortal(panel, document.body);
}
