"use client";
// SPDX-License-Identifier: MIT

import { Icon } from "../Icon";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { computeSize, HISTORY_KEEP, LIMITS, RATIOS, REF_MB, REF_TOTAL_MB, RESOLUTIONS, type ImageGenConfigDto, type ModelGroup, type ProfileDto, type RefInfo, type Resolution, type TaskDto } from "@/lib/imagegen";
import { api } from "@/lib/api";
import AlbumField, { type AlbumFieldItem } from "../AlbumField";
import { PromptPicker, SaveToLibrary } from "../prompts/dialogs";
import { takeStudioPrompt, takeStudioRef } from "../prompts/handoff";
import { navigateApp, useApp } from "../AppProvider";
import { useDialog } from "../DialogProvider";
import { Switch } from "../settings/ui";
import { Chips, Dropdown, Field, Modal, ProcImg, Stepper, Thumb, refThumb } from "./parts";
import RefPicker from "./RefPicker";
import TaskCard, { type TaskAction } from "./TaskCard";

const DRAFT_KEY = "pgs-studio-draft";

const EMPTY = {
  prompt: "",
  /** 提示词来自哪条 Prompt 记录(用于「覆盖 / 分支」保存) */
  promptId: "",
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
  usePool: false,
  targetCount: 0,
  fallbackIds: [] as string[],
  poolAlbum: "",
  poolRecursive: false,
  perRound: 1,
  rounds: 1,
  concurrency: 2,
  targetAlbum: "",
  saveNote: true,
};
type Draft = typeof EMPTY;

/** 拖拽内容是否包含文件(拖动页面内文字 / 链接时不响应) */
function hasFiles(dt: DataTransfer | null): boolean {
  return !!dt && Array.from(dt.types).includes("Files");
}

export default function ImageStudio({ active = true }: { active?: boolean }) {
  const { me, loading, can } = useApp();
  const dialog = useDialog();
  const allowed = !!me?.user && can("imagegen");

  const [cfg, setCfg] = useState<ImageGenConfigDto | null>(null);
  /** 接口配置编辑表单:id 为空 = 正在新建 */
  const [conn, setConn] = useState({ id: "", name: "", baseUrl: "", apiKey: "", models: "" });
  const [connOpen, setConnOpen] = useState(false);
  const [connMsg, setConnMsg] = useState("");
  const [groups, setGroups] = useState<ModelGroup[] | null>(null);
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  const [modelOpen, setModelOpen] = useState(false);
  const [modelFilter, setModelFilter] = useState("");
  const [histOpen, setHistOpen] = useState(false);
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
  const [dragOver, setDragOver] = useState(false);
  const [dropNote, setDropNote] = useState("");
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

  // Prompt 记录页点「去生图」带过来的提示词:只填文本框,其它参数保持原样(须在草稿恢复之后,否则会被覆盖)
  useEffect(() => {
    if (!restored || !active) return;
    const handoff = takeStudioPrompt();
    if (handoff) set(handoff);
    // 详情页「图生图」:这张图(无水印高清预览)作为参考图,等待输入提示词后生成
    const ref = takeStudioRef();
    if (ref) {
      set({ fixedRefs: [ref] });
      window.dispatchEvent(new CustomEvent("pgs:favtoast", { detail: `已将「${ref.name}」设为参考图,输入提示词后即可图生图` }));
    }
  }, [restored, active, set]);

  const [library, setLibrary] = useState<"" | "pick" | "save">("");
  const [librarySaved, setLibrarySaved] = useState("");

  const producedRef = useRef<number | null>(null);
  const refresh = useCallback(async () => {
    const r = await api<{ tasks: TaskDto[] }>("/imagegen/tasks");
    const json = JSON.stringify(r.tasks);
    if (json !== lastJson.current) {
      lastJson.current = json;
      setTasks(r.tasks);
      // 有新图入库:通知相册页 / 图库静默刷新数量与列表(无需手动刷新页面)
      const total = r.tasks.reduce((n, t) => n + t.items.reduce((m, i) => m + i.results.length, 0), 0);
      if (producedRef.current !== null && total !== producedRef.current) {
        window.dispatchEvent(new Event("pgs:albums"));
        window.dispatchEvent(new Event("pgs:changed"));
      }
      producedRef.current = total;
    }
  }, []);

  useEffect(() => {
    if (!active || !allowed) return;
    api<ImageGenConfigDto>("/imagegen/config")
      .then((c) => {
        setCfg(c);
        editProfile(c, c.activeId);
        if (!c.profiles.length) setConnOpen(true);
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

  /** 把某个已保存的配置载入编辑表单(找不到 = 空白的新建表单) */
  function editProfile(c: ImageGenConfigDto, id: string) {
    const p = c.profiles.find((x) => x.id === id);
    setConn({ id: p?.id ?? "", name: p?.name ?? "", baseUrl: p?.baseUrl ?? "", apiKey: "", models: (p?.models ?? []).join(", ") });
    setConnMsg("");
  }

  const curProfile: ProfileDto | undefined = cfg?.profiles.find((p) => p.id === conn.id);

  const pickProfile = (id: string) => {
    if (!cfg) return;
    editProfile(cfg, id);
    setCfg({ ...cfg, activeId: id });
    void api("/imagegen/config", { method: "PUT", json: { activeId: id } }).catch(() => undefined);
  };

  const addProfile = () => {
    setConn({ id: "", name: "", baseUrl: "", apiKey: "", models: "" });
    setConnMsg("正在新建配置,填写后点「保存」");
  };

  const saveConn = () =>
    guard("save", async () => {
      const c = await api<ImageGenConfigDto>("/imagegen/profiles", {
        method: "POST",
        json: { id: conn.id || undefined, name: conn.name, baseUrl: conn.baseUrl, apiKey: conn.apiKey, models: conn.models, activate: true },
      });
      setCfg(c);
      // 保存后停留在这条配置上(新建时它是最后一条)
      const saved = conn.id ? conn.id : c.profiles[c.profiles.length - 1]?.id;
      if (saved && saved !== c.activeId) await api("/imagegen/config", { method: "PUT", json: { activeId: saved } });
      editProfile({ ...c, activeId: saved ?? c.activeId }, saved ?? c.activeId);
      setCfg({ ...c, activeId: saved ?? c.activeId });
      setConnMsg("已保存");
    });

  const removeProfile = async () => {
    if (!curProfile) return;
    if (!(await dialog.confirm({ title: `删除配置「${curProfile.name}」?`, message: "只删除这条接口配置(含已保存的 Key),不影响已生成的图片。", danger: true, confirmText: "删除" }))) return;
    await guard("save", async () => {
      const c = await api<ImageGenConfigDto>(`/imagegen/profiles/${curProfile.id}`, { method: "DELETE" });
      setCfg(c);
      editProfile(c, c.activeId);
      set({ fallbackIds: d.fallbackIds.filter((x) => x !== curProfile.id) });
    });
  };

  /** 测试当前表单里的配置并拉取它的模型列表,结果直接填进「模型名称」框 */
  const testConn = () =>
    guard("test", async () => {
      const r = await api<{ models: string[] }>("/imagegen/models", { method: "POST", json: { profileId: conn.id || undefined, baseUrl: conn.baseUrl, apiKey: conn.apiKey } });
      setConnMsg(`连接成功,接口返回 ${r.models.length} 个模型`);
    });

  /** 统一模型列表:已手动填写模型名的配置直接列出,没填的统一向各自接口请求;每个配置一组,默认折叠 */
  const fetchModels = () =>
    guard("models", async () => {
      const r = await api<{ groups: ModelGroup[]; activeId: string }>("/imagegen/models/all", { method: "POST", json: {} });
      setGroups(r.groups);
      setOpenGroups({});
      setModelFilter("");
      setModelOpen(true);
    });

  function pickModel(m: string, profileId: string) {
    set({ model: m });
    setModelOpen(false);
    if (cfg && profileId !== cfg.activeId) {
      setCfg({ ...cfg, activeId: profileId });
      editProfile(cfg, profileId);
    }
    void api("/imagegen/config", { method: "PUT", json: { model: m, activeId: profileId } }).catch(() => undefined);
  }

  /** 参考图大小上限:失焦 / 回车时保存(按账户存服务端);非法值还原为当前设置 */
  const saveRefLimit = async (input: HTMLInputElement) => {
    if (!cfg) return;
    const mb = Math.round(Number(input.value) * 10) / 10;
    if (!input.value.trim() || !(mb >= REF_MB.min && mb <= REF_MB.max)) {
      input.value = String(cfg.refMaxMB);
      setDropNote(`参考图大小上限应在 ${REF_MB.min}–${REF_MB.max} MB 之间`);
      return;
    }
    if (mb === cfg.refMaxMB) return;
    try {
      const c = await api<ImageGenConfigDto>("/imagegen/config", { method: "PUT", json: { refMaxMB: mb } });
      setCfg((p) => (p ? { ...p, refMaxMB: c.refMaxMB } : c));
      setDropNote(`已保存:超过 ${c.refMaxMB} MB 的参考图会转为高清预览`);
    } catch (e) {
      input.value = String(cfg.refMaxMB);
      setDropNote((e as Error).message);
    }
  };

  const upload = (list: FileList | File[] | null) => {
    const all = Array.from(list ?? []);
    if (!all.length) return;
    // 部分安卓文件管理器拖出的文件没有 MIME,按扩展名兜底
    const images = all.filter((f) => (f.type ? f.type.startsWith("image/") : /\.(jpe?g|png|webp|gif|bmp|avif|heic|heif|tiff?)$/i.test(f.name)));
    const room = LIMITS.refsPerRequest - d.fixedRefs.length;
    const files = images.slice(0, Math.max(0, room));
    const skipped: string[] = [];
    if (all.length > images.length) skipped.push(`${all.length - images.length} 个非图片文件已忽略`);
    if (images.length > files.length) skipped.push(`参考图最多 ${LIMITS.refsPerRequest} 张,超出的 ${images.length - files.length} 张未添加`);
    setDropNote(skipped.join(";"));
    if (!files.length) return;
    void guard("upload", async () => {
      const form = new FormData();
      for (const f of files) form.append("file", f, f.name);
      const r = await api<{ refs: RefInfo[] }>("/imagegen/refs", { method: "POST", body: form });
      setD((p) => ({ ...p, fixedRefs: [...p.fixedRefs, ...r.refs].slice(0, LIMITS.refsPerRequest) }));
      const hd = r.refs.filter((x) => x.hd).length;
      if (hd) setDropNote([...skipped, `${hd} 张超过上限或尺寸过大,已转为高清预览`].join(";"));
    });
  };

  const onRefDrop = (e: React.DragEvent) => {
    if (!hasFiles(e.dataTransfer)) return;
    e.preventDefault();
    setDragOver(false);
    if (busy) return void setDropNote("正在处理上一个操作,请稍后再拖入");
    upload(Array.from(e.dataTransfer.files));
  };

  // 本页打开时:拖到目标区域之外松手,浏览器默认会直接打开该文件(离开页面),这里拦掉
  useEffect(() => {
    if (!active) return;
    const block = (e: DragEvent) => {
      if (!hasFiles(e.dataTransfer)) return;
      // 目标区域自己处理过的(defaultPrevented)不改光标;其余显示「禁止放置」
      if (e.type === "dragover" && !e.defaultPrevented && e.dataTransfer) e.dataTransfer.dropEffect = "none";
      e.preventDefault();
      if (e.type === "drop") setDragOver(false);
    };
    window.addEventListener("dragover", block);
    window.addEventListener("drop", block);
    return () => {
      window.removeEventListener("dragover", block);
      window.removeEventListener("drop", block);
    };
  }, [active]);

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
          profileId: cfg?.activeId,
          batch: d.batch,
          // 批量任务才有批次 / 并发 / 每次张数 / 目标数 / 备选配置;普通任务就是一次请求
          rounds: d.batch ? d.rounds : 1,
          concurrency: d.batch ? d.concurrency : 1,
          n: d.batch ? d.n : 1,
          targetCount: d.batch ? d.targetCount : 0,
          fallbackIds: d.batch ? d.fallbackIds : [],
          poolAlbum: d.batch && d.usePool ? d.poolAlbum || "_unsorted" : "",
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
          promptId: "",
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
          batch: !!p.batch,
          usePool: !!p.poolAlbum,
          targetCount: p.targetCount ?? 0,
          fallbackIds: p.fallbackIds ?? [],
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
      let purgeFiles = false;
      if (a === "delete") {
        const count = t.items.reduce((n, i) => n + i.results.length, 0);
        if (count > 0 && can("media.purge")) {
          // 有生成结果且有物理删除权限:可勾选同时删除本地文件(图片不好 / 构图崩了时不用再去相册里翻着删)
          const pick = await dialog.confirmCheck({
            title: "删除任务记录?",
            message: "默认只删除记录,已生成的图片仍保留在图库里。",
            checkLabel: `同时删除本地文件(该任务生成的 ${count} 张图片)`,
            checkHint: "勾选后这些图片会从图库和服务器磁盘上永久删除,不可恢复。",
            danger: true,
            confirmText: "删除",
          });
          if (!pick) return;
          purgeFiles = pick.checked;
        } else if (!(await dialog.confirm({ title: "删除任务记录?", message: "只删除记录,已生成的图片仍保留在图库里。", danger: true, confirmText: "删除" }))) return;
      }
      try {
        const res = await api<{ files?: { requested: number; removed: number; failed: Array<{ id: string; error: string }> } | null }>(
          `/imagegen/tasks/${t.id}${a === "delete" ? (purgeFiles ? "?files=1" : "") : `/${a}`}`,
          { method: a === "delete" ? "DELETE" : "POST" },
        );
        if (purgeFiles) {
          window.dispatchEvent(new Event("pgs:albums"));
          window.dispatchEvent(new Event("pgs:changed"));
          if (res?.files?.failed.length) await dialog.alert(`记录已删除;${res.files.failed.length} 张图片的本地文件删除失败:${res.files.failed[0].error}`, "部分文件未删除");
        }
        await refresh();
        if (a === "cancel") setTimeout(() => void refresh(), 500);
      } catch (e) {
        await dialog.alert((e as Error).message, "操作失败");
      }
    },
    [dialog, refresh, set, can],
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

  const q = modelFilter.trim().toLowerCase();
  const shownGroups = (groups ?? []).map((g) => ({ ...g, shown: g.models.filter((m) => !q || m.toLowerCase().includes(q) || g.name.toLowerCase().includes(q)) }));
  const singles = tasks.filter((t) => !t.params.batch);
  const batchTasks = tasks.filter((t) => t.params.batch);
  const history = singles.slice(1, 1 + HISTORY_KEEP);
  const others = (cfg?.profiles ?? []).filter((p) => p.id !== cfg?.activeId);

  return (
    <div className="mx-auto max-w-6xl space-y-3 px-3 lg:grid lg:grid-cols-[minmax(0,440px)_minmax(0,1fr)] lg:items-start lg:gap-4 lg:space-y-0">
      <div className="flex items-center gap-2 lg:col-span-2">
        <button
          type="button"
          className="btn !rounded-full !px-3"
          aria-label="返回设置"
          title="返回设置"
          onClick={() => navigateApp("/settings#other")}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M15 18l-6-6 6-6" />
          </svg>
          <span className="text-xs">设置</span>
        </button>
        <h1 className="text-sm font-semibold">AI 生图</h1>
      </div>
      <div className="space-y-3">
        <section className="panel space-y-3 rounded-2xl p-3">
          <button type="button" className="flex w-full items-center gap-2 text-left" aria-expanded={connOpen} onClick={() => setConnOpen((v) => !v)}>
            <span className="flex-1 text-sm font-semibold">接口设置</span>
            <span className="muted max-w-[60%] truncate text-xs">{cfg?.profiles.find((p) => p.id === cfg.activeId)?.name || "未配置"} {connOpen ? "▴" : "▾"}</span>
          </button>
          {connOpen && (
            <>
              <div className="flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <Dropdown
                    label="选择接口配置"
                    value={conn.id}
                    placeholder={conn.id ? "" : "新建配置(未保存)"}
                    options={(cfg?.profiles ?? []).map((p) => [p.id, p.name] as const)}
                    onChange={pickProfile}
                  />
                </div>
                <button type="button" className="btn shrink-0 !px-3" title="新增配置" aria-label="新增配置" disabled={!!busy} onClick={addProfile}>＋</button>
                <button type="button" className="btn btn-danger shrink-0 !px-3" title="删除当前配置" aria-label="删除当前配置" disabled={!!busy || !curProfile} onClick={removeProfile}><Icon name="trash" /></button>
              </div>
              <Field label="配置名称" hint="可不填,默认「配置N」">
                <input className="field" placeholder="如 官方 / 中转站 A" maxLength={40} value={conn.name} onChange={(e) => setConn({ ...conn, name: e.target.value })} />
              </Field>
              <Field label="接口地址" hint="OpenAI 兼容,支持 http / https">
                <input className="field" placeholder="https://api.openai.com/v1" value={conn.baseUrl} onChange={(e) => setConn({ ...conn, baseUrl: e.target.value })} />
              </Field>
              <Field label="API Key" hint={curProfile?.hasKey ? `已保存 ${curProfile.keyHint},留空表示不修改` : "仅保存在服务端(加密)"}>
                <input className="field" type="password" autoComplete="off" placeholder="sk-..." value={conn.apiKey} onChange={(e) => setConn({ ...conn, apiKey: e.target.value })} />
              </Field>
              <Field label="模型名称" hint="可填多个(逗号或换行分隔);不填则点「模型列表」时统一向接口请求">
                <textarea className="field min-h-14 resize-y" placeholder="如 gpt-image-1, gpt-image-2" value={conn.models} onChange={(e) => setConn({ ...conn, models: e.target.value })} aria-label="模型名称" />
              </Field>
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" className="btn btn-primary" disabled={!!busy || !conn.baseUrl.trim()} onClick={saveConn}>保存</button>
                <button type="button" className="btn" disabled={!!busy || !conn.baseUrl.trim()} onClick={testConn}>{busy === "test" ? "测试中…" : "测试连接"}</button>
                <span className="muted text-xs">{connMsg}</span>
              </div>
            </>
          )}
        </section>

        <section className="panel space-y-3 rounded-2xl p-3">
          <Field label="提示词">
            <textarea className="field min-h-28 resize-y" placeholder="描述想生成的画面…" value={d.prompt} maxLength={LIMITS.prompt} onChange={(e) => { setLibrarySaved(""); set(e.target.value ? { prompt: e.target.value } : { prompt: "", promptId: "" }); }} />
            <div className="flex flex-wrap items-center gap-1.5">
              <button type="button" className="btn !px-2.5 !py-1 text-xs" disabled={!d.prompt} title="清空提示词文本框" onClick={() => { setLibrarySaved(""); set({ prompt: "", promptId: "" }); }}><Icon name="trash" /> 一键清空</button>
              <button type="button" className="btn !px-2.5 !py-1 text-xs" onClick={() => setLibrary("pick")}><Icon name="inbox" /> 从记录导入</button>
              <button type="button" className="btn !px-2.5 !py-1 text-xs" disabled={!d.prompt.trim()} onClick={() => setLibrary("save")}><Icon name="save" /> 保存到记录</button>
              {librarySaved && <span className="muted min-w-0 truncate text-xs" role="status">✓ 已保存「{librarySaved}」</span>}
            </div>
          </Field>
          <Field label="模型">
            <div className="flex gap-2">
              <input className="field" placeholder="如 gpt-image-1" value={model} onChange={(e) => set({ model: e.target.value })} aria-label="模型名称" />
              <button type="button" className="btn shrink-0" disabled={!!busy} onClick={fetchModels}>{busy === "models" ? "获取中…" : "模型列表"}</button>
            </div>
          </Field>

          <div
            className="rounded-xl transition-colors"
            style={{ outline: dragOver ? "2px dashed var(--accent)" : "2px dashed transparent", outlineOffset: 4, background: dragOver ? "color-mix(in srgb, var(--accent) 12%, transparent)" : undefined }}
            onDragEnter={(e) => { if (hasFiles(e.dataTransfer)) { e.preventDefault(); setDragOver(true); } }}
            onDragOver={(e) => { if (hasFiles(e.dataTransfer)) { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; setDragOver(true); } }}
            onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false); }}
            onDrop={onRefDrop}
          >
          <Field label="参考图(图生图)" hint={`最多 ${LIMITS.refsPerRequest} 张。相册图片使用高清预览(无水印,不会发送原图);本地上传的仅你自己可见:跟随生图记录保留,记录被删除或超出历史条数时一起清除;上传后未使用的 6 小时后清理`}>
            <div className="flex flex-wrap gap-1.5">
              {d.fixedRefs.map((r) => (
                <span key={r.ref} className="relative h-16 w-16 overflow-hidden rounded-xl" title={r.name}>
                  <Thumb src={refThumb(r.ref)} alt={r.name} />
                  {r.hd && <span className="pointer-events-none absolute bottom-0.5 left-0.5 rounded bg-black/60 px-1 text-[10px] text-white">预览</span>}
                  <button type="button" className="absolute right-0.5 top-0.5 h-5 w-5 rounded-full bg-black/60 text-[11px] text-white" aria-label={`移除 ${r.name}`} onClick={() => set({ fixedRefs: d.fixedRefs.filter((x) => x.ref !== r.ref) })}>✕</button>
                </span>
              ))}
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="btn" disabled={!!busy || d.fixedRefs.length >= LIMITS.refsPerRequest} onClick={() => fileRef.current?.click()}>{busy === "upload" ? "上传中…" : "本地上传"}</button>
              <button type="button" className="btn" disabled={d.fixedRefs.length >= LIMITS.refsPerRequest} onClick={() => setPicker(true)}>从相册选择</button>
              <input ref={fileRef} type="file" accept="image/*" multiple hidden onChange={(e) => { upload(e.target.files); e.target.value = ""; }} />
            </div>
            {cfg && (
              <label className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs" title={`超过上限的上传图会转为高清预览(长边 ≤2048)。相册图片与调小上限前上传的图,发送时同样按上限压缩;单次请求全部参考图合计最多 ${REF_TOTAL_MB} MB`}>
                <span>大小上限</span>
                <input
                  key={cfg.refMaxMB}
                  type="number"
                  inputMode="decimal"
                  className="field compact-field !w-20"
                  min={REF_MB.min}
                  max={REF_MB.max}
                  step={0.5}
                  defaultValue={cfg.refMaxMB}
                  aria-label="参考图大小上限(MB)"
                  onBlur={(e) => void saveRefLimit(e.currentTarget)}
                  onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
                />
                <span className="muted">MB,超过则用高清预览</span>
              </label>
            )}
            <p className="muted text-[11px]" aria-live="polite">{dragOver ? "松开即可添加为参考图" : dropNote || "也可以从文件夹窗口把图片直接拖到这里"}</p>
          </Field>
          </div>

          <div className="flex items-center justify-between gap-2">
            <div className="text-xs font-semibold">批量任务<span className="muted ml-2 font-normal">多批次并发生成,不写入历史</span></div>
            <Switch checked={d.batch} onChange={(v) => set({ batch: v })} label="批量任务" />
          </div>
          {d.batch && (
            <div className="space-y-3">
              <div className="flex flex-wrap gap-4">
                <Field label="任务批次" hint="最多请求次数">
                  <Stepper label="任务批次" value={d.rounds} min={1} max={LIMITS.rounds} onChange={(v) => set({ rounds: v })} />
                </Field>
                <Field label="并发数">
                  <Stepper label="并发数" value={d.concurrency} min={1} max={LIMITS.concurrency} onChange={(v) => set({ concurrency: v })} />
                </Field>
                <Field label="每次生成" hint="张 / 请求(出图数量 n)">
                  <Stepper label="每次生成张数" value={d.n} min={1} max={LIMITS.n} onChange={(v) => set({ n: v })} />
                </Field>
              </div>
              <Field label="目标数" hint={d.targetCount ? `累计生成 ${d.targetCount} 张即停止,不再发起新请求` : "0 = 不限,跑完所有批次"}>
                <Stepper label="目标张数" value={d.targetCount} min={0} max={LIMITS.target} onChange={(v) => set({ targetCount: v })} />
              </Field>
              <Field label="备选配置" hint="主配置额度不足 / 被拒绝时,按点选顺序调用下一个">
                {others.length ? (
                  <div className="flex flex-wrap gap-1.5">
                    {others.map((p) => {
                      const at = d.fallbackIds.indexOf(p.id);
                      return (
                        <button key={p.id} type="button" role="checkbox" aria-checked={at >= 0} className={`btn !px-2.5 !py-1 text-xs ${at >= 0 ? "btn-primary" : ""}`} onClick={() => set({ fallbackIds: at >= 0 ? d.fallbackIds.filter((x) => x !== p.id) : [...d.fallbackIds, p.id] })}>
                          {at >= 0 ? `${at + 1}. ` : ""}{p.name}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <p className="muted text-xs">还没有其他配置。在「接口设置」里点 ＋ 添加后可作为备选。</p>
                )}
              </Field>
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold">从相册随机抽参考图<span className="muted ml-2 font-normal">每个请求随机带几张相册图作图生图参考(与上面「每次生成」是两回事)</span></span>
                <Switch checked={d.usePool} onChange={(v) => set({ usePool: v })} label="从相册随机抽参考图" />
              </div>
              {d.usePool && (
                <div className="space-y-2">
                  <AlbumField albums={albums} value={d.poolAlbum} onChange={(v) => set({ poolAlbum: v })} rootLabel={can("browse.private") ? "未归类" : "(请选择相册)"} title="选择参考图文件夹" allowReadonly />
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="text-xs" title="每个请求附带几张参考图;「每次生成」才是每个请求出几张图">每个请求带参考图</span>
                    <Stepper label="每次抽取参考图张数" value={d.perRound} min={1} max={LIMITS.refsPerRequest} onChange={(v) => set({ perRound: v })} />
                    <span className="text-xs">包含子相册</span>
                    <Switch checked={d.poolRecursive} onChange={(v) => set({ poolRecursive: v })} label="包含子相册" />
                  </div>
                </div>
              )}
            </div>
          )}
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
            <AlbumField albums={albums} value={d.targetAlbum} onChange={(v) => set({ targetAlbum: v })} rootLabel={can("browse.private") ? "未归类(默认)" : "(请选择相册)"} title="生成结果保存到哪个相册" />
          </Field>
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs">把提示词写入图片备注<span className="muted ml-1">(备注对能看到图片的人可见)</span></span>
            <Switch checked={d.saveNote} onChange={(v) => set({ saveNote: v })} label="把提示词写入图片备注" />
          </div>
          <button type="button" className="btn btn-primary w-full !py-2.5" disabled={!!busy || !d.prompt.trim() || !model || !cfg?.baseUrl} onClick={submit}>
            {busy === "submit" ? "提交中…" : d.batch ? `开始批量任务(${d.rounds} 批${d.targetCount ? ` · 目标 ${d.targetCount} 张` : ""})` : "开始生成"}
          </button>
          {!cfg?.baseUrl && <p className="muted text-center text-xs">请先在「接口设置」里保存接口地址</p>}
          {err && <p className="text-center text-xs text-red-600">{err}</p>}
        </section>
      </div>

      <section ref={tasksRef} className="min-w-0 scroll-mt-12 space-y-3 lg:sticky lg:top-12 lg:max-h-[calc(100vh-112px)] lg:overflow-y-auto" aria-label="生成任务">
        {!tasks.length && <p className="muted panel rounded-2xl py-16 text-center text-sm">还没有任务。任务在服务器上执行,关闭或刷新页面不影响进度。</p>}
        {batchTasks.length > 0 && <div className="muted px-1 text-xs font-semibold">批量任务<span className="ml-2 font-normal">不写入历史,服务重启后清空</span></div>}
        {batchTasks.map((t) => (
          <TaskCard key={t.id} task={t} onAction={onAction} onView={setViewing} />
        ))}
        {singles[0] && <TaskCard key={singles[0].id} task={singles[0]} onAction={onAction} onView={setViewing} />}
        {history.length > 0 && (
          <div className="space-y-3">
            <button type="button" className="panel flex w-full items-center gap-2 rounded-2xl px-3 py-2 text-left text-sm" aria-expanded={histOpen} onClick={() => setHistOpen((v) => !v)}>
              <span className="flex-1 font-semibold">历史记录<span className="muted ml-2 text-xs font-normal">最近 {HISTORY_KEEP} 次,更早的自动删除</span></span>
              <span className="muted text-xs">{history.length} 条 {histOpen ? "▴" : "▾"}</span>
            </button>
            {histOpen && history.map((t) => <TaskCard key={t.id} task={t} onAction={onAction} onView={setViewing} />)}
          </div>
        )}
      </section>

      {library === "pick" && (
        <PromptPicker
          onClose={() => setLibrary("")}
          onPick={(p) => {
            set({ prompt: p.content, promptId: p.id });
            setLibrarySaved("");
            setLibrary("");
          }}
        />
      )}
      {library === "save" && (
        <SaveToLibrary
          content={d.prompt}
          sourceId={d.promptId}
          onClose={() => setLibrary("")}
          onSaved={(p) => {
            set({ promptId: p.id });
            setLibrarySaved(p.title);
            setLibrary("");
          }}
        />
      )}
      {picker && (
        <RefPicker canRoot={can("browse.private")} albums={albums} initial={d.fixedRefs} max={LIMITS.refsPerRequest} onClose={() => setPicker(false)} onConfirm={(refs) => { set({ fixedRefs: refs }); setPicker(false); }} />
      )}
      {modelOpen && (
        <Modal title="选择模型" onClose={() => setModelOpen(false)}>
          <div className="space-y-2">
            <input className="field" placeholder="筛选模型 / 配置名称" aria-label="筛选模型" value={modelFilter} onChange={(e) => setModelFilter(e.target.value)} />
            {shownGroups.map((g) => {
              const open = q ? g.shown.length > 0 : !!openGroups[g.profileId];
              return (
                <div key={g.profileId} className="rounded-xl" style={{ border: "1px solid color-mix(in srgb, var(--fg) 12%, transparent)" }}>
                  <button type="button" className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm" aria-expanded={open} onClick={() => setOpenGroups({ ...openGroups, [g.profileId]: !open })}>
                    <span className="min-w-0 flex-1 truncate font-medium">{g.name}{g.profileId === cfg?.activeId && <span className="chip ml-2">当前</span>}</span>
                    <span className="muted shrink-0 text-xs">{g.error ? "获取失败" : `${g.models.length} 个${g.source === "manual" ? "(手动)" : ""}`} {open ? "▴" : "▾"}</span>
                  </button>
                  {open && (
                    <div className="space-y-1 px-2 pb-2">
                      {g.error && <p className="break-words px-1 text-xs text-red-600">{g.error}</p>}
                      {g.shown.map((m) => (
                        <button key={m} type="button" className={`btn w-full !justify-start text-left text-sm ${m === model && g.profileId === cfg?.activeId ? "btn-primary" : ""}`} onClick={() => pickModel(m, g.profileId)}>
                          <span className="truncate">{m}</span>
                        </button>
                      ))}
                      {!g.shown.length && !g.error && <p className="muted py-3 text-center text-xs">没有匹配的模型</p>}
                    </div>
                  )}
                </div>
              );
            })}
            {!shownGroups.length && <p className="muted py-6 text-center text-sm">还没有接口配置,请先在「接口设置」里添加</p>}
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
          <ProcImg src={`/api/v1/media/${viewing}/preview`} alt="生成结果预览" className="mx-auto max-h-[65vh] rounded-xl object-contain" />
        </Modal>
      )}
    </div>
  );
}
