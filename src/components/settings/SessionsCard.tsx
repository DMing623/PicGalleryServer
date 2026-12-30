"use client";
// SPDX-License-Identifier: MIT

import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/api";
import { dateTime } from "@/lib/format";
import { uaLabel } from "@/lib/ua";
import { useDialog } from "../DialogProvider";
import { SetCard, SetRow } from "./ui";

interface Device { recent?: boolean; id: string; name: string; ua: string; firstIp: string; lastIp: string; createdAt: string; lastSeenAt: string; current: boolean; sessions: number; removable: boolean }

const ipText = (ip: string) => (!ip || ip.startsWith("noip:") ? "IP 未知" : ip);
const WEEK = 7 * 86400_000;

/** 登录设备:按服务端设备令牌区分(换网络 / VPN 不会变成新设备),可重命名、移除 */
export default function SessionsCard({ active = true }: { active?: boolean }) {
  const dlg = useDialog();
  const [list, setList] = useState<Device[] | null>(null);
  const [err, setErr] = useState("");
  const load = useCallback(
    () => api<{ devices: Device[] }>("/auth/devices").then((r) => { setList(r.devices.map((d) => ({ ...d, recent: Date.now() - new Date(d.createdAt).getTime() < WEEK }))); setErr(""); }).catch((e) => setErr(e.message)),
    [],
  );
  useEffect(() => {
    if (active) void load();
  }, [active, load]);

  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const rename = async (d: Device) => {
    const name = await dlg.prompt({ title: "给设备起个名字", defaultValue: d.name || uaLabel(d.ua), placeholder: "如:我的手机", validate: (v) => (v.length > 60 ? "最多 60 个字符" : v ? null : "请输入名称") });
    if (name) await act(() => api(`/auth/devices/${d.id}`, { method: "PATCH", json: { name } }));
  };
  const remove = async (d: Device) => {
    const ok = await dlg.confirm({ title: "移除该设备?", message: `「${d.name || uaLabel(d.ua)}」会立即退出登录,下次登录按新设备告警。\n如果不是你本人的设备,请同时修改密码。`, confirmText: "移除", danger: true });
    if (ok) await act(() => api(`/auth/devices/${d.id}`, { method: "DELETE" }));
  };

  return (
    <SetCard title="登录设备" desc="按服务端签发的设备令牌识别,切换网络或 VPN 节点仍是同一台设备。陌生设备登录时,会向原有设备发出告警横幅。清除浏览器 Cookie 或使用无痕窗口会被视为新设备。">
      {list?.map((d) => (
        <SetRow
          key={d.id}
          label={
            <span className="flex flex-wrap items-center gap-1.5">
              <span className="min-w-0 [overflow-wrap:anywhere]">{d.name || uaLabel(d.ua)}</span>
              {d.current && <span className="chip !py-0 text-[10px]">本机</span>}
              {!d.current && d.removable && d.recent && <span className="chip !py-0 text-[10px] text-red-600">近期新增</span>}
              <span className="muted text-[11px] font-normal">#{d.id.slice(0, 6)}</span>
            </span>
          }
          desc={
            <>
              {d.name ? `${uaLabel(d.ua)} · ` : ""}首次 {dateTime(d.createdAt)}({ipText(d.firstIp)})
              <br />
              最近 {dateTime(d.lastSeenAt)}({ipText(d.lastIp)}) · {d.sessions ? `${d.sessions} 个登录中的会话` : "未在登录状态"}
            </>
          }
        >
          <button type="button" className="btn" onClick={() => void rename(d)}>重命名</button>
          {d.removable && <button type="button" className="btn btn-danger" onClick={() => void remove(d)}>移除</button>}
        </SetRow>
      ))}
      {!list && !err && <p className="muted py-3 text-sm">加载中…</p>}
      {list && !list.length && <p className="muted py-3 text-sm">暂无记录,重新登录后会登记本机。</p>}
      {err && <p className="text-sm text-red-600">{err}</p>}
    </SetCard>
  );
}
