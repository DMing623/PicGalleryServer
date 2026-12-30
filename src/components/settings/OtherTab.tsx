"use client";
// SPDX-License-Identifier: MIT

import { useState } from "react";
import { navigateApp, useApp } from "../AppProvider";
import SessionsCard from "./SessionsCard";
import { SetCard, SetRow } from "./ui";

/** 设置 → 其他:放不属于前几组的附加工具入口 */
export default function OtherTab() {
  const { can, me } = useApp();
  const [notify, setNotify] = useState(() => (typeof window === "undefined" ? "summary" : localStorage.getItem("pgs-notify") ?? "summary"));
  return (
    <div className="space-y-3">
      {me?.user && <SessionsCard />}
      {me?.user && (
        <SetCard title="通知偏好" desc="本设备发起的直链后台下载,完成后如何通知。失败详情始终可在任务托盘查看。">
          <SetRow label="直链下载完成通知">
            <select className="field" value={notify} onChange={(e) => { setNotify(e.target.value); localStorage.setItem("pgs-notify", e.target.value); }}>
              <option value="summary">成功与失败各汇总一张</option>
              <option value="errors">成功静默,仅失败通知</option>
              <option value="none">全部静默</option>
            </select>
          </SetRow>
        </SetCard>
      )}
      <SetCard title="AI 生图" desc="对接 OpenAI 兼容接口,在服务端执行文生图 / 图生图与批量任务,结果直接存入图库。">
        <SetRow label="生图工作台" desc="配置接口地址与 API Key、选择模型、管理批量任务">
          <button type="button" className="btn btn-primary" onClick={() => navigateApp("/studio")}>打开 →</button>
        </SetRow>
      </SetCard>
      {can("imagegen") && (
        <SetCard title="Prompt 记录" desc="手动记录生图提示词:标签、分支、导入导出,每个账户各自独立。">
          <SetRow label="提示词库" desc="整理常用提示词,一键复制或带到生图工作台">
            <button type="button" className="btn btn-primary" onClick={() => navigateApp("/prompts")}>打开 →</button>
          </SetRow>
        </SetCard>
      )}
    </div>
  );
}
