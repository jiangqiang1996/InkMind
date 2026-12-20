# 小说改编剧本

适用：基于已有小说（`create_screenplay({ sourceNovelId })` 新建的剧本项目，或用户提供的小说材料）创作剧本；来源参考位于 `资料库/来源参考/`，只读，不回写源项目。

1. 确认剧本项目（`list_novels` / `resolve_novel` 或已确认的 novelId），用 `get_novel_layout` 取路径与写作参数，用 `get_instructions` 读项目 AGENTS.md；读 `设计/剧本设定/00-剧本设定.md`、`设计/角色设计/角色表.md` 与 `资料库/来源参考/` 中的来源小说材料。需要完整改编方法时用 `list_skills` / `read_skill_file` 参考 `adapt-to-script` 技能。
2. 改编决策：确定形态与画幅（不默认竖屏）、季数/总集数、单集时长/字数/场数（仅限制每集时长，不限制单场时长）、故事主线提取、角色合并/删减/新增；取舍写进剧本设定与角色表，不修改来源参考。
3. 大纲：先写一季 `总纲/`，再按每 x 集滚动批次写 `集纲/NNNN-标题.md`（高度精简）。
4. 分场与剧本：只在当前已出集纲范围内逐集逐场写 `剧本/NNNN-标题.script`；首场/整集用 `script`（action=write），追加场次用 `script`（action=patch）；制作级正文自包含（美术/镜头/造型/道具/音效/音乐/特效），不写外部指代。
5. 核对：用 `validate_file` 校验结构与区间，用 `count_words` 核对字数/时长，用 `inspect_body`（mode=flavor）做 AI 味自查（`unavailable: true` 时不作结论）；对照来源核对关键事实，允许为剧作节奏合并与改写，不照搬原文。

用户要求以对话内容为准；没有给出明确要求时先询问用户。
