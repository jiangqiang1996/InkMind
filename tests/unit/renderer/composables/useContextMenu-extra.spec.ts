/**
 * 上下文菜单 composable 单元测试
 *
 * 覆盖 useContextMenu：open/close、创建文件/目录、重命名、删除、章节状态、移动
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

// Mock window.inkmind：ESM import 会被提升，useContextMenu 模块顶层不读取 window，
// 提升安全；stubGlobal 在被测动作调用期生效即可。
const mockInkmindApi = {
  editor: {
    getCatalogChildren: vi.fn().mockResolvedValue({ options: [] }),
    createEntry: vi.fn().mockResolvedValue(undefined),
    writeFile: vi.fn().mockResolvedValue(undefined),
    renameEntry: vi.fn().mockResolvedValue({ success: true }),
    deleteEntry: vi.fn().mockResolvedValue(undefined),
    moveEntry: vi.fn().mockResolvedValue({ success: true })
  }
}

vi.stubGlobal('window', {
  inkmind: mockInkmindApi,
  innerWidth: 1920,
  innerHeight: 1080
})

import { useContextMenu } from '@/renderer/composables/useContextMenu'
import type { FileTreeNodeData } from '@shared/types'
import { C } from '@shared/app-config'

function createMockNode(overrides: Partial<FileTreeNodeData> = {}): FileTreeNodeData {
  return {
    path: 'test/file.md',
    name: 'file.md',
    type: 'file',
    virtual: false,
    wordCount: 0,
    fileType: 'markdown',
    ...overrides
  }
}

/** 构造最小 MouseEvent 桩：open() 仅读取 preventDefault/clientX/clientY */
function mkEvent(clientX = 100, clientY = 200): MouseEvent {
  return { preventDefault: vi.fn(), clientX, clientY } as unknown as MouseEvent
}

function createMockOptions() {
  return {
    loadTree: vi.fn().mockResolvedValue(undefined),
    selectPath: vi.fn(),
    message: {
      error: vi.fn(),
      warning: vi.fn()
    },
    status: {
      setStatus: vi.fn().mockResolvedValue(undefined),
      syncDelete: vi.fn().mockResolvedValue(undefined),
      syncRename: vi.fn().mockResolvedValue(undefined),
      syncMove: vi.fn().mockResolvedValue(undefined)
    },
    confirmDelete: vi.fn().mockResolvedValue(true)
  }
}

describe('useContextMenu', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('open / close', () => {
    it('open 设置上下文菜单状态', () => {
      const options = createMockOptions()
      const menu = useContextMenu(options)
      const node = createMockNode()
      const event = mkEvent()

      menu.open(event, node)
      expect(menu.context.value.visible).toBe(true)
      expect(menu.context.value.node).toStrictEqual(node)
      expect(options.selectPath).toHaveBeenCalledWith(node.path)
    })

    it('close 关闭上下文菜单', () => {
      const options = createMockOptions()
      const menu = useContextMenu(options)
      const node = createMockNode()
      const event = mkEvent()

      menu.open(event, node)
      menu.close()
      expect(menu.context.value.visible).toBe(false)
    })

    it('目录节点打开时自动加载 catalogChildren', async () => {
      const options = createMockOptions()
      const menu = useContextMenu(options)
      const node = createMockNode({ type: 'directory', path: 'dir/' })
      const event = mkEvent()

      menu.open(event, node)
      expect(mockInkmindApi.editor.getCatalogChildren).toHaveBeenCalledWith({
        parentPath: 'dir/'
      })
    })
  })

  describe('canCreateDirectory', () => {
    it('文件节点不能创建目录', () => {
      const options = createMockOptions()
      const menu = useContextMenu(options)
      const node = createMockNode({ type: 'file' })
      const event = mkEvent()

      menu.open(event, node)
      expect(menu.canCreateDirectory.value).toBe(false)
    })

    it('目录节点可创建目录（不依赖 catalogInfo，IDEA 式自由目录树）', () => {
      const options = createMockOptions()
      const menu = useContextMenu(options)
      const node = createMockNode({ type: 'directory' })
      const event = mkEvent()

      menu.open(event, node)
      expect(menu.canCreateDirectory.value).toBe(true)
    })

    it('getCatalogChildren 失败时优雅降级：目录判定不受影响且不弹错误提示', async () => {
      mockInkmindApi.editor.getCatalogChildren.mockRejectedValueOnce(new Error('加载失败'))
      const options = createMockOptions()
      const menu = useContextMenu(options)
      const node = createMockNode({ type: 'directory' })
      const event = mkEvent()

      menu.open(event, node)
      await vi.waitFor(() => {
        expect(mockInkmindApi.editor.getCatalogChildren).toHaveBeenCalledWith({ parentPath: node.path })
      })
      // catalogInfo 加载失败仅影响新建目录对话框的候选建议；canCreateDirectory 按节点类型判定恒 true
      await vi.waitFor(() => {
        expect(menu.canCreateDirectory.value).toBe(true)
      })
      expect(options.message.error).not.toHaveBeenCalled()
    })
  })

  describe('beginCreate', () => {
    it('beginCreate 打开创建对话框', () => {
      const options = createMockOptions()
      const menu = useContextMenu(options)
      const node = createMockNode({ type: 'directory', path: 'parent/' })
      const event = mkEvent()

      menu.open(event, node)
      menu.beginCreate('file')
      expect(menu.createDialogVisible.value).toBe(true)
      expect(menu.createDialogType.value).toBe('file')
      expect(menu.createDialogParentPath.value).toBe('parent/')
    })

    it('beginCreate 在非目录节点上不执行', () => {
      const options = createMockOptions()
      const menu = useContextMenu(options)
      const node = createMockNode({ type: 'file' })
      const event = mkEvent()

      menu.open(event, node)
      menu.beginCreate('file')
      expect(menu.createDialogVisible.value).toBe(false)
    })
  })

  describe('rename', () => {
    it('rename 打开重命名对话框', () => {
      const options = createMockOptions()
      const menu = useContextMenu(options)
      const node = createMockNode()
      const event = mkEvent()

      menu.open(event, node)
      menu.rename()
      expect(menu.renameDialogVisible.value).toBe(true)
      expect(menu.renameInput.value).toBe('file.md')
    })
  })

  describe('confirmRename', () => {
    it('确认重命名验证名称', async () => {
      const options = createMockOptions()
      const menu = useContextMenu(options)
      const node = createMockNode()
      const event = mkEvent()

      menu.open(event, node)
      menu.rename()
      menu.renameInput.value = 'new-name.md'
      menu.confirmRename()
      // 提交-重试契约：对话框保持打开直至 IPC 结算，成功才关闭
      await vi.waitFor(() => {
        expect(mockInkmindApi.editor.renameEntry).toHaveBeenCalledWith({ oldPath: 'test/file.md', newName: 'new-name.md' })
      })
      await vi.waitFor(() => {
        expect(menu.renameDialogVisible.value).toBe(false)
      })
      expect(options.status.syncRename).toHaveBeenCalledWith('test/file.md', 'test/new-name.md')
    })

    it('空名称拒绝', () => {
      const options = createMockOptions()
      const menu = useContextMenu(options)
      const node = createMockNode()
      const event = mkEvent()

      menu.open(event, node)
      menu.rename()
      menu.renameInput.value = ''
      menu.confirmRename()
      expect(menu.renameError.value).toBe(C().uiMessages.entryNameInvalid)
    })

    it('包含路径分隔符拒绝', () => {
      const options = createMockOptions()
      const menu = useContextMenu(options)
      const node = createMockNode()
      const event = mkEvent()

      menu.open(event, node)
      menu.rename()
      menu.renameInput.value = 'a/b'
      menu.confirmRename()
      expect(menu.renameError.value).toBe(C().uiMessages.entryNameSeparator)
    })

    it('纯 .. 名称拒绝，内嵌 .. 的合法文件名放行', async () => {
      const options = createMockOptions()
      const menu = useContextMenu(options)
      const node = createMockNode()
      const event = mkEvent()

      menu.open(event, node)
      menu.rename()
      // 源码仅拒绝纯 '.'/'..' 名称；'第1..2章合并.md' 这类合法文件名应放行
      //（主进程 validateEntryName 已按同一契约放行内嵌 ..，见 file-ops.ts）
      menu.renameInput.value = '..'
      menu.confirmRename()
      expect(menu.renameError.value).toBe(C().uiMessages.entryNameSeparator)

      menu.renameInput.value = '第1..2章合并.md'
      menu.confirmRename()
      expect(menu.renameError.value).toBe('')
      // 放行后对话框在 IPC 结算后关闭（提交窗口期保持打开）
      await vi.waitFor(() => {
        expect(menu.renameDialogVisible.value).toBe(false)
      })
      // 放行后应真实走到重命名 IPC（端到端契约：前端校验与主进程校验一致）
      await vi.waitFor(() => {
        expect(mockInkmindApi.editor.renameEntry).toHaveBeenCalledWith({ oldPath: 'test/file.md', newName: '第1..2章合并.md' })
      })
    })
  })

  describe('cancelRename', () => {
    it('取消重命名', () => {
      const options = createMockOptions()
      const menu = useContextMenu(options)
      const node = createMockNode()
      const event = mkEvent()

      menu.open(event, node)
      menu.rename()
      menu.cancelRename()
      expect(menu.renameDialogVisible.value).toBe(false)
    })
  })

  describe('remove', () => {
    it('删除文件确认后执行', async () => {
      const options = createMockOptions()
      const menu = useContextMenu(options)
      const node = createMockNode()
      const event = mkEvent()

      menu.open(event, node)
      await menu.remove()
      expect(mockInkmindApi.editor.deleteEntry).toHaveBeenCalledWith({ path: 'test/file.md' })
      expect(options.status.syncDelete).toHaveBeenCalledWith('test/file.md')
      expect(options.loadTree).toHaveBeenCalled()
    })

    it('取消删除不执行', async () => {
      const options = createMockOptions()
      options.confirmDelete.mockResolvedValue(false)
      const menu = useContextMenu(options)
      const node = createMockNode()
      const event = mkEvent()

      menu.open(event, node)
      await menu.remove()
      expect(mockInkmindApi.editor.deleteEntry).not.toHaveBeenCalled()
    })
  })

  describe('setChapterState', () => {
    it('设置文件章节锁定状态', async () => {
      const options = createMockOptions()
      const menu = useContextMenu(options)
      const node = createMockNode()
      const event = mkEvent()
      menu.open(event, node)
      await menu.setChapterState('locked')
      expect(options.status.setStatus).toHaveBeenCalledWith('test/file.md', 'file', 'locked')
      expect(node.status).toBe('locked')
    })
  })

  describe('move', () => {
    it('移动文件', async () => {
      const options = createMockOptions()
      const menu = useContextMenu(options)

      await menu.move('正文/第一章.md', '正文/归档/')
      expect(mockInkmindApi.editor.moveEntry).toHaveBeenCalledWith({ srcPath: '正文/第一章.md', destDirPath: '正文/归档/' })
      expect(options.status.syncMove).toHaveBeenCalledWith('正文/第一章.md', '正文/归档/第一章.md')
    })

    it('角色设计目录间移动放行（扁平化后无分类守卫）', async () => {
      const options = createMockOptions()
      const menu = useContextMenu(options)

      await menu.move('设计/角色设计/hero.md', '设计/角色设计/归档/')
      expect(mockInkmindApi.editor.moveEntry).toHaveBeenCalledWith({ srcPath: '设计/角色设计/hero.md', destDirPath: '设计/角色设计/归档/' })
      expect(options.status.syncMove).toHaveBeenCalledWith('设计/角色设计/hero.md', '设计/角色设计/归档/hero.md')
    })
  })

  describe('expandAll / collapseAll', () => {
    it('展开所有子目录', () => {
      const options = createMockOptions()
      const menu = useContextMenu(options)
      const node = createMockNode({
        type: 'directory',
        path: 'root/',
        expanded: false,
        children: [
          createMockNode({ type: 'directory', path: 'root/sub/', expanded: false, children: [] })
        ]
      })

      menu.expandAll(node)
      expect(node.expanded).toBe(true)
      expect(node.children![0].expanded).toBe(true)
    })

    it('折叠所有子目录', () => {
      const options = createMockOptions()
      const menu = useContextMenu(options)
      const node = createMockNode({
        type: 'directory',
        path: 'root/',
        expanded: true,
        children: [
          createMockNode({ type: 'directory', path: 'root/sub/', expanded: true, children: [] })
        ]
      })

      menu.collapseAll(node)
      expect(node.expanded).toBe(false)
      expect(node.children![0].expanded).toBe(false)
    })
  })

  // ── 大纲域新建格式（createFormatOptions）与格式骨架落盘（confirmCreate）──
  describe('大纲格式新建', () => {
    const formats = C().outlineFormats
    const mindSkeleton = formats.mind.skeleton
    const timelineSkeleton = formats.timeline.skeleton

    /** 打开目录右键菜单（open 会为目录预取 catalogChildren，桩已 resolve） */
    function openDir(menu: ReturnType<typeof useContextMenu>, path: string): void {
      menu.open(mkEvent(), createMockNode({ type: 'directory', path }))
    }

    describe('createFormatOptions', () => {
      it('大纲域目录（章纲）新建文件返回 markdown/mind/timeline 三格式', () => {
        const menu = useContextMenu(createMockOptions())
        openDir(menu, '章纲')

        menu.beginCreate('file')

        const opts = menu.createFormatOptions.value
        expect(opts).not.toBeNull()
        expect(opts!.map(o => o.kind)).toEqual(['markdown', 'mind', 'timeline'])
        expect(opts!.map(o => o.ext)).toEqual([formats.markdown.ext, formats.mind.ext, formats.timeline.ext])
      })

      it('总纲/卷纲及其子目录同属大纲域（首段命中即成立）', () => {
        for (const path of ['总纲', '卷纲', '章纲/子目录']) {
          const menu = useContextMenu(createMockOptions())
          openDir(menu, path)
          menu.beginCreate('file')
          expect(menu.createFormatOptions.value?.map(o => o.kind)).toEqual(['markdown', 'mind', 'timeline'])
        }
      })

      it('角色设计域返回 [角色卡, 思维导图, 角色关系图]（首项即默认选用）', () => {
        const menu = useContextMenu(createMockOptions())
        openDir(menu, '设计/角色设计')

        menu.beginCreate('file')

        expect(menu.createFormatOptions.value?.map(o => o.kind)).toEqual(['characterCard', 'mind', 'characterGraph'])
        expect(menu.createFormatOptions.value?.map(o => o.ext)).toEqual(['.md', '.mind', '.rel'])
      })

      it('非大纲命名目录返回 [Markdown, 思维导图]（思维导图全域可用，不绑目录）', () => {
        const menu = useContextMenu(createMockOptions())
        openDir(menu, '资料库')

        menu.beginCreate('file')

        expect(menu.createFormatOptions.value?.map(o => o.kind)).toEqual(['markdown', 'mind'])
        expect(menu.createFormatOptions.value?.map(o => o.ext)).toEqual([formats.markdown.ext, formats.mind.ext])
      })

      it('正文目录返回单项 text（.txt）', () => {
        const menu = useContextMenu(createMockOptions())
        openDir(menu, '正文')

        menu.beginCreate('file')

        expect(menu.createFormatOptions.value?.map(o => o.kind)).toEqual(['text'])
        expect(menu.createFormatOptions.value?.map(o => o.ext)).toEqual([formats.text.ext])
      })

      it('新建目录（createDialogType=directory）恒为 null', () => {
        const menu = useContextMenu(createMockOptions())
        openDir(menu, '章纲')

        menu.beginCreate('directory')

        expect(menu.createDialogType.value).toBe('directory')
        expect(menu.createFormatOptions.value).toBeNull()
      })
    })

    describe('confirmCreate 格式扩展名与骨架落盘', () => {
      it('普通文件（无 formatKind）：只建条目、不写骨架', async () => {
        const menu = useContextMenu(createMockOptions())
        menu.createDialogParentPath.value = '资料库'

        await menu.confirmCreate({ name: 'note.md', type: 'file' })

        expect(mockInkmindApi.editor.createEntry).toHaveBeenCalledWith({ parentPath: '资料库', name: 'note.md', type: 'file' })
        expect(mockInkmindApi.editor.writeFile).not.toHaveBeenCalled()
      })

      it('新建目录：不补后缀、不写骨架，只建目录条目', async () => {
        const menu = useContextMenu(createMockOptions())
        menu.createDialogParentPath.value = '资料库'

        await menu.confirmCreate({ name: '子目录', type: 'directory' })

        expect(mockInkmindApi.editor.createEntry).toHaveBeenCalledWith({ parentPath: '资料库', name: '子目录', type: 'directory' })
        expect(mockInkmindApi.editor.writeFile).not.toHaveBeenCalled()
      })

      it('mind 格式：补 .mind 扩展名并写入思维导图骨架（根标题取文件名主体）', async () => {
        const menu = useContextMenu(createMockOptions())
        menu.createDialogParentPath.value = '章纲'

        await menu.confirmCreate({ name: '0002-转折', type: 'file', formatKind: 'mind' })

        expect(mockInkmindApi.editor.createEntry).toHaveBeenCalledWith({ parentPath: '章纲', name: '0002-转折.mind', type: 'file' })
        expect(mockInkmindApi.editor.writeFile).toHaveBeenCalledWith({
          filePath: '章纲/0002-转折.mind',
          content: mindSkeleton.split('{{name}}').join('0002-转折'),
        })
        expect(menu.createDialogVisible.value).toBe(false)
      })

      it('骨架写入失败：回滚刚建的空文件，不留「已存在 + 创建失败」', async () => {
        mockInkmindApi.editor.writeFile.mockRejectedValueOnce(new Error('磁盘满'))
        // 回滚本身也失败时只能留痕：原始「骨架写入失败」仍是用户看到的错误
        mockInkmindApi.editor.deleteEntry.mockRejectedValueOnce(new Error('回滚失败'))
        const menu = useContextMenu(createMockOptions())
        menu.createDialogParentPath.value = '章纲'
        menu.createDialogVisible.value = true

        await menu.confirmCreate({ name: '0002-转折', type: 'file', formatKind: 'mind' })

        expect(mockInkmindApi.editor.deleteEntry).toHaveBeenCalledWith({ path: '章纲/0002-转折.mind' })
        expect(menu.createError.value).toBe('磁盘满')
        expect(menu.createDialogVisible.value).toBe(true)
      })

      it('markdown 格式：补 .md 扩展名但骨架为空、不调用 writeFile', async () => {
        const menu = useContextMenu(createMockOptions())
        menu.createDialogParentPath.value = '章纲'

        await menu.confirmCreate({ name: '0003-铺垫', type: 'file', formatKind: 'markdown' })

        expect(formats.markdown.skeleton).toBe('')
        expect(mockInkmindApi.editor.createEntry).toHaveBeenCalledWith({ parentPath: '章纲', name: '0003-铺垫.md', type: 'file' })
        expect(mockInkmindApi.editor.writeFile).not.toHaveBeenCalled()
      })

      it('正文 text 格式：补 .txt 扩展名且骨架为空、不写文件', async () => {
        const menu = useContextMenu(createMockOptions())
        menu.createDialogParentPath.value = '正文'

        await menu.confirmCreate({ name: '0001-开端', type: 'file', formatKind: 'text' })

        expect(mockInkmindApi.editor.createEntry).toHaveBeenCalledWith({ parentPath: '正文', name: '0001-开端.txt', type: 'file' })
        expect(mockInkmindApi.editor.writeFile).not.toHaveBeenCalled()
      })

      it('已带完整后缀（.txt）：选择只是补后缀快捷方式，不再追加', async () => {
        const menu = useContextMenu(createMockOptions())
        menu.createDialogParentPath.value = '正文'

        await menu.confirmCreate({ name: '0001-开端.txt', type: 'file', formatKind: 'text' })

        expect(mockInkmindApi.editor.createEntry).toHaveBeenCalledWith({ parentPath: '正文', name: '0001-开端.txt', type: 'file' })
      })

      it('手写后缀（.tl）以手写格式为准：骨架按时间轴落，不按所选格式落', async () => {
        const menu = useContextMenu(createMockOptions())
        menu.createDialogParentPath.value = '章纲'

        await menu.confirmCreate({ name: '0002-转折.tl', type: 'file', formatKind: 'mind' })

        expect(mockInkmindApi.editor.createEntry).toHaveBeenCalledWith({ parentPath: '章纲', name: '0002-转折.tl', type: 'file' })
        expect(mockInkmindApi.editor.writeFile).toHaveBeenCalledWith({ filePath: '章纲/0002-转折.tl', content: timelineSkeleton })
      })

      it('手写后缀（.md）时按普通文档处理：不写骨架', async () => {
        const menu = useContextMenu(createMockOptions())
        menu.createDialogParentPath.value = '章纲'

        await menu.confirmCreate({ name: '0004-收束.MD', type: 'file', formatKind: 'timeline' })

        expect(mockInkmindApi.editor.createEntry).toHaveBeenCalledWith({ parentPath: '章纲', name: '0004-收束.MD', type: 'file' })
        expect(mockInkmindApi.editor.writeFile).not.toHaveBeenCalled()
      })

      it('正文里手写 .tl：按时间轴格式落骨架（手写后缀优先于目录推荐）', async () => {
        const menu = useContextMenu(createMockOptions())
        menu.createDialogParentPath.value = '正文'

        await menu.confirmCreate({ name: '时间线.tl', type: 'file', formatKind: 'text' })

        expect(mockInkmindApi.editor.createEntry).toHaveBeenCalledWith({ parentPath: '正文', name: '时间线.tl', type: 'file' })
        expect(mockInkmindApi.editor.writeFile).toHaveBeenCalledWith({ filePath: '正文/时间线.tl', content: timelineSkeleton })
      })

      it('未登记后缀（.json）：只建条目、不写任何骨架', async () => {
        const menu = useContextMenu(createMockOptions())
        menu.createDialogParentPath.value = '资料库'

        await menu.confirmCreate({ name: '设定.json', type: 'file', formatKind: 'markdown' })

        expect(mockInkmindApi.editor.createEntry).toHaveBeenCalledWith({ parentPath: '资料库', name: '设定.json', type: 'file' })
        expect(mockInkmindApi.editor.writeFile).not.toHaveBeenCalled()
      })

      it('父目录为根（空串）：filePath 直接用条目名', async () => {
        const menu = useContextMenu(createMockOptions())
        menu.createDialogParentPath.value = ''

        await menu.confirmCreate({ name: 'root.mind', type: 'file', formatKind: 'mind' })

        expect(mockInkmindApi.editor.createEntry).toHaveBeenCalledWith({ parentPath: '', name: 'root.mind', type: 'file' })
        expect(mockInkmindApi.editor.writeFile).toHaveBeenCalledWith({
          filePath: 'root.mind',
          content: mindSkeleton.split('{{name}}').join('root'),
        })
      })

      it('父目录为 "." 时同样视为根', async () => {
        const menu = useContextMenu(createMockOptions())
        menu.createDialogParentPath.value = '.'

        await menu.confirmCreate({ name: 'timeline.tl', type: 'file', formatKind: 'timeline' })

        expect(mockInkmindApi.editor.writeFile).toHaveBeenCalledWith({ filePath: 'timeline.tl', content: timelineSkeleton })
      })

      it('角色设计域选角色卡：骨架写入元数据头部（id/name 取文件名主体）', async () => {
        const menu = useContextMenu(createMockOptions())
        menu.createDialogParentPath.value = '设计/角色设计'

        await menu.confirmCreate({ name: '林潜', type: 'file', formatKind: 'characterCard' })

        expect(mockInkmindApi.editor.createEntry).toHaveBeenCalledWith({ parentPath: '设计/角色设计', name: '林潜.md', type: 'file' })
        expect(mockInkmindApi.editor.writeFile).toHaveBeenCalledWith({
          filePath: '设计/角色设计/林潜.md',
          content: formats.characterCard.skeleton.split('{{name}}').join('林潜'),
        })
      })

      it('createEntry 拒绝时置 createError 且对话框保持打开', async () => {
        const menu = useContextMenu(createMockOptions())
        menu.createDialogParentPath.value = '章纲'
        menu.createDialogVisible.value = true
        mockInkmindApi.editor.createEntry.mockRejectedValueOnce(new Error('名称冲突'))

        await menu.confirmCreate({ name: '0002-转折', type: 'file', formatKind: 'mind' })

        expect(menu.createError.value).toBe('名称冲突')
        expect(menu.createDialogVisible.value).toBe(true)
        expect(mockInkmindApi.editor.writeFile).not.toHaveBeenCalled()
        expect(menu.createSubmitting.value).toBe(false)
      })
    })

    describe('confirmRename 无挂起 Promise 守卫', () => {
      it('合法名称但无挂起重命名对象时直接忽略，不置提交态、不调 IPC', () => {
        const menu = useContextMenu(createMockOptions())

        menu.renameInput.value = 'legal.md'
        menu.confirmRename()

        // 校验通过（错误清空）但因无挂起 Promise 直接返回：提交态不被卡死
        expect(menu.renameError.value).toBe('')
        expect(menu.renameSubmitting.value).toBe(false)
        expect(menu.renameDialogVisible.value).toBe(false)
        expect(mockInkmindApi.editor.renameEntry).not.toHaveBeenCalled()
      })
    })
  })
})