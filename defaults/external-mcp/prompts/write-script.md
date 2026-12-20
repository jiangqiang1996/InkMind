# 写剧本

## 1. 准备

先确认剧本项目（`list_novels` / `resolve_novel` 或已记住的 novelId），用 `get_novel_layout` 取 `novelPath`、`projectInstructionsPath` 与 `screenplay` 区间（单集时长/字数/场数、单场时长、大纲分组），用 `get_instructions` 读项目 AGENTS.md。读 `设计/剧本设定/00-剧本设定.md`、`设计/角色设计/角色表.md`、`总纲/`、当前集 `集纲/NNNN-标题.md`、`伏笔/连续性台账.md` 与 `设计/视觉资产/`。需要完整写作方法时用 `list_skills` / `read_skill_file` 参考 `write-script` 技能。

## 2. 逐场增量写入（宿主闸门）

- 集文件路径：`剧本/NNNN-标题.script`（NNNN 为四位集号）。首场或整集写入走 `script`（action=write）；追加场次或按行修补走 `script`（action=patch）——先 inspect 取当前末场 `endLine`，把末尾空行替换为下一场；定稿后再用 `script`（action=inspect）复核场数、字数、时长与格式。
- 格式契约以项目 AGENTS.md 与 `validate_file` 回执为准：单元头 `〔集〕第N集 标题`、场次头 `场N [修饰] 内景/外景 地点 时间`、`人物：`、动作 `> 内容`、对白 `角色（提示）：台词`、转场 `-> 内容` 等；不要自创标记。
- 制作级正文自包含：每场写 `美术：` 与 `镜头：`，本集首次出场角色写 `造型：`，核心道具写 `道具：`，关键声音写 `音效：` / `音乐：`，出现视效写 `特效：`；不写「见视觉资产/角色表/设定」等外部指代，导出后仅凭正文即可拍摄或动漫制作。
- 不覆盖已完成集；作者明确要求整集重写时先读原文，再用 `script`（action=write）整集重写（宿主会记版本快照）。

## 3. 校验与自查

- 用 `validate_file` 校验 `.script` 结构与写作参数区间；用 `count_words` 核对单集字数/时长与单场时长；有错误按回执修正后复检。
- AI 味自查：`inspect_body({ "path": 剧本绝对路径, "mode": "flavor" })`，返回 `unavailable: true` 时不下结论。
- 交稿前逐项核对：每场有目标、阻碍与变化；开头有钩子、结尾留下具体问题；对白可演、动作可拍；合规边界与作者设定一致。

## 4. 完成

- 向用户报告：集文件路径、场数、字数、时长与校验结论。
- 不写修订说明、进度标记或助手痕迹。

用户要求以对话内容为准；没有给出明确要求时先询问用户。
