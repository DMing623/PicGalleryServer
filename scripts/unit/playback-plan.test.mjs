// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import test from "node:test";
import assert from "node:assert/strict";
import {
  bitDepthOf,
  chooseStartVariant,
  containerOf,
  nextVariant,
  planPlayback,
  splitCodec,
  videoTrackUndecodable,
} from "../../src/lib/playback-plan.ts";

const f = (over) => ({ filename: "a.mp4", mime: "video/mp4", videoCodec: "h264", pixFmt: "yuv420p", audioCodec: "aac", ...over });

test("splitCodec / bitDepthOf / containerOf", () => {
  assert.deepEqual(splitCodec("hevc (Main 10)"), { codec: "hevc", profile: "Main 10" });
  assert.deepEqual(splitCodec("h264"), { codec: "h264", profile: null });
  assert.deepEqual(splitCodec(null), { codec: null, profile: null });
  assert.equal(bitDepthOf("yuv420p10le"), 10);
  assert.equal(bitDepthOf("yuv420p"), 8);
  assert.equal(bitDepthOf(null, "Main 10"), 10);
  assert.equal(containerOf({ filename: "x.MKV", mime: "video/x-matroska" }), "other");
  assert.equal(containerOf({ filename: "x.MOV" }), "mp4");
  assert.equal(containerOf({ filename: "noext", mime: "video/webm" }), "webm");
});

test("回归:MKV + HEVC Main10 + AAC(只能看到封面、进度条在走)→ 先 remux,再 h264,并带 HEVC Main10 探测串", () => {
  const p = planPlayback(
    f({ filename: "x [1080P HEVC-10Bit AAC 2.0].mkv", mime: "video/x-matroska", videoCodec: "hevc (Main 10)", pixFmt: "yuv420p10le", width: 1920, height: 1080 }),
  );
  assert.deepEqual(p.ladder, ["remux", "h264"]);
  assert.match(p.checks.remux, /hvc1\.2\.4\.L120\.B0/);
  assert.match(p.checks.remux, /mp4a\.40\.2/);
  assert.equal(p.checks.direct, undefined);
  // 浏览器没有 HEVC 解码器 → 直接选 h264;有则选 remux
  assert.equal(chooseStartVariant(p, () => ""), "h264");
  assert.equal(chooseStartVariant(p, (t) => (t.includes("hvc1") ? "probably" : "")), "remux");
  assert.equal(nextVariant(p, "remux"), "h264");
  assert.equal(nextVariant(p, "h264"), null);
});

test("普通 MP4 H.264 8-bit AAC:direct,无需探测;兜底 h264", () => {
  const p = planPlayback(f());
  assert.deepEqual(p.ladder, ["direct", "h264"]);
  assert.deepEqual(p.checks, {});
  assert.equal(chooseStartVariant(p, () => ""), "direct");
});

test("MP4 + HEVC:direct 带探测,不支持时跳过 direct 直达 h264(remux 同编码无意义)", () => {
  const p = planPlayback(f({ videoCodec: "hevc", pixFmt: "yuv420p", width: 3840, height: 2160 }));
  assert.deepEqual(p.ladder, ["direct", "h264"]);
  assert.match(p.checks.direct, /hvc1\.1\.6\.L153\.B0/);
  assert.equal(chooseStartVariant(p, () => ""), "h264");
});

test("H.264 High10 / 4:2:2、DivX、WMV 等浏览器无解码器 → 只走 h264", () => {
  for (const x of [
    { videoCodec: "h264", pixFmt: "yuv420p10le" },
    { videoCodec: "h264", pixFmt: "yuv422p" },
    { videoCodec: "mpeg4", filename: "a.avi", mime: "video/x-msvideo" },
    { videoCodec: "wmv3", filename: "a.wmv" },
    { videoCodec: "prores", filename: "a.mov" },
    { videoCodec: "hevc", pixFmt: "yuv444p" },
  ]) {
    const p = planPlayback(f(x));
    assert.deepEqual(p.ladder, ["h264"], JSON.stringify(x));
    assert.equal(chooseStartVariant(p, () => "probably"), "h264");
  }
});

test("MKV + H.264 8-bit + AAC:remux 即可,无需探测", () => {
  const p = planPlayback(f({ filename: "a.mkv", mime: "video/x-matroska" }));
  assert.deepEqual(p.ladder, ["remux", "h264"]);
  assert.deepEqual(p.checks, {});
  assert.equal(chooseStartVariant(p, () => ""), "remux");
  assert.equal(p.audioNeedsAac, false);
});

test("音频不可移植(AC-3/DTS/TrueHD):MP4 里也不能 direct,需 remux 并转 AAC", () => {
  for (const a of ["ac3", "eac3", "dts", "truehd", "pcm_s16le"]) {
    const p = planPlayback(f({ audioCodec: a }));
    assert.deepEqual(p.ladder, ["remux", "h264"], a);
    assert.equal(p.audioNeedsAac, true);
  }
});

test("WebM:VP9+Opus 直接播;VP8 在 MKV 里只能转码;WebM 里 AC-3 不 remux", () => {
  const w = planPlayback(f({ filename: "a.webm", mime: "video/webm", videoCodec: "vp9", audioCodec: "opus" }));
  assert.deepEqual(w.ladder, ["direct", "h264"]);
  assert.match(w.checks.direct, /^video\/webm; codecs="vp09\.00\.10\.08, opus"$/);
  assert.deepEqual(planPlayback(f({ filename: "a.mkv", mime: "video/x-matroska", videoCodec: "vp8", audioCodec: "vorbis" })).ladder, ["h264"]);
  assert.deepEqual(planPlayback(f({ filename: "a.webm", mime: "video/webm", videoCodec: "vp9", audioCodec: "ac3" })).ladder, ["h264"]);
});

test("无元数据(ffprobe 缺失):按容器猜测,保证有兜底", () => {
  assert.deepEqual(planPlayback({ filename: "a.mp4" }).ladder, ["direct", "h264"]);
  assert.deepEqual(planPlayback({ filename: "a.mkv" }).ladder, ["remux", "h264"]);
});

test("服务端无法做兼容转换(无 ffmpeg / VIDEO_TRANSCODE=false):只剩 direct,不带探测串", () => {
  const p = planPlayback(f({ filename: "a.mkv", videoCodec: "hevc", pixFmt: "yuv420p10le" }), { compat: false });
  assert.deepEqual(p.ladder, ["direct"]);
  assert.deepEqual(p.checks, {});
  assert.ok(p.reasons.includes("compat-disabled"));
  assert.equal(chooseStartVariant(p, () => ""), "direct");
  assert.equal(nextVariant(p, "direct"), null);
});

test("videoTrackUndecodable:有时长却没有视频尺寸 = 视频轨无法解码", () => {
  assert.equal(videoTrackUndecodable({ readyState: 1, duration: 542, videoWidth: 0, videoHeight: 0 }), true);
  assert.equal(videoTrackUndecodable({ readyState: 1, duration: 542, videoWidth: 1920, videoHeight: 1080 }), false);
  assert.equal(videoTrackUndecodable({ readyState: 0, duration: NaN, videoWidth: 0, videoHeight: 0 }), false);
  assert.equal(videoTrackUndecodable({ readyState: 1, duration: Infinity, videoWidth: 0, videoHeight: 0 }), false);
});
