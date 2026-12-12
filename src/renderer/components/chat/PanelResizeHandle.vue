<!-- 对话面板左缘宽度拖拽手柄：右侧对话框（小说工作台右栏 / 列表窗全局助手）共用同一实现。
     命中条比视觉宽（视觉 5px、命中 11px），hover/拖拽高亮，方向键步进 + Home 复位缺省，
     aria 与角色同「分隔器」语义（可聚焦、可键盘调整）。宽度值与围栏由 usePanelWidth 提供，
     本组件只负责手柄自身的几何与事件落点。 -->
<template>
  <div
    class="panel-resize-handle"
    :class="{ 'is-dragging': dragging }"
    role="separator"
    aria-orientation="vertical"
    tabindex="0"
    :aria-label="ariaLabel"
    :aria-valuenow="Math.round(width)"
    :aria-valuemin="minWidth"
    :aria-valuemax="maxWidth"
    :data-testid="testid"
    @mousedown.prevent="emit('drag', $event)"
    @keydown="emit('key', $event)"
  />
</template>

<script setup lang="ts">
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'

const props = defineProps<{
  /** 当前宽度（与 aria-valuenow 同源，供读屏播报） */
  width: number
  minWidth: number
  /** 当前可用上限（视口/另一侧宽度推导；读屏据此播报可调范围） */
  maxWidth: number
  dragging: boolean
  /** 无障碍名：说明调的是哪一侧（AI 助手栏 / 全局助手） */
  label: string
  testid?: string
}>()

const emit = defineEmits<{ drag: [event: MouseEvent]; key: [event: KeyboardEvent] }>()

const ariaLabel = replacePlaceholder(C().ui.chatPanelUi.resizeHandleAria, '{label}', props.label)
</script>

<style scoped>
/* 命中条：视觉 5px + ::after 扩展到 11px（与 EditorLayout .resize-handle 同款几何） */
.panel-resize-handle {
  position: relative;
  /* 手柄宽读 --ink-panel-handle-width：由宿主按 constants ui.workspaceLayout.handleWidth
     经 :style 注入（EditorLayout 工作空间根 / GlobalAssistantPanel 面板），CSS 侧不留字面量 */
  width: var(--ink-panel-handle-width);
  min-width: var(--ink-panel-handle-width);
  flex-shrink: 0;
  cursor: col-resize;
  z-index: var(--ink-z-sticky);
  background: transparent;
  transition: background var(--ink-duration-fast);
}
.panel-resize-handle:hover,
.panel-resize-handle.is-dragging { background: var(--ink-primary); }
.panel-resize-handle:focus-visible {
  outline: 2px solid var(--ink-primary);
  outline-offset: -2px;
}
.panel-resize-handle::after {
  content: '';
  position: absolute;
  inset: 0 -3px;
}
</style>