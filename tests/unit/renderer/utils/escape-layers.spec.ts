/**
 * Escape 仲裁栈单测（renderer/utils/escape-layers.ts，纯函数 + 假 DOM 目标，不依赖 jsdom）：
 * - 栈序：后注册者在上；注销后不再参与（幂等注销）；
 * - 分发：一次按键只调最上面「实际关掉了东西」的层，返回 false 的层被跳过；
 * - 让位面：非 Escape / IME 组合期 / 已被消费（defaultPrevented）一律不处理；
 * - 消费面：命中时 preventDefault + stopImmediatePropagation；未命中时事件原样；
 * - 绑定面：bindEscapeDispatcher 挂/摘监听，监听器把事件转交分发器。
 */
import { describe, it, expect, vi } from 'vitest'
import { registerEscapeLayer, dispatchEscape, bindEscapeDispatcher, type EscapeKeyboardEvent } from '../../../../src/renderer/utils/escape-layers.js'

function makeEvent(overrides: Partial<EscapeKeyboardEvent> = {}): EscapeKeyboardEvent & { prevented: number; stopped: number } {
  const event = {
    key: 'Escape',
    prevented: 0,
    stopped: 0,
    preventDefault: () => { event.prevented += 1 },
    stopImmediatePropagation: () => { event.stopped += 1 },
    ...overrides,
  }
  return event as EscapeKeyboardEvent & { prevented: number; stopped: number }
}

describe('Escape 仲裁栈', () => {
  it('后注册者在上：一次按键只退一层；注销后幂等且不再参与', () => {
    const bottom = vi.fn(() => true)
    const top = vi.fn(() => true)
    const unregisterBottom = registerEscapeLayer(bottom)
    const unregisterTop = registerEscapeLayer(top)

    const event = makeEvent()
    expect(dispatchEscape(event)).toBe(true)
    expect(top).toHaveBeenCalledTimes(1)
    expect(bottom).not.toHaveBeenCalled()
    expect(event.prevented).toBe(1)
    expect(event.stopped).toBe(1)

    unregisterTop()
    unregisterTop()
    const second = makeEvent()
    expect(dispatchEscape(second)).toBe(true)
    expect(bottom).toHaveBeenCalledTimes(1)
    unregisterBottom()
    expect(dispatchEscape(makeEvent())).toBe(false)
  })

  it('返回 false 的层被跳过：继续向下找第一个实际关掉东西的层', () => {
    const idle = vi.fn(() => false)
    const active = vi.fn(() => true)
    const unregisterActive = registerEscapeLayer(active)
    const unregisterIdle = registerEscapeLayer(idle)

    const event = makeEvent()
    expect(dispatchEscape(event)).toBe(true)
    expect(idle).toHaveBeenCalledTimes(1)
    expect(active).toHaveBeenCalledTimes(1)
    expect(event.prevented).toBe(1)
    unregisterActive()
    unregisterIdle()
  })

  it('让位面：非 Escape / IME 组合期 / 已被消费的事件一律不处理', () => {
    const layer = vi.fn(() => true)
    const unregister = registerEscapeLayer(layer)
    expect(dispatchEscape(makeEvent({ key: 'Enter' }))).toBe(false)
    expect(dispatchEscape(makeEvent({ isComposing: true }))).toBe(false)
    expect(dispatchEscape(makeEvent({ defaultPrevented: true }))).toBe(false)
    expect(layer).not.toHaveBeenCalled()
    unregister()
  })

  it('无层可关时事件原样（不 preventDefault）', () => {
    const event = makeEvent()
    expect(dispatchEscape(event)).toBe(false)
    expect(event.prevented).toBe(0)
    expect(event.stopped).toBe(0)
  })

  it('bindEscapeDispatcher：挂上转交分发、摘除后不再响应', () => {
    const listeners: Array<(event: EscapeKeyboardEvent) => void> = []
    const dom = {
      addEventListener: (_type: 'keydown', listener: (event: EscapeKeyboardEvent) => void) => { listeners.push(listener) },
      removeEventListener: (_type: 'keydown', listener: (event: EscapeKeyboardEvent) => void) => {
        const index = listeners.indexOf(listener)
        if (index >= 0) listeners.splice(index, 1)
      },
    }
    const unbind = bindEscapeDispatcher(dom)
    expect(listeners).toHaveLength(1)

    const layer = vi.fn(() => true)
    const unregister = registerEscapeLayer(layer)
    const event = makeEvent()
    listeners[0](event)
    expect(layer).toHaveBeenCalledTimes(1)
    expect(event.prevented).toBe(1)

    unbind()
    expect(listeners).toHaveLength(0)
    unregister()
  })
})
