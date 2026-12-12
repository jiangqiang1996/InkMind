// 画布平移边界与滚动条映射（renderer/utils/canvas-pan）口径：
// - 内容 + 两侧留白超过视口才有滚动余量（滚动条出现）；
// - 平移被钳制在内容边界上（到边即停），内容装得下时仍可在视口内挪动；
// - 滑块长度按视口占「内容 + 留白」的比例，位置按平移进度，内容极长时按最短长度兜底。
import { describe, it, expect } from 'vitest'
import {
  axisLayout,
  clampToRange,
  progressToTranslation,
  scrollbarMetrics,
  translationToProgress,
} from '../../../../src/renderer/utils/canvas-pan'

describe('axisLayout', () => {
  it('内容装得下：没有滚动余量，但可在视口内自由挪动（留白内侧到另一端）', () => {
    const layout = axisLayout(0, 400, 1, 800, 32)
    expect(layout.contentPx).toBe(400)
    expect(layout.scrollable).toBe(false)
    expect(layout.scrollSpanPx).toBe(0)
    expect(layout.edgeMin).toBe(32)
    expect(layout.edgeMax).toBe(800 - 32 - 400)
    expect(layout.translateMin).toBe(32)
    expect(layout.translateMax).toBe(368)
  })

  it('缩放后内容溢出：边界收到内容边缘，滚动余量 = 内容 + 两侧留白 - 视口', () => {
    const layout = axisLayout(0, 800, 2, 800, 32)
    expect(layout.contentPx).toBe(1600)
    expect(layout.scrollable).toBe(true)
    expect(layout.scrollSpanPx).toBe(1600 + 64 - 800)
    expect(layout.edgeMin).toBe(800 - 32 - 1600)
    expect(layout.edgeMax).toBe(32)
    expect(layout.translateMin).toBe(-832)
    expect(layout.translateMax).toBe(32)
  })

  it('内容世界起点不为零时，平移范围按起点平移（屏幕基准 = 起点 × 缩放）', () => {
    const layout = axisLayout(-100, 400, 2, 800, 32)
    expect(layout.contentStartPx).toBe(-200)
    expect(layout.contentPx).toBe(1000)
    expect(layout.translateMin).toBe(layout.edgeMin + 200)
    expect(layout.translateMax).toBe(layout.edgeMax + 200)
  })

  it('临界点连续：内容 + 两侧留白恰好等于视口时没有余量，上下界重合', () => {
    const layout = axisLayout(0, 736, 1, 800, 32)
    expect(layout.scrollable).toBe(false)
    expect(layout.edgeMin).toBe(32)
    expect(layout.edgeMax).toBe(32)
  })

  it('非法输入回落到安全值（缩放 0 / NaN 视口不产生 NaN 边界）', () => {
    const layout = axisLayout(0, 100, 0, Number.NaN, Number.NaN)
    expect(layout.contentPx).toBe(100)
    expect(layout.viewportPx).toBe(0)
    expect(Number.isFinite(layout.translateMin)).toBe(true)
    expect(Number.isFinite(layout.translateMax)).toBe(true)
  })
})

describe('clampToRange', () => {
  it('钳制到区间；非数值回落下界', () => {
    expect(clampToRange(5, 0, 10)).toBe(5)
    expect(clampToRange(-3, 0, 10)).toBe(0)
    expect(clampToRange(42, 0, 10)).toBe(10)
    expect(clampToRange(Number.NaN, 0, 10)).toBe(0)
  })
})

describe('平移进度 ↔ 平移量', () => {
  const layout = axisLayout(0, 800, 2, 800, 32)

  it('进度 0 = 滚到最前（内容近端贴住留白），进度 1 = 滚到最后', () => {
    expect(progressToTranslation(layout, 0)).toBe(layout.translateMax)
    expect(progressToTranslation(layout, 1)).toBe(layout.translateMin)
    expect(translationToProgress(layout, layout.translateMax)).toBe(0)
    expect(translationToProgress(layout, layout.translateMin)).toBe(1)
  })

  it('往返等价（拖动滚动条与反向读数同源）', () => {
    for (const progress of [0, 0.25, 0.5, 0.75, 1]) {
      const translation = progressToTranslation(layout, progress)
      expect(translationToProgress(layout, translation)).toBeCloseTo(progress, 6)
    }
  })

  it('无滚动余量时进度恒为 0', () => {
    const fits = axisLayout(0, 100, 1, 800, 32)
    expect(translationToProgress(fits, 123)).toBe(0)
  })
})

describe('scrollbarMetrics', () => {
  it('装得下时不出现滑块', () => {
    const fits = axisLayout(0, 100, 1, 800, 32)
    expect(scrollbarMetrics(fits, 0, 600, 24)).toEqual({ visible: false, thumbPx: 0, offsetPx: 0 })
  })

  it('滑块长度 = 视口 /（内容 + 留白），位置随平移进度移动', () => {
    const layout = axisLayout(0, 800, 2, 800, 32)
    const atStart = scrollbarMetrics(layout, layout.translateMax, 800, 24)
    expect(atStart.visible).toBe(true)
    expect(atStart.thumbPx).toBeCloseTo(800 / 1664 * 800, 6)
    expect(atStart.offsetPx).toBe(0)

    const atEnd = scrollbarMetrics(layout, layout.translateMin, 800, 24)
    expect(atEnd.offsetPx).toBeCloseTo(800 - atStart.thumbPx, 6)

    const half = scrollbarMetrics(layout, progressToTranslation(layout, 0.5), 800, 24)
    expect(half.offsetPx).toBeCloseTo((800 - atStart.thumbPx) / 2, 6)
  })

  it('内容极长时滑块按最短长度兜底，不缩成不可抓取的细线', () => {
    const huge = axisLayout(0, 100000, 1, 800, 32)
    const metrics = scrollbarMetrics(huge, huge.translateMax, 600, 24)
    expect(metrics.thumbPx).toBe(24)
  })

  it('轨道尚未测量（0）时不显示', () => {
    const layout = axisLayout(0, 800, 2, 800, 32)
    expect(scrollbarMetrics(layout, 0, 0, 24).visible).toBe(false)
  })
})
