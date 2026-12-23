/**
 * globalAssistant store 会话历史测试（所有会话及其子会话记录的沉淀与浏览）
 *
 * 覆盖：
 * - 转录沉淀：消息落盘进当前会话槽 + 历史索引（标题=首条用户消息摘录，子会话卡片随消息 JSON 持久化）
 * - 会话轮换（newSession）：旧会话转录沉淀为历史不清空，新会话从零开始；浏览态随轮换复位
 * - 切代理（switchAgent）：不轮换会话、不清消息流（跨代理上下文接力），浏览态复位
 * - openHistory/switchHistorySession：列表装载、切回接管实时视图（回填转录 + 恢复代理身份）、点当前会话直接关列表
 * - removeHistorySession：单删（转录随删 + 通知主进程销毁模型上下文）、当前会话不可删
 * - clearHistoryAll：清空历史保留当前会话槽
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { nextTick } from 'vue'
import { setActivePinia, createPinia } from 'pinia'
import { useGlobalAssistantStore } from '../../../../src/renderer/stores/globalAssistant'
import { listSessionHistory, loadSessionMessages, saveSessionRecord, sessionTranscriptKey } from '../../../../src/renderer/utils/session-history'
import { C } from '../../../../src/shared/app-config'
import type { SubSessionCard } from '../../../../src/shared/types'

vi.mock('../../../../src/renderer/composables/discrete', () => ({
  discreteMessage: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn() },
  discreteWarnThrottled: vi.fn(),
}))

const GLOBAL_AGENT = C().globalAssistant.agentId
/** 存储命名空间（与 store 内 sessionStorageKey 同源） */
const BASE = C().globalAssistant.sessionStorageKey

function setupLocalStorage(): Map<string, string> {
  const backing = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => { backing.set(key, value) },
    removeItem: (key: string) => { backing.delete(key) },
  })
  return backing
}

function setupInkmindMock() {
  const globalAssistant = {
    chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 't1', accepted: true }),
    switchAgent: vi.fn().mockResolvedValue({ switched: true }),
    listAgents: vi.fn().mockResolvedValue({
      agents: [
        { agentId: GLOBAL_AGENT, label: '全局助手', directory: null, trigger: 'manual', kind: 'builtin' },
        { agentId: 'brainstorm', label: '灵感脑暴代理', directory: null, trigger: 'manual', kind: 'builtin' },
      ],
    }),
    newSession: vi.fn().mockResolvedValue({ rotated: true }),
    abort: vi.fn().mockResolvedValue({ aborted: true, taskIds: [] }),
    clearSession: vi.fn().mockResolvedValue({ discarded: [] }),
    actionList: vi.fn().mockResolvedValue({ actions: [] }),
    actionConfirm: vi.fn(),
    actionDiscard: vi.fn().mockResolvedValue({ discarded: true }),
    startImport: vi.fn(),
  }
  vi.stubGlobal('window', {
    inkmind: {
      globalAssistant,
      skills: { forAgent: vi.fn().mockResolvedValue({ skills: [] }) },
      workspace: { pickExternalFiles: vi.fn().mockResolvedValue({ files: [], skipped: [] }) },
    },
  })
  return globalAssistant
}

const subCard: SubSessionCard = {
  subTaskId: 'sub-1',
  taskId: 'subagent:sub-1',
  agentId: 'novel-general',
  agentLabel: '通用代理',
  status: 'done',
  text: '导入汇总',
  toolEvents: [{ id: 't1', tool: 'write', phase: 'end', success: true, loading: false }],
}

let activeStore: ReturnType<typeof useGlobalAssistantStore> | null = null

describe('globalAssistant store — 会话历史', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    setupLocalStorage()
    setupInkmindMock()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    // 冲刷在途防抖定时器再拆桩：残留 timer 晚到会把旧会话消息写进下一个用例的存储桩
    activeStore?.flushPersistTranscript()
    activeStore = null
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  function makeStore(): ReturnType<typeof useGlobalAssistantStore> {
    const store = useGlobalAssistantStore()
    activeStore = store
    return store
  }

  function seedConversation(store: ReturnType<typeof useGlobalAssistantStore>): void {
    store.messages.push(
      { id: 'm1', role: 'user', content: '第一问', timestamp: '2026-01-01T00:00:00.000Z', streamState: 'done' },
      { id: 'm2', role: 'assistant', content: '迁移输出', timestamp: '2026-01-01T00:00:01.000Z', taskId: 'global-delegate:card-1', streamState: 'done', subSessions: [subCard] },
    )
  }

  it('消息落盘：flush 后进当前会话槽与历史索引，子会话卡片随消息持久化', async () => {
    const store = makeStore()
    await store.loadAgents()
    seedConversation(store)
    await nextTick()
    store.flushPersistTranscript()

    const entries = listSessionHistory(BASE)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ sessionId: store.sessionId, title: '第一问', messageCount: 2, agentId: GLOBAL_AGENT })
    const loaded = loadSessionMessages(BASE, store.sessionId)!
    expect(loaded).toHaveLength(2)
    expect(loaded[1].subSessions).toEqual([subCard])
  })

  it('newSession 轮换：旧会话沉淀为历史（含子会话记录），新会话从零开始', async () => {
    const store = makeStore()
    await store.loadAgents()
    seedConversation(store)
    await nextTick()
    const oldId = store.sessionId

    await store.newSession()

    expect(store.sessionId).not.toBe(oldId)
    expect(store.messages).toEqual([])
    // 旧会话转录保留在历史槽：轮换即沉淀，不再清空
    const entries = listSessionHistory(BASE)
    expect(entries.map(entry => entry.sessionId)).toContain(oldId)
    expect(loadSessionMessages(BASE, oldId)![1].subSessions).toEqual([subCard])
    // 新会话槽独立键，尚无记录
    expect(loadSessionMessages(BASE, store.sessionId)).toBeNull()
    expect(sessionTranscriptKey(BASE, oldId)).not.toBe(sessionTranscriptKey(BASE, store.sessionId))
  })

  it('轮换会话后迟到的 loadAgents 不恢复旧会话的代理身份', async () => {
    localStorage.setItem(BASE, 's-old')
    saveSessionRecord(BASE, 's-old', { agentId: 'ghost-agent', agentLabel: '已删除代理' }, [
      { id: 'm1', role: 'user', content: '旧会话', timestamp: '2026-01-01T00:00:00.000Z', streamState: 'done' },
    ])
    const store = makeStore()
    expect(store.sessionId).toBe('s-old')
    await store.newSession()
    const rotated = store.sessionId
    expect(rotated).not.toBe('s-old')
    // 迟到的代理清单加载：已轮换会话的旧身份必须作废，不得触发再次轮换/清空
    await store.loadAgents()
    expect(store.sessionId).toBe(rotated)
  })

  it('switchAgent 不轮换会话：消息现场保留（跨代理上下文接力），浏览态复位', async () => {    const store = makeStore()
    await store.loadAgents()
    seedConversation(store)
    await nextTick()
    const currentId = store.sessionId

    store.openHistory()
    await store.switchAgent('brainstorm')

    // 切代理保留上下文：会话标识不轮换、消息流不清空，旧对话随下一轮 handoff 上送
    expect(store.sessionId).toBe(currentId)
    expect(store.messages).toHaveLength(2)
    expect(store.currentAgent?.agentId).toBe('brainstorm')
    // 浏览态随轮换复位
    expect(store.historyOpen).toBe(false)
    // 转录仍沉淀在当前会话槽（同一会话续聊，不产生新旧两条历史条目）
    store.flushPersistTranscript()
    const entries = listSessionHistory(BASE)
    expect(entries.map(entry => entry.sessionId)).toEqual([currentId])
  })

  it('openHistory/switchHistorySession：切回接管实时视图并回填转录与代理身份', async () => {
    const store = makeStore()
    await store.loadAgents()
    seedConversation(store)
    await nextTick()
    const oldId = store.sessionId
    await store.newSession()
    await store.switchAgent('brainstorm')
    expect(store.currentAgent?.agentId).toBe('brainstorm')

    store.openHistory()
    expect(store.historyOpen).toBe(true)
    expect(store.historyEntries.map(entry => entry.sessionId)).toEqual([oldId])

    // 切回会清空旧会话的排队区（待送达条目归属旧会话，不残留在新会话视图）
    store.pendingQueue.push({ id: 'p-1', text: '待送达', createdAt: new Date().toISOString(), retryContext: { text: '待送达', agentId: GLOBAL_AGENT, sessionId: store.sessionId, fileScope: [] } })
    await expect(store.switchHistorySession(oldId)).resolves.toBe(true)
    expect(store.historyOpen).toBe(false)
    expect(store.pendingQueue).toEqual([])
    expect(store.sessionId).toBe(oldId)
    expect(store.currentAgent?.agentId).toBe(GLOBAL_AGENT)
    expect(store.messages).toHaveLength(2)
    expect(store.messages[1].subSessions).toEqual([subCard])
  })

  it('确认卡跨会话隔离：异会话卡/非法载荷被忽略，切会话清视图并回读目标会话卡；重启后保留本会话终态卡', async () => {
    const store = makeStore()
    await store.loadAgents()
    seedConversation(store)
    await nextTick()
    const oldId = store.sessionId
    const oldCard = {
      id: 'a-old',
      sessionId: oldId,
      kind: 'createNovel' as const,
      label: '旧会话卡',
      status: 'pending' as const,
      params: { name: '书', drafts: [] },
      preview: [],
      createdAt: '2026-01-01T00:00:00.000Z',
    }
    const api = window.inkmind.globalAssistant as unknown as {
      actionList: ReturnType<typeof vi.fn>
    }
    api.actionList.mockImplementation(async ({ sessionId }: { sessionId: string }) => ({
      actions: sessionId === oldId ? [oldCard] : [],
    }))
    store.upsertAction(oldCard)
    expect(store.actions.map(card => card.id)).toEqual(['a-old'])

    await store.newSession()
    const newId = store.sessionId
    expect(newId).not.toBe(oldId)
    expect(store.actions).toEqual([])
    expect(api.actionList).toHaveBeenLastCalledWith({ sessionId: newId })
    // 旧会话的推送不得串入新会话视图；非法条目同样忽略
    store.upsertAction(oldCard)
    store.upsertAction({ id: 'a-bad' } as never)
    expect(store.actions).toEqual([])

    // 切回旧会话：按旧会话 ID 回读其确认卡
    store.openHistory()
    await expect(store.switchHistorySession(oldId)).resolves.toBe(true)
    expect(api.actionList).toHaveBeenLastCalledWith({ sessionId: oldId })
    expect(store.actions.map(card => card.id)).toEqual(['a-old'])
  })

  it('switchHistorySession：条目不在列表内或代理已删除时拒绝并给出可见原因', async () => {
    const store = makeStore()
    await store.loadAgents()
    seedConversation(store)
    await nextTick()
    await store.newSession()

    store.openHistory()
    await expect(store.switchHistorySession('not-in-list')).resolves.toBe(false)
    expect(store.historyError).toBe(C().globalAssistant.historyUi.switchFailed)

    // 代理已删除：拒绝切回（旧 dsh 会话不得换代理 resume）
    store.historyEntries.push({
      sessionId: 'ghost', agentId: 'deleted-agent', agentLabel: '已删除代理',
      title: '旧会话', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', messageCount: 1,
    })
    await expect(store.switchHistorySession('ghost')).resolves.toBe(false)
    expect(store.historyError).toBe(C().globalAssistant.historyUi.switchAgentMissing)
    expect(store.sessionId).not.toBe('ghost')
  })

  it('switchHistorySession：中止等待窗内又受理新任务时拒绝切换（防孤儿化与互斥占位）', async () => {
    const globalAssistant = setupInkmindMock()
    const store = makeStore()
    await store.loadAgents()
    seedConversation(store)
    await nextTick()
    await store.newSession()
    store.openHistory()
    const target = store.historyEntries[0]?.sessionId
    expect(target).toBeTruthy()

    // 模拟中止 IPC 往返期间用户又发送：abort 处理器先重立任务态再返回。
    // markStreamingDone 的 isActiveTask 守卫不会把状态清回 idle，切换函数据 hasActiveChat 复核拒绝
    globalAssistant.abort.mockImplementation(async () => {
      store.activeTaskId = 'task-new'
      store.chatState = 'streaming'
      return { aborted: true, taskIds: [] }
    })
    store.activeTaskId = 'task-old'
    store.chatState = 'streaming'

    await expect(store.switchHistorySession(target!)).resolves.toBe(false)
    // 现场原样保留：新任务不被孤儿化，aiMode 的 chat 互斥可随其正常收口
    expect(store.sessionId).not.toBe(target)
    expect(store.activeTaskId).toBe('task-new')
    expect(store.chatState).toBe('streaming')
  })

  it('switchHistorySession：点当前会话直接关列表回实时视图', async () => {
    const store = makeStore()
    await store.loadAgents()
    store.messages.push({ id: 'live', role: 'user', content: '新问题', timestamp: '2026-01-02T00:00:00.000Z', streamState: 'done' })
    await nextTick()
    store.flushPersistTranscript()
    const currentId = store.sessionId

    store.openHistory()
    await expect(store.switchHistorySession(currentId)).resolves.toBe(true)
    expect(store.historyOpen).toBe(false)
    expect(store.sessionId).toBe(currentId)
  })

  it('removeHistorySession：单删连转录槽并通知主进程销毁模型上下文；当前会话不可删', async () => {
    const store = makeStore()
    const api = setupInkmindMock()
    await store.loadAgents()
    seedConversation(store)
    await nextTick()
    const oldId = store.sessionId
    await store.newSession()
    const currentId = store.sessionId
    store.messages.push({ id: 'live', role: 'user', content: '新会话问题', timestamp: '2026-01-02T00:00:00.000Z', streamState: 'done' })
    await nextTick()
    store.flushPersistTranscript()

    store.openHistory()
    store.removeHistorySession(oldId)
    expect(store.historyEntries.map(entry => entry.sessionId)).not.toContain(oldId)
    expect(loadSessionMessages(BASE, oldId)).toBeNull()
    expect(api.clearSession).toHaveBeenCalledWith({ sessionIds: [oldId] })

    // 当前会话不可删（正在进行时）
    store.removeHistorySession(currentId)
    expect(loadSessionMessages(BASE, currentId)).toHaveLength(1)
  })

  it('clearHistoryAll：清空历史保留当前会话槽', async () => {
    const store = makeStore()
    await store.loadAgents()
    seedConversation(store)
    await nextTick()
    const firstId = store.sessionId
    await store.newSession()
    store.messages.push({ id: 'live', role: 'user', content: '第二轮', timestamp: '2026-01-02T00:00:00.000Z', streamState: 'done' })
    await nextTick()
    store.flushPersistTranscript()
    const currentId = store.sessionId
    expect(listSessionHistory(BASE)).toHaveLength(2)

    store.openHistory()
    store.clearHistoryAll()

    expect(store.historyEntries.map(entry => entry.sessionId)).toEqual([currentId])
    expect(loadSessionMessages(BASE, firstId)).toBeNull()
    expect(loadSessionMessages(BASE, currentId)).toHaveLength(1)
  })

  it('空会话不进历史：轮换无消息会话后索引不新增条目', async () => {
    const store = makeStore()
    await store.loadAgents()
    await store.newSession()
    expect(listSessionHistory(BASE)).toEqual([])
  })

  it('重启恢复：同 localStorage 上新 store 实例回填当前会话转录并可切回历史', async () => {
    const first = makeStore()
    await first.loadAgents()
    seedConversation(first)
    await nextTick()
    const oldId = first.sessionId
    await first.newSession()
    first.messages.push({ id: 'cur', role: 'user', content: '当前会话问题', timestamp: '2026-01-02T00:00:00.000Z', streamState: 'done' })
    await nextTick()
    first.flushPersistTranscript()
    const currentId = first.sessionId

    // 模拟重启：同 pinia 新实例（sessionStorageKey 槽里的会话 ID 延续当前会话）
    setActivePinia(createPinia())
    const second = makeStore()
    // 代理清单是切回的前置（条目按 agentId 恢复身份）：与面板挂载同序
    await second.loadAgents()
    expect(second.sessionId).toBe(currentId)
    expect(second.messages.map(message => message.content)).toEqual(['当前会话问题'])
    second.openHistory()
    expect(second.historyEntries.map(entry => entry.sessionId)).toContain(oldId)
    await expect(second.switchHistorySession(oldId)).resolves.toBe(true)
    expect(second.messages).toHaveLength(2)
  })

  it('容量淘汰：被淘汰的会话同步通知主进程销毁其持久产物', async () => {
    const api = setupInkmindMock()
    const store = makeStore()
    await store.loadAgents()
    const clearSession = vi.fn().mockResolvedValue({ discarded: [] })
    api.clearSession = clearSession
    const max = C().globalAssistant.historyMaxSessions

    // 逐轮 newSession：每轮沉淀为历史条目并轮换会话键（超上限后触发淘汰）
    for (let i = 0; i < max + 2; i += 1) {
      store.messages.push({ id: `m-${i}`, role: 'user', content: `第 ${i} 轮`, timestamp: '2026-01-01T00:00:00.000Z', streamState: 'done' })
      await nextTick()
      await store.newSession()
    }
    store.messages.push({ id: 'last', role: 'user', content: '触发淘汰', timestamp: '2026-01-01T00:00:00.000Z', streamState: 'done' })
    await nextTick()
    store.flushPersistTranscript()

    await vi.waitFor(() => expect(clearSession).toHaveBeenCalled())
    const payload = clearSession.mock.calls[0][0] as { sessionIds: string[] }
    expect(Array.isArray(payload.sessionIds)).toBe(true)
    expect(payload.sessionIds.length).toBeGreaterThan(0)
  })

  it('历史产物销毁失败：仅留痕不抛出（转录已删，残留产物对用户不可见）', async () => {
    const api = setupInkmindMock()
    const store = makeStore()
    await store.loadAgents()
    api.clearSession = vi.fn().mockRejectedValue(new Error('销毁通道断开'))
    const max = C().globalAssistant.historyMaxSessions

    for (let i = 0; i < max + 2; i += 1) {
      store.messages.push({ id: `m-${i}`, role: 'user', content: `第 ${i} 轮`, timestamp: '2026-01-01T00:00:00.000Z', streamState: 'done' })
      await nextTick()
      await store.newSession()
    }
    store.messages.push({ id: 'last', role: 'user', content: '触发淘汰', timestamp: '2026-01-01T00:00:00.000Z', streamState: 'done' })
    await nextTick()
    expect(() => store.flushPersistTranscript()).not.toThrow()

    await vi.waitFor(() => expect(console.warn).toHaveBeenCalled())
    expect(vi.mocked(console.warn).mock.calls.some(call => String(call[0]).includes('历史会话产物销毁失败'))).toBe(true)
  })
})
