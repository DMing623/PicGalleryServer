// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
/**
 * 容器 cgroup 内存读取(只读、零依赖,可在无 cgroup 的环境安全返回 null)。
 *
 * 关键点:`memory.current`(v2)/`memory.usage_in_bytes`(v1)包含可回收的页缓存,
 * 会随读写大文件虚高,不能直接当作「应用占用」。真正的工作集看 memory.stat 的
 *   v2: anon        v1: total_rss
 * 若读不到,退而求其次用 current − inactive_file(v2: inactive_file,v1: total_inactive_file)。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface CgroupInfo {
  version: 1 | 2;
  /** 含页缓存的当前用量(字节) */
  current: number | null;
  /** 内存上限(字节);无限制为 null */
  max: number | null;
  /** 匿名内存(不含可回收页缓存) */
  anon: number | null;
  inactiveFile: number | null;
}

/** 解析 `key value` 逐行格式(memory.stat) */
export function parseKv(text: string | null | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of (text ?? "").split("\n")) {
    const m = /^(\S+)\s+(-?\d+)\s*$/.exec(line);
    if (m) out[m[1]] = Number(m[2]);
  }
  return out;
}

const num = (s: string | null | undefined): number | null => {
  const t = (s ?? "").trim();
  if (!t || t === "max") return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

/** v1 的「无限制」是一个接近 2^63 的巨大值;≥ 2^60 视为无限制 */
const V1_UNLIMITED = 2 ** 60;

export function parseCgroupV2(f: { current?: string | null; max?: string | null; stat?: string | null }): CgroupInfo {
  const st = parseKv(f.stat);
  return { version: 2, current: num(f.current), max: num(f.max), anon: st.anon ?? null, inactiveFile: st.inactive_file ?? null };
}

export function parseCgroupV1(f: { usage?: string | null; limit?: string | null; stat?: string | null }): CgroupInfo {
  const st = parseKv(f.stat);
  const limit = num(f.limit);
  return {
    version: 1,
    current: num(f.usage),
    max: limit !== null && limit < V1_UNLIMITED ? limit : null,
    anon: st.total_rss ?? st.rss ?? null,
    inactiveFile: st.total_inactive_file ?? st.inactive_file ?? null,
  };
}

const rd = (p: string): string | null => {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return null;
  }
};

/** 读取当前容器的 cgroup 内存信息;不在 cgroup 里(或读取失败)返回 null */
export function readCgroup(root = "/sys/fs/cgroup"): CgroupInfo | null {
  const cur2 = rd(`${root}/memory.current`);
  if (cur2 !== null) return parseCgroupV2({ current: cur2, max: rd(`${root}/memory.max`), stat: rd(`${root}/memory.stat`) });
  const usage1 = rd(`${root}/memory/memory.usage_in_bytes`);
  if (usage1 !== null) {
    return parseCgroupV1({ usage: usage1, limit: rd(`${root}/memory/memory.limit_in_bytes`), stat: rd(`${root}/memory/memory.stat`) });
  }
  return null;
}

/** 应用真实工作集:优先 anon,其次 current − inactiveFile,都没有返回 null */
export function workingSetBytes(cg: CgroupInfo | null): number | null {
  if (!cg) return null;
  if (cg.anon !== null) return cg.anon;
  if (cg.current !== null) return Math.max(0, cg.current - (cg.inactiveFile ?? 0));
  return null;
}

export interface FontCacheOpts {
  dataDir?: string;
  isBuild?: boolean;
  env?: Record<string, string | undefined>;
}

/**
 * 确保当前进程拥有可写的 Fontconfig 缓存目录(XDG_CACHE_HOME/fontconfig 与 HOME):
 * 容器以 setpriv 降权或 --user 非 root 运行、或宿主机服务无可写 $HOME 时,libfontconfig 默认探测
 * /var/cache/fontconfig、$XDG_CACHE_HOME/fontconfig、$HOME/.cache/fontconfig 会全部因无写权限失败,
 * 在 sharp(Pango/librsvg)渲染文字水印或 SVG 时反复打印 "Fontconfig error: No writable cache directories"。
 */
export function ensureWritableFontCache(opts: FontCacheOpts = {}): string {
  const env = opts.env ?? process.env;
  const dirWritable = (p: string | undefined): boolean => {
    if (!p) return false;
    try {
      return fs.statSync(/* turbopackIgnore: true */ p).isDirectory() && (fs.accessSync(/* turbopackIgnore: true */ p, fs.constants.W_OK), true);
    } catch {
      return false;
    }
  };
  const ensureFontSubdir = (base: string | undefined): boolean => {
    if (!base) return false;
    try {
      const sub = path.join(/* turbopackIgnore: true */ base, "fontconfig");
      fs.mkdirSync(/* turbopackIgnore: true */ sub, { recursive: true });
      fs.accessSync(/* turbopackIgnore: true */ sub, fs.constants.W_OK);
      return true;
    } catch {
      return false;
    }
  };

  const rawHome = env.HOME?.trim();
  const homeOk = dirWritable(rawHome);
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const targetDataDir = opts.dataDir;
  const canUseDataDir = Boolean(targetDataDir) && (!opts.isBuild || fs.existsSync(/* turbopackIgnore: true */ targetDataDir!));
  const candidates = [
    env.XDG_CACHE_HOME?.trim(),
    canUseDataDir ? path.join(/* turbopackIgnore: true */ targetDataDir!, "cache") : "",
    homeOk && rawHome ? path.join(/* turbopackIgnore: true */ rawHome, ".cache") : "",
    path.join(/* turbopackIgnore: true */ os.tmpdir(), `pgs-cache-${uid}`),
  ].filter((c): c is string => Boolean(c));

  for (const c of candidates) {
    if (ensureFontSubdir(c)) {
      env.XDG_CACHE_HOME = c;
      if (!homeOk) {
        env.HOME = c;
        try {
          fs.mkdirSync(/* turbopackIgnore: true */ path.join(/* turbopackIgnore: true */ c, ".cache", "fontconfig"), { recursive: true });
        } catch {
          // 忽略:XDG_CACHE_HOME/fontconfig 已可写
        }
      }
      return c;
    }
  }
  return env.XDG_CACHE_HOME ?? "";
}
