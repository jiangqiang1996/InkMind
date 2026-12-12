/**
 * think 标签切分器单测：流式 delta 中被劈开的 <think> 标签切分与未闭合收尾。
 *
 * 覆盖：
 * - 完整文本一次性切分（含多个 think 块与正文交错）
 * - 标签跨 delta 劈开（"<thi" + "nk>"）仍正确识别
 * - 未闭合 think 块 flush 收尾（宽容归属思考）
 * - stripThinkTags：纯文本提取（settled 兜底用）
 */
import { describe, expect, it } from 'vitest'
import { ThinkTagSplitter, splitThinkTags, stripThinkTags, stripThinkTagLiterals, type ThinkSplitPiece } from '../../../src/main/agent/think-splitter.js'

/** 逐 delta 喂入并拼合全部 piece（模拟流式路径） */
function feedStreaming(deltas: string[]): ThinkSplitPiece[] {
  const splitter = new ThinkTagSplitter()
  const pieces = deltas.flatMap(delta => splitter.feed(delta))
  return [...pieces, ...splitter.flush()]
}

describe('ThinkTagSplitter 流式切分', () => {
  it('无 think 标签：含其他 XML 干扰标签的文本整段归正文', () => {
    const pieces = splitThinkTags('前文<干扰>忽略</干扰>无关') // 无 think 标签
    expect(pieces).toEqual([{ reasoning: false, text: '前文<干扰>忽略</干扰>无关' }])
  })

  it('单个 think 块：思考与正文分离', () => {
    const pieces = splitThinkTags('<think>内心独白</think>正式回答')
    expect(pieces).toEqual([
      { reasoning: true, text: '内心独白' },
      { reasoning: false, text: '正式回答' },
    ])
  })

  it('多个 think 块交错：顺序保持', () => {
    const pieces = splitThinkTags('A<think>B</think>C<think>D</think>E')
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

  it('字面开标签跨 delta 劈开（delta1 尾 "<th"、delta2 首 "ink>"）：思考模式内不泄漏字面标签到 UI', () => {
    // 网关在思考流内回显字面 <think> 且被 delta 劈开：旧实现只按当前模式期待的
    // 闭标签判定前缀，"<th" 会作为残片吐出，UI 逐 piece 清理无法剥离；
    // 修复后前缀对开/闭标签同时判定，残留拼接为完整字面标签，可被整体剥离
    const pieces = feedStreaming(['<think>推理<th', 'ink>更多'])
    expect(pieces).toEqual([
      { reasoning: true, text: '推理' },
      { reasoning: true, text: '<think>更多' },
    ])
    // UI 消费路径（dsh-runtime）逐 reasoning piece 应用 stripThinkTagLiterals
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

  it('未闭合 think 块：flush 宽容收尾归属思考', () => {
    const pieces = feedStreaming(['<think>被中断的思考'])
    expect(pieces).toEqual([{ reasoning: true, text: '被中断的思考' }])
  })

  it('每个 delta 可产出多个 piece（一个 delta 内含完整开闭标签）', () => {
    const pieces = feedStreaming(['<think>a</think><think>b</think>正文'])
    expect(pieces).toEqual([
      { reasoning: true, text: 'a' },
      { reasoning: true, text: 'b' },
      { reasoning: false, text: '正文' },
    ])
  })
})

describe('stripThinkTags settled 兜底', () => {
  it('去除全部 think 块仅留正文', () => {
    expect(stripThinkTags('<think>推理</think>答案一<think>再推理</think>答案二')).toBe('答案一答案二')
  })

  it('无标签文本原样返回', () => {
    expect(stripThinkTags('纯正文')).toBe('纯正文')
  })
})

describe('stripThinkTagLiterals 原生 reasoning 流字面标签', () => {
  it('移除回显的字面 think 标签保留思考内容', () => {
    const open = '<' + 'think>'
    const close = '</' + 'think>'
    expect(stripThinkTagLiterals(`先计划${open}推理${close}done`)).toBe('先计划推理done')
    expect(stripThinkTagLiterals(`${open}孤立开始`)).toBe('孤立开始')
  })

  it('无标签原样返回', () => {
    expect(stripThinkTagLiterals('普通推理')).toBe('普通推理')
    expect(stripThinkTagLiterals('')).toBe('')
  })
})
