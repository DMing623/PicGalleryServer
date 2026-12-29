# PicGalleryServer — 工程说明(面向维护者)

> 读者:第一次接触本项目的专业程序员。读完本文件应当能 **不遍历代码** 就定位到要改的文件、知道对外暴露了哪些接口、各模块的黑盒契约是什么。
> 约定:凡是"改 X 去哪个文件"的问题,先查 §3(目录职责)和 §12(常见改动速查)。
> **当前版本**:见根目录 `VERSION` 文件(唯一来源,文档不写死版本号)。每次版本变化或代码改动时,必须按 §0 同步跟进本文件,并执行 `node scripts/check-config.mjs` 与 `node scripts/check-docs.mjs` 校验;发现与代码不符时**以代码为准**并回改文档。
> 配套文件:`scripts/TESTING.md`(测试与基准套件说明)、`README.md`(面向使用者的功能与部署说明)。

---

## 0. 文档维护约定

> **维护提示**:每次版本变化或代码改动都必须同步跟进 `project.md`(不在此记录历史改动流水),提交前运行下方自动化脚本确保文档与代码一致。

**事实以谁为准**(文档与它们冲突时,改文档):

| 事实 | 唯一来源 |
|---|---|
| 环境变量及默认值、取值范围 | `src/server/config.ts`(`.env.example` 是模板,`docker-compose.yml` 显式映射并兼容旧 `PGS_*` 变量) |
| REST 路由、所需权限 | `src/server/api/*.ts` 里的 `route(method, path, access, handler)` |
| 表结构 | `src/db/schema.ts` + `src/db/bootstrap.ts`(PG 与 SQLite 两处 DDL 必须同步) |
| 版本号 | 根目录 `VERSION` 文件(单行 `x.y.z`)。`config.version` 与 `cli/pgs.mjs` 运行时读取它;`package.json` / `package-lock.json` 不写 version,`docker-compose.yml` 镜像恒为 `:latest`,`.env.example` 无 `PGS_TAG`;镜像流水线只在 `VERSION` 变化时构建(见 §3 `docker-publish.yml`) |
| 文件清单 | `find src cli scripts .github -type f` |
| 代码里的 `issue §x.y` 注释 | 指向一份已删除的早期审查清单,仅作历史标记,不要据此去找文档 |

**改了什么 → 同步哪一节**:

| 代码变更 | 必须同步 |
|---|---|
| 新增/删除源文件或脚本 | §3 目录树 |
| 新增/改动环境变量或硬编码阈值 | §10(含"硬编码常量"表)、`.env.example`、`docker-compose.yml`、必要时 README |
| 新增/改动路由、权限 | §8、§4.5、`cli/pgs.mjs`、`scripts/test-*.mjs` |
| 改表结构 | §5、`schema.ts` + `bootstrap.ts`(PG 与 SQLite 双分支) |
| 改队列 / 准入预算 / 内存相关逻辑 | §6.11、§7.2、§14、§16(并重跑 `scripts/bench/*` 验证) |
| 改 HD(高清预览)流程 | §6.14、§7.6、§8.11 |
| 版本号变更(仅 release) | 只改 `VERSION` 一个文件(+ 提交后 GitHub Actions 自动构建并推送镜像);其余文件均用占位,不再同步 |

**自动化核对命令**(在仓库根目录执行,CI 同样强制执行):

```bash
node scripts/check-config.mjs    # 环境变量 ↔ compose 映射 ↔ .env.example ↔ schema/bootstrap ↔ 版本号
node scripts/check-docs.mjs      # 路由清单 ↔ §8、环境变量 ↔ §10、文件清单 ↔ §3、版本号与文档路径引用
```

## 1. 项目概述

自托管图片 / 视频相册服务。核心能力:

- 相册分类(树形嵌套);三类相册:**受管相册**(文件存放在 `DATA_DIR`)、**挂载相册**(把 VPS 上任意绝对路径目录就地索引,子目录自动成为嵌套子相册)与 **WebDAV 相册**(在「相册管理」里「☁ 挂载 WebDAV」:填地址/用户名/密码并验证连接后点选远端目录,就地索引远端文件,子目录自动成为嵌套子相册;原文件始终留在 WebDAV 服务器上)。
- 缩略图 / 预览图自动生成(并发可控),详尽元数据提取(EXIF/XMP/IPTC/ICC、PNG 文本块与 WebP EXIF 块、Stable Diffusion / NovelAI / ComfyUI / InvokeAI 生成参数、视频流信息),缺失字段展示 `N/A`。
- 原文件保护:游客只能看到管理员"公开"的相册;文件链接默认只返回预览图;原图/原视频必须带下载密钥(或具备 `original` 权限的登录用户)。
- 全局搜索 / 相册内搜索(范围严格限定在当前相册**自身**;子相册的文件只在子相册里出现,父相册不重复展示)。
- 删除可反悔:删除时默认只把文件"排除"出本项目(源文件保留,进入**删除黑名单**,扫描不再入库),只有显式勾选"同时删除源文件"才物理删除;黑名单可在设置页解除或彻底删除。
- **高清预览(HD)**:查看器放大时按需生成 1280~3840 宽的 WebP(默认上限 2560),**服务端把文字水印合成进像素**,短期令牌 + 独立限流 + 异常批量访问封禁,与原图下载完全分离(§7.6)。
- **相册备注(v1.6.12)**:相册详情头部面板底部有折叠的「备注」(默认收起,点开可看全文 / 复制,有 `album.manage` 的账户带「编辑」);存于 `pgs_albums.description`。与文件备注不同,它只在完整详情头部出现,不进滚动后弹出的路径栏。
- 备注(只存数据库,不写入原文件)。**备注是公开属性**:能看到该文件的人(相册公开时包括游客)都能读,只有具备 `media.edit` 的账户能改。
- 多用户、**六级称号 + 管理员可逐项配置的权限矩阵**(§4.5);完整 REST API + 零依赖 CLI;`.env` 配置端口、管理员、并发等私密/运行参数。
- 毛玻璃 UI,主题 / 启动页 / 站点图标均可在设置中调整(默认 Claude 经典配色)。
- **Prompt 记录**(设置 → 其他):手动记录生图提示词,一条一个 `.md`,支持标签 / 分支树 / 按标签与创建时间筛选 / 一键复制 / 带到生图工作台 / ZIP 导入导出;按账户隔离。

## 2. 技术栈与运行形态

| 层 | 选型 |
|---|---|
| 框架 | Next.js 16 App Router(Node runtime),TypeScript,Tailwind CSS 4 |
| 数据库 | **PostgreSQL 或 SQLite 二选一**(Drizzle ORM;`pg` 驱动 / Node 内置 `node:sqlite` + `sqlite-proxy`) |
| 图像 | `sharp@0.35`(libvips 8.18,缩放/转码/统计/水印合成;预编译版**没有** BMP 与 HEVC 解码器)、`exifr`(EXIF/XMP/IPTC/ICC)、`heic-convert`(HEIC→JPEG,libheif 的 wasm 版 + 纯 JS JPEG 编码)、`media/bmp.ts`(自写 BMP 解码,输出 RGBA 交给 sharp raw 输入)、`media/png.ts`(PNG 文本块 + 隐写)、`dejavu-fonts-ttf`(水印字体) |
| 视频 | 外部 `ffmpeg` / `ffprobe`(可选,通过 `FFMPEG_PATH` / `FFPROBE_PATH`) |
| 远端存储 | WebDAV(Node 内置 `fetch` 实现 PROPFIND/GET/PUT/MKCOL/DELETE,无第三方 SDK;`storage/webdav.ts`) |
| 上传解析 | `busboy` 流式 multipart(边收边写临时文件并计算 SHA-256) |
| 认证 | 自实现:scrypt 密码哈希 + HMAC 无状态令牌(Cookie / Bearer / Basic 三种携带方式) |

运行形态:单进程 Next 服务(`npm run build && npm start`,端口由 `PORT` 决定;`engines.node >= 22`,官方镜像基于 Node 24)。后台任务(缩略图队列、定时器)、图片解码/转码(sharp)、HD 水印合成**全部与 Web/API 请求在同一个 Node 进程里**,状态挂在 `globalThis`。数据库表在启动时自动幂等创建(`src/db/bootstrap.ts`),**无需手动迁移**。

**双数据库驱动(v1.4.0)**:`src/db/index.ts` 按 `DB_DRIVER` 选择驱动,业务代码完全一致。

| 模式 | 驱动 | 适用 |
|---|---|---|
| `postgres` | `pg` 连接池 + `drizzle/node-postgres` | 正式部署、多实例、图片量大 |
| `sqlite` | Node 内置 `node:sqlite`(`DatabaseSync`)+ `drizzle/sqlite-proxy` | 手机本地测试、图片数量不多的个人图库;单文件、零外部服务 |

- 表定义仍写在 `schema.ts`(pg-core),SQLite 模式由 sqlite 方言生成 SQL;时间戳存 ISO-8601 文本、布尔存 0/1(读回时还原为 `true/false`)、`jsonb` 存 TEXT。
- 原始 SQL 一律走 `rawQuery()`(`src/db/index.ts`),pg 与 sqlite 都返回 `{rows}`;SQL 里禁止使用 pg 专有语法(`::int`、`DISTINCT ON`、`to_char`、`now()`),统一改用 `CAST(... AS INTEGER)`、窗口函数、`substr`、参数传时间。
- SQLite 模式启动时注册 `now()` / `gen_random_uuid()` 兼容函数(drizzle 的 `defaultNow()` 会生成 `now()`)。
- 未设置 `DB_DRIVER` 时:有 `DATABASE_URL` 用 postgres,否则自动回落 sqlite。

### 2.1 进程内状态清单(为什么只能单实例)

下表是全部"重启即丢/多实例会不一致"的内存状态。新增此类状态时必须登记在这里。

| 状态 | 位置 | 内容 | 重启/多实例后果 |
|---|---|---|---|
| `__pgsQueue2` | `server/queue.ts` | 单点准入调度器 `Scheduler`(`admission.ts`:类别分池 + 软内存预算 + 老化 + HD 队列)、探测中集合、重试计数与退避定时器 `retryTimers`、`dirty` 集合、统计与已注册 `limiter` | 重启后 `ensureReady()` 先清 `tmp/`、识别崩溃中断记录(`processing_started_ms`),再把其余 `status='pending'`(最多 20000 条)重新入队;多实例会重复处理 |
| `__pgsImagegen` | `server/imagegen/tasks.ts` | 生图任务列表(落盘 `DATA_DIR/imagegen/tasks.json`)、各任务的 AbortController、全局并发计数 | 重启后历史任务从文件恢复,未完成的标记「已中断」可手动重试;多实例会互相覆盖记录 |
| `__pgsMetrics` | `server/metrics.ts` | 1 秒采样器:最近 10 分钟峰值 RSS/anon 滑动窗口、事件循环延迟直方图、动态内存压力状态(`pressure.ts`) | 重启即清零 |
| `__pgsHd` | `server/hd/cache.ts` | HD 基图与游客水印成品缓存索引(含 LRU 时间)、失效代数 `gen`、统计 | 首次访问时重扫缓存目录重建;多实例会各自淘汰、容量记账不一致 |
| `__pgsVideoCache` | `server/media/faststart.ts` | 视频 Fast Start 派生缓存索引(`cache/video/`)、失效代数 `gen`、已知原生 Fast Start 集合 `native`、需 moov 规范化的集合 `patched`(含修补后 moov 缓冲,总量 ≤64MB,LRU 丢弃后按需重建)、在途任务 `inflight`、重试状态表 `tasks`、统计 | 首次访问时重扫目录重建;多实例会各自淘汰或重复封装 |
| `__pgsVideoCompat` | `server/media/compat.ts` | 兼容播放派生缓存索引、进行中/排队任务 `jobs`(含 ffmpeg 子进程句柄与进度)、失败退避表 `failed`、统计 | 重启后索引按目录重扫重建;进行中的转码随进程丢失(临时文件下次启动清理),需客户端重新触发;多实例会重复转码 |
| `__pgsFrames` | `server/media/frame.ts` | 视频截图任务表 `jobs`(token → 所属用户、`tmp/frame-<token>.png` 路径、ffmpeg 子进程句柄、阶段 running/ready、30 分钟过期定时器)与取消墓碑 `tombs`(取消请求先于任务登记到达时使用) | 重启后任务丢失(`tmp/` 启动时全清);多实例会找不到彼此的 token |
| `__pgsPlayback` | `server/media/playback.ts` | stream 请求总数、媒体元素请求数、缺 Range 次数与最近时间、告警限频时间戳 | 重启清零;仅观测,不影响响应 |
| `__pgsOrigJobs` / `__pgsOrigBusy` / `__pgsOrigInfo` / `__pgsOrigTouch` | `server/hd/original.ts`、`server/hd/origcache.ts` | 原图原画切片任务表(key=`<id>.<ver>`,running/failed,失败保留 10 分钟)、生成中的目录集合(清理时跳过)、`info.json` 内存副本、LRU 触碰节流表 | 重启后任务丢失(未完成的 `.tmp-*` 目录 30 分钟后被清);已完成的金字塔仍在磁盘上有效;多实例会重复切片 |
| `__pgsGuard` | `server/hd/guard.ts` | HD 限流窗口、批量访问检测、封禁表、最近 300 条安全事件 | 重启即清零(封禁解除);`logs/security.log` 落盘保留 |
| `__pgsPerms` | `server/permissions.ts` | 权限矩阵(功能 → 称号集合)与按称号反查的 Set | 启动时从 `pgs_settings.permissions` 加载;重启后从库恢复。多实例时一个实例保存后其它实例不会刷新(需重启) |
| `__pgsRate` | `server/rate.ts` | 匿名搜索 / 无效密钥限流计数 | 清零 |
| `__pgsSimilar` | `server/similar/index.ts` | 内存指纹索引 `idx`(≤预算:内存上限的 3%,8~96MB,每图 24 字节)、排名缓存 `rank`(≤40 条,90 秒)、图片/已建指纹计数缓存、后台索引器定时器与自适应批量 `ix`、代数 `gen` | 重启后清空;指纹本身在表 `pgs_media_phash`,首次「找相似」时按需重建内存索引;多实例各自建索引、各自跑索引器(重复计算同一批图片,结果一致) |
| `__pgsJobs` | `server/archive/jobs.ts` | 任务实时进度 `live`(每 2 秒节流落库)、中止句柄 `aborts`、串行泳道 `lanes`(extract / pack / fetch 各一条) | 重启后进度以数据库为准;`maintenance.ts#recoverJobs` 把 queued/running 的解压(压缩包仍在)与打包重新入队;多实例会重复执行 |
| `__pgsScan` / `__pgsScanLocks` | `server/albums.ts` | 扫描状态、同目录并发扫描锁 | 状态丢失;多实例可同时扫同一目录 |
| `__pgsReady` | `server/ready.ts` | 初始化 Promise | — |
| `__pgsDb` / `__pgsPool` / `__pgsSqlite` | `db/index.ts`、`db/bootstrap.ts` | drizzle 实例、pg 连接池、SQLite 句柄 | — |
| 模块级 Map/Set | `albums.ts`(树缓存、统计缓存、`moveLocks`)、`blocklist.ts`(外部键缓存)、`auth.ts`(Basic/用户缓存、登录失败计数)、`media/ingest.ts`(`withHashLock`)、`media/derive.ts`(`localHints`、`heicGate`、`heicHdGate`、`videoGate`)、`hd/service.ts`(`inflight`、`gate`)、`hd/watermark.ts`(`layerCache`) | 见各节 | 全部随进程丢失 |

## 3. 目录与文件职责

```
.
├─ project.md / README.md             本文件(面向开发者) / 用户说明(功能与部署)
├─ VERSION                            版本号唯一来源(单行 x.y.z);只有 release 才改,改它并推送 main 才会触发镜像构建
├─ LICENSE                            MIT 许可证
├─ .env.example                       完整环境变量模板(含 PGS_* 兼容变量);运行时读 .env
├─ Dockerfile docker-compose.yml      容器化:node:24-bookworm-slim + ffmpeg/tini/jemalloc/tzdata;
│                                     ENV: HOME=/home/node XDG_CACHE_HOME=/tmp/.cache UV_THREADPOOL_SIZE=12 MALLOC_ARENA_MAX=2 TZ=Asia/Shanghai;
│                                     入口脚本 pgs-entrypoint 加载 jemalloc、修正旧数据属主后 setpriv 降权到 uid 1000 并重新进入脚本校验 HOME/XDG_CACHE_HOME/fontconfig 可写(亦兼容平台以 --user 非 root 直接启动)
├─ next.config.ts                     serverExternalPackages(sharp/exifr/heic-convert/busboy/@zip.js) + 全局安全头 + HD 响应禁缓存头 + allowedDevOrigins
├─ drizzle.config.json                drizzle-kit 配置(仅开发期 push/export)
├─ eslint.config.mjs  tsconfig.json  postcss.config.mjs
├─ .github/workflows/
│    ci.yml                           check-config + check-docs + test-unit + typecheck + lint + build(Node 22)
│    test.yml                         PostgreSQL 15 服务容器 + SQLite 全链路(scripts/test-matrix.mjs,Node 24)
│    perf.yml                         手动/每周性能与内存回归基准(scripts/bench/* --quick --assert)
│    docker-publish.yml               多架构镜像构建推送 GHCR;仅在 main 上 `VERSION` 文件变化(或手动 workflow_dispatch)时运行,标签 latest / x.y.z / x.y
│    cleanup-image-versions.yml       清理旧镜像版本(调用 scripts/cleanup-image-versions.py)
├─ public/                            robots.txt(Disallow: /)、sw.js(Service Worker,仅缓存静态外壳,绝不缓存 /api/ 与 /f/)、offline.html
├─ cli/pgs.mjs                        命令行管理工具(零依赖,util.parseArgs,调用 REST API)
├─ scripts/                           测试、一致性校验与基准套件(详见 scripts/TESTING.md 与 scripts/bench/README.md):
│    fetch-samples.mjs  lib/harness.mjs  test-e2e.mjs  test-archive.mjs  test-cli.mjs  test-hd.mjs  test-media.mjs  test-matrix.mjs
│    test-unit.mjs  unit/admission.test.mjs  unit/cgroup.test.mjs  unit/estimate.test.mjs  unit/headers.test.mjs  unit/ip-guard.test.mjs  unit/sniff.test.mjs  unit/markdown.test.mjs  unit/webp.test.mjs  unit/webpmeta.test.mjs  unit/anim.test.mjs  unit/mp4.test.mjs  unit/moovpatch.test.mjs  unit/playback-plan.test.mjs  unit/tzday.test.mjs  unit/gate.test.mjs  unit/async-cache.test.mjs  unit/album-totals.test.mjs  unit/secret.test.mjs
│    test-imagegen.mjs(生图端到端,自带 mock 接口)  unit/imagegen.test.mjs
│    unit/prompts.test.mjs(Prompt 记录:md / XML 往返、分支树筛选、导入合并)
│    unit/gallery-window.test.mjs(图库数据窗口:淘汰头/尾页后版面逐像素一致、视口保护、页账目、5000 张连续浏览上限、静默刷新尾部对账)  unit/perf-boot.test.mjs(网络慢判定规则与内联脚本一致)  unit/phash.test.mjs(pHash:分块前缀兼容、变体距离、块数选择)
│    test-similar.mjs(找相似端到端:上传合成图与变体 → 索引 → 排名 / 分页 / 可见性 / 错误码)
│    webdav-instabox.sh(在 InstaBox 上用 hacdias/webdav 部署测试 WebDAV 并发布公网地址)  webdav-samples.mjs(生成示例图片)  test-webdav.mjs(WebDAV 挂载端到端,自带最小 WebDAV 服务)  test-webdav-live.mjs(真机 WebDAV 冒烟:http/https、视频 Range、容量拆分、拉黑)
│    check-config.mjs  check-docs.mjs  check-range.mjs  test-docker.sh  test-compose.sh  bench-docker.sh  instabox-test.sh
│    bench/generate-images.mjs  bench/bench-memory.mjs  bench/bench-hd.mjs  bench/bench-queue.mjs  bench/bench-scan.mjs  bench/bench-ui.mjs  bench/lib.mjs  bench/README.md
│    bench/baseline-synthetic-quick.json  bench/baseline-hd-synthetic-quick.json  bench/baseline-queue-synthetic-quick.json
│    cleanup-image-versions.py  TESTING.md
├─ data/                              运行时数据目录(DATA_DIR,默认 ./data,git 忽略)
│   ├─ albums/<albumCode>/            受管相册(local 存储)的原文件(嵌套受管子相册对应嵌套子目录);albums/_inbox/ 为未归类收件箱
│   ├─ derived/<id前2位>/<id>.thumb.webp|.preview.webp   永久派生图
│   ├─ cache/hd/<id前2位>/<id>.<ver12>.<宽>.webp          HD 无水印基图缓存(LRU+TTL,可随时删除)
│   ├─ cache/hd/<id前2位>/<id>.<ver12>.<宽>.<wmFp8>.webp     游客水印成品缓存(与基图同目录,以 `.<wmFp8>` 后缀区分)(与基图共享容量上限与失效代数)
│   ├─ cache/orig/<id前2位>/<id>.<ver12>/{info.json,p_files/<层级>/<列>_<行>.jpeg|png}   原图原画切片金字塔(仅 admin 的原图预览使用;DeepZoom 512px;硬编码 8GB / 3 天 LRU+TTL,可随时删除)
│   ├─ cache/video/<id前2位>/<id>.<ver12>.faststart.mp4   MP4 Fast Start 无损重封装派生缓存(moov 前置,LRU+TTL 管理)
│   ├─ cache/video/<id前2位>/<id>.<ver12>.compat-remux|h264.mp4   兼容播放派生缓存(无损转封装 / H.264 转码;与 Fast Start 缓存各自计容,按最近访问 LRU+TTL)
│   ├─ cache/fontconfig/              Fontconfig 字体索引缓存(供 Pango/librsvg 水印与图标渲染使用,避免非 root 容器无缓存写权限)
│   ├─ branding/icon                  自定义站点图标
│   ├─ prompts/<用户id>/<提示词id>.md                      Prompt 记录(用户数据,备份时要一并带上)
│   ├─ logs/security.log(.1)          HD 安全事件(JSON Lines,>5MB 轮转一次)
│   ├─ tmp/                           上传/导入/私有副本/BMP 转换/视频抽帧临时文件(启动时全清,之后每小时清 6h 前遗留)
│   ├─ jobs/<jobId>/                  压缩包上传会话:data.part(预分配稀疏文件,分片按偏移写入)+ ok/<序号> 完成标记 → 到齐后改名 archive.zip;**启动时不清理**,24 小时未续传由清扫器删除;解压全部成功后删除
│   ├─ shares/<jobId>.zip             打包分享产物(stored ZIP,只打包不压缩),按过期时间自动清除(`.part` 为打包中的临时文件)
│   ├─ secret.key                     自动生成的会话签名密钥(0600)
│   └─ pgs.sqlite                     SQLite 模式的数据文件(DB_DRIVER=sqlite)
└─ src/
   ├─ instrumentation.ts              服务启动钩子:nodejs 运行时触发 ensureReady()
   ├─ db/
   │   ├─ index.ts                    双驱动:pg Pool + drizzle/node-postgres,或 node:sqlite + drizzle/sqlite-proxy;导出 db、pool、dbKind、rawQuery、nullSafeEq、pingDb、closeDb(本文件直接读 DATABASE_URL,是 config.ts 之外唯一读 env 的业务文件)
   │   ├─ schema.ts                   表结构定义(14 张表,见 §5)
   │   └─ bootstrap.ts                幂等建表与老库升级 DDL(pg 带 advisory lock 7351001;sqlite/pg 两套)。改 schema 必须同步改这里
   ├─ lib/                            前后端共用的纯函数(无 IO)
   │   ├─ theme.ts                    主题预设 PRESETS、themeCss()、DEFAULT_THEME
   │   ├─ modal-lock.ts               **浮层统一入口(所有弹窗 / 查看器必须走这里,禁止再直接改 `body.style.overflow`)**:`useBodyLock(active?)`(body 滚动锁引用计数 + 浮层栈,返回 `isTop()`;Viewer、简单弹窗用)、`useModalLock(overlay)`(在前者基础上加蒙版 touchmove/wheel 非被动守卫杜绝滚动穿透、Tab 焦点陷阱与关闭后焦点还原;`DialogProvider.Modal`、`Favorites.Sheet`(分享框等)、`NoteModal`、studio `Modal`、`SimilarDialog` 用)与 `STOP_BUBBLE`(拦截 Portal 事件冒泡到背后页面)。浮层栈让 Viewer 在上层有确认框 / 分享框 / 备注框 / 相似图弹窗时不响应 Esc / 方向键 / `i`
   │   ├─ site-sig.ts                 站点名 + 图标版本的短签名 `siteSig` / `manifestHref`:由 AppProvider 在站点名/图标变化后拼到 `<link rel=manifest>` 的 href 上,强制浏览器立即重新拉取 PWA 清单(首屏 `<link>` 由 `app/manifest.ts` 文件约定自动注入,不带签名,靠 no-cache 头保持新鲜)
   │   ├─ api.ts                      浏览器 fetch 封装:api<T>() 自动解包信封,错误抛 ApiErr(带 status/code/details)(含 status/code/message 与后端 error.details)
   │   ├─ jobs.ts                     后台任务前端类型 JobDto、过期可选项、copyText
   │   ├─ zipscan.ts                  浏览器端读取 ZIP 中央目录(上传前提示嵌套文件夹)
   │   ├─ perf-boot.ts                网络慢判定 `isSlowConn / isConstrainedConn`(与内联脚本 `P.slow` 同一规则:effectiveType ≤ 3g / 下行 ≤ 0.7Mbps / RTT ≥ 270ms,改一处必须改两处,有 `unit/perf-boot.test.mjs`)与设备性能分级的**首屏内联脚本** `PERF_BOOT_SCRIPT`(服务端安全、无 React 依赖,根布局内联到 <head>):首屏前给 <html> 写 `data-perf="lite|full"` / `data-perf-why` / `data-splash-seen` / `data-hidden`,并暴露 `window.__pgsPerf`;判定依据与偏好存储见文件头注释
   │   ├─ perf-tier.ts                省电档的客户端 API:`isLite()`、`getPerfPref/setPerfPref`(localStorage `pgs-perf`=auto/lite/full)、`usePerfTier()`、`startFrameProbe()`(启动 6 秒实测长任务阻塞与帧间隔,明显卡顿则缓存 7 天自动省电)
   │   ├─ perf.ts                     滚动流畅度工具:`visibleInterval/clearVisibleInterval`(页面不可见时停表、切回可见自动补跑一次、省电档周期×2的后台轮询定时器;回调返回 Promise 时等它结束(≤30s)再排下一轮,慢接口不会并发重叠)、installScrollWatcher(滚动中给 <html> 置 data-scrolling)、deferWhileScrolling(轮询回调滚动中不执行、结束后补跑;透传回调返回值)、keepStable(数据未变保持引用;默认递归结构比较不做 JSON 序列化,热点列表可传显式比较函数如 Gallery 的 `sameMediaRow`)
   │   ├─ favstore.ts                 收藏状态的前端共享仓库(模块级 Map + `useSyncExternalStore`):瓦片/查看器的「♥」读同一份状态,乐观更新失败回滚;`toggleFav / unfav / seedFavs`;事件 `pgs:favchanged / pgs:favpick / pgs:favtoast`
   │   ├─ gallery-window.ts           图库长列表「数据窗口」纯逻辑(前后端无关,有单测):live 条目上限 `liveCap`(按设备档位 400~1280)、被淘汰页只留 `PageMeta{cursor,n}` + 每项一个宽高比、`layoutAll`(头 / live / 尾统一排版,版面与全量在内存时逐像素一致)、`evictHead/evictTail`(按整页淘汰,避开视口与查看器)、`segmentsOf`、`dropFromPages`
   │   ├─ phash.ts                    感知哈希纯函数:32×32 灰度 DCT、zigzag 去直流、**每 64 位一个频带块各自中位数二值化**(前缀可比较:64/128/256 位互相按公共前缀比距离)、`hamming`、`maxRatio(bits)`、`pickBlocks(图片数, 内存上限)`
   │   ├─ tzday.ts                    按 IANA 时区做「日历日」换算的纯函数(前后端共用):`dayRangeIso`(YYYY-MM-DD 闭区间→UTC ISO 区间)、`zonedDayStartMs`、`ymdOfInstant`;时间线以站点时区的整天为最小单位
   │   ├─ gate-games.ts               入口小游戏纯逻辑(前后端共用,无 IO):2048 / 贪吃蛇 / 钓鱼的确定性规则、四档难度表 `gameParams`、种子随机数 `rngOf`、**服务端重放核验 `verifyGame(game, level, seed, log)`**(规则改动会让进行中的挑战失效)
   │   ├─ zodiac.ts                   黄道十二宫定义 `SIGNS`(名称/符号/主色/示意星点与连线)、暗号序列校验 `validSequence`(3~8 个 0~11);入口场景与设置页「入口」编辑器共用
   │   ├─ format.ts                   bytes/duration/dateTime/dayLabel 格式化
   │   ├─ playback-plan.ts            视频播放方案规划(纯函数,前后端共用):容器/编码/像素格式/音频 → 降级阶梯 direct→remux→h264 + canPlayType 探测串;chooseStartVariant / nextVariant / videoTrackUndecodable
   │   ├─ markdown.ts                 零依赖 Markdown 渲染(先整体 HTML 转义再替换,链接协议白名单;生成的 <a>/<img> 用占位符保护,避免 URL 中的 _ * 被强调规则改写)
   │   ├─ prompts.ts                  Prompt 记录纯逻辑(前后端共用):上限、标签清洗、筛选与分支树、.md / XML 格式、导入合并计划 `planImport`
   │   ├─ perms.ts                    称号 `Actor/Role`、功能 `Perm` 的静态定义:`ACTOR_DEFS`(称号简介)、`PERM_DEFS`(功能简介/详情/默认最低称号/是否允许游客/是否仅管理员)、`GROUP_DEFS`、`lockReason`、`defaultMatrix`;服务端与「权限管理」页共用
   │   └─ meta-labels.ts              元数据字段中文标签表(决定 UI 显示哪些字段)
   ├─ server/                         **全部服务端逻辑**(详见 §6)
   │   ├─ config.ts                   环境变量解析入口,导出 config、dirs 与 ensureWritableFontCache()(含 config.media.*、config.hd.*)
   │   ├─ cgroup.ts                   容器 cgroup v2/v1 内存读取(current/max/anon/inactiveFile)、工作集计算与可写 Fontconfig 缓存兜底 ensureWritableFontCache()
   │   ├─ admission.ts                单点准入控制 Scheduler:类别并发池(image/heic/video)+ 软内存预算 + 老化防饥饿 + 交互式 HD 优先 + 嵌套检测
   │   ├─ pressure.ts                 动态内存压力状态机(normal/elevated/high/critical,基于 anon/limit,带迟滞与永不死锁保证)
   │   ├─ metrics.ts                  1 秒采样器(10 分钟峰值 RSS/anon、eventLoopDelay 直方图、压力状态更新)与 collectMetrics()
   │   ├─ secret.ts                   SESSION_SECRET 解析:env → DATA_DIR/secret.key → 生产自动生成 → 开发期由管理员密码派生
   │   ├─ rate.ts                     通用内存限流(匿名搜索、无效密钥校验):hit / count / overLimit
   │   ├─ http.ts                     ApiError / E 工厂 / json / ok / fail / readJson(带体积上限) / str / intParam / boolParam
   │   ├─ router.ts                   迷你路由器:route(method, pattern, access, handler)、dispatch()、clientIp()
   │   ├─ auth.ts                     `can()/permsOf()`(按权限矩阵判定)、密码哈希、令牌(会话/播放/HD 共用 signToken)、请求鉴权、env 管理员同步、登录限流
   │   ├─ permissions.ts              权限矩阵运行时:内存常驻(`__pgsPerms`)+ 读写 `pgs_settings.permissions`;`permsFor/actorCan/currentMatrix/normalizeMatrix/savePermissions/resetPermissions/loadPermissions`
   │   ├─ settings.ts                 站点设置(单 JSON,key="site")读写与校验、publicSite()、isValidTimezone()
   │   ├─ ready.ts                    ensureReady():建表→建目录→同步管理员→清理 tmp/→崩溃回路识别与恢复队列→采样器与定时器
   │   ├─ album-totals.ts             按可见范围迭代汇总相册子树的媒体数和体积
   │   ├─ async-cache.ts              可失效的单值异步缓存(合并在途请求、按完成时间计算 TTL)
   │   ├─ albums.ts                   相册树缓存、可见性、统计、创建/挂载/改/删、目录扫描、文件搬迁(1100+ 行,最大的单文件)
   │   ├─ blocklist.ts                删除黑名单:写入/列出/解除(恢复记录+重生成派生图)/彻底删除
   │   ├─ favorites.ts                收藏夹(按用户隔离):分类增删改、收藏/改归类/取消、列表计数 `listFolders`、`favIdsOf`(给列表打 `fav` 标记)、媒体/用户删除时清理;列表查询在 `media/service.ts#listFavoriteMedia`
   │   ├─ gate.ts                     入口门禁:通行证 Cookie `pgs_gate`(HMAC、24h 可配、代数 epoch 可一键撤销)、`gateBlocks/hasGatePass/issuePass`、`isGateExempt` 豁免前缀、星座暗号 `checkSigil`(只比末尾、按 IP 限流静默失败)、小游戏挑战 `newChallenge/solveChallenge`(签名种子 + 一次性 nonce + 重放 + 最短墙钟时间)
   │   ├─ shares.ts                   在线分享:`createShare/listShares/updateShare/deleteShare`(必带有效期 5 分钟~365 天)、`openShare`(令牌→范围:相册+子孙相册 / 单文件)、`shareInfo/shareList/shareMediaDetail`(只读、无元数据与备注、面包屑不含上级)、`purgeExpiredShares`
   │   ├─ imagegen/                   生图工作台服务端(§6.17):
   │   │   ├─ config.ts               接口地址规范化与配置读写(pgs_settings key="imagegen",API Key 加密保存)
   │   │   ├─ client.ts               OpenAI 兼容客户端(node:http/https):models / images/generations / images/edits
   │   │   └─ tasks.ts                任务队列、并发、参考图处理与相册抽图、结果入库、任务落盘
   │   ├─ api/imagegen.ts             /imagegen/*(§8.16)
   │   ├─ prompts/                    Prompt 记录服务端(§6.18):store.ts(按账户读写 .md)、transfer.ts(ZIP 导出 / 导入)
   │   ├─ api/prompts.ts              /prompts*(§8.17)
   │   ├─ similar/index.ts            「找相似」服务(§6.19):指纹计算与存储、内存索引(粗筛 64 位前缀 → 完整哈希精排)、流式扫描降级、自适应后台索引器
   │   ├─ api/similar.ts              /media/:id/similar(§8.18)
   │   ├─ page-access.ts              服务端组件用 `pageAccess()`:按请求头判断游客是否被门禁挡住(`(app)/layout.tsx` 与根布局据此渲染入口页)
   │   ├─ keys.ts                     下载密钥:创建(upsert)/列表/删除/验证/过期清理
   │   ├─ notices.ts                  站点通知:列表/未读/发布/编辑/删除/已读
   │   ├─ files.ts                    serveMedia():thumb/preview/file/stream 的授权与输出(Range/ETag;无效密钥限流走 clientIp)
   │   ├─ queue.ts                    进程内任务队列:解码前轻量探测(probeLimiter)→ Scheduler 准入 → 重试 3 次指数退避(退避期间登记 `retryTimers`,`idle`/`idleIds` 视为未完成;媒体删除时 `cancelRetry`) + limiter()
   │   ├─ archive/                    压缩包上传解压与打包分享(§6.16):
   │   │   ├─ jobs.ts                 任务表读写、进程内实时进度 `__pgsJobs`、串行泳道 inLane、密码加密保存 sealSecret、全局横幅 addBanner、任务日志 logs/jobs.log、jobDto
   │   │   ├─ session.ts              压缩包分片上传会话:initArchive(指纹续传)/saveArchiveChunk/completeArchive/cancelUpload/sweepStaleUploads
   │   │   ├─ fetch.ts                直链后台下载(kind=fetch):createFetchJob(校验目标/上限/登记任务)/scheduleFetch/runFetch(泳道 fetch,任务内 2 路并发 downloadToTmp → ingestOne,进度/取消/横幅)/retryFetch(只重试失败链接)
   │   │   ├─ zipfetch.ts             压缩包直链下载(kind=extract,status=downloading):createZipFetchJob/scheduleZipFetch/runZipFetch(泳道 zipfetch,一次一个;downloadArchive → jobs/<id>/data.part → archive.zip → 转 queued 交给 extract;进度/速度、取消、失败清理、重启重下 recoverZipFetch)
   │   │   ├─ extract.ts              解压入库:zip.js 读目录 → 流式解到 tmp(边写边算 SHA-256)→ ingestOne;自动建子相册(受管/挂载)
   │   │   ├─ pack.ts                 打包分享:planPack(相册层级命名)/createPack/runPack/setShareExpiry/expireShare/deletePack/findShareByToken
   │   │   ├─ zipwrite.ts             自写 stored ZIP 写入器(单遍写、回填 CRC、自动 Zip64、可选 WinZip AES-256)
   │   │   └─ maintenance.ts          重启恢复未完成任务 + 每分钟清扫(过期分享、24h 残留、孤儿文件、陈旧记录)
   │   ├─ api/jobs.ts                 /jobs/* /shares/* /banners/* 路由(§8.12)
   │   ├─ api/gate.ts                 /gate/*  入口门禁(info/challenge/solve/sigil 对游客开放;config/revoke 需 settings,§8.14)
   │   ├─ api/shares.ts               /online-shares*(管理)与 /share/:token/*(凭令牌只读浏览,§8.15)
   │   ├─ storage/index.ts            存储驱动抽象:local / ext / webdav,materialize()
   │   ├─ storage/webdav.ts           WebDAV 客户端与驱动:连接登记(密码 AES-256-GCM 加密存 pgs_settings.webdav)、PROPFIND 解析、`browseDav`、`ensureDir`、`davDriver`、`resolveDavUrl`(验证连接前探测可用协议:填 http 时 2.5 秒无响应就并行再试 https、谁先成功用谁,避免公网 http 端口被丢包时空等 15 秒;填 https 失败**不会**回退 http(报错并提示显式填 http://);凭据只发往同源或「http→同主机 https」升级目标,https→http 降级与同主机换端口一律不带 `Authorization`)
   │   ├─ storage/derived-remote.ts   WebDAV 媒体的派生图(缩略图 / 预览图)可选存放到同一服务器的某个文件夹:`offloadDerived`(生成后上传并删本地)、`fetchRemoteDerived`(读取时带小型内存 LRU)、`removeRemoteDerived`、`migrateDerivedToRemote`(把已有本地派生图后台迁走)
   │   ├─ hd/                         高清预览(HD)子系统(§6.14)
   │   │   ├─ service.ts              令牌签发/校验 → 权限 → 游客水印成品缓存/基图缓存/按需转换(三路预算分流)→ 水印 → 输出
   │   │   ├─ cache.ts                无水印基图 + 游客水印成品磁盘缓存(LRU+TTL+版本号)、失效代数、统计
   │   │   ├─ original.ts             原图原画预览(仅 admin):模式判定(direct / tiles)、后台切片任务(串行 + 内存准入)、切片/转 PNG 输出、`requireOriginalView`
   │   │   ├─ origcache.ts            原图切片金字塔磁盘缓存(`cache/orig/`):info.json、LRU+TTL 清理、按图失效(`invalidateHd` 会顺带调用)
   │   │   ├─ watermark.ts            水印层生成(平铺旋转文字,raw 画布直裁 PNG)、合成、水印指纹、用户动态标识 U-XXXXXX
   │   │   └─ guard.ts                HD 专用限流 / 批量访问检测 / 封禁 / 安全日志
   │   ├─ media/
   │   │   ├─ types.ts                扩展名→kind/mime、isHeic、safeName、randomId
   │   │   ├─ upload.ts               parseUpload():busboy 流式 multipart → 临时文件 + sha256
   │   │   ├─ chunks.ts               大文件分片上传(应对 Cloudflare 橙/黄云单请求 100MB 限制):initChunked / saveChunk / chunkStatus / assembleChunks / abortChunked,会话落盘 `tmp/chunks-<id>/`
   │   │   ├─ ip-guard.ts             SSRF 用 IP 分类纯函数 `isPrivateAddress`(IPv4 BlockList + IPv6 展开/内嵌 IPv4 还原;无法解析 = 拒绝),有 `scripts/unit/ip-guard.test.mjs`
│   │   ├─ sniff.ts                文件头魔数嗅探纯函数 `sniffExt(head, loose)`(jpg/png/gif/webp/tif/mp4/mov/heic/avif/3gp/webm/mkv/avi/flv/wmv/mpg/ts/bmp),有 `scripts/unit/sniff.test.mjs`
│   │   ├─ fetch-url.ts            直链上传:SSRF 校验(IPv6 规范化,还原 ::ffff:/NAT64/6to4 内嵌 IPv4,保留网段 BlockList)、解析后**固定 IP 直连**(防 DNS 重绑定)、重定向、体积/超时限制;浏览器式请求头(UA + 同源 Referer,403 等被拒时换 Range 方案重试同一跳);**无扩展名 / octet-stream 直链靠文件头嗅探补全扩展名**
   │   │   ├─ ingest.ts               resolveTarget()、ingestOne()(含 withHashLock)、collectFiles()/copyToTmp()
   │   │   ├─ probe.ts                解码前轻量文件头探测 probeMedia()/metaForRow()(JPEG 段链/PNG IHDR/TIFF IFD 精确探测 + 256KB 头/BMP 26B 头/HEIC ispe box/WebP RIFF 块跳转,不下载远程文件)
   │   │   ├─ headers.ts              大图友好的文件头探测纯函数:jpegInfo(沿段链跳转到 SOF,不受 256KB 限制)/pngInfo(IHDR 隔行位)/tiffInfo(经典 TIFF IFD:条带/瓦片大小)/rasterInfoFile;判定 `streamSafe`(逐行流式解码)。有 `scripts/unit/headers.test.mjs`
   │   │   ├─ estimate.ts             像素×格式布局加权内存估算 estimateMemory()(含动态 WebP / GIF / APNG 多帧加权、streamSafe 流式大图低内存通道 `LARGE_STREAM_COEFS`)、[LIMIT]/[INTERRUPTED] 非损坏错误前缀与 [LIMIT] 文案
   │   │   ├─ limits.ts               像素 / 内存「有效上限」与手动强制重试登记:pixelCapMp()、hardLimitMB()、physicalCeilingMB()、markForce()/isForced()/clearForce()(内存态,6h TTL)、inputOptions()
   │   │   ├─ derive.ts               processMedia():派生图(.toFile 原子写)+ 元数据入库 + MP4 Fast Start 预热;derivedPath/removeDerived/heicToJpeg/bmpInput
   │   │   ├─ bmp.ts                  BMP 内置解码器(无 ffmpeg 时作为 bmpInput 回退)
   │   │   ├─ webp.ts                 RIFF/WEBP 容器与 VP8X/ANIM/ANMF 动画块解析:区分静态与动态 WebP、提取帧数/帧延迟/循环次数/透明通道、截断动图首帧抢救(salvageWebpFirstFrame)
   │   │   ├─ gif.ts                  GIF 块结构流式扫描(1MB 滑动窗口,fd 读取不 mmap):帧数 / 每帧延迟(≤10ms 规整为 100ms)/ 总播放次数 / 尺寸,截断文件按已完整帧处理;probe.ts 估算与 HD `convert` 共用,有 `scripts/unit/anim.test.mjs`
   │   │   ├─ apng.ts                 APNG 解析与逐帧合成:acTL/fcTL/fdAT 块头跳转探测(静态 PNG 遇首个 IDAT 即停),`renderApngFrames` 把每帧重组为独立 PNG 交给 sharp 解码并按 dispose_op / blend_op 合成完整画面(libvips 的 PNG 加载器只读首帧,不支持 APNG 动画);有单元测试
   │   │   ├─ mp4.ts                  ISOBMFF/MP4 顶层 Box 随机读取检测(moov vs mdat 顺序)与 RFC 9110 HTTP Range / If-Range 解析
   │   │   ├─ playback.ts             视频播放链路自检:统计「浏览器 <video> 的 stream 请求缺 Range」(反代/CDN 吞 Range),供响应头 `x-pgs-range`、限频告警与 `/status.playback`
   │   │   ├─ moovpatch.ts            moov 原地无损规范化纯函数(ctts v1 负偏移 → v0 + edts/elst、移除 cslg/iods,输出与输入等长,可单测)
   │   │   ├─ faststart.ts            MP4 Fast Start 派生缓存(DATA_DIR/cache/video/):FFmpeg 无损重封装(-c copy -movflags +faststart)、并发合并、重试与回退;非标容器(Twitter-vork muxer)的 patched 模式
   │   │   ├─ compat.ts               视频兼容播放(浏览器解不了的视频:MKV/HEVC 10-bit/DivX/AC-3 等):后台 FFmpeg 无损 remux 或 H.264 转码为 MP4 派生缓存(cache/video/…compat-<kind>.mp4)、进度/状态查询、describePlayback() 生成详情里的 playback 方案
   │   │   ├─ frame.ts                视频截图(原画质无损 PNG 抽帧):extractFrame(前端传真实时间点 → ffmpeg 对原视频抽帧 → `tmp/frame-<token>.png` 暂存)/ saveFrame(选定相册后走 ingestOne 入库)/ cancelFrame(杀 ffmpeg + 清残留);文件名 `文件名_抽帧截图_时间点_截图时间.png`
   │   │   ├─ metadata.ts             extractImageMeta()、probeVideo()、grabVideoFrame()、buildSearchText()
   │   │   ├─ png.ts                  PNG 文本块读取、隐写(alpha LSB,≤16MP)提取(PNG 与带 alpha 的 WebP 共用 `readStealthInfo`)
   │   │   ├─ webpmeta.ts             WebP 元数据读取(exifr 不认 RIFF/WEBP):扫 EXIF/XMP/ICCP 块 → 迷你 TIFF IFD 读取 ImageDescription/Software/UserComment(`ASCII\0\0\0`+JSON,NovelAI)→ 整理成与 PNG 文本块同构的键值交给 `ai.ts#detectAi`;`webpAsJpeg` 合成最小 JPEG 外壳让 exifr 解析相机 EXIF/XMP/ICC;有 `scripts/unit/webpmeta.test.mjs`
   │   │   ├─ ai.ts                   AI 生成参数解析(A1111/NovelAI/ComfyUI/InvokeAI)
   │   │   ├─ corrupt.ts              疑似损坏文件汇总与自动清理(硬性排除 [LIMIT]/[INTERRUPTED],绝不误删超限或中断原图)
   │   │   └─ service.ts              listMedia()、mediaDetail()、updateMedia()、batchAction()、可见性判断、baseUrl/hostTrusted
   │   └─ api/                        路由注册模块(导入即注册)
   │       ├─ index.ts                汇总导入并导出 dispatch
   │       ├─ auth.ts                 /auth/*  /site  /branding/icon  /settings*
   │       ├─ permissions.ts          /permissions(权限矩阵读取/保存/恢复默认,仅 admin)
   │       ├─ albums.ts               /albums*  /fs/browse  /fs/roots
   │       ├─ media.ts                /media*  /media/:id/(thumb|preview|file|stream|stream.mp4)  /system/reprocess  /system/regenerate-derived  /media-timeline  /media-days
   │       ├─ hd.ts                   /media/:id/hd-token  /media/:id/hd  /security/events  /security/watermark
   │       ├─ blocklist.ts            /blocklist*  (删除黑名单)
   │       ├─ favorites.ts            /favorites/*  (收藏夹分类与收藏,§8.13)
   │       ├─ notices.ts              /notices*
   │       └─ admin.ts                /keys*  /users*  /health*  /status*
   ├─ app/
   │   ├─ layout.tsx                  根布局:注入主题 <style id="pgs-theme">、站点图标 metadata、免责声明启动脚本、Splash、AppProvider、Pwa
   │   ├─ globals.css                 CSS 变量兜底、毛玻璃(.glass)、按钮/输入样式、瀑布流(.masonry)、页面级常驻工具条(.subbar / .subbar-tabs)、设置页布局(.set-*)、启动页多轴 3D 星环与逐字流光动画、通知面板
   │   ├─ manifest.ts                 PWA 清单(站点名/图标/状态栏颜色跟随设置;theme_color 取页面背景色而非主色)
   │   ├─ pwa-icon/[name]/route.ts    PWA 图标 PNG(192/512/512-maskable/180,由站点图标按需渲染)
   │   ├─ (app)/layout.tsx            带 Shell 的页面分组
   │   ├─ (app)/page.tsx              首页:全局图库 + 全局搜索(?q=)
   │   ├─ (app)/albums/page.tsx       顶层相册列表
   │   ├─ (app)/albums/[code]/page.tsx  相册详情(子相册 + 图库 + 相册内搜索);code=_unsorted 为未归类
   │   ├─ (app)/settings/page.tsx     设置页
   │   ├─ (app)/studio/page.tsx       生图工作台路由占位(由 Shell 常驻渲染 studio/ImageStudio)
   │   ├─ (app)/prompts/page.tsx      Prompt 记录路由占位(由 Shell 常驻渲染 prompts/PromptLibrary)
   │   ├─ login/page.tsx              登录页
   │   ├─ v/page.tsx                  /v(缺令牌)→ 重定向主页
   │   ├─ v/[token]/page.tsx          在线分享页 /v/<token>:不经门禁、不含 Shell,渲染 `ShareView`
   │   ├─ v/[token]/[...rest]/page.tsx  令牌后多余路径 → 重定向主页
   │   ├─ f/[id]/route.ts             公开文件链接 /f/<id>[.ext][?key=][&dl=1]
   │   ├─ api/health/route.ts         平台健康检查(liveness;启动期致命配置错误如占位管理员密码时返回 503)
   │   └─ api/v1/[[...path]]/route.ts REST 入口:GET/POST/PUT/PATCH/DELETE 全部转交 server/router.dispatch(HEAD 当 GET 处理)
   └─ components/                     前端组件(全部 "use client",除特别说明)
       ├─ AppProvider.tsx             上下文:me(user/perms/site/features)、can(perm)、reload() + 零延迟客户端路由与滚动记忆(navigateApp/replaceAppUrl/useAppLocation)
       ├─ lazy.tsx                    按需加载(code splitting,借鉴 Astro 岛屿思路):`LazyViewer / LazyAlbumPickerDialog / LazyPackDialog / LazyUploadDialog / LazySettingsView / LazyImageStudio / LazyPromptLibrary`(`next/dynamic`,`ssr:false`)与 `preloadIdle()`(空闲预取,省电档 / 省流量 / 带宽低于 4G 档 跳过)
       ├─ SimilarHost.tsx             「相似图片」弹窗宿主(挂在 Shell):状态来自 sessionStorage(`similar/state.ts`),刷新不丢,仅手动点 ✕ 关闭;生图页不显示;按需加载弹窗
       ├─ similar/                    state.ts(会话状态 `pgs-similar`、`openSimilar`、事件 `pgs:similar`)、SimilarDialog.tsx(分页缩略图网格 + 相似度角标;内层 `Viewer`(`inSimilar`)关闭只回到弹窗;打开期间登记在浮层栈(`useModalLock`),下方详情页暂停键盘)
       ├─ PerfSwitch.tsx              显示效果(自动 / 省电 / 完整)开关:底栏 ⚡/✦ 小按钮 `PerfDockButton` 与 设置 → 外观 的 `PerfSettingsCard`;仅写本机 localStorage
       ├─ Splash.tsx                  启动页(重构):深空极光星轨粒子 canvas + 光学星盘刻线 + 多轴 3D 陀螺星环 + 可替换自适应逐字快门翻转 3D 挤出文字/副标题与镜面倒影;url 模式支持图片/视频/iframe
       ├─ Shell.tsx                   毛玻璃顶栏、搜索框(右侧范围标签为 `ScopeChip`)、底部工具栏(pointerdown 即时高亮反馈)与图库/相册/设置三大主视图常驻保活(Keep-Alive)
       ├─ DockMenus.tsx               底部工具栏两个弹出小菜单:`KindMenu`(类型 全部/图片/视频,单级)与 `SortMenu`(日历图标,**多级**:时间[从新到旧/从旧到新] + 大小[从大到小/从小到大],类似右键菜单向右飞出二级菜单);Portal 到 body,类型与排序是 AND 关系
       ├─ ScopeChip.tsx               顶栏搜索框右侧的范围标签:不在相册内显示「全局」,在相册内显示相册名(长名省略号截断,`.scope-chip` 限宽);点击弹出相册文件夹树(复用 `AlbumPickerDialog` 浏览模式:只读相册可选、顶部「全局(所有相册)」根项),选中后点「打开」→ `navigateApp(/albums/<code>)`(选全局回 `/`,在 `/albums` 页则回 `/albums`);相册名按 code 取 `GET /albums/:code` 并缓存,`pgs:albums` 事件刷新
       ├─ Gallery.tsx                 固定列等宽瀑布流(具体相册内且有 `media.edit` 或 `media.delete` 时支持多选:瓦片左上角圆圈选框 + `SelectionBall` + `AlbumPickerDialog` 批量移动(`action=move`)/ 垃圾桶批量删除(`action=delete`),均调用 `POST /media/batch`) + 二分视口窗口化(仅渲染视口±1.5 屏瓦片,Memo 瓦片)+ 游标无限滚动(每页 80)+ 处理中按需轮询;导出 MediaItem(v1.6.12 空状态:去掉了「这里还没有内容」大方块——相册有子相册时自身为空不提示(`hasSubAlbums` 属性;v1.6.14 起 `AlbumsView` 传 `children.length > 0 || counts.children > 0`,因为从相册列表点进来时 `detail` 先是 `children: []` 的缓存桩,只看 children 会在详情请求返回前的 2~3 秒闪过「这个相册还是空的」),既无子相册也无文件只显示一行轻提示;搜索无结果 / 空收藏夹 / 空日期区间仍保留带说明的卡片)
       ├─ GalleryHome.tsx             图库首页(底栏「图库」)的外壳:持有展示方式 `HomeView`(upload 上传时间[可限日期区间] / album 相册[可含子相册] / fav 收藏夹[全部|未分类|分类]),记在 localStorage `pgs:homeView:v1`;渲染 `Gallery source=…` + 顶部 `.subbar` 状态条 + `ViewBall` + 时间线/相册/分类管理弹窗。不跳转相册页、无文件夹属性、无多选球
       ├─ ViewBall.tsx                图库首页右下角「视图球」(复用 `.selball` 样式与位置):分裂出 上传时间 / 相册 / 收藏夹 三个球;只切换展示批次,没有多选/移动/删除;Portal 到 body
       ├─ TimelinePicker.tsx          「上传时间」日历弹窗:月历每天显示当日上传数(`GET /media-days`),点两下选区间,今天/近 7 天/近 30 天/本月/全部时间快捷项;按站点时区以天为最小单位
       ├─ Favorites.tsx               收藏相关 UI:`FavHeart`(瓦片/查看器「♥」)、`Sheet`(居中毛玻璃弹窗外壳,z=250,低于 `DialogProvider` 的 300)、`FavPickerHost`(Shell 挂一次,响应 `pgs:favpick` 弹出归类面板,多选分类立即保存)、`NewFolderRow`、`FolderManager`(新建/重命名/删除分类)
       ├─ Viewer.tsx                  全屏查看器:HD 图(加载中转圈→带水印大图,手势缩放直接写 DOM transform)、会话详情 LRU 缓存、文件链接、备注(独立卡片 + 弹窗浏览/编辑,见 NotePanel.tsx;游客只读)、文件名内联重命名(铅笔按钮)、元数据侧栏、视频兼容格式留存时间下拉、删除/重处理
       ├─ NotePanel.tsx               详情页「备注」独立项:`NoteCard`(详情面板里的独立卡片:字数 / 复制 / 浏览·编辑 + 最多 4 行预览,不再是基本信息表格的一行)、`NoteModal`(Portal 到 body 的居中毛玻璃弹窗,背后整屏 `backdrop-blur` 遮罩;浏览 / 编辑 / 复制,Esc 与 Ctrl/⌘+Enter 走 window 捕获阶段)、`NoteCopyButton`(Clipboard API + execCommand 回退);受控组件,草稿 / 保存 / 放弃确认在 Viewer.tsx
       ├─ ZoomStage.tsx               缩放舞台(从 Viewer 抽出):滚轮/双击/拖动/双指缩放/滑动切换;支持 `overlay`(随图缩放的覆盖层)、`onViewChange`(视图回调)、`maxPixelRatio`(超大图放大上限)、`lockNat`、`crisp`
       ├─ OriginalView.tsx            原图原画查看(仅 admin 入口):读取 original-info → direct 整图加载 / tiles 按视野 + 缩放层级只请求需要的方块(低层级底图 → 逐级细化,旧层级垫底,视野外卸载)
       ├─ VideoFrameCapture.tsx       视频查看器顶栏「截图」按钮 + 抽帧中蒙版(可取消并清残留)+ 抽帧成功后的相册选择(复用 AlbumPickerDialog);读取 `<video>.currentTime` 并在抽帧期间暂停播放
       ├─ useVideoPlayback.ts         视频播放 hook:按 canPlayType 选 direct/remux/h264 起点、轮询兼容格式生成进度、检测「有声无画面」并沿阶梯自动降级
       ├─ useHd.ts                    HD 加载 hook:申请令牌→取图→Blob URL→异步预解码(img.decode);只保留当前±1 张,预加载相邻 2 张(省电档 / saveData / 低带宽:只保留当前、不预加载,DPR 上限 1.5);请求宽度按 `.viewer-stage` 实际尺寸计算(桌面端详情面板占 420px 时不多请求一档)
       ├─ DialogProvider.tsx          内置对话框:choose/confirm/prompt/alert/confirmCheck
       ├─ MetaPanel.tsx               元数据渲染(AI 区块、原始段折叠):长文本默认折叠几行、点「展开全部」显示完整内容(无嵌套滚动框、不截断);提示词 / 文本块 / 较长或含中文的字段都带「复制」按钮(HTTP 非安全上下文回退 execCommand);文本块若是 JSON(含内嵌 JSON 字符串)会把像提示词的字符串叶子单独列出各自可复制
       ├─ FileKeyPanel.tsx            详情页「单文件临时链接」面板(仅 `keys` 权限):生成/查看/删除只对当前文件有效的临时密钥链接,过期选项 1h/24h/7d/30d/永久/自定义
       ├─ UploadDialog.tsx            上传对话框:相册选择(`AlbumField` 内置文件树,不用原生下拉)、存储选择、并发、进度、只读挂载禁用;结果以弹窗顶部横幅提示(成功/已存在/失败数,全成功 10 秒自动收起),历史列表独立滚动并自动跟随(已完成项上滚、下一批露出);有失败项时自动清掉已成功项只留失败项,第 2 轮起主按钮变「继续上传」;直链上传同样规则(5 条一批逐批请求,失败链接回填文本框),**走 `/media/upload-url` 的 NDJSON 流式模式显示实时进度**:多文件时两条进度条(「当前」文件字节进度 + 「总进度」按各文件进度加权),每行显示百分比 / 入库中;本地文件上传也有同样的两条进度条(总进度按字节加权);直链模式可勾选「后台静默下载」(偏好 `pgs-upload-bgfetch`):改为一次 `POST /jobs/fetch` 提交后台任务,弹窗顶部提示「已提交」并可立即关闭(§7.7.1)
       ├─ ArchiveUpload.tsx           useArchiveUpload():上传对话框「压缩包」模式——来源两种:**本地上传**(3 路并行分片、断线自动重连、指纹续传)与**直链下载**(服务器下载远端 .zip,显示进度/速度/剩余时间,可取消/后台执行);共用密码弹窗、可信来源 + ZIP 格式提示、解压进度/后台执行
       ├─ PackDialog.tsx              打包确认/进度/直链弹窗(多选球压缩包图标与相册页头压缩包图标共用)
       ├─ PasswordDialog.tsx          压缩包密码输入弹窗(Portal)
       ├─ TaskCenter.tsx              全局横幅(需点确认才消失,存库)+ 后台任务托盘(解压 / 打包 / 直链下载),任务完成后静默刷新相册(直链下载每完成一个文件也静默刷新);托盘里任务的 ✕ 先弹确认框(解压:是否取消解压并删除压缩包,已入库文件保留;直链下载:取消并保留已入库文件;打包:是否取消并清除),确认后才 `DELETE /jobs/:id`
       ├─ DirTree.tsx                 服务器目录文件树(挂载对话框用):根节点来自 `/fs/roots` 自动探测(允许范围根目录 + 系统挂载卷,带文件系统类型/剩余空间),子目录按需 `/fs/browse` 懒加载;已挂载/重叠目录标记且不可选;支持手动输入路径后沿树自动展开定位
       ├─ AlbumsView.tsx              相册列表/详情页的客户端主体(含会话级相册缓存)、相册卡片/列表行、相册路径(七色荧光下划线)与滚动后的常驻相册条、常驻工具条(左:新建相册,右:卡片/列表显示切换,偏好存 localStorage `pgs-albums-view`,事件 `pgs:albumview` 同步多实例);`code=_unsorted`(未归类)同样渲染完整头部(`相册 / 未归类` 路径栏 + 标题 + 数量)与滚动后的常驻返回栏,数量取自 `GET /albums?parent=root` 的 `unsorted`
       ├─ AlbumPickerDialog.tsx       通用「选择目标相册」对话框(文件树 + 毛玻璃蒙版 + 确定/取消,Portal 到 body;只读相册与当前所在相册不可选,可选「未归类」根项):图库多选「移动」与视频截图「保存到相册」共用;另有浏览模式(`allowReadonly` / `currentCode` / `initialRoot`),供顶栏 `ScopeChip` 跳转相册使用;`expandMode="path"` 时默认全部收起、只展开已选相册的祖先链并滚动到它(点行只选中,展开/收起靠箭头或双击),供 `AlbumField` 使用;S3 受管相册带 `S3` 标记
       ├─ AlbumField.tsx              「选择相册」表单字段:取代原生 `<select>`(浏览器下拉会把全部层级展开、无法收起),显示所选相册完整路径,点击弹出 `AlbumPickerDialog`(`expandMode="path"`);`value=""` 表示根(`rootLabel`,如「未归类」「顶层」);上传对话框的「上传到相册」与设置 → 相册管理「挂载目录」的「放在哪个相册下」使用
       ├─ SelectionBall.tsx           相册详情右下角常驻小黑球:点击进入多选,「分裂」出 全选/反选/全不选/移动/删除(垃圾桶,红色)功能球(移动需 `media.edit`、删除需 `media.delete`,缺权限的球不出现);再点(✕)退出;Portal 到 body
       ├─ UploadBall.tsx              右下角常驻「+」上传悬浮球(取代底栏「上传」按钮;球列最底层,存在时 `html[data-pgs-upball]` 使多选球 / 视图球 / 回到顶部整体上移一格;设置页不显示以免挡住保存条)
       ├─ AlbumOrderBar.tsx           文件夹表面的「序号 / 置顶」控件(仅 `album.manage` 渲染,放在相册卡片/列表行的链接之外):📌 置顶切换(`PATCH /albums/:code {pinned}`)、序号输入框 + −/＋(范围限制在 1..`siblings`),值改变后出现「保存」→ `POST /albums/:code/order`,成功后广播 `pgs:albums` 刷新;`AlbumsView` 的 Card(网格,底部工具栏)与 Row(列表,`inline` 外观:与「N 项 · 大小」同级的灰色小字二级说明行,按钮为文字链接)共用
       ├─ AlbumActions.tsx            相册操作按钮组(新建/重命名/移动[文件树选择弹窗]/公开私有/只读切换/重扫/删除),导出 AlbumDto
       ├─ AlbumNote.tsx               相册详情头部面板最底部的「备注」(v1.6.12):默认折叠,点标题行展开,可复制、有 `album.manage` 时带「编辑」(textarea,Ctrl/⌘+Enter 保存,`PATCH /albums/:code {description}`);备注复用 `pgs_albums.description` 列(上限 `ALBUM_NOTE_MAX`=5000,服务端 `albums.ts` 同名常量);只渲染在完整详情头部,不进滚动后弹出的 `.albumbar` 常驻路径栏
       ├─ NoticeBell.tsx              顶栏通知铃铛 + 覆盖式面板(必须 Portal 到 body)
       ├─ Markdown.tsx                dangerouslySetInnerHTML 承载 lib/markdown.ts 的输出
       ├─ ShareDialog.tsx             在线分享弹窗(相册页头 / 查看器顶栏的分享图标):时长预设 + 自定义(必须设有效期)、生成随机链接、复制、续期、撤销、已有链接列表
       ├─ ShareView.tsx               在线分享只读页(相册名旁提示「N 个文件,M 个子相册」,子相册只算公开的):相册瀑布流 + 子相册导航(`?a=` 仅在分享范围内,面包屑无上级)、HD 预览缩放、视频播放、到期倒计时;没有任何指向主页 / 相册 / 登录的链接
       ├─ gate/GatePage.tsx           入口页(游客无通行证时的主域名):星座场景 + 小游戏卡片 + 「我有许可」→ /login
       ├─ gate/GateGames.tsx          三个小游戏的前端实现(2048 / 贪吃蛇 / 钓鱼),记录操作日志,通关后 POST /gate/solve
       ├─ gate/ZodiacScene.tsx        黄道十二宫背景:每个星座各有点击动画;**静默**记录点击历史并交给 /gate/sigil,界面上没有任何提示
       ├─ gate/gate.css               入口页样式(始终深色,与站点主题无关)
       ├─ Disclaimer.tsx              免责声明弹窗(需滚动到底并等待 6 秒;localStorage 记 30 天;layout 内联脚本先行判断)
       ├─ Pwa.tsx                     注册 Service Worker(仅生产)与"安装到主屏幕"事件
       ├─ DevI18n.tsx                 仅 `next dev` 生效:Next 开发悬浮球汉化(生产不渲染)
       ├─ LoginForm.tsx               登录表单
       └─ settings/
           ├─ SettingsView.tsx        设置页容器(v1.6.22 整合为 6 个分类):**站点管理**(外观与启动页 / 入口门禁 / 下载密钥 / 用户管理 / 权限管理)、**相册管理**(相册 / 分享 / 删除黑名单)、**通知发布**、**系统状态**、**其他**(AI 生图、Prompt 记录入口)、**关于**。≥768px 左侧导航(分组 管理 / 系统 / 更多,`.set-nav`),窄屏回退为吸附的横向标签栏(`.subbar-tabs` + `.set-tab`);多小节分类在页头下方有小节切换条(`.set-sub` / `.set-subtab`);分类与小节由 `GroupDef` / `SecDef` 配置并按权限过滤,已访问小节常驻保活;当前位置同步到地址栏 `#<分类>` 或 `#<分类>/<小节>`(如 `#site/users`),旧版单级 `#users` 等经 `LEGACY` 映射继续有效
           ├─ ui.tsx                  设置页通用小组件:`SetIcon`(内联 SVG 图标)、`SetCard`(分区卡片:标题 / 说明 / 右上角操作)、`SetRow`(左说明右控件的设置行,窄屏自动上下排列)、`Switch`(role=switch 开关)、`Segmented`(分段选择)、`SaveBar`(吸附底部的保存条);样式为 `globals.css` 的 `.set-*`
           ├─ AppearanceTab.tsx       站点名/图标上传/主题/明暗/启动页(含可替换主标题、副标题与快捷文案预设)/游客开关,主题实时预览
           ├─ NoticeTab.tsx           通知发布(Markdown 编辑 + 预览)
           ├─ AdminTabs.tsx           导出 AlbumManager(文件夹式导航 + 目录挂载对话框,内嵌 DirTree 目录树选择;「☁ 挂载 WebDAV」见 `WebdavMountDialog.tsx`)/BlocklistTab/KeysTab/UsersTab
           ├─ WebdavConnections.tsx   「相册管理」里的「WebDAV 连接」卡片:列出已登记连接,切换派生图(缩略图 / 预览图)存放在本地还是 WebDAV 某个文件夹(可选「同时迁移已有」),调用 `/webdav/mounts`
           ├─ PermissionsTab.tsx      权限管理(仅 admin):问卷式多选界面,功能为选项、点击展开简介与一排称号圆圈,勾选=拥有;草稿 + 保存/放弃/恢复默认(底部吸附条复用 `.set-savebar`)
           ├─ GateTab.tsx             入口设置:开关、小游戏勾选、难度 1~4、通行证时长、星座暗号序列编辑器(预览会触发各星座动画)、撤销所有游客通行证
           ├─ ShareTab.tsx            分享:打包进度(被观察时轮询)、文件夹明细、明文直链可反复复制、有效期修改、过期清除记录
           └─ SystemTab.tsx           系统状态面板(3 秒轮询,上一次未返回不再发新请求;慢统计项显示「统计中…」)+ 时区 + 疑似损坏文件 + 重处理按钮
           ├─ AboutTab.tsx            设置 →「关于」:项目 GitHub 链接(可点击跳转)、版本号、高清预览水印开关 + 自定义水印内容(留空 = 默认域名 + GitHub 地址);走 PUT /settings 的 `watermark` 补丁
       (另)prompts/                PromptLibrary.tsx(记录页,顶部「返回设置」)、shared.tsx(数据加载 / 筛选栏 / 分支树 / 复制 / 标签输入)、
                                   dialogs.tsx(编辑器、生图页导入弹窗与「保存到记录」)、handoff.ts(记录页 → 工作台的单次交接)
           (另)OtherTab.tsx           设置 →「其他」:生图工作台与 Prompt 记录入口;工作台组件在 components/studio/:
                                      studio/ImageStudio.tsx(页面与表单:顶部「返回设置」按钮(跳 /settings#other)、多配置接口设置、批量任务、历史折叠、分组模型列表)、studio/RefPicker.tsx(相册内点选参考图;**记住上一次的相册与页码**:点「确定」时写入 localStorage `pgs-studio-ref-last`(只记最近一次),再次打开直接定位到那里,相册已不存在或无权访问时回到「未归类」;**页码式翻页**:每页 48 张、只渲染当前页,可输入页码跳转,走 `GET /media?offset=&total=1`)、studio/TaskCard.tsx(任务卡片)、studio/parts.tsx(内置控件,不用原生下拉;`Modal` 弹窗带毛玻璃模糊蒙版 + `lib/modal-lock.ts` 背景冻结,`Pager` 页码翻页条);尺寸换算与共享类型在 lib/imagegen.ts
```

## 4. 核心概念

### 4.1 存储代码(storage code)与相册代码(album code)

二者都只是**用于标识的特征字符串**,不携带逻辑。

| 种类 | 取值 | 含义 |
|---|---|---|
| 存储代码 | `local` | 字节在 `DATA_DIR` 内,`storageKey` 为相对路径(如 `albums/alb_x1y2z3/IMG_1.jpg`) |
| | `webdav` | 字节在远端 WebDAV 服务器,`storageKey` = `<连接id>/<相对服务器 URL 的路径>`(连接信息见 §6.7) |
| | `ext` | 字节在服务器某绝对路径(挂载相册),`storageKey` 为文件绝对路径 |
| 相册代码 | `alb_<8位>` | 受管相册(在默认 data 目录下创建;WebDAV 相册同为 `alb_` 前缀,`storage=webdav`、`root_path=dav://<连接id>/<远端目录>`) |
| | `dir_<8位>` | 挂载相册(绝对路径目录,含自动生成的子目录相册) |
| 特殊 | `_unsorted` | 仅在列表/URL 中使用:未归类媒体(收件箱),仅登录用户可见 |

接口里的 `album` / `dir` / `storage` 参数使用这些字符串。

### 4.2 可见性模型

- 相册 `visibility` ∈ `public | private`。**有效公开 = 自身及全部祖先都是 public**。
- 游客(未登录)只能看到有效公开相册及其媒体;未归类媒体对游客不可见;`guestBrowse=false` 时游客什么都看不到。
- 拥有 `browse.private` 的称号(默认:除游客外的所有登录称号;管理员可在权限管理中收回或授予游客)可以看到全部相册(含私有、未归类)的缩略图/预览图/元数据;其余按游客规则只看有效公开相册。判定入口:`albums.ts#visibleIds` 与 `media/service.ts#canSee`。
- **备注是公开属性(v1.6.10)**:`GET /media/:id` 的 `note`、列表项的 `hasNote` 与按备注搜索,对所有能看到该文件的访问者开放——游客只能看到有效公开相册里的文件,所以也只能读到这些文件的备注;私有相册 / 未归类里的备注对游客与文件一样不可见(404)。**编辑权不变**:`PATCH /media/:id` 仍需 `media.edit`,详情的 `canEdit=false` 时前端不显示「编辑」入口。例外:在线分享(§4.6)不输出备注。已删除的环境变量 `GUEST_NOTE` 不再生效。
- 不可见资源一律返回 404(不泄露存在性)。带 `?key=` 访问 `/f/:id` 时,「文件不存在」与「密钥无效/不适用」同样返回 403 `invalid_key`,避免借错误密钥探测存在性;媒体列表项的 `hasNote` 与详情的 `note` 对所有能看到该文件的访问者可见(备注是公开属性,见下);`includeFailed=1` 需 `media.edit`。
- 例外:携带**有效下载密钥**访问 `/f/:id` 或 `/media/:id/file|thumb|preview` 时跳过相册可见性(密钥即授权)。

### 4.3 原文件保护

| 访问 | 无密钥游客 | 有效 `?key=` | 具备 `original` 的称号(默认 manager、admin) | 其它登录称号 |
|---|---|---|---|---|
| `/f/:id`(图片) | 预览图(webp) | 原文件 | 原文件 | 预览图 |
| `/f/:id`(视频) | 封面图 | 原视频(支持 Range) | 原视频 | 封面图 |
| `/media/:id/stream`(视频播放) | 需「可见 + 播放令牌 + 浏览器 `<video>` 请求特征」 | 原视频 | 原视频 | 同游客规则 |
| `/media/:id/thumb`、`/preview` | 按可见性放行 | 放行 | 放行 | 放行 |

- **密钥分两种**:管理员**全局密钥**(对所有文件有效,只在创建时显示一次)与详情页为单个文件生成的**单文件临时密钥**(`pgs_download_keys.media_id` 非空,只对该文件有效,可设过期时间最长永久,管理员可随时查看链接)。`serveMedia` 以 `verifyKey(key, countUse, row.id)` 校验,拿单文件密钥访问其它文件 403 `invalid_key`;两者互斥规则见 §6.9。

- 无效/过期的 `?key=` 直接 403 `invalid_key`(不静默降级)。
- 播放令牌:`GET /media/:id` 返回的 `streamUrl` 内含 `t=<HMAC令牌,6h>`(到期时间对齐到整点时间桶,同一小时内同一视频的 `streamUrl` 完全一致,浏览器 206 稀疏缓存与 `<video>` 不会因重新取详情而失效/重载);`/stream` 额外要求 `Sec-Fetch-Dest: video|audio`(缺失时要求同源 `Referer`)。**这是遏制直接下载的手段,不是 DRM**:这些浏览器请求特征(`Sec-Fetch-Dest`/同源 `Referer`)可被脚本伪造,因此**公开相册里的视频,实际上任何能访问页面的人都能取到原片**——「原视频需要密钥/`original` 权限」只对 `/f/:id` 入口与图片严格成立;需要真正保护视频原片时请把相册设为私有。
- 网页展示用的是预览图(默认 1600px webp),因此"右键另存图片"得到的只是预览图。

### 4.4 搜索范围

- `GET /media?q=` 无 `album` → **全局搜索**(范围 = 访问者可见的全部媒体)。
- `GET /media?q=&album=<code>` → **只在该相册内**(默认 `recursive=0` 仅限该相册自身;显式 `recursive=1` 才把子相册一并纳入)。
- 相册浏览同样默认只看本相册文件:父相册不会重复显示子相册里的图片/视频。
- 前端:`Shell.tsx` 依据路径 `/albums/<code>` 自动把搜索限定为当前相册;搜索框右侧的 `ScopeChip` 标签在全局时显示「全局」、在相册内显示该相册名,点击可打开相册文件夹树并跳转到所选相册(图库页与相册页行为一致)。
- 匹配:空格分词,每个词都必须出现(AND),对 `search_text`(小写的 文件名 + 相机/镜头/软件 + 标题/描述/作者/关键词 + AI 提示词/模型)做 `LIKE %词%`。**备注不进 `search_text`**(备注可随时编辑):搜索时额外匹配 `note` 列;备注是公开属性,游客(公开相册范围内)也可按备注搜索。
- **图片 ID 搜索(v1.6.12)**:每个词除匹配 `search_text` / 备注外,还会匹配图片 ID(`pgs_media.id`,12 位小写字母数字):词本身是 12 位 ID 时精确匹配;6~11 位按片段 `LIKE`(更短的词不查 ID,避免噪声);也接受 `<id>.<扩展名>` 与整条文件链接 `https://host/f/<id>?key=…`(取其中的 ID)。提取规则见 `media/service.ts#idCandidate`,可见性与相册范围限制不变。

### 4.5 称号与权限矩阵

**模型**:7 个「称号」(`Actor`)排成由低到高的阶梯:`visitor`(游客,未登录) → `viewer` 浏览者 → `uploader` 上传者 → `editor` 编辑者 → `curator` 策展人 → `manager` 管理者 → `admin` 管理员。账户的 `pgs_users.role` 取后 6 个之一。
每个「功能」(`Perm`)有一个**默认最低称号**,管理员可在设置页「权限管理」逐项勾选哪些称号拥有该功能(问卷式多选:功能 = 题目,称号 = 选项)。静态定义(名称、简介、默认值、锁定规则)集中在 `lib/perms.ts`,运行时矩阵在 `server/permissions.ts`,`auth.ts#can(user, perm)` 按「用户称号(未登录=visitor)」查矩阵。路由注册时的 `access` 仍写功能名,无需改路由。

| 功能 `Perm` | 作用范围 | 默认最低称号 | 允许游客 |
|---|---|:-:|:-:|
| `browse.private` | 浏览私有相册 / 未归类收件箱 | viewer | ✓ |
| `original` | 免密钥取原文件(含视频原画质截图) | manager | ✓ |
| `original.view` | 查看器里「原图原画」模式(`/media/:id/original-info`、`original-tile`、`original-file`);**adminOnly**,不可分配,下载密钥与 `original` 都不能替代 | admin | ✗ |
| `share` | 相册/多选文件「压缩包」打包、设置页「分享」(进度、直链、有效期、删除);直链免登录开放,只会打包该用户可见的内容 | manager | ✗ |
| `upload` | 上传(网页/CLI/链接/分片)、视频截图入库 | uploader | ✗ |
| `media.edit` | 备注、重命名、移动、批量移动、重处理、视频缓存留存 | editor | ✗ |
| `media.delete` | 删除文件(只排除进黑名单)、黑名单恢复/清理、清理疑似损坏文件 | curator | ✗ |
| `media.purge` | 物理删除源文件(含黑名单彻底删除) | admin | ✗ |
| `album.manage` | 创建/改/删受管相册、改可见性;**对挂载相册与 WebDAV 相册(`storage=webdav`)不能改 `readonly`/可见性/层级/级联(需 `album.mount`)**;删除相册时 `media=delete` / `purge=1` 另需 `media.purge` | curator | ✗ |
| `album.mount` | 挂载目录、目录浏览、扫描、服务器路径导入、详情里看存储路径/哈希、移除挂载相册 | admin | ✗ |
| `notice.publish` | 发布/编辑/删除站点通知 | manager | ✗ |
| `status` | 系统状态、安全事件 | manager | ✗ |
| `keys` | 下载密钥管理 | admin | ✗ |
| `users` | 用户管理(只能创建/改动/禁用/删除/重置**严格低于自己称号**的账户,也只能授予严格低于自己的称号;admin 不受限,env 管理员不可动) | admin | ✗ |
| `settings` | 站点设置(外观/启动页/图标/时区/游客开关) | admin | ✗ |
| `imagegen` | AI 生图工作台(配置 / 任务 / 上传参考图按账户隔离;参考图只能取自该称号可见的相册) | admin | ✗ |
| `perms` | 权限管理(**固定只属于 admin**,不可分配) | admin | ✗ |

**默认矩阵与 v1.5.x 的四角色完全兼容**:原 `manager` 的权限集合(browse.private/upload/media.edit/media.delete/album.manage/original/status/notice.publish)不变,`uploader`、`viewer` 不变;新增的 `editor`、`curator` 位于 uploader 与 manager 之间。

**不变量**(`permissions.ts#normalizeMatrix` 强制,前端对应圆圈为锁定态):
- `admin` 恒拥有全部功能,不可取消(避免把自己锁在外面);
- `adminOnly` 功能(`perms`)只属于 admin;
- 游客只能被授予 `visitorAllowed` 的功能(`browse.private`、`original`),涉及账户身份的功能一律拒绝;
- 保存时遇到未知功能/称号、非法组合 → 400,不做静默纠错;读取库内旧数据时则静默丢弃非法项。

**存储**:`pgs_settings` 的 `key="permissions"`,`value={overrides:{<perm>:Actor[]}}`,只存与默认值不同的功能,因此日后新增功能时未自定义的部分自动沿用默认值;全部与默认一致时删除该行。矩阵常驻内存(`globalThis.__pgsPerms`),启动时 `ready.ts` 加载,保存立即生效(单实例,见 §2.1);客户端通过 `/auth/me` 的 `perms` 得到当前称号的有效功能列表。

`admin` 称号与环境变量管理员等价。环境变量管理员(`source=env`)不可被删除/禁用/降权,其密码仅能通过 `ADMIN_PASSWORD` 修改。

### 4.6 入口门禁与在线分享(v1.6.9)

**入口门禁**(`server/gate.ts`;设置页「入口」,`site.gate.enabled` 默认开启,关闭 = 旧行为):

- 游客(未登录)访问公开图库必须持有通行证 Cookie `pgs_gate`(HttpOnly、SameSite=Lax、默认 24 小时,1~168 可配)。没有通行证时,**页面**:根布局与 `(app)/layout.tsx` 经 `pageAccess()` 渲染入口页(URL 不变,所以删减 / 乱改后缀都落在入口页);**接口**:`router.ts#dispatch` 对未豁免前缀返回 `403 gate_required`;`/f/:id`(无 `key=`)同理,浏览器导航请求(`Sec-Fetch-Mode: navigate`)改为 302 回主页。登录用户不受影响。
- 豁免前缀(`isGateExempt`):`auth`(登录页要用)、`gate`、`share`(自带令牌)、`branding`、`site`、`health`。**登录页 `/login` 不在 `(app)` 分组内,不含任何图库内容**;入口页右下「我有许可」进入它。
- 通行证两种来源,**无其他后门**:① 小游戏通关:`POST /gate/challenge` 签发(种子 + 难度 + 一次性 nonce,签名令牌);客户端按同一份确定性规则(`lib/gate-games.ts`)游玩并记录操作日志;`POST /gate/solve` 由服务端**重放日志**核验目标,同时要求墙钟时间 ≥ 对局最短耗时(防瞬间伪造),挑战只能提交一次;② 星座暗号:背景里的十二宫可点击,每个星座都有各自的点击动画(与暗号是否正确无关,一视同仁);点击历史静默提交 `POST /gate/sigil`,服务端只比较**末尾**是否等于暗号,**无论对错都返回 200**,失败按 IP 计数 / 限流后静默拒绝,界面无任何提示;另有**与来源无关的全站失败总闸**(每小时累计失败 ≥ 200 次后本窗口内一律拒绝,含正确暗号),防止伪造 IP / 多出口分布式穷举。
- **难度四档(v1.6.14 重新标定,`lib/gate-games.ts` 的 `*_LEVELS` 表)**:入门 = 谁都能过;普通(默认)= 第一次玩的人多试几轮能过(即旧版「地狱」参数);困难 = 熟练玩家才稳;地狱 = 逼近人类极限,完美执行的程序能过、真人几乎过不了。访客可在已启用的游戏里挑最容易的玩,所以三个游戏同一档位强度要对齐:

  | 档位 | 2048(目标 / 限时) | 贪吃蛇(颗数 / 限时 / 每格) | 钓鱼(分数 / 限时 / 浮标周期 tick / 基础绿区) |
  |---|---|---|---|
  | 入门 | 256 / 240s | 8 / 90s / 150ms(穿墙) | 6 / 75s / 120 / 0.24 |
  | 普通 | 2048 / 600s | 20 / 70s / 90ms | 12 / 75s / 56 / 0.12 |
  | 困难 | 4096 / 1200s | 30 / 70s / 70ms | 36 / 60s / 52 / 0.09 |
  | 地狱 | 8192 / 1200s | 45 / 60s / 50ms | 40 / 50s / 56 / 0.065 |

  调参约束:钓鱼大鱼绿区宽度 = `zone × 0.6` 不应小于浮标每 tick 走的距离 `2/period`(否则会有 tick 恰好跳过绿区,机器人也要多等一轮);2048 日志上限 6000 字符,8192 约需 3700 次有效移动。改任何一档都会让进行中的挑战失效,并需重跑 `node scripts/test-unit.mjs`(`unit/gate.test.mjs` 里有「地狱必须明显严于困难 / 普通」的底线断言)。
- 暗号 / 小游戏 / 难度 / 时长在设置 → 站点管理 → 入口门禁配置;暗号首次使用时随机生成并持久化。「撤销所有游客通行证」使 `epoch+1`,旧证立即失效。通关或暗号成功后清除 `sessionStorage["pgs-splash"]` 并刷新:顺序为 **入口页 → 启动页 → 免责声明 → 公开图库**。
- 页面 / 接口外壳依赖的 `getSite()` 缓存放在 `globalThis`(Next 的页面与路由处理器是不同 bundle,模块级缓存会让门禁开关在页面上延迟生效)。

**在线分享**(`server/shares.ts`;权限沿用 `share`,默认管理者及以上):

- 相册页头与文件详情(查看器顶栏)的分享图标 → `ShareDialog`:必须选择有效期(5 分钟~365 天,预设 + 自定义),生成链接 `…/v/<随机令牌>`。设置 → 相册管理 → 分享 里有总览(续期 / 撤销)。
- 相册分享 = 该相册 + 其**公开(`visibility=public`)**子孙相册的**只读**浏览(**私密子相册及其整棵子树不分享给游客**:`shares.ts#sharedAlbumIds` 从根向下只进入公开的子相册;分享页只显示「N 个文件,M 个子相册(其中 K 个为隐藏相册,未分享)」,不含隐藏相册的名称 / code / 文件数 / 封面;分享根本身是创建者明确选择的目标,不受此限)(缩略 / 预览 / 带水印 HD / 视频播放),**无原文件、无 EXIF 与备注、无路径**;文件分享 = 仅该文件的高清预览。
- 链接是扁平的,**无法回溯上级**:页面 `/v/<token>`(不经门禁、不含 Shell);子相册导航用 `?a=<code>`,服务端只接受分享范围内的相册(父相册 / 无关相册一律 404),面包屑从分享根开始;文件分享忽略 `?a=`。删掉令牌只剩 `/v`、或令牌后加路径,都重定向到主页——没有通行证的游客在那里看到入口页(通关或暗号才能继续)。
- 授权只在 `/api/v1/share/:token/**` 内:每个请求先 `openShare`(令牌 / 过期 / 按 IP 对无效令牌限流,统一 404),再确认目标在范围内,然后以 `shareOk` 复用 `serveMedia`(跳过相册可见性,**绝不输出原文件**)与 HD 管线(`bypassVisibility`)。

## 5. 数据模型(`src/db/schema.ts`)

所有表以 `pgs_` 为前缀。

**pgs_users**:`id`(uuid 文本,PK) `username`(唯一) `password_hash`(`scrypt$salt$hash`) `role` `disabled` `source`(`env|api`) `token_version`(令牌版本,改密码/重置时自增) `created_at` `last_login_at`

**pgs_albums**:`id`(PK) `code`(唯一,对外使用) `name` `description` `parent_id` `kind`(`managed|mounted`) `storage`(`local|webdav|ext`) `root_path`(挂载目录 / WebDAV 的 `dav://…`,唯一) `visibility` `readonly`(挂载相册默认 true) `cover_media_id` `sort_order`(**同级文件夹序号**(始终规整为连续的 1..N,N=该父相册下文件夹总数,小的靠前;`albums.ts#normalizeOrders` 在加载树时把未分配(0)的按名称顺序接在末尾,并收拢删除/移动留下的空档、重复序号与超出总数的序号;只回写变化的行) `pinned`(置顶,置顶文件夹排在同级最前,组内仍按序号) `last_scan_at` `created_at` `updated_at`;索引:`parent_id`、`root_path` 唯一。

**pgs_media**:`id`(12 位随机,PK) `album_id`(null=未归类) `kind`(`image|video`) `filename` `mime` `size` `mtime_ms`(源文件修改时间,变更检测/重命名配对) `width` `height` `duration`(秒) `taken_at` `sort_at`(= taken_at ?? 文件时间/上传时间,排序与游标依据) `storage` `storage_key` `hash`(SHA-256,上传才有) `color`(平均色,占位用) `status`(`pending|ready|failed`) `error` `attempts`(处理中断计数,默认 0) `processing_started_ms`(任务开始处理毫秒时间戳,用于启动时识别崩溃中断并防止无限崩溃回路) `note`(管理员备注,**不进 search_text**) `meta`(jsonb,见 §7.3) `search_text` `missing_at`(软删除标记) `compat_retention_days`(视频兼容格式缓存留存天数:`NULL`=默认 `HD_CACHE_TTL_DAYS`,`0`=永久,N=最近一次播放后保留 N 天) `uploaded_by` `created_at`;索引:`(sort_at,id)`、`(album_id,sort_at,id)`、`(storage,storage_key)` 唯一、`hash`、`status`、`missing_at`、`search_text` 的 GIN(trigram)、`status <> 'ready'` 部分索引。

**pgs_blocklist**(删除黑名单;`kind='folder'` 的行表示整个相册文件夹,`meta.folder` 存原相册信息,见 §6.12):`id`(PK) `media_id`(原记录 id,仅追溯) `album_id` `album_code` `kind` `filename` `mime` `size` `storage` `storage_key` `hash` `taken_at` `sort_at` `meta` `note` `created_by` `created_at`;唯一索引 `(storage,storage_key)`、普通索引 `album_id`。记录"被排除但源文件仍在"的文件;扫描时按 `(ext, 绝对路径)` 跳过。

**pgs_download_keys**:`id` `key_hash`(SHA-256,唯一) `hint`(前 2 位 + `*`) `label` `expires_at`(null=永不) `created_by` `created_at` `last_used_at` `use_count` `media_id`(**非空 = 单文件临时密钥**,只对该媒体 id 有效;空 = 管理员全局密钥) `plain_key`(仅单文件密钥保存明文,供管理员在详情页随时查看链接;全局密钥永远为空、只存哈希)。

**pgs_settings**:`key`(PK) `value`(jsonb) `updated_at`。有四个 key:`"imagegen"`(生图接口 `{profiles[{id,name,baseUrl,apiKey(AES-GCM 密文),models[]}], activeId, model, timeoutSec}`;旧版单配置字段首次读取时自动迁移为名为「默认」的配置)、`"permissions"`(权限矩阵覆盖项,见 §4.5)、`"webdav"`(WebDAV 挂载连接列表,凭据 AES-GCM 加密,见 `storage/webdav.ts`)与 `"site"`,其中 `site` 内容为 `SiteSettings`(见 `server/settings.ts`):`siteName, theme{preset,mode,accent,background}, splash{enabled,mode,url,durationMs,title,subtitle}, iconVersion, iconMime, guestBrowse, timezone, gate{enabled,games[],level,passHours,sequence[],epoch}`(`gate.sequence` 是机密,**绝不进入 `publicSite()` / `/gate/info`**)。

**pgs_notices**(站点通知):`id`(PK) `title` `body`(Markdown 原文) `pinned` `created_by` `created_by_name`(用户名快照) `created_at` `updated_at`;索引 `created_at`。发布需要 `notice.publish`(admin / manager)。

**pgs_notice_reads**(通知已读):`user_id` + `notice_id` 复合主键 `read_at`;索引 `user_id`。存在即已读,「一键已读」= 批量插入缺失行。游客没有账户,服务端对游客不下发站点通知(`GET /notices` 返回空列表,前端也没有 localStorage 已读逻辑)。未读数用 `NOT EXISTS` 统计(不受孤儿已读行影响),`POST /notices/:id/read` 对不存在的通知返回 404。

**pgs_jobs**(后台任务,`kind=extract|pack|fetch`):`id` `kind` `owner_id` `owner_name` `status`(`uploading|queued|running|done|failed|canceled|expired`) `title` `stage` `total_files/done_files/total_bytes/done_bytes` `stats`(created/duplicate/skipped/failed/albums/missing/archiveRetained/errors[]) `params`(目标相册、autoSub、duplicate、`pw`=AES-GCM 加密后的密码、background、expireHours…) `detail`(打包来源与文件夹明细) `error` `fingerprint`(压缩包续传指纹) `token`(唯一,打包直链令牌) `file_name` `file_size` `downloads` `last_download_at` `expires_at`(null=永久) `created_at/updated_at/finished_at/cleared_at`。

**pgs_banners**(全局横幅):`id` `user_id` `kind`(success|error|info) `title` `body` `link` `job_id` `created_at` `acked_at`(非空=已确认;只有用户点「确认」才写入)。

**pgs_fav_folders**(收藏夹分类,**按用户隔离**):`id`(12 位随机,PK) `user_id` `name`(≤30 字符,同一用户内不区分大小写唯一,由服务端校验) `sort_order` `created_at`;索引 `(user_id, sort_order)`。每个用户最多 100 个分类;所有读写都带 `user_id` 条件,用户之间互不可见,删除用户时一并清除。

**pgs_favorites**(收藏标识,**只是指向,不复制也不移动源文件**):`user_id` + `media_id` + `folder_id` 复合主键 `created_at`;索引 `(user_id, created_at)`、`media_id`。`folder_id=''` 表示「未分类」。不变量:同一 (用户, 媒体) 要么只有一行 `''`,要么只有若干真实分类行(一个媒体可同时归入多个分类);「已收藏」= 至少有一行。删除分类 → 其下仅属于该分类的收藏退回「未分类」;媒体被删除(`albums.ts#deleteMediaByIds`)→ 清除所有用户对它的标识;列表只返回「仍存在且该用户当前有权查看」的媒体(相册被设为私有后,无权用户的收藏会自动隐藏,恢复可见后重新出现)。

**pgs_shares**(在线分享,区别于 `pgs_jobs` 的打包下载分享):`id`(PK) `token`(唯一,24 字节随机 base64url) `kind`(`album|media`) `album_id` / `media_id`(二选一) `title`(创建时名称快照) `created_by` `created_by_name` `created_at` `expires_at`(必填) `views` `last_view_at`;索引 `token`(唯一)、`(kind, album_id, media_id)`、`expires_at`。过期后记录保留 3 天(管理列表显示「已过期」),随后由每分钟清扫 `purgeExpiredShares` 删除。

**pgs_media_phash**(「找相似」感知哈希,每张图片一行):`media_id`(PK) `bits`(64/128/256;**0 = 无法计算**,不再重试) `hash`(`bits/4` 位十六进制,每 16 字符一个 64 位频带块) `computed_at`。由 `server/similar` 后台索引器写入;媒体被重新处理(`processMedia` 成功)时删除旧行让其重算;孤儿行每小时在索引器空闲时清理。

> 修改表结构:① 改 `schema.ts` ② 同步改 `bootstrap.ts` 的 `PG_DDL`(含 `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`)与 `LITE_DDL`(含 `LITE_UPGRADE` 数组)③ 运行 `node scripts/check-config.mjs` 校验双驱动列定义一致。

## 6. 服务端模块黑盒契约

> 只列"暴露的接口 + 契约",实现细节请直接读对应文件。

### 6.1 `config.ts`
导出 `config`(只读,见 §10 全部环境变量)、`dirs`(`albums/derived/tmp/branding/hdCache/videoCache/fontCache/logs` 绝对路径)与 `ensureWritableFontCache()`。**其它业务文件不得直接读 `process.env`**(现状仅有 `db/index.ts` 直接读 `DATABASE_URL`,另有 `NODE_ENV` / `NEXT_PHASE` / `NEXT_RUNTIME` 的运行环境判断)。`dirs.hdCache` 默认 `DATA_DIR/cache/hd`(可用 `HD_CACHE_DIR` 改);`dirs.videoCache` = `DATA_DIR/cache/video`;`dirs.fontCache` = `DATA_DIR/cache/fontconfig`(模块加载与水印渲染前由 `ensureWritableFontCache()` 自动校验并回退可写 `XDG_CACHE_HOME` / `HOME`,防止非 root 容器出现 `Fontconfig error: No writable cache directories`);`dirs.logs` = `DATA_DIR/logs`。部分阈值**没有**环境变量而是硬编码常量,清单见 §10.2。`SESSION_SECRET` 的解析在 `secret.ts`(env → `DATA_DIR/secret.key` → 生产环境自动生成),`config.sessionSecretSource` 会告诉你是哪一种。

### 6.2 `http.ts`
- `ApiError(status, code, message, headers?)`,工厂 `E.badRequest/unauthorized/forbidden/notFound/conflict/payloadTooLarge/tooMany`。
- `ok(data, init?)` → `{ok:true,data}`;`fail(err, requestId?)` → `{ok:false,error:{code,message,requestId}}`(非 ApiError 记录日志并返回 500 `internal_error`)。
- 入参助手:`readJson(req)`(流式读取 + `JSON_BODY_MAX_KB` 上限 + 校验 `application/json`)、`str(v,name,{max,optional})`、`intParam(v,def,min,max)`、`boolParam(v,def)`。

### 6.3 `router.ts`
- `route(method, "/path/:param", access, handler)`;`access` ∈ `"public" | "user" | Perm`。
- `handler(ctx)`,`ctx = {req, url, q(URLSearchParams), params, user|null, ip, requestId}`;返回 `Response` 原样输出,否则自动包装为 `ok(返回值)`。
- `dispatch(req, pathParts)`:`await ensureReady()` → 匹配 → 鉴权 → 调用 → 统一错误处理;路径存在但方法不符返回 405;`decodeURIComponent` 失败返回 400;每个请求生成 `X-Request-Id` 并写入响应头与错误体。
- `clientIp(req)`:默认只信任反代覆盖写入且格式合法(`net.isIP`)的 `X-Real-IP`,**不读** `X-Forwarded-For`;`TRUST_PROXY=n` 时取 `X-Forwarded-For` 倒数第 n 段(同样须是合法 IP)。取不到合法 IP 时不再回落全站共享的 `local` 桶,而是按 `UA+语言` 指纹分桶并告警一次(直接暴露端口时 `X-Real-IP` 可伪造,生产务必只经反代访问)。
- **新增接口只需在 `server/api/*.ts` 里 `route(...)`**,新文件要在 `api/index.ts` 里 import。

### 6.4 `auth.ts`
- `can(user, perm)`、`permsOf(user)`(均按 `permissions.ts` 的矩阵判定,`user=null` 视为游客)、`ROLES`、`isRole`(定义在 `lib/perms.ts`,此处转出)。
- `hashPassword / verifyPassword`(scrypt)、`validatePasswordStrength`(≥8 位)。
- `signToken/verifyToken`(`base64url(payload).hmac`)、`issueSession(userId, tokenVersion)`、`sessionCookie/clearCookie`、`issueStreamToken/verifyStreamToken`。
- `authenticate(req, ip)`:依次尝试 `Authorization: Bearer <token>` → `Authorization: Basic base64(user:pass)` → Cookie `pgs_session`;返回 `AuthUser|null`。令牌带 `v`(token_version),与数据库不一致即视为失效。Basic 成功结果缓存 60 秒(上限 1000 条 LRU),用户对象缓存 15 秒(上限 2000 条)。
- `verifyCredentials(username, password, ip)`:先查 IP 与用户名两个维度的失败限流,再校验;失败路径只跑 1 次 scrypt(时序均衡复用固定哈希);失败同时计入 IP 与用户名。
- `bumpTokenVersion(userId)`:改密码/管理员重置时调用,使该用户所有旧令牌立即失效。
- `syncEnvAdmin()`:启动时把 `ADMIN_USER/ADMIN_PASSWORD` 同步到 `source=env` 的账户(改 .env 重启即生效);**改名撞到已有用户名、或库里没有 env 行但存在同名(非 env)账户时都抛错拒绝启动**(不再静默接管同名账户:不覆盖其密码、不提权),不会删除任何账户。
- `checkLoginRate / checkUserRate / recordLoginFailure / clearLoginFailures`:IP 维度 10 次/10 分钟、用户名维度 20 次/10 分钟,超限 429。**用户名维度只拦「陌生来源」**:曾用正确密码从同一 IP 登录过的 (用户名, IP) 不受锁定影响(`trustedSources`,进程内存),防止匿名刷错误密码把真实用户/env 管理员锁死;`POST /auth/password` 的旧密码校验共用同一套限流。

### 6.5 `settings.ts`
`getSite()`(5 秒缓存,存放在 `globalThis.__pgsSiteCache` 以便页面 / 路由 bundle 共享)、`patchSite(patch)`(校验:主题预设白名单、`#RRGGBB`、启动页 URL 必须 `https://`、时长 800~20000ms)、`setIcon(version,mime)`、`publicSite(s)`(面向游客的子集,含 `iconUrl`)。

`SiteSettings.gate`(`GateSetting`)的校验在 `patchSite`:`level` 1~4、`passHours` 1~168、`games` ⊆ `GAME_IDS` 且非空、`sequence` 3~8 个 0~11、`epoch` 非负整数。入口门禁的运行时逻辑见 §4.6 与 `server/gate.ts`。

### 6.6 `albums.ts`
- 树缓存:`loadTree()`(10 秒 TTL,写操作后调用 `invalidateAlbums()`;有 in-flight 合并,并随树一起缓存游客可见集合 `publicIds`),`descendants / breadcrumbs / effectivelyPublic`。媒体数量变化用 `invalidateMediaCaches()`(2 秒防抖),不要用 `invalidateAlbums()`。
  - **失效隔离**:树和统计分别使用 `async-cache.ts`。以在途 Promise 身份区分代数,失效后旧请求仍可完成,但不能覆盖缓存或清除新查询。结构变化立即失效两者,媒体防抖到期只失效统计。失败不缓存。
- 可见性:`visibleIds(user)` → `{t, allowed: Set|null}`(`null`=不受限);`resolveAlbum(code,user)`(返回同一快照的 `{t,album,allowed}`,不可见抛 404);`scopeIds(t, album, recursive, allowed)`。
- 展示:`listAlbums(user, parent?)`、`albumDetail(code,user)`、`albumStatus(code,user)`、`albumDtos`(含 5 秒统计缓存:每相册计数/体积/处理中/失败、封面)、`unsortedCount()`。空列表跳过统计查询,详情与直接子相册一次组装;`album-totals.ts` 在每次组装内自底向上复用子树汇总,不跨访问者共享。`rootPath` 仅对具备 `album.mount` 的用户返回。
- 变更:`createManaged`、`mountDir`、`updateAlbum`(`cascade:true` 时可见性级联到子孙;`readonly` 可改;`parent` 调整相册层级)、`deleteAlbum({media:'move'|'delete', purge, user})`、`deleteMediaByIds(ids, purge, {user, block})`、`relocateExtFile(row, targetAlbumId)`、`managedRelDir`、`realPath`。
  - **移动相册文件夹(`updateAlbum` 的 `parent`)**:受管相册(`local`)通过 `managedRelDir` 按父链维护 `DATA_DIR/albums/...` 层级目录,移动任意相册时 `relocateManagedAlbum` 会同时把该子树中全部 `local` 受管相册在 VPS 上的源文件夹搬移到目的文件夹并同步更新子树内全部 `local` 媒体与黑名单记录的 `storage_key`(含上层为挂载/WebDAV 相册、子孙为 `local` 受管相册的混合嵌套);挂载服务器目录(`mounted`)自身移动时不会实际移动服务器上的源文件夹,仅改变数据库 `parent_id` 层级链接与项目界面展示。
  - `deleteMediaByIds`:`purge=true` 才物理删除源文件;`block` 默认 `= !purge`,即未勾选删除源文件时把记录写入 `pgs_blocklist`(源文件保留)。「写黑名单 + 删记录」在同一事务里,物理删除在提交后执行,失败以 `{removed, failed[]}` 返回。扫描发现的"磁盘上已消失"的文件以 `block:false` 清理,不进黑名单。
  - `relocateExtFile`:把挂载相册(ext)里的文件真正移动到目标相册目录并返回新的 `{storageKey, filename}`,**由调用方在移动成功后再更新数据库**;用 `fs.link`+`unlink`(跨盘回落 `COPYFILE_EXCL`)保证不覆盖已有文件,失败直接抛错;目标或源相册为只读时抛 403。
  - **搬移串行化(v1.3.5)**:`relocateLocalFile` / `relocateExtFile` 外层包 `withMoveLock(row.id, ...)`,同一媒体 id 的搬移互斥;`moveNoOverwrite` 容忍 `unlink` 的 `ENOENT`(并发下另一请求已删源时,目标文件仍有效)。修复并发搬同一文件残留 nlink=2 孤儿硬链接。
  - **建目录回滚(v1.3.5)**:`createManaged` 先 `mkdir` 后 `insert`,insert 失败时 `rm -rf` 已建目录;`cleanName` 过滤 `\u0000-\u001f` 与 `\u007f`(NUL 曾触发 PostgreSQL 22021 → 500 并留孤儿目录)。
  - 删除挂载相册:只删挂载登记与 `ext` 记录,不动磁盘文件(`purge=true` 才物理删除);若其下挂有 `managed` 受管子相册则安全上移保留。**挂载根相册**(其物理路径之上没有别的挂载相册)只解除登记、不进黑名单;**挂载目录下的子文件夹相册**(DTO `mountSub=true`,判定见 `ancestorMountOf`)被删除时,**整个文件夹作为一条 `kind='folder'` 记录写入删除黑名单**(不逐个列出其中文件),原文件保留,扫描遇到黑名单中的目录直接跳过(不进入、不重建相册)。文件夹优先级高于文件:写入文件夹条目的同一事务里,删除黑名单中位于该文件夹内的文件条目与更深层文件夹条目;之后文件夹内路径不再单独写入黑名单(`deleteMediaByIds` 过滤)。`mountDir` 拒绝挂载位于黑名单文件夹内的目录。
  - 删除受管相册:`media=move` 把文件真正搬到父相册目录(根级则 `_inbox`)并更新 `storage_key`;`media=delete` 连文件删除;子相册(及其子树内全部 `local` 物理目录)上移。
- 扫描:`scanAlbum(code, recursive)`:读取目录(文件 `stat` 8 路受限并发)→ 子目录自动建嵌套相册(跳过 `.`/`@eaDir`/`#recycle`/`node_modules` 等)→ **跳过删除黑名单中的路径** → 新文件批量插入 `pending` 并入队 → `(size, mtime)` 变化的文件重新入队 → 消失/新增按 `(size, mtime)` 配对识别重命名(只改 `storage_key`,保留 id 与备注)→ 其余消失文件先打 `missing_at` 软删除标记(超过 7 天宽限期才真正清理);**消失的子目录同理按整棵子树处理**:先对子树内全部记录打 `missing_at`(同样受熔断保护),子树内所有记录都已缺失超过 7 天(或子树本无记录)才移除相册子树;目录在宽限期内回来则记录自动恢复。扫描互斥覆盖祖先/子孙:父相册(或子相册)正在扫描时,对子相册(或父相册)发起扫描返回 409→ **熔断**:消失比例超过 `SCAN_PRUNE_MAX_RATIO` 且记录数 ≥ `SCAN_PRUNE_MIN_COUNT` 时中止清理并报错(若根目录不可访问同样中止并保留记录)。状态在 `scanStates`(含 `added/removed/updated/renamed/missing/albumsCreated/error`)。
- `browseDirs(path)`、`detectMountRoots()`(**自动探测挂载起点**:允许范围内真实存在的根目录 + 读取 `/proc/self/mountinfo` 得到的位于允许范围内的挂载卷,过滤 proc/tmpfs/overlay 等伪文件系统与数据目录内部挂载,附 `fstype` 与 `statfs` 磁盘空间,最多 64 项;非 Linux 或读不到挂载表时只返回根目录)、`assertMountAllowed(abs)`(async,先 `realpath`;受 `ALLOWED_MOUNT_ROOTS` 约束,留空时只允许数据目录与 `/photos /mnt /media /srv /home /volume1`)、`scanAllMounted()`(`SCAN_INTERVAL_MIN` 定时器调用)。

### 6.7 `storage/index.ts`
`driverFor(code)` 返回 `StorageDriver{put,open(range),stat,remove,localPath}`;`materialize(code,key)` 返回可读的本地路径(WebDAV 会下载到 tmp,调用方负责 `cleanup()`);`moveFile` 处理跨设备 rename;`isStorageCode`。
- `local` key 解析后必须仍在 `DATA_DIR` 内(防穿越)。`ext` 要求绝对路径。
- WebDAV 驱动 `put` 不删除源临时文件(便于复用本地副本生成派生图);`open` 用 `Range` 取流,服务器忽略 Range 时在本地截取;写入前逐级 `MKCOL`。
- **WebDAV 相册(`albums.ts`)**:`mountWebdav`(验证连接 + 目录 → `registerMount` 登记连接 → 建 `kind=managed, storage=webdav` 相册,默认只读)、`scanDavOne`(按 `PROPFIND Depth:1` 递归同步:新增入队、`(size,mtime)` 变化重处理、消失先软删除并有 7 天宽限、子目录映射为子相册、远端目录消失则清理子相册)。`scanAllMounted` 定时扫描最上层 WebDAV 相册。只读 WebDAV 相册拒绝上传/新建子相册/物理删除;在可写 WebDAV 相册下新建子相册会同步 `MKCOL`。删除黑名单对 webdav 键同样生效。

### 6.8 `media/*`
- `types.ts`:`detectKind(filename)`(扩展名白名单,见 §9)、`safeName`、`randomId`。
- `upload.ts`:`parseUpload(req)` → `{files:[{name,mime,tmp,size,hash,truncated}], fields}`;受 `MAX_UPLOAD_MB` 限制。
- `chunks.ts`(**大文件分片上传**,v1.5.8):`initChunked({owner,filename,size,mime})`(校验 `MAX_UPLOAD_MB`/剩余磁盘/全局会话数 ≤200 且**单用户 ≤8**,`init` 内部串行化防并发穿过配额;会话另有创建后 24h 硬上限,创建 `DATA_DIR/tmp/chunks-<24位hex>/meta.json`,返回 `{uploadId,chunkSize,total}`,分片大小 = `UPLOAD_CHUNK_MB`)、`saveChunk`(原始二进制流式写 `.w-*` 临时名,长度必须等于应有大小才原子改名为 `p<6位序号>`,同序号重传幂等,可乱序)、`chunkStatus`(已收序号,断点续传)、`assembleChunks`(缺片 409 `chunks_missing`;按序拼接 + SHA-256,边拼边删分片,返回 `UploadedTmp` 交给 `ingestOne`,与普通上传共用去重/入库/派生流程)、`abortChunked`。会话只属于创建者(他人访问一律 404);`ready.ts#cleanTmp` 启动时全清、之后每小时清理 6h 无活动的 `chunks-*` 目录。
- `frame.ts`(**视频截图**,v1.5.9):`extractFrame(row,user,{token,time})` 前端传来播放器真实 `currentTime`(超出片尾回退到末帧附近),`materialize` 原视频后以 `ffmpeg -ss <t> -i <原视频> -map 0:v:0 -frames:v 1 -c:v png`(不缩放、PNG 无损、帧精确)抽取,5 分钟超时,受独立并发闸(≤2)限制,结果暂存 `DATA_DIR/tmp/frame-<token>.png`;`saveFrame(token,user,album)` 计算 SHA-256 后复用 `resolveTarget` + `ingestOne(duplicate:'keep')` 入库(只读挂载相册 403,失败时暂存保留可改选别的相册);`cancelFrame(token,user)` 杀 ffmpeg 并删除残留(任务先于登记取消时留墓碑)。token 由前端生成(`[a-z0-9]{16,40}`),任务只属于创建者;未保存的截图 30 分钟后自动清除。文件名 `frameFilename()` = `<视频名(无扩展名)>_抽帧截图_<HH-MM-SS.mmm>_<YYYYMMDD-HHMMSS(站点时区)>.png`。
- `ingest.ts`:
  - `resolveTarget({album,dir,storage}, actor)` → `{album,storage,dirKey}`(`actor` = 发起请求的用户 / null 游客 / `"internal"` 仅后台任务复查):非 internal 时目标相册必须对 actor 可见(不可见 = 404,不回显相册名);`dir=` 下新建子目录/子相册需 `album.mount`。`dir` 必须落在已挂载相册根目录内(不存在的子目录自动创建并生成嵌套相册);`album` 为挂载相册则写入该目录;受管相册沿用相册自身存储代码(与显式 `storage` 冲突时 400);都不给则写入 `albums/_inbox`(`storage` 默认 `local`)。
  - `ingestOne(file, target, {user,note,duplicate,keepName?})`:去重(同相册同 hash,`duplicate=skip` 默认)→ 唯一文件名(默认同名自动加 `-4位随机` 后缀;`keepName=true` 即上传 UI「保留原文件名」时**绝不改名**,同名已存在 → 该文件返回 409 冲突错误,不覆盖) → 放入存储 → 插入 `pending` → `enqueue(id, priority)`。返回 `{status: created|duplicate|error, id, link, ...}`。
    - **入库串行化(v1.3.5)**:外层包 `withHashLock(hash:albumId, ...)`,同一 `(hash, 相册)` 的入库互斥,消除"先查后插"的并发竞态(20 路并发同一文件曾入库 2 条)。未加数据库唯一约束,因为 `album_id` 可为 NULL 且历史数据可能已有重复。
  - `collectFiles / copyToTmp`:服务器路径导入使用。
- `probe.ts`:解码前轻量探测 `probeMedia(id)` 与 `metaForRow(row)`——只读文件头(**JPEG / PNG / 经典 TIFF 先走 `headers.ts` 精确探测**:JPEG 沿段链跳到 SOF、PNG 读 IHDR、TIFF 读第一页 IFD,不受 256KB 限制也不 mmap;其余常规图片 256KB Buffer 交给 `sharp().metadata()`、BMP 读前 26B 头、HEIC 扫描 `ispe` box),**绝不解码整图,也不为探测下载 WebDAV 远程文件**(无本地副本的 WebDAV 文件按 `size + mime` 低置信度估算)。**尺寸已知**且超出有效像素上限(`limits.ts#pixelCapMp`:流式安全图取 `max(MEDIA_MAX_INPUT_MP, MEDIA_MAX_STREAM_MP)`,其余取 `MEDIA_MAX_INPUT_MP`;**手动重试的任务 `isForced(id)` 放宽到 20000 / 5000MP**)或有效内存上限(`hardLimitMB`:自动 = `MEDIA_MAX_EST_MB`,手动重试 = 物理内存上限)时返回 `reject`(`[LIMIT]` 前缀);**尺寸未知**(只能按文件大小反推)时**绝不拒绝**,估算压到软预算改为独占启动,由 `processMedia` 读到真实尺寸后再用真实估算把关。
- `headers.ts`:纯函数(无项目内依赖)。`jpegInfo/pngInfo/tiffInfo/rasterInfo(read)` 返回宽高、位深、分量、渐进/隔行位与 **`streamSafe`**(基线 JPEG SOF0/1 8 位 1/3 分量;非隔行 PNG;经典 TIFF 条带或瓦片 ≤32MB 且非 CMYK、8/16 位)。判不准一律 `streamSafe=false`(保守沿用旧估算)。`rasterInfoFile(path)` 用 fd 读,供 `probe.ts` 与 `derive.ts` 共用。
- `estimate.ts`:纯函数 `estimateMemory(meta, stage)` 按「格式布局(流式 / 渐进隔行 / CMYK)× 百万像素 × 位深」估算工作集 MB,低置信度(`low`)自动 ×1.5;`meta.streamSafe` 为真(已校验逐行流式解码)且为单帧流式布局时,取旧系数与 `LARGE_STREAM_COEFS[stage]`(derive:固定 210MB + 0.25MB/MP;hd-miss:330MB + 0.25MB/MP;依据:158MB / 490MP 真实艺术扫描 JPEG 峰值 RSS 239MB,与 200MP 合成图 234MB 几乎相同——内存与像素数基本无关)中较小者并在结果上置 `streamSafe`(**小图估算不变**,只有大图受益);`limitMessage` / `pixelLimitMessage` 生成 `[LIMIT]` 文案(自动处理的文案提示可点「重新处理」放宽;手动重试仍装不下的文案写明物理上限与需要的内存);导出 `NON_CORRUPT_ERROR_PREFIXES = ["[LIMIT]", "[INTERRUPTED]"]`。
- `limits.ts`(**超限分层策略**,v1.6.6):自动处理(上传 / 扫描)保守,用户手动「重新处理」放宽,仍装不下才失败。`pixelCapMp(streamSafe, force)`:自动 = 流式安全图 `max(MEDIA_MAX_INPUT_MP, MEDIA_MAX_STREAM_MP)` / 其余 `MEDIA_MAX_INPUT_MP`;`force` = 流式安全 `FORCE_STREAM_MP`(20000)/ 其余 `FORCE_BUFFERED_MP`(5000)。`hardLimitMB(force)`:自动 = `MEDIA_MAX_EST_MB`(0 = 管理员显式关闭则永不限制),`force` = `max(MEDIA_MAX_EST_MB, physicalCeilingMB())`,`physicalCeilingMB()` = 容器内存 ×90% − 进程基础占用(`config.media.derivation`)。`markForce(ids)` / `isForced(id)` / `clearForce(id)`:手动重试标记,**只存内存、6 小时 TTL**(重启后恢复保守策略),`processMedia` 成功 / `[LIMIT]` 失败 / `rejectMedia` 时清除,普通失败的指数退避重试期间保持。强制任务在 `Scheduler` 里照常「估算超预算 → 空闲时独占启动」,不会与其它图片任务并行。
- `derive.ts`:导出 `processMedia(id)`(队列 runner,流程见 §7.2)、`rejectMedia(id, reason)`、`derivedPath(id, 'thumb'|'preview')`、`removeDerived(id)`(同时 `invalidateHd` 与 `invalidateVideoCache`)、`hintLocalCopy(id, file)` / `localHintFor(id)` / `dropLocalHint(id)`、`heicToJpeg(file, interactive?)`、`bmpInput(file)`(优先调 `ffmpeg` 文件进文件出转临时 PNG,回退 `bmpToPng`)。模块加载时设置 `sharp.cache(false)` 与 `sharp.concurrency(config.media.sharpConcurrency)`(`SHARP_CONCURRENCY`);内部有 `heicGate`、`heicHdGate`(交互式 HD 独立容量)与 `videoGate`。
- `bmp.ts`:`isBmp(filename)`、`decodeBmp(buf)` → `{data: RGBA Buffer, width, height}`;支持 BI_RGB 1/4/8/16/24/32 位与 BI_BITFIELDS 16/32 位,不支持 RLE(抛错 → 记录 `failed`),作为无 `ffmpeg` 时 `bmpInput` 的回退。
- `compat.ts`(**视频兼容播放**,详见 §6.10 末段):`compatStatus(row, stat, kind, prepare, onStart?)`(永不阻塞,返回 `idle|queued|running|ready|failed|disabled` + 进度)、`resolveCompatFile`、`describePlayback(row)`(详情接口的 `playback`)、`invalidateCompat(id)`(经 `faststart.onVideoInvalidate` 钩子在删除/替换/重处理时终止任务并清理)、`sweepCompatCache()`、`compatInfo()`(`/status.videoCompat`)。判定逻辑是 `lib/playback-plan.ts` 的纯函数 `planPlayback()`。
- `corrupt.ts`:见 §6.13。`fetch-url.ts`:见 §8.4 的 `/media/upload-url` 与下方「直链上传的类型判定」。
- **直链上传的类型判定**(`fetch-url.ts#downloadToTmp` + `sniff.ts`):① 文件名取 Content-Disposition → URL 最后一段 → 查询参数里带扩展名的 `filename/name/...`,**允许没有扩展名**;② Content-Type 只在「明确非媒体」(`text/*`、json/xml/pdf/zip/m3u8、`font/*`)时直接拒绝,其余(含缺失、`application/octet-stream`、未知)一律下载;③ 下载中凑满 512 字节就嗅探:既无可信扩展名、类型也不是 image/video、魔数又识别不了 → 立即中止(不下载整个文件);④ 最终扩展名:魔数识别结果优先(无扩展名则追加、图/视频种类冲突则替换),ISO-BMFF 家族(mp4/mov/m4v/3gp)文件头近似,此时信任远端 Content-Type;嗅探不出才回退 Content-Type 映射;⑤ 请求头为浏览器 UA + 同源 Referer,被 400/401/403/405/416/418/429 拒绝时换「Range: bytes=0-」方案重试同一跳;下载中 30 秒无数据即中断。
- `metadata.ts`、`png.ts`、`webpmeta.ts`、`ai.ts`:见 §7.3。
- `service.ts`:`listMedia`(游标分页、可见性、范围、搜索)、`getVisible`、`canSee`、`mediaDetail`、`updateMedia`、`batchAction`(`reprocess` 会 `markForce`)、`reprocessFailed`(先读失败原因再清空;`[LIMIT]` / `[INTERRUPTED]` 的文件标记强制重试并排在队尾,返回 `{total,limited,interrupted}`)、`baseUrl`、`hostTrusted`。

### 6.9 `keys.ts`
`createKey({key?,label?,expires:'never'|'24h'|'custom',ttlHours?,createdBy})`(**全局密钥**;相同密钥重复提交 = 更新标签与有效期)、`createFileKey({mediaId,label?,expires,ttlHours?,createdBy})`(**单文件临时密钥**:随机生成、永不覆盖已有密钥、明文入库、每文件 ≤50 条)、`listFileKeys(mediaId)`、`deleteKeysForMedia(ids)`(`albums.ts#deleteMediaByIds` 调用)、`listKeys`(含 `scope: global|file`、`filename`)、`deleteKeyById`、`deleteKeyByValue`、`verifyKey(key, countUse, mediaId?)`(过期即惰性删除;**全局密钥对任何文件有效,单文件密钥只对其绑定的 `mediaId` 有效**,不传 `mediaId` 只认全局密钥)、`purgeExpiredKeys()`(每小时定时,顺带清理已不存在文件的遗留单文件密钥)。全局密钥明文只在创建响应里出现一次;单文件密钥明文管理员可随时查看。

**全局密钥 ↔ 单文件密钥互斥**:`key_hash` 全表唯一,全局密钥不能与「仍在有效期内(含永久)」的单文件密钥同值(自定义值 → 409 `conflict`;自动生成撞上 → 重新生成);同值的单文件密钥已过期则先清除再创建;单文件密钥生成时若与任何已有密钥同值则重新随机。

### 6.10 `files.ts`
`serveMedia(req, id, variant, user)`,`variant ∈ thumb|preview|file|stream`,实现 §4.3 的授权表;无效密钥限流通过 `router.ts#clientIp(req)` 取客户端 IP(遵守 `TRUST_PROXY`);派生图带 `ETag`、`Last-Modified` 与 `Cache-Control`(游客可公共缓存,登录态 private);派生图未生成时返回占位 SVG(`x-pgs-state: processing`,不缓存)。
- **原文件与视频在线播放(HTTP Range + MP4 Fast Start)**:
  - 支持普通 `GET`(200)、`HEAD`(200/206,零流开销)及单段 `Range`(`bytes=start-end`、`bytes=start-`、`bytes=-suffix` → `206 Partial Content`,非法或越界返回 `416` + `Content-Range: bytes */<size>`);带 `Accept-Ranges: bytes`、`X-Accel-Buffering: no`、`Cache-Control`(`stream` 为 `private, max-age=3600, no-transform`,允许浏览器稀疏 206 缓存;原文件接口为 `private, no-store, no-transform`)、`Content-Range`、`Content-Length`、`ETag`、`Last-Modified`,并兼容 `If-None-Match`(304)与 `If-Range`(匹配时 206,不匹配时回退 200 全量);流式输出支持背压并在客户端断开(`AbortSignal`/`cancel`)时立即 `destroy()` 底层文件句柄或 S3 流。
  - `variant === "file"`(`/f/:id?key=` 与 `/media/:id/file`)始终返回未经修改的原始文件字节;`variant === "stream"`(`/media/:id/stream`)对 MP4/M4V/MOV 自动通过 `media/faststart.ts#resolveVideoPlaybackSource` 解析/生成 `moov` 位于 `mdat` 之前的 Fast Start 派生缓存文件(`DATA_DIR/cache/video/<id前2位>/<id>.<ver12>.faststart.mp4`,响应头 `x-pgs-faststart: hit|miss|coalesced|native|fallback`),已符合 Fast Start 的原视频直接标记 `native` 免重复处理,FFmpeg 不可用或异常时自动回退原视频。
  - **非标容器 patched 模式**:`moov` 已在 `mdat` 之前但容器非标(典型:`Twitter-vork muxer` 的 `ctts` v1 有符号负偏移 + `cslg` + 缺失 `edts/elst`,会让 Safari/WebKit 等解复用器 PTS 跳变、画面定格或无法起播)的 MP4,`faststart.ts` 读取 `moov`(≤32MB)交给 `media/moovpatch.ts#normalizeMoov` 做**等长**规范化(`ctts`→v0 并平移、插入标准 `edts/elst`、移除 `cslg`/`iods`,余量用 `free` 补齐;无法补齐时退化为 `cslg`→`free` 原地改名),`resolveVideoPlaybackSource` 返回 `kind:"patched"`(`x-pgs-faststart: patched`,ETag 标记 `-mp-`)。`files.ts#patchedStream` 对 `[moov.offset, moov.offset+moov.size)` 输出修补后的 moov、其余字节直读原文件,因此 `mdat` 偏移与全部 `stco/co64` 保持有效,**无需拷贝 GB 级 `mdat`、不占用 `cache/video/`**。≤128MB 的文件优先走 FFmpeg 重封装(顺带重新交织音视频),失败回退 patched。
  - **开放式 Range 裁剪与拉模式背压(仅 `stream`)**:浏览器 `<video>` 的 `Range: bytes=start-` 由 `media/mp4.ts#clampOpenRange` 裁成有界窗口——起播(`start=0`)取 `max(4MiB, moovEnd+512KiB)`(`moovEnd` 来自 patched/派生/原文件的布局登记,未知取 16MiB,保证单次请求拿到完整 moov 与首块音视频),Seek/续读(`start>0`)钳制为 4MiB(`SEEK_CHUNK_BYTES`),`bytes=a-b` 与 `bytes=-N` 严格按请求返回,`/f`、`/file` 原文件下载不裁剪;浏览器消费完一个窗口会自动续发下一段 Range,拖动/Scrubbing 时每条请求最多多传一个窗口。`toWeb()` 为拉模式:源流先 `pause()`,`pull()` 才 `resume()`,队列满即暂停,文件读取水位 64KB。
  - **播放源一致性与缓存保护**:① `If-Range: "<id>-orig-…"` 续传时,即使派生文件/patched 刚就绪,本次仍用原文件响应 206(同一次 `<video>` 会话不混用 `stco` 偏移,也不因 ETag 不匹配退化成 200 全量);② `evictVideoCache(keepKey)` 淘汰时跳过刚生成的条目,且源文件大于缓存容量上限时不生成派生副本(非标容器回退 patched,其余回退原文件),杜绝"刚生成即自删 → `ENOENT` 500";③ 所有 `ffmpeg`/`ffprobe` 子进程通过 `config.ts#childEnv()` 清空 `LD_PRELOAD`(容器为 Node/sharp 预加载的 jemalloc 不注入外部二进制);④ `/status` 的 `tools.ffmpeg|ffprobe` 由 `media/metadata.ts#probeTools()` 提供(缓存 60s、超时 15s、失败重试一次,`ready.ts` 启动时预热)。
  - **Range 被上游吞掉的自检**:浏览器 `<video>/<audio>`(`Sec-Fetch-Dest: video|audio`)的 GET 一定带 `Range`(Chrome/Firefox `bytes=0-`,Safari `bytes=0-1`)。`media/mp4.ts#isMediaElementMissingRange` 判定「媒体元素请求却无 Range」,`media/playback.ts#noteStreamRequest` 计数并(限频 10 分钟一次)`console.warn`,该响应加头 `x-pgs-range: missing`;`/status.playback.rangeVerdict` 为 `ok|range-stripped|unknown`(最近 30 分钟出现过缺 Range 即 `range-stripped`)。**排查方法**:`node scripts/check-range.mjs <站点URL> --origin-ip <源站IP>` 对比公网域名与源站直连,谁先返回 200 谁就是吞 Range 的层(经验:带正确 ETag 的 `If-None-Match` 也得不到 304 ⇒ 反代整站剥离了条件/Range 头,典型是 Nginx `proxy_cache`;宝塔 `/www/server/nginx/conf/proxy.conf` 在 http 级默认 `proxy_cache cache_one`,面板里缓存开关显示关闭也不会覆盖,站点须显式 `proxy_cache off;`)。
  - **视频兼容播放(浏览器解不了的视频,v1.5.5)**:`<video>` 能否出画面取决于「容器 + 视频编码 + 像素格式 + 音频编码」,而非扩展名。典型故障:**MKV + HEVC Main10(10-bit)+ AAC**——ffprobe 元数据正常、音频能解码、进度条照常走,但没有视频解码器,画面只剩封面图且**不触发 `error` 事件**。处理链路:
    1. **规划**(`lib/playback-plan.ts#planPlayback`,纯函数,有单测):依据 `meta.video`(`videoCodec`/`pixelFormat`/`audioCodec`)+ 扩展名/MIME 给出降级阶梯 `ladder`(`direct` 原文件 → `remux` 无损转封装为 MP4 → `h264` 转 H.264 8-bit+AAC)与每级的 `canPlayType` 探测串 `checks`。MP4/MOV/M4V/WebM + 常见编码走 `direct`;MKV/AVI/TS 等容器走 `remux`;H.264 10-bit/4:2:2、MPEG-4 ASP、WMV、ProRes、HEVC RExt、MKV 内 VP8 等浏览器普遍没有解码器 → 只给 `h264`;音频是 AC-3/E-AC-3/DTS/TrueHD/PCM 等 → 即使是 MP4 也不 `direct`,走 `remux`(音频转 AAC)。HEVC/VP9/AV1 属「看浏览器」:`checks` 里带探测串,由浏览器决定是否跳过该级。元数据缺失时按容器猜,保证总有兜底。
    2. **详情接口**返回 `playback{ladder,checks,reasons,compat,videoCodec,audioCodec,bitDepth,…}`;`compat=false`(无 ffmpeg 或 `VIDEO_TRANSCODE=false`)时阶梯只剩 `direct`。
    3. **兼容格式生成**(`media/compat.ts`,后台异步,不阻塞请求):`GET /media/:id/playback?variant=remux|h264&prepare=1` 启动并返回 `{status,progress,error,url}`,浏览器轮询;`remux` = `-c copy`(HEVC 加 `-tag:v hvc1`,音频 AAC/MP3 直通否则转 AAC);`h264` = libx264 `veryfast` CRF 23 High 8-bit yuv420p、最高 1080p、音频 AAC 立体声、HDR(PQ/HLG)先尝试色调映射到 SDR(ffmpeg 无 zscale 时自动退回普通转换)、ffmpeg 以较低优先级运行并带「无进度 180s 强杀」看门狗,进度来自 `-progress`。H.264 转码受独立并发门 `VIDEO_TRANSCODE_CONCURRENCY`(默认 1)限制,排队/运行任务总数 ≤32;同 `(id,ver,kind)` 合并;失败按 5s×2ⁿ 退避(上限 60s),`prepare` 在退避期内只返回失败原因。
    4. **播放**:`/media/:id/stream.mp4?t=…&v=remux|h264` 输出派生 MP4(同样走 Range/ETag/开放式 Range 裁剪,响应头 `x-pgs-faststart: compat-remux|compat-h264`,ETag 前缀 `c-remux`/`c-h264`);未就绪返回 `409 compat_not_ready`(带 `Retry-After`)。原文件始终只读、字节不变。
    5. **浏览器侧**(`components/useVideoPlayback.ts`):按 `canPlayType` 选阶梯起点;兼容格式准备期间展示进度;运行时三重兜底——`loadedmetadata` 后 `videoWidth===0`(只有音频轨可用)、播放 >1s 但 `getVideoPlaybackQuality().totalVideoFrames===0`、`MediaError` 3/4——自动沿阶梯降级到下一级;网络类错误(2)与最后一级仍失败才报错并允许重试。**新增格式时只需改 `planPlayback`,前端与服务端自动适配。**
    6. **缓存**:派生文件与 Fast Start 派生同目录同版本号 `ver`,与其各自独立计容(上限相同,见 §10.2),按**最近访问**做 LRU 与 TTL(默认 `HD_CACHE_TTL_DAYS`=7 天;**v1.5.6 起每个视频可单独设置留存时间**:`pgs_media.compat_retention_days`,`null`=默认、`0`=永久、1~3650 天;设置经 `PATCH /media/:id {compatRetentionDays}`(`media.edit`),生效值缓存在 `compat.ts` 的 `st.retention`(首次使用索引时从库加载),`getCompatFile` 与定时 `sweepCompatCache`(每小时)按各自 TTL 清理;永久留存的派生不过期,容量超限时排在 LRU 最后淘汰;详情接口对有编辑权限的用户返回 `compatRetention{days,defaultDays,files[{variant,size,lastAccess,expiresAt}]}`);原视频删除/替换/重处理由 `invalidateVideoCache` 钩子终止进行中的转码并清理。`/status.videoCompat` 暴露文件数/体积/运行与排队数/统计。

### 6.11 `queue.ts`、`admission.ts`、`pressure.ts` 与 `ready.ts`

**单点准入调度(`admission.ts` + `queue.ts`,状态在 `globalThis.__pgsQueue2`)**
- `enqueue(id, priority = false)`:`priority=true` 插队到最前;任务类别(`image|heic|video`)与内存估算由解码前的轻量探测补全;同 id 去重;若该 id 正在运行,登记进 `dirty`,运行结束后自动补跑一次;若该 id 正处于失败退避等待,则取消退避定时器并立即重新入队。失败重试期间(1s/4s/16s)id 记在 `retryTimers`,`idle()` / `idleIds()`(`upload?wait=1`)据此判断「还没处理完」,不会在退避窗口内提前返回;`cancelRetry(ids)` 供媒体删除后取消待触发的重试。
- **解码前轻量探测**:`pump()` 对队首窗口未探测的任务调用 `probeMedia(id)`(`probeLimiter(4)` 并发,不占解码内存预算);若探测返回 `reject`(超过有效像素上限或有效内存上限,见 §6.8 `limits.ts`;手动重试的任务按放宽后的上限探测),直接调 `rejectMedia(id, reason)` 写 `[LIMIT]` 失败并摘除,不进入解码。
- **单点准入(`Scheduler`)**:所有等待只发生在 `admission.ts` 一处,判定顺序固定为:
  1. **总并发与类别并发池**:`totalConcurrency`(`THUMB_CONCURRENCY`)且类别池未满(`image = THUMB_CONCURRENCY`、`heic = HEIC_CONCURRENCY`、`video = VIDEO_CONCURRENCY`),某类别满额时跳过队首继续挑选后面可运行的其它类别任务(消除 HEIC 阻塞 JPEG 的队首阻塞);
  2. **软内存预算(`MEDIA_BUDGET_MB`)与压力折扣**:并发任务估算内存总和 ≤ 有效预算;单个超软预算的大任务仅在当前无任何媒体任务运行时允许**独占启动**(`exclusive`);`MEDIA_BUDGET_MB=0` 时关闭预算约束;
  3. **老化防饥饿(aging)与交互式优先**:被预算阻塞超过 30 秒(`agingMs`)的队首大任务成为栅栏,阻止后来的小任务继续插队;交互式 HD 请求(`withHd`)优先于后台派生任务,支持 `AbortSignal` 断开取消与 15 秒超时(`503 hd_busy` + `Retry-After`),并用 `AsyncLocalStorage` 禁止同一调用链嵌套申请预算。
- **动态内存压力状态机(`pressure.ts` + `metrics.ts`)**:每秒读取 cgroup 工作集 `anon / limit`(无 cgroup 限制时取 `RSS / totalmem`):`<70% normal`、`70%~85% elevated`(有效预算 ×0.7)、`85%~93% high`(暂停 HEIC/视频/大图重任务,轻任务继续)、`>93% critical`(有任务运行时暂停新准入,空闲时仍放行最小任务以保证永不死锁);升级立即生效,降级需回落 5 个百分点并连续 3 次采样。
- **失败重试**:非 `[LIMIT]` 异常最多重试 3 次,间隔 1s / 4s / 16s;手动点击"重新处理"时重置 `attempts = 0`。

**初始化与崩溃回路保护(`ready.ts`)**
- `ensureReady()` 进程内只执行一次:`assertSecureConfig` → `runBootstrap` → 创建 `dirs` 全部目录 → `syncEnvAdmin` → **先执行 `await cleanTmp(0)` 清空遗留临时文件**(防止误删随后刚启动任务的临时文件)→ 扫描 `status='pending'` 记录:若 `processing_started_ms` 非空(说明上次进程在处理该文件时因 OOM/`SIGBUS` 崩溃中断),将 `attempts + 1`,达到 3 次则直接标记 `status='failed'` 且 `error='[INTERRUPTED] ...'` 不再入队(阻断无限崩溃回路),其余按 `created_at` 倒序最多 20000 条重新入队 → 启动 `startMetricsSampler()` 与定时任务。

### 6.12 `blocklist.ts`
- `blockedExtKeys()`:黑名单中 `storage='ext'` 的绝对路径集合(5 秒内存缓存,`invalidateBlocklist()` 失效),扫描时用于跳过。
- `addToBlocklist(rows, user)`:把即将删除的 `pgs_media` 行写入黑名单(同 `(storage,key)` 已存在则忽略),并冗余保存相册代码。
- `listBlocklist()`:按创建时间倒序返回,`leftJoin pgs_albums` 带出当前相册名;每项附 `folder`(文件夹条目 `{files,albums,size}` 摘要,普通文件为 `null`),不返回 `meta`。
- **文件夹条目**(`FOLDER_KIND='folder'`,无需改表):`storage='ext'`、`storage_key`=文件夹绝对路径、`filename`=相册名、`album_id`=原父相册、`meta.folder`(`FolderInfo`:原相册代码/名称/父相册/可见性/只读/排序/文件数/总大小/相册数)。`unblock(id)` 遇文件夹条目走 `unblockFolder`:校验目录仍在且被某个已登记挂载覆盖 → 事务内删除该条目及其内部残留条目 → 以原代码(冲突则新代码)、原父相册(缺失则回落到物理上级挂载相册)重建挂载相册 → 后台 `scanAlbum` 重新索引全部内容(含曾单独被排除的文件与子文件夹相册),返回 `{id,albumId,albumCode,folder:true}`。`purgeBlocked` 对文件夹条目 `fs.rm` 递归删除整个文件夹(同样要求可写挂载,且拒绝删除挂载根目录);`pruneMissingBlocked` 对文件夹条目按「是否为目录」检测。`blockedFolderRoots()` / `nestedBlockIds(dir)` 供 `albums.ts` 使用。
- `unblock(id)`:校验源文件仍存在 → 重新插入 `pgs_media`(`status=pending`,沿用原相册/备注/元数据)→ 删除黑名单行 → `enqueue(id, true)` 重新生成缩略图;源文件缺失抛 `source_missing`,已存在同路径记录抛 409。
- `pruneMissingBlocked({force?})`:**自动清理源文件已不存在的黑名单记录**(源文件都没了,谈不上「解除」;典型:挂载相册里被排除的文件后来在服务器上被直接删掉)。`ready.ts` 启动 60 秒后跑一次,之后每 `BLOCKLIST_PRUNE_INTERVAL_MS`(10 分钟)一次;定时模式需**连续 2 次**检测确认缺失才删(内存计数 `__pgsBlockPrune.strikes`),`POST /blocklist/prune`(设置页「清理失效记录」)`force` 一次即删。保护:只认 `ENOENT/ENOTDIR` 为缺失(权限/IO 错误一律保留);`ext` 记录所属挂载根目录不可访问或是**空目录**(疑似磁盘没挂上)时整个挂载下的记录跳过;`webdav` 不检测(网络错误无法与「不存在」区分)。返回 `{checked,removed,skipped}`。
- `purgeBlocked(id)`:物理删除源文件并移除黑名单行。`ext` 文件按**源文件路径**匹配已登记的挂载(取最深一层)判断只读;匹配不到(登记已移除)同样拒绝。
- 唯一约束冲突统一用 `@/db` 的 `isUniqueViolation()` 判断(兼容 PG `23505` 与 SQLite `UNIQUE constraint failed`)。
- 刻意不 import `albums.ts`(避免与 `albums.ts → blocklist.ts` 形成循环依赖)。

### 6.13 `media/corrupt.ts`(疑似损坏文件)
- `noteUploadActivity()`:每次入库(含失败)调用,重置自动清理倒计时。
- **非损坏错误硬性排除**:凡是 `error` 以 `[LIMIT]`(像素或内存估算超限)或 `[INTERRUPTED]`(处理多次中断)开头的记录,属于资源限制或运行中断而非文件损坏,`corruptSummary()`、未指定 `ids` 的 `purgeCorrupt()` 与定时 `sweep()` 均将其排除,**绝不自动物理删除用户原文件**。
- `corruptSummary(limit)`:返回 `{count, items[≤limit], autoPurgeHours, purgeInSec}`。
- `purgeCorrupt(ids?, {physical})`:**仅 local** 且 `physical`(路由里 = 调用者具备 `media.purge`;自动清理恒为 true)才连源文件删除(不进黑名单);WebDAV(用户云盘)、挂载目录(ext)与无 `media.purge` 时一律只删登记、**写入删除黑名单**(`block:true`),不动用户文件——否则源文件仍在磁盘上,下次扫描会重新入库并再次失败,形成无限循环。可在「设置 → 相册管理 → 删除黑名单」恢复或(管理员)彻底删除。
- `startCorruptSweeper()`:每 10 分钟检查,若「距上次上传 ≥ `CORRUPT_AUTO_PURGE_HOURS`」则自动清理真正的损坏文件;`0` 关闭。

### 6.14 `hd/*`(高清预览)

对外入口(`server/api/hd.ts` 调用):`requestHdToken(req,id,user,ip,w)`、`serveHd(req,id,user,ip)`、`recentSecurityEvents(limit)`、`userMarkCode(userId)`;`hdCacheInfo()` 由 `/status` 使用。

- `service.ts`
  - **宽度档位**:`hdWidths()` = `[1280,1600,1920,2560,3840]` 中小于 `HD_WIDTH` 的项加上 `HD_WIDTH`;`snapWidth(raw)` 吸附到不小于请求值的最小档(缺省取最大档)。
  - **令牌**:payload `{m:媒体id, s:"hd", u:用户id|null, w:宽度, exp}`,TTL `HD_TOKEN_TTL_SEC`(默认 90s);`checkHdToken` 校验 scope / 媒体 / 用户绑定。
  - **`serveHd` 流程与三路预算分流**:
    1. 验令牌(失败 → `hdStrike` + 403 `hd_token_invalid`)→ `guardHd(...,'serve')` → `loadVisibleImage`(`HD_COLS` 列投影,排除大字段,并检查 `row.missingAt` 与相册可见性)→ `versionOf(row)`(原文件不存在 → `invalidateHd` + 404);
    2. **游客水印成品磁盘缓存(`cache/hd/` 下带 `.<wmFp8>` 后缀的文件)**:当水印开启、请求者为未登录游客(`uid === null`)且域名可信(`!wmDependsOnHost() || hostTrusted(req)`)时,以 `id + ver + width + wmFingerprint(host)` 查找成品缓存,命中直接返回(零 sharp 解码/合成开销);
    3. **未命中成品缓存时按三路申请 `Scheduler` 预算**:
       - `hit`(无水印基图缓存命中):仅申请轻量水印阶段预算 `wmEst`,执行 `applyWatermark`;
       - `coalesced`(同图同尺寸已有请求正在 `convert`):先等待 `inflight` Promise 拿到基图(期间不重复扣减解码预算),再申请 `wmEst` 执行 `applyWatermark`;
       - `miss`(基图未命中):用 `metaForRow(row)` 估算解码内存(超 `MEDIA_MAX_EST_MB` 返回 413 `hd_too_large`),申请覆盖 `convert + applyWatermark` 的预算,`convert` 产生产物并写入缓存后调用 `res.adjust(wmEst)` 立即释放解码差额,再完成水印合成;游客可缓存请求异步写入 `putCachedWm`;
    4. 响应头含 `cache-control: private, no-store, max-age=0`、`x-pgs-cache: hit|miss|coalesced`、`x-pgs-wm-cache: hit|miss|off|skip-user|untrusted-host`、`x-pgs-wm`、`x-pgs-hd-width`、`x-pgs-animated`(`0` 静态 / `1` 动图:WebP、GIF、APNG / `degraded` 动画安全降级,降级时附 `x-pgs-degraded-reason`)。
  - **`convert`(静态图片与动态 WebP 分流)**:`materialize` 原文件 → `storage==='ext'` 的常规图片先 `COPYFILE_FICLONE` 复制私有副本防 `SIGBUS` → HEIC 走 `heicToJpeg(file, true)`(`heicHdGate`),BMP 走 `bmpInput(file)` → 通过 `media/webp.ts#probeWebpFile` 区分静态 WebP(`pages=1`,继续走原有 `sharp().rotate().resize().webp()`)与多帧动态 WebP(`pages>1`,走 `convertAnimatedWebp`:`sharp(src,{animated:true}).resize()` 作用于全部帧并保留帧数/帧延迟/循环次数/透明通道,`watermark.ts#applyWatermark` 在第一帧 `top:0,left:0` 合成水印);当动态图超出动画安全边界(帧数 `>300`、多帧总像素 `>HD_MAX_INPUT_MP`、多帧估算内存 `>MEDIA_MAX_EST_MB`、多帧编码失败)时,安全降级为带水印首帧静态预览(`x-pgs-animated: degraded`,且不污染正常 HD 缓存)。
  - **GIF / APNG 与动态 WebP 同样输出多帧动态 WebP**(按文件**内容**识别,不看扩展名):`media/gif.ts#probeGifFile` / `media/apng.ts#probeApngFile` 统计帧数与每帧延迟(≤10ms 规整为 100ms,与浏览器一致),多帧时走 `animatedOrDegrade`(与 WebP 相同的帧数 / 总像素 / 内存降级与 `anim_process_failed` 兜底)。GIF 由 libvips `animated:true` 整体缩放后编码;**APNG** 因 libvips 只读首帧,由 `convertAnimatedApng` 自行合成每帧完整画面(`renderApngFrames`,逐帧缩放后堆叠为 raw + `pageHeight` 编码,相邻近似帧被合并时同样回退无损 + 1LSB 微调保帧数)。`probe.ts#headerMeta` 对 GIF / APNG 用同一套块扫描给出真实 `pages`,所以内存估算与硬限制与动态 WebP 一致。`versionOf` 对 gif / png / apng 加缓存代数标签(`gif-anim-v1` / `apng-anim-v1`),升级后旧版「只有首帧」的 HD 缓存自动失效重建。
- `original.ts` + `origcache.ts`(**原图原画预览,v1.6.7,仅 admin**,流程见 §7.6.1):`requireOriginalView(user)` 是唯一的权限判定入口(`can(user,"original.view")`,该 perm 为 adminOnly,矩阵里不可授予);`originalInfo / serveOriginalTile / serveOriginalFile` 三个入口都先判称号再走 `loadVisibleImage` + `versionOf`。**不使用令牌、不接受下载密钥**,每个请求都按登录称号校验。大图切片由后台任务(`gate = limiter(1)` 串行 + `Scheduler.withHd` 内存准入 + `hardLimitMB(true)` 物理内存上限)用 sharp `tile({layout:"dz"})` 逐行流式生成到 `cache/orig/`;`origcache.ts` 负责缓存目录、`info.json`、LRU+TTL、按图失效。
- `cache.ts`:管理基图(`cache/hd/<id前2位>/`)与游客水印成品(与基图同在 `cache/hd/<id前2位>/`,文件名多一段 `.<wmFp8>`),共享 `HD_CACHE_MAX_MB` 容量上限、`HD_CACHE_TTL_DAYS` 过期时间与失效代数 `gen`(`invalidateHd(id)` 同步清理两类缓存)。
- `watermark.ts`:`buildLayer` 在常规尺寸下直接将旋转文字瓦片合成到 `W×H` 画布并单次编码 PNG;极小图(`W<pad` 或 `H<pad`)先在 `CW×CH` 画布合成,再 `extract` 裁回 `W×H`,避免 sharp 合成瓦片尺寸超过底图;`layerFor` 缓存 ≤24 个水印层(FIFO);登录用户奇数行叠加 `userMarkCode(userId)`(`U-XXXXXX`)。
- `guard.ts`:1 分钟滑动窗口限流 + 批量访问检测 + 封禁 + `logs/security.log`。

### 6.15 其余服务端文件速览

- `cgroup.ts` / `metrics.ts`:`readCgroup()` 解析容器 cgroup v2(`/sys/fs/cgroup/memory.current`、`memory.max`、`memory.stat` 的 `anon`/`inactive_file`)与 v1 回落;`startMetricsSampler()` 每秒采样更新 10 分钟峰值 RSS/anon、事件循环延迟(`perf_hooks.monitorEventLoopDelay`)与 `pressure.ts` 压力状态;`collectMetrics()` 供 `/status` 读取。
- `db/index.ts`:`DB_DRIVER` 选驱动;导出 `db`、`pool`、`dbKind`、`rawQuery(sql)`、`nullSafeEq(col,val)`、`pingDb()`、`closeDb()`。
- `db/bootstrap.ts`:`runBootstrap()` 幂等建表/索引与老库列升级(`PG_DDL` + `LITE_DDL` + `LITE_UPGRADE`)。
- `secret.ts`:`resolveSessionSecret()`、`isPlaceholderSecret()`。
- `rate.ts`:`hit(key, perMinute, message?)`、`count(key)`、`overLimit(key, perMinute)`;1 分钟滑动窗口,最多 20000 个键。
- `notices.ts`:`listNotices(user)`、`unreadCount`、`createNotice`、`updateNotice`、`deleteNotice`、`markAllRead`、`markRead`;表见 §5。

### 6.16 `archive/*`(压缩包上传解压 · 打包分享 · 横幅)
- `session.ts`:`initArchive(user, {filename(.zip), size, lastModified, album, storage, autoSub, duplicate})`:按 `sha256(用户+文件名+大小+修改时间)` 指纹查找 **24 小时内** 未完成的同一压缩包 → 命中返回已收分片 `received[]`(`resumed:true`),否则新建 `DATA_DIR/jobs/<jobId>/`(`data.part` 稀疏预分配 + `ok/<序号>` 标记);单用户未完成 ≤4、全站 ≤40;分片大小 = `UPLOAD_CHUNK_MB`(0 时用 50MB);体积受 `ARCHIVE_MAX_MB`、磁盘受 `MIN_FREE_DISK_MB` 约束。`saveArchiveChunk` 按偏移流式写入并严格校验长度,可并行/乱序/幂等;`completeArchive` 校验分片齐全后 rename 为 `archive.zip`,记录加密后的密码并转 `queued`。
- `zipfetch.ts`(**压缩包直链下载**,v1.6.11):`createZipFetchJob(user,{url,password?,album,storage,autoSub,duplicate,keepName})` 校验链接/目标/密码(每人下载中 ≤3、全站 ≤10)后登记 `kind=extract, status=downloading` 任务(`params.source="url"`、`params.url`;密码同样 AES-GCM 加密存 `params.pw`),入串行泳道 `zipfetch` 一次下一个;`media/fetch-url.ts#downloadArchive` 与图片/视频直链**共用 SSRF 防护**(逐跳解析固定公网 IP、重定向 ≤5、30 秒空闲超时),并校验:非 HTML、**文件头必须是 ZIP 魔数**(rar/7z/网页立即中止)、声明大小 ≤ `ARCHIVE_MAX_MB`、剩余磁盘 ≥ 体积 + `MIN_FREE_DISK_MB`(下载中每 128MB 复查)、声明长度与实收一致。落盘 `jobs/<id>/data.part` → 改名 `archive.zip` → 转 `queued` → `scheduleExtract`,之后与本地上传完全相同。下载失败 → 清理目录、任务 `failed`(`clearedAt` 立即写入,不可重试需重新提交);仅 `params.background=true` 时才发失败横幅。**不防范压缩包内容恶意**,界面只做「请使用可信来源」与「必须是标准 .zip」提示。
- `extract.ts#runExtract`(泳道 `extract`,一次一个包):zip.js 读中央目录(文件名按 UTF-8 标志 / 合法 UTF-8 / GB18030 解码)→ 过滤(目录、`__MACOSX`、点号开头、`Thumbs.db`、不支持类型、空文件计入 `skipped`)→ 加密包先 `checkPasswordOnly` 校验密码 → 逐个条目流式解到 `tmp/ex-*`(边写边算 SHA-256)→ `ingestOne`(**同名不同内容自动改名不覆盖,仅内容哈希相同才跳过**;`duplicate=keep` 时不跳过)。`autoSub=true` 时压缩包内文件夹逐层映射为同名子相册:受管相册 `createManaged`(同名已存在则复用),挂载相册则 `resolveTarget({dir})` 在服务器目录下建同名文件夹并建挂载子相册(UI 中链接显示);`false` 时全部放入当前相册。全部成功 → 删除压缩包、横幅 success;有失败 → 保留压缩包 24 小时(`retryExtract` 可重试,重试强制按哈希跳过已入库项)、横幅 error。
- `pack.ts`:`planPack` 按相册树展开(只含调用者可见的相册与文件,`includeSub=false` 仅本相册;子相册**默认只递归 `public`**,与 `shares.ts#sharedAlbumIds` 同口径,`includePrivate=true` 才含调用者可见的私有子相册;`createPack` 另要求 `original` 权限,因为打包读取的是原文件字节),**zip 内路径用相册显示名**(同级重名自动加 (2),非法字符替换为 `_`),不出现服务器目录/ID;选中文件打包放在压缩包根。`createPack` 校验磁盘后入泳道 `pack`,`runPack` 用 `zipwrite.ts` 写 `shares/<id>.zip.part` → rename,生成 24 字节随机 `token`,过期时间 `expireHours`(null=永久,最长 87600 小时)。`setShareExpiry` 从现在起重新计时;`expireShare` 删除文件、令牌置空、状态 `expired`、`cleared_at` 记录并写 `logs/jobs.log`(记录保留供设置页查看)。
- `zipwrite.ts`:**不压缩**(stored),1MB 读缓冲;CRC32 用 `zlib.crc32`,单遍写后回填本地头 CRC(不用 data descriptor,兼容性最好);自动 Zip64(单文件/偏移 ≥4GB、条目 >65535);密码 = WinZip AES-256(AE-2,PBKDF2-SHA1 1000 次 + 小端计数器 CTR + HMAC-SHA1 截断 10 字节)。
- `maintenance.ts`:启动 `recoverJobs`;每分钟 `sweepJobs`:24h 未续传的上传残留 → 删分片与记录;过期分享 → `expireShare`;保留满 24h 的失败压缩包 → 删除;孤儿目录/文件(>1h 无记录)→ 删除;陈旧记录与已确认横幅(30 天)→ 清理。
- 密码只以 AES-256-GCM(密钥由 `SESSION_SECRET` 派生)加密存于 `params.pw`,任何接口都不返回;DTO 仅暴露 `hasPassword`。
- 下载直链 `app/s/[token]/[[...name]]/route.ts`:免登录,HEAD/单段 Range,`attachment`,无效令牌按 IP 限流(`KEY_RATE_PER_MIN`),访问到期链接时惰性清除;仅 `start=0` 的请求计入下载次数。

### 6.17 `imagegen/*`(AI 生图工作台)

- `config.ts`:**多配置(profiles,≤20 个)**;`normalizeBaseUrl()` 只接受 http/https,无路径时补 `/v1`;`publicConfig()` 只回传每个配置的 `hasKey`/`keyHint`;`saveProfile/deleteProfile` 管理配置,`saveConfig`(旧接口)的 baseUrl/apiKey 作用于当前配置。更换服务器 origin 且未重新填写时清除该配置的旧 Key。允许内网地址(需 `imagegen` 权限才能配置,默认仅 admin)。
- `client.ts`:无参考图 → `POST {base}/images/generations`(JSON);有参考图 → `POST {base}/images/edits`(multipart,多图字段 `image[]`)。结果支持 `b64_json` 与 `url`(与接口不同源的 url 走带 SSRF 防护的 `downloadToTmp`)。不跟随重定向。
- `tasks.ts`:**按账户隔离**(见 §8.16);**参考图内容**:相册图片取服务端高清预览基图(`hd/service.ts#hdBaseForRef`,复用 HD 基图缓存,**无水印**、长边≤2048,取不到退回已生成的预览图,**绝不使用原文件字节**),上传图是用户自己的文件原样压缩;**上传参考图清理**(`sweepRefs`):被任务引用的 3 天后删、未被引用的 6 小时后删、删除任务时独占的立即删,启动 30 秒后、每小时、每次上传各清一次。**参数含义**:`n` = 每个请求出几张图(界面「每次生成」);`perRound` = 每个请求带几张参考图(界面「每个请求带参考图」,仅开启相册抽图时有效),两者不重复。任务在服务端执行,与页面无关。单任务并发 1~8,全局同时请求 ≤8;批次 ≤200;相册抽图按洗牌发牌(抽完一遍前不重复);仅对 429 自动退避重试;结果经 `ingestOne` 入库(默认未归类),**文件名 `模型名_YYYYMMDDHHmmss_6位随机.扩展名`**。**目标数** `targetCount`:累计张数 + 在途张数达到目标就不再发新请求(末批 n 自动收缩),未发出的批次直接移除。**备选配置** `fallbackIds`:主配置返回 401/402/403 或含「quota/余额/额度」等错误 → 本次运行内标记该配置不可用并顺序改用下一个(429 限流只对当前批次换配置);备选配置没有所选模型时改用其自填的第一个模型,实际使用的「配置 · 模型」记入 `item.via`。**删除记录可同时删文件**:任务卡「删除记录」在有结果图且有 `media.purge` 时弹出带勾选项的确认框「同时删除本地文件」,勾选则调用 `DELETE /imagegen/tasks/:id?files=1`(见 §8.16),并广播 `pgs:albums` / `pgs:changed` 刷新图库。**历史**:普通任务只保留最近 1+5 条(`HISTORY_KEEP`),更早的自动删除;**批量任务(`params.batch`)只在内存、不落盘、最多留 5 条**。前端 `studio/parts.tsx#ProcImg` 对「processing…」占位图(头 `x-pgs-state: processing`)静默重试,就绪后无感替换。上传的参考图存 `DATA_DIR/imagegen/refs/`,7 天过期。

### 6.18 `prompts/*`(Prompt 记录)

- **文件即数据源,不入库**:`DATA_DIR/prompts/<用户id>/<12位hex>.md`,front matter(`id/title/tags/parent/created/updated`,值为 JSON 编码)+ 原样正文。写入走临时文件 + rename;同账户写操作与导出经 `withPromptLock` 串行。
- **账户隔离**:路径只由 `ctx.user.id` 与校验过的 12 位 hex ID 拼出;删除账户时整目录清除。
- **分支**:`parent` 指向原提示词;读取时断开指向不存在记录或成环的引用。删除默认把分支上移一层,`?branches=all` 连同删除。
- **导出**:复用 `archive/zipwrite.ts#writeZip`;每棵分支树一个文件夹(内含 `.md`),根目录 `prompts.xml` 用嵌套 `<prompt>` 表达关系。
- **导入**:`.zip`(XML 优先,包内 XML 未引用的 `.md` 也导入)或单个 `.md`;`overwrite` 整库替换(先写后删),`merge` 不删除也不改写已有正文,同 ID 内容冲突另存为分支,重复导入结果不变。上限:文件 20MB、单条目 512KB、解压总量 64MB、每账户 2000 条、正文 32000 字、标签 20 个 × 30 字。
- **生图页联动**:提示词框下「从记录导入 / 保存到记录」(覆盖原条目、作为分支、新建独立);草稿字段 `promptId` 记住来源,清空文本框即解除。记录页「去生图」经 `components/prompts/handoff.ts`(sessionStorage)交接,只填提示词,其它生图参数不动。

### 6.19 `similar/*`(找相似:感知哈希)

- **算法(`lib/phash.ts`)**:thumb 小图 → 32×32 灰度 → 二维 DCT → 按 zigzag(低频→高频)去直流取系数,**每 64 个系数为一块,各块用本块中位数二值化**。因每块阈值只依赖自己,哈希的前 k 块就是完整的 64k 位 pHash:64 / 128 / 256 位的哈希可按公共前缀互相比较,所以位数随库规模 / 内存变化**无需迁移或重算旧数据**。参考 pHash.org / ImageHash(DCT + 中位数)与 Meta PDQ 的思路,做了「分块前缀」「粗筛 + 精排」「按环境分档降级」三点改造。
- **位数选择** `pickBlocks(图片数, 内存上限)`:≤15 万张 256 位;≤100 万张 128 位;更大 64 位;内存上限 <384MB 强制 64 位、<768MB 最多 128 位。判定阈值 `maxRatio(bits)`:64 位 0.22、128 位 0.24、256 位 0.26(距离 / 位数;无关图片约 0.5)。
- **索引器(后台,`startSimilarIndexer`,启动 30 秒后开始;媒体处理完成会唤醒)**:只读 thumb(WebDAV 外置派生图用 `fetchRemoteDerived`),不碰原文件。游标 `afterId` 轮询「status=ready 且无指纹」的图片;**AIMD 自适应批量**(4~48,定时器被拖慢 >250ms 即减半);转码队列忙 / 压力 elevated 时每批 ≤4 且间隔 5~10 秒;压力 high / critical 暂停 30 秒并释放内存索引;出错指数退避(≤2 分钟);无法解码的写 `bits=0` 不再重试,缩略图暂缺的下一轮再试;扫完一轮睡 5 分钟并清孤儿行。
- **查询 `rankSimilar(id)`** 三档:① **memory**(首选):内存索引每图 24 字节(8 字节 64 位前缀 + 16 字节定长 id),预算 = 内存上限 3%(夹在 8~96MB,典型 1GB 容器≈百万级),先按 64 位前缀汉明距离 ≤22 粗筛(每距离桶 ≤400),再取候选的完整哈希精排;② **stream**(降级):图片多到放不进预算 / 压力 high 时不建索引,从库里按主键分页(每页 4000)流式比较,常数内存,时间预算 2.5s(high 时 1.2s),超时 `partial=true`;③ **busy**:压力 critical 直接返回提示,不做任何计算。排名结果缓存 90 秒(仅缓存全局排名,**可见性过滤每次请求都重做**)。结果最多 200 张。
- **可见性**:`GET /media/:id/similar` 先 `getVisible` 校验基准图,再用 `media/service.ts#visibleMediaByIds` 对整份排名做相册可见性过滤后分页,游客 / 低权限账户看不到私有相册的相似图。按用户 / IP 每分钟 60 次限流。
- **前端**:详情页(`Viewer.tsx`)「图片详情」标题右侧两个按钮:**图生图↗**(需 `imagegen` 权限;`prompts/handoff.ts#sendRefToStudio` 写 sessionStorage 后跳 `/studio`,`ImageStudio` 把 `m:<id>` 设为唯一参考图——服务端用其**无水印高清预览**,不发送原图)与 **找相似↗**(`similar/state.ts#openSimilar`)。弹窗见 §13。


## 7. 关键流程

### 7.1 上传 / 入库
```
POST /media/upload  (multipart)   ← 大文件(> UPLOAD_CHUNK_MB)改走分片:init → PUT chunk×N → complete,合并后进入同一个 ingestOne
  parseUpload → 临时文件+sha256(体积上限 MAX_UPLOAD_MB,先查剩余磁盘)
  resolveTarget(album|dir|storage, actor)   ← 目标相册对 actor 不可见 → 404;目标为只读挂载相册时直接 403
  对每个文件(limiter(concurrency)): ingestOne
     去重 → uniqueKey → driver.put → INSERT pending → enqueue(priority)
  返回 {target:{album,albumName,storage}, summary, results[]}
  (wait=1 时用 idleIds 只等本次上传的文件处理完)
后台: probeMedia(id) 轻量探测 → Scheduler 准入 → processMedia(id) → status=ready
```
**保留原文件名**:上传对话框的复选框「保留原文件名,不自动重命名」(三种上传方式共用,偏好存 localStorage `pgs-upload-keepname`)对应 `keepName` 参数:勾选后文件名只做文件系统安全清洗(`safeName`),同位置已有同名文件时该文件失败并提示冲突,而不是加随机后缀。

上传的文件落在哪:响应 `target` 明确给出相册与存储;前端上传对话框在选择相册时显示"将保存到"的路径,每轮结束后在弹窗顶部以横幅提示"成功 N 个 / 已存在 M 个 / 失败 K 个"并提供跳转(不再追加在历史列表底部)。有失败项时自动清除已成功项、仅保留失败项,第二轮起按钮改为「继续上传」;直链上传(`/media/upload-url`)前端按每批 5 条逐批请求以展示进度,规则相同。未选择相册 → "未归类(收件箱)",登录用户在「全部」与「相册 → 未归类」中可见。全部文件失败时响应为 `ok:false` + HTTP 422。

### 7.2 派生图(`media/derive.ts#processMedia`)

任务在进入 `processMedia` 前已由 `probe.ts#probeMedia` 完成文件头探测与上限检查,并由 `Scheduler` 分配类别槽位与内存预算。

1. **列投影与启动标记**:按 `PROCESS_COLS` 查询必要列(不拉 `meta`/`search_text`),调 `invalidateHd(id)` 与 `invalidateVideoCache(id)`,写入 `processing_started_ms = Date.now()`。
2. **取得本地路径**:优先复用 `localHints`(上传到 WebDAV 时保留的本地副本),否则 `materialize()`。`finally` 中必定清理临时文件。
3. **图片**:
   - `storage === 'ext'` 的常规图片先 `copyFile(..., COPYFILE_FICLONE)` 复制到 `tmp/src-*` 私有副本,防止外部截断引发 `SIGBUS`。
   - HEIC 调 `heicToJpeg(file)` 转 JPEG Buffer;BMP 调 `bmpInput(file)`(优先 `ffmpeg` 文件进文件出转 `tmp/bmp-*.png`,失败回退内置 `decodeBmp`)。
   - **大图(艺术扫描,数百 MB / 数百 MP)**:基线 JPEG / 非隔行 PNG / 条带或瓦片 TIFF 在 `sequentialRead` + 一次性缩放下内存与像素数基本无关(300MP JPEG 实测峰值 RSS ≈270MB、935MB PNG ≈210MB),探测阶段按 `streamSafe` 走低内存通道,不再因「像素 × 2.2MB/MP」被误拒;渐进 JPEG / 隔行 PNG / CMYK 等无法流式的大图仍按整图缓冲估算,超硬限制以 `[LIMIT]` 失败并在错误信息里说明原因。`ext` 挂载文件的私有副本在临时盘剩余空间不足(< 文件大小 + `MIN_FREE_DISK_MB`)且为 JPEG/PNG/TIFF 时跳过复制、直接读原文件。读到真实尺寸后 `processMedia` 会用真实估算再把关一次(`[LIMIT]` 开头的错误不重试)。HD 同理:`streamSafe` 的大图像素上限放宽到 `max(HD_MAX_INPUT_MP, pixelCapMp(true))`,静态转换启用 `sequentialRead`。
   - **超限不再是「死胡同」(v1.6.6,`media/limits.ts`)**:`[LIMIT]` 只代表「自动处理的保守阈值挡住了」,不代表这张图处理不了。① 流式安全大图的像素上限单独放宽(`MEDIA_MAX_STREAM_MP`,默认 4000);② 流式估算按真实扫描图重标定(490MP ≈ 333MB);③ 用户点击「重新处理」(设置 → 系统状态底部按钮 `POST /system/reprocess`、详情页单文件重处理、`/media/batch reprocess`、CLI)时,`[LIMIT]` / `[INTERRUPTED]` 的文件被 `markForce`:像素上限放宽(流式 20000MP / 其余 5000MP)、内存上限放宽到物理内存(容器内存 ×90% − 基础占用),在队列里**独占启动**逐张处理,排在其它普通文件之后;④ 只有估算仍超过物理内存才再次以 `[LIMIT]` 失败,文案写明已放宽到多少 MB、仍装不下、需要更大内存的容器。普通失败(损坏 / 不支持)不放宽安全阀。
   - `makeDerived(id, input)`:`sharp(input, INPUT_OPTS).rotate().resize(PREVIEW_WIDTH).webp({quality:84}).toFile(previewTmp)`,再以 `previewTmp` 为输入缩到 `THUMB_WIDTH` 写 `thumbTmp`,取 1×1 平均色后原子 `rename` 到 `derived/`。
   - `extractImageMeta(file, facts, tz)` 读取原文件头部(`EXIF_READ_BYTES`,TIFF 逐级放大到 64MB)提取 EXIF/XMP/IPTC/ICC/PNG 文本块与 AI 参数。
4. **视频**:`videoGate(probeVideo)` → 多候选时间点 `videoGate(grabVideoFrame)` 抽帧并用 `isBlankFrame()` 跳过纯黑片头 → `makeDerived`。
5. **写回**:更新宽高/时长/拍摄时间/`color`/`meta`/`search_text`,置 `status='ready'`、`attempts=0`、`processing_started_ms=null`。触发像素上限时写 `[LIMIT]` 前缀并不再重试。

> 内存估算系数与实测基准见 §16。

### 7.3 元数据结构(`pgs_media.meta`)
```ts
MediaMeta {
  summary: {                         // 固定字段,前端缺失显示 N/A
    file:      { format,width,height,megapixels,colorSpace,iccProfile,bitDepth,hasAlpha,density,orientation }
    camera:    { make,model,lens,lensMake,software,serial }
    exposure:  { exposureTime,fNumber,iso,focalLength,focalLength35,exposureProgram,exposureBias,meteringMode,flash,whiteBalance,sceneType }
    time:      { taken,created,modified,timezone }
    gps:       { latitude,longitude,altitude,direction }
    authoring: { title,description,artist,copyright,keywords,rating,userComment }
  }
  ai:    { tool,prompt,negativePrompt,model,seed,steps,sampler,cfgScale,size,params{},raw } | null
  video: { container,duration,resolution,videoCodec,frameRate,pixelFormat,videoBitrate,totalBitrate,audioCodec,audioChannels,sampleRate,createdAt,title,encoder,make,model,software,latitude,longitude } | null
  text:  { PNG 文本块 / 隐写解出的键值 }
  raw:   { "IFD0"|"EXIF"|"GPS"|"XMP"|"IPTC"|"ICC"|"JFIF"|"Interop"|"PNG-IHDR"|"FFprobe-Tags": {原始字段} }
}
```
AI 参数来源:PNG `parameters`(Stable Diffusion WebUI)、`Comment`+`Software`(NovelAI,含 alpha 通道 LSB 隐写 `stealth_pngcomp/pnginfo`;**WebP 同样支持两处来源**:`EXIF` 块的 UserComment/ImageDescription JSON,与带 alpha 的 WebP 透明通道隐写,见 `webpmeta.ts`)、`prompt`(ComfyUI API 图)、`invokeai_metadata`、JPEG/WebP 的 EXIF `UserComment`。无则 `ai=null`,前端显示 N/A。
时间口径:`taken_at` 与 `summary.time.taken/created/modified` 同一套换算(`metadata.ts#resolveTime`,统一输出 ISO 绝对时刻)——EXIF 墙上时间若带 `OffsetTimeOriginal/Digitized/OffsetTime` 偏移则按「墙上时间 + 偏移」(exifr 不会自动合并偏移,且其 `Date` 随进程 `TZ` 变化,必须先还原墙上时间),否则按站点时区解释,结果与服务进程 `TZ` 无关。PNG `iTXt` 块缺少语言/翻译关键字后的 NUL 分隔符时整块忽略(`png.ts#parseTextChunk`)。
增删展示字段:改 `metadata.ts`(提取)+ `lib/meta-labels.ts`(标签)。

### 7.4 删除与删除黑名单
```
DELETE /media/:id?purge=0|1     (purge=1 需要 media.purge,即仅 admin)
  purge=1 → 事务删记录 → 提交后物理删除源文件 → 删派生图(源文件删失败会返回 409 并说明)
  purge=0 → 事务内:记录移入 pgs_blocklist + 删除记录 → 删派生图;源文件保留
             (挂载目录重新扫描时按路径跳过,不会再入库)
POST /blocklist/:id/restore → 复用原 media_id 重新插入记录(status=pending) + enqueue → 缩略图/预览图重新生成
                              (文件夹条目:恢复相册到原层级并后台重扫,其中所有内容一并解除黑名单)
DELETE /blocklist/:id       → 彻底删除源文件并移除黑名单行(需 media.purge;源文件删失败返回 409;只读挂载 / 挂载登记已移除 → 403)
```
黑名单记录的源文件若之后在服务器上被删除,定时任务会自动清除该记录(§6.12 `pruneMissingBlocked`)。
删除挂载目录下的子文件夹相册(`DELETE /albums/:code`,仅 admin)时,黑名单只新增一条文件夹记录,见 §6.6 与 §6.12。
前端 `Viewer.tsx` 用 `dlg.confirmCheck()` 弹出带勾选框的确认框:勾选"同时删除服务器上的原文件"才 `purge=1`,否则 `purge=0`。批量删除走 `POST /media/batch {action:"delete"}`。

### 7.5 父子相册不产生重复文件
- 列表:`GET /media?album=` 默认 `recursive=0`,父相册只显示自身文件;子相册文件只在子相册内出现。
- 上传:`resolveTarget` 按所选相册决定落盘位置(父相册 → 父目录;子相册 → 子目录),一次上传只写一份;目标为只读挂载相册时拒绝。
- 移动:`batchAction('move')` / `PATCH /media/:id {album}` 对 `storage='ext'` 的文件调用 `relocateExtFile` **先搬文件、成功后再改库**,避免父/子目录各留一份;搬失败时记录保持原归属并在逐项结果里返回原因。
- 扫描:每个目录只索引**本层**文件,子目录交给对应子相册;`(storage,storage_key)` 唯一索引兜底防重复记录;消失/新增按 `(size,mtime)` 配对识别重命名,不产生"删一条+建一条"。

### 7.6 高清预览(HD)

```
前端 Viewer(useHd.ts)
  GET /media/:id/hd-token?w=<屏宽×DPR>   → guardHd('token') → loadVisibleImage → {token, width, expiresIn}
  GET /media/:id/hd?t=<token>&w=<档位>    → serveHd()  (见 §6.14)
        1) 每次请求先校验: 令牌 + 限流 + 可见性 + missingAt + versionOf
        2) 游客且域名可信: 先查 cache/hd/ 里的水印成品缓存 → 命中直接返回(零 sharp 合成)
        3) 未命中成品缓存: 按 hit / coalesced / miss 三路向 Scheduler 申请内存预算:
             hit / coalesced → 仅申请水印阶段预算 wmEst → applyWatermark
             miss            → 申请全流水线预算 → convert → putCached → adjust(wmEst) → applyWatermark
                               (游客可缓存时异步 putCachedWm) → Response(no-store)
  浏览器: res.blob() → URL.createObjectURL;只保留当前 ±1 张,切换即 revoke;当前图就绪 250ms 后预加载相邻 2 张
```
- **缓存的是处理结果,不是访问权限**:无论命中基图还是游客水印成品缓存,每次请求都先完整执行令牌、限流、可见性与 `missingAt` 校验;登录用户因含动态标识 `U-XXXXXX` 不读写游客成品缓存。
- 失效:`processMedia` 开头、`removeDerived`、文件被删/不存在、`versionOf` 变化(大小/mtime/hash 任一改变)、水印配置或 `host` 变化(`wmFingerprint` 改变自动 miss)。
- 运维接口:`GET /security/events`(最近事件)、`GET /security/watermark?code=U-XXXXXX`(由水印反查用户,需 `users` 权限)、`/status` 里的 `hd` 块(命中/未命中/合并/淘汰/过期/失效/转换次数 + 缓存文件数与字节)。

#### 7.6.1 原图原画预览(仅 admin)

```
查看器顶栏「原 / HD」按钮(仅 can("original.view") 即 admin 可见;切换图片自动回到 HD)
  GET /media/:id/original-info   → requireOriginalView → loadVisibleImage → versionOf → 判定模式
     direct (≤16MP 且 ≤48MB,或多帧动图):{url}  浏览器原生格式 = /media/:id/file(原字节);HEIC/BMP/TIFF 等 = /media/:id/original-file(无损 PNG)
     tiles  (其余大图):缓存命中 → {state:"ready", tiles:{tileSize:512,maxLevel,ext}};否则启动后台任务,返回 {state:"preparing",startedAt},前端每 1.5s 轮询
  GET /media/:id/original-tile?v=&l=&x=&y=   → 仅数字参数拼路径 cache/orig/<id2>/<id>.<ver>/p_files/<l>/<x>_<y>.<ext>,越界 404、非数字 400
前端 OriginalView/ZoomStage:
  底图 = 最低清层级(整图 ≤512px 一块);按「设备像素 / 原图像素」选层级 cur = maxLevel - floor(log2(1/ppp)+0.25);
  只请求视野(+15% 边距)内的方块;更粗层级里已加载的方块垫底,放大时先看到模糊图再被细化;视野外的方块立即卸载;
  视图回调节流 100ms;放大上限放宽到「2 倍 1:1」(≤400×),内容盒不加 will-change 以便放大后重新栅格化
```
- **切片**:libvips `dzsave`(sharp `.tile()`),512px、无重叠;有损来源(JPEG/HEIC/AVIF/WebP)输出 q95 4:4:4 JPEG,无损来源或带透明通道输出 PNG;`rotate()` 校正 EXIF 方向;顺序读失败(5~8 方向)自动退回随机读。生成在 `<id>.<ver>.tmp-*` 里完成后一次 rename,失败/文件中途变化(`genOf` 变化)则丢弃。
- **缓存与失效**:目录名含 `versionOf`(大小/mtime/hash),文件变化自动换新;`invalidateHd(id)`(重处理/删除/替换)同步 `removeOrigFor`;容量 8GB / 3 天未访问由 `pruneOrigCache` 清理(每次生成后与 `sweepHdCache` 定时器各调用一次)。
- **安全**:`original.view` 是 adminOnly(`normalizeMatrix` 拒绝授予任何其他称号);三个路由 access 即 `original.view`,handler 内再判一次;瓦片响应 `cache-control: private, max-age=600`(URL 含版本号),direct 转 PNG 响应 `no-store`;任务启动写 `original_prepare` 安全日志。

### 7.7 压缩包上传 → 解压入库
```
前端 UploadDialog「压缩包」模式(useArchiveUpload)
  勾选「压缩包有密码」→ PasswordDialog;浏览器先读 ZIP 中央目录(zipscan.ts)提示嵌套文件夹,可勾选「自动创建同名子相册」
  POST /jobs/archive/init → PUT /jobs/archive/:id/chunk × N(3 路并行;断网/429/5xx 无限退避自动重连;上传期间 beforeunload 拦截关闭)
  POST /jobs/archive/:id/complete {password} → 任务转 queued → 泳道 extract 解压(进度 /jobs/:id 每秒轮询;可「后台执行」)
全部成功:压缩包删除 + 全局横幅(需确认)+ pgs:changed/pgs:albums 静默刷新 + 缩略图自动生成
中途离开:残留保留 24 小时,同一压缩包再次 init 续传剩余分片,否则清扫器清除
```

### 7.7.1 直链后台下载(「后台静默下载」)
```
前端 UploadDialog「直链上传」勾选「后台静默下载」(偏好 localStorage `pgs-upload-bgfetch`)→ POST /jobs/fetch {urls[≤200], album|storage, duplicate, keepName}
  createFetchJob:校验目标(相册可见/非只读)与每人进行中 ≤10 个 → 任务 queued(链接、目标、去重/改名策略存 params;title = 单链接取文件名,多链接「N 个直链文件」)
  泳道 fetch(一次一个任务,任务内 2 路并发):downloadToTmp(signal, onProgress)(SSRF/重定向/体积/嗅探规则与前台直链上传完全一致)→ ingestOne
  进度:doneFiles/totalFiles + stats.curPct(正在下载各文件完成度之和)合成总进度,stage = 「文件名 · 34%」;托盘每 2 秒轮询,每完成一个文件静默刷新图库
  完成:横幅(成功/部分失败,失败链接与原因列在正文,最多 5 条)+ pgs:changed/pgs:albums 静默刷新;取消 = DELETE /jobs/:id(中止下载、已入库保留);重启 → recoverJobs 重新入队(强制 duplicate=skip,幂等)
  POST /jobs/:id/retry:只重下 stats.errors 里的失败链接
```

### 7.7.2 压缩包直链下载(v1.6.11)
```
前端 UploadDialog「压缩包」→ 来源切到「🔗 直链下载」,填 .zip 直链(可勾选「压缩包有密码」「自动创建同名子相册」,选项与本地上传一致)
  POST /jobs/archive/fetch {url, password?, album, storage, autoSub, duplicate, keepName} → 任务 status=downloading(泳道 zipfetch 串行)
  GET /jobs/:id 每 0.7 秒轮询:progress.doneBytes/totalBytes + stats.speed(字节/秒)→ 进度条 / 速度 / 剩余时间(远端未声明大小时只显示已下载量)
  下载完成 → status 变 queued/running → 前端自动切到「解压中」(同 §7.7);失败 → 回到表单并显示原因(链接是网页 / 不是 ZIP / 超过上限 / 内网地址 / 磁盘不足…)
  「取消下载」= DELETE /jobs/:id(中止下载流并清除残留);「后台执行」/ 关闭对话框 = POST /jobs/:id/background,完成或失败由全局横幅通知
  重启:downloading 任务从头重新下载(maintenance.ts#recoverJobs → recoverZipFetch)
```

### 7.8 打包分享
```
POST /jobs/pack {ids[] | album+includeSub+includePrivate?, password?, expireHours} → planPack → 任务 queued → 泳道 pack → zipwrite → shares/<id>.zip
  GET /shares(设置页「分享」被观察时 1s/6s 轮询)→ 进度、来源详情、直链 /s/<token>/<文件名> 明文可反复复制
  PATCH /shares/:id {expireHours} 改有效期;到期 → expireShare 删文件,记录保留为「已过期 · 已自动清除」
  点「后台执行」→ params.background=true,完成时发全局横幅
```

## 8. REST API(`/api/v1`)

### 8.1 约定
- 基址 `http(s)://host:PORT/api/v1`。除文件输出类接口外均为 JSON。
- 成功:`{"ok":true,"data":...}`;失败:`{"ok":false,"error":{"code":"...","message":"..."}}`,HTTP 状态码与 `code` 对应:`400 bad_request|parent_not_found|album_not_found|dir_not_mounted|webdav_auth|webdav_unreachable|webdav_use_mount|scan_failed`、`401 unauthorized`、`403 forbidden|invalid_key|stream_forbidden`、`404 not_found`、`405 method_not_allowed`、`409 conflict`、`429 too_many_requests`、`500 internal_error`。
- **认证方式(任选其一)**:
  1. `Authorization: Basic base64(管理员名:密码)` —— 命令行/脚本推荐,`curl -u admin:密码`。
  2. `Authorization: Bearer <token>` —— `POST /auth/login` 返回的 `token`(有效期 `SESSION_DAYS`)。
  3. Cookie `pgs_session` —— 浏览器登录后自动携带(HttpOnly, SameSite=Lax)。
- 下表"权限"列:`public` 不需登录(游客可访问,结果受可见性过滤);`user` 任意登录用户;其余为 §4.5 的权限字符串。

### 8.2 认证与站点

| 方法 路径 | 权限 | 参数 | 返回 / 说明 |
|---|---|---|---|
| POST `/auth/login` | public | body `{username,password}` | `{user,perms,token,expiresInSec}`,并 Set-Cookie;失败 401,按 IP 限流 |
| POST `/auth/logout` | public | — | 清除 Cookie(令牌是无状态 HMAC,单个令牌无法单独吊销) |
| POST `/auth/logout-all` | user | — | 退出所有设备:递增 `tokenVersion`,该账户已签发的全部令牌(Cookie/Bearer/CLI)立即失效 |
| GET `/auth/me` | public | — | `{user\|null, perms[], site, features:{thumbConcurrency,uploadChunkMb}}` |
| POST `/auth/password` | user | `{oldPassword,newPassword}` | 修改自己的密码(env 管理员不可);旧密码错误 → 400 `wrong_password`,与登录共用失败限流;成功后令牌失效,响应带 `reloginRequired:true` |
| GET `/site` | public | — | 公开站点配置 `{siteName,theme,splash,iconUrl,guestBrowse}` |
| GET `/branding/icon` | public | — | 站点图标(自定义或内置 SVG) |
| GET `/settings` | settings | — | 完整 `SiteSettings` |
| PUT `/settings` | settings | body 补丁:`siteName`、`guestBrowse`、`theme{preset,mode(light\|dark\|auto),accent,background}`、`splash{enabled,mode(builtin\|url),url(https),durationMs,title,subtitle}`、`timezone`(IANA,经 `Intl` 校验)、`watermark{enabled,text(≤120 字,空=默认)}` | 返回合并后的设置(附 `can`)。预设:`claude ocean forest rose violet mono` |
| POST `/settings/icon` | settings | multipart,任意字段名的一个文件(PNG/JPG/WebP/SVG,≤2MB) | 光栅图统一转 256×256 PNG;SVG 原样保存并以严格 CSP 输出。返回 `{iconUrl}` |
| DELETE `/settings/icon` | settings | — | 恢复默认图标 |

### 8.3 相册

| 方法 路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| GET `/albums` | public | `parent=<code\|root>` 限定层级;`tree=1` 返回嵌套树(`children`) | `{albums[], unsorted}`(`unsorted` 仅登录用户为数字);只含可见相册 |
| POST `/albums` | album.manage | `{name, parent?, visibility?(public\|private,默认private), description?, sortOrder?}` | **创建受管相册**(local 会在 `DATA_DIR/albums/<code>/` 建目录;在 WebDAV 相册下创建则为 WebDAV 子相册并同步建远端目录;`storage=webdav` 只允许这种情形)。201,返回相册详情;代码 `alb_xxxxxxxx` |
| POST `/albums/mount` | album.mount | `{path(绝对路径), name?, parent?, recursive?=true, visibility?, scan?=true}` | **挂载服务器目录**为相册,默认立即异步扫描,子目录自动生成嵌套子相册;受 `ALLOWED_MOUNT_ROOTS` 约束。201 |
| POST `/albums/mount-webdav` | album.mount | `{url, username?, password?, path?(远端目录,相对 url,默认根), name?, parent?, visibility?, readonly?=true, scan?=true}` | **挂载 WebDAV 目录**为相册:先 PROPFIND 校验连接/认证/目录,再登记连接(密码加密保存)并建 `storage=webdav` 相册,默认立即异步扫描。重叠/重复挂载 409;认证失败/不可达 400(`webdav_auth`/`webdav_unreachable`) |
| POST `/webdav/browse` | album.mount | `{url, username?, password?, path?}` | **验证连接并列出子目录**(挂载对话框用):`{path, dirs[], files}`;不保存任何凭据 |
| GET `/webdav/mounts` | album.mount | — | 已登记的 WebDAV 连接(**不含密码**):`{mounts:[{id,url,username,createdAt,derived(local\|webdav),derivedDir}]}` |
| PATCH `/webdav/mounts/:id` | album.mount | `{derived?(local\|webdav), derivedDir?, migrate?}` | 修改该连接的派生图存放位置;`migrate=true` 且改为 webdav 时把已有本地派生图后台迁到 WebDAV,返回 `{derived, derivedDir, migrate}` |
| GET `/fs/browse` | album.mount | `path` | `{path,parent,dirs[]}`,挂载对话框文件树按需懒加载子目录 |
| GET `/fs/roots` | album.mount | — | `{roots:[{path,kind(root\|volume),label,fstype?,total?,free?}]}`:**自动探测**可挂载的起点目录(允许范围根目录 + 系统挂载卷),挂载对话框文件树的根节点 |
| GET `/albums/:code` | public | — | 详情:`breadcrumbs[]`、`children[]`、`counts`、`rootPath`(仅特权) |
| GET `/albums/:code/status` | public | — | 相册状态:计数(`media/images/videos/size/mediaTotal/sizeTotal/pending/failed/children`)、`scan` 状态、`descendants` 数 |
| PATCH `/albums/:code` | album.manage | `{name?, description?, visibility?, sortOrder?, pinned?(bool), cover?(mediaId), parent?(code\|null), cascade?(bool, 与 visibility 同用→子孙同步), readonly?(bool)}` | 修改(含移动相册:`local` 受管相册同步移动 VPS 源文件夹并更新文件路径,挂载目录仅改层级链接不移动源目录;移动到自身或子孙下会 400)。**对象级校验**:先 `resolveAlbum`,看不见的相册 404;`cover` 必须是本相册/子孙相册内真实存在的文件(否则 400 `cover_invalid`);挂载相册的 `readonly`/`visibility`/`parent`/`cascade` 需 `album.mount`(否则 403),无该权限时 `cascade` 不触及挂载子孙 |
| POST `/albums/:code/order` | album.manage | `{order(整数 ≥1)}` | **设置文件夹序号**(`albums.ts#setAlbumOrder`):把该文件夹放到同级第 `order` 位,其它兄弟顺次让位,序号保持连续 1..N(事务内完成);`order` 超过 N 自动取 N;非整数或 <1 → 400 `order_invalid`;返回相册详情。`PATCH sortOrder` 与创建时的 `sortOrder` 走同一逻辑;移动到别的父相册时序号清零,自动接在新同级末尾。置顶用 `PATCH /albums/:code {pinned:bool}`。文件夹排序固定为 置顶 → 序号 → 名称,卡片/列表模式一致,**与底栏的文件筛选/排序(`sort`/`order`)无关**(那些只作用于具体文件) |
| DELETE `/albums/:code` | album.manage | `media=move\|delete`(默认 move)、`purge=0\|1` | 挂载相册需 `album.mount`,只解除登记(`purge=1` 才删磁盘文件);**`purge=1`,或受管相册的 `media=delete`(物理删光文件)另需 `media.purge`**(否则 403,请改用 `media=move`);看不见的相册 404 |
| POST `/albums/:code/scan` | album.mount | `recursive=1`、`wait=0\|1` | 重新扫描挂载相册(含 WebDAV 相册);`wait=1` 同步返回 `{added,removed,updated,albumsCreated}` |

相册 DTO:`{code,name,description,parent,kind,storage,rootPath,visibility,effectivePublic,coverId,sortOrder,siblings(同级文件夹总数,序号上限),pinned,counts{...},lastScanAt,createdAt}`。

### 8.4 媒体

| 方法 路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| GET `/media` | public | `album`(相册代码或 `_unsorted`)、`q`(搜索)、`kind=image\|video`、`ids=a,b,c`(只返回这些 id,≤200,仍受相册可见性约束;图库轮询「处理中」文件用)、`recursive=1\|0`(是否含子相册,默认 0)、`cursor`、`offset`(页码式翻页:跳过前 N 条,0-100000,给了就忽略 `cursor`)、`total=1`(额外返回满足条件的总数 `total`)、`limit`(1-200,默认 60)、`order=desc\|asc`、`sort=time\|size`(排序依据,默认 `time`;`size` 按文件大小,`order=desc` 从大到小 / `asc` 从小到大,游标为 `[size,id]`,与 `kind` 等筛选叠加 = AND)、`from`/`to`(ISO 时间)、`by=sort\|upload`(时间基准:默认 `sort` = 拍摄时间优先;`upload` = 上传/入库时间 `created_at`,游标与 from/to 都按它,图库首页「上传时间」视图使用) | **列表 + 搜索**。无 `album` = 全局;有 `album` = 限定该相册。返回 `{items[], nextCursor}`(游标 = `(sort_at,id)` 键集分页) |
| GET `/media/:id` | public | — | 详情:列表字段 + `note, error, meta, storage, createdAt, breadcrumbs, canEdit, canRename, canOriginal, compatRetention(视频+media.edit), links{file,thumb,preview,originalTemplate,html,markdown}, streamUrl`;`storageKey/hash` 仅特权可见。游客按 `GUEST_META` 裁剪 `meta`(去 GPS/序列号/作者邮箱/raw),`note` 公开(与文件同可见范围)、`error` 置空 |
| PATCH `/media/:id` | media.edit | `{note?(≤5000), album?(code\|null), filename?(string), compatRetentionDays?(null\|0\|1~3650)}` | 改备注(只存库,不写原文件;**先 `getVisible` 校验对象可见性**,不可见 404 且不会写入;`album` 目标也须可见)/ 移动相册(ext 文件会真正搬移)/ **重命名**(`filename`:local 与非只读 ext 文件在原目录内真正改名并同步 `storage_key`/`search_text`,不覆盖同名文件(409),扩展名自动保持,只读挂载目录 403,webdav 只改显示名;`albums.ts#renameMediaFile`)/ **视频兼容格式留存时间**(仅视频;`null` 默认、`0` 永久、N 天);**WebDAV 文件不支持改名 / 移到其它相册(400 `webdav_unsupported`,远端不会同步,避免只改库造成错位)**;`POST /media/batch` 的 `move` 同理逐项返回失败 |
| DELETE `/media/:id` | media.delete(物理删除另需 media.purge) | `purge=0\|1` | `purge=1` 物理删除源文件(仅 admin);`purge=0`(默认)保留源文件并把记录移入删除黑名单。返回 `{deleted,purge,blocked}` |
| POST `/media/batch` | media.edit(delete 需 media.delete;路由 access 为 `user`,权限在 handler 内按 `action` 校验) | `{action: delete\|move\|reprocess, ids[1..2000], album?, purge?}` | 批量;**ids 先按调用者可见性过滤**(看不见的静默忽略);`move` 返回逐项结果 `{affected, results:[{id,ok,error?}]}`;`delete` 返回 `{affected, purge, failed:[{id,error}]}`(`purge=true` 需 `media.purge`;只读挂载目录里的文件不能物理删除 → 403)。前端相册页垃圾桶即调用它(受管相册可选 purge,挂载相册恒 `purge=false` 进黑名单) |
| POST `/media/:id/frame` | upload(handler 内另需 original) | `{time(秒,≥0), job(前端生成的 16~40 位 [a-z0-9] token)}` | **视频截图抽帧**:对原视频做原画质无损 PNG 抽帧并暂存,返回 `{token, filename, size, time}`;客户端断开请求(取消)时服务端立即杀 ffmpeg 并清除残留;无 ffmpeg → 400 `ffmpeg_missing`,非视频 400 |
| POST `/media/frame/:token/save` | upload | `{album?(相册代码,缺省=未归类)}` | 把暂存截图存入相册(走与上传相同的入库流程),返回 `{id, filename, album, link}`;token 不存在/过期/不属于自己 → 404 |
| DELETE `/media/frame/:token` | upload | — | 取消抽帧或放弃已抽好的截图(杀 ffmpeg + 删残留);幂等,返回 `{cancelled:true}` |
| GET `/media/:id/playback` | public(与详情同样的可见性) | `variant=remux\|h264`(必填)、`prepare=1`(不存在时启动后台任务) | **视频兼容播放状态**(MKV/HEVC 10-bit 等浏览器无法直接解码的视频,见 §6.10):`{variant,status:idle\|queued\|running\|ready\|failed\|disabled,progress(0..1),error,url}`,`ready` 时 `url` 为可直接播放的 `stream.mp4?…&v=<variant>` 地址;`disabled` = 无 ffmpeg 或 `VIDEO_TRANSCODE=false` |
| POST `/media/:id/reprocess` | media.edit | — | 重新生成派生图与元数据;**手动重试:放宽像素 / 内存上限并独占处理一次**(`limits.ts#markForce`),因 `[LIMIT]` 超限失败的大图可借此恢复 |
| POST `/system/reprocess` | media.edit | — | 重新入队所有 `failed/pending`;响应 `{queued, limited, interrupted}`,后两者是其中因 `[LIMIT]` / `[INTERRUPTED]` 失败、本次按放宽上限强制重试的文件数 |
| POST `/system/regenerate-derived` | media.edit | — | 把全部 `status=ready` 的记录重新入队,重新生成派生图与元数据(不改状态,生成完成前仍显示旧图);大库会长时间占满队列,慎用(CLI:`pgs regenerate-derived`) |
| POST `/media/upload` | upload | multipart(多文件,字段名任意)。参数可放 query 或表单字段:`album`、`dir`、`storage`(仅 `local`;上传到 WebDAV 请直接指定 `album` 为 WebDAV 相册)、`concurrency`(1..THUMB_CONCURRENCY,默认 4)、`duplicate`(`skip` 或 `keep`,默认 `skip`)、`keepName`(`1`=保留原文件名,不自动重命名,同名冲突按失败项返回)、`note`(需 media.edit)、`wait`/`waitMs`(等本次上传处理完) | 见 §7.1。全部失败返回 `ok:false` + 422;`dir` 须位于已挂载且非只读的目录内 |
| POST `/media/upload/init` | upload | `{filename, size(字节), mime?}` | **分片上传 · 声明**(见 §6.8 `chunks.ts`):返回 `{uploadId, chunkSize, total, size}`;`size` 超过 `MAX_UPLOAD_MB` → 413,`UPLOAD_CHUNK_MB=0` → 400 `chunk_disabled`,磁盘不足 507 |
| GET `/media/upload/:uploadId` | upload | — | 已收到的分片 `{uploadId, filename, size, chunkSize, total, received[]}`(断点续传);会话不存在/不属于自己 → 404 |
| PUT `/media/upload/:uploadId/chunk` | upload | query `index`(0..total-1);body = 原始二进制(`application/octet-stream`) | 上传一个分片,大小必须等于应有大小(否则 400 `chunk_size_mismatch`);同序号重传幂等,可乱序、可并行 |
| POST `/media/upload/:uploadId/complete` | upload | 参数同 `POST /media/upload`(query 或 JSON body:`album`、`dir`、`storage`、`duplicate`、`keepName`、`note`、`wait`) | 合并全部分片并入库;响应格式与 `POST /media/upload` 完全一致;缺片 → 409 `chunks_missing`;成功后会话目录即被清理 |
| DELETE `/media/upload/:uploadId` | upload | — | 放弃分片上传并清理已收分片 |
| POST `/media/upload-url` | upload | `{urls[]\|url, album?\|dir?\|storage?, duplicate?, keepName?, note?, stream?}`(≤50 条) | **直链上传**:服务器下载远端图片/视频后入库。支持裸域名(自动补 `https://`)与含空格的文件名;每一跳都做 SSRF 校验(全部解析为内网地址才拒绝),限制重定向 5 次、总时长 120s、体积 `MAX_UPLOAD_MB`。返回结构同 `/media/upload` **`stream:true`(网页前台使用)时响应改为 NDJSON 流**:逐行 `{t:"start",i}` / `{t:"p",i,d,tot}`(单文件下载进度,≤5 次/秒)/ `{t:"ingest",i}` / `{t:"r",i,r}`(单条结果)/ `{t:"end",summary}`;客户端断开(`req.signal`)即中止未完成的下载;不带 `stream` 时行为不变(整批返回 JSON)。 |
| POST `/media/exists` | upload | `{hashes[]}`(≤5000) | 批量查询 hash 是否已存在,供客户端做幂等同步(先查后传) |
| POST `/media/import` | album.mount | `{paths[]\|path, album\|dir\|storage, recursive?=true, concurrency?, duplicate?, note?}` | 把**服务器本地**文件/目录**复制**导入目标;返回统计与前 200 条失败项 |
| GET `/media-timeline` | public | — | 按月统计 `{months:[{m:"YYYY-MM",n}]}` |
| GET `/media-days` | public | `month=YYYY-MM`、`by=upload\|sort`(默认 upload)、`tz`(IANA,缺省站点时区) | **时间线日历**:该月每天的文件数 `{month, days:{"01":n,…}, min, max}`(只含有文件的日子;`min/max` 为可见范围内最早/最晚时间,用于限定可翻页月份);「一天」按 `tz` 的 00:00~24:00 计算,只统计当前身份可见的文件 |

文件输出(见 §4.3):

| 路径 | 说明 |
|---|---|
| GET `/media/:id/thumb` | 缩略图 webp(`THUMB_WIDTH`) |
| GET `/media/:id/preview` | 预览图 webp(`PREVIEW_WIDTH`) |
| GET `/media/:id/file` 与 **`/f/:id[.ext]`** | 无密钥→预览图/封面;`?key=<密钥>`→原文件;`&dl=1`→attachment |
| GET `/media/:id/stream` | 视频播放(Range) |
| GET `/media/:id/stream.mp4` | 同上的带 `.mp4` 后缀别名;`streamUrl` 使用它,使 Cloudflare 等 CDN 对其启用 Range 透传。可加 `&v=remux\|h264` 取兼容格式派生 MP4(须先经 `/playback?prepare=1` 生成,否则 `409 compat_not_ready`) |
| GET `/media/:id/compat` | 兼容格式状态 `?variant=remux\|h264&prepare=1`(可见性同详情):`{status,progress,error,url}` |
| POST `/media/:id/compat/pause` | 暂停兼容转码:终止 ffmpeg 并清除已转码文件,状态保存在服务端 |
| POST `/media/:id/compat/resume` | 解除暂停并重新开始转码 |

### 8.5 下载密钥

| 方法 路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| GET `/keys` | keys | — | `{keys:[{id,hint,label,expiresAt,createdAt,lastUsedAt,useCount,expired,scope(global\|file),mediaId,filename}]}`(不含明文;含单文件密钥) |
| POST `/keys` | keys | (**全局密钥**)`{key?(16-128位 [A-Za-z0-9_-],省略则自动生成), label?, expires: never\|24h\|custom, ttlHours?}` | **设置密钥**;明文仅在此响应返回一次;相同密钥重复提交 = 更新有效期。24h/custom 到期自动删除 |
| GET `/media/:id/keys` | keys | — | **单文件密钥列表**:该文件未过期的单文件临时密钥 `{keys:[{id,key(明文),hint,label,expiresAt,createdAt,lastUsedAt,useCount}]}`;管理员可随时查看完整链接 |
| POST `/media/:id/keys` | keys | `{label?, expires: never\|24h\|custom, ttlHours?(≤8760)}` | **为单个文件生成临时密钥**(最长永久);返回 `{id,key,hint,label,expiresAt,mediaId}`;该密钥只能下载这一个文件,拿它访问其它文件返回 403 `invalid_key` |
| DELETE `/keys/:id` | keys | — | 按 id 删除(全局与单文件密钥通用) |
| DELETE `/keys?key=<明文>` | keys | — | 按明文删除(兼容旧写法,明文会进访问日志) |
| POST `/keys/revoke` | keys | `{key}` | 按明文删除(推荐:密钥放 body,不进日志) |
| GET `/keys/verify?key=[&media=<id>]` / POST `/keys/verify` | keys | `key`、可选 `media` | `{valid}`(不计数);不带 `media` 只认全局密钥,带 `media` 时单文件密钥仅在匹配该文件时有效 |

### 8.6 用户

| 方法 路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| GET `/users` | users | — | `{users[], roles[]}`(roles 由低到高) |
| POST `/users` | users | `{username(3-32 位 [A-Za-z0-9_.-]), password(≥8), role: viewer\|uploader\|editor\|curator\|manager\|admin}` | 创建,201;创建 admin 需调用者本身是 admin,否则 403 |
| PATCH `/users/:id` | users | `{role?, disabled?, password?}` | env 管理员不可改角色/禁用/密码;不能禁用/删除自己,也不能修改自己的角色;目标或新称号是 admin 时调用者必须是 admin(防提权) |
| DELETE `/users/:id` | users | — | env 管理员与自己不可删 |

### 8.6.1 权限管理(`server/api/permissions.ts`,仅 admin;模型见 §4.5)

| 方法 路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| GET `/permissions` | perms | — | `{matrix, defaults, customized}`;`matrix` 为 功能 → 拥有它的称号数组(含 `visitor`) |
| PUT `/permissions` | perms | `{matrix:{<perm>:Actor[]}}`(缺省的功能沿用默认值) | 保存并立即生效;admin 自动补齐,未知功能/称号或非法组合(游客拥有登录类功能、把 `perms` 给非 admin)返回 400;写安全日志 `permissions_updated` |
| DELETE `/permissions` | perms | — | 恢复默认并返回新矩阵;写安全日志 `permissions_reset` |

### 8.7 系统

| 方法 路径 | 权限 | 说明 |
|---|---|---|
| GET `/health` | public | liveness:`{status:"ok",version}`,不查数据库(容器 HEALTHCHECK 用;平台用 `/api/health` 同为 liveness) |
| GET `/health/ready` | public | readiness:数据库连通 + `DATA_DIR` 可写 + 磁盘剩余 + 启动配置安全检查(`config`);不满足返回 503。环境变量拼写错误 / 越界钳制不影响就绪,但会出现在 `data.configWarnings`(同样打印在启动日志 `[config]`) |
| GET `/status` | status | 版本、运行时长、计数、队列(含类别池 `byClass`、各闸门 `gates`、预算准入 `admission` 与压力状态 `pressure`)、`hd` 与 `videoCache` 缓存统计、`playback`(Range 自检:`streamRequests/mediaElementRequests/missingRange/lastMissingAt/rangeVerdict`)、工具可用性、`memory` (`{rss,heapUsed,heapTotal,external,arrayBuffers,maxRss,peak10m,cgroup}`)、`sharp` (`{cache,counters,concurrency}`)、`eventLoop` (`{p99Ms,maxMs}`)、磁盘、关键配置与预算推导(结果缓存 5 秒;同一时刻只允许一个在算)。`storage` 里的慢项(derived/cache 目录体积、WebDAV 按连接聚合与服务器配额)由 `admin.ts#slow()` **后台刷新、请求最多等 800ms**,未就绪时 `derivedBytes/cacheBytes` 为 `null`、`webdav.quotaPending=true`,前端显示「统计中…」(v1.6.20 修复 3 秒轮询导致遍历堆积、反代 524);没有 WebDAV 连接时完全不触碰 WebDAV 逻辑 |
| GET `/status/queue` | status | `{concurrency,running,waiting,probing,done,failed,rejected,retrying,byClass,gates,admission,pressure}` |
| GET `/status/corrupt` | status | 疑似损坏文件(已排除 `[LIMIT]`/`[INTERRUPTED]`):`{count, items[≤20], autoPurgeHours, purgeInSec}` |
| POST `/status/corrupt/purge` | media.delete | 清理疑似损坏文件,body `{ids?}`(空 = 全部损坏项);仅 local 且调用者具备 `media.purge` 时连源文件删除,WebDAV / 挂载目录 / 无 `media.purge` 只删登记并加入删除黑名单(绝不删远端) |

### 8.8 删除黑名单(仅 `media.delete`,即管理者及以上)

| 方法 路径 | 权限 | 说明 |
|---|---|---|
| GET `/blocklist` | media.delete | 默认返回最近 5000 条,`?limit=`(1~20000)/`?offset=` 分页;`{items:[{id,mediaId,albumId,albumCode,albumName,kind,filename,mime,size,storage,storageKey,note,createdBy,createdAt,folder}]}`;`kind="folder"` 表示整个相册文件夹(`folder={files,albums,size}`,`storageKey`=文件夹绝对路径) |
| POST `/blocklist/:id/restore` | media.delete | 解除黑名单:恢复记录并重新生成缩略图,返回 `{id,albumId}`;文件夹条目恢复相册到原层级并后台重扫,返回 `{id,albumId,albumCode,folder:true}`;源文件/文件夹不存在 → 400 `source_missing`,所属挂载已不在登记中 → 400 `mount_missing` |
| POST `/blocklist/prune` | media.delete | 立即检测并清除「源文件已不存在」的记录(服务器每 10 分钟也会自动做一次,见 §6.12),返回 `{checked,removed,skipped}` |
| DELETE `/blocklist/:id` | media.purge(仅 admin) | 彻底删除:移除服务器源文件(文件夹条目 = 递归删除整个文件夹)并删除黑名单行;挂载文件所在目录为只读、或挂载登记已被移除 → 403 |

### 8.9 站点通知(读取 public,发布需 `notice.publish`)

| 方法 路径 | 权限 | 说明 |
|---|---|---|
| GET `/notices` | public | `{items:[{id,title,body,pinned,createdAt,updatedAt,createdBy,createdByName,read}], unread, total, timezone}`;置顶(`pinned`)排在最前,其后按发布时间倒序;游客返回空列表 |
| GET `/notices/unread` | public | `{unread}`(铃铛红点,轮询用) |
| POST `/notices` | notice.publish | `{title(≤120), body(Markdown,≤100000), pinned?}`;发布者自动标记已读 |
| PATCH `/notices/:id` | notice.publish | `{title?, body?, pinned?}` |
| DELETE `/notices/:id` | notice.publish | 删除通知及其已读记录 |
| POST `/notices/:id/read` | user | 单条已读 |
| POST `/notices/read-all` | user | 一键已读,返回 `{marked}` |

### 8.10 curl 示例
```bash
A="-u admin:密码"; B=http://127.0.0.1:3000/api/v1
curl $A -X POST $B/albums -H 'content-type: application/json' -d '{"name":"旅行","visibility":"public"}'
curl $A -X POST $B/albums/mount -H 'content-type: application/json' -d '{"path":"/srv/photos","name":"外部相册"}'
curl $A -X POST "$B/media/upload?album=alb_xxxxxxxx&concurrency=8" -F f=@a.jpg -F f=@b.mp4
curl $A -X POST "$B/media/upload?dir=/srv/photos/2024/trip" -F f=@c.jpg      # 指定挂载目录内的子目录
curl $A -X POST $B/media/upload-url -H 'content-type: application/json' \
  -d '{"urls":["images-assets.nasa.gov/image/carina_nebula/carina_nebula~orig.png"],"album":"alb_xxxxxxxx"}'
curl $A -X POST $B/keys -H 'content-type: application/json' -d '{"key":"my-secret-key","expires":"24h"}'
curl $A -X POST $B/notices -H 'content-type: application/json' -d '{"title":"维护通知","body":"**今晚** 22:00 维护"}'
curl $A -X PUT  $B/settings -H 'content-type: application/json' -d '{"timezone":"Asia/Tokyo"}'
curl -o orig.jpg "http://host:3000/f/<id>?key=my-secret-key"                  # 原图;去掉 key 则得到预览图
curl -G "$B/media" --data-urlencode "q=日落" --data-urlencode "album=alb_xxxxxxxx"   # 相册内搜索
curl $A -X POST $B/users -H 'content-type: application/json' -d '{"username":"bob","password":"password123","role":"viewer"}'
curl $A $B/albums/alb_xxxxxxxx/status
curl $A -X DELETE "$B/media/<id>?purge=0"        # 仅排除(进黑名单,源文件保留)
curl $A $B/blocklist                              # 查看黑名单
curl $A -X POST $B/blocklist/<bid>/restore        # 解除黑名单并重生成缩略图
```

### 8.11 高清预览与安全事件(定义在 `server/api/hd.ts`,流程见 §6.14 / §7.6)

| 方法 路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| GET `/media/:id/hd-token` | public | `w`(期望宽度,服务端吸附到档位) | `{id, token, expiresIn, width}`;媒体不可见 → 404(并计入异常检测);非图片 → 400;被限流 → 429 + `retry-after` |
| GET `/media/:id/hd` | public | `t`(令牌,必填)、`w` | 带水印的 `image/webp`;令牌无效/过期/跨媒体 → 403 `hd_token_invalid`;超估算硬限制 → 413 `hd_too_large`;预算等待超时 → 503 `hd_busy`(带 `retry-after`);`cache-control: private, no-store`;头 `x-pgs-cache`(`hit` / `miss` / `coalesced`)、`x-pgs-wm-cache`(`hit` / `miss` / `off` / `skip-user` / `untrusted-host`)、`x-pgs-wm`(`0` / `1`)、`x-pgs-hd-width`、`x-pgs-animated`(`0` / `1` / `degraded`,降级时附 `x-pgs-degraded-reason`) |
| GET `/media/:id/original-info` | original.view(仅 admin) | `retry=1`(失败后重新触发切片) | 原图原画信息:`{id, version, mode:"direct"\|"tiles", state:"ready"\|"preparing"\|"failed", width, height, size, format, url?, tiles?:{tileSize,maxLevel,ext,bytes}, startedAt?, error?}`;大图首次调用会启动后台切片;非图片 400,不可见/不存在 404 |
| GET `/media/:id/original-tile` | original.view(仅 admin) | `l`(层级)、`x`、`y`(均为非负整数)、`v`(版本,仅用于浏览器缓存键) | 一块原图切片(`image/jpeg` 或 `image/png`,512px);切片未生成 404 `original_not_ready`,越界 404,参数非法 400;`cache-control: private, max-age=600` |
| GET `/media/:id/original-file` | original.view(仅 admin) | — | 小图中浏览器不能直接显示的格式(HEIC/BMP/TIFF…)转成的无损 PNG(`no-store`);大图 413 `original_use_tiles` |
| GET `/security/events` | status | `limit`(≤300,默认 100) | `{events[]}`:内存中最近的安全事件(`hd_denied / hd_rate_limited / hd_scan_detected / hd_blocked / hd_abuse_blocked`),落盘在 `DATA_DIR/logs/security.log` |
| GET `/security/watermark` | users | `code=U-XXXXXX` | `{matches:[{id,username,role}]}`:由水印里的动态标识反查用户(遍历全部用户计算 HMAC) |

### 8.12 压缩包 / 打包分享 / 横幅(定义在 `server/api/jobs.ts`,流程见 §6.16 / §7.7 / §7.8)

| 方法 路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| POST `/jobs/fetch` | upload | `{urls[]\|url, album?, dir?, storage?, duplicate?, keepName?, note?(需 media.edit)}` | 创建**直链后台下载**任务(单任务 ≤200 条、每人进行中 ≤10 个),立即返回任务 DTO(`kind:"fetch"`);下载入库在后台泳道进行,流程见 §7.7.1 |
| POST `/jobs/archive/fetch` | upload | `{url(.zip 直链), password?, album?, storage?, autoSub?, duplicate?, keepName?}` | 创建**压缩包直链下载**任务(每人下载中 ≤3 个):服务器下载到数据目录并显示进度,完成后与本地上传同流程解压;返回任务 DTO(`status:"downloading"`、`params.source:"url"`);链接/目标/密码非法 → 400,目标只读/不可见 → 403/404,`autoSub` 需 `album.manage`;下载阶段的失败(内网地址、非 ZIP、超限等)体现在任务 `failed` + `error`,流程见 §7.7.2 |
| POST `/jobs/archive/init` | upload | `{filename(.zip), size, lastModified?, album?, storage?, autoSub?, duplicate?, keepName?}` | 创建或续传压缩包上传:返回 `{jobId, chunkSize, total, size, received[], resumed}`;目标只读/不可见 → 403/404,`autoSub` 需 `album.manage` |
| GET `/jobs/archive/:id` | upload | — | 已收分片(断点续传) |
| PUT `/jobs/archive/:id/chunk` | upload | query `index`;body 原始二进制 | 上传一个分片(并行/乱序/幂等,长度须等于应有大小) |
| POST `/jobs/archive/:id/complete` | upload | `{password?, album?, autoSub?, duplicate?, keepName?}` | 分片齐全后入队解压;缺片 409 `chunks_missing` |
| GET `/jobs` | user | — | 我的进行中任务 + 最近 5 分钟内结束的任务(全局托盘用);另含已停滞(>60s 没有新分片)的未完成压缩包上传(`status=uploading`),托盘可见并可取消 |
| GET `/jobs/:id` | user | — | 任务详情与实时进度(所有者或管理员) |
| POST `/jobs/:id/background` | user | — | 标记「后台执行」 |
| POST `/jobs/:id/retry` | user | — | 重试解压(压缩包仍保留时);`fetch` 任务只重试失败的链接 |
| DELETE `/jobs/:id` | user | — | 取消上传 / 中止解压或直链下载 / 删除记录与残留 / 删除打包 |
| POST `/jobs/pack` | share | `{ids[]\|album, includeSub?, includePrivate?(默认 false:只含 public 子相册), password?, expireHours?(缺省 24;null=永久)}` | 创建打包任务;另需 `original` 权限(打包 = 读原文件);密码解不出会让任务失败而不是生成无密码 ZIP |
| GET `/shares` | share | `all=0`(管理员默认看全部) | 分享列表(含实时进度、来源详情、直链) |
| PATCH `/shares/:id` | share | `{expireHours}` | 修改有效期(从现在起算;null=永久) |
| DELETE `/shares/:id` | share | — | 删除压缩包与记录 |
| GET `/banners` | user | — | 我的未确认横幅 |
| POST `/banners/:id/ack` | user | — | 确认(之后才消失) |

直链:`GET /s/<token>/<文件名>.zip`(公开,免登录,支持 HEAD / Range)。**快照式分享**:内容是创建那一刻的快照,之后改相册可见性不会让旧链接失效;但创建者被删除/禁用/失去 `share` 权限后链接立即 404。

### 8.13 收藏夹(定义在 `server/api/favorites.ts`,**全部需要登录,数据按用户隔离**)

收藏只记录「用户 → 媒体(→ 分类)」的指向,不复制也不移动源文件。媒体列表项(`GET /media`、`GET /favorites/media`)带 `fav:boolean`(游客恒为 false)。

| 方法 路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| GET `/favorites/folders` | user | — | 我的分类 `{folders:[{id,name,count}], total, uncategorized}`;计数只含当前仍可见的媒体 |
| POST `/favorites/folders` | user | `{name}` | 新建分类(≤30 字符、不区分大小写不可重名 409、最多 100 个) |
| PATCH `/favorites/folders/:id` | user | `{name}` | 重命名(只能改自己的,否则 404) |
| DELETE `/favorites/folders/:id` | user | — | 删除分类:只删标识,仅属于该分类的收藏退回「未分类」,返回 `{released}` |
| GET `/favorites/media` | user | `folder=all\|_none\|<分类id>`、`kind`、`q`、`order`、`cursor`、`limit` | 收藏列表(按收藏时间排序,多分类的媒体在「全部」里只出现一次);只返回仍存在且当前有权查看的媒体 |
| POST `/favorites/remove` | user | `{ids[1..2000]}` | 批量取消收藏 |
| GET `/favorites/item/:mediaId` | user | — | 某媒体的收藏状态 `{fav, folders[]}` |
| PUT `/favorites/item/:mediaId` | user | `{folders?: string[]}` | 收藏 / 改归类(缺省=保持原归类,新收藏进「未分类」;`[]`=放回未分类;分类必须属于自己);**媒体必须对当前用户可见**,否则 404 |
| DELETE `/favorites/item/:mediaId` | user | — | 取消收藏 |


### 8.14 入口门禁(定义在 `server/api/gate.ts`;除 config / revoke 外均**不受门禁限制**,流程见 §4.6)

| 方法 路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| GET `/gate/info` | public | — | 入口配置:`enabled、level、levelName、passHours、games[{id,name,brief,goal,sec}]、hasPass、loggedIn`;**不含暗号** |
| POST `/gate/challenge` | public | `{game}` | 开一局(IP 限流 40/分):返回 `{challenge, seed, game, level, goal, sec, tickMs}`;未启用的游戏 400 |
| POST `/gate/solve` | public | `{challenge, log}` | 服务端重放核验(IP 限流 20/分),通过 → `{passed:true, hours}` + `Set-Cookie: pgs_gate`;失败 400 `gate_failed`;挑战只能用一次 |
| POST `/gate/sigil` | public | `{seq:number[]}` | 提交最近的星座点击历史;**始终 200**,匹配暗号时 `{ok:true}` + `Set-Cookie`,否则 `{ok:false}`;限流 / 格式错误同样静默 |
| GET `/gate/config` | settings | — | 完整入口设置(含暗号;尚未生成则先随机生成) |
| POST `/gate/revoke` | settings | — | 撤销所有游客通行证(`epoch+1`),返回 `{epoch}` |

入口设置本身通过 `PUT /settings` 的 `gate` 字段保存(见 §8.2,校验见 §6.5)。

### 8.15 在线分享(定义在 `server/api/shares.ts`,流程见 §4.6)

管理接口(权限 `share`;admin 看全部,其余只看 / 改自己创建的):

| 方法 路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| POST `/online-shares` | share | `{kind:"album"\|"media", target:<相册code\|文件id>, hours}` | 创建;`hours` 必填(0.0833~8760);创建者本人必须能看到目标,`_unsorted` 与未就绪文件 400;返回含 `token、url、expiresAt` |
| GET `/online-shares` | share | `kind`、`target` | 列表(最多 500,含 `expired、views、targetMissing`) |
| PATCH `/online-shares/:id` | share | `{hours}` | 从现在起重新计时 |
| DELETE `/online-shares/:id` | share | — | 撤销,链接立即 404 |

公开接口(凭令牌,不受门禁限制;无效 / 过期统一 404,按 IP 限流无效令牌):

| 方法 路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| GET `/share/:token` | public | `a`(子相册 code)、`count=1` | 相册:当前相册 + 子相册 + 面包屑(仅分享范围内);`album.mediaCount`=当前相册自身文件数,`album.childCount`=直接子相册总数(含隐藏),`album.hiddenChildCount`=其中被隐藏(私密,不分享)的个数,`album.hiddenTotal`=当前相册以下全部隐藏相册数;`children` 与文件统计 / 封面只按分享范围计算,隐藏相册只给数量不给名称\1 `item` |
| GET `/share/:token/media` | public | `a`、`offset`、`limit` | 相册分享的文件列表(当前相册自身);文件分享 404 |
| GET `/share/:token/m/:id` | public | — | 文件详情(无 EXIF / 备注 / 路径),范围外 404 |
| GET `/share/:token/m/:id/thumb` | public | — | 缩略图 |
| GET `/share/:token/m/:id/preview` | public | — | 预览图(`dl=1` 也只给预览) |
| GET `/share/:token/m/:id/hd-token` | public | `w` | 申请 HD 令牌(与 `/media/:id/hd-token` 共用限流) |
| GET `/share/:token/m/:id/hd` | public | `t` | 带水印 HD 预览 |
| GET `/share/:token/m/:id/stream` | public | `t` | 视频播放(沿用播放令牌与 Range) |

### 8.16 生图工作台(定义在 `server/api/imagegen.ts`,全部需要 `imagegen` 权限,默认仅 admin,可在权限管理中授予其他称号)

**多账户隔离(v1.6.19)**:接口配置(含加密 Key)存 `pgs_settings` 的 `imagegen:<用户id>`,任务带 `ownerId`,上传参考图放 `DATA_DIR/imagegen/refs/<账户目录>/`;所有读写按当前账户过滤,别人的任务 / 参考图一律 404。旧版全局配置(key=`imagegen`)与旧任务由第一位读取的管理员认领。创建任务另需 `upload` 权限(结果按上传入库);相册图片参考图每次读取都按**当前账户**重新校验可见性(收回 `browse.private` 后私有相册 / 未归类立即不可用,抽图相册、固定参考图、目标相册同理)。

| 接口 | 说明 |
|---|---|
| GET `/imagegen/config` | 当前配置(不含 Key 明文) |
| PUT `/imagegen/config` | 保存 `{activeId?, model?, timeoutSec?}`;兼容旧字段 `baseUrl/apiKey/clearKey`(作用于当前配置) |
| POST `/imagegen/profiles` | 新增 / 更新配置 `{id?, name?, baseUrl, apiKey?, clearKey?, models?(数组或逗号分隔串), activate?}`,返回完整配置 |
| DELETE `/imagegen/profiles/:id` | 删除配置 |
| POST `/imagegen/models/all` | 统一模型列表:返回 `{groups:[{profileId,name,models,source:manual\|remote,error?}]}`;手填了模型名的配置直接列出,没填的并行请求各自的 `/models` |
| POST `/imagegen/models` | 拉取某配置(`profileId`,缺省=当前)的模型列表;可带未保存的 `{baseUrl, apiKey}` 测试 |
| POST `/imagegen/refs` | 上传参考图(multipart,单张 ≤30MB;每账户最多保留 120 张) |
| GET `/imagegen/refs/:id` | 预览已上传的参考图 |
| GET `/imagegen/tasks` | 任务列表与进度 |
| POST `/imagegen/tasks` | 创建任务 `{prompt, model, size, quality, background, outputFormat, n, extra, rounds, concurrency, fixedRefs[], poolAlbum, poolRecursive, perRound, targetAlbum, saveNote, profileId?, fallbackIds[], batch, targetCount}` |
| POST `/imagegen/tasks/:id/cancel` | 取消进行中的任务 |
| POST `/imagegen/tasks/:id/retry` | 重试失败 / 取消的批次 |
| DELETE `/imagegen/tasks/:id` | 删除任务记录(默认图片保留)。`?files=1` 同时**物理删除该任务生成的全部图片**(`deleteMediaByIds(purge=true, block=false)`,不进黑名单;需 `media.purge`,否则 403;文件被拒绝删除如只读挂载目录时整体中止、记录保留),返回 `{deleted, files:{requested,removed,failed[]}\|null}` |

### 8.17 Prompt 记录(定义在 `server/api/prompts.ts`,全部需要 `imagegen` 权限,数据按账户隔离)

| 接口 | 说明 |
|---|---|
| GET `/prompts` | 列表 `{prompts, tags:[{name,count}], total}`;参数 `q`、`tag`(可重复)、`match=any\|all`、`from`/`to`(创建时间)、`sort=updated\|created\|title`、`order` |
| GET `/prompts/export` | 下载 ZIP(分支树文件夹 + `prompts.xml`);`ids=a,b` 只导出这些 |
| POST `/prompts/import` | multipart:`file`(.zip / .md)、`mode=merge\|overwrite`;返回 `{added,updated,skipped,conflicts,removed}` |
| GET `/prompts/:id` | 单条 |
| POST `/prompts` | 新建 `{content, title?, tags?, parentId?}`(带 `parentId` = 分支) |
| PATCH `/prompts/:id` | 修改 `{title?, content?, tags?, expectedUpdatedAt?}`;版本不符返回 409 |
| DELETE `/prompts/:id` | 删除;`branches=all` 连同分支,缺省分支上移一层 |

### 8.18 找相似(定义在 `server/api/similar.ts`,公开接口,可见性同文件详情,流程见 §6.19)

| 接口 | 说明 |
|---|---|
| GET `/media/:id/similar` | 按感知哈希查找相似图片;参数 `page`(默认 1,越界回落到最后一页)、`size`(6~60,默认 24)。返回 `{items[含 similarity(0~100)/distance], total, page, pages, size, state{tier: memory\|stream\|busy, partial, indexed, total, bits, pressure, note?}}`;仅图片(视频 400)、基准图不可见 404、频繁 429;`state.indexed/total` 是**全库口径**(含私有相册),仅具备 `browse.private` 的账户返回真实值,其余置 0 |


## 9. 支持的文件类型
图片:`jpg jpeg png gif webp avif bmp tif tiff heic heif hif`(动态 WebP、GIF、APNG 在高清预览中均保留多帧动画并转为动态 WebP 输出,缩略图/预览图仍取首帧;APNG 通常以 `.png` 命名,也接受 `.apng` 扩展名;HEIC 由 `heic-convert` 解码;BMP 优先由 `ffmpeg` 转临时 PNG,无 `ffmpeg` 时回退 `media/bmp.ts`)。
视频:`mp4 m4v mov webm mkv avi wmv flv 3gp mpg mpeg ts`(封面/元数据依赖 ffmpeg/ffprobe,浏览器能否播放取决于编码)。
增减类型:改 `server/media/types.ts` 的 `IMAGE_EXT / VIDEO_EXT`,并同步 `cli/pgs.mjs` 的 `EXT`。

## 10. 环境变量(`.env`)

| 变量 | 默认 | 说明 |
|---|---|---|
| `DATABASE_URL` | — | PostgreSQL 连接串(`DB_DRIVER=postgres` 时必填) |
| `DB_DRIVER` | 自动 | `postgres` / `sqlite`;未设置时有 `DATABASE_URL` 用 postgres,否则 sqlite |
| `SQLITE_FILE` | `DATA_DIR/pgs.sqlite` | SQLite 数据文件(`DB_DRIVER=sqlite`) |
| `TZ` | `Asia/Shanghai` | 站点默认时区(IANA);通知发布时间与日期分组按它换算,部署后可在设置页改 |
| `PORT` | 3000 | 服务端口(`next start` 直接读取) |
| `ADMIN_USER` / `ADMIN_PASSWORD` | `admin` / `admin123456` | 超级管理员;每次启动同步到数据库。**生产环境若仍是占位/弱口令会拒绝启动**(`secret.ts#isWeakAdminPassword`:去掉末尾数字符号后命中 admin/password/changeme/change-me 等黑名单,或 <8 位);拒绝时 `/api/health` 与 `/api/v1/health/ready` 返回 503,容器会显示 unhealthy |
| `SESSION_SECRET` | 自动生成 | 令牌签名密钥;留空时生产环境自动生成并持久化到 `DATA_DIR/secret.key`(0600) |
| `SESSION_DAYS` | 30 | 登录令牌有效天数 |
| `COOKIE_SECURE` | 未设置时:`PUBLIC_BASE_URL` 为 https 则 true,否则 false | HTTPS 反代后建议显式设为 true |
| `PUBLIC_BASE_URL` | 空 | 生成文件链接用的对外地址(空则取请求头,并受 `ALLOWED_HOSTS` 约束) |
| `ALLOWED_HOSTS` | 空 | 可用于生成链接/水印的 Host 白名单,逗号分隔 |
| `TRUST_PROXY` | 0 | 信任几层反代;0 = 只信反代覆盖写入的 `X-Real-IP` |
| `DATA_DIR` | `./data` | 数据目录 |
| `THUMB_CONCURRENCY` | `min(4,CPU)` | 图片处理并发(1-128) |
| `VIDEO_CONCURRENCY` / `HEIC_CONCURRENCY` | 2 / 1 | 视频与 HEIC 解码单独限流 |
| `VIDEO_TRANSCODE` | true | 视频兼容播放总开关:浏览器无法直接解码的视频(MKV、HEVC 10-bit、DivX、AC-3 音轨等)由服务端 remux/转码为 H.264+AAC 的 MP4 缓存;`false` 则这类视频只能原样输出(需要 ffmpeg/ffprobe) |
| `VIDEO_TRANSCODE_CONCURRENCY` | 1 | 同时进行的 H.264 转码任务数(1-4;CPU 密集,小机器不要调大) |
| `SHARP_CONCURRENCY` | 2 | 每个 sharp 任务的 libvips 线程数(1-16;1C1G 低内存机器建议设 1) |
| `MEDIA_MAX_INPUT_MP` | 1000 | 派生图允许的最大输入百万像素(10-5000;超出以 `[LIMIT]` 拒绝,绝不被 `corrupt.ts` 误删原图)。对**非流式**编码(渐进 JPEG / 隔行 PNG / CMYK / 未知)生效;流式安全大图用下一行 |
| `MEDIA_MAX_STREAM_MP` | 4000 | 流式安全大图(基线 JPEG / 非隔行 PNG / 条带或瓦片 TIFF)的像素上限(10-20000),实际取它与 `MEDIA_MAX_INPUT_MP` 的较大者。这类编码内存与像素数基本无关,只多花 CPU 时间;保留上限是为了挡「几 MB 文件声明 10 万×10 万像素」的解压炸弹。手动「重新处理」可放宽到 20000MP,见 §6.8 `limits.ts` |
| `MEDIA_BUDGET_MB` | 自动推导 | 媒体处理软内存预算(MB,0-65536;默认按 `(limit×0.85 − baseRss)×0.7` 钳制在 256~2048;`0` 关闭预算约束) |
| `MEDIA_MAX_EST_MB` | `MEDIA_BUDGET_MB×1.5` | 单任务估算内存硬上限(MB,0-65536;超出直接以 `[LIMIT]` 拒绝;`0` 关闭硬上限) |
| `MEDIA_PRESSURE_GUARD` | true | 动态内存压力保护开关(根据 cgroup `anon`/RSS 水位自动折扣预算或暂停重任务) |
| `THUMB_WIDTH` / `PREVIEW_WIDTH` | 720 / 1600 | 派生图最大宽度 |
| `EXIF_READ_BYTES` | 1048576 | EXIF 只读文件头字节数(读不到再放大到 8MB) |
| `MAX_UPLOAD_MB` | 2048 | 单文件上限,0=不限(分片上传按整文件大小校验) |
| `UPLOAD_CHUNK_MB` | 50 | 大文件分片上传的分片大小(MB,0~512):大于该值的文件由网页端/CLI 自动分片上传,每片单独一个请求,应对 Cloudflare 橙/黄云(免费版单请求体 ≤100MB)——站点套 CDN 时必须保持 <100;0=关闭分片 |
| `ARCHIVE_MAX_MB` | 20480 | 压缩包上传(「压缩包」模式)的体积上限(MB),0 = 不限;压缩包恒走分片上传,解压出的单个文件仍受 `MAX_UPLOAD_MB` 限制 |
| `MIN_FREE_DISK_MB` | 1024 | 上传前要求的最小剩余磁盘,0=不检查 |
| `CORRUPT_AUTO_PURGE_HOURS` | 5 | 疑似损坏文件在停止上传满该小时数后自动清理(排除 `[LIMIT]`/`[INTERRUPTED]`),0=关闭 |
| `JSON_BODY_MAX_KB` | 1024 | JSON 请求体上限 |
| `DB_POOL_MAX` / `DB_STATEMENT_TIMEOUT_MS` / `DB_CONNECT_TIMEOUT_MS` / `DATABASE_SSL` | 10 / 20000 / 5000 / false | 连接池与慢查询保护 |
| `ALLOWED_MOUNT_ROOTS` | 空 | 逗号分隔白名单;留空时只允许数据目录与 `/photos /mnt /media /srv /home /volume1` |
| `SCAN_INTERVAL_MIN` | 0 | 挂载相册自动重扫间隔(分钟),0=关闭 |
| `SCAN_MAX_DEPTH` | 32 | 递归扫描最大目录深度(1-128);超出时计入 `truncated` 并在扫描结果中提示 |
| `SCAN_PRUNE_MAX_RATIO` / `SCAN_PRUNE_MIN_COUNT` | 0.3 / 20 | 扫描熔断:一次允许清理的最大消失比例与最小样本数 |
| `GUEST_META` | `basic` | 游客元数据级别:`full` / `basic`(去 GPS/序列号/作者邮箱/raw)/ `none` |
| `SEARCH_RATE_PER_MIN` / `KEY_RATE_PER_MIN` | 60 / 30 | 匿名搜索与无效密钥校验的每 IP 每分钟上限 |
| `FFMPEG_PATH` / `FFPROBE_PATH` | `ffmpeg` / `ffprobe` | 视频工具路径 |
| `HD_*` | 见 §10.1 | 高清预览:宽度/质量/并发/缓存/令牌/限流/水印 |

**解析规则(`config.ts`)**:`int()/num()` 只接受严格的整数 / 数字(`0abc` 不再被部分解析成 `0`),非法值回落默认值;超出允许范围会被钳制;`flag()` 只认 `1/true/yes/on` 与 `0/false/no/off`,拼错(如 `ture`)回落默认值而不是静默关闭。以上情况都会写入 `config.warnings`,启动时打印 `[config]` 警告并出现在 `/api/v1/health/ready` 的 `configWarnings`。

### 10.1 `HD_*` 变量(`config.hd`)

| 变量 | 默认 | 范围 | 说明 |
|---|---|---|---|
| `HD_WIDTH` | 2560 | 1024-4096 | 最大输出宽度(档位表 `[1280,1600,1920,2560,3840]` 中小于它的项 + 它自己) |
| `HD_MAX_HEIGHT` | 4096 | 1024-8192 | 最大输出高度(防超长图) |
| `HD_QUALITY` | 82 | 40-95 | 基图 WebP 质量;水印合成后的输出质量为 `min(95, HD_QUALITY+3)` |
| `HD_MAX_INPUT_MP` | 200 | 10-1000 | 单张原图允许的最大输入像素(百万),传给 sharp `limitInputPixels` |
| `HD_CONCURRENCY` | 3 | 1-32 | `convert` 与水印合成**共用**的并发闸门 |
| `HD_CACHE_DIR` | `DATA_DIR/cache/hd` | — | 缓存目录(容器内固定随 `/app/data` 卷持久化) |
| `HD_CACHE_MAX_MB` / `HD_CACHE_TTL_DAYS` | 2048 / 7 | 16-1048576 / 0.01-365 | 缓存**磁盘**上限(LRU,基图 + 游客水印成品合计)与过期天数;**不是内存上限** |
| `HD_TOKEN_TTL_SEC` | 90 | 15-3600 | 令牌有效期 |
| `HD_RATE_IP_PER_MIN` / `HD_RATE_USER_PER_MIN` / `HD_RATE_MEDIA_PER_MIN` / `HD_RATE_TOKEN_PER_MIN` | 30 / 40 / 120 / 60 | 1-100000 | 取图(IP/用户/媒体)与申请令牌(IP)的每分钟上限 |
| `HD_SCAN_DISTINCT` / `HD_SCAN_WINDOW_SEC` / `HD_SCAN_BLOCK_SEC` | 150 / 300 / 300 | 5+ / 30-86400 / 10-86400 | 批量访问检测:窗口内不同图片数上限 / 窗口秒数 / 封禁秒数 |
| `HD_WM_ENABLED` | true | — | 水印开关的**初始默认值**;运行时以设置 →「关于」保存的 `site.watermark.enabled` 为准 |
| `HD_WM_TEXT` | `Source: {host} · {project}` | — | **默认**水印模板(设置 →「关于」的自定义内容 `site.watermark.text` 非空时优先)。宏 `{host}`(请求域名,受 `PUBLIC_BASE_URL`/`ALLOWED_HOSTS` 影响)、`{project}`(`PROJECT_URL`) |
| `HD_WM_OPACITY` / `HD_WM_FONT_SIZE` / `HD_WM_ANGLE` / `HD_WM_DENSITY` | 8 / 16 / -30 / 3 | 1-100 / 8-96 / -90~90 / 1-5 | 透明度(%)/字号(按图宽在 0.7~1.4 倍间缩放)/角度/平铺密度 |
| `HD_WM_USER` | true | — | 登录用户叠加动态标识 `U-XXXXXX` |
| `HD_WM_FONT_FILE` | 空 | — | 空 = `node_modules/dejavu-fonts-ttf/ttf/DejaVuSans.ttf`(仅拉丁字符;中文水印需 CJK 字体文件) |

### 10.2 硬编码常量(**没有**环境变量)

| 常量 | 值 | 位置 | 影响 |
|---|---|---|---|
| `sequentialRead` | true(派生图) | `media/derive.ts` | 流式读取降低常规格式峰值 |
| 找相似(`server/similar`) | 内存索引预算 = 内存上限 3%(8~96MB),每图 24B;粗筛阈值 64 位前缀距离 ≤22,候选 ≤400,结果 ≤200;流式扫描每页 4000、预算 2.5s(压力 high 1.2s);排名缓存 90s、≤40 条;接口 60 次/分钟;索引器批量 4~48(AIMD)、启动延迟 30s、空闲 5 分钟轮询 | `server/similar/index.ts`、`lib/phash.ts` | 无环境变量:全部按内存上限 / 图片数 / 压力状态自动分档 |
| 图库长列表数据窗口 | live 条目上限:省电档或 ≤2GB 内存 400、≤4GB 640、默认 880、≥8GB 1280(按 80 一页淘汰);淘汰时与视口 / 查看器当前图保持 ≥40 条;收藏状态表 `favstore` ≤4000 条(旧的先丢) | `lib/gallery-window.ts#liveCap`、`Gallery.tsx#EVICT_MARGIN`、`lib/favstore.ts#FAV_MAP_CAP` | — |
| `sharp.cache` | false | `media/derive.ts` 模块加载时 | 关闭 libvips 操作缓存(线程数由 `SHARP_CONCURRENCY` 控制) |
| preview / thumb WebP 质量 | 84 / 84;thumb 高度上限 = 2×`THUMB_WIDTH` | `media/derive.ts#makeDerived` | — |
| HEIC→JPEG 质量 | 0.92 | `media/derive.ts#heicToJpeg` | 中间 JPEG 体积 |
| EXIF 最大读取 `EXIF_MAX_BYTES` | 64MB(TIFF 逐级放大 `EXIF_READ_BYTES`→8MB→64MB) | `media/metadata.ts` | 每个并发任务最多一个该大小的 Buffer |
| PNG / WebP 隐写提取像素上限 | 16,000,000 | `media/png.ts#readStealthInfo` | 超过不提取 |
| 相册备注长度上限 `ALBUM_NOTE_MAX` | 5000 字 | `albums.ts` / `AlbumNote.tsx` | 超出被截断 |
| 队列重试与崩溃回路上限 | 3 次(运行时退避 1s/4s/16s;崩溃中断达 3 次写 `[INTERRUPTED]`) | `queue.ts` / `ready.ts` | — |
| 老化阈值 `agingMs` / HD 等待超时 | 30s / 15s | `admission.ts` / `hd/service.ts` | 防大任务饥饿 / 超时返回 503 `hd_busy` |
| 启动恢复 pending 上限 | 20000 条 | `ready.ts` | 超出只警告 |
| 缓存 TTL | 相册树 10s、相册统计 5s、`/media-timeline` 与 `/media-days` 5s(按可见相册集合分桶,`async-cache.ts#keyedAsyncCache`)、水印短码反查索引 30s、黑名单外部键 5s、`/status` 5s、ffmpeg 探测 60s、Basic 认证 60s、用户对象 15s | `albums.ts` `blocklist.ts` `api/admin.ts` `auth.ts` | — |
| 流式大图低内存通道 | `LARGE_STREAM_COEFS`:derive = 210MB + 0.25MB/MP,hd-miss = 330MB + 0.25MB/MP(v1.6.6 按 490MP 真实扫描图实测重标定,此前 40MB + 1.0MB/MP 在 512MB~1GB 容器里把 490MP 估成 530MB 而误拒);`streamSafe` 判定:JPEG SOF0/1·8 位·1/3 分量、PNG 非隔行、TIFF 条带/瓦片未压缩块 ≤32MB(`TIFF_STREAM_BLOCK_BYTES`)·非 CMYK·8/16 位 | `media/estimate.ts` / `media/headers.ts` | 数百 MB 艺术扫描图不再被误判超限 |
| 软删除宽限期 `MISSING_GRACE_MS` | 7 天 | `albums.ts` | — |
| 原图原画预览(仅 admin) | 切片 512px;direct 阈值 ≤16MP 且 ≤48MB(多帧动图一律 direct);切片缓存 `cache/orig/` ≤8GB、3 天未访问过期、遗留 `.tmp-*` 30 分钟清除;失败任务保留 10 分钟;生成串行(`limiter(1,"orig")`)并按 `hardLimitMB(true)` 做内存准入、等待 ≤180s | `hd/original.ts` / `hd/origcache.ts` | 调整需同步 §7.6.1 |
| 黑名单失效记录自动清理 | 每 10 分钟检测,连续 2 次确认源文件缺失才删(`BLOCKLIST_PRUNE_INTERVAL_MS` / `BLOCKLIST_PRUNE_STRIKES`) | `blocklist.ts` / `ready.ts` | — |
| 扫描并发 / 探测并发 | 目录项 `stat` 8 路 / `probeLimiter` 4 路 | `albums.ts` / `queue.ts` | — |
| 登录失败限流 | IP 10 次 / 用户名 20 次 / 10 分钟 | `auth.ts` | — |
| HD 批量访问 / 异常拒绝计数主体 | 已登录按账户、游客按 IP(NAT 出口下不连坐同 IP 的其他登录用户) | `hd/guard.ts` | — |
| 限流表上限 | `rate.ts` 20000 键;HD 安全事件内存 300 条、日志 5MB 轮转 | `rate.ts` `hd/guard.ts` | — |
| 水印层缓存 / 游客成品缓存条目上限 | 水印层 ≤24 个(FIFO);游客成品 ≤5000 条;动图(WebP / GIF / APNG)最大帧数 `HD_ANIM_MAX_FRAMES = 300` | `hd/watermark.ts` / `hd/cache.ts` / `hd/service.ts` | — |
| 视频 Fast Start 缓存上限 | 容量 ≤4GB(或 2×`HD_CACHE_MAX_MB`),同步预热阈值 256MB,等待窗口 10s | `media/faststart.ts` | — |
| 视频兼容播放(转码)参数 | H.264 `veryfast` CRF 23 High yuv420p、最高 1080p、AAC 160k 立体声;缓存容量上限同 Fast Start(与其各自独立计容);排队/运行任务 ≤32;无进度 180s 强杀、单任务 ≤6h;ffmpeg 子进程 nice 10;失败退避 5s×2ⁿ(≤60s) | `media/compat.ts` | — |
| 非标容器(需 moov 规范化)处理 | ≤128MB 优先 FFmpeg 重封装(失败回退 patched),>128MB 只做 moov 原地规范化(patched,零拷贝);moov >32MB 不处理;修补后 moov 内存缓冲总预算 64MB | `media/faststart.ts` | — |
| 在线播放开放式 Range 窗口 | 起播 `max(4MiB, moovEnd+512KiB)`(moovEnd 未知 16MiB);Seek 4MiB;文件读取流水位 64KB | `media/mp4.ts`、`files.ts` | — |
| 导入/上传并发 | 上传 `concurrency` 默认 4(≤`THUMB_CONCURRENCY`);直链上传 `min(3, THUMB_CONCURRENCY)`;服务器路径导入默认 4(≤`THUMB_CONCURRENCY`),单次最多 20000 个文件 | `api/media.ts` | 只影响入库(落盘+哈希),不是解码并发 |
| 压缩包/打包常量 | 断点续传保留 24 小时;同时未完成上传 单用户 ≤4/全站 ≤40;解压/打包各一条串行泳道;进度 2 秒节流落库;清扫周期 1 分钟;打包有效期最长 87600 小时(10 年)或永久;单次打包 ≤200000 文件;压缩包条目 ≤100000;直链令牌 24 字节随机 | `archive/*` | — |
| 直链下载 | 连接+响应头超时 120s、最多 5 次重定向;正文空闲 30s、**总时长 30 分钟**;下载中每 64MB 复查剩余磁盘(低于 `MIN_FREE_DISK_MB` 中止);`/media/upload-url` 的并发闸是进程级共享(`min(3, THUMB_CONCURRENCY)`) | `media/fetch-url.ts` / `api/media.ts` | — |
| 在线分享并发流 | 单个 `/s/<token>` 同时最多 6 条下载流(超出 429) | `app/s/[token]/[[...name]]/route.ts` | 有效令牌不能被无限并发整包下载;无效令牌另按 IP 限流 |
| 解压自动建子相册上限 | 单个压缩包最多 2000 个含文件的不同目录(超出的文件记失败) | `archive/extract.ts` | 每个新目录都要建相册行并读全表 |
| 分片上传会话 | `init` 串行化(配额检查不被并发穿过);创建后 24h 硬上限(即使一直有分片也回收) | `media/chunks.ts` `ready.ts#cleanTmp` | — |
| 视频截图暂存上限 | 每人 6 张 / 全局 40 张 / 全局 1GB(超限 429) | `media/frame.ts` | 成品为原分辨率无损 PNG,保留 30 分钟 |
| 兼容转码启动限流 | 只在「新建转码任务」时计数:游客 4 次/分钟/IP、登录用户 20 次/分钟(轮询已有任务不计) | `api/media.ts` + `media/compat.ts#compatStatus(onStart)` | 防匿名者逐个触发全片转码占满通道 |
| 星座暗号全站失败总闸 | 每小时累计失败 ≥ 200 次后窗口内拒绝一切暗号 | `gate.ts` | 与来源无关,防分布式穷举 |
| 镜像环境 | `HOME=/home/node`、`XDG_CACHE_HOME=/tmp/.cache`(入口脚本与 `config.ts` 自动回退到 `$DATA_DIR/cache` 或 `/tmp/.cache-<uid>`)、`UV_THREADPOOL_SIZE=12`(compose 可覆盖)、`MALLOC_ARENA_MAX=2`、`LD_PRELOAD=libjemalloc`、`NODE_OPTIONS=--max-old-space-size=${PGS_NODE_HEAP_MB:-1024}` | `Dockerfile` / `docker-compose.yml` | 非 root 字体缓存、libuv 线程池与内存碎片 |

### 10.3 docker compose 的变量传递规则(重要)

`docker-compose.yml` 的 `app.environment` 采用**最小权限显式白名单映射**(不使用整份 `env_file:` 注入,以免把 `PGS_DB_PASSWORD` 等宿主机/数据库变量暴露进应用容器):

1. **无前缀标准名优先 + 兼容历史 `PGS_*` 前缀**:对曾有 `PGS_*` 别名的变量统一写为 `${THUMB_CONCURRENCY:-${PGS_THUMB_CONCURRENCY:-}}`,其余变量写为 `${NAME:-}`;未设置时传空串交由 `src/server/config.ts` 计算默认值(例如 `THUMB_CONCURRENCY` 的 `Math.min(4, cpu)` 与 `MEDIA_BUDGET_MB` 的容器内存自适应推导),**禁止在 compose 中硬编码数字默认值**。
2. **显式不映射项**:`PORT`(容器内固定 3000)、`DATA_DIR`(容器内固定 `/app/data`)、`HD_CACHE_DIR`(默认随 `/app/data` 卷持久化)。
3. **自动化门禁**:`node scripts/check-config.mjs` 强制校验 `src/` 读取的每一个环境变量均已在 `docker-compose.yml` 映射(或在 `NOT_MAPPED` 白名单登记理由)且已在 `.env.example` 说明。

## 11. 命令行(`cli/pgs.mjs`)

零依赖,Node ≥ 22。认证:`PGS_URL` + (`PGS_TOKEN` 或 `PGS_USER`/`PGS_PASSWORD`);`pgs login` 会把令牌连同 `url` 存到 `~/.config/pgs/credentials.json`(0600);**未指定 `--url`/`PGS_URL` 时默认使用保存的 url,且已保存的令牌只发往它当初登录的服务器**(地址不一致时不发送并提示;显式 `--token`/`PGS_TOKEN` 不受限)。非幂等请求(POST/PATCH,上传类除外)只在 429 时重试,不对 5xx/超时重试,避免重复创建资源。参数解析用 `util.parseArgs`,未知参数直接报错。

```
node cli/pgs.mjs login [--user 名] [--password-stdin] | logout [--all]   (--all:同时让该账户所有设备令牌失效)
node cli/pgs.mjs status | status queue [--watch]
node cli/pgs.mjs album list [--tree] | info <code> | status <code>
node cli/pgs.mjs album create <名称> [--parent 代码] [--public] [--storage local]
node cli/pgs.mjs album mount <绝对路径> [--name 名] [--parent 代码] [--public] [--no-recursive] [--no-readonly]
node cli/pgs.mjs album set <code> [--name] [--public|--private] [--cascade] [--readonly|--no-readonly] [--parent 代码|root] [--pin|--unpin] [--order N]
node cli/pgs.mjs album rm <code> [--delete-media] [--purge]      |  album scan <code> [--wait]
node cli/pgs.mjs upload <文件/目录...> [--album 代码|--dir /绝对路径] [--storage local] [-c 并发] [--duplicate skip|keep] [--keep-name] [--note 文本] [--chunk-mb N] [-r] [--dry-run]
node cli/pgs.mjs import <服务器路径...> [--album|--dir|--storage] [-c 并发]
node cli/pgs.mjs media list [--all] [--cursor C] [--json] | get <id> [--links] | note | rm | move | reprocess
node cli/pgs.mjs blocklist list | restore <id> | purge <id>
node cli/pgs.mjs key list | key set [--key K] [--ttl never|24h|<小时>] [--label L] | key rm <id> | key rm --key K
node cli/pgs.mjs key file <媒体id> [--ttl never|24h|<小时>] [--label L]  |  key files <媒体id>      单文件临时密钥
node cli/pgs.mjs user list | add <名> --pw 密码 [--role r] | set <名> [--role r] [--pw p] [--disable|--enable] | rm <名>
node cli/pgs.mjs settings get | set '<JSON>' | icon <文件> | icon-reset
node cli/pgs.mjs reprocess | regenerate-derived
```
`upload` 遇到大于服务端 `UPLOAD_CHUNK_MB`(或 `--chunk-mb N` 指定阈值)的文件自动走分片上传(init → PUT 分片 → complete,适配 Cloudflare 单请求 100MB 限制);`upload` 会先流式计算 SHA-256 调 `POST /media/exists` 跳过已存在文件,因此可反复执行做幂等同步;请求带 120 秒超时与 429/5xx 指数退避重试。新增 API 后,同步在 CLI 的 `main()` switch 里加子命令。

## 12. 常见改动速查

| 想做什么 | 改哪里 |
|---|---|
| 新增 REST 接口 | `server/api/<模块>.ts` 里 `route(...)`;业务逻辑放 `server/*.ts`;更新 §8 与 CLI |
| 新增功能权限 | `lib/perms.ts` 的 `Perm` 与 `PERM_DEFS`(名称/简介/默认最低称号/是否允许游客,「权限管理」页自动出现该选项);路由 `access` 或 `can()` 里使用;UI 用 `useApp().can()`;同步 §4.5 表格 |
| 新增 / 调整称号 | `lib/perms.ts` 的 `Role`、`ROLES`、`ACTORS`、`ACTOR_DEFS`(顺序即阶梯)与各 `PERM_DEFS.min`;`pgs_users.role` 是纯文本无需迁移;同步 §4.5 与 `cli/pgs.mjs` 帮助 |
| 改权限管理页 / 矩阵规则 | 页面 `components/settings/PermissionsTab.tsx`;校验与不变量 `server/permissions.ts#normalizeMatrix`、`lib/perms.ts#lockReason`;接口 `server/api/permissions.ts` |
| 新增存储后端 | `server/storage/index.ts` 增加驱动与 `StorageCode`;`ingest.ts#resolveTarget` 增加选择逻辑 |
| 调整派生图尺寸/质量 | 环境变量 `THUMB_WIDTH/PREVIEW_WIDTH`;质量在 `media/derive.ts#makeDerived` |
| 增加元数据字段 | `media/metadata.ts`(提取)+ `lib/meta-labels.ts`(显示);搜索文本在 `buildSearchText` |
| 支持新的 AI 工具参数格式 | `media/ai.ts#detectAi` |
| 视频拖动进度条无效 / Range 被吞 | 先跑 `node scripts/check-range.mjs <URL> --user … --password … --origin-ip <源站IP>` 判定是 CDN 还是源站反代;应用侧自检在 `media/playback.ts` + `/status.playback`;反代部署与排查见 README「首次用域名反代」(宝塔 `proxy.conf` 全局 `proxy_cache`、`/api/v1/media` 301 等坑) |
| 改 WebDAV 挂载 / 浏览 / 扫描 / 存储驱动 | `server/storage/webdav.ts`(客户端、驱动、连接登记)、`server/albums.ts#mountWebdav/scanDavOne`、`server/api/albums.ts`(`/albums/mount-webdav`、`/webdav/browse`)、`components/settings/WebdavMountDialog.tsx`;上传目标解析见 `server/media/ingest.ts#resolveTarget` |
| 改生图(接口 / 参数 / 批量抽图 / 界面) | 服务端 `server/imagegen/*`、`server/api/imagegen.ts`;前端 `components/studio/*`、`lib/imagegen.ts`;测试 `scripts/test-imagegen.mjs` |
| 改 Prompt 记录(格式 / 合并规则 / 界面) | `lib/prompts.ts`(格式、筛选、合并,同步 `scripts/unit/prompts.test.mjs`)、`server/prompts/*`、`server/api/prompts.ts`、`components/prompts/*`(卡片表面常驻按钮行 `.pacts`:复制 / 去生图 + `more` 的编辑 / 分支 / 删除,小号字,样式在 `globals.css` 末尾) |
| 改视频兼容格式(转码 MP4)留存时间 / 默认 TTL | 单视频设置:`media/compat.ts`(`ttlMsOf`/`applyCompatRetention`/`compatRetentionInfo`)、`media/service.ts#updateMedia`、`components/Viewer.tsx`(`RETENTION_CHOICES` 下拉);全局默认 `HD_CACHE_TTL_DAYS` |
| 改文件重命名规则 | `albums.ts#renameMediaFile / normalizeNewFilename`(校验、扩展名保持、磁盘改名)、`media/service.ts#updateMedia`、`components/Viewer.tsx#saveName` |
| 视频只有封面/进度条在走/无法播放 | 先看详情接口的 `playback`(`ladder`/`reasons`)与 `/status.videoCompat`;判定规则改 `lib/playback-plan.ts#planPlayback`(同步 `scripts/unit/playback-plan.test.mjs  unit/tzday.test.mjs`),转码参数改 `media/compat.ts#buildArgs`,前端降级与进度改 `components/useVideoPlayback.ts` |
| 改原文件/视频保护策略 | `server/files.ts#serveMedia` 与 `server/keys.ts` |
| 改详情页「文件链接」/单文件临时链接 | 前端 `components/FileKeyPanel.tsx`(过期选项 `CHOICES`)、挂载点 `components/Viewer.tsx`;服务端 `server/keys.ts#createFileKey/listFileKeys/verifyKey`、路由 `server/api/admin.ts`(`/media/:id/keys`) |
| 改可见性规则 | `server/albums.ts`(`effectivelyPublic/visibleIds`)与 `media/service.ts#canSee` |
| 改扫描熔断阈值 / 软删除宽限期 | `SCAN_PRUNE_MAX_RATIO`、`SCAN_PRUNE_MIN_COUNT`;宽限期在 `albums.ts#MISSING_GRACE_MS` |
| 改游客可见元数据 | `GUEST_META`;裁剪逻辑在 `media/service.ts#guestMetaView` |
| 改图片 ID 搜索规则 | `media/service.ts`(`pushCommonFilters` 与 `idCandidate`) |
| 改备注的公开范围 / 备注搜索 | `media/service.ts`(`mediaDetail` 的 `note`、`mediaDto#hasNote`、`pushCommonFilters` 的 `note` 匹配);编辑权限仍在 `api/media.ts` 的 `PATCH /media/:id`(`media.edit`)与前端 `Viewer.tsx#saveNote`;在线分享不输出备注见 `shares.ts` |
| 改限流阈值 | 登录:`auth.ts` 的 `FAIL_MAX_IP/FAIL_MAX_USER`;匿名搜索与密钥:`SEARCH_RATE_PER_MIN`、`KEY_RATE_PER_MIN`(`server/rate.ts`) |
| 改令牌有效期 / 强制下线 | `SESSION_DAYS`;强制下线调用 `auth.ts#bumpTokenVersion(userId)` |
| 改挂载目录白名单 / 只读 | `ALLOWED_MOUNT_ROOTS`;`albums.ts#assertMountAllowed`、`pgs_albums.readonly` |
| 新增主题预设 | `lib/theme.ts#PRESETS`(自动出现在设置页) |
| 改入口门禁(开关 / 通行证 / 暗号 / 小游戏难度 / 豁免接口) | 服务端 `server/gate.ts`(通行证、暗号、挑战)、`server/api/gate.ts`、`router.ts`(游客拦截)、`page-access.ts` + `app/layout.tsx` / `app/(app)/layout.tsx`(页面外壳)、`app/f/[id]/route.ts`;设置 `server/settings.ts#GateSetting`;前端 `components/gate/*`(入口页)与 `settings/GateTab.tsx`;规则 `lib/gate-games.ts`(**前后端共用,改规则会让进行中的挑战失效**);星座数据 `lib/zodiac.ts`;测试 `scripts/unit/gate.test.mjs` + e2e `gate` 章节 |
| 改在线分享(范围 / 有效期 / 页面) | 服务端 `server/shares.ts` + `server/api/shares.ts`(输出复用 `files.ts#serveMedia` 的 `shareOk` 与 `hd/service.ts` 的 `bypassVisibility`);表 `pgs_shares`;前端 `components/ShareDialog.tsx`(弹窗)、`ShareView.tsx`(`/v/<token>` 只读页)、`settings/ShareTab.tsx`(总览);入口:`AlbumsView.tsx` 页头 / `Viewer.tsx` 顶栏;测试 e2e `share` 章节 |
| 改启动页 | `components/Splash.tsx`;动画 CSS 在 `app/globals.css`;配置项在 `server/settings.ts`(支持 `title`/`subtitle` 可替换文本与自动字号适配) |
| 改挂载相册「重新扫描」的提示与自动刷新 | `components/AlbumActions.tsx#rescan`(扫描结果 → 先派发 `pgs:albums`(相册头部计数/子相册)与 `pgs:changed`(图库 `silentRefresh`,不整页刷新、不清空、不动滚动位置),再用 `lib/favstore.ts#favToast(msg, ms)` 的不阻塞轻提示报告;仅深层目录被截断时弹对话框);服务端 `albums.ts#scanAlbum`、路由 `api/albums.ts#/albums/:code/scan` |
| 改相册页/设置页顶部常驻工具条 | `app/globals.css` 的 `.subbar`(`position: sticky`,`top` 必须与 `Shell.tsx` 中 `<main>` 的 `padding-top` 保持一致);相册页内容在 `AlbumsView.tsx`(新建在左、显示切换在右),设置页导航在 `settings/SettingsView.tsx`(桌面左侧栏 `.set-nav`、窄屏顶部 `.subbar-tabs`;标签只在 `click` 时切换,不用 `pointerdown`,横滑时手指按在标签上不会误选中) |
| 改设置页外观 / 新增设置分区 / 设置行与开关样式 | 分类 / 小节 / 页头说明在 `settings/SettingsView.tsx#all(GroupDef.secs)`;通用组件 `settings/ui.tsx`;样式 `app/globals.css` 末尾「设置页」段(`.set-*`;`.set-main` 作用域会统一美化仍用 `<section class="panel">` 的旧分区、表单控件与复选框);新增小节 = 在对应分类的 `secs` 里加一项(`ok` 写权限判断、`node` 渲染面板),新增分类 = 在 `all` 加一个 `GroupDef`;设置页入口路径文案统一写成「设置 → 分类 → 小节」 |
| 改相册分类显示方式(卡片/列表) | `components/AlbumsView.tsx#useAlbumViewMode / Card / Row` |
| 改底部工具栏的类型筛选 / 排序菜单、右下角「+」上传球 | `components/DockMenus.tsx`(菜单项、二级菜单)、`components/Shell.tsx`(`setParams/pickSort`、URL 参数 `kind/sort/order`)、`components/UploadBall.tsx`;排序实现 `components/Gallery.tsx#params` → 服务端 `media/service.ts#listMedia/listFavoriteMedia`(`sort=size` 游标 `encSize/decSize`);样式 `app/globals.css` 的 `.dockpop* / .upball / html[data-pgs-upball]` |
| 改相册内多选/批量移动/批量删除(小黑球、圆圈选框、目标相册选择、垃圾桶) | `components/Gallery.tsx`(选择状态 `selecting/selected`、`selectAll`、`moveSelected`、`deleteSelected`/`askDeleteMode`;瓦片 `MasonryTile` 的 `selecting/checked`)、`components/SelectionBall.tsx`(功能球)、`components/AlbumPickerDialog.tsx`(目标相册文件树);样式 `app/globals.css` 的 `.selball* / .mtile .selmark / .mtile.checked`(回到顶部按钮 `.scrolltop` 在 `html[data-pgs-ball]` 下上移让位);后端沿用 `media/service.ts#batchAction`(move 逐项搬移返回 `results[]`;delete 返回 `{affected,failed[]}`) |
| 改视频截图(时间点/文件名规则/抽帧参数/取消/保存相册) | 服务端 `server/media/frame.ts`(`runFfmpeg` 参数、`frameFilename`、`FRAME_TTL_MS`)+ `api/media.ts#/media/:id/frame`、`/media/frame/:token[/save]`;前端 `components/VideoFrameCapture.tsx`(按钮、蒙版、取消)、挂载点 `components/Viewer.tsx` 顶栏、相册选择 `components/AlbumPickerDialog.tsx` |
| 改在线分享页(`/v/<token>`)的相册瀑布流 | `components/ShareView.tsx#ShareMasonry/shareCols`(JS 分列:最矮列优先、按真实宽高比;手机恒 2 列,其余按内容区宽度 3/4/5 列);样式复用 `app/globals.css` 的 `.masonry/.masonry-col/.mtile`,**不要改回 CSS `column-width`**(手机浏览器上会退化成一行一个) |
| 改图库布局 | `components/Gallery.tsx#columns`(分列算法,最矮列优先)、`app/globals.css` 的 `.masonry/.mtile`;列数由 `cols` 状态按视口宽度决定 |
| 改图库长列表内存 / 淘汰策略(连续浏览数千张) | 纯逻辑 `lib/gallery-window.ts`(`liveCap`、`evictHead/evictTail`、`layoutAll`、`dropFromPages`,同步 `scripts/unit/gallery-window.test.mjs`);接线在 `components/Gallery.tsx`(`st` 数据窗口 ref + `store` 状态、`fetchPage` 追加后淘汰头部、`loadHead` 回滚加载头部、`removeIds`、`silentRefresh` 只对账 live 段、滚动驱动加载的 effect);收藏状态表上限 `lib/favstore.ts#FAV_MAP_CAP` |
| 改找相似(算法 / 阈值 / 降级 / 弹窗 / 按钮) | 算法与阈值 `lib/phash.ts`(同步 `scripts/unit/phash.test.mjs`);索引、查询、降级与索引器 `server/similar/index.ts`;接口 `server/api/similar.ts`(列表 DTO 在 `media/service.ts#visibleMediaByIds`);表 `pgs_media_phash`(`schema.ts` + `bootstrap.ts` 双 DDL);前端按钮 `components/Viewer.tsx`(「图片详情」标题右侧)、弹窗 `components/similar/*` + `SimilarHost.tsx`(挂在 `Shell.tsx`);图生图交接 `components/prompts/handoff.ts#sendRefToStudio` + `ImageStudio.tsx` 的交接 effect;测试 `scripts/test-similar.mjs` |
| 改图库首页的展示方式(上传时间 / 相册 / 收藏夹、右下角视图球、顶部状态条、记忆上次选择) | `components/GalleryHome.tsx`(`HomeView`、`pickMode`、`STORE_KEY`;传给 `Gallery` 的 `source`)、`components/ViewBall.tsx`(三个功能球)、`components/Gallery.tsx#GallerySource`(`source` 决定请求路径与参数:upload→`GET /media?by=upload&from&to`,album→`GET /media?album&recursive`,fav→`GET /favorites/media`)、挂载点 `Shell.tsx`(`<GalleryHome>`、首页也有「回到顶部」);样式复用 `app/globals.css` 的 `.selball*`、`.subbar` |
| 改时间线(日历/区间/按天统计/时区换算) | 前端 `components/TimelinePicker.tsx`(日历、快捷项)、`lib/tzday.ts`(日→UTC 区间换算,夏令时按当天真实偏移);服务端 `media/service.ts#mediaDays`(每天计数)与 `listMedia` 的 `by=upload`、路由 `api/media.ts#/media-days`;「一天」以站点时区(设置→系统状态→时区)为准 |
| 改收藏夹(收藏按钮 / 归类面板 / 分类管理 / 用户隔离) | 数据 `db/schema.ts` 的 `favFolders/favorites` + `bootstrap.ts` 双 DDL;服务端 `server/favorites.ts`(分类与收藏读写)、`media/service.ts#listFavoriteMedia`(列表)、路由 `api/favorites.ts`;前端 `lib/favstore.ts`(共享状态 + 乐观更新)、`components/Favorites.tsx`(`FavHeart / FavPickerHost / FolderManager`)、瓦片按钮在 `Gallery.tsx#MasonryTile`、查看器按钮在 `Viewer.tsx` 顶栏;样式 `.favbtn / .favcircle`;所有查询必须带 `user_id` 条件 |
| 改上传界面 | `components/UploadDialog.tsx`;目标相册选择 `components/AlbumField.tsx` + `components/AlbumPickerDialog.tsx`(文件树展开/收起、初始展开方式 `expandMode`);服务端 `api/media.ts` + `media/ingest.ts` |
| 改压缩包直链下载(进度/限额/文件头校验/重启恢复/提示文案) | 服务端 `archive/zipfetch.ts`(任务生命周期)+ `media/fetch-url.ts#downloadArchive`(SSRF/ZIP 魔数/体积/磁盘)+ `api/jobs.ts#/jobs/archive/fetch` + `archive/maintenance.ts#recoverJobs`;前端 `components/ArchiveUpload.tsx`(来源切换 `source`、`startUrl`、`downloading` 阶段、提示框)与 `TaskCenter.tsx`(托盘) |
| 改压缩包上传/解压(分片、续传、子相册、密码、重试) | 前端 `components/ArchiveUpload.tsx`;服务端 `archive/session.ts`(会话)+ `archive/extract.ts`(解压入库)+ `api/jobs.ts`;24 小时规则在 `archive/jobs.ts#DAY_MS` 与 `maintenance.ts` |
| 改打包分享(目录命名、过期、直链、密码) | `archive/pack.ts`(planPack/过期)、`archive/zipwrite.ts`(ZIP 格式/AES)、`app/s/[token]/[[...name]]/route.ts`(下载)、前端 `PackDialog.tsx` / `settings/ShareTab.tsx`、多选球 `SelectionBall.tsx`(压缩包图标)、相册页头 `AlbumsView.tsx` |
| 改顶栏「全局 / 相册名」范围标签与相册跳转弹窗 | `components/ScopeChip.tsx`(标签文案/截断/跳转)、`components/AlbumPickerDialog.tsx`(浏览模式属性)、`app/globals.css` 的 `.scope-chip`、`Shell.tsx#SearchForm`(搜索范围) |
| 改动图(WebP/GIF/APNG)高清预览 | `server/hd/service.ts#convert`(`animatedOrDegrade` / `convertAnimatedApng` / `convertAnimatedWebp`)、`server/media/gif.ts`、`server/media/apng.ts`、`server/media/probe.ts#headerMeta`(帧数探测) |
| 改全局横幅 / 后台任务托盘 | `components/TaskCenter.tsx` + `archive/jobs.ts#addBanner`;横幅存库(`pgs_banners`),仅 `POST /banners/:id/ack` 才消失 |
| 改大文件分片上传(分片大小/重试/续传/清理) | 服务端 `media/chunks.ts` + `api/media.ts#/media/upload/*` + `UPLOAD_CHUNK_MB`(`config.ts`);浏览器端 `components/UploadDialog.tsx#sendChunked`(阈值来自 `/auth/me` 的 `features.uploadChunkMb`);CLI `cli/pgs.mjs#uploadChunked`;临时目录清理 `ready.ts#cleanTmp` |
| 改删除行为 / 黑名单(含文件夹条目) / 失效记录自动清理 | `server/albums.ts#deleteMediaByIds`、`server/blocklist.ts`(含 `pruneMissingBlocked`)、`components/Viewer.tsx#remove`、`components/settings/AdminTabs.tsx#BlocklistTab`、`components/AlbumActions.tsx`(删除确认文案)、`server/albums.ts#deleteAlbum` |
| 改水印浓淡 | `.env` 的 `HD_WM_OPACITY`(默认 8);合成逻辑在 `server/hd/watermark.ts` |
| 改相册管理页层级显示 | `components/settings/AdminTabs.tsx#AlbumManager`(文件夹式导航,移动/删除后按实际 parent 链自动校准面包屑路径) |
| 加数据库字段 | §5 的三步流程 |
| 加通知 / 改通知面板 | 数据 `server/notices.ts`、接口 `server/api/notices.ts`、面板 `components/NoticeBell.tsx`(必须 Portal)、发布页 `components/settings/NoticeTab.tsx` |
| 改 Markdown 渲染 | `lib/markdown.ts`(零依赖,先转义再替换,链接走协议白名单) |
| 改时区默认值 / 选择 | 默认值 `TZ` → `config.defaultTimezone`;设置页写入 `SiteSettings.timezone`;`components/settings/SystemTab.tsx` |
| 改直链上传 | `server/media/fetch-url.ts`(SSRF/重定向/体积;`downloadToTmp(url,{signal,onProgress})`);前台接口 `api/media.ts#/media/upload-url`;**后台静默下载** `server/archive/fetch.ts` + `api/jobs.ts#/jobs/fetch` + 前端 `UploadDialog.tsx#submitBackground` / `TaskCenter.tsx`(托盘、进度、取消、完成刷新) |
| 改数据库驱动 | `src/db/index.ts`(驱动选择 + `rawQuery` + `nullSafeEq`)、`bootstrap.ts`(两套 DDL);SQL 里禁止 pg 专有语法 |
| 改端口 / 管理员 / 并发 | `.env`,无需改代码 |
| 改 HD 宽度档位 / 令牌 / 流程 | `server/hd/service.ts`(`hdWidths`、`convert`、`serveHd`);前端 `components/useHd.ts` |
| 改原图原画预览(权限 / direct 阈值 / 切片格式与大小 / 缓存容量 / 前端层级选择与手势) | 权限 `lib/perms.ts` 的 `original.view`(adminOnly);服务端 `server/hd/original.ts`(模式判定 `prepare`、`buildPyramid`、`serveOriginalTile`)、`server/hd/origcache.ts`(容量/TTL/失效)、路由 `server/api/hd.ts`;前端 `components/OriginalView.tsx`(`visibleTiles` 层级与方块计算)、`components/ZoomStage.tsx`(缩放上限 `maxPixelRatio`)、入口按钮在 `components/Viewer.tsx`(`rawMode`);测试 `scripts/test-hd.mjs` 第 10 节 |
| 改详情页滚动性能(上下滑动卡顿) | `app/globals.css` 的 `.viewer-panel / .viewer-scroll`(不透明背景、`contain`、独立滚动层)、`components/Viewer.tsx` 的 `<aside>`;元数据分组用 `.cv-item`(`content-visibility`);查看器顶栏按钮与缩放按钮不要再加 `backdrop-blur` |
| 改详情页备注的展示 / 复制 / 弹窗浏览与编辑 | 展示与弹窗 `components/NotePanel.tsx`(`NoteCard` 预览行数 `line-clamp-4`、`NoteModal` 遮罩模糊 `backdrop-blur-xl`、`NOTE_MAX`=5000 与服务端 `media/service.ts#updateMedia` 上限一致);状态与保存在 `components/Viewer.tsx`(`noteOpen/noteEdit/note` 草稿、`openNote`、`closeNote`/`cancelNoteEdit` 的未保存确认、`saveNote`);Viewer 的全局 Esc / 方向键在 `noteOpenRef` 为真时让位给弹窗 |
| 改备注/重命名保存后的列表同步(静默刷新) | `components/Viewer.tsx#saveNote`(乐观更新 + 后台 PATCH + 失败回滚)、`Viewer` 的 `onNoteChanged` → `components/Gallery.tsx`(就地改 `hasNote`);外部变更事件 `pgs:changed` 在 Gallery 里走 `silentRefresh`(不清空列表) |
| 改 HD 限流 / 封禁规则 | `config.hd.rate`、`server/hd/guard.ts`;安全日志在 `DATA_DIR/logs/security.log` |
| 改 HD 缓存策略 | `server/hd/cache.ts`(基图 + 游客水印成品缓存,版本号在 `service.ts#versionOf`);容量/TTL 用 `HD_CACHE_*` |
| 改队列 / 准入预算 / 内存估算 / 压力保护 | `server/admission.ts`、`server/queue.ts`、`server/pressure.ts`、`media/probe.ts`、`media/estimate.ts`;改动后重跑 `scripts/bench/*` 并对照 §16 |
| 改派生图输入限制 / 质量 / 手动重试放宽规则 | `MEDIA_MAX_INPUT_MP`、`MEDIA_MAX_STREAM_MP`、`MEDIA_MAX_EST_MB`、`media/limits.ts`、`media/derive.ts#makeDerived`;HD 用 `HD_MAX_INPUT_MP`/`HD_QUALITY` |
| 改 `/status` 指标 | `server/metrics.ts`、`server/cgroup.ts`、`server/api/admin.ts#/status`;前端 `components/settings/SystemTab.tsx` |
| 改相册备注(折叠 / 编辑 / 长度上限) | `components/AlbumNote.tsx`(挂在 `AlbumsView.tsx` 完整头部,不要放进 `.albumbar`);上限 `server/albums.ts#ALBUM_NOTE_MAX`(`createManaged` / `updateAlbum`) |
| 改「未归类」页头 / 返回栏 | `components/AlbumsView.tsx` 里 `code === "_unsorted"` 分支(与普通相册共用 `Crumbs` / `.albumbar` / `useScrolledPast`) |
| 改相册详情的常驻相册条 / 路径层级荧光下划线 | `components/AlbumsView.tsx`(`Crumbs` 七色循环 `CRUMB_COLORS`、`AlbumTitleRow`、`useScrolledPast`);样式 `app/globals.css` 的 `.albumbar / .crumb / .crumbs-scroll` |
| 改相册页右侧「回到顶部」双箭头按钮 | `components/Shell.tsx#ScrollTopButton`、`app/globals.css`(`.scrolltop`) |
| 改低配 / 省电档:判定条件、降级项、手动开关 | 判定:`lib/perf-boot.ts`(内联脚本)与 `lib/perf-tier.ts#startFrameProbe`;降级样式:`app/globals.css` 末尾「省电模式」;开关 UI:`components/PerfSwitch.tsx`;组件内分支:`Splash.tsx`(跳过 Canvas)、`Gallery.tsx`(`OVERSCAN_LITE`)、`Shell.tsx`(预挂载 / 预取);前端基准:`node scripts/bench/bench-ui.mjs`(见 `scripts/bench/README.md`) |
| 新增大块按需加载组件 / 后台轮询 | `components/lazy.tsx`(`Lazy*` + `preloadIdle`);轮询用 `lib/perf.ts#visibleInterval` |
| 改 PWA / 离线 / 刘海(状态栏)颜色 / PWA 应用名同步 | `public/sw.js`(`VERSION` 变更才会更新缓存)、`app/manifest.ts`(名称/短名/图标均取自站点设置;`next.config.ts` 对 `/manifest.webmanifest` 下发 no-cache)、`lib/site-sig.ts`(运行时清单链接签名)、`components/AppProvider.tsx`(保存站点名后实时同步 `document.title` / `apple-mobile-web-app-title` / 清单链接)、`app/layout.tsx`(`<meta id="pgs-tc-light|dark">`)、`lib/theme.ts#themeBarColors`(设置页 `AppearanceTab#applyTheme` 实时同步 meta)、`app/pwa-icon/[name]/route.ts`、`components/Pwa.tsx` |
| 改 docker 环境变量传递 | `docker-compose.yml` 的 `app.environment`(白名单,见 §10.3)与 `scripts/check-config.mjs`;镜像内环境在 `Dockerfile` |

## 13. 前端约定

- 组件全部 `"use client"`,数据通过 `lib/api.ts` 的 `api<T>()`(自动解包 `{ok,data}` 信封,错误抛 `ApiErr`)。
- 视频查看器(`Viewer.tsx`):`<video>` 的 `key` 为 `<媒体id>:<重试序号>`、`src` 按视频固定(保存备注或令牌跨整点更新不会重建播放器);`onError` 时在舞台显示「重试加载」,重试会重新取详情换取新播放地址(追加 `r=` 参数避开缓存的失败响应)。
- 弹窗/确认框统一用 `DialogProvider` 的 `useDialog()`(`choose/confirm/prompt/alert/confirmCheck`),不要用原生 `alert/confirm/prompt`;危险且需显式勾选的操作(如"同时删除源文件")用 `confirmCheck({checkLabel, checkHint, defaultChecked})` → `Promise<{checked}|null>`。
- **位于 `.topbar` / `.dock` / 任何带 `backdrop-filter` 的元素内部的浮层,必须用 `createPortal` 挂到 `document.body`**:带 `backdrop-filter`(或 `filter`/`transform`/`contain`)的祖先会成为 `fixed` 后代的包含块,否则浮层的 `inset-0` 只等于该祖先的尺寸(通知面板曾因此塌成一条细线)。
- 浮层高度用 `flex` 居中 + `padding` 让出顶栏/底部工具栏,内容区用 `min-h-0 flex-1 overflow-y-auto overscroll-contain` 独立滚动;打开时锁 `document.body.style.overflow`。
- 启动页有纯 CSS 兜底动画(`splash-auto-hide`):即使客户端脚本没执行,也会在 `durationMs + 1.2s` 后自动淡出,不会永久挡住整站。

- 根布局注入 `<style id="pgs-theme">`(`themeCss()`),设置页修改主题时直接替换其 `textContent` 实现实时预览;保存后全站生效。CSS 变量:`--bg --bg2 --surface --fg --muted --accent --accent-fg --border`;毛玻璃类 `.glass / .glass-strong`;按钮 `.btn / .btn-primary / .btn-danger`;输入 `.field`。
- 全局事件(`window.dispatchEvent`):`pgs:changed`(媒体变更,图库与删除黑名单刷新)、`pgs:albums`(相册变更,相册视图、相册管理与删除黑名单刷新)、`pgs:albumview`(相册分类显示方式变更,多个相册视图实例同步)、`pgs:favchanged`(收藏/取消/归类/分类增删改,收藏夹视图与分类条静默刷新)、`pgs:favpick`(请求弹出归类面板)、`pgs:favtoast`(全局轻提示,detail 为 `string` 或 `{msg, ms}`,由 `FavPickerHost` 渲染;收藏与相册重扫结果共用)。
- **低配手机 / 小窗省电档(v1.6.25,重要)**:`lib/perf-boot.ts` 的内联脚本在首屏前判定档位并写 `<html data-perf="lite|full">`(自动条件:`saveData`、网络带宽低于 4G 档(`isSlowConn`:effectiveType ≤ 3g、或下行 ≤ 0.7 Mbps、或 RTT ≥ 270 ms,内联脚本与 `preloadIdle` / `useHd` 共用同一规则)、`deviceMemory ≤ 4`、`hardwareConcurrency ≤ 4`、系统「减少动态效果」、窗口 ≤520×560 的悬浮小窗、启动实测卡顿 `startFrameProbe`;用户可在底栏 ⚡ 或 设置 → 外观 强制 省电 / 完整,存 `localStorage["pgs-perf"]`)。`globals.css` 末尾「省电模式」区块是**唯一**的降级入口:全站 `backdrop-filter:none`(含 Tailwind `backdrop-blur-*`)、`.glass` 改微渐变不透明面板(保持层次感,不是纯色块)、关闭无限/入场动画(`.hd-spinner` 改为只动 opacity 的慢速呼吸,Tailwind `transition-*` 类一并关闭,`ZodiacScene` 点击特效只留少量粒子且不跑 WAAPI 缩放 / 旋转)、启动页只留标题淡入(不跑 Canvas 粒子 / 3D 星环 / 镜面倒影;`Splash.tsx` 在 lite 下跳过 Canvas 循环)、入口页背景动画停止、Gallery 窗口化预渲染范围 1.5 屏 → 0.8 屏、Shell 不预挂载相册 / 设置标签页、不预取弹窗 chunk。`<html data-hidden>`(页面不可见)时 CSS 暂停所有动画;`data-splash-seen`(本会话已看过启动页)时 CSS 直接隐藏服务端输出的启动页标记。**新增无限动画 / backdrop-filter / 大半径阴影时必须同步在省电区块里关掉**;**后台轮询一律用 `lib/perf.ts#visibleInterval`**(页面不可见时停表,恢复可见立即补跑一次,省电档周期×2),不要直接 `setInterval`(现在连秒级倒计时也用它:`Disclaimer`、`OriginalView` 后台停表)。回调要 `return` 请求 Promise 才有「不并发重叠」保护;**业务组件不要再自己监听 `visibilitychange` 重复加载**(`visibleInterval` 切回标签页已补跑一次)。组件里读档位用 `isLite()` / `usePerfTier()`,服务端组件不要引用 `perf-tier.ts`(含 React hook),只能引用 `perf-boot.ts`。
- **按需加载(code splitting)**:弹窗 / 查看器 / 设置页 / 生图工作台 / Prompt 记录一律经 `components/lazy.tsx` 的 `Lazy*` 引入(`next/dynamic` + `ssr:false`),**不要**在 `Gallery / GalleryHome / AlbumsView / Shell` 里静态 `import` 这些大组件,否则首屏 JS 又会变大(实测首屏 JS 约 −29%)。新增大块「点了才用」的组件请照此在 `lazy.tsx` 注册;需要预取的在 `LOADERS` 里加一项并由 `Shell` 调 `preloadIdle`。
- **滚动性能约定(重要)**:`backdrop-filter` 每帧都要对背后内容重新模糊,**只允许用于悬浮在滚动内容之上的少量外壳**(`.topbar` / `.dock` / `.subbar` / `.albumbar` / `.scrolltop` / 弹窗 `.glass-strong`)。随页面滚动的内容(相册卡片 / 列表行、设置分区、元数据面板等)一律用扁平半透明的 `.panel`(无 backdrop-filter、无大半径阴影),**不要再给列表条目加 `.glass`**。长列表条目加 `.cv-card` / `.cv-row` / `.cv-item`(`content-visibility: auto`,离屏跳过布局与绘制,只约束块方向尺寸)。悬停动效包进 `@media (hover: hover) and (pointer: fine)`。后台轮询(设置页、任务中心)必须用 `lib/perf.ts#deferWhileScrolling` 包装,列表状态用 `keepStable` 合并——轮询返回相同数据时不重渲染;`Shell` 挂载 `installScrollWatcher()`,滚动期间 `<html data-scrolling>` 会暂停无限动画(`.crumb::after` / `.bell-dot` / `.notice-date.unread`)。新增无限动画时要同步加到 `globals.css` 里的 `html[data-scrolling]` 暂停规则。
- **设置页布局(v1.6.10,v1.6.22 起 6 大分类 + 小节切换条)**:桌面端左侧分组导航(`.set-nav`,sticky,`top` 与 `.subbar` 相同)+ 右侧「页头 + 分区卡片」;窄屏只显示顶部横向标签栏。分区用 `SetCard` / `SetRow` / `Switch` / `Segmented`(`settings/ui.tsx`),即时生效型偏好用开关,需保存的用吸附底部的保存条(`.set-savebar` / `SaveBar`,无 backdrop-filter;`bottom` 已避开底部工具栏,**所有**带吸附保存条的标签页——外观 / 入口 / 权限管理——都必须用这个类。**保存条必须自动检测改动**:`SaveBar` 传 `dirty`(改动处数)后与权限管理一致——无改动时按钮置灰并显示「没有未保存的修改」,有改动时亮起并显示「有 N 处改动未保存」,可选 `onDiscard` →「放弃修改」;外观 / 启动页在 `AppearanceTab.tsx` 里用 `base`(已保存基线)+ `countChanges` 逐项对比得到改动数,不要自写 `sticky bottom-*`,否则会被底部工具栏盖住)。其余标签页暂沿用 `<section class="panel">`,由 `.set-main` 作用域统一圆角 / 标题 / 下拉箭头 / 复选框样式。导航的 sticky 祖先链同样不能有 `overflow`。
- **页面级常驻工具条(`.subbar`)**:相册页(新建相册 + 卡片/列表切换)与设置页窄屏(各设置标签)的功能按钮不放在页面标题行,而是放进 `position: sticky` 的毛玻璃工具条,吸附在固定顶栏(搜索栏)正下方,滚动不离开视野也不遮盖搜索栏。这两页**不再显示「相册」「设置」标题文字**。`.subbar` 的 `top` = `env(safe-area-inset-top) + 2mm + 36px`,与 `<main>` 的 `padding-top` 相同(改顶栏高度时两处必须同步);其祖先链上不能出现 `overflow: hidden/auto`,否则 sticky 失效。
- **相册详情常驻条(`.albumbar`)**:在具体相册中向下滚动、页头卡片(路径 + 标题行 + 操作按钮 + 描述)完全滚出顶栏下沿后,在搜索栏正下方 `position: fixed` 常驻一条精简条,只复用页头的第一行(路径)与第二行(相册名/标签/数量),**不含**新建/重命名/移动等文件夹操作与路径描述;判定由 `useScrolledPast`(rAF 节流的 scroll 监听,比较页头卡片 `bottom` 与 `.topbar` 下沿)完成,条的 `top` 与 `.subbar` 相同(`safe-area + 2mm + 36px`)。
- **相册内多选与批量移动**:仅在具体相册页(`Gallery` 的 `album` 属性存在)且用户具备 `media.edit` 时,右下角常驻 `SelectionBall` 小黑球(与「回到顶部」同列,`html[data-pgs-ball]` 使回到顶部按钮上移让位)。点击小黑球进入多选:瓦片左上角出现圆圈选框(点击瓦片或圆圈切换对勾,多选期间不打开查看器),球上显示已选数量并向上「分裂」出 全选(会先加载剩余分页,上限 2000 项)/ 反选 / 全不选 / 移动。**「删除」(垃圾桶)**:按相册类型分流——**受管相册**(`alb_`)弹 `confirmCheck`,勾选「同时删除服务器上的原文件」才 `purge=true`(需 `media.purge`,无权限时按仅排除处理并提示);**挂载相册**(`dir_`,含自动生成的子目录相册)只弹普通确认框,一律 `purge=false` → 文件进入删除黑名单、服务器源文件保持原样;成功后从列表移除并退出多选,源文件删除失败的项在弹窗列出;确认框打开期间 `Esc` 只关确认框。「移动」弹出 `AlbumPickerDialog`(毛玻璃蒙版 + 相册文件树 + 确定/取消;只读相册与当前相册不可选;`_unsorted` 视图不显示「未归类」根项),确定后调用 `POST /media/batch {action:"move"}`,成功项从列表移除,失败项保持选中并弹窗列出原因;`Esc` 或再次点击小黑球退出多选。
- **客户端位置是单一外部 store(`AppProvider.tsx#useAppLocation`,`useSyncExternalStore`)**:`navigateApp / replaceAppUrl` 同步更新 store 并记下「回声」;Next 的 `usePathname/useSearchParams` 晚到的回声一律忽略,只采纳真正来自 `router.push` / `<Link>` 的变化。**不要**在组件里另存一份路径状态,否则快速切换会在两页间来回闪烁。
- **底部工具栏(`Shell.tsx` `.dock`)**:左侧常驻 图库 / 相册 / 设置(`.dtabs` 等宽分段 + 单个滑块 `.dtabs-pill`,切换只做 `transform`;按下反馈用 `:active`,不要再用 pointer 事件抢先改高亮;`:hover` 仅限鼠标设备);图库与相册详情页另有两个按钮——类型(`KindMenu`:全部 / 图片 / 视频)与日历图标排序(`SortMenu`:一级 时间 / 大小,二级 从新到旧·从旧到新 / 从大到小·从小到大),均点击后向上弹出小菜单(`DockMenus.tsx`,Portal 到 body,`.dockpop*` 样式)。状态全在 URL:`kind=image|video`、`sort=size`(缺省 = 时间)、`order=asc`(缺省 = desc),`Gallery` 把它们原样传给 `GET /media`(收藏夹视图传给 `/favorites/media`),所以类型与排序可同时生效。**上传不在底栏**:右下角常驻「+」悬浮球 `UploadBall`(点击仍打开原 `UploadDialog`)。
- **详情页删除文件(`Viewer.tsx#remove`)**:与多选批量删除一致——受管相册弹 `confirmCheck`(可勾选「同时删除服务器原文件」,需 `media.purge`);挂载相册(面包屑末级 `dir_` 开头 / `storage=ext`)只弹普通确认框,一律 `purge=false` 进删除黑名单。**详情页「🗑 删除」按钮按 `can("media.delete")` 显示,「重新生成缩略图/元数据」按详情 `canEdit`(`media.edit`)显示,两者权限独立(与后端路由一致,editor 看不到删除)。**所有删除相关的提示(无权限物理删除的降级说明、删除失败)一律用 `dlg.alert` 弹窗**,不要再写进详情页顶部的 `err` 文字(手机上不往上翻看不到)。
- **视频截图**:`Viewer` 顶栏(详情 ⓘ 按钮左侧)对具备 `upload` + `original` 权限的用户显示相机图标「截图」按钮(`VideoFrameCapture`)。点击 → 暂停视频并取 `currentTime` → 全屏毛玻璃蒙版「截图抽帧进行中…」(`Esc`/取消按钮 = 中止请求 + `DELETE /media/frame/:token`,后端杀 ffmpeg 并删残留;抽帧期间屏蔽查看器快捷键)→ 成功后弹出 `AlbumPickerDialog` 选择保存相册(默认选中视频所在相册,可选「未归类」;取消 = 放弃并清除暂存)→ 保存成功提示文件名;查看器关闭时若有保存则触发 `pgs:changed` 刷新图库(查看器打开期间不刷新,否则列表重置会关掉查看器)。
- **相册路径荧光下划线**:路径里每个层级名称(含首个「相册」)是 `.crumb` 链接,`::after` 绘制 2px 闪烁荧光下划线,颜色 `--crumb` 按层级在红/橙/黄/绿/青/蓝/紫七色中循环,`/` 分隔符不加下划线;`prefers-reduced-motion` 下停止闪烁。
- **相册分类显示**:顶层相册列表与相册详情页的子相册都支持「卡片网格 / 列表」两种显示,偏好存 `localStorage["pgs-albums-view"]`(`grid|list`)。
- 高清图查看:`Viewer.tsx` 在 HD 就绪前只显示转圈加载态,不先渲染无水印预览图;HD 响应本身已在服务端合成水印(`x-pgs-wm: 1`),客户端在生成 Blob URL 后先完成 `img.decode()` 异步预解码再挂载舞台,缩放/平移手势期间直接更新 DOM `transform`(`translate3d + scale`)避免逐帧触发 React 重渲染。
- **原图原画(仅 admin)**:`Viewer` 顶栏对 `can("original.view")` 的用户显示「原 / HD」切换按钮(只是体验层;授权在服务端三个 `original-*` 路由)。切换图片自动回到 HD,避免连续翻页时批量拉原图。`ZoomStage` 已从 `Viewer.tsx` 抽成独立组件,供 HD 与原图两种模式复用。
- **详情页滚动性能**:详情面板(`.viewer-panel`)盖在会缩放的大图 / `<video>` 之上,**不能用 `backdrop-filter`**(每帧重取背景模糊是手机上下滑动卡顿的主因),使用不透明背景 + `contain` + 独立滚动容器(`.viewer-scroll`),元数据分组用 `.cv-item`;查看器顶栏圆形按钮、缩放按钮同样不加 `backdrop-blur`;根容器背景不透明,浏览器可以剔除其后被完全遮挡的图库。
- **备注(独立项)**:详情面板里备注不再是「基本信息」表格的一行,而是单独的卡片(标题行:字数 / 「⧉ 复制」/「⤢ 浏览 / 编辑」;正文最多 4 行预览,点击或「展开全文」打开弹窗;无备注且可编辑时显示「＋ 添加备注」,无备注的只读用户 / 游客不显示该卡片;卡片标题旁有「公开」标记,说明备注对所有能看到该文件的人可见;只读时只有「浏览 / 复制」,弹窗副标题标「只读」,`saveNote` 对 `canEdit=false` 直接拒绝)。弹窗 `NoteModal` Portal 到 `document.body`(z-200,低于 `DialogProvider` 的 300),背后整屏压暗 + 高斯模糊;浏览态可复制 / 切到编辑,编辑态有字数计数(≤5000)、Ctrl/⌘+Enter 保存、Esc 取消;编辑中有未保存修改时关闭 / 取消 / 点蒙版都会先弹「放弃未保存的修改?」确认。
- **静默保存与静默刷新**:备注保存 = 乐观更新本地详情与缓存、立刻切回浏览态,PATCH 在后台提交,返回后只对账本详情;**不再派发 `pgs:changed`**(那会让图库清空重载、查看器被关再闪回),列表里的「有备注」点由 `onNoteChanged` 就地更新。Gallery 收到 `pgs:changed`(上传完成、截图入库、相册操作等)时走 `silentRefresh`:后台重新拉取已加载的那一段,一次性对账替换(`keepStable` 保留未变项引用),不清空、不 loading、不动滚动位置;查看器打开期间先记账,关闭后再刷新。已淘汰过尾部(`tailPages` 非空)时只重取当前 live 条数(`gallery-window.ts#silentWant`),并用 `reconcileTail` 对账:条数与下一页游标都对得上才保留尾部占位,否则(期间有批量删除 / 新增)丢弃尾部占位并以新游标继续翻页,避免版面重复计入与页账目错位。搜索 / 类型筛选 / 排序 / 清空筛选只改 query 时,`Shell` 会把窗口滚回顶部(列表同时重置到第一页)。
- 登录态与权限来自 `AppProvider`(`/auth/me`)。页面是否展示管理控件只做体验层判断,**真正的授权永远在服务端 `route()` 的 access 参数**。
- 图库(`Gallery.tsx`):**固定列数等宽瀑布流 + 二分视口窗口化**(每张图放入当前最矮的列,高度由 `aspect-ratio` 精确计算,宽高比钳制在 0.35~3;按列内单调递增高度通过二分查找只渲染视口 ±1.5 屏内的 Memo 瓦片,上下不可见区域合并为等高透明占位块,使万级图库滚动时 DOM 节点数与图片解码内存近似常数);游标分页每页 80 条,`IntersectionObserver`(`rootMargin` 1200px)触底加载;存在 `pending` 项时每 3 秒按 `id` 查询这些项(`GET /media?ids=`,最多 100 个,不再盲查前 80 条,pending 项在任意位置都能刷新)并仅在字段变化时刷新状态;前 40 次(约 2 分钟)全速,之后放慢为每 4 轮一次,**只要还有处理中的项就不会停止**。分页或轮询未完成时跳过该轮,视图切换或卸载时取消旧列表请求,静默刷新替换在途分页;旧响应不写入收藏状态,全选任务不跨查询继续。
- **图库长列表数据窗口(v1.6.26)**:DOM 窗口化只控制了节点数,`items` 数组曾随滚动无限增长。现在 `Gallery` 内存里只保留最多 `liveCap()` 条完整条目(按页淘汰,默认 880、省电 / ≤2GB 内存 400、≥8GB 1280);被淘汰的页只留 `{cursor,n}` + 每项 1 个宽高比数字,`layoutAll` 把「头部压缩段 + live + 尾部压缩段」一起排版,所以列高、滚动条、滚动位置与全量在内存时完全一致,被淘汰区在列里是等高占位块。向下加载后淘汰最远的头部,向上滚回占位区时(`win.top < liveTop`)用记录的游标重新拉该页并淘汰最远的尾部;查看器打开时 `open` 下标随淘汰同步平移,且当前图 ±40 条内不淘汰;删除 / 移动走 `removeIds` 同步页账目;静默刷新只对账 live 段(从 live 第一页的游标起)。收藏状态表 `favstore` 上限 4000 条。
- **详情页「图生图↗」「找相似↗」与相似图弹窗(v1.6.26)**:`Viewer` 的「图片详情」标题右侧两个小按钮(仅图片;图生图需 `imagegen` 权限)。「找相似」打开 `SimilarDialog`(Portal,z-120,宿主 `SimilarHost` 挂在 `Shell`):分页缩略图网格(24/页,相似度角标),点缩略图在弹窗内再叠一层 `Viewer`(`inSimilar`,z-130),**它的 ✕ 只回到弹窗**,不回相册 / 图库;从图库正常进入的详情页不受影响(弹窗打开期间下方详情页暂停键盘响应,弹窗关闭后恢复)。弹窗状态(基准图、页码)存 `sessionStorage["pgs-similar"]`,**刷新页面不丢,只有点右上角 ✕(或列表界面按 Esc)才清除**;点蒙版不关闭。生图页不显示弹窗。
- **提示词框「一键清空」(v1.6.26)**:生图页提示词文本框下按钮行第一个按钮「🗑 一键清空」(文本为空时置灰),同时解除 `promptId` 来源关联与「已保存」提示。
- **入口页 / 分享页 / 登录页的外壳规则**:入口页(`GatePage`)、`/login`、`/v/*` 都不渲染 `Shell`;`Splash` / `Disclaimer` 只在「已通过入口」时挂载(根布局把 `blocked` 传给它们),且不出现在登录页与分享页(分享页的免责声明立即弹出)。入口页的星座背景**不得**出现任何提示(光标、文案、高亮);所有星座点击一视同仁地播放各自动画。`api()` 收到 `403 gate_required`(通行证过期 / 被撤销)会刷新一次页面以回到入口页。
- 启动页每个标签页会话只显示一次(`sessionStorage["pgs-splash"]`),支持点击「跳过」或按 `Esc`/`Space` 立即关闭;内置模式针对可替换 `title`/`subtitle` 自动计算视觉宽度权重并做逐字 3D 快门翻转揭示、12 层纵深挤出与镜面反射;`url` 模式按扩展名选择 `<img>`/`<video>`/`<iframe sandbox="allow-scripts">`。

## 14. 性能与安全设计要点

- 上传全程流式,不进内存;SHA-256 边写边算;后台派生与交互式 HD 共用单点准入调度器 `Scheduler`(`admission.ts`:类别并发池 `image/heic/video` + 软内存预算 `MEDIA_BUDGET_MB` + 老化防饥饿 + 动态内存压力折扣 `pressure.ts`),解码前先经 `probe.ts` 轻量读文件头做估算与硬上限(`MEDIA_MAX_INPUT_MP`/`MEDIA_MAX_EST_MB`)拦截;`sharp.cache(false)` 避免缓存膨胀;缩略图由预览图再缩小,避免二次解码大图;输入统一加 `limitInputPixels` 与 `sequentialRead` 防解压炸弹。
- EXIF 只读文件头(`EXIF_READ_BYTES`,默认 1MB,读不到再放大到 8MB),不再整文件读入。
- 列表走键集分页 `(sort_at,id)` 与复合索引;相册树、统计与游客可见集合在内存短时缓存,`loadTree/loadStats` 有 in-flight 合并;媒体入库只做 2 秒防抖失效,避免批量上传期间反复全表聚合;搜索走 `pg_trgm` GIN 索引。
- 文件输出与派生/HD 查询均做列投影(不含 `meta`/`search_text`);派生图 `ETag` + `max-age=300`,原文件 `no-store`;WebDAV 凭据只存服务端(AES-256-GCM),不回传前端。
- 密码 scrypt;失败路径只跑 1 次 scrypt(时序均衡复用固定哈希);Basic 与登录共用 IP + 用户名双维度限流;下载密钥只存哈希、最小长度 16、校验单条 SQL 完成并通过 `clientIp()` 限流;令牌 HMAC 常量时间比较并携带 `token_version`(改密码即失效);`local` 存储路径防穿越;挂载路径 `realpath` 后比对白名单并检查重叠;自定义图标光栅化重编码、SVG 以 `sandbox` CSP 输出;媒体 `Content-Type` 来自扩展名白名单且附带 `nosniff`。
- 全局安全响应头在 `next.config.ts` 统一注入;`/f/*` 与 `/api/v1/media/*` 带 `X-Robots-Tag: noindex`;`public/robots.txt` 默认 `Disallow: /`;游客元数据按 `GUEST_META` 裁剪(GPS/序列号/作者邮箱/raw 不返回),备注是公开属性(与文件同可见范围,游客读得到但改不了)、`error` 对游客置空。
- 水印在服务端合成进最终 WebP 像素(默认透明度 8%),前端不会先展示无水印大图;游客且域名可信时缓存水印成品(`cache/hd/` 下带 `.<wmFp8>` 后缀的文件),每次请求仍先完整校验令牌、限流与可见性;高清缓存目录不对外暴露;水印层缓存变体上限 24,**FIFO** 淘汰。
- 数据库连接池无条件缓存到 `globalThis` 并监听 `error` 事件(避免空闲连接出错杀死进程),带 `statement_timeout`。
- **内存模型**:进程 RSS 的主要来源是 sharp/libvips 的解码工作集(随输入像素、格式布局、并发数增长),而不是 V8 堆,也不是输出 Buffer;实测数据与推导见 §16。
- 入口门禁:通行证与挑战均为 HMAC 签名令牌(沿用 `SESSION_SECRET`);小游戏通关靠服务端**重放日志 + 最短墙钟耗时 + 一次性 nonce**,暗号接口对错一律 200 并按 IP 限流,暗号不进入任何公开响应;在线分享的令牌是 24 字节随机数,无效令牌按 IP 限流,分享接口只输出预览 / HD(带水印),永不输出原文件。
- 已知边界:播放令牌 + `Sec-Fetch-Dest` 校验只能防"直接下载",无法阻止录屏/抓包;进程内队列、限流与缓存均为单进程内存,**仅支持单实例部署**;`/media/import` 仍是同步长请求。

## 15. 开发与验证

> 全量自动化测试(API / CLI / PostgreSQL+SQLite / local+ext / Docker / 基准)见 `scripts/TESTING.md` 与 `scripts/bench/README.md`;日常只需 `node scripts/test-matrix.mjs --drivers sqlite`。

```bash
npm install
cp .env.example .env            # 填写 DATABASE_URL 等
npm run dev                     # 开发
node scripts/check-config.mjs && node scripts/check-docs.mjs && node scripts/test-unit.mjs
npm run typecheck && npm run lint && npm run build   # 提交前校验(CI 同样执行)
```
CI:`ci.yml`(一致性校验 + 单元测试 + typecheck + lint + build,Node 22);`test.yml`(PostgreSQL 15 + SQLite 全链路,Node 24,素材 8 图 1 视频);`perf.yml`(手动/每周性能与内存回归基准 `--quick --assert`)。

端到端冒烟:启动后依次验证 `POST /albums` → `POST /media/upload` → `GET /media?q=` → `GET /f/:id`(无 key=预览,有 key=原图)→ `POST /keys` → 游客访问私有相册应 404。

## 16. 性能与内存模型(合成基准 + 真实部署实测)

> 本节回答"内存/并发到底由什么决定"。基准套件位于 `scripts/bench/`(详见 `scripts/bench/README.md`),改动队列 / 准入预算 / 估算系数 / 出图流程后请重跑基准并更新本节。

### 16.1 结论摘要

1. **RSS 峰值 ≈ 基线 + Σ(同时在解码的任务的工作集)**。单个任务的工作集由「输入像素数 × 每像素字节 × 格式布局系数」决定,**与输出 Buffer 无关**:preview/thumb 输出均值仅约 176KB / 50KB,把 `toBuffer()` 改成 `toFile()` 仅作为代码卫生,峰值完全相同。
2. **格式布局系数差异巨大**:常规 PNG / TIFF / 基线 JPEG 在 `sequentialRead` 下是流式解码,工作集约 0.7~1.5 字节/像素(大图实测更低:300MP 基线 JPEG 峰值 RSS ≈272MB、935MB 的 300MP PNG ≈208MB、550MB 的 140MP LZW TIFF ≈182MB,斜率 ≤0.6MB/MP,故 `estimate.ts` 对已校验 `streamSafe` 的输入另设 `LARGE_STREAM_COEFS`;v1.6.6 用 158MB / 16325×30000=490MP 真实扫描 JPEG 复测,峰值 RSS 仅 239MB,与 200MP 合成图 234MB 相同,HD 4096×4096 输出 ≈290MB);**隔行(interlaced)PNG** 与**渐进式(progressive)JPEG** 必须整幅缓冲,约 3.4~3.8 字节/像素;**CMYK** 色彩空间转换最重(可达 15~30 MB/MP)。`sharp().metadata()` 的 `isProgressive` / `space` / `depth` 在解码前由 `probe.ts` 只读文件头(256KB)即可零解码识别。
3. **像素加权单点准入(`admission.ts` + `estimate.ts`)**:仅按"任务个数"限制并发会让 4 个 100MP 隔行 PNG 打出 1430MB 峰值;引入按「格式布局 × 百万像素」估算的软预算(`MEDIA_BUDGET_MB`)与硬限制(`MEDIA_MAX_EST_MB`)后,4×100MP 隔行 PNG 峰值降至约 500MB,而常规小图吞吐不受影响;类别并发池(`image/heic/video`)同时消除了 HEIC 嵌套闸门造成的队首阻塞。
4. **HD 水印合成与游客成品缓存**:水印层通过 raw 画布直裁单次编码 PNG(消除双重 PNG 编解码);未登录游客在可信域名下命中水印成品缓存时不再执行 sharp 水印合成,重复打开同一张大图服务端 CPU 与瞬时内存开销接近零。
5. **动态内存压力保护(`pressure.ts`)**:每秒根据容器 cgroup `memory.stat` 的 `anon`(不计可回收文件页缓存)与 `memory.max` 比值调整 `normal / elevated / high / critical` 四级水位,即使估算偏低也能防止容器 OOM kill。

### 16.2 内存来源清单

| 来源 | 量级 | 受什么控制 | 备注 |
|---|---|---|---|
| Next + Node 基线 | 空载 ~250MB | — | 裸 sharp 进程仅 ~61MB |
| libvips 解码工作集(派生图) | 见 §16.3 表 | `Scheduler`(`THUMB_CONCURRENCY` + `MEDIA_BUDGET_MB`)、`MEDIA_MAX_INPUT_MP`、`MEDIA_MAX_EST_MB`、`SHARP_CONCURRENCY` | 受格式布局影响最大 |
| libvips 解码工作集(HD `convert`) | 同上 | `Scheduler`(`withHd` 三路预算分流)、`HD_CONCURRENCY`、`HD_MAX_INPUT_MP` | 转换完成后 `res.adjust(wmEst)` 立即释放解码差额 |
| HD 水印合成 | 每次输出尺寸 W×H×12B 量级 | `Scheduler`(`wmEst`)、`HD_CONCURRENCY`、游客成品缓存(`cache/hd/` 带 `.<wmFp8>`) | 游客命中成品缓存时为 0 |
| HEIC | 整文件 Buffer + libheif(wasm)RGBA + JPEG 编码 | 类别池 `heic`(`HEIC_CONCURRENCY`,默认 1)+ 高权重估算(`HEIC_COEF`,低置信度自动 ×1.5) | HD 路径有独立 `heicHdGate(1)`,不排在后台批量任务之后 |
| BMP | `ffmpeg` 子进程文件进文件出转临时 PNG(无 `ffmpeg` 回退 `decodeBmp`) | `probe.ts` 读前 26B 头做像素/内存拦截 + `Scheduler` | 有 `ffmpeg` 时不在 Node 堆内整图展开 |
| EXIF 读取 | ≤64MB Buffer(仅 TIFF 的最坏情况) | 随派生并发 | — |
| 视频 | ffmpeg/ffprobe 子进程,不计入 V8 堆 | 类别池 `video`(`VIDEO_CONCURRENCY`,默认 2)+ `VIDEO_COEF` | 子进程 RSS 同样计入容器 cgroup |
| V8 堆 | 通常 <100MB | `NODE_OPTIONS=--max-old-space-size`(compose 默认 1024) | 不约束原生内存;1GB 容器建议调低至 384 |

### 16.3 实测方法与基准套件(`scripts/bench/`)

环境与复现入口见 `scripts/bench/README.md`:
- `node scripts/bench/bench-memory.mjs`:每个场景在独立子进程中运行,取 `/proc/self/status` 的 `VmHWM` 与静置回落 RSS,自动对照 `estimateMemory()` 输出「估算 vs 实测 ΔRSS」偏差表。
- `node scripts/bench/bench-hd.mjs`:黑盒测试 HD 水印冷启动、基图缓存命中、游客水印成品缓存命中、登录用户绕过成品缓存、同图并发 `coalesced` 合并与混合尺寸请求。
- `node scripts/bench/bench-queue.mjs`:黑盒测试大小图混合(1 大图 + 20 小图)、HEIC + JPEG 混合入队(验证分池不队首阻塞、不饿死)。
- `node scripts/bench/bench-scan.mjs`:挂载目录平铺大目录扫描的堆增量与耗时。
- `scripts/bench-docker.sh`:在真实容器镜像(`1g / 2g / 4g` cgroup 档位、jemalloc、非 root)内一键运行上述基准。

合成素材代表性数据(沙箱 4 vCPU / 3.9GB,Node 22,`sharp@0.35.5` / libvips 8.18.7,独立进程基线 61MB):

| 场景 | 输入 | 并发 | 峰值 RSS(MB) |
|---|---|---|---|
| 派生图,`toBuffer` vs `toFile` | 24MP JPEG / 40MP TIFF / 100MP PNG | 1 | **86/86、123/123、135/135(完全相同)** |
| 派生图 | 24MP JPEG | 4 | 158 |
| 派生图 | 48MP 基线 JPEG vs **渐进** JPEG | 1 / 4 | 基线 96 / 195;渐进 235 / **753** |
| 派生图 | 100MP 非隔行 PNG vs **隔行** PNG | 1 / 4 | 非隔行 135 / 355;隔行 405 / **1430** |
| 派生图(**启用像素加权预算**) | 4×100MP 隔行 PNG | 4 | 1434MB → **500MB** |
| 派生图(**启用像素加权预算**) | 1×100MP 隔行 PNG + 20×24MP JPEG | 4 | 549MB·2.5s → **406MB·3.7s** |
| HD `convert` | 100MP 非隔行 PNG vs **隔行** PNG | 1 / 3 | 非隔行 145 / 311;隔行 409 / **1099** |
| HD 水印合成(2560×1707 WebP) | 首次合成 vs 游客成品缓存命中 | 1 / 24 | 未缓存 24 并发 ~931MB;游客成品缓存命中零重合成 |

### 16.3.1 真实部署参考(作者自有服务器,v1.6 系列)

上表是沙箱里的**合成素材**基准(用于估算系数与回归对比);下面是**真实线上部署**的实测,硬件老旧且性能很弱,可视为「低配也能跑」的参考:

| 项目 | 数据 |
|---|---|
| CPU / 内存 / 磁盘 | Intel Xeon E5-2660 v2 @ 2.20GHz(老旧、单核性能弱)· **1 核 / 1.4GB**(cgroup v2 上限 1229MB)· 仅一块 1.5T HDD(无 SSD 缓存盘、无独立系统盘) |
| 系统 | Debian GNU/Linux 13 (trixie),内核 6.12.41+deb13-amd64,x86_64 |
| 负载 | 约 2 万个图片 + 视频混合文件一次性入库并出图 |
| 总耗时 | 约 2 小时(≈2.8 个/秒;随文件大小与类型浮动,仅作参考) |
| RSS 峰值 | **438MB**(自适应预算 `budgetMB`=556,`hardMaxMB`=834,`heavyMB`=139) |
| 容器工作集 | 稳态 **105MB / 1.2GB**,水位保持在 **15% 以下** |
| CPU | 处理期间约 **85%**(瓶颈是 CPU 与 HDD 而非内存);前端与 API 依然流畅 |

该机器的实际生效配置(`/status.config`,均为自适应/默认值):`thumbConcurrency=5`、`videoConcurrency=4`、`heicConcurrency=1`、`sharpConcurrency=2`、`hdConcurrency=3`、`thumbWidth=720`、`previewWidth=1600`、`hdWidth=2560`、`hdCacheMaxMb=2048`、`hdCacheTtlDays=7`、`mediaMaxInputMp=268`、`mediaMaxStreamMp=4000`、`mediaPressureGuard=true`、`maxUploadMb=0`、`scanIntervalMin=0`、`guestMeta=basic`、`trustProxy=0`、`sessionSecretSource=file`。预算推导:`(限额 1229MB × (1 − 余量 0.15) − 基线 RSS 250MB) × 因子 0.7 = 556MB`;`hardMaxMB = 1.5 × budgetMB`,`heavyMB = budgetMB / 4`。

> 解读:峰值 RSS 只用到容器上限的约 36%,说明准入预算(§16.1-3)与压力保护(§16.1-5)在 1C/1.4G 上留有充足余量;耗时主要由单核 CPU + 机械盘决定,换更强 CPU / SSD 会按比例缩短。完整数据与说明见 `README.md`「真实部署实测」。

### 16.4 局限与校准约定

- `estimate.ts` 中标注 `confidence: "low"` 的格式(如真实 iPhone 12MP/48MP HEIC、高位深/特殊色彩空间)已自动乘 `1.5` 保守系数,并在 `/status` 的 `queue.admission.lowConfidenceCount` 中计数;在容器环境使用 `REAL_DIR=/path/to/heic scripts/bench-docker.sh` 实测后可按 `scripts/bench/README.md` 规则更新系数表。
- glibc 默认分配器的内存碎片会导致峰值过后 RSS 不立即回落,生产部署请使用官方 Docker 镜像(内置 `libjemalloc2` 与 `MALLOC_ARENA_MAX=2`)。

### 16.5 运行时观测指标(`GET /api/v1/status`)

`/status` 与设置页「系统状态」面板实时暴露:
- `memory`:`{rss, heapUsed, heapTotal, external, arrayBuffers, maxRss, peak10m:{rss, anon, windowSec}, cgroup:{version, current, max, anon, inactiveFile, workingSet}}`
- `sharp`:`{cache, counters:{queue, process}, concurrency}`
- `eventLoop`:`{p99Ms, maxMs}`(当媒体任务长期显著拖高 `p99Ms` 时,作为未来拆分独立媒体 Worker 子进程的量化依据)
- `queue`:`{concurrency, running, waiting, probing, done, failed, rejected, retrying, byClass:{image,heic,video}, gates:{heic,heic-hd,video,hd}, admission:{usedMB,budgetMB,effectiveBudgetMB,waiting,hdRunning,hdWaiting,exclusive,lowConfidenceCount,agedCount,pressureState}, pressure:{state,ratio,workingSetMB,limitMB,reason,changedAt}}`
- `config.mediaBudget`:自动推导详情(`limitMb, source, baseRssMb, margin, factor, autoBudgetMb`)与当前生效的 `budgetMB / hardMaxMB`。
