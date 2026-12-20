<template>
  <div class="image-preview">
    <!-- 相册式预览：默认完整看全貌，按钮/滚轮/键盘可连续放大缩小。 -->
    <div class="image-toolbar">
      <div class="image-zoom-controls">
        <div class="image-zoom-switch" role="group" aria-label="图片缩放模式">
          <button type="button" :class="{ active: fitMode === 'contain' }" :aria-pressed="fitMode === 'contain'" @click="fitContain">适应窗口</button>
          <button type="button" :class="{ active: fitMode === 'actual' }" :aria-pressed="fitMode === 'actual'" @click="fitActual">原始尺寸</button>
        </div>
        <div class="image-zoom-stepper" role="group" aria-label="图片缩放倍率">
          <button type="button" aria-label="缩小图片" title="缩小图片（-）" :disabled="displayScale <= minScale" @click="zoomBy(1 / zoomStep)">−</button>
          <span class="image-zoom-value" aria-live="polite">{{ zoomPercent }}%</span>
          <button type="button" aria-label="放大图片" title="放大图片（+）" :disabled="displayScale >= maxScale" @click="zoomBy(zoomStep)">＋</button>
        </div>
      </div>
      <span v-if="bytes !== null" class="image-bytes">{{ formatBytes(bytes) }}</span>
    </div>

    <div
      ref="stage"
      class="image-stage"
      tabindex="0"
      data-canvas-zoom-surface
      aria-label="图片预览，双击切换原始尺寸，Ctrl 加滚轮缩放"
      @wheel="handleWheel"
      @dblclick="toggleActual"
      @keydown="handleKeydown"
    >
      <div v-if="loading" class="image-state">
        <n-spin />
      </div>
      <div v-else-if="errorText" class="image-state image-error">
        <p>{{ errorText }}</p>
        <n-button size="small" @click="load">重试</n-button>
      </div>
      <div v-else-if="dataUrl" class="image-zoom-content">
        <img
          :src="dataUrl"
          :alt="name"
          :class="['image-content', { 'is-actual': fitMode === 'actual' }]"
          :style="imageStyle"
          @load="handleImageLoad"
          @error="handleImageError"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { NButton, NSpin } from 'naive-ui'
import { C } from '@shared/app-config'
import { describeThrown } from '../../utils/errors'
import { clampImageScale, fitImageScale, zoomImageScale } from '../../utils/image-zoom'

const props = defineProps<{ path: string; name: string }>()
const loading = ref(true)
const errorText = ref('')

const dataUrl = ref('')
const bytes = ref<number | null>(null)
/** 最新请求代际（唯一计数器）：load 自增占位，迟到响应凭 id !== requestId 丢弃 */
let requestId = 0
const stage = ref<HTMLElement | null>(null)
const natural = ref({ width: 0, height: 0 })
const viewport = ref({ width: 0, height: 0 })
/** null=contain；1=原始尺寸；其它值=相对自然像素的连续缩放倍率。 */
const customScale = ref<number | null>(null)
let resizeObserver: ResizeObserver | undefined

const config = computed(() => C().imageGeneration)
const minScale = computed(() => config.value.previewMinScale)
const maxScale = computed(() => config.value.previewMaxScale)
const zoomStep = computed(() => config.value.previewZoomStep)
const fitScale = computed(() => fitImageScale(natural.value, viewport.value))
const displayScale = computed(() => customScale.value ?? fitScale.value)
const fitMode = computed<'contain' | 'actual' | 'custom'>(() => {
  if (customScale.value === null) return 'contain'
  return Math.abs(customScale.value - 1) < 0.0001 ? 'actual' : 'custom'
})
const zoomPercent = computed(() => Math.round(displayScale.value * 100))
const imageStyle = computed(() => ({
  width: `${natural.value.width * displayScale.value}px`,
  height: `${natural.value.height * displayScale.value}px`,
}))

function measureStage(): void {
  if (!stage.value) return
  // 可用内容盒排除 stage padding；contain 必须让完整图片落在该盒内。
  const style = getComputedStyle(stage.value)
  viewport.value = {
    width: Math.max(1, stage.value.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight)),
    height: Math.max(1, stage.value.clientHeight - Number.parseFloat(style.paddingTop) - Number.parseFloat(style.paddingBottom)),
  }
}

function fitContain(): void {
  customScale.value = null
}

function fitActual(): void {
  customScale.value = clampImageScale(1)
}

function zoomBy(factor: number): void {
  customScale.value = zoomImageScale(displayScale.value, factor)
}

function toggleActual(): void {
  if (fitMode.value === 'actual') fitContain()
  else fitActual()
}

function handleWheel(event: WheelEvent): void {
  if (!event.ctrlKey && !event.metaKey) return
  event.preventDefault()
  zoomBy(event.deltaY < 0 ? zoomStep.value : 1 / zoomStep.value)
}

function handleKeydown(event: KeyboardEvent): void {
  // Ctrl/Meta 组合键属于编辑器全局字号缩放，不拦截
  if (event.ctrlKey || event.metaKey || event.altKey) return
  let action: (() => void) | null = null
  if (event.key === '+' || event.key === '=') action = () => zoomBy(zoomStep.value)
  else if (event.key === '-') action = () => zoomBy(1 / zoomStep.value)
  else if (event.key === '0') action = fitContain
  if (!action) return
  event.preventDefault()
  // 图片预览自己消费缩放键：阻止冒泡到 EditorLayout 的全局字号缩放
  event.stopPropagation()
  action()
}

async function load(): Promise<void> {
  const id = ++requestId
  loading.value = true
  errorText.value = ''
  dataUrl.value = ''
  bytes.value = null
  natural.value = { width: 0, height: 0 }
  customScale.value = null
  const targetPath = props.path
  try {
    const resp = await window.inkmind.editor.readImage({ path: targetPath })
    if (id !== requestId || targetPath !== props.path) return
    if (resp.success) {
      dataUrl.value = `data:${resp.mediaType};base64,${resp.base64}`
      bytes.value = resp.bytes
    } else errorText.value = resp.reason
  } catch (e) {
    console.error('[ImagePreview] 图片读取失败:', targetPath, e)
    if (id === requestId && targetPath === props.path) errorText.value = describeThrown(e, '图片读取失败')
  } finally {
    if (id === requestId && targetPath === props.path) loading.value = false
  }
}

function handleImageLoad(event: Event): void {
  // 代际/归属守卫（与 handleImageError 同口径）：切换图片时旧 <img> 被卸载，但解码中的 load
  // 仍可能在元素脱离文档后派发——无条件落 loading=false 会把新一轮加载的 spinner 提前清掉（空白一拍）
  const target = event.target as HTMLImageElement | null
  if (!target || target.src !== dataUrl.value) return
  natural.value = { width: target.naturalWidth, height: target.naturalHeight }
  customScale.value = null
  loading.value = false
}

function handleImageError(event: Event): void {
  // 代际/归属守卫（对齐 load() 的双重校验）：error 可能晚于新一轮加载到达——
  // 旧 src 的解码失败事件里 target.src 已不等于当前展示的 dataUrl，此时落错误态
  // 会清空新一轮的成功结果；仅当事件确实来自当前展示的图片才生效
  const target = event.target as HTMLImageElement | null
  if (!target || target.src !== dataUrl.value) return
  dataUrl.value = ''
  loading.value = false
  errorText.value = '图片解码失败'
}

/** 字节数人类可读展示（KB/MB，一位小数；上限口径由主进程 imageGeneration.maxFileSizeBytes 守卫） */
function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / (1024 * 1024)).toFixed(1)} MB`
}

onMounted(() => {
  measureStage()
  resizeObserver = new ResizeObserver(measureStage)
  if (stage.value) resizeObserver.observe(stage.value)
  void load()
})
onBeforeUnmount(() => resizeObserver?.disconnect())
watch(() => props.path, load)
</script>

<style scoped>
.image-preview { display: flex; min-height: 0; flex: 1; flex-direction: column; }
.image-toolbar {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: space-between;
  gap: var(--ink-sp-2);
  padding: var(--ink-sp-1) var(--ink-sp-3);
  border-bottom: 1px solid var(--ink-line);
  background: var(--ink-bg-sub);
}
.image-zoom-controls { display: flex; align-items: center; gap: var(--ink-sp-2); }
/* 缩放切换：EditorCanvas .view-switch 同款分段按钮形态 */
.image-zoom-switch { display: inline-flex; border: 1px solid var(--ink-line-strong); border-radius: var(--ink-radius-md); overflow: hidden; }
.image-zoom-switch button,
.image-zoom-stepper button {
  padding: var(--ink-sp-1) var(--ink-sp-2);
  background: transparent;
  color: var(--ink-text-sub);
  font-size: var(--ink-fs-sm);
  transition: background var(--ink-duration-fast) var(--ink-ease-out), color var(--ink-duration-fast) var(--ink-ease-out);
}
.image-zoom-switch button.active { background: var(--ink-panel-raised); box-shadow: var(--ink-shadow-xs); color: var(--ink-text); font-weight: 700; }
.image-zoom-stepper { display: inline-flex; align-items: center; border: 1px solid var(--ink-line-strong); border-radius: var(--ink-radius-md); overflow: hidden; }
.image-zoom-stepper button { min-width: 28px; }
.image-zoom-stepper button:disabled { opacity: .45; cursor: not-allowed; }
.image-zoom-value { min-width: 48px; color: var(--ink-text-sub); font-size: var(--ink-fs-xs); font-variant-numeric: tabular-nums; text-align: center; }
.image-bytes { color: var(--ink-text-sub); font-size: var(--ink-fs-xs); font-family: var(--ink-font-mono); }
.image-stage {
  display: block;
  min-height: 0;
  flex: 1;
  overflow: auto;
  padding: var(--ink-sp-3);
  background: var(--ink-bg-sub);
}
.image-stage:focus-visible { outline: 2px solid var(--ink-accent); outline-offset: -2px; }
/* 内容盒不小于视口时居中；图片更大时 content 随之扩展，滚动可从 0 访问全图。 */
.image-zoom-content { display: grid; width: max-content; height: max-content; min-width: 100%; min-height: 100%; place-items: center; }
.image-state { display: flex; height: 100%; flex-direction: column; align-items: center; justify-content: center; gap: var(--ink-sp-2); }
.image-error p { margin: 0; color: var(--ink-error); font-size: var(--ink-fs-sm); text-align: center; }
.image-content { display: block; flex: none; border-radius: var(--ink-radius-md); box-shadow: var(--ink-shadow-sm); user-select: none; }
</style>
