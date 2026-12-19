// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { albumTotals } from '../../src/server/album-totals.ts';

test('多个根、子树先查询、缺失计数和可见集合隔离', () => {
  const tree = new Map([['a', [{id:'b'}, {id:'c'}]], ['b', [{id:'d'}]]]);
  const counts = new Map([['a',{media:2,size:12}], ['c',{media:1,size:5}], ['d',{media:3,size:10}]]);
  const all = albumTotals(tree, counts, null);
  const limited = albumTotals(tree, counts, new Set(['a','c']));
  assert.deepEqual(all('b'), {media:3,size:10});
  assert.deepEqual(all('a'), {media:6,size:27});
  assert.deepEqual(limited('a'), {media:3,size:17});
  assert.deepEqual(limited('e'), {media:0,size:0});
  assert.deepEqual(all('a'), {media:6,size:27});
});

test('万层目录不溢栈,平铺列表每个节点仅读一次计数', () => {
  const tree = new Map();
  for (let i = 1; i < 10000; i++) tree.set(String(i-1), [{id:String(i)}]);
  let reads = 0;
  const total = albumTotals(tree, {get() { reads++; return {media:1,size:2}; }}, null);
  for (let i = 0; i < 10000; i++) assert.equal(total(String(i)).media, 10000-i);
  assert.equal(reads, 10000);
});
