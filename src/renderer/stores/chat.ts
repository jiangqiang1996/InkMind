// 小说工作台右栏对话 store：与 globalAssistant.ts（列表窗全局助手）结构对齐。
// 同构职责（发送/中止/排队/重试/分支/影响面板）在两文件各持一份，任何一侧的行为修正
// 都要检查另一侧是否需要同步（已知合理差异：本侧有 commandInFlight 守卫与斜杠命令面，
// 对侧无命令通道；对侧文件范围只接受外部文件）。
import { defineStore } from 'pinia'
import { ref, computed, watch } from 'vue'

import { clonePlain } from '../utils/plain-clone'

import type { ChatMessage, ChatRetryContext, FileScopeItem, PendingDelivery, PendingQueueItem } from '@shared/types'
import type { DiscardedFileEntry, DiscardedFilesPlan, PendingImpact, UserMessageActionKind } from '@shared/types'
import type { AgentChatRequest, AgentTurnResponse, AgentMeta, AgentSwitchResponse, CompactionPayload, ContextUsagePayload, ReasoningPayload, SubSessionEventPayload, ToolEventPayload, AgentPendingUpdateResponse, PendingDeliveredPayload, PendingCancelledPayload } from '@shared/types/agent'
import type { ChatState } from '@shared/types'
import type { SkillManifest } from '@shared/types/skills'
import {
  createStreamEventBuffers,
  dropEmptySegment,
  failureMessage,
  insertCompactionMessage,
  interleaveSteerMessage,
  mergeContextUsage,
  parseSlashSkill,
} from '../utils/message-stream'
import { createStreamHost, findMessageWithSubSession } from '../utils/stream-host'
import { discreteMessage, discreteWarnThrottled } from '../composables/discrete'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'
import { useAiModeStore } from './aiMode'
import { createAgentSkillsLoader } from '../utils/agent-skills'
import { useWritingStore } from './writing'
import { describeThrown } from '../utils/errors'
import { createSessionModelLoader } from '../utils/session-model-loader'
import { planDiscardedFiles as planDiscardedFilesFor } from '../utils/discarded-files'
import { THINKING_AUTO, normalizeThinkingPreference } from '@shared/model-thinking'
import { renderTranscriptHandoff } from '../utils/transcript-handoff'
import { createModelPreview } from '../utils/model-preview'
import { listSessionHistory, loadSessionMessages, saveSessionRecord, removeSessionRecord, clearSessionRecords, type SessionHistoryEntry } from '../utils/session-history'

// ── 消息操作公共类型（两宿主 store 同构；组件与宿主只消费这些结构）──
// 类型真源 @shared/types（工作台对话与全局助手共用一份定义，杜绝两处各自演化失同步）

export type { DiscardedFileEntry, DiscardedFilesPlan, PendingImpact, UserMessageActionKind } from '@shared/types'

export const useChatStore = defineStore('chat', () => {
  const aiMode = useAiModeStore()
  /** 本地空闲受理窗占用的 chat 互斥槽所对应的待送达消息 id（响应为 pending 后登记）：
   *  仅当这些条目全部移除且无活动任务时才回收槽位，防陈旧取消误清后续新发送占用的槽。 */
  const chatSlotPendingIds = new Set<string>()
  function forgetChatSlotPending(pendingId: string): void {
    chatSlotPendingIds.delete(pendingId)
  }
  function releaseChatSlotIfDrained(): void {
    if (chatSlotPendingIds.size > 0) return
    // 新发送受理窗口（sending）已重新占用槽位：陈旧待送达取消/送达不得在响应返回前清掉它
    if (chatState.value === 'sending') return
    if (aiMode.activeMode === 'chat' && aiMode.taskId === null && activeTaskId.value === null) aiMode.clear('chat')
  }
  /** 会话切换/轮换：旧会话的待送达归属作废，无活动任务时一并释放空闲持槽 */
  function clearChatSlotTracking(): void {
    chatSlotPendingIds.clear()
    releaseChatSlotIfDrained()
  }

  // 会话标识：随机 UUID 经 localStorage 按小说跨重启延续（dispose 契约「关闭后重新打开可恢复上下文」）。
  // localStorage 为全应用共享（file:// 同源），键必须带小说 id 隔离；novelId 由宿主 EditorLayout
  // 经 setNovelId 注入（route.params.id），注入前占位键仅在极端时序下浪费一次会话，不串小说。
  // 首次打开（无存储值）即时落盘：主进程 chat() 受理即以该键写历史，先写后读保证重启可恢复。
  // 右侧对话会话 ID 的 localStorage 键前缀：按小说 id 命名空间隔离，单一来源 C().storageKeys。
  // 同一前缀也是本小说会话历史的命名空间（utils/session-history 的 base），转录按会话 ID 分槽
  const novelId = ref('')
  function sessionStorageKey() { return `${C().storageKeys.chatSessionPrefix}${novelId.value}` }
  const sessionId = ref(loadPersistedSessionId())
  function loadPersistedSessionId(): string {
    try {
      const stored = localStorage.getItem(sessionStorageKey())
      if (stored) return stored
    } catch { /* localStorage 不可用：回退新 UUID */ }
    const fresh = crypto.randomUUID()
    // novelId 注入前的占位会话不落盘：避免在全局键下写垃圾条目（setNovelId 后即以小说键重载/落盘）
    if (novelId.value) {
      try { localStorage.setItem(sessionStorageKey(), fresh) } catch { /* ignore */ }
    }
    return fresh
  }

  /** 当前会话索引中的代理身份是恢复 dsh 上下文的必要条件，先于代理清单加载读取。
   *  重启后若不按条目恢复代理身份，loadAgents 会回落 general，主进程随即按错误代理键
   *  轮换/销毁原会话产物，表现为「重启后续聊同一窗口丢失先前上下文」。 */
  let pendingRestoredAgentId: string | null = null
  function rememberRestoredAgentIdentity(): void {
    pendingRestoredAgentId = null
    if (!novelId.value) return
    const entry = listSessionHistory(sessionStorageKey()).find(item => item.sessionId === sessionId.value)
    pendingRestoredAgentId = entry?.agentId ?? null
  }
  /** 恢复的历史条目指向已删除/不可用代理：旧 dsh 会话绝不能换代理 resume，
   *  销毁旧产物并轮换到新会话（与 globalAssistant 恢复口径同源）。 */
  async function recoverUnavailableRestoredAgent(): Promise<void> {
    const oldSessionId = sessionId.value
    try {
      await window.inkmind.agent.clearSession({ sessionId: oldSessionId })
    } catch (e) {
      console.warn('[chat] 恢复代理身份时清理旧会话失败:', oldSessionId, e)
    }
    rotateSessionId()
    hydrateMessages([])
    pendingHandoff.value = null
    fileScope.value = []
    contextUsage.value = null
  }
  function defaultAgent(): AgentMeta | null {
    return agents.value.find(agent => agent.agentId === C().agents.novelGeneralId || agent.agentId === C().agents.screenplayGeneralId)
      || agents.value.find(agent => agent.agentId === C().agents.novelWriterId || agent.agentId === C().agents.screenplayWriterId)
      || agents.value[0]
      || null
  }
  function fallbackAgentId(): string {
    return currentAgent.value?.agentId
      ?? agents.value[0]?.agentId
      ?? C().agents.novelGeneralId
  }

  /** 宿主注入小说 id 后重载会话标识（同一 store 实例服务单一小说窗口，只发生一次有效切换） */
  function setNovelId(id: string) {
    // 切换工作空间即换会话现场：挂起的文件影响面板随旧会话失效（防御清空）
    cancelPendingImpact()
    if (novelId.value === id) return
    // 换键前冲刷防抖窗口内的旧书转录尾部（rotateSessionId/switchHistorySession 同口径），
    // 否则 ≤800ms 的尾部随内存丢弃
    flushPersistTranscript()
    novelId.value = id
    contextSelectionId.value = undefined
    pendingQueue.value = []
    pendingHandoff.value = null
    sessionModelId.value = null
    sessionThinkingLevel.value = null
    fileScope.value = []
    contextUsage.value = null
    currentAgent.value = null
    activeTaskId.value = null
    chatState.value = 'idle'
    sessionId.value = loadPersistedSessionId()
    clearChatSlotTracking()
    rememberRestoredAgentIdentity()
    // 转录回填：模型上下文由主进程持久会话延续，转录按会话 ID 分槽（历史台账），恢复上次可见历史。
    // 无转录时必须清空为 []——store 是渲染进程单例，残留的上一本书消息会被随后的防抖落盘
    // 写进新书的会话槽，造成跨书内容泄漏。
    hydrateMessages(loadSessionMessages(sessionStorageKey(), sessionId.value) ?? [])
    transcriptDirty = false
    streamBuffers.clear()
  }

  // 转录按会话 ID 分槽落盘（与全局助手同款 utils/session-history 台账）：轮换即沉淀、不清空，
  // 历史条目可随时切回继续对话（主进程 dsh 持久会话产物在轮换时未被删除，见 session-manager.newSession）
  let transcriptTimer: number | NodeJS.Timeout | undefined
  // 从历史/本地存储水合当前会话转录期间置真：同步长度 watcher 与脏标记不得把「查看历史」当作新编辑刷新 updatedAt
  let hydrating = false
  let transcriptDirty = false
  function hydrateMessages(next: ChatMessage[]): void {
    hydrating = true
    try { messages.value = next } finally { hydrating = false }
  }
  function schedulePersistTranscript(): void {
    if (!novelId.value || hydrating) return
    transcriptDirty = true
    clearTimeout(transcriptTimer)
    transcriptTimer = setTimeout(() => {
      transcriptTimer = undefined
      if (transcriptDirty) persistTranscriptNow()
    }, 800)
  }
  /** 立即落盘当前会话转录并刷新历史索引（被淘汰的条目同步通知主进程销毁模型上下文） */
  function persistTranscriptNow(): void {
    transcriptDirty = false
    const outcome = saveSessionRecord(sessionStorageKey(), sessionId.value, {
      agentId: fallbackAgentId(),
      agentLabel: currentAgent.value?.label ?? '',
    }, messages.value)
    if (outcome.evicted.length > 0) void discardHistorySessions(outcome.evicted)
    // 落盘失败（localStorage 配额等）：只留痕一次，等待下一次内容变更/显式 flush 重试；
    // 不在失败分支重排定时器，避免每 800ms 全量序列化 + 失败日志的死循环。
    if (!outcome.saved && messages.value.length > 0) {
      transcriptDirty = true
      console.warn('[chat] 会话转录落盘失败，已保留在内存等待下次落盘')
    }
  }
  /** 外部就地修改消息（如写入后回填 fileChanges）时显式标脏，触发防抖落盘 */
  function markTranscriptDirty(): void {
    schedulePersistTranscript()
  }
  /** 关窗/切会话前的防抖尾部冲刷：历史槽是旧会话唯一的可见回看处，尾部不得丢 */
  function flushPersistTranscript(): void {
    if (transcriptTimer !== undefined) {
      clearTimeout(transcriptTimer)
      transcriptTimer = undefined
    }
    // 无未落盘修改时不得重写转录：仅查看/切走不能刷新 updatedAt 把旧会话顶到历史最前
    if (novelId.value && transcriptDirty) persistTranscriptNow()
  }
  /** 轮换会话标识（新建会话/切换代理/导入外部小说）：旧会话沉淀为历史条目，可切回 */
  function rotateSessionId() {
    flushPersistTranscript()
    sessionId.value = crypto.randomUUID()
    pendingRestoredAgentId = null
    try { localStorage.setItem(sessionStorageKey(), sessionId.value) } catch { /* ignore */ }
    clearChatSlotTracking()
  }
  // 状态
  const messages = ref<ChatMessage[]>([])
  /** 排队区（排队消息不进消息流）：汇总条展示 + 提升为插话/撤回的本地条目；
   *  送达时由 AGENT_PENDING_DELIVERED(asTurn) 物化为正式消息，不随转录持久化 */
  const pendingQueue = ref<PendingQueueItem[]>([])
  /** 待送达管理动作的在途项：双击不会发出两次 IPC（第二次会被主进程以「已送达」拒绝，
   *  形成「已撤回」紧接着「已送达」的矛盾提示）；响应式暴露给排队区，按钮据此禁用 */
  const pendingActionsInFlight = ref(new Set<string>())
  // 转录跟随消息流持久化：流式变更由 streamHost.onMutated 通知，结构性变更（增删/清空）由本 store
  // 显式推进——不对整棵消息树开 deep watch（长会话里每个流式 delta 的全树遍历是热路径开销；
  // 防抖 + 关窗前 flushPersistTranscript 保证尾部不丢）
  watch(() => messages.value.length, () => schedulePersistTranscript(), { flush: 'sync' })
  const chatState = ref<ChatState>('idle')
  const currentAgent = ref<AgentMeta | null>(null)
  const activeTaskId = ref<string | null>(null)
  const fileScope = ref<FileScopeItem[]>([])
  /** 当前文件范围对应的一次性 selection ticket；只存在内存，不进入 retryContext/转录。 */
  const contextSelectionId = ref<string | undefined>(undefined)
  const agents = ref<AgentMeta[]>([])
  const agentsError = ref<string | null>(null)
  const contextUsage = ref<ContextUsagePayload | null>(null)
  /** 会话前模型预览（切换代理/新建会话/模型配置变更后填充）：任务用量未到达时用量条的数据源，
   *  占用恒 0；任务事件到达后 contextUsage 非空即整体让位。实现与 floatingAssistant 共用
   *  utils/model-preview 单一来源（世代守卫防快速连切代理时迟到响应覆盖） */
  const modelPreviewHolder = createModelPreview(() => currentAgent.value?.agentId ?? null, () => sessionModelId.value)
  const modelPreview = modelPreviewHolder.modelPreview
  const effectiveThinkingLevel = modelPreviewHolder.effectiveThinkingLevel
  /** 档位选择器展示值：显式选档优先，否则回显主进程解出的生效档位。
   *  未选档时的状态必须显示「实际会发哪一档」而不是「默认」——否则用户看不到
   *  绑定默认档与目录默认档的真实取值，误以为没在思考（界面所见即实际发出） */
  const displayedThinkingLevel = computed(() => sessionThinkingLevel.value ?? effectiveThinkingLevel.value)
  /** 用量条展示源：任务用量优先，空闲期回落模型预览（floatingAssistant 同款一行派生，语义绑定各自 store 的 contextUsage，不另抽共享） */
  const displayedContextUsage = computed(() => contextUsage.value ?? modelPreview.value)
  /** 下拉框展示用生效引用（预览推导的完整引用；未加载/无绑定/不在选项内时为 null，下拉回落占位） */
  /** 档位选择器的能力源：会话临时模型优先，否则生效模型（都查同一次会话模型清单） */
  const sessionThinkingModel = computed(() => {
    const ref = sessionModelId.value ?? effectiveModelRef.value
    return ref ? sessionModelEntries.value.get(ref) ?? null : null
  })
  const effectiveModelRef = computed(() => {
    const preview = modelPreview.value
    if (!preview) return null
    const full = `${preview.provider}:${preview.model}`
    return sessionModelOptions.value.some(option => option.value === full) ? full : null
  })
  /** 本会话临时模型覆盖（'provider:model' 完整引用；null = 未切换，走生效绑定逻辑）。
   *  内存态随会话轮换/切换代理清除，不落盘：重启后回落生效绑定（持久历史由主进程 resume 延续） */
  const sessionModelId = ref<string | null>(null)
  /** 跨代理上下文接线段（switchAgent 装配，下一轮发送时一次性上送后清除）：
   *  切代理不再轮换会话/清消息流，主进程据此把上一身份的可见对话压成文字块注入新身份首轮 */
  const pendingHandoff = ref<{ fromAgentId: string; text: string } | null>(null)
  /** 本会话临时思考档位（pi-ai 档位 id / 'auto' 跟随默认 / 'off' 不思考；null = 未设置）：
   *  内存态随会话轮换/切换代理清除，不落盘（一次临时调整不改模型级与代理绑定的默认） */
  const sessionThinkingLevel = ref<string | null>(null)
  /** 会话模型下拉选项 + 能力明细（懒加载；失败留空不阻塞对话，默认模型路径恒可用） */
  const {
    options: sessionModelOptions,
    entries: sessionModelEntries,
    loading: sessionModelsLoading,
    load: loadSessionModels,
  } = createSessionModelLoader('[chat]')
  /** 切换本会话临时模型（null = 回到默认）：预览即刻跟随，用量条展示下轮生效模型；
   *  非活动期同步清空上轮任务用量（读数归属旧模型，残留会误导下轮归属） */
  /** 本会话临时思考档位（'auto' 归一到「默认」；不落盘、不改模型级与绑定级默认）。
   *  与临时模型切换不同：档位不改变生效模型，故不清空上下文用量读数 */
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
  const streamBuffers = createStreamEventBuffers()
  /** 当前代理可用的技能（斜杠提示数据源；general 豁免为全部）；加载器与 floatingAssistant 共用单一实现 */
  const skillsForAgent = ref<SkillManifest[]>([])
  const skillsLoader = createAgentSkillsLoader(skillsForAgent, () => currentAgent.value?.agentId)
  let switchGeneration = 0
  /** sending 窗口期中止世代：abortChat 在 IPC 受理前中止时递增；sendMessage 在响应返回后
   *  比对世代，失配 = 本次请求已被本地中止，定向中止已受理任务且不推气泡（消除竞态孤儿气泡） */
  let sendAbortGeneration = 0
  /** 轮换/切换在途闸：阻止并发发送把消息送进即将被清空的旧现场（返回 false 保留输入）。
   *  switchAgent 允许并发连切（世代守卫取最新），故与单次轮换分计数；发送在任一在途时一律拒绝 */
  let rotationInFlight = 0
  let newSessionInFlight = false
  const isRotating = (): boolean => rotationInFlight > 0 || newSessionInFlight

  // 计算属性
  const hasActiveChat = computed(() => chatState.value === 'sending' || chatState.value === 'streaming')
  /** 内置命令与普通对话共用的会话互斥；命令 await 期间也保持占用，避免同一持久会话并行执行。 */
  const commandInFlight = ref(false)
  /** 测试/诊断用只读镜像：产品守卫直接读 commandInFlight，不依赖此 computed */
  const hasActiveCommand = computed(() => commandInFlight.value)
  function beginCommand(): boolean {
    if (hasActiveChat.value || commandInFlight.value) return false
    commandInFlight.value = true
    return true
  }
  function endCommand(): void {
    commandInFlight.value = false
  }
  const currentAgentId = computed(() => currentAgent.value?.agentId ?? null)

  // ── 消息操作（回退/编辑/重新生成/分支：统一入口 + 文件影响面板）──
  /** 动作执行期间为真：防连点/防重入，UI 据此置灰四枚用户消息动作（store 守卫为第二道） */
  const actionInFlight = ref(false)
  /** 忙判定：动作执行中 / 会话在途 / 命令面占用（复制不受影响） */
  const actionBlocked = computed(() => actionInFlight.value || hasActiveChat.value || commandInFlight.value)
  /** 挂起的文件影响面板（非空 = 对话框独占，其余动作请求一律忽略） */
  const pendingImpact = ref<PendingImpact | null>(null)
  /** 宿主是否注册了文件回滚执行器：右栏 EditorLayout 注册；无编辑器链路的宿主恒 false */
  const fileRollbackAvailable = ref(false)
  let fileRollbackExecutor: ((entries: DiscardedFileEntry[]) => Promise<boolean>) | null = null

  // ── 历史会话（沉淀全部会话，可切回继续对话） ──
  const historyOpen = ref(false)
  const historyEntries = ref<SessionHistoryEntry[]>([])
  /** 切回历史会话的失败原因（条目已消失/代理已删除）：面板据此给可见反馈，不静默留在原会话 */
  const historyError = ref<string | null>(null)
  function openHistory(): void {
    if (!novelId.value) return
    // 先冲刷防抖尾部：当前会话刚产生的消息可能还在 800ms 窗口里，直接列清单会让
    // 「正在进行的会话」不出现在历史中（看起来像丢了对话）
    flushPersistTranscript()
    historyEntries.value = listSessionHistory(sessionStorageKey())
    historyError.value = null
    historyOpen.value = true
  }
  function closeHistory(): void {
    historyOpen.value = false
    historyError.value = null
  }
  /** 通知主进程销毁指定会话的 dsh 持久产物（历史条目消失后模型上下文不得经 resume 复活）。
   *  失败仅留痕：转录已删，残留产物对用户不可见，下次同键新建会话会被 resume 命中 */
  function discardHistorySessions(ids: readonly string[]): Promise<unknown> {
    if (ids.length === 0) return Promise.resolve({ discarded: [] })
    return window.inkmind.agent.clearSession({ sessionIds: [...ids] })
      .catch((e: unknown) => {
        console.warn('[chat] 历史会话产物销毁失败:', e)
        return { discarded: [] }
      })
  }
  /** 切到指定历史会话继续对话：当前会话先沉淀（防抖尾部冲刷），再以该会话 ID 与代理身份接管实时视图。
   *  dsh 持久会话产物在轮换时未被删除，下一轮 chat 经 persistentSessionId(novelId, 该 sessionId)
   *  resume 续上原模型上下文；代理身份随条目一并恢复（旧代理被删时拒绝切换并提示）。
   *  有在途任务时先中止：切换会清空 activeTaskId/chatState，在途任务的终态事件随即被
   *  isActiveTask 守卫判为孤儿——不中止就切会让 aiMode 的 chat 互斥永久占着旧 taskId，
   *  此后浮窗/批量/工作流全部被「已有任务运行中」拒绝，直到再跑一轮对话正常收口。 */
  async function switchHistorySession(id: string): Promise<boolean> {
    // 命令面在途：/compact 的回执在 await 后无条件写入当前消息流，
    // 此时切会话会把旧会话的回执落进新会话槽（transcript 持久化按 messages 快照写）
    if (commandInFlight.value) {
      discreteMessage?.warning(C().uiMessages.commandInFlightSwitchSession)
      return false
    }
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
    // 与上方 commandInFlight 同款可见提示；切历史是纯本地操作（无主进程 task_running 闸门），
    // 这道复核是唯一防线——用户可等新任务收口或手动中止后再切。
    if (hasActiveChat.value) {
      discreteMessage?.warning(C().uiMessages.switchSessionTaskStarted)
      return false
    }
    // 当前会话沉淀（flush 走旧 sessionId 槽；新会话尚未产生消息时无槽可写，天然 no-op）
    flushPersistTranscript()
    sessionId.value = entry.sessionId
    pendingRestoredAgentId = null
    try { localStorage.setItem(sessionStorageKey(), sessionId.value) } catch { /* ignore */ }
    currentAgent.value = agent
    hydrateMessages(loadSessionMessages(sessionStorageKey(), entry.sessionId) ?? [])
    transcriptDirty = false
    pendingQueue.value = []
    activeTaskId.value = null
    chatState.value = 'idle'
    contextUsage.value = null
    clearChatSlotTracking()
    sessionModelId.value = null
    sessionThinkingLevel.value = null
    // 切历史换的是会话上下文：上一会话的接线段不得带到新会话首轮
    pendingHandoff.value = null
    refreshModelPreview()
    streamBuffers.clear()
    skillsForAgent.value = []
    void skillsLoader.load(agent.agentId)
    closeHistory()
    historyEntries.value = listSessionHistory(sessionStorageKey())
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

  // 动作

  /** 斜杠命令（/compact）转录插入消息流：命令原文入 user 气泡（命令芯片指令输入），
   *  命令面输出入 assistant 气泡（GenericCommandCard 命令结果披露行）。
   *  不进主进程对话历史，命令面输出独立于任务上下文。 */
  function appendCommandTranscript(commandText: string, output: string) {
    const now = new Date().toISOString()
    const matched = /^\/(\S+)/.exec(commandText.trim())
    const name = matched?.[1] ?? ''
    messages.value.push({
      id: crypto.randomUUID(),
      role: 'user',
      content: commandText,
      timestamp: now,
      streamState: 'done',
      ...(name ? { commandInput: { name } } : {}),
    })
    messages.value.push({
      id: crypto.randomUUID(),
      role: 'assistant',
      content: output,
      timestamp: now,
      streamState: 'done',
      ...(name ? { commandResult: { name, ok: true } } : {}),
    })
  }

  /** 输入框预填请求（跨组件闭环入口，如档案「AI 修复」）：seq 递增区分同文本重复请求；
   *  消费方两处——EditorLayout watch 展开右侧面板、ChatInput watch 填入草稿并聚焦，
   *  消费后由 ChatInput 置回 null（单次消费语义，不残留幽灵草稿） */
  const prefillRequest = ref<{ text: string; seq: number } | null>(null)
  let prefillSeq = 0
  function requestPrefill(text: string) {
    prefillSeq += 1
    prefillRequest.value = { text, seq: prefillSeq }
  }
  function clearPrefill() {
    prefillRequest.value = null
  }

  async function loadAgents() {
    agentsError.value = null
    let rosterReady = false
    try {
      const result = await window.inkmind.agent.list() as { agents?: AgentMeta[] }
      // Array.isArray 守卫：IPC 异常结构（非数组/缺键）直接 TypeError 会被 catch 吞成
      // 误导性的「加载代理列表失败」文案，守卫后按空列表降级并留痕原始结构
      if (Array.isArray(result?.agents)) {
        agents.value = result.agents
        rosterReady = true
      } else {
        // 与上方守卫注释的承诺对齐：降级为空列表时留痕原始结构，便于排查 IPC 契约漂移
        console.warn('[chat] agent.list 返回异常结构:', result)
        agents.value = []
      }
      // 当前选中代理已不在注册表（他窗删除自定义代理后广播重载）：回落默认，防选择器悬挂陈旧身份
      if (currentAgent.value && !agents.value.some(agent => agent.agentId === currentAgent.value?.agentId)) {
        currentAgent.value = null
      }
      if (rosterReady && pendingRestoredAgentId) {
        const restored = agents.value.find(agent => agent.agentId === pendingRestoredAgentId)
        if (restored) {
          currentAgent.value = restored
        } else {
          // 代理已删除/不可用：旧 dsh 会话绝不能换代理继续 resume
          await recoverUnavailableRestoredAgent()
          currentAgent.value = defaultAgent()
        }
        pendingRestoredAgentId = null
      }
      if (!currentAgent.value) {
        // 右侧面板默认使用通用代理（全部权限与技能）
        currentAgent.value = defaultAgent()
      }
    } catch (e) {
      const message = describeThrown(e)
      agentsError.value = `加载代理列表失败：${message}`
      discreteMessage?.error(agentsError.value)
      console.error('加载代理列表失败:', e)
    }
    if (currentAgent.value) void skillsLoader.load(currentAgent.value.agentId)
    refreshModelPreview()
  }


  /** 跨窗口配置变更（skillBindings）后的重载入口：重载当前代理的技能列表。
   *  skillsLoader.load 自带世代守卫与数组兜底，重复调用幂等；无当前代理时为 no-op */
  async function reloadSkills(): Promise<void> {
    const agentId = currentAgent.value?.agentId
    if (!agentId) return
    await skillsLoader.load(agentId)
  }

  /** 刷新会话前模型预览（单一实现见 utils/model-preview，floatingAssistant 共用） */
  function refreshModelPreview(): void {
    modelPreviewHolder.refresh()
  }

  /** 发送消息；返回是否受理：守卫早退与 sending 窗口期本地中止均为 false（调用方应保留用户输入，
   *  后者另撤销本次 user 气泡）；已受理为 true——含会话轮换、请求失败与追问排队
   *  （失败已推送带 retryContext 的可重试错误消息，输入清空后由重试按钮兜底；
   *   排队已推送 user 气泡与排队态 assistant 占位，模型在当前轮收尾后消费）。
   *  注意与悬浮助手 dispatch 的契约不同：dispatch 对会话轮换/请求失败返回 false（调用方保留输入），
   *  但失败路径同样推送带 retryContext 的可重试错误消息 */
  async function sendMessage(text: string, options: Pick<AgentChatRequest, 'actionType' | 'sourcePath' | 'selectedText' | 'selectionRange' | 'modelId' | 'thinkingLevel'> = {}, retryContext?: ChatRetryContext, skipUserMessage = false, delivery: PendingDelivery = 'steer', internal = false): Promise<boolean> {
    const agentId = retryContext?.agentId || currentAgent.value?.agentId
    if (!agentId) return false
    if (isRotating()) {
      discreteWarnThrottled('chat-rotating', C().uiMessages.aiMutexBusy)
      return false
    }
    // 消息操作（回退/编辑/重新生成/文件回滚）与发送互斥：操作会截断消息与文件，
    // 期间插入的新消息会被随后的截断路径删掉，而任务已受理——气泡消失、模型照跑。
    // internal = 动作自身的重发（编辑/重新生成），它正需要在这段临界区里执行。
    if (actionInFlight.value && !internal) {
      discreteWarnThrottled('message-action-busy', C().uiMessages.messageActionBusy)
      return false
    }
    // 同模式重入守卫：aiMode.activate 对 chat→chat 放行，并发双击（如快速提示按钮）会覆盖
    // 首个任务的 taskId 登记，其 DONE 事件因不匹配而永不释放互斥（setTask 拒绝后 clear 也失配）。
    // 输入框在流式期间不再禁用（ChatInput.vue），Enter/点击入口可达此处：给出可见提示而非静默无响应
    if (commandInFlight.value) {
      // 节流去重：输入框流式期间不禁用，快速连按 Enter 会连续触发本守卫，同款提示刷屏无信息量
      discreteWarnThrottled('chat-busy', C().uiMessages.aiMutexBusy)
      return false
    }
    // 无当前任务时仍走 aiMode 互斥（与工作流/批量共享）；有当前任务时由主进程判定能否排队
    // （chat-busy 提示已由入队成功路径取代，运行中发送不再是无反馈的空操作）
    const freshChatSlot = !aiMode.isBusy
    if (!hasActiveChat.value && !aiMode.activate('chat')) {
      discreteWarnThrottled('aimode-busy', C().uiMessages.aiMutexBusy)
      return false
    }
    // 新占用槽位时清理上一轮遗留的待送达归属（槽位此前已释放的陈旧条目不得影响本次占用）
    if (freshChatSlot) chatSlotPendingIds.clear()
    const requestSessionId = retryContext?.sessionId || sessionId.value
    const requestScope = retryContext?.fileScope || fileScope.value.map(file => ({ ...file }))
    const contextPaths = [...new Set(requestScope.map(file => file.path))]
    const requestOptions = retryContext?.options || options
    // 运行中投递（插话/排队）由当前宿主轮消费：主进程不接受随投递携带的模型覆盖
    // （会以 pendingNeedsIdle 拒绝整条消息）。本轮的会话临时模型继续作用于下一个新轮，
    // 故只在「本次将启动新任务」时携带模型与档位。
    const startsNewTurn = !hasActiveChat.value
    // 斜杠技能：/技能名 [参数]——手势原样进入用户消息，官方 dsh-tool-skill 的手势监听器
    // 据此把技能正文以 <skill_content> 注入当轮（产品侧不另建注入通道）；
    // 未命中可用技能时给可见提示后仍按普通文本发送（用户可能确实在写以 / 开头的正文）
    const slash = parseSlashSkill(text, skillsForAgent.value)
    if (slash.unmatched) discreteWarnThrottled('slash-skill-unmatched', C().uiMessages.slashSkillUnmatched)
    const effectiveText = slash.text
    // 重试契约：retryContext 固化归一后的正文，重试不再依赖可变的 skillsForAgent 二次解析
    // （技能列表加载失败时重试仍带原样的手势）。
    // 临时模型同款固化：重试/重新生成沿用本轮模型（忠实原轮），新发送才取当前会话覆盖——
    // 同一会话 A 模型聊完切 B 继续时，旧轮重试不跟随切换
    const retrying = retryContext !== undefined
    // 重试/重新生成严格沿用原轮固化的模型与档位（原轮未设置即不注入），不得回落到当前会话的新覆盖
    const effectiveModelId = retrying
      ? retryContext.options?.modelId
      : options.modelId ?? (startsNewTurn ? sessionModelId.value ?? undefined : undefined)
    const effectiveThinkingLevel = retrying
      ? retryContext.options?.thinkingLevel
      : sessionThinkingLevel.value ?? undefined
    const context: ChatRetryContext = {
      text: effectiveText,
      agentId,
      sessionId: requestSessionId,
      fileScope: requestScope,
      options: {
        ...requestOptions,
        ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
        ...(effectiveThinkingLevel ? { thinkingLevel: effectiveThinkingLevel } : {}),
      },
    }
    debugLog(`[chat:store] sendMessage agentId=${agentId} text="${text.slice(0, 50)}" actionType=${requestOptions.actionType ?? 'none'}${effectiveModelId ? ` model=${effectiveModelId}` : ''}`)
    const sendGeneration = sendAbortGeneration
    // 只有真正启动新任务时才进入 sending 窗口：运行中排队不改动宿主轮的流式态
    if (!hasActiveChat.value) chatState.value = 'sending'

    // 重试（retryMessage）经 skipUserMessage 进入：配对 user 气泡仍在列表中，重发不再重复推送
    let pushedUserMessageId: string | null = null
    if (!skipUserMessage) {
      pushedUserMessageId = crypto.randomUUID()
      messages.value.push({
        id: pushedUserMessageId,
        role: 'user',
        content: text,
        timestamp: new Date().toISOString(),
        streamState: 'done',
        ...(requestOptions.sourcePath ? { sourcePath: requestOptions.sourcePath } : {}),
        // 插话消息可能被撤回/改为排队：随气泡保留重试上下文，改道后仍可重发。
        // 判据用「发送前是否已有活跃任务」（startsNewTurn 在置 sending 前捕获）：
        // 新轮用户消息不会进入待插入台账，带 retryContext 只会让转录无谓膨胀
        ...(delivery === 'steer' && !startsNewTurn ? { retryContext: context } : {}),
      })
    }
    // 本地中止丢弃分支须先撤销刚推入的 user 气泡并返回 false：调用方保留输入，
    // 气泡残留会让同一段文字既在历史又在输入框
    const retractUserMessage = (): void => {
      if (pushedUserMessageId === null) return
      const at = messages.value.findIndex(item => item.id === pushedUserMessageId)
      if (at >= 0) messages.value.splice(at, 1)
    }
    
    try {
      // 文件范围授权：当前票据一次性消费；本次发送失败时下一次发送会按当前文件范围重新签发。
      const selectionId = contextPaths.length > 0
        ? contextSelectionId.value ?? (await window.inkmind.workspace.prepareContextSelection({ paths: contextPaths })).selectionId
        : undefined
      contextSelectionId.value = undefined
      // 跨代理上下文接力块：切代理后仅下一轮携带（一次性，取用即清）。
      // handoff 由切换代理时从消息列表压成，须脱离响应式代理（clonePlain）再跨 IPC——
      // 否则它的不可枚举脏属性会让 ipcRenderer 的结构化克隆整笔失败（渲染层报「对象无法克隆」）
      const handoff = pendingHandoff.value
      pendingHandoff.value = null
      const request = {
        agentId,
        text: effectiveText,
        sessionId: requestSessionId,
        delivery,
        ...(selectionId ? { selectionId } : {}),
        ...requestOptions,
        ...(handoff ? { handoff: clonePlain(handoff) } : {}),
        ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
        ...(effectiveThinkingLevel ? { thinkingLevel: effectiveThinkingLevel } : {})
      }
      let raw: unknown
      try {
        raw = await window.inkmind.agent.chat(request)
      } catch (error) {
        // IPC 未成功受理：接力块放回待用位，失败后重试/下一次发送仍能带上；
        // 期间若 switchAgent 已生成新接力块则不覆盖
        if (handoff && pendingHandoff.value === null) pendingHandoff.value = handoff
        throw error
      }
      const response = raw as AgentTurnResponse
      // 会话已轮换或 sending 窗口期已被本地中止：响应一律不进入对话，且各自定向中止已受理任务
      if (requestSessionId !== sessionId.value) {
        // 会话已被轮换（switchAgent/newSession/切历史）：消息列表整体清空；返回 false 提示调用方保留输入，
        // 不清理 aiMode（轮换路径已清且新发送可能已占用槽位）
        await window.inkmind.agent.abort({ taskId: response.taskId }).catch(() => undefined)
        return false
      }
      if (sendGeneration !== sendAbortGeneration) {
        // sending 窗口期已被本地中止：本次发送不算受理——撤销本次 user 气泡（调用方保留输入），
        // 并定向中止已受理任务、释放互斥（槽位由 abortChat 同步清理，不得在此清理可能已归新发送的槽位）
        await window.inkmind.agent.abort({ taskId: response.taskId }).catch(() => undefined)
        retractUserMessage()
        // 本地中止 = 本次发送未被受理：接力块放回待用位，下一次发送仍能带上；
        // 期间若 switchAgent 已生成新接力块则不覆盖（与全局助手同分支同口径）
        if (handoff && pendingHandoff.value === null) pendingHandoff.value = handoff
        return false
      }

      if (response.pending) {
        // 待送达：宿主轮仍在流式，本地状态不动（chatState/activeTaskId 归宿主轮）。
        // 插话留在消息流内标记「待插入」（送达即清徽标）；排队不进消息流，改入排队区汇总条
        // activeTaskId 已被清空 = 宿主轮在本次 IPC 往返期间已收口，此时不得回填 streaming
        // （无活动任务却停在 streaming 会让输入区永久显示中止钮）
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
            text,
            createdAt: new Date().toISOString(),
            delivery: response.pending,
            retryContext: context,
          })
          schedulePersistTranscript()
        }
        // activeTaskId 已被清空 = 宿主轮在本次 IPC 往返期间已收口：既不得回填 streaming，
        // 也不得停在 sending（无本地活动任务却有全量中止钮，会连主进程在途任务一起杀）——
        // 回落 idle，待送达条目由送达/取消推送驱动后续状态
        if (startsNewTurn) chatSlotPendingIds.add(response.taskId)
        chatState.value = activeTaskId.value !== null ? 'streaming' : 'idle'
        return true
      }

      activeTaskId.value = response.taskId
      aiMode.setTask(response.taskId, 'chat')
      chatState.value = 'streaming'
      // 用户气泡回填任务归属：（回退 / 编辑重发 / 在新对话中分支）按它定位该消息之前的日志序号
      if (pushedUserMessageId !== null) {
        const pushed = messages.value.find(item => item.id === pushedUserMessageId)
        if (pushed) pushed.forkTargetId = response.taskId
      }
      
      const assistantMsg: ChatMessage = {
        id: crypto.randomUUID(),
        role: 'assistant',
        content: '',
        timestamp: new Date().toISOString(),
        taskId: response.taskId,
        streamState: 'streaming',
        retryContext: context
      }
      messages.value.push(assistantMsg)
      flushPendingEvents(response.taskId)
    } catch (e) {
      if (requestSessionId !== sessionId.value) {
        // 会话已轮换：IPC 失败的错误气泡不得进入已轮换会话。返回 false 让调用方保留输入
        return false
      }
      if (sendGeneration !== sendAbortGeneration) {
        // sending 窗口期已被本地中止（abortChat 递增世代）：错误气泡不得覆盖 aborted 终态。
        // 中止路径已定向释放互斥，此处无 taskId 可定向，再清只会误伤新任务：撤销气泡后丢弃响应
        retractUserMessage()
        return false
      }
      // 宿主轮仍在流式时，本次发送只是排队未成：宿主轮的 DONE 负责收口整体状态，
      // 此处只推失败气泡（用户看得见这条消息没发出去），不把 chatState 翻成 error
      if (activeTaskId.value === null) chatState.value = 'error'
      const message = describeThrown(e)
      messages.value.push({
        id: crypto.randomUUID(),
        role: 'assistant',
        content: failureMessage(message),
        timestamp: new Date().toISOString(),
        streamState: 'error',
        failureReason: failureMessage(message),
        retryContext: context
      })
      // 能到达此处的路径（chat IPC 拒绝、排队被拒、一致性分支在 setTask 前失败）均未执行过 setTask，
      // 无 taskId 可定向：按模式清理（与陈旧响应分支同口径），activeTaskId 恒为 null 不可作定向依据。
      // 宿主轮仍在跑时不得 clear('chat')——那会释放别的任务持有的互斥
      if (activeTaskId.value === null) aiMode.clear('chat')
      console.error('发送消息失败:', e)
    }
    return true
  }


  /** 按任务定位助手消息：取最后一条——steer 插话按生效点把一轮对话拆成多条同 taskId 的
   *  分段消息（完成段 + 在制续段），流式事件与终态帧只归属在制的最后一条 */
  function findAssistantMessageByTaskId(taskId: string) {
    for (let i = messages.value.length - 1; i >= 0; i--) {
      const message = messages.value[i]
      if (message.role === 'assistant' && message.taskId === taskId) return message
    }
    return undefined
  }

  /** 流式热路径诊断日志（sendMessage 等编排路径）；逐 delta/事件的留痕在 stream-host 内同口径 DEV 门控 */
  function debugLog(message: string) {
    if (import.meta.env.DEV) console.log(message)
  }

  /** 流式编排（查找消息 → 终态守卫 → 早到缓冲 → 归约 → 任务终态迁移）与 floatingAssistant
   *  共用 stream-host 单一实现，此处只注入右侧面板的差异：消息在扁平列表中按 taskId 查找、
   *  错误文案经 failureMessage 分类前缀、活动任务终态迁移 chatState 并按 'chat' 模式释放互斥。
   *  markStreamingDone/markStreamingError 返回是否真正定格了一条在制消息——EditorLayout 据此
   *  决定是否弹系统通知（批量/打字机任务无 chat 消息、迟到 DONE/ERROR 命中终态守卫均返回
   *  false，消除双重/幽灵通知） */
  const streamHost = createStreamHost(streamBuffers, {
    findMessage: taskId => findAssistantMessageByTaskId(taskId),
    findSubSessionMessage: subTaskId => findMessageWithSubSession(messages.value, subTaskId),
    // 保留句柄上的后台续行轮（异步子代理结算通知等）没有本地发起的用户气泡：
    // 首个早到事件即建承载消息（正文/思考/工具/子会话全部落在这一条上）；其余前缀沿用早到缓冲
    ensureStreamingMessage: taskId => {
      if (!taskId.startsWith(C().paths.backgroundTurnTaskPrefix)) return
      if (findAssistantMessageByTaskId(taskId)) return
      messages.value.push({
        id: crypto.randomUUID(),
        role: 'assistant',
        content: '',
        timestamp: new Date().toISOString(),
        taskId,
        streamState: 'streaming',
      })
      schedulePersistTranscript()
    },
    decorateError: failureMessage,
    isActiveTask: taskId => taskId === activeTaskId.value,
    onTaskSettled: (taskId, next) => {
      chatState.value = next
      activeTaskId.value = null
      aiMode.clear('chat', taskId)
      schedulePersistTranscript()
    },
    onMutated: () => schedulePersistTranscript(),
    logLabel: 'chat:store',
  })

  function appendDelta(delta: string, taskId: string) {
    streamHost.appendDelta(taskId, delta)
  }
  function appendReasoning(payload: ReasoningPayload) {
    streamHost.appendReasoning(payload)
  }
  function appendToolEvent(payload: ToolEventPayload) {
    streamHost.appendToolEvent(payload)
  }
  /** 子会话编排事件 → 折叠进对应消息的子会话卡片 */
  function appendSubSessionEvent(payload: SubSessionEventPayload) {
    streamHost.appendSubSessionEvent(payload)
  }
  /**
   * 上下文压缩检查点 → 消息流留痕（官方 dsh-compaction 的 compaction/summary 投影）。
   * 归属判据取会话键：压缩发生在轮次 pre-step，早于本轮任务在渲染层登记；
   * 每条压缩事件一条空正文卡片条目；压缩发生在本轮模型请求之前，卡片必须排在在制回复之前
   *（否则压缩后的正文会被写到卡片上方，视觉上像「压缩完就停了」）。
   */
  function appendCompaction(payload: CompactionPayload) {
    if (payload.sessionId !== sessionId.value) return
    insertCompactionMessage(messages.value, {
      compactionId: payload.compactionId,
      shadowedCount: payload.shadowedCount,
      shadowedTokens: payload.shadowedTokens,
      provider: payload.provider,
      model: payload.model,
    })
  }
  function markStreamingDone(taskId: string, finishReason: 'stop' | 'aborted' = 'stop', truncated = false): boolean {
    const settled = streamHost.markStreamingDone(taskId, finishReason, truncated)
    // steer 分段的空续段不留痕：模型对插话只字未回即收尾时删除空续段，
    // 失败/中止语义归任务整体（无分段的单消息空产出失败照旧）
    dropEmptySegment(messages.value, taskId)
    return settled
  }
  function markStreamingError(error: string, taskId: string): boolean {
    // 外层签名保持 (error, taskId)（宿主 EditorLayout 接线不改）；stream-host 内部已统一 taskId 开头
    return streamHost.markStreamingError(taskId, error)
  }

  async function abortChat() {
    if (!activeTaskId.value) {
      // sending 窗口期（IPC 受理前）：主进程 abort 不带 taskId 即中止该小说全部活动任务，
      // 直接全量中止而非只弹提示——能力已存在，停止按钮在受理前也应真正取消在途请求
      if (chatState.value === 'sending') {
        // 批量生成运行中：不带 taskId 的全量中止会连批量任务一起杀掉（误杀），
        // 拦截并引导用户先经批量面板中止批量任务
        if (useWritingStore().isBatchRunning) {
          discreteMessage?.warning(C().uiMessages.batchRunningAbort)
          return
        }
        // 世代递增先于 IPC：sendMessage 在响应返回后据此丢弃本次响应并定向中止已受理任务。
        // 中止 IPC 失败不阻断本地终态（任务可能尚未在主进程注册，本地 aborted 语义仍成立）
        sendAbortGeneration++
        // 本地终态与槽位同步释放（不等 IPC 往返），迟到的旧响应不会误清新发送的互斥
        chatState.value = 'aborted'
        aiMode.clear('chat')
        try {
          await window.inkmind.agent.abort({})
        } catch (e) {
          console.warn('[chat] sending 期全量中止失败:', e)
        }
      }
      return
    }
    const currentTaskId = activeTaskId.value
    // 本地终态先行（与 globalAssistant/floatingAssistant 同口径）：点击即收口（终态守卫丢弃其后
    // 到达的流式事件），不等主进程中止 IPC 往返——先 await 会让「点了停止仍持续输出」持续整个 IPC 时延。
    // chatState 停于 aborted：activeTaskId 已清空，后续迟到事件经 markStreamingDone 的 activeTaskId 匹配守卫幂等忽略
    markStreamingDone(currentTaskId, 'aborted')
    try {
      await window.inkmind.agent.abort({ taskId: currentTaskId })
    } catch (e) {
      // 本地已终态不回滚：主进程中止失败留痕，其在途任务经关窗 dispose/互斥超时收尾
      console.warn('[chat] 主进程中止失败（本地已终态）:', e)
    }
  }

  async function newSession() {
    // 轮换会话即换对话现场：挂起的文件影响面板随旧会话失效（防御清空）
    cancelPendingImpact()
    if (commandInFlight.value) {
      discreteMessage?.warning(C().uiMessages.commandInFlightNewSession)
      return
    }
    if (isRotating()) {
      discreteWarnThrottled('chat-rotating', C().uiMessages.aiMutexBusy)
      return
    }
    newSessionInFlight = true
    try {
      // sending 窗口期 activeTaskId 仍为空：按 hasActiveChat 门控，否则在途请求不被中止，
      // 随后的消息清空会把用户气泡静默丢弃
      if (hasActiveChat.value) {
        await abortChat()
      }

      try {
        const result = await window.inkmind.agent.newSession({
          agentId: currentAgent.value?.agentId ?? undefined,
          sessionId: sessionId.value,
        }) as { rotated?: boolean; reason?: string }
        // 后端闸门只回答「能否此刻轮换」（任务在途时拒绝，避免在途轮次的流式事件与新身份争同一份
        // dsh 上下文）；旧会话的持久产物不删除——它沉淀为历史条目，切回即 resume 原上下文
        if (result.rotated === false) {
          discreteMessage?.warning(result.reason === 'task_running' ? C().uiMessages.newSessionBusy : C().uiMessages.newSessionRotateFailed)
          return
        }
      } catch (e) {
        console.warn('会话轮换闸门失败，已完成本地新建会话:', e)
      }
      // 后端确认可轮换后才轮换会话标识并清空本地消息：
      // 提前轮换会使在途任务的迟到响应绕过会话守卫，且轮换失败后历史键与主进程断裂
      rotateSessionId()
      closeHistory()
      messages.value = []
      pendingQueue.value = []
      // 新会话是空上下文：上一会话的接线段不得泄漏到新会话首轮
      pendingHandoff.value = null
      fileScope.value = []
      contextSelectionId.value = undefined
      activeTaskId.value = null
      chatState.value = 'idle'
      contextUsage.value = null
      // 会话轮换即新上下文：临时模型覆盖随旧会话失效（换模型续聊只在同一会话内成立）
      sessionModelId.value = null
      sessionThinkingLevel.value = null
      refreshModelPreview()
      streamBuffers.clear()
      // 只清本宿主自己的 chat 槽位：workflow/batch/assistant 的互斥属于别人正在跑的任务，
      // 按无参 clear() 会把运行中的工作流互斥一起释放，随后对话/批量可重复占用同一执行面
      aiMode.clear('chat')
    } finally {
      newSessionInFlight = false
    }
  }

  async function switchAgent(agentId: string) {
    if (commandInFlight.value) {
      discreteMessage?.warning(C().uiMessages.commandInFlightSwitchAgent)
      return
    }
    // 新会话轮换在途不允许插队；并发连切代理允许并以后发世代胜出（陈旧响应由 generation 丢弃）
    if (newSessionInFlight) {
      discreteWarnThrottled('chat-rotating', C().uiMessages.aiMutexBusy)
      return
    }
    rotationInFlight += 1
    const generation = ++switchGeneration
    skillsLoader.invalidate()
    try {
      // 先中止当前流式任务（sending 窗口期 activeTaskId 为空，门控须看 hasActiveChat）
      if (hasActiveChat.value) await abortChat()

      try {
        const result = await window.inkmind.agent.switch({ agentId, sessionId: sessionId.value }) as AgentSwitchResponse
        if (generation !== switchGeneration) return
        if (result.switched) {
          const agent = agents.value.find(a => a.agentId === agentId)
          // fromAgentId 必须是切换前的身份（交接块的「上一身份」），先取旧值再覆盖
          const fromAgentId = currentAgent.value?.agentId ?? ''
          if (agent) currentAgent.value = agent
          // 切换身份后历史条目归属需随当前身份更新：标记转录脏供下一次落盘/打开历史时刷新
          schedulePersistTranscript()
          // 跨代理上下文接力：会话标识不轮换、消息流不清空。主进程据 handoff 把上一身份的
          // 可见对话压成文字块注入新身份首轮（原始对话含旧工具调用块，直接 resume 到新工具面
          // 会让 anthropic-messages 以 400 拒绝）。旧覆盖绑定（模型/思考档）随会话延续。
          const transcript = renderTranscriptHandoff(messages.value)
          pendingHandoff.value = transcript === '' ? null : { fromAgentId, text: transcript }
          // 被中止的在途任务留下的运行态必须清：会话虽延续，taskId 已死（新身份下它的
          // 终态事件会被会话守卫判为孤儿，留着会让 aiMode 互斥长期占位）
          activeTaskId.value = null
          chatState.value = 'idle'
          contextUsage.value = null
          // 新代理的生效绑定不同：会话前模型预览必须重解（否则用量条与档位回显仍是旧代理的取值）
          refreshModelPreview()
          closeHistory()
          // fileScope 有意不清空：附件跨代理保留（TC-04-SC2-010 钉住「切换后保留文件范围」），随下一次发送携带
          void skillsLoader.load(agentId)
        } else {
          if (result.reason === 'task_running') {
            discreteMessage?.warning(C().uiMessages.switchAgentBusy)
          } else {
            // invalid_agent/mode_unavailable 及未知拒绝原因兜底：静默会让用户点切换无任何反馈
            discreteMessage?.error(C().uiMessages.switchAgentFailed)
          }
        }
      } catch (e) {
        // 过期的切换请求失败不再提示：更新的切换可能已成功，弹出「切换代理失败」会误导用户
        if (generation !== switchGeneration) return
        discreteMessage?.error(`切换代理失败：${describeThrown(e)}`)
        console.error('切换代理失败:', e)
      }
    } finally {
      rotationInFlight -= 1
    }
  }

  function setContextSelectionId(selectionId: string | undefined): void {
    contextSelectionId.value = selectionId
  }

  function addFileScope(items: FileScopeItem[]) {
    const existing = new Set(fileScope.value.map(f => f.path))
    contextSelectionId.value = undefined
    for (const item of items) {
      // AGENTS.md 由 harness 固定注入，不允许作为用户附件重复携带
      if (item.path === C().paths.workspaceInstructionsFile) continue
      if (!existing.has(item.path)) {
        fileScope.value.push(item)
        // 同步入集：同一批次内的重复 path 也被拦截（与跨批次去重语义一致）
        existing.add(item.path)
      }
    }
  }

  function removeFileScope(path: string) {
    fileScope.value = fileScope.value.filter(f => f.path !== path)
    contextSelectionId.value = undefined
  }

  /** 全量替换上下文文件集合（授权失败回滚用：快照恢复必须与授权票据同拍还原） */
  function replaceFileScope(items: FileScopeItem[], selectionId: string | undefined): void {
    fileScope.value = items.map(item => ({ ...item }))
    contextSelectionId.value = selectionId
  }

  function setContextUsage(payload: ContextUsagePayload) {
    // 归属守卫（floatingAssistant/globalAssistant 同口径）：上一任务收口后、IPC 在途的
    // 迟到用量事件会把读数整体替换为旧任务的 provider/model/tokens，新任务首个用量事件
    // 到达前展示陈旧读数（占用率与模型名错位）
    if (payload.taskId !== activeTaskId.value) return
    contextUsage.value = mergeContextUsage(contextUsage.value, payload)
  }

  function retryMessage(message: ChatMessage) {
    // 重试按钮仅在 error 终态或 aborted（带 retryContext）消息上渲染（ChatMessage.vue 错误提示行与「本轮已中止」提示行），两态均已清空 activeTaskId 并离开 sending/streaming，按钮可点时 hasActiveChat 恒假；重入拦截由下方守卫兜底。
    // 守卫语义：重试会改动既有历史（复用 retryContext 重发），运行中排队会让旧答案在中止后
    // 无法恢复，故只在空闲期放行（重试按钮本身的可见性已保证这一点）
    if (!message.retryContext) return
    // 重试上下文绑定发起时的会话键：分支/切历史后旧消息仍留在视图里，凭旧键重发会投给
    // 已轮换的会话（主进程按旧会话受理），响应回到本端被会话守卫中止，用户只看到一次
    // 无结果的闪烁；明确拒绝并保留原消息，让用户在当前会话重新发起。
    if (message.retryContext.sessionId !== sessionId.value) {
      discreteMessage?.warning(C().uiMessages.sessionRotatedRetry)
      return
    }
    if (hasActiveChat.value || commandInFlight.value) {
      discreteWarnThrottled('chat-busy', C().uiMessages.aiMutexBusy)
      return
    }
    // 与全局助手同一语义：先移除被重试的错误/中止气泡（否则新旧同文气泡与错误气泡会同屏），
    // 再以 skipUserMessage 重发——配对的 user 气泡仍在列表中，不得重复推送。
    // 未受理（守卫拒绝，未推入任何新消息）时原位恢复；失败路径已推入带同款 retryContext 的错误消息则不恢复
    const index = messages.value.findIndex(item => item.id === message.id)
    if (index >= 0) messages.value.splice(index, 1)
    const sessionAtRetry = sessionId.value
    void sendMessage(message.retryContext.text, message.retryContext.options, message.retryContext, index >= 0)
      .then(accepted => {
        // 会话在重试在途期间轮换（newSession/切历史）时不得把旧气泡恢复进新会话
        if (!accepted && index >= 0 && sessionId.value === sessionAtRetry && !messages.value.some(item => item.id === message.id)) {
          messages.value.splice(Math.min(index, messages.value.length), 0, message)
        }
      })
  }

  // ── 待送达消息（插话/排队）管理 ──

  // ── 消息操作（回退 / 编辑 / 重新生成 / 分支 + 文件影响面板；官方 session fork 语义的宿主封装）──

  /** 设置文件回滚执行器（宿主挂载期注册、卸载置 null）：置值同步 fileRollbackAvailable，
   *  无编辑器链路的宿主从不注册（面板据此降级为「仅丢弃对话」） */
  function setFileRollbackExecutor(executor: ((entries: DiscardedFileEntry[]) => Promise<boolean>) | null): void {
    fileRollbackExecutor = executor
    fileRollbackAvailable.value = executor !== null
  }

  /** 取消挂起的文件影响面板：不执行任何动作（编辑场景由宿主保持内联编辑面） */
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
      await window.inkmind.agent.forkSession({
        targetId,
        sessionId: sessionId.value,
        ...(targetSessionId ? { targetSessionId } : {}),
      })
      return true
    } catch (error) {
      console.warn('[chat] fork 失败:', describeThrown(error))
      discreteMessage?.error(describeThrown(error))
      return false
    }
  }

  /** 就地回退的视图收口：截断到 prefixLength（后续历史消失）+ 清等待态 */
  function settleAfterRewind(prefixLength: number): void {
    messages.value = messages.value.slice(0, prefixLength)
    pendingQueue.value = []
    // 回退即废弃当前轮的收尾态：在途任务已随 fork 清退，残留的活动任务/用量会让输入区
    // 一直挂着中止钮与回退前的上下文占用
    activeTaskId.value = null
    chatState.value = 'idle'
    contextUsage.value = null
    clearChatSlotTracking()
    if (messages.value.length === 0) {
      // 回退到空对话：转录槽与历史索引一并撤下。saveSessionRecord 对空列表是 no-op，
      // 旧转录留在槽里会让刷新后把已回退掉的对话复活，而主进程上下文已切到新种子
      removeSessionRecord(sessionStorageKey(), sessionId.value)
    } else {
      persistTranscriptNow()
    }
  }

  /** 就地丢弃族共用实现：fork 到该消息之前 → 截断 → 以内联文本重发。
   *  发送未受理（互斥守卫/发送窗口期本地中止）时恢复被截掉的原对话，文本不静默丢失。 */
  async function runForkAndResend(message: ChatMessage, text: string): Promise<boolean> {
    const index = messages.value.findIndex(m => m.id === message.id)
    const targetId = message.forkTargetId
    if (index === -1 || !targetId) return false
    const sessionAtFork = sessionId.value
    if (!await invokeFork(targetId)) return false
    // fork 在途期间用户切换了会话/新建会话：不得截断或改写当前会话
    if (sessionId.value !== sessionAtFork) return false
    // 新文本取代原消息：先截到目标之前，再由 sendMessage 推入新文本与助手占位
    const tail = messages.value.slice(index)
    settleAfterRewind(index)
    const sessionAtResend = sessionId.value
    const accepted = await sendMessage(text, message.sourcePath ? { sourcePath: message.sourcePath } : {}, undefined, false, 'steer', true)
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
   *  源会话与文件完全保留。主进程把前缀种子登记到新会话键，本端把前缀转录写进新槽。 */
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
    // 分支是换会话键：会话级一次性状态（接线段/临时模型/档位/流缓冲）必须随旧会话失效，
    // 与 newSession / switchHistorySession 同口径——否则上一身份的交接块会泄漏到分支首轮。
    pendingHandoff.value = null
    sessionModelId.value = null
    sessionThinkingLevel.value = null
    refreshModelPreview()
    streamBuffers.clear()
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

  /** 文件影响面板确认：面板立即关闭 → 按选择回滚文件（独立结算，失败不阻断对话动作）→ 执行对话动作 */
  async function resolvePendingImpact(rollback: boolean): Promise<void> {
    const pending = pendingImpact.value
    pendingImpact.value = null
    if (!pending) return
    actionInFlight.value = true
    try {
      let keepFiles = !rollback
      if (rollback) {
        if (!fileRollbackExecutor) {
          // 无执行器（列表窗）：无法安全回滚，降级为保留文件并留痕
          console.warn('[chat] 未注册文件回滚执行器，按保留文件处理')
          keepFiles = true
        } else {
          try {
            const ok = await fileRollbackExecutor(pending.plan.entries)
            // 部分失败由执行器逐项结算并 toast：此处只留痕，对话动作照常执行
            if (!ok) console.warn('[chat] 文件回滚部分失败，继续执行对话动作')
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

  /** 缺省重试上下文（迟到送达/条目缺凭据时的兜底）：与 sendMessage 的构造同源，保证改道后可重发 */
  function fallbackRetryContext(text: string): ChatRetryContext {
    return {
      text,
      agentId: fallbackAgentId(),
      sessionId: sessionId.value,
      fileScope: fileScope.value.map(file => ({ ...file })),
      options: {
        ...(sessionModelId.value ? { modelId: sessionModelId.value } : {}),
        ...(sessionThinkingLevel.value ? { thinkingLevel: sessionThinkingLevel.value } : {}),
      },
    }
  }

  /** 排队区条目按 id 摘取（送达/撤回/提升共用；不存在返回 undefined） */
  function takeQueueItem(pendingId: string): PendingQueueItem | undefined {
    const index = pendingQueue.value.findIndex(item => item.id === pendingId)
    if (index < 0) return undefined
    return pendingQueue.value.splice(index, 1)[0]
  }

  /** 待送达消息送达（主进程推送）：插话清「待插入」徽标并按生效点穿插进消息流；排队物化
   *  user+assistant 气泡（asTurn）。本地条目缺失（重载后迟到送达）时按推送文本兜底物化，
   *  消息不静默丢失 */
  function onPendingDelivered(payload: PendingDeliveredPayload): void {
    // 归属会话过滤（载荷的 sessionId 即主进程 historyKey）：切走后的旧会话投递
    // 不得落进新会话视图，否则旧消息会挂到新会话的活动任务上
    if (payload.sessionId !== sessionId.value) return
    forgetChatSlotPending(payload.pendingId)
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
      schedulePersistTranscript()
      // 空闲受理窗的插话送达后已无待送达归属：回收本地持槽，避免 aiMode 永久占用 chat 互斥
      releaseChatSlotIfDrained()
      return
    }
    const taskId = payload.taskId ?? payload.pendingId
    // 换轮前的宿主任务 id（供互斥先释放再登记）；asTurn 分支到达时 activeTaskId 仍是宿主轮
    const previousTaskId = activeTaskId.value
    if (!pendingMessage) {
      messages.value.push({
        id: crypto.randomUUID(),
        role: 'user',
        content: payload.text,
        timestamp: new Date().toISOString(),
        streamState: 'done',
        // 送达物化的用户气泡同样带回退锚点（台账 id）：右键回退可定位这条消息的日志序号
        forkTargetId: payload.pendingId,
        ...(queued?.retryContext.options?.sourcePath ? { sourcePath: queued.retryContext.options.sourcePath } : {}),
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
    // 同模式换轮必须「先释放再登记」：宿主轮仍持互斥时 setTask 会因 taskId 不匹配被拒，
    // 互斥将泄漏给已收口的旧任务（其它模式再也占不进来）；宿主轮已正常收口时 clear 按
    // 定向 taskId 比对为 no-op，activate 重新占用同模式槽位并登记新轮
    if (previousTaskId !== null) aiMode.clear('chat', previousTaskId)
    aiMode.activate('chat', taskId)
    chatState.value = 'streaming'
    flushPendingEvents(taskId)
    schedulePersistTranscript()
  }

  /** 待送达消息被主进程移除：按归因决定气泡去留——
   *  user = 用户主动撤回（消息永不投递，气泡一并移除，与本地 cancel 分支同一形态且幂等）；
   *  purged/undeliverable = 会话轮换/历史销毁/无法续跑（转录与气泡要留，只清徽标或排队条目） */
  function onPendingCancelled(payload: PendingCancelledPayload): void {
    // 归属会话过滤（与 onPendingDelivered 同口径）：旧会话的取消推送不得触碰新会话本地状态
    if (payload.sessionId !== sessionId.value) return
    forgetChatSlotPending(payload.pendingId)
    takeQueueItem(payload.pendingId)
    const index = messages.value.findIndex(item => item.pending?.id === payload.pendingId)
    if (index >= 0) {
      if (payload.cause === 'user') messages.value.splice(index, 1)
      else delete messages.value[index].pending
    }
    // 陈旧互斥槽定向回收：本地空闲发送占用的 chat 槽（taskId 尚未登记）对应的待送达条目
    // 全部移除后才回收；若其后已有新发送占用槽位，旧条目取消不得误清（归属集合判空）。
    releaseChatSlotIfDrained()
    schedulePersistTranscript()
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
      response = await window.inkmind.agent.updatePending({ pendingId, action }) as AgentPendingUpdateResponse
    } catch (e) {
      discreteMessage?.error(`待送达消息操作失败：${describeThrown(e)}`)
      return false
    }
    if (!response.ok) {
      discreteMessage?.warning(response.reason ?? C().uiMessages.pendingAlreadyDelivered)
      return false
    }
    if (action === 'cancel') {
      // 移除可能已由 AGENT_PENDING_CANCELLED 推送先行完成（主进程在 invoke 返回前推送）：
      // 两路都做「有则摘、无则过」，受理成功即给回执，不依赖本地是否还剩可摘条目
      forgetChatSlotPending(pendingId)
      takeQueueItem(pendingId)
      const index = messages.value.findIndex(item => item.pending?.id === pendingId)
      if (index >= 0) messages.value.splice(index, 1)
      releaseChatSlotIfDrained()
      discreteMessage?.success(C().uiMessages.pendingCancelled)
      schedulePersistTranscript()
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
      schedulePersistTranscript()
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
    } else {
      // 本地队列已被送达事件摘走（竞态）：主进程回执 ok 但本端没有可提升项，按「已送达」告知而不是静默
      discreteMessage?.warning(C().uiMessages.pendingAlreadyDelivered)
    }
    schedulePersistTranscript()
    return true
  }

  function flushPendingEvents(taskId: string) {
    streamHost.flushPendingEvents(taskId)
  }

  return {
    messages,
    novelId,
    sessionId,
    chatState,
    currentAgent,
    currentAgentId,
    activeTaskId,
    fileScope,
    contextSelectionId,
    agents,
    agentsError,
    skillsForAgent,
    pendingQueue,
    pendingActionsInFlight,
    onPendingDelivered,
    onPendingCancelled,
    updatePending,
    // raw contextUsage：仅测试消费（UI 一律走 displayedContextUsage），保留导出供 spec 断言任务用量本体
    contextUsage,
    displayedContextUsage,
    sessionModelId,
    sessionThinkingLevel,
    sessionThinkingModel,
    effectiveModelRef,
    displayedThinkingLevel,
    sessionModelOptions,
    sessionModelsLoading,
    loadSessionModels,
    setSessionModelId,
    setSessionThinkingLevel,
    hasActiveChat,
    hasActiveCommand,
    beginCommand,
    endCommand,
    historyOpen,
    historyEntries,
    historyError,
    loadAgents,
    sendMessage,
    appendDelta,
    appendReasoning,
    appendToolEvent,
    appendSubSessionEvent,
    appendCompaction,
    markStreamingDone,
    markStreamingError,
    abortChat,
    setNovelId,
    newSession,
    switchAgent,
    openHistory,
    closeHistory,
    switchHistorySession,
    removeHistorySession,
    clearHistoryAll,
    flushPersistTranscript,
    markTranscriptDirty,
    addFileScope,
    setContextSelectionId,
    replaceFileScope,
    appendCommandTranscript,
    prefillRequest,
    requestPrefill,
    clearPrefill,
    removeFileScope,
    setContextUsage,
    retryMessage,
    // 消息操作（宿主唯一出口：动作/面板/回滚执行器；就地丢弃族内部实现不对外导出）
    requestUserAction,
    resolvePendingImpact,
    cancelPendingImpact,
    pendingImpact,
    fileRollbackAvailable,
    setFileRollbackExecutor,
    actionBlocked,
    actionInFlight,
    planDiscardedFiles,
    reloadSkills,
    refreshModelPreview
  }
})
