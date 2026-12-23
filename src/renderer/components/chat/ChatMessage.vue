<template>
  <div
    class="chat-message"
    :class="[message.role, { 'is-streaming': isStreaming }]"
    :aria-label="message.role === 'user' ? '用户消息' : 'AI 回复'"
    role="article"
  >
    <div class="message-wrapper">
      <template v-if="message.role === 'user'">
        <!-- 斜杠命令输入气泡：/compact 等渲染为命令芯片，其余为普通正文 -->
        <div
          v-if="message.commandInput"
          class="command-input-row"
          role="group"
          :aria-label="commandInputAria"
          data-command-input
        >
          <div class="command-bubble">
            <span class="command-chip" data-ref-chip="command">/{{ message.commandInput.name }}</span><span class="command-args">{{ commandArgs }}</span>
          </div>
        </div>
        <div v-else class="message-bubble user-bubble" :class="{ 'is-editing': editing }" @contextmenu="openContextMenu">
          <!-- 就地编辑：气泡换成编辑面（Enter 重新发送、Shift+Enter 换行、Esc 取消；
               提交后气泡随回退截断下线，失败（如会话忙）停留原处可继续编辑重试） -->
          <template v-if="editing">
            <textarea
              ref="editRef"
              v-model="editText"
              class="edit-textarea"
              data-testid="edit-textarea"
              :placeholder="UA.editPlaceholder"
              rows="2"
              @keydown="handleEditKeydown"
            ></textarea>
            <div class="edit-actions">
              <n-button text size="small" class="edit-cancel" data-testid="edit-cancel-btn" @click="emit('edit-cancel', message)">{{ UA.editCancel }}</n-button>
              <n-button size="small" type="primary" class="edit-send" data-testid="edit-send-btn" :disabled="!editText.trim()" @click="submitEdit">{{ UA.editSend }}</n-button>
            </div>
          </template>
          <template v-else>
            <div class="message-content">{{ message.content }}</div>
            <!-- 悬停操作条（左键快速入口）：复制 / 编辑 / 重新生成 / 回退 / 分支；右键同款动作走消息菜单。
                 复制恒可用；后四枚由消息列表裁决是否出现（userActionsVisible）与是否可点（userActionsEnabled），
                 忙时置灰并以 busyTitle 说明原因 -->
            <div v-if="showUserActions" class="user-actions">
              <n-button text size="small" class="msg-action" :title="UA.copyTitle" @click="copyContent">{{ UA.copy }}</n-button>
              <template v-if="userActionsVisible && forkEnabled">
                <n-button text size="small" class="msg-action" data-testid="edit-msg-btn" :disabled="!userActionsEnabled" :title="userActionsEnabled ? UA.editTitle : (userActionsDisabledTitle || UA.busyTitle)" @click="emit('edit-start', message)">{{ UA.edit }}</n-button>
                <n-button text size="small" class="msg-action" data-testid="regenerate-btn" :disabled="!userActionsEnabled" :title="userActionsEnabled ? UA.regenerateTitle : (userActionsDisabledTitle || UA.busyTitle)" @click="emit('regenerate-from', message)">{{ UA.regenerate }}</n-button>
                <n-button text size="small" class="msg-action" data-testid="rewind-before-btn" :disabled="!userActionsEnabled" :title="userActionsEnabled ? UA.rewindTitle : (userActionsDisabledTitle || UA.busyTitle)" @click="emit('rewind', message)">{{ UA.rewind }}</n-button>
                <n-button text size="small" class="msg-action" data-testid="branch-btn" :disabled="!userActionsEnabled" :title="userActionsEnabled ? UA.branchTitle : (userActionsDisabledTitle || UA.busyTitle)" @click="emit('branch', message)">{{ UA.branch }}</n-button>
              </template>
            </div>
          </template>
        </div>
      </template>
      <template v-else-if="message.role === 'assistant'">
        <div ref="bubbleRef" class="message-bubble ai-bubble" @contextmenu="openContextMenu">
          <!-- 斜杠命令结果（复刻官方 GenericCommandCard）：披露行替代普通助手气泡 -->
          <template v-if="message.commandResult">
            <div class="message-content">
              <CommandResultRow :name="message.commandResult.name" :output="message.content" :ok="message.commandResult.ok" />
            </div>
          </template>
          <template v-else>
          <!-- hover 显示的气泡操作组：助手消息只有复制（复制非思考正文，天然不含思考/工具/文件卡） -->
          <div v-if="message.content" class="bubble-actions">
            <n-button text size="small" class="msg-action" :title="UA.copyTitle" @click="copyContent">{{ UA.copy }}</n-button>
          </div>
          <!-- 对齐 DeepSeek Harness 桌面端 ui-chat：
               - 每步内 思考/工具/子会话 聚为过程组，回复（阶段回复/最终回答）独立于过程组；
               - 运行中显示过程组头（实时活动/类别摘要），组正文默认收起；
               - 整轮正常完成后过程折叠到顶部「已完成 / 已完成，用时 X」控件，所有回复始终可见；
               - 失败/中止保持过程展开（不可折叠）。 -->
          <div ref="flowRef" class="assistant-flow">
            <template v-if="showTurnProcess">
              <span class="visually-hidden" role="status" aria-live="polite" aria-atomic="true">{{ turnProcessAnnouncement }}</span>
              <button
                ref="turnProcessRef"
                type="button"
                class="turn-process"
                :data-open="turnProcessExpanded || undefined"
                :data-turn-process="message.id"
                :data-turn-process-messages="turnStats.messageCount"
                :data-turn-process-tool-calls="turnStats.toolCallCount"
                :data-turn-process-subagents="turnStats.subagentCount"
                :disabled="!canToggleTurnProcess"
                :aria-expanded="hasProcessContent ? turnProcessExpanded : undefined"
                @click="toggleTurnProcess"
              >
                <span class="turn-process-label">{{ turnProcessLabel }}</span>
                <svg
                  v-if="canToggleTurnProcess"
                  class="turn-process-chevron"
                  viewBox="0 0 24 24"
                  width="14"
                  height="14"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="M6 9l6 6 6-6" />
                </svg>
              </button>
            </template>
            <template v-for="row in flowRows" :key="rowKeyOf(row)">
              <ProcessGroup
                v-if="row.kind === 'process'"
                :hidden="hideProcess"
                :group="row.group"
                @enter-sub-session="sub => emit('enter-sub-session', sub)"
              />
              <div v-else class="message-content reply" data-chat-group-part="response">
                <MarkdownSegment :text="row.text" />
              </div>
            </template>
          </div>
          <!-- 外层显隐与内层共用过滤后的 rollbackableFileChanges：主进程对版本仓库管辖外路径
               恒发 versionId:'' 的 AGENT_FILE_CHANGE（写入车道），按未过滤 length 判定会渲染空摘要盒 -->
          <FileChangesCard
            v-if="rollbackableFileChanges.length"
            :changes="rollbackableFileChanges"
            @rollback="(versionId, filePath) => emit('rollback', versionId, filePath)"
            @rollback-batch="items => emit('rollback-batch', items)"
          />
          </template>
        </div>
      </template>
    </div>
    <div v-if="!message.commandInput && !message.commandResult" :class="['message-timestamp', message.role]">
      {{ formatTime(message.timestamp) }}
    </div>
    <div v-if="message.streamState === 'error'" class="error-hint">
      <n-icon color="var(--ink-error)"><AlertTriangle /></n-icon>
      <span>{{ message.failureReason || UA.sendFailedFallback }}</span>
      <n-button v-if="message.retryContext && !readonly" text size="small" class="retry-btn" :disabled="actionsBlocked" :title="actionsBlocked ? UA.busyTitle : undefined" @click="handleRetry">
        重试
      </n-button>
    </div>
    <div v-if="message.truncated && message.streamState !== 'error'" class="truncated-hint" role="status">
      <n-icon color="var(--ink-warning)"><AlertTriangle /></n-icon>
      <span>{{ UA.truncatedHint }}<template v-if="!readonly">{{ UA.truncatedHintResume }}</template>。</span>
    </div>
    <!-- 插话待送达：消息已加入当前对话但尚未被模型消费，可在送达前改为排队或撤回 -->
    <div v-if="message.pending" class="pending-hint" role="status">
      <n-icon color="var(--ink-text-sub)"><Clock /></n-icon>
      <span>{{ pendingHint }}</span>
      <n-button text size="small" class="pending-action" :title="pendingDemoteHint" @click="emit('pending-action', 'demote', message.pending.id)">{{ pendingDemoteLabel }}</n-button>
      <n-button text size="small" class="pending-action" :title="pendingCancelHint" @click="emit('pending-action', 'cancel', message.pending.id)">{{ pendingCancelLabel }}</n-button>
    </div>
    <!-- 用户中止：中性提示（非失败），可重试出口与 error 态同走 retry 事件 -->
    <div v-if="message.aborted && message.streamState !== 'error'" class="aborted-hint" role="status">
      <n-icon color="var(--ink-text-sub)"><PlayerPause /></n-icon>
      <span>{{ UA.turnAborted }}</span>
      <n-button v-if="message.retryContext && !readonly" text size="small" class="retry-btn" :disabled="actionsBlocked" :title="actionsBlocked ? UA.busyTitle : undefined" @click="handleRetry">
        重试
      </n-button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'
import { AlertTriangle, PlayerPause, Clock } from '@vicons/tabler'
import { useMermaid } from '../../composables/useMermaid'
import { useTheme } from '../../composables/useTheme'
import ProcessGroup from './cards/ProcessGroup.vue'
import MarkdownSegment from './MarkdownSegment.vue'
import FileChangesCard from './cards/FileChangesCard.vue'
import CommandResultRow from './cards/CommandResultRow.vue'
import type { ChatMessage, ChatTimelineItem, SubSessionCard } from '@shared/types'
import { timelineItemsOf } from '../../utils/chat-timeline'
import { assistantTurnStats, buildAssistantFlow, type AssistantFlowRow } from '../../utils/chat-process'
import { formatRunDuration } from '../../utils/chat-cards'
import { copyMessageText } from '../../utils/chat-copy'
import { isImeComposing } from '../../utils/ime'
import { C } from '@shared/app-config'

/** 消息操作文案（悬停操作条与右键菜单同源） */
const UA = C().ui.chatMessageActions
const UI = C().uiMessages
const commandInputAria = UI.commandInputAria
/** 指令输入气泡：命令芯片之后保留原文参数（尾部空白裁剪） */
const commandArgs = computed(() => {
  const input = props.message.commandInput
  if (!input) return ''
  const prefix = `/${input.name}`
  const raw = props.message.content.startsWith(prefix) ? props.message.content.slice(prefix.length) : props.message.content
  return raw.replace(/\s+$/, '')
})
interface Props {
  message: ChatMessage
  isStreaming?: boolean
  /** 只读查看（工作流节点对话记录）：隐藏重试入口；截断提示不显示「回复继续」引导（对话框不允许输入） */
  readonly?: boolean
  /** 消息操作总开关（与消息列表的 forkEnabled 同源）：悬浮窗助手为 false（不提供任何消息动作） */
  forkEnabled?: boolean
  /** 就地编辑态（由消息列表持有编辑目标；本组件只渲染编辑面） */
  editing?: boolean
  /** 四枚用户动作是否出现（由消息列表按「可动作的用户消息」裁决；复制不受此项控制） */
  userActionsVisible?: boolean
  /** 四枚用户动作是否可点（可动作且会话不忙；false 时置灰并提示 disabledTitle） */
  userActionsEnabled?: boolean
  /** 置灰原因（忙/无独立锚点）：由列表按消息裁决，避免悬停条与右键菜单给出两种说法 */
  userActionsDisabledTitle?: string
  /** 会话忙（在途生成/命令面/动作执行中）：重试同样置灰——运行中重发会被主进程
   *  归类为插话，错误气泡却已被摘掉，用户既看不到旧答案也拿不到新回复 */
  actionsBlocked?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  isStreaming: false,
  readonly: false,
  forkEnabled: false,
  editing: false,
  userActionsVisible: false,
  userActionsEnabled: false,
  userActionsDisabledTitle: '',
  actionsBlocked: false,
})

const emit = defineEmits<{
  retry: []
  /** 恢复版本：附带文件路径，宿主先保存该文件的脏缓冲再回滚，保证内容不丢失。 */
  rollback: [versionId: string, filePath: string]
  /** 任务级批量恢复：宿主一次确认后顺序复用单文件恢复链，逐文件收集结果 */
  'rollback-batch': [items: { versionId: string; filePath: string }[]]
  'enter-sub-session': [sub: SubSessionCard]
  /** 重新生成：就地丢弃这条提示词之后的对话 + 以原文自动重发（用户消息入口，宿主接 store 的 requestUserAction） */
  'regenerate-from': [message: ChatMessage]
  /** 回退（就地截断）：移除这条用户消息与其后全部内容，提示词回填输入框（宿主接 store 的 requestUserAction） */
  rewind: [message: ChatMessage]
  /** 在新对话中分支：新建一条对话带入此刻之前的上下文，原对话保留（宿主接 store 的 requestUserAction） */
  branch: [message: ChatMessage]
  /** 进入/退出就地编辑（编辑目标由消息列表持有） */
  'edit-start': [message: ChatMessage]
  'edit-cancel': [message: ChatMessage]
  /** 提交编辑：宿主接 store 的 requestUserAction（回退到这条之前 + 以新文本重发） */
  'edit-submit': [message: ChatMessage, text: string]
  /** 右键消息：宿主（消息列表）打开消息操作菜单并做视口钳制 */
  'open-menu': [event: MouseEvent, message: ChatMessage]
  /** 插话待送达管理：改为排队 / 撤回（宿主接 store 的 updatePending） */
  'pending-action': [action: 'demote' | 'cancel', pendingId: string]
}>()
/** 时间线：优先真实执行序；历史/工作流等无时间线消息回退旧布局（单一来源 utils/chat-timeline） */
const timelineItems = computed<ChatTimelineItem[]>(() => timelineItemsOf(props.message))

/** 本轮是否仍在运行（流式或尚未收口）。 */
const streaming = computed(() => props.isStreaming || props.message.streamState === 'streaming')

/** Harness 行模型：过程组（思考/工具/子会话）+ 独立回复（阶段回复/最终回答）。 */
const flowRows = computed<AssistantFlowRow[]>(() => buildAssistantFlow(timelineItems.value, streaming.value))
const hasProcessContent = computed(() => flowRows.value.some(row => row.kind === 'process'))
const turnStats = computed(() => assistantTurnStats(flowRows.value))

/** 整轮控件（Harness TurnProcessNodeView）：仅在整轮收口后出现。
 *  正常完成默认折叠过程；失败/中止保持过程展开且不可折叠。 */
const turnClosed = computed(() => !streaming.value)
const showTurnProcess = computed(() => turnClosed.value)
const turnAlwaysOpen = computed(() => props.message.streamState === 'error' || props.message.aborted === true)
const turnProcessOpen = ref(false)
const turnProcessExpanded = computed(() => turnAlwaysOpen.value || turnProcessOpen.value)
const hideProcess = computed(() => turnClosed.value && !turnProcessExpanded.value)
const canToggleTurnProcess = computed(() => turnClosed.value && hasProcessContent.value && !turnAlwaysOpen.value)

/** 手动/自动收起整轮时重置内部组与推理/工具开合（Harness：关闭整轮重置内部披露状态）。 */
const processEpoch = ref(0)
const flowRef = ref<HTMLElement | null>(null)
const turnProcessRef = ref<HTMLButtonElement | null>(null)
watch(hideProcess, hidden => {
  if (!hidden) return
  processEpoch.value += 1
  // 焦点回收（Harness：关闭整轮把焦点交还过程控件）：
  // 自动收起时焦点可能停在即将隐藏的推理/工具控件上，移到仍可见的整轮控件，避免焦点落入 hidden 子树。
  const active = document.activeElement as HTMLElement | null
  if (active && flowRef.value?.contains(active) && active !== turnProcessRef.value) {
    void nextTick(() => turnProcessRef.value?.focus())
  }
})

function toggleTurnProcess(): void {
  if (!canToggleTurnProcess.value) return
  turnProcessOpen.value = !turnProcessOpen.value
}

/** 过程组 key 带 epoch：整轮收起触发组重挂载，内部展开态复位；DOM 仍保留（hidden）可被查找。 */
function rowKeyOf(row: AssistantFlowRow): string {
  return row.kind === 'process' ? `${row.key}:${processEpoch.value}` : row.key
}

const turnProcessLabel = computed(() => {
  if (props.message.streamState === 'error') return '处理失败'
  if (props.message.aborted) return '已停止'
  const duration = props.message.durationMs
  if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0) {
    return `已完成，用时 ${formatRunDuration(duration)}`
  }
  return '已完成'
})

const turnProcessAnnouncement = computed(() => {
  if (props.message.streamState === 'error') return '处理失败'
  if (props.message.aborted) return '已停止'
  return '已完成'
})

/** 可回滚的文件写入摘要（模板 filter 移入 script）：仅含 versionId 的条目才渲染「恢复此版本」，
 *  computed 缓存避免每次重渲染都新建过滤数组 */
const rollbackableFileChanges = computed(() => (props.message.fileChanges ?? []).filter(change => Boolean(change.versionId)))

// ── 聊天气泡内 mermaid 渲染（对齐 EditorCanvas markdown 预览的接线：防抖 + 主题跟随）──
// renderMarkdown 把 ```mermaid 围栏输出为 .mermaid-diagram 容器（pre 源文本），
// 不渲染则气泡内图表区域恒空白（pre 隐藏样式在气泡侧同样生效）
const bubbleRef = ref<HTMLElement | null>(null)
const { render: renderMermaid } = useMermaid()
const { theme } = useTheme()
let mermaidRenderTimer: number | undefined
// 触发源 = 「是否含 mermaid 围栏 + 文本总长度」：渲染器直接扫 DOM 内 .mermaid-diagram 容器，
// 无需源文本本身；此前每 token join 全部文本段仅为 includes 判定，流式全程 O(n²) 分配
const mermaidTrigger = computed(() => {
  let total = 0
  let hasFence = false
  for (const item of timelineItems.value) {
    if (item.kind !== 'text') continue
    total += item.text.length
    if (!hasFence && item.text.includes('mermaid')) hasFence = true
  }
  return hasFence ? total : -1
})
watch([mermaidTrigger, theme], async () => {
  if (props.message.role !== 'assistant' || mermaidTrigger.value < 0) return
  window.clearTimeout(mermaidRenderTimer)
  mermaidRenderTimer = window.setTimeout(async () => {
    await nextTick()
    if (!bubbleRef.value) return
    await renderMermaid(bubbleRef.value, theme.value === 'dark' ? 'dark' : 'light')
  }, C().editor.mermaidRenderDebounceMs)
}, { immediate: true })
onUnmounted(() => window.clearTimeout(mermaidRenderTimer))

const formatTime = (timestamp: string): string => {
  const date = new Date(timestamp)
  if (Number.isNaN(date.valueOf())) return ''
  return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}

const handleRetry = () => { emit('retry') }

/** 插话待送达提示与管理入口（文案真源 constants.uiMessages） */
const pendingHint = computed(() => C().uiMessages.pendingSteerHint)
const pendingDemoteLabel = computed(() => C().uiMessages.pendingDemote)
const pendingDemoteHint = computed(() => C().uiMessages.pendingDemoteHint)
const pendingCancelLabel = computed(() => C().uiMessages.pendingCancel)
const pendingCancelHint = computed(() => C().uiMessages.pendingCancelHint)

// ── 就地编辑（编辑目标由消息列表持有；进入编辑即回填原文并聚焦尾部）──
const editText = ref('')
const editRef = ref<HTMLTextAreaElement | null>(null)
watch(() => props.editing, editing => {
  if (!editing) return
  editText.value = props.message.content
  void nextTick(() => {
    const el = editRef.value
    if (!el) return
    el.focus()
    const end = el.value.length
    el.setSelectionRange(end, end)
  })
}, { immediate: true })

/** 编辑面键位：Enter 重新发送、Shift+Enter 换行、Esc 取消（元素级焦点表面自行处理并 preventDefault，
 *  仲裁分发器据 defaultPrevented 让位）；IME 组合期放行给输入法 */
function handleEditKeydown(event: KeyboardEvent) {
  if (isImeComposing(event)) return
  if (event.key === 'Escape') {
    event.preventDefault()
    emit('edit-cancel', props.message)
    return
  }
  if (event.key !== 'Enter' || event.shiftKey) return
  event.preventDefault()
  submitEdit()
}

/** 提交编辑：宿主执行「回退到这条之前 + 以新文本重发」。提交后编辑面不主动收起——
 *  成功时这条消息随回退截断下线（组件卸载），失败（如会话忙）停留原处可改可重试 */
function submitEdit() {
  const text = editText.value.trim()
  if (!text) return
  emit('edit-submit', props.message, text)
}

/** 用户消息悬停操作条：有内容即显示「复制」（只读能力恒可用）；编辑/重新生成/回退/分支
 *  另由 userActionsVisible 门控（悬浮窗没有这些动作，但复制不得一并消失） */
const showUserActions = computed(() =>
  !props.readonly && props.message.role === 'user' && Boolean(props.message.content) && !props.message.commandInput)

/** 右键入口：宿主打开消息操作菜单（只读/悬浮窗/编辑态不弹；返回时保留原生菜单） */
function openContextMenu(event: MouseEvent) {
  if (!props.forkEnabled || props.readonly || props.editing || props.message.commandInput || props.message.commandResult) return
  event.preventDefault()
  emit('open-menu', event, props.message)
}

/** 复制消息正文（悬停条与右键菜单共用的单一口径实现） */
function copyContent() {
  void copyMessageText(props.message.content)
}
</script>

<style scoped>
.chat-message { display: flex; flex-direction: column; margin-bottom: var(--ink-sp-3); animation: message-enter var(--ink-duration-base) var(--ink-ease-out); }
@keyframes message-enter { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }
.message-wrapper { display: flex; width: 100%; }
.chat-message.user .message-wrapper { justify-content: flex-end; }
.chat-message.assistant .message-wrapper { justify-content: flex-start; }
/* 气泡宽度跟随对话栏：AI 回复恒占满整栏（flex:1 随面板拖宽持续变宽）、用户消息收缩贴合内容、上限整栏 */
.message-bubble { color: var(--ink-text); font-size: var(--ink-fs-lg); line-height: 1.85; word-break: break-word; }
/* 用户消息：浅底 chip（右侧），只承载输入本身；无描边、无渐变、无阴影 */
.user-bubble { max-width: 100%; padding: var(--ink-sp-2) var(--ink-sp-3); border-radius: var(--ink-radius-lg); border-bottom-right-radius: var(--ink-radius-micro); background: var(--ink-surface-chip); }
/* AI 回复：无气泡——全宽文档流，与用户消息的色块形成节奏，长回复可读性优先 */
.ai-bubble { position: relative; flex: 1 1 auto; min-width: 0; padding: var(--ink-sp-1) 0 var(--ink-sp-2); }
/* 对齐 Harness Flow 间距：过程行默认 4px；回复四周 12px；整轮控件之后 16px。 */
.assistant-flow { display: flex; flex-direction: column; min-width: 0; }
.assistant-flow > * + * { margin-top: 4px; }
.assistant-flow > .reply { margin-top: 12px; }
.assistant-flow > .reply:first-child { margin-top: 0; }
.assistant-flow > .reply + * { margin-top: 12px; }
.assistant-flow > .process-group[hidden] { display: none !important; }
.assistant-flow > .turn-process + .reply,
.assistant-flow > .turn-process + .process-group[hidden] + .reply { margin-top: 16px; }
.assistant-flow > .turn-process + .process-group { margin-top: 16px; }
/* 整轮过程控件（Harness TurnProcessNodeView：33px 高、底部细线、14px 次级文字、展开旋转箭头） */
.turn-process { box-sizing: border-box; display: flex; align-items: center; width: 100%; min-width: 0; height: 33px; padding: 0 0 8px; border: 0; border-bottom: 0.5px solid var(--ink-line-strong); background: none; color: var(--ink-text-sub); font: inherit; font-size: var(--ink-fs-lg); line-height: 24px; text-align: left; cursor: pointer; transition: color 100ms ease; }
.turn-process:disabled { cursor: default; }
.turn-process:not(:disabled):hover { color: var(--ink-text); }
.turn-process:focus-visible { outline: 2px solid var(--ink-accent); outline-offset: -2px; }
.turn-process-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.turn-process-chevron { flex: none; width: 14px; height: 14px; margin-left: 4px; color: inherit; transition: transform 100ms ease; }
.turn-process[data-open] .turn-process-chevron { transform: rotate(180deg); }
@media (prefers-reduced-motion: reduce) { .turn-process, .turn-process-chevron { transition: none; } }
.message-content { white-space: normal; }
/* 用户气泡保留原始换行（Shift+Enter 输入的 \n 需原样呈现）；AI 气泡走 markdown 渲染不受影响 */
.user-bubble .message-content { white-space: pre-wrap; }
.message-content.is-empty { display: none; }
.message-content :deep(p) { margin: 0 0 var(--ink-sp-2); }
.message-content :deep(p:last-child) { margin-bottom: 0; }
.message-content :deep(ul),
.message-content :deep(ol) { margin: var(--ink-sp-2) 0; padding-left: var(--ink-sp-5); }
.message-content :deep(li) { margin: var(--ink-sp-0) 0; }
.message-content :deep(pre) { margin: var(--ink-sp-2) 0; padding: var(--ink-sp-2); overflow-x: auto; border: 1px solid var(--ink-line-strong); border-radius: var(--ink-radius-md); background: var(--ink-surface-code); font: var(--ink-fs-xs)/1.55 var(--ink-font-mono); }
.message-content :deep(code) { padding: var(--ink-sp-0) var(--ink-sp-1); border-radius: var(--ink-radius-xs); background: var(--ink-surface-code); color: var(--ink-accent); font: var(--ink-fs-xs)/1 var(--ink-font-mono); }
.message-content :deep(pre code) { padding: 0; background: transparent; color: inherit; }
/* mermaid 图表容器（对齐 EditorCanvas markdown 预览口径）：源文本 pre 隐藏，渲染产物 svg 自适应气泡宽度 */
.message-content :deep(.mermaid-diagram) { margin: var(--ink-sp-2) 0; padding: var(--ink-sp-2); overflow-x: auto; border-radius: var(--ink-radius-md); background: var(--ink-surface-code); text-align: center; }
/* 只隐藏直接子级源文本 pre；失败降级提示内的回显 pre（.mermaid-error-hint pre）必须保持可见 */
.message-content :deep(.mermaid-diagram > pre) { display: none; margin: 0; padding: 0; border: none; background: transparent; }
.message-content :deep(.mermaid-diagram svg) { max-width: 100%; height: auto; }
/* 表格（与 EditorCanvas markdown 预览同口径）：单元格边框 + 斑马纹；.md-table-wrap 为横向滚动宿主。
   表格按内容自然宽度铺开、单元格不折行（列多/散文列长时行高恒定），宽表由 wrap 横向滚动查看 */
.message-content :deep(.md-table-wrap) { margin: var(--ink-sp-2) 0; overflow-x: auto; border: 1px solid var(--ink-line-strong); border-radius: var(--ink-radius-md); }
.message-content :deep(.md-table) { width: max-content; min-width: 100%; border-collapse: collapse; }
.message-content :deep(.md-table th),
.message-content :deep(.md-table td) { min-width: 6em; padding: var(--ink-sp-1) var(--ink-sp-2); border-right: 1px solid var(--ink-line-strong); border-bottom: 1px solid var(--ink-line-strong); text-align: left; vertical-align: top; white-space: nowrap; }
/* 外框由 .md-table-wrap 承担：单元格只画内侧分隔线，末列/末行收边，避免与外框叠成双线 */
.message-content :deep(.md-table th:last-child),
.message-content :deep(.md-table td:last-child) { border-right: 0; }
.message-content :deep(.md-table tbody tr:last-child td) { border-bottom: 0; }
.message-content :deep(.md-table:not(:has(tbody)) th) { border-bottom: 0; }
.message-content :deep(.md-table th) { background: var(--ink-panel-sub); font-weight: 600; }
.message-content :deep(.md-table tbody tr:nth-child(even)) { background: var(--ink-surface-hover); }
.message-content :deep(.md-table-wrap:last-child) { margin-bottom: 0; }
/* 块级元素：渲染器仅产出标签、气泡此前无任何块样式（h1-h6 与正文同字号、blockquote 无引用形态、hr 不可见） */
.message-content :deep(h1), .message-content :deep(h2), .message-content :deep(h3),
.message-content :deep(h4), .message-content :deep(h5), .message-content :deep(h6) { margin: var(--ink-sp-3) 0 var(--ink-sp-1); font-weight: 700; line-height: 1.4; }
.message-content :deep(h1) { padding-bottom: var(--ink-sp-1); border-bottom: 1px solid var(--ink-line); font-size: 1.35em; }
.message-content :deep(h2) { font-size: 1.2em; }
.message-content :deep(h3) { font-size: 1.1em; }
.message-content :deep(h4), .message-content :deep(h5), .message-content :deep(h6) { font-size: 1em; }
.message-content :deep(blockquote) { margin: var(--ink-sp-2) 0; padding: var(--ink-sp-1) var(--ink-sp-3); border-left: 3px solid var(--ink-line-strong); color: var(--ink-text-sub); }
.message-content :deep(hr) { margin: var(--ink-sp-3) 0; border: 0; border-top: 1px solid var(--ink-line); }
/* 流式 loading 指示：行内 spinner 替代闪烁光标（对话未结束的持续状态由 turn-status 行承载）。
   尾段最后一个 <p> 临时转 inline，spinner 紧随末字同排（流式结束后类摘除，块级布局还原） */
.is-streaming-tail :deep(p:last-child) { display: inline; }
.streaming-loading { display: inline-flex; margin-left: var(--ink-sp-1); vertical-align: middle; }
.message-timestamp { margin-top: var(--ink-sp-1); color: var(--ink-text-disabled); font-size: var(--ink-fs-micro); }
.message-timestamp.user { padding-right: var(--ink-sp-1); text-align: right; }
.message-timestamp.assistant { padding-left: var(--ink-sp-1); text-align: left; }
.error-hint { display: flex; align-items: center; align-self: flex-start; gap: var(--ink-sp-2); margin-top: var(--ink-sp-2); padding: var(--ink-sp-2) var(--ink-sp-2); border: 1px solid var(--ink-error); border-radius: var(--ink-radius-md); background: var(--ink-surface-error); color: var(--ink-error); font-size: var(--ink-fs-xs); }
.retry-btn { padding: var(--ink-sp-0) var(--ink-sp-2); color: var(--ink-accent); font-size: var(--ink-fs-xs); }

/* 用户消息操作条（复制/编辑/回退/分支）：默认隐去，悬停/聚焦时浮现（与 AI 气泡操作组同款节奏） */
.user-actions { display: flex; justify-content: flex-end; gap: var(--ink-sp-2); margin-top: var(--ink-sp-1); opacity: 0; transition: opacity var(--ink-duration-fast) var(--ink-ease-out); }
.user-bubble:hover .user-actions, .user-bubble:focus-within .user-actions { opacity: 1; }
/* 就地编辑面：气泡整宽展开（textarea + 取消/重新发送行动组） */
.user-bubble.is-editing { display: flex; width: 100%; flex-direction: column; gap: var(--ink-sp-2); }
.edit-textarea { box-sizing: border-box; width: 100%; min-height: 3.5em; padding: var(--ink-sp-2) var(--ink-sp-3); border: 1px solid var(--ink-accent-line); border-radius: var(--ink-radius-md); background: var(--ink-surface-card); color: var(--ink-text); font: inherit; line-height: 1.7; resize: vertical; }
.edit-textarea:focus { border-color: var(--ink-accent); outline: none; box-shadow: 0 0 0 3px var(--ink-focus-ring); }
.edit-actions { display: flex; justify-content: flex-end; gap: var(--ink-sp-2); }
.edit-cancel { color: var(--ink-text-sub); }
.truncated-hint { display: flex; align-items: center; align-self: flex-start; gap: var(--ink-sp-2); margin-top: var(--ink-sp-2); padding: var(--ink-sp-2) var(--ink-sp-2); border: 1px solid var(--ink-warning); border-radius: var(--ink-radius-md); background: var(--ink-surface-warning); color: var(--ink-warning); font-size: var(--ink-fs-xs); }
.bubble-actions { position: absolute; top: var(--ink-sp-1); right: var(--ink-sp-1); display: flex; gap: var(--ink-sp-2); opacity: 0; transition: opacity var(--ink-duration-fast) var(--ink-ease-out); }
.ai-bubble:hover .bubble-actions, .ai-bubble:focus-within .bubble-actions { opacity: 1; }
/* 悬停操作条目（用户条与助手条同款 chip） */
.msg-action { padding: var(--ink-sp-0) var(--ink-sp-1); border-radius: var(--ink-radius-xs); background: var(--ink-panel-raised); color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.msg-action:hover { color: var(--ink-accent); }
/* 中止提示：truncated-hint 同构布局，中性色（--ink-text-sub）区别于警告/失败 */
.aborted-hint { display: flex; align-items: center; align-self: flex-start; gap: var(--ink-sp-2); margin-top: var(--ink-sp-2); padding: var(--ink-sp-2) var(--ink-sp-2); border: 1px solid var(--ink-line-strong); border-radius: var(--ink-radius-md); background: var(--ink-panel-sub); color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.pending-hint { display: flex; align-items: center; align-self: flex-start; gap: var(--ink-sp-2); margin-top: var(--ink-sp-2); padding: var(--ink-sp-2) var(--ink-sp-2); border: 1px dashed var(--ink-line-strong); border-radius: var(--ink-radius-md); background: var(--ink-panel-sub); color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }
.pending-action { padding: var(--ink-sp-0) var(--ink-sp-1); color: var(--ink-accent); font-size: var(--ink-fs-xs); }
/* ── 非人类轮次触发（官方 TurnTriggerNodeView） ── */
/* ── 斜杠指令输入气泡 ── */
.command-input-row { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; max-width: 100%; }
.command-bubble {
  max-width: min(100%, 82%);
  padding: 10px 16px;
  border-radius: var(--ink-radius-xl);
  background: var(--ink-surface-chip);
  color: var(--ink-text);
  font-size: var(--ink-fs-lg);
  line-height: 1.75;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.command-chip {
  display: inline-flex;
  align-items: center;
  padding: 0 6px;
  border-radius: var(--ink-radius-sm);
  background: var(--ink-surface-code);
  color: var(--ink-text);
  font: var(--ink-fs-xs)/1.8 var(--ink-font-mono);
}
.command-args { white-space: pre-wrap; }
</style>
