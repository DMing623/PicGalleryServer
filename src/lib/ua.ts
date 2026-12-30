// SPDX-License-Identifier: MIT
/**
 * User-Agent → 简短可读名称(前后端共用)。浏览器普遍冻结 / 精简 UA(型号、系统版本不可信),
 * 所以只取「浏览器 · 系统」两项做展示;设备识别靠服务端下发的设备令牌,不靠 UA。
 */
export function uaLabel(ua: string): string {
  if (!ua) return "未知客户端";
  if (/pgs-cli/i.test(ua)) return "pgs 命令行";
  const os = /iPad/.test(ua) ? "iPad" : /iPhone|iPod/.test(ua) ? "iPhone" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /Mac OS X|Macintosh/.test(ua) ? "macOS" : /CrOS/.test(ua) ? "ChromeOS" : /Linux/.test(ua) ? "Linux" : "";
  const browser = /Edg(e|A|iOS)?\//.test(ua) ? "Edge" : /OPR\/|Opera/.test(ua) ? "Opera" : /MicroMessenger/.test(ua) ? "微信" : /SamsungBrowser/.test(ua) ? "三星浏览器" : /Firefox\/|FxiOS/.test(ua) ? "Firefox" : /Chrome\/|CriOS/.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : ua.split(/[\/\s]/)[0].slice(0, 30);
  return os ? `${browser} · ${os}` : browser || "未知客户端";
}
