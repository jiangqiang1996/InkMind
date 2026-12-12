<template>
  <div ref="wrapperRef" class="outline-wrapper" :class="{ 'is-expanded': expanded }" @mouseenter="onHover" @mouseleave="onLeave">
    <!-- Collapsed indicator -->
    <button
      v-if="!expanded"
      class="outline-indicator"
      :title="`大纲 (${headings.length} 个标题)`"
      @click="expandOutline"
    >
      <span class="indicator-icon">§</span>
      <span class="indicator-count">{{ headings.length }}</span>
    </button>

    <!-- Expanded panel -->
    <aside v-else class="outline-panel">
      <header class="outline-header">
        <span class="outline-title">大纲</span>
        <span class="outline-count">{{ headings.length }}</span>
        <button class="outline-close" title="折叠大纲" @click="collapseOutline">
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
            <path d="M3 3l8 8M11 3l-8 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
          </svg>
        </button>
      </header>
      <div class="outline-body">
        <ul class="outline-list">
          <li
            v-for="heading in headings"
            :key="heading.line"
            class="outline-item"
            :class="{ 'is-active': activeLine === heading.line }"
            :style="{ paddingLeft: (heading.level - 1) * OUTLINE_INDENT_STEP_PX + OUTLINE_INDENT_BASE_PX + 'px' }"
            tabindex="0"
            role="button"
            @click="emit('scrollToLine', heading.line)"
            @keydown.enter.prevent="emit('scrollToLine', heading.line)"
            @keydown.space.prevent="emit('scrollToLine', heading.line)"
          >
            <span class="outline-bullet" :class="`level-${heading.level}`">{{ '#'.repeat(heading.level) }}</span>
            <span class="outline-text">{{ heading.text }}</span>
          </li>
        </ul>
      </div>
    </aside>
  </div>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { C } from '@shared/app-config'
import { useEscapeClose } from '../../composables/useEscapeClose'

interface OutlineHeading {
  level: number
  text: string
  line: number
}

const props = defineProps<{
  headings: OutlineHeading[]
  activeLine: number
}>()

const emit = defineEmits<{
  scrollToLine: [line: number]
}>()
// 大纲层级缩进（px）：真源 defaults/constants.json ui.outlineIndent*（14px 步长不在 --ink-sp-* 梯度内）
const OUTLINE_INDENT_STEP_PX = C().ui.outlineIndentStepPx
const OUTLINE_INDENT_BASE_PX = C().ui.outlineIndentBasePx
// 鼠标移出后自动折叠延时（毫秒）：留足移回悬停区的窗口，避免抖动折叠（真源 constants editor.outlineCollapseDelayMs）
const OUTLINE_COLLAPSE_DELAY_MS = C().editor.outlineCollapseDelayMs

const expanded = ref(false)
const wrapperRef = ref<HTMLElement | null>(null)
let hoverTimer: ReturnType<typeof setTimeout> | null = null

// 键盘激活（Enter/Space 触发的 click，detail === 0）会销毁被聚焦的按钮，焦点跌回 body 丢失键盘上下文：
// nextTick 把焦点移入新界面（与定时器折叠路径的 contains(activeElement) 守卫对称保护）。
// 鼠标点击（detail >= 1）不移焦：焦点落入面板会使 onLeave 的折叠守卫恒跳过，鼠标用户面板永不自动收起
function expandOutline(event: MouseEvent) {
  expanded.value = true
  if (event.detail === 0) nextTick(() => wrapperRef.value?.querySelector<HTMLElement>('.outline-close')?.focus())
}

function collapse(refocus: boolean): void {
  expanded.value = false
  if (refocus) nextTick(() => wrapperRef.value?.querySelector<HTMLElement>('.outline-indicator')?.focus())
}

function collapseOutline(event: MouseEvent) {
  collapse(event.detail === 0)
}

// Esc 退一层：面板展开时注册关闭层（焦点在标题项上时也能收起，不会落到宿主兜底层去关别的标签）
useEscapeClose(() => expanded.value, () => collapse(true))

function onHover() {
  if (hoverTimer) clearTimeout(hoverTimer)
}

function onLeave() {
  // 鼠标移出后经 OUTLINE_COLLAPSE_DELAY_MS 自动折叠
  if (expanded.value) {
    hoverTimer = setTimeout(() => {
      // 先清句柄：焦点在面板内跳过折叠时不能留下已触发的陈旧 id，否则之后焦点移出
      // 而鼠标未再次移出，面板再也不会自动收起。
      hoverTimer = null
      // 焦点在面板内（键盘用户 Tab 浏览标题项等）时跳过折叠：v-else 销毁面板会把焦点跌回 body，
      // 丢失键盘上下文
      if (wrapperRef.value?.contains(document.activeElement)) return
      expanded.value = false
    }, OUTLINE_COLLAPSE_DELAY_MS)
  }
}

// 光标移动导致激活标题变化时，把激活项滚入可视区（面板折叠时不处理；block:'nearest' 已可见则不滚动）
watch(() => props.activeLine, () => {
  if (!expanded.value) return
  void nextTick(() => {
    wrapperRef.value?.querySelector<HTMLElement>('.outline-item.is-active')?.scrollIntoView({ block: 'nearest' })
  })
})

onBeforeUnmount(() => {
  if (hoverTimer) clearTimeout(hoverTimer)
})
</script>

<style scoped>
.outline-wrapper {
  position: absolute;
  top: var(--ink-sp-2);
  right: var(--ink-sp-2);
  /* 面板悬浮于编辑区之上；沿用 Z-index scale 的 sticky 层级（variables.scss 约定禁止写死数字） */
  z-index: var(--ink-z-sticky);
  display: flex;
  flex-direction: column;
  align-items: flex-end;
}

/* ── Collapsed indicator ── */
.outline-indicator {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 44px;
  border: 1px solid var(--ink-border);
  border-radius: var(--ink-radius-sm);
  background: var(--ink-surface-glass-strong);
  color: var(--ink-text-sub);
  cursor: pointer;
  font-size: var(--ink-fs-sm);
  transition: all var(--ink-duration-fast) var(--ink-ease-out);
  backdrop-filter: blur(var(--ink-panel-blur));
  box-shadow: var(--ink-shadow-xs);
}
.outline-indicator:hover {
  border-color: var(--ink-primary);
  color: var(--ink-accent);
  box-shadow: var(--ink-shadow-sm);
}
.indicator-icon {
  font: var(--ink-fs-lg)/1 var(--ink-font-serif);
  font-weight: 700;
  margin-bottom: 1px;
}
.indicator-count {
  font: var(--ink-fs-micro)/1 var(--ink-font-mono);
  font-weight: 600;
}

/* ── Expanded panel ── */
.outline-panel {
  width: min(200px, calc(100vw - 32px));
  max-height: min(420px, calc(100vh - 180px));
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--ink-border);
  border-radius: var(--ink-radius-md);
  background: var(--ink-surface-glass-strong);
  backdrop-filter: blur(var(--ink-panel-blur));
  box-shadow: var(--ink-shadow-md);
  animation: ink-outline-slide-in var(--ink-duration-base) var(--ink-ease-out);
}

@keyframes ink-outline-slide-in {
  from {
    opacity: 0;
    transform: translateX(12px) scale(0.96);
  }
  to {
    opacity: 1;
    transform: translateX(0) scale(1);
  }
}

.outline-header {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-2);
  padding: var(--ink-sp-2) var(--ink-sp-2);
  border-bottom: 1px solid var(--ink-border-light);
  flex-shrink: 0;
}
.outline-title {
  font-size: var(--ink-fs-sm);
  font-weight: 700;
  color: var(--ink-text);
  flex: 1;
}
.outline-count {
  font: var(--ink-fs-micro)/1 var(--ink-font-mono);
  color: var(--ink-text-disabled);
  padding: var(--ink-sp-0) var(--ink-sp-1);
  border-radius: var(--ink-radius-micro);
  background: var(--ink-bg-sub);
}
.outline-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border: none;
  border-radius: var(--ink-radius-xs);
  background: transparent;
  color: var(--ink-text-sub);
  cursor: pointer;
  flex-shrink: 0;
}
.outline-close:hover {
  background: var(--ink-surface-hover);
  color: var(--ink-text);
}

.outline-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: var(--ink-sp-1) 0;
}

.outline-list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.outline-item {
  display: flex;
  align-items: center;
  gap: var(--ink-sp-2);
  padding: var(--ink-sp-1) var(--ink-sp-2);
  cursor: pointer;
  font-size: var(--ink-fs-sm);
  line-height: 1.5;
  color: var(--ink-text-sub);
  border-left: 2px solid transparent;
  transition: all var(--ink-duration-fast) var(--ink-ease-out);
  white-space: nowrap;
  overflow: hidden;
}
.outline-item:hover {
  background: var(--ink-surface-hover);
  color: var(--ink-text);
}
.outline-item.is-active {
  background: var(--ink-surface-tint);
  border-left-color: var(--ink-accent);
  color: var(--ink-accent);
  font-weight: 600;
}

.outline-bullet {
  font: var(--ink-fs-micro)/1 var(--ink-font-mono);
  flex-shrink: 0;
  opacity: 0.5;
}
.outline-bullet.level-1 { color: var(--ink-accent); }
.outline-bullet.level-2 { color: var(--ink-primary); }
.outline-bullet.level-3 { color: var(--ink-warning); }
.outline-bullet.level-4 { color: var(--ink-success); }
.outline-bullet.level-5 { color: var(--ink-text-sub); }
.outline-bullet.level-6 { color: var(--ink-text-disabled); }

.outline-text {
  overflow: hidden;
  text-overflow: ellipsis;
}

/* Scrollbar */
.outline-body::-webkit-scrollbar {
  width: 4px;
}
.outline-body::-webkit-scrollbar-track {
  background: transparent;
}
.outline-body::-webkit-scrollbar-thumb {
  border-radius: var(--ink-sp-0);
  /* 滚动条拇指色走全局令牌（与 global.scss *::-webkit-scrollbar-thumb 同源，暗色自动跟随） */
  background: var(--ink-scroll-thumb);
  background-clip: padding-box;
}
.outline-body::-webkit-scrollbar-thumb:hover {
  background: var(--ink-scroll-thumb);
  filter: brightness(1.3);
  background-clip: padding-box;
}
</style>