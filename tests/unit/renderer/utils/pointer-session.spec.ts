/**
 * beginPointerSession 单测（src/renderer/utils/pointer-session.ts）
 *
 * node 环境无 DOM：document/window 用最小监听器桩（addEventListener/removeEventListener 记录调用），
 * body.style.userSelect 用普通对象。覆盖：监听装配、userSelect 抑制与恢复、
 * mouseup/blur 触发 onEnd、teardown 幂等拆除。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { beginPointerSession } from '@renderer/utils/pointer-session'

type Listener = (event: unknown) => void

interface Target {
  listeners: Map<string, Set<Listener>>
  addEventListener(type: string, fn: Listener): void
  removeEventListener(type: string, fn: Listener): void
}

function createTarget(): Target {
  const listeners = new Map<string, Set<Listener>>()
  return {
    listeners,
    addEventListener(type, fn) {
      let set = listeners.get(type)
      if (!set) { set = new Set(); listeners.set(type, set) }
      set.add(fn)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
  }
}

function dispatch(target: Target, type: string): void {
  for (const fn of target.listeners.get(type) ?? []) fn({ type })
}

describe('beginPointerSession', () => {
  let doc: Target & { body: { style: { userSelect: string } } }
  let win: Target

  beforeEach(() => {
    doc = Object.assign(createTarget(), { body: { style: { userSelect: '' } } })
    win = createTarget()
    ;(globalThis as Record<string, unknown>).document = doc
    ;(globalThis as Record<string, unknown>).window = win
  })

  afterEach(() => {
    delete (globalThis as Record<string, unknown>).document
    delete (globalThis as Record<string, unknown>).window
  })

  it('会话开始：装配 mousemove/mouseup/blur 监听并抑制文本选中', () => {
    const onMove = vi.fn()
    const onEnd = vi.fn()
    beginPointerSession(onMove, onEnd)
    expect(doc.listeners.get('mousemove')?.has(onMove)).toBe(true)
    expect(doc.listeners.get('mouseup')?.has(onEnd)).toBe(true)
    expect(win.listeners.get('blur')?.has(onEnd)).toBe(true)
    expect(doc.body.style.userSelect).toBe('none')
  })

  it('拖动期间 mousemove 事件到达 onMove；mouseup 落定触发 onEnd', () => {
    const onMove = vi.fn()
    const onEnd = vi.fn()
    beginPointerSession(onMove, onEnd)
    dispatch(doc, 'mousemove')
    dispatch(doc, 'mousemove')
    expect(onMove).toHaveBeenCalledTimes(2)
    dispatch(doc, 'mouseup')
    expect(onEnd).toHaveBeenCalledTimes(1)
  })

  it('窗口失焦（Alt+Tab，mouseup 不会到达）同样触发 onEnd', () => {
    const onEnd = vi.fn()
    beginPointerSession(vi.fn(), onEnd)
    dispatch(win, 'blur')
    expect(onEnd).toHaveBeenCalledTimes(1)
  })

  it('teardown 拆除全部监听并恢复进入会话前的 userSelect 原值', () => {
    doc.body.style.userSelect = 'text'
    const onMove = vi.fn()
    const onEnd = vi.fn()
    const teardown = beginPointerSession(onMove, onEnd)
    teardown()
    expect(doc.listeners.get('mousemove')?.has(onMove)).toBe(false)
    expect(doc.listeners.get('mouseup')?.has(onEnd)).toBe(false)
    expect(win.listeners.get('blur')?.has(onEnd)).toBe(false)
    expect(doc.body.style.userSelect).toBe('text')
    // 拆除后事件不再到达处理器
    dispatch(doc, 'mousemove')
    dispatch(doc, 'mouseup')
    expect(onMove).not.toHaveBeenCalled()
    expect(onEnd).not.toHaveBeenCalled()
  })

  it('teardown 幂等：重复调用不抛错、不破坏已恢复的样式', () => {
    doc.body.style.userSelect = 'auto'
    const teardown = beginPointerSession(vi.fn(), vi.fn())
    teardown()
    expect(() => teardown()).not.toThrow()
    expect(doc.body.style.userSelect).toBe('auto')
  })
})
