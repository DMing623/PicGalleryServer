#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
#
# 在 InstaBox 机器上用 hacdias/webdav:latest 部署一个测试用 WebDAV 服务,灌入示例图片并发布公网 HTTPS 地址,
# 用于验证本项目的「挂载 WebDAV」功能。
#
# 用法:
#   export INSTABOX_API_URL=https://api.instabox.sh
#   export INSTABOX_API_KEY=ibk_...            # 只放环境变量,不要写入仓库
#   scripts/webdav-instabox.sh <机器名或ID> [用户名,默认 pgs] [密码,默认随机生成]
#
# 可选环境变量:
#   DAV_PORT=6060          容器与发布端口
#   DAV_NAME=pgs-webdav    容器名
#   SAMPLES=./dav-samples  示例图片目录(不存在则用 scripts/webdav-samples.mjs 生成;需要 sharp,即先 npm ci)
#   IB="npx --yes instabox@latest"
#
# 做的事:
#   1. 生成示例图片(风景/抽象/旅行/日本…多层目录),推到机器的 ~/pgs-webdav/data
#   2. 写 config.yml(hacdias/webdav v5 格式,用户权限 CRUD,密码用 `webdav bcrypt` 生成 {bcrypt} 哈希)
#   3. docker run -d --restart unless-stopped hacdias/webdav:latest -c /config.yml
#   4. instabox port publish 发布公网 HTTPS URL,并用 curl PROPFIND 自检(无凭据应 401,带凭据应 207)
set -euo pipefail
MACHINE="${1:?用法: $0 <机器名或ID> [用户名] [密码]}"
DAV_USER="${2:-pgs}"
DAV_PASS="${3:-$(head -c 18 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 16)}"
PORT="${DAV_PORT:-6060}"
NAME="${DAV_NAME:-pgs-webdav}"
SAMPLES="${SAMPLES:-./dav-samples}"
: "${INSTABOX_API_KEY:?请先 export INSTABOX_API_KEY}"
IB="${IB:-npx --yes instabox@latest}"
ROOT="${PWD}"

echo "== 1. 示例图片 =="
if [ ! -d "$SAMPLES" ]; then node "$(dirname "$0")/webdav-samples.mjs" "$SAMPLES" 6; fi

echo "== 2. 推送到 $MACHINE =="
$IB resume "$MACHINE" >/dev/null 2>&1 || true
$IB exec --timeout 60 "$MACHINE" -- 'mkdir -p ~/pgs-webdav && rm -rf ~/pgs-webdav/data && mkdir -p ~/pgs-webdav/data'
$IB cp -r "$SAMPLES/." "$MACHINE:pgs-webdav/data/"

echo "== 3. 写配置并启动 hacdias/webdav =="
# hacdias/webdav v5 要求密码为 {bcrypt} 哈希:在机器上用镜像自带的 `webdav bcrypt` 生成(密码经 stdin,不进 shell 历史)
PASS_B64=$(printf '%s' "$DAV_PASS" | base64 | tr -d '\n')
$IB exec --timeout 300 --stream "$MACHINE" -- bash -lc "
set -e
D=docker; \$D info >/dev/null 2>&1 || D='sudo -n docker'
cd ~/pgs-webdav
PASS=\$(echo '$PASS_B64' | base64 -d)
HASH=\$(printf '%s\n' \"\$PASS\" | \$D run -i --rm hacdias/webdav:latest bcrypt)
cat > config.yml <<YAML
address: 0.0.0.0
port: ${PORT}
directory: /data
permissions: R
users:
  - username: ${DAV_USER}
    password: \"{bcrypt}\$HASH\"
    permissions: CRUD
YAML
chmod -R a+rwX data
\$D pull -q hacdias/webdav:latest >/dev/null
\$D rm -f $NAME >/dev/null 2>&1 || true
\$D run -d --name $NAME --restart unless-stopped -p ${PORT}:${PORT} \
  -v \$PWD/config.yml:/config.yml:ro -v \$PWD/data:/data hacdias/webdav:latest -c /config.yml
sleep 2; \$D logs --tail 5 $NAME
curl -s -o /dev/null -w 'local no-auth: %{http_code}\n' -X PROPFIND -H 'Depth: 0' http://127.0.0.1:${PORT}/
curl -s -o /dev/null -w 'local auth:    %{http_code}\n' -u \"\$(printf '%s:%s' '${DAV_USER}' \"\$PASS\")\" -X PROPFIND -H 'Depth: 1' http://127.0.0.1:${PORT}/
"

echo "== 4. 发布公网 URL =="
$IB port publish "$MACHINE" "$PORT" --name "$NAME" --public 2>&1 || true
$IB port ls "$MACHINE" 2>&1 || true
echo
echo "用户名: $DAV_USER"
echo "密码:   $DAV_PASS"
