/**
 * 选区改写内容拼接（单一真源 src/shared/content-splice.ts）单测。
 *
 * 钉的契约（每组用例一条真实输出文本/边界）：
 * - isContentMutationRequest 的 rewrite/generate 判定面；
 * - 选区定位：整行选区（CRLF 源文件的行号定位与行尾分隔符长度回退）、部分行选区
 *   （行内列偏移映射回原始偏移，避免整行替换吞掉同行选区外文本）、无行号时按文本定位；
 *   四条拒绝边界（行号非法 / 行号越界 / 选中文本已变化 / 无行号且存在多个位置）；
 * - 整篇与片段的判别：前后缀强边界证明成立即整篇采用（含 CRLF 原文与 CRLF 输出的偏移映射、
 *   结构复算逐字相等）；输出携带选区外原文却证明不出完整边界时拒绝（前缀锚定 / 后缀锚定 /
 *   长边界出现在中段三种锚点形态各钉一条）；
 * - 零变更拒绝分两处判定：归一形态相等（模型原样回显整篇）与原始形态相等（行尾差异导致的同文）；
 * - 行起点表的单一真源：行数一律经 lineStarts().length 取，孤立 \r 与 CRLF 混排下不与行切分漂移。
 */
import { describe, expect, it } from 'vitest'
import {
  isContentMutationRequest,
  spliceSelection,
} from '../../../src/shared/content-splice'
import { C } from '../../../src/shared/app-config'

/** 强边界门槛（字符数，真源 constants.json 的 agentContext.selectionRewriteMinBoundaryChars）：
 *  前后缀各自 trim 后必须达到该长度且落在行边界，整篇边界证明才可能成立 */
const MIN_BOUNDARY = C().agentContext.selectionRewriteMinBoundaryChars
/** 足够长的前边界（整行，≥ MIN_BOUNDARY） */
const HEAD = '开头一段足够长的前置正文行'.repeat(3)
/** 足够长的后边界（整行，≥ MIN_BOUNDARY） */
const TAIL = '结尾一段足够长的后置正文行'.repeat(3)
/** 选区原文（独占一行，前后各一个换行） */
const SELECTED = '选中段落甲'
/** 选区的改写结果 */
const REPLACED = '选中段落乙改写'

describe('isContentMutationRequest', () => {
  it('rewrite 与 generate 且带源路径时判为改写类请求，其余一律否', () => {
    expect(isContentMutationRequest('伏笔/第一章伏笔.md', 'rewrite')).toBe(true)
    expect(isContentMutationRequest('伏笔/第一章伏笔.md', 'generate')).toBe(true)
    // 缺源路径、带路径但动作不是改写、两个参数都缺：都不是改写类请求
    expect(isContentMutationRequest(undefined, 'rewrite')).toBe(false)
    expect(isContentMutationRequest('伏笔/第一章伏笔.md', 'chat')).toBe(false)
    expect(isContentMutationRequest('伏笔/第一章伏笔.md', undefined)).toBe(false)
  })
})

describe('选区定位：整行选区', () => {
  it('按行号定位整行选区：只替换选中行，CRLF 行尾与 CRLF 结尾换行原样保留', () => {
    const original = '第一行\r\n第二行选区\r\n第三行\r\n'
    expect(spliceSelection(original, '第二行选区', { startLine: 2, endLine: 2 }, '替换行'))
      .toBe('第一行\r\n替换行\r\n第三行\r\n')
  })

  it('CRLF 原文 + 模型 LF 多行输出：替换文本按原文行尾归一（不落成混合行尾文件）', () => {
    const original = '第一行\r\n第二行选区\r\n第三行\r\n'
    expect(spliceSelection(original, '第二行选区', { startLine: 2, endLine: 2 }, '替换一\n替换二'))
      .toBe('第一行\r\n替换一\r\n替换二\r\n第三行\r\n')
  })

  it('编辑器传入的 selectedText 不含末行行尾换行时同样视为未变化（末尾换行宽容）', () => {
    const original = '第一行\n第二行选区\n第三行\n'
    // 按行号取到的 selected 含末行行尾换行，编辑器传入的 selectedText 不含——两种形态都必须放行
    expect(spliceSelection(original, '第二行选区', { startLine: 2, endLine: 2 }, '替换行'))
      .toBe('第一行\n替换行\n第三行\n')
  })

  it('多行选区按起止行号整体替换，行尾分隔符长度按实际换行形态回退', () => {
    const original = '第一行\n第二行\n第三行\n第四行\n'
    expect(spliceSelection(original, '第二行\n第三行', { startLine: 2, endLine: 3 }, '合并行'))
      .toBe('第一行\n合并行\n第四行\n')
  })

  it('选区跨到文件最后一行：end 取串尾，结尾换行不参与拼接', () => {
    const original = '第一行\n末行选区'
    expect(spliceSelection(original, '末行选区', { startLine: 2, endLine: 2 }, '新末行'))
      .toBe('第一行\n新末行')
  })

  it('行号非整数或起止倒置：按「选区范围无效」拒绝', () => {
    const original = '第一行\n第二行\n'
    expect(() => spliceSelection(original, '第一行', { startLine: 1.5, endLine: 2 }, 'x')).toThrow('选区范围无效')
    expect(() => spliceSelection(original, '第一行', { startLine: 2, endLine: 1 }, 'x')).toThrow('选区范围无效')
    // 行号从 1 起：0 视为越界形态
    expect(() => spliceSelection(original, '第一行', { startLine: 0, endLine: 1 }, 'x')).toThrow('选区范围无效')
  })

  it('行号超出源文件行数：按「选区范围超出源文件」拒绝', () => {
    expect(() => spliceSelection('第一行\n第二行\n', '第一行', { startLine: 1, endLine: 9 }, 'x'))
      .toThrow('选区范围超出源文件')
  })
})

describe('选区定位：部分行选区', () => {
  it('行内列偏移按选中文本精确定位：同行选区外文本不被整行替换吞掉', () => {
    const original = '甲乙丙\n丁戊己\n'
    expect(spliceSelection(original, '乙', { startLine: 1, endLine: 1 }, '乙改')).toBe('甲乙改丙\n丁戊己\n')
  })

  it('选中文本在行号范围内已不存在：按「选中文本已变化」拒绝', () => {
    expect(() => spliceSelection('甲乙丙\n丁戊己\n', '戊', { startLine: 1, endLine: 1 }, 'x'))
      .toThrow('选中文本已变化，无法生成可靠写入')
  })

  it('选中文本在行号范围内出现多处：按「存在多个位置」拒绝（宁可不写）', () => {
    expect(() => spliceSelection('甲乙丙乙\n丁戊\n', '乙', { startLine: 1, endLine: 1 }, 'x'))
      .toThrow('选中文本在选区范围内存在多个位置，无法生成可靠写入')
  })
})

describe('选区定位：无行号时按文本定位', () => {
  it('选中文本在原文唯一出现：按文本偏移拼接', () => {
    expect(spliceSelection('第一段原文\n第二段原文\n', '第二段原文', undefined, '第二段改写'))
      .toBe('第一段原文\n第二段改写\n')
  })

  it('选中文本不存在于原文：按「不在源文件中」拒绝', () => {
    expect(() => spliceSelection('第一段原文\n', '根本不存在的一段', undefined, 'x'))
      .toThrow('选中文本不在源文件中，无法生成可靠写入')
  })

  it('选中文本在原文出现多处且无行号：按「存在多个位置」拒绝', () => {
    expect(() => spliceSelection('甲乙甲\n丙\n', '甲', undefined, 'x'))
      .toThrow('选中文本存在多个位置，缺少选区范围，无法生成可靠写入')
  })

  it('选区正好在文件末尾且不是整行：原始偏移映射溢出到串尾，仍能正确拼接', () => {
    // 归一偏移 first + 选区长度 恰等于归一串长：originalOffsetForNormalized 走「循环耗尽返回串尾」
    expect(spliceSelection('First line\nTail paragraph', 'Tail paragraph', undefined, 'New tail paragraph'))
      .toBe('First line\nNew tail paragraph')
  })

  it('选区在文件末尾且替换文本与原文行尾形态不同：按原始形态相等判零变更并拒绝', () => {
    // 归一形态判不出零变更（换行形态被归一），原始形态判得出：两道零变更判定互不替代
    expect(() => spliceSelection('甲\r\n乙', '乙', undefined, '乙')).toThrow('AI 输出未产生任何变更')
  })
})

describe('整篇与片段的判别', () => {
  it('前后缀强边界证明成立：整篇输出按原样采用（含结构复算一致）', () => {
    const original = `${HEAD}\n${SELECTED}\n${TAIL}\n`
    const document = `${HEAD}\n${REPLACED}\n${TAIL}\n`
    expect(spliceSelection(original, SELECTED, undefined, document)).toBe(document)
  })

  it('CRLF 原文与 CRLF 整篇输出：偏移映射跨过 CRLF 后整篇采用结果仍逐字等于输出', () => {
    const original = `${HEAD}\r\n${SELECTED}\r\n${TAIL}\r\n`
    const document = `${HEAD}\r\n${REPLACED}\r\n${TAIL}\r\n`
    expect(spliceSelection(original, SELECTED, undefined, document)).toBe(document)
  })

  it('前边界短于门槛：整篇输出证明不出强边界，按锚点拒绝而不静默采用为片段', () => {
    const short = '短前'
    const original = `${short}\n${SELECTED}\n${TAIL}\n`
    // 形态完整的整篇输出，前缀只有 2 字达不到门槛 → 强边界证明不成立 → 前缀锚定命中即拒绝
    expect(() => spliceSelection(original, SELECTED, undefined, `${short}\n${REPLACED}\n${TAIL}\n`))
      .toThrow('AI 输出包含选区外原文，但完整文档边界无法可靠证明；请仅输出选中片段的替换文本')
  })

  it('选区在文档端点（首行起选）：无前边界可证，按选区片段语义拼接', () => {
    const original = `${SELECTED}\n${TAIL}\n`
    // 前缀为空 → 强边界证明不成立；输出也不携带前边界原文 → 锚点不命中 → 正常按片段替换
    expect(spliceSelection(original, SELECTED, undefined, REPLACED)).toBe(`${REPLACED}\n${TAIL}\n`)
  })

  it('只给了前边界+改写段、后边界丢失：按「包含选区外原文但边界无法证明」拒绝', () => {
    const original = `${HEAD}\n${SELECTED}\n${TAIL}\n`
    expect(() => spliceSelection(original, SELECTED, undefined, `${HEAD}\n${REPLACED}`))
      .toThrow('AI 输出包含选区外原文，但完整文档边界无法可靠证明；请仅输出选中片段的替换文本')
  })

  it('只给了改写段+后边界、前边界丢失：同样按锚点拒绝', () => {
    const original = `${HEAD}\n${SELECTED}\n${TAIL}\n`
    expect(() => spliceSelection(original, SELECTED, undefined, `${REPLACED}\n${TAIL}`))
      .toThrow('AI 输出包含选区外原文，但完整文档边界无法可靠证明；请仅输出选中片段的替换文本')
  })

  it('长后边界出现在输出中段（不在首尾也不独占整行）：按长边界锚点拒绝', () => {
    const original = `${HEAD}\n${SELECTED}\n${TAIL}\n`
    expect(() => spliceSelection(original, SELECTED, undefined, `${REPLACED} ${TAIL} 尾注`))
      .toThrow('AI 输出包含选区外原文，但完整文档边界无法可靠证明；请仅输出选中片段的替换文本')
  })

  it('模型原样回显整篇原文：按归一形态零变更拒绝（不留「删除结尾换行」的琐碎写入）', () => {
    // 替换文本末尾换行被调用方 trim 掉，withTrailingNewline 补回后归一形态与原文逐字相等 → 零变更
    expect(() => spliceSelection('甲\n乙\n', '甲\n乙', undefined, '甲\n乙')).toThrow('AI 输出未产生任何变更')
  })

  it('选区在文件末尾时拼接结果补回原文结尾换行', () => {
    const original = '第一段\n末段原文\n'
    expect(spliceSelection(original, '末段原文', undefined, '末段改写')).toBe('第一段\n末段改写\n')
  })

  it('原文结尾无换行时不做换行补偿（不凭空给文件补一个结尾换行）', () => {
    expect(spliceSelection('甲\n乙', '甲', undefined, '丙')).toBe('丙\n乙')
  })

  it('原文结尾的孤立 \r（老 Mac 换行）与 CRLF/LF 同是结尾换行：替换后补回（归一口径同源）', () => {
    // 尾换行识别覆盖 CRLF/LF/CR 三种：只认 \r?\n 会把原文结尾的孤立 \r 静默删掉
    expect(spliceSelection('甲\r', '甲', undefined, '丙')).toBe('丙\r')
    expect(spliceSelection('甲\r\n', '甲', undefined, '丙')).toBe('丙\r\n')
    expect(spliceSelection('甲\n', '甲', undefined, '丙')).toBe('丙\n')
    // 末段在文件末尾（suffix 为空）时同样补回原文结尾换行
    expect(spliceSelection('第一段\r末段原文\r', '末段原文', undefined, '末段改写')).toBe('第一段\r末段改写\r')
    // 原文结尾本来就没有换行时不凭空补：三种换行形态口径一致
    expect(spliceSelection('甲\r乙', '乙', undefined, '乙改')).toBe('甲\r乙改')
    expect(spliceSelection('甲\n乙', '乙', undefined, '乙改')).toBe('甲\n乙改')
  })
})

describe('行起点表单一真源', () => {
  it('CRLF、LF 与孤立 \r 混排下按行号定位与「行数越界」判定同源于同一份行起点表', () => {
    const original = '一\r\n二\r三\n四\n'
    // 行起点表按 CRLF 归一：四行 + 末尾换行产生的空行 = 5 个起点，第 6 行越界
    expect(() => spliceSelection(original, '四', { startLine: 6, endLine: 6 }, 'x'))
      .toThrow('选区范围超出源文件')
    // 第 4 行是「四」，取得到；第 3 行是「三」（孤立 \r 也算行边界），同样取得到
    expect(spliceSelection(original, '三', { startLine: 3, endLine: 3 }, '三改')).toBe('一\r\n二\r三改\n四\n')
    expect(spliceSelection(original, '四', { startLine: 4, endLine: 4 }, '四改')).toBe('一\r\n二\r三\n四改\n')
  })

  it('无结尾换行的末行：行号取得到且 end 取串尾（行数与 lineStarts 长度恒等）', () => {
    expect(spliceSelection('甲\r\n乙', '乙', { startLine: 2, endLine: 2 }, '乙改')).toBe('甲\r\n乙改')
  })
})

// 门槛自检：强边界用例依赖「三行重复 ≥ MIN_BOUNDARY」，常量被改动时用例应立刻显形而非悄悄改口径
it('测试前提：前后边界常量与测试夹具长度自洽', () => {
  expect([...HEAD.trim()].length).toBeGreaterThanOrEqual(MIN_BOUNDARY)
  expect([...TAIL.trim()].length).toBeGreaterThanOrEqual(MIN_BOUNDARY)
})