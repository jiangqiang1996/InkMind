# 番茄短故事（短篇小说）发布参考

本文件只记录短故事后台的接口约束、正文结构与发布前必须遵守的规则，不记录任何具体作品信息。

## 页面与脚本入口

- 短故事管理页：`/main/writer/short-manage`
- 新建短故事页：`/main/writer/publish-short/?enter_from=NEWCHAPTER_1`（打开后页面会自动创建空草稿并跳转）
- 草稿编辑/发布页：`/main/writer/publish-short/<item_id>`
- 编辑器为 ProseMirror，页面运行时通过 `window.adapter` 读写正文 HTML。
- 页面路由带 `item_id` 时直接编辑对应草稿；不要反复打开“新建短故事”页，避免产生多余空草稿。

## 接口清单

| 用途 | 方法与路径 | 关键参数 |
| --- | --- | --- |
| 短故事已发布列表 | `GET /api/author/short_article/list/v0/` | `page_index`、`page_count` |
| 短故事草稿列表 | `GET /api/author/short_article/draft_list/v0/` | `page_index`、`page_count` |
| 短故事详情 | `GET /api/author/short_article/edit/v1/` | `item_id`、`image_fmt_list=270x480`、`book_image_fmt_list=`、`view=false` |
| 短故事分类 | `GET /api/author/short_article/get_category_list/v1/` | 无 |
| 新建空草稿 | `POST /api/author/short_article/new/v0/` | 空 body |
| 保存草稿 | `POST /api/author/short_article/cover/v0/` | `item_id`、`content`、`thumb_uri`、`book_thumb_uri`、`item_version=-1`、`multi_title`（JSON 字符串）、`category`（逗号分隔 id）、`sign_type=1`、`activity_flag=0` |
| 标题预检 | `POST /api/author/short_article/check_pre/v0/` | `item_id`、`book_name`；返回 `check_resp_list`，`check_type=1 && is_hit` 表示标题命中 |
| 正式发布 | `POST /api/author/short_article/publish/v0/` | `content`、`item_id`、`multi_title`（JSON 字符串 `["书名"]`）、`thumb_uri`、`book_thumb_uri`、`category`（逗号分隔 id）、`sign_type=1`、`activity_flag=0`、`story_origin_divided_chapters=0`、`use_ai`（1=是，2=否） |
| 上传封面 | `POST /api/author/data/upload_pic_v1/v0?aid=2503` | multipart 文件（字段 `file`，兼容 `upfile`）；返回 `data.pic_uri`、`data.pic_url` |

- POST 统一使用 `application/x-www-form-urlencoded;charset=UTF-8`，URL 带 `?aid=2503&app_name=muye_novel`；在已登录的 `fanqienovel.com` 页面上下文用 `fetch(url, { method, credentials: 'include', body })` 即可。
- 返回 `code=0` 表示成功；标题冲突常见 `code=-3053` 或 `check_pre` 中 `is_hit=true`。

## 正文 HTML 结构

- 章节标题：一个章节对应一个 `<h1>章节标题原文</h1>`（编辑器工具栏显示为「章节标题」，节点类型 `header`，`level=1`）。
- 副标题：`<h2>…</h2>`（仅在作者明确需要时使用）。
- 正文自然段：每个自然段一个 `<p>…</p>`，去掉行首全角缩进，不加换行，HTML 特殊字符按标准转义。
- 试读断点：`<div data-fanqie-type="pay_tag"></div>`，作为独立顶层节点放在断点章最后一段之后、下一章 `<h1>` 之前；不要放进 `<p>` 内部。
- 保存草稿时，请求 content 末尾按前端行为补一个空 `<p></p>`；正式发布时使用去掉尾部空段的正文 HTML。
- 前端发布前会对 HTML 做一次清理（移除 `<small…>` 标记、`<p class="">`→`<p>`、`&lt;`→`＜`、`&gt;`→`＞`、`&amp;`→`&`、`&nbsp;`→空格）；脚本中的 `cleanPublishHtml` 与此保持一致。

## 章节与标题规则

- 章节标题必须原样取自正文源文件标题行，不 trim、不改标点、不补序号、不加后缀；不得用「智能分章」或 AI 重新切章。
- 章节顺序、数量、标题文字必须与源文件一一对应；发布前后都要回读核对 h1 列表与原文标题列表完全相等。
- 正文（含章节标题）禁止出现任何 AI 标识或助手痕迹：如 AI 字样、人工智能/大模型名称、AI 生成标识、助手话术、Assistant/User 角色标记等；预检命中即拒绝发布。平台「是否使用 AI」是元数据声明，与正文禁 AI 痕迹是两件独立的事。

## 试读比例规则

- 试读比例 = 断点前正文字符数 ÷ 全文字符数（字符口径：保留中英文文字、数字与中英文标点，去掉空白）。
- 必须满足：全文至少 200 字且至少 3 段；比例 ≥30% 且 <100%；断点不能放在最后一段。
- 建议按发版资料要求的比例选择断点，若偏差较大要提示；断点仅一个，重复设置时先删旧 `pay_tag` 再插入新的。

## 分类选择规则

- `get_category_list/v1` 按 `label` 分组：第一组为「主分类」，其后为情节、角色、情绪、背景等。
- 主分类必须且只能选 1 个（选另一个主分类会替换前一个）。
- 分类总数不得超过 `category_max_count`（通常 8）。
- 发版资料中若写有多个主分类候选或可选分类与主分类同组，按「主分类优先」只保留主分类，并在预检说明中列出未追加项及其原因；超过上限或缺失分类时阻塞并请作者确认。
- 发布参数 `category` 使用 `category_id` 逗号串，按平台分类组的出现顺序排序，保证与前端提交顺序一致。

## 封面规则

- 封面用于「封面设置」槽位，比例 3:4（建议 600×800 像素），格式 jpg/png/jpeg，文件大小不超过 5MB；`book_thumb_uri` 存上传接口返回的 `pic_uri`，`thumb_uri` 可留空由服务端补默认图。
- 默认取 `设计/封面设计/` 目录内最新一张封面图（`generate_image` 生成的文件名带时间戳）；推荐在书名变更或重新出图后用 `--cover "<新封面图片路径>"` 显式指定本次使用的新封面。
- 源封面超过 5MB、比例不是 3:4 或格式不符时，在项目 `.cache/` 生成 3:4 JPEG 压缩副本再上传（例如 1200×1600、质量约 0.88），绝不修改源文件；上传后校验压缩副本仍 ≤5MB。
- **每次书名变更都必须重新上传并提交与新书名匹配的封面**：保存状态里记录上传封面时的书名 `coverTitle` 与封面源文件哈希；发现当前书名与 `coverTitle` 不一致或封面文件哈希变化时，草稿与发布步骤必须拒绝复用旧封面，强制先执行封面上传步骤。
- 平台标题预检或发布提示标题已存在时：立即停止，按技能正文的「书名被占用时的处理流程」执行：先给用户 3-5 个候选书名供其选择 → 用户选定后修改 `设计/发版介绍/发版资料.md` 书名与 `设计/封面设计/封面提示词.md` → 用 `generate_image`（`title` 显式传新书名，`size` 优先 3:4 的 `768x1024`）重新生成封面图片 → 用新封面路径与 `--allow-draft-rename` 重新执行发布流程；新书名仍被占用则继续循环。

## 状态字段与数据兼容规则

- 草稿保存接口不保存 `use_ai` 与发布协议勾选；这两项只随 `publish` 请求提交。`use_ai`：1=是、2=否；发版资料没有填写或留空「是否使用 AI」时一律按 **是**（`use_ai=1`）处理，并确保发布 payload 带 `use_ai=1`。
- 已保存草稿的 `edit/v1` 可能返回 `item_id:"0"`、`book_id:"0"`，但 `content`、`multi_title`、`category`、`word_number`、`book_thumb_uri` 已是真实数据；判断草稿是否可读要同时看这些字段（`hasRemoteStoryData`），不能只看 `item_id`。
- 草稿状态：`publish_status=0`、`display_status=0`；提交成功后 `publish_status=1`，列表可见。新草稿保存后立刻回读可能延迟，应以再次查询结果为准，不重复提交。
- 只允许用新书名/新内容/新封面更新未发布草稿（`publish_status=0 && display_status=0`，配合 `--allow-draft-rename`）；已发布或审核中的作品拒绝覆盖。
- 保存草稿后，浏览器 `localStorage` 的 `authorWebDraftShort_<item_id>` 可能滞后于服务端草稿。需要人工在编辑页核对时，先清除该键并刷新页面以服务端为准；出现「有刚刚更新的草稿，是否继续编辑？」提示时，不要直接套用旧本地缓存（可能在无提示下丢失封面等字段）。

## 发布前后核对清单

1. 稍后/发布前确认：书名、章节 h1 列表、段落数、`pay_tag` 数量与位置、分类 id 列表、封面 `pic_uri`、`use_ai` 全部符合发版资料与本地计划。
2. 标题预检命中或平台返回标题冲突：停止，立即给用户 3-5 个候选书名选择；用户选定后更新本地书名与封面提示词、重新生成封面图片，再按「新封面路径 → 更新草稿（`--allow-draft-rename`）→ 重新发布」重新执行发布流程；若仍冲突则继续循环。
3. 发布成功后回读 `edit/v1` 与列表：核对标题、h1 章节标题逐字相等、正文与发布内容规范化后一致、分类名称集合一致、`book_thumb_uri` 与刚上传的封面一致；列表字数、状态字段可能有延迟，不以瞬时 `word_number=0` 判定失败。
4. 所有本地源文件与封面源文件保持只读，运行前后核对 SHA-256；变更只能写入 `.cache/` 报告或压缩副本。
