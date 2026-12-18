## 开发规则
1. 多个技能之间共同复用的脚本以及可以单独调用的偏向工具类的脚本，统一使用AI Agent的自定义工具实现，而不是作为技能内部脚本。参考朱雀检测和降得快。比如字数统计，字数限制，等类似功能。工具如果需要支持配置参数，参考朱雀检测功能
2. 必须使用真实的模型进行测试，模型API：http://127.0.0.1:3425/v1 模型ID: opencode-go/subq-savant-1.4-free

## 分支规则

### 分支模型
- 长期分支只有两个：`develop`（日常集成分支，注意拼写不是 `devlop`）与 `main`（发布分支）。日常改动合入 `develop`，只有发布与紧急修复才进入 `main`。
- 短期分支命名 `<type>/<slug>`，`type` 取 `feat` / `fix` / `docs` / `refactor` / `test` / `chore` / `hotfix`；全小写、单词用连字符，可带 Issue 号（如 `fix/142-import-crash`）。禁止使用“特征分支/功能分支”这类无法对应到分支名的模糊称呼。
- 除 `hotfix/*` 从最新 `main` 创建外，其余短期分支统一从最新 `develop` 创建。
- 本仓库远端名为 `github`（其他克隆以 `git remote -v` 实际为准）。合并后的短期分支须从本地和远端删除。

### 日常任务流程
1. 开工前先看 `git status --short`。工作区中用户已有的未提交改动不得混入本任务：只暂存本任务涉及的文件，禁止 `git add -A`、`git add .`、`git commit -a`；无法隔离时先询问用户或 stash。
2. 同步并基于最新 `develop` 建分支：
   `git fetch github --prune`
   `git switch develop && git pull --ff-only github develop`
   `git switch -c <type>/<slug> github/develop`
   本地没有 `develop` 时先执行 `git switch -c develop github/develop`；禁止基于过期分支开工。
3. 在短期分支完成改动并验证：运行受影响范围的 typecheck/lint/单元/集成测试；涉及模型调用时按开发规则 2 使用真实模型测试，并在结果中说明已运行与未运行的验证及原因。提交遵循 Conventional Commits，小步提交，只 `git add` 本任务文件。
4. 完成并验证后推送并合回 `develop`：
   - `git fetch github --prune`，同步 `github/develop`：尚未推送过的分支先 rebase 到 `github/develop` 并重跑验证；已推送过的分支改用 `git merge github/develop`，禁止 force push。然后推送分支：`git push -u github <type>/<slug>`。
   - 切到 `develop` 并同步：`git switch develop && git pull --ff-only github develop`，执行 `git merge --no-ff <type>/<slug>`；有冲突先解决并重新验证，禁止跳过 hooks 或校验。
   - 合并后执行 `git push github develop`，成功后删除短期分支：`git branch -d <type>/<slug>`、`git push github --delete <type>/<slug>`。
5. 推送或合并失败（冲突无法解决、无权限、分支保护、CI 失败等）时立即停止并报告，不得 force push 或绕过分支保护。用户明确要求只本地提交、只开 PR 或暂不合并时，以用户指示为准。

### 发布与紧急修复
- 只有用户明确提出“发布”才执行发布；不得擅自改版本号、打 Tag、推 `main` 或触发正式发布。
1. 确认 `develop` 已同步、工作区干净且验证通过；按 SemVer 确定 `X.Y.Z`，在 `develop` 执行 `npm version X.Y.Z --no-git-tag-version`（同步更新 `package.json` 与 `package-lock.json`），提交 `chore(release): vX.Y.Z` 并推送 `develop`。
2. 合并到 `main`：`git switch main && git pull --ff-only github main && git merge --ff-only develop && git push github main`。若不能快进，说明 `main` 有未回流提交：先把 `main` 合回 `develop` 并验证，再重试。注意仅推送 `main` 只会触发 `vX.Y.Z-build.<run>` 预发布构建，不等于正式发布。
3. 在 `main` 当前提交创建并推送附注 Tag：`git tag -a vX.Y.Z -m "vX.Y.Z"`、`git push github vX.Y.Z`。推送 `v*` Tag 才会触发 `release-on-main.yml` 构建三平台并发布正式 GitHub Release。已推送的 Tag 禁止移动、删除或重打。
4. 发布后确认工作流成功、Release 产物与 `SHA256SUMS.txt` 完整，并把 `main` 上的新提交合回 `develop`，保持 `develop` 包含 `main` 的全部提交。
5. 紧急修复：从最新 `main` 建 `hotfix/<slug>`，只含最小修复并在该分支更新补丁版本号；验证后在 `main` 上合并 `hotfix/<slug>` 并推送，再按上述第 3 步打 `vX.Y.Z` Tag 发布。发布完成后把 `hotfix` 合回 `develop`（版本号冲突时保留 `develop` 较新的版本号，只回流修复代码），最后删除 `hotfix` 分支。

### 禁止事项
- 禁止直接向 `main` 推送日常开发改动（上述快进发布合并与 `hotfix` 流程除外）；禁止 force push 任何远端分支；禁止删除 `develop` 或 `main`；禁止把无关改动带入提交。