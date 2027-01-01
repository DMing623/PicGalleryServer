"use client";
// SPDX-License-Identifier: MIT

import { Icon } from "./Icon";
import { sendRefToStudio } from "./prompts/handoff";
import { openSimilar } from "./similar/state";
import { FavHeart } from "./Favorites";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useBodyLock } from "@/lib/modal-lock";
import { api } from "@/lib/api";
import { bytes, dateTime } from "@/lib/format";
import { useApp } from "./AppProvider";
import { useDialog } from "./DialogProvider";
import FileKeyPanel from "./FileKeyPanel";
import ShareDialog, { ShareIcon } from "./ShareDialog";
import type { MediaItem } from "./Gallery";
import MetaPanel, { type Meta } from "./MetaPanel";
import { NoteCard, NoteModal } from "./NotePanel";
import OriginalView from "./OriginalView";
import { useHd } from "./useHd";
import VideoFrameCapture from "./VideoFrameCapture";
import ZoomStage from "./ZoomStage";
import { useVideoPlayback, variantLabel, type PlaybackInfo } from "./useVideoPlayback";

interface CompatRetention {
  /** null = 跟随默认;0 = 永久 */
  days: number | null;
  defaultDays: number;
  files: Array<{ variant: "remux" | "h264"; size: number; lastAccess: string; expiresAt: string | null }>;
  /** 服务端状态:用户是否暂停了该视频的兼容转码 */
  paused?: boolean;
  /** 服务端状态:进行中/排队的转码任务(刷新页面后据此恢复进度) */
  jobs?: Array<{ variant: "remux" | "h264"; status: "queued" | "running"; progress: number }>;
}

/** 留存时间可选项:value 为 PATCH 的 compatRetentionDays(null = 默认,0 = 永久) */
const RETENTION_CHOICES: Array<{ value: number | null; label: string }> = [
  { value: 1, label: "1 天" },
  { value: 3, label: "3 天" },
  { value: 7, label: "7 天" },
  { value: 14, label: "14 天" },
  { value: 30, label: "30 天" },
  { value: 90, label: "90 天" },
  { value: 180, label: "180 天" },
  { value: 365, label: "1 年" },
  { value: 0, label: "永久" },
];

interface Detail extends MediaItem {
  note: string;
  error: string | null;
  meta: Meta | null;
  mime: string;
  storage: string;
  storageKey: string | null;
  createdAt: string | null;
  canEdit: boolean;
  canRename?: boolean;
  /** 兼容格式(转码 MP4)派生缓存的留存设置;仅视频且有编辑权限时存在 */
  compatRetention?: CompatRetention | null;
  canOriginal: boolean;
  breadcrumbs: Array<{ code: string; name: string }>;
  links: { file: string; thumb: string; preview: string; originalTemplate: string; html: string; markdown: string };
  streamUrl: string | null;
  playback?: PlaybackInfo | null;
  takenAt: string | null;
}

function CopyLine({ label, value }: { label: string; value: string }) {
  const [ok, setOk] = useState(false);
  return (
    <div className="flex items-center gap-2">
      {label && <span className="muted w-16 shrink-0 text-xs">{label}</span>}
      <input readOnly className="field !py-1 text-xs" value={value} onFocus={(e) => e.currentTarget.select()} />
      <button
        className="btn !px-2 !py-1 text-xs"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setOk(true);
            setTimeout(() => setOk(false), 1200);
          } catch {
            /* ignore */
          }
        }}
      >
        {ok ? "✓" : "复制"}
      </button>
    </div>
  );
}

/** 复制按钮:点击后短暂显示对勾反馈 */
function CopyChip({ value, className = "chip" }: { value: string; className?: string }) {
  const [ok, setOk] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  return (
    <button
      type="button"
      className={`${className} cursor-pointer`}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setOk(true);
          if (timer.current) clearTimeout(timer.current);
          timer.current = setTimeout(() => setOk(false), 1500);
        } catch {
          /* 剪贴板不可用时静默失败 */
        }
      }}
      title={ok ? "已复制" : "复制到剪贴板"}
    >
      {ok ? "✓ 已复制" : "复制"}
    </button>
  );
}

/* ------------------------------------------------------------------ */

function InfoRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex gap-3 border-b border-line/40 py-1.5 text-[13px] last:border-0">
      <dt className="muted w-20 shrink-0">{label}</dt>
      <dd className="min-w-0 flex-1 break-all">{children}</dd>
    </div>
  );
}

/** 未保存的备注草稿(仅内存,按文件 id):查看器关闭 / 列表变化后重新编辑仍可找回 */
const noteDrafts = new Map<string, string>();

export default function Viewer({
  items, index, setIndex, onClose, onRemoved, onRenamed, onNoteChanged, hasMore,
}: {
  items: MediaItem[];
  index: number;
  setIndex: (i: number) => void;
  onClose: () => void;
  onRemoved: (id: string) => void;
  /** 重命名成功后通知列表同步新文件名(不整页刷新,保持详情面板打开) */
  onRenamed?: (id: string, filename: string) => void;
  /** 备注保存后静默同步列表里的「有备注」标记(不刷新列表、不触发重新加载) */
  onNoteChanged?: (id: string, hasNote: boolean) => void;
  hasMore: boolean;
  /** 在「相似图片」弹窗内打开:键盘事件只由这一层响应(弹窗下方的详情页暂停) */
  inSimilar?: boolean;
}) {
  const dlg = useDialog();
  const { can, me } = useApp();
  const cur = items[index];
  const root = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const detailCache = useRef(new Map<string, Detail>());
  const loadReqId = useRef(0);
  const [rawD, setD] = useState<Detail | null>(null);
  const d = rawD && rawD.id === cur.id ? rawD : null;
  const [err, setErr] = useState("");
  const [panel, setPanel] = useState(false);
  /** 备注:独立卡片 + 弹窗(NotePanel.tsx)。note = 编辑草稿;已保存的值取 d.note */
  const [noteOpen, setNoteOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [noteEdit, setNoteEdit] = useState(false);
  const [noteErr, setNoteErr] = useState("");
  const [noteConfirming, setNoteConfirming] = useState(false);
  const noteOpenRef = useRef(false);
  /** 弹窗是直接以编辑状态打开的(「添加备注」):取消编辑时直接关闭弹窗 */
  const noteDirect = useRef(false);
  const [note, setNote] = useState("");
  /**
   * 草稿保护:详情请求可能晚到(弱网)或反复到达(处理中轮询),绝不能覆盖用户正在输入的内容。
   * noteBase = 草稿初始化时的服务端值;只有草稿与它一致(没动过)才跟随服务端刷新。
   */
  const noteEditRef = useRef(false);
  const noteBase = useRef("");
  /** 正在提交中的备注(mediaId → 文本):提交期间返回的旧详情以它为准 */
  const savingNotes = useRef(new Map<string, string>());
  const syncNote = useCallback((serverNote: string) => {
    const base = noteBase.current;
    noteBase.current = serverNote;
    setNote((draft) => (noteEditRef.current && draft !== base ? draft : serverNote));
  }, []);
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [renameErr, setRenameErr] = useState("");
  const [retentionBusy, setRetentionBusy] = useState(false);
  const [pauseBusy, setPauseBusy] = useState(false);
  const [retentionMsg, setRetentionMsg] = useState("");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [full, setFull] = useState(false);
  /** 原图原画模式(仅 admin;服务端对每个请求都会再判定称号,这里只是不展示入口) */
  const [rawMode, setRawMode] = useState(false);
  const curIdRef = useRef(cur.id);
  useEffect(() => {
    curIdRef.current = cur.id;
  }, [cur.id]);
  useEffect(() => {
    noteEditRef.current = noteEdit;
  }, [noteEdit]);
  useEffect(() => {
    noteOpenRef.current = noteOpen;
  }, [noteOpen]);
  const hd = useHd(items, index);
  /** 视频截图已保存:关闭查看器时通知图库刷新(查看器打开期间刷新会重置列表并关掉查看器) */
  const frameSaved = useRef(false);
  useEffect(
    () => () => {
      if (frameSaved.current) window.dispatchEvent(new Event("pgs:changed"));
    },
    [],
  );

  // 视频播放控制器:按浏览器能力选择 原文件 / 无损转封装 / H.264 转码,并在无画面时自动降级(见 useVideoPlayback.ts)
  const vp = useVideoPlayback(cur.id, d?.streamUrl, d?.playback);

  const load = useCallback(async (bypassCache = false) => {
    const targetId = cur.id;
    const req = ++loadReqId.current;
    if (!bypassCache) {
      const cached = detailCache.current.get(targetId);
      if (cached && cached.status !== "pending") {
        setD(cached);
        syncNote(cached.note);
        setErr("");
        return;
      }
    }
    try {
      let x = await api<Detail>(`/media/${targetId}`);
      if (req !== loadReqId.current) return;
      const saving = savingNotes.current.get(targetId);
      if (saving !== undefined) x = { ...x, note: saving };
      if (detailCache.current.size >= 30) {
        const oldest = detailCache.current.keys().next().value;
        if (oldest) detailCache.current.delete(oldest);
      }
      detailCache.current.set(targetId, x);
      setD(x);
      syncNote(x.note);
      setErr("");
    } catch (e) {
      if (req === loadReqId.current) setErr((e as Error).message);
    }
  }, [cur.id, syncNote]);

  useEffect(() => {
    const cached = detailCache.current.get(cur.id);
    setD(cached ?? null);
    noteEditRef.current = false;
    noteBase.current = cached?.note ?? "";
    setNote(cached?.note ?? "");
    setNoteOpen(false);
    setNoteEdit(false);
    setNoteErr("");
    setRenaming(false);
    setRenameErr("");
    setRetentionMsg("");
    setRawMode(false);
    void load();
  }, [cur.id, load]);

  // 切换视频或关闭查看器时主动释放浏览器底层媒体网络缓冲流,避免遗留后台下载任务
  useEffect(() => {
    const el = videoRef.current;
    return () => {
      if (!el) return;
      try {
        el.pause();
        el.removeAttribute("src");
        el.load();
      } catch {
        /* ignore */
      }
    };
  }, [cur.id, vp.src, vp.nonce]);

  // 处理中则轮询详情,以便尽快显示元数据
  useEffect(() => {
    if (!d || d.status !== "pending") return;
    const t = setTimeout(() => void load(true), 2500);
    return () => clearTimeout(t);
  }, [d, load]);

  const isTop = useBodyLock(); // 背景滚动锁走引用计数(不再直接改 body.style),并登记到浮层栈

  const prev = useCallback(() => index > 0 && setIndex(index - 1), [index, setIndex]);
  const next = useCallback(() => index < items.length - 1 && setIndex(index + 1), [index, items.length, setIndex]);

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (!isTop()) return; // 浮层栈:上层有确认框 / 分享框 / 备注框 / 相似图弹窗时,本详情页不响应键盘
      if (noteOpenRef.current) return; // 备注弹窗打开时,Esc / 方向键由弹窗自己处理
      const t = (e.target as HTMLElement)?.tagName;
      if (t === "TEXTAREA" || t === "INPUT" || t === "SELECT") return;
      if (e.key === "Escape") {
        if (panel) setPanel(false);
        else onClose();
      } else if (e.key === "ArrowLeft") prev();
      else if (e.key === "ArrowRight") next();
      else if (e.key === "i" || e.key === "I") setPanel((p) => !p);
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [onClose, prev, next, panel, isTop]);

  useEffect(() => {
    const h = () => setFull(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", h);
    return () => document.removeEventListener("fullscreenchange", h);
  }, []);

  function toggleFull() {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void root.current?.requestFullscreen?.().catch(() => undefined);
  }

  /**
   * 保存备注(静默):先在本地乐观更新并立刻收起编辑框,PATCH 在后台提交,返回后只对账本详情;
   * 不重新拉取详情、不派发 pgs:changed(那会让瀑布流清空重载而闪烁),列表里的「有备注」标记由 onNoteChanged 就地更新。
   * 失败则回滚并把草稿放回编辑框,不丢内容。
   */
  async function saveNote() {
    if (!d || !d.canEdit) return; // 备注对所有可见者公开,但只有 media.edit 能改(服务端同样强制)
    const id = cur.id;
    const text = note;
    const before = d;
    if (text === before.note) {
      setNoteEdit(false);
      return;
    }
    const optimistic: Detail = { ...before, note: text };
    detailCache.current.set(id, optimistic);
    setD(optimistic);
    setNoteEdit(false);
    noteDirect.current = false;
    setNoteErr("");
    setErr("");
    onNoteChanged?.(id, text.length > 0);
    noteDrafts.delete(id);
    noteBase.current = text;
    savingNotes.current.set(id, text);
    try {
      const x = await api<Detail>(`/media/${id}`, { method: "PATCH", json: { note: text } });
      detailCache.current.set(id, x);
      setD((prev) => (prev && prev.id === id ? x : prev));
    } catch (e) {
      noteDrafts.set(id, text);
      noteBase.current = before.note;
      detailCache.current.set(id, before);
      onNoteChanged?.(id, before.note.length > 0);
      setD((prev) => (prev && prev.id === id ? before : prev));
      if (curIdRef.current === id) {
        // 失败:草稿放回编辑框并重新打开弹窗,内容不丢
        setNote(text);
        setNoteOpen(true);
        setNoteEdit(true);
        setNoteErr(`备注保存失败:${(e as Error).message}`);
      } else {
        void dlg.alert(`「${before.filename}」的备注保存失败:${(e as Error).message}(草稿已保留,重新打开编辑即可)`, "备注保存失败");
      }
    } finally {
      if (savingNotes.current.get(id) === text) savingNotes.current.delete(id);
    }
  }

  /** 进入编辑时装载草稿:有上次没保存的内容(弱网刷新 / 列表变化导致弹窗关闭)则恢复 */
  function loadDraft() {
    if (!d) return;
    const server = d.note ?? "";
    const kept = noteDrafts.get(d.id);
    noteBase.current = server;
    noteEditRef.current = true;
    setNote(kept ?? server);
    setNoteErr(kept !== undefined && kept !== server ? "已恢复上次未保存的草稿(点「取消」可放弃)" : "");
  }

  function onNoteDraft(v: string) {
    setNote(v);
    if (!d) return;
    if (v === (d.note ?? "")) noteDrafts.delete(d.id);
    else noteDrafts.set(d.id, v);
  }

  /** 打开备注弹窗(edit=true 直接进入编辑) */
  function openNote(edit: boolean) {
    if (!d) return;
    if (edit && d.canEdit) loadDraft();
    else {
      setNote(d.note ?? "");
      setNoteErr("");
    }
    noteDirect.current = edit && !!d.canEdit;
    setNoteEdit(edit && !!d.canEdit);
    setNoteOpen(true);
  }

  /** 有未保存的修改时先确认,避免误触蒙版 / Esc 丢掉长备注草稿 */
  async function confirmDiscard(): Promise<boolean> {
    if (!noteEdit || note === (d?.note ?? "")) return true;
    setNoteConfirming(true);
    try {
      return await dlg.confirm({ title: "放弃未保存的修改?", message: "备注里有尚未保存的修改,放弃后将无法找回。", confirmText: "放弃修改", cancelText: "继续编辑", danger: true });
    } finally {
      // 延后一拍再恢复弹窗快捷键,避免关闭确认框的那次 Esc 同时作用到弹窗
      setTimeout(() => setNoteConfirming(false), 0);
    }
  }

  async function closeNote() {
    if (!(await confirmDiscard())) return;
    if (noteEdit) noteDrafts.delete(cur.id);
    setNoteOpen(false);
    setNoteEdit(false);
    setNoteErr("");
    setNote(d?.note ?? "");
  }

  async function cancelNoteEdit() {
    if (!(await confirmDiscard())) return;
    noteDrafts.delete(cur.id);
    setNote(d?.note ?? "");
    setNoteErr("");
    if (noteDirect.current) {
      setNoteOpen(false);
      setNoteEdit(false);
      noteDirect.current = false;
    } else setNoteEdit(false);
  }

  const shownName = d?.filename ?? cur.filename;

  async function saveName() {
    if (!d) return;
    const next = nameDraft.trim();
    if (!next || next === d.filename) {
      setRenaming(false);
      return;
    }
    setBusy(true);
    setRenameErr("");
    try {
      const x = await api<Detail>(`/media/${cur.id}`, { method: "PATCH", json: { filename: next } });
      detailCache.current.set(cur.id, x);
      setD(x);
      setRenaming(false);
      onRenamed?.(cur.id, x.filename);
    } catch (e) {
      setRenameErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function togglePause(pause: boolean) {
    setPauseBusy(true);
    try {
      if (pause) await vp.pause();
      else await vp.resume();
    } catch (e) {
      void dlg.alert((e as Error).message, pause ? "暂停转码失败" : "继续转码失败");
    } finally {
      setPauseBusy(false);
    }
  }

  async function saveRetention(value: number | null) {
    setRetentionBusy(true);
    setRetentionMsg("");
    try {
      const x = await api<Detail>(`/media/${cur.id}`, { method: "PATCH", json: { compatRetentionDays: value } });
      detailCache.current.set(cur.id, x);
      setD(x);
      setRetentionMsg("已保存");
    } catch (e) {
      setRetentionMsg((e as Error).message);
    } finally {
      setRetentionBusy(false);
    }
  }

  async function remove() {
    if (!d) return;
    // 提示一律用弹窗(详情页顶部的文字提示在手机上不往上翻根本看不到)
    // 挂载相册(dir_ 开头,含自动生成的子目录相册)/ 外部存储的文件:只会进删除黑名单,绝不动服务器源文件
    const albumCode = d.breadcrumbs[d.breadcrumbs.length - 1]?.code ?? "";
    const mounted = albumCode.startsWith("dir_") || d.storage === "ext";
    // 物理删除源文件需要 media.purge(仅 admin);其它角色只能"排除"(进删除黑名单)
    const canPurge = can("media.purge") && !mounted;
    let purge = false;
    if (mounted) {
      const okDel = await dlg.confirm({
        title: "删除文件",
        message: `即将删除「${d.filename}」。该文件位于挂载的服务器目录中:只会加入「删除黑名单」(本项目不再显示、扫描不再入库),服务器上的源文件保持原样;之后可在 设置 → 相册管理 → 删除黑名单 中恢复。`,
        confirmText: "加入黑名单",
        danger: true,
      });
      if (!okDel) return;
    } else {
      const dav = d.storage === "webdav";
      const pick = await dlg.confirmCheck({
        title: "删除文件",
        message: `即将删除「${d.filename}」。`,
        checkLabel: dav ? (canPurge ? "同时删除云端 WebDAV 上的原文件(不可恢复)" : "同时删除云端原文件(需要管理员权限,且相册需可写)") : canPurge ? "同时删除服务器上的原文件(彻底删除,不可恢复)" : "同时删除服务器上的原文件(需要管理员权限)",
        checkHint: dav
          ? "不勾选 = 拉黑:该文件仅从本项目排除(加入删除黑名单,扫描不再收录),云端原文件保持不变;之后可在 设置 → 相册管理 → 删除黑名单 解除。"
          : "不勾选时:仅把该文件从本项目排除(加入删除黑名单),服务器上的源文件保持原样;之后可在 设置 → 相册管理 → 删除黑名单 中解除并恢复。",
        confirmText: "删除",
        danger: true,
      });
      if (!pick) return;
      if (pick.checked && !canPurge) {
        void dlg.alert("物理删除源文件需要管理员权限;已按「仅排除」(加入删除黑名单)处理。", "已按仅排除处理");
      }
      purge = pick.checked && canPurge;
    }
    try {
      await api(`/media/${cur.id}?purge=${purge ? 1 : 0}`, { method: "DELETE" });
      detailCache.current.delete(cur.id);
      onRemoved(cur.id);
    } catch (e) {
      void dlg.alert((e as Error).message, "删除失败");
    }
  }

  const origLink = d && key ? `${d.links.file}?key=${encodeURIComponent(key)}` : "";
  const isVideo = cur.kind === "video";
  const hdReady = hd.state?.status === "ready" && !!hd.state.url;
  const format = (d?.meta?.summary?.file?.format as string | undefined) ?? d?.mime ?? cur.filename.split(".").pop() ?? "";
  const resolution = (d?.width ?? cur.width) && (d?.height ?? cur.height) ? `${d?.width ?? cur.width} × ${d?.height ?? cur.height}` : d?.status === "pending" || cur.status === "pending" ? "处理中…" : "未知";

  // 不用 backdrop-blur:按钮悬在随缩放/平移变化的大图之上,模糊要逐帧重算,手机上会拖慢手势与滚动
  const circle = "grid h-9 w-9 place-items-center rounded-full bg-black/55 text-white transition hover:bg-black/75 disabled:opacity-35";
  const canRaw = !isVideo && can("original.view");

  return (
    <div ref={root} className="fixed inset-0 z-50 flex flex-col text-white" style={{ background: "#0a0a0a" }}>
      <div className="relative flex min-h-0 flex-1 flex-col lg:flex-row">
        {/* ===== 舞台:高清图占据屏幕主体 ===== */}
        <div className="relative min-h-0 min-w-0 flex-1">
          {isVideo ? (
            <div className="absolute inset-0 flex items-center justify-center p-2 pt-14">
              {vp.src ? (
                <video
                  ref={videoRef}
                  key={`${cur.id}:${vp.nonce}`}
                  src={vp.src}
                  onError={vp.handlers.onError}
                  onLoadedMetadata={vp.handlers.onLoadedMetadata}
                  onLoadedData={vp.handlers.onLoadedData}
                  onTimeUpdate={vp.handlers.onTimeUpdate}
                  poster={cur.previewUrl}
                  preload="metadata"
                  controls
                  controlsList="nodownload noremoteplayback"
                  disablePictureInPicture
                  playsInline
                  onContextMenu={(e) => e.preventDefault()}
                  className="max-h-full max-w-full bg-black"
                />
              ) : (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={cur.previewUrl} alt="" className="max-h-full max-w-full opacity-60" />
              )}
              {vp.preparing && (
                <div
                  role="status"
                  className="absolute inset-x-0 bottom-24 mx-auto flex w-fit max-w-[90%] flex-col gap-2 rounded-lg px-4 py-3 text-sm"
                  style={{ background: "rgba(0,0,0,.75)" }}
                >
                  <span>
                    {vp.preparing.status === "queued" ? "排队等待转换" : "正在转换"}为浏览器可播放的格式({variantLabel(vp.preparing.variant)})
                    {vp.preparing.progress !== null && vp.preparing.status === "running" ? ` ${Math.round(vp.preparing.progress * 100)}%` : "…"}
                  </span>
                  <span className="h-1.5 w-full overflow-hidden rounded-full bg-white/20">
                    <span
                      className="block h-full rounded-full bg-white/80 transition-[width] duration-700"
                      style={{ width: `${Math.max(4, Math.round((vp.preparing.progress ?? 0) * 100))}%` }}
                    />
                  </span>
                  <span className="text-xs text-white/60">首次需要转换,完成后会缓存,下次可直接播放</span>
                </div>
              )}
              {vp.paused && !vp.preparing && (
                <div
                  role="status"
                  className="absolute inset-x-0 bottom-24 mx-auto flex w-fit max-w-[90%] items-center gap-3 rounded-lg px-4 py-2 text-sm text-white"
                  style={{ background: "rgba(0,0,0,.75)" }}
                >
                  <span>此视频的兼容转码已暂停,已转好的文件已清除</span>
                  {d?.canEdit && (
                    <button type="button" onClick={() => void togglePause(false)} className="shrink-0 rounded-md bg-white/20 px-3 py-1 hover:bg-white/30">
                      继续转码
                    </button>
                  )}
                </div>
              )}
              {vp.notice && !vp.preparing && !vp.error && (
                <div className="pointer-events-none absolute inset-x-0 top-14 mx-auto w-fit max-w-[90%] rounded-md px-3 py-1 text-xs text-white/80" style={{ background: "rgba(0,0,0,.55)" }}>
                  {vp.notice}
                </div>
              )}
              {vp.error && (
                <div
                  role="alert"
                  className="absolute inset-x-0 bottom-24 mx-auto flex w-fit max-w-[90%] items-center gap-3 rounded-lg px-4 py-2 text-sm"
                  style={{ background: "rgba(0,0,0,.75)" }}
                >
                  <span>{vp.error}</span>
                  <button
                    type="button"
                    onClick={() => void vp.retry()}
                    className="shrink-0 rounded-md bg-white/20 px-3 py-1 hover:bg-white/30"
                  >
                    重试加载
                  </button>
                </div>
              )}
            </div>
          ) : rawMode && canRaw ? (
            <OriginalView
              key={cur.id + "-raw"}
              id={cur.id}
              alt={cur.filename}
              hdUrl={hdReady ? hd.state!.url! : null}
              onSwipe={(dir) => (dir > 0 ? next() : prev())}
            />
          ) : hdReady ? (
            <ZoomStage
              key={cur.id + "-hd"}
              src={hd.state!.url!}
              natW={cur.width}
              natH={cur.height}
              zoomable
              alt={cur.filename}
              onSwipe={(dir) => (dir > 0 ? next() : prev())}
            >
              {hd.state?.animated === "degraded" && (
                <div
                  data-nodrag
                  className="pointer-events-none absolute bottom-3 left-3 rounded-full bg-black/55 px-2.5 py-1 text-[11px] text-amber-200"
                  title={hd.state.degradedReason ?? "已降级"}
                >
                  已安全降级为首帧静态高清预览
                </div>
              )}
            </ZoomStage>
          ) : (
            /* 高清图(已含水印)就绪前只显示加载状态,不先展示无水印的预览图 */
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center">
              {hd.state?.status === "error" ? (
                <>
                  <Icon name="alert" size={30} />
                  <p className="max-w-sm break-words text-sm">高清图加载失败:{hd.state.error}</p>
                  <button className="btn btn-primary !py-1 text-xs" onClick={hd.retry}>重试</button>
                </>
              ) : (
                <>
                  <span className="hd-spinner" />
                  <p className="text-xs opacity-70">正在加载高清预览…</p>
                </>
              )}
            </div>
          )}

          {/* 顶栏:关闭 / 计数 / 右上角功能按钮 */}
          <div className="pointer-events-none absolute inset-x-0 top-0 flex items-start gap-2 p-2" style={{ paddingTop: "calc(env(safe-area-inset-top,0px) + 8px)" }}>
            <button className={`${circle} pointer-events-auto`} onClick={onClose} aria-label="关闭">✕</button>
            <div className="pointer-events-none min-w-0 flex-1 pt-1">
              <div className="truncate text-sm font-medium drop-shadow">{shownName}</div>
              <div className="text-[11px] opacity-70 drop-shadow">{index + 1} / {items.length}{hasMore ? "+" : ""}</div>
            </div>
            <div className="pointer-events-auto flex gap-1.5">
              {me?.user && <FavHeart id={cur.id} name={shownName} fav={cur.fav} className={`${circle} favcircle`} />}
              <button className={circle} onClick={prev} disabled={index === 0} aria-label="上一张">‹</button>
              <button className={circle} onClick={next} disabled={index >= items.length - 1} aria-label="下一张">›</button>
              {typeof document !== "undefined" && document.fullscreenEnabled && (
                <button className={circle} onClick={toggleFull} aria-label="全屏"><Icon name={full ? "shrink" : "expand"} size={16} /></button>
              )}
              {isVideo && can("original") && can("upload") && (
                <VideoFrameCapture
                  mediaId={cur.id}
                  videoRef={videoRef}
                  defaultAlbum={d?.breadcrumbs.length ? d.breadcrumbs[d.breadcrumbs.length - 1].code : null}
                  buttonClass={circle}
                  onSaved={() => {
                    frameSaved.current = true;
                  }}
                />
              )}
              {canRaw && (
                <button
                  className={`${circle} text-[11px] font-semibold ${rawMode ? "!bg-white !text-black" : ""}`}
                  onClick={() => setRawMode((r) => !r)}
                  aria-label={rawMode ? "切换回高清预览" : "切换到原图原画"}
                  aria-pressed={rawMode}
                  title={rawMode ? "当前:原图原画(点击回到高清预览)" : "当前:高清预览(点击查看原图原画,仅管理员)"}
                >
                  {rawMode ? "HD" : "原"}
                </button>
              )}
              {can("share") && cur.status === "ready" && (
                <button className={circle} onClick={() => setShareOpen(true)} aria-label="分享" title="生成在线分享链接(随机链接、限时有效)">
                  <ShareIcon size={17} />
                </button>
              )}
              <button className={`${circle} ${panel ? "!bg-white !text-black" : ""}`} onClick={() => setPanel((p) => !p)} aria-label="图片详情" title="图片详情 (I)">ⓘ</button>
            </div>
          </div>
        </div>

        {/* ===== 详情页:桌面端并排(不遮盖图片),手机端自下而上的页面 ===== */}
        {panel && (
          <aside
            className="viewer-panel absolute inset-x-0 bottom-0 top-[14vh] z-10 flex flex-col overflow-hidden rounded-t-2xl text-[var(--fg)] lg:static lg:inset-auto lg:w-[420px] lg:shrink-0 lg:rounded-none"
          >
            <div className="flex items-center gap-2 border-b border-line/50 px-4 py-2">
              <h3 className="text-sm font-semibold">图片详情</h3>
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                {can("imagegen") && cur.kind === "image" && cur.status === "ready" && (
                  <button className="btn !px-2 !py-0.5 text-xs" title="以这张图的无水印高清预览作为参考图,跳转到生图工作台" onClick={() => sendRefToStudio({ ref: `m:${cur.id}`, name: cur.filename })}>图生图↗</button>
                )}
                {cur.kind === "image" && cur.status === "ready" && (
                  <button className="btn !px-2 !py-0.5 text-xs" title="按感知哈希查找相似图片(弹窗列出,可翻页)" onClick={() => openSimilar(cur.id, cur.filename)}>找相似↗</button>
                )}
              </div>
              <button className="btn !px-2.5 !py-1 text-xs" onClick={() => setPanel(false)}>关闭 ✕</button>
            </div>
            <div className="viewer-scroll min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
              {err && <p className="text-sm text-red-600">{err}</p>}
              {!d && !err && <p className="muted text-sm">加载中…</p>}
              {d?.status === "pending" && <p className="text-xs" style={{ color: "var(--accent)" }}>正在生成缩略图与元数据…</p>}
              {d?.status === "failed" && <p className="text-xs text-red-600">处理失败:{d.error}</p>}

              {/* 必备条目:所有图片都有 */}
              <section>
                <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide" style={{ color: "var(--accent)" }}>基本信息</h4>
                <dl>
                  <InfoRow label="图片名称">
                    {renaming ? (
                      <div className="space-y-1.5">
                        <input
                          className="field !py-1 text-[13px]"
                          value={nameDraft}
                          autoFocus
                          maxLength={200}
                          disabled={busy}
                          onChange={(e) => setNameDraft(e.target.value)}
                          onFocus={(e) => {
                            // 默认只选中不含扩展名的部分,避免误删后缀
                            const dot = e.currentTarget.value.lastIndexOf(".");
                            e.currentTarget.setSelectionRange(0, dot > 0 ? dot : e.currentTarget.value.length);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") { e.preventDefault(); void saveName(); }
                            else if (e.key === "Escape") { e.stopPropagation(); setRenaming(false); setRenameErr(""); }
                          }}
                        />
                        <div className="flex gap-2">
                          <button className="btn btn-primary !py-1 text-xs" disabled={busy} onClick={saveName}>保存</button>
                          <button className="btn !py-1 text-xs" disabled={busy} onClick={() => { setRenaming(false); setRenameErr(""); }}>取消</button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex items-start gap-2">
                        <span className="min-w-0 flex-1">{shownName}</span>
                        {d?.canRename && (
                          <button
                            className="btn !px-1.5 !py-0.5 text-xs"
                            title="重命名(扩展名保持不变)"
                            aria-label="重命名"
                            onClick={() => { setNameDraft(d.filename); setRenameErr(""); setRenaming(true); }}
                          >
                            ✎
                          </button>
                        )}
                      </div>
                    )}
                    {renameErr && <span className="mt-0.5 block text-xs text-red-600">{renameErr}</span>}
                  </InfoRow>
                  <InfoRow label="分辨率">{resolution}</InfoRow>
                  <InfoRow label="所属相册">{d ? (d.breadcrumbs.length ? d.breadcrumbs.map((b) => b.name).join(" / ") : "未归类") : "…"}</InfoRow>
                  <InfoRow label="图片 ID">
                    <span className="flex items-center gap-2">
                      <code className="select-all break-all">{cur.id}</code>
                      <CopyChip value={cur.id} />
                    </span>
                    <span className="muted mt-0.5 block text-[11px]">API 中的图片字符串 ID:/api/v1/media/{cur.id}、/f/{cur.id}</span>
                  </InfoRow>
                  <InfoRow label="上传时间">{d ? dateTime(d.createdAt) : "…"}</InfoRow>
                  <InfoRow label="格式">{String(format).toUpperCase()}</InfoRow>
                  <InfoRow label="文件大小">{bytes(cur.size)}</InfoRow>
                  {d?.takenAt && <InfoRow label="拍摄时间">{dateTime(d.takenAt)}</InfoRow>}
                  {d?.storageKey && <InfoRow label="存储位置"><span className="muted break-all text-[11px]">[{d.storage}] {d.storageKey}</span></InfoRow>}
                </dl>
              </section>

              {/* 备注:独立成项(不放进基本信息表格,长备注在手机上不会把表格撑乱);复制 + 弹窗浏览/编辑 */}
              {(d?.canEdit || !d || !!d.note) && <NoteCard note={d?.note ?? ""} canEdit={!!d?.canEdit} loading={!d} onOpen={openNote} />}

              {/* 自动检测的元数据:有什么显示什么 */}
              {d && <MetaPanel meta={d.meta} kind={d.kind} />}

              {/* 视频兼容格式(转码 MP4)留存时间:仅视频、服务器可转码且有编辑权限时显示 */}
              {d?.kind === "video" && d.compatRetention && d.playback?.compat && (
                <section className="panel cv-item rounded-2xl p-3">
                  <h4 className="mb-1 text-sm font-semibold">兼容格式留存时间</h4>
                  <p className="muted mb-2 text-xs">
                    浏览器无法直接解码的视频会由服务器转成可播放的 MP4 缓存。默认在最近一次播放 {d.compatRetention.defaultDays} 天后自动删除,可在此单独设置;选「永久」则不会自动删除(删除源视频时一并清除)。
                  </p>
                  {(vp.preparing || vp.paused) && (
                    <div className="mb-2 rounded-xl border p-2 text-xs" style={{ borderColor: "var(--border)" }}>
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium">
                          {vp.paused
                            ? "转码已暂停(已转好的文件已清除)"
                            : vp.preparing?.status === "queued"
                              ? `排队等待转码 · ${variantLabel(vp.preparing.variant)}`
                              : `正在转码 · ${variantLabel(vp.preparing?.variant ?? null)} ${vp.preparing?.progress != null ? `${Math.round(vp.preparing.progress * 100)}%` : "…"}`}
                        </span>
                        {vp.paused ? (
                          <button type="button" className="btn btn-primary !px-2.5 !py-1 text-xs" disabled={pauseBusy} onClick={() => void togglePause(false)}>
                            {pauseBusy ? "处理中…" : "继续转码"}
                          </button>
                        ) : (
                          <button type="button" className="btn !px-2.5 !py-1 text-xs" disabled={pauseBusy} onClick={() => void togglePause(true)} title="暂停转码,并清除已经转好的兼容格式文件">
                            {pauseBusy ? "处理中…" : <><Icon name="pause" /> 暂停转码</>}
                          </button>
                        )}
                      </div>
                      {!vp.paused && (
                        <span className="mt-1.5 block h-1.5 w-full overflow-hidden rounded-full" style={{ background: "color-mix(in srgb, var(--fg) 14%, transparent)" }}>
                          <span className="block h-full rounded-full transition-[width] duration-700" style={{ width: `${Math.max(3, Math.round((vp.preparing?.progress ?? 0) * 100))}%`, background: "var(--accent)" }} />
                        </span>
                      )}
                      <p className="muted mt-1">转码在服务器后台进行,刷新页面或关闭详情不会丢失进度;暂停会终止 ffmpeg 并删除已转码的部分。</p>
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      className="field !w-auto !py-1 text-xs"
                      value={d.compatRetention.days === null ? "default" : String(d.compatRetention.days)}
                      disabled={retentionBusy}
                      onChange={(e) => void saveRetention(e.target.value === "default" ? null : Number(e.target.value))}
                      aria-label="兼容格式留存时间"
                    >
                      <option value="default">默认({d.compatRetention.defaultDays} 天)</option>
                      {RETENTION_CHOICES.map((c) => (
                        <option key={String(c.value)} value={String(c.value)}>{c.label}</option>
                      ))}
                    </select>
                    {retentionBusy && <span className="muted text-xs">保存中…</span>}
                    {!retentionBusy && retentionMsg && <span className={`text-xs ${retentionMsg === "已保存" ? "" : "text-red-600"}`} style={retentionMsg === "已保存" ? { color: "var(--accent)" } : undefined}>{retentionMsg}</span>}
                  </div>
                  <div className="muted mt-2 space-y-0.5 text-xs">
                    {d.compatRetention.files.length === 0 ? (
                      <p>当前没有已生成的兼容格式缓存;生成后将按此设置保留。</p>
                    ) : (
                      d.compatRetention.files.map((f) => (
                        <p key={f.variant}>
                          {variantLabel(f.variant)} · {bytes(f.size)} · {f.expiresAt ? `预计 ${dateTime(f.expiresAt)} 删除` : "永久保留"}
                        </p>
                      ))
                    )}
                  </div>
                </section>
              )}

              {d && (
                <section className="panel cv-item rounded-2xl p-3">
                  <h4 className="mb-2 text-sm font-semibold">文件链接</h4>
                  <div className="space-y-1.5">
                    <CopyLine label="直链" value={d.links.file} />
                    <CopyLine label="HTML" value={d.links.html} />
                    <CopyLine label="Markdown" value={d.links.markdown} />
                  </div>
                  <p className="muted mt-2 text-xs">
                    不带密钥的链接只会返回{d.kind === "video" ? "视频封面图" : "网页预览图"}。获取服务器原文件需在链接后追加 <code>?key=下载密钥</code>(由管理员在设置中创建的全局密钥,或下方为本文件单独生成的临时链接):
                  </p>
                  <div className="mt-1.5 flex flex-wrap gap-2">
                    <input className="field !py-1 text-xs" placeholder="输入下载密钥,生成原文件链接" value={key} onChange={(e) => setKey(e.target.value)} />
                    {origLink && (
                      <>
                        <a className="btn btn-primary !py-1 text-xs" href={`${origLink}&dl=1`}>下载原文件</a>
                        <CopyLine label="" value={origLink} />
                      </>
                    )}
                    {d.canOriginal && <a className="btn !py-1 text-xs" href={`/f/${d.id}?dl=1`}>下载原文件(管理权限)</a>}
                  </div>
                  {can("keys") && <FileKeyPanel key={d.id} mediaId={d.id} fileUrl={d.links.file} />}
                </section>
              )}

              {d && can("share") && d.status === "ready" && (
                <section className="panel cv-item rounded-2xl p-3">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-semibold">在线分享</h3>
                      <p className="muted mt-0.5 text-xs">生成限时随机链接,持链接者免登录查看{d.kind === "video" ? "该视频" : "高清预览图"}。</p>
                    </div>
                    <button className="btn btn-primary shrink-0 !py-1 text-xs" onClick={() => setShareOpen(true)}>
                      <ShareIcon size={14} /> 分享
                    </button>
                  </div>
                </section>
              )}

              {d && (d.canEdit || can("media.delete")) && (
                <div className="flex flex-wrap gap-2">
                  {/* 重新生成需要 media.edit;删除需要 media.delete(两者权限独立,与后端路由一致) */}
                  {d.canEdit && <button className="btn !py-1 text-xs" onClick={async () => { await api(`/media/${d.id}/reprocess`, { method: "POST" }); await load(true); }}>重新生成缩略图/元数据</button>}
                  {can("media.delete") && <button className="btn btn-danger !py-1 text-xs" onClick={remove}><Icon name="trash" /> 删除</button>}
                </div>
              )}
            </div>
          </aside>
        )}
      </div>
      {shareOpen && <ShareDialog kind="media" target={cur.id} title={shownName} onClose={() => setShareOpen(false)} />}
      {noteOpen && d && (
        <NoteModal
          fileName={shownName}
          saved={d.note ?? ""}
          draft={note}
          editing={noteEdit}
          canEdit={!!d.canEdit}
          error={noteErr}
          suspendKeys={noteConfirming}
          onDraft={onNoteDraft}
          onEdit={() => {
            loadDraft();
            noteDirect.current = false;
            setNoteEdit(true);
          }}
          onCancelEdit={() => void cancelNoteEdit()}
          onSave={() => void saveNote()}
          onClose={() => void closeNote()}
        />
      )}
    </div>
  );
}
