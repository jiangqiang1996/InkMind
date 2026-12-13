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
import type { Extension, Text } from '@codemirror/state'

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
    let folds = foldMapCache.get(state.doc)
    if (!folds) {
      folds = computeMarkdownFoldMap(state.doc.toString().split('\n'))
      foldMapCache.set(state.doc, folds)
    }
    const folded = folds.get(start.number - 1)
    if (!folded) return null
    return {
      from: state.doc.line(folded.startLine + 1).to,
      to: state.doc.line(folded.endLine + 1).to,
    }
  })
}

/** 每份不可变 Text 文档的折叠索引：foldService 每可见行调用一次，逐行扫描到文末会让
 *  长文档在每次重绘时退化为 O(n²)；一次线性构建后按行查找。 */
const foldMapCache = new WeakMap<Text, Map<number, MarkdownFoldLines>>()

/**
 * 一次线性扫描生成所有可折叠行的索引（与 computeMarkdownFoldLines 同语义）：
 * 标题按层级栈收束到下一个同级/更高级标题前，列表项按缩进栈收束到空行或同级/更浅缩进前。
 */
export function computeMarkdownFoldMap(lines: readonly string[]): Map<number, MarkdownFoldLines> {
  const folds = new Map<number, MarkdownFoldLines>()
  const headings: Array<{ level: number; index: number }> = []
  const lists: Array<{ indent: number; index: number }> = []

  const closeHeadings = (endLine: number, minLevel: number): void => {
    while (headings.length > 0 && headings[headings.length - 1].level >= minLevel) {
      const top = headings.pop()!
      if (endLine > top.index) folds.set(top.index, { startLine: top.index, endLine })
    }
  }
  const closeLists = (endLine: number, minIndent: number): void => {
    while (lists.length > 0 && lists[lists.length - 1].indent >= minIndent) {
      const top = lists.pop()!
      if (endLine > top.index) folds.set(top.index, { startLine: top.index, endLine })
    }
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const heading = HEADING_RE.exec(line)
    if (heading) {
      closeHeadings(i - 1, heading[1].length)
      closeLists(i - 1, 0)
      headings.push({ level: heading[1].length, index: i })
      continue
    }
    const item = LIST_RE.exec(line)
    if (item) {
      const indent = item[1].length
      closeLists(i - 1, indent)
      lists.push({ indent, index: i })
      continue
    }
    if (line.trim() === '') {
      // 空行只终止列表（标题小节可跨空行继续）
      closeLists(i - 1, 0)
      continue
    }
    closeLists(i - 1, leadingSpaces(line))
  }
  closeHeadings(lines.length - 1, 0)
  closeLists(lines.length - 1, 0)
  return folds
}
