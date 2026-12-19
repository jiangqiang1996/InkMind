// 对话转录本地持久化（localStorage，尽力而为）：
// 模型上下文由主进程 dsh 持久会话跨重启延续，转录按槽位恢复可见历史。
// 读取时把残留流式消息连同时间线内部状态统一收口为中止终态。
import type { ChatMessage } from '@shared/types'
import { C } from '@shared/app-config'
import { finishMessageStream } from './message-stream'

interface TranscriptSaveResult {
  success: boolean
  /** 实际写入的条数；失败时为 0。 */
  retainedCount: number
}

interface PersistedTranscript {
  version: 1
  messages: ChatMessage[]
}

function logFailure(message: string): void {
  try {
    const write = typeof window === 'undefined' ? undefined : window.inkmind?.log?.write
    if (typeof write === 'function') Promise.resolve(write('warn', message, 'transcript')).catch(() => {})
  } catch {
    // 日志桥不可用时保持转录增强功能可用。
  }
}

/** 转录条数上限（真源 ui.chatTranscriptRetainMax）：配置必须是正整数。 */
function retainMax(): number {
  const n = C().ui.chatTranscriptRetainMax
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error('转录保留条数上限配置非法')
  return n
}

/** 写转录；返回实际写入结果，供索引层决定是否发布新消息计数。 */
export function saveTranscript(key: string, messages: ChatMessage[]): TranscriptSaveResult {
  try {
    const retained = messages.slice(-retainMax())
    const payload: PersistedTranscript = { version: 1, messages: retained }
    const serialized = JSON.stringify(payload)
    localStorage.setItem(key, serialized)
    return { success: true, retainedCount: retained.length }
  } catch {
    logFailure(`对话转录写入失败 key=${key}`)
    return { success: false, retainedCount: 0 }
  }
}

function hasRunningTimeline(message: ChatMessage): boolean {
  if (message.reasoning?.loading) return true
  if (message.toolEvents?.some(tool => tool.loading)) return true
  if (message.subSessions?.some(sub => sub.status === 'running'
    || sub.reasoning?.loading
    || sub.toolEvents?.some(tool => tool.loading))) return true
  return message.timeline?.some(item => {
    if (item.kind === 'reasoning') return item.reasoning.loading
    if (item.kind === 'tool') return item.tool.loading
    if (item.kind === 'sub') {
      return item.sub.status === 'running'
        || item.sub.reasoning?.loading === true
        || item.sub.toolEvents?.some(tool => tool.loading) === true
    }
    return false
  }) === true
}

function normalizeMessage(value: unknown): ChatMessage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const message = value as ChatMessage
  if ((message.role !== 'user' && message.role !== 'assistant') || typeof message.content !== 'string') return null
  if (message.streamState === 'streaming') {
    if (hasRunningTimeline(message)) {
      // 结束完整消息而非只改顶层字段：推理卡、工具行、子会话及嵌套时间线均需收口。
      finishMessageStream(message, 'aborted')
    } else {
      message.streamState = 'done'
      message.aborted = true
    }
  }
  return message
}

/** 读转录：无记录/解析失败返回 null；流式残留统一收口为已中止终态。 */
export function loadTranscript(key: string): ChatMessage[] | null {
  let raw: string | null = null
  try {
    raw = localStorage.getItem(key)
  } catch {
    return null
  }
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const transcript = parsed as Partial<PersistedTranscript>
    // 当前无代际迁移实现，版本不符按不可解析处理，避免旧结构污染恢复链。
    if (transcript.version !== 1 || !Array.isArray(transcript.messages)) return null
    const out: ChatMessage[] = []
    for (const rawMessage of transcript.messages) {
      const message = normalizeMessage(rawMessage)
      if (!message) continue
      // 压缩检查点等空正文卡片同样是合法消息：只有正文/工具/文件/子会话/时间线/压缩卡全空才视为空壳丢弃
      if (message.streamState === 'done' && !message.content && !message.toolEvents?.length
        && !message.fileChanges?.length && !message.subSessions?.length && !message.timeline?.length
        && !message.compaction) continue
      out.push(message)
    }
    return out.slice(-retainMax())
  } catch {
    logFailure(`对话转录读取失败 key=${key}`)
    return null
  }
}

/** 显式丢弃转录（新建会话/切换代理等用户已确认清空历史时调用）。 */
export function clearTranscript(key: string): void {
  try {
    localStorage.removeItem(key)
  } catch {
    logFailure(`对话转录清理失败 key=${key}`)
  }
}
