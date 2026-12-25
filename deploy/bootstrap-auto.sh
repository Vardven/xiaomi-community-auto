#!/usr/bin/env bash
# 在测试站点上一键拉起 auto 面板（xiaomi-community-auto），并指向本机求解服务。
# 用法：SOLVER_TOKEN=xxx SETUP_TOKEN=yyy DATA_KEY=zzz bash bootstrap-auto.sh
# 可选：AUTO_DIR / REPO / BRANCH / AUTO_PORT / SOLVER_HOST / SOLVER_PORT / COOKIE_SECURE
set -euo pipefail

AUTO_DIR=${AUTO_DIR:-/opt/xiaomi-community-auto}
REPO=${REPO:-https://github.com/Vardven/xiaomi-community-auto.git}
BRANCH=${BRANCH:-test}
AUTO_PORT=${AUTO_PORT:-8787}
SOLVER_HOST=${SOLVER_HOST:-127.0.0.1}
SOLVER_PORT=${SOLVER_PORT:-8880}
COOKIE_SECURE=${COOKIE_SECURE:-false}
SOLVER_TOKEN=${SOLVER_TOKEN:?缺少 SOLVER_TOKEN（与求解端一致）}
SETUP_TOKEN=${SETUP_TOKEN:-$(openssl rand -hex 16)}
DATA_KEY=${DATA_KEY:-$(openssl rand -hex 32)}

say() { printf '\n\033[1m== %s\033[0m\n' "$1"; }

say "1/5 拉代码（$BRANCH）"
if [ -d "$AUTO_DIR/.git" ]; then
  git -C "$AUTO_DIR" fetch origin "$BRANCH"
  git -C "$AUTO_DIR" checkout "$BRANCH"
  git -C "$AUTO_DIR" reset --hard "origin/$BRANCH"
else
  mkdir -p "$(dirname "$AUTO_DIR")"
  git clone --branch "$BRANCH" "$REPO" "$AUTO_DIR"
fi

say "2/5 构建镜像"
cd "$AUTO_DIR"
docker build -t xiaomi-community-auto:test .

say "3/5 启动容器（selfhosted 模式，指向本机求解服务）"
docker rm -f xiaomi-community-auto >/dev/null 2>&1 || true
docker run -d --name xiaomi-community-auto --restart unless-stopped \
  -p "$AUTO_PORT:8787" \
  -v "$AUTO_DIR/data:/data" \
  -e DATA_KEY="$DATA_KEY" \
  -e SETUP_TOKEN="$SETUP_TOKEN" \
  -e COOKIE_SECURE="$COOKIE_SECURE" \
  -e CAPTCHA_PROVIDER=selfhosted \
  -e CAPTCHA_API_BASE="http://host.docker.internal:$SOLVER_PORT" \
  -e CAPTCHA_API_KEY="$SOLVER_TOKEN" \
  -e CHECKIN_SOLVER_TIMEOUT_MS=80000 \
  xiaomi-community-auto:test

# 容器里访问宿主机求解服务：Linux 上 host.docker.internal 需要映射到网桥网关
if ! docker exec xiaomi-community-auto sh -c "wget -q -T 3 -O - http://host.docker.internal:$SOLVER_PORT/health >/dev/null 2>&1"; then
  GW=$(docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}' 2>/dev/null || true)
  if [ -n "${GW:-}" ]; then
    echo "host.docker.internal 不通，改用网桥网关 $GW"
    docker rm -f xiaomi-community-auto >/dev/null 2>&1 || true
    docker run -d --name xiaomi-community-auto --restart unless-stopped \
      -p "$AUTO_PORT:8787" \
      -v "$AUTO_DIR/data:/data" \
      -e DATA_KEY="$DATA_KEY" \
      -e SETUP_TOKEN="$SETUP_TOKEN" \
      -e COOKIE_SECURE="$COOKIE_SECURE" \
      -e CAPTCHA_PROVIDER=selfhosted \
      -e CAPTCHA_API_BASE="http://$GW:$SOLVER_PORT" \
      -e CAPTCHA_API_KEY="$SOLVER_TOKEN" \
      -e CHECKIN_SOLVER_TIMEOUT_MS=80000 \
      xiaomi-community-auto:test
  fi
fi

say "4/5 等面板就绪"
for i in $(seq 1 40); do
  if curl -sS -m 3 "http://127.0.0.1:$AUTO_PORT/api/status" >/dev/null 2>&1; then
    echo "就绪（第 ${i} 次探测）"
    break
  fi
  sleep 2
  [ "$i" = 40 ] && { echo "面板没起来，看 docker logs xiaomi-community-auto"; exit 1; }
done

say "5/5 完成"
cat <<EOF
面板：http://<测试站点IP>:$AUTO_PORT
部署令牌 SETUP_TOKEN：$SETUP_TOKEN
DATA_KEY：$DATA_KEY
首次打开：输入部署令牌 → 设置管理员密码 → 左侧「求解服务」页
EOF
