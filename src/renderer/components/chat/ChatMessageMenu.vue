<template>
  <!-- 消息操作右键菜单：Teleport 到 body——消息列表是 overflow:auto 滚动容器，
       fixed 定位的菜单留在此容器内会随滚动吸附/被祖先层叠上下文裁剪 -->
  <Teleport to="body">
    <div
      v-if="open"
      ref="menuRef"
      class="chat-message-menu ink-context-menu"
      role="menu"
      :aria-label="menuAria"
      :style="{ left: `${position.x}px`, top: `${position.y}px` }"
      @click.stop
      @contextmenu.prevent
      @keydown="handleMenuKeydown"
    >
      <button
        v-for="item in items"
        :key="item.key"
        type="button"
        role="menuitem"
        :disabled="item.disabled === true"
        :title="item.title"
        :data-testid="item.testid"
        @click="emit('select', item.key)"
      >
        {{ item.label }}
      </button>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { C } from '@shared/app-config'
import { registerEscapeLayer } from '../../utils/escape-layers'
import type { ChatMenuActionKey, ChatMessageMenuItem } from './message-menu-items'

interface Props {
  open: boolean
  /** 右键落点（clientX/clientY）；菜单据此做视口钳制 */
  x: number
  y: number
  items: ChatMessageMenuItem[]
  /** 菜单无障碍名（aria-label，文案真源 ui.chatMessageActions.menuAria） */
  menuAria: string
}

const props = defineProps<Props>()

const emit = defineEmits<{
  select: [key: ChatMenuActionKey]
  close: []
}>()

// 视口钳制（尺寸预估真源 constants ui.chatMessageActions）：贴近视口右/下缘时回退到贴边，
// 下限统一最小边距（窄视口下 innerWidth - 预估宽为负，会把菜单推出视口左侧）
const position = computed(() => {
  const ui = C().ui.chatMessageActions
  return {
    x: Math.max(ui.menuViewportMarginPx, Math.min(props.x, window.innerWidth - ui.menuEstimatedWidthPx)),
    y: Math.max(ui.menuViewportMarginPx, Math.min(props.y, window.innerHeight - (props.items.length * ui.menuItemHeightPx + ui.menuViewportMarginPx * 2))),
  }
})

// Escape 走仲裁栈层（菜单可见时消费按键，一次一键只关这一层）；
// 层随 open 起落注册与注销，常驻注册会让「无可关」的菜单层挡住下层浮层
const menuRef = ref<HTMLElement | null>(null)
/** 菜单打开前的焦点所有者：关闭后归还（Shift+F10/菜单键打开时焦点仍在消息上） */
let opener: HTMLElement | null = null
const menuButtons = (): HTMLElement[] =>
  Array.from(menuRef.value?.querySelectorAll<HTMLElement>('button:not(:disabled)') ?? [])
let unregisterEscape: (() => void) | null = null
watch(() => props.open, open => {
  if (open) {
    opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    unregisterEscape = registerEscapeLayer(() => {
      emit('close')
      return true
    })
    // 键盘打开（Shift+F10）后焦点必须进菜单，方向键与 Enter 才能操作；
    // 鼠标右键打开时同样聚焦首个可用项（不改变视觉，键盘用户不会落在页面背后）
    void nextTick(() => menuButtons()[0]?.focus())
  } else {
    unregisterEscape?.()
    unregisterEscape = null
    // 只在焦点随菜单卸载丢失时归还：点击其它控件导致的关闭由用户的新目标持有焦点
    const focusLost = document.activeElement === null || document.activeElement === document.body
    if (focusLost && opener?.isConnected) opener.focus()
    opener = null
  }
}, { immediate: true })

/** role=menu 键盘契约：↑↓/Home/End 在可用项间循环移动，Esc 由仲裁层关闭 */
function handleMenuKeydown(event: KeyboardEvent): void {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  const items = menuButtons()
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
onUnmounted(() => {
  unregisterEscape?.()
  unregisterEscape = null
})

// 点击其他区域关闭：约定依赖模板中菜单容器的 @click.stop——
// 菜单内部可点击元素不得移除该阻断，否则 document 监听会误判为外部点击而关闭菜单
function handleDocumentClick(): void {
  if (props.open) emit('close')
}
onMounted(() => {
  document.addEventListener('click', handleDocumentClick)
  // fixed 菜单坐标只算一次：用户滚轮/视口变化后关闭，避免菜单悬在与目标消息无关的位置；
  // 流式自动滚动（scroll 事件）不算用户操作，不得把正在查看的右键菜单关掉
  document.addEventListener('wheel', handleDocumentClick, { capture: true, passive: true })
  window.addEventListener('resize', handleDocumentClick)
})
onUnmounted(() => {
  document.removeEventListener('click', handleDocumentClick)
  document.removeEventListener('wheel', handleDocumentClick, true)
  window.removeEventListener('resize', handleDocumentClick)
})
</script>
