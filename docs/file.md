# PicGalleryServer 实现说明(逐文件)

> 本文件是 `project.md`(总纲)的**实现层**配套文档:总纲只回答"是什么、在哪、改哪里",本文件回答"**这个文件具体怎么实现的、有哪些不变量、改动时容易踩什么坑**"。
> 查法:先在 `project.md` §3(目录与文件职责)按目录/文件名定位,再按该节的 `→ §x.y` 跳到本文件对应小节。对外接口(HTTP / CLI 参数与示例)见 `docs/api.md`。
> 约定:小节标题即"文件或文件组";`§` 编号稳定,**新增文件时在所属区域末尾追加小节,不重排既有编号**(总纲 §3 与 `project.md` §6/§7 的指引依赖这些编号)。
> 版本:见仓库根 `VERSION`。本文件与代码冲突时**以代码为准**,并回改本文件。

---

## 0. 区域索引

| 区域 | 目录 | 本文件小节 |
|---|---|---|
| 服务端核心 | `src/server/*.ts`(config/http/router/auth/settings/permissions/rate/secret/cgroup/pressure/metrics/admission/queue/ready/page-access/gate) | §1 |
| 数据层 | `src/db/*` | §2 |
| 相册与媒体处理 | `src/server/albums.ts`、`album-totals.ts`、`src/server/media/*` | §3 |
| 文件输出与高清预览 | `src/server/files.ts`、`src/server/hd/*` | §4 |
| 存储(本地/挂载/WebDAV) | `src/server/storage/*` | §5 |
| 压缩包 / 打包 / 后台任务 | `src/server/archive/*`、`src/app/s/*` | §6 |
| 生图 / Prompt / 找相似 | `src/server/imagegen/*`、`prompts/*`、`similar/*` | §7 |
| 密钥 / 黑名单 / 通知 / 收藏 | `src/server/keys.ts`、`blocklist.ts`、`notices.ts`、`favorites.ts` | §8 |
| API 层 | `src/server/api/*`、`src/app/api/*` | §9 |
| 前端 | `src/app/**`、`src/components/**`、`src/lib/**` | §10 |
| CLI 与脚本 | `cli/pgs.mjs`、`scripts/**` | §11 |
| 横切不变量(诊断清单) | — | §12 |

---

## 1. 服务端核心

### 1.1 `src/server/config.ts`

**职责**:全部环境变量的唯一解析入口;导出只读 `config`、`dirs`、`ensureWritableFontCache()`。

- `readVersion()` 从 `process.cwd()` 与上一级目录的 `VERSION` 读取版本号(容器内是 `/app/VERSION`),读不到回退 `0.0.0`。`package.json` 不写 version。
- 解析器:`int/num/flag/enumOf/list`,**严格解析**(`0abc` 不截断为 `0`;布尔只认 `1/true/yes/on` 与 `0/false/no/off`);越界经 `clampWarn()` 钳制并把中文告警压入 `configWarnings`,启动打印并在 `/api/v1/health/ready` 暴露。
- `dirs` 全部是绝对路径:`albums/derived/tmp/branding/hdCache/videoCache/fontCache/logs/shares/jobs/prompts/imagegen`。`hdCache` 可用 `HD_CACHE_DIR` 覆盖。
- `config.media.derivation` 在启动时按 cgroup 内存推导软预算与硬上限(`MEDIA_BUDGET_MB` / `MEDIA_MAX_EST_MB` 为空时),是"1C1G 能跑、8G 更好"的自适应来源。
- **不变量**:其它业务文件**禁止**直接读 `process.env`;仅 `db/index.ts` 读 `DATABASE_URL`,以及 `NODE_ENV/NEXT_PHASE/NEXT_RUNTIME` 的运行期判断例外。`scripts/check-config.mjs` 会校验"代码读到的 env ↔ compose 映射 ↔ `.env.example`"三处一致。

### 1.2 `src/server/http.ts`

- `ApiError(status, code, message?, headers?)` + 工厂 `E.badRequest/unauthorized/forbidden/notFound/conflict/payloadTooLarge/tooMany`。
- `ok(data, init?)` → `{ok:true,data}`;`fail(err, requestId?)` → `{ok:false,error:{code,message,requestId}}`;非 `ApiError` 记日志并返回 500 `internal_error`。
- **客户端可修复的数据库错误映射为 400**:`pgCode()` 递归取 `cause` 上的 5 位 SQLSTATE,命中 `22021/22P05/22007/22008/22P02/22003/22001`(NUL 字节、非法编码/时间/数值、超长)时返回 `bad_request` 而非 500。
- 入参助手:`readJson(req)`(`JSON_BODY_MAX_KB` 上限 + 先看 `content-length` + 校验 `application/json`)、`str(v,name,{max,optional})`、`intParam`、`boolParam`、`hasNul`。

### 1.3 `src/server/router.ts`

- `route(method, "/path/:param", access, handler)`;`access ∈ "public" | "user" | Perm`。路由表是模块级数组,**模块 import 即注册**。
- `dispatch(req, parts)` 顺序固定,任何一步失败都走统一错误体:
  1. `await ensureReady()`(首次请求触发进程初始化);
  2. 路径匹配(`:param` 段);路径存在但方法不符 → 405;
  3. `clientIp(req)` → `authenticate(req, ip)`;
  4. **入口门禁**:`!user && !keyedFile && !isGateExempt(parts) && gateBlocks()` → 403 `gate_required`。`keyedFile` 特指 `GET/HEAD /media/:id/file?key=…`(带密钥的原文件直取不经过小游戏,密钥无效时 `serveMedia` 直接 403);
  5. 权限判定:`public` 放行;否则必须登录(`401`),`user` 放行,其余 `can(user, access)`(`403`);
  6. 查询串与路径参数含 NUL → 400;
  7. 调 handler,返回 `Response` 原样输出,否则 `ok()` 包装;注入 `x-request-id`。
- `clientIp(req)` 防伪造:**只信反代覆盖写入的 `X-Real-IP`**;`TRUST_PROXY=n>0` 时取 `X-Forwarded-For` **倒数第 n 段**(仍须 `net.isIP` 校验);都拿不到时不回落全站共享的 `local`,而是按 `UA + Accept-Language` 指纹分桶(`noip:<sha1前12位>`)并告警一次。
- **新增接口**:在 `src/server/api/*.ts` 里 `route(...)`;新文件必须在 `src/server/api/index.ts` import。

### 1.4 `src/server/auth.ts`

- `can(user, perm)` / `permsOf(user)`:按 `permissions.ts` 的矩阵判定,`null` 视为游客。`ROLES/isRole` 从 `lib/perms.ts` 转出。
- 密码:`hashPassword/verifyPassword`(scrypt)、`validatePasswordStrength`(≥8 位,见 `secret.ts` 的弱口令黑名单只用于 env 管理员)。
- 令牌:HMAC 无状态 `base64url(payload).sig`;`issueSession(userId, tokenVersion)` 载荷含 `uid/v/exp`;`issueStreamToken/mediaId` 载荷 `{m}`;HD 令牌载荷 `{m,s:"hd",u,w,exp}`。`verifyStreamToken` **拒绝带 `s` 的令牌**,保证 HD 令牌不能当播放令牌用。
- `authenticate(req, ip)`:Bearer → Basic → Cookie `pgs_session`。令牌 `v` 与 `users.token_version` 不一致即失效(改密码 / 强制下线)。
- `verifyCredentials(username, password, ip)`:
  - 先 `checkLoginRate(ip)`(**IP 维度先于成功缓存判定**,缓存命中也不能绕过);
  - 成功校验结果缓存 60s,key = `sha256(username\0password)`,上限 1000 条(`basicCache`);
  - 账户维度限流 `checkUserRate` 只拦"陌生来源":曾用正确密码从该 IP 登录过的 `(username, ip)` 在 `trustedSources` 里保留 30 天(进程内存),避免匿名者刷错密码把真实用户/env 管理员锁死;
  - 失败路径只跑 1 次 scrypt(不存在用户也跑 `timingEqualizer`),同时计入 IP 与用户名两个桶;成功后 `clearLoginFailures(ip, username)` 清两个桶。
- `loadUser` 用户对象缓存 15s(上限 2000):**禁用/改称号最多 15 秒后才对所有实例生效**;`invalidateUserCache()` 同时清 `userCache` 与 `basicCache`。
- `syncEnvAdmin()`:启动时把 `ADMIN_USER/ADMIN_PASSWORD` 同步到 `source=env` 行;**改名撞到已有用户名、或库里没有 env 行但已有同名非 env 账户时直接抛错拒绝启动**(不覆盖密码、不提权、不删账户)。
- 失败限流常量:IP 10 次 / 用户名 20 次 / 10 分钟;`bump()` 在长期攻击时滚动窗口,`FAIL_MAP_MAX=10000`。
- **已知取舍(不是 bug,但改动时注意)**:`clearLoginFailures` 在任一次成功登录后清掉**整个 IP 桶**,因此"知道一个有效账户"的攻击者可以把 IP 维度重置为 0,跨账户爆破只剩用户名维度(20 次/10 分钟)约束;如需更严,应只清 `(username, ip)` 组合。

**会话(S4–S6 相关)**:`userFromToken` 同时用于 Bearer 与 Cookie;带 `sid` 的令牌要求 `sessions.ts#sessionAlive`(15s 缓存),旧的无 `sid` 令牌仍只看 `tokenVersion`。`renewCookie` 在剩余寿命过半后重签。`bumpTokenVersion` 同时删光会话。
`sessions.ts`:增删查与 `last_seen_at` 节流(5 分钟)。`audit.ts`:串行追加写,失败只告警。`log.ts`:`setupLogging` 仅在 json 模式改写 console;`router.ts#dispatch` 用 `requestContext.run` 包住整个请求。`instance-lock.ts`:15s 心跳、45s 过期,同机死进程的锁直接接管。

### 1.5 `src/server/settings.ts`

- 站点设置存 `pgs_settings` 单行 JSON(`key="site"`),`getSite()` 5s 缓存挂在 `globalThis.__pgsSiteCache`(页面与路由 bundle 共享);`patchSite(patch)` 深合并后校验再落库。
- 校验要点:主题预设白名单 + `#RRGGBB`;启动页 `mode:"url"` 必须 `https://`、`durationMs` 800~20000;`gate.level` 1~4、`passHours` 1~168、`games ⊆ GAME_IDS` 且非空、`sequence` 3~8 个 0~11、`epoch` 非负整数;`timezone` 必须是合法 IANA(`isValidTimezone`)。
- `publicSite(s)` 只返回 `siteName/theme/splash/iconUrl/guestBrowse/timezone`——**`gate.sequence`(暗号)与 `epoch` 永不进入公开站点配置**。
- `setIcon(version, mime)` 写 `data/branding/icon`;`iconUrl` 带 `?v=<iconTag(iconVersion)>` 破缓存:自定义图标为上传时间戳,内置图标(`iconVersion=0`)为 `DEFAULT_ICON_REV`。
- `wmRuntime()` 是水印运行时快照(设置项 + env 默认值合并),HD 水印合成读它。

### 1.6 `src/server/permissions.ts`

- 内存矩阵 `__pgsPerms`(功能 → 拥有它的称号集合)+ 反向 `Set`;启动时从 `pgs_settings.permissions` 加载,`savePermissions()` 校验后落库并热更新本进程。
- `can(user, perm)`:admin 恒真;游客看 `visitor` 是否在集合里;登录用户按 `role`。
- `currentMatrix()` 返回 `{matrix, defaults, customized}`。
- **多实例**:一个实例保存后其它实例不会刷新(需重启)。单实例部署无影响。

### 1.7 `src/server/rate.ts` / `secret.ts` / `cgroup.ts`

- `rate.ts`:1 分钟滑动窗口 `hit(key, perMinute, message?)` / `count` / `overLimit`;键上限 20000(超了按插入顺序丢)。用于匿名搜索、无效密钥、相似搜索、门禁开局、转码启动等。
- `secret.ts`:`resolveSessionSecret()` 顺序 = `SESSION_SECRET` env → `DATA_DIR/secret.key`(0600)→ 生产自动生成 → 开发期由管理员密码派生;`isWeakAdminPassword()` 是"生产拒绝弱口令启动"的判定(去掉末尾数字符号后命中 admin/password/changeme 等黑名单,或 <8 位)。
- `cgroup.ts`:`readCgroup()` 读 v2(`memory.current/max`、`memory.stat` 的 `anon/inactive_file`)与 v1 回落;`ensureWritableFontCache()` 在模块加载与水印渲染前校验 `XDG_CACHE_HOME/HOME` 可写,非 root 容器无字体缓存写权限时回退到 `DATA_DIR/cache/fontconfig` 或 `/tmp/.cache-<uid>`。

### 1.8 `src/server/pressure.ts` / `metrics.ts`

- 压力状态机:`<70% normal`、`70~85% elevated`(有效预算 ×0.7)、`85~93% high`(暂停 HEIC/视频/大图重任务)、`>93% critical`(有任务运行时暂停新准入,空闲时仍放行最小任务,保证永不死锁);升级立即生效,降级需回落 5 个百分点且连续 3 次采样。
- `metrics.ts`:`startMetricsSampler()` 每秒采样(10 分钟峰值 RSS/anon、`perf_hooks` 事件循环延迟直方图、压力更新),`collectMetrics()` 供 `/api/v1/status`;`onSample()` 供队列读取压力视图。

### 1.9 `src/server/admission.ts`

- **单点准入 `Scheduler`**:所有"何时能开跑"的判定只在这里。顺序:总并发 + 类别池(`image = THUMB_CONCURRENCY`、`heic`、`video`)→ 软内存预算(压力和折扣)→ 老化(30s 栅栏防饥饿)+ 交互式 HD 优先。
- `withHd(estMB, fn, {timeoutMs})`:交互式请求入口,`AbortSignal` 断开即取消,15s 拿不到预算抛 `503 hd_busy`(带 `Retry-After`);`AsyncLocalStorage` 禁止同一调用链嵌套申请。
- 超软预算的大任务只在"当前无任何媒体任务"时**独占启动**;`MEDIA_BUDGET_MB=0` 关闭预算约束。
- `limiter(n, name?)`:进程级并发闸(上传直链、转码、截图、HD gate 等复用),注册进 Scheduler 以便统计。

### 1.10 `src/server/queue.ts`

- 进程内任务队列:负责"清单 / 去重 / 重试 / dirty 补跑";`enqueue(id, priority?)` → 等待表(先 `probeMedia` 只读文件头定类别与内存估算)→ `Scheduler.pick()` 放行 → runner(`processMedia`)→ `finish` 释放并再 pump。
- `setProber / setRunner / setRejector` 由 `ready.ts` 注入;`probeMedia` 返回 `reject` 时直接 `rejectMedia([LIMIT] ...)`,**不解码**。
- 失败:非 `[LIMIT]` 异常最多重试 3 次,退避 1s / 4s / 16s(`retryTimers`);`dirty` 集合处理"处理中又被标记"的任务;`cancelRetry(ids)` 在删除媒体时取消退避。
- `idleIds(ids, ms)`(上传 `wait=1` 时等这些 id)、`queueStats()`、`gateStats()`。
- **不变量**:`queued/running` 只存在于本进程;重启由 `ready.ts` 从 `status='pending'` 恢复(上限 20000)。

### 1.11 `src/server/ready.ts`

`ensureReady()` 进程内只执行一次(挂 `__pgsReady`):

1. `assertSecureConfig`(生产弱口令/占位密钥 → 抛错,健康检查 503);
2. `runBootstrap()` 幂等建表;
3. 创建 `dirs` 全部目录;
4. `syncEnvAdmin()`;
5. **先** `cleanTmp(0)` 清空遗留临时文件(再启动任务,避免误删新任务);
6. 恢复 `status='pending'`:带 `processing_started_ms` 的记录说明上次在处理中崩溃 → `attempts+1`,达到 3 次直接 `failed` + `[INTERRUPTED]`(阻断无限崩溃回路),其余按 `created_at` 倒序最多 20000 条重新入队;
7. 启动采样器与定时器:指标、损坏清扫、黑名单失效清理、挂载扫描(`SCAN_INTERVAL_MIN`)、Job 维护/恢复、相似索引器、HD/视频缓存清扫、`purgeExpiredKeys`。
- `/api/v1/health/ready` 汇总 db ping、`DATA_DIR` 可写、剩余磁盘、`configWarnings`。

### 1.12 `src/server/page-access.ts` / `gate.ts`

- `pageAccess()`(服务端组件用):用 `next/headers` 伪造同源请求 → `authenticate(req, "local")` → `gateBlocks()`;异常一律按"未挡住"返回,因为真正的授权在 `/api/v1` 与 `/f/:id` 里强制,页面外壳不含图库数据。
- `gate.ts`:游客通行证 `pgs_gate`(HMAC,载荷 `{k:"gp",e:epoch}`),`passHours` 1~168;两种来源:
  - 小游戏:`POST /gate/challenge` 发种子与签名挑战 → `POST /gate/solve` 由服务端**重放操作日志**核验(`lib/gate-games.ts#verifyGame`);
  - 星座暗号:`POST /gate/sigil` 比对点击历史与 `site.gate.sequence`,**无论成败都返回 200 且无线索**,按 IP 限流 90 次/分钟。
  - 全站暗号失败总闸:每小时累计 ≥200 次后窗口内拒绝一切暗号;`/gate/revoke` 自增 `epoch` 使所有旧证立即失效。
- `isGateExempt(parts)`:`auth/gate/share/branding/site/health` 首段豁免;`/api/v1/media/:id/file?key=` 按 `router.ts` 的特例放行。

通行证载荷含 `o`(来源哈希,`GATE_BIND`),换浏览器(ua)或换网段(ip)需重过门禁;升级前签发的无 `o` 通行证在开启绑定时失效。

---

## 2. 数据层

### 2.1 `src/db/index.ts`

- `DB_DRIVER` 选驱动:`postgres` = `pg.Pool` + `drizzle/node-postgres`;`sqlite` = Node 内置 `node:sqlite`(`DatabaseSync`)+ `drizzle/sqlite-proxy`。未设置时"有 `DATABASE_URL` 用 postgres,否则 sqlite"。
- 导出 `db`、`pool`、`dbKind`、`rawQuery(sql)`(两种驱动都返回 `{rows}`)、`nullSafeEq(col, val)`(NULL 安全比较,用于 `album_id`)、`pingDb()`、`closeDb()`、`isUniqueViolation()`。
- SQLite 启动时注册 `now()` / `gen_random_uuid()` 兼容函数;**业务 SQL 禁用 pg 专有语法**(`::int`、`DISTINCT ON`、`to_char`、`now()`),用 `CAST(... AS INTEGER)`、窗口函数、`substr`、参数传时间。

### 2.2 `src/db/schema.ts`

14 张表(全部 `pgs_` 前缀):`users albums media blocklist download_keys settings notices notice_reads jobs banners fav_folders favorites shares media_phash`。字段级说明见 `project.md` §5;要点:

- `media`:`id`(12 位)、`album_id`(null=未归类)、`kind`、`filename`、`mime`、`size`、`mtime_ms`、`width/height/duration`、`taken_at`、`sort_at`、`storage`、`storage_key`(与 `storage` 联合唯一)、`hash`、`color`、`status(pending|ready|failed)`、`error`、`attempts`、`processing_started_ms`、`note`、`meta`、`search_text`、`missing_at`、`compat_retention_days`、`uploaded_by`、`created_at`。
- `download_keys`:`key_hash` 全表唯一;`media_id` 非空 = 单文件密钥;`plain_key` **仅单文件密钥**保存明文(供管理员回看);`hint` 前 2 位。
- `shares`:随机 `token` 唯一、`kind(album|media)`、`album_id/media_id`、必填 `expires_at`、`views`、`last_view_at`。
- `jobs`:压缩包/打包/直链下载统一任务表,`params` 里密码经 AES-256-GCM(`SESSION_SECRET` 派生)加密,**任何 DTO 都不返回**。
- `media_phash`:感知哈希(可多块前缀),见 §7.3。

### 2.3 `src/db/bootstrap.ts`

- `runBootstrap()` 幂等建表 + 老库列升级;PG 用 advisory lock `7351001` 防并发迁移,SQLite 直接执行。
- **禁止只改一处**:`schema.ts`(drizzle 类型)与 `bootstrap.ts` 的 PG/SQLite 两套 DDL 必须同步,否则新库/老库行为不一致。`scripts/check-config.mjs` 会核对表/列名。

---

## 3. 相册与媒体

### 3.1 `src/server/albums.ts`

**相册树与可见性**

- `loadTree()`:10s TTL 缓存(`async-cache.ts`,带 in-flight 合并),同时缓存游客可见集合 `publicIds`;`invalidateAlbums()` 结构变化立即失效,**媒体数量变化用 `invalidateMediaCaches()`(2s 防抖)**。
- 失效隔离:树与统计用不同代数的在途 Promise 身份,失效后旧请求可完成但不覆盖新缓存;失败不缓存。
- `visibleIds(user)` → `{t, allowed: Set|null}`(`null` = 不受限,即具备 `browse.private`);`resolveAlbum(code, user)` 返回同一快照 `{t, album, allowed}`,不可见按 404;`scopeIds(t, album, recursive, allowed)` 把相册(+可选子相册)展开成 id 集合。
- `effectivelyPublic(album)`:自身 `visibility=public` **且所有祖先都 public**;公开访问/分享/打包的"公开"语义以它为准(分享子相册遍历用的是 `visibility` 字段,见 §6.2 的说明)。
- `breadcrumbs/descendants`、`albumDtos`(统计缓存 5s:计数/体积/处理中/失败/封面)、`unsortedCount()`;`rootPath` 仅对 `album.mount` 持有者返回。

**变更操作**

- `createManaged`:先 `mkdir` 后 `insert`,insert 失败回滚目录;`cleanName` 过滤控制字符(NUL 曾触发 PG 22021 并留孤儿目录)。
- `mountDir` / `mountWebdav`:把服务器绝对路径或 WebDAV 目录登记为相册;子目录扫描时自动建嵌套子相册;`assertMountAllowed(abs)`(先 `realpath`,受 `ALLOWED_MOUNT_ROOTS` 约束,留空时允许数据目录 + `/photos /mnt /media /srv /home /volume1`)。
- `updateAlbum(code, patch, {canMount})`:`cascade:true` 时可见性级联到子孙;改 `parent` 会真正搬移受管相册的服务器目录(`relocateManagedAlbum`,同步子树内全部 `local` 媒体与黑名单记录的 `storage_key`);挂载相册只改层级链接,不动服务器目录。
  - 级联与 `PATCH` 路由共用 `isMountBoundary(a)`(`kind=mounted` 或 `storage=ext|webdav`)。**不要只按 `kind` 判断挂载**:WebDAV 相册是 `kind=managed`。`canMount` 不传按无权限处理;返回 `{cascadeSkipped}`。
- `deleteAlbum(code, {media:"move"|"delete", purge, user})`:受管相册 `media=move` 把文件搬到父相册目录(根级进 `_inbox`)并更新 `storage_key`;挂载相册删除只解除登记(子文件夹相册会被写成一条 `kind='folder'` 黑名单);WebDAV 只删登记。
  - 删除前经 `lockScansForDelete` 等待自身 / 父子 / 路径重叠相册的扫描结束(≤60s,超时 409)并占住扫描锁:挂载后首次扫描在后台运行,直接删除会漏掉未入库的文件,使 `purge` 报成功但源文件仍在。
- `deleteMediaByIds(ids, purge, {user, block})`:
  - `block` 默认 `= !purge`;「写黑名单 + 删记录」同一事务,物理删除在**提交后**执行,失败以 `{removed, failed[]}` 返回,不静默吞;
  - `purge=true` 时先整体检查:目标位于**只读挂载目录**(ext/webdav)一律 403,避免"删了记录、文件还在、下次扫描又回来";
  - 黑名单写入时文件夹条目优先于文件条目(已在文件夹黑名单内的路径不再单列);
  - 提交后 `cancelRetry` / `deleteKeysForMedia` / `deleteFavoritesForMedia`。
- `renameMediaFile(row, name)`:ext 只读目录 403;WebDAV 不支持改名(400 `webdav_unsupported`,只改库会与云盘不一致);local 真正改名后返回新 key;文件名规范化(去 `/ \` 与控制字符、不以 `.` 开头、保留原扩展名、≤255 字节)。
- `relocateExtFile` / `relocateLocalFile`:真正搬文件;`withMoveLock(row.id)` 串行化同一媒体的搬移;`fs.link+unlink`(跨盘回落 `COPYFILE_EXCL`)不覆盖已有文件;`moveNoOverwrite` 容忍并发 `ENOENT`。
- `assertWebdavMovable`:WebDAV 文件不允许跨相册移动(否则显示在 A、实际在 B,删除会误删远端)。

**扫描 `scanAlbum(code, recursive)`**

- 目录读取 + `stat` 8 路并发;子目录自动建嵌套相册;跳过 `.`/`@eaDir`/`#recycle`/`node_modules`/黑名单路径;
- 新文件批量插 `pending` 并入队;`(size, mtime)` 变化重新入队;消失/新增按 `(size, mtime)` **配对识别重命名**(只改 `storage_key`,保留 id 与备注);
- 其余消失文件打 `missing_at` 软删除,超过 7 天(`MISSING_GRACE_MS`)才真正清理;消失的子目录按整棵子树处理;
- 扫描互斥覆盖祖先/子孙(冲突 409);**熔断**:消失比例 > `SCAN_PRUNE_MAX_RATIO` 且记录数 ≥ `SCAN_PRUNE_MIN_COUNT` 时中止清理并报错;根目录不可访问同样中止;
- 状态 `scanStates`(added/removed/updated/renamed/missing/albumsCreated/truncated/error);
- `scanAllMounted()` 由 `SCAN_INTERVAL_MIN` 定时调用;`mountDir` 拒绝挂载黑名单文件夹内的目录;`browseDirs/detectMountRoots` 供挂载对话框(读 `/proc/self/mountinfo`,过滤伪文件系统,最多 64 项)。

### 3.2 `src/server/album-totals.ts`

纯汇总层:在**每次组装**内自底向上复用子树汇总(文件数/总大小/处理中/失败),不跨访问者共享,避免 N 个相册 N 次 SQL;与 `albums.ts#albumDtos` 的 5s 缓存配合。

### 3.3 `src/server/media/ingest.ts`

- `resolveTarget({album, dir, storage}, actor)` → `{album, storage, dirKey}`:
  - `dir=` 必须是绝对路径且在已挂载相册根内(`assertMountAllowed`);不存在子目录会自动创建,但**在挂载目录下新建子目录/子相册需要 `album.mount`**;只读挂载(含子目录)403;
  - `album=` 目标必须对 actor 可见(不可见 = 404,不回显相册名);挂载相册 storage 固定 `ext`;
  - 都不给 → `albums/_inbox`(未归类),storage 默认 `local`;与相册自身 storage 冲突时 400。
- `ingestOne(file, target, {user, note, duplicate, keepName})`:
  - 去重键 `(hash, albumId)`;`duplicate:"skip"`(默认)命中即返回 `duplicate`;
  - 默认同名自动加 `-4位随机` 后缀;`keepName=true`(上传 UI「保留原文件名」)**绝不改名**,同名已存在 → 该文件 409,不覆盖;
  - 外层 `withHashLock(hash + albumId)`,消除"先查后插"并发竞态(20 路并发同一文件曾入库 2 条);不依赖数据库唯一约束(album_id 可为 NULL 且历史数据可能重复);
  - 落盘 → 插 `pending` → `enqueue(id, priority)`;返回 `{status: created|duplicate|error, id, link, ...}`。
- `collectFiles / copyToTmp`:服务器路径导入;符号链接/无权限文件跳过不崩;单次上限 20000。

### 3.4 `src/server/media/derive.ts`

队列 runner `processMedia(id)`:

1. 读行 → `materialize(storage, key)`(WebDAV 下载到 tmp,ext 直读,local 直读);
2. `metaForRow` + `estimateMemory` 复核真实尺寸(探测阶段未知尺寸时不拒绝,这里按真实尺寸把关,超限 `[LIMIT]`);
3. 解码:`sharp({sequentialRead:true, limitInputPixels})`;HEIC 走 `heicToJpeg`(`heicGate`),BMP 走 `bmpInput`(优先 ffmpeg 转 PNG,回退 `bmp.ts` 自解码),视频走 ffmpeg;
4. 产出 `derived/<id前2位>/<id>.thumb.webp`(宽 `THUMB_WIDTH`,高上限 2×)与 `.preview.webp`(宽 `PREVIEW_WIDTH`),质量 84;取平均色写 `color`;
5. 视频:ffprobe 取时长/流信息,生成封面帧为 thumb/preview;`faststart`/`compat` 缓存按需;
6. 更新行 `status=ready`、`width/height/duration/meta/search_text`;失败写 `error`,非 `[LIMIT]` 由队列指数退避重试;
7. 成功/`[LIMIT]`/`reject` 时 `clearForce(id)`,`removeDerived(id)` 同时失效 HD 与视频缓存。
- 模块加载时 `sharp.cache(false)`、`sharp.concurrency(SHARP_CONCURRENCY)`;`hintLocalCopy/localHintFor` 让同一次请求复用已下载副本。
- `rejectMedia(id, reason)`:超限直接以 `[LIMIT]` 失败,由 `corrupt.ts` 排除,绝不当损坏文件清理。

### 3.5 元数据:`probe.ts` / `headers.ts` / `metadata.ts` / `ai.ts` / `png.ts` / `webpmeta.ts`

- `probe.ts`:`probeMedia(id)` 解码前轻量探测(类别 + 内存估算 + `reject`),**只读文件头、绝不解码、绝不为探测下载 WebDAV 文件**(无本地副本的 WebDAV 按 `size+mime` 低置信度估算);JPEG/PNG/经典 TIFF 走 `headers.ts` 精确探测,其余常规图片 256KB 交 `sharp().metadata()`,BMP 读 26B 头,HEIC 扫 `ispe`。
- `headers.ts`(纯函数):`jpegInfo/pngInfo/tiffInfo/rasterInfo` 返回宽高、位深、分量、渐进/隔行位与 **`streamSafe`**(基线 JPEG SOF0/1 8 位 1/3 分量;非隔行 PNG;TIFF 条带/瓦片 ≤32MB 且非 CMYK、8/16 位);判不准一律 `false`。
- `metadata.ts`:exifr 提取 EXIF/XMP/IPTC/ICC,读取上限 `EXIF_READ_BYTES`(1MB)逐级放大到 8MB/64MB;PNG 文本块、WebP EXIF 块;`pgs_media.meta` 结构 = `{summary:{camera,lens,exposure,size,dates,authoring,gps,...}, ai, video, text, raw}`;字段中文标签在 `src/lib/meta-labels.ts`。
- `ai.ts`:识别 Stable Diffusion / NovelAI / ComfyUI / InvokeAI 生成参数(text 块与 PNG/WebP 隐写);`png.ts#readStealthInfo` 提取隐写,像素上限 16,000,000。
- `webpmeta.ts`:纯 WebP 元数据块解析(供 `webp.ts` 与 `probe` 共用,不依赖 sharp)。

### 3.6 `src/server/media/service.ts`

- `listMedia(o)`:可见性(`visibleIds`)+ 相册范围(`resolveAlbum` / `scopeIds`)+ 搜索(`search_text` LIKE,显式 `ESCAPE '\'`,SQLite/PG 行为一致;ID 直查:12 位精确、≥6 位片段)+ 时间范围 + `kind` + 游标分页(`sort_at,id` 或 `size,id`,编码游标);`limit` 1~200;`withTotal` 额外 count;`order/sort/by`;`includeFailed` 需 `media.edit`(否则静默忽略);`_unsorted` 需 `browse.private`。
- `getVisible(id, user)`:不存在/`missing_at`/不可见 → 404(统一不泄露存在性);`canSee(albumId, user)`:`browse.private` 直接真,否则只认 `visibleIds(null)` 的公开集合,**未归类(albumId=null)对游客永远不可见**。
- `mediaDetail(id, user, req)`:游客裁剪元数据(`GUEST_META=basic` 去 GPS/序列号/作者邮箱/raw,`none` 不返回);`storageKey/hash` 仅 `album.mount` 持有者可见;`error` 仅登录用户可见;备注(`note`)是公开属性——能看到文件就能读。
- `updateMedia(id, patch, user)`:备注 ≤4000、重命名走 `renameMediaFile`、移动走 `relocate*` + 目标相册可见/非只读校验、`compatRetentionDays` 走 `parseRetentionDays`(null=默认、0=永久、1~3650);**先动文件成功后才写库**。
- `batchAction(body, user)`:`scope` 模式(前端"全选")由后端按同一套筛选解析成 id(上限 50000,分块 1000 执行);`ids` 模式 1~2000,先 `filterVisibleIds`(看不见静默忽略);`delete` 需 `media.delete`,`purge:true` 还需 `media.purge`(在**过滤后非空**时才校验,空集合直接返回 `{affected:0,purge:true}`);`move` 目标相册可见、非只读、WebDAV 不可移动;`reprocess` 走 `markForce`;`count/ids` 只读。
- `visibleMediaByIds(user, ids)`:保持传入顺序,只返回图片(`kind:"image"`),供找相似;`filterVisibleIds(ids, user)` 只做可见性过滤。
- `reprocessFailed()`:先读失败原因再清空;`[LIMIT]`/`[INTERRUPTED]` 标记强制重试并排队尾,返回 `{total, limited, interrupted}`。
- `baseUrl(req)`:优先 `PUBLIC_BASE_URL`;否则用请求头拼,但必须过 `ALLOWED_HOSTS` 白名单,伪造 Host 时回落到请求自身 host(防链接投毒 / 水印缓存被刷爆);`hostTrusted(req)` 决定能否把 host 作为缓存键。
- `mediaDays(user, month, tz, by)`:按站点时区把"日历日"换算成 UTC 区间,单条 SQL 聚合每天计数;`mediaTimeline` 按月聚合(5s `keyedAsyncCache`,按可见集合分桶)。

- `resolveScopeIds` 走 `listMedia({idsOnly})`:与列表同一套 where,一次 SQL 取 id(上限 20000)。
- `total` 经 `async-cache.ts#totalCache` 缓存 10s,`invalidateMediaCaches` 清空。
- `mediaDays` 的每天一列**必须起别名**:SQLite 代理按列名取值,同名表达式会被合并。

### 3.7 `src/server/media/upload.ts` / `chunks.ts`

- `parseUpload(req, maxBytes?)`:busboy 流式 multipart,边收边写临时文件并算 SHA-256;文件字段名任意、可多文件;表单单字段进 `fields`(与 query 合并供 `album/dir/storage/...` 使用);受 `MAX_UPLOAD_MB` 与磁盘剩余约束。
- `chunks.ts`(大文件分片):
  - `initChunked({owner, filename, size, mime})`:校验单文件上限、剩余磁盘、全局会话 ≤200 且**单用户 ≤8**;`init` 内部串行化,防并发穿过配额;建 `DATA_DIR/tmp/chunks-<24hex>/meta.json`,返回 `{uploadId, chunkSize, total}`,分片大小 = `UPLOAD_CHUNK_MB`;
  - `saveChunk`:原始二进制流式写 `.w-*`,长度必须严格等于应有大小才原子改名为 `p<6位序号>`;同序号重传幂等;可乱序;
  - `chunkStatus`:已收序号(断点续传);`assembleChunks`:缺片 409 `chunks_missing`,按序拼接 + SHA-256,边拼边删分片,产出 `UploadedTmp` 交给 `ingestOne`(与普通上传共用去重/入库/派生);
  - `abortChunked`;会话只属于创建者(他人访问 404);`cleanTmp` 每小时清 6h 无活动的 `chunks-*`,会话另有创建后 24h 硬上限。

### 3.8 `src/server/media/limits.ts` / `estimate.ts`

- `pixelCapMp(streamSafe, force)`:自动 = 流式安全 `max(MEDIA_MAX_INPUT_MP, MEDIA_MAX_STREAM_MP)` / 其余 `MEDIA_MAX_INPUT_MP`;`force`(手动重新处理)= 流式安全 20000 / 其余 5000。
- `hardLimitMB(force)`:自动 = `MEDIA_MAX_EST_MB`(0=关闭);`force` = `max(MEDIA_MAX_EST_MB, physicalCeilingMB())`,`physicalCeilingMB()` = 容器内存 ×90% − 进程基础占用。
- `markForce/isForced/clearForce`:手动重试标记,**只存内存、6h TTL**(重启恢复保守策略)。
- `estimateMemory(meta, stage)`:按"格式布局 × 百万像素 × 位深"估工作集,低置信度 ×1.5;`streamSafe` 且单帧流式时改用 `LARGE_STREAM_COEFS`(derive 210MB + 0.25MB/MP;hd-miss 330MB + 0.25MB/MP)取较小者——**小图估算不变,只有大图受益**。
- `limitMessage/pixelLimitMessage` 生成 `[LIMIT]` 文案;`NON_CORRUPT_ERROR_PREFIXES = ["[LIMIT]","[INTERRUPTED]"]`。

### 3.9 `src/server/media/compat.ts` / `faststart.ts` / `playback.ts` / `frame.ts`

- `faststart.ts`:MP4/M4V/MOV 播放前确保 `moov` 在 `mdat` 之前;已合规标记 `native`;非标容器 ≤128MB 优先 ffmpeg 重封装、>128MB 只做 moov 原地规范化(`moovpatch`),`moov >32MB` 不处理;缓存 `cache/video/<id前2位>/<id>.<ver12>.faststart.mp4`,容量 ≤4GB(或 2×`HD_CACHE_MAX_MB`),同步预热阈值 256MB,等待窗口 10s;响应头 `x-pgs-faststart: hit|miss|coalesced|native|fallback`。
- `compat.ts`:浏览器无法直接解码的容器/编码(MKV、HEVC 10-bit、DivX、AC-3 等)按 `lib/playback-plan.ts#planPlayback` 的 `remux`(无损转封装)或 `h264`(转码)生成缓存;`compatStatus(row, stat, variant, prepare, onStart?)` **永不阻塞**,返回 `idle|queued|running|ready|failed|disabled` + 进度;`prepare=1` 才真正启动任务,`onStart` 用于限流;参数 H.264 `veryfast` CRF23 High yuv420p、最高 1080p、AAC 160k;排队/运行 ≤32;无进度 180s 强杀、单任务 ≤6h;失败退避 5s×2ⁿ(≤60s);`invalidateCompat(id)` 在删除/替换/重处理时终止任务并清缓存。
- `playback.ts`:stream 请求的观测状态(总请求数、媒体元素请求数、缺 Range 次数),仅指标不影响响应。
- `frame.ts`:视频截图,`ffmpeg -ss <t> -i 原视频 -map 0:v:0 -frames:v 1 -c:v png`,不缩放、帧精确;并发闸 ≤2;暂存 `tmp/frame-<token>.png`;`saveFrame` 算 SHA-256 后走 `resolveTarget + ingestOne(duplicate:"keep")`;`cancelFrame` 杀进程并删残留(带取消墓碑);每人 6 张/全局 40 张/全局 1GB,未保存 30 分钟清除;token 由前端生成(`[a-z0-9]{16,40}`)、任务只属于创建者。

### 3.10 `src/server/media/corrupt.ts`

- `noteUploadActivity()` 每次入库(含失败)调用,重置自动清理倒计时;
- `[LIMIT]` / `[INTERRUPTED]` 开头的错误**绝不算损坏**,`corruptSummary`、无 ids 的 `purgeCorrupt`、定时 `sweep` 均排除;
- `purgeCorrupt(ids?, {physical})`:仅 `local` 且调用者具备 `media.purge`(自动清理恒为 true)才连源文件删;WebDAV/ext/无 purge 权限一律只删登记并写黑名单(否则源文件还在,下次扫描重新入库再失败,形成循环);
- `startCorruptSweeper()` 每 10 分钟,距上次上传 ≥ `CORRUPT_AUTO_PURGE_HOURS` 才自动清(0 关闭)。

### 3.11 `src/server/media/fetch-url.ts` / `ip-guard.ts` / `sniff.ts`

- `downloadToTmp(url, {signal, onProgress})`:
  - 逐跳解析并**固定公网 IP**(`ip-guard.ts` 拒绝私网/环回/链路本地/保留地址,含解析后的 IP 校验,防 DNS rebinding);最多 5 次重定向;
  - 连接+响应头超时 120s、正文空闲 30s、总时长 30 分钟;下载中每 64MB 复查剩余磁盘;
  - 浏览器 UA + 同源 Referer;被 `400/401/403/405/416/418/429` 拒绝时换 `Range: bytes=0-` 重试同一跳;
  - 类型判定:文件名(Content-Disposition → URL 末段 → 查询参数里的 `filename/name`)→ Content-Type 只在**明确非媒体**(`text/*`、json/xml/pdf/zip/m3u8、`font/*`)时拒绝 → 下载中凑满 512 字节 `sniff.ts` 嗅探魔数;无扩展名/种类冲突以魔数为准,ISO-BMFF 家族(mp4/mov/m4v/3gp)文件头近似时信任远端 Content-Type。
- `downloadArchive(url)`:与上面共用 SSRF 防护,额外校验 ZIP 魔数、声明大小 ≤ `ARCHIVE_MAX_MB`、剩余磁盘。
- `ip-guard.ts` 同时被 WebDAV 与直链下载使用:**只允许 http/https,且解析结果必须是公网地址**;测试环境需要访问内网时须显式放开(见 `scripts/test-*.mjs`)。

### 3.12 格式解码器

- `gif.ts#probeGifFile` / `apng.ts#probeApngFile` / `apng.ts#renderApngFrames`:纯 JS 解析块与帧延迟(≤10ms 规整为 100ms,与浏览器一致),供 HD 多帧渲染与内存估算使用;APNG 因 libvips 只读首帧,自行合成每帧完整画面。
- `webp.ts`:静态/动态 WebP 判定(`pages`)、`parseWebpBuffer`、`salvageWebpFirstFrame`(损坏动图抢救首帧)。
- `bmp.ts`:BI_RGB 1/4/8/16/24/32 位与 BI_BITFIELDS 16/32 位解码为 RGBA;不支持 RLE。
- `png.ts`:PNG 文本块与隐写信息提取。
- `mp4.ts` / `moovpatch.ts`:`moov` 定位、开放式 Range 窗口(起播 `max(4MiB, moovEnd+512KiB)`,未知 16MiB)、`moov` 原地规范化(零拷贝重写 chunk offset)。
- `webpmeta.ts`:WebP 元数据块解析。

---

## 4. 文件输出与高清预览

### 4.1 `src/server/files.ts`(serveMedia)

`serveMedia(req, id, variant, user)`,`variant ∈ thumb | preview | file | stream`。**授权矩阵是原文件保护的核心**:

| 请求 | 游客 / 无 original | 具备 `original` | 说明 |
|---|---|---|---|
| `thumb` / `preview` | 允许(看得到该文件即可) | 允许 | 派生图带 `ETag`/`Last-Modified`;游客 `Cache-Control: public`,登录态 `private`;未生成时返回占位 SVG(`x-pgs-state: processing`,不缓存) |
| `file` | 必须带有效下载密钥(`?key=`),否则 403 `invalid_key` | 允许 | **始终返回未经修改的原始字节**;`/f/:id?key=` 与 `/media/:id/file` 同一实现 |
| `stream` | 与 `file` 同 | 允许 | MP4 家族自动经 faststart 解析/生成;响应头 `x-pgs-faststart` |

- 密钥校验 `verifyKey(key, countUse=true, row.id)`;**单文件密钥只能取它绑定的那个文件**,拿它取其它文件 403;无效密钥按 IP 限流(`KEY_RATE_PER_MIN`)。
- 只读挂载与 WebDAV 的"缺行/已删除"一律 403(而非 404),避免用状态码枚举文件是否曾经存在。
- Range:支持 `bytes=start-end`、`bytes=start-`、`bytes=-suffix` → 206;非法/越界 416 + `Content-Range: bytes */<size>`;`If-None-Match` → 304、`If-Range` 匹配才 206;`Accept-Ranges: bytes`、`X-Accel-Buffering: no`;`stream` 缓存 `private, max-age=3600, no-transform`,原文件 `private, no-store, no-transform`。
- 流式输出支持背压,客户端断开(`AbortSignal`/`cancel`)立即 destroy 底层句柄或 S3/WebDAV 流。
- **安全特例**:`router.ts` 允许 `GET /media/:id/file?key=…` 绕过入口门禁;密钥无效时这里直接 403,**绝不回落成预览图**。

`opts.shareDownload`:分享接口已校验分享级密钥,此时忽略 `?key=`、允许返回原文件。缩略图占位带弱 ETag。

### 4.2 `src/server/hd/service.ts`

- 宽度档位 `hdWidths()` = `[1280,1600,1920,2560,3840]` 中小于 `HD_WIDTH` 的项 + `HD_WIDTH`;`snapWidth(raw)` 吸附到不小于请求值的最小档。
- 令牌 `{m:mediaId, s:"hd", u:userId|null, w:width, exp}`,TTL `HD_TOKEN_TTL_SEC`(默认 90s);`checkHdToken` 校验 scope/媒体/用户绑定——**HD 令牌不能当播放令牌**,反之亦然。
- `serveHd` 三路预算(全部经 `Scheduler.withHd`,超时/繁忙 503 `hd_busy`):
  1. 验令牌(失败 `hdStrike`)→ `guardHd` → `loadVisibleImage`(列投影,不下大字段,查 `missing_at` 与相册可见性)→ `versionOf`(原文件不存在则失效缓存 + 404);
  2. **游客水印成品磁盘缓存命中**(水印开启、未登录、域名可信时,key = `id+ver+width+wm 指纹`),零解码直接返回;
  3. 未命中时按 `hit` / `coalesced` / `miss` 申请预算:`hit` 只申请水印阶段预算;`coalesced` 等同图同尺寸在途请求,先等基图再只申请水印预算;`miss` 申请"解码+水印"总预算,产出基图后 `adjust(wmEst)` 立即释放解码差额。
- 响应头:`x-pgs-cache: hit|miss|coalesced`、`x-pgs-wm-cache: hit|miss|off|skip-user|untrusted-host`、`x-pgs-wm`、`x-pgs-hd-width`、`x-pgs-animated: 0|1|degraded`;一律 `private, no-store`。
- 动图(WebP/GIF/APNG)按**文件内容**判定并保留帧;超出动画安全边界(帧 >300、多帧总像素 > `HD_MAX_INPUT_MP`、估算内存 > `MEDIA_MAX_EST_MB`、编码失败)安全降级为带水印首帧静态图,且不污染正常缓存。
- `hdBaseForRef(id)`:生图参考图用的**无水印**基图(长边 ≤2048),取不到退回 preview,**绝不使用原文件字节**。

### 4.3 `src/server/hd/cache.ts` / `watermark.ts` / `guard.ts`

- `cache.ts`:基图与游客水印成品同目录(`cache/hd/<id前2位>/`),共享 `HD_CACHE_MAX_MB` 容量、`HD_CACHE_TTL_DAYS` 与代数 `gen`;`invalidateHd(id)` 同时清两类;首访重扫目录重建索引;游客成品条目上限 5000。
- `watermark.ts`:`buildLayer` 把旋转文字瓦片直接合成到 `W×H` 画布一次编码;极小图先在大画布合成再 `extract` 裁回(避免瓦片大于底图);`layerFor` 缓存 ≤24 个(FIFO);登录用户奇数行叠加 `U-XXXXXX`(`userMarkCode`)。
- `guard.ts`:1 分钟滑动窗口限流(IP/用户/媒体/令牌四个维度)+ 批量访问检测(`HD_SCAN_DISTINCT`/`WINDOW`/`BLOCK`)+ 封禁 + 最近 300 条安全事件内存 + `logs/security.log`(JSON Lines,5MB 轮转);计数主体"已登录按账户、游客按 IP"。

### 4.4 `src/server/hd/original.ts` / `origcache.ts`(原图原画,仅 admin)

- `requireOriginalView(user)`:唯一权限入口(`can(user,"original.view")`,该 perm `adminOnly`,矩阵不可授予);`originalInfo/serveOriginalTile/serveOriginalFile` **每个请求**都先判称号再 `loadVisibleImage`——下载密钥与 `original` 权限都不能绕过。
- 大图切片:`sharp.tile({layout:"dz"})` 生成 DeepZoom 512px 金字塔到 `cache/orig/<id前2位>/<id>.<ver12>/`,串行 `limiter(1,"orig")` + `withHd` 内存准入 + `hardLimitMB(true)`;direct 阈值 ≤16MP 且 ≤48MB(多帧动图一律 direct)。
- 缓存:≤8GB、3 天未访问过期、遗留 `.tmp-*` 30 分钟清、失败任务保留 10 分钟;`info.json` 内存副本;LRU 触碰节流。
- `serveOriginalFile` 返回的是**经 sharp 旋转/重编码的 PNG**(供查看器显示),不是原始字节;真正下载原文件走 `files.ts` 的 `file`。

---

## 5. 存储

### 5.1 `src/server/storage/index.ts`

- `StorageCode = "local" | "webdav" | "ext"`;`driverFor(code)` → `{put, open(range), stat, remove, localPath}`;`materialize(code,key)` 返回可读本地路径(WebDAV 下载到 tmp,调用方 `cleanup()`);`moveFile` 处理跨设备 rename;`isStorageCode`。
- `local`:key 解析后**必须仍在 `DATA_DIR` 内**(防穿越);`ext`:绝对路径;`webdav`:key = `<连接id>/<相对路径>`。
- `put` 语义:WebDAV 不删除源临时文件(便于复用本地副本生成派生图);写前逐级 `MKCOL`。

### 5.2 `src/server/storage/webdav.ts`

- Node 内置 `fetch` 实现 PROPFIND/GET/PUT/MKCOL/DELETE/MOVE;`davFetch` 统一超时与错误映射;`credsAllowed(url,start)`:**Basic 凭据只在同源或 http→https 同主机升级时携带**,https→http 降级与换端口一律不带(防 MITM/别的服务截获口令)。
- `browseDav`(挂载对话框)、`registerMount`(连接登记,密码加密存)、`listMounts`(不含密码)、`setMountOpts`(派生图存本地/远端 + 可选迁移)、`quotaOf`(容量拆分)。
- `scanDavOne`:`PROPFIND Depth:1` 递归同步,新增入队、`(size,mtime)` 变化重处理、消失先软删除 7 天宽限、子目录映射子相册、远端目录消失清理子相册;只读 WebDAV 相册拒绝上传/建子相册/物理删除;可写相册下建子相册会同步 `MKCOL`。
- 删除黑名单对 webdav key 同样生效。

### 5.3 `src/server/storage/derived-remote.ts`

`migrateDerivedToRemote(mountId, derivedPath)`:把已有本地缩略图/预览图后台迁到 WebDAV,迁移期间新旧都能读;`PATCH /webdav/mounts/:id {migrate:true}` 触发。

---

## 6. 压缩包 / 打包 / 后台任务

### 6.1 `src/server/archive/session.ts` + `extract.ts`

- `initArchive(user, {filename(.zip), size, lastModified, album, storage, autoSub, duplicate, keepName})`:
  - 只接受 `.zip`(支持 ZIP64 与加密 ZIP);`size` 受 `ARCHIVE_MAX_MB` 与剩余磁盘约束;
  - 指纹 = `sha256(用户 + 文件名 + 大小 + 修改时间)`,24h 内命中未完成上传 → 返回 `received[]` 续传;否则建 `DATA_DIR/jobs/<jobId>/`(`data.part` 稀疏预分配 + `ok/<序号>` 标记);
  - 单用户未完成 ≤4、全站 ≤40;分片大小 = `UPLOAD_CHUNK_MB`(0 时 50MB)。
- `saveArchiveChunk`:按偏移流式写入并严格校验长度,可并行/乱序/幂等;`completeArchive` 校验齐全后 rename 为 `archive.zip`、加密存密码、转 `queued`。
- `runExtract`(泳道 `extract`,一次一个):
  - zip.js 读中央目录,文件名按 UTF-8 标志 / 合法 UTF-8 / GB18030 解码;过滤目录、`__MACOSX`、点号开头、`Thumbs.db`、不支持类型、空文件(计入 `skipped`);
  - 加密包先 `checkPasswordOnly`;逐条流式解到 `tmp/ex-*` 边写边算 SHA-256 → `ingestOne`(**同名不同内容自动改名不覆盖;仅哈希相同才跳过**;`duplicate=keep` 时不跳过);
  - `autoSub=true` 时压缩包内文件夹逐层映射为同名子相册(受管 `createManaged` 同名复用;挂载相册用 `resolveTarget({dir})` 建服务器目录 + 挂载子相册),最多 2000 个含文件目录;`false` 时全放当前相册;
  - 全成功 → 删包 + 横幅 success;有失败 → 保留压缩包 24h(`retryExtract` 可重试,重试按哈希跳过已入库项)+ 横幅 error。

### 6.2 `src/server/archive/pack.ts` + `zipwrite.ts` + 下载直链

- `planPack`:按相册树展开,**只含调用者可见的相册与文件**;`includeSub=false` 仅本相册;子相册默认只递归 `visibility=public`(与 `shares.ts#sharedAlbumIds` 同口径),`includePrivate=true` 才含调用者可见的私有子相册;zip 内路径用相册显示名(同级重名加 `(2)`,非法字符换 `_`),不出现服务器目录/ID。
- `createPack`:
  - **额外要求 `original` 权限**(打包读的是原文件字节,否则 `share` 权限等于绕过原文件保护);
  - 同一用户同时打包 ≤5;校验磁盘(体积 + `MIN_FREE_DISK_MB`,不足 507 `insufficient_storage`);
  - 过期 `expireHours` 默认 24,null=永久,最长 87600 小时;令牌 24 字节随机;密码 WinZip AES-256,加密存 `params.pw`,DTO 只给 `hasPassword`;
  - 泳道 `pack` 串行;`zipwrite.ts` **只打包不压缩**(stored),1MB 缓冲、`zlib.crc32` 单遍写后回填(不用 data descriptor),自动 Zip64。
- `setShareExpiry` 从现在起重新计时;过期 `expireShare` 删文件、令牌置空、状态 `expired`、`cleared_at` 记录,记录保留供设置页查看。
- 下载直链 `src/app/s/[token]/[[...name]]/route.ts`:免登录、HEAD/单段 Range、`attachment`;无效令牌按 IP 限流(`KEY_RATE_PER_MIN`);到期链接惰性清除;单 token 同时 ≤6 条流(超出 429);仅 `start=0` 计入下载次数。

### 6.3 `src/server/archive/fetch.ts` + `zipfetch.ts`(直链后台下载)

- `createFetchJob(user, {urls|url, album?, dir?, storage?, duplicate?, keepName?, note?, background?})`:
  - `FETCH_MAX_URLS` 条/任务;先 `resolveTarget` 提前校验目标(不可见/只读/存储不可用立即失败);
  - 同一用户进行中 ≤ `FETCH_USER_ACTIVE_MAX`;任务 `kind=fetch` 落库,泳道 `fetch` 串行,逐条 `downloadToTmp` → `ingestOne`;
  - 每完成一个文件静默刷新前端相册;**任务完成/失败都会写一条全局横幅**(目前没有关闭参数,`background` 字段未生效;批量脚本需要自行聚合)。
- `createZipFetchJob(user, {url, password?, album, storage, autoSub, duplicate, keepName})`:校验后登记 `kind=extract, status=downloading`(`params.source="url"`),`downloadArchive` 校验 ZIP 魔数/大小/磁盘 → `jobs/<id>/data.part` → 改名 `archive.zip` → `queued` → `scheduleExtract`;下载失败清理目录、任务 `failed`(`clearedAt` 立即写入,不可重试,需重新提交);每人下载中 ≤3、全站 ≤10。

`batchId` 写进任务参数,用作横幅 `dedupe_key` 与托盘折叠(`lib/jobs.ts#groupBatches`)。`archive/import.ts`:`kind=import`,与 fetch 共用串行泳道,重启时强制 `duplicate=skip` 重跑。

### 6.4 `src/server/archive/jobs.ts` + `maintenance.ts`

- `jobs.ts`:任务 DTO(`jobDto`)、`paramsOf/patchParams`、`mayTouch(row,user)`(本人或 admin)、实时进度 `live`(2 秒节流落库)、中止句柄 `aborts`、串行泳道 `lanes`、`listBanners/ackBanner`(需点击确认的全局横幅)、`patchJob`。
- `maintenance.ts`:
  - 启动 `recoverJobs`:queued/running 的解压(压缩包仍在)与打包重新入队;
  - 每分钟 `sweepJobs`:24h 未续传的上传残留 → 删;过期分享 → `expireShare`;保留满 24h 的失败压缩包 → 删;孤儿目录/文件(>1h 无记录)→ 删;陈旧记录与已确认横幅(30 天)→ 清。

---

## 7. 生图 / Prompt / 找相似

### 7.1 `src/server/imagegen/*`

- `config.ts`:多配置 profiles(≤20),`normalizeBaseUrl()` 只接受 http/https、无路径补 `/v1`;`publicConfig()` 只回 `hasKey/keyHint`;`saveProfile/deleteProfile/saveConfig`;**更换服务器 origin 且未重填 Key 时清除旧 Key**;允许内网地址(需 `imagegen` 权限,默认仅 admin)。
- `client.ts`:无参考图 `POST {base}/images/generations`(JSON);有参考图 `POST {base}/images/edits`(multipart,多图字段 `image[]`);结果支持 `b64_json` 与 `url`(跨源 url 走 SSRF 防护的 `downloadToTmp`);**不跟随重定向**。
- `tasks.ts`:
  - 按账户隔离;任务列表落盘 `DATA_DIR/imagegen/tasks.json`,重启恢复、未完成标"已中断"可重试;全局同时请求 ≤8、单任务并发 1~8、批次 ≤200;
  - 参考图:相册图取 `hdBaseForRef`(**无水印**,长边 ≤2048,不用原文件);上传图经 `fit.ts#fitRef` 存为 `<id>.img` + `<id>.thumb.webp`(旧版 `<id>.png` 仍可读);发送前按当前账户 `refMaxMB` 与「64MB ÷ 张数」再校验一次(相册图同样适用);`sweepRefs` 只按「是否被任务记录引用」判断:被引用的一律保留,记录删除 / 淘汰时立即清,从未引用的 6 小时后清;`createTask` 用 `state.pins` 防止创建途中被清;
  - `n` = 每次请求出几张,`perRound` = 每次带几张参考图;相册抽图洗牌发牌;仅 429 自动退避;`targetCount` 累计张数+在途达到即停(末批 n 自动收缩);`fallbackIds` 主配置 401/402/403 或额度类错误时本次运行内顺序切换;实际使用的"配置·模型"记 `item.via`;
  - 结果 `ingestOne` 入库(默认未归类),文件名 `模型名_YYYYMMDDHHmmss_6位随机.扩展名`;
  - 历史**按账户分别计数**:普通任务保留 1+5 条;批量任务只在内存、最多 5 条(`prune` 淘汰时连带清参考图);`DELETE /imagegen/tasks/:id?files=1` 可同时删本地文件(需 `media.purge`)。

### 7.2 `src/server/prompts/*`

- **文件即数据源、不入库**:`DATA_DIR/prompts/<用户id>/<12位hex>.md`,front matter(`id/title/tags/parent/created/updated`,值 JSON 编码)+ 原样正文;写入临时文件 + rename;同账户写操作与导出经 `withPromptLock` 串行。
- 账户隔离:路径只由 `ctx.user.id` 与校验过的 ID 拼出;删账户时整目录清。
- 分支 `parent` 指向原条目;读取时断开指向不存在记录或成环的引用;删除默认分支上移一层,`?branches=all` 连同删除。
- 导出复用 `archive/zipwrite.ts`(每棵树一个文件夹 + 根 `prompts.xml`);导入 `.zip`(XML 优先,未被 XML 引用的 `.md` 也导入)或单 `.md`;`overwrite` 整库替换(先写后删),`merge` 不改已有正文,同 ID 内容冲突另存为分支,重复导入幂等。
- 上限:文件 20MB、单条 512KB、解压总量 64MB、每账户 2000 条、正文 32000 字、标签 20×30 字。

### 7.3 `src/server/similar/index.ts`

- 唤醒与长睡眠:索引器按 id 游标分批,一轮扫完才睡 5 分钟;`wake()` 会置 `pending`,轮内收到过唤醒则 3 秒后从头再扫一轮,避免 id 落在游标之前的新图最长 5 分钟才建指纹。

- 算法(`src/lib/phash.ts`):thumb → 32×32 灰度 → DCT → zigzag 去直流 → **每 64 个系数一块、各块用本块中位数二值化**,因此 64/128/256 位可按公共前缀互相比较,位数随规模变化无需迁移。
- 位数 `pickBlocks`:≤15 万张 256 位;≤100 万 128 位;更大 64 位;内存 <384MB 强制 64 位、<768MB 最多 128 位;阈值 `maxRatio`:0.22/0.24/0.26。
- 后台索引器:只读 thumb(不碰原文件),游标 `afterId` 轮询"ready 且无指纹"的图片;**AIMD 自适应批量**(4~48,定时器拖慢 >250ms 减半);队列忙/压力 elevated 每批 ≤4 且间隔 5~10s;high/critical 暂停 30s 并释放索引;无法解码写 `bits=0` 不再重试;扫完睡 5 分钟清孤儿行。
- `rankSimilar(id)` 三档:`memory`(每图 24 字节,预算 = 内存上限 3% 夹在 8~96MB;64 位前缀距离 ≤22 粗筛、每桶 ≤400,再完整哈希精排)、`stream`(放不进预算/压力高时按主键每页 4000 流式比较,2.5s/1.2s 预算,超时 `partial=true`)、`busy`(critical 直接提示);排名缓存 90s、≤40 条,**可见性过滤每次重做**;结果 ≤200。
- 接口 `GET /media/:id/similar`:先 `getVisible` 校验基准图,再用 `visibleMediaByIds` 对整份排名过滤后分页;游客返回的 `state.indexed/total` 置 0(不暴露实例规模);每用户/IP 每分钟 60 次。

`rankHash` 为库内查询与 `rankUploaded`(临时图)共用;`findDuplicates` 前缀粗筛 ≤4 位、完整距离比 ≤4% 并查集分组;`rebuildSimilarIndex` 清索引并删除 `bits=0` 记录。

---

- **相册对比** `similar/compare.ts`:`hashes()` 就地补指纹 → 64 位前缀粗筛 → 完整哈希 → `pixelDiff`(64×64 RGB、8×8 分块)区分差分;A 侧结论只看直接匹配、不沿分组传递,避免「差分链」误删。报告文件名含用户 id 哈希,他人读不到。

### 7.4 设备识别:`src/server/devices.ts`

- `identifyDevice`:只有本站登记过的 Cookie 值才会沿用(防客户端自选令牌);必须在更新 `last_login_at` **之前**调用(首次登录不告警靠它判断)。
- 老会话(`device_id` 为空)在 Cookie 方式访问 `/auth/me` 时静默绑定,`created_at` 沿用会话创建时间,升级后不误报。
- 可见性:`observerSince(会话)` = 所绑设备首次出现时间;告警 `dedupeKey=sec:<定宽毫秒>:<设备>`,SQL 用字符串比较过滤(`archive/jobs.ts#bannerWhere / ackAllBanners`),PG 与 SQLite 一致。
- 踩坑:任何新增「让令牌失效」的路径要想清楚是否需要 `forgetNewerDevices` / `forgetAllDevices`,且须在删会话**之前**调用。
- 局限:清 Cookie / 无痕窗口 = 新设备;账户没有任何更早的可信会话时告警无人可见(设备列表里仍能看到)。Basic 只按去版本号的 UA 区分,伪装成已有脚本的 UA 不会告警。

## 8. 密钥 / 黑名单 / 通知 / 收藏

### 8.1 `src/server/keys.ts`

- 全局密钥:`createKey({key?, label?, expires:"never"|"24h"|"custom", ttlHours?, createdBy})`,数据库只存 `sha256` 与 `hint`(前 2 位),**明文只在创建响应出现一次**;同值重复提交 = 更新标签与有效期。
- 单文件密钥:`createFileKey({mediaId,...})`,随机生成、永不覆盖已有密钥、**明文入库**(`plain_key`)、每文件 ≤50 条、管理员可随时回看明文。
- 互斥:`key_hash` 全表唯一;全局密钥不能与有效期内的单文件密钥同值(自定义 → 409;随机撞上 → 重生成);过期单文件密钥先清除。
- `verifyKey(key, countUse, mediaId?)`:过期惰性删除;全局密钥对任何文件有效,单文件密钥只对绑定文件有效,不传 `mediaId` 只认全局;`countUse` 时累计 `use_count/last_used_at`。
- `deleteKeysForMedia/purgeExpiredKeys`(每小时,顺带清不存在文件的遗留密钥)、`listKeys`(含 `scope: global|file`、`filename`)、`deleteKeyById/ByValue`。

`rotateKey`:新建一把(继承标签),旧行写 `rotated_at` 并把 `expires_at` 收紧到 `now+keepHours`,过期后走既有清理。

### 8.2 `src/server/blocklist.ts`

- `blockedExtKeys()`:黑名单 `storage=ext` 绝对路径集合(5s 缓存,`invalidateBlocklist()`);`addToBlocklist(rows,user)`;`listBlocklist()` 带出相册名与文件夹摘要。
- **文件夹条目**(`kind="folder"`,无需改表):`storage_key` = 文件夹绝对路径,`meta.folder` 存原相册信息;`unblock` 走 `unblockFolder`(目录仍在且被挂载覆盖 → 删条目与内部残留 → 用原代码/原父相册重建挂载相册 → 后台 `scanAlbum`);`purgeBlocked` 递归删整个文件夹(要求可写挂载,拒绝删挂载根)。
- `unblock(id)`:源文件仍存在 → 重新插 `pgs_media`(`pending`,沿用相册/备注/元数据)→ 删黑名单行 → `enqueue`;源文件缺失抛 `source_missing`,同路径已存在 409。
- `pruneMissingBlocked({force})`:自动清理"源文件已不存在"的记录;启动 60s 后一次、之后每 10 分钟;定时模式需连续 2 次确认;只认 `ENOENT/ENOTDIR`;挂载根不可访问或为空目录时整棵跳过;webdav 不检测。`POST /blocklist/prune` 一次即删。
- 刻意不 import `albums.ts`(避免 `albums → blocklist` 循环依赖);唯一约束冲突统一用 `isUniqueViolation()`。

### 8.3 `src/server/notices.ts`

站点通知:管理者及以上发布,所有登录用户可读(游客返回空列表);已读按 `(user, notice)` 记录;`unreadCount` 用 `NOT EXISTS` 判定(而非"总数 − 已读",避免孤儿已读行抵消);置顶优先、其后按时间倒序,最多 300 条;发布者自己视为已读。

### 8.4 `src/server/favorites.ts`

收藏只记录"用户 → 媒体(→ 分类)"的指向,不复制/移动源文件;分类按用户隔离;`listFavoriteMedia` 与图库同口径按可见性过滤(私有相册被收回后,收藏里的文件自动不可见);删分类时不在其它分类里的收藏退回"未分类";删媒体/删用户时同步清理。

---

## 9. API 层逐文件

### 9.1 注册与处理顺序

- `src/server/api/index.ts` 只做 `import "./xxx"`,`route()` 在模块加载时注册;`dispatch` 由 `src/app/api/v1/[[...path]]/route.ts` 调用,`/api/health` 是独立的最小健康检查。
- 中间件顺序(鉴权 → 门禁 → 权限 → NUL 校验)在 `router.ts`,**API 文件里不要重复实现**,只做参数解析与对象级授权(例如"这个相册你看不看得见")。
- 每个 API 文件顶部注释列出该文件全部路由与所需权限,改路由必须同步注释与 `project.md` §8 / `docs/api.md`。

### 9.2 `auth.ts` / `albums.ts` / `media.ts` / `hd.ts`

- `api/auth.ts`:登录/登出/退出所有设备/`me`/改密码/`site`/品牌图标(默认图标定义在 `server/default-icon.ts`)/站点设置读写。`me` 不回传 `tokenVersion`;`features.uploadChunkMb` 供 CLI/前端决定是否分片。
- **默认站点图标**(`server/default-icon.ts`):由原画 PNG 程序化生成(按背景 / 黑墨 / 紫墨做颜色解混 → 滤除纸纹与孤立噪点 → 分层二值描摹(vtracer) → 紫色斜带用沿轴向采样的 `linearGradient`),半调网点与喷点保留,纸质底改为纯色 `DEFAULT_ICON_BG`。约 290KB,`/branding/icon` 按 `Accept-Encoding` 自行 gzip(约 66KB,Next 不压缩路由处理器响应)。踩坑点:① 换图必须递增 `DEFAULT_ICON_REV`,否则浏览器缓存与 SW(`/pwa-icon/` 缓存优先)继续给旧图;② 根节点须保留 `width/height="256"`,viewBox 很大,缺省尺寸会让 sharp 按 `density` 渲染出超大位图;③ 内置图标的 maskable 缩放为 0.76(自定义图标仍 0.66),iOS 180px 图标用底色铺满透明圆角。
- `api/albums.ts`:列表(`?tree=1` 平铺转树)、创建、挂载目录、挂载 WebDAV、浏览 WebDAV、WebDAV 连接列表/改派生库存放、`/fs/browse`、`/fs/roots`、详情、状态、`PATCH`(挂载相册的 `readonly/visibility/parent/cascade` 另需 `album.mount`)、序号、删除(`media=move|delete`、`purge` 需 `media.purge`)、扫描(`wait=1` 同步、否则后台但把"立即失败"如实返回)。
- `api/media.ts`:列表/详情/改/删/批量/截图/重处理/上传(普通、分片 init/chunk/status/complete/abort、直链 NDJSON 流)、`exists`、`import`、输出(thumb/preview/file/stream/stream.mp4)、兼容播放状态与暂停/继续、`media-timeline`、`media-days`。
- `api/hd.ts`:`hd-token`、`hd`、安全事件、水印信息、原图三接口(`original-info/original-tile/original-file`,`original.view`)。

### 9.3 `admin.ts` / `blocklist.ts` / `permissions.ts` / `notices.ts` / `jobs.ts`

- `api/admin.ts`:密钥(建/列/删/按值吊销/校验/单文件密钥)、用户(列表/建/改/删,含**垂直越权校验** `assertAdminTarget`:非 admin 只能操作**严格低于**自己称号的账户,且不能改自己角色/禁用自己/删自己;env 管理员角色与密码不可改)、健康检查、系统状态、版本更新检测(`server/update-check.ts` 查 GHCR `latest` OCI 标签并回落 `main/VERSION`)、队列、损坏文件与清理。
- `api/blocklist.ts`:列表/恢复/彻底删除/清理失效记录。
- `api/permissions.ts`:读/整张保存/恢复默认(仅 `perms`,固定 admin);保存/恢复都写安全日志。
- `api/notices.ts`:读(public)/未读/已读/发布/编辑/删除。
- `api/jobs.ts`:压缩包 init/status/chunk/complete/直链下载、直链后台任务、任务列表与操作(后台化/重试/删除)、打包、分享列表/改期/删除、横幅列表与确认。

### 9.4 `shares.ts` / `gate.ts` / `favorites.ts` / `imagegen.ts` / `prompts.ts` / `similar.ts`

- `api/shares.ts`:在线分享管理(需 `share`;非 admin 只看/改/删自己创建的)+ 公开访问(`/share/:token/**`,自带令牌,不受入口门禁,**无效/过期统一 404**,按 IP 限流)。
  - 相册分享范围 = 根相册 + 其 `visibility=public` 的子孙(私密子相册连同整棵子树都不分享,响应只给 `hiddenChildCount/hiddenTotal` 数量,不给名称/code);
  - 文件分享 = 单个文件的高清预览(带游客水印),不含原文件、EXIF、备注、路径;
  - 每次公开请求都先确认目标仍在分享范围内,再以"已授权"身份复用现有输出逻辑。
- `api/gate.ts`:入口信息/开局/提交/暗号/撤销/完整配置;`gate/sigil` 无论成败 200 且不泄露线索。
- `api/favorites.ts`:全需登录,按用户隔离。
- `api/imagegen.ts`:配置/多配置/模型列表(可测试未保存的连接)/参考图上传与读取/任务 CRUD 与取消重试。
- `api/prompts.ts`:列表(筛选/标签计数/分支先序)/导出 ZIP/导入/单条 CRUD。
- `api/similar.ts`:公开,可见性同文件详情,按 IP/用户限流。

`shares.ts`:`open()` 对口令分享检查 `pgs_share_<id>` Cookie(绑定口令哈希);`only` 在 `shareMedia`/`shareList` 过滤(子相册计数仍含全部类型)。

---

## 10. 前端(`src/app` / `src/components` / `src/lib`)

> 逐组件职责见 `project.md` §3 文件树的组件段;这里只记**结构性实现约定**。

### 10.1 路由(`src/app`)

- `(app)/page.tsx` 图库主视图;`(app)/albums/[code]/page.tsx` 相册详情;`(app)/settings/page.tsx` 设置(6 分类 + 小节,位置同步到 `#<分类>/<小节>`);`(app)/studio/page.tsx` 生图工作台;`(app)/prompts/page.tsx` Prompt 记录;`login/page.tsx` 登录;`v/page.tsx` + `v/[token]/[...rest]` 在线分享只读页;`f/[id]/route.ts` 原文件直链(`?key=`);`s/[token]/[[...name]]/route.ts` 打包直链下载;`api/v1/[[...path]]/route.ts` 唯一 API 入口;`manifest.ts` PWA 清单;`pwa-icon/[name]` 图标。
- 服务端页面用 `pageAccess()` 判定是否渲染入口页;**页面外壳不含图库数据**,数据一律走 `/api/v1`。

### 10.2 组件(`src/components`)

- 查看器 `Viewer.tsx`:缩略图 → 预览 → HD → 原图(仅 admin)四级;视频播放方案来自 `lib/playback-plan.ts`;快捷键/浮层栈由 `lib/modal-lock.ts` 协调。
- 图库 `Gallery.tsx` + `lib/gallery-window.ts`:长列表"数据窗口",只保留 live 条目上限(按设备档位 400~1280),淘汰头/尾页时保留 `PageMeta{cursor,n,宽高比}`,版面与全量在内存时逐像素一致;静默刷新尾部对账。
- 上传 `UploadDialog.tsx` / `ArchiveUpload.tsx` / `PackDialog.tsx`:本地/分片/直链/压缩包/后台静默下载五种入口;直链走 NDJSON 流式进度;失败项自动保留、成功项清掉。
- 相册管理 `AlbumActions.tsx` / `AlbumPickerDialog.tsx` / `AlbumField.tsx` / `AlbumOrderBar.tsx` / `AlbumNote.tsx` / `DirTree.tsx`:树形选择不用原生 `<select>`;只读挂载不可选为目标。
- 多选与浮动球 `SelectionBall.tsx` / `UploadBall.tsx`:按权限渲染功能球。
- 设置页 `components/settings/*`:配置驱动(`GroupDef`/`SecDef`)按权限过滤;`PermissionsTab` 是问卷式矩阵编辑;`GateTab` 含暗号编辑器;`SystemTab` 3s 轮询且上一次未返回不发新请求。
- 生图 `components/studio/*`、Prompt `components/prompts/*`、相似 `components/similar/*`:各自有 `state.ts`/`handoff.ts` 做跨页交接(sessionStorage,单次)。

- 备注草稿保护(`Viewer.tsx`):`syncNote` 只在草稿未改动时跟随服务端;`noteDrafts` 保留未保存内容;提交中以 `savingNotes` 覆盖旧详情。**不要**在详情请求回调里直接 `setNote`。
- 视图加载占位与预取(`lazy.tsx` / `Shell.tsx`):各性能档位行为一致(都预取、都预挂载,省电档只是更晚);占位 400ms 内不绘制。
- 图标约定:界面图标统一用 `components/Icon.tsx`(`stroke=currentColor`,十二宫用 `gate/ZodiacGlyph.tsx`),**不要使用彩色 emoji**(含 `▶ ⚠ ☁ ⬇ ♥` 这类在移动端会变彩色的字符);`✓ ✕ ✎` 等纯文字符号可用。纯字符串场景(toast、confirm、`title`)不带图标。用户自己输入的内容(相册名、备注、通知)原样显示。
- 长文本换行:弹层 / 卡片统一在 `globals.css` 用 `overflow-wrap:anywhere`。
- 生图参考图拖放(`studio/ImageStudio.tsx`):目标区域接收文件;页面其余位置拦截默认打开行为。

### 10.3 `src/lib/*`(纯函数,前后端共用)

`theme/modal-lock/site-sig/api/jobs/zipscan/perf-boot/perf-tier/perf/favstore/gallery-window/phash/tzday/gate-games/zodiac/format/playback-plan/markdown/prompts/perms/meta-labels/imagegen`。
- **改一处必须改两处**:`perf-boot.ts#isSlowConn` 与根布局内联脚本 `P.slow` 同一规则(有单测);`gate-games.ts` 规则改动会让进行中的挑战失效;`perms.ts` 是服务端与权限管理页共用的唯一权限定义;`playback-plan.ts` 同时决定前端降级阶梯与服务端转码变体。

---

## 11. CLI 与脚本

### 11.1 `cli/pgs.mjs`

零依赖(Node ≥22),只调用 REST API,不含任何本地特权。实现要点:

- 认证:`PGS_TOKEN`/`--token` 优先,否则 `PGS_USER`+`PGS_PASSWORD`/`--password-stdin`/`PGS_PASSWORD_FILE` 走 Basic;`pgs login` 用密码换令牌并存 `~/.config/pgs/credentials.json`(0600,**保存了 url**);已保存令牌**只发给它当初登录的服务器**(地址不一致不发送),显式 `--token` 例外。
- 请求层 `call()`:超时 120s;429 与"幂等请求的 5xx"重试(非幂等 POST/PATCH 不重试 5xx,避免重复创建相册/用户/密钥);上传类 POST 允许重试(服务端按哈希去重);超过服务器分片阈值自动 `init → chunk → complete`;`upload` 先算 SHA-256 调 `/media/exists` 做幂等同步。
- 命令与参数见 `docs/api.md` §1;**命令即薄封装**:`album mount --dir` 等需要 `album.mount` 的操作在服务端仍按称号校验,CLI 不做也不应做本地提权。

### 11.2 `scripts/*`

- 一致性门禁:`check-config.mjs`(env ↔ compose ↔ `.env.example` ↔ schema/bootstrap ↔ 版本号)、`check-docs.mjs`(路由 ↔ `project.md` §8、env ↔ §10、文件清单 ↔ §3、路径引用存在性)、`check-range.mjs`(Range 行为)。
- 测试:`test-unit.mjs`(+`scripts/unit/*`)、`test-e2e.mjs`、`test-media.mjs`、`test-hd.mjs`、`test-archive.mjs`、`test-cli.mjs`、`test-similar.mjs`、`test-imagegen.mjs`、`test-webdav*.mjs`、`test-matrix.mjs`(PG + SQLite 双驱动);`lib/harness.mjs` 是启动独立实例 + 临时数据目录的公共夹具。
- 基准:`scripts/bench/*`(内存/HD/队列/扫描/UI),基线 JSON 在 `bench/baseline-*.json`,CI `perf.yml` 手动或每周跑 `--quick --assert`。
- 部署辅助:`test-docker.sh`、`test-compose.sh`、`bench-docker.sh`、`instabox-test.sh`、`webdav-instabox.sh`、`cleanup-image-versions.py`、`fetch-samples.mjs`。
- **新增测试必须能被 CI 发现**(`test-unit.mjs` 遍历 `scripts/unit/*.test.mjs`),不依赖外网。

- `gen-api-doc.mjs` / `lib/routes.mjs`:接口骨架、覆盖检查、OpenAPI;`check-docs.mjs` 同时核对 `docs/api.md` 与同名文件记录次数。
- `test-mount.mjs`(挂载删除语义)、`test-share-scope.mjs`(分享范围/口令/下载)、`test-features.mjs`(会话、轮换、查重、导入、批次等),均已并入 `test-matrix.mjs`。

---

## 12. 横切不变量(诊断清单)

改代码前先确认不破坏这些不变量;review 时逐条对照最快。

1. **可见性单一口径**:`visibleIds(user)` → `allowed: Set|null`;`null` = 具备 `browse.private`。所有列表/详情/批量/相似/收藏都必须经过 `getVisible` / `filterVisibleIds` / `visibleMediaByIds`,不可见的对象一律 **404**(不是 403,避免枚举)。
2. **原文件三层保护**:派生图公开 → `file/stream` 需下载密钥或 `original` → `original.view`(原图原画)固定 admin。任何新接口只要读原文件字节,必须显式要求 `original`,不能只要求 `share`/`download`。
3. **权限矩阵是唯一真相**:路由的 `access` 只是第一道;对象级授权(相册/文件/任务/分享归属)必须在 handler 或 service 里再做一次;`admin` 恒拥有全部,`perms`/`original.view` 为 adminOnly。
4. **"看不见 = 不存在"**:错误信息不回显相册名/路径/是否存在;`storageKey/hash` 只给 `album.mount`;游客元数据按 `GUEST_META` 裁剪。
5. **只读挂载不可写**:上传/导入/移动/改名/物理删除在 `readonly` 相册(含子目录)一律 403;WebDAV 不允许改名与跨相册移动。
6. **删除可反悔**:默认"排除 + 黑名单",`purge` 才动物理文件且需 `media.purge`;物理删除必须在数据库事务提交之后执行,失败要如实返回。
7. **先动文件、后写库**:改名/移动/入库都是磁盘成功才更新 `storage_key`,避免"库里有、盘上没有"。
8. **同一媒体并发搬移互斥**:`withMoveLock(row.id)`;同一 `(hash, album)` 入库互斥 `withHashLock`。
9. **单实例假设**:队列、缓存、限流、索引、任务进度全部在进程内(`globalThis`),多实例会重复处理/各自淘汰;部署必须单进程(或至少单写实例)。
10. **内存准入单一入口**:任何重解码/转码/水印都必须经 `admission.ts`(`Scheduler.pick` 或 `withHd`),不得自行 `Promise.all` 解码;超限以 `[LIMIT]` 失败,不得当作损坏文件。
11. **不信任客户端地址与 Host**:`clientIp` 只认反代覆盖的 `X-Real-IP`(或按 `TRUST_PROXY` 取 XFF 倒数第 n 段);`baseUrl` 只认 `PUBLIC_BASE_URL`/`ALLOWED_HOSTS`;外链下载固定公网 IP。
12. **门禁只拦页面与图库 API**:`/auth/*`、`/gate/*`、`/share/*`、品牌/site/health、带密钥的原文件直取豁免;新增公开路由时想清楚是否该在豁免名单里。
13. **秘密不进 DTO**:任务密码、`gate.sequence`、全局密钥明文、`tokenVersion`、env 管理员密码都不出现在任何响应里(单文件密钥明文例外,仅 `keys` 权限可见)。
14. **docs 与代码同步**:改路由/环境变量/文件清单后跑 `node scripts/check-config.mjs && node scripts/check-docs.mjs`;`project.md` §8/§10/§3 是脚本的解析目标,**不要改标题层级**。
15. **时间与排序**:`sort_at` 是排序与游标的唯一依据;日期分组按站点时区(`lib/tzday.ts`),不要用服务器本地时区。

