## 开发规则
1. 多个技能之间共同复用的脚本以及可以单独调用的偏向工具类的脚本，统一使用AI Agent的自定义工具实现，而不是作为技能内部脚本。参考朱雀检测和降得快。比如字数统计，字数限制，等类似功能。工具如果需要支持配置参数，参考朱雀检测功能
2. 必须使用真实的模型进行测试，模型API：http://127.0.0.1:3425/v1 模型ID: commandcode/stealth/crux-alpha:free

## 分支规则

- 长期分支：`develop`（日常开发集成）与 `main`（仅接收发布和紧急修复，线性快进），远端 `github`。
- 短期分支：`<type>/<slug>`（`feat`/`fix`/`docs`/`refactor`/`test`/`chore`，小写连字符，可带 Issue 号）从最新 `github/develop` 创建；`hotfix/<slug>` 从最新 `github/main` 创建；合并后删除。
- 工作树（worktree）：执行本地开发、修复等需要改动的任务（含 `hotfix`）时，必须同步创建独立临时 worktree，并在对应 worktree 内创建短期分支、完成修改/验证/提交，不得直接污染主工作区或混入用户未提交改动；任务完成后合并，合并推送完成后立即删除该临时 worktree 及其本地分支。
- 核心约束：`main` 始终是 `develop` 的祖先且只允许 `--ff-only` 前进；正式 Tag 只在 `main` 创建（`vX.Y.Z`，与 `package.json` 一致）且已推送不可变；`develop` 版本号不低于 `main` 最新正式版本。
- 禁止向 `main` 直接推送日常改动、force push 任何远端分支、删除 `develop`/`main`、绕过分支保护。
- 日常任务：`git fetch github --prune` 后从最新 `github/develop` 创建临时 worktree 与短期分支（`git worktree add -b <type>/<slug> <path> github/develop`）；只暂存本任务文件，不混入用户改动（禁用 `git add -A`、`git add .`、`git commit -a`），按 Conventional Commits 提交；完成受影响范围的 typecheck/lint/测试（模型调用按开发规则 2）；合回前同步最新 `github/develop`，用 `--no-ff` 合并并推送 `github/develop`；合并完成后删除临时 worktree 和分支。
- 发布（仅用户明确要求）：在 `develop` 更新版本号并提交 `chore(release): vX.Y.Z` 推送；`main` 以 `--ff-only` 快进到 `develop` 后推送（生成预发布），再在 `main` 打附注 Tag `vX.Y.Z` 并推送触发正式发布。
- 紧急修复（需用户明确要求发版）：从最新 `github/main` 创建临时 worktree 与 `hotfix/<slug>` 分支，分支内递增补丁版本发布；发布后必须将 `main` 合回 `develop`（版本冲突保留较高版本号），合并完成后删除临时 worktree 和分支。
- 用户要求仅本地提交或只开 PR 时从其指示。
- 内容修改完毕之后，必须合并到本地develop分支，然后删除临时分支。拉取时必须确保本地develop分支是最新代码。
