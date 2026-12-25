# 部署到测试站点

三个脚本，都在测试站点上跑（Ubuntu 22.04+，有 docker + docker compose）：

| 脚本 | 做什么 |
| --- | --- |
| `bootstrap-solver.sh` | 拉 `test` 分支 → 写 `.env` → `docker compose up -d --build` → 等 `/health` → 没内核就装一个 |
| `bootstrap-auto.sh` | 拉 `test` 分支 → `docker build` → `docker run` 面板，`CAPTCHA_PROVIDER=selfhosted` 指向求解服务 |
| `verify.sh` | 对已起的求解服务做端到端验证：健康 → 内核 → 出口池 → 探活 → 试跑换签到 token |

## 一次跑完

```bash
# 在测试站点上（SSH 进去）
export SOLVER_TOKEN=$(openssl rand -hex 32)     # 两个脚本共用这一个
export SETUP_TOKEN=$(openssl rand -hex 16)      # 面板首次初始化的部署令牌
export DATA_KEY=$(openssl rand -hex 32)         # 凭据加密密钥

bash deploy/bootstrap-solver.sh
bash deploy/bootstrap-auto.sh
HOST=http://127.0.0.1:8880 TOKEN=$SOLVER_TOKEN bash deploy/verify.sh
```

`bootstrap-solver.sh` 会把 `SOLVER_TOKEN` 打在最后，`bootstrap-auto.sh` 会打印 `SETUP_TOKEN` / `DATA_KEY` —— **记下来**，面板初始化要用。

## 手机出口

手机上的 `android-exit` App 起 SSH 反向隧道到测试站点，落到服务器 `127.0.0.1:10808`。
求解服务每 60 秒自动探一次，通了就登记成 `auto:127.0.0.1:10808`（kind=phone），面板「求解服务 → 出口池」里能看到。

端口不是 10808 就在求解端 `.env` 里加：

```
PHONE_EGRESS=127.0.0.1:10808,127.0.0.1:10809
```

## 面板首次初始化

1. 浏览器打开 `http://<测试站点IP>:8787`
2. 输入 `SETUP_TOKEN` → 设置管理员密码
3. 左侧「求解服务」页：
   - 顶部状态：`服务版本 / 内核 / 出口数 / 队列`
   - 出口池：等手机出口出现，或手动登记 `127.0.0.1:10808`
   - 「试跑换 token」：通了会显示 token 前缀和耗时
4. 回「账号概览」扫码加号

## 常见问题

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 面板「求解服务」页红色横幅 | `CAPTCHA_API_BASE` 不通或令牌不对 | 看 `docker logs xiaomi-community-auto`；确认 `CAPTCHA_API_KEY` == 求解端 `SOLVER_TOKEN` |
| 试跑报 `E_NO_EGRESS` | 出口池为空 | 开手机出口 App，等 60 秒；或手动登记 |
| 试跑报 `E_KERNEL` | 没激活内核 | 面板「求解服务 → 内核 → 拉取最新内核」，或跑 `bootstrap-solver.sh` 第 5 步 |
| 容器里连不上 `host.docker.internal` | Linux 默认不解析这个域名 | `bootstrap-auto.sh` 会自动回退到 docker 网桥网关地址 |
| 面板是 http 但 `COOKIE_SECURE=true` | 登录后立刻掉线 | 改回 `COOKIE_SECURE=false`，套 HTTPS 后再开 |
