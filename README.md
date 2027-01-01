# PicGalleryServer

[![构建](https://github.com/DMing623/PicGalleryServer/actions/workflows/docker-publish.yml/badge.svg)](https://github.com/DMing623/PicGalleryServer/actions/workflows/docker-publish.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

自托管的图片与视频相册服务。把照片和视频放在自己的服务器上,用漂亮的毛玻璃界面浏览、搜索、分享,并且原图受保护。

> 本项目采用 **MIT 许可证**,可自由使用、修改、再分发(含商业用途),保留版权与许可声明即可。

## ✨ 功能

> 按重要程度分三层:**核心**是这个项目存在的理由;**配套**是日常管理与运营要用到的;**细节**是体验层面的锦上添花。操作方法见下文「使用」,配置项见「配置」与 `.env.example`。

### 一、核心功能

| 功能 | 一句话说明 |
|---|---|
| **相册组织** | 树形嵌套相册;**文件夹可置顶、可按序号排序**(每个文件夹有默认初始序号,卡片 / 列表模式一致:置顶优先 → 序号从小到大;序号始终是连续的 1..N(N 为同级文件夹数),在文件夹表面输入序号或点 −/＋ 后「保存」,该文件夹移到此位置、其余自动顺延,超出总数自动取最后一位,删除 / 移动文件夹后自动收拢;列表模式下这组控件是行内灰色小字;底栏的筛选 / 排序只作用于文件,不影响文件夹顺序)。可在数据目录里新建**受管相册**,也可把服务器上任意目录**挂载**为相册(子目录自动成嵌套子相册,原文件不搬家,默认只读),还可在「相册管理 → ☁ 挂载 WebDAV」填入地址/用户名/密码、验证连接后点选远端目录,把 **WebDAV** 上的目录就地索引为相册(支持 Alist、坚果云、Nextcloud、`hacdias/webdav` 等)。 |
| **原文件保护** | 游客只能看管理员设为「公开」的相册;网页与文件链接默认只给预览图,视频页面内仅供播放。要拿原图/原视频,须带**下载密钥**(全局密钥,或只对单个文件有效的临时密钥),或拥有「免密钥获取原文件」权限。 |
| **多称号权限** | 游客 → 浏览者 → 上传者 → 编辑者 → 策展人 → 管理者 → 管理员,共 7 级。每项功能由哪些称号拥有,管理员可在 设置 → 站点管理 → 权限管理 里像做问卷一样逐项勾选(详见下方「称号与权限」)。 |
| **上传与导入** | 网页拖拽、直链上传、命令行批量上传;可勾选「保留原文件名,不自动重命名」;直链上传支持无扩展名链接(按文件头自动识别类型);大文件自动分片并可断点续传(兼容 Cloudflare 100MB 请求限制);按 SHA-256 去重。 |
| **浏览与搜索** | 首页全局搜索(支持文件名、元数据、提示词、备注,也可直接输入或粘贴图片 ID / 文件链接);相册内搜索只搜该相册自身(子相册的文件不在父相册重复出现);详情页显示文件里实际存在的元数据,并提供可复制的文件链接(直链 / HTML / Markdown)。 |
| **相册备注** | 相册详情顶部面板底部有一个默认折叠的「备注」,点开可查看 / 复制全文,具备相册管理权限的账户可点「编辑」修改;滚动后弹出的路径栏不显示备注。 |
| **入口门禁** | 主域名对游客是一个深空星座小游戏页:要浏览公开相册,须在限时内通关 2048 / 贪吃蛇 / 钓鱼之一(服务端重放操作日志核验,伪造不了),获得 24 小时(1-168 可配)通行证;通关后依次进入启动页、免责声明、公开图库。成员 / 管理员点「我有许可」去登录页(登录页看不到任何图库内容)。设置 → 站点管理 → 入口门禁 可开关、选小游戏、调四档难度、改通行证时长、撤销所有游客通行证,并设置一套**不显示任何提示**的星座点击暗号(黄道十二宫,3-8 步)作为另一入口。 |
| **在线分享** | 相册页头与文件详情都有分享图标:选好**有效期**(5 分钟到365 天)生成随机链接 `/v/<令牌>`,持链接者无需登录即可只读浏览——相册分享含全部子相册,文件分享只给高清预览(带水印);无原文件、无 EXIF / 备注,**无法通过删减网址回到上级相册或公开图库**(落到主页的入口页);可随时续期 / 撤销。设置 → 相册管理 → 分享 有总览。 |
| **收藏夹** | 登录用户点预览图右上角的 ♡ 即可收藏,还能建自己的分类(可多选归类);收藏只是一个「指向」标识,**不复制、不移动**源文件。每个用户的分类与收藏互相独立、互不可见。 |
| **缩略图与元数据** | 自动生成缩略图与预览图(并发可控,不会打满 CPU/内存);提取 EXIF、PNG 文本信息与 WebP 内嵌元数据(含 NovelAI 返回 WebP 时藏在 EXIF 与透明通道里的提示词)、Stable Diffusion / NovelAI / ComfyUI 的提示词与参数、视频编码信息。 |

### 二、配套功能

| 功能 | 一句话说明 |
|---|---|
| **原图原画(仅管理员)** | 查看器顶栏「原 / HD」按钮可在高清预览与未压缩、不加水印的原图原画之间切换;大图自动切成 512px 金字塔切片,只加载当前视野与缩放对应的方块,先模糊后清晰渐进细化(首次需要后台生成,之后缓存);其它称号看不到按钮,接口也会 403。 |
| **高清预览** | 点击图片按屏幕分辨率加载高清 WebP(默认最大 2560px,支持缩放;动态 WebP / GIF / APNG 都会保留动画),服务端把来源水印合成进像素(可在「设置 → 关于」一键开关,并自定义水印内容,留空则为站点域名 + 项目 GitHub 地址),并有短期令牌、限流与异常访问封禁,与原图下载完全分离。 |
| **视频播放** | 支持拖动进度条(HTTP Range)与首屏秒开;浏览器解不了的格式(MKV、HEVC 10-bit、AC-3 音轨等)自动「无损转封装 → H.264 转码」,结果缓存、原文件不被修改;可截取原画质无损 PNG 帧存入相册。 |
| **删除可反悔** | 默认「删除」只是把文件排除出本项目(源文件保留,进入删除黑名单,重新扫描不再入库),可在 设置 → 相册管理 → 删除黑名单 一键恢复;勾选「同时删除源文件」才物理删除。 |
| **整理文件** | 备注(公开属性:公开相册里游客也能看到,但不能编辑;只存数据库,不改原文件;详情页里是独立的备注卡片,可一键复制,点「浏览 / 编辑」在模糊背景的弹窗里完整阅读与编辑长备注)、文件重命名、单个/批量移动到其它相册、批量删除(垃圾桶)。 |
| **站点通知** | 顶部铃铛 + 未读红点,支持 Markdown 与置顶,可一键已读、按日期筛选。 |
| **站点设置** | 设置页整合为 6 个分类——**站点管理**(外观与启动页、入口门禁、下载密钥、用户、权限)、**相册管理**(相册、分享、删除黑名单)、**通知发布**、**系统状态**、**其他**、**关于**;采用「左侧导航 + 右侧分区卡片」布局(手机上为顶部横向标签栏),多小节的分类在页头下方切换,当前位置会记在网址 `#` 后,刷新不丢;包含:站点名称(同步为 PWA 应用名)与图标、主题配色与明暗、启动页(内置动画或你自己的 https 图片/视频/网页)、时区、是否允许游客浏览。 |
| **更新提醒** | 具备站点设置权限的账户可在「设置 → 关于」检测 `main` 最新镜像版本,有新版本时显示提醒与升级命令(CLI:`update-check`)。 |
| **系统状态** | 处理队列、内存与缓存占用、疑似损坏文件清理、高清预览安全事件。 |
| **API 与命令行** | 所有操作都能通过 REST API 或零依赖命令行 `pgs` 完成。 |

- **AI 生图工作台**(设置 → 其他 → 生图,默认仅管理员):对接任意 OpenAI 兼容接口(http/https + API Key,服务端请求,Key 加密保存),**支持多个接口配置**(＋ 新增 / 🗑 删除,可命名、各自填多个模型名;不填模型名则点「模型列表」时统一请求,按配置分组折叠展示);尺寸比例 / 分辨率 / 质量等参数;图生图支持本地上传或从相册点选多张(可手动设置**参考图大小上限**,超过的上传图自动转为高清预览;上传的参考图随生图记录一起保留和清除)(**记住上一次选图的相册与页码**,再次打开直接回到那里);**批量任务**(开关打开才显示任务批次、并发数、每次抽取张数)可设**目标张数**(达到即停止)和**备选配置**(主配置额度不足时按顺序改用下一个),可选从相册随机抽参考图;历史只保留最近一次 + 之前 5 次(折叠显示,更早的自动删除),批量任务不写历史;删除记录时可**勾选「同时删除本地文件」**,一并清掉该任务生成的图片(画面不好 / 构图崩了不用再去相册里翻着删);结果默认进「未归类」,也可指定相册,文件名为 `模型名_时间戳_随机串.扩展名`。
- **Prompt 记录**(设置 → 其他 → Prompt 记录):手动整理生图提示词,每条以 Markdown 文件保存;支持多标签筛选、按创建时间筛选、分支树、一键复制、带到生图工作台,以及 ZIP 导出 / 导入(覆盖或智能合并)。生图页可直接从记录导入提示词,改完再存回(覆盖或另建分支)。按账户隔离。
- **找相似图片**(图片详情页 →「找相似↗」):基于感知哈希(pHash,DCT 低频 + 中位数二值化,64/128/256 位按图片数量与内存自动选择,新旧哈希可按前缀互相比较)。后台低优先级建立指纹(转码忙 / 内存紧张时自动放慢或暂停),查询优先走内存索引(每图 24 字节),图片太多或内存吃紧时降级为常数内存的流式比对,极端紧张时直接提示稍后再试。结果以分页弹窗展示,弹窗状态刷新不丢,点缩略图进入高清预览,关闭预览回到弹窗。详情页还有「图生图↗」:一键把这张图(无水印高清预览)设为生图参考图。

### 三、细节与体验

- **界面**:毛玻璃质感、默认经典 Claude 配色;顶部工具条常驻;相册可在卡片 / 列表间切换。
- **低配手机 / 浏览器小窗省电档**:旧手机(内存 ≤ 4GB / CPU ≤ 4 核)、省流量、网络带宽低于 4G 档(下行 ≤ 0.7 Mbps 或延迟 ≥ 270 ms)、系统「减少动态效果」、悬浮小窗或启动时实测卡顿的设备会**自动**进入省电档——关闭毛玻璃模糊与无限动画、启动页改为轻量淡入、减少预渲染与预加载;页面切到后台时自动暂停动画与轮询。观感仍保持柔和的渐变面板,功能与图片质量不变。也可在底栏 ⚡/✦ 按钮或 设置 → 外观 → 显示性能 手动选择 自动 / 省电 / 完整(只保存在本机浏览器)。弹窗、详情查看器、设置页等「点了才用」的代码按需加载,首屏 JS 更小。
- **PWA 与免责声明**:可安装到手机主屏幕;首次进入需同意免责声明。
- **隐私**:游客默认只看到基础元数据(GPS、机身序列号等不下发,可用 `GUEST_META` 调整);**备注是公开属性**——公开相册里的备注游客也能看到并可按备注搜索(私有相册里的备注与文件一样不可见),但只有有编辑权限的账户能修改;`robots.txt` 默认禁止索引,图片响应带 `X-Robots-Tag: noindex`。
- **存储与数据库**:原文件可放本地,或挂载远端 WebDAV;数据库默认 PostgreSQL,设置 `DB_DRIVER=sqlite` 可改用零依赖的 SQLite 单文件(适合个人小图库)。
- **挂载目录安全**:挂载路径先 `realpath` 再校验白名单,拒绝嵌套重叠挂载;系统不会修改只读挂载目录里的文件。

### 安全与运维补充
- **登录设备与新设备告警**:设置 → 站点管理 → 其他设置。服务端下发设备令牌(HttpOnly Cookie),换网络 / VPN 不会误报;陌生设备用你的密码登录时向原有设备弹出告警,可命名、移除设备;会话滑动续期。
- **相册对比清理**(API / CLI):`pgs compare <散图相册> <系列相册>` 找出前者里可删除的低分辨率 / 重复版本,差分图单独标记待确认(见 `docs/api.md` §18.1)。
- **全局密钥轮换**:旧密钥在窗口期内继续有效,换密钥不用停机协调。
- **分享增强**:访问口令、仅图片/仅视频、凭分享级密钥下载原图(撤销分享即失效)。
- **整理照片**:以图搜图、库内查重(给出建议保留项)、相似弹窗「以它为基准」继续找。
- **批量与后台**:直链单任务 2000 条且通知按批合并;大目录导入可转后台任务;压缩包/打包/批量操作均有 CLI。
- **可观测**:审计日志、容量预测、`LOG_FORMAT=json`、单实例检测;接口骨架见 `docs/openapi.json`。

### 容易忽略但好用的能力
| 能力 | 用法 |
|---|---|
| 重复策略 | `duplicate=skip\|keep`、`keepName=1`(同名即冲突) |
| 上传后等处理完 | `?wait=1` 或 `pgs upload --wait` |
| 排查「传了但看不到」 | `includeFailed=1`;占位图带 `x-pgs-state: processing` |
| 先收后整理 | `album=_unsorted` |
| 幂等同步 | `POST /media/exists`(带 `album` 才是按目标相册去重) |
| 丢设备应急 | `POST /auth/logout-all` |
| 起播慢排查 | 响应头 `x-pgs-faststart`、`x-pgs-cache` |
| 报障定位 | `x-request-id` |
| 多层反代 | `TRUST_PROXY=n` |
| 挂载盘掉线保护 | `SCAN_PRUNE_MAX_RATIO` / `SCAN_PRUNE_MIN_COUNT` |

### 称号与权限

账户的「称号」决定它能做什么。7 个称号由低到高排成阶梯,**默认**权限如下(✓ = 拥有):

| 功能 | 游客 | 浏览者 | 上传者 | 编辑者 | 策展人 | 管理者 | 管理员 |
|---|:-:|:-:|:-:|:-:|:-:|:-:|:-:|
| 浏览私有相册 | | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| 上传文件 | | | ✓ | ✓ | ✓ | ✓ | ✓ |
| 编辑文件(备注/重命名/移动) | | | | ✓ | ✓ | ✓ | ✓ |
| 删除文件与管理黑名单 | | | | | ✓ | ✓ | ✓ |
| 管理相册 | | | | | ✓ | ✓ | ✓ |
| 免密钥获取原文件 | | | | | | ✓ | ✓ |
| 发布通知 / 查看系统状态 | | | | | | ✓ | ✓ |
| 物理删除源文件 / 挂载服务器目录 | | | | | | | ✓ |
| 下载密钥 / 用户管理 / 站点设置 / 权限管理 | | | | | | | ✓ |

- **权限管理**(设置 → 站点管理 → 权限管理,仅管理员可见):每个功能是一道多选题,点开后看到简介和一排称号,勾选圆圈即授予。保存后立即生效,可一键恢复默认。
- **安全约束**:管理员始终拥有全部功能且不可取消;「权限管理」本身固定只属于管理员;游客只能被授予「浏览私有相册」与「免密钥获取原文件」两项;只有管理员能创建或修改管理员账户,被授予「用户管理」的其他称号无法借此提权。
- 老版本升级无需迁移:原有的管理员 / 管理者 / 上传者 / 查看者(现称「浏览者」)账户权限保持不变。

> 反向代理请对 `/api/v1/media/*/hd*` 关闭缓存并透传真实 IP,示例见下方「反向代理(HTTPS)」。

## 🚀 部署

### 推荐部署方式(结论先行)

**只推荐一种:Docker Compose + 流水线镜像 + 反向代理。**

| 部署方式 | 是否推荐 | 原因 |
|---|---|---|
| Docker Compose(方式一) | ✅ **推荐** | 镜像内置 `jemalloc` 与 `MALLOC_ARENA_MAX=2`,内存碎片可控;`tini` 负责信号转发与僵尸回收;非 root 运行;数据库与应用同编排、健康检查联动 |
| 本地构建镜像(方式二) | ⚠️ 仅用于改代码 | 与方式一运行环境相同,但每次升级都要在服务器上编译,耗时且占磁盘 |
| 直接运行 `npm start`(方式三) | ⚠️ 仅用于开发调试 | **缺少 jemalloc**,glibc 内存碎片会让 RSS 在大批量处理后不易回落(官方镜像用 jemalloc 则无此问题:作者 1 核 1.4GB 机器处理 2 万文件 RSS 峰值仅 438MB、稳态工作集约 105MB,见下文「真实部署实测」);也没有 `tini`,进程管理需自理 |

> 若确实必须裸机运行,请至少设置 `LD_PRELOAD=/usr/lib/x86_64-linux-gnu/libjemalloc.so.2`(或 `MALLOC_ARENA_MAX=2`)并降低 `THUMB_CONCURRENCY` / `HD_CONCURRENCY`,否则小内存机器容易触发 OOM。

### 方式一:Docker Compose(推荐,直接使用流水线构建好的镜像)

仓库已接入 GitHub Actions 自动构建镜像,**无需在服务器上自行构建**,直接拉取即可:

```bash
git clone <本仓库地址> picgalleryserver && cd picgalleryserver
cp .env.example .env       # 填 PGS_DB_PASSWORD / PGS_ADMIN_PASSWORD / PGS_SESSION_SECRET
docker compose pull        # 拉取 ghcr.io/dming623/picgalleryserver:latest
docker compose up -d       # 启动服务
```
浏览器打开 `http://服务器IP:3000`,用你设置的管理员账号登录。

> compose 默认只监听 `127.0.0.1:3000`(由反向代理对外),直接对外暴露请把 `ports` 改成 `"3000:3000"`。
> `PGS_ADMIN_PASSWORD`、`PGS_SESSION_SECRET`、`PGS_DB_PASSWORD` 未设置时 compose 会直接报错退出,不会用默认弱密码启动;生产环境若 `ADMIN_PASSWORD` 仍是占位值,应用本身也会拒绝启动。

> 后续更新版本:直接执行 `docker compose pull && docker compose up -d`(compose 里的镜像标签始终是 `latest`,只有 release 版本才会重新构建并覆盖它)。需要固定某个版本,把 `docker-compose.yml` 里 `image` 的 `latest` 改成具体版本号(如 `1.6.15`)即可。

想使用 VPS 上已有的图片目录:在 `docker-compose.yml` 的 `volumes` 里加入 `- /srv/photos:/photos:ro`,然后在 **设置 → 相册管理 → 挂载服务器目录** 里,从自动探测出的目录树(允许挂载的位置 + 探测到的挂载卷)中点选 `/photos` 即可,无需手敲路径(也支持手动输入路径后定位)。

> 挂载相册详情页的「⟳ 重新扫描」会读取服务器目录里新增 / 删除 / 改名的文件:扫描完成后弹出不阻塞的轻提示(如「新增 3 个文件」),下方的子相册与文件列表**自动静默刷新**(不刷新整个页面、不回到顶部),新文件的缩略图在后台生成完毕后陆续出现。

> 挂载相册默认是**只读**的(不允许通过本系统上传/移动/物理删除其中的文件),需要写入时在相册设置里关闭只读。
> 若服务器为私有网络环境,需先执行 `docker login ghcr.io -u <GitHub用户名> --password-stdin` 并输入具备 `read:packages` 权限的 Personal Access Token。

### 方式二:在服务器本地自行构建镜像

如需改回本地构建,编辑 `docker-compose.yml` 的 `app` 服务:

```yaml
  app:
    image: ghcr.io/dming623/picgalleryserver:latest   # 注释或删除此行
    pull_policy: always                                # 注释或删除此行
    build: .                                           # 取消此行注释
```
然后执行 `docker compose up -d --build`。

### 方式三:直接运行(Node.js 24+ 与 PostgreSQL,或 Node.js 24+ 单文件 SQLite)

```bash
npm install
cp .env.example .env     # 修改 ADMIN_USER、ADMIN_PASSWORD、SESSION_SECRET
npm run build
npm start                # 端口由 .env 中的 PORT 决定,默认 3000
```

数据库二选一:

- **PostgreSQL**(推荐,多实例/大数据量):`.env` 里设 `DB_DRIVER=postgres` 与 `DATABASE_URL`。
- **SQLite**(零外部服务,单文件):`.env` 里设 `DB_DRIVER=sqlite`(`SQLITE_FILE` 默认 `DATA_DIR/pgs.sqlite`),无需安装任何数据库。数据表会在首次启动时自动创建。

> SQLite 依赖 Node 内置的 `node:sqlite`(Node ≥ 22.5 需 `--experimental-sqlite`,Node ≥ 24 默认可用),因此运行 SQLite 模式请使用 Node 24+。视频封面与视频元数据需要系统安装 `ffmpeg`(可选):`apt install ffmpeg`。

### 依赖版本要求与推荐版本

以下结论来自实测(见 [`scripts/TESTING.md`](./scripts/TESTING.md))与代码审查:

| 组件 | 最低 | 推荐 | 说明 |
|---|---|---|---|
| **Node.js** | 22.13(`engines` 写 ≥22) | **24 LTS**(镜像即 `node:24-bookworm-slim`) | SQLite 模式依赖内置 `node:sqlite`:Node 22.5–22.12 需 `--experimental-sqlite`(`next start` 无法方便传入),22.13+ 起默认可用;PostgreSQL 模式不依赖它。已在 Node 22.23 与 24 验证 |
| **PostgreSQL** | **13** | **15 / 16 / 17** | ① `pg_trgm` 在 13+ 为「受信任扩展」,非超级用户的库所有者也能建立索引;② 代码使用 `ADD COLUMN IF NOT EXISTS`、`FILTER`、窗口函数,12 及以下未测试;③ **v1.4.3 起 PG 15 及以下也可正常运行**(此前封面查询的子查询缺少别名,PG ≤ 15 会在创建相册时报 500,PG ≥ 16 才不报错)。已实测 PG 15 与 PG 16 |
| **SQLite**(`node:sqlite` 内置) | **3.35**(需要 `RETURNING`,聚合 `FILTER` 需 3.30,窗口函数需 3.25) | Node 24 内置的版本 | 版本由 Node 自带,无需单独安装;Node 22.23 内置 3.4x+,Node 24 更新。单进程单文件,**不要把 SQLite 文件放在网络文件系统(NFS/SMB)上**,也不要多实例共用 |
| **ffmpeg / ffprobe** | 4.x | 6.x / 7.x | 可选;没有时视频封面为占位图且无时长/编码元数据。官方镜像已内置 |
| **sharp(libvips)** | 随 npm 依赖安装 | — | 预编译 libvips **不含 BMP 加载器**,BMP 由项目内置解码器处理;HEIC 由 `heic-convert` 解码 |
| **Docker** | 20.10 | 24+ / Compose v2 | `docker-compose.yml` 使用 `service_healthy` 依赖条件 |
| 文件系统 | — | ext4 / xfs / btrfs / zfs | 挂载目录处理图片时会先复制私有副本(支持 reflink 的文件系统几乎零开销),避免外部程序截断文件导致进程崩溃 |

> 数据库功能差异:两种驱动对外行为一致(同一套 e2e 在两者上均全部通过)。区别主要在容量与并发:大图库(数万以上)与搜索性能建议用 PostgreSQL(`pg_trgm` GIN 索引加速模糊搜索),SQLite 的 `LIKE '%词%'` 是顺序扫描。

### 镜像构建流水线(GitHub Actions)

工作流文件:[`.github/workflows/docker-publish.yml`](./.github/workflows/docker-publish.yml)

构建前必须通过 CI 与 Test 两个工作流;镜像推送成功后自动创建对应版本的 [Release](https://github.com/DMing623/PicGalleryServer/releases),附源代码 zip 与本次主要改动。

| 项目 | 说明 |
|---|---|
| 触发条件 | **只有**向 `main` 推送且根目录 `VERSION` 文件发生变化(即发布新版本)时构建;普通代码推送不会构建;也可手动触发(`workflow_dispatch`,非 main 分支只产出 `test-<短哈希>` 标签,不覆盖 `latest`) |
| 版本号 | 唯一来源是根目录 `VERSION` 文件(单行 `x.y.z`),`package.json`、compose、文档都不写死版本号 |
| 镜像地址 | `ghcr.io/dming623/picgalleryserver` |
| 支持架构 | `linux/amd64`、`linux/arm64`(通过 QEMU 模拟构建) |
| 标签规则 | `latest`、`1.2.3`、`1.2`(均取自 `VERSION`) |
| 构建缓存 | 使用 GitHub Actions 内置缓存(`type=gha`)加速重复构建 |
| 镜像可见性 | 公开仓库关联的容器包默认继承为 Public,服务器可免登录拉取;若仓库转为私有,需在仓库 **Packages** 页面手动将容器包设为 Public,或先 `docker login ghcr.io` |

在 GitHub 仓库的 **Actions** 页面可查看构建进度;镜像包托管于 **Packages** 页面。

### 反向代理(HTTPS)

放在 Nginx/Caddy 之后时,请在 `.env` 设置 `PUBLIC_BASE_URL=https://你的域名` 与 `COOKIE_SECURE=true`,并转发 `X-Forwarded-Proto`/`X-Forwarded-For`。

**真实 IP**:应用默认(`TRUST_PROXY=0`)只信任反向代理**覆盖写入**的 `X-Real-IP`。请务必用 `proxy_set_header X-Real-IP $remote_addr;`(**不要**用 `$proxy_add_x_forwarded_for`,那会把客户端自带的值排在最前,限流可被绕过)。若确实要信任多层代理,设 `TRUST_PROXY=n` 取 `X-Forwarded-For` 的倒数第 n 段。**不要把应用端口直接暴露到公网**(此时 `X-Real-IP` 可被客户端伪造,所有按 IP 的限流都会失效);未收到合法 IP 头时,应用会按 UA 指纹分桶并在日志里告警。

**上传相关**(Nginx 默认 `client_max_body_size` 只有 1MB,不配会直接 413):

```nginx
client_max_body_size 0;                 # 或一个足够大的值,如 20g
proxy_read_timeout 3600s;
proxy_send_timeout 3600s;

location /api/v1/media/upload {
    proxy_pass http://127.0.0.1:3000;
    proxy_request_buffering off;        # 流式转发,不先落盘
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Host $host;
}
```

高清预览(HD)接口带短期令牌且按用户鉴权,**必须关闭缓存**并透传真实 IP(Nginx 示例):

```nginx
location ~ ^/api/v1/media/[^/]+/hd {
    proxy_pass http://127.0.0.1:3000;
    proxy_cache off; proxy_no_cache 1; proxy_cache_bypass 1;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Host $host;
}
```

使用 CDN 时请把 `/api/*` 设为「绕过缓存」。视频拖动(Range)相关的完整反代配置见下一节「首次用域名反代」。

### 首次用域名反代:Nginx / 宝塔 / 1Panel / Cloudflare 部署指南

链路是 `浏览器 → [Cloudflare/CDN] → [VPS 上的 Nginx/宝塔/1Panel] → 应用(127.0.0.1:端口)`。视频拖动进度条依赖 HTTP Range:**链路上任何一层把请求里的 `Range`(以及 `If-Range`/`If-None-Match`)删掉,应用只能返回 `200` 全量**,表现为能播但拖动无效。视频地址 `/api/v1/media/:id/stream.mp4?t=…` 已带 `Cache-Control: private, max-age=3600, no-transform` 与 `Accept-Ranges: bytes`,应用侧无需额外配置;下面是首次接入域名时需要改的地方。

#### 1. 源站反代(Nginx / 宝塔 / 1Panel):三件事

1. **关闭本站点的 `proxy_cache`**。Nginx 开启 `proxy_cache` 后**不会把 `Range/If-Range/If-None-Match` 等头转发给上游**。
   - ⚠ **宝塔坑**:宝塔默认在 `/www/server/nginx/conf/proxy.conf` 的 **http 级**写了 `proxy_cache cache_one;`,所有反代站点默认继承。面板里「反向代理 → 缓存」开关**显示关闭,只代表站点配置里没写 `proxy_cache`,并不会覆盖这条全局默认**,缓存依然生效。必须在站点里显式写 `proxy_cache off;`(不建议改全局,会影响同机其它站点)。
2. **给媒体路径单独写 location,透传 Range、关闭缓冲/压缩/请求缓冲**。
3. **`/api/v1/media` 要同时写「精确匹配」**:前缀 location `^~ /api/v1/media/` 以 `/` 结尾,Nginx 会把不带斜杠的 `/api/v1/media?kind=…`(列表接口)**301 重定向**到 `/api/v1/media/?…`,导致列表接口异常,必须再加 `location = /api/v1/media`。

宝塔请把下面内容保存为 `/www/server/panel/vhost/nginx/extension/<域名>/pgs-range.conf`(该目录由站点配置 `include …/extension/<域名>/*.conf` 在 server 级引入,面板改反代/SSL 时不会覆盖);1Panel/原生 Nginx 放进该站点 `server { }` 内即可。把 `3009` 换成你的应用端口:

```nginx
# server 级:覆盖宝塔 proxy.conf 的 http 级 proxy_cache cache_one(location 未单独设置时继承这里)
proxy_cache off;
proxy_no_cache 1;
proxy_cache_bypass 1;

# 媒体接口(含 stream.mp4、HD、上传):带令牌/鉴权,绝不能缓存,Range 必须 1:1 透传
location ^~ /api/v1/media/ {
    proxy_pass http://127.0.0.1:3009;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Real-IP $remote_addr;            # 覆盖写入真实 IP(不要用 $proxy_add_x_forwarded_for 充当 X-Real-IP)
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header Connection "";
    proxy_set_header Range $http_range;                 # 显式透传
    proxy_set_header If-Range $http_if_range;
    proxy_cache off; proxy_no_cache 1; proxy_cache_bypass 1;
    proxy_buffering off;                                # 应用已发 X-Accel-Buffering: no
    proxy_request_buffering off;                        # 上传流式转发,不先落盘
    gzip off;                                           # 字节范围必须 1:1
    client_max_body_size 0;                             # 默认 1MB 会让上传直接 413
    proxy_send_timeout 3600s;
    proxy_read_timeout 3600s;
}

# 精确匹配:避免上面的前缀 location 对 /api/v1/media(无尾斜杠)产生 301
location = /api/v1/media {
    proxy_pass http://127.0.0.1:3009;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Connection "";
    proxy_cache off; proxy_no_cache 1; proxy_cache_bypass 1;
}
```

保存后 `nginx -t && nginx -s reload`。应用同时需要 `.env` 的 `PUBLIC_BASE_URL=https://你的域名`、`COOKIE_SECURE=true`,以及上面的真实 IP 转发(详见「反向代理(HTTPS)」)。

#### 2. Cloudflare(橙云代理)

- **Cache Rules**:`(http.host eq "你的域名" and starts_with(http.request.uri.path, "/api/v1/media"))` → *Bypass cache*。
- **不需要压缩规则**:`video/mp4` 本就不在 CF 压缩白名单内,应用也已发 `no-transform`。若一定要加,务必用括号把主机名条件包住(`(http.host eq "你的域名") and (…)`),否则 `or` 的优先级会让规则作用到同一 Zone 下的其它站点。
- 一般无需其它设置;CF 的 `cf-cache-status: DYNAMIC` 表示未缓存、请求直通源站,是预期结果。

#### 3. 验证与排查(发现拖动进度条无效时怎么查)

**先判定是哪一层,别先改 CDN 规则**。用自带诊断脚本同时测「公网域名」与「绕过 CDN 直连源站 IP」(只读响应头,不下载视频):

```bash
node scripts/check-range.mjs https://你的域名 --user admin --password '密码' --origin-ip 源站公网IP
```

| 结果 | 含义 | 去哪查 |
|---|---|---|
| 公网与源站直连**都**不是 206/304 | 吞 Range 的是 **VPS 上的反代**(改 CDN 规则无效) | 见下方源站检查清单 |
| 仅公网失败、源站直连正常 | 吞 Range 的是 **CDN** | CF Cache Rule 是否命中、是否启用了 Page Rule/Workers/其它缓存、是否有自定义压缩规则 |
| `If-None-Match` 带正确 ETag 却得不到 304 | 反代**整站**剥离了请求条件头——典型 `proxy_cache` 已生效(宝塔全局默认也算) | 同上 |
| 全部 ✓,浏览器仍异常 | 浏览器缓存了旧的 200 响应,或 Service Worker/扩展干扰 | 强制刷新、无痕窗口重试 |

源站检查清单(在 VPS 上执行):

```bash
nginx -T 2>/dev/null | grep -n -E 'proxy_cache|proxy_set_header +(Range|If-)|slice|server_name'
```

- 看到 `proxy_cache cache_one;`(宝塔 `proxy.conf`)而站点内没有 `proxy_cache off;` ⇒ 缓存仍在生效。
- 出现 `proxy_set_header Range ""`、`slice`、`proxy_cache_*` 等字样的站点 `location` ⇒ 逐条核对是否作用于 `/api/v1/media/`。
- `location ^~ /` 命中后,同站点的正则 location(如宝塔的敏感文件规则)不再参与匹配;媒体路径请用**前缀** location(`^~`)而不是正则。
- 同时用 `curl -I https://域名/api/v1/media?limit=1` 确认没有 301。

应用侧也会自检:浏览器 `<video>` 请求(`Sec-Fetch-Dest: video`)到达应用却没有 `Range` 时,日志出现 `[playback] 收到浏览器 <video> 的 stream 请求但没有 Range 头…`,响应带 `x-pgs-range: missing`,管理员 `GET /api/v1/status` 的 `playback.rangeVerdict` 为 `range-stripped`(⇒ 是上游吞了头,不是应用问题)。

### 上线前安全清单

1. 改 `ADMIN_PASSWORD`(生产环境用占位值会拒绝启动)、设置 `SESSION_SECRET`(留空会自动生成并保存到 `DATA_DIR/secret.key`)。
2. 设 `PUBLIC_BASE_URL` 与 `COOKIE_SECURE=true`,全站走 HTTPS。
3. 反代用 `X-Real-IP $remote_addr` 覆盖真实 IP;`TRUST_PROXY` 保持 0,除非你确实有多层代理。
4. 用 `ALLOWED_MOUNT_ROOTS` 收窄可挂载目录;照片目录以 `:ro` 挂进容器,挂载相册保持只读。
5. 数据库端口不要对外;`docker compose` 里 app 默认只监听 `127.0.0.1`。
6. 定期备份:`pg_dump` 数据库 + `DATA_DIR/{albums,branding,prompts}`;`derived/`、`cache/` 可重建,不必备份。
7. 需要时用 `GUEST_META=none` 彻底不给游客元数据。若不想让游客看到某些备注,把相册设为私有即可。

### 资源建议

| 规格 | 容器限制(`mem_limit` / `cpus`) | 建议配置(写进 `.env`) | 程序自动推导的媒体内存预算 |
|---|---|---|---|
| 1C1G | `1g` / `1.0` | `PGS_NODE_HEAP_MB=320`、`THUMB_CONCURRENCY=2`、`VIDEO_CONCURRENCY=1`、`HEIC_CONCURRENCY=1`、`HD_CONCURRENCY=1`、`SHARP_CONCURRENCY=1`、`UV_THREADPOOL_SIZE=4`、`HD_CACHE_MAX_MB=256` | ≈ 430 MB |
| 2C4G | `4g` / `2.0` | `PGS_NODE_HEAP_MB=1200`、`THUMB_CONCURRENCY=3`、`VIDEO_CONCURRENCY=2`、`HD_CONCURRENCY=2`、`UV_THREADPOOL_SIZE=8`、`HD_CACHE_MAX_MB=1024` | ≈ 2048 MB(上限) |
| 8C16G | `16g` / `8.0` | `PGS_NODE_HEAP_MB=2048`、`THUMB_CONCURRENCY=6`、`VIDEO_CONCURRENCY=3`、`HD_CONCURRENCY=4`、`HD_CACHE_MAX_MB=4096` | ≈ 2048 MB(上限) |

- **`mem_limit` 要真的设**:`docker-compose.yml` 里 `mem_limit` / `cpus` 默认注释着,取消注释即可。程序读取 cgroup 内存上限来推导预算与压力水位;不设上限时按宿主机内存推导,**在小内存机器上等于没有保护**。
- **堆上限 ≈ 容器内存的 25%~35%**(`PGS_NODE_HEAP_MB`,compose 转成 `--max-old-space-size`):内存大头是 libvips 的原生缓冲区,不受堆上限约束,堆设得太大只会挤占它的空间。
- **媒体内存预算**(`MEDIA_BUDGET_MB`,默认自动):`(容器内存 × 0.85 − 250MB) × 0.7`,夹在 256~2048MB 之间。后台缩略图、HEIC、视频、高清预览共用这一份预算——**按像素与格式估算每个任务的内存**(渐进 JPEG / 隔行 PNG / CMYK 比普通图重得多),放不下就排队;单个任务估算超过 `MEDIA_MAX_EST_MB`(默认预算 × 1.5)直接以 `[LIMIT]` 拒绝并保留原文件。`/api/v1/status` 的 `config.mediaBudget.derivation` 会展示推导过程;`MEDIA_BUDGET_MB=0` 关闭预算(回到只按并发数限制)。
- **内存压力保护**(`MEDIA_PRESSURE_GUARD`,默认开):运行时按 cgroup 的 `anon` 水位(不含可回收页缓存)分 normal / elevated / high / critical 四档,逐级收紧准入;预估有误差时它是兜底。
- 上表的并发数是**起点**;改完用 `/api/v1/status`(`memory` / `queue.admission` / `eventLoop`)观察一轮批量导入再调整。想在自己的机器上量一遍,见 `scripts/bench/README.md` 与 `scripts/bench-docker.sh`。

> **docker compose 部署**:`.env` 里的性能/安全/存储类变量(`THUMB_CONCURRENCY`、`HD_*`、`COOKIE_SECURE`、`MAX_UPLOAD_MB` …)由 `docker-compose.yml` 逐项映射进容器,**无前缀名直接生效**(旧的 `PGS_THUMB_CONCURRENCY` 等仍兼容);不设置时使用程序默认值(图片并发按 CPU 核数自适应)。新增配置项必须同步写进 compose 映射,`node scripts/check-config.mjs` 会校验。
> 验证是否生效:`docker compose exec app printenv | grep -E 'HD_|THUMB_|COOKIE_SECURE'`,以及管理员登录后 `GET /api/v1/status` 的 `config` 字段。
>
> 容器部署时请同时设 `PGS_NODE_HEAP_MB`,让 V8 堆上限与容器内存限制匹配(默认 1024 不适合 1GB 机器),否则可能被 OOM Killer 直接杀掉;`UV_THREADPOOL_SIZE` 镜像默认 12,1C1G 建议 4(compose 已映射,`.env` 直接写)。

### 真实部署实测(v1.6 系列,作者自有服务器 · 低配老旧硬件)

以下数据来自作者**自己的线上部署**,机器非常老旧且性能很弱,可以当作「低配也能跑」的参考。结论:**1 核 1.4GB、纯机械硬盘也能稳稳跑完 2 万级图片/视频混合库,界面全程流畅**;更好的硬件只会更快。

| 项目 | 规格 |
|---|---|
| CPU | Intel(R) Xeon(R) CPU E5-2660 v2 @ 2.20GHz(2013 年的老款服务器 U,单核性能很弱),**1 核** |
| 内存 | **1.4GB**(容器 cgroup v2 上限约 1229MB,其余留给宿主) |
| 磁盘 | **仅一块 1.5T 机械硬盘(HDD)**:没有 SSD 缓存盘,也没有独立系统盘,系统、数据库、原图、派生图全部在同一块 HDD 上 |
| 系统 | Debian GNU/Linux 13 (trixie),内核 6.12.41+deb13-amd64,x86_64 |
| 部署方式 | 官方 Docker 镜像(jemalloc + `MALLOC_ARENA_MAX=2`) |

| 场景 | 实测结果 |
|---|---|
| 一次性处理约 **2 万个**图片 + 视频混合文件(生成缩略图/预览图、提取元数据、视频抽帧) | 总耗时约 **2 小时**(折合约 2.8 个/秒;随文件大小与类型不同浮动,仅作参考) |
| 处理期间 **RSS 峰值** | **438MB**(约占容器上限的 36%,远低于自适应预算 556MB / 硬上限 834MB) |
| 容器工作集(稳态) | **105MB / 1.2GB**,内存水位始终保持在 **15% 以下** |
| 处理期间 CPU | 约 **85%**(单核被后台出图占满,这是该机器的瓶颈所在) |
| 处理期间前端体验 | **依然流畅**:后台出图在队列与准入控制下运行,不会拖垮页面与接口 |

> 怎么理解:耗时由「CPU 弱 + 机械盘」决定,**内存不是瓶颈**——准入控制按像素加权的预算排队,即使 CPU 满载,内存也稳定在很低的水位,不会 OOM。CPU 更强或换 SSD,耗时会按比例缩短。

<details>
<summary>这台机器上的实际生效配置(<code>GET /api/v1/status</code> 的 <code>config</code> 字段,全部为自适应 / 默认值,未手工调优)</summary>

```json
{
  "dataDir": "/app/data",
  "thumbConcurrency": 5,
  "videoConcurrency": 4,
  "heicConcurrency": 1,
  "thumbWidth": 720,
  "previewWidth": 1600,
  "hdWidth": 2560,
  "hdCacheMaxMb": 2048,
  "hdCacheTtlDays": 7,
  "mediaMaxInputMp": 268,
  "mediaMaxStreamMp": 4000,
  "sharpConcurrency": 2,
  "mediaPressureGuard": true,
  "mediaBudget": {
    "budgetMB": 556,
    "hardMaxMB": 834,
    "heavyMB": 139,
    "derivation": { "limitMb": 1229, "cgroup": 2, "margin": 0.15, "baseRssMb": 250, "factor": 0.7, "autoBudgetMb": 556 }
  },
  "hdConcurrency": 3,
  "maxUploadMb": 0,
  "scanIntervalMin": 0,
  "guestMeta": "basic",
  "trustProxy": 0,
  "sessionSecretSource": "file"
}
```

内存预算的自适应推导:`(容器上限 1229MB × (1 − 15% 余量) − 基线 RSS 250MB) × 0.7 = 556MB`(`budgetMB`);硬上限 `hardMaxMB` = 预算的 1.5 倍;`heavyMB` = 预算的 1/4,超过的任务按「重任务」排队。详见 `project.md` §16。

</details>

> 内存主要开销在 *sharp/libvips* 的原生缓冲区,不受 `--max-old-space-size` 约束。1C1G 机器请把 `HD_CONCURRENCY` 降到 1、`THUMB_CONCURRENCY` 降到 2,并限制 `HD_CACHE_MAX_MB`。

> *sharp/libvips*:Node.js 的高性能图像处理库,解码大图时在堆外分配原生内存,因此容器内存限制必须留出这部分余量。

### 数据与存储说明

- **原图不重复存储**:上传后按 `SHA-256` 去重,同一相册内重复文件直接返回已有记录;磁盘原图总字节与源文件一致,不会因入库而膨胀。
- **派生图很小**:缩略图(宽 ≤720)平均约 50KB,预览图(宽 ≤1600)平均约 176KB;全部派生图的体积通常只有原图的几个百分点。
- **元数据提取**:JPEG 的 EXIF/IPTC/XMP/ICC 提取率与数值正确率均为 100%;TIFF 在 v1.3.5 起改为整文件解析(受 `EXIF_MAX_BYTES` 约束),不再因截断丢字段;仅含 XMP 的文件也能取到标题、关键词与创建时间。
- **可安全删除的目录**:`DATA_DIR/derived`(派生图)、`DATA_DIR/cache`、`DATA_DIR/tmp`、`DATA_DIR/hdCache` 均可删除并重建;备份只需 `pg_dump` + `DATA_DIR/{albums,branding,prompts}`。
- **磁盘保护**:剩余空间低于 `MIN_FREE_DISK_MB` 时上传返回 `507 insufficient_storage`,`/api/v1/health/ready` 同步降级为 503,便于编排系统感知。

### 备份与恢复
1. **数据库**:PostgreSQL 用 `pg_dump -Fc`(恢复 `pg_restore`);SQLite **停服后**拷贝 `pgs.sqlite`。
2. **DATA_DIR**:至少包含 `albums/ derived/ orig/ prompts/ branding/ secret.key`(`cache/`、`tmp/` 可不备份)。
3. 挂载相册的源目录与 WebDAV 上的原图在 `DATA_DIR` 之外,需单独备份。
4. `pgs backup --out manifest.json` 输出备份清单与一致性提示(不打包用户数据)。

恢复顺序:停服 → 还原数据库与 DATA_DIR → 启动(表结构自动补齐)→ 用 `GET /api/v1/health/ready` 确认。

### 单实例说明

任务队列、限流计数、相册树与 HD 缓存索引都在**进程内存**里,因此本项目**只支持单实例部署**。不要对同一个数据库同时运行多个容器,否则会出现重复扫描与重复处理。

## ⚙️ 配置(.env)

> 数值 / 开关类变量按严格格式解析:非法值(如 `MAX_UPLOAD_MB=0abc`、`VIDEO_TRANSCODE=ture`)回落默认值,越界值被钳制;所有这类问题都会在启动日志(`[config]`)与 `/api/v1/health/ready` 的 `configWarnings` 中提示。

私密与运行参数都在 `.env`(完整说明见 `.env.example`):

| 变量 | 说明 |
|---|---|
| `PORT` | 服务端口 |
| `ADMIN_USER` / `ADMIN_PASSWORD` | 管理员账号密码(改密码改这里并重启;生产环境不允许占位密码) |
| `SESSION_SECRET` | 登录令牌签名密钥;留空时生产环境自动生成并保存到 `DATA_DIR/secret.key` |
| `DATABASE_URL` | PostgreSQL 连接(与 `DB_DRIVER=postgres` 配合) |
| `DB_DRIVER` | `postgres` / `sqlite`;不设时有 `DATABASE_URL` 用 postgres,否则 sqlite |
| `SQLITE_FILE` | SQLite 数据文件,默认 `DATA_DIR/pgs.sqlite` |
| `TZ` | 站点默认时区(默认 `Asia/Shanghai`),通知时间与日期分组按它换算 |
| `DATA_DIR` | 数据目录 |
| `THUMB_CONCURRENCY` | 图片处理并发,默认 `min(4, CPU)` |
| `VIDEO_CONCURRENCY` / `HEIC_CONCURRENCY` | 视频与 HEIC 解码的独立并发上限(默认 2 / 1) |
| `VIDEO_TRANSCODE` / `VIDEO_TRANSCODE_CONCURRENCY` | 视频兼容播放开关(默认 `true`)/ 同时转码任务数(默认 1)。浏览器解不了的视频(MKV 容器、HEVC 10-bit、DivX、AC-3 音轨等)首次播放时由服务端转成 H.264+AAC 的 MP4 并缓存,转换期间显示进度 |
| `MEDIA_BUDGET_MB` / `MEDIA_MAX_EST_MB` | 媒体处理内存预算(软,按容器内存自动推导,0 = 关闭)/ 单任务估算硬上限(超过以 `[LIMIT]` 拒绝) |
| `MEDIA_MAX_INPUT_MP` / `MEDIA_MAX_STREAM_MP` / `SHARP_CONCURRENCY` | 派生图输入像素上限(默认 1000MP,超过以 `[LIMIT]` 拒绝,不会删除原文件)/ 流式大图专用像素上限(默认 4000MP:数百 MB 的基线 JPEG / 非隔行 PNG / 条带或瓦片 TIFF 艺术扫描图走流式低内存通道,490MP 实测峰值内存仅约 240MB)/ 单个 libvips 任务的内部线程数(默认 2,低内存机器设 1)。**被拒绝的大图不是死胡同**:在「设置 → 系统状态」点「重新处理失败 / 待处理文件」会放宽到物理内存上限并独占处理一次,仍装不下才会再次失败并说明需要多大内存 |
| `MEDIA_PRESSURE_GUARD` | 动态内存压力保护,默认开启 |
| `SCAN_MAX_DEPTH` | 挂载目录递归扫描的最大深度,默认 32 |
| `MAX_UPLOAD_MB` | 单文件上传上限,默认 2048,0 = 不限 |
| `UPLOAD_CHUNK_MB` | 大文件分片上传的分片大小,默认 50;大于它的文件由网页端/CLI 自动分片上传。**站点前套了 Cloudflare 橙/黄云(免费版单次请求体 ≤100MB)时务必保持 <100**;0 = 关闭分片 |
| `ARCHIVE_MAX_MB` | 压缩包上传(上传对话框「压缩包」模式)体积上限,默认 20480(20GB),0 = 不限;压缩包恒走分片上传,解压出的单个文件仍受 `MAX_UPLOAD_MB` 限制 |
| `MIN_FREE_DISK_MB` | 剩余磁盘低于该值拒绝上传,默认 1024 |
| `CORRUPT_AUTO_PURGE_HOURS` | 疑似损坏文件(处理失败)在停止上传满该小时数后自动清理,默认 5,0 = 关闭 |
| `ALLOWED_MOUNT_ROOTS` | 限制可挂载的目录范围(留空时只允许数据目录与 `/photos /mnt /media /srv /home /volume1`) |
| `TRUST_PROXY` | 信任几层反向代理,默认 0(只信反代覆盖的 `X-Real-IP`) |
| `ALLOWED_HOSTS` | 生成链接/水印时可用的 Host 白名单;**同时决定 HD 游客水印成品能否缓存**(见 `.env.example`,建议直接设 `PUBLIC_BASE_URL`) |
| `GUEST_META` | 游客可见的元数据级别(`full|basic|none`)。备注是公开属性,不再有开关 |
| `HD_WM_OPACITY` | 高清预览水印透明度(默认 8,数值越大越明显) |
| `DB_DRIVER` / `SQLITE_FILE` | 数据库驱动(`postgres`/`sqlite`)与 SQLite 文件路径 |
| `TZ` | 站点默认时区,默认 `Asia/Shanghai` |

完整清单(含数据库连接池、扫描熔断、限流、EXIF 读取上限等)见 [`.env.example`](./.env.example)。

## 🖥️ 使用

- **上传**:登录后点底部「⬆ 上传」,点「上传到相册」打开可展开 / 收起的相册文件树选择目标相册(或"未归类"),打开时只展开当前相册所在的路径;可拖拽/点选本地文件,也可切到「🔗 直链上传」一行一个 URL。每轮上传结束后,弹窗顶部会以横幅提示成功/失败数量;若有失败项,已成功的记录会自动清除、只剩失败项,按钮变成「继续上传」可一键重试(直链上传同样如此);直链模式还可勾选「**后台静默下载**」:一次性提交给服务器后台逐条下载入库(复用左下角「后台任务」托盘,单任务最多 200 条),提交后即可关闭窗口,进度可查看、可随时取消,完成后弹出全局通知(失败链接会列出原因)并自动刷新图库;历史列表可滚动,已完成的上滚,下一批自动露出。
- **站点通知**:拥有「发布通知」权限的称号(默认管理者及以上)在 设置 → 通知发布 撰写 Markdown 通知;所有登录用户在顶部铃铛里查看,可一键已读,按日期筛选,同日多条按时间折叠。
- **时区**:设置 → 系统状态 → 时区,默认 `Asia/Shanghai`;改后历史通知显示时间同步变化。
- **入口与门禁**:默认开启 —— 游客先在主域名通过小游戏(或暗号)获得通行证才能看公开相册;想恢复「游客直接浏览」,到 设置 → 站点管理 → 入口门禁 关掉即可。登录用户、下载密钥链接、在线分享链接不受门禁影响。
- **在线分享**:相册页头(分享图标)或文件详情顶栏的分享图标 → 选有效期 → 复制链接。需要「分享」权限(默认管理者及以上)。链接过期后 3 天内在 设置 → 相册管理 → 分享 里仍可看到「已过期」记录并重新续期。
- **公开相册给游客**:设置 → 相册管理 → 把相册设为"公开"。其余相册游客完全看不到。
- **相册管理是文件夹式的**:列表只显示当前层级的相册;有子相册的相册左侧会出现 📁 图标(或"N 个子相册 ›"),点击进入下一层,支持多层嵌套,顶部面包屑可逐级返回。每个相册的文件夹属性操作栏中均提供「📁 移动」按钮,点击后弹出可展开的文件树选择目标路径(对于受管相册会同步移动 VPS 数据目录中的源文件夹到目的文件夹;对于挂载服务器目录则仅调整项目内的层级链接与显示位置,不移动服务器上的源文件夹)。
- **图库首页的三种展示方式**:首页右下角有一个「视图球」,点开分裂出 **上传时间 / 相册 / 收藏夹**:① 上传时间——默认按上传时间排列,点开「时间线」日历(每天显示当日上传数)可选单天或日期区间(以天为最小单位,按站点时区);② 相册——在图库里只展示所选相册的内容(可选是否含子相册),**不会跳转到相册页**,也没有多选功能球;③ 收藏夹——只看自己的收藏,顶部可按自己建的分类筛选,并可新建 / 重命名 / 删除分类(删除分类不会删除文件)。顶栏搜索、全部/图片/视频、新旧排序在三种方式下都有效,上次的选择会被记住。
- **收藏**:登录后,预览图右上角和全屏查看器顶栏都有 ♡ 按钮;点击即收藏并弹出「归类」面板(勾选分类、新建分类、取消收藏),再次点击已收藏的 ♥ 可改分类或取消。
- **批量选择、移动与删除文件**:在某个具体相册里(移动需要「编辑文件」权限,默认编辑者及以上;删除需要「删除文件」权限,默认策展人及以上),屏幕右下角常驻一个小黑球。点击它进入多选模式,每张预览图左上角出现圆圈选框,点击图片或圆圈即可打勾;小黑球会向上「分裂」出 全选 / 反选 / 全不选 / 移动 / 删除(红色垃圾桶)五个按钮(全选会先加载该相册剩余的全部文件,单次最多 2000 项)。点「移动」弹出带毛玻璃背景的相册文件树,选好目标相册(可以是其他受管相册、子相册,也可选未归类)后点「确定移动」,文件在服务器上的目录会同步搬到目标相册;只读挂载相册不可选。点「删除」(垃圾桶):**受管相册**会弹出确认框,勾选「同时删除服务器上的原文件」才会物理删除(需「物理删除源文件」权限,默认仅管理员),不勾选则只是排除并进入删除黑名单;**挂载的服务器目录相册**不会动服务器上的文件,所选文件直接进入「删除黑名单」(设置 → 相册管理 → 删除黑名单 可恢复)。再次点击小黑球(此时是 ✕)或按 `Esc` 退出多选。
- **视频截图(原画质无损 PNG)**:播放视频时,顶栏的 📷 按钮(需要上传 + 原文件权限)会读取当前播放的真实时间点,由服务器对**原视频**无损抽出这一帧(不缩放、PNG),抽帧期间视频暂停并显示「截图抽帧进行中」蒙版,点「取消」会立即中止并清除残留。抽帧成功后弹出相册文件树,选择截图保存到哪个相册;文件名格式为 `文件名_抽帧截图_时间点_截图时间.png`(如 `旅行_抽帧截图_00-01-23.456_20260101-120000.png`)。需要服务器安装 ffmpeg(Docker 镜像已内置)。
- **重命名与转码缓存留存**:详情页点「图片名称」旁的铅笔可内联改名(磁盘文件同步改名、扩展名不变、不覆盖同名文件;只读挂载文件不可改)。视频的兼容格式(转码 MP4)缓存默认在最近一次播放 7 天后清除,有「编辑文件」权限的用户可在视频详情页为单个视频改成 1 天 ~ 永久。
- **删除与反悔**:图片/视频详情页点"删除"时,不勾选"同时删除服务器上的原文件"即只做排除(加入删除黑名单);要彻底删除必须显式勾选。反悔入口:设置 → 相册管理 → 删除黑名单 → 解除黑名单。删除挂载目录下的整个子文件夹相册时,黑名单只显示该文件夹一条记录(不逐个列出其中文件);解除后相册恢复到原来的层级,其中全部内容一并恢复。
- **疑似损坏文件**:损坏或伪造的文件(打不开、生成不了缩略图)不会出现在图库里,而是集中到 设置 → 系统状态 → 疑似损坏文件,可点卡片右上角的垃圾桶一键清理;若一直不处理,停止上传满 5 小时后会自动清理(仅删除本地受管存储里的损坏文件;WebDAV / 挂载目录只移除登记并加入黑名单,绝不删除你的原文件)(可用 `CORRUPT_AUTO_PURGE_HOURS` 调整)。
- **大文件上传(Cloudflare 黄云友好)**:网页上传对话框与 CLI(`pgs upload`)遇到大于 `UPLOAD_CHUNK_MB`(默认 50MB)的文件会自动切成分片,每片单独一个请求(失败自动退避重试,同一文件失败后再次点击上传可从断点继续),服务端合并后走与普通上传相同的去重/入库流程,因此套 Cloudflare 橙云/黄云 CDN(单请求体 100MB 上限)也能上传 GB 级视频。整文件大小仍受 `MAX_UPLOAD_MB` 限制。
- **压缩包上传(.zip)**:上传对话框新增「📦 压缩包」模式,一次性导入大量图片/视频。分片上传(3 路并行、断线自动重连、上传期间禁止离开页面),显示上传进度;勾选「压缩包有密码」会弹出密码输入框(支持 ZipCrypto 与 AES 加密 ZIP)。上传完成后服务器后台解压并显示进度,可点「后台执行」关闭窗口。若压缩包内有嵌套文件夹,可勾选「自动创建同名子相册」(挂载服务器目录的相册会在该目录下建同名文件夹并链接为子相册);不勾选则所有文件统一放入当前相册。同名文件不会覆盖或跳过(自动改名),只有内容哈希相同才跳过;全部成功后自动删除压缩包、静默刷新相册并生成缩略图,同时弹出**需点击「确认」才会消失**的全局横幅(刷新页面、重新登录都不会丢)。中途离开时服务器保留已传分片 24 小时,24 小时内再次上传同一压缩包即可续传,否则自动清除。
- **相册 / 文件打包分享**:多选球里的「压缩包」图标、相册详情页顶部的「🗜️ 压缩包」按钮,可把所选文件或整个相册(可选含子相册)**只打包不压缩**成 ZIP(不浪费 CPU/内存),可设 AES-256 密码、有效期(最长永久),可「后台执行」。压缩包内的文件夹按页面上看到的相册层级命名(含挂载目录相册),不会出现服务器目录 ID。「设置 → 相册管理 → 分享」页实时显示打包进度、被打包内容的详细信息,完成后给出可反复复制的免登录直链(`/s/<令牌>/<文件名>.zip`,支持断点续传);到期后服务器自动删除压缩包并保留「已自动清除」记录。需要新增权限「打包分享」(默认管理者及以上,可在权限管理中调整)。
- **分配权限**:设置 → 站点管理 → 权限管理(仅管理员)。点开某个功能,勾选哪些称号可以使用;新建用户时在「用户管理」里选称号。
- **允许别人下载原图**:设置 → 站点管理 → 下载密钥 → 创建密钥,然后把 `文件链接?key=密钥` 发给对方。
- **只分享某一个文件**:打开图片/视频详情 → 「文件链接」→「单文件临时链接」→ 选择过期时间(1 小时 / 24 小时 / 7 天 / 30 天 / 永久 / 自定义)→ 生成。该链接的密钥只能下载这一个文件,即使被别人拿到也偷不走其它文件;管理员可随时在详情页查看完整链接(全局密钥则只在创建时显示一次)。全局密钥不能与仍有效的单文件密钥相同。
- **命令行**:
  ```bash
  export PGS_URL=http://127.0.0.1:3000
  node cli/pgs.mjs login --user admin --password-stdin   # 输入密码,令牌存到 ~/.config/pgs/credentials.json
  node cli/pgs.mjs album create 旅行 --public
  node cli/pgs.mjs album mount /srv/photos               # 默认只读
  node cli/pgs.mjs upload ./照片目录 --album alb_xxxxxxxx -c 8 -r
  node cli/pgs.mjs key set --ttl 24h
  node cli/pgs.mjs blocklist list
  node cli/pgs.mjs help
  ```
  `upload` 会先比对 hash 跳过已存在的文件,可反复执行做幂等同步;`--dry-run` 只看计划不发送。

## 🙏 致谢

<a href="https://instabox.sh"><img src="./docs/instabox-logo.svg" alt="InstaBox" width="64" align="left" hspace="12"></a>

本项目的容器部署、WebDAV 挂载、流式视频、http/https 兼容、多用户生图等功能,均在 **[InstaBox](https://instabox.sh)**(<https://instabox.sh> · *Cloud Computers for AI Agents*)提供的云端测试机上完成了真机部署与端到端验证(见 `scripts/instabox-test.sh`、`scripts/webdav-instabox.sh`、`scripts/test-webdav-live.mjs`)。感谢 InstaBox 提供的便捷、高性价比的云端机器。

> InstaBox 名称与标志归其权利人所有,此处仅用于致谢与说明测试环境。

<br clear="left">

## 📜 许可证

本项目采用 [MIT License](./LICENSE)(SPDX:`MIT`)。可自由使用、复制、修改、合并、发布、分发、再许可和销售,只需在副本或实质性部分中保留版权声明与许可声明。软件按「原样」提供,不附带任何担保。

第三方依赖(含镜像内的 FFmpeg 等)各自遵循其原有许可证。
## 📄 说明

开发者文档(目录结构、API、扩展方式)见 [project.md](./project.md)。

全量测试(API / CLI / PostgreSQL+SQLite / local+ext / Docker / InstaBox)的脚本与步骤见 [scripts/TESTING.md](./scripts/TESTING.md)。
