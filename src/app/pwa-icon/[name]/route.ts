// SPDX-License-Identifier: MIT
import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { dirs } from "@/server/config";
import { DEFAULT_ICON, DEFAULT_ICON_BG } from "@/server/default-icon";
import { ensureReady } from "@/server/ready";
import { getSite } from "@/server/settings";

export const dynamic = "force-dynamic";

/** PWA 图标(PNG):由站点图标(自定义或内置)按需渲染。name: 192.png | 512.png | 512-maskable.png | 180.png */
export async function GET(_req: Request, { params }: { params: Promise<{ name: string }> }) {
  const { name } = await params;
  const m = /^(\d{3})(-maskable)?\.png$/.exec(name);
  const size = m ? Number(m[1]) : 0;
  if (![180, 192, 512].includes(size)) return new Response("not found", { status: 404 });
  const maskable = !!m?.[2];
  try {
    await ensureReady();
    const site = await getSite();
    let src: Buffer = Buffer.from(DEFAULT_ICON);
    let isDefault = true;
    if (site.iconVersion > 0) {
      const b = await fs.readFile(path.join(dirs.branding, "icon")).catch(() => null);
      if (b) {
        src = b;
        isDefault = false;
      }
    }
    // maskable 需要 ~20% 安全边距,并铺满不透明底色;内置图标自带留白与纯色底,可以缩得少一些
    const inner = maskable ? Math.round(size * (isDefault ? 0.76 : 0.66)) : size;
    const icon = await sharp(src, { density: 384 })
      .resize(inner, inner, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png()
      .toBuffer();
    const maskBg = isDefault ? DEFAULT_ICON_BG : { r: 217, g: 119, b: 87, alpha: 1 };
    let out = icon;
    if (maskable) {
      out = await sharp({ create: { width: size, height: size, channels: 4, background: maskBg } })
        .composite([{ input: icon, gravity: "centre" }])
        .png()
        .toBuffer();
    } else if (isDefault && size === 180) {
      // iOS 主屏图标不支持透明(透明角会变黑),用底色填满后由系统自行裁圆角
      out = await sharp(icon).flatten({ background: DEFAULT_ICON_BG }).png().toBuffer();
    }
    return new Response(new Uint8Array(out), { headers: { "content-type": "image/png", "cache-control": "public, max-age=3600" } });
  } catch {
    return new Response("icon error", { status: 500 });
  }
}
