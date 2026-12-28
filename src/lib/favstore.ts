"use client";
// SPDX-License-Identifier: MIT
import { useSyncExternalStore } from "react";
import { api } from "./api";

/**
 * 收藏状态的前端共享仓库(模块级单例):
 * 图库瓦片、相册页瓦片、查看器顶栏的「♥」读取同一份状态,任何一处改动,其余处立刻同步(包括 Keep-Alive 保活着的其它标签页)。
 * 服务端列表的 `fav` 字段在每次加载后通过 seedFavs 写入;本地操作乐观更新,失败回滚。
 *
 * 事件(window):
 *  - `pgs:favchanged`  收藏/取消/归类/分类增删改后触发,收藏夹视图与分类面板据此静默刷新;
 *  - `pgs:favpick`     请求弹出「归类」面板(detail: {id, name});由 FavPickerHost 响应;
 *  - `pgs:favtoast`    简短提示(detail: string | {msg, ms})。
 */

const map = new Map<string, boolean>();
const subs = new Set<() => void>();

function emit() {
  subs.forEach((f) => f());
}

function subscribe(cb: () => void) {
  subs.add(cb);
  return () => {
    subs.delete(cb);
  };
}

/**
 * 本地收藏状态表的容量上限:连续浏览数千张图时表不能无限增长。
 * 取值远大于任何图库 live 窗口(lib/gallery-window.ts#liveCap ≤ 1280 条 × 数个同时存活的图库视图);
 * 超出时按插入顺序淘汰最旧的条目——被淘汰的 id 一般早已滚出内存窗口,再次出现时由服务端列表的 `fav` 字段重新校准。
 */
export const FAV_MAP_CAP = 4000;

function trimMap() {
  if (map.size <= FAV_MAP_CAP) return;
  let drop = map.size - FAV_MAP_CAP;
  for (const k of map.keys()) {
    map.delete(k);
    if (--drop <= 0) break;
  }
}

/** 用服务端返回的列表项校准本地状态 */
export function seedFavs(items: ReadonlyArray<{ id: string; fav?: boolean }>) {
  let changed = false;
  for (const it of items) {
    const v = !!it.fav;
    if (map.get(it.id) !== v) {
      map.delete(it.id); // 重新插入 = 视为最近使用
      map.set(it.id, v);
      changed = true;
    }
  }
  trimMap();
  if (changed) emit();
}

export function useFav(id: string, fallback?: boolean): boolean {
  return useSyncExternalStore(
    subscribe,
    () => map.get(id) ?? !!fallback,
    () => !!fallback,
  );
}

export function favNow(id: string, fallback?: boolean): boolean {
  return map.get(id) ?? !!fallback;
}

export function setFavLocal(id: string, v: boolean) {
  map.delete(id);
  map.set(id, v);
  trimMap();
  emit();
}

const fire = (name: string, detail?: unknown) => window.dispatchEvent(new CustomEvent(name, { detail }));
export const favChanged = () => fire("pgs:favchanged");
/** 轻提示;`ms` 为停留时长(默认 3200ms)。不只用于收藏:相册重扫结果等也复用这个全局轻提示 */
export const favToast = (msg: string, ms?: number) => fire("pgs:favtoast", ms ? { msg, ms } : msg);

/**
 * 点击「♥」:
 *  - 未收藏 → 立即收藏(放入「未分类」)并弹出归类面板,可顺手选分类;
 *  - 已收藏 → 弹出归类面板(可改分类或取消收藏)。
 */
export async function toggleFav(id: string, name: string, fallback?: boolean): Promise<void> {
  if (favNow(id, fallback)) {
    fire("pgs:favpick", { id, name });
    return;
  }
  setFavLocal(id, true);
  try {
    await api(`/favorites/item/${encodeURIComponent(id)}`, { method: "PUT", json: {} });
    favChanged();
    fire("pgs:favpick", { id, name, added: true });
  } catch (e) {
    setFavLocal(id, false);
    favToast(`收藏失败:${(e as Error).message}`);
  }
}

export async function unfav(id: string): Promise<void> {
  setFavLocal(id, false);
  try {
    await api(`/favorites/item/${encodeURIComponent(id)}`, { method: "DELETE" });
    favChanged();
  } catch (e) {
    setFavLocal(id, true);
    favToast(`取消收藏失败:${(e as Error).message}`);
  }
}
