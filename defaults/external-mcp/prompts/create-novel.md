# 创建小说

1. 从对话中取用户给出的书名与作者名（没有就先问），调用 `create_novel({ name, author })`。不需要内置模型，只建标准目录与登记记录。
2. 回执会给出 `novelId`、`novelPath`、`projectInstructionsPath`、`globalInstructionsPath` 与 `context`。
3. 把 `novelId` 记在当前对话上下文；后续所有小说级工具都必须带它。
4. 调用 `get_novel_layout({ novelId: novelId })`，并用 `get_instructions` 读该书的 `AGENTS.md`。
5. 根据用户下一步要求进入对应流程：写章、写大纲、世界观、角色、导入等。

**不要**在 `import_novel` 之后再次 `create_novel`：导入第一步已经建好书。

书名、作者名与其它要求都以对话内容为准；没有给出时先询问用户。
