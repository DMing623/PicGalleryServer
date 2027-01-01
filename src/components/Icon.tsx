"use client";
// SPDX-License-Identifier: MIT

/**
 * 全站统一的无色线条矢量图标(24×24,stroke="currentColor"),与设置页 SetIcon 视觉语言一致,
 * 避免彩色系统 emoji 破坏整体配色与毛玻璃质感。
 */

export type UiIconName =
  | "search"
  | "x"
  | "bell"
  | "globe"
  | "folder"
  | "folderOpen"
  | "inbox"
  | "home"
  | "image"
  | "file"
  | "settings"
  | "lock"
  | "unlock"
  | "key"
  | "trash"
  | "archive"
  | "link"
  | "pin"
  | "shield"
  | "alert"
  | "info"
  | "checkCircle"
  | "xCircle"
  | "clock"
  | "eye"
  | "edit"
  | "note"
  | "cloud"
  | "drive"
  | "laptop"
  | "download"
  | "pause"
  | "broom"
  | "save"
  | "sparkle"
  | "fish"
  | "check"
  | "arrowUp"
  | "play"
  | "heart"
  | "bolt"
  | "expand"
  | "shrink"
  | "database"
  | "hourglass"
  | "list"
  | "grid"
  | "chevronRight"
  | "chevronLeft";

const PATHS: Record<UiIconName, string[]> = {
  search: ["M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z", "M21 21l-4.35-4.35"],
  x: ["M6 6l12 12", "M18 6L6 18"],
  bell: ["M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9", "M10.3 21a1.9 1.9 0 0 0 3.4 0"],
  globe: ["M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z", "M3.6 9h16.8", "M3.6 15h16.8", "M12 3a13.5 13.5 0 0 1 0 18", "M12 3a13.5 13.5 0 0 0 0 18"],
  folder: ["M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"],
  folderOpen: ["M3 7a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v1H7.5a2 2 0 0 0-1.9 1.4L3.5 18.5A1 1 0 0 1 3 18V7z", "M5.6 11.4A2 2 0 0 1 7.5 10h12.8a1 1 0 0 1 .96 1.28l-1.9 6.6A2 2 0 0 1 17.44 19H4.2a1 1 0 0 1-.96-1.28l2.36-6.32z"],
  inbox: ["M4 13h4.5l1.5 2h4l1.5-2H20", "M5.4 5h13.2a2 2 0 0 1 1.93 1.48L22 13v5a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-5l1.47-6.52A2 2 0 0 1 5.4 5z"],
  home: ["M3 10.5L12 3l9 7.5", "M5 9.5V19a1 1 0 0 0 1 1h4.5v-5.5h3V20H18a1 1 0 0 0 1-1V9.5"],
  image: ["M3 5.5A2.5 2.5 0 0 1 5.5 3h13A2.5 2.5 0 0 1 21 5.5v13a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 18.5v-13z", "M8.5 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z", "M21 15.5l-4.5-4.5L7 20.5"],
  file: ["M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z", "M14 3v5h5"],
  settings: [
    "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
    "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z",
  ],
  lock: ["M5 11h14a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2z", "M7 11V7a5 5 0 0 1 10 0v4"],
  unlock: ["M5 11h14a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2z", "M7 11V7a5 5 0 0 1 9.9-1"],
  key: ["M21 2l-9.6 9.6", "M15.5 7.5l3 3", "M7.5 10.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11z"],
  trash: ["M3 6h18", "M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2", "M6 6l1 14a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-14", "M10 11v6", "M14 11v6"],
  archive: ["M4 4h16a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z", "M5 9v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9", "M10 13h4"],
  link: ["M10 13a5 5 0 0 0 7.54.54l2-2a5 5 0 0 0-7.07-7.07l-1.15 1.15", "M14 11a5 5 0 0 0-7.54-.54l-2 2a5 5 0 0 0 7.07 7.07l1.15-1.15"],
  pin: ["M12 17v5", "M9 4h6l-1 6 3 3v2H7v-2l3-3-1-6z"],
  shield: ["M12 3l8 3v6c0 4.5-3.2 8.3-8 9-4.8-.7-8-4.5-8-9V6l8-3z", "M9 12l2 2 4-4"],
  alert: ["M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z", "M12 9v4", "M12 17h.01"],
  info: ["M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z", "M12 11v5", "M12 8h.01"],
  checkCircle: ["M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z", "M8.5 12.5l2.5 2.5 5-5.5"],
  xCircle: ["M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z", "M9 9l6 6", "M15 9l-6 6"],
  clock: ["M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z", "M12 7v5l3 2"],
  eye: ["M2 12s3.8-6.5 10-6.5S22 12 22 12s-3.8 6.5-10 6.5S2 12 2 12z", "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"],
  edit: ["M12 20h9", "M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z"],
  note: ["M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z", "M14 3v5h5", "M9 13h6", "M9 17h4"],
  cloud: ["M17.5 19H7a4.5 4.5 0 0 1-.4-8.98A6 6 0 0 1 18.2 9a4 4 0 0 1-.7 10z"],
  drive: ["M3 13h18v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-5z", "M5.5 6h13l2.5 7H3l2.5-7z", "M7 16.5h.01", "M10.5 16.5h.01"],
  laptop: ["M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v9H4V6z", "M2 18h20"],
  download: ["M12 3v12", "M7 11l5 5 5-5", "M4 19h16"],
  pause: ["M7 5v14", "M17 5v14"],
  broom: ["M19 4l-7.5 7.5", "M8 10l6 6-4.5 4.5a2 2 0 0 1-2.83 0L3.5 17.33a2 2 0 0 1 0-2.83L8 10z", "M6 15l3 3"],
  save: ["M5 3h11l4 4v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z", "M8 3v5h7V3", "M8 21v-6h8v6"],
  sparkle: ["M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3z", "M19 16v3", "M17.5 17.5h3"],
  check: ["M5 12.5l4.5 4.5L19 7.5"],
  arrowUp: ["M12 20V5", "M6 11l6-6 6 6"],
  play: ["M7 5l12 7-12 7V5z"],
  heart: ["M12 20s-8-5-8-11a4.5 4.5 0 0 1 8-2.8A4.5 4.5 0 0 1 20 9c0 6-8 11-8 11z"],
  bolt: ["M13 2L4 14h7l-1 8 9-12h-7l1-8z"],
  expand: ["M4 9V4h5", "M15 4h5v5", "M20 15v5h-5", "M9 20H4v-5"],
  shrink: ["M9 4v5H4", "M20 9h-5V4", "M15 20v-5h5", "M4 15h5v5"],
  database: ["M4 6c0-1.66 3.58-3 8-3s8 1.34 8 3-3.58 3-8 3-8-1.34-8-3z", "M4 6v12c0 1.66 3.58 3 8 3s8-1.34 8-3V6", "M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3"],
  hourglass: ["M6 3h12", "M6 21h12", "M8 3v3c0 2 4 4 4 6s-4 4-4 6v3", "M16 3v3c0 2-4 4-4 6s4 4 4 6v3"],
  grid: ["M4 4h7v7H4z", "M13 4h7v7h-7z", "M4 13h7v7H4z", "M13 13h7v7h-7z"],
  list: ["M4 6h16", "M4 12h16", "M4 18h16"],
  chevronRight: ["M9 5l7 7-7 7"],
  chevronLeft: ["M15 5l-7 7 7 7"],
  fish: ["M2 12s4-6 11-6c3.5 0 6.5 2 8 6-1.5 4-4.5 6-8 6-7 0-11-6-11-6z", "M2 12l-1-3v6l1-3z", "M16 11h.01"],
};

export function Icon({
  name,
  size = 15,
  strokeWidth = 1.75,
  className = "",
  filled = false,
}: {
  name: UiIconName;
  size?: number;
  strokeWidth?: number;
  className?: string;
  /** 实心(仍取 currentColor) */
  filled?: boolean;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className={`inline-block shrink-0 align-[-0.15em] ${className}`.trim()}
    >
      {PATHS[name].map((d, i) => (
        <path key={i} d={d} />
      ))}
    </svg>
  );
}
