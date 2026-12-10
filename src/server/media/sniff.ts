// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
/**
 * 文件头嗅探(纯函数,无 IO,有 scripts/unit/sniff.test.mjs):
 * 直链往往不带扩展名(如 CDN 的 `.../o0Ly8AfBChEQ.../`),Content-Type 也可能是 application/octet-stream,
 * 这时只能看文件头的魔数判断它是什么图片/视频,并据此给文件补上正确的扩展名。
 * 只识别服务端支持的格式(types.ts 的 IMAGE_EXT / VIDEO_EXT);识别不了返回 null。
 */

/** 嗅探需要的最少字节数(足够覆盖 ftyp / EBML DocType / RIFF 子类型) */
export const SNIFF_BYTES = 512;

const ascii = (b: Uint8Array, from: number, to: number): string => {
  let s = "";
  for (let i = from; i < Math.min(to, b.length); i++) s += String.fromCharCode(b[i]);
  return s;
};

const startsWith = (b: Uint8Array, sig: number[], off = 0): boolean => sig.every((v, i) => b[off + i] === v);

/**
 * 返回推荐扩展名(不含点),如 "jpg" | "png" | "mp4" | "webm" | "mkv" | "heic" …;无法识别返回 null。
 * @param loose 为 true 时(远端声明了 image/* 或 video/* 类型)放宽对「无 ftyp 的 MP4 变体」与 BMP 的判断
 */
export function sniffExt(head: Uint8Array, loose = false): string | null {
  if (head.length < 4) return null;
  if (startsWith(head, [0xff, 0xd8, 0xff])) return "jpg";
  if (startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  const a4 = ascii(head, 0, 4);
  if (a4 === "GIF8") return "gif";
  if (a4 === "RIFF" && head.length >= 12) {
    const sub = ascii(head, 8, 12);
    if (sub === "WEBP") return "webp";
    if (sub === "AVI ") return "avi";
    return null;
  }
  if ((startsWith(head, [0x49, 0x49, 0x2a, 0x00]) || startsWith(head, [0x4d, 0x4d, 0x00, 0x2a])) && head.length >= 8) return "tif";
  if (startsWith(head, [0x1a, 0x45, 0xdf, 0xa3])) {
    // EBML:DocType 为 webm 或 matroska
    return ascii(head, 0, Math.min(head.length, 128)).includes("webm") ? "webm" : "mkv";
  }
  if (a4 === "FLV\u0001") return "flv";
  if (startsWith(head, [0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11])) return "wmv";
  if (startsWith(head, [0x00, 0x00, 0x01, 0xba])) return "mpg";
  if (head.length >= 12 && ascii(head, 4, 8) === "ftyp") {
    const brand = ascii(head, 8, 12);
    if (/^(heic|heix|hevc|hevx|heim|heis|hevm|hevs)$/.test(brand)) return "heic";
    if (brand === "mif1" || brand === "msf1") {
      // 通用 HEIF 容器:兼容品牌里带 avif 的是 AVIF,否则按 HEIC 处理
      return ascii(head, 12, Math.min(head.length, 64)).includes("avi") ? "avif" : "heic";
    }
    if (brand === "avif" || brand === "avis") return "avif";
    if (brand === "qt  ") return "mov";
    if (brand.startsWith("3g")) return "3gp";
    return "mp4";
  }
  // 少数 MP4 不以 ftyp 开头(直接是 moov/mdat/free/wide)
  if (head.length >= 8 && loose && ["moov", "mdat", "free", "skip", "wide"].includes(ascii(head, 4, 8))) return "mp4";
  // MPEG-TS:同步字节 0x47 每 188 字节重复
  if (head[0] === 0x47 && head.length >= 377 && head[188] === 0x47 && head[376] === 0x47) return "ts";
  if (loose && head[0] === 0x42 && head[1] === 0x4d) return "bmp";
  return null;
}
