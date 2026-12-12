// 跨代理上下文接线的文字稿生成（切代理保留上下文的渲染侧真源）：
// 切代理不再轮换会话、不清消息流，但主进程不能把上一身份的原始对话直接 resume 到新身份——
// 其中的工具调用块在新工具面下会让请求失配（anthropic-messages 对不在 tools 列表里的
// tool_use 直接 400）。因此这里把可见对话压成纯文字：用户与助手的正文逐字保留，
// 落盘文件、检查结论与子会话结论转成一行摘要，工具调用细节一律省略。
// 超出 limits.agentHandoffMaxChars 时从头部截断（越近的对话越有价值）并标注截断；
// 省略标记计入同一份额度，交出去的文字稿总长恒不超过上限（主进程按该上限整笔裁决）。
import { C } from '@shared/app-config'
import type { ChatMessage } from '@shared/types/index'

/** 落盘操作的中文标签（FileChangeSummary.operation 取值域） */
const FILE_OP_LABEL: Record<string, string> = {
  replace: '替换',
  append: '追加',
  rollback: '回滚',
}

/** 单条消息的文字形态（空串 = 该条不产生内容，如纯工具调用气泡） */
function messageText(message: ChatMessage): string {
  const parts: string[] = []
  const body = message.content.trim()
  if (body) parts.push(body)
  if (message.fileChanges?.length) {
    parts.push(`（本轮落盘：${message.fileChanges.map(change => `${change.filePath}｜${FILE_OP_LABEL[change.operation]}`).join('；')}）`)
  }
  if (message.subSessions?.length) {
    parts.push(`（委派子会话 ${message.subSessions.length} 个：${message.subSessions.map(card => `${card.agentLabel ?? card.agentId} ${card.status === 'done' ? '已完成' : card.status === 'error' ? '失败' : '进行中'}：${card.text.trim()}`).join('；')}）`)
  }
  if (message.truncated) parts.push('（该轮输出因长度上限被截断）')
  if (message.aborted) parts.push('（该轮被用户中止）')
  if (message.failureReason) parts.push(`（该轮失败：${message.failureReason}）`)
  return parts.join('\n')
}

/**
 * 生成本会话已发生对话的文字稿（跨代理交接用）。
 * 形如「用户：…\n助手：…」逐轮排列；无任何内容的消息（进行中的空泡、纯工具轮）跳过。
 */
export function renderTranscriptHandoff(messages: readonly ChatMessage[]): string {
  const lines: string[] = []
  for (const message of messages) {
    const text = messageText(message)
    if (!text) continue
    lines.push(`${message.role === 'user' ? '用户' : '助手'}：${text}`)
  }
  const max = C().limits.agentHandoffMaxChars
  // \0 会让入口校验（optionalHandoff → requireString）整笔拒绝：切代理后的首轮发送直接失败，
  // 故在这里就地剔除（文字稿只是可见对话的摘要，NUL 不承载任何语义）
  const joined = lines.join('\n\n').replace(/\0/g, '')
  if (joined.length <= max) return joined
  // 头部截断保留最近的对话：早期内容对"接着修"的价值最低。
  // 省略标记本身也占用上限额度——超出 limits.agentHandoffMaxChars 的内容会被主进程整笔拒绝，
  // 若标记另计（旧实现把 max 字正文 + 标记一起交出去）则恒超一截，长对话切代理后必失败。
  const marker = '…[更早的对话已省略]\n'
  const kept = Math.max(0, max - marker.length)
  const text = `${marker}${joined.slice(joined.length - kept)}`
  // 上限被覆盖成非法小值时硬截断兜底（标记放不下就只留尾部）：交出去的长度恒不超上限
  return max > 0 ? text.slice(-max) : ''
}
