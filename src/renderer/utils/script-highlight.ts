// 剧本源码高亮（CodeMirror 6 ViewPlugin）：单元头/场次头/人物/动作/对白/转场各一色；
// 另提供实时结构诊断扩展（scriptDiagnostics）：源码每次变更后用 shared/script-format 的
// parseScript 即时编译，给有格式错误/提示的行加行级标记，帮助作者边写边发现结构问题。
// 只做装饰，不改变文档；结构语义与落盘闸门的真源仍是 shared/script-format。
import { RangeSetBuilder } from '@codemirror/state'
import {
  Decoration,
  EditorView,
  ViewPlugin,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view'
import { parseScript } from '../../shared/script-format'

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

const errorLineDecor = Decoration.line({ class: 'cm-script-line-error' })
const warningLineDecor = Decoration.line({ class: 'cm-script-line-warning' })

function buildDiagnostics(view: EditorView, fileName?: string): DecorationSet {
  const doc = view.state.doc
  const content = doc.toString()
  // 空文件不标记：作者刚新建 .script 时不应立即满屏报错（落盘前写入工具仍会按格式校验）
  if (content.trim() === '') return Decoration.none
  const parsed = parseScript(content, fileName ? { fileName } : {})
  const levels = new Map<number, 'error' | 'warning'>()
  for (const issue of parsed.issues) {
    const current = levels.get(issue.line)
    if (issue.severity === 'error') levels.set(issue.line, 'error')
    else if (current !== 'error') levels.set(issue.line, 'warning')
  }
  if (levels.size === 0) return Decoration.none
  const builder = new RangeSetBuilder<Decoration>()
  for (let number = 1; number <= doc.lines; number += 1) {
    const level = levels.get(number)
    if (!level) continue
    const line = doc.line(number)
    builder.add(line.from, line.from, level === 'error' ? errorLineDecor : warningLineDecor)
  }
  return builder.finish()
}

/** 剧本源码实时结构诊断扩展：每次文档变更即时编译，标出错误/提示所在行 */
export function scriptDiagnostics(fileName?: string) {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet
      constructor(view: EditorView) {
        this.decorations = buildDiagnostics(view, fileName)
      }
      update(update: ViewUpdate) {
        if (update.docChanged) this.decorations = buildDiagnostics(update.view, fileName)
      }
    },
    { decorations: value => value.decorations },
  )
}
