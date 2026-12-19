// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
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
