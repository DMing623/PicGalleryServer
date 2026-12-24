"use client";
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from "react";
import { api } from "@/lib/api";
import { chooseStartVariant, nextVariant, videoTrackUndecodable, type PlayVariant, type PlaybackPlan } from "@/lib/playback-plan";

/**
 * 视频播放控制器:解决「浏览器解不了的视频只显示封面、进度条却在走」这一类问题,且对未知格式自适应。
 *
 *  1. 起点:服务端给出降级阶梯 ladder(direct → remux → h264)与每级的 canPlayType 探测串,
 *     浏览器按自己的解码能力挑第一个可用的一级(例如没有 HEVC 解码器就直接选 h264)。
 *  2. 兼容格式(remux / h264)由服务端后台生成:本 Hook 轮询 /media/:id/playback 并暴露进度,就绪后才给 <video> 赋 src。
 *  3. 运行时兜底:canPlayType 会「谎报」(只看有无解码器,不看 10-bit/Level/GPU),真正的失败常常没有 error 事件。
 *     因此额外检测:loadedmetadata 后没有视频尺寸(只有音频轨可用);播放超过 1s 却 0 帧解码;MediaError 3/4 → 自动降到下一级。
 *  4. 网络类错误(MediaError 2)与最后一级仍失败 → 报错并允许用户重试(换新的播放令牌)。
 */

export interface PlaybackInfo extends Pick<PlaybackPlan, "ladder" | "checks" | "reasons"> {
  compat: boolean;
  videoCodec: string | null;
  audioCodec: string | null;
  bitDepth: number;
}

interface CompatStatus {
  variant: "remux" | "h264";
  status: "idle" | "queued" | "running" | "ready" | "failed" | "disabled" | "paused";
  progress: number | null;
  error: string | null;
  url: string | null;
}

export interface Preparing {
  variant: "remux" | "h264";
  status: "queued" | "running" | "idle";
  progress: number | null;
}

const POLL_MS = 1500;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function variantLabel(v: PlayVariant | null): string {
  return v === "remux" ? "无损转封装(MP4)" : v === "h264" ? "H.264 转码" : "原始文件";
}

export function useVideoPlayback(
  id: string,
  streamUrl: string | null | undefined,
  playback: PlaybackInfo | null | undefined,
) {
  const [variant, setVariant] = useState<PlayVariant | null>(null);
  const [src, setSrc] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const [preparing, setPreparing] = useState<Preparing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** 服务端该视频的兼容转码被用户暂停(服务端状态,刷新页面后仍然保持) */
  const [paused, setPaused] = useState(false);

  const gen = useRef(0);
  const startedFor = useRef<string | null>(null);
  const frameChecked = useRef(false);
  const variantRef = useRef<PlayVariant | null>(null);
  const planRef = useRef(playback);
  const urlRef = useRef(streamUrl);
  planRef.current = playback;
  urlRef.current = streamUrl;

  const activate = useCallback(
    async (v: PlayVariant, my: number, reason?: string) => {
      variantRef.current = v;
      frameChecked.current = false;
      setVariant(v);
      setError(null);
      setSrc(null);
      if (reason) setNotice(reason);
      const playDirect = (note?: string) => {
        if (note) setNotice(note);
        setPreparing(null);
        setSrc(urlRef.current ?? null);
        setNonce((n) => n + 1);
      };
      if (v === "direct") return playDirect();
      for (;;) {
        let st: CompatStatus;
        try {
          st = await api<CompatStatus>(`/media/${id}/playback?variant=${v}&prepare=1`);
        } catch (e) {
          if (gen.current !== my) return;
          setPreparing(null);
          setError(`准备兼容播放格式失败:${(e as Error).message}`);
          return;
        }
        if (gen.current !== my) return;
        if (st.status === "ready" && st.url) {
          setPreparing(null);
          setSrc(st.url);
          setNonce((n) => n + 1);
          return;
        }
        if (st.status === "paused") {
          setPreparing(null);
          setPaused(true);
          return;
        }
        if (st.status === "disabled") {
          // 服务端不能转换(无 ffmpeg / 被关闭):只能尝试原始文件
          playDirect(st.error ?? "服务端未开启兼容转换,正在尝试播放原始文件");
          return;
        }
        if (st.status === "failed") {
          setPreparing(null);
          const nx = planRef.current ? nextVariant(planRef.current, v) : null;
          if (nx) return activate(nx, my, `${variantLabel(v)}失败(${st.error ?? "未知错误"}),已改用${variantLabel(nx)}`);
          setError(`视频格式转换失败:${st.error ?? "未知错误"}`);
          return;
        }
        setPreparing({ variant: v, status: st.status === "running" ? "running" : st.status === "queued" ? "queued" : "idle", progress: st.progress });
        await sleep(POLL_MS);
        if (gen.current !== my) return;
      }
    },
    [id],
  );

  // 切换视频:重置并按浏览器能力选择起点(同一视频详情重新加载不会重复启动)
  useEffect(() => {
    if (startedFor.current !== id) {
      gen.current++;
      startedFor.current = null;
      variantRef.current = null;
      setVariant(null);
      setSrc(null);
      setPreparing(null);
      setError(null);
      setNotice(null);
      setPaused(false);
    }
    if (!streamUrl || startedFor.current === id) return;
    startedFor.current = id;
    const my = gen.current;
    const plan = playback;
    let start: PlayVariant = "direct";
    if (plan) {
      const probe = typeof document !== "undefined" ? document.createElement("video") : null;
      start = probe ? chooseStartVariant(plan, (t) => probe.canPlayType(t)) : plan.ladder[0] ?? "direct";
    }
    const note =
      start !== "direct" ? `此视频的编码/封装(${playback?.videoCodec ?? "未知"}${playback && playback.bitDepth > 8 ? ` ${playback.bitDepth}-bit` : ""})无法被当前浏览器直接播放,已使用${variantLabel(start)}` : undefined;
    void activate(start, my, note);
  }, [id, streamUrl, playback, activate]);

  useEffect(
    () => () => {
      gen.current++;
    },
    [],
  );

  /** 当前方案失败:降级到下一级;没有下一级则报错 */
  const fail = useCallback(
    (why: string) => {
      const plan = planRef.current;
      const v = variantRef.current;
      const nx = plan && v ? nextVariant(plan, v) : null;
      if (plan && v && nx) {
        gen.current++;
        void activate(nx, gen.current, `${variantLabel(v)}无法解码(${why}),已自动切换为${variantLabel(nx)}`);
        return;
      }
      setError("视频加载失败(浏览器无法解码此视频,且没有更多可用的兼容格式)");
    },
    [activate],
  );

  const retry = useCallback(async () => {
    setError(null);
    gen.current++;
    const my = gen.current;
    try {
      const x = await api<{ streamUrl: string | null; playback: PlaybackInfo | null }>(`/media/${id}`);
      if (x.streamUrl) urlRef.current = `${x.streamUrl}${x.streamUrl.includes("?") ? "&" : "?"}r=${Date.now()}`;
      if (x.playback) planRef.current = x.playback;
    } catch {
      setError("视频加载失败(网络中断或播放链接过期)");
      return;
    }
    void activate(variantRef.current ?? "direct", my);
  }, [id, activate]);

  /** 暂停转码:服务端终止 ffmpeg 并清除已转好的文件;本地停止轮询 */
  const pause = useCallback(async () => {
    await api(`/media/${id}/compat/pause`, { method: "POST" });
    gen.current++;
    setPreparing(null);
    setSrc(null);
    setPaused(true);
  }, [id]);

  /** 继续转码:解除暂停并重新开始准备兼容格式 */
  const resume = useCallback(async () => {
    await api(`/media/${id}/compat/resume`, { method: "POST" });
    setPaused(false);
    gen.current++;
    void activate(variantRef.current ?? "direct", gen.current);
  }, [id, activate]);

  const handlers = {
    onLoadedMetadata: (e: SyntheticEvent<HTMLVideoElement>) => {
      const el = e.currentTarget;
      if (videoTrackUndecodable(el)) fail("没有可显示的视频轨道");
    },
    onLoadedData: () => setError(null),
    onTimeUpdate: (e: SyntheticEvent<HTMLVideoElement>) => {
      const el = e.currentTarget;
      if (frameChecked.current || el.paused || el.seeking || el.currentTime < 1) return;
      frameChecked.current = true;
      const q = typeof el.getVideoPlaybackQuality === "function" ? el.getVideoPlaybackQuality() : null;
      const webkit = (el as HTMLVideoElement & { webkitDecodedFrameCount?: number }).webkitDecodedFrameCount;
      if ((q && q.totalVideoFrames === 0) || webkit === 0) fail("已播放但没有解码出任何画面帧");
    },
    onError: (e: SyntheticEvent<HTMLVideoElement>) => {
      const code = e.currentTarget.error?.code;
      if (code === 1) return; // 用户/脚本主动中止
      if (code === 3 || code === 4) return fail(code === 3 ? "解码错误" : "不支持的格式");
      setError("视频加载失败(网络中断或播放链接过期)");
    },
  };

  return { variant, src, nonce, preparing, error, notice, retry, handlers, paused, pause, resume };
}
