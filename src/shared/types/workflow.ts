// 工作流领域模型（画布节点 + 独立会话执行）
//
// 节点模型：
//   - prompt：通用提示词执行节点（独立会话写入/只读执行）
//   - review：审查节点（独立只读会话，输出结构化结论）
// 每个执行节点必须且只能配对一个审查节点；审查结论通过条件边决定去下一节点、回退或结束。

import type { FileChangeSummary, MessageRole, ReasoningCard, ToolEventSummary } from './index.js'

export const WORKFLOW_SCHEMA_VERSION = 1

export type WorkflowSessionProfile = 'prompt-write' | 'prompt-readonly' | 'review'

/** 工作流节点会话身份（主进程会话装配与工具守卫共用） */
export interface WorkflowSessionBinding {
  runId: string
  nodeId: string
  visit: number
  attempt: number
  profile: WorkflowSessionProfile
  /** 写入节点声明的产物相对路径白名单（只读/审查节点为空） */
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
  writes: string[]
  /** 节点累计访问次数上限；缺省取全局默认值 */
  maxVisits?: number
}

export interface WorkflowReviewNode extends WorkflowNodeBase {
  kind: 'review'
  criteria: string
  /** 审查代理；缺省取全局默认审查代理 */
  agentId?: string
}

export type WorkflowNode = WorkflowPromptNode | WorkflowReviewNode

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
  viewport?: WorkflowViewport
  createdAt: string
  updatedAt: string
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

export interface WorkflowReviewDefect {
  subject: string
  detail: string
  suggestion: string
}

export interface WorkflowReviewVerdict {
  pass: boolean
  summary: string
  defects: WorkflowReviewDefect[]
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
  nodeKind: 'prompt' | 'review'
  title: string
  visit: number
  attempt: number
  settledAt: string
  status: 'completed' | 'failed'
  outputSummary: string
  artifacts: WorkflowArtifactFact[]
  review?: WorkflowReviewVerdict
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
  verdict?: WorkflowReviewVerdict
  handoffSummary?: string
  handoff?: WorkflowHandoff
  /** 完成后的出边是否已处理（崩溃续跑检查点：避免已完成节点被误判为新访问） */
  transitioned?: boolean
}

export interface WorkflowNodeRunState {
  nodeId: string
  kind: 'prompt' | 'review'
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

export interface WorkflowRun {
  schemaVersion: typeof WORKFLOW_SCHEMA_VERSION
  runId: string
  workflowId: string
  novelId: string
  workflowName: string
  status: WorkflowRunStatus
  input?: string
  startedAt: string
  finishedAt?: string
  terminalReason?: string
  currentNodeId?: string
  entryNodeId: string
  nodeStates: Record<string, WorkflowNodeRunState>
  transitions: WorkflowTransition[]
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
  kind: 'prompt' | 'review'
  title: string
  visit: number
  attempt: number
  status: WorkflowAttemptStatus
  startedAt: string
  finishedAt?: string
  error?: string
  prompt: string
  conversation: WorkflowConversationMessage[]
  verdict?: WorkflowReviewVerdict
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
  kind: 'prompt' | 'review'
  title: string
  visit: number
  attempt: number
  agentId: string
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
  truncated?: boolean
}

export interface WorkflowNodeSettledPayload {
  runId: string
  workflowId: string
  nodeId: string
  kind: 'prompt' | 'review'
  title: string
  visit: number
  attempt: number
  status: WorkflowAttemptStatus
  verdict?: WorkflowReviewVerdict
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
