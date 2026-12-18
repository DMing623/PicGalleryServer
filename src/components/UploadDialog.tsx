"use client";
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { useRouter } from "next/navigation";
import { memo, useEffect, useRef, useState } from "react";
import { api, type ApiErr } from "@/lib/api";
import { bytes } from "@/lib/format";
import { IMAGE_EXT, VIDEO_EXT } from "@/server/media/types";
import { useApp } from "./AppProvider";
import AlbumField from "./AlbumField";
import { useArchiveUpload } from "./ArchiveUpload";

/** 浏览器没识别出 MIME(f.type 为空)时,按服务端支持的全部扩展名兜底(与 detectKind 同源) */
const LOCAL_EXT_RE = new RegExp(`\\.(${[...Object.keys(IMAGE_EXT), ...Object.keys(VIDEO_EXT)].join("|")})$`, "i");

interface AlbumLite {
  code: string;
  name: string;
  parent: string | null;
  kind: string;
  storage: string;
  rootPath: string | null;
  readonly?: boolean;
}

interface Job {
  file: File;
  state: "wait" | "up" | "done" | "dup" | "err";
  pct: number;
  msg?: string;
  id?: string;
}

interface UrlJob {
  url: string;
  state: "wait" | "up" | "done" | "dup" | "err";
  msg?: string;
  id?: string;
  /** 下载阶段:已下载字节 / 远端声明总字节(未知为 0) */
  done?: number;
  total?: number;
  /** 下载完成后进入服务端入库阶段 */
  ingest?: boolean;
  name?: string;
}

const urlFrac = (j: UrlJob) => (j.state === "up" ? (j.ingest ? 0.98 : j.total && j.total > 0 ? Math.min(0.97, (j.done ?? 0) / j.total) : 0) : j.state === "wait" ? 0 : 1);

const ROW_CLS = "flex items-center gap-2 rounded-lg border border-line/60 px-3 py-1.5";
const ROW_STYLE = { background: "color-mix(in srgb, var(--surface) 62%, transparent)" };

const FileJobRow = memo(function FileJobRow({ i, j }: { i: number; j: Job }) {
  return (
    <li data-i={i} className={ROW_CLS} style={ROW_STYLE}>
      <span className="min-w-0 flex-1" title={j.state === "err" ? j.msg : j.file.name}>
        <span className="block truncate">{j.file.name}</span>
        {j.state === "err" && j.msg && <span className="block truncate text-[11px] text-red-600">{j.msg}</span>}
      </span>
      <span className="muted text-xs">{bytes(j.file.size)}</span>
      <span className="w-24 text-right text-xs">
        {j.state === "wait" && "等待"}
        {j.state === "up" && `${j.pct}%`}
        {j.state === "done" && <span style={{ color: "var(--accent)" }}>✓ 完成</span>}
        {j.state === "dup" && <span className="muted">已存在</span>}
        {j.state === "err" && <span className="text-red-600" title={j.msg}>✗ 失败</span>}
      </span>
    </li>
  );
});

function Bar({ frac }: { frac: number }) {
  return (
    <div className="h-1.5 flex-1 overflow-hidden rounded-full" style={{ background: "color-mix(in srgb, var(--fg) 10%, transparent)" }}>
      <div className="h-full rounded-full transition-all" style={{ width: `${Math.round(Math.max(0, Math.min(1, frac)) * 100)}%`, background: "var(--accent)" }} />
    </div>
  );
}

/** 直链下载进度:多文件时分两条——「当前文件」(正在下载的那一条的字节进度)与「总进度」(已结束数 + 在途分数) */
function UrlProgress({ jobs, running, settled, failed }: { jobs: UrlJob[]; running: boolean; settled: number; failed: number }) {
  const cur = jobs.find((j) => j.state === "up");
  const total = jobs.length;
  const totalFrac = total ? jobs.reduce((a, j) => a + urlFrac(j), 0) / total : 0;
  const curFrac = cur ? urlFrac(cur) : 0;
  const curName = cur ? cur.name || cur.url : "";
  return (
    <div className="muted mt-2 space-y-1 pb-1 text-xs">
      {running && cur && (
        <div className="flex items-center gap-2">
          <span className="w-12 shrink-0">当前</span>
          <span className="min-w-0 max-w-[40%] shrink truncate" title={curName}>{curName}</span>
          <Bar frac={curFrac} />
          <span className="w-28 shrink-0 text-right tabular-nums">
            {cur.ingest ? "入库中…" : cur.total ? `${bytes(cur.done ?? 0)} / ${bytes(cur.total)}` : cur.done ? bytes(cur.done) : "连接中…"}
          </span>
        </div>
      )}
      <div className="flex items-center gap-2">
        <span className="w-12 shrink-0">{running ? "总进度" : "本轮"}</span>
        <span className="shrink-0 tabular-nums">{settled}/{total}</span>
        {failed > 0 && <span className="shrink-0 text-red-600">失败 {failed}</span>}
        <Bar frac={running ? totalFrac : total ? settled / total : 0} />
        <span className="w-28 shrink-0 text-right tabular-nums">{Math.round((running ? totalFrac : total ? settled / total : 0) * 100)}%</span>
      </div>
    </div>
  );
}

/** 本地文件上传进度:当前文件(字节进度)+ 总进度(按字节加权) */
function FileProgress({ jobs, running, settled, failed }: { jobs: Job[]; running: boolean; settled: number; failed: number }) {
  const cur = jobs.find((j) => j.state === "up");
  const sizeSum = jobs.reduce((a, j) => a + Math.max(1, j.file.size), 0);
  const doneSum = jobs.reduce((a, j) => a + Math.max(1, j.file.size) * (j.state === "up" ? j.pct / 100 : j.state === "wait" ? 0 : 1), 0);
  const totalFrac = sizeSum ? doneSum / sizeSum : 0;
  return (
    <div className="muted mt-3 space-y-1 pb-1 text-xs">
      {running && cur && jobs.length > 1 && (
        <div className="flex items-center gap-2">
          <span className="w-12 shrink-0">当前</span>
          <span className="min-w-0 max-w-[40%] shrink truncate" title={cur.file.name}>{cur.file.name}</span>
          <Bar frac={cur.pct / 100} />
          <span className="w-28 shrink-0 text-right tabular-nums">{bytes((cur.file.size * cur.pct) / 100)} / {bytes(cur.file.size)}</span>
        </div>
      )}
      <div className="flex items-center gap-2">
        <span className="w-12 shrink-0">{running ? "总进度" : "待处理"}</span>
        <span className="shrink-0 tabular-nums">{settled}/{jobs.length}</span>
        {failed > 0 && <span className="shrink-0 text-red-600">失败 {failed}</span>}
        <Bar frac={running ? totalFrac : jobs.length ? settled / jobs.length : 0} />
        <span className="w-28 shrink-0 text-right tabular-nums">{Math.round((running ? totalFrac : jobs.length ? settled / jobs.length : 0) * 100)}%</span>
      </div>
    </div>
  );
}

const UrlJobRow = memo(function UrlJobRow({ i, j }: { i: number; j: UrlJob }) {
  return (
    <li data-i={i} className={ROW_CLS} style={ROW_STYLE}>
      <span className="min-w-0 flex-1" title={j.state === "err" && j.msg ? `${j.url}\n${j.msg}` : j.url}>
        <span className="block truncate">{j.url}</span>
        {j.state === "err" && j.msg && <span className="block truncate text-[11px] text-red-600">{j.msg}</span>}
      </span>
      <span className="w-20 shrink-0 text-right text-xs">
        {j.state === "wait" && "等待"}
        {j.state === "up" && (j.ingest ? "入库中…" : j.total ? `${Math.round(urlFrac(j) * 100)}%` : j.done ? bytes(j.done) : "连接中…")}
        {j.state === "done" && <span style={{ color: "var(--accent)" }}>✓ 完成</span>}
        {j.state === "dup" && <span className="muted">已存在</span>}
        {j.state === "err" && <span className="text-red-600" title={j.msg}>✗ 失败</span>}
      </span>
    </li>
  );
});

function sendOne(file: File, query: string, onPct: (p: number) => void): Promise<{ status: string; id?: string; error?: string }> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/v1/media/upload?${query}`);
    let lastPct = -1;
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      const pct = Math.round((e.loaded / e.total) * 100);
      if (pct === 100 || pct - lastPct >= 2) {
        lastPct = pct;
        onPct(pct);
      }
    };
    xhr.onload = () => {
      try {
        const r = JSON.parse(xhr.responseText);
        const first = r?.data?.results?.[0];
        if (first) resolve({ status: first.status, id: first.id, error: first.error });
        else resolve({ status: "error", error: r?.error?.message ?? `HTTP ${xhr.status}` });
      } catch {
        resolve({ status: "error", error: `HTTP ${xhr.status}` });
      }
    };
    xhr.onerror = () => resolve({ status: "error", error: "网络错误" });
    xhr.onabort = () => resolve({ status: "error", error: "已取消" });
    xhr.ontimeout = () => resolve({ status: "error", error: "上传超时" });
    const fd = new FormData();
    fd.append("file", file, file.name);
    xhr.send(fd);
  });
}

type SendResult = { status: string; id?: string; error?: string };

/** 已创建的分片会话(同一个 File 失败后重试时断点续传,只补传缺失的分片) */
const chunkSessions = new WeakMap<File, { uploadId: string }>();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 上传一个分片(PUT 原始二进制),返回 HTTP 状态;status=0 表示网络错误 */
function putChunk(url: string, blob: Blob, onLoaded: (loaded: number) => void): Promise<{ status: number; error?: string }> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onLoaded(e.loaded);
    };
    xhr.onload = () => {
      let error: string | undefined;
      if (xhr.status >= 300) {
        try {
          error = JSON.parse(xhr.responseText)?.error?.message;
        } catch {
          /* 非 JSON 响应(如 CDN 错误页) */
        }
      }
      resolve({ status: xhr.status, error: error ?? (xhr.status >= 300 ? `HTTP ${xhr.status}` : undefined) });
    };
    xhr.onerror = () => resolve({ status: 0, error: "网络错误" });
    xhr.ontimeout = () => resolve({ status: 0, error: "上传超时" });
    xhr.onabort = () => resolve({ status: 0, error: "已取消" });
    xhr.send(blob);
  });
}

/** 值得重试的失败:网络错误、限流、5xx 与 Cloudflare 的 52x 超时类错误 */
const retryable = (status: number) => status === 0 || status === 408 || status === 429 || status >= 500;

async function jsonCall<T>(method: string, url: string, body?: unknown): Promise<{ status: number; data?: T; error?: string; details?: T }> {
  try {
    const r = await fetch(url, { method, headers: body === undefined ? undefined : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), credentials: "same-origin" });
    const j = await r.json().catch(() => null);
    return { status: r.status, data: j?.data as T, error: j?.error?.message ?? (r.ok ? undefined : `HTTP ${r.status}`), details: j?.error?.details as T | undefined };
  } catch {
    return { status: 0, error: "网络错误" };
  }
}

/**
 * 大文件分片上传:init → 逐片 PUT(失败自动退避重试、可续传)→ complete。
 * 每片都小于 Cloudflare 橙/黄云的单次请求体上限(100MB),服务端按序合并后走与普通上传相同的入库流程。
 */
async function sendChunked(file: File, query: string, onPct: (p: number) => void): Promise<SendResult> {
  let uploadId = chunkSessions.get(file)?.uploadId;
  let chunkSize = 0;
  let total = 0;
  let received = new Set<number>();
  if (uploadId) {
    const st = await jsonCall<{ chunkSize: number; total: number; received: number[] }>("GET", `/api/v1/media/upload/${uploadId}`);
    if (st.data) {
      chunkSize = st.data.chunkSize;
      total = st.data.total;
      received = new Set(st.data.received);
    } else uploadId = undefined; // 会话已过期/不存在 → 重新开始
  }
  if (!uploadId) {
    const init = await jsonCall<{ uploadId: string; chunkSize: number; total: number }>("POST", "/api/v1/media/upload/init", { filename: file.name, size: file.size, mime: file.type });
    if (!init.data) return { status: "error", error: init.error ?? "无法创建分片上传" };
    uploadId = init.data.uploadId;
    chunkSize = init.data.chunkSize;
    total = init.data.total;
    chunkSessions.set(file, { uploadId });
  }

  const sizeOf = (i: number) => Math.min(chunkSize, file.size - i * chunkSize);
  let done = 0;
  for (const i of received) done += sizeOf(i);
  let lastPct = -1;
  const report = (loaded: number) => {
    const pct = Math.min(99, Math.round(((done + loaded) / file.size) * 100));
    if (pct !== lastPct) {
      lastPct = pct;
      onPct(pct);
    }
  };
  report(0);
  for (let i = 0; i < total; i++) {
    if (received.has(i)) continue;
    const blob = file.slice(i * chunkSize, i * chunkSize + sizeOf(i));
    let lastErr = "";
    let ok = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt) await sleep(Math.min(8000, 1000 * 2 ** (attempt - 1)));
      const r = await putChunk(`/api/v1/media/upload/${uploadId}/chunk?index=${i}`, blob, report);
      if (r.status >= 200 && r.status < 300) {
        ok = true;
        break;
      }
      lastErr = r.error ?? `HTTP ${r.status}`;
      if (!retryable(r.status)) {
        if (r.status === 404) chunkSessions.delete(file); // 会话失效,下次从头来
        return { status: "error", error: `第 ${i + 1}/${total} 片失败:${lastErr}` };
      }
    }
    if (!ok) return { status: "error", error: `第 ${i + 1}/${total} 片多次重试仍失败:${lastErr}(再次点击上传可从断点继续)` };
    done += blob.size;
    report(0);
  }

  onPct(100);
  const res = await jsonCall<{ results?: Array<{ status: string; id?: string; error?: string }> }>("POST", `/api/v1/media/upload/${uploadId}/complete?${query}`, {});
  chunkSessions.delete(file);
  const first = res.data?.results?.[0] ?? res.details?.results?.[0];
  if (first) return { status: first.status, id: first.id, error: first.error };
  return { status: "error", error: res.error ?? "合并请求失败" };
}

/** 按文件大小选择上传方式:超过分片大小 → 分片上传;否则单次 multipart */
function sendFile(file: File, query: string, chunkBytes: number, onPct: (p: number) => void): Promise<SendResult> {
  return chunkBytes > 0 && file.size > chunkBytes ? sendChunked(file, query, onPct) : sendOne(file, query, onPct);
}

/** 上传结果横幅(弹窗顶部浮层,不再塞在历史列表底部) */
interface Banner {
  id: number;
  ok: number;
  dup: number;
  fail: number;
  targetName: string;
  /** 是否有已入库内容可查看 */
  canView: boolean;
}

/** 单个下载批次(直链上传):每批请求一次,便于逐批展示进度 */
const URL_BATCH = 5;
/** 单轮最多处理的链接数(与服务端单次请求 ≤50 条的约束一致,超出的留在文本框里下一轮继续) */
const URL_ROUND_MAX = 50;
/** 后台静默下载单个任务最多的链接数(与服务端 FETCH_MAX_URLS 一致) */
const URL_BG_MAX = 200;

/**
 * 历史列表自动跟随:上传期间把「第一个未完成的行」滚到列表顶部,
 * 已成功的行自然被推到窗口上方,下一批露出;结束后回到顶部(只剩失败项时从头看)。
 */
function useFollowActive(list: React.RefObject<HTMLUListElement | null>, firstActive: number, running: boolean) {
  useEffect(() => {
    const el = list.current;
    if (!el) return;
    if (!running || firstActive < 0) {
      el.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    const row = el.querySelector<HTMLElement>(`[data-i="${firstActive}"]`);
    if (row) el.scrollTo({ top: Math.max(0, row.offsetTop - 4), behavior: "smooth" });
  }, [list, firstActive, running]);
}

const LIST_CLS = "relative max-h-56 space-y-1 overflow-y-auto overscroll-contain rounded-xl pr-1 text-sm";

export default function UploadDialog({ defaultAlbum, onClose }: { defaultAlbum: string | null; onClose: () => void }) {
  const { me, can } = useApp();
  const router = useRouter();
  const [albums, setAlbums] = useState<AlbumLite[]>([]);
  const [album, setAlbum] = useState(defaultAlbum ?? "");
  const [storage, setStorage] = useState("local");
  const [conc, setConc] = useState(3);
  const [dupSkip, setDupSkip] = useState(true);
  /** 保留原文件名:不自动重命名,同名已存在则该文件报冲突(偏好存 localStorage) */
  const [keepName, setKeepNameState] = useState(false);
  useEffect(() => {
    try {
      if (localStorage.getItem("pgs-upload-keepname") === "1") setKeepNameState(true);
    } catch {
      /* 隐私模式 */
    }
  }, []);
  const setKeepName = (v: boolean) => {
    setKeepNameState(v);
    try {
      localStorage.setItem("pgs-upload-keepname", v ? "1" : "0");
    } catch {
      /* 忽略 */
    }
  };
  /** 直链「后台静默下载」:提交为后台任务(复用任务托盘),可立即关闭对话框;偏好存 localStorage */
  const [bgFetch, setBgFetchState] = useState(false);
  const [bgBusy, setBgBusy] = useState(false);
  const [bgNotice, setBgNotice] = useState<{ id: number; ok: boolean; title: string; sub: string } | null>(null);
  useEffect(() => {
    try {
      if (localStorage.getItem("pgs-upload-bgfetch") === "1") setBgFetchState(true);
    } catch {
      /* 隐私模式 */
    }
  }, []);
  const setBgFetch = (v: boolean) => {
    setBgFetchState(v);
    try {
      localStorage.setItem("pgs-upload-bgfetch", v ? "1" : "0");
    } catch {
      /* 忽略 */
    }
  };
  const [mode, setMode] = useState<"file" | "url" | "archive">("file");
  const [jobs, setJobs] = useState<Job[]>([]);
  const [urlText, setUrlText] = useState("");
  const [urlJobs, setUrlJobs] = useState<UrlJob[]>([]);
  const [running, setRunning] = useState(false);
  /** 本地文件已开始过的轮数(>0 且仍有待传项时,按钮显示「继续上传」) */
  const [round, setRound] = useState(0);
  const [urlRound, setUrlRound] = useState(0);
  const [banner, setBanner] = useState<Banner | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const fileList = useRef<HTMLUListElement>(null);
  const urlList = useRef<HTMLUListElement>(null);
  const urlAbort = useRef<AbortController | null>(null);
  useEffect(() => () => urlAbort.current?.abort(), []);
  const bannerSeq = useRef(0);

  useEffect(() => {
    api<{ albums: AlbumLite[] }>("/albums").then((r) => setAlbums(r.albums)).catch(() => undefined);
  }, []);

  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  // 后台任务提交成功的提示 8 秒后自动收起(失败提示保留到手动关闭)
  useEffect(() => {
    if (!bgNotice || !bgNotice.ok) return;
    const t = setTimeout(() => setBgNotice((b) => (b && b.id === bgNotice.id ? null : b)), 8000);
    return () => clearTimeout(t);
  }, [bgNotice]);

  // 全部成功的横幅 10 秒后自动收起;有失败项的横幅保留到手动关闭或下一轮开始
  useEffect(() => {
    if (!banner || banner.fail > 0) return;
    const t = setTimeout(() => setBanner((b) => (b && b.id === banner.id ? null : b)), 10000);
    return () => clearTimeout(t);
  }, [banner]);

  const target = albums.find((a) => a.code === album);
  const targetName = target?.name ?? "未归类(收件箱)";
  // 只读挂载目录不允许写入,提前禁用上传按钮并给出说明,避免用户上传后才收到 403
  const readOnlyTarget = !!target?.readonly;
  const arc = useArchiveUpload({
    album,
    storage,
    dupSkip,
    keepName,
    canSub: can("album.manage"),
    blocked: readOnlyTarget,
    onViewAlbum: () => {
      onClose();
      router.push(album ? `/albums/${album}` : "/");
    },
  });
  /** 文件/直链上传进行中,或压缩包正在分片上传:锁定对话框(不可关闭、不可切换) */
  const locked = running || arc.busy;
  const where = target
    ? target.kind === "mounted"
      ? `服务器目录 ${target.rootPath ?? "(挂载目录)"}${target.readonly ? "(只读)" : ""}`
      : target.storage === "s3"
        ? "对象存储 (S3)"
        : `数据目录 albums/${target.code}/`
    : storage === "s3"
      ? "对象存储 (S3) · 未归类收件箱"
      : "数据目录 albums/_inbox/ · 未归类收件箱(仅登录用户可见)";

  const urls = urlText
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  const firstActiveFile = jobs.findIndex((j) => j.state === "wait" || j.state === "up");
  const firstActiveUrl = urlJobs.findIndex((j) => j.state === "wait" || j.state === "up");
  useFollowActive(fileList, mode === "file" ? firstActiveFile : -1, running);
  useFollowActive(urlList, mode === "url" ? firstActiveUrl : -1, running);

  function announce(ok: number, dup: number, fail: number) {
    setBanner({ id: ++bannerSeq.current, ok, dup, fail, targetName, canView: ok + dup > 0 });
  }

  function add(list: FileList | File[]) {
    if (running) return;
    const ok = Array.from(list).filter((f) => /^(image|video)\//.test(f.type) || LOCAL_EXT_RE.test(f.name));
    if (!ok.length) return;
    // 上一批已完成的成功项不再保留:新一批只与「失败 / 待传」项共存
    setJobs((j) => [...j.filter((x) => x.state === "wait" || x.state === "err"), ...ok.map((file) => ({ file, state: "wait" as const, pct: 0 }))]);
    setBanner(null);
  }

  function query() {
    const q = new URLSearchParams();
    if (album) q.set("album", album);
    else q.set("storage", storage);
    q.set("duplicate", dupSkip ? "skip" : "keep");
    if (keepName) q.set("keepName", "1");
    return q.toString();
  }

  async function start() {
    setRunning(true);
    setBanner(null);
    setRound((r) => r + 1);
    const q = query();
    const chunkBytes = (me?.features.uploadChunkMb ?? 0) * 1024 * 1024;
    const snapshot = jobs;
    const queue = snapshot.map((_, i) => i).filter((i) => snapshot[i].state === "wait" || snapshot[i].state === "err");
    let cursor = 0;
    let created = 0;
    let dups = 0;
    let failed = 0;
    const set = (i: number, patch: Partial<Job>) =>
      setJobs((js) => {
        const cur = js[i];
        if (!cur) return js;
        const next = js.slice();
        next[i] = { ...cur, ...patch };
        return next;
      });
    const worker = async () => {
      while (cursor < queue.length) {
        const i = queue[cursor++];
        set(i, { state: "up", pct: 0, msg: undefined });
        const r = await sendFile(snapshot[i].file, q, chunkBytes, (pct) => set(i, { pct }));
        if (r.status === "created") {
          created++;
          set(i, { state: "done", pct: 100, id: r.id });
        } else if (r.status === "duplicate") {
          dups++;
          set(i, { state: "dup", pct: 100, id: r.id, msg: "已存在,已跳过" });
        } else {
          failed++;
          set(i, { state: "err", msg: r.error });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(conc, 10)) }, worker));
    // 有失败项:自动清掉已成功 / 已存在的历史,只剩失败项等待「继续上传」;全部成功则下一次回到「开始上传」
    if (failed > 0) setJobs((js) => js.filter((j) => j.state === "err"));
    else setRound(0);
    setRunning(false);
    announce(created, dups, failed);
    window.dispatchEvent(new Event("pgs:changed"));
    window.dispatchEvent(new Event("pgs:albums"));
  }

  /** 清空:文件模式清空列表;直链模式同时清空成功/失败记录与文本框里的链接 */
  function clearAll() {
    if (mode === "file") {
      setJobs([]);
      setRound(0);
    } else {
      setUrlJobs([]);
      setUrlText("");
      setUrlRound(0);
    }
    setBanner(null);
  }

  /** 后台静默下载:一次提交为后台任务,服务器端逐条下载入库;本窗口随时可关,进度见任务托盘,完成后全局通知 + 图库静默刷新 */
  async function submitBackground() {
    if (!urls.length || bgBusy) return;
    const list = urls.slice(0, URL_BG_MAX);
    const rest = urls.slice(URL_BG_MAX);
    setBgBusy(true);
    setBanner(null);
    try {
      await api("/jobs/fetch", {
        method: "POST",
        json: { urls: list, album: album || undefined, storage: album ? undefined : storage, duplicate: dupSkip ? "skip" : "keep", keepName },
      });
      setUrlText(rest.join("\n"));
      setUrlJobs([]);
      setUrlRound(0);
      setBgNotice({
        id: ++bannerSeq.current,
        ok: true,
        title: `已提交后台下载:${list.length} 条链接`,
        sub: `目标「${targetName}」· 可直接关闭本窗口,进度见左下角「后台任务」,完成后会通知并自动刷新${rest.length ? `;另有 ${rest.length} 条超出单任务上限,留在框里可继续提交` : ""}`,
      });
      window.dispatchEvent(new Event("pgs:jobs"));
    } catch (e) {
      setBgNotice({ id: ++bannerSeq.current, ok: false, title: "提交后台下载失败", sub: (e as Error).message });
    } finally {
      setBgBusy(false);
    }
  }

  async function startUrls() {
    if (bgFetch) return submitBackground();
    if (!urls.length) return;
    const batchUrls = urls.slice(0, URL_ROUND_MAX);
    const rest = urls.slice(URL_ROUND_MAX);
    setRunning(true);
    setBanner(null);
    setUrlRound((r) => r + 1);
    const final: UrlJob[] = batchUrls.map((url) => ({ url, state: "wait" as const }));
    setUrlJobs(final.slice());
    let created = 0;
    let dups = 0;
    let failed = 0;
    const ac = new AbortController();
    urlAbort.current = ac;
    for (let from = 0; from < batchUrls.length; from += URL_BATCH) {
      const slice = batchUrls.slice(from, from + URL_BATCH);
      const to = from + slice.length;
      for (let i = from; i < to; i++) final[i] = { ...final[i], state: "up", done: 0, total: 0, ingest: false };
      setUrlJobs(final.slice());
      const results: Array<{ status?: string; id?: string; error?: string } | undefined> = [];
      let fallback = "";
      let lastPaint = 0;
      const paint = (force = false) => {
        const now = Date.now();
        if (!force && now - lastPaint < 120) return;
        lastPaint = now;
        setUrlJobs(final.slice());
      };
      const onEvent = (ev: { t: string; i?: number; d?: number; tot?: number; name?: string; r?: { status?: string; id?: string; error?: string } }) => {
        const k = from + (ev.i ?? 0);
        if (ev.i === undefined || k < from || k >= to) return;
        if (ev.t === "p") {
          final[k] = { ...final[k], done: ev.d ?? 0, total: ev.tot ?? 0 };
          paint();
        } else if (ev.t === "ingest") {
          final[k] = { ...final[k], ingest: true, name: ev.name };
          paint(true);
        } else if (ev.t === "r") {
          results[ev.i] = ev.r;
          const res = ev.r;
          if (res?.status === "created") {
            final[k] = { url: final[k].url, state: "done", id: res.id, name: final[k].name };
          } else if (res?.status === "duplicate") {
            final[k] = { url: final[k].url, state: "dup", id: res.id, msg: "已存在,已跳过", name: final[k].name };
          } else {
            final[k] = { url: final[k].url, state: "err", msg: res?.error || "没有返回结果", name: final[k].name };
          }
          paint(true);
        }
      };
      try {
        const resp = await fetch("/api/v1/media/upload-url", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ urls: slice, album: album || undefined, storage: album ? undefined : storage, duplicate: dupSkip ? "skip" : "keep", keepName, stream: true }),
          credentials: "same-origin",
          signal: ac.signal,
        });
        if (!resp.ok || !resp.body) {
          let msg = `请求失败 (${resp.status})`;
          try {
            const j = await resp.json();
            msg = j?.error?.message || msg;
          } catch {
            /* 非 JSON */
          }
          throw new Error(msg);
        }
        const reader = resp.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (value) buf += dec.decode(value, { stream: !done });
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            try {
              onEvent(JSON.parse(line));
            } catch {
              /* 忽略坏行 */
            }
          }
          if (done) break;
        }
      } catch (e) {
        fallback = ac.signal.aborted ? "已取消" : (e as Error).message;
      }
      for (let i = from; i < to; i++) {
        const res = results[i - from];
        if (res?.status === "created") created++;
        else if (res?.status === "duplicate") dups++;
        else {
          failed++;
          if (final[i].state !== "err") final[i] = { url: final[i].url, state: "err", msg: res?.error || fallback || "没有返回结果" };
        }
      }
      setUrlJobs(final.slice());
      if (ac.signal.aborted) break;
    }
    urlAbort.current = null;
    // 失败链接回填到文本框(连同本轮未处理的剩余链接),成功项从文本框移除;有失败时历史只保留失败行
    const failedRows = final.filter((j) => j.state === "err");
    setUrlText([...failedRows.map((j) => j.url), ...rest].join("\n"));
    if (failed > 0) setUrlJobs(failedRows);
    if (failed === 0 && rest.length === 0) setUrlRound(0);
    setRunning(false);
    announce(created, dups, failed);
    window.dispatchEvent(new Event("pgs:changed"));
    window.dispatchEvent(new Event("pgs:albums"));
  }

  const pendingCount = jobs.filter((j) => j.state === "wait" || j.state === "err").length;
  const settled = jobs.filter((j) => j.state === "done" || j.state === "dup" || j.state === "err").length;
  const jobFailed = jobs.filter((j) => j.state === "err").length;
  const urlSettled = urlJobs.filter((j) => j.state === "done" || j.state === "dup" || j.state === "err").length;
  const urlFailed = urlJobs.filter((j) => j.state === "err").length;
  const fileContinue = round > 0;
  const urlContinue = urlRound > 0;

  return (
    <div
      className="fixed inset-0 z-[120] flex items-center justify-center"
      style={{
        paddingTop: "calc(env(safe-area-inset-top, 0px) + 46px)",
        paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 58px)",
        paddingLeft: "0.5rem",
        paddingRight: "0.5rem",
      }}
      onClick={() => !locked && onClose()}
    >
      <div className="absolute inset-0 bg-black/45 backdrop-blur-sm" />
      <div
        className="glass-strong fade-in relative flex w-full max-w-2xl flex-col overflow-hidden rounded-3xl shadow-2xl"
        style={{ maxHeight: "100%" }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* 后台下载提交结果 */}
        {bgNotice && (
          <div
            role="status"
            aria-live="polite"
            className="absolute inset-x-3 top-3 z-20 flex items-center gap-2 rounded-2xl px-4 py-2.5 text-sm shadow-lg backdrop-blur-md"
            style={{
              animation: "albumbar-in .22s ease-out",
              background: bgNotice.ok ? "color-mix(in srgb, var(--accent) 28%, var(--surface))" : "color-mix(in srgb, #ef4444 30%, var(--surface))",
              border: "1px solid color-mix(in srgb, var(--fg) 12%, transparent)",
            }}
          >
            <span className="shrink-0 text-base">{bgNotice.ok ? "⏳" : "⚠️"}</span>
            <div className="min-w-0 flex-1">
              <div className="font-medium">{bgNotice.title}</div>
              <div className="muted text-xs leading-snug">{bgNotice.sub}</div>
            </div>
            {bgNotice.ok && (
              <button className="btn btn-primary shrink-0 !py-0.5 text-xs" onClick={onClose}>
                关闭窗口
              </button>
            )}
            <button className="btn shrink-0 !py-0.5 text-xs" onClick={() => setBgNotice(null)} aria-label="关闭提示">
              ✕
            </button>
          </div>
        )}

        {/* 结果横幅:浮在弹窗顶部,成功 / 失败数量一目了然 */}
        {banner && !bgNotice && (
          <div
            role="status"
            aria-live="polite"
            className="absolute inset-x-3 top-3 z-20 flex items-center gap-2 rounded-2xl px-4 py-2.5 text-sm shadow-lg backdrop-blur-md"
            style={{
              animation: "albumbar-in .22s ease-out",
              background: banner.fail
                ? "color-mix(in srgb, #f59e0b 30%, var(--surface))"
                : "color-mix(in srgb, var(--accent) 28%, var(--surface))",
              border: "1px solid color-mix(in srgb, var(--fg) 12%, transparent)",
            }}
          >
            <span className="shrink-0 text-base">{banner.fail ? "⚠️" : "✅"}</span>
            <div className="min-w-0 flex-1">
              <div className="font-medium">
                成功 {banner.ok} 个{banner.dup ? `,已存在 ${banner.dup} 个` : ""}
                {banner.fail ? <span className="text-red-600">,失败 {banner.fail} 个</span> : ""}
              </div>
              <div className="muted truncate text-xs">
                {banner.fail ? "已清除成功项,仅保留失败项,可点「继续上传」重试" : "缩略图与元数据会在后台生成"} · 目标「{banner.targetName}」
              </div>
            </div>
            {banner.canView && (
              <button
                className="btn btn-primary shrink-0 !py-0.5 text-xs"
                onClick={() => {
                  onClose();
                  router.push(album ? `/albums/${album}` : "/");
                }}
              >
                查看
              </button>
            )}
            <button className="btn shrink-0 !py-0.5 text-xs" onClick={() => setBanner(null)} aria-label="关闭提示">
              ✕
            </button>
          </div>
        )}

        <div className="flex shrink-0 items-center gap-2 px-5 pt-4">
          <h2 className="text-lg font-semibold">上传图片 / 视频</h2>
          <button className="btn ml-auto !py-1 text-xs" onClick={onClose} disabled={locked} title={arc.busy ? "压缩包上传中,请勿退出" : undefined}>
            ✕
          </button>
        </div>

        {/* 上传方式切换:本地文件(拖拽/点击) / 直链上传 */}
        <div className="flex shrink-0 gap-1.5 px-5 pt-2">
          <button
            className={`btn !py-1 text-xs ${mode === "file" ? "btn-primary" : ""}`}
            onClick={() => setMode("file")}
            disabled={locked}
          >
            📁 本地文件
          </button>
          <button
            className={`btn !py-1 text-xs ${mode === "url" ? "btn-primary" : ""}`}
            onClick={() => setMode("url")}
            disabled={locked}
          >
            🔗 直链上传
          </button>
          <button
            className={`btn !py-1 text-xs ${mode === "archive" ? "btn-primary" : ""}`}
            onClick={() => setMode("archive")}
            disabled={locked}
          >
            📦 压缩包
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-3" style={{ WebkitOverflowScrolling: "touch" }}>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="text-sm">
              <span className="muted mb-1 block text-xs">上传到相册</span>
              <AlbumField
                albums={albums}
                value={album}
                onChange={setAlbum}
                rootLabel="未归类(收件箱)"
                title="选择上传到哪个相册"
                description="点左侧小箭头展开 / 收起子文件夹(双击文件夹名也可),点文件夹名选中,最后点「选定」。只读挂载相册不能写入,已置灰。"
                disabled={locked}
              />
            </div>
            {!album && me?.features.s3 ? (
              <label className="text-sm">
                <span className="muted mb-1 block text-xs">存储位置</span>
                <select className="field" value={storage} onChange={(e) => setStorage(e.target.value)} disabled={locked}>
                  <option value="local">本地数据目录</option>
                  <option value="s3">对象存储 S3</option>
                </select>
              </label>
            ) : (
              <label className="text-sm">
                <span className="muted mb-1 block text-xs">并发上传数 (1-10)</span>
                <input className="field" type="number" min={1} max={10} value={conc} onChange={(e) => setConc(Number(e.target.value) || 1)} disabled={locked} />
              </label>
            )}
          </div>
          <p className="muted mt-2 text-xs">📍 文件将保存到:{where}</p>
          {readOnlyTarget && (
            <p className="mt-2 rounded-xl p-2 text-xs" style={{ background: "rgba(220,38,38,.12)", color: "#b91c1c" }}>
              该挂载相册为只读,无法上传。如需写入,请让管理员在相册设置里关闭「只读」。
            </p>
          )}
          <label className="mt-2 flex items-center gap-2 text-sm">
            <input type="checkbox" checked={dupSkip} onChange={(e) => setDupSkip(e.target.checked)} disabled={locked} /> 跳过同一相册内的重复文件(按内容哈希)
          </label>
          <label className="mt-1.5 flex items-start gap-2 text-sm">
            <input className="mt-1" type="checkbox" checked={keepName} onChange={(e) => setKeepName(e.target.checked)} disabled={locked} />
            <span>
              保留原文件名,不自动重命名
              <span className="muted block text-xs">
                {keepName
                  ? "同一位置已有同名文件时,该文件会提示冲突而不上传(不会覆盖、也不会加随机后缀);仅替换文件系统不允许的字符。"
                  : "默认:同名文件已存在时自动加随机后缀,两份都保留。"}
              </span>
            </span>
          </label>

          {mode === "archive" ? (
            arc.body
          ) : mode === "file" ? (
            <>
              <div
                className={`mt-3 rounded-2xl border-2 border-dashed border-line p-5 text-center text-sm transition ${running ? "cursor-not-allowed opacity-50" : "cursor-pointer hover:border-[var(--accent)]"}`}
                onClick={() => !running && input.current?.click()}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  add(e.dataTransfer.files);
                }}
              >
                拖拽文件到这里,或点击选择
                <input
                  ref={input}
                  type="file"
                  multiple
                  accept="image/*,video/*,.heic,.heif,.mkv,.avi"
                  hidden
                  /* 阻止冒泡到外层 div 的 onClick,否则会再次触发 input.click() 导致文件选择器重复弹出 */
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) => {
                    e.target.files && add(e.target.files);
                    // 清空 value,保证再次选择同一批文件也能触发 change
                    e.target.value = "";
                  }}
                />
              </div>

              {jobs.length > 0 && (
                <>
                  <FileProgress jobs={jobs} running={running} settled={settled} failed={jobFailed} />
                  <ul ref={fileList} className={LIST_CLS}>
                    {jobs.map((j, i) => (
                      <FileJobRow key={`${i}-${j.file.name}-${j.file.size}`} i={i} j={j} />
                    ))}
                  </ul>
                </>
              )}
            </>
          ) : (
            <>
              <textarea
                className="field mt-3 min-h-[7rem] resize-y font-mono text-[12px] leading-relaxed"
                placeholder={"一行一个图片/视频直链,例如:\nimages-assets.nasa.gov/image/carina_nebula/carina_nebula~orig.png\nhttps://example.com/video.mp4"}
                value={urlText}
                onChange={(e) => setUrlText(e.target.value)}
                disabled={locked}
              />
              <p className="muted mt-1 text-xs">
                {bgFetch
                  ? `支持图片与视频直链,可省略 https://;后台下载单个任务最多 ${URL_BG_MAX} 条。`
                  : `支持图片与视频直链,可省略 https://;一轮最多 ${URL_ROUND_MAX} 条(超出部分留在框里下一轮继续)。服务器会下载后按上面的相册/存储设置入库;失败的链接会自动回填到框里,可修改后「继续上传」。`}
              </p>
              <label className="mt-2 flex items-start gap-2 text-sm">
                <input className="mt-1" type="checkbox" checked={bgFetch} onChange={(e) => setBgFetch(e.target.checked)} disabled={locked} />
                <span>
                  后台静默下载
                  <span className="muted block text-xs">
                    {bgFetch
                      ? "提交后由服务器在后台逐条下载并入库,可立即关闭本窗口或离开页面;进度在左下角「后台任务」里查看、可随时取消,完成后弹出通知并自动刷新图库。失败的链接会在通知里列出。"
                      : "默认:保持本窗口打开,逐批下载并实时显示每条结果。勾选后改为交给服务器后台完成,适合大文件或大量链接。"}
                  </span>
                </span>
              </label>
              {urlJobs.length > 0 && (
                <>
                  <UrlProgress jobs={urlJobs} running={running} settled={urlSettled} failed={urlFailed} />
                  <ul ref={urlList} className={LIST_CLS}>
                    {urlJobs.map((j, i) => (
                      <UrlJobRow key={`${i}-${j.url}`} i={i} j={j} />
                    ))}
                  </ul>
                </>
              )}
            </>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-line/60 px-5 py-3" style={{ paddingBottom: "max(0.75rem, env(safe-area-inset-bottom, 0px))" }}>
          {mode === "archive" ? (
            <>
              <span className="muted text-xs">{arc.hint}</span>
              {arc.footer}
            </>
          ) : (
            <>
          <span className="muted text-xs">
            {mode === "file"
              ? jobs.length
                ? `共 ${jobs.length} 个文件`
                : "支持图片与视频,可多选"
              : urls.length
                ? `共 ${urls.length} 条链接${bgFetch && urls.length > URL_BG_MAX ? `(本次提交前 ${URL_BG_MAX} 条)` : ""}`
                : "一行一个直链"}
          </span>
          <button className="btn ml-auto" onClick={clearAll} disabled={running || (mode === "file" ? !jobs.length : !urlJobs.length && !urlText)}>
            清空
          </button>
          {mode === "file" ? (
            <button className="btn btn-primary" onClick={start} disabled={running || !pendingCount || readOnlyTarget}>
              {running ? "上传中…" : `${fileContinue ? "继续上传" : "开始上传"}${pendingCount ? ` (${pendingCount})` : ""}`}
            </button>
          ) : (
            <button className="btn btn-primary" onClick={startUrls} disabled={running || bgBusy || !urls.length || readOnlyTarget}>
              {bgFetch
                ? bgBusy
                  ? "提交中…"
                  : `提交后台下载${urls.length ? ` (${Math.min(urls.length, URL_BG_MAX)})` : ""}`
                : running
                  ? "下载中…"
                  : `${urlContinue ? "继续上传" : "开始入库"}${urls.length ? ` (${urls.length})` : ""}`}
            </button>
          )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
