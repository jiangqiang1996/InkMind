/**
 * 消息渲染时间线单一来源契约（镜像 src/renderer/utils/chat-timeline.ts）：
 * - 真实执行序优先：message.timeline 非空时经执行序归一返回（迟到推理前置到段首，交错不被镜像字段重组打乱）；
 * - 旧转录回退：按 reasoning → 正文 → 工具 → 子会话固定序重组，缺段跳过；
 * - 执行序归一（normalizeTimelineOrder）：连续段内思考前置、工具/子会话边界保持位置、幂等；
 * - 空消息 → 空时间线。
 */
import { describe, it, expect } from 'vitest'
import { normalizeTimelineOrder, timelineItemsOf } from '@/renderer/utils/chat-timeline'
import type { ChatMessage, ChatTimelineItem } from '@shared/types'

function message(overrides: Partial<ChatMessage>): ChatMessage {
  return {
    id: 'm1',
    role: 'assistant',
    content: '',
    timestamp: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as ChatMessage
}

describe('timelineItemsOf 消息渲染时间线', () => {
  it('timeline 非空 → 归一后返回执行序（迟到推理前置，条目引用保持）', () => {
    const timeline: ChatTimelineItem[] = [
      { kind: 'text', text: '先正文' },
      { kind: 'reasoning', reasoning: { content: '后思考' } as never },
    ]
    const msg = message({ timeline, content: '镜像正文', reasoning: { content: '镜像思考' } as never })
    expect(timelineItemsOf(msg)).toEqual([timeline[1], timeline[0]])
  })

  it('旧转录回退：reasoning → 正文 → 工具 → 子会话固定序', () => {
    const tool = { tool: 'read', phase: 'end' as const }
    const sub = { taskId: 'sub-1', label: '子代理' }
    const msg = message({
      reasoning: { content: '思考' } as never,
      content: '正文',
      toolEvents: [tool as never],
      subSessions: [sub as never],
    })
    expect(timelineItemsOf(msg)).toEqual([
      { kind: 'reasoning', reasoning: { content: '思考' } },
      { kind: 'text', text: '正文' },
      { kind: 'tool', tool },
      { kind: 'sub', sub },
    ])
  })

  it('缺段跳过：仅正文消息只产 text 项', () => {
    expect(timelineItemsOf(message({ content: '只有正文' }))).toEqual([{ kind: 'text', text: '只有正文' }])
  })

  it('空消息 → 空时间线', () => {
    expect(timelineItemsOf(message({}))).toEqual([])
  })

  it('timeline 空数组视为无时间线（回退重组）', () => {
    const msg = message({ timeline: [], content: '正文' })
    expect(timelineItemsOf(msg)).toEqual([{ kind: 'text', text: '正文' }])
  })
})

describe('normalizeTimelineOrder 执行序归一', () => {
  const text = (value: string): ChatTimelineItem => ({ kind: 'text', text: value })
  const reasoning = (content: string): ChatTimelineItem =>
    ({ kind: 'reasoning', reasoning: { content, loading: false } as never })
  const tool = (id: string): ChatTimelineItem =>
    ({ kind: 'tool', tool: { id, tool: 'read', phase: 'end', loading: false } as never })

  it('迟到推理归一到段首：[正文,思考,工具] → [思考,正文,工具]', () => {
    expect(normalizeTimelineOrder([text('正文一'), reasoning('思甲'), tool('t1')]))
      .toEqual([reasoning('思甲'), text('正文一'), tool('t1')])
  })

  it('工具边界保持：段间顺序不动', () => {
    const items = [text('甲'), tool('t1'), reasoning('乙'), text('丙'), tool('t2'), text('丁')]
    expect(normalizeTimelineOrder(items)).toEqual([text('甲'), tool('t1'), reasoning('乙'), text('丙'), tool('t2'), text('丁')])
  })

  it('幂等：已合规顺序原样返回', () => {
    const items = [reasoning('思'), text('正文'), tool('t1')]
    expect(normalizeTimelineOrder(items)).toEqual(items)
  })
})
