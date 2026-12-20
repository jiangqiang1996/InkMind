/**
 * globalAssistant store 覆盖率补充（批次 stores-major 独立成文：仓库多工具并发，避开共享 *-cov.spec.ts）
 *
 * 覆盖既有 spec（renderer/stores/globalAssistant*.spec.ts）未触达的路径：
 * - 会话模型清单 loadSessionModels（成功/失败）、setSessionModelId 与 effectiveModelRef/displayedContextUsage 派生
 * - reloadSkills（配置变更广播入口：有代理重拉、无代理 no-op）
 * - 合成宿主 ensureStreamingMessage（委派前缀任务建流式宿主）与 activeDelegateCount/pendingActions 派生
 * - 确认卡 upsertAction 终态不被迟到旧快照回退；持久化确认卡恢复（待确认卡按过期交代）
 * - 转录防抖落盘（消息变更 800ms 后写入按会话分槽的历史槽）与 viewHistorySession 未知会话守卫
 * - sendMessage 本地中止分支（含 skipUserMessage 重发路径不撤销已有气泡）
 * - switchAgent 拒绝分支（task_running/其他原因/过期请求静默/清单未命中保持现代理）
 * - startImport 无可用档位时的配置缺陷兜底
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { nextTick } from 'vue'
import { useGlobalAssistantStore } from '@/renderer/stores/globalAssistant'
import { discreteMessage } from '@/renderer/composables/discrete'
import { C, setAppConstants } from '@/shared/app-config'
import type { AgentId } from '@/shared/types/agent'
import type { GlobalActionCard } from '@/shared/types/global-assistant'
import type { ChatMessage } from '@/shared/types'

vi.mock('@/renderer/composables/discrete', () => ({
  discreteMessage: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn() },
  discreteWarnThrottled: vi.fn(),
}))

/** 出厂常量引用：定制用例改完后必须还原（afterEach） */
const FACTORY = C()

interface StorageStub {
  map: Map<string, string>
  getItem: Mock<(key: string) => string | null>
  setItem: Mock<(key: string, value: string) => void>
  removeItem: Mock<(key: string) => void>
}

/** localStorage 桩：store 创建（setup 期）即读取，必须在 useGlobalAssistantStore 前就位 */
function stubLocalStorage(): StorageStub {
  const map = new Map<string, string>()
  const stub: StorageStub = {
    map,
    getItem: vi.fn((key: string) => map.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { map.set(key, String(value)) }),
    removeItem: vi.fn((key: string) => { map.delete(key) }),
  }
  vi.stubGlobal('localStorage', stub)
  return stub
}

function makeAgent(agentId: AgentId) {
  return { agentId, label: C().agents.labels[agentId] ?? agentId, directory: null, trigger: 'manual' as const, kind: 'builtin' as const }
}

function makeCard(
  id: string,
  status: GlobalActionCard['status'],
  label = '建书',
  sessionId: string = useGlobalAssistantStore().sessionId,
): GlobalActionCard {
  return {
    id,
    sessionId,
    kind: 'createNovel',
    label,
    status,
    params: { name: '书', drafts: [] },
    preview: [],
    createdAt: '2026-01-01T00:00:00.000Z',
  }
}

function setupInkmindMock(overrides: Record<string, unknown> = {}) {
  const globalAssistant = {
    listAgents: vi.fn().mockResolvedValue({ agents: [makeAgent(C().globalAssistant.agentId)] }),
    chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'g-1', accepted: true }),
    abort: vi.fn().mockResolvedValue({ aborted: true, taskIds: [] }),
    newSession: vi.fn().mockResolvedValue({ rotated: true }),
    clearSession: vi.fn().mockImplementation(async (data: { sessionId?: string }) => ({ discarded: data.sessionId ? [data.sessionId] : [] })),
    switchAgent: vi.fn().mockResolvedValue({ agentId: C().globalAssistant.agentId, switched: true }),
    actionList: vi.fn().mockResolvedValue({ actions: [] }),
    actionConfirm: vi.fn().mockResolvedValue({ success: true, action: null }),
    actionDiscard: vi.fn().mockResolvedValue({ discarded: true }),
    startImport: vi.fn().mockResolvedValue({ started: true }),
    settleImport: vi.fn().mockResolvedValue({ settled: true }),
    ...overrides,
  }
  const agent = { effectiveModel: vi.fn().mockResolvedValue({ model: null }) }
  const settings = {
    modelList: vi.fn().mockResolvedValue({ models: [] }),
    providerList: vi.fn().mockResolvedValue([]),
  }
  const skills = { forAgent: vi.fn().mockResolvedValue({ skills: [] }) }
  const workspace = { pickExternalFiles: vi.fn().mockResolvedValue({ files: [], skipped: [] }) }
  vi.stubGlobal('window', { inkmind: { globalAssistant, agent, settings, skills, workspace } })
  return { globalAssistant, agent, settings, skills }
}

describe('globalAssistant store — 会话模型与技能重载补充', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    stubLocalStorage()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    setAppConstants(FACTORY)
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('loadSessionModels：成功写入下拉选项并复位 loading', async () => {
    const { settings } = setupInkmindMock()
    settings.providerList.mockResolvedValue([{ id: 'p1', name: '供应商一' }])
    settings.modelList.mockResolvedValue({ models: [{ id: 'p1:m1', providerId: 'p1', label: '模型一' }] })
    const store = useGlobalAssistantStore()

    await store.loadSessionModels()

    expect(store.sessionModelOptions).toEqual([{ label: '供应商一 / 模型一', value: 'p1:m1' }])
    expect(store.sessionModelsLoading).toBe(false)
  })

  it('loadSessionModels：失败按默认模型继续（选项留空、loading 复位、不外抛）', async () => {
    const { settings } = setupInkmindMock()
    settings.modelList.mockRejectedValue(new Error('清单读取失败'))
    const store = useGlobalAssistantStore()

    await expect(store.loadSessionModels()).resolves.toBeUndefined()

    expect(store.sessionModelOptions).toEqual([])
    expect(store.sessionModelsLoading).toBe(false)
    expect(console.warn).toHaveBeenCalled()
  })

  it('loadSessionModels：陈旧成功响应不覆盖后发结果', async () => {
    const { settings } = setupInkmindMock()
    const firstGate = Promise.withResolvers<void>()
    settings.providerList.mockResolvedValue([{ id: 'p1', name: '供应商一' }])
    settings.modelList
      .mockImplementationOnce(async () => { await firstGate.promise; return { models: [{ id: 'p1:stale', providerId: 'p1', label: '旧模型' }] } })
      .mockResolvedValueOnce({ models: [{ id: 'p1:fresh', providerId: 'p1', label: '新模型' }] })
    const store = useGlobalAssistantStore()

    const stale = store.loadSessionModels()
    await store.loadSessionModels()
    firstGate.resolve()
    await stale

    expect(store.sessionModelOptions).toEqual([{ label: '供应商一 / 新模型', value: 'p1:fresh' }])
  })

  it('loadSessionModels：陈旧失败响应不覆盖后发结果的状态与提示', async () => {
    const { settings } = setupInkmindMock()
    const firstGate = Promise.withResolvers<never>()
    settings.modelList
      .mockReturnValueOnce(firstGate.promise)
      .mockResolvedValueOnce({ models: [] })
    const warnCallsBefore = vi.mocked(console.warn).mock.calls.length
    const store = useGlobalAssistantStore()

    const stale = store.loadSessionModels()
    await store.loadSessionModels()
    firstGate.reject(new Error('旧请求超时'))
    await stale

    expect(store.sessionModelsLoading).toBe(false)
    expect(vi.mocked(console.warn).mock.calls.length).toBe(warnCallsBefore)
  })

  it('setSessionModelId：重复设置同值早退，不重复刷新预览', async () => {
    const { agent } = setupInkmindMock()
    const store = useGlobalAssistantStore()
    await store.loadAgents()
    store.setSessionModelId('p1:m1')
    const callsBefore = agent.effectiveModel.mock.calls.length

    store.setSessionModelId('p1:m1')

    expect(agent.effectiveModel.mock.calls.length).toBe(callsBefore)
  })

  it('effectiveModelRef：无预览（未加载生效模型）时为 null', async () => {
    setupInkmindMock()
    const store = useGlobalAssistantStore()

    expect(store.effectiveModelRef).toBeNull()
  })

  it('setSessionModelId：预览刷新后 effectiveModelRef 回填引用，用量条空闲期回落预览', async () => {
    const { settings, agent } = setupInkmindMock()
    settings.providerList.mockResolvedValue([{ id: 'p1', name: '供应商一' }])
    settings.modelList.mockResolvedValue({ models: [{ id: 'p1:m1', providerId: 'p1', label: '模型一' }] })
    agent.effectiveModel.mockResolvedValue({ model: { providerId: 'p1', providerName: '供应商一', modelId: 'm1' } })
    const store = useGlobalAssistantStore()
    await store.loadAgents()
    await store.loadSessionModels()

    store.setSessionModelId('p1:m1')

    expect(store.sessionModelId).toBe('p1:m1')
    await vi.waitFor(() => expect(store.effectiveModelRef).toBe('p1:m1'))
    // 任务用量未到达：用量条回落预览（占用恒 0 的会话前读数）
    expect(store.displayedContextUsage?.provider).toBe('p1')
  })

  it('reloadSkills：有当前代理时重拉技能清单（跨窗口配置变更广播入口）', async () => {
    const { skills } = setupInkmindMock()
    const store = useGlobalAssistantStore()
    await store.loadAgents()
    const callsAfterLoad = skills.forAgent.mock.calls.length

    await store.reloadSkills()

    expect(skills.forAgent.mock.calls.length).toBe(callsAfterLoad + 1)
    expect(skills.forAgent).toHaveBeenLastCalledWith({ agentId: C().globalAssistant.agentId })
  })

  it('reloadSkills：无当前代理时 no-op（不发起 IPC）', async () => {
    const { skills } = setupInkmindMock()
    const store = useGlobalAssistantStore()
    await store.loadAgents()
    store.currentAgent = null
    const callsBefore = skills.forAgent.mock.calls.length

    await store.reloadSkills()

    expect(skills.forAgent.mock.calls.length).toBe(callsBefore)
  })

  it('合成宿主：委派前缀任务按 label 建流式宿主并计入在途委派', async () => {
    const { globalAssistant } = setupInkmindMock()
    const store = useGlobalAssistantStore()
    await store.loadAgents()

    store.handleSubSessionEvent({
      taskId: `${C().globalAssistant.delegateParentTaskPrefix}sub-1`,
      subTaskId: 'sub-1',
      agentId: C().globalAssistant.agentId,
      label: '导入进行中',
      phase: 'start',
    })

    const host = store.messages.find(message => message.taskId?.startsWith(C().globalAssistant.delegateParentTaskPrefix))
    expect(host).toMatchObject({ role: 'assistant', content: '导入进行中', streamState: 'streaming' })
    expect(store.activeDelegateCount).toBe(1)
    expect(globalAssistant.chat).not.toHaveBeenCalled()
  })

  it('合成宿主：同任务已有消息时不重复建宿主（幂等）', async () => {
    setupInkmindMock()
    const store = useGlobalAssistantStore()
    await store.loadAgents()
    const taskId = `${C().globalAssistant.delegateParentTaskPrefix}sub-3`
    store.messages = [{ id: 'host', role: 'assistant', content: '已有宿主', taskId, timestamp: new Date().toISOString(), streamState: 'streaming' }]

    store.handleSubSessionEvent({ taskId, subTaskId: 'sub-3', agentId: C().globalAssistant.agentId, label: '重复 start', phase: 'start' })

    expect(store.messages).toHaveLength(1)
    expect(store.messages[0].content).toBe('已有宿主')
  })

  it('合成宿主：非委派前缀任务沿用早到缓冲（不凭空建宿主消息）', async () => {
    setupInkmindMock()
    const store = useGlobalAssistantStore()
    await store.loadAgents()

    store.handleSubSessionEvent({
      taskId: 'plain-task',
      subTaskId: 'sub-2',
      agentId: C().globalAssistant.agentId,
      label: '普通子会话',
      phase: 'start',
    })

    expect(store.messages).toEqual([])
    expect(store.activeDelegateCount).toBe(0)
  })

  it('上下文压缩检查点：同会话追加卡片消息，其它会话忽略', async () => {
    setupInkmindMock()
    const store = useGlobalAssistantStore()

    store.handleCompaction({
      sessionId: 'other-session',
      taskId: 'task-other',
      compactionId: 'cmp-other',
      shadowedCount: 1,
      shadowedTokens: 10,
      provider: 'p',
      model: 'm',
    })
    expect(store.messages).toEqual([])

    store.handleCompaction({
      sessionId: store.sessionId,
      taskId: 'task-1',
      compactionId: 'cmp-1',
      shadowedCount: 2,
      shadowedTokens: 900,
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    })

    expect(store.messages).toHaveLength(1)
    expect(store.messages[0]).toMatchObject({
      role: 'assistant',
      content: '',
      streamState: 'done',
      compaction: {
        compactionId: 'cmp-1',
        shadowedCount: 2,
        shadowedTokens: 900,
        provider: 'deepseek-official',
        model: 'deepseek-chat',
      },
    })
  })

  it('压缩卡片插在在制回复之前（压缩后正文必须落在卡片下方，不能被卡片顶到末尾）', async () => {
    setupInkmindMock()
    const store = useGlobalAssistantStore()
    const streaming = {
      id: 'streaming-1',
      role: 'assistant' as const,
      content: '',
      timestamp: new Date().toISOString(),
      streamState: 'streaming' as const,
      taskId: 'task-1',
    }
    store.messages.push(streaming)

    store.handleCompaction({
      sessionId: store.sessionId,
      taskId: 'task-1',
      compactionId: 'cmp-1',
      shadowedCount: 2,
      shadowedTokens: 900,
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    })

    expect(store.messages).toHaveLength(2)
    expect(store.messages[0].compaction?.compactionId).toBe('cmp-1')
    expect(store.messages[1].id).toBe('streaming-1')
  })
})

describe('globalAssistant store — 确认卡与历史补充', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    stubLocalStorage()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    setAppConstants(FACTORY)
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('upsertAction：终态卡不被迟到旧快照回退，且不重复弹结果提示', async () => {
    setupInkmindMock()
    const store = useGlobalAssistantStore()
    store.actions = [makeCard('a-1', 'executed')]

    store.upsertAction(makeCard('a-1', 'executing'))

    expect(store.actions[0].status).toBe('executed')
    expect(discreteMessage.success).not.toHaveBeenCalled()
    expect(discreteMessage.error).not.toHaveBeenCalled()
  })

  it('pendingActions：仅统计待确认与执行中卡片（终态卡供回看不入列）', async () => {
    setupInkmindMock()
    const store = useGlobalAssistantStore()
    store.actions = [makeCard('a-1', 'pending'), makeCard('a-2', 'executing'), makeCard('a-3', 'executed')]

    expect(store.pendingActions.map(card => card.id)).toEqual(['a-1', 'a-2'])
  })

  it('恢复持久化确认卡：待确认卡按过期交代，终态卡只读恢复', async () => {
    const storage = stubLocalStorage()
    const sessionKey = C().globalAssistant.sessionStorageKey
    const sessionId = 'sess-restore'
    storage.map.set(sessionKey, sessionId)
    storage.map.set(`${sessionKey}:actions:${sessionId}`, JSON.stringify([
      makeCard('a-pending', 'pending', '建书待确认', sessionId),
      makeCard('a-done', 'executed', '已建书', sessionId),
    ]))
    setupInkmindMock()

    const store = useGlobalAssistantStore()

    // 重启后确认卡无执行上下文：不恢复为可操作卡，只留终态卡供回看；
    // 过期交代提示走 constants 单一真源（globalAssistant.actionExpiredHint，与历史会话切换文案语义分离）
    expect(store.actions.map(card => card.id)).toEqual(['a-done'])
    const notice = store.messages.find(message => message.role === 'assistant')
    expect(notice?.content).toBe(C().globalAssistant.actionExpiredHint)
  })

  it('转录防抖落盘：消息变更 800ms 后写入按会话分槽的历史槽', async () => {
    const storage = stubLocalStorage()
    setupInkmindMock()
    const store = useGlobalAssistantStore()
    const sessionId = store.sessionId

    store.messages = [{ id: 'm1', role: 'user', content: '列表页提问', timestamp: new Date().toISOString(), streamState: 'done' } satisfies ChatMessage]
    await nextTick()

    await vi.waitFor(() => {
      const raw = storage.map.get(`${C().globalAssistant.sessionStorageKey}:history:${sessionId}`)
      expect(raw).toBeTruthy()
      // 测试读回自身触发的落盘：形状由 session-history 的 PersistedTranscript 契约固定
      const persisted = JSON.parse(raw ?? 'null') as { messages: ChatMessage[] }
      expect(persisted.messages.map(message => message.id)).toEqual(['m1'])
    }, { timeout: 3000 })
  })

  it('switchHistorySession：未知会话 id 拒绝切换并回列表态给出原因', async () => {
    setupInkmindMock()
    const store = useGlobalAssistantStore()
    store.openHistory()

    await expect(store.switchHistorySession('missing-session')).resolves.toBe(false)

    expect(store.historyError).toBe(C().globalAssistant.historyUi.switchFailed)
    expect(store.historyOpen).toBe(true)
  })
})

describe('globalAssistant store — 发送中止与代理切换补充', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    stubLocalStorage()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    setAppConstants(FACTORY)
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('本地中止且中止通道失败：定向中止仍执行，按未受理返回并撤销 user 气泡', async () => {
    const { globalAssistant } = setupInkmindMock({ abort: vi.fn().mockRejectedValue(new Error('中止通道失败')) })
    const store = useGlobalAssistantStore()
    await store.loadAgents()
    globalAssistant.chat.mockImplementation(async () => {
      await store.abortChat()
      return { kind: 'chat', taskId: 'late-1', accepted: true }
    })

    const accepted = await store.sendMessage('在途消息')

    expect(accepted).toBe(false)
    expect(globalAssistant.abort).toHaveBeenCalledWith({ taskId: 'late-1' })
    expect(store.messages).toEqual([])
    expect(store.chatState).toBe('aborted')
  })

  it('重发路径（skipUserMessage）本地中止：不撤销调用方保留的气泡', async () => {
    const { globalAssistant } = setupInkmindMock()
    const store = useGlobalAssistantStore()
    await store.loadAgents()
    const kept: ChatMessage = { id: 'kept-user', role: 'user', content: '原轮提问', timestamp: new Date().toISOString(), streamState: 'done' }
    store.messages = [kept]
    globalAssistant.chat.mockImplementation(async () => {
      await store.abortChat()
      return { taskId: 'late-2', accepted: true }
    })

    const accepted = await store.sendMessage('原轮提问', undefined, true)

    expect(accepted).toBe(false)
    expect(store.messages.map(message => message.id)).toEqual(['kept-user'])
  })

  it('switchAgent：被拒（task_running）提示等待且不本地轮换', async () => {
    setupInkmindMock({
      switchAgent: vi.fn().mockResolvedValue({ switched: false, reason: 'task_running' }),
    })
    const store = useGlobalAssistantStore()
    await store.loadAgents()
    const sessionBefore = store.sessionId

    await store.switchAgent(C().agents.novelWriterId)

    expect(discreteMessage.warning).toHaveBeenCalledWith(C().uiMessages.aiMutexBusy)
    expect(store.sessionId).toBe(sessionBefore)
    expect(store.currentAgent?.agentId).toBe(C().globalAssistant.agentId)
  })

  it('switchAgent：被拒且未携带原因时兜底错误提示，不静默', async () => {
    setupInkmindMock({
      switchAgent: vi.fn().mockResolvedValue({ switched: false }),
    })
    const store = useGlobalAssistantStore()
    await store.loadAgents()

    await store.switchAgent(C().agents.novelWriterId)

    expect(discreteMessage.error).toHaveBeenCalledWith(C().uiMessages.failureGenericPrefix)
    expect(store.currentAgent?.agentId).toBe(C().globalAssistant.agentId)
  })

  it('switchAgent：过期成功响应不覆盖更新的切换结果', async () => {
    const staleSwitch = Promise.withResolvers<{ agentId: string; switched: boolean }>()
    const { globalAssistant } = setupInkmindMock({
      listAgents: vi.fn().mockResolvedValue({ agents: [makeAgent(C().globalAssistant.agentId), makeAgent(C().agents.novelWriterId)] }),
      switchAgent: vi.fn()
        .mockReturnValueOnce(staleSwitch.promise)
        .mockResolvedValueOnce({ agentId: C().agents.novelWriterId, switched: true }),
    })
    const store = useGlobalAssistantStore()
    await store.loadAgents()

    const stale = store.switchAgent('consistency')
    await store.switchAgent(C().agents.novelWriterId)
    staleSwitch.resolve({ agentId: 'consistency', switched: true })
    await stale

    expect(globalAssistant.switchAgent).toHaveBeenCalledTimes(2)
    expect(store.currentAgent?.agentId).toBe(C().agents.novelWriterId)
  })

  it('switchAgent：过期请求失败静默（更新的切换可能已成功，不误导提示）', async () => {
    const staleSwitch = Promise.withResolvers<{ switched: boolean }>()
    setupInkmindMock({
      listAgents: vi.fn().mockResolvedValue({ agents: [makeAgent(C().globalAssistant.agentId), makeAgent(C().agents.novelWriterId)] }),
      switchAgent: vi.fn()
        .mockReturnValueOnce(staleSwitch.promise)
        .mockResolvedValueOnce({ agentId: C().agents.novelWriterId, switched: true }),
    })
    const store = useGlobalAssistantStore()
    await store.loadAgents()

    const stale = store.switchAgent('consistency')
    await store.switchAgent(C().agents.novelWriterId)
    staleSwitch.reject(new Error('切换通道失败'))
    await stale

    expect(discreteMessage.error).not.toHaveBeenCalled()
    expect(store.currentAgent?.agentId).toBe(C().agents.novelWriterId)
  })

  it('switchAgent：清单未命中目标代理时保持现代理（不悬挂空身份）', async () => {
    const { globalAssistant } = setupInkmindMock({
      switchAgent: vi.fn().mockResolvedValue({ agentId: 'consistency', switched: true }),
    })
    const store = useGlobalAssistantStore()
    await store.loadAgents()

    await store.switchAgent('consistency')

    // 切换请求只带目标代理：轮换由渲染层换会话标识完成，旧会话沉淀为历史条目
    expect(globalAssistant.switchAgent).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'consistency', sessionId: expect.any(String) }))
    expect(store.currentAgent?.agentId).toBe(C().globalAssistant.agentId)
  })

  it('startImport：授权登记 + 等价指令走标准对话入口（气泡与转录同手打路径）', async () => {
    const { globalAssistant } = setupInkmindMock()
    const store = useGlobalAssistantStore()
    store.markPanelReady()
    await store.loadAgents()

    const started = await store.startImport(['/tmp/原稿.txt'])

    expect(started).toBe(true)
    // 授权登记在前，指令随后经同一条对话入口送出（用户气泡、转录落盘、运行态都复用那条路径）
    expect(globalAssistant.startImport).toHaveBeenCalled()
    expect(globalAssistant.chat).toHaveBeenCalledOnce()
    expect(globalAssistant.startImport.mock.invocationCallOrder[0]!).toBeLessThan(globalAssistant.chat.mock.invocationCallOrder[0]!)
    expect(store.messages.some(message => message.role === 'user' && message.content.includes('/tmp/原稿.txt'))).toBe(true)
  })
})

describe('globalAssistant store — 代理清单加载失败降级', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    setAppConstants(FACTORY)
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  /** 预置历史索引：当前会话上次使用的代理是自定义 list 代理（恢复身份读索引） */
  function seedRestoredSession(storage: StorageStub, sessionId: string, agentId: string): void {
    const sessionKey = C().globalAssistant.sessionStorageKey
    storage.map.set(sessionKey, sessionId)
    storage.map.set(`${sessionKey}:history-index`, JSON.stringify([{
      sessionId, agentId, agentLabel: agentId, title: '旧会话',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', messageCount: 1,
    }]))
  }

  it('loadAgents 瞬时失败：不当作代理已删除、不销毁旧会话；下次成功加载恢复身份', async () => {
    const storage = stubLocalStorage()
    seedRestoredSession(storage, 'session-restored', 'custom-list')
    const { globalAssistant } = setupInkmindMock({ listAgents: vi.fn().mockRejectedValue(new Error('IPC 抖动')) })

    const store = useGlobalAssistantStore()
    await store.loadAgents()

    // 失败回退缺省全局代理可继续对话；旧 dsh 会话产物不得销毁、会话标识不得轮换
    expect(store.currentAgent?.agentId).toBe(C().globalAssistant.agentId)
    expect(store.agentsError).not.toBeNull()
    expect(globalAssistant.clearSession).not.toHaveBeenCalled()
    expect(store.sessionId).toBe('session-restored')

    // 下一次成功加载：待恢复身份仍保留，恢复原代理（不销毁会话）
    globalAssistant.listAgents.mockResolvedValue({
      agents: [makeAgent(C().globalAssistant.agentId), { agentId: 'custom-list', label: '自定义列表代理', directory: null, trigger: 'manual', kind: 'custom' }],
    })
    await store.loadAgents()
    expect(store.currentAgent?.agentId).toBe('custom-list')
    expect(globalAssistant.clearSession).not.toHaveBeenCalled()
  })

  it('loadAgents 成功且清单确实不含该代理：按代理已删除销毁旧会话并轮换', async () => {
    const storage = stubLocalStorage()
    seedRestoredSession(storage, 'session-gone-agent', 'gone-agent')
    const { globalAssistant } = setupInkmindMock()

    const store = useGlobalAssistantStore()
    await store.loadAgents()

    expect(globalAssistant.clearSession).toHaveBeenCalledWith({ sessionId: 'session-gone-agent' })
    expect(store.sessionId).not.toBe('session-gone-agent')
    expect(store.currentAgent?.agentId).toBe(C().globalAssistant.agentId)
  })
})
