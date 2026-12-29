// SPDX-License-Identifier: MIT
/** 后台任务相关的前端类型与小工具(与 server/archive/jobs.ts#jobDto 对应) */

export interface JobDto {
  id: string;
  kind: "extract" | "pack" | "fetch" | "import";
  status: "uploading" | "downloading" | "queued" | "running" | "done" | "failed" | "canceled" | "expired";
  title: string;
  stage: string;
  progress: { doneFiles: number; totalFiles: number; doneBytes: number; totalBytes: number };
  stats: { created?: number; duplicate?: number; skipped?: number; failed?: number; albums?: number; missing?: number; archiveRetained?: boolean; errors?: Array<{ name: string; error: string }>; curPct?: number; speed?: number };
  error: string | null;
  owner: { id: string; name: string };
  background: boolean;
  createdAt: string;
  finishedAt: string | null;
  clearedAt: string | null;
  params: { album: string | null; albumName: string | null; autoSub: boolean; hasPassword: boolean; mode: string | null; includeSub: boolean; filename: string | null; source: "url" | "upload"; batchId?: string | null };
  detail: {
    source: "album" | "files";
    albumName: string | null;
    includeSub: boolean | null;
    files: number;
    bytes: number;
    images: number;
    videos: number;
    folders: Array<{ path: string; files: number; bytes: number }>;
    foldersTruncated?: boolean;
  } | null;
  share: { ready: boolean; expired: boolean; url: string | null; fileName: string | null; fileSize: number; expiresAt: string | null; downloads: number; lastDownloadAt: string | null } | null;
}

export const jobActive = (j: Pick<JobDto, "status">) => j.status === "uploading" || j.status === "downloading" || j.status === "queued" || j.status === "running";

/** 进度 0..1:有字节总量按字节,否则按文件数 */
/** 同一批次(batchId)的直链任务在托盘里折叠成一行总进度(A10) */
export function groupBatches<T extends JobDto>(list: T[]): T[] {
  const out: T[] = [];
  const seen = new Map<string, number>();
  for (const j of list) {
    const id = j.kind === "fetch" ? j.params.batchId : null;
    if (!id) {
      out.push(j);
      continue;
    }
    const at = seen.get(id);
    if (at === undefined) {
      seen.set(id, out.length);
      out.push({ ...j, title: j.title });
      continue;
    }
    const g = out[at];
    out[at] = {
      ...g,
      status: g.status === "running" || j.status === "running" ? "running" : g.status,
      title: "批量直链导入",
      progress: {
        doneFiles: g.progress.doneFiles + j.progress.doneFiles,
        totalFiles: g.progress.totalFiles + j.progress.totalFiles,
        doneBytes: g.progress.doneBytes + j.progress.doneBytes,
        totalBytes: g.progress.totalBytes + j.progress.totalBytes,
      },
    };
  }
  return out;
}

export function jobFraction(j: JobDto): number {
  const p = j.progress;
  // 直链下载:总字节未知,按「已完成文件数 + 正在下载各文件的完成度」估算
  if (j.kind === "fetch" || j.kind === "import") return p.totalFiles > 0 ? Math.min(1, (p.doneFiles + (j.stats.curPct ?? 0)) / p.totalFiles) : j.status === "done" ? 1 : 0;
  if (p.totalBytes > 0) return Math.min(1, p.doneBytes / p.totalBytes);
  if (p.totalFiles > 0) return Math.min(1, p.doneFiles / p.totalFiles);
  return j.status === "done" ? 1 : 0;
}

/** 过期时间可选项(小时);null = 永久 */
export const EXPIRY_CHOICES: Array<{ value: string; label: string; hours: number | null }> = [
  { value: "1", label: "1 小时", hours: 1 },
  { value: "24", label: "24 小时", hours: 24 },
  { value: "72", label: "3 天", hours: 72 },
  { value: "168", label: "7 天", hours: 168 },
  { value: "720", label: "30 天", hours: 720 },
  { value: "never", label: "永久", hours: null },
];

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 回退到 execCommand */
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

export const absUrl = (rel: string) => (typeof window === "undefined" ? rel : `${window.location.origin}${rel}`);
