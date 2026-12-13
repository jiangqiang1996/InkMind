# 角色设计

先确认小说并用 `get_novel_layout` 取 `novelPath`、`projectInstructionsPath`，用 `get_instructions` 读 AGENTS.md，再读相关世界观/大纲。

## 文件

- 目录：`novelPath` 下的 `设计/角色设计/`
- 一个角色一篇 `.md`，文件名 `<角色名>.md`。
- front matter 字段与 `relations` 结构先调：

```text
get_format_spec({ kind: "character-card", novelId: novelId, purpose: "character" })
```

## 内容

- 核心人物（主角、主要反派、贯穿主线者）完整设计；次要角色随创作补充。
- 写清不变基线：角色定位、动机、能力与代价、关系、声线、秘密与禁忌底线；随剧情推进才变化的状态不写进角色卡。
- 正文自由 Markdown；不要写助手痕迹、变更记录或内部工具名。
- 关系写在角色卡 front matter 的 `relations`，不要写进 `.rel`。
- 冲突裁决：角色卡与正文明确对立时以角色卡为准，报告并建议修正正文；与世界观冲突时以世界观为准；同类型角色卡之间靠前者优先。

## 校验

- 每张卡写完调 `validate_file`，路径用你自己刚写入的绝对路径。
- 所有相关卡写完后，按角色关系图规范创建/更新 `.rel`（`.rel` 只存取景/排除，节点与边来自卡片），并调 `read_character_graph` 核对节点与边。
- 外部写入不记版本历史。

用户要求以对话内容为准；没有给出明确要求时先询问用户。
