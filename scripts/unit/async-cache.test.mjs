// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { asyncCache } from '../../src/server/async-cache.ts';

for (const first of ['old', 'new']) {
  test(`失效隔离: ${first} 先完成`, async () => {
    const old = Promise.withResolvers(), fresh = Promise.withResolvers();
    const queue = [old, fresh];
    const cache = asyncCache(5000, () => queue.shift().promise);
    const a = cache.get();
    await Promise.resolve();
    cache.invalidate();
    const b = cache.get();
    assert.notEqual(a, b);
    assert.equal(cache.get(), b);
    if (first === 'new') { fresh.resolve(2); await b; }
    old.resolve(1);
    assert.equal(await a, 1);
    if (first === 'old') assert.equal(cache.get(), b);
    fresh.resolve(2);
    assert.equal(await b, 2);
    assert.equal(await cache.get(), 2);
  });
}
test('失败可重试,TTL 自完成时起算', async () => {
  let time = 0, count = 0;
  const cache = asyncCache(5, async () => {
    if (++count === 1) throw Error('retry');
    time += 10;
    return count;
  }, () => time);
  await assert.rejects(cache.get(), /retry/);
  assert.equal(await cache.get(), 2);
  time = 14;
  assert.equal(await cache.get(), 2);
  time = 15;
  assert.equal(await cache.get(), 3);
});
