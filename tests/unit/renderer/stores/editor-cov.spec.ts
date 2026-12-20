/**
 * editor store 覆盖率补齐测试
 *
 * 只补既有 spec（editor.spec.ts / editor-extra.spec.ts / editor-image-tab.spec.ts）未覆盖的路径：
 * - loadFileTree 并发竞态（过期成功/过期失败被版本守卫作废）
 * - mergeExpandedState 防御分支（新树自带 expanded、目录无 children）
 * - 标签固定/取消固定（toggleTabPin/isPinned/moveToPinnedBoundary）与固定区拖拽守卫
 * - remapTabPath 全分支（文件改名、目录迁移、diff 标签、目标 id 冲突、图片标签无缓冲、尾斜杠兜底名）
 * - openDiffTab 创建/同 id 去重激活
 * - setTabContent 新建条目且 markDirty=false
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useEditorStore } from '@/renderer/stores/editor'
import type { FileTreeNodeData } from '@shared/types'

function mkFile(path: string): FileTreeNodeData {
  return { type: 'file', name: path.split('/').pop() || path, path }
}

function mkDir(path: string, children?: FileTreeNodeData[], expanded = false): FileTreeNodeData {
  return children === undefined
    ? { type: 'directory', name: path.split('/').pop() || path, path, expanded }
    : { type: 'directory', name: path.split('/').pop() || path, path, children, expanded }
}

describe('editor store — 覆盖率补齐', () => {
  let readTree: Mock

  beforeEach(() => {
    setActivePinia(createPinia())
    readTree = vi.fn()
    // stubGlobal 与 afterEach 的 unstubAllGlobals 配对，避免伪造 window 泄漏到后续用例/文件
    vi.stubGlobal('window', { inkmind: { editor: { readTree } } })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  // ── loadFileTree 并发竞态（版本守卫） ─────────────────────────────────

  it('loadFileTree：过期的成功响应被版本守卫作废，返回 false 且不覆盖新树', async () => {
    const treeA = [mkFile('a.md')]
    const treeB = [mkFile('b.md')]
    const first = Promise.withResolvers<{ tree: FileTreeNodeData[] }>()
    readTree.mockImplementationOnce(() => first.promise)
    readTree.mockResolvedValueOnce({ tree: treeB })

    const store = useEditorStore()
    const p1 = store.loadFileTree()
    const p2 = store.loadFileTree()
    await p2
    expect(store.fileTree.map(n => n.path)).toEqual(['b.md'])

    // 迟到的旧请求成功响应：版本失配 → 丢弃，树保持新请求结果
    first.resolve({ tree: treeA })
    await expect(p1).resolves.toBe(false)
    expect(store.fileTree.map(n => n.path)).toEqual(['b.md'])
    expect(store.fileTreeStatus).toBe('loaded')
  })

  it('loadFileTree：过期的失败响应被版本守卫作废，不污染错误状态', async () => {
    const first = Promise.withResolvers<{ tree: FileTreeNodeData[] }>()
    readTree.mockImplementationOnce(() => first.promise)
    readTree.mockResolvedValueOnce({ tree: [mkFile('b.md')] })

    const store = useEditorStore()
    const p1 = store.loadFileTree()
    const p2 = store.loadFileTree()
    await p2
    expect(store.fileTreeStatus).toBe('loaded')

    // 迟到的旧请求失败：版本失配 → 静默返回 false，不写 fileTreeError、不切 error 态
    first.reject(new Error('过期失败'))
    await expect(p1).resolves.toBe(false)
    expect(store.fileTreeStatus).toBe('loaded')
    expect(store.fileTreeError).toBe('')
  })

  // ── mergeExpandedState 防御分支 ───────────────────────────────────────

  it('loadFileTree：新树目录自带 expanded 时保留（防御后端契约变化），无 children 目录原样透传', async () => {
    readTree.mockResolvedValueOnce({
      tree: [
        mkDir('正文', [mkFile('正文/a.md')]),
        mkDir('设定'), // 无 children 字段
      ],
    })
    const store = useEditorStore()
    await store.loadFileTree()
    // 用户展开「正文」（旧树记忆来源）
    store.fileTree[0].expanded = true

    readTree.mockResolvedValueOnce({
      tree: [
        mkDir('正文', [mkFile('正文/a.md'), mkFile('正文/b.md')]),
        mkDir('设定'),
        mkDir('资料', [], true), // 新树自带 expanded:true（不在旧树展开集）
      ],
    })
    await store.loadFileTree()

    const byPath = Object.fromEntries(store.fileTree.map(n => [n.path, n]))
    // 旧树记忆优先：正文保持展开
    expect(byPath['正文'].expanded).toBe(true)
    // 无 children 的目录：children 保持 undefined（不被强塞空数组）
    expect(byPath['设定'].children).toBeUndefined()
    expect(byPath['设定'].expanded).toBe(false)
    // 新树自带 expanded:true：`|| n.expanded` 防御分支生效
    expect(byPath['资料'].expanded).toBe(true)
    expect(byPath['资料'].children).toEqual([])
  })

  // ── 标签固定：toggleTabPin / isPinned / moveToPinnedBoundary ──────────

  it('toggleTabPin：固定后标签排到最前，isPinned 反映固定态；关闭固定标签时同步清除固定记录', () => {
    const store = useEditorStore()
    store.openTab(mkFile('a.md'))
    store.openTab(mkFile('b.md'))
    store.openTab(mkFile('c.md'))

    store.toggleTabPin('c.md')

    expect(store.tabs.map(t => t.path)).toEqual(['c.md', 'a.md', 'b.md'])
    expect(store.isPinned('c.md')).toBe(true)
    expect(store.isPinned('a.md')).toBe(false)

    // 关闭固定标签：pinnedIds 同步回收，不留幽灵键
    store.closeTab('c.md')
    expect(store.isPinned('c.md')).toBe(false)
    // 关闭首位标签后激活回退到新首位
    expect(store.activeTabId).toBe('a.md')
  })

  it('toggleTabPin：多个固定标签维护「固定在前」不变式，取消固定移到固定区末尾', () => {
    const store = useEditorStore()
    store.openTab(mkFile('a.md'))
    store.openTab(mkFile('b.md'))
    store.openTab(mkFile('c.md'))

    store.toggleTabPin('c.md')
    expect(store.tabs.map(t => t.path)).toEqual(['c.md', 'a.md', 'b.md'])

    // 第二个固定标签排到固定区末尾（第一个固定标签之后、未固定区之前）
    store.toggleTabPin('b.md')
    expect(store.tabs.map(t => t.path)).toEqual(['c.md', 'b.md', 'a.md'])

    // 取消固定 c：c 移到剩余固定标签 b 之后（未固定区之首），不留滞在固定区中间
    store.toggleTabPin('c.md')
    expect(store.tabs.map(t => t.path)).toEqual(['b.md', 'c.md', 'a.md'])
    expect(store.isPinned('c.md')).toBe(false)
    expect(store.isPinned('b.md')).toBe(true)
  })

  it('toggleTabPin：全部标签固定/依次取消固定时边界移动仍稳定（扫描至列表末尾）', () => {
    const store = useEditorStore()
    store.openTab(mkFile('a.md'))
    store.openTab(mkFile('b.md'))

    store.toggleTabPin('a.md')
    store.toggleTabPin('b.md')
    // 全固定：b 移到固定区末尾（即 a 之后），扫描无未固定标签也不越界
    expect(store.tabs.map(t => t.path)).toEqual(['a.md', 'b.md'])
    expect(store.isPinned('a.md')).toBe(true)
    expect(store.isPinned('b.md')).toBe(true)

    store.toggleTabPin('a.md')
    // 取消固定 a：移到唯一固定标签 b 之后
    expect(store.tabs.map(t => t.path)).toEqual(['b.md', 'a.md'])
    expect(store.isPinned('a.md')).toBe(false)
  })

  it('toggleTabPin：diff 标签不参与固定（无磁盘文件，固定无意义）', () => {
    const store = useEditorStore()
    store.openTab(mkFile('a.md'))
    store.openDiffTab({ id: 'diff:proposal:1', name: '提案对比', path: 'a.md' })

    store.toggleTabPin('diff:proposal:1')

    expect(store.isPinned('diff:proposal:1')).toBe(false)
    expect(store.tabs.map(t => t.id)).toEqual(['a.md', 'diff:proposal:1'])
  })

  it('toggleTabPin：标签不存在时列表原样不动（不抛错、不重排）', () => {
    const store = useEditorStore()
    store.openTab(mkFile('a.md'))

    store.toggleTabPin('不存在.md')

    expect(store.tabs.map(t => t.path)).toEqual(['a.md'])
  })

  // ── reorderTabs 固定区守卫 ────────────────────────────────────────────

  it('reorderTabs：固定与未固定标签不可互相穿插，同区可自由拖拽', () => {
    const store = useEditorStore()
    store.openTab(mkFile('a.md'))
    store.openTab(mkFile('b.md'))
    store.toggleTabPin('a.md')

    // 固定 → 未固定：拒绝
    store.reorderTabs('a.md', 'b.md')
    expect(store.tabs.map(t => t.path)).toEqual(['a.md', 'b.md'])
    // 未固定 → 固定：拒绝
    store.reorderTabs('b.md', 'a.md')
    expect(store.tabs.map(t => t.path)).toEqual(['a.md', 'b.md'])

    // 同为固定：允许（拖到目标之前）
    store.toggleTabPin('b.md')
    expect(store.tabs.map(t => t.path)).toEqual(['a.md', 'b.md'])
    store.reorderTabs('b.md', 'a.md')
    expect(store.tabs.map(t => t.path)).toEqual(['b.md', 'a.md'])
  })

  // ── remapTabPath ──────────────────────────────────────────────────────

  it('remapTabPath：文件改名迁移标签 id/路径/名称、激活态、固定记录与编辑缓冲', () => {
    const store = useEditorStore()
    store.openTab(mkFile('设计/old.md'))
    store.setTabContent('设计/old.md', '正文内容')
    store.toggleTabPin('设计/old.md')
    store.openTab(mkFile('设计/other.md'))
    store.activeTabId = '设计/old.md'

    store.remapTabPath('设计/old.md', '设计/new.md', false)

    const tab = store.tabs.find(t => t.path === '设计/new.md')
    expect(tab).toBeDefined()
    expect(tab!.id).toBe('设计/new.md')
    expect(tab!.name).toBe('new.md')
    // 激活态跟随换键
    expect(store.activeTabId).toBe('设计/new.md')
    // 固定记录换键：旧键消失、新键生效
    expect(store.isPinned('设计/old.md')).toBe(false)
    expect(store.isPinned('设计/new.md')).toBe(true)
    // 编辑缓冲整体迁移（dirty 状态不丢），旧键删除
    expect(store.editorContents['设计/new.md']).toEqual({ content: '正文内容', saveState: 'dirty' })
    expect(store.editorContents['设计/old.md']).toBeUndefined()
    // 无关标签不受影响
    expect(store.tabs.find(t => t.path === '设计/other.md')).toBeDefined()
  })

  it('remapTabPath：图片标签改名为文本后缀后转回可编辑文件标签', () => {
    const store = useEditorStore()
    store.openImageTab({ path: '设计/封面设计/封面.png', name: '封面.png' })
    const converted = store.remapTabPath('设计/封面设计/封面.png', '设计/封面设计/封面.md', false)

    const tab = store.tabs.find(t => t.path === '设计/封面设计/封面.md')
    expect(tab).toBeDefined()
    expect(tab!.kind).toBeUndefined()
    expect(tab!.fileType).toBe('markdown')
    // 转回文本标签后必须有可写缓冲（否则编辑器打开会停在图片预览）
    expect(store.editorContents['设计/封面设计/封面.md']).toEqual({ content: '', saveState: 'clean' })
    // 返回转换清单：图片标签从不持有缓冲与 CAS 基准，宿主须对清单内标签读盘回填
    expect(converted).toEqual(['设计/封面设计/封面.md'])
  })

  it('remapTabPath：文本标签改扩展名同步 fileType；改为图片后缀转成图片标签并清掉文本缓冲', () => {
    const store = useEditorStore()
    store.openTab(mkFile('笔记.md'))
    store.setTabContent('笔记.md', '# 笔记')
    store.remapTabPath('笔记.md', '笔记.json', false)
    expect(store.tabs.find(t => t.id === '笔记.json')?.fileType).toBe('json')
    expect(store.editorContents['笔记.json']?.content).toBe('# 笔记')

    store.remapTabPath('笔记.json', '封面.png', false)
    const imageTab = store.tabs.find(t => t.id === '封面.png')
    expect(imageTab?.kind).toBe('image')
    expect(imageTab?.fileType).toBe('txt')
    expect(store.editorContents['封面.png']).toBeUndefined()
    expect(store.diskContents['封面.png']).toBeUndefined()
  })

  it('remapTabPath：目录迁移带动其下所有文件标签，前缀不匹配的标签不动', () => {
    const store = useEditorStore()
    store.openTab(mkFile('dir/a.md'))
    store.setTabContent('dir/a.md', 'A 内容')
    store.openTab(mkFile('dir/b.md'))
    store.openTab(mkFile('other/c.md'))
    store.activeTabId = 'other/c.md'

    store.remapTabPath('dir', 'dir2', true)

    expect(store.tabs.map(t => t.path)).toEqual(['dir2/a.md', 'dir2/b.md', 'other/c.md'])
    expect(store.tabs[0].name).toBe('a.md')
    expect(store.tabs[1].name).toBe('b.md')
    // 非激活标签改名：activeTabId 不受牵连
    expect(store.activeTabId).toBe('other/c.md')
    // 缓冲随子标签迁移
    expect(store.editorContents['dir2/a.md'].content).toBe('A 内容')
    expect(store.editorContents['dir/a.md']).toBeUndefined()
  })

  it('remapTabPath：isDirectory=false 不做前缀迁移；isDirectory=true 但新旧路径相同视为无操作', () => {
    const store = useEditorStore()
    store.openTab(mkFile('dir/a.md'))

    // 文件语义：'dir' 不是任何标签的完整路径 → 子标签不迁移
    store.remapTabPath('dir', 'dir2', false)
    expect(store.tabs.map(t => t.path)).toEqual(['dir/a.md'])

    // 目录语义但路径未变（oldPath === newPath）→ 不触发前缀迁移
    store.remapTabPath('dir', 'dir', true)
    expect(store.tabs.map(t => t.path)).toEqual(['dir/a.md'])
  })

  it('remapTabPath：diff 标签只更新 path/name，合成 id 与激活态保持不变', () => {
    const store = useEditorStore()
    store.openTab(mkFile('a.md'))
    store.openDiffTab({ id: 'diff:proposal:1', name: '旧名', path: '设计/old.md' })
    store.activeTabId = 'a.md'

    store.remapTabPath('设计/old.md', '设计/new.md', false)

    const diffTab = store.tabs.find(t => t.id === 'diff:proposal:1')
    expect(diffTab).toBeDefined()
    expect(diffTab!.path).toBe('设计/new.md')
    expect(diffTab!.name).toBe('new.md')
    expect(diffTab!.kind).toBe('diff')
    // 合成 id 未被覆写为路径，activeTabId 不受影响
    expect(store.activeTabId).toBe('a.md')
  })

  it('remapTabPath：目标 id 已被其他标签占用时关闭来源标签（杜绝双标签同 id）', () => {
    const store = useEditorStore()
    store.openTab(mkFile('a.md'))
    store.setTabContent('a.md', 'A 内容')
    store.openTab(mkFile('b.md'))

    store.remapTabPath('a.md', 'b.md', false)

    // 来源标签被关闭（其旧路径磁盘实体已消失），占用标签承接该文件
    expect(store.tabs.map(t => t.id)).toEqual(['b.md'])
    expect(store.editorContents['a.md']).toBeUndefined()
    expect(store.activeTabId).toBe('b.md')
  })

  it('remapTabPath：图片标签无编辑缓冲，改名不凭空创建 editorContents 条目', () => {
    const store = useEditorStore()
    store.openImageTab({ path: 'img/a.png', name: 'a.png' })

    store.remapTabPath('img/a.png', 'img/b.png', false)

    expect(store.tabs.map(t => t.id)).toEqual(['img/b.png'])
    expect(store.tabs[0].name).toBe('b.png')
    expect(store.activeTabId).toBe('img/b.png')
    expect(Object.keys(store.editorContents)).toEqual([])
  })

  it('remapTabPath：新路径以斜杠结尾（basename 为空）时名称回退为完整路径', () => {
    const store = useEditorStore()
    store.openTab(mkFile('x.md'))
    store.openDiffTab({ id: 'diff:1', name: '旧名', path: 'y.md' })

    store.remapTabPath('x.md', '目录/', false)
    store.remapTabPath('y.md', 'y2/', false)

    expect(store.tabs.find(t => t.id === '目录/')!.name).toBe('目录/')
    expect(store.tabs.find(t => t.id === 'diff:1')!.name).toBe('y2/')
  })

  // ── openDiffTab ───────────────────────────────────────────────────────

  it('openDiffTab：创建 kind=diff 标签并激活，不建 editorContents；同 id 重复打开只激活不重建', () => {
    const store = useEditorStore()
    store.openTab(mkFile('a.md'))

    store.openDiffTab({ id: 'diff:proposal:1', name: '提案对比', path: 'a.md' })

    expect(store.tabs).toHaveLength(2)
    const diffTab = store.tabs[1]
    expect(diffTab).toMatchObject({ id: 'diff:proposal:1', name: '提案对比', path: 'a.md', fileType: 'markdown', dirty: false, kind: 'diff' })
    expect(store.activeTabId).toBe('diff:proposal:1')
    // diff 标签无文本缓冲
    expect(store.editorContents['diff:proposal:1']).toBeUndefined()

    // 切走后同 id 重开：仅激活既有标签，name/path 不被新参数重建
    store.activeTabId = 'a.md'
    store.openDiffTab({ id: 'diff:proposal:1', name: '新名', path: 'other.md' })
    expect(store.tabs).toHaveLength(2)
    expect(store.activeTabId).toBe('diff:proposal:1')
    expect(store.tabs[1].name).toBe('提案对比')
    expect(store.tabs[1].path).toBe('a.md')
  })

  it('activeFilePath：只对可编辑文件标签给出写入目标，视觉标签返回 undefined', () => {
    const store = useEditorStore()
    expect(store.activeFilePath).toBeUndefined()

    store.openTab(mkFile('正文/0001-开端.txt'))
    expect(store.activeFilePath).toBe('正文/0001-开端.txt')

    store.openDiffTab({ id: 'diff:v1', name: '版本对比', path: '正文/0001-开端.txt' })
    expect(store.activeFilePath).toBeUndefined()

    store.activeTabId = '正文/0001-开端.txt'
    expect(store.activeFilePath).toBe('正文/0001-开端.txt')
  })

  // ── setTabContent 新建条目分支 ────────────────────────────────────────

  it('setTabContent：对不存在的条目标记 markDirty=false 时以 clean 状态创建', () => {
    const store = useEditorStore()

    store.setTabContent('新文件.md', '加载的内容', false)

    expect(store.editorContents['新文件.md']).toEqual({ content: '加载的内容', saveState: 'clean' })
  })
})

describe('editor store — 视觉标签宿主守卫（setVisualTabGuard）', () => {
  const logWrite = vi.fn().mockResolvedValue(undefined)
  let readTree: Mock

  beforeEach(() => {
    setActivePinia(createPinia())
    readTree = vi.fn().mockResolvedValue({ tree: [] })
    logWrite.mockClear()
    vi.stubGlobal('window', { inkmind: { editor: { readTree }, log: { write: logWrite } } })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  /** 打开一个文本标签并留有未保存编辑（脏缓冲是守卫要保护的对象） */
  function openDirtyTextTab(store: ReturnType<typeof useEditorStore>, path: string): void {
    store.setTabContent(path, '正文', true)
    store.tabs = [{ id: path, name: path, path, fileType: 'txt', dirty: true, kind: 'text' } as never]
    store.activeTabId = path
  }

  it('activateVisualTab：非视觉标签与未知 id 直接拒绝（不经守卫）', async () => {
    const guard = vi.fn().mockResolvedValue(true)
    const store = useEditorStore()
    store.setVisualTabGuard(guard)
    openDirtyTextTab(store, 'a.md')

    expect(await store.activateVisualTab('a.md')).toBe(false)
    expect(await store.activateVisualTab('不存在的标签')).toBe(false)
    // 直接激活不触发形态切换：守卫未被调用
    expect(guard).not.toHaveBeenCalled()
  })

  it('activateVisualTab：视觉标签经同一守卫裁决后才切换活动 id', async () => {
    const guard = vi.fn().mockResolvedValue(true)
    const store = useEditorStore()
    store.setVisualTabGuard(guard)
    await store.openImageTab({ path: '插图/a.png', name: 'a.png' })
    await store.openImageTab({ path: '插图/b.png', name: 'b.png' })
    // 当前活动的是 b：切到 a 属激活变更，必须过守卫
    expect(store.activeTabId).toBe('插图/b.png')
    guard.mockClear()

    expect(await store.activateVisualTab('插图/a.png')).toBe(true)

    expect(guard).toHaveBeenCalledTimes(1)
    expect(store.activeTabId).toBe('插图/a.png')
  })

  it('activateVisualTab：守卫拒绝时活动标签不变、留痕可事后定位', async () => {
    const guard = vi.fn().mockResolvedValue(true)
    const store = useEditorStore()
    store.setVisualTabGuard(guard)
    await store.openImageTab({ path: '插图/a.png', name: 'a.png' })
    await store.openImageTab({ path: '插图/b.png', name: 'b.png' })
    expect(store.activeTabId).toBe('插图/b.png')
    // 守卫转为拒绝：画布有未保存内容时切走被拦
    guard.mockResolvedValue(false)
    logWrite.mockClear()

    expect(await store.activateVisualTab('插图/a.png')).toBe(false)

    expect(store.activeTabId).toBe('插图/b.png')
    expect(logWrite).toHaveBeenCalledWith('warn', expect.stringContaining('用户取消或保存失败'), 'editor-store')
  })

  it('提交期异常：openVisualTab 兜底留痕并返回 false（标签形态不提交）', async () => {
    const store = useEditorStore()
    store.setVisualTabGuard(vi.fn().mockResolvedValue(true))
    // 让标签集合在提交期读取时抛错：模拟守卫放行后画布集合被外部替换的极端时序。
    // 前两次 find 是切换前的现状读取（不抛），第三次是提交期的当前标签查找（抛）。
    let findCalls = 0
    store.tabs = new Proxy([] as unknown[], {
      get(target, prop, receiver) {
        if (prop === 'find') {
          findCalls += 1
          if (findCalls === 3) throw new Error('提交期集合读取异常')
        }
        return Reflect.get(target, prop, receiver)
      },
    }) as never

    const opened = await store.openImageTab({ path: '插图/x.png', name: 'x.png' })

    expect(opened).toBe(false)
    expect(logWrite).toHaveBeenCalledWith('warn', expect.stringContaining('提交异常，保持原活动标签'), 'editor-store')
  })

  it('激活提交期异常：activateVisualTab 兜底留痕并返回 false', async () => {
    const store = useEditorStore()
    store.setVisualTabGuard(vi.fn().mockResolvedValue(true))
    let findCalls = 0
    const tab = { id: '插图/y.png', name: 'y.png', path: '插图/y.png', fileType: 'txt', dirty: false, kind: 'image' }
    store.tabs = new Proxy([tab] as unknown[], {
      get(target, prop, receiver) {
        if (prop === 'find') {
          findCalls += 1
          // 第一次是 activateVisualTab 自身的存在性查找（放行），
          // 第二次是 transitionVisualTab 的现状读取（抛错 → 激活提交兜底）
          if (findCalls === 2) throw new Error('激活提交期集合读取异常')
        }
        return Reflect.get(target, prop, receiver)
      },
    }) as never
    store.activeTabId = '插图/其它.png'

    const outcome = await store.activateVisualTab('插图/y.png')

    expect(outcome).toBe(false)
    expect(logWrite).toHaveBeenCalledWith('warn', expect.stringContaining('激活提交异常，保持原活动标签'), 'editor-store')
  })
})

describe('editor store — 视觉标签切换的其余拒绝路径', () => {
  const logWrite = vi.fn().mockResolvedValue(undefined)
  let readTree: Mock

  beforeEach(() => {
    setActivePinia(createPinia())
    readTree = vi.fn().mockResolvedValue({ tree: [] })
    logWrite.mockClear()
    vi.stubGlobal('window', { inkmind: { editor: { readTree }, log: { write: logWrite } } })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('未注册守卫时：脏缓冲与保存中的缓冲都不被静默升级为图片标签', async () => {
    const store = useEditorStore()
    store.openTab(mkFile('正文/0001.txt'))
    store.setTabContent('正文/0001.txt', '未保存的正文', true)
    store.openTab(mkFile('正文/0002.txt'))
    store.setTabSaveState('正文/0002.txt', 'saving')
    store.activeTabId = '其它标签.md'
    logWrite.mockClear()

    // 守卫缺席也须守住文本缓冲：视觉切换改形态即销毁缓冲，未完成不得放行
    expect(await store.openImageTab({ path: '正文/0001.txt', name: '0001.txt' })).toBe(false)
    expect(await store.openImageTab({ path: '正文/0002.txt', name: '0002.txt' })).toBe(false)

    expect(logWrite).toHaveBeenCalledWith('warn', expect.stringContaining('文本缓冲未完成'), 'editor-store')
    // 标签形态与缓冲都原样保留，活动标签不被动
    expect(store.tabs.map(t => t.kind)).toEqual([undefined, undefined])
    expect(store.editorContents['正文/0001.txt']).toEqual({ content: '未保存的正文', saveState: 'dirty' })
    expect(store.editorContents['正文/0002.txt'].saveState).toBe('saving')
    expect(store.activeTabId).toBe('其它标签.md')
  })

  it('守卫抛异常时取消激活：留痕带上异常名，标签形态不提交', async () => {
    const store = useEditorStore()
    store.setVisualTabGuard(vi.fn().mockRejectedValue(new TypeError('画布控制器崩溃')))
    logWrite.mockClear()

    expect(await store.openImageTab({ path: '插图/a.png', name: 'a.png' })).toBe(false)

    expect(store.tabs).toEqual([])
    expect(store.activeTabId).toBeNull()
    expect(logWrite).toHaveBeenCalledWith(
      'warn',
      expect.stringContaining('守卫异常，取消激活（generation=1）（TypeError）'),
      'editor-store',
    )
  })

  it('守卫挂起期间被更新的切换抢占世代：本次切换作废且不提交标签形态', async () => {
    const store = useEditorStore()
    const firstGate = Promise.withResolvers<boolean>()
    const guard = vi.fn()
      .mockImplementationOnce(() => firstGate.promise)
      .mockResolvedValue(true)
    store.setVisualTabGuard(guard)
    logWrite.mockClear()

    const first = store.openImageTab({ path: '插图/先点.png', name: '先点.png' })
    await vi.waitFor(() => expect(guard).toHaveBeenCalledTimes(1))
    // 第一次守卫还在等画布答复，用户又点了另一张图：后一次切换接管世代
    expect(await store.openImageTab({ path: '插图/后点.png', name: '后点.png' })).toBe(true)
    firstGate.resolve(true)

    // 先点的那次已被抢占：不得提交标签形态，只留痕
    expect(await first).toBe(false)
    expect(logWrite).toHaveBeenCalledWith('warn', expect.stringContaining('守卫返回已过期，取消激活'), 'editor-store')
    expect(store.tabs.map(t => t.id)).toEqual(['插图/后点.png'])
    expect(store.activeTabId).toBe('插图/后点.png')
  })

  it('日志桥自身拒绝：留痕失败被吞掉，不产生未处理拒绝、不阻断标签裁决', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      // 本次留痕桥拒绝：logVisualTransition 内的 catch 必须接住，不得冒泡成未处理拒绝
      logWrite.mockRejectedValueOnce(new Error('日志桥不可用'))
      const store = useEditorStore()
      store.setVisualTabGuard(vi.fn().mockResolvedValue(false))

      const opened = await store.openImageTab({ path: '插图/a.png', name: 'a.png' })
      // 让微任务队列走完一遍：漏接的拒绝会在这里暴露成未处理拒绝
      await new Promise(resolve => setTimeout(resolve, 0))

      expect(logWrite).toHaveBeenCalledWith('warn', expect.stringContaining('用户取消或保存失败'), 'editor-store')
      // 留痕失败不得改变守卫裁决结果，也不得把拒绝抛回调用方
      expect(opened).toBe(false)
      expect(store.tabs).toEqual([])
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})

describe('editor store — 目录迁移时选中态的路径重映射', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.stubGlobal('window', { inkmind: { editor: { readTree: vi.fn().mockResolvedValue({ tree: [] }) }, log: { write: vi.fn().mockResolvedValue(undefined) } } })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('目录迁移：标签 id、活动标签与选中态都改写为新目录下的路径', () => {
    const store = useEditorStore()
    const oldDir = '设定/角色'
    const newDir = '设定/主要角色'
    const file = `${oldDir}/林澈.json`
    store.openTab(mkFile(file))
    store.selectedPath = file

    store.remapTabPath(oldDir, newDir, true)

    // 标签与选中态同步改写到新目录
    expect(store.tabs[0].id).toBe(`${newDir}/林澈.json`)
    expect(store.activeTabId).toBe(`${newDir}/林澈.json`)
    expect(store.selectedPath).toBe(`${newDir}/林澈.json`)
  })

  it('目录迁移：选中态恰为被迁移的目录本身时改为新目录（不做子路径拼接）', () => {
    const store = useEditorStore()
    store.selectedPath = '设定/角色'
    store.tabs = []

    store.remapTabPath('设定/角色', '设定/主要角色', true)

    expect(store.selectedPath).toBe('设定/主要角色')
  })
})
