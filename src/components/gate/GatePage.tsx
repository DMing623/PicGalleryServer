"use client";
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import type { GameId } from "@/lib/gate-games";
import GameFrame, { type GateGameInfo } from "./GateGames";
import ZodiacScene, { reservedBand, type ZodiacSceneHandle } from "./ZodiacScene";
import "./gate.css";

export interface GatePageInfo {
  level: number;
  levelName: string;
  passHours: number;
  games: GateGameInfo[];
}

/**
 * 入口页(游客门禁):主域名在没有通行证时看到的就是这里。
 * 通过方式:① 在限时内通关任意一个小游戏;② (无任何提示)按特定顺序点击背景里的星座。
 * 成员/管理员点右下「我有许可」去登录页;登录页本身看不到任何图库内容。
 */
export default function GatePage({ info }: { info: GatePageInfo }) {
  const [active, setActive] = useState<GameId>(info.games[0]?.id ?? "g2048");
  const [finale, setFinale] = useState(false);
  const [win, setWin] = useState({ w: 1024, h: 768 });
  const scene = useRef<ZodiacSceneHandle>(null);
  const passed = useRef(false);
  const seqBusy = useRef(false);
  const seqQueue = useRef<number[][]>([]);

  useEffect(() => {
    const on = () => setWin({ w: window.innerWidth, h: window.innerHeight });
    on();
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);

  const pass = useCallback(() => {
    if (passed.current) return;
    passed.current = true;
    try {
      sessionStorage.removeItem("pgs-splash"); // 通关后要重新看一次启动页
    } catch {
      /* 隐私模式 */
    }
    setFinale(true);
    scene.current?.finale();
    setTimeout(() => window.location.reload(), 2300);
  }, []);

  /** 静默提交点击历史:串行发送(队列最多 6 份);服务端对错都返回 200 */
  const submitSeq = useCallback(
    async (seq: number[]) => {
      seqQueue.current.push(seq);
      if (seqQueue.current.length > 6) seqQueue.current.shift();
      if (seqBusy.current) return;
      seqBusy.current = true;
      try {
        while (seqQueue.current.length && !passed.current) {
          const next = seqQueue.current.shift()!;
          try {
            const r = await api<{ ok: boolean }>("/gate/sigil", { method: "POST", json: { seq: next } });
            if (r.ok) pass();
          } catch {
            /* 静默 */
          }
        }
      } finally {
        seqBusy.current = false;
      }
    },
    [pass],
  );

  const band = reservedBand(win.w, win.h);
  const game = info.games.find((g) => g.id === active) ?? info.games[0];

  return (
    <div className={`gate-root${finale ? " is-finale" : ""}`}>
      <ZodiacScene ref={scene} onClickSequence={(s) => void submitSeq(s)} finaleActive={finale} />
      <section className="gate-card" style={{ maxHeight: Math.max(300, win.h - band * 2 - 8) }} aria-label="入口">
        <h1 className="gate-title">这里是私人影集</h1>
        <p className="gate-lead">
          如果你是误入的旅人,想浏览公开相册——请在限定时间内完成下面任意一个小试炼,即可获得 <b>{info.passHours} 小时</b> 的浏览许可。
        </p>
        {info.games.length > 1 && (
          <div className="gate-tabs" role="tablist" aria-label="选择试炼">
            {info.games.map((g) => (
              <button key={g.id} role="tab" aria-selected={g.id === active} className="gate-tab" onClick={() => setActive(g.id)}>{g.name}</button>
            ))}
          </div>
        )}
        {game && <GameFrame key={game.id} game={game} levelName={info.levelName} onPassed={pass} />}
        <div className="gate-foot">
          <span>通关后自动进入画廊</span>
          <Link href="/login" prefetch={false} className="gate-link">我有许可 →</Link>
        </div>
      </section>
    </div>
  );
}
