"use client";
// SPDX-License-Identifier: MIT

import { Icon } from "../Icon";
import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/api";

interface Conn {
  id: string;
  url: string;
  username: string;
  derived: "local" | "webdav";
  derivedDir: string;
}

/** 相册管理底部:已挂载的 WebDAV 连接,可修改「缩略图 / 预览图」存放位置(本机 / WebDAV 某文件夹) */
export default function WebdavConnections({ reloadKey }: { reloadKey?: unknown }) {
  const [list, setList] = useState<Conn[]>([]);
  const [edit, setEdit] = useState<Record<string, Conn & { migrate: boolean }>>({});
  const [msg, setMsg] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState("");

  const load = useCallback(async () => {
    try {
      const r = await api<{ mounts: Conn[] }>("/webdav/mounts");
      setList(r.mounts);
      setEdit(Object.fromEntries(r.mounts.map((m) => [m.id, { ...m, migrate: false }])));
    } catch {
      /* 没有权限或未挂载 */
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load, reloadKey]);

  if (!list.length) return null;

  async function save(id: string) {
    const e = edit[id];
    setBusy(id);
    setMsg((m) => ({ ...m, [id]: "" }));
    try {
      const r = await api<{ migrate: { queued: number; running: boolean } | null }>(`/webdav/mounts/${id}`, {
        method: "PATCH",
        json: { derived: e.derived, derivedDir: e.derivedDir, migrate: e.migrate },
      });
      setMsg((m) => ({ ...m, [id]: r.migrate ? `已保存;后台迁移 ${r.migrate.queued} 个文件的缩略图 / 预览图${r.migrate.running ? "(已有迁移在进行)" : ""}` : "已保存(只影响之后生成的缩略图 / 预览图)" }));
      void load();
    } catch (er) {
      setMsg((m) => ({ ...m, [id]: (er as Error).message }));
    } finally {
      setBusy("");
    }
  }

  return (
    <section className="panel mt-4 rounded-2xl p-4">
      <h3 className="mb-1 text-sm font-semibold"><Icon name="cloud" /> WebDAV 连接</h3>
      <p className="muted mb-3 text-xs">缩略图 / 预览图可放本机,也可放在 WebDAV 服务器的某个文件夹(WebDAV 占大头、本机空间紧张时)。视频转码 / 高清预览缓存有容量上限,始终在本机。</p>
      <div className="space-y-3">
        {list.map((c) => {
          const e = edit[c.id] ?? { ...c, migrate: false };
          const dirty = e.derived !== c.derived || e.derivedDir !== c.derivedDir || e.migrate;
          return (
            <div key={c.id} className="rounded-xl border p-3 text-sm" style={{ borderColor: "var(--border)" }}>
              <div className="break-all font-medium">{c.url}{c.username ? ` · ${c.username}` : ""}</div>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <select className="field !w-auto" value={e.derived} onChange={(ev) => setEdit((s) => ({ ...s, [c.id]: { ...e, derived: ev.target.value as "local" | "webdav" } }))}>
                  <option value="local">缩略图 / 预览图放本机</option>
                  <option value="webdav">缩略图 / 预览图放 WebDAV 文件夹</option>
                </select>
                {e.derived === "webdav" && (
                  <input className="field min-w-0 flex-1" value={e.derivedDir} placeholder=".pgs-cache" onChange={(ev) => setEdit((s) => ({ ...s, [c.id]: { ...e, derivedDir: ev.target.value } }))} autoCapitalize="off" spellCheck={false} />
                )}
              </div>
              {e.derived === "webdav" && (
                <label className="mt-2 flex items-center gap-2 text-xs">
                  <input type="checkbox" checked={e.migrate} onChange={(ev) => setEdit((s) => ({ ...s, [c.id]: { ...e, migrate: ev.target.checked } }))} /> 同时把已有的本机缩略图 / 预览图迁到 WebDAV(后台进行,迁完释放本机空间)
                </label>
              )}
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <button className="btn btn-primary !py-1 text-xs" disabled={busy === c.id || !dirty} onClick={() => void save(c.id)}>{busy === c.id ? "保存中…" : "保存"}</button>
                {msg[c.id] && <span className="min-w-0 break-words text-xs">{msg[c.id]}</span>}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
