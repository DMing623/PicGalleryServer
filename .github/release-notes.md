## v1.7.1 — 审查清单修复与功能优化

> 镜像:`ghcr.io/dming623/picgalleryserver:latest` / `:1.7.1` / `:1.7`(CI 与 Test 通过后由 GitHub Actions 构建)
> 升级:`docker compose pull && docker compose up -d`

### 安全与权限
- 修复登录限流可被绕过的问题:按「用户名 + IP」分桶,成功登录不再清空整个 IP 的失败计数
- 修复批量删除权限校验顺序、分享撤销后 HD 令牌仍短暂可用、`/media/exists` 可探测不可见相册等问题
- 修复挂载相册在扫描进行中被删除时,勾选删除源文件却漏删的竞态
- 新增审计日志、全局密钥轮换窗口、门禁通行证绑定来源(`GATE_BIND`)、会话滑动续期与登录设备列表(可单独踢下线)

### 行为变化(升级前请留意)
- 删除挂载相册时的 `purge` 行为已收紧,避免误删源文件
- `GET /albums/:code/status` 现在需要登录

### 功能
- 导入后台任务、批量打包、以图搜图与查重、批次通知合并与通知偏好
- 在线分享支持访问口令、只分享某类文件、是否允许下载原图
- 修复部分新上传图片要等约 5 分钟才能被「找相似」匹配到的问题
- 分享页下载按钮不再遮挡缩放控件;相册备注按 Markdown 渲染
- CLI 新增 `archive upload/url`、`media wait`、`upload --wait`、`profile`、`backup`,并补齐 share / pack / jobs / batch / mount 等命令

### 运维与性能
- 单实例锁(`ALLOW_MULTI_INSTANCE`)、容量预测、结构化日志(`LOG_FORMAT=json`,带 requestId)
- 缓存、分页与缩略图响应等性能优化

### 发布流程
- 镜像构建前强制通过 CI 与 Test;Release 自动附带源代码 zip
