"use client";
// SPDX-License-Identifier: MIT

import { useEffect, useRef, useState } from "react";
import type { RefInfo } from "@/lib/imagegen";
import { api, qs } from "@/lib/api";
import AlbumField, { type AlbumFieldItem } from "../AlbumField";
import { Modal, Pager, Thumb, refThumb } from "./parts";

const PAGE_SIZE = 48;
/** 记住上一次选参考图的相册与页码(只记最近一次,存本浏览器):再次打开直接定位到那里 */
const LAST_KEY = "pgs-studio-ref-last";

function readLast(albums: AlbumFieldItem[], canRoot: boolean): { album: string; page: number } {
  try {
    const v = JSON.parse(localStorage.getItem(LAST_KEY) || "null") as { album?: unknown; page?: unknown } | null;
    const album = typeof v?.album === "string" ? v.album : "";
    const page = Number.isInteger(v?.page) && (v!.page as number) >= 1 ? (v!.page as number) : 1;
    if (album ? albums.some((a) => a.code === album) : canRoot) return { album, page };
  } catch {
    /* 隐私模式 / 数据损坏:当作没有记录 */
  }
  return { album: "", page: 1 };
}

interface Item {
  id: string;
  filename: string;
}

/** 从文件树里选一个相册,在小窗口里点缩略图多选参考图(可跨相册累计) */
export default function RefPicker({ canRoot = true, albums, initial, max, onConfirm, onClose }: { canRoot?: boolean; albums: AlbumFieldItem[]; initial: RefInfo[]; max: number; onConfirm: (refs: RefInfo[]) => void; onClose: () => void }) {
  const [last] = useState(() => readLast(albums, canRoot));
  const [album, setAlbum] = useState(last.album);
  const [items, setItems] = useState<Item[]>([]);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const [picked, setPicked] = useState<RefInfo[]>(initial);
  const seq = useRef(0);
  const box = useRef<HTMLDivElement>(null);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  /** 按页码取一页(只保留当前页的缩略图,翻页即卸载上一页,不再无限累加) */
  async function load(p: number) {
    const mine = ++seq.current;
    if (!album && !canRoot) {
      setItems([]);
      setTotal(0);
      setErr("请先选择一个相册(你没有权限查看「未归类」)");
      return;
    }
    setLoading(true);
    setErr("");
    try {
      const r = await api<{ items: Item[]; total?: number }>(`/media${qs({ album: album || "_unsorted", kind: "image", limit: PAGE_SIZE, offset: (p - 1) * PAGE_SIZE, total: 1 })}`);
      if (mine !== seq.current) return;
      const t = r.total ?? 0;
      const last = Math.max(1, Math.ceil(t / PAGE_SIZE));
      if (p > last) return void load(last); // 期间文件被删,页码越界 → 回到最后一页
      setItems(r.items);
      setTotal(t);
      setPage(p);
      box.current?.parentElement?.scrollTo({ top: 0 });
    } catch (e) {
      if (mine === seq.current) setErr((e as Error).message);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }

  const firstLoad = useRef(true);
  useEffect(() => {
    setItems([]);
    setTotal(0);
    setPage(1);
    // 首次打开且相册就是上次记住的那个:回到上次的页码;之后手动换相册从第 1 页开始
    const p = firstLoad.current && album === last.album ? last.page : 1;
    firstLoad.current = false;
    void load(p);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [album]);

  function toggle(it: Item) {
    const ref = `m:${it.id}`;
    setPicked((p) => (p.some((x) => x.ref === ref) ? p.filter((x) => x.ref !== ref) : p.length >= max ? p : [...p, { ref, name: it.filename }]));
  }

  return (
    <Modal
      title="从相册选择参考图"
      onClose={onClose}
      footer={
        <div className="flex items-center gap-2">
          <span className="muted flex-1 text-xs">已选 {picked.length} / {max}</span>
          <button type="button" className="btn" onClick={() => setPicked([])}>清空</button>
          <button type="button" className="btn btn-primary" onClick={() => {
            try {
              localStorage.setItem(LAST_KEY, JSON.stringify({ album, page }));
            } catch {
              /* ignore */
            }
            onConfirm(picked);
          }}>确定</button>
        </div>
      }
    >
      <div ref={box} className="space-y-3">
        <AlbumField albums={albums} value={album} onChange={setAlbum} rootLabel={canRoot ? "未归类" : "(请选择相册)"} title="选择参考图所在相册" allowReadonly />
        <div className="grid grid-cols-4 gap-1.5 sm:grid-cols-6">
          {items.map((it) => {
            const n = picked.findIndex((x) => x.ref === `m:${it.id}`);
            return (
              <button key={it.id} type="button" title={it.filename} aria-pressed={n >= 0} onClick={() => toggle(it)} className="cv-card relative aspect-square overflow-hidden rounded-xl" style={{ outline: n >= 0 ? "3px solid var(--accent)" : "none", outlineOffset: -3 }}>
                <Thumb src={refThumb(`m:${it.id}`)} alt={it.filename} />
                {n >= 0 && <span className="btn-primary absolute right-1 top-1 flex h-5 w-5 items-center justify-center rounded-full text-[11px]">{n + 1}</span>}
              </button>
            );
          })}
        </div>
        {err && <p className="text-sm text-red-600">{err}</p>}
        {!loading && !err && !items.length && <p className="muted py-6 text-center text-sm">这个相册里没有图片</p>}
        {loading && <p className="muted text-center text-sm">加载中…</p>}
        {total > 0 && (
          <div className="space-y-1">
            <Pager page={page} pages={pages} disabled={loading} onPage={(p) => void load(p)} />
            <p className="muted text-center text-xs">共 {total} 张 · 每页 {PAGE_SIZE} 张,可直接输入页码跳转</p>
          </div>
        )}
      </div>
    </Modal>
  );
}
