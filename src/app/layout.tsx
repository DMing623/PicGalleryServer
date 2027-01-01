// SPDX-License-Identifier: MIT
import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { AppProvider } from "@/components/AppProvider";
import DevI18n from "@/components/DevI18n";
import { DialogProvider } from "@/components/DialogProvider";
import Disclaimer, { DISCLAIMER_BOOT_SCRIPT } from "@/components/Disclaimer";
import { PwaRegister } from "@/components/Pwa";
import Splash from "@/components/Splash";
import { PERF_BOOT_SCRIPT } from "@/lib/perf-boot";
import { themeBarColors, themeCss } from "@/lib/theme";
import { iconTag } from "@/server/default-icon";
import { DEFAULT_SITE, getSite } from "@/server/settings";
import { ensureReady } from "@/server/ready";
import { pageAccess } from "@/server/page-access";
import "./globals.css";

export const dynamic = "force-dynamic";

async function site() {
  try {
    await ensureReady();
    return await getSite();
  } catch {
    return DEFAULT_SITE;
  }
}

export async function generateMetadata(): Promise<Metadata> {
  const s = await site();
  const v = iconTag(s.iconVersion);
  const icon = `/api/v1/branding/icon?v=${v}`;
  return {
    title: s.siteName,
    description: "自托管图片与视频相册服务",
    applicationName: s.siteName,
    manifest: "/manifest.webmanifest",
    icons: { icon, shortcut: icon, apple: `/pwa-icon/180.png?v=${v}` },
    appleWebApp: { capable: true, title: s.siteName, statusBarStyle: "black-translucent" },
    formatDetection: { telephone: false },
  };
}

export async function generateViewport(): Promise<Viewport> {
  // theme-color 由根布局的 <meta id="pgs-tc-*"> 输出(设置页可实时修改其 content,刘海/状态栏随主题变化)
  return { width: "device-width", initialScale: 1, viewportFit: "cover" };
}

export default async function RootLayout({ children }: { children: ReactNode }) {
  const s = await site();
  const { blocked } = await pageAccess();
  const bar = themeBarColors(s.theme);
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        <meta id="pgs-tc-light" name="theme-color" content={bar.light} media="(prefers-color-scheme: light)" />
        <meta id="pgs-tc-dark" name="theme-color" content={bar.dark} media="(prefers-color-scheme: dark)" />
        <style id="pgs-theme" dangerouslySetInnerHTML={{ __html: themeCss(s.theme) }} />
        {/* 设备性能分级(低配手机 / 小窗自动进入省电档,页面隐藏时暂停动画):首屏前同步执行,避免先按完整效果绘制再降级 */}
        <script dangerouslySetInnerHTML={{ __html: PERF_BOOT_SCRIPT }} />
        {/* 已同意过免责声明的访客:首屏前就标记,避免弹窗闪现 */}
        <script dangerouslySetInnerHTML={{ __html: DISCLAIMER_BOOT_SCRIPT }} />
      </head>
      <body>
        <AppProvider>
          <DialogProvider>
            <Splash conf={s.splash} active={!blocked} />
            {children}
            <Disclaimer active={!blocked} />
            <PwaRegister />
            {process.env.NODE_ENV !== "production" && <DevI18n />}
          </DialogProvider>
        </AppProvider>
      </body>
    </html>
  );
}
