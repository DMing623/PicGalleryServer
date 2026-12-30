"use client";
// SPDX-License-Identifier: MIT

import { useEffect, useMemo, useRef, useState } from "react";
import { api, qs } from "@/lib/api";
import { addDaysYmd, daysInMonth, ymdOfInstant } from "@/lib/tzday";
import { Sheet } from "./Favorites";

interface DaysResp {
  month: string;
  days: Record<string, number>;
  min: string | null;
  max: string | null;
}

const pad = (n: number) => String(n).padStart(2, "0");
const WEEK = ["日", "一", "二", "三", "四", "五", "六"];

/** 区间文案:同一天只显示一个日期 */
export function rangeLabel(from?: string, to?: string): string {
  if (!from) return "全部时间";
  if (!to || to === from) return from;
  return `${from} ~ ${to}`;
}

/**
 * 图库「上传时间」视图的时间线日历:以「天」为最小单位。
 * 点一个日期 = 起点,再点另一个日期 = 终点(自动排序),点「确定」生效;再次点击重新开始。
 * 每天右下数字是该日(站点时区)上传的文件数;顶部有 今天 / 近 7 天 / 近 30 天 / 本月 / 全部时间 快捷项(点击即生效)。
 * 数据来自 GET /media-days(只统计当前身份可见的文件)。
 */
export default function TimelinePicker({
  tz,
  from,
  to,
  onApply,
  onClose,
  album,
}: {
  tz: string;
  /** 在相册范围内打开时只统计该相册(F4) */
  album?: string;
  from?: string;
  to?: string;
  /** from/to 缺省 = 全部时间;均为站点时区的 YYYY-MM-DD(闭区间) */
  onApply: (from?: string, to?: string) => void;
  onClose: () => void;
}) {
  const [now] = useState(() => Date.now());
  const today = useMemo(() => ymdOfInstant(now, tz), [now, tz]);
  const startYmd = from || today;
  const [ym, setYm] = useState<{ y: number; m: number }>({ y: Number(startYmd.slice(0, 4)), m: Number(startYmd.slice(5, 7)) });
  const [a, setA] = useState<string | null>(from ?? null);
  const [b, setB] = useState<string | null>(from ? (to ?? from) : null);
  const [days, setDays] = useState<Record<string, number>>({});
  const [bounds, setBounds] = useState<{ min: string | null; max: string | null }>({ min: null, max: null });
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const cache = useRef(new Map<string, DaysResp>());

  const key = `${ym.y}-${pad(ym.m)}`;
  useEffect(() => {
    let dead = false;
    const hit = cache.current.get(key);
    if (hit) {
      setDays(hit.days);
      setBounds({ min: hit.min, max: hit.max });
      setLoading(false);
      return;
    }
    setLoading(true);
    api<DaysResp>(`/media-days${qs({ month: key, by: "upload", tz, album })}`)
      .then((r) => {
        if (dead) return;
        cache.current.set(key, r);
        setDays(r.days);
        setBounds({ min: r.min, max: r.max });
        setErr("");
      })
      .catch((e) => !dead && setErr((e as Error).message))
      .finally(() => !dead && setLoading(false));
    return () => {
      dead = true;
    };
  }, [key, tz, album]);

  const minYmd = bounds.min ? ymdOfInstant(Date.parse(bounds.min), tz) : null;
  const maxYmd = bounds.max ? ymdOfInstant(Date.parse(bounds.max), tz) : null;
  const curYear = Number(today.slice(0, 4));
  const yLo = Math.min(minYmd ? Number(minYmd.slice(0, 4)) : curYear, ym.y);
  const yHi = Math.max(maxYmd ? Number(maxYmd.slice(0, 4)) : curYear, curYear, ym.y);
  const years: number[] = [];
  for (let y = yHi; y >= yLo; y--) years.push(y);

  function shift(delta: number) {
    setYm((p) => {
      const t = p.y * 12 + (p.m - 1) + delta;
      return { y: Math.floor(t / 12), m: (t % 12) + 1 };
    });
  }
  const canPrev = !minYmd || key > minYmd.slice(0, 7);
  const canNext = !maxYmd || key < (maxYmd > today ? maxYmd : today).slice(0, 7);

  function tap(ymd: string) {
    if (a && !b) {
      if (ymd < a) {
        setB(a);
        setA(ymd);
      } else setB(ymd);
    } else {
      setA(ymd);
      setB(null);
    }
  }

  function preset(f: string | undefined, t: string | undefined) {
    onApply(f, t);
  }

  const lo = a && b ? (a < b ? a : b) : a;
  const hi = a && b ? (a < b ? b : a) : a;
  const first = new Date(Date.UTC(ym.y, ym.m - 1, 1)).getUTCDay();
  const n = daysInMonth(ym.y, ym.m);
  const cells: Array<string | null> = [...Array.from({ length: first }, () => null), ...Array.from({ length: n }, (_, i) => `${key}-${pad(i + 1)}`)];
  const monthTotal = Object.values(days).reduce((s, v) => s + v, 0);
  const applyFrom = lo ?? undefined;
  const applyTo = hi ?? undefined;

  return (
    <Sheet
      title="按上传时间浏览"
      wide
      onClose={onClose}
      footer={
        <>
          <span className="muted min-w-0 flex-1 truncate text-xs">{lo ? `已选:${rangeLabel(lo, hi ?? lo)}${a && !b ? "(再点一天可选区间)" : ""}` : "点选日期,可选单天或区间"}</span>
          <button className="btn text-sm" onClick={onClose}>
            取消
          </button>
          <button className="btn btn-primary text-sm" disabled={!lo} onClick={() => onApply(applyFrom, applyTo)}>
            确定
          </button>
        </>
      }
    >
      <div className="mb-2 flex flex-wrap gap-1.5">
        <button className="btn !px-2.5 !py-1 text-xs" onClick={() => preset(today, today)}>
          今天
        </button>
        <button className="btn !px-2.5 !py-1 text-xs" onClick={() => preset(addDaysYmd(today, -6), today)}>
          近 7 天
        </button>
        <button className="btn !px-2.5 !py-1 text-xs" onClick={() => preset(addDaysYmd(today, -29), today)}>
          近 30 天
        </button>
        <button className="btn !px-2.5 !py-1 text-xs" onClick={() => preset(`${today.slice(0, 7)}-01`, `${today.slice(0, 7)}-${pad(daysInMonth(curYear, Number(today.slice(5, 7))))}`)}>
          本月
        </button>
        <button className={`btn !px-2.5 !py-1 text-xs ${!from ? "btn-primary" : ""}`} onClick={() => preset(undefined, undefined)}>
          全部时间
        </button>
      </div>

      <div className="mb-1.5 flex items-center gap-1.5">
        <button className="btn !px-2.5 !py-1" onClick={() => shift(-1)} disabled={!canPrev} aria-label="上个月">
          ‹
        </button>
        <select className="field compact-field !w-auto flex-1" value={ym.y} onChange={(e) => setYm((p) => ({ ...p, y: Number(e.target.value) }))} aria-label="年份">
          {years.map((y) => (
            <option key={y} value={y}>
              {y} 年
            </option>
          ))}
        </select>
        <select className="field compact-field !w-auto flex-1" value={ym.m} onChange={(e) => setYm((p) => ({ ...p, m: Number(e.target.value) }))} aria-label="月份">
          {Array.from({ length: 12 }, (_, i) => (
            <option key={i} value={i + 1}>
              {i + 1} 月
            </option>
          ))}
        </select>
        <button className="btn !px-2.5 !py-1" onClick={() => shift(1)} disabled={!canNext} aria-label="下个月">
          ›
        </button>
      </div>

      <div className="cal-grid muted mb-1 text-center text-[11px]">
        {WEEK.map((w) => (
          <span key={w}>{w}</span>
        ))}
      </div>
      <div className="cal-grid" style={{ opacity: loading ? 0.55 : 1, transition: "opacity .15s" }}>
        {cells.map((ymd, i) => {
          if (!ymd) return <span key={`p${i}`} className="cal-day pad" />;
          const c = days[ymd.slice(8)] ?? 0;
          const edge = ymd === lo || ymd === hi;
          const inside = !!lo && !!hi && ymd > lo && ymd < hi;
          return (
            <button
              key={ymd}
              type="button"
              className={`cal-day ${c === 0 ? "empty" : ""} ${edge ? "edge" : inside ? "in" : ""} ${ymd === today ? "today" : ""}`}
              onClick={() => tap(ymd)}
              aria-pressed={edge}
              aria-label={`${ymd}${c ? `,${c} 个文件` : ",无文件"}`}
            >
              {Number(ymd.slice(8))}
              {c > 0 && <small>{c > 999 ? "999+" : c}</small>}
            </button>
          );
        })}
      </div>
      <p className="muted mt-2 text-center text-[11px]">{err ? <span className="text-red-600">{err}</span> : loading ? "加载中…" : `${ym.y} 年 ${ym.m} 月共 ${monthTotal} 个文件 · 按站点时区(${tz})计算每天`}</p>
    </Sheet>
  );
}
