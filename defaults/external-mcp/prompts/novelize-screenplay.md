# 剧本小说化

适用：基于已有剧本（`create_novel({ kind: "novel", sourceNovelId })` 新建的小说项目，或用户提供的剧本材料）创作小说正文；来源参考位于 `资料库/来源参考/`，只读，不回写源项目。

1. 确认小说项目（`list_novels` / `resolve_novel` 或已确认的 novelId），用 `get_novel_layout` 取 `novelPath` 与 `projectInstructionsPath`，用 `get_writing_params({ novelId })` 取当前生效的章节字数区间，用 `get_instructions` 读项目 AGENTS.md；读 `资料库/来源参考/` 中的来源剧本与设定。需要完整小说化方法时用 `list_skills` / `read_skill_file` 参考 `novelize-script` 技能。
2. 章节化：把来源剧本按场景与情节单元拆分并编排为 `正文/NNNN-标题.txt` 章节。
3. 逐章扩写：补足心理、感官与叙述声音，把对白转为叙述或保留必要对白，处理章节承接与来源事实核对。
4. 写入 `正文/` 前先用 `check_body_text` 做写前体检（返回 `expectedContent` 时按期望全文落盘）；写后用你自己的文件工具落盘。
5. 写后调用 `validate_file` 校验正文格式与字数区间，用 `count_words` 核对字数；需要 AI 味自查时调用 `inspect_body({ "path": 正文绝对路径, "mode": "flavor" })`，返回 `unavailable: true` 时不下结论。
6. 保留来源剧情事实，不修改来源参考；不写修订说明或助手痕迹。

用户要求以对话内容为准；没有给出明确要求时先询问用户。
