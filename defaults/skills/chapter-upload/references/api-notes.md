# 番茄作家后台接口参考与防错要点

本文件汇总「小说章节上传」与「短故事发布」两套接口的调用约束和发布前必须满足的检查项。只写规则与做法，不记录任何具体作品信息。

## 连接方式

- 浏览器：Chromium 内核浏览器（Edge / Chrome / Chromium，Windows / macOS / Linux 通用），CDP 默认 `http://127.0.0.1:9333`；可用 `scripts/open-fanqie-browser.mjs` 跨平台启动并按平台自动查找可执行文件
- 登录态保存在 `<工作空间>/.cache/pw-profile`
- 在 `https://fanqienovel.com` 页面上下文里 `fetch(url, { credentials: 'include' })` 调用接口
- POST 表单统一 `content-type: application/x-www-form-urlencoded;charset=UTF-8`，URL 带 `?aid=2503&app_name=muye_novel`
- 脚本自带 `scripts/cdp.mjs` 极简 CDP 客户端与跨平台浏览器启动辅助，仅依赖 Node 内置模块（`fetch` / `WebSocket` / `child_process` 等），无需安装 `playwright-core`；所有脚本均为 Node ESM，兼容 Windows / macOS / Linux

## 一、小说章节上传接口

| 用途 | 方法与路径 | 关键参数 |
| --- | --- | --- |
| 作品列表 | `GET /api/author/book/book_list/v0/` | `page_index`、`page_count`、`image_fmt_list` |
| 分卷列表 | `GET /api/author/volume/volume_list/v1` | `book_id` |
| 新建分卷 | `POST /api/author/volume/add_volume/v0` | `book_id`、`volume_name` |
| 新建章节草稿 | `POST /api/author/article/new_article/v0/` | `book_id`、`need_reuse=0` |
| 保存/发布章节 | `POST /api/author/publish_article/v0/` | `item_id`、`book_id`、`title`、`content`、`publish_status`、`volume_id`、`volume_name`、`need_pay=0`、`timer_status=0`、`timer_time=`、`device_platform=pc` |
| 读取章节 | `GET /api/author/edit_article/v0/` | `book_id`、`item_id`、`from_source=2` |
| 章节列表 | `GET /api/author/chapter/chapter_list/v1` | `book_id`、`volume_id`、`page_index`、`page_count`、`sort` |
| 草稿列表 | `GET /api/author/chapter/draft_list/v1` | `book_id`、`page_index`、`page_count` |

### 分卷与章节列表规则

- 多分卷时 `chapter_list` 必须逐卷传 `volume_id` 拉取；不传 `volume_id` 可能返回 0 条或只返回某一卷，不能据此判断线上没有章节。先用 `volume_list` 取分卷，再逐卷分页拉全。
- 分卷的 `item_count` 只作为辅助校验，最终以逐卷章节列表合并去重结果为准。
- 禁止一次性创建多个空分卷（接口会拒绝）；按章节顺序懒创建：轮到某卷第一章时才建卷。
- 新建章节先用 `new_article` 取 `item_id`，再用 `publish_article` 保存；`publish_status: 1` 为发布，`0` 为草稿。
- 章节 `content` 为纯 `<p>…</p>` 拼接，段落间无换行，结尾不额外补空 `<p></p>`；正文行首全角缩进去掉。
- 章节标题只取源文件第 1 行原文，不 trim、不改写、不加后缀。平台判重忽略「第N章」只比较标题主体；发现标题主体重复时不要改标题绕过，报告冲突并跳过/拒绝整批。
- 新增模式若命中现有标题或章节号直接跳过；覆盖模式需保证本地标题主体唯一，若新标题正被另一章占用，先处理占用章再更新当前章。
- 发布后立即 `edit_article` 可能返回「作品信息审核中，请勿重复提交」或列表延迟：先查逐卷章节列表确认 `item_id`/标题存在，`edit_article` 仅用于正文核对，不因瞬时提示误判失败或重复提交。
- HTTP 429/5xx 与业务繁忙提示可指数退避重试；批量上传控制间隔，避免触发限流。

## 二、短故事发布接口

| 用途 | 方法与路径 | 关键参数 |
| --- | --- | --- |
| 已发布列表 | `GET /api/author/short_article/list/v0/` | `page_index`、`page_count` |
| 草稿列表 | `GET /api/author/short_article/draft_list/v0/` | `page_index`、`page_count` |
| 草稿详情 | `GET /api/author/short_article/edit/v1/` | `item_id`、`image_fmt_list=270x480`、`book_image_fmt_list=`、`view=false` |
| 分类列表 | `GET /api/author/short_article/get_category_list/v1/` | 无 |
| 新建空草稿 | `POST /api/author/short_article/new/v0/` | 空 body |
| 保存草稿 | `POST /api/author/short_article/cover/v0/` | `item_id`、`content`、`thumb_uri`、`book_thumb_uri`、`item_version=-1`、`multi_title`、`category`、`sign_type=1`、`activity_flag=0` |
| 标题预检 | `POST /api/author/short_article/check_pre/v0/` | `item_id`、`book_name` |
| 正式发布 | `POST /api/author/short_article/publish/v0/` | `content`、`item_id`、`multi_title`、`thumb_uri`、`book_thumb_uri`、`category`、`sign_type=1`、`activity_flag=0`、`story_origin_divided_chapters=0`、`use_ai` |
| 上传封面 | `POST /api/author/data/upload_pic_v1/v0?aid=2503` | multipart 文件（字段 `file`/`upfile`） |

### 发布规则

- 短故事正文用 `<h1>`「章节标题」节点分章，每章标题与源文件标题行逐字一致；自然段用 `<p>`；试读断点在章末插入唯一 `<div data-fanqie-type="pay_tag"></div>`。
- 试读比例按平台字符口径计算（中英文文字、数字、中英文标点计数，去空白），必须 ≥30% 且 <100%，正文 ≥200 字且 ≥3 段。
- 分类第一组为主分类，主分类必须且只能选 1 个；总分类数不超过 `category_max_count`（通常 8）。同组可选分类与主分类冲突时保留主分类并在说明中记录。
- 封面上传要求 3:4、jpg/png/jpeg、≤5MB；超限或比例不符时只在项目 `.cache/` 生成压缩副本上传，源文件保持只读。默认取 `设计/封面设计/` 最新图片，推荐用 `--cover "<新封面路径>"` 显式指定。
- 每次书名变更必须重新上传与新书名匹配的封面；状态里保存 `coverTitle` 与封面文件哈希，书名或封面文件变化时拒绝复用旧封面。
- 发版资料没有填「是否使用 AI」时默认按「是」（`use_ai=1`）；草稿保存接口不保存该字段，发布请求必须显式携带。
- 标题预检（`check_pre`）命中或发布返回标题已存在/重名（如 `code=-3053`）时立即停止，不自动改名、不自动加前后缀或换标点；按技能正文的「书名被占用时的处理流程」执行：提供 3-5 个候选书名给用户选择 → 用户选定后修改 `设计/发版介绍/发版资料.md` 书名与 `设计/封面设计/封面提示词.md` → 用 `generate_image`（`title` 显式传新书名）重新生成封面图片 → 用新封面路径与 `--allow-draft-rename` 重新执行发布流程；若仍冲突继续循环。
- 已保存草稿的 `edit/v1` 可能返回 `item_id:"0"`，只要 `content`/`multi_title`/`word_number`/`category`/`book_thumb_uri` 有数据即按真实草稿处理。
- 人工在编辑页核对接口保存的草稿前，清理 `localStorage` 的 `authorWebDraftShort_<item_id>` 并刷新，以服务端草稿为准；不要用过期本地缓存覆盖服务端字段。
- 只允许对未发布草稿做覆盖更新；已发布或审核中的作品只读核对，不重复提交。

## 三、美团小说 / 蛙蛙写作（wawawriter.com）

- 美团小说官方合作投稿平台是蛙蛙写作，投稿创建页 `https://wawawriter.com/submission/create`；它与番茄小说是两套独立后台，番茄的分卷、定时发布、短故事 `short_article`、`pay_tag`、`use_ai`、封面上传与章节发布接口均不适用于美团。
- 登录与巡检共用 CDP 端口 `9333` 与 `<工作空间>/.cache/pw-profile`（与番茄登录态可共存）；首次用 `scripts/open-meituan-browser.mjs` 在打开的 Edge / Chrome / Chromium 窗口登录一次。脚本全部为 Node ESM，兼容 Windows / macOS / Linux，不依赖 `playwright-core`。
- `scripts/meituan-publish.mjs`：`--inspect` 只读巡检投稿页与登录态，快照写入 `.cache/inspect/meituan/<时间戳>.json` 与 `.html`（不点击、不填写、不投稿）；`--list` 只列本地章节并复核 SHA-256；`--preflight` 检查正文完整性 / 缺号、封面、发版资料文档与字段，缺项退出 1；`--merge-out <文件>` 按章号合并为单投稿文件并做「第N回」量词误拆防归一化，产物只写作品目录之外。
- 页面状态机：`needs_login`（登录 / 鉴权页、密码框、登录扫码入口或被重定向）、`submission_area`（投稿 / 创作区域）、`marketing_home`（营销首页）、`unknown`；只有 `submission_area` 才是可录入表单，未登录时停止线上操作并让用户手动登录（不填账号密码、不绕过验证码 / 滑块）。
- 美团普通长篇投稿采用单文件导入：平台按上传文件名作为作品名（去《》、≤15 字），预览章数必须等于本地章节数；多出假章节时取消导入并用 `--merge-out` 防误拆归一化后重传，绝不导入章数不符的稿件或取消勾选假卡片。封面在无弹窗遮挡时上传并确认「重新上传」/ 预览成功，三级类目以可见标签为准。
- 最终「投稿 / 发布 / 提交」前必须向用户展示摘要并取得明确确认；不静默自动提交；提交后只读巡检状态，已审核中 / 请勿重复提交时不重复投稿。

## 四、通用校验原则

- 源文件只读：扫描时记录 SHA-256，结束时复核；发现变化立即失败。所有报告、压缩副本只写入 `.cache/`。
- 发布前预检必须覆盖：作品形态识别、发版资料解析、章节结构与标题一致性、AI 痕迹扫描、分类合法性、试读比例、封面规格与文件名匹配。
- 发布后必须回读核对：标题、章节 h1 列表、正文、断点、分类集合、封面 URI 与发布状态；列表字数或状态字段允许短时延迟，不以瞬时值判定失败。
- 任何平台拒绝/冲突先停下报告，不通过绕过规则的方式自动处理；书名被占用时走候选书名 → 更新本地书名与封面提示词 → 重新生成封面 → 重新执行发布流程，由用户决定新书名。
