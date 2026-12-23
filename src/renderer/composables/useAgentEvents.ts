import { computed, reactive, getCurrentInstance, onUnmounted, type ComputedRef } from 'vue'
import type {
  AgentErrorPayload,
  AgentSessionPrunedPayload,
  CompactionPayload,
  ContextUsagePayload,
  DonePayload,
  PendingCancelledPayload,
  PendingDeliveredPayload,
  ReasoningPayload,
  SubSessionEventPayload,
  TextDeltaPayload,
  ToolEventPayload,
} from '@shared/types/agent'
import type { FileChangeSummary } from '@shared/types'
import { describeThrown } from '../utils/errors'

interface TreeChangedPayload {
  changedPaths: string[]
}

/** 直接复用主进程版本仓库的落盘摘要，保持任务关联与版本标识一致。 */
export type FileChangePayload = FileChangeSummary

export interface WorkspaceAgentEventHandlers {
  isOwnTask?: (taskId: string) => boolean
  onTreeChanged: (payload: TreeChangedPayload) => void
  onTextDelta: (payload: TextDeltaPayload) => void
  onReasoning: (payload: ReasoningPayload) => void
  onToolEvent: (payload: ToolEventPayload) => void
  onDone: (payload: DonePayload) => void
  onError: (payload: AgentErrorPayload) => void
  onContextUsage: (payload: ContextUsagePayload) => void
  onFileChange: (payload: FileChangePayload) => void
  onSubSessionEvent: (payload: SubSessionEventPayload) => void
  onCompaction: (payload: CompactionPayload) => void
  onPendingDelivered: (payload: PendingDeliveredPayload) => void
  onPendingCancelled: (payload: PendingCancelledPayload) => void
  onSessionPruned: (payload: AgentSessionPrunedPayload) => void
}

export interface AgentEventBridge {
  aiProgress: { chars: number; tools: number; currentTool: string }
  aiProgressText: ComputedRef<string>
  start: () => void
  stop: () => void
  noteChars: (chars: number) => void
  noteToolStart: (tool: string, callId?: string) => void
  noteToolEnd: (tool: string, callId?: string) => void
}

function logBridgeFailure(message: string, error?: unknown): void {
  try {
    const write = window.inkmind?.log?.write
    if (typeof write === 'function') {
      const detail = error === undefined ? '' : `: ${describeThrown(error)}`
      Promise.resolve(write('error', `${message}${detail}`, 'use-agent-events')).catch(() => {})
    }
  } catch {
    // 日志桥不可用时保持事件桥的降级行为。
  }
}

export function useAgentEvents(handlers: WorkspaceAgentEventHandlers): AgentEventBridge {
  const aiProgress = reactive({ chars: 0, tools: 0, currentTool: '' })
  const removers: Array<() => void> = []
  let generation = 0
  let toolSequence = 0
  /** 活动实例按启动顺序保存；Map 重复写同名工具不会更新插入顺序，故不能依赖 Map.keys()。 */
  let activeTools: Array<{ key: string; tool: string }> = []

  const aiProgressText = computed(() => {
    const parts: string[] = []
    if (aiProgress.chars > 0) parts.push(`已输出 ${aiProgress.chars} 字`)
    if (aiProgress.tools > 0) parts.push(`已执行 ${aiProgress.tools} 次工具调用`)
    if (aiProgress.currentTool) parts.push(`当前：${aiProgress.currentTool}`)
    return parts.join(' · ')
  })

  function resetProgress() {
    aiProgress.chars = 0
    aiProgress.tools = 0
    aiProgress.currentTool = ''
    activeTools = []
    toolSequence = 0
  }

  function noteChars(chars: number) {
    if (Number.isFinite(chars) && chars >= 0) aiProgress.chars = chars
  }

  function noteToolStart(tool: string, callId?: string) {
    const key = callId || `anonymous:${++toolSequence}`
    const existing = activeTools.findIndex(item => item.key === key)
    if (existing >= 0) {
      activeTools[existing] = { key, tool }
      aiProgress.currentTool = tool
      return
    }
    activeTools.push({ key, tool })
    aiProgress.tools += 1
    aiProgress.currentTool = tool
  }

  function noteToolEnd(tool: string, callId?: string) {
    const index = callId
      ? activeTools.findIndex(item => item.key === callId)
      : activeTools.map(item => item.tool).lastIndexOf(tool)
    if (index < 0) return
    activeTools.splice(index, 1)
    aiProgress.currentTool = activeTools.at(-1)?.tool ?? ''
  }

  function stop() {
    generation += 1
    const activeRemovers = removers.splice(0)
    for (const remove of activeRemovers) {
      try { remove() } catch { /* 继续清理其余监听 */ }
    }
    resetProgress()
  }

  function start() {
    stop()
    const currentGeneration = generation
    if (!window.inkmind?.agent || !window.inkmind?.editor) {
      logBridgeFailure('useAgentEvents API 不可用，事件订阅已跳过')
      return
    }
    const register = <T>(subscribe: ((cb: (payload: T) => void) => () => void) | undefined, cb: (payload: T) => void) => {
      if (typeof subscribe !== 'function') throw new Error('事件订阅接口不可用')
      removers.push(subscribe(payload => {
        if (currentGeneration === generation) cb(payload)
      }))
    }
    try {
      register(window.inkmind.editor.onTreeChanged, handlers.onTreeChanged)
      register(window.inkmind.agent.onTextDelta, handlers.onTextDelta)
      register(window.inkmind.agent.onReasoning, handlers.onReasoning)
      register(window.inkmind.agent.onToolEvent, handlers.onToolEvent)
          register(window.inkmind.agent.onDone, (payload) => {
        try { handlers.onDone(payload) } finally {
          if (!handlers.isOwnTask || handlers.isOwnTask(payload.taskId)) resetProgress()
        }
      })
      register(window.inkmind.agent.onError, (payload) => {
        try { handlers.onError(payload) } finally {
          if (!handlers.isOwnTask || handlers.isOwnTask(payload.taskId)) resetProgress()
        }
      })
      register(window.inkmind.agent.onContextUsage, handlers.onContextUsage)
      register(window.inkmind.agent.onFileChange, handlers.onFileChange)
      register(window.inkmind.agent.onSubSessionEvent, handlers.onSubSessionEvent)
      register(window.inkmind.agent.onCompaction, handlers.onCompaction)
      register(window.inkmind.agent.onPendingDelivered, handlers.onPendingDelivered)
      register(window.inkmind.agent.onPendingCancelled, handlers.onPendingCancelled)
      register(window.inkmind.agent.onSessionPruned, handlers.onSessionPruned)
    } catch (error) {
      stop()
      logBridgeFailure('useAgentEvents 事件订阅注册失败，已回滚全部监听', error)
    }
  }

  if (getCurrentInstance()) onUnmounted(stop)

  return { aiProgress, aiProgressText, start, stop, noteChars, noteToolStart, noteToolEnd }
}
