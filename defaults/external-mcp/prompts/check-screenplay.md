# 剧本校验与体检

先确认剧本项目（`list_novels` / `resolve_novel` 或已确认的 novelId），用 `get_novel_layout` 取路径与 `screenplay` 区间，用 `get_instructions` 读项目 AGENTS.md；需要完整校验或手术方法时用 `list_skills` / `read_skill_file` 参考 `script-check` 与 `script-doctor` 技能。

## 校验步骤

1. `script`（action=inspect，paths 指向 `剧本/NNNN-标题.script`）：复核场数、字数、预计时长与格式问题（单场预计时长只作节奏参考，不设单场时长限制）。
2. `validate_file`：校验 `.script` 结构与写作参数区间；`count_words`：核对单集字数/时长/自动区间；`inspect_body`（mode=flavor）：AI 味自查，`unavailable: true` 时不作结论。
3. 需要角色/关系一致性时读角色表并调 `read_character_graph`，同时检查角色设定是否写明年龄、性别，音色是否写明男声/女声、儿童/青少年/青年/中年/老年、极低音/低音/中音/高音/极高音及音质、语速、口音、情绪变化；剧本本集首次出场角色的 `造型：` 应写清年龄、性别与完整声线。
4. 逐项报告实际值与生效区间；不合格项指出具体场次与行号，并给出可执行修改意见（单集时长超限时指出主要超限场次并给出删减或压缩方案，不以单场时长超限为由要求拆场）。

## 修复

默认只读校验，不直接改写剧本；仅在用户明确要求修复时，用 `script`（action=patch 按行修补；整集重写用 action=write）修改并复检。

用户要求以对话内容为准；没有给出明确要求时先询问用户。
