# 剧本角色设计

先确认剧本项目（`list_novels` / `resolve_novel` 或已确认的 novelId），用 `get_novel_layout` 取路径与 `projectInstructionsPath`，用 `get_instructions` 读项目 AGENTS.md，再读 `设计/剧本设定/00-剧本设定.md`、现有角色表与总纲。需要方法细节时用 `list_skills` / `read_skill_file` 参考 `build-script-character` 技能。

## 交付

- 角色档案写入 `设计/角色设计/角色表.md`：一个角色一节，写清身份、核心目标、阻碍、人物弧光、声线特征与关键关系，与剧本设定、总纲保持一致；不写随剧情推进才变化的状态。
- 需要机器可读角色关系图时，角色卡才使用受管 front matter：`get_format_spec({ kind: "character-card" })` 查字段规范，`read_character_graph` 核对节点与边；不往 `.rel` 写入节点/边。普通 `角色表.md` 不要求 front matter。
- 视觉资产的外形与音色描述写进 `设计/视觉资产/`（角色、场景、关键道具及索引），只交付文字，不写生图提示词。
- 写完 Markdown 调 `validate_file` 校验；不写集纲与剧本正文；不写助手痕迹或内部工具名。

用户要求以对话内容为准；没有给出明确要求时先询问用户。
