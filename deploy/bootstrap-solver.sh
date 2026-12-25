#!/usr/bin/env bash
# 在测试站点上一键拉起求解服务（miclub-checkin-solver）。
# 用法：SOLVER_TOKEN=xxx bash bootstrap-solver.sh
# 可选环境变量：SOLVER_DIR / REPO / BRANCH / SOLVER_PORT / PUBLIC_HOST
set -euo pipefail

SOLVER_DIR=${SOLVER_DIR:-/opt/miclub-checkin-solver}
REPO=${REPO:-https://github.com/Vardven/miclub-checkin-solver.git}
BRANCH=${BRANCH:-test}
SOLVER_PORT=${SOLVER_PORT:-8880}
PUBLIC_HOST=${PUBLIC_HOST:-127.0.0.1}
SOLVER_TOKEN=${SOLVER_TOKEN:-$(openssl rand -hex 32)}

say() { printf '\n\033[1m== %s\033[0m\n' "$1"; }

say "1/6 拉代码（$BRANCH）"
if [ -d "$SOLVER_DIR/.git" ]; then
  git -C "$SOLVER_DIR" fetch origin "$BRANCH"
  git -C "$SOLVER_DIR" checkout "$BRANCH"
  git -C "$SOLVER_DIR" reset --hard "origin/$BRANCH"
else
  mkdir -p "$(dirname "$SOLVER_DIR")"
  git clone --branch "$BRANCH" "$REPO" "$SOLVER_DIR"
fi

say "2/6 写 .env（SOLVER_TOKEN 只在这里出现）"
cat > "$SOLVER_DIR/.env" <<EOF
SOLVER_TOKEN=$SOLVER_TOKEN
PORT=$SOLVER_PORT
EOF
chmod 600 "$SOLVER_DIR/.env"

say "3/6 构建并启动容器"
cd "$SOLVER_DIR"
docker compose up -d --build

say "4/6 等 /health 就绪"
for i in $(seq 1 60); do
  if curl -sS -m 3 "http://127.0.0.1:$SOLVER_PORT/health" >/dev/null 2>&1; then
    echo "就绪（第 ${i} 次探测）"
    break
  fi
  sleep 2
  [ "$i" = 60 ] && { echo "60 次探测仍不可用，看 docker compose logs -f"; exit 1; }
done

say "5/6 确认有激活内核"
ACTIVE=$(curl -sS -m 10 -H "X-Auth-Token: $SOLVER_TOKEN" "http://127.0.0.1:$SOLVER_PORT/api/kernels" \
  | grep -o '"active":"[^"]*"' | head -1 | cut -d'"' -f4 || true)
if [ -z "${ACTIVE:-}" ]; then
  echo "没有激活内核，安装 test 分支内核…"
  curl -sS -m 120 -X POST "http://127.0.0.1:$SOLVER_PORT/api/kernels/install" \
    -H "X-Auth-Token: $SOLVER_TOKEN" -H 'content-type: application/json' \
    -d "{\"branch\":\"$BRANCH\"}"
  echo
  ACTIVE=$(curl -sS -m 10 -H "X-Auth-Token: $SOLVER_TOKEN" "http://127.0.0.1:$SOLVER_PORT/api/kernels" \
    | grep -o '"active":"[^"]*"' | head -1 | cut -d'"' -f4 || true)
fi
echo "激活内核: ${ACTIVE:-<空>}"

say "6/6 完成"
cat <<EOF
求解服务：http://$PUBLIC_HOST:$SOLVER_PORT
SOLVER_TOKEN：$SOLVER_TOKEN
下一步：在测试站点上跑 verify.sh 验证链路
  HOST=http://127.0.0.1:$SOLVER_PORT TOKEN=$SOLVER_TOKEN bash verify.sh
EOF
