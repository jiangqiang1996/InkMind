/**
 * workspace store 覆盖率补充（第二组，勿与外部所有的 workspace-cov.spec.ts 混同）：
 * - loadNovels / loadWorkspacePath 版本守卫：过期成功响应与过期失败响应一律作废（迟到结果不覆盖新状态）
 * - updateNovelMeta：补丁透传 + 成功后刷新列表与 toast、失败归一 toast 并返回 false（调用方据此收起编辑态）
 */
const discreteMocks = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('@/renderer/composables/discrete', () => ({
  discreteMessage: { success: discreteMocks.success, error: discreteMocks.error, warning: vi.fn(), info: vi.fn() },
  discreteWarnThrottled: vi.fn(),
}))

import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useWorkspaceStore } from '@/renderer/stores/workspace'
import type { NovelItem } from '@shared/types'

function makeNovel(overrides: Partial<NovelItem> = {}): NovelItem {
  return {
    id: 'novel-1',
    name: '长夜行',
    path: '/workspace/novels/长夜行',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    completedChapters: 0,
    totalChapters: 0,
    ...overrides,
  }
}

interface WorkspaceApiMock {
  listNovels: Mock
  updateNovelMeta: Mock
  getPath: Mock
  /** 导出进度推送（主进程节流事件）：store 工厂装载期即订阅 */
  onNovelExportProgress: Mock
}

function setupWorkspaceMock(overrides: Partial<WorkspaceApiMock> = {}): WorkspaceApiMock {
  const api: WorkspaceApiMock = {
    listNovels: vi.fn().mockResolvedValue({ novels: [] }),
    updateNovelMeta: vi.fn().mockResolvedValue({}),
    getPath: vi.fn().mockResolvedValue({ path: '/workspace' }),
    onNovelExportProgress: vi.fn(() => () => {}),
    ...overrides,
  }
  vi.stubGlobal('window', { inkmind: { workspace: api } })
  return api
}

beforeEach(() => {
  vi.clearAllMocks()
  setActivePinia(createPinia())
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('workspace store 版本守卫（过期响应作废）', () => {
  it('loadNovels：后发请求先返回时，先发的迟到成功响应不覆盖新列表', async () => {
    const first = Promise.withResolvers<{ novels: NovelItem[] }>()
    const api = setupWorkspaceMock()
    api.listNovels
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValue({ novels: [makeNovel({ id: 'fresh', name: '新列表' })] })
    const store = useWorkspaceStore()

    const stale = store.loadNovels()
    await store.loadNovels()
    expect(store.novels.map(n => n.id)).toEqual(['fresh'])

    first.resolve({ novels: [makeNovel({ id: 'stale', name: '过期列表' })] })
    await stale

    expect(store.novels.map(n => n.id)).toEqual(['fresh'])
    expect(store.listStatus).toBe('loaded')
  })

  it('loadNovels：迟到的失败响应不写共享错误槽（已加载列表不被误报为错误态）', async () => {
    const first = Promise.withResolvers<{ novels: NovelItem[] }>()
    const api = setupWorkspaceMock()
    api.listNovels
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValue({ novels: [makeNovel({ id: 'fresh' })] })
    const store = useWorkspaceStore()

    const stale = store.loadNovels()
    await store.loadNovels()

    first.reject(new Error('迟到的失败'))
    await stale

    expect(store.listError).toBe('')
    expect(store.listStatus).toBe('loaded')
  })

  it('loadNovels：silent 后台刷新失败保留已加载列表与就绪态（不打回骨架/错误页）', async () => {
    const api = setupWorkspaceMock({
      listNovels: vi.fn().mockResolvedValue({ novels: [makeNovel({ id: 'kept' })] }),
    })
    const store = useWorkspaceStore()
    await store.loadNovels()
    api.listNovels.mockRejectedValueOnce(new Error('瞬时读取失败'))

    await store.loadNovels({ silent: true })

    expect(store.novels.map(n => n.id)).toEqual(['kept'])
    expect(store.listStatus).toBe('loaded')
    expect(store.listError).toBe('')
  })

  it('loadNovels：非 silent 刷新失败仍进入错误态（显式重试必须可见）', async () => {
    setupWorkspaceMock({
      listNovels: vi.fn().mockRejectedValue(new Error('读取失败')),
    })
    const store = useWorkspaceStore()
    await store.loadNovels()
    expect(store.listStatus).toBe('error')
    expect(store.listError).toBe('读取失败')
  })

  it('loadWorkspacePath：silent 后台刷新失败保留已就绪路径', async () => {
    const api = setupWorkspaceMock()
    const store = useWorkspaceStore()
    await store.loadWorkspacePath()
    expect(store.pathStatus).toBe('ready')
    api.getPath.mockRejectedValueOnce(new Error('瞬时失败'))

    await store.loadWorkspacePath({ silent: true })

    expect(store.pathStatus).toBe('ready')
    expect(store.pathError).toBe('')
  })

  it('loadWorkspacePath：迟到的成功响应不覆盖已落定路径', async () => {
    const first = Promise.withResolvers<{ path: string | null }>()
    const api = setupWorkspaceMock()
    api.getPath
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValue({ path: '/workspace/fresh' })
    const store = useWorkspaceStore()

    const stale = store.loadWorkspacePath()
    await store.loadWorkspacePath()
    expect(store.workspacePath).toBe('/workspace/fresh')

    first.resolve({ path: '/workspace/stale' })
    await stale

    expect(store.workspacePath).toBe('/workspace/fresh')
    expect(store.pathStatus).toBe('ready')
  })

  it('loadWorkspacePath：迟到的失败响应不把已就绪路径打回错误态', async () => {
    const first = Promise.withResolvers<{ path: string | null }>()
    const api = setupWorkspaceMock()
    api.getPath
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValue({ path: '/workspace/fresh' })
    const store = useWorkspaceStore()

    const stale = store.loadWorkspacePath()
    await store.loadWorkspacePath()

    first.reject(new Error('读取失败'))
    await stale

    expect(store.pathStatus).toBe('ready')
    expect(store.pathError).toBe('')
  })
})

describe('workspace store updateNovelMeta（书籍信息更新）', () => {
  it('成功：补丁透传 + 刷新列表 + 成功 toast，返回 true', async () => {
    const api = setupWorkspaceMock({
      listNovels: vi.fn().mockResolvedValue({ novels: [makeNovel({ name: '新书名' })] }),
    })
    const store = useWorkspaceStore()

    const ok = await store.updateNovelMeta('novel-1', { name: '新书名', author: '作者甲' })

    expect(ok).toBe(true)
    expect(api.updateNovelMeta).toHaveBeenCalledWith({ novelId: 'novel-1', name: '新书名', author: '作者甲' })
    expect(api.listNovels).toHaveBeenCalledTimes(1)
    expect(store.novels.map(n => n.name)).toEqual(['新书名'])
    expect(discreteMocks.success).toHaveBeenCalledWith('书籍信息已更新')
  })

  it('失败：toast 反馈且返回 false（调用方据此收起编辑态），不刷新列表', async () => {
    const api = setupWorkspaceMock()
    api.updateNovelMeta.mockRejectedValue(new Error('书名含非法字符'))
    const store = useWorkspaceStore()

    expect(await store.updateNovelMeta('novel-1', { name: 'a/b' })).toBe(false)

    expect(discreteMocks.error).toHaveBeenCalledWith('书名含非法字符')
    expect(api.listNovels).not.toHaveBeenCalled()
  })

  it('失败抛出物无可读细节（空串）：回落语境兜底文案', async () => {
    const api = setupWorkspaceMock()
    api.updateNovelMeta.mockRejectedValue('')
    const store = useWorkspaceStore()

    expect(await store.updateNovelMeta('novel-1', {})).toBe(false)
    expect(discreteMocks.error).toHaveBeenCalledWith('更新书籍信息失败')
  })
})
