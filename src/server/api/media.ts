// SPDX-License-Identifier: MIT
import { createImportJob } from "../archive/import";
import { jobDto } from "../archive/jobs";
import { createPack } from "../archive/pack";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db, dbKind, nullSafeEq, rawQuery } from "@/db";
import { media } from "@/db/schema";
import { can } from "../auth";
import { config } from "../config";
import { issueStreamToken } from "../auth";
import { serveMedia } from "../files";
import { compatJobsOf, compatStatus, isCompatPaused, pauseCompat, resumeCompat } from "../media/compat";
import { driverFor } from "../storage";
import { E, boolParam, intParam, json, readJson } from "../http";
import { collectFiles, copyToTmp, ingestOne, resolveTarget, type IngestResult } from "../media/ingest";
import { downloadToTmp } from "../media/fetch-url";
import { cancelFrame, extractFrame, isFrameToken, saveFrame } from "../media/frame";
import { markForce } from "../media/limits";
import { batchAction, filterVisibleIds, getVisible, listMedia, albumFilterIds, mediaDays, mediaDetail, reprocessFailed, updateMedia } from "../media/service";
import { getSite, isValidTimezone } from "../settings";
import { abortChunked, assembleChunks, chunkStatus, initChunked, saveChunk } from "../media/chunks";
import { parseUpload, type UploadedTmp } from "../media/upload";
import { deleteMediaByIds } from "../albums";
import { enqueue, idleIds, limiter } from "../queue";
import { hit } from "../rate";
import { keyedAsyncCache } from "../async-cache";
import { createHash } from "node:crypto";
import { route, type Ctx } from "../router";

/** 媒体接口:列表/搜索、详情、上传、导入、修改、删除、批量、文件输出 */

route("GET", "/media", "public", async (ctx) => {
  // 匿名搜索限流:LIKE '%词%' 是相对昂贵的查询,也是便宜的 DoS 入口(issue §6.4)
  if (!ctx.user && ctx.q.get("q")) hit(`search:${ctx.ip}`, config.searchRatePerMin);
  // 只读开关缺权限 → 403,而不是静默忽略(B5/A1):调用方能区分「没有失败文件」与「无权查看」
  const includeFailed = boolParam(ctx.q.get("includeFailed"), false);
  if (includeFailed && !can(ctx.user, "media.edit")) throw E.forbidden("需要权限: media.edit");
  return listMedia({
    user: ctx.user,
    album: ctx.q.get("album"),
    q: ctx.q.get("q"),
    kind: ctx.q.get("kind"),
    recursive: boolParam(ctx.q.get("recursive"), false),
    cursor: ctx.q.get("cursor"),
    ids: ctx.q.get("ids") === null ? null : ctx.q.get("ids")!.split(",").map((x) => x.trim()).filter((x) => /^[a-z0-9]{6,32}$/i.test(x)).slice(0, 200),
    offset: ctx.q.get("offset") === null ? undefined : intParam(ctx.q.get("offset"), 0, 0, 100000),
    withTotal: boolParam(ctx.q.get("total"), false),
    limit: intParam(ctx.q.get("limit"), 60, 1, 200),
    order: ctx.q.get("order") === "asc" ? "asc" : "desc",
    sort: ctx.q.get("sort") === "size" ? "size" : "time",
    from: ctx.q.get("from"),
    to: ctx.q.get("to"),
    by: ctx.q.get("by") === "upload" ? "upload" : "sort",
    // 仅管理员/管理者可显式查看失败记录(用于排查);普通浏览默认过滤掉
    includeFailed,
  });
});

route("GET", "/media/:id", "public", async (ctx) => mediaDetail(ctx.params.id, ctx.user, ctx.req));

route("PATCH", "/media/:id", "media.edit", async (ctx) => {
  await updateMedia(ctx.params.id, await readJson(ctx.req), ctx.user);
  return mediaDetail(ctx.params.id, ctx.user, ctx.req);
});

route("DELETE", "/media/:id", "media.delete", async (ctx) => {
  await getVisible(ctx.params.id, ctx.user);
  const purge = boolParam(ctx.q.get("purge"));
  // 物理删除源文件需要 media.purge(仅 admin);manager 的删除保持"排除/回收站"语义(issue §1.10)
  if (purge && !can(ctx.user, "media.purge")) throw E.forbidden("物理删除源文件需要管理员权限");
  const r = await deleteMediaByIds([ctx.params.id], purge, { user: ctx.user });
  if (r.failed.length) throw E.conflict(`记录已删除,但源文件删除失败:${r.failed[0].error}`);
  return { deleted: ctx.params.id, purge, blocked: !purge };
});

route("POST", "/media/batch", "user", async (ctx) => {
  // A3:批量下载 = 生成打包任务(需要 share + original,由 createPack 校验)
  if ((await ctx.req.clone().json().catch(() => null))?.action === "download") {
    if (!can(ctx.user, "share")) throw E.forbidden("需要权限: share");
    const b = await readJson(ctx.req);
    return jobDto(await createPack(ctx.user!, { ids: b.ids, password: b.password, expireHours: b.expireHours }));
  }
  const body = await readJson(ctx.req);
  // count / ids 只是「全选范围」的只读解析(受可见性约束),不要求编辑权限(打包分享等也要用)
  const need = body.action === "delete" ? "media.delete" : body.action === "count" || body.action === "ids" ? null : "media.edit";
  if (need && !can(ctx.user, need)) throw E.forbidden(`需要权限: ${need}`);
  return batchAction(body, ctx.user!);
});

/**
 * 视频截图(原画质无损 PNG 抽帧,见 media/frame.ts):
 *  POST   /media/:id/frame             {time(秒), job(前端生成的 token)} → 抽帧并暂存,返回 {token, filename, size, time}
 *  POST   /media/frame/:token/save     {album?} → 把暂存截图存入相册(与普通上传同一入库流程)
 *  DELETE /media/frame/:token          取消抽帧 / 放弃暂存截图(杀 ffmpeg 并清除残留)
 * 抽取的是**原视频**的原画质画面,等同于获取原文件,因此除 upload 外还需要 original 权限。
 */
route("POST", "/media/:id/frame", "upload", async (ctx) => {
  if (!can(ctx.user, "original")) throw E.forbidden("视频截图是对原视频抽帧,需要 original 权限");
  const row = await getVisible(ctx.params.id, ctx.user);
  const b = await readJson(ctx.req);
  const time = Number(b.time);
  if (!isFrameToken(b.job)) throw E.badRequest("job 必须是 16~40 位小写字母或数字");
  const token = b.job;
  // 客户端断开(用户点了取消/关闭页面)时立即终止抽帧并清除残留
  const user = ctx.user!;
  const onAbort = () => {
    try {
      cancelFrame(token, user);
    } catch {
      /* 任务已不属于该用户或正在保存 */
    }
  };
  ctx.req.signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await extractFrame(row, user, { token, time });
  } finally {
    ctx.req.signal.removeEventListener("abort", onAbort);
  }
});

route("POST", "/media/frame/:token/save", "upload", async (ctx) => {
  if (!isFrameToken(ctx.params.token)) throw E.badRequest("截图标识无效");
  const b = await readJson(ctx.req);
  const album = typeof b.album === "string" && b.album ? b.album : null;
  const r = await saveFrame(ctx.params.token, ctx.user!, album);
  return { id: r.id, filename: r.filename, album: r.album ?? album, link: r.link };
});

route("DELETE", "/media/frame/:token", "upload", async (ctx) => {
  if (!isFrameToken(ctx.params.token)) throw E.badRequest("截图标识无效");
  return cancelFrame(ctx.params.token, ctx.user!);
});

route("POST", "/media/:id/reprocess", "media.edit", async (ctx) => {
  await getVisible(ctx.params.id, ctx.user);
  markForce([ctx.params.id]); // 手动重新处理:放宽像素 / 内存上限,独占处理一次(media/limits.ts)
  await db.update(media).set({ status: "pending", error: null, attempts: 0, processingStartedMs: null }).where(eq(media.id, ctx.params.id));
  enqueue(ctx.params.id, true);
  return { queued: true };
});

route("POST", "/system/reprocess", "media.edit", async () => {
  const r = await reprocessFailed();
  // queued 保持原含义(入队总数);limited / interrupted 是其中按放宽上限强制重试的文件数
  return { queued: r.total, limited: r.limited, interrupted: r.interrupted };
});

/** 重新生成全部缩略图/预览图(升级到更高清的无元数据 WebP);不改变状态,生成完成前仍显示旧图 */
route("POST", "/system/regenerate-derived", "media.edit", async () => {
  const rows = await db.select({ id: media.id }).from(media).where(eq(media.status, "ready"));
  rows.forEach((r) => enqueue(r.id));
  return { queued: rows.length };
});

/**
 * 把已落到临时文件的上传(普通 multipart 或分片合并结果)入库并生成统一响应。
 * 参数(query 或表单字段): album | dir | storage | concurrency | duplicate(skip|keep) | keepName(1=保留原文件名,同名冲突报错而不自动改名) | note | wait | waitMs
 */
async function ingestUploaded(ctx: Ctx, files: UploadedTmp[], param: (k: string) => string | null): Promise<Response> {
  try {
    if (!files.length) throw E.badRequest("请求中没有文件");
    const target = await resolveTarget({ album: param("album"), dir: param("dir"), storage: param("storage") }, ctx.user);
    const concurrency = intParam(param("concurrency"), 4, 1, config.thumbConcurrency);
    const duplicate = param("duplicate") === "keep" ? "keep" : "skip";
    const note = can(ctx.user, "media.edit") ? param("note") ?? "" : "";
    const keepName = boolParam(param("keepName"), false);
    const run = limiter(concurrency);
    const results: IngestResult[] = await Promise.all(files.map((f) => run(() => ingestOne(f, target, { user: ctx.user!, note, duplicate, keepName }))));
    const summary = {
      created: results.filter((r) => r.status === "created").length,
      duplicate: results.filter((r) => r.status === "duplicate").length,
      failed: results.filter((r) => r.status === "error").length,
    };
    // 可选:等本次上传的文件处理完(只等这些 id,不被后台扫描拖住)
    if (boolParam(param("wait"), false)) {
      const ids = results.map((r) => r.id).filter((v): v is string => !!v);
      await idleIds(ids, Math.min(60_000, Math.max(1, Number(param("waitMs")) || 20_000)));
    }
    // 写字段缺权限 → 忽略并在响应里列出(A1):调用方能看到 note 没有被写入
    const ignored = param("note") && !can(ctx.user, "media.edit") ? ["note"] : [];
    const body = { target: { album: target.album?.code ?? null, albumName: target.album?.name ?? null, storage: target.storage }, summary, results, ...(ignored.length ? { ignored } : {}) };
    // 全部失败时返回 ok:false,避免客户端按 ok 判断误以为成功(issue §3.1)
    if (!summary.created && !summary.duplicate) {
      return json(
        { ok: false, error: { code: "upload_failed", message: "所有文件都上传失败", details: body } },
        { status: 422 },
      );
    }
    return json({ ok: true, data: body });
  } catch (e) {
    // 参数错误时也要清理已写入的临时文件
    const fs = await import("node:fs/promises");
    await Promise.all(files.map((f) => fs.unlink(f.tmp).catch(() => undefined)));
    throw e;
  }
}

/**
 * 上传(multipart/form-data,文件字段名任意,可多文件)。
 * 参数(query 或表单字段): album | dir | storage | concurrency | duplicate(skip|keep) | note
 */
route("POST", "/media/upload", "upload", async (ctx) => {
  const { files, fields } = await parseUpload(ctx.req);
  return ingestUploaded(ctx, files, (k) => ctx.q.get(k) ?? fields[k] ?? null);
});

/* ---------- 大文件分片上传(Cloudflare 橙/黄云 100MB 单请求限制;流程见 media/chunks.ts) ---------- */

/** body: {filename, size(字节), mime?} → {uploadId, chunkSize, total, size} */
route("POST", "/media/upload/init", "upload", async (ctx) => {
  const b = await readJson(ctx.req);
  return initChunked({ owner: ctx.user!.id, filename: b.filename, size: b.size, mime: b.mime });
});

/** 查询已收到的分片(断点续传) */
route("GET", "/media/upload/:uploadId", "upload", async (ctx) => chunkStatus(ctx.params.uploadId, ctx.user!.id));

/** 上传一个分片:body 为原始二进制(application/octet-stream),query: index */
route("PUT", "/media/upload/:uploadId/chunk", "upload", async (ctx) => saveChunk(ctx.params.uploadId, ctx.user!.id, ctx.q.get("index"), ctx.req));

/** 合并并入库;参数(query 或 JSON body)同 POST /media/upload;响应格式与之相同 */
route("POST", "/media/upload/:uploadId/complete", "upload", async (ctx) => {
  const b = await readJson(ctx.req);
  const param = (k: string) => ctx.q.get(k) ?? (b[k] === undefined || b[k] === null ? null : String(b[k]));
  const file = await assembleChunks(ctx.params.uploadId, ctx.user!.id);
  return ingestUploaded(ctx, [file], param);
});

/** 放弃分片上传并清理 */
route("DELETE", "/media/upload/:uploadId", "upload", async (ctx) => {
  await abortChunked(ctx.params.uploadId, ctx.user!.id);
  return { aborted: true };
});

/**
 * 直链上传:把远端图片/视频 URL 下载后入库。
 * body: { urls: string[] | url: string, album?, storage?, duplicate?, keepName?, note?, stream? }
 * stream=true 时响应为 NDJSON 流(start / p 下载进度 / ingest / r 单条结果 / end 汇总),供网页显示实时进度。
 * 一行一个链接;支持裸域名(自动补 https://)与带空格的文件名。
 */
/** 直链上传的全局并发闸(每请求新建 limiter 只能约束单个请求内部,外部可无限并发请求) */
const urlFetchGate = limiter(Math.min(3, config.thumbConcurrency), "upload-url");

route("POST", "/media/upload-url", "upload", async (ctx) => {
  const b = await readJson(ctx.req);
  const raw = Array.isArray(b.urls) ? b.urls.map(String) : typeof b.url === "string" ? [b.url] : [];
  const urls = raw.map((s) => s.trim()).filter(Boolean).slice(0, 50);
  if (!urls.length) throw E.badRequest("缺少 urls");
  const target = await resolveTarget({ album: b.album as string, dir: b.dir as string, storage: b.storage as string }, ctx.user);
  const duplicate = b.duplicate === "keep" ? "keep" : "skip";
  const note = can(ctx.user, "media.edit") && typeof b.note === "string" ? b.note : "";
  const keepName = b.keepName === true || b.keepName === "1" || b.keepName === "true";
  const run = urlFetchGate; // 进程级共享:多个并发请求合计也只有 N 路下载
  if (b.stream === true) {
    // 流式模式(网页前台直链上传):NDJSON 逐行推送「开始 / 单文件下载进度 / 入库中 / 单条结果 / 汇总」,
    // 让界面能像后台任务一样显示当前文件进度与总进度。客户端断开(req.signal)时中止尚未完成的下载。
    const enc = new TextEncoder();
    const signal = ctx.req.signal;
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        let closed = false;
        const send = (o: Record<string, unknown>) => {
          if (closed) return;
          try {
            controller.enqueue(enc.encode(`${JSON.stringify(o)}\n`));
          } catch {
            closed = true;
          }
        };
        const out: IngestResult[] = new Array(urls.length);
        await Promise.all(
          urls.map((u, i) =>
            run(async () => {
              if (signal.aborted) {
                out[i] = { filename: u, status: "error", error: "已取消" };
                return;
              }
              send({ t: "start", i });
              let lastAt = 0;
              try {
                const tmp = await downloadToTmp(u, {
                  signal,
                  onProgress: (d, tot) => {
                    const now = Date.now();
                    if (now - lastAt < 200 && !(tot > 0 && d >= tot)) return;
                    lastAt = now;
                    send({ t: "p", i, d, tot });
                  },
                });
                send({ t: "ingest", i, name: tmp.name, size: tmp.size });
                out[i] = await ingestOne(tmp, target, { user: ctx.user!, note, duplicate, keepName });
              } catch (e) {
                out[i] = { filename: u, status: "error", error: String((e as Error)?.message ?? e) };
              }
              send({ t: "r", i, r: out[i] });
            }),
          ),
        );
        send({
          t: "end",
          summary: {
            created: out.filter((r) => r?.status === "created").length,
            duplicate: out.filter((r) => r?.status === "duplicate").length,
            failed: out.filter((r) => r?.status === "error").length,
          },
        });
        closed = true;
        try {
          controller.close();
        } catch {
          /* 客户端已断开 */
        }
      },
    });
    return new Response(body, {
      headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" },
    });
  }
  const results: IngestResult[] = await Promise.all(
    urls.map((u) =>
      run(async () => {
        try {
          const tmp = await downloadToTmp(u);
          return await ingestOne(tmp, target, { user: ctx.user!, note, duplicate, keepName });
        } catch (e) {
          return { filename: u, status: "error" as const, error: String((e as Error)?.message ?? e) };
        }
      }),
    ),
  );
  const summary = {
    created: results.filter((r) => r.status === "created").length,
    duplicate: results.filter((r) => r.status === "duplicate").length,
    failed: results.filter((r) => r.status === "error").length,
  };
  const body = { target: { album: target.album?.code ?? null, albumName: target.album?.name ?? null, storage: target.storage }, summary, results };
  if (!summary.created && !summary.duplicate) {
    return json({ ok: false, error: { code: "upload_failed", message: "所有链接都下载失败", details: body } }, { status: 422 });
  }
  return json({ ok: true, data: body });
});

/** 批量查询 hash 是否已存在,供客户端做幂等同步(先查后传,issue §4.3) */
route("POST", "/media/exists", "upload", async (ctx) => {
  const b = await readJson(ctx.req);
  const hashes = Array.isArray(b.hashes) ? b.hashes.map(String).slice(0, 5000) : [];
  if (!hashes.length) throw E.badRequest("缺少 hashes");
  // 去重在服务端按「同一相册」判定:带 album(相册代码)或 dir 时只比对目标相册,
  // 否则客户端会把「已在别的相册里」的文件误判为已存在而跳过(CLI 幂等同步的前提)。
  // 不带目标时保持旧行为(全库比对)。
  const hasTarget = b.album !== undefined || b.dir !== undefined;
  let where = inArray(media.hash, hashes);
  if (hasTarget) {
    const target = await resolveTarget({ album: (b.album as string | null) ?? null, dir: (b.dir as string | null) ?? null, storage: null }, ctx.user);
    where = and(where, nullSafeEq(media.albumId, target.album?.id ?? null)) ?? where;
  }
  let rows = await db.select({ hash: media.hash, id: media.id, albumId: media.albumId }).from(media).where(where);
  // 全库模式按调用者可见范围过滤(B10/A9):看不见的相册里的文件视同不存在,不能当哈希探测旁路
  if (!hasTarget && rows.length) {
    const vis = new Set(await filterVisibleIds(rows.map((r) => r.id), ctx.user));
    rows = rows.filter((r) => vis.has(r.id));
  }
  return { existing: rows.map((r) => ({ hash: r.hash, id: r.id, album: r.albumId })) };
});

/** 服务器本地路径导入(复制): {paths:[...], album|dir|storage, recursive, concurrency, duplicate, note} */
route("POST", "/media/import", "album.mount", async (ctx) => {
  const b = await readJson(ctx.req);
  const paths = Array.isArray(b.paths) ? b.paths.map(String) : typeof b.path === "string" ? [b.path] : [];
  if (!paths.length) throw E.badRequest("缺少 paths");
  const target = await resolveTarget({ album: b.album as string, dir: b.dir as string, storage: b.storage as string }, ctx.user);
  const list = await collectFiles(paths, b.recursive !== false);
  if (list.length > 20000) throw E.badRequest("单次导入文件过多(上限 20000)");
  // A2:background=true 转为后台任务,避免大目录导入被反代超时打断
  if (b.background === true) return jobDto(await createImportJob(ctx.user!, target, list, b));
  const concurrency = Math.min(config.thumbConcurrency, Math.max(1, Number(b.concurrency) || 4));
  const run = limiter(concurrency);
  const results = await Promise.all(
    list.map((p) =>
      run(async () => ingestOne(await copyToTmp(p), target, { user: ctx.user!, note: typeof b.note === "string" ? b.note : "", duplicate: b.duplicate === "keep" ? "keep" : "skip" })),
    ),
  );
  return {
    target: { album: target.album?.code ?? null, storage: target.storage },
    summary: {
      created: results.filter((r) => r.status === "created").length,
      duplicate: results.filter((r) => r.status === "duplicate").length,
      failed: results.filter((r) => r.status === "error").length,
    },
    results: results.filter((r) => r.status === "error").slice(0, 200),
  };
});

/* ---------- 文件输出 ---------- */

for (const v of ["thumb", "preview", "file", "stream"] as const) {
  route("GET", `/media/:id/${v}`, "public", (ctx) => serveMedia(ctx.req, ctx.params.id, v, ctx.user));
}

/**
 * 视频在线播放的带扩展名别名:Cloudflare 等 CDN 只对 .mp4 等静态媒体扩展名启用边缘 Range 状态机,
 * 无扩展名的 /stream 会被当作动态响应而剥离 Range 请求头(线上实测 100% 返回 200 全量)。
 */
route("GET", "/media/:id/stream.mp4", "public", (ctx) => serveMedia(ctx.req, ctx.params.id, "stream", ctx.user));

/**
 * 视频兼容播放状态(浏览器无法直接解码的视频:MKV / HEVC 10-bit / DivX / AC-3 音轨等,见 media/compat.ts):
 *   ?variant=remux|h264(必填);?prepare=1 表示不存在时启动后台任务。
 * 返回 {variant,status,progress,error,url}:status ∈ idle|queued|running|ready|failed|disabled;
 * ready 时 url 为可直接给 <video> 的播放地址(带播放令牌与 v=)。需要与详情接口相同的可见性。
 */
route("GET", "/media/:id/playback", "public", async (ctx) => {
  const variant = ctx.q.get("variant");
  if (variant !== "remux" && variant !== "h264") throw E.badRequest("variant 只能是 remux 或 h264");
  const row = await getVisible(ctx.params.id, ctx.user);
  if (row.kind !== "video") throw E.badRequest("仅视频支持兼容播放");
  const info = await (await driverFor(row.storage)).stat(row.storageKey);
  if (!info) throw E.notFound("原文件不存在或已被移除");
  // 只在「真正启动一个转码任务」时限流(播放器轮询会反复带 prepare=1,不能按请求计数):
  // 游客 4 次/分钟/IP、登录用户 20 次/分钟,防止匿名者逐个触发 libx264 全片转码占满转码通道
  const onStart = () => hit(ctx.user ? `playprep:u:${ctx.user.id}` : `playprep:ip:${ctx.ip}`, ctx.user ? 20 : 4, "启动兼容转换过于频繁,请稍后再试");
  const st = await compatStatus(row, info, variant, boolParam(ctx.q.get("prepare"), false), onStart);
  // 游客只拿到粗粒度状态(A7):排队/运行/暂停都是 running,不暴露进度与队列深度,失败原因统一;登录用户返回完整字段
  const view = ctx.user
    ? st
    : {
        ...st,
        status: st.status === "queued" || st.status === "paused" ? ("running" as const) : st.status,
        progress: null,
        error: st.status === "failed" ? "视频兼容转换失败" : st.status === "disabled" ? "当前不支持兼容转换" : null,
      };
  return {
    ...view,
    url: st.status === "ready" ? `/api/v1/media/${row.id}/stream.mp4?t=${issueStreamToken(row.id)}&v=${variant}` : null,
  };
});

/**
 * 兼容转码的「暂停 / 继续 / 进度」(详情页「兼容格式留存时间」卡片;需要 media.edit):
 *  - GET  /media/:id/compat          → {paused, jobs:[{variant,status,progress}]}(刷新页面后据此恢复进度显示)
 *  - POST /media/:id/compat/pause    → 终止该视频进行中的转码并清除已生成的兼容文件,暂停期间播放不会再自动转码
 *  - POST /media/:id/compat/resume   → 解除暂停(下一次播放会重新开始转码)
 */
async function compatRow(ctx: { params: Record<string, string>; user: Parameters<typeof getVisible>[1] }) {
  const row = await getVisible(ctx.params.id, ctx.user);
  if (row.kind !== "video") throw E.badRequest("仅视频支持兼容转码");
  return row;
}
route("GET", "/media/:id/compat", "media.edit", async (ctx) => {
  const row = await compatRow(ctx);
  return { paused: isCompatPaused(row.id), jobs: compatJobsOf(row.id) };
});
route("POST", "/media/:id/compat/pause", "media.edit", async (ctx) => {
  const row = await compatRow(ctx);
  const r = pauseCompat(row.id);
  return { paused: true, cancelled: r.cancelled };
});
route("POST", "/media/:id/compat/resume", "media.edit", async (ctx) => {
  const row = await compatRow(ctx);
  resumeCompat(row.id);
  return { paused: false };
});

/** 时间轴按月聚合是全库 GROUP BY:按「可见相册集合」分桶缓存 5s(同时合并并发请求),大库下避免每次请求都全表聚合 */
const timelineCache = keyedAsyncCache<{ months: unknown[] }>(5000, 64);

/** 按时间(月)聚合,供时间轴/日期跳转使用 */
route("GET", "/media-timeline", "public", async (ctx) => {
  const { visibleIds } = await import("../albums");
  const { allowed } = await visibleIds(ctx.user);
  if (allowed && !allowed.size) return { months: [] };
  const scoped = await albumFilterIds(ctx.user, ctx.q.get("album"), boolParam(ctx.q.get("recursive"), false));
  if (scoped && !scoped.length) return { months: [] };
  const ids = scoped ?? (allowed ? [...allowed] : null);
  const key = ids ? `a:${createHash("sha1").update([...ids].sort().join(",")).digest("hex")}` : "*";
  return timelineCache.get(key, async () => {
  const cond = ids ? sql`album_id IN (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})` : sql`true`;
  // SQLite 没有 to_char,用 substr 截取 ISO 时间串的年月
  const month = dbKind === "sqlite" ? sql`substr(sort_at, 1, 7)` : sql`to_char(sort_at, 'YYYY-MM')`;
  const rows = await rawQuery(
    sql`SELECT ${month} AS m, CAST(count(*) AS INTEGER) AS n FROM pgs_media WHERE ${cond} AND missing_at IS NULL GROUP BY 1 ORDER BY 1 DESC`,
  );
  return { months: rows.rows };
  });
});

/**
 * 时间线日历:某月每天的文件数(以天为最小单位)。month=YYYY-MM;by=upload(上传时间)|sort;
 * tz 缺省取站点时区(设置 → 系统状态 → 时区),必须是合法 IANA 时区。返回 {month, days:{"01":n,...}, min, max}。
 */
route("GET", "/media-days", "public", async (ctx) => {
  let tz = ctx.q.get("tz") || (await getSite()).timezone;
  if (!isValidTimezone(tz)) throw E.badRequest("tz 不是合法的 IANA 时区");
  tz = tz.trim();
  const ids = await albumFilterIds(ctx.user, ctx.q.get("album"), boolParam(ctx.q.get("recursive"), false));
  return mediaDays(ctx.user, ctx.q.get("month") ?? "", tz, ctx.q.get("by") === "sort" ? "sort" : "upload", ids);
});
