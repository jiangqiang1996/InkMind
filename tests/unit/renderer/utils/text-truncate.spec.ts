/**
 * truncateHead / truncateTail 单测（src/renderer/utils/text-truncate.ts）
 *
 * 覆盖边界：不超长原样（含恰好等于上限）、空串、中文宽字符（UTF-16 长度 1 不需特殊处理）、
 * 代理对回退（emoji/扩展汉字截断点落在后半时退一位，不产生孤立代理项）。
 */
import { describe, it, expect } from 'vitest'
import { truncateHead, truncateTail } from '@renderer/utils/text-truncate'

/** 结果不含孤立代理项（每个高位代理后必须跟低位代理） */
function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i++
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

describe('truncateHead', () => {
  it('不超长原样返回：恰好等于上限不截断、空串原样', () => {
    expect(truncateHead('abc', 3)).toBe('abc')
    expect(truncateHead('abc', 5)).toBe('abc')
    expect(truncateHead('', 3)).toBe('')
  })

  it('超长保留前缀 + 省略号（省略号计入 max 预算，产物长度 ≤ max）', () => {
    expect(truncateHead('abcdef', 3)).toBe('ab…')
    expect(truncateHead('abcdef', 3).length).toBeLessThanOrEqual(3)
  })

  it('中文宽字符（UTF-16 单码元）按字符数直接截断', () => {
    expect(truncateHead('汉字测试文本', 4)).toBe('汉字测…')
  })

  it('截断点落在代理对后半时回退一位，不产生孤立代理项', () => {
    // '😀' 占两个 UTF-16 码元：max=4 → 预算截断点 3 恰在 emoji 后半 → 回退到 2
    const result = truncateHead('ab😀cd', 4)
    expect(result).toBe('ab…')
    expect(hasLoneSurrogate(result)).toBe(false)
  })

  it('截断点越过代理对时完整保留该代理对', () => {
    // max=5：预算 4，'ab' + '😀'（两个码元）恰为前缀
    expect(truncateHead('ab😀cd', 5)).toBe('ab😀…')
    expect(hasLoneSurrogate(truncateHead('ab😀cd', 5))).toBe(false)
  })

  it('max 非有限或 <=0：原样返回不截断', () => {
    expect(truncateHead('abcdef', 0)).toBe('abcdef')
    expect(truncateHead('abcdef', -1)).toBe('abcdef')
    expect(truncateHead('abcdef', Number.NaN)).toBe('abcdef')
    expect(truncateHead('abcdef', Number.POSITIVE_INFINITY)).toBe('abcdef')
  })
})

describe('truncateTail', () => {
  it('不超长原样返回：恰好等于上限不截断、空串原样', () => {
    expect(truncateTail('abc', 3)).toBe('abc')
    expect(truncateTail('abc', 5)).toBe('abc')
    expect(truncateTail('', 3)).toBe('')
  })

  it('超长保留后缀，前置省略号（省略号计入 max 预算，产物长度 ≤ max）', () => {
    expect(truncateTail('abcdef', 3)).toBe('…ef')
    expect(truncateTail('abcdef', 3).length).toBeLessThanOrEqual(3)
  })

  it('中文宽字符按字符数直接截断', () => {
    expect(truncateTail('汉字测试文本', 4)).toBe('…试文本')
  })

  it('截断点恰为代理对后半时多退一位，不产生孤立代理项', () => {
    // 'ab😀cd' 长 6，max=4 → 预算 3，start=3 恰是 emoji 的低位代理 → 多退一位
    const result = truncateTail('ab😀cd', 4)
    expect(result).toBe('…😀cd')
    expect(hasLoneSurrogate(result)).toBe(false)
  })

  it('扩展汉字（BMP 外）尾部窗口同样受代理对防护', () => {
    // '𠮷' 两个码元：max=4 → 预算 3，start=1 落在其后半 → 回退
    const result = truncateTail('a𠮷bc', 4)
    expect(result).toBe('…𠮷bc')
    expect(hasLoneSurrogate(result)).toBe(false)
  })

  it('max 非有限或 <=0：原样返回不截断', () => {
    expect(truncateTail('abcdef', 0)).toBe('abcdef')
    expect(truncateTail('abcdef', -1)).toBe('abcdef')
    expect(truncateTail('abcdef', Number.NaN)).toBe('abcdef')
    expect(truncateTail('abcdef', Number.POSITIVE_INFINITY)).toBe('abcdef')
  })
})
