// SPDX-License-Identifier: MIT
// secret.ts:管理员口令占位/弱口令判定(与 ready.ts 启动检查共用同一份黑名单)。
import test from "node:test";
import assert from "node:assert/strict";
import { isWeakAdminPassword, isPlaceholderSecret } from "../../src/server/secret.ts";

test("公开已知的占位 / 弱口令被拒绝", () => {
  for (const pw of ["admin123456", "change-me", "changeme123", "admin1234567", "Password1", "change-this-password", "admin", "short", "aaaaaaaaaa", "ChangeMe2024!", "root12345", ""]) {
    assert.equal(isWeakAdminPassword(pw), true, pw);
  }
});

test("正常强口令放行", () => {
  for (const pw of ["test-pass-123", "Xk39-vq72-LmPz", "correct horse battery staple"]) {
    assert.equal(isWeakAdminPassword(pw), false, pw);
  }
});

test("SESSION_SECRET 占位判定保持不变", () => {
  assert.equal(isPlaceholderSecret("change-me"), true);
  assert.equal(isPlaceholderSecret("x".repeat(40)), false);
});
