// SPDX-License-Identifier: MIT
import test from "node:test";
import assert from "node:assert/strict";
import { isConstrainedConn, isSlowConn, PERF_BOOT_SCRIPT } from "../../src/lib/perf-boot.ts";

test("isSlowConn:effectiveType ≤ 3g、下行 ≤ 0.7Mbps、RTT ≥ 270ms 任一满足即慢;未知数值不算慢", () => {
  assert.equal(isSlowConn(undefined), false);
  assert.equal(isSlowConn({}), false);
  assert.equal(isSlowConn({ effectiveType: "4g", downlink: 10, rtt: 50 }), false);
  assert.equal(isSlowConn({ effectiveType: "3g" }), true);
  assert.equal(isSlowConn({ effectiveType: "slow-2g" }), true);
  assert.equal(isSlowConn({ effectiveType: "4g", downlink: 0.7 }), true);
  assert.equal(isSlowConn({ effectiveType: "4g", rtt: 270 }), true);
  assert.equal(isSlowConn({ effectiveType: "4g", downlink: 0, rtt: 0 }), false);
});

test("isConstrainedConn:saveData 或低带宽", () => {
  assert.equal(isConstrainedConn({ saveData: true, effectiveType: "4g" }), true);
  assert.equal(isConstrainedConn({ effectiveType: "2g" }), true);
  assert.equal(isConstrainedConn({ effectiveType: "4g", downlink: 20, rtt: 30 }), false);
});

test("内联脚本里的判定规则与 isSlowConn 一致(阈值同时出现)", () => {
  assert.match(PERF_BOOT_SCRIPT, /slow-2g\|2g\|3g/);
  assert.match(PERF_BOOT_SCRIPT, /c\.downlink<=0\.7/);
  assert.match(PERF_BOOT_SCRIPT, /c\.rtt>=270/);
});
