"use client";
// SPDX-License-Identifier: MIT

import { Icon } from "../Icon";
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent } from "react";
import { api } from "@/lib/api";
import {
  FISH_TICK_MS, SNAKE_LEVELS, SNAKE_N, canMove2048, fishHit, fishMarker, fishSpec, fishStartTick, move2048, new2048, newSnake, snakeInput, snakeStep,
  type Dir, type GameId,
} from "@/lib/gate-games";

/** 服务端 /gate/challenge 的返回 */
export interface Challenge {
  challenge: string;
  seed: number;
  game: GameId;
  level: number;
  goal: number;
  sec: number;
  tickMs: number;
}

export interface GateGameInfo {
  id: GameId;
  name: string;
  brief: string;
  goal: number;
  sec: number;
}

interface Finish {
  won: boolean;
  log?: unknown;
  reason?: string;
}
interface RunProps {
  ch: Challenge;
  onFinish: (r: Finish) => void;
}

const fmtSec = (ms: number) => `${Math.max(0, Math.ceil(ms / 1000))}s`;

/* ---------- 通用外壳:开始 / 进行中 / 核验 / 失败重试 ---------- */

export default function GameFrame({ game, levelName, onPassed }: { game: GateGameInfo; levelName: string; onPassed: () => void }) {
  const [phase, setPhase] = useState<"idle" | "loading" | "playing" | "verifying" | "lost">("idle");
  const [ch, setCh] = useState<Challenge | null>(null);
  const [msg, setMsg] = useState("");
  const [round, setRound] = useState(0);
  // finish 必须保持引用稳定:各小游戏的计时/循环 effect 依赖它,引用变化会让计时器重置
  const chRef = useRef<Challenge | null>(null);
  const passedRef = useRef(onPassed);
  useEffect(() => {
    passedRef.current = onPassed;
  }, [onPassed]);

  async function start() {
    setPhase("loading");
    setMsg("");
    try {
      const c = await api<Challenge>("/gate/challenge", { method: "POST", json: { game: game.id } });
      chRef.current = c;
      setCh(c);
      setRound((r) => r + 1);
      setPhase("playing");
    } catch (e) {
      setMsg((e as Error).message);
      setPhase("lost");
    }
  }

  const finish = useCallback(
    async (r: Finish) => {
      if (!r.won) {
        setMsg(r.reason || "这一局没成功");
        setPhase("lost");
        return;
      }
      setPhase("verifying");
      try {
        await api("/gate/solve", { method: "POST", json: { challenge: chRef.current?.challenge, log: r.log } });
        passedRef.current();
      } catch (e) {
        setMsg((e as Error).message);
        setPhase("lost");
      }
    },
    [],
  );

  if (phase === "idle" || phase === "loading" || !ch) {
    return (
      <div className="gm gm-idle">
        <h3>{game.name}</h3>
        <p>{game.brief}</p>
        <div>
          <span className="gm-chip">难度 · {levelName}</span>
          <span className="gm-chip">目标 · {game.id === "fishing" ? `${game.goal} 分` : game.id === "snake" ? `${game.goal} 颗星果` : `合成 ${game.goal}`}</span>
          <span className="gm-chip">限时 · {game.sec} 秒</span>
        </div>
        <button className="gm-btn" onClick={() => void start()} disabled={phase === "loading"}>{phase === "loading" ? "准备中…" : "开始试炼"}</button>
        {msg && <p style={{ color: "#ff9aa2", marginTop: 10 }}>{msg}</p>}
      </div>
    );
  }

  return (
    <div className="gm">
      {game.id === "g2048" && <Game2048 key={round} ch={ch} onFinish={finish} />}
      {game.id === "snake" && <GameSnake key={round} ch={ch} onFinish={finish} />}
      {game.id === "fishing" && <GameFishing key={round} ch={ch} onFinish={finish} />}
      {phase === "verifying" && (
        <div className="gm-over">
          <h4><Icon name="sparkle" size={18} /> 达成目标</h4>
          <p>正在核对你的试炼记录…</p>
        </div>
      )}
      {phase === "lost" && (
        <div className="gm-over">
          <h4>差一点点</h4>
          <p>{msg}</p>
          <button className="gm-btn" onClick={() => void start()}>再来一局</button>
        </div>
      )}
    </div>
  );
}

function Hud({ left, total, children }: { left: number; total: number; children: React.ReactNode }) {
  return (
    <>
      <div className="gm-hud">
        {children}
        <span>剩余 <b>{fmtSec(left)}</b></span>
      </div>
      <div className="gm-time"><i style={{ width: `${Math.max(0, Math.min(100, (left / total) * 100))}%` }} /></div>
    </>
  );
}

/* ---------- 2048 ---------- */

const KEY_DIR: Record<string, Dir> = { ArrowUp: 0, ArrowRight: 1, ArrowDown: 2, ArrowLeft: 3, w: 0, d: 1, s: 2, a: 3, W: 0, D: 1, S: 2, A: 3 };

function Game2048({ ch, onFinish }: RunProps) {
  const [g] = useState(() => new2048(ch.seed));
  const [cells, setCells] = useState<number[]>(() => g.cells.slice());
  const [pop, setPop] = useState<Set<number>>(new Set());
  const [ver, setVer] = useState(0);
  const [left, setLeft] = useState(ch.sec * 1000);
  const log = useRef("");
  const done = useRef(false);
  const t0 = useRef(0);
  const start = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    t0.current = performance.now();
    const timer = setInterval(() => {
      const l = ch.sec * 1000 - (performance.now() - t0.current);
      setLeft(l);
      if (l <= 0 && !done.current) {
        done.current = true;
        onFinish({ won: false, reason: "时间到了" });
      }
    }, 250);
    return () => clearInterval(timer);
  }, [ch, onFinish]);

  const move = useCallback(
    (dir: Dir) => {
      if (done.current) return;
      const before = g.cells.slice();
      if (!move2048(g, dir)) return;
      log.current += dir;
      const after = g.cells.slice();
      setPop(new Set(after.map((v, i) => (v && v !== before[i] ? i : -1)).filter((i) => i >= 0)));
      setCells(after);
      setVer((v) => v + 1);
      if (g.max >= ch.goal) {
        done.current = true;
        onFinish({ won: true, log: log.current });
      } else if (!canMove2048(g)) {
        done.current = true;
        onFinish({ won: false, reason: "棋盘满了,无路可走" });
      }
    },
    [g, ch.goal, onFinish],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const d = KEY_DIR[e.key];
      if (d === undefined) return;
      e.preventDefault();
      move(d);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [move]);

  const onDown = (e: RPointerEvent) => {
    start.current = { x: e.clientX, y: e.clientY };
  };
  const onUp = (e: RPointerEvent) => {
    const s = start.current;
    start.current = null;
    if (!s) return;
    const dx = e.clientX - s.x;
    const dy = e.clientY - s.y;
    if (Math.max(Math.abs(dx), Math.abs(dy)) < 22) return;
    move(Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 1 : 3) : dy > 0 ? 2 : 0);
  };

  return (
    <>
      <Hud left={left} total={ch.sec * 1000}>
        <span>目标 <b>{ch.goal}</b> · 最大 <b>{Math.max(0, ...cells)}</b> · 得分 <b>{g.score}</b></span>
      </Hud>
      <div className="g48" onPointerDown={onDown} onPointerUp={onUp} onPointerCancel={() => (start.current = null)}>
        {cells.map((v, i) => (
          <div key={`${i}-${pop.has(i) ? ver : 0}`} className={`g48-cell${v ? ` g48-v${v}` : ""}${pop.has(i) ? " pop" : ""}`}>{v || ""}</div>
        ))}
      </div>
      <p className="gm-hud" style={{ justifyContent: "center", marginTop: 10, opacity: 0.6 }}>方向键 / WASD 或在棋盘上滑动</p>
    </>
  );
}

/* ---------- 贪吃蛇 ---------- */

function GameSnake({ ch, onFinish }: RunProps) {
  const cvRef = useRef<HTMLCanvasElement>(null);
  const [s] = useState(() => newSnake(ch.seed, ch.level));
  const cfg = SNAKE_LEVELS[ch.level] ?? SNAKE_LEVELS[1]!;
  const maxTicks = Math.floor((ch.sec * 1000) / ch.tickMs);
  const log = useRef<Array<[number, Dir]>>([]);
  const done = useRef(false);
  const [eaten, setEaten] = useState(0);
  const [left, setLeft] = useState(ch.sec * 1000);
  const touch = useRef<{ x: number; y: number } | null>(null);

  const press = useCallback(
    (d: Dir) => {
      if (done.current) return;
      const before = s.queue.length;
      snakeInput(s, d);
      if (s.queue.length > before) log.current.push([s.tick, d]);
    },
    [s],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const d = KEY_DIR[e.key];
      if (d === undefined) return;
      e.preventDefault();
      press(d);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [press]);

  useEffect(() => {
    const cv = cvRef.current;
    const ctx = cv?.getContext("2d");
    if (!cv || !ctx) return;
    const CELL = 30;
    cv.width = CELL * SNAKE_N;
    cv.height = CELL * SNAKE_N;
    let raf = 0;
    let last = performance.now();
    let acc = 0;
    const draw = (now: number) => {
      ctx.fillStyle = "#0d1130";
      ctx.fillRect(0, 0, cv.width, cv.height);
      ctx.fillStyle = "rgba(255,255,255,0.045)";
      for (let y = 0; y < SNAKE_N; y++) for (let x = 0; x < SNAKE_N; x++) if ((x + y) % 2 === 0) ctx.fillRect(x * CELL, y * CELL, CELL, CELL);
      if (!cfg.wrap) {
        ctx.strokeStyle = "rgba(255,120,140,0.5)";
        ctx.lineWidth = 3;
        ctx.strokeRect(1.5, 1.5, cv.width - 3, cv.height - 3);
      }
      // 星果
      const pulse = 0.75 + 0.25 * Math.sin(now / 160);
      const fx = s.food[0] * CELL + CELL / 2;
      const fy = s.food[1] * CELL + CELL / 2;
      const gr = ctx.createRadialGradient(fx, fy, 1, fx, fy, CELL * 0.9 * pulse);
      gr.addColorStop(0, "#fff7c2");
      gr.addColorStop(0.35, "#ffd166");
      gr.addColorStop(1, "rgba(255,160,60,0)");
      ctx.fillStyle = gr;
      ctx.beginPath();
      ctx.arc(fx, fy, CELL * 0.9 * pulse, 0, Math.PI * 2);
      ctx.fill();
      // 蛇身
      for (let i = s.body.length - 1; i >= 0; i--) {
        const [x, y] = s.body[i];
        const t = 1 - i / Math.max(8, s.body.length);
        ctx.fillStyle = i === 0 ? "#b9ffe9" : `hsl(${160 + t * 50}, 75%, ${42 + t * 14}%)`;
        ctx.shadowColor = "rgba(94,224,193,0.55)";
        ctx.shadowBlur = i === 0 ? 14 : 6;
        const r = i === 0 ? 11 : 9;
        ctx.beginPath();
        ctx.roundRect(x * CELL + CELL / 2 - r, y * CELL + CELL / 2 - r, r * 2, r * 2, 7);
        ctx.fill();
      }
      ctx.shadowBlur = 0;
      const [hx, hy] = s.body[0];
      ctx.fillStyle = "#0d1130";
      const ex = s.dir === 1 ? 4 : s.dir === 3 ? -4 : 0;
      const ey = s.dir === 0 ? -4 : s.dir === 2 ? 4 : 0;
      const px = s.dir === 0 || s.dir === 2 ? 5 : 0;
      const py = s.dir === 1 || s.dir === 3 ? 5 : 0;
      for (const sg of [-1, 1]) {
        ctx.beginPath();
        ctx.arc(hx * CELL + CELL / 2 + ex + px * sg, hy * CELL + CELL / 2 + ey + py * sg, 2.4, 0, Math.PI * 2);
        ctx.fill();
      }
    };
    const loop = (now: number) => {
      acc += Math.min(250, now - last);
      last = now;
      while (acc >= ch.tickMs && !done.current) {
        acc -= ch.tickMs;
        const before = s.eaten;
        snakeStep(s);
        if (s.eaten !== before) setEaten(s.eaten);
        if (s.won) {
          done.current = true;
          onFinish({ won: true, log: log.current });
        } else if (!s.alive) {
          done.current = true;
          onFinish({ won: false, reason: "撞到了!" });
        } else if (s.tick >= maxTicks) {
          done.current = true;
          onFinish({ won: false, reason: "时间到了" });
        }
      }
      setLeft((prev) => {
        const l = ch.sec * 1000 - s.tick * ch.tickMs;
        return Math.abs(prev - l) > 200 ? l : prev;
      });
      draw(now);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [s, ch, cfg.wrap, maxTicks, onFinish]);

  const onDown = (e: RPointerEvent) => {
    touch.current = { x: e.clientX, y: e.clientY };
  };
  const onUp = (e: RPointerEvent) => {
    const t = touch.current;
    touch.current = null;
    if (!t) return;
    const dx = e.clientX - t.x;
    const dy = e.clientY - t.y;
    if (Math.max(Math.abs(dx), Math.abs(dy)) < 18) return;
    press(Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 1 : 3) : dy > 0 ? 2 : 0);
  };

  return (
    <>
      <Hud left={left} total={ch.sec * 1000}>
        <span>星果 <b>{eaten}</b> / {ch.goal}{cfg.wrap ? " · 可穿墙" : ""}</span>
      </Hud>
      <canvas ref={cvRef} className="snk-cv" onPointerDown={onDown} onPointerUp={onUp} onPointerCancel={() => (touch.current = null)} />
      <div className="snk-pad">
        <span />
        <button aria-label="上" onClick={() => press(0)}>▲</button>
        <span />
        <button aria-label="左" onClick={() => press(3)}><Icon name="chevronLeft" size={18} /></button>
        <button aria-label="下" onClick={() => press(2)}>▼</button>
        <button aria-label="右" onClick={() => press(1)}><Icon name="chevronRight" size={18} /></button>
      </div>
      <p className="gm-hud" style={{ justifyContent: "center", marginTop: 8, opacity: 0.6 }}>方向键 / WASD 或在画面上滑动</p>
    </>
  );
}

/* ---------- 钓鱼 ---------- */

const FISH_NAME = ["小鱼", "彩鱼", "大鱼"];

function GameFishing({ ch, onFinish }: RunProps) {
  const [tick, setTick] = useState(0);
  const t0 = useRef(0);
  const done = useRef(false);
  const log = useRef<number[]>([]);
  const prev = useRef(-1);
  const [idx, setIdx] = useState(0);
  const [pts, setPts] = useState(0);
  const [toast, setToast] = useState<{ k: number; text: string; ok: boolean; fish?: boolean } | null>(null);
  const maxTicks = Math.floor((ch.sec * 1000) / FISH_TICK_MS);
  const [start, setStart] = useState(() => fishStartTick(-1));
  const spec = useMemo(() => fishSpec(ch.seed, idx, ch.level), [ch.seed, idx, ch.level]);
  const active = tick >= start;

  useEffect(() => {
    t0.current = performance.now();
    let raf = 0;
    const loop = () => {
      const t = Math.floor((performance.now() - t0.current) / FISH_TICK_MS);
      setTick(t);
      if (t >= maxTicks && !done.current) {
        done.current = true;
        onFinish({ won: false, reason: "时间到了,鱼获不够" });
        return;
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [maxTicks, onFinish]);

  const pull = useCallback(() => {
    if (done.current) return;
    const t = Math.floor((performance.now() - t0.current) / FISH_TICK_MS);
    const st = fishStartTick(prev.current);
    if (t < st || t >= maxTicks) return;
    const r = fishHit(ch.seed, idx, ch.level, st, t);
    log.current.push(t);
    prev.current = t;
    setStart(fishStartTick(t));
    const total = pts + (r.hit ? r.spec.pts : 0);
    setToast({ k: Date.now(), text: r.hit ? `钓到${FISH_NAME[r.spec.kind]}! +${r.spec.pts}` : "鱼跑掉了…", ok: r.hit, fish: r.hit });
    setPts(total);
    setIdx((i) => i + 1);
    if (total >= ch.goal) {
      done.current = true;
      onFinish({ won: true, log: log.current });
    }
  }, [ch.seed, ch.level, ch.goal, idx, pts, maxTicks, onFinish]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === " " || e.key === "Enter") {
        e.preventDefault();
        pull();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pull]);

  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(null), 1000);
    return () => clearTimeout(id);
  }, [toast]);

  const marker = active ? fishMarker(tick - start, ch.level) : 0;
  const left = ch.sec * 1000 - tick * FISH_TICK_MS;
  const bobX = 218;
  const bobY = 124 + (active ? 0 : 0);

  return (
    <>
      <Hud left={left} total={ch.sec * 1000}>
        <span>鱼获 <b>{pts}</b> / {ch.goal} 分</span>
      </Hud>
      <div className="fsh-scene" onPointerDown={(e) => { if (e.pointerType !== "mouse") pull(); }}>
        <svg viewBox="0 0 320 190" width="100%" height="190" preserveAspectRatio="xMidYMid slice" aria-hidden>
          <defs>
            <linearGradient id="fsk" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#222d66" /><stop offset="0.6" stopColor="#6a79c9" /><stop offset="1" stopColor="#f3bf96" /></linearGradient>
            <linearGradient id="fwt" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#2a6aa6" /><stop offset="1" stopColor="#0c2750" /></linearGradient>
          </defs>
          <rect width="320" height="98" fill="url(#fsk)" />
          <circle cx="238" cy="52" r="17" fill="#ffe7a8" opacity="0.95" />
          <path d="M0 98 L52 64 L96 90 L150 58 L210 92 L262 70 L320 96 L320 98 Z" fill="#26376f" opacity="0.8" />
          <rect y="98" width="320" height="92" fill="url(#fwt)" />
          <rect x="196" y="98" width="46" height="92" fill="#ffe7a8" opacity="0.09" />
          <path d="M0 150 Q40 144 80 150 T160 150 T240 150 T320 150" stroke="#fff" strokeOpacity="0.14" fill="none" />
          <path d="M0 120 Q40 114 80 120 T160 120 T240 120 T320 120" stroke="#fff" strokeOpacity="0.1" fill="none" />
          <path d="M0 176 L56 160 L112 164 L112 190 L0 190 Z" fill="#13203f" />
          <line x1="22" y1="168" x2="128" y2="56" stroke="#4a3322" strokeWidth="3" strokeLinecap="round" />
          <path d={`M128 56 Q ${(128 + bobX) / 2 + 6} ${active ? 72 : 80} ${bobX} ${bobY - 6}`} stroke="#fff" strokeOpacity="0.8" strokeWidth="0.8" fill="none" />
        </svg>
        <div className="fsh-wave" style={{ top: 112, left: "-4%" }} />
        <div className="fsh-wave" style={{ top: 138, animationDelay: "-1.4s" }} />
        <span className={`fsh-bobber${active ? " bite" : ""}`} style={{ left: `calc(${(bobX / 320) * 100}% - 7px)`, top: bobY - 7 }} />
        {toast && (
          <>
            <div key={toast.k} className="fsh-msg" style={{ color: toast.ok ? "#9bf0d4" : "#ffb4bd" }}>{toast.text}</div>
            {toast.fish && <span className="fsh-jump" style={{ left: `calc(${(bobX / 320) * 100}% - 16px)`, top: 96, color: "#9bf0d4" }}><Icon name="fish" size={32} /></span>}
          </>
        )}
      </div>
      <div className="fsh-bar">
        {active ? (
          <>
            <div className="fsh-zone" style={{ left: `${(spec.center - spec.width / 2) * 100}%`, width: `${spec.width * 100}%` }} />
            <div className="fsh-mark" style={{ left: `${marker * 100}%` }} />
          </>
        ) : (
          <div className="fsh-wait">鱼儿正在靠近…</div>
        )}
      </div>
      <p className="gm-hud" style={{ justifyContent: "center", margin: "8px 0 0" }}>
        {active ? <span><Icon name="fish" size={16} /> 上钩的是<b>{FISH_NAME[spec.kind]}</b>(+{spec.pts}),浮标进入绿区时收竿</span> : <span>&nbsp;</span>}
      </p>
      <button className="gm-btn fsh-pull" onPointerDown={(e) => { e.preventDefault(); e.stopPropagation(); pull(); }} onKeyDown={(e) => e.preventDefault()}>
        收竿!(空格键 / 点击)
      </button>
    </>
  );
}
