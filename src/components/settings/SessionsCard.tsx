"use client";
// SPDX-License-Identifier: MIT

import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/api";
import { dateTime } from "@/lib/format";
import { SetCard, SetRow } from "./ui";

interface Session { id: string; ua: string; ip: string; createdAt: string; lastSeenAt: string; current: boolean }

/** 登录设备列表(S6):可单独踢掉某台设备 */
export default function SessionsCard() {
  const [list, setList] = useState<Session[]>([]);
  const [err, setErr] = useState("");
  const load = useCallback(() => api<{ sessions: Session[] }>("/auth/sessions").then((r) => setList(r.sessions)).catch((e) => setErr(e.message)), []);
  useEffect(() => void load(), [load]);
  return (
    <SetCard title="登录设备" desc="当前账户的登录会话;踢下线后该设备需要重新登录。">
      {list.map((s) => (
        <SetRow key={s.id} label={`${s.current ? "✓ 本机 · " : ""}${s.ua.slice(0, 80) || "未知设备"}`} desc={`${s.ip.startsWith("noip:") ? "IP 未知" : s.ip} · 登录于 ${dateTime(s.createdAt)} · 最后使用 ${dateTime(s.lastSeenAt)}`}>
          {!s.current && (
            <button type="button" className="btn btn-danger" onClick={async () => { await api(`/auth/sessions/${s.id}`, { method: "DELETE" }).catch((e) => setErr(e.message)); await load(); }}>踢下线</button>
          )}
        </SetRow>
      ))}
      {err && <p className="text-sm text-red-600">{err}</p>}
    </SetCard>
  );
}
