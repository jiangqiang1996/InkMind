# 提示词零变量与工具化写作参数

## 目标

InkMind 不支持任何面向模型的运行期变量替换。AGENTS.md、代理 persona、技能正文、技能脚本与对外 MCP 提示词都不再从宿主「取变量」；需要运行期事实时由模型调用 DSH 宿主内置工具。

唯一保留的编译期占位符是流水线指令里的循环项变量与任务输入变量（`{{item.*}}` / `{{input}}`），由流水线编译器在生成单元提示词时替换，不作为模型可获取的变量通道。

## 提示词变量字面量化

官方 `@deepseek-ai/dsh-system-prompt` 在渲染时会对 `{{name}}` 做严格插值，AGENTS.md（context）与 persona（section）都在插值范围内。

`src/main/agent/prompt-literal.ts` 在 `system-prompt/assemble` waterfall 的最外层扫描最终 sections/contexts，把每个合法 `{{name}}` 引用的变量值设成同名字面量 `{{name}}`。官方插值器不会二次扫描替换值，因此：

- 已注册变量（如 `model` / `cwd`）不会被取值；
- 未注册变量不会触发「unknown prompt variable」错误；
- 用户原文不被改写；
- 官方工具 SDK 段（`interpolate: false`）不受影响。

## 运行期事实的读取入口

| 事实 | 工具 |
| --- | --- |
| 章节字数区间、短剧单集时长/字数/场数 | `writing_params` |
| 当前选中文本与行号 | `get_selection` |
| 当前目录树选中文件 | `get_current_file` |
| 真实字数 | `count_words` |
| 正文/剧本结构体检 | `inspect_body` / `script`（action=inspect） |
| 对外 MCP：写作参数 | `get_writing_params` |
| 对外 MCP：小说布局与 AGENTS.md | `get_novel_layout` / `get_instructions` |

`writing_params` 与 `get_selection` 是宿主内置工具，经官方 `defineTool` 注册；可见性仍由「代理配置 → 工具绑定」逐代理裁决。

## 写作参数工具化

写作参数不再有独立设置页，也不再注入系统提示。

- 数据源仍是 `settings.yaml` 的 `inkmind-writing` 段：`chapterWords`、`episodeSeconds`、`episodeWords`、`sceneCount`，存量数据无需迁移。
- `readWritingParams()` 是工具与设置面的规范化读取入口，逐项归一化并在缺失/非法时回退出厂默认值；章节事务、流水线与对外 MCP 等内部消费点读同一段并按各自缺省回退。
- `saveWritingParams()` 是唯一写入入口，四键一次落盘（原分键写入函数已删除）。
- 章节写入、正文体检、剧本体检、流水线与对外 MCP 都读同一份生效值。
- 「模型工具」页把写作参数作为 `writing_params` 工具卡片展示：卡片内编辑四个区间变量，保存走 `settings:builtin-tools:save` 的 `variables` 载荷；工具调用时实时读取，改完立即生效。

## 选区快捷操作

`{selection}` 占位符已删除：

- 快捷操作只保存静态指令；
- 模型先调用 `get_selection` 读取当前选区，再执行改写；
- 宿主仍把选区文本与行号随会话身份下发，供 `get_selection` 读取；写入目标由改写会话的目标路径裁决，
  渲染层收到写回结果后再用同一份选区把替换文本拼回原文；
- 提示词里不再出现选中文本，避免形成隐式变量。

## 文件骨架

`{{name}}` 骨架占位已删除。思维导图根标题与角色卡 `id`/`name` 由 `outlineSkeleton` 按格式语义生成。

## 保留的例外

- 前端文案格式化占位（`{count}`、`{name}` 等）只用于界面显示，不进入模型提示词。
- 供应商/MCP 的进程环境变量与提示词变量无关。
- 流水线编译期变量是唯一模型指令占位符。

## 审计

- `tests/unit/agent/prompt-literal.spec.ts`：官方 `renderPrompt` / `renderContextSnapshot` 下的字面量化行为。
- `tests/unit/prompt-zero-variables.spec.ts`：AGENTS.md、技能、人设、对外 MCP 提示词与技能脚本的零变量审计。
- `tests/unit/tools/writing-params.spec.ts`、`tests/unit/agent/selection-tool.spec.ts`：工具行为。
- `tests/unit/ipc/settings-builtin-tools-writing.spec.ts`：工具变量落盘与非法值拒绝。
- `tests/integration/real-model.spec.ts`：真实模型调用 `writing_params`，以及 AGENTS.md 中 `{{...}}` 不抛错、不取值。
