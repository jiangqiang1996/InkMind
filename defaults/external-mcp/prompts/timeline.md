# 时间轴创建/编辑

1. 先确认小说、取得 novelId，再调 `get_format_spec({ kind: "timeline", novelId: novelId, purpose: 用途, name: 用户给出的名称 })`。
   - 全书时间线用 `"outline"`；卷内用 `"volume"`；世界观历史用 `"worldview"`；资料用 `"research"`。
2. 按返回的 `schema` / `example` / `rules` 生成 JSON。
3. 用你自己的文件工具写到 `target.dirAbs` + `target.exampleFileName`。
4. 调 `validate_file`，路径用你自己刚写入的绝对路径；有错误就修正再校验。

硬规则：

- 纯 JSON：`version`、`axis`、可选 `marks`、`items`；不要注释或代码块包 JSON。
- `axis` 只是默认视图提示，不约束条目形状。
- `chapter` / `endChapter` 是 1 起的全局章号；`from` / `to` 引用 `marks` 的 id；没有 `date` 字段。
- 两族锚点可以同时存在（倒叙/跨纪年）。
- 墨灵会按章节视图/编年视图渲染；写得合法才能可视化看到。
- 外部写入不记版本历史。

名称与用途以对话内容为准；没有给出时先询问用户。
