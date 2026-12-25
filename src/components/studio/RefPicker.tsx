"use client";
// SPDX-License-Identifier: MIT

import { useEffect, useRef, useState } from "react";
import type { RefInfo } from "@/lib/imagegen";
import { api, qs } from "@/lib/api";
import AlbumField, { type AlbumFieldItem } from "../AlbumField";
import { Modal, Thumb, refThumb } from "./parts";

interface Item {
  id: string;
  filename: string;
}

/** 从文件树里选一个相册,在小窗口里点缩略图多选参考图(可跨相册累计) */
export default function RefPicker({ canRoot = true, albums, initial, max, onConfirm, onClose }: { canRoot?: boolean; albums: AlbumFieldItem[]; initial: RefInfo[]; max: number; onConfirm: (refs: RefInfo[]) => void; onClose: () => void }) {
  const [album, setAlbum] = useState("");
  const [items, setItems] = useState<Item[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const [picked, setPicked] = useState<RefInfo[]>(initial);
  const seq = useRef(0);

  async function load(next: string | null) {
    const mine = ++seq.current;
    if (!album && !canRoot) {
      setItems([]);
      setCursor(null);
      setErr("请先选择一个相册(你没有权限查看「未归类」)");
      return;
    }
    setLoading(true);
    setErr("");
    try {
      const r = await api<{ items: Item[]; nextCursor: string | null }>(`/media${qs({ album: album || "_unsorted", kind: "image", limit: 60, cursor: next })}`);
      if (mine !== seq.current) return;
      setItems((prev) => (next ? [...prev, ...r.items] : r.items));
      setCursor(r.nextCursor);
    } catch (e) {
      if (mine === seq.current) setErr((e as Error).message);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }

  useEffect(() => {
    setItems([]);
    setCursor(null);
    void load(null);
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
          <button type="button" className="btn btn-primary" onClick={() => onConfirm(picked)}>确定</button>
        </div>
      }
    >
      <div className="space-y-3">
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
        {cursor && !loading && (
          <button type="button" className="btn w-full" onClick={() => void load(cursor)}>加载更多</button>
        )}
      </div>
    </Modal>
  );
}
