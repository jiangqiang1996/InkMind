// 工作流执行引擎：单令牌顺序状态机
// - 每次节点尝试都由 node-runner 新建独立会话；
// - 节点结算后生成交接包；审查节点只输出 pass/fail 结论；
// - 运行全程无人值守：自动重试、自动回退/前进、自动记录检查点，仅保留用户主动中止。
import type { WindowManager } from '../window-manager.js'
import { C } from '../../shared/app-config.js'
import { describeError } from '../../shared/error-text.js'
import { sendRendererEvent } from '../renderer-events.js'
import { writeLog } from '../logger.js'
import type {
  WorkflowAttemptDetail,
  WorkflowAttemptSummary,
  WorkflowAttemptStatus,
  WorkflowEdge,
  WorkflowEdgeWhen,
  WorkflowHandoff,
  WorkflowNode,
  WorkflowPromptNode,
  WorkflowReviewVerdict,
  WorkflowRun,
  WorkflowVisitSummary,
} from '../../shared/types/workflow.js'
import { WORKFLOW_SCHEMA_VERSION } from '../../shared/types/workflow.js'
import { pairedReviewNode, reviewOutgoingEdge, reviewedPromptNode } from '../../shared/workflow/graph.js'
import type { PromptIncomingContext } from '../../shared/workflow/handoff.js'
import { executeNodeAttempt, type NodeAttemptOutcome } from './node-runner.js'
import {
  appendWorkflowEvent,
  writeAttemptDetail,
  writeHandoff,
  writeRun,
} from './run-store.js'
import {
  registerWorkflowRun,
  unregisterWorkflowRun,
  type ActiveWorkflowEntry,
} from './run-registry.js'
import { acquireBackgroundTaskLease, releaseBackgroundTaskLease } from '../fs/background-lease.js'

export interface WorkflowEngineInput {
  windowManager: WindowManager
  cwd: string
  novelId: string
  agentDir: string
  run: WorkflowRun
  graph: WorkflowGraph
  fresh: boolean
}

interface WorkflowGraph {
  entryNodeId: string
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
}

function now(): string {
  return new Date().toISOString()
}

function nodeAgentId(node: WorkflowNode): string {
  return node.kind === 'prompt' ? node.agentId : (node.agentId ?? C().workflow.defaultReviewerAgentId)
}

const CRASH_INTERRUPTED_ERROR = '进程中断，本次尝试作废'

function countedAttempts(visit: WorkflowVisitSummary): number {
  return visit.attempts.filter(attempt => attempt.error !== CRASH_INTERRUPTED_ERROR).length
}

function nodeVisitLimit(graph: WorkflowGraph, node: WorkflowNode): number {
  if (node.kind === 'prompt') return node.maxVisits ?? C().workflow.defaultMaxVisits
  return reviewedPromptNode(graph, node.id)?.maxVisits ?? C().workflow.defaultMaxVisits
}

function latestCompletedHandoff(run: WorkflowRun, nodeId: string): WorkflowHandoff | undefined {
  const visits = run.nodeStates[nodeId]?.visits ?? []
  for (let i = visits.length - 1; i >= 0; i -= 1) {
    const visit = visits[i]!
    if (visit.status === 'completed' && visit.handoff) return visit.handoff
  }
  return undefined
}

function latestReviewVerdict(run: WorkflowRun, nodeId: string): WorkflowReviewVerdict | undefined {
  const visits = run.nodeStates[nodeId]?.visits ?? []
  for (let i = visits.length - 1; i >= 0; i -= 1) {
    const visit = visits[i]!
    if (visit.status === 'completed' && visit.verdict) return visit.verdict
  }
  return undefined
}

function latestVisitNumber(run: WorkflowRun, nodeId: string): number {
  const visits = run.nodeStates[nodeId]?.visits ?? []
  return visits.length
}

export class WorkflowEngine {
  private readonly input: WorkflowEngineInput
  private readonly run: WorkflowRun
  private readonly graph: WorkflowGraph
  private readonly byId: Map<string, WorkflowNode>
  private readonly controller = new AbortController()
  private finished = false
  private readonly leaseTaskId: string
  private readonly entry: ActiveWorkflowEntry
  private resolveSettled!: () => void
  private readonly settledPromise: Promise<void>

  constructor(input: WorkflowEngineInput) {
    this.input = input
    this.run = input.run
    this.graph = input.graph
    this.byId = new Map(input.graph.nodes.map(node => [node.id, node]))
    this.settledPromise = new Promise<void>(resolve => { this.resolveSettled = resolve })
    if (input.fresh) {
      this.run.currentNodeId = input.graph.entryNodeId
      for (const node of input.graph.nodes) this.ensureNodeState(node)
    }
    // 跨进程删除/迁移守卫：活动运行期间持有小说目录任务租约，终态统一释放
    this.leaseTaskId = `workflow:${input.run.runId}`
    acquireBackgroundTaskLease(input.cwd, this.leaseTaskId)
    this.entry = {
      novelId: input.novelId,
      runId: input.run.runId,
      workflowId: input.run.workflowId,
      isFinished: () => this.finished,
      run: () => this.run,
      abort: () => this.abort(),
      settled: this.settledPromise,
    }
    registerWorkflowRun(this.entry)
  }

  static start(input: WorkflowEngineInput): ActiveWorkflowEntry {
    const engine = new WorkflowEngine(input)
    setImmediate(() => { void engine.execute() })
    return engine.entry
  }

  abort(): void {
    this.controller.abort()
  }

  private ensureNodeState(node: WorkflowNode): void {
    if (this.run.nodeStates[node.id]) return
    this.run.nodeStates[node.id] = {
      nodeId: node.id,
      kind: node.kind,
      title: node.title,
      status: 'pending',
      visits: [],
    }
  }

  private send(channel: string, payload: unknown): void {
    try {
      sendRendererEvent(this.input.windowManager.getWebContents(this.input.novelId), channel, payload)
    } catch { /* 窗口已销毁 */ }
  }

  private async persist(): Promise<void> {
    try {
      await writeRun(this.input.cwd, this.run)
    } catch (error) {
      writeLog('error', 'workflow', `run_persist_failed run=${this.run.runId} detail=${describeError(error)}`)
    }
  }

  private async event(event: Record<string, unknown> & { type: string }): Promise<void> {
    await appendWorkflowEvent(this.input.cwd, this.run.runId, event)
  }

  private async execute(): Promise<void> {
    try {
      if (this.input.fresh) {
        this.run.status = 'running'
        await this.persist()
        await this.event({ type: 'run-started' })
      }
      await this.runLoop()
    } catch (error) {
      if (!this.finished) {
        await this.finalize(this.controller.signal.aborted ? 'aborted' : 'failed', describeError(error))
      }
    } finally {
      this.finished = true
      this.run.currentNodeId = undefined
      unregisterWorkflowRun(this.entry)
      releaseBackgroundTaskLease(this.input.cwd, this.leaseTaskId)
      this.resolveSettled()
    }
  }

  private async runLoop(): Promise<void> {
    for (;;) {
      const currentId = this.run.currentNodeId
      if (!currentId) {
        await this.finalize('completed')
        return
      }
      if (this.controller.signal.aborted) {
        await this.finalize('aborted', '工作流已中止')
        return
      }
      const node = this.byId.get(currentId)
      if (!node) {
        await this.finalize('failed', '当前节点不存在')
        return
      }
      this.ensureNodeState(node)
      const state = this.run.nodeStates[node.id]!
      let visit = state.visits[state.visits.length - 1]
      // 已完成但尚未处理出边的访问（崩溃续跑检查点）：只补做转移，不重复执行节点
      if (visit && visit.status === 'completed' && !visit.transitioned) {
        await this.processTransition(node, visit)
        continue
      }
      if (visit && (visit.status === 'failed' || visit.status === 'aborted')) {
        state.status = visit.status
        await this.finalize(visit.status === 'aborted' ? 'aborted' : 'failed', visit.error ?? '节点执行失败')
        return
      }
      // 新进入节点（首访、条件边回退或完成后的再次访问）：一律创建全新访问记录
      if (!visit || visit.status !== 'running') {
        const limit = nodeVisitLimit(this.graph, node)
        if (state.visits.length >= limit) {
          state.status = 'failed'
          await this.persist()
          await this.finalize('failed', `节点「${node.title}」达到最大访问次数 ${limit}`)
          return
        }
        visit = { visit: state.visits.length + 1, status: 'running', startedAt: now(), attempts: [] }
        state.visits.push(visit)
        state.status = 'running'
        this.run.stats.nodeRuns += 1
        await this.persist()
        await this.event({ type: 'node-enter', nodeId: node.id, visit: visit.visit })
      }

      // 崩溃续跑：上次写到一半的在途尝试作废，后续改用全新尝试与会话
      let hadRunningAttempt = false
      for (const attempt of visit.attempts) {
        if (attempt.status === 'running') {
          attempt.status = 'failed'
          attempt.finishedAt = now()
          attempt.error = CRASH_INTERRUPTED_ERROR
          hadRunningAttempt = true
        }
      }
      if (hadRunningAttempt) await this.persist()
      const completed = await this.runVisit(node, state, visit)
      if (!completed) return
    }
  }

  private buildPromptIncoming(node: WorkflowPromptNode): PromptIncomingContext | undefined {
    const transitions = this.run.transitions
    const transition = transitions[transitions.length - 1]
    if (!transition || transition.to !== node.id) return undefined
    if (transition.when === 'always') {
      // 执行节点的唯一 always 入边只会来自配对审查节点（流程上不会直接进入这里；兜底忽略）
    }
    const source = this.byId.get(transition.from)
    if (!source || source.kind !== 'review') return undefined
    const reviewed = reviewedPromptNode(this.graph, source.id)
    const reviewedHandoff = reviewed ? latestCompletedHandoff(this.run, reviewed.id) : undefined
    const targetLastHandoff = latestCompletedHandoff(this.run, node.id)
    return {
      when: transition.when,
      reviewTitle: source.title,
      ...(latestReviewVerdict(this.run, source.id) ? { verdict: latestReviewVerdict(this.run, source.id)! } : {}),
      ...(reviewed ? { reviewedNodeTitle: reviewed.title } : {}),
      ...(reviewedHandoff ? { reviewedHandoff } : {}),
      ...(targetLastHandoff ? { targetLastHandoff } : {}),
    }
  }

  private async runVisit(node: WorkflowNode, state: WorkflowRun['nodeStates'][string], visit: WorkflowVisitSummary): Promise<boolean> {
    const limit = C().workflow.attemptLimit
    const incoming = node.kind === 'prompt' ? this.buildPromptIncoming(node) : undefined
    for (;;) {
      if (this.controller.signal.aborted) {
        visit.status = 'aborted'
        visit.finishedAt = now()
        state.status = 'aborted'
        await this.persist()
        await this.finalize('aborted', '工作流已中止')
        return false
      }
      if (countedAttempts(visit) >= limit) {
        const lastError = visit.attempts.filter(attempt => attempt.error !== CRASH_INTERRUPTED_ERROR).at(-1)?.error ?? '未知错误'
        visit.status = 'failed'
        visit.finishedAt = now()
        visit.error = `节点「${node.title}」执行失败（已尝试 ${countedAttempts(visit)} 次）：${lastError}`
        state.status = 'failed'
        await this.persist()
        await this.finalize('failed', visit.error)
        return false
      }
      const attemptNo = visit.attempts.length + 1
      const startedAt = now()
      const attemptSummary: WorkflowAttemptSummary = { attempt: attemptNo, status: 'running' as WorkflowAttemptStatus, startedAt }
      visit.attempts.push(attemptSummary)
      this.run.stats.attempts += 1
      await this.persist()
      const payloadBase = {
        runId: this.run.runId,
        workflowId: this.run.workflowId,
        nodeId: node.id,
        kind: node.kind,
        title: node.title,
        visit: visit.visit,
        attempt: attemptNo,
      }
      this.send(C().ipcChannels.WORKFLOW_NODE_START, { ...payloadBase, agentId: nodeAgentId(node) })
      await this.event({ type: 'attempt-started', nodeId: node.id, visit: visit.visit, attempt: attemptNo })

      let outcome: NodeAttemptOutcome
      try {
        outcome = await executeNodeAttempt({
          cwd: this.input.cwd,
          novelId: this.input.novelId,
          agentDir: this.input.agentDir,
          runId: this.run.runId,
          node,
          visit: visit.visit,
          attempt: attemptNo,
          signal: this.controller.signal,
          ...(this.run.input !== undefined ? { runInput: this.run.input } : {}),
          ...(incoming ? { promptIncoming: incoming } : {}),
          ...(node.kind === 'review'
            ? { reviewInput: this.buildReviewInput(node) }
            : {}),
          onProgress: payload => {
            if (this.finished) return
            this.send(C().ipcChannels.WORKFLOW_NODE_PROGRESS, {
              runId: this.run.runId,
              nodeId: node.id,
              visit: visit.visit,
              attempt: attemptNo,
              ...payload,
            })
          },
        })
      } catch (error) {
        const failedAt = now()
        outcome = {
          status: 'failed',
          error: describeError(error),
          output: '',
          conversation: [],
          fileChanges: [],
          prompt: '',
          sessionKey: '',
          startedAt,
          finishedAt: failedAt,
        }
      }

      attemptSummary.status = outcome.status === 'completed' ? 'completed' : outcome.status === 'aborted' ? 'aborted' : 'failed'
      attemptSummary.finishedAt = outcome.finishedAt
      if (outcome.error) attemptSummary.error = outcome.error

      const detail: WorkflowAttemptDetail = {
        runId: this.run.runId,
        nodeId: node.id,
        kind: node.kind,
        title: node.title,
        visit: visit.visit,
        attempt: attemptNo,
        status: attemptSummary.status,
        startedAt,
        finishedAt: outcome.finishedAt,
        ...(outcome.error ? { error: outcome.error } : {}),
        prompt: outcome.prompt,
        conversation: outcome.conversation,
        ...(outcome.verdict ? { verdict: outcome.verdict } : {}),
        ...(outcome.handoff ? { handoff: outcome.handoff } : {}),
        ...(outcome.fileChanges.length > 0 ? { fileChanges: outcome.fileChanges } : {}),
        sessionKey: outcome.sessionKey,
      }
      try {
        await writeAttemptDetail(this.input.cwd, detail)
        if (outcome.handoff) await writeHandoff(this.input.cwd, this.run.runId, outcome.handoff)
      } catch (error) {
        writeLog('warn', 'workflow', `attempt_detail_persist_failed run=${this.run.runId} node=${node.id} detail=${describeError(error)}`)
      }

      if (outcome.status === 'aborted' || this.controller.signal.aborted) {
        visit.status = 'aborted'
        visit.finishedAt = now()
        state.status = 'aborted'
        await this.persist()
        this.send(C().ipcChannels.WORKFLOW_NODE_SETTLED, { ...payloadBase, status: 'aborted', error: outcome.error ?? '工作流已中止' })
        await this.event({ type: 'attempt-settled', nodeId: node.id, visit: visit.visit, attempt: attemptNo, status: 'aborted' })
        await this.finalize('aborted', '工作流已中止')
        return false
      }

      if (outcome.status === 'completed') {
        visit.status = 'completed'
        visit.finishedAt = now()
        if (outcome.verdict) visit.verdict = outcome.verdict
        if (outcome.handoff) {
          visit.handoff = outcome.handoff
          visit.handoffSummary = outcome.handoff.outputSummary
        }
        state.status = 'completed'
        await this.persist()
        this.send(C().ipcChannels.WORKFLOW_NODE_SETTLED, {
          ...payloadBase,
          status: 'completed',
          ...(outcome.verdict ? { verdict: outcome.verdict } : {}),
          ...(outcome.handoff?.outputSummary !== undefined ? { handoffSummary: outcome.handoff.outputSummary } : {}),
        })
        await this.event({ type: 'attempt-settled', nodeId: node.id, visit: visit.visit, attempt: attemptNo, status: 'completed' })
        return true
      }

      await this.persist()
      this.send(C().ipcChannels.WORKFLOW_NODE_SETTLED, { ...payloadBase, status: 'failed', error: outcome.error ?? '执行失败' })
      await this.event({ type: 'attempt-settled', nodeId: node.id, visit: visit.visit, attempt: attemptNo, status: 'failed', error: outcome.error })

      if (outcome.infraKind === 'auth' || outcome.infraKind === 'config') {
        visit.status = 'failed'
        visit.finishedAt = now()
        visit.error = outcome.infraKind === 'auth'
          ? `节点「${node.title}」鉴权失败：${outcome.error ?? '凭据无效'}`
          : `节点「${node.title}」配置错误：${outcome.error ?? '模型或供应商未配置'}`
        state.status = 'failed'
        await this.persist()
        await this.finalize('failed', visit.error)
        return false
      }
      if (countedAttempts(visit) >= limit) {
        visit.status = 'failed'
        visit.finishedAt = now()
        visit.error = `节点「${node.title}」执行失败（已尝试 ${countedAttempts(visit)} 次）：${outcome.error ?? '未知错误'}`
        state.status = 'failed'
        await this.persist()
        await this.finalize('failed', visit.error)
        return false
      }
      // 所有失败尝试均按退避序列等待后重试（无人值守：不等待用户决策）
      const backoff = C().workflow.retryBackoffMs
      const waitMs = backoff[Math.min(attemptNo - 1, backoff.length - 1)] ?? 1000
      const completedDelay = await this.delayAbortable(waitMs)
      if (!completedDelay) {
        visit.status = 'aborted'
        visit.finishedAt = now()
        state.status = 'aborted'
        await this.persist()
        await this.finalize('aborted', '工作流已中止')
        return false
      }
    }
  }

  private buildReviewInput(node: Extract<WorkflowNode, { kind: 'review' }>): {
    reviewedPrompt: WorkflowPromptNode
    reviewedVisit: number
    reviewedHandoff?: WorkflowHandoff
    previousVerdicts?: WorkflowReviewVerdict[]
  } {
    const reviewed = reviewedPromptNode(this.graph, node.id)
    if (!reviewed) throw new Error('审查节点缺少被审查的执行节点')
    const reviewedHandoff = latestCompletedHandoff(this.run, reviewed.id)
    const previousVerdicts = (this.run.nodeStates[node.id]?.visits ?? [])
      .map(visit => visit.verdict)
      .filter((verdict): verdict is WorkflowReviewVerdict => verdict !== undefined)
    return {
      reviewedPrompt: reviewed,
      reviewedVisit: Math.max(1, latestVisitNumber(this.run, reviewed.id)),
      ...(reviewedHandoff ? { reviewedHandoff } : {}),
      ...(previousVerdicts.length > 0 ? { previousVerdicts } : {}),
    }
  }

  private appendTransition(from: string, when: WorkflowEdgeWhen, to?: string, edgeId?: string): void {
    this.run.transitions.push({
      at: now(),
      from,
      ...(to ? { to } : {}),
      ...(edgeId ? { edgeId } : {}),
      when,
    })
  }

  private async emitTransition(from: string, to: string | undefined, when: WorkflowEdgeWhen, edgeId?: string): Promise<void> {
    this.send(C().ipcChannels.WORKFLOW_TRANSITION, {
      runId: this.run.runId,
      workflowId: this.run.workflowId,
      fromNodeId: from,
      ...(to ? { toNodeId: to } : {}),
      ...(edgeId ? { edgeId } : {}),
      when,
    })
    await this.event({ type: 'edge-taken', from, ...(to ? { to } : {}), when, ...(edgeId ? { edgeId } : {}) })
  }

  private async processTransition(node: WorkflowNode, visit: WorkflowVisitSummary): Promise<void> {
    visit.transitioned = true
    if (node.kind === 'prompt') {
      const review = pairedReviewNode(this.graph, node.id)
      const edge = this.graph.edges.find(item => item.from === node.id && item.to === review?.id && item.when === 'always')
      if (!review || !edge) {
        await this.finalize('failed', `执行节点「${node.title}」缺少配套审查节点`)
        return
      }
      this.run.currentNodeId = review.id
      this.appendTransition(node.id, 'always', review.id, edge.id)
      await this.persist()
      await this.emitTransition(node.id, review.id, 'always', edge.id)
      return
    }
    const verdict = visit.verdict
    if (!verdict) {
      await this.finalize('failed', `审查节点「${node.title}」缺少审查结论`)
      return
    }
    if (verdict.pass) {
      const passEdge = reviewOutgoingEdge(this.graph, node.id, 'pass')
      if (passEdge) {
        this.run.currentNodeId = passEdge.to
        this.appendTransition(node.id, 'pass', passEdge.to, passEdge.id)
        await this.persist()
        await this.emitTransition(node.id, passEdge.to, 'pass', passEdge.id)
        return
      }
      this.run.currentNodeId = undefined
      this.appendTransition(node.id, 'pass')
      await this.emitTransition(node.id, undefined, 'pass')
      await this.finalize('completed')
      return
    }
    const failEdge = reviewOutgoingEdge(this.graph, node.id, 'fail')
    if (failEdge) {
      this.run.currentNodeId = failEdge.to
      this.appendTransition(node.id, 'fail', failEdge.to, failEdge.id)
      await this.persist()
      await this.emitTransition(node.id, failEdge.to, 'fail', failEdge.id)
      return
    }
    this.run.currentNodeId = undefined
    this.appendTransition(node.id, 'fail')
    await this.emitTransition(node.id, undefined, 'fail')
    await this.finalize('failed', `审查节点「${node.title}」未通过：${verdict.summary}`)
  }

  private async delayAbortable(ms: number): Promise<boolean> {
    if (this.controller.signal.aborted) return false
    return new Promise<boolean>(resolve => {
      const timer = setTimeout(() => { cleanup(); resolve(true) }, Math.max(0, ms))
      timer.unref?.()
      const onAbort = (): void => { cleanup(); resolve(false) }
      const cleanup = (): void => {
        clearTimeout(timer)
        this.controller.signal.removeEventListener('abort', onAbort)
      }
      this.controller.signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  private async finalize(status: 'completed' | 'failed' | 'aborted', terminalReason?: string): Promise<void> {
    if (this.finished) return
    this.run.status = status
    this.run.finishedAt = now()
    if (terminalReason) this.run.terminalReason = terminalReason
    this.run.currentNodeId = undefined
    await this.persist()
    await this.event({ type: 'run-finished', status, ...(terminalReason ? { terminalReason } : {}) })
    this.send(C().ipcChannels.WORKFLOW_COMPLETE, {
      runId: this.run.runId,
      workflowId: this.run.workflowId,
      status,
      ...(terminalReason ? { terminalReason } : {}),
      ...(this.run.finishedAt ? { finishedAt: this.run.finishedAt } : {}),
    })
    writeLog(status === 'failed' ? 'warn' : 'info', 'workflow', `run_finished run=${this.run.runId} status=${status}${terminalReason ? ` reason=${terminalReason}` : ''}`)
    this.finished = true
  }
}

export function createFreshRun(params: {
  runId: string
  workflowId: string
  novelId: string
  workflowName: string
  graph: WorkflowGraph
  input?: string
}): WorkflowRun {
  const nodeStates: WorkflowRun['nodeStates'] = {}
  for (const node of params.graph.nodes) {
    nodeStates[node.id] = {
      nodeId: node.id,
      kind: node.kind,
      title: node.title,
      status: 'pending',
      visits: [],
    }
  }
  return {
    schemaVersion: WORKFLOW_SCHEMA_VERSION,
    runId: params.runId,
    workflowId: params.workflowId,
    novelId: params.novelId,
    workflowName: params.workflowName,
    status: 'pending',
    ...(params.input !== undefined ? { input: params.input } : {}),
    startedAt: now(),
    currentNodeId: params.graph.entryNodeId,
    entryNodeId: params.graph.entryNodeId,
    nodeStates,
    transitions: [],
    stats: { nodeRuns: 0, attempts: 0 },
  }
}
