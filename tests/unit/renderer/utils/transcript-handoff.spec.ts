/**
 * 跨代理上下文接线的文字稿（src/renderer/utils/transcript-handoff.ts）
 *
 * 覆盖：逐轮文字化（用户/助手/落盘/子会话/截断/中止/失败标记）、
 * 无内容消息跳过、超出 limits.agentHandoffMaxChars 时头部截断保留最近的对话。
 */
import { describe, it, expect } from 'vitest'
import { renderTranscriptHandoff } from '../../../../src/renderer/utils/transcript-handoff.js'
import { C } from '../../../../src/shared/app-config.js'
import type { ChatMessage, FileChangeSummary, SubSessionCard } from '../../../../src/shared/types/index.js'

let seq = 0
function msg(over: Partial<ChatMessage>): ChatMessage {
  seq += 1
  return {
    id: `m${seq}`,
    role: 'assistant',
    content: '',
    timestamp: new Date().toISOString(),
    streamState: 'done',
    ...over,
  }
}

const change = (over: Partial<FileChangeSummary>): FileChangeSummary => ({
  filePath: '正文/0001-开端.txt',
  operation: 'replace',
  ...over,
} as FileChangeSummary)

const card = (over: Partial<SubSessionCard>): SubSessionCard => ({
  subTaskId: 'sub-1',
  taskId: 'task-1',
  agentId: 'novel-writer',
  status: 'done',
  text: '写完了',
  ...over,
} as SubSessionCard)

describe('renderTranscriptHandoff', () => {
  it('逐轮排列为「用户/助手」文字稿，正文随轮保留', () => {
    const text = renderTranscriptHandoff([
      msg({ role: 'user', content: '帮我看看第三章' }),
      msg({ role: 'assistant', content: '第三章的问题是时间线对不上。' }),
    ])
    expect(text).toBe('用户：帮我看看第三章\n\n助手：第三章的问题是时间线对不上。')
  })

  it('无内容的消息（空泡）被跳过，不产生空行', () => {
    const text = renderTranscriptHandoff([
      msg({ role: 'user', content: '问题' }),
      msg({ content: '' }),
      msg({ role: 'assistant', content: '答复' }),
    ])
    expect(text).toBe('用户：问题\n\n助手：答复')
  })

  it('落盘/子会话/截断/中止/失败都转成一行摘要', () => {
    const text = renderTranscriptHandoff([
      msg({ content: '改完了', fileChanges: [change({ filePath: '正文/0001-开端.txt' }), change({ filePath: '总纲/00-总纲.md', operation: 'append' })] }),
      msg({ content: '委派出去了', subSessions: [card({}), card({ agentId: 'novel-research', status: 'error', text: '查不到' })] }),
      msg({ content: '写到这里', truncated: true }),
      msg({ content: '被打断', aborted: true }),
      msg({ content: '炸了', failureReason: '模型调用失败' }),
    ])
    expect(text).toContain('（本轮落盘：正文/0001-开端.txt｜替换；总纲/00-总纲.md｜追加）')
    expect(text).toContain('（委派子会话 2 个：novel-writer 已完成：写完了；novel-research 失败：查不到）')
    expect(text).toContain('（该轮输出因长度上限被截断）')
    expect(text).toContain('（该轮被用户中止）')
    expect(text).toContain('（该轮失败：模型调用失败）')
  })

  it('超出上限时从头部截断并标注，保留最近的对话，且总量不超过上限', () => {
    const max = C().limits.agentHandoffMaxChars
    const text = renderTranscriptHandoff([
      msg({ role: 'user', content: 'x'.repeat(max) }),
      msg({ role: 'assistant', content: '最近的答复' }),
    ])
    expect(text.startsWith('…[更早的对话已省略')).toBe(true)
    expect(text).toContain('最近的答复')
    expect(text).not.toContain('x'.repeat(max))
    // 省略标记也占用上限额度：入口校验（optionalHandoff）对超长整笔拒绝，恒超一截会让切代理后的首轮发送失败
    expect(text.length).toBeLessThanOrEqual(max)
  })

  it('剔除 \\0：文字稿里的 NUL 不得让入口校验整笔拒绝', () => {
    const text = renderTranscriptHandoff([
      msg({ role: 'user', content: `看看这\u0000段` }),
    ])
    expect(text).toBe('用户：看看这段')
    expect(text).not.toContain('\u0000')
  })

  it('无任何内容消息时返回空串（调用方据此不携带交接块）', () => {
    expect(renderTranscriptHandoff([msg({ content: '   ' })])).toBe('')
  })
})
