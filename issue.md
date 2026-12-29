# PicGalleryServer v1.7.0 后端审查:功能与优化建议

> 审查对象:v1.7.0(`8506f8b`)。本文件是**建议**,不是缺陷清单;确认的问题在 `bug.md`。
> 每条给出「现状 / 建议 / 收益 / 体量(S ≈ 半天内,M ≈ 1~3 天,L ≈ 一周以上)」。
> 排序原则:先安全与一致性,再可用性,最后体验与长线架构。
> **生命周期(重要)**:`bug.md` / `issue.md` 是**一次性审查产物**。条目处理完后请**删除这两个文件**,随后再升 `VERSION`;长期有效的内容应沉淀到 `project.md` / `docs/file.md` / `docs/api.md`,不要把审查清单当项目文档长期维护。

---

## 1. 安全与权限

### S1. 登录限流按 `(username, ip)` 组合分桶(修 B1/B2 的根因)
- **现状**:IP 桶是全局的、成功即清零;`(username, ip)` 一旦成功过就 30 天免用户名限流。
- **建议**:三层桶——`ip`(跨账户,只随窗口衰减)、`(username, ip)`(成功可清零)、`username`(跨 IP,成功可清零);`bumpTokenVersion` 时清空该用户名的 trust 记录。失败响应统一延迟 + 抖动,避免用响应时间区分"用户不存在"。
- **收益**:共享出口 / 云函数出口场景下,爆破成本回到设计预期。
- **体量**:S。

### S2. 统一审计日志(目前只有 HD 有 `logs/security.log`)
- **现状**:权限矩阵变更、密钥创建/吊销、用户删除、物理删除只写 `console.log`(部分带 `[audit]` 前缀),没有结构化文件,也没有查询接口。
- **建议**:`server/audit.ts` 写 `DATA_DIR/logs/audit.log`(JSON Lines,5MB 轮转,字段 `at/actor/ip/action/target/result/requestId`);覆盖 `permissions.save`、`keys.create|revoke`、`users.create|update|delete`、`media.purge`、`album.mount|delete`、`share.create|revoke`、`gate.revoke`。`GET /status` 或新增 `GET /audit`(需 `status`)按天读最近 N 条。
- **收益**:出事能追到"谁在什么时候物理删了哪批文件";也是企业用户的刚需。
- **体量**:M。

### S3. 反代 IP 信任模型加"启动自检"
- **现状**:`clientIp` 只认反代覆盖的 `X-Real-IP`;若反代没配,会退化成 `UA+Accept-Language` 指纹分桶(日志里只告警一次)。
- **建议**:`/health/ready` 增加 `checks.clientIp = {mode: "x-real-ip"|"xff"|"fingerprint", ok}`;`mode=fingerprint` 时在设置页「系统状态」红字提示"限流按浏览器指纹分桶,请在反代设置 X-Real-IP"。
- **收益**:限流失效是静默故障,必须能看见。
- **体量**:S。

### S4. 全局密钥支持"轮换窗口"
- **现状**:全局密钥只存哈希,想换只能新建 + 手动通知;旧密钥立刻失效。
- **建议**:`POST /keys {rotate:true, keepHours:24}` 生成新值并让旧值在窗口内继续有效(`verifyKey` 同时查 `previous_key_hash` + `previous_expires_at`);`GET /keys` 标注"轮换中"。
- **收益**:换密钥不再需要停机协调。
- **体量**:M。

### S5. 门禁通行证绑定来源
- **现状**:`pgs_gate` 载荷只有 `{k:"gp", e:epoch}`,任何拿到 Cookie 的人都能用。
- **建议**:载荷加入 `ip`(IPv4 前 3 段 / IPv6 前 4 组)或 UA 指纹的哈希,不匹配时要求重新过门禁;`epoch` 撤销机制保留。
- **收益**:通行证链接被转发时不会变成"永久免费入口"。
- **体量**:S。

### S6. `SESSION_DAYS=30` 的会话加滑动续期 + 设备列表
- **现状**:令牌 30 天固定有效,`logout-all` 只能全清。
- **建议**:每次有效请求在剩余不足一半时重签(滑动续期);`GET /auth/sessions` 列出 `(创建时间, 最后使用, UA)` 供用户单独踢掉某台设备(需要新的 `sessions` 表或令牌 jti 列表)。
- **收益**:长期登录体验与"丢手机"场景。
- **体量**:M。

---

## 2. API 一致性与可用性

### A1. 权限不足要"可预测地失败"
- **现状**:`includeFailed` 静默忽略(B5);`batch purge` 空集合返回 200(B4);上传的 `note` 无权限时静默忽略(这条可保留,但要写进响应 `ignored:["note"]`)。
- **建议**:统一规则——**只读开关缺权限 → 403**;**写字段缺权限 → 忽略并在响应里列 `ignored`**。实现上把 `can()` 判定提前到参数解析阶段。
- **收益**:自动化脚本不再"看起来成功其实没做"。
- **体量**:S。

### A2. 长任务 API 统一成 job(保留同步兼容)
- **现状**:`/media/import` 是同步长请求(最多 20000 文件),`/media/upload` 有 `wait=1`;`/jobs/fetch` 才是异步。反代 / CDN 通常 60~100s 超时,大目录导入必然超时。
- **建议**:`POST /media/import {background:true}` 落 `kind=import` 任务并返回 job(与 fetch 复用泳道与进度);不传 `background` 时保持现状。`/media/upload` 的 `wait` 也可映射成 job。
- **收益**:万张导入不再依赖反代超时;前端任务托盘天然支持。
- **体量**:M。

### A3. `POST /media/batch` 补齐批量动作与统一结果
- **现状**:只有 `move|delete|reprocess|count|ids`;`results[]` 只在 move 返回。
- **建议**:补 `action:"note"`(批量写同一备注)、`action:"retention"`(批量设 `compatRetentionDays`)、`action:"download"`(生成打包任务);delete/reprocess 也返回逐项 `{id, ok, error}`。
- **收益**:管理大量文件时少发 N 个请求;结果结构统一后前端代码更简单。
- **体量**:S。

### A4. 分页语义写清楚并回显
- **现状**:`offset` 与 `cursor` 互斥,响应只有 `nextCursor`。
- **建议**:响应加 `{mode:"cursor"|"offset", offset, limit, hasMore}`;`GET /media?total=1` 的 `total` 标注"昂贵,前端缓存 30s";文档明确"页码式 UI 用 offset,滚动用 cursor"。
- **收益**:第三方客户端最常踩的坑。
- **体量**:S。

### A5. 在线分享加口令与范围开关
- **现状**:`/online-shares` 只有 `kind/target/hours`;打包 ZIP 才有密码。
- **建议**:`{password?}`(4~32 位,校验后种短期 Cookie,不放进 URL)、`{only:"image|video"}`、`{allowDownload:true}`(默认 false,开启后允许 `/share/:token/m/:id/file?key=` 用**分享级**密钥下载原图,并在审计里留痕)。分享级密钥与全局密钥分离,撤销分享即失效。
- **收益**:"发给客户"的实际场景需要防转发 + 允许下载原图。
- **体量**:M。

### A6. 单图相似的"以图搜图"
- **现状**:`GET /media/:id/similar` 必须以库内图片为基准。
- **建议**:`POST /similar/by-upload`(multipart 临时图,不落库)与 `GET /similar/duplicates?album=`(库内查重,给出去重建议)。索引器已有,只需在查询前临时算 phash。
- **收益**:整理历史照片时最常用的功能。
- **体量**:S。

### A7. 兼容播放的状态可见性
- **现状**:`GET /media/:id/playback` 公开(游客可查),`GET /media/:id/compat` 需 `media.edit`。
- **建议**:`playback` 的 `status` 对游客只返回 `idle|ready|disabled`(不暴露队列深度与失败原因),登录用户返回完整字段;`prepare=1` 对匿名请求限流更严。
- **收益**:避免用状态机探测实例负载。
- **体量**:S。

### A8. `GET /albums/:code/status` 收紧到 `user`
- **现状**:`public`,匿名可查扫描状态(虽被门禁挡住)。
- **建议**:改 `user`;需要给挂载对话框轮询时本来就带登录态。
- **体量**:S。

### A9. `POST /media/exists` 的全库模式按可见性过滤(对应 B10)
- **现状**:不带 `album`/`dir` 时查全库,返回 `{hash,id,album}`,收紧 `browse.private` 后仍能探测不可见相册。
- **建议**:默认按 `visibleIds(user)` 过滤;确实需要跨相册的 CLI 幂等同步传 `album`/`dir`(现状 CLI 已传)。若必须保留全库模式,加 `global=1` 并要求 `browse.private`,响应只回 `existing:[hash]`(不回 id / 相册),减少可用的探测面。
- **收益**:权限收紧后不再有哈希旁路。
- **体量**:S。

---

## 3. CLI 补齐(`cli/pgs.mjs`)

CLI 现在是"薄封装 REST",但**在线分享、打包、后台任务、批量操作、收藏**都没有命令,agent 只能手写 `curl`。建议按优先级补:

| 优先级 | 新命令 | 对应接口 | 说明 |
|---|---|---|---|
| P0 | `share create --album <code> --hours 24` / `share list` / `share rm <id>` | `/online-shares` | 输出 `url` 可直接复制;`--kind media --target <id>` 分享单图 |
| P0 | `pack --album <code> [--password] [--expire 48h]` + `pack ls` / `pack rm` | `/jobs/pack`、`/shares` | 输出进度与最终直链 |
| P1 | `jobs list` / `jobs get <id>` / `jobs retry <id>` / `jobs rm <id>` | `/jobs*` | 目前只能看"我的任务"托盘 |
| P1 | `archive upload <file.zip> [--album] [--auto-sub]` / `archive url <url>` | `/jobs/archive/*` | 大 zip 自动分片 |
| P1 | `batch delete --album <code> --q "" --purge` / `batch move --to <code>` | `/media/batch` scope 模式 | 支持 `--dry-run` 先看 `count` |
| P2 | `media wait <id…>` / `upload --wait` | `GET /media?ids=` 轮询 | 脚本化流水线刚需 |
| P2 | `key verify`(走 POST)、`key rm --key` 改 POST | `/keys/verify`、`/keys/revoke` | 顺带修 B6 |
| P3 | `profile add/list/use` | — | 多实例管理,凭据按 profile 隔离 |

另外:

- **C1** `upload` 目前先算 SHA-256 再 `/media/exists`,但只在 `--album` 同时给出时才是"目标相册去重";建议帮助文本里明确"不带 `--album` 时是全库比对,可能跳过本相册其实没有的文件"。
- **C2** `--json` 目前只影响列表命令;建议 `album create --json` 也只输出 `{code,name}`(现在是整个详情),方便 `jq -r .code`。
- **C3** 退出码目前 `0/1/2`;建议加 `3` = 部分失败(批量操作有 `failed[]` 时),便于 CI 判断。
- **C4** `album rm` 的危险参数需要显式化(对应 B9 的 CLI 侧):帮助里写清 `--delete-media` / `--purge` 对**受管 / 挂载 / WebDAV** 三种相册分别意味着什么;`--purge` 在可写挂载上要二次确认(或要求 `--yes`);只读挂载删除时提示"去掉 `--purge` 或先关只读",而不是抛一句"不能物理删除"就让命令失败。**体量**:S。
- **C5** 建议加 `pgs mount ls`(当前 `GET /webdav/mounts` + 挂载相册列表只能手写 curl)与 `pgs dav-check <url>`(复用 `POST /webdav/browse` 做连通性与权限自检),挂载排查时很省事。**体量**:S。

---

## 4. 文档与自动化

### D1. 让 `docs/api.md` 也参与一致性校验
- **现状**:`check-docs.mjs` 只核对 `project.md` §8;新增 `docs/api.md` 后两份文档可能漂移。
- **建议**:① 脚本额外校验 `docs/api.md` 里出现的 `METHOD /path` 集合 ⊆ 代码路由;② 反向只要求"代码路由在 api.md 出现一次"(允许 api.md 分组合并);③ 校验 api.md 里每个 `§` 引用的小节标题存在。
- **收益**:文档分层后仍能机器守护。
- **体量**:S。

### D2. 从代码生成 API 文档骨架
- **建议**:`scripts/gen-api-doc.mjs` 扫描 `src/server/api/*.ts` 的 `route(...)` 与上方的块注释,生成"路由 + 权限 + 注释首行"的表格骨架,和现有 `docs/api.md` 做 diff;CI 在 `--check` 模式下只报警不失败(避免阻塞开发)。
- **收益**:新增路由时不会忘记写文档;`docs/api.md` 的表格顺序也不再靠人工维护。
- **体量**:M。

### D3. `§3` 文件树检查升级为路径级
- **现状**:`check-docs.mjs` 只要 §3 里出现文件名即可(`service.ts` 这种同名文件很容易被误判为已记录)。
- **建议**:对 `src/**` 统一按"相对路径"匹配;对确实按目录归并的行(`src/components/` 里的组件)维护显式白名单。
- **体量**:S。

### D4. 清掉历史 `issue §x.y` 注释
- **现状**:代码里仍有 `(issue §1.10)`、`(issue §6.3)` 这类指向已删除文档的标记。
- **建议**:批量替换成 `// 见 docs/file.md §x.y` 或直接删掉;`docs/file.md` 的编号就是新的锚点。
- **体量**:S。

### D5. 导出 OpenAPI(只读)
- **建议**:基于 D2 的解析结果生成 `openapi.json`(只覆盖参数与响应形状的粗描述),放 `docs/`;第三方集成与 agent 工具链可直接消费。
- **体量**:M。

### D6. 给"挂载 / WebDAV 的删除与迁移"补可重复的集成测试
- **现状**:这类路径(挂载相册删除、只读拦截、WebDAV 子相册删云端、派生图迁远端)只能靠手工点,`scripts/test-*.mjs` 没有覆盖;本次审查就是靠临时挂载目录 + 一次性 WebDAV 容器才验出 B9。
- **建议**:加一个 `scripts/test-mount.mjs`:用 `docker run --rm` 起一个一次性 `hacdias/webdav`(随机端口 + 已知口令),配合临时挂载目录,断言:
  1. `media=move` 不删源文件、`media=delete` 只删记录、`delete+purge` 才真删(B9 的正确定义);
  2. 只读挂载的写操作 / 删除都是 403;
  3. WebDAV 根 `purge` 403、子相册 `purge` 删远端目录;
  4. 派生图 `derived=webdav` 迁移后 `GET /media/:id/thumb` 仍可用。
  完成后销毁容器与临时目录(CI 里用 label 清理)。
- **收益**:B9 这种"删错文件"的问题,只有集成测试能拦住。
- **体量**:M。

### D7. 把"分享范围 / 可见性"钉成单测
- **现状**:分享子相册遍历(`sharedAlbumIds`)与 `effectivelyPublic` 的等价性只是推理成立(本次已在 demo 上验证,见 `bug.md` §3),没有测试守护。
- **建议**:补 `scripts/test-share-scope.mjs`:A(public) > B(private) > C(public) 时分享 A 只能看到 A 自身;C 不得出现;把 B 改 public 后 B、C 都出现;分享私有根只含根自身文件。顺带覆盖 `archive/pack.ts#planPack` 同一口径。
- **体量**:S。

---

## 5. 运维与部署

### O1. 备份 / 恢复指南(README + `pgs backup`)
- **现状**:README 讲了部署,没讲"怎么完整备份"。
- **建议**:明确"PG 用 `pg_dump`、SQLite 停服拷贝 `pgs.sqlite`、`DATA_DIR` 至少含 `albums/derived/cache/orig/prompts/branding/secret.key`";`pgs backup --out backup.tgz` 只做清单与一致性检查(不打包用户数据)。
- **体量**:S。

### O2. readiness 暴露"积压"
- **建议**:`/health/ready` 增加 `checks.queue = {queued, running, oldestMs}`;`oldestMs > 5min` 时 orchestrator 可只告警不重启。
- **体量**:S。

### O3. 单实例硬约束的运行时检测
- **现状**:文档写了"仅支持单实例",但没有运行期提示。
- **建议**:`DATA_DIR/.instance.lock`(pid + hostname + 心跳)被占用且心跳新鲜时,启动打印醒目告警并让 `/health/ready` 报 `checks.singleInstance.ok=false`;允许 `ALLOW_MULTI_INSTANCE=1` 显式忽略。
- **体量**:S。

### O4. `/status` 增加容量预测
- **建议**:按最近 7 天增长量估算"剩余天数",并与 `MIN_FREE_DISK_MB` 一起给出分级(绿/黄/红);前端 `SystemTab` 直接展示。
- **体量**:S。

### O5. 日志结构化 + 贯穿 requestId
- **现状**:`console.log("[audit] ...")` 与 `console.error` 混排,业务日志不带 `x-request-id`。
- **建议**:`server/log.ts` 统一 `log.info/warn/error(fields)`,自动带 `requestId`(`AsyncLocalStorage`),输出单行 JSON;反代按行采集即可。
- **体量**:M。

---

## 6. 性能与内存

### P1. 真 LRU(同 B3)
- **建议**:`lruSet` 命中重插;`userCache` 可再加 1 秒级"负缓存"防止不存在的 token 打穿。
- **体量**:S。

### P2. `batch` 全选解析的分页查询
- **现状**:scope 模式按 200/页翻到 50000,最坏 250 次 `SELECT`。
- **建议**:直接用与 `listMedia` 相同的 where 条件取 id(`select id ... order by sort_at, id`),一次 SQL + 流式游标;`SCOPE_MAX` 可降到 20000(前端全选也够)。
- **体量**:S。

### P3. 缩略图占位与 304
- **现状**:未生成时每次返回占位 SVG(`x-pgs-state: processing`,不缓存)。
- **建议**:占位也带弱 `ETag` + `max-age=1`,轮询请求可 304;或在图库列表接口直接给 `status` 让前端不请求。
- **体量**:S。

### P4. `total=1` 的计数缓存
- **建议**:`{album,q,kind}` 维度缓存 10~30s;或对超大相册返回近似值并标注 `totalApprox:true`。
- **体量**:S。

### P5. 相似索引的可观测性
- **建议**:`/status` 增加 `similar = {indexed, total, bits, tier, batchSize, pausedReason}`;`GET /media/:id/similar` 的 `state.note` 已做,补一个"重建索引"按钮(后台任务,可取消)。
- **体量**:S。

### P6. WebDAV 大流量说明
- **建议**:文档写清"WebDAV 相册的缩略图默认存本地,首次浏览会从远端拉原图一次;`derived:"webdav"` 会把派生图也放远端(省本地空间、费带宽)";`/status` 暴露 `webdav` 连接数与最近错误。
- **体量**:S。

---

## 7. 交互与前端(后端相关部分)

### F1. 上传失败项的"仅重试失败"
- **现状**:失败项会自动保留,但重试会重传整批(靠去重跳过)。
- **建议**:`UploadDialog` 记住失败项的本地文件句柄,点"继续"只提交失败列表;配合 `duplicate=skip` 更省流量。
- **体量**:S。

### F2. 权限矩阵的"对比默认 / 导出"
- **建议**:`PermissionsTab` 加"查看默认值"开关(高亮与默认不同的格)与"导出/导入 JSON";后端已有 `GET /permissions` 的 `defaults`,前端加视图即可。
- **体量**:S。

### F3. 相册备注支持 Markdown
- **现状**:备注纯文本 5000 字;通知已支持 Markdown。
- **建议**:`AlbumNote` 复用 `lib/markdown.ts`(默认折叠、只读渲染,编辑仍纯文本);顺便让备注进 `search_text`?**不建议**(备注可能含隐私,现状"能看到文件就能读备注"已经足够)。
- **体量**:S。

### F4. 时间线按相册过滤
- **建议**:`GET /media-days` 与 `/media-timeline` 增加 `album`/`recursive` 参数(直接复用 `listMedia` 的范围条件),前端日历在相册页打开时自动带 `album`。
- **体量**:S。

### F5. 相似弹窗的"以这张为基准继续找"
- **现状**:弹窗内再点缩略图只放大,不能换基准。
- **建议**:加"以它为基准"按钮,重新请求 `/media/:id/similar`;`sessionStorage["pgs-similar"]` 记录历史栈,✕ 逐级回退。
- **体量**:S。

---

## 8. 容易被忽略但很有用的"隐形功能"(建议写进 README / CLI 帮助)

这些能力已经实现,但文档分散或只在代码注释里,新用户/agent 基本发现不了:

| 功能 | 怎么用 | 价值 |
|---|---|---|
| 占位缩略图 | `x-pgs-state: processing` 响应头 | 前端可据此重试而不刷整列表 |
| Fast Start / 缓存状态 | `x-pgs-faststart: hit\|miss\|coalesced\|native\|fallback`、`x-pgs-cache` | 排查"视频为什么起播慢" |
| 水印命中 | `x-pgs-wm-cache`、`x-pgs-wm`、`x-pgs-hd-width`、`x-pgs-animated` | 判断水印/动图降级是否生效 |
| 客户端分片阈值 | `GET /auth/me` 的 `features.uploadChunkMb` | CLI/前端不必硬编码 100MB |
| 重复策略 | `duplicate=skip\|keep`、`keepName=1` | `keepName` 同名即冲突,适合"文件名就是业务键" |
| 上传等处理 | `?wait=1&waitMs=` | 脚本一条命令完成"传完即可用" |
| 失败记录 | `includeFailed=1` | 排查"传上来但看不到" |
| 未归类收件箱 | `album=_unsorted` | 先收后整理 |
| 上传时间 vs 拍摄时间 | `by=upload` / `sort=time` | 手机照片 EXIF 缺失时的正确排序 |
| 视频缓存留存 | `PATCH /media/:id {compatRetentionDays}` | 追剧型用户省磁盘 |
| 打包范围 | `includeSub`、`includePrivate` | 默认只含公开子相册,避免误打包私密内容 |
| 分享隐藏计数 | `hiddenChildCount` / `hiddenTotal` | 知道"还有多少没分享"而不泄露名称 |
| 分享内子相册 | `/share/:token?album=<code>` | 只允许分享范围内的 code |
| 幂等去重 | `POST /media/exists`(带 `album` 才是目标相册) | CI 反复同步不重复入库 |
| 密钥校验 | `GET/POST /keys/verify` | 交付前自检密钥是否可用 |
| 全设备下线 | `POST /auth/logout-all` | 丢设备应急 |
| 权限矩阵 | `GET/PUT/DELETE /permissions` | 不必改代码就能调整 6 级称号的能力 |
| 相似度降级 | `state.tier = memory\|stream\|busy` | 大库/低内存时前端可提示"部分结果" |
| 请求追踪 | `x-request-id` | 报障时一条 ID 定位 |
| 反代层数 | `TRUST_PROXY=n` 取 XFF 倒数第 n 段 | 多层反代下 IP 仍正确 |
| 关闭内存预算 | `MEDIA_BUDGET_MB=0` | 专用大内存机器上跑满并发 |
| 关闭自动清理 | `CORRUPT_AUTO_PURGE_HOURS=0` | 想要人工确认每次清理 |
| 扫描熔断 | `SCAN_PRUNE_MAX_RATIO` / `SCAN_PRUNE_MIN_COUNT` | 挂载盘掉线时不会把库清空 |
| 压缩包分片 | `UPLOAD_CHUNK_MB=0` → 50MB | 大 ZIP 走 Cloudflare 也不失败 |

---

## 9. 长线(需要产品决策,不建议现在做)

1. **多实例**:队列 / 限流 / 缓存 / 相似索引全在进程内,真要多实例需要外置(Redis 队列 + 共享缓存 + 单独 worker)。当前"单写实例 + 只读副本"也没有官方路径,建议至少在 README 里画清边界。
2. **对象存储驱动**:`storage/index.ts` 已抽象,加 S3 驱动是自然扩展;但"删除黑名单按绝对路径"的语义要重新设计(key 不是路径)。
3. **媒体处理独立进程**:把 `derive` / `hd` / `compat` 拆成 worker 可解决"Web 请求与解码抢 CPU";代价是任务表与进度要跨进程。
4. **权限到对象级 ACL**:现在是"称号 + 全局矩阵",无法做到"这个相册只给 A 看"。分享机制已覆盖大部分场景,ACL 会是另一个数量级的复杂度。
5. **审计与合规**:保留期、导出、按用户过滤——等 S2 落地后再谈。
