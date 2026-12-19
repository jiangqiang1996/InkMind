# 创建剧本

1. 从对话中取用户给出的剧本名与作者名（没有就先问），调用 `create_screenplay({ name, author })`。不需要内置模型，只建剧本项目标准目录与登记记录。
2. 如果用户要求把工作空间里已有的指定小说转换为剧本 / 基于已有小说创作剧本：先从 `list_novels` 找到那本小说的 `novelId`（`kind` 为 `novel`），再调用 `create_screenplay({ name, author, sourceNovelId })`。系统会新建独立的剧本项目，并把来源小说的设计、总纲、卷纲、章纲、正文、伏笔复制到新项目的 `资料库/来源小说/` 作为只读参考；**绝不修改原小说**。
3. 如果是基于已有剧本创建小说，同理调用 `create_novel({ name, author, kind: "novel", sourceNovelId })`（来源为剧本项目 ID）：新建小说项目并把来源剧本的设定、角色表、连续性台账、大纲、正文、视觉资产复制到 `资料库/来源剧本/`，不修改原剧本。
4. 回执会给出 `novelId`、`kind`、`novelPath`、`projectInstructionsPath`、`globalInstructionsPath` 与 `context`。把 `novelId` 记在当前对话上下文；后续所有作品级工具都必须带它。
5. 调用 `get_novel_layout({ novelId: novelId })`，并用 `get_instructions` 读该项目的 `AGENTS.md`。
6. 剧本正文写入优先用 `script`（`action=write` 首场写入或整集重写 / `action=patch` 按行修补或把末尾空行替换为下一场以逐场追加 / `action=inspect` 体检复核）：默认逐场增量写作，先写〔集〕头与场1落盘，之后每场用 inspect 取当前末场 `endLine`、用 patch 追加一场并复核，不一口气写完整集；定稿后调用 `script({ action: "inspect", novelId, paths: "剧本/正文/0001-标题.script" })` 复核场数、字数、时长与格式问题。

来源作品只读：禁止直接修改原小说或原剧本；所有改编产物只写入新建项目的目录。
