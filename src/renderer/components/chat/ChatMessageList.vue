<template>
<!-- 消息区（flex:1 + min-height:0 的列容器）：子会话视图与消息列表互斥为兄弟节点，
     检视器因此占满整个消息区而不再是「消息流里的一张卡」；交互坞与输入区在本容器之外，
     子会话视图下照常可达（全局变更确认卡、手动审批卡、问答卡全部保留） -->
  <div class="chat-region">
    <SubSessionView
      v-if="inspectedSub"
      :sub="inspectedSub"
      :reply-handler="handleSubSessionReply"
      @back="handleInspectorBack"
    />
    <div
      v-else
      ref="listRef"
      class="chat-message-list"
      role="log"
      aria-label="对话历史"
      tabindex="0"
      @scroll="handleScroll"
      @wheel="handleWheel"
      @pointerdown="handlePointerDown"
      @pointermove="handlePointerMove"
      @pointerup="handlePointerUp"
      @pointercancel="handlePointerUp"
    >
      <div class="chat-content">
        <div v-if="!messages.length" :class="['chat-empty', emptyClass]">
          <span class="ink-empty-mark chat-empty-mark" aria-hidden="true">灵</span>
          <p>{{ emptyText || (suggestions.length ? '和 AI 助手聊聊你的故事，或从一个提示开始：' : '和 AI 助手聊聊你的故事：') }}</p>
          <p v-if="emptyHint" class="chat-empty-hint">{{ emptyHint }}</p>
          <div v-if="suggestions.length" class="chat-empty-suggestions">
            <button type="button" v-for="suggestion in suggestions" :key="suggestion.id" @click="emit('quick-send', suggestion.text)">{{ suggestion.text }}</button>
          </div>
        </div>
        <div v-for="message in messages" :key="message.id" class="message-item">
          <CompactionCard v-if="message.compaction" :card="message.compaction" />
          <ChatMessage
            v-else
            :message="message"
            :is-streaming="isStreamingMessage(message)"
            :fork-enabled="forkEnabled"
            :editing="editingMessageId === message.id"
            :user-actions-visible="userActionable(message)"
            :user-actions-enabled="userActionsEnabled(message)"
            :user-actions-disabled-title="userActionsDisabledTitle(message)"
            :actions-blocked="actionsBlocked"
            @retry="emit('retry', message)"
            @regenerate-from="message => emit('regenerate-from', message)"
            @rewind="message => emit('rewind', message)"
            @branch="message => emit('branch', message)"
            @edit-start="message => startEdit(message)"
            @edit-cancel="cancelEdit"
            @edit-submit="(message, text) => emit('edit-resend', message, text)"
            @open-menu="(event, message) => openMessageMenu(event, message)"
            @rollback="(versionId, filePath) => emit('rollback', versionId, filePath)"
            @rollback-batch="items => emit('rollback-batch', items)"
            @enter-sub-session="sub => { inspectedSub = sub }"
            @pending-action="(action, pendingId) => emit('pending-action', action, pendingId)"
          />
        </div>
        <!-- 全局变更确认卡：官方 ActionCardTail 语义（跟在对话流尾部随内容滚动，不占用固定坞体挤压消息区） -->
        <div v-if="actions.length || actionsError" class="chat-action-tail" data-testid="chat-action-tail">
          <p v-if="actionsError" class="chat-action-error" role="alert">
            <span>{{ actionsError }}</span>
            <button type="button" class="chat-action-retry" @click="emit('reload-actions')">{{ actionReloadLabel }}</button>
          </p>
          <GlobalActionCard
            v-for="card in actions"
            :key="card.id"
            :action="card"
            :busy="actionBusyId === card.id"
            :disabled="Boolean(actionBusyId) && actionBusyId !== card.id"
            @confirm="emit('confirm-action', $event)"
            @discard="emit('discard-action', $event)"
          />
        </div>
      </div>
      <!-- 消息操作右键菜单（复制/编辑/重新生成/回退/分支）：单实例挂列表级，右键任一消息打开 -->
      <ChatMessageMenu
        :open="menu.open"
        :x="menu.x"
        :y="menu.y"
        :items="menuItems"
        :menu-aria="UA.menuAria"
        @select="handleMenuSelect"
        @close="closeMessageMenu"
      />
      <!-- 本轮运行指示（DeepSeek Harness RunningStatus）：鲸尾图标 + 微光「深度求索中，用时 X ···」 -->
      <div v-if="isTurnRunning" class="turn-status" role="status" aria-live="polite">
        <span class="visually-hidden">深度求索中</span>
        <svg class="turn-status-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M8.844 13.742C8.967 12.328 8.45 10.4 8.45 9.65C8.45 8.94 8.88 8.43 9.6 8.43C11.285 8.43 12.106 8.281 12.685 8.104C13.71 7.791 14.585 6.768 15.055 5.945C15.137 5.803 14.99 5.641 14.829 5.671C13.829 5.86 12.828 5.376 11.827 4.978C10.659 4.514 9.491 4.707 8.935 4.876C8.805 4.915 8.658 4.819 8.636 4.686C8.468 3.643 7.405 2.615 5.498 2.238C4.54 2.048 3.748 1.574 3.347 1.202C3.252 1.113 3.088 1.125 3.03 1.242C2.628 2.059 2.168 3.82 5.248 6.115C5.82 6.494 6.31 6.785 6.574 7.637C6.72 8.104 6.157 9.168 6.061 9.368C5.157 11.27 5.089 12.19 4.926 13.742" stroke="currentColor" stroke-width="1" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
        <span class="turn-status-text text-shimmer" aria-hidden="true">{{ turnStatusText }}</span>
      </div>
      <!-- 脱锚后的悬浮「回到底部」：sticky 零高锚点不占内容流，按钮浮于列表底部居中；
           z-index 仅在列表内部层叠（输入区是容器外的 flex 兄弟，几何上不重叠不被遮挡） -->
      <div v-if="!isAtBottom" class="scroll-bottom-anchor">
        <button type="button" class="scroll-bottom-btn" @click="scrollToBottom">
          回到底部
          <span v-if="unreadCount > 0" class="scroll-bottom-badge" aria-label="未读新消息数">{{ unreadCount > 99 ? '99+' : unreadCount }}</span>
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type { ChatMessage as ChatMessageType, ChatState, SubSessionCard } from '@shared/types'
import type { GlobalActionCard as GlobalActionCardType } from '@shared/types/global-assistant'
import type { AgentSuggestionConfig } from '@shared/agent-suggestions'
import ChatMessage from './ChatMessage.vue'
import ChatMessageMenu from './ChatMessageMenu.vue'
import GlobalActionCard from '../workspace/GlobalActionCard.vue'
import type { ChatMenuActionKey, ChatMessageMenuItem } from './message-menu-items'
import SubSessionView from './cards/SubSessionView.vue'
import CompactionCard from './cards/CompactionCard.vue'
import { isScrollAtBottom } from '../../utils/chat-scroll'
import { formatRunDuration } from '../../utils/chat-cards'
import { copyMessageText } from '../../utils/chat-copy'
import { useContextMenuCoordinator } from '../../composables/useContextMenuCoordinator'
import { toolSignature } from './tool-signature'
import { C } from '@shared/app-config'

/** 消息操作文案（悬停操作条与右键菜单同源） */
const UA = C().ui.chatMessageActions

interface Props {
  messages: ChatMessageType[]
  chatState?: ChatState
  activeTaskId?: string | null
  /** 会话键：数组长度相同的历史切换也必须清理未读与子代理检视态。 */
  sessionKey?: string
  /** 空态快捷建议按钮（父组件按当前代理预设传入）；点击原文发送。
   *  readonly：store 侧 suggestionsFor 返回冻结只读视图（浅拷贝），本组件仅 v-for 消费不改动 */
  suggestions?: readonly AgentSuggestionConfig[]
  emptyText?: string
  emptyHint?: string
  emptyClass?: string
  /** 消息操作总开关：右栏与全局助手为 true；悬浮窗助手为 false（不提供任何消息动作） */
  forkEnabled?: boolean
  /** 会话忙（在途生成/命令面/动作执行中）：四枚用户动作整组置灰，复制不受影响 */
  actionsBlocked?: boolean
  /** 子会话答复通道（宿主发送实现）：缺省 = 当前宿主没有发送面（悬浮窗），回复行不渲染 */
  replyHandler?: (sub: SubSessionCard, text: string) => Promise<boolean>
  /** 全局变更确认卡队列（仅列表窗全局助手传入；小说工作台恒空） */
  actions?: GlobalActionCardType[]
  actionsError?: string | null
  actionBusyId?: string | null
}

const props = withDefaults(defineProps<Props>(), {
  chatState: 'idle',
  activeTaskId: null,
  sessionKey: '',
  suggestions: () => [],
  emptyText: '',
  emptyHint: '',
  forkEnabled: false,
  actionsBlocked: false,
  replyHandler: undefined,
  emptyClass: '',
  actions: () => [],
  actionsError: null,
  actionBusyId: null,
})

const emit = defineEmits<{
  rollback: [versionId: string, filePath: string]
  'rollback-batch': [items: Array<{ versionId: string; filePath: string }>]
  retry: [message: ChatMessageType]
  'quick-send': [text: string]
  /** 重新生成（用户消息）：就地丢弃这条及其后的对话 + 以原文自动重发（宿主接 store 的 requestUserAction） */
  'regenerate-from': [message: ChatMessageType]
  /** 回退（就地截断）：目标用户消息与其后全部内容移除，提示词回填输入框（宿主接 store 的 requestUserAction） */
  rewind: [message: ChatMessageType]
  /** 在新对话中分支：宿主接 store 的 requestUserAction */
  branch: [message: ChatMessageType]
  /** 编辑并重新发送：宿主接 store 的 requestUserAction（回退到这条之前 + 以新文本重发） */
  'edit-resend': [message: ChatMessageType, text: string]
  /** 插话待送达管理：改为排队 / 撤回 */
  'pending-action': [action: 'demote' | 'cancel', pendingId: string]
  /** 全局变更确认卡动作（仅列表窗） */
  'confirm-action': [actionId: string]
  'discard-action': [actionId: string]
  'reload-actions': []
}>()

const actionReloadLabel = C().uiMessages.retryActions

const listRef = ref<HTMLDivElement>()
const isAtBottom = ref(true)
/** scrollToBottom 的 rAF 合帧：一帧内多次触发只排一次滚动；id 保存供卸载时取消，
 *  防止回调在组件销毁后于已失效的 DOM 上执行 */
let scrollFrame: number | undefined
/** 脱锚期间新增的消息条数（「回到底部」按钮的未读徽标）；回底即清零 */
const unreadCount = ref(0)
// messages.length 的唯一订阅点（未读徽标 + 编辑目标失效 + 尾部 user 踢出检视，三段逻辑同源热路径合并）；
// 回调在 setup 完成后触发，引用后置声明的 inspectedSub/editingMessageId 无时序问题。
// 必须先于下方 messages 数组替换 watch 注册：会话整体替换两者都触发时以数组 watch 的清零为准
watch(() => props.messages.length, (count, previous) => {
  // 悬浮窗切换绑定文件会换整列数组：length 可能变小，旧会话的未读计数对新会话无意义
  if (count <= (previous ?? 0)) unreadCount.value = 0
  else if (!isAtBottom.value) unreadCount.value += count - (previous ?? 0)
  // 编辑目标被删除（树内删除/回退截断/撤回等原地增删）：编辑面失去宿主，一并撤下
  if (editingMessageId.value && !props.messages.some(item => item.id === editingMessageId.value)) {
    editingMessageId.value = null
  }
  // 踢出子会话检视的条件收窄：仅「尾部新增 user 消息」（用户开启新一轮对话，检视面板继续遮挡
  // 会吞掉新输入的回显）。检视期间流式增长的助手消息、其他来源推入的消息（批量/浮窗任务）
  // 不再无差别踢出——旧实现任意 length 变化即清空且无恢复入口
  const tail = props.messages[props.messages.length - 1]
  if (tail?.role === 'user') inspectedSub.value = null
})
// 会话整体替换（新建会话/切换代理/悬浮窗换绑）时新旧条数可能恰好相等，length watch 不触发：
// 数组引用替换即清零（同会话追加为原地 push，不换引用，不受影响）；置于 length watch 之后，替换场景两者都触发时以清零为准。
// 会话切换由宿主显式传入 sessionKey；数组替换仅作兜底，避免历史详情与实时会话串状态。
watch(() => props.messages, () => {
  unreadCount.value = 0
  // 会话整体替换：旧会话的子会话检视对象/编辑目标/消息菜单对新会话无意义，一并踢出
  inspectedSub.value = null
  editingMessageId.value = null
  closeMessageMenu()
})
const pointerStartY = ref<number | null>(null)
/** 当前正在检视的子会话（进入子代理内部会话） */
const inspectedSub = ref<SubSessionCard | null>(null)
watch(() => props.sessionKey, () => {
  unreadCount.value = 0
  inspectedSub.value = null
  editingMessageId.value = null
  closeMessageMenu()
  // 会话切换 = 整列消息替换：恢复/切回历史后应停在最新回复处，而不是从第一章开始。
  // 列表容器的 scrollTop 在原地替换时不重置，但 isAtBottom 会保持旧值，若不主动回底
  // 既看不到新消息、也不出「回到底部」入口。
  void nextTick(() => scrollToBottom())
})

/** 消息操作可用性（宿主逐条裁决；forkEnabled=false 时恒不出现控件）：
 *  五动作（复制/编辑/重新生成/回退/分支）只从**用户消息**发起——复制恒可用；
 *  其余四枚要求：有独立锚点（forkTargetId = 该消息追加前的定位键）且是该任务的首条用户消息
 *  （插话并入同一任务的后续消息没有独立锚点，拿它截断会把同任务前半段一并丢掉）。
 *  首条消息同样可动作（空前缀 = 重置会话），不再有「之前没有内容」的禁用规则。
 *  单次线性扫描建立命中集：逐消息 indexOf + 反向扫描会让每次流式追加退化成 O(n²)。 */
const actionableIds = computed(() => {
  const ids = new Set<string>()
  if (!props.forkEnabled) return ids
  const seenTasks = new Set<string>()
  for (const message of props.messages) {
    if (message.role !== 'user' || !message.forkTargetId) continue
    const firstOfTask = !seenTasks.has(message.forkTargetId)
    seenTasks.add(message.forkTargetId)
    if (firstOfTask && !message.pending) ids.add(message.id)
  }
  return ids
})

function userActionable(message: ChatMessageType): boolean {
  return actionableIds.value.has(message.id)
}

/** 可动作且会话不忙：忙时控件保留在 DOM 但置灰（title 由 ChatMessage 取 busyTitle） */
function userActionsEnabled(message: ChatMessageType): boolean {
  return userActionable(message) && !props.actionsBlocked
}

/** 置灰原因与右键菜单同口径：忙 → busyTitle；不可动作 → forkNoHistory */
function userActionsDisabledTitle(message: ChatMessageType): string {
  if (props.actionsBlocked) return UA.busyTitle
  return userActionable(message) ? '' : C().uiMessages.forkNoHistory
}

// ── 就地编辑（编辑目标全列表至多一个；ChatMessage 只渲染编辑面）──
const editingMessageId = ref<string | null>(null)
function startEdit(message: ChatMessageType): void {
  if (!userActionable(message)) return
  editingMessageId.value = message.id
}
function cancelEdit(): void {
  editingMessageId.value = null
}

// ── 消息操作右键菜单（单实例；右键任一条消息打开）──
const menu = ref<{ open: boolean; x: number; y: number }>({ open: false, x: 0, y: 0 })
const menuTarget = ref<ChatMessageType | null>(null)
// 菜单互斥：树/标签页/编辑器菜单打开时关闭本菜单（反向经 menuCoordinator.open 广播）
const menuCoordinator = useContextMenuCoordinator(() => closeMessageMenu())
function openMessageMenu(event: MouseEvent, message: ChatMessageType): void {
  if (!props.forkEnabled) return
  menuTarget.value = message
  menu.value = { open: true, x: event.clientX, y: event.clientY }
  menuCoordinator.open()
}
function closeMessageMenu(): void {
  menu.value = { open: false, x: 0, y: 0 }
  menuTarget.value = null
}
const menuItems = computed<ChatMessageMenuItem[]>(() => {
  const message = menuTarget.value
  if (!message) return []
  const items: ChatMessageMenuItem[] = []
  if (message.content) items.push({ key: 'copy', label: UA.copy, title: UA.copyTitle, testid: 'msg-menu-copy' })
  if (message.role === 'user') {
    // 五键顺序：复制 / 编辑 / 重新生成 / 回退 / 分支；复制恒可用，其余随可用性与忙态置灰
    const actionable = userActionable(message)
    const blocked = props.actionsBlocked
    const disabled = !actionable || blocked
    // 忙态说明真实原因；不可动作（待送达/无独立锚点）时指向「没有可回退的内容」口径
    const titleOf = (title: string): string => disabled ? (blocked ? UA.busyTitle : C().uiMessages.forkNoHistory) : title
    items.push({ key: 'edit', label: UA.edit, title: titleOf(UA.editTitle), disabled, testid: 'msg-menu-edit' })
    items.push({ key: 'regenerate', label: UA.regenerate, title: titleOf(UA.regenerateTitle), disabled, testid: 'msg-menu-regenerate' })
    items.push({ key: 'rewind', label: UA.rewind, title: titleOf(UA.rewindTitle), disabled, testid: 'msg-menu-rewind' })
    items.push({ key: 'branch', label: UA.branch, title: titleOf(UA.branchTitle), disabled, testid: 'msg-menu-branch' })
  }
  return items
})
function handleMenuSelect(key: ChatMenuActionKey): void {
  const message = menuTarget.value
  closeMessageMenu()
  if (!message) return
  switch (key) {
    case 'copy': void copyMessageText(message.content); break
    case 'edit': startEdit(message); break
    case 'regenerate': emit('regenerate-from', message); break
    case 'rewind': emit('rewind', message); break
    case 'branch': emit('branch', message); break
  }
}

const isStreamingMessage = (message: ChatMessageType): boolean => {
  if (!props.activeTaskId) return false
  return message.taskId === props.activeTaskId && message.streamState === 'streaming'
}

// ── 本轮运行指示（对齐 DeepSeek Harness RunningStatus）──
const isTurnRunning = computed(() => props.chatState === 'sending' || props.chatState === 'streaming')

// 运行计时锚定本轮开始；运行指示始终展示自本轮开始以来的用时（最小 1 秒，整秒刷新）
const turnStartedAt = ref<number | null>(null)
const elapsedMs = ref(0)
let clockTimer: ReturnType<typeof setInterval> | null = null
// immediate：流式进行中挂载（如悬浮窗重开）时同样启动计时，避免时钟等到下次状态跳变
watch(isTurnRunning, running => {
  if (running) {
    turnStartedAt.value = Date.now()
    elapsedMs.value = 0
    // 防御性清除：避免异常状态下重复进入 running 分支导致定时器泄漏
    if (clockTimer) clearInterval(clockTimer)
    clockTimer = setInterval(() => {
      if (turnStartedAt.value) elapsedMs.value = Date.now() - turnStartedAt.value
    }, 1000)
  } else {
    turnStartedAt.value = null
    if (clockTimer) {
      clearInterval(clockTimer)
      clockTimer = null
    }
  }
}, { immediate: true })
onUnmounted(() => {
  if (clockTimer) clearInterval(clockTimer)
  if (scrollFrame !== undefined) cancelAnimationFrame(scrollFrame)
})
const turnStatusText = computed(() => {
  if (turnStartedAt.value === null) return '深度求索中'
  return `深度求索中，用时 ${formatRunDuration(Math.max(1000, elapsedMs.value))} ···`
})

const scrollToBottom = () => {
  // rAF 合帧：流式期间 watch 每 token 触发，一帧内多次调用只滚动一次——
  // scrollHeight 读取的强制回流与 scrollTo 均摊到帧率上限
  if (scrollFrame !== undefined) return
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = undefined
    nextTick(() => {
      const list = listRef.value
      if (!list) return
      // instant 而非 CSS smooth：流式高频滚动下 smooth 动画滞后可能超容差误判脱锚，中断自动跟随
      list.scrollTo({ top: list.scrollHeight, behavior: 'instant' })
      isAtBottom.value = true
      unreadCount.value = 0
    })
  })
}

// 首次挂载即定位到最新回复：从历史恢复的长会话若停在顶部，用户会误以为对话只有前几条
onMounted(() => { void nextTick(() => scrollToBottom()) })

/** 确认卡队列变化（新卡出现/状态推进/加载失败重试行）：用户本就在底部时跟随到底部。 */
const actionSignature = computed(() => [
  ...props.actions.map(card => `${card.id}:${card.status}:${card.result?.message.length ?? 0}`),
  props.actionsError ?? '',
].join('|'))
watch(actionSignature, () => {
  if (isAtBottom.value) scrollToBottom()
})

// 子会话视图「返回主会话」：焦点跌回 body（子会话视图随 v-if 销毁），
// DOM 更新后把焦点移回常驻的列表容器（tabindex=0），键盘用户不丢位置
const handleInspectorBack = () => {
  inspectedSub.value = null
  void nextTick(() => listRef.value?.focus())
}

/** 子会话答复：转交宿主发送实现（有发送面才渲染回复行，悬浮窗不渲染）。
 *  返回 false 时 SubSessionView 保留草稿供重试 */
async function handleSubSessionReply(text: string): Promise<boolean> {
  const sub = inspectedSub.value
  if (!sub || !props.replyHandler) return false
  return await props.replyHandler(sub, text)
}

/** 宿主入口：答复提交后退出子会话视图（列表内部进入走卡片点击） */
function leaveSubSession(): void {
  handleInspectorBack()
}
defineExpose({ leaveSubSession })

const handleScroll = () => {
  if (!listRef.value) return
  const { scrollTop, scrollHeight, clientHeight } = listRef.value
  isAtBottom.value = isScrollAtBottom(scrollTop, scrollHeight, clientHeight)
  if (isAtBottom.value) unreadCount.value = 0
}

const handleWheel = (event: WheelEvent) => {
  const el = listRef.value
  if (!el) return
  // 内容未溢出（列表不可滚动）时滚轮不改变视口，不得脱锚：
  // 否则短对话里滚轮向上会永久误杀自动跟随（不会触发 scroll 事件重算 isAtBottom）
  if (el.scrollHeight <= el.clientHeight) return
  if (event.deltaY < 0) isAtBottom.value = false
}

const handlePointerDown = (event: PointerEvent) => {
  // 仅触屏/笔的按压位移是滚动手势：鼠标按压位移多为选中/拖动文本，起点不记（handleWheel 同口径）
  if (event.pointerType === 'mouse') return
  pointerStartY.value = event.clientY
}

const handlePointerMove = (event: PointerEvent) => {
  const el = listRef.value
  if (!el) return
  // 与 handleWheel 同口径：不可滚动列表上的拖拽意图不脱锚
  if (el.scrollHeight <= el.clientHeight) return
  // 鼠标悬停/选中拖动（鼠标指针或已松开按键）不是滚动手势：流式自动跟随不得被选中文本打断；
  // 触屏滚动的脱锚另有 scroll 事件兜底（handleScroll 重算 isAtBottom）
  if (event.pointerType === 'mouse' || event.buttons === 0) return
  if (pointerStartY.value !== null && event.clientY < pointerStartY.value) isAtBottom.value = false
}

const handlePointerUp = () => {
  pointerStartY.value = null
}

// 内容签名：流式归约的原地变更（content 追加/timeline 推入/子会话增长/文件写入摘要追加/截断置位）
// 只发生在尾部消息（同会话单任务互斥，事件按 taskId 归约到最新助手消息；push 新消息会新增条目同样命中），
// 故签名取尾部消息派生，避免每个 delta 对全量历史 map/join 的 O(n) 字符串构造。
// 例外：插话待送达时尾部是 user 气泡，助手续段在它之前原地增长——签名必须同时覆盖最后一条助手消息，
// 否则流式正文把输入区顶走、用户停在旧视口且无未读提示（待送达被认领后才自愈）。
// 工具签名只走 toolEvents 一路：镜像字段与 timeline 工具项共享对象引用（syncMirrorViews），
// 此前对 timeline 再 filter+map+签名一次是同源重复扫描
function messageSignature(message: ChatMessageType): string {
  return [
    message.content.length,
    message.reasoning?.content.length ?? 0,
    message.toolEvents?.length ?? 0,
    toolSignature(message.toolEvents),
    message.timeline?.length ?? 0,
    message.fileChanges?.length ?? 0,
    message.truncated ? 1 : 0,
    message.streamState,
    message.failureReason?.length ?? 0,
    (message.subSessions ?? []).reduce((sum, sub) => sum + sub.text.length + (sub.timeline?.length ?? 0) + (sub.toolEvents?.length ?? 0) + sub.status.length + (sub.error?.length ?? 0), 0),
  ].join(':')
}
watch(
  () => {
    const tail = props.messages[props.messages.length - 1]
    if (!tail) return 0
    let assistant: ChatMessageType | undefined
    for (let index = props.messages.length - 1; index >= 0; index--) {
      if (props.messages[index].role === 'assistant') { assistant = props.messages[index]; break }
    }
    return [
      props.messages.length,
      messageSignature(tail),
      assistant && assistant !== tail ? messageSignature(assistant) : '',
    ].join('|')
  },
  () => {
    // 本人发消息无条件回底：用户上滚阅读历史时发出新消息，自己的输入被留在视口外违反直觉；
    // 助手流式回复维持 pinned 判定（上滚阅读时不被强制拽回底部）
    if (isAtBottom.value || props.messages[props.messages.length - 1]?.role === 'user') {
      scrollToBottom()
      return
    }
    // 脱锚阅读时尾部助手消息仍在流式增长：徽标至少提示 1 条未读，
    // 否则「用户在底部时助手气泡已推入（length watch 未计数）后上滚」的场景下
    // 数千字流式产出对阅读中的用户完全无感知（未读徽标恒 0）
    const tail = props.messages[props.messages.length - 1]
    if (tail && isStreamingMessage(tail) && unreadCount.value === 0) unreadCount.value = 1
  }
)
</script>

<style scoped>
/* 消息区：子会话视图与消息列表互斥为兄弟节点的共同父容器。flex:1 + min-height:0 是子会话
   视图能占满面板而不被输入区挤出的前提；不加 min-height:0 时 flex 项的默认 min-height:auto
   会锁住内容高度，长子会话会把交互坞与输入区顶出视口 */
.chat-region {
  display: flex;
  flex: 1;
  min-height: 0;
  flex-direction: column;
  overflow: hidden;
}
.chat-message-list {
  display: flex;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: var(--ink-sp-5) var(--ink-sp-4) var(--ink-sp-6);
  flex-direction: column;
  gap: var(--ink-sp-2);
}

.chat-message-list:focus-visible {
  outline: 2px solid var(--ink-accent);
  outline-offset: -2px;
}

/* 内容列：铺满面板可视宽度。面板可拖到接近窗口宽度（上限由左侧区域的最小宽度反推，
   见 ui.chatPanel），消息行与卡片随之持续变宽——曾按可读列宽封顶居中，拖宽后两侧留下
   大片空白，与版本时间线「宽屏不做居中内容岛」的口径相悖。 */
.chat-content {
  display: flex;
  flex-direction: column;
  gap: var(--ink-sp-2);
  width: 100%;
}

.message-item {
  width: 100%;
}

.chat-empty {
  display: flex;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--ink-sp-2);
  padding: var(--ink-sp-4) var(--ink-sp-2);
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-sm);
  text-align: center;
}
/* 基类 .ink-empty-mark（global.scss）提供渐变徽章外观，此处只保留尺寸差异 */
.chat-empty-mark {
  width: 52px;
  height: 52px;
  border-radius: var(--ink-radius-xl);
  font-size: var(--ink-fs-display);
  box-shadow: var(--ink-shadow-xs);
}
.chat-empty p { max-width: 240px; margin: 0; line-height: 1.7; }
.chat-empty-hint { max-width: 320px !important; color: var(--ink-text-disabled); font-size: var(--ink-fs-xs); }
.chat-empty-suggestions { display: flex; flex-direction: column; gap: var(--ink-sp-1); }
.chat-empty-suggestions button {
  padding: var(--ink-sp-1) var(--ink-sp-3);
  border: 1px solid var(--ink-accent-line);
  border-radius: var(--ink-radius-md);
  background: var(--ink-surface-card);
  color: var(--ink-accent);
  cursor: pointer;
  font-size: var(--ink-fs-sm);
}
.chat-empty-suggestions button:hover { background: var(--ink-accent-soft); }

/* 全局变更确认卡尾部：随消息流滚动，不固定占位 */
.chat-action-tail {
  display: flex;
  flex-direction: column;
  gap: var(--ink-sp-2);
  margin-top: var(--ink-sp-2);
}
.chat-action-error {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-1);
  margin: 0;
  color: var(--ink-error);
  font-size: var(--ink-fs-xs);
}
.chat-action-retry {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--ink-accent);
  cursor: pointer;
  font-size: var(--ink-fs-xs);
}
.chat-action-retry:hover { text-decoration: underline; }

/* ── 回到底部（脱锚悬浮出口）── */
.scroll-bottom-anchor { position: sticky; bottom: 0; z-index: var(--ink-z-sticky); height: 0; }
.scroll-bottom-btn { position: absolute; bottom: var(--ink-sp-2); left: 50%; display: inline-flex; align-items: center; gap: var(--ink-sp-1); padding: var(--ink-sp-1) var(--ink-sp-3); border: 1px solid var(--ink-line-strong); border-radius: var(--ink-radius-pill); background: var(--ink-panel-raised); color: var(--ink-text-sub); cursor: pointer; font-size: var(--ink-fs-xs); box-shadow: var(--ink-shadow-md); transform: translateX(-50%); }
.scroll-bottom-btn:hover { background: var(--ink-surface-hover); color: var(--ink-accent); }
.scroll-bottom-badge { min-width: 1.6em; padding: 0 var(--ink-sp-1); border-radius: var(--ink-radius-pill); background: var(--ink-accent); color: var(--ink-on-primary); font-size: var(--ink-fs-micro); line-height: 1.6; text-align: center; }

/* 墨灵 2.0：空态引导——建议提示改为响应式卡片网格，降低首次使用门槛 */
.chat-empty { gap: var(--ink-sp-3); padding: var(--ink-sp-5) var(--ink-sp-3); }
.chat-empty-mark {
  width: 60px;
  height: 60px;
  border-radius: 20px;
  background: linear-gradient(145deg, var(--ink-accent-soft), var(--ink-surface-empty-icon));
}
.chat-empty p { max-width: 320px; }
.chat-empty-suggestions {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
  width: min(100%, 520px);
  gap: 8px;
  margin-top: 6px;
}
.chat-empty-suggestions button {
  padding: 10px 12px;
  border: 1px solid var(--ink-border);
  border-radius: 14px;
  background: color-mix(in srgb, var(--ink-surface-card) 94%, transparent);
  color: var(--ink-text);
  font-size: var(--ink-fs-sm);
  line-height: 1.45;
  text-align: left;
  box-shadow: var(--ink-shadow-xs);
  transition: transform var(--ink-duration-fast) var(--ink-ease-out), border-color var(--ink-duration-fast) var(--ink-ease-out), background var(--ink-duration-fast) var(--ink-ease-out), box-shadow var(--ink-duration-fast) var(--ink-ease-out);
}
.chat-empty-suggestions button:hover {
  border-color: var(--ink-accent-line);
  background: var(--ink-accent-soft);
  color: var(--ink-accent);
  transform: translateY(-1px);
  box-shadow: var(--ink-shadow-sm);
}
</style>
