/**
 * 会话模型加载器单测（src/renderer/utils/session-model-loader.ts）
 * 覆盖：成功写入 options/entries、失败留空并按默认模型继续、并发重载的世代守卫
 * （先发后到的旧响应不得覆盖新一代）。三个对话宿主共用本实现。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createSessionModelLoader } from '@/renderer/utils/session-model-loader'

const loadSessionModelOptions = vi.hoisted(() => vi.fn())
vi.mock('@/renderer/utils/session-model', () => ({ loadSessionModelOptions }))

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

beforeEach(() => {
  loadSessionModelOptions.mockReset()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('createSessionModelLoader', () => {
  it('成功：options 与 byId 同时入 ref，loading 收口', async () => {
    const options = [{ value: 'p:m', label: 'M' }]
    const byId = new Map([['p:m', { id: 'p:m' }]])
    loadSessionModelOptions.mockResolvedValue({ options, byId })
    const loader = createSessionModelLoader('[test]')

    await loader.load()

    expect(loader.options.value).toEqual(options)
    expect(loader.entries.value).toEqual(byId)
    expect(loader.loading.value).toBe(false)
  })

  it('失败：留空并按默认模型继续（只留痕，不抛给调用方）', async () => {
    loadSessionModelOptions.mockRejectedValue(new Error('boom'))
    const loader = createSessionModelLoader('[test]')

    await expect(loader.load()).resolves.toBeUndefined()

    expect(loader.options.value).toEqual([])
    expect(loader.entries.value.size).toBe(0)
    expect(loader.loading.value).toBe(false)
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('[test]'), expect.any(Error))
  })

  it('并发重载：旧一代迟到响应被丢弃，只保留最后一代结果', async () => {
    const firstResult = deferred<unknown>()
    const secondResult = deferred<unknown>()
    loadSessionModelOptions
      .mockImplementationOnce(() => firstResult.promise)
      .mockImplementationOnce(() => secondResult.promise)
    const loader = createSessionModelLoader('[test]')

    const first = loader.load()
    const second = loader.load()
    // 后发先到：第二代先落，第一代随后返回也不得覆盖
    secondResult.resolve({ options: [{ value: 'new', label: 'New' }], byId: new Map([['new', {}]]) })
    await second
    firstResult.resolve({ options: [{ value: 'old', label: 'Old' }], byId: new Map([['old', {}]]) })
    await first

    expect(loader.options.value).toEqual([{ value: 'new', label: 'New' }])
    expect(loader.entries.value.has('old')).toBe(false)
    expect(loader.loading.value).toBe(false)
  })

  it('旧一代迟到失败同样静默丢弃（不覆盖新一代、不误报失败）', async () => {
    const firstResult = deferred<unknown>()
    const secondResult = deferred<unknown>()
    loadSessionModelOptions
      .mockImplementationOnce(() => firstResult.promise)
      .mockImplementationOnce(() => secondResult.promise)
    const loader = createSessionModelLoader('[test]')

    const first = loader.load()
    const second = loader.load()
    secondResult.resolve({ options: [{ value: 'new', label: 'New' }], byId: new Map() })
    await second
    firstResult.resolve(Promise.reject(new Error('stale failure')))
    await expect(first).resolves.toBeUndefined()

    expect(loader.options.value).toEqual([{ value: 'new', label: 'New' }])
    expect(console.warn).not.toHaveBeenCalled()
  })
})
