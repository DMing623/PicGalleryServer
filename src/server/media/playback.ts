// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import { isMediaElementMissingRange } from "./mp4";

/**
 * 视频播放链路自检:统计 `/media/:id/stream*` 请求里「浏览器媒体元素请求却没带 Range」的次数。
 * 出现即说明反向代理 / CDN 吞掉了 Range(拖动进度条会失效),见 README「视频拖动进度条无效」与 `scripts/check-range.mjs`。
 * 状态挂在 globalThis(Next 多个路由 bundle 共享),重启清零;仅计数与限频日志,不影响响应内容。
 */
interface PlaybackState {
  streamRequests: number;
  mediaElementRequests: number;
  missingRange: number;
  lastMissingAt: number | null;
  lastWarnAt: number;
}

const g = globalThis as typeof globalThis & { __pgsPlayback?: PlaybackState };
const st: PlaybackState = (g.__pgsPlayback ??= {
  streamRequests: 0,
  mediaElementRequests: 0,
  missingRange: 0,
  lastMissingAt: null,
  lastWarnAt: 0,
});

const WARN_INTERVAL_MS = 10 * 60 * 1000;
/** 最近 30 分钟内出现过「缺 Range」即判定为 range-stripped,之后恢复 ok */
const VERDICT_WINDOW_MS = 30 * 60 * 1000;

/** 记录一次 stream 请求;返回 true 表示该请求疑似被上游剥掉了 Range */
export function noteStreamRequest(req: Request): boolean {
  st.streamRequests++;
  const dest = req.headers.get("sec-fetch-dest");
  if (dest === "video" || dest === "audio") st.mediaElementRequests++;
  if (!isMediaElementMissingRange(req.method, dest, req.headers.get("range"))) return false;
  const now = Date.now();
  st.missingRange++;
  st.lastMissingAt = now;
  if (now - st.lastWarnAt > WARN_INTERVAL_MS) {
    st.lastWarnAt = now;
    console.warn(
      "[playback] 收到浏览器 <video> 的 stream 请求但没有 Range 头:反向代理/CDN 很可能剥掉了 Range,进度条拖动会失效。" +
        "请检查 Nginx 是否开启 proxy_cache / 是否 proxy_set_header Range \"\",并运行 node scripts/check-range.mjs 对比「公网域名」与「源站 IP」。",
    );
  }
  return true;
}

export function playbackInfo() {
  const recent = st.lastMissingAt !== null && Date.now() - st.lastMissingAt < VERDICT_WINDOW_MS;
  return {
    streamRequests: st.streamRequests,
    mediaElementRequests: st.mediaElementRequests,
    missingRange: st.missingRange,
    lastMissingAt: st.lastMissingAt ? new Date(st.lastMissingAt).toISOString() : null,
    rangeVerdict: recent ? "range-stripped" : st.mediaElementRequests === 0 ? "unknown" : "ok",
  };
}
