/**
 * discrete 模块的引导期鲁棒性（常量未装载场景）
 *
 * 契约：`C()` 未装载（引导早期 / 非渲染环境 import，如测试进程按默认配置误收集 unit spec）时，
 * 本模块的 **import、惰性创建与主题切换/节流守卫都不得抛错**：
 *  ① 模块导入不创建实例（首屏不为一个可能用不到的消息 API 付 DOM/Vue 实例成本）；
 *  ② 首次真正弹消息时才创建，且沿用此前 updateDiscreteTheme 写入的 config；
 *  ③ updateDiscreteTheme 吞掉取色失败并保留旧覆盖板；
 *  ④ discreteWarnThrottled 退化为不去重（守卫提示宁可多弹一次，也不让守卫路径抛错）。
 *
 * 该路径是真实故障模式（模块顶层调 C() 会让 import 即抛），故以「常量读取直抛」的桩把它钉住。
 */
import { describe, it, expect, vi } from 'vitest'

const messageMock = vi.hoisted(() => ({
  warning: vi.fn(),
  error: vi.fn(),
  success: vi.fn(),
  info: vi.fn(),
}))

vi.mock('naive-ui', () => ({
  createDiscreteApi: vi.fn().mockReturnValue({ message: messageMock }),
  darkTheme: 'mock-dark-theme',
  // naive-theme 顶层导入 zhCN（值导入）并导出 inkLocale：桩须提供，否则整链 import 即抛
  zhCN: {},
}))

// 常量未装载：C() 一律抛（复刻引导期前的失败模式）
vi.mock('@shared/app-config', () => ({
  C: () => { throw new Error('应用常量未初始化（引导顺序缺陷：C() 在常量装载前被调用）') },
}))

import { createDiscreteApi } from 'naive-ui'
import { discreteMessage, discreteWarnThrottled, updateDiscreteTheme } from '@/renderer/composables/discrete'

describe('discrete 引导期（常量未装载）', () => {
  it('import 本模块不抛错，也不创建离散实例', () => {
    expect(createDiscreteApi).not.toHaveBeenCalled()
  })

  it('主题切换先于首次使用：创建时沿用已写入的明暗基础主题，取色失败保留空覆盖板', () => {
    expect(() => updateDiscreteTheme('dark', 'teal')).not.toThrow()
    // 首次访问离散 API 才触发创建
    expect(() => discreteMessage.info('触发')).not.toThrow()
    const [apis, options] = vi.mocked(createDiscreteApi).mock.calls[0] as unknown as [
      string[],
      { configProviderProps: { themeOverrides: Record<string, unknown>; theme: unknown } },
    ]
    expect(apis).toEqual(['message'])
    expect(options.configProviderProps.theme).toBe('mock-dark-theme')
    // C() 抛错 → themeOverrides 生成失败 → 保留惰性初值空对象
    expect(options.configProviderProps.themeOverrides).toEqual({})
  })

  it('discreteWarnThrottled 退化为不去重且不抛错（守卫提示路径不得中断）', () => {
    messageMock.warning.mockClear()
    expect(() => { discreteWarnThrottled('bootstrap-key', '提示一') }).not.toThrow()
    expect(() => { discreteWarnThrottled('bootstrap-key', '提示二') }).not.toThrow()
    // 退化为不去重：同键连发两次都弹出
    expect(messageMock.warning).toHaveBeenCalledTimes(2)
    expect(messageMock.warning).toHaveBeenNthCalledWith(1, '提示一')
    expect(messageMock.warning).toHaveBeenNthCalledWith(2, '提示二')
  })
})
