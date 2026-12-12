// image-settings store 单测：加载/保存/错误态（window.inkmind.image 桩，
// 口径对齐 settings.spec.ts 的 stubGlobal + afterEach unstubAllGlobals 模式）。
// 只断言行为级契约：状态迁移、成功路径重载、失败归一 { success:false, reason }。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useImageSettingsStore } from '@/renderer/stores/image-settings'
import type { ImageProviderInfo } from '@shared/types/image'

function makeProvider(overrides: Partial<ImageProviderInfo> = {}): ImageProviderInfo {
  return {
    id: 'img-prov-1',
    name: '图像供应商',
    api: 'openai-images',
    baseUrl: 'https://api.example.com/v1',
    models: [{ id: 'dall-e-3' }],
    hasKey: true,
    ...overrides
  }
}

interface MockImageApi {
  providerList: ReturnType<typeof vi.fn>
  providerSave: ReturnType<typeof vi.fn>
  providerDelete: ReturnType<typeof vi.fn>
  test: ReturnType<typeof vi.fn>
  saveDefault: ReturnType<typeof vi.fn>
  authorGet: ReturnType<typeof vi.fn>
  authorSave: ReturnType<typeof vi.fn>
}

function setupWindowMock(overrides: Partial<MockImageApi> = {}) {
  const api: MockImageApi = {
    providerList: vi.fn(),
    providerSave: vi.fn(),
    providerDelete: vi.fn(),
    test: vi.fn(),
    saveDefault: vi.fn(),
    authorGet: vi.fn(),
    authorSave: vi.fn(),
    ...overrides
  }
  vi.stubGlobal('window', { inkmind: { image: api } })
  return api
}

beforeEach(() => {
  setActivePinia(createPinia())
  // 失败路径的 console.error 留痕在断言中属噪声：统一静音（不断言其调用）
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('image-settings store', () => {
  describe('loadProviders', () => {
    it('成功加载写入供应商与默认模型并置 loaded', async () => {
      setupWindowMock({
        providerList: vi.fn().mockResolvedValue({
          providers: [makeProvider()],
          defaultImageModelId: 'img-prov-1:dall-e-3'
        })
      })
      const store = useImageSettingsStore()
      await store.loadProviders()

      expect(store.providers).toHaveLength(1)
      expect(store.providers[0].id).toBe('img-prov-1')
      expect(store.defaultImageModelId).toBe('img-prov-1:dall-e-3')
      expect(store.listState).toBe('loaded')
      expect(store.listError).toBe('')
    })

    it('空清单置 empty 态', async () => {
      setupWindowMock({
        providerList: vi.fn().mockResolvedValue({ providers: [], defaultImageModelId: null })
      })
      const store = useImageSettingsStore()
      await store.loadProviders()

      expect(store.listState).toBe('empty')
      expect(store.defaultImageModelId).toBeNull()
    })

    it('IPC 抛错写入专属错误槽并置 error 态', async () => {
      setupWindowMock({ providerList: vi.fn().mockRejectedValue(new Error('工作空间未初始化')) })
      const store = useImageSettingsStore()
      await store.loadProviders()

      expect(store.listState).toBe('error')
      expect(store.listError).toBe('工作空间未初始化')
    })
  })

  describe('saveProvider', () => {
    it('保存成功后重载清单', async () => {
      const providerList = vi.fn().mockResolvedValue({ providers: [], defaultImageModelId: null })
      const providerSave = vi.fn().mockResolvedValue({ success: true, id: 'img-prov-2' })
      setupWindowMock({ providerList, providerSave })
      const store = useImageSettingsStore()

      const response = await store.saveProvider({
        name: '新供应商', api: 'openai-images', baseUrl: 'https://a.example/v1', models: []
      })

      expect(response).toEqual({ success: true, id: 'img-prov-2' })
      // 挂载外首次调用即保存：成功路径必须触发重载（1 次 loadProviders）
      expect(providerList).toHaveBeenCalledTimes(1)
    })

    it('handler 返回 success:false 时原样透出且不重载', async () => {
      const providerList = vi.fn().mockResolvedValue({ providers: [], defaultImageModelId: null })
      const providerSave = vi.fn().mockResolvedValue({ success: false, reason: 'Base URL 无效' })
      setupWindowMock({ providerList, providerSave })
      const store = useImageSettingsStore()

      const response = await store.saveProvider({ name: 'x', api: 'openai-images', models: [] })

      expect(response).toEqual({ success: false, reason: 'Base URL 无效' })
      expect(providerList).not.toHaveBeenCalled()
    })

    it('IPC 抛错归一为失败返回（describeThrown 中文文案）', async () => {
      setupWindowMock({ providerSave: vi.fn().mockRejectedValue(new Error('写盘失败')) })
      const store = useImageSettingsStore()

      const response = await store.saveProvider({ name: 'x', api: 'openai-images', models: [] })

      expect(response).toEqual({ success: false, reason: '写盘失败' })
      expect(store.saving).toBe(false)
    })

    it('saving 在途时第二次保存被并发守卫拒绝', async () => {
      let release!: (value: unknown) => void
      const pending = new Promise(resolve => { release = resolve })
      const providerSave = vi.fn().mockReturnValue(pending)
      setupWindowMock({ providerSave })
      const store = useImageSettingsStore()

      const first = store.saveProvider({ name: 'a', api: 'openai-images', models: [] })
      const second = await store.saveProvider({ name: 'b', api: 'openai-images', models: [] })

      expect(second.success).toBe(false)
      expect(providerSave).toHaveBeenCalledTimes(1)
      release({ success: true, id: 'x' })
      await first
    })
  })

  describe('deleteProvider', () => {
    it('删除成功后重载清单', async () => {
      const providerList = vi.fn().mockResolvedValue({ providers: [], defaultImageModelId: null })
      setupWindowMock({
        providerList,
        providerDelete: vi.fn().mockResolvedValue({ success: true })
      })
      const store = useImageSettingsStore()

      const result = await store.deleteProvider('img-prov-1')

      expect(result).toEqual({ success: true })
      expect(providerList).toHaveBeenCalledTimes(1)
    })

    it('IPC 抛错归一为失败返回', async () => {
      setupWindowMock({ providerDelete: vi.fn().mockRejectedValue(new Error('供应商不存在')) })
      const store = useImageSettingsStore()

      const result = await store.deleteProvider('nope')

      expect(result).toEqual({ success: false, reason: '供应商不存在' })
    })
  })

  describe('testProvider', () => {
    it('成功返回发现模型清单', async () => {
      setupWindowMock({
        test: vi.fn().mockResolvedValue({ success: true, models: [{ id: 'gpt-image-1', name: 'GPT Image' }] })
      })
      const store = useImageSettingsStore()

      const result = await store.testProvider('img-prov-1')

      expect(result.success).toBe(true)
      if (result.success) expect(result.models).toHaveLength(1)
    })

    it('IPC 抛错归一为 { success:false, reason }', async () => {
      setupWindowMock({ test: vi.fn().mockRejectedValue(new Error('连接超时')) })
      const store = useImageSettingsStore()

      const result = await store.testProvider('img-prov-1')

      expect(result).toEqual({ success: false, reason: '连接超时' })
    })
  })

  describe('saveDefault', () => {
    it('设置成功后重载同步 defaultImageModelId', async () => {
      const providerList = vi.fn().mockResolvedValue({
        providers: [makeProvider()],
        defaultImageModelId: 'img-prov-1:dall-e-3'
      })
      setupWindowMock({ providerList, saveDefault: vi.fn().mockResolvedValue({ success: true }) })
      const store = useImageSettingsStore()

      const result = await store.saveDefault('img-prov-1:dall-e-3')

      expect(result).toEqual({ success: true })
      expect(store.defaultImageModelId).toBe('img-prov-1:dall-e-3')
    })

    it('传 null 清除默认（载荷透传 modelId:null）', async () => {
      const saveDefault = vi.fn().mockResolvedValue({ success: true })
      setupWindowMock({
        saveDefault,
        providerList: vi.fn().mockResolvedValue({ providers: [], defaultImageModelId: null })
      })
      const store = useImageSettingsStore()

      await store.saveDefault(null)

      expect(saveDefault).toHaveBeenCalledWith({ modelId: null })
    })
  })

  describe('作者名', () => {
    it('loadAuthor 成功写入 authorName 并置 loaded', async () => {
      setupWindowMock({ authorGet: vi.fn().mockResolvedValue({ authorName: '墨客' }) })
      const store = useImageSettingsStore()
      await store.loadAuthor()

      expect(store.authorName).toBe('墨客')
      expect(store.authorState).toBe('loaded')
    })

    it('loadAuthor 失败写入专属错误槽', async () => {
      setupWindowMock({ authorGet: vi.fn().mockRejectedValue(new Error('配置读取失败')) })
      const store = useImageSettingsStore()
      await store.loadAuthor()

      expect(store.authorState).toBe('error')
      expect(store.authorError).toBe('配置读取失败')
    })

    it('saveAuthor 提交 trim 值，成功后回写对齐', async () => {
      const authorSave = vi.fn().mockResolvedValue({ success: true })
      setupWindowMock({ authorSave })
      const store = useImageSettingsStore()

      const ok = await store.saveAuthor('  墨客  ')

      expect(ok).toBe(true)
      expect(authorSave).toHaveBeenCalledWith({ authorName: '墨客' })
      expect(store.authorName).toBe('墨客')
      expect(store.authorSaving).toBe(false)
    })

    it('saveAuthor 空串=清除语义原样提交', async () => {
      const authorSave = vi.fn().mockResolvedValue({ success: true })
      setupWindowMock({ authorSave })
      const store = useImageSettingsStore()

      const ok = await store.saveAuthor('')

      expect(ok).toBe(true)
      expect(authorSave).toHaveBeenCalledWith({ authorName: '' })
      expect(store.authorName).toBe('')
    })

    it('saveAuthor IPC 抛错返回 false 并写错误槽', async () => {
      setupWindowMock({ authorSave: vi.fn().mockRejectedValue(new Error('保存失败：磁盘只读')) })
      const store = useImageSettingsStore()

      const ok = await store.saveAuthor('墨客')

      expect(ok).toBe(false)
      expect(store.authorError).toBe('保存失败：磁盘只读')
      expect(store.authorSaving).toBe(false)
    })
  })
})
