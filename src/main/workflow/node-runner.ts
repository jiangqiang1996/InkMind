// 节点单次尝试执行器：每个节点尝试开一个独立会话，全程只通过交接包传递信息
import { randomUUID } from 'node:crypto'
import type { FileChangeSummary, ToolEventSummary } from '../../shared/types/index.js'
import type {
  WorkflowConversationMessage,
  WorkflowDecisionVerdict,
  WorkflowHandoff,
  WorkflowNode,
  WorkflowSessionProfile,
} from '../../shared/types/workflow.js'
import { C } from '../../shared/app-config.js'
import { describeError } from '../../shared/error-text.js'
import { replacePlaceholder } from '../../shared/text-template.js'
import {
  buildDecisionNodePrompt,
  buildPromptNodePrompt,
  summarizeOutput,
  type NodeIncomingContext,
} from '../../shared/workflow/handoff.js'
import { parseDecisionVerdict } from '../../shared/workflow/decision.js'
import { promptWithContinuation } from '../agent/session-prompt.js'
import type { DshSession } from '../agent/dsh-runtime.js'
import { writeLog } from '../logger.js'
import { readArtifactFacts, snapshotWorkspaceFiles } from './artifact-io.js'
import {
  disposeWorkflowNodeSession,
  openWorkflowNodeSession,
  workflowSessionKey,
  type NodeProgressSink,
} from './session-launcher.js'

export type WorkflowInfraKind = 'network' | 'auth' | 'provider' | 'config'

export class WorkflowInfraError extends Error {
  constructor(readonly kind: WorkflowInfraKind, message: string) {
    super(message)
    this.name = 'WorkflowInfraError'
  }
}

export class WorkflowStallError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WorkflowStallError'
  }
}

export interface ExecuteNodeAttemptInput {
  cwd: string
  novelId: string
  agentDir: string
  runId: string
  node: WorkflowNode
  visit: number
  attempt: number
  signal: AbortSignal
  runInput?: string
  /** 本次运行的用户参数值（已按定义收敛） */
  params?: Record<string, string>
  /** 上游交接与分支上下文（执行/判断节点共用） */
  incoming?: NodeIncomingContext
  /** 判断节点历史结论（用于失败后重判时参考） */
  previousVerdicts?: WorkflowDecisionVerdict[]
  /** 当前循环项（写入交接包供后续节点识别） */
  loopItem?: string
  onProgress: (payload: NodeProgressSink) => void
}

export interface NodeAttemptOutcome {
  status: 'completed' | 'failed' | 'aborted'
  error?: string
  infraKind?: WorkflowInfraKind
  output: string
  conversation: WorkflowConversationMessage[]
  fileChanges: FileChangeSummary[]
  verdict?: WorkflowDecisionVerdict
  handoff?: WorkflowHandoff
  prompt: string
  sessionKey: string
  startedAt: string
  finishedAt: string
}

export function classifyInfraError(error: unknown): WorkflowInfraKind | undefined {
  if (error instanceof WorkflowStallError) return undefined
  if (error instanceof WorkflowInfraError) return error.kind
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error)
  if (/(?:配置缺失|未绑定模型|模型未配置)/i.test(text) && !/api key/i.test(text)) return 'config'
  if (/\b401\b|\b403\b|unauthorized|forbidden|invalid api key|missing api key|api key 未配置|api key 缺失|authentication|鉴权|密钥/i.test(text)) return 'auth'
  if (/ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|network|timeout|超时|连接|网络/i.test(text)) return 'network'
  if (/provider|供应商|模型调用|rate limit|\b429\b|\b5\d\d\b|server error|upstream|overloaded|bad gateway/i.test(text)) return 'provider'
  return undefined
}

function isAuthLike(text: string): boolean {
  return /\b401\b|\b403\b|unauthorized|forbidden|invalid api key|missing api key|api key 未配置|api key 缺失|authentication|鉴权|密钥/i.test(text)
}

interface WatchdogTiming {
  idleMs: number
  checkIntervalMs: number
  reason: string
}

async function withPromptWatchdog<T>(
  session: Pick<DshSession, 'abort'>,
  options: { lastProgressAt: () => number; aborted: () => boolean; describe: string },
  task: () => Promise<T>,
): Promise<T> {
  const timing: WatchdogTiming = C().workflow.promptStall
  const stallError = (): Error => new WorkflowStallError(replacePlaceholder(timing.reason, '{minutes}', String(Math.max(1, Math.round(timing.idleMs / 60_000)))))
  let stalled = false
  let abortTimer: ReturnType<typeof setTimeout> | undefined
  let rejectStalled: ((error: Error) => void) | undefined
  const stalledResult = new Promise<never>((_resolve, reject) => { rejectStalled = reject })
  const check = (): void => {
    if (stalled || options.aborted()) return
    if (Date.now() - options.lastProgressAt() <= timing.idleMs) return
    stalled = true
    writeLog('warn', 'workflow', `${options.describe} idleMs=${timing.idleMs}`)
    try { session.abort() } catch { /* 已销毁 */ }
    abortTimer = setTimeout(() => rejectStalled?.(stallError()), 1000)
    abortTimer.unref?.()
  }
  const timer = setInterval(check, timing.checkIntervalMs)
  check()
  try {
    if (stalled) throw stallError()
    const outcome = await Promise.race([Promise.resolve().then(task), stalledResult])
    if (stalled) throw stallError()
    return outcome
  } catch (error) {
    if (stalled) throw stallError()
    throw error
  } finally {
    clearInterval(timer)
    if (abortTimer) clearTimeout(abortTimer)
  }
}

export async function executeNodeAttempt(input: ExecuteNodeAttemptInput): Promise<NodeAttemptOutcome> {
  const { node, cwd, agentDir, runId, visit, attempt, signal } = input
  if (node.kind === 'loop') throw new Error('循环节点不通过模型会话执行')
  const startedAt = new Date().toISOString()
  const sessionKey = workflowSessionKey(runId, node.id, visit, attempt)
  const profile: WorkflowSessionProfile = node.kind === 'decision'
    ? 'decision'
    : node.outputMode === 'write' ? 'prompt-write' : 'prompt-readonly'
  const agentId = node.kind === 'prompt' ? node.agentId : node.agentId
  if (!agentId) throw new Error(`节点「${node.title}」缺少执行代理`)
  const declaredWrites = node.kind === 'prompt' && node.outputMode === 'write' ? node.writes : []

  let prompt: string
  if (node.kind === 'prompt') {
    prompt = buildPromptNodePrompt({
      node,
      ...(input.runInput !== undefined ? { runInput: input.runInput } : {}),
      ...(input.params ? { params: input.params } : {}),
      ...(input.incoming ? { incoming: input.incoming } : {}),
    })
  } else {
    prompt = buildDecisionNodePrompt({
      node,
      ...(input.runInput !== undefined ? { runInput: input.runInput } : {}),
      ...(input.params ? { params: input.params } : {}),
      ...(input.incoming ? { incoming: input.incoming } : {}),
      ...(input.previousVerdicts ? { previousVerdicts: input.previousVerdicts } : {}),
    })
  }

  const conversation: WorkflowConversationMessage[] = []
  const toolEvents: ToolEventSummary[] = []
  let reasoningText = ''
  let streamedText = ''
  let outputTruncated = false
  let session: DshSession | undefined
  let taskId: string | undefined
  let fileChanges: FileChangeSummary[] = []
  const initialArtifacts = declaredWrites.length > 0
    ? await snapshotWorkspaceFiles(cwd, declaredWrites)
    : new Map<string, string | null>()

  const emit = (payload: NodeProgressSink): void => {
    if (signal.aborted) return
    input.onProgress(payload)
  }

  const pushMessage = (role: WorkflowConversationMessage['role'], content: string, extra: Partial<WorkflowConversationMessage> = {}): void => {
    conversation.push({
      id: randomUUID(),
      role,
      content,
      timestamp: new Date().toISOString(),
      ...extra,
    })
  }

  const snapshot = (status: NodeAttemptOutcome['status'], error?: string, extra: Partial<NodeAttemptOutcome> = {}): NodeAttemptOutcome => {
    const finishedAt = new Date().toISOString()
    if (status !== 'completed') {
      pushMessage('assistant', streamedText, {
        ...(reasoningText ? { reasoning: { content: reasoningText, loading: false } } : {}),
        ...(toolEvents.length > 0 ? { toolEvents: [...toolEvents] } : {}),
        ...(fileChanges.length > 0 ? { fileChanges: [...fileChanges] } : {}),
        ...(outputTruncated ? { truncated: true } : {}),
        failureReason: error ?? '执行失败',
      })
    } else if (extra.output !== undefined) {
      pushMessage('assistant', extra.output, {
        ...(reasoningText ? { reasoning: { content: reasoningText, loading: false } } : {}),
        ...(toolEvents.length > 0 ? { toolEvents: [...toolEvents] } : {}),
        ...(fileChanges.length > 0 ? { fileChanges: [...fileChanges] } : {}),
        ...(outputTruncated ? { truncated: true } : {}),
      })
    }
    return {
      status,
      ...(error ? { error } : {}),
      output: extra.output ?? streamedText,
      conversation,
      fileChanges: [...fileChanges],
      prompt,
      sessionKey,
      startedAt,
      finishedAt,
      ...(extra.infraKind ? { infraKind: extra.infraKind } : {}),
      ...(extra.verdict ? { verdict: extra.verdict } : {}),
      ...(extra.handoff ? { handoff: extra.handoff } : {}),
    }
  }

  try {
    const opened = await openWorkflowNodeSession({
      cwd,
      novelId: input.novelId,
      agentDir,
      runId,
      nodeId: node.id,
      nodeTitle: node.title,
      visit,
      attempt,
      profile,
      agentId,
      declaredWrites,
      sessionKey,
      signal,
      onProgress: payload => emit(payload),
    })
    session = opened.session
    taskId = opened.taskId
    fileChanges = opened.fileChanges
    let lastProgressAt = Date.now()
    const markProgress = (): void => { lastProgressAt = Date.now() }
    const subscribe = session.subscribe(event => {
      if (event.type === 'text_delta') {
        markProgress()
        streamedText += event.delta
        emit({ textDelta: event.delta })
      } else if (event.type === 'reasoning_delta') {
        markProgress()
        reasoningText += event.delta
        emit({ reasoningDelta: event.delta })
      } else if (event.type === 'tool_start') {
        markProgress()
        const item: ToolEventSummary = {
          id: event.callId ?? randomUUID(),
          tool: event.tool,
          phase: 'start',
          ...(event.paramsSummary ? { paramsSummary: event.paramsSummary } : {}),
          loading: true,
        }
        toolEvents.push(item)
        emit({
          toolEvent: {
            tool: event.tool,
            phase: 'start',
            ...(event.callId ? { callId: event.callId } : {}),
            ...(event.paramsSummary ? { paramsSummary: event.paramsSummary } : {}),
          },
        })
      } else if (event.type === 'tool_end') {
        markProgress()
        const loadingSameTool = toolEvents.filter(item => item.loading && item.tool === event.tool)
        const target = (event.callId === undefined ? undefined : loadingSameTool.find(item => item.id === event.callId))
          ?? loadingSameTool[loadingSameTool.length - 1]
        if (target) {
          target.phase = 'end'
          target.loading = false
          if (event.resultSummary) target.resultSummary = event.resultSummary
          if (typeof event.success === 'boolean') target.success = event.success
        }
        emit({
          toolEvent: {
            tool: event.tool,
            phase: 'end',
            ...(event.callId ? { callId: event.callId } : {}),
            ...(event.resultSummary ? { resultSummary: event.resultSummary } : {}),
            ...(typeof event.success === 'boolean' ? { success: event.success } : {}),
          },
        })
      }
    })
    // 订阅成功后才挂 abort 监听：subscribe 抛错时不会有监听留在运行级控制器上（无 finally 可摘）
    const onAbort = (): void => { try { session?.abort() } catch { /* ignore */ } }
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
    try {
      markProgress()
      const result = await withPromptWatchdog(
        session,
        { lastProgressAt: () => lastProgressAt, aborted: () => signal.aborted, describe: `workflow_node_stalled runId=${runId} node=${node.id} attempt=${attempt}` },
        () => promptWithContinuation(session!, prompt, {
          hasOutput: () => streamedText.trim().length > 0 || fileChanges.length > 0,
          aborted: () => signal.aborted,
        }),
      )
      if (signal.aborted) return snapshot('aborted', '任务已中止')
      outputTruncated = result.truncated
      if (result.interrupted) throw new Error('模型回合被中断')
      const runError = session.lastRunError()
      if (runError) {
        const message = `模型调用失败：${runError.message}`
        if (isAuthLike(runError.message)) throw new WorkflowInfraError('auth', runError.message)
        const kind = classifyInfraError(runError.message)
        if (kind === 'config') throw new WorkflowInfraError('config', runError.message)
        throw new WorkflowInfraError(kind ?? 'provider', message)
      }
      if (result.truncated && (node.kind === 'decision' || (node.kind === 'prompt' && node.outputMode === 'readonly'))) {
        throw new Error('模型输出达到长度上限被截断，未能完整交付')
      }
      const output = result.text.trim()
      if (node.kind === 'prompt') {
        const facts = await readArtifactFacts(cwd, declaredWrites)
        if (node.outputMode === 'write' && declaredWrites.length > 0) {
          const existing = new Set(facts.filter(item => item.exists).map(item => item.path.replaceAll('\\', '/')))
          const recorded = new Set(fileChanges.map(change => change.filePath.replaceAll('\\', '/')))
          const after = await snapshotWorkspaceFiles(cwd, declaredWrites)
          const missing = declaredWrites.filter(path => {
            const normalized = path.replaceAll('\\', '/')
            if (!existing.has(normalized)) return true
            if (recorded.has(normalized)) return false
            return after.get(normalized) === initialArtifacts.get(normalized)
          })
          if (missing.length > 0) {
            const anyExists = facts.some(item => item.exists)
            throw new Error(`${anyExists ? '节点未完整产出声明产物' : '节点未产出任何声明产物'}：${missing.join('、')}`)
          }
        }
        if (!output && !facts.some(item => item.exists)) {
          throw new Error('节点没有产出任何内容')
        }
        const handoff: WorkflowHandoff = {
          nodeId: node.id,
          nodeKind: 'prompt',
          title: node.title,
          visit,
          attempt,
          settledAt: new Date().toISOString(),
          status: 'completed',
          outputSummary: summarizeOutput(output),
          artifacts: facts,
          ...(input.loopItem ? { loopItem: input.loopItem } : {}),
        }
        return snapshot('completed', undefined, { output, handoff })
      }
      const parsed = parseDecisionVerdict(result.text)
      if (!parsed.ok) throw new Error(`判断结论无效：${parsed.error}`)
      const upstreamPaths = [...new Set((input.incoming?.sourceHandoff?.artifacts ?? []).map(item => item.path))]
      const facts = upstreamPaths.length > 0 ? await readArtifactFacts(cwd, upstreamPaths) : []
      const handoff: WorkflowHandoff = {
        nodeId: node.id,
        nodeKind: 'decision',
        title: node.title,
        visit,
        attempt,
        settledAt: new Date().toISOString(),
        status: 'completed',
        outputSummary: parsed.verdict.summary,
        artifacts: facts,
        verdict: parsed.verdict,
        ...(input.loopItem ? { loopItem: input.loopItem } : {}),
      }
      return snapshot('completed', undefined, { output, verdict: parsed.verdict, handoff })
    } finally {
      signal.removeEventListener('abort', onAbort)
      try { subscribe() } catch { /* ignore */ }
    }
  } catch (error) {
    if (signal.aborted) return snapshot('aborted', '任务已中止')
    const infraKind = error instanceof WorkflowInfraError ? error.kind : classifyInfraError(error)
    const message = describeError(error)
    writeLog('warn', 'workflow', `node_attempt_failed run=${runId} node=${node.id} visit=${visit} attempt=${attempt} detail=${message}`)
    return snapshot('failed', message, { ...(infraKind ? { infraKind } : {}) })
  } finally {
    await disposeWorkflowNodeSession(session, { cwd, ...(taskId ? { taskId } : {}) })
  }
}
