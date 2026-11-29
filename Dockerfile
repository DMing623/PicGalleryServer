FROM node:24-bookworm-slim AS build
WORKDIR /app

# ---- 构建期占位环境变量 ----
# Next.js 在构建阶段会加载路由模块并收集页面数据。src/db/index.ts 已改为惰性创建连接池,
# 不再强制要求 DATABASE_URL;这里仍给出占位值,仅为兼容任何构建期探测。
# 下列占位值【仅在构建阶段生效】,运行期的真实配置由 docker-compose 注入;
# 最终镜像的运行阶段是全新 FROM,不会携带这些变量,也不含任何真实凭据。
ENV NEXT_TELEMETRY_DISABLED=1 \
    DATABASE_URL=postgresql://build:build@127.0.0.1:5432/build

COPY package.json package-lock.json* ./
RUN npm ci
COPY . .
RUN npm run build
# 裁剪仅开发期依赖(eslint/typescript/drizzle-kit 等),减小最终镜像体积;
# next / pg / drizzle-orm / sharp 均在 dependencies 中,不受影响
RUN npm prune --omit=dev

FROM node:24-bookworm-slim
# tini 负责 PID 1 的信号转发与僵尸进程回收;jemalloc 缓解 glibc 内存碎片(issue §5.1/§6.1)
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg tini libjemalloc2 tzdata \
 && rm -rf /var/lib/apt/lists/*

# TZ:站点默认时区(通知发布时间/日期分组按它换算),可在 compose/.env 里覆盖;
# 部署后仍可在「设置 → 系统状态 → 时区」里修改。
ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/app/data \
    HOME=/home/node \
    XDG_CACHE_HOME=/tmp/.cache \
    TZ=Asia/Shanghai \
    UV_THREADPOOL_SIZE=12 \
    MALLOC_ARENA_MAX=2 \
    NEXT_TELEMETRY_DISABLED=1

# libjemalloc 路径随架构不同(amd64 / arm64),用入口脚本探测后设置 LD_PRELOAD
# 同时处理「旧版本以 root 运行、数据目录属主为 root」的升级场景:
# 容器仍以 root 启动入口脚本,仅修正本系统自己管理的子目录属主,再用 setpriv 降权到 node(uid 1000)重新进入本脚本,
# 使降权后的进程同样走下方的 HOME / XDG_CACHE_HOME 可写性与 fontconfig 缓存目录兜底逻辑(避免 setpriv 保留 HOME=/root 引发 Fontconfig error)。
RUN printf '%s\n' \
  '#!/bin/sh' \
  'set -e' \
  'for p in /usr/lib/x86_64-linux-gnu/libjemalloc.so.2 /usr/lib/aarch64-linux-gnu/libjemalloc.so.2 /usr/lib/libjemalloc.so.2; do' \
  '  if [ -f "$p" ]; then export LD_PRELOAD="$p"; break; fi' \
  'done' \
  '# 升级兼容:老版本容器以 root 写入,数据目录属主为 root,非 root 运行会 EACCES。' \
  '# 只修正本系统管理的子目录,不触碰用户自行挂载的照片目录。' \
  'if [ "$(id -u)" = "0" ]; then' \
  '  D="${DATA_DIR:-/app/data}"' \
  '  if [ -d "$D" ]; then' \
  '    for sub in "" albums derived tmp cache logs branding hdCache; do' \
  '      t="$D/$sub"' \
  '      [ -e "$t" ] || continue' \
  '      [ "$(stat -c %u "$t")" = "1000" ] || chown -R 1000:1000 "$t" 2>/dev/null || true' \
  '    done' \
  '  fi' \
  '  if [ -z "${HOME:-}" ] || [ "${HOME:-}" = "/root" ] || [ "${HOME:-}" = "/" ]; then' \
  '    export HOME=/home/node' \
  '  fi' \
  '  exec setpriv --reuid=1000 --regid=1000 --clear-groups "$0" "$@"' \
  'fi' \
  '# 降权后(uid 1000)或平台直接以 --user 非 root 启动容器时,以当前非 root 身份校验 HOME 与 XDG_CACHE_HOME/fontconfig 可写' \
  'D="${DATA_DIR:-/app/data}"' \
  'if [ -z "${HOME:-}" ] || [ ! -w "${HOME:-/}" ]; then' \
  '  if [ -d /home/node ] && [ -w /home/node ]; then export HOME=/home/node; else export HOME=/tmp; fi' \
  'fi' \
  'if [ -d "$D" ] && [ -w "$D" ] && { [ -z "${XDG_CACHE_HOME:-}" ] || [ "${XDG_CACHE_HOME:-}" = "/tmp/.cache" ]; }; then' \
  '  export XDG_CACHE_HOME="$D/cache"' \
  'fi' \
  'if [ -z "${XDG_CACHE_HOME:-}" ] || ! mkdir -p "${XDG_CACHE_HOME}/fontconfig" 2>/dev/null || [ ! -w "${XDG_CACHE_HOME}/fontconfig" ]; then' \
  '  export XDG_CACHE_HOME="/tmp/.cache-$(id -u)"' \
  '  mkdir -p "$XDG_CACHE_HOME/fontconfig" 2>/dev/null || true' \
  'fi' \
  'if [ -d "$D" ] && [ ! -w "$D" ]; then' \
  '  echo "[pgs-entrypoint] 警告: $D 对当前非 root 用户(uid=$(id -u) gid=$(id -g))不可写,请检查挂载目录权限" >&2' \
  'fi' \
  'exec "$@"' > /usr/local/bin/pgs-entrypoint \
 && chmod +x /usr/local/bin/pgs-entrypoint

WORKDIR /app
COPY --from=build /app ./
# 数据目录与默认字体缓存目录预建并赋权;容器以 root 启动入口脚本修正旧数据属主后 setpriv 降权到 uid 1000,
# 同时将 /var/cache/fontconfig 与 /tmp/.cache 设为 1777 兼容任意 --user <uid> 直接启动。
RUN mkdir -p /app/data /home/node/.cache/fontconfig /var/cache/fontconfig /tmp/.cache/fontconfig \
 && chown -R node:node /app/data /home/node/.cache \
 && chmod 1777 /var/cache/fontconfig /tmp/.cache /tmp/.cache/fontconfig \
 && (fc-cache -f 2>/dev/null || true)

VOLUME ["/app/data"]
EXPOSE 3000

# 健康检查走 liveness 接口(不依赖数据库,避免数据库短暂抖动导致容器被判死)
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/pgs-entrypoint"]
# 直接用 node 启动 next,避免 npm → sh -c → node 的信号转发链(issue §5.1/§10.2)
CMD ["node", "node_modules/next/dist/bin/next", "start"]
