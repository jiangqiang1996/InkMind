/**
 * 单元测试：导入文本行与字节区间原语（行切分 / EOL 保留 / 行区间取原始字节 / 对账）。
 * 真源 src/shared/import-text.ts，规则全文见仓库根 AGENTS.md §3「外部小说导入」段。
 */
import { describe, it, expect } from 'vitest'
import {
  countLines,
  endsWithPunctuation,
  isBlankLine,
  lineText,
  sliceByLineRange,
  splitLines,
} from '../../../src/shared/import-text.js'

describe('import-text / 行切分', () => {
  it('LF 结尾：末行无终止换行时不产生伪空行', () => {
    const bytes = Buffer.from('甲\n乙\n丙', 'utf8')
    const spans = splitLines(bytes)
    expect(spans).toHaveLength(3)
    expect(spans.map(span => span.eol)).toEqual(['\n', '\n', ''])
    expect(countLines(bytes)).toBe(3)
  })

  it('CRLF 结尾：EOL 逐行保留，互不归一', () => {
    const bytes = Buffer.from('甲\r\n乙\r\n丙', 'utf8')
    const spans = splitLines(bytes)
    expect(spans.map(span => span.eol)).toEqual(['\r\n', '\r\n', ''])
    expect(lineText(bytes, spans[0]!)).toBe('甲')
  })

  it('混合 EOL（LF / CRLF / 孤立 CR）各自保留', () => {
    const bytes = Buffer.from('甲\n乙\r\n丙\r丁', 'utf8')
    const spans = splitLines(bytes)
    expect(spans.map(span => span.eol)).toEqual(['\n', '\r\n', '\r', ''])
    expect(spans.map(span => lineText(bytes, span))).toEqual(['甲', '乙', '丙', '丁'])
  })

  it('文件以终止换行结尾时不产生尾部空行', () => {
    const bytes = Buffer.from('甲\n乙\n', 'utf8')
    expect(splitLines(bytes)).toHaveLength(2)
    expect(countLines(bytes)).toBe(2)
  })

  it('空文件与单行空文本', () => {
    expect(splitLines(Buffer.alloc(0))).toHaveLength(0)
    expect(countLines(Buffer.alloc(0))).toBe(0)
    expect(splitLines(Buffer.from('', 'utf8'))).toHaveLength(0)
  })

  it('行号 1 基且连续', () => {
    const bytes = Buffer.from('一\n二\n三\n四', 'utf8')
    expect(splitLines(bytes).map(span => span.line)).toEqual([1, 2, 3, 4])
  })

  it('行内保留原始空白（不 trim）', () => {
    const bytes = Buffer.from('  甲  \n', 'utf8')
    const spans = splitLines(bytes)
    expect(lineText(bytes, spans[0]!)).toBe('  甲  ')
  })

  it('多字节字符的行区间按字节而非字符计算', () => {
    const bytes = Buffer.from('甲乙丙丁', 'utf8')
    const spans = splitLines(bytes)
    expect(spans[0]!.start).toBe(0)
    expect(spans[0]!.end).toBe(12)
  })
})

describe('import-text / 行区间取原始字节', () => {
  it('区间切片逐字节等于源文件对应片段', () => {
    const source = '第一章\n正文甲\n正文乙\n第二章\n正文丙'
    const bytes = Buffer.from(source, 'utf8')
    const spans = splitLines(bytes)
    expect(sliceByLineRange(bytes, spans, 2, 3).toString('utf8')).toBe('正文甲\n正文乙\n')
    expect(sliceByLineRange(bytes, spans, 1, 1).toString('utf8')).toBe('第一章\n')
    expect(sliceByLineRange(bytes, spans, 4, 5).toString('utf8')).toBe('第二章\n正文丙')
  })

  it('CRLF 源文件的区间切片保留 CRLF（不归一为 LF）', () => {
    const bytes = Buffer.from('甲\r\n乙\r\n', 'utf8')
    const spans = splitLines(bytes)
    const slice = sliceByLineRange(bytes, spans, 1, 2)
    expect(slice.toString('utf8')).toBe('甲\r\n乙\r\n')
    expect(slice.includes(Buffer.from('\r\n', 'utf8'))).toBe(true)
  })

  it('末行无 EOL 时区间切片不补尾换行', () => {
    const bytes = Buffer.from('甲\n乙', 'utf8')
    const spans = splitLines(bytes)
    const slice = sliceByLineRange(bytes, spans, 2, 2)
    expect(slice.toString('utf8')).toBe('乙')
    expect(slice.toString('utf8').endsWith('\n')).toBe(false)
  })

  it('反向区间与空行数返回空 Buffer', () => {
    const bytes = Buffer.from('甲\n乙', 'utf8')
    const spans = splitLines(bytes)
    expect(sliceByLineRange(bytes, spans, 3, 1).length).toBe(0)
    expect(sliceByLineRange(bytes, spans, 1, 1).length).toBeGreaterThan(0)
  })

  it('越界行号按实际可用范围收敛（文档契约：endLine 超末行取到末行，startLine < 1 从首行起）', () => {
    const bytes = Buffer.from('甲\n乙', 'utf8')
    const spans = splitLines(bytes)
    expect(sliceByLineRange(bytes, spans, 1, 99).toString('utf8')).toBe('甲\n乙')
    expect(sliceByLineRange(bytes, spans, 0, 1).toString('utf8')).toBe('甲\n')
    expect(sliceByLineRange(bytes, spans, 0, 99).toString('utf8')).toBe('甲\n乙')
    // 完全落在可用行之外或与可用行无交集仍返回空
    expect(sliceByLineRange(bytes, spans, 99, 100).length).toBe(0)
    expect(sliceByLineRange(bytes, spans, 0, 0).length).toBe(0)
    // 非整数行号不误选全部行
    expect(sliceByLineRange(bytes, spans, Number.NaN, 1).length).toBe(0)
    expect(sliceByLineRange(bytes, spans, 1, 1.5).length).toBe(0)
  })

  it('空文件切片恒空', () => {
    const bytes = Buffer.alloc(0)
    expect(sliceByLineRange(bytes, splitLines(bytes), 1, 5).length).toBe(0)
  })
})

describe('import-text / 行判定', () => {
  it('空白行判定覆盖空串、纯空格与制表符', () => {
    expect(isBlankLine('')).toBe(true)
    expect(isBlankLine('   ')).toBe(true)
    expect(isBlankLine('\t\t')).toBe(true)
    expect(isBlankLine('甲')).toBe(false)
  })

  it('句读收尾判定覆盖中英文与闭合符号', () => {
    for (const text of ['起风。', '起风！', '起风？', '起风，', '起风；', '起风…', 'Rise.', 'Rise!', 'What?']) {
      expect(endsWithPunctuation(text), text).toBe(true)
    }
    for (const text of ['起风', 'Rise', '第一卷 风起']) {
      expect(endsWithPunctuation(text), text).toBe(false)
    }
  })

  })
