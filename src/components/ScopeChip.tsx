"use client";
// SPDX-License-Identifier: MIT

import { Icon } from "./Icon";
import { memo, useEffect, useState } from "react";
import { api } from "@/lib/api";
import { LazyAlbumPickerDialog as AlbumPickerDialog } from "./lazy";
import { navigateApp } from "./AppProvider";

/** 会话级相册名缓存(相册重命名/删除时由 `pgs:albums` 事件触发刷新) */
const nameCache = new Map<string, string>();

/**
 * 顶栏搜索框右侧的范围标签:
 *  - 不在具体相册内显示「全局」,在相册内显示该相册的名字(过长时省略号截断,不撑破顶栏,完整名字在悬浮提示里);
 *  - 点击弹出相册文件夹树(与图库「移动」同款对话框),选中文件夹后点「打开」,图库/相册页面跳转到该相册的内容;
 *    顶部的「全局」根项用于回到全局范围。
 */
const ScopeChip = memo(function ScopeChip({ scope, homeHref }: { scope: string | null; homeHref: string }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState<string | null>(scope ? (nameCache.get(scope) ?? null) : null);

  useEffect(() => {
    if (!scope || scope === "_unsorted") {
      setName(null);
      return;
    }
    let alive = true;
    setName(nameCache.get(scope) ?? null);
    const load = () =>
      api<{ name: string }>(`/albums/${encodeURIComponent(scope)}`)
        .then((d) => {
          nameCache.set(scope, d.name);
          if (alive) setName(d.name);
        })
        .catch(() => undefined);
    if (!nameCache.has(scope)) void load();
    const onAlbums = () => void load();
    window.addEventListener("pgs:albums", onAlbums);
    return () => {
      alive = false;
      window.removeEventListener("pgs:albums", onAlbums);
    };
  }, [scope]);

  const label = !scope ? "全局" : scope === "_unsorted" ? "未归类" : (name ?? "当前相册");

  return (
    <>
      <button
        type="button"
        className="chip scope-chip shrink-0"
        onClick={() => setOpen(true)}
        title={`${scope ? `当前相册:${label}` : "当前范围:全局"}(点击选择相册文件夹并打开)`}
        aria-haspopup="dialog"
        aria-label={`${scope ? "当前相册" : "全局"}:${label},点击选择相册`}
      >
        <Icon name={scope ? "folder" : "globe"} size={13} />
        <span className="scope-chip-text">{label}</span>
        <span aria-hidden className="shrink-0 opacity-70">▾</span>
      </button>
      {open && (
        <AlbumPickerDialog
          title="选择要打开的相册"
          description="点击相册文件夹选中,再点「打开」,页面会切换为只显示该相册里的内容;选「全局」则回到所有相册。"
          initialCode={scope && scope !== "_unsorted" ? scope : null}
          initialRoot={!scope}
          currentCode={scope && scope !== "_unsorted" ? scope : null}
          allowReadonly
          rootLabel="全局(所有相册)"
          confirmLabel="打开"
          busyLabel="正在打开…"
          onConfirm={async (code) => {
            setOpen(false);
            navigateApp(code ? `/albums/${encodeURIComponent(code)}` : homeHref);
          }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
});

export default ScopeChip;
