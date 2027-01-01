## v1.7.4 — 全新默认站点图标

> 镜像:`ghcr.io/dming623/picgalleryserver:latest` / `:1.7.4` / `:1.7`
> 升级:`docker compose pull && docker compose up -d`(本版本为重新发布,已装过旧 1.7.4 的实例也请重新 pull)

- **默认站点图标换新**:按原画矢量化为 SVG,纸质纹理底改为纯色,主体图形、半调网点与喷点点缀保留;顶栏 Logo、favicon、登录页、分享页与 PWA 图标同步更换
- 修复更换默认图标后仍显示旧图:默认图标带独立修订号,Service Worker 缓存版本升级
- 适配 iOS 主屏图标与 Android maskable 图标;默认图标接口支持 gzip
- 优化 UI 界面(统一线条图标、搜索框一键清空)
- 「设置 → 关于」新增版本更新提醒
- 修复若干小问题

使用自定义图标的实例不受影响。已安装到主屏幕的 PWA 若图标未立即更新,移除后重新添加即可。
