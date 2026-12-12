<template>
  <Teleport to="body">
    <Transition name="selection-bar">
      <div
        v-if="visible && clampedPosition"
        ref="barEl"
        class="selection-ai-bar"
        :style="{ left: `${clampedPosition.x}px`, top: `${clampedPosition.y}px` }"
        role="group"
        aria-label="选区 AI 操作"
        @mousedown.prevent
      >
        <button
          v-for="action in selectionActions"
          :key="action.id"
          type="button"
          :title="tooltipText(action.prompt)"
          @click="emit('customAction', action)"
        >
          {{ action.label }}
        </button>
        <button class="typewriter-action" type="button" title="打开悬浮写作助手并发起润色重写" @click="emit('polish')">
          <span class="typewriter-bolt" aria-hidden="true">⚡</span>润色重写
        </button>
        <span class="selection-divider" />
        <button class="selection-close" type="button" aria-label="关闭 AI 操作" @click="emit('dismiss')">×</button>
      </div>
    </Transition>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import type { SelectionActionConfig } from '@shared/selection-actions'
import { truncateHead } from '../../utils/text-truncate'
import { useSelectionActionsStore } from '../../stores/selectionActions'
import { C } from '@shared/app-config'

const props = defineProps<{
  visible: boolean
  position: { x: number; y: number } | null
}>()

const emit = defineEmits<{
  customAction: [action: SelectionActionConfig]
  /** 润色重写：打开悬浮写作助手并以选区发起预设指令 */
  polish: []
  dismiss: []
}>()

// 视口钳制兜底：工具栏以 translate(-50%, -100%) 定位在选区上方，
// 顶部安全线与底部安全边距取共享常量（与 EditorCanvas 钳制同源，防双端失同步）
// 半宽兜底取共享常量（与 EditorCanvas 首次钳制同源）：渲染后由 ResizeObserver 实测半宽参与钳制，
// 保证按钮较多时两端仍可完整操作
const barEl = ref<HTMLElement | null>(null)
const barHalfWidth = ref(C().editor.selectionBarFallbackHalfWidth)
let barResizeObserver: ResizeObserver | null = null
watch(barEl, el => {
  barResizeObserver?.disconnect()
  barResizeObserver = null
  if (!el) {
    // 元素卸载（栏隐藏）：重置为兜底估值，下次显示前不残留上一实例的实测半宽
    barHalfWidth.value = C().editor.selectionBarFallbackHalfWidth
    return
  }
  barResizeObserver = new ResizeObserver(() => {
    const half = el.getBoundingClientRect().width / 2
    if (half > 0) barHalfWidth.value = half
  })
  barResizeObserver.observe(el)
})
// 视口尺寸响应式承载：窗口缩放/分屏拖拽期间立即重新钳制，不必等下次选区变化
const viewport = ref({ width: window.innerWidth, height: window.innerHeight })
function syncViewport() {
  viewport.value = { width: window.innerWidth, height: window.innerHeight }
}
onMounted(() => window.addEventListener('resize', syncViewport))
onUnmounted(() => {
  window.removeEventListener('resize', syncViewport)
  barResizeObserver?.disconnect()
  barResizeObserver = null
})
const clampedPosition = computed(() => {
  if (!props.position) return null
  const half = barHalfWidth.value
  return {
    x: Math.min(Math.max(props.position.x, half), Math.max(half, viewport.value.width - half)),
    y: Math.min(Math.max(props.position.y, C().editor.selectionBarTopMin), Math.max(C().editor.selectionBarTopMin, viewport.value.height - C().editor.selectionBarBottomMargin)),
  }
})

// 快捷按钮 = 动态配置的"快捷发送固定提示词"（设置面板可增删改排序）
// 配置加载由父组件 EditorCanvas 统一负责（挂载时无条件 load），本组件只读
const selectionActionsStore = useSelectionActionsStore()
const selectionActions = computed(() => selectionActionsStore.selectionActions)

/** 提示词 tooltip 截断：代理对回退防护单一实现（utils/text-truncate），
 *  右键菜单/悬浮窗选区卡片同口径共用 */
function tooltipText(prompt: string): string {
  return truncateHead(prompt, C().selectionActions.tooltipMaxLength)
}
</script>

<style scoped>
.selection-ai-bar {
  position: fixed;
  z-index: var(--ink-z-popover);
  display: flex;
  align-items: center;
  gap: var(--ink-sp-0);
  padding: var(--ink-sp-1);
  border: 1px solid var(--ink-line-strong);
  border-radius: var(--ink-radius-md);
  background: var(--ink-panel-raised);
  box-shadow: var(--ink-shadow-md);
  backdrop-filter: blur(var(--ink-panel-blur));
  transform: translate(-50%, calc(-100% - var(--ink-sp-2)));
  pointer-events: auto;
}
.selection-ai-bar button {
  display: inline-flex;
  align-items: center;
  gap: var(--ink-sp-1);
  height: 28px;
  padding: 0 var(--ink-sp-2);
  border: 0;
  border-radius: var(--ink-radius-sm);
  background: transparent;
  color: var(--ink-text-sub);
  cursor: pointer;
  font-size: var(--ink-fs-sm);
  font-weight: 600;
  white-space: nowrap;
  transition: color var(--ink-duration-fast) var(--ink-ease-out), background var(--ink-duration-fast) var(--ink-ease-out);
}
.selection-ai-bar button:hover { background: var(--ink-surface-hover); color: var(--ink-accent); }
.selection-divider { width: 1px; height: 16px; margin: 0 var(--ink-sp-0); background: var(--ink-border-light); }
.selection-ai-bar .selection-close { width: 28px; padding: 0; font-size: var(--ink-fs-xl); }
.selection-bar-enter-active,
.selection-bar-leave-active { transition: opacity var(--ink-duration-fast) var(--ink-ease-out), transform var(--ink-duration-fast) var(--ink-ease-out); }
/* 退场过渡期间按钮仍可点击但选区已塌缩：点击会静默无效，整栏禁用指针消除该类无反馈交互 */
.selection-bar-leave-active { pointer-events: none; }
.selection-bar-enter-from,
.selection-bar-leave-to { opacity: 0; transform: translate(-50%, calc(-100% + 8px)); }

/* 润色重写快捷入口按钮 */
.typewriter-action {
  position: relative;
  overflow: hidden;
}
.typewriter-action:not(:disabled):hover {
  background: linear-gradient(135deg, var(--ink-accent-soft), var(--ink-surface-gold));
  color: var(--ink-accent);
}
.typewriter-bolt {
  display: inline-block;
  margin-right: var(--ink-sp-0);
  font-size: var(--ink-fs-base);
}
</style>
