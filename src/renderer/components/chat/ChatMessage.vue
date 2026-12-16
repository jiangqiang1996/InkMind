<template>
  <div
    class="chat-message"
    :class="[message.role, { 'is-streaming': isStreaming }]"
    :aria-label="message.role === 'user' ? '用户消息' : 'AI 回复'"
    role="article"
  >
    <div class="message-wrapper">
      <template v-if="message.role === 'user'">
        <div class="message-bubble user-bubble" :class="{ 'is-editing': editing }" @contextmenu="openContextMenu">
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
          <!-- hover 显示的气泡操作组：助手消息只有复制（复制非思考正文，天然不含思考/工具/文件卡） -->
          <div v-if="message.content" class="bubble-actions">
            <n-button text size="small" class="msg-action" :title="UA.copyTitle" @click="copyContent">{{ UA.copy }}</n-button>
          </div>
          <!-- 严格按执行顺序渲染：深度思考/正文/工具/子会话按事件到达顺序交错，
               无时间线的历史消息回退为旧布局（思考→正文→工具→子会话）。
               key 优先用条目自身稳定 id（工具 id / 子会话 subTaskId）：normalizeTimelineOrder 会把
               迟到的思考项前移到正文之前，纯索引 key 会让展开态错挂到相邻条目上 -->
          <template v-for="(item, idx) in timelineItems" :key="timelineKeyOf(item, idx)">
            <ThinkCard v-if="item.kind === 'reasoning' && item.reasoning.content" :reasoning="item.reasoning" />
            <div v-else-if="item.kind === 'text'" class="message-content" :class="{ 'is-empty': !item.text && !(isStreaming && idx === lastTextIndex), 'is-streaming-tail': isStreaming && idx === lastTextIndex }">
              <!-- v-html 安全性：renderMarkdown 对所有文本先经 escapeHtml 全量转义，
                   仅白名单放行无属性 <u> 标签，不存在 XSS 注入面，无需 DOMPurify -->
              <span v-show="item.text" v-html="renderSegment(idx, item.text)"></span>
              <!-- 流式进行中：行内 loading 旋转指示（替代闪烁光标），提示本轮尚未结束 -->
              <span v-if="isStreaming && idx === lastTextIndex" class="streaming-loading" role="status" :aria-label="UA.respondingAria"><n-spin :size="12" /></span>
            </div>
            <!-- 图片生成工具（真名常量 agents.imageResultTool）：ToolCallCard 同点位并列图片结果卡
                 （缩略图经 editor.readImage，解析失败/无 files 时 ImageResultCard 自身不渲染，天然回退纯工具行） -->
            <template v-else-if="item.kind === 'tool'">
              <ToolCallCard :tool="item.tool" />
              <ImageResultCard v-if="(item.tool.tool === imageResultTool || item.tool.tool === 'edit_image') && item.tool.success !== false" :tool="item.tool" />
            </template>
            <SubAgentCard
              v-else-if="item.kind === 'sub'"
              :sub="item.sub"
              @enter="emit('enter-sub-session', item.sub)"
            />
          </template>
          <!-- 纯工具/思考轮次（正文尚未开始，无 text 段）的流式指示：同款 loading 旋转 -->
          <div v-if="isStreaming && lastTextIndex === -1" class="message-content">
            <span class="streaming-loading" role="status" :aria-label="UA.respondingAria"><n-spin :size="12" /></span>
          </div>
          <!-- 外层显隐与内层 v-for 同用过滤后的 rollbackableFileChanges：主进程对版本仓库管辖外路径
               恒发 versionId:'' 的 AGENT_FILE_CHANGE（写入车道），按未过滤 length 判定会渲染空摘要盒 -->
          <div v-if="rollbackableFileChanges.length" class="file-change-summary">
            <!-- 任务级回滚（/rewind 与整 PR revert 的对应物）：一条消息落盘多个文件时，
                 逐个「恢复此版本」在批量写入后是数十次点击；组头部一次确认后顺序复用单文件恢复链 -->
            <div v-if="rollbackableFileChanges.length > 1" class="file-change-batch">
              <n-button
                text
                size="small"
                class="file-change-batch-btn"
                :title="ROLLBACK_UI.rollbackBatchTitle"
                data-testid="rollback-batch"
                @click="emit('rollback-batch', rollbackableFileChanges.map(fc => ({ versionId: fc.versionId, filePath: fc.filePath })))"
              >{{ ROLLBACK_UI.rollbackBatch }}</n-button>
            </div>
            <!-- 单行文件行：操作类型由行首图标 + data-operation 承载（不再以「已写入/已生成回滚版本」文字占行宽）；
                 目录段可收缩省略、文件名恒完整，整行不换行 -->
            <div v-for="fc in rollbackableFileChanges" :key="fc.versionId" class="file-change-item" :data-operation="fc.operation">
              <n-icon class="file-change-icon"><History v-if="fc.operation === 'rollback'" /><FileCheck v-else /></n-icon>
              <span class="file-change-path" :title="fc.filePath"><span v-if="pathDir(fc.filePath)" class="file-change-dir">{{ pathDir(fc.filePath) }}</span><span class="file-change-base">{{ pathBase(fc.filePath) }}</span></span>
              <span class="file-change-lines">+{{ fc.addedLines }} / −{{ fc.removedLines }}</span>
              <n-button text size="small" class="file-change-restore" :title="UA.restoreVersionTitle" @click="emit('rollback', fc.versionId, fc.filePath)">{{ UA.restoreVersion }}</n-button>
            </div>
          </div>
        </div>
      </template>
    </div>
    <div :class="['message-timestamp', message.role]">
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
import { AlertTriangle, PlayerPause, FileCheck, History, Clock } from '@vicons/tabler'
import { renderMarkdown } from '../../utils/markdown'
import { useMermaid } from '../../composables/useMermaid'
import { useTheme } from '../../composables/useTheme'
import ThinkCard from './cards/ThinkCard.vue'
import ToolCallCard from './cards/ToolCallCard.vue'
import ImageResultCard from './cards/ImageResultCard.vue'
import SubAgentCard from './cards/SubAgentCard.vue'
import type { ChatMessage, ChatTimelineItem, SubSessionCard } from '@shared/types'
import { timelineItemsOf } from '../../utils/chat-timeline'
import { copyMessageText } from '../../utils/chat-copy'
import { isImeComposing } from '../../utils/ime'
import { C } from '@shared/app-config'

const ROLLBACK_UI = C().ui.versionHistory
/** 消息操作文案（悬停操作条与右键菜单同源） */
const UA = C().ui.chatMessageActions
/** 图片生成工具真名（图片结果卡的并列判据） */
const imageResultTool = C().agents.imageResultTool

interface Props {
  message: ChatMessage
  isStreaming?: boolean
  /** 只读查看（流水线节点对话记录）：隐藏重试入口；截断提示不显示「回复继续」引导（对话框不允许输入） */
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
/** 时间线：优先真实执行序；历史/流水线等无时间线消息回退旧布局（单一来源 utils/chat-timeline） */
const timelineItems = computed<ChatTimelineItem[]>(() => timelineItemsOf(props.message))

/** 时间线条目 key：有稳定身份用身份（工具 id / 子会话 subTaskId），无身份段退回索引。
 *  归一化会重排思考/正文，索引 key 会让组件实例状态错挂到别的条目。 */
function timelineKeyOf(item: ChatTimelineItem, index: number): string {
  if (item.kind === 'tool') return `tool:${item.tool.id}`
  if (item.kind === 'sub') return `sub:${item.sub.subTaskId}`
  if (item.kind === 'reasoning') return `reasoning:${index}`
  return `text:${index}`
}

const lastTextIndex = computed(() => {
  for (let i = timelineItems.value.length - 1; i >= 0; i--) {
    if (timelineItems.value[i].kind === 'text') return i
  }
  return -1
})

/** 可回滚的文件写入摘要（模板 filter 移入 script）：仅含 versionId 的条目才渲染「恢复此版本」，
 *  computed 缓存避免每次重渲染都新建过滤数组 */
const rollbackableFileChanges = computed(() => (props.message.fileChanges ?? []).filter(change => Boolean(change.versionId)))

/** 文件行路径拆分：目录段（含尾斜杠）可省略收缩，文件名恒完整展示——窄气泡下行的识别部分不丢 */
function pathDir(path: string): string {
  const index = path.lastIndexOf('/')
  return index === -1 ? '' : path.slice(0, index + 1)
}
function pathBase(path: string): string {
  const index = path.lastIndexOf('/')
  return index === -1 ? path : path.slice(index + 1)
}

/** 分段 markdown 缓存（按时间线索引，记录上次渲染的源文本）：时间线仅追加，历史文本段
 *  内容定格——流式期间每 token 仅尾段重渲 markdown，历史段直接复用。
 *  尾段再按字符步长合帧：markdown 解析随文本长度线性增长，逐 token 重解析是 O(n²)；
 *  未达到步长且仍是同一前缀时沿用上一次 HTML（流式视觉上仍是连续输出，收尾时 isStreaming
 *  转 false 会强制渲染最终全文，不会留下半步长的旧 HTML）。 */
const segmentHtmlCache = new Map<number, { text: string; html: string }>()
function renderSegment(idx: number, text: string): string {
  const cached = segmentHtmlCache.get(idx)
  if (cached && cached.text === text) return cached.html
  if (
    cached
    && props.isStreaming
    && text.startsWith(cached.text)
    && text.length - cached.text.length < C().editor.chatStreamMarkdownMinChars
  ) {
    return cached.html
  }
  const html = renderMarkdown(text)
  segmentHtmlCache.set(idx, { text, html })
  return html
}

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
  !props.readonly && props.message.role === 'user' && Boolean(props.message.content))

/** 右键入口：宿主打开消息操作菜单（只读/悬浮窗/编辑态不弹；返回时保留原生菜单） */
function openContextMenu(event: MouseEvent) {
  if (!props.forkEnabled || props.readonly || props.editing) return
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
.file-change-summary { display: flex; flex-direction: column; align-items: stretch; gap: var(--ink-sp-1); margin-top: var(--ink-sp-2); padding: var(--ink-sp-2) var(--ink-sp-2); border-radius: var(--ink-radius-sm); background: var(--ink-surface-success); color: var(--ink-success); font-size: var(--ink-fs-xs); }
/* 单行文件行：目录段省略收缩，文件名/增减行数为可省略上限内的固定段，操作按钮恒可见，整行不换行 */
.file-change-item { display: flex; align-items: center; gap: var(--ink-sp-1); }
.file-change-icon { flex: 0 0 auto; }
.file-change-path { display: flex; flex: 1 1 auto; min-width: 0; }
.file-change-dir { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.file-change-base { flex: 0 0 auto; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.file-change-lines { flex: 0 0 auto; font-family: var(--ink-font-mono); }
.file-change-restore { flex: 0 0 auto; }
.file-change-batch { display: flex; justify-content: flex-end; padding: 0 var(--ink-sp-1) 2px; }
.file-change-batch-btn { font-size: var(--ink-fs-micro); }
</style>
