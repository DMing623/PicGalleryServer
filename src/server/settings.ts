// SPDX-License-Identifier: MIT
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { settings } from "@/db/schema";
import { GAME_IDS, clampLevel, type GameId } from "@/lib/gate-games";
import { DEFAULT_THEME, PRESETS, isHex, type ThemeSetting } from "@/lib/theme";
import { validSequence } from "@/lib/zodiac";
import { config } from "./config";
import { iconTag } from "./default-icon";
import { E } from "./http";

/** 站点设置:存于 pgs_settings 的单个 JSON(key = "site"),内存缓存。 */

export interface SplashSetting {
  enabled: boolean;
  /** builtin = 内置星轨粒子+3D 光学星环+可替换逐字流光 3D 文字; url = 使用 https 链接(图片/视频/网页) */
  mode: "builtin" | "url";
  url: string;
  durationMs: number;
  title: string;
  /** 启动页副标题/标语(可替换,留空则不显示) */
  subtitle?: string;
}

/** 入口设置(游客门禁):小游戏通关 / 星座暗号 → 获得限时「通行证」。sequence 是机密,绝不进入 publicSite。 */
export interface GateSetting {
  /** 关闭后游客直接浏览公开相册(与旧版行为一致) */
  enabled: boolean;
  /** 启用的小游戏(至少 1 个) */
  games: GameId[];
  /** 难度 1~4 */
  level: number;
  /** 通行证有效小时数(1~168) */
  passHours: number;
  /** 星座暗号(下标 0~11,长度 3~8);空 = 尚未生成,首次使用时随机生成并保存 */
  sequence: number[];
  /** 通行证代数:「撤销所有游客通行证」时自增,旧证立即失效 */
  epoch: number;
}

/** 高清预览水印(设置 → 关于):enabled 控制是否合成水印;text 为空 = 使用默认「域名 + 项目 GitHub 地址」 */
export interface WatermarkSetting {
  enabled: boolean;
  /** 自定义水印文字(≤120 字符,支持 {host} / {project} 宏);空串 = 默认 */
  text: string;
}

export interface SiteSettings {
  siteName: string;
  theme: ThemeSetting;
  splash: SplashSetting;
  /** 自定义图标版本号(0 = 使用内置图标),用于缓存失效 */
  iconVersion: number;
  iconMime: string;
  /** 是否允许游客浏览管理员开放的相册 */
  guestBrowse: boolean;
  /** 站点时区(IANA 名称):通知发布时间、日期分组按它换算,默认 Asia/Shanghai */
  timezone: string;
  gate: GateSetting;
  watermark: WatermarkSetting;
}

export const DEFAULT_GATE: GateSetting = { enabled: true, games: ["g2048", "snake", "fishing"], level: 2, passHours: 24, sequence: [], epoch: 0 };

export const DEFAULT_SITE: SiteSettings = {
  siteName: "PicGalleryServer",
  theme: DEFAULT_THEME,
  splash: {
    enabled: true,
    mode: "builtin",
    url: "",
    durationMs: 2800,
    title: "PicGalleryServer",
    subtitle: "LIGHT & MEMORY · 视觉典藏画廊",
  },
  iconVersion: 0,
  iconMime: "",
  guestBrowse: true,
  timezone: config.defaultTimezone,
  gate: DEFAULT_GATE,
  watermark: { enabled: config.hd.wm.enabled, text: "" },
};

/** 时区白名单:用 Intl 能识别的 IANA 名称,拒绝随意字符串 */
export function isValidTimezone(tz: string): boolean {
  if (!tz || tz.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat("zh-CN", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * 站点设置缓存(5 秒)。放在 globalThis 上:Next 会把「页面 / 路由处理器」打成不同的 server bundle,
 * 模块级变量各有一份,设置页保存后路由 bundle 立刻刷新而页面 bundle 仍用旧值,
 * 会导致入口门禁开关 / 撤销通行证在页面外壳上延迟生效。进程内共享同一份即可立即一致。
 */
const holder = globalThis as typeof globalThis & { __pgsSiteCache?: { value: SiteSettings; at: number } | null };

function merge(raw: Partial<SiteSettings> | null | undefined): SiteSettings {
  const r = raw ?? {};
  return {
    ...DEFAULT_SITE,
    ...r,
    theme: { ...DEFAULT_THEME, ...(r.theme ?? {}) },
    splash: { ...DEFAULT_SITE.splash, ...(r.splash ?? {}) },
    watermark: { ...DEFAULT_SITE.watermark, ...(r.watermark ?? {}) },
    gate: { ...DEFAULT_GATE, ...(r.gate ?? {}), games: [...(r.gate?.games ?? DEFAULT_GATE.games)], sequence: [...(r.gate?.sequence ?? [])] },
  };
}

export async function getSite(): Promise<SiteSettings> {
  const cache = holder.__pgsSiteCache;
  if (cache && Date.now() - cache.at < 5000) return cache.value;
  const [row] = await db.select().from(settings).where(eq(settings.key, "site")).limit(1);
  const value = merge(row?.value as Partial<SiteSettings> | undefined);
  holder.__pgsSiteCache = { value, at: Date.now() };
  return value;
}

async function save(value: SiteSettings) {
  await db
    .insert(settings)
    .values({ key: "site", value, updatedAt: new Date() })
    .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: new Date() } });
  holder.__pgsSiteCache = { value, at: Date.now() };
}

/** 校验并合并补丁,返回新设置 */
export async function patchSite(patch: Record<string, unknown>): Promise<SiteSettings> {
  const cur = await getSite();
  const next: SiteSettings = merge(cur);

  if (patch.siteName !== undefined) {
    if (typeof patch.siteName !== "string" || !patch.siteName.trim() || patch.siteName.length > 60) throw E.badRequest("siteName 无效");
    next.siteName = patch.siteName.trim();
  }
  if (patch.guestBrowse !== undefined) next.guestBrowse = !!patch.guestBrowse;
  if (patch.timezone !== undefined) {
    const tz = String(patch.timezone).trim();
    if (!isValidTimezone(tz)) throw E.badRequest("timezone 必须是合法的 IANA 时区名(如 Asia/Shanghai)");
    next.timezone = tz;
  }

  const wmp = patch.watermark as Partial<WatermarkSetting> | undefined;
  if (wmp && typeof wmp === "object") {
    if (wmp.enabled !== undefined) next.watermark.enabled = !!wmp.enabled;
    if (wmp.text !== undefined) {
      const t = String(wmp.text).replace(/[\r\n]+/g, " ").trim();
      if (t.length > 120) throw E.badRequest("水印文字最长 120 个字符");
      next.watermark.text = t;
    }
  }

  const gt = patch.gate as Partial<GateSetting> | undefined;
  if (gt && typeof gt === "object") {
    if (gt.enabled !== undefined) next.gate.enabled = !!gt.enabled;
    if (gt.games !== undefined) {
      if (!Array.isArray(gt.games) || !gt.games.length || !gt.games.every((g) => GAME_IDS.includes(g as GameId))) throw E.badRequest("gate.games 至少选择一个有效的小游戏");
      next.gate.games = GAME_IDS.filter((g) => (gt.games as string[]).includes(g));
    }
    if (gt.level !== undefined) {
      const n = Number(gt.level);
      if (!Number.isInteger(n) || n < 1 || n > 4) throw E.badRequest("gate.level 应为 1~4");
      next.gate.level = clampLevel(n);
    }
    if (gt.passHours !== undefined) {
      const n = Number(gt.passHours);
      if (!Number.isInteger(n) || n < 1 || n > 168) throw E.badRequest("gate.passHours 应为 1~168 小时");
      next.gate.passHours = n;
    }
    if (gt.sequence !== undefined) {
      if (!validSequence(gt.sequence)) throw E.badRequest("gate.sequence 必须是 3~8 个 0~11 的整数(黄道十二宫序号)");
      next.gate.sequence = [...gt.sequence];
    }
    if (gt.epoch !== undefined) {
      const n = Number(gt.epoch);
      if (!Number.isInteger(n) || n < 0) throw E.badRequest("gate.epoch 无效");
      next.gate.epoch = n;
    }
  }

  const t = patch.theme as Partial<ThemeSetting> | undefined;
  if (t && typeof t === "object") {
    if (t.preset !== undefined) {
      if (!PRESETS[t.preset]) throw E.badRequest(`未知主题预设: ${t.preset}`);
      next.theme.preset = t.preset;
    }
    if (t.mode !== undefined) {
      if (!["light", "dark", "auto"].includes(t.mode)) throw E.badRequest("theme.mode 无效");
      next.theme.mode = t.mode;
    }
    for (const k of ["accent", "background"] as const) {
      const v = t[k];
      if (v !== undefined) {
        if (v !== "" && !isHex(v)) throw E.badRequest(`theme.${k} 必须是 #RRGGBB`);
        next.theme[k] = v;
      }
    }
  }

  const s = patch.splash as Partial<SplashSetting> | undefined;
  if (s && typeof s === "object") {
    if (s.enabled !== undefined) next.splash.enabled = !!s.enabled;
    if (s.mode !== undefined) {
      if (s.mode !== "builtin" && s.mode !== "url") throw E.badRequest("splash.mode 无效");
      next.splash.mode = s.mode;
    }
    if (s.url !== undefined) {
      const u = String(s.url).trim();
      if (u && !/^https:\/\/[^\s]+$/i.test(u)) throw E.badRequest("启动页链接必须是 https:// 开头的地址");
      next.splash.url = u;
    }
    if (s.durationMs !== undefined) {
      const n = Number(s.durationMs);
      if (!Number.isFinite(n) || n < 800 || n > 20000) throw E.badRequest("splash.durationMs 应在 800~20000");
      next.splash.durationMs = Math.round(n);
    }
    if (s.title !== undefined) next.splash.title = String(s.title).slice(0, 40) || "PicGalleryServer";
    if (s.subtitle !== undefined) next.splash.subtitle = String(s.subtitle).slice(0, 60);
  }
  if (next.splash.mode === "url" && !next.splash.url) throw E.badRequest("splash.mode=url 时必须提供 url");

  await save(next);
  return next;
}

export async function setIcon(version: number, mime: string): Promise<SiteSettings> {
  const next = { ...(await getSite()), iconVersion: version, iconMime: mime };
  await save(next);
  return next;
}

/**
 * 同步读取当前水印设置(依赖 getSite() 已把设置载入全局缓存;serveHd 入口会先 await getSite())。
 * 缓存尚未建立时回退到环境变量默认值。
 */
export function wmRuntime(): WatermarkSetting {
  return holder.__pgsSiteCache?.value.watermark ?? DEFAULT_SITE.watermark;
}

/** 面向前端/游客的公开配置 */
export function publicSite(s: SiteSettings) {
  return {
    siteName: s.siteName,
    theme: s.theme,
    splash: s.splash,
    iconUrl: `/api/v1/branding/icon?v=${iconTag(s.iconVersion)}`,
    guestBrowse: s.guestBrowse,
    timezone: s.timezone,
  };
}
