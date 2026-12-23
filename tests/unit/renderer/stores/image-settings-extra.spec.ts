/**
 * image-settings store 覆盖率补充（第二组，勿与外部所有的 image-settings-cov.spec.ts 混同）：
 * - saveDefault 单飞守卫：saving 在途（供应商删除/保存未回）时直接拒绝并回 busy 文案，不触发 IPC
 * - saveAuthor 保存队列：任务异常（describeThrown 二次抛出）不毒化队列，authorSaving 复位、后续保存照常
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useImageSettingsStore } from '@/renderer/stores/image-settings'
import { C } from '@shared/app-config'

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
    providerSave: vi.fn().mockResolvedValue({ success: true }),
    providerDelete: vi.fn().mockResolvedValue({ success: true }),
    test: vi.fn().mockResolvedValue({ success: true }),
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

describe('image-settings store saveDefault 单飞守卫', () => {
  it('saving 在途（供应商删除未回）时直接拒绝：返回 busy 文案且不触发 IPC', async () => {
    const deferred = Promise.withResolvers<{ success: boolean }>()
    const api = setupWindowMock({ providerDelete: vi.fn().mockReturnValue(deferred.promise) })
    const store = useImageSettingsStore()

    const deleting = store.deleteProvider('provider-1')
    expect(store.saving).toBe(true)

    const result = await store.saveDefault('provider-1:model-a')

    expect(result).toEqual({ success: false, reason: C().settings.ui.saveBusy })
    expect(api.saveDefault).not.toHaveBeenCalled()

    deferred.resolve({ success: true })
    await deleting
    expect(store.saving).toBe(false)
  })
})

describe('image-settings store 作者名保存队列', () => {
  it('任务异常（describeThrown 二次抛出）不毒化队列：authorSaving 复位，后续保存照常成功', async () => {
    // 带抛错 message getter 的畸形载荷：describeThrown 的兜底 try 之前读取 message 会二次抛出，
    // 队列任务的 catch(() => false) 兜底必须把队列复位为可用
    const poisoned = { get message(): string { throw new Error('恶意载荷') } }
    const api = setupWindowMock()
    api.authorSave.mockRejectedValueOnce(poisoned).mockResolvedValue({ success: true })
    const store = useImageSettingsStore()

    await expect(store.saveAuthor('作者甲')).rejects.toThrow('恶意载荷')
    expect(store.authorSaving).toBe(false)

    expect(await store.saveAuthor('  作者乙  ')).toBe(true)
    expect(store.authorName).toBe('作者乙')
    expect(api.authorSave).toHaveBeenLastCalledWith({ authorName: '作者乙' })
  })

  it('连续入队两笔保存：authorSaving 保持到最后一笔结算', async () => {
    const api = setupWindowMock()
    let releaseFirst!: (value: unknown) => void
    api.authorSave
      .mockReturnValueOnce(new Promise(resolve => { releaseFirst = resolve }))
      .mockResolvedValueOnce({ success: true })
    const store = useImageSettingsStore()

    const first = store.saveAuthor('甲')
    const second = store.saveAuthor('乙')
    // 两笔都已入队：保存中直到队列清空
    expect(store.authorSaving).toBe(true)

    releaseFirst({ success: true })
    await first
    // 第一笔结算时第二笔仍在途：不得提前熄灭保存中（单布尔实现会在此短暂为 false）
    expect(store.authorSaving).toBe(true)

    await second
    expect(store.authorSaving).toBe(false)
  })
})
