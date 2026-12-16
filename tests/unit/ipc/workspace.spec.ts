/**
 * 01-workspace IPC 处理器单元测试
 *
 * 覆盖：
 * - requireNovelId / requireRecord 参数校验
 * - collectFiles 递归收集（不导出，经注册后的 pick-external-files handler 驱动）
 * - 所有 IPC 处理器注册和回调
 * - 错误路径：无 root、无效数据、路径遍历
 */
import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest'

// 注册的 handler 存储
const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())

// Notification 构造器与 isSupported 均为 hoisted mock：A22 前置门控用例需切换 isSupported 返回值
const { mockNotificationCtor, mockNotificationIsSupported } = vi.hoisted(() => ({
  // 注意：箭头函数不可被 new 调用，必须用普通函数表达式返回实例
  mockNotificationCtor: vi.fn(function (this: unknown) { return { show: vi.fn(), on: vi.fn() } }),
  mockNotificationIsSupported: vi.fn(() => true)
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    })
  },
  dialog: {
    showOpenDialog: vi.fn()
  },
  // fromWebContents 返回存活假窗口：pick-* handler 经 event.sender 定位父窗口（dialog 模态挂父窗）；
  // 回退分支（sender 窗口已销毁→无父对话框）由「父窗口已销毁」用例单独钉住
  BrowserWindow: { fromWebContents: vi.fn(() => ({ id: 1, isDestroyed: () => false })) },
  Notification: Object.assign(mockNotificationCtor, { isSupported: mockNotificationIsSupported })
}))

const { mockGetWorkspaceRoot, mockGetAppConfigPath, mockListNovels, mockGetNovelRecord, mockCreateNovel, mockDeleteNovels, mockAdoptUnregisteredNovels } = vi.hoisted(() => ({
  mockGetWorkspaceRoot: vi.fn(),
  mockGetAppConfigPath: vi.fn(() => '/mock/app/config'),
  mockListNovels: vi.fn(),
  mockGetNovelRecord: vi.fn(),
  mockCreateNovel: vi.fn(),
  mockDeleteNovels: vi.fn(),
  mockAdoptUnregisteredNovels: vi.fn()
}))

const { mockCreatePipelineFromTemplate } = vi.hoisted(() => ({
  mockCreatePipelineFromTemplate: vi.fn()
}))

const { mockIssueContextSelectionTicket, mockIssueNativeSelectionTicket, mockClearTaskReadAuthorizationForNovel } = vi.hoisted(() => ({
  mockIssueContextSelectionTicket: vi.fn(),
  mockIssueNativeSelectionTicket: vi.fn(),
  mockClearTaskReadAuthorizationForNovel: vi.fn()
}))

vi.mock('../../../src/main/agent/task-read-grant.js', async (importOriginal) => ({
  // importOriginal 兜底：保留真实 rawPath / isContextPathApproved 等纯函数导出（词法围栏与审批预检按真实实现校验），
  // 仅替换票据签发与生命周期清理三类数据操作
  ...(await importOriginal<typeof import('../../../src/main/agent/task-read-grant.js')>()),
  issueContextSelectionTicket: mockIssueContextSelectionTicket,
  issueNativeSelectionTicket: mockIssueNativeSelectionTicket,
  clearTaskReadAuthorizationForNovel: mockClearTaskReadAuthorizationForNovel
}))

vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: mockGetWorkspaceRoot,
  getAppConfigPath: mockGetAppConfigPath,
  adoptUnregisteredNovels: mockAdoptUnregisteredNovels
}))

// importOriginal 兜底：保留真实的 PATH_TRAVERSAL 导出（workspace.ts 校验依赖），仅替换数据操作函数
vi.mock('../../../src/main/fs/novel-ops.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/main/fs/novel-ops.js')>()),
  listNovels: mockListNovels,
  getNovelRecord: mockGetNovelRecord,
  createNovel: mockCreateNovel,
  deleteNovels: mockDeleteNovels
}))

// 仅拦截 readdir/stat，其余委托真实实现（参照 pipeline-store.spec 的 importOriginal 兜底模式）
vi.mock('node:fs/promises', async (importOriginal) => {
  const mod = await importOriginal<typeof fsPromises>()
  return { ...mod, readdir: vi.fn(), stat: vi.fn() }
})

// 模板初始化：仅钉住建书 handler 的转发口径，模板自身的查找与留痕由 pipeline/template-store.spec.ts 覆盖
vi.mock('../../../src/main/pipeline/template-store.js', () => ({
  createPipelineFromTemplate: mockCreatePipelineFromTemplate,
}))

const { mockWriteLog } = vi.hoisted(() => ({ mockWriteLog: vi.fn() }))
vi.mock('../../../src/main/logger.js', () => ({ writeLog: mockWriteLog }))

import { BrowserWindow, dialog, Notification } from 'electron'
import { C } from '../../../src/shared/app-config'
import { registerWorkspaceIpc } from '../../../src/main/ipc/workspace.js'
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type * as fsPromises from 'node:fs/promises'
import type { WindowManager } from '../../../src/main/window-manager.js'

// IPC 通道名与外部文件选择约束（与被测 main/ipc/workspace.js 同源 defaults/constants.json；setup 已填充出厂常量）
const IPC_CHANNELS = C().ipcChannels
const MAX_DEPTH = C().limits.externalPickMaxDepth
const MAX_FILE_COUNT = C().limits.externalPickMaxFileCount
const MAX_FILE_SIZE = C().limits.externalPickMaxFileSize

// 与 vi.mock('node:fs/promises') / vi.mock('electron') 对应的 mock 别名
const mockReaddir = readdir as unknown as Mock
const mockStat = stat as unknown as Mock
const mockShowOpenDialog = dialog.showOpenDialog as unknown as Mock
const mockNotification = Notification as unknown as Mock
/** 假 IPC 事件：pick-* handler 经 event.sender 定位父窗口（BrowserWindow.fromWebContents） */
const fakeEvent = { sender: {} }

const mockGetNovelIdByWebContents = vi.fn<(sender: unknown) => string | null>()

const mockWindowManager = {
  closeNovelWindow: vi.fn(),
  openNovelWindow: vi.fn(),
  showListWindow: vi.fn(),
  showSettingsWindow: vi.fn(),
  getWebContents: vi.fn(() => null),
  getNovelCwd: vi.fn(() => null),
  broadcastNovelsChanged: vi.fn(),
  getNovelIdByWebContents: mockGetNovelIdByWebContents,
  onNovelWindowClosed: vi.fn()
} as unknown as WindowManager

function getHandler(channel: string): (...args: unknown[]) => unknown {
  const h = handlers.get(channel)
  if (!h) throw new Error(`Handler not found for channel: ${channel}`)
  return h
}

/** workspace:pick-external-files 返回结构（对齐实现 { files, directories, skipped }：
 *  files=逐个文件，directories=目录本身（清单单位是文件夹）） */
interface PickFilesResult {
  files: string[]
  directories: string[]
  skipped: Array<{ path: string; reason: string }>
}

describe('registerWorkspaceIpc', () => {
  beforeEach(() => {
    handlers.clear()
    // resetAllMocks 连同 mockReturnValue/mockResolvedValue 实现一并清除，避免跨用例泄漏；
    // vi.fn(impl) 形式的原始实现（如 mockGetAppConfigPath）在 reset 后自动恢复
    vi.resetAllMocks()
    mockGetWorkspaceRoot.mockResolvedValue('/mock/workspace')
    mockGetNovelIdByWebContents.mockReturnValue(null)
    registerWorkspaceIpc(mockWindowManager)
  })

  describe('requireNovelId 参数校验', () => {
    it('应该拒绝 null 数据', () => {
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS)
      return expect(handler(fakeEvent, null)).rejects.toThrow('删除小说参数无效')
    })

    it('应该拒绝 undefined 数据', () => {
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS)
      return expect(handler(fakeEvent, undefined)).rejects.toThrow('删除小说参数无效')
    })

    it('拒绝缺少 novelIds 的删除请求', async () => {
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS)
      await expect(handler(fakeEvent, {})).rejects.toThrow('小说 ID 列表无效')
    })

    it('接受完整合法删除请求（批量形）', async () => {
      mockDeleteNovels.mockResolvedValue({ deleted: ['valid-id'], failed: [] })
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS)
      const result = await handler(fakeEvent, { novelIds: ['valid-id'], deleteFiles: false })
      expect(result).toEqual({ deleted: ['valid-id'], failed: [] })
    })

    it('novelIds 为空数组时拒绝（空批次恒为调用方契约违约）', async () => {
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS)
      await expect(handler(fakeEvent, { novelIds: [], deleteFiles: false })).rejects.toThrow('小说 ID 列表无效')
    })

    it('novelIds 条数超上限时拒绝', async () => {
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS)
      const tooMany = Array.from({ length: C().validation.maxNovelIdsPerDelete + 1 }, (_, i) => `nv-${i}`)
      await expect(handler(fakeEvent, { novelIds: tooMany, deleteFiles: false })).rejects.toThrow('小说 ID 列表无效')
    })

    it('novelIds 含非字符串项时拒绝', async () => {
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS)
      await expect(handler(fakeEvent, { novelIds: ['ok', 7], deleteFiles: false })).rejects.toThrow('小说 ID 列表无效')
    })

    it('ID 语义校验不在入口：路径遍历/反斜杠 ID 原样下发，由 novel-ops 逐本隔离为 failed', async () => {
      // 入口只裁形态与数量（requireStringArray）；语义裁决单一真源是 novel-ops.validateNovelId，
      // 它在碰磁盘前逐本校验并把失败写进报告。handler 自身不经手该 ID 拼路径（只按注册表关窗）
      const report = { deleted: [], failed: [{ novelId: '../../etc/passwd', reason: '无效的小说 ID' }] }
      mockDeleteNovels.mockResolvedValue(report)
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS)

      const result = await handler(fakeEvent, { novelIds: ['../../etc/passwd', 'evil\\path'], deleteFiles: true })

      expect(mockDeleteNovels).toHaveBeenCalledWith('/mock/workspace', ['../../etc/passwd', 'evil\\path'], true, '/mock/app/config')
      // 守卫编排层会新建报告对象合并失败项，不再透传 mock 的同一实例：按值断言同一契约
      expect(result).toStrictEqual(report)
    })
  })

  describe('list novels', () => {
    it('应该注册 workspace:list-novels handler', () => {
      expect(handlers.has(IPC_CHANNELS.WORKSPACE_LIST_NOVELS)).toBe(true)
    })

    it('root 为 null 时返回空列表', async () => {
      mockGetWorkspaceRoot.mockResolvedValue(null)
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_LIST_NOVELS)
      const result = await handler(fakeEvent)
      expect(result).toEqual({ novels: [] })
    })

    it('root 存在时返回小说列表', async () => {
      const novels = [{ id: '1', name: 'test' }]
      mockListNovels.mockResolvedValue(novels)
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_LIST_NOVELS)
      const result = await handler(fakeEvent)
      expect(result).toEqual({ novels })
      expect(mockListNovels).toHaveBeenCalledWith('/mock/workspace', '/mock/app/config')
    })
  })

  describe('create novel', () => {
    it('root 为 null 时抛出异常', async () => {
      mockGetWorkspaceRoot.mockResolvedValue(null)
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_CREATE_NOVEL)
      await expect(handler(fakeEvent, { name: 'test' })).rejects.toThrow('工作空间未初始化')
    })

    it('成功创建小说', async () => {
      const novel = { id: '1', name: 'test', path: '/mock/workspace/test' }
      mockCreateNovel.mockResolvedValue(novel)
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_CREATE_NOVEL)
      const result = await handler(fakeEvent, { name: 'test' })
      expect(result).toEqual({ novel })
      expect(mockCreateNovel).toHaveBeenCalledWith('/mock/workspace', { name: 'test' }, '/mock/app/config')
    })

    it('data 非记录时拒绝', async () => {
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_CREATE_NOVEL)
      await expect(handler(fakeEvent, 'not-a-record')).rejects.toThrow('创建作品参数无效')
    })

    it('name 缺失或空白时原样透传（书号解耦：占位名回退在 novel-ops 展示名校验层）', async () => {
      const novel = { id: 'nv-1', name: '未命名小说', path: '/mock/workspace/nv-1' }
      mockCreateNovel.mockResolvedValue(novel)
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_CREATE_NOVEL)
      const result = await handler(fakeEvent, {})
      expect(result).toEqual({ novel })
      expect(mockCreateNovel).toHaveBeenCalledWith('/mock/workspace', {}, '/mock/app/config')
    })

    it('templateId 非字符串时拒绝', async () => {
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_CREATE_NOVEL)
      await expect(handler(fakeEvent, { name: 'test', templateId: 42 })).rejects.toThrow('流水线模板无效')
    })

    it('templateId 非空时建书后按该模板初始化一条流水线', async () => {
      const novel = { id: 'nv-2', name: 'test', path: '/mock/workspace/nv-2' }
      mockCreateNovel.mockResolvedValue(novel)
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_CREATE_NOVEL)
      const result = await handler(fakeEvent, { name: 'test', templateId: 'blank-skeleton' })
      expect(result).toEqual({ novel })
      expect(mockCreatePipelineFromTemplate).toHaveBeenCalledWith(
        '/mock/workspace/nv-2', join('/mock/workspace', '.inkmind'), 'nv-2', 'test', 'blank-skeleton',
      )
    })

    it('templateId 缺省或空白串时不初始化流水线（只建空书）', async () => {
      const novel = { id: 'nv-3', name: 'test', path: '/mock/workspace/nv-3' }
      mockCreateNovel.mockResolvedValue(novel)
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_CREATE_NOVEL)
      await handler(fakeEvent, { name: 'test' })
      await handler(fakeEvent, { name: 'test', templateId: '' })
      expect(mockCreatePipelineFromTemplate).not.toHaveBeenCalled()
    })

    it('模板落地失败降级为告警：书照常建成、列表照常刷新（不留幽灵书）', async () => {
      const novel = { id: 'nv-4', name: 'test', path: '/mock/workspace/nv-4' }
      mockCreateNovel.mockResolvedValue(novel)
      mockCreatePipelineFromTemplate.mockRejectedValueOnce(new Error('模板引用的代理已删除'))
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_CREATE_NOVEL)
      const result = await handler(fakeEvent, { name: 'test', templateId: 'tpl-x' })
      // 建书本身已成功：模板失败不得把它变成失败请求，也不得跳过列表刷新
      expect(result).toEqual({ novel })
      expect(mockWriteLog).toHaveBeenCalledWith('warn', 'workspace', expect.stringContaining('建书模板初始化失败'))
      expect(mockWindowManager.broadcastNovelsChanged).toHaveBeenCalled()
    })
  })

  describe('delete novels', () => {
    it('删除时关闭窗口并调用 deleteNovels', async () => {
      mockDeleteNovels.mockResolvedValue({ deleted: ['test-id'], failed: [] })
      const data = { novelIds: ['test-id'], deleteFiles: true }
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS)
      const result = await handler(fakeEvent, data)
      expect(result).toEqual({ deleted: ['test-id'], failed: [] })
      expect(mockWindowManager.closeNovelWindow).toHaveBeenCalledWith('test-id')
      expect(mockDeleteNovels).toHaveBeenCalledWith('/mock/workspace', ['test-id'], true, '/mock/app/config')
    })

    it('批量删除逐本关窗后统一交给 novel-ops（原样透传逐本报告）', async () => {
      const report = { deleted: ['a', 'b'], failed: [{ novelId: 'c', reason: '小说不存在' }] }
      mockDeleteNovels.mockResolvedValue(report)
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS)
      const result = await handler(fakeEvent, { novelIds: ['a', 'b', 'c'], deleteFiles: false })
      expect(mockWindowManager.closeNovelWindow).toHaveBeenCalledTimes(3)
      expect(result).toEqual(report)
    })

    it('deleteFiles 非布尔时拒绝', async () => {
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS)
      await expect(handler(fakeEvent, { novelIds: ['test-id'], deleteFiles: 1 })).rejects.toThrow('删除选项无效')
    })

    it('逐本归属校验：任一 ID 越权即整批拒绝且不删盘', async () => {
      mockGetNovelIdByWebContents.mockReturnValue('other-novel')
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS)
      await expect(handler({ sender: { id: 'wc-1' } }, { novelIds: ['test-id'], deleteFiles: false }))
        .rejects.toThrow('无权操作其它小说')
      expect(mockDeleteNovels).not.toHaveBeenCalled()
    })
  })

  describe('scan novels', () => {
    it('root 为 null 时拒绝', async () => {
      mockGetWorkspaceRoot.mockResolvedValue(null)
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_SCAN_NOVELS)
      await expect(handler(fakeEvent)).rejects.toThrow('工作空间未初始化')
      expect(mockAdoptUnregisteredNovels).not.toHaveBeenCalled()
    })

    it('收编到新书时广播列表变更并回传条目', async () => {
      const adopted = [{ id: 'nv-1', name: '找回的书' }]
      mockAdoptUnregisteredNovels.mockResolvedValue(adopted)
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_SCAN_NOVELS)
      const result = await handler(fakeEvent)
      expect(result).toEqual({ adopted })
      expect(mockAdoptUnregisteredNovels).toHaveBeenCalledWith('/mock/workspace')
      expect(mockWindowManager.broadcastNovelsChanged).toHaveBeenCalledTimes(1)
    })

    it('零新增时不广播（列表无须重渲染）', async () => {
      mockAdoptUnregisteredNovels.mockResolvedValue([])
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_SCAN_NOVELS)
      const result = await handler(fakeEvent)
      expect(result).toEqual({ adopted: [] })
      expect(mockWindowManager.broadcastNovelsChanged).not.toHaveBeenCalled()
    })
  })

  describe('open novel', () => {
    it('root 为 null 时抛出异常', async () => {
      mockGetWorkspaceRoot.mockResolvedValue(null)
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_OPEN_NOVEL)
      await expect(handler(fakeEvent, { novelId: 'test-id' })).rejects.toThrow('工作空间未初始化')
    })

    it('小说不存在时抛出异常', async () => {
      mockGetNovelRecord.mockResolvedValue(null)
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_OPEN_NOVEL)
      await expect(handler(fakeEvent, { novelId: 'nonexistent' })).rejects.toThrow('小说不存在')
    })

    it('成功打开小说', async () => {
      const novel = { id: 'test-id', name: 'Test Novel', path: '/path' }
      mockGetNovelRecord.mockResolvedValue(novel)
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_OPEN_NOVEL)
      const result = await handler(fakeEvent, { novelId: 'test-id' })
      expect(result).toEqual({ success: true })
      expect(mockWindowManager.openNovelWindow).toHaveBeenCalledWith('test-id', 'Test Novel', '/path')
    })
  })

  describe('show list', () => {
    it('应该调用 showListWindow', async () => {
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_SHOW_LIST)
      const result = await handler(fakeEvent)
      expect(result).toEqual({ success: true })
      expect(mockWindowManager.showListWindow).toHaveBeenCalled()
    })
  })

  describe('show settings', () => {
    it('应该调用 showSettingsWindow', async () => {
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_SHOW_SETTINGS)
      const result = await handler(fakeEvent)
      expect(result).toEqual({ success: true })
      expect(mockWindowManager.showSettingsWindow).toHaveBeenCalled()
    })
  })

  describe('get path', () => {
    it('应该返回工作空间路径', async () => {
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_GET_PATH)
      const result = await handler(fakeEvent)
      expect(result).toEqual({ path: '/mock/workspace' })
    })

    it('root 为 null 时返回 { path: null }', async () => {
      // renderer 侧以 result?.path || '' 消费该契约：null 分支必须钉住
      mockGetWorkspaceRoot.mockResolvedValue(null)
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_GET_PATH)
      const result = await handler(fakeEvent)
      expect(result).toEqual({ path: null })
    })
  })

  describe('pick directory', () => {
    it('用户取消选择时返回 null', async () => {
      mockShowOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] })
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_DIRECTORY)
      const result = await handler(fakeEvent)
      expect(result).toEqual({ path: null })
    })

    it('空文件路径时返回 null', async () => {
      mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: [] })
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_DIRECTORY)
      const result = await handler(fakeEvent)
      expect(result).toEqual({ path: null })
    })

    it('选择目录后返回路径', async () => {
      mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/selected/dir'] })
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_DIRECTORY)
      const result = await handler(fakeEvent)
      expect(result).toEqual({ path: '/selected/dir' })
    })

    it('应该使用正确的对话框属性', async () => {
      mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/path'] })
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_DIRECTORY)
      await handler(fakeEvent)
      expect(dialog.showOpenDialog).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }), {
        properties: ['openDirectory', 'createDirectory']
      })
    })

    it('父窗口已销毁时回退无父对话框', async () => {
      ;(BrowserWindow.fromWebContents as unknown as Mock).mockReturnValueOnce({ id: 2, isDestroyed: () => true })
      mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/selected/dir'] })
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_DIRECTORY)
      const result = await handler(fakeEvent)
      expect(result).toEqual({ path: '/selected/dir' })
      expect(dialog.showOpenDialog).toHaveBeenCalledWith({
        properties: ['openDirectory', 'createDirectory']
      })
    })
  })

  describe('pick external files', () => {
    it('用户取消选择时返回空', async () => {
      mockShowOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] })
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
      const result = await handler(fakeEvent)
      expect(result).toEqual({ files: [], directories: [], skipped: [] })
    })

    it('缺省 file 模式：只给「选一个文件」——不开目录、不开多选', async () => {
      mockShowOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] })
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
      await handler(fakeEvent)
      // 挂载的是「一份参考稿」：开目录会在对话框背后静默递归收编整棵子树，
      // 开多选让「一次加几份参考」不可预期（顺序与取舍不可见）
      expect(dialog.showOpenDialog).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }), {
        properties: ['openFile']
      })
    })

    it('file 模式显式传入与缺省同口径（调用方写不写 pick 结果一致）', async () => {
      mockShowOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] })
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
      await handler(fakeEvent, { pick: 'file' })
      expect(dialog.showOpenDialog).toHaveBeenLastCalledWith(expect.anything(), { properties: ['openFile'] })
    })

    it('选择文件后返回文件列表', async () => {
      mockShowOpenDialog.mockResolvedValue({
        canceled: false,
        filePaths: ['/fake/test/file.txt']
      })
      mockStat.mockResolvedValue({ isDirectory: () => false, size: 100 })
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
      const result = await handler(fakeEvent) as PickFilesResult
      expect(result.files).toEqual(['/fake/test/file.txt'])
      expect(result.skipped).toEqual([])
    })

    it('选择超大文件时跳过', async () => {
      mockShowOpenDialog.mockResolvedValue({
        canceled: false,
        filePaths: ['/fake/test/large.bin']
      })
      mockStat.mockResolvedValue({ isDirectory: () => false, size: MAX_FILE_SIZE + 1 })
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
      const result = await handler(fakeEvent) as PickFilesResult
      expect(result.files).toEqual([])
      expect(result.skipped).toHaveLength(1)
      expect(result.skipped[0].reason).toBe('size_exceed')
    })

    it('选择目录后递归收集文件（files 模式的防御分支：对话框不开目录）', async () => {
      mockShowOpenDialog.mockResolvedValue({
        canceled: false,
        filePaths: ['/fake/test/dir']
      })
      mockStat.mockResolvedValue({ isDirectory: () => true, size: 0 })
      mockReaddir.mockResolvedValue([])
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
      const result = await handler(fakeEvent, { pick: 'files' }) as PickFilesResult
      expect(result.files).toEqual([])
      expect(result.skipped).toEqual([])
    })
    it('文件数达到上限时跳过（files 模式的多选守卫）', async () => {
      // 创建 101 个文件路径，前 100 个会被添加，第 101 个触发 count_exceed
      const filePaths = Array.from({ length: MAX_FILE_COUNT + 1 }, (_, i) => `/fake/test/file${i}.txt`)
      mockShowOpenDialog.mockResolvedValue({
        canceled: false,
        filePaths,
      })
      mockStat.mockResolvedValue({ isDirectory: () => false, size: 100 })
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
      const result = await handler(fakeEvent, { pick: 'files' }) as PickFilesResult
      expect(result.files).toHaveLength(MAX_FILE_COUNT)
      expect(result.skipped).toHaveLength(1)
      expect(result.skipped[0].reason).toBe('count_exceed')
    })

    it('file 模式：即便对话框异常返回多个路径，也只收第一个文件（单文件口径的末端兜底）', async () => {
      // 对话框已关掉多选，拿到多个路径属异常态。此处按「第一项即用户所选」收敛，
      // 避免异常态把多份文件静默挂进上下文（用户看不见自己加了什么）
      mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/fake/a.md', '/fake/b.md'] })
      mockStat.mockResolvedValue({ isDirectory: () => false, size: 10 })
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
      const result = await handler(fakeEvent, { pick: 'file' }) as PickFilesResult
      expect(result.files).toEqual(['/fake/a.md'])
    })

    it('files 模式：仅文件多选属性（Windows 混选不可靠，导入选文件入口）', async () => {
      mockShowOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] })
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
      await handler(fakeEvent, { pick: 'files' })
      expect(dialog.showOpenDialog).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }), {
        properties: ['openFile', 'multiSelections']
      })
    })

    it('directories 模式：目录多选属性，选中目录整体放行不递归收集', async () => {
      mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/fake/dir-a', '/fake/dir-b'] })
      mockStat.mockResolvedValue({ isDirectory: () => true, size: 0 })
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
      const result = await handler(fakeEvent, { pick: 'directories' }) as PickFilesResult
      expect(dialog.showOpenDialog).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }), {
        properties: ['openDirectory', 'multiSelections', 'createDirectory']
      })
      // 目录档的清单单位是目录：内层文件不进清单（挂载 chip 只展示文件夹本身）
      expect(result.directories).toEqual(['/fake/dir-a', '/fake/dir-b'])
      expect(result.files).toEqual([])
      expect(result.skipped).toEqual([])
      expect(mockReaddir).not.toHaveBeenCalled()
    })

    it('directories 模式意外混入文件：按选择意图忽略', async () => {
      mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/fake/stray.txt'] })
      mockStat.mockResolvedValue({ isDirectory: () => false, size: 10 })
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
      const result = await handler(fakeEvent, { pick: 'directories' }) as PickFilesResult
      expect(result.directories).toEqual([])
      expect(result.files).toEqual([])
    })

    it('小说窗口内选择目录：目录整体进授权根，签发含 directoryRoots 的票据', async () => {
      mockGetNovelIdByWebContents.mockReturnValue('novel-1')
      vi.mocked(mockWindowManager.getNovelCwd).mockReturnValue('/mock/novel')
      mockIssueNativeSelectionTicket.mockResolvedValue('selection-dir')
      mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/fake/参考稿'] })
      mockStat.mockResolvedValue({ isDirectory: () => true, size: 0 })
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
      const result = await handler({ sender: { id: 21 } }, { pick: 'directories' }) as PickFilesResult & { selectionId?: string }
      expect(mockIssueNativeSelectionTicket).toHaveBeenCalledWith({
        novelId: 'novel-1', senderId: 21, cwd: '/mock/novel',
        files: [],
        directoryRoots: ['/fake/参考稿'],
      })
      expect(result.directories).toEqual(['/fake/参考稿'])
      expect(result.selectionId).toBe('selection-dir')
    })

    it('context 模式签发工作空间范围票据并绑定 sender/小说', async () => {
      mockGetNovelIdByWebContents.mockReturnValue('novel-1')
      vi.mocked(mockWindowManager.getNovelCwd).mockReturnValue('/mock/novel')
      mockIssueContextSelectionTicket.mockResolvedValue('selection-1')
      mockStat.mockResolvedValue({ isDirectory: () => false, size: 10 })
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
      const result = await handler({ sender: { id: 12 } }, { pick: 'context', paths: ['正文/a.md'] })
      expect(mockIssueContextSelectionTicket).toHaveBeenCalledWith({
        novelId: 'novel-1', senderId: 12, cwd: '/mock/novel', files: ['正文/a.md'], directoryRoots: [],
      })
      expect(result).toEqual({ files: ['正文/a.md'], directories: [], skipped: [], selectionId: 'selection-1' })
    })

    it('context 模式按实盘形态分档：目录条目进 directoryRoots（挂载文件夹与文件混装）', async () => {
      mockGetNovelIdByWebContents.mockReturnValue('novel-1')
      vi.mocked(mockWindowManager.getNovelCwd).mockReturnValue('/mock/novel')
      mockIssueContextSelectionTicket.mockResolvedValue('selection-3')
      // 清单条目是小说相对路径（工作空间文件）与绝对路径（外部文件夹）混装，
      // 分档按同一 cwd 解析：相对路径必须解析到 /mock/novel 下
      mockStat.mockImplementation(async (p: unknown) => {
        const normalized = String(p).replace(/\\/g, '/')
        return normalized.endsWith('/mock/novel/参考稿') || normalized.endsWith('/mock/novel/卷一')
          ? { isDirectory: () => true, size: 0 }
          : { isDirectory: () => false, size: 10 }
      })
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
      const result = await handler({ sender: { id: 12 } }, { pick: 'context', paths: ['正文/a.md', '卷一', '/mock/novel/参考稿'] })
      expect(mockIssueContextSelectionTicket).toHaveBeenCalledWith({
        novelId: 'novel-1', senderId: 12, cwd: '/mock/novel',
        files: ['正文/a.md'], directoryRoots: ['卷一', '/mock/novel/参考稿'],
      })
      expect(result).toEqual({
        files: ['正文/a.md'], directories: ['卷一', '/mock/novel/参考稿'], skipped: [], selectionId: 'selection-3',
      })
    })

    it('context 模式条目已消失：拒绝签发并给出可读原因', async () => {
      mockGetNovelIdByWebContents.mockReturnValue('novel-1')
      vi.mocked(mockWindowManager.getNovelCwd).mockReturnValue('/mock/novel')
      mockStat.mockRejectedValue(new Error('ENOENT'))
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
      await expect(handler({ sender: { id: 12 } }, { pick: 'context', paths: ['正文/已删.md'] }))
        .rejects.toThrow('选择的文件或文件夹已不存在')
      expect(mockIssueContextSelectionTicket).not.toHaveBeenCalled()
    })

    it('context 模式拒绝无小说窗口的调用方', async () => {
      mockGetNovelIdByWebContents.mockReturnValue(null)
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
      await expect(handler({ sender: { id: 12 } }, { pick: 'context', paths: ['正文/a.md'] })).rejects.toThrow('仅支持小说窗口')
    })

    it('context 模式小说窗口未打开（cwd 缺失）时拒绝签发', async () => {
      mockGetNovelIdByWebContents.mockReturnValue('novel-1')
      vi.mocked(mockWindowManager.getNovelCwd).mockReturnValue(null)
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
      await expect(handler({ sender: { id: 12 } }, { pick: 'context', paths: ['正文/a.md'] })).rejects.toThrow('小说窗口未打开')
      expect(mockIssueContextSelectionTicket).not.toHaveBeenCalled()
    })

    it.each([
      ['paths 缺省', undefined],
      ['paths 非数组', '正文/a.md'],
      ['paths 空数组', []],
      ['paths 超上限', Array.from({ length: MAX_FILE_COUNT + 1 }, (_, i) => `正文/a${i}.md`)],
    ])('context 模式选择范围无效（%s）时拒绝签发', async (_label, paths) => {
      mockGetNovelIdByWebContents.mockReturnValue('novel-1')
      vi.mocked(mockWindowManager.getNovelCwd).mockReturnValue('/mock/novel')
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
      await expect(handler({ sender: { id: 12 } }, paths === undefined ? { pick: 'context' } : { pick: 'context', paths }))
        .rejects.toThrow('选择文件范围无效')
      expect(mockIssueContextSelectionTicket).not.toHaveBeenCalled()
    })

    it.each([
      ['非字符串条目', [42]],
      ['纯空白条目', ['  ']],
      ['超长条目', ['x'.repeat(C().validation.relativePathMaxLength + 1)]],
    ])('context 模式条目非法（%s）时拒绝签发', async (_label, paths) => {
      mockGetNovelIdByWebContents.mockReturnValue('novel-1')
      vi.mocked(mockWindowManager.getNovelCwd).mockReturnValue('/mock/novel')
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
      await expect(handler({ sender: { id: 12 } }, { pick: 'context', paths })).rejects.toThrow('选择文件范围无效')
      expect(mockIssueContextSelectionTicket).not.toHaveBeenCalled()
    })

    it('context 模式条目前后空白 trim 后签发', async () => {
      mockGetNovelIdByWebContents.mockReturnValue('novel-1')
      vi.mocked(mockWindowManager.getNovelCwd).mockReturnValue('/mock/novel')
      mockIssueContextSelectionTicket.mockResolvedValue('selection-2')
      mockStat.mockResolvedValue({ isDirectory: () => false, size: 10 })
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
      const result = await handler({ sender: { id: 12 } }, { pick: 'context', paths: ['  正文/a.md  '] })
      expect(mockIssueContextSelectionTicket).toHaveBeenCalledWith({
        novelId: 'novel-1', senderId: 12, cwd: '/mock/novel', files: ['正文/a.md'], directoryRoots: [],
      })
      expect(result).toEqual({ files: ['正文/a.md'], directories: [], skipped: [], selectionId: 'selection-2' })
    })

    it('context 模式 `..` 段在触盘前拒绝（词法围栏与票据物化同一实现）', async () => {
      mockGetNovelIdByWebContents.mockReturnValue('novel-1')
      vi.mocked(mockWindowManager.getNovelCwd).mockReturnValue('/mock/novel')
      mockStat.mockResolvedValue({ isDirectory: () => false, size: 10 })
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
      await expect(handler({ sender: { id: 12 } }, { pick: 'context', paths: ['../outside/secret.md'] }))
        .rejects.toThrow('选择路径不得包含 .. 段')
      expect(mockStat).not.toHaveBeenCalled()
      expect(mockIssueContextSelectionTicket).not.toHaveBeenCalled()
    })

    it('context 模式未确认的工作空间外绝对路径在触盘前拒绝（零触盘审批预检）', async () => {
      mockGetNovelIdByWebContents.mockReturnValue('novel-1')
      vi.mocked(mockWindowManager.getNovelCwd).mockReturnValue('/mock/novel')
      mockStat.mockResolvedValue({ isDirectory: () => false, size: 10 })
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
      await expect(handler({ sender: { id: 12 } }, { pick: 'context', paths: ['/outside/secret.md'] }))
        .rejects.toThrow('选择的文件或文件夹尚未经本窗口确认，请重新挂载')
      expect(mockStat).not.toHaveBeenCalled()
      expect(mockIssueContextSelectionTicket).not.toHaveBeenCalled()
    })

    it('小说窗口内选择文件：签发一次性授权票据并返回 selectionId（聊天端凭票据读取）', async () => {
      mockGetNovelIdByWebContents.mockReturnValue('novel-1')
      vi.mocked(mockWindowManager.getNovelCwd).mockReturnValue('/mock/novel')
      mockIssueNativeSelectionTicket.mockResolvedValue('selection-native')
      mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/fake/a.md', '/fake/dir'] })
      mockStat.mockImplementation(async (p: unknown) => String(p) === '/fake/dir'
        ? { isDirectory: () => true, size: 0 }
        : { isDirectory: () => false, size: 10 })
      mockReaddir.mockResolvedValue([makeDirent('inner.txt', false)])
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
      // files 模式（导入入口）才有多选与目录可选；此处验的是「多路径 + 目录子文件一并授权」的签发口径。
      // 目录整体放行是 directories 档的语义，这一档的授权只落到递归收集到的每个文件上
      const result = await handler({ sender: { id: 21 } }, { pick: 'files' }) as PickFilesResult & { selectionId?: string }
      expect(mockIssueNativeSelectionTicket).toHaveBeenCalledWith({
        novelId: 'novel-1', senderId: 21, cwd: '/mock/novel',
        files: ['/fake/a.md', join('/fake/dir', 'inner.txt')],
        directoryRoots: [],
      })
      expect(result.selectionId).toBe('selection-native')
    })

    it('小说窗口未打开（cwd 缺失）时选择结果不授予读取', async () => {
      mockGetNovelIdByWebContents.mockReturnValue('novel-1')
      vi.mocked(mockWindowManager.getNovelCwd).mockReturnValue(null)
      mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/fake/a.md'] })
      mockStat.mockResolvedValue({ isDirectory: () => false, size: 10 })
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
      await expect(handler({ sender: { id: 21 } })).rejects.toThrow('小说窗口未打开')
      expect(mockIssueNativeSelectionTicket).not.toHaveBeenCalled()
    })

    it('授权签发失败：保留文件展示但不下发 selectionId，并留痕（聊天端据此拒绝读取）', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      mockGetNovelIdByWebContents.mockReturnValue('novel-1')
      vi.mocked(mockWindowManager.getNovelCwd).mockReturnValue('/mock/novel')
      mockIssueNativeSelectionTicket.mockRejectedValue(new Error('路径越出工作空间'))
      mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/fake/a.md'] })
      mockStat.mockResolvedValue({ isDirectory: () => false, size: 10 })
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
      const result = await handler({ sender: { id: 21 } }) as PickFilesResult & { selectionId?: string }
      expect(result).toEqual({ files: ['/fake/a.md'], directories: [], skipped: [] })
      expect(result.selectionId).toBeUndefined()
      expect(warn).toHaveBeenCalledWith('[workspace] 外部选择授权签发失败（本次不授予临时读取）:', expect.any(Error))
      warn.mockRestore()
    })

    it('非小说窗口（列表窗）选择文件时不签发票据', async () => {
      mockGetNovelIdByWebContents.mockReturnValue(null)
      mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/fake/a.md'] })
      mockStat.mockResolvedValue({ isDirectory: () => false, size: 10 })
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
      const result = await handler({ sender: { id: 1 } })
      expect(result).toEqual({ files: ['/fake/a.md'], directories: [], skipped: [] })
      expect(mockIssueNativeSelectionTicket).not.toHaveBeenCalled()
    })

    it('非法 pick 模式拒绝', async () => {
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
      await expect(handler(fakeEvent, { pick: 'everything' })).rejects.toThrow('选择模式无效')
    })
  })

  describe('注册副作用：小说窗口关闭时释放外部选择授权', () => {
    it('注册时挂接 onNovelWindowClosed，闭包按小说 ID 清掉其授权批准记录', () => {
      expect(mockWindowManager.onNovelWindowClosed).toHaveBeenCalledTimes(1)
      const onClosed = vi.mocked(mockWindowManager.onNovelWindowClosed).mock.calls[0][0] as (novelId: string) => void
      onClosed('novel-9')
      expect(mockClearTaskReadAuthorizationForNovel).toHaveBeenCalledWith('novel-9')
      expect(mockClearTaskReadAuthorizationForNovel).toHaveBeenCalledTimes(1)
    })
  })

  describe('跨小说越权拦截 (assertNovelWindowAccess)', () => {
    it('同小说窗口发起的请求放行', async () => {
      const sender = { id: 'wc-1' }
      mockGetNovelIdByWebContents.mockReturnValue('test-id')
      mockDeleteNovels.mockResolvedValue({ deleted: ['test-id'], failed: [] })
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS)
      const result = await handler({ sender }, { novelIds: ['test-id'], deleteFiles: false })
      expect(result).toEqual({ deleted: ['test-id'], failed: [] })
      expect(mockGetNovelIdByWebContents).toHaveBeenCalledWith(sender)
    })

    it('跨小说窗口的请求被拒绝', async () => {
      const sender = { id: 'wc-1' }
      mockGetNovelIdByWebContents.mockReturnValue('other-novel')
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_DELETE_NOVELS)
      await expect(handler({ sender }, { novelIds: ['test-id'], deleteFiles: false }))
        .rejects.toThrow('无权操作其它小说')
      expect(mockDeleteNovels).not.toHaveBeenCalled()
    })

    it('发送方未绑定小说时放行', async () => {
      const sender = { id: 'wc-1' }
      mockGetNovelIdByWebContents.mockReturnValue(null)
      const handler = getHandler(IPC_CHANNELS.WORKSPACE_OPEN_NOVEL)
      mockGetNovelRecord.mockResolvedValue({ id: 'test-id', name: 'Test', path: '/path' })
      const result = await handler({ sender }, { novelId: 'test-id' })
      expect(result).toEqual({ success: true })
    })
  })

  describe('notification show', () => {
    it('空标题被拒绝且不弹通知', async () => {
      const handler = getHandler(IPC_CHANNELS.NOTIFICATION_SHOW)
      const result = await handler(fakeEvent, { title: '  ' })
      expect(result).toEqual({ success: false, reason: '通知标题无效' })
      expect(mockNotification).not.toHaveBeenCalled()
    })

    it('data 为 null 时拒绝且不弹通知', () => {
      const handler = getHandler(IPC_CHANNELS.NOTIFICATION_SHOW)
      const result = handler(fakeEvent, null)
      expect(result).toEqual({ success: false, reason: '通知参数无效' })
      expect(mockNotification).not.toHaveBeenCalled()
    })

    it('超长标题被拒绝', async () => {
      const handler = getHandler(IPC_CHANNELS.NOTIFICATION_SHOW)
      const result = await handler(fakeEvent, { title: 't'.repeat(201) })
      expect(result).toEqual({ success: false, reason: '通知标题无效' })
    })

    it('非字符串正文被拒绝', async () => {
      const handler = getHandler(IPC_CHANNELS.NOTIFICATION_SHOW)
      const result = await handler(fakeEvent, { title: '标题', body: 123 })
      expect(result).toEqual({ success: false, reason: '通知正文无效' })
    })

    it('超长正文被拒绝', async () => {
      const handler = getHandler(IPC_CHANNELS.NOTIFICATION_SHOW)
      const result = await handler(fakeEvent, { title: '标题', body: 'b'.repeat(2001) })
      expect(result).toEqual({ success: false, reason: '通知正文无效' })
    })

    it('合法参数构造并显示通知', async () => {
      const handler = getHandler(IPC_CHANNELS.NOTIFICATION_SHOW)
      const result = await handler(fakeEvent, { title: '保存完成', body: '正文已保存' })
      expect(result).toEqual({ success: true })
      expect(mockNotification).toHaveBeenCalledWith({ title: '保存完成', body: '正文已保存' })
    })

    it('系统不支持通知时如实返回失败且不构造 Notification', async () => {
      mockNotificationIsSupported.mockReturnValueOnce(false)
      const handler = getHandler(IPC_CHANNELS.NOTIFICATION_SHOW)
      const result = await handler(fakeEvent, { title: '保存完成' })
      expect(result).toEqual({ success: false, reason: '系统不支持通知' })
      expect(mockNotification).not.toHaveBeenCalled()
    })
  })
})


function makeDirent(name: string, isDir: boolean) {
  return {
    name,
    isDirectory: () => isDir,
    isFile: () => !isDir,
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isSymbolicLink: () => false,
    isFIFO: () => false,
    isSocket: () => false,
  }
}

const ROOT = '/root'
const F = (...p: string[]) => join(ROOT, ...p)

describe('collectFiles（经 pick-external-files handler 驱动）', () => {
  beforeEach(() => {
    // resetAllMocks 清除 registerWorkspaceIpc 用例中 mockStat/mockReaddir 的实现残留，消除顺序耦合；
    // 重新注册 handler：collectFiles 不再导出，递归收集只能经注册后的 IPC 入口驱动
    vi.resetAllMocks()
    handlers.clear()
    registerWorkspaceIpc(mockWindowManager)
  })

  /** 以 ROOT 作为选中目录驱动收集：handler 顶层将其 stat 为目录后进入 collectFiles 递归 */
  async function collectFromRoot(): Promise<PickFilesResult> {
    mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: [ROOT] })
    const handler = getHandler(IPC_CHANNELS.WORKSPACE_PICK_EXTERNAL_FILES)
    return await handler(fakeEvent) as PickFilesResult
  }

  /** stat mock：ROOT 恒为目录；文件按文件名查大小（默认 100），statFailures 模拟单文件 stat 失败 */
  function setupStat(fileSizes: Record<string, number> = {}, statFailures: string[] = []) {
    mockStat.mockImplementation(async (p: unknown) => {
      const path = String(p)
      if (path === ROOT) return { isDirectory: () => true, isFile: () => false, size: 0 }
      if (statFailures.includes(path)) throw new Error('EACCES')
      const name = path.split(/[\\/]/).pop() ?? ''
      return { isDirectory: () => false, isFile: () => true, size: fileSizes[name] ?? 100 }
    })
  }

  it('应该在 readdir 失败时静默返回', async () => {
    mockReaddir.mockRejectedValue(new Error('ENOENT'))
    setupStat()

    const result = await collectFromRoot()

    expect(result.files).toEqual([])
    expect(result.skipped).toEqual([])
  })

  it('应该收集普通文件', async () => {
    mockReaddir.mockResolvedValue([
      makeDirent('a.txt', false),
      makeDirent('b.txt', false),
    ])
    setupStat()

    const result = await collectFromRoot()

    expect(result.files).toEqual([F('a.txt'), F('b.txt')])
    expect(result.skipped).toEqual([])
  })

  it('应该在深度达到 MAX_DEPTH 时跳过子目录', async () => {
    // handler 固定从深度 0 起步：构造 MAX_DEPTH 层嵌套目录链，最深层再含子目录触发 depth_exceed
    const chain = (levels: number) => F(...Array.from({ length: levels }, (_, i) => `d${i + 1}`))
    mockReaddir.mockImplementation(async (p: unknown) => {
      const dir = String(p)
      if (dir === chain(MAX_DEPTH)) return [makeDirent('sub', true), makeDirent('a.txt', false)]
      for (let depth = 0; depth < MAX_DEPTH; depth++) {
        if (dir === (depth === 0 ? ROOT : chain(depth))) return [makeDirent(`d${depth + 1}`, true)]
      }
      throw new Error(`unexpected readdir: ${dir}`)
    })
    setupStat()

    const result = await collectFromRoot()

    expect(result.files).toEqual([join(chain(MAX_DEPTH), 'a.txt')])
    expect(result.skipped).toEqual([{ path: join(chain(MAX_DEPTH), 'sub'), reason: 'depth_exceed' }])
  })

  it('应该在深度未达上限时递归进入子目录', async () => {
    mockReaddir.mockResolvedValueOnce([
      makeDirent('sub', true),
      makeDirent('a.txt', false),
    ])
    mockReaddir.mockResolvedValueOnce([
      makeDirent('b.txt', false),
    ])
    setupStat()

    const result = await collectFromRoot()

    expect(result.files).toEqual([F('sub', 'b.txt'), F('a.txt')])
    expect(result.skipped).toEqual([])
    expect(mockReaddir).toHaveBeenCalledTimes(2)
  })

  it('应该在文件数超过 MAX_FILE_COUNT 时跳过后续文件', async () => {
    const entries = Array.from({ length: MAX_FILE_COUNT + 5 }, (_, i) =>
      makeDirent(`file${i}.txt`, false)
    )
    mockReaddir.mockResolvedValue(entries)
    setupStat()

    const result = await collectFromRoot()

    expect(result.files.length).toBe(MAX_FILE_COUNT)
    expect(result.skipped.length).toBe(5)
    expect(result.skipped[0]).toEqual({ path: F('file100.txt'), reason: 'count_exceed' })
    expect(result.skipped[4]).toEqual({ path: F('file104.txt'), reason: 'count_exceed' })
  })

  it('应该在文件大小超过 MAX_FILE_SIZE 时跳过', async () => {
    mockReaddir.mockResolvedValue([
      makeDirent('small.txt', false),
      makeDirent('large.bin', false),
      makeDirent('ok.txt', false),
    ])
    setupStat({ 'large.bin': MAX_FILE_SIZE + 1, 'ok.txt': 200 })

    const result = await collectFromRoot()

    expect(result.files).toEqual([F('small.txt'), F('ok.txt')])
    expect(result.skipped).toEqual([{ path: F('large.bin'), reason: 'size_exceed' }])
  })

  it('应该允许正好等于 MAX_FILE_SIZE 的文件', async () => {
    mockReaddir.mockResolvedValue([
      makeDirent('exact.bin', false),
    ])
    setupStat({ 'exact.bin': MAX_FILE_SIZE })

    const result = await collectFromRoot()

    expect(result.files).toEqual([F('exact.bin')])
    expect(result.skipped).toEqual([])
  })

  it('应该在 stat 失败时把该文件记为不可读跳过', async () => {
    mockReaddir.mockResolvedValue([
      makeDirent('good.txt', false),
      makeDirent('bad.txt', false),
      makeDirent('also-good.txt', false),
    ])
    setupStat({ 'also-good.txt': 200 }, [F('bad.txt')])

    const result = await collectFromRoot()

    expect(result.files).toEqual([F('good.txt'), F('also-good.txt')])
    // stat 失败与 depth/count/size 三类同口径记入 skipped：静默丢弃会让用户「选了但没出现」且无解释
    expect(result.skipped).toEqual([{ path: F('bad.txt'), reason: 'unreadable' }])
  })

  it('应该混合处理文件和目录', async () => {
    mockReaddir.mockResolvedValueOnce([
      makeDirent('sub', true),
      makeDirent('root-file.txt', false),
    ])
    mockReaddir.mockResolvedValueOnce([
      makeDirent('deep.txt', false),
    ])
    setupStat({ 'root-file.txt': 200 })

    const result = await collectFromRoot()

    expect(result.files).toEqual([F('sub', 'deep.txt'), F('root-file.txt')])
    expect(result.skipped).toEqual([])
  })
})