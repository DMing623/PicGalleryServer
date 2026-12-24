"use client";
// SPDX-License-Identifier: MIT

import { navigateApp } from "../AppProvider";
import { SetCard, SetRow } from "./ui";

/** 设置 → 其他:放不属于前几组的附加工具入口 */
export default function OtherTab() {
  return (
    <SetCard title="AI 生图" desc="对接 OpenAI 兼容接口,在服务端执行文生图 / 图生图与批量任务,结果直接存入图库。">
      <SetRow label="生图工作台" desc="配置接口地址与 API Key、选择模型、管理批量任务">
        <button type="button" className="btn btn-primary" onClick={() => navigateApp("/studio")}>打开 →</button>
      </SetRow>
    </SetCard>
  );
}
