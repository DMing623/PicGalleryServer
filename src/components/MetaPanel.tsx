"use client";
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { memo, useMemo, useState } from "react";
import { AI_FIELDS, SUMMARY_GROUPS, VIDEO_FIELDS } from "@/lib/meta-labels";

type Scalar = string | number | null;
export interface Meta {
  summary: Record<string, Record<string, Scalar>>;
  ai: (Record<string, unknown> & { params: Record<string, string>; prompt: string | null; negativePrompt: string | null }) | null;
  video: Record<string, Scalar> | null;
  text: Record<string, string>;
  raw: Record<string, Record<string, string>>;
}

const has = (v: unknown) => v !== null && v !== undefined && v !== "";
/** 这些字段已在详情页「基本信息」中固定展示,不再在元数据区重复 */
const SHOWN_IN_BASICS = new Set(["file.format", "file.width", "file.height", "file.size"]);
const GROUP_TITLE: Record<string, string> = Object.fromEntries(SUMMARY_GROUPS.map((g) => [g.key, g.title]));
const FIELD_LABEL: Record<string, Record<string, string>> = Object.fromEntries(SUMMARY_GROUPS.map((g) => [g.key, Object.fromEntries(g.fields)]));
const FIELD_ORDER: Record<string, string[]> = Object.fromEntries(SUMMARY_GROUPS.map((g) => [g.key, g.fields.map(([k]) => k)]));

/** 复制到剪贴板:优先 Clipboard API,HTTP(非安全上下文)下回退到 textarea + execCommand */
async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 回退 */
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;top:0;left:0;opacity:0;pointer-events:none";
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

/** 值得提供复制按钮的字符串:较长,或含中文 / 空白分隔的文字(提示词、描述),排除纯数字与短标识 */
const CJK_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
function copyable(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const t = v.trim();
  if (t.length < 12) return CJK_RE.test(t) && t.length >= 4;
  return t.length >= 24 || CJK_RE.test(t) || /[,，;；\s]/.test(t);
}

/** 长文本:默认折叠成几行(不再嵌套滚动框),点「展开全部」显示完整内容 */
function TextBlock({ text, className = "", collapsedClass = "max-h-24" }: { text: string; className?: string; collapsedClass?: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 240 || text.split("\n").length > 5;
  return (
    <div>
      <div className={`whitespace-pre-wrap break-words ${className} ${long && !open ? `${collapsedClass} overflow-hidden` : ""}`} style={long && !open ? { WebkitMaskImage: "linear-gradient(#000 60%, transparent)", maskImage: "linear-gradient(#000 60%, transparent)" } : undefined}>
        {text}
      </div>
      {long && (
        <button className="mt-0.5 cursor-pointer text-[12px] underline" style={{ color: "var(--accent)" }} onClick={() => setOpen((o) => !o)}>
          {open ? "收起" : `展开全部(${text.length} 字符)`}
        </button>
      )}
    </div>
  );
}

function Row({ label, value }: { label: string; value: Scalar | undefined }) {
  const str = String(value);
  const canCopy = copyable(value);
  const long = typeof value === "string" && value.length > 240;
  return (
    <div className="flex gap-3 border-b border-line/40 py-1 text-[13px] last:border-0">
      <dt className="muted w-28 shrink-0 break-words">{label}</dt>
      <dd className="min-w-0 flex-1 break-words">{long ? <TextBlock text={str} /> : <span className="break-all">{str}</span>}</dd>
      {canCopy && (
        <span className="shrink-0 self-start">
          <Copy text={str} />
        </span>
      )}
    </div>
  );
}

/** 从 JSON 文本里挑出「像提示词 / 描述」的字符串叶子(含内嵌 JSON 字符串),各自提供复制 */
function jsonTextFields(raw: string): Array<{ path: string; value: string }> {
  const t = raw.trim();
  if (!(t.startsWith("{") || t.startsWith("["))) return [];
  const out: Array<{ path: string; value: string }> = [];
  const prose = (x: string) =>
    x.length >= 20 && /\p{L}/u.test(x) && !/^[A-Za-z0-9+/=_\-.:]{20,}$/.test(x) && !/^[0-9a-fA-F\s,]+$/.test(x);
  const walk = (v: unknown, path: string, depth: number) => {
    if (out.length >= 16 || depth > 4) return;
    if (typeof v === "string") {
      const tt = v.trim();
      if ((tt.startsWith("{") || tt.startsWith("[")) && tt.length > 2) {
        try {
          walk(JSON.parse(tt), path, depth + 1);
          return;
        } catch {
          /* 不是 JSON,当普通文本 */
        }
      }
      if (prose(v)) out.push({ path, value: v });
    } else if (Array.isArray(v)) {
      v.slice(0, 20).forEach((x, i) => walk(x, `${path}[${i}]`, depth + 1));
    } else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) walk(x, path ? `${path}.${k}` : k, depth + 1);
    }
  };
  try {
    walk(JSON.parse(t), "", 0);
  } catch {
    return [];
  }
  return out.map((f) => ({ ...f, path: f.path || "(文本)" }));
}

function TextEntry({ k, v }: { k: string; v: string }) {
  const fields = useMemo(() => jsonTextFields(v), [v]);
  // 只有一个字段且与原文几乎等长时没必要重复展示
  const showFields = fields.length > 0 && !(fields.length === 1 && fields[0].value.length >= v.length * 0.9);
  return (
    <div className="border-b border-line/40 py-1.5 text-[12px] last:border-0">
      <dt className="muted mb-0.5 flex flex-wrap items-center gap-2">
        <span className="break-all">{k}</span>
        <span className="opacity-60">{v.length} 字符</span>
        <Copy text={v} label="复制全部" />
      </dt>
      <dd>
        <TextBlock text={v} className="break-all" />
        {showFields && (
          <div className="mt-1.5 space-y-1.5 rounded-lg border border-line/50 p-2">
            <div className="muted text-[11px]">识别到的文本字段(可单独复制)</div>
            {fields.map((f, i) => (
              <div key={`${f.path}-${i}`}>
                <div className="muted mb-0.5 flex flex-wrap items-center gap-2 text-[11px]">
                  <span className="break-all">{f.path}</span>
                  <Copy text={f.value} />
                </div>
                <TextBlock text={f.value} />
              </div>
            ))}
          </div>
        )}
      </dd>
    </div>
  );
}

function Title({ children }: { children: React.ReactNode }) {
  return (
    <h4 className="mb-1 flex items-center gap-2 text-xs font-semibold uppercase tracking-wide" style={{ color: "var(--accent)" }}>
      {children}
    </h4>
  );
}

function Copy({ text, label = "复制" }: { text: string; label?: string }) {
  const [state, setState] = useState<"idle" | "ok" | "fail">("idle");
  return (
    <button
      type="button"
      className="chip cursor-pointer whitespace-nowrap"
      onClick={async () => {
        const ok = await writeClipboard(text);
        setState(ok ? "ok" : "fail");
        setTimeout(() => setState("idle"), 1400);
      }}
    >
      {state === "ok" ? "已复制" : state === "fail" ? "复制失败" : label}
    </button>
  );
}

/**
 * 元数据自动渲染(Memo 化):只展示文件里「实际存在」的字段并自动分组,不预设固定表单、不显示一片 N/A。
 * 必备条目(名称/备注/分辨率/相册/ID/上传时间/格式)由 Viewer 的「基本信息」固定提供。
 */
export default memo(function MetaPanel({ meta, kind }: { meta: Meta | null; kind: string }) {
  const parsed = useMemo(() => {
    if (!meta) return null;
    // 摘要:已知分组按预设顺序,未知分组/字段自动追加
    const groupKeys = [...SUMMARY_GROUPS.map((g) => g.key), ...Object.keys(meta.summary).filter((k) => !GROUP_TITLE[k])];
    const groups = groupKeys
      .map((gk) => {
        const src = meta.summary[gk] ?? {};
        const order = FIELD_ORDER[gk] ?? [];
        const keys = [...order.filter((k) => k in src), ...Object.keys(src).filter((k) => !order.includes(k))];
        const rows = keys
          .filter((k) => has(src[k]) && !SHOWN_IN_BASICS.has(`${gk}.${k}`))
          .map((k) => ({ k, label: FIELD_LABEL[gk]?.[k] ?? k, value: src[k] }));
        return { gk, title: GROUP_TITLE[gk] ?? gk, rows };
      })
      .filter((g) => g.rows.length > 0);

    const lat = meta.summary.gps?.latitude;
    const lon = meta.summary.gps?.longitude;
    const mapsLink =
      typeof lat === "number" && typeof lon === "number"
        ? `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=15/${lat}/${lon}`
        : null;

    const videoRows =
      kind === "video" && meta.video
        ? VIDEO_FIELDS.filter(([k]) => has(meta.video?.[k])).map(([k, l]) => ({ k, l, v: meta.video?.[k] }))
        : [];
    const ai = meta.ai;
    const aiRows = ai
      ? [
          ...AI_FIELDS.filter(([k]) => has(ai[k])).map(([k, l]) => [l, ai[k] as Scalar] as const),
          ...Object.entries(ai.params ?? {})
            .filter(([, v]) => has(v))
            .map(([k, v]) => [k, v] as const),
        ]
      : [];
    const textEntries = Object.entries(meta.text ?? {}).filter(([, v]) => has(v));
    const rawEntries = Object.entries(meta.raw ?? {}).filter(([, f]) => Object.keys(f).length > 0);
    const nothing = !groups.length && !videoRows.length && !ai && !textEntries.length && !rawEntries.length;

    return { groups, mapsLink, videoRows, ai, aiRows, textEntries, rawEntries, nothing };
  }, [meta, kind]);

  if (!parsed) return <p className="muted text-sm">元数据尚未生成(文件处理中或处理失败)。</p>;

  const { groups, mapsLink, videoRows, ai, aiRows, textEntries, rawEntries, nothing } = parsed;

  return (
    <div className="space-y-4">
      {groups.map((g) => (
        <section key={g.gk} className="cv-item">
          <Title>
            {g.title}
            {g.gk === "gps" && mapsLink && (
              <a href={mapsLink} target="_blank" rel="noreferrer" className="ml-1 normal-case underline">地图 ↗</a>
            )}
          </Title>
          <dl>
            {g.rows.map((r) => (
              <Row key={r.k} label={r.label} value={r.value} />
            ))}
          </dl>
        </section>
      ))}

      {videoRows.length > 0 && (
        <section className="cv-item">
          <Title>视频流</Title>
          <dl>
            {videoRows.map((r) => (
              <Row key={r.k} label={r.l} value={r.v} />
            ))}
          </dl>
        </section>
      )}

      {ai && (
        <section className="cv-item">
          <Title>
            AI 生成信息 <span className="chip normal-case">{String(ai.tool)}</span>
          </Title>
          <div className="space-y-2">
            {([["prompt", "提示词"], ["negativePrompt", "负面提示词"]] as const)
              .filter(([k]) => has(ai[k]))
              .map(([k, label]) => (
                <div key={k}>
                  <div className="muted mb-0.5 flex items-center gap-2 text-[12px]">
                    {label} <Copy text={String(ai[k])} />
                  </div>
                  <div className="panel rounded-lg p-2 text-[12px]">
                    <TextBlock text={String(ai[k])} collapsedClass="max-h-40" />
                  </div>
                </div>
              ))}
            {aiRows.length > 0 && (
              <dl>
                {aiRows.map(([l, v]) => (
                  <Row key={l} label={l} value={v} />
                ))}
              </dl>
            )}
          </div>
        </section>
      )}

      {(textEntries.length > 0 || rawEntries.length > 0) && (
        <section className="cv-item">
          <Title>原始元数据</Title>
          {textEntries.length > 0 && (
            <details className="panel mb-1.5 rounded-lg px-3 py-1.5">
              <summary className="cursor-pointer text-[13px]">文本块 / 隐写 ({textEntries.length})</summary>
              <dl className="mt-1">
                {textEntries.map(([k, v]) => (
                  <TextEntry key={k} k={k} v={v} />
                ))}
              </dl>
            </details>
          )}
          {rawEntries.map(([sec, fields]) => (
            <details key={sec} className="panel mb-1.5 rounded-lg px-3 py-1.5">
              <summary className="cursor-pointer text-[13px]">{sec} ({Object.keys(fields).length})</summary>
              <dl className="mt-1">
                {Object.entries(fields).map(([k, v]) => (
                  <Row key={k} label={k} value={v} />
                ))}
              </dl>
            </details>
          ))}
        </section>
      )}

      {nothing && <p className="muted text-[13px]">这个文件没有携带额外的元数据(相机 / AI 生成信息 / 工作流等),因此只显示上面的基本信息。</p>}
    </div>
  );
});
