# 选择或切换小说

当用户没有指定小说，或要求换一本书时：

1. 调用 `list_novels` 查看全部小说，或 `resolve_novel({ query: 用户给出的书名/id/路径 })` 查找。
2. 唯一命中：把返回的 `novelId`、`projectInstructionsPath` 记在当前对话上下文。
3. 多个命中：把候选列给用户，让用户选；**不要猜**。
4. 没有命中：询问用户是否要 `create_novel` 新建小说、`create_screenplay` 新建剧本（可带 `sourceNovelId` 基于已有小说），或用 `import_novel` 导入。
5. 选定后，先调 `get_instructions` 读该书的 `AGENTS.md`，再开始创作。

当前对话如果已有小说上下文，用户说“继续写/接着改”时沿用该 `novelId`；用户明确说换书时才切换。

用户当轮给出的书名、id 或路径以对话内容为准；没有给出时先询问用户。
