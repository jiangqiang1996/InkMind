# InkMind Pipeline 2.0 设计

> 本文件是流水线运行时的唯一设计真源。实现严格按本文件执行；禁止兼容旧运行记录、禁止双轨运行、禁止宿主改写正文内容。

## 1. 目标

流水线编译通过并启动后，在无人值守的情况下到达终态：

- 每个单元都有终态：`completed | failed | skipped | satisfied | interrupted`；
- 单元失败不阻断后续单元；
- 每个单元最多一次质量修复；
- 网络中断可自动暂停并恢复；
- 用户可手动暂停、继续、中止；
- 应用崩溃/重启后可恢复未完成运行；
- 每个单元都有可审计的验收台账；
- 运行报告可读、可查、可重跑失败单元。

「执行完毕」不等于「每个单元都完美」，而是所有单元都有明确处置且运行到达终态。

## 2. 不可妥协的约束

1. 硬门禁只认程序事实，不认模型意见。
2. 写作单元默认不挂模型审阅；审阅是显式只读任务，产出报告。
3. 风格问题（ASCII 引号、全角字母数字、AI 味等）只记 advisory，不阻断。
4. 每个单元最多一次质量修复；修复后不再复审。
5. 基础设施失败与质量修复分开；网络失败不判单元失败。
6. 宿主不改写正文内容；只保留既有正文装配（标题/缩进/空行）与版本快照。
7. 暂停/恢复/崩溃恢复使用同一 `runId`，通过 `attempt` 递增。
8. 旧运行记录不迁移、不解析；旧定义 schema 保留。
9. 没有 `blocked` / `stale` 状态。
10. 旧运行时模块全部删除，不留兼容分支。

## 3. 状态机

### 3.1 单元状态

```text
pending | running | completed | failed | skipped | satisfied | interrupted
```

- `failed`：硬门禁在一次修复后仍不通过；
- `completed`：硬门禁通过；可携带 `warnings`（风格/缺失输入）；
- `interrupted`：暂停/网络/崩溃/中止，可恢复重跑；
- `satisfied`：指纹复用，不跑模型；
- `skipped`：空工作集、停用、截止。

### 3.2 运行状态

```text
pending | running | paused
completed | completed_with_warnings | partial | failed | aborted | deadline
```

- `paused` 的 `pauseReason`：`user | network | auth | recovery`；
- `partial`：存在至少一个单元 `failed`（其余单元是完成、跳过还是中断不改变终态）；只有 `interrupted` 没有 `failed` 的单元集合同样聚合 `partial`（interrupted 可经 retry-failed 找回，运行未达成全清）；
- `deadline`：仅 token 预算耗尽，剩余 `skipped`；触发时刻的在途单元被取消、按 `interrupted` 结算，finish 收口时仍未上报的残留单元按 `skipped` 结算（收口竞态下的兜底；retry-failed / 「只重跑失败单元」把 skipped 计入可重试集合找回）。流水线没有墙钟执行时长上限，`activeMs` 仅用于运行统计，不参与 deadline 判定。

## 4. 架构

```text
CommandBus（IPC / CLI / MCP）
  → RunCoordinator（状态机唯一入口）
    → 调度器（依赖边分层 + 并发）
      → UnitExecutor（初轮 → 硬门禁 → 一次修复 → 结算）
        → AcceptanceEngine / RepairPlanner / SessionPort / ArtifactStore
    → RunRepository（EventStore 权威 + Snapshots + Lease + Recovery）
  → WorkflowAdapter（官方 workflow / PTC，只表达先后与并行）
```

### 4.1 模块

- `shared/pipeline/`：类型、纯计划、硬门禁、风格指标、策略、状态机、指纹、工作集。
- `main/pipeline/compile.ts`：编译、工作集、输入、预检。
- `main/pipeline/engine.ts`：运行协调、依赖调度、暂停/恢复、供应商闸、token 预算截止。
- `main/pipeline/authoring.ts` + `authoring-config.ts`：连续创作的磁盘 inventory、阶段选择、逐代重规划、结构与语义完成判定、回执解析。
- `main/pipeline/unit-runner.ts`：单元执行、一次修复、只读报告、基础设施错误分类。
- `main/pipeline/checks-host.ts` + `shared/pipeline/checks.ts`：硬门禁求值与验收台账。
- `main/pipeline/records.ts`：事件存储、事件重放、运行投影、恢复。
- `main/pipeline/command-bus.ts`：IPC / CLI / MCP 共用命令入口。
- `main/pipeline/workflow-script.ts` + `unit-agent-provider.ts`：官方 workflow 适配与单元提供方。
- `renderer/components/pipeline/PipelinePanel.vue`（列表/编排/运行视图）+ `RunTimeline.vue` + `UnitDetailDialog.vue`：运行详情、单元表、验收报告、暂停控件、恢复横幅。

## 5. 计划与验收

- 编译期校验结构（区块、代理成员资格与作用域、路径/占位符/扩展名、环、深度/规模、并行写冲突）；数据缺失只产生警告。模型绑定与工具可用性不在编译期校验：单元起跑建会话时才拒绝（不烧 token，该单元按失败/中断结算，不阻断后续单元；**凭据失效除外**——按 §7 升级为运行级 `paused(auth)`，后续单元一并停跑）。
- 每个单元生成 `AcceptanceContract`：硬门禁 + 风格指标 + `maxQualityRepairs: 1`。
- 旧定义兼容：无 `writes` 的写作任务按只读报告任务执行（报告非空是硬门禁），只读任务的 `writes` 被忽略（路径合法性校验一并跳过——对将被忽略的声明再硬拒绝会让同一份 writes「合法路径走警告、非法路径走拒绝」语义分裂）；两种情况编译期留警告。
- `writes` 声明的是**可静态枚举的产物面**（验收硬门禁、指纹基线快照与并行写冲突检测都只作用于声明面）：路径含运行期变量（`{{item.*}}`）或由模型现场决定文件名的产物（如 `设计/世界观/` 下按需建档）声明目录形态即可；goal 文本提到的其它落盘面不进硬门禁，靠验收对话与产物约定约束。
- 硬门禁：产物存在/非空、目录非空、占位符、正文字符完整性、标题行/标题后唯一空行/段落间无空白行/缩进/换行、无 Markdown/HTML、行尾空白、字数、审阅报告非空。
- 风格指标：ASCII 引号、全角字母数字、表情、标点堆叠、长句无标点、繁体占比、AI 味命中率、英文夹杂。
- 工作集在编译期枚举并冻结；空集合法（0 单元 + 警告），不因缺文件硬拒。普通流水线运行期不做动态展开：章纲在本次运行中新增时，再次运行同一条流水线即可（`only: missing` 只处理新增项）。自动创作是显式例外：每代重新读盘并重新编译，新一代才能纳入上一代新建的章纲或正文。
- `manifest` 缺失：警告 + 空集；不硬拒。

## 6. 单元执行

```text
inputs = resolveInputs(unit)         // present/missing，缺失不失败
session = SessionPort.create(unit)   // 每次 attempt 新会话
initial = session.prompt(prompt)
hard = evaluateHard(unit, disk)
if hard.pass: settle completed
else if !repairUsed:
  repairUsed = true
  session.prompt(RepairPlanner.build(unit, hard.defects, disk))
  hard = evaluateHard(unit, disk)
  settle hard.pass ? completed : failed
else settle failed
```

只读审阅任务：模型输出写入 `pipeline-runs/<runId>/reports/<safeSegment(key)前80>-<hash>.md`；硬门禁检查报告存在且非空。

修复指令必须包含目标文件、当前磁盘内容、逐条缺陷（文件/行号/原文/规则）、工具路径。修复后只复检硬门禁，不再复审。修复轮数消费验收契约的 `maxQualityRepairs`（当前恒为 1，契约放开时执行器自动跟随）。

门禁作用域：字数与正文格式两类门禁只对「章节正文」（`正文/` 下文件名可解析章号）派生；风格指标（body-readability / ai-flavor，只记 advisory）只对产物落在 `正文/` 下的单元派生（章节正文与成篇稿同口径；产物全部在 `正文/` 之外的单元——章纲、设定文档等——不跑风格指标）。其余产物一律只有存在/非空/占位符三类硬门禁。非正文产物的内容读取按前缀截断（`pipeline.artifactReadMaxBytes`，超限留 `artifact_truncated` 警告），占位符扫描在该前缀上进行。

## 7. 暂停、恢复、网络、崩溃

- 手动暂停：优雅（在途跑完）/ 强制（中止在途）。
- 恢复：同一 `runId`，`attempt + 1`；`completed`/`satisfied` 仅在声明产物仍在盘上且非空白时不重跑（产物被删/清空必须重跑）；只读审阅单元的产物是运行目录内的报告（运行期产物、随运行目录轮换清理），不参与在场复核，`interrupted`/`pending` 重跑，`failed` 保持失败。
- 网络失败：单次失败按 `pipeline.infraRetries` 重试；**单个单元**的重试耗尽即触发运行级 `paused(network)`（不要求跨单元连续失败）；退避 15s/30s/1m/2m/5m/10m；网络恢复自动继续（统一判据 `networkAutoResumeDue`：额度 `pipeline.maxNetworkAutoResumes` 与退避表档数共同决定还能否自动恢复，`retryAt` 的展示、进程内定时器、重启扫描三处消费同一函数——任何一处不再满足就不承诺重试时间；恢复尝试本身失败（导入互斥/起跑锁被短暂持有）不吞额度：进程内引擎与启动扫描同构，按下一档退避重排并在启动锁内把磁盘 `retryAt` 对齐到真实档位（对齐经 `run-paused` 事件承载——事件重放是暂停运行态的唯一权威，只写 run.json 投影会被重放的旧档位覆盖，到点守卫会拿旧档位比较而静默放弃恢复）——面板承诺与实际定时器恒同源）；`resumeCount` 计的是全部成功恢复次数（含用户手动继续，手动继续同样消耗该额度），失败尝试不吞额度；不判单元失败、不消耗质量修复。
- 凭据失效：`paused(auth)`，不自动重试。
- **中止优先于一切暂停**：手动 `pause()` 与自动 `pauseFromNetwork`（网络/凭据中断升级的强制暂停）都先查中止信号——`abort()` 会清空暂停意图再中止控制器，之后送达的中断结果（`infraKind` 在单元失败时刻就已分类进 outcome）不得把运行改写成 `paused(network)`，`runOnce` 收口时再兜底一次（中止已发出即清暂停意图，按 `aborted` 终态裁决）；否则用户在网络抖动瞬间点中止，收口竞态会把中止静默撤销、一个退避档后运行自行复活（跨进程控制文件中止与 CLI Ctrl+C 路径没有命令总线的暂停态补收口）。**恢复窗口的控制意图**：命令总线把启动锁获取时刻传给引擎作控制时效下限（`controlSinceMs`）——锁取得后、引擎构造前写入的暂停/中止意图属于本次起跑，起跑首拍消费；锁取得前的遗留意图照旧丢弃。
- 崩溃：启动扫描未完成运行 → `paused(recovery)`；在途单元 `interrupted`；默认手动恢复。
- 流水线没有墙钟执行时长上限；活跃时间只在 `running` 累计并用于运行统计，暂停不计入；`deadline` 只按 token 预算判定。
- 暂停释放 lease；恢复重新获取；同一 run 同时只有一个 attempt。**恢复路径租约先行**：`resumePipeline` 取得启动锁后立即起租约、再做锁内慢步骤（事件重放/计划快照/动态 import），`Engine.init` 的起跑租约只做刷新——否则「锁已取得、租约已死」的窗口会让崩溃恢复器把活续跑误判成崩溃残留。恢复器回收崩溃残留启动锁（含 PID 复用假活）前先看锁龄：宽限窗（`pipeline.runtime.startLockResumeGraceMs`）内的锁可能是刚拿锁、租约尚未被观察到的活持有者，一律不回收；陈旧锁 + 死租约才是残留。

## 8. 持久化

```text
<novel>/.inkmind/pipeline-runs/<runId>/
  plan.json
  events.jsonl          # 事件日志（唯一真相源；appendEvent 前置换行，崩溃残行不粘连）
  run.json              # 投影（无事件时兜底）
  units/<safeSegment(key)前80>-<hash>.json   # 单元分片（对话只落这里，事件日志不携带）
  reports/<safeSegment(key)前80>-<hash>.md   # 只读审阅报告
  write-recovery/<hash>.recovery             # 版本历史提交失败的抢救台账
  control.json                               # 跨进程控制指令（读后即删）
  lease.json
```

事件是唯一权威；`run.json` / units 为投影。`readRun` 走 `replayRun` 重放事件（无事件时才对投影兜底）；`unit-settled` 只携带单元验收台账（**不携带对话**，对话只落单元分片；`readRun` 的整轮视图同样剥对话，单元详情经 `readRunUnit` 单读分片），暂停/终态快照只合并运行元数据。事件类型：

```text
run-created / plan-frozen / run-started
unit-started / unit-settled
authoring-generation / authoring-settled
run-paused / run-resumed / run-finished / run-aborted
```

旧 schema 运行记录忽略，不迁移。

## 9. 入口

- 单一入口：`main/pipeline/command-bus.ts` 供 IPC / CLI / MCP 共用（启动软锁、暂停、继续、中止），三端只做参数适配。
- IPC：`PIPELINE_PAUSE` / `PIPELINE_RESUME` 新增；运行详情返回暂停原因与重试时间。
- CLI：`pipeline pause|resume|abort|retry-failed`。
- MCP：`pause_pipeline` / `resume_pipeline` / `pipeline_abort`，与内置助手能力 parity。
- UI：运行列表/详情、暂停/继续/强制暂停/中止、恢复横幅、验收台账、运行报告；自动创作运行卡显示当前/最大代次、当前阶段、批量序号与当前代次实时单元进度。

### 9.1 运行范围：位置区间（前 N / 后 N / 第 M–N 项）

范围控件从「只有前 N 项」升级为**四个模式**：全部（按流水线范围）/ 前 N 项 / 后 N 项 / 第 M–N 项。
数据形态只有两个键（`PipelineWorkSetSelect` 与 `PipelineRunParams` 共用）：

- `limit` = 数量；`from` = 1 基起点，缺省 = 首项
- **前 N 项** = 只写 `limit`；**后 N 项** = 只写 `from`（末 from 项）；**第 M–N 项** = `from = M` + `limit = N-M+1`
- `limit: 0`/负值/非整数恒为空集（保留「本次不写任何章节」的既有语义）；没有任何位置键 = 全部

**求值单源** = `shared/pipeline/work-sets.ts` 的 `resolveRange`（越界钳到合法区间：起点超过总数 = 空集，终点超过总数 = 到末尾）；
`selectWorkItems` 的顺序是「自然序 → 模式过滤 → 位置区间」——`only: missing` 筛完再取区间（用户说的「后 100 章」是对筛选后的集合取末 100 项）。
控件态 ⇄ 选择键的读写规则也在这一个文件（`rangeFormFromSelect` / `rangeSelectFromForm` / `rangeFormValid`），运行弹窗（`RuntimeScopeControls.vue`）与
模板编排页循环卡（`BlockNodeCard.vue`）共用，不各写一套。运行参数（`params.from/limit`）逐级覆盖模板默认值（与 `only` 同源），
持续创作批量缩减只压数量、保留作者写的起点。三端入口同参数面：IPC（`from` 与 `limit` 必须正整数）、CLI（`--from M --limit N`）、
MCP/内置能力（`run_pipeline` 的 `from`/`limit`）；非法区间在界面就地拒绝（提交钮禁用 + 中文原因），不发运行。

## 10. 模板

- 生成流水线：写作/润色/去 AI 味，只跑硬门禁。
- 审阅流水线：只读任务产出报告。
- 返工流水线：显式返工 + 硬门禁。
- 普通长篇：章纲 → 正文循环；章纲在本次运行中新增时，再次运行同一条流水线续写（`only: missing`）；普通流水线不自动挂一致性/语义核验，出厂长篇模板按设计显式包含一个只读一致性巡查单元（产出报告，不阻断生成）。

### 10.0 可交付级全流程模板（本轮新增）

出厂新增四套「跑完整条链、反复运行只补缺口」的模板，任何进度的书都能直接开跑：

- `template-full-delivery`（全流程交付）：世界观 → 角色 → 总纲 → 卷纲 → 章纲 → 全本正文循环（正文 → 语言质感 → `deai-polish` 去 AI 味 → 台账回填 → 只读一致性巡查）→ 全书审阅修复 → 封面提示词 + 发版资料。
- `template-golden-three-full`（黄金三章全流程）：前三章章纲 → 正文 → 语言质感 → 去 AI 味 → 台账回填 → 一致性巡查（开篇三章按黄金三章标准：开头抓人、冲突前置）。
- `template-body-full`（全本正文全流程）：章纲已就位时逐章跑完整正文工序，已有正文的章自动跳过。
- `template-review-repair`（全书审阅与修复）：只读巡查写 `设计/审阅报告.md` → 写作代理按报告逐项修复作品并回写报告。

三套正文模板都先跑 `draft-chapter`（章号为 1/2/3 的开篇三章在 goal 内按黄金三章标准写作），再依次语言质感、去 AI 味、台账回填与只读一致性巡查；`select.only: "missing"` 让重复运行零成本复用已完成章节。

**章纲标题全书唯一是硬门禁**：章纲目录产物除 `dir-nonempty` 外额外派生 `chapter-title-unique`（`shared/pipeline/checks.ts` 求值，靠文件名解析标题，剥除前导章号后比较；章号不同也算重复）。模型自拟标题撞名是无人值守下的常态，程序闸门让唯一一次质量修复轮拿到逐条冲突清单，模型据此改名——不依赖提示词自律。

**持续创作按磁盘事实追击缺口**：普通单元失败（模型偶发无产出、工具参数错、内容硬门禁不过）不再终止整轮 `template-auto-authoring` 运行——失败的工作项仍缺产物，下一代会按磁盘事实重新入选并重做；只有回执单元（评估/完成核验）失败才无可继续（没有回执就无法规划下一代），按 `failed` 收口。这样「持续执行到最终任务完成」不再被一次偶发单元失败打断。

### 10.1 自动创作出厂模板

`template-auto-authoring` 是连续创作模式，不是把普通长篇流水线简单循环执行。它保留六个互不依赖的阶段组：`stage-worldview`、`stage-characters`、`stage-outline`、`stage-body`、`stage-review`、`stage-publish`；`authoring.stages[].blockIds` 指向阶段组，每阶段建议批量均为 20，`maxGenerations: 500`，`noProgressLimit: 3`。模板应用与另存为模板都必须原样保留 `authoring` 配置。

阶段产物与执行约束：

- 世界观：读取已有设定后补缺口，写入 `设计/世界观/`。
- 角色：先维护 `设计/角色设计/00-角色索引.md`，再补角色档案；两者都落在 `设计/角色设计/`。
- 大纲：维护 `总纲/00-总纲.md`，按需补卷纲，并用章纲循环补完已有章纲；卷纲可缺省，不作为永远失败的硬门禁。
- 正文：使用 `source: { kind: "chapters", from: "outline" }`、`select.only: "unsatisfied"`、`concurrency: 1` 的循环，逐章写 `正文/{{item.name}}.txt`，同章串行维护伏笔台账并做只读一致性检查。
- 审阅：只读巡查结构、因果、人物、设定、残缺正文与未回收伏笔。
- 发布：至少硬门禁要求 `设计/封面设计/封面提示词.md` 与 `设计/发版介绍/发布资料.md` 非空且无占位符。

每个可写任务必须先读取目标及关联文件的磁盘实际内容：正确内容原样保留，半成品继续补完，只填真实缺口，禁止不看文件的盲目重写。同一代只执行选中的阶段，不依赖后续阶段或同轮其它阶段刚生成的数据；章纲循环与正文循环的工作集也在编译时冻结，新建章纲只能由下一代重新规划后进入正文循环。

#### 逐代规划与双重完成门禁

每代的流程是：读取磁盘 inventory 与上一次回执 → 选择仍有结构或语义缺口的阶段 → 按批量编译当前代计划并执行 → 程序硬门禁验收 → 解析只读回执 → 再读盘计算 inventory hash → settled 后重新规划下一代。单元键带 `g<generation>::` 前缀，历史代次、回执、批量与无进展计数保存在 `PipelineAuthoringState`，不会把上一代工作集误当成本代实时进度。

完成判定是结构门禁与语义门禁的合取，二者不能互相替代：

1. **结构门禁**只认程序事实：核心产物存在且非空、无占位符、章纲与正文对应、正文格式和字数达标、发版资料齐全等。模型说“完成”不能绕过结构缺口。
2. **语义门禁**由只读回执判断：故事是否真正收束、人物弧线与核心冲突是否兑现、是否有残缺章节、未决矛盾或未回收伏笔。章节数量、文件名或目录存在都不能证明故事完成。

评估任务必须先读实际项目文件，只输出一个 JSON 代码块，代码块外无文字：

```json
{"version":1,"phases":{"worldview":{"status":"complete|partial|missing","reason":"..."},"characters":{"status":"complete|partial|missing","reason":"..."},"outline":{"status":"complete|partial|missing","reason":"..."},"body":{"status":"complete|partial|missing","reason":"..."},"review":{"status":"complete|partial|missing","reason":"..."},"publish":{"status":"complete|partial|missing","reason":"..."}},"storyComplete":false,"nextAction":"continue|finish"}
```

完成核验任务同样先读实际文件并独立核验，只输出一个 JSON 代码块：

```json
{"version":1,"complete":false,"unresolved":["..."]}
```

`storyComplete=true` 要求六阶段均完整且叙事闭环；进入完成核验后，只有结构仍完整且 `complete=true`、`unresolved` 为空才结束运行。完成核验明确禁止仅凭章节数量宣称完结，也禁止忽略截断、只有标题、空段或明显未完的正文。

#### 时长、恢复与资源边界

- **没有墙钟执行上限**：不因运行持续超过某个时长而截止；`activeMs` 仅用于统计，`deadline` 仍只由 token 预算耗尽触发。
- **逐代重规划**：每代结束后重新读取磁盘事实，不用开跑时的静态清单推断后续产物；`maxGenerations` 是代次数保护，不是时长替代品。
- **暂停与恢复**：沿用同一 `runId`、`attempt + 1`、lease 与崩溃恢复规则。当前代次、计划、历史、回执和无进展计数随 `authoring-generation` / `authoring-settled` 事件重放，并持久化在 `plan.json`；恢复后从中断边界继续，不跳过未完成的硬门禁或语义核验。
- **无进展停止**：含可写单元的一代结束后重新计算 inventory hash；若与开跑前相同，连续无进展计数加一，达到 `noProgressLimit` 后以 `failed` 停止并给出明确原因。纯只读代不累加该计数；磁盘内容或 inventory 路径/存在性/截断状态变化会重置计数；仅修改 mtime 不算进展。
- **保留的资源限制**：阶段批量、循环并发、供应商并发、workflow 单轮总单元/代理上限、token 预算、产物读取字节与条目上限、网络重试/自动恢复额度、启动锁与 lease 均继续生效。批量超过 workflow 上限时由规划器逐级缩减，而不是取消资源保护。

## 11. 测试契约

- 单元失败一次修复后仍失败 → `failed`，下游继续，运行 `partial`。
- ASCII 引号只记 advisory，不阻断。
- 普通流水线无自动语义核验，readonly 任务产出报告；自动创作额外执行结构门禁与只读回执语义门禁。
- 每个单元最多一次质量修复。
- 手动暂停/强制暂停/继续；同一 runId。
- 网络中断自动暂停与恢复；auth 暂停不自动重试。
- 崩溃恢复；活跃时间不计暂停。
- token 预算耗尽进入 `deadline`；超长 `activeMs` 不触发 deadline，运行仍继续到终态。
- 空工作集、缺失输入与续跑。
- 旧运行记录忽略。
