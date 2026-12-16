# 墨灵 InkMind 2.0 重构说明

本次重构围绕「操作简单、对话优先、工具克制、升级无残留」对项目做了端到端收敛，不保留旧数据迁移与旧接口兼容层。

## 1. 交互界面重设计（AI-first 浮岛工作台）

- **统一视觉语言**：顶栏、侧栏、编辑区、助手区与设置页统一为带描边/轻阴影/磨砂底的浮岛卡片；列表页采用柔光背景、杂志感页首与统计气泡；空态改为点阵宣纸底 + 主行动按钮。
- **顶栏「问 AI」直达**：工作台顶栏新增主色「问 AI」按钮，一键展开右侧助手并把焦点交给对话输入框（只聚焦、不代发）；列表页顶栏助手入口升级为带文案的胶囊按钮。
- **空态对话引导**：编辑区空态提供「问 AI 助手开始创作」主按钮（与「打开项目导航」并列），直接进入自然语言创作。
- **对话建议卡片**：空对话建议从竖排细胶囊改为响应式两列卡片网格，点击即发送常用意图。
- **设置页导航**：保持 232px 导航宽度契约，增加选中强调条、轻透底与分区标题强调色条，信息层级更清晰。
- **列表卡片**：封面、圆角、悬浮层次与操作区间距统一放大，信息密度更适合宽屏扫读。

## 2. 内置工具收敛

| 旧工具面 | 2.0 工具面 | 说明 |
| --- | --- | --- |
| `web_search` / `web_fetch` + 9 个 `dsh-free-search` 附加工具（`platform_search`、`advanced_search`、`free_search_test`、`multi_search`、`video_search`、`weather`、`research`、`cache_search`、`domain_search`） | 仅官方 `web_search` / `web_fetch` | 移除 `dsh-free-search` 依赖与全部附加工具，新增轻量 `web-search-provider.ts` 只实现 `WebSearchProvider`（Bing / DuckDuckGo / 可选 SearXNG JSON 实例，免密、带取消与超时），模型侧永远只有两个联网基础工具。 |
| `script_write` / `script_patch` / `script_inspect` | 单一 `script` 工具 | `action=write`（整集写入）/ `patch`（按行区间修补）/ `inspect`（只读体检）；内部复用原事务实现，参数 Schema 显式声明 `action`。 |
| `generate_image` / `edit_image` | 单一 `generate_image` 工具 | `mode=image-edit` + `reference_images` / `mask_image` 表达编辑语义；`cover_text` 在编辑模式缺省 `false`。 |
| `writing_params`（上一版本已移除） | 写作区间内置于具体工具回执 | 保持无独立参数读取工具。 |

自研工具清册由 57 个收敛为 54 个（dsh-tools 17→14，global 39，rename 1）；所有出厂代理绑定、技能清单/正文、流水线模板、审批/只读工具表、MCP 对外能力与测试同步更新。

## 3. 消除技术债务 / 对齐最终目标

- 不保留旧工具名别名、旧兼容分支与迁移代码；旧工具名从常数表、工具标签、分组表、出厂绑定与默认技能文本中彻底移除。
- 旧版 `dsh-free-search` 依赖与相关配置项移除；`dsh-free-search` 0.9 的额外参数（`fetchProviderTakeover` 等）不再存在。
- 网页抓取传输统一由官方 `dsh-web-fetch-http` 承担；搜索 provider 只实现 `search`，不接管 fetch。
- 文档、技能、提示词与工具 Schema 对齐同一套 `script` / `generate_image` / `web_search` / `web_fetch` 口径。

## 4. DeepSeek Harness 最新运行时

- 全部 `@deepseek-ai/dsh-*` 升级至 `0.3.0-rc.2`，`@deepseek-ai/cordis` 升级至 `4.2.x`，`@earendil-works/pi-ai` 升级至 `1.10.0`。
- 按 0.3 架构更新运行时装配：
  - 不再挂载纯类型包 `dsh-session`，改挂载 `dsh-session-store` 提供 `ctx.sessions`；
  - 新增 `dsh-session-data-persisted` 提供 `ctx.sessionData`；
  - `dsh-session-persistence-jsonl` 改由官方插件入口挂载（安装 live tracker 的 `session/event` 与 `session/flush` 路由），确保 JSONL 持久化、resume 与退出冲刷真实生效；
  - 新增 `dsh-tool-registry-native` 安装原生工具根注册表；
  - 新增 `dsh-working-directory` 提供 0.3 新依赖 `ctx.workingDirectory`；
  - `ToolsService` 工具清单从 `schemas()` 改为 `getAll()`；模型选择改由 `agentOptions`（含 `reasoningEffort`）下发，`installModelSelection(agentCtx)` 仅负责模型切换提示；resume 恢复的持久会话再经官方 `agent.model.select()` 落一条 `model/selection`，让绑定/显式切模/思考档位对既有会话生效；MCP 客户端补齐 0.3 配置字段；子代理 provider capabilities 对齐；
  - 压缩集成对齐 0.3 语义：摘要提示词与 `<compacted-summary>` 检查点格式保持官方实现；切模压力压缩在 pre-step 按切换后的路由测量并用配置的大窗口摘要模型执行。
- 参考源码已克隆到 `C:\Users\Administrator\Documents\code\deepseek-harness`（tag 对应 `0.3.0-rc.2`）。

## 5. 升级后旧工作空间技能同步

- 种子标记新增 `skillBundleDigest`（出厂技能包集合聚合摘要）：与 `appVersion` 一起决定摘要缓存能否复用；任一维度变化都会重算全部捆绑技能摘要，过期技能按摘要整包覆盖，新技能补交付。
- 工具矩阵增量交付新增**退役回收**：旧台账授予、新出厂矩阵不再授予的工具名从工作空间绑定摘除；用户自定义 MCP/追加授权保留；新工具名按新出厂矩阵补齐。
- 退役技能目录、技能绑定与停用清单继续由既有回收路径清理；用户自装技能与用户删除的出厂技能不被误伤。
- 版本号升至 `2.0.0`，确保真实软件升级时旧工作空间（1.2.0 及更早）触发完整技能/工具刷新。
- 新增 `tests/unit/fs/workspace-upgrade-skills.spec.ts` 覆盖：旧版本技能覆盖、同版本缺集合摘要重扫、退役技能回收、旧工具名摘除、新工具授权补齐、用户自装技能保留、默认捆绑不再带旧工具契约。

## 6. 验证结果

- `npm run typecheck && npm run typecheck:main` 通过。
- 全量集成测试：40 个文件中 36 通过、4 跳过，243 用例通过、28 跳过；其中 `web-tools-flow`（6/6）、`compaction-auto`（2/2）、`builtin-tools-flow`、`mcp-flow`、`shell-tools-flow`、`agent-flow`、`chat-cards` 全部通过。
- 真实模型全量集成：经 `scripts/test/real-model-lane.mjs` 使用 `http://127.0.0.1:3425/v1` 的 `opencode-go/subq-savant-1.4-free`，`real-model.spec.ts` 6/6 用例通过（流式文本、工具调用 read、count_words、提示词变量字面量、全局/项目 AGENTS.md 注入、简单问答）。
- 全量单元测试：538 个文件通过；升级 0.3 后曾出现的 7 个受影响测试文件（目录/provider、工具注册、MCP supervisor、pipeline provider capabilities、Runtime 装配审计）已逐一修复并复测通过。
- `npm run build` 生产构建通过，产物包含新版交互界面与 2.0 主进程运行时装配。
