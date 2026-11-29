# PicGalleryServer 媒体预览与视频播放体验优化任务清单 (todo.md)

## 阶段 0：仓库克隆、项目结构梳理与任务规划
- [x] 克隆 `PicGalleryServer` 到工作区并通读 `project.md`、`scripts/TESTING.md`
- [x] 创建 `todo.md` 并推送初始任务规划至 GitHub

## 阶段 1：需求一 —— 高清预览保留动态 WebP 动画
- [x] 1.1 新增 `src/server/media/webp.ts`：RIFF/WEBP 容器与 `VP8X`/`ANIM`/`ANMF` 块解析，区分静态 WebP 与动态 WebP，提取宽高、帧数、帧延迟、循环次数、透明通道与完整性信息
- [x] 1.2 更新 `src/server/media/probe.ts` 与 `src/server/media/estimate.ts`：支持 WebP 头部/块探测与动态 WebP 多帧内存估算
- [x] 1.3 更新 `src/server/hd/watermark.ts`：支持动态 WebP 首帧合成水印并保留全部动画帧、帧延迟、循环次数与透明通道；静态图片保持原有处理流程
- [x] 1.4 更新 `src/server/hd/service.ts` 与 `src/server/hd/cache.ts`：实现动态 WebP 多帧缩放、并发合并、旧版静态缓存升级失效，以及超限/异常动画的安全降级策略（`x-pgs-animated: 0|1|degraded`、`x-pgs-degraded-reason`）
- [x] 1.5 更新前端 `src/components/useHd.ts` 与 `src/components/Viewer.tsx`：保持动态 WebP 动画预览与缩放体验，支持降级状态展示

## 阶段 2：需求二 —— MP4 支持 HTTP Range 和 Fast Start
- [x] 2.1 新增 `src/server/media/mp4.ts`：ISOBMFF/MP4 顶层 Box 随机读取解析，判断 `moov` 是否位于 `mdat` 之前（Fast Start 检测）
- [x] 2.2 新增 `src/server/media/faststart.ts`（并联动 `config.ts`、`derive.ts`、`ready.ts`、`api/admin.ts`）：独立视频 Fast Start 派生缓存、FFmpeg 无损重封装（`-c copy -movflags +faststart`）、已满足 Fast Start 免重复处理、并发合并、失败重试与状态管理、LRU+TTL 清理、源删除/重处理清理与失败回退原文件
- [x] 2.3 完善 `src/server/files.ts`、`src/server/storage/index.ts`、`src/app/f/[id]/route.ts`、`src/app/api/v1/[[...path]]/route.ts`：完整支持 GET/HEAD/Range（`bytes=start-end`、`bytes=start-`、`bytes=-suffix`）、200/206/416/304、`ETag`/`Last-Modified`/`If-Range`、客户端断连销毁流、本地随机读取与 S3 原生 Range 优化
- [x] 2.4 优化前端 `src/components/Viewer.tsx`：视频 `<video preload="metadata">` 优先获取元数据，切换视频或关闭查看器时主动释放连接与中止请求

## 阶段 3：测试套件补充、文档同步与最终验证
- [ ] 3.1 新增单元测试（`scripts/unit/webp.test.mjs`、`scripts/unit/mp4.test.mjs`）并在集成测试（`scripts/test-hd.mjs`、`scripts/test-e2e.mjs`）中覆盖动态 WebP 与 MP4 Range / Fast Start 验收用例
- [ ] 3.2 同步更新 `project.md`、`scripts/TESTING.md` 并通过 `check-config.mjs`、`check-docs.mjs`、`test-unit.mjs`、`next typegen`、`tsc`、`npm run build` 及在线集成验证

## 阶段 4：v1.5.3 发布交接（2026-11-29）
- [x] 4.1 覆盖仓库已有且内容有变化的文件，并新增压缩包中的 `scripts/unit/webp.test.mjs`、`scripts/unit/mp4.test.mjs`；无变化文件与敏感文件 `data/secret.key` 跳过
- [x] 4.2 将 `package.json`、`package-lock.json`、`docker-compose.yml`、`.env.example` 与 `project.md` 的版本引用从 `1.5.1` 升至 `1.5.3`
- [ ] 4.3 代码测试与容器测试由项目所有者执行；本次发布流程不运行上述测试
