import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// message 桩为带 warning 间谍的对象：discreteWarnThrottled 用例断言弹窗行为。
// hoisted 稳定实例：vi.mock 工厂在导入提升期求值，spec 内共享同一引用
const messageMock = vi.hoisted(() => ({
  warning: vi.fn(),
  error: vi.fn(),
  success: vi.fn(),
  info: vi.fn(),
}))

vi.mock('naive-ui', () => ({
  createDiscreteApi: vi.fn().mockReturnValue({
    message: messageMock,
  }),
  // 被测模块顶层导入了 darkTheme（暗色切换用），必须提供否则拿到 undefined
  darkTheme: 'mock-dark-theme',
}))

vi.mock('@/renderer/styles/naive-theme', () => ({
  // 被测模块顶层用 themeOverrides(mode, palette) 生成初始覆盖：桩函数按两轴返回可辨识对象
  themeOverrides: (mode: string, palette: string) => ({ mocked: `${mode}:${palette}` }),
  inkLocale: 'mocked-locale',
}))

import { createDiscreteApi } from 'naive-ui'
import { C } from '@shared/app-config'
import {
  discreteMessage,
  discreteWarnThrottled,
  updateDiscreteTheme,
} from '@/renderer/composables/discrete'

describe('discrete composable', () => {
  it('模块导入不创建实例（惰性）；首次使用才创建 message 并传入初始 config，后续主题切换就地更新', () => {
    expect(createDiscreteApi).not.toHaveBeenCalled()
    discreteMessage.info('触发创建')
    expect(messageMock.info).toHaveBeenCalledWith('触发创建')
    const [apis, options] = vi.mocked(createDiscreteApi).mock.calls[0] as unknown as [
      string[],
      { messageProviderProps: Record<string, unknown>; configProviderProps: Record<string, unknown> },
    ]
    expect(apis).toEqual(['message'])
    expect(options.messageProviderProps).toEqual({})
    // 初始覆盖板取出厂默认两轴（light × constants theme.defaultPalette）
    expect(options.configProviderProps).toEqual({
      themeOverrides: { mocked: `light:${C().theme.defaultPalette}` },
      locale: 'mocked-locale',
      theme: null,
    })

    // createDiscreteApi 收到的是 reactive config 代理：updateDiscreteTheme 的改写可直接观察
    updateDiscreteTheme('dark', 'teal')
    expect(options.configProviderProps).toEqual({
      themeOverrides: { mocked: 'dark:teal' },
      locale: 'mocked-locale',
      theme: 'mock-dark-theme',
    })
    updateDiscreteTheme('light', 'amber')
    expect(options.configProviderProps).toEqual({
      themeOverrides: { mocked: 'light:amber' },
      locale: 'mocked-locale',
      theme: null,
    })
  })

  describe('discreteWarnThrottled', () => {
    beforeEach(() => { vi.useFakeTimers() })
    afterEach(() => { vi.useRealTimers() })

    it('同键在节流窗口内只弹一次，窗口结束后可再次提示', () => {
      messageMock.warning.mockClear()
      discreteWarnThrottled('k', '第一次')
      discreteWarnThrottled('k', '第二次')
      expect(messageMock.warning).toHaveBeenCalledTimes(1)
      expect(messageMock.warning).toHaveBeenCalledWith('第一次')

      vi.advanceTimersByTime(C().ui.warnThrottleMs + 1)
      discreteWarnThrottled('k', '第三次')
      expect(messageMock.warning).toHaveBeenCalledTimes(2)
      expect(messageMock.warning).toHaveBeenLastCalledWith('第三次')
    })
  })
})
