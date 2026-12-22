# 创建剧本

1. 从对话中取用户给出的剧本名与作者名（没有就先问），调用 `create_screenplay({ name, author })`。不需要内置模型，只建剧本项目标准目录与登记记录。
2. 如果用户要求把工作空间里已有的指定小说转换为剧本 / 基于已有小说创作剧本：先从 `list_novels` 找到那本小说的 `novelId`（`kind` 为 `novel`），再调用 `create_screenplay({ name, author, sourceNovelId })`。系统会新建独立的剧本项目，并把来源小说的设计、总纲、卷纲、章纲、正文、伏笔复制到新项目的 `资料库/来源参考/` 作为只读参考；**绝不修改原小说**。
3. 如果是基于已有剧本创建小说，同理调用 `create_novel({ name, author, kind: "novel", sourceNovelId })`（来源为剧本项目 ID）：新建小说项目并把来源剧本的设计（剧本设定/角色设计/视觉资产）、总纲、集纲、正文、伏笔复制到 `资料库/来源参考/`，不修改原剧本。
4. 回执会给出 `novelId`、`kind`、`novelPath`、`projectInstructionsPath`、`globalInstructionsPath` 与 `context`。把 `novelId` 记在当前对话上下文；后续所有作品级工具都必须带它。
5. 调用 `get_novel_layout({ novelId: novelId })`，并用 `get_instructions` 读该项目的 `AGENTS.md`，按项目指令继续。

后续流程见对应流程提示词：剧本设定与角色表 `inkmind_build_screenplay_setting`，角色设计 `inkmind_build_screenplay_characters`，总纲/集纲 `inkmind_build_screenplay_outline`，逐场写剧本 `inkmind_write_script`，校验 `inkmind_check_screenplay`，小说改编剧本 `inkmind_adapt_screenplay`，剧本小说化 `inkmind_novelize_screenplay`（也可直接使用 MCP Prompts）。剧本项目目录与小说同构（顶层为 设计/ 总纲/ 集纲/ 剧本/ 伏笔/ 资料库/），详细目录、设定真源与格式契约以项目 AGENTS.md 与 `get_novel_layout` 回执为准：单集总时长区间是唯一硬约束，单场时长仅自动估算展示，字数与场数只统计；角色设计只写对剧本有用的内容（通用年龄阶段、可选性格、显著外貌按需，不写造型清单或强制完整声线），视觉资产由独立代理在剧本完成后提取；全剧首次出场角色写 `造型：` 时须自包含可拍外形与可听音色，后续集不重复前集已声明且未变化的造型/声线、变化只写变化项；台词与全部语言通俗易懂、口语自然，用词、称谓与语气符合剧本设定的时代语境与角色身份，不堆生僻词与解释腔。

来源作品只读：禁止直接修改原小说或原剧本；所有改编产物只写入新建项目的目录。
