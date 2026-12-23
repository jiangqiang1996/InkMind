// 工作流领域模型（画布节点 + 独立会话执行）
//
// 节点模型（自由连线，不再绑定成对出现）：
//   - prompt：执行节点（独立会话写入或只读执行），完成后沿唯一 always 出边进入下一节点；
//   - decision：判断节点（独立只读会话输出结构化真/假结论），沿 pass/fail 出边进入任意节点；
//   - loop：循环节点（按 items 列表逐项推进，沿 always 边进入循环体、pass 边离开循环）。
// 判断节点的真/假出口与循环体的回边共同组成任意循环，不设循环次数上限。

import type { FileChangeSummary, MessageRole, ReasoningCard, ToolEventSummary } from './index.js'

export const WORKFLOW_SCHEMA_VERSION = 2

export type WorkflowNodeKind = 'prompt' | 'decision' | 'loop'
export type WorkflowSessionProfile = 'prompt-write' | 'prompt-readonly' | 'decision'

/** 循环项占位符：节点指令与写入路径中用 {{item}} 引用当前循环项 */
export const WORKFLOW_ITEM_PLACEHOLDER = '{{item}}'

/** 保留参数名：{{item}} 与 {{input}} 是宿主占位符，参数不得占用 */
export const WORKFLOW_RESERVED_PARAMETER_KEYS = ['item', 'input', '__proto__', 'constructor', 'prototype'] as const

/**
 * 工作流参数定义：运行前由用户填写，节点指令与写入路径用 {{key}} 引用。
 * 参数是流水线的对外输入（如选题、风格、目标字数），节点只是消费方。
 */
export interface WorkflowParameter {
  /** 占位符名（{{key}}），同一工作流内唯一且不能是 item/input */
  key: string
  /** 显示名称（运行对话框与参数面板） */
  label: string
  /** 补充说明（运行对话框提示） */
  description?: string
  /** 默认值：运行时未填写则使用 */
  defaultValue?: string
  /** 必填：运行前必须填写非空值 */
  required?: boolean
  /** 多行输入（长文本参数） */
  multiline?: boolean
}

/** 工作流节点会话身份（主进程会话装配与工具守卫共用） */
export interface WorkflowSessionBinding {
  runId: string
  nodeId: string
  visit: number
  attempt: number
  profile: WorkflowSessionProfile
  /** 写入节点声明的产物相对路径白名单（只读/判断节点为空） */
  allowedWrites?: readonly string[]
}

export interface WorkflowPoint {
  x: number
  y: number
}

export interface WorkflowViewport {
  x: number
  y: number
  zoom: number
}

export interface WorkflowNodeBase {
  id: string
  title: string
  position: WorkflowPoint
}

export interface WorkflowPromptNode extends WorkflowNodeBase {
  kind: 'prompt'
  instruction: string
  agentId: string
  outputMode: 'write' | 'readonly'
  /** 声明产物路径；写入模式至少一个，可包含 {{item}} 占位符 */
  writes: string[]
}

export interface WorkflowDecisionNode extends WorkflowNodeBase {
  kind: 'decision'
  /** 用户自行编写的判断提示词/标准；模型输出严格 JSON 真假结论 */
  instruction: string
  /** 判断代理；缺省取全局默认判断代理 */
  agentId?: string
}

export interface WorkflowLoopNode extends WorkflowNodeBase {
  kind: 'loop'
  /** 依次执行的循环项列表（如章节文件名主干）；非空 */
  items: string[]
}

export type WorkflowNode = WorkflowPromptNode | WorkflowDecisionNode | WorkflowLoopNode

/**
 * 边条件：
 *   - always：执行节点的下一步边，或循环节点的循环体边；
 *   - pass：判断节点的真分支，或循环节点的全部迭代完成出口；
 *   - fail：判断节点的假分支。
 */
export type WorkflowEdgeWhen = 'always' | 'pass' | 'fail'

export interface WorkflowEdge {
  id: string
  from: string
  to: string
  when: WorkflowEdgeWhen
}

export interface WorkflowGraph {
  entryNodeId: string
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
}

export interface WorkflowDefinition {
  schemaVersion: typeof WORKFLOW_SCHEMA_VERSION
  id: string
  novelId: string
  name: string
  description?: string
  graph: WorkflowGraph
  /** 运行参数定义（可空）：运行前填写，节点指令用 {{key}} 引用 */
  parameters?: WorkflowParameter[]
  viewport?: WorkflowViewport
  createdAt: string
  updatedAt: string
}

// ============================================================
// 自定义节点模板（工作空间级节点库扩展）
// ============================================================

/** 用户基于画布节点保存的可复用节点模板（跨工作流，按作品领域隔离） */
export interface WorkflowNodeTemplate {
  id: string
  projectKind: 'novel' | 'screenplay'
  label: string
  description: string
  kind: WorkflowNodeKind
  title: string
  instruction?: string
  agentId?: string
  outputMode?: 'write' | 'readonly'
  writes: string[]
  items: string[]
  createdAt: string
  updatedAt: string
}

export interface WorkflowNodeTemplateListRequest {
  novelId?: string
}

export interface WorkflowNodeTemplateListResponse {
  templates: WorkflowNodeTemplate[]
}

export interface WorkflowNodeTemplateSaveRequest {
  novelId?: string
  projectKind: 'novel' | 'screenplay'
  label: string
  description?: string
  /** 画布上的节点原型；只保留可复用配置，ID 与坐标由实例化时重新生成 */
  node: WorkflowNode
}

export interface WorkflowNodeTemplateSaveResponse {
  template: WorkflowNodeTemplate
}

export interface WorkflowNodeTemplateDeleteRequest {
  novelId?: string
  id: string
}

export interface WorkflowNodeTemplateDeleteResponse {
  deleted: boolean
}

// ============================================================
// 运行记录
// ============================================================

export type WorkflowRunStatus = 'pending' | 'running' | 'completed' | 'failed' | 'aborted'
export type WorkflowNodeRunStatus = 'pending' | 'running' | 'completed' | 'failed' | 'aborted'
export type WorkflowVisitStatus = 'running' | 'completed' | 'failed' | 'aborted'
export type WorkflowAttemptStatus = 'running' | 'completed' | 'failed' | 'aborted'

const TERMINAL_RUN_STATUSES = ['completed', 'failed', 'aborted'] as const satisfies readonly WorkflowRunStatus[]

export function isTerminalWorkflowRunStatus(status: WorkflowRunStatus): boolean {
  return (TERMINAL_RUN_STATUSES as readonly WorkflowRunStatus[]).includes(status)
}

export interface WorkflowDecisionDefect {
  subject: string
  detail: string
  suggestion: string
}

export interface WorkflowDecisionVerdict {
  pass: boolean
  summary: string
  defects: WorkflowDecisionDefect[]
  requiredFixes: string[]
}

export interface WorkflowArtifactFact {
  path: string
  exists: boolean
  bytes?: number
  chars?: number
  excerpt?: string
}

export interface WorkflowHandoff {
  nodeId: string
  nodeKind: 'prompt' | 'decision'
  title: string
  visit: number
  attempt: number
  settledAt: string
  status: 'completed' | 'failed'
  outputSummary: string
  artifacts: WorkflowArtifactFact[]
  verdict?: WorkflowDecisionVerdict
  loopItem?: string
  error?: string
}

export interface WorkflowAttemptSummary {
  attempt: number
  status: WorkflowAttemptStatus
  startedAt: string
  finishedAt?: string
  error?: string
}

export interface WorkflowVisitSummary {
  visit: number
  status: WorkflowVisitStatus
  startedAt: string
  finishedAt?: string
  attempts: WorkflowAttemptSummary[]
  error?: string
  verdict?: WorkflowDecisionVerdict
  handoffSummary?: string
  handoff?: WorkflowHandoff
  /** 完成后的出边是否已处理（崩溃续跑检查点：避免已完成节点被误判为新访问） */
  transitioned?: boolean
}

export interface WorkflowNodeRunState {
  nodeId: string
  kind: WorkflowNodeKind
  title: string
  status: WorkflowNodeRunStatus
  visits: WorkflowVisitSummary[]
}

export interface WorkflowTransition {
  at: string
  from: string
  to?: string
  edgeId?: string
  when: WorkflowEdgeWhen
}

export interface WorkflowRunStats {
  nodeRuns: number
  attempts: number
}

/** 当前处于活动状态的循环帧（嵌套循环按栈保存，用于崩溃续跑） */
export interface WorkflowLoopFrame {
  nodeId: string
  /** 当前循环项下标（0 起） */
  index: number
  /** 该循环本次进入时对应的 visit 序号 */
  visit: number
}

export interface WorkflowRun {
  schemaVersion: typeof WORKFLOW_SCHEMA_VERSION
  runId: string
  workflowId: string
  novelId: string
  workflowName: string
  status: WorkflowRunStatus
  input?: string
  /** 本次运行的用户参数值（键为参数定义 key） */
  params?: Record<string, string>
  startedAt: string
  finishedAt?: string
  terminalReason?: string
  currentNodeId?: string
  entryNodeId: string
  nodeStates: Record<string, WorkflowNodeRunState>
  transitions: WorkflowTransition[]
  loopStack: WorkflowLoopFrame[]
  stats: WorkflowRunStats
}

export interface WorkflowConversationMessage {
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

export interface WorkflowAttemptDetail {
  runId: string
  nodeId: string
  kind: 'prompt' | 'decision'
  title: string
  visit: number
  attempt: number
  status: WorkflowAttemptStatus
  startedAt: string
  finishedAt?: string
  error?: string
  prompt: string
  conversation: WorkflowConversationMessage[]
  verdict?: WorkflowDecisionVerdict
  handoff?: WorkflowHandoff
  fileChanges?: FileChangeSummary[]
  /** 本次尝试独占的会话键（每次尝试都不同） */
  sessionKey: string
}

// ============================================================
// IPC 请求 / 响应
// ============================================================

export interface WorkflowListRequest {
  novelId: string
}

export interface WorkflowListResponse {
  workflows: WorkflowDefinition[]
}

export interface WorkflowCreateRequest {
  novelId: string
  name: string
  description?: string
  /** 可选：以预制模板创建 */
  templateId?: string
}

export interface WorkflowCreateResponse {
  workflow: WorkflowDefinition
}

export interface WorkflowUpdateRequest {
  novelId: string
  workflowId: string
  name?: string
  description?: string
  graph?: WorkflowGraph
  /** 整表覆盖参数定义；空数组表示清空 */
  parameters?: WorkflowParameter[]
  viewport?: WorkflowViewport
}

export interface WorkflowUpdateResponse {
  workflow: WorkflowDefinition
}

export interface WorkflowDeleteRequest {
  novelId: string
  workflowId: string
}

export interface WorkflowDeleteResponse {
  deleted: boolean
}

export interface WorkflowRunRequest {
  novelId: string
  workflowId: string
  input?: string
  /** 参数值（键必须在该工作流的参数定义中） */
  params?: Record<string, string>
}

export interface WorkflowRunResponse {
  runId: string
  accepted: true
}

export interface WorkflowAbortRequest {
  novelId: string
  runId: string
}

export interface WorkflowAbortResponse {
  aborted: boolean
}

export interface WorkflowRunsListRequest {
  novelId: string
}

export interface WorkflowRunsListResponse {
  runs: WorkflowRun[]
}

export interface WorkflowRunDetailRequest {
  novelId: string
  runId: string
}

export interface WorkflowRunDetailResponse {
  run: WorkflowRun | null
}

export interface WorkflowAttemptRequest {
  novelId: string
  runId: string
  nodeId: string
  visit: number
  attempt: number
}

export interface WorkflowAttemptResponse {
  attempt: WorkflowAttemptDetail | null
}

// ============================================================
// 推送事件载荷
// ============================================================

export interface WorkflowNodeStartPayload {
  runId: string
  workflowId: string
  nodeId: string
  kind: WorkflowNodeKind
  title: string
  visit: number
  attempt: number
  agentId: string
}

export interface WorkflowLoopProgress {
  current: number
  total: number
  item: string
}

export interface WorkflowNodeProgressPayload {
  runId: string
  nodeId: string
  visit: number
  attempt: number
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
  fileChange?: FileChangeSummary
  loop?: WorkflowLoopProgress
  truncated?: boolean
}

export interface WorkflowNodeSettledPayload {
  runId: string
  workflowId: string
  nodeId: string
  kind: WorkflowNodeKind
  title: string
  visit: number
  attempt: number
  status: WorkflowAttemptStatus
  verdict?: WorkflowDecisionVerdict
  error?: string
  handoffSummary?: string
}

export interface WorkflowTransitionPayload {
  runId: string
  workflowId: string
  fromNodeId: string
  toNodeId?: string
  edgeId?: string
  when: WorkflowEdgeWhen
}

export interface WorkflowCompletePayload {
  runId: string
  workflowId: string
  status: WorkflowRunStatus
  terminalReason?: string
  finishedAt?: string
}
