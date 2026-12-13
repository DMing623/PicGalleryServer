// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import { authenticate } from "@/server/auth";
import { gateBlocks, gateDenied } from "@/server/gate";
import { serveMedia } from "@/server/files";
import { fail } from "@/server/http";
import { ensureReady } from "@/server/ready";
import { clientIp } from "@/server/router";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * 公开文件链接 /f/<id>[.ext][?key=<下载密钥>][&dl=1]
 * 无密钥 → 预览图(视频为封面);有效密钥 → 原文件。
 */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await ensureReady();
    const { id } = await ctx.params;
    const user = await authenticate(req, clientIp(req));
    // 入口门禁:无下载密钥的游客需持通行证;浏览器直接打开的链接引导回入口页
    if (!user && !new URL(req.url).searchParams.get("key") && (await gateBlocks(req, null))) {
      if (req.headers.get("sec-fetch-mode") === "navigate") return new Response(null, { status: 302, headers: { location: "/", "cache-control": "no-store" } });
      throw gateDenied();
    }
    return await serveMedia(req, id.replace(/\.[A-Za-z0-9]{1,5}$/, ""), "file", user);
  } catch (e) {
    return fail(e);
  }
}

export const HEAD = GET;
