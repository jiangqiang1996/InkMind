// 工作流执行引擎：单令牌状态机（执行 / 判断 / 循环自由连线）
// - 每次节点尝试都由 node-runner 新建独立会话；
// - 执行节点结算后沿唯一 always 出边前进，无出边即成功结束；
// - 判断节点输出 pass/fail 结论，沿 pass/fail 边流转，无对应边时真=成功、假=失败；
// - 循环节点按 items 逐项推进，沿 always 边进入循环体、pass 边离开循环，不限制循环次数；
// - 运行全程无人值守：自动重试模型瞬时错误、自动记录检查点，仅保留用户主动中止。
import type { WindowManager } from '../window-manager.js'
import { C } from '../../shared/app-config.js'
import { describeError } from '../../shared/error-text.js'
import { sendRendererEvent } from '../renderer-events.js'
import { writeLog } from '../logger.js'
import type {
  WorkflowAttemptDetail,
  WorkflowAttemptSummary,
  WorkflowAttemptStatus,
  WorkflowDecisionNode,
  WorkflowDecisionVerdict,
  WorkflowEdgeWhen,
  WorkflowGraph,
  WorkflowHandoff,
  WorkflowLoopFrame,
  WorkflowLoopProgress,
  WorkflowNode,
  WorkflowPromptNode,
  WorkflowNodeRunState,
  WorkflowRun,
  WorkflowVisitSummary,
} from '../../shared/types/workflow.js'
import { WORKFLOW_SCHEMA_VERSION } from '../../shared/types/workflow.js'
import type { WorkKind } from '../../shared/work-kind.js'
import {
  hasWorkflowItemPlaceholder,
  normalizeArtifactTemplatePath,
  outgoingEdge,
} from '../../shared/workflow/graph.js'
import { hasUnresolvedWorkflowPlaceholder, resolveWorkflowTemplateValues } from '../../shared/workflow/parameters.js'
import type { NodeIncomingContext } from '../../shared/workflow/handoff.js'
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
  /** 当前作品领域：判断节点缺省代理与校验按领域选择 */
  projectKind: WorkKind
}

interface LoopContext {
  item: string
  index: number
  total: number
  loopNodeId: string
  loopTitle: string
}

function now(): string {
  return new Date().toISOString()
}

function nodeAgentId(node: WorkflowPromptNode | WorkflowDecisionNode, projectKind: WorkKind): string {
  if (node.kind === 'prompt') return node.agentId
  return node.agentId ?? (projectKind === 'screenplay' ? C().agents.screenplayGeneralId : C().agents.novelGeneralId)
}

const CRASH_INTERRUPTED_ERROR = '进程中断，本次尝试作废'
const MAX_PREVIOUS_VERDICTS = 5

function countedAttempts(visit: WorkflowVisitSummary): number {
  return visit.attempts.filter(attempt => attempt.error !== CRASH_INTERRUPTED_ERROR).length
}

function latestCompletedHandoff(run: WorkflowRun, nodeId: string, loopItem?: string): WorkflowHandoff | undefined {
  const visits = run.nodeStates[nodeId]?.visits ?? []
  for (let i = visits.length - 1; i >= 0; i -= 1) {
    const visit = visits[i]!
    if (visit.status !== 'completed' || !visit.handoff) continue
    if (loopItem !== undefined && visit.handoff.loopItem !== loopItem) continue
    return visit.handoff
  }
  return undefined
}

function latestCompletedVerdict(run: WorkflowRun, nodeId: string, loopItem?: string): WorkflowDecisionVerdict | undefined {
  const visits = run.nodeStates[nodeId]?.visits ?? []
  for (let i = visits.length - 1; i >= 0; i -= 1) {
    const visit = visits[i]!
    if (visit.status !== 'completed' || !visit.verdict) continue
    if (loopItem !== undefined && visit.handoff?.loopItem !== loopItem) continue
    return visit.verdict
  }
  return undefined
}

function completedVerdicts(run: WorkflowRun, nodeId: string, loopItem?: string): WorkflowDecisionVerdict[] {
  const visits = run.nodeStates[nodeId]?.visits ?? []
  const verdicts = visits
    .filter(visit => loopItem === undefined || visit.handoff?.loopItem === loopItem)
    .map(visit => visit.verdict)
    .filter((verdict): verdict is WorkflowDecisionVerdict => verdict !== undefined)
  return verdicts.slice(-MAX_PREVIOUS_VERDICTS)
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
      if (!Array.isArray(this.run.loopStack)) this.run.loopStack = []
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

  private ensureNodeState(node: WorkflowNode): WorkflowNodeRunState {
    let state = this.run.nodeStates[node.id]
    if (!state) {
      state = {
        nodeId: node.id,
        kind: node.kind,
        title: node.title,
        status: 'pending',
        visits: [],
      }
      this.run.nodeStates[node.id] = state
    }
    return state
  }

  private send(channel: string, payload: unknown): void {
    try {
      sendRendererEvent(this.input.windowManager.getWebContents(this.input.novelId), channel, payload)
    } catch { /* 窗口已销毁 */ }
  }

  private async persist(): Promise<boolean> {
    try {
      await writeRun(this.input.cwd, this.run)
      return true
    } catch (error) {
      writeLog('error', 'workflow', `run_persist_failed run=${this.run.runId} detail=${describeError(error)}`)
      return false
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

  private currentLoopContext(): LoopContext | undefined {
    const stack = this.run.loopStack
    const top = stack[stack.length - 1]
    if (!top) return undefined
    const node = this.byId.get(top.nodeId)
    if (!node || node.kind !== 'loop') return undefined
    const item = node.items[top.index]
    if (item === undefined) return undefined
    return { item, index: top.index + 1, total: node.items.length, loopNodeId: node.id, loopTitle: node.title }
  }

  /** 将 {{item}}/{{参数名}} 解析为当前循环项与运行参数；不在循环中却使用 {{item}} 时确定性失败 */
  private materializeNode(node: WorkflowPromptNode | WorkflowDecisionNode, loop: LoopContext | undefined): WorkflowPromptNode | WorkflowDecisionNode {
    const values: Record<string, string> = { ...(this.run.params ?? {}) }
    if (loop) values.item = loop.item
    const resolveText = (text: string, field: string): string => {
      if (hasWorkflowItemPlaceholder(text) && !loop) throw new Error(`节点「${node.title}」的${field}使用了 {{item}}，但当前不在循环中`)
      return resolveWorkflowTemplateValues(text, values)
    }
    if (node.kind === 'decision') {
      return {
        ...node,
        instruction: resolveText(node.instruction, '判断提示词'),
        agentId: node.agentId ?? nodeAgentId(node, this.input.projectKind),
      }
    }
    const instruction = resolveText(node.instruction, '指令')
    let writes = node.writes
    if (node.outputMode === 'write') {
      // 写入路径只允许循环项与已声明参数（不放行任意运行输入，避免自由文本改变产物落点）
      const writeValues: Record<string, string> = { ...(this.run.params ?? {}) }
      if (loop) writeValues.item = loop.item
      const resolved: string[] = []
      for (const write of node.writes) {
        if (hasWorkflowItemPlaceholder(write) && !loop) {
          throw new Error(`节点「${node.title}」的写入路径使用了 {{item}}，但当前不在循环中`)
        }
        for (const [key, value] of Object.entries(writeValues)) {
          if (value === '' && write.includes(`{{${key}}}`)) {
            throw new Error(`节点「${node.title}」的写入路径参数「${key}」为空`)
          }
        }
        const path = resolveWorkflowTemplateValues(write, writeValues)
        if (hasUnresolvedWorkflowPlaceholder(path)) {
          throw new Error(`节点「${node.title}」的写入路径存在未解析占位符：${write}`)
        }
        const normalized = normalizeArtifactTemplatePath(path)
        if ('error' in normalized) throw new Error(`节点「${node.title}」的写入路径无效：${write}（${normalized.error}）`)
        resolved.push(normalized.path)
      }
      writes = [...new Set(resolved)]
    }
    return { ...node, instruction, writes }
  }

  private async runLoop(): Promise<void> {
    for (;;) {
      if (this.controller.signal.aborted) {
        await this.finalize('aborted', '工作流已中止')
        return
      }
      const currentId = this.run.currentNodeId
      if (!currentId) {
        await this.finalize('completed')
        return
      }
      const graphNode = this.byId.get(currentId)
      if (!graphNode) {
        await this.finalize('failed', '当前节点不存在')
        return
      }
      const state = this.ensureNodeState(graphNode)
      if (graphNode.kind === 'loop') {
        await this.executeLoopNode(graphNode, state)
        if (this.finished) return
        continue
      }
      const loop = this.currentLoopContext()
      let node: WorkflowPromptNode | WorkflowDecisionNode
      try {
        node = this.materializeNode(graphNode, loop)
      } catch (error) {
        state.status = 'failed'
        await this.persist()
        await this.finalize('failed', describeError(error))
        return
      }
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
      // 新进入节点（首访、分支回退或循环重入）：一律创建全新访问记录，不设次数上限
      if (!visit || visit.status !== 'running') {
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
      const completed = await this.runVisit(node, state, visit, loop)
      if (!completed) return
    }
  }

  private buildIncomingContext(node: WorkflowNode, loop: LoopContext | undefined): NodeIncomingContext | undefined {
    const transitions = this.run.transitions
    const transition = transitions[transitions.length - 1]
    const loopFields = loop
      ? { loopItem: loop.item, loopIndex: loop.index, loopTotal: loop.total }
      : {}
    if (!transition || transition.to !== node.id) {
      return loop ? { when: 'always', sourceKind: 'loop', sourceTitle: loop.loopTitle, ...loopFields } : undefined
    }
    const source = this.byId.get(transition.from)
    const sourceHandoff = source && source.kind !== 'loop' ? latestCompletedHandoff(this.run, source.id, loop?.item) : undefined
    const verdict = source?.kind === 'decision' ? latestCompletedVerdict(this.run, source.id, loop?.item) : undefined
    const targetLastHandoff = node.kind === 'prompt' ? latestCompletedHandoff(this.run, node.id, loop?.item) : undefined
    return {
      when: transition.when,
      ...(source ? { sourceId: source.id, sourceTitle: source.title, sourceKind: source.kind } : {}),
      ...(verdict ? { verdict } : {}),
      ...(sourceHandoff ? { sourceHandoff } : {}),
      ...(targetLastHandoff ? { targetLastHandoff } : {}),
      ...loopFields,
    }
  }

  private async sendLoopProgress(nodeId: string, frame: WorkflowLoopFrame, node: Extract<WorkflowNode, { kind: 'loop' }>): Promise<void> {
    const item = node.items[frame.index]
    if (item === undefined) return
    const loop: WorkflowLoopProgress = { current: frame.index + 1, total: node.items.length, item }
    this.send(C().ipcChannels.WORKFLOW_NODE_PROGRESS, {
      runId: this.run.runId,
      nodeId,
      visit: frame.visit,
      attempt: frame.index + 1,
      loop,
    })
    await this.event({ type: 'loop-progress', nodeId, visit: frame.visit, index: frame.index, total: node.items.length, item })
  }

  private async executeLoopNode(node: Extract<WorkflowNode, { kind: 'loop' }>, state: WorkflowNodeRunState): Promise<void> {
    if (this.controller.signal.aborted) {
      await this.finalize('aborted', '工作流已中止')
      return
    }
    const stack = this.run.loopStack
    let frame = stack[stack.length - 1]
    // 单令牌引擎不支持嵌套循环：进入另一个循环时若仍有未完成循环帧，确定失败而不是无限压栈重跑
    if (frame && frame.nodeId !== node.id) {
      const message = `循环节点「${node.title}」不能嵌套在其他循环中执行（嵌套循环不受支持）`
      state.status = 'failed'
      await this.persist()
      await this.finalize('failed', message)
      return
    }
    const returning = !!frame && frame.nodeId === node.id
    let freshStart = false
    if (returning) {
      frame!.index += 1
    } else {
      freshStart = true
      const visitNo = state.visits.length + 1
      const visit: WorkflowVisitSummary = { visit: visitNo, status: 'running', startedAt: now(), attempts: [] }
      state.visits.push(visit)
      state.status = 'running'
      frame = { nodeId: node.id, index: 0, visit: visitNo }
      stack.push(frame)
      this.run.stats.nodeRuns += 1
    }
    const currentFrame = frame!
    const loopVisit = state.visits.find(item => item.visit === currentFrame.visit)

    if (currentFrame.index >= node.items.length) {
      stack.pop()
      if (loopVisit) {
        loopVisit.status = 'completed'
        loopVisit.finishedAt = now()
      }
      state.status = 'completed'
      const payloadBase = {
        runId: this.run.runId, workflowId: this.run.workflowId, nodeId: node.id,
        kind: 'loop' as const, title: node.title, visit: currentFrame.visit, attempt: 1,
      }
      this.send(C().ipcChannels.WORKFLOW_NODE_SETTLED, { ...payloadBase, status: 'completed' })
      const exitEdge = outgoingEdge(this.graph, node.id, 'pass')
      if (exitEdge) {
        this.run.currentNodeId = exitEdge.to
        this.appendTransition(node.id, 'pass', exitEdge.to, exitEdge.id)
        await this.persist()
        await this.emitTransition(node.id, exitEdge.to, 'pass', exitEdge.id)
      } else {
        this.run.currentNodeId = undefined
        this.appendTransition(node.id, 'pass')
        await this.emitTransition(node.id, undefined, 'pass')
        await this.finalize('completed')
      }
      return
    }

    const bodyEdge = outgoingEdge(this.graph, node.id, 'always')
    if (!bodyEdge) {
      if (loopVisit) {
        loopVisit.status = 'failed'
        loopVisit.finishedAt = now()
        loopVisit.error = `循环节点「${node.title}」缺少循环体连线`
      }
      state.status = 'failed'
      await this.persist()
      await this.finalize('failed', `循环节点「${node.title}」缺少循环体连线`)
      return
    }
    this.run.currentNodeId = bodyEdge.to
    this.appendTransition(node.id, 'always', bodyEdge.to, bodyEdge.id)
    await this.persist()
    if (freshStart) {
      const payloadBase = {
        runId: this.run.runId, workflowId: this.run.workflowId, nodeId: node.id,
        kind: 'loop' as const, title: node.title, visit: currentFrame.visit, attempt: 1, agentId: '',
      }
      this.send(C().ipcChannels.WORKFLOW_NODE_START, payloadBase)
      await this.event({ type: 'node-enter', nodeId: node.id, visit: currentFrame.visit, loopTotal: node.items.length })
    }
    await this.sendLoopProgress(node.id, currentFrame, node)
    await this.emitTransition(node.id, bodyEdge.to, 'always', bodyEdge.id)
  }

  private async runVisit(
    node: WorkflowPromptNode | WorkflowDecisionNode,
    state: WorkflowNodeRunState,
    visit: WorkflowVisitSummary,
    loop: LoopContext | undefined,
  ): Promise<boolean> {
    const limit = C().workflow.attemptLimit
    const incoming = this.buildIncomingContext(node, loop)
    const previousVerdicts = node.kind === 'decision' ? completedVerdicts(this.run, node.id, loop?.item) : undefined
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
      this.send(C().ipcChannels.WORKFLOW_NODE_START, { ...payloadBase, agentId: nodeAgentId(node, this.input.projectKind) })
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
          ...(this.run.params !== undefined ? { params: this.run.params } : {}),
          ...(incoming ? { incoming } : {}),
          ...(node.kind === 'decision' && previousVerdicts ? { previousVerdicts } : {}),
          ...(loop ? { loopItem: loop.item } : {}),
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
        kind: node.kind === 'decision' ? 'decision' : 'prompt',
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
      // 模型瞬时错误按退避序列等待后重试（与流程循环次数无关）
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
      const edge = outgoingEdge(this.graph, node.id, 'always')
      if (edge) {
        this.run.currentNodeId = edge.to
        this.appendTransition(node.id, 'always', edge.to, edge.id)
        await this.persist()
        await this.emitTransition(node.id, edge.to, 'always', edge.id)
        return
      }
      this.run.currentNodeId = undefined
      this.appendTransition(node.id, 'always')
      await this.emitTransition(node.id, undefined, 'always')
      await this.finalize('completed')
      return
    }
    if (node.kind !== 'decision') {
      await this.finalize('failed', `节点「${node.title}」不是可流转的执行/判断节点`)
      return
    }
    const verdict = visit.verdict
    if (!verdict) {
      await this.finalize('failed', `判断节点「${node.title}」缺少判断结论`)
      return
    }
    if (verdict.pass) {
      const passEdge = outgoingEdge(this.graph, node.id, 'pass')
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
    const failEdge = outgoingEdge(this.graph, node.id, 'fail')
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
    await this.finalize('failed', `判断节点「${node.title}」未通过：${verdict.summary}`)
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
    const finishedAt = now()
    this.run.status = status
    this.run.finishedAt = finishedAt
    if (terminalReason) this.run.terminalReason = terminalReason
    this.run.currentNodeId = undefined
    if (status !== 'completed') {
      for (const state of Object.values(this.run.nodeStates)) {
        if (state.status === 'running') state.status = status
        for (const visit of state.visits) {
          if (visit.status !== 'running') continue
          visit.status = status
          visit.finishedAt = finishedAt
          if (!visit.error && terminalReason) visit.error = terminalReason
          for (const attempt of visit.attempts) {
            if (attempt.status !== 'running') continue
            attempt.status = status
            attempt.finishedAt = finishedAt
            if (!attempt.error && terminalReason) attempt.error = terminalReason
          }
        }
      }
    }
    // 中途检查点写失败可容忍（下次成功写会覆盖整档自愈）；但终态落盘失败时磁盘仍是旧 running，
    // 启动恢复会据此续跑——不能谎报 completed，改为 failed 收口并注明原因，让用户与恢复逻辑一致。
    const persisted = await this.persist()
    const statusToReport = !persisted && status === 'completed' ? 'failed' : status
    const reasonToReport = !persisted && status === 'completed'
      ? '运行已完成但最终状态写入失败，重启后将从最近的持久化检查点恢复'
      : terminalReason
    if (statusToReport !== status) {
      this.run.status = statusToReport
      this.run.terminalReason = reasonToReport
    }
    await this.event({ type: 'run-finished', status: statusToReport, ...(reasonToReport ? { terminalReason: reasonToReport } : {}) })
    this.send(C().ipcChannels.WORKFLOW_COMPLETE, {
      runId: this.run.runId,
      workflowId: this.run.workflowId,
      status: statusToReport,
      ...(reasonToReport ? { terminalReason: reasonToReport } : {}),
      ...(this.run.finishedAt ? { finishedAt: this.run.finishedAt } : {}),
    })
    writeLog(statusToReport === 'failed' ? 'warn' : 'info', 'workflow', `run_finished run=${this.run.runId} status=${statusToReport}${reasonToReport ? ` reason=${reasonToReport}` : ''}`)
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
  params?: Record<string, string>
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
    ...(params.params !== undefined ? { params: params.params } : {}),
    startedAt: now(),
    currentNodeId: params.graph.entryNodeId,
    entryNodeId: params.graph.entryNodeId,
    nodeStates,
    transitions: [],
    loopStack: [],
    stats: { nodeRuns: 0, attempts: 0 },
  }
}
