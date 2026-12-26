// SPDX-License-Identifier: MIT
/** 站点名 + 图标版本的短签名:拼在 manifest 链接后,名称/图标一改就强制浏览器重新拉取 PWA 清单(服务端与客户端共用) */
export function siteSig(siteName: string, iconVersion: number | string): string {
  const s = `${siteName}|${iconVersion}`;
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

export function manifestHref(siteName: string, iconVersion: number | string): string {
  return `/manifest.webmanifest?v=${siteSig(siteName, iconVersion)}`;
}
