// @vitest-environment jsdom
// 剧本源码高亮：真实 CodeMirror 视图渲染后检查单元头/场次/人物/对白/转场装饰类，
// 并驱动一次文档变更覆盖 ViewPlugin.update。
import { describe, it, expect, afterEach } from 'vitest'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { scriptDiagnostics, scriptHighlight } from '@/renderer/utils/script-highlight'

const SAMPLE = `〔集〕第1集 夜雨
场1 内景 老宅书房 夜
人物：沈砚
> 雨点砸在窗棂上。
沈砚（低声）：把灯点上。
-> 外景 老宅院 夜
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

    view.dispatch({ changes: { from: 0, to: 0, insert: '> 新动作。\n△ 旧稿动作。\n' } })
    expect(parent.querySelector('.cm-script-action')).toBeTruthy()
  })

  it('完整剧本元素各有高亮类：旁白/字幕/音效/音乐/镜头、动作、转场与数字场次头', () => {
    const parent = document.createElement('div')
    document.body.appendChild(parent)
    const extended = `〔集〕第1集 夜雨
1. 内景 老宅书房 夜
人物：沈砚
> 门开了一条缝。
▲ 旧稿动作。
动作：文字动作。
旁白：三年前。
画外音：有人来了。
字幕：三年后
屏幕文字：旧宅
音效：雷声
音乐：钢琴
镜头：特写
美术：老宅书房
造型：沈砚
道具：煤油灯
特效：雨幕
-> 外景 街道 日
切至：外景 码头 夜
沈砚：把灯点上。
`
    view = new EditorView({
      state: EditorState.create({ doc: extended, extensions: [scriptHighlight()] }),
      parent,
    })
    for (const selector of [
      '.cm-script-meta', '.cm-script-scene', '.cm-script-cast', '.cm-script-action',
      '.cm-script-narration', '.cm-script-subtitle', '.cm-script-sfx', '.cm-script-music',
      '.cm-script-shot', '.cm-script-art', '.cm-script-styling', '.cm-script-prop', '.cm-script-vfx',
      '.cm-script-transition', '.cm-script-dialogue',
    ]) {
      expect(parent.querySelector(selector), selector).toBeTruthy()
    }
  })

  it('实时结构诊断：空文档不标记，错误/提示行分别加对应行级类，文档变更后刷新', () => {
    const parent = document.createElement('div')
    document.body.appendChild(parent)
    view = new EditorView({
      state: EditorState.create({ doc: '', extensions: [scriptDiagnostics('0001-夜雨.script')] }),
      parent,
    })
    expect(parent.querySelector('.cm-script-line-error')).toBeNull()
    expect(parent.querySelector('.cm-script-line-warning')).toBeNull()

    // 场号重复是 error；角色不在人物表是 warning；同一行既有 error 又有 warning 时保留 error
    const broken = `〔集〕第1集 夜雨
场1 内景 老宅书房 夜
人物：沈砚
场1 外景 老宅院 夜
陌生人：我来了。
`
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: broken } })
    expect(parent.querySelectorAll('.cm-script-line-error').length).toBeGreaterThan(0)
    expect(parent.querySelectorAll('.cm-script-line-warning').length).toBeGreaterThan(0)

    // 改成合法短剧后诊断清空
    const fixed = `〔集〕第1集 夜雨
场1 内景 老宅书房 夜
人物：沈砚
△ 雨点砸在窗棂上。
沈砚：把灯点上。
`
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: fixed } })
    expect(parent.querySelector('.cm-script-line-error')).toBeNull()
    expect(parent.querySelector('.cm-script-line-warning')).toBeNull()
  })

  it('实时结构诊断：缺标题但文件名可推导时不报提示，普通透明切换不触发重算', () => {
    const parent = document.createElement('div')
    document.body.appendChild(parent)
    view = new EditorView({
      state: EditorState.create({
        doc: '场1 内景 地点 夜\n△ 动作。\n',
        extensions: [scriptDiagnostics('0001-夜雨.script'), EditorState.readOnly.of(false)],
      }),
      parent,
    })
    // 场景正常、标题由文件名补齐：无 error/warning 行
    expect(parent.querySelector('.cm-script-line-error')).toBeNull()
    expect(parent.querySelector('.cm-script-line-warning')).toBeNull()

    // 仅选区变化（docChanged=false）不报错且保持原状
    view.dispatch({ selection: { anchor: 1 } })
    expect(parent.querySelector('.cm-script-line-error')).toBeNull()
  })

  it('高亮与解析同口径：场记/备注等结构词不作场次或对白', () => {
    const parent = document.createElement('div')
    document.body.appendChild(parent)
    view = new EditorView({
      state: EditorState.create({
        doc: '〔集〕第1集 夜雨\n场1 内景 房间 夜\n备注：这是备注\n场记：不是对白\n',
        extensions: [scriptHighlight()],
      }),
      parent,
    })
    expect(parent.querySelectorAll('.cm-script-scene')).toHaveLength(1)
    expect(parent.querySelectorAll('.cm-script-dialogue')).toHaveLength(0)
  })
})
