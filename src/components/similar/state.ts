// SPDX-License-Identifier: MIT
/**
 * 「找相似」弹窗的会话状态:存 sessionStorage(同一标签页刷新不丢;关闭标签页即清除),
 * 只有用户手动点弹窗右上角的 ✕(或在列表界面按 Esc)才会清除。事件 `pgs:similar` 通知宿主刷新。
 */
const KEY = "pgs-similar";

export interface SimilarSession {
  /** 以哪张图片为基准 */
  id: string;
  name: string;
  /** 当前页码(1 起) */
  page: number;
  /** 之前的基准图(「以它为基准」逐级回退) */
  history?: Array<{ id: string; name: string; page: number }>;
}

export function readSimilar(): SimilarSession | null {
  try {
    const v = JSON.parse(sessionStorage.getItem(KEY) || "null") as Partial<SimilarSession> | null;
    if (v && typeof v.id === "string" && /^[a-z0-9]{6,32}$/i.test(v.id)) {
      return { id: v.id, name: typeof v.name === "string" ? v.name : "", page: Number.isInteger(v.page) && (v.page as number) >= 1 ? (v.page as number) : 1, history: Array.isArray(v.history) ? v.history.slice(-20) : [] };
    }
  } catch {
    /* 隐私模式 / 数据损坏:当作没有 */
  }
  return null;
}

export function writeSimilar(s: SimilarSession | null): void {
  try {
    if (s) sessionStorage.setItem(KEY, JSON.stringify(s));
    else sessionStorage.removeItem(KEY);
  } catch {
    /* 忽略 */
  }
  window.dispatchEvent(new Event("pgs:similar"));
}

export function openSimilar(id: string, name: string): void {
  writeSimilar({ id, name, page: 1 });
}

/** 以另一张图为基准继续找(F5),当前基准压栈 */
export function rebaseSimilar(id: string, name: string): void {
  const cur = readSimilar();
  writeSimilar({ id, name, page: 1, history: cur ? [...(cur.history ?? []), { id: cur.id, name: cur.name, page: cur.page }].slice(-20) : [] });
}

export function backSimilar(): void {
  const cur = readSimilar();
  const prev = cur?.history?.at(-1);
  if (cur && prev) writeSimilar({ ...prev, history: cur.history!.slice(0, -1) });
}
