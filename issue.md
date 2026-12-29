# PicGalleryServer 后端审查记录

仓库：`/data/workspace/PicGalleryServer`（HEAD `a743150`，VERSION 1.6.27）
对外 Demo：https://3000-agrahq3qux75gmdwtlcy6764hi.instabox.tech/（admin）
内部：`instabox exec m_agrahq3qux75gmdwtlcy6764hi`（容器 pgs-app-1 / pgs-db-1 / pgs-webdav）

标记：**[已复现]** 实测确认；**[读码确认]** 代码可确定；**[设计]** 文档明确为刻意行为。

测试期间创建的账号：up1(uploader) ed1(editor) cur1(curator) man1(manager) view1(viewer)，密码 TestPass-123
测试相册：alb_ouj52zcr(私有) alb_g8bc3prz(公开) alb_c8h0sses(WebDAV 挂载) + 其私有/公开子相册各一

---

# 一、真正的漏洞与越权

## ✅ [已修复] A0 [已复现·高] WebDAV 挂载相册绕过 `album.mount`：curator 可关闭只读、改成公开、往用户云盘写文件，并借 corrupt 通道**删除云端文件**
WebDAV 挂载落库是 `kind="managed", storage="webdav"`（不是 `kind="mounted"`），而 `PATCH /albums/:code` 的保护只写了：
```ts
if (album.kind === "mounted" && !mayMount) { readonly/visibility/parent/cascade 一律 403 }
```
→ `storage=webdav` 的挂载根**完全不受保护**（同文件里 `DELETE` 分支却正确地用了 `isDavAlbum(a)`）。

cur1（有 `album.manage`，无 `album.mount`）实测：
```
PATCH /albums/alb_c8h0sses {readonly:false}      → 200（只读被关闭）
PATCH /albums/alb_c8h0sses {visibility:"public"} → 200（用户云盘内容对外公开）
POST  /media/upload?album=alb_c8h0sses           → 200（往用户 WebDAV 目录写入 blue.png）
POST  /media/upload?album=alb_c8h0sses (损坏 jpg) → 200 → 进 corrupt
POST  /status/corrupt/purge                      → 200，远端 cur-broken.jpg 真的被删除
```
即把 A2/A3 的后门接到 A0 上，**普通策展人不经管理员就能删掉管理员挂载的云盘文件、并把该目录公开**。文档 §8.13/§9（`album.mount` 才能改挂载相册 readonly/可见性）与 `perm s` 表都把「挂载管理」定为 admin 专有。
修复：`PATCH /albums/:code` 的保护条件改成 `album.kind === "mounted" || isDavAlbum(album)`（并考虑 `parent`/`cascade` 同理）。

## ✅ [已修复] A1 [已复现·高] 上传类接口不校验目标相册可见性（对象级越权 + 私有相册名泄露）
`media/ingest.ts#resolveTarget`（`album=` 分支）只做 `t.byCode.get(p.album)` 存在性判断，**没有** `visibleIds/browse.private` 校验；且会把 `albumName` 回显在响应里。

复现（up1 已被移除 `browse.private`，`GET /albums` 返回空数组）：
```
POST /api/v1/media/upload?album=alb_ouj52zcr&duplicate=keep  → 200 created:1
  {"target":{"album":"alb_ouj52zcr","albumName":"内部-私有测试",...}}
GET  /api/v1/albums/alb_ouj52zcr → 404
```
同一份 `resolveTarget` 被下列入口使用，全部同样缺陷：
- `POST /media/upload`、`/media/upload/init|:id/complete`、`/media/upload-url`、`/media/exists`、`POST /media/import`
- `POST /media/frame/:token/save`（`media/frame.ts:246`）
- `POST /jobs/fetch`（`archive/fetch.ts:55`）——已复现：up1 提交 `{"urls":[...],"album":"alb_ouj52zcr"}` → 200，任务 `params.albumName="内部-私有测试"`
- `dir=` 分支还会 `fs.mkdir` + 自动建 mounted 子相册行（相当于绕过 `album.mount`）

对照组（证明这是 bug 而非设计）：
- `GET /media?album=<私有>` → 404「相册不存在」
- `POST /media/batch {action:"ids"/"count", scope:{album:<私有>}}` → 404
- `PATCH /media/:id {album:<私有>}`、`batchAction move` → `album_not_found`
- `POST /jobs/archive/init {album:<私有>}` → 404

project.md §7.7.1 原话：「createFetchJob：校验目标（**相册可见**/非只读）与每人进行中 ≤10 个」；§8.12「目标只读/不可见 → 403/404」。→ 明确与文档冲突。

影响：只有 `upload` 权限的账号（无 `browse.private`）可向任意已知 code 的私有相册投毒、塞垃圾、白嫖存储；私有相册名通过响应泄露。

## ✅ [已修复] A2 [已复现·高] `media.delete`（curator）可物理删除源文件，绕过 `media.purge`（仅 admin）
`api/admin.ts:372` `POST /status/corrupt/purge` 的 access 是 `media.delete`，内部 `purgeCorrupt()` → `deleteMediaByIds(..., purge=true)`。

复现（cur1）：
```
DELETE /media/bogus?purge=1                → 403「物理删除源文件需要管理员权限」
POST   /media/batch {delete, purge:true}   → 403 同上
POST   /status/corrupt/purge {}            → 200 {removed:1}   ← /app/data/albums/.../broken.jpg 真的被删
```
文档自相矛盾：§4.5 不变量表「`media.purge` 物理删除源文件（含黑名单彻底删除）= admin」，§8.7 却把该接口标为 `media.delete`。

## ✅ [已修复] A3 [已复现·中高] 同一后门可删除 **WebDAV 远端** 的用户自有文件（含无人值守定时清理）
`media/corrupt.ts#purgeCorrupt`：`owned = rows.filter(r => r.storage !== "ext")`，`webdav` 也在其中。

复现：独立 WebDAV(6061) 挂载成相册 → 放 4KB 假 jpg → 处理失败进 corrupt
```
readonly=true  时 purge → 403「源文件位于只读挂载目录」(防御生效)
admin 把相册改成 readonly=false → cur1 purge → 200，远端文件被删除
```
即只要挂载可写（`album.mount` 允许建可写挂载、README 也允许关只读），curator 就能借 corrupt 通道删用户 Nextcloud 上的原件，不进黑名单、不可恢复。`CORRUPT_AUTO_PURGE_HOURS`（默认 5h）自动清理走同一条路，无人值守也会删。

## ✅ [已修复] A4 [已复现·中] 所有 IP 维度限流都建立在可伪造的 `X-Real-IP` 上
`router.ts#clientIp`：`TRUST_PROXY=0` 时**无条件**取 `X-Real-IP`；无该头则回落 `X-Forwarded-For` **最后一段**——与函数自己的注释「不读客户端可伪造的 XFF」直接矛盾，也与 project.md §1.2/§539 冲突。

实测登录限流：15 次错误密码每次换 `X-Real-IP` → 全 401；不带头 13 次 → 第 6 次起 429。

受影响面：登录失败（10/10min/IP）、`/auth/password` 旧密码校验、搜索限流、`key:` 无效密钥限流、HD 令牌/扫描封禁（`hd/guard.ts`）、`sharebad` 无效分享令牌、`/gate/sigil`。

叠加无头回落 `"local"`：反代漏写头时**全站共享一个桶**（10 次错误密码可锁死所有人登录）。

## ✅ [已修复] A5 [已复现·中] 星座暗号可被暴力穷举，入口门禁形同虚设
`gate.ts#checkSigil` 只比对提交序列的末尾 L 位；默认 L=5、12 个星座（相邻不重复）≈ 17.5 万种。保护是 150 次/小时/IP + 90 次/分钟/IP，**都按可伪造 IP 记账**。

实测（我把暗号临时设为 [0,1,2] 以降低请求量）：
```
同一 X-Real-IP: 9.9.9.9 连发 95 次错误 → 全 200(静默 false)
同一 IP 提交正确暗号                    → {"ok":false}   ← 已被限流
换 X-Real-IP: 9.9.9.8 提交正确暗号      → {"ok":true} + Set-Cookie pgs_gate=...
持该 Cookie 未登录 GET /albums          → 200 公开相册列表
```
即：攻击者每请求换一个伪造 IP，用 ~17 万次请求（分钟级）即可拿到 24 小时游客通行证（Cookie 可转发，撤销只能全局 `epoch+1`）。

## ✅ [已修复] A6 [已复现·中] 把 WebDAV 文件「移入其它相册」只改数据库，不动远端；改名同样是纯 DB 改名
`PATCH /media/:id {album}`、`batchAction move`、`renameMediaFile` 只对 `storage === "ext"`/`"local"` 做真实搬迁（`albums.ts:855-860` 甚至对 ext 明确报错「只能移动到其他挂载相册」），**webdav 直接落到「只更新 albumId / 只更新 filename」**。

复现：
```
PATCH /media/ezl... {album:"alb_g8bc3prz"}(本地相册) → 200
GET  /media/ezl... → album=alb_g8bc3prz, storage=webdav, key=w_f9df8c79/rename-test.png
远端 ls → rename-test.png 仍在 WebDAV 根目录，本地相册目录里没有它
原 WebDAV 相册列表 → 0 个文件
rename-test.png → PATCH filename=renamed-again.png → DB 改名，远端仍叫 rename-test.png
```
后果：文件「显示在本地相册里、实际躺在远端」；后续 purge 会去删远端（用户以为已移走）；readonly 挂载下改名/改归属都不被拦（该分支没有 readonly 检查，只有 ext 分支有）。

## ✅ [已修复] A7 [读码确认·中高] 打包密码解密失败时**静默降级为无密码 ZIP**
`archive/pack.ts:240` `password: openSecret(p.pw) ?? undefined`，`zipwrite.ts` 里 `const aes = !!pw` → 明文存储。而 `params.hasPw`/`jobDto.hasPassword` 仍为 true，前端显示「已加密」。

触发：`DATA_DIR/secret.key` 丢失/重建、`SESSION_SECRET` 轮换、把库迁到别的实例、非生产环境改 `ADMIN_PASSWORD`（secret 由它派生：`pgs-derived:<pw>`）。
用户以为公开直链有密码保护，实际裸奔，且没有任何日志/提示。解压侧相反（解不开就报错），说明这是漏处理而非策略。

## ✅ [已修复] A8 [读码确认·中] 公开视频 `?prepare=1` 无任何限流，可长期占满转码通道
`GET /media/:id/playback?variant=h264&prepare=1` 是 **public**（这是文档 §932 的设计，播放器要用），但没有 per-IP/频率限制。匿名者（凭 A5 拿到通行证）可对所有公开视频逐个触发 libx264 全片转码：并发 1、单任务上限 6h、队列 32、失败还会退避重试 → 转码通道被占用数天，正常用户的视频无法兼容播放。

## ✅ [已修复] A9 [读码确认·中] `upload-url` 的并发限制是「每请求新建」，且下载过程不查磁盘
`api/media.ts:232` `const run = limiter(Math.min(3, config.thumbConcurrency));` —— 每次请求新建 limiter，只约束本批 50 条 URL 的内部并发；外部可无限并发发请求。`fetch-url.downloadToTmp` 全程**不检查剩余磁盘**（只有 `downloadArchive` 和 `upload.ts`/`chunks.ts` 在开始时查一次）。

→ `upload` 权限账号可并发下满磁盘（单文件上限 `MAX_UPLOAD_MB`=2GB，50 条/请求）。打包/分片上传同理只有「单会话」磁盘检查，多会话并发可同时通过。

## ✅ [已修复] A10 [读码确认·中] 抽帧成品无总量上限
`media/frame.ts` 每个 token 保留一张**原分辨率无损 PNG** 30 分钟，`frameGate` 只限并发（≤2），没有任何「每用户/全局条目数或字节数」上限。`upload`+`original` 的账号循环抽帧即可在 `DATA_DIR/tmp` 堆数 GB（6h 清扫才回收）。

## ✅ [已修复] A11 [读码确认·中] `ADMIN_PASSWORD` 占位符黑名单与 `secret.ts` 不一致，`change-me` 可通过生产检查
`ready.ts:41` 只拦 `admin123456 / change-this-password / changeme / admin / password` + 长度<8。
`secret.ts:19` 的占位符集合却包含 `change-me`、`change-me-to-a-long-random-string`、`your-secret`、`secret`。
→ `ADMIN_PASSWORD=change-me`（9 字符、公开已知）在生产照常启动，默认口令可直接登录；`changeme123`、`admin1234567` 同理。

配套问题：`ready.ts` 的「拒绝启动」实际是抛错后由 `instrumentation.ts` 吞掉 → **进程照常启动、所有 `/api/v1` 返回 500**，而 `/api/health` 仍是纯 liveness → 容器一直 `healthy`，编排层不重启不告警（静默全站 500）。

## ✅ [已修复] A12 [读码确认·中] `syncEnvAdmin` 会静默接管同名 API 账户
`auth.ts:287-289`：库里没有 `source='env'` 行、但存在同名（`ADMIN_USER`）账户时，直接把该账户改成 `role=admin, source=env` 并**重置密码为 ADMIN_PASSWORD**。
场景：恢复他处备份的库 / 手工删掉 env 行 / `ADMIN_USER` 改成一个已有用户名 → 该用户的密码被覆盖、权限被提到 admin。文档只声明「改名撞到已有用户名时抛错拒绝启动」，未提这条接管路径。

## ✅ [已修复] A13 [读码确认·中] ZIP 打包把**私有子相册**一起打进公开直链，与在线分享口径相反
`archive/pack.ts:126-133`：`walk` 只用 `allowed` 过滤（manager 的 `allowed === null` 即不过滤），所以 `includeSub=true`（默认）会把私有子相册及其子树全部打包。
而在线分享 `shares.ts#sharedAlbumIds`（`:164-175`）明确只递归 `visibility==="public"` 的子相册。同一份「相册树」两套安全口径。

## ✅ [已修复] A14 [读码确认·中] 打包产物是「快照式」授权：改权限/转私有后旧链接仍然全量下载
`/s/<token>` 与 `/jobs/pack` 下载端不做任何可见性复查（`pack.ts:302` 只查 `token+kind=pack+status=done`）。manager 在公开相册打包 10 年有效期的 ZIP → 把相册改 private、把 manager 降为 viewer，链接依旧能下载全部内容。文档只承诺「打包那一刻只含该用户可见内容」，未提示这一行为。

## ✅ [已修复] A15 [读码确认·中] `share` 权限等价于 `original`（原文件）权限
`pack.ts:236` 打包时 `materialize(e.storage, e.key)` 直接读原文件字节。默认矩阵里 `share` 与 `original` 都是 manager 所以看不出，但权限页面允许把 `share` 单独授予 curator/viewer → 该称号即可通过打包拿到全部原图/原视频（§4.3 特别强调视频原片需要密钥或 `original`）。

## ✅ [已修复] A16 [读码确认·中低] WebDAV 的 https 连接失败会自动回退 http 并**明文发送 Basic 凭据**
`storage/webdav.ts#resolveDavUrl`：https 探测失败（TLS 握手被打断）→ 换 `http:` 再试，`sameHost` 成立时照常带 `authorization: Basic ...`；`davFetch` 对 3xx 也按 hostname 跟随（**不含端口**）继续发凭据。
→ 主动 MITM 只需让 TLS 失败即可把口令逼到明文通道；同主机另一端口上的服务（`:8080` 管理面板）也能收到该口令。文档 `project.md:238` 说「不会把凭据降级到明文竞速」，与行为不符。

## ✅ [已修复] A17 [读码确认·低] `GET /media/:id/similar` 向游客返回**全库**总数
`similar/index.ts#counts()` 的 `total` 是全库 ready 图片数（含私有相册），随 public 接口返回给未登录访客，可用于探测实例规模/索引进度。


---

# 二、功能与逻辑 bug（不带安全性质）

1. ✅ **[已复现]** WebDAV 改名/移动纯 DB 变更（见 A6）。
2. **[读码确认]** `PATCH /albums/:code` 接受 `patch.readonly` 作用于**受管/WebDAV 相册**，但 `readonly` 的强制点只覆盖 `ext`（上传/改名/移动/物理删除）与 `webdav`（上传/删除/blocklist），WebDAV 的**改名/移出**没有检查（见 A6），受管 local 相册的 `readonly` 实际上是纯 UI 标记（改文件名、移动、删除、上传都不拦）。
3. **[读码确认]** gate 判定在 401/403 之前：未登录访问受保护 API 返回 `403 gate_required` 而不是 `401 unauthorized`（客户端无法区分「没登录」和「没过门禁」）。
4. ✅ **[读码确认]** `GET /albums/:code/status` 的 `descendants` 未按可见性过滤（同函数 `children` 过滤了）→ 游客从公开相册能数出隐藏子相册数量。已复现：`children:1, descendants:2`。
5. ✅ **[已修复]** 全局密钥在 `/api/v1/media/:id/file?key=` 上被门禁拦住（403 gate_required），而 `/f/:id?key=` 放行 → 两个入口不一致（已复现）。
6. ✅ **[读码确认]** `/jobs/archive/:id/complete` 传非字符串 `album`（如 `123`）会跳过 `checkArchiveTarget` 的可见性复查，最终仍用 init 时的 `p.album`。
7. ✅ **[已修复]** `GET /jobs` 不含 `uploading` 状态 → 正在分片上传的压缩包不出现在「我的进行中任务」，也没有入口取消。
8. ✅ **[已修复]** 取消「运行中的解压」后异常路径（`extract.ts:264` 见 `canceled` 直接 return）不清理 `jobs/<id>/archive.zip`，`maintenance` 各分支都跳过它 → 永久占盘。
9. ✅ **[已修复]** 解压 `autoSub` 每个唯一目录都 `createManaged` + `loadTree()`（全表 SELECT），5 万空目录的 ZIP 会造成 O(n²) 与 5 万相册行（`MAX_ENTRIES=100_000` 只限条目数）。
10. ✅ **[已修复]** `runPack` 重算计划后不复查 `MAX_FILES`/磁盘；`doneFiles` 与实际写入数不同源，百分比会失真。
11. ✅ **[已修复]** `hd/cache.ts` 代数表超过 5000 条时 `gen.clear()` 会把**所有**代数归零，在途转换会把旧图写回缓存（重处理后仍可能命中旧图）。
12. ✅ **[已修复]** `hd/service.ts`：`validateCachedWebp` 失败后 `invalidateHd(id)`，之后 `putCached(..., gen0)` 永远被拒 → 该图从此每次访问都重转不缓存（持续 `x-pgs-cache: miss`）。
13. ✅ **[已修复]** `upload.ts` 写流出错时该文件从未 push 进 `files`，`cleanupAll` 清不到 → 半截 `tmp/up-*` 残留到 6h 清扫。
14. ✅ **[读码确认]** `fetch-url` 的 120s 总超时只包住「连接 + 响应头」，正文下载只有 30s 空闲超时、**没有总时长上限**（注释/文档说 120s 总时长）。
15. ✅ **[已修复]** `blocklist.ts`(恢复文件已补 mtimeMs;同名挂载相册已存在时保留现有相册属有意) 恢复文件夹时若同名 rootPath 已存在挂载相册，只删黑名单行、不还原名称/可见性/父级；恢复出的 media 行缺 `mtimeMs`，之后「同尺寸覆盖」检测失效。
16. ✅ **[已修复]** `webdav` 文件被「移出」(A6 已改为明确拒绝)到本地相册后，`deleteMediaByIds(purge)` 会去删远端（因为 storage 仍是 webdav）——与用户「已移走」的认知相反。
17. ✅ **[已修复]** 分片会话每用户 8 个的检查是「先读目录再判断」（read-then-check），并发 init 可突破；会话只按目录 mtime 6h 清扫，每 6h 传一片即可永久保活。

---

# 三、DO 与可用性风险（非漏洞，值得改）

- ✅ `media-days` 生成最多 31 个按日 `CASE` 表达式、`media-timeline` 全库 `GROUP BY`，每次请求都全表聚合(已加 5s 分桶缓存)，大库下是稳定 CPU 消耗点（`/media` 匿名搜索有 `searchRatePerMin`，这两个没有）。
- ✅(部分:已登录用户按账户计数/封禁,游客仍按 IP;令牌过期与恶意重试仍同计) `hd/guard.ts` 的批量访问检测与封禁只按 IP（`distinct` 无 user 维度），NAT/公司出口正常浏览大相册（查看器预取）会误封整段共享 IP；`hdStrike` 的 20 次拒绝也把「90s 令牌过期重试」算进去。
- ✅ `/s/<token>` 对**有效**令牌零限流（仅无效令牌按 IP 计数），单链接可被无限整包下载。(已加单链接并发流上限 6)
- `statusCache` 为模块级 5s 缓存，多实例不一致（文档已声明单实例部署）。
- ✅ `GET /security/watermark?code=` 每次全表载入 users 再逐个比较短码（admin 可用，用户量大时 CPU 放大）。
- ✅ `listBlocklist()` 无分页，黑名单大时一次返回全部行。
- ✅ `config.int()/num()` 是「部分解析 + 区间钳制」：`MAX_UPLOAD_MB=0abc`/`-1` → `0` = **不限**；`MIN_FREE_DISK_MB=-1` → 关闭磁盘检查；`MEDIA_BUDGET_MB=0abc` → 关闭内存预算；`flag()` 对拼错值（`ture`）静默为 false（关闭转码/压力保护）。没有任何启动告警。
- ✅ `router.ts` 无任何 IP 头时回落 `"local"`。(A4 已取消)
- 登录用户名维度锁定 20 次/10 分钟可被用来锁死真实管理员（`trustedSources` 只救「曾成功登录过的 IP」）。

---

# 四、属刻意设计 / 文档已声明（不算 bug）

- `/stream` 防护靠 `Sec-Fetch-Dest`/Referer，可伪造 → 公开相册视频实际可下载（§4.3 已承认）。
- 全局下载密钥可读任意文件（含私有）——密钥即 master key，admin 签发。
- 游客 `GET /share/:token` 返回 `hiddenChildCount/hiddenTotal`（明确告知「还有多少未分享」）。
- HD 令牌里的 `w` 只是默认值，`?w=` 可改档（§803/§1049 明确列出）。
- `/media/:id/file` 无 `original` 时返回 preview webp；`shareOk` 显式拒绝 `file`。
- `MAX_UPLOAD_MB=0` / `UPLOAD_CHUNK_MB=0` 表示关闭；`plain_key` 单文件密钥明文存库；`PGS_TOKEN` 不受服务器绑定限制。
- 单实例部署、内存态限流/状态（文档多处声明）。
- WebDAV 挂载默认 `readonly=true`（所以 A3 需要先关只读）。
- 挂载目录扫描按路径跳过黑名单；改名/移动后可绕过（路径式设计的固有限制）。
- `zip-slip`/绝对路径/`__MACOSX` 过滤、ZIP 真 stored+AE-2、`/s/<token>` 的文件名只取 DB 字段、任务串行泳道、打包创建与执行两次重算计划 —— 实现正确。

---

# 五、优化与新增功能建议

**安全/权限**
1. ✅ `resolveTarget` 统一接 `visibleIds(user)`（上传/抓帧/直链/导入/抓取全部走同一处），并校验 `album.readonly` 对 webdav 也生效。
2. ✅ `corrupt/purge` 改成 `media.purge`，或把 `purgeCorrupt` 的物理删除限制为 `local` 且要求 `media.purge`；对 `webdav` 只允许「删除记录 + 加黑名单」，不要删远端。
3. ✅ 客户端 IP：`TRUST_PROXY=0` 时不读 XFF；并且**取消**无头回落 `"local"`（改成「按 Cookie/会话计」或直接拒绝），对 `X-Real-IP` 增加「仅当 peer 是私网/本机」的判定（可通过 `PUBLIC_BASE_URL` 必须配置来强制）。
4. ✅ 入口暗号：加入「全站失败总配额 + 指数退避 + 按 Cookie/IP 双维度」，或改成「暗号 + 服务器下发的一次性 nonce」，避免纯 IP 计数。
5. ✅ 打包链路：`hasPassword` 与真实 `aes` 必须同源（解不出密码就让任务失败并告知）；打包与 `sharedAlbumIds` 统一用「只含 public 子相册」还是「含可见子相册」，一处定义。
6. ✅ 打包下载端做「可见性复查」（对比创建时的 owner 与当前权限），或在 DTO 上明确标注「快照式分享，改权限不失效」。
7. ✅ `ADMIN_PASSWORD` 占位符检查复用 `isPlaceholderSecret()`；`/health/ready` 里带上 `assertSecureConfig` 的结果，让编排层能看到「配置不安全」。
8. ✅ `syncEnvAdmin` 遇到同名 API 账户时**报错**而不是接管（与「改名冲突拒绝启动」保持一致）。

**健壮性**
9. ✅ webdav 的 rename/move 要么实现远端 `MOVE`，要么直接拒绝并提示「WebDAV 相册不支持改名/跨相册移动」——不要静默只改库。
10. ✅ 上传/直链/分片统一成「全局并发信号量 + 下载过程周期性磁盘复查 + 每人配额」；`limiter` 提到模块级。
11. ✅ 抽帧成品加「每用户/全局条目数与字节上限」，超限直接拒绝新的抽帧请求。
12. ✅ `corrupt` 自动清理默认值改保守（例如 0=不自动），并对 webdav/ext 一律只加黑名单。
13. ✅ 转码 `prepare` 加 per-IP/全站配额（与 HD 令牌同一套 guard），或要求登录。

**功能**
14. 相册级 ACL（现在只有 public/private 两档 + 称号），至少支持「把某个私有相册授权给指定账号/访客组」——这能顺带解决 1.1 类问题的产品需求。
15. ✅ 「移动/复制到…」对跨存储统一语义（复制 vs 移动），并在 UI 明确「WebDAV 只读」。
16. 分享链接支持「随时失效/绑定 IP/次数上限」，以及到期前的提醒。
17. ✅ 大库优化：`media-days`/`media-timeline` 加缓存或物化统计表；`/status` 已有 5s 缓存可复用同一套 `asyncCache`。
18. ✅ 压缩包解压：`autoSub` 加「目录数量上限」与「只建一层」选项。
19. ✅ 处理失败文件的「重试/清理」提供可见的审计日志（谁在什么时候物理删了什么）。

---

# 六、已审且未发现问题的部分（避免误报）

- **SSRF**：`media/ip-guard.ts` 覆盖 v4 保留段、v6 映射/兼容/NAT64/6to4/Teredo/ULA/链路本地/组播；`fetch-url.ts` 逐跳解析并**把已校验 IP 固定到连接上**（`lookup` 覆写），不会 DNS 重绑定；重定向每次重新校验；限制 5 跳。
- **路径穿越**：`cleanRel`/`splitKey`/`davRootPath`/`encodePath`、`localAbs`/`localDriver`/`localAbsOrNull`（三处规则一致，禁止穿出 `DATA_DIR`）、分片 `ID_RE=^[a-f0-9]{24}$` + `index` 范围校验、`safeName`/`normalizeNewFilename`、prompt 的 `isPromptId`、ZIP 解压的 zip-slip/绝对路径/`__MACOSX` 过滤 —— 均无可利用穿越。
- **原文件保护**：`/media/:id/file` 无 `original` 时给 preview webp；`/f/:id?key=` 单文件密钥只对本文件有效（换 id → 403）；`shareOk` 显式拒绝 `file`；`stream` 先校验可见性再看播放令牌（相册转私有后旧流地址立刻 404）。
- **在线分享**：`sharedAlbumIds` 只递归 `visibility==="public"` 的子相册（私有子相册及其子树不分享）；每个请求复查「目标仍在分享范围内」；无效令牌按 IP 限流；过期惰性清除。
- **打包实现**：ZIP 真 stored、AE-2、Zip64 自动、密码不外泄（DTO 白名单）；隐藏文件路径只取 `cleanEntry`；`/s/<token>` 的文件名只取 DB 字段，URL 段不参与路径拼接。
- **黑名单**：`media.purge` 才可彻底删除；只读挂载按「最深覆盖挂载」判定（避免登记被删后误放行）；`pruneMissingBlocked` 只认 `ENOENT/ENOTDIR`。
- **收藏/公告/相似**：收藏全链路按 `userId` 过滤且写前 `getVisible`；公告发布/编辑/删除都要 `notice.publish`，Markdown 渲染转义并拒绝 `javascript:`；相似结果按 `visibleIds` 过滤。
- **设置**：`GET/PUT /settings` 都要 `settings` 权限；`patchSite` 逐字段白名单+范围校验；`publicSite` 已剥离 `gate.sequence`。
- **图片生成**：13 条路由全要 `imagegen`，创建任务另需 `upload`；并发/轮数/参考图数量都有硬上限；参考图路径服务端生成 + 账户隔离；结果归属按账户。
- **用户管理**：`assertAdminTarget` 防垂直越权（非 admin 只能操作/授予更低称号）；env 管理员不可改角色/密码/禁用/删除；重置密码自增 `tokenVersion` 立即踢掉旧令牌；用户名大小写不敏感唯一。
- **env 解析**：`int()/num()` 对 `NaN` 一律回落默认值，不存在「NaN 让限流失效」；`HD_CONCURRENCY=0` 会被钳到 1 而不是 0。
- **无 debug/后门路由**：`grep debug|NODE_ENV|impersonat` 在 `src/server/api/*` 零命中；`skipAuth` 仅 `POST /auth/login`。

# 七、文档不一致（不影响安全，建议同步）

1. ✅ `project.md` §5 把 `pgs_settings` 的 key 写成 `imagegen/permissions/site`，漏了 `webdav`。
2. ✅ `project.md:699` 称生图 `baseUrl`「仅 `settings` 权限可配置」，实际是 `imagegen` 权限（两者默认都是 admin）。
3. ✅ `project.md:238` 称 WebDAV「不会把凭据降级到明文竞速」，实际 https 失败会回退 http 并明文发 Basic（见 A16）。
4. ✅ `project.md:718` 未说明 `GET /media/:id/similar` 的 `total/indexed` 是**全库**口径（见 A17）。
5. ✅ `router.ts#clientIp` 的注释与实现矛盾（注释：不读 XFF；实现：无 X-Real-IP 时读 XFF 末段）。
6. ✅ `§4.5` 与 `§8.7` 对 `status/corrupt/purge` 的权限描述互相冲突（见 A2）。
7. ✅ CLI 头注释写「Node 20+」，`project.md` 与 `package.json engines` 是 22+。

