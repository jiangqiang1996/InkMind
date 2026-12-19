/**
 * think-splitter 补充单测：空输入边界。
 * - feed('')：空 delta 直接返回空数组（不污染残留缓冲）
 * - flush()：无残留时返回空数组；有残留时归属当前模式
 * - splitThinkTags('')：空文本返回空数组（不产出空 piece）
 */
import { describe, expect, it } from 'vitest'
import { ThinkTagSplitter, splitThinkTags } from '../../../src/main/agent/think-splitter.js'
import { C } from '../../../src/shared/app-config.js'

const OPEN = C().limits.thinkOpenTags[0]
const CLOSE = C().limits.thinkCloseTags[0]

describe('think 切分器空输入边界', () => {
  it('feed 空 delta 返回空数组且不干扰后续切分', () => {
    const splitter = new ThinkTagSplitter()
    expect(splitter.feed('')).toEqual([])
    // 空 delta 后状态机仍正常工作
    expect(splitter.feed(`${OPEN}推理${CLOSE}正文`)).toEqual([
      { reasoning: true, text: '推理' },
      { reasoning: false, text: '正文' },
    ])
  })

  it('无残留时 flush 返回空数组（重复 flush 幂等）', () => {
    const splitter = new ThinkTagSplitter()
    expect(splitter.flush()).toEqual([])
    splitter.feed('正文')
    expect(splitter.flush()).toEqual([])
  })

  it('有残留时 flush 归属当前模式（开标签前缀暂扣后收尾）', () => {
    const splitter = new ThinkTagSplitter()
    // 开标签前缀（去尾 '>'）被暂扣为残留，feed 只吐出前缀之前的正文
    const partial = OPEN.slice(0, -1)
    splitter.feed(`正文${partial}`)
    expect(splitter.flush()).toEqual([{ reasoning: false, text: partial }])
  })

  it('splitThinkTags 空文本返回空数组', () => {
    expect(splitThinkTags('')).toEqual([])
  })
})
