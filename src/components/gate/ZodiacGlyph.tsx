"use client";
// SPDX-License-Identifier: MIT

/** 十二宫符号的无色线条 SVG(下标与 `SIGNS[n].id` 一致)。系统字体会把 U+2648~2653 渲染成彩色 emoji,故自绘;颜色跟随 currentColor。 */
const PATHS: string[] = [
  "M12 21V9M12 9c0-4-2-6-4.5-6S3 5 3 7.5 4.5 11 6 11M12 9c0-4 2-6 4.5-6S21 5 21 7.5 19.5 11 18 11",
  "M12 21a6 6 0 1 0 0-12 6 6 0 0 0 0 12zM4 3c1 4 4 6 8 6s7-2 8-6",
  "M4 3c5 2.500 11 2.500 16 0M4 21c5-2.500 11-2.500 16 0M9 5v14M15 5v14",
  "M7 13a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM17 17a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM4.500 8C7 3 16 3 21 7M19.500 16C17 21 8 21 3 17",
  "M7 18a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM10 15c0-4-2-5-2-8a4.500 4.500 0 0 1 9 0c0 4-3 6-3 10a3 3 0 0 0 6 1",
  "M3 5c2 0 3 1 3 3v10M6 8c0-4 5-4 5 0v10M11 8c0-4 5-4 5 0v8c0 3 2 5 4 5M16 13c5-3 5 5-3 9",
  "M3 20h18M3 16h5.500C7 15 6 13 6 11a6 6 0 0 1 12 0c0 2-1 4-2.500 5H21",
  "M3 5c2 0 3 1 3 3v10M6 8c0-4 5-4 5 0v10M11 8c0-4 5-4 5 0v9c0 2 1 3 5 3M18.500 17.500L21 20l-2.500 2.500",
  "M4 20L20 4M11 4h9v9M7 11l6 6",
  "M3 5c2.500 0 4 3 4 6v5M7 11c0-8 7-8 7-1 0 4 1 6 3 7M14.500 15c1-3 6-2 6 1s-3 4-5 4-2 2-4 2",
  "M3 10l4-3 5 3 5-3 4 3M3 17l4-3 5 3 5-3 4 3",
  "M5 3c5 5 5 13 0 18M19 3c-5 5-5 13 0 18M4 12h16",
];

export function ZodiacGlyph({ id, size = "1em" }: { id: number; size?: number | string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden className="inline-block shrink-0 align-[-0.15em]">
      <path d={PATHS[id]} />
    </svg>
  );
}
