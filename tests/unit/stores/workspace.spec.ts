/**
 * 01-workspace Pinia store 单元测试
 *
 * 覆盖设计用例（unit 层）：
 * - TC-01-SC1-001：小说列表正常加载（store 层状态转换）
 * - TC-01-SC1-002：空列表展示（store 层 listStatus=empty）
 * - TC-01-SC1-003：列表加载失败（store 层错误处理）
 * - TC-01-SC1-005：NovelItem 字段完整性映射
 * - TC-01-SC1-006：工作空间路径加载
 * - TC-01-SC1-009：IPC 超时处理（store 层错误状态）
 * - TC-01-SC2-001：createNovel 成功后状态转换与列表刷新
 * - TC-01-SC2-004：createNovel 路径已存在错误处理
 * - TC-01-SC2-012：createNovel 名称边界值（IPC 校验错误处理）
 * - TC-01-SC4-001：deleteNovels 成功（deleteFiles=true）
 * - TC-01-SC4-002：deleteNovels 成功（deleteFiles=false）+ 批量/部分失败/去重/空批次
 * - TC-01-SC4-003：deleteNovels 取消操作（不调用 IPC）
 * - TC-01-SC4-005：deleteNovels 失败处理
 * - scanNovels：工作空间扫描收编（数量提示/零新增/失败/重入守卫）
 */
vi.mock('@/renderer/composables/discrete', () => ({
  discreteMessage: {
    error: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
  },
}))

import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useWorkspaceStore } from '@/renderer/stores/workspace'
import type { NovelItem } from '@/shared/types'
import { discreteMessage } from '@/renderer/composables/discrete'


/** 构造测试用 NovelItem */
function makeNovel(overrides: Partial<NovelItem> = {}): NovelItem {
  return {
    id: 'novel-1',
    name: '测试小说',
    path: '/workspace/novels/测试小说',
    createdAt: '2024-01-01T00:00:00.000Z',
    lastOpenedAt: null,
    chapterCount: 0,
    ...overrides,
  }
}

/** workspace IPC mock 方法集（对应 inkmind-api.d.ts 的 workspace 子集） */
interface WorkspaceApiMock {
  listNovels: Mock
  createNovel: Mock
  deleteNovels: Mock
  scanNovels: Mock
  openNovel: Mock
  getPath: Mock
  /** 导出进度推送（主进程节流事件）：store 工厂装载期即订阅 */
  onNovelExportProgress: Mock
}

/** 设置 window.inkmind IPC mock（vi.stubGlobal 便于 afterEach 恢复） */
function setupInkmindMock(workspaceMock: Partial<WorkspaceApiMock> = {}): WorkspaceApiMock {
  const defaultMock: WorkspaceApiMock = {
    listNovels: vi.fn(),
    createNovel: vi.fn(),
    deleteNovels: vi.fn(),
    scanNovels: vi.fn(),
    openNovel: vi.fn(),
    getPath: vi.fn(),
    onNovelExportProgress: vi.fn(() => () => {}),
  }
  const merged = { ...defaultMock, ...workspaceMock }
  vi.stubGlobal('window', { inkmind: { workspace: merged } })
  return merged
}

describe('01-workspace store', () => {
  beforeEach(() => {
    // restore 上一用例的 spy（如 console.error），clear 跨用例累计的调用记录（如 discreteMessage.error）
    vi.restoreAllMocks()
    vi.clearAllMocks()
    setActivePinia(createPinia())
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  describe('TC-01-SC1-001：小说列表正常加载', () => {
    it('loadNovels 成功时设置 novels 并将 listStatus 转为 loaded', async () => {
      const novels = [
        makeNovel({ id: '1', name: '小说A' }),
        makeNovel({ id: '2', name: '小说B' }),
      ]
      const ws = setupInkmindMock({
        listNovels: vi.fn().mockResolvedValue({ novels }),
      })
      const store = useWorkspaceStore()

      await store.loadNovels()

      expect(ws.listNovels).toHaveBeenCalledTimes(1)
      expect(store.novels).toHaveLength(2)
      expect(store.listStatus).toBe('loaded')
    })
  })

  describe('TC-01-SC1-002：空列表展示', () => {
    it('loadNovels 返回空数组时 listStatus 转为 empty', async () => {
      setupInkmindMock({
        listNovels: vi.fn().mockResolvedValue({ novels: [] }),
      })
      const store = useWorkspaceStore()

      await store.loadNovels()

      expect(store.novels).toHaveLength(0)
      expect(store.listStatus).toBe('empty')
    })
  })

  describe('TC-01-SC1-003：列表加载失败', () => {
    it('loadNovels IPC 失败时 listStatus 转为 error 并设置错误信息', async () => {
      setupInkmindMock({
        listNovels: vi.fn().mockRejectedValue(new Error('EFS_IO: 配置损坏')),
      })
      const store = useWorkspaceStore()

      await store.loadNovels()

      expect(store.listStatus).toBe('error')
      expect(store.listError).toContain('EFS_IO')
    })
  })

  describe('TC-01-SC1-006：工作空间路径加载', () => {
    it('getPath 返回空路径时保持未配置状态', async () => {
      const ws = setupInkmindMock({
        getPath: vi.fn().mockResolvedValue({ path: null })
      })
      const store = useWorkspaceStore()

      await store.loadWorkspacePath()

      expect(ws.getPath).toHaveBeenCalledTimes(1)
      expect(store.workspacePath).toBe('')
    })

    it('getPath 返回路径时保存工作空间根目录', async () => {
      setupInkmindMock({
        getPath: vi.fn().mockResolvedValue({ path: '/workspace' })
      })
      const store = useWorkspaceStore()

      await store.loadWorkspacePath()

      expect(store.workspacePath).toBe('/workspace')
    })
  })


  describe('TC-01-SC1-005：NovelItem 字段完整性映射', () => {
    it('store.novels 完整透传 IPC 返回的 NovelItem 字段', async () => {
      const fullNovel = makeNovel({
        id: 'n1',
        name: '测试小说',
        path: '/workspace/novels/测试小说',
        createdAt: '2024-01-01T00:00:00.000Z',
        lastOpenedAt: '2024-06-01T12:00:00.000Z',
        chapterCount: 12,
      })
      setupInkmindMock({
        listNovels: vi.fn().mockResolvedValue({ novels: [fullNovel] }),
      })
      const store = useWorkspaceStore()

      await store.loadNovels()

      // 当前实现为透传（novels.value = resp.novels）；若未来引入字段转换/校验，需同步更新断言
      expect(store.novels).toEqual([fullNovel])
    })
  })

  describe('TC-01-SC1-009：IPC 超时处理', () => {
    it('loadNovels IPC 超时时 listStatus 转为 error', async () => {
      setupInkmindMock({
        listNovels: vi.fn().mockRejectedValue(new Error('EIPC_TIMEOUT: 操作超时')),
      })
      const store = useWorkspaceStore()

      await store.loadNovels()

      expect(store.listStatus).toBe('error')
      expect(store.listError).toContain('超时')
    })
  })

  describe('TC-01-SC2-001：createNovel 成功后状态转换与列表刷新', () => {
    it('createNovel 成功时对话框状态从 submitting 转为 closing 并刷新列表', async () => {
      const ws = setupInkmindMock({
        createNovel: vi.fn().mockResolvedValue({ novel: makeNovel({ id: 'new', name: '新小说' }) }),
        listNovels: vi.fn().mockResolvedValue({ novels: [makeNovel({ id: 'new', name: '新小说' })] }),
      })
      const store = useWorkspaceStore()
      store.showCreateDialog()

      expect(store.createDialogStatus).toBe('open')

      await store.createNovel({ name: '新小说' })

      expect(ws.createNovel).toHaveBeenCalledWith({ name: '新小说' })
      expect(store.createDialogStatus).toBe('closing')
      expect(ws.listNovels).toHaveBeenCalledTimes(1)
      expect(store.novels).toHaveLength(1)
      // 新契约：创建成功弹一次 success toast（含小说名）
      expect(vi.mocked(discreteMessage).success).toHaveBeenCalledTimes(1)
      expect(vi.mocked(discreteMessage).success).toHaveBeenCalledWith('已创建「新小说」')
    })
  })

  describe('TC-01-SC2-004：createNovel 路径已存在错误处理', () => {
    it('createNovel IPC 返回 EFS_EXISTS 时对话框保留 open 并设置错误', async () => {
      const ws = setupInkmindMock({
        createNovel: vi.fn().mockRejectedValue(new Error('EFS_EXISTS: 该路径已存在小说工作空间')),
      })
      const store = useWorkspaceStore()
      store.showCreateDialog()

      await store.createNovel({ name: '重复' })

      expect(ws.createNovel).toHaveBeenCalledTimes(1)
      expect(store.createDialogStatus).toBe('open')
      expect(store.createDialogError).toContain('已存在')
    })
  })

  describe('TC-01-SC2-012：createNovel 名称边界值（IPC 校验错误处理）', () => {
    it('名称为空时 IPC 返回校验错误，对话框保留 open', async () => {
      const ws = setupInkmindMock({
        createNovel: vi.fn().mockRejectedValue(new Error('名称不能为空')),
      })
      const store = useWorkspaceStore()
      store.showCreateDialog()

      await store.createNovel({ name: '' })

      expect(ws.createNovel).toHaveBeenCalledWith({ name: '' })
      expect(store.createDialogStatus).toBe('open')
      expect(store.createDialogError).toContain('不能为空')
    })

    it('名称超 50 字符时 IPC 返回校验错误，对话框保留 open', async () => {
      const longName = 'a'.repeat(51)
      const ws = setupInkmindMock({
        createNovel: vi.fn().mockRejectedValue(new Error('名称不能超过 50 字符')),
      })
      const store = useWorkspaceStore()
      store.showCreateDialog()

      await store.createNovel({ name: longName })

      expect(ws.createNovel).toHaveBeenCalledWith({ name: longName })
      expect(store.createDialogStatus).toBe('open')
      expect(store.createDialogError).toContain('不能超过')
    })
  })

  describe('TC-01-SC4-001：deleteNovels 成功（deleteFiles=true）', () => {
    it('deleteNovels 以 deleteFiles=true 调用 IPC 并刷新列表', async () => {
      const ws = setupInkmindMock({
        deleteNovels: vi.fn().mockResolvedValue({ deleted: ['del-1'], failed: [] }),
        listNovels: vi.fn().mockResolvedValue({ novels: [] }),
      })
      const store = useWorkspaceStore()
      const novel = makeNovel({ id: 'del-1', name: '待删除' })
      store.showDeleteDialog([novel])

      await store.deleteNovels(['del-1'], true)

      expect(ws.deleteNovels).toHaveBeenCalledWith({ novelIds: ['del-1'], deleteFiles: true })
      expect(store.deleteDialogStatus).toBe('closing')
      expect(ws.listNovels).toHaveBeenCalledTimes(1)
      // 新契约：删除成功弹一次 success toast（含待删小说名）
      expect(vi.mocked(discreteMessage).success).toHaveBeenCalledTimes(1)
      expect(vi.mocked(discreteMessage).success).toHaveBeenCalledWith('已删除《待删除》')
    })
  })

  describe('TC-01-SC4-002：deleteNovels 成功（deleteFiles=false）', () => {
    it('deleteNovels 以 deleteFiles=false 调用 IPC 并刷新列表', async () => {
      const ws = setupInkmindMock({
        deleteNovels: vi.fn().mockResolvedValue({ deleted: ['del-2'], failed: [] }),
        listNovels: vi.fn().mockResolvedValue({ novels: [] }),
      })
      const store = useWorkspaceStore()
      const novel = makeNovel({ id: 'del-2', name: '保留文件' })
      store.showDeleteDialog([novel])

      await store.deleteNovels(['del-2'], false)

      expect(ws.deleteNovels).toHaveBeenCalledWith({ novelIds: ['del-2'], deleteFiles: false })
      expect(store.deleteDialogStatus).toBe('closing')
      // 标题「并刷新列表」的可观测契约：deleteNovels 成功后 loadNovels 重新拉取列表（workspace.ts:69）
      expect(ws.listNovels).toHaveBeenCalledTimes(1)
      expect(vi.mocked(discreteMessage).success).toHaveBeenCalledTimes(1)
      expect(vi.mocked(discreteMessage).success).toHaveBeenCalledWith('已删除《保留文件》')
    })

    it('批量删除按成功条数聚合计数提示，不逐本弹', async () => {
      const ws = setupInkmindMock({
        deleteNovels: vi.fn().mockResolvedValue({ deleted: ['b-1', 'b-2'], failed: [] }),
        listNovels: vi.fn().mockResolvedValue({ novels: [] }),
      })
      const store = useWorkspaceStore()
      store.showDeleteDialog([makeNovel({ id: 'b-1', name: '甲' }), makeNovel({ id: 'b-2', name: '乙' })])

      await store.deleteNovels(['b-1', 'b-2'], false)

      expect(ws.deleteNovels).toHaveBeenCalledWith({ novelIds: ['b-1', 'b-2'], deleteFiles: false })
      expect(vi.mocked(discreteMessage).success).toHaveBeenCalledWith('已删除 2 部')
      expect(store.deleteDialogStatus).toBe('closing')
    })

    it('部分失败：有删除成功即收口对话框并额外提示未删掉的那几本', async () => {
      setupInkmindMock({
        deleteNovels: vi.fn().mockResolvedValue({
          deleted: ['p-1'],
          failed: [{ novelId: 'p-2', reason: '小说路径必须是普通目录' }]
        }),
        listNovels: vi.fn().mockResolvedValue({ novels: [] }),
      })
      const store = useWorkspaceStore()
      store.showDeleteDialog([makeNovel({ id: 'p-1', name: '甲' }), makeNovel({ id: 'p-2', name: '乙' })])

      await store.deleteNovels(['p-1', 'p-2'], false)

      expect(store.deleteDialogStatus).toBe('closing')
      expect(vi.mocked(discreteMessage).success).toHaveBeenCalledWith('已删除 1 部')
      expect(vi.mocked(discreteMessage).warning).toHaveBeenCalledWith('已删除 1 部，1 部未能删除：小说路径必须是普通目录')
    })

    it('全部失败：对话框保留 open 并展示首条原因', async () => {
      const ws = setupInkmindMock({
        deleteNovels: vi.fn().mockResolvedValue({ deleted: [], failed: [{ novelId: 'q-1', reason: '小说不存在' }] }),
        listNovels: vi.fn().mockResolvedValue({ novels: [] }),
      })
      const store = useWorkspaceStore()
      store.showDeleteDialog([makeNovel({ id: 'q-1', name: '甲' })])

      await store.deleteNovels(['q-1'], false)

      expect(store.deleteDialogStatus).toBe('open')
      expect(store.deleteDialogError).toBe('小说不存在')
      expect(vi.mocked(discreteMessage).success).not.toHaveBeenCalled()
      // 全失败不刷新列表（磁盘与记录都没变）
      expect(ws.listNovels).not.toHaveBeenCalled()
    })

    it('响应结构损坏（无 failed）时按缺省兜底文案留在对话框', async () => {
      setupInkmindMock({ deleteNovels: vi.fn().mockResolvedValue({}) })
      const store = useWorkspaceStore()
      store.showDeleteDialog([makeNovel({ id: 'r-1', name: '甲' })])

      await store.deleteNovels(['r-1'], false)

      expect(store.deleteDialogStatus).toBe('open')
      expect(store.deleteDialogError).toBe('删除作品失败')
    })

    it('全部失败且原因为空/空白：回退通用文案（回归：?? 只挡 null，空串会让对话框无字可读而静默停留）', async () => {
      for (const reason of ['', '   '] as const) {
        setupInkmindMock({
          deleteNovels: vi.fn().mockResolvedValue({ deleted: [], failed: [{ novelId: 's-1', reason }] }),
          listNovels: vi.fn().mockResolvedValue({ novels: [] }),
        })
        const store = useWorkspaceStore()
        store.showDeleteDialog([makeNovel({ id: 's-1', name: '甲' })])

        await store.deleteNovels(['s-1'], false)

        expect(store.deleteDialogStatus, `reason=${JSON.stringify(reason)}`).toBe('open')
        expect(store.deleteDialogError, `reason=${JSON.stringify(reason)}`).toBe('删除作品失败')
      }
    })

    it('全部失败且未带 reason 字段：同样回退通用文案', async () => {
      setupInkmindMock({
        deleteNovels: vi.fn().mockResolvedValue({ deleted: [], failed: [{ novelId: 't-1' }] }),
        listNovels: vi.fn().mockResolvedValue({ novels: [] }),
      })
      const store = useWorkspaceStore()
      store.showDeleteDialog([makeNovel({ id: 't-1', name: '甲' })])

      await store.deleteNovels(['t-1'], false)

      expect(store.deleteDialogStatus).toBe('open')
      expect(store.deleteDialogError).toBe('删除作品失败')
    })

    it('重复 ID 去重后只发一次请求（对话框与勾选集可能给到同一本）', async () => {
      const ws = setupInkmindMock({
        deleteNovels: vi.fn().mockResolvedValue({ deleted: ['dup-1'], failed: [] }),
        listNovels: vi.fn().mockResolvedValue({ novels: [] }),
      })
      const store = useWorkspaceStore()
      store.showDeleteDialog([makeNovel({ id: 'dup-1', name: '甲' })])

      await store.deleteNovels(['dup-1', 'dup-1'], false)

      expect(ws.deleteNovels).toHaveBeenCalledWith({ novelIds: ['dup-1'], deleteFiles: false })
    })

    it('空批次直接返回：不发 IPC 也不进提交态', async () => {
      const ws = setupInkmindMock({ deleteNovels: vi.fn() })
      const store = useWorkspaceStore()
      store.showDeleteDialog([])

      await store.deleteNovels([], false)

      expect(ws.deleteNovels).not.toHaveBeenCalled()
      expect(store.deleteDialogStatus).toBe('open')
    })
  })

  describe('TC-01-SC4-003：deleteNovels 取消操作', () => {
    it('hideDeleteDialog 不调用 deleteNovels IPC 并清空 novelsToDelete', () => {
      const ws = setupInkmindMock({
        deleteNovels: vi.fn(),
      })
      const store = useWorkspaceStore()
      const novel = makeNovel({ id: 'cancel-1', name: '取消测试' })
      store.showDeleteDialog([novel])

      store.hideDeleteDialog()

      expect(ws.deleteNovels).not.toHaveBeenCalled()
      expect(store.deleteDialogVisible).toBe(false)
      expect(store.deleteDialogStatus).toBe('closed')
      expect(store.novelsToDelete).toEqual([])
    })
  })

  describe('TC-01-SC4-005：deleteNovels 失败处理', () => {
    it('deleteNovels IPC 抛错时对话框保留 open 并设置错误', async () => {
      const ws = setupInkmindMock({
        deleteNovels: vi.fn().mockRejectedValue(new Error('EFS_IO: 删除失败')),
      })
      const store = useWorkspaceStore()
      const novel = makeNovel({ id: 'fail-1', name: '删除失败测试' })
      store.showDeleteDialog([novel])

      await store.deleteNovels(['fail-1'], true)

      expect(ws.deleteNovels).toHaveBeenCalledTimes(1)
      expect(store.deleteDialogStatus).toBe('open')
      expect(store.deleteDialogError).toContain('删除失败')
    })
  })

  describe('scanNovels：扫描工作空间把未登记目录收编回列表', () => {
    it('收编到新书时提示数量并刷新列表', async () => {
      const ws = setupInkmindMock({
        scanNovels: vi.fn().mockResolvedValue({ adopted: [makeNovel({ id: 's-1', name: '找回的书' })] }),
        listNovels: vi.fn().mockResolvedValue({ novels: [makeNovel({ id: 's-1', name: '找回的书' })] }),
      })
      const store = useWorkspaceStore()

      await store.scanNovels()

      expect(ws.scanNovels).toHaveBeenCalledTimes(1)
      expect(vi.mocked(discreteMessage).success).toHaveBeenCalledWith('扫描完成，重新加入 1 部作品')
      expect(store.novels).toHaveLength(1)
      expect(store.scanning).toBe(false)
    })

    it('零新增时提示未发现新书', async () => {
      setupInkmindMock({
        scanNovels: vi.fn().mockResolvedValue({ adopted: [] }),
        listNovels: vi.fn().mockResolvedValue({ novels: [] }),
      })
      const store = useWorkspaceStore()

      await store.scanNovels()

      expect(vi.mocked(discreteMessage).success).toHaveBeenCalledWith('扫描完成，没有发现未登记的作品')
      expect(store.scanning).toBe(false)
    })

    it('响应缺字段（adopted 非数组）按零新增处理', async () => {
      setupInkmindMock({ scanNovels: vi.fn().mockResolvedValue({}) })
      const store = useWorkspaceStore()

      await store.scanNovels()

      expect(vi.mocked(discreteMessage).success).toHaveBeenCalledWith('扫描完成，没有发现未登记的作品')
    })

    it('IPC 抛错时经兜底文案提示且复位在途标记', async () => {
      setupInkmindMock({ scanNovels: vi.fn().mockRejectedValue(new Error('EPERM')) })
      const store = useWorkspaceStore()

      await store.scanNovels()

      expect(vi.mocked(discreteMessage).error).toHaveBeenCalledWith('EPERM')
      expect(store.scanning).toBe(false)
    })

    it('IPC 抛出非 Error 时使用「扫描工作空间失败」兜底文案', async () => {
      setupInkmindMock({ scanNovels: vi.fn().mockRejectedValue(undefined) })
      const store = useWorkspaceStore()

      await store.scanNovels()

      expect(vi.mocked(discreteMessage).error).toHaveBeenCalledWith('扫描工作空间失败')
    })

    it('扫描在途期间重复调用被守卫忽略', async () => {
      const gate = Promise.withResolvers<unknown>()
      const api = setupInkmindMock({ scanNovels: vi.fn().mockReturnValue(gate.promise) })
      const store = useWorkspaceStore()

      const first = store.scanNovels()
      await vi.waitFor(() => expect(store.scanning).toBe(true))

      await store.scanNovels()
      expect(api.scanNovels).toHaveBeenCalledTimes(1)

      gate.resolve({ adopted: [] })
      await first
      expect(store.scanning).toBe(false)
    })
  })

  describe('openNovel', () => {
    it('openNovel 成功时调用 IPC 且不触碰 listError（错误态仅 loadNovels 维护）', async () => {
      const ws = setupInkmindMock({
        openNovel: vi.fn().mockResolvedValue({}),
      })
      const store = useWorkspaceStore()
      store.listError = '旧错误'

      await store.openNovel('novel-1')

      expect(ws.openNovel).toHaveBeenCalledWith({ novelId: 'novel-1' })
      // listError 仅在 listStatus==='error' 时渲染，openNovel 不双写错误状态
      expect(store.listError).toBe('旧错误')
      expect(store.openingNovelIds.size).toBe(0)
    })

    it('openNovel IPC 失败时仅 toast 不写 listError', async () => {
      const msg = vi.mocked(discreteMessage)
      setupInkmindMock({
        openNovel: vi.fn().mockRejectedValue(new Error('EIPC_TIMEOUT: 打开超时')),
      })
      const store = useWorkspaceStore()

      await store.openNovel('novel-1')

      expect(store.listError).toBe('')
      expect(msg.error).toHaveBeenCalledWith('EIPC_TIMEOUT: 打开超时')
      expect(store.openingNovelIds.size).toBe(0)
    })

    it('openNovel 非 Error 异常时经 describeThrown 归一提示', async () => {
      const msg = vi.mocked(discreteMessage)
      setupInkmindMock({
        openNovel: vi.fn().mockRejectedValue('底层错误细节'),
      })
      const store = useWorkspaceStore()

      await store.openNovel('novel-1')

      expect(store.listError).toBe('')
      expect(msg.error).toHaveBeenCalledWith('底层错误细节')
    })
  })

  describe('loadWorkspacePath 错误处理', () => {
    it('getPath IPC 失败时调用 console.error', async () => {
      const ws = setupInkmindMock({
        getPath: vi.fn().mockRejectedValue(new Error('权限不足')),
      })
      const store = useWorkspaceStore()

      await store.loadWorkspacePath()

      expect(ws.getPath).toHaveBeenCalledTimes(1)
      expect(console.error).toHaveBeenCalledWith('加载工作空间路径失败:', expect.any(Error))
      expect(store.workspacePath).toBe('')
    })
  })

  describe('showCreateDialog / hideCreateDialog', () => {
    it('showCreateDialog 设置对话框可见并重置状态和错误', () => {
      const store = useWorkspaceStore()
      store.createDialogError = '旧错误'
      store.createDialogStatus = 'closed'

      store.showCreateDialog()

      expect(store.createDialogVisible).toBe(true)
      expect(store.createDialogStatus).toBe('open')
      expect(store.createDialogError).toBe('')
    })

    it('hideCreateDialog 隐藏对话框并重置状态为 closed', () => {
      const store = useWorkspaceStore()
      store.showCreateDialog()
      store.createDialogError = '某错误'

      store.hideCreateDialog()

      expect(store.createDialogVisible).toBe(false)
      expect(store.createDialogStatus).toBe('closed')
      expect(store.createDialogError).toBe('')
    })
  })

  describe('showDeleteDialog', () => {
    it('showDeleteDialog 设置目标小说、对话框可见并重置状态', () => {
      const store = useWorkspaceStore()
      store.deleteDialogError = '旧错误'
      const novel = makeNovel({ id: 'target-1', name: '目标小说' })

      store.showDeleteDialog([novel])

      expect(store.novelsToDelete).toEqual([novel])
      expect(store.deleteDialogVisible).toBe(true)
      expect(store.deleteDialogStatus).toBe('open')
      expect(store.deleteDialogError).toBe('')
    })

    it('批量目标：整批入列且拷贝入参（外部改写不影响对话框快照）', () => {
      const store = useWorkspaceStore()
      const novels = [makeNovel({ id: 'b-1', name: '甲' }), makeNovel({ id: 'b-2', name: '乙' })]

      store.showDeleteDialog(novels)
      novels.pop()

      expect(store.novelsToDelete.map(item => item.id)).toEqual(['b-1', 'b-2'])
    })
  })

  describe('createNovel submitting/closing 守卫', () => {
    it('createNovel 在 submitting 状态下直接返回不调用 IPC', async () => {
      const ws = setupInkmindMock({
        createNovel: vi.fn().mockResolvedValue({}),
      })
      const store = useWorkspaceStore()
      store.createDialogStatus = 'submitting'

      await store.createNovel({ name: '测试' })

      expect(ws.createNovel).not.toHaveBeenCalled()
      expect(store.createDialogStatus).toBe('submitting')
    })

    it('createNovel 在 closing 状态下直接返回不调用 IPC（关闭动画期防重入）', async () => {
      const ws = setupInkmindMock({
        createNovel: vi.fn().mockResolvedValue({}),
      })
      const store = useWorkspaceStore()
      store.createDialogStatus = 'closing'

      await store.createNovel({ name: '测试' })

      expect(ws.createNovel).not.toHaveBeenCalled()
      expect(store.createDialogStatus).toBe('closing')
    })
  })

  describe('deleteNovels submitting 守卫', () => {
    it('deleteNovels 在 submitting 状态下直接返回不调用 IPC', async () => {
      const ws = setupInkmindMock({
        deleteNovels: vi.fn().mockResolvedValue({ deleted: [], failed: [] }),
      })
      const store = useWorkspaceStore()
      store.deleteDialogStatus = 'submitting'

      await store.deleteNovels(['any-id'], true)

      expect(ws.deleteNovels).not.toHaveBeenCalled()
      expect(store.deleteDialogStatus).toBe('submitting')
    })

    it('deleteNovels 在 closing 状态下直接返回不调用 IPC（关闭动画期防重入）', async () => {
      const ws = setupInkmindMock({
        deleteNovels: vi.fn().mockResolvedValue({ deleted: [], failed: [] }),
      })
      const store = useWorkspaceStore()
      store.deleteDialogStatus = 'closing'

      await store.deleteNovels(['any-id'], true)

      expect(ws.deleteNovels).not.toHaveBeenCalled()
      expect(store.deleteDialogStatus).toBe('closing')
    })
  })

  describe('createNovel 非 Error 异常', () => {
    it('createNovel 收到非 Error 异常时经 describeThrown 归一', async () => {
      setupInkmindMock({
        createNovel: vi.fn().mockRejectedValue('非标准错误'),
      })
      const store = useWorkspaceStore()
      store.showCreateDialog()

      await store.createNovel({ name: '测试' })

      expect(store.createDialogStatus).toBe('open')
      expect(store.createDialogError).toBe('非标准错误')
    })
  })

  describe('deleteNovels 非 Error 异常', () => {
    it('deleteNovels 收到非 Error 异常时经 describeThrown 归一', async () => {
      setupInkmindMock({
        deleteNovels: vi.fn().mockRejectedValue('非标准错误'),
      })
      const store = useWorkspaceStore()
      const novel = makeNovel({ id: 'fail-2', name: '失败测试' })
      store.showDeleteDialog([novel])

      await store.deleteNovels(['fail-2'], true)

      expect(store.deleteDialogStatus).toBe('open')
      expect(store.deleteDialogError).toBe('非标准错误')
    })
  })


})
