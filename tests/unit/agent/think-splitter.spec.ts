/**
 * think 标签切分器单测：流式 delta 中被劈开的思考标签切分与未闭合收尾。
 *
 * 覆盖：
 * - 完整文本一次性切分（含多个 think 块与正文交错，兼容短标签与尖括号 thinking 两套配置）
 * - 标签跨 delta 劈开仍正确识别
 * - 未闭合 think 块 flush 收尾（宽容归属思考）
 * - stripThinkTags：纯文本提取（settled 兜底用）
 * - 标签配置校验（空标签 / 开闭重叠）
 */
import { afterEach, describe, expect, it } from 'vitest'
import { C, setAppConstants } from '../../../src/shared/app-config.js'
import { ThinkTagSplitter, splitThinkTags, stripThinkTags, stripThinkTagLiterals, type ThinkSplitPiece } from '../../../src/main/agent/think-splitter.js'

const [SHORT_OPEN, LONG_OPEN] = C().limits.thinkOpenTags
const [SHORT_CLOSE, LONG_CLOSE] = C().limits.thinkCloseTags

/** 逐 delta 喂入并拼合全部 piece（模拟流式路径） */
function feedStreaming(deltas: string[]): ThinkSplitPiece[] {
  const splitter = new ThinkTagSplitter()
  const pieces = deltas.flatMap(delta => splitter.feed(delta))
  return [...pieces, ...splitter.flush()]
}

describe('ThinkTagSplitter 流式切分', () => {
  it('出厂配置同时包含短标签与尖括号 thinking 标签', () => {
    expect(SHORT_OPEN).toBe('<' + 'think>')
    expect(SHORT_CLOSE).toBe('</' + 'think>')
    expect(LONG_OPEN).toBe('<' + 'thinking>')
    expect(LONG_CLOSE).toBe('</' + 'thinking>')
  })

  it('无 think 标签：含其他 XML 干扰标签的文本整段归正文', () => {
    const pieces = splitThinkTags('前文<干扰>忽略</干扰>无关')
    expect(pieces).toEqual([{ reasoning: false, text: '前文<干扰>忽略</干扰>无关' }])
  })

  it('单个短标签 think 块：思考与正文分离', () => {
    const pieces = splitThinkTags(`${SHORT_OPEN}内心独白${SHORT_CLOSE}正式回答`)
    expect(pieces).toEqual([
      { reasoning: true, text: '内心独白' },
      { reasoning: false, text: '正式回答' },
    ])
  })

  it('单个尖括号 thinking 块：思考与正文分离', () => {
    const pieces = splitThinkTags(`${LONG_OPEN}重建季节脉络${LONG_CLOSE}修订后的答案`)
    expect(pieces).toEqual([
      { reasoning: true, text: '重建季节脉络' },
      { reasoning: false, text: '修订后的答案' },
    ])
  })

  it('多个 think 块交错（混用两套标签）：顺序保持', () => {
    const pieces = splitThinkTags(`A${SHORT_OPEN}B${SHORT_CLOSE}C${LONG_OPEN}D${LONG_CLOSE}E`)
    expect(pieces).toEqual([
      { reasoning: false, text: 'A' },
      { reasoning: true, text: 'B' },
      { reasoning: false, text: 'C' },
      { reasoning: true, text: 'D' },
      { reasoning: false, text: 'E' },
    ])
  })

  it('标签跨 delta 劈开（标签前缀缓冲）：思考按 delta 边界分段，模式归属正确', () => {
    const pieces = feedStreaming(['正文<th', 'ink>思考', '内容</thi', 'nk>尾部'])
    expect(pieces).toEqual([
      { reasoning: false, text: '正文' },
      { reasoning: true, text: '思考' },
      { reasoning: true, text: '内容' },
      { reasoning: false, text: '尾部' },
    ])
  })

  it('尖括号 thinking 标签跨 delta 劈开（多次切分）：模式归属正确且不泄漏标签', () => {
    const pieces = feedStreaming(['正文<thin', 'king>思考', '中间', '</thin', 'king>尾部'])
    expect(pieces).toEqual([
      { reasoning: false, text: '正文' },
      { reasoning: true, text: '思考' },
      { reasoning: true, text: '中间' },
      { reasoning: false, text: '尾部' },
    ])
    expect(pieces.map(p => p.text).join('')).not.toContain('<' + 'thinking>')
  })

  it('字面开标签跨 delta 劈开（delta1 尾 "<th"、delta2 首 "ink>"）：思考模式内不泄漏字面标签到 UI', () => {
    // 网关在思考流内回显字面短标签且被 delta 劈开：前缀对开/闭标签同时判定，
    // 残留拼接为完整字面标签，可被整体剥离
    const pieces = feedStreaming([`${SHORT_OPEN}推理<th`, 'ink>更多'])
    expect(pieces).toEqual([
      { reasoning: true, text: '推理' },
      { reasoning: true, text: `${SHORT_OPEN}更多` },
    ])
    // UI 消费路径（dsh-runtime）逐 reasoning piece 应用 stripThinkTagLiterals
    const uiReasoning = pieces.map(p => (p.reasoning ? stripThinkTagLiterals(p.text) : '')).join('')
    expect(uiReasoning).toBe('推理更多')
  })

  it('长字面开标签跨 delta 劈开：剥离后不残留 thinking 字面量', () => {
    const pieces = feedStreaming([`${LONG_OPEN}推理<thin`, 'king>更多'])
    expect(pieces).toEqual([
      { reasoning: true, text: '推理' },
      { reasoning: true, text: `${LONG_OPEN}更多` },
    ])
    const uiReasoning = pieces.map(p => (p.reasoning ? stripThinkTagLiterals(p.text) : '')).join('')
    expect(uiReasoning).toBe('推理更多')
  })

  it('delta 恰好以 "<" 结尾：暂扣到下个 delta，拼接后非标签则归正文', () => {
    const first = new ThinkTagSplitter().feed('回答<')
    expect(first).toEqual([{ reasoning: false, text: '回答' }])
    const pieces = feedStreaming(['回答<', '小于号'])
    expect(pieces.map(p => p.text).join('')).toBe('回答<小于号')
    expect(pieces.every(p => !p.reasoning)).toBe(true)
  })

  it('未闭合短标签 think 块：flush 宽容收尾归属思考', () => {
    const pieces = feedStreaming([`${SHORT_OPEN}被中断的思考`])
    expect(pieces).toEqual([{ reasoning: true, text: '被中断的思考' }])
  })

  it('未闭合尖括号 thinking 块：flush 宽容收尾归属思考', () => {
    const pieces = feedStreaming([`${LONG_OPEN}被中断的思考`])
    expect(pieces).toEqual([{ reasoning: true, text: '被中断的思考' }])
  })

  it('每个 delta 可产出多个 piece（一个 delta 内含完整开闭标签）', () => {
    const pieces = feedStreaming([`${SHORT_OPEN}a${SHORT_CLOSE}${LONG_OPEN}b${LONG_CLOSE}正文`])
    expect(pieces).toEqual([
      { reasoning: true, text: 'a' },
      { reasoning: true, text: 'b' },
      { reasoning: false, text: '正文' },
    ])
  })

  it('同一位置命中多个前缀标签时优先匹配更长标签', () => {
    const original = C()
    try {
      setAppConstants({
        ...original,
        limits: { ...original.limits, thinkOpenTags: ['<t>', '<t>long'], thinkCloseTags: ['</end>'] },
      })
      const pieces = splitThinkTags('<t>long推理</end>正文')
      expect(pieces).toEqual([
        { reasoning: true, text: '推理' },
        { reasoning: false, text: '正文' },
      ])
    } finally {
      setAppConstants(original)
    }
  })
})

describe('stripThinkTags settled 兜底', () => {
  it('去除两套 think 块仅留正文', () => {
    expect(stripThinkTags(`${SHORT_OPEN}推理${SHORT_CLOSE}答案一${LONG_OPEN}再推理${LONG_CLOSE}答案二`)).toBe('答案一答案二')
  })

  it('无标签文本原样返回', () => {
    expect(stripThinkTags('纯正文')).toBe('纯正文')
  })
})

describe('stripThinkTagLiterals 原生 reasoning 流字面标签', () => {
  it('移除回显的两套字面 think 标签并保留思考内容', () => {
    expect(stripThinkTagLiterals(`先计划${SHORT_OPEN}推理${SHORT_CLOSE}done`)).toBe('先计划推理done')
    expect(stripThinkTagLiterals(`先计划${LONG_OPEN}推理${LONG_CLOSE}done`)).toBe('先计划推理done')
    expect(stripThinkTagLiterals(`${SHORT_OPEN}孤立开始`)).toBe('孤立开始')
    expect(stripThinkTagLiterals(`${LONG_OPEN}孤立开始`)).toBe('孤立开始')
  })

  it('无标签原样返回', () => {
    expect(stripThinkTagLiterals('普通推理')).toBe('普通推理')
    expect(stripThinkTagLiterals('')).toBe('')
  })
})

describe('思考标签配置校验', () => {
  const original = C()
  afterEach(() => {
    setAppConstants(original)
  })

  it('开标签或闭标签为空数组时抛错', () => {
    setAppConstants({ ...original, limits: { ...original.limits, thinkOpenTags: [], thinkCloseTags: [SHORT_CLOSE] } })
    expect(() => new ThinkTagSplitter().feed('正文')).toThrow('思考标签配置无效')
    setAppConstants({ ...original, limits: { ...original.limits, thinkOpenTags: [SHORT_OPEN], thinkCloseTags: [] } })
    expect(() => splitThinkTags('正文')).toThrow('思考标签配置无效')
  })

  it('包含空字符串标签时抛错', () => {
    setAppConstants({ ...original, limits: { ...original.limits, thinkOpenTags: ['', SHORT_OPEN] } })
    expect(() => new ThinkTagSplitter().feed('正文')).toThrow('思考标签配置无效')
  })

  it('开闭标签重叠时抛错', () => {
    setAppConstants({ ...original, limits: { ...original.limits, thinkOpenTags: [SHORT_OPEN], thinkCloseTags: [SHORT_OPEN] } })
    expect(() => stripThinkTagLiterals(SHORT_OPEN)).toThrow('思考标签配置无效')
  })
})
