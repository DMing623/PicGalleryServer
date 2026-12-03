// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
/**
 * 视频播放方案规划(纯函数,无 IO,前后端共用;自包含,可被 scripts/unit 直接以 .ts 导入单测)。
 *
 * 背景:`<video>` 能否出画面取决于「容器 + 视频编码 + 像素格式 + 音频编码」,而不是文件扩展名。
 * 典型翻车:MKV 容器 + HEVC Main10(10-bit)+ AAC —— 元数据/时长都能读到、音频能解码、进度条照常走,
 * 但浏览器没有对应视频解码器(或根本不识别 MKV),画面只剩封面图,且不会触发 `error` 事件。
 *
 * 播放阶梯(ladder,从便宜到昂贵,逐级降级):
 *   direct —— 原文件原样流式输出(MP4/MOV/M4V/WebM,已被浏览器广泛支持的编码)
 *   remux  —— 服务端无损重封装为 MP4(视频 -c copy,音频不兼容时转 AAC);秒级,不耗 CPU
 *   h264   —— 服务端转码为 H.264 8-bit + AAC 的 MP4(任何浏览器都能播;耗 CPU,结果缓存)
 *
 * 服务端按元数据给出 ladder 与每一级的 `canPlayType` 探测串(checks);浏览器按自身解码能力选起点,
 * 并在运行时发现「无画面 / 解码错误」时沿 ladder 自动降级(见 Viewer.tsx 与 nextVariant)。
 */

export type PlayVariant = "direct" | "remux" | "h264";

export interface VideoFacts {
  filename: string;
  mime?: string | null;
  /** ffprobe format_long_name(如 "Matroska / WebM"),可空 */
  container?: string | null;
  /** ffprobe codec_name(hevc/h264/vp9/av1/mpeg4…)或 "hevc (Main 10)" 形式的描述 */
  videoCodec?: string | null;
  profile?: string | null;
  pixFmt?: string | null;
  audioCodec?: string | null;
  width?: number | null;
  height?: number | null;
}

export type ContainerClass = "mp4" | "webm" | "other";
export type VideoClass = "safe" | "conditional" | "transcode" | "unknown";

export interface PlaybackPlan {
  /** 推荐降级阶梯,至少一项;最后一项(h264)总能播放 */
  ladder: PlayVariant[];
  /** 浏览器 canPlayType 探测串;缺省 = 该级无需探测(视为可用) */
  checks: Partial<Record<PlayVariant, string>>;
  /** 判定依据(调试/UI 展示用) */
  reasons: string[];
  container: ContainerClass;
  videoClass: VideoClass;
  videoCodec: string | null;
  audioCodec: string | null;
  bitDepth: number;
  /** remux 时音频是否需要转 AAC */
  audioNeedsAac: boolean;
}

const MP4_EXT = /\.(mp4|m4v|mov)$/i;
const WEBM_EXT = /\.webm$/i;

/** 把 "hevc (Main 10)" 拆成 {codec, profile};已是纯 codec_name 则原样返回 */
export function splitCodec(raw: string | null | undefined): { codec: string | null; profile: string | null } {
  const s = (raw ?? "").trim();
  if (!s) return { codec: null, profile: null };
  const m = /^([A-Za-z0-9_]+)\s*(?:\((.*)\))?$/.exec(s);
  if (!m) return { codec: s.toLowerCase(), profile: null };
  return { codec: m[1].toLowerCase(), profile: m[2]?.trim() || null };
}

export function containerOf(f: Pick<VideoFacts, "filename" | "mime">): ContainerClass {
  if (MP4_EXT.test(f.filename)) return "mp4";
  if (WEBM_EXT.test(f.filename)) return "webm";
  const mime = (f.mime ?? "").toLowerCase().trim();
  if (/^video\/(mp4|x-m4v|quicktime)$/.test(mime)) return "mp4";
  if (mime === "video/webm") return "webm";
  return "other";
}

export function bitDepthOf(pixFmt?: string | null, profile?: string | null): number {
  const m = /(\d{2})(?:le|be)$/.exec(pixFmt ?? "");
  if (m) return Number(m[1]);
  const p = /(?:main|profile|high)\s*(10|12)\b/i.exec(profile ?? "");
  if (p) return Number(p[1]);
  return 8;
}

function is420(pixFmt?: string | null, profile?: string | null): boolean {
  const px = pixFmt ?? "";
  if (px) return /^(yuvj?420p|nv12|nv21|yuva420p|yuv420p(10|12)(le|be)|p010(le|be)?)$/.test(px);
  return !/4:2:2|4:4:4|rext/i.test(profile ?? "");
}

function videoClassOf(
  codec: string | null,
  pixFmt: string | null,
  profile: string | null,
  container: ContainerClass,
): { cls: VideoClass; reason: string } {
  if (!codec) return { cls: "unknown", reason: "video-codec-unknown" };
  const depth = bitDepthOf(pixFmt, profile);
  switch (codec) {
    case "h264":
      // 浏览器的 H.264 解码器基本只支持 8-bit 4:2:0;High 10 / 4:2:2 / 4:4:4 几乎没有浏览器能解
      if (depth > 8) return { cls: "transcode", reason: `h264-${depth}bit` };
      if (!is420(pixFmt, profile)) return { cls: "transcode", reason: "h264-non-420" };
      return { cls: "safe", reason: "h264-8bit" };
    case "hevc":
    case "h265":
      // HEVC 取决于浏览器/硬件(Safari、带硬解的 Chrome/Edge);RExt(4:2:2/4:4:4/12-bit)基本无人支持
      if (depth > 10 || !is420(pixFmt, profile)) return { cls: "transcode", reason: "hevc-rext" };
      return { cls: "conditional", reason: `hevc-${depth}bit` };
    case "vp9":
      return depth > 10 || !is420(pixFmt, profile)
        ? { cls: "transcode", reason: "vp9-profile" }
        : { cls: "conditional", reason: `vp9-${depth}bit` };
    case "av1":
      return depth > 10 || !is420(pixFmt, profile)
        ? { cls: "transcode", reason: "av1-profile" }
        : { cls: "conditional", reason: `av1-${depth}bit` };
    case "vp8":
      // VP8 只能放进 WebM;MKV 里的 VP8 无法无损搬进 MP4
      return container === "webm" ? { cls: "conditional", reason: "vp8-webm" } : { cls: "transcode", reason: "vp8-not-webm" };
    default:
      // mpeg4(DivX/Xvid)、mpeg2、wmv、vc1、theora、prores、rv40 …
      return { cls: "transcode", reason: `codec-${codec}` };
  }
}

/** 视频编码 → canPlayType 的 codecs 串(level 取保守的常见值,浏览器只据此判断有无对应解码器) */
export function videoCodecString(codec: string | null, depth: number, width?: number | null, height?: number | null): string | null {
  const big = (height ?? 0) > 1440 || (width ?? 0) > 2560;
  switch (codec) {
    case "h264":
      return "avc1.640028";
    case "hevc":
    case "h265":
      return depth >= 10 ? `hvc1.2.4.L${big ? 153 : 120}.B0` : `hvc1.1.6.L${big ? 153 : 120}.B0`;
    case "vp9":
      return depth >= 10 ? "vp09.02.10.10" : "vp09.00.10.08";
    case "av1":
      return depth >= 10 ? "av01.0.08M.10" : "av01.0.08M.08";
    case "vp8":
      return "vp8";
    default:
      return null;
  }
}

const AUDIO_STR: Record<string, string> = { aac: "mp4a.40.2", mp3: "mp4a.6B", opus: "opus", vorbis: "vorbis", flac: "flac" };
/** 在 MP4 里被各主流浏览器广泛支持的音频编码(ac3/eac3/dts/truehd/pcm/wma/alac/amr 等一律视为需转 AAC) */
const MP4_AUDIO_OK = new Set(["aac", "mp3", "opus", "flac"]);
const WEBM_AUDIO_OK = new Set(["opus", "vorbis"]);

function codecs(v: string | null, a: string | null): string {
  return [v, a].filter(Boolean).join(", ");
}

/**
 * 规划播放方案。
 * @param facts 来自 ffprobe 元数据(`meta.video`)与文件名/MIME;缺失字段按「未知」处理
 * @param opts.compat 服务端能否做兼容转换(有 ffmpeg 且未被 VIDEO_TRANSCODE 关闭);false 时 ladder 只剩 direct
 */
export function planPlayback(facts: VideoFacts, opts: { compat?: boolean } = {}): PlaybackPlan {
  const compat = opts.compat !== false;
  const container = containerOf(facts);
  const vs = splitCodec(facts.videoCodec);
  const as = splitCodec(facts.audioCodec);
  const profile = facts.profile ?? vs.profile;
  const pixFmt = facts.pixFmt ?? null;
  const depth = bitDepthOf(pixFmt, profile);
  const { cls, reason } = videoClassOf(vs.codec, pixFmt, profile, container);
  const reasons: string[] = [reason];
  const audio = as.codec;
  const vstr = videoCodecString(vs.codec, depth, facts.width, facts.height);

  const base = { container, videoClass: cls, videoCodec: vs.codec, audioCodec: audio, bitDepth: depth };
  const finish = (ladder: PlayVariant[], checks: PlaybackPlan["checks"], audioNeedsAac: boolean): PlaybackPlan => {
    let l = ladder;
    if (!compat) {
      l = ["direct"];
      reasons.push("compat-disabled");
    }
    return { ...base, ladder: l, checks: compat ? checks : {}, reasons, audioNeedsAac };
  };

  // 编码未知(ffprobe 缺失/文件头损坏):只能按容器猜,浏览器运行时失败再降级
  if (cls === "unknown") {
    return finish(container === "other" ? ["remux", "h264"] : ["direct", "h264"], {}, false);
  }

  // 浏览器基本没有解码器 → 直接转码
  if (cls === "transcode") {
    return finish(["h264"], {}, true);
  }

  const audioOk = !audio || (container === "webm" ? WEBM_AUDIO_OK.has(audio) : MP4_AUDIO_OK.has(audio));
  const checks: PlaybackPlan["checks"] = {};
  const ladder: PlayVariant[] = [];

  const directContainerOk = container === "mp4" || container === "webm";
  if (directContainerOk && audioOk) {
    ladder.push("direct");
    if (cls === "conditional" && vstr) {
      checks.direct = `${container === "webm" ? "video/webm" : "video/mp4"}; codecs="${codecs(vstr, audio ? AUDIO_STR[audio] ?? null : null)}"`;
    }
  } else {
    reasons.push(directContainerOk ? `audio-${audio}-not-portable` : "container-not-web");
  }

  // remux:视频直通进 MP4(vp8 不能进 MP4;WebM 容器内容不兼容时不做 remux,直接转码更稳)
  const remuxable = vs.codec !== "vp8" && container !== "webm";
  if (remuxable && !ladder.includes("direct")) {
    ladder.push("remux");
    if (cls === "conditional" && vstr) checks.remux = `video/mp4; codecs="${codecs(vstr, audio ? AUDIO_STR.aac : null)}"`;
  }

  ladder.push("h264");
  return finish(ladder, checks, !!audio && !(audio === "aac" || audio === "mp3"));
}

/** 浏览器按自身 canPlayType 选择阶梯起点(h264 恒可用,作为兜底) */
export function chooseStartVariant(plan: Pick<PlaybackPlan, "ladder" | "checks">, canPlayType: (type: string) => string): PlayVariant {
  for (const v of plan.ladder) {
    const probe = plan.checks[v];
    if (!probe) return v;
    let ok = "";
    try {
      ok = canPlayType(probe);
    } catch {
      ok = "";
    }
    if (ok) return v;
  }
  return plan.ladder[plan.ladder.length - 1] ?? "direct";
}

/** 当前方案失败后的下一级;已是最后一级返回 null */
export function nextVariant(plan: Pick<PlaybackPlan, "ladder">, current: PlayVariant): PlayVariant | null {
  const i = plan.ladder.indexOf(current);
  if (i < 0) return plan.ladder[0] ?? null;
  return plan.ladder[i + 1] ?? null;
}

export function isCompatVariant(v: string | null | undefined): v is "remux" | "h264" {
  return v === "remux" || v === "h264";
}

/** 判断「<video> 已加载元数据却没有视频轨道可显示」:音频能播、画面是封面图的典型症状 */
export function videoTrackUndecodable(s: { readyState: number; duration: number; videoWidth: number; videoHeight: number }): boolean {
  return s.readyState >= 1 && Number.isFinite(s.duration) && s.duration > 0 && s.videoWidth === 0 && s.videoHeight === 0;
}
