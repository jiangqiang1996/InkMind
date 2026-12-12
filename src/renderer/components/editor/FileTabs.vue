<template>
  <div ref="tablistRef" class="file-tabs" role="tablist" aria-label="文件标签页" @keydown="handleTablistKeydown">
    <!-- 每个标签 = tablist 的一个子槽（.file-tab-slot）；role=tab 与关闭钮分列其下：
         role=tab 内不得嵌可聚焦后代（ARIA 违规），关闭钮必须是 tab 的兄弟节点 -->
    <div
      v-for="tab in tabs"
      :key="tab.id"
      :class="['file-tab-slot', { active: tab.id === activeId, 'drag-over': dragOverId === tab.id }]"
      :data-tab-id="tab.id"
      @dragover.prevent="handleDragOver($event, tab.id)"
      @drop="handleDrop($event, tab.id)"
      @dragleave="handleDragLeave($event, tab.id)"
    >
      <div
        :class="['file-tab', { active: tab.id === activeId }]"
        role="tab"
        :tabindex="tab.id === activeId ? 0 : -1"
        draggable="true"
        :aria-selected="tab.id === activeId"
        :aria-label="`${tab.name}${tab.dirty ? '，有未保存修改' : ''}`"
        @click="handleClick(tab.id)"
        @mousedown="handleMouseDown($event, tab.id)"
        @auxclick="handleAuxClick($event, tab.id)"
        @keydown.enter.prevent="handleClick(tab.id)"
        @keydown.space.prevent="handleClick(tab.id)"
        @contextmenu.prevent.stop="handleContextMenu($event, tab.id)"
        @dragstart="handleDragStart($event, tab.id)"
        @dragend="handleDragEnd"
      >
        <span class="file-tab-dot" v-if="tab.dirty"></span>
        <span v-if="tab.kind === 'diff'" class="file-tab-diff" aria-hidden="true">⇄</span>
        <span v-if="tab.kind === 'image'" class="file-tab-image" aria-hidden="true">🖼</span>
        <span v-if="pinnedIds.has(tab.id)" class="file-tab-pin" title="已固定">📌</span>
        <span class="file-tab-name">{{ tab.name }}</span>
      </div>
      <!-- 关闭钮：原生 button（24×24 命中区，键盘与读屏均原生可用），不落在 role=tab 内 -->
      <button type="button" class="file-tab-close" :aria-label="`关闭 ${tab.name}`" @click.stop="handleClose(tab.id)">
        <n-icon :size="14"><X /></n-icon>
      </button>
    </div>
    <!-- 「无打开文件」空态分支不可达已删除：宿主 EditorCanvas 以 v-else（activeTab 非空）挂载本组件，
         tabs 恒非空；空态画布（canvas-empty-state）由宿主承担 -->
    <!-- 标签页右键菜单：Teleport 到 body——role=menu 及其菜单项若留在 role=tablist 内，
         会破坏 tabs 组合模式的子元素约束（tablist 仅允许 tab），读屏树形结构错乱；
         基类 .ink-context-menu 已是 position:fixed，脱离后视口定位语义不变 -->
    <Teleport to="body">
      <div
        v-if="contextMenu.visible"
        ref="contextMenuRef"
        class="tab-context-menu ink-context-menu"
        role="menu"
        :style="{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }"
        @click.stop
        @keydown="handleContextMenuKeydown"
      >
        <button role="menuitem" @click="emit('close', contextMenu.tabId!); hideContextMenu()">关闭</button>
        <button role="menuitem" :disabled="!hasOther" @click="emit('closeOthers', contextMenu.tabId!); hideContextMenu()">关闭其他</button>
        <button role="menuitem" :disabled="!hasLeft" @click="emit('closeLeft', contextMenu.tabId!); hideContextMenu()">关闭左侧</button>
        <button role="menuitem" :disabled="!hasRight" @click="emit('closeRight', contextMenu.tabId!); hideContextMenu()">关闭右侧</button>
        <button role="menuitem" :disabled="!hasClosable" @click="emit('closeAll'); hideContextMenu()">关闭所有</button>
        <button v-if="contextMenuKind !== 'diff'" role="menuitem" @click="emit('pin', contextMenu.tabId!); hideContextMenu()">{{ pinnedIds.has(contextMenu.tabId!) ? '取消固定' : '固定' }}</button>
        <template v-if="contextMenuKind !== 'diff'">
          <hr class="tab-context-divider" />
          <button role="menuitem" @click="emit('copyPath', contextMenu.tabId!); hideContextMenu()">复制相对路径</button>
          <button role="menuitem" @click="emit('revealInTree', contextMenu.tabId!); hideContextMenu()">在文件树中定位</button>
        </template>
      </div>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, onUnmounted } from 'vue'
import { X } from '@vicons/tabler'
import { useEditorStore, type TabItem } from '../../stores/editor'
import { useContextMenuCoordinator } from '../../composables/useContextMenuCoordinator'
import { isImeComposing } from '../../utils/ime'
import { registerEscapeLayer } from '../../utils/escape-layers'
import { C } from '@shared/app-config'

// 标签形态单一来源 editor store 的 TabItem（删除本地副本）：dirty 由可选放宽改回 store 契约的必需字段，
// 字段增删经编译器传导到宿主（EditorCanvas 直接透传 store.tabs）
type Tab = Pick<TabItem, 'id' | 'name' | 'dirty' | 'kind'>

interface Props {
  tabs: Tab[]
  activeId: string
}
const emit = defineEmits<{
  select: [id: string]
  close: [id: string]
  closeOthers: [id: string]
  closeLeft: [id: string]
  closeRight: [id: string]
  closeAll: []
  reorder: [fromId: string, toId: string]
  pin: [id: string]
  copyPath: [id: string]
  revealInTree: [id: string]
}>()
const props = defineProps<Props>()

// 固定状态由编辑器 store 统一持有（与拖拽排序、批量关闭共享同一事实源）
const editor = useEditorStore()
const pinnedIds = computed(() => editor.pinnedIds)
/** 关闭所有只作用于未固定标签：全部固定时为可点但无动作的死入口，菜单项据此禁用 */
const hasClosable = computed(() => props.tabs.some(tab => !pinnedIds.value.has(tab.id)))
const draggedTabId = ref<string | null>(null)
const dragOverId = ref<string | null>(null)
const tablistRef = ref<HTMLElement | null>(null)

// 漫游 tabindex（ARIA tabs 模式）：方向键在标签间循环移动焦点并激活，Home/End 跳至首尾；
// 导航以 DOM 顺序为准（v-for 顺序即 tabs 数组顺序，pinned 排序语义由上游维持，此处不重排）。
// IME 组合期方向键用于候选词导航，同款守卫不误切标签（与 Escape 处理一致）
function handleTablistKeydown(event: KeyboardEvent) {
  const key = event.key
  if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home' && key !== 'End') return
  if (isImeComposing(event)) return
  const root = tablistRef.value
  if (!root || props.tabs.length === 0) return
  // 槽位是标签身份（data-tab-id）的唯一承载者：role=tab 与关闭钮都是它的子节点。
  // 旧实现从 role=tab 元素上读 dataset.tabId（恒 undefined）→ 防焦点后直接 return，方向键从未生效
  const slots = Array.from(root.querySelectorAll<HTMLElement>('.file-tab-slot[data-tab-id]'))
  const focusedSlotId = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('[data-tab-id]')?.dataset.tabId
  const focusedIdx = focusedSlotId ? slots.findIndex(slot => slot.dataset.tabId === focusedSlotId) : -1
  if (focusedIdx === -1) return
  const count = slots.length
  let targetIdx: number
  if (key === 'Home') targetIdx = 0
  else if (key === 'End') targetIdx = count - 1
  else targetIdx = (focusedIdx + (key === 'ArrowRight' ? 1 : -1) + count) % count
  event.preventDefault()
  const targetId = slots[targetIdx]?.dataset.tabId
  if (!targetId) return
  emit('select', targetId)
  // 激活后 activeId 更新，漫游 tabindex 使新活动项可聚焦；按 data-tab-id 重查槽再取其 role=tab
  // 子元素聚焦（槽本身不可聚焦），防列表变动后索引失效
  void nextTick(() => {
    const slot = root.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(targetId)}"]`)
    ;(slot?.querySelector<HTMLElement>('[role="tab"]') ?? slot)?.focus()
  })
}

// 拖拽/按下路径先收起右键菜单：菜单开启时拖拽标签重排后，菜单项启用状态（关闭左侧/右侧等
// 按位置计算）按旧顺序短暂不符；与 handleClose、中键关闭同口径。mousedown/dragstart 均不经过
// document click 监听（中键只派发 auxclick），必须在此显式收起
const handleMouseDown = (event: MouseEvent, _id: string) => {
  if (contextMenu.value.visible) hideContextMenu()
  // 中键按下阻止自动滚动（Chromium 的中键 autoscroll）；关闭动作在 auxclick（松开）执行，
  // 与浏览器标签页一致——按下即关会让误触中键无法通过移动指针取消
  if (event.button === 1) event.preventDefault()
}

/** 中键关闭（松开时触发）：与关闭按钮同一条 emit('close') 链路，脏文件仍走宿主确认 */
const handleAuxClick = (event: MouseEvent, id: string) => {
  if (event.button !== 1) return
  event.preventDefault()
  hideContextMenu()
  emit('close', id)
}

const handleDragStart = (event: DragEvent, id: string) => {
  if (contextMenu.value.visible) hideContextMenu()
  if (!event.dataTransfer) return
  draggedTabId.value = id
  event.dataTransfer.effectAllowed = 'move'
  event.dataTransfer.setData('text/plain', id)
}

// 固定区与未固定区不可互相穿插（store.reorderTabs 同口径静默拒绝）：
// 跨区拖拽不显示 drag-over 高亮、不派发 reorder，避免「有高亮却无效果」的误导
function canReorderBetween(fromId: string, toId: string): boolean {
  return pinnedIds.value.has(fromId) === pinnedIds.value.has(toId)
}

const handleDragOver = (_event: DragEvent, id: string) => {
  const fromId = draggedTabId.value
  if (fromId && fromId !== id && canReorderBetween(fromId, id)) {
    dragOverId.value = id
  }
}

const handleDragLeave = (event: DragEvent, id: string) => {
  // 指针在标签内部子元素间移动会反复触发 dragleave：仅当真正离开本标签时清除高亮。
  // currentTarget 类型为 EventTarget | null（事件派发完毕等边缘时序可为 null），守卫后访问
  const related = event.relatedTarget as Node | null
  const current = event.currentTarget as HTMLElement | null
  if (related && current?.contains(related)) return
  if (dragOverId.value === id) dragOverId.value = null
}

const handleDrop = (event: DragEvent, id: string) => {
  event.preventDefault()
  dragOverId.value = null
  const fromId = draggedTabId.value
  if (fromId && fromId !== id && canReorderBetween(fromId, id)) {
    emit('reorder', fromId, id)
  }
}

const handleDragEnd = () => {
  draggedTabId.value = null
  dragOverId.value = null
}


const contextMenu = ref<{ visible: boolean; x: number; y: number; tabId: string | null }>({ visible: false, x: 0, y: 0, tabId: null })
/** 菜单根与打开前的焦点所有者：键盘打开后焦点进菜单，关闭时只在焦点丢失时归还 */
const contextMenuRef = ref<HTMLElement | null>(null)
let contextMenuOpener: HTMLElement | null = null

function hideContextMenu() {
  contextMenu.value.visible = false
}
watch(() => contextMenu.value.visible, (visible, wasVisible) => {
  if (visible || !wasVisible) return
  const opener = contextMenuOpener
  contextMenuOpener = null
  if (!opener || !opener.isConnected) return
  // 点击其它控件导致的关闭由用户的新目标持有焦点；仅当焦点随菜单卸载丢失时归还
  if (document.activeElement === null || document.activeElement === document.body) opener.focus()
})

/** role=menu 键盘契约：↑↓/Home/End 在可用项间移动（禁用项跳过），Enter/Space 由原生按钮触发 */
function handleContextMenuKeydown(event: KeyboardEvent): void {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  const items = Array.from(contextMenuRef.value?.querySelectorAll<HTMLElement>('button:not(:disabled)') ?? [])
  if (items.length === 0) return
  event.preventDefault()
  const current = items.indexOf(document.activeElement as HTMLElement)
  let next: number
  if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = items.length - 1
  else if (event.key === 'ArrowDown') next = current < 0 ? 0 : (current + 1) % items.length
  else next = current < 0 ? items.length - 1 : (current - 1 + items.length) % items.length
  items[next]?.focus()
}
// 菜单互斥：其他区域右键菜单打开时关闭本菜单
const menuCoordinator = useContextMenuCoordinator(hideContextMenu)

const hasOther = computed(() => props.tabs.some(tab => tab.id !== contextMenu.value.tabId && !pinnedIds.value.has(tab.id)))
const contextMenuKind = computed(() => props.tabs.find(t => t.id === contextMenu.value.tabId)?.kind ?? 'file')
/** 批量关闭的可达目标只算未固定标签：固定标签会被 store 保留，用纯数量判断会让
 *  「关闭其他/左侧/右侧」在目标全是固定标签时仍可点击，点了却什么都不发生 */
const hasLeft = computed(() => {
  if (!contextMenu.value.tabId) return false
  const index = props.tabs.findIndex(t => t.id === contextMenu.value.tabId)
  return index > 0 && props.tabs.slice(0, index).some(t => !pinnedIds.value.has(t.id))
})
const hasRight = computed(() => {
  if (!contextMenu.value.tabId) return false
  const idx = props.tabs.findIndex(t => t.id === contextMenu.value.tabId)
  // 锚点已不在标签列表（陈旧 tabId）时禁用：findIndex 为 -1 时 -1 < length-1 恒真会误放行「关闭右侧」
  return idx !== -1 && props.tabs.slice(idx + 1).some(t => !pinnedIds.value.has(t.id))
})

const handleClick = (id: string) => {
  emit('select', id)
}

const handleClose = (id: string) => {
  // 关闭图标 @click.stop 阻断冒泡，document 级监听收不到该点击：
  // 先主动收起菜单，避免菜单停留且 tabId 陈旧后误派发「关闭其他/固定」等事件
  hideContextMenu()
  emit('close', id)
  // 关闭钮随标签卸载会把焦点丢给 body（键盘用户要从头 Tab）：等 DOM 结算后若无别的焦点
  // （脏标签确认框会自己抢焦点），把焦点交给新的活动标签
  void nextTick(() => {
    if (document.activeElement && document.activeElement !== document.body) return
    tablistRef.value?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus()
  })
}

// 锚点标签可经 Ctrl+W/批量关闭等程序化路径消失（无 click 事件可拦截，且 store.closeTab 原地 splice
// 不换数组引用）：以「锚点是否存在」为 watch 源（getter 内迭代 tabs 即追踪增删），消失时自动收起菜单，
// 杜绝陈旧 tabId 误派发「关闭/固定」等操作
watch(
  () => contextMenu.value.tabId !== null && props.tabs.some(t => t.id === contextMenu.value.tabId),
  anchorExists => {
    if (!anchorExists && contextMenu.value.visible) hideContextMenu()
  }
)

// 右键菜单视口钳制的预估尺寸：真源在 defaults/constants.json editor 段（与 .tab-context-menu 约 9 项 + 分隔线的实际高度同步）。
// 钳制下限统一 C().editor.contextMenuViewportMargin（EditorCanvas 同源）：窄视口下 innerWidth - 预估宽为负，
// 会把菜单推出视口左侧
function handleContextMenu(event: MouseEvent, tabId: string) {
  contextMenuOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null
  menuCoordinator.open()
  contextMenu.value = {
    visible: true,
    x: Math.max(C().editor.contextMenuViewportMargin, Math.min(event.clientX, window.innerWidth - C().editor.fileTabsMenuEstimatedWidth)),
    y: Math.max(C().editor.contextMenuViewportMargin, Math.min(event.clientY, window.innerHeight - C().editor.fileTabsMenuEstimatedHeight)),
    tabId
  }
  // 键盘触发的 contextmenu（Shift+F10/菜单键）clientX/Y 为 0：以标签矩形为锚，
  // 否则菜单出现在窗口左上角、与用户当前焦点无关
  if (event.clientX === 0 && event.clientY === 0) {
    const rect = (event.currentTarget instanceof HTMLElement ? event.currentTarget : null)?.getBoundingClientRect()
    if (rect) {
      contextMenu.value.x = Math.max(C().editor.contextMenuViewportMargin, Math.min(rect.left, window.innerWidth - C().editor.fileTabsMenuEstimatedWidth))
      contextMenu.value.y = Math.max(C().editor.contextMenuViewportMargin, Math.min(rect.bottom, window.innerHeight - C().editor.fileTabsMenuEstimatedHeight))
    }
  }
  // 菜单挂载后把焦点交给首个可用项；焦点留在标签上会让方向键继续移动标签，菜单却仍指向旧目标
  void nextTick(() => {
    contextMenuRef.value?.querySelector<HTMLElement>('button:not(:disabled)')?.focus()
  })
}

// 点击其他区域关闭右键菜单：约定依赖模板中菜单容器的 @click.stop——
// 菜单内部新增可点击元素时必须阻止冒泡，否则 document 监听会误判为外部点击而关闭菜单。
// Escape 走仲裁栈层（菜单可见时消费按键，一次一键只关这一层）
const unregisterEscapeMenu = registerEscapeLayer(() => {
  if (!contextMenu.value.visible) return false
  hideContextMenu()
  return true
})
onMounted(() => {
  document.addEventListener('click', hideContextMenu)
})
onUnmounted(() => {
  document.removeEventListener('click', hideContextMenu)
  unregisterEscapeMenu()
})
</script>

<style scoped>
.file-tabs {
  display: flex;
  min-height: var(--ink-tabstrip-h);
  gap: var(--ink-sp-0);
  overflow-x: auto;
  padding: var(--ink-sp-1) var(--ink-sp-2);
  border-bottom: 1px solid var(--ink-line);
  background: var(--ink-panel-sub);
}
/* 标签栏高度真源 --ink-tabstrip-h：全局 10px 滚动条会吞掉 26% 栏高，局部压到 4px 并收紧拇指内缩 */
.file-tabs::-webkit-scrollbar { height: 4px; }
.file-tabs::-webkit-scrollbar-thumb { border-width: 1px; }
/* 标签槽：role=tab 与关闭钮的共同容器（拖放落点也在槽上）；无背景无边框，只做布局 */
.file-tab-slot { display: flex; max-width: min(240px, 26%); align-items: stretch; border-radius: var(--ink-radius-md); }
.file-tab {
  display: flex;
  min-width: 0;
  flex: 1 1 auto;
  align-items: center;
  gap: var(--ink-sp-1);
  padding: var(--ink-sp-1) var(--ink-sp-2) var(--ink-sp-1) var(--ink-sp-2);
  border: 1px solid transparent;
  border-radius: var(--ink-radius-md) 0 0 var(--ink-radius-md);
  color: var(--ink-text-sub);
  cursor: pointer;
  font-size: var(--ink-fs-sm);
  transition: color var(--ink-duration-fast) var(--ink-ease-out), background var(--ink-duration-fast) var(--ink-ease-out), border-color var(--ink-duration-fast) var(--ink-ease-out);
  white-space: nowrap;
}
.file-tab:hover { background: var(--ink-panel-raised); color: var(--ink-text); }
.file-tab.active {
  border-color: var(--ink-accent-soft);
  background: var(--ink-panel-raised);
  box-shadow: var(--ink-shadow-xs);
  color: var(--ink-text);
}
.file-tab-dot { width: 6px; height: 6px; flex: 0 0 auto; border-radius: 50%; background: var(--ink-accent); }
.file-tab-pin { flex: 0 0 auto; font-size: var(--ink-fs-micro); line-height: 1; }
.file-tab-diff { flex: 0 0 auto; color: var(--ink-error); font-size: var(--ink-fs-xs); line-height: 1; }
.file-tab-image { flex: 0 0 auto; font-size: var(--ink-fs-xs); line-height: 1; }
.file-tab-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.file-tab-close { display: grid; width: 24px; min-height: 24px; flex: 0 0 auto; place-items: center; padding: 0; border: 0; border-radius: 0 var(--ink-radius-md) var(--ink-radius-md) 0; background: transparent; color: var(--ink-text-sub); font: inherit; cursor: pointer; opacity: 0; pointer-events: none; transition: opacity var(--ink-duration-fast) var(--ink-ease-out), background var(--ink-duration-fast) var(--ink-ease-out); }
.file-tab-slot:hover .file-tab-close,
.file-tab-slot.active .file-tab-close { opacity: 1; pointer-events: auto; }
.file-tab-close:hover { background: var(--ink-surface-error); color: var(--ink-error); }
/* 键盘聚焦时关闭按钮默认为 opacity:0 不可见：focus-visible 必须显式呈现，否则焦点落点无法辨识 */
.file-tab-close:focus-visible { opacity: 1; pointer-events: auto; }
/* 触屏没有 hover：非活动标签也必须给出可见关闭入口（鼠标端仍保持悬停显示，视觉更安静） */
@media (hover: none) {
  .file-tab-close { opacity: 0.6; pointer-events: auto; }
}
/* 基类 .ink-context-menu（global.scss）提供容器与菜单项公共样式，此处只保留差异 */
.tab-context-menu { min-width: 166px; }
/* 差异保留：基类未声明 font-family，本菜单项为纯文本按钮须继承界面字体（原 font:inherit 口径） */
.tab-context-menu button { font-family: inherit; }
.tab-context-menu button:disabled { color: var(--ink-text-disabled); cursor: not-allowed; }
.file-tab-slot.drag-over .file-tab {
  border-left: 2px solid var(--ink-accent);
  background: var(--ink-surface-tint);
}
.tab-context-divider {
  margin: var(--ink-sp-1) var(--ink-sp-2);
  border: none;
  border-top: 1px solid var(--ink-line);
}
</style>
