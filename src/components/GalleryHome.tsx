"use client";
// SPDX-License-Identifier: MIT

import { Icon } from "./Icon";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "@/lib/api";
import { dayRangeIso } from "@/lib/tzday";
import type { AlbumDto } from "./AlbumActions";
import { LazyAlbumPickerDialog as AlbumPickerDialog } from "./lazy";
import { useApp } from "./AppProvider";
import { FolderManager, type FolderList } from "./Favorites";
import Gallery, { type GallerySource } from "./Gallery";
import TimelinePicker, { rangeLabel } from "./TimelinePicker";
import ViewBall, { type HomeMode } from "./ViewBall";

/**
 * 图库首页(底栏「图库」)的展示方式,由右下角「视图球」切换:
 *  - upload 上传时间:全部文件按上传时间排序,可用「时间线」日历限定到某一天或某个日期区间(以天为最小单位);
 *  - album  相册:只展示所选相册里的文件(可选是否包含子相册)。注意这不会跳转到相册页,仍是图库的纯瀑布流,没有文件夹属性、没有多选功能球;
 *  - fav    收藏夹:当前登录用户自己的收藏,可按自己创建的分类筛选。
 * 选择结果记在浏览器 localStorage(下次打开保持),顶栏搜索、全部/图片/视频、新旧排序在三种方式下都继续生效。
 */
type HomeView =
  | { mode: "upload"; from?: string; to?: string }
  | { mode: "album"; code: string; recursive: boolean }
  | { mode: "fav"; folder: string };

const DEFAULT_VIEW: HomeView = { mode: "upload" };
const STORE_KEY = "pgs:homeView:v1";
const YMD = /^\d{4}-\d{2}-\d{2}$/;

function loadView(): HomeView {
  try {
    const v = JSON.parse(localStorage.getItem(STORE_KEY) ?? "null") as Record<string, unknown> | null;
    if (!v || typeof v !== "object") return DEFAULT_VIEW;
    if (v.mode === "album" && typeof v.code === "string" && v.code) return { mode: "album", code: v.code, recursive: v.recursive !== false };
    if (v.mode === "fav") return { mode: "fav", folder: typeof v.folder === "string" && v.folder ? v.folder : "all" };
    if (v.mode === "upload") {
      const from = typeof v.from === "string" && YMD.test(v.from) ? v.from : undefined;
      const to = typeof v.to === "string" && YMD.test(v.to) ? v.to : undefined;
      return from ? { mode: "upload", from, to: to ?? from } : DEFAULT_VIEW;
    }
  } catch {
    /* 存储不可用或内容损坏:回到默认 */
  }
  return DEFAULT_VIEW;
}

export default function GalleryHome({ active }: { active: boolean }) {
  const { me, loading: appLoading } = useApp();
  const user = me?.user ?? null;
  const tz = me?.site.timezone || "UTC";

  const [view, setViewState] = useState<HomeView>(DEFAULT_VIEW);
  const [ready, setReady] = useState(false);
  const [panel, setPanel] = useState<null | "timeline" | "album" | "manage">(null);
  const [albums, setAlbums] = useState<AlbumDto[] | null>(null);
  const [folders, setFolders] = useState<FolderList | null>(null);

  // 水合后再读取上次的选择(避免服务端渲染与客户端首帧不一致)
  useEffect(() => {
    setViewState(loadView());
    setReady(true);
  }, []);

  const setView = useCallback((v: HomeView) => {
    setViewState(v);
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(v));
    } catch {
      /* 隐私模式等:忽略 */
    }
    window.scrollTo(0, 0);
  }, []);

  // 离开首页时收起浮层
  useEffect(() => {
    if (!active) setPanel(null);
  }, [active]);

  // 游客没有收藏夹:退回默认
  useEffect(() => {
    if (ready && !appLoading && !user && view.mode === "fav") setView(DEFAULT_VIEW);
  }, [ready, appLoading, user, view.mode, setView]);

  /* ---------- 相册视图:取相册树(显示路径、判断有没有子相册) ---------- */
  const albumMode = view.mode === "album";
  useEffect(() => {
    if (!albumMode && panel !== "album") return;
    let dead = false;
    const load = () =>
      api<{ albums: AlbumDto[] }>("/albums")
        .then((r) => !dead && setAlbums(r.albums))
        .catch(() => undefined);
    void load();
    window.addEventListener("pgs:albums", load);
    return () => {
      dead = true;
      window.removeEventListener("pgs:albums", load);
    };
  }, [albumMode, panel]);

  const albumInfo = useMemo(() => {
    if (view.mode !== "album" || !albums) return null;
    const byCode = new Map(albums.map((a) => [a.code, a]));
    const names: string[] = [];
    let cur = byCode.get(view.code);
    if (!cur) return null;
    const self = cur;
    for (let guard = 0; cur && guard < 64; guard++) {
      names.unshift(cur.name);
      cur = cur.parent ? byCode.get(cur.parent) : undefined;
    }
    return { path: names.join(" / "), name: self.name, hasChildren: albums.some((a) => a.parent === self.code) };
  }, [view, albums]);

  /* ---------- 收藏夹视图:取自己的分类 ---------- */
  const favMode = view.mode === "fav";
  const loadFolders = useCallback(async () => {
    try {
      setFolders(await api<FolderList>("/favorites/folders"));
    } catch {
      /* 登录过期等:图库本身会显示错误 */
    }
  }, []);
  useEffect(() => {
    if (!favMode || !user) return;
    void loadFolders();
    const h = () => void loadFolders();
    window.addEventListener("pgs:favchanged", h);
    return () => window.removeEventListener("pgs:favchanged", h);
  }, [favMode, user, loadFolders]);
  // 选中的分类被删除(或属于另一个账号的旧记录):回到「全部」
  useEffect(() => {
    if (view.mode !== "fav" || !folders) return;
    if (view.folder !== "all" && view.folder !== "_none" && !folders.folders.some((f) => f.id === view.folder)) setView({ mode: "fav", folder: "all" });
  }, [view, folders, setView]);

  const source = useMemo<GallerySource>(() => {
    if (view.mode === "album") return { mode: "album", code: view.code, recursive: view.recursive };
    if (view.mode === "fav") return { mode: "fav", folder: view.folder };
    const r = view.from ? dayRangeIso(view.from, view.to ?? view.from, tz) : null;
    return r ? { mode: "upload", from: r.from, to: r.to } : { mode: "upload" };
  }, [view, tz]);

  function pickMode(m: HomeMode) {
    if (m === "upload") {
      if (view.mode !== "upload") setView(DEFAULT_VIEW);
      setPanel("timeline");
    } else if (m === "album") setPanel("album");
    else if (view.mode !== "fav") setView({ mode: "fav", folder: "all" });
  }

  const barVisible = view.mode !== "upload" || !!view.from;
  const chip = (on: boolean) => `btn !py-1 text-xs ${on ? "btn-primary" : ""}`;

  return (
    <div>
      {ready && barVisible && (
        <div className="subbar subbar-tabs glass mx-2" role="toolbar" aria-label="图库展示方式">
          {view.mode === "upload" && (
            <>
              <button className="btn btn-primary !py-1 text-xs" onClick={() => setPanel("timeline")} title="修改时间范围">
                <Icon name="clock" /> 上传时间 · {rangeLabel(view.from, view.to)}
              </button>
              <button className="btn !py-1 text-xs" onClick={() => setView(DEFAULT_VIEW)} aria-label="查看全部时间">
                ✕ 全部时间
              </button>
            </>
          )}
          {view.mode === "album" && (
            <>
              <button className="btn btn-primary !py-1 text-xs" onClick={() => setPanel("album")} title="更换相册">
                <Icon name="folder" /> {albumInfo?.path ?? view.code}
              </button>
              {albumInfo?.hasChildren && (
                <button className={chip(view.recursive)} aria-pressed={view.recursive} onClick={() => setView({ ...view, recursive: !view.recursive })} title="是否同时展示子相册里的文件">
                  {view.recursive ? "✓ 含子相册" : "不含子相册"}
                </button>
              )}
              <button className="btn !py-1 text-xs" onClick={() => setView(DEFAULT_VIEW)} aria-label="退出相册视图">
                ✕ 退出
              </button>
            </>
          )}
          {view.mode === "fav" && (
            <>
              <span className="shrink-0 px-1 text-xs" style={{ color: "#e5484d" }} aria-hidden>
                <Icon name="heart" filled />
              </span>
              <button className={chip(view.folder === "all")} onClick={() => setView({ mode: "fav", folder: "all" })}>
                全部{folders ? ` ${folders.total}` : ""}
              </button>
              <button className={chip(view.folder === "_none")} onClick={() => setView({ mode: "fav", folder: "_none" })}>
                未分类{folders ? ` ${folders.uncategorized}` : ""}
              </button>
              {folders?.folders.map((f) => (
                <button key={f.id} className={chip(view.folder === f.id)} onClick={() => setView({ mode: "fav", folder: f.id })} title={f.name}>
                  {f.name} {f.count}
                </button>
              ))}
              <button className="btn !py-1 text-xs" onClick={() => setPanel("manage")}>
                ＋ 分类
              </button>
              <button className="btn !py-1 text-xs" onClick={() => setView(DEFAULT_VIEW)} aria-label="退出收藏夹">
                ✕ 退出
              </button>
            </>
          )}
        </div>
      )}

      {ready ? <Gallery active={active} source={source} /> : <p className="muted py-4 text-center text-xs">加载中…</p>}

      {active && ready && <ViewBall mode={view.mode} canFav={!!user} onPick={pickMode} />}

      {active && panel === "timeline" && (
        <TimelinePicker
          tz={tz}
          from={view.mode === "upload" ? view.from : undefined}
          to={view.mode === "upload" ? view.to : undefined}
          onClose={() => setPanel(null)}
          onApply={(from, to) => {
            setView(from ? { mode: "upload", from, to: to ?? from } : DEFAULT_VIEW);
            setPanel(null);
          }}
        />
      )}

      {active && panel === "album" && (
        <AlbumPickerDialog
          title="选择要展示的相册"
          description="只会在图库里展示该相册中的图片和视频,不会离开图库页面。"
          initialCode={view.mode === "album" ? view.code : null}
          currentCode={view.mode === "album" ? view.code : null}
          allowReadonly
          confirmLabel="展示这个相册"
          onConfirm={async (code) => {
            if (!code) return;
            const keep = view.mode === "album" ? view.recursive : true;
            setView({ mode: "album", code, recursive: keep });
            setPanel(null);
          }}
          onClose={() => setPanel(null)}
        />
      )}

      {active && panel === "manage" && user && <FolderManager folders={folders?.folders ?? []} onClose={() => setPanel(null)} onChanged={() => void loadFolders()} />}
    </div>
  );
}
