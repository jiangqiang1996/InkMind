<template>
  <div
    ref="rootRef"
    class="pin-root"
    data-testid="pin-root"
    tabindex="-1"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerUp"
    @contextmenu.prevent="showMenu"
  >
    <img v-if="imageUrl" ref="imageRef" class="pin-image" :src="imageUrl" alt="" draggable="false" />
  </div>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { bindEscapeDispatcher, registerEscapeLayer } from '@renderer/utils/escape-layers'

const rootRef = ref<HTMLElement | null>(null)
const imageRef = ref<HTMLImageElement | null>(null)
const imageUrl = ref('')
const dragging = ref(false)
const dragOffset = ref({ x: 0, y: 0 })

let raf = 0
let pending: { x: number; y: number } | null = null

function reportError(source: string, error: unknown): void {
  try {
    const text = error instanceof Error ? (error.stack ?? error.message) : String(error)
    void window.inkmind.log.write('error', text, source).catch(() => {})
  } catch {
    // 日志桥不可用时静默
  }
}

function flushMove(): void {
  if (!pending) return
  const target = pending
  pending = null
  void window.inkmind.pin.move(target).catch(err => reportError('pin-window', err))
}

function onPointerDown(event: PointerEvent): void {
  if (event.button !== 0) return
  event.preventDefault()
  dragging.value = true
  dragOffset.value = { x: event.clientX, y: event.clientY }
  try {
    rootRef.value?.setPointerCapture(event.pointerId)
  } catch {
    // 指针捕获失败不阻断：窗口内普通移动仍可拖动
  }
  // 点击贴图即提升到最上层并取得焦点（Esc 关闭的前提）
  void window.inkmind.pin.focus().catch(err => reportError('pin-window', err))
}

function onPointerMove(event: PointerEvent): void {
  if (!dragging.value) return
  event.preventDefault()
  pending = {
    x: Math.round(event.screenX - dragOffset.value.x),
    y: Math.round(event.screenY - dragOffset.value.y),
  }
  if (raf) return
  raf = requestAnimationFrame(() => {
    raf = 0
    flushMove()
  })
}

function onPointerUp(event: PointerEvent): void {
  if (!dragging.value) return
  dragging.value = false
  if (raf) {
    cancelAnimationFrame(raf)
    raf = 0
  }
  flushMove()
  try {
    rootRef.value?.releasePointerCapture(event.pointerId)
  } catch {
    // 窗口已关闭/指针已释放时忽略
  }
}

function showMenu(): void {
  void window.inkmind.pin.menu().catch(err => reportError('pin-window', err))
}

function close(reason: string): void {
  try {
    void window.inkmind.log.write('info', `贴图页面请求关闭: ${reason}`, 'pin-window').catch(() => {})
  } catch {
    // 日志桥不可用时静默
  }
  void window.inkmind.pin.close().catch(err => reportError('pin-window', err))
}

// Escape 走 escape-layers 仲裁（全窗口唯一 document 级 Escape 分发器），
// 不再私挂 window 级 Escape 监听（§4 Escape 仲裁收口硬约束）
let teardownEscape: (() => void) | null = null

async function load(): Promise<void> {
  try {
    const state = await window.inkmind.pin.state()
    imageUrl.value = state.image
    await nextTick()
    const image = imageRef.value
    if (!image) throw new Error('pin image unavailable')
    await image.decode()
    await window.inkmind.pin.ready()
    rootRef.value?.focus()
  } catch (err) {
    reportError('pin-window', err)
    try {
      void window.inkmind.log.write('warn', '贴图页面初始化失败，主动关闭窗口', 'pin-window').catch(() => {})
      await window.inkmind.pin.close()
    } catch {
      // 主进程可能已因超时销毁窗口
    }
  }
}

onMounted(() => {
  const unbindDispatcher = bindEscapeDispatcher(window)
  const unregisterLayer = registerEscapeLayer(() => {
    close('escape')
    return true
  })
  teardownEscape = () => {
    unregisterLayer()
    unbindDispatcher()
  }
  void load()
})

onBeforeUnmount(() => {
  teardownEscape?.()
  teardownEscape = null
  if (raf) cancelAnimationFrame(raf)
  raf = 0
  pending = null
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
  background: transparent;
}
</style>

<style scoped>
.pin-root {
  position: fixed;
  inset: 0;
  overflow: hidden;
  background: transparent;
  cursor: move;
  outline: none;
  touch-action: none;
  user-select: none;
  -webkit-user-select: none;
}

.pin-image {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: fill;
  pointer-events: none;
  -webkit-user-drag: none;
}
</style>
