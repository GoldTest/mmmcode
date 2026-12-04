---
name: release
description: |
  发布 waygate-mmcode 新版本：按改动体量自动判定 patch/minor 版本号（不再打断询问用户）、跑 typecheck/test/build 三道关、同步文档版本号、提交推 main、打并推 vX.Y.Z tag 触发 GHCR 镜像发布。
  Use this skill whenever the user asks to "发版"、"继续发版"、"发布"、"打 tag"、"发个版本"、"release"、"tag a version"、"publish a new image" in this repository.
  Do NOT use it for 回滚发版（删 tag 重打，见 AGENTS.md 速查表）、只推 main 的临时构建，或其他项目的发版。
---

# 发版（waygate-mmcode）

## 核心前提

**Git tag 是版本的唯一真相。** 推 `main` 只出 `main-<sha>` 临时镜像（不覆盖 `latest`）；
只有推送 `vX.Y.Z` 形式的 tag 才发布正式镜像。

## 自动定版规则（无需向用户二次确认）

用户触发发版时，**不要停下来询问目标版本号**，直接按以下口径决定：

1. **用户显式指定了版本号**：直接使用用户指定的 `X.Y.Z`。
2. **用户未指定版本号**：根据上一版本 tag 到当前工作区的改动体量自动递增：
   - **小改 → 小版本（`patch`: `X.Y.(Z+1)`）**：Bug 修复、默认参数/模型调整（如切换测活默认模型）、文案/样式微调、单点优化、文档/CI/技能补充等。
   - **中改或大改 → 中版本（`minor`: `X.(Y+1).0`）**：新增用户可见功能、新增或重做管理页模块/Tab、新增管理 API 路由、调度/协议/架构层面的改动或多模块重构。

## Procedure

1. **预检工作区**
   - 确认当前分支是 `main`，用 `git status` 检查变更内容。
   - 如有明显不属于仓库的本地临时文件（如 `gcloud_*.txt`、`*.local.json`），**不要用 `git add -A`**，在提交时仅显式暂存本次改动与发版相关文件。
   - 用 `git describe --tags --abbrev=0` 确认当前最新 tag 与 `package.json` 一致。

2. **判断目标版本号并同步 README / 版本引用**
   - 根据「自动定版规则」确定走 `patch` 还是 `minor`。
   - 若本次改动有用户可见变化，先在 `README.md` 补充对应条目（带上目标版本号 `vX.Y.Z`）。
   - 执行版本同步脚本（支持 `--bump patch` / `--bump minor` / `--set <X.Y.Z>`）：
     ```powershell
     node .agents/skills/release/scripts/sync-version.mjs --bump patch
     # 或
     node .agents/skills/release/scripts/sync-version.mjs --bump minor
     ```
   - 同步后检查 `git diff README.md` 与 `git grep -n "<旧版本号>" -- . ':!package-lock.json'`，确保：
     - 启动横幅、固定镜像示例、`AGENTS.md` 示例、`web/app.js` 兜底值、`web/index.html` 的 `?v=` 缓存参数均已更新；
     - `README.md` 中**历史版本的条目括号**（如 `(v0.12.0)`）不被脚本误替换为新版本号，若被误替换则手动还原历史版本标注。

3. **跑完三道关**
   ```powershell
   npm run typecheck
   npm test
   npm run build
   ```
   任何一道失败必须先修复并重跑全量三道关，禁止带着失败打 tag。

4. **提交并推送 `main`**
   - 用显式文件列表 `git add <文件...>` 暂存改动（固定包含 `package.json`、`package-lock.json`、`README.md`、`AGENTS.md`、`web/app.js`、`web/index.html` 以及本次功能/修复改动的文件）。
   - 提交信息带上版本号，沿用仓库风格（如 `feat(probe): ... (v0.12.2)` 或 `fix(...): ... (v0.12.2)`）。
   - 执行 `git push origin main`。

5. **打 tag 并推送（正式发版）**
   ```powershell
   git tag -a v<目标版本> -m "v<目标版本>"
   git push origin v<目标版本>
   ```
   推送 tag 后，使用 `gh run list --limit 5` 与 `gh run watch <runId> --exit-status` 确认 `Build & Push Docker Image` 与 `CI` 全部成功。

6. **收尾汇报**
   汇报：
   - 目标版本号与对应 tag（及选用 patch/minor 的理由）
   - 三道关验证结果（typecheck / test / build）
   - 已推送的 commit hash 与 tag
   - CI 运行结果与可用镜像标签（`ghcr.io/goldtest/mmmcode:<版本>` 与 `ghcr.io/goldtest/mmmcode:latest`）

## Failure handling

- **三道关任一失败**：停下来修复并重跑全量三道关。
- **tag 已存在**：不要 force 覆盖，先用 `git ls-remote --tags origin` 查实况，再决定顺延版本号或按 `AGENTS.md` 回滚。
- **CI 失败**：修复后按 `AGENTS.md` 删 tag 重打或顺延修复版本。
