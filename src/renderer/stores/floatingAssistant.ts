// 浮窗写作助手（悬浮于编辑区中央的迷你对话框）
// 与右侧 AI 面板的本质区别：
// - 绑定：永远跟随当前打开/选中的文件，代理由目录映射自动解析，用户不可手动切换；
// - 右侧面板：代理自由切换、跨文件全流程（含通用代理的提示词编排），不绑定当前文件。
import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import type { ChatMessage, ChatRetryContext, ChatState, EditorSelection, FileChangeSummary, SupportedActionType } from '@shared/types'
import type { AgentId, ContextUsagePayload, DonePayload, ReasoningPayload, SubSessionEventPayload, TextDeltaPayload, ToolEventPayload } from '@shared/types/agent'
import { agentLabels } from '@shared/types/agent'
import type { SkillManifest } from '@shared/types/skills'
import {
  createStreamEventBuffers,
  failureMessage,
  mergeContextUsage,
  parseSlashSkill,
} from '../utils/message-stream'
import { createStreamHost, findMessageWithSubSession } from '../utils/stream-host'
import { createAgentSkillsLoader } from '../utils/agent-skills'
import { useAiModeStore } from './aiMode'
import { useWritingStore } from './writing'
import { discreteMessage, discreteWarnThrottled } from '../composables/discrete'
import { C } from '@shared/app-config'
import { describeThrown } from '../utils/errors'
import { createModelPreview } from '../utils/model-preview'
import { THINKING_AUTO, normalizeThinkingPreference } from '@shared/model-thinking'
import { createSessionModelLoader } from '../utils/session-model-loader'

interface FloatingBinding {
  agentId: AgentId
  label: string
  /** 命中的目录映射前缀；null 表示未命中任何映射（兜底为通用代理，见 fallbackBinding） */
  matchedPrefix: string | null
  /** true 表示按目录映射自动锁定；false 表示目录未映射时的兜底 */
  locked: boolean
}

// 悬浮助手会话 ID 前缀单一来源 C().paths.floatingSessionPrefix（与主进程 session-manager 隔离判定同源，
// 消除双端字面量漂移破坏「浮窗历史仅由 clearSession 清理」契约的风险）

export const useFloatingAssistantStore = defineStore('floatingAssistant', () => {
  const aiMode = useAiModeStore()
  const projectKind = ref<'novel' | 'screenplay'>('novel')
  function setProjectKind(kind: 'novel' | 'screenplay'): void {
    projectKind.value = kind
  }
  /** 目录未映射或映射解析失败时的兜底绑定：当前作品领域的通用代理、不锁定 */
  function fallbackBinding(): FloatingBinding {
    const agentId = projectKind.value === 'screenplay' ? C().agents.screenplayGeneralId : C().agents.novelGeneralId
    return { agentId, label: agentLabels()[agentId], matchedPrefix: null, locked: false }
  }

  const open = ref(false)
  const boundPath = ref<string | null>(null)
  const boundAgent = ref<FloatingBinding | null>(null)
  const selection = ref<EditorSelection | null>(null)
  const chatState = ref<ChatState>('idle')
  const activeTaskId = ref<string | null>(null)
  /** 当前运行中任务所属文件：运行态（中止/用量/流式态）按归属文件展示，切标签不错位。
   *  sending 窗口期（IPC 受理前 activeTaskId 尚为 null）即登记，ownsRunningTask 据此提前为真 */
  const runningTaskPath = ref<string | null>(null)
  /** 每次使用都是新会话（悬浮窗不考虑历史记录）：对话与会话键只在本次打开期间存活，
   *  打开时由 beginUse() 清空；null 原型承载，病态文件名不会命中原型成员 */
  const conversations = ref<Record<string, ChatMessage[]>>(Object.create(null) as Record<string, ChatMessage[]>)
  const sessionIds = ref<Record<string, string>>(Object.create(null) as Record<string, string>)

  /** 会话转录变更计数（内部诊断/单测观测：悬浮窗不持久化转录，生产无重绘消费者）。
   *  保留它是因为「迟到事件是否路由到了正确会话」只能经此观测（appendDelta 对终态消息按设计丢弃）。 */
  const transcriptRevision = ref(0)
  /** 使用轮次令牌：每次 beginUse/resetUseState 递增；组件据此清空未发送的输入草稿 */
  const useGeneration = ref(0)
  const taskPathIndex = new Map<string, string>()

  function pathForTask(taskId: string): string | null {
    const cached = taskPathIndex.get(taskId)
    if (cached && conversations.value[cached]?.some(message => message.taskId === taskId)) return cached
    for (const [path, list] of Object.entries(conversations.value)) {
      if (list.some(message => message.taskId === taskId)) {
        taskPathIndex.set(taskId, path)
        return path
      }
    }
    taskPathIndex.delete(taskId)
    return null
  }

  /** 转录变更计数：仅诊断/单测观测用，生产无消费者（悬浮窗不持久化转录） */
  function markTranscriptDirty(): void {
    transcriptRevision.value += 1
  }

  /**
   * 清空一轮使用的全部痕迹：对话、会话键、临时模型与档位覆盖、任务态、用量读数，
   * 旧 dsh 会话产物一并清除（clearSession 为 fire-and-forget，失败只留痕不阻塞）。
   *
   * 「上一轮不得残留到新一轮」的落点：对话记录、用量读数、运行标记、停止按钮、
   * 临时模型与档位覆盖一并归零——新一轮从干净状态开始。
   */
  function resetUseState(): void {
    useGeneration.value += 1
    const previous = Object.values(sessionIds.value)
    conversations.value = Object.create(null) as Record<string, ChatMessage[]>
    sessionIds.value = Object.create(null) as Record<string, string>
    sessionModelIds.value = Object.create(null) as Record<string, string | null>
    sessionThinkingLevels.value = Object.create(null) as Record<string, string | null>
    taskPathIndex.clear()
    lastFoundTask = null
    contextUsage.value = null
    selection.value = null
    // 任务态归零：上一轮的运行标记/停止按钮/流式缓冲不得带进新一轮
    chatState.value = 'idle'
    activeTaskId.value = null
    runningTaskPath.value = null
    floatingTasks.clear()
    streamBuffers.clear()
    aiMode.clear('assistant')
    for (const sessionId of previous) {
      void window.inkmind.agent.clearSession({ sessionId }).catch((error: unknown) => {
        console.warn('[floatingAssistant] 旧会话产物清理失败（留痕）:', error)
      })
    }
  }

  /**
   * 开始一次新的悬浮窗使用（打开悬浮窗时调用）：清空上一轮对话、会话键与状态展示。
   * 悬浮窗不考虑历史记录——每次使用都是新会话，不提供历史浏览与恢复。
   *
   * 有在途任务时不清空：当前使用尚未结束（关闭浮窗不中止任务，重开只为查看进度与中止），
   * 此时清空会让在途流式落进空会话——用户既看不到进度、也停不掉任务。
   */
  function beginUse(): void {
    if (hasActiveTask.value) return
    resetUseState()
  }

  /** 打开悬浮窗：开始一次新的使用（清空上一轮对话与状态展示；有在途任务时不清空，只恢复视图） */
  function openDock(): void {
    // 当前选区属于「本轮要做的事」：清空上一轮状态时保留它，否则打开浮窗后
    // 编辑器里明明选着一段正文，浮窗却不显示选区卡片、发送时也不带选中文本
    const currentSelection = selection.value
    beginUse()
    if (currentSelection && !selection.value) selection.value = currentSelection
    open.value = true
  }

  /** 关闭悬浮窗：只隐藏视图，不中止在途任务（重开可继续查看进度与中止） */
  function closeDock(): void {
    open.value = false
  }

  /** 切换悬浮窗显隐：关闭→打开（开始新的一次使用）/ 打开→关闭 */
  function toggleDock(): void {
    if (open.value) closeDock()
    else openDock()
  }

  function ensureSessionForPath(path: string): string {
    const current = sessionIds.value[path]
    if (current) return current
    const fresh = `${C().paths.floatingSessionPrefix}${path}:${crypto.randomUUID()}`
    sessionIds.value[path] = fresh
    return fresh
  }

  /** 清除某路径的 dsh 会话产物（清空对话/删除文件路径共用）；失败留痕并返回 false */
  async function clearSessionForPath(path: string): Promise<boolean> {
    const sessionId = sessionIds.value[path]
    if (!sessionId) return true
    try {
      const response = await window.inkmind.agent.clearSession({ sessionId })
      return response?.discarded?.includes(sessionId) === true
    } catch (error) {
      console.warn('[floatingAssistant] 会话清理失败（留痕）:', error)
      return false
    }
  }

  const streamBuffers = createStreamEventBuffers()
  /** 按绑定文件的临时模型覆盖（'provider:model' 完整引用；缺省走生效绑定逻辑）。
   *  与 sessionIds 同口径按 path 键控：newSession/dropConversation 同步清理对应条目 */
  const sessionModelIds = ref<Record<string, string | null>>(Object.create(null))
  /** 按路径分槽的本会话临时思考档位（口径同 chat store：不落盘，切走即随路径保留） */
  const sessionThinkingLevels = ref<Record<string, string | null>>(Object.create(null))
  /** 当前绑定文件的临时覆盖（无绑定时为 null） */
  const sessionModelId = computed(() => (boundPath.value ? sessionModelIds.value[boundPath.value] ?? null : null))
  /** 会话模型下拉选项 + 能力明细（懒加载；失败留空不阻塞对话） */
  const {
    options: sessionModelOptions,
    entries: sessionModelEntries,
    loading: sessionModelsLoading,
    load: loadSessionModels,
  } = createSessionModelLoader('[floatingAssistant]')
  /** 切换当前绑定文件的临时模型（null = 回到默认）：预览即刻跟随；
   *  非活动期同步清空上轮任务用量（读数归属旧模型，残留会误导下轮归属） */
  function setSessionModelId(modelId: string | null): void {
    const path = boundPath.value
    if (!path) return
    if ((modelId ?? null) === (sessionModelIds.value[path] ?? null)) return
    sessionModelIds.value[path] = modelId ?? null
    if (!hasActiveTask.value) contextUsage.value = null
    refreshModelPreview()
  }
  /** 当前绑定文件的会话临时思考档位（按 path 分槽，与 sessionModelIds 同生命周期）。
   *  档位不改变生效模型，故不触碰上下文用量读数 */
  const sessionThinkingLevel = computed(() => {
    const path = boundPath.value
    return path ? sessionThinkingLevels.value[path] ?? null : null
  })
  /** 设置当前绑定文件的临时档位（'auto' 归一到跟随默认；不落盘） */
  function setSessionThinkingLevel(level: string | null): void {
    const path = boundPath.value
    if (!path) return
    const next = level === null || level === THINKING_AUTO ? null : normalizeThinkingPreference(level)
    if ((next ?? null) === (sessionThinkingLevels.value[path] ?? null)) return
    sessionThinkingLevels.value[path] = next
  }
  /** 悬浮任务 id 集合（isFloatingTask 事件路由判定）。全局单任务互斥（aiMode）保证同一时刻至多一个任务，
   *  集合至多含一个 id——newSession 的全量 clear 等价于「仅清本 path 的任务」（详见该处注释） */
  const floatingTasks = new Set<string>()
  /** 当前悬浮任务的上下文用量（与右侧面板 ContextUsage 同源事件） */
  const contextUsage = ref<ContextUsagePayload | null>(null)
  /** 会话前模型预览（绑定代理/模型配置变更后填充）：任务用量未到达时用量条的数据源，占用恒 0。
   *  实现与 chat store 共用 utils/model-preview 单一来源（世代守卫防快速切标签时迟到响应覆盖），
   *  预览目标恒为当前绑定代理，临时模型覆盖经第二 getter 传入（切换后预览即刻跟随） */
  const modelPreviewHolder = createModelPreview(() => boundAgent.value?.agentId ?? null, () => (boundPath.value ? sessionModelIds.value[boundPath.value] ?? null : null))
  const modelPreview = modelPreviewHolder.modelPreview
  const effectiveThinkingLevel = modelPreviewHolder.effectiveThinkingLevel
  /** 档位选择器展示值：显式选档优先，否则回显主进程解出的生效档位（界面所见即实际发出） */
  const displayedThinkingLevel = computed(() => sessionThinkingLevel.value ?? effectiveThinkingLevel.value)
  /** 用量条展示源：任务用量优先，空闲期回落模型预览（chat store 同款一行派生，语义绑定各自 store 的 contextUsage，不另抽共享） */
  const displayedContextUsage = computed(() => contextUsage.value ?? modelPreview.value)
  /** 下拉框展示用生效引用（预览推导的完整引用；未加载/无绑定/不在选项内时为 null） */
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
  /** 当前绑定代理可用的技能（斜杠提示数据源）；加载器与 chat store 共用单一实现 */
  const skillsForAgent = ref<SkillManifest[]>([])
  const skillsLoader = createAgentSkillsLoader(skillsForAgent, () => boundAgent.value?.agentId)
  /** 解析世代：bindToTab 发起时递增；resolvedGeneration 记录 boundAgent 对应的世代。
   *  两值不等 = resolveByPath IPC 在途，boundAgent/skillsForAgent 仍是上一个文件的旧值，
   *  dispatch 据此拒发（否则会以「新 path + 旧 agentId」发出请求，违背目录映射绑定契约） */
  let bindGeneration = 0
  let resolvedGeneration = 0
  /** sending 窗口期中止世代：abort 在 IPC 受理前递增，dispatch 据此丢弃在途响应，
   *  避免「已中止请求的迟到响应」复活任务或误清其后新发送的互斥（对齐 chat.ts sendAbortGeneration） */
  let sendAbortGeneration = 0
  /** 正在清空会话（clearSession IPC 在途）的路径：阻止新发送/外部任务收编落进即将被清空的旧现场 */
  const resettingPaths = new Set<string>()

  const messages = computed(() => (boundPath.value ? conversations.value[boundPath.value] ?? [] : []))
  const hasActiveTask = computed(() => chatState.value === 'sending' || chatState.value === 'streaming')
  const ownsRunningTask = computed(() => runningTaskPath.value !== null && runningTaskPath.value === boundPath.value)

  function forgetTaskPaths(path: string): void {
    for (const [taskId, taskPath] of taskPathIndex) {
      if (taskPath === path) taskPathIndex.delete(taskId)
    }
  }

  function ensureConversation(path: string): ChatMessage[] {
    if (!conversations.value[path]) conversations.value[path] = []
    return conversations.value[path]
  }

  function pushMessage(path: string, message: ChatMessage) {
    ensureConversation(path).push(message)
    if (message.taskId) taskPathIndex.set(message.taskId, path)
    markTranscriptDirty()
  }

  /** 最近一次 taskId→消息 解析结果：流式事件按任务成簇到达，单槽记忆使每 token 的
   *  消息查找命中直返，未命中才全量扫描（每文件会话数增长后避免逐 token O(全部消息)） */
  let lastFoundTask: { taskId: string; message: ChatMessage } | null = null
  function findAssistantMessage(taskId: string): ChatMessage | undefined {
    if (lastFoundTask?.taskId === taskId) return lastFoundTask.message
    for (const list of Object.values(conversations.value)) {
      const found = list.find(item => item.role === 'assistant' && item.taskId === taskId)
      if (found) {
        lastFoundTask = { taskId, message: found }
        return found
      }
    }
    lastFoundTask = null
    return undefined
  }

  /** 按版本标识去重，追加实际落盘摘要到对应任务消息。 */
  function attachFileChange(taskId: string, change: FileChangeSummary) {
    const msg = findAssistantMessage(taskId)
    if (!msg) return
    const existing = msg.fileChanges ?? []
    const index = existing.findIndex(item => item.versionId === change.versionId)
    if (index !== -1) existing[index] = change
    else existing.push(change)
    msg.fileChanges = existing
    markTranscriptDirty()
  }

  /** 回滚生成新节点，原始文件变更卡继续保留。 */
  function appendRollbackChange(versionId: string, change: FileChangeSummary) {
    for (const [, list] of Object.entries(conversations.value)) {
      for (const item of list) {
        const index = item.fileChanges?.findIndex(fc => fc.versionId === versionId) ?? -1
        if (index !== -1 && item.fileChanges) {
          if (!item.fileChanges.some(fc => fc.versionId === change.versionId)) item.fileChanges.push(change)
          markTranscriptDirty()
          return
        }
      }
    }
  }

  /** 在途绑定解析的取消钩子：新一次 bindToTab 使旧世代失效时立即收口旧 Promise，
   *  避免挂起的 resolveByPath 让旧 Promise 永久悬挂（迟到响应仍按世代守卫丢弃） */
  let activeBindCancel: (() => void) | null = null
  function cancelActiveBind(): void {
    const cancel = activeBindCancel
    activeBindCancel = null
    cancel?.()
  }

  /** 随活动标签页切换绑定；代理由主进程目录映射解析，页面不可指定 */
  async function bindToTab(path: string | null) {
    const samePath = boundPath.value === path
    // 同路径早退例外：上次解析落入兜底态（locked=false，含 resolveByPath 失败）时允许重解析——
    // 目录映射修复/新增后重选同一标签即可生效，无需切走再切回；
    // 重解析不清 selection/contextUsage（同一文件的上下文仍然有效）
    if (samePath && (!path || boundAgent.value?.locked)) return
    cancelActiveBind()
    if (!samePath) {
      selection.value = null
      contextUsage.value = null
      // 经 clear() 而非直接置 null：同步递增世代，使上一文件在途的 effectiveModel 响应过期，
      // 否则迟到响应会把已解绑文件的预览写回 modelPreview（displayedContextUsage 无 boundPath 守卫）
      modelPreviewHolder.clear()
      boundPath.value = path
    }
    const generation = ++bindGeneration
    if (!path) {
      boundAgent.value = null
      modelPreviewHolder.clear()
      resolvedGeneration = generation
      return
    }
    ensureConversation(path)
    ensureSessionForPath(path)
    const cancelled = new Promise<'cancelled'>(resolve => {
      activeBindCancel = () => resolve('cancelled')
    })
    try {
      type BindOutcome =
        | { kind: 'resolved'; value: { agentId: AgentId | null; matchedPrefix: string | null } }
        | { kind: 'rejected'; error: unknown }
        | { kind: 'cancelled' }
      const outcome: BindOutcome = await Promise.race([
        (window.inkmind.agent.resolveByPath({ path }) as Promise<{ agentId: AgentId | null; matchedPrefix: string | null }>).then(
          value => ({ kind: 'resolved' as const, value }),
          error => ({ kind: 'rejected' as const, error }),
        ),
        cancelled.then(() => ({ kind: 'cancelled' as const })),
      ])
      if (generation !== bindGeneration || outcome.kind === 'cancelled') return
      if (outcome.kind === 'resolved') {
        const result = outcome.value
        if (result.agentId) {
          boundAgent.value = { agentId: result.agentId, label: agentLabels()[result.agentId], matchedPrefix: result.matchedPrefix, locked: true }
        } else {
          boundAgent.value = fallbackBinding()
        }
        resolvedGeneration = generation
      } else {
        // 目录映射解析失败：兜底通用代理（locked=false，重选同一标签可重解析）；
        // 留痕便于排查 IPC 异常——静默兜底会让「代理与目录映射不符」无从归因
        console.warn('[floatingAssistant] 目录映射解析失败，已兜底通用代理:', describeThrown(outcome.error))
        boundAgent.value = fallbackBinding()
        resolvedGeneration = generation
      }
    } catch (e) {
      // 仅 resolveByPath 同步抛错会进入此处（异步拒绝在 Promise.race 内归一为 rejected）：
      // 同步调用发生在世代未被后续 bindToTab 失效之前，直接兜底即可
      console.warn('[floatingAssistant] 目录映射解析失败，已兜底通用代理:', describeThrown(e))
      boundAgent.value = fallbackBinding()
      resolvedGeneration = generation
    } finally {
      if (generation === bindGeneration) activeBindCancel = null
    }
    if (boundAgent.value) {
      // 重载前先清空旧代理技能（对齐 chat.ts switchAgent 口径），避免重载窗口内斜杠指令用旧技能集解析
      skillsForAgent.value = []
      void skillsLoader.load(boundAgent.value.agentId)
      refreshModelPreview()
    }
  }

  /** 刷新会话前模型预览（单一实现见 utils/model-preview，chat store 共用）：目标恒为当前绑定代理 */
  function refreshModelPreview(): void {
    modelPreviewHolder.refresh()
  }

  function setSelection(next: EditorSelection | null) {
    selection.value = next
  }

  function isFloatingTask(taskId: string): boolean {
    return floatingTasks.has(taskId)
  }

  /** 发送一条针对当前绑定文件的消息；有选区时自动携带选区与 rewrite 动作。返回是否被受理（未受理时调用方应保留用户输入）。
   *  options.plain=true：不携带选区、不派生 rewrite——空态快捷建议按钮与选区无关，
   *  用户先选中文字再点建议时不得把选区文本误注入固定提示词请求（P9）；显式 actionType 仍然生效
   *  §一-14：rewrite 任务受理后自动清选区，防止后续追问被误判为改写 */
  async function send(text: string, options: { actionType?: SupportedActionType; plain?: boolean } = {}): Promise<boolean> {
    const requestPath = boundPath.value
    const selected = options.plain ? null : selection.value
    const result = await dispatch({
      text,
      actionType: options.actionType ?? (selected ? 'rewrite' as const : undefined),
      selectedText: selected?.text || undefined,
      selectionRange: selected ? { startLine: selected.startLine + 1, endLine: selected.endLine + 1 } : undefined,
    })
    // §一-14：任务受理成功后清除选区，避免后续提问被误判为改写
    if (result === 'accepted' && selected && requestPath === boundPath.value) {
      selection.value = null
    }
    return result === 'accepted'
  }

  /**
   * 新一轮使用的前置校验（与 dispatch 的守卫同口径提前判定）：
   * 路径/代理已绑定、绑定解析已就绪、提示词非空、无在途任务、互斥槽位空闲。
   * 提前判定的意义在于「先清空上一轮再发现发不出去」——那会让上一轮对话白白丢失。
   */
  function canStartNewRun(prompt: string): boolean {
    if (!boundPath.value || !boundAgent.value) return false
    if (resettingPaths.has(boundPath.value)) return false
    if (!prompt.trim()) return false
    // 绑定解析在途（bindToTab 的 resolveByPath 未回）：此刻发出的请求会带「旧代理 + 新文件」失配
    if (resolvedGeneration !== bindGeneration) return false
    if (hasActiveTask.value) return false
    if (aiMode.activeMode && aiMode.activeMode !== 'assistant') return false
    return true
  }

  /**
   * 选区快捷动作（润色 / 扩写 / 缩句 / 重写…）：一次全新的使用。
   *
   * 无论悬浮窗此前是否打开，都按「新一轮」处理——先清空上一轮的对话、会话键与状态展示
   * （上一轮的对话记录与用量/运行状态不得残留到新一轮），再打开悬浮窗、带上选区
   * 提交提示词并开始对话。清空必须发生在发送之前：清空会轮换会话键，
   * 若落在发送之后，在途请求会被判定为「会话已轮换」而被中止、气泡也会被抹掉。
   *
   * 返回是否已受理（未受理时给出可见提示，调用方应保留选区）。
   */
  async function runSelectionAction(prompt: string, selected: EditorSelection): Promise<boolean> {
    if (!canStartNewRun(prompt)) {
      discreteWarnThrottled('floating-quick-action', C().uiMessages.aiMutexBusy)
      return false
    }
    resetUseState()
    selection.value = selected
    open.value = true
    return send(prompt, { actionType: 'rewrite' })
  }

  /** 重试失败消息：按消息携带的重试上下文原样重发（保留选区与动作）。
   *  重试按钮仅在 streamState==='error' 且携带 retryContext 的消息上渲染（ChatMessage.vue），
   *  两态均已离开 sending/streaming，按钮可点时 hasActiveTask 恒假；重入拦截由 dispatch 内层守卫兜底 */
  function retryMessage(message: ChatMessage) {
    const ctx = message.retryContext
    const path = boundPath.value
    // ctx 必在（按钮渲染前提）；防御性早退覆盖极旧消息，会话已轮换时拒绝重发并提示
    if (!ctx || !path || sessionIds.value[path] !== ctx.sessionId) {
      discreteWarnThrottled('floating-session-rotated', C().uiMessages.failureGenericPrefix)
      return
    }
    // 与全局助手/右栏同语义：移除被重试的错误气泡后 skipUserMessage 重发（配对的 user 气泡仍在列表里），
    // 守卫拒绝（rejected，未推入任何新消息）时原位恢复；failed 已推入新错误气泡则不恢复
    const list = ensureConversation(path)
    const index = list.findIndex(item => item.id === message.id)
    if (index >= 0) {
      list.splice(index, 1)
      markTranscriptDirty()
    }
    void dispatch({
      text: ctx.text,
      actionType: ctx.options?.actionType,
      selectedText: ctx.options?.selectedText,
      selectionRange: ctx.options?.selectionRange,
      modelId: ctx.options?.modelId,
      thinkingLevel: ctx.options?.thinkingLevel,
      preserveOptions: true,
    }, index >= 0, ctx.sessionId).then(result => {
      if (result === 'rejected' && index >= 0 && sessionIds.value[path] === ctx.sessionId && !list.some(item => item.id === message.id)) {
        list.splice(Math.min(index, list.length), 0, message)
        markTranscriptDirty()
      }
    })
  }

  /** 统一发送入口：构建请求、推送消息、登记任务。三态返回：
   *  'accepted' = 任务已受理登记；'rejected' = 守卫拒绝/会话轮换/本地中止（未推入任何新消息，
   *  调用方应保留用户输入，重生成路径可原位恢复被删消息）；'failed' = 请求失败——已经
   *  failureMessage（与右侧面板共用的单一来源）分类推送错误消息并 console 留痕，调用方不得再恢复旧消息。
   *  skipUserMessage=true：调用方已保留配对 user 气泡（retryMessage 重发路径），不再重复推送 */
  async function dispatch(request: {
    text: string
    actionType?: SupportedActionType
    selectedText?: string
    selectionRange?: { startLine: number; endLine: number }
    /** 本轮显式模型（重试/重新生成忠实原轮时传入；缺省取当前文件的临时覆盖） */
    modelId?: string
    /** 本轮显式思考档位（重试/重新生成忠实原轮时传入） */
    thinkingLevel?: string
    /** true = 重试/重新生成：原轮固化的模型/档位缺失即不注入，不回落当前会话覆盖 */
    preserveOptions?: boolean
  }, skipUserMessage = false, expectedSessionId?: string): Promise<'accepted' | 'rejected' | 'failed'> {
    const sendGeneration = sendAbortGeneration
    const path = boundPath.value
    const binding = boundAgent.value
    const trimmed = request.text.trim()
    if (!path || !binding || !trimmed) return 'rejected'
    if (resettingPaths.has(path)) {
      discreteWarnThrottled('floating-resetting', C().uiMessages.aiMutexBusy)
      return 'rejected'
    }
    if (expectedSessionId !== undefined && sessionIds.value[path] !== expectedSessionId) return 'rejected'
    // 解析世代守卫：bindToTab 的 resolveByPath 在途时 binding 仍是旧文件解析结果，发送会「新 path + 旧 agentId」失配
    // （主进程按新代理 allowedIds 过滤后静默丢弃技能）→ 不受理，给出可见反馈（对齐互斥拒绝/失败路径，杜绝静默丢消息）
    if (resolvedGeneration !== bindGeneration) {
      discreteWarnThrottled('floating-binding', C().uiMessages.aiMutexBusy)
      return 'rejected'
    }
    if (hasActiveTask.value) return 'rejected'
    if (!aiMode.activate('assistant')) {
      // 与 chat store 同键节流：悬浮窗连按发送时同款互斥提示只弹一次
      discreteWarnThrottled('aimode-busy', C().uiMessages.aiMutexBusy)
      return 'rejected'
    }
    const sessionId = ensureSessionForPath(path)
    chatState.value = 'sending'
    // sending 窗口期即登记任务归属：IPC 受理前 activeTaskId 尚为 null，但本文件已占用互斥，
    // ownsRunningTask 提前为真使 turn-status 覆盖发送等待、重入发送不再误报「其他任务」（失配分支经 newSession、失败分支经 catch 复位）
    runningTaskPath.value = path
    // 斜杠技能：/技能名 [参数]——手势原样进入用户消息，官方 dsh-tool-skill 的手势监听器
    // 据此把技能正文以 <skill_content> 注入当轮（产品侧不另建注入通道）；
    // 未命中可用技能时给可见提示后仍按普通文本发送（浮窗输入区无右侧面板的斜杠补全菜单，
    // 静默发送会让「输入 / 可调用技能」的 placeholder 承诺落空）
    const slash = parseSlashSkill(trimmed, skillsForAgent.value)
    if (slash.unmatched) discreteWarnThrottled('slash-skill-unmatched', C().uiMessages.slashSkillUnmatched)
    const effectiveText = slash.text
    // 本轮生效模型：显式传入（重试/重新生成忠实原轮）优先，否则取当前文件的临时覆盖；
    // preserveOptions 时原轮未设置即不回落到当前会话覆盖；缺省走生效绑定逻辑（主进程 resolveModelReference）
    const effectiveModelId = request.preserveOptions
      ? request.modelId
      : request.modelId ?? sessionModelIds.value[path] ?? undefined
    const effectiveThinkingLevel = request.preserveOptions
      ? request.thinkingLevel
      : request.thinkingLevel ?? sessionThinkingLevels.value[path] ?? undefined
    const retryContext: ChatRetryContext = {
      // 重试契约（对齐 chat.ts sendMessage 的重试契约注释）：固化归一后的正文，
      // 重试不再依赖可变的 skillsForAgent 二次解析。
      // 临时模型同款固化：重试/重新生成沿用本轮模型（忠实原轮），新发送才取当前文件的覆盖
      text: effectiveText,
      agentId: binding.agentId,
      sessionId,
      fileScope: [],
      options: {
        sourcePath: path,
        ...(request.actionType ? { actionType: request.actionType } : {}),
        ...(request.selectedText ? { selectedText: request.selectedText } : {}),
        ...(request.selectionRange ? { selectionRange: request.selectionRange } : {}),
        ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
        // 会话临时档位只在本轮生效（重试上下文一并固化，与临时模型同款口径）
        ...(effectiveThinkingLevel ? { thinkingLevel: effectiveThinkingLevel } : {}),
      },
    }
    let pushedUserMessageId: string | null = null
    if (!skipUserMessage) {
      pushedUserMessageId = crypto.randomUUID()
      pushMessage(path, {
        id: pushedUserMessageId,
        role: 'user',
        content: trimmed,
        timestamp: new Date().toISOString(),
        streamState: 'done',
      })
    }
    // 本地中止丢弃分支须先撤销刚推入的 user 气泡：'rejected' 契约 = 未留下任何痕迹——
    // 否则同一段文字既在气泡里又留在输入框，用户重发即重复气泡+重复请求
    const retractUserMessage = (): void => {
      if (pushedUserMessageId === null) return
      const list = conversations.value[path]
      if (!list) return
      const at = list.findIndex(item => item.id === pushedUserMessageId)
      if (at >= 0) list.splice(at, 1)
    }
    try {
      const raw = await window.inkmind.agent.chat({
        agentId: binding.agentId,
        text: effectiveText,
        sessionId,
        sourcePath: path,
        floating: true,
        selectedText: request.selectedText,
        selectionRange: request.selectionRange,
        ...(request.actionType ? { actionType: request.actionType } : {}),
        ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
        ...(effectiveThinkingLevel ? { thinkingLevel: effectiveThinkingLevel } : {}),
      })
      const response = raw as { taskId: string; pending?: 'steer' | 'queue' | 'after' }
      // 浮窗没有排队面：主进程若把本轮判成运行中入队（关窗重开/会话产物仍在跑），
      // 绝不能把台账 id 当任务 id 登记（之后不会有任何该 id 的流式/终态事件，界面永久卡在 streaming）。
      // 撤回待送达条目并拒绝本次发送，让用户看到明确原因。
      if (response.pending) {
        await window.inkmind.agent.updatePending({ pendingId: response.taskId, action: 'cancel' }).catch(() => undefined)
        aiMode.clear('assistant', response.taskId)
        runningTaskPath.value = null
        chatState.value = 'idle'
        contextUsage.value = null
        retractUserMessage()
        discreteWarnThrottled('floating-no-queue', C().uiMessages.aiMutexBusy)
        return 'rejected'
      }
      if (sessionIds.value[path] !== sessionId) {
        await window.inkmind.agent.abort({ taskId: response.taskId }).catch(() => undefined)
        // 会话已由 newSession/清理路径轮换：槽位由轮换侧统一清理；不得在此按旧 taskId 清理，
        // 否则新发送仍在受理窗口（taskId 为空）时会把新任务的互斥误清
        contextUsage.value = null
        return 'rejected'
      }
      if (sendGeneration !== sendAbortGeneration) {
        await window.inkmind.agent.abort({ taskId: response.taskId }).catch(() => undefined)
        // 本地中止分支已同步清理槽位；此处只撤销本次气泡，不能误伤其后新发送的互斥
        contextUsage.value = null
        retractUserMessage()
        return 'rejected'
      }
      floatingTasks.add(response.taskId)
      activeTaskId.value = response.taskId
      aiMode.setTask(response.taskId)
      chatState.value = 'streaming'
      pushMessage(path, {
        id: crypto.randomUUID(),
        role: 'assistant',
        content: '',
        timestamp: new Date().toISOString(),
        taskId: response.taskId,
        streamState: 'streaming',
        retryContext,
      })
      flushPendingEvents(response.taskId)
      return 'accepted'
    } catch (error) {
      // 与成功路径（会话轮换早退）对称：newSession 在 IPC 窗口内轮换会话后请求恰好失败时，
      // 不在刚清空的会话上重建对话/推入孤儿错误消息，也不覆盖 newSession 置好的 idle 态
      // （当前 UI 守卫下该窗口不可达——清空按钮 sending 期间禁用，属防御对称而非现实 bug）
      if (sessionIds.value[path] !== sessionId) return 'rejected'
      if (sendGeneration !== sendAbortGeneration) {
        // 轮换/中止路径均已各自定向释放互斥（newSession/abort sending 分支），
        // 此处再清只会误伤新任务：撤销气泡后仅丢弃响应不重建对话
        retractUserMessage()
        return 'rejected'
      }
      chatState.value = 'error'
      runningTaskPath.value = null
      // 任务终态清空上下文用量（对齐 markStreamingDone/markStreamingError 口径）：
      // 失败请求的陈旧读数不得残留到下次任务
      contextUsage.value = null
      const message = describeThrown(error)
      // 与右侧面板同源经 failureMessage 分类：超时/配置失败带中文前缀区分，细节保留在冒号后
      const failure = failureMessage(message)
      console.error('[floatingAssistant] 发送消息失败:', error)
      pushMessage(path, {
        id: crypto.randomUUID(),
        role: 'assistant',
        content: failure,
        timestamp: new Date().toISOString(),
        streamState: 'error',
        failureReason: failure,
        retryContext,
      })
      aiMode.clear('assistant')
      return 'failed'
    }
  }

  /** 外部任务即将提交的预期（文章重写）：事件可能早于 IPC 响应到达，分流时按预期收编 */
  let pendingAdoption: { path: string; promptText: string } | null = null

  /**
   * 登记待收编任务预期的路径与提示词（文章重写提交前调用）；提交收尾时必须 cancelExpectedAdoption。
   */
  function expectTaskAdoption(path: string, promptText: string): void {
    pendingAdoption = { path, promptText }
  }

  /** 清除待收编预期（提交失败/收尾） */
  function cancelExpectedAdoption(): void {
    pendingAdoption = null
  }

  /** 事件早于 IPC 响应到达（taskId 尚未登记）时按预期收编为浮窗任务；返回是否命中 */
  function adoptPendingTask(taskId: string): boolean {
    const pending = pendingAdoption
    if (!pending || boundPath.value !== pending.path) return false
    pendingAdoption = null
    return adoptTask(taskId, pending.promptText)
  }

  /**
   * 登记外部发起的任务（如"文章重写"）为悬浮窗任务：
   * 事件路由、流式展示、文件变更卡交互全部复用悬浮窗助手。
   * 返回是否登记成功：无绑定路径/窗口已有活动任务时为 false，
   * 调用方（ArticleRewriteDialog）据此弹可见提示，闭环不再静默拒绝。
   */
  function adoptTask(taskId: string, promptText: string): boolean {
    const path = boundPath.value
    if (!path) return false
    if (resettingPaths.has(path)) {
      console.warn('[floatingAssistant] adoptTask 被拒绝：该文件会话正在清空重建', path, taskId)
      return false
    }
    // 活动任务守卫：浮窗单任务（全局互斥下至多一个在途任务），重入采纳会覆盖
    // activeTaskId/runningTaskPath，让原任务事件失配、互斥被错误释放——拒绝并留痕
    if (hasActiveTask.value) {
      console.warn('[floatingAssistant] adoptTask 被拒绝：窗口已有活动任务', taskId)
      return false
    }
    // 互斥槽位守卫：提交到采纳之间有多段 await，右栏对话/工作流可在此窗口内合法占槽
    // （ArticleRewriteDialog 的预检只覆盖提交前一刻）。异模式槽位按占用拒绝——无参
    // aiMode.clear() 会把在跑任务的互斥一并抹掉（chat store 同纪律：定向 clear('chat')），
    // 主进程任务照常运行而渲染层防线失守，其它入口可再次启动同类任务且终态 clear 永失配
    if (aiMode.activeMode && aiMode.activeMode !== 'assistant') {
      console.warn('[floatingAssistant] adoptTask 被拒绝：窗口互斥槽位已被其它任务占用', aiMode.activeMode, taskId)
      return false
    }
    ensureConversation(path)
    floatingTasks.add(taskId)
    activeTaskId.value = taskId
    runningTaskPath.value = path
    // 文章重写任务由主进程 sessionManager.chat 受理，已持有主进程单任务互斥；
    // 渲染侧槽位必须与真实运行任务一致：只清 assistant 残留槽（受理窗口的陈旧占位），
    // 不触碰他任务槽位，再带 taskId 登记
    aiMode.clear('assistant')
    aiMode.activate('assistant', taskId)
    chatState.value = 'streaming'
    pushMessage(path, {
      id: crypto.randomUUID(),
      role: 'user',
      content: promptText,
      timestamp: new Date().toISOString(),
      streamState: 'done',
    })
    pushMessage(path, {
      id: crypto.randomUUID(),
      role: 'assistant',
      content: '',
      timestamp: new Date().toISOString(),
      taskId,
      streamState: 'streaming',
    })
    flushPendingEvents(taskId)
    return true
  }

  /** 流式编排与 chat store 共用 stream-host 单一实现，此处只注入浮窗的差异：
   *  消息按 taskId 跨每文件会话查找（findAssistantMessage 带单槽记忆）、任务簿记 floatingTasks
   *  每条路径释放、错误文案由调用方预先分类（dispatch/abort 已经 failureMessage，宿主不再装饰）、
   *  活动任务终态额外清空用量与运行归属文件。
   *  markStreamingDone/markStreamingError 返回是否真正定格了一条在制消息——EditorLayout 据此
   *  决定是否弹通知（孤儿/迟到 DONE/ERROR 返回 false，消除幽灵通知） */
  const streamHost = createStreamHost(streamBuffers, {
    findMessage: taskId => findAssistantMessage(taskId),
    findSubSessionMessage: subTaskId => findMessageWithSubSession(messages.value, subTaskId),
    releaseTask: taskId => { floatingTasks.delete(taskId) },
    isActiveTask: taskId => taskId === activeTaskId.value,
    // AGENT_ERROR 走主进程推送、不经过 dispatch 的 catch：文案分类必须在这里做，
    // 否则同一次失败经不同通道会得到「失败：…」与裸错误串两种形态（与 chat 的同名宿主同源）
    decorateError: failureMessage,
    onTaskSettled: (taskId, next) => {
      chatState.value = next
      activeTaskId.value = null
      runningTaskPath.value = null
      // 任务终态清空上下文用量：失效读数不得残留到下次任务
      contextUsage.value = null
      aiMode.clear('assistant', taskId)
    },
    logLabel: 'floatingAssistant',
  })

  function appendDelta(payload: TextDeltaPayload) {
    streamHost.appendDelta(payload.taskId, payload.delta)
    const path = pathForTask(payload.taskId)
    if (path) markTranscriptDirty()
  }

  function appendReasoning(payload: ReasoningPayload) {
    streamHost.appendReasoning(payload)
    const path = pathForTask(payload.taskId)
    if (path) markTranscriptDirty()
  }

  /** 悬浮任务的上下文用量（token 占比）；同一任务的多段事件合并，切换任务/文件时重置 */
  function setContextUsage(payload: ContextUsagePayload | null) {
    if (!payload) {
      if (activeTaskId.value === null) contextUsage.value = null
      return
    }
    if (payload.taskId !== activeTaskId.value) return
    contextUsage.value = mergeContextUsage(contextUsage.value, payload)
  }

  function appendToolEvent(payload: ToolEventPayload) {
    streamHost.appendToolEvent(payload)
    const path = pathForTask(payload.taskId)
    if (path) markTranscriptDirty()
  }

  /** 子会话编排事件 → 折叠进对应消息的子会话卡片 */
  function appendSubSessionEvent(payload: SubSessionEventPayload) {
    streamHost.appendSubSessionEvent(payload)
    const path = pathForTask(payload.taskId)
    if (path) markTranscriptDirty()
  }

  function flushPendingEvents(taskId: string) {
    streamHost.flushPendingEvents(taskId)
  }

  /** 完成一条流式消息；返回是否真正定格了一条在制消息（false = 无归属消息或消息已终态） */
  function markStreamingDone(taskId: string, finishReason: DonePayload['finishReason'] = 'stop', truncated = false): boolean {
    const settled = streamHost.markStreamingDone(taskId, finishReason, truncated)
    const path = pathForTask(taskId)
    if (path) markTranscriptDirty()
    return settled
  }

  /** 定格一条流式消息为错误终态；message 须为已分类文案（调用方经 failureMessage） */
  function markStreamingError(message: string, taskId: string): boolean {
    // 外层签名保持 (message, taskId)（宿主 EditorLayout 接线不改）；stream-host 内部已统一 taskId 开头
    const settled = streamHost.markStreamingError(taskId, message)
    const path = pathForTask(taskId)
    if (path) markTranscriptDirty()
    return settled
  }

  async function abort() {
    if (!activeTaskId.value) {
      // sending 窗口期（IPC 受理前）activeTaskId 尚未登记：若本窗口归属当前文件（ownsRunningTask），
      // 发不带 taskId 的主进程全量中止——全局单任务互斥下在途请求只会是本文件的这一个，
      // 全量中止必命中本任务、不会误伤其他（对齐 chat.ts abortChat 的 sending 分支口径）；
      // 他文件任务在跑时（runningTaskPath ≠ boundPath）全量中止会误伤它，只给反馈不发 IPC
      if (chatState.value === 'sending') {
        // 批量生成运行中：不带 taskId 的全量中止会连批量任务一起杀掉（误杀），
        // 拦截并引导用户先经批量面板中止批量任务（对齐 chat.ts abortChat 口径）
        if (useWritingStore().isBatchRunning) {
          discreteMessage.warning(C().uiMessages.batchRunningAbort)
          return
        }
        if (ownsRunningTask.value) {
          // 世代递增先于 IPC；本地终态与槽位同步释放（不等 IPC 往返），迟到旧响应不会误清新发送的互斥
          sendAbortGeneration++
          chatState.value = 'aborted'
          runningTaskPath.value = null
          // 任务终态清空用量（对齐 markStreamingDone/markStreamingError 口径）
          contextUsage.value = null
          aiMode.clear('assistant')
          try {
            await window.inkmind.agent.abort({})
          } catch (e) {
            // 中止 IPC 失败不阻断本地终态（任务可能尚未在主进程注册，本地 aborted 语义仍成立；
            // 对齐 chat.ts abortChat 口径）：只 warn 会让 chatState 卡 'sending'、互斥不释放
            console.warn('[floatingAssistant] sending 期全量中止失败:', e)
          }
        } else {
          discreteMessage.info(C().uiMessages.aiMutexBusy)
        }
      }
      return
    }
    const taskId = activeTaskId.value
    // 本地终态先行（与 globalAssistant.abortChat 同口径）：点击即收口，不等主进程中止 IPC 往返
    markStreamingDone(taskId, 'aborted')
    try {
      await window.inkmind.agent.abort({ taskId })
    } catch (e) {
      // 本地已终态不回滚：主进程中止失败留痕，其在途任务经关窗 dispose/互斥超时收尾
      console.warn('[floatingAssistant] 主进程中止失败（本地已终态）:', e)
    }
  }

  /** 清空当前绑定文件的对话（本地、上下文轮次与主进程会话历史；该会话名下的历史条目随
   *  clearSession 一并丢弃——会话清空即弃，主进程 discardSession 为真源）。
   *  全局任务态（chatState/activeTaskId/runningTaskPath/互斥/缓冲）仅在「无他文件任务在跑」时重置。
   *  入口按钮 disabled = !boundPath || ownsRunningTask（FloatingAssistant.vue）：本文件任务在跑（含 sending
   *  窗口期）时按钮不可点；他文件任务在跑时按钮可点——此时只清本文件本地数据，
   *  否则会把他文件任务的跟踪态与互斥一并清掉，其后续事件全部失配 */
  async function newSession() {
    const path = boundPath.value
    if (!path || resettingPaths.has(path)) return
    resettingPaths.add(path)
    const taskAtStart = activeTaskId.value
    const hadActiveAtStart = runningTaskPath.value === path && hasActiveTask.value
    try {
      await clearSessionForPath(path)
      // 防御性复核：清会话 IPC 在途期间若有本路径新任务被登记（taskId 变化或原本无任务），
      // 定向中止后再重置跟踪态，不能直接清空 activeTaskId 让其失跟踪；调用前已存在的活动任务
      // 沿用原语义随本次调用收口（入口按钮本就在其活动期禁用）
      const runningNow = runningTaskPath.value === path && hasActiveTask.value
      if (runningNow && (!hadActiveAtStart || activeTaskId.value !== taskAtStart)) {
        const taskId = activeTaskId.value
        await window.inkmind.agent.abort(taskId ? { taskId } : {}).catch(() => undefined)
        chatState.value = 'idle'
        activeTaskId.value = null
        runningTaskPath.value = null
        contextUsage.value = null
        floatingTasks.clear()
        streamBuffers.clear()
        aiMode.clear('assistant')
      }
      delete conversations.value[path]
      forgetTaskPaths(path)
      // 对话已删除：单槽查找缓存同步失效，防止已清空会话的迟到事件命中游离消息对象
      lastFoundTask = null
      const freshSessionId = `${C().paths.floatingSessionPrefix}${path}:${crypto.randomUUID()}`
      sessionIds.value[path] = freshSessionId
      // 会话轮换即新上下文：该文件的临时模型覆盖随旧会话失效
      delete sessionModelIds.value[path]
      delete sessionThinkingLevels.value[path]
      // 他文件任务在跑：仅清本文件对话与会话键，全局任务态/互斥/缓冲/用量/世代一律不动。
      // 发送中止代际必须在这之后推进：sendAbortGeneration 是进程级计数器，若在返回前递增，
      // 他文件仍在 IPC 受理窗口的 dispatch 会被误判为「本地已中止」，把刚受理的任务撤掉。
      if (runningTaskPath.value !== null && runningTaskPath.value !== path) return
      contextUsage.value = null
      sendAbortGeneration += 1
      chatState.value = 'idle'
      activeTaskId.value = null
      runningTaskPath.value = null
      floatingTasks.clear()
      streamBuffers.clear()
      aiMode.clear('assistant')
    } finally {
      resettingPaths.delete(path)
    }
  }

  /** 删除某路径的浮窗会话（文件重命名/删除后由 useContextMenu 调用）：
   *  旧路径条目残留会让内存随已消失的文件无限累积；删除即遗忘该文件的对话与派生会话键，
   *  下次绑定新路径时按 dispatch 口径重新派生 */
  function dropConversation(path: string): void {
    void clearSessionForPath(path)
    delete conversations.value[path]
    forgetTaskPaths(path)
    delete sessionIds.value[path]
    delete sessionModelIds.value[path]
    delete sessionThinkingLevels.value[path]
    lastFoundTask = null
    if (runningTaskPath.value === path) {
      const taskId = activeTaskId.value
      if (taskId) void window.inkmind.agent.abort({ taskId }).catch(() => undefined)
      chatState.value = 'idle'
      activeTaskId.value = null
      runningTaskPath.value = null
      contextUsage.value = null
      floatingTasks.clear()
      streamBuffers.clear()
      aiMode.clear('assistant')
    }
  }

  /** 删除某路径**及其子树**下的全部浮窗会话（目录重命名/删除/移动后由 useContextMenu 调用）：
   *  目录操作若只按精确路径清理，子树内文件路径的会话条目会全部残留（对话/会话键/临时模型覆盖
   *  与主进程持久会话），同名目录重建后再次绑定即命中旧历史——模型吃到用户界面上看不到的旧上下文。
   *  文件路径不受影响：文件不是目录，'a/b.md' 不可能成为其他键的前缀，匹配集恒为自身。
   *  逐键复用 dropConversation：主进程会话清理与在途任务定向中止口径单一来源 */
  function dropConversationsUnder(prefix: string): void {
    const keys = new Set([
      ...Object.keys(conversations.value),
      ...Object.keys(sessionIds.value),
      ...Object.keys(sessionModelIds.value),
    ])
    for (const key of keys) {
      if (key === prefix || key.startsWith(`${prefix}/`)) dropConversation(key)
    }
  }

  /** 重命名/移动文件或目录：把旧路径（含子树）下的浮窗会话与派生会话键迁到新路径，
   *  保留对话历史、模型覆盖与主进程持久会话（会话 ID 本身承载旧路径仅作标识，不必重建）。 */
  function remapConversationsUnder(oldPath: string, newPath: string): void {
    if (oldPath === newPath) return
    const targetOf = (key: string): string =>
      key === oldPath ? newPath : key.startsWith(`${oldPath}/`) ? `${newPath}${key.slice(oldPath.length)}` : key
    const remapRecord = <T>(record: Record<string, T>): void => {
      const moves: Array<[string, string, T]> = []
      for (const key of Object.keys(record)) {
        const target = targetOf(key)
        if (target !== key) moves.push([key, target, record[key] as T])
      }
      for (const [key, target, value] of moves) {
        delete record[key]
        record[target] = value
      }
    }
    remapRecord(conversations.value)
    remapRecord(sessionIds.value)
    remapRecord(sessionModelIds.value)
    remapRecord(sessionThinkingLevels.value)
    for (const [taskId, path] of [...taskPathIndex]) {
      const target = targetOf(path)
      if (target !== path) taskPathIndex.set(taskId, target)
    }
    if (runningTaskPath.value !== null) {
      const target = targetOf(runningTaskPath.value)
      if (target !== runningTaskPath.value) runningTaskPath.value = target
    }
    lastFoundTask = null
    markTranscriptDirty()
  }

  return {
    open,
    projectKind,
    setProjectKind,
    boundPath,
    boundAgent,
    selection,
    chatState,
    activeTaskId,
    skillsForAgent,
    messages,
    hasActiveTask,
    ownsRunningTask,
    // raw contextUsage：仅测试消费（UI 一律走 displayedContextUsage），保留导出供 spec 断言任务用量本体
    contextUsage,
    displayedContextUsage,
    sessionModelId, sessionThinkingLevel, sessionThinkingModel, displayedThinkingLevel,
    effectiveModelRef,
    sessionModelOptions,
    sessionModelsLoading,
    loadSessionModels,
    setSessionModelId, setSessionThinkingLevel,
    bindToTab,
    setSelection,
    isFloatingTask,
    attachFileChange,
    appendRollbackChange,
    send,
    runSelectionAction,
    retryMessage,
    adoptTask,
    expectTaskAdoption,
    cancelExpectedAdoption,
    adoptPendingTask,
    appendDelta,
    appendReasoning,
    setContextUsage,
    appendToolEvent,
    appendSubSessionEvent,
    markStreamingDone,
    markStreamingError,
    abort,
    newSession,
    beginUse,
    openDock,
    closeDock,
    toggleDock,
    refreshModelPreview,
    transcriptRevision,
    useGeneration,
    dropConversation,
    dropConversationsUnder,
    remapConversationsUnder,
  }
})
