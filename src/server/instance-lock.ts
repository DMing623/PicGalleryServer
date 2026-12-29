// SPDX-License-Identifier: MIT
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * 单实例约束的运行时检测(O3):DATA_DIR/.instance.lock 记录 pid + hostname + 心跳。
 * 启动时发现别的进程仍在心跳 → 打印告警,readiness 里 checks.singleInstance.ok=false。
 */
const BEAT_MS = 15_000;
const STALE_MS = 45_000;
const g = globalThis as typeof globalThis & { __pgsLock?: { conflict: string | null; timer: ReturnType<typeof setInterval> | null } };
const S = (g.__pgsLock ??= { conflict: null, timer: null });

interface Lock { pid: number; host: string; at: number }

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export function instanceConflict(): string | null {
  return S.conflict;
}

export async function acquireInstanceLock(dataDir: string): Promise<void> {
  if (S.timer) return;
  const file = path.join(dataDir, ".instance.lock");
  const me = { pid: process.pid, host: os.hostname() };
  const read = async (): Promise<Lock | null> => fs.readFile(file, "utf8").then((t) => JSON.parse(t) as Lock).catch(() => null);
  const isOther = (l: Lock | null) =>
    !!l && (l.pid !== me.pid || l.host !== me.host) && Date.now() - l.at < STALE_MS && (l.host !== me.host || alive(l.pid));
  const beat = async () => {
    const cur = await read();
    if (isOther(cur)) {
      S.conflict = `另一个实例正在使用同一 DATA_DIR(${cur!.host}#${cur!.pid})`;
    } else {
      S.conflict = null;
      await fs.writeFile(file, JSON.stringify({ ...me, at: Date.now() })).catch(() => undefined);
    }
  };
  await beat();
  if (S.conflict) console.warn(`[instance] ⚠️ ${S.conflict}。本项目只支持单实例运行;如确知风险可设 ALLOW_MULTI_INSTANCE=1。`);
  S.timer = setInterval(() => void beat(), BEAT_MS);
  S.timer.unref();
}
