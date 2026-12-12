// 时间轴画布几何（renderer/utils/timeline-layout）：槽位数、行分配、标签窗口与坐标换算纯函数。
import { describe, it, expect } from 'vitest'
import { createTimelineDocument, createTimelineItem, type TimelineItem, type TimelineMark } from '@shared/timeline-format'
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
} from '../../../../src/renderer/utils/timeline-layout'

const MARKS: TimelineMark[] = [
  { id: 'm1', label: '天启元年' },
  { id: 'm2', label: '天启三年' },
]

function item(patch: Partial<TimelineItem>): TimelineItem {
  return { ...createTimelineItem('事件'), id: 'e1', ...patch }
}

describe('slotCountOf', () => {
  it('编年视图 = 刻度条数（无刻度即 0）', () => {
    expect(slotCountOf('time', MARKS, [item({ from: 'm1' })], { minSlots: 24, slotMargin: 4 })).toBe(2)
    expect(slotCountOf('time', [], [], { minSlots: 24, slotMargin: 4 })).toBe(0)
  })

  it('章节视图 = max(最小格数, 最大已用章号 + 余量)', () => {
    expect(slotCountOf('chapter', [], [], { minSlots: 24, slotMargin: 4 })).toBe(24)
    expect(slotCountOf('chapter', [], [item({ chapter: 2 })], { minSlots: 24, slotMargin: 4 })).toBe(24)
    expect(slotCountOf('chapter', [], [item({ chapter: 30, endChapter: 33 })], { minSlots: 24, slotMargin: 4 })).toBe(37)
  })
})

describe('clampSlotSpan', () => {
  it('钳制到轴内并保持 start ≤ end', () => {
    expect(clampSlotSpan(-3, 2, 10)).toEqual({ start: 0, end: 2 })
    expect(clampSlotSpan(5, 99, 10)).toEqual({ start: 5, end: 9 })
    expect(clampSlotSpan(4, 1, 10)).toEqual({ start: 1, end: 4 })
    expect(clampSlotSpan(0, 0, 0)).toEqual({ start: 0, end: 0 })
    expect(clampSlotSpan(1.4, 2.6, 10)).toEqual({ start: 1, end: 3 })
  })
})

describe('clampMoveSpan', () => {
  it('整体平移保持跨度，越界时整段推回轴内', () => {
    expect(clampMoveSpan(2, 5, 10)).toEqual({ start: 2, end: 5 })
    expect(clampMoveSpan(-3, 0, 10)).toEqual({ start: 0, end: 3 })
    expect(clampMoveSpan(8, 12, 10)).toEqual({ start: 5, end: 9 })
    expect(clampMoveSpan(0, 0, 0)).toEqual({ start: 0, end: 0 })
  })

  it('跨度超过整轴时收敛为整轴（不产生负长度）', () => {
    expect(clampMoveSpan(-2, 20, 6)).toEqual({ start: 0, end: 5 })
  })
})

describe('packRows', () => {
  it('重叠区间分行、不重叠区间同行（按输入顺序贪心）', () => {
    const rows = packRows([
      { id: 'a', start: 0, end: 1 },
      { id: 'b', start: 1, end: 1 },
      { id: 'c', start: 3, end: 4 },
      { id: 'd', start: 0, end: 9 },
    ])
    expect(rows.get('a')).toBe(0)
    expect(rows.get('b')).toBe(1)
    expect(rows.get('c')).toBe(0)
    expect(rows.get('d')).toBe(2)
  })

  it('空输入返回空表', () => {
    expect(packRows([]).size).toBe(0)
  })
})

describe('labelStride / visibleSlotRange', () => {
  it('标签步长按最小间距取整（下限 1；槽宽为 0 时兜底 1）', () => {
    expect(labelStride(96, 72)).toBe(1)
    expect(labelStride(30, 72)).toBe(3)
    expect(labelStride(0, 72)).toBe(1)
  })

  it('可见区间含两端并各留一格缓冲；空轴返回空区间', () => {
    expect(visibleSlotRange(0, 300, 100, 20)).toEqual({ first: 0, last: 4 })
    expect(visibleSlotRange(500, 300, 100, 20)).toEqual({ first: 4, last: 9 })
    expect(visibleSlotRange(0, 300, 100, 0)).toEqual({ first: 0, last: -1 })
    expect(visibleSlotRange(0, 300, 0, 20)).toEqual({ first: 0, last: -1 })
  })

  it('标签槽位对齐全局步长：可见区首格不对齐时仍产出等距标签（旧实现会整条空白）', () => {
    // 槽宽 70 → 步长 2；滚动到 slot 1（first=0/1 任意）时，对齐点必须是 0/2/4… 而不是 1/3/5…
    expect(labelSlotsInRange(1, 9, 2)).toEqual([2, 4, 6, 8])
    expect(labelSlotsInRange(0, 9, 2)).toEqual([0, 2, 4, 6, 8])
    expect(labelSlotsInRange(5, 5, 3)).toEqual([])
    expect(labelSlotsInRange(5, 6, 3)).toEqual([6])
    // 非法入参不产出（步长 0 / 区间倒置 / NaN）
    expect(labelSlotsInRange(0, 9, 0)).toEqual([])
    expect(labelSlotsInRange(9, 1, 2)).toEqual([])
    expect(labelSlotsInRange(Number.NaN, 9, 2)).toEqual([])
  })
})

describe('slotFromOffset / offsetOfSlot', () => {
  it('沿轴偏移与槽位互转（向下取整；槽长 0 兜底 0）', () => {
    expect(slotFromOffset(0, 96)).toBe(0)
    expect(slotFromOffset(95, 96)).toBe(0)
    expect(slotFromOffset(96, 96)).toBe(1)
    expect(slotFromOffset(-5, 96)).toBe(-1)
    expect(slotFromOffset(50, 0)).toBe(0)
    expect(offsetOfSlot(3, 96)).toBe(288)
  })
})

describe('fitSlotSize', () => {
  it('放下全部槽位并钳制到上下限；空轴取上限', () => {
    expect(fitSlotSize(1000, 5, 28, 280)).toBe(195)
    expect(fitSlotSize(1000, 100, 28, 280)).toBe(28)
    expect(fitSlotSize(200, 1, 28, 280)).toBe(176)
    expect(fitSlotSize(1000, 0, 28, 280)).toBe(280)
  })
})

describe('timelineZoom / timelineTextScale / slotBounds', () => {
  it('缩放比 = 槽长 / 该朝向 100% 槽长；非法值回落 1', () => {
    expect(timelineZoom(140, 140)).toBe(1)
    expect(timelineZoom(70, 140)).toBe(0.5)
    expect(timelineZoom(176, 88)).toBe(2)
    expect(timelineZoom(0, 140)).toBe(1)
    expect(timelineZoom(Number.NaN, 140)).toBe(1)
    expect(timelineZoom(70, 0)).toBe(1)
  })

  it('字号随放大同步放大，缩小时停在可读下限（不再跟着布局压小）', () => {
    expect(timelineTextScale(2, 0.92)).toBe(2)
    expect(timelineTextScale(1, 0.92)).toBe(1)
    expect(timelineTextScale(0.5, 0.92)).toBe(0.92)
    expect(timelineTextScale(0, 0.92)).toBe(0.92)
    expect(timelineTextScale(Number.NaN, 0.92)).toBe(0.92)
  })

  it('有效槽长区间 = 缩放范围 ∩ 物理槽宽范围（横轴 50%–200% → 70–280px）', () => {
    expect(slotBounds(140, { min: 0.5, max: 2 }, { min: 28, max: 280 })).toEqual({ min: 70, max: 280 })
    // 竖轴基准 88px：同一缩放范围得到 44–176px，物理上限 280 不参与
    expect(slotBounds(88, { min: 0.5, max: 2 }, { min: 28, max: 280 })).toEqual({ min: 44, max: 176 })
    // 物理区间更窄时以物理区间为准；上下界交叉时退化为不交叉区间
    expect(slotBounds(140, { min: 0.5, max: 2 }, { min: 100, max: 120 })).toEqual({ min: 100, max: 120 })
    expect(slotBounds(140, { min: 2, max: 0.5 }, { min: 28, max: 280 })).toEqual({ min: 70, max: 70 })
  })
})

describe('slotLabel', () => {
  it('章节视图给「第N章」；编年视图取刻度文本，越界给空串', () => {
    expect(slotLabel('chapter', MARKS, 0)).toBe('第1章')
    expect(slotLabel('chapter', MARKS, 12)).toBe('第13章')
    expect(slotLabel('time', MARKS, 1)).toBe('天启三年')
    expect(slotLabel('time', MARKS, 5)).toBe('')
  })
})
