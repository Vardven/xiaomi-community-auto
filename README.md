# 小米社区任务自动化（xiaomi-community-auto）

一句话：网页面板里**扫码登录多个小米账号**，每个账号单独设每天的随机执行时段，到点自动完成**每日签到（极验自动打码）+ 小程序签到 + 浏览帖子 + 拔萝卜**拿社区成长值与金币。**推荐部署在家里 NAS / 常开设备上**：请求走家宽 IP，最像正常用户，风控和封号风险最低；也支持 Cloudflare Workers 部署（机房 IP，风险相对高）。数据只存在你自己的设备/KV 里。

形态参考 [cf-workers-wbdaily](https://github.com/Vardven/cf-workers-wbdaily)（WorkBuddy 每日自动领取积分）：同一套业务代码，NAS 版用 Docker + 本地文件存储，Cloudflare 版用单 Worker + 1 个 KV + Cron 轮询，零构建。

---

![面板截图（演示数据）](docs/panel.jpg?v=2)

## ✨ 它能做什么

| 功能 | 说明 |
| --- | --- |
| 📷 **扫码添加账号** | 面板点「扫码添加账号」，用小米手机扫码确认即可；可添加多个（上限 20），同一账号重复扫码只更新凭据不重复添加 |
| ⏰ **每账号随机时段** | 24 个整点时段可选，每天在所选小时内随机一个分钟执行、账号间互不扎堆，不定点打卡更像真人 |
| ✅ **每日任务** | 每日签到（触发极验 / reCAPTCHA 时调用 2Captcha 或自建求解服务打码，识别完成后随机等待 2~3 秒再提交验证）、微信小程序签到（额外成长值）、浏览帖子超过 10 秒（真实取帖、打开详情、停留 12~15 秒再上报）、拔萝卜领金币 |
| 🧩 **人机验证打码** | 每日签到触发人机验证时，按验证页类型自动选择 2Captcha GeeTest（t=7 图标点选等，提交 `gt`/`challenge`）或 reCAPTCHA Enterprise（t=4/5，提交 sitekey），拿到结果后延迟 2~3 秒再提交；也支持 `CAPTCHA_PROVIDER=selfhosted` 接自建求解服务（`/solve` 极验打码 + `/xiaomi/checkin-token` 中国大陆出口中继换签到 token，解决 Cloudflare Worker 境外出口 100% 触发 reCAPTCHA 的问题）；未配置 `CAPTCHA_API_KEY` 时明确报错，不伪造通过 |
| 🔁 **失败自动重试** | Cron 每 5 分钟轮询，到点后 60 分钟窗口内执行；失败重试（每天最多 4 次自动尝试、间隔 ≥10 分钟），全部完成当天不再重复 |
| 📊 **状态与日志** | 卡片显示成长值、今日完成状态、上次执行明细；执行记录保留最近 30 次，可展开看逐任务结果 |
| 🔐 **凭据保护** | 面板管理员密码（PBKDF2 哈希）+ 登录失败退避；设置 `DATA_KEY` 后小米凭据以 AES-256-GCM 加密存 KV |
| 📥 **手动导入备选** | 扫码通道被风控时，可手动填 `userId` + `passToken` 导入 |

## 🚀 部署方式一：NAS / 服务器 Docker（推荐）

家里 NAS（群晖、威联通、飞牛、绿联等支持 Docker 的都行）或任意常开设备：

```bash
git clone https://github.com/Vardven/xiaomi-community-auto.git
cd xiaomi-community-auto
# 改 docker-compose.yml 里的 DATA_KEY、SETUP_TOKEN、CAPTCHA_API_KEY 为随机字符串/2Captcha 密钥
docker compose up -d --build
```

打开 `http://NAS的IP:8787` → 输入部署令牌设置管理员密码 → 扫码添加小米账号。数据存在 `./data` 目录，备份这个目录即可。局域网 http 访问时 `COOKIE_SECURE=false`（compose 默认）；套了 https 反向代理再改 `true`。**不要把 8787 端口直接暴露到公网**，外网访问请走 VPN / 内网穿透并设强密码。

没有 Docker 的设备（旧 NAS、路由器、树莓派）装 Node 20+ 后直接跑：

```bash
DATA_KEY=随机字符串 SETUP_TOKEN=随机字符串 CAPTCHA_API_KEY=你的2Captcha密钥 node server/server.mjs
```

## 🚀 部署方式二：Cloudflare Workers 一键部署

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Vardven/xiaomi-community-auto)

1. 点上方按钮，按提示确认资源：Cloudflare 会**自动创建 KV 并绑定**，同时把代码 clone 到你自己的 GitHub；
2. 填 `SETUP_TOKEN`（强烈建议）：随机字符串，如 `openssl rand -hex 16`，防止别人抢先初始化你的面板；
3. 填 `DATA_KEY`（强烈建议）：任意随机字符串，设置后小米账号凭据加密存 KV。**设置后不要更改**，改了旧凭据解不开、需重新扫码；
4. 填 `CAPTCHA_API_KEY`：2Captcha 的 API Key，用于每日签到触发极验 / reCAPTCHA 时自动打码；不填则每日签到会明确报“未配置 CAPTCHA_API_KEY”并跳过，其他任务不受影响；
5. 部署完成打开 Worker 域名 → 设置管理员密码（至少 8 位）→ 扫码添加小米账号。

手动部署：

```bash
npm install
npx wrangler kv namespace create MI_KV   # 把输出的 id 填进 wrangler.toml
npx wrangler secret put SETUP_TOKEN
npx wrangler secret put DATA_KEY
npx wrangler secret put CAPTCHA_API_KEY
npm run deploy
```

> Cloudflare Workers Builds（Git 自动部署）建议配置：Build command 留空或 `pnpm run build`（`package.json` 已提供 no-op build），Deploy command 用 `npx wrangler deploy`；`wrangler.toml` 里的 `MI_KV` id 需填成该账号下真实 KV 的 id。

## 🔑 环境变量说明

- **Cloudflare Workers**：在 Dashboard → Worker → **Settings → Variables and Secrets** 配置（标记 Secret 的建议用 Secret），也可 `npx wrangler secret put <变量名>`；仓库里的 `wrangler.toml` 只保留通用默认值（`keep_vars = true` 会保留你在面板配置的变量，不会被部署覆盖）。
- **Docker / NAS**：在 `docker-compose.yml` 的 `environment` 下配置，或运行 `node server/server.mjs` 时以环境变量传入。
- `MI_KV`、`ASSETS` 属于**绑定**而非环境变量（见下表），由 `wrangler.toml` 或一键部署自动创建，无需手动填写。

| 变量名 | 必填 | 示例 | 详细备注 |
| --- | :-: | --- | --- |
| `SETUP_TOKEN` | ❌ | `openssl rand -hex 16` | 首次初始化面板的**部署令牌**，防止别人抢先设置管理员密码；不填时第一个打开面板的人可直接初始化。设置后请妥善保存，面板初始化完成后不再使用。建议设为 Secret |
| `DATA_KEY` | ❌ | `openssl rand -hex 32` | 凭据加密密钥：设置后小米 `passToken` / 社区 Cookie 以 AES-256-GCM 加密存入 KV。**设置后不要更改**，改了旧凭据解不开，需删除账号重新扫码；不填则以明文存储。建议设为 Secret |
| `CAPTCHA_API_KEY` | ✅ | `your-2captcha-api-key` | 每日签到打码凭据（不填时签到遇到人机验证会报错并跳过，其他任务不受影响）。`2captcha` 模式填 2Captcha API Key；`selfhosted` 模式填自建求解服务的访问令牌（对应服务端 `SOLVER_TOKEN`，作为请求头 `X-Auth-Token` 发送）。建议设为 Secret |
| `CAPTCHA_PROVIDER` | ❌ | `2captcha` | 打码平台：`2captcha`（默认，付费）或 `selfhosted`（自建求解服务，兼容别名 `self-hosted` / `solver` / `local` / `custom`）。仓库默认 `2captcha`；用自建服务请填在面板/环境变量里，不要写进 `wrangler.toml` |
| `CAPTCHA_API_BASE` | ❌ | `https://api.2captcha.com` | 打码平台地址。`2captcha` 默认 `https://api.2captcha.com`（若填 `https://2captcha.com` 会自动归一，避免 Workers 边缘 403 `error code: 1003`）；`selfhosted` 填自建服务地址，如 `http://<服务器IP>.sslip.io:8880`。**Workers 禁止 fetch 裸 IP**，必须用域名（sslip.io 或自己的域名 + A 记录），端口 8880 |
| `CAPTCHA_TIMEOUT_MS` | ❌ | `90000` | 2Captcha 任务总超时（毫秒），默认 `90000` |
| `CAPTCHA_POLL_INTERVAL_MS` | ❌ | `3000` | 轮询 2Captcha 任务结果的间隔（毫秒），默认 `3000`，最小 `100` |
| `CAPTCHA_REQUEST_TIMEOUT_MS` | ❌ | `30000` | 请求打码平台 / 自建服务的单次 HTTP 超时（毫秒），默认 `30000`，最小 `1000` |
| `CAPTCHA_DELAY_MIN_MS` | ❌ | `2000` | 识别完成后、提交验证前的随机等待下限（毫秒），默认 `2000`（`wrangler.toml` 已设 `2000`） |
| `CAPTCHA_DELAY_MAX_MS` | ❌ | `3000` | 随机等待上限（毫秒），默认 `3000`；低于下限时自动按 `CAPTCHA_DELAY_MIN_MS` 生效 |
| `CHECKIN_SOLVER_TIMEOUT_MS` | ❌ | `80000` | 仅 `selfhosted` 模式：签到中继 `/xiaomi/checkin-token` 的客户端总超时（毫秒），默认 `80000`；会自动预留 8 秒余量发给服务端（服务端上限 90 秒） |
| `CHECKIN_VERIFY_COOKIE` | ❌ | `0` | 设为 `1` 才在 **2captcha 直连路径**请求 `/captcha/v2/data` 时携带账号 Cookie（带 Cookie 更容易触发 `t=4/5` reCAPTCHA，仅排障时可开）；默认不携带。`selfhosted` 中继模式不走此路径 |
| `COOKIE_SECURE` | ❌ | `true` | 面板登录会话 Cookie 是否带 `Secure` 属性。只有显式设为 `false` 才关闭：**Workers 默认 `true`**；Docker 默认 `false`（局域网 HTTP 访问用 `false`，套了 HTTPS 反向代理后改 `true`） |
| `PBKDF2_ITERATIONS` | ❌ | `30000` | 管理员密码 PBKDF2 迭代次数。Workers 默认 `30000`（免费版单请求 CPU 上限约 10ms，调高可能导致登录 1102 超限）；Docker 版默认 `100000` |
| `PORT` | ❌ | `8787` | 仅 Docker / `server/server.mjs`：面板监听端口，默认 `8787`；Cloudflare Worker 不需要 |
| `DATA_DIR` | ❌ | `./data` | 仅 Docker / `server/server.mjs`：数据目录（`midaily.json`），默认项目根目录下 `data`；备份该目录即可迁移/恢复 |

**绑定（不是环境变量，由 `wrangler.toml` / 一键部署自动配置）**

| 绑定名 | 必填 | 示例 | 详细备注 |
| --- | :-: | --- | --- |
| `MI_KV` | ✅ | `[[kv_namespaces]] binding = "MI_KV"` | 唯一存储：管理员密码哈希、小米账号凭据、执行记录都存在这个 KV 里。Cloudflare 一键部署会自动创建并绑定；手动部署用 `npx wrangler kv namespace create MI_KV` 后把 id 填进 `wrangler.toml`。Docker 版用本地 `data/midaily.json` 替代，无需配置 |
| `ASSETS` | ✅ | `[assets] binding = "ASSETS"` | 静态网页面板资源绑定，`wrangler.toml` 已配置；Docker 版由 `server/server.mjs` 直接读 `public/`，无需配置 |

## 📖 使用说明

1. **添加账号**：面板「扫码添加账号」→ 可先填备注名和每天执行时间 → 生成二维码 → 小米手机「设置 > 小米账号」扫码（或小米社区 App 扫一扫）→ 手机上确认登录。添加成功后卡片会显示社区昵称和成长值。
2. **设时间**：卡片上改时间/任务开关/启用状态，改完自动保存、即时生效。时间是北京时间。任务开关里「每日签到」默认开启；不想用打码可单独关掉。
3. **先手动试一次**：点卡片「立即执行」，看明细确认签到和浏览都成功，再交给定时。
4. **看日志**：执行记录里能看到每次是定时还是手动、每个任务成功/失败及上游返回的原因。
5. **配置打码**：Cloudflare 部署执行 `npx wrangler secret put CAPTCHA_API_KEY`；Docker 版改 `docker-compose.yml` 的 `CAPTCHA_API_KEY`。打码延迟默认随机 2~3 秒，可用 `CAPTCHA_DELAY_MIN_MS` / `CAPTCHA_DELAY_MAX_MS` 调整。2Captcha 新版接口默认走 `https://api.2captcha.com`，旧的 `https://2captcha.com` 配置会自动归一。
6. **可选：自建求解（不花钱）**：默认 `CAPTCHA_PROVIDER` 为 `2captcha`，自建求解**不要写进 `wrangler.toml`**，在 Cloudflare 面板 Variables and Secrets 里配置：`CAPTCHA_PROVIDER=selfhosted`，`CAPTCHA_API_BASE` 填自建服务地址（如 `http://服务器IP:8880`；**部署在 Cloudflare Workers 时必须用域名，不能是裸 IP**，Workers 的 `fetch()` 请求纯 IP 会返回 403 `error code: 1003`，可用解析到该 IP 的域名，例如 `http://<服务器IP>.sslip.io:8880` 或自己的域名 + A 记录），`CAPTCHA_API_KEY` 填该服务的访问令牌（Secret，请求头 `X-Auth-Token`）。`wrangler.toml` 的 `keep_vars = true` 会在后续部署时保留面板里的这些变量。自建服务提供两个接口：①`POST /solve`，请求体 `{gt, challenge, pageUrl, userAgent}`，返回 `{success, challenge, validate, seccode}`，用于极验打码；②`POST /xiaomi/checkin-token`，请求体 `{k, locale, timeoutMs}`，由服务经中国大陆出口走完小米验证页并直接返回 `{success, token}`。`selfhosted` 模式下每日签到会直接调 ② 换签到 token——因为 Cloudflare Worker 等境外出口请求小米时，小米会按出口 IP 下发 `t=4` reCAPTCHA Enterprise（极验点选解不出来）；自建服务从中国大陆出口拿到的是 `t=7` 极验点选（验证页用无头浏览器走完极验再提交小米 verify，同一出口 IP）。2captcha 模式下 `CHECKIN_VERIFY_COOKIE=1` 可强制向 verify 接口发送账号 Cookie（默认不发送，更不容易触发 reCAPTCHA）。

## ⚠️ 必须知道的限制

- **每日签到与人机验证打码**：小米社区每日签到接口要求行为校验 token，验证类型由小米按请求出口 IP 决定：中国大陆出口触发极验图标点选（验证页 `t=7`，GeeTest v3），境外出口（如 Cloudflare Worker）会 100% 返回 `t=4` reCAPTCHA Enterprise。2Captcha 模式下按 `t` 自动分流：GeeTest 用 `GeeTestTaskProxyless`，reCAPTCHA Enterprise 用 `RecaptchaV2EnterpriseTaskProxyless`，识别完成后随机等待 2~3 秒再提交验证 token；未配置 `CAPTCHA_API_KEY` 时每日签到会明确报错并等待重试，不会伪造通过。`CAPTCHA_PROVIDER=selfhosted` 模式不再直连小米验证，而是调自建服务 `/xiaomi/checkin-token`，由服务端经中国大陆出口向小米申请挑战（`t=7`）、在无头浏览器里完成极验点选并提交 verify，直接返回签到 token（`/solve` 极验打码接口保留）。打码会产生第三方费用或依赖自建服务的代理可用性；如遇风控升级或持续失败，可切回 2captcha，或关闭卡片上的「每日签到」开关，只保留其他任务。
- **不要频繁重试**：每日签到按随机时段执行，失败后遵循 60 分钟窗口和重试间隔；不建议手动连续点「立即执行」刷验证码，容易触发更高风控。
- **出口 IP 风控**：部署在哪就走哪的 IP。家宽 IP（NAS 版）最稳；Cloudflare/服务器机房 IP 更容易被小米限流或校验。扫码失败可稍后重试，或用手动导入；任务失败原因会原样写进日志。
- **passToken 等同账号凭据**：它存在你自己的 KV 里（设了 `DATA_KEY` 则加密）。不要把面板域名 + 管理员密码发给别人，不要把 KV 导出文件发到公开场合。passToken 失效时重新扫码即可，程序也会在 SSO 跳转时自动同步小米滚动续期的新 passToken。
- **接口可能变化**：小米社区接口为 App/H5 实际调用的非公开接口，小米调整后可能失效，届时看日志里的上游 message 排查。

## ❓ 常见问题

**扫码后一直等待 / 二维码过期**
二维码 5 分钟有效，过期重新生成。确认手机上点了「允许登录」。若生成二维码就失败，多半是出口 IP 被风控，稍后再试或手动导入。

**每日签到报“未配置 CAPTCHA_API_KEY”**
在 Cloudflare 里执行 `npx wrangler secret put CAPTCHA_API_KEY`（Docker 版改 `docker-compose.yml` 的 `CAPTCHA_API_KEY`），填入 2Captcha 的 API Key 后重试。未配置时只影响每日签到，其他任务照常执行。

**每日签到打码失败 / 验证失败**
看执行记录里的 `captchaStage`（`solve` 是 2Captcha 识别阶段，`verify` 是提交验证 token 阶段）和上游 message。先确认 2Captcha 余额和 Key 正确；若持续失败，可稍后重试或暂时关闭「每日签到」开关。

**打码平台返回 HTTP 403 error code: 1003**
通常是 Worker 访问旧的 `https://2captcha.com` 被 Cloudflare 边缘拦截。新版默认使用 `https://api.2captcha.com`，并会把 `CAPTCHA_API_BASE=https://2captcha.com` 自动归一；若仍失败，检查 `CAPTCHA_API_BASE` 是否被设成了其他自定义地址。

**每日签到报“打码平台返回非 JSON（HTTP 403）：error code: 1003”**
`CAPTCHA_API_BASE` 填成了纯 IP（如 `http://1.2.3.4:8880`）。Cloudflare Workers 的 `fetch()` 不支持直接请求 IP 地址，会被 Cloudflare 边缘以 1003 拒绝。改成解析到该 IP 的域名即可（例如 `http://1.2.3.4.sslip.io:8880` 或在 Cloudflare DNS 里给服务器加一条 A 记录后用 `http://solver.你的域名:8880`）。服务端无需改动。

**每日签到报“获取签到校验 token 失败：自建签到求解服务失败：…”**
`selfhosted` 下每日签到会调自建服务的 `/xiaomi/checkin-token`，由服务端经中国大陆代理走完小米验证页。报错信息里的 `tried` 会列出每个代理的失败原因（如 `未等到小米 verify 响应`、`data 无 url`、`连接超时`）：先确认自建服务 `/health` 正常、`CAPTCHA_API_BASE` 指向它、`CAPTCHA_API_KEY` 与服务端 `SOLVER_TOKEN` 一致；若代理全部失效，服务会自动触发代理刷新（免费中国代理可用率较低，可稍后重试）。临时也可把 `CAPTCHA_PROVIDER` 切回 `2captcha` 并配置 2Captcha Key，或暂时关闭每日签到。

**到点了没执行**
确认卡片「启用定时」开着、时间是北京时间；看执行记录和 `npx wrangler tail` 的 `cron_tick` 日志（`dueAccounts` 为 0 说明这一轮没有账号到点）。注意重试窗口是设定时间后 60 分钟，窗口外不再补跑，可手动执行。

**账号显示凭据不可用**
多半是 `DATA_KEY` 被改过/删了。恢复原 `DATA_KEY`，或删除账号重新扫码。

**忘记管理员密码**
删除 KV 里的 `config:auth` 键后重新打开面板设置（账号和日志保留；但若同时被别人抢先设置，对方就能接管面板，所以 `SETUP_TOKEN` 要留好）。彻底重置则删掉整个 KV 命名空间。

## 🔧 技术细节

```
浏览器面板 ──HTTP──▶ Worker ──/api/*──▶ 鉴权(Cookie) ──▶ 业务 ──▶ KV(MI_KV)
                        │                                    └─▶ account.xiaomi.com（扫码长轮询）
                        │                                    └─▶ api.vip.miui.com（社区任务）
                        │                                    ├─▶ verify.sec.xiaomi.com（签到行为校验，2captcha 模式）
                        │                                    ├─▶ api.2captcha.com（极验 / reCAPTCHA 识别）
                        │                                    └─▶ 自建求解服务（selfhosted：/solve、/xiaomi/checkin-token）
Cron 每 5 分钟 ─────────┘ 挑到点账号 ──▶ 与手动执行同一条 run 路径
```

- 扫码：`account.xiaomi.com/longPolling/loginUrl` 下发二维码 PNG 与长轮询地址，服务端代理图片、长轮询状态，成功后拿到 `userId`/`passToken`，再走社区 App SSO 换 `miui_vip_ph` 会话 Cookie。
- 任务：先拉每日任务列表，只跑未完成的；每日签到先取行为校验 token（AES-CBC + RSA PKCS#1 v1.5，WebCrypto 不支持该 RSA 填充，用 BigInt 模幂实现）。2Captcha 模式按验证页 `t` 分流：`t=4/5` 走 reCAPTCHA Enterprise，其余带 `c`/`l` 的走 GeeTest（如 `t=7` 图标点选），拿到结果后随机等待 2~3 秒，再以 JSONP 调 `/captcha/v2/recaptcha/verify` 或 `/captcha/v2/gt/dk/verify` 换签到 token。`selfhosted` 模式直接 POST 自建服务 `/xiaomi/checkin-token`，由服务端经中国大陆出口向小米申请挑战（确保拿到 `t=7`）、在无头浏览器里完成极验点选并提交 verify，返回最终签到 token（超时由 `CHECKIN_SOLVER_TIMEOUT_MS` 控制，默认 80000ms；默认不向小米 verify 发送账号 Cookie，`CHECKIN_VERIFY_COOKIE=1` 仅对 2captcha 直连路径生效）。拉取每日任务列表为只读请求，单次超时 25 秒，遇网络超时/解析失败会自动重试一次。浏览帖子走推荐流取帖 → 详情 → 浏览计数 → 停留 → 上报动作。
- 调度：不给每个账号建独立 cron，`*/5` 轮询 + 60 分钟窗口 + 当日完成短路，对抗 Cloudflare cron 分钟级漂移；绝大多数轮询只读 1 次 KV。
- 测试：`npm test`（调度、加密存储、任务编排、扫码添加、极验 / reCAPTCHA 打码、自建签到中继与 JSONP 验证换 token 全流程均为模拟上游的单测）。

## 免责声明

本项目仅供个人学习与技术研究使用，请在下载后 24 小时内删除。使用脚本自动完成社区任务可能违反小米社区相关规则，存在账号被限制、成长值清零等风险，一切后果由使用者自行承担。作者不对使用本项目造成的任何损失负责。

## 开源协议

本项目采用 [CC BY-NC-SA 4.0](LICENSE) 协议开源：**不允许商用**；二次开发或分发须显著署名原作者 **Vardven** 并链回原仓库，衍生作品须采用相同协议。

## ⭐ Star 趋势

[![Star History Chart](https://api.star-history.com/svg?repos=Vardven/xiaomi-community-auto&type=Date&v=2)](https://star-history.com/#Vardven/xiaomi-community-auto&Date)

## 社区

本项目在 [LINUX DO](https://linux.do) 社区推广，认同并感谢 LINUX DO 社区。
