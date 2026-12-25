// SPDX-License-Identifier: MIT
import type { PromptDto } from "@/lib/prompts";
import { navigateApp } from "../AppProvider";

/** Prompt 记录 → 生图工作台的单次交接:只带提示词与来源 ID,其它生图参数保持工作台原状 */
const KEY = "pgs-studio-prompt";

export function sendToStudio(p: PromptDto) {
  sessionStorage.setItem(KEY, JSON.stringify({ prompt: p.content, promptId: p.id }));
  navigateApp("/studio");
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
