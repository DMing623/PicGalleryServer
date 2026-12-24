// SPDX-License-Identifier: MIT
import http from "node:http";
import https from "node:https";
import fs from "node:fs/promises";
import { downloadToTmp } from "../media/fetch-url";
import type { ImageGenConfig } from "./config";

/**
 * OpenAI 兼容的生图客户端(零依赖,node:http/https)。
 * 不用 fetch:生图经常超过 undici 默认的 300 秒响应头超时。不跟随重定向,避免把 API Key 带到别处。
 */

const MAX_RESPONSE = 300 * 1024 * 1024;
const MAX_IMAGE = 64 * 1024 * 1024;

export class UpstreamError extends Error {
  constructor(message: string, public status = 0) {
    super(message);
  }
}

interface RawResponse {
  status: number;
  body: Buffer;
}

function request(
  url: string,
  opts: { method?: string; headers?: Record<string, string>; body?: Buffer; timeoutMs: number; signal?: AbortSignal; maxBytes?: number },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === "https:" ? https : http;
    const limit = opts.maxBytes ?? MAX_RESPONSE;
    const headers = { ...opts.headers, ...(opts.body ? { "content-length": String(opts.body.length) } : {}) };
    const signal = AbortSignal.any([AbortSignal.timeout(opts.timeoutMs), ...(opts.signal ? [opts.signal] : [])]);
    const fail = (e: Error) => {
      if (opts.signal?.aborted) reject(new UpstreamError("已取消"));
      else if (signal.aborted) reject(new UpstreamError(`请求超时(${Math.round(opts.timeoutMs / 1000)} 秒)`));
      else reject(new UpstreamError(`连接接口失败:${e.message}`));
    };
    const req = lib.request(u, { method: opts.method ?? "GET", headers, signal }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > limit) req.destroy(new Error("响应体过大"));
        else chunks.push(c);
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
      res.on("error", fail);
    });
    req.on("error", fail);
    req.end(opts.body);
  });
}

function parseJson(r: RawResponse, apiKey: string): Record<string, unknown> {
  let j: Record<string, unknown> | null = null;
  try {
    j = JSON.parse(r.body.toString("utf8"));
  } catch {
    /* 非 JSON */
  }
  if (r.status < 200 || r.status >= 300 || !j) {
    const err = j?.error as { message?: string } | string | undefined;
    let msg = (typeof err === "string" ? err : err?.message) || (j?.message as string) || r.body.toString("utf8", 0, 300) || "空响应";
    if (apiKey) msg = msg.split(apiKey).join("***");
    throw new UpstreamError(`接口返回 ${r.status}:${msg.slice(0, 500)}`, r.status);
  }
  return j;
}

const auth = (cfg: ImageGenConfig): Record<string, string> => (cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {});

export async function listModels(cfg: ImageGenConfig): Promise<string[]> {
  const r = await request(`${cfg.baseUrl}/models`, { headers: { ...auth(cfg), accept: "application/json" }, timeoutMs: 30_000, maxBytes: 8 * 1024 * 1024 });
  const j = parseJson(r, cfg.apiKey);
  const list = (Array.isArray(j.data) ? j.data : Array.isArray(j.models) ? j.models : []) as Array<{ id?: unknown; name?: unknown } | string>;
  const ids = list.map((m) => (typeof m === "string" ? m : String(m.id ?? m.name ?? ""))).filter(Boolean);
  const imageLike = /image|dall|flux|sdxl|stable|diffusion|seedream|imagen|banana|midjourney|kolors/i;
  return [...new Set(ids)].sort((a, b) => Number(imageLike.test(b)) - Number(imageLike.test(a)) || a.localeCompare(b));
}

export interface GenerateParams {
  model: string;
  prompt: string;
  n: number;
  size: string;
  quality: string;
  background: string;
  outputFormat: string;
  extra: Record<string, unknown>;
}

export interface RefFile {
  name: string;
  mime: string;
  data: Buffer;
}

/** 无参考图走 /images/generations(JSON);有参考图走 /images/edits(multipart,多图用 image[]) */
export async function generate(cfg: ImageGenConfig, p: GenerateParams, refs: RefFile[], signal: AbortSignal): Promise<Buffer[]> {
  const fields: Record<string, unknown> = { model: p.model, prompt: p.prompt, n: p.n };
  if (p.size) fields.size = p.size;
  if (p.quality) fields.quality = p.quality;
  if (p.background) fields.background = p.background;
  if (p.outputFormat) fields.output_format = p.outputFormat;
  Object.assign(fields, p.extra);

  let url = `${cfg.baseUrl}/images/generations`;
  let body: Buffer;
  let contentType = "application/json";
  if (refs.length) {
    url = `${cfg.baseUrl}/images/edits`;
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, typeof v === "object" ? JSON.stringify(v) : String(v));
    const field = refs.length > 1 ? "image[]" : "image";
    for (const f of refs) form.append(field, new Blob([new Uint8Array(f.data)], { type: f.mime }), f.name);
    const encoded = new Request("http://form.local", { method: "POST", body: form });
    contentType = encoded.headers.get("content-type")!;
    body = Buffer.from(await encoded.arrayBuffer());
  } else {
    body = Buffer.from(JSON.stringify(fields));
  }

  const timeoutMs = cfg.timeoutSec * 1000;
  const r = await request(url, { method: "POST", headers: { ...auth(cfg), "content-type": contentType, accept: "application/json" }, body, timeoutMs, signal });
  const data = parseJson(r, cfg.apiKey).data as Array<{ b64_json?: string; url?: string }> | undefined;
  const out: Buffer[] = [];
  for (const d of Array.isArray(data) ? data : []) {
    if (d.b64_json) out.push(Buffer.from(d.b64_json, "base64"));
    else if (d.url?.startsWith("data:")) out.push(Buffer.from(d.url.slice(d.url.indexOf(",") + 1), "base64"));
    else if (d.url) out.push(await fetchResult(cfg, d.url, signal, timeoutMs));
  }
  if (!out.length) throw new UpstreamError("接口没有返回任何图片(请确认模型支持生图)");
  return out;
}

/** 结果以 URL 返回时:与接口同源的直接取;其它主机走带 SSRF 防护的下载器 */
async function fetchResult(cfg: ImageGenConfig, url: string, signal: AbortSignal, timeoutMs: number): Promise<Buffer> {
  if (new URL(url).origin === new URL(cfg.baseUrl).origin) {
    const r = await request(url, { headers: auth(cfg), signal, timeoutMs, maxBytes: MAX_IMAGE });
    if (r.status !== 200) throw new UpstreamError(`下载结果图失败(${r.status})`, r.status);
    return r.body;
  }
  const file = await downloadToTmp(url);
  try {
    if (file.size > MAX_IMAGE) throw new UpstreamError("结果图过大");
    return await fs.readFile(file.tmp);
  } finally {
    await fs.rm(file.tmp, { force: true });
  }
}
