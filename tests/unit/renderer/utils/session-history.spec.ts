/**
 * utils/session-history 单测：全局助手会话历史的存储契约（内存 localStorage 桩驱动真实实现）
 *
 * 覆盖：
 * - saveSessionRecord：空消息不落槽；标题=首条用户消息摘录（压平换行 + 截断）；
 *   createdAt 首写固定、updatedAt/计数随写刷新；转录按会话 ID 分槽互不覆盖
 * - 上限淘汰：超 historyMaxSessions 按序淘汰最旧会话（索引 + 转录槽同删）；在写会话恒保留（时钟回拨防御）
 * - listSessionHistory：updatedAt 降序；损坏索引按空处理
 * - loadSessionMessages：流式残留归一为已中止终态（transcript.ts 契约）；子会话卡片字段原样持久化
 * - removeSessionRecord / clearSessionRecords：单删连转录；清空保留 keepSessionId
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { ChatMessage } from '@shared/types'
import { C } from '@shared/app-config'
import { saveTranscript } from '@/renderer/utils/transcript'
import {
  listSessionHistory,
  loadSessionMessages,
  saveSessionRecord,
  removeSessionRecord,
  clearSessionRecords,
  sessionTranscriptKey,
} from '@/renderer/utils/session-history'

function setupLocalStorage(): Map<string, string> {
  const backing = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => { backing.set(key, value) },
    removeItem: (key: string) => { backing.delete(key) },
  })
  return backing
}

function userMessage(content: string, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return { id: content, role: 'user', content, timestamp: '2026-01-01T00:00:00.000Z', streamState: 'done', ...overrides }
}

function assistantMessage(content: string, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return { id: content, role: 'assistant', content, timestamp: '2026-01-01T00:00:01.000Z', streamState: 'done', ...overrides }
}

const AGENT = { agentId: 'global', agentLabel: '全局助手' }
/** 存储命名空间（全局助手键；小说右侧对话传 chatSessionPrefix + novelId，同一套分槽/索引逻辑复用） */
const BASE = C().globalAssistant.sessionStorageKey

describe('session-history 存储契约', () => {
  beforeEach(() => {
    setupLocalStorage()
  })

  it('空消息不落槽：空会话不进历史', () => {
    saveSessionRecord(BASE, 's-empty', AGENT, [])
    expect(listSessionHistory(BASE)).toEqual([])
  })

  it('落槽即建索引条目：标题=首条用户消息摘录，计数与槽内容一致', () => {
    saveSessionRecord(BASE, 's1', AGENT, [userMessage('第一问'), assistantMessage('第一答')])
    const entries = listSessionHistory(BASE)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ sessionId: 's1', agentId: 'global', agentLabel: '全局助手', title: '第一问', messageCount: 2 })
    expect(loadSessionMessages(BASE, 's1')).toHaveLength(2)
  })

  it('无用户消息的会话标题落 titleFallback 文案', () => {
    saveSessionRecord(BASE, 's1', AGENT, [assistantMessage('只有助手消息')])
    expect(listSessionHistory(BASE)[0].title).toBe(C().globalAssistant.historyUi.titleFallback)
  })

  it('标题压平换行并按 historyTitleMaxChars 截断', () => {
    const max = C().globalAssistant.historyTitleMaxChars
    const long = `多行\n  问题   ${'长'.repeat(max + 20)}`
    saveSessionRecord(BASE, 's1', AGENT, [userMessage(long)])
    const title = listSessionHistory(BASE)[0].title
    expect(title).not.toContain('\n')
    expect(title.length).toBe(max)
  })

  it('同会话重复写：createdAt 固定、updatedAt/messageCount 刷新，转录按会话分槽互不覆盖', () => {
    saveSessionRecord(BASE, 's1', AGENT, [userMessage('旧内容')])
    const created = listSessionHistory(BASE)[0].createdAt
    saveSessionRecord(BASE, 's2', AGENT, [userMessage('别的会话')])
    saveSessionRecord(BASE, 's1', AGENT, [userMessage('旧内容'), assistantMessage('追加回答')])
    const s1 = listSessionHistory(BASE).find(entry => entry.sessionId === 's1')!
    expect(s1.createdAt).toBe(created)
    expect(s1.messageCount).toBe(2)
    expect(loadSessionMessages(BASE, 's1')).toHaveLength(2)
    expect(loadSessionMessages(BASE, 's2')).toHaveLength(1)
    expect(sessionTranscriptKey(BASE, 's1')).not.toBe(sessionTranscriptKey(BASE, 's2'))
  })

  it('上限淘汰：超出 historyMaxSessions 的最旧会话索引与转录同删，在写会话恒保留', () => {
    const max = C().globalAssistant.historyMaxSessions
    // 预置 max+2 个旧会话：updatedAt 严格递增（s0 最旧），模拟真实写入时间分布
    //（同毫秒批量写入时时间序无意义，淘汰顺序不可断言）
    const base = Date.now() - (max + 10) * 1000
    const seeds = Array.from({ length: max + 2 }, (_, i) => {
      const sessionId = `s${i}`
      const updatedAt = new Date(base + i * 1000).toISOString()
      saveTranscript(sessionTranscriptKey(BASE, sessionId), [userMessage(`问题${i}`)])
      return { sessionId, agentId: 'global', agentLabel: '全局助手', title: `问题${i}`, createdAt: updatedAt, updatedAt, messageCount: 1 }
    })
    localStorage.setItem(`${BASE}:history-index`, JSON.stringify(seeds))
    // 写入新会话触发淘汰：最旧的 3 个（s0/s1/s2）索引与转录同删，s3 仍在窗口内
    saveSessionRecord(BASE, 'fresh', AGENT, [userMessage('新会话')])
    const entries = listSessionHistory(BASE)
    expect(entries).toHaveLength(max)
    expect(entries.some(entry => entry.sessionId === 'fresh')).toBe(true)
    for (const gone of ['s0', 's1', 's2']) {
      expect(entries.some(entry => entry.sessionId === gone), `${gone} 应被淘汰`).toBe(false)
      expect(loadSessionMessages(BASE, gone), `${gone} 转录应随删`).toBeNull()
    }
    expect(entries.some(entry => entry.sessionId === 's3')).toBe(true)
    expect(loadSessionMessages(BASE, 's3')).toHaveLength(1)
  })

  it('时钟回拨防御：旧条目 updatedAt 更新时，在写会话不被挤出上限窗口', () => {
    const max = C().globalAssistant.historyMaxSessions
    saveSessionRecord(BASE, 'current', AGENT, [userMessage('当前会话')])
    // 手工把索引里的未来时间戳写满上限（模拟系统时钟回拨后的陈旧条目）
    const future = new Date(Date.now() + 86_400_000).toISOString()
    const filler = Array.from({ length: max }, (_, i) => ({
      sessionId: `future-${i}`, agentId: 'global', agentLabel: '全局助手',
      title: `未来${i}`, createdAt: future, updatedAt: future, messageCount: 1,
    }))
    localStorage.setItem(`${BASE}:history-index`, JSON.stringify(filler))
    saveSessionRecord(BASE, 'current', AGENT, [userMessage('当前会话'), assistantMessage('新回答')])
    expect(listSessionHistory(BASE).some(entry => entry.sessionId === 'current')).toBe(true)
    expect(loadSessionMessages(BASE, 'current')).toHaveLength(2)
  })

  it('loadSessionMessages：流式残留归一为已中止终态，子会话卡片字段原样持久化', () => {
    const sub = {
      subTaskId: 'sub-1', taskId: 'subagent:sub-1', agentId: 'novel-general', agentLabel: '通用代理', status: 'done' as const,
      text: '导入完成汇总', toolEvents: [{ id: 't1', tool: 'write', phase: 'end' as const, success: true, loading: false }],
    }
    saveSessionRecord(BASE, 's1', AGENT, [
      userMessage('开始导入'),
      assistantMessage('迁移输出', { streamState: 'streaming', taskId: 'global-delegate:card-1', subSessions: [sub] }),
    ])
    const loaded = loadSessionMessages(BASE, 's1')!
    expect(loaded).toHaveLength(2)
    const host = loaded[1]
    expect(host.streamState).toBe('done')
    expect(host.aborted).toBe(true)
    expect(host.subSessions).toEqual([sub])
  })

  it('索引损坏按空处理：不抛错、可继续写入重建', () => {
    localStorage.setItem(`${BASE}:history-index`, '{oops')
    expect(listSessionHistory(BASE)).toEqual([])
    saveSessionRecord(BASE, 's1', AGENT, [userMessage('重建')])
    expect(listSessionHistory(BASE)).toHaveLength(1)
  })

  it('removeSessionRecord：索引条目与转录槽同删，其余会话不受影响', () => {
    saveSessionRecord(BASE, 's1', AGENT, [userMessage('一')])
    saveSessionRecord(BASE, 's2', AGENT, [userMessage('二')])
    removeSessionRecord(BASE, 's1')
    expect(listSessionHistory(BASE).map(entry => entry.sessionId)).toEqual(['s2'])
    expect(loadSessionMessages(BASE, 's1')).toBeNull()
    expect(loadSessionMessages(BASE, 's2')).toHaveLength(1)
  })

  it('clearSessionRecords：清空历史但保留 keepSessionId（当前会话不删）', () => {
    saveSessionRecord(BASE, 's1', AGENT, [userMessage('一')])
    saveSessionRecord(BASE, 's2', AGENT, [userMessage('二')])
    clearSessionRecords(BASE, 's2')
    expect(listSessionHistory(BASE).map(entry => entry.sessionId)).toEqual(['s2'])
    expect(loadSessionMessages(BASE, 's1')).toBeNull()
    expect(loadSessionMessages(BASE, 's2')).toHaveLength(1)
    // 无保留参数 = 全清
    clearSessionRecords(BASE)
    expect(listSessionHistory(BASE)).toEqual([])
    expect(loadSessionMessages(BASE, 's2')).toBeNull()
  })
})

/** 索引条目合法性守卫与索引写入失败的降级（真实 localStorage 故障注入） */
describe('session-history 索引形态守卫', () => {
  let backing: Map<string, string>

  beforeEach(() => {
    backing = setupLocalStorage()
  })

  /**
   * 在既有存储桩上只让「索引键」写入失败：转录槽写入保持正常，
   * 以便单独命中 writeIndex 的 catch 分支（否则会先被 saveTranscript 的失败分支截断）。
   */
  function installFailingIndexStorage(): { indexWrites: number } {
    const counter = { indexWrites: 0 }
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (key.endsWith(':history-index')) {
          counter.indexWrites += 1
          throw new DOMException('quota', 'QuotaExceededError')
        }
        backing.set(key, value)
      },
      removeItem: (key: string) => { backing.delete(key) },
    })
    return counter
  }

  it('索引含非对象条目（null/数组/字符串/数字）：按非法条目丢弃，其余照常读出', () => {
    const good = { sessionId: 's-ok', agentId: 'global', agentLabel: '全局助手', title: '正常条目', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z', messageCount: 2 }
    localStorage.setItem(`${BASE}:history-index`, JSON.stringify([null, ['s-arr'], 's-str', 7, good]))
    const entries = listSessionHistory(BASE)
    expect(entries.map(entry => entry.sessionId)).toEqual(['s-ok'])
    expect(entries[0].title).toBe('正常条目')
  })

  it('索引含重复 sessionId：保留首条，重复项被丢弃（同槽转录不会被双份索引引用）', () => {
    const first = { sessionId: 'dup', agentId: 'global', agentLabel: '全局助手', title: '首条', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', messageCount: 1 }
    const second = { ...first, title: '重复项', updatedAt: '2026-01-03T00:00:00.000Z' }
    localStorage.setItem(`${BASE}:history-index`, JSON.stringify([first, second]))
    const entries = listSessionHistory(BASE)
    expect(entries).toHaveLength(1)
    expect(entries[0].title).toBe('首条')
  })

  it('索引写入失败（配额超限）：如实上报 saved=false，旧索引原样保留', () => {
    saveSessionRecord(BASE, 's1', AGENT, [userMessage('原有会话')])
    expect(listSessionHistory(BASE).map(entry => entry.sessionId)).toEqual(['s1'])

    // 只让索引键写入失败（转录槽写入正常）：模拟索引配额超限
    const counter = installFailingIndexStorage()
    const outcome = saveSessionRecord(BASE, 's2', AGENT, [userMessage('新会话')])
    // 落盘失败如实上报：调用方据此提示重试，不得当成功
    expect(outcome.saved).toBe(false)
    expect(counter.indexWrites).toBeGreaterThan(0)
    // 旧索引原样保留（失败写入未清空既有记录）
    expect(listSessionHistory(BASE).map(entry => entry.sessionId)).toEqual(['s1'])
  })

  it('容量淘汰先写索引：索引写失败时淘汰转录保留、evicted 为空（调用方不得销毁模型上下文）', () => {
    const max = C().globalAssistant.historyMaxSessions
    const base = Date.now() - (max + 10) * 1000
    const seeds = Array.from({ length: max }, (_, i) => {
      const updatedAt = new Date(base + i * 1000).toISOString()
      saveTranscript(sessionTranscriptKey(BASE, `s${i}`), [userMessage(`问题${i}`)])
      return { sessionId: `s${i}`, agentId: 'global', agentLabel: '全局助手', title: `问题${i}`, createdAt: updatedAt, updatedAt, messageCount: 1 }
    })
    localStorage.setItem(`${BASE}:history-index`, JSON.stringify(seeds))
    installFailingIndexStorage()

    const outcome = saveSessionRecord(BASE, 'fresh', AGENT, [userMessage('新会话')])

    // 索引未发布：淘汰不可见，被淘汰条目的转录必须保留（否则会出现「列表还在、点开为空」的分叉）
    expect(outcome).toEqual({ saved: false, evicted: [] })
    expect(loadSessionMessages(BASE, 's0')).toHaveLength(1)
    expect(listSessionHistory(BASE).map(entry => entry.sessionId)).not.toContain('fresh')
  })

  it('removeSessionRecord：索引写失败不清转录、返回空（先索引成功再动槽）', () => {
    saveSessionRecord(BASE, 's1', AGENT, [userMessage('一')])
    installFailingIndexStorage()

    expect(removeSessionRecord(BASE, 's1')).toEqual([])

    expect(listSessionHistory(BASE).map(entry => entry.sessionId)).toEqual(['s1'])
    expect(loadSessionMessages(BASE, 's1')).toHaveLength(1)
  })

  it('clearSessionRecords：索引写失败不清转录、返回空', () => {
    saveSessionRecord(BASE, 's1', AGENT, [userMessage('一')])
    installFailingIndexStorage()

    expect(clearSessionRecords(BASE)).toEqual([])

    expect(listSessionHistory(BASE).map(entry => entry.sessionId)).toEqual(['s1'])
    expect(loadSessionMessages(BASE, 's1')).toHaveLength(1)
  })

  it('在写会话已位于索引首位时重写：排序比较仍把在写会话钉在序首（双向比较器两侧）', () => {
    // 先写 s2 再写 s1：索引落盘顺序为 [s1, s2]（在写会话恒钉序首）。
    // 重写 s1 时排序需把它与后续条目两两比较，比较器的「对方即在写会话」一侧必须可达，
    // 否则在写会话可能被后续条目挤到第二位。
    saveSessionRecord(BASE, 's2', AGENT, [userMessage('第二个会话')])
    saveSessionRecord(BASE, 's1', AGENT, [userMessage('第一个会话')])
    saveSessionRecord(BASE, 's1', AGENT, [userMessage('第一个会话'), assistantMessage('追加回答')])
    const entries = listSessionHistory(BASE)
    expect(entries[0].sessionId).toBe('s1')
    expect(entries[0].messageCount).toBe(2)
    expect(entries.map(entry => entry.sessionId)).toEqual(['s1', 's2'])
  })

  it('索引写入失败且日志桥拒绝：不产生未处理 rejection', async () => {
    const logWrite = vi.fn().mockRejectedValue(new Error('日志落盘失败'))
    vi.stubGlobal('window', { inkmind: { log: { write: logWrite } } })
    installFailingIndexStorage()

    const outcome = saveSessionRecord(BASE, 's1', AGENT, [userMessage('一')])
    expect(outcome.saved).toBe(false)
    await Promise.resolve()
    expect(logWrite).toHaveBeenCalledWith('warn', '会话历史索引写入失败，保留旧索引', 'session-history')
    vi.unstubAllGlobals()
  })

  it('恢复转录剥掉待送达标记：主进程台账已随运行期消失，气泡不得永远停在「待插入」', () => {
    const pending = userMessage('插话', { pending: { id: 'pending-1', delivery: 'steer' } })
    saveTranscript(sessionTranscriptKey(BASE, 's-pending'), [pending])
    const restored = loadSessionMessages(BASE, 's-pending')
    expect(restored).not.toBeNull()
    expect(restored![0].pending).toBeUndefined()
    expect(restored![0].content).toBe('插话')
  })
})
