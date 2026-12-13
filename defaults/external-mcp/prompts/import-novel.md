# 导入外部小说

导入由三步工具 + 你的裁决完成；**原稿与台账永久保留在 `资料库/导入原稿/`，不要建议删除**。

## 第 1 步：置备

先向用户确认原稿路径；用户给出多个路径时一并传入。调用：

```json
import_novel({ "sources": ["C:\\绝对路径\\原稿.txt"] })
```

- `sources` 必须是绝对路径；文件或目录都可以。
- 回执给出 `novelId`、`sourceArchiveDir`、`candidateFile`、`manifestFile`、`planFile`、`candidateCount`。
- 书已经建好，**禁止再调 create_novel**。

## 第 2 步：识别与写计划

用你自己的文件工具读 `candidateFile`（章节候选表）。识别书名、正文源、设计稿与无关文件，然后写 `planFile`：

```json
{
  "version": 1,
  "title": "识别出的书名",
  "chapters": [
    { "index": 1, "title": "第一章标题", "startCandidate": "f1c1", "endLine": 119 },
    { "index": 2, "title": "第二章标题", "volume": "第一卷", "source": "xxx.txt", "startLine": 120, "endLine": 260 }
  ],
  "design": [
    { "target": "设计/世界观/力量体系.md", "source": "设定.txt", "startLine": 1, "endLine": 80 }
  ]
}
```

规则：

- `startCandidate` 引用候选表的 `id`，程序自动取 source 与起始行；**每条仍必须给 `endLine`**（章节结束行），也可以改用显式 `source/startLine/endLine`。
- `source` 是**相对文本投影根**（`资料库/导入原稿/文本/`）的路径，直接取候选表的 `text` 字段原值——不要再加 `文本/` 前缀，也不要把 `资料库/导入原稿/` 带进来。
- `index` 是全书连续章号（1 起）；同一计划内必须唯一。
- `title` 是章节标题；文件名 `NNNN-标题` 与正文标题行都由它派生。
- `volume` 可省；有卷时是单级目录名。
- `design[].target` 只允许落在 `设计/`、`总纲/`、`卷纲/`、`章纲/`。
- 正文内容不要逐字抄进计划；只写行号/候选 id，程序逐字搬运。

## 第 3 步：搬运

调用：

```json
import_place({ "novelId": 导入置备返回的 novelId, "planPath": "C:\\...\\资料库\\导入原稿\\搬运计划.json" })
```

- 程序按行区间取原文、装配正文、逐条回读校验。
- 回执只给 `chapterCount` / `designCount` / `failed` / `rejections` / `holes`；完整台账在回执的 `ledgerPath`，需要逐条核对时用你自己的文件工具读取。
- 回执有 `failed` / `rejections` 时：先修计划再重跑；**不要手写改正文冒充搬运结果**。
- 外部模式搬运**不写版本历史**。
- 搬运校验台账 `搬运校验.json` 保留。

## 第 4 步：补设计层（可选）

只根据正文里真实存在的事实归纳世界观/角色/关系；设计层与正文冲突时以正文为准归纳（导入保真例外，不改写原稿正文）；导入完成后的新生成内容改按全局优先级表裁决。用你自己的文件工具写入 `设计/`，再用 `validate_file` 校验角色卡/关系图/思维导图。

## 第 5 步：收口

```json
import_finish({ "novelId": 导入置备返回的 novelId, "outcome": "done", "note": "可选" })
```

- `done` 前会核对搬运台账；有失败/空洞/缺失会拒绝，先修计划重跑。
- 收口后原稿、候选表、清单、搬运校验仍在 `资料库/导入原稿/`。
- 最后向用户报告：书名、章节数、归纳了哪些设计层、哪些内容没有迁入。
