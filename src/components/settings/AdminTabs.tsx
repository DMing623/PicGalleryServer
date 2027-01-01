"use client";
// SPDX-License-Identifier: MIT

import { Icon } from "../Icon";
import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "@/lib/api";
import { clearVisibleInterval, deferWhileScrolling, keepStable, visibleInterval } from "@/lib/perf";
import { ACTOR_DEFS, type Actor } from "@/lib/perms";
import { bytes, dateTime } from "@/lib/format";
import AlbumActions, { type AlbumDto } from "../AlbumActions";
import AlbumField from "../AlbumField";
import { useApp } from "../AppProvider";
import DirTree from "../DirTree";
import { useDialog } from "../DialogProvider";
import WebdavConnections from "./WebdavConnections";
import WebdavMountDialog from "./WebdavMountDialog";
import { useBodyLock } from "@/lib/modal-lock";

/* ============ 相册管理 + 目录挂载 ============ */

function MountDialog({ albums, onClose, onDone }: { albums: AlbumDto[]; onClose: () => void; onDone: () => void }) {
  const [path, setPath] = useState("");
  const [locate, setLocate] = useState<{ path: string; tick: number } | null>(null);
  const [name, setName] = useState("");
  const [parentAlbum, setParentAlbum] = useState("");
  const [recursive, setRecursive] = useState(true);
  const [readonly, setReadonly] = useState(true);
  const [visibility, setVisibility] = useState("private");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [mounted, setMounted] = useState(false);

  /** 已登记的挂载根目录(树里据此标记「已挂载」并禁止重叠选择) */
  const mountedPaths = useMemo(() => albums.filter((x) => x.kind === "mounted" && x.rootPath).map((x) => x.rootPath as string), [albums]);

  /** 手动输入路径:选中并让文件树展开到该目录 */
  function goto() {
    const p = path.trim();
    if (!p) return;
    setErr("");
    setLocate({ path: p, tick: Date.now() });
  }

  // 弹窗打开期间锁定页面滚动,避免背景跟着滑
  useBodyLock();
  useEffect(() => {
    setMounted(true);
  }, []);

  // Esc 关闭
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [onClose]);

  async function mount() {
    if (!path.trim()) return;
    setBusy(true);
    try {
      await api("/albums/mount", { method: "POST", json: { path: path.trim(), name: name || undefined, parent: parentAlbum || null, recursive, visibility, readonly } });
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

  const panel = (
    <div
      className="fixed inset-0 z-[120]"
      style={{
        // 顶部让出「状态栏 + 顶部搜索栏」,底部让出「底部工具栏」:
        // 弹窗严格落在两条栏之间,不再压住顶栏/底栏,也不需要 marginBottom 之类的位移 hack。
        paddingTop: "calc(env(safe-area-inset-top, 0px) + 1mm + 36px + 8px)",
        paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 14px + 40px + 8px)",
        paddingLeft: "0.5rem",
        paddingRight: "0.5rem",
      }}
    >
      {/* 背景遮罩:模糊 + 压暗,让背后的相册列表彻底虚化 */}
      <div
        className="absolute inset-0 transition-opacity duration-200"
        style={{ background: "color-mix(in srgb, var(--fg) 28%, transparent)", backdropFilter: "blur(14px) saturate(1.2)", WebkitBackdropFilter: "blur(14px) saturate(1.2)", opacity: mounted ? 1 : 0 }}
        onClick={onClose}
      />
      <div
        className="glass-strong relative mx-auto flex h-full w-full max-w-xl flex-col overflow-hidden rounded-3xl shadow-2xl transition-all duration-200"
        style={{ opacity: mounted ? 1 : 0, transform: mounted ? "none" : "translateY(10px) scale(0.985)" }}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="挂载服务器目录为相册"
      >
        <div className="shrink-0 px-5 pt-4">
          <div className="mb-1 flex items-center gap-2">
            <h2 className="text-lg font-semibold">挂载服务器目录为相册</h2>
            <button className="btn ml-auto !py-1 text-xs" onClick={onClose} aria-label="关闭">
              ✕
            </button>
          </div>
          <p className="muted mb-2 text-xs">目录内的图片/视频会就地建立索引(不复制原文件);子目录自动生成嵌套子相册。</p>
        </div>
        {/* 可滚动内容区:min-h-0 + flex-1 让它在弹窗内独立滚动,而不是撑高整个弹窗 */}
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5" style={{ WebkitOverflowScrolling: "touch" }}>
          <DirTree selected={path} mountedPaths={mountedPaths} locate={locate} onSelect={(p) => { setPath(p); setErr(""); }} />
          <div className="mt-2 flex gap-2">
            <input className="field" value={path} onChange={(e) => setPath(e.target.value)} onKeyDown={(e) => e.key === "Enter" && goto()} placeholder="已选目录,也可手动输入绝对路径后回车定位,如 /mnt/photos" />
            <button className="btn shrink-0" onClick={goto} disabled={!path.trim()}>定位</button>
          </div>
          <div className="mt-3 grid gap-3 pb-2 sm:grid-cols-2">
            <label className="text-sm">
              <span className="muted mb-1 block text-xs">相册名称(默认取目录名)</span>
              <input className="field" value={name} onChange={(e) => setName(e.target.value)} placeholder={path.split("/").filter(Boolean).pop() ?? ""} />
            </label>
            <div className="text-sm">
              <span className="muted mb-1 block text-xs">放在哪个相册下(嵌套)</span>
              <AlbumField
                albums={albums}
                value={parentAlbum}
                onChange={setParentAlbum}
                rootLabel="顶层"
                title="选择挂载到哪个相册下"
                description="点左侧小箭头展开 / 收起子文件夹,点文件夹名选中。挂载只改变相册的层级位置,不会移动服务器上的物理目录。"
                allowReadonly
              />
            </div>
            <label className="text-sm">
              <span className="muted mb-1 block text-xs">可见性</span>
              <select className="field" value={visibility} onChange={(e) => setVisibility(e.target.value)}>
                <option value="private">私有(仅登录用户)</option>
                <option value="public">公开(游客可见缩略图)</option>
              </select>
            </label>
            <div className="flex flex-col gap-2 pt-1 sm:pt-5">
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={recursive} onChange={(e) => setRecursive(e.target.checked)} /> 子目录生成嵌套相册
              </label>
              <label className="flex items-center gap-2 text-sm" title="只读时本系统不会写入、移动或删除该目录下的文件">
                <input type="checkbox" checked={readonly} onChange={(e) => setReadonly(e.target.checked)} /> 只读挂载(推荐)
              </label>
            </div>
          </div>
          {err && <p className="pb-2 text-sm text-red-600">{err}</p>}
        </div>
        <div className="shrink-0 border-t border-line/60 px-5 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="muted min-w-0 flex-1 truncate text-xs">{path ? `将挂载:${path}` : "请在上方目录树中选择要挂载的目录"}</span>
            <button className="btn shrink-0" onClick={onClose}>取消</button>
            <button className="btn btn-primary shrink-0" disabled={busy || !path.trim()} onClick={mount}>挂载并扫描</button>
          </div>
        </div>
      </div>
    </div>
  );

  // 必须 portal 到 body:弹窗若留在带 backdrop-filter 的祖先里,fixed 会以该祖先为包含块而塌陷
  return typeof document === "undefined" ? panel : createPortal(panel, document.body);
}

export function AlbumManager({ active = true }: { active?: boolean }) {
  const { can } = useApp();
  const dlg = useDialog();
  const [albums, setAlbums] = useState<AlbumDto[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [mountOpen, setMountOpen] = useState(false);
  const [davOpen, setDavOpen] = useState(false);
  const [err, setErr] = useState("");
  /** 当前所在文件夹路径(相册代码链);空 = 顶层 */
  const [path, setPath] = useState<string[]>([]);

  const load = useCallback(async () => {
    try {
      const next = (await api<{ albums: AlbumDto[] }>("/albums")).albums;
      setAlbums((prev) => keepStable(prev, next)); // 轮询拿到相同数据时保持引用,整张列表不重渲染
      setErr("");
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      // 首次请求返回后才允许显示"还没有相册",避免加载期间闪一下空状态
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    void load();
    const onChanged = () => void load();
    window.addEventListener("pgs:albums", onChanged);
    return () => window.removeEventListener("pgs:albums", onChanged);
  }, [load]);

  useEffect(() => {
    if (!active) return;
    const h = deferWhileScrolling(() => {
      if (typeof document === "undefined" || document.visibilityState !== "hidden") return load();
    });
    const t = visibleInterval(h, 5000); // 切回标签页时自动补跑一次,不再重复监听 visibilitychange
    return () => clearVisibleInterval(t);
  }, [load, active]);

  const byCode = useMemo(() => new Map(albums.map((a) => [a.code, a])), [albums]);

  /** 预计算每个父相册下的直接子相册数量,避免列表渲染时 O(N^2) 过滤 */
  const childCountMap = useMemo(() => {
    const m = new Map<string, number>();
    for (const a of albums) {
      if (a.parent) m.set(a.parent, (m.get(a.parent) ?? 0) + 1);
    }
    return m;
  }, [albums]);

  /**
   * 依据最新相册树校准当前面包屑路径:
   * - 若当前相册或其祖先被删除,回退到路径上最近仍存在的祖先(直至顶层);
   * - 若相册被移动(父级改变),按实际 parent 链重建完整祖先路径,避免面包屑与当前层级失步。
   */
  const activePath = useMemo(() => {
    if (!loaded || path.length === 0) return path;
    let target: AlbumDto | undefined;
    for (let i = path.length - 1; i >= 0; i--) {
      const hit = byCode.get(path[i]);
      if (hit) {
        target = hit;
        break;
      }
    }
    if (!target) return [];
    const chain: string[] = [];
    const seen = new Set<string>();
    let cur: AlbumDto | undefined = target;
    while (cur && !seen.has(cur.code) && chain.length < 64) {
      seen.add(cur.code);
      chain.unshift(cur.code);
      cur = cur.parent ? byCode.get(cur.parent) : undefined;
    }
    return chain;
  }, [loaded, path, byCode]);

  useEffect(() => {
    if (!loaded) return;
    if (activePath.length !== path.length || activePath.some((c, i) => c !== path[i])) {
      setPath(activePath);
    }
  }, [loaded, activePath, path]);

  /** 只显示当前层级的相册(子相册默认隐藏,点文件夹图标进入) */
  const current = useMemo(() => {
    const parent = activePath.length ? activePath[activePath.length - 1] : null;
    return albums.filter((a) => (a.parent ?? null) === parent);
  }, [albums, activePath]);

  const crumbs = useMemo(() => activePath.map((c) => byCode.get(c)).filter((a): a is AlbumDto => !!a), [activePath, byCode]);

  const childCount = useCallback((code: string) => childCountMap.get(code) ?? 0, [childCountMap]);

  async function create() {
    const name = await dlg.prompt({ title: "新建相册", label: "相册名称", placeholder: "例如:旅行", confirmText: "创建", validate: (v) => (v ? (v.length > 80 ? "名称过长(最多 80 字)" : null) : "请输入相册名称") });
    if (!name) return;
    const parent = activePath.length ? activePath[activePath.length - 1] : null;
    try {
      await api("/albums", { method: "POST", json: { name, visibility: "private", parent } });
      await load();
      window.dispatchEvent(new Event("pgs:albums"));
    } catch (e) {
      await dlg.alert((e as Error).message, "操作失败");
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <button className="btn btn-primary" onClick={create}>＋ 新建受管相册</button>
        {can("album.mount") && <button className="btn" onClick={() => setMountOpen(true)}><Icon name="folderOpen" /> 挂载服务器目录</button>}
        {can("album.mount") && <button className="btn" onClick={() => setDavOpen(true)}><Icon name="cloud" /> 挂载 WebDAV</button>}
        <span className="muted text-xs">受管相册 = 文件保存在数据目录;挂载相册 = 就地索引服务器上的已有目录;WebDAV 相册 = 索引远端 WebDAV 目录。此处不提供文件预览,只展示文件夹属性相册。</span>
      </div>
      {err && <p className="text-sm text-red-600">{err}</p>}

      {/* 文件夹式导航:只显示当前层级的相册,子相册需点击文件夹图标进入 */}
      <div className="panel flex flex-wrap items-center gap-1 overflow-hidden rounded-2xl px-3 py-2 text-sm">
        <button className="shrink-0 hover:underline" onClick={() => setPath([])}>全部相册</button>
        {crumbs.map((c, i) => (
          <span key={c.code} className="flex min-w-0 items-center gap-1">
            <span className="muted shrink-0">/</span>
            <button className="min-w-0 break-all text-left hover:underline" onClick={() => setPath(activePath.slice(0, i + 1))}>{c.name}</button>
          </span>
        ))}
        {activePath.length > 0 && (
          <button className="btn ml-auto shrink-0 !px-2 !py-0.5 text-xs" onClick={() => setPath(activePath.slice(0, -1))}><Icon name="arrowUp" size={12} /> 上一级</button>
        )}
      </div>

      <div className="space-y-2">
        {current.map((a) => {
          const kids = childCount(a.code);
          return (
            <div key={a.code} className="panel cv-item overflow-hidden rounded-2xl p-3">
              <div className="flex flex-wrap items-center gap-2">
                {kids > 0 ? (
                  <button
                    className="grid h-6 w-6 shrink-0 place-items-center rounded-md hover:bg-black/10"
                    title={`进入「${a.name}」查看 ${kids} 个子相册`}
                    aria-label={`进入 ${a.name}`}
                    onClick={() => setPath([...activePath, a.code])}
                  >
                    <Icon name="folder" size={16} />
                  </button>
                ) : (
                  <span className="grid h-6 w-6 shrink-0 place-items-center opacity-45" title="没有子相册"><Icon name="file" size={14} /></span>
                )}
                <span className="min-w-0 break-all font-medium">{a.name}</span>
                <span className="chip">{a.visibility === "public" ? "公开" : "私有"}</span>
                <span className="chip">{a.kind === "mounted" ? (a.readonly ? "挂载·只读" : "挂载·可写") : a.storage === "webdav" ? (a.readonly ? "WebDAV·只读" : "WebDAV·可写") : "受管·本地"}</span>
                <code className="muted text-xs">{a.code}</code>
                <span className="muted text-xs">{a.counts.media} 项 · {bytes(a.counts.size)}</span>
                {kids > 0 && (
                  <button className="chip cursor-pointer" onClick={() => setPath([...activePath, a.code])}>{kids} 个子相册 ›</button>
                )}
                {a.counts.pending > 0 && <span className="chip">处理中 {a.counts.pending}</span>}
                {a.counts.failed > 0 && <span className="chip" style={{ color: "#c0392b" }}>失败 {a.counts.failed}</span>}
              </div>
              {a.rootPath && <p className="muted mt-0.5 break-all text-xs"><Icon name="folderOpen" size={12} /> {a.rootPath}{a.lastScanAt && ` · 上次扫描 ${dateTime(a.lastScanAt)}`}</p>}
              <div className="mt-2"><AlbumActions album={a} onChanged={load} /></div>
            </div>
          );
        })}
        {!current.length && (
          <p className="muted text-sm">
            {!loaded ? "加载中…" : activePath.length ? "该相册下没有子相册。" : "还没有相册。"}
          </p>
        )}
      </div>
      {can("album.mount") && <WebdavConnections reloadKey={albums.length} />}
      {mountOpen && <MountDialog albums={albums} onClose={() => setMountOpen(false)} onDone={load} />}
      {davOpen && <WebdavMountDialog albums={albums} onClose={() => setDavOpen(false)} onDone={load} />}
    </div>
  );
}

/* ============ 下载密钥 ============ */

interface KeyRow { id: string; hint: string; label: string; expiresAt: string | null; createdAt: string; lastUsedAt: string | null; useCount: number; expired: boolean; rotating?: boolean; scope: "global" | "file"; mediaId: string | null; filename: string | null }

export function KeysTab() {
  const [keys, setKeys] = useState<KeyRow[]>([]);
  const [key, setKey] = useState("");
  const [label, setLabel] = useState("");
  const [expires, setExpires] = useState("never");
  const [hours, setHours] = useState(72);
  const [created, setCreated] = useState("");
  const [copied, setCopied] = useState(false);
  const [err, setErr] = useState("");

  const load = useCallback(() => api<{ keys: KeyRow[] }>("/keys").then((r) => setKeys(r.keys)).catch((e) => setErr(e.message)), []);
  useEffect(() => void load(), [load]);

  async function create() {
    setErr("");
    try {
      const r = await api<{ key: string }>("/keys", { method: "POST", json: { key: key || undefined, label, expires, ttlHours: expires === "custom" ? hours : undefined } });
      setCreated(r.key);
      setKey("");
      setLabel("");
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  return (
    <div className="space-y-4">
      <section className="panel rounded-2xl p-5">
        <h2 className="mb-1 font-semibold">设置下载密钥</h2>
        <p className="muted mb-3 text-xs">游客通过文件链接只能获得缩略图/预览图;在链接后追加 <code>?key=密钥</code> 才能下载服务器原图/原分辨率视频。选择 24 小时后过期的密钥会被自动删除。全局密钥对所有文件有效;如只想分享某一个文件,请在该文件详情页的「文件链接」里生成<b>单文件临时链接</b>(下方列表中标为「单文件」)。全局密钥不能与有效期内的单文件密钥相同。</p>
        <div className="grid gap-3 sm:grid-cols-4">
          <input className="field sm:col-span-2" placeholder="自定义密钥(留空自动生成,16-128 位字母数字_-)" value={key} onChange={(e) => setKey(e.target.value)} />
          <input className="field" placeholder="备注标签(可选)" value={label} onChange={(e) => setLabel(e.target.value)} />
          <select className="field" value={expires} onChange={(e) => setExpires(e.target.value)}>
            <option value="never">永不过期</option>
            <option value="24h">24 小时后过期并删除</option>
            <option value="custom">自定义小时数</option>
          </select>
          {expires === "custom" && <input className="field" type="number" min={1} value={hours} onChange={(e) => setHours(Number(e.target.value))} />}
        </div>
        <button className="btn btn-primary mt-3" onClick={create}>创建 / 更新密钥</button>
        {err && <p className="mt-2 text-sm text-red-600">{err}</p>}
        {created && (
          <div className="mt-3 rounded-xl p-3 text-sm" style={{ background: "color-mix(in srgb, var(--accent) 14%, transparent)" }}>
            密钥(仅此一次显示,请妥善保存):<code className="select-all break-all font-semibold">{created}</code>
            <button
              className="btn ml-2 !py-0.5 text-xs"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(created);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                } catch {
                  /* 剪贴板不可用时静默失败 */
                }
              }}
            >
              {copied ? "✓ 已复制" : "复制"}
            </button>
          </div>
        )}
      </section>
      <section className="panel rounded-2xl p-5">
        <h2 className="mb-2 font-semibold">已有密钥</h2>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="muted text-xs"><tr><th className="py-1">提示</th><th>范围</th><th>标签</th><th>过期时间</th><th>使用次数</th><th>最近使用</th><th /></tr></thead>
            <tbody>
              {keys.map((k) => (
                <tr key={k.id} className="border-t border-line/40">
                  <td className="py-1.5"><code>{k.hint}</code></td>
                  <td>{k.scope === "file" ? <span title={k.mediaId ?? ""}>单文件{k.filename ? `:${k.filename}` : "(文件已删除)"}</span> : "全局"}</td>
                  <td>{k.label || "—"}</td>
                  <td>{k.expiresAt ? (k.expired ? "已过期" : dateTime(k.expiresAt)) : "永不过期"}{k.rotating && <span className="muted ml-1 text-xs">(轮换中)</span>}</td>
                  <td>{k.useCount}</td>
                  <td>{k.lastUsedAt ? dateTime(k.lastUsedAt) : "—"}</td>
                  <td className="whitespace-nowrap text-right">
                    {k.scope === "global" && !k.rotating && !k.expired && (
                      <button className="btn mr-1 !py-0.5 text-xs" title="生成新密钥,旧密钥再保留 24 小时" onClick={async () => { setErr(""); try { const r = await api<{ key: string }>("/keys", { method: "POST", json: { rotate: true, id: k.id, keepHours: 24 } }); setCreated(r.key); await load(); } catch (e) { setErr((e as Error).message); } }}>轮换</button>
                    )}
                    <button className="btn btn-danger !py-0.5 text-xs" onClick={async () => { await api(`/keys/${k.id}`, { method: "DELETE" }); await load(); }}>删除</button>
                  </td>
                </tr>
              ))}
              {!keys.length && <tr><td colSpan={7} className="muted py-3 text-center">暂无密钥</td></tr>}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

/* ============ 用户 ============ */

interface UserRow { id: string; username: string; role: string; disabled: boolean; source: string; createdAt: string; lastLoginAt: string | null }

/** 称号显示名:「浏览者(viewer)」 */
const roleName = (r: string) => (ACTOR_DEFS[r as Actor] ? `${ACTOR_DEFS[r as Actor].label}(${r})` : r);

export function UsersTab() {
  const dlg = useDialog();
  const { me } = useApp();
  const [users, setUsers] = useState<UserRow[]>([]);
  const [roles, setRoles] = useState<string[]>([]);
  // 只有管理员能创建/授予管理员称号(服务端同样校验)
  const assignable = me?.user?.role === "admin" ? roles : roles.filter((r) => r !== "admin");
  const [f, setF] = useState({ username: "", password: "", role: "viewer" });
  const [err, setErr] = useState("");

  const load = useCallback(() => api<{ users: UserRow[]; roles: string[] }>("/users").then((r) => (setUsers(r.users), setRoles(r.roles))).catch((e) => setErr(e.message)), []);
  useEffect(() => void load(), [load]);

  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      setErr("");
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  return (
    <div className="space-y-4">
      <section className="panel rounded-2xl p-5">
        <h2 className="mb-3 font-semibold">添加用户</h2>
        <div className="grid gap-3 sm:grid-cols-4">
          <input className="field" placeholder="用户名" value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} />
          <input className="field" type="password" placeholder="密码(至少 8 位)" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} />
          <select className="field" value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })}>{assignable.map((r) => <option key={r} value={r}>{roleName(r)}</option>)}</select>
          <button className="btn btn-primary" onClick={() => act(async () => { await api("/users", { method: "POST", json: f }); setF({ username: "", password: "", role: "viewer" }); })}>添加</button>
        </div>
        <ul className="muted mt-3 space-y-0.5 text-xs">{roles.map((k) => <li key={k}><b>{ACTOR_DEFS[k as Actor]?.label ?? k}</b>:{ACTOR_DEFS[k as Actor]?.brief ?? ""}</li>)}</ul>
        <p className="muted mt-2 text-xs">每个称号具体拥有哪些功能,由管理员在「权限管理」中勾选。</p>
        {err && <p className="mt-2 text-sm text-red-600">{err}</p>}
      </section>
      <section className="panel rounded-2xl p-5">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="muted text-xs"><tr><th className="py-1">用户名</th><th>角色</th><th>来源</th><th>最近登录</th><th /></tr></thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id} className="border-t border-line/40">
                  <td className="py-1.5">{u.username} {u.disabled && <span className="chip">已禁用</span>}</td>
                  <td>
                    {u.source === "env" || u.id === me?.user?.id || (u.role === "admin" && me?.user?.role !== "admin") ? <span className="chip">{roleName(u.role)}</span> : (
                      <select className="field !w-auto !py-0.5" value={u.role} onChange={(e) => act(() => api(`/users/${u.id}`, { method: "PATCH", json: { role: e.target.value } }))}>
                        {assignable.map((r) => <option key={r} value={r}>{roleName(r)}</option>)}
                      </select>
                    )}
                  </td>
                  <td>{u.source === "env" ? "环境变量" : "接口创建"}</td>
                  <td>{u.lastLoginAt ? dateTime(u.lastLoginAt) : "—"}</td>
                  <td className="space-x-1 text-right">
                    {u.source !== "env" && !(u.role === "admin" && me?.user?.role !== "admin") && (
                      <>
                        <button className="btn !py-0.5 text-xs" onClick={async () => { const p = await dlg.prompt({ title: `重置 ${u.username} 的密码`, label: "新密码(至少 8 位)", password: true, confirmText: "重置", validate: (v) => (v.length < 8 ? "密码至少 8 位" : v.length > 200 ? "密码过长" : null) }); if (p) void act(() => api(`/users/${u.id}`, { method: "PATCH", json: { password: p } })); }}>重置密码</button>
                        {u.id !== me?.user?.id && (
                          <>
                            <button className="btn !py-0.5 text-xs" onClick={() => act(() => api(`/users/${u.id}`, { method: "PATCH", json: { disabled: !u.disabled } }))}>{u.disabled ? "启用" : "禁用"}</button>
                            <button className="btn btn-danger !py-0.5 text-xs" onClick={async () => { if (await dlg.confirm({ title: "删除用户", message: `确定删除用户「${u.username}」吗?`, confirmText: "删除", danger: true })) void act(() => api(`/users/${u.id}`, { method: "DELETE" })); }}>删除</button>
                          </>
                        )}
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

/* ============ 删除黑名单 ============ */

interface BlockRow {
  id: string;
  mediaId: string | null;
  albumId: string | null;
  albumCode: string | null;
  albumName: string | null;
  kind: string;
  filename: string;
  mime: string;
  size: number;
  storage: string;
  storageKey: string;
  note: string;
  createdBy: string | null;
  createdAt: string;
  /** 文件夹条目(整个相册文件夹被删除)的摘要;普通文件为 null */
  folder: { files: number; albums: number; size: number } | null;
}

export function BlocklistTab({ active = true }: { active?: boolean }) {
  const dlg = useDialog();
  const { can } = useApp();
  const canPurge = can("media.purge"); // 物理删除源文件仅管理员
  const [items, setItems] = useState<BlockRow[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState("");
  const [q, setQ] = useState("");

  const load = useCallback(async () => {
    try {
      const r = await api<{ items: BlockRow[] }>("/blocklist");
      setItems(r.items);
      setErr("");
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    if (active) void load();
  }, [load, active]);

  // 服务器每 10 分钟会自动清除「源文件已不存在」的记录;页面可见时每 60 秒同步一次列表
  useEffect(() => {
    if (!active) return;
    const tick = deferWhileScrolling(() => {
      return load();
    });
    const t = visibleInterval(tick, 60_000);
    return () => clearVisibleInterval(t);
  }, [load, active]);

  useEffect(() => {
    let queued = false;
    const onChanged = () => {
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        void load();
      });
    };
    window.addEventListener("pgs:changed", onChanged);
    window.addEventListener("pgs:albums", onChanged);
    return () => {
      window.removeEventListener("pgs:changed", onChanged);
      window.removeEventListener("pgs:albums", onChanged);
    };
  }, [load]);

  const shown = useMemo(() => {
    const k = q.trim().toLowerCase();
    return k ? items.filter((i) => i.filename.toLowerCase().includes(k) || i.storageKey.toLowerCase().includes(k)) : items;
  }, [items, q]);

  async function restore(it: BlockRow) {
    setBusy(it.id);
    try {
      await api(`/blocklist/${it.id}/restore`, { method: "POST" });
      await load();
      window.dispatchEvent(new Event("pgs:albums"));
      window.dispatchEvent(new Event("pgs:changed"));
      if (it.folder) await dlg.alert(`文件夹「${it.filename}」已恢复为相册,并回到原来的层级;其中的内容正在后台重新扫描入库。`, "已解除");
    } catch (e) {
      await dlg.alert((e as Error).message, "解除失败");
    } finally {
      setBusy("");
    }
  }

  async function pruneNow() {
    setBusy("prune");
    try {
      const r = await api<{ checked: number; removed: number; skipped: number }>("/blocklist/prune", { method: "POST" });
      await load();
      await dlg.alert(
        r.removed
          ? `已清除 ${r.removed} 条源文件已不存在的记录(共检测 ${r.checked} 条)。`
          : `已检测 ${r.checked} 条记录,没有发现源文件缺失的记录。${r.skipped ? `\n另有 ${r.skipped} 条因挂载目录暂不可用等原因被跳过。` : ""}`,
        "检测完成",
      );
    } catch (e) {
      await dlg.alert((e as Error).message, "检测失败");
    } finally {
      setBusy("");
    }
  }

  async function purge(it: BlockRow) {
    const msg = it.folder
      ? `将从服务器删除整个文件夹及其中的全部内容:\n${it.storageKey}\n\n此操作不可恢复。`
      : `将从服务器删除源文件:\n${it.storageKey}\n\n此操作不可恢复。`;
    if (!(await dlg.confirm({ title: it.folder ? "彻底删除文件夹" : "彻底删除源文件", message: msg, confirmText: "彻底删除", danger: true }))) return;
    setBusy(it.id);
    try {
      await api(`/blocklist/${it.id}`, { method: "DELETE" });
      await load();
    } catch (e) {
      await dlg.alert((e as Error).message, "删除失败");
    } finally {
      setBusy("");
    }
  }

  return (
    <div className="space-y-3">
      <section className="panel rounded-2xl p-5">
        <h2 className="mb-1 font-semibold">删除黑名单</h2>
        <p className="muted text-xs leading-relaxed">
          在图片/视频详情页删除时,若未勾选「同时删除服务器上的原文件」,记录会出现在这里:源文件仍保留在服务器上,但被本项目排除,挂载目录重新扫描也不会再入库。
          整个相册文件夹被删除时,这里只显示该文件夹一条记录(不逐个列出其中的文件),解除后相册回到原来的层级,其中全部内容一并恢复。
          点击「解除」即可恢复记录并重新生成缩略图/预览图;点击「彻底删除」才会真正移除源文件(仅管理员)。
          服务器会定时检测源文件是否还在:文件已在服务器上被删除的记录会自动清除(挂载目录暂时不可用时不会误清)。
        </p>
        <input className="field mt-3 block w-full" placeholder="按文件名或路径筛选…" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <button className="btn" onClick={load}>↻ 刷新</button>
          <button className="btn" disabled={busy === "prune"} onClick={pruneNow} title="立即检测源文件是否还存在,清除已缺失文件的记录">
            {busy === "prune" ? "检测中…" : <><Icon name="broom" /> 清理失效记录</>}
          </button>
          <span className="muted text-xs">{loaded ? `${items.length} 条` : "加载中…"}</span>
        </div>
        {err && <p className="mt-2 text-sm text-red-600">{err}</p>}
      </section>

      <div className="space-y-2">
        {shown.map((it) => (
          <div key={it.id} className="panel cv-item overflow-hidden rounded-2xl p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 font-medium break-all">{it.filename}</span>
              <span className="chip">{it.folder && <><Icon name="folder" size={11} /> </>}{it.folder ? "文件夹" : it.kind === "video" ? "视频" : "图片"}</span>
              <span className="chip">{it.storage}</span>
              <span className="muted text-xs">{it.folder ? `${it.folder.files} 个文件${it.folder.albums > 1 ? ` · ${it.folder.albums} 个相册` : ""} · ` : ""}{bytes(it.size)}</span>
              {it.albumName || it.albumCode ? <span className="chip max-w-full break-all">{it.folder ? "所在相册" : "原相册"}:{it.albumName ?? it.albumCode}</span> : <span className="chip">{it.folder ? "顶层" : "未归类"}</span>}
            </div>
            <p className="muted mt-0.5 break-all text-xs">{it.storageKey}</p>
            <p className="muted mt-0.5 text-xs">加入时间 {dateTime(it.createdAt)}</p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              <button className="btn btn-primary !py-1 text-xs" disabled={busy === it.id} onClick={() => restore(it)}>{it.folder ? "↩ 解除并恢复相册" : "↩ 解除黑名单"}</button>
              {canPurge && (
                <button className="btn btn-danger !py-1 text-xs" disabled={busy === it.id} onClick={() => purge(it)}><Icon name="trash" size={12} /> {it.folder ? "彻底删除文件夹" : "彻底删除源文件"}</button>
              )}
            </div>
          </div>
        ))}
        {!shown.length && <p className="muted text-sm">{!loaded ? "加载中…" : items.length ? "没有匹配的记录。" : "黑名单为空。"}</p>}
      </div>
    </div>
  );
}
