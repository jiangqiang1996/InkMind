// 导入文本行与字节区间原语（单一真源）：按行切分、保留原始 EOL、行区间取原始字节。
// 规则全文见仓库根 AGENTS.md §3 的「外部小说导入」段。
// 硬约束：切片必须等于源文件该行区间的原始字节（不归一 CRLF、不补尾 LF、不 trim 行尾），
// 因此本模块全程在 Buffer 字节域工作，字符串仅在需要判定/展示时用 UTF-8 解码。

/** 一行的字节区间（半开区间，行号为 1 基对外暴露）。 */
export interface LineSpan {
  /** 1 基行号 */
  line: number
  /** 起始字节偏移（含） */
  start: number
  /** 结束字节偏移（不含） */
  end: number
  /** 该行的 EOL 字节序列（'' 表示末行无终止换行） */
  eol: string
}

/** 行的展示文本（不含 EOL）。 */
export function lineText(bytes: Buffer, span: LineSpan): string {
  return bytes.subarray(span.start, span.end - Buffer.byteLength(span.eol, 'utf8')).toString('utf8')
}

const CR = 0x0d
const LF = 0x0a

/**
 * 字节域行切分。终止换行后的伪空行不产生条目（与既有 scan 脚本同口径）。
 * 混合 EOL（\r\n / \n / 孤立 \r）逐行各自保留，互不归一。
 * CRLF 必须作为一个 EOL 消费——把 \r 与 \n 当两个终止符会在每个 CRLF 后多产出一条空行，
 * 且行区间切片随之错位，字节保真承诺直接失效。
 */
export function splitLines(bytes: Buffer): LineSpan[] {
  const spans: LineSpan[] = []
  let start = 0
  let line = 1
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i]
    if (byte === LF) {
      spans.push({ line, start, end: i + 1, eol: '\n' })
      line += 1
      start = i + 1
      continue
    }
    if (byte === CR) {
      // CRLF 合并为一个 EOL；孤立 CR 也是行终止（老 Mac 风格文本）
      const isCrLf = i + 1 < bytes.length && bytes[i + 1] === LF
      const end = isCrLf ? i + 2 : i + 1
      spans.push({ line, start, end, eol: isCrLf ? '\r\n' : '\r' })
      line += 1
      start = end
      if (isCrLf) i += 1
      continue
    }
  }
  // 末行：文件末尾无终止换行时产出一条 eol='' 的行；末尾恰为换行时不产生伪空行
  if (start < bytes.length) {
    spans.push({ line, start, end: bytes.length, eol: '' })
  }
  return spans
}

/** 行数（1 基最大行号；空文件为 0）。 */
export function countLines(bytes: Buffer): number {
  const spans = splitLines(bytes)
  return spans.length === 0 ? 0 : spans[spans.length - 1].line
}

/**
 * 取 [startLine, endLine] 闭区间的原始字节。
 * 两端越界时按实际可用范围收敛（如 (1, 99) 取到末行，(0, 1) 取到第 1 行）；
 * 行号 1 基；startLine > endLine、非整数行号或闭区间与可用行无交集返回空 Buffer。
 */
export function sliceByLineRange(bytes: Buffer, spans: readonly LineSpan[], startLine: number, endLine: number): Buffer {
  if (spans.length === 0 || startLine > endLine) return Buffer.alloc(0)
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine)) return Buffer.alloc(0)
  let first: LineSpan | undefined
  let last: LineSpan | undefined
  for (const span of spans) {
    if (span.line < startLine || span.line > endLine) continue
    if (!first) first = span
    last = span
  }
  if (!first || !last) return Buffer.alloc(0)
  return bytes.subarray(first.start, last.end)
}



/** 行首缩进与空白（判定「独立成段」用）。 */
export function isBlankLine(text: string): boolean {
  return text.trim().length === 0
}

/** 是否为句读收尾（排除正文句误判为标题）。 */
export function endsWithPunctuation(text: string): boolean {
  return /[。！？；，、…—～!?;,."'』」）)】]\s*$/.test(text)
}
