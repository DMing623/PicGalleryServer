// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { settings } from "@/db/schema";
import {
  ACTORS, PERM_DEFS, PERM_IDS, actorRank, defaultMatrix, isActor, lockReason,
  type Actor, type Perm, type PermMatrix,
} from "@/lib/perms";
import { E } from "./http";

/**
 * 权限矩阵:哪些称号(含游客)拥有哪些功能。
 * - 默认值来自 lib/perms.ts(PERM_DEFS.min);管理员在设置页的修改以「与默认值不同的功能」为单位存入
 *   pgs_settings(key = "permissions"),因此以后新增功能时未改动过的称号自动沿用默认值。
 * - can() 是同步调用,所以矩阵常驻内存(globalThis),启动时由 ready.ts 加载,保存时立即刷新。
 * - 不变量(normalize 强制):admin 拥有全部功能;adminOnly 功能只属于 admin;游客只能拥有 visitorAllowed 的功能。
 */

const KEY = "permissions";

interface State {
  matrix: PermMatrix;
  /** 称号 → 功能集合,供 can() O(1) 查询 */
  byActor: Map<Actor, Set<Perm>>;
  customized: boolean;
}

const g = globalThis as typeof globalThis & { __pgsPerms?: State };

function build(matrix: PermMatrix, customized: boolean): State {
  const byActor = new Map<Actor, Set<Perm>>(ACTORS.map((a) => [a, new Set<Perm>()]));
  for (const p of PERM_IDS) for (const a of matrix[p]) byActor.get(a)!.add(p);
  return { matrix, byActor, customized };
}

function state(): State {
  return (g.__pgsPerms ??= build(defaultMatrix(), false));
}

/** 当前生效的权限集合 */
export function permsFor(actor: Actor): Perm[] {
  return [...(state().byActor.get(actor) ?? [])];
}

export function actorCan(actor: Actor, perm: Perm): boolean {
  return state().byActor.get(actor)?.has(perm) === true;
}

export function currentMatrix(): { matrix: PermMatrix; defaults: PermMatrix; customized: boolean } {
  const s = state();
  return { matrix: s.matrix, defaults: defaultMatrix(), customized: s.customized };
}

/** 校验并规范化外部输入;非法输入抛 400,不变量项静默补齐 */
export function normalizeMatrix(input: unknown, strict: boolean): PermMatrix {
  const raw = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const defaults = defaultMatrix();
  const out = {} as PermMatrix;
  if (strict) {
    for (const k of Object.keys(raw)) if (!PERM_IDS.includes(k as Perm)) throw E.badRequest(`未知功能: ${k}`);
  }
  for (const def of PERM_DEFS) {
    const v = raw[def.id];
    if (v === undefined) {
      out[def.id] = defaults[def.id];
      continue;
    }
    if (!Array.isArray(v) || v.some((x) => !isActor(x))) {
      if (strict) throw E.badRequest(`功能 ${def.id} 的称号列表无效`);
      out[def.id] = defaults[def.id];
      continue;
    }
    const set = new Set<Actor>(v as Actor[]);
    set.add("admin");
    for (const a of ACTORS) {
      if (a === "admin") continue;
      if (set.has(a) && lockReason(def, a)) {
        if (strict) throw E.badRequest(`「${def.label}」不能授予 ${a}:${lockReason(def, a)}`);
        set.delete(a);
      }
    }
    out[def.id] = [...set].sort((a, b) => actorRank(a) - actorRank(b));
  }
  return out;
}

const same = (a: Actor[], b: Actor[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** 启动时(以及需要强制刷新时)从数据库加载 */
export async function loadPermissions(): Promise<void> {
  try {
    const [row] = await db.select().from(settings).where(eq(settings.key, KEY)).limit(1);
    const stored = (row?.value as { overrides?: unknown } | undefined)?.overrides;
    if (stored && typeof stored === "object") {
      const matrix = normalizeMatrix(stored, false);
      const d = defaultMatrix();
      g.__pgsPerms = build(matrix, PERM_IDS.some((p) => !same(matrix[p], d[p])));
      return;
    }
  } catch (e) {
    console.warn("[permissions] 读取权限配置失败,使用默认值:", (e as Error).message);
  }
  g.__pgsPerms = build(defaultMatrix(), false);
}

async function persist(overrides: Partial<PermMatrix> | null) {
  if (!overrides || !Object.keys(overrides).length) {
    await db.delete(settings).where(eq(settings.key, KEY));
    return;
  }
  const value = { overrides };
  await db
    .insert(settings)
    .values({ key: KEY, value, updatedAt: new Date() })
    .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: new Date() } });
}

/** 保存整张矩阵(只持久化与默认值不同的功能) */
export async function savePermissions(input: unknown): Promise<ReturnType<typeof currentMatrix>> {
  const matrix = normalizeMatrix(input, true);
  const d = defaultMatrix();
  const overrides: Partial<PermMatrix> = {};
  for (const p of PERM_IDS) if (!same(matrix[p], d[p])) overrides[p] = matrix[p];
  await persist(overrides);
  g.__pgsPerms = build(matrix, Object.keys(overrides).length > 0);
  return currentMatrix();
}

export async function resetPermissions(): Promise<ReturnType<typeof currentMatrix>> {
  await persist(null);
  g.__pgsPerms = build(defaultMatrix(), false);
  return currentMatrix();
}
