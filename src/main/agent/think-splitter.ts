/**
 * 逐块分离 content 中内联的思考标签段（dsh-web ReasoningRow 范式）。
 * 供应商网关把思考混入 content 字段时，InkMind 在会话层归一为独立 reasoning 流。
 *
 * 标签集合由出厂常量 limits.thinkOpenTags/thinkCloseTags 配置（当前兼容短标签与 `<thinking>` 两套标签）；
 * 状态机按 open/close 标签切分：标签可能被流式 delta 从中间劈开
 * （如一个 delta 是 "<thi"、下一个是 "nking>"），因此用残留缓冲跨 delta 拼接。
 * 输出按输入顺序交错，保证文本/思考时序与模型输出一致。
 */
import { C } from '../../shared/app-config.js'

export interface ThinkSplitPiece {
  /** true = 思考块内容；false = 正文文本 */
  reasoning: boolean
  text: string
}

interface ThinkTagConfig {
  openTags: readonly string[]
  closeTags: readonly string[]
}

/** 思考标签配置校验：空标签会让 indexOf('') 永远命中并卡死切分循环；
 *  同一标签同时作为开/闭标签也会让模式翻转不可判定。 */
function thinkTags(): ThinkTagConfig {
  const openTags = C().limits.thinkOpenTags
  const closeTags = C().limits.thinkCloseTags
  if (openTags.length === 0 || closeTags.length === 0
    || [...openTags, ...closeTags].some(tag => tag.length === 0)
    || openTags.some(tag => closeTags.includes(tag))) {
    throw new Error('思考标签配置无效')
  }
  return { openTags, closeTags }
}

/** 在一组标签中找最早出现者；同位置取更长标签（避免前缀标签截断更长标签） */
function earliestTag(buffer: string, tags: readonly string[]): { at: number; length: number } | null {
  let best: { at: number; length: number } | null = null
  for (const tag of tags) {
    const at = buffer.indexOf(tag)
    if (at < 0) continue
    if (best === null || at < best.at || (at === best.at && tag.length > best.length)) {
      best = { at, length: tag.length }
    }
  }
  return best
}

/**
 * 有状态增量切分器（实例内维护 inThink/pending，单流专用）：feed 每个 text delta，吐出按序的 piece。
 * 一个 delta 可能产出 0~N 个 piece；flush() 收尾（补未闭合思考块的剩余内容）。
 * 不保证相邻同 reasoning 值的 piece 合并（标签前缀被 delta 劈开时会连续吐出同类
 * piece），消费方需自行按序拼接。
 */
export class ThinkTagSplitter {
  private inThink = false
  /** 上个 delta 的未判定残留（可能是不完整标签前缀） */
  private pending = ''

  feed(delta: string): ThinkSplitPiece[] {
    if (!delta) return []
    this.pending += delta
    const pieces: ThinkSplitPiece[] = []
    let buffer = this.pending
    const { openTags, closeTags } = thinkTags()
    const allTags = [...openTags, ...closeTags]
    for (;;) {
      const match = earliestTag(buffer, this.inThink ? closeTags : openTags)
      if (match) {
        if (match.at > 0) pieces.push({ reasoning: this.inThink, text: buffer.slice(0, match.at) })
        buffer = buffer.slice(match.at + match.length)
        this.inThink = !this.inThink
        continue
      }
      const hold = this.tagPrefixHold(buffer, allTags)
      const emit = hold ? buffer.slice(0, buffer.length - hold.length) : buffer
      if (emit) pieces.push({ reasoning: this.inThink, text: emit })
      this.pending = hold ?? ''
      return pieces
    }
  }

  flush(): ThinkSplitPiece[] {
    const rest = this.pending
    this.pending = ''
    if (!rest) return []
    return [{ reasoning: this.inThink, text: rest }]
  }

  /** buffer 尾部若可能是任一标签（开/闭）的前缀（如 "<th"），返回该前缀待下轮判定；
   *  开/闭标签都检查：正文模式下若只按开标签判定，被劈开的闭标签会残留泄漏到 UI */
  private tagPrefixHold(buffer: string, tags: readonly string[]): string | null {
    const max = Math.min(buffer.length, Math.max(...tags.map(tag => tag.length)) - 1)
    for (let len = max; len > 0; len--) {
      const tail = buffer.slice(buffer.length - len)
      if (tags.some(tag => tag.startsWith(tail))) return tail
    }
    return null
  }
}

/** 一次性切分完整文本（settled 消息级兜底用）。快速路径只检开标签：孤立闭标签（无配对
 *  开标签的网关畸形流）有意按正文原样保留——状态机只能经开标签进入思考模式，对其运行状态机结果
 *  与快速路径完全一致；reasoning 流的字面标签清理是 stripThinkTagLiterals 的职责，正文不做字面剥离 */
export function splitThinkTags(text: string): ThinkSplitPiece[] {
  const { openTags } = thinkTags()
  if (!openTags.some(tag => text.includes(tag))) return text ? [{ reasoning: false, text }] : []
  const splitter = new ThinkTagSplitter()
  const pieces = splitter.feed(text)
  return [...pieces, ...splitter.flush()]
}

/** 去除思考块后的纯文本（最终输出兜底） */
export function stripThinkTags(text: string): string {
  return splitThinkTags(text).filter(p => !p.reasoning).map(p => p.text).join('')
}

/**
 * 去除原生 reasoning 流中回显的字面思考标签。
 * 部分网关会在 reasoning-delta 中回显标签字面量，渲染层不得展示（R2 合同）。
 */
export function stripThinkTagLiterals(text: string): string {
  if (!text) return text
  const { openTags, closeTags } = thinkTags()
  let result = text
  for (const tag of [...openTags, ...closeTags]) result = result.split(tag).join('')
  return result
}
