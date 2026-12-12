/**
 * useTheme 单元测试
 * 覆盖：toggleTheme、localStorage 持久化、applyTheme 守卫、
 * 模块级单例、localStorage 不可用回退、themeSet 失败反馈、
 * 双 rAF 原子换色、主进程 themeGet 对账、跨窗口 onThemeChanged 广播
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { nextTick } from 'vue'
import { C } from '@shared/app-config'
// discrete 模块 import 即挂载 DOM 容器（naive-ui 需要真实 DOM），node 环境统一 mock。
// warning 用 hoisted 稳定实例：vi.resetModules 后工厂重新求值，顶层导入的绑定可能与
// 新 useTheme 实例持有的 discreteMessage 脱钩，断言必须锚定同一 spy
const warningSpy = vi.hoisted(() => vi.fn())
vi.mock('@/renderer/composables/discrete', () => ({
  updateDiscreteTheme: vi.fn(),
  discreteMessage: { warning: warningSpy, error: vi.fn(), success: vi.fn(), info: vi.fn() },
}))

// ---- helpers ----

function installDomStub() {
  const store = new Map<string, string>()
  const localStorageStub = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)) },
    removeItem: (k: string) => { store.delete(k) },
    clear: () => store.clear(),
  }
  const attributes = new Map<string, string>()
  ;(globalThis as Record<string, unknown>).localStorage = localStorageStub
  ;(globalThis as Record<string, unknown>).document = {
    documentElement: { setAttribute: (k: string, v: string) => attributes.set(k, v), style: {} },
    createElement: () => ({}),
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    querySelector: () => null,
    body: { appendChild: () => {}, removeChild: () => {} },
  }
  // 复刻 preload 注入语义：vi.resetModules 后动态导入的 useTheme 经 window.inkmindConstants 自动回填常量持有者
  ;(globalThis as Record<string, unknown>).window = { inkmindConstants: C() }
  return { store, attributes }
}

function uninstallDomStub() {
  delete (globalThis as Record<string, unknown>).localStorage
  delete (globalThis as Record<string, unknown>).document
  delete (globalThis as Record<string, unknown>).window
}

// ---- tests ----

describe('useTheme', () => {
  // 各用例按需自行安装 DOM stub（installDomStub），此处不做全局安装
  afterEach(() => {
    uninstallDomStub()
    warningSpy.mockClear()
    vi.resetModules()
  })

  describe('toggleTheme', () => {
    it('默认浅色主题并写入 data-theme', async () => {
      const { attributes } = installDomStub()
      const { useTheme } = await import('@/renderer/composables/useTheme')
      const { theme } = useTheme()
      expect(theme.value).toBe('light')
      expect(attributes.get('data-theme')).toBe('light')
    })

    it('从浅色切换到深色再切换回浅色', async () => {
      const { attributes } = installDomStub()
      const { useTheme } = await import('@/renderer/composables/useTheme')
      const { theme, toggleTheme } = useTheme()
      toggleTheme()
      await nextTick()
      expect(theme.value).toBe('dark')
      expect(attributes.get('data-theme')).toBe('dark')
      toggleTheme()
      await nextTick()
      expect(theme.value).toBe('light')
      expect(attributes.get('data-theme')).toBe('light')
    })

    it('多次切换正确交替', async () => {
      const { attributes } = installDomStub()
      const { useTheme } = await import('@/renderer/composables/useTheme')
      const { theme, toggleTheme } = useTheme()
      toggleTheme()
      await nextTick()
      expect(theme.value).toBe('dark')
      toggleTheme()
      await nextTick()
      expect(theme.value).toBe('light')
      toggleTheme()
      await nextTick()
      expect(theme.value).toBe('dark')
      expect(attributes.get('data-theme')).toBe('dark')
    })
  })

  describe('localStorage 持久化', () => {
    it('持久化到 localStorage 并在加载时恢复', async () => {
      const { store } = installDomStub()
      store.set('inkmind-theme', 'dark')
      vi.resetModules()
      const { useTheme } = await import('@/renderer/composables/useTheme')
      const { theme } = useTheme()
      expect(theme.value).toBe('dark')
    })

    it('toggle 后持久化写入 localStorage', async () => {
      const { store } = installDomStub()
      const { useTheme } = await import('@/renderer/composables/useTheme')
      const { toggleTheme } = useTheme()
      toggleTheme()
      await nextTick()
      expect(store.get('inkmind-theme')).toBe('dark')
    })

    it('dark 切换回 light 后持久化写入 localStorage', async () => {
      const { store } = installDomStub()
      store.set('inkmind-theme', 'dark')
      vi.resetModules()
      const { useTheme } = await import('@/renderer/composables/useTheme')
      const { toggleTheme } = useTheme()
      toggleTheme()
      await nextTick()
      expect(store.get('inkmind-theme')).toBe('light')
    })

    it('localStorage 存储非法值回退 light', async () => {
      const { store } = installDomStub()
      store.set('inkmind-theme', 'system')
      const { useTheme } = await import('@/renderer/composables/useTheme')
      const { theme } = useTheme()
      expect(theme.value).toBe('light')
    })

    it('localStorage 为空时默认 light', async () => {
      installDomStub()
      const { useTheme } = await import('@/renderer/composables/useTheme')
      const { theme } = useTheme()
      expect(theme.value).toBe('light')
    })
  })

  describe('applyTheme 守卫', () => {
    it('document 不可用时模块加载不崩溃', async () => {
      uninstallDomStub()
      vi.resetModules()
      const { useTheme } = await import('@/renderer/composables/useTheme')
      const { theme } = useTheme()
      expect(theme.value).toBe('light')
    })
  })

  describe('themeSet IPC 时机', () => {
    /** 安装带 settings.themeSet 间谍的 window 桩 */
    function installThemeSetSpy() {
      const themeSet = vi.fn().mockResolvedValue(undefined)
      ;(globalThis as Record<string, unknown>).window = { inkmind: { settings: { themeSet } }, inkmindConstants: C() }
      return themeSet
    }
    function uninstallWindowStub() {
      delete (globalThis as Record<string, unknown>).window
    }

    it('初始化只本地应用，不调 themeSet', async () => {
      const { attributes } = installDomStub()
      const themeSet = installThemeSetSpy()
      const { initTheme } = await import('@/renderer/composables/useTheme')
      initTheme()
      expect(attributes.get('data-theme')).toBe('light')
      expect(themeSet).not.toHaveBeenCalled()
      uninstallWindowStub()
    })

    it('toggleTheme 变更时调用 themeSet 同步主进程', async () => {
      installDomStub()
      const themeSet = installThemeSetSpy()
      const { useTheme } = await import('@/renderer/composables/useTheme')
      const { toggleTheme } = useTheme()
      toggleTheme()
      await nextTick()
      expect(themeSet).toHaveBeenCalledWith({ variant: 'dark', palette: 'ink' })
      expect(themeSet).toHaveBeenCalledTimes(1)
      uninstallWindowStub()
    })

    it('themeSet 失败时经 discreteMessage.warning 提示用户', async () => {
      installDomStub()
      const themeSet = vi.fn().mockRejectedValue(new Error('config 损坏'))
      ;(globalThis as Record<string, unknown>).window = { inkmind: { settings: { themeSet } }, inkmindConstants: C() }
      const { useTheme } = await import('@/renderer/composables/useTheme')
      useTheme().toggleTheme()
      await nextTick()
      // 等待 themeSet rejection 的 catch 微任务落定
      await Promise.resolve()
      await Promise.resolve()
      expect(warningSpy).toHaveBeenCalledWith('主题偏好保存失败，重启后可能丢失')
      uninstallWindowStub()
    })
  })

  describe('localStorage 不可用', () => {
    it('localStorage 读写均抛异常时回退 light', async () => {
      installDomStub()
      // setItem 一并抛错：模块加载期 applyThemeLocal 会写入默认主题，写失败须被吞掉、不阻塞回退
      ;(globalThis as Record<string, unknown>).localStorage = {
        getItem: () => { throw new Error('quota exceeded') },
        setItem: () => { throw new Error('quota exceeded') },
      }
      vi.resetModules()
      const { useTheme } = await import('@/renderer/composables/useTheme')
      const { theme } = useTheme()
      expect(theme.value).toBe('light')
    })

    it('localStorage.setItem 抛出异常时 toggle 不崩溃', async () => {
      const { attributes } = installDomStub()
      ;(globalThis as Record<string, unknown>).localStorage = {
        getItem: () => 'light',
        setItem: () => { throw new Error('quota exceeded') },
      }
      vi.resetModules()
      const { useTheme } = await import('@/renderer/composables/useTheme')
      const { theme, toggleTheme } = useTheme()
      expect(() => toggleTheme()).not.toThrow()
      await nextTick()
      expect(theme.value).toBe('dark')
      expect(attributes.get('data-theme')).toBe('dark')
    })
  })

  describe('模块级单例', () => {
    it('同一模块多次调用 useTheme 共享同一个 ref', async () => {
      installDomStub()
      const { useTheme } = await import('@/renderer/composables/useTheme')
      const a = useTheme()
      const b = useTheme()
      expect(a.theme).toBe(b.theme)
      a.toggleTheme()
      await nextTick()
      expect(b.theme.value).toBe('dark')
    })

    it('通过 toggleTheme 切换后所有引用看到相同值', async () => {
      installDomStub()
      const { useTheme } = await import('@/renderer/composables/useTheme')
      const a = useTheme()
      const b = useTheme()
      a.toggleTheme()
      await nextTick()
      expect(a.theme.value).toBe('dark')
      expect(b.theme.value).toBe('dark')
      b.toggleTheme()
      await nextTick()
      expect(a.theme.value).toBe('light')
      expect(b.theme.value).toBe('light')
    })
  })

  describe('双 rAF 原子换色', () => {
    // rAF 桩同步调用回调：双 rAF 的两层匿名回调在 applyThemeLocal 内立即执行
    function installRafDomStub() {
      const store = new Map<string, string>()
      ;(globalThis as Record<string, unknown>).localStorage = {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, String(v)) },
        removeItem: (k: string) => { store.delete(k) },
        clear: () => store.clear(),
      }
      const attributes = new Map<string, string>()
      const classOps: Array<'add' | 'remove'> = []
      ;(globalThis as Record<string, unknown>).document = {
        documentElement: {
          setAttribute: (k: string, v: string) => attributes.set(k, v),
          classList: {
            add: (name: string) => { if (name === 'theme-switching') classOps.push('add') },
            remove: (name: string) => { if (name === 'theme-switching') classOps.push('remove') },
          },
          style: {},
        },
      }
      const rafSpy = vi.fn((cb: (time: number) => void) => { cb(0); return 1 })
      ;(globalThis as Record<string, unknown>).requestAnimationFrame = rafSpy
      ;(globalThis as Record<string, unknown>).window = { inkmindConstants: C() }
      return { attributes, classOps, rafSpy }
    }

    afterEach(() => {
      delete (globalThis as Record<string, unknown>).requestAnimationFrame
    })

    it('rAF 可用时双回调依次执行：先挂 theme-switching 再移除', async () => {
      const { attributes, classOps, rafSpy } = installRafDomStub()
      const { initTheme, useTheme } = await import('@/renderer/composables/useTheme')
      // 初始化即走一次 applyThemeLocal：add → 外层 rAF → 内层 rAF → remove
      initTheme()
      expect(classOps).toEqual(['add', 'remove'])
      expect(rafSpy).toHaveBeenCalledTimes(2)
      expect(attributes.get('data-theme')).toBe('light')

      const { toggleTheme } = useTheme()
      toggleTheme()
      await nextTick()
      expect(classOps).toEqual(['add', 'remove', 'add', 'remove'])
      expect(rafSpy).toHaveBeenCalledTimes(4)
      expect(attributes.get('data-theme')).toBe('dark')
    })
  })

  describe('window 不可用', () => {
    it('toggle 仅本地应用不抛错（persist 的 api 回退 undefined）', async () => {
      uninstallDomStub()
      vi.resetModules()
      const { useTheme } = await import('@/renderer/composables/useTheme')
      const { theme, toggleTheme } = useTheme()
      toggleTheme()
      await nextTick()
      // watch 中 persistThemeToMain 在 typeof window === 'undefined' 时取 api=undefined，静默跳过
      expect(theme.value).toBe('dark')
    })
  })

  describe('配色轴（多主题：外观 × 配色）', () => {
    /** 安装带 settings 桩的 window（document/localStorage 由 installDomStub 提供） */
    function installSettingsStub(settings: Record<string, unknown>) {
      ;(globalThis as Record<string, unknown>).window = { inkmind: { settings }, inkmindConstants: C() }
    }

    it('默认配色为出厂默认档并写入 data-palette', async () => {
      const { attributes } = installDomStub()
      const { useTheme } = await import('@/renderer/composables/useTheme')
      const { palette } = useTheme()
      expect(palette.value).toBe(C().theme.defaultPalette)
      expect(attributes.get('data-palette')).toBe(C().theme.defaultPalette)
    })

    it('setPalette 写 DOM 属性 + localStorage，并以两轴同载荷持久化', async () => {
      const { attributes, store } = installDomStub()
      const themeSet = vi.fn().mockResolvedValue(undefined)
      installSettingsStub({ themeSet })
      const { useTheme } = await import('@/renderer/composables/useTheme')
      const { palette, setPalette } = useTheme()
      setPalette('teal')
      await nextTick()
      expect(palette.value).toBe('teal')
      expect(attributes.get('data-palette')).toBe('teal')
      expect(store.get('inkmind-theme-palette')).toBe('teal')
      // 外观轴一并上报（接收窗口按整包覆盖两轴，避免只改一轴造成分裂）
      expect(themeSet).toHaveBeenCalledWith({ variant: 'light', palette: 'teal' })
    })

    it('setPalette 非法值回落出厂默认；相同值不触发持久化', async () => {
      installDomStub()
      const themeSet = vi.fn().mockResolvedValue(undefined)
      installSettingsStub({ themeSet })
      const { useTheme } = await import('@/renderer/composables/useTheme')
      const { palette, setPalette } = useTheme()
      setPalette('sepia')
      await nextTick()
      expect(palette.value).toBe(C().theme.defaultPalette)
      expect(themeSet).not.toHaveBeenCalled()
      setPalette(C().theme.defaultPalette)
      await nextTick()
      expect(themeSet).not.toHaveBeenCalled()
    })

    it('localStorage 已存配色在加载时恢复；非法存值回落默认档', async () => {
      const { store } = installDomStub()
      store.set('inkmind-theme-palette', 'amber')
      vi.resetModules()
      const first = await import('@/renderer/composables/useTheme')
      expect(first.useTheme().palette.value).toBe('amber')

      uninstallDomStub()
      vi.resetModules()
      const second = installDomStub()
      second.store.set('inkmind-theme-palette', 'sepia')
      vi.resetModules()
      const reopened = await import('@/renderer/composables/useTheme')
      expect(reopened.useTheme().palette.value).toBe(C().theme.defaultPalette)
    })

    it('themeGet 对账两轴：合法配色采用，非法配色回落默认档', async () => {
      installDomStub()
      const themeGet = vi.fn().mockResolvedValue({ variant: 'dark', palette: 'teal' })
      installSettingsStub({ themeGet, themeSet: vi.fn().mockResolvedValue(undefined) })
      const { useTheme } = await import('@/renderer/composables/useTheme')
      const { theme, palette } = useTheme()
      await vi.waitFor(() => expect(palette.value).toBe('teal'))
      expect(theme.value).toBe('dark')

      uninstallDomStub()
      vi.resetModules()
      installDomStub()
      const themeGet2 = vi.fn().mockResolvedValue({ variant: 'light', palette: 'sepia' })
      installSettingsStub({ themeGet: themeGet2, themeSet: vi.fn().mockResolvedValue(undefined) })
      const reopened = await import('@/renderer/composables/useTheme')
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(reopened.useTheme().palette.value).toBe(C().theme.defaultPalette)
    })

    it('主题广播按整包应用两轴且不回写', async () => {
      const { attributes } = installDomStub()
      let broadcast: ((payload: unknown) => void) | undefined
      const onThemeChanged = vi.fn((cb: (payload: unknown) => void) => { broadcast = cb })
      const themeSet = vi.fn().mockResolvedValue(undefined)
      installSettingsStub({ onThemeChanged, themeSet })
      const { useTheme } = await import('@/renderer/composables/useTheme')
      const { theme, palette } = useTheme()

      broadcast!({ variant: 'dark', palette: 'amber' })
      await nextTick()
      expect(theme.value).toBe('dark')
      expect(palette.value).toBe('amber')
      expect(attributes.get('data-palette')).toBe('amber')
      expect(themeSet).not.toHaveBeenCalled()

      // 载荷缺配色/配色非法：外观轴照常应用，配色轴回落默认档（不保留陈旧值）
      broadcast!({ variant: 'light', palette: 'sepia' })
      await nextTick()
      expect(theme.value).toBe('light')
      expect(palette.value).toBe(C().theme.defaultPalette)
    })

    it('设置两轴后所有引用共享同一 palette ref', async () => {
      installDomStub()
      const { useTheme } = await import('@/renderer/composables/useTheme')
      const a = useTheme()
      const b = useTheme()
      expect(a.palette).toBe(b.palette)
      a.setPalette('teal')
      await nextTick()
      expect(b.palette.value).toBe('teal')
    })

    it('常量未装载（C() 不可用）时加载不崩溃，配色回落自举档', async () => {
      installDomStub()
      // 抹掉 preload 注入的常量快照：resetModules 后新的 app-config 实例无常量可读 → C() 抛错
      delete (globalThis as Record<string, unknown>).window
      ;(globalThis as Record<string, unknown>).window = {}
      vi.resetModules()
      const { useTheme } = await import('@/renderer/composables/useTheme')
      // 自举档 = 出厂默认配色 id（normalizePalette 的 catch 分支）
      expect(useTheme().palette.value).toBe(C().theme.defaultPalette)
    })

    it('setMode 与 setPalette 相同值均为无操作（不重复持久化）', async () => {
      installDomStub()
      const themeSet = vi.fn().mockResolvedValue(undefined)
      installSettingsStub({ themeSet })
      const { useTheme } = await import('@/renderer/composables/useTheme')
      const { setMode, setPalette } = useTheme()
      setMode('light')
      setPalette(C().theme.defaultPalette)
      await nextTick()
      expect(themeSet).not.toHaveBeenCalled()
    })
  })

  describe('主进程对账与跨窗口广播', () => {
    /** 安装带 settings 桩的 window（document/localStorage 由 installDomStub 提供） */
    function installSettingsStub(settings: Record<string, unknown>) {
      ;(globalThis as Record<string, unknown>).window = {
        inkmind: { settings },
        inkmindConstants: C(),
      }
    }

    it('themeGet 解析 dark：主进程权威值覆写本地并仅本地应用（不回写）', async () => {
      const { attributes } = installDomStub()
      const themeGet = vi.fn().mockResolvedValue({ variant: 'dark' })
      const themeSet = vi.fn().mockResolvedValue(undefined)
      installSettingsStub({ themeGet, themeSet })
      const { useTheme } = await import('@/renderer/composables/useTheme')
      const { theme } = useTheme()
      await vi.waitFor(() => expect(theme.value).toBe('dark'))
      // 写入同一 theme ref → 复用 watch 的本地应用；对账值源自主进程 config（已落盘），
      // 回写是冗余写且与用户连切构成乱序覆盖，故不回写
      expect(attributes.get('data-theme')).toBe('dark')
      expect(themeSet).not.toHaveBeenCalled()
    })

    it('themeGet 返回非法 variant：忽略，沿用 localStorage 值', async () => {
      installDomStub()
      const themeGet = vi.fn().mockResolvedValue({ variant: 'sepia' })
      const themeSet = vi.fn().mockResolvedValue(undefined)
      installSettingsStub({ themeGet, themeSet })
      const { useTheme } = await import('@/renderer/composables/useTheme')
      const { theme } = useTheme()
      // 宏任务冲刷：themeGet 的 then 回调（微任务）必已执行
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(themeGet).toHaveBeenCalledTimes(1)
      expect(theme.value).toBe('light')
      // ref 未写入 → watch 不触发 → 无回写
      expect(themeSet).not.toHaveBeenCalled()
    })

    it('themeGet 拒绝：静默降级，沿用本地值', async () => {
      installDomStub()
      const themeGet = vi.fn().mockRejectedValue(new Error('主进程不可达'))
      const themeSet = vi.fn().mockResolvedValue(undefined)
      installSettingsStub({ themeGet, themeSet })
      const { useTheme } = await import('@/renderer/composables/useTheme')
      const { theme } = useTheme()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(theme.value).toBe('light')
      expect(themeSet).not.toHaveBeenCalled()
    })

    it('onThemeChanged 广播：合法 variant 本地应用不回写，非法与空 payload 忽略', async () => {
      const { attributes } = installDomStub()
      let broadcast: ((payload: unknown) => void) | undefined
      const onThemeChanged = vi.fn((cb: (payload: unknown) => void) => { broadcast = cb })
      const themeSet = vi.fn().mockResolvedValue(undefined)
      installSettingsStub({ onThemeChanged, themeSet })
      const { useTheme } = await import('@/renderer/composables/useTheme')
      const { theme } = useTheme()
      expect(onThemeChanged).toHaveBeenCalledTimes(1)
      expect(broadcast).toBeTypeOf('function')

      broadcast!({ variant: 'dark' })
      await nextTick()
      expect(theme.value).toBe('dark')
      expect(attributes.get('data-theme')).toBe('dark')
      // 广播值即主进程已落盘值：消费方不回写（乱序覆盖防线）
      expect(themeSet).not.toHaveBeenCalled()

      // 非法 variant 与空 payload：不写 ref，不产生新的回写
      const setCallsBefore = themeSet.mock.calls.length
      broadcast!({ variant: 'sepia' })
      broadcast!(undefined)
      await nextTick()
      expect(theme.value).toBe('dark')
      expect(themeSet).toHaveBeenCalledTimes(setCallsBefore)
    })
  })
})