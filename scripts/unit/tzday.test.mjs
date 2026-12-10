// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import test from "node:test";
import assert from "node:assert/strict";
import { addDaysYmd, dayRangeIso, daysInMonth, parseYmd, ymdOfInstant, zonedDayStartMs } from "../../src/lib/tzday.ts";

test("parseYmd 校验日期真实存在", () => {
  assert.deepEqual(parseYmd("2026-02-28"), [2026, 2, 28]);
  assert.equal(parseYmd("2026-02-29"), null);
  assert.deepEqual(parseYmd("2028-02-29"), [2028, 2, 29]);
  assert.equal(parseYmd("2026-13-01"), null);
  assert.equal(parseYmd("26-1-1"), null);
  assert.equal(parseYmd("1969-12-31"), null);
});

test("daysInMonth / addDaysYmd 跨月跨年", () => {
  assert.equal(daysInMonth(2026, 2), 28);
  assert.equal(daysInMonth(2028, 2), 29);
  assert.equal(addDaysYmd("2026-12-31", 1), "2027-01-01");
  assert.equal(addDaysYmd("2026-03-01", -1), "2026-02-28");
});

test("上海时区的一天 = UTC 前一天 16:00 起", () => {
  assert.equal(new Date(zonedDayStartMs("2026-05-02", "Asia/Shanghai")).toISOString(), "2026-05-01T16:00:00.000Z");
  const r = dayRangeIso("2026-05-02", "2026-05-02", "Asia/Shanghai");
  assert.deepEqual(r, { from: "2026-05-01T16:00:00.000Z", to: "2026-05-02T15:59:59.999Z" });
});

test("区间自动排序且含两端整天", () => {
  const r = dayRangeIso("2026-05-04", "2026-05-02", "UTC");
  assert.deepEqual(r, { from: "2026-05-02T00:00:00.000Z", to: "2026-05-04T23:59:59.999Z" });
  assert.equal(dayRangeIso("bad", "2026-05-02", "UTC"), null);
});

test("夏令时当天按真实偏移计算(纽约 2026-03-08 只有 23 小时)", () => {
  const r = dayRangeIso("2026-03-08", "2026-03-08", "America/New_York");
  assert.equal(r.from, "2026-03-08T05:00:00.000Z");
  assert.equal(r.to, "2026-03-09T03:59:59.999Z");
});

test("ymdOfInstant 取指定时区的日历日", () => {
  const t = Date.parse("2026-05-01T20:00:00Z");
  assert.equal(ymdOfInstant(t, "UTC"), "2026-05-01");
  assert.equal(ymdOfInstant(t, "Asia/Shanghai"), "2026-05-02");
});
