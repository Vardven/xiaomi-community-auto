# 分支与发布流程

本仓库只长期保留两个分支，**永远不删除**：

| 分支 | 用途 | 部署 |
| --- | --- | --- |
| `test` | 集成分支：所有新功能 / 修复先合到这里做测试 | Cloudflare Workers Builds 自动构建 → 测试站 `https://test.testmi.708808.xyz` |
| `main` | 生产分支：只接受来自 `test` 的合并 | Cloudflare Workers Builds 自动构建 → 生产站 `https://mi.708808.xyz` |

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

4. 测试通过，合到 `main` 上线

   ```bash
   git switch main && git pull
   git merge --no-ff test -m "merge: 并入 test 的 <功能/修复> 到 main 生产"
   git push origin main
   ```

5. 删除开发分支（本地 + 远端）

   ```bash
   git branch -d feat/<name>
   git push origin --delete feat/<name>
   ```

## 规则

- `main`、`test` 永远不删除；不要在 `main` 上直接提交（`main` 只接收 `test` 的合并）。
- 没在 `test` 上测过的改动不进 `main`。
- 开发分支合进 `test`、验证通过并合进 `main` 之后立刻删除，远端不要留。
- 本机 SSH 22 端口连不上 GitHub 时走 443：`GIT_SSH_COMMAND="ssh -o Hostname=ssh.github.com -p 443" git push origin test`。
