"use client";
// SPDX-License-Identifier: MIT

import { Icon } from "../Icon";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "@/lib/api";
import { PRESETS, themeBarColors, themeCss, type ThemeSetting } from "@/lib/theme";
import { useApp } from "../AppProvider";
import { PerfSettingsCard } from "../PerfSwitch";
import { SaveBar, Segmented, SetCard, SetRow, Switch } from "./ui";

interface Site {
  siteName: string;
  theme: ThemeSetting;
  splash: { enabled: boolean; mode: "builtin" | "url"; url: string; durationMs: number; title: string; subtitle?: string };
  guestBrowse: boolean;
}

const SPLASH_TEXT_PRESETS: Array<{ label: string; title: string; subtitle: string }> = [
  { label: "默认经典", title: "PicGalleryServer", subtitle: "LIGHT & MEMORY · 视觉典藏画廊" },
  { label: "东方光影", title: "浮光 · 拾影集", subtitle: "CINE & OPTICS · 帧享瞬间之美" },
  { label: "极客暗房", title: "LUMEN ARCHIVE", subtitle: "RAW OPTICAL ENGINE · 自托管高画质图库" },
  { label: "私人画廊", title: "时光私人美术馆", subtitle: "CURATED MOMENTS · 每一帧皆为典藏" },
];

function applyTheme(t: ThemeSetting) {
  const el = document.getElementById("pgs-theme");
  if (el) el.textContent = themeCss(t);
  // 同步状态栏/刘海颜色(<meta name="theme-color">)
  const bar = themeBarColors(t);
  document.getElementById("pgs-tc-light")?.setAttribute("content", bar.light);
  document.getElementById("pgs-tc-dark")?.setAttribute("content", bar.dark);
}

/** 统一成可比较的形态(缺省字段补默认值),只含设置页能改的项 */
function norm(x: Site): Site {
  return {
    siteName: x.siteName ?? "",
    guestBrowse: !!x.guestBrowse,
    theme: { preset: x.theme.preset, mode: x.theme.mode, accent: x.theme.accent ?? "", background: x.theme.background ?? "" },
    splash: {
      enabled: !!x.splash.enabled,
      mode: x.splash.mode,
      url: x.splash.url ?? "",
      durationMs: Number(x.splash.durationMs),
      title: x.splash.title ?? "",
      subtitle: x.splash.subtitle ?? "",
    },
  };
}

/** 与已保存的基线逐项对比,返回有差异的项数(用于保存条「有 N 处改动未保存」) */
function countChanges(a: Site, b: Site): number {
  const x = norm(a);
  const y = norm(b);
  let n = 0;
  if (x.siteName !== y.siteName) n++;
  if (x.guestBrowse !== y.guestBrowse) n++;
  for (const k of ["preset", "mode", "accent", "background"] as const) if (x.theme[k] !== y.theme[k]) n++;
  for (const k of ["enabled", "mode", "url", "durationMs", "title", "subtitle"] as const) if (x.splash[k] !== y.splash[k]) n++;
  return n;
}

export default function AppearanceTab({ active = true }: { active?: boolean }) {
  const { me, reload } = useApp();
  const [s, setS] = useState<Site | null>(() =>
    me?.site
      ? {
          siteName: me.site.siteName,
          theme: { ...me.site.theme },
          splash: { ...me.site.splash },
          guestBrowse: me.site.guestBrowse,
        }
      : null,
  );
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  // 已保存的基线:保存条据此自动检测改动(与权限管理页一致)
  const [base, setBase] = useState<Site | null>(() => (s ? norm(s) : null));
  const saved = useRef<ThemeSetting | null>(me?.site ? { ...me.site.theme } : null);
  const file = useRef<HTMLInputElement>(null);
  const [iconKey, setIconKey] = useState(0);

  useEffect(() => {
    if (!s && me?.site) {
      const init: Site = {
        siteName: me.site.siteName,
        theme: { ...me.site.theme },
        splash: { ...me.site.splash },
        guestBrowse: me.site.guestBrowse,
      };
      saved.current = init.theme;
      setS(init);
      setBase(norm(init));
    }
  }, [me?.site, s]);

  useEffect(() => {
    api<Site>("/settings").then((r) => {
      setS(r);
      setBase(norm(r));
      saved.current = r.theme;
    });
    // 卸载时恢复到已保存的主题(未保存的预览不保留)
    return () => {
      if (saved.current) applyTheme(saved.current);
    };
  }, []);

  // Keep-Alive 切换离开本页时,恢复已保存的主题(未保存的预览不保留)
  useEffect(() => {
    if (!active && saved.current) {
      applyTheme(saved.current);
      setS((prev) => (prev && saved.current ? { ...prev, theme: { ...saved.current } } : prev));
    }
  }, [active]);

  const changes = useMemo(() => (s && base ? countChanges(s, base) : 0), [s, base]);

  if (!s) return <p className="muted text-sm">加载中…</p>;

  const setTheme = (patch: Partial<ThemeSetting>) => {
    const theme = { ...s.theme, ...patch };
    setS({ ...s, theme });
    applyTheme(theme);
  };

  async function save() {
    if (!s) return;
    setBusy(true);
    setMsg("");
    setErr("");
    try {
      const r = await api<Site>("/settings", { method: "PUT", json: { siteName: s.siteName, theme: s.theme, splash: s.splash, guestBrowse: s.guestBrowse } });
      saved.current = r.theme;
      setBase(norm(r));
      await reload();
      setMsg("✓ 已保存");
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  /** 放弃未保存的修改:回到已保存的基线,并恢复主题预览 */
  function discard() {
    if (!base) return;
    const b: Site = { ...base, theme: { ...base.theme }, splash: { ...base.splash } };
    setS(b);
    applyTheme(b.theme);
    setMsg("");
    setErr("");
  }

  async function uploadIcon(f: File) {
    const fd = new FormData();
    fd.append("icon", f);
    try {
      const res = await fetch("/api/v1/settings/icon", { method: "POST", body: fd });
      const j = await res.json();
      if (!j.ok) throw new Error(j.error?.message);
      await reload();
      setIconKey((k) => k + 1);
      setMsg("✓ 图标已更新(浏览器标签页图标可能需要刷新)");
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  const swatch = (c: string) => <span className="inline-block h-4 w-4 rounded-full border border-line" style={{ background: c }} />;
  return (
    <div className="space-y-4">
      <SetCard title="站点" desc="站点名称显示在顶栏、浏览器标签页与 PWA 应用名;图标用于顶栏 Logo 与 favicon。">
        <SetRow label="站点名称" desc="同时作为 PWA(添加到主屏幕)的应用名:保存后清单立即更新;已安装的应用由系统在下次启动 / 定期检查时刷新名称,iOS 需重新添加到主屏幕。">
          <input className="field !w-64 max-w-full" value={s.siteName} maxLength={60} onChange={(e) => setS({ ...s, siteName: e.target.value })} />
        </SetRow>
        <SetRow label="站点图标" desc="支持 PNG / JPG / WebP / SVG,最大 2MB;浏览器标签页图标可能需要刷新后才变化。">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img key={iconKey} src={`${me?.site.iconUrl ?? "/api/v1/branding/icon"}&r=${iconKey}`} alt="图标" className="h-11 w-11 rounded-xl border border-line" />
          <button className="btn" onClick={() => file.current?.click()}>上传图标</button>
          <button className="btn" onClick={async () => { await api("/settings/icon", { method: "DELETE" }); await reload(); setIconKey((k) => k + 1); }}>恢复默认</button>
          <input ref={file} type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml" hidden onChange={(e) => e.target.files?.[0] && uploadIcon(e.target.files[0])} />
        </SetRow>
        <SetRow label="允许游客浏览公开相册" desc="关闭后游客必须登录才能看到任何内容。">
          <Switch checked={s.guestBrowse} onChange={(v) => setS({ ...s, guestBrowse: v })} label="允许游客浏览公开相册" />
        </SetRow>
      </SetCard>

      <SetCard title="主题配色" desc="修改会立即预览,点击底部「保存设置」后对所有访问者生效。">
        <div className="grid grid-cols-2 gap-3 pt-2 sm:grid-cols-3 lg:grid-cols-6">
          {Object.entries(PRESETS).map(([id, p]) => {
            const on = s.theme.preset === id;
            return (
              <button
                key={id}
                onClick={() => setTheme({ preset: id, accent: "", background: "" })}
                aria-pressed={on}
                className="tile overflow-hidden rounded-xl border text-left"
                style={{ borderColor: on ? "var(--accent)" : "var(--border)", outline: on ? "2px solid var(--accent)" : "none" }}
              >
                <div className="flex h-12">
                  <div className="flex-1" style={{ background: p.light.bg }} />
                  <div className="flex-1" style={{ background: p.light.accent }} />
                  <div className="flex-1" style={{ background: p.dark.bg }} />
                  <div className="flex-1" style={{ background: p.dark.accent }} />
                </div>
                <div className="flex items-center gap-1 px-2 py-1.5 text-xs">
                  <span className="min-w-0 flex-1 truncate">{p.label}{id === "claude" && " (默认)"}</span>
                  {on && <span style={{ color: "var(--accent)" }}>✓</span>}
                </div>
              </button>
            );
          })}
        </div>
        <SetRow label="明暗模式" desc="跟随系统会随操作系统的深浅色自动切换。">
          <Segmented label="明暗模式" value={s.theme.mode} options={[["auto", "跟随系统"], ["light", "浅色"], ["dark", "深色"]] as const} onChange={(v) => setTheme({ mode: v })} />
        </SetRow>
        <SetRow label="自定义主色" desc="覆盖预设里的强调色(按钮、选中态、链接)。">
          {swatch(s.theme.accent || PRESETS[s.theme.preset]?.light.accent || "#d97757")}
          <input type="color" aria-label="自定义主色" value={s.theme.accent || PRESETS[s.theme.preset]?.light.accent || "#d97757"} onChange={(e) => setTheme({ accent: e.target.value })} />
          {s.theme.accent && <button className="btn !py-0.5 text-xs" onClick={() => setTheme({ accent: "" })}>清除</button>}
        </SetRow>
        <SetRow label="自定义背景" desc="覆盖预设里的页面底色。">
          {swatch(s.theme.background || PRESETS[s.theme.preset]?.light.bg || "#f0eee6")}
          <input type="color" aria-label="自定义背景" value={s.theme.background || PRESETS[s.theme.preset]?.light.bg || "#f0eee6"} onChange={(e) => setTheme({ background: e.target.value })} />
          {s.theme.background && <button className="btn !py-0.5 text-xs" onClick={() => setTheme({ background: "" })}>清除</button>}
        </SetRow>
      </SetCard>

      <PerfSettingsCard />

      <SetCard
        title="启动页"
        desc="每个浏览器标签页会话只显示一次,访客可点「跳过」或按 Esc / 空格关闭。"
        right={<Switch checked={s.splash.enabled} onChange={(v) => setS({ ...s, splash: { ...s.splash, enabled: v } })} label="启用启动页" />}
      >
        <div className={`grid gap-3 pt-2 sm:grid-cols-2 ${s.splash.enabled ? "" : "pointer-events-none opacity-50"}`} aria-disabled={!s.splash.enabled}>
          <label className="text-sm">
            <span className="muted mb-1 block text-xs">样式</span>
            <select className="field" value={s.splash.mode} onChange={(e) => setS({ ...s, splash: { ...s.splash, mode: e.target.value as "builtin" | "url" } })}>
              <option value="builtin">内置:星轨流光粒子 + 3D 光学星环 + 可替换逐字立体文字</option>
              <option value="url">自定义 https 链接(图片 / 视频 / 网页)</option>
            </select>
          </label>
          <label className="text-sm">
            <span className="muted mb-1 block text-xs">显示时长(毫秒)</span>
            <input className="field" type="number" min={800} max={20000} step={200} value={s.splash.durationMs} onChange={(e) => setS({ ...s, splash: { ...s.splash, durationMs: Number(e.target.value) } })} />
          </label>
          {s.splash.mode === "builtin" ? (
            <>
              <label className="text-sm">
                <span className="muted mb-1 block text-xs">3D 主标题文字(可自由替换中英文 / 符号,自动适配字号与逐字动效)</span>
                <input className="field" maxLength={40} placeholder="PicGalleryServer" value={s.splash.title} onChange={(e) => setS({ ...s, splash: { ...s.splash, title: e.target.value } })} />
              </label>
              <label className="text-sm">
                <span className="muted mb-1 block text-xs">副标题 / 标语(留空则隐藏)</span>
                <input className="field" maxLength={60} placeholder="LIGHT & MEMORY · 视觉典藏画廊" value={s.splash.subtitle ?? ""} onChange={(e) => setS({ ...s, splash: { ...s.splash, subtitle: e.target.value } })} />
              </label>
              <div className="flex flex-wrap items-center gap-1.5 text-xs sm:col-span-2">
                <span className="muted">快捷文案预设:</span>
                {SPLASH_TEXT_PRESETS.map((p) => (
                  <button key={p.label} type="button" className="btn !px-2.5 !py-1 text-xs" onClick={() => setS({ ...s, splash: { ...s.splash, title: p.title, subtitle: p.subtitle } })}>
                    {p.label}
                  </button>
                ))}
              </div>
            </>
          ) : (
            <label className="text-sm sm:col-span-2">
              <span className="muted mb-1 block text-xs">启动页链接(必须 https://;.png/.jpg/.gif/.webp 作图片,.mp4/.webm 作视频,其它按网页嵌入)</span>
              <input className="field" placeholder="https://example.com/splash.mp4" value={s.splash.url} onChange={(e) => setS({ ...s, splash: { ...s.splash, url: e.target.value } })} />
            </label>
          )}
        </div>
        <div className="pt-3">
          <button className="btn" onClick={() => { try { sessionStorage.removeItem("pgs-splash"); } catch {} location.reload(); }}>
            <Icon name="play" size={12} /> 保存后点此重新预览
          </button>
        </div>
      </SetCard>

      <SaveBar onSave={save} busy={busy} msg={msg} err={err} dirty={changes} onDiscard={discard} />
    </div>
  );
}
