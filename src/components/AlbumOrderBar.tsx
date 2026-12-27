"use client";
// SPDX-License-Identifier: MIT

import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { useDialog } from "./DialogProvider";
import type { AlbumDto } from "./AlbumActions";

/**
 * 文件夹表面的「序号 / 置顶」控件(仅具备 album.manage 的账户渲染,放在相册卡片 / 列表行的链接之外)。
 * - 📌 立即切换置顶(置顶文件夹排在同级最前,置顶组内仍按序号);
 * - 可直接输入序号,或点 − / + 调整,出现「保存」后点击才生效:
 *   该文件夹取新序号,同级里序号 ≥ 新序号的其它文件夹自动 +1(服务端 `POST /albums/:code/order`)。
 * 序号只作用于文件夹排序,与底栏的文件筛选 / 排序无关。
 */
export default function AlbumOrderBar({ a, compact = false }: { a: AlbumDto; compact?: boolean }) {
  const dlg = useDialog();
  const cur = a.sortOrder ?? 0;
  const [val, setVal] = useState(String(cur));
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setVal(String(cur));
  }, [cur]);

  const n = Number(val);
  const valid = val.trim() !== "" && Number.isInteger(n) && n >= 1;
  const dirty = valid && n !== cur;
  const refresh = () => window.dispatchEvent(new Event("pgs:albums"));

  const save = async () => {
    if (!dirty || busy) return;
    setBusy(true);
    try {
      await api(`/albums/${a.code}/order`, { method: "POST", json: { order: n } });
      refresh();
    } catch (e) {
      await dlg.alert((e as Error).message, "保存序号失败");
      setVal(String(cur));
    } finally {
      setBusy(false);
    }
  };

  const togglePin = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await api(`/albums/${a.code}`, { method: "PATCH", json: { pinned: !a.pinned } });
      refresh();
    } catch (e) {
      await dlg.alert((e as Error).message, "置顶失败");
    } finally {
      setBusy(false);
    }
  };

  const step = (d: number) => setVal(String(Math.max(1, (valid ? n : cur) + d)));
  const btn = "btn !px-1.5 !py-0.5 text-xs leading-none";

  return (
    <div
      className={`flex shrink-0 flex-wrap items-center gap-1 ${compact ? "pr-2" : "px-2 py-1.5"}`}
      style={compact ? undefined : { borderTop: "1px solid color-mix(in srgb, var(--border) 70%, transparent)" }}
      onClick={(e) => e.stopPropagation()}
    >
      <button
        className={`${btn} ${a.pinned ? "btn-primary" : ""}`}
        onClick={() => void togglePin()}
        disabled={busy}
        title={a.pinned ? "取消置顶" : "置顶(排在同级最前)"}
        aria-label={a.pinned ? "取消置顶" : "置顶"}
        aria-pressed={!!a.pinned}
      >
        📌
      </button>
      <button className={btn} onClick={() => step(-1)} disabled={busy} title="序号 −1" aria-label="序号减一">−</button>
      <input
        className="field !w-12 !min-h-0 !px-1 !py-0.5 text-center text-xs"
        inputMode="numeric"
        value={val}
        onChange={(e) => setVal(e.target.value.replace(/[^0-9]/g, "").slice(0, 7))}
        onKeyDown={(e) => {
          if (e.key === "Enter") void save();
        }}
        aria-label="文件夹序号"
        title="文件夹序号(小的靠前)"
      />
      <button className={btn} onClick={() => step(1)} disabled={busy} title="序号 +1" aria-label="序号加一">＋</button>
      {dirty && (
        <button className={`${btn} btn-primary`} onClick={() => void save()} disabled={busy} title="保存序号:原位置及其后的文件夹序号自动 +1">
          保存
        </button>
      )}
    </div>
  );
}
