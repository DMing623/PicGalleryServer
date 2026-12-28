// SPDX-License-Identifier: MIT
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { isLite } from "@/lib/perf-tier";
import { isConstrainedConn, type ConnLike } from "@/lib/perf-boot";
import type { MediaItem } from "./Gallery";

/**
 * 高清预览加载:
 *  1) GET /media/:id/hd-token  申请 90 秒短期令牌(只对该图片有效)
 *  2) GET /media/:id/hd?t=…    取得带水印的高清 WebP → Blob URL → 后台异步预解码(img.decode)
 *  - 仅使用已加载的高清预览图进行缩放,绝不请求原始文件
 *  - 只保留「当前 + 前一张 + 后一张」的 Blob URL,切换时立即 revoke,避免内存持续增长
 *  - 预加载最多 2 张(相邻图片),且在当前图加载完成后才开始
 */

export interface HdState {
  status: "loading" | "ready" | "error";
  url?: string;
  error?: string;
  animated?: "0" | "1" | "degraded";
  degradedReason?: string | null;
}

/** 按屏幕分辨率选择请求宽度(服务端会吸附到 1280/1600/1920/2560 档位,并受 HD_WIDTH 上限约束) */
function wantWidth(): number {
  const constrained = isConstrained();
  const dpr = Math.min(constrained ? 1.5 : 3, window.devicePixelRatio || 1);
  // 以查看器舞台的真实尺寸计算(桌面端打开 420px 详情面板后舞台比窗口窄,不必多请求一档分辨率);取不到时退回窗口尺寸
  const stages = document.querySelectorAll<HTMLElement>(".viewer-stage");
  const st = stages.length ? stages[stages.length - 1] : null;
  const w = st && st.clientWidth > 0 ? st.clientWidth : window.innerWidth;
  const h = st && st.clientHeight > 0 ? st.clientHeight : window.innerHeight;
  return Math.round(Math.max(w * dpr, h * dpr * 0.75));
}

/** 省电档 / 省流量 / 低带宽:不预加载相邻图,也只保留当前这一张的 Blob URL */
function isConstrained(): boolean {
  if (typeof navigator === "undefined") return false;
  return isLite() || isConstrainedConn((navigator as Navigator & { connection?: ConnLike }).connection);
}

async function errorOf(res: Response): Promise<string> {
  let msg = `加载失败 (${res.status})`;
  try {
    const j = (await res.json()) as { error?: { message?: string } };
    if (j.error?.message) msg = j.error.message;
  } catch {
    /* 非 JSON */
  }
  if (res.status === 429) {
    const ra = res.headers.get("retry-after");
    msg = `${msg}${ra ? `(约 ${ra} 秒后可重试)` : ""}`;
  }
  return msg;
}

interface FetchedHd {
  url: string;
  animated: "0" | "1" | "degraded";
  degradedReason: string | null;
}

async function fetchHd(id: string, signal: AbortSignal): Promise<FetchedHd> {
  const w = wantWidth();
  const tRes = await fetch(`/api/v1/media/${id}/hd-token?w=${w}`, { credentials: "same-origin", cache: "no-store", signal });
  if (!tRes.ok) throw new Error(await errorOf(tRes));
  const tj = (await tRes.json()) as { data?: { token: string; width: number } };
  const token = tj.data?.token;
  if (!token) throw new Error("获取高清访问令牌失败");
  const res = await fetch(`/api/v1/media/${id}/hd?t=${encodeURIComponent(token)}&w=${tj.data?.width ?? w}`, {
    credentials: "same-origin",
    cache: "no-store",
    signal,
  });
  if (!res.ok) throw new Error(await errorOf(res));
  const animRaw = res.headers.get("x-pgs-animated");
  const animated: "0" | "1" | "degraded" = animRaw === "1" || animRaw === "degraded" ? animRaw : "0";
  const degradedReason = res.headers.get("x-pgs-degraded-reason");
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  try {
    const pre = new Image();
    pre.decoding = "async";
    pre.src = url;
    if (typeof pre.decode === "function") {
      await pre.decode();
    }
  } catch {
    /* 浏览器不支持或预解码被忽略时仍正常返回 Blob URL */
  }
  if (signal.aborted) {
    URL.revokeObjectURL(url);
    throw new DOMException("Aborted", "AbortError");
  }
  return { url, animated, degradedReason };
}

export function useHd(items: MediaItem[], index: number) {
  const [states, setStates] = useState<Record<string, HdState>>({});
  const ctrls = useRef(new Map<string, AbortController>());
  const urls = useRef(new Map<string, string>());

  const release = useCallback((id: string) => {
    ctrls.current.get(id)?.abort();
    ctrls.current.delete(id);
    const u = urls.current.get(id);
    if (u) URL.revokeObjectURL(u);
    urls.current.delete(id);
    setStates((s) => {
      if (!(id in s)) return s;
      const n = { ...s };
      delete n[id];
      return n;
    });
  }, []);

  const start = useCallback((id: string) => {
    if (ctrls.current.has(id)) return;
    const ctrl = new AbortController();
    ctrls.current.set(id, ctrl);
    setStates((s) => ({ ...s, [id]: { status: "loading" } }));
    fetchHd(id, ctrl.signal)
      .then(({ url, animated, degradedReason }) => {
        if (ctrls.current.get(id) !== ctrl) {
          URL.revokeObjectURL(url); // 已被移出窗口
          return;
        }
        urls.current.set(id, url);
        setStates((s) => ({ ...s, [id]: { status: "ready", url, animated, degradedReason } }));
      })
      .catch((e: Error) => {
        if (ctrl.signal.aborted || ctrls.current.get(id) !== ctrl) return;
        setStates((s) => ({ ...s, [id]: { status: "error", error: e.message || "加载失败" } }));
      });
  }, []);

  const cur = items[index];
  const curId = cur && cur.kind === "image" ? cur.id : null;
  const state: HdState | null = curId ? states[curId] ?? { status: "loading" } : null;
  const curStatus = state?.status;

  // 只保留 当前 + 前一张 + 后一张(受限环境只保留当前):释放窗口外的 Blob URL
  useEffect(() => {
    const keep = new Set<string>();
    for (const i of isConstrained() ? [index] : [index - 1, index, index + 1]) {
      const it = items[i];
      if (it && it.kind === "image") keep.add(it.id);
    }
    for (const id of [...ctrls.current.keys()]) if (!keep.has(id)) release(id);
  }, [index, items, release]);

  // 加载当前图
  useEffect(() => {
    if (curId) start(curId);
  }, [curId, start]);

  // 当前图就绪后,预加载相邻 2 张
  useEffect(() => {
    if (curStatus !== "ready" || isConstrained()) return;
    const t = setTimeout(() => {
      for (const i of [index + 1, index - 1]) {
        const it = items[i];
        if (it && it.kind === "image") start(it.id);
      }
    }, 180);
    return () => clearTimeout(t);
  }, [curStatus, index, items, start]);

  // 卸载:全部释放
  useEffect(() => {
    const c = ctrls.current;
    const u = urls.current;
    return () => {
      for (const ctrl of c.values()) ctrl.abort();
      for (const url of u.values()) URL.revokeObjectURL(url);
      c.clear();
      u.clear();
    };
  }, []);

  const retry = useCallback(() => {
    if (!curId) return;
    release(curId);
    start(curId);
  }, [curId, release, start]);

  return { state, retry };
}
