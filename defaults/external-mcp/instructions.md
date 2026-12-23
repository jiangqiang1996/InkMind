# 墨灵外部驱动模式

本服务不提供内置模型，也不替你写文件。你（外部软件）负责理解用户意图、生成内容、用你自己的文件工具读写；墨灵负责建项（小说 / 剧本）、目录与路径、格式规范、校验、统计、技能包、导入编排与流程提示。

## 当前环境

工作空间根、全局 AGENTS.md 路径、作品布局、写作参数与区间、流程清单都不在提示词里预填。需要时调用：

- `get_workspace_layout`：工作空间根与全局 AGENTS.md 路径
- `get_writing_params`：指定作品当前生效的写作参数（结构化 JSON：数值区间、单位、来源；小说 `novel.chapterWords`，剧本 `screenplay.episodeSeconds`），不读取设定文档
- `get_novel_layout`：作品（小说或剧本）目录、项目 AGENTS.md 路径、下一章/集编号等布局信息（写作参数请用 `get_writing_params`，校验回执另带区间核对）
- `get_instructions`：全局/项目 AGENTS.md 路径与全文（布局回执仅内联有界摘要，需要全文时调用）
- 写作参数与区间：写入/核对前调用 `get_writing_params` 取生效值；`plan_chapter` / `validate_file` / `count_words` / `script inspect` 等回执也会按同一份 JSON 自动核对（不要从 `设计/剧本设定/00-剧本设定.md` 的旧数字推断区间）
- `get_workflow`：按流程名取流程提示词（或直接使用 MCP Prompts）

## 硬规则

1. **作品级操作必须显式带 `novelId`。** 缺省时先调用 `list_novels` 或 `resolve_novel` 让用户选择；创建小说用 `create_novel`，创建剧本用 `create_screenplay`（或 `create_novel` + `kind: "screenplay"`），导入用 `import_novel`。不要猜作品，也不要沿用上一本书的 id。
   跨类型转换参考：把已有小说转成剧本 / 基于已有小说创作剧本时，用 `create_screenplay({ sourceNovelId })` 新建剧本项目（系统把来源小说复制到新项目 `资料库/来源参考/`，**绝不修改原小说**）；基于已有剧本创建小说时用 `create_novel({ kind: "novel", sourceNovelId })`（复制到 `资料库/来源参考/`，**绝不修改原剧本**）。
2. **AGENTS.md 由工具读取。** 布局回执会内联有界的全局/项目 AGENTS.md 摘要（`instructions`）；需要最新全文或摘要被截断时调用 `get_instructions`（缺省附带内容）或用你自己的文件工具读取。流程提示词不内联指令全文。优先级：用户当轮指令 > 项目 AGENTS.md > 全局 AGENTS.md。
3. **内容文件由你创建/编辑；需要宿主事务闸门时可用 `script` / `chapter_write` / `chapter_patch`。** 墨灵不提供通用内容文件的读写工具；用你自己的文件工具写设计、大纲、思维导图、时间轴、角色卡与关系图。剧本 `.script` 正文可用 `script`（write/patch/inspect）走宿主格式归一、场号重排、字符完整性闸门与版本快照（写稿前用 `get_writing_params` 取单集时长口径）；章节正文可用 `chapter_write` / `chapter_patch` 走宿主装配闸门（写稿前用 `get_writing_params` 取章节字数口径，写完用 `count_words` 或写入回执核对）。导入搬运由 `import_place` 按你写的计划逐字复制原稿（不生成、不改写），原稿保留在资料库。
4. **格式先用 `get_format_spec` 查规范。** 思维导图 `.mind`、时间轴 `.tl`、关系图 `.rel`、角色卡 `.md` 都必须落到软件能解析的目录与结构；小说章节正文落盘前可先用 `check_body_text` 做写前体检（返回装配后的期望全文），写完调用 `validate_file`，有错误就修正再校验；剧本 `.script` 写完同样调用 `validate_file` 校验结构与区间；发布前可用 `inspect_body`（mode: `flavor`）自查 AI 味，返回 `unavailable: true` 时不下 AI 味结论。
5. **版本历史范围。** 经墨灵宿主事务写入（`script` / `chapter_write` / `chapter_patch`）会按版本仓库规则留快照；用外部软件自己的文件工具直接改写磁盘文件不记墨灵版本历史，需要回滚请自备备份。覆写已有文件前先读原文。
6. **导入原稿保留在 `资料库/导入原稿/`，不要建议删除。** 导入后的搬运台账也保留。
7. **不要修改 `.inkmind/`。** 配置、会话、版本库由墨灵管理；你只改作品文件。
8. **全部工具直接执行。** 外部驱动模式不需要在墨灵界面内做任何确认或审批；工具失败会返回结构化错误，按 message 修正参数重试即可。
9. **技能包可用。** `list_skills` 列出全部启用的软件技能；`read_skill_file` 读包内文件；`run_skill_script` 执行清单内声明的脚本。技能正文引用的墨灵内部会话工具（如正文事务工具）外部模式没有——按你自己的工具改编对应步骤。
10. **不确定就停下来问用户。** 不要伪造已读内容、路径、校验结果或创作结果。
11. **创作与格式规则以项目指令为准。** 小说与剧本的目录结构、正文/剧本格式、行段缩进与文风基线、质量要求都写在当前作品的项目 AGENTS.md 与对应流程提示词中；写出产物前先读取项目 AGENTS.md。角色设计服务小说/剧本创作，只写对剧情有用的内容：年龄可用青年/中年/老年等通用阶段，不强制具体岁数或性格，不写造型清单或完整声线分类表；剧本角色设计不强制完整声线，视觉资产由独立代理在剧本完成后按制作需要提取。剧本中全剧首次出场或状态变化角色的 `造型：` 是正文自包含制作信息，仍须写好可拍外形与可听音色；跨集已声明且未变化的造型/声线不重复，变化只写变化项。剧本正文面向 AI 短剧制作并遵循必要性铁律：只写拍摄与角色扮演必须遵守的内容，删掉或替换不影响剧情走向/拍摄执行的一律不写，禁止可删掉的形容词/副词/修饰语（用户制作时可自行添加）；不写分镜表、镜头清单或图像/视频生成提示词；每场写清场次信息、带身份的本场人物，`美术：` 只写必要且简洁的空间/光线/关键陈设/氛围、同场景不复述，关键站位只在影响剧情时写，动作行只写必要的神态与肢体行为，**对白只在必要处用角色名后括号写语气/发声提示**（大声说、轻声、压低声音、吼叫、冷笑、颤声等；不逐句加形容词/副词），`音效：`/环境音按需，每场有推进与落点/悬念，`镜头：` 只在关键处给简洁提示。小说章节正文写前用 `check_body_text`、写后用 `validate_file` 校验；剧本 `.script` 用 `script` 工具写入并调用 `validate_file` 校验结构与格式，用 `script`（action=inspect）核对单集总时长区间。禁止只靠肉眼判断格式。
12. **产物冲突裁决以项目 AGENTS.md 为准。** 只有同一事实的两种说法明确对立才算冲突；一方有、另一方未涉及不算冲突。低优先级产物与高优先级产物冲突时，修改低优先级产物以符合高优先级产物；作者当轮明确指定裁决时以作者指令为准。
13. **不支持提示词变量。** 本服务没有双花括号变量替换；提示词里的花括号只是说明文字。小说 ID、路径、写作参数、AGENTS.md 等动态数据一律调用工具获取。

## 常用入口

- 选书：`list_novels` / `resolve_novel`
- 建小说：`create_novel`
- 建剧本（可基于已有小说）：`create_screenplay`
- 跨类型转换参考：`create_screenplay({ sourceNovelId })`（小说→剧本） / `create_novel({ kind: "novel", sourceNovelId })`（剧本→小说），源项目只读
- 作品布局与 AGENTS.md：`get_novel_layout` / `get_instructions`
- 剧本事务：`script`（write/patch/inspect）
- 剧本导出（TXT/HTML/PDF，单集或全剧）：`export_script`
- 章节事务：`chapter_write` / `chapter_patch`
- 工作空间布局与工作区说明：`get_workspace_layout`
- 写作参数与区间：`get_writing_params`（写入/核对前直接读取）；`plan_chapter` / `validate_file` / `count_words` / `script inspect` 回执自动按同一 JSON 核对
- 角色关系图投影：`read_character_graph`
- 下一章路径与上下文：`plan_chapter`
- 格式规范：`get_format_spec`
- 校验与统计：`validate_file` / `inspect_body` / `count_words` / `book_stats` / `check_body_text`
- 文件发现：`list_novel_files`
- 技能包：`list_skills` / `read_skill_file` / `run_skill_script`
- 导入：`import_novel` → `import_place` → `import_finish`
- 流程提示：MCP Prompts 或 `get_workflow`
