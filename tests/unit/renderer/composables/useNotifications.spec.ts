/**
 * useNotifications 单元测试
 * 覆盖：Electron IPC 单通道、桥缺失兜底、边界与错误处理
 * （动态 import 为测试刻意行使模块加载边界：vi.resetModules 后按桩注入的 window 重建模块）
 */
import { describe, it, expect, afterEach, vi } from 'vitest'

function uninstallDomStub() {
  // 仅清理本文件实际安装过的全局（window）
  delete (globalThis as Record<string, unknown>).window
}

// ---- tests ----

describe('useNotifications', () => {
  afterEach(() => {
    uninstallDomStub()
    vi.resetModules()
  })

  describe('notify', () => {
    it('Electron 通道发送通知', async () => {
      const show = vi.fn().mockResolvedValue({ success: true })
      ;(globalThis as Record<string, unknown>).window = { inkmind: { notifications: { show } } }
      const mod = await import('@/renderer/composables/useNotifications')
      await mod.notify('标题', '正文')
      expect(show).toHaveBeenCalledWith({ title: '标题', body: '正文' })
    })

    it('Electron 通道发送通知（无 body）', async () => {
      const show = vi.fn().mockResolvedValue({ success: true })
      ;(globalThis as Record<string, unknown>).window = { inkmind: { notifications: { show } } }
      const mod = await import('@/renderer/composables/useNotifications')
      await mod.notify('标题')
      expect(show).toHaveBeenCalledWith({ title: '标题', body: undefined })
    })

    it('空标题直接返回不发送', async () => {
      const show = vi.fn().mockResolvedValue({ success: true })
      ;(globalThis as Record<string, unknown>).window = { inkmind: { notifications: { show } } }
      const mod = await import('@/renderer/composables/useNotifications')
      await mod.notify('')
      expect(show).not.toHaveBeenCalled()
    })

    it('Electron 通道抛出异常时 console.error 留痕且不产生未处理 rejection', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
      const show = vi.fn().mockRejectedValue(new Error('ipc down'))
      ;(globalThis as Record<string, unknown>).window = { inkmind: { notifications: { show } } }
      const mod = await import('@/renderer/composables/useNotifications')
      await expect(mod.notify('t', 'b')).resolves.toBeUndefined()
      expect(consoleError).toHaveBeenCalled()
      consoleError.mockRestore()
    })

    it('Electron show 返回 success:false 时 console.error 留痕', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
      const show = vi.fn().mockResolvedValue({ success: false })
      ;(globalThis as Record<string, unknown>).window = { inkmind: { notifications: { show } } }
      const mod = await import('@/renderer/composables/useNotifications')
      await mod.notify('t', 'b')
      expect(show).toHaveBeenCalledWith({ title: 't', body: 'b' })
      expect(consoleError).toHaveBeenCalled()
      consoleError.mockRestore()
    })

    it('inkmind 桥缺失时 console.error 兜底，静默返回', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
      ;(globalThis as Record<string, unknown>).window = {}
      const mod = await import('@/renderer/composables/useNotifications')
      await expect(mod.notify('test')).resolves.toBeUndefined()
      expect(consoleError).toHaveBeenCalled()
      consoleError.mockRestore()
    })

    it('window 不存在时（SSR/node）静默返回', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
      const mod = await import('@/renderer/composables/useNotifications')
      await expect(mod.notify('test')).resolves.toBeUndefined()
      consoleError.mockRestore()
    })
  })
})
