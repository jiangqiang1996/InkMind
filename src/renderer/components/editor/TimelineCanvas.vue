<template>
  <div
    ref="viewportRef"
    class="tl-canvas"
    :class="{ 'is-dragging': drag !== null && drag.moved, 'is-vertical': isVertical, 'is-chapter-view': view === 'chapter', 'is-compact': isCompact }"
    :style="canvasStyle"
    data-canvas-zoom-surface
    tabindex="0"
    aria-label="时间轴画布"
    @scroll="onScroll"
    @wheel="onWheel"
    @keydown="onKeydown"
    @dblclick="onLaneDblClick"
    @contextmenu.prevent="onContextMenu"
    @click="onLaneClick"
  >
    <div class="tl-track" :style="trackStyle">
      <div class="tl-ruler" :style="rulerStyle">
        <span
          v-for="slot in labelSlots"
          :key="slot"
          class="tl-slot-label"
          :data-slot="slot"
          :style="labelStyle(slot)"
          :title="slotLabelText(slot)"
        >{{ slotLabelText(slot) }}</span>
      </div>
      <div class="tl-lanes" :style="lanesStyle">
        <div
          v-for="(rowItems, rowIndex) in laneRows"
          :key="rowIndex"
          class="tl-lane"
          :style="laneStyle(rowIndex)"
        >
          <div
            v-for="entry in rowItems"
            :key="entry.item.id"
            class="tl-item"
            :class="{
              'is-selected': entry.item.id === selectedId,
              'is-dragging': drag !== null && drag.itemId === entry.item.id && drag.moved,
              'is-range': entry.end > entry.start,
            }"
            :data-item-id="entry.item.id"
            :data-start="entry.start"
            :data-end="entry.end"
            :style="itemStyle(entry.item.id, entry.start, entry.end)"
            :title="tooltipOf(entry.item, entry.start, entry.end)"
            @pointerdown="onItemPointerDown($event, entry.item.id, entry.start, entry.end)"
            @pointermove="onItemPointerMove"
            @pointerup="onItemPointerUp"
            @pointercancel="cancelDrag"
          >
            <span
              v-if="badgeVisible(entry.start, entry.end)"
              class="tl-badge"
              :class="{ 'is-clickable': view === 'chapter' }"
              @click.stop="onBadgeClick(entry.item)"
            >{{ badgeText(entry.start, entry.end) }}</span>
            <span
              v-if="secondaryBadgeText(entry.item)"
              class="tl-badge tl-badge-sub"
              :class="{ 'is-clickable': view === 'time' && entry.item.chapter !== null }"
              @click.stop="onSecondaryBadgeClick(entry.item)"
            >{{ secondaryBadgeText(entry.item) }}</span>
            <span class="tl-item-title">{{ entry.item.title === '' ? '（未命名）' : entry.item.title }}</span>
            <span v-if="entry.item.time !== ''" class="tl-item-time">⏱ {{ entry.item.time }}</span>
            <span class="tl-handle tl-handle-left" aria-label="拖拽改起点" @pointerdown.stop="onHandlePointerDown($event, 'left', entry.item.id, entry.start, entry.end)" />
            <span class="tl-handle tl-handle-right" aria-label="拖拽改终点" @pointerdown.stop="onHandlePointerDown($event, 'right', entry.item.id, entry.start, entry.end)" />
          </div>
        </div>
        <input
          v-if="edit !== null"
          key="tl-inline-edit"
          ref="editInputRef"
          v-model="edit.value"
          class="tl-inline-edit"
          :style="editStyle"
          aria-label="事件标题"
          @keydown.enter="onInlineEditEnter"
          @keydown.esc="onInlineEditEscape"
          @blur="commitEdit"
        >
      </div>
    </div>
    <div v-if="slotCount === 0" class="tl-canvas-hint" role="note">
      <p>编年视图还没有刻度</p>
      <p class="tl-canvas-hint-sub">先添加时间刻度（如「天启元年」「星历 2177」），再把事件拖到刻度上</p>
    </div>
    <div v-if="dragHint !== null" class="tl-drag-hint" :style="{ left: `${dragHint.x}px`, top: `${dragHint.y}px` }">{{ dragHint.text }}</div>
  </div>
</template>

<script setup lang="ts">
// 时间轴画布（自研离散槽位版，不再依赖 vis-timeline）：
// - 视图 = 有序槽位（章节视图 = 第 1..N 章；编年视图 = marks 数组），一格一槽、无连续时间；
// - 朝向 = horizontal（时间自左向右，滚轮左右滚动）/ vertical（时间自上向下，滚轮上下滚动）；
// - 交互：拖拽改位、两端手柄伸缩范围、双击空白新增、双击条目就地改名、右键菜单、
//   ←/→ 移动、Shift+←/→ 伸缩、Delete 删除、Esc 取消选中；
//   Ctrl+滚轮缩放（锚点在光标处），单独滚轮只滚动不缩放。
// - 缩放 = 整张图一起缩放：槽长（沿轴）、条目高度/行高/泳道宽（跨轴）与字号同步变化；
//   缩到 50% 为止，且字号停在可读下限（textMinScale），再缩只压布局不压字——
//   低缩放时徽标/时间短语让位给标题，刻度尺始终按间距抽稀显示（不会变成看不见的碎线）。
// 组件只发意图（move/rename/remove/select），模型与落盘一律归编辑器。
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { C } from '@shared/app-config'
import { itemSlotSpan, itemSpanLabel, markIndexOf, type TimelineAxis, type TimelineItem, type TimelineMark } from '@shared/timeline-format'
import { registerEscapeLayer } from '../../utils/escape-layers'
import { isImeComposing } from '../../utils/ime'
import { wheelDeltaPx, wheelZoomFactor } from '../../utils/canvas-wheel'
import {
  clampMoveSpan,
  clampSlotSpan,
  fitSlotSize,
  labelSlotsInRange,
  labelStride,
  offsetOfSlot,
  packRows,
  slotBounds,
  slotCountOf,
  slotFromOffset,
  slotLabel,
  timelineTextScale,
  timelineZoom,
  visibleSlotRange,
  type TimelineOrientation,
} from '../../utils/timeline-layout'

const props = defineProps<{
  /** 当前视图：章节视图（按章号排布）/ 编年视图（按时间刻度排布）——纯读法，不改数据 */
  view: TimelineAxis
  marks: TimelineMark[]
  items: TimelineItem[]
  selectedId: string | null
  /** 画布朝向：horizontal=时间自左向右；vertical=时间自上向下 */
  orientation: TimelineOrientation
}>()

const emit = defineEmits<{
  select: [id: string | null]
  move: [id: string, start: number, end: number]
  rename: [id: string, title: string]
  remove: [id: string]
  'open-chapter': [chapter: number]
  'slot-dblclick': [slot: number]
  'context-menu': [payload: { x: number; y: number; itemId: string | null; slot: number }]
  'zoom-change': [percent: number]
}>()

interface DragState {
  kind: 'move' | 'left' | 'right'
  itemId: string
  startX: number
  startY: number
  origStart: number
  origEnd: number
  moved: boolean
  tentative: { start: number; end: number }
}

const layout = C().timeline
const viewportRef = ref<HTMLElement | null>(null)
const editInputRef = ref<HTMLInputElement | null>(null)

const isVertical = computed(() => props.orientation === 'vertical')
/** 槽长（沿轴方向的一格长度）：横轴=宽、竖轴=高。初值按挂载时的朝向取对应基准（竖轴文件直接以 100% 打开） */
const slotSize = ref(props.orientation === 'vertical' ? layout.verticalDefaultSlotSize : layout.defaultSlotWidth)
/** 当前朝向的默认槽长（缩放百分比的基准；两朝向各自为 100%） */
const defaultSlotSize = computed(() => (isVertical.value ? layout.verticalDefaultSlotSize : layout.defaultSlotWidth))
/** 画布缩放比（1 = 100%）：整个时间轴（间距 + 字号 + 条目几何）按它缩放 */
const zoom = computed(() => timelineZoom(slotSize.value, defaultSlotSize.value))
/** 字号缩放比：缩小时停在可读下限，避免「格子还在、字没了」 */
const textScale = computed(() => timelineTextScale(zoom.value, layout.textMinScale))
/** 条目与槽位几何（100% 值 × 当前缩放；字号有下限，所以跨轴尺寸跟字号走而不是跟槽长走） */
const itemGap = computed(() => layout.itemGap * textScale.value)
const itemHeight = computed(() => layout.itemHeight * textScale.value)
const rowHeight = computed(() => layout.rowHeight * textScale.value)
const rulerHeight = computed(() => layout.rulerHeight * textScale.value)
const laneWidth = computed(() => layout.verticalLaneWidth * zoom.value)
const rulerWidth = computed(() => layout.verticalRulerWidth * textScale.value)
/** 有效槽长区间 = 缩放范围（50%–200%）∩ 物理槽宽范围 */
const slotLimits = computed(() => slotBounds(
  defaultSlotSize.value,
  { min: layout.zoomMin, max: layout.zoomMax },
  { min: layout.minSlotWidth, max: layout.maxSlotWidth },
))
/** 低缩放细节让位：徽标/时间短语隐藏，整格宽度留给标题 */
const isCompact = computed(() => zoom.value < layout.detailZoom)
/** 画布级 CSS 变量：字号/条目/刻度尺统一由这一组值驱动（样式块不重复换算） */
const canvasStyle = computed<Record<string, string>>(() => ({
  '--tl-text-scale': String(textScale.value),
  '--tl-item-h': `${itemHeight.value}px`,
  '--tl-item-gap': `${itemGap.value}px`,
  '--tl-ruler-h': `${rulerHeight.value}px`,
}))
/** 沿轴滚动偏移（横轴=scrollLeft、竖轴=scrollTop） */
const scrollOffset = ref(0)
const viewportSize = ref({ width: 0, height: 0 })
const drag = ref<DragState | null>(null)
const dragHint = ref<{ x: number; y: number; text: string } | null>(null)
const edit = ref<{ id: string; start: number; end: number; value: string } | null>(null)

const slotCount = computed(() => slotCountOf(props.view, props.marks, props.items, { minSlots: layout.minSlots, slotMargin: layout.slotMargin }))
/** 沿轴视口长度（横轴=视口宽、竖轴=视口高） */
const viewportExtent = computed(() => (isVertical.value ? viewportSize.value.height : viewportSize.value.width))

/** 定位项（含槽位区间）按起点排序后分行；未定位项不进画布 */
const positioned = computed(() => {
  const list: Array<{ item: TimelineItem; start: number; end: number; order: number }> = []
  props.items.forEach((item, order) => {
    const span = itemSlotSpan(item, props.view, props.marks)
    if (span) list.push({ item, start: span.start, end: span.end, order })
  })
  list.sort((a, b) => (a.start - b.start) || (a.order - b.order))
  return list
})
const rowIndexOf = computed(() => packRows(positioned.value.map(entry => ({ id: entry.item.id, start: entry.start, end: entry.end }))))
const laneRows = computed(() => {
  const rows: Array<Array<{ item: TimelineItem; start: number; end: number }>> = []
  for (const entry of positioned.value) {
    const row = rowIndexOf.value.get(entry.item.id) ?? 0
    if (!rows[row]) rows[row] = []
    rows[row].push({ item: entry.item, start: entry.start, end: entry.end })
  }
  return rows
})
const lanesHeight = computed(() => Math.max(rowHeight.value, (laneRows.value.length + (edit.value ? 1 : 0)) * rowHeight.value + itemGap.value))
/** 竖轴模式的泳道总宽（一条泳道 = 一列事件） */
const lanesWidth = computed(() => Math.max(laneRows.value.length, 1) * laneWidth.value)

const labelStrideValue = computed(() => labelStride(slotSize.value, layout.labelMinSpacing * textScale.value))
const labelSlots = computed(() => {
  const { first, last } = visibleSlotRange(scrollOffset.value, viewportExtent.value, slotSize.value, slotCount.value)
  return labelSlotsInRange(first, last, labelStrideValue.value)
})

function slotLabelText(slot: number): string {
  return slotLabel(props.view, props.marks, slot)
}

function badgeText(start: number, end: number): string {
  if (props.view === 'chapter') {
    return end > start ? `第${start + 1}–${end + 1}章` : `第${start + 1}章`
  }
  const from = props.marks[start]?.label ?? ''
  if (end <= start) return from
  return `${from} ~ ${props.marks[end]?.label ?? ''}`
}

/**
 * 次级徽标：另一族锚点的读法（章节视图显示编年锚点、编年视图显示章节锚点）。
 * 双锚条目（倒叙/跨纪年叙述）在任一视图里都能一眼看出「另一族坐标」；
 * 没有另一族锚点时不渲染（不制造噪声）。
 */
function secondaryBadgeText(item: TimelineItem): string {
  if (props.view === 'chapter') {
    return markIndexOf(props.marks, item.from) >= 0 ? itemSpanLabel(item, 'time', props.marks) : ''
  }
  return item.chapter !== null ? itemSpanLabel(item, 'chapter', props.marks) : ''
}

/**
 * 徽标可见性：
 * - 章节视图恒显示（文本短，且是「点徽标跳章纲」的入口）；
 * - 竖轴恒显示（条目独占整行，有空间）；
 * - 横轴 + 编年视图的单格条目不显示：锚点就在正上方的刻度尺上，逐条重复只会得到一排
 *   一模一样的日期徽标（真正看不出的是范围，故范围条目保留两端）。
 */
function badgeVisible(start: number, end: number): boolean {
  if (isVertical.value) return true
  if (props.view === 'chapter') return true
  return end > start
}

function tooltipOf(item: TimelineItem, start: number, end: number): string {
  const lines = [badgeText(start, end)]
  if (item.time !== '') lines.push(`⏱ ${item.time}`)
  const summary = item.summary.split('\n')[0].trim()
  if (summary !== '') lines.push(summary)
  if (item.title !== '') lines.unshift(item.title)
  return lines.join('\n')
}

/** 条目几何：拖拽中按暂定区间即时预览，其余按模型 */
function itemStyle(id: string, start: number, end: number): Record<string, string> {
  const current = drag.value
  const span = current !== null && current.itemId === id && current.moved ? current.tentative : { start, end }
  const gap = itemGap.value
  const length = Math.max(slotSize.value * (span.end - span.start + 1) - gap, itemHeight.value * 0.8)
  if (isVertical.value) {
    return {
      top: `${offsetOfSlot(span.start, slotSize.value) + gap / 2}px`,
      height: `${length}px`,
      left: `${gap / 2}px`,
      width: `${Math.max(laneWidth.value - gap, itemHeight.value * 0.8)}px`,
    }
  }
  return {
    left: `${offsetOfSlot(span.start, slotSize.value) + gap / 2}px`,
    width: `${length}px`,
  }
}
/** 泳道几何：横轴=自上而下的行，竖轴=自左而右的列 */
function laneStyle(rowIndex: number): Record<string, string> {
  if (isVertical.value) {
    return { left: `${rowIndex * laneWidth.value}px`, width: `${laneWidth.value}px` }
  }
  return { top: `${rowIndex * rowHeight.value}px`, height: `${rowHeight.value}px` }
}
/** 刻度标签几何：沿轴按槽长铺开 */
function labelStyle(slot: number): Record<string, string> {
  if (isVertical.value) {
    return { top: `${offsetOfSlot(slot, slotSize.value)}px`, height: `${slotSize.value}px` }
  }
  return { left: `${offsetOfSlot(slot, slotSize.value)}px`, width: `${slotSize.value}px` }
}
const editStyle = computed<Record<string, string>>(() => {
  const style: Record<string, string> = {}
  const current = edit.value
  if (!current) return style
  const slot = Math.min(current.start, Math.max(0, slotCount.value - 1))
  /** 区间长度：就地改名框必须覆盖整段（竖轴多槽条目只盖一格会让输入框缩成碎片） */
  const length = Math.max(slotSize.value * (current.end - current.start + 1) - itemGap.value, itemHeight.value * 2.5)
  if (isVertical.value) {
    // 竖轴泳道是列：编辑框必须落在条目所在列，而不是恒落第一列
    const row = rowIndexOf.value.get(current.id) ?? 0
    style.top = `${offsetOfSlot(slot, slotSize.value) + itemGap.value / 2}px`
    style.height = `${Math.max(length, itemHeight.value)}px`
    style.left = `${row * laneWidth.value + itemGap.value / 2}px`
    style.width = `${Math.max(laneWidth.value - itemGap.value, itemHeight.value * 2.5)}px`
    return style
  }
  style.left = `${offsetOfSlot(slot, slotSize.value) + itemGap.value / 2}px`
  style.width = `${length}px`
  style.top = `${laneRows.value.length * rowHeight.value + itemGap.value / 2}px`
  return style
})
const trackStyle = computed(() => {
  if (isVertical.value) {
    return {
      width: `${rulerWidth.value + lanesWidth.value}px`,
      height: `${Math.max(slotCount.value * slotSize.value, viewportSize.value.height)}px`,
      '--tl-slot-w': `${slotSize.value}px`,
    }
  }
  return {
    width: `${Math.max(slotCount.value * slotSize.value, viewportSize.value.width)}px`,
    '--tl-slot-w': `${slotSize.value}px`,
  }
})
const rulerStyle = computed(() => (isVertical.value ? { width: `${rulerWidth.value}px` } : {}))
const lanesStyle = computed(() => (isVertical.value ? { width: `${lanesWidth.value}px` } : { height: `${lanesHeight.value}px` }))

// ── 视口尺寸与滚动 ──
let resizeObserver: ResizeObserver | null = null
function measure(): void {
  const element = viewportRef.value
  if (!element) return
  viewportSize.value = { width: element.clientWidth, height: element.clientHeight }
}
function onScroll(): void {
  const viewport = viewportRef.value
  if (!viewport) return
  scrollOffset.value = isVertical.value ? viewport.scrollTop : viewport.scrollLeft
}
/** 沿轴锚点（视口内坐标）：横轴取 X、竖轴取 Y */
function anchorAlongAxis(event: { clientX: number; clientY: number }): number {
  const rect = viewportRef.value?.getBoundingClientRect()
  if (!rect) return viewportExtent.value / 2
  return isVertical.value ? event.clientY - rect.top : event.clientX - rect.left
}
/** 控件缩放：围绕视口锚点（缺省为沿轴中心）改槽长并保持锚点不动 */
async function zoomAround(factor: number, anchorExtent?: number): Promise<void> {
  const old = slotSize.value
  const next = Math.min(slotLimits.value.max, Math.max(slotLimits.value.min, Math.round(old * factor)))
  if (next === old) return
  const anchor = anchorExtent ?? viewportExtent.value / 2
  const anchorSlot = (scrollOffset.value + anchor) / old
  slotSize.value = next
  await nextTick()
  const viewport = viewportRef.value
  if (viewport) {
    const target = Math.max(0, anchorSlot * next - anchor)
    if (isVertical.value) viewport.scrollTop = target
    else viewport.scrollLeft = target
  }
  onScroll()
  emitZoom()
}
function emitZoom(): void {
  emit('zoom-change', Math.round((slotSize.value / defaultSlotSize.value) * 100))
}
/** 缩放手感沿用既有画布常量（constants ui.graphZoomStep，与思维导图/角色关系图同源） */
function zoomIn(): void {
  void zoomAround(C().ui.graphZoomStep)
}
function zoomOut(): void {
  void zoomAround(1 / C().ui.graphZoomStep)
}
/** 「适应」：沿轴把全部槽位放进视口（横轴=适应宽度、竖轴=适应高度）；不低于可读缩放下的最小槽长 */
function fit(): void {
  slotSize.value = fitSlotSize(viewportExtent.value, slotCount.value, slotLimits.value.min, slotLimits.value.max)
  const viewport = viewportRef.value
  if (viewport) {
    if (isVertical.value) viewport.scrollTop = 0
    else viewport.scrollLeft = 0
  }
  onScroll()
  emitZoom()
}
/**
 * 滚轮口径（三张画布同源）：
 * - Ctrl（macOS 为 Cmd）+ 滚轮 = 缩放，锚点在光标处；
 * - 单独滚轮 = 只滚动：竖轴走浏览器原生上下滚动，横轴换算成左右滚动（不缩放）。
 */
function onWheel(event: WheelEvent): void {
  const delta = wheelDeltaPx(event.deltaY, event.deltaMode, {
    lineHeightPx: C().ui.graphWheelLineHeightPx,
    viewportHeightPx: viewportSize.value.height,
  })
  if (event.ctrlKey || event.metaKey) {
    event.preventDefault()
    const factor = wheelZoomFactor(delta, C().ui.graphZoomWheelSensitivity)
    void zoomAround(factor, anchorAlongAxis(event))
    return
  }
  if (isVertical.value) return
  const viewport = viewportRef.value
  if (!viewport) return
  event.preventDefault()
  viewport.scrollLeft += delta
}

/** 视口坐标 → 槽位（供停靠条拖入落位与双击定位；越界钳制到轴内） */
function slotAtPoint(clientX: number, clientY: number): number | null {
  const viewport = viewportRef.value
  if (!viewport) return null
  const rect = viewport.getBoundingClientRect()
  if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) return null
  const offset = isVertical.value
    ? viewport.scrollTop + (clientY - rect.top)
    : viewport.scrollLeft + (clientX - rect.left)
  const slot = slotFromOffset(offset, slotSize.value)
  return clampSlotSpan(slot, slot, slotCount.value).start
}

/** 沿轴滚动到指定槽位（打开文件时揭示首个定位条目，不做整轴缩放以免标签跳格） */
function revealSlot(slot: number): void {
  const viewport = viewportRef.value
  if (!viewport) return
  const target = Math.max(0, offsetOfSlot(slot, slotSize.value) - 24)
  if (isVertical.value) viewport.scrollTop = target
  else viewport.scrollLeft = target
  onScroll()
}

// ── 拖拽（移动 / 两端伸缩）──
function onItemPointerDown(event: PointerEvent, id: string, start: number, end: number): void {
  if (event.button !== 0) return
  const target = event.target as Element | null
  if (target?.closest('.tl-inline-edit')) return
  commitEdit()
  emit('select', id)
  // 锚点徽标是信息位：点它同样选中条目；章节视图的徽标再由 click 处理器跳章纲，
  // 编年视图的刻度徽标不作动作（旧实现将其整块排除，条目较窄时点中心落在徽标上会完全无响应）
  if (target?.closest('.tl-badge')) return
  startDrag(event, 'move', id, start, end)
}
function onHandlePointerDown(event: PointerEvent, kind: 'left' | 'right', id: string, start: number, end: number): void {
  if (event.button !== 0) return
  commitEdit()
  emit('select', id)
  startDrag(event, kind, id, start, end)
}
function startDrag(event: PointerEvent, kind: 'move' | 'left' | 'right', id: string, start: number, end: number): void {
  const element = (event.currentTarget ?? event.target) as HTMLElement
  element.setPointerCapture?.(event.pointerId)
  drag.value = { kind, itemId: id, startX: event.clientX, startY: event.clientY, origStart: start, origEnd: end, moved: false, tentative: { start, end } }
}
function onItemPointerMove(event: PointerEvent): void {
  const current = drag.value
  if (!current) return
  const delta = isVertical.value ? event.clientY - current.startY : event.clientX - current.startX
  if (!current.moved && Math.abs(delta) < 4) return
  current.moved = true
  const slotDelta = Math.round(delta / slotSize.value)
  let start = current.origStart
  let end = current.origEnd
  if (current.kind === 'move') {
    start = current.origStart + slotDelta
    end = current.origEnd + slotDelta
  } else if (current.kind === 'left') {
    start = Math.min(current.origEnd, current.origStart + slotDelta)
  } else {
    end = Math.max(current.origStart, current.origEnd + slotDelta)
  }
  const clamped = current.kind === 'move'
    ? clampMoveSpan(start, end, slotCount.value)
    : clampSlotSpan(start, end, slotCount.value)
  current.tentative = clamped
  const item = props.items.find(candidate => candidate.id === current.itemId)
  const viewport = viewportRef.value
  const rect = viewport?.getBoundingClientRect()
  if (item && rect) {
    // 提示框宿主是滚动容器本身（position:absolute 属于滚动内容）：坐标必须叠加滚动量，
    // 否则画布已滚动时提示会偏出几十到几百像素，与光标位置脱节
    dragHint.value = {
      x: event.clientX - rect.left + (viewport?.scrollLeft ?? 0) + 12,
      y: event.clientY - rect.top + (viewport?.scrollTop ?? 0) - 26,
      text: badgeText(clamped.start, clamped.end),
    }
  }
}
function onItemPointerUp(): void {
  const current = drag.value
  if (!current) return
  drag.value = null
  dragHint.value = null
  if (!current.moved) return
  if (current.tentative.start === current.origStart && current.tentative.end === current.origEnd) return
  emit('move', current.itemId, current.tentative.start, current.tentative.end)
}
function cancelDrag(): void {
  drag.value = null
  dragHint.value = null
}
/** Escape（仲裁栈层）：拖拽中取消本次拖拽 */
const unregisterEscapeDrag = registerEscapeLayer(() => {
  if (!drag.value) return false
  cancelDrag()
  return true
})
/**
 * Escape（仲裁栈层）：清选中。
 * 走仲裁栈而不是画布元素级处理：刻度面板/右键菜单等浮层开着时，Escape 应先收浮层
 * （画布元素级先消费会让浮层关不掉）。等价口径保留「焦点在画布内才生效」——
 * 焦点在检查器输入框等处时 Escape 不清画布选中。
 */
const unregisterEscapeSelection = registerEscapeLayer(() => {
  // 拖拽层注册在选中层之前（栈顶是选中层）：拖拽中必须先让拖拽层消费 Escape，
  // 否则只清选中、拖拽状态还在，松手后仍会提交移动。返回 false 让分发器继续向下问拖拽层。
  if (drag.value) return false
  if (!props.selectedId) return false
  const active = document.activeElement
  if (!active || !viewportRef.value?.contains(active)) return false
  emit('select', null)
  return true
})

// ── 就地改名 ──
/** 事件目标是否落在就地改名输入框内：文本选择/右键/双击都不得再触发画布手势 */
function isInlineEditTarget(target: EventTarget | null): boolean {
  return Boolean((target as Element | null)?.closest?.('.tl-inline-edit'))
}
function onLaneDblClick(event: MouseEvent): void {
  if (isInlineEditTarget(event.target)) return
  const rect = viewportRef.value?.getBoundingClientRect()
  if (!rect) return
  const itemElement = (event.target as Element | null)?.closest('.tl-item')
  if (itemElement instanceof HTMLElement) {
    const id = itemElement.dataset.itemId ?? ''
    const entry = positioned.value.find(candidate => candidate.item.id === id)
    if (!entry) return
    edit.value = { id, start: entry.start, end: entry.end, value: entry.item.title }
    void nextTick(() => {
      editInputRef.value?.focus()
      editInputRef.value?.select()
    })
    return
  }
  const offset = isVertical.value
    ? (viewportRef.value?.scrollTop ?? 0) + (event.clientY - rect.top)
    : (viewportRef.value?.scrollLeft ?? 0) + (event.clientX - rect.left)
  const slot = slotFromOffset(offset, slotSize.value)
  emit('slot-dblclick', clampSlotSpan(slot, slot, slotCount.value).start)
}
function commitEdit(): void {
  const current = edit.value
  if (!current) return
  edit.value = null
  const original = props.items.find(item => item.id === current.id)
  if (original && original.title !== current.value) emit('rename', current.id, current.value)
}
/** 就地改名的 Enter/Esc 在 IME 合成期让位：Enter 上屏候选、Esc 取消候选，不提交/不关闭编辑框 */
function onInlineEditEnter(event: KeyboardEvent): void {
  if (isImeComposing(event)) return
  event.preventDefault()
  commitEdit()
}
function onInlineEditEscape(event: KeyboardEvent): void {
  if (isImeComposing(event)) return
  event.preventDefault()
  edit.value = null
}

// ── 点击 / 菜单 / 键盘 ──
function onLaneClick(event: MouseEvent): void {
  if (isInlineEditTarget(event.target)) return
  const target = event.target as Element | null
  if (target?.closest('.tl-item')) return
  emit('select', null)
}
function onBadgeClick(item: TimelineItem): void {
  if (props.view !== 'chapter' || item.chapter === null) return
  emit('open-chapter', item.chapter)
}
/** 次级徽标点击：编年视图下的章节锚点徽标是「点徽标跳章纲」入口（章节视图下的编年徽标只是展示位） */
function onSecondaryBadgeClick(item: TimelineItem): void {
  if (props.view !== 'time' || item.chapter === null) return
  emit('open-chapter', item.chapter)
}
function onContextMenu(event: MouseEvent): void {
  if (isInlineEditTarget(event.target)) return
  const rect = viewportRef.value?.getBoundingClientRect()
  if (!rect) return
  const itemElement = (event.target as Element | null)?.closest('.tl-item')
  const itemId = itemElement instanceof HTMLElement ? itemElement.dataset.itemId ?? null : null
  const offset = isVertical.value
    ? (viewportRef.value?.scrollTop ?? 0) + (event.clientY - rect.top)
    : (viewportRef.value?.scrollLeft ?? 0) + (event.clientX - rect.left)
  const slot = slotFromOffset(offset, slotSize.value)
  emit('context-menu', { x: event.clientX - rect.left, y: event.clientY - rect.top, itemId, slot: clampSlotSpan(slot, slot, slotCount.value).start })
}
function onKeydown(event: KeyboardEvent): void {
  // 就地改名输入框在画布内：Backspace/Delete/方向键属于文本编辑，bubble 到画布后
  // 会把「删字」执行成「删事件」、把「移光标」执行成「移事件」——焦点在可编辑控件时一律让位
  const target = event.target as Element | null
  if (target?.closest('input, textarea, [contenteditable="true"]')) return
  const id = props.selectedId
  if (!id) return
  const entry = positioned.value.find(candidate => candidate.item.id === id)
  if (!entry) return
  if (event.key === 'Delete' || event.key === 'Backspace') {
    event.preventDefault()
    emit('remove', id)
    return
  }
  // 沿轴方向键随朝向切换：横轴用 ←/→，竖轴用 ↑/↓（竖轴的「时间向后」是向下）
  const backwardKey = isVertical.value ? 'ArrowUp' : 'ArrowLeft'
  const forwardKey = isVertical.value ? 'ArrowDown' : 'ArrowRight'
  if (event.key !== backwardKey && event.key !== forwardKey) return
  event.preventDefault()
  const delta = event.key === forwardKey ? 1 : -1
  const span = event.shiftKey
    ? { start: entry.start, end: entry.end + delta }
    : { start: entry.start + delta, end: entry.end + delta }
  // 整体移动保持跨度（键盘与拖拽同口径）；Shift+方向键是改跨度，用逐端钳制
  const clamped = event.shiftKey
    ? clampSlotSpan(span.start, span.end, slotCount.value)
    : clampMoveSpan(span.start, span.end, slotCount.value)
  if (clamped.start === entry.start && clamped.end === entry.end) return
  emit('move', id, clamped.start, clamped.end)
}

// ── 生命周期 ──
watch(() => props.selectedId, id => {
  if (!id) return
  const entry = positioned.value.find(candidate => candidate.item.id === id)
  const viewport = viewportRef.value
  if (!entry || !viewport) return
  const start = offsetOfSlot(entry.start, slotSize.value)
  const end = offsetOfSlot(entry.end + 1, slotSize.value)
  if (isVertical.value) {
    if (start < viewport.scrollTop) viewport.scrollTop = start - 16
    else if (end > viewport.scrollTop + viewport.clientHeight) viewport.scrollTop = end - viewport.clientHeight + 16
  } else {
    if (start < viewport.scrollLeft) viewport.scrollLeft = start - 16
    else if (end > viewport.scrollLeft + viewport.clientWidth) viewport.scrollLeft = end - viewport.clientWidth + 16
  }
})
watch(() => [props.view, props.marks.length, props.items.length], () => { cancelDrag(); commitEdit() })
/** 朝向切换：几何整体转置，滚动位置与缩放归零重来（沿用旧朝向的缩放没有意义） */
watch(() => props.orientation, () => {
  const viewport = viewportRef.value
  if (viewport) {
    viewport.scrollLeft = 0
    viewport.scrollTop = 0
  }
  scrollOffset.value = 0
  slotSize.value = defaultSlotSize.value
  emitZoom()
})
let unmounted = false
onBeforeUnmount(() => {
  unmounted = true
  resizeObserver?.disconnect()
  resizeObserver = null
  unregisterEscapeDrag()
  unregisterEscapeSelection()
})

/** 首次挂载后的容器测量与观察（父组件经 ref 调用 zoomIn/zoomOut/fit） */
function attach(): void {
  // 延后到挂载后再建观察器；卸载先于挂载回调时（切标签/切编辑面）直接早退，
  // 否则会留下一个观察游离元素的 ResizeObserver，onBeforeUnmount 不会再跑第二次
  if (unmounted) return
  measure()
  const element = viewportRef.value
  if (!element) return
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver?.disconnect()
    resizeObserver = new ResizeObserver(() => { measure() })
    resizeObserver.observe(element)
  }
}
onMounted(attach)

defineExpose({ zoomIn, zoomOut, fit, slotAtPoint, revealSlot, isEditing: () => edit.value !== null })
</script>

<style scoped>
.tl-canvas { position: relative; flex: 1 1 auto; min-height: 0; overflow: auto; background: var(--ink-canvas-sub); outline: none; }
.tl-canvas.is-dragging { cursor: grabbing; }
.tl-track { position: relative; min-width: 100%; }
.tl-track, .tl-lanes { user-select: none; }
.tl-canvas.is-vertical .tl-track { display: flex; align-items: stretch; min-height: 100%; }
.tl-ruler {
  position: sticky;
  top: 0;
  z-index: 2;
  height: var(--tl-ruler-h);
  border-bottom: 1px solid var(--ink-line);
  background: var(--ink-panel);
  background-image: repeating-linear-gradient(to right, var(--ink-line) 0 1px, transparent 1px var(--tl-slot-w));
}
.tl-canvas.is-vertical .tl-ruler {
  top: auto;
  left: 0;
  height: auto;
  align-self: stretch;
  border-bottom: none;
  border-right: 1px solid var(--ink-line);
  background-image: repeating-linear-gradient(to bottom, var(--ink-line) 0 1px, transparent 1px var(--tl-slot-w));
}
.tl-slot-label {
  position: absolute;
  top: 0;
  display: flex;
  align-items: center;
  padding: 0 var(--ink-sp-1);
  height: var(--tl-ruler-h);
  font-size: calc(var(--ink-fs-xs) * var(--tl-text-scale));
  color: var(--ink-text-sub);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  pointer-events: none;
}
.tl-canvas.is-vertical .tl-slot-label {
  top: auto;
  left: 0;
  width: 100%;
  height: auto;
  padding: 0 var(--ink-sp-2);
}
.tl-lanes {
  position: relative;
  background-image: repeating-linear-gradient(to right, var(--ink-border-light) 0 1px, transparent 1px var(--tl-slot-w));
}
.tl-canvas.is-vertical .tl-lanes {
  flex: 1 1 auto;
  height: 100%;
  background-image: repeating-linear-gradient(to bottom, var(--ink-border-light) 0 1px, transparent 1px var(--tl-slot-w));
}
.tl-lane { position: absolute; left: 0; right: 0; }
.tl-canvas.is-vertical .tl-lane { left: auto; right: auto; top: 0; bottom: 0; }
.tl-item {
  position: absolute;
  top: calc(var(--tl-item-gap) / 2);
  height: var(--tl-item-h);
  display: flex;
  align-items: center;
  gap: calc(var(--tl-item-gap) / 2);
  padding: 0 var(--tl-item-gap);
  border: 1px solid var(--ink-border);
  border-radius: var(--ink-radius-sm);
  background: var(--ink-panel-raised);
  color: var(--ink-text);
  cursor: grab;
  box-shadow: var(--ink-shadow-sm);
  touch-action: none;
  /* 条目内容按「标题优先」排布：徽标与时间短语先让位，标题始终留得住（挤掉标题的画布只剩一排重复日期） */
  overflow: hidden;
  /* 容器查询：条目自身是尺寸查询容器——窄条目放不下时间短语（只剩碎屑）时整体让位，
     放大后时间短语自动回来（竖轴条目有整列宽度，始终显示） */
  container-type: inline-size;
}
@container (max-width: 170px) {
  .tl-item-time { display: none; }
}
.tl-canvas.is-vertical .tl-item {
  top: auto;
  /* 竖轴条目是「高盒子」：标题独占首行，锚点徽标与时间短语落其下（横轴一行装不下时标题被挤没） */
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  gap: calc(var(--tl-item-gap) * 0.35);
  padding: calc(var(--tl-item-gap) * 0.7) var(--tl-item-gap);
}
.tl-canvas.is-vertical .tl-item-title { order: -1; flex: 0 1 auto; width: 100%; min-width: 0; }
.tl-canvas.is-vertical .tl-badge, .tl-canvas.is-vertical .tl-item-time { flex: 0 1 auto; max-width: 100%; }
.tl-item:hover { border-color: var(--ink-accent-line); }
.tl-item.is-selected { border-color: var(--ink-accent); box-shadow: 0 0 0 2px var(--ink-accent-soft); }
.tl-item.is-dragging { cursor: grabbing; opacity: 0.9; z-index: 3; }
.tl-item.is-range { border-style: solid; }
/* 标题：主内容，最小留 3em，其余按可用宽度省略 */
.tl-item-title { flex: 1 1 auto; min-width: 3em; font-size: calc(var(--ink-fs-sm) * var(--tl-text-scale)); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
/* 徽标与时间短语：次要信息，宽度不足时先被压掉（flex-shrink 权重高）。
   编年视图的徽标与刻度尺重复，宽度不足时整体让位给标题；
   章节视图的徽标短且是「点徽标跳章纲」入口，保持完整不缩。 */
.tl-badge {
  flex: 0 20 auto;
  min-width: 0;
  max-width: 30%;
  font-size: calc(var(--ink-fs-micro) * var(--tl-text-scale));
  color: var(--ink-accent);
  border: 1px solid var(--ink-accent-line);
  border-radius: var(--ink-radius-xs);
  padding: 0 3px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tl-canvas.is-chapter-view .tl-badge { flex: 0 0 auto; max-width: 40%; }
/* 次级徽标（另一族锚点）：弱化显示，不与主徽标争位；可点击时同主徽标的指针反馈 */
.tl-badge-sub { flex: 0 20 auto; max-width: 30%; color: var(--ink-text-sub); border-style: dashed; border-color: var(--ink-border); }
.tl-badge.is-clickable { cursor: pointer; }
.tl-badge.is-clickable:hover { background: var(--ink-surface-hover); }
.tl-item-time { flex: 0 30 auto; min-width: 0; max-width: 30%; font-size: calc(var(--ink-fs-micro) * var(--tl-text-scale)); color: var(--ink-text-sub); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
/* 低缩放（is-compact）：徽标与时间短语整体让位——字号停在可读下限后，格子里的可读宽度只够标题；
   信息不丢：完整锚点与时间短语仍在本条目的 title 提示里。 */
.tl-canvas.is-compact .tl-badge, .tl-canvas.is-compact .tl-item-time { display: none; }
.tl-canvas.is-compact .tl-item-title { flex: 1 1 auto; min-width: 0; }
.tl-handle { position: absolute; top: 0; bottom: 0; width: calc(7px * var(--tl-text-scale)); cursor: ew-resize; opacity: 0; }
.tl-handle-left { left: -1px; }
.tl-handle-right { right: -1px; }
/* 竖轴：把手移到上下两端（沿轴=竖直），拖拽方向随之转成上下 */
.tl-canvas.is-vertical .tl-handle { top: auto; bottom: auto; left: 0; right: 0; width: auto; height: calc(7px * var(--tl-text-scale)); cursor: ns-resize; }
.tl-canvas.is-vertical .tl-handle-left { top: -1px; }
.tl-canvas.is-vertical .tl-handle-right { bottom: -1px; }
.tl-item:hover .tl-handle, .tl-item.is-selected .tl-handle { opacity: 1; background: linear-gradient(to bottom, transparent, var(--ink-accent-line), transparent); }
.tl-canvas.is-vertical .tl-item:hover .tl-handle, .tl-canvas.is-vertical .tl-item.is-selected .tl-handle { background: linear-gradient(to right, transparent, var(--ink-accent-line), transparent); }
.tl-inline-edit {
  position: absolute;
  z-index: 4;
  height: var(--tl-item-h);
  padding: 0 var(--ink-sp-2);
  border: 1px solid var(--ink-accent);
  border-radius: var(--ink-radius-sm);
  background: var(--ink-panel);
  color: var(--ink-text);
  font: inherit;
  font-size: calc(var(--ink-fs-sm) * var(--tl-text-scale));
}
.tl-canvas-hint { position: absolute; inset: 0; display: grid; place-content: center; justify-items: center; gap: var(--ink-sp-1); color: var(--ink-text-sub); background: var(--ink-panel-sub); pointer-events: none; }
.tl-canvas-hint p { margin: 0; }
.tl-canvas-hint-sub { font-size: var(--ink-fs-xs); color: var(--ink-text-disabled); }
.tl-drag-hint { position: absolute; z-index: 5; padding: 1px var(--ink-sp-2); border-radius: var(--ink-radius-xs); background: var(--ink-panel); border: 1px solid var(--ink-accent-line); color: var(--ink-text); font-size: var(--ink-fs-xs); pointer-events: none; white-space: nowrap; }
</style>
