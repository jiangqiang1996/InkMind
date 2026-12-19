// 问答卡 store：完整保留主进程在途请求，终态事件与 IPC 返回分别结算。
// 同一窗口一次只提交一个请求；主进程宿主桥负责同一 novel/task 的硬单飞。
import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { QuestionAskedPayload, QuestionAnswerItem } from '@shared/types/agent'
import { C } from '@shared/app-config'
import { discreteMessage } from '../composables/discrete'
import { describeThrown } from '../utils/errors'
import { ownHostSurface } from '../utils/host-surface'

export const useQuestionsStore = defineStore('questions', () => {
  const pending = ref<QuestionAskedPayload[]>([])
  const busyId = ref<string | null>(null)
  /** 即使 SETTLED 先于 invoke 返回，也要等该 invoke  finally 后才释放 busy。 */
  const inFlight = new Set<string>()
  let unsubscribers: Array<() => void> = []

  function push(payload: QuestionAskedPayload): void {
    if (pending.value.some(item => item.requestId === payload.requestId)) return
    // 归属断言：主进程按 hostSurface 投递，收到异面推送即丢弃并留痕。
    // 跨书委派会话的文件域是目标小说而对话面是列表窗，两者不同——这类错路由曾让用户在
    // 列表窗发起的提问出现在目标小说的工作台右栏，既看不见也答不了。丢弃而非渲染是
    // fail-closed：错窗渲染出的卡片无法作答，只会让模型无限等待
    const own = ownHostSurface()
    if (payload.hostSurface !== own) {
      console.warn('[questions] 丢弃异宿主面的提问推送:', {
        requestId: payload.requestId,
        pushed: payload.hostSurface,
        own,
        ownerNovelId: payload.ownerNovelId,
        agentId: payload.agentId,
      })
      return
    }
    // 不按渲染上限裁剪：被裁掉的请求仍占着模型 Promise，用户将失去唯一作答入口。
    pending.value = [...pending.value, payload]
  }

  function settle(requestId: string): void {
    pending.value = pending.value.filter(item => item.requestId !== requestId)
    // busyId 只由对应 invoke 的 finally 释放；终态事件不能提前解锁另一请求。
  }

  function init(): void {
    if (unsubscribers.length) return
    const asked = window.inkmind.agent?.onQuestionAsked
    const settled = window.inkmind.agent?.onQuestionSettled
    if (typeof asked !== 'function' || typeof settled !== 'function') return
    unsubscribers = [asked(push), settled(payload => settle(payload.requestId))]
  }

  /** 宿主卸载复位（订阅退订；与 approval.dispose 同口径）。在途提问卡片有意保留：
   *  主进程只在 ASKED 推送一次，清掉会让模型无限等待；重挂宿主后 init 幂等重订，
   *  已入队卡片继续可答（徽标连续性也靠它）。 */
  function dispose(): void {
    for (const unsubscribe of unsubscribers) unsubscribe()
    unsubscribers = []
  }

  async function answer(requestId: string, answers: QuestionAnswerItem[]): Promise<boolean> {
    if (busyId.value || inFlight.size > 0) return false
    busyId.value = requestId
    inFlight.add(requestId)
    try {
      const result = await window.inkmind.agent.answerQuestion({ requestId, answers })
      if (result.success) settle(requestId)
      else discreteMessage.error(C().uiMessages.failureGenericPrefix)
      return result.success
    } catch (cause) {
      discreteMessage.error(describeThrown(cause, C().uiMessages.failureGenericPrefix))
      return false
    } finally {
      inFlight.delete(requestId)
      if (busyId.value === requestId) busyId.value = null
    }
  }

  /** 放弃整组问题：主进程按 cancelled 结算并拒绝等待中的提问；busy 互斥与作答同源。 */
  async function cancel(requestId: string): Promise<boolean> {
    if (busyId.value || inFlight.size > 0) return false
    busyId.value = requestId
    inFlight.add(requestId)
    try {
      const result = await window.inkmind.agent.cancelQuestion({ requestId })
      if (result.success) settle(requestId)
      else discreteMessage.error(C().questionCard.cancelFailed)
      return result.success
    } catch (cause) {
      discreteMessage.error(describeThrown(cause, C().questionCard.cancelFailed))
      return false
    } finally {
      inFlight.delete(requestId)
      if (busyId.value === requestId) busyId.value = null
    }
  }

  return { pending, busyId, init, dispose, answer, cancel }
})
