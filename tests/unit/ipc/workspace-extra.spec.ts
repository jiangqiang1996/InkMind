/**
 * 01-workspace IPC 处理器补充单元测试（workspace.spec.ts 未覆盖分支收口）
 *
 * 覆盖：
 * - assertNovelWindowAccess：event 为 null / 无 sender 时早退跳过反查
 * - create-novel：作者名校验（非字符串/超长/NUL）、null 视同缺省、trim 透传、255 边界
 * - delete-novel：root 未初始化、活窗口 destroy+超时等待、已销毁/未打开回退、历史收尾、广播刷新
 * - notification：非字符串标题、body 缺省空串、close 监听器触发
 * - collectFiles：文件数达上限后子目录 count_exceed、特殊条目 unsupported_type、skipped 上限截断
 * - export-novel / import-novel 全流程：showSaveDialogFor 模态归属三分支、resolveAppVersion 回退、
 *   导出进度节流推送、同书并发拒绝与锁释放、
 *   manifest createdAt 沿用/非法回退、author 经 validateAuthorName 校验（NUL/超长回退不设）、renamedFrom ?? 双臂
 */
import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest'

// 注册的 handler 存储（与 workspace.spec.ts 同款 harness）
const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())

// electron 侧 mock：dialog 双对话框 / fromWebContents 父窗口定位 / Notification 构造器
const {
  mockNotificationCtor, mockNotificationIsSupported,
  mockFromWebContents, mockShowOpenDialog, mockShowSaveDialog, mockIsImportRunning
} = vi.hoisted(() => ({
  // 注意：箭头函数不可被 new 调用，必须用普通函数表达式返回实例
  mockNotificationCtor: vi.fn(function (this: unknown) { return { show: vi.fn(), on: vi.fn() } }),
  mockNotificationIsSupported: vi.fn(),
  mockFromWebContents: vi.fn(),
  mockShowOpenDialog: vi.fn(),
  mockShowSaveDialog: vi.fn(),
  mockIsImportRunning: vi.fn(() => false)
}))

// 应用版本单一真源（src/main/app-version.ts）：解析口径与上溯规则另有专测，
// 本文件只钉「导出清单的 appVersion 取自该解析结果」
const { mockResolveAppVersion } = vi.hoisted(() => ({ mockResolveAppVersion: vi.fn(() => '1.2.3') }))

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    })
  },
  dialog: {
    showOpenDialog: mockShowOpenDialog,
    showSaveDialog: mockShowSaveDialog
  },
  BrowserWindow: { fromWebContents: mockFromWebContents },
  Notification: Object.assign(mockNotificationCtor, { isSupported: mockNotificationIsSupported }),
  app: { getVersion: vi.fn(() => '1.2.3') }
}))

vi.mock('../../../src/main/app-version.js', () => ({ resolveAppVersion: mockResolveAppVersion }))

const {
  mockGetWorkspaceRoot, mockGetAppConfigPath, mockListNovels, mockCreateNovel,
  mockDeleteNovels, mockTouchNovelOpened, mockUpsertNovelRecord,
  mockExportNovelArchive, mockImportNovelArchive,
  mockUpdateNovelMeta, mockGetNovelRecord, mockListNovelRecords, mockEnsureNovelTrack, mockEnsureScreenplayTrack
} = vi.hoisted(() => ({
  mockGetWorkspaceRoot: vi.fn(),
  mockGetAppConfigPath: vi.fn(() => '/mock/app/config'),
  mockListNovels: vi.fn(),
  mockCreateNovel: vi.fn(),
  // 原实现即行为桩：回显收到的 ID 为已删除（逐本隔离与失败回报由 novel-ops 自身用例覆盖）
  mockDeleteNovels: vi.fn(async (_workspaceRoot: string, novelIds: string[]): Promise<{ deleted: string[]; failed: Array<{ novelId: string; reason: string }> }> => ({ deleted: novelIds, failed: [] })),
  mockTouchNovelOpened: vi.fn(),
  mockUpsertNovelRecord: vi.fn(),
  mockExportNovelArchive: vi.fn(),
  mockImportNovelArchive: vi.fn(),
  mockUpdateNovelMeta: vi.fn(),
  mockGetNovelRecord: vi.fn(),
  mockEnsureNovelTrack: vi.fn(),
  mockEnsureScreenplayTrack: vi.fn(),
  mockListNovelRecords: vi.fn(async (): Promise<NovelItem[]> => [])
}))

vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: mockGetWorkspaceRoot,
  getAppConfigPath: mockGetAppConfigPath,
  // 手动扫描入口：workspace-init 整体被替，本组只验主进程转发（收编逻辑由 workspace-init 自身用例覆盖）
  adoptUnregisteredNovels: vi.fn(async () => [])
}))

import type * as importStaging from '../../../src/main/agent/import-staging.js'

// importOriginal 兜底：保留真实的 pathTraversalRegex 等纯函数导出，仅替换数据操作函数
vi.mock('../../../src/main/agent/import-staging.js', async (importOriginal) => ({
  ...(await importOriginal<typeof importStaging>()),
  isImportRunning: mockIsImportRunning
}))

vi.mock('../../../src/main/fs/novel-ops.js', async (importOriginal) => ({
  ...(await importOriginal<typeof novelOps>()),
  listNovels: mockListNovels,
  listNovelRecords: mockListNovelRecords,
  createNovel: mockCreateNovel,
  deleteNovels: mockDeleteNovels,
  touchNovelOpened: mockTouchNovelOpened,
  upsertNovelRecord: mockUpsertNovelRecord,
  updateNovelMeta: mockUpdateNovelMeta,
  getNovelRecord: mockGetNovelRecord,
  ensureNovelTrack: mockEnsureNovelTrack,
  ensureScreenplayTrack: mockEnsureScreenplayTrack
}))

// 删除守卫的跨进程租约判定替身：真实实现读磁盘租约，本文件按返回值控制「其它进程有活运行」
const { mockHasForeignLiveLease } = vi.hoisted(() => ({ mockHasForeignLiveLease: vi.fn(async (_cwd: string) => false) }))
vi.mock('../../../src/main/pipeline/records.js', async (importOriginal) => ({
  ...(await importOriginal<typeof recordsMod>()),
  hasForeignLiveLease: mockHasForeignLiveLease
}))

// 会话历史冲刷钩子已随 dsh 持久会话迁移删除：workspace.ts 不再依赖 ipc/agent.js 的会话单例
// 提案登记清理钩子亦随审阅车道退役删除：删盘后无需再丢弃任何待确认提案

// 导出/导入归档：真实实现走 fflate+磁盘，整体替换为 mock；
// sanitizeFileName 保留真实实现（导出对话框 defaultPath 消毒逻辑由真源承担，测试不复制规则）
vi.mock('../../../src/main/fs/transfer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof transferMod>()),
  exportNovelArchive: mockExportNovelArchive,
  importNovelArchive: mockImportNovelArchive
}))

// 仅拦截 readdir/stat，其余委托真实实现（collectFiles 驱动用）；rm 加故障注入开关：
// 导入注册失败后清理解包目录时 rm 抛错也不得掩盖根因（workspace.ts 的 .catch(() => undefined)）
const rmFailure = vi.hoisted(() => ({ current: null as Error | null }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const mod = await importOriginal<typeof fsPromises>()
  return {
    ...mod,
    readdir: vi.fn(),
    stat: vi.fn(),
    rm: async (...args: Parameters<typeof mod.rm>) => {
      if (rmFailure.current) throw rmFailure.current
      return mod.rm(...args)
    }
  }
})

import { C } from '../../../src/shared/app-config'
import { registerWorkspaceIpc } from '../../../src/main/ipc/workspace.js'
import { registerActiveRun, unregisterActiveRun, type ActiveRunEntry } from '../../../src/main/pipeline/run-registry.js'
import { mkdir, mkdtemp, readdir, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'
import type * as fsPromises from 'node:fs/promises'
import type { WindowManager } from '../../../src/main/window-manager.js'
import type { NovelItem } from '../../../src/shared/types/index.js'
import type * as novelOps from '../../../src/main/fs/novel-ops.js'
import type * as transferMod from '../../../src/main/fs/transfer.js'
import type * as recordsMod from '../../../src/main/pipeline/records.js'

const IPC_CHANNELS = C().ipcChannels
const MAX_FILE_COUNT = C().limits.externalPickMaxFileCount
const MAX_SKIPPED = C().limits.externalPickMaxSkippedRecords
/** 导出包扩展名（无前导点）：与实现同口径从真源常量派生 */
const ZIP_EXT = C().transfer.archiveExtension.replace(/^\./, '')

const mockReaddir = readdir as unknown as Mock
const mockStat = stat as unknown as Mock
/** 假 IPC 事件：sender 存在触发跨小说反查；null/{} 事件用于钉住 assertNovelWindowAccess 早退 */
const fakeEvent = { sender: { isDestroyed: () => false, send: vi.fn() } }

const mockGetNovelIdByWebContents = vi.fn<(sender: unknown) => string | null>()

const windowManagerMocks = {
  closeNovelWindow: vi.fn((_novelId: string): { isDestroyed: () => boolean } | undefined => undefined),
  openNovelWindow: vi.fn(async (_id: string, _name: string, _path: string) => undefined),
  showListWindow: vi.fn(),
  showSettingsWindow: vi.fn(),
  getWebContents: vi.fn((_novelId: string): unknown => null),
  waitForWindowClosed: vi.fn(async (_win: unknown, _timeoutMs: number) => undefined),
  broadcastNovelsChanged: vi.fn(),
  updateNovelWindowTitle: vi.fn(),
  hasBackgroundCwd: vi.fn((_novelId: string): boolean => false),
  getNovelIdByWebContents: mockGetNovelIdByWebContents
}
const mockWindowManager = windowManagerMocks as unknown as WindowManager

function getHandler(channel: string): (...args: unknown[]) => unknown {
  const h = handlers.get(channel)
  if (!h) throw new Error(`Handler not found for channel: ${channel}`)
  return h
}

/** workspace:pick-external-files 返回结构（对齐实现 { files, skipped }） */
interface PickFilesResult {
  files: string[]
  skipped: Array<{ path: string; reason: string }>
}

/** 导出/导入用例共用的小说记录夹具 */
const novel: NovelItem = {
  id: 'novel-1',
  name: '导出书',
  path: '/mock/workspace/导出书',
  createdAt: '2020-01-01T00:00:00.000Z',
  lastOpenedAt: null,
  chapterCount: 3
}

beforeEach(() => {
  handlers.clear()
  // resetAllMocks 连同 mockReturnValue/mockResolvedValue 一并清除；vi.fn(impl) 原始实现在 reset 后自动恢复
  vi.resetAllMocks()
  mockGetWorkspaceRoot.mockResolvedValue('/mock/workspace')
  mockListNovels.mockResolvedValue([])
  mockGetNovelIdByWebContents.mockReturnValue(null)
  mockResolveAppVersion.mockReturnValue('1.2.3')
  mockNotificationIsSupported.mockReturnValue(true)
  // 默认存活父窗口：pick/export/import 对话框经 event.sender 定位模态归属
  mockFromWebContents.mockReturnValue({ id: 1, isDestroyed: () => false })
  rmFailure.current = null
  registerWorkspaceIpc(mockWindowManager)
})

describe('assertNovelWindowAccess 早退（event/sender 缺失）', () => {
  it('event 为 null 时删除请求跳过 sender 反查并继续执行', async () => {
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS)
    const result = await handler(null, { novelIds: ['novel-1'], deleteFiles: false })
    expect(result).toEqual({ deleted: ['novel-1'], failed: [] })
    expect(mockGetNovelIdByWebContents).not.toHaveBeenCalled()
    expect(mockDeleteNovels).toHaveBeenCalledWith('/mock/workspace', ['novel-1'], false, '/mock/app/config')
  })

  it('event 无 sender 时打开请求跳过 sender 反查并正常开窗', async () => {
    mockGetNovelRecord.mockResolvedValue({ id: 'novel-1', name: '测试书', path: '/mock/workspace/测试书' })
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_OPEN_NOVEL)
    const result = await handler({}, { novelId: 'novel-1' })
    expect(result).toEqual({ success: true })
    expect(mockGetNovelIdByWebContents).not.toHaveBeenCalled()
    expect(windowManagerMocks.openNovelWindow).toHaveBeenCalledWith('novel-1', '测试书', '/mock/workspace/测试书')
  })

  it('导入中的书拒绝进入工作空间（记录态 + 在途登记双判据，渲染层置灰只是提示）', async () => {
    mockGetNovelRecord.mockResolvedValue({ id: 'novel-1', name: '匿名小说', path: '/mock/workspace/nv-1', importState: 'importing' })
    mockIsImportRunning.mockReturnValue(true)
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_OPEN_NOVEL)
    await expect(handler({}, { novelId: 'novel-1' })).rejects.toThrow(C().novelImport.states.importingHint)
    expect(windowManagerMocks.openNovelWindow).not.toHaveBeenCalled()
  })

  it('导入未完成的书可进入（查看已落盘内容），且不再走「导入中」拒绝', async () => {
    mockGetNovelRecord.mockResolvedValue({ id: 'novel-1', name: '匿名小说', path: '/mock/workspace/nv-1', importState: 'unfinished' })
    mockIsImportRunning.mockReturnValue(false)
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_OPEN_NOVEL)
    const result = await handler({}, { novelId: 'novel-1' })
    expect(result).toEqual({ success: true })
  })

  it('记录态与在途登记不一致时按在途登记裁决（重启后无在途登记即可进入）', async () => {
    mockGetNovelRecord.mockResolvedValue({ id: 'novel-1', name: '匿名小说', path: '/mock/workspace/nv-1', importState: 'importing' })
    mockIsImportRunning.mockReturnValue(false)
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_OPEN_NOVEL)
    await expect(handler({}, { novelId: 'novel-1' })).resolves.toEqual({ success: true })
  })

  it('导出请求 event 为 null 时直接进入业务流程（小说不匹配则抛不存在）', async () => {
    mockGetNovelRecord.mockResolvedValue(null)
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_EXPORT_NOVEL)
    await expect(handler(null, { novelId: 'novel-1' })).rejects.toThrow('小说不存在')
    expect(mockGetNovelIdByWebContents).not.toHaveBeenCalled()
    expect(mockShowSaveDialog).not.toHaveBeenCalled()
  })
})

describe('ensure-novel 开启小说轨', () => {
  it('成功转发 ensureNovelTrack 并广播列表刷新', async () => {
    mockGetWorkspaceRoot.mockResolvedValue('/mock/workspace')
    mockGetNovelRecord.mockResolvedValue({ id: 'novel-1', name: '书', path: '/mock/workspace/nv-1' })
    mockEnsureNovelTrack.mockResolvedValue({ created: ['正文'] })
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_ENSURE_NOVEL)
    await expect(handler({ sender: {} }, { novelId: 'novel-1' })).resolves.toEqual({ created: ['正文'] })
    expect(mockEnsureNovelTrack).toHaveBeenCalledWith('/mock/workspace/nv-1')
    expect(mockWindowManager.broadcastNovelsChanged).toHaveBeenCalled()
  })

  it('工作空间未初始化/记录缺失时拒绝', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_ENSURE_NOVEL)
    await expect(handler({ sender: {} }, { novelId: 'novel-1' })).rejects.toThrow('工作空间未初始化')
    mockGetWorkspaceRoot.mockResolvedValue('/mock/workspace')
    mockGetNovelRecord.mockResolvedValue(null)
    await expect(handler({ sender: {} }, { novelId: 'novel-1' })).rejects.toThrow('小说不存在或已从列表移除')
  })
})

describe('ensure-screenplay 开启剧本轨', () => {
  it('成功转发 ensureScreenplayTrack 并广播列表刷新', async () => {
    mockGetWorkspaceRoot.mockResolvedValue('/mock/workspace')
    mockGetNovelRecord.mockResolvedValue({ id: 'novel-1', name: '书', path: '/mock/workspace/nv-1' })
    mockEnsureScreenplayTrack.mockResolvedValue({ created: ['剧本/00-剧本设定.md'] })
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_ENSURE_SCREENPLAY)
    await expect(handler({ sender: {} }, { novelId: 'novel-1' })).resolves.toEqual({ created: ['剧本/00-剧本设定.md'] })
    expect(mockEnsureScreenplayTrack).toHaveBeenCalledWith('/mock/workspace/nv-1')
    expect(mockWindowManager.broadcastNovelsChanged).toHaveBeenCalled()
  })

  it('工作空间未初始化/记录缺失时拒绝', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_ENSURE_SCREENPLAY)
    await expect(handler({ sender: {} }, { novelId: 'novel-1' })).rejects.toThrow('工作空间未初始化')
    mockGetWorkspaceRoot.mockResolvedValue('/mock/workspace')
    mockGetNovelRecord.mockResolvedValue(null)
    await expect(handler({ sender: {} }, { novelId: 'novel-1' })).rejects.toThrow('小说不存在或已从列表移除')
  })
})

describe('create-novel 作者名校验', () => {
  const valid = { name: '新书' }

  it('书名非字符串且非缺省时拒绝（null 视同缺省，数字一类形态非法）', async () => {
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_CREATE_NOVEL)
    await expect(handler(fakeEvent, { name: 123 })).rejects.toThrow('小说名称无效')
    expect(mockCreateNovel).not.toHaveBeenCalled()
  })

  it('作者名非字符串时拒绝', async () => {
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_CREATE_NOVEL)
    await expect(handler(fakeEvent, { ...valid, author: 123 })).rejects.toThrow('作者名无效')
    expect(mockCreateNovel).not.toHaveBeenCalled()
  })

  it('作者名超过 255 上限时拒绝', async () => {
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_CREATE_NOVEL)
    // 单源文案（validateAuthorName）：超长带具体上限，入口拒绝不触达 createNovel
    await expect(handler(fakeEvent, { ...valid, author: 'x'.repeat(256) })).rejects.toThrow('作者名不能超过 255 字符')
    expect(mockCreateNovel).not.toHaveBeenCalled()
  })

  it('作者名恰好 255 上限时放行（边界）', async () => {
    const author = 'x'.repeat(255)
    const created = { id: 'n1', name: '新书', path: '/mock/workspace/新书' }
    mockCreateNovel.mockResolvedValue(created)
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_CREATE_NOVEL)
    const result = await handler(fakeEvent, { ...valid, author })
    expect(result).toEqual({ novel: created })
    expect(mockCreateNovel).toHaveBeenCalledWith('/mock/workspace', { name: '新书', author }, '/mock/app/config')
  })

  it('作者名含 NUL 字符时拒绝', async () => {
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_CREATE_NOVEL)
    await expect(handler(fakeEvent, { ...valid, author: '张\0三' })).rejects.toThrow('作者名无效')
    expect(mockCreateNovel).not.toHaveBeenCalled()
  })

  it('作者名为 null 时视同缺省，创建请求不携带 author 字段', async () => {
    const created = { id: 'n1', name: '新书', path: '/mock/workspace/新书' }
    mockCreateNovel.mockResolvedValue(created)
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_CREATE_NOVEL)
    const result = await handler(fakeEvent, { ...valid, author: null })
    expect(result).toEqual({ novel: created })
    expect(mockCreateNovel).toHaveBeenCalledWith('/mock/workspace', { name: '新书' }, '/mock/app/config')
  })

  it('作者名前后空白 trim 后透传创建', async () => {
    const created = { id: 'n1', name: '新书', path: '/mock/workspace/新书' }
    mockCreateNovel.mockResolvedValue(created)
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_CREATE_NOVEL)
    await handler(fakeEvent, { ...valid, author: ' 张三 ' })
    expect(mockCreateNovel).toHaveBeenCalledWith('/mock/workspace', { name: '新书', author: '张三' }, '/mock/app/config')
  })
})

describe('delete-novels 补充分支', () => {
  it('root 为 null 时抛出工作空间未初始化', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS)
    await expect(handler(fakeEvent, { novelIds: ['novel-1'], deleteFiles: false })).rejects.toThrow('工作空间未初始化')
    expect(mockDeleteNovels).not.toHaveBeenCalled()
  })

  it('活窗口：先 destroy 并按迁移超时等待关闭，再删盘', async () => {
    const wc = { id: 'wc-novel' }
    const win = { isDestroyed: () => false, destroy: vi.fn() }
    mockGetNovelIdByWebContents.mockReturnValue('novel-1')
    windowManagerMocks.getWebContents.mockReturnValue(wc)
    mockFromWebContents.mockReturnValue(win)
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS)
    const result = await handler(fakeEvent, { novelIds: ['novel-1'], deleteFiles: true })
    expect(result).toEqual({ deleted: ['novel-1'], failed: [] })
    expect(windowManagerMocks.getWebContents).toHaveBeenCalledWith('novel-1')
    expect(mockFromWebContents).toHaveBeenCalledWith(wc)
    expect(windowManagerMocks.waitForWindowClosed).toHaveBeenCalledWith(win, C().misc.migrationWindowCloseTimeoutMs)
    expect(win.destroy).toHaveBeenCalledOnce()
    // 先 destroy 后删盘：资源先释放，防止在途自动保存把已删目录复活
    expect(win.destroy.mock.invocationCallOrder[0]).toBeLessThan(mockDeleteNovels.mock.invocationCallOrder[0])
    expect(windowManagerMocks.closeNovelWindow).not.toHaveBeenCalled()
    expect(mockDeleteNovels).toHaveBeenCalledWith('/mock/workspace', ['novel-1'], true, '/mock/app/config')
  })

  it('窗口已销毁：回退 closeNovelWindow 且不再 destroy', async () => {
    const win = { isDestroyed: () => true, destroy: vi.fn() }
    windowManagerMocks.getWebContents.mockReturnValue({ id: 'wc-novel' })
    mockFromWebContents.mockReturnValue(win)
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS)
    const result = await handler(fakeEvent, { novelIds: ['novel-1'], deleteFiles: false })
    expect(result).toEqual({ deleted: ['novel-1'], failed: [] })
    expect(win.destroy).not.toHaveBeenCalled()
    expect(windowManagerMocks.waitForWindowClosed).not.toHaveBeenCalled()
    expect(windowManagerMocks.closeNovelWindow).toHaveBeenCalledWith('novel-1')
  })

  it('窗口未打开：getWebContents 返回 null 时不查父窗口，直接回退', async () => {
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS)
    const result = await handler(fakeEvent, { novelIds: ['novel-1'], deleteFiles: false })
    expect(result).toEqual({ deleted: ['novel-1'], failed: [] })
    expect(mockFromWebContents).not.toHaveBeenCalled()
    expect(windowManagerMocks.closeNovelWindow).toHaveBeenCalledWith('novel-1')
  })

  it('兜底关窗返回存活窗口：等待其 closed 后才删盘（防 teardown 与删盘竞态）', async () => {
    const fallbackWin = { isDestroyed: () => false }
    windowManagerMocks.closeNovelWindow.mockReturnValue(fallbackWin)
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS)
    const result = await handler(fakeEvent, { novelIds: ['novel-1'], deleteFiles: true })
    expect(result).toEqual({ deleted: ['novel-1'], failed: [] })
    expect(windowManagerMocks.waitForWindowClosed).toHaveBeenCalledWith(fallbackWin, C().misc.migrationWindowCloseTimeoutMs)
    expect(windowManagerMocks.waitForWindowClosed.mock.invocationCallOrder[0]).toBeLessThan(mockDeleteNovels.mock.invocationCallOrder[0])
  })

  it('删盘后广播列表变更（提案登记清理钩子已随审阅车道退役）', async () => {
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS)
    const result = await handler(fakeEvent, { novelIds: ['novel-1'], deleteFiles: true })
    expect(result).toEqual({ deleted: ['novel-1'], failed: [] })
    expect(mockDeleteNovels).toHaveBeenCalledWith('/mock/workspace', ['novel-1'], true, '/mock/app/config')
    expect(windowManagerMocks.broadcastNovelsChanged).toHaveBeenCalledOnce()
  })
})

describe('删除守卫（在途流水线 / 导入 / 后台会话 / 跨进程租约）', () => {
  const busyHint = C().novelListUi.deleteDialog.busyHint

  /** 活跃运行登记的最小形状：守卫只读登记表键，RunHandle 消费面在引擎，桩即可 */
  function activeEntry(novelId: string): ActiveRunEntry {
    return {
      novelId,
      runId: `run-${novelId}`,
      pipelineId: 'pipe-guard',
      isFinished: () => false,
      handle: () => ({
        runId: `run-${novelId}`,
        abort: () => undefined,
        pause: async () => false,
        status: () => 'running' as const,
        settled: async () => undefined,
      }),
      liveRun: () => undefined,
    }
  }

  beforeEach(() => {
    mockListNovelRecords.mockResolvedValue([{ ...novel }])
    mockHasForeignLiveLease.mockResolvedValue(false)
  })

  it('记录态 importing 拒绝删除：不关窗、不删盘、逐本回报中文原因（磁盘信号覆盖其它进程的在途导入）', async () => {
    mockListNovelRecords.mockResolvedValue([{ ...novel, importState: 'importing' }])
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS)
    const result = await handler(fakeEvent, { novelIds: ['novel-1'], deleteFiles: true })
    expect(result).toEqual({ deleted: [], failed: [{ novelId: 'novel-1', reason: busyHint }] })
    // busy 书不关窗（不动在途任务）、不删盘；列表广播照常（守卫不改变「逐本回报」契约）
    expect(windowManagerMocks.getWebContents).not.toHaveBeenCalled()
    expect(mockDeleteNovels).not.toHaveBeenCalled()
    expect(windowManagerMocks.broadcastNovelsChanged).toHaveBeenCalledOnce()
  })

  it('本进程在途导入登记拒绝删除', async () => {
    mockIsImportRunning.mockReturnValue(true)
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS)
    const result = await handler(fakeEvent, { novelIds: ['novel-1'], deleteFiles: true })
    expect(result).toEqual({ deleted: [], failed: [{ novelId: 'novel-1', reason: busyHint }] })
    expect(mockDeleteNovels).not.toHaveBeenCalled()
  })

  it('本进程流水线活动登记拒绝删除（run-registry 内存表）', async () => {
    const entry = activeEntry('novel-1')
    registerActiveRun(entry)
    try {
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS)
      const result = await handler(fakeEvent, { novelIds: ['novel-1'], deleteFiles: true })
      expect(result).toEqual({ deleted: [], failed: [{ novelId: 'novel-1', reason: busyHint }] })
      expect(mockDeleteNovels).not.toHaveBeenCalled()
    } finally {
      unregisterActiveRun(entry)
    }
  })

  it('无窗后台会话（backgroundCwd 登记）拒绝删除', async () => {
    windowManagerMocks.hasBackgroundCwd.mockReturnValue(true)
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS)
    const result = await handler(fakeEvent, { novelIds: ['novel-1'], deleteFiles: true })
    expect(result).toEqual({ deleted: [], failed: [{ novelId: 'novel-1', reason: busyHint }] })
    expect(mockDeleteNovels).not.toHaveBeenCalled()
  })

  it('其它进程的存活流水线租约拒绝删除（磁盘事实裁决，CLI 与桌面端可并存）', async () => {
    mockHasForeignLiveLease.mockResolvedValue(true)
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS)
    const result = await handler(fakeEvent, { novelIds: ['novel-1'], deleteFiles: true })
    expect(result).toEqual({ deleted: [], failed: [{ novelId: 'novel-1', reason: busyHint }] })
    expect(mockHasForeignLiveLease).toHaveBeenCalledWith(novel.path)
    expect(mockDeleteNovels).not.toHaveBeenCalled()
  })

  it('批量混合：busy 书跳过关窗与删盘，可删书照常删除，两类 failed 共存回报', async () => {
    const busy: NovelItem = { ...novel, id: 'novel-busy', name: '忙书', path: '/mock/workspace/nv-busy', importState: 'importing' }
    mockListNovelRecords.mockResolvedValue([{ ...novel }, busy])
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS)
    const result = await handler(fakeEvent, { novelIds: ['novel-busy', 'novel-1'], deleteFiles: true })
    expect(result).toEqual({ deleted: ['novel-1'], failed: [{ novelId: 'novel-busy', reason: busyHint }] })
    expect(mockDeleteNovels).toHaveBeenCalledWith('/mock/workspace', ['novel-1'], true, '/mock/app/config')
    // busy 书不进入关窗循环；可删书照常关窗（getWebContents 只被可删书触发）
    expect(windowManagerMocks.getWebContents).not.toHaveBeenCalledWith('novel-busy')
    expect(windowManagerMocks.closeNovelWindow).toHaveBeenCalledWith('novel-1')
  })

  it('记录缺失的书不做守卫判定，交由 deleteNovels 逐本隔离回报', async () => {
    mockListNovelRecords.mockResolvedValue([])
    mockDeleteNovels.mockResolvedValue({ deleted: [], failed: [{ novelId: 'novel-1', reason: '小说不存在' }] })
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS)
    const result = await handler(fakeEvent, { novelIds: ['novel-1'], deleteFiles: false })
    expect(result).toEqual({ deleted: [], failed: [{ novelId: 'novel-1', reason: '小说不存在' }] })
    expect(mockHasForeignLiveLease).not.toHaveBeenCalled()
    expect(mockDeleteNovels).toHaveBeenCalledWith('/mock/workspace', ['novel-1'], false, '/mock/app/config')
  })
})

describe('notification 补充分支', () => {
  it('标题非字符串时拒绝且不构造通知', async () => {
    const handler = getHandler(IPC_CHANNELS.NOTIFICATION_SHOW)
    const result = await handler(fakeEvent, { title: 123 })
    expect(result).toEqual({ success: false, reason: '通知标题无效' })
    expect(mockNotificationCtor).not.toHaveBeenCalled()
  })

  it('body 缺省时以空正文构造，close 监听器注册且可安全触发', async () => {
    const handler = getHandler(IPC_CHANNELS.NOTIFICATION_SHOW)
    const result = await handler(fakeEvent, { title: '标题' })
    expect(result).toEqual({ success: true })
    expect(mockNotificationCtor).toHaveBeenCalledWith({ title: '标题', body: '' })
    const instance = mockNotificationCtor.mock.results[0].value as { show: Mock; on: Mock }
    expect(instance.show).toHaveBeenCalledOnce()
    // 实例注册 close 监听：系统关闭通知后释放模块级持有引用（防 GC 提前关闭）
    expect(instance.on).toHaveBeenCalledWith('close', expect.any(Function))
    const closeListener = instance.on.mock.calls[0][1] as () => void
    closeListener()
  })
})

describe('collectFiles 补充分支（经 pick-external-files 驱动）', () => {
  const ROOT = '/pick-root'
  const F = (...p: string[]) => join(ROOT, ...p)

  function makeDirent(name: string, kind: 'file' | 'dir' | 'other') {
    return {
      name,
      isDirectory: () => kind === 'dir',
      isFile: () => kind === 'file',
      isBlockDevice: () => false,
      isCharacterDevice: () => false,
      isSymbolicLink: () => false,
      isFIFO: () => false,
      isSocket: () => false
    }
  }

  /** 顶层 stat 恒为目录（进入递归收集），条目文件恒为 10 字节小文件 */
  function setupStat() {
    mockStat.mockImplementation(async (p: unknown) => {
      if (String(p) === ROOT) return { isDirectory: () => true, isFile: () => false, size: 0 }
      return { isDirectory: () => false, isFile: () => true, size: 10 }
    })
  }

  async function collectFromRoot(): Promise<PickFilesResult> {
    mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: [ROOT] })
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
    // 走 files 模式验「选中目录递归收集」：file 模式按单文件契约不开目录，
    // 目录递归只在 files（导入入口）与 files 的防御分支上发生
    return await handler(fakeEvent, { pick: 'files' }) as PickFilesResult
  }

  it('文件数达上限后子目录不下钻只记一条 count_exceed，特殊条目记 unsupported_type', async () => {
    const entries = [
      ...Array.from({ length: MAX_FILE_COUNT }, (_, i) => makeDirent(`f${i}.txt`, 'file')),
      makeDirent('subdir', 'dir'),
      makeDirent('weird.link', 'other')
    ]
    mockReaddir.mockResolvedValue(entries)
    setupStat()

    const result = await collectFromRoot()

    expect(result.files).toHaveLength(MAX_FILE_COUNT)
    expect(result.skipped).toEqual([
      { path: F('subdir'), reason: 'count_exceed' },
      { path: F('weird.link'), reason: 'unsupported_type' }
    ])
    // 达上限的子目录不下钻：仅顶层目录发生一次 readdir
    expect(mockReaddir).toHaveBeenCalledTimes(1)
  })

  it('skipped 记录按上限截断，保留最先发生的记录', async () => {
    const entries = [
      ...Array.from({ length: MAX_FILE_COUNT }, (_, i) => makeDirent(`f${i}.txt`, 'file')),
      ...Array.from({ length: MAX_SKIPPED + 5 }, (_, i) => makeDirent(`w${i}.lnk`, 'other'))
    ]
    mockReaddir.mockResolvedValue(entries)
    setupStat()

    const result = await collectFromRoot()

    expect(result.files).toHaveLength(MAX_FILE_COUNT)
    expect(result.skipped).toHaveLength(MAX_SKIPPED)
    expect(result.skipped[0]).toEqual({ path: F('w0.lnk'), reason: 'unsupported_type' })
    expect(result.skipped[MAX_SKIPPED - 1]).toEqual({ path: F(`w${MAX_SKIPPED - 1}.lnk`), reason: 'unsupported_type' })
  })

  it('目录不存在（ENOENT）按空目录静默处理，不留警告痕迹', async () => {
    // collectFiles 读目录失败分支：code 为 ENOENT 视为空收集（竞态删除常见），
    // 权限等真实故障才 console.warn 留痕
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    mockReaddir.mockRejectedValue(Object.assign(new Error('gone'), { code: 'ENOENT' }))
    setupStat()

    const result = await collectFromRoot()

    expect(result.files).toEqual([])
    expect(result.skipped).toEqual([])
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('顶层选中路径 stat 失败时记入 skipped（unreadable），其余路径正常收集', async () => {
    // pick-external-files 顶层循环 catch 分支：不可访问路径与 collectFiles 同口径留痕，
    // 静默丢弃会让用户「选了但没出现」且无任何解释。
    // 走 files 模式（多选）：file 模式按单文件契约只取第一项，多路径的留痕场景在它上面不成立
    mockShowOpenDialog.mockResolvedValue({
      canceled: false,
      filePaths: ['/ok/file.txt', '/locked/file.bin']
    })
    mockStat.mockImplementation(async (p: unknown) => {
      if (String(p) === '/locked/file.bin') throw new Error('EBUSY')
      return { isDirectory: () => false, isFile: () => true, size: 100 }
    })
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
    const result = await handler(fakeEvent, { pick: 'files' }) as PickFilesResult
    expect(result.files).toEqual(['/ok/file.txt'])
    expect(result.skipped).toEqual([{ path: '/locked/file.bin', reason: 'unreadable' }])
  })
})

describe('export-novel', () => {
  /** 保存对话框选项：默认文件名为书名+归档扩展名，过滤器名与扩展名同真源 constants.json */
  const expectedDialogOptions = {
    title: '导出小说',
    defaultPath: `导出书${C().transfer.archiveExtension}`,
    filters: [{ name: C().transfer.novelFilterName, extensions: [ZIP_EXT] }]
  }

  /** 走通成功路径（可选覆盖版本解析结果），返回 handler 结果 */
  async function runExportSuccess(version?: string): Promise<unknown> {
    if (version !== undefined) mockResolveAppVersion.mockReturnValue(version)
    mockGetNovelRecord.mockResolvedValue(novel)
    mockShowSaveDialog.mockResolvedValue({ canceled: false, filePath: '/save/导出书.zip' })
    mockExportNovelArchive.mockResolvedValue({ fileCount: 7, totalBytes: 12345, skippedFiles: 0 })
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_EXPORT_NOVEL)
    return await handler(fakeEvent, { novelId: 'novel-1' })
  }

  it('拒绝无效 novelId 且不弹保存对话框', async () => {
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_EXPORT_NOVEL)
    await expect(handler(fakeEvent, { novelId: '../evil' })).rejects.toThrow('无效的小说 ID')
    expect(mockShowSaveDialog).not.toHaveBeenCalled()
  })

  it('其它小说窗口发起的导出请求被拒绝', async () => {
    mockGetNovelIdByWebContents.mockReturnValue('novel-2')
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_EXPORT_NOVEL)
    await expect(handler(fakeEvent, { novelId: 'novel-1' })).rejects.toThrow('无权操作其它小说')
    expect(mockShowSaveDialog).not.toHaveBeenCalled()
  })

  it('root 为 null 时抛出工作空间未初始化', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_EXPORT_NOVEL)
    await expect(handler(fakeEvent, { novelId: 'novel-1' })).rejects.toThrow('工作空间未初始化')
  })

  it('用户在保存对话框取消时返回 canceled 且不打包', async () => {
    mockGetNovelRecord.mockResolvedValue(novel)
    mockShowSaveDialog.mockResolvedValue({ canceled: true, filePath: '' })
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_EXPORT_NOVEL)
    const result = await handler(fakeEvent, { novelId: 'novel-1' })
    expect(result).toEqual({ canceled: true })
    expect(mockExportNovelArchive).not.toHaveBeenCalled()
    // 保存对话框挂到发起窗口（模态归属），选项来自 transfer 常量真源
    expect(mockShowSaveDialog).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }), expectedDialogOptions)
  })

  it('对话框未取消但路径为空时同样按取消处理', async () => {
    mockGetNovelRecord.mockResolvedValue(novel)
    mockShowSaveDialog.mockResolvedValue({ canceled: false, filePath: '' })
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_EXPORT_NOVEL)
    const result = await handler(fakeEvent, { novelId: 'novel-1' })
    expect(result).toEqual({ canceled: true })
    expect(mockExportNovelArchive).not.toHaveBeenCalled()
  })

  it('sender 窗口已销毁时回退无父保存对话框', async () => {
    mockFromWebContents.mockReturnValue({ id: 2, isDestroyed: () => true })
    mockGetNovelRecord.mockResolvedValue(novel)
    mockShowSaveDialog.mockResolvedValue({ canceled: true, filePath: '' })
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_EXPORT_NOVEL)
    await handler(fakeEvent, { novelId: 'novel-1' })
    expect(mockShowSaveDialog).toHaveBeenCalledWith(expectedDialogOptions)
  })

  it('找不到父窗口时回退无父保存对话框（仅传 options 单参）', async () => {
    mockFromWebContents.mockReturnValue(null)
    mockGetNovelRecord.mockResolvedValue(novel)
    mockShowSaveDialog.mockResolvedValue({ canceled: true, filePath: '' })
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_EXPORT_NOVEL)
    await handler(fakeEvent, { novelId: 'novel-1' })
    expect(mockShowSaveDialog).toHaveBeenCalledWith(expectedDialogOptions)
  })

  it('成功导出：执行进度回调、按 200ms 节流推送并返回条目数与字节数', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    const exportSender = { isDestroyed: vi.fn(() => false), send: vi.fn() }
    mockGetNovelRecord.mockResolvedValue(novel)
    mockShowSaveDialog.mockResolvedValue({ canceled: false, filePath: '/save/导出书.zip' })
    mockExportNovelArchive.mockImplementation(async (
      _novelPath: string,
      _savePath: string,
      _manifest: unknown,
      _version: string,
      onProgress: (done: number, total: number) => void
    ) => {
      onProgress(1, 7)
      nowSpy.mockReturnValue(1_100)
      onProgress(2, 7)
      nowSpy.mockReturnValue(1_200)
      onProgress(7, 7)
      return { fileCount: 7, totalBytes: 12345, skippedFiles: 0 }
    })

    try {
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_EXPORT_NOVEL)
      const result = await handler({ sender: exportSender }, { novelId: 'novel-1' })
      expect(result).toEqual({ canceled: false, success: true, path: '/save/导出书.zip', fileCount: 7, totalBytes: 12345, skippedFiles: 0 })
      expect(mockResolveAppVersion).toHaveBeenCalledOnce()
      expect(mockExportNovelArchive).toHaveBeenCalledWith(
        novel.path,
        '/save/导出书.zip',
        { name: '导出书', createdAt: '2020-01-01T00:00:00.000Z' },
        '1.2.3',
        expect.any(Function)
      )
      // 首帧立即推送；100ms 后的中间帧被节流；到 200ms 窗口后推送最新完成帧
      expect(exportSender.send.mock.calls).toEqual([
        [IPC_CHANNELS.WORKSPACE_EXPORT_PROGRESS, { novelId: 'novel-1', done: 1, total: 7 }],
        [IPC_CHANNELS.WORKSPACE_EXPORT_PROGRESS, { novelId: 'novel-1', done: 7, total: 7 }]
      ])
      expect(exportSender.isDestroyed).toHaveBeenCalledTimes(2)
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('快速完成时补发最终进度；跳过文件不进入完成分母', async () => {
    const exportSender = { isDestroyed: vi.fn(() => false), send: vi.fn() }
    mockGetNovelRecord.mockResolvedValue(novel)
    mockShowSaveDialog.mockResolvedValue({ canceled: false, filePath: '/save/导出书.zip' })
    mockExportNovelArchive.mockImplementation(async (
      _novelPath: string,
      _savePath: string,
      _manifest: unknown,
      _version: string,
      onProgress: (done: number, total: number) => void
    ) => {
      onProgress(1, 4)
      onProgress(3, 4)
      return { fileCount: 4, totalBytes: 100, skippedFiles: 2 }
    })
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_EXPORT_NOVEL)
    await handler({ sender: exportSender }, { novelId: 'novel-1' })
    expect(exportSender.send.mock.calls).toEqual([
      [IPC_CHANNELS.WORKSPACE_EXPORT_PROGRESS, { novelId: 'novel-1', done: 1, total: 4 }],
      [IPC_CHANNELS.WORKSPACE_EXPORT_PROGRESS, { novelId: 'novel-1', done: 4, total: 4 }],
    ])
  })

  it('同书导出进行中拒绝第二次请求，首次完成后释放在途锁', async () => {
    type ArchiveResult = { fileCount: number; totalBytes: number; skippedFiles: number }
    const archiveResult: ArchiveResult = { fileCount: 7, totalBytes: 12345, skippedFiles: 0 }
    let finishFirst!: (result: ArchiveResult) => void
    const firstResult = new Promise<ArchiveResult>(resolve => { finishFirst = resolve })
    mockGetNovelRecord.mockResolvedValue(novel)
    mockShowSaveDialog.mockResolvedValue({ canceled: false, filePath: '/save/导出书.zip' })
    mockExportNovelArchive
      .mockReturnValueOnce(firstResult)
      .mockResolvedValueOnce(archiveResult)
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_EXPORT_NOVEL)

    const pendingExport = handler(fakeEvent, { novelId: 'novel-1' })
    await vi.waitFor(() => expect(mockExportNovelArchive).toHaveBeenCalledTimes(1))
    await expect(handler(fakeEvent, { novelId: 'novel-1' })).rejects.toThrow('该小说正在导出中，请等待本次导出完成后再试')
    expect(mockExportNovelArchive).toHaveBeenCalledTimes(1)

    finishFirst(archiveResult)
    await expect(pendingExport).resolves.toEqual({
      canceled: false,
      success: true,
      path: '/save/导出书.zip',
      fileCount: 7,
      totalBytes: 12345,
      skippedFiles: 0
    })
    await expect(handler(fakeEvent, { novelId: 'novel-1' })).resolves.toEqual({
      canceled: false,
      success: true,
      path: '/save/导出书.zip',
      fileCount: 7,
      totalBytes: 12345,
      skippedFiles: 0
    })
    expect(mockExportNovelArchive).toHaveBeenCalledTimes(2)
  })

  it('版本解析回退占位值时清单版本如实为 0.0.0（不谎报版本）', async () => {
    await runExportSuccess('0.0.0')
    expect(mockExportNovelArchive).toHaveBeenLastCalledWith(
      novel.path, '/save/导出书.zip', { name: '导出书', createdAt: novel.createdAt }, '0.0.0', expect.any(Function)
    )
  })
})

describe('import-novel', () => {
  it('root 为 null 时抛出工作空间未初始化', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_IMPORT_NOVEL)
    await expect(handler(fakeEvent)).rejects.toThrow('工作空间未初始化')
    expect(mockShowOpenDialog).not.toHaveBeenCalled()
  })

  it('对话框取消时返回 canceled 且不解析归档', async () => {
    mockShowOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] })
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_IMPORT_NOVEL)
    const result = await handler(fakeEvent)
    expect(result).toEqual({ canceled: true })
    expect(mockImportNovelArchive).not.toHaveBeenCalled()
    expect(mockShowOpenDialog).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }), {
      title: '导入小说',
      properties: ['openFile'],
      filters: [{ name: C().transfer.novelFilterName, extensions: [ZIP_EXT] }]
    })
  })

  it('对话框未取消但未选择文件时同样按取消处理', async () => {
    mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: [] })
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_IMPORT_NOVEL)
    const result = await handler(fakeEvent)
    expect(result).toEqual({ canceled: true })
    expect(mockImportNovelArchive).not.toHaveBeenCalled()
  })

  it('成功导入：以 manifest createdAt 注册小说记录并广播刷新', async () => {
    const imported = {
      id: 'nv-imported1',
      name: '导入书',
      novelDir: '/mock/workspace/nv-imported1',
      manifest: { novel: { name: '导入书', createdAt: '2020-01-01T00:00:00.000Z' } },
      renamedFrom: '原名'
    }
    mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/downloads/导入书.zip'] })
    mockImportNovelArchive.mockResolvedValue(imported)
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_IMPORT_NOVEL)
    const result = await handler(fakeEvent)
    expect(mockImportNovelArchive).toHaveBeenCalledWith('/downloads/导入书.zip', '/mock/workspace')
    const expectedNovel = {
      id: 'nv-imported1',
      name: '导入书',
      path: '/mock/workspace/nv-imported1',
      createdAt: '2020-01-01T00:00:00.000Z',
      lastOpenedAt: null,
      chapterCount: 0
    }
    expect(mockUpsertNovelRecord).toHaveBeenCalledWith(expectedNovel, '/mock/app/config')
    expect(windowManagerMocks.broadcastNovelsChanged).toHaveBeenCalledOnce()
    expect(result).toEqual({ canceled: false, success: true, novel: expectedNovel, renamedFrom: '原名' })
  })

  it('manifest 缺失 createdAt 时回退导入时刻，renamedFrom 为 null 原样返回', async () => {
    const before = Date.now()
    mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/downloads/p.zip'] })
    mockImportNovelArchive.mockResolvedValue({
      id: 'nv-imported2',
      name: '导入书',
      novelDir: '/mock/workspace/nv-imported2',
      manifest: {},
      renamedFrom: null
    })
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_IMPORT_NOVEL)
    const result = await handler(fakeEvent) as { canceled: boolean; success: boolean; novel: NovelItem; renamedFrom: string | null }
    expect(result.canceled).toBe(false)
    expect(result.success).toBe(true)
    expect(result.renamedFrom).toBeNull()
    // 回退值为导入时刻的 ISO-8601 串
    expect(result.novel.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    const created = Date.parse(result.novel.createdAt)
    expect(created).toBeGreaterThanOrEqual(before - 1000)
    expect(created).toBeLessThanOrEqual(Date.now() + 1000)
    expect(mockUpsertNovelRecord).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'nv-imported2', createdAt: result.novel.createdAt }),
      '/mock/app/config'
    )
  })

  it.each(['', '  ', 'not-a-date', '垃圾串', '2020-13-45T99:99:99Z'])(
    'manifest createdAt 非法（%j：空串/不可 Date.parse）回退导入时刻，垃圾串不入记录',
    async (bad) => {
      const before = Date.now()
      mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/downloads/p.zip'] })
      mockImportNovelArchive.mockResolvedValue({
        id: 'nv-imported3',
        name: '导入书',
        novelDir: '/mock/workspace/nv-imported3',
        manifest: { novel: { name: '导入书', createdAt: bad } },
        renamedFrom: null
      })
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_IMPORT_NOVEL)
      const result = await handler(fakeEvent) as { novel: NovelItem }
      expect(result.novel.createdAt).not.toBe(bad)
      // listNovels 排序依赖 createdAt localeCompare：回退值必须是可解析的 ISO-8601 导入时刻
      const created = Date.parse(result.novel.createdAt)
      expect(Number.isNaN(created)).toBe(false)
      expect(created).toBeGreaterThanOrEqual(before - 1000)
      expect(created).toBeLessThanOrEqual(Date.now() + 1000)
      expect(mockUpsertNovelRecord).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'nv-imported3', createdAt: result.novel.createdAt }),
        '/mock/app/config'
      )
    }
  )

  it('manifest author 合法时经 validateAuthorName trim 后落记录', async () => {
    mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/downloads/p.zip'] })
    mockImportNovelArchive.mockResolvedValue({
      id: 'nv-imported4',
      name: '导入书',
      novelDir: '/mock/workspace/nv-imported4',
      manifest: { novel: { name: '导入书', createdAt: '2020-01-01T00:00:00.000Z', author: '  墨客  ' } },
      renamedFrom: null
    })
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_IMPORT_NOVEL)
    const result = await handler(fakeEvent) as { novel: NovelItem }
    expect(result.novel.author).toBe('墨客')
    expect(mockUpsertNovelRecord).toHaveBeenCalledWith(
      expect.objectContaining({ author: '墨客' }),
      '/mock/app/config'
    )
  })

  it.each([
    ['内嵌 NUL', 'evil\0name'],
    ['超长', 'x'.repeat(C().validation.authorNameMaxLength + 1)]
  ])('manifest author 非法（%s）：与建书路径同口径拒绝入记录，回退不设字段（导入不失败）', async (_label, badAuthor) => {
    mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/downloads/p.zip'] })
    mockImportNovelArchive.mockResolvedValue({
      id: 'nv-imported5',
      name: '导入书',
      novelDir: '/mock/workspace/nv-imported5',
      manifest: { novel: { name: '导入书', createdAt: '2020-01-01T00:00:00.000Z', author: badAuthor } },
      renamedFrom: null
    })
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_IMPORT_NOVEL)
    const result = await handler(fakeEvent) as { novel: NovelItem }
    // 恶意串不得透传列表页渲染：author 字段整体不落（消费方回退全局默认作者名）
    expect(result.novel).not.toHaveProperty('author')
    expect(mockUpsertNovelRecord).toHaveBeenCalledWith(
      expect.not.objectContaining({ author: expect.anything() }),
      '/mock/app/config'
    )
  })

  it('注册失败：清理已解包目录后原样上抛，不广播列表变更', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'inkmind-ws-import-'))
    const novelDir = join(workDir, 'nv-imported6')
    await mkdir(novelDir, { recursive: true })
    try {
      mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/downloads/p.zip'] })
      mockImportNovelArchive.mockResolvedValue({
        id: 'nv-imported6',
        name: '导入书',
        novelDir,
        manifest: { novel: { name: '导入书' } },
        renamedFrom: null
      })
      mockUpsertNovelRecord.mockRejectedValue(new Error('记录写入失败'))
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_IMPORT_NOVEL)
      await expect(handler(fakeEvent)).rejects.toThrow('记录写入失败')
      // 半截目录不得留在工作空间：解包产物随注册失败一并清理
      expect(existsSync(novelDir)).toBe(false)
      expect(windowManagerMocks.broadcastNovelsChanged).not.toHaveBeenCalled()
    } finally {
      await rmWithRetry(workDir)
    }
  })

  it('解包目录清理本身失败：仍上抛原始注册失败原因（不掩盖根因）', async () => {
    mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/downloads/p.zip'] })
    mockImportNovelArchive.mockResolvedValue({
      id: 'nv-imported7',
      name: '导入书',
      novelDir: '/mock/workspace/nv-imported7',
      manifest: { novel: { name: '导入书' } },
      renamedFrom: null
    })
    mockUpsertNovelRecord.mockRejectedValue(new Error('记录写入失败'))
    rmFailure.current = new Error('目录被占用，无法清理')
    try {
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_IMPORT_NOVEL)
      await expect(handler(fakeEvent)).rejects.toThrow('记录写入失败')
    } finally {
      rmFailure.current = null
    }
  })
})

describe('update-novel-meta / get-novel', () => {
  it('更新书名与作者：patch 透传存储层、广播刷新并同步窗口标题', async () => {
    const updated = { ...novel, name: '新书名', author: '墨客' }
    mockUpdateNovelMeta.mockResolvedValue(updated)
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_UPDATE_NOVEL_META)
    const result = await handler(fakeEvent, { novelId: 'novel-1', name: '新书名', author: '墨客' })
    expect(result).toEqual({ novel: updated })
    expect(mockUpdateNovelMeta).toHaveBeenCalledWith('/mock/workspace', 'novel-1', { name: '新书名', author: '墨客' }, '/mock/app/config')
    expect(windowManagerMocks.broadcastNovelsChanged).toHaveBeenCalledOnce()
    expect(windowManagerMocks.updateNovelWindowTitle).toHaveBeenCalledWith('novel-1', '新书名')
  })

  it('只改作者：patch 不含书名，不触达窗口标题同步', async () => {
    const updated = { ...novel, author: '墨客' }
    mockUpdateNovelMeta.mockResolvedValue(updated)
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_UPDATE_NOVEL_META)
    const result = await handler(fakeEvent, { novelId: 'novel-1', author: '墨客' })
    expect(result).toEqual({ novel: updated })
    expect(mockUpdateNovelMeta).toHaveBeenCalledWith('/mock/workspace', 'novel-1', { author: '墨客' }, '/mock/app/config')
    expect(windowManagerMocks.updateNovelWindowTitle).not.toHaveBeenCalled()
  })

  it('null 视同缺省跳过该字段；非字符串/非对象入参被拒', async () => {
    const updated = { ...novel }
    mockUpdateNovelMeta.mockResolvedValue(updated)
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_UPDATE_NOVEL_META)
    await expect(handler(fakeEvent, { novelId: 'novel-1', name: null, author: null })).resolves.toEqual({ novel: updated })
    expect(mockUpdateNovelMeta).toHaveBeenCalledWith('/mock/workspace', 'novel-1', {}, '/mock/app/config')
    await expect(handler(fakeEvent, { novelId: 'novel-1', name: 42 })).rejects.toThrow('小说名称无效')
    await expect(handler(fakeEvent, { novelId: 'novel-1', author: 42 })).rejects.toThrow('作者名无效')
    // 非记录入参先被 requireNovelId 的 requireRecord 拦下（'参数无效'）
    await expect(handler(fakeEvent, 'not-a-record')).rejects.toThrow('参数无效')
  })

  it('工作空间未初始化时拒绝更新', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_UPDATE_NOVEL_META)
    await expect(handler(fakeEvent, { novelId: 'novel-1', name: 'x' })).rejects.toThrow('工作空间未初始化')
    expect(mockUpdateNovelMeta).not.toHaveBeenCalled()
  })

  it('get-novel：记录不存在返回 null，存在时透传记录', async () => {
    mockGetNovelRecord.mockResolvedValue(null)
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_GET_NOVEL)
    await expect(handler(fakeEvent, { novelId: 'ghost' })).resolves.toEqual({ novel: null })
    mockGetNovelRecord.mockResolvedValue(novel)
    await expect(handler(fakeEvent, { novelId: 'novel-1' })).resolves.toEqual({ novel })
    expect(mockGetNovelRecord).toHaveBeenLastCalledWith('/mock/workspace', 'novel-1', '/mock/app/config')
    // 工作空间未初始化：返回 null 记录而非抛错（渲染层回退占位名）
    mockGetWorkspaceRoot.mockResolvedValue(null)
    await expect(handler(fakeEvent, { novelId: 'novel-1' })).resolves.toEqual({ novel: null })
  })
})

