// SPDX-License-Identifier: MIT
/** 生图工作台:前后端共用的类型与尺寸换算(纯函数,不依赖任何服务端模块)。 */

export const RATIOS = ["auto", "1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16", "21:9"] as const;
export const RESOLUTIONS = ["1K", "2K", "4K"] as const;
export type Resolution = (typeof RESOLUTIONS)[number];

export const LIMITS = { rounds: 200, concurrency: 8, n: 8, refsPerRequest: 16, prompt: 32000, pool: 5000, target: 10000, fallbacks: 8 } as const;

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

export interface ProfileDto {
  id: string;
  name: string;
  baseUrl: string;
  /** 手动填写的模型名;为空 = 点「模型列表」时统一向接口请求 */
  models: string[];
  hasKey: boolean;
  keyHint: string;
}

/** 参考图大小上限(MB,按账户设置):超过则转为高清预览 */
export const REF_MB = { min: 0.5, max: 30, default: 4 } as const;
/** 单次请求里全部参考图的合计上限(MB),张数多时按张数均分,避免内存与请求体失控 */
export const REF_TOTAL_MB = 64;

export interface ImageGenConfigDto {
  refMaxMB: number;
  /** 当前选中配置的地址 / Key 状态(兼容旧版字段) */
  baseUrl: string;
  model: string;
  timeoutSec: number;
  hasKey: boolean;
  keyHint: string;
  activeId: string;
  profiles: ProfileDto[];
}

export interface ModelGroup {
  profileId: string;
  name: string;
  models: string[];
  /** manual = 配置里手动填写;remote = 向接口请求得到 */
  source: "manual" | "remote";
  error?: string;
}

/** 历史记录:最近一次任务之外,只保留最近 5 条;批量任务不写入历史 */
export const HISTORY_KEEP = 5;

export interface RefInfo {
  /** 上传时已转为高清预览(仅用于界面提示) */
  hd?: boolean;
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
  /** 实际完成该请求的「配置名 · 模型」(启用备选配置时可能与主配置不同) */
  via?: string;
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
  /** 主配置 id;空 = 当前选中的配置 */
  profileId?: string;
  /** 备选配置:主配置额度不足 / 被拒绝时按顺序调用 */
  fallbackIds?: string[];
  /** 批量任务:不写入历史,仅在内存中保留 */
  batch?: boolean;
  /** 目标张数,达到即停止;0 = 不限(跑完所有批次) */
  targetCount?: number;
}

export interface TaskDto {
  id: string;
  createdAt: string;
  status: TaskStatus;
  /** 任务所属账户(v1.6.19 起;旧任务为空,仅管理员可见) */
  ownerId?: string;
  ownerName?: string;
  params: TaskParams;
  items: TaskItemDto[];
}
