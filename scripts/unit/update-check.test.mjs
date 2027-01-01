// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import { compareSemver, parseSemver } from "../../src/lib/semver.ts";

test("parseSemver: 解析标准与带 v/预发布后缀的版本号", () => {
  assert.deepEqual(parseSemver("1.7.3"), [1, 7, 3]);
  assert.deepEqual(parseSemver("v1.7.4"), [1, 7, 4]);
  assert.deepEqual(parseSemver("V2.10.0-rc.1"), [2, 10, 0]);
  assert.equal(parseSemver(""), null);
  assert.equal(parseSemver("invalid"), null);
  assert.equal(parseSemver("1.7"), null);
});

test("compareSemver: 正确比较主/次/修订号且避免多位数错判", () => {
  assert.equal(compareSemver("1.7.4", "1.7.3"), 1);
  assert.equal(compareSemver("1.10.0", "1.9.9"), 1);
  assert.equal(compareSemver("2.0.0", "1.99.99"), 1);
  assert.equal(compareSemver("v1.7.3", "1.7.3"), 0);
  assert.equal(compareSemver("1.7.2", "1.7.3"), -1);
  assert.equal(compareSemver(null, "1.7.3"), 0);
});
