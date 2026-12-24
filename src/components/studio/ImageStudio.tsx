"use client";
// SPDX-License-Identifier: MIT

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { computeSize, LIMITS, RATIOS, RESOLUTIONS, type ImageGenConfigDto, type RefInfo, type Resolution, type TaskDto } from "@/lib/imagegen";
import { api } from "@/lib/api";
import AlbumField, { type AlbumFieldItem } from "../AlbumField";
import { useApp } from "../AppProvider";
import { useDialog } from "../DialogProvider";
import { Switch } from "../settings/ui";
import { Chips, Field, Modal, Stepper, Thumb, refThumb } from "./parts";
import RefPicker from "./RefPicker";
import TaskCard, { type TaskAction } from "./TaskCard";

const DRAFT_KEY = "pgs-studio-draft";

const EMPTY = {
  prompt: "",
  model: "",
  ratio: "auto",
  res: "1K" as Resolution,
  custom: "",
  useCustom: false,
  quality: "",
  background: "",
  outputFormat: "",
  n: 1,
  extra: "",
  fixedRefs: [] as RefInfo[],
  batch: false,
  poolAlbum: "",
  poolRecursive: false,
  perRound: 1,
  rounds: 1,
  concurrency: 2,
  targetAlbum: "",
  saveNote: true,
};
type Draft = typeof EMPTY;

export default function ImageStudio({ active = true }: { active?: boolean }) {
  const { me, loading, can } = useApp();
  const dialog = useDialog();
  const allowed = !!me?.user && can("settings");

  const [cfg, setCfg] = useState<ImageGenConfigDto | null>(null);
  const [conn, setConn] = useState({ baseUrl: "", apiKey: "" });
  const [connOpen, setConnOpen] = useState(false);
  const [connMsg, setConnMsg] = useState("");
  const [models, setModels] = useState<string[] | null>(null);
  const [modelOpen, setModelOpen] = useState(false);
  const [modelFilter, setModelFilter] = useState("");
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");

  const [d, setD] = useState<Draft>(EMPTY);
  const [restored, setRestored] = useState(false);
  const set = useCallback((patch: Partial<Draft>) => setD((p) => ({ ...p, ...patch })), []);

  const [albums, setAlbums] = useState<AlbumFieldItem[]>([]);
  const [picker, setPicker] = useState(false);
  const [viewing, setViewing] = useState<string | null>(null);
  const [tasks, setTasks] = useState<TaskDto[]>([]);
  const lastJson = useRef("");
  const fileRef = useRef<HTMLInputElement>(null);
  const tasksRef = useRef<HTMLElement>(null);

  // 表单草稿存本地,刷新页面不丢
  useEffect(() => {
    try {
      const saved = localStorage.getItem(DRAFT_KEY);
      if (saved) setD({ ...EMPTY, ...JSON.parse(saved) });
    } catch {
      /* 忽略损坏的草稿 */
    }
    setRestored(true);
  }, []);
  useEffect(() => {
    if (!restored) return;
    const t = setTimeout(() => localStorage.setItem(DRAFT_KEY, JSON.stringify(d)), 300);
    return () => clearTimeout(t);
  }, [d, restored]);

  const refresh = useCallback(async () => {
    const r = await api<{ tasks: TaskDto[] }>("/imagegen/tasks");
    const json = JSON.stringify(r.tasks);
    if (json !== lastJson.current) {
      lastJson.current = json;
      setTasks(r.tasks);
    }
  }, []);

  useEffect(() => {
    if (!active || !allowed) return;
    api<ImageGenConfigDto>("/imagegen/config")
      .then((c) => {
        setCfg(c);
        setConn({ baseUrl: c.baseUrl, apiKey: "" });
        if (!c.baseUrl) setConnOpen(true);
      })
      .catch((e) => setErr(e.message));
    api<{ albums: AlbumFieldItem[] }>("/albums").then((r) => setAlbums(r.albums)).catch(() => undefined);
    void refresh().catch(() => undefined);
  }, [active, allowed, refresh]);

  const anyRunning = tasks.some((t) => t.status === "running");
  useEffect(() => {
    if (!active || !allowed || !anyRunning) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      if (!document.hidden) await refresh().catch(() => undefined);
      if (!stop) timer = setTimeout(tick, 1500);
    };
    timer = setTimeout(tick, 1500);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [active, allowed, anyRunning, refresh]);

  async function guard(name: string, fn: () => Promise<void>) {
    setBusy(name);
    setErr("");
    try {
      await fn();
    } catch (e) {
      setErr((e as Error).message);
      await dialog.alert((e as Error).message, "操作失败");
    } finally {
      setBusy("");
    }
  }

  const saveConn = () =>
    guard("save", async () => {
      const c = await api<ImageGenConfigDto>("/imagegen/config", { method: "PUT", json: { ...conn, model: d.model } });
      setCfg(c);
      setConn({ baseUrl: c.baseUrl, apiKey: "" });
      setConnMsg("已保存");
    });

  const fetchModels = () =>
    guard("models", async () => {
      const r = await api<{ models: string[] }>("/imagegen/models", { method: "POST", json: conn });
      setModels(r.models);
      setModelFilter("");
      setModelOpen(true);
      setConnMsg(`连接成功,共 ${r.models.length} 个模型`);
    });

  function pickModel(m: string) {
    set({ model: m });
    setModelOpen(false);
    void api("/imagegen/config", { method: "PUT", json: { model: m } }).catch(() => undefined);
  }

  const upload = (list: FileList | null) => {
    const files = Array.from(list ?? []).slice(0, LIMITS.refsPerRequest - d.fixedRefs.length);
    if (!files.length) return;
    void guard("upload", async () => {
      const form = new FormData();
      for (const f of files) form.append("file", f, f.name);
      const r = await api<{ refs: RefInfo[] }>("/imagegen/refs", { method: "POST", body: form });
      setD((p) => ({ ...p, fixedRefs: [...p.fixedRefs, ...r.refs].slice(0, LIMITS.refsPerRequest) }));
    });
  };

  const size = d.useCustom ? d.custom.trim().replace(/[×*X]/g, "x") : computeSize(d.ratio, d.res);
  const model = d.model || cfg?.model || "";

  const submit = () =>
    guard("submit", async () => {
      await api("/imagegen/tasks", {
        method: "POST",
        json: {
          ...d,
          model,
          size,
          rounds: d.rounds,
          poolAlbum: d.batch ? d.poolAlbum || "_unsorted" : "",
        },
      });
      await refresh();
      // 单栏布局时任务列表在表单下方:提交后滚过去;双栏时列表本就吸附在视野内
      if (window.innerWidth < 1024) tasksRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      else tasksRef.current?.scrollTo({ top: 0 });
    });

  const onAction = useCallback(
    async (a: TaskAction, t: TaskDto) => {
      const p = t.params;
      if (a === "reuse") {
        set({
          prompt: p.prompt,
          model: p.model,
          custom: p.size,
          useCustom: !!p.size,
          ratio: "auto",
          quality: p.quality,
          background: p.background,
          outputFormat: p.outputFormat,
          n: p.n,
          extra: p.extra,
          fixedRefs: p.fixedRefs,
          batch: !!p.poolAlbum,
          poolAlbum: p.poolAlbum === "_unsorted" ? "" : p.poolAlbum,
          poolRecursive: p.poolRecursive,
          perRound: p.perRound,
          rounds: p.rounds,
          concurrency: p.concurrency,
          targetAlbum: p.targetAlbum,
          saveNote: p.saveNote,
        });
        window.scrollTo({ top: 0, behavior: "smooth" });
        return;
      }
      if (a === "delete" && !(await dialog.confirm({ title: "删除任务记录?", message: "只删除记录,已生成的图片仍保留在图库里。", danger: true, confirmText: "删除" }))) return;
      try {
        await api(`/imagegen/tasks/${t.id}${a === "delete" ? "" : `/${a}`}`, { method: a === "delete" ? "DELETE" : "POST" });
        await refresh();
        if (a === "cancel") setTimeout(() => void refresh(), 500);
      } catch (e) {
        await dialog.alert((e as Error).message, "操作失败");
      }
    },
    [dialog, refresh, set],
  );

  if (loading) return <p className="muted py-10 text-center text-sm">加载中…</p>;
  if (!allowed) {
    return (
      <div className="panel mx-auto mt-10 max-w-md rounded-3xl p-10 text-center">
        <p className="font-medium">需要管理员权限</p>
        <Link href="/login" prefetch className="btn btn-primary mt-4">去登录</Link>
      </div>
    );
  }

  const shownModels = (models ?? []).filter((m) => m.toLowerCase().includes(modelFilter.toLowerCase()));

  return (
    <div className="mx-auto max-w-6xl space-y-3 px-3 lg:grid lg:grid-cols-[minmax(0,440px)_minmax(0,1fr)] lg:items-start lg:gap-4 lg:space-y-0">
      <div className="space-y-3">
        <section className="panel space-y-3 rounded-2xl p-3">
          <button type="button" className="flex w-full items-center gap-2 text-left" aria-expanded={connOpen} onClick={() => setConnOpen((v) => !v)}>
            <span className="flex-1 text-sm font-semibold">接口设置</span>
            <span className="muted max-w-[60%] truncate text-xs">{cfg?.baseUrl || "未配置"} {connOpen ? "▴" : "▾"}</span>
          </button>
          {connOpen && (
            <>
              <Field label="接口地址" hint="OpenAI 兼容,支持 http / https">
                <input className="field" placeholder="https://api.openai.com/v1" value={conn.baseUrl} onChange={(e) => setConn({ ...conn, baseUrl: e.target.value })} />
              </Field>
              <Field label="API Key" hint={cfg?.hasKey ? `已保存 ${cfg.keyHint},留空表示不修改` : "仅保存在服务端(加密)"}>
                <input className="field" type="password" autoComplete="off" placeholder="sk-..." value={conn.apiKey} onChange={(e) => setConn({ ...conn, apiKey: e.target.value })} />
              </Field>
              <div className="flex items-center gap-2">
                <button type="button" className="btn btn-primary" disabled={!!busy || !conn.baseUrl.trim()} onClick={saveConn}>保存</button>
                <button type="button" className="btn" disabled={!!busy || !conn.baseUrl.trim()} onClick={fetchModels}>测试并获取模型</button>
                <span className="muted text-xs">{connMsg}</span>
              </div>
            </>
          )}
        </section>

        <section className="panel space-y-3 rounded-2xl p-3">
          <Field label="提示词">
            <textarea className="field min-h-28 resize-y" placeholder="描述想生成的画面…" value={d.prompt} maxLength={LIMITS.prompt} onChange={(e) => set({ prompt: e.target.value })} />
          </Field>
          <Field label="模型">
            <div className="flex gap-2">
              <input className="field" placeholder="如 gpt-image-1" value={model} onChange={(e) => set({ model: e.target.value })} aria-label="模型名称" />
              <button type="button" className="btn shrink-0" disabled={!!busy} onClick={fetchModels}>{busy === "models" ? "获取中…" : "模型列表"}</button>
            </div>
          </Field>

          <Field label="参考图(图生图)" hint={`固定参考图,最多 ${LIMITS.refsPerRequest} 张`}>
            <div className="flex flex-wrap gap-1.5">
              {d.fixedRefs.map((r) => (
                <span key={r.ref} className="relative h-16 w-16 overflow-hidden rounded-xl" title={r.name}>
                  <Thumb src={refThumb(r.ref)} alt={r.name} />
                  <button type="button" className="absolute right-0.5 top-0.5 h-5 w-5 rounded-full bg-black/60 text-[11px] text-white" aria-label={`移除 ${r.name}`} onClick={() => set({ fixedRefs: d.fixedRefs.filter((x) => x.ref !== r.ref) })}>✕</button>
                </span>
              ))}
            </div>
            <div className="flex gap-2">
              <button type="button" className="btn" disabled={!!busy || d.fixedRefs.length >= LIMITS.refsPerRequest} onClick={() => fileRef.current?.click()}>{busy === "upload" ? "上传中…" : "本地上传"}</button>
              <button type="button" className="btn" disabled={d.fixedRefs.length >= LIMITS.refsPerRequest} onClick={() => setPicker(true)}>从相册选择</button>
              <input ref={fileRef} type="file" accept="image/*" multiple hidden onChange={(e) => { upload(e.target.files); e.target.value = ""; }} />
            </div>
          </Field>

          <div className="flex items-center justify-between gap-2">
            <div className="text-xs font-semibold">批量抽图<span className="muted ml-2 font-normal">每次请求从相册随机抽参考图</span></div>
            <Switch checked={d.batch} onChange={(v) => set({ batch: v })} label="批量抽图" />
          </div>
          {d.batch && (
            <div className="space-y-2">
              <AlbumField albums={albums} value={d.poolAlbum} onChange={(v) => set({ poolAlbum: v })} rootLabel="未归类" title="选择参考图文件夹" allowReadonly />
              <div className="flex flex-wrap items-center gap-3">
                <span className="text-xs">每次抽取</span>
                <Stepper label="每次抽取张数" value={d.perRound} min={1} max={LIMITS.refsPerRequest} onChange={(v) => set({ perRound: v })} />
                <span className="text-xs">包含子相册</span>
                <Switch checked={d.poolRecursive} onChange={(v) => set({ poolRecursive: v })} label="包含子相册" />
              </div>
            </div>
          )}
          <div className="flex flex-wrap gap-4">
            <Field label="任务批次" hint="请求次数">
              <Stepper label="任务批次" value={d.rounds} min={1} max={LIMITS.rounds} onChange={(v) => set({ rounds: v })} />
            </Field>
            <Field label="并发数">
              <Stepper label="并发数" value={d.concurrency} min={1} max={LIMITS.concurrency} onChange={(v) => set({ concurrency: v })} />
            </Field>
            <Field label="每次张数" hint="n">
              <Stepper label="每次张数" value={d.n} min={1} max={LIMITS.n} onChange={(v) => set({ n: v })} />
            </Field>
          </div>
        </section>

        <section className="panel space-y-3 rounded-2xl p-3">
          <Field label="尺寸比例" hint={size ? `实际请求 ${size}` : "由模型决定"}>
            <Chips label="尺寸比例" value={d.useCustom ? "custom" : d.ratio} options={[...RATIOS.map((r) => [r, r === "auto" ? "自动" : r] as const), ["custom", "自定义"] as const]} onChange={(v) => set(v === "custom" ? { useCustom: true } : { useCustom: false, ratio: v })} />
            {d.useCustom && <input className="field" placeholder="宽x高,如 1280x720" aria-label="自定义尺寸" value={d.custom} onChange={(e) => set({ custom: e.target.value })} />}
          </Field>
          {!d.useCustom && d.ratio !== "auto" && (
            <Field label="分辨率" hint="高分辨率需模型支持">
              <Chips label="分辨率" value={d.res} options={RESOLUTIONS.map((r) => [r, r] as const)} onChange={(v) => set({ res: v as Resolution })} />
            </Field>
          )}
          <Field label="质量">
            <Chips label="质量" value={d.quality} options={[["", "默认"], ["auto", "auto"], ["low", "低"], ["medium", "中"], ["high", "高"], ["hd", "hd"]]} onChange={(v) => set({ quality: v })} />
          </Field>
          <Field label="背景">
            <Chips label="背景" value={d.background} options={[["", "默认"], ["auto", "auto"], ["transparent", "透明"], ["opaque", "不透明"]]} onChange={(v) => set({ background: v })} />
          </Field>
          <Field label="输出格式">
            <Chips label="输出格式" value={d.outputFormat} options={[["", "默认"], ["png", "PNG"], ["jpeg", "JPEG"], ["webp", "WebP"]]} onChange={(v) => set({ outputFormat: v })} />
          </Field>
          <Field label="附加参数" hint="JSON,并入请求体(供兼容接口使用)">
            <input className="field font-mono" placeholder='{"moderation":"low"}' value={d.extra} onChange={(e) => set({ extra: e.target.value })} aria-label="附加参数" />
          </Field>
          <Field label="保存到">
            <AlbumField albums={albums} value={d.targetAlbum} onChange={(v) => set({ targetAlbum: v })} rootLabel="未归类(默认)" title="生成结果保存到哪个相册" />
          </Field>
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs">把提示词写入图片备注<span className="muted ml-1">(备注对能看到图片的人可见)</span></span>
            <Switch checked={d.saveNote} onChange={(v) => set({ saveNote: v })} label="把提示词写入图片备注" />
          </div>
          <button type="button" className="btn btn-primary w-full !py-2.5" disabled={!!busy || !d.prompt.trim() || !model || !cfg?.baseUrl} onClick={submit}>
            {busy === "submit" ? "提交中…" : d.rounds > 1 ? `开始批量生成(${d.rounds} 批)` : "开始生成"}
          </button>
          {!cfg?.baseUrl && <p className="muted text-center text-xs">请先在「接口设置」里保存接口地址</p>}
          {err && <p className="text-center text-xs text-red-600">{err}</p>}
        </section>
      </div>

      <section ref={tasksRef} className="min-w-0 scroll-mt-12 space-y-3 lg:sticky lg:top-12 lg:max-h-[calc(100vh-112px)] lg:overflow-y-auto" aria-label="生成任务">
        {!tasks.length && <p className="muted panel rounded-2xl py-16 text-center text-sm">还没有任务。任务在服务器上执行,关闭或刷新页面不影响进度。</p>}
        {tasks.map((t) => (
          <TaskCard key={t.id} task={t} onAction={onAction} onView={setViewing} />
        ))}
      </section>

      {picker && (
        <RefPicker albums={albums} initial={d.fixedRefs} max={LIMITS.refsPerRequest} onClose={() => setPicker(false)} onConfirm={(refs) => { set({ fixedRefs: refs }); setPicker(false); }} />
      )}
      {modelOpen && (
        <Modal title="选择模型" onClose={() => setModelOpen(false)}>
          <div className="space-y-2">
            <input className="field" placeholder="筛选模型名称" aria-label="筛选模型" value={modelFilter} onChange={(e) => setModelFilter(e.target.value)} />
            {shownModels.map((m) => (
              <button key={m} type="button" className={`btn w-full !justify-start ${m === model ? "btn-primary" : ""}`} onClick={() => pickModel(m)}>
                <span className="truncate">{m}</span>
              </button>
            ))}
            {!shownModels.length && <p className="muted py-6 text-center text-sm">没有匹配的模型</p>}
          </div>
        </Modal>
      )}
      {viewing && (
        <Modal
          title="生成结果"
          onClose={() => setViewing(null)}
          footer={
            <div className="flex justify-end gap-2">
              <button type="button" className="btn" onClick={() => { const ref = `m:${viewing}`; if (!d.fixedRefs.some((r) => r.ref === ref)) set({ fixedRefs: [...d.fixedRefs, { ref, name: "生成结果" }].slice(-LIMITS.refsPerRequest) }); setViewing(null); }}>设为参考图</button>
              <a className="btn btn-primary" href={`/api/v1/media/${viewing}/file`} target="_blank" rel="noreferrer">查看原图</a>
            </div>
          }
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={`/api/v1/media/${viewing}/preview`} alt="生成结果预览" className="mx-auto max-h-[65vh] rounded-xl object-contain" />
        </Modal>
      )}
    </div>
  );
}
