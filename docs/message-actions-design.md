# 消息操作重设计：回退 / 编辑 / 重新生成 / 分支 / 复制 + 文件影响设计

> **状态：已落地（2026-10-19）。** 单测/覆盖率/构建与定向 e2e（`chat-message-actions.spec.ts` MA-1..MA-10、`pending-dual-channel`、`floating-assistant-loop`）全绿；口径归位到 `AGENTS.md` §3.4/§5，本文件保留为执行记录。
> 执行会话须知：动手前先读仓库根 `AGENTS.md`（硬约束、常量纪律、孤儿代码必删、分端测试纪律、覆盖率门禁 100%、文档单一真源纪律）。本文件承载**细节规格**；执行完成后，把摘要写回 `AGENTS.md` §3.4 的对应 bullet（草案见 §10），使 AGENTS.md 保持「每规则只写一处」的真源地位。
>
> 本文件相对 `docs/refactor-0.9.0-harness-native.md` 第二波（fork 回退）是一次**交互层重做**：机制（官方 session fork / 前缀种子 / 链式回退）不变，动作集、入口位置、输入框回填、文件影响处理全部按本文执行。

---

## 0. 一句话总览

用户消息上提供 **复制 / 编辑 / 重新生成 / 回退 / 分支** 五个动作（悬停操作条 ⇄ 右键菜单同源）；助手消息只提供 **复制**（不含深度思考）。「回退 / 编辑 / 重新生成」就地截断当前对话（后续历史消失），其中 **回退与分支把这条提示词回填到输入框**；「分支」新建会话（前缀 = 这条之前的所有记录）、自动切换、提示词回填到新会话输入框，原对话与文件完全保留。凡被丢弃的轮次含**版本化文件写入**时，弹「文件影响面板」：默认一并回滚这些文件（可在版本历史中再恢复），或选择仅丢弃对话（文件保留）。

---

## 1. 设计原则（执行时不得违反）

| # | 原则 | 落地要求 |
|---|---|---|
| P1 | 动作只从**用户消息**发起 | 编辑/重新生成/回退/分支仅出现在用户气泡；助手消息只有复制 |
| P2 | 对话动作**不隐式改写工作区** | 文件回滚是显式选择（面板），绝不静默执行 |
| P3 | 影响可见、可逆 | 有落盘才弹面板；回滚走版本仓库（可再次恢复）；冲突自动降级 |
| P4 | 视图截断 ≠ 磁盘销毁 | 对话截断只改可见视图与下一个会话种子；dsh 旧日志、版本历史、原会话产物全部保留 |
| P5 | 对话是上下文，文件是真相 | 分支不改写任何文件；文件回滚只发生在「就地丢弃」族动作且经用户确认 |
| P6 | 一次写完、不留兼容层 | 被替换的旧机制（见 §8）整体删除，不保留兼容代码与死分支 |

---

## 2. 术语

- **就地丢弃族**：回退 / 编辑 / 重新生成——在当前会话内截断到目标消息之前，后续轮次从可见对话消失。
- **分支（在新对话中分支）**：新建一条会话，前缀 = 目标消息之前的全部记录（含思考/工具/回复），源会话不动，自动切换到新会话。
- **回填（prefill）**：把目标用户消息原文写入输入框草稿（可删、可改、不自动发送），输入框聚焦、光标置尾。
- **被丢弃范围**：目标消息索引起的全部可见消息（`messages[index..]`，含目标消息本身）。
- **版本化写入**：消息 `fileChanges` 中带非空 `versionId` 的落盘条目（版本仓库管辖的写入）。

---

## 3. 动作设计（规格）

### 3.1 动作集与入口

**用户消息**（hover 操作条与右键菜单同源；文案见 §7.7）：

| 动作 | 菜单键 | 行为一句话 |
|---|---|---|
| 复制 | `copy` | 复制该条原文（用户输入） |
| 编辑 | `edit` | 气泡就地变为编辑面 → 「重新发送」= 就地丢弃 + 以新文本自动重发 |
| 重新生成 | `regenerate` | 就地丢弃 + **以原文自动重发**（生成新回复；不占用输入框） |
| 回退 | `rewind` | 就地丢弃（不重发）+ **提示词回填输入框** |
| 分支 | `branch` | 新建会话（前缀 = 这条之前）+ **提示词回填新会话输入框** + 自动切换；源会话不动 |

**助手消息**：仅 `copy` —— 复制 `message.content`（全部非思考正文；**排除**深度思考/推理、工具卡、文件卡、子会话内容）。助手消息上的「文件变更卡」（恢复此版本 / 回滚本次落盘）保留，属文件维度入口，不属于消息动作。

### 3.2 逐动作五维影响矩阵

| 动作 | 可见对话记录 | dsh 会话上下文 | 会话历史条目 | 磁盘文件 | 输入框 |
|---|---|---|---|---|---|
| 复制 | 不变 | 不变 | 不变 | 不变 | 不变 |
| 编辑 | 该条及其后消失 → 新文本 + 新回复原位重现 | 切片到该条之前 + 新文本开新一轮（新持久键） | 同条目覆盖（首条被改时标题随之更新） | 有版本化写入 → 弹面板；回滚则写回写入前内容，否则保留 | 不变（编辑面在气泡内） |
| 重新生成 | 该条与其后消失 → 同文本 + 新回复原位重现 | 切片到该条之前 + 同文本开新一轮 | 同条目覆盖 | 同上 | 不变 |
| 回退 | 该条及其后消失（就地） | 切片到该条之前（下次发送时消费；边界 = 空前缀时等价重置） | 同条目覆盖；截到空时条目撤下、首次发送后重建 | 同上 | **回填原文**（草稿） |
| 分支 | 切到新会话：前缀 + 空输入 → 发送后追加 | 新会话键 + 前缀种子；源会话原样保留 | 新增条目（首次发送后入索引，与「新建会话」同口径）；原条目保留 | **完全不动** | **回填原文**（新会话输入框） |

分支形态示例（用户原文）：

```
对话： 用户输入1 / 深度思考1 / 模型输出1 / 用户输入2 / 深度思考2 / 模型输出2

分支用户输入1 → 新会话无记录；输入框 = 用户输入1（草稿）
分支用户输入2 → 新会话记录 = 用户输入1 / 深度思考1 / 模型输出1
               输入框 = 用户输入2（草稿）
```

### 3.3 输入框回填规格

- **触发**：仅 `回退`（当前会话输入框）与 `分支`（新会话输入框）。
- **内容**：目标消息 `content` 原文（不 trim、不加工）。
- **行为**：覆盖输入框当前草稿（动作语义就是「把这段话还给你」；被覆盖的草稿是未发送临时内容，属明确取舍）；输入框聚焦、光标置尾；单次消费（同文本重复触发靠 `seq` 递增，沿用现有 prefill 通道）。
- **不自动发送**：回填只是草稿，用户可改可删可重发。
- **通道**：
  - 右栏（小说窗口）：复用 `useChatStore().requestPrefill(text)`；`EditorLayout` 已有 watch 会在收到请求时展开右栏，`ChatInput` 已有的 `consumePrefill` 负责填充并聚焦。
  - 全局助手（列表窗口）：**现状没有 prefill 通道，需要新建**（见 §7.5/7.6）：store 加 `prefillRequest/requestPrefill/clearPrefill`，`ChatInput`/`ChatComposer` 加 `prefillRequest` prop 与 `prefill-consumed` 事件透传。

### 3.4 忙判定与置灰

- **store 新增**：`actionInFlight`（动作执行期间真，防连点/防重入）。
- **UI 门控**：store 暴露 `actionBlocked = computed(() => actionInFlight || hasActiveChat || commandInFlight)`（chat store 含 `commandInFlight`；globalAssistant store 无命令面，只有前两项）。
- **表现**：`actionBlocked` 为真时，四个动作的悬停按钮小时出现在 DOM 但**置灰**（`n-button :disabled` + `title = busyTitle`）；菜单项置灰（`disabled: true, title = busyTitle`）。`复制`不受影响。
- **双保险**：store 侧仍保留守卫（busy 时警告 `uiMessages.forkBusy`/`aiMutexBusy` 并拒绝），UI 置灰只是第一道。
- 悬浮窗助手不提供任何消息动作（保持 `forkEnabled=false` 语义）。

### 3.5 首条消息

第一条用户消息**全部动作可用**（不再有「之前没有内容」的禁用）：

| 动作 | 首条消息语义 |
|---|---|
| 回退 | 清空当前会话（截到空、转录条目撤下）+ 回填原文 |
| 分支 | 新建空会话 + 回填原文（自动切换） |
| 重新生成 | 清空（空前缀重置）+ 以原文自动重发 |
| 编辑 | 清空 + 以内联编辑后的新文本自动重发 |

实现无需特判：主进程 fork 的空前缀边界（`boundary = -1`）已支持（见 §6 现状盘点）。

### 3.6 会话历史细节

- **分支后自动切换**：`sessionId` 换到新会话键（localStorage 持久），转录槽写入前缀，历史索引同步刷新；原对话条目原样保留、可随时切回。
- **空分支（分支首条）**：首次发送前不占历史索引条目（与「新建会话」一致）；草稿不回填进转录。
- **就地丢弃**：同条目覆盖转录；编辑第一条时标题随首条内容更新（`saveSessionRecord` 现有行为）。
- **dsh 旧日志**：所有动作都不删除磁盘上的持久会话产物（删除只发生在历史条目被删除/清空/容量淘汰时，走 `clearSession`，现状不变）。

---

## 4. 文件影响设计（核心章）

### 4.1 问题

就地丢弃族把轮次从**视图**中移除，但那些轮次用 `write`/章节事务写过的文件仍在磁盘上，而新上下文（fork 种子）不知道这些写入发生过——「上下文里不存在的既成事实」会让后续轮次基于错误前提推理。同时，消息上的文件变更卡随视图截断一起消失，用户失去该轮的回滚入口。

### 4.2 决策（与主流对齐）

| 方案 | 结论 |
|---|---|
| 永不回滚（纯上下文） | ✘ 丢弃内容残留、上下文与文件失配 |
| 总是回滚 | ✘ 回退常因上下文原因使用（跑偏/过长），静默销毁仍想保留的写作成果 |
| **有版本化写入才弹影响面板（采用）** | 对齐 Qoder（默认恢复对话+文件，确认前显示「将还原 N 文件（+x −y）」）与 Claude Code（无落盘时不显示代码选项）；无落盘零打扰 |

补充决策：
- **面板默认项 = 同时回滚文件**（主流默认；回滚本身可经版本历史再次恢复；dirty 缓冲先落盘保护、磁盘漂移自动 force 并先记保护版本）。
- **分支永不回滚、永不弹面板**：文件是两个会话共享的工作区真相，分支回滚会把源会话的成果一起毁掉。
- **列表窗（全局助手）无法安全回滚**（无编辑器缓冲 flush/刷新链，现状对消息卡就是「指引到小说窗口」）：面板降级为信息+「仅丢弃对话」，附说明（`impactGaNote`）。

### 4.3 影响面板规格

**触发条件**：动作 ∈ {回退, 编辑, 重新生成} 且**被丢弃范围**内存在版本化写入（`fileChanges` 中 `versionId !== ''` 的条目）。分支与复制不触发。

**组件**：新建 `src/renderer/components/chat/MessageImpactDialog.vue`（naive-ui `n-modal`，`preset="card"`，`:mask-closable="false"`；Esc/关闭 = 取消；弹层自身处理 Esc，符合 Escape 仲裁「元素级焦点表面自行处理」的口径，执行时验证一次「一次按键只关一层」）。

**内容**（文案键见 §7.7）：

```
┌─ 丢弃这些对话？ ───────────────────────────────────────────┐
│ 将丢弃 5 条对话消息；其中 2 个文件有版本化写入：            │
│  正文/0001-开端.txt            +120 / −8                    │
│  设计/角色设计/林霄.md          +30 / −2                    │
│                                                             │
│  (•) 同时回滚这些文件的改动（回滚本身可在版本历史中再次恢复）│
│  ( ) 保留文件改动，仅丢弃对话                                │
│                                                             │
│                        [取消]  [确认]                       │
└─────────────────────────────────────────────────────────────┘
```

- 列表为**展示聚合**：按 `filePath` 汇总 `addedLines/removedLines`，保持首次出现序。
- 单选组：`rollbackAvailable=false`（列表窗）时隐藏两个选项、只显示 `impactGaNote`，确认按钮文案仍为「确认」（语义 = 仅丢弃对话）。
- 确认后**面板立即关闭**，执行「文件回滚 →（等待完成后）对话动作」；执行期间 `actionInFlight` 置灰所有动作入口。
- 取消（按钮或 Esc）= `cancelPendingImpact()`，不执行任何动作；编辑场景取消后保持在编辑面（不清空用户已输入的新文本）。
- 对话框 testid：`impact-dialog` / `impact-rollback-option` / `impact-keep-option` / `impact-confirm` / `impact-cancel` / `impact-file-<index>`。

### 4.4 回滚执行语义（与版本仓库现实现对齐，不得自行发明）

- 执行序：**逆时间序**（最新消息 → 最旧消息；同一条消息内 `fileChanges` 逆序）。同一文件多次写入时，该顺序保证最终落到「最早一次写入之前」的内容，且每一步的漂移校验都对得上。
- 单步语义（复用 `window.inkmind.agent.rollbackVersion`，与现有单文件/批量回滚链完全同源）：
  1. 先 flush 该文件的脏编辑缓冲（小说窗口有编辑器时）；
  2. 非 force 回滚（写入该次写入前内容）；磁盘相对版本记录漂移 → force 重试（先落保护版本再覆盖）；
  3. 仍失败（文件被占用等）→ 跳过该项，继续其余项。
- **新建文件**：其「写入前内容」为空串 → 回滚后文件存在但为空（与 `tests/integration/real-file-write.spec.ts` 既有契约一致；**不删除文件**）。
- 结果提示：全部成功 → 复用 `ui.versionHistory.rollbackBatchDone`（「已恢复 {restored} 个文件」）；有跳过 → `rollbackBatchPartial`；选择「保留文件」→ `impactKeptFiles`。
- 回滚失败不阻断对话动作：回滚整体异常时给错误提示，随后照常执行对话动作（两者独立结算，各自如实报告）。

### 4.5 双宿主差异

| | 小说窗口（右栏） | 列表窗（全局助手） |
|---|---|---|
| 面板 | 完整（默认回滚） | 降级（信息 + 仅丢弃对话 + `impactGaNote`） |
| 回滚执行器 | `EditorLayout` 注册（flush 脏缓冲 + force 重试 + 树/版本视图刷新） | 不注册（`fileRollbackAvailable=false`） |

### 4.6 兜底

- 选「保留文件」后：提示「N 个文件的改动已保留，可在版本历史中回滚」。
- **版本历史（编辑器底栏 Ctrl+Alt+V）按文件独立存在**，不随消息消失——被丢弃轮次的写入永远可按文件找回。
- 回滚本身产生新的版本记录（`operation: 'rollback'`），因此可再恢复。

---

## 5. 参考分析（研究结论，供理解与评审）

| 软件 | 入口 | 对话 | 文件 | 提示词回填输入框 | 分支/新建会话 |
|---|---|---|---|---|---|
| **deepseek-harness（dsh）** | 助手回复尾部（TurnTail `onBranch` → `forkAt(turn/end seq)`） | fork 出子会话携带前缀、源会话保留并自动打开子会话 | **无文件回滚概念**（源码无 checkpoint/revert） | ✗（空子会话） | ✔（本设计沿用其会话 fork 机制） |
| **Claude Code** `/rewind` | 检查点 = 每条用户提示 | 恢复对话 / 恢复代码 / 两者 | 仅跟踪文件工具编辑；无落盘时不显示代码选项；跳过符号链接 | **✔「恢复对话后原文回到输入框」** | ✗（有 Summarize from here） |
| **Qoder CLI** `/rewind` | 检查点 = 用户消息 | **默认恢复对话+文件**，可仅对话/仅文件 | 确认前显示「将还原 N 文件（+x −y）」；无落盘时明确提示 | （文档未明示） | ✔ 会话分支 =「从过去岔出新路」，原会话保留 |
| **OpenCode** `/undo` `/redo` | 会话命令 | 撤销末条用户消息及其后回复（视图移除；durable history 保留）；运行中拒绝 | **默认一起回滚**（git 快照）；`/redo` 反悔；新提示词发出后隐藏消息永久删除 | **✔「提示词放回 composer」** | ✗ |
| **VS Code Copilot** | 每条请求 Restore Checkpoint | 不清对话 | 恢复受影响文件快照 | ✗ | ✗ |

本设计的取舍：dsh 的会话 fork 机制（源保留、自动切换）+ Claude Code/Qoder 的「影响可见、范围可选」文件策略 + Claude Code/OpenCode 的「回填提示词」；入口从助手尾部移到用户消息（产品决策，明确偏离 dsh 与主流聊天软件）。

---

## 6. 现状盘点与差异总表（2026-10-19）

### 6.1 已落地（上一轮实现，本次在其上做增量）

- 主进程 `session-manager.ts` 的 `forkSession`：支持 `targetSessionId`（分支——种子登记到新会话键、源会话/待送达/锚点原样保留）与空前缀 `boundary = -1`（重置）；请求带 `mode`（`before`/`after`）。
- 渲染层两 store（`stores/chat.ts`、`stores/globalAssistant.ts`）：`invokeFork` / `settleAfterRewind` / `rewindTo` / `editAndResend` / `branchTo`；`branchTo` 已自动切换 + 同步落盘 + 刷新历史索引；GA 的 `settleAfterRewind` 已改为同步落盘。
- UI：`ChatMessageList.vue`（可用性裁决 + 编辑目标 + 右键菜单状态）、`ChatMessage.vue`（悬停操作条 + 内联编辑面）、`ChatMessageMenu.vue`（Teleport + 钳制 + Escape 层 + 菜单互斥）、`message-menu-items.ts`（键类型）、`utils/chat-copy.ts`（复制单一口径）。
- constants `ui.chatMessageActions`（复制/编辑/回退/分支/重新生成旧文案/菜单几何）；`global.scss` 的 `.ink-context-menu button:disabled`；`uiMessages.fork*`。
- 测试：`chat-message-actions.spec.ts`（消息操作五动作 + 文件影响面板 + 输入框回填）、`pending-dual-channel.spec.ts` 分支用例、`floating-assistant-loop.spec.ts` F1、`session-manager-fork.spec.ts` 分支/空前缀用例、两 store 的 -cov 动作块、`ipc/agent-extra` 与 `ipc/global-assistant` 的 targetSessionId 用例、`chat-copy.spec.ts`。
- 文档：AGENTS.md §3.4/§5、`docs/refactor-0.9.0-harness-native.md` 第二波注释。

### 6.2 差异总表（本次要做的全部变化）

| # | 变化 | 说明 |
|---|---|---|
| D1 | 用户消息新增「重新生成」 | 就地丢弃 + 以原文自动重发；与编辑共用实现（同文本） |
| D2 | 助手侧动作收敛为仅复制 | 删除助手「重新生成」「分支」按钮与相关 plumbing |
| D3 | 回退加输入框回填 | 截断 + 回填 + 聚焦；首条可用 |
| D4 | 分支加输入框回填 + 首条启用 | 删除 `branchNoPrefix` 之分支禁用逻辑；分支后先回填再提示 |
| D5 | 首条消息全部动作启用 | 移除 `index === 0` 拒绝与相关 UI 规则 |
| D6 | 「文件影响面板」全链 | store 计划/挂起态/执行器注入 + 组件 + 双宿主接线 + 语言资源 |
| D7 | GA prefill 通道 | store + ChatInput/ChatComposer 透传 |
| D8 | 忙判定置灰 | `actionInFlight` + `actionBlocked` + 列表/菜单置灰 |
| D9 | after 模式整体退役 | `mode`、`taskTurnEndSeqs`、相关 IPC/测试/注释全删 |
| D10 | `regenerateMessage` 退役 | 助手侧动作删除后无调用方，整体删除（含宿主 handler 与测试） |
| D11 | 锚点裁剪按会话键过滤 | 防「分支会话回退」误删源会话锚点（见 §12.1） |
| D12 | 测试与文档全面更新 | e2e 文件改名 + 用例重写；单测增补；AGENTS.md/refactor 文档同步 |

---

## 7. 实施规格（逐文件）

### 7.1 constants（`apps/desktop/defaults/constants.json` + `src/shared/app-constants.ts`）

- `ui.chatMessageActions` 增/改 §7.7 列出的键；删除 `branchNoPrefix`。
- `ChatMessageActionsConfig` 接口同步增删（新增键全部为 string；几何键保留）。

### 7.2 共享类型与 IPC 契约（`src/shared/types/agent.ts`）

```ts
export interface AgentForkRequest {
  targetId: string
  sessionId?: string
  /** 分支目标会话键（分支到新对话时传；= 新对话的 historyKey） */
  targetSessionId?: string
}
```
- **删除 `mode`**（`before` 成为唯一语义；`after` 无任何调用方）。
- `AgentForkResponse { success: true; boundary: number }` 保留（boundary = 保留前缀闭区间上界，-1 = 空前缀；测试与排障使用）。
- IPC handler（`src/main/ipc/agent.ts` 与 `src/main/ipc/global-assistant.ts`）删除 mode 解析与「回退模式无效」校验；保留 `targetSessionId` 校验（`'分支目标会话 ID 无效'`）。
- `src/preload/index.ts` 无需改动（透传）；`src/inkmind-api.d.ts` 类型随 shared 类型自动更新。

### 7.3 主进程（`src/main/agent/session-manager.ts`）

1. `forkSession`：签名去掉 `mode`；`resolveForkBoundary` 只保留 before 逻辑，**更名 `resolveRewindBoundary`** 并更新注释（空前缀 -1 = 重置，任务锚点恒登记）。
2. **删除 `taskTurnEndSeqs`**：类型声明、`turn_end` 处的注册（`state.taskTurnEndSeqs.set(...)` 行）、`pruneForkAnchors` 中的清理循环、`SessionState` 接口注释一并删。
3. `pruneForkAnchors` 改为**按会话键过滤**（D11）：新增入参 `historyKey: string`；
   - `taskAnchors`：仅当 `state.taskHistoryKeys.get(taskId) === historyKey` 时才按边界删除；
   - `messageAnchors`：值改为 `{ dshMessageId: string; historyKey: string }`（或新增并行映射 `messageAnchorKeys`），仅删本会话条目；找不到会话归属的条目按本会话处理并留痕（保守：宁删勿留错锚）。
   - 调用点只有就地回退一处（分支不裁剪）。
4. `forkSession` 注释改为「消息操作族（回退/编辑/重新生成/分支）共用」，说明两落点与空前缀。

### 7.4 渲染层 store（`stores/chat.ts` 与 `stores/globalAssistant.ts`，两宿主同构）

**新增内部状态与公共接口**（导出清单见下）：

```ts
type UserMessageActionKind = 'rewind' | 'edit' | 'regenerate' | 'branch'

interface DiscardedFileEntry { versionId: string; filePath: string; addedLines: number; removedLines: number }
interface DiscardedFilesPlan {
  messageCount: number
  entries: DiscardedFileEntry[]                          // 执行序：逆时间（最新在前、同消息内逆序）
  files: Array<{ path: string; added: number; removed: number }>  // 展示聚合（首次出现序）
}
interface PendingImpact { kind: UserMessageActionKind; message: ChatMessage; text?: string; plan: DiscardedFilesPlan }

const actionInFlight = ref(false)
const actionBlocked = computed(() => actionInFlight.value || hasActiveChat.value /* chat: || commandInFlight.value */)
const pendingImpact = ref<PendingImpact | null>(null)
const fileRollbackAvailable = ref(false)
let fileRollbackExecutor: ((entries: DiscardedFileEntry[]) => Promise<boolean>) | null = null

function setFileRollbackExecutor(executor: ((entries: DiscardedFileEntry[]) => Promise<boolean>) | null): void
  // 置值时同步 fileRollbackAvailable；EditorLayout 挂载注册、卸载置 null
function planDiscardedFiles(message: ChatMessage): DiscardedFilesPlan
  // 索引 = messages.findIndex(id)；范围 [index, end)；收集 assistant 消息 fileChanges 中 versionId 非空项；
  // messageCount = 范围长度；entries 逆序；files 按 path 聚合（added/removed 求和）
async function requestUserAction(kind: UserMessageActionKind, message: ChatMessage, text?: string): Promise<void>
async function resolvePendingImpact(rollback: boolean): Promise<void>
function cancelPendingImpact(): void
```

**`requestUserAction` 流程**：

```
若 pendingImpact 非空 → 直接返回（对话框独占）
若 actionBlocked → warn(uiMessages.forkBusy 或 aiMutexBusy，沿用各自现口径) → return
若 message.role !== 'user' → return
若 message.pending 或 (!message.forkTargetId） → warn(uiMessages.forkNoHistory) → return
若 kind === 'edit' 且 (!text || !text.trim()) → return
若 kind !== 'branch'：
  plan = planDiscardedFiles(message)
  若 plan.entries.length > 0 → pendingImpact = { kind, message, text, plan }；return   // 等面板
actionInFlight = true；try { await executeUserAction(kind, message, text) } finally { actionInFlight = false }
```

**`resolvePendingImpact(rollback)`**：

```
pending = pendingImpact；pendingImpact = null；若 pending 为空 → return
actionInFlight = true
try:
  若 rollback 且 fileRollbackExecutor → ok = await fileRollbackExecutor(pending.plan.entries)
     若 !ok → 错误提示（可留痕）；继续执行对话动作（独立结算）
  若 rollback 且无执行器（列表窗）→ 留痕并按「保留文件」处理
  await executeUserAction(pending.kind, pending.message, pending.text)
finally: actionInFlight = false
```

**`executeUserAction`（内部，四处实现最终形态）**：

| kind | 实现 |
|---|---|
| rewind | 现 `rewindTo`：fork(before) → `settleAfterRewind(index)` → `requestPrefill(message.content)` → toast `rewindDone` |
| edit | 现 `editAndResend(message, text)`：fork(before) → 截断 → `sendMessage(text)`（失败恢复原对话） |
| regenerate | **新增 `regenerateFrom(message)`**：与 edit 同一内部实现（`runForkAndResend(message, message.content)`），不 trim 原文（原文即已发送文本） |
| branch | 现 `branchTo`：fork(before, targetSessionId=新 UUID) → `flushPersistTranscript` → 切 `sessionId` → `settleAfterRewind(index)`（允许 0）→ `requestPrefill(message.content)` → 刷新历史索引 → toast `branchDone` |

**其它改动**：
- `rewindTo` 移除 `index === 0` 拒绝；`branchTo` 移除 `prefixLength === 0` 的 `branchNoPrefix` 拒绝与文案使用。
- **删除 `regenerateMessage`**（助手侧动作退役后无调用方）。
- 保留 `retryMessage`（错误/中止提示行的「重试」仍用它）。
- `switchHistorySession` / `newSession` / `setNovelId`（以及 GA 对应路径）时 **`cancelPendingImpact()`**（清挂起面板，防御）。
- GA store 增加：`prefillRequest: ref<{text,seq}|null>`、`requestPrefill(text)`（seq 递增）、`clearPrefill()`（与 chat store 同款语义）。
- 导出清单（两 store）：新增 `requestUserAction` / `resolvePendingImpact` / `cancelPendingImpact` / `pendingImpact` / `fileRollbackAvailable` / `setFileRollbackExecutor` / `actionBlocked` / `actionInFlight` / `planDiscardedFiles`（plan 供单测与宿主备用）；`rewindTo`/`editAndResend`/`branchTo`/`regenerateFrom` **不再导出**（宿主只走 `requestUserAction`；单测经公开入口覆盖）。删除 `regenerateMessage` 导出。

### 7.5 组件

**`ChatMessageList.vue`**
- 可用性裁决（替换现有四个函数为单一谓词 + 门控）：
  - `userActionable(message) = props.forkEnabled && !props.readonly && message.role === 'user' && !message.pending && Boolean(message.forkTargetId) && 本任务首条（无更早 user 消息共享同一 forkTargetId）`
  - 新增 prop `actionsBlocked?: boolean`（宿主传 `store.actionBlocked`）。
  - `userActionsEnabled(message) = userActionable(message) && !props.actionsBlocked`
  - `busyTitle` / `forkNoHistory` 提示按状态选择（busy 时置灰 title=busyTitle；无锚点时不出现控件）。
  - **删除** `regenerable()`（助手侧重新生成退役）；`branchable()` 只服务用户消息。
  - 传给 `ChatMessage` 的裁决结果收敛为两个布尔：`userActionsVisible(message) = userActionable(message)`（四枚动作是否出现）与 `userActionsEnabled(message) = userActionable(message) && !props.actionsBlocked`（是否可点）。
- 编辑目标/菜单状态逻辑不变；菜单项改为五键顺序：复制 / 编辑 / 重新生成 / 回退 / 分支（复制恒可用；其余 `disabled = !userActionable(message) || actionsBlocked`，title 相应取 busyTitle 或对应动作 title）。
- emits：`rewind`（保留）、`edit-resend`（保留）、`branch`（保留）、**新增 `regenerate-from`**；**删除 `regenerate`**。

**`ChatMessage.vue`**
- 用户悬停操作条五枚：复制（`msg-action`）/ 编辑（`edit-msg-btn`）/ 重新生成（**新增** `regenerate-btn`，emit `regenerate-from`）/ 回退（`rewind-before-btn`）/ 分支（`branch-btn`）。
- 新增 props：`userActionsVisible`（四枚是否出现）、`userActionsEnabled`（是否可点）；后四枚 `:disabled="!userActionsEnabled"`，title = 可点时动作自身 title、不可点时取 `UA.busyTitle`（`busyTitle` 由组件本地从常量读取，不经 props）。
- 助手悬停操作条收缩为：复制（仅 `message.content` 非空时出现）。
- 删除 props：`regenerable`（及旧 `editable`/`rewindable`/`branchable` 三个分立裁决 prop）。
- 复制按钮与菜单复制共用 `utils/chat-copy.ts`（不变）；助手复制口径 = `message.content`（已天然排除思考/工具/文件卡）。

**`ChatMessageMenu.vue` / `message-menu-items.ts`**
- 键类型保持 `'copy' | 'edit' | 'regenerate' | 'rewind' | 'branch'`（`regenerate` 从助手语境改为用户语境，语义 = 重新生成）。
- 无结构变化。

**`MessageImpactDialog.vue`（新建，见 §4.3）**
- props：`{ show: boolean; plan: DiscardedFilesPlan | null; rollbackAvailable: boolean }`
- emits：`{ confirm: [rollback: boolean]; cancel: [] }`
- 内部：单选默认 `rollbackAvailable ? 'rollback' : 'keep'`；`rollbackAvailable=false` 时隐藏选项、显示 `impactGaNote`；`plan` 为 null 时不渲染内容（show 由宿主控制）。

**`ChatInput.vue` / `ChatComposer.vue`**
- `ChatInput` 新增 props `prefillRequest?: { text: string; seq: number } | null`、emit `prefill-consumed: []`。
  - `consumePrefill()` 统一：优先取 prop（父级控制），未提供时回落 `chatStore.prefillRequest`（右栏现状）；消费后按来源调用 `emit('prefill-consumed')` 或 `chatStore.clearPrefill()`；填入草稿 + 聚焦（现有行为）。
  - watch 源同步统一。
- `ChatComposer` 透传 `prefillRequest` 与 `prefill-consumed` 到 `ChatInput`。

### 7.6 宿主接线

**`EditorLayout.vue`**
- `ChatMessageList`：`:actions-blocked="chat.actionBlocked"`；`@regenerate-from="message => requestAction('regenerate', message)"` 等——统一改为：
  ```html
  @rewind="message => chat.requestUserAction('rewind', message)"
  @regenerate-from="message => chat.requestUserAction('regenerate', message)"
  @branch="message => chat.requestUserAction('branch', message)"
  @edit-resend="(message, text) => chat.requestUserAction('edit', message, text)"
  ```
  删除 `@regenerate="handleRegenerateMessage"` 与 `handleRegenerateMessage`。
- 模板新增 `<MessageImpactDialog :show="chat.pendingImpact !== null" :plan="chat.pendingImpact?.plan ?? null" :rollback-available="chat.fileRollbackAvailable" @confirm="rollback => chat.resolvePendingImpact(rollback)" @cancel="chat.cancelPendingImpact()" />`。
- 回滚执行器：
  - 从 `rollbackFileChanges` 抽出 `executeFileRollbacks(items): Promise<boolean>`（串行执行环 + 结果 toast + `versionBusy` 守卫；**不含确认**）；
  - `rollbackFileChanges`（消息卡路径）改为「确认 → `executeFileRollbacks`」，行为与文案不变；
  - `onMounted(() => chat.setFileRollbackExecutor(executeFileRollbacks))`、`onUnmounted(() => chat.setFileRollbackExecutor(null))`。
- 右栏 prefill 已可用，无需新代码（回退/分支由 store 调 `requestPrefill`）。

**`GlobalAssistantPanel.vue`**
- `ChatMessageList`：同样五事件接 `store.requestUserAction(...)`；`:actions-blocked="store.actionBlocked"`；删除 `handleRegenerate` 与 `@regenerate`。
- 新增 `<MessageImpactDialog ...>`（同 EditorLayout，`rollback-available` 恒 false）。
- 不注册回滚执行器（列表窗无编辑器链路）；`handleRollbackHint` / `handleRollbackBatchHint`（消息卡路径）保留原样。
- `ChatComposer`：`:prefill-request="store.prefillRequest"` + `@prefill-consumed="store.clearPrefill()"`。

**`FloatingAssistant.vue`**：不需要动作接线（`forkEnabled` 缺省 false，五动作均不出现）；核对 e2e 断言即可。

### 7.7 文案（constants 精确键值，`defaults/constants.json` 的 `ui.chatMessageActions`）

保留：`menuAria` / `menuEstimatedWidthPx` / `menuItemHeightPx` / `menuViewportMarginPx` / `copy` / `copyTitle` / `copyDone` / `copyFailed` / `edit` / `editPlaceholder` / `editCancel` / `editSend` / `regenerate` / `rewind` / `branch`。

修改：

```json
"editTitle": "修改这条提示词，丢弃其后对话并重新发送",
"regenerateTitle": "不改提示词，丢弃本次回复及其后的对话后重新生成",
"rewindTitle": "删除这条及其后的对话，提示词回填到输入框",
"branchTitle": "在新对话中分支：带入这条之前的上下文，提示词回填到新对话的输入框",
"rewindDone": "已回退，提示词已回填到输入框",
"branchDone": "已在新对话里分支，提示词已回填到输入框"
```

新增：

```json
"busyTitle": "会话仍在生成，停止或等待本轮结束后再操作",
"impactTitle": "丢弃这些对话？",
"impactSummary": "将丢弃 {messages} 条对话消息；其中 {files} 个文件有版本化写入：",
"impactRollbackOption": "同时回滚这些文件的改动（回滚本身可在版本历史中再次恢复）",
"impactKeepOption": "保留文件改动，仅丢弃对话",
"impactConfirm": "确认",
"impactCancel": "取消",
"impactKeptFiles": "{files} 个文件的改动已保留，可在版本历史中回滚",
"impactGaNote": "列表窗没有编辑器缓冲，无法安全回滚文件；本次将保留文件改动，回滚请在对应小说窗口的对话中操作"
```

删除：`branchNoPrefix`（分支允许空前缀）。

（`uiMessages.forkBusy` / `forkNoTarget` / `forkNoHistory` / `forkPurgedPending` 维持现状。）

---

## 8. 技术债清除清单（执行时**必须整体删除**，不得保留兼容分支）

| # | 删除对象 | 位置 |
|---|---|---|
| 1 | `AgentForkRequest.mode` 字段及全部使用 | `shared/types/agent.ts`；两 IPC handler；两 store `invokeFork`；`session-manager.forkSession`；全部相关单测 |
| 2 | `after` 边界机制：`taskTurnEndSeqs`、`turn_end` 注册、`pruneForkAnchors` 对应用例、`resolveForkBoundary` 的 after 分支 | `main/agent/session-manager.ts`；`session-manager-fork.spec.ts` 的 after 用例与白盒引用 |
| 3 | 助手侧「重新生成」：`regenerateMessage`（两 store）、`handleRegenerate`/`handleRegenerateMessage`（两宿主）、`regenerable()`（列表）、助手悬停按钮与菜单项、`@regenerate` 链路、相关单测 | 两 store / 两宿主 / ChatMessageList / ChatMessage / 单测 |
| 4 | 助手侧「分支」：`branchable()` 的助手分支、助手悬停按钮与菜单项 | ChatMessageList / ChatMessage / 单测 |
| 5 | `branchNoPrefix` 文案键与分支禁用逻辑 | constants / 两 store / 单测 / e2e |
| 6 | `rewindTo` 的 `index === 0` 拒绝、分支 `prefixLength === 0` 拒绝 | 两 store / 单测 |
| 7 | 旧文案与注释残留：`已回退，从这里继续对话`（硬编码/常量）、`回退到此消息之前`、`forkableBefore/After`、`regenerable`、`after 模式` 等字样 | 全仓 grep 清零（含 AGENTS.md、docs） |
| 8 | 旧 e2e 文件 `chat-fork-rewind.spec.ts`（整体改名为 `chat-message-actions.spec.ts` 并重写，不是两者并存） | `tests/e2e/` |

grep 验收命令（PowerShell 示例）：

```powershell
cd apps/desktop
Select-String -Path "src/**/*.ts","src/**/*.vue","tests/**/*.ts","defaults/constants.json" -Pattern "forkFrom|forkable|regenerateMessage|branchNoPrefix|taskTurnEndSeqs|mode: 'after'|'after' \|" 
```

（逐条核对命中：除有意保留的文档描述外应为零。）

---

## 9. 测试计划

### 9.1 单元（覆盖率门禁要求行+函数 100%，新增代码全部有例）

**`tests/unit/renderer/stores/chat-cov.spec.ts` 与 `globalAssistant-cov.spec.ts`**（两宿主同构，重写「回退 / 编辑重发 / 分支」块为「消息操作」块）：

1. `requestUserAction('rewind')`：无落盘 → 截断（含首条 → 空分支：条目撤下）+ **`prefillRequest` 被设为原文** + toast `rewindDone`。
2. `requestUserAction('edit')`：新文本重发（截断 + `sendMessage` 收到新文本）；空文本拒绝；失败（无代理/守卫）恢复原对话。
3. `requestUserAction('regenerate')`：同文本重发（`sendMessage` 收到原文、`chat` 调用载荷 `text` 断言）。
4. `requestUserAction('branch')`：切换 sessionId（UUID）+ 前缀转录 + **新会话输入框回填**（`prefillRequest`）+ 历史索引刷新 + `branchDone`；**首条**（空前缀）同样成功。
5. 拒绝面：busy（`chatState='streaming'` 与 `beginCommand` 两态）、`pendingImpact` 独占（第二次调用被忽略）、非 user、无锚点、目标不在列表 → 各自警告且零副作用。
6. `planDiscardedFiles`：范围/条数/逆序执行序/按 path 聚合（含同一文件多次写入 → entries 顺序逆时间）；无版本化写入 → entries 空。
7. 面板流：有落盘 → `pendingImpact` 置位且**未截断**；`resolvePendingImpact(true)` → 执行器收到 entries（顺序断言）→ 动作执行；`resolvePendingImpact(false)` → 执行器未被调用、动作执行 + `impactKeptFiles` 提示；执行器 reject → 错误提示 + 动作仍执行；`cancelPendingImpact` → 清空且零副作用；无执行器时 `resolve(true)` → 按保留处理（留痕）。
8. `setFileRollbackExecutor`：置值/置 null 驱动 `fileRollbackAvailable`。
9. `actionBlocked` / `actionInFlight`：执行期间为真、结束回落（在 resolve 流与直接流各断言一次）。
10. 会话切换（`switchHistorySession`/`newSession`/`setNovelId`）清空 `pendingImpact`。
11. GA 专属：`prefillRequest/requestPrefill/clearPrefill` 单次消费语义（seq 递增触发）。
12. 删除：`regenerateMessage` 相关用例整体删。

**`tests/unit/agent/session-manager-fork.spec.ts`**：
- 删除 after 用例；所有 `forkSession` 调用载荷去 `mode`；新增「分支 + 空前缀（分支首条）」用例：`targetSessionId` + 空边界 → 目标键 slotForks 持空种子 → 新会话消费 `seed: []`。
- 新增 D11 用例：分支后在新会话（或另一会话键）就地回退 → **源会话锚点不被裁剪**（白盒：`taskAnchors.get(源任务id)` 仍在）；反之亦然。

**`tests/unit/ipc/agent-extra.spec.ts` / `global-assistant.spec.ts`**：
- 删除 mode 解析用例（含 `'回退模式无效'`）；保留/调整 targetSessionId 透传与非法值拒绝；载荷断言去 `mode`。

**`tests/unit/renderer/utils/chat-copy.spec.ts`**：不变（复制口径在 `message.content`，思考排除是数据模型属性）。

### 9.2 e2e（mock 车道为主；`INKMIND_TEST_MODEL_LANE=mock`）

**文件改名**：`tests/e2e/chat-fork-rewind.spec.ts` → **`tests/e2e/chat-message-actions.spec.ts`**（文件头注释同步重写：动作集、文件影响、回填、参考语义）。

用例（编号即文档契约）：

| 编号 | 场景 | 要点 |
|---|---|---|
| MA-1 | 链式回退 | 3 轮；`rewind-before-btn` 数量断言；连退两次；**每次断言输入框回填了对应原文、再手动清空** |
| MA-2 | 首条五动作可用 | hover 断言五枚按钮（含 `regenerate-btn`）；右键菜单五项目全部可选（无置灰）；助手消息无前四枚 |
| MA-3 | 编辑重发 | 内联编辑 → `edit-send-btn` → 新文本出现、旧文本与旧回复消失、轮数正确 |
| MA-4 | 重新生成 | 点 `regenerate-btn` → 输入框不被改动；mock 服务器 `requests` 断言同文本被请求两次（脚本回调可闭包记录）；用户消息仍为原文 1 条 |
| MA-5 | 回退 + 回填 + 可删改 | 点回退 → 消息消失 + `textarea` 值 = 原文 + toast「已回填」；清空输入框后可输入新文本发送成功 |
| MA-6 | 分支（用户消息） | 新会话 = 前缀、输入框回填、自动切换；历史里两条可切回（沿用现有行选择策略） |
| MA-7 | 分支（首条消息） | 新会话为空 + 输入框回填；发送后正常建会话（mock 断言请求到达） |
| MA-8 | 助手仅复制 | 助手 hover 无编辑/重新生成/回退/分支；右键菜单仅复制；复制内容**排除思考**（脚本用 `C().limits.thinkOpenTag/thinkCloseTag` 包裹思考文本，复制后读剪贴板断言不含思考原文——剪贴板经 `app.evaluate(({clipboard}) => clipboard.readText())`，或退化为单元断言 + 此处只断按钮面） |
| MA-9 | 文件影响面板 | 脚本用 `toolCall: { name: 'write', args: {...} }` 写一个工作空间文件（如 `设计/世界设定.md`）→ 回合完成、文件卡出现 → 对**该轮之前的用户消息**触发回退 → 面板列出该文件（`impact-file-0`）→ 选「同时回滚」确认 → 断言磁盘文件内容恢复（测试用 `readFile`）、对话截断；第二条用例：选「保留文件」→ 文件不变 + `impactKeptFiles` 提示 |
| MA-10 | 忙碌置灰（可选，若 mock 慢速可控） | 收到 `【慢速】` 标记的脚本回复期间右键菜单 → 四动作置灰、复制可用；回合结束后恢复 |

**`tests/e2e/pending-dual-channel.spec.ts`**：第二条「回退/分支」用例改为 **GA 宿主上的用户消息分支**（前缀 + 回填 + 原对话保留 + 切回），助手分支与 after 语义删除；第一条回退用例补断言输入框回填与清空。

**`tests/e2e/floating-assistant-loop.spec.ts` F1**：断言 `rewind-before-btn` / `branch-btn` / `edit-msg-btn` / `regenerate-btn` 均为 0。

### 9.3 验收门禁（执行完成后必须全绿）

```powershell
cd apps/desktop
npm run typecheck:main
npm run typecheck
npm run test:unit
npm run test:coverage        # 行+函数逐文件 100%（既有豁免不减不增）
npm run build
$env:INKMIND_TEST_MODEL_LANE='mock'
npx playwright test -c tests/e2e/playwright.config.ts tests/e2e/chat-message-actions.spec.ts tests/e2e/pending-dual-channel.spec.ts tests/e2e/floating-assistant-loop.spec.ts
```

---

## 10. 文档更新

1. **`AGENTS.md` §3.4**：把现有「消息操作：回退 / 编辑重发 / 在新对话中分支」bullet 替换为下列内容（单一真源，细节指向本文件）：

```markdown
- **消息操作：回退 / 编辑 / 重新生成 / 分支 / 复制**：入口只在**用户消息**（悬停操作条与右键菜单同源）；助手消息只有复制（复制 `message.content`，天然不含深度思考/工具/文件卡）。**就地丢弃族（回退/编辑/重新生成）**= 切片到该条之前、后续可见对话消失：回退截断并把提示词**回填输入框**；编辑以内联新文本自动重发；重新生成以原文自动重发（新持久键建会话，旧上下文不复活）。**分支**= 对齐官方 branch 语义（`forkSession` 带 `targetSessionId`：种子登记到新会话键、源会话/待送达/锚点原样保留），前缀 = 这条之前的全部记录，**自动切到新会话 + 提示词回填新会话输入框**，原对话留在历史里可随时切回；首条消息五个动作全可用（空前缀 boundary=-1 = 重置）。**文件影响**：凡被丢弃范围含版本化写入（`fileChanges.versionId` 非空）时弹「文件影响面板」——默认「回滚 N 个文件并执行」（逆时间序复用 `rollbackVersion` 链：dirty 缓冲先落盘、漂移 force 并记保护版本、失败跳过计数；新建文件回滚为空文件不删除），或「保留文件，仅丢弃对话」；**分支永不回滚文件**；列表窗无编辑器链路，面板降级为信息+仅丢弃对话。被丢弃消息的文件卡随视图消失，**版本历史（Ctrl+Alt+V）按文件独立存在**为最终兜底。忙时（在途任务/命令面/动作执行中）四动作置灰（`actionBlocked`）。悬浮窗不提供任何消息动作。细则与测试契约见 `docs/message-actions-design.md`。
```

2. **`AGENTS.md` §5**：更新契约索引——`chat-fork-rewind.spec.ts` 条目改为 **`chat-message-actions.spec.ts`**（消息操作五动作 + 文件影响面板 + 回填；mock 车道）；`pending-dual-channel.spec.ts` 条目由「回退/分支两用例」改为「回退（含回填）与用户消息分支用例」；`floating-assistant-loop.spec.ts` 条目补「无任何消息动作」。
3. **`docs/refactor-0.9.0-harness-native.md`** 第二波注释末尾追加一句：后续交互层重做见 `docs/message-actions-design.md`（动作集/回填/文件影响面板以该文件为准）。
4. 本文件（`docs/message-actions-design.md`）保留为执行真源，执行完成后把状态行改为「已落地（日期）」。

---

## 11. 执行顺序与验收

1. 通读根 `AGENTS.md` + 本文件 + §6.1 列出的既有实现文件（建立现状基线）。
2. constants + `app-constants.ts`（D1–D5 文案、删 `branchNoPrefix`）。
3. 共享类型去 `mode`（`shared/types/agent.ts`）→ 主进程（session-manager 去 after/`taskTurnEndSeqs`、锚点按会话键过滤；两 IPC handler）→ 该层单测。
4. 两 store（动作/面板/回填/忙判定/prefill；删 `regenerateMessage`）→ 该层单测（先写用例再补实现，盯 100%）。
5. 组件（`ChatMessage`/`ChatMessageList`/`ChatMessageMenu`/新建 `MessageImpactDialog`/`ChatInput`/`ChatComposer`）+ 两宿主接线 + 回滚执行器抽取与注册。
6. e2e：改名 + 重写 MA-1..MA-10 + 另两套 spec 更新。
7. 文档（§10 全部）。
8. 门禁（§9.3）全绿；grep 验收（§8）零残留；`git status` 复核无越界改动（其它代理的文件不动）。

**完成定义（DoD）**：§9.3 全绿 + §8 清零 + §10 文档就位 + 本文件状态行更新。

---

## 12. 风险与注意

1. **锚点跨会话裁剪（D11）**：不修会把「分支后在分支里回退」变成源会话回退入口的隐性失效（按钮在、点击报「没有可回退的内容」）。实现时给 `pruneForkAnchors` 传会话键并以 `taskHistoryKeys` 过滤；`messageAnchors` 值改带 `historyKey`（或加并行映射），并补单测。
2. **面板 Esc 与 Escape 仲裁**：`n-modal` 自管 Esc；执行时手动验证「一次按键只关对话框一层」（项目 Escape 硬约束）。若 `n-modal` 行为不合规，改自绘浮层 + `registerEscapeLayer`。
3. **回滚耗时**：多文件串行回滚可能数秒；`versionBusy`/`actionInFlight` 期间入口置灰即可，不加进度条（与既有批量回滚同口径）。
4. **回填覆盖草稿**：属明确设计取舍（见 §3.3）；不在文档外的实现里「自作聪明」保留旧草稿。
5. **`replay` 边界一致性**：编辑/重新生成在 store 侧按**索引**截断视图、主进程按**锚点**切片；两者必须同源（同一 `forkTargetId` 语义），不得引入第二套判定。
6. **测试夹具时钟/思考标签**：思考标签字面量一律取 `C().limits.thinkOpenTag/thinkCloseTag`（禁止手抄）；e2e 超时预算取 `tests/e2e/helpers/workspace.ts` 的常量。
7. **并发代理纪律**：仓库存在其它 AI 工具的并行改动；只改本文件列出的文件与段落，不 `git revert`、不动他人文件。
8. **杜绝「顺手保留」**：所有被本文替换的旧实现按 §8 删除；新的中间态（如临时的双通道）不得留在最终提交里。

---

## 13. 非目标（明确不做）

- 不做「仅恢复文件」（动作由对话触发，无此入口诉求）；不做 redo/反向重做（版本历史已可恢复文件；对话视图不做多级撤销）。
- 不回滚新建文件的**删除**（保持版本仓库「写回写入前内容」语义，即空文件）。
- 不给助手消息任何动作（除复制）；不在悬浮窗提供动作。
- 不引入 git 快照/检查点体系（用现有版本仓库与 fork 种子，机制不变）。
- 不做全局快捷键/命令面板入口（如需另立设计）。
