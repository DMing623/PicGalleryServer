// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import type { Metadata } from "next";
import ShareView from "@/components/ShareView";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "在线分享",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/** 在线分享页 /v/<token>:不经过入口门禁(令牌即授权),也不含 Shell,页面里没有任何通往上级相册 / 公开图库的链接 */
export default async function SharePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return <ShareView token={token} />;
}
