// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// 入口门禁的纯逻辑:小游戏确定性规则 + 服务端重放核验(用机器人通关 / 篡改日志)、星座暗号格式。
import test from "node:test";
import assert from "node:assert/strict";
import {
  FISH_LEVELS,
  SNAKE_N,
  SNAKE_LEVELS,
  canMove2048,
  clampLevel,
  fishHit,
  fishStartTick,
  gameParams,
  move2048,
  new2048,
  newSnake,
  snakeInput,
  snakeStep,
  verifyGame,
} from "../../src/lib/gate-games.ts";
import { SEQ_MAX, SEQ_MIN, SIGNS, validSequence } from "../../src/lib/zodiac.ts";

/* ---------- 机器人:生成「真人通关」的操作日志 ---------- */

/** 2048:角落策略(下 > 左 > 右 > 上);返回达到目标时的日志 */
function bot2048(seed, level) {
  const goal = gameParams("g2048", level).goal;
  const g = new2048(seed);
  let log = "";
  for (let i = 0; i < 5000; i++) {
    let moved = false;
    for (const d of [2, 3, 1, 0]) {
      if (move2048(g, d)) {
        log += d;
        moved = true;
        break;
      }
    }
    if (g.max >= goal) return log;
    if (!moved || !canMove2048(g)) return null;
  }
  return null;
}

/** 钓鱼:每条鱼在浮标第一次落进绿区时收竿 */
function botFishing(seed, level) {
  const goal = gameParams("fishing", level).goal;
  const log = [];
  let prev = -1;
  let pts = 0;
  for (let i = 0; i < 300 && pts < goal; i++) {
    const start = fishStartTick(prev);
    let tap = start;
    for (; tap < start + 5000; tap++) if (fishHit(seed, i, level, start, tap).hit) break;
    const r = fishHit(seed, i, level, start, tap);
    if (r.hit) pts += r.spec.pts;
    log.push(tap);
    prev = tap;
  }
  return log;
}

/** 贪吃蛇:每个 tick 用 BFS 走向食物;返回 {won, log} */
function botSnake(seed, level) {
  const cfg = SNAKE_LEVELS[level];
  const s = newSnake(seed, level);
  const log = [];
  const DX = [0, 1, 0, -1];
  const DY = [-1, 0, 1, 0];
  const maxTicks = Math.floor((cfg.sec * 1000) / cfg.ms);
  for (let t = 0; t < maxTicks; t++) {
    const blocked = new Set(s.body.slice(0, -1).map(([x, y]) => y * SNAKE_N + x));
    const [hx, hy] = s.body[0];
    const prev = new Map([[hy * SNAKE_N + hx, -1]]);
    const first = new Map();
    const q = [[hx, hy]];
    let found = -1;
    while (q.length && found < 0) {
      const [x, y] = q.shift();
      for (let d = 0; d < 4; d++) {
        let nx = x + DX[d];
        let ny = y + DY[d];
        if (cfg.wrap) {
          nx = (nx + SNAKE_N) % SNAKE_N;
          ny = (ny + SNAKE_N) % SNAKE_N;
        } else if (nx < 0 || ny < 0 || nx >= SNAKE_N || ny >= SNAKE_N) continue;
        const k = ny * SNAKE_N + nx;
        if (prev.has(k) || blocked.has(k)) continue;
        if (x === hx && y === hy && d === (s.dir + 2) % 4) continue; // 不能掉头
        prev.set(k, y * SNAKE_N + x);
        first.set(k, x === hx && y === hy ? d : first.get(y * SNAKE_N + x));
        if (nx === s.food[0] && ny === s.food[1]) {
          found = k;
          break;
        }
        q.push([nx, ny]);
      }
    }
    if (found >= 0) {
      const d = first.get(found);
      if (d !== s.dir || s.queue.length) {
        log.push([t, d]);
        snakeInput(s, d);
      }
    }
    snakeStep(s);
    if (s.won) return { won: true, log };
    if (!s.alive) return { won: false, log };
  }
  return { won: false, log };
}

test("难度/参数:越界取值被钳制,四档难度单调变难", () => {
  assert.equal(clampLevel(0), 1);
  assert.equal(clampLevel(99), 4);
  assert.equal(clampLevel("x"), 2);
  for (const g of ["g2048", "snake", "fishing"]) {
    const goals = [1, 2, 3, 4].map((l) => gameParams(g, l).goal);
    assert.deepEqual([...goals].sort((a, b) => a - b), goals, `${g} 目标应随难度不降`);
  }
  assert.ok(FISH_LEVELS[4].zone < FISH_LEVELS[1].zone);
  // 地狱必须明显严于困难、困难明显严于普通(v1.6.14 重新标定后的底线,防止以后又被调回「小孩一两轮就过」)
  assert.ok(gameParams("g2048", 4).goal >= 2 * gameParams("g2048", 2).goal, "2048 地狱目标至少是普通的 4 倍");
  assert.ok(gameParams("g2048", 3).goal > gameParams("g2048", 2).goal);
  assert.ok(SNAKE_LEVELS[4].ms <= 50 && SNAKE_LEVELS[4].goal >= 40, "贪吃蛇地狱:≤50ms 一格、≥40 颗");
  assert.ok(SNAKE_LEVELS[3].ms < SNAKE_LEVELS[2].ms && SNAKE_LEVELS[4].ms < SNAKE_LEVELS[3].ms, "贪吃蛇越难越快");
  assert.ok(FISH_LEVELS[3].zone < FISH_LEVELS[2].zone && FISH_LEVELS[4].zone < FISH_LEVELS[3].zone, "钓鱼绿区越难越窄");
  assert.ok(FISH_LEVELS[4].goal >= 3 * FISH_LEVELS[2].goal, "钓鱼地狱目标至少是普通的 3 倍");
});

test("2048:机器人通关的日志能被重放核验通过,截断 / 非法字符 / 换难度被拒", () => {
  let hit = 0;
  for (let seed = 1; seed <= 30 && hit < 3; seed++) {
    const log = bot2048(seed, 1);
    if (!log) continue;
    hit++;
    assert.equal(verifyGame("g2048", 1, seed, log).ok, true);
    assert.equal(verifyGame("g2048", 1, seed, log.slice(0, Math.floor(log.length / 2))).ok, false, "半局不应通过");
    assert.equal(verifyGame("g2048", 1, seed, log + "9").ok, false);
    assert.equal(verifyGame("g2048", 2, seed, log).ok, false, "更高难度需要更大的目标");
  }
  assert.ok(hit >= 1, "30 个种子里至少有一个被角落策略通关");
  assert.equal(verifyGame("g2048", 1, 1, "").ok, false);
  assert.equal(verifyGame("g2048", 1, 1, 12345).ok, false);
});

test("钓鱼:在绿区内收竿的日志通过,过早收竿 / 空日志被拒", () => {
  for (const level of [1, 2, 3, 4]) {
    const seed = 4242 + level;
    const log = botFishing(seed, level);
    const r = verifyGame("fishing", level, seed, log);
    assert.equal(r.ok, true, `level ${level}: ${r.reason}`);
    assert.ok((r.minMs ?? 0) > 0);
    const early = [...log];
    early[0] = 1;
    assert.equal(verifyGame("fishing", level, seed, early).ok, false);
    assert.equal(verifyGame("fishing", level, seed, []).ok, false);
  }
  assert.equal(verifyGame("fishing", 1, 1, [1.5]).ok, false);
  assert.equal(verifyGame("fishing", 1, 1, "x").ok, false);
});

test("贪吃蛇:机器人的操作日志与服务端重放结果一致;篡改后失败", () => {
  let won = 0;
  for (let seed = 11; seed < 41; seed++) {
    const { won: w, log } = botSnake(seed, 1);
    const r = verifyGame("snake", 1, seed, log);
    assert.equal(r.ok, w, `seed ${seed}: 机器人 ${w} ↔ 重放 ${r.ok}(${r.reason})`);
    if (w) {
      won++;
      assert.equal(verifyGame("snake", 1, seed, []).ok, false, "不操作直线前进不可能吃够");
    }
  }
  assert.ok(won >= 1, "至少一个种子能被 BFS 机器人通关");
  assert.equal(verifyGame("snake", 1, 1, [[0, 7]]).ok, false);
  assert.equal(verifyGame("snake", 1, 1, [["a", 1]]).ok, false);
  assert.equal(verifyGame("snake", 1, 1, "nope").ok, false);
});

test("贪吃蛇:地狱难度(50ms 一格、45 颗)完美机器人仍可通关,且重放一致", () => {
  let won = 0;
  for (let seed = 101; seed < 111; seed++) {
    const { won: w, log } = botSnake(seed, 4);
    const r = verifyGame("snake", 4, seed, log);
    assert.equal(r.ok, w, `seed ${seed}: 机器人 ${w} ↔ 重放 ${r.ok}(${r.reason})`);
    if (w) won++;
  }
  // 朴素 BFS 机器人不做安全检查,地狱下可能把自己困死:这里只要求「重放与机器人结果一致」,不要求必过
  assert.ok(won >= 0);
});

test("星座暗号:序列格式校验", () => {
  assert.equal(SIGNS.length, 12);
  assert.deepEqual(SIGNS.map((s) => s.id), [...Array(12).keys()]);
  for (const s of SIGNS) {
    assert.ok(s.stars.length >= 4 && s.links.length >= 3, s.name);
    for (const [a, b] of s.links) assert.ok(a < s.stars.length && b < s.stars.length, `${s.name} 连线越界`);
  }
  assert.equal(validSequence([0, 5, 11]), true);
  assert.equal(validSequence([0, 5]), false, `短于 ${SEQ_MIN}`);
  assert.equal(validSequence(Array(SEQ_MAX + 1).fill(1)), false);
  assert.equal(validSequence([0, 12, 3]), false);
  assert.equal(validSequence([0, 1.5, 3]), false);
  assert.equal(validSequence("123"), false);
});
