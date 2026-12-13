// 剧本源码高亮（CodeMirror 6 ViewPlugin）：单元头/场次头/人物/动作/对白/转场各一色。
// 只做可见视口装饰，不改变文档、不参与解析；结构语义的真源仍是 shared/script-format。
import { RangeSetBuilder } from '@codemirror/state'
import {
  Decoration,
  EditorView,
  ViewPlugin,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view'

const metaMark = Decoration.mark({ class: 'cm-script-meta' })
const sceneMark = Decoration.mark({ class: 'cm-script-scene' })
const castMark = Decoration.mark({ class: 'cm-script-cast' })
const actionMark = Decoration.mark({ class: 'cm-script-action' })
const dialogueMark = Decoration.mark({ class: 'cm-script-dialogue' })
const transitionMark = Decoration.mark({ class: 'cm-script-transition' })

function buildDecorations(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>()
  const doc = view.state.doc
  for (const { from, to } of view.visibleRanges) {
    let line = doc.lineAt(from)
    while (line.from <= to) {
      const text = line.text
      if (text.startsWith('〔')) {
        builder.add(line.from, line.from + Math.min(text.length, 48), metaMark)
      } else if (/^场(?:景)?/.test(text)) {
        builder.add(line.from, line.from + Math.min(text.length, 80), sceneMark)
      } else if (/^(人物|角色|出场人物)[：:]/.test(text)) {
        builder.add(line.from, line.from + Math.min(text.length, 80), castMark)
      } else if (text.startsWith('△')) {
        builder.add(line.from, line.from + 1, actionMark)
      } else if (text.startsWith('→')) {
        builder.add(line.from, line.from + 1, transitionMark)
      } else {
        const cue = text.match(/^([^：:（(]{1,24})(?:[（(][^）)]*[）)])?[：:]/)
        if (cue) builder.add(line.from, line.from + cue[0].length, dialogueMark)
      }
      if (line.to >= doc.length) break
      line = doc.line(line.number + 1)
    }
  }
  return builder.finish()
}

/** 剧本高亮扩展（EditorCanvas 按 .script 扩展名挂载） */
export function scriptHighlight() {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet
      constructor(view: EditorView) {
        this.decorations = buildDecorations(view)
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged) this.decorations = buildDecorations(update.view)
      }
    },
    { decorations: value => value.decorations },
  )
}
