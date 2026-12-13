// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

/** 删掉分享令牌只剩 /v:回到主页(没有通行证的游客会在那里看到入口页) */
export default function ShareRootPage() {
  redirect("/");
}
