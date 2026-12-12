/**
 * 逐块分离 content 中内联的 `<think>`…`</think>` 段（dsh-web ReasoningRow 范式：
 * 供应商网关把思考混入 content 字段时，InkMind 在会话层归一为独立 reasoning 流）。
 *
 * 状态机按 open/close 标签切分：标签可能被流式 delta 从中间劈开
 * （如一个 delta 是 "<thi"、下一个是 "nk>"），因此用残留缓冲跨 delta 拼接。
 * 输出按输入顺序交错，保证文本/思考时序与模型输出一致。
 */
import { C } from '../../shared/app-config.js'

export interface ThinkSplitPiece {
  /** true = 思考块内容；false = 正文文本 */
  reasoning: boolean
  text: string
}

/** 思考标签配置校验：空标签会令 indexOf('') 永远命中并卡死切分循环。 */
function thinkTags(): { openTag: string; closeTag: string } {
  const openTag = C().limits.thinkOpenTag
  const closeTag = C().limits.thinkCloseTag
  if (!openTag || !closeTag || openTag === closeTag) throw new Error('思考标签配置无效')
  return { openTag, closeTag }
}
/**
 * 有状态增量切分器（实例内维护 inThink/pending，单流专用）：feed 每个 text delta，吐出按序的 piece。
 * 一个 delta 可能产出 0~N 个 piece；flush() 收尾（补未闭合思考块的剩余内容）。
 * 不保证相邻同 reasoning 值的 piece 合并（标签前缀跨 delta 劈开时会连续吐出同类
 * piece），消费方需自行按序拼接。
 */
export class ThinkTagSplitter {
  private inThink = false
  /** 跨 delta 的未判定残留（可能是不完整标签前缀） */
  private pending = ''

  feed(delta: string): ThinkSplitPiece[] {
    if (!delta) return []
    this.pending += delta
    const pieces: ThinkSplitPiece[] = []
    let buffer = this.pending
    const { openTag, closeTag } = thinkTags()
    for (;;) {
      const tag = this.inThink ? closeTag : openTag
      const at = buffer.indexOf(tag)
      if (at > 0) {
        pieces.push({ reasoning: this.inThink, text: buffer.slice(0, at) })
        buffer = buffer.slice(at + tag.length)
        this.inThink = !this.inThink
        continue
      }
      if (at === 0) {
        buffer = buffer.slice(tag.length)
        this.inThink = !this.inThink
        continue
      }
      const hold = this.tagPrefixHold(buffer, openTag, closeTag)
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
   *  两个标签都检查：正文模式下若只按开标签判定，被劈开的 `</think>` 会残留泄漏到 UI */
  private tagPrefixHold(buffer: string, openTag: string, closeTag: string): string | null {
    const max = Math.min(buffer.length, Math.max(openTag.length, closeTag.length) - 1)
    for (let len = max; len > 0; len--) {
      const tail = buffer.slice(buffer.length - len)
      if (openTag.startsWith(tail) || closeTag.startsWith(tail)) return tail
    }
    return null
  }
}

/** 一次性切分完整文本（settled 消息级兜底用）。快速路径只检测 OPEN_TAG：孤立 `</think>`（无配对
 *  开标签的网关畸形流）有意按正文原样保留——状态机只能经开标签进入思考模式，对其运行状态机结果
 *  与快速路径完全一致；reasoning 流的字面标签清理是 stripThinkTagLiterals 的职责，正文不做字面剥离 */
export function splitThinkTags(text: string): ThinkSplitPiece[] {
  if (!text.includes(C().limits.thinkOpenTag)) return text ? [{ reasoning: false, text }] : []
  const splitter = new ThinkTagSplitter()
  const pieces = splitter.feed(text)
  return [...pieces, ...splitter.flush()]
}

/** 去除思考块后的纯文本（最终输出兜底） */
export function stripThinkTags(text: string): string {
  return splitThinkTags(text).filter(p => !p.reasoning).map(p => p.text).join('')
}

/**
 * 去除原生 reasoning 流中回显的字面 `<think>`/`</think>` 标签。
 * 部分网关会在 reasoning-delta 中回显标签字面量，渲染层不得展示（R2 合同）。
 */
export function stripThinkTagLiterals(text: string): string {
  if (!text) return text
  return text.split(C().limits.thinkOpenTag).join('').split(C().limits.thinkCloseTag).join('')
}
