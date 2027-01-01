// SPDX-License-Identifier: MIT
/** 轻量语义化版本号解析与比较(纯函数,前后端及单测共用) */

export function parseSemver(raw: string | null | undefined): [number, number, number] | null {
  if (!raw) return null;
  const clean = raw.trim().replace(/^v/i, "");
  const m = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(clean);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** 比较两个版本:a > b 返回 1,a < b 返回 -1,相等或无法比较返回 0 */
export function compareSemver(a: string | null | undefined, b: string | null | undefined): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}
