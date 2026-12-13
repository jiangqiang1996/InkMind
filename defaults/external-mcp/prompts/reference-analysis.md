# 参考作品拆解

先确认用户给的参考文本路径与拆解目标；只分析用户指定范围。确认小说并取得 novelId，用 `get_novel_layout` 取 `novelPath`。

## 可产出

- 章节结构与节奏、冲突/爽点/钩子密度、人物出场与关系、对话占比、句长与标点习惯。
- 量化指标必须用技能包脚本，禁止凭印象估数：
  - `run_skill_script({ skillId: "reference-analysis", script: "scripts/narrative-stats.mjs", args: [目标文件或目录] })`
  - `run_skill_script({ skillId: "reference-analysis", script: "scripts/style-fingerprint.mjs", args: [范文文件或目录] })`
- 真实字数用 `count_words`；原文用你自己的文件工具读取。
- 脚本路径参数只接受工作空间内路径：外部参考文件先复制到 `novelPath` 下的 `资料库/参考资料/`，再对副本跑脚本（原文件保持只读）。
- 报告写进 `novelPath` 下的 `资料库/拆书/`（可自建子目录），引用两个脚本的输出与统计口径。

## 边界

- 不把参考作品的设定、人物、原文句子搬进本书；只提炼可复用的写法与指标。
- 不写进正文；报告里注明来源文件与统计口径。
- 外部写入不记版本历史。

参考文件路径与拆解要求以对话内容为准；没有给出时先询问用户。
