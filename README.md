# 社区任务自动化

自托管的**社区任务自动执行面板**：在网页面板里扫码登录多个账号，为每个账号设置每天的随机执行时段，到点自动完成每日签到、小程序签到、浏览帖子、拔萝卜等任务，累计成长值与金币。所有数据只保存在你自己的设备或私有存储中。

> 推荐部署在家里 NAS / 常开设备上：请求走家庭宽带网络，最像正常用户，风控风险最低；也支持 Cloudflare Workers 部署（机房网络，风险相对更高）。

## ✨ 功能

| 功能 | 说明 |
| --- | --- |
| 📷 **扫码添加账号** | 面板生成二维码，手机端确认即可添加；支持多账号（上限 20），重复扫码只更新凭据 |
| ⏰ **每账号随机时段** | 24 个整点可选，每天在所选小时内随机分钟执行，账号间互不扎堆 |
| ✅ **每日任务** | 每日签到（需要时自动处理人机验证）、小程序签到、浏览帖子超过 10 秒、拔萝卜领金币 |
| 🧩 **打码求解** | 默认接入 2Captcha；也可配置自建求解服务，支持点选类验证与签到 token 中继 |
| 🌏 **手动执行本地验证** | 在本地浏览器打开面板点「立即执行 / 立即全部执行」时，`2captcha` 模式会先由浏览器本地网络完成签到验证（取验证数据 + 提交验证，打码仍由 Worker 调 `CAPTCHA_PROVIDER`）；`selfhosted` 模式直接由 Worker 走签到中继；失败自动回退 Worker 流程，定时任务走 Worker 出口 |
| 🔁 **失败重试** | 定时轮询，到点后 180 分钟窗口内执行；每天最多 6 次自动重试、间隔 ≥15 分钟 |
| 📊 **状态与日志** | 卡片展示成长值、今日完成状态、上次执行明细；保留最近 30 次执行记录，可按「全部 / 仅失败」筛选、按账号名 / 日期 / 结果 / 内容搜索，并单条删除或一键清空 |
| ⏳ **凭据到期提示** | 账号卡片显示凭据有效期至何时、剩余天数；临近到期或已到期时高亮「续期」按钮，概览里也会汇总待续期账号数 |
| 🗂 **分类导航** | 左侧「账号概览 / 执行记录 / 求解服务 / 设置」分类，点哪个右侧就显示对应功能，窄屏自动变成横向标签 |
| ◈ **求解服务页** | 自建求解服务的状态、出口池、试跑换 token、内核/代理/订阅运维都在同一页；令牌留在服务端不落浏览器 |
| ⚙️ **中文设置面板** | 验证服务、服务密钥、等待时间、日志条数、凭据加密密钥、管理员密码都能在面板里用中文修改，保存后立即生效，不必记变量名；面板设置优先于部署变量，可一键恢复 |
| 🔐 **凭据保护** | 管理员密码 PBKDF2 哈希 + 登录失败退避；设置 `DATA_KEY` 后凭据以 AES-256-GCM 加密存储 |
| 📥 **手动导入备选** | 扫码通道被风控时，可手动填 `userId` + `passToken` 导入 |

---

## 🧭 整体架构（两个仓库怎么联动）

一句话：**auto 面板是唯一的界面和大脑，求解服务只做「从大陆出口过极验」，手机 App 只负责把手机网络变成服务器上的一个本地端口。**

```
浏览器 → auto 面板 :8787 ──(X-Auth-Token, /v1 信封)──► 求解服务 :8880 ──► 出口池
                                                          │                ├─ auto:127.0.0.1:10808（手机 SSH 隧道，自动发现）
                                                          │                └─ proxy:*（节点 / 订阅）
                                                          └─ 内核：极验点选 → 小米 verify → token
```

- 求解服务**不再自带前端**，所有管理动作都在 auto 面板「求解服务」页，经 `/api/solver/admin/*` 转发。
- auto 调求解端走 `/v1/jobs` 作业协议（提交→轮询→终态）；求解端还是旧版时自动回退旧接口，先升级哪边都不炸。
- 手机出口 App 一开隧道，求解端 60 秒内自己发现 `127.0.0.1:10808` 并登记，手机端不用改代码、不用填令牌。
- 详细设计（协议表、错误码、状态归属、部署拓扑、排障顺序）见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

---

## 🚀 部署方式一：NAS / 服务器 Docker（推荐）

```bash
git clone https://github.com/Vardven/xiaomi-community-auto.git
cd xiaomi-community-auto
# 改 docker-compose.yml 里的 DATA_KEY、SETUP_TOKEN、CAPTCHA_API_KEY
docker compose up -d --build
```

打开 `http://NAS的IP:8787` → 输入部署令牌设置管理员密码 → 扫码添加账号。数据保存在 `./data` 目录，备份该目录即可。局域网 HTTP 访问保持 `COOKIE_SECURE=false`（compose 默认）；套 HTTPS 后改为 `true`。**不要把 8787 端口直接暴露到公网**，外网访问请走 VPN / 内网穿透并设置强密码。

<details>
<summary><code>「 Docker / 源码运行文字教程 」</code></summary>

没有 Docker 的设备（旧 NAS、路由器、树莓派等），安装 Node 20+ 后直接运行：

```bash
DATA_KEY=随机字符串 SETUP_TOKEN=随机字符串 CAPTCHA_API_KEY=你的打码密钥 node server/server.mjs
```

- 默认监听 `8787`，可用 `PORT` 修改；数据目录默认 `./data`，可用 `DATA_DIR` 修改。
- 需要 HTTPS 访问时可在前面加 Nginx / Caddy 等反向转发，并把 `COOKIE_SECURE` 设为 `true`。
- 更多环境变量见下方「环境变量说明」。

</details>

## ⚙️ 部署方式二：Cloudflare Workers

推荐 **先 Fork 本仓库**，再在 Cloudflare 导入你自己的 Fork 部署：以后上游更新时，在你的 Fork 仓库点一次 **Sync fork**，Cloudflare 就会自动重新部署。

### 第 1 步：Fork 本仓库

点本页右上角 **Fork** → **Create fork**，仓库会复制一份到你自己的 GitHub 账号下（仓库名保持 `xiaomi-community-auto` 即可）。

### 第 2 步：在 Cloudflare 导入你的 Fork

1. 打开 [Cloudflare Dashboard → Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages) → **Create application** → **Import a Git repository**（Git 仓库导入），按提示授权 GitHub 并选中你刚 Fork 的 `xiaomi-community-auto`；
2. 构建配置保持默认（Build command 留空，Deploy command 为 `npx wrangler deploy`），点 **Save and Deploy**。首次部署会自动创建并绑定 KV（无需手动建），之后你的 Fork 的 `main` 分支每次更新都会自动重新部署；
3. 部署完成后进入该 Worker → **Settings → Variables and Secrets**，添加以下变量后点 **Deploy** 保存（建议都设为 Secret）：
   - `SETUP_TOKEN`（强烈建议）：随机字符串，如 `openssl rand -hex 16`，防止别人抢先初始化面板；**只有这一项必须在部署时配置**，初始化完成后不再使用；
   - 其余参数（`DATA_KEY`、`CAPTCHA_API_KEY`、验证服务方式等）**可以不在这里填**：进入面板后在下方的「设置」里用中文填写即可，保存后立即生效；
4. 打开 Worker 域名 → 设置管理员密码（至少 8 位）→ 在「设置」里按需配置 → 扫码添加账号。

> **注意**：README 在 Fork 后是原样复制的，下方的「Deploy to Cloudflare」按钮链接仍指向原仓库；而 Cloudflare 这个按钮的机制是把源码**克隆**成一个独立新仓库（不是 Fork），所以 Fork 部署请不要在 Fork 仓库里点这个按钮，按上面的步骤在 Cloudflare 面板导入你自己的仓库即可。仓库的 `wrangler.toml` 没有写死 KV 资源 ID，新账号首次部署会自动创建并绑定专属 KV。

<details>
<summary><code>「 懒人一键部署（Deploy to Cloudflare 按钮，不保留 Fork 关系） 」</code></summary>

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Vardven/xiaomi-community-auto)

点上方按钮并按提示确认即可：Cloudflare 会把代码**克隆**成你 GitHub 账号下的一个新仓库，自动创建 KV 并绑定、接入 Workers Builds，并在部署页询问 `SETUP_TOKEN`、`DATA_KEY`、`CAPTCHA_API_KEY`（不填也可以，部署后到 Variables and Secrets 补）。

- 适合只想快速体验、不需要跟随上游更新的情况：克隆出来的是独立副本，与上游没有 Fork 关系，GitHub 上没有 **Sync fork** 按钮，上游更新需要手动对比搬运。
- 想长期跟随上游更新，请用上面的 Fork 方式。
- 注意：Fork 之后你仓库里的同一个按钮仍指向原仓库，点了只会再克隆一份独立副本，不会部署你的 Fork。

</details>

<details>
<summary><code>「 Workers 手动部署文字教程 」</code></summary>

```bash
npm install
npx wrangler secret put SETUP_TOKEN
npx wrangler secret put DATA_KEY
npx wrangler secret put CAPTCHA_API_KEY
npm run deploy
```

- 无需手动创建 KV：`wrangler.toml` 的 `[[kv_namespaces]]` 只写了 `binding = "MI_KV"`、没有写 id，`wrangler deploy` 会自动创建并绑定（要求 Wrangler ≥ 4.45，本仓库锁定版本已满足），本地部署时会把生成的 id 写回 `wrangler.toml`；已经部署过的 Worker 会自动沿用现有 KV 绑定。
- 如果想绑定已有的 KV，在 `[[kv_namespaces]]` 里自行加一行 `id = "<你的 KV id>"`。
- Cloudflare Workers Builds（Git 自动部署）建议配置：Build command 留空或 `pnpm run build`（`package.json` 已提供 no-op build），Deploy command 用 `npx wrangler deploy`。
- `wrangler.toml` 开启了 `keep_vars = true`：在 Cloudflare 面板配置的变量会在后续部署时自动保留。

</details>

## 🧩 可选：自建求解服务

默认 `CAPTCHA_PROVIDER=2captcha`；如果想用自己的求解服务，推荐在面板「设置 → 验证服务」里选「自建求解服务」并填地址与密钥，也可以在 Cloudflare 面板 Variables and Secrets 里配置（不要写进 `wrangler.toml`）：

| 变量 | 填法 |
| --- | --- |
| `CAPTCHA_PROVIDER` | `selfhosted` |
| `CAPTCHA_API_BASE` | 自建服务地址的域名形式，如 `http://<服务器IP>.sslip.io:8880`（Workers 禁止直接 fetch 裸 IP） |
| `CAPTCHA_API_KEY` | 自建服务的访问令牌（Secret） |

### 「求解服务」页长什么样

面板左侧「求解服务」一页看完全部求解端状态，从上到下四块：

| 区块 | 内容 |
| --- | --- |
| 概览 | 服务版本、当前内核、出口数量（手机几个）、作业队列、最近一次求解结果 |
| 出口 | 每条出口一张卡：名字、地址、类型（手机出口 / 代理节点 / 登记节点）、是否可用，可单独探活或注销；顶部表单登记新出口（名称 + 地址 + 类型） |
| 试跑一次 | 提交一个「换签到 token」作业，走完整条链路：求解服务 → 大陆出口 → 极验点选 → 小米 verify，用来确认手机出口真的能用 |
| 最近作业 | 最近 10 条作业的状态与耗时 |
| 求解端运维 | 三块并排：**内核**（已激活版本 + 备用版本，一键激活 / 拉取最新）、**代理池**（节点总数 / 手机出口 / 是否刷新中 / 最近成功出口，可立即刷新）、**订阅**（订阅列表 + 添加 + 拉取）；自定义代理收在「高级」折叠里 |

所有运维请求都经 `/api/solver/admin/*` 转发，求解令牌只留在服务端，浏览器拿不到。

![求解端运维](docs/images/panel-ops.png)

自建服务端代码与一键安装脚本见独立仓库 [miclub-checkin-solver](https://github.com/Vardven/miclub-checkin-solver)（AGPL-3.0）。

## 📖 使用说明

1. **添加账号**：面板「扫码添加账号」→ 可填备注名和每天执行时间 → 用手机端扫码并确认登录；
2. **设时间**：卡片上修改时间、任务开关、启用状态，改完自动保存、即时生效（北京时间）；
3. **先手动试一次**：点卡片「立即执行」，确认签到和各任务成功后再交给定时。`2captcha` 模式下在本地浏览器打开面板时，手动执行会先尝试用浏览器本地网络完成签到验证（取验证数据并提交验证，打码仍由 Worker 调用 `CAPTCHA_PROVIDER`），失败会自动回退 Worker 流程；`selfhosted` 模式跳过浏览器本地步骤，由 Worker 直接走签到中继；定时任务始终走 Worker 出口；
4. **看日志**：执行记录展示每次触发方式和逐任务结果，失败原因会明确写出；
5. **配置打码**：在面板「设置 → 验证服务」里填服务密钥即可；也可以在部署时用 `npx wrangler secret put CAPTCHA_API_KEY`（Docker 版改 `docker-compose.yml`）。面板里保存的值优先。

## 🔑 环境变量说明

<details>
<summary><code>「 环境变量说明表格 」</code></summary>

- 下表是**部署时**的变量，日常使用不用碰：面板「设置」里的中文配置保存在你自己的存储中，优先于下表同名变量；点「恢复部署时的变量」即可退回下表的值。
- **Cloudflare Workers**：在 Dashboard → Worker → **Settings → Variables and Secrets** 配置（敏感值建议设为 Secret），也可 `npx wrangler secret put <变量名>`。
- **Docker / NAS**：在 `docker-compose.yml` 的 `environment` 下配置，或运行 `node server/server.mjs` 时以环境变量传入。
- `MI_KV`、`ASSETS` 属于**绑定**而非环境变量（见下表），由 Cloudflare 在首次部署时自动创建并绑定，无需手填。

| 变量名 | 必填 | 示例 | 详细备注 |
| --- | :-: | --- | --- |
| `SETUP_TOKEN` | ❌ | `openssl rand -hex 16` | 首次初始化面板的**部署令牌**，防止别人抢先设置管理员密码；不填时第一个打开面板的人可直接初始化。初始化完成后不再使用。建议设为 Secret |
| `DATA_KEY` | ❌ | `openssl rand -hex 32` | 凭据加密密钥：设置后账号 `passToken` / 会话 Cookie 以 AES-256-GCM 加密存储。**设置后不要更改**，改了旧凭据解不开，需重新扫码；不填则以明文存储。建议设为 Secret |
| `CAPTCHA_API_KEY` | ✅ | `your-2captcha-api-key` | 每日签到打码凭据（不填时签到遇到人机验证会报错并跳过，其他任务不受影响）。`2captcha` 模式填 2Captcha API Key；`selfhosted` 模式填自建求解服务的访问令牌（请求头 `X-Auth-Token`）。建议设为 Secret |
| `CAPTCHA_PROVIDER` | ❌ | `2captcha` | 打码平台：`2captcha`（默认，付费）或 `selfhosted`（自建求解服务，兼容别名 `self-hosted` / `solver` / `local` / `custom`） |
| `CAPTCHA_API_BASE` | ❌ | `https://api.2captcha.com` | 打码平台地址。`2captcha` 默认 `https://api.2captcha.com`（填旧域名会自动归一）；`selfhosted` 填自建服务地址，如 `http://<服务器IP>.sslip.io:8880`。**Workers 禁止 fetch 裸 IP**，必须用域名（sslip.io 或自己的域名 + A 记录） |
| `CAPTCHA_TIMEOUT_MS` | ❌ | `130000` | 2Captcha / 自建签到中继总超时（毫秒），默认 `130000`（求解端按 110 秒一轮，给慢出口留余量） |
| `CAPTCHA_POLL_INTERVAL_MS` | ❌ | `3000` | 轮询 2Captcha 任务结果的间隔（毫秒），默认 `3000`，最小 `100` |
| `CAPTCHA_REQUEST_TIMEOUT_MS` | ❌ | `30000` | 请求打码平台 / 自建服务的单次 HTTP 超时（毫秒），默认 `30000`，最小 `1000` |
| `CAPTCHA_DELAY_MIN_MS` | ❌ | `2000` | 识别完成后、提交验证前的随机等待下限（毫秒），默认 `2000` |
| `CAPTCHA_DELAY_MAX_MS` | ❌ | `3000` | 随机等待上限（毫秒），默认 `3000`；低于下限时自动按 `CAPTCHA_DELAY_MIN_MS` 生效 |
| `CHECKIN_SOLVER_TIMEOUT_MS` | ❌ | `130000` | 仅 `selfhosted` 模式：签到 token 中继的客户端总超时（毫秒），默认 `130000`；会自动预留 10 秒余量发给服务端（求解端按 110 秒一轮执行） |
| `CHECKIN_VERIFY_COOKIE` | ❌ | `0` | 设为 `1` 才在 **2captcha 直连路径**请求验证数据时携带账号 Cookie（带 Cookie 更容易触发 `t=4/5` reCAPTCHA，仅排障时可开）；默认不携带。`selfhosted` 中继模式不走此路径 |
| `COOKIE_SECURE` | ❌ | `true` | 面板登录会话 Cookie 是否带 `Secure` 属性。只有显式设为 `false` 才关闭：**Workers 默认 `true`**；Docker 默认 `false`（局域网 HTTP 用 `false`，套 HTTPS 后改 `true`） |
| `PBKDF2_ITERATIONS` | ❌ | `30000` | 管理员密码 PBKDF2 迭代次数。Workers 默认 `30000`（免费版 CPU 限制，调高可能导致登录超限）；Docker 版默认 `100000` |
| `PORT` | ❌ | `8787` | 仅 Docker / `server/server.mjs`：面板监听端口，默认 `8787`；Workers 不需要 |
| `DATA_DIR` | ❌ | `./data` | 仅 Docker / `server/server.mjs`：数据目录（`midaily.json`），默认项目根目录下 `data`；备份该目录即可迁移/恢复 |

**绑定（不是环境变量，由 Cloudflare 首次部署自动创建并绑定）**

| 绑定名 | 必填 | 示例 | 详细备注 |
| --- | :-: | --- | --- |
| `MI_KV` | ✅ | `[[kv_namespaces]] binding = "MI_KV"` | 唯一存储：管理员密码哈希、账号凭据、执行记录都存在这个 KV 里。`wrangler.toml` 未写死 id，首次部署自动创建并绑定你的专属 KV（已部署过的 Worker 会沿用现有绑定）；如需绑定已有 KV，自行在 `[[kv_namespaces]]` 加一行 `id = "<你的 KV id>"`。Docker 版用本地 `data/midaily.json` 替代，无需配置 |
| `ASSETS` | ✅ | `[assets] binding = "ASSETS"` | 静态网页面板资源绑定，`wrangler.toml` 已配置；Docker 版由 `server/server.mjs` 直接读 `public/`，无需配置 |

</details>

## ❓ 常见问题

<details>
<summary><code>「 常见问题文字教程 」</code></summary>

**扫码后一直等待 / 二维码过期**
二维码 5 分钟有效，过期重新生成。确认手机上点了「允许登录」。若生成二维码就失败，多半是当前网络环境被风控，稍后再试或手动导入。

**每日签到报“未配置 CAPTCHA_API_KEY”**
在面板「设置 → 验证服务」里填服务密钥并保存即可；也可执行 `npx wrangler secret put CAPTCHA_API_KEY`（Docker 版改 `docker-compose.yml` 的 `CAPTCHA_API_KEY`）。未配置时只影响每日签到，其他任务照常执行。

**打码失败 / 验证失败**
看执行记录里的 `captchaStage`（`solve` 是识别阶段，`verify` 是提交验证阶段）和上游 message。先确认打码平台余额和 Key 正确；若持续失败，可稍后重试或暂时关闭「每日签到」开关。

**报 `HTTP 403 error code: 1003`**
通常是服务地址填成了纯 IP。Cloudflare Workers 的 `fetch()` 不支持直接请求 IP 地址，请改成解析到该 IP 的域名，例如 `http://<服务器IP>.sslip.io:8880`，或给自己的域名加一条 A 记录后用 `http://solver.你的域名:8880`。

**`selfhosted` 报“自建签到求解服务失败”**
报错信息里的 `tried` 会列出每次尝试和原因。先确认自建服务 `/health` 正常、`CAPTCHA_API_BASE` 指向它、`CAPTCHA_API_KEY` 与服务端令牌一致。临时可切回 `CAPTCHA_PROVIDER=2captcha` 并配置 2Captcha Key，或关闭每日签到。

`selfhosted` 模式下定时任务与手动执行都走 Worker 出口的签到中继（浏览器本地步骤会直接跳过）；`2captcha` 模式下手动执行会先尝试浏览器本地验证，失败自动回退 Worker 流程。

**到点了没执行**
确认卡片「启用定时」开着、时间是北京时间；看执行记录和 `npx wrangler tail` 的 `cron_tick` 日志（`dueAccounts` 为 0 说明这一轮没有账号到点）。重试窗口是设定时间后 180 分钟（每天最多 6 次、间隔 ≥15 分钟），窗口外不再补跑，可手动执行。

**账号显示凭据不可用**
多半是 `DATA_KEY` 被改过或删了。恢复原 `DATA_KEY`，或删除账号重新扫码。

**忘记管理员密码**
删除 KV 里的 `config:auth` 键后重新打开面板设置（账号和日志保留；若同时被别人抢先设置，对方就能接管面板，所以 `SETUP_TOKEN` 要留好）。彻底重置则删掉整个 KV 命名空间。

</details>

## ⚠️ 限制与说明

- **人机验证与打码**：验证类型由平台按当前请求的网络环境决定。2Captcha 模式会自动按验证页类型分流；`selfhosted` 模式由自建服务统一完成点选验证并返回签到 token。未配置 `CAPTCHA_API_KEY` 时会明确报错，不会伪造通过。打码可能产生第三方费用或依赖自建服务的可用性。
- **不要频繁重试**：签到按随机时段执行，失败后遵循 180 分钟窗口和重试间隔；不建议连续点「立即执行」刷验证，容易触发更高风控。
- **网络环境**：请求从部署设备发出。家庭宽带网络最稳；机房网络更容易被限流或触发验证。扫码失败可稍后重试或手动导入，失败原因会原样写入日志。
- **账号凭据**：`passToken` 等同账号凭据，只存在你自己的存储中（设了 `DATA_KEY` 则加密）。不要把面板域名 + 管理员密码发给别人，不要公开存储导出文件；`passToken` 失效时重新扫码即可，程序会在跳转时自动同步续期。
- **接口可能变化**：社区接口为 App / H5 使用的非公开接口，平台调整后可能失效，届时看日志里的上游 message 排查。

## 🔧 技术细节

- **架构**：同一套业务代码支持两种运行时——NAS / 服务器版用 Docker + 本地文件存储；Cloudflare 版用单 Worker + 1 个 KV + Cron 轮询，零构建。
- **任务流程**：每日签到先取行为校验 token，触发人机验证时按验证页类型自动分流（2Captcha 或自建服务），拿到结果后随机等待 2~3 秒再提交；`2captcha` 模式下手动执行会由面板通过 `/api/accounts/:id/checkin/prepare` 取浏览器可直接 POST 的请求体，在浏览器本地网络完成 `/captcha/v2/data`，再经 `/checkin/solve` 打码、浏览器 JSONP 提交验证，把 token 传给 `/run` 或 `/run-all`，Worker 不再重复请求验证；`selfhosted` 模式下 prepare 返回 `relay`，跳过浏览器本地步骤，直接由 Worker 走签到中继。本地验证失败会自动回退 Worker 流程。浏览帖子走推荐流取帖 → 详情 → 浏览计数 → 停留 → 上报。
- **调度**：不给每个账号建独立 cron，`*/5` 轮询 + 180 分钟窗口 + 当日完成短路；绝大多数轮询只读 1 次 KV。
- **测试**：`npm test`（调度、加密存储、任务编排、扫码添加、打码与验证换 token、手动执行浏览器本地验证 prepare/solve/run 全流程均为模拟上游的单测）。

## 免责声明

- 本项目（xiaomi-community-auto）仅供个人学习、技术研究与交流使用，**禁止任何商业用途**，禁止用于任何违反法律法规或平台规则的用途。
- 本项目与小米公司及其关联方无关，未获其授权或认可；文中提及的接口、商标归各自所有者所有。
- 使用本项目可能违反平台服务条款，存在账号被限制、成长值或金币被清零等风险；是否使用及后果由使用者自行承担。
- 作者不提供任何账号、代理、节点或订阅，不保证项目的可用性、稳定性与准确性；因使用或无法使用本项目造成的任何直接或间接损失，作者不承担责任。
- 请遵守你所在地区的法律法规；如不同意以上条款，请勿使用本项目。

## 开源协议

本项目采用 [CC BY-NC-SA 4.0](LICENSE) 协议开源：**不允许商用**；二次开发或分发须显著署名原作者 **Vardven** 并链回原仓库，衍生作品须采用相同协议。

## ⭐ Star 趋势

[![Star History Chart](https://api.star-history.com/svg?repos=Vardven/xiaomi-community-auto&type=Date&v=2)](https://star-history.com/#Vardven/xiaomi-community-auto&Date)

## 社区

本项目在 [LINUX DO](https://linux.do) 社区推广，认同并感谢 LINUX DO 社区。
