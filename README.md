# 墨灵 InkMind

AI 辅助小说创作的桌面应用。

> 本软件于 2026 年 12 月 12 日正式开源。

## 简介

墨灵（InkMind）是一款面向小说作者的 AI 辅助创作桌面应用：以多代理协作覆盖从灵感、世界观、角色、大纲到正文写作、检查修复、封面与发版的全流程。作品保存在本地工作空间，以文件形式落盘，可自由编辑、迁移与备份。

## 功能特性

- **AI 优先的简洁交互（2.0 重构）**：浮岛式顶栏 / 侧栏 / 编辑区 / 助手区布局；顶栏「问 AI」一键唤起并聚焦对话输入，工作台空态与对话建议卡片引导直接用自然语言完成规划、写作、改稿、设置与批量操作。
- **小说 / 剧本双轨（项目类型完全独立）**：作品创建时确定为「小说项目」或「剧本项目」，两者在列表、目录结构、技能、代理与流水线模板上隔离；可基于另一类型项目建立参考副本（`资料库/来源小说|来源剧本/`）。剧本支持短剧、剧集、电影与舞台剧，场景卡片 / 源码双模式编辑。详见 [docs/screenplay-design.md](docs/screenplay-design.md)。
- **精简统一的内置工具面（2.0 重构）**：联网检索收敛为官方 `web_search` / `web_fetch` 两个基础工具（不再注册平台/视频/天气/多源/缓存/垂直等冗余检索工具）；剧本写入 / 修补 / 体检合并为单一 `script`（`action=write|patch|inspect`）；图片生成与编辑合并为单一 `generate_image`（`mode=image-edit` + 可选 `mask_image`）。详见 [docs/refactor-v2.md](docs/refactor-v2.md)。
- **技能与工具随版本自动升级**：工作空间种子标记记录技能包集合摘要与工具矩阵台账；软件升级后，旧工作空间中的过期出厂技能按内容摘要整包更新、退役旧技能目录与绑定自动回收、已退役工具名从代理绑定摘除并补齐新工具授权，用户自装技能与自定义 MCP 绑定保留。内置写作、世界观、大纲、角色、导入、剧本、视觉资产、去 AI 味、一致性守护、发版资料等 21 个技能。
- **流水线**：支持可配置的多步骤创作流水线，适合批量与无人值守任务。
- **外部 MCP 接入**：可连接外部 MCP 服务，扩展工具与资料检索能力。
- **多模型接入**：支持 DeepSeek、OpenAI、Google 等模型服务（以实际配置为准）。
- **DeepSeek Harness 0.3 运行时**：已升级至 `@deepseek-ai/dsh-* 0.3.0-rc.2` / Cordis 4.2，使用官方会话存储、SessionData、原生工具根注册表与工作目录服务；参考源码位于 `C:\Users\Administrator\Documents\code\deepseek-harness`。
- **本地优先**：项目文件保存在本地工作空间，数据自主可控。

## 技术栈

Electron + Vue 3 + Naive UI + CodeMirror，主进程基于 DeepSeek Harness（dsh）运行时，使用 TypeScript 编写。

## 快速开始

环境要求：Node.js `^22.22.2 || ^24.15.0 || >=26.0.0`，npm。

```bash
npm install        # 安装依赖
npm run dev        # 启动开发模式
npm run build      # 构建应用
npm run dist:win   # 打包 Windows 安装包（另有 mac / linux 脚本）
```

测试与检查：

```bash
npm run lint       # 类型检查
npm test           # 单元测试 + 集成测试
npm run test:e2e   # 端到端测试（Playwright）
```

正式发布的 Windows / macOS 签名与公证配置见 [docs/release-signing.md](docs/release-signing.md)。

命令行入口（需先构建）：`npm run inkmind`。

## 项目结构

- `src/main`：Electron 主进程
- `src/preload`：预加载脚本
- `src/renderer`：Vue 渲染进程
- `src/shared`：主进程与渲染进程共享代码
- `defaults/`：出厂代理、技能、流水线、模型等默认配置
- `docs/`：设计与方案文档
- `scripts/`：构建、打包、测试与 CLI 脚本
- `tests/`：单元、集成与端到端测试

## 分支与协作规范

本项目采用 `develop` + `main` 双长期分支的轻量开发模型：`develop` 承担日常开发与集成，`main` 只接收发布快进与紧急修复，始终保持线性历史与可发布状态。外部贡献通过 Pull Request 合入 `develop`。

### 分支模型

| 分支 | 用途 | 生命周期 |
| --- | --- | --- |
| `develop` | 日常开发与集成，下一个发布版本的唯一来源 | 永久 |
| `main` | 只接收 `develop` 的发布快进与 `hotfix/*` 的紧急修复快进 | 永久 |
| `feat/<issue>-<slug>` | 新功能，从 `develop` 拉出 | 合并后删除 |
| `fix/<issue>-<slug>` | 缺陷修复，从 `develop` 拉出 | 合并后删除 |
| `docs/<slug>` | 文档，从 `develop` 拉出 | 合并后删除 |
| `refactor/<slug>` | 重构（不改变行为），从 `develop` 拉出 | 合并后删除 |
| `test/<slug>` | 测试补充，从 `develop` 拉出 | 合并后删除 |
| `chore/<slug>` | 构建、依赖、工具链，从 `develop` 拉出 | 合并后删除 |
| `hotfix/<slug>` | 线上严重问题，从 `main` 拉出 | 合回 `main` 与 `develop` 后删除 |

命名规则：`类型/简短描述`，全小写，单词用连字符，可带 Issue 号，例如 `fix/142-import-crash`。

分支不变量：

- `main` 始终是 `develop` 的祖先（`git merge-base --is-ancestor main develop`），保证所有热修最终回流到 `develop`。
- `main` 只允许 `--ff-only` 快进前进，不产生 merge 提交；禁止直接向 `main` 推送日常改动。
- 手动创建的正式 Tag 只在 `main` 当前提交创建，格式 `vX.Y.Z` 且与 `package.json` 版本一致；已推送的 Tag 不可移动、删除或重打。
- `develop` 版本号不得低于 `main` 最新正式版本。

### 提交规范

遵循 [Conventional Commits](https://www.conventionalcommits.org/)：

```
<type>(<scope>): <subject>
```

- type：`feat` `fix` `docs` `refactor` `test` `chore` `perf` `build` `ci`
- scope：模块名，如 `pipeline` `agent` `renderer` `pack`
- 一个提交只做一件事；禁止 `update`、`fix bug` 之类无意义信息
- 合并提交可使用 `merge: <说明>`（如 `merge: release v1.2.0`）
- 第三方贡献必须签名：`git commit -s`（DCO，见下文）

### 开发流程

1. 先开 Issue（或确认已有 Issue），架构级改动先讨论方案
2. `git fetch github --prune` 后从最新 `github/develop` 拉出分支
3. 小步提交，本地通过受影响范围的 typecheck/lint/测试（如 `npm run lint`、`npm test`）
4. 推送分支并发起 PR，目标分支为 `develop`
5. 检查通过 + 至少 1 名维护者审核
6. 由维护者合入 `develop`（删除源分支；维护者本地改动可用 `git merge --no-ff`）
7. 发布时在 `develop` 更新版本号，快进 `main` 后打 Tag（见“合并与发布”）

### PR 规范

- 标题使用与提交相同的 Conventional Commits 格式
- 描述中说明：背景、改动内容、测试方式、关联 Issue（`Closes #123`）
- 单个 PR 聚焦一个主题；禁止混入无关格式化或批量重命名
- 必须包含测试，或说明为何不需要测试
- 不允许提交 `.env`、密钥、构建产物、`node_modules`
- UI 改动附截图；行为改动附复现步骤

### 第三方 PR 管理

#### 受理原则

- 所有外部 PR 一律先到先审，不做「先到先合」
- 优先受理：缺陷修复、文档、测试、可复现的性能问题
- 以下情况先转 Issue 讨论：架构级改动、新增依赖、协议或数据格式变更
- 明确不接受：只改格式的 PR、夹带无关改动的 PR、无法说明用途的 PR

#### 安全审查（必做）

- Fork PR 的 CI 默认需维护者批准后才运行
- 不在 fork PR 的流程中暴露任何 Secrets，不使用带写权限的 `pull_request_target`
- 逐行审查 CI、构建脚本、`package.json` 生命周期脚本等可执行内容
- 发现恶意或可疑代码，直接关闭并保留记录

#### 审核标准

- [ ] 关联 Issue，动机清晰
- [ ] 改动最小、风格一致
- [ ] 测试通过且覆盖关键路径
- [ ] 无新增未声明依赖
- [ ] 许可证兼容（AGPL-3.0），提交带 DCO 签名
- [ ] AI 生成代码需在 PR 中声明，并由提交者自行验证

#### 标签与响应

建议标签：`type/bug` `type/feature` `needs-tests` `needs-dco` `needs-rebase` `security` `good first issue` `ai-generated`。

- 新 PR 一般 7 天内给出首次回应
- 需要修改的 PR 标记 `needs-*`，30 天无响应可关闭（可随时重开）
- 关闭时说明原因，并给出可行的改进方向

#### 贡献者协议（DCO）

本项目采用开发者原创声明（Developer Certificate of Origin）。提交 PR 即表示你同意以 AGPL-3.0 授权你的贡献，并确认你拥有所提交代码的版权或相应授权。提交时请签名：

```bash
git commit -s -m "fix(pipeline): handle empty state"
```

#### 维护者接管

对于长期停滞但有价值的 PR，维护者可在注明原作者的前提下接管并完成；不得直接合入未审核的外部代码。

### 合并与发布

- 日常改动只合入 `develop`，不直接修改 `main`。
- 发布由维护者明确发起：在 `develop` 按 SemVer 更新版本号（同步 `package.json` 与 `package-lock.json`），提交 `chore(release): vX.Y.Z` 并推送；`main` 仅允许以 `--ff-only` 快进到 `develop`。
- 每次推送 `main` 自动触发构建与预发布（`v<版本>-build.<构建号>`，标记为 prerelease）。
- 正式版本：在 `main` 当前提交打附注 Tag `vX.Y.Z` 并推送，触发 `release-on-main.yml` 构建三平台并发布正式 Release；手动创建的正式 Tag 必须与 `package.json` 版本一致，已推送 Tag 不可移动、删除或重打。
- 紧急修复：从最新 `main` 建 `hotfix/<slug>`，在分支内按 SemVer 递增补丁版本并按上述流程发布；发布后必须将 `main` 合回 `develop`（普通 merge，禁止 squash/rebase），版本冲突保留较高版本号并保持 `package-lock.json` 一致，解决代码冲突后在 `develop` 重跑受影响验证。
- 发布失败可重跑同一 Tag 的幂等发布工作流，无法恢复时修复后使用新的补丁版本重新发布。

### 分支保护建议（管理员设置）

`main` 分支建议开启：

- 禁止 force push / 删除分支
- 保护 `v*` Tag，禁止移动、删除或重打（GitHub tag protection 或 ruleset）

外部贡献统一通过 PR 进入 `develop`，由维护者审核后合入；个人维护流程允许直接推送 `develop`。

## 代码签名与分发

所有发布包由 GitHub Actions 从公开源码构建，并发布到 [GitHub Releases](https://github.com/jiangqiang1996/InkMind/releases)。

- **Windows**：安装版、便携版与 zip 由 `build-and-release` 工作流产出。正式签名计划使用 [SignPath Foundation](https://signpath.org/) 的免费开源代码签名，证书签发给 SignPath Foundation，Windows 用户看到的发布者为 `SignPath Foundation`；获批并配置前产物未签名，可能出现“未知发布者”提示。
- **macOS**：需要 Apple Developer Program 的 Developer ID Application 证书并完成公证；未配置时产物未签名，首次打开可能需要手动放行。
- **Linux**：deb / AppImage / zip 不做平台级签名，Release 提供 `SHA256SUMS.txt` 校验。

### macOS 未签名版本首次打开

未签名的 macOS 版本仍可运行，但 Gatekeeper 会拦截首次启动。请先核对 `SHA256SUMS.txt`，确认产物来自本仓库 Release，然后任选一种方式放行：

1. 在 Finder 中找到 `墨灵.app`，右键 → **打开**，在弹窗中再次点击 **打开**；
2. 如果仍提示“已损坏”或“无法验证开发者”，在终端执行：

```bash
xattr -dr com.apple.quarantine "/Applications/墨灵.app"
open "/Applications/墨灵.app"
```

macOS 15 及以上版本如果拦截，可再到 **系统设置 → 隐私与安全性** 中点击 **仍要打开**。

> 仅在你信任本项目源码、并已校验 Release 校验和的情况下使用上述命令。正式分发建议配置 Apple Developer ID 签名与公证。

签名策略：

- 只对从本仓库公开源码和公开 CI 构建出的产物签名；
- 正式发布由维护者创建 `vX.Y.Z` Tag 触发，签名请求由维护者审批；
- 参与发布与签名的人员启用多因素认证；
- 签名范围仅限本仓库源码构建的发布物，第三方依赖遵循其各自许可证。

免费代码签名由 [SignPath.io](https://signpath.io) 提供，证书由 [SignPath Foundation](https://signpath.org) 签发。

详细配置见 [docs/release-signing.md](docs/release-signing.md)。

## 开源协议

本项目以 [AGPL-3.0](LICENSE) 协议开源。

**开源不等于免费。** 作者没有任何义务提供免费的技术支持或安装指导；不会用的地方，请先问 AI。要提意见，请使用 Gitee 仓库的 Issue；不会用 Issue 也可以问 AI。

**允许商用，但必须完全开源。** 用本项目二次开发赚钱，或将其集成进已有项目赚钱，你必须完整开源相关的全部源码；哪怕只是把改造后的项目部署到云服务上提供给用户使用，也必须完全开源云服务端的源码。所有基于本软件的下游二开产品都允许商用，但必须无条件开源全部内容：禁止闭源提供 Web 服务，禁止闭源分发各端软件给他人使用。

## 支持作者

开源一个软件并不容易，哪怕用 AI 开发，同样需要时间和成本：AI 可以完成 80% 的工作，剩下的 20% 往往要付出更多。如果你经济上比较宽裕，可以请作者喝一杯咖啡：

![赞赏码](docs/images/%E8%B5%9E%E8%B5%8F%E7%A0%81.png)

没有大家的支持，任何开源项目都走不长远。

如果暂时不方便经济支持，关注作者的微信公众号和微信视频号，同样是对作者的助力：

![公众号](docs/images/%E5%85%AC%E4%BC%97%E5%8F%B7.png)
![微信视频号](docs/images/%E5%BE%AE%E4%BF%A1%E8%A7%86%E9%A2%91%E5%8F%B7.jpg)

也欢迎关注作者的抖音号，作者会不定时直播分享 ComfyUI、漫剧、小说与 AI 使用技巧：

![抖音号](docs/images/%E6%8A%96%E9%9F%B3%E5%8F%B7.png)

## 相关链接

- 代码仓库：[gitee.com/jiangqiang1996/ink-mind](https://gitee.com/jiangqiang1996/ink-mind)
