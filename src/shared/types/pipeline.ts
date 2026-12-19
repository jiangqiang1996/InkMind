// 流水线领域模型（Pipeline 2.0）
//
// 设计真源：src/main/pipeline 编译/执行实现与 defaults/pipeline-templates.json 出厂模板
//
// 三层：
//   1. 定义层：PipelineDefinition.blocks = 区块树（task / loop / group）
//   2. 计划层：CompiledPlan = 不可变阶段计划 + 单元验收契约
//   3. 运行层：PipelineRun = 事件溯源运行 + 单元验收台账
//
// 不兼容旧运行记录：旧 run.json / events.jsonl 不解析、不迁移、不展示。
// 作者定义 schema 保持不变（task / loop / group）。

import type { FileChangeSummary, MessageRole, ReasoningCard, ToolEventSummary } from './index.js'

// ============================================================
// 声明层：区块树
// ============================================================

/** 声明式输入规格（编译期按单元形态派生，作者不配置）：当前只有写作上下文四件 */
export type PipelineReadSpec = { of: 'writing-context' } | { of: 'script-context' }

/** 循环范围控制：全部 / 前 N 项 / 后 N 项 / 第 M–N 项 / 仅缺失 / 仅判定不过。
 *  三种位置区间共用 `limit`（数量）与 `from`（1 基起点）：`from` 缺省 + `limit` = 前 N 项；
 *  `from` + `limit` = 第 from 起共 limit 项；只有 `from`（后 N 项）= 末 N 项，由 `from` 承载 N
 *  （`resolveRange` 按「起点 + 数量」求值，越界一律钳到合法区间）。 */
export interface PipelineWorkSetSelect {
  /** 数量：前 N 项 / 后 N 项 / 区间长度（M–N 的项数） */
  limit?: number
  /** 1 基起点：第 from 项起（缺省 = 首项）；只给 from 不给 limit 时 = 末 from 项 */
  from?: number
  only?: 'all' | 'missing' | 'unsatisfied'
}

/** 工作项集来源 */
export type PipelineWorkSetSource =
  | { kind: 'chapters'; from: 'outline' | 'body' }
  /** 剧本工作集：剧本/大纲 或 剧本/正文，`NNNN-标题` 契约与章节同构 */
  | { kind: 'scripts'; from: 'outline' | 'body' }
  | { kind: 'volumes' }
  | { kind: 'files'; baseDir: string; match: string }
  | { kind: 'manifest'; file: string }
  | { kind: 'catalog'; key: string }
  | { kind: 'items'; items: string[] }
  /** 持续创作规划器内部来源：携带真实章纲路径，仅供编译期使用，不进入持久化模板 schema */
  | { kind: 'chapter-items'; items: Array<{ label: string; path: string }> }

/** 硬门禁：只认程序事实，零模型开销 */
export type PipelineCheck =
  | { kind: 'file-exists'; path: string }
  | { kind: 'file-nonempty'; path: string; minWords?: number }
  | { kind: 'dir-nonempty'; path: string; minEntries?: number }
  | { kind: 'word-count'; min: number; max: number }
  | { kind: 'body-format' }
  /** 剧本正文（.script）结构与场次头判定；path 缺省取本单元首个产物 */
  | { kind: 'script-format'; path?: string }
  | { kind: 'no-placeholder'; path: string; patterns: string[] }
  /** 章纲目录内标题全书唯一（章号不同也算重复）：目录产物专属，靠文件名解析标题 */
  | { kind: 'chapter-title-unique'; path: string }

/** 风格指标：只记 advisory，不阻断 */
export type PipelineStyleMetric =
  | { kind: 'ai-flavor'; lexicon: string }
  | { kind: 'body-readability' }

/** 单元验收契约（编译期派生，运行期不可变） */
export interface PipelineAcceptanceContract {
  hard: PipelineCheck[]
  style: PipelineStyleMetric[]
  /** 整个单元最多一次质量修复（硬门禁与风格指标共用） */
  maxQualityRepairs: 1
}

/** 叶子区块：一个目标 + 一次模型会话 + 一份产物契约 */
export interface PipelineTaskBlock {
  kind: 'task'
  id: string
  goal: string
  agentId: string
  /** 声明式输出契约；mode='write' 时必填 */
  writes?: string[]
  /** write=正常写作；readonly=只读审阅（模型输出写入运行报告，不写小说文件） */
  mode?: 'write' | 'readonly'
  enabled?: boolean
}

/** 循环区块 */
export interface PipelineLoopBlock {
  kind: 'loop'
  id: string
  source: PipelineWorkSetSource
  select?: PipelineWorkSetSelect
  concurrency?: number
  children: PipelineBlock[]
  enabled?: boolean
}

/** 分组区块 */
export interface PipelineGroupBlock {
  kind: 'group'
  id: string
  mode: 'sequence' | 'parallel'
  children: PipelineBlock[]
  enabled?: boolean
}

export type PipelineBlock = PipelineTaskBlock | PipelineLoopBlock | PipelineGroupBlock

export type PipelineAuthoringPhase = 'worldview' | 'characters' | 'outline' | 'body' | 'review' | 'publish'

export interface PipelineAuthoringStageConfig {
  phase: PipelineAuthoringPhase
  blockIds: string[]
  batchSize: number
}

export interface PipelineAuthoringConfig {
  version: 1
  mode: 'continuous'
  assessmentBlockId: string
  assessmentAgentId: string
  completionBlockId: string
  completionAgentId: string
  stages: PipelineAuthoringStageConfig[]
  maxGenerations: number
  noProgressLimit: number
}

/** 流水线定义 */
export interface PipelineDefinition {
  id: string
  novelId: string
  name: string
  description?: string
  blocks: PipelineBlock[]
  /** 持续创作模式：逐代读盘、补缺口并核验，直到宿主确认结构与叙事均完成 */
  authoring?: PipelineAuthoringConfig
  createdAt: string
  updatedAt: string
}

/** 流水线模板适用作品类型：novel / screenplay 专属，shared 两类型共用 */
export type PipelineTemplateKind = 'novel' | 'screenplay' | 'shared'

/** 预定义流水线模板 */
export interface PipelineTemplate {
  id: string
  name: string
  description: string
  /** 适用作品类型（缺省按 shared 处理；出厂模板显式声明） */
  kind?: PipelineTemplateKind
  blocks: PipelineBlock[]
  authoring?: PipelineAuthoringConfig
}

// ============================================================
// 运行参数
// ============================================================

export interface PipelineRunParams {
  input?: string
  /** 数量：前 N 项 / 后 N 项 / 区间长度（M–N 的项数） */
  limit?: number
  /** 1 基起点：第 from 项起（缺省 = 首项）；只给 from 不给 limit 时 = 末 from 项 */
  from?: number
  /** 筛选：全部 / 仅缺失 / 仅判定不过 */
  only?: 'all' | 'missing' | 'unsatisfied'
}

// ============================================================
// 计划层
// ============================================================

export interface PipelineWorkItem {
  label: string
  path?: string
  placeholders: Record<string, string>
}

export interface PipelineUnitPlan {
  key: string
  blockPath: string[]
  item?: PipelineWorkItem
  task: PipelineTaskBlock
  agentId: string
  reads: PipelineReadSpec[]
  inputs: { path: string; hash: string }[]
  acceptance: PipelineAcceptanceContract
  fingerprint: string
  writes: string[]
  /** 写作上下文锚点（正文路径）：章纲循环写正文 / 手写正文任务共用；缺省 = 无正文锚点，只注入创作宪章 */
  bodyAnchor?: string
  /** 剧本上下文锚点（剧本大纲/正文路径）：剧本单元与剧本小说化单元共用 */
  scriptAnchor?: string
  readonly?: boolean
  /** 本单元允许的最大并行宽度（取所有祖先并行循环 concurrency 的最小值；缺省 = 不额外限制）。
   *  编译器据此把同一并行层切成多个批次，避免「声明 concurrency=2 实际起 10 个」。 */
  maxParallel?: number
  /** 并行宽度上限的来源循环（blockPath 拼接；同 key 的单元属于同一循环、共享一个轮次序列）。
   *  脚本层切批按它分桶：不同循环即使声明了相同宽度也不并轮，实际宽度才等于各循环的声明值。 */
  maxParallelLoopKey?: string
  /** 持续创作的结构化回执角色；普通只读审阅不解析 JSON */
  authoringReceipt?: 'assessment' | 'completion'
}

export interface PipelinePlanWarning {
  blockPath: string[]
  message: string
}

/** 编译产物：不可变计划 */
export interface PipelineUnitPlanSet {
  units: PipelineUnitPlan[]
  edges: [string, string][]
  warnings: PipelinePlanWarning[]
  estimate: { unitCount: number; modelCallEstimate: number; chapters: string[] }
  generation?: number
}

export interface PipelineAuthoringDefinition extends PipelineDefinition {
  authoring: PipelineAuthoringConfig
}

export interface PipelineAuthoringGenerationRecord {
  generation: number
  plan: PipelineUnitPlanSet
  selectedStages: PipelineAuthoringPhase[]
  batchIndex: number
  inventoryHash: string
  assessment?: unknown
  completion?: unknown
  noProgressCount: number
  settledAt: string
}

export interface PipelineAuthoringState {
  generation: number
  definition: PipelineAuthoringDefinition
  currentPlan: PipelineUnitPlanSet
  history: PipelineAuthoringGenerationRecord[]
  priorAssessment?: unknown
  priorCompletion?: unknown
  noProgressCount: number
  selectedStages: PipelineAuthoringPhase[]
  batchIndex: number
  inventoryHash: string
  completionRequested: boolean
  completionVerificationPending: boolean
}

// ============================================================
// 运行层
// ============================================================

/** 运行记录代际（写盘形态唯一真源） */
export const RUN_SCHEMA_VERSION = 2

/** 单元状态（无 blocked / stale） */
export type PipelineUnitStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'skipped'
  | 'satisfied'
  | 'interrupted'

/** 运行暂停原因 */
export type PipelinePauseReason = 'user' | 'network' | 'auth' | 'recovery'

/** 运行状态 */
export type PipelineRunStatus =
  | 'pending'
  | 'running'
  | 'paused'
  | 'completed'
  | 'completed_with_warnings'
  | 'partial'
  | 'failed'
  | 'aborted'
  | 'deadline'

/** 终态集合（主进程记录收口与渲染层状态元数据共用，新增状态只改这里） */
const TERMINAL_RUN_STATUSES = [
  'completed', 'completed_with_warnings', 'partial', 'failed', 'aborted', 'deadline',
] as const satisfies readonly PipelineRunStatus[]

/** 是否终态（pending/running/paused 之外） */
export function isTerminalRunStatus(status: PipelineRunStatus): boolean {
  return (TERMINAL_RUN_STATUSES as readonly PipelineRunStatus[]).includes(status)
}

/** 判定缺陷 */
export interface PipelineDefect {
  /** 缺陷所属产物（多产物单元必需；单产物可省） */
  path?: string
  line?: number
  subject: string
  excerpt?: string
  suggestion: string
  /** 候选/风格建议：不阻断 */
  advisory?: boolean
}

/** 单项硬门禁结论 */
export interface PipelineVerdict {
  kind: PipelineCheck['kind']
  passed: boolean
  reason?: string
  defects: PipelineDefect[]
  unavailable?: boolean
}

/** 风格指标结果（advisory） */
export interface PipelineStyleResult {
  kind: PipelineStyleMetric['kind']
  label: string
  count: number
  details: PipelineDefect[]
}

/** 一次尝试留痕 */
interface PipelineAttemptRecord {
  index: number
  kind: 'initial' | 'infra' | 'repair'
  startedAt: string
  finishedAt?: string
  reason?: string
  fixedDefects?: number
}

/** 流水线单元对话记录条目 */
export interface PipelineConversationMessage {
  id: string
  role: MessageRole
  content: string
  timestamp: string
  taskId?: string
  toolEvents?: ToolEventSummary[]
  reasoning?: ReasoningCard
  fileChanges?: FileChangeSummary[]
  failureReason?: string
  truncated?: boolean
}

export interface PipelineFileChange {
  filePath: string
  operation: 'create' | 'replace'
}

interface PipelineWriteRecovery {
  filePath: string
  ledgerPath?: string
  error: string
}

/** 验收台账 */
interface PipelineAcceptanceRecord {
  hard: PipelineVerdict[]
  style: PipelineStyleResult[]
  repairs: PipelineAttemptRecord[]
  inputs: Array<{ path: string }>
  outputs: string[]
  disposition: 'completed' | 'failed'
  /** 只读审阅任务的报告（运行目录相对路径） */
  reportPath?: string
}

/** 单元运行结果 */
export interface PipelineUnitResult {
  key: string
  status: PipelineUnitStatus
  label: string
  agentId: string
  blockPath: string[]
  itemLabel?: string
  startedAt?: string
  finishedAt?: string
  output?: string
  error?: string
  /** 硬门禁结论（字段名沿用 verdicts，语义只含硬门禁） */
  verdicts?: PipelineVerdict[]
  /** 风格指标（advisory） */
  style?: PipelineStyleResult[]
  /** 验收台账 */
  acceptance?: PipelineAcceptanceRecord
  attempts?: PipelineAttemptRecord[]
  fileChanges?: PipelineFileChange[]
  writeRecoveries?: PipelineWriteRecovery[]
  conversation?: PipelineConversationMessage[]
  warnings?: PipelineDefect[]
  reusedReason?: string
  versionIds?: string[]
  fingerprint?: string
  /** 只读审阅任务报告路径 */
  reportPath?: string
}

/** 流水线运行统计 */
interface PipelineRunStats {
  tokens: { input: number; output: number; cacheRead: number }
  modelCalls: number
  repairRounds: number
  failedUnits: number
}

/** 流水线运行记录 */
export interface PipelineRun {
  runId: string
  pipelineId: string
  novelId: string
  status: PipelineRunStatus
  schemaVersion: number
  startedAt: string
  finishedAt?: string
  pipelineName?: string
  params?: PipelineRunParams
  units: Record<string, PipelineUnitResult>
  plannedUnitCount: number
  stats: PipelineRunStats
  terminalReason?: string
  /** 暂停原因（status='paused' 时存在） */
  pauseReason?: PipelinePauseReason
  pausedAt?: string
  /** 网络暂停的下一次自动重试时间；自动恢复耗尽时为空 */
  retryAt?: string
  /** 本次网络暂停内已失败的自动恢复尝试数（跨重启持久化，成功恢复后清零） */
  networkResumeFailures?: number
  /** 最后一次可读错误 */
  lastError?: string
  /** 同一次运行内的执行尝试序号（暂停/恢复递增） */
  attempt: number
  resumeCount: number
  /** 活跃执行时间（暂停不计）；仅作统计，不构成执行截止 */
  activeMs: number
  /** 持续创作的代次状态；单元详情仍按 unitKey 查询 */
  authoring?: PipelineAuthoringState
}

/** 事件日志条目（唯一权威） */
export interface PipelineRunEvent {
  at: string
  type:
    | 'run-created'
    | 'plan-frozen'
    | 'run-started'
    | 'unit-started'
    | 'unit-settled'
    | 'unit-reset'
    | 'authoring-generation'
    | 'authoring-settled'
    | 'run-paused'
    | 'run-resumed'
    | 'run-finished'
    | 'run-aborted'
  runId: string
  unitKey?: string
  payload?: unknown
}

// ============================================================
// IPC 请求 / 响应
// ============================================================

export interface PipelineListRequest {
  novelId: string
}

export interface PipelineListResponse {
  pipelines: PipelineDefinition[]
}

export interface PipelineCreateRequest {
  novelId: string
  name: string
  description?: string
  blocks: PipelineBlock[]
  authoring?: PipelineAuthoringConfig
}

export interface PipelineCreateResponse {
  pipeline: PipelineDefinition
}

export interface PipelineUpdateRequest {
  novelId: string
  pipelineId: string
  name?: string
  description?: string
  blocks?: PipelineBlock[]
  authoring?: PipelineAuthoringConfig
}

export interface PipelineUpdateResponse {
  pipeline: PipelineDefinition
}

export interface PipelineDeleteRequest {
  novelId: string
  pipelineId: string
}

export interface PipelineDeleteResponse {
  deleted: boolean
}

export interface PipelinePlanRequest {
  novelId: string
  pipelineId: string
  params?: PipelineRunParams
}

export interface PipelinePlanResponse {
  plan: PipelineUnitPlanSet
}

export interface PipelineRunRequest {
  novelId: string
  pipelineId: string
  params?: PipelineRunParams
  /** 只重跑失败/中断单元：创建新运行，复用来源运行的完成单元 */
  resumeFromRunId?: string
}

export interface PipelineRunResponse {
  runId: string
  accepted: true
  unitKeys: string[]
  reused?: Array<Pick<PipelineUnitResult, 'key' | 'status'>>
}

export interface PipelineAbortRequest {
  novelId: string
  runId: string
}

export interface PipelineAbortResponse {
  aborted: boolean
}

export interface PipelinePauseRequest {
  novelId: string
  runId: string
  mode?: 'graceful' | 'force'
}

export interface PipelinePauseResponse {
  paused: boolean
}

export interface PipelineResumeRequest {
  novelId: string
  runId: string
}

export interface PipelineResumeResponse {
  resumed: boolean
}

export interface PipelineRunsListRequest {
  novelId: string
}

export interface PipelineRunsListResponse {
  runs: PipelineRun[]
}

export interface PipelineRunDetailRequest {
  novelId: string
  runId: string
  unitKey?: string
}

export interface PipelineRunDetailResponse {
  run: PipelineRun | null
  unit?: PipelineUnitResult
}

export interface PipelineTemplatesResponse {
  templates: PipelineTemplate[]
  factoryMissing?: PipelineTemplate[]
}

export type PipelineTemplateSaveRequest = PipelineTemplate

export interface PipelineTemplateSaveResponse {
  template: PipelineTemplate
}

export interface PipelineTemplateDeleteRequest {
  id: string
}

export interface PipelineTemplateDeleteResponse {
  deleted: boolean
}

// ============================================================
// 推送事件载荷
// ============================================================

export interface PipelineAuthoringStatePayload {
  runId: string
  pipelineId: string
  authoring: PipelineAuthoringState
}

export interface PipelineUnitStartPayload {
  runId: string
  pipelineId: string
  unitKey: string
  /** 任务标签（展示名）；缺省由渲染层回落单元键 */
  label?: string
  agentId?: string
  blockPath?: string[]
  itemLabel?: string
}

export interface PipelineUnitDonePayload {
  runId: string
  pipelineId: string
  result: PipelineUnitResult
}

export interface PipelineUnitErrorPayload {
  runId: string
  pipelineId: string
  unitKey: string
  error: string
  unitStatus: PipelineUnitStatus
  /** 完整单元结果（含 attempts/acceptance/fileChanges/writeRecoveries）：终态详情按此渲染 */
  result?: PipelineUnitResult
  label?: string
  agentId?: string
  blockPath?: string[]
  itemLabel?: string
  verdicts?: PipelineVerdict[]
  style?: PipelineStyleResult[]
  warnings?: PipelineDefect[]
  writeRecoveries?: PipelineWriteRecovery[]
}

export interface PipelineCompletePayload {
  runId: string
  pipelineId: string
  status: PipelineRunStatus
  stats: PipelineRunStats
  terminalReason?: string
  finishedAt?: string
  pauseReason?: PipelinePauseReason
  pausedAt?: string
  retryAt?: string
}

export interface PipelineProgressPayload {
  runId: string
  unitKey: string
  agentId: string
  textDelta?: string
  reasoningDelta?: string
  toolEvent?: {
    tool: string
    phase: 'start' | 'end'
    callId?: string
    paramsSummary?: string
    resultSummary?: string
    success?: boolean
  }
  turn?: {
    /** 单元提示词全文（已含任务输入块）：详情按原文展示，不再二次拼接 */
    instruction: string
    repair?: boolean
  }
  separator?: string
  fileChange?: FileChangeSummary
  truncated?: boolean
}
