"use client";
// SPDX-License-Identifier: MIT

import { Icon } from "./Icon";
import { getPerfPref, setPerfPref, usePerfTier, type PerfPref } from "@/lib/perf-tier";
import { Segmented, SetCard, SetRow } from "./settings/ui";

const WHY: Record<string, string> = {
  manual: "手动选择",
  saveData: "浏览器开启了「省流量」",
  network: "网络带宽较低(下行 ≤ 0.7 Mbps 或延迟 ≥ 270 ms,低于 4G 档)",
  memory: "设备内存 ≤ 4GB",
  cpu: "CPU 核心数 ≤ 4",
  "reduced-motion": "系统开启了「减少动态效果」",
  "mini-window": "窗口很小(浏览器小窗 / 悬浮窗)",
  probe: "启动时检测到明显卡顿",
};
const NAME: Record<PerfPref, string> = { auto: "自动", lite: "省电", full: "完整" };

function toast(msg: string) {
  window.dispatchEvent(new CustomEvent("pgs:favtoast", { detail: msg }));
}

/** 底栏小按钮:点按在 自动 → 省电 → 完整 之间循环(仅影响本机浏览器) */
export function PerfDockButton() {
  const { tier, pref } = usePerfTier();
  const next: PerfPref = pref === "auto" ? "lite" : pref === "lite" ? "full" : "auto";
  return (
    <button
      className={`dbtn ${tier === "lite" ? "on" : ""}`}
      title={`显示效果:${NAME[pref]}(当前${tier === "lite" ? "省电" : "完整"}档)— 点击切换为「${NAME[next]}」`}
      aria-label={`显示效果 ${NAME[pref]},点击切换为 ${NAME[next]}`}
      onClick={() => {
        setPerfPref(next);
        toast(`显示效果:${NAME[next]}${next === "auto" ? "(按设备自动判断)" : next === "lite" ? "(关闭毛玻璃与动画,更省电更流畅)" : "(毛玻璃与动效全开)"}`);
      }}
    >
      <Icon name={tier === "lite" ? "bolt" : "sparkle"} />
    </button>
  );
}

/** 设置 → 外观里的详细开关 */
export function PerfSettingsCard() {
  const { tier, why, pref } = usePerfTier();
  return (
    <SetCard
      title="显示性能(仅本机)"
      desc="省电档会关闭毛玻璃模糊、无限动画与 3D 启动页,减少内存与 CPU 占用,适合旧手机、浏览器小窗与悬浮窗;图片、功能与数据完全不变。该选项只保存在当前浏览器里。"
    >
      <SetRow label="显示效果" desc={`当前生效:${tier === "lite" ? "省电" : "完整"}档${why ? `(${WHY[why] ?? why})` : ""}`}>
        <Segmented
          label="显示效果"
          value={getPerfPref() === pref ? pref : "auto"}
          options={[["auto", "自动"], ["lite", "省电"], ["full", "完整"]] as const}
          onChange={(v) => setPerfPref(v)}
        />
      </SetRow>
    </SetCard>
  );
}
