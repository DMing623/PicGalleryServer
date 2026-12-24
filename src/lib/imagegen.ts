// SPDX-License-Identifier: MIT
/** 生图工作台:前后端共用的类型与尺寸换算(纯函数,不依赖任何服务端模块)。 */

export const RATIOS = ["auto", "1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16", "21:9"] as const;
export const RESOLUTIONS = ["1K", "2K", "4K"] as const;
export type Resolution = (typeof RESOLUTIONS)[number];

export const LIMITS = { rounds: 200, concurrency: 8, n: 8, refsPerRequest: 16, prompt: 32000, pool: 5000 } as const;

/**
 * 比例 + 分辨率 → "宽x高";auto 返回空串(不向接口传 size)。
 * 1K 的 1:1 / 3:2 / 2:3 用 OpenAI 的标准尺寸;其余按目标像素面积换算,
 * 宽高取 16 的倍数,最长边 ≤3840,总像素 ≤3840×2160。
 */
export function computeSize(ratio: string, res: Resolution): string {
  const m = /^(\d+):(\d+)$/.exec(ratio);
  if (!m) return "";
  if (res === "1K") {
    const std: Record<string, string> = { "1:1": "1024x1024", "3:2": "1536x1024", "2:3": "1024x1536" };
    if (std[ratio]) return std[ratio];
  }
  const r = Number(m[1]) / Number(m[2]);
  const max = 3840 * 2160;
  const area = res === "1K" ? 1024 * 1024 : res === "2K" ? 2048 * 2048 : max;
  let w = Math.min(3840, Math.sqrt(area * r));
  let h = Math.min(3840, w / r);
  w = h * r;
  let W = Math.round(w / 16) * 16;
  let H = Math.round(h / 16) * 16;
  while (W * H > max) {
    if (W >= H) W -= 16;
    else H -= 16;
  }
  return `${W}x${H}`;
}

export interface ImageGenConfigDto {
  baseUrl: string;
  model: string;
  timeoutSec: number;
  hasKey: boolean;
  keyHint: string;
}

export interface RefInfo {
  /** "m:<媒体 id>" 或 "u:<上传 id>" */
  ref: string;
  name: string;
}

export type ItemStatus = "queued" | "running" | "done" | "failed" | "canceled";
export type TaskStatus = "running" | "done" | "failed" | "canceled" | "interrupted";

export interface TaskItemDto {
  index: number;
  status: ItemStatus;
  refs: string[];
  results: string[];
  error?: string;
  ms?: number;
}

export interface TaskParams {
  prompt: string;
  model: string;
  size: string;
  quality: string;
  background: string;
  outputFormat: string;
  n: number;
  extra: string;
  rounds: number;
  concurrency: number;
  fixedRefs: RefInfo[];
  /** 抽图相册:""=不抽图;"_unsorted"=未归类 */
  poolAlbum: string;
  poolRecursive: boolean;
  perRound: number;
  targetAlbum: string;
  saveNote: boolean;
}

export interface TaskDto {
  id: string;
  createdAt: string;
  status: TaskStatus;
  params: TaskParams;
  items: TaskItemDto[];
}
