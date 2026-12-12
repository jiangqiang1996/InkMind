<template>
  <div
    ref="rootRef"
    class="snip-overlay"
    data-testid="snip-overlay"
    tabindex="0"
    @pointerdown="onRootPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerUp"
    @contextmenu.prevent="cancel"
  >
    <img v-if="imageUrl" ref="imageRef" class="snip-shot" :src="imageUrl" alt="" draggable="false" />

    <template v-if="rect">
      <div class="snip-dim" :style="dimTopStyle" />
      <div class="snip-dim" :style="dimLeftStyle" />
      <div class="snip-dim" :style="dimRightStyle" />
      <div class="snip-dim" :style="dimBottomStyle" />

      <div
        class="snip-selection"
        data-testid="snip-selection"
        :style="selectionStyle"
        @pointerdown.stop="onSelectionPointerDown"
        @dblclick.stop="confirm"
      >
        <span
          v-for="handle in handles"
          :key="handle"
          class="snip-handle"
          :class="`snip-handle-${handle}`"
          :data-handle="handle"
          @pointerdown.stop="onHandlePointerDown($event, handle)"
        />
      </div>
    </template>

    <div class="snip-bar" data-testid="snip-bar" @pointerdown.stop>
      <span class="snip-size">{{ sizeText }}</span>
      <span class="snip-hint">{{ UI.overlayHint }}</span>
      <span v-if="errorText" class="snip-error">{{ errorText }}</span>
      <button type="button" class="snip-btn snip-btn-ghost" data-testid="snip-cancel-btn" @click="cancel">
        {{ UI.cancel }}
      </button>
      <button
        type="button"
        class="snip-btn snip-btn-primary"
        data-testid="snip-confirm-btn"
        :disabled="busy || !canConfirm"
        @click="confirm"
      >
        {{ busy ? UI.confirming : UI.confirm }}
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'
import { bindEscapeDispatcher, registerEscapeLayer } from '@renderer/utils/escape-layers'
import {
  moveSelectionRect,
  normalizeSelectionRect,
  resizeSelectionRect,
  SNIP_RESIZE_HANDLES,
  type SnipResizeHandle,
} from '@shared/snip-geometry'
import type { SnipRect, SnipViewport } from '@shared/types/snip'

const UI = C().snip.ui
const OVERLAY = C().snip.overlay
const handles = SNIP_RESIZE_HANDLES

const rootRef = ref<HTMLElement | null>(null)
const imageRef = ref<HTMLImageElement | null>(null)
const imageUrl = ref('')
const viewport = ref<SnipViewport>({ width: 0, height: 0 })
const rect = ref<SnipRect | null>(null)
const busy = ref(false)
const errorText = ref('')

type Mode = 'none' | 'create' | 'move' | 'resize'
const mode = ref<Mode>('none')
const activePointerId = ref<number | null>(null)
const startPoint = ref({ x: 0, y: 0 })
const startRect = ref<SnipRect | null>(null)
const createAnchor = ref({ x: 0, y: 0 })
const previousRect = ref<SnipRect | null>(null)
const activeHandle = ref<SnipResizeHandle | null>(null)

const dimTopStyle = computed(() => ({
  left: '0px',
  top: '0px',
  width: `${viewport.value.width}px`,
  height: `${Math.max(0, rect.value?.y ?? 0)}px`,
}))
const dimLeftStyle = computed(() => ({
  left: '0px',
  top: `${rect.value?.y ?? 0}px`,
  width: `${Math.max(0, rect.value?.x ?? 0)}px`,
  height: `${rect.value?.height ?? 0}px`,
}))
const dimRightStyle = computed(() => {
  const r = rect.value
  return {
    left: `${(r?.x ?? 0) + (r?.width ?? 0)}px`,
    top: `${r?.y ?? 0}px`,
    width: `${Math.max(0, viewport.value.width - ((r?.x ?? 0) + (r?.width ?? 0)))}px`,
    height: `${r?.height ?? 0}px`,
  }
})
const dimBottomStyle = computed(() => {
  const r = rect.value
  return {
    left: '0px',
    top: `${(r?.y ?? 0) + (r?.height ?? 0)}px`,
    width: `${viewport.value.width}px`,
    height: `${Math.max(0, viewport.value.height - ((r?.y ?? 0) + (r?.height ?? 0)))}px`,
  }
})
const selectionStyle = computed(() => {
  const r = rect.value
  if (!r) return {}
  return { left: `${r.x}px`, top: `${r.y}px`, width: `${r.width}px`, height: `${r.height}px` }
})
const canConfirm = computed(() => {
  const r = rect.value
  return !!r && r.width >= OVERLAY.minSelectionPx && r.height >= OVERLAY.minSelectionPx && !busy.value
})
const sizeText = computed(() => {
  const r = rect.value
  return replacePlaceholder(
    replacePlaceholder(UI.selectionSize, '{width}', String(Math.round(r?.width ?? 0))),
    '{height}', String(Math.round(r?.height ?? 0)),
  )
})

function reportError(source: string, error: unknown): void {
  try {
    const text = error instanceof Error ? (error.stack ?? error.message) : String(error)
    void window.inkmind.log.write('error', text, source).catch(() => {})
  } catch {
    // 日志桥不可用时静默
  }
}

function pointerPoint(event: PointerEvent): { x: number; y: number } {
  return { x: event.clientX, y: event.clientY }
}

function capturePointer(event: PointerEvent): void {
  activePointerId.value = event.pointerId
  try {
    rootRef.value?.setPointerCapture(event.pointerId)
  } catch {
    // 指针捕获失败时不阻断拖拽：窗口内仍可继续接收事件
  }
}

function releasePointer(): void {
  const pointerId = activePointerId.value
  activePointerId.value = null
  if (pointerId === null) return
  try {
    rootRef.value?.releasePointerCapture(pointerId)
  } catch {
    // 已释放/窗口关闭时忽略
  }
}

function onRootPointerDown(event: PointerEvent): void {
  if (busy.value || !rect.value || event.button !== 0) return
  event.preventDefault()
  rootRef.value?.focus()
  mode.value = 'create'
  createAnchor.value = pointerPoint(event)
  previousRect.value = rect.value
  capturePointer(event)
}

function onSelectionPointerDown(event: PointerEvent): void {
  if (busy.value || !rect.value || event.button !== 0) return
  event.preventDefault()
  rootRef.value?.focus()
  mode.value = 'move'
  startPoint.value = pointerPoint(event)
  startRect.value = rect.value
  capturePointer(event)
}

function onHandlePointerDown(event: PointerEvent, handle: SnipResizeHandle): void {
  if (busy.value || !rect.value || event.button !== 0) return
  event.preventDefault()
  rootRef.value?.focus()
  mode.value = 'resize'
  activeHandle.value = handle
  startPoint.value = pointerPoint(event)
  startRect.value = rect.value
  capturePointer(event)
}

function onPointerMove(event: PointerEvent): void {
  if (mode.value === 'none') return
  event.preventDefault()
  const point = pointerPoint(event)
  if (mode.value === 'create') {
    rect.value = normalizeSelectionRect(createAnchor.value, point, viewport.value)
    return
  }
  const start = startRect.value
  if (!start) return
  const dx = point.x - startPoint.value.x
  const dy = point.y - startPoint.value.y
  if (mode.value === 'move') {
    rect.value = moveSelectionRect(start, dx, dy, viewport.value)
    return
  }
  if (mode.value === 'resize' && activeHandle.value) {
    rect.value = resizeSelectionRect(start, activeHandle.value, dx, dy, viewport.value, OVERLAY.minSelectionPx)
  }
}

function onPointerUp(): void {
  if (mode.value === 'none') return
  if (mode.value === 'create') {
    const current = rect.value
    if (!current || current.width < OVERLAY.minSelectionPx || current.height < OVERLAY.minSelectionPx) {
      rect.value = previousRect.value
    }
  }
  mode.value = 'none'
  activeHandle.value = null
  startRect.value = null
  previousRect.value = null
  releasePointer()
}

async function confirm(): Promise<void> {
  if (busy.value || !canConfirm.value || !rect.value) return
  busy.value = true
  errorText.value = ''
  try {
    // 必须传纯对象：rect 是 Vue reactive proxy，contextBridge/IPC 的结构化克隆无法克隆 Proxy
    const current = rect.value
    const result = await window.inkmind.snip.confirm({
      rect: { x: current.x, y: current.y, width: current.width, height: current.height },
    })
    if (!result.success) {
      errorText.value = result.reason || UI.captureFailedBody
      busy.value = false
    }
    // 成功时主进程会销毁选择层；保持 busy 直到窗口消失。
  } catch (err) {
    reportError('snip-overlay', err)
    busy.value = false
    errorText.value = err instanceof Error && err.message ? err.message : UI.captureFailedBody
  }
}

async function cancel(): Promise<void> {
  if (busy.value) return
  busy.value = true
  try {
    await window.inkmind.snip.cancel()
  } catch (err) {
    reportError('snip-overlay', err)
    busy.value = false
  }
}

// Enter 确认走元素外挂监听；Escape 走 escape-layers 仲裁（全窗口唯一 document 级 Escape 分发器），
// 不再私挂 window 级 Escape 监听（§4 Escape 仲裁收口硬约束）
function onKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'Enter') return
  event.preventDefault()
  void confirm()
}

async function loadSession(): Promise<void> {
  try {
    const session = await window.inkmind.snip.session()
    imageUrl.value = session.image
    viewport.value = session.viewport
    rect.value = session.initialRect
    await nextTick()
    const image = imageRef.value
    if (!image) throw new Error('snip image unavailable')
    await image.decode()
    await window.inkmind.snip.ready()
    rootRef.value?.focus()
  } catch (err) {
    reportError('snip-overlay', err)
    try {
      await window.inkmind.snip.cancel()
    } catch {
      // 主进程可能已因超时收口
    }
  }
}

let teardownEscape: (() => void) | null = null

onMounted(() => {
  const unbindDispatcher = bindEscapeDispatcher(window)
  const unregisterLayer = registerEscapeLayer(() => {
    void cancel()
    return true
  })
  teardownEscape = () => {
    unregisterLayer()
    unbindDispatcher()
  }
  window.addEventListener('keydown', onKeyDown)
  void loadSession()
})

onBeforeUnmount(() => {
  teardownEscape?.()
  teardownEscape = null
  window.removeEventListener('keydown', onKeyDown)
})
</script>

<style>
html,
body,
#app {
  width: 100%;
  height: 100%;
  margin: 0;
  overflow: hidden;
  background: var(--ink-snip-backdrop);
}
</style>

<style scoped>
.snip-overlay {
  position: fixed;
  inset: 0;
  overflow: hidden;
  background: var(--ink-snip-backdrop);
  cursor: crosshair;
  outline: none;
  user-select: none;
  -webkit-user-select: none;
  touch-action: none;
}

.snip-shot {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: fill;
  pointer-events: none;
  -webkit-user-drag: none;
}

.snip-dim {
  position: absolute;
  background: var(--ink-snip-dim);
  pointer-events: auto;
}

.snip-selection {
  position: absolute;
  box-sizing: border-box;
  border: 1px solid var(--ink-snip-border);
  box-shadow: 0 0 0 1px var(--ink-snip-border-shadow);
  cursor: move;
}

.snip-handle {
  position: absolute;
  box-sizing: border-box;
  width: var(--ink-snip-handle-size);
  height: var(--ink-snip-handle-size);
  border: 1px solid var(--ink-snip-handle-border);
  border-radius: 2px;
  background: var(--ink-snip-handle-bg);
}

.snip-handle-nw {
  left: 0;
  top: 0;
  cursor: nwse-resize;
}

.snip-handle-n {
  left: calc(50% - var(--ink-snip-handle-size) / 2);
  top: 0;
  cursor: ns-resize;
}

.snip-handle-ne {
  right: 0;
  top: 0;
  cursor: nesw-resize;
}

.snip-handle-e {
  right: 0;
  top: calc(50% - var(--ink-snip-handle-size) / 2);
  cursor: ew-resize;
}

.snip-handle-se {
  right: 0;
  bottom: 0;
  cursor: nwse-resize;
}

.snip-handle-s {
  left: calc(50% - var(--ink-snip-handle-size) / 2);
  bottom: 0;
  cursor: ns-resize;
}

.snip-handle-sw {
  left: 0;
  bottom: 0;
  cursor: nesw-resize;
}

.snip-handle-w {
  left: 0;
  top: calc(50% - var(--ink-snip-handle-size) / 2);
  cursor: ew-resize;
}

.snip-bar {
  position: absolute;
  left: 50%;
  bottom: var(--ink-sp-5);
  z-index: 10;
  display: flex;
  align-items: center;
  gap: var(--ink-sp-2);
  max-width: calc(100vw - var(--ink-sp-7));
  padding: var(--ink-sp-2) var(--ink-sp-3);
  border: 1px solid var(--ink-snip-bar-border);
  border-radius: var(--ink-radius-md);
  background: var(--ink-snip-bar-bg);
  color: var(--ink-snip-bar-text);
  font: var(--ink-fs-base) / 1.4 var(--ink-font-sans);
  cursor: default;
  transform: translateX(-50%);
  user-select: none;
  -webkit-user-select: none;
  white-space: nowrap;
}

.snip-size {
  color: var(--ink-snip-bar-text);
  font-variant-numeric: tabular-nums;
}

.snip-hint {
  color: var(--ink-snip-bar-muted);
}

.snip-error {
  color: var(--ink-snip-bar-error);
}

.snip-btn {
  padding: var(--ink-sp-1) var(--ink-sp-3);
  border: 1px solid var(--ink-snip-bar-border);
  border-radius: var(--ink-radius-sm);
  background: transparent;
  color: var(--ink-snip-bar-text);
  font: inherit;
  cursor: pointer;
}

.snip-btn:hover {
  border-color: var(--ink-snip-border);
}

.snip-btn-primary {
  border-color: var(--ink-snip-action-bg);
  background: var(--ink-snip-action-bg);
  color: var(--ink-snip-action-text);
  font-weight: 600;
}

.snip-btn-primary:hover {
  border-color: var(--ink-snip-action-hover);
  background: var(--ink-snip-action-hover);
}

.snip-btn:disabled {
  opacity: 0.5;
  cursor: default;
}
</style>
