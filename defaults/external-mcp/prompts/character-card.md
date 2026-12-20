# 角色卡格式

先确认小说并取得 novelId，然后调用：

```text
get_format_spec({ kind: "character-card", novelId: novelId, purpose: "character" })
```

按返回的 `frontMatterSchema`、`example`、`rules` 与目标目录创建/编辑 `.md`。

## 硬结构

```markdown
---
id: lin-zhou
name: 林舟
gender: 男
aliases: [小舟]
role: 主角
faction: 青云宗
tags: [剑修]
relations:
  - to: su-wan
    stages:
      - since: 3
        type: 师徒
---

正文自由 Markdown，但每张角色卡必须写明年龄与性别，声线部分必须写明男声/女声、儿童/青少年/青年/中年/老年、极低音/低音/中音/高音/极高音及具体音质、语速、口音与情绪变化。
```

- `relations[].to` 是目标角色卡的 `id`；`type` 属于 `stages` 的每个分段。
- `since` / `until` 是 1 起的章号整数，可省。
- 对称类型双写两端；有向类型只写 from 侧；允许的类型与对称性见 `get_format_spec` 的 `relationTypes`。
- `id` 建议显式写；省略时按文件名 stem 推定。
- 一个角色一个文件；不要写 `.rel` 的节点/边。
- 角色卡与正文明确对立时以角色卡为准（角色设定 > 正文），报告并建议修正正文；与世界观冲突时以世界观为准。

写完调用 `validate_file`，路径用你自己刚写入的绝对路径；有错误就修正。文件由你自己的工具写，外部写入不记版本历史。

用户要求以对话内容为准；没有给出明确要求时先询问用户。
