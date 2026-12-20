// 正文体检宿主侧上下文：繁简字表成功读取分支（body-inspect-context.ts traditionalCharSet）。
// 出厂配对串每两个字符为一组（繁体 + 简体），只把每组的繁体字收进 Set；结果按模块单例缓存只读一次。
import { afterEach, describe, expect, it, vi } from 'vitest'

const { mockReadVariantPairs } = vi.hoisted(() => ({
  mockReadVariantPairs: vi.fn<() => Promise<string>>(),
}))

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => process.cwd(), getAppPath: () => process.cwd() },
}))

vi.mock('../../../../src/main/logger.js', () => ({ writeLog: vi.fn() }))

vi.mock('../../../../src/main/fs/builtin-defaults.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../../src/main/fs/builtin-defaults.js')>()
  return { ...actual, readBundledChineseVariantPairs: mockReadVariantPairs }
})

import { traditionalCharSet } from '../../../../src/main/skills/body-inspect-context.js'
import { C } from '../../../../src/shared/app-config.js'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('繁简字表：成功读取配对串构造 Set', () => {
  it('每两字符取繁体字构造只读 Set（重复字去重、不含简体），并按单例缓存只读一次', async () => {
    mockReadVariantPairs.mockResolvedValue('這这個个談谈這这')
    const set = await traditionalCharSet()
    expect(set).toBeInstanceOf(Set)
    expect(set.size).toBe(3)
    expect(set.has('這')).toBe(true)
    expect(set.has('個')).toBe(true)
    expect(set.has('談')).toBe(true)
    expect(set.has('这')).toBe(false)
    expect(mockReadVariantPairs).toHaveBeenCalledTimes(1)
    expect(mockReadVariantPairs).toHaveBeenCalledWith(C().bodyInspect.variantPairsFile)

    // 模块级 Promise 缓存：再次调用复用同一解析结果，不重复读盘
    const cached = await traditionalCharSet()
    expect(cached).toBe(set)
    expect(mockReadVariantPairs).toHaveBeenCalledTimes(1)
  })
})
