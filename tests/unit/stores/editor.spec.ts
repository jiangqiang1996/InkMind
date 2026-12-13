/**
 * 02-editor Pinia store 单元测试
 *
 * 覆盖设计用例（unit 层）：
 * - TC-02-SC1-001：文件树正常加载（store 层 fileTreeStatus=loaded）
 * - TC-02-SC1-003：文件树加载失败（store 层错误处理）
 * - TC-02-SC3-001：点击文件打开新 Tab
 * - TC-02-SC3-002：已打开文件聚焦已有 Tab
 * - TC-02-SC3-004：关闭 Tab
 * - TC-02-SC3-007：关闭最后一个 Tab 空状态
 * - TC-02-SC3-010：切换 Tab 时编辑器内容保持
 * - TC-02-SC4-001：编辑触发实时保存（setTabContent 标记 dirty）
 * - TC-02-SC4-002：保存期间继续输入回退 dirty
 * - TC-02-SC4-007：保存成功后 saved→clean 状态重置
 * - TC-02-SC5-003：文件类型与编辑器映射（.md → markdown, .txt → txt）
 * - TC-02-SC6-002：diff 审阅——编辑区分屏对比由 EditorLayout 审阅态驱动，属组件层覆盖，本文件不测
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useEditorStore } from '../../../src/renderer/stores/editor'
import type { FileTreeNodeData } from '../../../src/shared/types'

/** 构造测试用文件节点 */
function makeFileNode(name: string, path: string): FileTreeNodeData {
  return { type: 'file', name, path }
}

/** 构造测试用目录节点 */
function makeDirNode(name: string, path: string, children: FileTreeNodeData[] = []): FileTreeNodeData {
  return { type: 'directory', name, path, children }
}

/** 与 window.inkmind.editor 对应的 IPC mock 方法集合（仅保留本文件用例实际触达的方法） */
type EditorIpcMock = {
  readTree: Mock
}

/** 设置 window.inkmind IPC mock */
function setupInkmindMock(editorMock: Partial<EditorIpcMock> = {}): EditorIpcMock {
  const defaultMock: EditorIpcMock = {
    readTree: vi.fn(),
  }
  const editor = { ...defaultMock, ...editorMock }
  // stubGlobal 与 afterEach 的 unstubAllGlobals 配对，避免伪造 window 泄漏到后续用例/文件
  vi.stubGlobal('window', { inkmind: { editor } })
  return editor
}

describe('02-editor store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('TC-02-SC1-001：文件树正常加载', () => {
    it('loadFileTree 成功时设置 fileTree 并将 fileTreeStatus 转为 loaded', async () => {
      const tree = [
        makeDirNode('设计', '设计'),
        makeDirNode('正文', '正文'),
        makeFileNode('AGENTS.md', 'AGENTS.md'),
      ]
      const ed = setupInkmindMock({
        readTree: vi.fn().mockResolvedValue({ tree }),
      })
      const store = useEditorStore()

      await store.loadFileTree()

      // 目标小说由 IPC sender 窗口归属唯一裁决，payload 无 novelId
      expect(ed.readTree).toHaveBeenCalledWith()
      expect(store.fileTree).toHaveLength(3)
      expect(store.fileTreeStatus).toBe('loaded')
    })
  })

  describe('TC-02-SC1-003：文件树加载失败', () => {
    it('loadFileTree IPC 失败时 fileTreeStatus 转为 error 并设置错误信息', async () => {
      setupInkmindMock({
        readTree: vi.fn().mockRejectedValue(new Error('EFS_IO: 文件树加载失败')),
      })
      const store = useEditorStore()

      await store.loadFileTree()

      expect(store.fileTreeStatus).toBe('error')
      expect(store.fileTreeError).toContain('EFS_IO')
    })
  })

  describe('后台静默刷新（保存文件时目录树不闪烁）', () => {
    it('silent 刷新不经过 loading 态，目录树保持挂载', async () => {
      const tree = [makeDirNode('正文', '正文', [makeFileNode('第一章.txt', '正文/第一章.txt')])]
      setupInkmindMock({ readTree: vi.fn().mockResolvedValue({ tree }) })
      const store = useEditorStore()
      await store.loadFileTree()
      expect(store.fileTreeStatus).toBe('loaded')

      const statuses: string[] = []
      store.$subscribe(() => statuses.push(store.fileTreeStatus))
      await store.loadFileTree(true)

      expect(store.fileTreeStatus).toBe('loaded')
      expect(statuses).not.toContain('loading')
    })

    it('silent 刷新失败时保留已加载的树，不切换为 error', async () => {
      const tree = [makeDirNode('正文', '正文')]
      const ed = setupInkmindMock({ readTree: vi.fn().mockResolvedValue({ tree }) })
      const store = useEditorStore()
      await store.loadFileTree()

      ed.readTree.mockRejectedValueOnce(new Error('EFS_IO: 读取失败'))
      await store.loadFileTree(true)

      expect(store.fileTreeStatus).toBe('loaded')
      expect(store.fileTree).toHaveLength(1)
    })
  })

  describe('TC-02-SC3-001：点击文件打开新 Tab', () => {
    it('openTab 对未打开的文件创建新 Tab 并激活', () => {
      const store = useEditorStore()
      const node = makeFileNode('总纲.md', '总纲/00-总纲.md')

      store.openTab(node)

      expect(store.tabs).toHaveLength(1)
      expect(store.tabs[0].name).toBe('总纲.md')
      expect(store.tabs[0].path).toBe('总纲/00-总纲.md')
      expect(store.activeTabId).toBe('总纲/00-总纲.md')
      expect(store.tabs[0].dirty).toBe(false)
    })

    it('openTab 后 editorContents 初始化为 clean 状态', () => {
      const store = useEditorStore()
      const node = makeFileNode('test.md', '设计/test.md')

      store.openTab(node)

      const tabId = store.tabs[0].id
      expect(store.editorContents[tabId]).toBeDefined()
      expect(store.editorContents[tabId].content).toBe('')
      expect(store.editorContents[tabId].saveState).toBe('clean')
    })
  })

  describe('TC-02-SC3-002：已打开文件聚焦已有 Tab', () => {
    it('openTab 对已打开的文件不创建新 Tab 仅切换激活', () => {
      const store = useEditorStore()
      const node = makeFileNode('test.md', '设计/test.md')

      store.openTab(node)
      store.openTab(node)

      expect(store.tabs).toHaveLength(1)
      expect(store.activeTabId).toBe('设计/test.md')
    })
  })

  describe('TC-02-SC3-004：关闭 Tab', () => {
    it('closeTab 关闭非最后一个 Tab 时激活切换到相邻 Tab', () => {
      const store = useEditorStore()
      store.openTab(makeFileNode('a.md', '设计/a.md'))
      store.openTab(makeFileNode('b.md', '设计/b.md'))

      expect(store.tabs).toHaveLength(2)

      store.closeTab('设计/b.md')

      expect(store.tabs).toHaveLength(1)
      expect(store.activeTabId).toBe('设计/a.md')
    })
  })

  describe('TC-02-SC3-007：关闭最后一个 Tab 空状态', () => {
    it('closeTab 关闭唯一 Tab 时 tabs 为空且 activeTabId 为 null', () => {
      const store = useEditorStore()
      store.openTab(makeFileNode('only.md', '设计/only.md'))

      store.closeTab('设计/only.md')

      expect(store.tabs).toHaveLength(0)
      expect(store.activeTabId).toBeNull()
    })
  })

  describe('TC-02-SC3-010：切换 Tab 时编辑器内容保持', () => {
    // 说明：store 无独立「切换 Tab」动作（仅暴露 activeTabId ref），本用例钉住数据模型
    // 不变式——editorContents 按 tabId 独立存储，activeTabId 变化不触碰内容
    it('切换 Tab 后原 Tab 内容保持不变', () => {
      const store = useEditorStore()
      store.openTab(makeFileNode('a.md', '设计/a.md'))
      store.openTab(makeFileNode('b.md', '设计/b.md'))

      store.setTabContent('设计/a.md', 'Tab A 的内容')
      store.activeTabId = '设计/b.md'
      store.activeTabId = '设计/a.md'

      expect(store.editorContents['设计/a.md'].content).toBe('Tab A 的内容')
    })
  })

  describe('TC-02-SC4-001：编辑触发实时保存（setTabContent 标记 dirty）', () => {
    it('setTabContent 更新内容并将 saveState 标记为 dirty', () => {
      const store = useEditorStore()
      store.openTab(makeFileNode('test.md', '设计/test.md'))

      store.setTabContent('设计/test.md', '新内容')

      expect(store.editorContents['设计/test.md'].content).toBe('新内容')
      expect(store.editorContents['设计/test.md'].saveState).toBe('dirty')
      // syncTabDirty 联动：saveState 为 dirty 时 tab 角标 dirty 翻转为 true
      expect(store.tabs[0].dirty).toBe(true)
    })
  })

  describe('TC-02-SC4-002：保存期间继续输入回退 dirty', () => {
    it('saving 状态下 setTabContent 回退为 dirty', () => {
      const store = useEditorStore()
      store.openTab(makeFileNode('test.md', '设计/test.md'))
      store.setTabSaveState('设计/test.md', 'saving')

      store.setTabContent('设计/test.md', '继续输入')

      expect(store.editorContents['设计/test.md'].saveState).toBe('dirty')
      expect(store.editorContents['设计/test.md'].content).toBe('继续输入')
      expect(store.tabs[0].dirty).toBe(true)
    })
  })

  describe('TC-02-SC4-007：保存成功后 saved→clean 状态重置', () => {
    it('setTabSaveState 从 saving 转为 saved 再转为 clean', () => {
      const store = useEditorStore()
      store.openTab(makeFileNode('test.md', '设计/test.md'))
      store.setTabSaveState('设计/test.md', 'saving')

      store.setTabSaveState('设计/test.md', 'saved')
      expect(store.editorContents['设计/test.md'].saveState).toBe('saved')
      // syncTabDirty 归约：saved/clean 不属于 dirty||saving，角标复位
      expect(store.tabs[0].dirty).toBe(false)

      store.setTabSaveState('设计/test.md', 'clean')
      expect(store.editorContents['设计/test.md'].saveState).toBe('clean')
    })
  })

  describe('TC-02-SC5-003：文件类型与编辑器映射', () => {
    it('.md 文件 fileType 为 markdown', () => {
      const store = useEditorStore()
      store.openTab(makeFileNode('总纲.md', '总纲/00-总纲.md'))

      expect(store.tabs[0].fileType).toBe('markdown')
    })

    it('.txt 文件 fileType 为 txt', () => {
      const store = useEditorStore()
      store.openTab(makeFileNode('章1.txt', '正文/卷1/章1.txt'))

      expect(store.tabs[0].fileType).toBe('txt')
    })
  })


  describe('closeTab 边界：关闭不存在的 Tab', () => {
    it('closeTab 对不存在的 tabId 不做任何操作', () => {
      const store = useEditorStore()
      store.openTab(makeFileNode('a.md', '设计/a.md'))

      store.closeTab('设计/nonexistent.md')

      expect(store.tabs).toHaveLength(1)
      expect(store.activeTabId).toBe('设计/a.md')
    })
  })

  describe('setTabContent 边界：创建新条目', () => {
    it('setTabContent 对不存在的 editorContents 创建新条目', () => {
      const store = useEditorStore()

      store.setTabContent('设计/newfile.md', '新内容')

      expect(store.editorContents['设计/newfile.md']).toBeDefined()
      expect(store.editorContents['设计/newfile.md'].content).toBe('新内容')
      expect(store.editorContents['设计/newfile.md'].saveState).toBe('dirty')
    })
  })

  describe('setTabContent 边界：markDirty=false', () => {
    it('setTabContent 传入 markDirty=false 时不标记 dirty', () => {
      const store = useEditorStore()
      store.openTab(makeFileNode('test.md', '设计/test.md'))

      store.setTabContent('设计/test.md', '加载的内容', false)

      expect(store.editorContents['设计/test.md'].content).toBe('加载的内容')
      expect(store.editorContents['设计/test.md'].saveState).toBe('clean')
    })
  })

  describe('setTabSaveState 边界：不存在的 Tab', () => {
    it('setTabSaveState 对不存在的 tabId 不做任何操作', () => {
      const store = useEditorStore()

      store.setTabSaveState('设计/nonexistent.md', 'saving')

      expect(store.editorContents['设计/nonexistent.md']).toBeUndefined()
    })
  })

  describe('mergeExpandedState：树刷新时保留展开状态', () => {
    it('加载新树时保留已展开目录的展开状态', async () => {
      const oldTree = [
        makeDirNode('正文', '正文', [
          makeFileNode('ch1.md', '正文/ch1.md'),
        ]),
      ]
      oldTree[0].expanded = true

      setupInkmindMock({
        readTree: vi.fn().mockResolvedValue({ tree: oldTree }),
      })
      const store = useEditorStore()
      await store.loadFileTree()

      // 现在加载新树（相同结构但 expanded 为 false）
      const newTree = [
        makeDirNode('正文', '正文', [
          makeFileNode('ch1.md', '正文/ch1.md'),
          makeFileNode('ch2.md', '正文/ch2.md'),
        ]),
      ]
      setupInkmindMock({
        readTree: vi.fn().mockResolvedValue({ tree: newTree }),
      })
      await store.loadFileTree()

      // 正文目录应该保持展开状态
      const bodyDir = store.fileTree.find(n => n.path === '正文')
      expect(bodyDir).toBeDefined()
      expect(bodyDir!.expanded).toBe(true)
    })
  })

  describe('openTab 边界', () => {
    it('目录节点不打开 Tab', () => {
      const store = useEditorStore()
      const dirNode = makeDirNode('设计', '设计')
      store.openTab(dirNode)
      expect(store.tabs).toHaveLength(0)
      expect(store.activeTabId).toBeNull()
    })
  })

  describe('reorderTabs：拖拽排序', () => {
    it('将 Tab 从位置0拖到位置2（插到 c 之前）', () => {
      const store = useEditorStore()
      store.openTab(makeFileNode('a.md', '设计/a.md'))
      store.openTab(makeFileNode('b.md', '设计/b.md'))
      store.openTab(makeFileNode('c.md', '设计/c.md'))

      store.reorderTabs('设计/a.md', '设计/c.md')

      expect(store.tabs[0].id).toBe('设计/b.md')
      expect(store.tabs[1].id).toBe('设计/a.md')
      expect(store.tabs[2].id).toBe('设计/c.md')
    })

    it('无效的 fromId 不执行任何操作', () => {
      const store = useEditorStore()
      store.openTab(makeFileNode('a.md', '设计/a.md'))

      store.reorderTabs('设计/nonexistent.md', '设计/a.md')

      expect(store.tabs).toHaveLength(1)
      expect(store.tabs[0].id).toBe('设计/a.md')
    })

    it('无效的 toId 不执行任何操作', () => {
      const store = useEditorStore()
      store.openTab(makeFileNode('a.md', '设计/a.md'))

      store.reorderTabs('设计/a.md', '设计/nonexistent.md')

      expect(store.tabs).toHaveLength(1)
      expect(store.tabs[0].id).toBe('设计/a.md')
    })

    it('fromId 等于 toId 不执行任何操作', () => {
      const store = useEditorStore()
      store.openTab(makeFileNode('a.md', '设计/a.md'))
      store.openTab(makeFileNode('b.md', '设计/b.md'))

      store.reorderTabs('设计/a.md', '设计/a.md')

      expect(store.tabs[0].id).toBe('设计/a.md')
      expect(store.tabs[1].id).toBe('设计/b.md')
    })
  })

  /**
   * 写前比较（CAS）的基准：每个标签「最后已知在磁盘上」的内容。
   * 自动保存的防抖窗口里外部改了同一文件时，主侧靠这个基准拒写（不覆盖外部的新内容）。
   */
  describe('磁盘事实（CAS 基准）', () => {
    it('未记录时无基准（写盘不做比较，不阻塞首次落盘）', () => {
      const store = useEditorStore()
      store.openTab(makeFileNode('a.md', '设计/a.md'))
      expect(store.tabDiskContent('设计/a.md')).toBeUndefined()
    })

    it('记录后可取回（写盘带这个基准）', () => {
      const store = useEditorStore()
      store.openTab(makeFileNode('a.md', '设计/a.md'))
      store.setTabDiskContent('设计/a.md', '磁盘上的内容')
      expect(store.tabDiskContent('设计/a.md')).toBe('磁盘上的内容')
    })

    it('显式抹掉基准（磁盘读不到时不做比较，别把「文件没了」误报成「被改过」）', () => {
      const store = useEditorStore()
      store.openTab(makeFileNode('a.md', '设计/a.md'))
      store.setTabDiskContent('设计/a.md', '磁盘上的内容')
      store.setTabDiskContent('设计/a.md', undefined)
      expect(store.tabDiskContent('设计/a.md')).toBeUndefined()
    })

    it('编辑内容不改基准（基准只跟磁盘走）', () => {
      const store = useEditorStore()
      store.openTab(makeFileNode('a.md', '设计/a.md'))
      store.setTabDiskContent('设计/a.md', '磁盘上的内容')
      store.setTabContent('设计/a.md', '用户改的内容')
      expect(store.tabDiskContent('设计/a.md')).toBe('磁盘上的内容')
    })

    it('改名/移动后基准随标签键迁移（丢了基准就等于放弃了写前比较）', () => {
      const store = useEditorStore()
      store.openTab(makeFileNode('a.md', '设计/a.md'))
      store.setTabDiskContent('设计/a.md', '磁盘上的内容')
      store.remapTabPath('设计/a.md', '设计/b.md', false)
      expect(store.tabDiskContent('设计/a.md')).toBeUndefined()
      expect(store.tabDiskContent('设计/b.md')).toBe('磁盘上的内容')
    })

    it('关闭标签后基准一并清掉（不留下悬挂事实）', () => {
      const store = useEditorStore()
      store.openTab(makeFileNode('a.md', '设计/a.md'))
      store.setTabDiskContent('设计/a.md', '磁盘上的内容')
      store.closeTab('设计/a.md')
      expect(store.tabDiskContent('设计/a.md')).toBeUndefined()
    })
  })

})
