"use client";
// SPDX-License-Identifier: MIT

import Link from "next/link";
import { useEffect, useState } from "react";
import { useApp } from "../AppProvider";
import { AlbumManager, BlocklistTab, KeysTab, UsersTab } from "./AdminTabs";
import AboutTab from "./AboutTab";
import AppearanceTab from "./AppearanceTab";
import GateTab from "./GateTab";
import NoticeTab from "./NoticeTab";
import OtherTab from "./OtherTab";
import PermissionsTab from "./PermissionsTab";
import ShareTab from "./ShareTab";
import SystemTab from "./SystemTab";
import { SetIcon, type IconName } from "./ui";

interface TabDef {
  id: string;
  label: string;
  icon: IconName;
  title: string;
  desc: string;
  group: string;
  ok: boolean;
}

/** 导航分组顺序(桌面端左侧栏按此分组显示小标题) */
const GROUPS = ["个性化", "内容管理", "访问与安全", "系统", "其他"] as const;

export default function SettingsView({ active: pageActive = true }: { active?: boolean }) {
  const { me, loading, can } = useApp();
  const all: TabDef[] = [
    { id: "appearance", label: "外观与启动页", icon: "appearance", title: "外观与启动页", desc: "站点名称与图标、主题配色、明暗模式,以及每次打开站点时的启动动画。", group: "个性化", ok: can("settings") },
    { id: "gate", label: "入口", icon: "gate", title: "入口门禁", desc: "游客进入公开图库前的小游戏 / 星座暗号验证,以及通行证管理。", group: "个性化", ok: can("settings") },
    { id: "albums", label: "相册管理", icon: "albums", title: "相册管理", desc: "创建、挂载、整理相册,调整可见性与只读属性。", group: "内容管理", ok: can("album.manage") },
    { id: "share", label: "分享", icon: "share", title: "分享", desc: "查看打包分享与在线分享链接的进度、有效期,可续期或撤销。", group: "内容管理", ok: can("share") },
    { id: "notices", label: "通知发布", icon: "notices", title: "通知发布", desc: "向所有访问者发布站点通知(支持 Markdown)。", group: "内容管理", ok: can("notice.publish") },
    { id: "blocklist", label: "删除黑名单", icon: "blocklist", title: "删除黑名单", desc: "被「排除」的文件不会再被扫描入库;在这里可以恢复或彻底删除。", group: "内容管理", ok: can("media.delete") },
    { id: "keys", label: "原文件下载密钥", icon: "keys", title: "原文件下载密钥", desc: "持有密钥才能下载原图 / 原视频;全局密钥只在创建时显示一次。", group: "访问与安全", ok: can("keys") },
    { id: "users", label: "用户管理", icon: "users", title: "用户管理", desc: "添加账户、分配称号、禁用或重置密码。", group: "访问与安全", ok: can("users") },
    { id: "perms", label: "权限管理", icon: "perms", title: "权限管理", desc: "逐项决定每个功能由哪些称号拥有。", group: "访问与安全", ok: can("perms") },
    { id: "system", label: "系统状态", icon: "system", title: "系统状态", desc: "运行指标、队列、缓存与安全事件,以及站点时区。", group: "系统", ok: can("status") },
    { id: "other", label: "其他", icon: "other", title: "其他", desc: "附加工具:AI 生图、Prompt 记录。", group: "其他", ok: can("settings") || can("imagegen") },
    { id: "about", label: "关于", icon: "about", title: "关于", desc: "项目地址与版本,以及高清预览水印的开关与自定义内容。", group: "其他", ok: can("settings") },
  ];
  const tabs = all.filter((t) => t.ok);
  const [tab, setTab] = useState<string>("");
  const active = tabs.find((t) => t.id === tab)?.id ?? tabs[0]?.id ?? "";
  const cur = tabs.find((t) => t.id === active);
  const [visited, setVisited] = useState<Record<string, boolean>>({});

  // 地址栏 #标签:刷新 / 分享链接后停留在同一分区
  useEffect(() => {
    const h = decodeURIComponent(location.hash.replace(/^#/, ""));
    if (h) setTab(h);
  }, []);

  useEffect(() => {
    if (active) {
      setVisited((prev) => (prev[active] ? prev : { ...prev, [active]: true }));
    }
  }, [active]);

  function pick(id: string) {
    setVisited((prev) => (prev[id] ? prev : { ...prev, [id]: true }));
    setTab(id);
    try {
      history.replaceState(null, "", `#${id}`);
    } catch {
      /* 忽略 */
    }
    if (window.scrollY > 0) window.scrollTo({ top: 0 });
  }

  if (loading) return <p className="muted py-10 text-center text-sm">加载中…</p>;
  if (!me?.user || !tabs.length) {
    return (
      <div className="panel mx-auto mt-10 max-w-md rounded-3xl p-10 text-center">
        <p className="font-medium">需要管理员权限</p>
        <Link href="/login" prefetch className="btn btn-primary mt-4">去登录</Link>
      </div>
    );
  }

  return (
    <div className="mx-auto min-w-0 max-w-6xl px-3 md:grid md:grid-cols-[232px_minmax(0,1fr)] md:items-start md:gap-7">
      {/* 桌面端:左侧分组导航(吸附在搜索栏下方,内容长时仍在视野内) */}
      <aside className="hidden md:block md:self-stretch">
        <nav className="set-nav" aria-label="设置分类">
          {GROUPS.map((g) => {
            const items = tabs.filter((t) => t.group === g);
            if (!items.length) return null;
            return (
              <div key={g} className="set-nav-group">
                <div className="set-nav-title">{g}</div>
                {items.map((t) => (
                  <button key={t.id} type="button" className="set-nav-item" data-on={active === t.id ? "1" : "0"} aria-current={active === t.id ? "page" : undefined} onClick={() => pick(t.id)}>
                    <SetIcon name={t.icon} />
                    <span className="min-w-0 flex-1 truncate text-left">{t.label}</span>
                  </button>
                ))}
              </div>
            );
          })}
        </nav>
      </aside>

      <div className="min-w-0">
        {/* 窄屏:顶部常驻的横向标签栏(吸附在搜索栏正下方)。只在 click(完整点按)时切换,手指按在标签上横向滑动不会误触发 */}
        <div className="subbar subbar-tabs glass md:hidden" role="tablist" aria-label="设置分类">
          {tabs.map((t) => (
            <button key={t.id} role="tab" aria-selected={active === t.id} className="set-tab" data-on={active === t.id ? "1" : "0"} onClick={() => pick(t.id)}>
              <SetIcon name={t.icon} size={15} />
              {t.label}
            </button>
          ))}
        </div>

        {cur && (
          <header className="set-pagehead">
            <span className="set-pagehead-icon">
              <SetIcon name={cur.icon} size={22} />
            </span>
            <div className="min-w-0">
              <h1 className="set-pagehead-title">{cur.title}</h1>
              <p className="set-pagehead-desc">{cur.desc}</p>
            </div>
          </header>
        )}

      <div className="set-main min-w-0">
        {(active === "appearance" || visited.appearance) && (
          <div hidden={active !== "appearance"} className="min-w-0">
            <AppearanceTab active={pageActive && active === "appearance"} />
          </div>
        )}
        {(active === "gate" || visited.gate) && (
          <div hidden={active !== "gate"} className="min-w-0">
            <GateTab active={pageActive && active === "gate"} />
          </div>
        )}
        {(active === "albums" || visited.albums) && (
          <div hidden={active !== "albums"} className="min-w-0">
            <AlbumManager active={pageActive && active === "albums"} />
          </div>
        )}
        {(active === "share" || visited.share) && (
          <div hidden={active !== "share"} className="min-w-0">
            <ShareTab active={pageActive && active === "share"} />
          </div>
        )}
        {(active === "notices" || visited.notices) && (
          <div hidden={active !== "notices"} className="min-w-0">
            <NoticeTab />
          </div>
        )}
        {(active === "blocklist" || visited.blocklist) && (
          <div hidden={active !== "blocklist"} className="min-w-0">
            <BlocklistTab active={pageActive && active === "blocklist"} />
          </div>
        )}
        {(active === "keys" || visited.keys) && (
          <div hidden={active !== "keys"} className="min-w-0">
            <KeysTab />
          </div>
        )}
        {(active === "users" || visited.users) && (
          <div hidden={active !== "users"} className="min-w-0">
            <UsersTab />
          </div>
        )}
        {(active === "perms" || visited.perms) && (
          <div hidden={active !== "perms"} className="min-w-0">
            <PermissionsTab />
          </div>
        )}
        {(active === "other" || visited.other) && (
          <div hidden={active !== "other"} className="min-w-0">
            <OtherTab />
          </div>
        )}
        {(active === "about" || visited.about) && (
          <div hidden={active !== "about"} className="min-w-0">
            <AboutTab />
          </div>
        )}
        {(active === "system" || visited.system) && (
          <div hidden={active !== "system"} className="min-w-0">
            <SystemTab active={pageActive && active === "system"} />
          </div>
        )}
      </div>
      </div>
    </div>
  );
}
