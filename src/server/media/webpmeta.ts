// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
/**
 * WebP 元数据读取(只依赖 node:fs,可直接被 scripts/unit 导入测试)。
 *
 * exifr 不认识 RIFF/WEBP 容器("Unknown file format"),所以 WebP 里的 EXIF / XMP / ICCP 块过去一律读不到。
 * NovelAI 等创作者规定返回 WebP 时,提示词与参数就藏在两个地方(可同时存在):
 *   1. `EXIF` 块:IFD0 的 ImageDescription(0x010e,提示词)、Software(0x0131,实为 Source 模型名)、
 *      以及 Exif 子 IFD 的 UserComment(0x9286):`ASCII\0\0\0` + JSON `{Description, Software, Source, Generation time, Comment}`,
 *      其中 `Comment` 又是一个 JSON 字符串(prompt / steps / seed / v4_prompt…),与 PNG 的文本块一一对应;
 *   2. `ALPH` 透明通道最低位的隐写(`stealth_pngcomp` / `stealth_pnginfo`,与 PNG 相同,由 png.ts#readStealthInfo 解)。
 * 本文件负责第 1 种:RIFF 块扫描 + 迷你 TIFF IFD 读取 + 合成 JPEG 外壳(让 exifr 照常解析相机 EXIF / XMP / ICC)。
 */
import fs from "node:fs/promises";

const MAX_CHUNK = 32 * 1024 * 1024;

export interface WebpChunks {
  exif: Buffer | null;
  xmp: Buffer | null;
  icc: Buffer | null;
}

/** 扫描 RIFF 块,取出 EXIF / XMP / ICCP(不读像素数据块)。非 WebP 返回 null。 */
export async function readWebpChunks(file: string): Promise<WebpChunks | null> {
  const fh = await fs.open(file, "r");
  try {
    const { size } = await fh.stat();
    const head = Buffer.alloc(12);
    const { bytesRead } = await fh.read(head, 0, 12, 0);
    if (bytesRead < 12 || head.toString("latin1", 0, 4) !== "RIFF" || head.toString("latin1", 8, 12) !== "WEBP") return null;
    const out: WebpChunks = { exif: null, xmp: null, icc: null };
    let pos = 12;
    const hdr = Buffer.alloc(8);
    while (pos + 8 <= size) {
      const r = await fh.read(hdr, 0, 8, pos);
      if (r.bytesRead < 8) break;
      const tag = hdr.toString("latin1", 0, 4);
      const len = hdr.readUInt32LE(4);
      const body = pos + 8;
      const want = tag === "EXIF" ? "exif" : tag === "XMP " ? "xmp" : tag === "ICCP" ? "icc" : null;
      if (want && !out[want] && len > 0 && len <= MAX_CHUNK && body + len <= size) {
        const buf = Buffer.alloc(len);
        await fh.read(buf, 0, len, body);
        out[want] = buf;
      }
      pos = body + len + (len & 1);
    }
    return out;
  } finally {
    await fh.close();
  }
}

/** 去掉 EXIF 块可能带的 "Exif\0\0" 前缀,返回以 II/MM 开头的 TIFF 数据;不合法返回 null。 */
export function tiffOfExif(exif: Buffer): Buffer | null {
  let b = exif;
  if (b.length >= 6 && b.toString("latin1", 0, 4) === "Exif") b = b.subarray(6);
  if (b.length < 8) return null;
  const bom = b.toString("latin1", 0, 2);
  if (bom !== "II" && bom !== "MM") return null;
  return b;
}

const TEXT_TAGS: Record<number, string> = {
  0x010e: "ImageDescription",
  0x010f: "Make",
  0x0110: "Model",
  0x0131: "Software",
  0x013b: "Artist",
  0x8298: "Copyright",
  0x9286: "UserComment",
};

function decodeUserComment(raw: Buffer, le: boolean): string {
  if (raw.length >= 8) {
    const code = raw.toString("latin1", 0, 8);
    const body = raw.subarray(8);
    if (code.startsWith("UNICODE")) {
      let b = body;
      let littleEndian = le;
      if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) {
        littleEndian = true;
        b = b.subarray(2);
      } else if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) {
        littleEndian = false;
        b = b.subarray(2);
      }
      const sw = Buffer.from(b.subarray(0, b.length - (b.length & 1)));
      if (!littleEndian) sw.swap16();
      return sw.toString("utf16le");
    }
    // ASCII / JIS / 全零(未定义):实际内容几乎都是 UTF-8(NovelAI 的 ASCII 前缀后面就是 UTF-8 JSON)
    return body.toString("utf8");
  }
  return raw.toString("utf8");
}

/** 读取 TIFF 里常见的文本类标签(IFD0 + Exif 子 IFD)。只读字符串,不解析数值。 */
export function readTiffTexts(tiff: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  const le = tiff.toString("latin1", 0, 2) === "II";
  const u16 = (o: number) => (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o));
  const u32 = (o: number) => (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o));
  const seen = new Set<number>();
  const walk = (ifd: number, depth: number) => {
    if (depth > 3 || ifd < 8 || ifd + 2 > tiff.length || seen.has(ifd)) return;
    seen.add(ifd);
    const n = u16(ifd);
    for (let i = 0; i < n; i++) {
      const o = ifd + 2 + i * 12;
      if (o + 12 > tiff.length) break;
      const tag = u16(o);
      const type = u16(o + 2);
      const count = u32(o + 4);
      if (tag === 0x8769 && type === 4) {
        walk(u32(o + 8), depth + 1);
        continue;
      }
      const name = TEXT_TAGS[tag];
      if (!name || (type !== 2 && type !== 7) || count === 0 || count > MAX_CHUNK) continue;
      const at = count <= 4 ? o + 8 : u32(o + 8);
      if (at + count > tiff.length) continue;
      const raw = tiff.subarray(at, at + count);
      const text = tag === 0x9286 ? decodeUserComment(raw, le) : raw.toString("utf8");
      const clean = text.replace(/\u0000+$/g, "").replace(/^\u0000+/, "");
      if (clean.trim() && !(name in out)) out[name] = clean;
    }
    // 不跟随 IFD1(缩略图),只读主图
  };
  walk(u32(4), 0);
  return out;
}

function tryJsonObject(t: string | undefined): Record<string, unknown> | null {
  if (!t) return null;
  const s = t.trim();
  if (!s.startsWith("{")) return null;
  try {
    const v = JSON.parse(s);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * 把 WebP EXIF 里的文本标签整理成与 PNG 文本块同构的键值表,交给 ai.ts#detectAi:
 *  - UserComment 是 JSON(NovelAI):各键原样展开(Comment 保持 JSON 字符串);
 *  - UserComment 是 A1111 风格纯文本:放进 `parameters`;
 *  - 其余回落到 ImageDescription / Software(NovelAI 的 Software 标签实为 Source 模型名)。
 */
export function webpTextFromTags(tags: Record<string, string>): Record<string, string> {
  const text: Record<string, string> = {};
  const isA1111 = (t: string) => /(^|\n)Steps:\s*\d+/.test(t);
  const uc = tags["UserComment"];
  const j = tryJsonObject(uc);
  if (j) {
    for (const [k, v] of Object.entries(j)) {
      if (v === null || v === undefined) continue;
      text[k] = typeof v === "string" ? v : JSON.stringify(v);
    }
  } else if (uc && isA1111(uc)) {
    text["parameters"] = uc;
  }
  const desc = tags["ImageDescription"];
  if (desc) {
    const jd = tryJsonObject(desc);
    if (jd) {
      for (const [k, v] of Object.entries(jd)) if (v !== null && v !== undefined && !(k in text)) text[k] = typeof v === "string" ? v : JSON.stringify(v);
    } else if (isA1111(desc)) {
      if (!text["parameters"]) text["parameters"] = desc;
    } else if (!text["Description"]) {
      text["Description"] = desc;
    }
  }
  const sw = tags["Software"];
  if (sw) {
    if (/novelai/i.test(sw)) {
      if (!text["Source"]) text["Source"] = sw;
      if (!text["Software"]) text["Software"] = "NovelAI";
    } else if (!text["Software"]) {
      text["Software"] = sw;
    }
  }
  return text;
}

/** 为 exifr 合成一个只含 APP1(EXIF) / APP1(XMP) / APP2(ICC) 的最小 JPEG;超过 64KB 的段放弃(文本信息另由 readTiffTexts 兜底)。 */
export function webpAsJpeg(c: WebpChunks): Buffer | null {
  const parts: Buffer[] = [Buffer.from([0xff, 0xd8])];
  const seg = (marker: number, body: Buffer) => {
    if (body.length > 65533) return;
    const h = Buffer.alloc(4);
    h[0] = 0xff;
    h[1] = marker;
    h.writeUInt16BE(body.length + 2, 2);
    parts.push(h, body);
  };
  const tiff = c.exif ? tiffOfExif(c.exif) : null;
  if (tiff) seg(0xe1, Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]));
  if (c.xmp) seg(0xe1, Buffer.concat([Buffer.from("http://ns.adobe.com/xap/1.0/\0", "latin1"), c.xmp]));
  if (c.icc) seg(0xe2, Buffer.concat([Buffer.from("ICC_PROFILE\0", "latin1"), Buffer.from([1, 1]), c.icc]));
  if (parts.length === 1) return null;
  parts.push(Buffer.from([0xff, 0xd9]));
  return Buffer.concat(parts);
}

/** 一次读出 WebP 的 AI 文本键值(无则空对象)与供 exifr 使用的合成 JPEG。 */
export async function readWebpMeta(file: string): Promise<{ text: Record<string, string>; jpeg: Buffer | null }> {
  const chunks = await readWebpChunks(file);
  if (!chunks) return { text: {}, jpeg: null };
  let text: Record<string, string> = {};
  const tiff = chunks.exif ? tiffOfExif(chunks.exif) : null;
  if (tiff) {
    try {
      text = webpTextFromTags(readTiffTexts(tiff));
    } catch {
      /* 损坏的 IFD:忽略 */
    }
  }
  return { text, jpeg: webpAsJpeg(chunks) };
}
