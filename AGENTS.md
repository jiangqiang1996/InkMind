## 开发规则
1. 多个技能之间共同复用的脚本以及可以单独调用的偏向工具类的脚本，统一使用AI Agent的自定义工具实现，而不是作为技能内部脚本。参考朱雀检测和降得快。比如字数统计，字数限制，等类似功能。工具如果需要支持配置参数，参考朱雀检测功能
2. 必须使用真实的模型进行测试，模型API：http://127.0.0.1:3425/v1 模型ID: opencode-go/subq-savant-1.4-free

## 分支规则
- 长期分支：`develop`（日常开发与集成）和 `main`（只接收发布与紧急修复）。短期分支 `<type>/<slug>`（`feat`/`fix`/`docs`/`refactor`/`test`/`chore`，小写连字符，可带 Issue 号）从最新 `develop` 创建；`hotfix/<slug>` 从最新 `main` 创建。分支合并后删除（本地与远端）；远端为 `github`。
- 开工前查看 `git status --short`，不得混入用户已有改动（禁用 `git add -A`、`git add .`、`git commit -a`），无法隔离时先询问或 stash。
- `git fetch github --prune` 后基于最新 `github/develop` 建分支；同步 `github/develop` 时，未推送的分支用 rebase、已推送的用 merge，禁止 force push。
- 完成受影响范围的 typecheck/lint/测试（模型调用按开发规则 2 用真实模型），只暂存本任务文件并按 Conventional Commits 提交；推送分支并合回 `develop`（`--no-ff` 或 squash），重跑验证后推送 `github/develop`，删除短期分支。
- 推送、合并或 CI 失败时立即停止并报告，不得绕过分支保护；用户要求只本地提交或只开 PR 时从其指示。禁止直接向 `main` 推日常改动、force push 任何远端分支或删除 `develop`/`main`。

### 发布
- 仅当用户明确提出“发布”才执行：在 `develop` 按 SemVer 更新版本号（`npm version X.Y.Z --no-git-tag-version`，同步 `package.json` 与 `package-lock.json`），提交 `chore(release): vX.Y.Z` 并推送。
- 切到 `main` 同步后仅允许 `git merge --ff-only develop` 并推送；不能快进时停止并报告。仅推送 `main` 只产生 `vX.Y.Z-build.<run>` 预发布。
- 在 `main` 当前提交打附注 Tag 并推送（`git tag -a vX.Y.Z -m "vX.Y.Z"`、`git push github vX.Y.Z`）才会触发 `release-on-main.yml` 发布正式 Release；发布后确认工作流与产物完整。已推送 Tag 禁止移动、删除或重打。
- 紧急修复从最新 `main` 建 `hotfix/<slug>`，按补丁版本更新并走上述发布流程，再将 `hotfix` 合回 `develop`（版本冲突保留 `develop` 较新版本），删除分支。