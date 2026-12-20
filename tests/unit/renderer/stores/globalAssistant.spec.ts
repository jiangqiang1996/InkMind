/**
 * 16-global-assistant store 单元测试：列表页对话窗的发送/流式/确认卡契约。
 * - loadAgents：代理清单以 main 作用域裁决（GLOBAL_LIST_AGENTS）为唯一数据源并缺省选中全局代理
 * - sendMessage：用户气泡入列 → GLOBAL_CHAT → 助手流式气泡；流中再发被守卫拒绝
 * - 流式编排：handleTextDelta 逐字入助手消息，handleDone 定格 done 并清空活动任务
 * - 会话轮换：newSession 期间在途响应按陈旧丢弃（不复活已清空的会话）
 * - 中止：activeTaskId 在位时定向中止并落 aborted
 * - 确认卡：upsert 增量插入/更新，confirm 仅携 actionId 提交并落地结果
 * - 上下文用量：非活动任务的事件被忽略
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useGlobalAssistantStore } from '../../../../src/renderer/stores/globalAssistant'
import { discreteMessage } from '../../../../src/renderer/composables/discrete'
import { C } from '../../../../src/shared/app-config'

vi.mock('../../../../src/renderer/composables/discrete', () => ({
  discreteMessage: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn() },
  discreteWarnThrottled: vi.fn(),
}))

function setupInkmindMock(overrides: Record<string, unknown> = {}) {
  const defaults = {
    chat: vi.fn(),
    switchAgent: vi.fn().mockResolvedValue({}),
    newSession: vi.fn().mockResolvedValue({ rotated: true }),
    abort: vi.fn().mockResolvedValue({}),
    updatePending: vi.fn().mockResolvedValue({ ok: true }),
    clearSession: vi.fn().mockImplementation(async (data: { sessionId?: string }) => ({ discarded: data.sessionId ? [data.sessionId] : [] })),
    actionList: vi.fn().mockResolvedValue({ actions: [] }),
    actionConfirm: vi.fn(),
    actionDiscard: vi.fn().mockResolvedValue({ discarded: true }),
  }
  const globalAssistant = { ...defaults, ...overrides }
  vi.stubGlobal('window', {
    inkmind: {
      globalAssistant,
      skills: { forAgent: vi.fn().mockResolvedValue({ skills: [] }) },
      workspace: { pickExternalFiles: vi.fn().mockResolvedValue({ files: [], skipped: [] }) },
    },
  })
  return globalAssistant
}

describe('16-global-assistant store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('loadAgents：代理清单取 main 作用域裁决结果并缺省选中全局代理', async () => {
    setupInkmindMock({
      listAgents: vi.fn().mockResolvedValue({
        agents: [
          { agentId: 'global', label: '全局助手', directory: null, trigger: 'manual' },
          { agentId: 'brainstorm', label: '灵感脑暴代理', directory: null, trigger: 'manual' },
        ],
      }),
    })
    const store = useGlobalAssistantStore()
    await store.loadAgents()
    expect(store.agents.map(agent => agent.agentId)).toEqual(['global', 'brainstorm'])
    expect(store.currentAgent?.agentId).toBe(C().globalAssistant.agentId)
  })

  it('sendMessage：用户气泡入列并创建流式助手气泡', async () => {
    const api = setupInkmindMock({ chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 't1' }) })
    const store = useGlobalAssistantStore()
    await store.loadAgents()
    const accepted = await store.sendMessage('帮我导入一本书')
    expect(accepted).toBe(true)
    expect(api.chat).toHaveBeenCalledWith(expect.objectContaining({
      agentId: C().globalAssistant.agentId,
      text: '帮我导入一本书',
    }))
    expect(store.messages).toHaveLength(2)
    expect(store.messages[0].role).toBe('user')
    expect(store.messages[1].streamState).toBe('streaming')
    expect(store.messages[1].taskId).toBe('t1')
    expect(store.activeTaskId).toBe('t1')
  })

  it('流式编排：delta 逐字入助手消息，done 定格并释放活动任务', async () => {
    setupInkmindMock({ chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 't1' }) })
    const store = useGlobalAssistantStore()
    await store.loadAgents()
    await store.sendMessage('你好')
    store.handleTextDelta({ taskId: 't1', delta: '导入', cumulativeOffset: 2 })
    store.handleTextDelta({ taskId: 't1', delta: '完成', cumulativeOffset: 4 })
    expect(store.messages[1].content).toBe('导入完成')
    store.handleDone({ taskId: 't1', finishReason: 'stop' })
    expect(store.messages[1].streamState).toBe('done')
    expect(store.chatState).toBe('done')
    expect(store.activeTaskId).toBeNull()
  })

  it('流中再发默认插话（主进程 pending），本地状态归宿主轮不动', async () => {
    const api = setupInkmindMock({ chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 't1' }) })
    const store = useGlobalAssistantStore()
    await store.loadAgents()
    await store.sendMessage('第一条')
    expect(store.chatState).toBe('streaming')
    // 第二次发送走待送达分支：主进程回 pending=steer，宿主轮状态保持流式、互斥不被释放
    api.chat.mockResolvedValue({ kind: 'chat', taskId: 'pending-1', accepted: true, pending: 'steer' })
    const second = await store.sendMessage('第二条')
    expect(second).toBe(true)
    expect(api.chat).toHaveBeenCalledTimes(2)
    expect(store.chatState).toBe('streaming')
    expect(store.activeTaskId).toBe('t1')
    // 插话消息留在消息流内标「待插入」，送达推送到达才清除
    const pending = store.messages.at(-1)!
    expect(pending).toMatchObject({ role: 'user', content: '第二条', pending: { id: 'pending-1', delivery: 'steer' } })
    store.handlePendingDelivered({ pendingId: 'pending-1', asTurn: false, text: '第二条', sessionId: store.sessionId })
    expect(store.messages.at(-1)!.pending).toBeUndefined()
    expect(store.chatState).toBe('streaming')
  })

  it('插话送达按生效点穿插：完成段定格、气泡落到段间、续段承接后续输出', async () => {
    const api = setupInkmindMock({ chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 't1' }) })
    const store = useGlobalAssistantStore()
    await store.loadAgents()
    await store.sendMessage('第一条')
    // 宿主轮先产出可见内容，插话在此之后送达
    store.handleReasoning({ taskId: 't1', delta: '先想一想' })
    store.handleTextDelta({ taskId: 't1', delta: '先答一半', cumulativeOffset: 4 })
    api.chat.mockResolvedValue({ kind: 'chat', taskId: 'pending-3', accepted: true, pending: 'steer' })
    await store.sendMessage('插话')
    const steerBubble = store.messages.at(-1)!

    store.handlePendingDelivered({ pendingId: 'pending-3', asTurn: false, text: '插话', sessionId: store.sessionId })

    // 完成段 → 插话气泡 → 在制续段（同 taskId 多条助手消息）
    expect(store.messages.map(item => `${item.role}:${item.streamState}`)).toEqual(['user:done', 'assistant:done', 'user:done', 'assistant:streaming'])
    expect(store.messages[1].content).toBe('先答一半')
    expect(store.messages[2]).toBe(steerBubble)
    expect(store.messages[2].pending).toBeUndefined()
    expect(store.messages[3].taskId).toBe('t1')
    // 后续流式事件只归在制续段
    store.handleTextDelta({ taskId: 't1', delta: '再答后半', cumulativeOffset: 8 })
    expect(store.messages[3].content).toBe('再答后半')
    expect(store.messages[1].content).toBe('先答一半')
    // 任务收口只定格续段，完成段与插话气泡保持完成态
    store.handleDone({ taskId: 't1', finishReason: 'stop' })
    expect(store.messages.map(item => item.streamState)).toEqual(['done', 'done', 'done', 'done'])
  })

  it('handleDone：插话分段后续段零产出——删除空续段，不误报未收到回复', async () => {
    const api = setupInkmindMock({ chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 't1' }) })
    const store = useGlobalAssistantStore()
    await store.loadAgents()
    await store.sendMessage('第一条')
    store.handleTextDelta({ taskId: 't1', delta: '宿主轮已有回复', cumulativeOffset: 7 })
    api.chat.mockResolvedValue({ kind: 'chat', taskId: 'pending-4', accepted: true, pending: 'steer' })
    await store.sendMessage('插话')
    store.handlePendingDelivered({ pendingId: 'pending-4', asTurn: false, text: '插话', sessionId: store.sessionId })
    expect(store.messages).toHaveLength(4)

    // 模型对插话只字未回即收尾：空续段删除，本轮不出现失败提示
    store.handleDone({ taskId: 't1', finishReason: 'stop' })
    expect(store.messages).toHaveLength(3)
    expect(store.messages.some(item => item.streamState === 'error')).toBe(false)
  })

  it('显式排队发送入排队区；送达推送物化正式轮', async () => {
    const api = setupInkmindMock({ chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 't1' }) })
    const store = useGlobalAssistantStore()
    await store.loadAgents()
    await store.sendMessage('第一条')
    api.chat.mockResolvedValue({ kind: 'chat', taskId: 'pending-2', accepted: true, pending: 'queue' })
    await store.sendMessage('第二条', undefined, false, 'queue')
    // 排队消息不进消息流，只进排队区
    expect(store.messages).toHaveLength(2)
    expect(store.pendingQueue).toHaveLength(1)
    store.handlePendingDelivered({ pendingId: 'pending-2', asTurn: true, taskId: 'task-2', text: '第二条', sessionId: store.sessionId })
    expect(store.pendingQueue).toHaveLength(0)
    expect(store.activeTaskId).toBe('task-2')
    expect(store.messages.at(-1)).toMatchObject({ role: 'assistant', taskId: 'task-2', streamState: 'streaming' })
    store.handleTextDelta({ taskId: 'task-2', delta: '补充答复', cumulativeOffset: 4 })
    store.handleDone({ taskId: 'task-2', finishReason: 'stop' })
    expect(store.messages.at(-1)!.streamState).toBe('done')
  })

  it('newSession 期间在途响应按陈旧丢弃', async () => {
    const { promise: chatPromise, resolve: resolveChat } = Promise.withResolvers<unknown>()
    const chat = vi.fn().mockReturnValue(chatPromise)
    const api = setupInkmindMock({ chat })
    const store = useGlobalAssistantStore()
    await store.loadAgents()
    const inFlight = store.sendMessage('在途消息')
    resolveChat({ kind: 'chat', taskId: 't1', accepted: true })
    await inFlight
    // 会话轮换清空消息并换会话标识：在途响应（旧 sessionId）不得重建助手气泡
    await store.newSession()
    expect(store.messages).toHaveLength(0)
    expect(api.abort).toHaveBeenCalled()
  })

  it('abortChat：定向中止并落 aborted 终态', async () => {
    const api = setupInkmindMock({ chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 't1' }) })
    const store = useGlobalAssistantStore()
    await store.loadAgents()
    await store.sendMessage('中止我')
    await store.abortChat()
    expect(api.abort).toHaveBeenCalledWith({ taskId: 't1' })
    expect(store.chatState).toBe('aborted')
    // aborted 为中性终态：消息 done + aborted 标记（与 chat store 同口径）
    expect(store.messages[1].streamState).toBe('done')
    expect(store.messages[1].aborted).toBe(true)
  })

  it('IPC 失败落 error 气泡并保留原因', async () => {
    setupInkmindMock({ chat: vi.fn().mockRejectedValue(new Error('无可用代理')) })
    const store = useGlobalAssistantStore()
    await store.loadAgents()
    await store.sendMessage('失败路径')
    expect(store.chatState).toBe('error')
    const last = store.messages[store.messages.length - 1]
    expect(last.streamState).toBe('error')
    expect(last.failureReason).toContain('无可用代理')
  })

  it('确认卡：upsert 增量插入更新，confirm 单参提交', async () => {
    const api = setupInkmindMock()
    const store = useGlobalAssistantStore()
    api.actionConfirm.mockResolvedValue({
      success: true,
      action: { id: 'a1', sessionId: store.sessionId, kind: 'createNovel', label: '创建小说', status: 'executed', params: {}, preview: [], createdAt: 'x', result: { ok: true, message: '创建完成' } },
    })
    store.upsertAction({ id: 'a1', sessionId: store.sessionId, kind: 'createNovel', label: '创建小说', status: 'pending', params: { name: '书', drafts: [] }, preview: [], createdAt: 'x' })
    expect(store.pendingActions).toHaveLength(1)
    // 同 id 更新不新增
    store.upsertAction({ id: 'a1', sessionId: store.sessionId, kind: 'createNovel', label: '创建小说', status: 'pending', params: { name: '书', drafts: [] }, preview: ['更新预览'], createdAt: 'x' })
    expect(store.actions).toHaveLength(1)

    await store.confirmAction('a1')
    expect(api.actionConfirm).toHaveBeenCalledWith({ actionId: 'a1', sessionId: store.sessionId })
    expect(store.actions[0].status).toBe('executed')
    expect(store.pendingActions).toHaveLength(0)
    expect(discreteMessage.success).toHaveBeenCalled()
  })

  it('上下文用量：非活动任务的事件被忽略', async () => {
    setupInkmindMock({ chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 't1' }) })
    const store = useGlobalAssistantStore()
    await store.loadAgents()
    await store.sendMessage('用量')
    store.handleContextUsage({ taskId: 'other', contextWindow: 1000, inputTokens: 10 })
    expect(store.contextUsage).toBeNull()
    store.handleContextUsage({ taskId: 't1', contextWindow: 1000, inputTokens: 10 })
    expect(store.contextUsage?.taskId).toBe('t1')
  })
})
