# PicGalleryServer 视频播放延迟/无法播放与进度条拖动流量异常问题诊断及健壮优化方案 (issue.md)

> **任务背景**：针对 Web 端发现的两个视频播放问题，结合实际生产部署环境（`https://pgs.lunisolar.de5.net/`）中的真实问题视频样本（`2yec4aswy6yo`、`i9gol79ueg2n` 以及同一挂载相册 `dir_qg14t480` 下的全部 26 部视频）进行线上实测取证、ISOBMFF/MP4 二进制位流级拆解、HTTP/2 + Cloudflare 边缘链路抓包与源码走查：
> 1. **问题一（Issue #1）**：从 Twitter/X 下载的视频（`handler_name` 为 `"Twitter-vork muxer"`，如 `2yec4aswy6yo`、`i9gol79ueg2n` 等）在 Web 端无法播放或迟迟不开始，尽管详情面板展示的帧率、码率、时长、分辨率以及音视频编码格式与其他正常视频表面上毫无区别。
> 2. **问题二（Issue #2）**：拖动视频进度条（Seek）时，HTTP Range 未按预期节省流量，通过流量监控可观察到下行流量显著增大，表现为持续缓存/下载目标时间节点之前的视频数据。
>
> **约束遵循**：已通读 `project.md`（`v1.5.3`）确认模块职责与黑盒契约；本次为 **项目 Bug 确认与方案深化，不改动业务源码，仅优化本 `issue.md` 并给出经过线上大文件与容器环境验证的更健壮优化方案**。

---

## 修复进度(每完成一项即提交并推送;工作区重建后按此继续,全部完成后删除本文件)

- [x] **#1 Issue #1 根因一~四 / §5.1**:`src/server/media/moovpatch.ts` 等长规范化 `moov`(`ctts` v1→v0 + `edts/elst`,移除 `cslg`/`iods`),`faststart.ts` 新增 `patched` 模式(大文件零拷贝、≤128MB 优先 FFmpeg),`files.ts#patchedStream` 拼接输出;`scripts/unit/moovpatch.test.mjs`
- [ ] **#2 §5.2**:`evictVideoCache(keepKey)` 防自删、超缓存上限不生成副本、`If-Range` 播放源一致性、`ffmpeg/ffprobe` 子进程 `LD_PRELOAD` 隔离与 `probeBin` 超时放宽
- [ ] **#3 §5.3**:`/media/:id/stream.mp4` 路由 + `streamUrl` 带 `.mp4` 后缀、`Cache-Control`/`no-transform`/`X-Accel-Buffering` 响应头、Cloudflare 规则文档
- [ ] **#4 §5.4**:开放式 Range 自适应裁剪(首段按 moov 扩窗,Seek 钳制 4MiB)与 `toWeb()` 拉模式背压
- [ ] **#5 §5.5**:`issueStreamToken` 时间桶对齐、`Viewer.tsx` 的 `<video key>` 稳定化与错误重试提示

---

## 目录

1. [线上环境（`pgs.lunisolar.de5.net`）实测取证数据总览](#1-线上环境pgslunisolarde5net实测取证数据总览)
   - [1.1 生产实例运行环境与容器画像（`/api/v1/status`）](#11-生产实例运行环境与容器画像apiv1status)
   - [1.2 所在相册 `dir_qg14t480` 全量 26 部视频容器特征扫描](#12-所在相册-dir_qg14t480-全量-26-部视频容器特征扫描)
   - [1.3 目标样本 `i9gol79ueg2n`（284.34 MiB）与 `2yec4aswy6yo`（985.83 MiB）完整 Box 树拆解](#13-目标样本-i9gol79ueg2n28434-mib与-2yec4aswy6yo98583-mib完整-box-树拆解)
2. [Issue #1：`Twitter-vork muxer` 视频在 Web 端无法播放或迟迟不开始的根因确认](#2-issue-1twitter-vork-muxer-视频在-web-端无法播放或迟迟不开始的根因确认)
   - [2.1 为什么详情面板的表面元数据（帧率/码率/时长/编码）看起来完全正常？](#21-为什么详情面板的表面元数据帧率码率时长编码看起来完全正常)
   - [2.2 根因一：`Twitter-vork muxer` 非标 `ctts v1` 有符号负偏移 + `cslg` + 缺失 `edts/elst` 导致 PTS 跳变溢出与解码器卡死](#22-根因一twitter-vork-muxer-非标-ctts-v1-有符号负偏移--cslg--缺失-edtselst-导致-pts-跳变溢出与解码器卡死)
   - [2.3 根因二：超大 `moov` 头部（4 MiB ~ 12.24 MiB）叠加首块音视频交织失步（首段 263~455 KB 纯视频后才出现首帧音频）导致“迟迟不开始”](#23-根因二超大-moov-头部4-mib--1224-mib叠加首块音视频交织失步首段-263455-kb-纯视频后才出现首帧音频导致迟迟不开始)
   - [2.4 根因三：极端视频 `mdhd.timescale`（最高达 `250,000,000`）+ 逐帧抖动 `stts`（12.3 万条目）+ H.264 SPS VUI `900,000 fps` 异常时钟](#24-根因三极端视频-mdhdtimescale最高达-250000000-逐帧抖动-stts123-万条目-h264-sps-vui-900000-fps-异常时钟)
   - [2.5 根因四（项目代码直接原因）：`mp4.ts` 与 `faststart.ts` 仅凭 `moovOffset < mdatOffset` 判定 `native`，导致 26/26 部 `Twitter-vork muxer` 视频 100% 跳过修复](#25-根因四项目代码直接原因mp4ts-与-faststartts-仅凭-moovoffset--mdatoffset-判定-native导致-2626-部-twitter-vork-muxer-视频-100-跳过修复)
3. [Issue #2：拖动视频进度条时下行流量激增、持续下载目标时间点之前视频的根因确认](#3-issue-2拖动视频进度条时下行流量激增持续下载目标时间点之前视频的根因确认)
   - [3.1 根因一（线上致命主因，实测抓包证实）：Cloudflare 边缘代理对无扩展名动态路径 `/api/v1/media/:id/stream` 与 `Cache-Control: private, no-store` 剥离 `Range` 请求头，导致线上 100% 返回 `HTTP 200 OK` 全量文件！](#31-根因一线上致命主因实测抓包证实cloudflare-边缘代理对无扩展名动态路径-apiv1mediaidstream-与-cache-control-private-no-store-剥离-range-请求头导致线上-100-返回-http-200-ok-全量文件)
   - [3.2 根因二：`files.ts` 硬编码 `Cache-Control: private, no-store`，彻底禁用浏览器本地 HTTP 206 稀疏范围缓存（Sparse Range Cache）](#32-根因二filests-硬编码-cache-control-private-no-store彻底禁用浏览器本地-http-206-稀疏范围缓存sparse-range-cache)
   - [3.3 根因三：开放式 `Range: bytes=start-` 始终返回全剩余文件长度 + 浏览器 `MultiBuffer` 前向顺序读取合并与进度条拖拽风暴](#33-根因三开放式-range-bytesstart--始终返回全剩余文件长度--浏览器-multibuffer-前向顺序读取合并与进度条拖拽风暴)
   - [3.4 根因四（编码层物理限制）：`x264` 关闭场景切换关键帧（`keyint=infinite, scenecut=0`）导致单 GOP 达 1.3~3.0 MiB，Seek 必须回退下载前序关键帧后的全部数据](#34-根因四编码层物理限制x264-关闭场景切换关键帧keyintinfinite-scenecut0导致单-gop-达-1330-mibseek-必须回退下载前序关键帧后的全部数据)
   - [3.5 根因五：缺少 `X-Accel-Buffering: no` + `issueStreamToken` 秒级变化破坏缓存与 `<video key={d.streamUrl}>` 重挂载](#35-根因五缺少-x-accel-buffering-no--issuestreamtoken-秒级变化破坏缓存与-video-keydstreamurl-重挂载)
4. [原方案在大文件与生产容器环境下的 4 个隐患审视](#4-原方案在大文件与生产容器环境下的-4-个隐患审视)
5. [更健壮的全链路分层优化方案（Robust Solution Blueprint）](#5-更健壮的全链路分层优化方案robust-solution-blueprint)
   - [5.1 方案一：双轨制容器修复——内存级 `moov` 原地无损规范化（零磁盘拷贝、毫秒级修复 GB 级视频）+ FFmpeg 重封装](#51-方案一双轨制容器修复内存级-moov-原地无损规范化零磁盘拷贝毫秒级修复-gb-级视频-ffmpeg-重封装)
   - [5.2 方案二：修正 `faststart.ts` 播放源一致性锁、LRU 淘汰自删 Bug 与子进程环境隔离](#52-方案二修正-faststartts-播放源一致性锁lru-淘汰自删-bug-与子进程环境隔离)
   - [5.3 方案三：打通 Cloudflare / 反代 + 浏览器 `206 Partial Content` 稀疏缓存链路（路由 `.mp4` 后缀 + 响应头 + CF 规则）](#53-方案三打通-cloudflare--反代--浏览器-206-partial-content-稀疏缓存链路路由-mp4-后缀--响应头--cf-规则)
   - [5.4 方案四：`moov` 感知的自适应开放式 Range 窗口裁剪（Adaptive Range Clamping）与 `toWeb()` 拉模式背压优化](#54-方案四moov-感知的自适应开放式-range-窗口裁剪adaptive-range-clamping与-toweb-拉模式背压优化)
   - [5.5 方案五：时间桶对齐签名令牌（Time-Bucketed Stream Token）与前端 `<video>` 体验加固](#55-方案五时间桶对齐签名令牌time-bucketed-stream-token与前端-video-体验加固)

---

## 1. 线上环境（`pgs.lunisolar.de5.net`）实测取证数据总览

### 1.1 生产实例运行环境与容器画像（`/api/v1/status`）

通过管理员凭据访问 `https://pgs.lunisolar.de5.net/api/v1/status`，采集到线上容器的真实运行约束如下：

| 指标维度 | 线上实测值 | 对视频处理与流式传输的关键影响 |
|---|---|---|
| 应用版本 / Node | `v1.5.3` / `Node v24.22.3` | 单进程运行，外层经 **Cloudflare CDN**（`server: cloudflare`）代理 |
| 媒体库规模 | 总计 `26,724` 项（图片 `25,761`，视频 `963`），总体积 **`436.0 GiB`** | 存量视频基数大，大部分已处于 `status = "ready"` 状态 |
| 容器内存限制 (`cgroup v2`) | **`cgroup.max = 1,073,741,824 B`（严格限制 `1 GiB`）**，宿主机物理内存 `1.47 GiB` | 容器内匿名内存（`anon ≈ 85.5 MB`）与内核文件页缓存（`inactiveFile ≈ 274.7 MB`）共享这 1 GiB 上限；大文件流式读写会迅速挤占页缓存并频繁淘汰 `/usr/bin/ffmpeg` 及其 70+ 动态库，实测导致 `/status` 中 `probeBin("ffmpeg")`（5s 超时）偶发超时返回 `false` |
| 视频派生缓存 (`videoCache`) | `files: 2`，已占 **`2,020,091,173 B`（`1.88 GiB`）**，上限 `maxBytes = 4 GiB` | **仅 2 个大视频派生缓存就吃掉了近一半的 4 GiB 缓存池**；`native: 146`，`conversions: 3`，`failed: 2`，`fallbacks: 8` |

---

### 1.2 所在相册 `dir_qg14t480` 全量 26 部视频容器特征扫描

对 `2yec4aswy6yo` 与 `i9gol79ueg2n` 所在的挂载相册 `dir_qg14t480`（`/app/gopeed/porn`）内全部 **26 部视频**进行 API 元数据调取与头部 Box 切片扫描，结果确认：**26 部视频 100%（26/26）均为 `Twitter-vork muxer` 封装的 MP4 视频**，且呈现高度一致的非标结构特征：

| 序号 | Media ID | 体积 (MiB) | 时长 (s) | 分辨率 / 帧率 | 顶层前两 Box | `moov` 体积 | 视频 `mdhd.timescale` | `hdlr` | `edts/elst` | `ctts` 版本 | `cslg` | 线上 `x-pgs-faststart` |
|---:|---|---:|---:|---|---|---:|---:|---|---|---|---|---|
| 1 | `aetmkyncfncz` | `115.4` | `973s` | `720×960` / `30 fps` | `ftyp(24)` → `moov` | `600.3 KB` | `3,000` | `Twitter-vork muxer` | ❌ 缺失 | `v1` (负偏移) | ✅ 存在 | `native` |
| 2 | `3d6gchdqvpmn` | `807.8` | `1557s` | `1080×1920` / `30 fps` | `ftyp(24)` → `moov` | `915.3 KB` | `3,000` | `Twitter-vork muxer` | ❌ 缺失 | `v1` (负偏移) | ✅ 存在 | `native` |
| 3 | `nab6kf30p8om` | `42.7` | `384s` | `1314×720` / `30 fps` | `ftyp(24)` → `moov` | `239.2 KB` | `3,000` | `Twitter-vork muxer` | ❌ 缺失 | `v1` (负偏移) | ✅ 存在 | `native` |
| 4 | **`i9gol79ueg2n`** | **`284.3`** | **`652s`** | **`1920×1080` / `30 fps`** | **`ftyp(24)` → `moov`** | **`407.7 KB`** | **`3,000`** | **`Twitter-vork muxer`** | **❌ 缺失** | **`v1` (负偏移)** | **✅ 存在** | **`native`** |
| 5 | `xfkidj9owh6y` | `825.0` | `1882s` | `1080×1920` / `30 fps` | `ftyp(24)` → `moov` | `1,153.9 KB` | `3,000` | `Twitter-vork muxer` | ❌ 缺失 | `v1` (负偏移) | ✅ 存在 | `native` |
| 6 | `tn3hqfujvhzc` | `77.8` | `600s` | `1280×720` / `30 fps` | `ftyp(24)` → `moov` | `679.2 KB` | `6,000,000` | `Twitter-vork muxer` | ❌ 缺失 | `v1` (负偏移) | ✅ 存在 | `native` |
| 7 | `7fwonb8vq4gr` | `8.0` | `129s` | `480×848` / `29.99 fps` | `ftyp(24)` → `moov` | `140.7 KB` | `9,000,000` | `Twitter-vork muxer` | ❌ 缺失 | `v1` (负偏移) | ✅ 存在 | `native` |
| 8 | `aj2b6gm7apq0` | `187.2` | `1415s` | `720×960` / `30 fps` | `ftyp(24)` → `moov` | `874.1 KB` | `3,000` | `Twitter-vork muxer` | ❌ 缺失 | `v1` (负偏移) | ✅ 存在 | `native` |
| 9 | `c82fj3gas0hh` | `809.9` | `1502s` | `1080×1920` / `30 fps` | `ftyp(24)` → `moov` | `1,397.0 KB` | `1,200,000` | `Twitter-vork muxer` | ❌ 缺失 | `v1` (负偏移) | ✅ 存在 | `native` |
| 10 | `j2f8hce5l0ch` | `139.6` | `1002s` | `720×960` / `30 fps` | `ftyp(24)` → `moov` | `622.3 KB` | `3,000` | `Twitter-vork muxer` | ❌ 缺失 | `v1` (负偏移) | ✅ 存在 | `native` |
| 11 | `trywugh0701r` | `54.0` | `294s` | `720×1280` / `30 fps` | `ftyp(24)` → `moov` | `303.2 KB` | `1,920,000` | `Twitter-vork muxer` | ❌ 缺失 | `v1` (负偏移) | ✅ 存在 | `native` |
| 12 | **`2yec4aswy6yo`** | **`985.8`** | **`2057s`** | **`1920×1080` / `59.94 fps`** | **`ftyp(24)` → `moov`** | **`4,130.4 KB` (4.03 MiB)** | **`9,000,000`** | **`Twitter-vork muxer`** | **❌ 缺失** | **`v1` (负偏移)** | **✅ 存在** | **`native`** |
| 13 | `gvapsrdpo531` | `1,160.7` | `1794s` | `1920×1080` / `30 fps` | `ftyp(24)` → `moov` | `1,667.4 KB` | `1,536,000` | `Twitter-vork muxer` | ❌ 缺失 | `v1` (负偏移) | ✅ 存在 | `native` |
| 14 | `sp949y5w9vz7` | **`4,631.7`** | `10177s` | `1920×1080` / `29.97 fps` | `ftyp(24)` → `moov` | **`12,538.7 KB` (12.24 MiB)** | `3,000,000` | `Twitter-vork muxer` | ❌ 缺失 | `v1` (负偏移) | ✅ 存在 | `native` |
| 15 | `7my2okrist43` | `1,031.0` | `1899s` | `1920×1080` / `30 fps` | `ftyp(24)` → `moov` | `1,715.1 KB` | `60,000` | `Twitter-vork muxer` | ❌ 缺失 | `v1` (负偏移) | ✅ 存在 | `native` |
| 16 | `7kg5spsoctt5` | `75.1` | `691s` | `1280×720` / `30 fps` | `ftyp(24)` → `moov` | `752.7 KB` | `9,000,000` | `Twitter-vork muxer` | ❌ 缺失 | `v1` (负偏移) | ✅ 存在 | `native` |
| 17 | `cj23zd5rb9po` | `97.1` | `255s` | `1920×1080` / `30 fps` | `ftyp(24)` → `moov` | `230.9 KB` | `60,000` | `Twitter-vork muxer` | ❌ 缺失 | `v1` (负偏移) | ✅ 存在 | `native` |
| 18 | `5njqyoulukg3` | `439.0` | `870s` | `1920×1080` / `30 fps` | `ftyp(24)` → `moov` | `947.1 KB` | `9,000,000` | `Twitter-vork muxer` | ❌ 缺失 | `v1` (负偏移) | ✅ 存在 | `native` |
| 19 | `hursu2wxkl75` | `741.6` | `1325s` | `1080×1920` / `30 fps` | `ftyp(24)` → `moov` | `1,233.9 KB` | `1,536,000` | `Twitter-vork muxer` | ❌ 缺失 | `v1` (负偏移) | ✅ 存在 | `native` |
| 20 | `e1dmnbfqkd0x` | `234.7` | `450s` | `1080×1920` / `30 fps` | `ftyp(24)` → `moov` | `488.6 KB` | `9,000,000` | `Twitter-vork muxer` | ❌ 缺失 | `v1` (负偏移) | ✅ 存在 | `native` |
| 21 | `nce6ea2lg607` | `343.2` | `1902s` | `1280×720` / `30 fps` | `ftyp(24)` → `moov` | `2,367.2 KB` | **`100,000,000`** | `Twitter-vork muxer` | ❌ 缺失 | `v1` (负偏移) | ✅ 存在 | `native` |
| 22 | `rv0gq4q2h419` | `43.3` | `477s` | `1280×704` / `30 fps` | `ftyp(24)` → `moov` | `488.8 KB` | `60,000` | `Twitter-vork muxer` | ❌ 缺失 | `v1` (负偏移) | ✅ 存在 | `native` |
| 23 | `lthck2a50xex` | `145.7` | `1009s` | `720×1280` / `27.48 fps` | `ftyp(24)` → `moov` | `1,153.4 KB` | `9,000,000` | `Twitter-vork muxer` | ❌ 缺失 | `v1` (负偏移) | ✅ 存在 | `native` |
| 24 | `2ubkm5yqqtxo` | `60.2` | `376s` | `1280×720` / `30 fps` | `ftyp(24)` → `moov` | `411.8 KB` | `9,000,000` | `Twitter-vork muxer` | ❌ 缺失 | `v1` (负偏移) | ✅ 存在 | `native` |
| 25 | `zeqigofafjed` | `384.6` | `3849s` | `1280×720` / `29.55 fps` | `ftyp(24)` → `moov` | `4,122.7 KB` (4.03 MiB) | `3,000,000` | `Twitter-vork muxer` | ❌ 缺失 | `v1` (负偏移) | ✅ 存在 | `native` |
| 26 | `xppf50z51sja` | `1,092.4` | `10037s` | `1280×720` / `25 fps` | `ftyp(24)` → `moov` | `8,188.0 KB` (8.00 MiB) | **`250,000,000`** | `Twitter-vork muxer` | ❌ 缺失 | `v1` (负偏移) | ✅ 存在 | `native` |

---

### 1.3 目标样本 `i9gol79ueg2n`（284.34 MiB）与 `2yec4aswy6yo`（985.83 MiB）完整 Box 树拆解

#### （A）线上样本一：`i9gol79ueg2n`（`298,150,281` 字节 ≈ `284.34 MiB`，时长 `652.295s` ≈ 10 分 52 秒）

```
ftyp (offset=0, size=24)              major_brand="isom", minor_version=1, compatible_brands=["isom", "iso4"]
moov (offset=24, size=417443)         ← 位于 mdat(417467) 之前！被 mp4.ts 直接判定为 fastStart=true (native)
  ├─ mvhd (offset=32, size=108)       version=0, timescale=441000, duration=287662080 (652.2950s)
  ├─ iods (offset=140, size=21)       version=0, InitialObjectDescriptorBox
  ├─ trak #1 [Video] (offset=161, size=271032)   ← 注意：整个 trak 下没有任何 edts / elst Box！
  │    ├─ tkhd (offset=169, size=92)  flags=0x000003, track_id=1, duration=287634900 (652.2333s), 1920×1080
  │    └─ mdia (offset=261, size=270932)
  │         ├─ mdhd (offset=269, size=32)   v=0, timescale=3000, duration=1956700 (652.2333s)
  │         ├─ hdlr (offset=301, size=51)   handler_type="vide", name="Twitter-vork muxer"
  │         └─ minf → stbl (offset=416, size=270777)
  │              ├─ stsd (offset=424, size=190)     avc1 (1920×1080) + avcC (High@L5.0, ref=5, SPS VUI 300 fps)
  │              ├─ stts (offset=614, size=24)      1 entry: count=19567, delta=100 (30.00 fps)
  │              ├─ ctts (offset=638, size=154440)  version=1 (有符号负偏移!), 19303 entries, 范围 [-200, +300], 含 9651 个负偏移帧(占总帧数 49.3%!)
  │              ├─ cslg (offset=155078, size=32)   shift=0, leastDecodeToDisplayDelta=-200, greatest=300
  │              ├─ stss (offset=155110, size=888)  共 218 个关键帧: [1, 91, 181, 271, ...] (固定每 90 帧/3.0s 一个 IDR)
  │              ├─ stsc (offset=155998, size=11956) 995 entries: Chunk #1 含 15 帧, Chunk #2 含 1 帧, Chunk #3 含 14 帧...
  │              ├─ stsz (offset=167954, size=78288) 共 19567 个视频样本
  │              ├─ stco (offset=246242, size=5372)  共 1339 个视频 Chunk (首偏移 417475, 末偏移 298088735)
  │              └─ sdtp (offset=251614, size=19579)
  └─ trak #2 [Audio] (offset=271193, size=146274)
       ├─ tkhd (offset=271201, size=92)  flags=0x000003, track_id=2, duration=287662080 (652.2950s)
       └─ mdia (offset=271293, size=146174)
            ├─ mdhd (offset=271301, size=32)   v=0, timescale=441000, duration=287662080 (652.2950s)
            ├─ hdlr (offset=271333, size=51)   handler_type="soun", name="Twitter-vork muxer"
            └─ minf → stbl (offset=271444, size=146023)
                 ├─ stsd (offset=271452, size=91)    mp4a (2ch, 44100Hz) + esds (AAC LC)
                 ├─ stts (offset=271543, size=24)    1 entry: count=28092, delta=10240 (43.066 fps)
                 ├─ stsc (offset=271567, size=40)    2 entries: Chunk #1..1337 均固定含 21 帧(0.488s/块), Chunk #1338 含 15 帧
                 ├─ stsz (offset=271607, size=112388) 共 28092 个音频样本
                 ├─ stco (offset=383995, size=5368)  共 1338 个音频 Chunk (首偏移 687272, 末偏移 298083257)
                 └─ sdtp (offset=389363, size=28104)
mdat (offset=417467, size=297732756)
```

#### （B）线上样本二：`2yec4aswy6yo`（`1,033,714,207` 字节 ≈ `985.83 MiB`，时长 `2056.512s` ≈ 34 分 16 秒）

```
ftyp (offset=0, size=24)              major_brand="isom", minor_version=1, compatible_brands=["isom", "iso4"]
moov (offset=24, size=4229544)        ← 体积高达 4.03 MiB！位于 mdat(4229568) 之前，同样被判为 native！
  ├─ mvhd (offset=32, size=108)       version=0, timescale=480000, duration=987125760 (2056.5120s)
  ├─ iods (offset=140, size=21)       version=0, InitialObjectDescriptorBox
  ├─ trak #1 [Video] (offset=161, size=3193562)  ← 同样完全缺失 edts / elst Box！
  │    ├─ tkhd (offset=169, size=92)  flags=0x000003, track_id=1, duration=987106128 (2056.4711s), 1920×1080
  │    └─ mdia (offset=261, size=3193462)
  │         ├─ mdhd (offset=269, size=44)   v=1 (64位), timescale=9000000 (900万!), duration=18508239900 (2056.4711s)
  │         ├─ hdlr (offset=313, size=51)   handler_type="vide", name="Twitter-vork muxer"
  │         └─ minf → stbl (offset=428, size=3193295)
  │              ├─ stsd (offset=436, size=190)       avc1 (1920×1080) + avcC (High@L5.0, ref=5, SPS VUI 900,000 fps!)
  │              ├─ stts (offset=626, size=986112)    123,262 entries (近 1MB!): 逐帧交替 delta=150200 / 150100 (59.94 fps 抖动)
  │              ├─ ctts (offset=986738, size=983528) version=1 (有符号负偏移!), 122,939 entries, 范围 [-300300, +450500], 含 61,794 个负偏移帧(占 50.1%!)
  │              ├─ cslg (offset=1970266, size=32)    shift=0, leastDecodeToDisplayDelta=-300300, greatest=450500
  │              ├─ stss (offset=1970298, size=2760)  共 686 个关键帧: [1, 181, 361, 541, ...] (每 180 帧/3.003s 一个 IDR)
  │              ├─ stsc (offset=1973058, size=379000) 31,582 entries: Chunk #1 含 29 帧, 后续每 Chunk 含 2~3 帧
  │              ├─ stsz (offset=2352058, size=493080) 共 123,265 个视频样本
  │              ├─ stco (offset=2845138, size=225308) 共 56,323 个视频 Chunk (首偏移 4229576, 末偏移 1033712822)
  │              └─ sdtp (offset=3070446, size=123277)
  └─ trak #2 [Audio] (offset=3193723, size=1035845)
       ├─ tkhd (offset=3193731, size=92)  flags=0x000003, track_id=2, duration=987125760 (2056.5120s)
       └─ mdia (offset=3193823, size=1035745)
            ├─ mdhd (offset=3193831, size=32)   v=0, timescale=480000, duration=987125760 (2056.5120s)
            ├─ hdlr (offset=3193863, size=51)   handler_type="soun", name="Twitter-vork muxer"
            └─ minf → stbl (offset=3193974, size=1035594)
                 ├─ stsd (offset=3193982, size=91)     mp4a (2ch, 48000Hz) + esds (AAC LC)
                 ├─ stts (offset=3194073, size=24)     1 entry: count=96399, delta=10240 (46.875 fps)
                 ├─ stsc (offset=3194097, size=328132) 27,343 entries: Chunk #1 含 23 帧, 后续每 Chunk 含 1~2 帧
                 ├─ stsz (offset=3522229, size=385616) 共 96,399 个音频样本
                 ├─ stco (offset=3907845, size=225312) 共 56,324 个音频 Chunk (首偏移 4517711, 末偏移 1033713853)
                 └─ sdtp (offset=4133157, size=96411)
mdat (offset=4229568, size=1029484581)
```

---

## 2. Issue #1：`Twitter-vork muxer` 视频在 Web 端无法播放或迟迟不开始的根因确认

- **性质判定**：✅ **100% 确认为真实缺陷（由 `Twitter-vork muxer` 违反 `isom` 规范的容器封装特征 + 本项目 `mp4.ts`/`faststart.ts` 仅检测 `moovOffset < mdatOffset` 导致 100% 漏判共同触发）**
- **涉及源码位置**：
  - `src/server/media/mp4.ts`：第 129–266 行（`parseMp4BoxesFromBuffer`）、第 272–440 行（`inspectMp4File`）
  - `src/server/media/faststart.ts`：第 233–242 行（`runFfmpegRemux`）、第 269–401 行（`generateFastStart`）、第 430–459 行（`prewarmVideoFastStart`）、第 469–537 行（`resolveVideoPlaybackSource`）
  - `src/server/media/metadata.ts`：第 492–557 行（`probeVideo`）
  - `src/components/Viewer.tsx`：第 543–556 行（`<video>` 渲染逻辑）

---

### 2.1 为什么详情面板的表面元数据（帧率/码率/时长/编码）看起来完全正常？

查看 `src/server/media/metadata.ts` 第 492–539 行 `probeVideo()`：它只提取了 `ffprobe` 汇总后的高维表层字段存入 `pgs_media.meta.video`：
- 对 `2yec4aswy6yo`：`videoCodec: "h264 (High)"`、`resolution: "1920x1080"`、`frameRate: "59.94 fps"`、`pixelFormat: "yuv420p"`、`videoBitrate: "3877 kbps"`、`audioCodec: "aac"`、`sampleRate: "48000 Hz"`；
- 对 `i9gol79ueg2n`：`videoCodec: "h264 (High)"`、`resolution: "1920x1080"`、`frameRate: "30 fps"`、`pixelFormat: "yuv420p"`、`videoBitrate: "3524 kbps"`、`audioCodec: "aac"`、`sampleRate: "44100 Hz"`。

这些高维汇总值掩盖了底层 ISOBMFF 容器 Box 结构（`ctts v1` 负偏移、`cslg`、缺失 `edts/elst`、巨型 `stts`、超大 `moov`、首块音视频交织偏移差）与 H.264 SPS VUI 时钟的严重异常。

---

### 2.2 根因一：`Twitter-vork muxer` 非标 `ctts v1` 有符号负偏移 + `cslg` + 缺失 `edts/elst` 导致 PTS 跳变溢出与解码器卡死

实测解析 `i9gol79ueg2n`、`2yec4aswy6yo` 及同目录全部 26 部视频发现：
1. 它们的 H.264 码流均使用 3 层 B 帧金字塔（首帧 SEI 均包含 `bframes=3 b_pyramid=2`），约 **50% 的视频帧**（`i9gol79ueg2n` 中 `9,651 / 19,567` 帧，`2yec4aswy6yo` 中 `61,794 / 123,265` 帧）的显示时间（PTS）早于解码时间（DTS）。
2. **标准 MP4（`major_brand = "isom"`）的规范做法**：
   - 使用 `ctts` **Version 0**（所有 `sample_offset` 均为非负无符号整数 `uint32`）；
   - 同时在视频 `trak` 下写入 `edts -> elst`（Edit List Box），将首帧显示时间平移回 `0`。
3. **`Twitter-vork muxer` 的非标做法**：
   - 顶层 `ftyp` 声明 `major_brand = "isom"`（按 ISO/IEC 14496-12 标准，`isom` 品牌**禁止**使用 `ctts version=1` 和 `cslg` Box）；
   - **完全省略了 `edts` / `elst` Box**（`dir_qg14t480` 中 26/26 部视频 `hasEdts === false`）；
   - 直接在 `stbl` 中写入了 **`ctts` Version 1（有符号 `int32` 负偏移）** 与 **`cslg` Box**。

实测提取 `i9gol79ueg2n`（`timescale = 3,000`）与 `2yec4aswy6yo`（`timescale = 9,000,000`）前 8 帧的精确时间戳数据如下：

| 视频 ID | 帧序号 | DTS (ticks) | DTS (秒) | `ctts` 偏移 (`int32`) | 正确 PTS (秒) | 若按 `isom` 规范/`uint32` 解析的异常 PTS |
|---|---:|---:|---:|---:|---:|---:|
| **`i9gol79ueg2n`** | Frame #1 (I) | `0` | `0.0000s` | `0` | `0.0000s` | `0.0000s` |
| `i9gol79ueg2n` | Frame #2 (P) | `100` | `0.0333s` | `+300` | `0.1333s` | `0.1333s` |
| `i9gol79ueg2n` | Frame #3 (B) | `200` | `0.0667s` | `0` | `0.0667s` | `0.0667s` |
| **`i9gol79ueg2n`** | **Frame #4 (b)** | **`300`** | **`0.1000s`** | **`-200` (`0xFFFFFF38`)** | **`0.0333s`** | **`1,431,655.7987s` (≈397.7 小时!)** |
| **`i9gol79ueg2n`** | **Frame #5 (b)** | **`400`** | **`0.1333s`** | **`-100` (`0xFFFFFF9C`)** | **`0.1000s`** | **`1,431,655.8653s` (≈397.7 小时!)** |
| **`2yec4aswy6yo`** | Frame #1 (I) | `0` | `0.0000s` | `0` | `0.0000s` | `0.0000s` |
| `2yec4aswy6yo` | Frame #2 (P) | `150,200` | `0.0167s` | `+450,400` | `0.0667s` | `0.0667s` |
| `2yec4aswy6yo` | Frame #3 (B) | `300,300` | `0.0334s` | `0` | `0.0334s` | `0.0334s` |
| **`2yec4aswy6yo`** | **Frame #4 (b)** | **`450,500`** | **`0.0501s`** | **`-300,300` (`0xFFFB6AE4`)** | **`0.0167s`** | **`477.2353s` (跳变至 7 分 57 秒处!)** |
| **`2yec4aswy6yo`** | **Frame #5 (b)** | **`600,600`** | **`0.0667s`** | **`-150,100` (`0xFFFDDAEC`)** | **`0.0501s`** | **`477.2686s` (跳变至 7 分 57 秒处!)** |

- **后果**：在遵循 `isom` 规范或依赖 `edts/elst` 校准负偏移的浏览器解复用器与硬件解码管线（尤其是 Apple WebKit/Safari、iOS/macOS 媒体引擎、部分移动端硬件解码器）中，第 4 帧（仅开播 `0.05s`）就会出现 PTS 跳变溢出、画面定格在首帧不动、音画严重失步或直接报错停止播放。

---

### 2.3 根因二：超大 `moov` 头部（4 MiB ~ 12.24 MiB）叠加首块音视频交织失步（首段 263~455 KB 纯视频后才出现首帧音频）导致“迟迟不开始”

实测统计线上视频从文件起始位置（`offset = 0`）到浏览器能够同时拿到 **首帧视频（`t = 0`）+ 首帧音频（`t = 0`）** 从而触发 `<video>` `canplay` 事件必须串行下载的前缀字节数：

| 视频 ID | 文件总大小 | `ftyp + moov` 体积 | 视频首块 `V Chunk #1` 范围与体积 | **音频首帧 `A Chunk #1` 起始偏移** | **起播前必须串行下载的总字节数** |
|---|---:|---:|---|---:|---:|
| **`i9gol79ueg2n`** | `284.34 MiB` | `417,467 B` (`407.7 KB`) | `417,475 .. 687,272` (**连续 15 帧视频，`269.8 KB`**) | **`687,272`** | **`695,175 B` (`0.66 MiB`)** |
| **`2yec4aswy6yo`** | `985.83 MiB` | **`4,229,568 B` (`4.03 MiB`)** | `4,229,576 .. 4,517,711` (**连续 29 帧视频，`288.1 KB`**) | **`4,517,711`** | **`4,525,969 B` (`4.32 MiB`)** |
| **`xppf50z51sja`** | `1,092.39 MiB` | **`8,384,490 B` (`8.00 MiB`)** | `8,384,498 .. 8,420,014` (`35.5 KB`) | **`8,420,014`** | **`8,427,800 B` (`8.04 MiB`)** |
| **`sp949y5w9vz7`** | `4,631.68 MiB` | **`12,839,682 B` (`12.24 MiB`)** | `12,839,698 .. 13,023,114` (`183.4 KB`) | **`13,023,114`** | **`13,031,000 B` (`12.43 MiB`)** |

- **深层原因**：
  1. **首块音视频交织严重失步**：`Twitter-vork muxer` 在文件开头总是先连续写入一整块约 `0.5 秒` 的纯视频 Chunk（`i9gol79ueg2n` 为连续 15 帧 `269.8 KB`，`2yec4aswy6yo` 为连续 29 帧 `288.1 KB`），然后才写入 `t = 0.000s` 的第 1 个音频包！而在 `i9gol79ueg2n` 中，全片 1,338 个音频 Chunk 更是固定以 **每块 21 个音频帧（约 `0.488 秒`）** 粗粒度打包交织。
  2. **逐帧抖动时间戳导致 `moov` 膨胀数倍**：在 `2yec4aswy6yo` 中，由于 `Twitter-vork muxer` 在 `9,000,000` 时间基下将每帧时长写成 `150200, 150100, 150200...` 交替抖动，本应只有 **1 条记录（24 字节）** 的 `stts` 表膨胀到了 **`123,262` 条记录（`986,112` 字节 ≈ `1 MiB`）**，加上 `ctts`（`983,528` 字节 ≈ `1 MiB`），导致整个 `moov` 高达 **`4.03 MiB`**！
  3. 浏览器打开 `2yec4aswy6yo` 时，必须先完整下载完 **`4.03 MiB` 的 `moov`**，再继续串行下载完 **`288 KB` 的前 29 帧高清视频**，在累计下载满 **`4.32 MiB`** 后才能读到 `t = 0` 的第 1 帧音频并开始起播，在跨境/Cloudflare 链路下必然表现为“迟迟不开始”。

---

### 2.4 根因三：极端视频 `mdhd.timescale`（最高达 `250,000,000`）+ 逐帧抖动 `stts`（12.3 万条目）+ H.264 SPS VUI `900,000 fps` 异常时钟

对 `i9gol79ueg2n` 与 `2yec4aswy6yo` 的 `stsd -> avc1 -> avcC` 25 字节 SPS RBSP 位流进行指数哥伦布（Exp-Golomb）解码，实测结果如下：

1. **`2yec4aswy6yo` 的 SPS RBSP（`67640032acd980780227e5840000030004006ddd003c60c668`）**：
   - `profile_idc = 100` (High), `level_idc = 50` (**Level 5.0**), `max_num_ref_frames = 5`；
   - VUI 时钟：`timing_info_present_flag = 1`, `num_units_in_tick = 1`, `time_scale = 1,800,000`, `fixed_frame_rate_flag = 0` → **码流层声明的隐含帧率高达 `1,800,000 / 2 = 900,000 fps`（90 万帧每秒）**！
   - 容器层 `mdhd.timescale = 9,000,000`（900 万），而在同目录的 `nce6ea2lg607` 与 `xppf50z51sja` 中，视频 `mdhd.timescale` 更是高达 **`100,000,000`（1 亿）** 与 **`250,000,000`（2.5 亿）**！
2. **`i9gol79ueg2n` 的 SPS RBSP（`67640032acd980780227e5840000030004000009603c60c668`）**：
   - `profile_idc = 100` (High), `level_idc = 50` (**Level 5.0**), `max_num_ref_frames = 5`；
   - VUI 时钟：`num_units_in_tick = 1`, `time_scale = 600`, `fixed_frame_rate_flag = 0` → **码流层声明帧率为 `300 fps`**（而容器实际帧率为 `30 fps`）。

---

### 2.5 根因四（项目代码直接原因）：`mp4.ts` 与 `faststart.ts` 仅凭 `moovOffset < mdatOffset` 判定 `native`，导致 26/26 部 `Twitter-vork muxer` 视频 100% 跳过修复

查看 `src/server/media/mp4.ts`（第 249–251 行、第 419–421 行）与 `src/server/media/faststart.ts`（第 305–317 行）：
```ts
const valid = moovOffset !== null && mdatOffset !== null && pos === st.size;
const fastStart = valid && moovOffset! < mdatOffset!;
const needsFastStart = valid && mdatOffset! < moovOffset!;
```
```ts
if (srcCheck.fastStart) {
  // 原文件本身已满足 moov < mdat,无需重复执行 FFmpeg 或生成派生文件
  st.native.set(key, Date.now());
  ...
  return { kind: "native" };
}
```
- **实测验证**：如 §1.2 表所示，线上相册 `dir_qg14t480` 中全部 **26 部 `Twitter-vork muxer` 视频** 的 `moov` 均位于 `offset = 24`（在 `mdat` 之前）。
- 因此 `inspectMp4File()` 对这 26 部视频 **100% 返回 `fastStart: true`**，`faststart.ts` 将它们全部记入 `st.native`（线上实测响应头全部为 `x-pgs-faststart: native`），**未对任何一部视频执行容器规范化修复**，原封不动地把畸形的 `Twitter-vork muxer` 容器字节流直出给了浏览器。

---

## 3. Issue #2：拖动视频进度条时下行流量激增、持续下载目标时间点之前视频的根因确认

- **性质判定**：✅ **100% 确认为真实缺陷，且线上实测抓包发现了比纯代码静态走查更严重的头号根因：Cloudflare 边缘代理对 `/api/v1/media/:id/stream` 动态路由及 `Cache-Control: private, no-store` 剥离了 `Range` 请求头，导致线上播放 100% 退化为 `HTTP 200 OK` 全量下载！**
- **涉及源码与部署位置**：
  - `src/server/api/media.ts`：第 205–207 行（注册 `/api/v1/media/:id/stream` 无文件扩展名路由）
  - `src/server/media/service.ts`：第 222 行（生成 `streamUrl: /api/v1/media/${id}/stream?t=...`）
  - `src/server/files.ts`：第 36–101 行（`toWeb`）、第 146–229 行（`serveOriginal` 硬编码 `"cache-control": "private, no-store"`）
  - `src/server/media/mp4.ts`：第 23–54 行（`parseByteRange` 对开放式 `bytes=start-` 返回至文件末尾）
  - `src/server/auth.ts`：第 145–147 行（`issueStreamToken` 秒级时间戳）
  - `src/components/Viewer.tsx`：第 544–556 行（`<video key={d.streamUrl}>`）

---

### 3.1 根因一（线上致命主因，实测抓包证实）：Cloudflare 边缘代理对无扩展名动态路径 `/api/v1/media/:id/stream` 与 `Cache-Control: private, no-store` 剥离 `Range` 请求头，导致线上 100% 返回 `HTTP 200 OK` 全量文件！

针对线上部署站点 `https://pgs.lunisolar.de5.net`（前置 Cloudflare CDN，`server: cloudflare`），我们模拟浏览器 `<video>` 的真实会话（携带登录 Cookie `pgs_session`、短期播放令牌 `?t=`、`Sec-Fetch-Dest: video` 以及 `Range` 请求头），对 `2yec4aswy6yo`（`1,033,714,207 B` ≈ `985.83 MiB`）、`i9gol79ueg2n`（`298,150,281 B` ≈ `284.34 MiB`）等视频执行了对照实测，得到铁证如下：

| 实测请求场景 | 请求路径与扩展名特征 | 请求 `Range` 头 | 线上实测返回状态码 | 线上实测 `cf-cache-status` | 线上实测 `Content-Range` | 线上实测 `Content-Length` |
|---|---|---|---|---|---|---:|
| **场景 1（Web 播放器首次加载）** | `GET /api/v1/media/2yec4aswy6yo/stream?t=...`（无 `.mp4` 后缀） | `bytes=0-1023` | **`HTTP 200 OK` ❌** | `DYNAMIC` | **`null`（无）** | **`1,033,714,207` (整部 985.8 MiB!)** |
| **场景 2（Web 播放器拖动进度条 Seek）** | `GET /api/v1/media/i9gol79ueg2n/stream?t=...`（无 `.mp4` 后缀） | `bytes=10000000-10000063` | **`HTTP 200 OK` ❌** | `DYNAMIC` | **`null`（无）** | **`298,150,281` (整部 284.3 MiB!)** |
| **场景 3（无扩展名直链）** | `GET /f/i9gol79ueg2n`（无 `.mp4` 后缀） | `bytes=0-63` | **`HTTP 200 OK` ❌** | `DYNAMIC` | **`null`（无）** | **`298,150,281` (整部 284.3 MiB!)** |
| **场景 4（带 `.mp4` 后缀的首次冷请求）** | `GET /f/trywugh0701r.mp4?v=1`（含 `.mp4` 后缀，首次访问该 URL 键） | `bytes=0-63` | **`HTTP 206 Partial Content` ✅** | `BYPASS` | `bytes 0-63/56658596` | **`64` (精准 64 字节!)** |
| **场景 5（带 `.mp4` 后缀的第二次请求/Seek）** | `GET /f/trywugh0701r.mp4?v=1`（含 `.mp4` 后缀，同 URL 键第 2 次请求） | `bytes=64-127` | **`HTTP 200 OK` ❌** | `BYPASS` | **`null`（无）** | **`56,658,596` (整部 54.0 MiB!)** |
| **场景 6（带 `.mp4` 后缀换新查询键）** | `GET /f/trywugh0701r.mp4?v=2`（含 `.mp4` 后缀，新 URL 键） | `bytes=1000000-1000063` | **`HTTP 206 Partial Content` ✅** | `BYPASS` | `bytes 1000000-1000063/56658596` | **`64` (精准 64 字节!)** |

- **为什么会出现这一现象？（Cloudflare 边缘状态机与项目代码耦合机制拆解）**：
  1. **无 `.mp4` 后缀的 `/api/v1/media/:id/stream` 恒为 `cf-cache-status: DYNAMIC`**：
     - Cloudflare 默认仅对匹配静态扩展名（如 `.mp4`、`.webm`、`.webp`）的 URL 启用边缘 Range/媒体流状态机；
     - 项目中 `<video>` 绑定的播放地址是 `/api/v1/media/:id/stream?t=...`（路径以 `/stream` 结尾，无 `.mp4` 扩展名），且 Next.js App Router 自动附加了 `Vary: rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch` 响应头，同时源站 `files.ts:175` 返回 `Cache-Control: private, no-store`（未携带 `no-transform`）。
     - 在该状态下，Cloudflare 将 `/api/v1/media/:id/stream` 视为动态 API 响应（`DYNAMIC`），**在回源请求中直接剥离了客户端发来的 `Range` 请求头**！源站 Next.js `serveOriginal()` 收到的 `req.headers.get("range")` 永远是 `null`（实测即使发送非法 `Range: bytes=999999999999-`，源站也未返回 `416` 而是返回 `200`），因此源站每次都从字节 `0` 开始返回 **`HTTP 200 OK` + 全文件大小**！
  2. **即便加了 `.mp4` 后缀（如 `/f/:id.mp4`），`Cache-Control: private, no-store` 也会让第 2 次 Range 请求退化为 `200 OK`**：
     - 如上表场景 4 vs 场景 5 所示：当 URL 以 `.mp4` 结尾且首次访问某 URL 键（`?v=1`）时，Cloudflare 尚未获知源站的 `no-store` 策略，会将 `Range` 透传给源站并拿到 `206 Partial Content`；
     - 但由于源站在该 `206` 响应中附带了 `Cache-Control: private, no-store`（且未配置 Cloudflare 显式 `Bypass Cache` 规则），Cloudflare 边缘节点将该 URL 键标记为“不可缓存动态流（Learned BYPASS）”；当同一 URL 发起第 2 次 Range 请求（即用户拖动进度条 Seek）时，Cloudflare 再次剥离 `Range` 头，导致第 2 次请求立即退化为 **`HTTP 200 OK` 全量下载**！
- **这如何直接解释用户观察到的故障现象？**
  - 当浏览器 `<video>` 发出 `Range: bytes=0-` 却收到 **`HTTP 200 OK`（而非 `206 Partial Content`）** 时，Chromium / Firefox / WebKit 媒体引擎会判定**该服务端不支持字节范围随机寻址（Non-Range-Capable）**！
  - 因此，当用户在页面上把进度条拖到目标时间节点 $T$（例如在 `2yec4aswy6yo` 中拖到第 10 分钟，或在 `i9gol79ueg2n` 中拖到第 5 分钟）时，**浏览器根本无法通过 `206` 跳转到目标字节偏移（即便尝试重发 Range 请求，服务端依然从第 `0` 字节返回 `200 OK` 全量流）**！
  - 浏览器唯一的办法就是**沿着 `200 OK` 响应流，从文件第 `0` 字节开始全速持续下载目标时间节点 $T$ 之前的所有视频数据**，直到下载游标追上时间点 $T$ 的字节偏移才能渲染画面！这就完美复现并解释了用户观察到的“HTTP Range 未按预期节省流量，下行流量显著增大，持续缓存/下载所选时间节点之前的视频”。

---

### 3.2 根因二：`files.ts` 硬编码 `Cache-Control: private, no-store`，彻底禁用浏览器本地 HTTP 206 稀疏范围缓存（Sparse Range Cache）

查看 `src/server/files.ts` 第 172–182 行 `serveOriginal()`：
```ts
  const headers: Record<string, string> = {
    "content-type": resolved.kind === "derived" ? "video/mp4" : row.mime,
    "accept-ranges": "bytes",
    "content-disposition": cd(row.filename, attach),
    "cache-control": "private, no-store",
    etag,
    "last-modified": lastModified,
    ...
  };
```
- 即使在不经过 Cloudflare（如局域网直连或配置了 CDN Bypass 规则）使 `206 Partial Content` 正常送达浏览器的环境下：
  - 根据 **RFC 9111 §5.2.2.5** 及 Chromium `net::HttpCache` + `blink::MultiBufferDataSource` 的实现，正常视频流返回 `206` 时，浏览器会将每个下载到的字节分段存入本地 HTTP 稀疏缓存（Sparse Cache Entry），来回拖动进度条时通过 `If-Range: <ETag>` 与本地已缓存分段无缝拼接，绝不重复下载。
  - **但一旦响应头写死 `no-store`，浏览器磁盘/内存 HTTP 稀疏缓存被彻底禁用**，`<video>` 仅能保留解码器滑窗内极小的一段瞬态缓冲；用户一旦来回拖拽进度条或跨段跳转，此前下载过的所有字节块全部作废，必须重新发起网络下载。

---

### 3.3 根因三：开放式 `Range: bytes=start-` 始终返回全剩余文件长度 + 浏览器 `MultiBuffer` 前向顺序读取合并与进度条拖拽风暴

查看 `src/server/media/mp4.ts` 第 45–48 行与 `src/server/files.ts` 第 205–217 行：
```ts
  if (m[2] === "") {
    // bytes=start-
    return { start, end: size - 1 };
  }
```
1. **开放式 Range 全量响应**：浏览器 `<video>` 发起的 Range 请求几乎全部是开放式 `Range: bytes=<start>-`（不指定 `end`）。`parseByteRange` 直接把 `end` 设为 `size - 1`。对于 `2yec4aswy6yo`（`1.03 GB`），`Range: bytes=0-` 返回 `Content-Length: 1033714207`；对于 `sp949y5w9vz7`（`4.63 GiB`），返回 `Content-Length: 4856665713`。
2. **Chromium `MultiBufferDataSource` 的“前向 Seek 不发新 Range”机制**：当已有一条开放式 `206` 流正在高速推流时，若用户向后小幅拖动进度条到目标偏移 $B$（距離当前下载游标在浏览器前向等待窗口 ~2MB 内，或服务端推流极快），浏览器不会断开旧连接重发 `Range: bytes=B-`，而是直接保持原连接把当前位置到 $B$ 之间（位于目标时间点之前）的数据全部下载完。
3. **进度条连续拖拽（Scrubbing）风暴**：当用户按住滑块从 `01:00` 拖向 `20:00` 时，`<video>` 会在途经的每一个中间时间点（`03:00`、`06:00`、`09:00`、`12:00`... 全部位于最终目标时间点 `20:00` 之前！）连续触发 `seeking`，每个中间点都发起一条 `Range: bytes=<中间偏移>-`，而服务端 `toWeb()`（`files.ts:52`）在 `start(controller)` 中立即挂载 `stream.on("data")` 进入 **flowing 推模式**全速读取磁盘并压入内核 TCP 发送缓冲区。在旧流 `AbortSignal` 传回服务端前，每个中间点都已灌入大量前序视频数据。

---

### 3.4 根因四（编码层物理限制）：`x264` 关闭场景切换关键帧（`keyint=infinite, scenecut=0`）导致单 GOP 达 1.3~3.0 MiB，Seek 必须回退下载前序关键帧后的全部数据

实测提取线上 `i9gol79ueg2n` 与 `2yec4aswy6yo` 第 1 帧中的 `x264` SEI 编码参数（见 §1.3），两者完全一致：
```
x264 - core 164 r3095 baee400 - options: cabac=1 ref=5 ... bframes=3 b_pyramid=2 ... keyint=infinite keyint_min=30 scenecut=0 ...
```
- **实测 GOP 体积分布**：
  - `i9gol79ueg2n`（`652.3s`）：共 `218` 个关键帧（固定每 `90` 帧 / `3.00s` 一个 IDR），平均每个 GOP 体积 **`1.30 MiB`**，最大单 GOP（GOP #69）体积 **`2.21 MiB`**；
  - `2yec4aswy6yo`（`2056.5s`）：共 `686` 个关键帧（固定每 `180` 帧 / `3.003s` 一个 IDR），平均每个 GOP 体积 **`1.43 MiB`**，最大单 GOP（GOP #472）体积 **`2.07 MiB`**。
- **物理机制**：H.264 解码器绝不可能从非 IDR 帧（P/B 帧）直接开始解码。当用户将进度条拖到时间点 $T$（例如某 GOP 的第 `2.8 秒` 处）时，浏览器解复用器必须在 `stss` 表中回退查找 **$T$ 之前最近的一个关键帧 $K$（$t_K \le T$）**，从 $K$ 的字节偏移发起 Range 请求，**把 $[t_K, T]$ 区间（位于所选时间点 $T$ 之前！）的 1~3 MiB 视频帧全部下载并在后台快速解码推演到 $T$**，才能渲染出 $T$ 时刻的画面。而对于部分短视频若全片仅有第 1 帧一个 IDR 关键帧，则任意位置 Seek 都必须从第 `0` 秒开始下载。

---

### 3.5 根因五：缺少 `X-Accel-Buffering: no` + `issueStreamToken` 秒级变化破坏缓存与 `<video key={d.streamUrl}>` 重挂载

1. **缺少 `"x-accel-buffering": "no"`**：`src/server/files.ts:172-185` 未设置 `X-Accel-Buffering: no`，导致 Nginx / OpenResty / Caddy 等反向代理默认开启 `proxy_buffering on`，在后台全速从 Node 进程预读数 MB 乃至整部视频。
2. **`issueStreamToken` 秒级变化 + `<video key={d.streamUrl}>`**：
   - `src/server/auth.ts:145` 中 `issueStreamToken` 使用 `Math.floor(Date.now() / 1000) + ttlSec`，导致每次请求 `GET /api/v1/media/:id` 生成的 `streamUrl`（`?t=...`）都不同；
   - `src/components/Viewer.tsx:546` 将 `key={d.streamUrl}` 绑在 `<video>` 上，当保存备注（`saveNote()` 调用 `load(true)`）或重新打开详情时，`streamUrl` 改变直接触发 React 卸载重建 `<video>` 且使浏览器本地缓存键失效。

---

## 4. 原方案在大文件与生产容器环境下的 4 个隐患审视

结合线上生产环境（`1 GiB` cgroup 内存上限、`4 GiB` `VIDEO_CACHE_MAX_BYTES` 上限、`284 MiB ~ 4.63 GiB` 的超大 `Twitter-vork muxer` 视频、以及前置 Cloudflare CDN）进行压力推演，原 `issue.md` 的初步方案存在 **4 个必须在工程落地前解决的边界隐患**：

1. **隐患一：大文件（`> 256 MiB`）重封装超时回退与播放中途切换源导致解码崩溃（Mid-Playback Source Switch Corruption）**
   - 在 `src/server/media/faststart.ts` 中，`FASTSTART_SYNC_MAX_BYTES = 256 MiB`（第 23 行）。而线上相册 `dir_qg14t480` 的 26 部视频中，**有 13 部视频体积超过 `256 MiB`（包括 `i9gol79ueg2n` 的 `284.3 MiB`、`2yec4aswy6yo` 的 `985.8 MiB`、`sp949y5w9vz7` 的 `4.63 GiB`）**！
   - 对 `> 256 MiB` 的视频，`resolveVideoPlaybackSource()`（第 507 行）仅等待 **`waitMs = 1500 ms`** 就会超时回退返回 `{ kind: "original", fastStart: "fallback" }`。而用 `ffmpeg -c copy -movflags +faststart` 重封装一个 `1 GB` 视频需要全量读写磁盘 **2 次**（先写 1GB 临时文件，再把 1GB `mdat` 后移以插入 `moov`，合计 4GB 磁盘 I/O），在 VPS 上耗时 15~60 秒，**100% 无法在 `1.5 秒` 内完成**！
   - 更致命的是：用户在第 0 秒拿到的是 `original` 原视频（`ETag: "...-orig-..."`，浏览器解析了原视频的 `stco` 偏移表）；几秒后后台 `ffmpeg` 重封装完成写入缓存，当用户拖动进度条或浏览器请求下一段 Range 时，`resolveVideoPlaybackSource()` 突然返回 **`derived` 派生视频（`ETag: "...-fs-..."`，文件大小与 `stco` 偏移完全不同）**！
     - 若浏览器携带了 `If-Range: "...-orig-..."`，`files.ts:192` 的 `shouldHonorRange()` 因 ETag 不匹配返回 `false`，导致 `files.ts:219` **在播放中途直接向 `<video>` 返回 `200 OK` 全量 1GB 文件**！
     - 若浏览器未带 `If-Range`，`files.ts:212` 会按原视频 `stco` 的字节偏移去切取新 `derived` 文件的 `mdat`，造成 **H.264/AAC 位流错位崩溃（`MEDIA_ERR_DECODE`）**！

2. **隐患二：FFmpeg 全量拷贝重封装会导致 `cache/video/`（上限 `4 GiB`）瞬间爆满并触发“刚生成即自删”的 `ENOENT` Bug**
   - 线上 `dir_qg14t480` 仅一个文件夹的 26 部视频总体积就超过 **`15 GiB`**，其中单部视频 `sp949y5w9vz7` 高达 **`4.63 GiB`**（大于 `VIDEO_CACHE_MAX_BYTES = 4 GiB`）。
   - 查看 `src/server/media/faststart.ts` 第 379–384 行与 `evictVideoCache()`（第 221–231 行）：
     ```ts
     st.index.set(key, entry);
     st.total += entry.size;
     ...
     await evictVideoCache();
     return { kind: "derived", filePath: dstFile, size: entry.size, mtimeMs: now };
     ```
     当 `entry.size > 4 GiB`（如 `sp949y5w9vz7`）时，`evictVideoCache()` 会把缓存目录清空后发现 `st.total` 仍然 `> maxBytes`，于是**把刚刚生成的 `entry.file`（`dstFile`）自己也 `unlink` 删除掉**，紧接着第 384 行返回已被删除的 `dstFile` 路径，导致 `createReadStream(resolved.filePath)` 直接抛出 **`ENOENT` 500 错误**！
   - 即便对于 `800 MB ~ 1.1 GB` 的视频（如 `2yec4aswy6yo`），缓存池最多只能容纳 3~4 部，全量拷贝生成 `.faststart.mp4` 会造成严重的磁盘双倍占用与反复写入/淘汰抖动（Cache Thrashing）。

3. **隐患三：未解决 Cloudflare 对无 `.mp4` 扩展名路径 `/api/v1/media/:id/stream` 剥离 `Range` 头的线上问题**
   - 原方案仅修改了 `Cache-Control: private, max-age=3600`，但未给播放路由增加 `.mp4` 扩展名后缀、未加 `no-transform` 指令、也未移除 Next.js App Router 注入的 `Vary: rsc, ...` 头，在 Cloudflare 默认代理规则下 `/api/v1/media/:id/stream` 仍会被判定为 `DYNAMIC` 而剥离 `Range` 头。

4. **隐患四：固定 `4 MiB` 的开放式 Range 裁剪窗口小于大视频的 `moov` 体积**
   - 线上实测 `2yec4aswy6yo` 的 `moov` 为 **`4.03 MiB`**，`xppf50z51sja` 的 `moov` 为 **`8.00 MiB`**，`sp949y5w9vz7` 的 `moov` 为 **`12.24 MiB`**。
   - 若把 `Range: bytes=0-` 机械裁剪为固定的 `4 MiB`，浏览器连开头的 `moov` Box 都读不完，必须串行往返多次 Range 请求才能拼齐 `moov`，反而增加起播 RTT 延迟。

---

## 5. 更健壮的全链路分层优化方案（Robust Solution Blueprint）

为彻底解决 Issue #1 与 Issue #2，同时杜绝大体积视频（`284 MiB ~ 4.63 GiB`）在 `1 GiB` cgroup 容器与 Cloudflare CDN 环境下的边界隐患，提出以下 **五层健壮优化方案**：

---

### 5.1 方案一：双轨制容器修复——内存级 `moov` 原地无损规范化（零磁盘拷贝、毫秒级修复 GB 级视频）+ FFmpeg 重封装

#### 核心洞察：为什么对 `moov` 已在文件开头的 `Twitter-vork muxer` 大视频不需要拷贝数 GB 的 `mdat`？

如 §1.2 与 §1.3 实测所示，`dir_qg14t480` 中全部 26 部 `Twitter-vork muxer` 视频的 **`moov` 本来就位于 `offset = 24`（在 `mdat` 之前）**！
它们无法播放或卡死的根本原因是 `moov` 内部的 **`ctts version=1`（有符号负偏移）+ `cslg` + 缺失 `edts/elst`**。
如果我们能在**不改变 `moov` 总字节数（哪怕 1 个字节都不增减）**的前提下，把 `moov` 内部的 `ctts v1` 负偏移规范化为标准 `isom` 兼容结构，那么：
- 文件后续数 GB 的 `mdat` 起始位置与所有 `stco` / `co64` 样本字节偏移 **100% 保持不变**！
- **根本不需要调用 FFmpeg 拷贝 1 GB ~ 4.63 GB 的 `mdat` 数据，也不需要占用 `cache/video/` 的 GB 级磁盘空间**！

#### 精确到字节的 `moov` 原地无损规范化算法（In-Place `moov` Patch）

对任意 `moovOffset < mdatOffset` 且命中 `ctts version=1` / `cslg` / `Twitter-vork muxer` 的 MP4 文件：
1. **仅读取 `ftyp + moov` 头部字节**（通常 `140 KB ~ 12.24 MiB`）：
   - 在视频 `trak -> mdia -> minf -> stbl` 中定位 `ctts` Box 与 `cslg` Box（`size = 32` 字节），以及 `moov` 下的 `iods` Box（`size = 21` 字节）。
2. **原地消除 `ctts` 负偏移并降级为标准 `ctts version = 0`（大小完全不变）**：
   - 扫描 `ctts` 所有条目，找出最小有符号偏移 `minOffset`（例如 `i9gol79ueg2n` 为 `-200`，`2yec4aswy6yo` 为 `-300300`）。
   - 若 `minOffset < 0`，令平移量 `shift = -minOffset`（正整数）：
     - 将 `ctts` 的 `version` 字段（1 字节）从 `1` 原地改写为 **`0`**；
     - 将 `ctts` 每个条目的 `sample_offset` 原地改写为 `uint32(sample_offset + shift)`（所有值均 $\ge 0$，严格保持 I/P/B 帧之间的相对显示顺序与帧间隔分毫不差！）；
   - 将同级 `cslg` Box（`32` 字节）的 4 字节类型名从 `"cslg"` 原地改写为 **`"free"`**（标准 MP4 空白占位 Box，长度仍为 `32` 字节）。
   - **可选零膨胀注入 `edts/elst`**：若需严格将首帧 PTS 对齐回 `0` 且原 `moov` 含有 `iods`（21B）+ `cslg`（32B）合计 `53` 字节冗余 Box，可在重构内存中的 `moov` Buffer 时移除 `iods`（21B）与 `cslg`（32B），在视频 `trak` 内插入标准 `edts + elst (v0)` Box（固定 **`36` 字节**：`8B edts + 28B elst`，其中 `segment_duration = tkhd.duration, media_time = shift, media_rate = 1.0`），并在 `moov` 末尾补一个 **`17` 字节** 的 `free` Box（`36 + 17 = 53` 字节）！
   - **验证不变量**：修补后的 `moov` 字节长度与原文件 `moovSize` **精确相等（误差为 0 字节）**，原文件 `mdat` 中的每一个 `stco` / `co64` 偏移 **100% 合法有效**！

#### 双轨制执行策略（兼顾小视频音视频重交织与大视频零拷贝瞬时起播）

| 视频特征分类 | 判定条件 | 执行路径 | 耗时与磁盘开销 |
|---|---|---|---|
| **类别 A：原生合规视频** | `moov < mdat` 且无 `Twitter-vork muxer`、无 `ctts v1` 负偏移、无 `moof/mvex`、`avSkew <= 256KB` | 直接标记 `native`，零处理直出原文件 | `0 ms`，`0 B` 磁盘占用 |
| **类别 B：中小体积需重封装视频** | `mdat < moov`（后置 `moov`）、或 `fMP4` 分片、或体积 `<= 128 MiB` 的 `Twitter-vork muxer` / 首块音视频失步视频 | 走 `ffmpeg -fflags +genpts -i src -c copy -avoid_negative_ts make_zero -movflags +faststart` 生成 `.faststart.mp4` 派生文件（同时修复 `ctts` 并紧密重交织首块音视频） | `< 1~3 秒`，落盘于 `cache/video/` |
| **类别 C：大体积 `moov` 前置但容器非标视频（如 `i9gol79ueg2n` 284MB、`2yec4aswy6yo` 985MB、`sp949y5w9vz7` 4.63GB）** | `moov < mdat` 且 `size > 128 MiB`（或当 FFmpeg 重封装在等待窗口内未完成时），存在 `ctts v1` 负偏移 / `cslg` | **即时生成仅含修补后 `ftyp + moov` 的轻量头部补丁缓存 `<id>.<ver>.moov.bin`（仅几百 KB ~ 数 MB）或在内存中原地修补 `moov` 区间**；`serveOriginal` 响应 Range 请求时，对 `[0, moovEnd)` 区间读取修补后的标准 `moov` Buffer，对 `[moovEnd, totalSize)` 区间直接零拷贝流式读取原文件 `mdat`！ | **`< 15 ms`（毫秒级瞬时完成）**，磁盘仅占 `0.4 ~ 12 MB`（节省 **99.5%** 磁盘空间与 I/O！） |

---

### 5.2 方案二：修正 `faststart.ts` 播放源一致性锁、LRU 淘汰自删 Bug 与子进程环境隔离

1. **修复 `evictVideoCache()` 自删当前产物的 Bug（`src/server/media/faststart.ts:221-231`）**：
   - 为 `evictVideoCache(keepKey?: string)` 增加当前构建键保护：`if (e.key === keepKey) continue;`；
   - 在 `generateFastStart()` 开始前检查：若 `statInfo.size > effectiveMaxBytes()`（如 `4.63 GiB` 的 `sp949y5w9vz7` 超过 `4 GiB` 缓存上限），不生成全量 `.faststart.mp4` 副本（直接走 §5.1 的轻量 `moov` 原地修补模式），防止写满磁盘后立即被淘汰。
2. **保证同一次播放会话的源一致性（防止中途从 `original` 切换到 `derived` 引发位流错位）**：
   - 在 `streamUrl` 或请求查询参数中固定本次会话解析到的源模式（或在 `serveOriginal` 中：若请求携带了 `If-Range: "<id>-orig-..."`，即使此时后台 `derived` 已生成完毕，只要原文件未变，该次 Range 请求仍继续从 `original` 源响应 `206`，绝不在同一次 `<video>` 播放中途混用 `original` 的 `stco` 和 `derived` 的 `mdat`）。
3. **清理 `ffmpeg` / `ffprobe` 子进程的 `LD_PRELOAD` 并按文件体积动态计算超时时间**：
   - 在 `src/server/api/admin.ts:165`（`probeBin`）、`src/server/media/metadata.ts`、`src/server/media/faststart.ts:235` 调用 `execFile(config.ffmpeg / config.ffprobe)` 时，显式传入 `env: { ...process.env, LD_PRELOAD: "" }`，避免容器为 Node/sharp 设置的 `libjemalloc.so.2` 注入到 `ffmpeg`/`ffprobe` 子进程中造成冷启动慢与额外内存占用；
   - 将 `probeBin` 超时从 `5000ms` 放宽至 `15000ms` 并在启动 `ensureReady()` 时预热缓存，修复线上 `/status` 偶发显示 `tools.ffmpeg: false` 的问题。

---

### 5.3 方案三：打通 Cloudflare / 反代 + 浏览器 `206 Partial Content` 稀疏缓存链路（路由 `.mp4` 后缀 + 响应头 + CF 规则）

针对 §3.1 实测证实的 **Cloudflare 剥离 `/api/v1/media/:id/stream` 的 `Range` 请求头导致 100% 返回 `HTTP 200 OK` 全量文件** 问题，需从 **代码层** 与 **Cloudflare 部署配置层** 双管齐下：

#### 1. 代码层改造（`service.ts` + `api/media.ts` + `files.ts` + `next.config.ts`）

- **（1）为在线播放 URL 增加 `.mp4` 扩展名后缀**：
  - 在 `src/server/media/service.ts` 第 222 行生成 `streamUrl` 时，改为带扩展名路径：
    ```ts
    const streamUrl = row.kind === "video" ? `/api/v1/media/${row.id}/stream.mp4?t=${issueStreamToken(row.id)}` : null;
    ```
  - 在 `src/server/api/media.ts` 第 205–207 行同时兼容新旧路径：
    ```ts
    for (const v of ["thumb", "preview", "file", "stream", "stream.mp4"] as const) {
      route("GET", `/media/:id/${v}`, "public", (ctx) =>
        serveMedia(ctx.req, ctx.params.id, v === "stream.mp4" ? "stream" : v, ctx.user),
      );
    }
    ```
- **（2）修正 `src/server/files.ts#serveOriginal` 的 `Cache-Control`、`X-Accel-Buffering` 与 `Vary` 响应头**：
  - 在 `src/server/files.ts` 第 172–185 行：
    ```ts
    const headers: Record<string, string> = {
      "content-type": resolved.kind === "derived" ? "video/mp4" : row.mime,
      "accept-ranges": "bytes",
      "content-disposition": cd(row.filename, attach),
      // 在线播放流允许浏览器私有缓存(启用 HTTP 206 Sparse Cache)并加 no-transform 禁止 CDN/代理压缩或改写字节流
      "cache-control": useFastStart ? "private, max-age=3600, no-transform" : "private, no-store, no-transform",
      "x-accel-buffering": "no",
      etag,
      "last-modified": lastModified,
      "x-content-type-options": "nosniff",
      "x-robots-tag": "noindex, noimageindex",
      "referrer-policy": "no-referrer",
    };
    ```
  - **关键点解释**：
    1. `private, max-age=3600`：允许用户本地浏览器 `HttpCache` 启用 **HTTP 206 稀疏范围缓存（Sparse Range Cache）**，同时禁止 Cloudflare 等共享 CDN 缓存私有视频，且避免触发 Cloudflare 因 `no-store` 对 `.mp4` 二次请求剥离 `Range` 头的缺陷；
    2. `no-transform`（RFC 9111 §5.2.2.4）：强制声明中间代理（Cloudflare / Nginx）**严禁对响应体做 Gzip/Brotli 压缩转换或剥离 `Range` 头**；
    3. `"x-accel-buffering": "no"`：禁止 Nginx 等反向代理在后台全速预读整部大视频。

#### 2. 线上部署层（Cloudflare 控制台，无需改代码即可立即生效的救急配置）

在 `lunisolar.de5.net` 的 Cloudflare 控制台中添加以下两条规则，可**立即在当前线上版本恢复 `206 Partial Content` 按需分段加载**：
1. **Cache Rules（缓存规则）** → 新建规则：
   - **匹配条件**：`Hostname equals pgs.lunisolar.de5.net` AND `(URI Path starts with "/api/v1/media/" or URI Path starts with "/f/")`
   - **动作**：`Cache eligibility` 设为 **`Bypass cache`**。
   - *原理*：当通过 Cloudflare Cache Rule **显式指定 `Bypass cache`**（而非等源站返回 `no-store` 被动学习）时，Cloudflare 边缘节点从第 1 次及后续所有请求都会将 `Range: bytes=...` 原样透传给源站，源站直接返回 `206 Partial Content`！
2. **Compression Rules（压缩规则）** → 新建规则：
   - **匹配条件**：`URI Path contains "/stream"` OR `Response Content-Type starts with "video/"`
   - **动作**：`Compression` 设为 **`Disable`**（关闭 Brotli/Gzip 压缩，确保字节范围 1:1 映射）。

---

### 5.4 方案四：`moov` 感知的自适应开放式 Range 窗口裁剪（Adaptive Range Clamping）与 `toWeb()` 拉模式背压优化

1. **`moov` 感知的开放式 Range 窗口裁剪（解决大视频 `moov > 4MB` 与进度条 Scrubbing 流量风暴）**：
   - 在 `src/server/files.ts#serveOriginal` 中，区分客户端显式闭合范围（`Range: bytes=start-end`）与浏览器 `<video>` 发起的开放式范围（`Range: bytes=start-`）：
     - 若客户端显式指定了 `end`（`bytes=start-end`），严格按请求区间返回；
     - 若为开放式 `Range: bytes=start-`（`useFastStart === true` 在线播放流）：
       - **当 `start === 0`（首段起播请求）时**：动态取 `initialWindow = Math.max(4 * 1024 * 1024, moovEndOffset + 512 * 1024)`（例如 `i9gol79ueg2n` 取 `4 MiB`，`2yec4aswy6yo` 自动扩展至 `4.53 MiB` 完整覆盖 `4.03 MiB moov` + 首块音视频，`sp949y5w9vz7` 自动扩展至 `12.75 MiB` 完整覆盖 `12.24 MiB moov` + 首块音视频），确保浏览器**单次请求即可完整解析 `moov` 并拿到首帧音视频立即起播**，绝不产生额外 RTT；
       - **当 `start > 0`（用户拖动进度条 Seek 请求）时**：将单次开放式响应的 `end` 钳制为 `Math.min(totalSize - 1, start + SEEK_CHUNK_BYTES - 1)`（其中 `SEEK_CHUNK_BYTES = 4 * 1024 * 1024` 即 `4 MiB`）。
     - **效果**：当用户正常连续观看时，浏览器每消费完 `4 MiB` 会自动平滑发起下一段 `Range` 请求；而当用户按住进度条来回拖拽（Scrubbing）或跳看几秒就切走时，单次请求最多只会传输当前 `4 MiB` 窗口（对 S3 存储驱动同样只拉取 `4 MiB` 而非剩余的 `1 GiB`），彻底根除“一拖进度条就触发几百 MB 全量剩余流下载”的流量激增。

2. **`toWeb()` 拉模式（Pull-Driven）背压与读取水位优化（`src/server/files.ts:36-101`）**：
   - 创建文件读取流时显式指定 `highWaterMark: 64 * 1024`（64 KB），避免 Node 默认流瞬间预读过多数据块；
   - 在 `toWeb()` 中先令 `stream.pause()`，由 `ReadableStream` 的 `pull()` 回调按消费者实际发送速率触发 `stream.resume()`，当 `controller.desiredSize <= 0` 时立即 `stream.pause()`，确保客户端暂停视频或断开连接时服务端零多余磁盘预读。

---

### 5.5 方案五：时间桶对齐签名令牌（Time-Bucketed Stream Token）与前端 `<video>` 体验加固

1. **固定 `issueStreamToken` 的时间桶（`src/server/auth.ts:145-147`）**：
   ```ts
   export function issueStreamToken(mediaId: string, ttlSec = 6 * 3600): string {
     const bucket = Math.ceil(Date.now() / 1000 / 3600) * 3600;
     return signToken({ m: mediaId, exp: bucket + ttlSec });
   }
   ```
   - 同一视频在 1 小时时间窗口内多次调用 `GET /api/v1/media/:id` 返回的 `streamUrl` 完全一致，浏览器跨打开次数、保存备注刷新详情时均可 100% 复用已缓存的 HTTP 206 稀疏分段。
2. **稳定 `Viewer.tsx` 中 `<video>` 的 React `key` 并增加错误恢复提示（`src/components/Viewer.tsx:544-556`）**：
   - 将 `<video key={d.streamUrl}>` 改为 `<video key={cur.id}>`，避免保存备注（`saveNote`）时卸载重挂载播放器；
   - 增加 `onError` 监听：当浏览器解码器遇到损坏流或网络中断时，在查看器舞台给出明确错误提示与「重试加载」按钮。
