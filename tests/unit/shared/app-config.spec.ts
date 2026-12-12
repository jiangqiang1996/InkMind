/**
 * 应用常量持有者（app-config）单元测试。
 *
 * 覆盖：未初始化时 C() 显式抛错（禁止静默回退）、渲染层 window.inkmindConstants
 * 首次读取自动填充与缓存、装载自检、正则编译入口（WeakMap 按快照对象缓存 / flags 缺省）、
 * 窗口标题前缀模板替换。
 * 持有者为模块级单例：全新实例（current=null）经 vi.resetModules + 动态 import 获得；
 * 用例结束恢复 globalThis.window，避免污染其他用例。
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { C, appTitlePrefix, compiledRegex } from '@shared/app-config'
import type { AppConstants, RegexSpec } from '@shared/app-constants'

// setup 文件已以出厂 defaults/constants.json 填充静态实例
const factory = C()

/** 获取 current=null 的全新模块实例（引导缺陷/自动填充路径专用） */
async function freshHolder() {
  vi.resetModules()
  return import('@shared/app-config')
}

afterEach(() => {
  delete (globalThis as { window?: unknown }).window
})

describe('C() 未初始化防御', () => {
  it('常量未装载且无渲染层注入时显式抛错，自检为未装载', async () => {
    const fresh = await freshHolder()
    expect(fresh.isAppConstantsLoaded()).toBe(false)
    expect(() => fresh.C()).toThrow('应用常量未初始化')
    // 抛错不产生静默回退：仍然未装载
    expect(fresh.isAppConstantsLoaded()).toBe(false)
  })

  it('渲染层首次 C() 从 window.inkmindConstants 自动填充，随后脱离注入源仍缓存命中', async () => {
    const fresh = await freshHolder()
    ;(globalThis as { window?: { inkmindConstants?: AppConstants } }).window = { inkmindConstants: factory }
    expect(fresh.C()).toBe(factory)
    expect(fresh.isAppConstantsLoaded()).toBe(true)
    // 填充后缓存于模块内：移除注入源不影响后续读取
    delete (globalThis as { window?: unknown }).window
    expect(fresh.C()).toBe(factory)
  })

  it('注入源形态畸形（window 非对象、缺 inkmindConstants 或半截空常量表）时显式抛错，不以畸形形态回填', async () => {
    const fresh = await freshHolder()
    const g = globalThis as { window?: unknown }
    // preload 桥接回归（注入 undefined/半截/非对象）必须 loud fail：静默回填会让全应用消费错常量表。
    // 空常量表 {} 也算半截：命中缓存会让 C() 不再 loud fail（自举锚点 ipcChannels 必在真快照内）
    for (const broken of [{}, null, 'broken-bridge', { inkmindConstants: {} }]) {
      g.window = broken
      expect(() => fresh.C()).toThrow('应用常量未初始化')
    }
    expect(fresh.isAppConstantsLoaded()).toBe(false)
  })
})

describe('appTitlePrefix', () => {
  it('模板 {name} 占位替换为应用名', () => {
    expect(appTitlePrefix()).toBe(factory.app.titlePrefixTemplate.replaceAll('{name}', factory.app.name))
  })
})

describe('compiledRegex', () => {
  it('按快照对象缓存：同一 spec 复用同一 RegExp 实例，flags 生效', () => {
    const spec: RegexSpec = { pattern: '\\d+', flags: 'i' }
    const first = compiledRegex(spec)
    expect(first).toBeInstanceOf(RegExp)
    expect(first.source).toBe('\\d+')
    expect(first.flags).toBe('i')
    expect(compiledRegex(spec)).toBe(first)
  })

  it('flags 缺省编译为空串；不同快照对象独立编译（快照替换后旧结果随键失效）', () => {
    const a: RegexSpec = { pattern: 'a.c' }
    const b: RegexSpec = { pattern: 'a.c' }
    const compiledA = compiledRegex(a)
    expect(compiledA.flags).toBe('')
    expect(compiledA.test('abc')).toBe(true)
    expect(compiledRegex(b)).not.toBe(compiledA)
  })
})
