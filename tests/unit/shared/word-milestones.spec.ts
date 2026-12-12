/**
 * 字数里程碑（word-milestones）单元测试。
 *
 * 语义：逐字符累计字数（与 countWords 同规则），每 limits.wordMilestoneStep（出厂 500）字首次到达的行
 * 产生里程碑——“第 5 行某个字使累计字数达到 500 → 第 5 行标记”。
 */
import { describe, expect, it } from 'vitest'
import { computeWordMilestones } from '../../../src/shared/word-milestones'
import { countWords } from '../../../src/shared/word-count'
import { C } from '../../../src/shared/app-config'

// 里程碑步长真源 defaults/constants.json（与被测模块同源；setup 已填充出厂常量）
const WORD_MILESTONE_STEP = C().limits.wordMilestoneStep

describe('computeWordMilestones', () => {
  it('纯中文：500 字里程碑落在正确的行', () => {
    // 3 行：300 + 300 + 300 = 900 字 → 500 落在第 2 行（行内第 200 字）
    const line = '字'.repeat(300)
    const text = `${line}\n${line}\n${line}`
    const milestones = computeWordMilestones(text)
    expect(milestones).toEqual([{ words: 500, line: 2 }])
    // 扫描结果与公式计数交叉对账（两者独立计算，真实可失败）
    expect(milestones.length).toBe(Math.floor(countWords(text) / WORD_MILESTONE_STEP))
  })

  it('多里程碑按行分布', () => {
    // 每行 250 字 × 8 行 = 2000 字：500@行2, 1000@行4, 1500@行6, 2000@行8
    const line = '汉'.repeat(250)
    const text = Array(8).fill(line).join('\n')
    expect(computeWordMilestones(text)).toEqual([
      { words: 500, line: 2 },
      { words: 1000, line: 4 },
      { words: 1500, line: 6 },
      { words: 2000, line: 8 },
    ])
  })

  it('里程碑恰好落在行边界（该行第一个字符即第 500 字）', () => {
    // 第 1 行 499 字，第 2 行第 1 个字是第 500 字 → 里程碑 = 行 2
    const text = `${'甲'.repeat(499)}\n乙丙丁`
    expect(computeWordMilestones(text)).toEqual([{ words: 500, line: 2 }])
  })

  it('英文单词按“词”计数（一个词=1字），空白不计', () => {
    // 500 个单词，每行 100 词：500@行5
    const words = Array(100).fill('word').join(' ')
    const text = Array(5).fill(words).join('\n')
    expect(countWords(text)).toBe(500)
    expect(computeWordMilestones(text)).toEqual([{ words: 500, line: 5 }])
  })

  it('中英混合保持一致对账', () => {
    const text = `第一段，${'中'.repeat(240)}。mixed words here and there。\n${'文'.repeat(499)}\n尾巴 abc def`
    const milestones = computeWordMilestones(text)
    expect(milestones.length).toBe(Math.floor(countWords(text) / WORD_MILESTONE_STEP))
    // 500 应落在第 2 行（第 1 行共 248 字：243 CJK + 5 个英文词）
    expect(milestones[0]).toEqual({ words: 500, line: 2 })
  })

  it('空文本与不足 500 字无里程碑', () => {
    expect(computeWordMilestones('')).toEqual([])
    expect(computeWordMilestones('短文本')).toEqual([])
    expect(computeWordMilestones('字'.repeat(499))).toEqual([])
  })

  it('空行不计字数但占行号', () => {
    // 行1: 500 字；行2 空；行3: 第 1000 字 → 里程碑 1000 在行 3
    const text = `${'零'.repeat(500)}\n\n${'壹'.repeat(500)}`
    expect(computeWordMilestones(text)).toEqual([
      { words: 500, line: 1 },
      { words: 1000, line: 3 },
    ])
  })

  it('词内符号与数字分隔符延续规则与 countWords 对齐', () => {
    // 行2：don't-know（词内 ' 与 - 延续为 1 词）、1..5（. 分隔延续为 1 串）、
    // 1-2（- 左侧是数字不延续数字串 → 1 与 2 各 1 串，- 作为独立符号按平台口径计 1 字）→ 5 字
    const text = `${'字'.repeat(499)}\ndon't-know 1..5 1-2`
    expect(countWords(text)).toBe(504)
    // 第 500 字是行2 首个词的首字符；延续字符不产生新里程碑位移
    expect(computeWordMilestones(text)).toEqual([{ words: 500, line: 2 }])
  })

  it('代理对字符（非 BMP 字母/数字）按完整码点判定序列延续', () => {
    // 𝔄(U+1D504 字母) + b 为同一字母词；𝟙(U+1D7D8/9 数字) 为同一数字串 → 行2 共 2 词
    const text = `${'字'.repeat(499)}\n𝔄b 𝟘𝟙`
    expect(countWords(text)).toBe(501)
    // 若回退按单码元判定，'b' 会误判为新序列起始，累计字数与里程碑行都会错位
    expect(computeWordMilestones(text)).toEqual([{ words: 500, line: 2 }])
  })

  it('换行判定与 CodeMirror 行分割口径对齐（\\r\\n 与独立 \\r 均计一次换行）', () => {
    // CRLF：\r\n 只算一次换行 → 里程碑落在第 2 行
    const crlf = `${'字'.repeat(499)}\r\n乙`
    expect(computeWordMilestones(crlf)).toEqual([{ words: 500, line: 2 }])
    // 独立 \r 同样计一次换行
    const cr = `${'字'.repeat(499)}\r乙`
    expect(computeWordMilestones(cr)).toEqual([{ words: 500, line: 2 }])
  })

  it('汉字数字「〇」被左侧数字串吞并计 0（与 countWords 对齐）', () => {
    // '1〇5' 整串计 1 字：〇 同时命中 CJK 与数字正则，位于数字串延续位权重为 0
    const text = `1〇5\n${'字'.repeat(499)}`
    expect(countWords(text)).toBe(500)
    expect(computeWordMilestones(text)).toEqual([{ words: 500, line: 2 }])
  })

  it('「〇」位于序列起始位按 CJK 计 1（〇1 为 2 字，与 countWords 对齐）', () => {
    const text = `〇1\n${'字'.repeat(498)}`
    expect(countWords(text)).toBe(500)
    expect(computeWordMilestones(text)).toEqual([{ words: 500, line: 2 }])
  })
})
