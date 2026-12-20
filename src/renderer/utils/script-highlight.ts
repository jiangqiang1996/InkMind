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
import { isScriptDialogueCue, parseScript } from '../../shared/script-format'

const metaMark = Decoration.mark({ class: 'cm-script-meta' })
const sceneMark = Decoration.mark({ class: 'cm-script-scene' })
const castMark = Decoration.mark({ class: 'cm-script-cast' })
const actionMark = Decoration.mark({ class: 'cm-script-action' })
const dialogueMark = Decoration.mark({ class: 'cm-script-dialogue' })
const transitionMark = Decoration.mark({ class: 'cm-script-transition' })
const narrationMark = Decoration.mark({ class: 'cm-script-narration' })
const subtitleMark = Decoration.mark({ class: 'cm-script-subtitle' })
const sfxMark = Decoration.mark({ class: 'cm-script-sfx' })
const musicMark = Decoration.mark({ class: 'cm-script-music' })
const shotMark = Decoration.mark({ class: 'cm-script-shot' })
const artMark = Decoration.mark({ class: 'cm-script-art' })
const stylingMark = Decoration.mark({ class: 'cm-script-styling' })
const propMark = Decoration.mark({ class: 'cm-script-prop' })
const vfxMark = Decoration.mark({ class: 'cm-script-vfx' })

const SCENE_LINE_RE = /^(?:场(?:景)?(?:\s|\d|[：:、.．]|$)|\d+\s*[.、．]\s*(?:内景|外景|内外景|内\/外|外\/内|内外|内|外))/
const CAST_LINE_RE = /^(?:人物|角色|出场人物|登场人物|出场)[：:]/
const ACTION_LINE_RE = /^(?:>|动作[：:]|[△▲])/
const TRANSITION_LINE_RE = /^(?:->|→|转场[：:]|切至(?:[：:]|\s))/
const NARRATION_LINE_RE = /^(?:旁白|画外音|内心独白|独白|内心|画外|O\.S\.|OS|V\.O\.|VO)[：:]/i
const SUBTITLE_LINE_RE = /^(?:字幕|屏幕文字|屏幕字幕|画外字幕|片头字幕|片尾字幕|花字)[：:]/
const SFX_LINE_RE = /^(?:音效|效果音|SFX)[：:]/i
const MUSIC_LINE_RE = /^(?:音乐|配乐|BGM|MUSIC)[：:]/i
const SHOT_LINE_RE = /^(?:镜头|景别|运镜|分镜)[：:]/
const ART_LINE_RE = /^(?:美术|场景美术|场景环境|环境|置景|灯光|光影|光线)[：:]/
const STYLING_LINE_RE = /^(?:造型|角色造型|人物造型|服装|服装造型|声线|音色)[：:]/
const PROP_LINE_RE = /^(?:道具|关键道具)[：:]/
const VFX_LINE_RE = /^(?:特效|视效|视觉效果|VFX)[：:]/i

function buildDecorations(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>()
  const doc = view.state.doc
  for (const { from, to } of view.visibleRanges) {
    let line = doc.lineAt(from)
    while (line.from <= to) {
      const text = line.text
      const markLine = (mark: Decoration) => builder.add(line.from, line.from + Math.min(text.length, 80), mark)
      if (text.startsWith('〔')) {
        builder.add(line.from, line.from + Math.min(text.length, 48), metaMark)
      } else if (SCENE_LINE_RE.test(text)) {
        markLine(sceneMark)
      } else if (CAST_LINE_RE.test(text)) {
        markLine(castMark)
      } else if (ACTION_LINE_RE.test(text)) {
        builder.add(line.from, line.from + Math.min(text.length, 80), actionMark)
      } else if (TRANSITION_LINE_RE.test(text)) {
        builder.add(line.from, line.from + text.length, transitionMark)
      } else if (NARRATION_LINE_RE.test(text)) {
        markLine(narrationMark)
      } else if (SUBTITLE_LINE_RE.test(text)) {
        markLine(subtitleMark)
      } else if (SFX_LINE_RE.test(text)) {
        markLine(sfxMark)
      } else if (MUSIC_LINE_RE.test(text)) {
        markLine(musicMark)
      } else if (SHOT_LINE_RE.test(text)) {
        markLine(shotMark)
      } else if (ART_LINE_RE.test(text)) {
        markLine(artMark)
      } else if (STYLING_LINE_RE.test(text)) {
        markLine(stylingMark)
      } else if (PROP_LINE_RE.test(text)) {
        markLine(propMark)
      } else if (VFX_LINE_RE.test(text)) {
        markLine(vfxMark)
      } else {
        const cue = text.match(/^([^：:（(]{1,24})(?:[（(][^）)]*[）)])?[：:]/)
        if (cue && isScriptDialogueCue(cue[1].trim())) builder.add(line.from, line.from + cue[0].length, dialogueMark)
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
