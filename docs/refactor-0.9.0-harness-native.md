# InkMind 桌面端 0.9.0 彻底重构方案（Harness 原生化）

> **版本目标 = 0.9.0**（`apps/desktop/package.json` 的 `version`）。
> **性质 = 一步到位彻底重构**：不考虑与 0.8.x 数据的兼容，不做迁移、不留兼容层；同时**禁止丢失任何现有用户可见功能**。

---

- 与小说创作无关的配置一律使用官方 DeepSeek Harness（dsh）数据格式：技能/代理/插件/工具/插件/系统公共提示词/上下文记忆等文件，界面上根据这些配置格式提供友好的界面交互
- 右侧对话框的流式输出与交互完全参考官方交互，可按小说场景合理优化，悬浮窗助手不考虑历史记录，每次使用都是新会话，并且悬浮窗助手不需要回答AI问题等交互
- 磁盘配置改动立即生效（技能、代理、工具、插件等全部配置存到全局工作空间；`AGENTS.md` 除外）
- 减少自定义工具，只留官方工具 + 必不可少者（如 `generate_image`），文件编辑或写入尽可能使用官方基础工具
- 参考官方项目，内置完整ink-mind cli，可以通过此定制化cli做任何事情。
- 彻底移除用户变量功能，将降得快以及朱雀AI技能做成内置mcp，界面上针对这两个mcp做定制化的参数配置，以及开关功能，注意：仍然需要保留完整的mcp配置功能，只是这两个mcp是许多参数是已知的，可以简化配置流程，仅保留密钥配置，底层是通过mcp实现。
- 优化编辑器的交互操作

**插话 / 队列 / 回退与 fork 的位置要求（用户补充）**

| 对话宿主 | 插话（steer） | 队列（queue） | 回退到已生效消息（fork atSeq） | 说明 |
| --- | --- | --- | --- | --- |
| 工作台右栏对话面板 | ✅ 必须 | ✅ 必须 | ✅ 必须 | 0.9.0 的门禁用例必须覆盖三条全链 |
| 列表页全局助手面板 | ✅ 必须 | ✅ 必须 | ✅ 必须 | 与右栏同一对话内核（同组件、同 store） |
| **AI 悬浮窗助手** | ❌ 不做 | ❌ 不做 | ❌ 不做 | 运行中只允许「停止」；不挂队列坞、不出现回退/fork 菜单项 |

---

## 实施记录

> 落地方式经确认采用「Profile 原生化（渐进但彻底）」+「完整 ink-mind CLI」，分波次推进；
> 本记录只登记已落地事实与已知余量，不重述方案。

### 第一波：用户变量移除 + 降得快/朱雀检测 MCP 化（已落地，2026-10-18）

- **用户变量整体移除**：`shared/user-vars.ts`、`main/skills/user-vars-resolved.ts`、`UserVarsPanel.vue`、`settings:uservars:*` IPC、preload `userVars` 全部删除；`skill.json` 不再支持 `variables`/`requiredConfig`（技能门控链收敛为 `disabled → bindings → webToolsUnbound → tools`；**勘误（后续形态变更，以本段为准）**：门控链现为五段 `disabled → bindings → webToolsUnbound → sessionDeny → tools`，`sessionDeny` = 技能声明的工具被本会话拒绝即整组隐藏，实现见 `src/main/agent/skill-gates.ts`）；技能正文不再做 `{{var:}}` 替换；脚本不再注入 `INKMIND_VAR_*`；用户变量面板从设置导航移除，不得复辟。
- **章节字数区间迁移为「写作参数」**：真源 `settings.yaml` 的 `inkmind-writing` 段（键 `chapterWords`），纯逻辑单源 `shared/writing-range.ts`；新面板「写作参数」（`WritingPanel.vue`，面板 ID `writing`）+ IPC `settings:writing:get|save`；写作硬约束注入与章节区间核对共用同一生效值，读盘故障回落出厂区间。
- **降得快 / 朱雀检测改为内置 MCP 服务**：出厂技能包删除；由 `main/mcp/builtin-servers.ts` 合成官方 `dsh-mcp-client` 配置并入 MCP supervisor（工具 `mcp__jiang_de_kuai__rewrite` / `mcp__zhuque__detect`，出厂绑定 general/writer/global）；开关意图 `inkmind-builtin-mcp` 段 + 密钥 safeStorage 加密入 `local/auth.json`，只有「开启 + 密钥齐备」才挂载，变更即时重挂。设置页「MCP 与联网搜索 → 内置服务」逐服务卡片；通用 MCP JSON 配置与对外 MCP 服务原样保留。（**服务实现形态由第四波升级为应用自有 TypeScript 构建产物 + 宿主注入配置，见下**；本波当时的捆绑零依赖脚本与 `.inkmind/mcp/` 物化已整体删除。**勘误（后续形态变更，以本段为准）**：内置 MCP 服务形态已整体退役，现为**宿主直连内置工具**——`src/main/tools/builtin-tools.ts` + `humanize-text.ts` + `detect-ai-text.ts` 经官方 `dsh-tools` 的 `defineTool` 直注注册表（工具名裸名 `humanize_text`/`detect_ai_text`，非 MCP 服务器），设置段 `inkmind-builtin-tools`；`src/main/mcp/` 的内置服务实现（`mcp/servers/stdio.ts`、`mcp/servers/host-config.ts`、`mcp/builtin-servers.ts`）、`shared/mcp-embedded.ts`、`defaults/prompts.jsonc` 均已删除（`src/main/mcp/` 目录本身保留，现存 mcp-config.ts / mcp-supervisor.ts 是外部 MCP 接入的现行实现），`electron-builder.yml` 的 asarUnpack 不再含 `out/main/mcp/**`；审计哨兵 `tests/unit/refactor-0.9.0-audit.spec.ts` 已按新架构断言（含旧 MCP 文件不存在）。）
- **测试**：新增 `tests/unit/shared/writing-range.spec.ts`、`tests/unit/mcp/builtin-servers.spec.ts`、`tests/unit/mcp/builtin-mcp-scripts.spec.ts`（真实子进程跑 stdio 协议）、`tests/unit/ipc/settings-builtin-mcp-writing.spec.ts`、`tests/integration/builtin-mcp-flow.spec.ts`（真宿主 + 真 dsh-mcp-client 握手）、`tests/e2e/builtin-mcp-panel.spec.ts`（面板往返与磁盘事实）；用户变量相关旧用例整组删除。
### 第二波：回退到已生效消息（fork atSeq）与悬浮窗会话模型（已落地，2026-10-18）

- **回退（fork atSeq）**：主进程 `SessionManager.forkSession` + IPC `agent:fork-session` / `global:fork-session`；边界 = 目标用户消息追加前（台账消息经 dsh 消息标识在日志定位，首条消息用任务锚点）或该任务最后一个 `turn/end`（保留到该回复）；切片经官方 `buildForkSeed` 闭合，种子在回退后首条消息以新持久键建会话（`createDshSession` 的 `seed` 分支不走 resume）。会话句柄新增「空闲保留句柄」（任务收尾保留最近会话供回退读取；下一任务建会话/轮换/销毁/关窗前释放）。渲染层两宿主给出「回退到此消息之前 / 回退到此回复」入口（`ChatMessageList` `forkEnabled` 门控），成功后本地截断对话；**悬浮窗不提供回退**。（**后续 UX 重做**：入口收敛到用户消息侧——悬停操作条与右键菜单同源给出「回退（就地截断）／编辑并重新发送／在新对话中分支」，助手消息保留复制/重新生成/分支；「在新对话中分支」= 种子登记到新会话键、源会话原样保留（对齐官方 branch 语义）；`forkSession` 增加 `targetSessionId`、空前缀（boundary=-1）支持编辑首条消息；详见 `AGENTS.md` §3.4。**后续交互层重做**（动作集＝用户消息五动作/助手仅复制、回退与分支回填输入框、文件影响面板、`after` 模式退役）见 `docs/message-actions-design.md`，以该文件为准。）
- **悬浮窗会话模型**：删除对话持久化（`renderer/utils/floating-history.ts` 退役），每次打开都是新会话（`beginUse()` 清空对话/会话键并清除上一轮 dsh 产物）；运行中只允许「停止」，无队列坞、不渲染问答卡（问答路由到右栏宿主面）。
- **测试与验证（截至本次记录）**：桌面端 unit 全量 **422 files / 8773 tests 全绿**；集成全量 **33 文件全绿**（含 `builtin-mcp-flow` 真宿主 + 真 dsh-mcp-client 握手；另修复上一提交遗留的两处 dsh-runtime mock 缺导出）。**e2e 已执行三套共 18 用例全绿**：`builtin-mcp-panel.spec.ts` T1–T4、`pending-dual-channel.spec.ts`（五条既有 + 回退 before/after 两条）、`floating-assistant-loop.spec.ts`（九条既有 + F1/F2）。两条 typecheck（`tsc -p tsconfig.node.json` 与 `vue-tsc -p tsconfig.json`）全绿；`session-manager-fork.spec.ts` 钉住回退边界/种子消费/拒绝面/保留句柄与冲刷（`DshSession.flush` 为会话门面新契约，dispose 与保留前冲刷，杜绝下一轮 resume 落空）。覆盖率门禁已由第四波收口复核（见下）。

### 第三波：配置热更新、ink-mind CLI 与编辑器交互（已落地，2026-10-18）

- **编辑器交互**：角色关系图画布补齐键盘操作（`Esc` 清搜索词→再关详情、`Shift+F` 适应画布、`0` 复位 100%；输入类目标跳过），与 `.mind`/`.tl` 画布口径一致；e2e `character-graph.spec.ts` 新增 CG-22。

- **磁盘配置改动立即生效**：新增工作空间配置目录监听（`main/settings/workspace-config-watch.ts`；constants `workspaceWatch`）：技能域落盘失效官方注册表目录缓存，代理矩阵域广播面板刷新；引导收尾启动、迁移与系统唤醒重挂、退出停止（`AGENTS.md` 与 settings/prompts/models 不在监听面——装配期直读或已有热重载通道）。
- **ink-mind CLI（headless 入口）**：`<应用二进制> --cli <命令>` / `npm run inkmind -- …`（仓库入口 `scripts/cli/inkmind.mjs`）。不建窗口不注册 IPC，复用主进程模块执行后退出；CLI 模式跳过单实例锁（可与已开桌面端并存）。命令面：`config path|dump`、`novel list|create|delete`、`skills list|install|remove|disable|enable`、`run "<任务>" [--agent|--novel|--json]`（一次性代理任务，正文流式、NDJSON 可选、授权门禁与桌面端同判据）。known 边界：Windows 打包产物 GUI 子系统 stdout 可见性受平台限制（开发态/管道调用正常）。单测 `tests/unit/main/cli.spec.ts`（11 用例）与 `tests/unit/settings/workspace-config-watch.spec.ts`（6 用例）。

### 第四波：内置 MCP 应用自有化 + 代理提示词官方结构化（已落地，2026-10-18）

- **内置 MCP 架构升级（用户口径：两个 MCP 是桌面端的一部分、强绑定、不可单独拿去使用）**（**勘误：本波的应用自有 MCP 服务形态后续已整体退役为宿主直连内置工具，现状见第一波勘误段与 `src/main/tools/`；本段仅作历史记录**）：服务改为应用同栈 TypeScript 源码（`src/main/mcp/servers/<id>/`：`instructions.ts` 技能说明 + `tools/` 工具定义 + `index.ts` 服务定义 + `entry.ts` 进程入口；共享骨架 `servers/stdio.ts` 最小 MCP stdio 协议运行器 + `servers/host-config.ts` 宿主注入配置读取）。electron-vite 主构建多入口产出 `out/main/mcp/<id>.mjs`（含 `mcp/servers-shared.mjs` 共享 chunk；`.mjs` 扩展名保证 electron-as-node 以 ESM 载入），打包态 `asarUnpack: out/main/mcp/**` 解包为真实文件。**强绑定契约**：运行时配置（真源 constants `builtinMcp.servers[].runtime`）与密钥只由主进程 spawn 时经环境变量注入（`shared/mcp-embedded.ts` 唯一契约 `INKMIND_MCP_CONFIG`/`INKMIND_MCP_KEY`），缺失即 fail-closed 退出；服务不支持实时修改内容（改行为 = 改源码重新构建）。宿主侧 `builtin-servers.ts` 删除全部物化机制（`defaults/mcp/*.mjs`、`.inkmind/mcp/`、`paths.mcpDir`、`sharedScripts` 全删），改为「意图 × 密钥 × 入口存在」三要素合成配置；新增测试注入点 `INKMIND_MCP_ENTRY_DIR`（仅未打包态生效）。外部单独配置的 MCP 仍是独立程序通道（改源码构建后经配置生效），两条通道口径已写进代码注释与根 AGENTS.md。
- **代理提示词官方结构化（用户口径：agents 提示词配置尽量用官方/官方生态的子代理配置结构，再按该结构做设置界面）**：`defaults/prompts.jsonc`（base + agents 文本）整体退役；新真源 `defaults/agent-presets.yml`（工作空间 `.inkmind/agent-presets.yml`）为**官方 dsh 组合条目形态**——`@deepseek-ai/dsh-system-prompt` 条目（`personaSuffix` = 全局基础）＋逐代理 `@deepseek-ai/dsh-agent-preset` 条目（`plugins` 内挂 `@deepseek-ai/dsh-persona`，字段 `prefix`/`suffix`/`complete`/`includeRuntimeContext` 与官方行同义）。运行时不拼接文本：`agent-presets.ts buildAgentPersona` 组合（prefix = 人设、suffix = 全局基础＋代理补充）后由 `dsh-runtime.mountAgentPersona` 把**官方 `@deepseek-ai/dsh-persona` 行**挂到会话作用域（顶层与官方子代理身份桥同口径）——身份从 user 角色 context 注入改为系统提示词 persona 段落；`limits.agentContractOrder` 常量删除。IPC `settings:agent-presets:get|save`（原 `settings:prompts:*`）与设置面板「代理配置」按 persona 字段重做（全局基础 / 身份段 / 收尾段 / 完整接管 · 运行时上下文两个开关）；`defaults/prompts.jsonc`、`fs/prompts-jsonc.ts`、`agent/prompts-loader.ts` 删除，`readBundledAgentPresets` 取代捆绑读取器，种子/修复/恢复默认/传输禁入清单/审计脚本全部换 `agentPresetsFile`。依赖新增 `@deepseek-ai/dsh-persona`。
- **对外 MCP 服务端跟随优化**（`src/main/mcp-server/`）：`chat` 工具链路改用 `buildAgentPersona`（其伪影字段 `systemPromptText` 全链清退），并发会话/流水线工具文案与 persona 语义对齐；删除失效文案（write_file 的「角色档案不支持直接写入」在现行直写车道上不成立）。**顺带修复 e2e 抓出的真实缺陷**：工具绑定保存对未挂载内置服务的精确 MCP 工具名曾硬拒并静默剔除（服务未配密钥时不在注册表）——现按「已知服务器（用户已配置 ∪ 内置服务定义）且（未连通 或 该名已在注册表）」放行并保留，连通中却不存在的精确名仍按拼写错误拒绝，与通配分支口径统一；`tests/unit/ipc/settings-major-extra.spec.ts` 补三档用例（未挂载内置名/未连通已配置名/未知服务器拒绝与存量静默剔除）。
- **命令面回归修复（e2e dsh-stack S5 全链抓出，源自第二波 fork 空闲保留句柄）**：会话任务收尾后句柄进入空闲保留（供回退读取内存日志），但 `AGENT_COMMAND_RUN` 的临时会话路径未先释放同键保留句柄——resume 报 `SessionAlreadyOwned`、回退 create 又报 `already exists`，空闲后 `/goal`、`/compact` 一律失败。修复：新增 `SessionManager.releaseRetainedSession(novelId, sessionId)`（复用 disposeRetainedEntry 的冲刷+簿记释放），命令面无存活会话时在建临时会话前调用，与 runChat 建会话前的释放纪律对齐；`session-manager-fork.spec.ts` 与 `ipc/agent-extra.spec.ts` 各补用例（释放/幂等/存活会话直用不触碰保留句柄）。e2e 侧同步修正 mock 两处：`【剧本:bulk】` 纳入剧本标记选择（否则反向查找回落到历史 subagent 标记整轮重放）、压缩请求（末条 user 为 compaction engine 指令）返回短摘要（回长文会被官方压缩判为不可用摘要）。S4 增加结算轮收尾等待（子代理结算通知会再开父会话轮），S5 改为「命令受理转录先行」断言并携带 toast 取证。
- **测试与验证（第四波收口）**：桌面端 unit 全量 **423 文件 / 8842 用例全绿**；覆盖率认证运行 `npm run test:coverage` 门禁通过——**逐文件行+函数 100%**，另 4 个构造不可达豁免（license-store / writing 两条存量 + 当时免费通道网关的豁免，该功能现已移除；`mcp/servers/zhuque/tools/detect.ts` 单文本模式下不可达的收口与排序比较器两处，上限 1 行 1 函数），总行 99.94% / 函数 99.95%；集成全量 33 文件（29 通过 + 4 真实模型车道按环境跳过，214 用例通过）。e2e：`dsh-stack.spec.ts` 整组 9 用例全绿（含修复后的 S5 命令面 `/goal` 状态条 + `/compact` 转录）、`portable-config.spec.ts` 4 用例全绿、`factory-reset.spec.ts` 全绿、`character-graph.spec.ts` 整组（含 CG-22 画布键盘）全绿，另受改动影响的十套规格批量 61 用例全绿（`agent-suggestions` / `batch-generate` / `floating-assistant-loop` / `get-current-file-visibility` / `slash-skill-gesture` / `web-search-assistants` / `workspace-init-fix` / `builtin-mcp-panel` / `pending-dual-channel` 一次通过，`ipc-channels` 首跑撞启动期视口收敛超时、复跑 4/4 通过——环境抖动非代码问题）；两条 typecheck（`tsc -p tsconfig.node.json`、`vue-tsc -p tsconfig.json`）全绿。测试面变更：新建 `tests/unit/mcp/builtin-mcp-protocol.spec.ts`（内存流驱动 stdio 协议）、`builtin-mcp-entrypoints.spec.ts`（入口 mock + 动态 import 覆盖 fail-closed 与装配透传）、`tests/unit/fs/agent-presets-format.spec.ts`、`tests/unit/agent/agent-presets{,-extra}.spec.ts`；`settings-prompts.spec.ts` 重写为 agent-presets 契约；`session-manager-fork.spec.ts`/`ipc/agent*.spec.ts` 补 `releaseRetainedSession` 用例；e2e 夹具新增 `tests/e2e/helpers/agent-presets.ts`（写官方条目 YAML，真实模型用例可保留出厂人设）。

### 第五波：CLI 全等价面 + Escape 仲裁收口（已落地，2026-10-18）

> 历史记录：本段 CLI 的「人工闸 `--gate`」实现已被 Pipeline 2.0 整体退役（现为无人值守，停跑只经 `pause|resume|abort|retry-failed`）；保留原文仅用于追溯当次改动。

- **CLI GUI 全等价面**（用户口径：CLI 与 GUI 全等价）：命令面在 `config`/`novel`/`skills`/`run` 之外补齐——
  - `novel export <id> [--out <路径>] [--force]`：整书单 txt（复用 `fs/book-export.ts` 的 `collectBookChapters`/`writeBookTxt`，与目录树「整书导出」同一装配），缺省输出 `<当前目录>/<书名>.txt`，已存在需 `--force`，目录目标/空正文/未知书各有中文拒绝。**实测**：对工作空间真实小说导出 134 章成功。
  - `novel import <路径...> [--agent <id>] [--json]`：与列表页弹窗「确定导入」**完全等价**——`resolveImportSources` 校验绝对路径 → `registerImportIntent` 按 `agent:<id>`（与随后对话轮同键）登记来源授权 → 以 `novelImport.assistantTemplate` 起全局助手一轮对话；代理经列表域裁决（`agentLabels() ∪ 自定义注册表` + `assertAgentScopeForList`），授权门禁先于会话装配。
  - `pipeline list|run|runs|status`：定义清单/最近运行/状态查询（内存态优先）；`run` 走 `compilePlan` + `Engine.begin`，headless 宿主面只消费 `register/unregisterBackgroundCwd` 与 `getWebContents().send`（引擎推送桥到 CLI 输出：人类可读进度行默认、`--json` 全量 NDJSON 含正文增量）；人工闸 `--gate continue|retry|abort` 预置决策，交互终端询问放行（回车=继续）、非交互自动中止并给出提示；Ctrl+C 首次 `handle.abort()`、再次强退（130）。
  - **交互式 shell（REPL）**：无命令且终端交互时进入（一行一条命令、`help`/`exit`/`quit`、`tokenizeCliLine` 引号分词、命令失败只打印原因不退出）；文案真源 constants `cli` 段（prompt/replBanner/replExit/人工闸两态提示/中断提示）。`scripts/cli/inkmind.mjs` 在父进程 TTY 时注入 `INKMIND_CLI_INTERACTIVE=1`——Electron 为 GUI 子系统进程，宿主下 `stdin.isTTY` 探测不可靠。**输入侧实现事实**：Electron 主进程的 `process.stdin` 流在 Windows 上不可用（挂监听即读到 EOF），行读取器改为在 fd 0 上 `readSync` 直读并自行分行（`main/cli-console.ts`：阻塞读到回车、EAGAIN/EWOULDBLOCK/EINTR 短暂 sleep 重试保事件循环、`StringDecoder` 跨块多字节安全、EOF 残行只返回一次、提示符走 CLI 输出通道）；实测「管道 stdin → node 启动器 → Electron」链路逐行读取正常。
  - **打包产物控制台可见性**（`main/cli-console.ts`）：CLI 模式关硬件加速（`app.disableHardwareAcceleration()`，与已开桌面端共享 userData 时 GPU 缓存报错不再污染输出）；Windows 下探测 fd 1 不可写时 best-effort `AttachConsole(ATTACH_PARENT_PROCESS)` + `CONOUT$` 接管输出，任一环节失败静默回落 `process.stdout`（「双击」无控制台可挂仍为平台边界，已在根 AGENTS.md 说明）。
  - 顺带清理：`UnitRunContext.windowManager` 死字段删除（无消费方，headless 宿主面更小）。
- **Escape 仲裁收口（用户口径：编辑区交互余项）**：全窗口 document 级 Escape 监听收敛为唯一分发器 `renderer/utils/escape-layers.ts`——各浮层/面板以 `registerEscapeLayer(close)` 注册关闭层（栈序=注册序，`close()` 返回是否实际关掉了东西），分发器自栈顶向下取第一个 true 的层并 `preventDefault`+`stopImmediatePropagation`（**一次按键只退一层**）；宿主兜底层在 `EditorLayout`（右键菜单 → 全局搜索 → 版本对比标签）。迁移清单：命令面板（打开期间注册/关闭注销）、画布与文件标签右键菜单、流水线抽屉、导图拖拽取消、时间轴拖拽取消、关系图（清搜索词→关详情，输入类焦点让位）、悬浮写作助手（模态内让位、输入区首次 Esc 仅 blur）；元素级焦点表面（搜索框/斜杠菜单/CodeMirror/时间轴选中）保留自身 `@keydown` 并统一补 `preventDefault`，分发器据 `defaultPrevented` 让位；IME 组合期与非 Escape 键由分发器统一跳过（各组件各自的 IME 分支删除）。旧「preventDefault 级联」注释与逐组件文档同步改写；新增硬约束写入根 AGENTS.md §4（**新增任何 Escape 行为一律注册层，禁止再挂 document/window 级 Escape 监听**）。
- **版本历史快捷键**：`Ctrl+Alt+V` 展开/折叠版本历史底栏（与底栏折叠按钮同一 `toggleTimeline` 编排；命令面板打开期间由既有守卫早退）；底栏折叠按钮 title 同步标注快捷键。
- **测试**：`tests/unit/main/cli.spec.ts` 扩至 28 用例（export/import/pipeline 全命令面 + SIGINT 分支 + 人工闸四态 + REPL 分派/分词/EOF/非交互语义）、`tests/unit/main/cli-console.spec.ts`（12 用例：早退/接管/还原/降级/缺省依赖面 + fd 0 行读取全分支）、`tests/unit/renderer/utils/escape-layers.spec.ts`（5 用例：栈序/回退扫描/让位面/消费面/绑定面）。
- **测试与验证（第五波收口）**：两条 typecheck（`tsc -p tsconfig.node.json`、`vue-tsc -p tsconfig.json`）全绿；unit 全量 **425 文件全绿**，覆盖率门禁认证运行**通过**——逐文件行+函数 100%，4 个构造不可达豁免（行 13 处 / 函数 2 个），总行 99.94% / 函数 99.96%；集成全量 29 通过 + 4 真实模型车道按环境跳过（214 用例通过）；e2e 定向批 **8 套 61 用例全绿**（character-graph / mindmap-editor / command-palette / global-search / tree-search-keynav / pipeline-templates / slash-skill-gesture / timeline-editor），其中 `tree-search-keynav` 的「Escape 清空」与 `character-graph` CG-22 的画布键盘直接钉住 Escape 仲裁行为。**CLI 真实冒烟**：`version` / `--help` / `config path`（真实工作空间路径清单）/ `novel list` / `novel export`（134 章整书导出成功）/ `pipeline list`（干净 JSON，GPU 噪音消除）/ `pipeline runs` / REPL 管道链路（`version` → `未知命令：bogus` → `exit` 逐行正确，退出码 0）。

### 第六波：文件工具面迁官方 dsh-tool-fs + InkMindFileSystem 提供方（已落地，2026-10-18）

- **read/write 退役，官方工具接管（用户口径：文件编辑/写入尽量用官方基础工具）**：`dsh-tools.ts` 的自研 `createReadTool`/`createWriteTool` 整体删除（含目录清单读取能力——官方 read 只读普通文件，列目录改走 shell）；运行时挂载官方 `@deepseek-ai/dsh-tool-fs`，读上限取出厂常量（新增 `limits.readLimit`/`readMaxLineLength`/`readStreamMinSize`，与既有 `readMaxBytes` 一并传入官方 Config）；`edit`/`read_image` 随官方套件注册但出厂不绑定（绑定表未列 → guard 拒绝、模型不可见；`read_image` 仅在 attachments 已挂载时注册，本仓已挂）。工具名与参数名（`file_path`）不变，`agent-instructions` 的 touch 检测继续命中。
- **宿主策略层 = `InkMindFileSystem`（`src/main/agent/inkmind-fs.ts`，官方 `LocalFileSystem` 的子类，经 `ctx.fs` 注册）**：官方 fs 契约的方法内完成全部产品执法（单一真源 = 抽取后的 `agent/fs-access.ts`）——
  - `resolve`：读范围三段顺序（绑定技能包资源 → 本轮 grant → cwd 围栏 + `.inkmind` 黑名单）与迁移前逐字同口径；围栏违规按写/读合并文案抛 FsError；非代理调用（无调用上下文：agent-instructions 等插件读文件）原样委派本机后端。
  - `readText`/`streamText`：grant 目标走 read 授权通道（授权链内自有上限与失效复核），失败按「临时读取授权失效」上抛；技能资源与常规文件走本机后端。
  - `writeText`：cwd 内写 + 写执法链（浮窗目标锁定 / `.inkmind` 黑名单 / StatusStore 文件锁）+ 正文改道（改写会话例外）+ 选区装配 + **直写车道 `identity.onWrite`**（writeAgentFile：任务基线 CAS、版本快照、文件变更广播全链不变）；grant/技能等 cwd 外目标由围栏天然拒绝（外部授权只读）。返回值满足官方契约（operation / version / before / after），before 受 `diffBasisMaxBytes` 上限。
  - `editText`：官方字面替换语义逐字移植（LF 归一匹配、唯一命中或 `replace_all`、`FS_EDIT_NOT_FOUND`/`FS_AMBIGUOUS_EDIT`、行尾风格保持），替换结果整体经同一 `onWrite` 车道落盘——编辑与写入共用同一版本快照与广播出口。
- **调用上下文桥 `agent/fs-context.ts`**：官方提供方方法签名不带 actor——identity 经三条通道回读：dsh 工具 guard（分发前置）、`tools/execute` waterfall（覆盖信号被策略包装替换的形态）、`fs/write-intent`/`fs/edit-intent` 的目标对象关联（写入类兜底）；WeakMap 无泄漏。读路径无 actor 的残差窗口收敛于三通道覆盖全部真实工具分发。
- **代理作用域 write 引导段**：官方 write 的全局 `tool:write` 段文案声称「默认 fs-observation-policy 要求先读后写」（本产品未挂该策略），由 `mountAgentWriteHint` 在各代理作用域注册同名遮蔽段换成真实口径（覆盖先读、只写文件域内、正文走章节事务）。
- **e2e 抓出的两条提供方语义修正**：①官方插件与工具常以**绝对路径**进 `ctx.fs`（agent-instructions 的项目根标记探测等）——`resolve` 现按 cwd 包含性先把 cwd 内绝对路径归一为相对再走执法链，cwd 外的绝对路径统一按外部裁决（不泄漏路径形态内部错误）；②`.inkmind` 黑名单改为**宽进严出**——`resolve` 放行配置路径的存在性探测（插件要 stat 项目根标记；硬拒会把探测打成会话级失败，dsh-stack S3/S4 全链抓出），内容读取（`readText`/`streamText`/`readBytes`/`readByteRange`）与写入（写执法链）仍在各自闸门拒绝。
- **清理**：`UnitRunContext` 时代的写工具测试面整体迁移——删除 `dsh-tools-task-read.spec.ts`/`dsh-tools-skill-resource.spec.ts`（并入新 spec）、各 extra 规格中的 read/write 用例块移除；`import-chain` 脚本与 e2e 弹窗导入脚本的 write 回执解析改为官方 `<path>…</path>` 信封（并按首段小说目录剥前缀给 import_place 的小说相对 planPath）。
- **测试**：新增 `tests/unit/agent/inkmind-fs.spec.ts`（32 用例：resolve 执法/grant 路由/writeText 全链/editText 官方语义/调用上下文桥/fs-access 守卫与容错——真实临时文件系统 + 真实 Cordis Context）、`tests/unit/agent/fs-context.spec.ts`（2 用例）；集成 `task-read-grant.spec.ts` 重写为提供方驱动；`dsh-runtime-extra.spec.ts` 补 `tools/execute` 挂钩与过期 web 重挂用例；`dispose()` 的 `webHostCtx` 复位前移到首个 await 之前（排队中的 web 重挂微任务立即判过期，消除拆除窗口内重挂死栈的竞态）。**测试与验证（第六波收口）**：unit 全量 **425 文件 / 8846 用例全绿**（当时另有免费通道 worker 用例曾在并发构建负载下超时，该功能现已移除）；覆盖率门禁认证运行**通过**（逐文件行+函数 100%，4 个既有豁免，总行 99.94% / 函数 99.96%）；集成全量 **29 通过 + 4 真实模型车道跳过（214 用例）**；两条 typecheck 全绿；e2e 定向 **34/34 全绿**（`dsh-stack` 全链含 S3 技能/S4 子代理/S6 联网/S7 MCP/S9 选中文件、`global-assistant-panel` 含弹窗导入三工具链与确认卡、`batch-generate`、`floating-assistant-loop` 含选区改写与文章重写）——read/write 走官方工具后 mock 脚本与断言同步迁移，**两条提供方语义修正直接由该批全链抓出**（绝对路径归一、`.inkmind` 探测宽进严出）。

### 第七波：Harness profile 原生化（官方 loader 引导，已落地，2026-10-18）

- **工作空间内官方形态 harness**：`<DSH_HOME>/profiles/desktop`（harness home = 工作空间根，与 attachments 同源）由 `src/main/agent/harness-profile.ts` 随引导就绪——profile manifest（`dsh.profile.bundles: ['inkmind.bundle']`，仅首建，用户可增删）+ **用户覆写层 `cordis.patch.yml`**（官方补丁格式：按 id 覆写/停用条目；仅首建，之后归用户所有）+ profile 根 `cordis.yml`（Loader 拥有，每次引导重写）。**组合包 `inkmind.bundle` 三件套**（package.json / cordis.patch.yml / 条目插件 lib/index.js）由同模块按源码内容差分生成到 `profiles/desktop/node_modules/`（改行为 = 改源码重新构建；手改会被下次引导抹平——与内置 MCP 同口径）。条目插件经 `globalThis.__inkmindHarnessBridge` 回调宿主，**缺失注入即 fail-closed**（组合包不可被其它宿主独立引导）。
- **引导链全部走官方构件**（`@deepseek-ai/dsh-app-boot`，新增为直接依赖）：`loadProfileDirectory`（应用自有 profile 通道，解析组合包补丁层与用户层）→ `createRuntimeResolution` + `PluginPackages`（安装包解析面，随 prepare 钩子在条目装载前提供）→ `readProfilePatches`（组合包层 → 用户层 → home 层序）→ 官方 `boot()`（与官方 `runProfile` 同一 Loader/boot 实现）。`DSH_HOME` 在引导入口显式落工作空间（环境隔离：绝不落到用户主目录 `~/.dsh`）。**条目即生命周期**：InkMind 的组合与后接线全部构建在 `inkmind-harness` 条目插件的作用域内——用户层停用该行 = 整树下线（引导 fail-closed 中文拒绝），根 fiber 释放即整树收口（运行时 dispose 走同一释放句柄）。
- **对官方 `runProfile` 的两点刻意偏离（有据）**：①不装 fail-loud（其 `unhandledRejection/uncaughtException → process.exit(1)` 对 GUI 主进程不可接受，进程生命周期由宿主自管）；②不启用 `dsh-hmr`（热卸载整个 harness 会把在跑会话连根拔起；配置变更经工作空间迁移/重启引导，用户层文件按官方格式保留供排障与后续条目扩展）。
- **Loader 原生化连带修复（集成/e2e 全链抓出，均属真实缺陷）**：①`fiber.update` 在 Loader 树下对 active fiber 会**重启整条 fiber（apply 重跑）**——provider 就绪收口改为 `fiber.await()`（`mountProviderReady` 与 web 栈挂载 helper 同款；配置校验仍由 cordis 启动期 schema fail-closed）；②Loader 把**条目 id 经上下文链贯穿整棵子树**；当时内嵌免费适配器与官方 pi-ai 的模型发现命名空间竞争及分权机制，现已随免费通道整体移除；③**宿主侧组合作用域 ctx 读服务必须走 `ctx.get`**：cordis 的属性访问沿 fiber 链解析（链上需有该服务的提供者或注入者），旧结构里宿主持有的是 runtime-less 根 ctx（属性访问走全局回退，`ctx.tools` 一直能用），Loader 原生化后宿主持有的是 harness 条目插件的作用域 ctx（链上没有 tools/agents 的提供者）——`webHostCtx.tools` 与 `ctx.agents` 以 `cannot get property "tools" without inject` 让**每一轮对话在会话装配期即失败**（e2e 全聊天面假红；集成侧因 compaction-auto 无身份会话不取工具清单而漏网）。修复：新增 `hostTools()`（`ctx.get('tools')` 单一读取口）与子代理身份桥的 `ctx.get('agents')`；纪律入 AGENTS.md「Loader 纪律」。
- **测试与验证（第七波收口）**：新增 `tests/unit/agent/harness-profile.spec.ts`（7 用例：profile 就绪/用户产物不覆盖/组合包差分重写/锚点解析/构件调用序与 prepare 三提供/桥驱动/失败面四态）（当时另有免费适配器发现命名空间用例，现已随功能移除）；`dsh-runtime-extra.spec.ts` 扩至 215 用例（官方 boot 桩按 prepare→桥→收树时序驱动、壳驱动模式与回滚拆除、工具服务畸形桩）；unit 全量 **427 文件 / 8860 用例全绿**；覆盖率门禁认证运行**通过**（逐文件行+函数 100%，4 个既有豁免）；集成全量 29 通过 + 4 真实模型车道跳过（214 用例）；e2e 定向全绿 **24/24**（`dsh-stack` S1–S9 全链 / `floating-assistant-loop` A1–F2 / `batch-generate` B1–B2——真实官方 loader 引导 + 全部对话面（当时包含内嵌适配器，现已随免费通道移除）；首轮失败即上节③「宿主 ctx 属性访问」缺陷的现场取证，修复后复跑全绿），另加测 `global-assistant-panel` / `pending-dual-channel` / `slash-skill-gesture` 三套件 **22/22** 全绿（对话面全链回归）。

### 已知余量

（无。文档开头的 7 条目标与全部七个波次均已落地（每波落地事实见上）；唯一记录在案的刻意偏离 = 第七波「对官方 runProfile 的两点偏离」，均给出理由与保留面，不构成待办。）

### 计划全量审计（「计划 ↔ 源码」逐条比对与功能缺失反向对账，2026-10-18）

- **审计规格**：新增 `tests/unit/refactor-0.9.0-audit.spec.ts`（19 用例）——把本文档七波落地事实编码为可重复执行的源码断言：存在面（新文件/新 API/常量段/IPC 通道/构建与打包接线）、删除面（移除的旧文件与标识不得复辟）、接线面（官方 loader 引导链、Loader 纪律 `ctx.get`/`fiber.await`、Escape 仲裁收口、官方文件工具挂载）、**反向对账**（当时 190 个 IPC 频道在 main 与 preload 双侧零断链——哨兵按 constants 全量动态遍历不写死数目，频道数随后续迭代增长、断言恒对当前全量生效；工具绑定零死项——全部绑定名可溯源至我方工具工厂/官方工具名/常量词表、直写车道撤销安全网入口存在）、**依赖面**（src 导入的全部 `@deepseek-ai/*` 包必须显式声明）与文档自洽（七波「已落地」标记、已知余量为无）。
- **审计抓出并修复的真实缺陷**：`@deepseek-ai/dsh-tool-fs` 被 `dsh-runtime` 直接 import 但未在 `package.json`/锁文件声明（此前靠构建内联打包与 node_modules 残留"侥幸可用"，全新安装会缺包）——补入 dependencies `0.2.0-rc.2` 与锁文件条目（含其传递依赖 `dsh-util-code-language`），该包由此回到与其余官方插件一致的"外部化加载"形态；重建产物 + `dsh-stack` 全链 e2e 复验 **9/9 通过**。顺带清理：`harness-profile.ts` 四个无外部消费的导出降级为模块内声明。
- **功能缺失专项结论**：逐类核对「移除 ↔ 替代物」全部齐全——用户变量 → 写作参数（章节字数）+ 技能门控链收敛；`prompts.jsonc` → 官方组合条目 `agent-presets.yml` + 「代理配置」面板；自研 read/write → 官方 `dsh-tool-fs` + `InkMindFileSystem`（目录清单能力由出厂授予全部代理的 shell 承担）；内置 MCP 物化脚本 → 应用自有构建产物 + 宿主注入；提案队列 → 直写车道 + 撤销安全网（聊天卡「恢复此版本」/任务级批量恢复/「回滚本次落盘」，审计规格钉住）；悬浮窗历史/问答卡/回退按设计移除。逆向核对全部闭环：IPC 频道 main×preload 双侧零断链（审计时点 190 个，哨兵动态遍历、恒对当前全量生效）、工具绑定零死项（全部可溯源）、设置导航 18 面板由编译期 `Record<SettingsPanel>` 穷尽保证（漏配即编译失败）、Escape 唯一分发器与全局监听函数体零 Escape 处理。**记录的边界（非回退缺失）**：CLI 面向 config/novel/skills/pipeline/run/REPL 的控制面（设置管理、会话管理、命令面、批量生成、图片、版本历史等未纳入 CLI，属交付面边界）；dsh-hmr 未启用与 fail-loud 不装（第七波两点刻意偏离）；Windows 打包产物「双击」无控制台可挂（平台边界）。
- **审计轮抓出的测试确定性缺陷（已修复）**：覆盖率插桩下的并发运行中 `tests/unit/ipc/license.spec.ts` 的「在线激活」用例曾单例失败（普通全量与隔离复跑均绿）——根因 = 该用例的在线激活后台核验收口链未给确定性桩（无 `verify` 桩走真实网络等待），在途链跨用例残留时其快照对比读到重置/重激活状态、以「已变化」迟到补广播，污染后续用例共享的广播计数器。修复：后台核验链改为确定性桩（`unreachable`）并在用例内排空（等待「激活同步 + 后台同步」两处收口），契约断言（无变化不补广播 = 计数 1）保持不变——测试脆弱性修复，产品收口逻辑无需改动。最终认证：全量单测 **428 文件 / 8879 用例全绿**；覆盖率门禁认证运行**通过**（逐文件行+函数 100%，4 个既有豁免）。


