// SPDX-License-Identifier: MIT
import test from "node:test";
import assert from "node:assert/strict";
import { PAGE, arOf, dropFromPages, emptyStore, evictHead, evictTail, layoutAll, liveCap, reconcileTail, segmentsOf, silentWant, visibleRange } from "../../src/lib/gallery-window.ts";

const mk = (n, seed = 1) => {
  let s = seed;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  return Array.from({ length: n }, (_, i) => ({ id: `m${i}`, width: 400 + Math.floor(rnd() * 1600), height: 300 + Math.floor(rnd() * 1800) }));
};
const storeWith = (items, size = PAGE) => {
  const st = emptyStore();
  for (let i = 0; i < items.length; i += size) st.livePages.push({ cursor: i ? `c${i}` : null, n: Math.min(size, items.length - i) });
  return st;
};

test("arOf 钳制宽高比", () => {
  assert.equal(arOf(null, null), 1);
  assert.equal(arOf(1000, 100), 3);
  assert.equal(arOf(100, 1000), 0.35);
});

test("liveCap 按设备档位递增", () => {
  assert.ok(liveCap({ lite: true }) < liveCap({ lite: false, memGB: 4 }));
  assert.ok(liveCap({ lite: false, memGB: 4 }) < liveCap({ lite: false }));
  assert.ok(liveCap({ lite: false }) < liveCap({ lite: false, memGB: 8 }));
  assert.equal(liveCap({ lite: false, memGB: 2 }), liveCap({ lite: true }));
});

test("淘汰头部后版面与全量在内存时完全一致", () => {
  const all = mk(1000);
  const full = layoutAll(all, { headAr: [], tailAr: [] }, 5, 200, 4);
  const st = storeWith(all);
  const cut = evictHead(all, st, 400, 700);
  assert.ok(cut > 0 && cut % PAGE === 0);
  assert.equal(st.headAr.length, cut);
  assert.equal(st.headPages.length, cut / PAGE);
  const part = layoutAll(all.slice(cut), st, 5, 200, 4);
  const tiles = (l) => l.cols.flat().map((t) => [t.it.id, Math.round(t.top * 1000)]).sort();
  const fullMap = new Map(tiles(full));
  for (const [id, top] of tiles(part)) assert.equal(top, fullMap.get(id), id);
  assert.ok(part.headGap.every((h) => h > 0));
  // 总高度一致:每列 头占位 + live + 尾占位 与全量同列高度对应
  const totalFull = Math.max(...full.cols.map((c) => c.at(-1).top + c.at(-1).h));
  const totalPart = Math.max(...part.cols.map((c) => c.at(-1).top + c.at(-1).h));
  assert.equal(Math.round(totalFull), Math.round(totalPart));
});

test("淘汰尾部 + 尾部占位保持总高度;游标指向被淘汰的首页", () => {
  const all = mk(900, 7);
  const full = layoutAll(all, { headAr: [], tailAr: [] }, 4, 220, 4);
  const st = storeWith(all);
  const r = evictTail(all, st, 400, 300);
  assert.ok(r.keep < all.length && r.keep >= 400 && r.keep > 300);
  assert.equal(st.tailAr.length, all.length - r.keep);
  assert.equal(r.nextCursor, `c${r.keep}`);
  const part = layoutAll(all.slice(0, r.keep), st, 4, 220, 4);
  const colEnd = (l, c) => {
    const col = l.cols[c];
    return col.length ? col.at(-1).top + col.at(-1).h + 4 + l.tailGap[c] : 0;
  };
  for (let c = 0; c < 4; c++) assert.equal(Math.round(colEnd(part, c)), Math.round(full.cols[c].at(-1).top + full.cols[c].at(-1).h));
});

test("视口保护:不会淘汰视口 / 查看器附近的页", () => {
  const all = mk(1200);
  const st = storeWith(all);
  assert.equal(evictHead(all, st, 400, 50), 0);
  assert.equal(st.headPages.length, 0);
  assert.equal(evictTail(all, st, 400, 1190).keep, all.length);
  assert.equal(st.tailPages.length, 0);
});

test("未超过上限或页账目不一致时不淘汰", () => {
  const a = mk(300);
  assert.equal(evictHead(a, storeWith(a), 400, 300), 0);
  const b = mk(1000);
  const st = storeWith(b);
  st.livePages[0].n = 1;
  assert.equal(evictHead(b, st, 400, 900), 0);
  assert.equal(evictTail(b, st, 400, 0).keep, 1000);
});

test("dropFromPages 同步扣减页内条数", () => {
  const a = mk(200);
  const st = storeWith(a);
  dropFromPages(a, st, new Set(["m1", "m90", "m91"]));
  assert.deepEqual(st.livePages.map((p) => p.n), [79, 78, 40]);
});

test("segmentsOf 头 / 尾占位 + 窗口内瓦片;visibleRange 给出下标区间", () => {
  const all = mk(300);
  const lay = layoutAll(all, { headAr: [1, 1, 1, 1, 1, 1], tailAr: [1, 1, 1, 1, 1, 1, 1, 1] }, 3, 200, 4);
  const segs = segmentsOf(lay.cols[0], 0, 600, lay.headGap[0], lay.tailGap[0], 4);
  assert.equal(segs[0].kind, "gap");
  assert.equal(segs.at(-1).kind, "gap");
  assert.ok(segs.some((s) => s.kind === "tile"));
  const v = visibleRange(lay, 0, 600);
  assert.ok(v.min >= 0 && v.max > v.min && v.max < 300);
  assert.deepEqual(visibleRange(null, 0, 1), { min: 0, max: Infinity });
});

test("5000 张连续浏览:live 条目数始终 ≤ 上限,版面数据线性且很小", () => {
  const cap = liveCap({ lite: false });
  const st = emptyStore();
  let items = [];
  const all = mk(5000, 3);
  let peak = 0;
  for (let i = 0; i < all.length; i += PAGE) {
    const page = all.slice(i, i + PAGE);
    st.livePages.push({ cursor: i ? `c${i}` : null, n: page.length });
    items = items.concat(page);
    const cut = evictHead(items, st, cap, items.length - PAGE * 2);
    if (cut) items = items.slice(cut);
    peak = Math.max(peak, items.length);
  }
  assert.ok(peak <= cap + PAGE, `peak=${peak}`);
  assert.equal(st.headAr.length + items.length, 5000);
  assert.equal(st.headPages.length * PAGE + items.length, 5000);
});

test("silentWant:有被淘汰的尾部时只重取 live 条数,不把尾部条目拉回 live", () => {
  const st = emptyStore();
  assert.equal(silentWant(st, 30, 80, 400), 80); // 没有尾部:至少取一页
  assert.equal(silentWant(st, 500, 80, 400), 400); // 受 liveCap 限制
  st.tailPages.push({ cursor: "t0", n: 80 });
  assert.equal(silentWant(st, 30, 80, 400), 30); // 有尾部:不抬高到 80
  assert.equal(silentWant(st, 500, 80, 400), 400);
  assert.equal(silentWant(st, 0, 80, 400), 1);
});

test("reconcileTail:条数与游标都对得上才保留尾部,否则清空占位", () => {
  const mkStore = () => {
    const st = emptyStore();
    st.livePages.push({ cursor: null, n: 100 });
    st.tailPages.push({ cursor: "t0", n: 2 }, { cursor: "t1", n: 1 });
    st.tailAr.push(1, 1, 1);
    return st;
  };
  const ok = mkStore();
  assert.equal(reconcileTail(ok, 100, 100, "t0"), true);
  assert.equal(ok.tailPages.length, 2);
  assert.equal(ok.tailAr.length, 3);
  const deleted = mkStore(); // 批量删除后 live 变少
  assert.equal(reconcileTail(deleted, 90, 100, "t9"), false);
  assert.deepEqual([deleted.tailPages.length, deleted.tailAr.length], [0, 0]);
  const moved = mkStore(); // 条数相同但边界游标变了(中间有新增 + 删除)
  assert.equal(reconcileTail(moved, 100, 100, "other"), false);
  assert.equal(moved.tailAr.length, 0);
  const ended = mkStore(); // 尾部已被删光
  assert.equal(reconcileTail(ended, 100, 100, null), false);
  assert.equal(reconcileTail(emptyStore(), 5, 5, null), false); // 无尾部:调用方照常更新游标
});
