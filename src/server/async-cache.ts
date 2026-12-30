// SPDX-License-Identifier: MIT
/** 单值缓存。Promise 身份就是当前代数;失效不打断旧调用者,但新调用者绝不等待旧查询。 */
export function asyncCache<T>(ttlMs: number, load: () => Promise<T>, now = Date.now) {
  let value: { data: T; until: number } | undefined;
  let pending: Promise<T> | undefined;
  return {
    get(): Promise<T> {
      if (value && now() < value.until) return Promise.resolve(value.data);
      if (pending) return pending;
      const current = Promise.resolve().then(load).then((data) => {
        if (pending === current) value = { data, until: now() + ttlMs };
        return data;
      }).finally(() => {
        if (pending === current) pending = undefined;
      });
      pending = current;
      return current;
    },
    invalidate() {
      value = undefined;
      pending = undefined;
    },
  };
}

/** 按 key 分桶的短 TTL 缓存(同 key 并发请求共用一次查询;最多保留 maxKeys 个 key,先进先出淘汰)。 */
export function keyedAsyncCache<T>(ttlMs: number, maxKeys = 64, now = Date.now) {
  const done = new Map<string, { data: T; until: number }>();
  const pend = new Map<string, Promise<T>>();
  return {
    get(key: string, load: () => Promise<T>): Promise<T> {
      const v = done.get(key);
      if (v && now() < v.until) return Promise.resolve(v.data);
      const running = pend.get(key);
      if (running) return running;
      const p: Promise<T> = Promise.resolve()
        .then(load)
        .then((data) => {
          if (pend.get(key) === p) {
            if (done.size >= maxKeys && !done.has(key)) done.delete(done.keys().next().value as string);
            done.set(key, { data, until: now() + ttlMs });
          }
          return data;
        })
        .finally(() => {
          if (pend.get(key) === p) pend.delete(key);
        });
      pend.set(key, p);
      return p;
    },
    clear() {
      done.clear();
      pend.clear();
    },
  };
}

/** 列表 total 计数缓存(P4):10 秒,按筛选条件分桶 */
export const totalCache = keyedAsyncCache<number>(10_000, 200);
