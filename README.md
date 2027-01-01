# 墨灵 InkMind

AI 辅助小说与剧本创作的桌面应用。

> 本软件于 2026 年 12 月 12 日正式开源。

## 简介

墨灵（InkMind）是一款面向小说作者的 AI 辅助创作桌面应用：以多代理协作覆盖从灵感、世界观、角色、大纲到正文写作、检查修复、封面与发版的全流程。作品保存在本地工作空间，以文件形式落盘，可自由编辑、迁移与备份。

## 功能特性

- **AI 优先的简洁交互（2.0 重构）**：浮岛式顶栏 / 侧栏 / 编辑区 / 助手区布局；顶栏「问 AI」一键唤起并聚焦对话输入，工作台空态与对话建议卡片引导直接用自然语言完成规划、写作、改稿、设置与批量操作。
- **小说 / 剧本双轨（项目类型完全独立）**：作品创建时确定为「小说项目」或「剧本项目」，两者在列表、目录结构、技能与代理上隔离；可基于另一类型项目建立参考副本（`资料库/来源参考/`）。剧本支持短剧、剧集、电影与舞台剧，完整支持场次修饰（闪回/梦境/蒙太奇等）、动作、对白（含表演提示/画外音）、旁白、字幕、音效、音乐、镜头、转场与备注，提供场景卡片 / 源码双模式编辑与 TXT/HTML/PDF 导出。
- **精简统一的内置工具面（2.0 重构）**：联网检索收敛为官方 `web_search` / `web_fetch` 两个基础工具（不再注册平台/视频/天气/多源/缓存/垂直等冗余检索工具）；剧本写入 / 修补 / 体检合并为单一 `script`（`action=write|patch|inspect`）；图片生成与编辑合并为单一 `generate_image`（`mode=image-edit` + 可选 `mask_image`）。
- **工作空间出厂种子与配置自愈**：首次选择工作空间时一次性写入出厂配置、工作空间指令与 35 个内置技能（按小说 / 剧本 / 全局三个领域严格隔离）；此后工作空间副本归作者所有，删除的出厂技能不会在重启后复活。带出厂默认值的配置文件缺失或损坏时自动备份损坏原件并从出厂恢复，技能包内容损坏时整包恢复；用户自装技能与自定义 MCP 绑定保留。
- **工作流画布**：自由编排执行（prompt）、判断（decision）与循环（loop）节点；判断真 / 假出口可自由连线形成任意回环，循环节点按条目逐一执行并支持 `{{item}}` 占位；内置小说短篇 / 中篇 / 长篇与剧本模板、可拖拽节点库、复制粘贴删除快捷键与撤销重做；每次节点尝试使用独立会话，支持自动重试、崩溃续跑与无人值守运行。
- **MCP 双向生态**：
  - **外部 MCP 接入**：可配置任意 stdio / Streamable HTTP 外部 MCP 服务，工具以 `mcp__<服务器>__<工具>` 挂载，并按代理工具绑定裁决可见性。
  - **内置对外 MCP 服务**：在设置页「MCP 接入」手动开启后，以 Streamable HTTP + Bearer 令牌在回环地址暴露**统一、无模式之分**的 63 个工具：不调用本软件内置模型、不提供代理对话/图像生成/版本历史工具；支持任意支持 MCP 的外部 AI 工具仅凭 MCP 完成工作空间任意文件与目录的创建/读取/编辑/删除/移动/复制/检索、加载全局与项目记忆（`AGENTS.md`）、读取代理/技能/插件/工具目录并修改软件设置，所有回执路径均为完整绝对路径（`.inkmind` 可读不可经通用文件工具改写）。`~/.workbuddy/mcp.json` 可配置 `type: "streamableHttp"` 接入；仓库根 `opencode.json` 提供 OpenCode 连接示例：`url` 指向 `http://127.0.0.1:31415/mcp`，令牌经 `{env:INKMIND_MCP_TOKEN}` 注入，绝不写进配置文件。
- **多模型接入**：支持 DeepSeek、OpenAI、Google 等模型服务（以实际配置为准）。
- **章节自动上传技能**：内置 `chapter-upload` 技能支持番茄小说与美团小说（蛙蛙写作）：长篇按章批量上传、分卷、定时发布、覆盖更新与重复核对，短故事整本发布；美团侧提供发版前检查、章节清单、单文件投稿稿合并与投稿页只读巡检，最终投稿前必须经用户确认。
- **DeepSeek Harness 0.3 运行时**：已升级至 `@deepseek-ai/dsh-* 0.3.0-rc.2` / Cordis 4.2，使用官方会话存储、SessionData、原生工具根注册表与工作目录服务。
- **本地优先**：项目文件保存在本地工作空间，数据自主可控。

## 技术栈

Electron + Vue 3 + Naive UI + CodeMirror，主进程基于 DeepSeek Harness（dsh）运行时，使用 TypeScript 编写。

## 快速开始

环境要求：Node.js `^22.22.2 || ^24.15.0 || >=26.0.0`，npm。

```bash
npm install        # 安装依赖
npm run dev        # 启动开发模式
npm run build      # 构建应用
npm run dist:win:all   # 打包 Windows 安装版 + 便携版 + zip（x64 + arm64；另有 mac / linux 脚本）
```

测试与检查：

```bash
npm run lint             # 类型检查（渲染层 + 主进程 + 测试）
npm test                 # 单元测试 + 集成测试
npm run test:coverage    # 单元测试覆盖率（行/函数逐文件 100% 门禁，构造不可达豁免见 docs/coverage.md）
npm run test:e2e         # 端到端测试（Playwright）
npm run test:real:check  # 检查 tests/real-model.env 真实模型配置
npm run test:real -- test:integration   # 真实模型集成测试（经统一模型 preflight）
npm run test:real -- test:e2e -- mcp-outbound-all-tools-real.spec.ts   # 真实 Electron 应用 + 真实 MCP 全工具验收
```

推送到 `develop` 或发起 PR 时由 `.github/workflows/ci.yml` 自动执行类型检查、单元测试与覆盖率门禁（`npm run test:coverage`）、集成测试与生产构建。

真实模型测试与 MCP 验收：

- 凭据与模型目标只放在 `tests/real-model.env`（已 gitignore，绝不提交），模板见 `tests/real-model.env.example`；`tests/real-model.env.example` 可直接复制为 `tests/real-model.env`。`npm run test:real` 会校验固定免费模型目标（`http://127.0.0.1:3425/v1` / `commandcode/stealth/crux-alpha:free`）：**配置缺失、必填项不全或目标偏离固定值时车道以非零退出码 fail-closed 中止**，不会静默跳过或改跑 mock；单个真实模型用例在可选凭据（如自定义供应商档位、图像生成）未配置时显式 skip，且车道的 JSON 报告校验会拒绝零执行/全 skip 的结果。未配置外部条件而未运行的验收项须在报告中明确标注“未验证”及手动验收步骤。
- 对外 MCP 全工具验收脚本为 `scripts/test/mcp-opencode-acceptance.mjs`：需要已开启的 MCP 服务地址与令牌（`INKMIND_MCP_URL`、`INKMIND_MCP_TOKEN`），并必须显式传 `--allow-side-effects`（会创建作品/章节/技能/插件/导入原稿并修改可恢复的设置）。它逐个调用统一工具面全部 63 个工具、校验工具清单与绝对路径回执、确认禁用工具（内置模型/对话/版本/图像）不可见。真实模型仅凭 MCP 操作工作空间的验收脚本为 `scripts/test/mcp-real-model-agent.mjs`（`INKMIND_MCP_URL`、`INKMIND_MCP_TOKEN`，模型目标默认 `http://127.0.0.1:3425/v1` / `commandcode/stealth/crux-alpha:free`）。`opencode mcp list` 连接面在共享 OpenCode 宿主会话中不会自动重启后台服务（也可显式设置 `INKMIND_MCP_SKIP_OPENCODE_RESTART=1`）。
- 共享宿主环境下直接验收 OpenCode 连接面：在已开启墨灵对外 MCP 服务后，设置 `INKMIND_MCP_TOKEN=<设置页令牌>` 并运行 `opencode mcp list`；非共享环境可让脚本自行重试连接。

命令行入口（需先构建）：`npm run inkmind`。

## 项目结构

- `src/main`：Electron 主进程
- `src/preload`：预加载脚本
- `src/renderer`：Vue 渲染进程
- `src/shared`：主进程与渲染进程共享代码
- `defaults/`：出厂代理、技能、模型等默认配置
- `scripts/`：构建、打包、测试与 CLI 脚本
- `tests/`：单元、集成与端到端测试

## 分支与协作规范

采用 `develop` + `main` 双长期分支：`develop` 负责日常开发与集成，`main` 只接收发布快进和紧急修复，保持线性历史；外部贡献通过 PR 合入 `develop`。

### 分支模型

| 分支 | 用途 | 生命周期 |
| --- | --- | --- |
| `develop` | 日常开发与集成，下一发布版本来源 | 永久 |
| `main` | 仅接收 `develop` 发布快进与 `hotfix/*` 紧急修复 | 永久 |
| `<type>/<slug>` | 从 `develop` 拉出，`type` 为 `feat`/`fix`/`docs`/`refactor`/`test`/`chore` | 合并后删除 |
| `hotfix/<slug>` | 从 `main` 拉出，合回 `main` 与 `develop` | 合并后删除 |

命名全小写、连字符分隔，可带 Issue 号（如 `fix/142-import-crash`）。`main` 始终是 `develop` 的祖先且仅允许 `--ff-only` 前进；正式 Tag 只在 `main` 创建（`vX.Y.Z`，与 `package.json` 一致）且不可变；`develop` 版本号不低于 `main` 最新正式版本。

### 提交规范

遵循 [Conventional Commits](https://www.conventionalcommits.org/)：

```
<type>(<scope>): <subject>
```

- type：`feat` `fix` `docs` `refactor` `test` `chore` `perf` `build` `ci`
- scope：模块名，如 `workflow` `agent` `renderer` `pack`
- 一个提交只做一件事；禁止 `update`、`fix bug` 之类无意义信息
- 合并提交可使用 `merge: <说明>`（如 `merge: release v1.2.0`）
- 第三方贡献必须签名：`git commit -s`（DCO，见下文）

### 开发流程

1. 先开 Issue（或确认已有 Issue），架构级改动先讨论方案
2. `git fetch github --prune` 后从最新 `github/develop` 拉出分支
3. 小步提交，本地通过受影响范围的 typecheck/lint/测试（如 `npm run lint`、`npm test`）
4. 推送分支并向 `develop` 发起 PR，检查通过并审核后由维护者合入（可用 `git merge --no-ff`），删除源分支
5. 发布时在 `develop` 更新版本号，快进 `main` 后打 Tag（见“合并与发布”）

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
git commit -s -m "fix(workflow): handle empty state"
```

#### 维护者接管

对于长期停滞但有价值的 PR，维护者可在注明原作者的前提下接管并完成；不得直接合入未审核的外部代码。

### 合并与发布

- 日常改动只合入 `develop`，不直接修改 `main`。
- 发布由维护者明确发起：在 `develop` 按 SemVer 更新版本号并提交 `chore(release): vX.Y.Z`；`main` 以 `--ff-only` 快进到 `develop`，推送 `main` 触发 `v<版本>-build.<构建号>` 预发布。
- 正式版本：在 `main` 当前提交打附注 Tag `vX.Y.Z` 并推送，由 `release-on-main.yml` 构建发布；已推送 Tag 不可变，发布失败修复后使用新补丁版本。
- 紧急修复：从 `main` 建 `hotfix/<slug>`，递增补丁版本并发布；发布后必须将 `main` 合回 `develop`（普通 merge，版本冲突保留较高版本号并重跑验证）。

### 分支保护建议

`main` 建议开启：禁止 force push / 删除分支，保护 `v*` Tag 不可移动、删除或重打。外部贡献统一通过 PR 进入 `develop`，个人维护流程允许直接推送 `develop`。

## 代码签名与分发

所有发布包由 GitHub Actions 从公开源码构建，并发布到 [GitHub Releases](https://github.com/jiangqiang1996/InkMind/releases)。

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


## 开源协议

本项目以 [AGPL-3.0](LICENSE) 协议开源。

**开源不等于免费。** 作者没有任何义务提供免费的技术支持或安装指导；不会用的地方，请先问 AI。要提意见，请使用 GitHub 仓库的 Issue（或 Gitee 镜像仓库的 Issue）；不会用 Issue 也可以问 AI。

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

- 代码仓库（GitHub，发布与 Issue 源）：[github.com/jiangqiang1996/InkMind](https://github.com/jiangqiang1996/InkMind)
- Gitee 镜像：[gitee.com/jiangqiang1996/ink-mind](https://gitee.com/jiangqiang1996/ink-mind)
