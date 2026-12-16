# 外部驱动模式 MCP 设计

> 定位：把墨灵的确定性能力与内置提示词暴露给外部 AI 软件；**不提供内置模型**。
> 外部软件负责理解意图、生成内容、用自己的文件工具读写；墨灵负责建书、路径、格式规范、校验、导入编排、只读图谱投影与流程提示。

## 1. 接入形态

- 同一端口、同一端点 `/mcp`、同一认证口径（令牌门出厂开启，可在设置页显式关闭进入免认证模式）；开启 MCP 时在设置页选择模式：
  - `internal`（出厂缺省）：现有 33 个能力，含 `chat`/流水线；
  - `external`：无内置模型的外部驱动工具集。
- 模式落 `settings.yaml` 的 `inkmind-mcp-server` 段（`enabled` + `mode` + `requireAuth`），与启停同一次 `updateSection` 写入。
- 请求侧按模式注册工具面；切换模式不需要重启端口，外部客户端需重连刷新 `tools/list` 与 `prompts/list`。
- 授权与回环两道门与内部模式完全一致；令牌门默认同口径（`requireAuth` 缺省 `true`，只有显式 `false` 才跳过 Bearer 比对——免认证模式仍只监听回环且不绕过授权门禁）。

## 2. 工具面（external）

全局：`list_novels`、`resolve_novel`、`create_novel`、`get_workspace_layout`、`get_instructions`、`get_workflow`、`get_format_spec`。

小说级（必须显式 `novelId`）：`get_novel_layout`、`list_novel_files`、`plan_chapter`、`read_character_graph`、`import_place`、`import_finish`。

校验/统计（绝对路径）：`validate_file`、`inspect_body`、`count_words`、`book_stats`、`check_body_text`。

导入：`import_novel`（绝对路径来源，建匿名书 + 全量镜像 + 候选表）。

技能包只读面（工作空间级，按 `skillId` + 包内相对路径）：`list_skills`、`read_skill_file`、`run_skill_script`（围栏与脚本清单约束与产品内同源）。

**不提供**：`chat*`、流水线运行、版本历史、内置代理/插件、`read_file`/`write_file`/`list_files`。

缺 `novelId` → `NOVEL_REQUIRED`；不存在 → `NOVEL_NOT_FOUND`；两者都返回可选小说列表与建议工具。创建/导入返回 `novelId` 与 `context`，外部软件在对话上下文里保存；切换用 `resolve_novel`。服务端不保存“当前小说”，避免多客户端串书。

## 3. 格式规范

`get_format_spec` 返回：JSON Schema 风格 `schema`、`example`、目标目录（相对/绝对）、文件名规则、约束、`validate_file` 调用方式，以及可直接使用的 `prompt` 文本。支持：

`mindmap` / `timeline` / `character-card` / `character-graph` / `chapter-body` / `chapter-outline` / `main-outline` / `volume-outline`。

schema 是提示用描述；运行时硬校验仍由现有解析器承担：

- `shared/mindmap-format.ts`、`shared/timeline-format.ts`；
- `shared/character-graph-format.ts`、`shared/character-card-format.ts`；
- 正文：`shared/body-format.ts` + `shared/pipeline/body-inspect.ts` + `shared/word-count.ts`。

正文格式硬约束：第 1 行章节标题、第 2 行全文唯一空行、第 3 行起每段两个全角空格缩进，段落之间不得出现任何空白行；LF、末尾一个换行。`check_body_text` 返回的 `format.expectedContent` 就是装配器产物，`validate_file` 与之逐字对账，外部软件写盘后必须复核。

产物冲突裁决（同时写入 `instructions.md` 与各相关 prompt；内置模型另由宿主系统提示段 `inkmind:writing-policy` 无条件注入，存量工作空间也生效）：只有同一事实的明确对立才算冲突，一方有、另一方未涉及不算；默认优先级 **世界观设定 > 角色设定 > 总纲 > 卷纲 > 章纲 > 正文/伏笔**，低优先级修改以符合高优先级；同类型靠前者优先（章纲/正文按章号，卷纲按卷序，其它多文件按文件名自然序，单文件内条目按出现顺序）。导入搬运不改写原稿正文（保真例外），设计层归纳以原稿正文为准；导入完成后的新生成内容按本表。

关系图 `.rel` 只存储景与排除；节点/边来自同目录（含子目录）角色卡 `.md` 的 front matter。角色卡 `relations: [{ to, stages: [{ since, until, type }] }]`，对称类型双写两端、有向类型单写；类型与对称性来自 `constants.characterGraph.relationTypes`。

## 4. 提示词

`defaults/external-mcp/instructions.md` 由 `initialize.instructions` 下发；`defaults/external-mcp/prompts/*.md` 同时供 MCP Prompts 与 `get_workflow` 使用（同一渲染器，不复制文案）。提示词零变量：流程文本静态、不接受参数，小说 ID、路径、写作参数与 AGENTS.md 全文一律由外部软件调用对应工具读取（`resolve_novel` / `get_novel_layout` / `get_instructions`；写作区间见 `get_novel_layout` / `plan_chapter` / `count_words` / `validate_file` 回执，不存在独立的 `get_writing_params` 工具）。

覆盖：选择/切换小说、工作空间指南、建书、导入、大纲、伏笔、创意、世界观、角色、角色卡、关系图、思维导图、时间轴、正文、网文风格、黄金三章、去 AI 味、一致性巡查、参考拆解、资料研究、联网研究、封面、发版资料、格式总览。

## 5. 导入与版本

- 外部软件直接写盘：不记录版本历史。
- 外部模式导入：`import_place` 通过 `writeAgentFile` 的 `skipVersion` 落盘，**也不写版本历史**；正文仍过装配/完整性闸门。
- 原稿、文本投影、`清单.json`、`章节候选.json`、`搬运校验.json` 永久保留在 `资料库/导入原稿/`，`import_finish` 不清理。
- `import_finish(done)` 仍核对搬运校验台账；有失败/拒收/空洞/零章拒绝收口。

## 6. 单一真源与技术债

- 工具形状：`workspace-tools/capability-types.ts`；
- 公共注册层：`mcp-server/schema.ts`；
- 建书/列书：`workspace-tools/basic-ops.ts`（内部能力清单与外部模式共用）；
- 导入编排：`agent/import-ops.ts`（内置全局助手与外部模式共用）；
- 格式规范：`mcp-server/external/format-specs.ts`（示例在单测中喂给现有解析器）；
- 回执文本：`workspace-tools/result-text.ts`。
