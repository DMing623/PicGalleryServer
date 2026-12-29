// SPDX-License-Identifier: MIT
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import { Readable } from "node:stream";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { jobs } from "@/db/schema";
import { expireShare, findShareByToken, shareFile } from "@/server/archive/pack";
import { can, loadUser } from "@/server/auth";
import { config } from "@/server/config";
import { E, fail } from "@/server/http";
import { parseByteRange } from "@/server/media/mp4";
import { hit, overLimit } from "@/server/rate";
import { ensureReady } from "@/server/ready";
import { clientIp } from "@/server/router";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * 打包分享直链 /s/<token>/<文件名>.zip —— 持有链接即可下载(无需登录),支持 HEAD 与单段 Range(断点续传)。
 * 令牌 24 字节随机;无效令牌按 IP 限流(同 KEY_RATE_PER_MIN),过期链接惰性触发清除。
 */
export async function GET(req: Request, ctx: { params: Promise<{ token: string }> }) {
  try {
    await ensureReady();
    const { token } = await ctx.params;
    const bad = `sharebad:${clientIp(req)}`;
    if (overLimit(bad, config.keyRatePerMin)) throw E.tooMany("请求过于频繁,请稍后再试", 30);
    const row = await findShareByToken(token);
    if (!row) {
      hit(bad, config.keyRatePerMin);
      throw E.notFound("链接不存在或已失效");
    }
    if (row.expiresAt && new Date(row.expiresAt).getTime() < Date.now()) {
      await expireShare(row, "访问时发现已过期,自动清除压缩包");
      throw E.notFound("链接已过期,压缩包已被清除");
    }
    // 快照式分享的最低复查:创建者被删除 / 禁用 / 失去 share 权限后,其历史链接立即失效(内容仍是创建那一刻的快照)
    const owner = await loadUser(row.ownerId);
    if (!owner || !can(owner, "share")) {
      hit(bad, config.keyRatePerMin);
      throw E.notFound("链接不存在或已失效");
    }
    const file = shareFile(row.id);
    const st = await fs.stat(file).catch(() => null);
    if (!st || !st.isFile()) throw E.notFound("压缩包文件不存在");

    const size = st.size;
    const range = parseByteRange(req.headers.get("range"), size);
    if (range === "invalid") return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
    const start = range ? range.start : 0;
    const end = range ? range.end : size - 1;
    const name = row.fileName || "download.zip";
    const headers = new Headers({
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      "Accept-Ranges": "bytes",
      "Content-Length": String(end - start + 1),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex, nofollow",
      "Referrer-Policy": "no-referrer",
      ETag: `"${row.id}-${size}"`,
    });
    if (range) headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
    if (req.method === "HEAD") return new Response(null, { status: range ? 206 : 200, headers });

    // 只在完整下载 / 从头开始的请求上计数,断点续传的后续分段不重复计数
    if (start === 0) void db.update(jobs).set({ downloads: sql`${jobs.downloads} + 1`, lastDownloadAt: new Date() }).where(eq(jobs.id, row.id)).catch(() => undefined);

    const rs = createReadStream(file, { start, end });
    req.signal.addEventListener("abort", () => rs.destroy(), { once: true });
    return new Response(Readable.toWeb(rs) as ReadableStream, { status: range ? 206 : 200, headers });
  } catch (e) {
    return fail(e);
  }
}

export const HEAD = GET;
