"use client";
// SPDX-License-Identifier: MIT

import { Icon } from "../Icon";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "@/lib/api";
import type { AlbumDto } from "../AlbumActions";
import AlbumField from "../AlbumField";
import { useBodyLock } from "@/lib/modal-lock";

/** 挂载 WebDAV:填写地址与账号 → 验证连接 → 浏览并点选远端目录 → 挂载并扫描 */
export default function WebdavMountDialog({ albums, onClose, onDone }: { albums: AlbumDto[]; onClose: () => void; onDone: () => void }) {
  const [url, setUrl] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [verified, setVerified] = useState(false);
  const [verifying, setVerifying] = useState(false);
  /** 当前浏览的远端目录(相对 WebDAV 地址,无首尾斜杠;空 = 根) */
  const [cwd, setCwd] = useState("");
  const [dirs, setDirs] = useState<string[]>([]);
  const [files, setFiles] = useState(0);
  const [loadingDir, setLoadingDir] = useState(false);
  const [name, setName] = useState("");
  const [parentAlbum, setParentAlbum] = useState("");
  const [visibility, setVisibility] = useState("private");
  const [readonly, setReadonly] = useState(true);
  const [derived, setDerived] = useState<"local" | "webdav">("local");
  const [derivedDir, setDerivedDir] = useState(".pgs-cache");
  const [note, setNote] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [shown, setShown] = useState(false);

  useBodyLock();
  useEffect(() => {
    setShown(true);
  }, []);

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [onClose]);

  const creds = { url: url.trim(), username, password };

  async function browse(path: string, first = false) {
    setErr("");
    first ? setVerifying(true) : setLoadingDir(true);
    try {
      const r = await api<{ path: string; dirs: string[]; files: number; url: string; note: string }>("/webdav/browse", { method: "POST", json: { ...creds, path } });
      // 服务器把 http 跳转到 https(或反之)时,自动采用最终可用的地址
      if (r.url && r.url !== url.trim().replace(/\/+$/, "")) setUrl(r.url);
      setNote(r.note || "");
      setCwd(r.path);
      setDirs(r.dirs);
      setFiles(r.files);
      setVerified(true);
    } catch (e) {
      if (first) setVerified(false);
      setErr((e as Error).message);
    } finally {
      setVerifying(false);
      setLoadingDir(false);
    }
  }

  function edit(setter: (v: string) => void) {
    return (e: React.ChangeEvent<HTMLInputElement>) => {
      setter(e.target.value);
      // 改动连接信息后,之前的验证与目录列表作废
      if (verified) {
        setVerified(false);
        setDirs([]);
        setCwd("");
      }
    };
  }

  async function mount() {
    setBusy(true);
    setErr("");
    try {
      await api("/albums/mount-webdav", { method: "POST", json: { ...creds, path: cwd, name: name || undefined, parent: parentAlbum || null, visibility, readonly, derived, derivedDir } });
      onDone();
      window.dispatchEvent(new Event("pgs:albums"));
      window.dispatchEvent(new Event("pgs:changed"));
      onClose();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const segs = cwd ? cwd.split("/") : [];
  const up = () => void browse(segs.slice(0, -1).join("/"));

  const panel = (
    <div
      className="fixed inset-0 z-[120]"
      style={{
        paddingTop: "calc(env(safe-area-inset-top, 0px) + 1mm + 36px + 8px)",
        paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 14px + 40px + 8px)",
        paddingLeft: "0.5rem",
        paddingRight: "0.5rem",
      }}
    >
      <div
        className="absolute inset-0 transition-opacity duration-200"
        style={{ background: "color-mix(in srgb, var(--fg) 28%, transparent)", backdropFilter: "blur(14px) saturate(1.2)", WebkitBackdropFilter: "blur(14px) saturate(1.2)", opacity: shown ? 1 : 0 }}
        onClick={onClose}
      />
      <div
        className="glass-strong relative mx-auto flex h-full w-full max-w-xl flex-col overflow-hidden rounded-3xl shadow-2xl transition-all duration-200"
        style={{ opacity: shown ? 1 : 0, transform: shown ? "none" : "translateY(10px) scale(0.985)" }}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="挂载 WebDAV"
      >
        <div className="shrink-0 px-5 pt-4">
          <div className="mb-1 flex items-center gap-2">
            <h2 className="text-lg font-semibold"><Icon name="cloud" size={18} /> 挂载 WebDAV</h2>
            <button className="btn ml-auto !py-1 text-xs" onClick={onClose} aria-label="关闭">✕</button>
          </div>
          <p className="muted mb-2 text-xs">填写 WebDAV 地址与账号并验证连接后,点选要挂载的远端目录;目录内的图片/视频会就地建立索引(不复制),子目录自动生成嵌套子相册。</p>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pb-2" style={{ WebkitOverflowScrolling: "touch" }}>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="text-sm sm:col-span-2">
              <span className="muted mb-1 block text-xs">WebDAV 地址</span>
              <input className="field" value={url} onChange={edit(setUrl)} placeholder="https://dav.example.com/ 或 https://host/remote.php/dav/files/用户名/" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
            </label>
            <label className="text-sm">
              <span className="muted mb-1 block text-xs">用户名</span>
              <input className="field" value={username} onChange={edit(setUsername)} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
            </label>
            <label className="text-sm">
              <span className="muted mb-1 block text-xs">密码</span>
              <input className="field" type="password" value={password} onChange={edit(setPassword)} autoComplete="new-password" onKeyDown={(e) => e.key === "Enter" && url.trim() && void browse("", true)} />
            </label>
          </div>
          <div className="mt-3 flex items-center gap-2">
            <button className="btn btn-primary" disabled={!url.trim() || verifying} onClick={() => void browse("", true)}>
              {verifying ? "验证中…" : verified ? "重新验证" : "验证连接"}
            </button>
            {verified && <span className="text-sm" style={{ color: "#1e8e3e" }}>✓ 连接成功</span>}
          </div>
          {note && <p className="mt-2 break-all text-xs" style={{ color: "var(--accent)" }}>{note}</p>}
          {err && <p className="mt-2 break-all text-sm text-red-600">{err}</p>}

          {verified && (
            <div className="mt-4">
              <div className="panel flex flex-wrap items-center gap-1 rounded-2xl px-3 py-2 text-sm">
                <button className="shrink-0 hover:underline" onClick={() => void browse("")}>/ 根目录</button>
                {segs.map((s, i) => (
                  <span key={i} className="flex min-w-0 items-center gap-1">
                    <span className="muted shrink-0">/</span>
                    <button className="min-w-0 break-all text-left hover:underline" onClick={() => void browse(segs.slice(0, i + 1).join("/"))}>{s}</button>
                  </span>
                ))}
                {segs.length > 0 && <button className="btn ml-auto shrink-0 !px-2 !py-0.5 text-xs" onClick={up}><Icon name="arrowUp" size={12} /> 上一级</button>}
              </div>
              <div className="panel mt-2 max-h-56 overflow-y-auto rounded-2xl p-2">
                {loadingDir ? (
                  <p className="muted px-2 py-3 text-sm">加载中…</p>
                ) : dirs.length ? (
                  dirs.map((d) => (
                    <button key={d} className="flex w-full items-center gap-2 rounded-xl px-2 py-1.5 text-left text-sm hover:bg-black/10" onClick={() => void browse(cwd ? `${cwd}/${d}` : d)}>
                      <Icon name="folder" />
                      <span className="min-w-0 flex-1 break-all">{d}</span>
                      <span className="muted shrink-0 text-xs">选择并进入 ›</span>
                    </button>
                  ))
                ) : (
                  <p className="muted px-2 py-3 text-sm">此目录下没有子文件夹(直接挂载此目录即可)。</p>
                )}
              </div>
              <p className="muted mt-1 text-xs">当前目录含 {files} 个文件、{dirs.length} 个子文件夹。点击文件夹即选中并进入,当前所在目录就是将要挂载的目录。</p>

              <div className="mt-3 grid gap-3 pb-2 sm:grid-cols-2">
                <label className="text-sm">
                  <span className="muted mb-1 block text-xs">相册名称(默认取目录名)</span>
                  <input className="field" value={name} onChange={(e) => setName(e.target.value)} placeholder={segs[segs.length - 1] ?? ""} />
                </label>
                <div className="text-sm">
                  <span className="muted mb-1 block text-xs">放在哪个相册下(嵌套)</span>
                  <AlbumField albums={albums} value={parentAlbum} onChange={setParentAlbum} rootLabel="顶层" title="选择挂载到哪个相册下" description="点文件夹名选中。挂载只改变相册的层级位置。" allowReadonly />
                </div>
                <label className="text-sm">
                  <span className="muted mb-1 block text-xs">可见性</span>
                  <select className="field" value={visibility} onChange={(e) => setVisibility(e.target.value)}>
                    <option value="private">私有(仅登录用户)</option>
                    <option value="public">公开(游客可见缩略图)</option>
                  </select>
                </label>
                <label className="flex items-center gap-2 pt-1 text-sm sm:pt-5" title="只读时本系统不会向 WebDAV 写入、移动或删除任何文件">
                  <input type="checkbox" checked={readonly} onChange={(e) => setReadonly(e.target.checked)} /> 只读挂载(推荐)
                </label>
                <div className="text-sm sm:col-span-2">
                  <span className="muted mb-1 block text-xs">缩略图 / 预览图存放位置</span>
                  <div className="flex flex-wrap items-center gap-2">
                    <select className="field !w-auto" value={derived} onChange={(e) => setDerived(e.target.value as "local" | "webdav")}>
                      <option value="local">本机(默认,浏览最快)</option>
                      <option value="webdav">WebDAV 服务器上的文件夹(节省本机空间)</option>
                    </select>
                    {derived === "webdav" && (
                      <input className="field min-w-0 flex-1" value={derivedDir} onChange={(e) => setDerivedDir(e.target.value)} placeholder=".pgs-cache" autoCapitalize="off" spellCheck={false} />
                    )}
                  </div>
                  <p className="muted mt-1 text-xs">
                    {derived === "webdav"
                      ? "生成后上传到该文件夹(相对 WebDAV 地址根目录),本机不保留副本;需要账号有写权限,与「只读挂载」无关。文件夹名以 . 开头时扫描会自动忽略。视频转码 / 高清预览缓存有容量上限,始终放本机。之后可在「相册管理」里修改。"
                      : "缩略图与预览图保存在本机 DATA_DIR/derived。WebDAV 占大头、本机空间紧张时可改放 WebDAV。视频转码 / Fast Start / 高清预览是有容量上限的本机缓存(超限自动淘汰最久未用的),不随此选项迁移。"}
                  </p>
                </div>
              </div>
            </div>
          )}
        </div>
        <div className="shrink-0 border-t border-line/60 px-5 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="muted min-w-0 flex-1 truncate text-xs">{verified ? `将挂载:/${cwd}` : "请先验证连接"}</span>
            <button className="btn shrink-0" onClick={onClose}>取消</button>
            <button className="btn btn-primary shrink-0" disabled={busy || !verified} onClick={mount}>{busy ? "挂载中…" : "挂载并扫描"}</button>
          </div>
        </div>
      </div>
    </div>
  );

  return typeof document === "undefined" ? panel : createPortal(panel, document.body);
}
