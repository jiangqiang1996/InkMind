/**
 * editor store — 图片预览标签（kind:'image'）单元测试
 *
 * 覆盖：openImageTab 建标签 / 同 path 去重激活 / 不建 editorContents 条目、
 * closeTab 正常回收、与文本标签共存时缓冲隔离（仅行为级断言，口径对齐 editor-extra.spec.ts）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useEditorStore, isVisualKind } from '@/renderer/stores/editor'

describe('editor store — 图片预览标签', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    // 本文件所有用例均不触达 window.inkmind IPC（纯同步状态逻辑）；
    // stubGlobal 与 afterEach 的 unstubAllGlobals 配对，避免伪造 window 泄漏
    vi.stubGlobal('window', { inkmind: { editor: {} } })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function mkFile(path: string) {
    return { type: 'file' as const, name: path.split('/').pop() || path, path }
  }

  it('isVisualKind：diff 与 image 是视觉标签，普通文件不是', () => {
    expect(isVisualKind({ kind: 'image' })).toBe(true)
    expect(isVisualKind({ kind: 'diff' })).toBe(true)
    expect(isVisualKind({ kind: 'file' })).toBe(false)
    expect(isVisualKind({})).toBe(false)
  })

  it('openImageTab：建 kind=image 标签并激活，不创建 editorContents 条目', () => {
    const store = useEditorStore()
    store.openImageTab({ path: '设计/封面设计/封面-1.png', name: '封面-1.png' })

    expect(store.tabs).toHaveLength(1)
    const tab = store.tabs[0]
    expect(tab.kind).toBe('image')
    expect(tab.id).toBe('设计/封面设计/封面-1.png')
    expect(tab.dirty).toBe(false)
    expect(store.activeTabId).toBe(tab.id)
    // 图片标签无文本缓冲：editorContents 不得出现同键条目（自动保存/字数统计的缺失容忍前提）
    expect(store.editorContents[tab.id]).toBeUndefined()
  })

  it('openImageTab：同 path 重复打开只激活既有标签，不重建', () => {
    const store = useEditorStore()
    store.openImageTab({ path: '设计/封面设计/封面-1.png', name: '封面-1.png' })
    // 切走后重开：激活回图片标签且数量不变
    store.openTab(mkFile('正文/第一章.txt'))
    expect(store.activeTabId).toBe('正文/第一章.txt')

    store.openImageTab({ path: '设计/封面设计/封面-1.png', name: '封面-1.png' })
    expect(store.tabs).toHaveLength(2)
    expect(store.activeTabId).toBe('设计/封面设计/封面-1.png')
    expect(store.tabs.filter(t => t.kind === 'image')).toHaveLength(1)
  })

  it('openImageTab：不同 path 各建标签（互不去重）', () => {
    const store = useEditorStore()
    store.openImageTab({ path: '设计/封面设计/a.png', name: 'a.png' })
    store.openImageTab({ path: '设计/封面设计/b.webp', name: 'b.webp' })
    expect(store.tabs).toHaveLength(2)
    expect(store.activeTabId).toBe('设计/封面设计/b.webp')
  })

  it('closeTab：图片标签正常关闭并回退激活相邻标签', () => {
    const store = useEditorStore()
    store.openTab(mkFile('正文/第一章.txt'))
    store.setTabContent('正文/第一章.txt', '内容', false)
    store.openImageTab({ path: '设计/封面设计/封面-1.png', name: '封面-1.png' })

    store.closeTab('设计/封面设计/封面-1.png')
    expect(store.tabs).toHaveLength(1)
    expect(store.activeTabId).toBe('正文/第一章.txt')
    // 文本缓冲不受图片标签关闭影响
    expect(store.editorContents['正文/第一章.txt']?.content).toBe('内容')
  })

  it('closeTab：关闭唯一图片标签后 activeTabId 归空', () => {
    const store = useEditorStore()
    store.openImageTab({ path: '设计/封面设计/封面-1.png', name: '封面-1.png' })
    store.closeTab('设计/封面设计/封面-1.png')
    expect(store.tabs).toHaveLength(0)
    expect(store.activeTabId).toBeNull()
  })

  it('图片标签与文本标签共存：editorContents 仅为文本标签建条目', () => {
    const store = useEditorStore()
    store.openTab(mkFile('总纲/大纲.md'))
    store.setTabContent('总纲/大纲.md', '# 大纲', true)
    store.openImageTab({ path: '设计/封面设计/封面-1.png', name: '封面-1.png' })

    expect(Object.keys(store.editorContents)).toEqual(['总纲/大纲.md'])
    expect(store.tabs.find(t => t.kind === 'image')?.dirty).toBe(false)
    expect(store.tabs.find(t => t.id === '总纲/大纲.md')?.dirty).toBe(true)
  })
})
