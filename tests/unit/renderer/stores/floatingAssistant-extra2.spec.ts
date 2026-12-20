/**
 * floatingAssistant store 覆盖率补充（批次 stores-major 独立成文：仓库多工具并发，避开共享 *-cov.spec.ts）
 *
 * 覆盖既有 spec（stores/floatingAssistant.spec.ts、renderer/stores/floatingAssistant-extra.spec.ts）未触达的路径：
 * - 会话模型清单 loadSessionModels（成功/失败）、按文件键控的 setSessionModelId、effectiveModelRef 推导
 * - bindToTab 解析期间切走：迟到解析结果按世代丢弃
 * - dispatch 防线预检阻断三分支（正常阻断、窗口期本地中止、会话已轮换）与轮换后返回任务的定向中止
 * - dropConversation（主进程会话清理失败仍遗忘本地对话）与 dropConversationsUnder（前缀子树整体遗忘）
 * - beginUse（每次开始一次新的使用都是新会话：清空对话/会话键/临时模型与档位并清理旧 dsh 会话产物；
 *   有在途任务时不清空——重开浮窗只为查看进度与中止，见 floatingAssistant-quick-action.spec.ts）
 * - 任务→文件路由索引缺失时按全部会话回扫（迟到事件命中旧会话并推进转录脏计数）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setTimeout as delay } from 'node:timers/promises'
import { setActivePinia, createPinia } from 'pinia'
import { useFloatingAssistantStore } from '@/renderer/stores/floatingAssistant'
import { C } from '@/shared/app-config'

vi.mock('@/renderer/composables/discrete', () => ({
  discreteMessage: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn() },
  discreteWarnThrottled: vi.fn(),
}))

const PATH_A = '正文/第一章.txt'
const PATH_CHILD = '正文/子目录/第二章.txt'
const SESSION_PREFIX = C().paths.floatingSessionPrefix

/** clearSession 载荷取会话键（mock 参数为 unknown，in 守卫收窄后读取） */
function sessionIdOf(payload: unknown): string {
  if (payload && typeof payload === 'object' && 'sessionId' in payload && typeof payload.sessionId === 'string') {
    return payload.sessionId
  }
  throw new Error('clearSession 调用载荷缺少 sessionId')
}

/** 从 chat 调用记录取出各轮实际使用的会话键 */
function chatSessionIds(agent: { chat: { mock: { calls: unknown[][] } } }): string[] {
  return agent.chat.mock.calls.map(call => {
    const payload = call[0]
    if (payload && typeof payload === 'object' && 'sessionId' in payload && typeof payload.sessionId === 'string') {
      return payload.sessionId
    }
    throw new Error('chat 调用载荷缺少 sessionId')
  })
}

function setupInkmindMock(overrides: Record<string, unknown> = {}) {
  const agent = {
    chat: vi.fn().mockResolvedValue({ taskId: 'f-1' }),
    abort: vi.fn().mockResolvedValue({ aborted: true, taskIds: [] }),
    resolveByPath: vi.fn().mockResolvedValue({ agentId: C().agents.novelWriterId, matchedPrefix: '正文/' }),
    clearSession: vi.fn().mockImplementation(async (data: { sessionId?: string }) => ({ discarded: data.sessionId ? [data.sessionId] : [] })),
    effectiveModel: vi.fn().mockResolvedValue({ model: null }),
    ...overrides,
  }
  const settings = {
    modelList: vi.fn().mockResolvedValue({ models: [] }),
    providerList: vi.fn().mockResolvedValue([]),
  }
  vi.stubGlobal('window', {
    inkmind: { agent, settings, skills: { forAgent: vi.fn().mockResolvedValue({ skills: [] }) } },
  })
  return { agent, settings }
}

describe('floatingAssistant store — 会话模型与绑定补充', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('loadSessionModels：成功写入下拉选项并复位 loading', async () => {
    const { settings } = setupInkmindMock()
    settings.providerList.mockResolvedValue([{ id: 'p1', name: '供应商一' }])
    settings.modelList.mockResolvedValue({ models: [{ id: 'p1:m1', providerId: 'p1', label: '模型一' }] })
    const store = useFloatingAssistantStore()

    await store.loadSessionModels()

    expect(store.sessionModelOptions).toEqual([{ label: '供应商一 / 模型一', value: 'p1:m1' }])
    expect(store.sessionModelsLoading).toBe(false)
  })

  it('loadSessionModels：失败按默认模型继续（选项留空、loading 复位、不外抛）', async () => {
    const { settings } = setupInkmindMock()
    settings.modelList.mockRejectedValue(new Error('清单读取失败'))
    const store = useFloatingAssistantStore()

    await expect(store.loadSessionModels()).resolves.toBeUndefined()

    expect(store.sessionModelOptions).toEqual([])
    expect(store.sessionModelsLoading).toBe(false)
    expect(console.warn).toHaveBeenCalled()
  })

  it('setSessionModelId：按绑定文件键控覆盖，effectiveModelRef 回填完整引用', async () => {
    const { agent, settings } = setupInkmindMock()
    settings.providerList.mockResolvedValue([{ id: 'p1', name: '供应商一' }])
    settings.modelList.mockResolvedValue({ models: [{ id: 'p1:m1', providerId: 'p1', label: '模型一' }] })
    agent.effectiveModel.mockResolvedValue({ model: { providerId: 'p1', providerName: '供应商一', modelId: 'm1' } })
    const store = useFloatingAssistantStore()
    await store.bindToTab(PATH_A)
    await store.loadSessionModels()

    store.setSessionModelId('p1:m1')

    expect(store.sessionModelId).toBe('p1:m1')
    await vi.waitFor(() => expect(store.effectiveModelRef).toBe('p1:m1'))
  })

  it('setSessionModelId：未绑定文件时无副作用（无键可写）', async () => {
    const { agent } = setupInkmindMock()
    const store = useFloatingAssistantStore()

    store.setSessionModelId('p1:m1')

    expect(store.sessionModelId).toBeNull()
    expect(agent.effectiveModel).not.toHaveBeenCalled()
  })

  it('loadSessionModels：陈旧成功响应不覆盖后发结果', async () => {
    const { settings } = setupInkmindMock()
    const firstGate = Promise.withResolvers<void>()
    settings.providerList.mockResolvedValue([{ id: 'p1', name: '供应商一' }])
    settings.modelList
      .mockImplementationOnce(async () => { await firstGate.promise; return { models: [{ id: 'p1:stale', providerId: 'p1', label: '旧模型' }] } })
      .mockResolvedValueOnce({ models: [{ id: 'p1:fresh', providerId: 'p1', label: '新模型' }] })
    const store = useFloatingAssistantStore()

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
    const store = useFloatingAssistantStore()

    const stale = store.loadSessionModels()
    await store.loadSessionModels()
    firstGate.reject(new Error('旧请求超时'))
    await stale

    expect(store.sessionModelsLoading).toBe(false)
    expect(vi.mocked(console.warn).mock.calls.length).toBe(warnCallsBefore)
  })

  it('setSessionModelId：重复设置同值早退，不重复刷新预览', async () => {
    const { agent } = setupInkmindMock()
    const store = useFloatingAssistantStore()
    await store.bindToTab(PATH_A)
    store.setSessionModelId('p1:m1')
    const callsBefore = agent.effectiveModel.mock.calls.length

    store.setSessionModelId('p1:m1')

    expect(agent.effectiveModel.mock.calls.length).toBe(callsBefore)
  })

  it('effectiveModelRef：无预览（未绑定文件）时为 null', async () => {
    setupInkmindMock()
    const store = useFloatingAssistantStore()

    expect(store.effectiveModelRef).toBeNull()
  })

  it('bindToTab：解析期间切走时丢弃迟到解析结果（世代守卫）', async () => {
    const { agent } = setupInkmindMock()
    const staleGate = Promise.withResolvers<void>()
    agent.resolveByPath
      .mockImplementationOnce(async () => {
        await staleGate.promise
        return { agentId: 'consistency', matchedPrefix: '旧/' }
      })
      .mockResolvedValueOnce({ agentId: C().agents.novelWriterId, matchedPrefix: '正文/' })
    const store = useFloatingAssistantStore()

    const staleBind = store.bindToTab(PATH_A)
    await store.bindToTab(PATH_CHILD)
    staleGate.resolve()
    await staleBind

    // 迟到结果被世代守卫丢弃：绑定保持后发解析的代理，不出现「新 path + 旧 agentId」错配
    expect(store.boundPath).toBe(PATH_CHILD)
    expect(store.boundAgent?.agentId).toBe(C().agents.novelWriterId)
  })
})

describe('floatingAssistant store — 预检阻断与对话遗忘补充', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('chat IPC 失败：错误气泡携带失败原因、状态置 error 且无在途任务', async () => {
    const { agent } = setupInkmindMock()
    agent.chat.mockRejectedValue(new Error('网络断开'))
    const store = useFloatingAssistantStore()
    await store.bindToTab(PATH_A)

    const accepted = await store.send('继续写')

    expect(accepted).toBe(false)
    expect(store.chatState).toBe('error')
    const bubble = store.messages[store.messages.length - 1]
    expect(bubble).toMatchObject({ role: 'assistant', streamState: 'error' })
    expect(bubble.content).toContain('网络断开')
    expect(store.activeTaskId).toBeNull()
  })

  it('chat IPC 失败且窗口期已本地中止：撤销 user 气泡并按未受理返回', async () => {
    const { agent } = setupInkmindMock()
    agent.chat.mockImplementation(async () => {
      await store.abort()
      throw new Error('网络断开')
    })
    const store = useFloatingAssistantStore()
    await store.bindToTab(PATH_A)

    const accepted = await store.send('继续写')

    expect(accepted).toBe(false)
    expect(store.messages).toEqual([])
  })

  it('chat IPC 失败且会话已轮换：整份对话已删除，不复活气泡', async () => {
    const { agent } = setupInkmindMock()
    agent.chat.mockImplementation(async () => {
      await store.newSession()
      throw new Error('网络断开')
    })
    const store = useFloatingAssistantStore()
    await store.bindToTab(PATH_A)

    const accepted = await store.send('继续写')

    expect(accepted).toBe(false)
    expect(store.messages).toEqual([])
  })

  it('任务→文件路由索引缺失时按全部会话回扫：迟到事件仍命中旧会话并推进转录脏计数', async () => {
    const { agent } = setupInkmindMock()
    const store = useFloatingAssistantStore()
    // A：登记并收尾任务 T（索引 T→A）
    await store.bindToTab(PATH_A)
    expect(store.adoptTask('t-recover', '任务')).toBe(true)
    store.markStreamingDone('t-recover', 'stop')
    // B：同一任务 id 再次登记（索引改指 B）；轮换 B 会话清空对话时索引条目被 forgetTaskPaths 摘除
    await store.bindToTab(PATH_CHILD)
    expect(store.adoptTask('t-recover', '任务')).toBe(true)
    await store.newSession()

    const revisionBefore = store.transcriptRevision
    store.appendDelta({ taskId: 't-recover', delta: '迟到增量', cumulativeOffset: 1 })

    // 缓存索引缺失（T→B 已摘除）时回扫全部会话命中 A 的旧消息：重建索引并推进 A 的脏计数，
    // 事件不静默丢失（该回扫是索引陈旧时的唯一恢复通道）
    expect(store.transcriptRevision).toBe(revisionBefore + 1)
    expect(agent.abort).not.toHaveBeenCalled()
  })

  it('会话轮换后返回任务：定向中止已受理任务（中止通道失败仍丢弃响应）', async () => {
    const { agent } = setupInkmindMock({ abort: vi.fn().mockRejectedValue(new Error('中止通道失败')) })
    agent.chat.mockImplementation(async () => {
      await store.newSession()
      return { taskId: 'stale-task' }
    })
    const store = useFloatingAssistantStore()
    await store.bindToTab(PATH_A)

    const accepted = await store.send('hi')

    expect(accepted).toBe(false)
    expect(agent.abort).toHaveBeenCalledWith({ taskId: 'stale-task' })
    expect(store.messages).toEqual([])
  })

  it('dropConversation：主进程会话清理失败仍遗忘本地对话', async () => {
    const { agent } = setupInkmindMock({ clearSession: vi.fn().mockRejectedValue(new Error('会话清理失败')) })
    const store = useFloatingAssistantStore()
    await store.bindToTab(PATH_A)
    await store.send('第一章的问题')
    const used = chatSessionIds(agent)
    expect(store.messages.length).toBeGreaterThan(0)

    store.dropConversation(PATH_A)
    await delay(0)

    expect(store.messages).toEqual([])
    // 通知的是本文件首轮实际使用的「前缀:路径:UUID」键
    expect(sessionIdOf(agent.clearSession.mock.calls[0][0])).toBe(used[0])
    expect(used[0].startsWith(`${SESSION_PREFIX}${PATH_A}:`)).toBe(true)
  })

  it('remapConversationsUnder：文件与目录下会话/会话键/模型覆盖整体迁到新路径，不清主进程会话', async () => {
    const { agent } = setupInkmindMock()
    const store = useFloatingAssistantStore()
    await store.bindToTab(PATH_A)
    await store.send('第一章的问题')
    const usedA = chatSessionIds(agent)[0] as string
    store.setSessionModelId('p:m')
    store.setSessionThinkingLevel('high')
    // 在途任务路径也随重命名迁移（runningTaskPath 命中旧路径）
    store.remapConversationsUnder('正文', '新正文')
    store.markStreamingDone(store.activeTaskId as string, 'stop')
    const nextPath = PATH_A.replace('正文', '新正文')
    await store.bindToTab(nextPath)
    expect(agent.clearSession).not.toHaveBeenCalled()
    expect(store.boundPath).toBe(nextPath)
    expect(store.messages.length).toBeGreaterThan(0)
    expect(store.sessionModelId).toBe('p:m')
    expect(store.sessionThinkingLevel).toBe('high')
    // 新路径下继续发消息沿用原持久会话键（不重建上下文）
    await store.send('续聊')
    expect(chatSessionIds(agent).at(-1)).toBe(usedA)
  })

  it('dropConversationsUnder：前缀下全部会话（含子路径）一并遗忘', async () => {
    const { agent } = setupInkmindMock()
    const store = useFloatingAssistantStore()
    await store.bindToTab(PATH_A)
    await store.send('第一章的问题')
    const usedA = chatSessionIds(agent)
    store.markStreamingDone(store.activeTaskId as string, 'stop')
    await store.bindToTab(PATH_CHILD)
    await store.send('第二章的问题')
    const usedChild = chatSessionIds(agent)[1]

    store.dropConversationsUnder('正文')
    await delay(0)

    // 绑定文件（子路径）的对话已遗忘，且两个前缀键都通知了主进程清理持久会话
    expect(store.messages).toEqual([])
    const cleared = agent.clearSession.mock.calls.map(call => sessionIdOf(call[0]))
    expect(cleared).toEqual([usedA[0], usedChild])
    expect(usedChild.startsWith(`${SESSION_PREFIX}${PATH_CHILD}:`)).toBe(true)
  })
})

describe('floatingAssistant store — 每次开始一次新的使用都是新会话（beginUse）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('beginUse：清空全部对话/会话键/临时模型与档位，并通知主进程清理上一批会话', async () => {
    const { agent } = setupInkmindMock()
    const store = useFloatingAssistantStore()
    await store.bindToTab(PATH_A)
    await store.send('第一轮')
    const used = chatSessionIds(agent)[0]
    store.markStreamingDone(store.activeTaskId as string, 'stop')
    store.setSessionModelId('p1:m1')
    store.setSessionThinkingLevel('high')
    expect(store.messages).toHaveLength(2)

    store.beginUse()
    await delay(0)

    // 对话与会话键整体清空：不提供历史浏览与恢复
    expect(store.messages).toEqual([])
    expect(store.sessionModelId).toBeNull()
    expect(store.sessionThinkingLevel).toBeNull()
    // 上一批 dsh 会话产物经 clearSession 清理（fire-and-forget）
    const cleared = agent.clearSession.mock.calls.map(call => sessionIdOf(call[0]))
    expect(cleared).toEqual([used])
    // 再次发送重新派生全新会话键：不复用磁盘上的旧键
    await store.send('第二次打开')
    const usedAgain = chatSessionIds(agent)[1]
    expect(usedAgain).not.toBe(used)
    expect(usedAgain.startsWith(`${SESSION_PREFIX}${PATH_A}:`)).toBe(true)
  })

  it('beginUse：旧会话清理失败只留痕，不阻塞本次打开', async () => {
    const { agent } = setupInkmindMock({ clearSession: vi.fn().mockRejectedValue(new Error('主进程清理失败')) })
    const store = useFloatingAssistantStore()
    await store.bindToTab(PATH_A)
    await store.send('第一轮')
    // 任务终态后才允许开始新一轮（有在途任务时 beginUse 不清空，见 quick-action spec）
    store.markStreamingDone(store.activeTaskId as string, 'stop')

    store.beginUse()
    await delay(0)

    expect(console.warn).toHaveBeenCalledWith('[floatingAssistant] 旧会话产物清理失败（留痕）:', expect.any(Error))
    expect(store.messages).toEqual([])
    expect(agent.chat).toHaveBeenCalledTimes(1)
  })
})
