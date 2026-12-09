// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
/**
 * 媒体处理的「有效上限」与「手动强制重试」登记(v1.6.6)。
 *
 * 为什么需要它:艺术扫描图常有数百 MB / 数亿像素。自动处理(上传、扫描)必须保守——同时可能有很多任务,
 * 不能为一张图拖垮整个服务;但「保守」不应该变成「永远失败」。所以上限分三层:
 *
 *   1. 自动处理(默认):
 *        像素上限  = 流式安全图(基线 JPEG / 非隔行 PNG / 条带或瓦片 TIFF,内存与像素数无关)取 max(MEDIA_MAX_INPUT_MP, MEDIA_MAX_STREAM_MP);
 *                    其余编码(渐进 / 隔行 / CMYK / 未知)只取 MEDIA_MAX_INPUT_MP。
 *        内存上限  = MEDIA_MAX_EST_MB(默认由容器内存推导)。
 *   2. 用户手动「重新处理」(forced):
 *        像素上限  = 流式安全图 FORCE_STREAM_MP、其余 FORCE_BUFFERED_MP(单次、管理员明确要求)。
 *        内存上限  = 物理上限 `physicalCeilingMB()`(容器内存 ×90% − 进程基础占用),而不是自动处理的保守值;
 *                    任务本来就会在队列里「独占启动」(别的图片任务都跑完才开始),所以只要估算装得进物理内存就值得试一次。
 *   3. 仍然装不下(估算 > 物理上限):才以 [LIMIT] 失败,并在错误信息里写清「已按手动重试放宽仍超过物理内存上限 X MB」,
 *      告诉用户需要多大内存的容器。
 *
 * 强制标记只存内存(带 6 小时 TTL):它只描述「这一次手动重试」,进程重启后自动恢复保守策略。
 */
import { config } from "../config";

/** 手动重试时的像素上限(MP):流式安全图的耗时只与像素数线性相关(490MP ≈ 3 秒),内存不变,可以放得很宽 */
export const FORCE_STREAM_MP = 20_000;
/** 手动重试时非流式图的像素上限(MP):真正的闸门是物理内存估算 */
export const FORCE_BUFFERED_MP = 5_000;

const FORCE_TTL_MS = 6 * 3600 * 1000;

const g = globalThis as typeof globalThis & { __pgsForce?: Map<string, number> };
const forced = (g.__pgsForce ??= new Map<string, number>());

/** 登记「用户手动要求重新处理」的媒体:这些任务按 forced 上限探测与处理 */
export function markForce(ids: Iterable<string>): void {
  const now = Date.now();
  for (const [k, exp] of forced) if (exp < now) forced.delete(k);
  for (const id of ids) forced.set(id, now + FORCE_TTL_MS);
}

export function isForced(id: string): boolean {
  const exp = forced.get(id);
  if (exp === undefined) return false;
  if (exp < Date.now()) {
    forced.delete(id);
    return false;
  }
  return true;
}

export function clearForce(id: string): void {
  forced.delete(id);
}

export function forcedCount(): number {
  return forced.size;
}

/** 物理内存上限(MB):容器内存 ×90% − 进程基础占用;只用于手动强制重试。不低于自动硬限制 */
export function physicalCeilingMB(): number {
  const d = config.media.derivation;
  const phys = Math.floor(d.limitMb * 0.9 - d.baseRssMb);
  return Math.max(phys, config.media.hardMaxMB, 0);
}

/** 当前任务适用的内存硬限制(MB,0 = 不设限) */
export function hardLimitMB(force: boolean): number {
  const hard = config.media.hardMaxMB;
  if (hard <= 0) return 0; // 管理员显式关闭了硬限制
  return force ? Math.max(hard, physicalCeilingMB()) : hard;
}

/** 当前任务适用的输入像素上限(MP) */
export function pixelCapMp(streamSafe: boolean | undefined, force = false): number {
  const base = config.media.maxInputMp;
  if (force) return Math.max(base, streamSafe ? FORCE_STREAM_MP : FORCE_BUFFERED_MP);
  return streamSafe ? Math.max(base, config.media.maxStreamMp) : base;
}

/** sharp 输入选项:逐行顺序读 + 对应的像素上限(解压炸弹防护) */
export function inputOptions(capMp: number) {
  return { failOn: "none" as const, limitInputPixels: Math.round(capMp * 1_000_000), sequentialRead: true };
}
