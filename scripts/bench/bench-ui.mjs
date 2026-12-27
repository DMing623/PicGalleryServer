// SPDX-License-Identifier: MIT
/**
 * 前端低配模拟基准(CDP):用 headless Chromium 模拟手机视口 + CPU 降速 + 慢网,量化首屏 / 滚动 / 空闲开销。
 *
 *   node scripts/bench/bench-ui.mjs <标签> <站点地址> [CPU降速倍数=6] [性能档: - | lite | full]
 *   环境变量:PGS_USER / PGS_PASSWORD(默认 admin / perf-test-pass,用于登录后量图库)、CHROMIUM(浏览器命令,默认 chromium)
 *
 * 输出一行 JSON:cold9s(含启动页的冷启动 9 秒主线程时间)、warmReload5s(会话内刷新)、scroll(滚动帧间隔)、
 * idle5s(空闲 5 秒)、jsBytes(首屏 JS 体积)、dom 节点数。性能档 `-` = 自动判断。
 * 仅依赖 Node ≥ 22 自带的 WebSocket / fetch,无第三方包;图库里需要有一批图片(可用 bench/generate-images.mjs + cli upload)。
 */
import { spawn } from "node:child_process";
const [label = "run", base = "http://localhost:3000", rate = "6", pref = "-"] = process.argv.slice(2);
const USER = process.env.PGS_USER || "admin";
const PASS = process.env.PGS_PASSWORD || "perf-test-pass";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const port = 9300 + Math.floor(Math.random() * 500);
const ch = spawn(process.env.CHROMIUM || "chromium", ["--headless=new", "--no-sandbox", "--disable-gpu-sandbox", `--remote-debugging-port=${port}`, `--user-data-dir=/tmp/cdp-${port}`, "--window-size=390,844", "about:blank"], { stdio: "ignore" });
let tgt;
for (let i = 0; i < 50; i++) { try { const r = await fetch(`http://127.0.0.1:${port}/json/list`); const l = await r.json(); tgt = l.find((t) => t.type === "page"); if (tgt) break; } catch {} await sleep(200); }
const ws = new WebSocket(tgt.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0; const pend = new Map(); const events = [];
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); } else events.push(d); };
const send = (method, params = {}) => new Promise((res) => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => (await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true })).result?.result?.value;
await send("Page.enable"); await send("Performance.enable"); await send("Network.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
await send("Network.emulateNetworkConditions", { offline: false, latency: 60, downloadThroughput: 1.5 * 1024 * 1024 / 8 * 4, uploadThroughput: 750 * 1024 / 8 });
const nav = async (url) => { await send("Page.navigate", { url }); await sleep(500); for (let i = 0; i < 100; i++) { if ((await ev("document.readyState")) === "complete") break; await sleep(200); } };
// login (no throttle)
await nav(base + "/login");
await ev(`fetch('/api/v1/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'${USER}',password:'${PASS}'})}).then(r=>r.status)`);
if (pref !== "-") await ev(`localStorage.setItem('pgs-perf','${pref}')`);
await ev(`sessionStorage.clear()`);
await send("Emulation.setCPUThrottlingRate", { rate: Number(rate) });
const m = async () => Object.fromEntries((await send("Performance.getMetrics")).result.metrics.map((x) => [x.name, x.value]));
const pick = (a, b) => ({ task_s: +(b.TaskDuration - (a?.TaskDuration || 0)).toFixed(2), script_s: +(b.ScriptDuration - (a?.ScriptDuration || 0)).toFixed(2), layout_s: +(b.LayoutDuration - (a?.LayoutDuration || 0)).toFixed(2), style_s: +(b.RecalcStyleDuration - (a?.RecalcStyleDuration || 0)).toFixed(2), heapMB: +(b.JSHeapUsedSize / 1e6).toFixed(1), nodes: b.Nodes });
const out = { label, rate, pref };
// cold load with splash
await send("Network.setCacheDisabled", { cacheDisabled: true });
const t0 = Date.now();
await send("Page.navigate", { url: base + "/" });
await sleep(9000);
out.cold9s = pick(null, await m());
out.perfAttr = await ev(`document.documentElement.dataset.perf+'/'+document.documentElement.dataset.perfWhy`);
out.dom = await ev(`document.querySelectorAll('*').length`);
out.imgs = await ev(`document.images.length`);
out.fcp = await ev(`Math.round((performance.getEntriesByName('first-contentful-paint')[0]||{}).startTime||0)`);
out.loadMs = await ev(`Math.round(performance.timing.loadEventEnd-performance.timing.navigationStart)`);
const reqs = new Map(); let jsKB = 0, jsN = 0, allKB = 0;
for (const e of events) { if (e.method === "Network.responseReceived") reqs.set(e.params.requestId, e.params.response.url); }
for (const e of events) { if (e.method === "Network.loadingFinished") { const u = reqs.get(e.params.requestId) || ""; allKB += e.params.encodedDataLength / 1024; if (u.includes("/_next/static") && u.includes(".js")) { jsKB += e.params.encodedDataLength / 1024; jsN++; } } }
const lst = []; for (const e of events) { if (e.method === "Network.loadingFinished") { const u = reqs.get(e.params.requestId) || ""; if (u.includes(".js")) lst.push(u.split("/").pop().slice(0,14) + ":" + Math.round(e.params.encodedDataLength/1024)); } } out.jsList = lst.join(" ");
out.net = { jsKB: Math.round(jsKB), jsN, totalKB: Math.round(allKB) };
out.jsBytes = await ev(`(()=>{const r=performance.getEntriesByType('resource').filter(r=>r.name.includes('.js'));return {n:r.length,kbEnc:Math.round(r.reduce((a,r)=>a+r.encodedBodySize,0)/1024),kbRaw:Math.round(r.reduce((a,r)=>a+r.decodedBodySize,0)/1024)}})()`);
out.jsReqs = await ev(`performance.getEntriesByType('resource').filter(r=>r.name.endsWith('.js')).length`);
// warm reload (splash seen)
await send("Network.setCacheDisabled", { cacheDisabled: false });
const a = await m();
await nav(base + "/"); await sleep(5000);
out.warmReload5s = pick(null, await m());
// scroll test
const sc = await ev(`new Promise(res=>{let y=0,last=performance.now(),d=[];const total=Math.min(document.documentElement.scrollHeight-innerHeight,12000);function f(n){d.push(n-last);last=n;y+=60;scrollTo(0,y);if(y<total)requestAnimationFrame(f);else{d.shift();d.sort((a,b)=>a-b);res({frames:d.length,avg:+(d.reduce((a,b)=>a+b,0)/d.length).toFixed(1),p95:+d[Math.floor(d.length*.95)].toFixed(1),over33:d.filter(x=>x>33).length,over50:d.filter(x=>x>50).length})}}requestAnimationFrame(f)})`);
out.scroll = sc;
out.domAfterScroll = await ev(`document.querySelectorAll('*').length`);
// hidden / background idle cost
const b0 = await m(); await sleep(5000); out.idle5s = pick(b0, await m());
console.log(JSON.stringify(out));
ws.close(); ch.kill();
process.exit(0);
