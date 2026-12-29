# PicGalleryServer v1.7.0 后端审查:确认的问题

> **处理进度**:§1 的 B1–B10 全部已修复并经自动化测试核实(✅);§2、§3 为核实记录,无待办。

> 审查对象:`origin/main` = v1.7.0(tag `v1.7.0`,提交 `8506f8b`)。所有结论都以该版本代码为准,并在 demo 实例(`1.7.0`,镜像 `latest`)上做过对应的接口验证;涉及挂载 / WebDAV 的条目额外用临时挂载目录与一次性 WebDAV 容器([hacdias/webdav](https://github.com/hacdias/webdav),测试后已销毁)实测。
> 本文件只记**问题**,不记建议;功能/优化建议见同目录 `issue.md`。
> 约定:每条给出「位置 / 现象 / 影响 / 复现 / 建议」。确认的放 §1,存疑的放 §2,核实后确认是刻意设计的放 §3(避免下次重复提)。修掉一条就删一条,不要留"已修复"条目。
> **生命周期(重要)**:`bug.md` / `issue.md` 是**一次性审查产物**,不是长期文档。全部条目处理完(或明确降级为设计)后,请**删除这两个文件**,随后再升 `VERSION`(改 `VERSION` 会触发镜像构建);不要让它们留在发布分支里冒充项目文档。长期事实请写进 `project.md` / `docs/file.md` / `docs/api.md`。

---

## 1. 确认的问题

### B1. 任意一次成功登录会清空整个 IP 维度的失败计数 → 跨账户爆破绕过 IP 限流 ✅ 已完成
> 完成说明:三层桶,成功不清 IP 桶
- **位置**:`src/server/auth.ts:358`(`clearLoginFailures`)、`247`(成功路径调用)。
- **现象**:`clearLoginFailures(ip, username)` 执行 `fails.delete(ip)` + `userFails.delete(username)`,即**成功登录一次就把该 IP 的失败计数清零**,而不是只清 `(username, ip)` 这一个组合。
- **影响**:攻击者只要拥有**任意一个**有效账户,就能"打 9 次受害账户 → 用自己的账户成功登录一次 → 计数归零"循环,IP 维度(`FAIL_MAX_IP=10/10min`)对跨账户爆破完全失效,只剩用户名维度(`FAIL_MAX_USER=20/10min`)。这与 `FAIL_MAX_IP` 的注释语义("同一 IP 10 次失败即锁")不符。
- **复现**:同一 IP 下对 `victim` 连续失败 9 次 → 用 `attacker` 正确密码登录 1 次 → 再对 `victim` 失败 9 次仍返回 401(而不是 429)。
- **建议**:成功时只清 `(username, ip)` 组合桶;IP 桶按滚动窗口自然过期,或成功时只减 1(把"成功"当作一次弱抵消)。

### B2. `trustedSources` 让"曾成功登录过的 IP"永久(30 天)跳过用户名维度限流 ✅ 已完成
> 完成说明:信任期 1 天,改密清记录
- **位置**:`src/server/auth.ts:325-336`(`TRUSTED_TTL_MS = 30 天`、`markTrustedSource`、`isTrustedSource`),调用点在 `checkUserRate`。
- **现象**:某个 `(username, ip)` 只要成功登录过一次,30 天内从该 IP 尝试该用户名**不再计入**用户名失败桶。
- **影响**:共享出口 IP(NAT、公司网络、云函数出口)一旦泄露过密码,攻击者在同一出口上对同一用户名可以无限次尝试(只剩 IP 维度,而 IP 维度又会被 B1 重置)。改密码后该信任记录仍然有效——最危险的窗口恰好是"发现异常并改密码"之后。
- **建议**:信任期缩到 1 天以内;`bumpTokenVersion` / 改密码时清掉该用户名的全部 trust 记录;或"信任"只用于本地环境白名单(显式配置)而不是自动学习。

### B3. `lruSet` 名字是 LRU,实现是 FIFO(命中不刷新位置) ✅ 已完成
- **位置**:`src/server/auth.ts:148-154`,用于 `basicCache`(上限 1000)、`userCache`(2000)、`trustedSources`(5000)。
- **现象**:`lruSet` 在 `map.size >= max` 时删 `map.keys().next()`(最老的插入项),读命中时不做 `delete`+`set`,所以热点条目会被**顺序淘汰**。
- **影响**:
  1. 密码校验缓存(`basicCache`,60s)与用户对象缓存(`userCache`,15s)在多人同时使用时会频繁未命中,每次未命中都要一次 DB 查询(scrypt 结果缓存失效的代价更明显);
  2. `userCache` 被淘汰后,禁用 / 降权账户的 15 秒生效窗口表现不一致(有时立刻查库,有时仍在缓存)。
- **复现**:并发 100+ 个不同 Basic 凭据请求后,再请求最早的那一个,缓存必然未命中(`/status` 的 DB 调用数可见)。
- **建议**:命中时重插(`if (map.has(k)) map.delete(k); map.set(k, v)`),或换成 `Map` + 单独 `Map` 索引实现真 LRU。

### B4. `POST /media/batch` 的 `purge` 权限校验位于"过滤后为空"的早退之后 ✅ 已完成
- **位置**:`src/server/media/service.ts:585-593`(`ids` 模式)与 `561-565`(`scope` 模式)。
- **现象**:`ids` 过滤后为空时直接 `return {affected:0, purge: body.purge === true}`,而 `can(user,"media.purge")` 的校验在其后。`viewer` / `curator` 发 `{"action":"delete","ids":[],"purge":true}`(或全是不可见 id)拿到 **HTTP 200 + `purge:true`**;同样的请求带上一个可见 id 则 **403**。
- **影响**:不是越权(没有任何文件被删),但同一个请求的成功与否取决于数据状态,前端/自动化脚本会把"200 + purge:true"当成"物理删除已被接受",后续逻辑走错分支。也让权限探测变得含糊。
- **建议**:把 `if (body.purge === true && !can(user,"media.purge")) throw E.forbidden(...)` 提到两个早退分支之前(只校验 `purge === true`)。

### B5. `includeFailed=1` 在无 `media.edit` 时被静默忽略 ✅ 已完成
- **位置**:`src/server/api/media.ts:49`(`boolParam(...) && can(ctx.user,"media.edit")`)、`src/server/media/service.ts:108-114`。
- **现象**:没有 `media.edit` 的账户传 `includeFailed=1`,接口返回 200 且**不含失败记录**,不报错也不提示。
- **影响**:调用方无法区分"这个相册没有失败文件"和"你没有权限看失败文件";排查"文件传上来但看不到"时最容易踩。与 `purge` / `media.delete` 等"缺权限就 403"的其它路径不一致。
- **建议**:显式传了 `includeFailed=1` 但无权限 → 403 `forbidden`(消息带 `需要权限: media.edit`);同时 `POST /media/batch` 的 `scope` 模式保持现状(内部使用,不对外暴露)。

### B6. 明文下载密钥会进访问日志(`GET /keys/verify?key=`、遗留 `DELETE /keys?key=`) ✅ 已完成
- **位置**:`src/server/api/admin.ts:60`(`GET /keys/verify`)、`44`(`DELETE /keys?key=…`);CLI 的 `pgs key rm --key` 仍走后者。
- **现象**:密钥作为 **query 参数**出现在请求行里,反代、CDN、容器访问日志默认都会完整记录。
- **影响**:日志一旦被读(运维、日志平台、泄露的 ELF),等于泄露可下载全站原文件的全局密钥;与"全局密钥只存哈希、明文只显示一次"的设计直接冲突。
- **建议**:CLI 全部改用 `POST /keys/verify` 与 `POST /keys/revoke`;两个 GET/DELETE 兼容入口在文档里标注"仅兼容、勿用于新代码",并确认它们带 `cache-control: no-store`;后续大版本直接移除。

### B7. `GET /media/:id/original-file` 返回的不是原始字节,而是重编码后的 PNG ✅ 已完成
- **位置**:`src/server/hd/original.ts:289`(`serveOriginalFile` → `sharp` 旋转 / 重编码 → PNG)。
- **现象**:接口名与 `original-*` 前缀让人以为是"原图下载",实际输出是**经 sharp 处理的显示用 PNG**(EXIF/XMP 全丢、体积往往更大、ICC 可能被转换)。
- **影响**:维护者/脚本很容易拿它当"下载原图"用,得到与源文件不一致的字节(对比哈希、二次分发、取证场景都会出错)。真正返回原始字节的是 `GET /media/:id/file`。
- **建议**:响应加 `x-pgs-rendered: 1`(或 `x-pgs-source: derived`),并在路由注释、`project.md` 与 `docs/api.md` 明写"非原始字节";长期看改名 `original-render` 更彻底。

### B8. 在线分享被撤销后,已签发的分享 HD 令牌在过期前仍然可用(≤90s) ✅ 已完成
- **位置**:`src/server/shares.ts`(`/share/:token/m/:id/hd-token` 复用 `hd/service.ts` 的令牌),令牌载荷只有 `{m,s:"hd",u,w,exp}`,不含分享 id/版本。
- **现象**:撤销分享(`DELETE /online-shares/:id`)或改期后,撤销前拿到的 hd-token 仍能换到该图的高清预览,直到令牌自然过期(默认 90s)。
- **影响**:低风险(只泄露一张已分享过的图的预览,且带游客水印),但语义与"撤销立即失效"不符;对"误分享敏感图后立刻撤销"的场景不够干净。
- **建议**:分享 HD 令牌载荷加入分享 id 或分享版本,校验时确认分享仍存在且未过期;或分享撤销时把该分享的令牌加入短期黑名单。

### B9. 挂载相册删除:`--purge` 单独出现就会物理删除源文件,`--delete-media` 对挂载相册不起作用 ✅ 已完成
- **位置**:`src/server/albums.ts:1067-1095`(挂载相册分支)、`cli/pgs.mjs:510`(`DELETE /albums/:code?media=…&purge=…`)、CLI 帮助 `cli/pgs.mjs:376`。
- **现象**(demo 实测,可写挂载 `/app/data/qa171-mnt`):
  1. `DELETE /albums/dir_x?media=move&purge=1`(`pgs album rm dir_x --purge`,**没有** `--delete-media`)→ 目录内 `a.jpg` / `b.jpg` 被真实删除;
  2. `DELETE …?media=delete&purge=0`(`--delete-media`,无 `--purge`)→ 记录全删、源文件保留(等价于普通的"解除挂载"),`--delete-media` 在挂载相册上没有额外作用;
  3. `DELETE …?media=delete&purge=1` 对只读挂载直接 403(必须先在相册设置里关掉只读),即"删相册"这个动作被"文件是否可写"卡住。
- **影响**:挂载分支无条件执行 `deleteMediaByIds(rows, opts.purge, …)`,完全不看 `opts.media`,所以两个参数在挂载相册上语义脱钩:用户以为 `--purge` 只是"连媒体一起删"的修饰符,实际它是**唯一开关**,单独出现就会删掉服务器上用户自己的照片;反过来 `--delete-media` 看起来是"删文件",实际什么都不额外做。CLI 帮助对 `--purge` 没有任何说明,代码里 `挂载根相册 / purge:只清理登记信息` 的注释也与实测行为相反。这是最容易造成不可恢复数据损失的一处。
- **建议**:
  1. 挂载分支只在 `opts.media === "delete" && opts.purge` 时才把 `purge=true` 传给 `deleteMediaByIds`;`media=move + purge` 直接 400(或忽略 `purge` 并在响应里回显 `purged:false`),让"只删记录 / 连文件一起删"由 `media` 与 `purge` 两个维度共同决定;
  2. CLI 帮助写清:`album rm <挂载相册> [--delete-media] [--purge]`,`--purge` 会删除挂载目录里的真实文件,且只读挂载必须先关闭只读(或先去掉 `--purge`);
  3. 修正 `albums.ts` 里"只清理登记信息"的注释,并给 `--purge` 加二次确认(交互式)或要求 `--yes`;
  4. 在 `docs/api.md` 的 `DELETE /albums/:code` 与 CLI §1 标注:挂载相册的删除默认是**解除挂载、保留源文件**,重新挂载会重新索引;只有显式 `delete+purge` 才动源文件。
- **对照**:WebDAV 相册的处理是对的——挂载根 `--purge` 一律 403("不能物理删除整个 WebDAV 目录"),子相册 `--purge` 才删云端目录(实测 `sub/two.jpg` 与 `sub/` 均被删除)。

### B10. `POST /media/exists` 在不带 `album`/`dir` 时按全库比对,可探测不可见相册里的文件 ✅ 已完成
- **位置**:`src/server/api/media.ts:330-345`(无目标时 `where = inArray(media.hash, hashes)`,不叠加可见性)。
- **现象**(demo 实测,把 `browse.private` 临时收紧到 `manager/admin` 后):
  - `uploader` 账户 `GET /media/<id>` → 404,`GET /albums` 看不到该私有相册;
  - 但 `POST /media/exists {"hashes":[<该文件的 sha256>]}` → `200 {existing:[{hash,id,album}]}`,直接给出私有相册里的**媒体 id 与相册 id**;带 `album=<看不见的相册 code>` 时才是 404。
- **影响**:能确认"某张已知图片在本实例的私有相册里",并拿到 id(虽然不能继续读内容),属于弱信息泄露;对"用哈希表探测管理员是否收藏了某张图"的场景是可用的。默认配置下 `browse.private` 最低是 `viewer`,登录用户本来就能看私有相册,所以默认配置不构成越权;但只要管理员按 B 系列建议把 `browse.private` 提到 `manager`,这个接口就成了旁路。
- **建议**:无目标模式按调用者可见相册过滤(`visibleIds` 为 `null` 时不过滤;否则 `and(inArray(media.hash, hashes), inArray(media.albumId, [...ids]))`);确需跨相册比对的 CLI 幂等同步显式传 `album`/`dir`(现在就是这么用的)。若坚持保留全库模式,加 `?global=1` 并要求 `browse.private`。

## 2. 上一轮"需后续确认"的落实结果(5 条已全部核实)

原来列为 Q1–Q5 的疑点已在 demo 上逐条验证,结论已经合并到对应位置,本节不再保留待确认项:

| 原编号 | 结论 | 现在的归属 |
|---|---|---|
| Q1 挂载相册 `--purge` 删源文件 | **确认是缺陷(危险脚枪)**:`--purge` 单独出现就删真实文件,`--delete-media` 在挂载相册上不控制删除;只读挂载反而 403 | §1 **B9** |
| Q2 `normalizeOrders` 读路径写库 | **设计如此,可接受**:实测稳态 `GET /albums` 的 `n_tup_upd = 0`;人为把 `sort_order` 改成 99 后,下一次读树只 UPDATE 1 行并收拢回 1..N,再读为 0。仅"有异常"时写,且只写变化行 | §3 设计表 |
| Q3 `/media/exists` 全库比对 | **确认是缺陷(弱信息泄露)**:收紧 `browse.private` 后,uploader 看不到私有相册,却能用哈希换到媒体 id / 相册 id | §1 **B10** |
| Q4 分享子相册用 `visibility` | **与 `effectivelyPublic` 等价**:实测 A(public) > B(private) > C(public) 时 B、C 都不在分享里;把 B 改 public 后两者都出现。分享根自身即使是 private 也按"能力令牌"暴露(需 `share` 权限创建),属设计 | §3 设计表 |
| Q5 水印 6 位短码 | **设计如此**:36 bit,10 万账户内碰撞概率可忽略;反查返回数组已兜底。若要求"一码一人"再扩位 | §3 设计表 |

> 说明:bug.md / issue.md 本身是临时审查产物,处理完请删除并升 `VERSION`,见文件头的生命周期说明。

---

## 3. 经核实为设计如此(不是缺陷,避免重复提)

| 现象 | 结论与依据 |
|---|---|
| 游客/低权限账户访问不可见对象得到 **404** 而不是 403 | 刻意统一,避免用状态码枚举对象是否存在(`media/service.ts#getVisible`、`albums.ts#resolveAlbum`)。 |
| `GET /media/:id/file` 对无 `original` 的登录用户返回 403 `invalid_key`(而不是 401/403 forbidden) | 原文件保护矩阵:`file/stream` 只认下载密钥或 `original`,错误码统一为 `invalid_key` 以免提示"你有账号但缺权限"(`files.ts#serveMedia`)。 |
| `GET /media/:id/keys` 返回单文件密钥明文 | 刻意设计:单文件密钥只对一张图有效,管理员需要随时回看链接;全局密钥仍然只存哈希。需要 `keys`(=admin)权限。 |
| `browse.private` 的默认最低称号是 `viewer`,导致普通登录用户就能看所有私有相册 | 刻意设计:登录即被视为站内成员;真正的"私密"边界是**游客**。要收紧就在「设置 → 权限管理」把它提到 `manager`。 |
| `POST /media/batch` 对不可见 id 静默忽略(不报 404) | 同上,避免枚举;`count`/`ids` 只读模式也遵守同一可见性。 |
| 只读挂载 / WebDAV 的写入请求一律 403,WebDAV 不允许改名与跨相册移动 | 防止"库里有、盘上没有"或"显示在 A、实际在 B";`albums.ts#renameMediaFile`、`assertWebdavMovable`。 |
| `POST /albums/:code/scan` 需要 `album.mount` 而不是 `album.manage` | 扫描会读服务器文件系统,按"挂载"权限收敛;建/改相册才用 `album.manage`。 |
| `page-access.ts` 以 `ip="local"` 调用 `authenticate`,不参与 IP 指纹分桶 | 只用于服务端渲染页面外壳(不含图库数据),真正的授权在 `/api/v1` 与 `/f/:id`;异常一律按"未挡住"处理,避免页面 500。 |
| `export const dynamic = "force-dynamic"` 的 `/api/health` 不查数据库 | liveness 与 readiness 分离:数据库抖动不应让容器被判死重启;要查库用 `/api/v1/health/ready`。 |
| 打包分享额外要求 `original` 权限 | 打包读的是原文件字节,否则 `share` 权限等于绕过原文件保护(`archive/pack.ts#createPack`)。 |
| 上传时 `note` 字段在无 `media.edit` 时被忽略 | 上传与备注是两个权限;忽略而不是报错,避免"上传成功但整体 403"的割裂体验(与 B5 的只读查询不同)。 |
| 队列 / 限流 / 缓存 / 相似索引都只在进程内 | 单实例部署假设,写进了 `project.md` §14「已知边界」;多实例会重复处理。 |
| `normalizeOrders` 在 `loadTree` 里写库 | 自愈式规整,**只在序号有空洞 / 重复 / 越界时写**,且只写变化的行。demo 实测:稳态一次读树 `n_tup_upd = 0`;把一行改成 99 后,下一次读树 UPDATE 1 行并收拢回连续序号,再读为 0。单实例可接受;若将来支持只读副本,再改成"写操作时局部规整 + 迁移脚本"。 |
| 分享子相册只按 `visibility` 递归,而非 `effectivelyPublic` | 在"分享根子树"内两者等价:遍历从分享根开始,子相册只有自身 public 才进入,私有一层会截断整条链。demo 实测 A(public) > B(private) > C(public):B、C 均不在分享里;把 B 改 public 后两者都出现。分享私有根相册本身是**能力令牌**语义(需 `share` 权限创建),只暴露该根自身文件,不连带 public 子相册。 |
| 水印短码 `U-XXXXXX` 只有 6 位(36 bit) | 碰撞概率:10 万账户约 0.007%,1000 账户约 7e-6;反查接口已按码分组返回数组,同码不会丢人。可接受;若要求"一码定一人"再扩到 8 位。 |
| WebDAV 挂载根 `--purge` 一律 403,子相册 `--purge` 才删云端 | 防止一条命令清空用户整个 WebDAV 目录;子相册的 `--purge` 明确表示"连云端一起删"(demo 实测 `sub/two.jpg` 与 `sub/` 均被删除),与"purge = 物理删除"一致。 |
| 只读挂载上的 `album rm --delete-media --purge` 返回 403、相册不删 | 先要求关闭只读,避免把"删相册"变成绕过只读保护删文件的路径;代价是删除只读挂载必须去掉 `--purge`(见 B9 的 CLI 说明建议)。 |
