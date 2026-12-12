// 时间轴画布的几何纯函数（自研离散槽位画布的唯一坐标真源）：
// 视图 = 有序槽位数组（章节视图：第 1..N 章；编年视图：marks 数组），一格一槽，无连续时间概念。
// 组件只做渲染与指针跟踪，全部定位/换算/分行算法在这里，便于单测钉死。
import { itemSlotSpan, type TimelineAxis, type TimelineItem, type TimelineMark } from '@shared/timeline-format'

/** 视图下的槽位总数（编年视图 = 刻度条数；章节视图 = 最小格数或已用最大章号 + 余量） */
export function slotCountOf(view: TimelineAxis, marks: readonly TimelineMark[], items: readonly TimelineItem[], opts: { minSlots: number; slotMargin: number }): number {
  if (view === 'time') return marks.length
  let maxUsed = 0
  for (const item of items) {
    const span = itemSlotSpan(item, 'chapter', marks)
    if (span) maxUsed = Math.max(maxUsed, span.end + 1)
  }
  return Math.max(opts.minSlots, maxUsed + opts.slotMargin)
}

/**
 * 画布朝向：horizontal = 时间自左向右（槽位沿 X 轴，滚轮左右滚动）；
 * vertical = 时间自上向下（槽位沿 Y 轴，滚轮上下滚动）。
 * 两种朝向共用同一套槽位几何，只是把「沿轴方向」与「泳道方向」对调。
 */
export type TimelineOrientation = 'horizontal' | 'vertical'

/** 槽位区间钳制到 [0, slotCount-1] 且保持 start ≤ end；slotCount=0 时返回 {0,0}（调用方不渲染） */
export function clampSlotSpan(start: number, end: number, slotCount: number): { start: number; end: number } {
  const maxIndex = Math.max(0, slotCount - 1)
  const from = Math.min(Math.max(0, Math.round(Math.min(start, end))), maxIndex)
  const to = Math.min(Math.max(0, Math.round(Math.max(start, end))), maxIndex)
  return { start: from, end: to }
}

/** 整体平移的区间钳制：保持区间长度，只在越界时把整段推回轴内。
 *  clampSlotSpan 逐端钳制，把 2–5 拖到轴左侧会压成 0–0（范围信息永久丢失）；
 *  移动手势必须保持跨度，伸缩手柄才用逐端钳制（那里本就在改跨度）。 */
export function clampMoveSpan(start: number, end: number, slotCount: number): { start: number; end: number } {
  const maxIndex = Math.max(0, slotCount - 1)
  const low = Math.round(Math.min(start, end))
  const high = Math.round(Math.max(start, end))
  const span = Math.min(high - low, maxIndex)
  const from = Math.min(Math.max(0, low), Math.max(0, maxIndex - span))
  return { start: from, end: from + span }
}

/**
 * 行分配（贪心首次适配）：同行的区间互不重叠；输入须按 start 升序（同 start 保持原序）。
 *
 * 只记每行最后一个区间的终点：输入按 start 升序时，行内区间互不重叠且终点单调递增
 * （后一区间的 start 大于前一区间的 end，而 end ≥ start），因此「行尾 < 本区间 start」
 * 就是该行可用的充要条件。原实现逐行扫描行内全部区间，长事件轴上是 O(n·行数·行内条目)
 * 的三重放大；这里降为 O(n·行数) 且不改变首次适配的行号结果。
 */
export function packRows(items: readonly { id: string; start: number; end: number }[]): Map<string, number> {
  const rowEnds: number[] = []
  const result = new Map<string, number>()
  for (const item of items) {
    let row = 0
    while (row < rowEnds.length && rowEnds[row] >= item.start) row += 1
    if (row === rowEnds.length) rowEnds.push(item.end)
    else rowEnds[row] = item.end
    result.set(item.id, row)
  }
  return result
}

/** 标签步长：槽宽不足最小间距时隔 k 格显示一个标签（至少 1） */
export function labelStride(slotWidth: number, minSpacing: number): number {
  if (slotWidth <= 0) return 1
  return Math.max(1, Math.ceil(minSpacing / slotWidth))
}

/** 可见槽位区间（含两端；用于标签窗口化，避免渲染上千个标签） */
export function visibleSlotRange(scrollOffset: number, viewportExtent: number, slotSize: number, slotCount: number): { first: number; last: number } {
  if (slotSize <= 0 || slotCount <= 0) return { first: 0, last: -1 }
  const first = Math.max(0, Math.floor(scrollOffset / slotSize) - 1)
  const last = Math.min(slotCount - 1, Math.ceil((scrollOffset + viewportExtent) / slotSize) + 1)
  return { first, last }
}

/**
 * 可见区内的标签槽位（按 step 对齐到全局槽序，而非从可见区首格起算）。
 *
 * 读取窗口的 first 是任意滚动位置，直接 `first + k*step` 会随滚动偏移整体漂移；
 * 若再按 `slot % step === 0` 过滤，first 不对齐时会把整条刻度尺过滤成空白。
 * 这里统一从「第一个 ≥ first 的 step 倍数」起算，保证任何滚动偏移下都有等距标签。
 */
export function labelSlotsInRange(first: number, last: number, step: number): number[] {
  if (!Number.isFinite(first) || !Number.isFinite(last) || last < first || step < 1) return []
  const start = Math.ceil(Math.max(0, first) / step) * step
  const slots: number[] = []
  for (let slot = start; slot <= last; slot += step) slots.push(slot)
  return slots
}

/** 沿轴偏移（px）→ 槽位下标（未钳制，调用方按 slotCount 钳制） */
export function slotFromOffset(offset: number, slotSize: number): number {
  if (slotSize <= 0) return 0
  return Math.floor(offset / slotSize)
}

/** 槽位下标 → 沿轴偏移左边缘 px */
export function offsetOfSlot(slot: number, slotSize: number): number {
  return slot * slotSize
}

/** 「适应」的槽长：视口内放下全部槽位，钳制到 [minSlotSize, maxSlotSize] */
export function fitSlotSize(viewportExtent: number, slotCount: number, minSlotSize: number, maxSlotSize: number): number {
  if (slotCount <= 0) return maxSlotSize
  const usable = Math.max(120, viewportExtent - 24)
  return Math.min(maxSlotSize, Math.max(minSlotSize, Math.floor(usable / slotCount)))
}

/** 画布缩放比（槽长 / 该朝向 100% 的槽长）；非法输入回落 1（不缩放） */
export function timelineZoom(slotSize: number, defaultSlotSize: number): number {
  if (!Number.isFinite(slotSize) || !Number.isFinite(defaultSlotSize) || defaultSlotSize <= 0 || slotSize <= 0) return 1
  return slotSize / defaultSlotSize
}

/**
 * 字号缩放比：放大时与画布同步放大；缩小时停在 textMinScale。
 * 布局（槽长）可以继续压缩以看到更长的时间跨度，字号停在可读下限——
 * 缩到「看不见字」的根因是字号被无限压小，而不是间距变小。
 */
export function timelineTextScale(zoom: number, textMinScale: number): number {
  if (!Number.isFinite(zoom) || zoom <= 0) return textMinScale
  return Math.max(zoom, textMinScale)
}

/** 缩放范围与物理槽宽范围求交后的有效槽长区间（保底不交叉：min ≤ max） */
export function slotBounds(
  defaultSlotSize: number,
  zoomRange: { min: number; max: number },
  hardRange: { min: number; max: number },
): { min: number; max: number } {
  const min = Math.max(hardRange.min, Math.round(defaultSlotSize * zoomRange.min))
  const max = Math.min(hardRange.max, Math.round(defaultSlotSize * zoomRange.max))
  return { min: Math.min(min, max), max }
}

/** 视图槽位的显示标签（章节视图「第N章」；编年视图取刻度文本，越界给空串） */
export function slotLabel(view: TimelineAxis, marks: readonly TimelineMark[], slot: number): string {
  if (view === 'chapter') return `第${slot + 1}章`
  return marks[slot]?.label ?? ''
}
