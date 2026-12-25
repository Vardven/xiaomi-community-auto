# 分支与发布流程

本仓库只长期保留两个分支，**永远不删除**：

| 分支 | 用途 | 部署 |
| --- | --- | --- |
| `test` | 集成分支：所有新功能 / 修复先合到这里做测试 | Cloudflare Workers Builds 自动构建 → 测试站（`test.<你的域名>`） |
| `main` | 生产分支：只接受来自 `test` 的合并 | Cloudflare Workers Builds 自动构建 → 生产站（`<你的域名>`） |

## 一次功能 / 修复的完整流程

1. 从 `test` 拉开发分支（`feat/<名字>` 或 `fix/<名字>`）

   ```bash
   git switch test && git pull
   git switch -c feat/<name>
   ```

2. 在开发分支上改代码、提交、推送

   ```bash
   git add -A && git commit -m "feat: <一句话>"
   git push -u origin feat/<name>
   ```

3. 合回 `test` 做测试

   ```bash
   git switch test && git pull
   git merge --no-ff feat/<name> -m "merge: 并入 feat/<name> 到 test"
   git push origin test
   ```

   在测试站验证，确认没问题再走下一步。

4. 测试通过，开 PR 把 `test` 合到 `main`（**必须走 PR**，禁止本地 `git merge test` 后直接 `git push origin main`）

   在 GitHub 上新建 Pull request：`base: main` ← `compare: test`，标题与描述按下模板写清楚本次新功能 / 修复的 bug、改动范围、验证方式、风险与回滚；审阅通过后用 **Merge commit** 合并。PR 就是这次上线的审计留痕，合并后在 PR 里补一条生产验证结果。

   ```markdown
   ## 改了什么
   - <新功能 / 修复的 bug，一句话一条>

   ## 改了哪里
   - <文件 / 模块>

   ## 怎么验证的
   - 单测：xx/xx 通过
   - 测试站（test.<域名>）：<实测结果>

   ## 风险与回滚
   - 风险：<影响范围>
   - 回滚：git revert <merge commit>
   ```

5. 删除开发分支（本地 + 远端）

   ```bash
   git branch -d feat/<name>
   git push origin --delete feat/<name>
   ```

## 规则

- `main`、`test` 永远不删除；不要在 `main` 上直接提交（`main` 只接收 `test` 的合并）。
- 没在 `test` 上测过的改动不进 `main`。
- `test` → `main` 必须走 GitHub PR 并填写变更说明（新功能 / 修复内容 + 验证 + 回滚），由 PR 留痕；不允许在本地直接 merge 后 push `main`。
- 开发分支合进 `test`、验证通过并合进 `main` 之后立刻删除，远端不要留。
- 本机 SSH 22 端口连不上 GitHub 时走 443：`GIT_SSH_COMMAND="ssh -o Hostname=ssh.github.com -p 443" git push origin test`。

## 开源版红线（每次提交前对照）

1. **不提交个人敏感信息**：小米账号 ID / userId、passToken、Cookie、真实域名与 IP、SSH 私钥、各类令牌（`SOLVER_TOKEN` / `SETUP_TOKEN` / `DATA_KEY` / `CAPTCHA_API_KEY`）一律不进仓库；示例统一写 `<你的域名>`、`<SERVER_IP>`、`xxx`。调试数据只放 `data/`、`.dev.vars`（已在 `.gitignore`）。提交前自查：

   ```bash
   git diff --cached | grep -nE "passToken|SOLVER_TOKEN=|SETUP_TOKEN=|DATA_KEY=|<你的域名>|<服务器IP>"
   ```

2. **公版优先**：所有功能按「用户自己添加账号 / 节点 / 订阅」设计，不内置、不硬编码任何个人账号、个人服务器、个人代理；默认值只能是空或占位符。
3. **README 必须带 Star 图**：文末固定放 Star History（`https://api.star-history.com/svg?repos=<owner>/<repo>&type=Date&v=2`）。
4. **README 简洁、图文并茂**：大段文字收进 `<details>` 折叠；独立主题拆成单独文档（架构 → `docs/ARCHITECTURE.md`，部署 → `deploy/README.md`，手机出口 App → `android-exit/README.md`），README 只留一句说明 + 链接。
5. **README 必须带免责声明**：固定包含「仅供个人学习 / 技术研究、禁止商用、与官方无关、可能违反平台规则且风险自担、遵守所在地法律法规、不同意请勿使用」这几层意思，措辞按项目调整；不要引用具体法条，也不要写任何规避监管的表述。
