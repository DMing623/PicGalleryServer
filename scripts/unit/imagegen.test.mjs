// SPDX-License-Identifier: MIT
import test from "node:test";
import assert from "node:assert/strict";
import { computeSize, RATIOS, RESOLUTIONS } from "../../src/lib/imagegen.ts";

test("尺寸换算:标准尺寸与上限", () => {
  assert.equal(computeSize("auto", "1K"), "");
  assert.equal(computeSize("3:2", "1K"), "1536x1024");
  assert.equal(computeSize("16:9", "4K"), "3840x2160");
  assert.equal(computeSize("9:16", "4K"), "2160x3840");
  for (const ratio of RATIOS.slice(1)) {
    for (const res of RESOLUTIONS) {
      const [w, h] = computeSize(ratio, res).split("x").map(Number);
      assert.ok(w % 16 === 0 && h % 16 === 0, `${ratio} ${res}`);
      assert.ok(Math.max(w, h) <= 3840 && w * h <= 3840 * 2160, `${ratio} ${res}`);
    }
  }
});
