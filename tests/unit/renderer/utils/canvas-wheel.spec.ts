// 画布滚轮口径（renderer/utils/canvas-wheel）：三张画布（思维导图/角色关系图/时间轴）共用。
// 契约：Ctrl+滚轮 = 缩放（灵敏度取出厂常量），单独滚轮 = 只滚动不缩放。
import { describe, it, expect } from 'vitest'
import {
  CANVAS_ZOOM_SURFACE_ATTR,
  clampZoom,
  isCanvasZoomSurface,
  wheelDeltaPx,
  wheelZoomFactor,
} from '../../../../src/renderer/utils/canvas-wheel'

describe('wheelDeltaPx', () => {
  it('像素模式原值返回', () => {
    expect(wheelDeltaPx(-120, 0, { lineHeightPx: 16 })).toBe(-120)
  })
  it('行模式按行高折算（Firefox 桌面端）', () => {
    expect(wheelDeltaPx(-3, 1, { lineHeightPx: 16 })).toBe(-48)
  })
  it('页模式按视口高折算；缺视口高或尚未测量（0）时按行高兜底', () => {
    expect(wheelDeltaPx(1, 2, { lineHeightPx: 16, viewportHeightPx: 800 })).toBe(800)
    expect(wheelDeltaPx(1, 2, { lineHeightPx: 16 })).toBe(16)
    expect(wheelDeltaPx(1, 2, { lineHeightPx: 16, viewportHeightPx: 0 })).toBe(16)
  })
})

describe('wheelZoomFactor', () => {
  it('向上滚（负增量）放大、向下滚缩小', () => {
    expect(wheelZoomFactor(-100, 0.0022)).toBeGreaterThan(1)
    expect(wheelZoomFactor(100, 0.0022)).toBeLessThan(1)
  })
  it('一格常见滚动量（100px）约合 1.25 倍，与工具栏缩放步进同量级', () => {
    expect(wheelZoomFactor(-100, 0.0022)).toBeCloseTo(1.25, 1)
  })
  it('零增量与非数值为恒等（不产生变换）', () => {
    expect(wheelZoomFactor(0, 0.0022)).toBe(1)
    expect(wheelZoomFactor(Number.NaN, 0.0022)).toBe(1)
  })
})

describe('clampZoom', () => {
  it('钳制到上下限；非数值回落下限', () => {
    expect(clampZoom(1.5, 0.35, 4)).toBe(1.5)
    expect(clampZoom(9, 0.35, 4)).toBe(4)
    expect(clampZoom(0.01, 0.35, 4)).toBe(0.35)
    expect(clampZoom(Number.NaN, 0.35, 4)).toBe(0.35)
  })
})

describe('isCanvasZoomSurface', () => {
  it('事件目标落在画布缩放面内即命中（宿主据此把 Ctrl+滚轮让给画布）', () => {
    const surface = { closest: (selector: string) => (selector.includes('canvas-zoom-surface') ? surface : null) }
    const child = { closest: (selector: string) => (selector.includes('canvas-zoom-surface') ? surface : null) }
    const outside = { closest: () => null }
    expect(isCanvasZoomSurface(surface as unknown as EventTarget)).toBe(true)
    expect(isCanvasZoomSurface(child as unknown as EventTarget)).toBe(true)
    expect(isCanvasZoomSurface(outside as unknown as EventTarget)).toBe(false)
    expect(isCanvasZoomSurface(null)).toBe(false)
    expect(isCanvasZoomSurface({} as EventTarget)).toBe(false)
  })
})


