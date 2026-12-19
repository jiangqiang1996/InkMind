// 编辑器跨实例运行时与会话态缓存（renderer/utils/editor-view-session）。
// 契约：会话态按标签归档/取出（取出即消费）、滚动位置随行、缓存随打开标签清理；
// 共享扩展转发始终委托到当前绑定的实例回调面，解绑带身份校验（换装期间不抹掉新绑定）。
// node 环境（无 DOM）直驱具名转发函数；openInkSearchPanel 依赖 DOM，打桩。
import { beforeEach, describe, expect, it, vi } from 'vitest'

const openInkSearchPanelMock = vi.hoisted(() => vi.fn())

vi.mock('../../../../src/renderer/components/canvas/search-panel', () => ({
  openInkSearchPanel: openInkSearchPanelMock,
}))

import {
  bindEditorCanvasRuntime,
  editorCompositionGuard,
  editorInkFormatKeymap,
  editorInkSearchKeymap,
  editorMainCompartment,
  editorPlaceholderCompartment,
  editorReadonlyCompartment,
  editorSharedExtensions,
  editorUpdateListener,
  forwardCompositionEnd,
  forwardCompositionStart,
  forwardEditorUpdate,
  pruneEditorSessions,
  remapEditorSessionState,
  runEditorInlineFormat,
  runEditorInsertLink,
  runEditorListEnter,
  runEditorListIndent,
  runEditorSearch,
  stashEditorSessionState,
  takeEditorSession,
  unbindEditorCanvasRuntime,
  type EditorCanvasRuntime,
} from '../../../../src/renderer/utils/editor-view-session'

const { EditorState } = await import('@codemirror/state')

/** 构造最小回调面：所有方法为可断言的记录器 */
function makeRuntime(overrides: Partial<EditorCanvasRuntime> = {}): EditorCanvasRuntime & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    onUpdate: () => calls.push('update'),
    onDocChange: () => calls.push('docChange'),
    compositionStart: () => calls.push('compStart'),
    compositionEnd: () => calls.push('compEnd'),
    inlineFormat: () => { calls.push('inline'); return true },
    insertLink: () => { calls.push('link'); return true },
    listEnter: () => { calls.push('enter'); return true },
    listIndent: () => { calls.push('indent'); return true },
    ...overrides,
  }
}

beforeEach(() => {
  bindEditorCanvasRuntime(null)
  openInkSearchPanelMock.mockClear()
  pruneEditorSessions([])
})

describe('会话态缓存', () => {
  it('stash 后 take 原样取回（状态与滚动随快照），取出即消费', () => {
    const state = EditorState.create({ doc: '第一章' })
    stashEditorSessionState('t1', state, 120)
    const snapshot = takeEditorSession('t1')
    expect(snapshot?.state.doc.toString()).toBe('第一章')
    expect(snapshot?.scrollTop).toBe(120)
    expect(takeEditorSession('t1')).toBeUndefined()
  })

  it('未归档的标签取快照为 undefined（装载走自然顶端）', () => {
    expect(takeEditorSession('nope')).toBeUndefined()
  })

  it('prune 只保留仍在打开清单里的标签', () => {
    const a = EditorState.create({ doc: 'a' })
    const b = EditorState.create({ doc: 'b' })
    stashEditorSessionState('keep', a, 1)
    stashEditorSessionState('gone', b, 2)
    pruneEditorSessions(['keep', 'other'])
    expect(takeEditorSession('keep')).toBeDefined()
    expect(takeEditorSession('gone')).toBeUndefined()
  })

  it('prune 空清单清空全部缓存（末标签关闭）', () => {
    stashEditorSessionState('t1', EditorState.create({ doc: 'x' }), 0)
    pruneEditorSessions([])
    expect(takeEditorSession('t1')).toBeUndefined()
  })
})

describe('实例回调面绑定', () => {
  it('解绑带身份校验：换装期间旧实例卸载不抹掉新实例的绑定', () => {
    const old = makeRuntime()
    bindEditorCanvasRuntime(old)
    const fresh = makeRuntime()
    bindEditorCanvasRuntime(fresh)
    unbindEditorCanvasRuntime(old)
    // 旧实例解绑不得抹掉新实例
    expect(forwardCompositionStart()).toBe(false)
    expect(fresh.calls).toEqual(['compStart'])
    expect(old.calls).toEqual([])
    unbindEditorCanvasRuntime(fresh)
    // 全部解绑后转发安全 no-op
    expect(forwardCompositionEnd()).toBe(false)
    expect(fresh.calls).toEqual(['compStart'])
  })
})

describe('共享扩展转发', () => {
  it('update 转发：docChanged 才补发 onDocChange', () => {
    const rt = makeRuntime()
    bindEditorCanvasRuntime(rt)
    const fakeState = { doc: { toString: () => '' } }
    forwardEditorUpdate({ docChanged: false, state: fakeState } as never)
    expect(rt.calls).toEqual(['update'])
    forwardEditorUpdate({ docChanged: true, state: fakeState } as never)
    expect(rt.calls).toEqual(['update', 'update', 'docChange'])
  })

  it('无绑定实例时转发安全 no-op，键位返回 false 让位 CM 默认', () => {
    bindEditorCanvasRuntime(null)
    expect(() => forwardEditorUpdate({ docChanged: true, state: { doc: { toString: () => '' } } } as never)).not.toThrow()
    expect(() => forwardCompositionStart()).not.toThrow()
    expect(() => forwardCompositionEnd()).not.toThrow()
    const view = {} as never
    expect(runEditorInlineFormat('bold')).toBe(false)
    expect(runEditorInsertLink()).toBe(false)
    expect(runEditorListEnter(view)).toBe(false)
    expect(runEditorListIndent(view, true)).toBe(false)
    // 搜索入口不走实例回调面（面板工厂按 view 寻址）：无绑定实例照常返回 true
    expect(runEditorSearch(view)).toBe(true)
    expect(openInkSearchPanelMock).toHaveBeenCalledTimes(1)
  })

  it('键位转发到实例回调面', () => {
    const rt = makeRuntime()
    bindEditorCanvasRuntime(rt)
    const view = {} as never
    expect(runEditorInlineFormat('italic')).toBe(true)
    expect(runEditorInsertLink()).toBe(true)
    expect(runEditorListEnter(view)).toBe(true)
    expect(runEditorListIndent(view, false)).toBe(true)
    expect(rt.calls).toEqual(['inline', 'link', 'enter', 'indent'])
  })

  it('Mod-f / Mod-r 转发到文件内搜索面板（选区预填 + 替换行两种形态）', () => {
    bindEditorCanvasRuntime(makeRuntime())
    const view = {} as never
    expect(runEditorSearch(view)).toBe(true)
    expect(runEditorSearch(view, true)).toBe(true)
    expect(openInkSearchPanelMock).toHaveBeenCalledTimes(2)
    expect(openInkSearchPanelMock.mock.calls[0]).toEqual([view, false])
    expect(openInkSearchPanelMock.mock.calls[1]).toEqual([view, true])
  })

  it('editorSharedExtensions 返回四个共享单例（buildEditorState 的固定项）', () => {
    const shared = editorSharedExtensions()
    expect(shared).toHaveLength(4)
    expect(shared).toContain(editorInkFormatKeymap)
    expect(shared).toContain(editorInkSearchKeymap)
    expect(shared).toContain(editorUpdateListener)
    expect(shared).toContain(editorCompositionGuard)
  })

  it('remapEditorSessionState 迁移未挂载标签的 EditorState 与滚动位置，同键/缺失键安全 no-op', () => {
    const state = { doc: { toString: () => 'x' } } as never
    stashEditorSessionState('旧路径', state, 120)
    remapEditorSessionState('旧路径', '新路径')
    expect(takeEditorSession('新路径')).toEqual({ state, scrollTop: 120 })
    expect(takeEditorSession('旧路径')).toBeUndefined()
    expect(() => remapEditorSessionState('同键', '同键')).not.toThrow()
    expect(() => remapEditorSessionState('缺失', '目标')).not.toThrow()
    expect(takeEditorSession('目标')).toBeUndefined()
  })

  it('三个 Compartment 为独立实例（跨实例收敛的前提）', () => {
    expect(editorMainCompartment).not.toBe(editorReadonlyCompartment)
    expect(editorReadonlyCompartment).not.toBe(editorPlaceholderCompartment)
    expect(editorMainCompartment).not.toBe(editorPlaceholderCompartment)
  })
})
