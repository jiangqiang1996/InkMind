import type { ChatMessage, ChatTimelineItem } from '@shared/types'

/**
 * 消息渲染时间线单一来源：优先真实执行序（message.timeline 由 message-stream 按事件
 * 到达顺序推入：深度思考/正文/工具/子会话交错）；无时间线的旧转录回退镜像字段重组
 * （reasoning → 正文 → 工具 → 子会话），与聊天窗/全局面板/历史回看共用同一顺序口径。
 */
export function timelineItemsOf(message: ChatMessage): ChatTimelineItem[] {
  if (message.timeline?.length) return normalizeTimelineOrder(message.timeline)
  const items: ChatTimelineItem[] = []
  if (message.reasoning?.content) items.push({ kind: 'reasoning', reasoning: message.reasoning })
  if (message.content) items.push({ kind: 'text', text: message.content })
  for (const tool of message.toolEvents ?? []) items.push({ kind: 'tool', tool })
  for (const sub of message.subSessions ?? []) items.push({ kind: 'sub', sub })
  return normalizeTimelineOrder(items)
}

/**
 * 执行序归一：个别协议桥的推理增量迟到于正文到岸，而出厂落盘紧凑序
 * 与执行语义均为「每步内思考→正文→工具调用」。渲染序对齐执行序：在不被工具/子会话条目
 * 打断的连续段内，思考项稳定前置到正文项之前；段间（工具/子会话边界）位置保持不动。
 * 幂等：已合规顺序原样返回。
 */
export function normalizeTimelineOrder(items: ChatTimelineItem[]): ChatTimelineItem[] {
  const result: ChatTimelineItem[] = []
  let buffer: ChatTimelineItem[] = []
  const flush = (): void => {
    if (buffer.length === 0) return
    result.push(...buffer.filter(item => item.kind === 'reasoning'), ...buffer.filter(item => item.kind === 'text'))
    buffer = []
  }
  for (const item of items) {
    if (item.kind === 'reasoning' || item.kind === 'text') buffer.push(item)
    else {
      flush()
      result.push(item)
    }
  }
  flush()
  return result
}