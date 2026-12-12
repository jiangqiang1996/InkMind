// useEscapeClose：浮层 Esc 关闭层的最小组合式（条件放行 / 关闭 / 作用域销毁自动注销）。
import { describe, it, expect, vi } from 'vitest'
import { effectScope } from 'vue'
import { useEscapeClose } from '../../../../src/renderer/composables/useEscapeClose'
import { dispatchEscape, type EscapeKeyboardEvent } from '../../../../src/renderer/utils/escape-layers'

function escapeEvent(): EscapeKeyboardEvent {
  return {
    key: 'Escape',
    isComposing: false,
    defaultPrevented: false,
    preventDefault: vi.fn(),
    stopImmediatePropagation: vi.fn(),
  }
}

describe('useEscapeClose', () => {
  it('打开时消费 Esc 并关闭；未打开时放行；作用域销毁后自动注销', () => {
    const scope = effectScope()
    let open = true
    const close = vi.fn()
    scope.run(() => useEscapeClose(() => open, close))

    expect(dispatchEscape(escapeEvent())).toBe(true)
    expect(close).toHaveBeenCalledTimes(1)

    open = false
    expect(dispatchEscape(escapeEvent())).toBe(false)
    expect(close).toHaveBeenCalledTimes(1)

    // 注销后再打开也不再有层：不得留下跨组件存活的关闭动作
    scope.stop()
    open = true
    expect(dispatchEscape(escapeEvent())).toBe(false)
    expect(close).toHaveBeenCalledTimes(1)
  })
})
