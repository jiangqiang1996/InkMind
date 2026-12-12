import { defineStore } from 'pinia'
import { ref } from 'vue'
import type {
  AgentGoalChangedPayload,
  AgentGoalStatePayload,
  AgentRunCommandRequest,
  AgentRunCommandResponse,
  AgentSessionPrunedPayload,
} from '@shared/types/agent'
import { discreteMessage } from '../composables/discrete'
import { C } from '@shared/app-config'

/** 目标按「小说 + 会话」隔离：与 chat store 的会话标识口径一致（novelId 为小说名，sessionId 为 UUID） */
function goalKey(novelId: string, sessionId: string): string {
  return `${novelId}::${sessionId}`
}

export const useAgentGoalStore = defineStore('agentGoal', () => {
  const goals = ref(new Map<string, AgentGoalStatePayload>())

  let unsubscribers: Array<() => void> = []

  /** 订阅 goal-changed / session-pruned 事件（幂等；宿主 EditorLayout 挂载时调用）。
   *  preload 桥接缺失（非 Electron 环境/preload 加载失败）时静默降级：无目标可显示，不抛错 */
  function init(): void {
    if (unsubscribers.length) return
    if (typeof window === 'undefined' || !window.inkmind?.agent) return
    unsubscribers = [
      window.inkmind.agent.onGoalChanged((payload: AgentGoalChangedPayload) => {
        const key = goalKey(payload.novelId, payload.sessionId)
        // Vue 3 深层响应式代理 Map：set/delete 原地变更即可触发依赖更新
        if (payload.goal) goals.value.set(key, payload.goal)
        else goals.value.delete(key)
      }),
      window.inkmind.agent.onSessionPruned((payload: AgentSessionPrunedPayload) => {
        goals.value.delete(goalKey(payload.novelId, payload.sessionId))
        // 修剪可能发生在目标不可见时（面板收起/无目标），toast 是用户感知历史被压缩的唯一通道；
        // 文案真源 uiMessages.sessionPruned（不把内部原因串拼进用户可见提示）
        discreteMessage?.warning(C().uiMessages.sessionPruned)
      }),
    ]
  }

  /** 宿主卸载复位（订阅退订；与 approval.dispose / questions.dispose 同口径）。
   *  goals 有意保留：会话目标状态随会话存活，重挂宿主后 init 幂等重订即可续显示。 */
  function dispose(): void {
    for (const unsubscribe of unsubscribers) unsubscribe()
    unsubscribers = []
  }

  /** 当前会话目标（无目标返回 null，状态条 v-if 依据）；在 computed 中调用保持响应式 */
  function goalFor(novelId: string, sessionId: string): AgentGoalStatePayload | null {
    return goals.value.get(goalKey(novelId, sessionId)) ?? null
  }

  /** 会话命令面入口（斜杠命令 / GoalStatusBar 解除按钮共用）：语义由主进程 dsh-commands 处理，渲染层只传原文 */
  async function runCommand(args: AgentRunCommandRequest): Promise<AgentRunCommandResponse> {
    if (typeof window === 'undefined' || typeof window.inkmind?.agent?.runCommand !== 'function') {
      return { success: false, error: '当前环境不支持会话命令（preload 桥接缺失）' }
    }
    return await window.inkmind.agent.runCommand(args)
  }

  return { goals, init, dispose, goalFor, runCommand }
})
