// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import { createCipheriv, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import zlib from "node:zlib";

/**
 * 只「打包」不「压缩」的 ZIP 写入器(method 0 = stored):
 *  - 不做 deflate,CPU 只花在拷贝与 CRC32(Node 内置 zlib.crc32,原生实现),内存只有一个 1MB 读缓冲;
 *  - 单遍写入:本地文件头先写占位 CRC,文件写完后回到头部偏移 +14 处补写真实 CRC(输出是普通文件,可随机写),
 *    因此不使用 data descriptor,所有解压工具(含 macOS / Windows 自带)都能打开;
 *  - 自动 Zip64:单文件 ≥4GB、偏移 ≥4GB 或条目数 >65535 时写入 Zip64 扩展,否则保持最兼容的普通格式;
 *  - 可选密码:WinZip AES-256(AE-2,method 99 + 0x9901 扩展,PBKDF2-HMAC-SHA1 + AES-CTR(小端计数器)+ HMAC-SHA1),
 *    主流解压软件(7-Zip / WinZip / Bandizip / Keka / zip.js)均可识别;AE-2 不写 CRC。
 */

export interface ZipSource {
  /** zip 内路径,使用 `/` 分隔(调用方已清洗) */
  name: string;
  /** 条目时间(DOS 时间,本地时间,精度 2 秒) */
  mtime: Date;
  /** 打开源文件:返回本地可读路径与清理函数(S3 会先下载到临时文件) */
  open: () => Promise<{ path: string; cleanup: () => Promise<void> } | null>;
}

export interface ZipProgress {
  /** 本次新写入的源数据字节数 */
  bytes: number;
  /** 当前正在处理的条目名 */
  name: string;
}

export interface ZipResult {
  entries: number;
  /** 打不开(已被移除/不可读)而跳过的条目名 */
  skipped: string[];
  size: number;
}

const U32 = 0xffffffff;
const BUF = 1024 * 1024;

function dosDateTime(d: Date): { time: number; date: number } {
  const y = Math.min(2107, Math.max(1980, d.getFullYear()));
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/** WinZip AES:小端 128 位计数器从 1 开始的 CTR。每次用 ECB 批量加密一整段计数块得到密钥流 */
class AesCtrLE {
  private ecb;
  private block = BigInt(1);
  private counters: Buffer = Buffer.allocUnsafeSlow(BUF);

  constructor(key: Buffer) {
    this.ecb = createCipheriv("aes-256-ecb", key, null);
    this.ecb.setAutoPadding(false);
  }

  /** 就地加密 buf[0..len)(buf 须来自 allocUnsafeSlow 以保证 4 字节对齐) */
  apply(buf: Buffer, len: number) {
    for (let off = 0; off < len; off += BUF) {
      const n = Math.min(BUF, len - off);
      const blocks = Math.ceil(n / 16);
      for (let i = 0; i < blocks; i++) {
        this.counters.writeBigUInt64LE(this.block++, i * 16);
        this.counters.writeBigUInt64LE(BigInt(0), i * 16 + 8);
      }
      const ks = this.ecb.update(this.counters.subarray(0, blocks * 16));
      const words = n >> 2;
      const a = new Uint32Array(buf.buffer, buf.byteOffset + off, words);
      const k = new Uint32Array(ks.buffer, ks.byteOffset, words);
      for (let i = 0; i < words; i++) a[i] ^= k[i];
      for (let i = words << 2; i < n; i++) buf[off + i] ^= ks[i];
    }
  }
}

interface CdRec {
  name: Buffer;
  flags: number;
  method: number;
  time: number;
  date: number;
  crc: number;
  csize: number;
  usize: number;
  offset: number;
  aes: boolean;
}

function aesExtra(): Buffer {
  const b = Buffer.alloc(11);
  b.writeUInt16LE(0x9901, 0);
  b.writeUInt16LE(7, 2);
  b.writeUInt16LE(2, 4); // AE-2
  b.write("AE", 6, "ascii");
  b.writeUInt8(3, 8); // AES-256
  b.writeUInt16LE(0, 9); // 实际压缩方式 = stored
  return b;
}

export async function writeZip(
  outPath: string,
  sources: AsyncIterable<ZipSource> | Iterable<ZipSource>,
  opts: { password?: string; signal?: AbortSignal; onProgress?: (p: ZipProgress) => void } = {},
): Promise<ZipResult> {
  const fh = await fs.open(outPath, "w+");
  let pos = 0;
  const cd: CdRec[] = [];
  const skipped: string[] = [];
  const readBuf = Buffer.allocUnsafeSlow(BUF);
  const pw = opts.password ? Buffer.from(opts.password, "utf8") : null;
  const write = async (b: Buffer) => {
    let off = 0;
    while (off < b.length) {
      const { bytesWritten } = await fh.write(b, off, b.length - off, pos + off);
      off += bytesWritten;
    }
    pos += b.length;
  };

  try {
    for await (const src of sources) {
      if (opts.signal?.aborted) throw new Error("已取消");
      const mat = await src.open().catch(() => null);
      if (!mat) {
        skipped.push(src.name);
        continue;
      }
      let rfh: fs.FileHandle | null = null;
      try {
        rfh = await fs.open(mat.path, "r").catch(() => null);
        const st = rfh ? await rfh.stat().catch(() => null) : null;
        if (!rfh || !st || !st.isFile()) {
          skipped.push(src.name);
          continue;
        }
        const usize = st.size;
        const name = Buffer.from(src.name, "utf8");
        const { time, date } = dosDateTime(src.mtime);
        const aes = !!pw;
        const csize = aes ? usize + 16 + 2 + 10 : usize;
        const z64 = csize >= U32 || usize >= U32;
        const extras: Buffer[] = [];
        if (z64) {
          const z = Buffer.alloc(20);
          z.writeUInt16LE(0x0001, 0);
          z.writeUInt16LE(16, 2);
          z.writeBigUInt64LE(BigInt(usize), 4);
          z.writeBigUInt64LE(BigInt(csize), 12);
          extras.push(z);
        }
        if (aes) extras.push(aesExtra());
        const extra = Buffer.concat(extras);
        const flags = 0x0800 | (aes ? 0x0001 : 0);
        const method = aes ? 99 : 0;
        const needVer = aes ? 51 : z64 ? 45 : 20;
        const offset = pos;

        const lh = Buffer.alloc(30);
        lh.writeUInt32LE(0x04034b50, 0);
        lh.writeUInt16LE(needVer, 4);
        lh.writeUInt16LE(flags, 6);
        lh.writeUInt16LE(method, 8);
        lh.writeUInt16LE(time, 10);
        lh.writeUInt16LE(date, 12);
        lh.writeUInt32LE(0, 14); // CRC 占位(AES 恒为 0)
        lh.writeUInt32LE(z64 ? U32 : csize, 18);
        lh.writeUInt32LE(z64 ? U32 : usize, 22);
        lh.writeUInt16LE(name.length, 26);
        lh.writeUInt16LE(extra.length, 28);
        await write(Buffer.concat([lh, name, extra]));

        let crc = 0;
        let read = 0;
        if (aes) {
          const salt = randomBytes(16);
          const dk = pbkdf2Sync(pw!, salt, 1000, 66, "sha1");
          const ctr = new AesCtrLE(dk.subarray(0, 32));
          const mac = createHmac("sha1", dk.subarray(32, 64));
          await write(Buffer.concat([salt, dk.subarray(64, 66)]));
          for (;;) {
            if (opts.signal?.aborted) throw new Error("已取消");
            const { bytesRead } = await rfh.read(readBuf, 0, BUF, null);
            if (!bytesRead) break;
            read += bytesRead;
            ctr.apply(readBuf, bytesRead);
            mac.update(readBuf.subarray(0, bytesRead));
            await write(readBuf.subarray(0, bytesRead));
            opts.onProgress?.({ bytes: bytesRead, name: src.name });
          }
          if (read !== usize) throw new Error(`源文件在打包过程中被修改:${src.name}`);
          await write(mac.digest().subarray(0, 10));
        } else {
          for (;;) {
            if (opts.signal?.aborted) throw new Error("已取消");
            const { bytesRead } = await rfh.read(readBuf, 0, BUF, null);
            if (!bytesRead) break;
            read += bytesRead;
            const chunk = readBuf.subarray(0, bytesRead);
            crc = zlib.crc32(chunk, crc);
            await write(chunk);
            opts.onProgress?.({ bytes: bytesRead, name: src.name });
          }
          if (read !== usize) throw new Error(`源文件在打包过程中被修改:${src.name}`);
          // 回填 CRC(本地文件头偏移 14)
          const c = Buffer.alloc(4);
          c.writeUInt32LE(crc >>> 0, 0);
          await fh.write(c, 0, 4, offset + 14);
        }
        cd.push({ name, flags, method, time, date, crc: aes ? 0 : crc >>> 0, csize, usize, offset, aes });
      } finally {
        await rfh?.close().catch(() => undefined);
        await mat.cleanup().catch(() => undefined);
      }
    }

    // 中央目录
    const cdStart = pos;
    for (const e of cd) {
      const needSizes64 = e.csize >= U32 || e.usize >= U32;
      const needOff64 = e.offset >= U32;
      const z64 = needSizes64 || needOff64;
      const extras: Buffer[] = [];
      if (z64) {
        const fields: bigint[] = [];
        if (needSizes64) fields.push(BigInt(e.usize), BigInt(e.csize));
        if (needOff64) fields.push(BigInt(e.offset));
        const z = Buffer.alloc(4 + fields.length * 8);
        z.writeUInt16LE(0x0001, 0);
        z.writeUInt16LE(fields.length * 8, 2);
        fields.forEach((f, i) => z.writeBigUInt64LE(f, 4 + i * 8));
        extras.push(z);
      }
      if (e.aes) extras.push(aesExtra());
      const extra = Buffer.concat(extras);
      const h = Buffer.alloc(46);
      h.writeUInt32LE(0x02014b50, 0);
      h.writeUInt16LE(0x033f, 4); // made by: Unix, 6.3
      h.writeUInt16LE(e.aes ? 51 : z64 ? 45 : 20, 6);
      h.writeUInt16LE(e.flags, 8);
      h.writeUInt16LE(e.method, 10);
      h.writeUInt16LE(e.time, 12);
      h.writeUInt16LE(e.date, 14);
      h.writeUInt32LE(e.crc, 16);
      h.writeUInt32LE(needSizes64 ? U32 : e.csize, 20);
      h.writeUInt32LE(needSizes64 ? U32 : e.usize, 24);
      h.writeUInt16LE(e.name.length, 28);
      h.writeUInt16LE(extra.length, 30);
      h.writeUInt16LE(0, 32);
      h.writeUInt16LE(0, 34);
      h.writeUInt16LE(0, 36);
      h.writeUInt32LE((0o100644 << 16) >>> 0, 38); // 外部属性:-rw-r--r--
      h.writeUInt32LE(needOff64 ? U32 : e.offset, 42);
      await write(Buffer.concat([h, e.name, extra]));
    }
    const cdSize = pos - cdStart;
    const big = cd.length > 0xfffe || cdStart >= U32 || cdSize >= U32;
    if (big) {
      const r = Buffer.alloc(56);
      r.writeUInt32LE(0x06064b50, 0);
      r.writeBigUInt64LE(BigInt(44), 4);
      r.writeUInt16LE(0x033f, 12);
      r.writeUInt16LE(45, 14);
      r.writeUInt32LE(0, 16);
      r.writeUInt32LE(0, 20);
      r.writeBigUInt64LE(BigInt(cd.length), 24);
      r.writeBigUInt64LE(BigInt(cd.length), 32);
      r.writeBigUInt64LE(BigInt(cdSize), 40);
      r.writeBigUInt64LE(BigInt(cdStart), 48);
      const loc = Buffer.alloc(20);
      loc.writeUInt32LE(0x07064b50, 0);
      loc.writeUInt32LE(0, 4);
      loc.writeBigUInt64LE(BigInt(pos), 8);
      loc.writeUInt32LE(1, 16);
      await write(Buffer.concat([r, loc]));
    }
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(big ? 0xffff : cd.length, 8);
    eocd.writeUInt16LE(big ? 0xffff : cd.length, 10);
    eocd.writeUInt32LE(big ? U32 : cdSize, 12);
    eocd.writeUInt32LE(big ? U32 : cdStart, 16);
    eocd.writeUInt16LE(0, 20);
    await write(eocd);
    await fh.sync().catch(() => undefined);
    return { entries: cd.length, skipped, size: pos };
  } finally {
    await fh.close().catch(() => undefined);
  }
}
