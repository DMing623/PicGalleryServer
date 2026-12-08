// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import fs from "node:fs/promises";

/**
 * GIF 容器轻量解析与动图识别(纯 Node 实现,无项目内依赖,可直接单测)。
 *  - 流式扫描块结构(1MB 滑动窗口,不整文件读入内存、不触发 libvips mmap,避免 ext 挂载目录截断引发 SIGBUS)
 *  - 统计帧数(Image Descriptor 个数)、每帧延迟(Graphic Control Extension)、循环次数(NETSCAPE2.0)
 *  - 截断文件按「已完整扫描到的帧」处理,不抛错
 */

export interface GifInfo {
  isGif: boolean;
  valid: boolean;
  /** 多帧动图(valid && pages > 1) */
  animated: boolean;
  width: number;
  height: number;
  pages: number;
  /** 总播放次数(0 = 无限循环;无 NETSCAPE 扩展时为 1) */
  loop: number;
  /** 每帧延迟毫秒数(已按浏览器规则规整:≤10ms 视为 100ms) */
  delays: number[];
  /** 是否扫描到了尾部 trailer(false = 文件被截断或帧数超过扫描上限) */
  complete: boolean;
  reason?: string;
}

const NOT_GIF: GifInfo = { isGif: false, valid: false, animated: false, width: 0, height: 0, pages: 0, loop: 1, delays: [], complete: false, reason: "not_gif" };

const WINDOW = 1 << 20;
/** 扫描帧数上限(再多的动图也远超 HD 动画上限,没必要继续数) */
const MAX_SCAN_FRAMES = 20_000;

/** 浏览器对 GIF 极小延迟的统一处理:≤10ms 一律按 100ms 播放 */
export function normalizeFrameDelay(ms: number): number {
  return !Number.isFinite(ms) || ms <= 10 ? 100 : Math.round(ms);
}

export function isGifHeader(head: Buffer): boolean {
  return head.length >= 6 && head.subarray(0, 4).toString("latin1") === "GIF8" && (head[4] === 0x37 || head[4] === 0x39) && head[5] === 0x61;
}

export async function probeGifFile(file: string): Promise<GifInfo> {
  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(file, "r");
    const head = Buffer.alloc(13);
    const { bytesRead } = await fh.read(head, 0, 13, 0);
    if (bytesRead < 13 || !isGifHeader(head)) return NOT_GIF;
    const width = head.readUInt16LE(6);
    const height = head.readUInt16LE(8);
    const flags = head[10];

    const buf = Buffer.alloc(WINDOW);
    let start = 0;
    let len = 0;
    const handle = fh;
    const at = async (pos: number): Promise<number> => {
      if (pos >= start && pos < start + len) return buf[pos - start];
      const r = await handle.read(buf, 0, WINDOW, pos);
      start = pos;
      len = r.bytesRead;
      return len > 0 ? buf[0] : -1;
    };
    /** 跳过一串数据子块,返回终止符之后的位置;文件结束返回 -1 */
    const skipSub = async (p: number): Promise<number> => {
      for (;;) {
        const n = await at(p);
        if (n < 0) return -1;
        if (n === 0) return p + 1;
        p += 1 + n;
      }
    };

    let pos = 13;
    if (flags & 0x80) pos += 3 * (1 << ((flags & 7) + 1));
    let loop = 1;
    let pendingDelay = 0;
    const delays: number[] = [];
    let complete = false;
    let reason: string | undefined;

    while (delays.length < MAX_SCAN_FRAMES) {
      const b = await at(pos);
      if (b < 0) {
        reason = "truncated";
        break;
      }
      if (b === 0x3b) {
        complete = true;
        break;
      }
      if (b === 0x21) {
        const label = await at(pos + 1);
        pos += 2;
        if (label === 0xf9) {
          const lo = await at(pos + 2);
          const hi = await at(pos + 3);
          if (lo >= 0 && hi >= 0) pendingDelay = (lo | (hi << 8)) * 10;
        } else if (label === 0xff) {
          const size = await at(pos);
          if (size === 11) {
            const id = Buffer.alloc(11);
            for (let i = 0; i < 11; i++) id[i] = Math.max(0, await at(pos + 1 + i));
            const name = id.toString("latin1");
            if (name === "NETSCAPE2.0" || name === "ANIMEXTS1.0") {
              const sl = await at(pos + 12);
              const sid = await at(pos + 13);
              const l0 = await at(pos + 14);
              const l1 = await at(pos + 15);
              if (sl >= 3 && sid === 1 && l0 >= 0 && l1 >= 0) {
                const repeats = l0 | (l1 << 8); // GIF 存的是「重复次数」,换算成总播放次数(与 WebP/sharp 的 loop 语义一致)
                loop = repeats === 0 ? 0 : Math.min(65535, repeats + 1);
              }
            }
          }
        }
        const next = await skipSub(pos);
        if (next < 0) {
          reason = "truncated";
          break;
        }
        pos = next;
        continue;
      }
      if (b === 0x2c) {
        const lflags = await at(pos + 9);
        if (lflags < 0) {
          reason = "truncated";
          break;
        }
        pos += 10;
        if (lflags & 0x80) pos += 3 * (1 << ((lflags & 7) + 1));
        pos += 1; // LZW 最小码长
        const next = await skipSub(pos);
        if (next < 0) {
          reason = "truncated";
          break;
        }
        pos = next;
        delays.push(normalizeFrameDelay(pendingDelay));
        pendingDelay = 0;
        continue;
      }
      reason = "bad_block";
      break;
    }

    const pages = delays.length;
    return {
      isGif: true,
      valid: pages >= 1 && width > 0 && height > 0,
      animated: pages > 1 && width > 0 && height > 0,
      width,
      height,
      pages,
      loop,
      delays,
      complete,
      reason: pages >= 1 ? undefined : (reason ?? "no_frames"),
    };
  } catch {
    return NOT_GIF;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}
