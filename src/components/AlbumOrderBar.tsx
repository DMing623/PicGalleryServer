"use client";
// SPDX-License-Identifier: MIT

import { Icon } from "./Icon";
import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { useDialog } from "./DialogProvider";
import type { AlbumDto } from "./AlbumActions";

/**
 * 文件夹表面的「序号 / 置顶」控件(仅具备 album.manage 的账户渲染,放在相册卡片 / 列表行的链接之外)。
 * - 置顶:立即切换(置顶文件夹排在同级最前,置顶组内仍按序号);
 * - 序号:有效范围 1..N(N = 同级文件夹总数),输入 / − / ＋ 都会被限制在范围内;
 *   出现「保存」后点击才生效:该文件夹被放到第 n 位,其它文件夹自动让位,序号始终连续(服务端 `POST /albums/:code/order`)。
 * 序号只作用于文件夹排序,与底栏的文件筛选 / 排序无关。
 *
 * 两种外观:默认(卡片)是卡片底部的一条工具栏;`inline`(列表行)降级为与「N 项 · 大小」同级的说明文字风格二级标题。
 */
export default function AlbumOrderBar({ a, inline = false }: { a: AlbumDto; inline?: boolean }) {
  const dlg = useDialog();
  const cur = a.sortOrder ?? 0;
  const max = Math.max(1, a.siblings ?? 1, cur);
  const [val, setVal] = useState(String(cur));
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setVal(String(cur));
  }, [cur]);

  const n = Number(val);
  const valid = val.trim() !== "" && Number.isInteger(n) && n >= 1;
  const dirty = valid && n !== cur;
  const refresh = () => window.dispatchEvent(new Event("pgs:albums"));
  const clamp = (v: number) => Math.min(max, Math.max(1, v));

  const save = async () => {
    if (!dirty || busy) return;
    setBusy(true);
    try {
      await api(`/albums/${a.code}/order`, { method: "POST", json: { order: clamp(n) } });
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

  const step = (d: number) => setVal(String(clamp((valid ? n : cur) + d)));
  const onInput = (raw: string) => {
    const digits = raw.replace(/[^0-9]/g, "").slice(0, 7);
    // 超过同级总数时自动回落到最大值
    setVal(digits !== "" && Number(digits) > max ? String(max) : digits);
  };
  const input = (
    <input
      className={inline ? "w-8 border-b border-dashed bg-transparent px-0 text-center text-xs outline-none focus:border-solid" : "field !w-12 !min-h-0 !px-1 !py-0.5 text-center text-xs"}
      style={inline ? { borderColor: "var(--border)", color: "inherit" } : undefined}
      inputMode="numeric"
      value={val}
      onChange={(e) => onInput(e.target.value)}
      onBlur={() => {
        if (!valid) setVal(String(cur));
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") void save();
      }}
      aria-label="文件夹序号"
      title={`文件夹序号(1 ~ ${max},小的靠前)`}
    />
  );

  if (inline) {
    // 说明文字风格:小号灰字,按钮是文字链接,与「N 项 · 大小」同一视觉层级
    const link = "cursor-pointer rounded px-1 text-xs hover:underline disabled:cursor-default disabled:opacity-50";
    return (
      <div
        className="muted mt-1 flex flex-wrap items-center gap-x-1 gap-y-0.5 pl-[3.75rem] text-xs"
        onClick={(e) => e.stopPropagation()}
      >
        <span>序号</span>
        <button className={link} onClick={() => step(-1)} disabled={busy || (valid ? n : cur) <= 1} title="序号 −1" aria-label="序号减一">−</button>
        {input}
        <button className={link} onClick={() => step(1)} disabled={busy || (valid ? n : cur) >= max} title="序号 +1" aria-label="序号加一">＋</button>
        <span>/ {max}</span>
        {dirty && (
          <button className={`${link} font-medium`} style={{ color: "var(--accent)" }} onClick={() => void save()} disabled={busy} title="保存序号:该文件夹移到此位置,其它文件夹自动顺延">
            保存
          </button>
        )}
        <span aria-hidden>·</span>
        <button
          className={link}
          style={a.pinned ? { color: "var(--accent)" } : undefined}
          onClick={() => void togglePin()}
          disabled={busy}
          title={a.pinned ? "取消置顶" : "置顶(排在同级最前)"}
          aria-pressed={!!a.pinned}
        >
          {a.pinned ? "已置顶" : "置顶"}
        </button>
      </div>
    );
  }

  const btn = "btn !px-1.5 !py-0.5 text-xs leading-none";
  return (
    <div
      className="flex shrink-0 flex-wrap items-center gap-1 px-2 py-1.5"
      style={{ borderTop: "1px solid color-mix(in srgb, var(--border) 70%, transparent)" }}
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
        <Icon name="pin" />
      </button>
      <button className={btn} onClick={() => step(-1)} disabled={busy || (valid ? n : cur) <= 1} title="序号 −1" aria-label="序号减一">−</button>
      {input}
      <button className={btn} onClick={() => step(1)} disabled={busy || (valid ? n : cur) >= max} title="序号 +1" aria-label="序号加一">＋</button>
      <span className="muted text-xs">/ {max}</span>
      {dirty && (
        <button className={`${btn} btn-primary`} onClick={() => void save()} disabled={busy} title="保存序号:该文件夹移到此位置,其它文件夹自动顺延">
          保存
        </button>
      )}
    </div>
  );
}
