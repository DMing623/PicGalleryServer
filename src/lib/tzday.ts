// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
/**
 * 按指定 IANA 时区做「日历日」换算的纯函数(前后端共用,无 IO)。
 * 图库「时间线」以天为最小单位:一天 = 站点时区(设置 → 系统状态 → 时区)里的 00:00 ~ 次日 00:00,
 * 因此要把「YYYY-MM-DD」换算成 UTC 时刻区间再交给数据库查询(夏令时地区也按当天的真实偏移计算)。
 */

const fmtCache = new Map<string, Intl.DateTimeFormat>();

function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    fmtCache.set(tz, f);
  }
  return f;
}

/** 某 UTC 时刻在 tz 时区的偏移(毫秒,本地 - UTC) */
export function tzOffsetMs(tz: string, utcMs: number): number {
  const parts = fmt(tz).formatToParts(new Date(utcMs));
  const g = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const asUtc = Date.UTC(g("year"), g("month") - 1, g("day"), g("hour") % 24, g("minute"), g("second"));
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

export const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 校验并拆分 YYYY-MM-DD(年份限制在 1970~2999,日期必须真实存在) */
export function parseYmd(ymd: string): [number, number, number] | null {
  const m = YMD_RE.exec(ymd);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < 1970 || y > 2999 || mo < 1 || mo > 12 || d < 1) return null;
  if (d > daysInMonth(y, mo)) return null;
  return [y, mo, d];
}

export function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** tz 时区里 ymd 当天 00:00 对应的 UTC 毫秒 */
export function zonedDayStartMs(ymd: string, tz: string): number {
  const p = parseYmd(ymd);
  if (!p) return NaN;
  const guess = Date.UTC(p[0], p[1] - 1, p[2]);
  const first = guess - tzOffsetMs(tz, guess);
  return guess - tzOffsetMs(tz, first);
}

export function addDaysYmd(ymd: string, n: number): string {
  const p = parseYmd(ymd)!;
  const d = new Date(Date.UTC(p[0], p[1] - 1, p[2] + n));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

/** 某个时刻在 tz 时区里的日期 YYYY-MM-DD */
export function ymdOfInstant(ms: number, tz: string): string {
  const parts = fmt(tz).formatToParts(new Date(ms));
  const g = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return `${g("year")}-${g("month")}-${g("day")}`;
}

/** 闭区间 [fromYmd, toYmd](含两端整天)→ 查询用的 ISO 区间(to 为当天最后一毫秒) */
export function dayRangeIso(fromYmd: string, toYmd: string, tz: string): { from: string; to: string } | null {
  if (!parseYmd(fromYmd) || !parseYmd(toYmd)) return null;
  let a = fromYmd;
  let b = toYmd;
  if (a > b) [a, b] = [b, a];
  const s = zonedDayStartMs(a, tz);
  const e = zonedDayStartMs(addDaysYmd(b, 1), tz) - 1;
  if (!Number.isFinite(s) || !Number.isFinite(e)) return null;
  return { from: new Date(s).toISOString(), to: new Date(e).toISOString() };
}
