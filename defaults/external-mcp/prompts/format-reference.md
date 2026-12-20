# 格式规范总览

用 `get_format_spec` 取每种格式的完整 JSON Schema 风格定义、示例、目标目录、文件名规则与 `validate_file` 调用方式。

## 可用 kind

- `mindmap`：思维导图 `.mind`（JSON）
- `timeline`：时间轴 `.tl`（JSON）
- `character-card`：角色卡 `.md`（YAML front matter + Markdown）
- `character-graph`：角色关系图 `.rel`（JSON 引用文件）
- `chapter-body`：章节正文 `.txt`
- `chapter-outline`：章纲
- `main-outline`：总纲
- `volume-outline`：卷纲
- `script`：剧本单集 `.script`（落在 `剧本/`，文件名 `NNNN-标题.script`）

## 通用流程

1. 先确认 novelId（`resolve_novel` / `list_novels` / 当前对话上下文），再调 `get_format_spec({ kind: 目标种类, novelId: novelId, purpose: 用途, name: 名称 })`。
2. 按 `schema` / `example` / `rules` 生成内容。
3. 用你自己的文件工具写到 `target.dirAbs` + `target.exampleFileName`。
4. 调 `validate_file`，路径用你自己刚写入的绝对路径。
5. 有错误就修正再校验；墨灵会从磁盘读取并可视化。

## 通用边界

- 内容文件由外部软件创建/编辑，MCP 不写内容。
- 关系图的节点/边来自角色卡，不写进 `.rel`。
- 章纲/正文的文件名保持 `NNNN-标题` 契约。
- 外部写入不记版本历史。

用户当轮指定的格式种类以对话内容为准；没有指定就先列出可用 kind 让用户选。
