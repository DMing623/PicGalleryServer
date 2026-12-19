// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
/**
 * 入口小游戏的纯逻辑(无 IO,前后端共用)。
 *
 * 设计要点:每局由服务端签发「挑战」(种子 seed + 难度 level),客户端按同一份确定性规则玩并记录操作日志,
 * 通关后把日志交回服务端;服务端用本文件的 verifyGame() 重放一遍,确认真的达成目标才发放通行证。
 * 因此客户端与服务端必须使用同一套规则:任何改动都会让旧挑战失效(仅影响进行中的对局)。
 */

export type GameId = "g2048" | "snake" | "fishing";
export const GAME_IDS: GameId[] = ["g2048", "snake", "fishing"];
export const GAME_LABELS: Record<GameId, { name: string; brief: string }> = {
  g2048: { name: "2048", brief: "滑动合并方块,凑出目标数字" },
  snake: { name: "贪吃蛇", brief: "限时吃够指定数量的星果" },
  fishing: { name: "钓鱼", brief: "浮标对准绿区时收竿,钓够鱼获分" },
};
export const MAX_LEVEL = 4;
export const LEVEL_NAMES = ["", "入门", "普通", "困难", "地狱"];

/** 可复现的 32 位伪随机数(mulberry32) */
export function rngOf(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ====================================================================== 2048 */

/**
 * 四档难度(v1.6.14 重新标定;三个游戏的同一档位强度大致对齐,访客选最容易的那个玩):
 * 入门 = 谁都能过;普通 = 第一次玩的小孩多试几轮能过;困难 = 熟练玩家才稳;地狱 = 逼近人类极限,
 * 完美执行的程序能过、真人几乎过不了(2048 要合成 8192 / 贪吃蛇 50ms 一格吃 45 颗 / 钓鱼绿区只有一两个 tick 宽)。
 * 标定依据:用机器人 + 带手抖(σ 毫秒)的「真人模型」蒙特卡洛模拟各档通关率。
 */
export const G2048_LEVELS = [
  null,
  { goal: 256, sec: 240 },
  { goal: 2048, sec: 600 },
  { goal: 4096, sec: 1200 },
  { goal: 8192, sec: 1200 },
] as const;

/** 方向:0 上 1 右 2 下 3 左 */
export type Dir = 0 | 1 | 2 | 3;

export interface Board2048 {
  cells: number[];
  score: number;
  max: number;
  rng: () => number;
}

function spawn2048(g: Board2048) {
  const empty: number[] = [];
  for (let i = 0; i < 16; i++) if (!g.cells[i]) empty.push(i);
  if (!empty.length) return;
  const pos = empty[Math.floor(g.rng() * empty.length)];
  g.cells[pos] = g.rng() < 0.9 ? 2 : 4;
  g.max = Math.max(g.max, g.cells[pos]);
}

export function new2048(seed: number): Board2048 {
  const g: Board2048 = { cells: new Array(16).fill(0), score: 0, max: 0, rng: rngOf(seed) };
  spawn2048(g);
  spawn2048(g);
  return g;
}

/** 第 line 行/列沿 dir 方向「从前往后」的 4 个格子下标 */
function lineIdx(dir: Dir, line: number): number[] {
  const out: number[] = [];
  for (let k = 0; k < 4; k++) {
    if (dir === 3) out.push(line * 4 + k);
    else if (dir === 1) out.push(line * 4 + (3 - k));
    else if (dir === 0) out.push(k * 4 + line);
    else out.push((3 - k) * 4 + line);
  }
  return out;
}

/** 返回棋盘是否发生变化;变化才会生成新方块 */
export function move2048(g: Board2048, dir: Dir): boolean {
  let changed = false;
  for (let line = 0; line < 4; line++) {
    const idx = lineIdx(dir, line);
    const vals = idx.map((i) => g.cells[i]).filter(Boolean);
    const merged: number[] = [];
    for (let k = 0; k < vals.length; k++) {
      if (k + 1 < vals.length && vals[k] === vals[k + 1]) {
        const v = vals[k] * 2;
        merged.push(v);
        g.score += v;
        g.max = Math.max(g.max, v);
        k++;
      } else merged.push(vals[k]);
    }
    while (merged.length < 4) merged.push(0);
    for (let k = 0; k < 4; k++) {
      if (g.cells[idx[k]] !== merged[k]) changed = true;
      g.cells[idx[k]] = merged[k];
    }
  }
  if (changed) spawn2048(g);
  return changed;
}

export function canMove2048(g: Board2048): boolean {
  if (g.cells.some((v) => !v)) return true;
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      const v = g.cells[r * 4 + c];
      if (c < 3 && g.cells[r * 4 + c + 1] === v) return true;
      if (r < 3 && g.cells[(r + 1) * 4 + c] === v) return true;
    }
  }
  return false;
}

/* ====================================================================== 贪吃蛇 */

export const SNAKE_N = 15;
export const SNAKE_LEVELS = [
  null,
  { goal: 8, sec: 90, ms: 150, wrap: true },
  { goal: 20, sec: 70, ms: 90, wrap: false },
  { goal: 30, sec: 70, ms: 70, wrap: false },
  { goal: 45, sec: 60, ms: 50, wrap: false },
] as const;

export interface SnakeState {
  body: Array<[number, number]>; // 头在前
  dir: Dir;
  queue: Dir[];
  food: [number, number];
  eaten: number;
  alive: boolean;
  won: boolean;
  tick: number;
  rng: () => number;
  level: number;
}

const DX = [0, 1, 0, -1];
const DY = [-1, 0, 1, 0];

function placeFood(s: SnakeState) {
  const taken = new Set(s.body.map(([x, y]) => y * SNAKE_N + x));
  const free: number[] = [];
  for (let i = 0; i < SNAKE_N * SNAKE_N; i++) if (!taken.has(i)) free.push(i);
  const p = free[Math.floor(s.rng() * free.length)] ?? 0;
  s.food = [p % SNAKE_N, Math.floor(p / SNAKE_N)];
}

export function newSnake(seed: number, level: number): SnakeState {
  const mid = Math.floor(SNAKE_N / 2);
  const s: SnakeState = {
    body: [[mid, mid], [mid - 1, mid], [mid - 2, mid]],
    dir: 1,
    queue: [],
    food: [0, 0],
    eaten: 0,
    alive: true,
    won: false,
    tick: 0,
    rng: rngOf(seed),
    level,
  };
  placeFood(s);
  return s;
}

/** 登记一次方向输入:忽略与「最后确认方向」同向或反向的输入;队列最多 2 个 */
export function snakeInput(s: SnakeState, d: Dir) {
  const last = s.queue.length ? s.queue[s.queue.length - 1] : s.dir;
  if (d === last || d === (((last + 2) % 4) as Dir)) return;
  if (s.queue.length < 2) s.queue.push(d);
}

export function snakeStep(s: SnakeState) {
  if (!s.alive || s.won) return;
  const cfg = SNAKE_LEVELS[s.level] ?? SNAKE_LEVELS[1]!;
  const nd = s.queue.shift();
  if (nd !== undefined) s.dir = nd;
  let nx = s.body[0][0] + DX[s.dir];
  let ny = s.body[0][1] + DY[s.dir];
  if (cfg.wrap) {
    nx = (nx + SNAKE_N) % SNAKE_N;
    ny = (ny + SNAKE_N) % SNAKE_N;
  } else if (nx < 0 || ny < 0 || nx >= SNAKE_N || ny >= SNAKE_N) {
    s.alive = false;
    s.tick++;
    return;
  }
  const grow = nx === s.food[0] && ny === s.food[1];
  const bodyCheck = grow ? s.body : s.body.slice(0, -1);
  if (bodyCheck.some(([x, y]) => x === nx && y === ny)) {
    s.alive = false;
    s.tick++;
    return;
  }
  s.body.unshift([nx, ny]);
  if (grow) {
    s.eaten++;
    if (s.eaten >= cfg.goal) s.won = true;
    else placeFood(s);
  } else s.body.pop();
  s.tick++;
}

/* ====================================================================== 钓鱼 */

export const FISH_TICK_MS = 20;
const FISH_FIRST_START = 30; // 开局后浮标开始摆动的 tick
const FISH_COOLDOWN = 40; // 收竿后到下一条鱼上钩的间隔 tick
export const FISH_LEVELS = [
  null,
  { goal: 6, sec: 75, period: 120, zone: 0.24 },
  { goal: 12, sec: 75, period: 56, zone: 0.12 },
  { goal: 36, sec: 60, period: 52, zone: 0.09 },
  { goal: 40, sec: 50, period: 56, zone: 0.065 },
] as const;

export interface FishSpec {
  /** 0 小鱼 1 中鱼 2 大鱼 */
  kind: 0 | 1 | 2;
  pts: number;
  center: number;
  width: number;
}

export function fishSpec(seed: number, index: number, level: number): FishSpec {
  const cfg = FISH_LEVELS[level] ?? FISH_LEVELS[1]!;
  const r = rngOf((seed ^ Math.imul(index + 1, 0x9e3779b1)) >>> 0);
  const k = r();
  const kind: 0 | 1 | 2 = k < 0.5 ? 0 : k < 0.85 ? 1 : 2;
  const width = cfg.zone * (kind === 0 ? 1.5 : kind === 1 ? 1 : 0.6);
  const center = width / 2 + 0.04 + r() * (1 - width - 0.08);
  return { kind, pts: kind + 1, center, width };
}

/** 浮标位置(0~1 往返摆动) */
export function fishMarker(dt: number, level: number): number {
  const cfg = FISH_LEVELS[level] ?? FISH_LEVELS[1]!;
  const ph = (((dt % cfg.period) + cfg.period) % cfg.period) / cfg.period;
  return ph < 0.5 ? ph * 2 : 2 - ph * 2;
}

/** 下一条鱼的起始 tick(prevTap = 上一次收竿的 tick;首条传 -1) */
export function fishStartTick(prevTap: number): number {
  return prevTap < 0 ? FISH_FIRST_START : prevTap + FISH_COOLDOWN;
}

export function fishHit(seed: number, index: number, level: number, startTick: number, tapTick: number): { hit: boolean; spec: FishSpec; pos: number } {
  const spec = fishSpec(seed, index, level);
  const pos = fishMarker(tapTick - startTick, level);
  return { hit: Math.abs(pos - spec.center) <= spec.width / 2, spec, pos };
}

/* ====================================================================== 统一参数与校验 */

export interface GameParams {
  game: GameId;
  level: number;
  goal: number;
  /** 限时(秒) */
  sec: number;
  /** tick 毫秒数(贪吃蛇 / 钓鱼);2048 为 0 */
  tickMs: number;
}

export function clampLevel(v: unknown): number {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(MAX_LEVEL, Math.max(1, n)) : 2;
}

export function gameParams(game: GameId, levelRaw: unknown): GameParams {
  const level = clampLevel(levelRaw);
  if (game === "g2048") {
    const c = G2048_LEVELS[level]!;
    return { game, level, goal: c.goal, sec: c.sec, tickMs: 0 };
  }
  if (game === "snake") {
    const c = SNAKE_LEVELS[level]!;
    return { game, level, goal: c.goal, sec: c.sec, tickMs: c.ms };
  }
  const c = FISH_LEVELS[level]!;
  return { game, level, goal: c.goal, sec: c.sec, tickMs: FISH_TICK_MS };
}

export interface VerifyResult {
  ok: boolean;
  reason?: string;
  /** 重放对应的最小墙钟时间(毫秒),服务端用来拒绝「瞬间通关」的伪造日志 */
  minMs?: number;
}

const bad = (reason: string): VerifyResult => ({ ok: false, reason });

export function verifyGame(game: GameId, levelRaw: number, seed: number, log: unknown): VerifyResult {
  const p = gameParams(game, levelRaw);
  const limitMs = p.sec * 1000;

  if (game === "g2048") {
    if (typeof log !== "string" || log.length > 6000 || !/^[0-3]*$/.test(log)) return bad("日志格式无效");
    const g = new2048(seed);
    let moves = 0;
    for (const ch of log) {
      if (move2048(g, Number(ch) as Dir)) moves++;
      if (g.max >= p.goal) return { ok: true, minMs: moves * 45 };
    }
    return bad("未达成目标");
  }

  if (game === "snake") {
    if (!Array.isArray(log) || log.length > 4000) return bad("日志格式无效");
    const inputs: Array<[number, Dir]> = [];
    for (const it of log) {
      if (!Array.isArray(it) || it.length !== 2) return bad("日志格式无效");
      const [t, d] = it as [unknown, unknown];
      if (!Number.isInteger(t) || !Number.isInteger(d) || (t as number) < 0 || (d as number) < 0 || (d as number) > 3) return bad("日志格式无效");
      inputs.push([t as number, d as Dir]);
    }
    inputs.sort((a, b) => a[0] - b[0]);
    const maxTicks = Math.floor(limitMs / p.tickMs);
    const s = newSnake(seed, p.level);
    let k = 0;
    for (let t = 0; t < maxTicks; t++) {
      while (k < inputs.length && inputs[k][0] <= t) snakeInput(s, inputs[k++][1]);
      snakeStep(s);
      if (s.won) return { ok: true, minMs: Math.floor((t + 1) * p.tickMs * 0.85) };
      if (!s.alive) return bad("蛇撞墙了");
    }
    return bad("超时");
  }

  // fishing
  if (!Array.isArray(log) || log.length > 400) return bad("日志格式无效");
  const maxTicks = Math.floor(limitMs / p.tickMs);
  let prev = -1;
  let pts = 0;
  for (let i = 0; i < log.length; i++) {
    const tap = log[i];
    if (!Number.isInteger(tap) || (tap as number) < 0) return bad("日志格式无效");
    const start = fishStartTick(prev);
    if ((tap as number) < start) return bad("收竿过早");
    if ((tap as number) > maxTicks) return bad("超时");
    const r = fishHit(seed, i, p.level, start, tap as number);
    if (r.hit) pts += r.spec.pts;
    prev = tap as number;
    if (pts >= p.goal) return { ok: true, minMs: Math.floor(prev * p.tickMs * 0.85) };
  }
  return bad("未达成目标");
}
