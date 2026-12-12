/**
 * Markdown 折叠服务：标题按其小节、列表项按其子项折叠。
 *
 * 用于 CodeMirror 的 foldGutter（basicSetup 已含）：长 Markdown 大纲按标题/列表收拢小节，
 * 深列表树（大纲惯用写法）也能折叠。
 *
 * `computeMarkdownFoldLines` 为纯函数（可单测）：输入行数组与当前行下标，返回该行可折叠的
 * 起止行区间；不可折叠返回 null。`markdownFoldExtension` 是把它接到 CM6 foldService 的薄壳。
 */
import { foldService } from '@codemirror/language'
import type { Extension } from '@codemirror/state'

/** 可折叠行区间（行下标，含首尾） */
interface MarkdownFoldLines {
  startLine: number
  endLine: number
}

/** 行首空格数（制表符按 1 计，仅用于层级比较） */
function leadingSpaces(line: string): number {
  let count = 0
  while (count < line.length && (line[count] === ' ' || line[count] === '\t')) count += 1
  return count
}

const HEADING_RE = /^(#{1,6})\s+/
const LIST_RE = /^(\s*)(?:[-*+]|\d+\.)\s+/

/** 计算某行可折叠的起止行：标题折叠到下一个同级或更高级标题之前；列表项折叠到其子项结束。 */
export function computeMarkdownFoldLines(lines: readonly string[], index: number): MarkdownFoldLines | null {
  const line = lines[index]
  if (line === undefined) return null

  const heading = HEADING_RE.exec(line)
  if (heading) {
    const level = heading[1].length
    let end = index
    for (let i = index + 1; i < lines.length; i += 1) {
      const next = HEADING_RE.exec(lines[i])
      // 遇到同级或更高级标题即本节结束（更深的标题属于本小节，继续纳入）
      if (next && next[1].length <= level) break
      end = i
    }
    return end > index ? { startLine: index, endLine: end } : null
  }

  const item = LIST_RE.exec(line)
  if (item) {
    const indent = item[1].length
    let end = index
    for (let i = index + 1; i < lines.length; i += 1) {
      const current = lines[i]
      // 空行或回到同级/更浅缩进即该项结束
      if (current.trim() === '' || leadingSpaces(current) <= indent) break
      end = i
    }
    return end > index ? { startLine: index, endLine: end } : null
  }

  return null
}

/** CM6 foldService 扩展：标题与列表项可折叠（其余交给语言默认折叠服务） */
export function markdownFoldExtension(): Extension {
  return foldService.of((state, lineStart) => {
    const start = state.doc.lineAt(lineStart)
    const folded = computeMarkdownFoldLines(state.doc.toString().split('\n'), start.number - 1)
    if (!folded) return null
    return {
      from: state.doc.line(folded.startLine + 1).to,
      to: state.doc.line(folded.endLine + 1).to,
    }
  })
}
