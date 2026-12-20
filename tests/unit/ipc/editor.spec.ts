/**
 * 02-editor IPC 处理器单元测试
 *
 * 覆盖：
 * - 所有 IPC 处理器注册和回调（readTree 无形态语义，条目操作为 3/4 参新签名）
 * - 目录清单查询（getCatalogChildren/getAllCatalogDescriptions 无类型参数）
 * - 退役频道不再注册：待确认改动队列 / 批量处置 / 免审阅开关
 *
 * 审阅/提案车道已整体退役：AI 写入一律直写（main/agent/agent-write.ts），用户改在版本历史里
 * 对比与回滚，故 editor 侧不再有 list/get/confirm/reject/update-pending-change 与 auto-approve 频道。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { WindowManager } from '../../../src/main/window-manager.js'
import type { FileTreeNodeData } from '../../../src/shared/types/index.js'

type IpcHandler = (...args: unknown[]) => Promise<unknown>
const handlers = vi.hoisted(() => new Map<string, IpcHandler>())

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: IpcHandler) => {
      handlers.set(channel, handler)
    })
  }
}))


const { mockReadTree, mockReadFile, mockCreateEntry, mockRenameEntry, mockDeleteEntry, mockMoveEntry, mockCopyEntry, mockResolveEntryAbsPath } = vi.hoisted(() => ({
  mockReadTree: vi.fn(),
  mockReadFile: vi.fn(),
  mockCreateEntry: vi.fn(),
  mockRenameEntry: vi.fn(),
  mockDeleteEntry: vi.fn(),
  mockMoveEntry: vi.fn(),
  mockCopyEntry: vi.fn(),
  mockResolveEntryAbsPath: vi.fn()
}))

vi.mock('../../../src/main/fs/file-ops.js', () => ({
  readTree: mockReadTree,
  readFile: mockReadFile,
  createEntry: mockCreateEntry,
  renameEntry: mockRenameEntry,
  deleteEntry: mockDeleteEntry,
  moveEntry: mockMoveEntry,
  copyEntry: mockCopyEntry,
  resolveEntryAbsPath: mockResolveEntryAbsPath
}))

const { mockGetCatalogChildren, mockGetAllCatalogDescriptions } = vi.hoisted(() => ({
  mockGetCatalogChildren: vi.fn(),
  mockGetAllCatalogDescriptions: vi.fn()
}))

vi.mock('../../../src/shared/design-catalog.js', () => ({
  getCatalogChildren: mockGetCatalogChildren,
  getAllCatalogDescriptions: mockGetAllCatalogDescriptions
}))

const { mockStatusStoreInstance } = vi.hoisted(() => ({
  mockStatusStoreInstance: {
    getAllEntries: vi.fn().mockReturnValue({ files: {}, directories: {} }),
    isLocked: vi.fn().mockReturnValue(false),
  }
}))

vi.mock('../../../src/main/fs/status-store.js', async importOriginal => ({
  // lockKey（锁定键归一）保持真实实现：目录树锁定徽章合并与执法面共用同一键语义
  ...await importOriginal<typeof import('../../../src/main/fs/status-store.js')>(),
  StatusStore: {
    loadForRead: vi.fn().mockResolvedValue(mockStatusStoreInstance)
  }
}))

const { mockSearchInFiles, mockReplaceInFiles } = vi.hoisted(() => ({
  mockSearchInFiles: vi.fn(),
  mockReplaceInFiles: vi.fn()
}))

// search-ops 隔离 mock：本 spec 只验证 IPC 层入参校验与转发，搜索引擎行为由集成测试覆盖。
// replaceInFiles 的落盘缝（第 3 参 write 回调）依赖版本仓库，mock 后不触达
vi.mock('../../../src/main/fs/search-ops.js', () => ({
  searchInFiles: mockSearchInFiles,
  replaceInFiles: mockReplaceInFiles
}))

// 整书导出（editor:export-book）的协作模块：本 spec 不驱动导出链路（守卫/装配/落盘断言在
// editor-extra），单独 mock 只为让 editor.ts 的模块图在此 spec 下可加载。
// 单个 hoisted 对象直接引用（不拆变量）：typecheck 的 noUnusedLocals 会报未使用的拆解变量
const exportMocks = vi.hoisted(() => ({
  mockGetWorkspaceRoot: vi.fn(),
  mockGetAppConfigPath: vi.fn(),
  mockGetNovelRecord: vi.fn(),
  mockSanitizeFileName: vi.fn(),
  mockCollectBookChapters: vi.fn(),
  mockWriteBookTxt: vi.fn(),
  mockShowSaveDialogFor: vi.fn()
}))

vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: exportMocks.mockGetWorkspaceRoot,
  getAppConfigPath: exportMocks.mockGetAppConfigPath
}))

vi.mock('../../../src/main/fs/novel-ops.js', () => ({
  getNovelRecord: exportMocks.mockGetNovelRecord
}))

vi.mock('../../../src/main/fs/transfer.js', () => ({
  sanitizeFileName: exportMocks.mockSanitizeFileName
}))

vi.mock('../../../src/main/fs/book-export.js', () => ({
  collectBookChapters: exportMocks.mockCollectBookChapters,
  writeBookTxt: exportMocks.mockWriteBookTxt
}))

vi.mock('../../../src/main/ipc/workspace.js', () => ({
  showSaveDialogFor: exportMocks.mockShowSaveDialogFor
}))

import { registerEditorIpc } from '../../../src/main/ipc/editor.js'

const mockWindowManager = {
  getNovelCwd: vi.fn(),
  getNovelCwdByEvent: vi.fn(),
  getNovelIdByWebContents: vi.fn(),
  getWebContents: vi.fn()
}
const windowManager = mockWindowManager as unknown as WindowManager

function getHandler(channel: string) {
  const h = handlers.get(channel)
  if (!h) throw new Error(`Handler not found for channel: ${channel}`)
  return h
}

describe('registerEditorIpc', () => {
  beforeEach(() => {
    handlers.clear()
    vi.clearAllMocks()
    mockWindowManager.getNovelCwd.mockReturnValue('/mock/cwd')
    mockWindowManager.getNovelCwdByEvent.mockReturnValue('/mock/cwd')
    mockWindowManager.getNovelIdByWebContents.mockReturnValue('novel-1')
    registerEditorIpc(windowManager)
  })

  describe('read tree', () => {
    it('cwd 为 null 时抛出异常', async () => {
      mockWindowManager.getNovelCwd.mockReturnValue(null)
      const handler = getHandler('editor:read-tree')
      await expect(handler({ sender: {} }, 'novel-1')).rejects.toThrow('小说窗口未打开')
    })

    it('成功读取文件树（readTree 按作品类型排序）', async () => {
      // 节点形状与 FileTreeNodeData 一致（path 必带）：锁定合并按路径归一键查找
      mockReadTree.mockResolvedValue([{ name: 'test.md', type: 'file', path: 'test.md' }])
      const handler = getHandler('editor:read-tree')
      const result = await handler({ sender: {} }, 'novel-1')
      expect(result).toEqual({ tree: [{ name: 'test.md', type: 'file', path: 'test.md' }] })
      expect(mockReadTree).toHaveBeenCalledWith('/mock/cwd', { projectKind: 'novel' })
    })

    it('合并章节状态到文件树节点', async () => {
      mockReadTree.mockResolvedValue([
        { name: 'ch1.txt', type: 'file', path: '正文/ch1.txt' },
        { name: 'ch2.txt', type: 'file', path: '正文/ch2.txt' },
      ])
      // Once：clearAllMocks 不重置返回值实现，持久 mockReturnValue 会泄漏到后续用例（共享 mock 单例）
      mockStatusStoreInstance.getAllEntries.mockReturnValueOnce({
        files: { '正文/ch1.txt': { status: 'locked' } },
        directories: {},
      })
      const handler = getHandler('editor:read-tree')
      const result = (await handler({ sender: {} }, 'novel-1')) as { tree: FileTreeNodeData[] }
      expect(result.tree[0].status).toBe('locked')
      expect(result.tree[1].status).toBeUndefined()
    })
  })

  describe('read file', () => {
    it('cwd 为 null 时抛出异常', async () => {
      mockWindowManager.getNovelCwdByEvent.mockReturnValue(null)
      const handler = getHandler('editor:read-file')
      await expect(handler(null, 'test.md')).rejects.toThrow('小说窗口未打开')
    })

    it('成功读取文件', async () => {
      mockReadFile.mockResolvedValue('file content')
      const handler = getHandler('editor:read-file')
      const result = await handler(null, 'test.md')
      expect(result).toEqual({ content: 'file content' })
      expect(mockReadFile).toHaveBeenCalledWith('/mock/cwd', 'test.md')
    })
  })

  describe('write file', () => {
    it('cwd 为 null 时抛出异常', async () => {
      mockWindowManager.getNovelCwdByEvent.mockReturnValue(null)
      const handler = getHandler('editor:write-file')
      await expect(handler(null, { filePath: 'test.md', content: 'new' })).rejects.toThrow('小说窗口未打开')
    })

    it('相对路径段内含冒号（NTFS ADS）时拒绝写入', async () => {
      // 与 file-proposal.isSafeRelativePath / dsh-tools validatePath 同口径：
      // 'a.txt:stream' 在 win32 下会被 NTFS 解释为备用数据流，绕开版本历史与文件树。
      // 校验在版本库写入之前，reject 即证明无落盘副作用
      const handler = getHandler('editor:write-file')
      await expect(handler(null, { filePath: 'a.txt:stream', content: 'x' })).rejects.toThrow('文件路径无效')
    })
  })

  describe('create entry', () => {
    it('成功创建（4 参新签名，无类型参数）', async () => {
      const handler = getHandler('editor:create-entry')
      const result = await handler(null, { parentPath: 'dir', name: 'new.md', type: 'file' })
      expect(result).toEqual({ success: true })
      expect(mockCreateEntry).toHaveBeenCalledWith('/mock/cwd', 'dir', 'new.md', 'file')
    })
  })

  describe('rename entry', () => {
    it('成功重命名（3 参新签名，透出 finalName）', async () => {
      mockRenameEntry.mockResolvedValue({ finalName: 'new.md' })
      const handler = getHandler('editor:rename-entry')
      const result = await handler(null, { oldPath: 'old.md', newName: 'new.md' })
      expect(result).toEqual({ success: true, finalName: 'new.md' })
      expect(mockRenameEntry).toHaveBeenCalledWith('/mock/cwd', 'old.md', 'new.md')
    })
  })

  describe('delete entry', () => {
    it('成功删除', async () => {
      const handler = getHandler('editor:delete-entry')
      const result = await handler(null, { path: 'test.md' })
      expect(result).toEqual({ success: true })
      expect(mockDeleteEntry).toHaveBeenCalledWith('/mock/cwd', 'test.md')
    })
  })

  describe('move entry', () => {
    it('成功移动（透出主进程物化的 finalPath，与台账登记同值）', async () => {
      const handler = getHandler('editor:move-entry')
      const result = await handler(null, { srcPath: 'src.md', destDirPath: 'dest/' })
      expect(result).toEqual({ success: true, finalPath: 'dest/src.md' })
      expect(mockMoveEntry).toHaveBeenCalledWith('/mock/cwd', 'src.md', 'dest')
    })
  })

  describe('copy entry', () => {
    it('成功复制并透出 finalPath', async () => {
      mockCopyEntry.mockResolvedValue({ finalPath: 'dest/src - 副本.md' })
      const handler = getHandler('editor:copy-entry')
      const result = await handler(null, { srcPath: 'src.md', destDirPath: 'dest' })
      expect(result).toEqual({ success: true, finalPath: 'dest/src - 副本.md' })
      expect(mockCopyEntry).toHaveBeenCalledWith('/mock/cwd', 'src.md', 'dest')
    })
  })

  describe('resolve abs path', () => {
    it('成功解析并透出 absPath', async () => {
      mockResolveEntryAbsPath.mockReturnValue({ absPath: '/mock/cwd/正文/第一章.md' })
      const handler = getHandler('editor:resolve-abs-path')
      const result = await handler(null, { path: '正文/第一章.md' })
      expect(result).toEqual({ absPath: '/mock/cwd/正文/第一章.md' })
      expect(mockResolveEntryAbsPath).toHaveBeenCalledWith('/mock/cwd', '正文/第一章.md')
    })

    it('cwd 为 null 时抛出异常', async () => {
      mockWindowManager.getNovelCwdByEvent.mockReturnValue(null)
      const handler = getHandler('editor:resolve-abs-path')
      await expect(handler(null, { path: 'a.md' })).rejects.toThrow('小说窗口未打开')
    })
  })

  describe('catalog children', () => {
    it('cwd 为 null 时抛出异常', async () => {
      mockWindowManager.getNovelCwdByEvent.mockReturnValue(null)
      const handler = getHandler('editor:catalog-children')
      await expect(handler(null, { parentPath: 'dir' })).rejects.toThrow('小说窗口未打开')
    })

    it('parentPath 缺失时抛出异常', async () => {
      const handler = getHandler('editor:catalog-children')
      await expect(handler(null, {})).rejects.toThrow('父目录路径无效')
    })

    it('parentPath 为绝对路径时抛出异常', async () => {
      const handler = getHandler('editor:catalog-children')
      await expect(handler(null, { parentPath: '/etc/passwd' })).rejects.toThrow('父目录路径无效')
    })

    it('清单查询按作品类型过滤（目录不可判定时缺省小说）', async () => {
      mockGetCatalogChildren.mockReturnValue([])
      const handler = getHandler('editor:catalog-children')
      const result = await handler(null, { parentPath: 'dir' })
      // handler 校验输入后按当前作品类型调用清单查询，数组包装为 options 键
      expect(mockGetCatalogChildren).toHaveBeenCalledWith('dir', 'novel')
      expect(result).toEqual({ options: [] })
    })
  })

  describe('catalog descriptions', () => {
    it('cwd 为 null 时抛出异常', async () => {
      mockWindowManager.getNovelCwdByEvent.mockReturnValue(null)
      const handler = getHandler('editor:catalog-descriptions')
      await expect(handler(null)).rejects.toThrow('小说窗口未打开')
    })

    it('按当前作品类型查询目录描述', async () => {
      mockGetAllCatalogDescriptions.mockReturnValue({})
      const handler = getHandler('editor:catalog-descriptions')
      await handler(null)
      expect(mockGetAllCatalogDescriptions).toHaveBeenCalledWith('novel')
    })
  })

  describe('退役频道（待确认改动 / 免审阅）', () => {
    it('editor 侧待确认改动与免审阅频道一律不再注册', () => {
      for (const channel of [
        'editor:list-pending-changes', 'editor:get-pending-change',
        'editor:confirm-pending-change', 'editor:reject-pending-change',
        'editor:update-pending-change',
        'editor:confirm-pending-changes-batch', 'editor:reject-pending-changes-batch',
        'editor:auto-approve-get', 'editor:auto-approve-set',
      ]) {
        expect(handlers.has(channel), channel).toBe(false)
      }
      // 写入一律直写：write-file 仍在，且经版本仓库落快照（回滚面 = 版本历史）
      expect(handlers.has('editor:write-file')).toBe(true)
    })
  })

  describe('search in files', () => {
    it('cwd 为 null 时抛出异常', async () => {
      mockWindowManager.getNovelCwdByEvent.mockReturnValue(null)
      const handler = getHandler('editor:search-in-files')
      await expect(handler({ sender: {} }, { query: 'x', mode: 'find' })).rejects.toThrow('小说窗口未打开')
    })

    it('合法入参转发 searchInFiles 并透传结果（无类型参数）', async () => {
      mockSearchInFiles.mockResolvedValue({ files: [], truncated: false, totalMatches: 0, totalFiles: 0, skippedOversize: [] })
      const handler = getHandler('editor:search-in-files')
      const result = await handler({ sender: {} }, { query: '目标', mode: 'find', regex: true, mask: '*.md' })
      expect(result).toEqual({ files: [], truncated: false, totalMatches: 0, totalFiles: 0, skippedOversize: [] })
      expect(mockSearchInFiles).toHaveBeenCalledWith('/mock/cwd', { query: '目标', mode: 'find', regex: true, mask: '*.md' }, expect.any(AbortSignal))
    })

    it('空 query 抛出异常', async () => {
      const handler = getHandler('editor:search-in-files')
      await expect(handler({ sender: {} }, { query: '', mode: 'find' })).rejects.toThrow('搜索参数无效')
    })

    it('非法 mode 抛出异常', async () => {
      const handler = getHandler('editor:search-in-files')
      await expect(handler({ sender: {} }, { query: 'x', mode: 'grep' })).rejects.toThrow('搜索参数无效')
    })

    it('replace 模式缺 replacement 抛出异常', async () => {
      const handler = getHandler('editor:search-in-files')
      await expect(handler({ sender: {} }, { query: 'x', mode: 'replace' })).rejects.toThrow('搜索参数无效')
    })

    it('非布尔开关抛出异常', async () => {
      const handler = getHandler('editor:search-in-files')
      await expect(handler({ sender: {} }, { query: 'x', mode: 'find', regex: 'yes' })).rejects.toThrow('搜索参数无效')
    })
  })

  describe('replace in files', () => {
    it('cwd 为 null 时抛出异常', async () => {
      mockWindowManager.getNovelCwdByEvent.mockReturnValue(null)
      const handler = getHandler('editor:replace-in-files')
      await expect(handler({ sender: {} }, { query: 'x', replacement: 'y', paths: [] })).rejects.toThrow('小说窗口未打开')
    })

    it('合法入参转发 replaceInFiles（落盘缝为函数，无类型参数）', async () => {
      mockReplaceInFiles.mockResolvedValue({ results: [] })
      const handler = getHandler('editor:replace-in-files')
      const result = await handler({ sender: {} }, { query: '目标', replacement: '新', paths: ['正文/a.txt'] })
      expect(result).toEqual({ results: [] })
      expect(mockReplaceInFiles).toHaveBeenCalledWith(
        '/mock/cwd',
        { query: '目标', replacement: '新', paths: ['正文/a.txt'] },
        expect.any(Function),
      )
    })

    it('paths 含 .. 段抛出异常', async () => {
      const handler = getHandler('editor:replace-in-files')
      await expect(handler({ sender: {} }, { query: 'x', replacement: 'y', paths: ['../outside.md'] })).rejects.toThrow('替换参数无效')
    })

    it('excludes index 为负数抛出异常', async () => {
      const handler = getHandler('editor:replace-in-files')
      await expect(handler({ sender: {} }, { query: 'x', replacement: 'y', paths: ['正文/a.txt'], excludes: [{ path: '正文/a.txt', index: -1 }] })).rejects.toThrow('替换参数无效')
    })

    it('缺 replacement 抛出异常', async () => {
      const handler = getHandler('editor:replace-in-files')
      await expect(handler({ sender: {} }, { query: 'x', paths: [] })).rejects.toThrow('替换参数无效')
    })
  })

})
