#!/usr/bin/env bash
# 端到端验证一台已经起来的求解服务：健康 → 内核 → 出口 → 换签到 token。
# 用法：HOST=http://127.0.0.1:8880 TOKEN=xxx bash verify.sh
set -uo pipefail

HOST=${HOST:-http://127.0.0.1:8880}
TOKEN=${TOKEN:-}
BRANCH=${BRANCH:-test}
TIMEOUT_MS=${TIMEOUT_MS:-30000}

[ -n "$TOKEN" ] || { echo "缺少 TOKEN（求解端 SOLVER_TOKEN）"; exit 1; }
AUTH=(-H "X-Auth-Token: $TOKEN" -H 'content-type: application/json')
say() { printf '\n\033[1m== %s\033[0m\n' "$1"; }
jget() { grep -o "\"$1\":\"[^\"]*\"" | head -1 | cut -d'"' -f4; }

say "1/5 健康检查"
HEALTH=$(curl -sS -m 10 "${AUTH[@]}" "$HOST/v1/health") || { echo "连不上 $HOST"; exit 1; }
echo "$HEALTH"
echo "$HEALTH" | grep -q '"ok":true' || { echo "健康检查未通过"; exit 1; }

say "2/5 内核"
KERNELS=$(curl -sS -m 10 "${AUTH[@]}" "$HOST/api/kernels")
ACTIVE=$(echo "$KERNELS" | jget active)
if [ -z "${ACTIVE:-}" ]; then
  echo "没有激活内核，安装 $BRANCH 分支内核…"
  curl -sS -m 180 -X POST "${AUTH[@]}" "$HOST/api/kernels/install" -d "{\"branch\":\"$BRANCH\"}"
  echo
  KERNELS=$(curl -sS -m 10 "${AUTH[@]}" "$HOST/api/kernels")
  ACTIVE=$(echo "$KERNELS" | jget active)
fi
echo "激活内核: ${ACTIVE:-<空>}"
[ -n "${ACTIVE:-}" ] || { echo "仍无激活内核，先装内核再重跑本脚本"; exit 1; }

say "3/5 出口池"
EGRESS=$(curl -sS -m 10 "${AUTH[@]}" "$HOST/v1/egress")
echo "$EGRESS"
if echo "$EGRESS" | grep -q '"total":0'; then
  echo "出口池为空：打开手机出口 App 等 60s 自动发现，或手动登记："
  echo "  curl -sS -X POST $HOST/v1/egress/register ${AUTH[*]} -d '{\"name\":\"phone\",\"endpoint\":\"127.0.0.1:10808\",\"kind\":\"phone\",\"ttlSec\":600}'"
fi

say "4/5 探活"
curl -sS -m 120 -X POST "${AUTH[@]}" "$HOST/v1/egress/probe" -d '{}'
echo

say "5/5 试跑换签到 token"
SUBMIT=$(curl -sS -m 30 -X POST "${AUTH[@]}" "$HOST/v1/jobs" \
  -d "{\"type\":\"xiaomi.checkin-token\",\"params\":{\"locale\":\"zh_CN\",\"timeoutMs\":$TIMEOUT_MS}}")
echo "$SUBMIT"
JOB=$(echo "$SUBMIT" | jget id)
[ -n "${JOB:-}" ] || { echo "提交作业失败"; exit 1; }

for i in $(seq 1 40); do
  sleep 2
  STATE=$(curl -sS -m 10 "${AUTH[@]}" "$HOST/v1/jobs/$JOB")
  echo "$STATE" | grep -q '"state":"done"' && { echo "成功："; echo "$STATE"; exit 0; }
  echo "$STATE" | grep -q '"state":"failed"' && { echo "失败："; echo "$STATE"; exit 1; }
done
echo "超时未到终态，最后状态："; echo "$STATE"; exit 1
