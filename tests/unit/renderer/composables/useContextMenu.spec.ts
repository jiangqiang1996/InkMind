import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { useContextMenu } from '@/renderer/composables/useContextMenu'
import type { FileTreeNodeData } from '@shared/types'
import { C } from '@shared/app-config'
import type { WorkspaceContextMenuOptions } from '@/renderer/composables/useContextMenu'
import { MENU_OPEN_EVENT } from '@/renderer/composables/useContextMenuCoordinator'

// === mocks ===
const mockGetCatalogChildren = vi.fn()
const mockCreateEntry = vi.fn()
const mockRenameEntry = vi.fn()
const mockDeleteEntry = vi.fn()
const mockMoveEntry = vi.fn()

function createMouseEvent(clientX: number, clientY: number): MouseEvent {
  return {
    clientX,
    clientY,
    preventDefault: vi.fn(),
  } as unknown as MouseEvent
}

function createOptions(
  overrides: Partial<WorkspaceContextMenuOptions> = {},
): WorkspaceContextMenuOptions {
  return {
    loadTree: vi.fn().mockResolvedValue(undefined),
    selectPath: vi.fn(),
    message: { error: vi.fn(), warning: vi.fn() },
    status: {
      setStatus: vi.fn().mockResolvedValue(undefined),
      syncDelete: vi.fn().mockResolvedValue(undefined),
      syncRename: vi.fn().mockResolvedValue(undefined),
      syncMove: vi.fn().mockResolvedValue(undefined),
    },
    confirmDelete: vi.fn().mockResolvedValue(true),
    ...overrides,
  }
}

function createFileNode(overrides: Partial<FileTreeNodeData> = {}): FileTreeNodeData {
  return { type: 'file', name: 'test.md', path: 'test.md', ...overrides }
}

function createDirNode(overrides: Partial<FileTreeNodeData> = {}): FileTreeNodeData {
  return { type: 'directory', name: 'chapters', path: 'chapters', ...overrides }
}

const catalogInfoA = { options: [{ name: '正文', description: '正文' }] }
const catalogInfoB = { options: [{ name: '正文', description: '正文' }, { name: '番外', description: '番外' }] }

/** 打开目录菜单并等待 catalogInfo 异步落定（catalogInfo 无对外读取口，
 * 经冲刷 .then 微任务保证落定完成；复用行为由 beginCreate 用例观测）。 */
async function openDirAndWait(
  ctx: { open: (event: MouseEvent, node: FileTreeNodeData) => void },
  node: FileTreeNodeData,
  catalogResult: { options: Array<{ name: string; description: string }> },
) {
  mockGetCatalogChildren.mockResolvedValue(catalogResult)
  ctx.open(createMouseEvent(100, 100), node)
  await vi.waitFor(() => expect(mockGetCatalogChildren).toHaveBeenCalled())
  const { promise: flushed, resolve: flush } = Promise.withResolvers<void>()
  setTimeout(flush, 0)
  await flushed
}

describe('useContextMenu', () => {
  beforeEach(() => {
    // resetAllMocks 同时清除实现，避免上一个用例的 mockResolvedValue 残留
    vi.resetAllMocks()
    // 与 src/inkmind-api.d.ts 的 Promise<{ success: boolean }> 形状保持一致；
    // composable 不读取 success 标志，失败路径经 IPC reject 传播（见各 error 用例）
    mockCreateEntry.mockResolvedValue({ success: true })
    mockRenameEntry.mockResolvedValue({ success: true })
    mockDeleteEntry.mockResolvedValue({ success: true })
    mockMoveEntry.mockResolvedValue({ success: true })
    vi.stubGlobal('window', {
      inkmind: {
        editor: {
          getCatalogChildren: mockGetCatalogChildren,
          createEntry: mockCreateEntry,
          renameEntry: mockRenameEntry,
          deleteEntry: mockDeleteEntry,
          moveEntry: mockMoveEntry,
        },
      },
      innerWidth: 1024,
      innerHeight: 768,
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  // 1. default state
  it('has correct default state', () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    expect(ctx.context.value).toEqual({ visible: false, x: 0, y: 0, node: null })
    expect(ctx.canCreateDirectory.value).toBe(false)
    expect(ctx.createDialogVisible.value).toBe(false)
    expect(ctx.createDialogType.value).toBe('file')
    expect(ctx.createDialogParentPath.value).toBe('')
    expect(ctx.createSubmitting.value).toBe(false)
    expect(ctx.createError.value).toBe('')
    expect(ctx.createDirOptions.value).toEqual([])
    expect(ctx.createDirOptionsLoading.value).toBe(false)
    expect(ctx.renameDialogVisible.value).toBe(false)
    expect(ctx.renameInput.value).toBe('')
    expect(ctx.renameError.value).toBe('')
  })

  // 2. canCreateDirectory: 目录皆可建子目录（IDEA 式自由目录树，无叶目录限制），
  //    open 同时为新建目录对话框预取 catalog 子项建议
  it('canCreateDirectory is true for directory node', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    await openDirAndWait(ctx, createDirNode({ path: 'chapters' }), catalogInfoB)

    expect(mockGetCatalogChildren).toHaveBeenCalledWith({ parentPath: 'chapters' })
    expect(ctx.canCreateDirectory.value).toBe(true)
  })

  // 3. canCreateDirectory: false when file
  it('canCreateDirectory is false when node is a file', () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    ctx.open(createMouseEvent(100, 100), createFileNode({ path: 'test.md' }))

    expect(ctx.canCreateDirectory.value).toBe(false)
  })

  // 4. canCreateDirectory: 目录判定不依赖 catalogInfo（未打开菜单、异步未落定同样为 true）
  it('canCreateDirectory is true for directory without catalogInfo', () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    ctx.context.value.node = createDirNode()
    expect(ctx.canCreateDirectory.value).toBe(true)

    ctx.context.value.node = null
    expect(ctx.canCreateDirectory.value).toBe(false)
  })

  // 6. close: hides context, clears catalogInfo
  it('close hides context and clears catalogInfo', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    await openDirAndWait(ctx, createDirNode({ path: 'chapters' }), catalogInfoB)

    ctx.close()

    expect(ctx.context.value.visible).toBe(false)
    // catalogInfo 已清除：随后 beginCreate('directory') 必须重新拉取目录信息；
    // 若 close 未清除缓存，beginCreate 将直接复用不再发起请求，故该断言能真实区分清除与否
    mockGetCatalogChildren.mockClear()
    mockGetCatalogChildren.mockResolvedValue(catalogInfoB)
    ctx.context.value.node = createDirNode({ path: 'chapters' })
    ctx.beginCreate('directory')
    expect(mockGetCatalogChildren).toHaveBeenCalledWith({ parentPath: 'chapters' })
  })

  // 7. open: shows context at position, selects path
  it('open shows context at position and selects path', () => {
    const options = createOptions()
    const ctx = useContextMenu(options)
    const node = createFileNode({ path: 'chapters/intro.md' })
    const evt = createMouseEvent(300, 150)

    ctx.open(evt, node)

    expect(evt.preventDefault).toHaveBeenCalled()
    expect(ctx.context.value.visible).toBe(true)
    expect(ctx.context.value.x).toBe(300)
    expect(ctx.context.value.y).toBe(150)
    expect(ctx.context.value.node).toStrictEqual(node)
    expect(options.selectPath).toHaveBeenCalledWith('chapters/intro.md')
  })

  // 8. open: loads catalog children for directories
  it('open loads catalog children for directories', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    await openDirAndWait(ctx, createDirNode({ path: 'chapters' }), catalogInfoB)

    expect(mockGetCatalogChildren).toHaveBeenCalledWith({ parentPath: 'chapters' })
    expect(ctx.canCreateDirectory.value).toBe(true)
  })
  // 9. open: handles catalog load error gracefully
  it('open handles catalog load error gracefully', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)
    const node = createDirNode({ path: 'chapters' })
    const evt = createMouseEvent(100, 100)

    mockGetCatalogChildren.mockRejectedValue(new Error('catalog error'))

    ctx.open(evt, node)

    expect(mockGetCatalogChildren).toHaveBeenCalledWith({ parentPath: 'chapters' })
    // 冲刷 rejected promise 的 catch 微任务（一个宏任务 tick 后微任务队列必然清空），再同步断言：
    // 出错时不崩溃、不弹错误；canCreateDirectory 仅按节点类型判定（目录恒 true）
    const { promise: flushed, resolve: flush } = Promise.withResolvers<void>()
    setTimeout(flush, 0)
    await flushed
    expect(ctx.canCreateDirectory.value).toBe(true)
    expect(options.message.error).not.toHaveBeenCalled()
    // catalogInfo 保持 null（未被污染）：beginCreate('directory') 会重新发起拉取
    mockGetCatalogChildren.mockClear()
    mockGetCatalogChildren.mockResolvedValue(catalogInfoB)
    ctx.beginCreate('directory')
    expect(mockGetCatalogChildren).toHaveBeenCalledWith({ parentPath: 'chapters' })
  })

  // 10. beginCreate: opens create dialog for file
  it('beginCreate opens create dialog for file type', () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    ctx.context.value.node = createDirNode({ path: 'chapters' })

    ctx.beginCreate('file')

    expect(ctx.createDialogType.value).toBe('file')
    expect(ctx.createDialogParentPath.value).toBe('chapters')
    expect(ctx.createError.value).toBe('')
    expect(ctx.createDirOptions.value).toEqual([])
    expect(ctx.createDialogVisible.value).toBe(true)
    expect(ctx.context.value.visible).toBe(false)
  })

  // 11. beginCreate: opens create dialog for directory, loads options
  it('beginCreate loads options for directory when no catalogInfo', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    ctx.context.value.node = createDirNode({ path: 'chapters' })
    mockGetCatalogChildren.mockResolvedValue(catalogInfoB)

    ctx.beginCreate('directory')

    expect(ctx.createDirOptionsLoading.value).toBe(true)
    expect(mockGetCatalogChildren).toHaveBeenCalledWith({ parentPath: 'chapters' })

    await vi.waitFor(() => {
      expect(ctx.createDirOptions.value).toEqual(catalogInfoB.options)
      expect(ctx.createDirOptionsLoading.value).toBe(false)
    })
    expect(ctx.createDialogVisible.value).toBe(true)
  })

  // 12. beginCreate: directory with existing catalogInfo, no loading
  it('beginCreate uses existing catalogInfo for directory without loading', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    // First open to populate catalogInfo
    await openDirAndWait(ctx, createDirNode({ path: 'chapters' }), catalogInfoB)

    // Reset mocks and context node for beginCreate
    mockGetCatalogChildren.mockClear()
    ctx.context.value.node = createDirNode({ path: 'chapters' })

    ctx.beginCreate('directory')

    expect(ctx.createDirOptionsLoading.value).toBe(false)
    expect(ctx.createDirOptions.value).toEqual(catalogInfoB.options)
    expect(ctx.createDialogVisible.value).toBe(true)
    expect(mockGetCatalogChildren).not.toHaveBeenCalled()
  })

  // 13. beginCreate: no-op when node is null or not directory
  it('beginCreate does nothing when node is null', () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    ctx.context.value.node = null
    ctx.beginCreate('file')

    expect(ctx.createDialogVisible.value).toBe(false)
    expect(ctx.createDialogType.value).toBe('file')
  })

  it('beginCreate does nothing when node is a file', () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    ctx.context.value.node = createFileNode()
    ctx.beginCreate('directory')

    expect(ctx.createDialogVisible.value).toBe(false)
    expect(ctx.createDialogType.value).toBe('file')
  })

  // 14. confirmCreate: success - creates entry, closes dialog, reloads tree
  it('confirmCreate creates entry and reloads tree on success', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    ctx.createDialogParentPath.value = 'chapters'

    await ctx.confirmCreate({ name: 'new-chapter.md', type: 'file' })

    expect(mockCreateEntry).toHaveBeenCalledWith({
      parentPath: 'chapters',
      name: 'new-chapter.md',
      type: 'file',
    })
    expect(ctx.createDialogVisible.value).toBe(false)
    expect(ctx.createSubmitting.value).toBe(false)
    expect(options.loadTree).toHaveBeenCalled()
  })

  // 15. confirmCreate: error - sets error message
  it('confirmCreate sets error message on failure', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)
    ctx.createDialogVisible.value = true
    ctx.createDialogParentPath.value = 'chapters'
    mockCreateEntry.mockRejectedValue(new Error('name conflict'))

    await ctx.confirmCreate({ name: 'bad.md', type: 'file' })

    expect(ctx.createDialogVisible.value).toBe(true)
    expect(ctx.createError.value).toBe('name conflict')
    expect(ctx.createSubmitting.value).toBe(false)
  })

  it('confirmCreate 非 Error 拒绝时经 describeThrown 归一', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    ctx.createDialogParentPath.value = 'chapters'
    mockCreateEntry.mockRejectedValue('string error')

    await ctx.confirmCreate({ name: 'bad.md', type: 'file' })

    expect(ctx.createError.value).toBe('string error')
  })

  // 16. rename: shows dialog, resolves promise on confirm
  it('rename shows dialog and completes on confirm', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    ctx.context.value.node = createFileNode({ name: 'old.md', path: 'chapters/old.md' })

    const renamePromise = ctx.rename()

    expect(ctx.renameDialogVisible.value).toBe(true)
    expect(ctx.renameInput.value).toBe('old.md')
    expect(ctx.renameError.value).toBe('')

    ctx.renameInput.value = 'new.md'
    ctx.confirmRename()

    await renamePromise

    expect(mockRenameEntry).toHaveBeenCalledWith({ oldPath: 'chapters/old.md', newName: 'new.md' })
    expect(options.status.syncRename).toHaveBeenCalledWith('chapters/old.md', 'chapters/new.md')
    expect(options.loadTree).toHaveBeenCalled()
  })

  // 17. rename: path separator validation
  it('rename shows error for path separator in name', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    ctx.context.value.node = createFileNode({ name: 'old.md', path: 'chapters/old.md' })

    const renamePromise = ctx.rename()

    ctx.renameInput.value = 'bad/name'
    ctx.confirmRename()

    expect(options.message.error).not.toHaveBeenCalled()
    expect(ctx.renameError.value).toBe(C().uiMessages.entryNameSeparator)
    ctx.cancelRename()
    await renamePromise
    expect(mockRenameEntry).not.toHaveBeenCalled()
  })

  it('rename shows error for .. in name', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    ctx.context.value.node = createFileNode({ name: 'old.md', path: 'chapters/old.md' })

    const renamePromise = ctx.rename()
    ctx.renameInput.value = '..'
    ctx.confirmRename()

    expect(options.message.error).not.toHaveBeenCalled()
    expect(ctx.renameError.value).toBe(C().uiMessages.entryNameSeparator)
    ctx.cancelRename()
    await renamePromise
  })

  it('rename shows error for backslash in name', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    ctx.context.value.node = createFileNode({ name: 'old.md', path: 'chapters/old.md' })

    const renamePromise = ctx.rename()
    ctx.renameInput.value = 'bad\\name'
    ctx.confirmRename()

    expect(options.message.error).not.toHaveBeenCalled()
    expect(ctx.renameError.value).toBe(C().uiMessages.entryNameSeparator)
    ctx.cancelRename()
    await renamePromise
  })

  // 18. rename: 取消时 rename() 正常结束（内部捕获 'cancel'），不调用 IPC
  it('rename cancel completes without calling renameEntry', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    ctx.context.value.node = createFileNode({ name: 'old.md', path: 'chapters/old.md' })

    const renamePromise = ctx.rename()

    ctx.cancelRename()

    await renamePromise

    expect(ctx.renameDialogVisible.value).toBe(false)
    expect(options.message.error).not.toHaveBeenCalled()
    expect(mockRenameEntry).not.toHaveBeenCalled()
  })

  // 19. rename: null node no-op（虚拟节点守卫已移除：菜单项 v-if="!node?.virtual" 门控下无入口，不可能状态不再测试）
  it('rename does nothing when node is null', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    ctx.context.value.node = null

    await ctx.rename()

    expect(ctx.renameDialogVisible.value).toBe(false)
  })

  // 20. confirmRename: empty name validation
  it('confirmRename rejects empty name', () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    ctx.renameDialogVisible.value = true
    ctx.renameInput.value = '   '
    ctx.confirmRename()

    expect(ctx.renameError.value).toBe(C().uiMessages.entryNameInvalid)
    expect(ctx.renameDialogVisible.value).toBe(true)
  })

  // 21. confirmRename: valid name resolves（经完整 rename 流程观测 trim 后的名称）
  it('confirmRename resolves with trimmed name', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    ctx.context.value.node = createFileNode({ name: 'old.md', path: 'chapters/old.md' })

    const renamePromise = ctx.rename()

    ctx.renameInput.value = '  new-name.md  '
    ctx.confirmRename()

    // 提交-重试契约：对话框保持打开直至 IPC 结算（成功才关闭），此处先断言提交态
    expect(ctx.renameError.value).toBe('')
    expect(ctx.renameDialogVisible.value).toBe(true)

    await renamePromise

    // IPC 收到的是 trim 后的名称，而非空白原值
    expect(mockRenameEntry).toHaveBeenCalledWith({ oldPath: 'chapters/old.md', newName: 'new-name.md' })
  })

  // 22. cancelRename: 隐藏弹窗（rename() 内部捕获 'cancel' 后正常结束）
  it('cancelRename hides dialog', () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    ctx.cancelRename()

    expect(ctx.renameDialogVisible.value).toBe(false)
  })

  // 23. remove: confirmed delete
  it('remove deletes entry on confirmed delete', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    ctx.context.value.node = createFileNode({ name: 'delete-me.md', path: 'chapters/delete-me.md' })

    await ctx.remove()

    expect(options.confirmDelete).toHaveBeenCalledWith('delete-me.md', expect.objectContaining({ path: 'chapters/delete-me.md' }))
    expect(mockDeleteEntry).toHaveBeenCalledWith({ path: 'chapters/delete-me.md' })
    expect(options.status.syncDelete).toHaveBeenCalledWith('chapters/delete-me.md')
    expect(options.loadTree).toHaveBeenCalled()
  })

  // 24. remove: declined delete
  it('remove does nothing when delete is declined', async () => {
    const options = createOptions({ confirmDelete: vi.fn().mockResolvedValue(false) })
    const ctx = useContextMenu(options)

    ctx.context.value.node = createFileNode({ name: 'keep-me.md', path: 'chapters/keep-me.md' })

    await ctx.remove()

    expect(mockDeleteEntry).not.toHaveBeenCalled()
    expect(options.loadTree).not.toHaveBeenCalled()
  })

  // 25. remove: null node no-op（虚拟节点守卫已移除，同 rename）
  it('remove does nothing when node is null', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    ctx.context.value.node = null

    await ctx.remove()

    expect(options.confirmDelete).not.toHaveBeenCalled()
    expect(mockDeleteEntry).not.toHaveBeenCalled()
  })

  // 26. remove: error handling
  it('remove shows error message on delete failure', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    ctx.context.value.node = createFileNode({ name: 'fail.md', path: 'chapters/fail.md' })
    mockDeleteEntry.mockRejectedValue(new Error('permission denied'))

    await ctx.remove()

    expect(options.message.error).toHaveBeenCalledWith(`${C().uiMessages.failureGenericPrefix}：permission denied`)
  })

  // 27. setChapterState: file node calls setStatus
  it('setChapterState calls setStatus for file nodes', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)
    const node = createFileNode({ path: 'chapters/ch1.md' })
    ctx.context.value.node = node

    await ctx.setChapterState('locked')

    expect(options.status.setStatus).toHaveBeenCalledWith('chapters/ch1.md', 'file', 'locked')
    expect(node.status).toBe('locked')
    expect(ctx.context.value.visible).toBe(false)
    expect(options.loadTree).toHaveBeenCalled()
  })
  // 28. setChapterState: null node no-op
  it('setChapterState does nothing when node is null', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    ctx.context.value.node = null

    await ctx.setChapterState('locked')

    expect(options.status.setStatus).not.toHaveBeenCalled()
  })

  // 29. setChapterState: error handling
  it('setChapterState shows error message on failure', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    ctx.context.value.node = createFileNode({ path: 'chapters/ch1.md' })
    vi.mocked(options.status.setStatus).mockRejectedValue(new Error('status error'))

    await ctx.setChapterState('locked')

    expect(options.message.error).toHaveBeenCalledWith(`${C().uiMessages.failureGenericPrefix}：status error`)
  })

  // 30. move: 角色设计目录扁平化后跨目录移动直接放行（分类守卫已删除）
  it('move passes through character-design directories', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    await ctx.move('设计/角色设计/hero.md', '设计/角色设计/归档/')

    expect(mockMoveEntry).toHaveBeenCalledWith({
      srcPath: '设计/角色设计/hero.md',
      destDirPath: '设计/角色设计/归档/',
    })
  })

  // 31. move: success
  it('move succeeds for nested paths', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    await ctx.move('设计/角色设计/主角/hero.md', '设计/角色设计/主角/archived/')

    expect(mockMoveEntry).toHaveBeenCalledWith({
      srcPath: '设计/角色设计/主角/hero.md',
      destDirPath: '设计/角色设计/主角/archived/',
    })
    expect(options.status.syncMove).toHaveBeenCalledWith(
      '设计/角色设计/主角/hero.md',
      '设计/角色设计/主角/archived/hero.md',
    )
    expect(options.loadTree).toHaveBeenCalled()
    expect(options.message.warning).not.toHaveBeenCalled()
  })

  it('move succeeds for non-category paths', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    await ctx.move('other/path/file.md', 'other/dest/')

    expect(mockMoveEntry).toHaveBeenCalledWith({
      srcPath: 'other/path/file.md',
      destDirPath: 'other/dest/',
    })
    expect(options.message.warning).not.toHaveBeenCalled()
  })

  // 32. move: error handling
  it('move shows error message on failure', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    mockMoveEntry.mockRejectedValue(new Error('move failed'))

    await ctx.move('chapters/ch1.md', 'chapters/archive/')

    expect(options.message.error).toHaveBeenCalledWith(`${C().uiMessages.failureGenericPrefix}：move failed`)
  })

  // 菜单尺寸常量真源在 defaults/constants.json editor 段（与 useContextMenu.open 钳制同源）
  const MENU_WIDTH = C().editor.treeMenuEstimatedWidth
  const MENU_HEIGHT = C().editor.treeMenuHeightFull
  const WINDOW_WIDTH = 1024
  const WINDOW_HEIGHT = 768

  // Additional: open clamps position to window bounds
  it('open clamps x and y to window bounds', () => {
    const options = createOptions()
    const ctx = useContextMenu(options)
    const node = createFileNode({ path: 'test.md' })

    const evt = createMouseEvent(2000, 1500)
    ctx.open(evt, node)

    expect(ctx.context.value.x).toBe(WINDOW_WIDTH - MENU_WIDTH)
    expect(ctx.context.value.y).toBe(WINDOW_HEIGHT - MENU_HEIGHT)
  })

  // Additional: open does not call getCatalogChildren for file nodes
  it('open does not load catalog for file nodes', () => {
    const options = createOptions()
    const ctx = useContextMenu(options)
    const node = createFileNode({ path: 'test.md' })
    const evt = createMouseEvent(100, 100)

    ctx.open(evt, node)

    expect(mockGetCatalogChildren).not.toHaveBeenCalled()
  })

  // Additional: beginCreate directory handles catalog load error
  it('beginCreate handles catalog load error for directory', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    ctx.context.value.node = createDirNode({ path: 'chapters' })
    mockGetCatalogChildren.mockRejectedValue(new Error('load error'))

    ctx.beginCreate('directory')

    await vi.waitFor(() => {
      expect(ctx.createDirOptionsLoading.value).toBe(false)
    })
    expect(ctx.createDirOptions.value).toEqual([])
    expect(ctx.createDialogVisible.value).toBe(true)
  })

  // Additional: rename error during renameEntry
  it('rename shows error message on renameEntry failure', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)

    ctx.context.value.node = createFileNode({ name: 'old.md', path: 'chapters/old.md' })
    mockRenameEntry.mockRejectedValue(new Error('rename conflict'))

    const renamePromise = ctx.rename()

    ctx.renameInput.value = 'new.md'
    ctx.confirmRename()

    // 提交-重试契约：IPC 失败时错误留在对话框内供修改重试，不再 toast；循环等待下一次确认（错误写入为异步段）
    await vi.waitFor(() => {
      expect(ctx.renameError.value).toBe('rename conflict')
    })
    expect(ctx.renameDialogVisible.value).toBe(true)
    expect(options.message.error).not.toHaveBeenCalled()
  })

  // Additional: move strips trailing slash from targetDirPath
  it('move strips trailing slash from targetDirPath for syncMove', async () => {
    const options = createOptions()
    const ctx = useContextMenu(options)


    await ctx.move('chapters/ch1.md', 'chapters/archive/')

    expect(options.status.syncMove).toHaveBeenCalledWith(
      'chapters/ch1.md',
      'chapters/archive/ch1.md',
    )
  })

  it('expandAll recursively expands directory and children', () => {
    const options = createOptions()
    const ctx = useContextMenu(options)
    const node: FileTreeNodeData = {
      type: 'directory',
      name: '设计',
      path: '设计',
      expanded: false,
      children: [
        {
          type: 'directory',
          name: '角色设计',
          path: '设计/角色设计',
          expanded: false,
          children: [
            { type: 'file', name: '主角.md', path: '设计/角色设计/主角.md' },
          ],
        },
      ],
    }

    ctx.expandAll(node)

    expect(node.expanded).toBe(true)
    expect(node.children![0].expanded).toBe(true)
  })

  it('expandAll does nothing for non-directory nodes', () => {
    const options = createOptions()
    const ctx = useContextMenu(options)
    const node: FileTreeNodeData = {
      type: 'file',
      name: 'readme.md',
      path: 'readme.md',
    }

    ctx.expandAll(node)
    // 非目录节点不应被修改
    expect(node.expanded).toBeUndefined()
  })

  it('collapseAll recursively collapses directory and children', () => {
    const options = createOptions()
    const ctx = useContextMenu(options)
    const node: FileTreeNodeData = {
      type: 'directory',
      name: '设计',
      path: '设计',
      expanded: true,
      children: [
        {
          type: 'directory',
          name: '角色设计',
          path: '设计/角色设计',
          expanded: true,
          children: [
            { type: 'file', name: '主角.md', path: '设计/角色设计/主角.md' },
          ],
        },
      ],
    }

    ctx.collapseAll(node)

    expect(node.expanded).toBe(false)
    expect(node.children![0].expanded).toBe(false)
  })

  it('collapseAll does nothing for non-directory nodes', () => {
    const options = createOptions()
    const ctx = useContextMenu(options)
    const node: FileTreeNodeData = {
      type: 'file',
      name: 'readme.md',
      path: 'readme.md',
    }

    ctx.collapseAll(node)
    // 非目录节点不应被修改
    expect(node.expanded).toBeUndefined()
  })

  // ── 分支缺口补充：树入口（beginCreateFor/siblingNamesFor）、迟到响应守卫、重命名并发/防御分支、状态同步失败兜底 ──
  describe('分支补充覆盖', () => {
    /** 冲刷微任务队列（一个宏任务 tick 后必然清空），用于迟到 Promise 结算后的同步断言 */
    async function flushMicrotasks() {
      const { promise, resolve } = Promise.withResolvers<void>()
      setTimeout(resolve, 0)
      await promise
    }

    function nestedTree(): FileTreeNodeData[] {
      return [
        { type: 'file', name: 'readme.md', path: 'readme.md' },
        {
          type: 'directory', name: '设计', path: '设计', children: [
            {
              type: 'directory', name: '角色设计', path: '设计/角色设计', children: [
                { type: 'file', name: '主角.md', path: '设计/角色设计/主角.md' },
              ],
            },
            { type: 'directory', name: '空目录', path: '设计/空目录' },
          ],
        },
      ]
    }

    it('open：window 提供 dispatchEvent 时广播 MENU_OPEN_EVENT（菜单互斥）', () => {
      const dispatchEvent = vi.fn()
      vi.stubGlobal('window', {
        inkmind: {
          editor: {
            getCatalogChildren: mockGetCatalogChildren,
            createEntry: mockCreateEntry,
            renameEntry: mockRenameEntry,
            deleteEntry: mockDeleteEntry,
            moveEntry: mockMoveEntry,
          },
        },
        innerWidth: 1024,
        innerHeight: 768,
        dispatchEvent,
      })
      const ctx = useContextMenu(createOptions())

      ctx.open(createMouseEvent(10, 10), createFileNode())

      expect(dispatchEvent).toHaveBeenCalledTimes(1)
      const event = dispatchEvent.mock.calls[0][0] as CustomEvent<string>
      expect(event.type).toBe(MENU_OPEN_EVENT)
      expect(typeof event.detail).toBe('string')
      // 广播后菜单正常打开（顺序敏感契约：广播先于 visible 赋值）
      expect(ctx.context.value.visible).toBe(true)
    })

    it('open：window 无 dispatchEvent 时跳过广播，菜单照常打开', () => {
      // beforeEach 的 window 桩不含 dispatchEvent：条件假侧不抛错
      const ctx = useContextMenu(createOptions())

      ctx.open(createMouseEvent(10, 10), createFileNode())

      expect(ctx.context.value.visible).toBe(true)
    })

    it('close：存在挂起的重命名 Promise 时以 cancel 结算，rename 返回 null', async () => {
      const options = createOptions()
      const ctx = useContextMenu(options)
      ctx.context.value.node = createFileNode({ name: 'old.md', path: 'chapters/old.md' })

      const renamePromise = ctx.rename()
      ctx.close()

      await expect(renamePromise).resolves.toBeNull()
      expect(mockRenameEntry).not.toHaveBeenCalled()
      expect(options.message.error).not.toHaveBeenCalled()
    })

    it('open：迟到失败的目录请求被令牌守卫丢弃，不覆盖新节点已落定的 catalogInfo', async () => {
      const options = createOptions()
      const ctx = useContextMenu(options)
      const deferredA = Promise.withResolvers<{ options: Array<{ name: string; description: string }> }>()
      mockGetCatalogChildren.mockReturnValueOnce(deferredA.promise)

      // A 目录请求在途时切换到 B 目录（open 递增令牌使 A 失效），B 成功落定
      ctx.open(createMouseEvent(10, 10), createDirNode({ path: 'dirA' }))
      mockGetCatalogChildren.mockResolvedValue(catalogInfoB)
      ctx.open(createMouseEvent(10, 10), createDirNode({ path: 'dirB' }))
      await vi.waitFor(() => expect(mockGetCatalogChildren).toHaveBeenCalledTimes(2))
      await flushMicrotasks()
      deferredA.reject(new Error('late failure'))
      await flushMicrotasks()

      // A 的迟到 reject 若未被守卫丢弃会把 catalogInfo 置空；此处 B 的缓存仍在：
      // beginCreate('directory') 直接复用选项、不再发起第三次拉取
      mockGetCatalogChildren.mockClear()
      ctx.beginCreate('directory')
      expect(mockGetCatalogChildren).not.toHaveBeenCalled()
      expect(ctx.createDirOptions.value).toEqual(catalogInfoB.options)
    })

    it('beginCreate：目录模式在途响应迟到且对话框已关闭时被丢弃，不清 loading', async () => {
      const options = createOptions()
      const ctx = useContextMenu(options)
      ctx.context.value.node = createDirNode({ path: 'chapters' })
      const deferred = Promise.withResolvers<{ options: Array<{ name: string; description: string }> }>()
      mockGetCatalogChildren.mockReturnValueOnce(deferred.promise)

      ctx.beginCreate('directory')
      expect(ctx.createDirOptionsLoading.value).toBe(true)
      ctx.createDialogVisible.value = false
      deferred.resolve(catalogInfoA)
      await flushMicrotasks()

      // 迟到响应作废：选项不写入、finally 同守卫不误清 loading（防止清掉其他在途请求的标志）
      expect(ctx.createDirOptions.value).toEqual([])
      expect(ctx.createDirOptionsLoading.value).toBe(true)
    })

    it('beginCreate：目录模式在途失败且父目录已切换时被丢弃', async () => {
      const options = createOptions()
      const ctx = useContextMenu(options)
      ctx.context.value.node = createDirNode({ path: 'dirA' })
      const deferred = Promise.withResolvers<{ options: Array<{ name: string; description: string }> }>()
      mockGetCatalogChildren.mockReturnValueOnce(deferred.promise)

      ctx.beginCreate('directory')
      ctx.createDialogParentPath.value = 'dirB'
      deferred.reject(new Error('late failure'))
      await flushMicrotasks()

      // 父目录已切换：A 的迟到失败不得清空 B 语境的候选（catch/finally 守卫均早退）
      expect(ctx.createDirOptions.value).toEqual([])
      expect(ctx.createDirOptionsLoading.value).toBe(true)
    })

    it('beginCreateFor：按路径命中目录（含嵌套）并打开新建对话框，完成后上下文复位', () => {
      const options = createOptions({ tree: () => nestedTree() })
      const ctx = useContextMenu(options)

      const ok = ctx.beginCreateFor('file', '设计')

      expect(ok).toBe(true)
      expect(ctx.createDialogVisible.value).toBe(true)
      expect(ctx.createDialogType.value).toBe('file')
      expect(ctx.createDialogParentPath.value).toBe('设计')
      // 不依赖右键上下文：结束后 context.node 复位为 null
      expect(ctx.context.value.node).toBeNull()
    })

    it('beginCreateFor：路径是文件、不存在或无目录子级时返回 false 不打开对话框', () => {
      const options = createOptions({ tree: () => nestedTree() })
      const ctx = useContextMenu(options)

      expect(ctx.beginCreateFor('file', 'readme.md')).toBe(false)
      expect(ctx.beginCreateFor('file', '不存在')).toBe(false)
      // 文件路径命中递归子级但类型不符（path 相等、type!=='directory'）
      expect(ctx.beginCreateFor('file', '设计/角色设计/主角.md')).toBe(false)
      expect(ctx.createDialogVisible.value).toBe(false)
    })

    it('siblingNamesFor：未提供 tree 时返回空清单（?? [] 回退）', () => {
      const ctx = useContextMenu(createOptions())

      expect(ctx.siblingNamesFor('')).toEqual([])
    })

    it('siblingNamesFor：空路径与 "." 返回顶层名清单，目录路径返回其子级名，不存在返回空', () => {
      const options = createOptions({ tree: () => nestedTree() })
      const ctx = useContextMenu(options)

      expect(ctx.siblingNamesFor('')).toEqual(['readme.md', '设计'])
      expect(ctx.siblingNamesFor('.')).toEqual(['readme.md', '设计'])
      expect(ctx.siblingNamesFor('设计')).toEqual(['角色设计', '空目录'])
      // 目录存在但无 children（?? [] 回退）
      expect(ctx.siblingNamesFor('设计/空目录')).toEqual([])
      expect(ctx.siblingNamesFor('不存在')).toEqual([])
    })

    it('rename：并发调用时前一个挂起的 Promise 以 concurrent 结算返回 null', async () => {
      const options = createOptions()
      const ctx = useContextMenu(options)
      ctx.context.value.node = createFileNode({ name: 'old.md', path: 'chapters/old.md' })

      const first = ctx.rename()
      const second = ctx.rename()

      await expect(first).resolves.toBeNull()
      // 第二次调用接管对话框，正常走完成交流程
      ctx.renameInput.value = 'new.md'
      ctx.confirmRename()
      await expect(second).resolves.toBe('chapters/new.md')
      expect(mockRenameEntry).toHaveBeenCalledTimes(1)
    })

    it('rename：提交态标记被破坏时 IPC 错误经 toast 兜底报出（防御分支）', async () => {
      const options = createOptions()
      const ctx = useContextMenu(options)
      ctx.context.value.node = createFileNode({ name: 'old.md', path: 'chapters/old.md' })
      mockRenameEntry.mockRejectedValue(new Error('ipc boom'))

      const renamePromise = ctx.rename()
      ctx.renameInput.value = 'new.md'
      ctx.confirmRename()
      // 模拟「提交态标记被异常破坏」：IPC 拒绝落地前 renameSubmitting 已为 false
      ctx.renameSubmitting.value = false

      await expect(renamePromise).resolves.toBeNull()
      expect(options.message.error).toHaveBeenCalledWith(`${C().uiMessages.failureGenericPrefix}：ipc boom`)
    })

    it('rename：成功后章节状态同步失败仅告警，仍返回新路径', async () => {
      const options = createOptions()
      vi.mocked(options.status.syncRename).mockRejectedValue(new Error('sync failed'))
      const ctx = useContextMenu(options)
      ctx.context.value.node = createFileNode({ name: 'old.md', path: 'chapters/old.md' })

      const renamePromise = ctx.rename()
      ctx.renameInput.value = 'new.md'
      ctx.confirmRename()

      // 磁盘重命名已成功：调用方依赖返回值重映射标签，同步失败不得吞掉 nextPath
      await expect(renamePromise).resolves.toBe('chapters/new.md')
      expect(options.message.warning).toHaveBeenCalledWith(`${C().uiMessages.failureGenericPrefix}：sync failed`)
    })

    it('confirmRename：提交在途时重复确认被忽略，IPC 只按首次名称调用一次', async () => {
      const options = createOptions()
      const ctx = useContextMenu(options)
      ctx.context.value.node = createFileNode({ name: 'old.md', path: 'chapters/old.md' })

      const renamePromise = ctx.rename()
      ctx.renameInput.value = 'first.md'
      ctx.confirmRename()
      ctx.renameInput.value = 'second.md'
      ctx.confirmRename()

      await expect(renamePromise).resolves.toBe('chapters/first.md')
      expect(mockRenameEntry).toHaveBeenCalledTimes(1)
      expect(mockRenameEntry).toHaveBeenCalledWith({ oldPath: 'chapters/old.md', newName: 'first.md' })
    })

    it('cancelRename：提交在途时取消被忽略，重命名照常完成', async () => {
      const options = createOptions()
      const ctx = useContextMenu(options)
      ctx.context.value.node = createFileNode({ name: 'old.md', path: 'chapters/old.md' })

      const renamePromise = ctx.rename()
      ctx.renameInput.value = 'new.md'
      ctx.confirmRename()
      ctx.cancelRename()

      // IPC 已飞行：中途取消不得让失败分支无处落地，对话框保持打开直至结算
      expect(ctx.renameDialogVisible.value).toBe(true)
      await expect(renamePromise).resolves.toBe('chapters/new.md')
    })

    it('remove：删除成功后章节状态同步失败仅告警，仍返回 true', async () => {
      const options = createOptions()
      vi.mocked(options.status.syncDelete).mockRejectedValue(new Error('sync failed'))
      const ctx = useContextMenu(options)
      ctx.context.value.node = createFileNode({ name: 'del.md', path: 'chapters/del.md' })

      // 磁盘删除已成功：调用方依赖 true 关闭旧路径标签，同步失败不改变返回值
      await expect(ctx.remove()).resolves.toBe(true)
      expect(options.message.warning).toHaveBeenCalledWith(`${C().uiMessages.failureGenericPrefix}：sync failed`)
    })

    it('move：源路径以 "/" 结尾（目录整体移动）时按归一口径派生新路径', async () => {
      const options = createOptions()
      const ctx = useContextMenu(options)

      const next = await ctx.move('chapters/', 'archive/')

      // 词法归一：源路径与目标目录的空段/'.' 一律剔除，返回规范相对路径（无尾斜杠）
      expect(next).toBe('archive/chapters')
      expect(options.status.syncMove).toHaveBeenCalledWith('chapters/', 'archive/chapters')
    })

    it('move：主进程回 finalPath 时以权威路径为准（重命名/冲突去重后不再本地推导）', async () => {
      const options = createOptions()
      const ctx = useContextMenu(options)
      mockMoveEntry.mockResolvedValue({ success: true, finalPath: 'archive/ch1 (2).md' })

      const next = await ctx.move('chapters/ch1.md', 'archive/')

      // 权威路径优先：本地推导会得到 archive/ch1.md，与磁盘实际路径失配（标签重映射后写回旧路径会复活文件）
      expect(next).toBe('archive/ch1 (2).md')
      expect(options.status.syncMove).toHaveBeenCalledWith('chapters/ch1.md', 'archive/ch1 (2).md')
    })

    it('move：finalPath 含 "./" 与重复斜杠时归一为规范相对路径', async () => {
      const options = createOptions()
      const ctx = useContextMenu(options)
      mockMoveEntry.mockResolvedValue({ success: true, finalPath: './archive//sub/ch1.md' })

      await expect(ctx.move('chapters/ch1.md', 'archive/sub/')).resolves.toBe('archive/sub/ch1.md')
    })

    it('move：finalPath 含 ".." 或为空时回退本地词法推导', async () => {
      const options = createOptions()
      const ctx = useContextMenu(options)
      mockMoveEntry.mockResolvedValue({ success: true, finalPath: '../outside/ch1.md' })

      // 越界路径不可作权威值（会让标签指向工作空间外）：回退到目标目录 + 条目名
      await expect(ctx.move('chapters/ch1.md', 'archive/')).resolves.toBe('archive/ch1.md')
    })

    it('move：移动成功后章节状态同步失败仅告警，仍返回新路径', async () => {
      const options = createOptions()
      vi.mocked(options.status.syncMove).mockRejectedValue(new Error('sync failed'))
      const ctx = useContextMenu(options)

      // 磁盘移动已成功：调用方以非 null 返回值重映射标签，同步失败不得吞掉 nextPath
      await expect(ctx.move('chapters/ch1.md', 'archive/')).resolves.toBe('archive/ch1.md')
      expect(options.message.warning).toHaveBeenCalledWith(`${C().uiMessages.failureGenericPrefix}：sync failed`)
    })
  })
})