export type MarkdownFormat = 'bold' | 'italic' | 'underline' | 'strikethrough' | 'inlineCode'

/** 块级语法操作（行前缀类）：引用 / 无序列表 / 有序列表 / 任务列表 */
export type MarkdownBlockFormat = 'quote' | 'unorderedList' | 'orderedList' | 'taskList'

/** 插入类语法操作：代码块 / 分割线 / 链接 / 图片（表格由 applyMarkdownTable + 可视化行列选择承担） */
export type MarkdownInsertFormat = 'codeBlock' | 'hr' | 'link' | 'image'

export interface FormatResult {
  content: string
  changeFrom: number
  changeTo: number
  replacement: string
  selectionFrom: number
  selectionTo: number
}

const inlineMarkers: Record<MarkdownFormat, [string, string]> = {
  bold: ['**', '**'],
  italic: ['*', '*'],
  underline: ['<u>', '</u>'],
  strikethrough: ['~~', '~~'],
  inlineCode: ['`', '`']
}

// italic 星号守卫自注册表派生（与 inlineMarkers.bold 单一来源）：此前字面量 '*'/'**'
// 与注册表靠约定耦合，改标记登记不改守卫即静默失效
const BOLD_MARKER = inlineMarkers.bold[0]
const BOLD_MARKER_CHAR = BOLD_MARKER[0]

/** 自 text[i] 起向右的星号连长（i 越界或首字符非星号时为 0） */
function starRun(text: string, i: number): number {
  let n = 0
  while (i + n < text.length && text[i + n] === BOLD_MARKER_CHAR) n += 1
  return n
}

/** 止于 text[i] 之前（不含 i）向左的星号连长 */
function starRunBefore(text: string, i: number): number {
  let n = 0
  while (i - 1 - n >= 0 && text[i - 1 - n] === BOLD_MARKER_CHAR) n += 1
  return n
}

/** italic 边界判定：星号连长为奇数时最外层定界符才是 italic（偶数连的最外层是 bold）。
 *  连长感知剔除让 '***x***'（bold+italic）正确退为 '**x**'；旧守卫见邻接星号即整体拒剔，
 *  使复合标记的 italic 永远剥不掉、反复包裹产出 '****x****' 破损标记。
 *  入参 from/to 是**选区**边界：左侧连长止于选区前、右侧连长起自选区后（情形二外侧标记） */
function italicRunsOdd(text: string, from: number, to: number): boolean {
  return starRunBefore(text, from) % 2 === 1 && starRun(text, to) % 2 === 1
}

/** 整段选区自身被奇数个星号包裹（情形一：标记在选区内部）：
 *  首连长与尾连长均须恰为奇数——偶数连（'**' 是 bold 标记的半截）不得按 italic 剥，
 *  否则 '**x**' 会被误判成 italic 而剥成 '*x*'（加粗静默丢失） */
function wrappedByOddStars(text: string): boolean {
  return starRun(text, 0) % 2 === 1 && starRunBefore(text, text.length) % 2 === 1
}

export function applyMarkdownInlineFormat(content: string, from: number, to: number, format: MarkdownFormat): FormatResult {
  assertValidRange(content, from, to)
  const [opening, closing] = inlineMarkers[format]
  // 空选区（光标）：插入标记对、光标居中，作者可直接输入内容（友好骨架，与块级/插入类同口径）
  if (from === to) {
    const marker = `${opening}${closing}`
    const cursor = from + opening.length
    return {
      content: `${content.slice(0, from)}${marker}${content.slice(to)}`,
      changeFrom: from,
      changeTo: to,
      replacement: marker,
      selectionFrom: cursor,
      selectionTo: cursor
    }
  }
  const selectedText = content.slice(from, to)
  // '*' 与 '**' 同字符：italic 剔除要求星号连长度恰为 1，防止把 bold 标记误剥成半截
  const singleStar = format === 'italic'

  // Toggle 语义：选区两端已有同种标记时剔除而非重复包裹（避免产出 ****x**** 破损标记）。
  // 情形一：标记在选区内部（如整段选中 '**x**'）——保留内层文本，选区随之收缩
  if (
    selectedText.length >= opening.length + closing.length
    && selectedText.startsWith(opening)
    && selectedText.endsWith(closing)
    && (!singleStar || (selectedText.length > opening.length + closing.length && wrappedByOddStars(selectedText)))
  ) {
    const inner = selectedText.slice(opening.length, selectedText.length - closing.length)
    return {
      content: `${content.slice(0, from)}${inner}${content.slice(to)}`,
      changeFrom: from,
      changeTo: to,
      replacement: inner,
      selectionFrom: from,
      selectionTo: from + inner.length
    }
  }
  // 情形二：标记紧贴选区外侧（应用格式后选区停在标记内侧，再次触发应剔除）——扩大变更范围剥掉外层标记
  const outerFrom = from - opening.length
  const outerTo = to + closing.length
  if (
    outerFrom >= 0
    && outerTo <= content.length
    && content.startsWith(opening, outerFrom)
    && content.startsWith(closing, to)
    && (!singleStar || italicRunsOdd(content, from, to))
  ) {
    return {
      content: `${content.slice(0, outerFrom)}${selectedText}${content.slice(outerTo)}`,
      changeFrom: outerFrom,
      changeTo: outerTo,
      replacement: selectedText,
      selectionFrom: outerFrom,
      selectionTo: outerFrom + selectedText.length
    }
  }

  const replacement = `${opening}${selectedText}${closing}`

  return {
    content: `${content.slice(0, from)}${replacement}${content.slice(to)}`,
    changeFrom: from,
    changeTo: to,
    replacement,
    selectionFrom: from + opening.length,
    selectionTo: from + opening.length + selectedText.length
  }
}

export function applyMarkdownHeading(content: string, from: number, to: number, level: number): FormatResult {
  assertValidRange(content, from, to)
  if (!Number.isInteger(level) || level < 1 || level > 6) {
    throw new Error('标题级别必须是 1 到 6')
  }
  // 光标（空选区）：按光标所在行处理——与块级格式同口径，点「标题 N」即给当前行加标题；
  // 空行不产生尾随空格的空标题节点（no-op，同块级格式的空行语义）
  if (from === to) {
    const bounds = selectedLineBounds(content, from, to)
    if (bounds.lineTo === bounds.lineFrom) return unchanged(content, from)
    const result = applyMarkdownHeading(content, bounds.lineFrom, bounds.lineTo, level)
    // 光标语义不选中整行：应用后光标落在标题文本末尾，作者可继续输入
    return { ...result, selectionFrom: result.selectionTo, selectionTo: result.selectionTo }
  }
  const headingPrefix = `${'#'.repeat(level)} `
  // from===0 时选区起点必在第 0 行内，直接取 0（lastIndexOf('\n', 0) 会误检位置 0 字符本身）
  const lineFrom = from === 0 ? 0 : content.lastIndexOf('\n', from - 1) + 1
  const lineBreak = content.indexOf('\n', to)
  const lineTo = lineBreak === -1 ? content.length : lineBreak
  const selectedSlice = content.slice(lineFrom, lineTo)
  const selectedLines = selectedSlice.split('\n')
  const replacement = selectedLines
    // 空行原样保留：拼接前缀会产生尾随空格的空标题节点（CommonMark 渲染为空标题）
    // (?:\s+|$) 兼容纯 `#` 标记行（CommonMark 空标题，如整行 '###'）：仅 `\s+` 时不剥离，再次应用会产生 `## ###`
    .map(line => line.trim() === '' ? line : `${headingPrefix}${line.replace(/^#{1,6}(?:\s+|$)/, '')}`)
    .join('\n')
  // 选区行全为空行：无任何变换发生，按 no-op 语义原样返回——
  // 否则 selectionFrom 越过新文档末尾，调用方 view.dispatch 同步抛 RangeError。
  // no-op 保留原选区（from, to）而非折叠为光标：文档未变，调用方（编辑器命令）语义上不应移动选区
  if (replacement === selectedSlice) return { ...unchanged(content, from), selectionTo: to }
  const nextContent = `${content.slice(0, lineFrom)}${replacement}${content.slice(lineTo)}`
  // 选区起点从实际 replacement 推导（不假设选区首行必被加前缀）：先跳过开头原样保留的空行
  // （每行长度 + 换行符），再跳过首个变换行的标题前缀——与首行非空时 lineFrom + headingPrefix.length 同构。
  // 上方 replacement !== selectedSlice 保证至少存在一个变换行，循环必在其前终止
  let preservedOffset = 0
  let lineIndex = 0
  while (lineIndex < selectedLines.length && selectedLines[lineIndex].trim() === '') {
    preservedOffset += selectedLines[lineIndex].length + 1
    lineIndex++
  }
  const selectionFrom = lineFrom + preservedOffset + headingPrefix.length

  return {
    content: nextContent,
    changeFrom: lineFrom,
    changeTo: lineTo,
    replacement,
    selectionFrom,
    // 上方已对 from === to 提前返回，此处必为有效选区
    selectionTo: lineFrom + replacement.length
  }
}

/** 选区覆盖的整行范围（0 基字符偏移）。空选区（from===to）解析为光标所在行。 */
function selectedLineBounds(content: string, from: number, to: number): { lineFrom: number; lineTo: number } {
  const lineFrom = from === 0 ? 0 : content.lastIndexOf('\n', from - 1) + 1
  const lineBreak = content.indexOf('\n', to)
  const lineTo = lineBreak === -1 ? content.length : lineBreak
  return { lineFrom, lineTo }
}

/** 块格式的行前缀/去除规则（toggle 语义：全部非空行已有前缀则剥除，否则逐行加前缀） */
const blockPrefixRules: Record<MarkdownBlockFormat, { add: (line: string, index: number) => string; present: RegExp; strip: RegExp }> = {
  quote: { add: line => `> ${line}`, present: /^>\s?/, strip: /^>\s?/ },
  unorderedList: { add: line => `- ${line}`, present: /^[-*+]\s(?!\[[ xX]\]\s)/, strip: /^[-*+]\s/ },
  orderedList: { add: (line, index) => `${index + 1}. ${line}`, present: /^\d+\.\s/, strip: /^\d+\.\s/ },
  taskList: { add: line => `- [ ] ${line}`, present: /^[-*+]\s\[[ xX]\]\s/, strip: /^[-*+]\s\[[ xX]\]\s/ }
}

/**
 * 块级语法（引用/无序列表/有序列表/任务列表）：逐行加前缀；全部非空行已带同种前缀时剥除（toggle）。
 * 空选区按光标所在行处理（友好：点按钮即给当前行加语法）。空行原样保留（不产生尾随空格的空节点）。
 */
export function applyMarkdownBlockFormat(content: string, from: number, to: number, format: MarkdownBlockFormat): FormatResult {
  assertValidRange(content, from, to)
  const { lineFrom, lineTo } = selectedLineBounds(content, from, to)
  const slice = content.slice(lineFrom, lineTo)
  const lines = slice.split('\n')
  const rule = blockPrefixRules[format]
  const nonBlank = lines.filter(line => line.trim() !== '')
  const allPrefixed = nonBlank.length > 0 && nonBlank.every(line => rule.present.test(line))
  let orderedIndex = 0
  const replacement = lines
    .map(line => {
      if (line.trim() === '') return line
      if (allPrefixed) return line.replace(rule.strip, '')
      const prefixed = rule.add(line, orderedIndex)
      orderedIndex += 1
      return prefixed
    })
    .join('\n')
  if (replacement === slice) return { ...unchanged(content, from), selectionTo: to }
  return {
    content: `${content.slice(0, lineFrom)}${replacement}${content.slice(lineTo)}`,
    changeFrom: lineFrom,
    changeTo: lineTo,
    replacement,
    selectionFrom: lineFrom,
    selectionTo: lineFrom + replacement.length
  }
}

/**
 * 插入类语法：
 * - 代码块：有选区则用围栏包裹选中文本，无选区插入空围栏且光标落在围栏内空行；
 * - 分割线：独立成行插入（有选区时替换该区间）；
 * - 链接/图片：`[]()` / `![]()`，无选区光标落 `[]` 内、有选区以选中文本作链接文字/图片 alt、光标落 `()` 内。
 * （表格改由 applyMarkdownTable + 可视化行列选择承担。）
 */
export function applyMarkdownInsert(content: string, from: number, to: number, format: MarkdownInsertFormat): FormatResult {
  assertValidRange(content, from, to)
  const selected = content.slice(from, to)
  if (format === 'codeBlock') {
    const inner = selected === '' ? '' : `\n${selected}\n`
    const replacement = '```' + inner + '\n```'
    // 无选区：光标落在首行围栏后的空行；有选区：光标落在末行围栏后
    const cursor = from + (selected === '' ? 4 : replacement.length)
    return {
      content: `${content.slice(0, from)}${replacement}${content.slice(to)}`,
      changeFrom: from,
      changeTo: to,
      replacement,
      selectionFrom: cursor,
      selectionTo: cursor
    }
  }
  if (format === 'link' || format === 'image') {
    const prefix = format === 'image' ? '!' : ''
    const replacement = `${prefix}[${selected}]()`
    // 无选区：光标落 `[]` 内（`!` + `[` 之后）；有选区：光标落 `()` 内（尾 `)` 之前）
    const cursor = selected === ''
      ? from + prefix.length + 1
      : from + replacement.length - 1
    return {
      content: `${content.slice(0, from)}${replacement}${content.slice(to)}`,
      changeFrom: from,
      changeTo: to,
      replacement,
      selectionFrom: cursor,
      selectionTo: cursor
    }
  }
  // hr：独立成行，前后各留一空行避免与相邻段落粘连
  const hr = '---'
  const before = from > 0 && content[from - 1] !== '\n' ? '\n' : ''
  const after = to < content.length && content[to] !== '\n' ? '\n' : ''
  const full = `${before}${hr}${after}`
  const cursor = from + full.length
  return {
    content: `${content.slice(0, from)}${full}${content.slice(to)}`,
    changeFrom: from,
    changeTo: to,
    replacement: full,
    selectionFrom: cursor,
    selectionTo: cursor
  }
}

/**
 * 插入 GFM 表格骨架：`cols` 列、`rows` 总行（首行表头 + 分隔行 + rows-1 数据行）。
 * 行列数由可视化选择器给出（对不熟悉 Markdown 的作者友好：网格点选而非手写语法）。
 */
export function applyMarkdownTable(content: string, from: number, to: number, rows: number, cols: number): FormatResult {
  assertValidRange(content, from, to)
  const safeRows = Math.max(1, Math.trunc(rows))
  const safeCols = Math.max(1, Math.trunc(cols))
  const emptyRow = `|${'  |'.repeat(safeCols)}`
  const separatorRow = `|${' --- |'.repeat(safeCols)}`
  const lines = [emptyRow, separatorRow]
  for (let r = 1; r < safeRows; r++) lines.push(emptyRow)
  const replacement = lines.join('\n')
  // 光标落首格（首个 `| ` 之后），作者可直接开始输入
  const cursor = from + 2
  return {
    content: `${content.slice(0, from)}${replacement}${content.slice(to)}`,
    changeFrom: from,
    changeTo: to,
    replacement,
    selectionFrom: cursor,
    selectionTo: cursor
  }
}

/** 选区范围校验：applyMarkdownInlineFormat 与 applyMarkdownHeading 共用 */
function assertValidRange(content: string, from: number, to: number): void {
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from || to > content.length) {
    throw new Error('选区范围无效')
  }
}

function unchanged(content: string, position: number): FormatResult {
  return { content, changeFrom: position, changeTo: position, replacement: '', selectionFrom: position, selectionTo: position }
}

/** 列表行解析结果：indent 缩进、marker 行首标记（含尾随空白，如 `- ` / `1. `）、rest 标记之后的内容 */
interface MarkdownListLine {
  indent: string
  marker: string
  ordered: boolean
  number: number
  rest: string
}

/** 解析列表行（无序/有序/任务列表均为列表行）；非列表行返回 null */
export function parseMarkdownListLine(line: string): MarkdownListLine | null {
  const ordered = /^(\s*)(\d+)\.(\s+)(.*)$/.exec(line)
  if (ordered) {
    return { indent: ordered[1], marker: `${ordered[2]}.${ordered[3]}`, ordered: true, number: Number(ordered[2]), rest: ordered[4] }
  }
  const unordered = /^(\s*)([-*+])(\s+)(.*)$/.exec(line)
  if (unordered) {
    return { indent: unordered[1], marker: `${unordered[2]}${unordered[3]}`, ordered: false, number: 0, rest: unordered[4] }
  }
  return null
}

/**
 * 列表行回车续行（列表键盘增强）：
 * - 光标所在行是列表且非空 → 在光标处插入换行 + 同缩进标记（有序列表自动 +1；任务列表补 `[ ] `）；
 * - 空列表项（含空任务项）→ 删除该项内容跳出列表；
 * - 非列表行返回 null，让位 CM 默认 Enter（插入换行）。
 */
export function continueMarkdownList(content: string, pos: number): FormatResult | null {
  const { lineFrom, lineTo } = selectedLineBounds(content, pos, pos)
  const info = parseMarkdownListLine(content.slice(lineFrom, lineTo))
  if (!info) return null
  const trimmed = info.rest.trim()
  const isEmptyItem = trimmed === '' || /^\[[ xX]\]$/.test(trimmed)
  if (isEmptyItem) {
    return {
      content: `${content.slice(0, lineFrom)}${content.slice(lineTo)}`,
      changeFrom: lineFrom,
      changeTo: lineTo,
      replacement: '',
      selectionFrom: lineFrom,
      selectionTo: lineFrom
    }
  }
  let nextMarker = info.marker
  if (info.ordered) nextMarker = info.marker.replace(/^\d+/, String(info.number + 1))
  else if (/^\[[ xX]\]/.test(info.rest)) nextMarker = `${info.marker}[ ] `
  const insertion = `\n${info.indent}${nextMarker}`
  return {
    content: `${content.slice(0, pos)}${insertion}${content.slice(pos)}`,
    changeFrom: pos,
    changeTo: pos,
    replacement: insertion,
    selectionFrom: pos + insertion.length,
    selectionTo: pos + insertion.length
  }
}

/**
 * 列表选区缩进/反缩进（Tab / Shift-Tab）：缩进对每个非空行加两个空格，反缩进移除最多两个前导空格。
 * 选区内无列表行时返回 null（让位 CM 默认 Tab 行为）。
 */
export function indentMarkdownListLines(content: string, from: number, to: number, outdent: boolean): FormatResult | null {
  assertValidRange(content, from, to)
  const { lineFrom, lineTo } = selectedLineBounds(content, from, to)
  const slice = content.slice(lineFrom, lineTo)
  const lines = slice.split('\n')
  if (!lines.some(line => parseMarkdownListLine(line) !== null)) return null
  const replacement = lines
    .map(line => {
      if (line.trim() === '') return line
      return outdent ? line.replace(/^ {1,2}/, '') : `  ${line}`
    })
    .join('\n')
  if (replacement === slice) return null
  return {
    content: `${content.slice(0, lineFrom)}${replacement}${content.slice(lineTo)}`,
    changeFrom: lineFrom,
    changeTo: lineTo,
    replacement,
    selectionFrom: lineFrom,
    selectionTo: lineFrom + replacement.length
  }
}
