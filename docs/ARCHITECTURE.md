# 架构：两个仓库怎么联动

> 目标：多账号每天自动拿成长值（签到 / 小程序签到 / 浏览帖子 10s / 拔萝卜）。
> 难点只有一个——**小米社区的签到极验必须从中国大陆 IP 出**，而你的机器在美国。

旧设计的问题：三个地方各有一个界面（auto 面板、solver 自带面板、手机 App），
互相之间靠「人记得去点一下」，账号、出口、内核、任务四份状态互不知情。
新设计把**界面、协议、状态归属**各收敛到一处。

---

## 1. 三个角色，各管一件事

| 角色 | 跑在哪 | 只负责 | 不负责 |
| --- | --- | --- | --- |
| **auto 面板**（`xiaomi-community-auto`） | 美国服务器 / NAS / Workers | 账号、任务编排、执行记录、**唯一的界面** | 不做极验识别，不碰手机网络 |
| **求解服务**（`miclub-checkin-solver`） | 任意一台**能直连手机隧道**的机器（通常就是那台美国服务器） | 出口池、内核调度、作业队列、`/v1` 协议 | 不存账号，不排定时，不做界面 |
| **手机出口 App**（`android-exit/`） | 你的安卓手机 | 把手机网络变成服务器上的 `127.0.0.1:10808` | 不需要知道求解服务存在，也不用填令牌 |

关键决定：**求解服务不自带界面**（`static/` 已删除）。
所有管理动作（看状态、管出口、装内核、刷新代理、试跑）都在 auto 面板的「求解服务」页里，
auto 服务端用 `/api/solver/admin/*` 把请求转发给求解服务，**求解令牌永远不出服务端**。

```
                        ┌──────────────────────────────────────────┐
   浏览器 ──────────────►│  auto 面板  (Node, 美国服务器 :8787)      │
   (唯一界面)            │  账号 / 任务 / 定时 / 记录                │
                        │  /api/solver/*  ──► 转发（带令牌）        │
                        └───────────────┬──────────────────────────┘
                                        │ HTTP  X-Auth-Token
                                        │ {ok,data,error} 信封
                        ┌───────────────▼──────────────────────────┐
                        │  求解服务  (Python :8880)                 │
                        │  /v1/jobs  作业队列（提交→轮询→终态）      │
                        │  /v1/egress 出口池（探活 / 注册 / 注销）   │
                        │  内核：真·极验点选（bili_ticket_gt_python）│
                        └───────────────┬──────────────────────────┘
                                        │ 选一个「活着的出口」
                        ┌───────────────▼──────────────────────────┐
                        │  出口池                                    │
                        │  auto:127.0.0.1:10808  ← SSH 反向隧道      │
                        │  （手机出口 App 一开，求解端自己探到）       │
                        │  proxy:*  ← 节点文件 / 订阅                │
                        └───────────────┬──────────────────────────┘
                                        │ SOCKS5
                                   安卓手机 4G/5G ──► 小米 verify（大陆 IP）
```

---

## 2. 一次签到，谁在什么时候动

1. **auto 到点**（每账号随机分钟）→ `src/run.js` 按 `src/tasks.js` 的任务表逐项执行。
2. **每日签到**需要 token：`src/xiaomi.js` 调 `solveXiaomiCheckinToken()`
   → `src/captcha.js` 判断 provider：
   - `selfhosted` → 走 `src/solver.js` 的 **v1 作业协议**（下面第 3 节）；
   - 其他（2Captcha 等）→ 老路径不变。
3. **求解服务**收到 `POST /v1/jobs {type:"xiaomi.checkin-token"}`：
   - 从出口池挑一个活着的出口（优先 `lastGood`，其次手机出口，其次代理节点）；
   - 用这个出口访问小米 `data` → 拿到 `t=7` 点选 → 内核识别 → 提交 `verify` → 拿 token；
   - 失败自动换下一个出口，全部失败才把 `error.detail.tried` 一起返回。
4. **auto 轮询** `GET /v1/jobs/{id}` 直到 `done/failed`，拿到 token 后调
   `POST /mtop/planet/vip/user/checkinV2`。
5. 结果写进执行记录，面板「账号概览」显示成长值。

> 兼容兜底：求解服务若还是旧版（`/v1/jobs` 返回 404），`src/solver.js` 会抛
> `E_LEGACY`，`captcha.js` 自动回退到旧的 `POST /xiaomi/checkin-token`。
> 所以**先升级哪一边都不会炸**。

---

## 3. 协议：`/v1` 信封

所有 `/v1/*` 响应统一为：

```json
{ "ok": true,  "data": { ... } }
{ "ok": false, "error": { "code": "E_EGRESS_FAIL", "message": "…", "detail": { } } }
```

认证：`X-Auth-Token: <SOLVER_TOKEN>`（或求解端登录后的 Cookie）。

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/v1/health` | 服务/内核/出口/队列概况 |
| GET | `/v1/egress` | 出口列表（含 dead 标记、lastOkAt） |
| POST | `/v1/egress/register` | 登记出口 `{name,endpoint,kind,ttlSec}` |
| POST | `/v1/egress/probe` | 探活（全部或 `{name}`） |
| DELETE | `/v1/egress/{name}` | 注销登记出口 |
| POST | `/v1/jobs` | 提交作业 `{type,params}`，可带 `Idempotency-Key` |
| GET | `/v1/jobs/{id}` | 查作业（`queued/running/done/failed/cancelled`） |
| DELETE | `/v1/jobs/{id}` | 取消作业 |

作业类型：`xiaomi.checkin-token`、`egress.probe`、`egress.refresh`。

错误码（auto 面板直接翻成中文）：

| code | 含义 | 面板提示 |
| --- | --- | --- |
| `E_NO_EGRESS` | 出口池为空 | 打开手机出口 App，或在「求解服务」页登记出口 |
| `E_EGRESS_FAIL` | 所有出口都失败 | 看 `detail.tried` 里的逐条原因 |
| `E_KERNEL` | 没有可用内核 | 点「拉取最新内核」 |
| `E_CAPTCHA_TYPE` | 识别失败 | 换出口重试 |
| `E_TIMEOUT` | 超时 | 调大 `CHECKIN_SOLVER_TIMEOUT_MS` |
| `E_AUTH` | 令牌不对 | 检查 auto 的 `CAPTCHA_API_KEY` 与求解端 `SOLVER_TOKEN` |

旧接口 `/solve`、`/xiaomi/checkin-token`、`/health` 保留原形状，老调用方不用改。

---

## 4. 出口池：手机网络怎么接进来

**不要求手机端改代码，也不把令牌打进 APK。**

- 手机出口 App 用 SSH 反向隧道把手机 SOCKS5 映射到服务器的 `127.0.0.1:10808`。
- 求解服务的后台线程每 60 秒 `POOL.autodetect(["127.0.0.1:10808"])`：
  隧道通 → 自动登记成 `auto:127.0.0.1:10808`（kind=phone）；
  隧道断 → 标死 120 秒，等下一次探活恢复。
- 端口不是 10808 就改求解服务的 `PHONE_EGRESS=127.0.0.1:10808,127.0.0.1:10809`。

出口优先级：`lastGood` → phone → 代理节点。所以手机在线时永远优先走手机。

---

## 5. 状态归属（谁存什么）

| 状态 | 存在哪 | 说明 |
| --- | --- | --- |
| 账号凭据（passToken / Cookie） | auto 的 KV / `data/` | 求解服务完全不碰 |
| 执行记录 | auto | |
| 求解服务地址 + 令牌 | auto 设置（`CAPTCHA_API_BASE` / `CAPTCHA_API_KEY`） | 浏览器永远看不到令牌 |
| 出口池 | 求解服务 `config/` | 自动发现 + 手动登记 |
| 内核版本 / 代理 / 订阅 | 求解服务 | auto 面板转发管理 |

---

## 6. 部署拓扑

```
美国服务器（或 NAS）
├── xiaomi-community-auto  :8787   面板 + 调度
└── miclub-checkin-solver  :8880   求解 + 出口池
        ▲
        │ 127.0.0.1:10808（SSH 反向隧道）
        │
   安卓手机（4G/5G）  ← 出口 App 常驻

浏览器 → 美国服务器:8787 → 「求解服务」页 → 看状态 / 登记出口 / 试跑
```

> 如果你有一台**大陆服务器**，把求解服务搬过去、手机隧道指向那台即可：
> auto 只需要把 `CAPTCHA_API_BASE` 改成那台的地址，其它一行都不用动。

---

## 7. 两个仓库的文件分工

```
xiaomi-community-auto/
├── src/solver.js        ← 唯一和求解服务说话的地方（v1 协议 + 错误映射）
├── src/tasks.js         ← 任务注册表（key/label/默认开关/执行函数）
├── src/captcha.js       ← provider 分发：selfhosted → solver.js，其它 → 老路径
├── src/xiaomi.js        ← 小米接口（扫码、换 Cookie、签到、浏览、拔萝卜）
├── src/run.js           ← 按账号任务表执行
├── src/api.js           ← 面板 API + /api/solver/* 转发
├── public/solver.js     ← 「求解服务」页
└── test/solver-client.test.mjs

miclub-checkin-solver/
├── host_app.py          ← 薄启动器（import gateway.server）
├── gateway/server.py    ← HTTP 路由：/v1/* + /api/* + 旧接口
├── gateway/jobs.py      ← 作业队列（幂等、并发、取消）
├── gateway/egress.py    ← 出口池（探活、自动发现手机隧道）
├── gateway/runtime.py   ← 选出口、调内核、代理刷新
├── kernels.py           ← 内核版本管理
└── android-exit/        ← 手机出口 App（只做隧道，不参与业务）
```

---

## 8. 排障顺序（面板上从上到下）

1. 「求解服务」页顶部有没有红色横幅 → 有就是地址/令牌/网络问题。
2. 服务状态里的「内核」是不是空 → 空就点「拉取最新内核」。
3. 出口池有没有节点 → 没有就开手机出口 App，等 60 秒自动出现；或手动登记 `127.0.0.1:10808`。
4. 点「全部探活」→ 看哪个出口 `ok`。
5. 点「试跑换 token」→ 成功说明整条链路通；失败看提示里的错误码（对照第 3 节表格）。
6. 账号卡片上手动点一次执行，看执行记录里的具体报错。
