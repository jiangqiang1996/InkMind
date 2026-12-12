/**
 * useSearchHistory 单元测试：查找/替换历史的 localStorage 持久化与上限语义
 * 覆盖：记录去重置顶、10 条上限截尾、空串忽略、损坏 JSON 回退空、localStorage 不可用不抛错
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { C } from '@shared/app-config'

function installLocalStorageStub() {
  const store = new Map<string, string>()
  ;(globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)) },
    removeItem: (k: string) => { store.delete(k) },
    clear: () => store.clear(),
  }
  // 复刻 preload 注入语义：vi.resetModules 后动态导入的 useSearchHistory 经 window.inkmindConstants 自动回填常量持有者
  ;(globalThis as Record<string, unknown>).window = { inkmindConstants: C() }
  return store
}

function uninstallLocalStorageStub() {
  // 只摘 localStorage：本用例模拟「存储不可用」，常量注入通道（window.inkmindConstants）
  // 在真实渲染进程恒存在，一并摘除会把场景偷换为「常量未初始化」
  delete (globalThis as Record<string, unknown>).localStorage
}

let store: Map<string, string>

beforeEach(async () => {
  store = installLocalStorageStub()
  // 每个用例重置模块：useSearchHistory 在 setup 期读 localStorage，模块级无缓存但保持隔离惯例
  vi.resetModules()
})

afterEach(() => {
  uninstallLocalStorageStub()
})

async function loadComposable() {
  return await import('../../../../src/renderer/composables/useSearchHistory.js')
}

describe('useSearchHistory', () => {
  it('记录后置顶并持久化，重复记录去重', async () => {
    const { useSearchHistory } = await loadComposable()
    const history = useSearchHistory('k')
    history.record('a')
    history.record('b')
    history.record('a')
    expect(history.entries.value).toEqual(['a', 'b'])
    expect(JSON.parse(store.get('k')!)).toEqual(['a', 'b'])
  })

  it('超出 10 条截尾保留最新', async () => {
    const { useSearchHistory } = await loadComposable()
    const history = useSearchHistory('k')
    for (let i = 1; i <= 12; i++) history.record(`q${i}`)
    expect(history.entries.value).toHaveLength(10)
    expect(history.entries.value[0]).toBe('q12')
    expect(history.entries.value[9]).toBe('q3')
  })

  it('空串忽略，不产生历史条目', async () => {
    const { useSearchHistory } = await loadComposable()
    const history = useSearchHistory('k')
    history.record('')
    expect(history.entries.value).toEqual([])
  })

  it('构造时从 localStorage 恢复已有历史', async () => {
    store.set('k', JSON.stringify(['x', 'y']))
    const { useSearchHistory } = await loadComposable()
    expect(useSearchHistory('k').entries.value).toEqual(['x', 'y'])
  })

  it('损坏 JSON 回退空历史不抛错', async () => {
    store.set('k', '{ not json')
    const { useSearchHistory } = await loadComposable()
    expect(useSearchHistory('k').entries.value).toEqual([])
  })

  it('非数组 JSON 回退空历史', async () => {
    store.set('k', JSON.stringify({ a: 1 }))
    const { useSearchHistory } = await loadComposable()
    expect(useSearchHistory('k').entries.value).toEqual([])
  })

  it('localStorage 不可用时记录不抛错', async () => {
    uninstallLocalStorageStub()
    const { useSearchHistory } = await loadComposable()
    const history = useSearchHistory('k')
    expect(() => history.record('a')).not.toThrow()
    expect(history.entries.value).toEqual(['a'])
  })

  it('查找与替换历史用不同键隔离', async () => {
    const { useFindHistory, useReplaceHistory } = await loadComposable()
    useFindHistory().record('find-q')
    useReplaceHistory().record('replace-q')
    expect(JSON.parse(store.get('inkmind.search.history')!)).toEqual(['find-q'])
    expect(JSON.parse(store.get('inkmind.replace.history')!)).toEqual(['replace-q'])
  })

  it('同 storageKey 二次调用返回缓存的同一实例：entries 为同一 ref', async () => {
    const { useSearchHistory } = await loadComposable()
    const first = useSearchHistory('k')
    first.record('a')
    const second = useSearchHistory('k')
    // 模块级缓存命中：同一对象、同一 entries ref（而非重新 loadHistory 的快照）
    expect(second).toBe(first)
    expect(second.entries).toBe(first.entries)
    // 共用一条历史链：任一消费方 record 对另一消费方立即可见
    second.record('b')
    expect(first.entries.value).toEqual(['b', 'a'])
  })

  it('查找/替换便捷入口重复调用同样命中缓存', async () => {
    const { useFindHistory, useReplaceHistory } = await loadComposable()
    expect(useFindHistory()).toBe(useFindHistory())
    expect(useReplaceHistory()).toBe(useReplaceHistory())
    // 不同键不共享实例
    expect(useFindHistory()).not.toBe(useReplaceHistory())
  })
})
