/**
 * image-settings store 覆盖率补充（不改动既有 image-settings.spec.ts）：
 * - loadProviders / loadAuthor 版本守卫：过期成功响应丢弃、过期失败不写错误槽
 * - providerList / authorGet 缺失字段兜底（?? 空清单 / 空作者名）
 * - deleteProvider：saving 并发守卫、handler 返回 success:false 归一
 * - saveDefault：success:false 归一、IPC 抛错归一
 * - saveAuthor：主进程响应即成功（契约恒 success:true），IPC 拒绝写专属错误槽并返回 false
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { C } from '@shared/app-config'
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
    ...overrides,
  }
}

interface MockImageApi {
  providerList: Mock
  providerSave: Mock
  providerDelete: Mock
  test: Mock
  saveDefault: Mock
  authorGet: Mock
  authorSave: Mock
}

function setupWindowMock(overrides: Partial<MockImageApi> = {}): MockImageApi {
  const api: MockImageApi = {
    providerList: vi.fn().mockResolvedValue({ providers: [], defaultImageModelId: null }),
    providerSave: vi.fn().mockResolvedValue({ success: true, id: 'img-prov-1' }),
    providerDelete: vi.fn().mockResolvedValue({ success: true }),
    test: vi.fn().mockResolvedValue({ success: true, models: [] }),
    saveDefault: vi.fn().mockResolvedValue({ success: true }),
    authorGet: vi.fn().mockResolvedValue({ authorName: '' }),
    authorSave: vi.fn().mockResolvedValue({ success: true }),
    ...overrides,
  }
  vi.stubGlobal('window', { inkmind: { image: api } })
  return api
}

beforeEach(() => {
  setActivePinia(createPinia())
  // 失败路径的 console.error 留痕属噪声：统一静音（不断言其调用）
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('image-settings store — 覆盖率补充', () => {
  describe('loadProviders 版本守卫与形态兜底', () => {
    it('并发重载时过期成功响应被丢弃，仅最新响应落地', async () => {
      const stale = Promise.withResolvers<unknown>()
      const api = setupWindowMock({
        providerList: vi.fn()
          .mockReturnValueOnce(stale.promise)
          .mockResolvedValueOnce({ providers: [makeProvider({ id: 'img-prov-2' })], defaultImageModelId: 'img-prov-2:m' }),
      })
      const store = useImageSettingsStore()

      const first = store.loadProviders()
      const second = store.loadProviders()
      await second
      expect(store.providers.map(p => p.id)).toEqual(['img-prov-2'])
      expect(store.listState).toBe('loaded')

      // 过期响应携带空清单晚到：不得回写覆盖最新状态
      stale.resolve({ providers: [], defaultImageModelId: null })
      await first
      expect(api.providerList).toHaveBeenCalledTimes(2)
      expect(store.providers.map(p => p.id)).toEqual(['img-prov-2'])
      expect(store.defaultImageModelId).toBe('img-prov-2:m')
      expect(store.listState).toBe('loaded')
    })

    it('并发重载时过期失败不写错误槽、不改列表状态', async () => {
      const stale = Promise.withResolvers<unknown>()
      setupWindowMock({
        providerList: vi.fn()
          .mockReturnValueOnce(stale.promise)
          .mockResolvedValueOnce({ providers: [makeProvider()], defaultImageModelId: null }),
      })
      const store = useImageSettingsStore()

      const first = store.loadProviders()
      const second = store.loadProviders()
      await second
      expect(store.listState).toBe('loaded')

      stale.reject(new Error('过期请求失败'))
      await first
      expect(store.listState).toBe('loaded')
      expect(store.listError).toBe('')
    })

    it('响应缺 providers / defaultImageModelId 字段时兜底为空清单与 null', async () => {
      setupWindowMock({ providerList: vi.fn().mockResolvedValue({}) })
      const store = useImageSettingsStore()

      await store.loadProviders()

      expect(store.providers).toEqual([])
      expect(store.defaultImageModelId).toBeNull()
      expect(store.listState).toBe('empty')
    })
  })

  describe('deleteProvider', () => {
    it('saving 在途时被并发守卫拒绝，不发删除 IPC', async () => {
      const gate = Promise.withResolvers<unknown>()
      const api = setupWindowMock({ providerSave: vi.fn().mockReturnValue(gate.promise) })
      const store = useImageSettingsStore()

      const saving = store.saveProvider({ name: 'x', api: 'openai-images', models: [] })
      await vi.waitFor(() => expect(store.saving).toBe(true))

      const result = await store.deleteProvider('img-prov-1')
      expect(result).toEqual({ success: false, reason: '其他保存操作进行中，请稍后重试' })
      expect(api.providerDelete).not.toHaveBeenCalled()

      gate.resolve({ success: false, reason: '终止' })
      await saving
      expect(store.saving).toBe(false)
    })

    it('handler 返回 success:false 时归一为 removeModelFailed 固定文案且不重载清单', async () => {
      const api = setupWindowMock({ providerDelete: vi.fn().mockResolvedValue({ success: false }) })
      const store = useImageSettingsStore()

      const result = await store.deleteProvider('img-prov-1')

      expect(api.providerDelete).toHaveBeenCalledWith({ id: 'img-prov-1' })
      // handler 未带 reason 时回退 settings.ui.removeModelFailed（真源读取，不硬编码文案）
      expect(result).toEqual({ success: false, reason: C().settings.ui.removeModelFailed })
      expect(api.providerList).not.toHaveBeenCalled()
      expect(store.saving).toBe(false)
    })

    it('handler 带回 reason 时原样透出（面板展示服务端归因）', async () => {
      const api = setupWindowMock({ providerDelete: vi.fn().mockResolvedValue({ success: false, reason: '存在未清模型' }) })
      const store = useImageSettingsStore()

      const result = await store.deleteProvider('img-prov-1')

      expect(result).toEqual({ success: false, reason: '存在未清模型' })
      expect(api.providerList).not.toHaveBeenCalled()
    })
  })

  describe('saveDefault 失败归一', () => {
    it('handler 返回 success:false 时归一为 defaultModelSaveFailed 固定文案且不重载清单', async () => {
      const api = setupWindowMock({ saveDefault: vi.fn().mockResolvedValue({ success: false }) })
      const store = useImageSettingsStore()

      const result = await store.saveDefault('img-prov-1:dall-e-3')

      expect(result).toEqual({ success: false, reason: C().settings.ui.defaultModelSaveFailed })
      expect(api.providerList).not.toHaveBeenCalled()
    })

    it('IPC 抛错时经 describeThrown 归一为失败返回', async () => {
      setupWindowMock({ saveDefault: vi.fn().mockRejectedValue(new Error('写配置失败')) })
      const store = useImageSettingsStore()

      const result = await store.saveDefault(null)

      expect(result).toEqual({ success: false, reason: '写配置失败' })
    })
  })

  describe('loadAuthor 版本守卫与形态兜底', () => {
    it('并发加载时过期成功响应被丢弃，仅最新响应落地', async () => {
      const stale = Promise.withResolvers<unknown>()
      const api = setupWindowMock({
        authorGet: vi.fn()
          .mockReturnValueOnce(stale.promise)
          .mockResolvedValueOnce({ authorName: '新作者' }),
      })
      const store = useImageSettingsStore()

      const first = store.loadAuthor()
      const second = store.loadAuthor()
      await second
      expect(store.authorName).toBe('新作者')
      expect(store.authorState).toBe('loaded')

      stale.resolve({ authorName: '过期作者' })
      await first
      expect(api.authorGet).toHaveBeenCalledTimes(2)
      expect(store.authorName).toBe('新作者')
      expect(store.authorState).toBe('loaded')
    })

    it('并发加载时过期失败不写错误槽、不改状态', async () => {
      const stale = Promise.withResolvers<unknown>()
      setupWindowMock({
        authorGet: vi.fn()
          .mockReturnValueOnce(stale.promise)
          .mockResolvedValueOnce({ authorName: '墨客' }),
      })
      const store = useImageSettingsStore()

      const first = store.loadAuthor()
      const second = store.loadAuthor()
      await second

      stale.reject(new Error('过期请求失败'))
      await first
      expect(store.authorState).toBe('loaded')
      expect(store.authorError).toBe('')
      expect(store.authorName).toBe('墨客')
    })

    it('响应缺 authorName 字段时兜底为空串', async () => {
      setupWindowMock({ authorGet: vi.fn().mockResolvedValue({}) })
      const store = useImageSettingsStore()

      await store.loadAuthor()

      expect(store.authorName).toBe('')
      expect(store.authorState).toBe('loaded')
      expect(store.authorError).toBe('')
    })
  })

  describe('saveAuthor 失败归一', () => {
    it('主进程响应即视为成功（契约恒 success:true，失败只走 IPC rejection 的 catch 路径）', async () => {
      const api = setupWindowMock()
      const store = useImageSettingsStore()

      const ok = await store.saveAuthor('墨客')

      expect(api.authorSave).toHaveBeenCalledWith({ authorName: '墨客' })
      expect(ok).toBe(true)
      expect(store.authorError).toBe('')
      expect(store.authorState).toBe('loaded')
      expect(store.authorName).toBe('墨客')
      expect(store.authorSaving).toBe(false)
    })

    it('IPC 拒绝时写专属错误槽并返回 false，不回写 authorName', async () => {
      setupWindowMock({ authorSave: vi.fn().mockRejectedValue(new Error('作者名无效')) })
      const store = useImageSettingsStore()

      const ok = await store.saveAuthor('墨客')

      expect(ok).toBe(false)
      expect(store.authorError).toBe('作者名无效')
      // 保存失败不得把加载态打成 error（否则输入框被只读错误态替换，用户无法改后重存）
      expect(store.authorState).toBe('loaded')
      expect(store.authorName).toBe('')
      expect(store.authorSaving).toBe(false)
    })

    it('clearAuthorSaveError 只清保存错误：加载错误态保持原样', async () => {
      setupWindowMock({ authorGet: vi.fn().mockRejectedValue(new Error('配置读取失败')) })
      const store = useImageSettingsStore()
      await store.loadAuthor()
      expect(store.authorState).toBe('error')
      expect(store.authorError).toBe('配置读取失败')

      store.clearAuthorSaveError()
      expect(store.authorError).toBe('配置读取失败')

      // 保存失败后（状态回到 loaded）再清：错误槽清空
      setupWindowMock({ authorSave: vi.fn().mockRejectedValue(new Error('保存失败')) })
      expect(await store.saveAuthor('墨客')).toBe(false)
      expect(store.authorError).toBe('保存失败')
      store.clearAuthorSaveError()
      expect(store.authorError).toBe('')
    })
  })

  describe('降级留痕（日志桥）', () => {
    /** 带日志桥的窗口桩：image API 全部成功，留痕通道单独可控 */
    function setupWithLog(logWrite: Mock): MockImageApi {
      const api = setupWindowMock()
      vi.stubGlobal('window', { inkmind: { image: api, log: { write: logWrite } } })
      return api
    }

    it('供应商加载失败：写文件日志留痕；日志桥自身拒绝时不产生未处理 rejection', async () => {
      const logWrite = vi.fn().mockRejectedValue(new Error('日志落盘失败'))
      const api = setupWithLog(logWrite as unknown as Mock)
      api.providerList.mockRejectedValue(new Error('图像服务不可达'))
      const store = useImageSettingsStore()

      await store.loadProviders()

      expect(store.listState).toBe('error')
      expect(store.listError).toBe('图像服务不可达')
      // 留痕调用已发生（控制台不落盘时也能凭日志文件定位面板故障）
      expect(logWrite).toHaveBeenCalledWith('warn', '图像供应商加载失败: 图像服务不可达', 'image-settings')
      await Promise.resolve()
    })

    it('默认作者名加载失败：写文件日志留痕并置 error 态', async () => {
      const logWrite = vi.fn().mockRejectedValue(new Error('日志落盘失败'))
      const api = setupWithLog(logWrite as unknown as Mock)
      api.authorGet.mockRejectedValue(new Error('作者名读取异常'))
      const store = useImageSettingsStore()

      await store.loadAuthor()

      expect(store.authorState).toBe('error')
      expect(store.authorError).toBe('作者名读取异常')
      expect(logWrite).toHaveBeenCalledWith('warn', '默认作者名加载失败: 作者名读取异常', 'image-settings')
      await Promise.resolve()
    })
  })
})
