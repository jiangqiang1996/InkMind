/**
 * editor store 补充分支测试
 *
 * 覆盖 openTab/reorderTabs/closeLeft/closeRight 等分支（只引用符号名，行号易漂移不引用），
 * 以及 reorderTabs 边界与目录节点保护
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { isVisualKind, useEditorStore } from '@/renderer/stores/editor'

describe('editor store — 补充', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    // 本文件所有用例均不触达 window.inkmind.editor IPC（仅测试纯同步状态逻辑）
    // stubGlobal 与 afterEach 的 unstubAllGlobals 配对，避免伪造 window 泄漏（与 useContextMenu-extra 模式一致）
    vi.stubGlobal('window', { inkmind: { editor: {} } })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function mkFile(path: string) {
    return { type: 'file' as const, name: path, path }
  }

  function mkDir(path: string) {
    return { type: 'directory' as const, name: path, path, expanded: false, children: [] }
  }

  // ── openTab 目录节点保护 ────────────────────────────────────
  it('openTab：目录节点不打开为标签页', () => {
    const store = useEditorStore()
    store.openTab(mkDir('正文/'))
    expect(store.tabs).toHaveLength(0)
    expect(store.activeTabId).toBeNull()
  })

  // ── reorderTabs 边界 ────────────────────────────────────
  it('reorderTabs：正常移动到目标位置（插到目标之前）', () => {
    const store = useEditorStore()
    store.openTab(mkFile('a.md'))
    store.openTab(mkFile('b.md'))
    store.openTab(mkFile('c.md'))
    store.reorderTabs('a.md', 'c.md')
    expect(store.tabs.map(t => t.path)).toEqual(['b.md', 'a.md', 'c.md'])
  })

  it('reorderTabs：fromId 不存在时忽略', () => {
    const store = useEditorStore()
    store.openTab(mkFile('a.md'))
    store.openTab(mkFile('b.md'))
    store.reorderTabs('nonexistent', 'b.md')
    expect(store.tabs.map(t => t.path)).toEqual(['a.md', 'b.md'])
  })

  it('reorderTabs：toId 不存在时忽略', () => {
    const store = useEditorStore()
    store.openTab(mkFile('a.md'))
    store.openTab(mkFile('b.md'))
    store.reorderTabs('a.md', 'nonexistent')
    expect(store.tabs.map(t => t.path)).toEqual(['a.md', 'b.md'])
  })

  it('reorderTabs：fromId 与 toId 相同时忽略', () => {
    const store = useEditorStore()
    store.openTab(mkFile('a.md'))
    store.openTab(mkFile('b.md'))
    store.reorderTabs('b.md', 'b.md')
    expect(store.tabs.map(t => t.path)).toEqual(['a.md', 'b.md'])
  })

})

describe('editor store — 视觉标签形态与升级', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.stubGlobal('window', { inkmind: { editor: {} } })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function mkFile(path: string) {
    return { type: 'file' as const, name: path.split('/').pop() || path, path }
  }

  it('isVisualKind：diff/image 为视觉形态；file 与缺省 kind 为文本形态', () => {
    expect(isVisualKind({ kind: 'diff' })).toBe(true)
    expect(isVisualKind({ kind: 'image' })).toBe(true)
    expect(isVisualKind({ kind: 'file' })).toBe(false)
    expect(isVisualKind({})).toBe(false)
  })

  it('openImageTab：同路径文本标签就地升级为 image（fileType 转 txt、文本缓冲丢弃）', () => {
    const store = useEditorStore()
    store.openTab(mkFile('设计/封面设计/封面-1.png'))
    store.setTabContent('设计/封面设计/封面-1.png', '被误当文本打开的二进制', false)

    store.openImageTab({ path: '设计/封面设计/封面-1.png', name: '封面-1.png' })

    expect(store.tabs).toHaveLength(1)
    expect(store.tabs[0].kind).toBe('image')
    expect(store.tabs[0].fileType).toBe('txt')
    expect(store.editorContents['设计/封面设计/封面-1.png']).toBeUndefined()
  })

  it('openDiffTab：activate=false 后台打开不抢焦点（新建与同 id 复用均不改 activeTabId）', () => {
    const store = useEditorStore()
    store.openTab(mkFile('正文/第一章.txt'))

    store.openDiffTab({ id: 'diff:proposal:c1', name: '提案对比', path: '正文/第一章.txt' }, { activate: false })
    expect(store.tabs.map(t => t.id)).toEqual(['正文/第一章.txt', 'diff:proposal:c1'])
    expect(store.activeTabId).toBe('正文/第一章.txt')

    // 同 id 再次后台打开：复用既有标签，仍不改激活标签
    store.openDiffTab({ id: 'diff:proposal:c1', name: '提案对比', path: '正文/第一章.txt' }, { activate: false })
    expect(store.tabs).toHaveLength(2)
    expect(store.activeTabId).toBe('正文/第一章.txt')

    // 默认（activate 缺省为 true）：同 id 复用并激活
    store.openDiffTab({ id: 'diff:proposal:c1', name: '提案对比', path: '正文/第一章.txt' })
    expect(store.activeTabId).toBe('diff:proposal:c1')
  })

  it('openTab：既有文本缓冲不被重置（同 id 已存缓冲时保留内容与保存态）', () => {
    const store = useEditorStore()
    // 缓冲先于标签存在（画布/保存链按 id 写入的语境）：打开标签不得把内容清空重建
    store.setTabContent('正文/第一章.txt', '未保存草稿', true)

    store.openTab(mkFile('正文/第一章.txt'))

    expect(store.editorContents['正文/第一章.txt']?.content).toBe('未保存草稿')
    expect(store.editorContents['正文/第一章.txt']?.saveState).toBe('dirty')
    expect(store.activeTabId).toBe('正文/第一章.txt')
  })
})