/**
 * chat store 覆盖率补充（批次 stores-major 独立成文：仓库多工具并发，避开共享 *-cov.spec.ts）
 *
 * 覆盖既有 chat.spec.ts / chat-extra.spec.ts / chat-cov.spec.ts 未触达的路径：
 * - 转录回填（setNovelId 命中历史槽）与防抖落盘（消息变更 800ms 后写入当前会话槽）
 * - 会话历史：轮换沉淀、switchHistorySession 切回（恢复转录与代理身份）、条目销毁通知主进程
 * - 会话模型清单 loadSessionModels（成功/失败/并发世代守卫）与 effectiveModelRef 预览推导、setSessionModelId 刷新
 * - appendCommandTranscript / requestPrefill（seq 递增）/ clearPrefill
 * - loadAgents 异常结构降级与「当前代理已不在注册表」回落默认
 * - 防线预检阻断三分支（会话轮换丢弃、本地中止撤销气泡、正常阻断推错误气泡 + 信号）
 * - 陈旧响应定向中止在中止通道失败时仍丢弃响应
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { nextTick } from 'vue'
import { useChatStore } from '@/renderer/stores/chat'
import { C } from '@/shared/app-config'
import type { AgentMeta } from '@/shared/types/agent'
import type { ChatMessage } from '@/shared/types'

vi.mock('@/renderer/composables/discrete', () => ({
  discreteMessage: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn() },
  discreteWarnThrottled: vi.fn(),
}))

const SESSION_PREFIX = C().storageKeys.chatSessionPrefix
const GENERAL_ID = C().agents.novelGeneralId

function makeAgent(agentId: AgentMeta['agentId']): AgentMeta {
  return {
    agentId,
    label: (C().agents.labels as Record<string, string>)[agentId] ?? agentId,
    directory: null,
    trigger: 'manual',
    kind: 'builtin',
    domain: agentId.startsWith('screenplay-') ? 'screenplay' : agentId === 'global' ? 'global' : 'novel',
  }
}

function makeMessage(role: 'user' | 'assistant', content: string): ChatMessage {
  return { id: `${role}-${content}`, role, content, timestamp: new Date().toISOString(), streamState: 'done' }
}

interface StorageStub {
  map: Map<string, string>
  getItem: Mock<(key: string) => string | null>
  setItem: Mock<(key: string, value: string) => void>
  removeItem: Mock<(key: string) => void>
}

/** 内存版 localStorage 桩（node 环境无 DOM；store 消费 getItem/setItem/removeItem） */
function createStorageStub(): StorageStub {
  const map = new Map<string, string>()
  return {
    map,
    getItem: vi.fn((key: string) => map.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { map.set(key, String(value)) }),
    removeItem: vi.fn((key: string) => { map.delete(key) }),
  }
}

/** window.inkmind 桩（agent/settings 命名空间可按用例覆写；skills/writing 为 store 依赖的最小面） */
function stubInkmind(overrides: Record<string, unknown> = {}) {
  const inkmind = {
    agent: {
      list: vi.fn().mockResolvedValue({ agents: [makeAgent(GENERAL_ID), makeAgent(C().agents.novelWriterId)] }),
      chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 't1' }),
      abort: vi.fn().mockResolvedValue({ aborted: true }),
      newSession: vi.fn().mockResolvedValue({ rotated: true }),
      switch: vi.fn().mockResolvedValue({ switched: true }),
      clearSession: vi.fn().mockImplementation(async (data: { sessionId?: string }) => ({ discarded: data.sessionId ? [data.sessionId] : [] })),
      effectiveModel: vi.fn().mockResolvedValue({ model: null }),
      ...overrides,
    },
    settings: {
      modelList: vi.fn().mockResolvedValue({ models: [] }),
      providerList: vi.fn().mockResolvedValue([]),
    },
    skills: { forAgent: vi.fn().mockResolvedValue({ skills: [] }) },
    writing: { onBatchProgress: vi.fn(() => () => {}) },
  }
  vi.stubGlobal('window', { inkmind })
  return inkmind
}

let storage: StorageStub

async function freshChat(overrides: Record<string, unknown> = {}) {
  const inkmind = stubInkmind(overrides)
  const store = useChatStore()
  await store.loadAgents()
  return { store, inkmind }
}

describe('chat store — 转录与预填补充', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    storage = createStorageStub()
    vi.stubGlobal('localStorage', storage)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('setNovelId：命中历史槽时回填上次可见历史（模型上下文由主进程持久会话延续）', async () => {
    stubInkmind()
    const restored = [makeMessage('user', '上次的问题'), makeMessage('assistant', '上次的回答')]
    const sid = 'session-1'
    storage.map.set(`${SESSION_PREFIX}novel-1`, sid)
    storage.map.set(`${SESSION_PREFIX}novel-1:history:${sid}`, JSON.stringify({ version: 1, messages: restored }))
    const store = useChatStore()

    store.setNovelId('novel-1')

    expect(store.messages).toEqual(restored)
  })

  it('setNovelId：无转录记录时消息保持为空（不臆造历史）', async () => {
    stubInkmind()
    const store = useChatStore()

    store.setNovelId('novel-empty')

    expect(store.messages).toEqual([])
  })

  it('重启恢复同一会话：按历史条目恢复原代理身份，不回落默认代理', async () => {
    const sid = 'sid-writer'
    const now = new Date().toISOString()
    storage.map.set(`${SESSION_PREFIX}novel-r`, sid)
    storage.map.set(`${SESSION_PREFIX}novel-r:history-index`, JSON.stringify([{
      sessionId: sid, agentId: C().agents.novelWriterId, agentLabel: '执笔', title: '上次对话',
      createdAt: now, updatedAt: now, messageCount: 1,
    }]))
    const inkmind = stubInkmind({
      list: vi.fn().mockResolvedValue({
        agents: [makeAgent(GENERAL_ID), makeAgent(C().agents.novelWriterId)],
      }),
    })
    const store = useChatStore()

    store.setNovelId('novel-r')
    await store.loadAgents()

    expect(inkmind.agent.clearSession).not.toHaveBeenCalled()
    expect(store.currentAgent?.agentId).toBe(C().agents.novelWriterId)
    expect(store.sessionId).toBe(sid)
  })

  it('重启恢复指向已删除代理：销毁旧产物并轮换新会话，回落默认代理', async () => {
    const sid = 'sid-gone'
    const now = new Date().toISOString()
    storage.map.set(`${SESSION_PREFIX}novel-u`, sid)
    storage.map.set(`${SESSION_PREFIX}novel-u:history:${sid}`, JSON.stringify({ version: 1, messages: [makeMessage('user', '旧问题')] }))
    storage.map.set(`${SESSION_PREFIX}novel-u:history-index`, JSON.stringify([{
      sessionId: sid, agentId: 'removed-agent', agentLabel: '已删除代理', title: '旧问题',
      createdAt: now, updatedAt: now, messageCount: 1,
    }]))
    const inkmind = stubInkmind()
    const store = useChatStore()

    store.setNovelId('novel-u')
    expect(store.messages).toHaveLength(1)
    await store.loadAgents()

    expect(inkmind.agent.clearSession).toHaveBeenCalledWith({ sessionId: sid })
    expect(store.sessionId).not.toBe(sid)
    expect(store.messages).toEqual([])
    expect(store.currentAgent?.agentId).toBe(GENERAL_ID)
  })

  it('消息变更后防抖落盘：800ms 后转录写入当前会话的历史槽', async () => {
    stubInkmind()
    const store = useChatStore()
    store.setNovelId('novel-debounce')
    const sid = store.sessionId
    const message = makeMessage('user', '防抖落盘的消息')

    store.messages = [message]
    await nextTick()

    await vi.waitFor(() => {
      const raw = storage.map.get(`${SESSION_PREFIX}novel-debounce:history:${sid}`)
      expect(raw).toBeTruthy()
      // 测试读回自身触发的落盘：形状由 transcript 模块的 PersistedTranscript 契约固定
      const persisted = JSON.parse(raw ?? 'null') as { messages: ChatMessage[] }
      expect(persisted.messages).toEqual([message])
    }, { timeout: 3000 })
  })

  it('appendCommandTranscript：命令原文入 user 气泡、命令面输出入 assistant 气泡（均为终态）', async () => {
    const { store } = await freshChat()

    store.appendCommandTranscript('/compact', '上下文已压缩')

    expect(store.messages).toHaveLength(2)
    expect(store.messages[0]).toMatchObject({ role: 'user', content: '/compact', streamState: 'done', commandInput: { name: 'compact' } })
    expect(store.messages[1]).toMatchObject({
      role: 'assistant',
      content: '上下文已压缩',
      streamState: 'done',
      commandResult: { name: 'compact', ok: true },
    })
    // 命令面输出独立于任务上下文：不携带 taskId/retryContext
    expect(store.messages[1].taskId).toBeUndefined()
    expect(store.messages[1].retryContext).toBeUndefined()

    // 无命令名前缀的文本仍按普通转录上屏（不伪造命令芯片）
    store.appendCommandTranscript('无斜杠文本', '输出')
    expect(store.messages[2].commandInput).toBeUndefined()
    expect(store.messages[3].commandResult).toBeUndefined()
  })

  // ── 会话历史（沉淀全部会话，可切回继续对话） ────────────────────────────
  it('newSession 轮换：旧会话沉淀为历史条目，新会话从零开始', async () => {
    const { store } = await freshChat()
    store.setNovelId('novel-h1')
    store.messages = [makeMessage('user', '第一轮提问'), makeMessage('assistant', '第一轮回答')]
    await nextTick()
    store.flushPersistTranscript()
    const oldId = store.sessionId

    await store.newSession()

    expect(store.sessionId).not.toBe(oldId)
    expect(store.messages).toEqual([])
    store.openHistory()
    expect(store.historyEntries.map(entry => entry.sessionId)).toContain(oldId)
  })

  it('switchHistorySession：切回接管实时视图并恢复该会话的代理身份', async () => {
    const { store } = await freshChat()
    store.setNovelId('novel-h2')
    store.messages = [makeMessage('user', '旧会话提问'), makeMessage('assistant', '旧会话回答')]
    await nextTick()
    store.flushPersistTranscript()
    const oldId = store.sessionId
    await store.newSession()
    await store.switchAgent(C().agents.novelWriterId)
    expect(store.currentAgentId).toBe(C().agents.novelWriterId)

    store.openHistory()
    await expect(store.switchHistorySession(oldId)).resolves.toBe(true)

    expect(store.historyOpen).toBe(false)
    expect(store.sessionId).toBe(oldId)
    expect(store.currentAgentId).toBe(GENERAL_ID)
    expect(store.messages.map(message => message.content)).toEqual(['旧会话提问', '旧会话回答'])
    expect(storage.map.get(`${SESSION_PREFIX}novel-h2`)).toBe(oldId)
  })

  it('switchHistorySession：中止等待窗内又受理新任务时拒绝切换（防孤儿化与互斥占位）', async () => {
    const { store, inkmind } = await freshChat({
      // 模拟中止 IPC 往返期间用户又发送：abort 处理器先重立任务态再返回。
      // markStreamingDone 的 isActiveTask 守卫不会把状态清回 idle，切换函数据 hasActiveChat 复核拒绝
      abort: vi.fn().mockImplementation(async () => {
        store.activeTaskId = 'task-new'
        store.chatState = 'streaming'
        return { aborted: true }
      }),
    })
    store.setNovelId('novel-h7')
    store.messages = [makeMessage('user', '旧会话提问')]
    await nextTick()
    store.flushPersistTranscript()
    await store.newSession()
    store.openHistory()
    const target = store.historyEntries[0]?.sessionId
    expect(target).toBeTruthy()

    store.activeTaskId = 'task-old'
    store.chatState = 'streaming'
    await expect(store.switchHistorySession(target!)).resolves.toBe(false)
    // 现场原样保留：新任务不被孤儿化，aiMode 的 chat 互斥可随其正常收口；提示可见
    expect(store.sessionId).not.toBe(target)
    expect(store.activeTaskId).toBe('task-new')
    expect(store.chatState).toBe('streaming')
    const { discreteMessage } = await import('@/renderer/composables/discrete')
    expect(discreteMessage.warning).toHaveBeenCalledWith(C().uiMessages.switchSessionTaskStarted)
    expect(inkmind.agent.abort).toHaveBeenCalledWith({ taskId: 'task-old' })
  })

  it('switchAgent 保留同一会话并交接上下文：历史条目随当前身份更新（不产生旧身份副本）', async () => {
    const { store } = await freshChat()
    store.setNovelId('novel-h5')
    store.messages = [makeMessage('user', '第一轮提问')]
    await nextTick()
    store.flushPersistTranscript()
    const oldId = store.sessionId

    await store.switchAgent(C().agents.novelWriterId)

    // 跨代理上下文接力（handoff）：会话键不轮换、消息保留，历史条目归属当前执笔身份
    expect(store.sessionId).toBe(oldId)
    expect(store.messages.map(message => message.content)).toEqual(['第一轮提问'])
    store.openHistory()
    expect(store.historyEntries.find(entry => entry.sessionId === oldId)?.agentId).toBe(C().agents.novelWriterId)
  })

  it('switchHistorySession：条目不在列表内或代理已删除时拒绝并给出可见原因', async () => {
    const { store } = await freshChat()
    store.setNovelId('novel-h3')
    store.openHistory()

    await expect(store.switchHistorySession('missing')).resolves.toBe(false)
    expect(store.historyError).toBe(C().globalAssistant.historyUi.switchFailed)

    store.historyEntries.push({
      sessionId: 'ghost', agentId: 'deleted-agent', agentLabel: '已删除代理',
      title: '旧会话', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', messageCount: 1,
    })
    await expect(store.switchHistorySession('ghost')).resolves.toBe(false)
    expect(store.historyError).toBe(C().globalAssistant.historyUi.switchAgentMissing)
    expect(store.sessionId).not.toBe('ghost')
  })

  it('removeHistorySession / clearHistoryAll：销毁条目并通知主进程删除模型上下文', async () => {
    const { store, inkmind } = await freshChat()
    store.setNovelId('novel-h4')
    store.messages = [makeMessage('user', '旧会话')]
    await nextTick()
    store.flushPersistTranscript()
    const oldId = store.sessionId
    await store.newSession()
    store.messages = [makeMessage('user', '当前会话')]
    await nextTick()
    store.flushPersistTranscript()
    const currentId = store.sessionId

    store.openHistory()
    store.removeHistorySession(oldId)
    expect(store.historyEntries.map(entry => entry.sessionId)).not.toContain(oldId)
    expect(inkmind.agent.clearSession).toHaveBeenCalledWith({ sessionIds: [oldId] })

    // 当前会话不可删
    store.removeHistorySession(currentId)
    expect(store.historyEntries.map(entry => entry.sessionId)).toEqual([currentId])

    store.openHistory()
    store.messages = [makeMessage('user', '又一轮')]
    await nextTick()
    store.flushPersistTranscript()
    const againId = store.sessionId
    store.clearHistoryAll()
    // 清空历史保留当前会话（正在使用中，删掉即断裂）
    expect(store.historyEntries.map(entry => entry.sessionId)).toEqual([againId])
  })

  it('requestPrefill：seq 递增区分同文本重复请求，clearPrefill 置回 null', async () => {
    const { store } = await freshChat()

    store.requestPrefill('修复档案')
    const first = store.prefillRequest
    store.requestPrefill('修复档案')

    expect(first).toEqual({ text: '修复档案', seq: 1 })
    expect(store.prefillRequest).toEqual({ text: '修复档案', seq: 2 })

    store.clearPrefill()
    expect(store.prefillRequest).toBeNull()
  })
})

describe('chat store — 会话模型与代理清单补充', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    storage = createStorageStub()
    vi.stubGlobal('localStorage', storage)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('loadSessionModels：成功写入下拉选项并复位 loading', async () => {
    const { store, inkmind } = await freshChat()
    inkmind.settings.providerList.mockResolvedValue([{ id: 'p1', name: '供应商一' }])
    inkmind.settings.modelList.mockResolvedValue({ models: [{ id: 'p1:m1', providerId: 'p1', label: '模型一' }] })

    await store.loadSessionModels()

    expect(store.sessionModelOptions).toEqual([{ label: '供应商一 / 模型一', value: 'p1:m1' }])
    expect(store.sessionModelsLoading).toBe(false)
  })

  it('loadSessionModels：失败按默认模型继续（选项留空、loading 复位、不外抛）', async () => {
    const { store, inkmind } = await freshChat()
    inkmind.settings.modelList.mockRejectedValue(new Error('清单读取失败'))

    await expect(store.loadSessionModels()).resolves.toBeUndefined()

    expect(store.sessionModelOptions).toEqual([])
    expect(store.sessionModelsLoading).toBe(false)
    expect(console.warn).toHaveBeenCalled()
  })

  it('loadSessionModels：并发请求的陈旧响应不覆盖后发结果', async () => {
    const { store, inkmind } = await freshChat()
    const firstGate = Promise.withResolvers<void>()
    inkmind.settings.providerList.mockResolvedValue([{ id: 'p1', name: '供应商一' }])
    inkmind.settings.modelList
      .mockImplementationOnce(async () => { await firstGate.promise; return { models: [{ id: 'p1:stale', providerId: 'p1', label: '旧模型' }] } })
      .mockResolvedValueOnce({ models: [{ id: 'p1:fresh', providerId: 'p1', label: '新模型' }] })

    const stale = store.loadSessionModels()
    await store.loadSessionModels()
    firstGate.resolve()
    await stale

    expect(store.sessionModelOptions).toEqual([{ label: '供应商一 / 新模型', value: 'p1:fresh' }])
  })

  it('setSessionModelId：切换后预览刷新，effectiveModelRef 在选项内即回填完整引用', async () => {
    const { store, inkmind } = await freshChat()
    inkmind.settings.providerList.mockResolvedValue([{ id: 'p1', name: '供应商一' }])
    inkmind.settings.modelList.mockResolvedValue({ models: [{ id: 'p1:m1', providerId: 'p1', label: '模型一' }] })
    inkmind.agent.effectiveModel.mockResolvedValue({
      model: { providerId: 'p1', providerName: '供应商一', modelId: 'm1' },
    })
    await store.loadSessionModels()

    store.setSessionModelId('p1:m1')

    expect(store.sessionModelId).toBe('p1:m1')
    await vi.waitFor(() => expect(store.effectiveModelRef).toBe('p1:m1'))
  })

  it('effectiveModelRef：预览引用不在下拉选项内时回落 null（下拉回落占位）', async () => {
    const { store, inkmind } = await freshChat()
    inkmind.agent.effectiveModel.mockResolvedValue({
      model: { providerId: 'p1', providerName: '供应商一', modelId: 'ghost' },
    })

    store.setSessionModelId('p1:ghost')

    await vi.waitFor(() => expect(inkmind.agent.effectiveModel).toHaveBeenCalled())
    expect(store.effectiveModelRef).toBeNull()
  })

  it('loadSessionModels：陈旧失败响应不覆盖后发结果的状态与提示', async () => {
    const { store, inkmind } = await freshChat()
    const firstGate = Promise.withResolvers<never>()
    inkmind.settings.providerList.mockResolvedValue([{ id: 'p1', name: '供应商一' }])
    inkmind.settings.modelList
      .mockReturnValueOnce(firstGate.promise)
      .mockResolvedValueOnce({ models: [{ id: 'p1:fresh', providerId: 'p1', label: '新模型' }] })
    const warnCallsBefore = vi.mocked(console.warn).mock.calls.length

    const stale = store.loadSessionModels()
    await store.loadSessionModels()
    firstGate.reject(new Error('旧请求超时'))
    await stale

    expect(store.sessionModelOptions).toEqual([{ label: '供应商一 / 新模型', value: 'p1:fresh' }])
    expect(store.sessionModelsLoading).toBe(false)
    expect(vi.mocked(console.warn).mock.calls.length).toBe(warnCallsBefore)
  })

  it('setSessionModelId：重复设置同值早退，不重复刷新预览', async () => {
    const { store, inkmind } = await freshChat()
    store.setSessionModelId('p1:m1')
    const callsBefore = inkmind.agent.effectiveModel.mock.calls.length

    store.setSessionModelId('p1:m1')

    expect(inkmind.agent.effectiveModel.mock.calls.length).toBe(callsBefore)
  })

  it('setSessionModelId：活动任务窗口内保留任务用量（读数归属当前任务）', async () => {
    const { store } = await freshChat()
    store.chatState = 'streaming'
    store.contextUsage = { taskId: 't-live', inputTokens: 100 }

    store.setSessionModelId('p1:m1')

    expect(store.sessionModelId).toBe('p1:m1')
    expect(store.contextUsage?.taskId).toBe('t-live')
  })

  it('loadAgents：清单结构异常时降级为空列表并留痕（不误报「加载代理列表失败」）', async () => {
    const inkmind = stubInkmind({ list: vi.fn().mockResolvedValue({ agents: null }) })
    const store = useChatStore()

    await store.loadAgents()

    expect(inkmind.agent.list).toHaveBeenCalled()
    expect(store.agents).toEqual([])
    expect(store.agentsError).toBeNull()
    expect(console.warn).toHaveBeenCalledWith('[chat] agent.list 返回异常结构:', { agents: null })
  })

  it('loadAgents：当前代理已不在注册表时回落默认代理（防选择器悬挂陈旧身份）', async () => {
    const { store } = await freshChat()
    store.currentAgent = makeAgent(C().agents.novelWriterId)
    // 他窗删除自定义代理后广播重载：新清单不含当前选中代理
    const inkmind = stubInkmind({ list: vi.fn().mockResolvedValue({ agents: [makeAgent(GENERAL_ID)] }) })

    await store.loadAgents()

    expect(inkmind.agent.list).toHaveBeenCalled()
    expect(store.currentAgent?.agentId).toBe(GENERAL_ID)
  })
})

describe('chat store — IPC 失败与陈旧响应补充', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    storage = createStorageStub()
    vi.stubGlobal('localStorage', storage)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('chat IPC 拒绝：错误气泡携带失败原因与重试上下文', async () => {
    const { store, inkmind } = await freshChat()
    inkmind.agent.chat.mockRejectedValue(new Error('网络断开'))

    const accepted = await store.sendMessage('继续写第三章')

    expect(accepted).toBe(true)
    expect(store.chatState).toBe('error')
    const bubble = store.messages[store.messages.length - 1]
    expect(bubble).toMatchObject({ role: 'assistant', streamState: 'error' })
    expect(bubble.content).toContain('网络断开')
    expect(bubble.failureReason).toBe(bubble.content)
    expect(bubble.retryContext?.text).toBe('继续写第三章')
  })

  it('请求失败且会话已轮换：丢弃响应、不复活已清空对话', async () => {
    const { store, inkmind } = await freshChat()
    inkmind.agent.chat.mockImplementation(async () => {
      await store.newSession()
      throw new Error('网络断开')
    })

    const accepted = await store.sendMessage('继续写第三章')

    expect(accepted).toBe(false)
    expect(store.messages).toEqual([])
  })

  it('发送失败且窗口期已被本地中止：撤销 user 气泡并按未受理返回 false', async () => {
    const { store, inkmind } = await freshChat()
    inkmind.agent.chat.mockImplementation(async () => {
      await store.abortChat()
      throw new Error('网络断开')
    })

    const accepted = await store.sendMessage('继续写第三章')

    expect(accepted).toBe(false)
    expect(store.messages).toEqual([])
  })

  it('发送失败且窗口期已本地中止：撤销 user 气泡、不推错误消息、保持 aborted', async () => {
    const { store, inkmind } = await freshChat()
    inkmind.agent.chat.mockImplementation(async () => {
      await store.abortChat()
      throw new Error('网络断开')
    })

    const accepted = await store.sendMessage('hi')

    expect(accepted).toBe(false)
    expect(store.messages).toEqual([])
    expect(store.chatState).toBe('aborted')
  })

  it('重发路径（skipUserMessage）本地中止：无本次 user 气泡可撤销，按未受理返回', async () => {
    const { store, inkmind } = await freshChat()
    inkmind.agent.chat.mockImplementation(async () => {
      await store.abortChat()
      return { taskId: 'late-1' }
    })

    const accepted = await store.sendMessage('原轮提问', {}, undefined, true)

    expect(accepted).toBe(false)
    expect(store.messages).toEqual([])
    expect(store.chatState).toBe('aborted')
  })

  it('普通对话返回前会话轮换：定向中止已受理任务（中止通道失败也不复活气泡）', async () => {
    const { store, inkmind } = await freshChat({ abort: vi.fn().mockRejectedValue(new Error('中止通道失败')) })
    inkmind.agent.chat.mockImplementation(async () => {
      await store.newSession()
      return { taskId: 'stale-task' }
    })

    const accepted = await store.sendMessage('hi')

    expect(accepted).toBe(false)
    expect(inkmind.agent.abort).toHaveBeenCalledWith({ taskId: 'stale-task' })
    expect(store.messages).toEqual([])
    expect(store.chatState).toBe('idle')
  })
})
