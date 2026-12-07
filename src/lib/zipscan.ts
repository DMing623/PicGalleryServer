// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
/**
 * 浏览器端读取 ZIP 中央目录(只读文件末尾与目录区,不读压缩数据),用于在上传前提示压缩包内是否有嵌套文件夹。
 * 支持 ZIP64;文件名按 UTF-8 标志 / 合法 UTF-8 / GB18030 依次解码(与服务端解压一致)。读取失败返回 null(界面照常可用)。
 */

export interface ZipScan {
  /** 条目总数(不含目录条目) */
  files: number;
  /** 其中扩展名属于图片/视频的文件数 */
  media: number;
  /** 含媒体文件的文件夹(所有层级,去重,最多 200 个) */
  folders: string[];
  /** 是否存在位于子文件夹里的媒体文件 */
  nested: boolean;
  encrypted: boolean;
}

const u16 = (d: DataView, o: number) => d.getUint16(o, true);
const u32 = (d: DataView, o: number) => d.getUint32(o, true);
const u64 = (d: DataView, o: number) => Number(d.getBigUint64(o, true));

function decodeName(raw: Uint8Array, utf8: boolean): string {
  if (utf8) return new TextDecoder().decode(raw);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    try {
      return new TextDecoder("gb18030").decode(raw);
    } catch {
      return new TextDecoder().decode(raw);
    }
  }
}

export async function scanZip(file: File, isMedia: (name: string) => boolean): Promise<ZipScan | null> {
  try {
    const tailLen = Math.min(file.size, 65_557 + 20 + 56);
    const tailStart = file.size - tailLen;
    const tail = new DataView(await file.slice(tailStart).arrayBuffer());
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (u32(tail, i) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) return null;
    let cdSize = u32(tail, eocd + 12);
    let cdOffset = u32(tail, eocd + 16);
    if (cdSize === 0xffffffff || cdOffset === 0xffffffff || u16(tail, eocd + 10) === 0xffff) {
      if (eocd < 20 || u32(tail, eocd - 20) !== 0x07064b50) return null;
      const z64At = u64(tail, eocd - 20 + 8);
      const z = new DataView(await file.slice(z64At, z64At + 56).arrayBuffer());
      if (u32(z, 0) !== 0x06064b50) return null;
      cdSize = u64(z, 40);
      cdOffset = u64(z, 48);
    }
    if (cdSize > 64 * 1024 * 1024 || cdOffset + cdSize > file.size) return null;
    const buf = await file.slice(cdOffset, cdOffset + cdSize).arrayBuffer();
    const d = new DataView(buf);
    const bytes = new Uint8Array(buf);
    const folders = new Set<string>();
    let files = 0;
    let media = 0;
    let nested = false;
    let encrypted = false;
    for (let p = 0; p + 46 <= buf.byteLength && u32(d, p) === 0x02014b50; ) {
      const flags = u16(d, p + 8);
      const nl = u16(d, p + 28);
      const el = u16(d, p + 30);
      const cl = u16(d, p + 32);
      const name = decodeName(bytes.subarray(p + 46, p + 46 + nl), (flags & 0x0800) !== 0).replace(/\\/g, "/");
      p += 46 + nl + el + cl;
      if (name.endsWith("/")) continue;
      const segs = name.split("/").filter(Boolean);
      const base = segs[segs.length - 1] ?? "";
      if (segs.some((s) => s.startsWith(".") || s.toLowerCase() === "__macosx")) continue;
      files++;
      if ((flags & 1) !== 0) encrypted = true;
      if (!isMedia(base)) continue;
      media++;
      if (segs.length > 1) {
        nested = true;
        for (let i = 1; i < segs.length && folders.size < 200; i++) folders.add(segs.slice(0, i).join("/"));
      }
    }
    return { files, media, folders: [...folders], nested, encrypted };
  } catch {
    return null;
  }
}
