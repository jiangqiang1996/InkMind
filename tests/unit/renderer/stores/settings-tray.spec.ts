/**
 * 设置 store 托盘切片（stores/settings.ts：trayEnabled / loadTraySettings / saveTrayEnabled）单测。
 *
 * 覆盖：加载成功/失败留 null、授权门禁静默、保存成功落值、保存失败回滚（previous 为 null 回落
 * false）、保存互斥（traySaving 在途时重复调用不发起第二次 IPC）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useSettingsStore } from '@/renderer/stores/settings'

function setupWindowMock(options: { trayGet?: ReturnType<typeof vi.fn>; traySet?: ReturnType<typeof vi.fn>; logWrite?: ReturnType<typeof vi.fn> } = {}): void {
  vi.stubGlobal('window', {
    inkmind: {
      settings: {
        trayGet: options.trayGet ?? vi.fn(),
        traySet: options.traySet ?? vi.fn(),
      },
      log: { write: options.logWrite ?? vi.fn().mockResolvedValue({ success: true }) },
    },
  })
}

beforeEach(() => {
  setActivePinia(createPinia())
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('loadTraySettings', () => {
  it('成功读取：trayEnabled 跟随 settings.yaml 意图', async () => {
    setupWindowMock({ trayGet: vi.fn().mockResolvedValue({ enabled: true }) })
    const store = useSettingsStore()
    await store.loadTraySettings()
    expect(store.trayEnabled).toBe(true)
  })

  it('读取失败：trayEnabled 留 null（面板开关禁用）、错误原因可展示并走文件日志留痕', async () => {
    const trayGet = vi.fn().mockRejectedValue(new Error('工作空间未初始化'))
    setupWindowMock({ trayGet })
    const store = useSettingsStore()
    await store.loadTraySettings()
    expect(store.trayEnabled).toBeNull()
    expect(store.trayError).toBe('工作空间未初始化')
    expect(window.inkmind.log.write).toHaveBeenCalledWith('error', expect.stringContaining('托盘设置'), 'settings-store')
  })

  it('重试加载成功：清空错误原因并恢复开关意图', async () => {
    const trayGet = vi.fn()
      .mockRejectedValueOnce(new Error('工作空间未初始化'))
      .mockResolvedValueOnce({ enabled: true })
    setupWindowMock({ trayGet })
    const store = useSettingsStore()
    await store.loadTraySettings()
    expect(store.trayError).toBe('工作空间未初始化')

    await store.loadTraySettings()
    expect(store.trayError).toBe('')
    expect(store.trayEnabled).toBe(true)
  })

  it('读取失败且日志写盘也失败：加载静默收口（不抛错，开关仍禁用）', async () => {
    const trayGet = vi.fn().mockRejectedValue(new Error('工作空间未初始化'))
    setupWindowMock({ trayGet, logWrite: vi.fn().mockRejectedValue(new Error('日志写盘失败')) })
    const store = useSettingsStore()
    await expect(store.loadTraySettings()).resolves.toBeUndefined()
    expect(store.trayEnabled).toBeNull()
    expect(store.trayError).toBe('工作空间未初始化')
  })

})

describe('saveTrayEnabled', () => {
  it('成功切换：IPC 载荷带布尔意图，trayEnabled 跟随回执', async () => {
    const traySet = vi.fn().mockResolvedValue({ success: true, enabled: true })
    setupWindowMock({ traySet })
    const store = useSettingsStore()
    store.trayEnabled = false
    await store.saveTrayEnabled(true)
    expect(traySet).toHaveBeenCalledWith({ enabled: true })
    expect(store.trayEnabled).toBe(true)
  })

  it('保存失败：回滚为保存前显示并原样上抛（面板据此 toast）', async () => {
    const traySet = vi.fn().mockRejectedValue(new Error('settings.yaml 损坏'))
    setupWindowMock({ traySet })
    const store = useSettingsStore()
    store.trayEnabled = true
    await expect(store.saveTrayEnabled(false)).rejects.toThrow('settings.yaml 损坏')
    expect(store.trayEnabled).toBe(true)
    expect(store.traySaving).toBe(false)
  })

  it('保存失败且此前未加载（null）：回滚为 false（控件可用且不假亮）', async () => {
    const traySet = vi.fn().mockRejectedValue(new Error('落盘失败'))
    setupWindowMock({ traySet })
    const store = useSettingsStore()
    await expect(store.saveTrayEnabled(true)).rejects.toThrow('落盘失败')
    expect(store.trayEnabled).toBe(false)
  })

  it('保存互斥：在途保存未收口时重复调用不发起第二次 IPC', async () => {
    let release!: (value: { success: boolean; enabled: boolean }) => void
    const traySet = vi.fn().mockImplementationOnce(() => new Promise<{ success: boolean; enabled: boolean }>(resolve => { release = resolve }))
    setupWindowMock({ traySet })
    const store = useSettingsStore()
    const first = store.saveTrayEnabled(true)
    await store.saveTrayEnabled(false)
    release({ success: true, enabled: true })
    await first
    expect(traySet).toHaveBeenCalledTimes(1)
    expect(store.trayEnabled).toBe(true)
  })
})
