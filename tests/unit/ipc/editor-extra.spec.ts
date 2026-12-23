/**
 * 02-editor IPC 处理器补充单元测试（editor-extra）
 *
 * 覆盖 editor.spec.ts 未触达的路径：
 * - requireEntryType / requireMatchOptions / optionalMask / requireSearchInput / requireReplaceInput 校验分支
 *   （含 replace 的 revisions 磁盘基线三元组校验：形状、路径、mtimeMs/size/contentHash 逐项）
 * - resolveNovelId sender 归属唯一裁决（窗口已关抛出，payload 无回退）、mergeStatusIntoTree 递归
 * - EDITOR_READ_IMAGE 全链路（守卫、stat、大小上限、mediaType 反查、读取失败）
 * - EDITOR_WRITE_FILE 版本仓库写入与 AGENT_FILE_CHANGE 广播（含窗口销毁/广播异常）
 * - EDITOR_REPLACE_IN_FILES 落盘缝回调、EDITOR_CATALOG_CHILDREN 同名过滤
 *
 * 审阅/提案车道已整体退役：confirm/reject/reject-all/批量处置/免审阅/待确认编辑的频道与组件
 * 一并删除，本文件不再有对应分支；路径台账登记只落版本仓库，不再改写提案目标路径。
 */
import { join } from 'node:path'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { mkdir as fsMkdir, mkdtemp, rm as fsRm, writeFile as fsWriteFileReal } from 'node:fs/promises'
import { hashString } from '../../../src/shared/hash.js'
import { tmpdir } from 'node:os'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { WindowManager } from '../../../src/main/window-manager.js'

type IpcHandler = (...args: unknown[]) => Promise<unknown>
const handlers = vi.hoisted(() => new Map<string, IpcHandler>())
const pdfBehavior = vi.hoisted(() => ({
  loadFile: (): Promise<void> => Promise.resolve(),
  executeJavaScript: (): Promise<unknown> => Promise.resolve(true),
  printToPDF: (): Promise<Buffer> => Promise.resolve(Buffer.from('%PDF-1.4 test')),
  printStarted: () => undefined as void,
}))
const appListeners = vi.hoisted(() => new Map<string, Array<(...args: unknown[]) => void>>())

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: IpcHandler) => {
      handlers.set(channel, handler)
    })
  },
  // 子进程崩溃快速失败（打印合成器）：app.on/removeListener 记录监听器供用例注入崩溃事件
  app: {
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      const list = appListeners.get(event) ?? []
      list.push(listener)
      appListeners.set(event, list)
    }),
    removeListener: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      const list = appListeners.get(event) ?? []
      appListeners.set(event, list.filter(item => item !== listener))
    }),
  },
  // PDF 导出车道：隐藏窗口加载临时 HTML 后 printToPDF；行为经 pdfBehavior 注入异常/超时
  BrowserWindow: class {
    webContents = {
      printToPDF: vi.fn(() => pdfBehavior.printToPDF()),
      executeJavaScript: vi.fn(() => pdfBehavior.executeJavaScript()),
      setBackgroundThrottling: vi.fn(),
    }
    loadFile = vi.fn(() => pdfBehavior.loadFile())
    loadURL = vi.fn().mockResolvedValue(undefined)
    isDestroyed = vi.fn(() => false)
    destroy = vi.fn()
  }
}))

// ── file-ops / design-catalog / status-store / search-ops：与 editor.spec.ts 同款隔离 mock ──
const { mockReadTree, mockReadFile, mockWriteFile, mockCreateEntry, mockRenameEntry, mockDeleteEntry, mockMoveEntry, mockCopyEntry, mockImportExternalEntries, mockResolveEntryAbsPath } = vi.hoisted(() => ({
  mockReadTree: vi.fn(),
  mockReadFile: vi.fn(),
  mockWriteFile: vi.fn(),
  mockCreateEntry: vi.fn(),
  mockRenameEntry: vi.fn(),
  mockDeleteEntry: vi.fn(),
  mockMoveEntry: vi.fn(),
  mockCopyEntry: vi.fn(),
  mockImportExternalEntries: vi.fn(),
  mockResolveEntryAbsPath: vi.fn()
}))

vi.mock('../../../src/main/fs/file-ops.js', () => ({
  readTree: mockReadTree,
  readFile: mockReadFile,
  writeFile: mockWriteFile,
  createEntry: mockCreateEntry,
  renameEntry: mockRenameEntry,
  deleteEntry: mockDeleteEntry,
  moveEntry: mockMoveEntry,
  copyEntry: mockCopyEntry,
  importExternalEntries: mockImportExternalEntries,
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
    getAllEntries: vi.fn(),
    isLocked: vi.fn()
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

vi.mock('../../../src/main/fs/search-ops.js', () => ({
  searchInFiles: mockSearchInFiles,
  replaceInFiles: mockReplaceInFiles
}))

// ── 整书导出（editor:export-book）协作链：书架名/扩展名消毒/章节装配/保存对话框 ──
// transfer（sanitizeFileName 真实实现）保持真实导入：默认文件名消毒规则本身是被断言对象
const { mockGetWorkspaceRoot, mockGetAppConfigPath, mockGetNovelRecord, mockCollectBookChapters, mockWriteBookTxt, mockShowSaveDialogFor } = vi.hoisted(() => ({
  mockGetWorkspaceRoot: vi.fn(),
  mockGetAppConfigPath: vi.fn(),
  mockGetNovelRecord: vi.fn(),
  mockCollectBookChapters: vi.fn(),
  mockWriteBookTxt: vi.fn(),
  mockShowSaveDialogFor: vi.fn()
}))

vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: mockGetWorkspaceRoot,
  getAppConfigPath: mockGetAppConfigPath
}))

// novel-ops 其余导出保持真实：transfer（本 spec 真实导入）要从这里取两个纯净函数
vi.mock('../../../src/main/fs/novel-ops.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getNovelRecord: mockGetNovelRecord
}))

vi.mock('../../../src/main/fs/book-export.js', () => ({
  collectBookChapters: mockCollectBookChapters,
  writeBookTxt: mockWriteBookTxt
}))

// 保存对话框的模态归属由 workspace-extra 的 export-novel 用例钉住，此处只验证选项构造与分支
vi.mock('../../../src/main/ipc/workspace.js', () => ({
  showSaveDialogFor: mockShowSaveDialogFor
}))

// ── 版本仓库：write-file、replace 落盘缝与路径台账登记的协作缝 ──
const { mockGetVersionRepository, mockIsVersionRepoPath, mockVersionWrite, mockRecordRename } = vi.hoisted(() => ({
  mockGetVersionRepository: vi.fn(),
  mockIsVersionRepoPath: vi.fn(),
  mockVersionWrite: vi.fn(),
  mockRecordRename: vi.fn()
}))

vi.mock('../../../src/main/agent/version-repository.js', () => ({
  getVersionRepository: mockGetVersionRepository,
}))

// 路径分流实现已拆到 version-paths（纯函数，不连 isomorphic-git）：只替换分流判据，
// 其余纯函数保留真实实现
vi.mock('../../../src/main/agent/version-paths.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../src/main/agent/version-paths.js')>()),
  isVersionRepoPath: mockIsVersionRepoPath,
}))

// ── node 内置 fs 部分 mock：read-image（fs/promises stat/readFile）、catalog-children（readdir）；
//    其余导出转发真实实现 ──
const { mockStatSync, mockFsStat, mockFsReadFile, mockReaddir, mockFsWriteFile, mockFsRename, mockFsRm } = vi.hoisted(() => ({
  mockStatSync: vi.fn(),
  mockFsStat: vi.fn(),
  mockFsReadFile: vi.fn(),
  mockReaddir: vi.fn(),
  mockFsWriteFile: vi.fn(),
  mockFsRename: vi.fn(),
  mockFsRm: vi.fn()
}))

const fspReal = vi.hoisted(() => ({
  writeFile: null as unknown as (...args: unknown[]) => unknown,
  rename: null as unknown as (...args: unknown[]) => unknown,
  rm: null as unknown as (...args: unknown[]) => unknown
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  // 默认走真实 statSync（剧本导出/血缘在读盘前用 statSync 做大小上限检查），个别用例可覆写注入故障
  mockStatSync.mockImplementation(actual.statSync as (...args: unknown[]) => unknown)
  return {
    ...actual,
    statSync: mockStatSync
  }
})

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  fspReal.writeFile = actual.writeFile as (...args: unknown[]) => unknown
  fspReal.rename = actual.rename as (...args: unknown[]) => unknown
  fspReal.rm = actual.rm as (...args: unknown[]) => unknown
  mockFsWriteFile.mockImplementation((...args: unknown[]) => fspReal.writeFile(...args))
  mockFsRename.mockImplementation((...args: unknown[]) => fspReal.rename(...args))
  mockFsRm.mockImplementation((...args: unknown[]) => fspReal.rm(...args))
  return {
    ...actual,
    stat: mockFsStat,
    readFile: mockFsReadFile,
    readdir: mockReaddir,
    writeFile: mockFsWriteFile,
    rename: mockFsRename,
    rm: mockFsRm
  }
})

import { registerEditorIpc } from '../../../src/main/ipc/editor.js'
import { C, setAppConstants } from '../../../src/shared/app-config.js'
import { hashOutlineContent } from '../../../src/main/fs/outline-store.js'

const { mockReadCharacterGraph } = vi.hoisted(() => ({ mockReadCharacterGraph: vi.fn() }))
vi.mock('../../../src/main/fs/character-graph-store.js', () => ({
  readCharacterGraph: (...args: unknown[]) => mockReadCharacterGraph(...args)
}))

const { mockResolveProjectWritingParams, mockSaveProjectWritingParams } = vi.hoisted(() => ({
  mockResolveProjectWritingParams: vi.fn(),
  mockSaveProjectWritingParams: vi.fn(),
}))
vi.mock('../../../src/main/settings/writing-params.js', () => ({
  resolveProjectWritingParams: mockResolveProjectWritingParams,
  saveProjectWritingParams: mockSaveProjectWritingParams,
}))

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }))

const { mockWriteLog } = vi.hoisted(() => ({ mockWriteLog: vi.fn() }))
vi.mock('../../../src/main/logger.js', () => ({ writeLog: mockWriteLog }))

const mockWindowManager = {
  getNovelCwd: vi.fn(),
  getNovelCwdByEvent: vi.fn(),
  getNovelIdByWebContents: vi.fn(),
  getWebContents: vi.fn(),
  broadcastRendererConfigChanged: vi.fn()
}
const windowManager = mockWindowManager as unknown as WindowManager

function getHandler(channel: string) {
  const h = handlers.get(channel)
  if (!h) throw new Error(`Handler not found for channel: ${channel}`)
  return h
}

/** 从常量表反查扩展名对应的 mediaType 键（断言取值真源 C().imageGeneration.mediaTypes） */
function mediaTypeForExt(ext: string): string | undefined {
  return Object.entries(C().imageGeneration.mediaTypes).find(([, mapped]) => mapped === ext)?.[0]
}

type ReadImageResult = { success: boolean; base64?: string; mediaType?: string; bytes?: number; reason?: string }

describe('registerEditorIpc 补充覆盖', () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>
  let consoleLogSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    handlers.clear()
    vi.clearAllMocks()
    mockFsWriteFile.mockReset()
    mockFsWriteFile.mockImplementation((...args: unknown[]) => fspReal.writeFile(...args))
    mockFsRename.mockReset()
    mockFsRename.mockImplementation((...args: unknown[]) => fspReal.rename(...args))
    mockFsRm.mockReset()
    mockFsRm.mockImplementation((...args: unknown[]) => fspReal.rm(...args))
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    mockWindowManager.getNovelCwd.mockReturnValue('/mock/cwd')
    mockWindowManager.getNovelCwdByEvent.mockReturnValue('/mock/cwd')
    mockWindowManager.getNovelIdByWebContents.mockReturnValue('novel-1')
    mockWindowManager.getWebContents.mockReturnValue({ send: mockSend })
    mockStatusStoreInstance.getAllEntries.mockReturnValue({ files: {}, directories: {} })
    mockReadTree.mockResolvedValue([])
    mockFsReadFile.mockRejectedValue(Object.assign(new Error('不存在'), { code: 'ENOENT' }))
    mockReaddir.mockResolvedValue([])
    mockSearchInFiles.mockResolvedValue({ files: [] })
    mockReplaceInFiles.mockResolvedValue({ results: [] })
    mockGetVersionRepository.mockReturnValue({ write: mockVersionWrite, recordRename: mockRecordRename })
    mockVersionWrite.mockResolvedValue(null)
    mockRecordRename.mockResolvedValue(null)
    mockIsVersionRepoPath.mockReturnValue(false)
    pdfBehavior.loadFile = () => Promise.resolve()
    pdfBehavior.executeJavaScript = () => Promise.resolve(true)
    pdfBehavior.printToPDF = () => Promise.resolve(Buffer.from('%PDF-1.4 test'))
    registerEditorIpc(windowManager)
  })

  afterEach(() => {
    consoleErrorSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  describe('create-entry 条目类型校验', () => {
    it('类型既非 file 也非 directory 时抛出', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_CREATE_ENTRY)
      await expect(handler({ sender: {} }, { parentPath: '正文', name: 'x', type: 'other' })).rejects.toThrow('文件条目类型无效')
      expect(mockCreateEntry).not.toHaveBeenCalled()
    })

    it('directory 类型合法，透传 createEntry', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_CREATE_ENTRY)
      const result = await handler({ sender: {} }, { parentPath: '正文', name: '新目录', type: 'directory' })
      expect(result).toEqual({ success: true })
      expect(mockCreateEntry).toHaveBeenCalledWith('/mock/cwd', '正文', '新目录', 'directory')
    })
  })

  describe('search/replace 入参校验', () => {
    it('搜索携带大小敏感与全词开关时原样透传', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_SEARCH_IN_FILES)
      await handler({ sender: {} }, { query: '目标', mode: 'find', caseSensitive: true, wholeWord: true })
      expect(mockSearchInFiles).toHaveBeenCalledWith('/mock/cwd', { query: '目标', mode: 'find', caseSensitive: true, wholeWord: true }, expect.any(AbortSignal))
    })

    it('搜索 mask 非字符串时抛出', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_SEARCH_IN_FILES)
      await expect(handler({ sender: {} }, { query: 'x', mode: 'find', mask: 123 })).rejects.toThrow('搜索参数无效')
    })

    it('搜索 mask 超过 512 字符时抛出', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_SEARCH_IN_FILES)
      await expect(handler({ sender: {} }, { query: 'x', mode: 'find', mask: 'a'.repeat(513) })).rejects.toThrow('搜索参数无效')
    })

    it('replace 模式搜索携带合法替换串时透传', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_SEARCH_IN_FILES)
      await handler({ sender: {} }, { query: 'a', mode: 'replace', replacement: 'b' })
      expect(mockSearchInFiles).toHaveBeenCalledWith('/mock/cwd', { query: 'a', mode: 'replace', replacement: 'b' }, expect.any(AbortSignal))
    })

    it('新搜索请求先中止上一次在途扫描（同窗口只保留最新 I/O）', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_SEARCH_IN_FILES)
      const signals: AbortSignal[] = []
      let release: (value: unknown) => void = () => undefined
      mockSearchInFiles.mockImplementationOnce((_cwd: string, _input: unknown, signal: AbortSignal) => {
        signals.push(signal)
        return new Promise(resolve => { release = resolve })
      })
      const sender = {}
      const first = handler({ sender }, { query: 'a', mode: 'find' })
      await Promise.resolve()
      mockSearchInFiles.mockResolvedValueOnce({ files: [], truncated: false, totalMatches: 0, totalFiles: 0, skippedOversize: [], skippedErrors: [] })
      await handler({ sender }, { query: 'b', mode: 'find' })
      expect(signals[0]?.aborted).toBe(true)
      release({ files: [], truncated: false, totalMatches: 0, totalFiles: 0, skippedOversize: [], skippedErrors: [] })
      await first
    })

    it('replace 模式搜索替换串超过对话文本上限时抛出', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_SEARCH_IN_FILES)
      const tooLong = 'a'.repeat(C().validation.chatTextMaxLength + 1)
      await expect(handler({ sender: {} }, { query: 'a', mode: 'replace', replacement: tooLong })).rejects.toThrow('搜索参数无效')
    })

    it('替换 paths 非数组时抛出', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_REPLACE_IN_FILES)
      await expect(handler({ sender: {} }, { query: 'x', replacement: 'y', paths: '正文/a.txt' })).rejects.toThrow('替换参数无效')
    })

    it('替换匹配开关非布尔时抛出', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_REPLACE_IN_FILES)
      await expect(handler({ sender: {} }, { query: 'x', replacement: 'y', paths: [], regex: 'yes' })).rejects.toThrow('替换参数无效')
    })

    it('替换 excludes 非数组时抛出', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_REPLACE_IN_FILES)
      await expect(handler({ sender: {} }, { query: 'x', replacement: 'y', paths: [], excludes: 'a' })).rejects.toThrow('替换参数无效')
    })

    it('替换 excludes index 非整数时抛出', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_REPLACE_IN_FILES)
      await expect(handler({ sender: {} }, { query: 'x', replacement: 'y', paths: ['正文/a.txt'], excludes: [{ path: '正文/a.txt', index: 1.5 }] })).rejects.toThrow('替换参数无效')
    })

    it('替换 visibleLimits 非数组时抛出', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_REPLACE_IN_FILES)
      await expect(handler({ sender: {} }, { query: 'x', replacement: 'y', paths: [], visibleLimits: 5 })).rejects.toThrow('替换参数无效')
    })

    it('替换 visibleLimits limit 非数值时抛出', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_REPLACE_IN_FILES)
      await expect(handler({ sender: {} }, { query: 'x', replacement: 'y', paths: [], visibleLimits: [{ path: '正文/a.txt', limit: '3' }] })).rejects.toThrow('替换参数无效')
    })

    it('替换 visibleLimits limit 非整数时抛出', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_REPLACE_IN_FILES)
      await expect(handler({ sender: {} }, { query: 'x', replacement: 'y', paths: [], visibleLimits: [{ path: '正文/a.txt', limit: 2.5 }] })).rejects.toThrow('替换参数无效')
    })

    it('替换 visibleLimits limit 为负数时抛出', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_REPLACE_IN_FILES)
      await expect(handler({ sender: {} }, { query: 'x', replacement: 'y', paths: [], visibleLimits: [{ path: '正文/a.txt', limit: -1 }] })).rejects.toThrow('替换参数无效')
    })

    it('合法 mask/excludes/visibleLimits 随替换入参整体透传', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_REPLACE_IN_FILES)
      await handler({ sender: {} }, {
        query: '目标',
        replacement: '新',
        paths: ['正文/a.txt'],
        mask: '*.md',
        excludes: [{ path: '正文/a.txt', index: 2 }],
        visibleLimits: [{ path: '正文/a.txt', limit: 5 }]
      })
      expect(mockReplaceInFiles).toHaveBeenCalledWith('/mock/cwd', {
        query: '目标',
        replacement: '新',
        paths: ['正文/a.txt'],
        mask: '*.md',
        excludes: [{ path: '正文/a.txt', index: 2 }],
        visibleLimits: [{ path: '正文/a.txt', limit: 5 }]
      }, expect.any(Function))
    })

    it('合法 revisions（路径 + 磁盘基线三元组）随替换入参整体透传（防并发覆盖写）', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_REPLACE_IN_FILES)
      const revision = { mtimeMs: 1_700_000_000_123, size: 2048, contentHash: 'a'.repeat(64) }
      await handler({ sender: {} }, {
        query: '目标',
        replacement: '新',
        paths: ['正文/a.txt'],
        revisions: [{ path: '正文/a.txt', revision }, { path: '正文/b.md', revision: { ...revision, size: 0 } }]
      })
      expect(mockReplaceInFiles).toHaveBeenCalledWith('/mock/cwd', {
        query: '目标',
        replacement: '新',
        paths: ['正文/a.txt'],
        revisions: [
          { path: '正文/a.txt', revision },
          { path: '正文/b.md', revision: { ...revision, size: 0 } }
        ]
      }, expect.any(Function))
    })

    it('替换 revisions 非数组时抛出', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_REPLACE_IN_FILES)
      await expect(handler({ sender: {} }, { query: 'x', replacement: 'y', paths: [], revisions: 'a' })).rejects.toThrow('替换参数无效')
      await expect(handler({ sender: {} }, {
        query: 'x', replacement: 'y', paths: [],
        revisions: Array.from({ length: C().validation.editorReplacePathsMax + 1 }, () => ({ path: 'a.md' })),
      })).rejects.toThrow('替换参数无效')
    })

    it('替换 revisions 条目非对象、路径非法或缺 revision 时抛出', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_REPLACE_IN_FILES)
      const revision = { mtimeMs: 1, size: 2, contentHash: 'a'.repeat(64) }
      await expect(handler({ sender: {} }, { query: 'x', replacement: 'y', paths: [], revisions: ['正文/a.txt'] }))
        .rejects.toThrow('替换参数无效')
      await expect(handler({ sender: {} }, { query: 'x', replacement: 'y', paths: [], revisions: [{ path: '../越界.md', revision }] }))
        .rejects.toThrow('替换参数无效')
      await expect(handler({ sender: {} }, { query: 'x', replacement: 'y', paths: [], revisions: [{ path: '正文/a.txt' }] }))
        .rejects.toThrow('替换参数无效')
    })

    it.each([
      ['mtimeMs 非数值', { size: 1, contentHash: 'a'.repeat(64) }],
      ['mtimeMs 非有限值', { mtimeMs: Number.POSITIVE_INFINITY, size: 1, contentHash: 'a'.repeat(64) }],
      ['size 非数值', { mtimeMs: 1, contentHash: 'a'.repeat(64) }],
      ['size 非整数', { mtimeMs: 1, size: 1.5, contentHash: 'a'.repeat(64) }],
      ['size 为负数', { mtimeMs: 1, size: -1, contentHash: 'a'.repeat(64) }],
      ['contentHash 非字符串', { mtimeMs: 1, size: 1, contentHash: 123 }],
      ['contentHash 非 64 位小写 hex', { mtimeMs: 1, size: 1, contentHash: 'A'.repeat(64) }],
    ])('替换 revisions 基线非法（%s）时抛出：基线是并发写保护，错配必须拒绝', async (_label, badRevision) => {
      const handler = getHandler(C().ipcChannels.EDITOR_REPLACE_IN_FILES)
      await expect(handler({ sender: {} }, {
        query: 'x', replacement: 'y', paths: ['正文/a.txt'], revisions: [{ path: '正文/a.txt', revision: badRevision }],
      })).rejects.toThrow('替换参数无效')
      expect(mockReplaceInFiles).not.toHaveBeenCalled()
    })
  })

  describe('resolveNovelId 与状态合并', () => {
    it('read-tree 携带 sender 时按窗口归属解析 novelId', async () => {
      const sender = {}
      mockReadTree.mockResolvedValue([{ name: 'a.md', type: 'file', path: 'a.md' }])
      const handler = getHandler(C().ipcChannels.EDITOR_READ_TREE)
      const result = await handler({ sender }, 'payload-id')
      expect(mockWindowManager.getNovelIdByWebContents).toHaveBeenCalledWith(sender)
      expect(mockWindowManager.getNovelCwd).toHaveBeenCalledWith('novel-1')
      expect(result).toEqual({ tree: [{ name: 'a.md', type: 'file', path: 'a.md' }] })
    })

    it('read-tree sender 未登记（窗口已关）时抛出，payload 不构成解析回退', async () => {
      mockWindowManager.getNovelIdByWebContents.mockReturnValueOnce(null)
      const handler = getHandler(C().ipcChannels.EDITOR_READ_TREE)
      await expect(handler({ sender: {} }, 'novel-1')).rejects.toThrow('小说窗口未打开')
      expect(mockWindowManager.getNovelCwd).not.toHaveBeenCalled()
    })

    it('台账只读装载失败时 fail-closed 拒绝返回目录树（不重建台账）', async () => {
      mockReadTree.mockResolvedValue([{ name: 'a.md', type: 'file', path: 'a.md' }])
      const loadForRead = vi.mocked(
        (await import('../../../src/main/fs/status-store.js')).StatusStore.loadForRead,
      )
      loadForRead.mockRejectedValueOnce(new Error('状态文件损坏，无法确认文件锁定状态，已拒绝写入'))
      const handler = getHandler(C().ipcChannels.EDITOR_READ_TREE)
      await expect(handler({ sender: {} }, 'novel-1')).rejects.toThrow('状态文件损坏')
    })

    it('台账显式 unlocked 状态合并为 unlocked 且不标直接锁定', async () => {
      mockReadTree.mockResolvedValue([
        { name: 'a.md', type: 'file', path: 'a.md' }
      ])
      mockStatusStoreInstance.getAllEntries.mockReturnValue({
        files: { 'a.md': { status: 'unlocked' } },
        directories: {}
      })
      const handler = getHandler(C().ipcChannels.EDITOR_READ_TREE)
      const result = (await handler({ sender: {} }, 'novel-1')) as {
        tree: Array<{ status?: string; lockDirect?: boolean }>
      }
      expect(result.tree[0]).toMatchObject({ status: 'unlocked', lockDirect: false })
    })

    it('章节状态递归合并到嵌套子节点', async () => {
      mockReadTree.mockResolvedValue([
        { name: '正文', type: 'directory', path: '正文', children: [{ name: 'c1.md', type: 'file', path: '正文/c1.md' }] },
        { name: 'a.md', type: 'file', path: 'a.md' }
      ])
      mockStatusStoreInstance.getAllEntries.mockReturnValue({ files: { '正文/c1.md': { status: 'locked' } }, directories: {} })
      const handler = getHandler(C().ipcChannels.EDITOR_READ_TREE)
      const result = (await handler({ sender: {} }, 'novel-1')) as { tree: Array<{ status?: string; children?: Array<{ status?: string }> }> }
      expect(result.tree[0].children?.[0].status).toBe('locked')
      expect(result.tree[1].status).toBeUndefined()
    })

    it('目录锁定向下继承：后代带生效状态但不标直接锁定', async () => {
      mockReadTree.mockResolvedValue([
        { name: '正文', type: 'directory', path: '正文', children: [{ name: 'c1.md', type: 'file', path: '正文/c1.md' }] },
      ])
      mockStatusStoreInstance.getAllEntries.mockReturnValue({
        files: {},
        directories: { '正文': { status: 'locked' } },
      })
      const handler = getHandler(C().ipcChannels.EDITOR_READ_TREE)
      const result = (await handler({ sender: {} }, 'novel-1')) as {
        tree: Array<{ status?: string; lockDirect?: boolean; children?: Array<{ status?: string; lockDirect?: boolean }> }>
      }
      expect(result.tree[0]).toMatchObject({ status: 'locked', lockDirect: true })
      expect(result.tree[0].children?.[0]).toMatchObject({ status: 'locked', lockDirect: false })
    })

    it('锁定台账键与节点路径大小写拼写不一致时仍命中（执法与展示同一归一键）', async () => {
      mockReadTree.mockResolvedValue([
        { name: '正文', type: 'directory', path: '正文', children: [{ name: 'c1.md', type: 'file', path: '正文/c1.md' }] },
      ])
      // 台账键写成大写变体（外部改名/手工编辑 status.json 的真实场景）：
      // 展示面若按精确键合并，Windows 上徽章会消失而写执法仍生效——合并必须走归一键
      mockStatusStoreInstance.getAllEntries.mockReturnValue({
        files: { '正文/C1.md': { status: 'locked' } },
        directories: {},
      })
      const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
      try {
        const handler = getHandler(C().ipcChannels.EDITOR_READ_TREE)
        const result = (await handler({ sender: {} }, 'novel-1')) as {
          tree: Array<{ children?: Array<{ status?: string }> }>
        }
        expect(result.tree[0]?.children?.[0]?.status).toBe('locked')
      } finally {
        Object.defineProperty(process, 'platform', descriptor)
      }
    })
  })

  describe('read-image 图片预览', () => {
    beforeEach(() => {
      mockResolveEntryAbsPath.mockReturnValue({ absPath: '/mock/cwd/设计/封面.png' })
      mockFsStat.mockResolvedValue({ isFile: () => true, size: 3 })
    })

    it('cwd 为 null 时抛出', async () => {
      mockWindowManager.getNovelCwdByEvent.mockReturnValue(null)
      const handler = getHandler(C().ipcChannels.EDITOR_READ_IMAGE)
      await expect(handler({ sender: {} }, { path: '设计/封面.png' })).rejects.toThrow('小说窗口未打开')
    })

    it('参数非对象时抛出', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_READ_IMAGE)
      await expect(handler({ sender: {} }, '设计/封面.png')).rejects.toThrow('图片预览参数无效')
    })

    it('路径含遍历段时抛出', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_READ_IMAGE)
      await expect(handler({ sender: {} }, { path: '../outside.png' })).rejects.toThrow('图片路径无效')
    })

    it('非图片扩展名拒绝预览', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_READ_IMAGE)
      const result = (await handler({ sender: {} }, { path: 'a.md' })) as ReadImageResult
      expect(result).toEqual({ success: false, reason: '仅支持预览图片文件' })
      expect(mockResolveEntryAbsPath).not.toHaveBeenCalled()
    })

    it('路径守卫抛出 Error 时透出错误消息', async () => {
      mockResolveEntryAbsPath.mockImplementation(() => { throw new Error('越界') })
      const handler = getHandler(C().ipcChannels.EDITOR_READ_IMAGE)
      const result = (await handler({ sender: {} }, { path: '设计/封面.png' })) as ReadImageResult
      expect(result).toEqual({ success: false, reason: '越界' })
    })

    it('路径守卫抛出非 Error 时回退为图片路径无效', async () => {
      mockResolveEntryAbsPath.mockImplementation(() => { throw 'boom' })
      const handler = getHandler(C().ipcChannels.EDITOR_READ_IMAGE)
      const result = (await handler({ sender: {} }, { path: '设计/封面.png' })) as ReadImageResult
      expect(result).toEqual({ success: false, reason: '图片路径无效' })
    })

    it('路径守卫抛出空消息 Error 时回退为图片路径无效', async () => {
      mockResolveEntryAbsPath.mockImplementation(() => { throw new Error('') })
      const handler = getHandler(C().ipcChannels.EDITOR_READ_IMAGE)
      const result = (await handler({ sender: {} }, { path: '设计/封面.png' })) as ReadImageResult
      expect(result).toEqual({ success: false, reason: '图片路径无效' })
    })

    it('目标不是普通文件时拒绝预览', async () => {
      mockFsStat.mockResolvedValue({ isFile: () => false, size: 0 })
      const handler = getHandler(C().ipcChannels.EDITOR_READ_IMAGE)
      const result = (await handler({ sender: {} }, { path: '设计/封面.png' })) as ReadImageResult
      expect(result).toEqual({ success: false, reason: C().uiMessages.imagePreviewNotFile })
    })

    it('超过预览大小上限时拒绝', async () => {
      mockFsStat.mockResolvedValue({ isFile: () => true, size: C().imageGeneration.maxFileSizeBytes + 1 })
      const handler = getHandler(C().ipcChannels.EDITOR_READ_IMAGE)
      const result = (await handler({ sender: {} }, { path: '设计/封面.png' })) as ReadImageResult
      expect(result).toEqual({ success: false, reason: '图片超过预览大小上限' })
    })

    it('PNG 预览成功返回 base64、映射 mediaType 与字节数', async () => {
      const buffer = Buffer.from([0x89, 0x50, 0x4e])
      mockFsReadFile.mockResolvedValue(buffer)
      const handler = getHandler(C().ipcChannels.EDITOR_READ_IMAGE)
      const result = (await handler({ sender: {} }, { path: '设计/封面.png' })) as ReadImageResult
      expect(result).toEqual({ success: true, base64: buffer.toString('base64'), mediaType: mediaTypeForExt('.png'), bytes: 3 })
      expect(mockFsStat).toHaveBeenCalledWith('/mock/cwd/设计/封面.png')
      expect(mockFsReadFile).toHaveBeenCalledWith('/mock/cwd/设计/封面.png')
    })

    it('.jpeg 与 .jpg 同归 jpeg 媒体类型', async () => {
      mockResolveEntryAbsPath.mockReturnValue({ absPath: '/mock/cwd/设计/a.jpeg' })
      mockFsReadFile.mockResolvedValue(Buffer.from([0xff, 0xd8]))
      const handler = getHandler(C().ipcChannels.EDITOR_READ_IMAGE)
      const result = (await handler({ sender: {} }, { path: '设计/a.jpeg' })) as ReadImageResult
      expect(result).toEqual({ success: true, base64: Buffer.from([0xff, 0xd8]).toString('base64'), mediaType: mediaTypeForExt('.jpg'), bytes: 2 })
    })

    it('mediaTypes 覆盖表缺失该扩展名时回退 application/octet-stream', async () => {
      // 出厂常量下白名单扩展名全部可反查（回退臂不可达）；工作空间覆盖（.inkmind/constants.json
      // 深合并）可裁剪 mediaTypes，此时回退臂为生产可达路径——经 setAppConstants 注入定制值验证
      const factory = C()
      try {
        setAppConstants({ ...factory, imageGeneration: { ...factory.imageGeneration, mediaTypes: { 'image/png': '.png' } } })
        mockResolveEntryAbsPath.mockReturnValue({ absPath: '/mock/cwd/设计/a.webp' })
        mockFsReadFile.mockResolvedValue(Buffer.from([1]))
        const handler = getHandler(C().ipcChannels.EDITOR_READ_IMAGE)
        const result = (await handler({ sender: {} }, { path: '设计/a.webp' })) as ReadImageResult
        expect(result).toEqual({ success: true, base64: Buffer.from([1]).toString('base64'), mediaType: 'application/octet-stream', bytes: 1 })
      } finally {
        setAppConstants(factory)
      }
    })

    it('读取异常时记录日志并返回失败原因', async () => {
      mockFsReadFile.mockRejectedValue(new Error('EIO'))
      const handler = getHandler(C().ipcChannels.EDITOR_READ_IMAGE)
      const result = (await handler({ sender: {} }, { path: '设计/封面.png' })) as ReadImageResult
      expect(result).toEqual({ success: false, reason: C().uiMessages.imagePreviewFailed })
      expect(consoleErrorSpy).toHaveBeenCalled()
    })

    it('读取 ENOENT 时报「不存在或已被移动」，与其他 errno 区分', async () => {
      mockFsReadFile.mockRejectedValue(Object.assign(new Error('gone'), { code: 'ENOENT' }))
      const handler = getHandler(C().ipcChannels.EDITOR_READ_IMAGE)
      const result = (await handler({ sender: {} }, { path: '设计/封面.png' })) as ReadImageResult
      expect(result).toEqual({ success: false, reason: C().uiMessages.imagePreviewMissing })
    })

    it('读取 EACCES 时透出权限原因（不再一律报文件不存在）', async () => {
      mockFsReadFile.mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }))
      const handler = getHandler(C().ipcChannels.EDITOR_READ_IMAGE)
      const result = (await handler({ sender: {} }, { path: '设计/封面.png' })) as ReadImageResult
      expect(result).toEqual({ success: false, reason: C().uiMessages.entryOpErrors.EACCES })
    })
  })

  describe('write-file 写入与版本事件', () => {
    it('content 非字符串时抛出', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_WRITE_FILE)
      await expect(handler({ sender: {} }, { filePath: '正文/a.md', content: 42 })).rejects.toThrow('文件内容无效')
    })

    it('novelId 为 null 时抛出', async () => {
      mockWindowManager.getNovelIdByWebContents.mockReturnValue(null)
      const handler = getHandler(C().ipcChannels.EDITOR_WRITE_FILE)
      await expect(handler({ sender: {} }, { filePath: '正文/a.md', content: 'x' })).rejects.toThrow('小说窗口未打开')
    })

    it('版本化路径经版本仓库写入并广播版本事件', async () => {
      mockIsVersionRepoPath.mockReturnValue(true)
      const fileChange = { versionId: 'v1' }
      mockVersionWrite.mockResolvedValue(fileChange)
      const handler = getHandler(C().ipcChannels.EDITOR_WRITE_FILE)
      const result = await handler({ sender: {} }, { filePath: '正文/a.md', content: '新内容' })
      expect(result).toEqual({ success: true })
      expect(mockGetVersionRepository).toHaveBeenCalledWith('/mock/cwd', 'novel-1')
      expect(mockVersionWrite).toHaveBeenCalledWith({ filePath: '正文/a.md', content: '新内容', expectedContent: undefined, source: 'user' })
      expect(mockSend).toHaveBeenCalledWith(C().ipcChannels.AGENT_FILE_CHANGE, fileChange)
      expect(mockWriteFile).not.toHaveBeenCalled()
    })

    it('写前比较基准（expectedContent）透传到两条写路径：版本仓库与纯落盘旁路', async () => {
      // 版本仓库路径：基准交给版本库的 CAS（磁盘已变即拒写）
      mockIsVersionRepoPath.mockReturnValue(true)
      mockVersionWrite.mockResolvedValue({ versionId: 'v1' })
      const handler = getHandler(C().ipcChannels.EDITOR_WRITE_FILE)
      await handler({ sender: {} }, { filePath: '正文/a.md', content: '新内容', expectedContent: '磁盘上的旧内容' })
      expect(mockVersionWrite).toHaveBeenCalledWith({
        filePath: '正文/a.md',
        content: '新内容',
        expectedContent: '磁盘上的旧内容',
        source: 'user',
      })
      // 纯落盘旁路：基准同样透传（file-ops 锁内比较）
      mockIsVersionRepoPath.mockReturnValue(false)
      await handler({ sender: {} }, { filePath: '资料库/a.csv', content: 'a,b', expectedContent: '磁盘上的旧内容' })
      expect(mockWriteFile).toHaveBeenCalledWith('/mock/cwd', '资料库/a.csv', 'a,b', '磁盘上的旧内容')
    })

    it('写前比较基准非法（非字符串）→ 中文拒绝（不静默忽略基准）', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_WRITE_FILE)
      await expect(handler({ sender: {} }, { filePath: '正文/a.md', content: 'x', expectedContent: 42 }))
        .rejects.toThrow('磁盘比较基准无效')
    })

    it('写前比较基准允许空串（空文件的基准即空串，不得判非法）', async () => {
      mockIsVersionRepoPath.mockReturnValue(false)
      const handler = getHandler(C().ipcChannels.EDITOR_WRITE_FILE)
      await expect(handler({ sender: {} }, { filePath: '正文/空.txt', content: '首段', expectedContent: '' }))
        .resolves.toEqual({ success: true })
      expect(mockWriteFile).toHaveBeenCalledWith('/mock/cwd', '正文/空.txt', '首段', '')
    })

    it('窗口 WebContents 已销毁时跳过广播仍保存成功', async () => {
      mockIsVersionRepoPath.mockReturnValue(true)
      mockVersionWrite.mockResolvedValue({ versionId: 'v1' })
      mockWindowManager.getWebContents.mockReturnValue(null)
      const handler = getHandler(C().ipcChannels.EDITOR_WRITE_FILE)
      await expect(handler({ sender: {} }, { filePath: '正文/a.md', content: 'x' })).resolves.toEqual({ success: true })
    })

    it('广播异常仅记录日志，不影响保存结果', async () => {
      mockIsVersionRepoPath.mockReturnValue(true)
      mockVersionWrite.mockResolvedValue({ versionId: 'v1' })
      mockSend.mockImplementation(() => { throw new Error('send fail') })
      const handler = getHandler(C().ipcChannels.EDITOR_WRITE_FILE)
      await expect(handler({ sender: {} }, { filePath: '正文/a.md', content: 'x' })).resolves.toEqual({ success: true })
      expect(consoleErrorSpy).toHaveBeenCalled()
    })

    it('版本写入无变更事件时不广播', async () => {
      mockIsVersionRepoPath.mockReturnValue(true)
      mockVersionWrite.mockResolvedValue(null)
      const handler = getHandler(C().ipcChannels.EDITOR_WRITE_FILE)
      await expect(handler({ sender: {} }, { filePath: '正文/a.md', content: 'x' })).resolves.toEqual({ success: true })
      expect(mockSend).not.toHaveBeenCalled()
    })

    it('版本仓库管辖外路径直接落盘（纯保存旁路）', async () => {
      mockIsVersionRepoPath.mockReturnValue(false)
      const handler = getHandler(C().ipcChannels.EDITOR_WRITE_FILE)
      const result = await handler({ sender: {} }, { filePath: '资料库/a.csv', content: 'a,b' })
      expect(result).toEqual({ success: true })
      expect(mockWriteFile).toHaveBeenCalledWith('/mock/cwd', '资料库/a.csv', 'a,b', undefined)
      expect(mockVersionWrite).not.toHaveBeenCalled()
    })

    it('切新谓词后杂项 .json 入版本历史（有意行为变化）', async () => {
      // isVersionRepoPath 白名单含 .json：资料库 .json 不再走旁路，经版本仓库写入并广播
      mockIsVersionRepoPath.mockReturnValue(true)
      mockVersionWrite.mockResolvedValue({ versionId: 'v2' })
      const handler = getHandler(C().ipcChannels.EDITOR_WRITE_FILE)
      await expect(handler({ sender: {} }, { filePath: '资料库/设定.json', content: '{}' })).resolves.toEqual({ success: true })
      expect(mockVersionWrite).toHaveBeenCalledWith(expect.objectContaining({ filePath: '资料库/设定.json', source: 'user' }))
      expect(mockWriteFile).not.toHaveBeenCalled()
    })
  })

  describe('文件树操作 cwd 守卫', () => {
    it('create/rename/delete/move/copy 在窗口未打开时统一抛出', async () => {
      mockWindowManager.getNovelCwdByEvent.mockReturnValue(null)
      const channels = C().ipcChannels
      const cases: Array<[string, unknown]> = [
        [channels.EDITOR_CREATE_ENTRY, { parentPath: '正文', name: 'x', type: 'file' }],
        [channels.EDITOR_RENAME_ENTRY, { oldPath: 'a.md', newName: 'b.md' }],
        [channels.EDITOR_DELETE_ENTRY, { path: 'a.md' }],
        [channels.EDITOR_MOVE_ENTRY, { srcPath: 'a.md', destDirPath: '正文' }],
        [channels.EDITOR_COPY_ENTRY, { srcPath: 'a.md', destDirPath: '正文' }],
        [channels.EDITOR_IMPORT_EXTERNAL, { sourcePaths: ['C:/外部/a.md'], destDirPath: '资料库' }]
      ]
      for (const [channel, payload] of cases) {
        await expect(getHandler(channel)({ sender: {} }, payload)).rejects.toThrow('小说窗口未打开')
      }
      expect(mockCreateEntry).not.toHaveBeenCalled()
      expect(mockRenameEntry).not.toHaveBeenCalled()
      expect(mockDeleteEntry).not.toHaveBeenCalled()
      expect(mockMoveEntry).not.toHaveBeenCalled()
      expect(mockCopyEntry).not.toHaveBeenCalled()
      expect(mockImportExternalEntries).not.toHaveBeenCalled()
    })

    it('importExternal：参数校验拒绝空列表/非数组/超上限/空白路径', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_IMPORT_EXTERNAL)
      await expect(handler({ sender: {} }, { sourcePaths: 'C:/a.md', destDirPath: '资料库' })).rejects.toThrow('外部路径列表无效')
      await expect(handler({ sender: {} }, { sourcePaths: ['   '], destDirPath: '资料库' })).rejects.toThrow('第 1 个外部路径无效')
      await expect(handler({ sender: {} }, { sourcePaths: [42], destDirPath: '资料库' })).rejects.toThrow('第 1 个外部路径无效')
      await expect(handler({ sender: {} }, { sourcePaths: [], destDirPath: '..' })).rejects.toThrow('目标目录路径无效')
      const many = Array.from({ length: 201 }, (_, index) => `C:/外部/${index}.md`)
      await expect(handler({ sender: {} }, { sourcePaths: many, destDirPath: '资料库' })).rejects.toThrow('一次最多导入 200 个外部条目')
      expect(mockImportExternalEntries).not.toHaveBeenCalled()
    })

    it('importExternal：合法请求透传工作空间 cwd 与目标目录，返回导入明细与错误清单', async () => {
      const result = {
        entries: [{ sourcePath: 'C:/外部/a.md', finalPath: '资料库/a.md', kind: 'file' }],
        errors: [{ sourcePath: 'C:/外部/b.md', reason: '路径不存在或不可访问' }],
      }
      mockImportExternalEntries.mockResolvedValue(result)
      const handler = getHandler(C().ipcChannels.EDITOR_IMPORT_EXTERNAL)
      await expect(handler({ sender: {} }, { sourcePaths: ['C:/外部/a.md', 'C:/外部/b.md'], destDirPath: '资料库' }))
        .resolves.toEqual({ success: true, ...result })
      expect(mockImportExternalEntries).toHaveBeenCalledWith('/mock/cwd', '资料库', ['C:/外部/a.md', 'C:/外部/b.md'])
    })
  })

  describe('rename/move 路径台账登记', () => {
    it('重命名成功后登记版本台账（原路径 → 新路径）', async () => {
      mockRenameEntry.mockResolvedValue({ finalName: 'b.md' })
      mockRecordRename.mockResolvedValue({ from: '正文/a.md', to: '正文/b.md' })
      const handler = getHandler(C().ipcChannels.EDITOR_RENAME_ENTRY)
      await expect(handler({ sender: {} }, { oldPath: '正文/a.md', newName: 'b.md' }))
        .resolves.toEqual({ success: true, finalName: 'b.md' })
      // 台账登记为 void 挂起（登记失败不回滚磁盘重命名）：等待落定后断言
      await vi.waitFor(() => expect(mockRecordRename).toHaveBeenCalledWith('正文/a.md', '正文/b.md'))
      expect(mockGetVersionRepository).toHaveBeenCalledWith('/mock/cwd', 'novel-1')
    })

    it('移动到工作空间根：新路径按裸文件名登记并回传 finalPath', async () => {
      mockMoveEntry.mockResolvedValue(undefined)
      mockRecordRename.mockResolvedValue(null)
      const handler = getHandler(C().ipcChannels.EDITOR_MOVE_ENTRY)
      await expect(handler({ sender: {} }, { srcPath: '正文/a.md', destDirPath: './' }))
        .resolves.toEqual({ success: true, finalPath: 'a.md' })
      await vi.waitFor(() => expect(mockRecordRename).toHaveBeenCalledWith('正文/a.md', 'a.md'))
    })

    it('移动到子目录：回传主进程物化的 finalPath，与台账登记同值', async () => {
      mockMoveEntry.mockResolvedValue(undefined)
      mockRecordRename.mockResolvedValue(null)
      const handler = getHandler(C().ipcChannels.EDITOR_MOVE_ENTRY)
      await expect(handler({ sender: {} }, { srcPath: '正文/a.md', destDirPath: '正文/归档/' }))
        .resolves.toEqual({ success: true, finalPath: '正文/归档/a.md' })
      await vi.waitFor(() => expect(mockRecordRename).toHaveBeenCalledWith('正文/a.md', '正文/归档/a.md'))
    })

    it('台账登记抛错只留痕，不影响已完成的磁盘重命名回执', async () => {
      mockRenameEntry.mockResolvedValue({ finalName: 'b.md' })
      mockRecordRename.mockRejectedValue(new Error('版本库不可用'))
      const handler = getHandler(C().ipcChannels.EDITOR_RENAME_ENTRY)
      // 磁盘重命名已完成，登记失败不得把它变成一次失败请求（用户看到「重命名失败」会重试出双份）
      await expect(handler({ sender: {} }, { oldPath: '正文/a.md', newName: 'b.md' }))
        .resolves.toEqual({ success: true, finalName: 'b.md' })
      await vi.waitFor(() => {
        expect(mockWriteLog).toHaveBeenCalledWith(
          'warn', 'editor',
          expect.stringContaining('路径重命名台账登记失败（磁盘重命名已完成）'),
        )
      })
    })

    it('窗口归属解析不到（窗口已关）时跳过台账登记', async () => {
      mockRenameEntry.mockResolvedValue({ finalName: 'b.md' })
      mockWindowManager.getNovelIdByWebContents.mockReturnValue(null)
      const handler = getHandler(C().ipcChannels.EDITOR_RENAME_ENTRY)
      await expect(handler({ sender: {} }, { oldPath: '正文/a.md', newName: 'b.md' }))
        .resolves.toEqual({ success: true, finalName: 'b.md' })
      expect(mockGetVersionRepository).not.toHaveBeenCalled()
    })
  })

  describe('replace-in-files 落盘缝', () => {
    beforeEach(() => {
      // 版本仓库管辖路径：写入缝经版本仓库；非版本旁路由「非版本仓库管辖路径退回纯落盘」用例单独钉住
      mockIsVersionRepoPath.mockReturnValue(true)
    })

    it('novelId 为 null 时抛出', async () => {
      mockWindowManager.getNovelIdByWebContents.mockReturnValue(null)
      const handler = getHandler(C().ipcChannels.EDITOR_REPLACE_IN_FILES)
      await expect(handler({ sender: {} }, { query: 'x', replacement: 'y', paths: ['正文/a.txt'] })).rejects.toThrow('小说窗口未打开')
    })

    /** 让 replaceInFiles mock 调用第 3 参 write 回调（落盘缝），复现真实替换的写盘时序 */
    function replaceInvokingWrite() {
      mockReplaceInFiles.mockImplementation(async (_cwd: unknown, _input: unknown, write: (filePath: string, content: string, expectedContent: string) => Promise<void>) => {
        await write('正文/a.txt', '新内容', '旧内容')
        return { results: ['done'] }
      })
    }

    it('落盘缝经版本仓库写入并广播版本事件', async () => {
      replaceInvokingWrite()
      const fileChange = { versionId: 'v2' }
      mockVersionWrite.mockResolvedValue(fileChange)
      const handler = getHandler(C().ipcChannels.EDITOR_REPLACE_IN_FILES)
      const result = await handler({ sender: {} }, { query: '旧', replacement: '新', paths: ['正文/a.txt'] })
      expect(result).toEqual({ results: ['done'] })
      expect(mockVersionWrite).toHaveBeenCalledWith({ filePath: '正文/a.txt', content: '新内容', expectedContent: '旧内容', source: 'user' })
      expect(mockSend).toHaveBeenCalledWith(C().ipcChannels.AGENT_FILE_CHANGE, fileChange)
    })

    it('非版本仓库管辖路径退回纯落盘（搜索作用域含 .csv/.yaml 等非版本文件）', async () => {
      replaceInvokingWrite()
      mockIsVersionRepoPath.mockReturnValue(false)
      const handler = getHandler(C().ipcChannels.EDITOR_REPLACE_IN_FILES)
      await expect(handler({ sender: {} }, { query: '旧', replacement: '新', paths: ['资料库/a.csv'] }))
        .resolves.toEqual({ results: ['done'] })
      // 与 EDITOR_WRITE_FILE 同口径分流：不触版本仓库、不广播版本事件，写入由 file-ops.writeFile 承担
      expect(mockWriteFile).toHaveBeenCalledWith('/mock/cwd', '正文/a.txt', '新内容', '旧内容')
      expect(mockVersionWrite).not.toHaveBeenCalled()
      expect(mockSend).not.toHaveBeenCalled()
    })

    it('落盘缝无变更事件时不广播', async () => {
      replaceInvokingWrite()
      mockVersionWrite.mockResolvedValue(null)
      const handler = getHandler(C().ipcChannels.EDITOR_REPLACE_IN_FILES)
      await expect(handler({ sender: {} }, { query: '旧', replacement: '新', paths: [] })).resolves.toEqual({ results: ['done'] })
      expect(mockSend).not.toHaveBeenCalled()
    })

    it('落盘缝广播异常仅记录日志', async () => {
      replaceInvokingWrite()
      mockVersionWrite.mockResolvedValue({ versionId: 'v2' })
      mockSend.mockImplementation(() => { throw new Error('send fail') })
      const handler = getHandler(C().ipcChannels.EDITOR_REPLACE_IN_FILES)
      await expect(handler({ sender: {} }, { query: '旧', replacement: '新', paths: [] })).resolves.toEqual({ results: ['done'] })
      expect(consoleErrorSpy).toHaveBeenCalled()
    })

    it('落盘缝窗口 WebContents 已销毁时跳过广播', async () => {
      replaceInvokingWrite()
      mockVersionWrite.mockResolvedValue({ versionId: 'v2' })
      mockWindowManager.getWebContents.mockReturnValue(null)
      const handler = getHandler(C().ipcChannels.EDITOR_REPLACE_IN_FILES)
      await expect(handler({ sender: {} }, { query: '旧', replacement: '新', paths: [] })).resolves.toEqual({ results: ['done'] })
      expect(mockSend).not.toHaveBeenCalled()
    })
  })

  describe('catalog-children 同名过滤', () => {
    it('已存在的同名兄弟目录从建议中过滤', async () => {
      mockGetCatalogChildren.mockReturnValue([{ name: '正文', path: '正文' }, { name: '设计', path: '设计' }])
      mockReaddir.mockResolvedValue([{ name: '正文' }, { name: 'x' }])
      const handler = getHandler(C().ipcChannels.EDITOR_CATALOG_CHILDREN)
      const result = await handler({ sender: {} }, { parentPath: '.' })
      expect(result).toEqual({ options: [{ name: '设计', path: '设计' }] })
      expect(mockReaddir).toHaveBeenCalledWith(join('/mock/cwd', '.'), { withFileTypes: true })
    })

    it('父目录不可读时回退为全部建议', async () => {
      mockGetCatalogChildren.mockReturnValue([{ name: '正文', path: '正文' }, { name: '设计', path: '设计' }])
      mockReaddir.mockRejectedValue(Object.assign(new Error('不存在'), { code: 'ENOENT' }))
      const handler = getHandler(C().ipcChannels.EDITOR_CATALOG_CHILDREN)
      const result = await handler({ sender: {} }, { parentPath: '已删除目录' })
      expect(result).toEqual({ options: [{ name: '正文', path: '正文' }, { name: '设计', path: '设计' }] })
      // 父目录缺失是预期降级：不留痕
      expect(mockWriteLog).not.toHaveBeenCalled()
    })

    it('非 ENOENT/ENOTDIR 故障（EACCES）留痕后回退为全部建议', async () => {
      mockGetCatalogChildren.mockReturnValue([{ name: '正文', path: '正文' }])
      mockReaddir.mockRejectedValue(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }))
      const handler = getHandler(C().ipcChannels.EDITOR_CATALOG_CHILDREN)
      const result = await handler({ sender: {} }, { parentPath: '受限目录' })
      // 真实故障不再被静默降成「无可选目录」：降级照旧但留痕可查
      expect(result).toEqual({ options: [{ name: '正文', path: '正文' }] })
      expect(mockWriteLog).toHaveBeenCalledWith('warn', 'editor', expect.stringContaining('目录建议读取失败'))
    })

    it('目录建议按作品记录 kind 过滤；记录读取失败回退目录事实', async () => {
      mockGetCatalogChildren.mockReturnValue([])
      mockWindowManager.getNovelIdByWebContents.mockReturnValue('novel-1')
      mockGetWorkspaceRoot.mockResolvedValue('/mock/ws')
      mockGetAppConfigPath.mockReturnValue('/mock/ws/config.json')
      const handler = getHandler(C().ipcChannels.EDITOR_CATALOG_CHILDREN)
      mockGetNovelRecord.mockResolvedValueOnce({ id: 'novel-1', name: '剧本书', path: '/mock/cwd', kind: 'screenplay' })
      await handler({ sender: {} }, { parentPath: '.' })
      expect(mockGetCatalogChildren).toHaveBeenLastCalledWith('.', 'screenplay')
      mockGetNovelRecord.mockRejectedValueOnce(new Error('记录读取失败'))
      await handler({ sender: {} }, { parentPath: '.' })
      expect(mockGetCatalogChildren).toHaveBeenLastCalledWith('.', 'novel')
    })
  })

  // 整书导出（单 txt）：书名 → 空行 → 各章（章节名/正文）。纯装配与章节枚举在
  // tests/unit/shared/book-export.spec.ts 与 tests/unit/fs/book-export.spec.ts，
  // 这里只钉入口守卫、空书前置、对话框选项与回执形状
  describe('export-book 整书导出', () => {
    const EXPECTED_CHAPTERS = [{ name: '开端', body: '　　段一。\n　　段二。' }]

    function stubExportChain(overrides: { root?: string | null; novel?: unknown; chapters?: unknown } = {}): void {
      mockGetWorkspaceRoot.mockResolvedValue(overrides.root === undefined ? '/mock/workspace' : overrides.root)
      mockGetAppConfigPath.mockReturnValue('/mock/workspace/.inkmind/config.json')
      mockGetNovelRecord.mockResolvedValue(overrides.novel === undefined
        ? { id: 'novel-1', name: '我的书', createdAt: null }
        : overrides.novel)
      mockCollectBookChapters.mockResolvedValue(overrides.chapters === undefined ? EXPECTED_CHAPTERS : overrides.chapters)
    }

    it('cwd 为 null 时抛出（窗口未打开）', async () => {
      mockWindowManager.getNovelCwdByEvent.mockReturnValue(null)
      const handler = getHandler(C().ipcChannels.EDITOR_EXPORT_BOOK)
      await expect(handler({ sender: {} })).rejects.toThrow('小说窗口未打开')
      expect(mockCollectBookChapters).not.toHaveBeenCalled()
    })

    it('sender 解析不到小说时抛出', async () => {
      mockWindowManager.getNovelIdByWebContents.mockReturnValue(null)
      const handler = getHandler(C().ipcChannels.EDITOR_EXPORT_BOOK)
      await expect(handler({ sender: {} })).rejects.toThrow('小说窗口未打开')
      expect(mockGetWorkspaceRoot).not.toHaveBeenCalled()
    })

    it('工作空间未初始化时抛出', async () => {
      stubExportChain({ root: null })
      const handler = getHandler(C().ipcChannels.EDITOR_EXPORT_BOOK)
      await expect(handler({ sender: {} })).rejects.toThrow('工作空间未初始化')
      expect(mockGetNovelRecord).not.toHaveBeenCalled()
    })

    it('小说记录缺失时抛出（书名无单一真源可取）', async () => {
      stubExportChain({ novel: null })
      const handler = getHandler(C().ipcChannels.EDITOR_EXPORT_BOOK)
      await expect(handler({ sender: {} })).rejects.toThrow('小说不存在')
      expect(mockCollectBookChapters).not.toHaveBeenCalled()
    })

    it('空书在弹保存对话框之前拦下（不让用户先选位置再报错）', async () => {
      stubExportChain({ chapters: [] })
      const handler = getHandler(C().ipcChannels.EDITOR_EXPORT_BOOK)
      await expect(handler({ sender: {} })).rejects.toThrow(C().bookExport.emptyBook)
      expect(mockShowSaveDialogFor).not.toHaveBeenCalled()
      expect(mockWriteBookTxt).not.toHaveBeenCalled()
    })

    it('用户取消保存对话框时返回 canceled 且不写盘', async () => {
      stubExportChain()
      mockShowSaveDialogFor.mockResolvedValue({ canceled: true })
      const handler = getHandler(C().ipcChannels.EDITOR_EXPORT_BOOK)
      await expect(handler({ sender: {} })).resolves.toEqual({ canceled: true })
      expect(mockWriteBookTxt).not.toHaveBeenCalled()
    })

    it('对话框返回空 filePath 时按取消处理', async () => {
      stubExportChain()
      mockShowSaveDialogFor.mockResolvedValue({ canceled: false, filePath: '' })
      const handler = getHandler(C().ipcChannels.EDITOR_EXPORT_BOOK)
      await expect(handler({ sender: {} })).resolves.toEqual({ canceled: true })
      expect(mockWriteBookTxt).not.toHaveBeenCalled()
    })

    it('默认文件名为消毒后的书名 + 扩展名，过滤器名与扩展名同真源常量', async () => {
      stubExportChain()
      mockShowSaveDialogFor.mockResolvedValue({ canceled: true })
      const handler = getHandler(C().ipcChannels.EDITOR_EXPORT_BOOK)
      const sender = {}
      await handler({ sender })
      expect(mockShowSaveDialogFor).toHaveBeenCalledWith({ sender }, {
        title: C().bookExport.dialogTitle,
        defaultPath: `我的书.${C().bookExport.fileExtension}`,
        filters: [{ name: C().bookExport.filterName, extensions: [C().bookExport.fileExtension] }]
      })
      // 书名取自小说记录（单一真源），渲染层传入的展示名不参与
      expect(mockGetNovelRecord).toHaveBeenCalledWith('/mock/workspace', 'novel-1', '/mock/workspace/.inkmind/config.json')
    })

    it('书名含非法字符时默认文件名走消毒回退', async () => {
      stubExportChain({ novel: { id: 'novel-1', name: 'a/b:c*d', createdAt: null } })
      mockShowSaveDialogFor.mockResolvedValue({ canceled: true })
      const handler = getHandler(C().ipcChannels.EDITOR_EXPORT_BOOK)
      await handler({ sender: {} })
      expect(mockShowSaveDialogFor).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ defaultPath: `abcd.${C().bookExport.fileExtension}` }),
      )
    })

    it('导出成功：写盘内容与书名同源，回执带路径与章节数', async () => {
      stubExportChain()
      const event = { sender: {} }
      mockShowSaveDialogFor.mockResolvedValue({ canceled: false, filePath: 'D:/downloads/我的书.txt' })
      const handler = getHandler(C().ipcChannels.EDITOR_EXPORT_BOOK)
      await expect(handler(event)).resolves.toEqual({
        canceled: false,
        success: true,
        path: 'D:/downloads/我的书.txt',
        chapterCount: 1
      })
      expect(mockCollectBookChapters).toHaveBeenCalledWith('/mock/cwd')
      expect(mockWriteBookTxt).toHaveBeenCalledWith('D:/downloads/我的书.txt', '我的书', EXPECTED_CHAPTERS)
    })
  })

  // 剧本导出与血缘（editor:export-script / editor:script-lineage）：TXT/HTML/PDF 三格式、
  // 路径准入、空场拒绝与来源指纹状态
  describe('export-script 剧本导出与血缘', () => {
    const SCRIPT_REL = '剧本/0001-夜雨.script'
    const SAMPLE = '〔集〕第1集 夜雨\n〔改编自〕正文/0001-开端.txt hash01\n\n场1 内景 房间 夜\n△ 甲。\n'
    let dir = ''
    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'inkmind-export-script-'))
      mockGetWorkspaceRoot.mockResolvedValue('/mock/workspace')
      mockGetNovelRecord.mockResolvedValue({ id: 'novel-1', name: '我的书', author: '作者甲' })
      mockWindowManager.getNovelCwdByEvent.mockReturnValue(dir)
      mockWindowManager.getNovelIdByWebContents.mockReturnValue('novel-1')
      mockResolveEntryAbsPath.mockImplementation((_cwd: string, rel: string) => ({ absPath: join(dir, rel) }))
      // 本 spec 全局 mock 了 node:fs/promises.readFile/stat（供图片/大纲用例注入故障）；
      // 本组用例需要真实读盘/取大小，改为同步桥接，避免污染其它用例的失败注入。
      mockFsReadFile.mockImplementation((path: string, encoding?: BufferEncoding) => Promise.resolve(readFileSync(path, encoding ?? 'utf-8')))
      mockFsStat.mockImplementation((path: string) => Promise.resolve(statSync(path)))
      await fsMkdir(join(dir, '剧本'), { recursive: true })
      await fsWriteFileReal(join(dir, SCRIPT_REL), SAMPLE, 'utf-8')
    })
    afterEach(async () => {
      await fsRm(dir).catch(() => {})
    })

    it('TXT/HTML/PDF 三种格式写盘（PDF 经隐藏窗口 printToPDF）', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_EXPORT_SCRIPT)
      for (const format of ['txt', 'html', 'pdf'] as const) {
        const out = join(dir, `out-${format}.${format}`)
        mockShowSaveDialogFor.mockResolvedValue({ canceled: false, filePath: out })
        await expect(handler({ sender: {} }, { path: SCRIPT_REL, format })).resolves.toMatchObject({ canceled: false, success: true, format })
        if (format === 'pdf') {
          expect(readFileSync(out).toString()).toContain('%PDF')
        } else if (format === 'html') {
          expect(readFileSync(out, 'utf-8')).toContain('class="scene-heading"')
        } else {
          expect(readFileSync(out, 'utf-8')).toContain('第1集 夜雨')
        }
      }
    })

    it('PDF 导出临时文件写入失败：清理临时文件并上抛原始错误', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_EXPORT_SCRIPT)
      const out = join(dir, 'out-pdf-write-fail.pdf')
      mockShowSaveDialogFor.mockResolvedValue({ canceled: false, filePath: out })
      // 第一次写临时 HTML 成功，第二次写临时 PDF 失败
      mockFsWriteFile
        .mockImplementationOnce((...args: unknown[]) => fspReal.writeFile(...args))
        .mockRejectedValueOnce(new Error('磁盘已满'))

      await expect(handler({ sender: {} }, { path: SCRIPT_REL, format: 'pdf' })).rejects.toThrow('磁盘已满')

      const targetCall = mockFsRm.mock.calls.find(([target]) => String(target).includes(`${out}.tmp-`)) as [string, { force?: boolean }]
      expect(targetCall).toBeTruthy()
      const [tempPath, options] = targetCall
      expect(tempPath).toContain(`${out}.tmp-`)
      expect(options).toEqual({ force: true })
      expect(existsSync(out)).toBe(false)
    })

    it('PDF 导出 rename 失败且临时文件清理也拒绝：吞掉清理错误并保留原始失败', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_EXPORT_SCRIPT)
      const out = join(dir, 'out-pdf-rename-fail.pdf')
      mockShowSaveDialogFor.mockResolvedValue({ canceled: false, filePath: out })
      mockFsRename.mockRejectedValueOnce(new Error('重命名失败'))
      // 临时目录清理不受影响，只有目标 PDF 的临时文件清理拒绝
      mockFsRm.mockImplementation((...args: unknown[]) => {
        if (String(args[0]).includes(`${out}.tmp-`)) return Promise.reject(new Error('临时文件清理失败'))
        return fspReal.rm(...args)
      })

      await expect(handler({ sender: {} }, { path: SCRIPT_REL, format: 'pdf' })).rejects.toThrow('重命名失败')

      const targetCall = mockFsRm.mock.calls.find(([target]) => String(target).includes(`${out}.tmp-`)) as [string, { force?: boolean }]
      expect(targetCall).toBeTruthy()
      const [tempPath, options] = targetCall
      expect(tempPath).toContain(`${out}.tmp-`)
      expect(options).toEqual({ force: true })
      expect(existsSync(out)).toBe(false)
    })

    it('PDF 字体检测失败吞掉继续；打印失败/超时上抛；临时目录清理失败不掀翻结果', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_EXPORT_SCRIPT)
      const out = join(dir, 'out-pdf-behavior.pdf')
      mockShowSaveDialogFor.mockResolvedValue({ canceled: false, filePath: out })

      // 字体就绪检测失败按非阻塞处理（.catch(() => true)）
      pdfBehavior.executeJavaScript = () => Promise.reject(new Error('fonts not ready'))
      await expect(handler({ sender: {} }, { path: SCRIPT_REL, format: 'pdf' })).resolves.toMatchObject({ success: true })
      pdfBehavior.executeJavaScript = () => Promise.resolve(true)

      // 打印失败：withTimeout 的 rejection 分支透传原始错误
      pdfBehavior.printToPDF = () => Promise.reject(new Error('打印通道失败'))
      await expect(handler({ sender: {} }, { path: SCRIPT_REL, format: 'pdf' })).rejects.toThrow('打印通道失败')
      pdfBehavior.printToPDF = () => Promise.resolve(Buffer.from('%PDF-1.4 test'))

      // 打印超时：60 秒定时器触发拒绝（fake timers 只接管 setTimeout/clearTimeout；
      // 等待 printToPDF 起点改用真实 setTimeout 轮询，避免满载 worker 下 setImmediate 轮询预算耗尽）
      const realSetTimeout = globalThis.setTimeout
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        let started = false
        pdfBehavior.printStarted = () => { started = true }
        pdfBehavior.printToPDF = () => {
          pdfBehavior.printStarted()
          return new Promise(() => {})
        }
        const pending = handler({ sender: {} }, { path: SCRIPT_REL, format: 'pdf' }) as Promise<unknown>
        for (let i = 0; i < 200 && !started; i++) await new Promise(resolve => realSetTimeout(resolve, 5))
        expect(started).toBe(true)
        vi.advanceTimersByTime(60_001)
        await expect(pending).rejects.toThrow('生成剧本 PDF 超时')
      } finally {
        vi.useRealTimers()
        pdfBehavior.printToPDF = () => Promise.resolve(Buffer.from('%PDF-1.4 test'))
        pdfBehavior.printStarted = () => undefined
      }

      // 打印合成器 utility 子进程崩溃：立即以中文原因失败，不等满超时（崩溃后 printToPDF 永不返回）
      pdfBehavior.printToPDF = () => new Promise(() => {})
      const crashPending = handler({ sender: {} }, { path: SCRIPT_REL, format: 'pdf' }) as Promise<unknown>
      let crashListener: ((...args: unknown[]) => void) | undefined
      for (let i = 0; i < 400 && !crashListener; i++) {
        await new Promise(resolve => realSetTimeout(resolve, 5))
        crashListener = appListeners.get('child-process-gone')?.at(-1)
      }
      expect(crashListener).toBeTypeOf('function')
      crashListener?.({}, { type: 'Utility', reason: 'crashed', exitCode: 9 })
      await expect(crashPending).rejects.toThrow('打印服务异常退出')
      pdfBehavior.printToPDF = () => Promise.resolve(Buffer.from('%PDF-1.4 test'))

      // 临时目录清理失败：finally 的 rm(...).catch 吞掉，不影响成功结果
      mockFsRm.mockImplementation((...args: unknown[]) => {
        if (String(args[0]).includes('inkmind-script-pdf-')) return Promise.reject(new Error('临时目录清理失败'))
        return fspReal.rm(...args)
      })
      await expect(handler({ sender: {} }, { path: SCRIPT_REL, format: 'pdf' })).resolves.toMatchObject({ success: true })
    })

    it('守卫：窗口/路径/格式/空场/工作空间/记录/取消', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_EXPORT_SCRIPT)
      mockWindowManager.getNovelCwdByEvent.mockReturnValueOnce(null)
      await expect(handler({ sender: {} }, { path: SCRIPT_REL, format: 'txt' })).rejects.toThrow('小说窗口未打开')
      mockWindowManager.getNovelIdByWebContents.mockReturnValueOnce(null)
      await expect(handler({ sender: {} }, { path: SCRIPT_REL, format: 'txt' })).rejects.toThrow('小说窗口未打开')
      await expect(handler({ sender: {} }, { path: '正文/0001.txt', format: 'txt' })).rejects.toThrow('剧本')
      await expect(handler({ sender: {} }, { path: SCRIPT_REL, format: 'pdf2' })).rejects.toThrow('导出格式无效')
      const savedLimit = C().limits.readMaxBytes
      C().limits.readMaxBytes = 10
      try {
        await expect(handler({ sender: {} }, { path: SCRIPT_REL, format: 'txt' })).rejects.toThrow('剧本文件过大，无法导出')
      } finally {
        C().limits.readMaxBytes = savedLimit
      }
      await fsWriteFileReal(join(dir, '剧本/0002-空.script'), '〔集〕第2集 空\n', 'utf-8')
      await expect(handler({ sender: {} }, { path: '剧本/0002-空.script', format: 'txt' })).rejects.toThrow('没有任何场次')
      mockGetWorkspaceRoot.mockResolvedValue(null)
      await expect(handler({ sender: {} }, { path: SCRIPT_REL, format: 'txt' })).rejects.toThrow('工作空间未初始化')
      mockGetWorkspaceRoot.mockResolvedValue('/mock/workspace')
      mockGetNovelRecord.mockResolvedValue(null)
      await expect(handler({ sender: {} }, { path: SCRIPT_REL, format: 'txt' })).rejects.toThrow('小说不存在')
      mockGetNovelRecord.mockResolvedValue({ id: 'novel-1', name: '我的书' })
      mockShowSaveDialogFor.mockResolvedValue({ canceled: true })
      await expect(handler({ sender: {} }, { path: SCRIPT_REL, format: 'txt' })).resolves.toEqual({ canceled: true })
    })

    it('全剧导出：枚举 剧本/ 全部集按集号排序合并，跳过空集并返回集数', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_EXPORT_SCRIPT)
      await fsWriteFileReal(join(dir, '剧本/0002-转折.script'), '〔集〕第2集 转折\n\n场1 外景 街头 日\n乙：第二集。\n', 'utf-8')
      await fsWriteFileReal(join(dir, '剧本/0010-空.script'), '〔集〕第10集 空\n', 'utf-8')
      // dir-listing 走真实 readdir（本 spec 为 catalog 用例 mock 了 readdir）
      mockReaddir.mockImplementation((target: string, options: unknown) => Promise.resolve(readdirSync(target, options as { withFileTypes: true })))
      try {
        const out = join(dir, 'out-all.txt')
        mockShowSaveDialogFor.mockResolvedValue({ canceled: false, filePath: out })
        await expect(handler({ sender: {} }, { all: true, format: 'txt' }))
          .resolves.toMatchObject({ canceled: false, success: true, format: 'txt', episodeCount: 2 })
        const text = readFileSync(out, 'utf-8')
        expect(text).toContain('共 2 集')
        expect(text.indexOf('第1集 夜雨')).toBeLessThan(text.indexOf('第2集 转折'))
        expect(text).not.toContain('第10集 空')
        // all 模式下没有可导出的集：弹保存框前报错
        await fsRm(join(dir, '剧本'), { recursive: true, force: true })
        await fsMkdir(join(dir, '剧本'), { recursive: true })
        await expect(handler({ sender: {} }, { all: true, format: 'txt' })).rejects.toThrow('剧本目录为空')
        // path 与 all 互斥
        await expect(handler({ sender: {} }, { path: SCRIPT_REL, all: true, format: 'txt' })).rejects.toThrow('二选一')
      } finally {
        mockReaddir.mockReset()
      }
    })

    it('血缘：来源文件同步/变更/缺失/未记录版本', async () => {
      const handler = getHandler(C().ipcChannels.EDITOR_SCRIPT_LINEAGE)
      mockWindowManager.getNovelCwdByEvent.mockReturnValueOnce(null)
      await expect(handler({ sender: {} }, { path: SCRIPT_REL })).rejects.toThrow('小说窗口未打开')
      const sourceRel = '正文/0001-开端.txt'
      await fsMkdir(join(dir, '正文'), { recursive: true })
      await fsWriteFileReal(join(dir, sourceRel), '源内容', 'utf-8')
      const currentHash = hashString('源内容').slice(0, 8)
      const doc = `〔集〕第1集 夜雨\n〔改编自〕${sourceRel} ${currentHash}\n〔已小说化〕正文/0009-成品.txt deadbeef\n\n场1 内景 房间 夜\n△ 甲。\n`
      const inSync = await handler({ sender: {} }, { path: SCRIPT_REL, content: doc }) as { sources: Array<{ state: string }>; novelized: Array<{ state: string }> }
      expect(inSync.sources[0].state).toBe('in-sync')
      expect(inSync.novelized[0].state).toBe('missing')
      const stale = await handler({ sender: {} }, { path: SCRIPT_REL, content: doc.replace(currentHash, 'deadbeef') }) as { sources: Array<{ state: string }> }
      expect(stale.sources[0].state).toBe('stale')
      const unknown = await handler({ sender: {} }, { path: SCRIPT_REL, content: doc.replace(` ${currentHash}`, '') }) as { sources: Array<{ state: string }> }
      expect(unknown.sources[0].state).toBe('unknown')
      // 未传 content 时从磁盘读取剧本正文
      await fsWriteFileReal(join(dir, SCRIPT_REL), doc, 'utf-8')
      const fromDisk = await handler({ sender: {} }, { path: SCRIPT_REL }) as { sources: Array<{ state: string }> }
      expect(fromDisk.sources[0].state).toBe('in-sync')
      await expect(handler({ sender: {} }, { path: '正文/0001.txt', content: doc })).rejects.toThrow('剧本')
      const huge = 'x'.repeat(C().limits.readMaxBytes + 1)
      await expect(handler({ sender: {} }, { path: SCRIPT_REL, content: huge })).rejects.toThrow('剧本内容过大，无法检查血缘')
      // 未传 content 时磁盘剧本超限同样拒绝（读盘前 stat 大小拦截）
      const savedLimit = C().limits.readMaxBytes
      C().limits.readMaxBytes = 10
      try {
        await expect(handler({ sender: {} }, { path: SCRIPT_REL })).rejects.toThrow('剧本内容过大，无法检查血缘')
      } finally {
        C().limits.readMaxBytes = savedLimit
      }
    })
  })

  describe('project-writing-params IPC', () => {
    it('GET/SAVE：窗口守卫、入参校验、按项目类型转发并回读', async () => {
      const get = getHandler(C().ipcChannels.EDITOR_PROJECT_WRITING_PARAMS_GET)
      const save = getHandler(C().ipcChannels.EDITOR_PROJECT_WRITING_PARAMS_SAVE)
      mockWindowManager.getNovelCwdByEvent.mockReturnValueOnce(null)
      await expect(get({ sender: {} })).rejects.toThrow('小说窗口未打开')
      mockWindowManager.getNovelCwdByEvent.mockReturnValueOnce(null)
      await expect(save({ sender: {} }, { overrides: {} })).rejects.toThrow('小说窗口未打开')

      mockWindowManager.getNovelCwdByEvent.mockReturnValue('/mock/cwd')
      mockGetWorkspaceRoot.mockResolvedValue('/mock/workspace')
      mockGetNovelRecord.mockResolvedValue({ id: 'novel-1', kind: 'screenplay' })
      mockResolveProjectWritingParams.mockResolvedValue({ kind: 'screenplay', effective: {} })
      await expect(get({ sender: {} })).resolves.toEqual({ kind: 'screenplay', effective: {} })
      expect(mockResolveProjectWritingParams).toHaveBeenCalledWith('/mock/cwd', 'screenplay')

      await expect(save({ sender: {} }, 'bad')).rejects.toThrow('项目写作参数无效')
      expect(mockSaveProjectWritingParams).not.toHaveBeenCalled()

      const savedPayload = { kind: 'screenplay', revision: 'r2' }
      mockSaveProjectWritingParams.mockResolvedValue(savedPayload)
      const request = {
        expectedRevision: 'r1',
        overrides: { 'screenplay.episodeSeconds': { min: 10, max: 20 } },
      }
      await expect(save({ sender: {} }, request)).resolves.toEqual(savedPayload)
      expect(mockSaveProjectWritingParams).toHaveBeenCalledWith('/mock/cwd', {
        expectedRevision: 'r1',
        overrides: { 'screenplay.episodeSeconds': { min: 10, max: 20 } },
      }, 'screenplay')
      expect(mockWindowManager.broadcastRendererConfigChanged).toHaveBeenCalledWith({ kind: 'writingParams' })
    })
  })

  // 大纲图编辑面（outline:read / outline:apply）：read 返回内容 + 版本戳（mtime+sha256），
  // apply 携带同一版本戳做 CAS，命中即按 isVersionRepoPath 分流（版本仓库快照 / 纯落盘）。
  // outline-store 保持真实实现——版本戳哈希与 STALE_OUTLINE 报错本身就是被断言对象；
  // 读盘缝 file-ops.readFile 与 node:fs/promises.stat 由本 spec 的 mock 承接。
  describe('outline 大纲读写', () => {
    const CONTENT = '第一章 开端\n\n　　正文。'
    const HASH = hashOutlineContent(CONTENT)

    beforeEach(() => {
      mockResolveEntryAbsPath.mockReturnValue({ absPath: '/mock/cwd/章纲/0001-开端.mind' })
      mockReadFile.mockResolvedValue(CONTENT)
      mockFsStat.mockResolvedValue({ mtimeMs: 1000 })
      // clearAllMocks 不重置实现：上游 describe 的 mockSend 抛错实现会泄漏到这里，
      // 让「广播成功」臂被静默走成失败臂。本块起始复位为无副作用桩。
      mockSend.mockReset()
    })

    describe('outline:read', () => {
      it('cwd 为 null 时抛出（窗口未打开）', async () => {
        mockWindowManager.getNovelCwdByEvent.mockReturnValue(null)
        const handler = getHandler(C().ipcChannels.OUTLINE_READ)
        await expect(handler({ sender: {} }, { filePath: '章纲/0001-开端.mind' })).rejects.toThrow('小说窗口未打开')
        expect(mockReadFile).not.toHaveBeenCalled()
      })

      it('入参非对象时抛出', async () => {
        const handler = getHandler(C().ipcChannels.OUTLINE_READ)
        await expect(handler({ sender: {} }, '章纲/0001-开端.mind')).rejects.toThrow('读取大纲参数无效')
        expect(mockReadFile).not.toHaveBeenCalled()
      })

      const badPaths: Array<[string, string]> = [
        ['空串', ''],
        ['含遍历段', '../越界.mind'],
        ['绝对路径', '/etc/passwd.mind'],
      ]
      it.each(badPaths)('filePath %s 时抛出', async (_label, filePath) => {
        const handler = getHandler(C().ipcChannels.OUTLINE_READ)
        await expect(handler({ sender: {} }, { filePath })).rejects.toThrow('文件路径无效')
        expect(mockReadFile).not.toHaveBeenCalled()
      })

      it('路径守卫拒绝（.inkmind / 越界）时透出守卫错误', async () => {
        // assertReadableEntryPath 经 file-ops.resolveEntryAbsPath 单一来源；mock 模拟其拒绝
        mockResolveEntryAbsPath.mockImplementation(() => { throw new Error('配置文件路径不可访问') })
        const handler = getHandler(C().ipcChannels.OUTLINE_READ)
        await expect(handler({ sender: {} }, { filePath: '章纲/0001-开端.mind' })).rejects.toThrow('配置文件路径不可访问')
        expect(mockReadFile).not.toHaveBeenCalled()
      })

      it('版本化路径（.mind）返回内容与版本戳', async () => {
        const handler = getHandler(C().ipcChannels.OUTLINE_READ)
        await expect(handler({ sender: {} }, { filePath: '章纲/0001-开端.mind' }))
          .resolves.toEqual({ content: CONTENT, mtimeMs: 1000, hash: HASH })
        expect(mockReadFile).toHaveBeenCalledWith('/mock/cwd', '章纲/0001-开端.mind')
      })

      it('非版本化路径（.csv）同样返回内容与版本戳', async () => {
        mockResolveEntryAbsPath.mockReturnValue({ absPath: '/mock/cwd/资料库/表.csv' })
        const handler = getHandler(C().ipcChannels.OUTLINE_READ)
        await expect(handler({ sender: {} }, { filePath: '资料库/表.csv' }))
          .resolves.toEqual({ content: CONTENT, mtimeMs: 1000, hash: HASH })
      })
    })

    // 角色关系图投影读取（character-graph:read）：纯读入口，回写走既有 OUTLINE_APPLY 单文件 CAS。
    // 读侧实现（扫描/聚合）在 character-graph-store 的真实临时目录单测里覆盖，这里只钉 handler 契约。
    describe('character-graph:read', () => {
      beforeEach(() => {
        mockResolveEntryAbsPath.mockReturnValue({ absPath: '/mock/cwd/设计/角色设计/角色关系图.rel' })
        mockReadCharacterGraph.mockReset()
      })

      it('cwd 为 null 时抛出（窗口未打开）', async () => {
        mockWindowManager.getNovelCwdByEvent.mockReturnValue(null)
        const handler = getHandler(C().ipcChannels.CHARACTER_GRAPH_READ)
        await expect(handler({ sender: {} }, { graphPath: '设计/角色设计/角色关系图.rel' })).rejects.toThrow('小说窗口未打开')
        expect(mockReadCharacterGraph).not.toHaveBeenCalled()
      })

      it('入参非对象时抛出', async () => {
        const handler = getHandler(C().ipcChannels.CHARACTER_GRAPH_READ)
        await expect(handler({ sender: {} }, '设计/角色设计/角色关系图.rel')).rejects.toThrow('读取角色关系图参数无效')
        expect(mockReadCharacterGraph).not.toHaveBeenCalled()
      })

      const badPaths: Array<[string, string]> = [
        ['空串', ''],
        ['含遍历段', '../越界.rel'],
        ['绝对路径', '/etc/passwd.rel'],
      ]
      it.each(badPaths)('graphPath %s 时抛出', async (_label, graphPath) => {
        const handler = getHandler(C().ipcChannels.CHARACTER_GRAPH_READ)
        await expect(handler({ sender: {} }, { graphPath })).rejects.toThrow('文件路径无效')
        expect(mockReadCharacterGraph).not.toHaveBeenCalled()
      })

      it('路径守卫拒绝（.inkmind / 越界）时透出守卫错误', async () => {
        mockResolveEntryAbsPath.mockImplementation(() => { throw new Error('配置文件路径不可访问') })
        const handler = getHandler(C().ipcChannels.CHARACTER_GRAPH_READ)
        await expect(handler({ sender: {} }, { graphPath: '设计/角色设计/角色关系图.rel' })).rejects.toThrow('配置文件路径不可访问')
        expect(mockReadCharacterGraph).not.toHaveBeenCalled()
      })

      it('合法入参委托 store 并原样透出投影结果', async () => {
        const projection = {
          graphPath: '设计/角色设计/角色关系图.rel',
          dir: '设计/角色设计',
          nodes: [],
          edges: [],
          broken: [],
          unresolved: [],
          duplicateIds: [],
          edgeIdConflicts: [],
          excluded: [],
          truncated: false,
        }
        mockReadCharacterGraph.mockResolvedValue(projection)
        const handler = getHandler(C().ipcChannels.CHARACTER_GRAPH_READ)
        await expect(handler({ sender: {} }, { graphPath: '设计/角色设计/角色关系图.rel' })).resolves.toEqual(projection)
        expect(mockReadCharacterGraph).toHaveBeenCalledWith('/mock/cwd', '设计/角色设计/角色关系图.rel')
      })
    })

    describe('outline:apply', () => {
      it('cwd 为 null 时抛出（窗口未打开）', async () => {
        mockWindowManager.getNovelCwdByEvent.mockReturnValue(null)
        const handler = getHandler(C().ipcChannels.OUTLINE_APPLY)
        await expect(handler({ sender: {} }, { filePath: '章纲/0001-开端.mind', content: CONTENT, mtimeMs: 1000, hash: HASH }))
          .rejects.toThrow('小说窗口未打开')
        expect(mockReadFile).not.toHaveBeenCalled()
      })

      it('novelId 解析不到时抛出（窗口已关）', async () => {
        mockWindowManager.getNovelIdByWebContents.mockReturnValue(null)
        const handler = getHandler(C().ipcChannels.OUTLINE_APPLY)
        await expect(handler({ sender: {} }, { filePath: '章纲/0001-开端.mind', content: CONTENT, mtimeMs: 1000, hash: HASH }))
          .rejects.toThrow('小说窗口未打开')
        expect(mockReadFile).not.toHaveBeenCalled()
      })

      it('入参非对象时抛出', async () => {
        const handler = getHandler(C().ipcChannels.OUTLINE_APPLY)
        await expect(handler({ sender: {} }, '章纲/0001-开端.mind')).rejects.toThrow('写入大纲参数无效')
      })

      const badPaths: Array<[string, string]> = [
        ['空串', ''],
        ['含遍历段', '../越界.mind'],
      ]
      it.each(badPaths)('filePath %s 时抛出', async (_label, filePath) => {
        const handler = getHandler(C().ipcChannels.OUTLINE_APPLY)
        await expect(handler({ sender: {} }, { filePath, content: CONTENT, mtimeMs: 1000, hash: HASH }))
          .rejects.toThrow('文件路径无效')
        expect(mockReadFile).not.toHaveBeenCalled()
      })

      it('content 非字符串时抛出', async () => {
        const handler = getHandler(C().ipcChannels.OUTLINE_APPLY)
        await expect(handler({ sender: {} }, { filePath: '章纲/0001-开端.mind', content: 42, mtimeMs: 1000, hash: HASH }))
          .rejects.toThrow('文件内容无效')
        expect(mockReadFile).not.toHaveBeenCalled()
      })

      // requireOutlineStamp 四个子条件逐项：mtimeMs 缺失/非数值/非有限值，hash 缺失/非字符串/空串
      const badStamps: Array<[string, Record<string, unknown>]> = [
        ['mtimeMs 缺失', { hash: HASH }],
        ['mtimeMs 非数值', { mtimeMs: '1000', hash: HASH }],
        ['mtimeMs 非有限值', { mtimeMs: Number.POSITIVE_INFINITY, hash: HASH }],
        ['hash 缺失', { mtimeMs: 1000 }],
        ['hash 非字符串', { mtimeMs: 1000, hash: 123 }],
        ['hash 为空串', { mtimeMs: 1000, hash: '' }],
      ]
      it.each(badStamps)('版本戳非法（%s）时抛出', async (_label, stamp) => {
        const handler = getHandler(C().ipcChannels.OUTLINE_APPLY)
        await expect(handler({ sender: {} }, { filePath: '章纲/0001-开端.mind', content: CONTENT, ...stamp }))
          .rejects.toThrow('文件版本戳无效')
        expect(mockReadFile).not.toHaveBeenCalled()
      })

      it('hash 一致但 mtime 不一致时抛 STALE_OUTLINE', async () => {
        const handler = getHandler(C().ipcChannels.OUTLINE_APPLY)
        await expect(handler({ sender: {} }, { filePath: '章纲/0001-开端.mind', content: CONTENT, mtimeMs: 999, hash: HASH }))
          .rejects.toMatchObject({ code: 'STALE_OUTLINE' })
        expect(mockVersionWrite).not.toHaveBeenCalled()
        expect(mockWriteFile).not.toHaveBeenCalled()
      })

      it('mtime 一致但 hash 不一致时抛 STALE_OUTLINE', async () => {
        const handler = getHandler(C().ipcChannels.OUTLINE_APPLY)
        await expect(handler({ sender: {} }, { filePath: '章纲/0001-开端.mind', content: CONTENT, mtimeMs: 1000, hash: 'a'.repeat(64) }))
          .rejects.toMatchObject({ code: 'STALE_OUTLINE' })
        expect(mockWriteFile).not.toHaveBeenCalled()
      })

      it('文件在读后被其他位置修改（内容与 mtime 均变更）时抛 STALE_OUTLINE', async () => {
        mockReadFile.mockResolvedValue('被其它窗口改写的内容')
        mockFsStat.mockResolvedValue({ mtimeMs: 2000 })
        const handler = getHandler(C().ipcChannels.OUTLINE_APPLY)
        await expect(handler({ sender: {} }, { filePath: '章纲/0001-开端.mind', content: CONTENT, mtimeMs: 1000, hash: HASH }))
          .rejects.toMatchObject({ code: 'STALE_OUTLINE' })
      })

      it('版本化路径（.mind）CAS 通过后经版本仓库写入并广播文件变更', async () => {
        mockIsVersionRepoPath.mockReturnValue(true)
        const fileChange = { versionId: 'v1' }
        mockVersionWrite.mockResolvedValue(fileChange)
        const handler = getHandler(C().ipcChannels.OUTLINE_APPLY)
        const result = await handler({ sender: {} }, { filePath: '章纲/0001-开端.mind', content: CONTENT, mtimeMs: 1000, hash: HASH })
        expect(result).toEqual({ success: true })
        expect(mockGetVersionRepository).toHaveBeenCalledWith('/mock/cwd', 'novel-1')
        expect(mockVersionWrite).toHaveBeenCalledWith({ filePath: '章纲/0001-开端.mind', content: CONTENT, expectedContent: CONTENT, source: 'user' })
        expect(mockSend).toHaveBeenCalledWith(C().ipcChannels.AGENT_FILE_CHANGE, fileChange)
        expect(mockWriteFile).not.toHaveBeenCalled()
        expect(consoleErrorSpy).not.toHaveBeenCalled()
      })

      it('版本化路径无变更事件时不广播仍成功', async () => {
        mockIsVersionRepoPath.mockReturnValue(true)
        mockVersionWrite.mockResolvedValue(null)
        const handler = getHandler(C().ipcChannels.OUTLINE_APPLY)
        await expect(handler({ sender: {} }, { filePath: '章纲/0001-开端.mind', content: CONTENT, mtimeMs: 1000, hash: HASH }))
          .resolves.toEqual({ success: true })
        expect(mockSend).not.toHaveBeenCalled()
      })

      it('版本化路径广播异常仅记录日志，不影响写入结果', async () => {
        mockIsVersionRepoPath.mockReturnValue(true)
        mockVersionWrite.mockResolvedValue({ versionId: 'v1' })
        mockSend.mockImplementation(() => { throw new Error('send fail') })
        const handler = getHandler(C().ipcChannels.OUTLINE_APPLY)
        await expect(handler({ sender: {} }, { filePath: '章纲/0001-开端.mind', content: CONTENT, mtimeMs: 1000, hash: HASH }))
          .resolves.toEqual({ success: true })
        expect(consoleErrorSpy).toHaveBeenCalled()
      })

      it('版本化路径窗口 WebContents 已销毁时跳过广播', async () => {
        mockIsVersionRepoPath.mockReturnValue(true)
        mockVersionWrite.mockResolvedValue({ versionId: 'v1' })
        mockWindowManager.getWebContents.mockReturnValue(null)
        const handler = getHandler(C().ipcChannels.OUTLINE_APPLY)
        await expect(handler({ sender: {} }, { filePath: '章纲/0001-开端.mind', content: CONTENT, mtimeMs: 1000, hash: HASH }))
          .resolves.toEqual({ success: true })
        expect(mockSend).not.toHaveBeenCalled()
      })

      it('非版本化路径（.csv）CAS 通过后走纯落盘旁路', async () => {
        mockResolveEntryAbsPath.mockReturnValue({ absPath: '/mock/cwd/资料库/表.csv' })
        mockIsVersionRepoPath.mockReturnValue(false)
        const handler = getHandler(C().ipcChannels.OUTLINE_APPLY)
        const result = await handler({ sender: {} }, { filePath: '资料库/表.csv', content: CONTENT, mtimeMs: 1000, hash: HASH })
        expect(result).toEqual({ success: true })
        expect(mockWriteFile).toHaveBeenCalledWith('/mock/cwd', '资料库/表.csv', CONTENT, CONTENT)
        expect(mockVersionWrite).not.toHaveBeenCalled()
        expect(mockSend).not.toHaveBeenCalled()
      })
    })
  })
})
