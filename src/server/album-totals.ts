// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
interface Totals { media: number; size: number }

/** 每次组装 DTO 独立创建,避免复用其他访问者的可见范围。迭代后序遍历,不依赖调用栈深度。 */
export function albumTotals(
  children: ReadonlyMap<string | null, readonly { id: string }[]>,
  counts: ReadonlyMap<string, Totals>,
  allowed: ReadonlySet<string> | null,
) {
  const totals = new Map<string, Totals>();
  return (root: string): Totals => {
    const cached = totals.get(root);
    if (cached) return cached;
    const order = [root];
    const seen = new Set(order);
    for (const id of order) {
      for (const child of children.get(id) ?? []) {
        if (totals.has(child.id) || seen.has(child.id)) continue;
        seen.add(child.id);
        order.push(child.id);
      }
    }
    for (let i = order.length - 1; i >= 0; i--) {
      const id = order[i];
      const own = !allowed || allowed.has(id) ? counts.get(id) : undefined;
      let media = own?.media ?? 0;
      let size = own?.size ?? 0;
      for (const child of children.get(id) ?? []) {
        const sub = totals.get(child.id);
        if (sub) { media += sub.media; size += sub.size; }
      }
      totals.set(id, { media, size });
    }
    return totals.get(root)!;
  };
}
