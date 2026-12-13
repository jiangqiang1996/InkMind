// @vitest-environment jsdom
// 剧本源码高亮：真实 CodeMirror 视图渲染后检查单元头/场次/人物/对白/转场装饰类，
// 并驱动一次文档变更覆盖 ViewPlugin.update。
import { describe, it, expect, afterEach } from 'vitest'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { scriptHighlight } from '@/renderer/utils/script-highlight'

const SAMPLE = `〔集〕第1集 夜雨
场1 内景 老宅书房 夜
人物：沈砚
△ 雨点砸在窗棂上。
沈砚（低声）：把灯点上。
→ 切至：外景 老宅院 夜
`

let view: EditorView | null = null

afterEach(() => {
  view?.destroy()
  view = null
  document.body.innerHTML = ''
})

describe('script-highlight', () => {
  it('按行类型渲染装饰类，文档变更后重新计算', () => {
    const parent = document.createElement('div')
    document.body.appendChild(parent)
    view = new EditorView({
      state: EditorState.create({ doc: SAMPLE, extensions: [scriptHighlight()] }),
      parent,
    })
    expect(parent.querySelector('.cm-script-meta')).toBeTruthy()
    expect(parent.querySelector('.cm-script-scene')).toBeTruthy()
    expect(parent.querySelector('.cm-script-cast')).toBeTruthy()
    expect(parent.querySelector('.cm-script-dialogue')).toBeTruthy()
    expect(parent.querySelector('.cm-script-transition')).toBeTruthy()

    view.dispatch({ changes: { from: 0, to: 0, insert: '△ 新动作。\n' } })
    expect(parent.querySelector('.cm-script-action')).toBeTruthy()
  })
})
