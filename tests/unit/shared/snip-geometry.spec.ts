import { describe, expect, it } from 'vitest'
import {
  SNIP_RESIZE_HANDLES,
  clampNumber,
  clampPinPosition,
  clampRectToViewport,
  initialSelectionRect,
  moveSelectionRect,
  normalizeSelectionRect,
  resizeSelectionRect,
  sanitizeSelectionRect,
  toPixelRect,
} from '../../../src/shared/snip-geometry.js'

const view = { width: 800, height: 600 }

describe('clampNumber', () => {
  it('普通范围钳制；非法数字回退下限；min > max 时取 min', () => {
    expect(clampNumber(5, 0, 10)).toBe(5)
    expect(clampNumber(-5, 0, 10)).toBe(0)
    expect(clampNumber(15, 0, 10)).toBe(10)
    expect(clampNumber(Number.NaN, 3, 10)).toBe(3)
    expect(clampNumber(8, 10, 0)).toBe(10)
  })
})

describe('initialSelectionRect', () => {
  it('按比例居中在鼠标处并钳制在视口内', () => {
    expect(initialSelectionRect({ x: 400, y: 300 }, view, 0.5, 0.5, 8)).toEqual({
      x: 200,
      y: 150,
      width: 400,
      height: 300,
    })
    expect(initialSelectionRect({ x: 5, y: 5 }, view, 0.5, 0.5, 8)).toEqual({
      x: 0,
      y: 0,
      width: 400,
      height: 300,
    })
    expect(initialSelectionRect({ x: 795, y: 595 }, view, 0.5, 0.5, 8)).toEqual({
      x: 400,
      y: 300,
      width: 400,
      height: 300,
    })
  })

  it('视口为零返回零矩形；最小尺寸覆盖视口时铺满；非法比例按最小尺寸处理', () => {
    expect(initialSelectionRect({ x: 1, y: 1 }, { width: 0, height: 0 }, 0.5, 0.5, 8)).toEqual({
      x: 0, y: 0, width: 0, height: 0,
    })
    expect(initialSelectionRect({ x: 1, y: 1 }, { width: 4, height: 3 }, 0.5, 0.5, 8)).toEqual({
      x: 0, y: 0, width: 3, height: 3,
    })
    expect(initialSelectionRect({ x: 10, y: 10 }, view, Number.NaN, 0.2, 8).width).toBe(8)
  })
})

describe('normalizeSelectionRect', () => {
  it('双向拖拽都归一为正矩形，并钳制在视口内', () => {
    expect(normalizeSelectionRect({ x: 100, y: 100 }, { x: 300, y: 250 }, view)).toEqual({
      x: 100, y: 100, width: 200, height: 150,
    })
    expect(normalizeSelectionRect({ x: 300, y: 250 }, { x: 100, y: 100 }, view)).toEqual({
      x: 100, y: 100, width: 200, height: 150,
    })
    expect(normalizeSelectionRect({ x: -10, y: -10 }, { x: 1000, y: 1000 }, view)).toEqual({
      x: 0, y: 0, width: 800, height: 600,
    })
  })
})

describe('clampRectToViewport / sanitizeSelectionRect', () => {
  it('整体钳制在视口内；超视口尺寸缩到视口', () => {
    expect(clampRectToViewport({ x: -20, y: -10, width: 100, height: 80 }, view)).toEqual({
      x: 0, y: 0, width: 100, height: 80,
    })
    expect(clampRectToViewport({ x: 900, y: 700, width: 100, height: 80 }, view)).toEqual({
      x: 700, y: 520, width: 100, height: 80,
    })
    expect(clampRectToViewport({ x: 0, y: 0, width: 2000, height: 2000 }, view)).toEqual({
      x: 0, y: 0, width: 800, height: 600,
    })
  })

  it('主进程入口校验：非法视口/非数字/小于最小尺寸返回 null，合法选区取整并钳制', () => {
    expect(sanitizeSelectionRect({ x: 0, y: 0, width: 10, height: 10 }, { width: 0, height: 0 }, 8)).toBeNull()
    expect(sanitizeSelectionRect({ x: Number.NaN, y: 0, width: 10, height: 10 }, view, 8)).toBeNull()
    expect(sanitizeSelectionRect({ x: 0, y: 0, width: 7, height: 10 }, view, 8)).toBeNull()
    expect(sanitizeSelectionRect({ x: 0, y: 0, width: 8, height: 8 }, view, 8)).toEqual({
      x: 0, y: 0, width: 8, height: 8,
    })
    expect(sanitizeSelectionRect({ x: 799.6, y: 599.6, width: 8, height: 8 }, view, 8)).toEqual({
      x: 792, y: 592, width: 8, height: 8,
    })
  })
})

describe('moveSelectionRect', () => {
  it('整体平移并到边即停；尺寸保持', () => {
    expect(moveSelectionRect({ x: 100, y: 100, width: 200, height: 150 }, 50, 30, view)).toEqual({
      x: 150, y: 130, width: 200, height: 150,
    })
    expect(moveSelectionRect({ x: 100, y: 100, width: 200, height: 150 }, -500, -500, view)).toEqual({
      x: 0, y: 0, width: 200, height: 150,
    })
    expect(moveSelectionRect({ x: 100, y: 100, width: 200, height: 150 }, 9999, 9999, view)).toEqual({
      x: 600, y: 450, width: 200, height: 150,
    })
  })
})

describe('resizeSelectionRect', () => {
  const base = { x: 100, y: 100, width: 200, height: 150 }

  it('八个手柄各自只移动对应边', () => {
    expect(resizeSelectionRect(base, 'e', 50, 0, view, 8)).toEqual({ x: 100, y: 100, width: 250, height: 150 })
    expect(resizeSelectionRect(base, 'w', -50, 0, view, 8)).toEqual({ x: 50, y: 100, width: 250, height: 150 })
    expect(resizeSelectionRect(base, 's', 0, 50, view, 8)).toEqual({ x: 100, y: 100, width: 200, height: 200 })
    expect(resizeSelectionRect(base, 'n', 0, -50, view, 8)).toEqual({ x: 100, y: 50, width: 200, height: 200 })
    expect(resizeSelectionRect(base, 'se', 30, 40, view, 8)).toEqual({ x: 100, y: 100, width: 230, height: 190 })
    expect(resizeSelectionRect(base, 'sw', -30, 40, view, 8)).toEqual({ x: 70, y: 100, width: 230, height: 190 })
    expect(resizeSelectionRect(base, 'ne', 30, -40, view, 8)).toEqual({ x: 100, y: 60, width: 230, height: 190 })
    expect(resizeSelectionRect(base, 'nw', -30, -40, view, 8)).toEqual({ x: 70, y: 60, width: 230, height: 190 })
    expect(SNIP_RESIZE_HANDLES).toHaveLength(8)
  })

  it('拖过反向边时停在最小尺寸，不翻面', () => {
    expect(resizeSelectionRect(base, 'e', -500, 0, view, 20)).toEqual({ x: 100, y: 100, width: 20, height: 150 })
    expect(resizeSelectionRect(base, 'w', 500, 0, view, 20)).toEqual({ x: 280, y: 100, width: 20, height: 150 })
    expect(resizeSelectionRect(base, 's', 0, -500, view, 20)).toEqual({ x: 100, y: 100, width: 200, height: 20 })
    expect(resizeSelectionRect(base, 'n', 0, 500, view, 20)).toEqual({ x: 100, y: 230, width: 200, height: 20 })
  })

  it('越界钳制与最小尺寸二次修正', () => {
    expect(resizeSelectionRect({ x: 0, y: 0, width: 50, height: 50 }, 'w', -50, -50, view, 8)).toEqual({
      x: 0, y: 0, width: 50, height: 50,
    })
    expect(resizeSelectionRect({ x: 700, y: 500, width: 80, height: 80 }, 'e', 100, 100, view, 8)).toEqual({
      x: 700, y: 500, width: 100, height: 80,
    })
    expect(resizeSelectionRect({ x: 10, y: 10, width: 20, height: 20 }, 'w', 1000, 0, view, 30)).toEqual({
      x: 0, y: 10, width: 30, height: 20,
    })
    expect(resizeSelectionRect({ x: 10, y: 10, width: 20, height: 20 }, 'n', 0, 1000, view, 30)).toEqual({
      x: 10, y: 0, width: 20, height: 30,
    })
  })

  it('初始尺寸已小于最小尺寸时，四个主轴手柄仍走边界修正', () => {
    const small = { x: 10, y: 10, width: 20, height: 20 }
    expect(resizeSelectionRect(small, 'w', 0, 0, view, 50)).toEqual({ x: 0, y: 10, width: 30, height: 20 })
    expect(resizeSelectionRect(small, 'e', 0, 0, view, 50)).toEqual({ x: 10, y: 10, width: 50, height: 20 })
    expect(resizeSelectionRect(small, 'n', 0, 0, view, 50)).toEqual({ x: 10, y: 0, width: 20, height: 30 })
    expect(resizeSelectionRect(small, 's', 0, 0, view, 50)).toEqual({ x: 10, y: 10, width: 20, height: 50 })
  })

  it('贴边时最小尺寸修正被视口钳制后再执行一次（东/南边界）', () => {
    expect(resizeSelectionRect({ x: 790, y: 10, width: 5, height: 20 }, 'e', 0, 0, view, 20))
      .toEqual({ x: 790, y: 10, width: 10, height: 20 })
    expect(resizeSelectionRect({ x: 10, y: 590, width: 20, height: 5 }, 's', 0, 0, view, 20))
      .toEqual({ x: 10, y: 590, width: 20, height: 10 })
  })
})

describe('toPixelRect', () => {
  it('按真实图像/视口比例映射，边缘各自取整', () => {
    expect(toPixelRect({ x: 100, y: 50, width: 200, height: 100 }, view, { width: 1600, height: 1200 })).toEqual({
      x: 200, y: 100, width: 400, height: 200,
    })
    expect(toPixelRect({ x: 1, y: 1, width: 333, height: 222 }, view, { width: 1000, height: 750 })).toEqual({
      x: 1, y: 1, width: 417, height: 278,
    })
  })

  it('非法尺寸返回零矩形；越界被钳制', () => {
    expect(toPixelRect({ x: 0, y: 0, width: 10, height: 10 }, { width: 0, height: 0 }, { width: 0, height: 0 })).toEqual({
      x: 0, y: 0, width: 0, height: 0,
    })
    expect(toPixelRect({ x: -100, y: -100, width: 2000, height: 2000 }, view, { width: 800, height: 600 })).toEqual({
      x: 0, y: 0, width: 800, height: 600,
    })
  })
})

describe('clampPinPosition', () => {
  const displays = [
    { x: 0, y: 0, width: 1920, height: 1080 },
    { x: 1920, y: 0, width: 1920, height: 1080 },
  ]

  it('无显示器时原样取整', () => {
    expect(clampPinPosition(10.4, 20.6, 100, 100, [], 32)).toEqual({ x: 10, y: 21 })
  })

  it('普通位置保持；拖出显示器时至少留 minVisible 像素', () => {
    expect(clampPinPosition(100, 100, 300, 200, displays, 32)).toEqual({ x: 100, y: 100 })
    expect(clampPinPosition(-5000, -5000, 300, 200, displays, 32)).toEqual({ x: -268, y: -168 })
    expect(clampPinPosition(5000, 5000, 300, 200, displays, 32)).toEqual({ x: 3808, y: 1048 })
  })

  it('贴图比显示器还大时仍至少保留最小可见像素', () => {
    expect(clampPinPosition(-1000, 200, 3000, 100, displays, 32)).toEqual({ x: -1000, y: 200 })
  })

  it('最近显示器判定与最小可见像素钳制', () => {
    expect(clampPinPosition(2200, 100, 200, 100, displays, 32)).toEqual({ x: 2200, y: 100 })
    expect(clampPinPosition(2200, 2000, 200, 100, displays, 32)).toEqual({ x: 2200, y: 1048 })
  })
})
