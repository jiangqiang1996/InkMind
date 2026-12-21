// 全局助手对话 store（小说列表页对话窗）：结构对齐 chat.ts，但 API 面指向 window.inkmind.globalAssistant.*，
// 文件范围只接受外部文件（无小说工作空间，工作空间树选择器不存在）。
// 同构职责（发送/中止/排队/重试/分支/影响面板）在两文件各持一份，任何一侧的行为修正
// 都要检查另一侧是否需要同步（已知合理差异：本侧无 commandInFlight 守卫与斜杠命令面，
// chat.ts 有；本侧文件范围只接受外部文件，chat.ts 走工作空间树选择器）。
// 流式编排复用 stream-host 与 message-stream 单一实现；事件经 useAgentEvents（agent.on* 频道，
// 主进程按全局会话 ID 投递列表窗）。模型发起的全局变更以确认卡呈现，快捷区导入走直执行卡
//（「确定导入」即建 executing 卡启动执行器，无确认环节），全部经 onActionChanged 增量 upsert；
// 全部会话转录按会话 ID 分槽沉淀（utils/session-history），「历史会话」可只读回看历史
// 会话及其子会话记录（SubSessionCard 随消息 JSON 原样持久化）。
import { defineStore } from 'pinia'
import { ref, computed, watch } from 'vue'
import type { ChatMessage, ChatRetryContext, ChatState, FileScopeItem, PendingDelivery, PendingQueueItem } from '@shared/types'
import type { DiscardedFileEntry, DiscardedFilesPlan, PendingImpact, UserMessageActionKind } from '@shared/types'
import type { AgentErrorPayload, AgentMeta, AgentTurnResponse, CompactionPayload, ContextUsagePayload, DonePayload, ReasoningPayload, SubSessionEventPayload, ToolEventPayload, TextDeltaPayload, AgentPendingUpdateResponse, PendingDeliveredPayload, PendingCancelledPayload } from '@shared/types/agent'
import type { GlobalActionCard } from '@shared/types/global-assistant'
import { isTerminalActionStatus } from '@shared/types/global-assistant'
import type { SkillManifest } from '@shared/types/skills'
import { createStreamEventBuffers, dropEmptySegment, failureMessage, insertCompactionMessage, interleaveSteerMessage, mergeContextUsage, parseSlashSkill } from '../utils/message-stream'
import { createStreamHost, findMessageWithSubSession } from '../utils/stream-host'
import { createAgentSkillsLoader } from '../utils/agent-skills'
import { discreteMessage, discreteWarnThrottled } from '../composables/discrete'
import { describeThrown } from '../utils/errors'
import { baseName as mountLabel } from '../utils/editor-paths'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'
import { createSessionModelLoader } from '../utils/session-model-loader'
import { planDiscardedFiles as planDiscardedFilesFor } from '../utils/discarded-files'
import { THINKING_AUTO, normalizeThinkingPreference } from '@shared/model-thinking'
import { renderTranscriptHandoff } from '../utils/transcript-handoff'
import { clonePlain } from '../utils/plain-clone'
import { createModelPreview } from '../utils/model-preview'
import { listSessionHistory, loadSessionMessages, saveSessionRecord, removeSessionRecord, clearSessionRecords, type SessionHistoryEntry } from '../utils/session-history'

// ── 消息操作公共类型（与右栏 chat store 同构；组件与宿主只消费这些结构）──
// 类型真源 @shared/types（工作台对话与全局助手共用一份定义，杜绝两处各自演化失同步）

export type { DiscardedFileEntry, DiscardedFilesPlan, PendingImpact, UserMessageActionKind } from '@shared/types'

export const useGlobalAssistantStore = defineStore('globalAssistant', () => {
  // 会话标识：localStorage 跨重启延续（与 chat.ts 同范式，键单一来源 globalAssistant.sessionStorageKey）
  function sessionStorageKey(): string {
    return C().globalAssistant.sessionStorageKey
  }
  function loadPersistedSessionId(): string {
    try {
      const stored = localStorage.getItem(sessionStorageKey())
      if (stored) return stored
    } catch { /* localStorage 不可用：回退新 UUID */ }
    const fresh = crypto.randomUUID()
    try { localStorage.setItem(sessionStorageKey(), fresh) } catch { /* ignore */ }
    return fresh
  }
  const sessionId = ref(loadPersistedSessionId())
  /** 跨代理上下文接线段（switchAgent 装配，下一轮发送时一次性上送后清除）：
   *  切代理不再轮换会话/清消息流，主进程据此把上一身份的可见对话压成文字块注入新身份首轮 */
  const pendingHandoff = ref<{ fromAgentId: string; text: string } | null>(null)
  /** 当前会话索引中的代理身份是恢复 dsh 上下文的必要条件，先于代理清单加载读取。 */
  const restoredHistoryEntry = listSessionHistory(sessionStorageKey()).find(item => item.sessionId === sessionId.value) ?? null
  let pendingRestoredAgentId: string | null = restoredHistoryEntry?.agentId ?? null
  function rotateSessionId(): void {
    // 轮换前先冲刷防抖在途的尾部消息：历史槽是旧会话唯一的可见回看处，尾部不得丢
    flushPersistTranscript()
    sessionId.value = crypto.randomUUID()
    try { localStorage.setItem(sessionStorageKey(), sessionId.value) } catch { /* ignore */ }
    // 会话轮换：确认卡与待送达队列都属于会话现场，旧会话的持久化终态卡保留在旧槽供切回；
    // 新会话从空队列起步，由 newSession 随后 loadActions 与主进程同源。
    pendingQueue.value = []
    resetActionsForSession()
  }
  // 状态
  const messages = ref<ChatMessage[]>([])
  /** 排队区（排队消息不进消息流）：汇总条展示 + 提升为插话/撤回的本地条目；
   *  送达时由 AGENT_PENDING_DELIVERED(asTurn) 物化为正式消息，不随转录持久化 */
  const pendingQueue = ref<PendingQueueItem[]>([])
  /** 待送达消息动作的在途键：双击/重复点击会发两次 IPC，第二次被主进程按「已送达」拒绝，
   *  形成「已撤回」+「已送达」的矛盾提示；同 id 动作串行执行，成功/失败后才释放。
   *  响应式暴露给排队区，按钮据此禁用（与 chat store 同口径）。 */
  const pendingActionsInFlight = ref(new Set<string>())
  const chatState = ref<ChatState>('idle')
  const activeTaskId = ref<string | null>(null)
  const currentAgent = ref<AgentMeta | null>(null)
  const agents = ref<AgentMeta[]>([])
  const agentsError = ref<string | null>(null)
  const fileScope = ref<FileScopeItem[]>([])
  const contextUsage = ref<ContextUsagePayload | null>(null)
  const skillsForAgent = ref<SkillManifest[]>([])
  /** 本会话临时模型覆盖（'provider:model' 完整引用；null = 未切换，走生效绑定逻辑） */
  const sessionModelId = ref<string | null>(null)
  /** 本会话临时思考档位（pi-ai 档位 id / 'auto' 跟随默认 / 'off' 不思考；null = 未设置）：
   *  内存态随会话轮换/切换代理清除，不落盘（一次临时调整不改模型级与代理绑定的默认） */
  const sessionThinkingLevel = ref<string | null>(null)
  /** 会话模型下拉选项 + 能力明细（懒加载；失败留空不阻塞对话） */
  const {
    options: sessionModelOptions,
    entries: sessionModelEntries,
    loading: sessionModelsLoading,
    load: loadSessionModels,
  } = createSessionModelLoader('[global-assistant]')
  /** 切换本会话临时模型（null = 回到默认）；非活动期同步清空上轮任务用量 */
  /** 本会话临时思考档位（'auto' 归一到跟随默认；不落盘、不改模型级与绑定级默认） */
  function setSessionThinkingLevel(level: string | null): void {
    const normalized = level === null ? THINKING_AUTO : normalizeThinkingPreference(level)
    const next = normalized === THINKING_AUTO ? null : normalized
    if ((next ?? null) === (sessionThinkingLevel.value ?? null)) return
    sessionThinkingLevel.value = next
  }
  function setSessionModelId(modelId: string | null): void {
    if ((modelId ?? null) === (sessionModelId.value ?? null)) return
    sessionModelId.value = modelId ?? null
    if (!hasActiveChat.value) contextUsage.value = null
    refreshModelPreview()
  }
  /** 会话前生效模型预览与下拉展示引用（与 chat/floating 同口径：预览驱动展示，请求仍走绑定跟随） */
  const modelPreviewHolder = createModelPreview(() => currentAgent.value?.agentId ?? null, () => sessionModelId.value)
  const effectiveThinkingLevel = modelPreviewHolder.effectiveThinkingLevel
  /** 档位选择器展示值：显式选档优先，否则回显主进程解出的生效档位（界面所见即实际发出） */
  const displayedThinkingLevel = computed(() => sessionThinkingLevel.value ?? effectiveThinkingLevel.value)
  /** 档位选择器的能力源：会话临时模型优先，否则生效模型（都查同一次会话模型清单） */
  const sessionThinkingModel = computed(() => {
    const ref = sessionModelId.value ?? effectiveModelRef.value
    return ref ? sessionModelEntries.value.get(ref) ?? null : null
  })
  const effectiveModelRef = computed(() => {
    const preview = modelPreviewHolder.modelPreview.value
    if (!preview) return null
    const full = `${preview.provider}:${preview.model}`
    return sessionModelOptions.value.some(option => option.value === full) ? full : null
  })
  function refreshModelPreview(): void {
    modelPreviewHolder.refresh()
  }
  /** 用量条展示源：任务用量优先，空闲期回落生效模型预览（与 chat/floating 同款一行派生） */
  const displayedContextUsage = computed(() => contextUsage.value ?? modelPreviewHolder.modelPreview.value)
  /** 输入框预填请求（列表窗回退/分支的提示词回填通道，与右栏 chat store 同款 seq 单次消费语义）：
   *  seq 递增区分同文本重复请求，ChatInput 消费后由宿主调用 clearPrefill 置回 null */
  const prefillRequest = ref<{ text: string; seq: number } | null>(null)
  let prefillSeq = 0
  function requestPrefill(text: string): void {
    prefillSeq += 1
    prefillRequest.value = { text, seq: prefillSeq }
  }
  function clearPrefill(): void {
    prefillRequest.value = null
  }
  const panelOpen = ref(false)
  // 列表窗助手面板按需挂载：agent 事件桥（useAgentEvents）在面板 onMounted 才订阅，
  // 导入入口必须先等订阅就绪再发话，否则首批 text/error 事件会在订阅建立前丢失。
  const panelReady = ref(false)
  const panelReadyWaiters = new Set<() => void>()
  /** 确认卡队列（含已执行/失败的终态卡，供用户回看结果） */
  const actions = ref<GlobalActionCard[]>([])
  const actionBusyId = ref<string | null>(null)
  /** 确认卡列表加载失败原因（面板据此渲染错误行与重试入口；成功加载/重试成功即清空） */
  const actionsError = ref<string | null>(null)
  // 转录与确认卡回填（§五-6/〇-1）：模型上下文跨重启延续，转录此前归零。
  // 待确认/执行中的卡重启后已无主进程执行上下文（不可再确认），按过期交代、不恢复为可操作卡；
  // 已终态卡（executed/failed/discarded）只读恢复供回看。
  // 转录按会话 ID 分槽（session-history）：每次防抖落盘同步刷新历史索引，轮换即沉淀、不清空。
  // 确认卡按会话 ID 分槽：不同历史会话的卡片互不串显，切回会话只加载本会话卡。
  function actionsKey(): string { return `${sessionStorageKey()}:actions:${sessionId.value}` }
  let transcriptTimer: number | undefined | NodeJS.Timeout
  let transcriptDirty = false
  /** 水合/恢复期间抑制 dirty 与落盘：查看历史会话不得刷新 updatedAt 排序 */
  let hydrating = false
  let rotationInFlight = 0
  let newSessionInFlight = false
  const isRotating = (): boolean => rotationInFlight > 0 || newSessionInFlight

  function logStoreFailure(message: string): void {
    try {
      const write = window.inkmind?.log?.write
      if (typeof write === 'function') Promise.resolve(write('warn', message, 'global-assistant-store')).catch(() => {})
    } catch {
      // 日志桥异常不能阻断对话恢复。
    }
  }

  /** 落盘转录并通知主进程销毁被容量淘汰的会话产物（淘汰后模型上下文不得经 resume 复活） */
  function persistTranscriptNow(): void {
    transcriptDirty = false
    const outcome = saveSessionRecord(sessionStorageKey(), sessionId.value, {
      agentId: currentAgent.value?.agentId ?? restoredHistoryEntry?.agentId ?? C().globalAssistant.agentId,
      agentLabel: currentAgent.value?.label ?? restoredHistoryEntry?.agentLabel ?? '',
    }, messages.value)
    if (outcome.evicted.length > 0) void discardHistorySessions(outcome.evicted)
    // 落盘失败（localStorage 配额等）：保留 dirty 供下一次显式 flush/新内容触发重试，
    // 但不得在这里重新排定时器——失败会再次触发本函数，形成每 800ms 全量序列化 + 失败日志的死循环。
    if (!outcome.saved && messages.value.length > 0) {
      transcriptDirty = true
      logStoreFailure('全局助手转录落盘失败，已保留在内存等待下次落盘')
    }
  }
  function markTranscriptDirty(): void {
    if (hydrating) return
    transcriptDirty = true
    if (transcriptTimer !== undefined) clearTimeout(transcriptTimer)
    transcriptTimer = setTimeout(() => {
      transcriptTimer = undefined
      if (transcriptDirty) persistTranscriptNow()
    }, 800)
  }
  function flushPersistTranscript(): void {
    if (transcriptTimer !== undefined) {
      clearTimeout(transcriptTimer)
      transcriptTimer = undefined
    }
    if (transcriptDirty) persistTranscriptNow()
  }
  function persistActions(): void {
    try {
      if (actions.value.length === 0) localStorage.removeItem(actionsKey())
      else localStorage.setItem(actionsKey(), JSON.stringify(actions.value))
    } catch {
      logStoreFailure('全局助手确认卡持久化失败')
    }
  }
  function isActionCard(value: unknown): value is GlobalActionCard {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    const card = value as Partial<GlobalActionCard>
    return typeof card.id === 'string' && typeof card.sessionId === 'string'
      && typeof card.kind === 'string' && typeof card.label === 'string' && typeof card.status === 'string'
      && ['pending', 'executing', 'executed', 'failed', 'discarded'].includes(card.status)
  }
  /** 读取当前会话槽里持久化的确认卡（只保留本会话且字段合法的条目） */
  function readPersistedActionCards(): GlobalActionCard[] {
    try {
      const raw = localStorage.getItem(actionsKey())
      const parsed: unknown = raw ? JSON.parse(raw) : null
      if (!Array.isArray(parsed)) return []
      return parsed.filter(isActionCard).filter(card => card.sessionId === sessionId.value)
    } catch {
      logStoreFailure('全局助手确认卡恢复失败')
      return []
    }
  }
  function restorePersistedState(): void {
    let expiredHintAdded = false
    hydrating = true
    try {
      const restored = loadSessionMessages(sessionStorageKey(), sessionId.value)
      if (restored) messages.value = restored
      let storedActions: GlobalActionCard[] | null = null
      try {
        const raw = localStorage.getItem(actionsKey())
        const parsed: unknown = raw ? JSON.parse(raw) : null
        if (Array.isArray(parsed)) storedActions = parsed.filter(isActionCard).filter(card => card.sessionId === sessionId.value)
      } catch {
        logStoreFailure('全局助手确认卡恢复失败')
      }
      if (!storedActions) return
      // 待确认/执行中的卡重启后失去执行上下文：一律按过期交代，只恢复终态卡供回看
      const expired = storedActions.filter(card => !isTerminalActionStatus(card.status))
      const terminal = storedActions.filter(card => isTerminalActionStatus(card.status))
      actions.value = terminal
      // 过期卡不再可执行：立即发布净化后的索引，避免下次启动重复恢复。
      persistActions()
      if (expired.length > 0) {
        messages.value.push({
          id: crypto.randomUUID(),
          role: 'assistant',
          content: C().globalAssistant.actionExpiredHint,
          timestamp: new Date().toISOString(),
          streamState: 'done',
        })
        expiredHintAdded = true
      }
    } finally {
      hydrating = false
    }
    // 水合期间 markTranscriptDirty 被闸门抑制：退出水合后补记脏，过期交代气泡才会落盘
    if (expiredHintAdded) markTranscriptDirty()
  }
  restorePersistedState()
  // 只观察数组长度：外部追加消息仍可触发落盘，流式字段归约由显式 dirty 标记负责，
  // 不恢复对整棵消息树的 deep watch 热路径。同步监听配合 hydrating 闸门阻止水合触发落盘
  watch(() => messages.value.length, () => { if (!hydrating) markTranscriptDirty() }, { flush: 'sync' })
  // 确认卡持久化只由显式状态迁移（upsert/discard/loadActions/restorePersistedState）触发：
  // 不能监听 actions.length —— resetActionsForSession 是「清空当前视图以切会话」，
  // 此时 sessionId 已切到目标会话，监听器会把目标会话的 localStorage 槽当成空表删掉。

  // ── 历史会话（沉淀全部会话及其子会话记录，可切回继续对话） ──
  const historyOpen = ref(false)
  const historyEntries = ref<SessionHistoryEntry[]>([])
  /** 切回历史会话时的失败原因（代理已删除/任务在途等）：面板据此给可见反馈，不静默留在原会话 */
  const historyError = ref<string | null>(null)
  function openHistory(): void {
    // 同小说窗口径：先冲刷防抖尾部再列清单，正在进行的会话必须已在历史索引里
    flushPersistTranscript()
    historyEntries.value = listSessionHistory(sessionStorageKey())
    historyOpen.value = true
  }
  function closeHistory(): void {
    historyOpen.value = false
    historyError.value = null
  }
  /** 通知主进程销毁指定会话的 dsh 持久产物（历史条目消失后模型上下文不得经 resume 复活）。
   *  失败仅留痕：转录已删，残留产物对用户不可见，且下次同键新建会话会被 resume 命中——
   *  故此处同步打一条日志供事后排查，不阻断交互 */
  function discardHistorySessions(ids: readonly string[]): Promise<unknown> {
    if (ids.length === 0) return Promise.resolve({ discarded: [] })
    return window.inkmind.globalAssistant.clearSession({ sessionIds: [...ids] })
      .catch((e: unknown) => {
        console.warn('[global-assistant] 历史会话产物销毁失败:', e)
        return { discarded: [] }
      })
  }
  /** 切到指定历史会话继续对话：旧会话先沉淀（防抖尾部冲刷），再以该会话 ID 与代理身份接管实时视图。
   *  dsh 持久会话产物在轮换时未被删除（见 session-manager.newSession），下一轮 chat 经
   *  persistentSessionId(novelId, 该 sessionId) resume 续上原模型上下文。
   *  有在途任务时先中止：切换会清空 activeTaskId，在途轮次的终态事件随即成为孤儿，
   *  既不收口消息也无法再被停止按钮触达。 */
  async function switchHistorySession(id: string): Promise<boolean> {
    if (isRotating()) {
      discreteWarnThrottled('chat-rotating', C().uiMessages.aiMutexBusy)
      return false
    }
    rotationInFlight += 1
    try {
      // 切会话即换对话现场：挂起的文件影响面板随旧会话失效（防御清空）
      cancelPendingImpact()
      historyError.value = null
      if (id === sessionId.value) {
        closeHistory()
        return true
      }
      const entry = historyEntries.value.find(item => item.sessionId === id)
      if (!entry) {
        historyError.value = C().globalAssistant.historyUi.switchFailed
        return false
      }
      const agent = agents.value.find(item => item.agentId === entry.agentId)
      if (!agent) {
        historyError.value = C().globalAssistant.historyUi.switchAgentMissing
        return false
      }
      if (hasActiveChat.value) await abortChat()
      // 中止等待窗（IPC 往返）内可能又受理了新任务：此刻切走会把它孤儿化（activeTaskId/chatState
      // 随切换清空，终态事件被判孤儿、aiMode 的 chat 互斥永久占着旧 taskId），必须拒绝切换。
      // 与 chat store 同款复核——切历史是纯本地操作，无主进程 task_running 闸门可依。
      if (hasActiveChat.value) {
        discreteMessage?.warning(C().uiMessages.switchSessionTaskStarted)
        return false
      }
      // 当前会话沉淀（flush 走旧 sessionId 槽；新会话尚未产生消息时无槽可写，天然 no-op）
      flushPersistTranscript()
      sessionId.value = entry.sessionId
      // 切历史换的是会话上下文：上一会话的接线段不得带到新会话首轮
      pendingHandoff.value = null
      try { localStorage.setItem(sessionStorageKey(), sessionId.value) } catch { /* ignore */ }
      currentAgent.value = agent
      hydrating = true
      try { messages.value = loadSessionMessages(sessionStorageKey(), entry.sessionId) ?? [] } finally { hydrating = false }
      transcriptDirty = false
      // 确认卡按会话隔离：切到目标会话先清当前视图并作废旧加载，随后从主进程 + 目标槽持久化回读。
      resetActionsForSession()
      activeTaskId.value = null
      chatState.value = 'idle'
      contextUsage.value = null
      // 待送达条目归属会话（排队条目挂在旧 sessionId 上），切历史不得残留在新会话视图
      pendingQueue.value = []
      sessionModelId.value = null
      sessionThinkingLevel.value = null
      refreshModelPreview()
      streamBuffers.clear()
      skillsForAgent.value = []
      void skillsLoader.load(agent.agentId)
      closeHistory()
      historyEntries.value = listSessionHistory(sessionStorageKey())
      await loadActions()
      return true
    } finally {
      rotationInFlight -= 1
    }
  }
  function removeHistorySession(id: string): void {
    // 当前会话不可删（正在进行时；「清空历史」同口径保留当前槽）
    if (id === sessionId.value) return
    const removed = removeSessionRecord(sessionStorageKey(), id)
    historyEntries.value = listSessionHistory(sessionStorageKey())
    void discardHistorySessions(removed)
  }
  function clearHistoryAll(): void {
    const removed = clearSessionRecords(sessionStorageKey(), sessionId.value)
    historyEntries.value = listSessionHistory(sessionStorageKey())
    void discardHistorySessions(removed)
  }

  const skillsLoader = createAgentSkillsLoader(skillsForAgent, () => currentAgent.value?.agentId)
  const streamBuffers = createStreamEventBuffers()
  let sendAbortGeneration = 0
  /** 代理清单加载世代：初始化与配置广播并发时只采纳最后一次响应。 */
  let agentsLoadGeneration = 0
  let actionLoadGeneration = 0
  /** 切换世代：连点代理选择器时在途切换不得覆盖更新结果（chat.ts 同款守卫） */
  let switchGeneration = 0

  const hasActiveChat = computed(() => chatState.value === 'sending' || chatState.value === 'streaming')
  // ── 消息操作（回退/编辑/重新生成/分支：统一入口 + 文件影响面板）──
  /** 动作执行期间为真：防连点/防重入，UI 据此置灰四枚用户消息动作（store 守卫为第二道） */
  const actionInFlight = ref(false)
  /** 忙判定：动作执行中 / 会话在途（列表窗无命令面，故只有两项） */
  const actionBlocked = computed(() => actionInFlight.value || hasActiveChat.value)
  /** 挂起的文件影响面板（非空 = 对话框独占，其余动作请求一律忽略） */
  const pendingImpact = ref<PendingImpact | null>(null)
  /** 列表窗没有编辑器回滚链路：执行器恒不注册，面板降级为「仅丢弃对话」 */
  const fileRollbackAvailable = ref(false)
  let fileRollbackExecutor: ((entries: DiscardedFileEntry[]) => Promise<boolean>) | null = null
  // 终态判定走 shared 的 isTerminalActionStatus：渲染层折叠同源，不在此另写第二份字面量集合
  const pendingActions = computed(() => actions.value.filter(card => !isTerminalActionStatus(card.status)))
  /** 在途确认卡委派执行（合成宿主消息仍在流式）：FAB 徽标与「后台任务」存在感的数据源 */
  const activeDelegateCount = computed(() => messages.value.filter(message =>
    message.role === 'assistant' && message.streamState === 'streaming'
    && (message.taskId ?? '').startsWith(C().globalAssistant.delegateParentTaskPrefix)).length)

  // 代理清单唯一数据源 = main 侧作用域裁决（GLOBAL_LIST_AGENTS，scope ∈ {list, both}）：
  // 渲染层不再镜像白名单逻辑（constants 的 agentWhitelist 已随 scope-matrix 废弃）。
  // 加载失败回退仅含缺省全局代理的最小集（面板可继续对话），错误留痕
  async function recoverUnavailableRestoredAgent(): Promise<void> {
    const oldSessionId = sessionId.value
    try {
      // 代理已删除：旧 dsh 会话绝不能换代理 resume，产物必须销毁（否则 resume 复活成隐性记忆）
      await window.inkmind.globalAssistant.clearSession({ sessionId: oldSessionId })
    } catch (e) {
      logStoreFailure(`恢复全局助手代理失败，旧会话已隔离 session=${oldSessionId}`)
      console.warn('[global-assistant] 恢复代理身份时清理旧会话失败:', e)
    }
    rotateSessionId()
    messages.value = []
    // 新会话是空上下文：上一会话的接线段不得泄漏到新会话首轮
    pendingHandoff.value = null
    fileScope.value = []
    contextUsage.value = null
  }

  async function loadAgents(): Promise<void> {
    const generation = ++agentsLoadGeneration
    // 清单是否真的拿到：瞬时失败时不得走「清单里查不到该代理」的销毁裁决
    let rosterReady = true
    try {
      const result = await window.inkmind.globalAssistant.listAgents()
      if (generation !== agentsLoadGeneration) return
      // IPC 契约漂移不得把 undefined 写进响应式代理清单（后续 .find 会在 try 之外抛未处理拒绝）
      if (!Array.isArray(result?.agents)) throw new Error('代理清单格式无效')
      agents.value = result.agents
      agentsError.value = null
    } catch (e) {
      if (generation !== agentsLoadGeneration) return
      rosterReady = false
      agentsError.value = describeThrown(e, '代理清单加载失败')
      console.warn('[global-assistant] 代理清单加载失败，回退缺省全局代理:', e)
      const labels = C().agents.labels
      const fallbackId = C().globalAssistant.agentId
      agents.value = [{ agentId: fallbackId, label: labels[fallbackId] ?? fallbackId, directory: null, trigger: 'manual' as const, kind: 'builtin' as const, domain: 'global' as const }]
      if (!currentAgent.value) currentAgent.value = agents.value[0] ?? null
    }
    if (generation !== agentsLoadGeneration) return
    if (rosterReady) {
      if (pendingRestoredAgentId) {
        const restored = agents.value.find(agent => agent.agentId === pendingRestoredAgentId)
        if (restored) {
          currentAgent.value = restored
        } else {
          // 代理已删除/不可用：旧 dsh 会话绝不能换代理继续 resume。
          await recoverUnavailableRestoredAgent()
          currentAgent.value = agents.value.find(agent => agent.agentId === C().globalAssistant.agentId) ?? agents.value[0] ?? null
        }
        pendingRestoredAgentId = null
      } else if (!currentAgent.value || !agents.value.some(agent => agent.agentId === currentAgent.value?.agentId)) {
        currentAgent.value = agents.value.find(agent => agent.agentId === C().globalAssistant.agentId) ?? agents.value[0] ?? null
      }
    }
    if (generation !== agentsLoadGeneration) return
    if (currentAgent.value) void skillsLoader.load(currentAgent.value.agentId)
    refreshModelPreview()
  }

  /** 跨窗口配置变更（skillBindings）后的重载入口：重拉当前代理的技能列表（对齐 chat.reloadSkills）。
   *  skillsLoader.load 自带世代守卫与数组兜底，重复调用幂等；无当前代理时为 no-op */
  async function reloadSkills(): Promise<void> {
    const agentId = currentAgent.value?.agentId
    if (!agentId) return
    await skillsLoader.load(agentId)
  }

  /** 按任务定位助手消息：取最后一条——steer 插话按生效点把一轮对话拆成多条同 taskId 的
   *  分段消息（完成段 + 在制续段），流式事件与终态帧只归属在制的最后一条 */
  function findAssistantMessageByTaskId(taskId: string): ChatMessage | undefined {
    for (let i = messages.value.length - 1; i >= 0; i--) {
      const message = messages.value[i]
      if (message.role === 'assistant' && message.taskId === taskId) return message
    }
    return undefined
  }

  const streamHost = createStreamHost(streamBuffers, {
    findMessage: taskId => findAssistantMessageByTaskId(taskId),
    findSubSessionMessage: subTaskId => findMessageWithSubSession(messages.value, subTaskId),
    // 合成宿主（直执行卡委派无父对话任务）：子会话 start 相建流式助手消息承载 SubAgentCard（label 即正文），
    // 主通道早到事件（直接导入的实时输出）建空正文宿主供增量续写；非合成前缀任务沿用早到缓冲（行为不变）
    ensureStreamingMessage: (taskId, label) => {
      const syntheticDelegate = taskId.startsWith(C().globalAssistant.delegateParentTaskPrefix)
      const backgroundTurn = taskId.startsWith(C().paths.backgroundTurnTaskPrefix)
      if (!syntheticDelegate && !backgroundTurn) return
      if (findAssistantMessageByTaskId(taskId)) return
      messages.value.push({
        id: crypto.randomUUID(),
        role: 'assistant',
        content: label ?? '',
        timestamp: new Date().toISOString(),
        taskId,
        streamState: 'streaming',
      })
      markTranscriptDirty()
    },
    decorateError: failureMessage,
    isActiveTask: taskId => taskId === activeTaskId.value,
    onTaskSettled: (_taskId, next) => {
      chatState.value = next
      activeTaskId.value = null
      markTranscriptDirty()
    },
    logLabel: 'global-assistant:store',
  })

  // ── 事件入口（useAgentEvents 宿主分流后调用） ──
  function handleTextDelta(payload: TextDeltaPayload): void {
    streamHost.appendDelta(payload.taskId, payload.delta)
    markTranscriptDirty()
  }
  function handleReasoning(payload: ReasoningPayload): void {
    streamHost.appendReasoning(payload)
    markTranscriptDirty()
  }
  function handleToolEvent(payload: ToolEventPayload): void {
    streamHost.appendToolEvent(payload)
    markTranscriptDirty()
  }
  function handleSubSessionEvent(payload: SubSessionEventPayload): void {
    streamHost.appendSubSessionEvent(payload)
    markTranscriptDirty()
  }
  /** 上下文压缩检查点 → 消息流留痕（与小说工作台 chat store 同口径：按会话键归属，
   *  卡片插在本轮在制回复之前） */
  function handleCompaction(payload: CompactionPayload): void {
    if (payload.sessionId !== sessionId.value) return
    insertCompactionMessage(messages.value, {
      compactionId: payload.compactionId,
      shadowedCount: payload.shadowedCount,
      shadowedTokens: payload.shadowedTokens,
      provider: payload.provider,
      model: payload.model,
    })
  }
  function handleDone(payload: DonePayload): void {
    streamHost.markStreamingDone(payload.taskId, payload.finishReason === 'aborted' ? 'aborted' : 'stop', payload.truncated)
    // steer 分段的空续段不留痕：模型对插话只字未回即收尾时删除空续段，
    // 失败/中止语义归任务整体（无分段的单消息空产出失败照旧）
    dropEmptySegment(messages.value, payload.taskId)
    markTranscriptDirty()
  }
  function handleError(payload: AgentErrorPayload): void {
    streamHost.markStreamingError(payload.taskId, payload.error.message)
    // 非活动任务（如合成委派父卡）的错误终态不经 onTaskSettled 标脏：不标脏会被转录落盘
    // 写成上一版本，刷新/切回历史后错误退化为「已完成/已中止」，错误文本与徽标丢失。
    markTranscriptDirty()
  }
  function handleContextUsage(payload: ContextUsagePayload): void {
    if (payload.taskId !== activeTaskId.value) return
    // 对齐 chat.setContextUsage/floatingAssistant 同口径：同一任务的多段用量事件经
    // mergeContextUsage 合并（分段上报时直接覆盖会使读数偏小），不同任务内部直接覆盖
    contextUsage.value = mergeContextUsage(contextUsage.value, payload)
  }
  /** 确认卡增量插入/更新（onActionChanged 推送 + 确认响应 + 放弃后本地刷新共用）。
   *  两条不变量：① 终态不得被迟到的旧快照（executing）回退——确认 IPC 响应与推送存在
   *  到达顺序竞态；② 非终态 → 终态的迁移瞬间弹结果 toast。
   *  终态判定走 shared 的 isTerminalActionStatus（渲染层折叠同源），不在此另写一份字面量。 */
  function upsertAction(card: GlobalActionCard): void {
    // 会话归属闸门：别的会话创建的卡/推送不得混入当前会话面板
    if (!isActionCard(card) || card.sessionId !== sessionId.value) return
    const index = actions.value.findIndex(item => item.id === card.id)
    const previous = index >= 0 ? actions.value[index] : undefined
    if (previous && isTerminalActionStatus(previous.status) && !isTerminalActionStatus(card.status)) return
    if (index >= 0) actions.value[index] = card
    else actions.value.push(card)
    if (previous && previous.status !== card.status && isTerminalActionStatus(card.status)) {
      // 结果文案缺失时按成败取兜底：成功留空 toast 会让用户以为没点中
      if (card.status === 'executed') discreteMessage?.success(card.result?.message ?? C().uiMessages.actionCompleted)
      else if (card.status === 'failed') discreteMessage?.error(card.result?.message ?? C().uiMessages.failureGenericPrefix)
    }
    persistActions()
  }

  /** 会话切换/轮换时立即清空当前视图的卡队列并作废在途列表加载（持久化槽保留原会话终态卡供切回） */
  function resetActionsForSession(): void {
    actionLoadGeneration += 1
    actions.value = []
    actionsError.value = null
  }

  async function loadActions(): Promise<void> {
    const generation = ++actionLoadGeneration
    const targetSession = sessionId.value
    try {
      const result = await window.inkmind.globalAssistant.actionList({ sessionId: targetSession })
      if (generation !== actionLoadGeneration || targetSession !== sessionId.value) return
      const mainActions = (Array.isArray(result.actions) ? result.actions : [])
        .filter(isActionCard)
        .filter(card => card.sessionId === targetSession)
      // 本轮主进程内存缺失但本会话持久化槽里仍有终态卡（应用重启后）：保留只读回看，
      // 与主进程同 id 的卡以主进程实时状态为准。
      const persistedTerminal = readPersistedActionCards().filter(card => isTerminalActionStatus(card.status))
      const merged = [...mainActions]
      for (const card of persistedTerminal) {
        if (!merged.some(item => item.id === card.id)) merged.push(card)
      }
      actions.value = merged
      persistActions()
      actionsError.value = null
    } catch (e) {
      if (generation !== actionLoadGeneration || targetSession !== sessionId.value) return
      // 加载失败必须用户可见：静默会让上一会话遗留的 pending 确认卡整段消失且无重试入口，
      // 面板据 actionsError 渲染错误行与「重试」
      actionsError.value = describeThrown(e, '确认卡列表加载失败')
      console.warn('[global-assistant] 确认卡列表加载失败:', e)
    }
  }

  async function sendMessage(text: string, retryContextOverride?: ChatRetryContext, skipUserMessage = false, delivery: PendingDelivery = 'steer', internal = false): Promise<boolean> {
    // 重试沿用原轮固化的代理身份：切代理后重试旧错误气泡仍回到原代理，不得被当前选择顶替
    const agentId = retryContextOverride?.agentId || currentAgent.value?.agentId
    if (!agentId) return false
    if (isRotating()) {
      discreteWarnThrottled('chat-rotating', C().uiMessages.aiMutexBusy)
      return false
    }
    // 与消息操作（回退/编辑/重新生成/文件回滚）互斥：操作会截断消息与文件，
    // 期间插入的新消息会被随后的截断路径删掉，而任务已受理。
    // internal = 动作自身的重发（编辑/重新生成），它正需要在这段临界区里执行。
    if (actionInFlight.value && !internal) {
      discreteWarnThrottled('message-action-busy', C().uiMessages.messageActionBusy)
      return false
    }
    // 运行中发送走追问排队（主进程 chat 的 queued 分支），不再是无反馈的拒绝：
    // 输入框在流式期间保持可用，用户可以连续补充指令，模型在当前轮收尾后的下一轮消费
    const trimmed = text.trim()
    if (!trimmed) return false
    if (retryContextOverride && retryContextOverride.sessionId !== sessionId.value) {
      // 与 chat.ts 的重试守卫同一口径：明确拒绝并说明会话已轮换，泛化的「请求失败」
      // 会让用户无从判断该重开会话
      discreteMessage?.warning(C().uiMessages.sessionRotatedRetry)
      return false
    }
    const requestSessionId = retryContextOverride?.sessionId ?? sessionId.value
    const sendGeneration = sendAbortGeneration
    const requestScope = retryContextOverride
      ? retryContextOverride.fileScope.map(file => ({ ...file }))
      : fileScope.value.map(file => ({ ...file }))
    const userContextFiles = [...new Set(requestScope.map(file => file.path))]
    const overrideText = retryContextOverride?.text
    // 斜杠技能：/技能名 [参数]——手势原样进入用户消息，官方 dsh-tool-skill 的手势监听器
    // 据此把技能正文以 <skill_content> 注入当轮（产品侧不另建注入通道）；
    // 未命中可用技能时给可见提示后仍按普通文本发送（面板斜杠菜单只列技能，内置命令由小说窗口对话承担）
    const slash = overrideText === undefined ? parseSlashSkill(trimmed, skillsForAgent.value) : { text: overrideText }
    if (slash.unmatched) discreteWarnThrottled('slash-skill-unmatched', C().uiMessages.slashSkillUnmatched)
    const effectiveText = slash.text
    const retrying = retryContextOverride !== undefined
    // 重试/重新生成严格沿用原轮固化的模型与档位；原轮未设置即不注入，不回落当前会话覆盖
    const effectiveModelId = retrying
      ? retryContextOverride.options?.modelId
      : sessionModelId.value ?? undefined
    const effectiveThinkingLevel = retrying
      ? retryContextOverride.options?.thinkingLevel
      : sessionThinkingLevel.value ?? undefined
    const retryContext: ChatRetryContext = {
      text: effectiveText,
      agentId,
      sessionId: requestSessionId,
      fileScope: requestScope,
      options: {
        ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
        ...(effectiveThinkingLevel ? { thinkingLevel: effectiveThinkingLevel } : {}),
      },
    }

    // 只有真正启动新任务时才进入 sending 窗口：运行中排队不改动宿主轮的流式态。
    // wasActive 在置 sending 前捕获：置位后 hasActiveChat 恒为真，气泡的「待插入」判据会失真
    const wasActive = hasActiveChat.value
    if (!wasActive) chatState.value = 'sending'
    // 本地中止丢弃分支须先撤销刚推入的 user 气泡并返回 false：调用方保留输入且
    // retryMessage 据 false 原位恢复被删错误气泡——气泡残留会让同一段文字既在历史又在输入框
    let pushedUserMessageId: string | null = null
    if (!skipUserMessage) {
      pushedUserMessageId = crypto.randomUUID()
      messages.value.push({
        id: pushedUserMessageId,
        role: 'user',
        content: trimmed,
        timestamp: new Date().toISOString(),
        streamState: 'done',
        // 插话消息可能被撤回/改为排队：随气泡保留重试上下文，改道后仍可重发。
        // 判据用发送前的活跃态：新轮用户消息不会进入待插入台账，带 retryContext 只会让转录无谓膨胀
        ...(delivery === 'steer' && wasActive ? { retryContext } : {}),
      })
      markTranscriptDirty()
    }
    const retractUserMessage = (): void => {
      if (pushedUserMessageId === null) return
      const at = messages.value.findIndex(item => item.id === pushedUserMessageId)
      if (at >= 0) {
        messages.value.splice(at, 1)
        markTranscriptDirty()
      }
    }
    try {
      // 跨代理上下文接力块：切代理后仅下一轮携带（一次性，取用即清）
      const handoff = pendingHandoff.value
      pendingHandoff.value = null
      let response: AgentTurnResponse
      try {
        response = await window.inkmind.globalAssistant.chat({
          agentId,
          text: effectiveText,
          sessionId: requestSessionId,
          userContextFiles,
          delivery,
          // 接力块须脱离响应式代理（clonePlain）再跨 IPC，否则结构化克隆整笔失败
          ...(handoff ? { handoff: clonePlain(handoff) } : {}),
           ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
           ...(effectiveThinkingLevel ? { thinkingLevel: effectiveThinkingLevel } : {}),
         }) as AgentTurnResponse
      } catch (error) {
        // IPC 未成功受理：接力块放回待用位，失败后重试/下一次发送仍能带上；
        // 期间若 switchAgent 已生成新接力块则不覆盖
        if (handoff && pendingHandoff.value === null) pendingHandoff.value = handoff
        throw error
      }
      // 全局助手会话恒为非一致性代理，回执必为普通对话形态——出现其它形态即主进程误路由，而非用户态
      if (response.kind !== 'chat') throw new Error('全局对话回执形态意外')
      // 会话已轮换或 sending 窗口期已被本地中止：响应一律不进入对话，各自定向中止已受理任务。
      // 两支语义不可合并（对齐 chat.ts sendMessage 同分支）：轮换时列表已清空、气泡随轮换消失；
      // 本地中止时本次发送不算受理，须撤销气泡并返回 false，否则面板清空输入框却在流里留下
      // 模型从未处理的 user 气泡，retryMessage 的原位恢复也被 accepted=true 跳过（错误气泡被静默删除）
      if (requestSessionId !== sessionId.value) {
        // 返回 false：轮换已清空消息流，调用方须保留输入（不得当成已受理静默清空输入框）
        await window.inkmind.globalAssistant.abort({ taskId: response.taskId }).catch(() => undefined)
        return false
      }
      if (sendGeneration !== sendAbortGeneration) {
        await window.inkmind.globalAssistant.abort({ taskId: response.taskId }).catch(() => undefined)
        retractUserMessage()
        // 本地中止 = 本次发送未被受理：接力块放回待用位，下一次发送仍能带上；
        // 期间若 switchAgent 已生成新接力块则不覆盖
        if (handoff && pendingHandoff.value === null) pendingHandoff.value = handoff
        return false
      }
      if (response.pending) {
        // 待送达：宿主轮仍在流式，本地状态不动（chatState/activeTaskId 归宿主轮）。
        // 插话留在消息流内标记「待插入」（送达即清徽标）；排队不进消息流，改入排队区汇总条
        // activeTaskId 已被清空 = 宿主轮在本次 IPC 往返期间已收口，此时不得回填 streaming
        if (response.pending === 'steer') {
          const pushed = messages.value.find(item => item.id === pushedUserMessageId)
          if (pushed) {
            pushed.pending = { id: response.taskId, delivery: 'steer' }
            // 台账 id 即该消息的回退锚点标识（fork before 用它定位 dsh 消息日志序号）
            pushed.forkTargetId = response.taskId
          }
        } else {
          retractUserMessage()
          pendingQueue.value.push({
            id: response.taskId,
            text: trimmed,
            createdAt: new Date().toISOString(),
            delivery: response.pending,
            retryContext,
          })
          markTranscriptDirty()
        }
        // activeTaskId 已被清空 = 宿主轮在本次 IPC 往返期间已收口：既不得回填 streaming，
        // 也不得停在 sending（无本地活动任务却有全量中止钮，会连主进程在途任务一起杀）——
        // 回落 idle，待送达条目由送达/取消推送驱动后续状态
        chatState.value = activeTaskId.value !== null ? 'streaming' : 'idle'
        return true
      }
      activeTaskId.value = response.taskId
      chatState.value = 'streaming'
      // 用户气泡回填任务归属：（回退 / 编辑重发 / 在新对话中分支）按它定位该消息之前的日志序号
      const pushed = messages.value.find(item => item.id === pushedUserMessageId)
      if (pushed) pushed.forkTargetId = response.taskId
      messages.value.push({
        id: crypto.randomUUID(),
        role: 'assistant',
        content: '',
        timestamp: new Date().toISOString(),
        taskId: response.taskId,
        streamState: 'streaming',
        retryContext,
      })
      markTranscriptDirty()
      streamHost.flushPendingEvents(response.taskId)
    } catch (e) {
      // 与成功路径同口径拆分（见上方注释）：会话轮换丢弃响应；本地中止撤销气泡并按未受理返回
      if (requestSessionId !== sessionId.value) return false
      if (sendGeneration !== sendAbortGeneration) {
        retractUserMessage()
        return false
      }
      // 宿主轮仍在流式时，本次发送只是排队未成：宿主轮的 DONE 负责收口整体状态，
      // 此处只推失败气泡（用户看得见这条消息没发出去），不把 chatState 翻成 error
      if (activeTaskId.value === null) chatState.value = 'error'
      const message = failureMessage(describeThrown(e))
      messages.value.push({
        id: crypto.randomUUID(),
        role: 'assistant',
        content: message,
        timestamp: new Date().toISOString(),
        streamState: 'error',
        failureReason: message,
        retryContext,
      })
      markTranscriptDirty()
      console.error('[global-assistant] 发送消息失败:', e)
    }
    return true
  }

  /** 失败/中止消息的重试出口：移除原错误气泡后按固化上下文重发。
   *  会话轮换守卫：旧会话消息的 retryContext 携带旧 sessionId，直接重发会注入已轮换的新会话 */
  async function retryMessage(message: ChatMessage): Promise<boolean> {
    const index = messages.value.findIndex(m => m.id === message.id)
    if (index === -1 || message.role !== 'assistant') return false
    if ((message.retryContext?.sessionId ?? sessionId.value) !== sessionId.value) {
      // 与 chat.ts 的重试守卫同一口径：明确说明会话已轮换（泛化「请求失败」无从判断该重开会话）
      discreteMessage?.warning(C().uiMessages.sessionRotatedRetry)
      return false
    }
    const context = message.retryContext
    if (!context) return false
    // 与右栏 chat store 同口径：重试会改动既有历史，运行中/动作执行中重发会被主进程
    // 归类为插话（steer），错误气泡已被摘下却不再有独立回复面——只在空闲期放行
    if (actionBlocked.value) {
      discreteWarnThrottled('chat-busy', C().uiMessages.aiMutexBusy)
      return false
    }
    messages.value.splice(index, 1)
    markTranscriptDirty()
    const sessionAtRetry = sessionId.value
    const accepted = await sendMessage(context.text, context, true)
    // 仅守卫拒绝（互斥/在途，未推入任何新消息）时恢复原位，避免误删用户可见历史；
    // 等待期间会话已轮换时旧气泡同样不得恢复到新会话
    if (!accepted && sessionId.value === sessionAtRetry) {
      messages.value.splice(Math.min(index, messages.value.length), 0, message)
      markTranscriptDirty()
    }
    return accepted
  }

  // ── 消息操作（回退 / 编辑 / 重新生成 / 分支 + 文件影响面板；与右栏同一会话内核、同一 API 形态）──

  /** 设置文件回滚执行器（本窗口恒不注册——列表窗无编辑器链路；接口与右栏同构，供宿主备用） */
  function setFileRollbackExecutor(executor: ((entries: DiscardedFileEntry[]) => Promise<boolean>) | null): void {
    fileRollbackExecutor = executor
    fileRollbackAvailable.value = executor !== null
  }

  /** 取消挂起的文件影响面板：不执行任何动作 */
  function cancelPendingImpact(): void {
    pendingImpact.value = null
  }

  /** 统计被丢弃范围内的版本化写入（实现在 utils/discarded-files，两宿主共用） */
  function planDiscardedFiles(message: ChatMessage): DiscardedFilesPlan {
    return planDiscardedFilesFor(messages.value, message)
  }

  /** fork 通道共用段：IPC 调用 + 失败提示。true = 主进程已受理并预置好新会话种子 */
  async function invokeFork(targetId: string, targetSessionId?: string): Promise<boolean> {
    try {
      await window.inkmind.globalAssistant.forkSession({
        targetId,
        sessionId: sessionId.value,
        ...(targetSessionId ? { targetSessionId } : {}),
      })
      return true
    } catch (error) {
      // 留痕（渲染层控制台可达日志桥）：失败原因同时给用户（toast）与排障（日志）
      console.warn('[global-assistant] fork 失败:', describeThrown(error))
      discreteMessage?.error(describeThrown(error))
      return false
    }
  }

  /** 就地回退的视图收口：截断到 prefixLength（后续历史消失）+ 清等待态。
   *  非空分支同步落盘（与右栏 chat store 同口径）：回退/分支后立刻打开历史列表必须看到
   *  最新条目与消息数——防抖落盘会让历史快照停在旧索引上（分支条目「消失」）。 */
  function settleAfterRewind(prefixLength: number): void {
    messages.value = messages.value.slice(0, prefixLength)
    pendingQueue.value = []
    activeTaskId.value = null
    chatState.value = 'idle'
    contextUsage.value = null
    if (messages.value.length === 0) {
      removeSessionRecord(sessionStorageKey(), sessionId.value)
      markTranscriptDirty()
    } else {
      persistTranscriptNow()
    }
  }

  /** 就地丢弃族共用实现：fork 到该消息之前 → 截断 → 以内联文本重发。
   *  发送未受理（无当前代理等）时恢复被截掉的原对话，文本不静默丢失。 */
  async function runForkAndResend(message: ChatMessage, text: string): Promise<boolean> {
    const index = messages.value.findIndex(m => m.id === message.id)
    const targetId = message.forkTargetId
    if (index === -1 || !targetId) return false
    const sessionAtFork = sessionId.value
    if (!await invokeFork(targetId)) return false
    if (sessionId.value !== sessionAtFork) return false
    const tail = messages.value.slice(index)
    settleAfterRewind(index)
    const sessionAtResend = sessionId.value
    const accepted = await sendMessage(text, undefined, false, 'steer', true)
    if (!accepted) {
      if (sessionId.value !== sessionAtResend) return false
      messages.value = [...messages.value, ...tail]
      persistTranscriptNow()
      return false
    }
    return true
  }

  /** 重新生成：以用户消息原文重发（原文即已发送文本，不 trim） */
  function regenerateFrom(message: ChatMessage): Promise<boolean> {
    return runForkAndResend(message, message.content)
  }

  /** 分支：新建会话（前缀 = 这条之前，首条消息即空前缀）+ 自动切过去 + 提示词回填新会话输入框；
   *  源会话与文件完全保留。 */
  async function branchFrom(message: ChatMessage): Promise<boolean> {
    const index = messages.value.findIndex(m => m.id === message.id)
    const targetId = message.forkTargetId
    if (index === -1 || !targetId) return false
    const branchId = crypto.randomUUID()
    if (!await invokeFork(targetId, branchId)) return false
    // 源对话先沉淀到它自己的槽（分支是复制而非移动），再切到新会话槽
    flushPersistTranscript()
    sessionId.value = branchId
    try { localStorage.setItem(sessionStorageKey(), branchId) } catch { /* ignore */ }
    // 分支是换会话键：与 newSession / switchHistorySession 同口径清理会话级状态——
    // 接线段/临时模型/档位/流缓冲/用量/确认卡都属于旧会话（新分支从空卡队列起步）。
    pendingHandoff.value = null
    sessionModelId.value = null
    sessionThinkingLevel.value = null
    refreshModelPreview()
    streamBuffers.clear()
    activeTaskId.value = null
    chatState.value = 'idle'
    contextUsage.value = null
    pendingQueue.value = []
    resetActionsForSession()
    // 首条消息分支 = 空会话（允许 0）：草稿只回填输入框，不写进转录
    settleAfterRewind(index)
    requestPrefill(message.content)
    historyEntries.value = listSessionHistory(sessionStorageKey())
    discreteMessage?.success(C().ui.chatMessageActions.branchDone)
    return true
  }

  /** 动作执行（内部）：四个动作的最终形态（宿主只经 requestUserAction 进入） */
  async function executeUserAction(kind: UserMessageActionKind, message: ChatMessage, text?: string): Promise<boolean> {
    if (kind === 'branch') return branchFrom(message)
    if (kind === 'regenerate') return regenerateFrom(message)
    if (kind === 'edit') return runForkAndResend(message, (text ?? '').trim())
    // 回退：截断到这条之前，把提示词回填输入框（草稿，不自动发送）
    const index = messages.value.findIndex(m => m.id === message.id)
    const targetId = message.forkTargetId
    if (index === -1 || !targetId) return false
    if (!await invokeFork(targetId)) return false
    settleAfterRewind(index)
    requestPrefill(message.content)
    discreteMessage?.success(C().ui.chatMessageActions.rewindDone)
    return true
  }

  /** 消息动作统一入口：忙判定 / 角色与锚点守卫 / 文件影响面板挂起 / 执行（宿主唯一出口） */
  async function requestUserAction(kind: UserMessageActionKind, message: ChatMessage, text?: string): Promise<void> {
    // 面板独占：确认或取消前，其余动作请求一律忽略
    if (pendingImpact.value) return
    if (actionBlocked.value) {
      discreteWarnThrottled('chat-busy', C().uiMessages.aiMutexBusy)
      return
    }
    // 动作只从用户消息发起；目标必须仍在当前视图内
    if (message.role !== 'user') return
    if (messages.value.findIndex(m => m.id === message.id) === -1) {
      discreteMessage?.warning(C().uiMessages.forkNoHistory)
      return
    }
    // 待送达消息尚未被模型消费，没有可定位的历史边界
    if (message.pending || !message.forkTargetId) {
      discreteMessage?.warning(C().uiMessages.forkNoHistory)
      return
    }
    if (kind === 'edit' && (!text || !text.trim())) return
    // 分支永不改写文件：不统计、不弹面板
    if (kind !== 'branch') {
      const plan = planDiscardedFiles(message)
      if (plan.entries.length > 0) {
        pendingImpact.value = { kind, message, ...(text !== undefined ? { text } : {}), plan }
        return
      }
    }
    actionInFlight.value = true
    try {
      await executeUserAction(kind, message, text)
    } finally {
      actionInFlight.value = false
    }
  }

  /** 文件影响面板确认：面板立即关闭 → 按选择回滚文件（独立结算，失败不阻断对话动作）→ 执行对话动作。
   *  列表窗无执行器：选择回滚也降级为「保留文件」并留痕（面板不提供回滚选项）。 */
  async function resolvePendingImpact(rollback: boolean): Promise<void> {
    const pending = pendingImpact.value
    pendingImpact.value = null
    if (!pending) return
    actionInFlight.value = true
    try {
      let keepFiles = !rollback
      if (rollback) {
        if (!fileRollbackExecutor) {
          console.warn('[global-assistant] 未注册文件回滚执行器，按保留文件处理')
          keepFiles = true
        } else {
          try {
            const ok = await fileRollbackExecutor(pending.plan.entries)
            // 部分失败由执行器逐项结算并 toast：此处只留痕，对话动作照常执行
            if (!ok) console.warn('[global-assistant] 文件回滚部分失败，继续执行对话动作')
          } catch (e) {
            // 回滚整体异常不阻断对话动作：两者独立结算，各自如实报告
            discreteMessage?.error(`文件回滚失败：${describeThrown(e)}`)
          }
        }
      }
      await executeUserAction(pending.kind, pending.message, pending.text)
      if (keepFiles) {
        discreteMessage?.info(replacePlaceholder(C().ui.chatMessageActions.impactKeptFiles, '{files}', String(pending.plan.files.length)))
      }
    } finally {
      actionInFlight.value = false
    }
  }

  async function abortChat(): Promise<void> {
    if (!activeTaskId.value) {
      if (chatState.value === 'sending') {
        sendAbortGeneration++
        // 本地终态先行（不等 IPC 往返）：发送窗口与新任务互斥都立即收口
        chatState.value = 'aborted'
        try { await window.inkmind.globalAssistant.abort({}) } catch (e) { console.warn('[global-assistant] sending 期中止失败:', e) }
      }
      return
    }
    const currentTaskId = activeTaskId.value
    // 本地终态先行：点击即收口（终态守卫丢弃其后到达的流式事件），不等主进程中止 IPC 往返——
    // 往返期间流式事件仍在到岸，先 await 会让「点了停止仍持续输出」持续整个 IPC 时延
    streamHost.markStreamingDone(currentTaskId, 'aborted')
    // steer 分段的空续段不留痕：中止时模型对插话只字未回，删除空续段，
    // 中止语义归任务整体（无分段的单消息路径不受影响；落盘由 onTaskSettled 的脏标记承担）
    dropEmptySegment(messages.value, currentTaskId)
    try {
      await window.inkmind.globalAssistant.abort({ taskId: currentTaskId })
    } catch (e) {
      // 本地已终态不回滚：主进程中止失败留痕，其在途任务经关窗 dispose/互斥超时收尾
      console.warn('[global-assistant] 主进程中止失败（本地已终态）:', e)
    }
  }

  async function newSession(): Promise<void> {
    // 轮换会话即换对话现场：挂起的文件影响面板随旧会话失效（防御清空）
    cancelPendingImpact()
    if (isRotating()) return
    newSessionInFlight = true
    try {
    if (hasActiveChat.value) await abortChat()
    // 后端闸门只回答「能否此刻轮换」（任务在途时拒绝，避免在途轮次的流式事件与新身份争同一份
    // dsh 上下文）；旧会话的持久产物不删除——它沉淀为历史条目，切回即 resume 原上下文。
    // 确认卡是列表窗口级全局队列：主进程 newSession(rotated=true) 同步清空，本地轮换后从主进程回读对齐
    // （IPC 成功或中途失败均以主进程清单为准，杜绝本地队列与主进程分叉）。
    try {
      const result = await window.inkmind.globalAssistant.newSession({
        agentId: currentAgent.value?.agentId ?? undefined,
        sessionId: sessionId.value,
      }) as { rotated?: boolean; reason?: string }
      if (result.rotated === false) {
        discreteMessage?.warning(C().uiMessages.aiMutexBusy)
        return
      }
    } catch (e) {
      console.warn('[global-assistant] 会话轮换闸门失败，继续本地新建:', e)
    }
    rotateSessionId()
    closeHistory()
    messages.value = []
    // 会话键已更换：早于轮换到达的流式缓冲（switchHistorySession/branchFrom 同口径）一并失效
    streamBuffers.clear()
    // 新会话是空上下文：上一会话的接线段不得泄漏到新会话首轮
    pendingHandoff.value = null
    fileScope.value = []
    activeTaskId.value = null
    chatState.value = 'idle'
    contextUsage.value = null
    // 会话轮换即新上下文：临时模型覆盖随旧会话失效
    sessionModelId.value = null
    sessionThinkingLevel.value = null
    refreshModelPreview()
    await loadActions()
    } finally {
      newSessionInFlight = false
    }
  }

  async function switchAgent(agentId: string): Promise<void> {
    if (agentId === currentAgent.value?.agentId) return
    if (newSessionInFlight) {
      discreteWarnThrottled('chat-rotating', C().uiMessages.aiMutexBusy)
      return
    }
    rotationInFlight += 1
    const generation = ++switchGeneration
    try {
    if (hasActiveChat.value) await abortChat()
    try {
      const result = await window.inkmind.globalAssistant.switchAgent({ agentId, sessionId: sessionId.value }) as { agentId: string; switched: boolean; reason?: string }
      // 过期请求不得覆盖更新的切换结果
      if (generation !== switchGeneration) return
      // 主进程裁决优先：task_running 等拒绝不得本地强切（后端会话未轮换时本地清空会断裂上下文键）
      if (!result.switched) {
        if (result.reason === 'task_running') {
          discreteMessage?.warning(C().uiMessages.aiMutexBusy)
        } else {
          // invalid_agent/mode_unavailable 及未知拒绝原因兜底：静默会让用户点切换无任何反馈
          discreteMessage?.error(C().uiMessages.failureGenericPrefix)
        }
        return
      }
      // fromAgentId 必须是切换前的身份（交接块的「上一身份」），先取旧值再覆盖
      const fromAgentId = currentAgent.value?.agentId ?? ''
      currentAgent.value = agents.value.find(agent => agent.agentId === agentId) ?? currentAgent.value
      markTranscriptDirty()
      // 跨代理上下文接力：会话标识不轮换、消息流不清空。主进程据 handoff 把上一身份的可见
      // 对话压成文字块注入新身份首轮（原始对话含旧工具调用块，直接 resume 到新工具面会让
      // anthropic-messages 以 400 拒绝）。转录仍沉淀在当前会话槽——同一会话续聊，
      // 不产生新旧两条历史条目。旧会话覆盖（模型/思考档）随会话延续。
      const transcript = renderTranscriptHandoff(messages.value)
      pendingHandoff.value = transcript === ''
        ? null
        : { fromAgentId: fromAgentId, text: transcript }
      // 与 chat.switchAgent 同口径：会话虽延续，中止造成的运行态必须收敛；新代理的生效绑定不同，
      // 会话前模型预览必须重解（否则输入区的模型/档位回显仍停在旧代理，直到下一次发消息或配置广播）
      activeTaskId.value = null
      chatState.value = 'idle'
      contextUsage.value = null
      refreshModelPreview()
      closeHistory()
      skillsLoader.invalidate()
      skillsForAgent.value = []
      void skillsLoader.load(agentId)
    } catch (e) {
      // 过期的切换请求失败不再提示：更新的切换可能已成功，弹出「切换代理失败」会误导用户
      if (generation !== switchGeneration) return
      discreteMessage?.error(`切换代理失败：${describeThrown(e)}`)
      console.error('[global-assistant] 切换代理失败:', e)
    }
    } finally {
      rotationInFlight -= 1
    }
  }

  // ── 挂载（仅外部文件与外部文件夹；与小说工作台右栏同款口径） ──
  /** 挂载 chip 的展示名：mountLabel（utils/editor-paths 单源，只取末段名），完整路径进 chip 的 title */

  async function addExternalFiles(): Promise<void> {
    try {
      // 单文件口径（与小说工作台右栏的「外部文件」同款）：挂载的是「一份参考稿」，
      // 多选让一次加几份参考不可预期。因此 depth_exceed / count_exceed 在本调用点不再产生
      const result = await window.inkmind.workspace.pickExternalFiles({ pick: 'file' })
      const existing = new Set(fileScope.value.map(file => file.path))
      for (const path of result.files) {
        if (existing.has(path)) continue
        existing.add(path)
        fileScope.value.push({ path, source: 'external', kind: 'file', label: mountLabel(path) })
      }
      if (result.skipped.some(item => item.reason === 'size_exceed')) discreteMessage?.warning('所选文件过大，已跳过。')
      if (result.skipped.some(item => item.reason === 'unreadable')) discreteMessage?.warning('所选文件无法读取，已跳过。')
      if (result.skipped.some(item => item.reason === 'unsupported_type')) discreteMessage?.warning('不支持的文件类型，已跳过。')
    } catch (e) {
      discreteMessage?.error(describeThrown(e, '添加外部文件失败'))
    }
  }

  /** 外部文件夹挂载：一枚 chip 就是整个目录，内层文件不进清单也不预注入——
   *  主进程按目录子树签发本轮临时读取授权，模型需要哪份再读哪份。 */
  async function addExternalDirectory(): Promise<void> {
    try {
      const result = await window.inkmind.workspace.pickExternalFiles({ pick: 'directories' })
      const existing = new Set(fileScope.value.map(file => file.path))
      for (const path of result.directories) {
        if (existing.has(path)) continue
        existing.add(path)
        fileScope.value.push({ path, source: 'external', kind: 'directory', label: mountLabel(path) })
      }
      if (result.skipped.some(item => item.reason === 'unreadable')) discreteMessage?.warning('所选文件夹无法读取，已跳过。')
    } catch (e) {
      discreteMessage?.error(describeThrown(e, '添加外部文件夹失败'))
    }
  }

  function removeFileScope(path: string): void {
    fileScope.value = fileScope.value.filter(file => file.path !== path)
  }
  /** 导入外部小说入口（列表页「导入外部小说」弹窗确定调用；与用户手打等价指令同一条路径）：
   *  主进程登记来源导入授权并向全局助手发起一轮对话，导入全程在对话里可见。 */
  async function startImport(sources: string[]): Promise<boolean> {
    const config = C().novelImport
    if (sources.length === 0) {
      discreteMessage?.warning(config.importDialog.emptyHint)
      return false
    }
    // 授权只登记在即将发起对话轮之前：面板/代理/互斥准备阶段的失败不得留下悬挂的来源导入授权
    if (isRotating() || actionInFlight.value) {
      discreteMessage?.warning(config.importDialog.notStarted)
      return false
    }
    // 导入全程在对话里可见：展开助手面板后再发起对话（面板折叠时导入会跑在不可见的会话里，
    // 用户既看不到进度也无法中止）。面板挂载与发送同拍，`useAgentEvents` 的待送达事件缓冲兜住
    // 订阅建立前到达的首批流式事件。
    if (!panelOpen.value) setPanelOpen(true)
    // 列表窗助手面板按需挂载：事件桥随面板 onMounted 才订阅，先等订阅就绪再发话；
    // 同时首次导入时 loadAgents 可能尚未完成（currentAgent 为空会让 sendMessage 直接拒绝）。
    if (!await awaitPanelReady()) {
      discreteMessage?.error(C().globalAssistant.panelReadyTimeoutMessage)
      return false
    }
    if (!currentAgent.value) await loadAgents()
    if (!currentAgent.value || isRotating() || actionInFlight.value) {
      discreteMessage?.warning(config.importDialog.notStarted)
      return false
    }
    try {
      // 授权登记键必须与随后的对话轮同键（GLOBAL_CHAT 的 historyKey = sessionId ?? agent:<id>），
      // 否则 import_novel 的授权闸门找不到登记、导入第一步就被拒
      await window.inkmind.globalAssistant.startImport({ sources, ...(sessionId.value ? { sessionId: sessionId.value } : {}) })
    } catch (e) {
      discreteMessage?.error(describeThrown(e, '启动导入失败'))
      return false
    }
    // 等价指令经标准对话入口发出（与手打同一条 GLOBAL_CHAT 路径：用户气泡、转录落盘、
    // 运行态与插话/排队语义全部复用），主进程那一步只做来源授权登记
    const text = config.assistantTemplate.replaceAll('{sources}', () => sources.join('、'))
    const sent = await sendMessage(text)
    if (!sent) {
      // 来源授权已登记但对话轮未受理（授权登记与发送之间的竞态/本地中止）：弹窗不能静默停在原地
      discreteMessage?.warning(config.importDialog.notStarted)
      return false
    }
    discreteMessage?.success(config.importDialog.sentToast)
    return true
  }

  // ── 确认卡操作 ──
  async function confirmAction(actionId: string): Promise<void> {
    if (actionBusyId.value) return
    actionBusyId.value = actionId
    try {
      // IPC 立即返回 executing 态（执行器异步跑），终态与结果 toast 由 onActionChanged 推送驱动
      const result = await window.inkmind.globalAssistant.actionConfirm({ actionId, sessionId: sessionId.value })
      upsertAction(result.action)
    } catch (e) {
      discreteMessage?.error(describeThrown(e, '确认操作失败'))
      await loadActions()
    } finally {
      actionBusyId.value = null
    }
  }

  async function discardAction(actionId: string): Promise<void> {
    // 重入守卫（与 confirmAction 同款）：双击「放弃」时第二次请求对已删卡发起，
    // 主进程拒绝后弹「放弃操作失败」误导性错误 toast
    if (actionBusyId.value) return
    actionBusyId.value = actionId
    try {
      await window.inkmind.globalAssistant.actionDiscard({ actionId, sessionId: sessionId.value })
      actions.value = actions.value.filter(card => card.id !== actionId)
      persistActions()
    } catch (e) {
      discreteMessage?.error(describeThrown(e, '放弃操作失败'))
    } finally {
      actionBusyId.value = null
    }
  }

  function setPanelOpen(open: boolean): void {
    panelOpen.value = open
  }

  /** 面板事件桥已订阅（GlobalAssistantPanel onMounted 在 bridge.start() 之后调用） */
  function markPanelReady(): void {
    panelReady.value = true
    for (const resolve of panelReadyWaiters) resolve()
    panelReadyWaiters.clear()
  }

  /** 面板卸载：下一次导入重新挂载后必须重新等订阅；历史浏览态不跨面板生命周期保留
   *  （否则收起再展开会停在历史列表、输入区不渲染，用户还得再点一次返回）。 */
  function markPanelGone(): void {
    panelReady.value = false
    historyOpen.value = false
  }

  /** 有界等待面板挂载并完成事件订阅（列表窗导入入口在发话前使用）。
   *  返回 false = 超时：面板挂载失败（chunk 加载错误/渲染异常）不能让导入入口永久悬挂，
   *  否则弹窗的取消按钮会一直处于发送中禁用态，用户只能杀窗口。 */
  async function awaitPanelReady(): Promise<boolean> {
    if (panelReady.value) return true
    return new Promise<boolean>(resolve => {
      let settled = false
      const finish = (value: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        panelReadyWaiters.delete(waiter)
        resolve(value)
      }
      const waiter = (): void => finish(true)
      const timer = setTimeout(() => finish(false), C().globalAssistant.panelReadyTimeoutMs)
      panelReadyWaiters.add(waiter)
      // 注册窗口内可能已经就绪（onMounted 与 startImport 同拍）：补一次判定
      if (panelReady.value) finish(true)
    })
  }

  // ── 待送达消息（插话/排队）管理（与小说窗 chat store 同构，API 面走 globalAssistant） ──

  /** 缺省重试上下文（迟到送达/条目缺凭据时的兜底）：与 sendMessage 的构造同源，保证改道后可重发 */
  function fallbackRetryContext(text: string): ChatRetryContext {
    return {
      text,
      agentId: currentAgent.value?.agentId ?? C().globalAssistant.agentId,
      sessionId: sessionId.value,
      fileScope: fileScope.value.map(file => ({ ...file })),
      options: {
        ...(sessionModelId.value ? { modelId: sessionModelId.value } : {}),
        ...(sessionThinkingLevel.value ? { thinkingLevel: sessionThinkingLevel.value } : {}),
      },
    }
  }

  function takeQueueItem(pendingId: string): PendingQueueItem | undefined {
    const index = pendingQueue.value.findIndex(item => item.id === pendingId)
    if (index < 0) return undefined
    return pendingQueue.value.splice(index, 1)[0]
  }

  /** 待送达消息送达（主进程推送）：插话清「待插入」徽标并按生效点穿插进消息流；排队物化
   *  user+assistant 气泡（asTurn）。本地条目缺失（重载后迟到送达）时按推送文本兜底物化，
   *  消息不静默丢失 */
  function handlePendingDelivered(payload: PendingDeliveredPayload): void {
    // 归属会话过滤（载荷的 sessionId 即主进程 historyKey）：切走后的旧会话投递
    // 不得落进新会话视图，否则旧消息会挂到新会话的活动任务上
    if (payload.sessionId !== sessionId.value) return
    const pendingMessage = messages.value.find(item => item.pending?.id === payload.pendingId)
    if (pendingMessage) delete pendingMessage.pending
    const queued = takeQueueItem(payload.pendingId)
    if (!payload.asTurn) {
      // 插话并入当前轮：送达点即生效点——用户气泡从队尾挪到宿主轮在制消息之前，
      // 该刻之前的执行记录定格为完成段，此后的模型反应落入新开的续段，
      // 用户提示词与模型据此的执行记录由此按生效顺序穿插（同 taskId 多条分段消息）
      if (pendingMessage && activeTaskId.value !== null) {
        interleaveSteerMessage(messages.value, pendingMessage.id, activeTaskId.value)
      }
      markTranscriptDirty()
      return
    }
    const taskId = payload.taskId ?? payload.pendingId
    if (!pendingMessage) {
      messages.value.push({
        id: crypto.randomUUID(),
        role: 'user',
        content: payload.text,
        timestamp: new Date().toISOString(),
        streamState: 'done',
        // 送达物化的用户气泡同样带回退锚点（台账 id）：右键回退可定位这条消息的日志序号
        forkTargetId: payload.pendingId,
      })
    }
    messages.value.push({
      id: crypto.randomUUID(),
      role: 'assistant',
      content: '',
      timestamp: new Date().toISOString(),
      taskId,
      streamState: 'streaming',
      retryContext: queued?.retryContext ?? fallbackRetryContext(payload.text),
    })
    activeTaskId.value = taskId
    chatState.value = 'streaming'
    streamHost.flushPendingEvents(taskId)
    markTranscriptDirty()
  }

  /** 待送达消息被主进程移除：按归因决定气泡去留（user 撤回连气泡一并移除；轮换/销毁/无法续跑只清徽标或排队条目） */
  function handlePendingCancelled(payload: PendingCancelledPayload): void {
    // 归属会话过滤（与 handlePendingDelivered 同口径）：旧会话的取消推送不得触碰新会话本地状态
    if (payload.sessionId !== sessionId.value) return
    takeQueueItem(payload.pendingId)
    const index = messages.value.findIndex(item => item.pending?.id === payload.pendingId)
    if (index >= 0) {
      if (payload.cause === 'user') messages.value.splice(index, 1)
      else delete messages.value[index].pending
    }
    markTranscriptDirty()
  }

  /** 待送达管理动作（提升为插话/改为排队/撤回）：主进程受理后同步本地展示；失败提示并保持原状态 */
  async function updatePending(pendingId: string, action: 'promote' | 'demote' | 'cancel'): Promise<boolean> {
    if (pendingActionsInFlight.value.has(pendingId)) return false
    pendingActionsInFlight.value = new Set(pendingActionsInFlight.value).add(pendingId)
    try {
      return await applyPendingUpdate(pendingId, action)
    } finally {
      const next = new Set(pendingActionsInFlight.value)
      next.delete(pendingId)
      pendingActionsInFlight.value = next
    }
  }

  async function applyPendingUpdate(pendingId: string, action: 'promote' | 'demote' | 'cancel'): Promise<boolean> {
    let response: AgentPendingUpdateResponse
    try {
      response = await window.inkmind.globalAssistant.updatePending({ pendingId, action }) as AgentPendingUpdateResponse
    } catch (e) {
      discreteMessage?.error(`待送达消息操作失败：${describeThrown(e)}`)
      return false
    }
    if (!response.ok) {
      discreteMessage?.warning(response.reason ?? C().uiMessages.pendingAlreadyDelivered)
      return false
    }
    if (action === 'cancel') {
      // 移除可能已由 AGENT_PENDING_CANCELLED 推送先行完成（主进程在 invoke 返回前推送）：两路幂等
      takeQueueItem(pendingId)
      const index = messages.value.findIndex(item => item.pending?.id === pendingId)
      if (index >= 0) messages.value.splice(index, 1)
      discreteMessage?.success(C().uiMessages.pendingCancelled)
      markTranscriptDirty()
      return true
    }
    if (action === 'demote') {
      const index = messages.value.findIndex(item => item.pending?.id === pendingId)
      if (index >= 0) {
        const [message] = messages.value.splice(index, 1)
        delete message.pending
        pendingQueue.value.push({
          id: pendingId,
          text: message.content,
          createdAt: message.timestamp,
          delivery: 'queue',
          retryContext: message.retryContext ?? fallbackRetryContext(message.content),
        })
        discreteMessage?.success(C().uiMessages.pendingDemoted)
      }
      markTranscriptDirty()
      return true
    }
    // promote：提升后以「待插入」user 气泡呈现；空闲期提升由主进程直接启动任务，
    // 随后的 AGENT_PENDING_DELIVERED(asTurn) 会把气泡转为正式轮（两种到达顺序都幂等）
    const queued = takeQueueItem(pendingId)
    if (queued) {
      messages.value.push({
        id: crypto.randomUUID(),
        role: 'user',
        content: queued.text,
        timestamp: queued.createdAt,
        streamState: 'done',
        pending: { id: pendingId, delivery: 'steer' },
        // 提升为插话的用户气泡带回退锚点（台账 id 即该消息的日志定位）。
        // 台账条目提升为独立任务时会随认领收到新 taskId，但 fork before 的锚点仍是它的追加前序号
        forkTargetId: pendingId,
        retryContext: queued.retryContext,
      })
      discreteMessage?.success(C().uiMessages.pendingPromoted)
    }
    markTranscriptDirty()
    return true
  }

  return {
    // state
    messages, chatState, activeTaskId, currentAgent, agents, agentsError, fileScope, contextUsage, displayedContextUsage,
    sessionModelId, sessionThinkingLevel, sessionThinkingModel, effectiveModelRef, displayedThinkingLevel, sessionModelOptions, sessionModelsLoading,
    skillsForAgent, panelOpen, actions, actionsError, pendingActions, activeDelegateCount, actionBusyId, sessionId, hasActiveChat,
    historyOpen, historyEntries, historyError, pendingQueue, pendingActionsInFlight,
    prefillRequest, requestPrefill, clearPrefill,
    // actions
    loadAgents, switchAgent, sendMessage, retryMessage, abortChat, newSession, addExternalFiles, addExternalDirectory, removeFileScope,
    // 消息操作（宿主唯一出口：动作/面板/回滚执行器；就地丢弃族内部实现不对外导出）
    requestUserAction, resolvePendingImpact, cancelPendingImpact, pendingImpact, fileRollbackAvailable,
    setFileRollbackExecutor, actionBlocked, actionInFlight, planDiscardedFiles,
    startImport,
    loadActions, upsertAction, confirmAction, discardAction, setPanelOpen, markPanelReady, markPanelGone, reloadSkills,
    loadSessionModels, setSessionModelId, setSessionThinkingLevel, refreshModelPreview,
    openHistory, closeHistory, switchHistorySession, removeHistorySession, clearHistoryAll, flushPersistTranscript,
    updatePending,
    // event handlers（宿主 useAgentEvents 分流后调用）
    handleTextDelta, handleReasoning, handleToolEvent, handleSubSessionEvent, handleCompaction,
    handleDone, handleError, handleContextUsage, handlePendingDelivered, handlePendingCancelled,
  }
})
