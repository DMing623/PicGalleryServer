"use client";
// SPDX-License-Identifier: MIT

import { useEffect, useState } from "react";
import { useAppLocation } from "./AppProvider";
import { LazySimilarDialog } from "./lazy";
import { readSimilar, writeSimilar, type SimilarSession } from "./similar/state";

/**
 * 「找相似」弹窗宿主(挂在 Shell,所有页面共用):状态来自 sessionStorage,所以刷新页面、切换图库 / 相册页都不会丢,
 * 只有手动点 ✕ 才关闭。弹窗代码按需加载,没有会话时这里只是一个空组件。生图页不显示(图生图跳转后不遮挡工作台)。
 */
export default function SimilarHost() {
  const [s, setS] = useState<SimilarSession | null>(null);
  const { pathname } = useAppLocation();
  useEffect(() => {
    setS(readSimilar());
    const h = () => setS(readSimilar());
    window.addEventListener("pgs:similar", h);
    return () => window.removeEventListener("pgs:similar", h);
  }, []);
  if (!s || pathname === "/studio") return null;
  return <LazySimilarDialog session={s} onPage={(page) => writeSimilar({ ...s, page })} onClose={() => writeSimilar(null)} />;
}
