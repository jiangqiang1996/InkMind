# 角色关系图

关系图的**节点与边都来自角色卡 front matter**，`.rel` 只是引用文件（取景 + 排除清单），不存节点/边。

## 流程

1. 调 `read_character_graph({ novelId: novelId })` 看现有图、损坏/悬空引用。
2. 如果还没有 `.rel`，调 `get_format_spec({ kind: "character-graph", novelId: novelId })`，在 `get_novel_layout` 返回的 `novelPath` 下的 `设计/角色设计/` 创建一个最小文件：
   ```json
   { "version": 1, "exclude": [] }
   ```
3. 改关系时只改角色卡 `.md` 的 `relations`：
   - `to` 指向目标卡 id；
   - `stages: [{ since, until, type }]`，`type` 在分段里；
   - 对称类型双写两端，有向类型只写 from 侧；
   - 类型与对称性见 `get_format_spec({ kind: "character-card" })` 的 `relationTypes`。
4. 每张卡写完调 `validate_file`；全部写完再调 `read_character_graph` 核对节点/边。
5. `.rel` 里**不要**写 `nodes` / `edges` / `relations`；只想排除某文档时写 `exclude`（相对 `.rel` 目录）。

## 位置

- `.rel` 与角色卡必须同目录（`设计/角色设计/` 或其子目录）；否则图看不到卡。
- 关系图是派生视图：改 `.rel` 不会改变关系。

用户指定的 `.rel` 路径与当轮要求都以对话内容为准；没有给出时先询问用户。
