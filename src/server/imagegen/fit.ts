// SPDX-License-Identifier: MIT
import sharp, { type Sharp } from "sharp";

/**
 * 参考图按「大小上限」整形(纯函数,只依赖 sharp,见 scripts/unit/ref-fit.test.mjs)。
 *  - 体积 ≤ 上限且长边 ≤ FULL_EDGE:保留原分辨率(仍重新编码,以去掉 EXIF / GPS 等元数据并摆正方向);
 *  - 否则转为高清预览:长边 ≤ HD_EDGE 的 JPEG(带透明通道用 WebP),仍超限则逐级缩小直到达标。
 */

/** 保留原分辨率时允许的最大长边(更大的图多数生图接口不接受) */
export const FULL_EDGE = 4096;
export const HD_EDGE = 2048;
const HD_STEPS = [HD_EDGE, 1536, 1024, 768, 512, 384, 256];
const LIMIT_PIXELS = 120_000_000;

export interface Fitted {
  data: Buffer;
  mime: "image/jpeg" | "image/png" | "image/webp";
  ext: "jpg" | "png" | "webp";
  /** true = 已转为高清预览(超过上限或尺寸过大) */
  hd: boolean;
}

export async function fitRef(input: string | Buffer, inputBytes: number, maxBytes: number): Promise<Fitted> {
  const open = () => sharp(input, { limitInputPixels: LIMIT_PIXELS });
  const meta = await open().metadata();
  const alpha = !!meta.hasAlpha;
  if (inputBytes <= maxBytes && Math.max(meta.width ?? 0, meta.height ?? 0) <= FULL_EDGE) {
    const full = await encode(open().rotate(), alpha || meta.format === "png" ? "png" : "jpg", 95);
    if (full.data.length <= maxBytes) return { ...full, hd: false };
  }
  // 只解码一次原图,之后的逐级缩小都基于这份像素,避免大图反复解码
  const base = await open()
    .rotate()
    .resize({ width: HD_EDGE, height: HD_EDGE, fit: "inside", withoutEnlargement: true })
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });
  const raw = { width: base.info.width, height: base.info.height, channels: base.info.channels };
  let out!: Omit<Fitted, "hd">;
  for (const edge of HD_STEPS) {
    for (const quality of [90, 80]) {
      const img = sharp(base.data, { raw }).resize({ width: edge, height: edge, fit: "inside", withoutEnlargement: true });
      out = await encode(img, alpha ? "webp" : "jpg", quality);
      if (out.data.length <= maxBytes) return { ...out, hd: true };
    }
  }
  return { ...out, hd: true };
}

async function encode(img: Sharp, ext: Fitted["ext"], quality: number): Promise<Omit<Fitted, "hd">> {
  if (ext === "png") return { data: await img.png().toBuffer(), mime: "image/png", ext };
  if (ext === "webp") return { data: await img.webp({ quality }).toBuffer(), mime: "image/webp", ext };
  return { data: await img.jpeg({ quality }).toBuffer(), mime: "image/jpeg", ext };
}
