// SPDX-License-Identifier: MIT
/**
 * 图库「长列表数据窗口」的纯逻辑(无 React / 无 IO,前端 Gallery 与单元测试共用)。
 *
 * 背景:DOM 窗口化只控制了渲染的节点数,`items` 数组本身仍随滚动无限增长(连续浏览 5000 张 = 5000 个对象 +
 * 5000 个 Tile + 每次追加都全量重排)。这里把「完整条目」与「版面数据」分开:
 *  - 内存里只保留最多 `liveCap` 条完整条目(live 窗口,按「页」为单位);
 *  - 被淘汰的页只留一个 `PageMeta{cursor,n}`(重新拉取用的游标 + 条数)和每项一个宽高比数字(`headAr` / `tailAr`);
 *  - 版面(瀑布流各列高度)始终由「头部压缩段 + live 条目 + 尾部压缩段」重新计算,所以滚动高度、滚动条与滚动位置不变,
 *    被淘汰的区域在列里用等高占位块表示;滚动回去时再按游标重新拉取该页。
 * 每个被淘汰条目只占 1 个 number(约 8 字节),相对一个 MediaItem 对象(数百字节 + 多个字符串)小两个数量级。
 */

export interface PageMeta {
  /** 请求这一页时用的游标(null = 第一页);重新加载被淘汰的页就靠它 */
  cursor: string | null;
  /** 这一页的条目数 */
  n: number;
}

export interface WinStore {
  /** 被淘汰的头部页(按列表顺序)及其条目宽高比 */
  headPages: PageMeta[];
  headAr: number[];
  /** 当前完整保留在内存中的页(与 items 数组一一对应) */
  livePages: PageMeta[];
  /** 被淘汰的尾部页(用户滚回上方后淘汰下方)及其条目宽高比;其首页游标即「下一页游标」 */
  tailPages: PageMeta[];
  tailAr: number[];
}

export function emptyStore(): WinStore {
  return { headPages: [], headAr: [], livePages: [], tailPages: [], tailAr: [] };
}

/** 瀑布流使用的宽高比:钳制在 0.35~3(与瓦片 aspect-ratio 一致) */
export function arOf(width: number | null, height: number | null): number {
  const raw = width && height ? width / height : 1;
  return Math.min(3, Math.max(0.35, raw));
}

/** 每页条数的整数倍,便于按页淘汰 */
export const PAGE = 80;

/**
 * 按设备档位决定内存里最多同时保留多少条完整条目(含 React 状态、瓦片对象、收藏标记等):
 * 省电档 / 内存 ≤2GB:400;≤4GB:640;未知或中配:880;≥8GB:1280。
 * 受限时更激进地淘汰;宽裕时窗口大一些,回滚时更少重新请求。
 */
export function liveCap(o: { lite: boolean; memGB?: number }): number {
  const m = o.memGB;
  if (o.lite || (m !== undefined && m <= 2)) return PAGE * 5;
  if (m !== undefined && m <= 4) return PAGE * 8;
  if (m !== undefined && m >= 8) return PAGE * 16;
  return PAGE * 11;
}

export interface Tile<T> {
  it: T;
  idx: number;
  ar: number;
  top: number;
  h: number;
}

export interface Layout<T> {
  /** 每列的 live 瓦片(top 为相对整列顶部的绝对位置,含被淘汰的头部) */
  cols: Tile<T>[][];
  /** 每列头部被淘汰条目占用的高度(0 = 没有) */
  headGap: number[];
  /** 每列尾部被淘汰条目占用的高度(0 = 没有) */
  tailGap: number[];
  /** live 内容覆盖的纵向范围:视口顶部高于 liveTop = 看到了头部占位;视口底部低于 liveBottom = 看到了尾部占位 */
  liveTop: number;
  liveBottom: number;
}

/**
 * 最矮列优先的瀑布流分列(与旧版 Gallery 的算法完全一致),但把头部 / 尾部被淘汰的条目也按同样规则摆放,
 * 因此整体版面与「全部条目都在内存里」时逐像素相同。`gap` = 瓦片间距(px)。
 */
export function layoutAll<T extends { width: number | null; height: number | null }>(
  items: T[],
  store: Pick<WinStore, "headAr" | "tailAr">,
  ncols: number,
  colW: number,
  gap: number,
): Layout<T> {
  const heights = new Array<number>(ncols).fill(0);
  const place = (ar: number): number => {
    let c = 0;
    for (let i = 1; i < ncols; i++) if (heights[i] < heights[c] - 0.5) c = i;
    heights[c] += colW / ar + gap;
    return c;
  };
  const headCnt = new Array<number>(ncols).fill(0);
  for (const ar of store.headAr) headCnt[place(ar)]++;
  const headEnd = heights.slice();

  const cols: Tile<T>[][] = Array.from({ length: ncols }, () => []);
  for (let idx = 0; idx < items.length; idx++) {
    const it = items[idx];
    const ar = arOf(it.width, it.height);
    let c = 0;
    for (let i = 1; i < ncols; i++) if (heights[i] < heights[c] - 0.5) c = i;
    const h = colW / ar;
    cols[c].push({ it, idx, ar, top: heights[c], h });
    heights[c] += h + gap;
  }
  const liveEnd = heights.slice();

  const tailCnt = new Array<number>(ncols).fill(0);
  for (const ar of store.tailAr) tailCnt[place(ar)]++;

  const headGap = headEnd.map((v, c) => (headCnt[c] > 0 ? Math.max(0, v - gap) : 0));
  const tailGap = heights.map((v, c) => (tailCnt[c] > 0 ? Math.max(0, v - liveEnd[c] - gap) : 0));
  let liveTop = 0;
  let liveBottom = Infinity;
  for (let c = 0; c < ncols; c++) {
    const col = cols[c];
    if (col.length) {
      liveTop = Math.max(liveTop, col[0].top);
      const last = col[col.length - 1];
      liveBottom = Math.min(liveBottom, last.top + last.h);
    } else {
      liveTop = Math.max(liveTop, headEnd[c]);
      liveBottom = Math.min(liveBottom, headEnd[c]);
    }
  }
  if (liveBottom === Infinity) liveBottom = 0;
  return { cols, headGap, tailGap, liveTop, liveBottom };
}

function liveTotal(store: WinStore): number {
  let s = 0;
  for (const p of store.livePages) s += p.n;
  return s;
}

/**
 * 淘汰头部(用户在向下浏览时):把最前面的若干整页移入 headPages / headAr。
 * `limIdx` = 不允许淘汰到的位置(视口 / 查看器当前图之前,已含安全余量):只淘汰完全位于 limIdx 之前的页。
 * 返回需要从 items 头部切掉的条数(0 = 不淘汰)。会原地修改 store。
 */
export function evictHead<T extends { width: number | null; height: number | null }>(items: T[], store: WinStore, cap: number, limIdx: number): number {
  if (items.length <= cap || store.livePages.length < 2 || liveTotal(store) !== items.length) return 0;
  let cut = 0;
  let k = 0;
  while (items.length - cut > cap && k < store.livePages.length - 1) {
    const n = store.livePages[k].n;
    if (cut + n > limIdx) break;
    cut += n;
    k++;
  }
  if (!k) return 0;
  for (const p of store.livePages.splice(0, k)) store.headPages.push(p);
  for (let i = 0; i < cut; i++) store.headAr.push(arOf(items[i].width, items[i].height));
  return cut;
}

/**
 * 淘汰尾部(用户滚回上方时):把最后的若干整页移入 tailPages / tailAr。
 * `limIdx` = 视口 / 查看器当前图所在的最大下标(已含余量);被淘汰的页必须整页位于其后。
 * 返回应保留的条数(= items.length 表示不淘汰)与新的「下一页游标」(淘汰页中第一页的请求游标)。
 */
export function evictTail<T extends { width: number | null; height: number | null }>(
  items: T[],
  store: WinStore,
  cap: number,
  limIdx: number,
): { keep: number; nextCursor: string | null } {
  const none = { keep: items.length, nextCursor: null as string | null };
  if (items.length <= cap || store.livePages.length < 2 || liveTotal(store) !== items.length) return none;
  let keep = items.length;
  let k = store.livePages.length;
  while (keep > cap && k > 1) {
    const n = store.livePages[k - 1].n;
    if (keep - n <= limIdx) break;
    keep -= n;
    k--;
  }
  if (k === store.livePages.length) return none;
  const ev = store.livePages.splice(k);
  store.tailPages.unshift(...ev);
  const ars: number[] = [];
  for (let i = keep; i < items.length; i++) ars.push(arOf(items[i].width, items[i].height));
  store.tailAr.unshift(...ars);
  return { keep, nextCursor: ev[0].cursor };
}

/** 删除若干条目后,同步扣减它们所在页的条数(保持 livePages 与 items 一一对应) */
export function dropFromPages(items: Array<{ id: string }>, store: WinStore, gone: Set<string>): void {
  const bounds: number[] = [];
  let a = 0;
  for (const p of store.livePages) {
    a += p.n;
    bounds.push(a);
  }
  let pi = 0;
  for (let i = 0; i < items.length; i++) {
    while (pi < bounds.length - 1 && i >= bounds[pi]) pi++;
    if (gone.has(items[i].id) && store.livePages[pi]) store.livePages[pi].n = Math.max(0, store.livePages[pi].n - 1);
  }
}

/**
 * 静默刷新要重新拉取多少条。已淘汰过尾部(tailPages 非空)时只重取「当前 live 条数」:
 * 多取会把本属于尾部占位的条目拉回 live,而 tailAr 仍按它们计版面,造成重复计入与页账目错位。
 */
export function silentWant(store: Pick<WinStore, "tailPages">, liveCount: number, limit: number, cap: number): number {
  return store.tailPages.length ? Math.max(1, Math.min(cap, liveCount)) : Math.min(cap, Math.max(limit, liveCount));
}

/**
 * 静默刷新拿到新的 live 段后对账尾部占位:仅当「条数没变且下一页游标仍等于尾部首页游标」时尾部仍然有效;
 * 否则(期间有批量删除 / 新增)丢弃尾部占位(它们在 live 下方,用户滚到那里时会按新游标重新翻页)。
 * 返回 true = 尾部保留(调用方不要改动「下一页游标」);false = 尾部已清空,调用方应把游标设为 nextCursor。会原地修改 store。
 */
export function reconcileTail(store: WinStore, fetched: number, liveBefore: number, nextCursor: string | null): boolean {
  if (!store.tailPages.length) return false;
  if (fetched === liveBefore && nextCursor !== null && nextCursor === store.tailPages[0].cursor) return true;
  store.tailPages = [];
  store.tailAr = [];
  return false;
}

/** 单列的分段渲染:二分定位 [winTop, winBottom] 内的瓦片,其余合并为等高占位;头 / 尾被淘汰区也是占位 */
export type Segment<T> = { kind: "tile"; t: Tile<T> } | { kind: "gap"; key: string; h: number };

export function segmentsOf<T extends { id: string }>(col: Tile<T>[], winTop: number, winBottom: number, headH: number, tailH: number, gap: number): Segment<T>[] {
  const n = col.length;
  const segs: Segment<T>[] = [];
  if (headH > 0) segs.push({ kind: "gap", key: "gh", h: headH });
  if (n === 0) {
    if (tailH > 0) segs.push({ kind: "gap", key: "gz", h: tailH });
    return segs;
  }
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (col[mid].top + col[mid].h < winTop) lo = mid + 1;
    else hi = mid;
  }
  const firstVis = lo;
  lo = firstVis;
  hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (col[mid].top <= winBottom) lo = mid + 1;
    else hi = mid;
  }
  const lastVis = lo - 1;
  if (firstVis > lastVis) {
    const first = col[0];
    const last = col[n - 1];
    segs.push({ kind: "gap", key: `g${first.it.id}`, h: last.top + last.h - first.top });
  } else {
    if (firstVis > 0) {
      const first = col[0];
      const last = col[firstVis - 1];
      segs.push({ kind: "gap", key: `gt-${first.it.id}`, h: last.top + last.h - first.top });
    }
    for (let i = firstVis; i <= lastVis; i++) segs.push({ kind: "tile", t: col[i] });
    if (lastVis < n - 1) {
      const first = col[lastVis + 1];
      const last = col[n - 1];
      segs.push({ kind: "gap", key: `gb-${first.it.id}`, h: last.top + last.h - first.top });
    }
  }
  if (tailH > 0) segs.push({ kind: "gap", key: "gz", h: tailH });
  void gap;
  return segs;
}

/** 视口范围内 live 条目的下标区间(用于决定哪些页可以安全淘汰);没有版面时返回「全部可见」以禁止淘汰 */
export function visibleRange<T>(layout: Layout<T> | null, winTop: number, winBottom: number): { min: number; max: number } {
  if (!layout) return { min: 0, max: Infinity };
  let min = Infinity;
  let max = -1;
  for (const col of layout.cols) {
    for (const t of col) {
      if (t.top + t.h < winTop || t.top > winBottom) continue;
      if (t.idx < min) min = t.idx;
      if (t.idx > max) max = t.idx;
    }
  }
  if (max < 0) return { min: 0, max: Infinity };
  return { min, max };
}
