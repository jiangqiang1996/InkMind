/**
 * isImeComposing 单测（src/renderer/utils/ime.ts）
 *
 * 组合语义：isComposing 与 keyCode 229 取或——任一命中即判定组合期，
 * 覆盖 true/false × 229/其他 的全部四种组合。KeyboardEvent 用最小对象桩。
 */
import { describe, it, expect } from 'vitest'
import { isImeComposing } from '@renderer/utils/ime'

function keyEvent(isComposing: boolean, keyCode: number): KeyboardEvent {
  return { isComposing, keyCode } as unknown as KeyboardEvent
}

describe('isImeComposing', () => {
  it('isComposing=true 时无论 keyCode 均判定组合期', () => {
    expect(isImeComposing(keyEvent(true, 229))).toBe(true)
    expect(isImeComposing(keyEvent(true, 13))).toBe(true)
  })

  it('isComposing=false 但 keyCode=229（isComposing 滞后时序）仍判定组合期', () => {
    expect(isImeComposing(keyEvent(false, 229))).toBe(true)
  })

  it('isComposing=false 且 keyCode 非 229：非组合期', () => {
    expect(isImeComposing(keyEvent(false, 13))).toBe(false)
    expect(isImeComposing(keyEvent(false, 27))).toBe(false)
    expect(isImeComposing(keyEvent(false, 0))).toBe(false)
  })
})
