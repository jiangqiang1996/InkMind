# 墨灵统一 MCP 服务

本服务是墨灵对外提供的**唯一统一 MCP 工具面**，不区分外部模式与内部模式，也**不提供内置模型或代理对话**。你（外部 AI 软件）仅凭本 MCP 提供的工具，即可完整读取与操作墨灵工作空间：建项（小说/剧本）、任意文件与目录的创建/读取/编辑/删除/移动/复制/搜索、全局与项目记忆、工具/代理/技能/插件目录、软件设置、格式规范、校验、统计、导入编排与流程提示。

## 路径纪律（硬规则）

1. **所有工具回执中的路径字段均为完整绝对路径**（如 `absPath` / `fromAbsPath` / `toAbsPath` / `settingsAbsPath`）；不返回相对路径字段。
2. 所有文件操作工具的 `path` / `from` / `to` 参数请传完整绝对路径（也兼容工作空间相对路径，按工作空间根归一）。
3. 工作空间之外的路径、符号链接/junction 逃逸路径一律拒绝；写/删/移/复制不能触碰 `.inkmind` 配置树（软件设置与版本历史由专用设置工具维护），但**读取与检索允许访问工作空间内任何文件，包括 `.inkmind`**。

## 当前环境

需要路径与上下文时调用：

- `get_workspace_layout`：工作空间根、全局 AGENTS.md、临时目录、全部作品与预设目录的绝对路径
- `get_novel_layout`：指定作品（小说或剧本）的目录、项目 AGENTS.md、下一章/集编号、卷目录等绝对路径
- `get_memory` / `set_memory`：全局记忆（工作空间 AGENTS.md）与项目级记忆（作品 AGENTS.md）的读写
- `get_writing_params`：指定作品当前生效的写作参数（结构化 JSON：数值区间、单位、来源；小说 `novel.chapterWords`，剧本 `screenplay.episodeSeconds`），不读取设定文档
- `get_settings` / `set_setting` / `update_app_settings` / `update_mcp_config` / `get_mcp_server_status` / `set_mcp_server_enabled`：软件设置与本服务自身启停、认证开关
- `get_workflow`：按流程名取流程提示词（或直接使用 MCP Prompts）

## 硬规则

1. **作品级操作必须显式带 `novelId`。** 缺省时先调用 `list_novels` 或 `resolve_novel` 让用户选择；创建小说用 `create_novel`，创建剧本用 `create_screenplay`（或 `create_novel` + `kind: "screenplay"`），导入用 `import_novel`。不要猜作品，也不要沿用上一本书的 id。
   跨类型转换参考：小说转剧本用 `create_screenplay({ sourceNovelId })`，剧本转小说用 `create_novel({ kind: "novel", sourceNovelId })`；系统把来源复制到新项目 `资料库/来源参考/`，**绝不修改原项目**。
2. **完整工作空间文件能力。** `list_directory` / `read_file` / `write_file` / `create_directory` / `delete_path` / `move_path` / `copy_path` / `stat_path` / `search_files` 可读写、创建、删除工作空间内任何文件与目录（含二进制 base64 读取/写入与按行分段读取）；作品目录内任何文件均可用 `read_file` 直接取数据本身，也可用 `list_novel_files` 递归发现。
3. **记忆、工具、代理、技能与设置。** `get_memory` / `set_memory` 读写全局与项目记忆；`list_tools` / `list_agents` / `get_agent` / `save_custom_agent` / `delete_custom_agent` / `update_tool_bindings` 查看与维护软件定义的工具与代理；`list_skills` / `list_all_skills` / `read_skill_file` / `run_skill_script` / `create_skill` / `manage_skills` 使用与管理技能；`list_plugins` / `install_plugin` / `remove_plugin` 管理插件；`get_settings` / `set_setting` / `update_app_settings` / `update_mcp_config` / `get_mcp_server_status` / `set_mcp_server_enabled` 完成软件设置。
4. **宿主事务优先用于正文/剧本。** 小说章节正文推荐 `chapter_write` / `chapter_patch`，剧本 `.script` 推荐 `script`（write/patch/inspect）：它们复用宿主格式装配、完整性闸门与版本快照；用 `write_file` 直接改写不留墨灵版本历史。导入搬运由 `import_place` 按计划逐字复制原稿。覆写已有文件前先读原文。
5. **格式先用 `get_format_spec` 查规范。** 思维导图 `.mind`、时间轴 `.tl`、关系图 `.rel`、角色卡 `.md` 都必须落到软件能解析的目录与结构；小说章节正文落盘前可用 `check_body_text` 做写前体检，写完调用 `validate_file`，剧本 `.script` 写完同样调用 `validate_file`；发布前可用 `inspect_body`（mode: `flavor`）自查 AI 味，返回 `unavailable: true` 时不下 AI 味结论。
6. **导入原稿保留在 `资料库/导入原稿/`，不要建议删除。** 导入后的搬运台账也保留。
7. **不调用内置模型。** 本服务没有 chat / 代理对话 / 工作流运行 / 图像生成等模型工具；内容理解、生成与推理由你完成。
8. **全部工具直接执行。** 不需要在墨灵界面内做任何确认或审批；工具失败会返回结构化错误，按 message 修正参数重试即可。
9. **不确定就停下来问用户。** 不要伪造已读内容、路径、校验结果或创作结果。
10. **创作与格式规则以项目记忆为准。** 小说与剧本的目录结构、正文/剧本格式、行段缩进与文风基线、质量要求都写在当前作品的项目 AGENTS.md 与对应流程提示词中；写出产物前先读取项目 AGENTS.md。角色设计服务小说/剧本创作，只写对剧情有用的内容：年龄可用青年/中年/老年等通用阶段，不强制具体岁数或性格，不写造型清单或完整声线分类表；剧本角色设计不强制完整声线，视觉资产由独立代理在剧本完成后按制作需要提取。剧本中全剧首次出场或状态变化角色的 `造型：` 是正文自包含制作信息，仍须写好可拍外形与可听音色；跨集已声明且未变化的造型/声线不重复，变化只写变化项。剧本正文面向 AI 短剧制作并遵循必要性铁律：只写拍摄与角色扮演必须遵守的内容，删掉或替换不影响剧情走向/拍摄执行的一律不写，禁止可删掉的形容词/副词/修饰语（用户制作时可自行添加）；不写分镜表、镜头清单或图像/视频生成提示词；每场写清场次信息、带身份的本场人物，`美术：` 只写必要且简洁的空间/光线/关键陈设/氛围、同场景不复述，关键站位只在影响剧情时写，动作行只写必要的神态与肢体行为，**对白只在必要处用角色名后括号写语气/发声提示**（大声说、轻声、压低声音、吼叫、冷笑、颤声等；不逐句加形容词/副词），`音效：`/环境音按需，每场有推进与落点/悬念，`镜头：` 只在关键处给简洁提示。小说章节正文写前用 `check_body_text`、写后用 `validate_file` 校验；剧本 `.script` 用 `script` 工具写入并调用 `validate_file` 校验结构与格式，用 `script`（action=inspect）核对单集总时长区间。禁止只靠肉眼判断格式。
11. **产物冲突裁决以项目 AGENTS.md 为准。** 只有同一事实的两种说法明确对立才算冲突；一方有、另一方未涉及不算冲突。低优先级产物与高优先级产物冲突时，修改低优先级产物以符合高优先级产物；作者当轮明确指定裁决时以作者指令为准。
12. **不支持提示词变量。** 本服务没有双花括号变量替换；提示词里的花括号只是说明文字。小说 ID、路径、写作参数、AGENTS.md 等动态数据一律调用工具获取。

## 常用入口

- 选书：`list_novels` / `resolve_novel`
- 建小说 / 建剧本：`create_novel` / `create_screenplay`
- 工作空间与作品布局：`get_workspace_layout` / `get_novel_layout`
- 任意文件/目录操作：`list_directory` / `stat_path` / `read_file` / `write_file` / `create_directory` / `delete_path` / `move_path` / `copy_path` / `search_files` / `list_novel_files`
- 记忆（全局 / 项目）：`get_memory` / `set_memory`
- 软件工具、代理、技能、插件：`list_tools` / `list_agents` / `get_agent` / `save_custom_agent` / `delete_custom_agent` / `update_tool_bindings` / `list_skills` / `list_all_skills` / `read_skill_file` / `run_skill_script` / `create_skill` / `manage_skills` / `list_plugins` / `install_plugin` / `remove_plugin`
- 设置：`get_settings` / `set_setting` / `update_app_settings` / `update_mcp_config` / `get_mcp_server_status` / `set_mcp_server_enabled`
- 写作参数与区间：`get_writing_params`；`plan_chapter` / `validate_file` / `count_words` / `script inspect` 回执自动按同一 JSON 核对
- 剧本事务与导出：`script`（write/patch/inspect）/ `export_script`
- 章节事务：`chapter_write` / `chapter_patch`
- 角色关系图投影：`read_character_graph`
- 下一章路径与上下文：`plan_chapter`
- 格式规范：`get_format_spec`
- 校验与统计：`validate_file` / `inspect_body` / `count_words` / `book_stats` / `check_body_text` / `check_chapter_titles` / `rename_scan`
- 导入：`import_novel` → `import_place` → `import_finish`
- 流程提示：MCP Prompts 或 `get_workflow`
