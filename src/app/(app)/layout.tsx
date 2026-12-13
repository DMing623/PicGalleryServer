// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import type { ReactNode } from "react";
import { Suspense } from "react";
import GatePage from "@/components/gate/GatePage";
import Shell from "@/components/Shell";
import { gateInfo } from "@/server/gate";
import { pageAccess } from "@/server/page-access";

export const dynamic = "force-dynamic";

/**
 * 应用主布局。游客没有通行证时(入口门禁,见 server/gate.ts)渲染入口页而不是图库外壳:
 * 此处不会输出任何图库数据,URL 保持不变(删减后缀同样落在入口页)。
 */
export default async function AppLayout({ children }: { children: ReactNode }) {
  const { blocked } = await pageAccess();
  if (blocked) {
    const info = await gateInfo();
    return <GatePage info={{ level: info.level, levelName: info.levelName, passHours: info.passHours, games: info.games }} />;
  }
  return (
    <Suspense fallback={null}>
      <Shell>{children}</Shell>
    </Suspense>
  );
}
