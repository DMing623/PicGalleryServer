// SPDX-License-Identifier: MIT
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { GAME_IDS, GAME_LABELS, LEVEL_NAMES, gameParams, verifyGame, type GameId } from "@/lib/gate-games";
import { SEQ_MAX, validSequence } from "@/lib/zodiac";
import type { AuthUser } from "./auth";
import { signToken, verifyToken } from "./auth";
import { config } from "./config";
import { ApiError, E } from "./http";
import { clientIp } from "./router";
import { getSite, patchSite, type GateSetting } from "./settings";

/**
 * 入口(游客门禁):
 *  - 游客(未登录)要访问公开图库,必须持有「通行证」Cookie `pgs_gate`(HMAC 令牌,默认 24 小时);
 *  - 通行证只有两种来源:小游戏通关(服务端重放日志核验)或点中正确的星座暗号;
 *  - 登录用户不受影响;`/auth/*`、`/gate/*`、`/share/*`(在线分享,自带令牌)、品牌图标等不受门禁限制;
 *  - 关闭 gate.enabled 即恢复旧行为(游客直接浏览公开相册)。
 */

export const GATE_COOKIE = "pgs_gate";

const g = globalThis as typeof globalThis & {
  __pgsGate?: { used: Map<string, number>; sigilFails: Map<string, { n: number; first: number }>; sigilGlobal?: { n: number; first: number }; seqPromise: Promise<number[]> | null };
};
const state = (g.__pgsGate ??= { used: new Map(), sigilFails: new Map(), sigilGlobal: undefined, seqPromise: null });

function cookieValue(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

export function gateCookie(token: string, maxAge: number): string {
  return `${GATE_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${config.cookieSecure ? "; Secure" : ""}`;
}

/** 不受门禁限制的 /api/v1 前缀(其余游客请求一律需要通行证) */
const EXEMPT = new Set(["auth", "gate", "share", "branding", "site", "health"]);
export function isGateExempt(parts: string[]): boolean {
  return EXEMPT.has(parts[0] ?? "");
}

/** 通行证绑定来源(S5,GATE_BIND):ua = 浏览器标识;ip = IPv4 /24 或 IPv6 /64;off = 不绑定 */
function originHash(req: Request): string | null {
  if (config.gateBind === "off") return null;
  let src = req.headers.get("user-agent") ?? "";
  if (config.gateBind === "ip") {
    const ip = clientIp(req);
    src = ip.includes(":") && !ip.includes(".") ? ip.split(":").slice(0, 4).join(":") : ip.split(".").slice(0, 3).join(".");
  }
  return createHash("sha256").update(src).digest("hex").slice(0, 16);
}

/** 当前请求是否持有有效通行证(未过期且代数与设置一致) */
export async function hasGatePass(req: Request): Promise<boolean> {
  const raw = cookieValue(req.headers.get("cookie"), GATE_COOKIE);
  if (!raw) return false;
  const p = verifyToken<{ k?: string; e?: number; o?: string }>(raw);
  if (!p || p.k !== "gp") return false;
  const origin = originHash(req);
  if (origin && p.o !== origin) return false;
  const site = await getSite();
  return (p.e ?? 0) === site.gate.epoch;
}

/** 游客请求是否被门禁挡住(已登录 / 未启用 / 持有通行证 → false) */
export async function gateBlocks(req: Request, user: AuthUser | null): Promise<boolean> {
  if (user) return false;
  const site = await getSite();
  if (!site.gate.enabled) return false;
  return !(await hasGatePass(req));
}

export function gateDenied(): ApiError {
  return new ApiError(403, "gate_required", "需要先通过入口验证");
}

/** 发放通行证:返回 Set-Cookie 头值 */
export async function issuePass(via: "game" | "sigil", req: Request): Promise<{ cookie: string; hours: number }> {
  const site = await getSite();
  const hours = site.gate.passHours;
  const maxAge = hours * 3600;
  const token = signToken({ k: "gp", e: site.gate.epoch, via, o: originHash(req) ?? undefined, exp: Math.floor(Date.now() / 1000) + maxAge });
  return { cookie: gateCookie(token, maxAge), hours };
}

/* ---------- 星座暗号 ---------- */

function randomSequence(): number[] {
  const seq: number[] = [];
  while (seq.length < 5) {
    const n = randomInt(0, 12);
    if (n !== seq[seq.length - 1]) seq.push(n);
  }
  return seq;
}

/** 取暗号;尚未设置时随机生成并持久化(每个部署各不相同) */
export async function gateSequence(): Promise<number[]> {
  const site = await getSite();
  if (validSequence(site.gate.sequence)) return site.gate.sequence;
  state.seqPromise ??= patchSite({ gate: { sequence: randomSequence() } })
    .then((s) => s.gate.sequence)
    .finally(() => {
      state.seqPromise = null;
    });
  return state.seqPromise;
}

const SIGIL_WINDOW_MS = 3_600_000;
const SIGIL_MAX_PER_WINDOW = 150;
const SIGIL_MAX_KEYS = 20_000;
/**
 * 全站失败总配额:按 IP 的计数在 IP 可伪造 / 多出口时挡不住分布式穷举(默认 5 位暗号约 17.5 万种),
 * 因此再加一道与来源无关的总闸 —— 每小时累计失败达到上限后,本窗口内一律拒绝(含正确暗号),等窗口过去自动恢复。
 * 代价:被攻击期间合法访客需改走小游戏通关;好处:穷举 17.5 万种需要数月而不是数分钟。
 */
const SIGIL_GLOBAL_MAX_PER_WINDOW = 200;

/** 校验点击历史(只比较末尾);失败按 IP 计入小时窗口,超限后静默拒绝(不泄露任何信息) */
export async function checkSigil(ip: string, seqRaw: unknown): Promise<boolean> {
  if (!Array.isArray(seqRaw)) return false;
  const now = Date.now();
  let f = state.sigilFails.get(ip);
  if (!f || now - f.first > SIGIL_WINDOW_MS) {
    if (state.sigilFails.size >= SIGIL_MAX_KEYS) {
      const k = state.sigilFails.keys().next();
      if (!k.done) state.sigilFails.delete(k.value);
    }
    f = { n: 0, first: now };
    state.sigilFails.set(ip, f);
  }
  if (f.n >= SIGIL_MAX_PER_WINDOW) return false;
  let gl = state.sigilGlobal;
  if (!gl || now - gl.first > SIGIL_WINDOW_MS) gl = state.sigilGlobal = { n: 0, first: now };
  if (gl.n >= SIGIL_GLOBAL_MAX_PER_WINDOW) return false;
  const seq = seqRaw.slice(-SEQ_MAX * 2);
  const secret = await gateSequence();
  const tail = seq.slice(-secret.length);
  const ok = tail.length === secret.length && tail.every((v, i) => Number.isInteger(v) && v === secret[i]);
  if (!ok) {
    f.n++;
    gl.n++;
  }
  else state.sigilFails.delete(ip);
  return ok;
}

/* ---------- 小游戏挑战 ---------- */

export async function gateInfo() {
  const site = await getSite();
  const gt = site.gate;
  return {
    enabled: gt.enabled,
    level: gt.level,
    levelName: LEVEL_NAMES[gt.level] ?? "",
    passHours: gt.passHours,
    games: gt.games.map((id) => {
      const p = gameParams(id, gt.level);
      return { id, ...GAME_LABELS[id], goal: p.goal, sec: p.sec };
    }),
  };
}

function gcUsed() {
  const now = Date.now();
  for (const [k, exp] of state.used) if (exp < now) state.used.delete(k);
}

export async function newChallenge(gameRaw: unknown) {
  const gt: GateSetting = (await getSite()).gate;
  const game = String(gameRaw) as GameId;
  if (!GAME_IDS.includes(game) || !gt.games.includes(game)) throw E.badRequest("该小游戏未启用");
  const p = gameParams(game, gt.level);
  const seed = randomInt(1, 2 ** 31 - 1);
  const nonce = randomBytes(9).toString("base64url");
  const challenge = signToken({ k: "gc", g: game, l: p.level, s: seed, t: Date.now(), n: nonce, exp: Math.floor(Date.now() / 1000) + p.sec + 900 });
  return { challenge, seed, game, level: p.level, goal: p.goal, sec: p.sec, tickMs: p.tickMs };
}

/** 重放核验;成功返回 true。无论成败,挑战都只能用一次 */
export function solveChallenge(challenge: unknown, log: unknown): { ok: boolean; reason?: string } {
  if (typeof challenge !== "string" || challenge.length > 400) return { ok: false, reason: "挑战无效" };
  const c = verifyToken<{ k?: string; g?: GameId; l?: number; s?: number; t?: number; n?: string }>(challenge);
  if (!c || c.k !== "gc" || !c.g || !GAME_IDS.includes(c.g) || typeof c.s !== "number" || typeof c.t !== "number" || typeof c.n !== "string") {
    return { ok: false, reason: "挑战无效或已过期,请重新开始" };
  }
  gcUsed();
  if (state.used.has(c.n)) return { ok: false, reason: "该局已提交过,请重新开始" };
  state.used.set(c.n, Date.now() + 3_600_000);
  if (state.used.size > 50_000) state.used.clear();
  const p = gameParams(c.g, c.l);
  const elapsed = Date.now() - c.t;
  if (elapsed > p.sec * 1000 + 20_000) return { ok: false, reason: "超时了,再来一局吧" };
  const r = verifyGame(c.g, p.level, c.s, log);
  if (!r.ok) return { ok: false, reason: r.reason ?? "未达成目标" };
  // 墙钟时间必须不少于对局本身需要的最短时间(防「瞬间通关」的伪造日志)
  if (elapsed + 400 < (r.minMs ?? 0)) return { ok: false, reason: "操作过快,请重新开始" };
  return { ok: true };
}

/** 比较两个定长数组是否完全一致(用于测试/工具);常量时间 */
export function sameSequence(a: number[], b: number[]): boolean {
  const x = Buffer.from(a.join(","));
  const y = Buffer.from(b.join(","));
  return x.length === y.length && timingSafeEqual(x, y);
}
