<template>
  <aside
    v-if="open"
    class="floating-assistant"
    :style="dockStyle"
    aria-label="写作助手"
  >
    <header
      class="dock-header"
      title="拖动移动；聚焦后用方向键移动"
      tabindex="0"
      @mousedown.prevent="startDrag"
      @keydown="handleDockMoveKey"
    >
      <span class="dock-title">
        <n-icon size="14"><Wand /></n-icon>
        写作助手
      </span>
      <div class="dock-header-actions">
        <button class="dock-btn" title="清空当前文件对话" aria-label="清空当前文件对话" :disabled="!floating.boundPath || floating.ownsRunningTask" @click="handleClearSession">
          <n-icon size="13"><Eraser /></n-icon>
        </button>
        <button class="dock-btn" title="关闭" aria-label="关闭写作助手" @click="closeDock">
          <n-icon size="13"><X /></n-icon>
        </button>
      </div>
    </header>

    <!-- 绑定状态：代理随当前文件自动锁定，不可手动切换 -->
    <div class="dock-binding">
      <template v-if="floating.boundPath && floating.boundAgent">
        <span class="bound-file" :title="floating.boundPath">
          <n-icon size="12"><File /></n-icon>
          {{ fileName }}
        </span>
        <span class="bound-agent" :class="{ fallback: !floating.boundAgent.locked }" :title="bindingTitle">
          <n-icon size="11"><Lock /></n-icon>
          {{ floating.boundAgent.label }}
        </span>
      </template>
      <span v-else class="binding-hint">打开文件后自动绑定对应智能体</span>
    </div>

    <!-- 选区卡片：选中即改写（快捷按钮 = 动态配置的"快捷发送固定提示词"） -->
    <div v-if="floating.selection" class="dock-selection">
      <p class="selection-text">「{{ selectionPreview }}」</p>
      <div class="selection-actions">
        <span class="selection-meta">{{ floating.selection.text.length }} 字</span>
        <button
          v-for="action in selectionActionList"
          :key="action.id"
          class="selection-btn primary-ghost"
          :disabled="floating.hasActiveTask || !floating.boundAgent || fileLocked"
          :title="truncateHead(action.prompt, SELECTION_ACTION_TOOLTIP_MAX_LENGTH)"
          @click="runAction(action)"
        >
          {{ action.label }}
        </button>
        <button class="selection-btn" :disabled="floating.hasActiveTask" @click="clearSelection">清除</button>
      </div>
    </div>

    <div v-if="floating.boundPath" class="dock-messages">
      <!-- 悬浮窗不提供任何消息动作：forkEnabled 缺省 false → 用户气泡无编辑/重新生成/回退/分支，
           助手气泡只剩复制；运行中只允许「停止」 -->
      <ChatMessageList
        :messages="floating.messages"
        :chat-state="floating.ownsRunningTask ? floating.chatState : 'idle'"
        :active-task-id="floating.ownsRunningTask ? floating.activeTaskId : null"
        :session-key="floating.boundPath ?? ''"
        :suggestions="dockSuggestions"
        @retry="handleRetry"
        @quick-send="handleQuickSend"
        @rollback="(versionId, filePath) => emit('rollback', versionId, filePath)"
      />
    </div>
    <div v-else class="dock-empty">
      <span class="ink-empty-mark dock-empty-mark">助</span>
      <p>选中正文，用写作代理润色；<br />切到大纲，自动换总纲代理。</p>
    </div>

    <div class="dock-input">
      <!-- token 占比（上下文用量）：与右侧面板同源，浮窗内紧凑展示 -->
      <ContextUsage v-if="floating.displayedContextUsage" :usage="floating.displayedContextUsage" class="dock-context-usage" />
      <!-- 会话临时模型：不切换时走绑定代理的生效模型；同一文件会话内换模型继续对话历史不断。
           无绑定文件时整行不渲染：档位写入按文件会话键落盘，点击只会被守卫静默拒绝 -->
      <div v-if="floating.boundPath" class="floating-thinking-row">
        <span class="floating-thinking-label">{{ UI.thinkingLabel }}</span>
        <ThinkingLevelSelect
          :model="floating.sessionThinkingModel"
          :value="floating.displayedThinkingLevel"
          :disabled="floating.hasActiveTask"
          @update:value="floating.setSessionThinkingLevel"
        />
      </div>
      <SessionModelSelect
        v-if="floating.boundPath"
        :value="floating.sessionModelId"
        :effective-value="floating.effectiveModelRef"
        :options="floating.sessionModelOptions"
        :disabled="floating.hasActiveTask"
        :loading="floating.sessionModelsLoading"
        @update:value="floating.setSessionModelId"
      />
      <n-input
        ref="inputRef"
        v-model:value="inputText"
        type="textarea"
        :autosize="{ minRows: 2, maxRows: 4 }"
        :placeholder="inputPlaceholder"
        :disabled="!floating.boundPath || fileLocked"
        @keydown.enter="handleEnter"
      />
      <div class="input-actions">
        <n-button v-if="!floating.hasActiveTask" type="primary" size="small" :disabled="!canSend" title="发送" aria-label="发送消息" @click="handleSend">
          <n-icon><Send /></n-icon>
        </n-button>
        <!-- 流式态恒显停止（全局单任务互斥下在途任务至多一个，abort 按 activeTaskId 定向中止；
             sending 窗口期 activeTaskId 未登记时 abort 内部走全量中止口径） -->
        <n-button v-else type="info" size="small" title="中止当前任务" aria-label="中止当前任务" data-testid="floating-stop-btn" @click="handleStop">
          <n-icon><PlayerPause /></n-icon>
        </n-button>
      </div>
    </div>
    <!-- 右下角拖拽缩放手柄：鼠标拖拽 + 键盘等价路径（聚焦后方向键步进、Home 复位缺省），
         与同仓全部可拖拽区域的键盘契约对齐 -->
    <div
      class="dock-resize"
      title="拖动调整大小；聚焦后用方向键调整，Home 复位"
      tabindex="0"
      role="button"
      aria-label="调整写作助手大小"
      @mousedown.prevent.stop="startResize"
      @keydown="handleDockResizeKey"
    />
  </aside>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { Wand, Eraser, X, File, Lock, Send, PlayerPause } from '@vicons/tabler'
import type { ChatMessage } from '@shared/types'
import type { SelectionActionConfig } from '@shared/selection-actions'
import ContextUsage from '../chat/ContextUsage.vue'
import { instantiatePrompt } from '@shared/selection-actions'
import ChatMessageList from '../chat/ChatMessageList.vue'
import SessionModelSelect from '../chat/SessionModelSelect.vue'
import ThinkingLevelSelect from '../settings/ThinkingLevelSelect.vue'
import { useFloatingAssistantStore } from '../../stores/floatingAssistant'
import { useSelectionActionsStore } from '../../stores/selectionActions'
import { C } from '@shared/app-config'
import { useAgentSuggestionsStore } from '../../stores/agentSuggestions'

/** 对话界面文案（真源 defaults/constants.json settings.ui；档位选择器共用同一词表） */
const UI = C().settings.ui
import { useStatusStore } from '../../stores/status'
import { discreteMessage } from '../../composables/discrete'
import { useConfirmDialog } from '../../composables/useConfirmDialog'
import { truncateHead } from '../../utils/text-truncate'
import { resizeKeyboardStepPx } from '../../utils/panel-geometry'
import { isImeComposing } from '../../utils/ime'
import { registerEscapeLayer } from '../../utils/escape-layers'
import { baseName } from '../../utils/editor-paths'
import {
  dockGeometry,
  dockPosStorageKey,
  dockSizeStorageKey,
} from './floating-dock'
import { beginPointerSession } from '../../utils/pointer-session'
import type { DockPosition, DockSize } from './floating-dock'

/** 选区动作提示词悬浮截断长度（模板消费；取值真源 defaults/constants.json selectionActions.tooltipMaxLength） */
const SELECTION_ACTION_TOOLTIP_MAX_LENGTH = C().selectionActions.tooltipMaxLength

const { confirm } = useConfirmDialog()

const props = defineProps<{ open: boolean; novelId: string }>()

const emit = defineEmits<{
  close: []
  rollback: [versionId: string, filePath: string]
}>()

const floating = useFloatingAssistantStore()
const selectionActionsStore = useSelectionActionsStore()
const status = useStatusStore()
const inputText = ref('')
/** 输入框实例（开窗自动聚焦用：naive-ui n-input 暴露 focus()，与右侧面板 ChatInput 同款做法） */
const inputRef = ref<{ focus: () => void } | null>(null)

/** 中止按钮会被发送按钮替换：点击后把焦点还给输入框，键盘用户可继续操作 */
function handleStop(): void {
  floating.abort()
  void nextTick(() => inputRef.value?.focus())
}
// 草稿归属绑定文件：boundPath 变化（切换标签/关闭文件）即清空 inputText，杜绝为文件 A 键入的
// 指令残留后发送给文件 B（handleSend 仅发送成功后比对 boundPath 清空，发送前无归属校验）。
// 取舍：选清空而非保留+提示——浮窗是单文件会话，跨文件草稿本就无语义归属，保留需额外的
// 归属标记与提示交互，收益低于误发风险
watch(() => floating.boundPath, () => { inputText.value = '' })
// 新一轮使用（openDock/runSelectionAction 的 beginUse）清空未发送草稿：浮窗不持久化对话，
// 上一轮键入但未发送的文字同样不得残留到下一轮（与「上一轮状态不残留」同一契约）。
watch(() => floating.useGeneration, () => { inputText.value = '' })
// 开窗即聚焦输入框：浮窗的唯一交互入口就是输入区，唤起后直接可打字。
// 监听用户意图（store.open）而非有效可见性（props.open = 意图 × 未被 diff/流水线遮挡）：
// 关闭 diff 标签或流水线抽屉时浮窗会重新露出，那只是恢复显示，不应把焦点从编辑器抢走
watch(() => floating.open, (open) => {
  if (!open) return
  void nextTick(() => inputRef.value?.focus())
})

// 动态快捷按钮（设置面板可增删/排序/改名/改提示词）
const selectionActionList = computed(() => selectionActionsStore.selectionActions)
if (!selectionActionsStore.loadedOnce) void selectionActionsStore.load()
// 空态快捷建议随绑定代理切换（目录映射解析出的代理）
const agentSuggestionsStore = useAgentSuggestionsStore()
if (!agentSuggestionsStore.loadedOnce) void agentSuggestionsStore.load()
const dockSuggestions = computed(() => agentSuggestionsStore.suggestionsFor(floating.boundAgent?.agentId ?? null))

// ── 悬浮位置与尺寸：可拖动、可拖拽缩放，localStorage 记忆按小说隔离（几何常量单一来源：同域 floating-dock.ts）──
// 双层几何模型：saved* 是用户手势确立的记忆值（仅拖拽/缩放会话结束落盘）；
// 展示值经 displayGeometry 按当前视口钳制——窗口缩放只改 viewport 触发重钳，不回写记忆值，
// 杜绝「临时缩窄窗口把记忆尺寸永久钳小」的棘轮效应
// POS_KEY/SIZE_KEY 为 setup 期一次性求值——有意前提，非疏漏：novelId 是路由参数，
// 小说切换时 App.vue 的 <ErrorBoundary :key="route.path"> 令整棵路由组件树重挂载，
// 本组件重新进入 setup，记忆键与下方 saved* 记忆值一并按新 novelId 重读，不存在指向旧键的存活实例。
// 若未来宿主改为无路由级重建的原地复用（如去掉 :key 或跨小说保活），必须同步改 computed 并 watch novelId 重载 saved*
const POS_KEY = dockPosStorageKey(props.novelId)
const SIZE_KEY = dockSizeStorageKey(props.novelId)
// setup 期取一次几何快照（应用常量此时已注入；禁止模块顶层调 C()）
const DOCK = dockGeometry()
const DOCK_MIN_W = DOCK.minWidth
const DOCK_MIN_H = DOCK.minHeight
const DOCK_DEFAULT_W = DOCK.defaultWidth
const DOCK_DEFAULT_H = DOCK.defaultHeight
const DOCK_DEFAULT_TOP = DOCK.defaultTop
const DOCK_EDGE_MARGIN = DOCK.edgeMargin
const DOCK_TOP_MARGIN = DOCK.topMargin
/** 当前视口尺寸（resize 事件更新）：displayGeometry 的响应式触发源，window.innerWidth 本身不可响应 */
const viewport = ref({ w: window.innerWidth, h: window.innerHeight })
const savedSize = ref(loadSize())
const savedPos = ref(loadPosition())

/** 记忆值仅做下限消毒（存储损坏/低于最小值时回退），上限钳制交给展示层：
 *  记忆尺寸大于当前视口时只影响本次展示，窗口放大后原尺寸回弹 */
function loadSize(): DockSize {
  try {
    const raw = localStorage.getItem(SIZE_KEY)
    if (raw) {
      const parsed: unknown = JSON.parse(raw)
      // 显式对象校验：存储损坏（null/数字等）时回退默认值，而非靠异常兜底
      if (parsed && typeof parsed === 'object') {
        const { w, h } = parsed as { w?: unknown; h?: unknown }
        if (typeof w === 'number' && Number.isFinite(w) && typeof h === 'number' && Number.isFinite(h)) {
          return { w: Math.max(DOCK_MIN_W, Math.round(w)), h: Math.max(DOCK_MIN_H, Math.round(h)) }
        }
      }
    }
  } catch { /* 存储损坏：回退默认尺寸 */ }
  return { w: DOCK_DEFAULT_W, h: DOCK_DEFAULT_H }
}

function saveSize() {
  try { localStorage.setItem(SIZE_KEY, JSON.stringify(savedSize.value)) } catch { /* 隐私模式等写入失败：几何记忆降级为会话内有效 */ }
}

function loadPosition(): DockPosition {
  try {
    const raw = localStorage.getItem(POS_KEY)
    if (raw) {
      const parsed: unknown = JSON.parse(raw)
      // 显式对象校验：存储损坏（null/数字等）时回退默认位置，而非靠异常兜底
      if (parsed && typeof parsed === 'object') {
        const { x, y } = parsed as { x?: unknown; y?: unknown }
        if (typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y)) {
          return { x: Math.round(x), y: Math.round(y) }
        }
      }
    }
  } catch { /* 存储损坏：回退默认位置 */ }
  // 默认悬浮在编辑区中央偏上
  return { x: Math.round(window.innerWidth / 2 - DOCK_DEFAULT_W / 2), y: DOCK_DEFAULT_TOP }
}

function savePosition() {
  try { localStorage.setItem(POS_KEY, JSON.stringify(savedPos.value)) } catch { /* 隐私模式等写入失败：几何记忆降级为会话内有效 */ }
}

/** 展示几何 = 记忆值按当前视口钳制：悬浮窗恒完整可见、右下角缩放手柄恒可达。
 *  依赖 viewport ref（onWindowResize 更新）实现窗口缩放后的响应式重钳 */
const displayGeometry = computed(() => {
  const w = Math.min(savedSize.value.w, Math.max(DOCK_MIN_W, viewport.value.w - 2 * DOCK_EDGE_MARGIN))
  const h = Math.min(savedSize.value.h, Math.max(DOCK_MIN_H, viewport.value.h - DOCK_TOP_MARGIN - DOCK_EDGE_MARGIN))
  const maxX = Math.max(DOCK_EDGE_MARGIN, viewport.value.w - w - DOCK_EDGE_MARGIN)
  const maxY = Math.max(DOCK_TOP_MARGIN, viewport.value.h - h - DOCK_EDGE_MARGIN)
  return {
    x: Math.min(maxX, Math.max(DOCK_EDGE_MARGIN, savedPos.value.x)),
    y: Math.min(maxY, Math.max(DOCK_TOP_MARGIN, savedPos.value.y)),
    w,
    h,
  }
})

/** 拖拽中的位置钳制：基于当前展示尺寸，保证悬浮窗不被拖出视口（用户手势允许写回记忆值） */
function clampToViewport(next: DockPosition): DockPosition {
  const { w, h } = displayGeometry.value
  const maxX = Math.max(DOCK_EDGE_MARGIN, viewport.value.w - w - DOCK_EDGE_MARGIN)
  const maxY = Math.max(DOCK_TOP_MARGIN, viewport.value.h - h - DOCK_EDGE_MARGIN)
  return {
    x: Math.min(maxX, Math.max(DOCK_EDGE_MARGIN, Math.round(next.x))),
    y: Math.min(maxY, Math.max(DOCK_TOP_MARGIN, Math.round(next.y))),
  }
}

const dockStyle = computed(() => ({
  left: `${displayGeometry.value.x}px`,
  top: `${displayGeometry.value.y}px`,
  width: `${displayGeometry.value.w}px`,
  height: `${displayGeometry.value.h}px`,
}))

let stopDrag: (() => void) | null = null
/** 模型配置广播退订句柄（modelBindings kind 驱动清单重载；面板常驻期订阅，卸载即退订） */
let unsubscribeRendererConfig: (() => void) | null = null

function stopActiveDrag() {
  const cleanup = stopDrag
  stopDrag = null
  if (!cleanup) return
  cleanup()
  // 结束路径（mouseup 落定 / blur 兜底 / 卸载）统一落盘位置与尺寸：
  // 拖拽途中切窗（mouseup 不会到达）时已拖动的位置不再丢失、下次打开不漂移
  savePosition()
  saveSize()
}

function startDrag(event: MouseEvent) {
  if (event.button !== 0) return // 仅左键触发拖动，右键菜单/中键不进入拖动流程
  // 头部按钮（清空对话/关闭）上的按下不应触发窗口拖动
  if ((event.target as HTMLElement).closest('.dock-header-actions')) return
  stopActiveDrag()
  // 起点取展示位置（记忆位置可能已被视口钳制偏移），拖动跟手无跳变
  const startX = event.clientX - displayGeometry.value.x
  const startY = event.clientY - displayGeometry.value.y
  // 监听装配/user-select 抑制/blur 兜底由 beginPointerSession 统一承担；
  // 落盘由 stopActiveDrag 统一承担（mouseup 落定 / blur 兜底同口径）
  stopDrag = beginPointerSession(
    ev => { savedPos.value = clampToViewport({ x: ev.clientX - startX, y: ev.clientY - startY }) },
    stopActiveDrag,
  )
}

function startResize(event: MouseEvent) {
  if (event.button !== 0) return // 仅左键触发缩放
  stopActiveDrag()
  const startX = event.clientX
  const startY = event.clientY
  // 基准取展示尺寸：记忆尺寸超出视口时缩放从可见尺寸起步，跟手无跳变
  const startW = displayGeometry.value.w
  const startH = displayGeometry.value.h
  stopDrag = beginPointerSession(ev => {
    savedSize.value = {
      w: Math.max(DOCK_MIN_W, Math.round(startW + (ev.clientX - startX))),
      h: Math.max(DOCK_MIN_H, Math.round(startH + (ev.clientY - startY))),
    }
    savedPos.value = clampToViewport(savedPos.value)
  }, stopActiveDrag)
}

// 键盘等价路径（与两侧面板手柄的 handleResizeKey 契约同源：方向键步进、Home 复位缺省；
// 步长真源 ui.workspaceLayout.resizeKeyboardStepPx）。落盘即改即存，与鼠标路径
// 「结束落盘」的语义一致（键盘每步都是一次完成的调整）。

/** 头部方向键移动浮窗（聚焦头部后操作；仅响应方向键，其余按键让位给原有行为） */
function handleDockMoveKey(event: KeyboardEvent) {
  const step = resizeKeyboardStepPx()
  const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0
  const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0
  if (dx === 0 && dy === 0) return
  event.preventDefault()
  savedPos.value = clampToViewport({ x: savedPos.value.x + dx, y: savedPos.value.y + dy })
  savePosition()
}

/** 缩放手柄方向键改尺寸、Home 复位缺省尺寸（与 usePanelWidth 手柄契约对齐） */
function handleDockResizeKey(event: KeyboardEvent) {
  if (event.key === 'Home') {
    event.preventDefault()
    savedSize.value = { w: DOCK_DEFAULT_W, h: DOCK_DEFAULT_H }
    savedPos.value = clampToViewport(savedPos.value)
    savePosition()
    saveSize()
    return
  }
  const step = resizeKeyboardStepPx()
  const dw = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0
  const dh = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0
  if (dw === 0 && dh === 0) return
  event.preventDefault()
  savedSize.value = {
    w: Math.max(DOCK_MIN_W, savedSize.value.w + dw),
    h: Math.max(DOCK_MIN_H, savedSize.value.h + dh),
  }
  savedPos.value = clampToViewport(savedPos.value)
  savePosition()
  saveSize()
}

function onWindowResize() {
  // 只更新视口尺寸触发 displayGeometry 重钳（展示层自适应），不回写记忆值、不落盘：
  // 被动缩放窗口不再永久钳小用户的记忆几何（棘轮效应消除点）
  viewport.value = { w: window.innerWidth, h: window.innerHeight }
}
/** Escape（仲裁栈层）：关浮窗。原生模态/弹层内的 Esc 交给那层自身（事件目标命中即让位）；
 *  焦点在浮窗自己的输入区：第一次 Esc 仅退出输入（blur），再次 Esc（焦点已离开）才关窗；
 *  浮窗外的输入面（右栏聊天、树搜索、CodeMirror）不在本层管辖内——不代为 blur，按普通目标关窗 */
const unregisterEscapeLayer = registerEscapeLayer(event => {
  if (!props.open) return false
  const target = event.target as HTMLElement | null
  if (target?.closest('.n-modal, .n-popconfirm, .n-modal-body-wrapper, .n-dialog, .n-drawer')) return false
  // 只对真正的文本入口做「第一次 Esc 退出输入」：浮窗输入区还包含模型/档位/发送/中止等按钮，
  // 对按钮按 Esc 也 blur 并吞掉事件，会让第一次 Esc 看起来毫无反应。
  // 宿主限定在本浮窗根元素内：外层输入面被静默 blur 是跨表面误伤（Esc 的语义应留在原表面）。
  const textEntry = target?.closest<HTMLElement>('textarea, input, [contenteditable="true"]')
  if (textEntry?.closest('.floating-assistant')) {
    textEntry.blur()
    return true
  }
  closeDock()
  return true
})

onMounted(() => {
  window.addEventListener('resize', onWindowResize)
  // 会话模型清单首载（EditorLayout 挂载期已调 store.loadSessionModels，重复调用幂等只补漏）；
  // 模型配置变更（他窗保存供应商/模型/绑定）后重载清单并刷新预览
  void floating.loadSessionModels()
  unsubscribeRendererConfig = window.inkmind.settings.onRendererConfigChanged(payload => {
    // modelBindings = 绑定变更；modelList = 模型清单变化
    if (payload.kind !== 'modelBindings' && payload.kind !== 'modelList') return
    void floating.loadSessionModels()
    floating.refreshModelPreview()
  })
})
onUnmounted(() => {
  stopActiveDrag()
  window.removeEventListener('resize', onWindowResize)
  unregisterEscapeLayer()
  unsubscribeRendererConfig?.()
  unsubscribeRendererConfig = null
})

/** 关闭浮窗：有任务在途时提示后台继续（关闭只隐藏视图，不中止任务；重开浮窗即恢复中止入口） */
function closeDock() {
  if (floating.hasActiveTask) {
    discreteMessage.info('AI 任务将继续在后台运行，重新打开助手可查看进度或中止。')
  }
  emit('close')
}

/** 清空当前文件对话为破坏性操作（主进程清空该文件会话全量历史，不可恢复）：
 *  有历史时先确认，与 EditorLayout.handleNewSession 同口径 */
async function handleClearSession() {
  // 入口快照绑定路径：confirm 弹窗 await 期间 EditorLayout 的 document 级 Ctrl+Tab 不受模态约束，
  // 仍可切换活动标签 → watch(activeTab) 触发 bindToTab 改写 boundPath；清空是破坏性操作
  // （主进程清该文件全量历史不可恢复 + 本地对话删除 + 会话键轮换），必须落在用户确认时看到的文件上
  const path = floating.boundPath
  if (floating.messages.length > 0) {
    const ok = await confirm({
      title: '清空对话',
      content: '将清空当前文件的对话历史，操作不可恢复。',
      positiveText: '清空',
      negativeText: '取消',
    })
    if (!ok) return
    // await 返回后复核：绑定已切换或本文件已有在途任务（按钮 :disabled 只覆盖点击瞬间，
    // 不覆盖 await 窗口）时放弃操作并提示，杜绝清空落在用户未选择的文件上
    if (floating.boundPath !== path || floating.ownsRunningTask) {
      discreteMessage.warning('已切换文件，本次清空已取消')
      return
    }
  }
  floating.newSession()
}

// ── 内容 ──
const fileName = computed(() => (floating.boundPath ? baseName(floating.boundPath) : ''))

const bindingTitle = computed(() => {
  const binding = floating.boundAgent
  if (!binding) return ''
  return binding.locked
    ? `按目录「${binding.matchedPrefix}」自动绑定，不可手动切换`
    : '当前文件未匹配目录映射，使用通用代理'
})

/** 选区文本预览的截断长度：域内展示常量（单行预览的省略阈值，与提示词 tooltip 截断是不同语义），
 *  单点定义杜绝组件内多处字面量双写漂移 */
const SELECTION_PREVIEW_MAX_CHARS = C().ui.selectionPreviewMaxChars
const selectionPreview = computed(() => {
  // 先统一换行为空格（单行预览），再经代理对回退截断（与 tooltip 同口径单一实现）
  const text = (floating.selection?.text ?? '').replace(/\n/g, ' ')
  return truncateHead(text, SELECTION_PREVIEW_MAX_CHARS)
})

/** 绑定文件被锁定时禁止发起改写（与主进程 lockViolation 锁定校验同源） */
const fileLocked = computed(() => floating.boundPath !== null && status.isLocked(floating.boundPath))

const inputPlaceholder = computed(() => {
  if (!floating.boundPath) return '打开文件后即可对话'
  // 锁定时输入框已禁用：占位符前置说明原因，避免用户误以为功能故障
  if (fileLocked.value) return '文件已锁定，解除锁定后可对话'
  if (floating.selection) return '针对选中内容下达指令，如"让这段对话更口语化"'
  // 绑定代理有可用技能时提示斜杠入口（与右侧面板 ChatInput placeholder 同口径）
  const skillHint = floating.skillsForAgent.length ? '，输入 / 可调用技能' : ''
  return `与${floating.boundAgent?.label ?? '写作助手'}讨论当前文件${skillHint}`
})

const canSend = computed(() => Boolean(floating.boundPath) && inputText.value.trim().length > 0)

/** 发送前置守卫（互斥占用 + 文件锁定）：全部发送入口共用，拒绝时均有可见反馈；返回是否放行 */
function guardSend(): boolean {
  if (floating.hasActiveTask) {
    // 他文件任务占用主进程单任务互斥：给出可见反馈，避免点击无响应；
    // 本文件任务运行中也给反馈（输入框可继续打字，但浮窗没有排队车道）
    discreteMessage.warning(floating.ownsRunningTask ? C().uiMessages.aiMutexEntry : C().uiMessages.aiMutexBusy)
    return false
  }
  if (fileLocked.value) {
    discreteMessage.warning(C().uiMessages.fileLockedEditRefused)
    return false
  }
  return true
}

async function handleSend() {
  if (!guardSend()) return
  const submitted = inputText.value
  const path = floating.boundPath
  if (await floating.send(submitted)) {
    if (inputText.value === submitted && floating.boundPath === path) inputText.value = ''
  }
}

/** 消息列表入口（重试/快捷发送）与 handleSend 同口径过公共守卫，杜绝直连 store 绕过 */
function handleQuickSend(text: string) {
  if (!guardSend()) return
  // plain：空态快捷建议是预设提示词，不得携带当前选区/派生 rewrite（点击建议 ≠ 改写选区）
  void floating.send(text, { plain: true })
}

function handleRetry(message: ChatMessage) {
  if (!guardSend()) return
  floating.retryMessage(message)
}

function handleEnter(event: KeyboardEvent) {
  if (event.shiftKey) return
  // IME 输入法合成中的 Enter 不应发送（与右侧面板输入区一致）
  if (isImeComposing(event)) return
  event.preventDefault()
  void handleSend()
}

/** 快捷操作：把配置的提示词模板实例化（{selection} → 选中文本）后发送。
 *  与选区工具栏/右键菜单同一条链路（store.runSelectionAction）：一轮快捷动作 = 一次全新的使用，
 *  上一轮的对话与状态不残留；浮窗已开着时也照常开跑，不需先关再开 */
function runAction(action: SelectionActionConfig) {
  const selected = floating.selection
  if (!selected) return
  if (!guardSend()) return
  const prompt = instantiatePrompt(action.prompt, selected.text)
  void floating.runSelectionAction(prompt, selected)
}

function clearSelection() {
  floating.setSelection(null)
}
</script>

<style scoped>
.floating-assistant {
  position: fixed;
  z-index: var(--ink-z-modal);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--ink-line-strong);
  border-radius: var(--ink-radius-lg);
  background: var(--ink-panel-raised);
  box-shadow: var(--ink-float-shadow);
  backdrop-filter: blur(var(--ink-panel-blur));
}

.dock-header {
  display: flex;
  min-height: 38px;
  flex: 0 0 auto;
  align-items: center;
  justify-content: space-between;
  padding: 0 var(--ink-sp-2) 0 var(--ink-sp-3);
  border-bottom: 1px solid var(--ink-line);
  background: var(--ink-panel-sub);
  cursor: move;
  user-select: none;
}
.dock-title { display: inline-flex; min-width: 0; align-items: center; gap: var(--ink-sp-2); color: var(--ink-text); font-size: var(--ink-fs-sm); font-weight: 700; white-space: nowrap; }
.dock-title .n-icon { color: var(--ink-accent); }
.dock-header-actions { display: flex; align-items: center; gap: var(--ink-sp-0); }
.dock-btn { display: grid; width: 26px; height: 26px; place-items: center; border: 0; border-radius: var(--ink-radius-sm); background: transparent; color: var(--ink-text-sub); cursor: pointer; }
.dock-btn:hover { background: var(--ink-surface-hover); color: var(--ink-accent); }
.dock-btn:disabled { color: var(--ink-text-disabled); cursor: not-allowed; }

.dock-binding {
  display: flex;
  min-height: 32px;
  flex: 0 0 auto;
  align-items: center;
  gap: var(--ink-sp-2);
  padding: var(--ink-sp-1) var(--ink-sp-3);
  border-bottom: 1px solid var(--ink-line);
  background: var(--ink-panel-sub);
}
.bound-file { display: inline-flex; min-width: 0; align-items: center; gap: var(--ink-sp-1); overflow: hidden; color: var(--ink-text); font-size: var(--ink-fs-xs); font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }
.bound-agent { display: inline-flex; flex: 0 0 auto; align-items: center; gap: var(--ink-sp-1); padding: var(--ink-sp-0) var(--ink-sp-2); border-radius: var(--ink-radius-pill); background: var(--ink-accent-soft); color: var(--ink-accent); font-size: var(--ink-fs-micro); font-weight: 600; }
.bound-agent.fallback { background: var(--ink-surface-warning); color: var(--ink-warning); }
.binding-hint { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); }

.dock-selection {
  flex: 0 0 auto;
  margin: var(--ink-sp-2) var(--ink-sp-2) 0;
  padding: var(--ink-sp-2) var(--ink-sp-2);
  border: 1px solid var(--ink-accent-line);
  border-radius: var(--ink-radius-md);
  background: var(--ink-accent-soft);
}
.selection-text { margin: 0 0 var(--ink-sp-1); color: var(--ink-text-sub); font-size: var(--ink-fs-xs); line-height: 1.5; }
.selection-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--ink-sp-1); }
.selection-meta { flex: 1 0 100%; color: var(--ink-text-sub); font-size: var(--ink-fs-micro); }
.selection-btn { padding: var(--ink-sp-1) var(--ink-sp-2); border: 1px solid var(--ink-line-strong); border-radius: var(--ink-radius-sm); background: var(--ink-panel-raised); color: var(--ink-text-sub); cursor: pointer; font-size: var(--ink-fs-micro); font-weight: 600; white-space: nowrap; }
.selection-btn.primary-ghost { border-color: var(--ink-accent-line); color: var(--ink-accent); background: transparent; }
.selection-btn.primary-ghost:not(:disabled):hover { background: var(--ink-accent-soft); }
.selection-btn:disabled { opacity: 0.5; cursor: not-allowed; }

.dock-messages { display: flex; min-height: 0; flex: 1; flex-direction: column; overflow: hidden; }

.dock-empty { display: grid; height: 100%; flex: 1; place-content: center; justify-items: center; gap: var(--ink-sp-2); padding: var(--ink-sp-5); color: var(--ink-text-sub); text-align: center; }
/* 基类 .ink-empty-mark（global.scss）提供渐变徽章外观，此处只保留尺寸差异 */
.dock-empty-mark { width: 40px; height: 40px; border-radius: var(--ink-radius-lg); font-size: var(--ink-fs-prose); }
.dock-empty p { margin: 0; font-size: var(--ink-fs-xs); line-height: 1.8; }

.dock-input {
  flex: 0 0 auto;
  padding: var(--ink-sp-2) var(--ink-sp-2) var(--ink-sp-2);
  border-top: 1px solid var(--ink-line);
  background: var(--ink-panel-raised);
}
.dock-input :deep(.n-input__textarea-el) {
  border-radius: var(--ink-radius-md);
  background: var(--ink-panel-sub);
  color: var(--ink-text);
  font-size: var(--ink-fs-sm);
  line-height: 1.55;
  resize: none;
}
/* 与 ChatInput 同口径：naive-ui placeholder 覆盖层不看焦点，空值聚焦时光标与提示同屏，聚焦即收起 */
.dock-input :deep(.n-input--focus .n-input__placeholder) { display: none; }
.dock-context-usage {
  margin-bottom: var(--ink-sp-1);
}
.input-actions { display: flex; justify-content: flex-end; margin-top: var(--ink-sp-2); }

/* ── 右下角缩放手柄 ── */
.dock-resize {
  position: absolute;
  right: 0;
  bottom: 0;
  width: 22px;
  height: 22px;
  cursor: nwse-resize;
  user-select: none;
  touch-action: none;
  background:
    linear-gradient(135deg,
      transparent 0 50%,
      var(--ink-text-disabled) 50% calc(50% + 1.5px),
      transparent calc(50% + 1.5px) 68%,
      var(--ink-text-disabled) 68% calc(68% + 1.5px),
      transparent calc(68% + 1.5px) 86%,
      var(--ink-text-disabled) 86% calc(86% + 1.5px),
      transparent calc(86% + 1.5px) 100%);
  border-bottom-right-radius: var(--ink-radius-lg);
  opacity: 0.8;
  transition: opacity var(--ink-duration-fast);
}
.floating-assistant:hover .dock-resize,
.dock-resize:hover { opacity: 1; }
</style>
