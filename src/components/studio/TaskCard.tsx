"use client";
// SPDX-License-Identifier: MIT

import { memo } from "react";
import type { TaskDto } from "@/lib/imagegen";
import { Thumb, refThumb } from "./parts";

const STATUS: Record<TaskDto["status"], string> = { running: "生成中", done: "已完成", failed: "失败", canceled: "已取消", interrupted: "已中断" };

export type TaskAction = "cancel" | "retry" | "delete" | "reuse";

function TaskCard({ task, onAction, onView }: { task: TaskDto; onAction: (a: TaskAction, t: TaskDto) => void; onView: (mediaId: string) => void }) {
  const total = task.items.length;
  const done = task.items.filter((i) => i.status === "done").length;
  const failed = task.items.filter((i) => i.status === "failed").length;
  const running = task.items.filter((i) => i.status === "running").length;
  const finished = task.items.filter((i) => i.status !== "queued" && i.status !== "running").length;
  const results = task.items.flatMap((i) => i.results);
  const target = task.params.targetCount ?? 0;
  const vias = [...new Set(task.items.map((i) => i.via).filter(Boolean))];
  const errors = [...new Set(task.items.filter((i) => i.status === "failed" && i.error).map((i) => i.error!))];
  const retryable = task.status !== "running" && task.items.some((i) => i.status === "failed" || i.status === "canceled");
  const refs = [...new Set(task.items.flatMap((i) => i.refs))];

  return (
    <article className="panel space-y-2 rounded-2xl p-3" data-task-status={task.status}>
      <div className="flex items-center gap-2 text-xs">
        <span className="chip">{STATUS[task.status]}</span>
        <span className="muted min-w-0 flex-1 truncate">
          {new Date(task.createdAt).toLocaleString()} · {task.params.model} · {task.params.size || "自动尺寸"}
        </span>
        <span className="shrink-0">
          {done}/{total}{target > 0 && ` · ${results.length}/${target} 张`}
          {running > 0 && ` · 进行中 ${running}`}
          {failed > 0 && ` · 失败 ${failed}`}
        </span>
      </div>
      <p className="line-clamp-2 break-words text-sm" title={task.params.prompt}>{task.params.prompt}</p>
      <div className="h-1.5 overflow-hidden rounded-full" style={{ background: "color-mix(in srgb, var(--fg) 12%, transparent)" }} role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={finished}>
        <div className={`h-full ${task.status === "running" ? "animate-pulse" : ""}`} style={{ width: `${total ? Math.max(finished / total, task.status === "running" ? 0.03 : 0) * 100 : 0}%`, background: "var(--accent)", transition: "width .3s" }} />
      </div>
      {refs.length > 0 && (
        <div className="flex items-center gap-1 overflow-x-auto">
          <span className="muted shrink-0 text-xs">参考图 {refs.length}</span>
          {refs.slice(0, 12).map((r) => (
            <span key={r} className="h-8 w-8 shrink-0 overflow-hidden rounded-md">
              <Thumb src={refThumb(r)} alt="参考图" />
            </span>
          ))}
        </div>
      )}
      {results.length > 0 && (
        <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-4">
          {results.map((id) => (
            <button key={id} type="button" className="cv-card aspect-square overflow-hidden rounded-xl" onClick={() => onView(id)} aria-label="查看生成结果">
              <Thumb src={`/api/v1/media/${id}/thumb`} alt="生成结果" />
            </button>
          ))}
        </div>
      )}
      {vias.length > 1 && <p className="muted break-words text-xs">使用配置:{vias.join("、")}</p>}
      {errors.slice(0, 3).map((e) => (
        <p key={e} className="break-words text-xs text-red-600">{e}</p>
      ))}
      <div className="flex flex-wrap justify-end gap-1.5">
        <button type="button" className="btn !py-1 text-xs" onClick={() => onAction("reuse", task)}>复用参数</button>
        {task.status === "running" ? (
          <button type="button" className="btn btn-danger !py-1 text-xs" onClick={() => onAction("cancel", task)}>取消</button>
        ) : (
          <>
            {retryable && <button type="button" className="btn !py-1 text-xs" onClick={() => onAction("retry", task)}>重试未完成</button>}
            <button type="button" className="btn btn-danger !py-1 text-xs" onClick={() => onAction("delete", task)}>删除记录</button>
          </>
        )}
      </div>
    </article>
  );
}

export default memo(TaskCard);
