// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

/** /v/<token>/任意多余路径:没有这个层级,统一回主页(无通行证的游客会在那里看到入口页) */
export default function ShareExtraPathPage() {
  redirect("/");
}
