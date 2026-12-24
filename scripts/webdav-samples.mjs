#!/usr/bin/env node
// SPDX-License-Identifier: MIT
//
// 生成 WebDAV 测试用的示例图片(渐变 + 文字,无需联网,依赖项目自带的 sharp)。
// 用法: node scripts/webdav-samples.mjs <输出目录> [每个子目录张数,默认 6]
// 输出结构: <out>/风景/*.jpg  <out>/抽象/*.png  <out>/旅行/日本/*.jpg  <out>/root-01.jpg ...
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const sharp = require("sharp");

const out = path.resolve(process.argv[2] || "./webdav-data");
const per = Math.max(1, Number(process.argv[3]) || 6);

function hsl(h, s, l) { return `hsl(${h % 360} ${s}% ${l}%)`; }

function svg(w, h, seed, label) {
  const h1 = (seed * 47) % 360;
  const h2 = (h1 + 60 + ((seed * 13) % 90)) % 360;
  let shapes = "";
  for (let i = 0; i < 9; i++) {
    const cx = ((seed * 37 + i * 211) % w), cy = ((seed * 53 + i * 131) % h), r = 40 + ((seed * 11 + i * 29) % 160);
    shapes += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${hsl(h1 + i * 25, 70, 60)}" fill-opacity="0.28"/>`;
  }
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${hsl(h1, 75, 55)}"/><stop offset="1" stop-color="${hsl(h2, 70, 35)}"/></linearGradient></defs>
  <rect width="100%" height="100%" fill="url(#g)"/>${shapes}
  <text x="50%" y="50%" text-anchor="middle" dominant-baseline="middle" font-family="DejaVu Sans, sans-serif" font-size="${Math.round(h / 12)}" fill="#fff" fill-opacity="0.9">${label}</text>
  </svg>`);
}

const plan = [
  { dir: "", prefix: "root", ext: "jpg", count: 3 },
  { dir: "landscape", prefix: "land", ext: "jpg", count: per },
  { dir: "abstract", prefix: "abs", ext: "png", count: per },
  { dir: "travel/japan", prefix: "jp", ext: "jpg", count: Math.max(2, Math.floor(per / 2)) },
  { dir: "travel/iceland", prefix: "is", ext: "webp", count: Math.max(2, Math.floor(per / 2)) },
];

let n = 0;
for (const p of plan) {
  const dir = path.join(out, p.dir);
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 1; i <= p.count; i++) {
    n++;
    const portrait = i % 3 === 0;
    const w = portrait ? 1200 : 1920, h = portrait ? 1800 : 1200;
    const name = `${p.prefix}-${String(i).padStart(2, "0")}.${p.ext}`;
    let img = sharp(svg(w, h, n * 7 + i, name));
    img = p.ext === "jpg" ? img.jpeg({ quality: 88 }) : p.ext === "png" ? img.png() : img.webp({ quality: 85 });
    await img.toFile(path.join(dir, name));
  }
}
console.log(`已生成 ${n} 张示例图片 → ${out}`);
