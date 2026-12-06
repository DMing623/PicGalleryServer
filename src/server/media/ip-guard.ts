// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import net from "node:net";

/** SSRF 防护用的 IP 分类(纯函数,无项目内依赖,可被 scripts/unit 直接测试) */

/** IPv4 保留 / 非公网网段(CIDR) */
const V4_BLOCKED: Array<[string, number]> = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
];
const v4Blocked = new net.BlockList();
for (const [addr, bits] of V4_BLOCKED) v4Blocked.addSubnet(addr, bits, "ipv4");

/** 把任意写法的 IPv6 展开成 8 段 16 位整数;非法返回 null(含 ::ffff:1.2.3.4 这种内嵌点分写法) */
function expandV6(ip: string): number[] | null {
  let s = ip.toLowerCase().replace(/%.*$/, "");
  const dot = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (dot) {
    if (!net.isIPv4(dot[1])) return null;
    const q = dot[1].split(".").map(Number);
    s = s.slice(0, dot.index) + ((q[0] << 8) | q[1]).toString(16) + ":" + ((q[2] << 8) | q[3]).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 1 ? fill !== 0 : fill < 1) return null;
  const parts = [...head, ...Array<string>(halves.length === 2 ? fill : 0).fill("0"), ...tail];
  if (parts.length !== 8) return null;
  const out = parts.map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN));
  return out.some(Number.isNaN) ? null : out;
}

/**
 * 判断地址是否「不是公网地址」。IPv6 先规范化,把 IPv4 映射(::ffff:0:0/96)、IPv4 兼容(::/96)、
 * NAT64(64:ff9b::/96)、6to4(2002::/16)、Teredo(2001::/32)还原成内嵌的 IPv4 再判定,无法解析一律视为不安全。
 */
export function isPrivateAddress(ip: string): boolean {
  const raw = ip.replace(/^\[|\]$/g, "");
  if (net.isIPv4(raw)) return v4Blocked.check(raw, "ipv4");
  const g = expandV6(raw);
  if (!g) return true;
  const embedded = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  const first5Zero = g.slice(0, 5).every((x) => x === 0);
  if (first5Zero && (g[5] === 0xffff || g[5] === 0)) {
    // ::(未指定)、::1(环回)、::ffff:a.b.c.d、::a.b.c.d
    return g.slice(0, 7).every((x) => x === 0) && g[7] <= 1 ? true : isPrivateAddress(embedded(g[6], g[7]));
  }
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return isPrivateAddress(embedded(g[6], g[7]));
  if (g[0] === 0x2002) return isPrivateAddress(embedded(g[1], g[2]));
  if (g[0] === 0x2001 && g[1] === 0) return true; // Teredo
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) return true; // fe80::/10 链路本地、fec0::/10 站点本地
  if ((g[0] & 0xff00) === 0xff00) return true; // 组播
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // 文档用途
  if (g[0] === 0x0100 && g.slice(1, 4).every((x) => x === 0)) return true; // 100::/64 黑洞
  return false;
}
