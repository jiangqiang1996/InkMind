## 开发规则
1. 多个技能之间共同复用的脚本以及可以单独调用的偏向工具类的脚本，统一使用AI Agent的自定义工具实现，而不是作为技能内部脚本。参考朱雀检测和降得快。比如字数统计，字数限制，等类似功能。工具如果需要支持配置参数，参考朱雀检测功能
2. 必须使用真实的模型进行测试，模型API：http://127.0.0.1:3425/v1 模型ID: opencode-go/subq-savant-1.4-free

## 分支规则

### 分支与不变量
- 长期分支仅两个，远端为 `github`：
  - `develop`：日常开发与集成，下一个发布版本的唯一来源。
  - `main`：只接收来自 `develop` 的发布快进与 `hotfix/*` 的紧急修复快进；保持线性历史，不直接提交日常改动。
- 短期分支从远端最新提交创建，合并后删除：
  - `<type>/<slug>`：`feat`/`fix`/`docs`/`refactor`/`test`/`chore`，小写连字符，可带 Issue 号（如 `fix/142-import-crash`），从最新 `github/develop` 创建。
  - `hotfix/<slug>`：从最新 `github/main` 创建。
- 不变量（每个完整流程结束时必须成立）：
  - `main` 始终是 `develop` 的祖先：`git fetch github --prune` 后 `git merge-base --is-ancestor github/main github/develop` 必须成功。
  - `main` 只允许 `--ff-only` 前进，禁止在 `main` 上产生 merge commit。
  - 手动创建的正式 Tag 只在 `main` 当前提交创建，格式 `vX.Y.Z` 且等于该提交的 `package.json` 版本；已推送 Tag（含 CI 生成的 `-build.N` 预发布 Tag）禁止移动、删除或重打。
  - `develop` 的版本号不得低于 `main` 最新正式版本；`package.json` 与 `package-lock.json` 的版本字段始终一致。
- 禁止：向 `main` 推日常改动、force push 任何远端分支、删除 `develop`/`main`、rebase 已发布历史、绕过分支保护或 Git hooks（如 `--no-verify`）。

### 通用规则
- 任何 Git 写操作前先执行 `git status --short`；不得混入或覆盖用户已有改动（禁用 `git add -A`、`git add .`、`git commit -a`）。无法隔离时先询问，或 stash 并在完成后恢复。
- 只暂存本任务文件，提交前检查暂存区；提交遵循 Conventional Commits（合并提交可用 `merge: <说明>`）；不提交密钥、构建产物和无关生成文件。
- 同一工作区同一时间只处理一个分支；并行任务使用独立 worktree 与分支，不互相操作或清理对方分支。
- 用户明确要求仅本地提交、只开 PR 或跳过 Git 操作时从其指示；破坏性禁令始终有效。
- 受影响范围的 typecheck/lint/测试以 `package.json` 对应脚本为准（模型调用按开发规则 2 使用真实模型）；同步基线、解决冲突或有额外改动后必须重跑受影响验证，hotfix 回合并后也必须在 `develop` 重跑。
- 推送、合并、CI/工作流失败时立即停止并报告，不 force push、不绕过保护、不盲目重试。

### 日常任务（合入 develop）
1. `git fetch github --prune`，从 `github/develop` 创建 `<type>/<slug>`，不以过期本地 `develop` 为基线。
2. 完成改动与受影响范围验证，按 Conventional Commits 提交。
3. 合并前同步：`git fetch github --prune`；分支从未推送过用 `git rebase github/develop`，已推送过用 `git merge github/develop`；禁止 force push；同步后重跑受影响验证。
4. 合回 `develop`（默认本地合并；用户要求 PR 或分支保护要求 PR 时，推送短期分支并向 `develop` 开 PR，PR 合并后同步 `develop` 并清理本地与远端分支）：
   - `git switch develop`，`git merge --ff-only github/develop`，确认本地 `develop` 与 `github/develop` 指向一致，否则停止报告；
   - 本地 `git merge --no-ff <type>/<slug>`；有冲突解决并重跑受影响验证后完成合并；
   - `git push github develop`；删除本地短期分支；若曾推送过，同时删除远端分支；
   - 仅在需要 PR、远端 CI 或备份时推送短期分支。

### 发布（仅当用户明确要求“发布”）
1. 前置检查：工作区干净；`git fetch github --prune`；`git merge-base --is-ancestor github/main github/develop` 成功；本地 `develop` 与 `github/develop` 一致且受影响验证通过。
2. 在 `develop` 选择大于 `main` 最新正式 Tag 的 SemVer `X.Y.Z`，执行 `npm version X.Y.Z --no-git-tag-version`（同步 `package.json` 与 `package-lock.json`），提交 `chore(release): vX.Y.Z` 并推送 `github/develop`。这是唯一允许直接提交到 `develop` 的场景。
3. `git switch main`，`git merge --ff-only github/main` 并确认本地 `main` 与远端一致；再 `git merge --ff-only github/develop`；不能快进则停止报告，禁止用 merge/rebase 绕过。
4. `git push github main`（仅产生 `vX.Y.Z-build.<run>` 预发布）。
5. 确认本地与远端均无同名 Tag、`main` 当前提交 `package.json` 版本为 `X.Y.Z`，执行 `git tag -a vX.Y.Z -m "vX.Y.Z"` 与 `git push github vX.Y.Z` 触发 `release-on-main.yml` 正式发布；确认工作流与各平台产物、校验文件完整。
6. 发布失败：已推送 Tag 不可变；可重跑同一 Tag 的发布工作流，无法恢复时修复后使用新的补丁版本重新发布。

### 紧急修复（hotfix，需用户明确要求发布修复版）
1. `git fetch github --prune`，从 `github/main` 创建 `hotfix/<slug>`，只包含最小修复与回归测试。
2. 在 hotfix 分支上按 SemVer 递增补丁版本 `X.Y.Z`（高于 `main` 最新正式版本），提交修复与 `chore(release): vX.Y.Z`，完成受影响范围验证。若需同步最新 `github/main`：未推送用 rebase、已推送用 merge，禁止 force push，同步后重跑验证。
3. 按发布流程快进 `main`：`git merge --ff-only github/main` 同步本地 `main` 并确认与远端一致，`git merge --ff-only hotfix/<slug>`，推送 `main` 后打附注 Tag `vX.Y.Z` 并推送，确认正式发布。
4. 必须将 `main` 合回 `develop`（禁止 squash/rebase）：
   - `git fetch github --prune`，`git switch develop`，`git merge --ff-only github/develop` 并确认与远端一致；
   - `git merge --no-ff github/main`（合的是 `main`，确保其成为 `develop` 祖先）；
   - 冲突处理：`package.json` 与 `package-lock.json` 版本号保留较高 SemVer（develop 更高保留 develop，否则采用 hotfix 版本）；代码冲突兼顾两边语义，不得丢失 hotfix 修复或 develop 新改动；解决后在 `develop` 重跑受影响验证；
   - 提交合并并 `git push github develop`；确认 `git merge-base --is-ancestor github/main github/develop` 成功；删除本地 hotfix 分支（若推送过则同时删除远端分支）。
5. 连续多次 hotfix 依次基于最新 `github/main` 递增补丁版本。

### 远端与清理
- 所有推送、拉取均面向 `github`；流程结束清理已合并的短期分支与失效远端追踪引用。
