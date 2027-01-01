"use client";
// SPDX-License-Identifier: MIT

import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "@/lib/api";
import { useApp } from "../AppProvider";
import { AlbumManager, BlocklistTab, KeysTab, UsersTab } from "./AdminTabs";
import AboutTab from "./AboutTab";
import AppearanceTab from "./AppearanceTab";
import GateTab from "./GateTab";
import NoticeTab from "./NoticeTab";
import OtherTab from "./OtherTab";
import PermissionsTab from "./PermissionsTab";
import PrefsTab from "./PrefsTab";
import ShareTab from "./ShareTab";
import SystemTab from "./SystemTab";
import { SetIcon, type IconName } from "./ui";

interface SecDef {
  id: string;
  label: string;
  desc: string;
  ok: boolean;
  node: (on: boolean) => ReactNode;
}

interface GroupDef {
  id: string;
  label: string;
  icon: IconName;
  title: string;
  desc: string;
  nav: string;
  secs: SecDef[];
}

/** 左侧导航的分组小标题顺序 */
const NAV_GROUPS = ["管理", "系统", "更多"] as const;

/** 旧版地址栏 #标签 → 新版 分类/小节(书签与旧链接继续有效) */
const LEGACY: Record<string, string> = {
  appearance: "site/appearance", gate: "site/gate", keys: "site/keys", users: "site/users", perms: "site/perms",
  share: "albums/share", blocklist: "albums/blocklist",
};

export default function SettingsView({ active: pageActive = true }: { active?: boolean }) {
  const { me, loading, can } = useApp();
  const all: GroupDef[] = [
    {
      id: "site", label: "站点管理", icon: "appearance", nav: "管理", title: "站点管理",
      desc: "站点外观、入口门禁、下载密钥、用户与权限,以及登录设备与通知偏好。",
      secs: [
        { id: "appearance", label: "外观与启动页", desc: "站点名称与图标(同时用于 PWA)、主题配色、明暗模式与启动动画。", ok: can("settings"), node: (on) => <AppearanceTab active={on} /> },
        { id: "gate", label: "入口门禁", desc: "游客进入公开图库前的小游戏 / 星座暗号验证,以及通行证管理。", ok: can("settings"), node: (on) => <GateTab active={on} /> },
        { id: "keys", label: "下载密钥", desc: "持有密钥才能下载原图 / 原视频;全局密钥只在创建时显示一次。", ok: can("keys"), node: () => <KeysTab /> },
        { id: "users", label: "用户管理", desc: "添加账户、分配称号、禁用或重置密码。", ok: can("users"), node: () => <UsersTab /> },
        { id: "perms", label: "权限管理", desc: "逐项决定每个功能由哪些称号拥有。", ok: can("perms"), node: () => <PermissionsTab /> },
        { id: "prefs", label: "其他设置", desc: "当前账户的登录设备(新设备告警),以及本机的通知偏好。", ok: !!me?.user, node: (on) => <PrefsTab active={on} /> },
      ],
    },
    {
      id: "albums", label: "相册管理", icon: "albums", nav: "管理", title: "相册管理",
      desc: "创建、挂载、整理相册,管理分享链接与删除黑名单。",
      secs: [
        { id: "albums", label: "相册", desc: "创建、挂载、整理相册,调整可见性与只读属性。", ok: can("album.manage"), node: (on) => <AlbumManager active={on} /> },
        { id: "share", label: "分享", desc: "查看打包分享与在线分享链接的进度、有效期,可续期或撤销。", ok: can("share"), node: (on) => <ShareTab active={on} /> },
        { id: "blocklist", label: "删除黑名单", desc: "被「排除」的文件不会再被扫描入库;在这里可以恢复或彻底删除。", ok: can("media.delete"), node: (on) => <BlocklistTab active={on} /> },
      ],
    },
    {
      id: "notices", label: "通知发布", icon: "notices", nav: "管理", title: "通知发布",
      desc: "向所有访问者发布站点通知(支持 Markdown)。",
      secs: [{ id: "notices", label: "通知发布", desc: "", ok: can("notice.publish"), node: () => <NoticeTab /> }],
    },
    {
      id: "system", label: "系统状态", icon: "system", nav: "系统", title: "系统状态",
      desc: "运行指标、队列、缓存与安全事件,以及站点时区。",
      secs: [{ id: "system", label: "系统状态", desc: "", ok: can("status"), node: (on) => <SystemTab active={on} /> }],
    },
    {
      id: "other", label: "其他", icon: "other", nav: "更多", title: "其他",
      desc: "附加工具:AI 生图、Prompt 记录。",
      secs: [{ id: "other", label: "其他", desc: "", ok: can("imagegen"), node: () => <OtherTab /> }],
    },
    {
      id: "about", label: "关于", icon: "about", nav: "更多", title: "关于",
      desc: "项目地址与版本,以及高清预览水印的开关与自定义内容。",
      secs: [{ id: "about", label: "关于", desc: "", ok: can("settings"), node: () => <AboutTab /> }],
    },
  ];
  const groups = all.map((g) => ({ ...g, secs: g.secs.filter((x) => x.ok) })).filter((g) => g.secs.length);
  const [tab, setTab] = useState<string>("");
  const [subSel, setSubSel] = useState<Record<string, string>>({});
  const active = groups.find((g) => g.id === tab)?.id ?? groups[0]?.id ?? "";
  const cur = groups.find((g) => g.id === active);
  const sub = cur ? (cur.secs.find((x) => x.id === subSel[cur.id])?.id ?? cur.secs[0].id) : "";
  const curSec = cur?.secs.find((x) => x.id === sub);
  const [visited, setVisited] = useState<Record<string, boolean>>({});
  const [hasUpdate, setHasUpdate] = useState(false);
  const subBar = useRef<HTMLDivElement>(null);
  const canSettingsPerm = can("settings");

  // 具备站点设置权限的账户进入设置页时,静默读取(或沿用 30 分钟内的会话缓存)main 镜像版本状态,有新版本则在「关于」上温和提醒
  useEffect(() => {
    const onStatus = (e: Event) => {
      const detail = (e as CustomEvent<{ hasUpdate?: boolean }>).detail;
      if (detail && typeof detail.hasUpdate === "boolean") setHasUpdate(detail.hasUpdate);
    };
    window.addEventListener("pgs:update-status", onStatus);
    if (!pageActive || !canSettingsPerm) return () => window.removeEventListener("pgs:update-status", onStatus);
    let alive = true;
    try {
      const raw = sessionStorage.getItem("pgs-update-check");
      if (raw) {
        const parsed = JSON.parse(raw) as { at?: number; data?: { hasUpdate?: boolean } };
        if (parsed.at && Date.now() - parsed.at < 30 * 60 * 1000 && parsed.data) {
          setHasUpdate(!!parsed.data.hasUpdate);
          return () => {
            alive = false;
            window.removeEventListener("pgs:update-status", onStatus);
          };
        }
      }
    } catch {
      /* 忽略 */
    }
    api<{ hasUpdate: boolean }>("/system/update")
      .then((r) => {
        if (!alive) return;
        setHasUpdate(!!r.hasUpdate);
        try {
          sessionStorage.setItem("pgs-update-check", JSON.stringify({ at: Date.now(), data: r }));
        } catch {
          /* 忽略 */
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      window.removeEventListener("pgs:update-status", onStatus);
    };
  }, [pageActive, canSettingsPerm]);

  // 窄屏下小节较多时,把当前小节横向滚进可见区(只滚动这一条,不带动页面)
  useEffect(() => {
    const bar = subBar.current;
    const el = bar?.querySelector<HTMLElement>('[data-on="1"]');
    if (!pageActive || !bar || !el) return;
    const b = bar.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    if (r.left < b.left) bar.scrollLeft -= b.left - r.left + 3;
    else if (r.right > b.right) bar.scrollLeft += r.right - b.right + 3;
  }, [pageActive, active, sub]);

  // 地址栏 #分类 或 #分类/小节:刷新 / 分享链接后停留在同一分区(兼容旧版单级标签);页面重新显示时也同步一次
  useEffect(() => {
    if (!pageActive) return;
    const apply = () => {
      let h = "";
      try {
        h = decodeURIComponent(location.hash.replace(/^#/, ""));
      } catch {
        /* 非法编码的 hash 忽略 */
      }
      h = LEGACY[h] ?? h;
      if (!h) return;
      const [g, s] = h.split("/");
      setTab(g);
      if (s) setSubSel((prev) => ({ ...prev, [g]: s }));
    };
    apply();
    // 同页 hash 导航(navigateApp("/settings#other"))与浏览器前进 / 后退都要切换分区
    window.addEventListener("hashchange", apply);
    return () => window.removeEventListener("hashchange", apply);
  }, [pageActive]);

  useEffect(() => {
    if (active && sub) {
      const k = `${active}/${sub}`;
      setVisited((prev) => (prev[k] ? prev : { ...prev, [k]: true }));
    }
  }, [active, sub]);

  function pick(id: string, s?: string) {
    const g = groups.find((x) => x.id === id);
    const target = s ?? subSel[id] ?? g?.secs[0].id ?? "";
    setTab(id);
    setSubSel((prev) => ({ ...prev, [id]: target }));
    try {
      history.replaceState(null, "", g && g.secs.length > 1 ? `#${id}/${target}` : `#${id}`);
    } catch {
      /* 忽略 */
    }
    if (window.scrollY > 0) window.scrollTo({ top: 0 });
  }

  if (loading) return <p className="muted py-10 text-center text-sm">加载中…</p>;
  if (!me?.user || !groups.length) {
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
          {NAV_GROUPS.map((n) => {
            const items = groups.filter((g) => g.nav === n);
            if (!items.length) return null;
            return (
              <div key={n} className="set-nav-group">
                <div className="set-nav-title">{n}</div>
                {items.map((t) => (
                  <button key={t.id} type="button" className="set-nav-item" data-on={active === t.id ? "1" : "0"} aria-current={active === t.id ? "page" : undefined} onClick={() => pick(t.id)}>
                    <SetIcon name={t.icon} />
                    <span className="min-w-0 flex-1 truncate text-left">{t.label}</span>
                    {t.id === "about" && hasUpdate && (
                      <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: "var(--accent)" }} title="发现新版本" aria-label="发现新版本" />
                    )}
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
          {groups.map((t) => (
            <button key={t.id} role="tab" aria-selected={active === t.id} className="set-tab" data-on={active === t.id ? "1" : "0"} onClick={() => pick(t.id)}>
              <SetIcon name={t.icon} size={15} />
              {t.label}
              {t.id === "about" && hasUpdate && (
                <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: active === t.id ? "var(--accent-fg)" : "var(--accent)" }} title="发现新版本" />
              )}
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
              <p className="set-pagehead-desc">{curSec?.desc || cur.desc}</p>
            </div>
          </header>
        )}

        {/* 分类内的小节切换(站点管理 / 相册管理 这类合并页) */}
        {cur && cur.secs.length > 1 && (
          <div ref={subBar} className="set-sub" role="tablist" aria-label={`${cur.label}小节`}>
            {cur.secs.map((x) => (
              <button key={x.id} role="tab" aria-selected={sub === x.id} className="set-subtab" data-on={sub === x.id ? "1" : "0"} onClick={() => pick(cur.id, x.id)}>
                {x.label}
              </button>
            ))}
          </div>
        )}

        <div className="set-main min-w-0">
          {groups.flatMap((g) =>
            g.secs.map((x) => {
              const key = `${g.id}/${x.id}`;
              const on = g.id === active && x.id === sub;
              if (!on && !visited[key]) return null;
              return (
                <div key={key} hidden={!on} className="min-w-0">
                  {x.node(pageActive && on)}
                </div>
              );
            }),
          )}
        </div>
      </div>
    </div>
  );
}
