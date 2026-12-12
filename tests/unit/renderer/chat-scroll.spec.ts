import { describe, expect, it } from 'vitest'
import { isScrollAtBottom } from '../../../src/renderer/utils/chat-scroll'

describe('chat scroll follow state', () => {
  it('boundary values around the bottom threshold', () => {
    expect(isScrollAtBottom(440, 1000, 500)).toBe(false)
    expect(isScrollAtBottom(500, 1000, 500)).toBe(true)
    expect(isScrollAtBottom(455, 1000, 500)).toBe(true)
  })

  it('returns true exactly at the threshold', () => {
    // scrollHeight - scrollTop - clientHeight = 50
    expect(isScrollAtBottom(450, 1000, 500)).toBe(true)
  })

  it('returns false just above the threshold', () => {
    // scrollHeight - scrollTop - clientHeight = 51
    expect(isScrollAtBottom(449, 1000, 500)).toBe(false)
  })

  it('returns false at the very top', () => {
    // scrollTop = 0 → 1000 - 0 - 500 = 500
    expect(isScrollAtBottom(0, 1000, 500)).toBe(false)
  })

  it('handles zero clientHeight', () => {
    // clientHeight=0（元素不可见）时剩余高度 = scrollHeight，远大于阈值，
    // 判定为「不在底部」；实现不做特殊豁免，此用例钉住该默认语义
    expect(isScrollAtBottom(0, 1000, 0)).toBe(false)
  })

  it('handles negative scrollTop', () => {
    // scrollTop = -100 → 1000 - (-100) - 500 = 600
    expect(isScrollAtBottom(-100, 1000, 500)).toBe(false)
  })

  it('handles scrollHeight equal to clientHeight', () => {
    // scrollTop = 0, both 500 → 500 - 0 - 500 = 0
    expect(isScrollAtBottom(0, 500, 500)).toBe(true)
  })
})
