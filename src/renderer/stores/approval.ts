// 审批模式与在途审批 store（两个对话宿主共用：列表窗全局助手 / 小说工作台右栏）。
//
// 模式是工作空间级偏好（settings.yaml inkmind-approval 段），主进程审批闸与应答者消费同一份；
// 本 store 只负责界面投影与用户决定回填。在途请求按 hostSurface 过滤（与问答卡同口径），
// 错窗推送直接丢弃——渲染出的卡片无法作答，只会让模型无限等待。
import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { ApprovalAskedPayload, ApprovalDecision, ApprovalMode } from '@shared/types/approval'
import { C } from '@shared/app-config'
import { discreteMessage } from '../composables/discrete'
import { describeThrown } from '../utils/errors'
import { ownHostSurface } from '../utils/host-surface'

export const useApprovalStore = defineStore('approval', () => {
  const mode = ref<ApprovalMode>(C().approval.defaultMode as ApprovalMode)
  const pending = ref<ApprovalAskedPayload[]>([])
  /** 作答在途的请求 id：按钮即时置灰，终态随 invoke 结算 */
  const busyIds = ref<Set<string>>(new Set())
  /** 模式保存在途：按钮据此禁用，避免并发切换把旧快照回滚成「界面与主进程相反」 */
  const saving = ref(false)
  let unsubscribers: Array<() => void> = []
  let initialized = false
  /** 模式请求世代：迟到的读取/失败回滚不得覆盖更新的一次切换 */
  let modeSeq = 0

  async function loadMode(): Promise<void> {
    const seq = modeSeq
    try {
      const result = await window.inkmind.approval.get()
      if (seq === modeSeq) mode.value = result.mode
    } catch (error) {
      console.warn('[approval] 读取审批模式失败，按出厂缺省处理:', describeThrown(error))
    }
  }

  async function setMode(next: ApprovalMode): Promise<boolean> {
    if (saving.value) return false
    if (next === mode.value) return true
    const seq = ++modeSeq
    const previous = mode.value
    saving.value = true
    mode.value = next
    try {
      await window.inkmind.approval.set({ mode: next })
      // 即时反馈 + 实时语义：沙箱轴已随切换写入会话（仅可查看/工作区内修改即刻拒写），
      // 审批轴由主进程逐请求现读模式——无需重开会话或重启
      const applied: Record<ApprovalMode, string> = {
        'read-only': C().approval.ui.appliedReadOnly,
        'workspace-write': C().approval.ui.appliedWorkspaceWrite,
        'danger-full-access': C().approval.ui.appliedFullAccess,
        auto: C().approval.ui.appliedAuto,
      }
      discreteMessage.success(applied[next])
      return true
    } catch (error) {
      if (seq === modeSeq) mode.value = previous
      discreteMessage.error(describeThrown(error, C().approval.ui.saveFailed))
      return false
    } finally {
      saving.value = false
    }
  }

  function push(payload: ApprovalAskedPayload): void {
    if (pending.value.some(item => item.requestId === payload.requestId)) return
    const own = ownHostSurface()
    if (payload.hostSurface !== own) {
      console.warn('[approval] 丢弃异宿主面的审批推送:', {
        requestId: payload.requestId,
        pushed: payload.hostSurface,
        own,
        ownerNovelId: payload.ownerNovelId,
        agentId: payload.agentId,
      })
      return
    }
    pending.value = [...pending.value, payload]
  }

  function settle(requestId: string): void {
    pending.value = pending.value.filter(item => item.requestId !== requestId)
  }

  async function respond(requestId: string, decision: ApprovalDecision): Promise<boolean> {
    if (busyIds.value.has(requestId)) return false
    busyIds.value = new Set(busyIds.value).add(requestId)
    try {
      const result = await window.inkmind.approval.respond({ requestId, decision })
      if (result.success) settle(requestId)
      else discreteMessage.error(C().uiMessages.failureGenericPrefix)
      return result.success
    } catch (error) {
      discreteMessage.error(describeThrown(error, C().uiMessages.failureGenericPrefix))
      return false
    } finally {
      const next = new Set(busyIds.value)
      next.delete(requestId)
      busyIds.value = next
    }
  }

  function init(): void {
    if (initialized) return
    void loadMode()
    const asked = window.inkmind.approval?.onAsked
    const settled = window.inkmind.approval?.onSettled
    // 订阅成立才置位：桥缺失（非函数）时保持未初始化，此后 init() 可重试，避免「审批卡永不出现」被固化
    if (typeof asked !== 'function' || typeof settled !== 'function') return
    initialized = true
    const nextUnsubscribers: Array<() => void> = []
    try {
      // 逐个登记：第二个订阅抛错时，第一个已成立的订阅必须显式退订，不能留下半套监听。
      nextUnsubscribers.push(asked(push))
      nextUnsubscribers.push(settled(payload => settle(payload.requestId)))
      const onConfig = window.inkmind.settings?.onRendererConfigChanged
      if (typeof onConfig === 'function') {
        nextUnsubscribers.push(onConfig(payload => {
          if (payload.kind === 'approvalMode') void loadMode()
        }))
      }
      unsubscribers = nextUnsubscribers
    } catch (error) {
      for (const unsubscribe of nextUnsubscribers) unsubscribe()
      initialized = false
      console.warn('[approval] 事件订阅失败:', describeThrown(error))
    }
  }

  /** 测试/窗口销毁复位（订阅退订） */
  function dispose(): void {
    for (const unsubscribe of unsubscribers) unsubscribe()
    unsubscribers = []
    initialized = false
  }

  // loadMode 只由 init 与配置广播内部驱动（读盘装配），不外露：外部改模式走 setMode（写后广播回报读）
  return { mode, pending, busyIds, saving, init, dispose, setMode, respond }
})
