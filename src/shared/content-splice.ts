// 选区改写内容拼接（单一真源）：把模型针对「编辑器选区」输出的替换文本拼回原文，
// 得到可直接落盘的完整文件内容。
//
// 判定难点在于模型有时输出整个文件、有时只输出选中片段。本模块用「前后缀边界证明」
// 区分两种形态：能证明首尾完整贴合即按整篇采用，否则按选区片段替换；输出携带选区外
// 原文却证明不出完整边界时拒绝，宁可不写也不静默把整篇输出覆盖到短选区上。
import { C } from './app-config.js'

export interface SelectionRange {
  startLine: number
  endLine: number
}

/** 改写类请求判定（rewrite/generate 才携带 sourcePath 与 actionType 语义） */
export function isContentMutationRequest(sourcePath?: string, actionType?: string): boolean {
  return Boolean(sourcePath && (actionType === 'rewrite' || actionType === 'generate'))
}

/** 恒 trim 首尾空白，补回原文结尾换行（口径单一来源）：否则模型原样回显原文时
 *  生成「删除结尾换行」的琐碎写入，落盘即丢原文末尾空行。原文结尾无换行时不补偿。
 *  结尾换行识别与归一口径同源：孤立 \r（老 Mac 换行）同样是行分隔符（见
 *  normalizeLineEndings 的 /\r\n?|\n/ 切分），不补偿会把原文结尾的 \r 静默删掉。 */
function withTrailingNewline(originalContent: string, replacement: string): string {
  const trailing = originalContent.match(/(?:\r\n?|\n)$/)?.[0] ?? ''
  const replacementEndsWithBreak = /(?:\r\n?|\n)$/.test(replacement)
  return trailing && !replacementEndsWithBreak ? replacement + trailing : replacement
}

// 归一口径含孤立 \r（老 Mac 换行），与本模块 lineStarts 的行切分自洽；
// 注意渲染端打字机等值判定仅归一 CRLF，跨层全等比较不得依赖本函数的口径。
function normalizeLineEndings(value: string): string {
  return value.replace(/\r\n?/g, '\n')
}

/**
 * 行起点表（正文行切分的单一真源）。
 *
 * 返回的起点数恒等于「按 /\r\n?|\n/ 切分得到的行数」——两者此前各写一份实现，
 * 一旦行边界判定漂移（孤立 \r、行尾换行），按行号定位的选区就会与实际内容错位。
 * 故行数一律经 starts.length 取，不再单独 split 一份。
 */
function lineStarts(content: string): number[] {
  const starts = [0]
  for (let i = 0; i < content.length; i++) {
    if (content[i] === '\r') {
      if (content[i + 1] === '\n') i++
      starts.push(i + 1)
    } else if (content[i] === '\n') {
      starts.push(i + 1)
    }
  }
  return starts
}

/** 把统一换行字符串中的偏移映射回原始内容偏移（可指定原始起点，供行范围内二次定位复用）。 */
function originalOffsetForNormalized(content: string, normalizedOffset: number, fromOriginal = 0): number {
  let normalizedIndex = 0
  for (let originalIndex = fromOriginal; originalIndex < content.length; originalIndex++) {
    if (normalizedIndex === normalizedOffset) return originalIndex
    if (content[originalIndex] === '\r' && content[originalIndex + 1] === '\n') {
      originalIndex++
    }
    normalizedIndex++
  }
  return content.length
}

function resolveSelection(content: string, selectedText: string, range?: SelectionRange): { start: number; end: number } {
  const normalized = normalizeLineEndings(content)
  const normalizedSelected = normalizeLineEndings(selectedText)
  if (range) {
    if (!Number.isInteger(range.startLine) || !Number.isInteger(range.endLine) || range.startLine < 1 || range.endLine < range.startLine) {
      throw new Error('选区范围无效')
    }
    const starts = lineStarts(content)
    const lineCount = starts.length
    if (range.endLine > lineCount) throw new Error('选区范围超出源文件')
    const start = starts[range.startLine - 1]
    const nextLineStart = range.endLine < lineCount ? starts[range.endLine] : content.length
    // 行尾分隔符长度：nextLineStart 恒 ≤ content.length，slice 越界安全（负索引返回短前缀，不等于 '\r\n'）
    const separatorLength = content.slice(nextLineStart - 2, nextLineStart) === '\r\n' ? 2 : 1
    const end = range.endLine < lineCount ? nextLineStart - separatorLength : content.length
    const selected = content.slice(start, end)
    // 按行号定位的选区可能包含末行行尾换行，而编辑器传入的 selectedText 通常不含：
    // 比较时对 selected 做末尾换行宽容处理，任一形式相等即视为选区未变化
    const trimmedSelected = selected.replace(/\r?\n$/, '')
    if (
      normalizeLineEndings(selected) === normalizedSelected ||
      normalizeLineEndings(trimmedSelected) === normalizedSelected
    ) {
      return { start, end }
    }
    // 部分行选区：在行号范围内用 selectedText 精确切片定位（行内列偏移），
    // 避免整行替换吞掉选区外的同行文本
    const normalizedRange = normalizeLineEndings(selected)
    const offsetInRange = normalizedRange.indexOf(normalizedSelected)
    if (offsetInRange < 0) throw new Error('选中文本已变化，无法生成可靠写入')
    if (normalizedRange.indexOf(normalizedSelected, offsetInRange + normalizedSelected.length) >= 0) {
      throw new Error('选中文本在选区范围内存在多个位置，无法生成可靠写入')
    }
    const absStart = originalOffsetForNormalized(content, offsetInRange, start)
    const absEnd = originalOffsetForNormalized(content, offsetInRange + normalizedSelected.length, start)
    return { start: absStart, end: absEnd }
  }
  const first = normalized.indexOf(normalizedSelected)
  if (first < 0) throw new Error('选中文本不在源文件中，无法生成可靠写入')
  if (normalized.indexOf(normalizedSelected, first + normalizedSelected.length) >= 0) {
    throw new Error('选中文本存在多个位置，缺少选区范围，无法生成可靠写入')
  }
  return {
    start: originalOffsetForNormalized(content, first),
    end: originalOffsetForNormalized(content, first + normalizedSelected.length),
  }
}

/**
 * 归一化「选区改写」内容。整篇输出只有在选区两侧都具备足够长、完整行边界的前后缀，
 * 并分别精确贴住整篇输出首尾时才可采用；中段再按替换文本边界映射回原始输出切片，
 * 保证采用结果与选区替换一致。短边界、文档端点选区、只保留单侧上下文或任何无法唯一
 * 分解的输出均拒绝，防止把整篇模型输出拼到短选区后静默删除正文。
 */
export function spliceSelection(
  originalContent: string,
  selectedText: string,
  selectionRange: SelectionRange | undefined,
  replacement: string,
): string {
  const { start, end } = resolveSelection(originalContent, selectedText, selectionRange)
  const prefix = originalContent.slice(0, start)
  const suffix = originalContent.slice(end)
  // extractReplacementText 会 trim 输出首尾；整篇边界证明使用补回原文结尾换行后的候选，
  // 避免模型已给出完整文档仅因末尾换行被 trim 就误判为歧义。
  const candidateReplacement = withTrailingNewline(originalContent, replacement)
  const normalizedOutput = normalizeLineEndings(candidateReplacement)
  if (normalizedOutput === normalizeLineEndings(originalContent)) throw new Error('AI 输出未产生任何变更')
  const normalizedPrefix = normalizeLineEndings(prefix)
  const normalizedSuffix = normalizeLineEndings(suffix)
  const minimumBoundaryChars = C().agentContext.selectionRewriteMinBoundaryChars
  const boundaryLength = (value: string): number => [...value.trim()].length
  const prefixAtLineBoundary = start === 0 || originalContent[start - 1] === '\n' || originalContent[start - 1] === '\r'
  const suffixAtLineBoundary = end === originalContent.length || originalContent[end] === '\n' || originalContent[end] === '\r'
  const hasStrongPrefix = boundaryLength(prefix) >= minimumBoundaryChars && prefixAtLineBoundary
  const hasStrongSuffix = boundaryLength(suffix) >= minimumBoundaryChars && suffixAtLineBoundary

  // 首尾精确贴合同时证明前后缀边界顺序与完整性；任一侧为空、过短或落在行内都只能走选区语义。
  if (
    hasStrongPrefix
    && hasStrongSuffix
    && normalizedOutput.length >= normalizedPrefix.length + normalizedSuffix.length
    && normalizedOutput.startsWith(normalizedPrefix)
    && normalizedOutput.endsWith(normalizedSuffix)
  ) {
    const middleStart = normalizedPrefix.length
    const middleEnd = normalizedOutput.length - normalizedSuffix.length
    // 两次映射都以整篇归一串为基准（fromOriginal 缺省 0）：normalizedOffset 是全文偏移，
    // 传 fromOriginal 会把该偏移当成「相对该起点」的偏移重复累加，恒溢出到串尾使结构复算永假
    const rawMiddleStart = originalOffsetForNormalized(candidateReplacement, middleStart)
    const rawMiddleEnd = originalOffsetForNormalized(candidateReplacement, middleEnd)
    const wholeDocument = prefix + candidateReplacement.slice(rawMiddleStart, rawMiddleEnd) + suffix
    // 结构复算：整篇采用后的归一结果必须逐字等于模型输出；不一致视为边界歧义并拒绝。
    // 整篇零变更已在上方 normalizedOutput !== normalizeLineEndings(originalContent) 处判定过：
    // 此处前提成立即 wholeDocument 不可能等于 originalContent，无需重复判定
    if (normalizeLineEndings(wholeDocument) === normalizedOutput) {
      return wholeDocument
    }
  }

  // 输出明显携带选区外原文却无法证明完整边界时拒绝。锚点只认首尾或独占整行，短小姓名自然出现在
  // 替换正文中不会误触；拒绝优先于拼接出重复正文，也优先于把疑似整篇输出当片段静默覆盖。
  const trimmedPrefix = normalizedPrefix.trim()
  const trimmedSuffix = normalizedSuffix.trim()
  const prefixAnchored = trimmedPrefix.length > 0 && (
    normalizedOutput.startsWith(trimmedPrefix)
    || normalizedOutput.includes(`\n${trimmedPrefix}\n`)
    || normalizedOutput.endsWith(`\n${trimmedPrefix}`)
  )
  const suffixAnchored = trimmedSuffix.length > 0 && (
    normalizedOutput.endsWith(trimmedSuffix)
    || normalizedOutput.includes(`\n${trimmedSuffix}\n`)
    || normalizedOutput.startsWith(`${trimmedSuffix}\n`)
  )
  const longBoundaryAppears = (
    normalizedOutput.includes(trimmedPrefix) && boundaryLength(prefix) >= minimumBoundaryChars
  ) || (
    normalizedOutput.includes(trimmedSuffix) && boundaryLength(suffix) >= minimumBoundaryChars
  )
  if (prefixAnchored || suffixAnchored || longBoundaryAppears) {
    throw new Error('AI 输出包含选区外原文，但完整文档边界无法可靠证明；请仅输出选中片段的替换文本')
  }

  // 选区位于文件末尾（suffix 为空）时拼接结果同样需要结尾换行补偿（见 withTrailingNewline）。
  // 替换文本按原文行尾归一：CRLF 原文 + 模型 LF 输出会拼出混合行尾文件（diff、外部工具与
  // git 视角出现噪音行尾）。原文含 CRLF 即按 CRLF 归一（孤 \r 先归一为 LF 再提升）；
  // LF 原文替换文本原样保留。
  const normalizedReplacement = /\r\n/.test(originalContent)
    ? normalizeLineEndings(replacement).replace(/\n/g, '\r\n')
    : replacement
  const newContent = prefix + (suffix === '' ? withTrailingNewline(originalContent, normalizedReplacement) : normalizedReplacement) + suffix
  if (newContent === originalContent) throw new Error('AI 输出未产生任何变更')
  return newContent
}
