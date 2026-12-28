// SPDX-License-Identifier: MIT
import type { PromptDto } from "@/lib/prompts";
import { navigateApp } from "../AppProvider";

/** Prompt 记录 → 生图工作台的单次交接:只带提示词与来源 ID,其它生图参数保持工作台原状 */
const KEY = "pgs-studio-prompt";

export function sendToStudio(p: PromptDto) {
  sessionStorage.setItem(KEY, JSON.stringify({ prompt: p.content, promptId: p.id }));
  navigateApp("/studio");
}

/** 详情页「图生图」→ 生图工作台:带一张相册图片作参考图(服务端用其无水印高清预览,不发送原图) */
const REF_KEY = "pgs-studio-ref";

export function sendRefToStudio(ref: { ref: string; name: string }) {
  sessionStorage.setItem(REF_KEY, JSON.stringify(ref));
  navigateApp("/studio");
}

export function takeStudioRef(): { ref: string; name: string } | null {
  try {
    const raw = sessionStorage.getItem(REF_KEY);
    sessionStorage.removeItem(REF_KEY);
    const v = raw ? (JSON.parse(raw) as { ref?: unknown; name?: unknown }) : null;
    return v && typeof v.ref === "string" && /^m:[a-z0-9]{6,32}$/i.test(v.ref) ? { ref: v.ref, name: typeof v.name === "string" ? v.name : "参考图" } : null;
  } catch {
    return null;
  }
}

export function takeStudioPrompt(): { prompt: string; promptId: string } | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}
