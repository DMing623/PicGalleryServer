"use client";
// SPDX-License-Identifier: MIT

import { useState } from "react";
import SessionsCard from "./SessionsCard";
import { SetCard, SetRow } from "./ui";

/** 设置 → 站点管理 → 其他设置:当前账户的登录设备与本机通知偏好(任何已登录账户可见) */
export default function PrefsTab({ active }: { active: boolean }) {
  const [notify, setNotify] = useState(() => (typeof window === "undefined" ? "summary" : localStorage.getItem("pgs-notify") ?? "summary"));
  return (
    <div className="space-y-3">
      <SessionsCard active={active} />
      <SetCard title="通知偏好" desc="本设备发起的直链后台下载,完成后如何通知。失败详情始终可在任务托盘查看。">
        <SetRow label="直链下载完成通知">
          <select className="field" value={notify} onChange={(e) => { setNotify(e.target.value); localStorage.setItem("pgs-notify", e.target.value); }}>
            <option value="summary">成功与失败各汇总一张</option>
            <option value="errors">成功静默,仅失败通知</option>
            <option value="none">全部静默</option>
          </select>
        </SetRow>
      </SetCard>
    </div>
  );
}
