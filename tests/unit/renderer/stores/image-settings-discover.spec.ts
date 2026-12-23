// 图像设置 store 模型发现/批量添加单测（卡片「获取模型」弹窗与编辑弹窗草稿发现共用）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useImageSettingsStore } from '@/renderer/stores/image-settings'
import type { ImageProviderInfo } from '@shared/types/image'

function makeProvider(overrides: Partial<ImageProviderInfo> = {}): ImageProviderInfo {
  return {
    id: 'img-1',
    name: '图像供应商',
    api: 'openai-images',
    baseUrl: 'https://img.example/v1',
    models: [{ id: 'existing-model' }],
    headers: { 'X-Custom': '1' },
    hasKey: true,
    ...overrides
  }
}

function setupWindowMock(overrides: Record<string, ReturnType<typeof vi.fn>> = {}) {
  const api = {
    providerList: vi.fn().mockResolvedValue({ providers: [makeProvider()], defaultImageModelId: null }),
    providerSave: vi.fn().mockResolvedValue({ success: true, id: 'img-1' }),
    providerDelete: vi.fn().mockResolvedValue({ success: true }),
    test: vi.fn(),
    discover: vi.fn().mockResolvedValue({ success: true, models: [{ id: 'new-model', name: '新模型' }] }),
    saveDefault: vi.fn().mockResolvedValue({ success: true }),
    authorGet: vi.fn().mockResolvedValue({ authorName: '' }),
    authorSave: vi.fn().mockResolvedValue({ success: true }),
    ...overrides
  }
  vi.stubGlobal('window', {
    inkmind: {
      image: api,
      log: { write: vi.fn().mockResolvedValue({ success: true }) }
    }
  })
  return api
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('image-settings store 模型发现', () => {
  it('discoverModels：成功写入发现状态与模型清单', async () => {
    const api = setupWindowMock()
    const store = useImageSettingsStore()
    const result = await store.discoverModels('img-1')
    expect(result).toEqual({ success: true, models: [{ id: 'new-model', name: '新模型' }] })
    expect(api.discover).toHaveBeenCalledWith({ providerId: 'img-1' })
    expect(store.discoverState).toBe('success')
    expect(store.discoveredProviderId).toBe('img-1')
    expect(store.discoveredModels).toEqual([{ id: 'new-model', name: '新模型' }])
    expect(store.discoverError).toBe('')
  })

  it('discoverModels：失败写 error 状态与真实原因，不打印 console.error', async () => {
    setupWindowMock({ discover: vi.fn().mockResolvedValue({ success: false, reason: '图像服务请求失败（HTTP 401）' }) })
    const store = useImageSettingsStore()
    await store.discoverModels('img-1')
    expect(store.discoverState).toBe('error')
    expect(store.discoverError).toBe('图像服务请求失败（HTTP 401）')
    expect(store.discoveredModels).toEqual([])
    expect(console.error).not.toHaveBeenCalled()
  })

  it('discoverModels：同供应商在途去重；cancelDiscover 使迟到响应失效', async () => {
    let release!: (value: unknown) => void
    const pending = new Promise(resolve => { release = resolve })
    const discover = vi.fn().mockReturnValue(pending)
    setupWindowMock({ discover })
    const store = useImageSettingsStore()
    const first = store.discoverModels('img-1')
    const second = store.discoverModels('img-1')
    expect(discover).toHaveBeenCalledTimes(1)
    store.cancelDiscover()
    expect(store.discoverState).toBe('idle')
    release({ success: true, models: [{ id: 'stale' }] })
    await Promise.all([first, second])
    // cancel 后迟到响应不得回填发现状态
    expect(store.discoverState).toBe('idle')
    expect(store.discoveredModels).toEqual([])
  })

  it('discoverModels：IPC 返回畸形载荷时 finally 派生的 promise 不产生未处理拒绝', async () => {
    // undefined 响应：IIFE 内 response.success 抛 TypeError，主 promise 拒绝；
    // finally 派生的 promise 同样拒绝，必须被接住（否则只进全局未处理拒绝日志）
    setupWindowMock({ discover: vi.fn().mockResolvedValue(undefined) })
    const store = useImageSettingsStore()
    await expect(store.discoverModels('img-1')).rejects.toThrow()
    // 让派生链的拒绝在事件循环里结算：未接住时 vitest 会以未处理拒绝判失败
    await new Promise(resolve => setTimeout(resolve, 0))
  })

  it('discoverProviderModels：草稿参数直接透传 IPC，IPC 抛错归一中文原因', async () => {
    const discover = vi.fn()
      .mockResolvedValueOnce({ success: true, models: [{ id: 'gpt-image-x' }] })
      .mockRejectedValueOnce(new Error('IPC 通道失效'))
    setupWindowMock({ discover })
    const store = useImageSettingsStore()
    await expect(store.discoverProviderModels({
      providerId: 'img-1', api: 'openai-images', baseUrl: 'https://draft.example/v1', apiKey: 'sk-draft', headers: { A: 'b' }
    })).resolves.toEqual({ success: true, models: [{ id: 'gpt-image-x' }] })
    expect(discover).toHaveBeenCalledWith({
      providerId: 'img-1', api: 'openai-images', baseUrl: 'https://draft.example/v1', apiKey: 'sk-draft', headers: { A: 'b' }
    })
    await expect(store.discoverProviderModels({ providerId: 'img-1' })).resolves.toEqual({ success: false, reason: 'IPC 通道失效' })
  })

  it('addDiscoveredModels：合并新模型单次保存，保留 headers 与原模型，跳过已存在条目', async () => {
    const providerSave = vi.fn().mockResolvedValue({ success: true, id: 'img-1' })
    setupWindowMock({ providerSave })
    const store = useImageSettingsStore()
    await store.loadProviders()
    const result = await store.addDiscoveredModels('img-1', [
      { id: 'existing-model' },
      { id: 'new-a', name: '模型 A' },
      { id: 'new-b', name: 'new-b' },
      { id: 'new-a', name: '重复' },
      { id: '   ' }
    ])
    expect(result).toMatchObject({ success: true, added: 2, skipped: 3 })
    expect(providerSave).toHaveBeenCalledWith({
      id: 'img-1',
      name: '图像供应商',
      api: 'openai-images',
      baseUrl: 'https://img.example/v1',
      models: [
        { id: 'existing-model' },
        { id: 'new-a', label: '模型 A' },
        { id: 'new-b' }
      ],
      headers: { 'X-Custom': '1' }
    })
  })

  it('addDiscoveredModels：供应商不存在/保存失败返回失败原因；全部已存在不触发保存', async () => {
    const providerSave = vi.fn()
    const providerList = vi.fn().mockResolvedValue({ providers: [makeProvider()], defaultImageModelId: null })
    setupWindowMock({ providerSave, providerList })
    const store = useImageSettingsStore()
    await store.loadProviders()
    await expect(store.addDiscoveredModels('ghost', [{ id: 'x' }])).resolves.toMatchObject({ success: false, reason: '供应商不存在', added: 0 })
    await expect(store.addDiscoveredModels('img-1', [{ id: 'existing-model' }])).resolves.toEqual({ success: true, added: 0, skipped: 1 })
    expect(providerSave).not.toHaveBeenCalled()
    providerSave.mockResolvedValue({ success: false, reason: '写盘失败' })
    await expect(store.addDiscoveredModels('img-1', [{ id: 'new' }])).resolves.toMatchObject({ success: false, reason: '写盘失败' })
  })
})
