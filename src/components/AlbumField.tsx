"use client";
// SPDX-License-Identifier: MIT

import { Icon } from "./Icon";
import { useMemo, useState } from "react";
import { LazyAlbumPickerDialog as AlbumPickerDialog } from "./lazy";

/** 字段显示所需的最小相册信息(UploadDialog 的 AlbumLite、相册管理的 AlbumDto 都满足) */
export interface AlbumFieldItem {
  code: string;
  name: string;
  parent: string | null;
  kind: string;
  storage: string;
  readonly?: boolean;
}

/**
 * 「选择相册」表单字段:取代原生 `<select>`(浏览器的下拉会把所有层级一次性全部展开,层级多时无法收起、很难选)。
 * 外观是一个只读输入框,显示当前选中相册的完整路径;点击后弹出内置的可展开 / 收起文件树(`AlbumPickerDialog`,
 * 默认只展开已选相册的祖先链并滚动到它)。`value === ""` 表示根(`rootLabel`,如「未归类」或「顶层」)。
 */
export default function AlbumField({
  albums,
  value,
  onChange,
  rootLabel,
  title,
  description,
  disabled = false,
  allowReadonly = false,
}: {
  albums: AlbumFieldItem[];
  value: string;
  onChange: (code: string) => void;
  rootLabel: string;
  /** 文件树对话框标题 */
  title: string;
  description?: string;
  disabled?: boolean;
  allowReadonly?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const byCode = useMemo(() => new Map(albums.map((a) => [a.code, a])), [albums]);

  const cur = value ? byCode.get(value) : undefined;
  const path = useMemo(() => {
    if (!value) return [] as string[];
    const names: string[] = [];
    let c = byCode.get(value);
    let guard = 0;
    while (c && guard++ < 64) {
      names.unshift(c.name);
      c = c.parent ? byCode.get(c.parent) : undefined;
    }
    return names;
  }, [value, byCode]);

  const label = !value ? rootLabel : path.length ? path.join(" / ") : "加载中…";
  const last = path.length ? path[path.length - 1] : null;
  const head = path.length > 1 ? path.slice(0, -1).join(" / ") : "";

  return (
    <>
      <button
        type="button"
        className="field flex w-full items-center gap-2 text-left disabled:cursor-not-allowed disabled:opacity-60"
        onClick={() => setOpen(true)}
        disabled={disabled}
        aria-haspopup="dialog"
        title={label}
      >
        <span className="shrink-0 text-base" aria-hidden>
          <Icon name={value ? "folder" : "home"} />
        </span>
        <span className="min-w-0 flex-1 truncate">
          {head && <span className="muted">{head} / </span>}
          <span className="font-medium">{last ?? label}</span>
        </span>
        {cur?.kind === "mounted" && <span className="chip shrink-0">目录{cur.readonly ? "·只读" : ""}</span>}
        {cur && cur.kind !== "mounted" && cur.storage === "webdav" && <span className="chip shrink-0">WebDAV</span>}
        <span className="muted shrink-0 text-xs" aria-hidden>
          选择 ▾
        </span>
      </button>
      {open && (
        <AlbumPickerDialog
          title={title}
          description={description}
          initialCode={value || null}
          initialRoot={!value}
          rootLabel={rootLabel}
          allowReadonly={allowReadonly}
          expandMode="path"
          confirmLabel="选定"
          onConfirm={async (code) => {
            onChange(code ?? "");
            setOpen(false);
          }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
