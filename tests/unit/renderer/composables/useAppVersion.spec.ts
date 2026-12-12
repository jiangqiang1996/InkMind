/**
 * useAppVersion 单元测试
 * 覆盖：正常取到版本号、桥缺失/返回形状异常/调用抛错三种降级（不留版本号、不抛未处理异常）
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { useAppVersion } from '@/renderer/composables/useAppVersion'

/** 装一份 window.inkmind 桩（node 环境无 window，桩缺失即走桥缺失降级分支） */
function stubBridge(app: unknown): void {
  ;(globalThis as Record<string, unknown>).window = { inkmind: { app } }
}

function uninstallDomStub(): void {
  delete (globalThis as Record<string, unknown>).window
}

afterEach(() => {
  uninstallDomStub()
})

describe('useAppVersion', () => {
  it('取到版本号：写入版本号槽', async () => {
    const version = vi.fn().mockResolvedValue({ version: '0.9.1' })
    stubBridge({ version })
    const state = useAppVersion()
    expect(state.version.value).toBe('')
    await state.load()
    expect(state.version.value).toBe('0.9.1')
    expect(version).toHaveBeenCalledTimes(1)
  })

  it('调用抛错：版本号留空（不谎报版本、不产生未处理 rejection）', async () => {
    const version = vi.fn().mockRejectedValue(new Error('ipc down'))
    stubBridge({ version })
    const state = useAppVersion()
    await expect(state.load()).resolves.toBeUndefined()
    expect(state.version.value).toBe('')
  })

  it('回执形状异常（非字符串版本号）：版本号留空', async () => {
    const version = vi.fn().mockResolvedValue({ version: 123 })
    stubBridge({ version })
    const state = useAppVersion()
    await state.load()
    expect(state.version.value).toBe('')
  })

  it('桥缺失（window.inkmind 未就绪）：版本号留空', async () => {
    stubBridge(undefined)
    const state = useAppVersion()
    await expect(state.load()).resolves.toBeUndefined()
    expect(state.version.value).toBe('')
  })
})
