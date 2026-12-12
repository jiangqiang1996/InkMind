import { describe, expect, it } from 'vitest'
import type { WindowManager } from '../../../src/main/window-manager'
import { getActiveWindowManager, setActiveWindowManager } from '../../../src/main/active-window-manager'

describe('active-window-manager：活动窗口管理器登记', () => {
  it('初始为 null；登记后可读回同一实例；摘除后回到 null', () => {
    setActiveWindowManager(null)
    expect(getActiveWindowManager()).toBeNull()

    const manager = { id: 'wm-1' } as unknown as WindowManager
    setActiveWindowManager(manager)
    expect(getActiveWindowManager()).toBe(manager)

    setActiveWindowManager(null)
    expect(getActiveWindowManager()).toBeNull()
  })
})
