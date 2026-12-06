// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import test from "node:test";
import assert from "node:assert/strict";
import { isPrivateAddress } from "../../src/server/media/ip-guard.ts";

test("IPv4 内网 / 保留网段被拒绝", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "198.18.0.1", "203.0.113.9", "192.0.2.1"]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
});

test("公网 IPv4 放行", () => {
  for (const ip of ["8.8.8.8", "1.1.1.1", "172.32.0.1", "172.15.255.255", "93.184.216.34"]) assert.equal(isPrivateAddress(ip), false, ip);
});

test("IPv4 映射 IPv6 的各种写法(URL 规范化后为十六进制)均还原为 IPv4 判定", () => {
  for (const ip of ["::ffff:127.0.0.1", "::ffff:7f00:1", "0:0:0:0:0:ffff:7f00:1", "[::ffff:7f00:1]", "::ffff:a9fe:a9fe", "::ffff:10.0.0.1", "::ffff:c0a8:1"]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  assert.equal(isPrivateAddress("::ffff:8.8.8.8"), false);
  assert.equal(isPrivateAddress("::ffff:808:808"), false);
});

test("环回 / 未指定 / 链路本地 / ULA / NAT64 / 6to4", () => {
  for (const ip of ["::1", "::", "fe80::1", "fe81::1", "febf::1", "fc00::1", "fd12:3456::1", "64:ff9b::7f00:1", "2002:7f00:1::1", "ff02::1", "2001::1"]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
});

test("公网 IPv6 放行;无法解析的一律拒绝", () => {
  assert.equal(isPrivateAddress("2606:4700:4700::1111"), false);
  assert.equal(isPrivateAddress("2001:4860:4860::8888"), false);
  assert.equal(isPrivateAddress("64:ff9b::808:808"), false);
  for (const bad of ["not-an-ip", "1:2:3", "::g", "1::2::3"]) assert.equal(isPrivateAddress(bad), true, bad);
});
