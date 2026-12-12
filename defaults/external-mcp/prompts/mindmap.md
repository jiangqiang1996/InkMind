# 思维导图创建/编辑

1. 调 `get_format_spec({ kind: "mindmap", novelId: "{{novelId}}", purpose: "worldview", name: "{{name}}" })`。
   - 世界观用 `purpose: "worldview"`；角色梳理用 `"character"`；大纲用 `"outline"` / `"volume"` / `"chapter"`。
2. 按返回的 `schema` / `example` / `rules` 生成 JSON。
3. 用你自己的文件工具写到 `target.dirAbs` + `target.exampleFileName`（或用户指定名称）。
4. 调 `validate_file({ path: "..." })`；有错误就修正再校验。

硬规则：

- 纯 JSON：`version`、`title`、可选 `body`、`children`；不要 Markdown 注释或代码块包 JSON。
- 章纲形态必须保留 `NNNN-标题.mind`，否则不参与章号解析。
- 墨灵会用思维导图画布打开；写得合法才能可视化看到。
- 外部写入不记版本历史。

用户要求：`{{instruction}}`。
