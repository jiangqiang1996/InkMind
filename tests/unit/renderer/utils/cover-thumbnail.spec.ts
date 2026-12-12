/**
 * 封面缩略图单测（src/renderer/utils/cover-thumbnail.ts）
 * 覆盖：裁剪数学（cover 语义：等比铺满 + 居中裁切，横图/竖图两向）、尺寸来自 constants、
 * 加载失败/画布不可用/尺寸非法一律 null（调用方回落占位）、缓存上限淘汰。
 * node 环境无 DOM：createImage/createCanvas 经依赖注入替换为桩。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { C } from '@shared/app-config'
import {
  cachedCoverThumbnail,
  coverFitRect,
  coverThumbnailDataUrl,
  coverThumbSize,
  rememberCoverThumbnail,
} from '@/renderer/utils/cover-thumbnail'

/** 图片桩：设置 src 后按 nextSucceed 决定触发 onload 还是 onerror */
function makeImageStub(naturalWidth: number, naturalHeight: number, nextSucceed = true) {
  const image = {
    naturalWidth,
    naturalHeight,
    onload: null as null | (() => void),
    onerror: null as null | (() => void),
    _src: '',
    set src(value: string) {
      this._src = value
      queueMicrotask(() => (nextSucceed ? this.onload?.() : this.onerror?.()))
    },
    get src() { return this._src },
  }
  return image
}

/** 画布桩：记录 drawImage 实参与 toDataURL 调用 */
function makeCanvasStub(toDataUrl: () => string = () => 'data:image/png;base64,THUMB') {
  const calls: unknown[][] = []
  const canvas = {
    width: 0,
    height: 0,
    getContext: vi.fn(() => ({ drawImage: (...args: unknown[]) => calls.push(args) })),
    toDataURL: vi.fn(toDataUrl),
  }
  return { canvas, calls }
}

describe('coverFitRect', () => {
  it('源比目标框更瘦（400×800 → 148×200）：宽度铺满、上下居中裁切', () => {
    const rect = coverFitRect(400, 800, 148, 200)
    // 缩放比取 max(148/400, 200/800) = 0.37 → 宽度正好铺满，高度溢出被裁
    expect(rect.sw).toBeCloseTo(400)
    expect(rect.sh).toBeCloseTo(200 / (148 / 400))
    expect(rect.sx).toBeCloseTo(0)
    expect(rect.sy).toBeCloseTo((800 - 200 / (148 / 400)) / 2)
  })

  it('源比目标框更宽（800×400 → 148×200）：高度铺满、左右居中裁切', () => {
    const rect = coverFitRect(800, 400, 148, 200)
    expect(rect.sh).toBeCloseTo(400)
    expect(rect.sw).toBeCloseTo(148 / (200 / 400))
    expect(rect.sy).toBeCloseTo(0)
    expect(rect.sx).toBeCloseTo((800 - 148 / (200 / 400)) / 2)
  })

  it('源与目标同比例时无裁切（偏移为 0）', () => {
    const rect = coverFitRect(740, 1000, 148, 200)
    expect(rect.sx).toBeCloseTo(0)
    expect(rect.sy).toBeCloseTo(0)
    expect(rect.sw).toBeCloseTo(740)
    expect(rect.sh).toBeCloseTo(1000)
  })
})

describe('coverThumbSize', () => {
  it('取 constants ui.novelCard 的尺寸（禁组件内硬编码）', () => {
    expect(coverThumbSize()).toEqual({
      width: C().ui.novelCard.coverThumbWidthPx,
      height: C().ui.novelCard.coverThumbHeightPx,
    })
  })
})

describe('coverThumbnailDataUrl', () => {
  it('成功路径：按裁剪框绘制并返回画布编码结果', async () => {
    const { canvas, calls } = makeCanvasStub()
    const result = await coverThumbnailDataUrl('data:image/png;base64,SRC', {
      createImage: () => makeImageStub(400, 800) as unknown as HTMLImageElement,
      createCanvas: () => canvas as unknown as HTMLCanvasElement,
    })
    expect(result).toBe('data:image/png;base64,THUMB')
    const size = coverThumbSize()
    expect(canvas.width).toBe(size.width)
    expect(canvas.height).toBe(size.height)
    expect(calls).toHaveLength(1)
    // drawImage(image, sx, sy, sw, sh, 0, 0, width, height)
    expect(calls[0].slice(5)).toEqual([0, 0, size.width, size.height])
  })

  it('加载失败返回 null（坏图不得把卡片打空）', async () => {
    const { canvas } = makeCanvasStub()
    const result = await coverThumbnailDataUrl('data:image/png;base64,BAD', {
      createImage: () => makeImageStub(1, 1, false) as unknown as HTMLImageElement,
      createCanvas: () => canvas as unknown as HTMLCanvasElement,
    })
    expect(result).toBeNull()
  })

  it('画布 2d 上下文不可用返回 null', async () => {
    const canvas = { width: 0, height: 0, getContext: () => null, toDataURL: () => 'never' }
    const result = await coverThumbnailDataUrl('data:image/png;base64,SRC', {
      createImage: () => makeImageStub(10, 10) as unknown as HTMLImageElement,
      createCanvas: () => canvas as unknown as HTMLCanvasElement,
    })
    expect(result).toBeNull()
  })

  it('naturalWidth 缺失（尚未解码完的图片对象）时按目标尺寸兜底，不产生 NaN 裁剪', async () => {
    const { canvas, calls } = makeCanvasStub()
    const image = makeImageStub(0, 0)
    const result = await coverThumbnailDataUrl('data:image/png;base64,SRC', {
      createImage: () => image as unknown as HTMLImageElement,
      createCanvas: () => canvas as unknown as HTMLCanvasElement,
    })
    expect(result).toBe('data:image/png;base64,THUMB')
    const size = coverThumbSize()
    const [, sx, sy, sw, sh] = calls[0] as number[]
    expect([sx, sy, sw, sh]).toEqual([0, 0, size.width, size.height])
  })

  it('尺寸配置非法（0 / 负值）时返回 null：空白画布不得冒充封面（调用方据 null 回落占位）', async () => {
    const shared = await import('@shared/app-config')
    const original = C()
    const { canvas } = makeCanvasStub()
    const deps = {
      createImage: () => makeImageStub(10, 10) as unknown as HTMLImageElement,
      createCanvas: () => canvas as unknown as HTMLCanvasElement,
    }
    try {
      for (const novelCard of [
        { coverThumbWidthPx: 0, coverThumbHeightPx: 200 },
        { coverThumbWidthPx: 148, coverThumbHeightPx: 0 },
      ]) {
        shared.setAppConstants({ ...original, ui: { ...original.ui, novelCard } })
        await expect(coverThumbnailDataUrl('data:image/png;base64,SRC', deps)).resolves.toBeNull()
      }
    } finally {
      shared.setAppConstants(original)
    }
  })
})

describe('缩略图缓存', () => {
  beforeEach(() => {
    // 缓存为模块级单例：先清空，避免用例间串扰（无 clear 导出，按上限淘汰无法清干净）
    for (const key of ['a:1', 'b:1', 'c:1', ...Array.from({ length: 80 }, (_, i) => `bulk-${i}:1`)]) {
      rememberCoverThumbnail(`${key}#probe`, 'x')
    }
  })

  it('写入后可读回（键 = 小说 id + 文件名）', () => {
    rememberCoverThumbnail('novel-1:封面-1.png', 'data:image/png;base64,A')
    expect(cachedCoverThumbnail('novel-1:封面-1.png')).toBe('data:image/png;base64,A')
    expect(cachedCoverThumbnail('novel-1:封面-2.png')).toBeUndefined()
  })

  it('超过上限按插入序淘汰最旧（长时间会话不无界增长）', () => {
    const first = 'evict-first:1.png'
    rememberCoverThumbnail(first, 'old')
    // 上限 64：再写入 80 条必然把最旧的一条挤出去
    for (let index = 0; index < 80; index += 1) rememberCoverThumbnail(`fill-${index}:1.png`, `v${index}`)
    expect(cachedCoverThumbnail(first)).toBeUndefined()
    expect(cachedCoverThumbnail('fill-79:1.png')).toBe('v79')
  })
})
