"use client";
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { GAME_IDS, GAME_LABELS, LEVEL_NAMES, MAX_LEVEL, gameParams, type GameId } from "@/lib/gate-games";
import { SEQ_MAX, SEQ_MIN, SIGNS } from "@/lib/zodiac";
import { useDialog } from "../DialogProvider";

interface GateConf {
  enabled: boolean;
  games: GameId[];
  level: number;
  passHours: number;
  sequence: number[];
  epoch: number;
}

const HOUR_PRESETS = [1, 6, 12, 24, 48, 72, 168];

function describe(game: GameId, level: number): string {
  const p = gameParams(game, level);
  if (game === "g2048") return `合成 ${p.goal} · ${p.sec} 秒`;
  if (game === "snake") return `${p.goal} 颗星果 · ${p.sec} 秒`;
  return `${p.goal} 分鱼获 · ${p.sec} 秒`;
}

/** 设置 → 入口:游客门禁开关、小游戏与难度、通行证时长、星座暗号顺序 */
export default function GateTab({ active = true }: { active?: boolean }) {
  const dlg = useDialog();
  const [saved, setSaved] = useState<GateConf | null>(null);
  const [g, setG] = useState<GateConf | null>(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!active || saved) return;
    // 首次打开:读取完整设置(含暗号;仅 settings 权限可见)。暗号为空时由服务端首次使用时随机生成,这里先触发一次生成
    api<{ gate: GateConf }>("/gate/config")
      .then((r) => {
        setSaved(r.gate);
        setG({ ...r.gate, sequence: [...r.gate.sequence] });
      })
      .catch((e) => setMsg((e as Error).message));
  }, [active, saved]);

  if (!g || !saved) return <p className="muted text-sm">{msg || "加载中…"}</p>;

  const dirty = JSON.stringify({ ...g, epoch: 0 }) !== JSON.stringify({ ...saved, epoch: 0 });
  const set = (p: Partial<GateConf>) => setG({ ...g, ...p });
  const seqOk = g.sequence.length >= SEQ_MIN && g.sequence.length <= SEQ_MAX;

  async function save() {
    if (!g) return;
    setBusy(true);
    setMsg("");
    try {
      const r = await api<{ gate: GateConf }>("/settings", { method: "PUT", json: { gate: { enabled: g.enabled, games: g.games, level: g.level, passHours: g.passHours, sequence: g.sequence } } });
      setSaved(r.gate);
      setG({ ...r.gate, sequence: [...r.gate.sequence] });
      setMsg("✓ 已保存,立即生效");
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function revoke() {
    const ok = await dlg.confirm({ title: "撤销所有游客通行证", message: "所有已通关 / 已点对暗号的游客会立即失效,需要重新通过入口。登录用户不受影响。", confirmText: "撤销", danger: true });
    if (!ok) return;
    try {
      const r = await api<{ epoch: number }>("/gate/revoke", { method: "POST" });
      setSaved({ ...saved!, epoch: r.epoch });
      setMsg("✓ 已撤销所有游客通行证");
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  function randomSeq() {
    const n = 5 + Math.floor(Math.random() * 3);
    const out: number[] = [];
    while (out.length < n) {
      const v = Math.floor(Math.random() * 12);
      if (v !== out[out.length - 1]) out.push(v);
    }
    set({ sequence: out });
  }

  return (
    <div className="space-y-4">
      <section className="panel rounded-2xl p-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="font-semibold">入口门禁</h2>
            <p className="muted mt-1 text-xs leading-relaxed">
              开启后,没有登录、也没有通行证的访客在主域名只会看到「小游戏 + 星座背景」入口页,看不到任何图库内容(含公开相册)。
              通关小游戏、或按暗号顺序点击背景里的星座,即可获得限时通行证并进入启动页与公开图库;成员/管理员点「我有许可」登录即可。
              关闭后恢复为游客直接浏览公开相册。
            </p>
          </div>
          <label className="flex shrink-0 items-center gap-2 text-sm">
            <input type="checkbox" checked={g.enabled} onChange={(e) => set({ enabled: e.target.checked })} />
            启用
          </label>
        </div>
      </section>

      <section className="panel rounded-2xl p-5">
        <h2 className="mb-3 font-semibold">小游戏与难度</h2>
        <div className="grid gap-2 sm:grid-cols-3">
          {GAME_IDS.map((id) => {
            const on = g.games.includes(id);
            return (
              <label key={id} className="flex cursor-pointer items-start gap-2 rounded-xl border border-line p-3 text-sm" style={on ? { borderColor: "var(--accent)" } : undefined}>
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={on}
                  onChange={(e) => {
                    const next = e.target.checked ? [...g.games, id] : g.games.filter((x) => x !== id);
                    if (next.length) set({ games: GAME_IDS.filter((x) => next.includes(x)) });
                  }}
                />
                <span>
                  <b>{GAME_LABELS[id].name}</b>
                  <span className="muted mt-0.5 block text-xs">{GAME_LABELS[id].brief}</span>
                </span>
              </label>
            );
          })}
        </div>
        <p className="muted mt-2 text-xs">至少保留一个;入口页里访客可以在已启用的游戏间自由切换。</p>

        <div className="mt-4 grid gap-2 sm:grid-cols-4">
          {Array.from({ length: MAX_LEVEL }, (_, i) => i + 1).map((lv) => (
            <button
              key={lv}
              className="btn !h-auto flex-col !items-start gap-1 !py-2 text-left"
              style={g.level === lv ? { background: "var(--accent)", color: "var(--accent-fg)", borderColor: "transparent" } : undefined}
              onClick={() => set({ level: lv })}
            >
              <b className="text-sm">{LEVEL_NAMES[lv]}</b>
              {g.games.map((id) => (
                <span key={id} className="text-[11px] opacity-80">{GAME_LABELS[id].name}:{describe(id, lv)}</span>
              ))}
            </button>
          ))}
        </div>
        <p className="muted mt-2 text-xs">难度同时作用于所有已启用的小游戏;通关记录由服务端重放核验,无法伪造。</p>
      </section>

      <section className="panel rounded-2xl p-5">
        <h2 className="mb-3 font-semibold">通行证</h2>
        <div className="flex flex-wrap items-center gap-2">
          {HOUR_PRESETS.map((h) => (
            <button key={h} className="btn !py-1 text-xs" style={g.passHours === h ? { background: "var(--accent)", color: "var(--accent-fg)", borderColor: "transparent" } : undefined} onClick={() => set({ passHours: h })}>
              {h >= 24 ? `${h / 24} 天` : `${h} 小时`}
            </button>
          ))}
          <label className="flex items-center gap-1 text-xs">
            自定义
            <input className="field !w-20 !py-1" type="number" min={1} max={168} value={g.passHours} onChange={(e) => set({ passHours: Math.min(168, Math.max(1, Math.round(Number(e.target.value) || 1))) })} />
            小时
          </label>
          <button className="btn !py-1 text-xs" onClick={() => void revoke()}>撤销所有游客通行证</button>
        </div>
        <p className="muted mt-2 text-xs">默认 24 小时(最长 7 天)。通行证存于访客浏览器 Cookie(HttpOnly、服务端签名)。</p>
      </section>

      <section className="panel rounded-2xl p-5">
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">星座暗号</h2>
          <div className="flex gap-2">
            <button className="btn !py-1 text-xs" onClick={randomSeq}>随机生成</button>
            <button className="btn !py-1 text-xs" disabled={!g.sequence.length} onClick={() => set({ sequence: g.sequence.slice(0, -1) })}>撤销一步</button>
            <button className="btn !py-1 text-xs" disabled={!g.sequence.length} onClick={() => set({ sequence: [] })}>清空</button>
          </div>
        </div>
        <p className="muted mb-3 text-xs leading-relaxed">
          入口页背景是缓缓旋转的黄道十二宫,点击任何星座都只会触发各自的星光特效,页面上没有任何提示。按下面的顺序连续点击即可直接放行(无需通关小游戏)。
          长度 {SEQ_MIN}~{SEQ_MAX} 个,可重复,<b>建议不少于 5 个</b>;同一 IP 连续猜错会被静默限制。点击下方星座按顺序追加。
        </p>
        <div className="mb-3 flex min-h-11 flex-wrap items-center gap-1.5 rounded-xl border border-line p-2">
          {g.sequence.length === 0 && <span className="muted text-xs">还没有暗号 —— 点击下面的星座依次添加</span>}
          {g.sequence.map((n, i) => (
            <span key={i} className="flex items-center gap-1 rounded-full px-2.5 py-1 text-xs" style={{ background: `${SIGNS[n].color}28`, border: `1px solid ${SIGNS[n].color}88` }}>
              <i className="not-italic opacity-60">{i + 1}</i>
              <span style={{ color: SIGNS[n].color }}>{SIGNS[n].glyph}</span>
              {SIGNS[n].name}
            </span>
          ))}
        </div>
        <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
          {SIGNS.map((s) => (
            <button key={s.id} className="btn !h-auto flex-col gap-0.5 !py-2" disabled={g.sequence.length >= SEQ_MAX} onClick={() => set({ sequence: [...g.sequence, s.id] })} title={s.name}>
              <span className="text-xl leading-none" style={{ color: s.color }}>{s.glyph}</span>
              <span className="text-xs">{s.name}</span>
            </button>
          ))}
        </div>
        {!seqOk && <p className="mt-2 text-xs text-red-600">暗号长度需要 {SEQ_MIN}~{SEQ_MAX} 个</p>}
      </section>

      <div className="flex items-center gap-3">
        <button className="btn btn-primary" disabled={busy || !dirty || !seqOk} onClick={() => void save()}>{busy ? "保存中…" : "保存入口设置"}</button>
        {dirty && <button className="btn" onClick={() => setG({ ...saved, sequence: [...saved.sequence] })}>放弃修改</button>}
        {msg && <span className="muted text-sm">{msg}</span>}
      </div>
    </div>
  );
}
