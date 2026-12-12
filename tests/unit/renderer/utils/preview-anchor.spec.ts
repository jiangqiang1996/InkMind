import { describe, expect, it } from 'vitest'

import {
  previewTopForLine,
  sourceLineForScrollTop,
  type PreviewAnchor,
} from '../../../../src/renderer/utils/preview-anchor'

// 通用锚点表：line 与 top 同向递增，模拟常见预览块布局。
const anchors: readonly PreviewAnchor[] = [
  { line: 0, top: 0 },
  { line: 10, top: 200 },
  { line: 20, top: 480 },
  { line: 30, top: 900 },
]

describe('previewTopForLine', () => {
  it('无锚时返回 contentHeight', () => {
    expect(previewTopForLine([], 12, 1234)).toBe(1234)
  })

  it('命中锚的精确行号时返回该锚的 top', () => {
    expect(previewTopForLine(anchors, 10, 1000)).toBe(200)
  })

  it('目标行落在两个锚之间时返回其后一个锚的 top', () => {
    // 15 介于 10 与 20 之间，取首个 line >= 15 的锚（line=20）
    expect(previewTopForLine(anchors, 15, 1000)).toBe(480)
  })

  it('目标行在最后一个锚之后时返回 contentHeight', () => {
    expect(previewTopForLine(anchors, 999, 1000)).toBe(1000)
  })

  it('目标行为 -Infinity 时命中首个锚（line=0）', () => {
    expect(previewTopForLine(anchors, -Infinity, 1000)).toBe(0)
  })

  it('目标行为 0 时命中首个锚', () => {
    expect(previewTopForLine(anchors, 0, 1000)).toBe(0)
  })
})

describe('sourceLineForScrollTop', () => {
  it('无锚时返回 0', () => {
    expect(sourceLineForScrollTop([], 500, 10)).toBe(0)
  })

  it('滚动位置高于首个锚时返回 0', () => {
    // scrollTop + tolerance = -10 + 5 = -5，仍小于第一个锚 top=0
    expect(sourceLineForScrollTop(anchors, -10, 5)).toBe(0)
  })

  it('取覆盖滚动位置的最后一个锚的行号', () => {
    // 阈值 = 500 + 0 = 500，覆盖 line=0/10/20 三个锚，取最后一个 line=20
    expect(sourceLineForScrollTop(anchors, 500, 0)).toBe(20)
  })

  it('容差为正时把略高于视口顶的锚纳入匹配', () => {
    // 阈值 = 199 + 1 = 200，恰好覆盖 top=200 的锚 line=10
    expect(sourceLineForScrollTop(anchors, 199, 1)).toBe(10)
  })

  it('容差为负时收紧匹配边界', () => {
    // 阈值 = 199 - 1 = 198，top=200 的锚不满足，落到 top=0 的锚 line=0
    expect(sourceLineForScrollTop(anchors, 199, -1)).toBe(0)
  })

  it('恰好落在锚的 top 上时命中该锚', () => {
    expect(sourceLineForScrollTop(anchors, 480, 0)).toBe(20)
  })

  it('滚动位置超过最后一个锚时返回最后一行号', () => {
    expect(sourceLineForScrollTop(anchors, 5000, 0)).toBe(30)
  })

  it('锚表按 top 升序时取最后一个匹配项', () => {
    // 阈值覆盖全部锚，结果应为末尾锚（line=30）
    expect(sourceLineForScrollTop(anchors, 10000, 100)).toBe(30)
  })
})
