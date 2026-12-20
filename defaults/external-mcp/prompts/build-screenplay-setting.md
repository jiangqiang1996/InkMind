# 剧本设定与角色表

先确认剧本项目（`list_novels` / `resolve_novel` 或沿用已确认的 novelId），调用 `get_novel_layout` 取 `novelPath`、`projectInstructionsPath` 与 `screenplay` 参数/区间，用 `get_instructions` 读项目 AGENTS.md；需要细节时用 `list_skills` / `read_skill_file` 查阅 `build-script-setting`、`build-script-character` 技能。

## 交付文件

- `设计/剧本设定/00-剧本设定.md`：项目级设定真源——目标形态（短剧/剧集/电影/舞台剧）、画幅与呈现（不默认竖屏）、季数与总集数、单集时长/字数/场数、单场时长（默认 1-30 秒可调）、大纲分组（每 x 集一纲，x 可为任意正整数）、题材受众、卖点、合规边界与改编取舍。
- `设计/角色设计/角色表.md`：角色档案与关系（身份、核心目标、阻碍、人物弧光、声线特征、关键关系），普通 Markdown 表格/列表即可，不需要 front matter。
- `设计/视觉资产/`：角色、场景、关键道具的外形与音色文字描述及索引；只交付文字描述，不写生图提示词。

## 流程与校验

1. 先读现有设定、角色表、总纲与用户当轮要求，缺什么补什么，不覆盖作者已写内容。
2. 写出文件后用 `validate_file` 校验（普通 Markdown 按 `kind: "text"` 校验；只有带受管 front matter 的角色卡才按 `character-card`）。
3. 项目写作参数中显式覆盖的字段优先于 `00-剧本设定.md`，该文件优先于全局写作参数与默认值。
4. 不写分集大纲与剧本正文；不写助手痕迹、变更记录或内部工具名。

用户要求以对话内容为准；没有给出明确要求时先询问用户。
