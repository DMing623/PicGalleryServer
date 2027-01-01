# PicGalleryServer 接口手册(HTTP API + CLI)

> 读者:站点维护者与自动化 agent。目标是**只看本文件 + 一次 `curl`/`pgs` 就能完成上传、删除、建相册、分享、发密钥等操作**,不需要读源码。
> 实现细节(某个文件内部怎么做的)见 `docs/file.md`;模块与文件定位见 `project.md`。
> 与代码冲突时以 `src/server/api/*.ts` 的 `route(...)` 为准(权限列就是 `route` 的第 3 个参数),并回改本文件。

---

## 0. 通用约定

### 0.1 地址与信封

- 所有接口在 `/api/v1` 下(健康检查另有 `/api/health`,见 §19)。`BASE=https://<域名>/api/v1`。
- 成功:`{"ok":true,"data":…}`;失败:`{"ok":false,"error":{"code":"…","message":"…","requestId":"…"}}`。**只有 HTTP 2xx 且 `ok:true` 才算成功**(上传全失败会返回 HTTP 422 + `ok:false`)。
- 每个响应带 `x-request-id`;报障时提供它。
- 请求体:`Content-Type: application/json`(上传接口除外);`JSON_BODY_MAX_KB` 限制(默认 1024)。

### 0.2 认证(三种,任选其一)

| 方式 | 用法 | 说明 |
|---|---|---|
| Bearer 令牌(推荐) | `authorization: Bearer <token>` | `POST /auth/login` 返回的 `data.token`;有效期 `SESSION_DAYS`(默认 30 天);改密码后旧令牌立即失效 |
| 会话 Cookie | 登录时响应的 `set-cookie: pgs_session=…` | 浏览器用;`POST /auth/logout` 清除 |
| HTTP Basic | `-u 用户名:密码` | 适合脚本;失败计入登录限流 |

- **新设备告警**:`POST /auth/login` 会下发长期 Cookie `pgs_device`;脚本反复登录请**保存并回传它**,否则每次都算新设备并产生告警横幅(`pgs` CLI 已自动处理,存于 `~/.config/pgs/devices.json`)。新的 Basic 客户端程序首次调用也会告警。
- 登录失败限流:IP 10 次 / 用户名 20 次 / 10 分钟(429)。
- `POST /auth/logout-all` 使该账户**所有设备**的令牌立即失效(改密码同理)。

### 0.3 入口门禁(游客)

站点默认开启"小游戏/星座暗号"门禁。未登录访问图库类接口会返回 **403 `gate_required`**。豁免:`/auth/*`、`/gate/*`、`/share/*`、`/branding/*`、`/site`、`/health*`,以及 `GET /media/:id/file?key=…`(带下载密钥的原文件直取)。自动化脚本请直接登录,不要试图过门禁。

### 0.4 权限(access)

路由权限 = `public`(无需登录)| `user`(登录即可)| 某个 `Perm`(见下表)。**对象级授权另算**:例如 `GET /albums/:code` 是 public,但看不见的相册照样 404。

| Perm | 默认最低称号 | 含义 |
|---|---|---|
| `browse.private` | viewer | 浏览私有相册、未归类收件箱(等于"全库可见") |
| `original` | manager | 免下载密钥取原图/原视频、打包分享 |
| `original.view` | admin(固定) | 查看器里的"原图原画"(切片),不可授予 |
| `share` | manager | 在线分享、打包分享 |
| `upload` | uploader | 上传、分片、导链、导入需要另加 `album.mount`、视频截图需另加 `original` |
| `media.edit` | editor | 备注/重命名/移动/重新处理/兼容缓存留存 |
| `media.delete` | curator | 删除(默认只排除,进黑名单)、黑名单恢复/清理、损坏文件清理 |
| `media.purge` | admin | 物理删除源文件 |
| `album.manage` | curator | 建/改/删相册、排序、改父级 |
| `album.mount` | admin | 挂载服务器目录/WebDAV、浏览服务器目录、按路径导入、看 `storageKey/hash` |
| `notice.publish` | manager | 发布/编辑/删除通知 |
| `status` | manager | 系统状态、队列、安全事件、损坏文件 |
| `keys` | admin | 下载密钥、单文件密钥 |
| `users` | admin | 用户管理(非 admin 只能操作**严格低于**自己称号的账户) |
| `settings` | admin | 站点设置、图标、门禁配置/撤销 |
| `imagegen` | admin | 生图工作台、Prompt 记录 |
| `perms` | admin(固定) | 权限矩阵 |

管理员可在「设置 → 权限管理」逐项改矩阵;`admin` 恒拥有全部。

### 0.5 分页、ID 与代码

- 媒体列表用**游标分页**:响应 `nextCursor`,把它原样作为下一次 `cursor`;`offset` 与 `cursor` 互斥(传 `offset` 时忽略 cursor)。`limit` 1~200(默认 60)。
- 媒体 id = 12 位 `[a-z0-9]`;相册 code = `alb_xxxxxxxx` / `dir_xxxxxxxx`;任务 id = 约 12 位;分享令牌 = 32 位 base64url。
- 时间一律 ISO-8601 字符串(UTC);日期分组按站点时区(`GET /site` 的 `timezone`)。

### 0.6 常见错误码

| HTTP | code | 含义 / 处理 |
|---|---|---|
| 400 | `bad_request` / `album_not_found` / `webdav_unsupported` / `chunks_missing` | 参数问题;`chunks_missing` 补传缺片后重试 |
| 401 | `unauthorized` | 未登录或令牌失效 |
| 403 | `forbidden` | 缺权限(消息里带 `需要权限: xxx`)、只读挂载、门禁 `gate_required` |
| 403 | `invalid_key` / `hd_token_invalid` | 下载密钥无效、HD 令牌过期(重新取 `hd-token`) |
| 404 | `not_found` | 不存在**或对你不可见**(不区分,防空枚举) |
| 409 | `conflict` / `chunks_missing` | 同名保留、密钥冲突、目标已存在 |
| 413 | `payload_too_large` / `original_use_tiles` / `hd_too_large` | 超过 `MAX_UPLOAD_MB` / 原图需切片 / 解码内存超限 |
| 422 | `upload_failed` | 本次上传全部失败,`error.details` 有逐项结果 |
| 429 | `too_many_requests` | 触发限流,看 `retry-after` |
| 503 | `hd_busy` / 初始化未完成 | 稍后重试 |
| 507 | `insufficient_storage` | 磁盘不足(打包/上传) |

---

## 1. CLI(`cli/pgs.mjs`)完整参考

零依赖,Node ≥22。**CLI 只是 REST 的薄封装,不绕过任何服务端权限**。

### 1.1 安装与认证

```bash
node cli/pgs.mjs help
# 推荐:登录并把令牌存到 ~/.config/pgs/credentials.json(0600,同时保存服务器地址)
node cli/pgs.mjs login --url https://pgs.example.com --user admin --password-stdin
# 或者用环境变量(适合 CI)
export PGS_URL=https://pgs.example.com
export PGS_TOKEN=…          # 或 PGS_USER=admin PGS_PASSWORD=… / PGS_PASSWORD_FILE=/run/secrets/pgs
node cli/pgs.mjs status
```

- 令牌优先于密码;已保存的令牌**只发给它当初登录的服务器**(`--url`/`PGS_URL` 与保存的地址不一致时不发送并告警);显式 `--token` 例外。
- 全局参数:`--url`、`--user`、`--password`、`--password-stdin`、`--token`、`--json`、`-h/--help`、`-v/--version`。`--json` 让列表命令输出原始 JSON 数组。
- 退出码:`0` 成功;`1` 运行错误;`2` 参数/凭据错误。
- 非幂等请求(建相册/用户/密钥等 POST/PATCH)**只在 429 时重试**,不会因超时重复创建。

### 1.2 命令一览(参数即 flag)

| 命令 | 参数 | 说明 |
|---|---|---|
| `login` | `--user`, `--password-stdin`(或 `PGS_PASSWORD`) | 换令牌并保存 |
| `logout` | `--all` | 删本地令牌;`--all` 同时让该账户所有设备失效 |
| `status` | — | 队列/空间/工具 |
| `status queue` | `--watch` | 队列状态,`--watch` 每 2 秒刷新 |
| `update-check` | `--force` | 检测 GitHub `main` 最新镜像版本(`?force=1`,需 `settings` 权限) |
| `album list` | `--tree`, `--parent <code>` | 平铺或树 |
| `album info <code>` / `album status <code>` | — | 详情 / 扫描状态 |
| `album create <名称>` | `--parent <code>`, `--public`, `--storage local\|webdav\|ext` | 默认私有 |
| `album mount <绝对路径>` | `--name`, `--parent`, `--public`, `--no-recursive`, `--no-readonly` | 挂载服务器目录(**需 `album.mount`**;默认递归、只读) |
| `album set <code>` | `--name`, `--public`, `--private`, `--cascade`, `--parent <code>\|root`, `--readonly`, `--no-readonly`, `--pin`, `--unpin`, `--order N` | `--cascade` 可见性级联到子孙(无 `album.mount` 时跳过挂载 / WebDAV 子相册并在 stderr 提示);`--order` 调同级序号 |
| `album rm <code>` | `--delete-media`, `--purge` | 默认把文件移到上级;`--delete-media` 连删、`--purge` 物理删(**需 `media.purge`**) |
| `album scan <code>` | `--wait` | 重扫挂载目录 |
| `upload <文件/目录…>` | `--album <code>` \| `--dir <绝对路径>`, `--storage`, `-c <并发>`, `--duplicate skip\|keep`, `--keep-name`, `--note`, `--chunk-mb N`, `-r/--recursive`, `--dry-run` | 目录默认只取第一层,`-r` 递归;大于分片阈值自动分片;先按 SHA-256 查重 |
| `import <服务器路径…>` | `--album`/`--dir`, `--storage`, `-c`, `--duplicate`, `--note`, `--no-recursive` | 服务器本地路径复制入库(**需 `album.mount`**) |
| `media list` | `--album`, `-q`, `--kind image\|video`, `--limit`, `--cursor`, `--all`, `--json` | `--all` 自动翻页 |
| `media get <id>` | `--links` | 详情 / 只要链接 |
| `media note <id> <文本>` | — | 改备注(需 `media.edit`) |
| `media rename <id> <新名>` | — | 改名(会真正改磁盘文件) |
| `media rm <id>` | `--purge` | 默认进黑名单 |
| `media retention <id> default\|forever\|<天数>` | — | 视频兼容缓存留存 |
| `media move <id,id,…>` | `--album <code>\|none` | `none` = 移到未归类 |
| `media reprocess <id,id,…>` | — | 重新处理(放宽上限) |
| `blocklist list` | `--json` | 黑名单 |
| `blocklist restore <id>` | — | 恢复 |
| `blocklist purge <id>` | — | 物理删除源文件(**需 `media.purge`**) |
| `blocklist prune` | — | 清理源文件已不存在的记录 |
| `key list` | — | 全局 + 单文件密钥(只显示 hint) |
| `key set` | `--key`, `--ttl never\|24h\|<小时>`, `--label` | 创建/更新全局密钥(明文只在输出里出现一次) |
| `key rm <id>` / `key rm --key <明文>` | — | 删除 |
| `key file <媒体id>` | `--ttl`(默认 24h), `--label` | 生成单文件临时密钥 |
| `key files <媒体id>` | — | 查看该文件的密钥(**含明文**) |
| `user list` | — | 账户列表 |
| `user add <用户名>` | `--pw <密码>`, `--role viewer\|uploader\|editor\|curator\|manager\|admin` | 非 admin 只能创建低于自己的称号 |
| `user set <用户名>` | `--role`, `--pw`, `--disable`, `--enable` | 重置密码会使其旧令牌全部失效 |
| `user rm <用户名>` | — | 删除(不能删自己/env 管理员) |
| `settings get` / `settings set '<JSON补丁>'` | — | 读写站点设置(补丁结构见 §2.4) |
| `settings icon <文件>` / `settings icon-reset` | — | 站点图标 |
| `reprocess` | — | 重处理全部失败任务 |
| `regenerate-derived` | — | 重新生成全部缩略图/预览图 |

```
archive upload <file.zip> | archive url <链接> [--album C] [--auto-sub] [--zip-password P] [--wait]
media wait <id...>            upload ... --wait        import ... --background
key rotate [id] [--keep-hours 24]
share create --album C [--share-password P] [--only image|video] [--allow-download]
similar <本地图片>             dupes [--album C]
profile add|use|rm <名> | profile list
backup [--out 清单.json]
```

`compare <相册A> <相册B> [--min 90] [-r] [--out 文件]`:对比两个相册,列出 A 中可清理的图片 ID(见 §18.1)。

### 1.3 CLI 常用配方

```bash
# 建相册 → 上传目录 → 校验
CODE=$(node cli/pgs.mjs album create "2026-冬" --parent root --json | python3 -c 'import sys,json;print(json.load(sys.stdin)["code"])')
node cli/pgs.mjs upload ./photos --album "$CODE" -r -c 4 --note "2026 冬"
node cli/pgs.mjs media list --album "$CODE" --limit 100
# 删除(默认进黑名单,可恢复)
node cli/pgs.mjs media rm <id>
# 彻底删除(不可恢复,需 media.purge)
node cli/pgs.mjs media rm <id> --purge
# 单文件临时链接(24h)
node cli/pgs.mjs key file <id> --ttl 24h
```

> 注意:`upload --dir /abs/path` 写入服务器已挂载目录,**在挂载目录下新建子目录需要 `album.mount`**;`--album` 目标必须对当前账户可见。`--keep-name` 遇到同名会报冲突而不是改名。

---

## 2. 认证、站点与设置(`api/auth.ts`)

| 方法与路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| `POST /auth/login` | public | body `{username,password}` | 返回 `{user:{id,username,role}, perms[], token, expiresInSec}` + Cookie |
| `POST /auth/logout` | public | — | 清 Cookie(令牌本身仍有效,如需作废用 logout-all) |
| `POST /auth/logout-all` | user | — | 令牌版本 +1,该账户全部令牌立即失效 |
| `GET /auth/me` | public | — | `{user|null, perms[], site, features:{thumbConcurrency,uploadChunkMb}, unread}` |
| `GET /auth/sessions` | user | — | 登录会话 `{sessions:[{id,ua,ip,createdAt,lastSeenAt,current}]}` |
| `DELETE /auth/sessions/:id` | user | — | 单独踢掉某个会话(令牌立即失效,缓存 ≤15s);不存在 404 |
| `GET /auth/devices` | user | — | 受信任设备 `{devices:[{id,name,ua,firstIp,lastIp,createdAt,lastSeenAt,current,sessions,removable}]}` |
| `PATCH /auth/devices/:id` | user | body `{name}` | 设备命名;不存在 404 |
| `DELETE /auth/devices/:id` | user | — | 下线该设备并取消信任;`removable=false` 的 → 403 |
| `POST /auth/password` | user | body `{oldPassword,newPassword}` | 改自己的密码(旧密码计入登录限流);env 管理员不可改 |
| `GET /site` | public | — | 公开站点配置(站点名/主题/启动页/图标/时区/guestBrowse) |
| `GET /branding/icon` | public | — | 站点图标(带版本,可长缓存;内置默认图标为 SVG,支持 gzip) |
| `POST /settings/icon` | settings | multipart `icon` | 上传图标(自动转 PNG,≤1MB) |
| `DELETE /settings/icon` | settings | — | 恢复内置图标 |
| `GET /settings` | settings | — | **完整**站点设置(含 `gate.sequence` 暗号,勿外泄) |
| `PUT /settings` | settings | body = 补丁对象 | 深合并后校验;见 §2.4 |

### 2.4 `PUT /settings` 可用字段

```jsonc
{
  "siteName": "我的图库",
  "theme": { "preset": "claude", "mode": "auto", "accent": "#RRGGBB", "background": "" },
  "splash": { "enabled": true, "mode": "builtin|url", "url": "https://…", "durationMs": 2800, "title": "…", "subtitle": "…" },
  "guestBrowse": true,                    // false = 游客完全不能看图库(即使门禁关闭)
  "timezone": "Asia/Shanghai",
  "gate": { "enabled": true, "games": ["g2048","snake","fishing"], "level": 2, "passHours": 24, "sequence": [0,3,7], "epoch": 0 },
  "watermark": { "enabled": true, "text": "Source: {host} · {project}" }
}
```
`theme.preset` 必须在白名单;`splash.mode=url` 必须 `https://` 且时长 800~20000ms;`gate.level` 1~4、`passHours` 1~168、`games` 非空子集、`sequence` 3~8 个 0~11。

**会话**:登录签发的令牌带会话 id,`POST /auth/logout` 会删除当前会话;Cookie 剩余寿命不足一半时自动续期(滑动续期,`Authorization` 头请求不续期)。门禁通行证按 `GATE_BIND`(ua/ip/off)绑定来源。

---

## 3. 相册(`api/albums.ts`)

| 方法与路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| `GET /albums` | public | `?parent=<code\|root\|"">`, `?tree=1` | 平铺列表(默认根级)+ `unsorted` 未归类数量;`tree=1` 返回嵌套 `children` |
| `POST /albums` | album.manage | body `{name, parent?, visibility?, description?, storage?, sortOrder?}` | 201,返回相册详情 |
| `POST /albums/mount` | album.mount | body `{path(绝对), name?, parent?, recursive?(默认 true), visibility?, scan?(默认 true), readonly?(默认 true)}` | 挂载服务器目录 |
| `POST /albums/mount-webdav` | album.mount | body `{url, username?, password?, path?, name?, parent?, visibility?, readonly?, scan?, derived?: "local"\|"webdav", derivedDir?}` | 挂载 WebDAV 目录(默认只读) |
| `POST /webdav/browse` | album.mount | body `{url, username?, password?, path?}` | 验证连接并列出子目录 |
| `GET /webdav/mounts` | album.mount | — | 已登记连接(不含密码) |
| `PATCH /webdav/mounts/:id` | album.mount | body `{derived?: "local"\|"webdav", derivedDir?, migrate?: true}` | 派生图存放位置;`migrate` 后台迁移已有派生图 |
| `GET /fs/browse` | album.mount | `?path=/` | 服务器目录浏览(挂载对话框) |
| `GET /fs/roots` | album.mount | — | 可挂载根 + 挂载卷(含 fstype/剩余空间) |
| `GET /albums/:code` | public | — | 相册详情(含 `siblings/coverId/effectivePublic/rootPath?`) |
| `GET /albums/:code/status` | public | — | 扫描状态 |
| `PATCH /albums/:code` | album.manage | body `{name?, description?, visibility?, cascade?, readonly?, parent?(null=root), pinned?, coverId?, sortOrder?}` | 挂载 / WebDAV 相册的 `readonly/visibility/parent/cascade` 另需 `album.mount`;对普通父相册 `cascade` 时,无 `album.mount` 会跳过子树里的挂载 / WebDAV 相册,响应附带 `cascadeSkipped`(跳过个数,为 0 时不返回) |
| `POST /albums/:code/order` | album.manage | body `{order}` | 同级序号 ≥ order 的自动 +1 |
| `DELETE /albums/:code` | album.manage | `?media=move\|delete`(默认 move), `?purge=1` | `purge` 或受管相册 `media=delete` 需 `media.purge`;挂载相册移除需 `album.mount`;相关扫描进行中会先等待其结束,超过 60 秒返回 409 |
| `POST /albums/:code/scan` | album.mount | `?recursive=1`(默认), `?wait=1` | `wait` 同步返回结果,否则后台启动并返回 `{started,state}`;扫描冲突 409 |

**相册可见性**:`visibility` 只有 `public|private`;实际是否对游客公开由 `effectivePublic` 决定(自身 public **且**所有祖先 public)。

**删除语义**:受管相册 `media=move` 会把文件真正搬到父相册目录并改 `storage_key`;挂载相册只解除登记,不动磁盘;WebDAV 只删登记。挂载目录下的子文件夹相册删除时,会写一条"文件夹黑名单",扫描不再进入。

---

## 4. 媒体:列表 / 详情 / 修改 / 删除 / 批量(`api/media.ts`)

| 方法与路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| `GET /media` | public | `album`, `q`, `kind=image\|video`, `recursive`, `cursor`, `offset`, `limit`, `total=1`, `order=desc\|asc`, `sort=time\|size`, `by=sort\|upload`, `from`, `to`, `ids`, `includeFailed` | 见下方参数说明 |
| `GET /media/:id` | public | — | 详情(游客元数据已裁剪) |
| `PATCH /media/:id` | media.edit | body `{note?, filename?, album?, compatRetentionDays?}` | 返回更新后的详情 |
| `DELETE /media/:id` | media.delete | `?purge=1` | `purge` 需 `media.purge`;默认进黑名单 |
| `POST /media/batch` | user | body `{action, ids?, scope?, exclude?, album?, purge?}` | 见下方 |
| `POST /media/:id/reprocess` | media.edit | — | 单文件重处理(放宽像素/内存上限,独占一次) |
| `POST /system/reprocess` | media.edit | — | 重处理全部失败记录,返回 `{queued,limited,interrupted}` |
| `POST /system/regenerate-derived` | media.edit | — | 重新生成全部缩略图/预览图 |

**`GET /media` 参数细节**

- `album`:相册 code;`_unsorted` 表示未归类(需 `browse.private`);省略 = 当前身份可见的全部。
- `q`:在文件名/元数据/备注里模糊搜索;可粘贴 12 位 id、带扩展名 id 或 `/f/<id>?key=…` 链接;≥6 位可片段匹配 id。匿名搜索限流 `SEARCH_RATE_PER_MIN`。
- `recursive=1`:包含子相册(仅 `album` 有效)。
- `ids=a,b,c`:按 id 精确取(最多 200 个,自动过滤非法 id),结果保持时间排序。
- `includeFailed=1`:包含处理失败记录;**需 `media.edit`**,否则静默忽略。
- `total=1`:额外返回 `total` 计数(较贵)。
- 响应:`{items:[{id,kind,filename,mime,size,width,height,duration,takenAt,sortAt,album,status,color,thumbUrl,previewUrl,links…}], nextCursor}`。

**详情额外字段**:`note`(公开)、`error`(仅登录)、`meta`(游客裁剪)、`storage`、`storageKey`/`hash`(仅 `album.mount`)、`links:{file,stream,…}`、视频 `playback`。

**`POST /media/batch`**

```jsonc
// 方式 A:明确 id(1~2000)
{ "action": "move|delete|reprocess|count|ids", "ids": ["abc123def456"], "album": "alb_x", "purge": false }
// 方式 B:全选(筛选条件与 GET /media 同口径,后端解析,≤50000)
{ "action": "delete", "scope": { "album": "alb_x", "q": "", "kind": "image", "recursive": false, "by": "sort", "from": "", "to": "" }, "exclude": ["id1","id2"], "purge": true }
```
- `delete` 需 `media.delete`;`purge:true` 需 `media.purge`(注意:若过滤后没有任何可见 id,服务端直接返回 `{affected:0,purge:true}`,不做权限判断)。
- `move` 需 `media.edit`,目标相册必须可见、非只读,WebDAV 文件不可移动;`album:null` = 移到未归类。
- `reprocess` 需 `media.edit`;`count`/`ids` 任意登录用户(只读,用于"全选"计数与取 id)。
- 响应:`{affected, purge?, failed?, results?}`;移动是逐项结果,单个失败不影响其它。

**批量动作补充**:`action` 还支持 `note`(`{note}`)、`retention`(`{compatRetentionDays}`)、`download`(`{ids, password?, expireHours?}`,生成打包任务,需 `share` + `original`)、`count`、`ids`;`delete/reprocess/note/retention` 返回逐项 `results:[{id,ok,error?}]`。`scope` 模式一次最多解析 20000 个。
`GET /media?total=1` 的总数缓存 10 秒(媒体变化时清空)。

---

## 5. 上传与导入

### 5.1 普通上传 `POST /media/upload`(multipart,`upload`)

参数可放 query 或表单字段:

| 参数 | 默认 | 说明 |
|---|---|---|
| `album` | — | 目标相册 code(必须可见) |
| `dir` | — | 目标服务器绝对路径(须在已挂载目录内;新建子目录需 `album.mount`) |
| `storage` | 目标相册的 storage | `local\|webdav\|ext`(与相册冲突 400) |
| `concurrency` | 4 | 入库并发(≤`THUMB_CONCURRENCY`) |
| `duplicate` | `skip` | `skip` = 同相册同哈希跳过;`keep` = 照常入库 |
| `keepName` | `0` | `1` = 保留原文件名,同名冲突报错而不改名 |
| `note` | — | 备注(需 `media.edit`,否则忽略) |
| `wait` / `waitMs` | `0` / 20000 | 等这些文件处理完再返回(≤60s) |

```bash
curl -sS -X POST "$BASE/media/upload?album=alb_x&wait=1" \
  -H "authorization: Bearer $TOKEN" -F "file=@a.jpg" -F "file=@b.mp4"
```
响应:`{target:{album,albumName,storage}, summary:{created,duplicate,failed}, results:[{filename,status,id?,link?,error?}]}`;全部失败 → HTTP 422 + `error.details` 同上结构。

### 5.2 分片上传(大文件 / CDN 100MB 限制)

| 方法与路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| `POST /media/upload/init` | upload | body `{filename, size, mime?}` | → `{uploadId, chunkSize, total}`;单用户 ≤8 个并发会话,24h 硬上限 |
| `PUT /media/upload/:uploadId/chunk` | upload | `?index=N`,body = 原始二进制(`application/octet-stream`) | 每片长度必须精确等于 `chunkSize`(最后一片除外);可乱序、可重传 |
| `GET /media/upload/:uploadId` | upload | — | `{received:[…]}` 断点续传 |
| `POST /media/upload/:uploadId/complete` | upload | body/query 同 §5.1(`album/dir/storage/duplicate/keepName/note/wait`) | 合并、校验、入库;响应同普通上传 |
| `DELETE /media/upload/:uploadId` | upload | — | 放弃并清分片 |

```bash
INIT=$(curl -sS -X POST "$BASE/media/upload/init" -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"filename":"big.mp4","size":123456789}')
# 用返回的 uploadId/chunkSize 循环:
curl -sS -X PUT "$BASE/media/upload/$UP/chunk?index=0" -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/octet-stream' --data-binary @part0
curl -sS -X POST "$BASE/media/upload/$UP/complete?album=alb_x" -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"duplicate":"skip"}'
```

### 5.3 直链上传 `POST /media/upload-url`(`upload`)

body `{urls: string[] | url: string, album?, dir?, storage?, duplicate?, keepName?, note?, stream?}`,单次 ≤50 条;进程级并发闸 `min(3, THUMB_CONCURRENCY)`。

- `stream:true` 时响应 `application/x-ndjson`,逐行:`{t:"start",i}`、`{t:"p",i,d,tot}`、`{t:"ingest",i,name,size}`、`{t:"r",i,r}`、`{t:"end",summary}`。
- 客户端断开即中止未完成下载。
- 支持裸域名(自动补 `https://`)与带空格文件名;明确拒绝 `text/*`、json/xml/pdf/zip/m3u8、font;非媒体魔数在下载 512 字节内即中止。
- 全部失败 → 422 `upload_failed`。

### 5.4 去重查询 `POST /media/exists`(`upload`)

body `{hashes: string[](≤5000), album?, dir?}` → `{existing:[{hash,id,album}]}`。
**带上 `album` 或 `dir` 时只比对目标相册**(并发同步的正确用法);都不带 = 全库比对(只判"库里有",不代表目标相册有)。

不带 `album`/`dir` 时只返回你有权查看的相册里的命中。

### 5.5 服务器路径导入 `POST /media/import`(`album.mount`)

body `{paths:[…] | path, album?, dir?, storage?, recursive?(默认 true), concurrency?, duplicate?, note?}`;单次 ≤20000 个文件;返回 `{target, summary, results:[仅错误前 200 条]}`。符号链接与无权限文件会被跳过。

`background:true`:立即返回 `kind=import` 的任务(进度见 `GET /jobs/:id`,重启后自动恢复;有失败项时写一张横幅),避免大目录导入被反代超时打断。

### 5.6 视频截图(原画质抽帧)

| 方法与路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| `POST /media/:id/frame` | upload **+ original** | body `{time(秒), job(16~40 位 [a-z0-9])}` | 抽帧并暂存 → `{token,filename,size,time}`;客户端断开自动取消 |
| `POST /media/frame/:token/save` | upload | body `{album?}` | 存入相册(只读相册 403) |
| `DELETE /media/frame/:token` | upload | — | 取消/放弃暂存 |

每人 6 张、全局 40 张、全局 1GB;暂存 30 分钟。

---

## 6. 文件输出与视频播放

| 方法与路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| `GET /media/:id/thumb` | public | — | WebP 缩略图(未生成时返回占位 SVG + `x-pgs-state: processing`) |
| `GET /media/:id/preview` | public | — | WebP 预览图 |
| `GET /media/:id/file` | public* | `?key=<下载密钥>` | **原始字节**;无 `original` 权限时必须带有效密钥,否则 403 `invalid_key` |
| `GET /media/:id/stream` | public* | `?key=` 同上 | 视频流;MP4 家族自动 Fast Start;支持 Range |
| `GET /media/:id/stream.mp4` | public* | `?key=` 同上 | 同上(带 `.mp4` 后缀,让 CDN 启用 Range 状态机) |
| `GET /f/:id?key=…` | 同 file | — | 对外短链(不经过入口门禁) |
| `GET /media/:id/playback` | public | `?variant=remux\|h264`, `?prepare=1` | 兼容播放状态 → `{variant,status,progress,error,url}`;`status ∈ idle\|queued\|running\|ready\|failed\|disabled`;`prepare=1` 才启动转码 |
| `GET /media/:id/compat` | media.edit | — | `{paused, jobs:[{variant,status,progress}]}` |
| `POST /media/:id/compat/pause` | media.edit | — | 终止转码并清缓存,暂停期间不再自动转码 |
| `POST /media/:id/compat/resume` | media.edit | — | 解除暂停 |

\* `public` 指路由无需登录;授权在 handler 里按 §4.1 的矩阵判定。Range 语义见 `docs/file.md` §4.1。

**时间线**

| 方法与路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| `GET /media-timeline` | public | — | `{months:[{m:"2026-12",n:42}]}`(按可见范围,5s 缓存) |
| `GET /media-days` | public | `?month=YYYY-MM`, `?by=upload\|sort`, `?tz=IANA`, `?album=`, `?recursive=1` | `{month,days:{"01":3},min,max}`;`GET /media-timeline` 同样支持 `album/recursive` |

---

## 7. 高清预览与原图原画

| 方法与路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| `GET /media/:id/hd-token` | public | `?w=<宽>` | → `{token, width, …}`;TTL 默认 90s;游客也可申请(用于带水印预览) |
| `GET /media/:id/hd` | public | `?t=<hd-token>` | WebP(游客带水印);`304`/`403 hd_token_invalid`;响应头 `x-pgs-cache`、`x-pgs-wm-cache`、`x-pgs-animated` |
| `GET /media/:id/original-info` | original.view | `?retry=1` | `{id,version,size,format,width,height,mode:"direct"\|"tiles",state,url,…}` |
| `GET /media/:id/original-tile` | original.view | `?l=<level>&x=&y=` | DeepZoom 切片(JPEG/PNG);未生成 404 `original_not_ready` |
| `GET /media/:id/original-file` | original.view | — | 直接模式下的整图(**经旋转/重编码的 PNG**,不是原始字节);大图 413 `original_use_tiles` |
| `GET /security/events` | status | `?limit=100`(≤300) | 最近 HD 安全事件 |
| `GET /security/watermark` | users | `?code=U-XXXXXX` | 水印短码反查账户(用于追踪泄露) |

> `original.view` 固定只属于 admin,下载密钥与 `original` 权限都不能绕过。

---

## 8. 下载密钥(`api/admin.ts`)

| 方法与路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| `GET /keys` | keys | — | 全部密钥(全局 + 单文件,只给 `hint`) |
| `POST /keys` | keys | body `{key?, label?, expires:"never"\|"24h"\|"custom", ttlHours?}` 或 `{rotate:true, id?, keepHours?=24, key?, expires?}` | 创建/更新**全局**密钥;响应里的 `key` 是唯一一次明文。`rotate` = 轮换:旧密钥在 `keepHours`(0~720)窗口内继续有效,`GET /keys` 里 `rotating:true`;有多把全局密钥时必须给 `id` |
| `DELETE /keys/:id` | keys | — | 按 id 删 |
| `DELETE /keys?key=<明文>` | keys | — | 按明文删(兼容旧写法,明文会进访问日志,推荐下面的 POST) |
| `POST /keys/revoke` | keys | body `{key}` | 按明文吊销(推荐) |
| `GET /keys/verify?key=&media=` / `POST /keys/verify {key,media?}` | keys | — | `{valid:boolean}`;带 `media` 时校验单文件密钥是否适用 |
| `GET /media/:id/keys` | keys | — | 该文件的单文件密钥(**含明文**) |
| `POST /media/:id/keys` | keys | body `{label?, expires, ttlHours?}` | 生成单文件密钥(每文件 ≤50) |

- 全局密钥:`expires` 必填(`never` 永久);数据库只存哈希,明文丢失只能重建。
- 单文件密钥:随机生成、明文入库、可随时回看;只能取绑定文件。
- 两者 `key_hash` 全表唯一,不能同值。

---

## 9. 用户与权限

### 9.1 用户(`api/admin.ts`,`users`)

| 方法与路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| `GET /users` | users | — | `{users:[{id,username,role,disabled,source,createdAt,lastLoginAt}], roles}` |
| `POST /users` | users | body `{username(3~32 [A-Za-z0-9_.-]), password(≥8), role}` | 201;用户名大小写不敏感唯一 |
| `PATCH /users/:id` | users | body `{role?, disabled?, password?}` | 改密码 → 该用户令牌全部失效 |
| `DELETE /users/:id` | users | — | 同时清其收藏与 Prompt |

**垂直越权保护**:非 admin(被授予 `users`)只能创建/修改/删除**严格低于**自己称号的账户,也只能授予低于自己的称号;`source=env` 的账户不能改角色/密码/删除;不能改自己的角色、不能禁用/删除自己。

### 9.2 权限矩阵(`api/permissions.ts`,`perms`,固定 admin)

| 方法与路径 | 参数 | 说明 |
|---|---|---|
| `GET /permissions` | — | `{matrix:{<perm>:[actors]}, defaults, customized}` |
| `PUT /permissions` | body `{matrix:{<perm>:["visitor","viewer",…]}}` | 整张保存;非法组合 400;写安全日志 |
| `DELETE /permissions` | — | 恢复默认 |

`admin` 恒拥有全部;`original.view`/`perms` 不可授予其他称号(传了会被 400)。

---

## 10. 通知(`api/notices.ts`)

| 方法与路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| `GET /notices` | public | — | 游客返回空;登录返回 `{items,unread,total,timezone}`,最多 300 条,置顶优先 |
| `GET /notices/unread` | public | — | `{unread}` |
| `POST /notices/read-all` | user | — | 全部标记已读 |
| `POST /notices/:id/read` | user | — | 单条已读 |
| `POST /notices` | notice.publish | body `{title(≤120), body(Markdown,≤100000), pinned?}` | 发布 |
| `PATCH /notices/:id` | notice.publish | body `{title?, body?, pinned?}` | 编辑 |
| `DELETE /notices/:id` | notice.publish | — | 删除 |

---

## 11. 黑名单(删除即排除)(`api/blocklist.ts`)

默认删除是"从库中排除 + 写黑名单",磁盘文件不动;恢复时文件还在就能原样回来。

| 方法与路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| `GET /blocklist` | media.delete | — | 记录列表(含相册名、`kind=folder` 的文件夹摘要) |
| `POST /blocklist/:id/restore` | media.delete | — | 恢复:源文件仍在 → 重新入库并排队处理;源文件缺失 404 `source_missing`;同路径已存在 409 |
| `DELETE /blocklist/:id` | media.purge | — | **彻底删除**源文件(`kind=folder` 递归删整个文件夹,拒绝删挂载根,只读挂载 403) |
| `POST /blocklist/prune` | media.delete | — | 一次性清理"源文件已不存在"的记录(定时任务每 10 分钟也会做,但需连续两次确认) |

> `kind=folder` 的条目代表整个相册文件夹;恢复时会按原 `code`/原父相册重建挂载相册并后台重扫。

---

## 12. 压缩包 / 直链下载 / 打包分享(`api/jobs.ts`)

所有后台任务都落在 `pgs_jobs`,只有创建者(或 admin)能看:`mine()` 会 404 化别人的任务。

### 12.1 上传 ZIP 并解压入库

| 方法与路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| `POST /jobs/archive/init` | upload | body `{filename, size, lastModified?, album?, storage?, autoSub?, duplicate?, keepName?}` | → `{id, chunkSize, total, received[]}`;24h 内同指纹未完成上传直接续传;`autoSub=true` 需 `album.manage` |
| `GET /jobs/archive/:id` | upload | — | 已收分片与状态(断点续传) |
| `PUT /jobs/archive/:id/chunk` | upload | `?index=N`,body = 原始二进制 | 严格长度校验,可乱序/重传/并行 |
| `POST /jobs/archive/:id/complete` | upload | body `{password?, album?, autoSub?, duplicate?, keepName?}` | 缺片 409 `chunks_missing`;完成后自动排队解压,返回任务 DTO |
| `POST /jobs/archive/fetch` | upload | body `{url, password?, album?, storage?, autoSub?, duplicate?, keepName?}` | 服务器直接下载远端 `.zip`(进度可见),走同一条解压流程 |

- 只接受 `.zip`(ZIP64/加密 ZIP 均可);解压时同名不同内容自动改名,**只有哈希相同才跳过**;`autoSub` 把包内文件夹映射成同名子相册。
- 全部成功 → 删除 `.zip`;有失败 → 压缩包保留 24h,可用 `POST /jobs/:id/retry` 重试(按哈希跳过已入库项)。

### 12.2 直链后台下载

| 方法与路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| `POST /jobs/fetch` | upload | body `{urls[] \| url, album?, dir?, storage?, duplicate?, keepName?, note?, notify?, batchId?}` | 每任务 ≤ 2000 条;每用户进行中 ≤ 10 个。`notify`:`errors`(默认,仅失败时写一张汇总)\|`summary`(成功失败都汇总)\|`none`\|`each`(逐任务);同一 `batchId`(无则同一目标相册)的未确认横幅合并为一张 |

> 同源同步版本是 `POST /media/upload-url`(§5.3);`/jobs/fetch` 是"关掉页面也继续下"的后台版。

### 12.3 任务管理

| 方法与路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| `GET /jobs` | user | — | 进行中 + 最近 5 分钟结束的任务;停滞 >60s 的上传也会列出(否则看不到、取消不掉) |
| `GET /jobs/:id` | user | — | 完整 DTO(含 `detail.files/folders`、实时进度、`url`/`expiresAt`) |
| `POST /jobs/:id/background` | user | — | 标记后台执行(打包完成用全局横幅提示) |
| `POST /jobs/:id/retry` | user | — | `fetch` 重试失败链接;`extract` 重试解压(压缩包已被清除 → 409) |
| `DELETE /jobs/:id` | user | — | 上传中 = 放弃并删分片;解压/下载中 = 中止(已入库文件保留);已结束 = 删记录与残留;`pack` = 删除打包产物 |

- 任务种类 `extract|pack|fetch|import`。`GET /jobs?batch=<batchId>` 返回该批全部直链任务与汇总 `{items,summary:{jobs,active,totalFiles,doneFiles,failed}}`。

### 12.4 打包分享(ZIP)

| 方法与路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| `POST /jobs/pack` | share **+ original** | body `{album? \| ids[]?, password?, expireHours?, includeSub?, includePrivate?}` | 201;`expireHours` 默认 24,`null` = 永久(≤87600);同用户同时打包 ≤5 |
| `GET /shares` | share | `?all=0` | 自己创建的打包任务(admin 默认看全部),含进度;`folders` 只带前 60 项 |
| `PATCH /shares/:id` | share | body `{expireHours}` | 从现在重新计时 |
| `DELETE /shares/:id` | share | — | 删除产物与记录 |

- **必须有 `original`**:打包读的是原文件字节,否则 `share` 就等于绕过原文件保护。
- zip 只打包不压缩(stored),自动 Zip64;密码为 WinZip AES-256,`params.pw` 加密存放,DTO 只给 `hasPassword`。
- 下载地址 `GET /s/<token>/<可选文件名>`(免登录,见 §12.5)。

### 12.5 全局横幅(需点击确认才消失)

| 方法与路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| `GET /banners` | user | — | 当前账户未确认的横幅(打包完成 / 解压失败等) |
| `POST /banners/:id/ack` | user | — | 确认后永久消失(按账户记录);不存在 404 |
| `POST /banners/ack-all` | user | body `{kind?, before?}` | 全部确认(仅自己的) |

> 「新设备登录」安全告警只返回给比该设备更早受信任的会话(Basic / 新设备看不到,也不能确认)。
> 横幅存 `pgs_banners`;只有确认才消失。已确认记录 30 天后清理。`GET /banners?limit=&cursor=` 返回 `{items,total,nextCursor}`;`POST /banners/ack-all` 可带 `{kind?, before?}` 批量确认。

### 12.6 打包下载直链 `GET /s/[token]/[[...name]]`

- 免登录、`HEAD` 与单段 Range、`content-disposition: attachment`;无效/过期令牌按 IP 限流(429)。
- 同一 token 同时 ≤6 条流;仅 `start=0` 计入下载次数;到期链接惰性清除。

---

## 13. 在线分享(相册/单图的只读网页)(`api/shares.ts`)

### 13.1 管理

| 方法与路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| `POST /online-shares` | share | body `{kind:"album"\|"media", target:<code\|id>, hours, password?, only?, allowDownload?}` | `hours` 必填,5 分钟 ~ 365 天;`password` 4~32 位;`only`=`image`\|`video`;`allowDownload:true` 时响应多一个**仅返回一次**的 `downloadKey`(分享级,撤销分享即失效);`_unsorted` 不可分享;文件必须 `status=ready` |
| `GET /online-shares` | share | `?kind=album\|media`, `?target=<code\|id>` | 非 admin 只看自己创建的(≤500 条);DTO 含 `url`、`expiresAt`、`expired`、`views`、`targetMissing` |
| `PATCH /online-shares/:id` | share | body `{hours}` | 从现在重新计时 |
| `DELETE /online-shares/:id` | share | — | 立即失效 |

### 13.2 公开访问(自带令牌,不受入口门禁)

| 方法与路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| `GET /share/:token` | public | `?album=<子相册 code>` | 分享信息 + 相册列表 + 当前相册的文件(分页 `?cursor&limit`) |
| `GET /share/:token/media` | public | `?album`, `?cursor`, `?limit` | 仅文件列表 |
| `GET /share/:token/m/:id` | public | — | 单图详情(游客口径,不含 EXIF 敏感项/备注/路径) |
| `GET /share/:token/m/:id/thumb` | public | — | 派生缩略图 |
| `GET /share/:token/m/:id/preview` | public | — | 派生预览图 |
| `GET /share/:token/m/:id/stream` | public | Range | 视频流(无需密钥) |
| `GET /share/:token/m/:id/hd-token` | public | `?w=` | 分享内的 HD 令牌 |
| `GET /share/:token/m/:id/hd` | public | `?t=` | 高清预览(带游客水印) |

- **分享范围**:根相册 + 其 `visibility=public` 的子孙;**私密子相册连同整棵子树都不分享**,响应只给 `hiddenChildCount/hiddenTotal` 数量,不泄露名称与 code。
- 文件分享只有高清预览与视频流,**没有原文件下载**,也不含 EXIF/备注/存储路径。
- 无效/过期令牌统一 **404**(不区分),按 IP 限流。

- 口令分享:未解锁时返回 401 `share_password_required`;`POST /share/:token/unlock {password}` 成功后种下仅限该分享路径的 Cookie(≤12 小时),错误返回 401 `share_password_wrong`,按 IP 限流。
- `GET /share/:token/m/:id/file?key=<downloadKey>`:下载原文件(仅 `allowDownload` 分享,否则 404;密钥错 403;写审计 `share.download`)。

---

## 14. 收藏夹(`api/favorites.ts`,全部需登录,按用户隔离)

| 方法与路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| `GET /favorites/folders` | user | — | 分类列表 + 各自数量 + `all`/`_none` 数量 |
| `POST /favorites/folders` | user | body `{name}` | 新建分类 |
| `PATCH /favorites/folders/:id` | user | body `{name}` | 重命名 |
| `DELETE /favorites/folders/:id` | user | — | 只删标识;不在其它分类里的收藏退回"未分类" |
| `GET /favorites/media` | user | `?folder=all\|_none\|<id>`, `?kind`, `?q`, `?order`, `?sort=time\|size`, `?cursor`, `?limit` | 收藏视图(与图库同口径按可见性过滤) |
| `POST /favorites/remove` | user | body `{ids[1..2000]}` | 批量取消收藏 |
| `GET /favorites/item/:mediaId` | user | — | `{fav, folders[]}` |
| `PUT /favorites/item/:mediaId` | user | body `{folders?: string[]}`(缺省保持;`[]` = 未分类) | 收藏 / 改归类;媒体必须对自己可见 |
| `DELETE /favorites/item/:mediaId` | user | — | 取消收藏 |

> 收藏只记录指向,不复制文件;私有相册被收回后,收藏里的文件自动不可见(不是被删除)。

---

## 15. 入口门禁(`api/gate.ts`)

| 方法与路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| `GET /gate/info` | public | — | `{enabled, games, level, passHours, hasPass, loggedIn}`(**不含暗号**) |
| `POST /gate/challenge` | public | body `{game}` | 开局 → 种子 + 签名挑战;每 IP 40 次/分钟 |
| `POST /gate/solve` | public | body `{challenge, log}` | 服务端重放核验;通过则 `set-cookie: pgs_gate`;失败 400 `gate_failed`;每 IP 20 次/分钟 |
| `POST /gate/sigil` | public | body `{seq: number[]}` | 星座暗号;**无论成败都 200**,`{ok:true|false}`,不泄露线索;每 IP 90 次/分钟;全站每小时 ≥200 次失败则整窗拒绝 |
| `GET /gate/config` | settings | — | 完整 `gate` 设置(含 `sequence`,勿外泄) |
| `POST /gate/revoke` | settings | — | `epoch+1`,所有既有通行证立即失效 |

> 门禁只影响页面与图库类 API;`/auth/*`、`/gate/*`、`/share/*`、`/branding/*`、`/site`、`/health*` 与带密钥的 `GET /media/:id/file?key=` 豁免。

---

## 16. 生图工作台(`api/imagegen.ts`,默认仅 admin)

| 方法与路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| `GET /imagegen/config` | imagegen | — | 当前配置(多 profiles + activeId),**只返回 `hasKey`/`keyHint`,不返回 Key 明文** |
| `PUT /imagegen/config` | imagegen | body `{baseUrl?, apiKey?, model?, models?…, refMaxMB?}` | 换 origin 且未重填 Key 时清空旧 Key;`refMaxMB` 为参考图大小上限(0.5–30,默认 4) |
| `POST /imagegen/profiles` | imagegen | body = 单个 profile(含 `id` 则更新) | 多配置(≤20) |
| `DELETE /imagegen/profiles/:id` | imagegen | — | 删配置 |
| `POST /imagegen/models` | imagegen | body `{profileId?, baseUrl?, apiKey?}` | 拉模型列表;可用未保存的连接测试;上游错误 → 400 `upstream_error` |
| `POST /imagegen/models/all` | imagegen | — | 每个配置一组,单组失败不影响其它 |
| `POST /imagegen/refs` | imagegen | multipart `file` | 上传参考图 → `{refs:[{ref:"u:<24hex>",name,hd}]}`;超过 `refMaxMB`(或长边 >4096)转高清预览,`hd=true`;跟随任务记录保留,未使用的 6 小时后清理 |
| `GET /imagegen/refs/:id` | imagegen | — | 缩略图;`?full=1` 取实际发送的那一份(仅本人) |
| `GET /imagegen/tasks` | imagegen | — | 任务列表(按账户隔离;批次任务只在内存) |
| `POST /imagegen/tasks` | imagegen **+ upload** | 见下 | 创建任务,立即返回 |
| `POST /imagegen/tasks/:id/cancel` | imagegen | — | 取消(在途请求中止) |
| `POST /imagegen/tasks/:id/retry` | imagegen | — | 重试中断/失败任务 |
| `DELETE /imagegen/tasks/:id` | imagegen | `?files=1` | 删任务;`files=1` 同时删已入库文件(**需 `media.purge`**) |

**`POST /imagegen/tasks` body**

```jsonc
{
  "prompt": "…", "extra": "负面提示词等", "model": "dall-e-3", "size": "1024x1024",
  "quality": "", "background": "", "outputFormat": "png",
  "n": 1,                  // 每次请求出几张
  "rounds": 1,             // 发几轮
  "concurrency": 2,        // 单任务并发 1~8
  "targetCount": 0,        // 累计张数达到即停(0 = 不限)
  "profileId": "…", "fallbackIds": ["…"],   // 401/402/403/额度不足时顺序切换
  "fixedRefs": [{"ref": "m:<媒体id>" | "u:<上传id>", "name": "…"}],
  "poolAlbum": "alb_x", "poolRecursive": false, "perRound": 1,  // 从相册抽参考图
  "targetAlbum": "alb_x",  // 结果保存相册;空 = 未归类(需 browse.private)
  "saveNote": true, "batch": false
}
```

> 参考图来自相册时用**无水印基图**(长边 ≤2048),不使用原文件;结果默认名 `模型名_YYYYMMDDHHmmss_6位随机.扩展名`,通过 `ingestOne` 正常入库排队。

---

## 17. Prompt 记录(`api/prompts.ts`,权限 `imagegen`,按账户隔离)

| 方法与路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| `GET /prompts` | imagegen | `?q`, `?tag`(可重复), `?match=any\|all`, `?from`, `?to`, `?sort=updated\|created\|title`, `?order=asc\|desc` | 扁平数组(分支树先序)+ 全库标签计数 + `total` |
| `GET /prompts/export` | imagegen | `?ids=a,b,c` | ZIP:每棵树一个文件夹 + 根 `prompts.xml` |
| `POST /prompts/import` | imagegen | multipart `file`(.zip/.md) + `mode=merge\|overwrite` | `merge` 不改已有正文,同 ID 冲突另存分支 |
| `GET /prompts/:id` | imagegen | — | 单条 |
| `POST /prompts` | imagegen | body `{content, title?, tags?, parentId?}` | `parentId` = 建分支 |
| `PATCH /prompts/:id` | imagegen | body `{title?, content?, tags?, expectedUpdatedAt?}` | 乐观并发 |
| `DELETE /prompts/:id` | imagegen | `?branches=all` | 默认分支上移一层;`all` 连分支一起删 |

上限:单条 512KB、正文 32000 字、标签 20×30 字、每账户 2000 条。

---

## 18. 找相似(`api/similar.ts`)

`GET /media/:id/similar?size=24&page=1`(public,可见性同文件详情)

- 只支持 `kind=image`(视频 → 400);`size` 6~60、`page` ≥1。
- 返回 `{items:[{…媒体DTO, distance, similarity}], total, page, pages, size, state}`;`state.indexed/total` 对无 `browse.private` 的账户恒为 0(不暴露实例规模)。
- 限流:每账户/IP 60 次/分钟。

- `POST /similar/by-upload`(user,multipart 一张图,≤40MB,不落库)→ `{items:[…, similarity]}`。
- `GET /similar/duplicates?album=`(user)→ `{groups:[{keep, items[]}], compared, truncated}`;每组 `keep` 为建议保留项(分辨率最高、体积最大);最多比较 5000 张,缺指纹的就地补算(每次 ≤300)。
- `POST /similar/rebuild`(status)丢弃内存索引并重试此前无法计算的图片。

### 18.1 两个相册对比 `GET /similar/compare`(user)

场景:先把图随手存进散图相册 A,后来为画师单独建了系列相册 B,想删掉 A 里重复的 / 低分辨率的版本。

| 参数 | 说明 |
|---|---|
| `a` `b` | 相册代码(`_unsorted` = 未归类,需 `browse.private`)。**a 是准备清理的一侧**。只能用当前账户可见的相册,否则 404 |
| `min` | 指纹相似度下限 70~100,默认 90 |
| `recursive` | `1` = 包含子相册(默认否);两侧重叠的图片只算一次 |
| `file` | `1` = 强制写文件;结果超过 256KB 时自动写文件 |

返回:
```json
{"a":{"code","name"},"b":{"code","name"},"compared":{"a":120,"b":40},"unindexed":{"a":0,"b":0},"truncated":false,
 "summary":{"groups":3,"pairs":4,"redundant":2,"review":1,"keep":0},
 "redundantIds":["a侧可删除的图片ID"],
 "groups":[{"a":[{"id","filename","albumCode","width","height","size","thumbUrl","verdict":"redundant|review|keep"}],
            "b":[{"id","filename","width","height","size","thumbUrl"}],
            "pairs":[{"a","b","similarity":97,"identical":false,"match":"same|variant|unverified","aspectDiffers":false,"quality":"a_lower|equal|a_higher"}]}]}
```
写文件时返回摘要 + `file:{id,url,bytes,expiresAt}`(`redundantIds` ≤2000 个时仍内联),用 `GET /similar/reports/:id` 下载(仅生成者,24 小时有效)。

- `redundant`:内容经像素复核一致,且 B 的版本分辨率更高(或同分辨率且体积不小于 A)。
- `review`:疑似差分 / 改色 / 裁剪,**请看图确认**;`keep`:A 的版本更好。
- `unindexed>0`:指纹尚未建完(单次最多补 600 张),再调用一次即可。限流 10 次/分钟,且全站同一时间只跑一个(429 时稍后重试)。

```bash
pgs compare <散图相册A> <系列相册B> --out report.json
curl -H "authorization: Bearer $T" "$BASE/similar/compare?a=A&b=B"
# 确认后删除(需 media.delete;默认进黑名单,不删源文件)
curl -H "authorization: Bearer $T" -H 'content-type: application/json' -d '{"action":"delete","ids":["…"]}' "$BASE/media/batch"
```

---

## 19. 系统状态与健康检查(`api/admin.ts`)

| 方法与路径 | 权限 | 参数 | 说明 |
|---|---|---|---|
| `GET /health` | public | — | `{status:"ok", version}`(不查数据库) |
| `GET /health/ready` | public | — | `{checks:{db,dataDir,disk}, configWarnings, ok}`;配置致命错误时 503 |
| `GET /status` | status | — | 系统页聚合(5s 缓存 + 单飞):进程内存、队列、存储、处理中/失败数等 |
| `GET /status/queue` | status | — | 队列/压力/准入实时视图 |
| `GET /system/update` | settings | `?force=1` | 检测 GitHub `main` 最新镜像版本(30 分钟缓存 / 15 秒冷却) |
| `GET /status/corrupt` | status | `?limit=20`(≤200) | 疑似损坏文件摘要 |
| `POST /status/corrupt/purge` | media.delete | body `{ids?: string[]}` | 不带 ids = 清理全部;有 `media.purge` 才连源文件删(否则只删登记 + 黑名单) |
| `GET /security/events` | status | `?limit=100`(≤300) | HD 防盗链/批量抓取事件 |
| `GET /security/watermark` | users | `?code=U-XXXXXX` | 水印短码反查账户 |

- 另有容器级 liveness:`GET /api/health`(不在 `/api/v1` 下)→ `{ok:true,status:"ok"}`;启动期致命配置错误(如生产仍用弱口令)时返回 503 `config_error`。

- `GET /audit?limit=&day=YYYY-MM-DD&action=`(status):敏感操作审计(`DATA_DIR/logs/audit.log`)。
- `/status` 另含 `capacity{bytesPerDay,daysLeft,level}`、`similar{indexed,total,tier,pausedReason}`、`webdav{inflight,lastError}`;`/health/ready` 另含 `checks.singleInstance`。
- 未生成的缩略图返回占位 SVG(`x-pgs-state: processing`,弱 ETag,可 304)。
- WebDAV 相册的派生图默认存本地(首次浏览从远端拉原图一次);`derived:"webdav"` 把派生图也放远端(省本地空间、费带宽)。

---

## 20. Agent 常用配方(可直接抄)

```bash
BASE=https://pgs.example.com/api/v1
TOKEN=$(curl -sS -X POST "$BASE/auth/login" -H 'content-type: application/json' \
  -d '{"username":"admin","password":"…"}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["data"]["token"])')
AUTH="authorization: Bearer $TOKEN"
```

**A. 建相册 → 批量上传 → 等处理完成**

```bash
CODE=$(curl -sS -X POST "$BASE/albums" -H "$AUTH" -H 'content-type: application/json' \
  -d '{"name":"2026-冬","visibility":"private"}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["data"]["code"])')
curl -sS -X POST "$BASE/media/upload?album=$CODE&wait=1&duplicate=skip" -H "$AUTH" \
  -F "file=@a.jpg" -F "file=@b.mp4"
curl -sS "$BASE/albums/$CODE/status" -H "$AUTH"      # 扫描状态
curl -sS "$BASE/media?album=$CODE&limit=100" -H "$AUTH"
```

**B. 只传大文件(分片)**

见 §5.2 的 init/chunk/complete 三段;或直接用 CLI:`node cli/pgs.mjs upload big.mp4 --album "$CODE"`(自动分片)。

**C. 删除单个文件(可恢复)与彻底删除**

```bash
curl -sS -X DELETE "$BASE/media/<id>" -H "$AUTH"                    # 进黑名单,文件仍在盘上
curl -sS "$BASE/blocklist" -H "$AUTH"                              # 找到黑名单记录 id
curl -sS -X POST "$BASE/blocklist/<id>/restore" -H "$AUTH"          # 反悔恢复
curl -sS -X DELETE "$BASE/media/<id>?purge=1" -H "$AUTH"            # 彻底删除(需 media.purge;只读挂载 403)
```

**D. 从服务器已有目录导入(不经过浏览器上传)**

```bash
curl -sS -X POST "$BASE/media/import" -H "$AUTH" -H 'content-type: application/json' \
  -d '{"paths":["/photos/2026/day1"],"album":"'"$CODE"'","recursive":true,"duplicate":"skip"}'
# 首次需要先挂载目录(album.mount 权限):
curl -sS -X POST "$BASE/albums/mount" -H "$AUTH" -H 'content-type: application/json' \
  -d '{"path":"/photos/2026","name":"2026","recursive":true,"readonly":true}'
```

**E. 分享一个相册(24h)并拿公开链接**

```bash
curl -sS -X POST "$BASE/online-shares" -H "$AUTH" -H 'content-type: application/json' \
  -d '{"kind":"album","target":"'"$CODE"'","hours":24}'     # → data.url = https://…/v/<token>
curl -sS "$BASE/online-shares?kind=album&target=$CODE" -H "$AUTH"   # 列表 / 浏览量
curl -sS -X DELETE "$BASE/online-shares/<id>" -H "$AUTH"            # 立即失效
```

**F. 发一个单文件临时下载链接**

```bash
curl -sS -X POST "$BASE/media/<id>/keys" -H "$AUTH" -H 'content-type: application/json' \
  -d '{"expires":"24h","label":"发给客户"}'          # → data.key = 明文(也是唯一一次从这里拿)
# 链接: https://pgs.example.com/f/<id>?key=<key>
curl -sS "$BASE/media/<id>/keys" -H "$AUTH"        # 随时回看明文
```

**G. 打包整个相册(需 original)**

```bash
JOB=$(curl -sS -X POST "$BASE/jobs/pack" -H "$AUTH" -H 'content-type: application/json' \
  -d '{"album":"'"$CODE"'","password":"可选","expireHours":48}')
curl -sS "$BASE/jobs/<jobId>" -H "$AUTH"           # 进度 + 最终 url
```

**H. 压缩包直链入库(服务器自己下,不占本地上行)**

```bash
curl -sS -X POST "$BASE/jobs/archive/fetch" -H "$AUTH" -H 'content-type: application/json' \
  -d '{"url":"https://example.com/photos.zip","album":"'"$CODE"'","autoSub":true}'
```

**I. 定位一个"看不见的文件"**

1. `GET /media/<id>` 404 → 要么不存在,要么当前账户不可见(二者故意不区分);
2. 换 `browse.private` 账户再试;
3. 仍 404 → 看 `GET /blocklist`(被排除)、`GET /status/corrupt`(处理失败);
4. 磁盘上有、库里没有 → `POST /albums/<code>/scan` 重扫挂载相册。

> CLI 等价命令:`pgs media get <id>` / `pgs blocklist list` / `pgs album scan <code>`。

