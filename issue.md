# PicGalleryServer v1.6.0 测试与问题探索报告(issue.md)

> 测试对象:`DMing623/PicGalleryServer`,commit `fd3899b`(v1.6.0)。
> 测试方式:读 `project.md` 定位模块 → 跑项目自带检查与测试套件 → 起一个真实实例(PostgreSQL,生产模式 `next start`),按 6 种称号 + 游客实际创建账号做黑盒越权、信息泄露、输入模糊、CLI 测试。
> 标记说明:**【已复现】** = 在运行实例上实际验证过;**【代码审阅】** = 仅从代码推断,未实际利用。
> 严重度:High / Medium / Low / Info。

---

## 0. 总览

| # | 严重度 | 标题 | 状态 |
|---|---|---|---|
| H1 | High | `upload-url` 的 SSRF 防护可被 IPv4 映射 IPv6 地址绕过 | 已复现 |
| H2 | High | `album.manage`(策展人)删除相册 `media=delete` 会物理删除全部文件,绕过 `media.purge` 与「删除可反悔」 | 已复现 |
| H3 | High | `album.manage` 可修改挂载相册的 `readonly` / 可见性,绕过 `album.mount`,间接获得宿主机目录写权限 | 已复现 |
| M1 | Medium | 把 `users` 权限下放给低称号后,可创建/提升/重置比自己更高称号的账户(admin 以下全部可被接管) | 已复现 |
| M2 | Medium | 写操作缺少对象级可见性校验(`PATCH /media/:id`、`/media/batch`、`PATCH /albums/:code` 等),自定义权限矩阵后可编辑/公开看不见的私有资源 | 已复现 |
| M3 | Medium | 登录失败限流先于密码校验:任何人可锁死任意账户(含 env 管理员),正确密码也被拒,Basic/CLI 同样受影响 | 已复现 |
| M4 | Medium | 视频「原文件保护」可被伪造请求头绕过,游客可完整下载原视频 | 已复现 |
| M5 | Medium | 分片上传会话全局上限 200,单个 uploader 即可占满,所有人(含管理员)6 小时内无法分片上传 | 已复现 |
| M6 | Medium | CLI 把已保存的令牌发给任意 `PGS_URL`;保存的 `url` 从不被读取 | 已复现 |
| M7 | Medium | 无服务端令牌吊销:`logout` 不使令牌失效,30 天内被盗令牌一直可用;`/auth/password` 校验旧密码无限流 | 已复现 |
| L1 | Low | 含 NUL 字节 / 非法时间 / 非法游标等输入触发 500(含未登录可达接口) | 已复现 |
| L2 | Low | 存在性泄露:`/f/:id?key=错误` 对私有文件返回 403,对不存在返回 404;相册 `coverId` 可暴露私有媒体 id | 已复现 |
| L3 | Low | `/auth/login`、`/auth/me` 返回内部字段 `tokenVersion` | 已复现 |
| L4 | Low | 游客可见 `hasNote`;任意登录用户可用 `includeFailed=1`(与注释「仅管理」不符) | 已复现 |
| L5 | Low | 用户名大小写变体可共存(`admin` / `ADMIN`);密码无强度要求;密码允许 NUL | 已复现 |
| L6 | Low | `TRUST_PROXY=0` 下 IP 来自客户端可控的 `X-Real-IP`:限流可绕过,也可「栽赃」他人 IP | 已复现(文档已声明) |
| L7 | Low | 单文件密钥明文入库,与 `keys.ts` 头部注释「只保存 SHA-256 哈希」不符 | 代码审阅 |
| L8 | Low | HTML 页面无 CSP/HSTS;`COOKIE_SECURE` 默认 false | 已复现 |
| L9 | Low | CLI 细节:密码/令牌走命令行参数、对非幂等 POST 自动重试、错误凭据在公开接口上静默降级为游客 | 已复现/代码审阅 |
| L10 | Low | SSRF 其它薄弱点:DNS 重绑定(校验与连接两次解析)、混合 A 记录、IPv6/保留网段列表不完整 | 代码审阅 |
| I1 | Info | 自带测试套件在无 ffmpeg/离线素材环境下的断言不稳 | 已复现 |
| I2 | Info | 首次 `npm run build` 曾出现一次 `Failed to collect page data for /_not-found` | 未能稳定复现 |

通过项见 §4。

---

## 1. 测试环境与基线

- Node v22.23.4,PostgreSQL 与 SQLite 两种驱动均测;无 ffmpeg(视频抽帧/转码类用例无法覆盖)。
- 静态检查:`check-config`、`check-docs`、`test-unit`(74 项)、`tsc --noEmit`、`eslint .` **全部通过**。
- `npm run build` 通过(Turbopack 有 3 条「Dynamic filesystem access」警告,见 I2 备注)。
- 自带套件 `node scripts/test-matrix.mjs`(PG + SQLite):e2e 563 通过 / 1 失败(见 I1,非产品缺陷);cli 88/88;hd 97/97;media 37/37;重启持久化通过;服务日志无未处理异常。
- 本报告额外编写的黑盒脚本:默认权限矩阵(游客 + 6 称号 × 40 个接口)的路由级访问控制 **无错配**(10 个"不一致"全部是 handler 内的二次校验,如批量接口、旧密码错误、挂载路径白名单,属预期)。**路由层 `access` 声明本身是可靠的,下面的问题都出在 handler 内的对象级/二次授权、输入校验与设计层面。**

---

## 2. 问题详情

### H1 `POST /media/upload-url` 的 SSRF 防护可被 `::ffff:` 映射地址绕过 【已复现】

- **位置**:`src/server/media/fetch-url.ts` → `isPrivateAddress()` / `assertPublicHost()`
- **所需权限**:`upload`(默认 uploader 及以上)
- **原因**:`new URL("http://[::ffff:127.0.0.1]/")` 的 `hostname` 会被规范化为 `[::ffff:7f00:1]`(十六进制形式)。代码对 `::ffff:` 前缀只做 `isPrivateAddress(v6.slice(7))`,切出来是 `7f00:1`,既不是合法 IPv4 也不匹配任何 IPv6 规则 → 判定为"公网"。
- **复现**(本机起 `python3 -m http.server 8099 --bind 127.0.0.1` 放一张 gif):

  ```
  POST /api/v1/media/upload-url   (Bearer <uploader token>)
  {"url":"http://[::ffff:127.0.0.1]:8099/internal.gif","album":"<code>"}
  ```

  | URL | 结果 |
  |---|---|
  | `http://127.0.0.1:8099/…`、`localhost`、`[::1]`、`0:8099`、`127.1`、`169.254.169.254` | 422(被拦,正确) |
  | `http://[::ffff:127.0.0.1]:8099/internal.gif` | **200 created,内网图片被抓取并入库** |
  | `http://[::ffff:7f00:1]:8099/internal.gif` | **200 created** |
  | `http://[0:0:0:0:0:ffff:7f00:1]:8099/internal.gif` | **200 created** |

  内网服务器日志出现 3 次 `GET /internal.gif`。
- **影响**:能读取任意内网/本机可达的"图片/视频"资源(并入库后可从相册下载),并可通过响应差异做内网端口探测;经 302 重定向同样可用(每一跳都走同一函数)。
- **建议**:
  1. 对 IPv6 先用 `net.BlockList` / 地址解析库规范化,把 `::ffff:0:0/96`、`64:ff9b::/96`、`2002::/16`、`::/128`、`fe80::/10`(当前只匹配 `fe80` 前缀,`fe81`–`febf` 漏判)、`fc00::/7` 统一还原为 IPv4 后再判;
  2. 连接时用 `lookup` 解析出的 IP 直连(自定义 `dispatcher`/`lookup`),避免"校验一次、fetch 再解析一次"(见 L10);
  3. 补上 `192.0.0.0/24`、`192.0.2.0/24`、`198.18.0.0/15`、`198.51.100.0/24`、`203.0.113.0/24` 等保留网段。

### H2 策展人删除相册时可物理销毁文件,绕过 `media.purge` 与「删除可反悔」 【已复现】

- **位置**:`src/server/api/albums.ts` `DELETE /albums/:code`(权限 `album.manage`,默认 curator)→ `albums.ts#deleteAlbum` → `deleteMediaByIds(…, true, …)`
- **原因**:`media=delete` 分支对受管相册硬编码 `purge=true, block=false`,并且 handler 只对"挂载相册"额外检查权限,没有检查 `media.purge`。
- **复现**:
  1. curator 创建相册,admin 上传 `precious.jpg`;
  2. `DELETE /media/<id>?purge=1`(curator)→ **403**(符合 `media.purge` 仅 admin);
  3. `DELETE /albums/<code>?media=delete`(curator)→ **200**;
  4. 磁盘上整个相册目录消失,`find` 找不到文件,`/blocklist` 没有对应条目,`GET /media/<id>` → 404。**数据不可恢复。**
- **影响**:项目核心卖点"删除可反悔 + 物理删除仅 admin"被一个低一档的权限整体绕过;一个被盗/恶意的 curator 账号可无痕销毁所有受管相册的原图。
- **建议**:`media=delete` 或 `purge=1` 时要求 `media.purge`;否则降级为"文件移入黑名单/移交父相册";并在 `project.md §4.5` 里明确 `album.manage` 的破坏范围。

### H3 `album.manage` 可改挂载相册的 `readonly` / 可见性 / 名称 / 层级,等于拥有部分 `album.mount` 能力 【已复现】

- **位置**:`PATCH /albums/:code`(`album.manage`)→ `albums.ts#updateAlbum`;该函数对 `kind==="mounted"` 不做任何额外权限判断(`DELETE` 才有)。
- **复现**:admin 挂载 `/tmp/sec-mount/lib`(默认只读)→
  1. editor 重命名挂载文件 → 403(只读保护生效);
  2. **curator `PATCH {"readonly":false}` → 200**;
  3. editor 重命名成功,宿主机目录里文件真的变成 `hacked.webp`;
  4. uploader 上传到该挂载相册成功,宿主机目录出现 `dropped-by-uploader.jpg`;
  5. curator 还能把挂载相册改成 `public`(把宿主机目录内容公开给游客)。
- **影响**:`readonly` 是管理员给宿主机目录设的安全边界(`album.mount` 默认仅 admin),却能被 curator 一键撤销,之后 editor/uploader 可改名、移动、写入宿主机文件。
- **建议**:对 `kind==="mounted"` 的 `readonly` / `visibility` / `parent` / `cascade` 修改要求 `album.mount`;或把 `readonly` 从 `PATCH` 的 `album.manage` 字段中拆出。

### M1 下放 `users` 权限 → 垂直越权(只有 admin 受保护) 【已复现】

- **位置**:`src/server/api/admin.ts` `assertAdminTarget()` 只保护 `admin`。
- **复现**:admin 通过 `PUT /permissions` 把 `users` 授予 `curator` 后,curator:
  - `POST /users {role:"manager"}` → **201**(创建比自己高的称号);
  - `PATCH /users/<u_manager> {password:"…"}` → **200**,随后用新密码**成功登录为 manager**(接管更高称号账号);
  - `PATCH /users/<viewer> {role:"manager"}` → 200;`PATCH … {disabled:true}` 禁用 manager → 200。
- **影响**:矩阵允许下放 `users`(`perms.ts` 仅禁止"仅 admin"项),下放后实际等于"可成为 manager 及以下任意称号",而 manager 拥有 `original`、`status`、`notice.publish`。UI 没有任何提示。
- **建议**:加规则"操作者只能创建/修改/禁用/重置**严格低于自己**称号的账户,且只能授予严格低于自己的称号";或在权限管理页把 `users` 标为"仅 admin"。

### M2 写操作缺少对象级可见性校验 【已复现】

- **位置**:`media/service.ts#updateMedia`、`batchAction`(move / reprocess / delete);`albums.ts#updateAlbum`、`deleteAlbum`。只有 `DELETE /media/:id`、`POST /media/:id/reprocess`、`frame` 调用了 `getVisible()`。
- **前提**:管理员自定义矩阵,例如收回 editor/curator 的 `browse.private` 但保留 `media.edit` / `album.manage`(界面允许保存,返回 200)。
- **复现**(editor 无 `browse.private`):
  - `GET /media/<私有id>` → 404(看不见);
  - `PATCH /media/<私有id> {note, filename}` → 返回 **404**,但**写入已生效**(admin 看到文件名与备注被改);
  - `POST /media/batch {action:"move", ids:[私有id], album:<公开相册>}` → 200,**游客随即可读该文件**(私有文件被公开);
  - curator `PATCH /albums/<私有相册> {visibility:"public"}` → 200,游客可访问原私有相册。
- **影响**:权限矩阵的"不可见即不存在(404)"约束被写接口绕过;`PATCH` 先写后因 `mediaDetail` 抛 404,调用方会误以为失败。
- **建议**:写接口统一先 `getVisible()` / `resolveAlbum()`;或在 `normalizeMatrix` 里强制 `media.edit / media.delete / album.manage / upload ⊆ browse.private`。

### M3 登录限流导致账户锁定型 DoS 【已复现】

- **位置**:`auth.ts#verifyCredentials` 先 `checkUserRate(username)` 再看缓存/密码;阈值 20 次/10 分钟/用户名。
- **复现**:对 `u_uploader` 用不同来源 IP 发 22 次错误登录 →
  - 正确密码 `POST /auth/login` → **429「该账户失败次数过多」**;
  - 正确密码的 Basic 请求(CLI/脚本)→ **429**。
  env 管理员同理(用户名固定、默认就是 `admin`)。
- **影响**:匿名攻击者可持续让管理员无法登录和使用 CLI(已有会话令牌不受影响)。
- **建议**:限流只对"错误凭据"生效(先校验密码再决定是否拒绝),或改为渐进延迟/验证码;对 env 管理员加例外通道;结合 L6 的 IP 可信问题。

### M4 视频原文件保护可被伪造头绕过 【已复现】

- **位置**:`files.ts#looksLikeMediaElement` + `verifyStreamToken`。
- **复现**:游客拿 `GET /media/<id>` 返回的 `streamUrl`(含 `t=` 令牌):
  - 直接 `curl` → 403 `stream_forbidden`;
  - 加 `Sec-Fetch-Dest: video`(或同源 `Referer`)→ **200,返回 300032 字节,与原文件逐字节一致**。
  - 另:`clampOpenRange` 只钳制开放式 Range,显式闭合 Range(`bytes=0-N`)与无 Range 都返回完整文件。
- **影响**:`README`/`project.md §4.3` 写"原图/原视频必须带下载密钥",而公开相册里的视频任何人用一行 `curl -H 'Sec-Fetch-Dest: video'` 即可取原片;`original` 权限/下载密钥对视频等于无效。文档虽注明"不是 DRM",但表格仍把游客/其它称号列为"封面图/同游客规则"。
- **建议**:要么在文档里把视频明确归类为"公开即可下载";要么让令牌绑定会话/IP/Cookie 且服务端只提供转码后的低码率流(无 ffmpeg 时直接拒绝),并对闭合大 Range 做总量限速。

### M5 分片上传会话被单用户占满 【已复现】

- **位置**:`media/chunks.ts` `MAX_SESSIONS = 200`(全局),`initChunked` 无按用户配额、无预占。
- **复现**:uploader 连续 `POST /media/upload/init`(size=1000)直到 429(本次 195 个),随后 manager、**admin** 的 init 均返回 429「同时进行的分片上传过多」。会话要 6 小时无活动才会被清理。
- **影响**:任意 uploader 可在 6 小时内让全站无法分片上传(Cloudflare 100MB 限制下等同无法上传大文件)。
- **建议**:按用户限制并发会话(如 ≤5),过期时间缩短到 30–60 分钟,init 时只数该用户的会话。

### M6 CLI 令牌会发送给任意 `PGS_URL` 【已复现】

- **位置**:`cli/pgs.mjs` 第 89–117 行:`BASE` 来自 `--url`/`PGS_URL`/默认 `127.0.0.1:3000`;`TOKEN` 来自 `readCredFile()?.token`;`credentials.json` 里保存的 `url` **从未被读取或比对**。
- **复现**:`pgs login --url http://127.0.0.1:4100` 后,执行 `PGS_URL=http://127.0.0.1:9999 pgs status`,抓包服务收到完整 `Authorization: Bearer eyJ…`。
- **影响**:误配/被篡改的 `PGS_URL`(或钓鱼脚本)会拿走 30 天有效的令牌;同时 `login` 到非默认地址后,后续不带 `--url` 的命令会连到 `127.0.0.1:3000` 并报 `fetch failed`,体验错误。
- **建议**:令牌连同其 `url` 保存,使用时 `BASE` 不等于保存的 url 就不发送令牌(或要求显式 `--token`);未指定 url 时默认使用保存的 url。

### M7 令牌无法吊销;旧密码校验无限流 【已复现】

- `POST /auth/logout` 只清 Cookie,令牌是无状态 HMAC,`logout` 之后同一个 Bearer 仍然有效(测试结果:logout 后 `/auth/me` 仍返回 `u_editor`)。CLI 的 `pgs logout` 也只是删本地文件。被盗令牌只能靠"改密码/管理员重置"(`tokenVersion`)作废,最长 `SESSION_DAYS`(默认 30 天)。建议加 `POST /auth/logout-all`、按设备会话表,或短期 access token + refresh。
- `POST /auth/password` 对 `oldPassword` 错误无任何限流:同一令牌连续 40 次错误全部返回 403(没有 429)。持有被盗会话的人可以在线爆破用户当前密码。另外"旧密码错误"返回 **403**,前端容易当作"无权限"处理,建议 400/401。
- 修改密码后当前令牌立即失效(符合预期,但响应里没有提示需重新登录)。

---

### L1 输入校验:NUL 字节与非法值导致 500 【已复现】

未登录即可触发(日志会被 PG 报错刷屏,且 5xx 可能触发监控告警):

| 请求 | 结果 |
|---|---|
| `POST /auth/login {"username":"a\u0000b",…}` | 500 |
| `GET /media?q=a%00b` | 500 |
| `GET /media/a%00b`、`/media/a%00b/thumb`、`GET /f/a%00b` | 500 |
| `GET /media?cursor=<base64url ["2020","x"]>` / 含 NUL 的 id | 500 |
| `GET /media?from=-271821-04-20T00:00:00Z`、`to=+275760-09-13T00:00:00.000Z` | 500 |
| `GET /api/v1/media/%E0%A4%A`(非法 `%` 转义) | 500,`text/plain`(Next 层,未走 `match()` 里已有的 400 处理) |

登录后:`PATCH /media/:id` 的 `note`、`POST /albums` 的 `description`、`POST /notices`、`PUT /settings.siteName`、上传文件名含 `\u0000` 同样 500。
**建议**:在 `http.ts` 的 `str()`/`readJson` 与 query 解析处统一剔除或拒绝 `\u0000`;游标时间戳做范围与格式校验;`fail()` 里把 PG `22021/22P05/22007/22008` 映射为 400。

### L2 存在性泄露 【已复现】

- `GET /f/<存在的私有id>?key=aaaaaaaaaaaaaaaaaaaaaaaa` → **403 invalid_key**;`GET /f/<不存在id>?key=…` → **404**。`serveMedia` 先按 key 校验再做可见性判断,违反"不可见资源一律 404"(`project.md §4.2`)。
- `PATCH /albums/:code {cover:<任意媒体id>}`(`album.manage`)不校验媒体是否存在/属于该相册/是否私有;公开相册 DTO 会把 `coverId` 原样返回给游客(测试中游客拿到了私有文件 id,缩略图虽然 404,但 id 与上一条组合即可确认其存在)。

### L3 `tokenVersion` 外泄 【已复现】

`/auth/login` 与 `/auth/me` 的 `user` 直接序列化 `AuthUser`,含 `tokenVersion`(`{"id","username","role","tokenVersion":0}`)。无直接利用面,但属内部字段;建议输出 DTO 白名单。

### L4 小的信息/权限不一致 【已复现】

- 列表项 `mediaDto.hasNote` 对游客也返回(`pubpic.jpg:true`),游客可知道哪些公开文件被管理员写过备注(备注内容本身未泄露,搜索侧信道已正确封堵)。
- `GET /media?includeFailed=1` 任何登录用户(viewer 也可)生效,而代码注释写"仅管理员/管理者可显式查看失败记录"。

### L5 账户体系细节 【已复现】

- 用户名唯一性区分大小写:admin 可创建 `ADMIN`(role viewer)成功(201)。限流键是小写,登录匹配是大小写敏感,存在冒充/钓鱼与限流错位风险。建议存储规范化小写并建唯一索引。
- 密码仅要求 ≥8 位,无常见弱口令检查(env 管理员只有 5 个黑名单词);创建用户时允许密码含 `\u0000`(201)。
- `POST /auth/password` 允许新密码与旧密码相同。

### L6 客户端 IP 可信问题(文档已声明,仍建议加固) 【已复现】

`router.ts#clientIp`:`TRUST_PROXY=0` 时直接信任请求里的 `X-Real-IP`。验证:
- 每个请求换一个伪造的 `X-Real-IP`,登录/搜索/密钥/HD 的按 IP 限流全部失效(M3 的 22 次失败就是这样发出的);
- 反过来,攻击者对 `X-Real-IP: <受害者IP>` 连续 10 次失败登录,受害者 IP 即被锁 10 分钟(第 10 次起 429)。HD 异常访问封禁同理。
- 常见反代(例如 Caddy 默认配置)**不会**覆盖客户端自带的 `X-Real-IP`,按文档里 nginx 配置之外的部署很容易踩坑。
- 另:`FAIL_MAP_MAX=10000` 的失败计数表满后淘汰最旧项,攻击者可用大量不同用户名挤掉 `admin` 的计数,绕过用户维度限流(代码审阅)。
- **建议**:默认忽略 `X-Real-IP`,仅当显式 `TRUST_PROXY>0` 才读取反代头;在文档/启动日志里提示。

### L7 单文件密钥明文存储 【代码审阅】

`keys.ts` 头部注释:"数据库只保存 SHA-256 哈希与提示,明文仅在创建时返回一次";但 `createFileKey` 把 `plainKey` 明文写入表(产品上为了"管理员可随时查看链接")。数据库泄露/备份泄露 = 所有永久单文件密钥可直接下载原图。建议更新注释/文档,并可选用服务端密钥加密(AES-GCM,密钥来自 `secret.key`)存储。

### L8 安全响应头 【已复现】

HTML 页面没有 `Content-Security-Policy`、`Strict-Transport-Security`(只有 SVG 图标有 CSP);`COOKIE_SECURE` 默认 `false`,HTTPS 部署若忘记设置,会话 Cookie 不带 `Secure`。建议生产(`NODE_ENV=production` 且 `PUBLIC_BASE_URL` 为 https)时默认开启 `Secure`,并加基础 CSP。

### L9 CLI 细节

- `user add <名> --pw 密码` 只能走命令行参数(出现在 `ps`/历史里),`login` 有 `--password-stdin` 而 `user add/set` 没有;`--token` 同理。【代码审阅】
- `call()` 对 5xx/网络错误/超时自动重试,包括非幂等的 `POST /albums`、`POST /users`、`POST /keys`:超时但服务端已成功时会产生重复相册。【代码审阅】
- 公开接口(如 `/albums`)带错误的 Basic 凭据时服务端返回 **200 + 游客视图**,CLI 不报错(例:`GET /auth/me` + 错误 Basic → `{"user":null}`),用户会误以为"登录成功但没有私有相册"。建议 `Authorization` 头存在但无效时返回 401。【已复现】
- `pgs album info <a1>` 等子命令把参数直接拼进 URL 路径(未 `encodeURIComponent`),`../` 会被 `fetch` 规范化(自伤型,低危)。【已复现】
- CLI 对 `http://` 的明文警告只在 Basic 密码场景出现,Bearer 令牌发往远程 `http://` 时无警告。【代码审阅】

### L10 SSRF 的其它薄弱点 【代码审阅】

- `assertPublicHost` 解析一次,`fetch(url)` 内部再解析一次(DNS 重绑定 TOCTOU)。
- 仅当"全部解析结果都是内网"才拒绝:攻击者域名同时返回公网 A + `127.0.0.1` 即可通过校验,实际连接可能落到内网地址。
- 这些与 H1 同一处修复(自行解析 → 校验 → 用该 IP 连接,并带上 `Host`/SNI)。

---

### I1 自带测试套件在特定环境下的不稳 【已复现】

- `node scripts/fetch-samples.mjs --offline` 后跑 e2e:`mount` 章节因 `nasaImgs[0]` 为 `undefined` 抛 `TypeError: The "src" argument must be of type string…`(`scripts/test-e2e.mjs:1318`),整个章节中断而不是 `skip`;同时两条 NASA 元数据断言失败。
- 有 NASA 图片但没有 ffmpeg/视频素材时:`挂载相册 mediaTotal 含子孙`(`test-e2e.mjs:1401`)断言 `mediaTotal >= 5`,而没有视频只会有 4 个文件,PG 与 SQLite 各失败 1 项。该断言应随 `tinyVideo` 动态调整。
- 这两处不是产品缺陷,但让"本机一键测试"在无 ffmpeg 环境下无法全绿。

### I2 构建相关观察 【未能稳定复现】

- 全新克隆后、未设置 `DATABASE_URL` 的第一次 `npm run build` 报 `Failed to collect page data for /_not-found`;删除 `data/`、`.next` 再构建两次均成功。怀疑是 3 个 worker 同时初始化 `./data/pgs.sqlite`(构建期会在 `./data` 下创建 SQLite 文件)的竞态,CI 因显式设置 `DATABASE_URL` 而回避。建议构建期完全不初始化数据库(`isBuild` 判断已存在于 `secret.ts`,可复用)。
- Turbopack 有 3 条 `Dynamic filesystem access causes tracing of the whole project` 警告(`files.ts` 里的 `createReadStream(resolved.filePath…)`),可按提示加 `/*turbopackIgnore: true*/`,避免产物追踪整个项目。

---

## 3. 建议的修复优先级

1. **H1、H2、H3**:均可在 1 个提交内修复(IP 归一化 / `media.purge` 校验 / 挂载相册属性需 `album.mount`)。
2. **M1、M2**:要么补对象级校验与"严格低于自己"规则,要么在 `normalizeMatrix` 里加入一致性约束并在权限管理页提示。
3. **M3、M5、M6、M7**:账户锁定逻辑、分片会话配额、CLI 令牌绑定 URL、令牌吊销。
4. **L1**:统一输入清洗,避免未登录 500。
5. 文档同步:`project.md §4.2/§4.3/§4.5`、`keys.ts` 注释、README 的"原视频必须带密钥"表述。

## 4. 已验证没有问题的部分(通过项)

- 路由级访问控制:游客 + viewer/uploader/editor/curator/manager/admin 对 40 个受保护接口的 401/403 与默认矩阵完全一致;`admin` 不可降权/禁用/删除自己与 env 管理员;`assertAdminTarget` 防止非 admin 创建/修改 admin。
- 私有资源对游客:`/media/:id`、`thumb`、`preview`、`file`、`hd-token`、`playback`、`/albums/:code(/status)`、`?album=_unsorted`、搜索、时间线 `/media-timeline`、公开父相册下的私有子相册计数与子相册列表——全部 404/不泄露(`guestBrowse=false` 时也正确清空)。
- 原图保护(图片):viewer/uploader/editor/curator 取 `/f/:id` 只得到预览 webp,manager/admin 得到原图;`storageKey`/`hash` 仅 `album.mount` 持有者可见;备注搜索对游客关闭。
- 角色降级/禁用/改密/管理员重置后,旧 Bearer 立即失效(`tokenVersion` + 用户缓存失效);禁用用户的 Basic 与 Bearer 均失效。
- 上传文件名路径穿越(`../../`、反斜杠、`a/b/../../c`)被剥离,宿主机无越权文件;`dir=` 指向 `/etc`、`..` 逃逸均被 `ALLOWED_MOUNT_ROOTS`/已挂载校验拒绝。
- SSRF:`127.0.0.1`、`localhost`、`[::1]`、`0`、`127.1`、`169.254.169.254`、`[::ffff:a9fe:a9fe]`、`[64:ff9b::7f00:1]` 等被拦(`::ffff:` 映射到回环的写法除外,见 H1)。
- 设置项:`splash.url` 必须 https、`theme.accent/background` 必须 `#RRGGBB`(CSS 注入被拒)、`siteName` 长度限制;Markdown 渲染先转义再替换,仅放行 http/https/mailto/相对路径。
- 请求体:2MB JSON → 413;非法 JSON / 数组体 → 400。
- 分片上传:会话归属校验(他人会话 404)、大小校验、磁盘余量预检存在。
- 自带 CLI 套件 88 项全绿;CLI 凭据文件权限 `0600`;未知参数返回非 0 退出码并提示。

## 5. 复现说明

测试脚本为一次性黑盒脚本(未随仓库提交)。按上文请求序列用 `curl` 即可复现;所有用例只依赖:管理员账号、按 6 种称号各建一个用户、一个公开相册 + 一个私有相册各放一张图片(H3 另需挂载一个目录,H1 另需本机起一个静态文件服务)。
