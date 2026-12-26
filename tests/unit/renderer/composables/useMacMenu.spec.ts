/**
 * useMacMenu 单元测试：原生菜单命令桥接与组件生命周期。
 * 覆盖：挂载订阅 / 卸载退订；弹窗或工作流抽屉打开时屏蔽菜单命令；
 * 未注册的 command 不触发（Object.hasOwn 守卫）；blocked() 为真时屏蔽菜单命令。
 */
import { describe, it, expect, afterEach, vi } from 'vitest'

const lifecycle = vi.hoisted(() => ({
  mounted: [] as Array<() => void>,
  unmounted: [] as Array<() => void>,
}))

vi.mock('vue', async importOriginal => {
  const actual = await importOriginal<typeof import('vue')>()
  return {
    ...actual,
    onMounted: (callback: () => void) => { lifecycle.mounted.push(callback) },
    onUnmounted: (callback: () => void) => { lifecycle.unmounted.push(callback) },
  }
})

import { useMacMenu } from '../../../../src/renderer/composables/useMacMenu'

type Handler = (command: string) => void

function installBridge(): { handlers: Handler[]; unsubscribe: ReturnType<typeof vi.fn> } {
  const handlers: Handler[] = []
  const unsubscribe = vi.fn()
  ;(globalThis as Record<string, unknown>).window = {
    inkmind: {
      app: {
        onMacMenuCommand: (callback: Handler) => {
          handlers.push(callback)
          return unsubscribe
        },
      },
    },
  }
  return { handlers, unsubscribe }
}

function installDocument(blocked: () => boolean): void {
  ;(globalThis as Record<string, unknown>).document = {
    querySelector: (selector: string) => (blocked() ? selector : null),
  }
}

afterEach(() => {
  lifecycle.mounted.length = 0
  lifecycle.unmounted.length = 0
  delete (globalThis as Record<string, unknown>).window
  delete (globalThis as Record<string, unknown>).document
})

describe('useMacMenu', () => {
  it('挂载时订阅，菜单命令只分发给已注册处理函数，卸载时退订', () => {
    installDocument(() => false)
    const { handlers, unsubscribe } = installBridge()
    const save = vi.fn()
    const toggleTheme = vi.fn()
    useMacMenu<'editor'>({ save, 'toggle-theme': toggleTheme } as never)
    expect(lifecycle.mounted).toHaveLength(1)
    expect(lifecycle.unmounted).toHaveLength(1)

    lifecycle.mounted[0]!()
    expect(handlers).toHaveLength(1)
    handlers[0]!('save')
    handlers[0]!('toggle-theme')
    handlers[0]!('unknown-command')
    handlers[0]!('toString')
    expect(save).toHaveBeenCalledTimes(1)
    expect(toggleTheme).toHaveBeenCalledTimes(1)

    lifecycle.unmounted[0]!()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it('弹窗/抽屉/工作流打开或 blocked() 为真时屏蔽菜单命令', () => {
    let blocked = true
    installDocument(() => false)
    const { handlers } = installBridge()
    const save = vi.fn()
    useMacMenu<'editor'>({ save } as never, () => blocked)
    lifecycle.mounted[0]!()
    handlers[0]!('save')
    expect(save).not.toHaveBeenCalled()

    blocked = false
    installDocument(() => true)
    handlers[0]!('save')
    expect(save).not.toHaveBeenCalled()

    installDocument(() => false)
    handlers[0]!('save')
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('桥缺失时挂载不抛错，卸载安全空操作', () => {
    ;(globalThis as Record<string, unknown>).document = { querySelector: () => null }
    ;(globalThis as Record<string, unknown>).window = {}
    useMacMenu<'editor'>({ save: vi.fn() } as never)
    expect(() => lifecycle.mounted[0]!()).not.toThrow()
    expect(() => lifecycle.unmounted[0]!()).not.toThrow()
  })
})
