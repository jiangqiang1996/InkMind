import { describe, expect, it } from 'vitest'
import { C } from '../../../../src/shared/app-config.js'
import { clampImageScale, fitImageScale, zoomImageScale } from '../../../../src/renderer/utils/image-zoom.js'

describe('图片相册式缩放', () => {
  it('contain 同时受宽高约束，小图允许放大到刚好铺满', () => {
    expect(fitImageScale({ width: 2000, height: 1000 }, { width: 800, height: 600 })).toBe(0.4)
    expect(fitImageScale({ width: 100, height: 50 }, { width: 800, height: 600 })).toBe(8)
  })

  it('非法尺寸与零视口回退 1，不产生 NaN/Infinity', () => {
    expect(fitImageScale({ width: 0, height: 10 }, { width: 100, height: 100 })).toBe(1)
    expect(fitImageScale({ width: 10, height: 10 }, { width: 0, height: 0 })).toBe(1)
  })

  it('连续缩放钳制在出厂上下限内', () => {
    const config = C().imageGeneration
    expect(clampImageScale(config.previewMinScale / 2)).toBe(config.previewMinScale)
    expect(clampImageScale(config.previewMaxScale * 2)).toBe(config.previewMaxScale)
    expect(zoomImageScale(1, config.previewZoomStep)).toBe(config.previewZoomStep)
  })
})
