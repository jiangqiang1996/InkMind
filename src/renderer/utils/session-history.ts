// 会话历史台账（localStorage，尽力而为）：全部会话的转录按会话 ID 分槽存储 + 轻量索引。
// 索引只在转录槽成功写入后发布，避免配额/序列化失败时出现“索引有记录、槽内容缺失”的分叉。
//
// 命名空间（base）由调用方注入：右侧对话传 `C().storageKeys.chatSessionPrefix + novelId`，
// 全局助手传 `C().globalAssistant.sessionStorageKey`——两个宿主的键空间彼此隔离，
// 同一套分槽/索引/淘汰逻辑共用（AGENTS.md「官方生态优先」之外的本地单一来源纪律）。
//
// 与主进程的分工：转录槽 + 索引是渲染层可见历史；dsh 持久会话产物（.inkmind/sessions/）是
// 模型上下文。历史条目被删除/清空/容量淘汰时调用方必须同步通知主进程销毁产物
// （agent.clearSession），否则模型上下文经 resume 复活成看不见的隐性记忆。
import type { ChatMessage } from '@shared/types'
import { C } from '@shared/app-config'
import { loadTranscript, saveTranscript, clearTranscript } from './transcript'

export interface SessionHistoryEntry {
  sessionId: string
  agentId: string
  agentLabel: string
  title: string
  createdAt: string
  updatedAt: string
  messageCount: number
}

function logFailure(message: string): void {
  try {
    const write = typeof window === 'undefined' ? undefined : window.inkmind?.log?.write
    if (typeof write === 'function') Promise.resolve(write('warn', message, 'session-history')).catch(() => {})
  } catch {
    // 历史记录属于体验增强，日志桥失败不能阻断对话。
  }
}

/** 某宿主的会话存储命名空间（键前缀） */
export function sessionTranscriptKey(base: string, sessionId: string): string {
  return `${base}:history:${sessionId}`
}

function indexKey(base: string): string {
  return `${base}:history-index`
}

function isSessionHistoryEntry(value: unknown): value is SessionHistoryEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as Partial<SessionHistoryEntry>
  return typeof item.sessionId === 'string' && item.sessionId.length > 0
    && typeof item.agentId === 'string' && item.agentId.length > 0
    && typeof item.agentLabel === 'string'
    && typeof item.title === 'string'
    && typeof item.createdAt === 'string' && Number.isFinite(Date.parse(item.createdAt))
    && typeof item.updatedAt === 'string' && Number.isFinite(Date.parse(item.updatedAt))
    && Number.isSafeInteger(item.messageCount) && (item.messageCount ?? -1) >= 0
}

function readIndex(base: string): SessionHistoryEntry[] {
  try {
    const raw = localStorage.getItem(indexKey(base))
    const parsed: unknown = raw ? JSON.parse(raw) : null
    if (!Array.isArray(parsed)) return []
    const seen = new Set<string>()
    return parsed.filter((item): item is SessionHistoryEntry => {
      if (!isSessionHistoryEntry(item) || seen.has(item.sessionId)) return false
      seen.add(item.sessionId)
      return true
    })
  } catch {
    logFailure('会话历史索引损坏，按空索引恢复')
    return []
  }
}

function writeIndex(base: string, entries: SessionHistoryEntry[]): boolean {
  try {
    localStorage.setItem(indexKey(base), JSON.stringify(entries))
    return true
  } catch {
    logFailure('会话历史索引写入失败，保留旧索引')
    return false
  }
}

/** 时间戳比较器：相等元素必须返回 0，避免同毫秒记录反复重排。 */
function compareUpdatedAt(a: SessionHistoryEntry, b: SessionHistoryEntry): number {
  if (a.updatedAt === b.updatedAt) return 0
  return a.updatedAt < b.updatedAt ? 1 : -1
}

/** 历史会话列表（updatedAt 降序，最新在前）。 */
export function listSessionHistory(base: string): SessionHistoryEntry[] {
  return readIndex(base).sort(compareUpdatedAt)
}

export function loadSessionMessages(base: string, sessionId: string): ChatMessage[] | null {
  const messages = loadTranscript(sessionTranscriptKey(base, sessionId))
  if (!messages) return null
  // 待送达标记是主进程运行期台账的投影，重启/换窗后已无对应条目：恢复时剥掉，
  // 避免气泡永远停在「待插入」状态（消息本体保留，用户可见历史不丢）
  for (const message of messages) delete message.pending
  return messages
}

function titleOf(messages: ChatMessage[]): string {
  const ui = C().globalAssistant.historyUi
  const firstUser = messages.find(message => message.role === 'user' && message.content.trim())
  if (!firstUser) return ui.titleFallback
  const flat = firstUser.content.replace(/\s+/g, ' ').trim()
  return flat.slice(0, C().globalAssistant.historyTitleMaxChars)
}

/** 当前会话钉在序首，其余按时间降序；同刻返回 0，交给稳定排序保持原顺序。 */
function compareIndexEntries(a: SessionHistoryEntry, b: SessionHistoryEntry, pinnedSessionId: string): number {
  if (a.sessionId === pinnedSessionId) return -1
  if (b.sessionId === pinnedSessionId) return 1
  return compareUpdatedAt(a, b)
}

/** 落盘结果：转录是否写入成功；超容量被淘汰的会话 ID（调用方须同步通知主进程销毁其模型上下文） */
interface SaveSessionOutcome {
  saved: boolean
  evicted: string[]
}

/** 落一个会话的转录并刷新索引；转录失败时不发布新的索引记录。
 *  容量淘汰同样遵守「索引先写成功、再清槽」：索引写失败时淘汰转录保留、evicted 为空，
 *  调用方不得据此销毁主进程模型上下文（否则出现「列得出来、点进去为空、上下文已毁」的分叉）。 */
export function saveSessionRecord(
  base: string,
  sessionId: string,
  agent: { agentId: string; agentLabel: string },
  messages: ChatMessage[],
): SaveSessionOutcome {
  if (messages.length === 0) return { saved: false, evicted: [] }
  const saved = saveTranscript(sessionTranscriptKey(base, sessionId), messages)
  if (!saved.success) {
    logFailure(`会话转录写入失败 session=${sessionId}`)
    return { saved: false, evicted: [] }
  }
  const now = new Date().toISOString()
  const entries = readIndex(base)
  const existing = entries.find(item => item.sessionId === sessionId)
  const entry: SessionHistoryEntry = {
    sessionId,
    agentId: agent.agentId,
    agentLabel: agent.agentLabel,
    title: titleOf(messages),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    messageCount: saved.retainedCount,
  }
  const next = existing ? entries.map(item => item.sessionId === sessionId ? entry : item) : [...entries, entry]
  next.sort((a, b) => compareIndexEntries(a, b, sessionId))
  const max = Math.max(1, C().globalAssistant.historyMaxSessions)
  const kept = next.slice(0, max)
  const dropped = next.slice(max)
  if (!writeIndex(base, kept)) return { saved: false, evicted: [] }
  for (const evicted of dropped) clearTranscript(sessionTranscriptKey(base, evicted.sessionId))
  return { saved: true, evicted: dropped.map(item => item.sessionId) }
}

/** 删除单条历史：返回被移除的会话 ID（调用方据此通知主进程销毁模型上下文）。
 *  索引写入失败时不清转录、返回空（旧索引与转录原样保留，等待下次重试）。 */
export function removeSessionRecord(base: string, sessionId: string): string[] {
  if (!writeIndex(base, readIndex(base).filter(item => item.sessionId !== sessionId))) return []
  clearTranscript(sessionTranscriptKey(base, sessionId))
  return [sessionId]
}

/** 清空历史（可保留一个会话）：返回被移除的会话 ID 清单。
 *  索引写入失败时不清转录、返回空（同上：先索引成功再动槽）。 */
export function clearSessionRecords(base: string, keepSessionId?: string): string[] {
  const entries = readIndex(base)
  const kept = entries.filter(entry => entry.sessionId === keepSessionId)
  const dropped = entries.filter(entry => entry.sessionId !== keepSessionId)
  if (!writeIndex(base, kept)) return []
  for (const entry of dropped) clearTranscript(sessionTranscriptKey(base, entry.sessionId))
  return dropped.map(entry => entry.sessionId)
}
