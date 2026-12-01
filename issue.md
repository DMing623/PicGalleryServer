# PicGalleryServer 视频播放延迟/无法播放与进度条拖动流量异常问题诊断报告 (issue.md)

> **任务背景**：针对 Web 端发现的两个视频播放问题进行实测取证与源码走查：
> 1. **问题一（Issue #1）**：部分从 Twitter/X 下载的视频在 Web 端无法播放或迟迟不开始，尽管详情面板展示的帧率、码率、时长、分辨率以及音视频编码格式与其他正常视频表面上毫无区别（测试样本：`https://video.twimg.com/amplify_video/2127772502445166592/vid/avc1/1080x1920/csAayoof3173hsiV.mp4?tag=29`）。
> 2. **问题二（Issue #2）**：拖动视频进度条（Seek）时，HTTP Range 似乎未按预期节省流量，通过流量监控可观察到下行流量显著增大，表现为持续缓存/下载目标时间节点之前的视频数据。
>
> **约束遵循**：已通读 `project.md`（`v1.5.3`）确认模块职责与黑盒契约；本次**仅新增本 `issue.md` 报告并推送到 GitHub，不改动任何业务源码**。

---

## 目录

1. [测试样本二进制级实测数据总览](#1-测试样本二进制级实测数据总览)
2. [Issue #1：Twitter 视频在 Web 端无法播放或迟迟不开始的根因与解决方案](#2-issue-1twitter-视频在-web-端无法播放或迟迟不开始的根因与解决方案)
   - [2.1 为什么表面元数据（帧率/码率/时长/编码）看起来完全正常？](#21-为什么表面元数据帧率码率时长编码看起来完全正常)
   - [2.2 根因一：`Twitter-vork muxer` 非标 `ctts v1` 负偏移 + `cslg` + 缺失 `edts/elst` 导致解码时间戳跳变与卡死](#22-根因一twitter-vork-muxer-非标-ctts-v1-负偏移--cslg--缺失-edtselst-导致解码时间戳跳变与卡死)
   - [2.3 根因二：首块音视频交织严重失步（首段连续 455 KB 视频后才出现首帧音频）导致迟迟不开始](#23-根因二首块音视频交织严重失步首段连续-455-kb-视频后才出现首帧音频导致迟迟不开始)
   - [2.4 根因三：容器超大多尺度时间基冲突与 H.264 SPS VUI `300,000 fps` 异常时钟参数](#24-根因三容器超大多尺度时间基冲突与-h264-sps-vui-300000-fps-异常时钟参数)
   - [2.5 根因四（项目代码直接原因）：`mp4.ts` 与 `faststart.ts` 仅凭 `moovOffset < mdatOffset` 判定 `native`，完全跳过了 FFmpeg 重封装修复](#25-根因四项目代码直接原因mp4ts-与-faststartts-仅凭-moovoffset--mdatoffset-判定-native完全跳过了-ffmpeg-重封装修复)
   - [2.6 Issue #1 完整解决方法](#26-issue-1-完整解决方法)
3. [Issue #2：拖动视频进度条时下行流量激增、缓存下载目标时间点之前视频的根因与解决方案](#3-issue-2拖动视频进度条时下行流量激增缓存下载目标时间点之前视频的根因与解决方案)
   - [3.1 根因一（核心服务端缺陷）：`files.ts` 硬编码 `Cache-Control: private, no-store`，彻底禁用浏览器 HTTP 206 稀疏范围缓存（Sparse Cache）](#31-根因一核心服务端缺陷filests-硬编码-cache-control-private-no-store彻底禁用浏览器-http-206-稀疏范围缓存sparse-cache)
   - [3.2 根因二：开放式 `Range: bytes=start-` 始终返回全剩余文件长度 + 浏览器 `MultiBuffer` 前向顺序读取合并与拖拽风暴](#32-根因二开放式-range-bytesstart--始终返回全剩余文件长度--浏览器-multibuffer-前向顺序读取合并与拖拽风暴)
   - [3.3 根因三（编码层关键帧对齐物理限制）：`x264` 关闭场景切换关键帧（`keyint=infinite, scenecut=0`）导致单 GOP 高达 3MB，Seek 必须回退下载前序关键帧之后的全部数据](#33-根因三编码层关键帧对齐物理限制x264-关闭场景切换关键帧keyintinfinite-scenecut0导致单-gop-高达-3mbseek-必须回退下载前序关键帧之后的全部数据)
   - [3.4 根因四：缺少 `X-Accel-Buffering: no` 导致反向代理（Nginx 等）后台全速预读整部视频](#34-根因四缺少-x-accel-buffering-no-导致反向代理nginx-等后台全速预读整部视频)
   - [3.5 根因五：`issueStreamToken` 每次生成不同 `exp` + `Viewer.tsx` `<video key={d.streamUrl}>` 破坏缓存与触发重挂载](#35-根因五issuestreamtoken-每次生成不同-exp--viewertsx-video-keydstreamurl-破坏缓存与触发重挂载)
   - [3.6 Issue #2 完整解决方法](#36-issue-2-完整解决方法)

---

## 1. 测试样本二进制级实测数据总览

对测试样本 `csAayoof3173hsiV.mp4?tag=29`（`22,582,179` 字节 ≈ `21.54 MiB`）执行 ISOBMFF/MP4 全量 Box 树解析与 H.264/AAC 位流拆解，得到的精确结构如下：

```
ftyp (offset=0, size=24)              major_brand="isom", minor_version=1, compatible_brands=["isom", "iso4"]
moov (offset=24, size=30525)          ← 位于 mdat 之前！
  ├─ mvhd (offset=32, size=108)       version=0, timescale=480000, duration=13332480 (27.7760s)
  ├─ iods (offset=140, size=21)       version=0, InitialObjectDescriptorBox
  ├─ trak #1 [Video] (offset=161, size=15976)
  │    ├─ tkhd (offset=169, size=92)  flags=0x000003, track_id=1, duration=13309296 (27.7277s), 1080×1920
  │    └─ mdia (offset=261, size=15876)
  │         ├─ mdhd (offset=269, size=32)   timescale=3000000, duration=83183100 (27.7277s)
  │         ├─ hdlr (offset=301, size=51)   handler_type="vide", name="Twitter-vork muxer"
  │         └─ minf → stbl (offset=416, size=15721)
  │              ├─ stsd (offset=424, size=190)   avc1 (1080×1920) + avcC (High@L5.0, 5 refs) + pasp + btrt
  │              ├─ stts (offset=614, size=24)    1 entry: sampleCount=831, sampleDelta=100100 (29.97003 fps)
  │              ├─ ctts (offset=638, size=6184)  version=1 (有符号负偏移!), 771 entries, 范围 [-200200, +300300]
  │              ├─ cslg (offset=6822, size=32)   leastDecodeToDisplayDelta=-200200, greatest=300300
  │              ├─ stss (offset=6854, size=56)   共 10 个关键帧: [1, 91, 181, 271, 361, 451, 541, 631, 721, 811]
  │              ├─ stsc (offset=6910, size=2560) Chunk #1 含 14 帧, 后续每 Chunk 含 1~2 帧
  │              ├─ stsz (offset=9470, size=3344) 共 831 个视频样本
  │              ├─ stco (offset=12814, size=2480) 共 616 个视频 Chunk (首偏移 30557, 末偏移 22561477)
  │              └─ sdtp (offset=15294, size=843)
  └─ trak #2 [Audio] (offset=16137, size=14412)
       ├─ tkhd (offset=16145, size=92)  flags=0x000003, track_id=2, duration=13332480 (27.7760s)
       └─ mdia (offset=16237, size=14312)
            ├─ mdhd (offset=16245, size=32)   timescale=480000, duration=13332480 (27.7760s)
            ├─ hdlr (offset=16277, size=51)   handler_type="soun", name="Twitter-vork muxer"
            └─ minf → stbl (offset=16388, size=14161)
                 ├─ stsd (offset=16396, size=91)   mp4a (2ch, 16-bit, 48000Hz) + esds (AAC LC)
                 ├─ stts (offset=16487, size=24)   1 entry: sampleCount=1302, sampleDelta=10240 (46.875 fps)
                 ├─ stsc (offset=16511, size=5008) Chunk #1 含 22 帧, 后续每 Chunk 含 1~3 帧
                 ├─ stsz (offset=21519, size=5228) 共 1302 个音频样本
                 ├─ stco (offset=26747, size=2488) 共 618 个音频 Chunk (首偏移 485638, 末偏移 22581799)
                 └─ sdtp (offset=29235, size=1314)
mdat (offset=30549, size=22551572)
free (offset=22582121, size=58)
```

---

## 2. Issue #1：Twitter 视频在 Web 端无法播放或迟迟不开始的根因与解决方案

- **性质判定**：✅ **确实是缺陷（由 Twitter 专有 `Twitter-vork muxer` 非标容器结构 + 本项目 `mp4.ts`/`faststart.ts` 仅检测 `moov < mdat` 导致跳过 FFmpeg 重封装共同触发）**
- **涉及文件与代码定位**：
  - `src/server/media/mp4.ts`：第 129–266 行（`parseMp4BoxesFromBuffer`）、第 272–440 行（`inspectMp4File`）
  - `src/server/media/faststart.ts`：第 233–242 行（`runFfmpegRemux`）、第 269–401 行（`generateFastStart`）、第 430–459 行（`prewarmVideoFastStart`）、第 469–537 行（`resolveVideoPlaybackSource`）
  - `src/server/media/metadata.ts`：第 492–557 行（`probeVideo`）
  - `src/components/Viewer.tsx`：第 543–556 行（`<video>` 渲染逻辑）

### 2.1 为什么表面元数据（帧率/码率/时长/编码）看起来完全正常？

查看 `src/server/media/metadata.ts` 第 492–539 行 `probeVideo()` 的实现：
```ts
const v = j.streams?.find((s) => s.codec_type === "video");
const a = j.streams?.find((s) => s.codec_type === "audio");
...
const fr = String(v?.avg_frame_rate ?? v?.r_frame_rate ?? "0/1").split("/");
const fps = Number(fr[0]) / (Number(fr[1]) || 1);
```
`probeVideo()` 只提取了 `ffprobe` 汇总后的高维表层字段并存入 `pgs_media.meta.video`：
- `videoCodec`: `"h264 (High)"`
- `resolution`: `"1080x1920"`
- `frameRate`: `"29.97 fps"`（来自 `avg_frame_rate = 3000000 / 100100`）
- `pixelFormat`: `"yuv420p"`
- `videoBitrate`: `"6378 kbps"`
- `audioCodec`: `"aac"`，`sampleRate`: `"48000 Hz"`，`audioChannels`: `2`

这些表层字段与任何普通手机拍摄或 FFmpeg 导出的 MP4 完全一致，**完全掩盖了底层 ISOBMFF 容器 Box 结构、时间戳偏移表（`ctts`/`cslg`）、音视频交织偏移（`stco`）与 H.264 VUI 时钟的严重异常**。

---

### 2.2 根因一：`Twitter-vork muxer` 非标 `ctts v1` 负偏移 + `cslg` + 缺失 `edts/elst` 导致解码时间戳跳变与卡死

实测解析测试视频的 `hdlr` Box（偏移 `301` 和 `16277`）可知，该视频由 Twitter 内部专有封装器 **`Twitter-vork muxer`** 生成（并非标准 FFmpeg/libavformat 或 L-SMASH）。

该视频的 H.264 码流含 3 层 B 帧金字塔（SEI：`bframes=3 b_pyramid=2`），因此存在显示时间（PTS）早于解码时间（DTS）的帧：
1. **标准 MP4（`isom` / `mp42`）的规范做法**：
   - 使用 `ctts` **Version 0**（所有 `sample_offset` 均为**非负无符号整数 `uint32`**，如 `+200200, +500500, +200200, 0, +100100...`）；
   - 同时在 `trak` 下写入 `edts -> elst`（Edit List Box，`media_time = 200200`），将整个视频轨的初始显示时间平移回 `0`。
2. **`Twitter-vork muxer` 的非标做法**：
   - 顶层 `ftyp` 声明主品牌 `major_brand = "isom"`（`compatible_brands = ["isom", "iso4"]`）；
   - **完全省略了 `edts` / `elst` Box**；
   - 在 `stbl` 中直接写入了 **`ctts` Version 1（有符号 `int32` 负偏移）** 与 **`cslg`（`CompositionToDecodeBox`）**。
   - 实测提取测试视频前 10 帧的时间戳数据如下（`mdhd.timescale = 3,000,000`，单帧 `delta = 100,100`）：

| 帧序号 | DTS (ticks) | DTS (秒) | `ctts` 有符号偏移 (`int32`) | 正确 PTS (秒) | 若按 `isom` 规范/`uint32` 解析的异常 PTS (秒) |
|---:|---:|---:|---:|---:|---:|
| Frame #1 (IDR) | `0` | `0.0000s` | `0` | `0.0000s` | `0.0000s` |
| Frame #2 (P) | `100,100` | `0.0334s` | `+300,300` | `0.1335s` | `0.1335s` |
| Frame #3 (B) | `200,200` | `0.0667s` | `0` | `0.0667s` | `0.0667s` |
| **Frame #4 (b)** | **`300,300`** | **`0.1001s`** | **`-200,200` (`0xFFFCF1F8`)** | **`0.0334s`** | **`1431.6891s` (≈23.8 分钟!)** |
| **Frame #5 (b)** | **`400,400`** | **`0.1335s`** | **`-100,100` (`0xFFFE78FC`)** | **`0.1001s`** | **`1431.7559s` (≈23.8 分钟!)** |
| Frame #6 (P) | `500,500` | `0.1668s` | `+300,300` | `0.2669s` | `0.2669s` |
| Frame #7 (B) | `600,600` | `0.2002s` | `0` | `0.2002s` | `0.2002s` |
| **Frame #8 (b)** | **`700,700`** | **`0.2336s`** | **`-200,200` (`0xFFFCF1F8`)** | **`0.1668s`** | **`1431.8226s` (≈23.8 分钟!)** |

- **后果**：
  - 根据 ISO/IEC 14496-12 标准，主品牌 `isom` 明确**不允许**使用 `ctts version=1` 及 `cslg` Box。
  - 在遵循 `isom` 规范或依赖 `edts/elst` 校准首帧偏移的浏览器媒体引擎（尤其是 Apple WebKit/Safari、iOS/macOS 硬件解复用管线、部分 Android/桌面硬件解码器）中，遇到无 `elst` 的 `ctts v1` 负偏移或 `Twitter-vork muxer` 在部分动态帧率视频中产生的非单调 DTS（`Non-monotonous DTS`）时，会出现 **PTS 溢出跳变到 23 分钟后、首帧后画面定格卡死、音画严重不同步或直接拒绝播放**。

---

### 2.3 根因二：首块音视频交织严重失步（首段连续 `455 KB` 视频后才出现首帧音频）导致“迟迟不开始”

对测试视频 `mdat`（起始偏移 `30,549`）中的音视频 Chunk 物理排列顺序进行实测统计，前 4 个 Chunk 的分布如下：

| 物理顺序 | 轨道类型 | Chunk 序号 | 起始字节偏移 | 结束字节偏移 | 字节长度 | 包含样本数 | 覆盖时间范围 (DTS) |
|---:|:---:|---:|---:|---:|---:|---:|---|
| 第 1 块 | **Video (`V`)** | Chunk #1 | **`30,557`** | **`485,638`** | **`455,081 B` (444.4 KB)** | **14 帧** | `0.000s ~ 0.467s` |
| 第 2 块 | **Audio (`A`)** | Chunk #1 | **`485,638`** | `493,662` | `8,024 B` (7.8 KB) | **22 帧** | `0.000s ~ 0.469s` |
| 第 3 块 | Video (`V`) | Chunk #2 | `493,662` | `503,354` | `9,692 B` | 1 帧 | `0.467s ~ 0.501s` |
| 第 4 块 | Audio (`A`) | Chunk #2 | `503,354` | `503,701` | `347 B` | 1 帧 | `0.469s ~ 0.491s` |

- **后果**：
  - 在 `t = 0.000s` 起播位置，**第 1 帧视频（`offset = 30,557`）与第 1 帧音频（`offset = 485,638`）之间隔了整整 `455,081 字节`（14 个完整的 1080×1920 高清视频帧）**！而在 `t = 9.009s`（Keyframe #4）处，同时间戳的音视频偏移差也达到 `224,244 字节`。
  - Web 端 `src/components/Viewer.tsx` 第 549 行设置了 `<video preload="metadata">`。浏览器加载视频时，先拉取头部解析 `moov`，随后为进入 `HAVE_METADATA` / `HAVE_FUTURE_DATA`（`canplay`）状态，音视频解复用器必须同时缓冲到 `t = 0` 的视频首帧和 `t = 0` 的音频首帧。
  - 由于 `t = 0` 的音频首帧被 `Twitter-vork muxer` 塞在了近 **500 KB** 之后，浏览器无法在读取首帧视频后立即初始化音频解码管线，必须等待网络完整串行下载完前 14 帧 1080p 视频后才能拿到第一个音频包，从而造成明显的起播迟滞（“迟迟不开始”）。

---

### 2.4 根因三：容器超大多尺度时间基冲突与 H.264 SPS VUI `300,000 fps` 异常时钟参数

实测拆解测试视频 `stsd -> avc1 -> avcC` 中的 25 字节 SPS RBSP（`67640032acd9804403c79784000003000400249f003c60c668`）及各层 Header，发现三处反常编码/容器参数：
1. **H.264 SPS VUI 帧率时钟高达 `300,000 fps`**：
   - SPS VUI 中 `timing_info_present_flag = 1`，但其写入的 `num_units_in_tick = 1`、`time_scale = 600,000`、`fixed_frame_rate_flag = 0`。
   - 按 H.264 规范，码流层声明的帧率为 `time_scale / (2 * num_units_in_tick) = 600,000 / 2 = 300,000 fps`！
2. **容器内多处 Timescale 与 Duration 互相矛盾**：
   - `mvhd`（全局电影头）：`timescale = 480,000`，`duration = 13,332,480`（**`27.7760s`**）；
   - 视频 `tkhd`：`duration = 13,309,296`（按 `mvhd.timescale` 折算为 **`27.7277s`**）；
   - 视频 `mdhd`：`timescale = 3,000,000`（异常大的三百万时间基），`duration = 83,183,100`（**`27.7277s`**）；
   - 音频 `mdhd`：`timescale = 480,000`，`duration = 13,332,480`（**`27.7760s`**）。
3. **H.264 等级高达 `High@L5.0`（`profile_idc = 100, level_idc = 50, max_num_ref_frames = 5`）**：
   - 虽然分辨率仅为 `1080×1920`（标准 Level 4.0/4.1 即可承载），但编码器标记为了 `Level 5.0` 且 `ref = 5`，部分移动端/低功耗 Web 硬件解码器对 Level 5.0 + 异常 VUI tick_rate 的检验更为严格。

---

### 2.5 根因四（项目代码直接原因）：`mp4.ts` 与 `faststart.ts` 仅凭 `moovOffset < mdatOffset` 判定 `native`，完全跳过了 FFmpeg 重封装修复

查看项目中 `src/server/media/mp4.ts` 与 `src/server/media/faststart.ts` 的现有实现：

1. **`src/server/media/mp4.ts`（第 249–251 行、第 419–421 行）**：
   ```ts
   const valid = moovOffset !== null && mdatOffset !== null && pos === st.size;
   const fastStart = valid && moovOffset! < mdatOffset!;
   const needsFastStart = valid && mdatOffset! < moovOffset!;
   ```
2. **`src/server/media/faststart.ts`（第 305–317 行）**：
   ```ts
   const srcCheck = await inspectMp4File(srcPath);
   if (!srcCheck.isMp4 || !srcCheck.valid) {
     throw new Error(srcCheck.reason || "invalid_mp4_source");
   }
   if (srcCheck.fastStart) {
     // 原文件本身已满足 moov < mdat,无需重复执行 FFmpeg 或生成派生文件
     st.native.set(key, Date.now());
     if (st.native.size > 10_000) st.native.clear();
     st.tasks.set(key, { status: "native", attempts: attempt, nextRetryAt: 0, lastError: null, updatedAt: Date.now() });
     st.stats.native++;
     return { kind: "native" };
   }
   ```

- **问题所在**：
  - 对测试视频运行 `inspectMp4File("/tmp/twitter_test.mp4")`，返回结果为：
    ```json
    {
      "isMp4": true,
      "valid": true,
      "fastStart": true,
      "needsFastStart": false,
      "moovOffset": 24,
      "moovSize": 30525,
      "mdatOffset": 30549,
      "mdatSize": 22551572
    }
    ```
  - 因为 `Twitter-vork muxer` 生成的 MP4 顶层 `moov`（偏移 `24`）本来就在 `mdat`（偏移 `30,549`）之前，`mp4.ts` 直接给出 `fastStart: true`。
  - 于是 `faststart.ts` 立即将该视频记入 `st.native` 集合（`/api/v1/media/:id/stream` 响应头返回 `x-pgs-faststart: native`），**完全跳过了 `runFfmpegRemux`！**
  - 实际上，如果对该视频执行一次 `ffmpeg` 重封装，FFmpeg 的 MP4 muxer（`libavformat/movenc.c`）会自动把 `ctts v1` 负偏移转换为标准 `ctts v0` + `edts/elst` Edit List、移除 `cslg`/`iods`、修正时间基并将首段相距 455 KB 的音视频包重新按 DTS 紧密交织。**正因为项目仅检查了 `moovOffset < mdatOffset` 这一个条件，导致所有 `moov` 在前但内部容器结构畸形的 `Twitter-vork muxer` 视频（以及 `ftyp+moov+moof+mdat` 形态的 fMP4 分片视频）100% 漏网，原样直出给浏览器而引发播放故障！**
  - 此外，`mp4.ts` 还存在两处导致重封装失效的边界问题：
    - **fMP4（Fragmented MP4）漏判**：Twitter/X 的 HLS/DASH 下载源常为 `ftyp + moov + moof + mdat ...` 分片格式，其顶层 `moovOffset < mdatOffset` 恒成立，但 `moov` 内 `stco/stsz` 为空表，被误判为 `native` 不做重封装；若分片 Box 数超过 `4096`（`mp4.ts:286` `let maxBoxes = 4096`），又因 `pos !== st.size`（`mp4.ts:419`）被判为 `valid: false` 抛错回退原文件。
    - **文件尾部填充字节导致 `pos === st.size` 误判失败**：若下载的 MP4 末尾带有 `< 8` 字节的对齐填充（Padding），`inspectMp4File`（第 289 行）会因 `pos + 8 > st.size` 返回 `valid: false, reason: "truncated_box_header"`，导致 `generateFastStart` 直接抛错放弃重封装并回退原文件。

---

### 2.6 Issue #1 完整解决方法

1. **在 `src/server/media/mp4.ts` 中扩展 `moov` 内部结构合规性检测（新增 `needsRemux` 判定）**：
   - 当顶层 `moovOffset !== null && mdatOffset !== null` 时，若 `moovOffset < mdatOffset` 且 `moovSize <= 16 * 1024 * 1024`，读取 `moov` 区间字节并递归扫描其子 Box（仅解析 Box 头与关键偏移，毫秒级完成）：
     - **检测点 1（问题封装器与非标品牌）**：检查 `hdlr` 中是否包含 `"Twitter-vork muxer"`，或 `ftyp` 为 `iso5`/`iso6`，或 `ftyp` 主品牌为 `isom` 却含有 `cslg` Box；
     - **检测点 2（`ctts v1` 负偏移缺 `elst`）**：检查视频 `trak` 的 `stbl` 中是否存在 `ctts` `version === 1`（或含负数 `sample_offset`）而该 `trak` 下无 `edts/elst` Box；
     - **检测点 3（首块音视频交织失步）**：读取视频轨与音频轨 `stco`（或 `co64`）的第 1 个 Chunk 偏移 `vStco[0]` 与 `aStco[0]`，若 `Math.abs(aStco[0] - vStco[0]) > 256 * 1024`（如本测试样本相差 `455 KB`），标记为需要重封装以重新交织音视频包；
     - **检测点 4（分片 fMP4 检测）**：若顶层出现 `moof` Box、或 `moov` 内含 `mvex` Box、或视频轨 `stco` 条目数为 `0`，标记为需要重封装为标准单 `moov` 结构；
     - **检测点 5（放宽尾部填充与 Box 数量上限）**：将 `inspectMp4File` 的 `maxBoxes` 提升至 `65536`，且当已完整读到合法的 `ftyp`、`moov`、`mdat` 后，若文件末尾仅剩余少量全零填充字节，仍视为 `valid: true`。
   - 凡命中上述任一检测点，令 `fastStart = false, needsFastStart = true`（附带 `reason`，如 `"twitter_vork_muxer"` / `"ctts_v1_without_elst"` / `"av_interleave_skew"` / `"fragmented_mp4"`），交给 `faststart.ts` 走 FFmpeg 重封装生成规范派生缓存。

2. **在 `src/server/media/faststart.ts` 中强化 `runFfmpegRemux` 的时间戳规范化与交织参数**：
   - 将 `src/server/media/faststart.ts` 第 237 行的 FFmpeg 命令参数调整为：
     ```ts
     [
       "-nostdin", "-hide_banner", "-loglevel", "error",
       "-fflags", "+genpts",
       "-i", srcPath,
       ...args,
       "-c", "copy",
       "-avoid_negative_ts", "make_zero",
       "-movflags", "+faststart",
       "-f", "mp4", "-y", outTmpPath,
     ]
     ```
   - **作用**：
     - `-fflags +genpts` 与 `-avoid_negative_ts make_zero` 会让 FFmpeg 在无损复制流（`-c copy`）时自动将 `Twitter-vork muxer` 的 `ctts v1` 负偏移规范化为标准 `ctts v0` + `edts/elst` Edit List，消除 PTS 溢出跳变与非单调 DTS；
     - FFmpeg 的 MP4 muxer 会自动按 DTS 重新紧密交织音视频 Chunk（`max_interleave_delta`），将 `t = 0` 的首帧音频从 `485 KB` 处前移至紧贴首帧视频之后，彻底解决起播“迟迟不开始”的问题；
     - 同时在 `generateFastStart()` 第 344 行校验输出产物时，对已通过 FFmpeg 重封装的产物只校验顶层 `moovOffset < mdatOffset`，避免重复触发源文件的非标封装检测。

3. **在 `src/components/Viewer.tsx` 中补充视频加载失败/卡顿的体验兜底**：
   - 为 `<video>`（第 544 行）增加 `onError` 处理：若浏览器 `<video>` 触发解码/网络错误，在舞台提示错误信息并提供重试或管理员一键重处理入口。

---

## 3. Issue #2：拖动视频进度条时下行流量激增、缓存下载目标时间点之前视频的根因与解决方案

- **性质判定**：✅ **确实是缺陷（由服务端 `Cache-Control: private, no-store` 禁用浏览器 206 稀疏缓存 + 开放式 Range 全量推流 + 编码层 3MB 超大 GOP 关键帧回退 + 缺少反代禁缓冲头 + 动态令牌 URL 共同导致）**
- **涉及文件与代码定位**：
  - `src/server/files.ts`：第 36–101 行（`toWeb`）、第 146–229 行（`serveOriginal`）
  - `src/server/media/mp4.ts`：第 23–54 行（`parseByteRange`）
  - `src/server/auth.ts`：第 145–147 行（`issueStreamToken`）
  - `src/server/media/service.ts`：第 222 行（`mediaDetail` 生成 `streamUrl`）
  - `src/components/Viewer.tsx`：第 433–452 行、第 492 行、第 543–556 行（`<video key={d.streamUrl}>`）
  - `src/server/storage/index.ts`：第 56–66 行（`fsDriver.open`）、第 121–138 行（`s3Driver.open`）

---

### 3.1 根因一（核心服务端缺陷）：`files.ts` 硬编码 `Cache-Control: private, no-store`，彻底禁用浏览器 HTTP 206 稀疏范围缓存（Sparse Cache）

查看 `src/server/files.ts` 第 169–193 行 `serveOriginal()` 的实现：
```ts
  const etag = `"${row.id}-${resolved.kind === "derived" ? "fs" : "orig"}-${resolved.ver}-${totalSize}"`;
  const lastModified = new Date(Math.floor(mtimeMs / 1000) * 1000).toUTCString();

  const headers: Record<string, string> = {
    "content-type": resolved.kind === "derived" ? "video/mp4" : row.mime,
    "accept-ranges": "bytes",
    "content-disposition": cd(row.filename, attach),
    "cache-control": "private, no-store",
    etag,
    "last-modified": lastModified,
    "x-content-type-options": "nosniff",
    "x-robots-tag": "noindex, noimageindex",
    "referrer-policy": "no-referrer",
  };
```

- **问题深度分析**：
  1. 代码虽然计算并返回了 `ETag`、`Last-Modified`，并在第 188–192 行实现了 `If-None-Match` 与 `shouldHonorRange(req.headers.get("if-range"), etag, mtimeMs)`，**但第 175 行却无条件写死了 `"cache-control": "private, no-store"`！**
  2. 根据 **RFC 9111 §5.2.2.5** 及现代浏览器媒体引擎（Chromium `net::HttpCache` + `blink::MultiBufferDataSource`、Firefox `nsMediaCacheStream`、WebKit）的缓存实现：
     - 正常情况下，浏览器播放 `206 Partial Content` 视频流时，会将每一次 Range 请求下载到的字节区间作为**稀疏缓存块（Sparse Entry）**写入浏览器的 HTTP 缓存中，后续拖动进度条时通过 `If-Range: <ETag>` 将已缓存的字节区间与新请求的字节区间无缝拼接，绝不重复下载已拉取过的分段。
     - **一旦响应头含有 `no-store`，浏览器 HTTP 缓存层被严格禁止存储任何 `206` 响应字节块**！`<video>` 只能在解码器内部保留一个极小的瞬态内存环形缓冲（Pinned Memory Window，通常仅几 MB）。
     - 当用户拖动进度条（无论向前、向后还是来回拖拽）时，由于 HTTP 稀疏缓存被 `no-store` 禁用，任何刚滑出瞬态内存窗口的数据块（甚至包括文件头部的分段）全部丢失，无法在本地合并范围；而在部分浏览器内核（如 WebKit/移动端）中，带有 `no-store` 的媒体响应甚至会被视为不可缓存流，导致每次 Seek 时退化为重新拉取大段前序数据，造成下行流量成倍放大。

---

### 3.2 根因二：开放式 `Range: bytes=start-` 始终返回全剩余文件长度 + 浏览器 `MultiBuffer` 前向顺序读取合并与拖拽风暴

查看 `src/server/media/mp4.ts` 第 45–48 行与 `src/server/files.ts` 第 205–217 行：
```ts
  if (m[2] === "") {
    // bytes=start-
    return { start, end: size - 1 };
  }
```
```ts
  if (range) {
    headers["content-range"] = `bytes ${range.start}-${range.end}/${totalSize}`;
    headers["content-length"] = String(range.end - range.start + 1);
    ...
    if (resolved.kind === "derived" && resolved.filePath) {
      const stream = createReadStream(resolved.filePath, { start: range.start, end: range.end });
      return new Response(toWeb(stream, req.signal), { status: 206, headers });
    }
```

- **为什么这会直接导致“下行流量显著增大”以及“缓存下载目标时间节点之前的视频”？**
  1. **浏览器 `<video>` 发起的 Range 请求几乎都是开放式 `Range: bytes=<start>-`（不带 `end`）**：
     - 无论打开视频时的首次请求 `Range: bytes=0-`，还是拖动进度条时的 `Range: bytes=<offset>-`，浏览器请求头都不写结束字节 `end`。
     - `parseByteRange` 直接把 `end` 设为 `size - 1`（文件末尾）。以测试视频（`22.58 MB`）为例，`Range: bytes=0-` 返回的 `206` 响应头为 `Content-Range: bytes 0-22582178/22582179`、`Content-Length: 22582179`（整部视频大小！）。
  2. **Chromium `MultiBufferDataSource` 的“前向 Seek 复用旧流（不发新 Range）”机制**：
     - 在 Chromium 的 `media/blink/multibuffer_data_source.cc` 中，当已有一条从字节偏移 `A`（例如 `0`）开始的开放式 `206` 连接正在高速流入数据时，如果用户将进度条向后拖动到目标偏移 `B`（`B > 当前已下载游标`）：
     - 只要 `B` 与当前下载游标的距离落在浏览器的前向等待阈值（`kMaxWaitForReaderOffset` ~2MB）内，或者当前连接流入速度极快（同机/局域网/高带宽 VPS 下 `fs.createReadStream` 瞬时吞吐极高），**浏览器根本不会断开原有的 `bytes=0-` 连接去发新的 `Range: bytes=B-` 请求，而是继续保持原连接，把 `A` 到 `B` 之间（即目标时间节点之前！）的所有视频数据一口气下载完**，直到字节流自然滑行到 `B` 点！
  3. **连续拖拽滑块（Scrubbing）触发中间时间点全量流并发冲击**：
     - 当用户按住进度条从 `00:02` 拖向 `00:20` 时，`<video>` 会在鼠标滑过的每一个中间时间点（`00:04`、`00:07`、`00:10`、`00:13`、`00:16`...，**全部位于最终目标时间点 `00:20` 之前！**）连续触发 `seeking`。
     - 每经过一个中间点，浏览器就发起一条 `Range: bytes=<中间偏移>-`，而服务端对每一条请求都创建 `fs.createReadStream(..., { start, end: totalSize - 1 })` 并在 `toWeb()`（`files.ts:52`）的 `start(controller)` 中立即挂载 `stream.on("data")` 进入 **flowing 模式**全速读取磁盘并压入内核 TCP 发送缓冲区。
     - 在浏览器的 `AbortSignal` 传回服务端销毁旧流之前，每一个途经的中间时间点都已经向客户端灌入了数百 KB 乃至数 MB 的数据！在流量监控工具中，就会清晰看到：一旦拖动进度条，下行流量瞬间飙升，且下载的都是目标时间节点之前的视频数据。
  4. **S3 存储驱动（`src/server/storage/index.ts:121-138`）同样受开放式 Range 放大影响**：
     - 对于存放在 S3 且走原文件流（`native` 或 `fallback`）的视频，浏览器每次发 `Range: bytes=<start>-`，`s3Driver.open()` 都会向对象存储发起 `Range: bytes=<start>-<totalSize-1>` 的全剩余文件请求，造成 VPS 与对象存储之间的入站流量和客户端下行流量双双激增。

---

### 3.3 根因三（编码层关键帧对齐物理限制）：`x264` 关闭场景切换关键帧（`keyint=infinite, scenecut=0`）导致单 GOP 高达 3MB，Seek 必须回退下载前序关键帧之后的全部数据

实测提取测试视频 `csAayoof3173hsiV.mp4` 第 1 帧中的 SEI 编码参数（偏移 `30,594`，长度 `770` 字节）：
```
x264 - core 164 r3095 baee400 - H.264/MPEG-4 AVC codec - options:
cabac=1 ref=5 ... bframes=3 b_pyramid=2 ... keyint=infinite keyint_min=30 scenecut=0 ...
```
并实测解析 `moov -> trak[0] -> mdia -> minf -> stbl -> stss`（关键帧同步表，偏移 `6854`）：
全片共 **831 帧（27.73 秒，22.58 MB）**，但总共只有 **10 个 IDR 关键帧**（固定每 90 帧 / `3.003 秒` 才出现一个关键帧）：

| GOP 序号 | 帧范围 (`stss`) | 时间跨度 (秒) | 关键帧起始字节偏移 (`stco`/`stsz`) | **该 GOP 体积 (`gopSize`)** | 浏览器发开放式 `Range: bytes=start-` 时的 `Content-Length` |
|---:|---|---|---:|---:|---:|
| **GOP #1** | Frame `1 .. 90` | **`0.00s ~ 3.00s`** | `30,557` (`0.03 MB`) | **`2.98 MB`** | `21.51 MB` |
| **GOP #2** | Frame `91 .. 180` | **`3.00s ~ 6.01s`** | `3,150,210` (`3.00 MB`) | **`2.57 MB`** | `18.53 MB` |
| **GOP #3** | Frame `181 .. 270` | **`6.01s ~ 9.01s`** | `5,842,461` (`5.57 MB`) | **`2.42 MB`** | `15.96 MB` |
| **GOP #4** | Frame `271 .. 360` | **`9.01s ~ 12.01s`** | `8,381,450` (`7.99 MB`) | **`2.53 MB`** | `13.54 MB` |
| **GOP #5** | Frame `361 .. 450` | **`12.01s ~ 15.02s`** | `11,039,077` (`10.53 MB`) | **`1.64 MB`** | `11.01 MB` |
| **GOP #6** | Frame `451 .. 540` | **`15.02s ~ 18.02s`** | `12,757,373` (`12.17 MB`) | **`2.14 MB`** | `9.37 MB` |
| **GOP #7** | Frame `541 .. 630` | **`18.02s ~ 21.02s`** | `14,997,780` (`14.30 MB`) | **`2.11 MB`** | `7.23 MB` |
| **GOP #8** | Frame `631 .. 720` | **`21.02s ~ 24.02s`** | `17,207,755` (`16.41 MB`) | **`2.53 MB`** | `5.13 MB` |
| **GOP #9** | Frame `721 .. 810` | **`24.02s ~ 27.03s`** | `19,857,278` (`18.94 MB`) | **`2.10 MB`** | `2.60 MB` |
| **GOP #10** | Frame `811 .. 831` | **`27.03s ~ 27.73s`** | `22,057,827` (`21.04 MB`) | **`0.50 MB`** | `0.50 MB` |

- **为什么这会让用户直观看到“在缓存下载所选时间节点之前的视频”？**
  - H.264 视频中，除 IDR 关键帧外的所有 P 帧和 B 帧都依赖前序帧的预测残差，**绝对无法从任意非关键帧直接开始解码**。
  - 当用户在进度条上点击或拖动到时间点 $T$ 时，浏览器解复用器必须在 `stss` 表中查找 **$T$ 之前最近的一个关键帧 $K$（$t_K \le T$）**，并从 $K$ 的字节偏移发起 `Range: bytes=offset(K)-` 请求，**把 $[t_K, T]$ 这段时间（位于用户所选时间节点 $T$ 之前！）的所有视频帧全部下载下来并在后台逐帧解码推演到 $T$**，才能在屏幕上显示出 $T$ 时刻的画面！
  - 例如：
    - 在本测试视频中，若用户拖到 `00:02.9`（位于 GOP #1 末尾），由于 `00:00.0` 到 `00:03.0` 之间没有任何关键帧，浏览器发出的 Range 请求只能是 **`Range: bytes=30557-`（即从第 0 秒开始下载！）**，必须把 `00:00.0 ~ 00:02.9` 之间整整 **`2.95 MB`** 的前序视频全部下载完才能显示 `00:02.9`！
    - 若用户拖到 `00:11.8`（位于 GOP #4 末尾），浏览器必须回退到 `00:09.0`（`offset = 8,381,450`）开始下载前序 **`2.50 MB`** 的视频！
    - 更极端地，Twitter 上还有许多短视频因编码参数 `keyint=infinite scenecut=0` **全片只有第 1 帧（`0.00s`）这唯一个 IDR 关键帧**！对于这类视频，无论用户把进度条拖到全片的任何位置（哪怕拖到最后 1 秒），即使服务端 HTTP 206 Range 100% 正常工作，浏览器也只能从 `bytes=30557-`（第 0 秒）开始把目标时间点之前的整部视频全部下载并解码一遍！

---

### 3.4 根因四：缺少 `X-Accel-Buffering: no` 导致反向代理（Nginx 等）后台全速预读整部视频

查看 `src/server/files.ts` 第 172–185 行 `serveOriginal()` 构建的响应头：
其中未设置 `"x-accel-buffering": "no"`。
- 当 `PicGalleryServer` 部署在 Nginx / OpenResty / Caddy 等反向代理后方时，Nginx 默认开启 `proxy_buffering on`。
- 一旦浏览器发起 `Range: bytes=<start>-`，上游 Next.js 返回 `206 Partial Content` 且 `Content-Length` 为剩余全文件大小（如 `18 MB`），Nginx 会立即通过内网回环连接以极高速度从 Node 进程拉取大量后续视频数据缓存到反代本地缓冲区，即使前端 `<video>` 只消费了开头几百 KB 就暂停或再次拖动进度条，反代与服务端、客户端之间的突发下行流量也已经被放大。

---

### 3.5 根因五：`issueStreamToken` 每次生成不同 `exp` + `Viewer.tsx` `<video key={d.streamUrl}>` 破坏缓存与触发重挂载

1. 查看 `src/server/auth.ts` 第 145–147 行：
   ```ts
   export function issueStreamToken(mediaId: string, ttlSec = 6 * 3600): string {
     return signToken({ m: mediaId, exp: Math.floor(Date.now() / 1000) + ttlSec });
   }
   ```
   每次调用 `GET /api/v1/media/:id`（`src/server/media/service.ts` 第 222 行）时，`Math.floor(Date.now() / 1000)` 都会随当前秒数变化，导致生成的 HMAC 签名 `t=<token>` 每次都不同，进而 `streamUrl`（`/api/v1/media/:id/stream?t=...`）每次请求都在变。
2. 查看 `src/components/Viewer.tsx` 第 544–547 行：
   ```tsx
   <video
     ref={videoRef}
     key={d.streamUrl}
     src={d.streamUrl}
   ```
   - 当用户在查看器中编辑并保存备注（`saveNote()` 第 492 行调用 `await load(true)`）、点击重新处理或详情缓存淘汰后重新进入时，后端返回的 `d.streamUrl` 因 `exp` 秒数变化而改变。
   - React 因 `key={d.streamUrl}` 变化会**直接卸载旧 `<video>` 并挂载新 `<video>`**，且浏览器因 URL 查询串 `?t=` 改变将其视为全新的媒体资源，无法命中此前该视频已建立的任何 HTTP 206 缓存，只能再次从 `bytes=0-` 重新发起下载。

---

### 3.6 Issue #2 完整解决方法

1. **修正 `src/server/files.ts#serveOriginal` 的 `Cache-Control` 与反代缓冲响应头**：
   - 在 `src/server/files.ts` 第 175 行，将在线视频播放流（`useFastStart === true`，即 `/api/v1/media/:id/stream`）与原文件直链下载（`variant === "file"`）区分对待：
     ```ts
     "cache-control": useFastStart ? "private, max-age=3600" : "private, no-store",
     "x-accel-buffering": "no",
     ```
   - **效果**：
     - `private, max-age=3600` 既防止公共 CDN/共享缓存留存私有视频，又允许用户本地浏览器的 `HttpCache` 正常启用 **HTTP 206 稀疏范围缓存（Sparse Range Cache）** 与 `If-Range` 校验。用户拖动进度条时，已下载过的区间直接从浏览器本地缓存读取，不再重复产生下行流量；
     - `"x-accel-buffering": "no"` 阻止 Nginx 等反向代理在后台预读缓存整部大视频，使客户端流控背压与断连信号直达 Node 进程。

2. **对开放式 `Range: bytes=start-` 实施合理的分片窗口裁剪（Chunk Clamping）与 `toWeb()` 背压优化**：
   - **流式背压优化（`src/server/files.ts:36-101`）**：
     - 将自定义 `toWeb()` 中 `start(controller)` 内立即绑定 `stream.on("data")` 的推模式，改为按需拉取（或在 `createReadStream` 中设置合理的 `highWaterMark: 64 * 1024` 并在 `ReadableStream` 配置 `ByteLengthQueuingStrategy({ highWaterMark: 256 * 1024 })`），避免每次新建流瞬间预读过多磁盘块；
   - **开放式 Range 窗口上限（针对 S3 或大视频 Seek）**：
     - 当请求头为开放式 `Range: bytes=start-`（未指定 `end`，即 `rawRange.endsWith("-")`）时，允许服务端将单次 `206` 响应的 `end` 裁剪为 `Math.min(totalSize - 1, start + STREAM_CHUNK_BYTES - 1)`（例如 `STREAM_CHUNK_BYTES = 4 * 1024 * 1024` 即 4MB，且首段保证完整覆盖 `moov` + 首块音视频）。
     - 浏览器 `<video>` 完全遵循 RFC 9110 `206 Partial Content` 的 `Content-Range: bytes start-end/totalSize`：当播放消费完这 4MB 窗口后会自动发起下一个连续 Range 请求；而当用户连续拖动进度条（Scrubbing）或仅预览几秒就跳转时，单次请求最多只会传输当前窗口内的数据（且对 S3 `GetObjectCommand` 同样只拉取 4MB 分片而非剩余几十 MB 全文件），从根源上杜绝“一拖进度条就触发几十 MB 全量剩余流下载”的流量暴增。

3. **固定 `issueStreamToken` 的时间桶（Time-Bucketed Token）并稳定 `<video>` 的 React `key`**：
   - 在 `src/server/auth.ts` 第 145–147 行，将 `issueStreamToken` 的过期时间 `exp` 按 1 小时（`3600` 秒）时间桶对齐：
     ```ts
     export function issueStreamToken(mediaId: string, ttlSec = 6 * 3600): string {
       const bucket = Math.ceil(Date.now() / 1000 / 3600) * 3600;
       return signToken({ m: mediaId, exp: bucket + ttlSec });
     }
     ```
     这样同一视频在 1 小时时间窗口内多次请求 `/api/v1/media/:id` 返回的 `streamUrl` 完全一致，浏览器可跨打开次数复用同一 URL 的 HTTP 206 稀疏缓存；
   - 在 `src/components/Viewer.tsx` 第 546 行，将 `<video key={d.streamUrl}>` 改为 `<video key={cur.id}>`，避免保存备注或刷新元数据详情时卸载重挂载播放器。

4. **针对 `keyint=infinite` 超大 GOP 视频的关键帧密度检测与可选重编码方案**：
   - 在 `mp4.ts` 解析 `moov -> trak -> mdia -> minf -> stbl -> stss` 时，计算视频的平均关键帧间隔（`durationSec / stssCount` 或最大单 GOP 字节跨度 `maxGopBytes`）。
   - 若发现视频全片仅有 1 个关键帧（或平均关键帧间隔 `> 8 秒` / 单 GOP `> 8 MB`），说明源视频编码时使用了 `keyint=infinite, scenecut=0`：
     - 可在元数据详情（`meta.video`）中提示该视频为“稀疏关键帧（超大 GOP）编码”；
     - 或在后台派生/重处理时提供可选的轻量关键帧规范化转码（例如 `ffmpeg -i input.mp4 -c:v libx264 -preset veryfast -crf 23 -g 60 -keyint_min 30 -sc_threshold 40 -c:a copy -movflags +faststart`），将关键帧间隔控制在 2 秒以内，使进度条任意位置拖动都能在 `< 500 KB` 内立即精准起播，无需回退下载数 MB 的前序帧数据。
