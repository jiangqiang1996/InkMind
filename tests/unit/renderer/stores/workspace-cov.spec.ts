/**
 * workspace store 覆盖率补充（不改动既有 tests/unit/stores/workspace.spec.ts）：
 * - loadNovels 非数组/缺失形态兜底（IPC 结构损坏按空列表处理）
 * - openNovel 重入守卫（窗口创建 IPC 在途期间重复点击被忽略）
 * - exportNovel 成功 / 取消 / 失败（含 fallback 文案）/ 重入守卫
 * - 工厂首次执行时订阅导出进度，按 novelId 合并并覆盖进度条目
 * - importNovel 成功（含同名重命名提示）/ 取消 / 失败 / 重入守卫
 */
vi.mock('@/renderer/composables/discrete', () => ({
  discreteMessage: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() },
  discreteWarnThrottled: vi.fn(),
}))

import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useWorkspaceStore } from '@/renderer/stores/workspace'
import { discreteMessage } from '@/renderer/composables/discrete'
import type { NovelItem } from '@shared/types'

/** 构造导入结果用 NovelItem */
function makeNovel(overrides: Partial<NovelItem> = {}): NovelItem {
  return {
    id: 'novel-1',
    name: '导入小说',
    path: '/workspace/novels/导入小说',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastOpenedAt: null,
    chapterCount: 0,
    ...overrides,
  }
}

/** workspace IPC mock 方法集（对应 preload workspace 命名空间中本 store 消费的子集） */
interface WorkspaceApiMock {
  listNovels: Mock
  createNovel: Mock
  ensureNovelTrack: Mock
  ensureScreenplayTrack: Mock
  deleteNovels: Mock
  openNovel: Mock
  getPath: Mock
  exportNovel: Mock
  /** 导出进度推送（主进程节流事件）：store 工厂装载期即订阅 */
  onNovelExportProgress: Mock
  importNovel: Mock
}

function setupWorkspaceMock(overrides: Partial<WorkspaceApiMock> = {}): WorkspaceApiMock {
  const api: WorkspaceApiMock = {
    listNovels: vi.fn().mockResolvedValue({ novels: [] }),
    createNovel: vi.fn().mockResolvedValue({}),
    ensureNovelTrack: vi.fn().mockResolvedValue({ created: ['正文'] }),
    ensureScreenplayTrack: vi.fn().mockResolvedValue({ created: ['设计/剧本设定/00-剧本设定.md'] }),
    deleteNovels: vi.fn().mockResolvedValue({ deleted: [], failed: [] }),
    openNovel: vi.fn().mockResolvedValue({}),
    getPath: vi.fn().mockResolvedValue({ path: null }),
    exportNovel: vi.fn(),
    onNovelExportProgress: vi.fn(() => () => {}),
    importNovel: vi.fn(),
    ...overrides,
  }
  vi.stubGlobal('window', { inkmind: { workspace: api } })
  return api
}

describe('workspace store — 覆盖率补充', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  describe('loadNovels 形态兜底', () => {
    it('响应为 undefined 时按空列表处理（可选链兜底）', async () => {
      const api = setupWorkspaceMock({ listNovels: vi.fn().mockResolvedValue(undefined) })
      const store = useWorkspaceStore()

      await store.loadNovels()

      expect(api.listNovels).toHaveBeenCalledTimes(1)
      expect(store.novels).toEqual([])
      expect(store.listStatus).toBe('empty')
    })

    it('novels 字段非数组（结构损坏）时按空列表处理', async () => {
      setupWorkspaceMock({ listNovels: vi.fn().mockResolvedValue({ novels: '损坏形态' }) })
      const store = useWorkspaceStore()

      await store.loadNovels()

      expect(store.novels).toEqual([])
      expect(store.listStatus).toBe('empty')
      expect(store.listError).toBe('')
    })
  })

  describe('openNovel 重入守卫', () => {
    it('同一本在途期间重复点击被忽略，仅发出一次 openNovel 调用', async () => {
      const gate = Promise.withResolvers<unknown>()
      const api = setupWorkspaceMock({ openNovel: vi.fn().mockReturnValue(gate.promise) })
      const store = useWorkspaceStore()

      const first = store.openNovel('n1')
      await vi.waitFor(() => expect(store.openingNovelIds.has('n1')).toBe(true))

      await store.openNovel('n1')
      expect(api.openNovel).toHaveBeenCalledTimes(1)
      expect(store.openingNovelIds.has('n1')).toBe(true)

      gate.resolve({})
      await first
      expect(store.openingNovelIds.has('n1')).toBe(false)
    })

    it('不同书的开窗互不阻塞；先完成的一本只释放自己，不误清仍在途的标记', async () => {
      const gates = {
        n1: Promise.withResolvers<unknown>(),
        n2: Promise.withResolvers<unknown>(),
      }
      const api = setupWorkspaceMock({
        openNovel: vi.fn((args: { novelId: string }) => gates[args.novelId as 'n1' | 'n2'].promise),
      })
      const store = useWorkspaceStore()

      const first = store.openNovel('n1')
      await vi.waitFor(() => expect(store.openingNovelIds.has('n1')).toBe(true))
      const second = store.openNovel('n2')

      expect(api.openNovel).toHaveBeenCalledTimes(2)
      expect(store.openingNovelIds.has('n1')).toBe(true)
      expect(store.openingNovelIds.has('n2')).toBe(true)
      // 两本都在途时重复点 n1 仍被集合守卫拦住（旧单标量会被 n2 覆盖而放行第二次）
      await store.openNovel('n1')
      expect(api.openNovel).toHaveBeenCalledTimes(2)

      gates.n1.resolve({})
      await first
      expect(store.openingNovelIds.has('n1')).toBe(false)
      expect(store.openingNovelIds.has('n2')).toBe(true)

      gates.n2.resolve({})
      await second
      expect(store.openingNovelIds.size).toBe(0)
    })
  })

  describe('createNovel / deleteNovels 成功反馈 toast', () => {
    it('创建成功时以离散 toast 提示新建小说名', async () => {
      setupWorkspaceMock({ createNovel: vi.fn().mockResolvedValue({ novel: makeNovel({ id: 'new', name: '新小说' }) }) })
      const store = useWorkspaceStore()
      store.showCreateDialog()

      await store.createNovel({ name: '新小说' })

      expect(discreteMessage.success).toHaveBeenCalledWith('已创建「新小说」')
      expect(store.createDialogStatus).toBe('closing')
    })

    it('删除成功时以对话框目标小说名提示', async () => {
      setupWorkspaceMock({ deleteNovels: vi.fn().mockResolvedValue({ deleted: ['del-1'], failed: [] }) })
      const store = useWorkspaceStore()
      store.showDeleteDialog([makeNovel({ id: 'del-1', name: '待删除' })])

      await store.deleteNovels(['del-1'], true)

      expect(discreteMessage.success).toHaveBeenCalledWith('已删除《待删除》')
      expect(store.deleteDialogStatus).toBe('closing')
    })

    it('删除成功但对话框目标清单为空时回退按条数提示（不经 showDeleteDialog 的路径）', async () => {
      setupWorkspaceMock({ deleteNovels: vi.fn().mockResolvedValue({ deleted: ['del-x'], failed: [] }) })
      const store = useWorkspaceStore()
      // 不经 showDeleteDialog：novelsToDelete 为空（如快捷键/命令行路径直接删除）
      expect(store.novelsToDelete).toEqual([])

      await store.deleteNovels(['del-x'], false)

      expect(discreteMessage.success).toHaveBeenCalledWith('已删除 1 部')
      expect(store.deleteDialogStatus).toBe('closing')
    })
  })

  describe('exportNovel', () => {
    it('新 Pinia 首次执行工厂时订阅进度，按 novelId 保留旧条目并覆盖同书进度', async () => {
      const api = setupWorkspaceMock()
      // 静态导入的 store 模块已被本文件其他用例使用；重置后动态导入才能重新执行工厂订阅
      vi.resetModules()
      // 重置同时清掉 app-config 运行时单例，需按 Vitest 正常引导顺序重新装载测试常量
      await import('../../../setup/app-constants')
      const { useWorkspaceStore: useReloadedWorkspaceStore } = await import('@/renderer/stores/workspace')
      const store = useReloadedWorkspaceStore()

      expect(api.onNovelExportProgress).toHaveBeenCalledTimes(1)
      const onProgress = api.onNovelExportProgress.mock.calls[0][0] as (
        payload: { novelId: string; done: number; total: number },
      ) => void
      onProgress({ novelId: 'n1', done: 1, total: 3 })
      onProgress({ novelId: 'n2', done: 2, total: 5 })
      expect(store.exportProgress).toEqual({
        n1: { done: 1, total: 3 },
        n2: { done: 2, total: 5 },
      })

      onProgress({ novelId: 'n1', done: 3, total: 4 })
      expect(store.exportProgress).toEqual({
        n1: { done: 3, total: 4 },
        n2: { done: 2, total: 5 },
      })

      // 同一 Pinia 再次取 store 只复用实例，不重复注册订阅
      expect(useReloadedWorkspaceStore()).toBe(store)
      expect(api.onNovelExportProgress).toHaveBeenCalledTimes(1)
    })

    it('导出成功时以离散 toast 提示导出路径并复位在途标记', async () => {
      const api = setupWorkspaceMock({
        exportNovel: vi.fn().mockResolvedValue({
          canceled: false, success: true, path: '/tmp/小说.zip', fileCount: 3, totalBytes: 1024,
        }),
      })
      const store = useWorkspaceStore()

      await store.exportNovel('n1')

      expect(api.exportNovel).toHaveBeenCalledWith({ novelId: 'n1' })
      expect(discreteMessage.success).toHaveBeenCalledWith('已导出到：/tmp/小说.zip')
      expect(discreteMessage.error).not.toHaveBeenCalled()
      expect(store.exportingNovelIds.size).toBe(0)
    })

    it('用户取消保存对话框时静默返回（无任何 toast），在途标记复位', async () => {
      setupWorkspaceMock({ exportNovel: vi.fn().mockResolvedValue({ canceled: true }) })
      const store = useWorkspaceStore()

      await store.exportNovel('n1')

      expect(discreteMessage.success).not.toHaveBeenCalled()
      expect(discreteMessage.error).not.toHaveBeenCalled()
      expect(store.exportingNovelIds.size).toBe(0)
    })

    it('IPC 抛错时经 describeThrown 归一为错误 toast', async () => {
      setupWorkspaceMock({ exportNovel: vi.fn().mockRejectedValue(new Error('磁盘空间不足')) })
      const store = useWorkspaceStore()

      await store.exportNovel('n1')

      expect(discreteMessage.error).toHaveBeenCalledWith('磁盘空间不足')
      expect(store.exportingNovelIds.size).toBe(0)
    })

    it('IPC 抛出 undefined 时使用「导出小说失败」兜底文案', async () => {
      setupWorkspaceMock({ exportNovel: vi.fn().mockRejectedValue(undefined) })
      const store = useWorkspaceStore()

      await store.exportNovel('n1')

      expect(discreteMessage.error).toHaveBeenCalledWith('导出小说失败')
      expect(store.exportingNovelIds.size).toBe(0)
    })

    it('同一本导出在途期间重复调用被忽略（按 novelId 锁定）', async () => {
      const gate = Promise.withResolvers<unknown>()
      const api = setupWorkspaceMock({ exportNovel: vi.fn().mockReturnValue(gate.promise) })
      const store = useWorkspaceStore()

      const first = store.exportNovel('n1')
      await vi.waitFor(() => expect(store.exportingNovelIds.has('n1')).toBe(true))

      await store.exportNovel('n1')
      expect(api.exportNovel).toHaveBeenCalledTimes(1)

      gate.resolve({ canceled: true })
      await first
      expect(store.exportingNovelIds.size).toBe(0)
    })

    it('不同书的导出互不阻塞；先完成的一本只释放自己，不误清仍在途的标记', async () => {
      const gates = {
        n1: Promise.withResolvers<unknown>(),
        n2: Promise.withResolvers<unknown>(),
      }
      const api = setupWorkspaceMock({
        exportNovel: vi.fn((args: { novelId: string }) => gates[args.novelId as 'n1' | 'n2'].promise),
      })
      const store = useWorkspaceStore()

      const first = store.exportNovel('n1')
      await vi.waitFor(() => expect(store.exportingNovelIds.has('n1')).toBe(true))
      const second = store.exportNovel('n2')
      expect(api.exportNovel).toHaveBeenCalledTimes(2)
      expect(store.exportingNovelIds.has('n1')).toBe(true)
      expect(store.exportingNovelIds.has('n2')).toBe(true)
      // 两本都在途时重复点 n1 仍被集合守卫拦住
      await store.exportNovel('n1')
      expect(api.exportNovel).toHaveBeenCalledTimes(2)

      gates.n1.resolve({ canceled: true })
      await first
      expect(store.exportingNovelIds.has('n1')).toBe(false)
      expect(store.exportingNovelIds.has('n2')).toBe(true)

      gates.n2.resolve({ canceled: true })
      await second
      expect(store.exportingNovelIds.size).toBe(0)
    })
  })

  describe('importNovel', () => {
    it('导入成功（无重命名）时提示导入名并刷新列表', async () => {
      const api = setupWorkspaceMock({
        importNovel: vi.fn().mockResolvedValue({
          canceled: false, success: true, novel: makeNovel({ name: '新小说' }), renamedFrom: null,
        }),
        listNovels: vi.fn().mockResolvedValue({ novels: [makeNovel({ name: '新小说' })] }),
      })
      const store = useWorkspaceStore()

      await store.importNovel()

      expect(discreteMessage.success).toHaveBeenCalledWith('已导入小说：新小说')
      expect(api.listNovels).toHaveBeenCalledTimes(1)
      expect(store.novels).toHaveLength(1)
      expect(store.importing).toBe(false)
    })

    it('导入剧本包时按作品类型提示为「已导入剧本」', async () => {
      setupWorkspaceMock({
        importNovel: vi.fn().mockResolvedValue({
          canceled: false, success: true, novel: makeNovel({ name: '新剧本', kind: 'screenplay' }), renamedFrom: null,
        }),
      })
      const store = useWorkspaceStore()

      await store.importNovel()

      expect(discreteMessage.success).toHaveBeenCalledWith('已导入剧本：新剧本')
      expect(store.importing).toBe(false)
    })

    it('manifest 书名含非法字符被回退时提示原名与回退结果', async () => {
      setupWorkspaceMock({
        importNovel: vi.fn().mockResolvedValue({
          canceled: false, success: true, novel: makeNovel({ name: '新小说-2' }), renamedFrom: '新小说',
        }),
      })
      const store = useWorkspaceStore()

      await store.importNovel()

      // 书号解耦：同名直接放行无派生；renamedFrom 仅表示 manifest 书名非法回退
      expect(discreteMessage.success).toHaveBeenCalledWith('已导入小说：新小说-2（原名「新小说」含非法字符，已回退）')
      expect(store.importing).toBe(false)
    })

    it('用户取消打开对话框时静默返回且不刷新列表', async () => {
      const api = setupWorkspaceMock({ importNovel: vi.fn().mockResolvedValue({ canceled: true }) })
      const store = useWorkspaceStore()

      await store.importNovel()

      expect(discreteMessage.success).not.toHaveBeenCalled()
      expect(discreteMessage.error).not.toHaveBeenCalled()
      expect(api.listNovels).not.toHaveBeenCalled()
      expect(store.importing).toBe(false)
    })

    it('IPC 抛错时经 describeThrown 归一为错误 toast 且不刷新列表', async () => {
      const api = setupWorkspaceMock({ importNovel: vi.fn().mockRejectedValue(new Error('zip 包已损坏')) })
      const store = useWorkspaceStore()

      await store.importNovel()

      expect(discreteMessage.error).toHaveBeenCalledWith('zip 包已损坏')
      expect(api.listNovels).not.toHaveBeenCalled()
      expect(store.importing).toBe(false)
    })

    it('IPC 抛出 undefined 时使用「导入作品失败」兜底文案', async () => {
      setupWorkspaceMock({ importNovel: vi.fn().mockRejectedValue(undefined) })
      const store = useWorkspaceStore()

      await store.importNovel()

      expect(discreteMessage.error).toHaveBeenCalledWith('导入作品失败')
      expect(store.importing).toBe(false)
    })

    it('导入在途期间重复调用被守卫忽略（全局单例互斥）', async () => {
      const gate = Promise.withResolvers<unknown>()
      const api = setupWorkspaceMock({ importNovel: vi.fn().mockReturnValue(gate.promise) })
      const store = useWorkspaceStore()

      const first = store.importNovel()
      await vi.waitFor(() => expect(store.importing).toBe(true))

      await store.importNovel()
      expect(api.importNovel).toHaveBeenCalledTimes(1)

      gate.resolve({ canceled: true })
      await first
      expect(store.importing).toBe(false)
    })
  })

  describe('listKind 本地持久化', () => {
    it('localStorage 不可用时读写均安全降级（读 novel，写入失败不抛）', () => {
      setupWorkspaceMock()
      vi.stubGlobal('localStorage', undefined)
      const store = useWorkspaceStore()
      expect(store.listKind).toBe('novel')
      expect(() => store.setListKind('screenplay')).not.toThrow()
      expect(store.listKind).toBe('screenplay')
    })

    it('从 localStorage 读取已存清单类型并落盘切换结果', () => {
      setupWorkspaceMock()
      const getItem = vi.fn(() => 'screenplay')
      const setItem = vi.fn()
      vi.stubGlobal('localStorage', { getItem, setItem })
      const store = useWorkspaceStore()
      expect(store.listKind).toBe('screenplay')
      expect(getItem).toHaveBeenCalledWith('inkmind.listKind')
      store.setListKind('novel')
      expect(setItem).toHaveBeenCalledWith('inkmind.listKind', 'novel')
    })

    it('localStorage 读取抛错时按小说列表兜底', () => {
      setupWorkspaceMock()
      vi.stubGlobal('localStorage', {
        getItem: vi.fn(() => { throw new Error('storage unavailable') }),
        setItem: vi.fn(),
      })
      const store = useWorkspaceStore()
      expect(store.listKind).toBe('novel')
    })
  })
})
