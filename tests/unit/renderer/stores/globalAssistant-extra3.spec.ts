/**
 * globalAssistant store 补充覆盖三批（镜像 src/renderer/stores/globalAssistant.ts 未触达分支）：
 * - 合成宿主 ensureStreamingMessage 的非委派前缀早退（主通道早到事件对普通 taskId 不建合成宿主，
 *   delta 沿用早到缓冲，行为与合成通道引入前一致）；
 * - 关窗只冲刷转录（导入不再有渲染层收口面：进度在对话流、导入态在列表卡片）。
 * 桩口径与 globalAssistant-extra2.spec.ts 同源（localStorage / window.inkmind 桩）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useGlobalAssistantStore } from '@/renderer/stores/globalAssistant'
import { C, setAppConstants } from '@/shared/app-config'
import type { GlobalActionCard } from '@shared/types/global-assistant'

vi.mock('@/renderer/composables/discrete', () => ({
  discreteMessage: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn() },
  discreteWarnThrottled: vi.fn(),
}))

const FACTORY = C()

function stubLocalStorage(): Map<string, string> {
  const map = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, String(value)) },
    removeItem: (key: string) => { map.delete(key) },
  })
  return map
}

function setupInkmindMock(overrides: Record<string, unknown> = {}) {
  const globalAssistant = {
    listAgents: vi.fn().mockResolvedValue({ agents: [] }),
    chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'g-1', accepted: true }),
    abort: vi.fn().mockResolvedValue({ aborted: true, taskIds: [] }),
    newSession: vi.fn().mockResolvedValue({ rotated: true }),
    clearSession: vi.fn().mockImplementation(async (data: { sessionId?: string }) => ({ discarded: data.sessionId ? [data.sessionId] : [] })),
    switchAgent: vi.fn().mockResolvedValue({ agentId: C().globalAssistant.agentId, switched: true }),
    actionList: vi.fn().mockResolvedValue({ actions: [] }),
    actionConfirm: vi.fn().mockResolvedValue({ success: true, action: null }),
    actionDiscard: vi.fn().mockResolvedValue({ discarded: true }),
    startImport: vi.fn().mockResolvedValue({ staging: null }),
    settleImport: vi.fn().mockResolvedValue({ settled: true }),
    ...overrides,
  }
  vi.stubGlobal('window', {
    inkmind: {
      globalAssistant,
      agent: { effectiveModel: vi.fn().mockResolvedValue({ model: null }) },
      settings: { modelList: vi.fn().mockResolvedValue({ models: [] }), providerList: vi.fn().mockResolvedValue([]) },
      skills: { forAgent: vi.fn().mockResolvedValue({ skills: [] }) },
      workspace: { pickExternalFiles: vi.fn().mockResolvedValue({ files: [], skipped: [] }) },
    },
  })
  return { globalAssistant }
}

describe('globalAssistant store — 合成宿主早退与关窗收口留痕', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    stubLocalStorage()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    setAppConstants(FACTORY)
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('主通道早到 delta 对非委派前缀 taskId 不建合成宿主（沿用早到缓冲）', async () => {
    setupInkmindMock()
    const store = useGlobalAssistantStore()
    const before = store.messages.length

    store.handleTextDelta({ taskId: 'plain-task-1', delta: '迟到正文', cumulativeOffset: 4 })

    // 合成宿主只服务直执行卡委派前缀：普通任务的消息由真实对话轮创建，早到 delta 进缓冲
    expect(store.messages).toHaveLength(before)
    expect(store.messages.some(message => message.taskId === 'plain-task-1')).toBe(false)
  })

  it('委派前缀早到 delta 建空正文合成宿主并续写（对照合成通道语义）', async () => {
    setupInkmindMock()
    const store = useGlobalAssistantStore()
    const taskId = `${C().globalAssistant.delegateParentTaskPrefix}import-1`

    store.handleTextDelta({ taskId, delta: '导入进度', cumulativeOffset: 4 })
    store.handleTextDelta({ taskId, delta: '继续', cumulativeOffset: 6 })

    const hosts = store.messages.filter(message => message.taskId === taskId)
    expect(hosts).toHaveLength(1)
    expect(hosts[0].content).toContain('导入进度继续')
    expect(hosts[0].streamState).toBe('streaming')
  })

  it('后台续行轮前缀早到 delta 同样建合成宿主（异步子代理结算通知上屏）', async () => {
    setupInkmindMock()
    const store = useGlobalAssistantStore()
    const taskId = `${C().paths.backgroundTurnTaskPrefix}bg-session:1`

    store.handleTextDelta({ taskId, delta: '后台续行', cumulativeOffset: 4 })
    store.handleTextDelta({ taskId, delta: '完成', cumulativeOffset: 6 })

    const hosts = store.messages.filter(message => message.taskId === taskId)
    expect(hosts).toHaveLength(1)
    expect(hosts[0].content).toContain('后台续行完成')
    expect(hosts[0].streamState).toBe('streaming')
  })

  it('导入不再有独立收口面：关窗只冲刷转录（导入由对话轮与启动自愈收口）', async () => {
    setupInkmindMock()
    const store = useGlobalAssistantStore()

    // 关闭钩子只落转录尾巴；导入态由模型收口调用或启动自愈处理，渲染层不再持有任何收口入口
    expect(() => store.flushPersistTranscript()).not.toThrow()
    expect('settleActiveImportTurn' in store).toBe(false)
  })
})

describe('globalAssistant store — 恢复的代理已不可用时的会话隔离', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    stubLocalStorage()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    setAppConstants(FACTORY)
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  /** 播种一条指向已删除代理的恢复台账：重挂载时按 agentId 恢复身份失败 */
  function seedRestoredEntryFor(agentId: string, sessionId: string): void {
    const base = C().globalAssistant.sessionStorageKey
    const now = new Date().toISOString()
    // 历史索引条目提供恢复身份所需的 agentId
    localStorage.setItem(`${base}:history-index`, JSON.stringify([{
      sessionId, agentId, agentLabel: '已删除代理', title: '旧会话',
      createdAt: now, updatedAt: now, messageCount: 1,
    }]))
    // 转录槽：证明「旧会话确有可见历史」，隔离后须一并清空
    localStorage.setItem(`${base}:history:${sessionId}`, JSON.stringify({
      version: 1,
      messages: [{ id: 'old-1', role: 'user', content: '旧会话消息', timestamp: now, streamState: 'done' }],
    }))
    // 会话键槽：重挂载延续到该会话
    localStorage.setItem(base, sessionId)
  }

  it('恢复身份指向已删除代理：销毁旧会话产物、轮换会话键并清空现场', async () => {
    const { globalAssistant } = setupInkmindMock()
    globalAssistant.listAgents = vi.fn().mockResolvedValue({
      agents: [{ agentId: C().globalAssistant.agentId, label: '全局助手', directory: null, trigger: 'manual', kind: 'builtin' }],
    })
    seedRestoredEntryFor('deleted-agent', 'session-orphan')
    const store = useGlobalAssistantStore()

    await store.loadAgents()

    // 旧 dsh 会话绝不能换代理 resume：产物必须销毁
    expect(globalAssistant.clearSession).toHaveBeenCalledWith({ sessionId: 'session-orphan' })
    // 会话键已轮换、消息与用量现场清空
    expect(store.sessionId).not.toBe('session-orphan')
    expect(store.messages).toEqual([])
    expect(store.contextUsage).toBeNull()
    // 回落到缺省全局代理
    expect(store.currentAgent?.agentId).toBe(C().globalAssistant.agentId)
  })

  it('旧会话产物销毁失败：留痕后仍完成隔离（不得留在会被 resume 的旧键上）', async () => {
    const { globalAssistant } = setupInkmindMock()
    globalAssistant.listAgents = vi.fn().mockResolvedValue({
      agents: [{ agentId: C().globalAssistant.agentId, label: '全局助手', directory: null, trigger: 'manual', kind: 'builtin' }],
    })
    globalAssistant.clearSession = vi.fn().mockRejectedValue(new Error('销毁通道断开'))
    seedRestoredEntryFor('deleted-agent-2', 'session-orphan-2')
    const store = useGlobalAssistantStore()

    await store.loadAgents()

    // 销毁失败仅留痕：会话键照常轮换（旧键不得再被 resume）
    expect(console.warn).toHaveBeenCalled()
    expect(store.sessionId).not.toBe('session-orphan-2')
    expect(store.messages).toEqual([])
    expect(store.currentAgent?.agentId).toBe(C().globalAssistant.agentId)
  })
})

describe('globalAssistant store — 确认卡台账形态守卫与降级留痕', () => {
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

  it('确认卡列表含非对象条目：按非法条目与异会话条目过滤，合法条目照常装载', async () => {
    const map = stubLocalStorage()
    map.set(C().globalAssistant.sessionStorageKey, 'sess-1')
    const { globalAssistant } = setupInkmindMock()
    globalAssistant.actionList = vi.fn().mockResolvedValue({
      actions: [
        null,
        ['not-an-object'],
        'plain-string',
        { id: 'a-1', sessionId: 'sess-1', kind: 'import', label: '导入确认', status: 'pending' },
        { id: 'a-other', sessionId: 'sess-2', kind: 'import', label: '别的会话', status: 'pending' },
        { id: 'a-2', sessionId: 'sess-1', kind: 'import', label: '状态越界', status: 'unknown-status' },
      ],
    })
    const store = useGlobalAssistantStore()

    await store.loadActions()

    expect(store.actions.map(card => card.id)).toEqual(['a-1'])
    expect(globalAssistant.actionList).toHaveBeenCalledWith({ sessionId: 'sess-1' })
    expect(store.actionsError).toBeNull()
  })

  it('确认卡持久化失败（存储不可用）：写文件日志留痕，不抛错；日志桥自身拒绝不产生未处理 rejection', async () => {
    const logWrite = vi.fn().mockRejectedValue(new Error('日志落盘失败'))
    const { globalAssistant } = setupInkmindMock()
    vi.stubGlobal('window', {
      inkmind: {
        globalAssistant,
        agent: { effectiveModel: vi.fn().mockResolvedValue({ model: null }) },
        skills: { forAgent: vi.fn().mockResolvedValue({ skills: [] }) },
        workspace: { pickExternalFiles: vi.fn().mockResolvedValue({ files: [], skipped: [] }) },
        log: { write: logWrite },
      },
    })
    const store = useGlobalAssistantStore()
    await store.loadActions()
    // 存储不可用：确认卡落盘抛错由 persistActions 兜底（显式状态迁移 upsertAction 触发）
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => { throw new Error('存储配额已满') },
      removeItem: () => { throw new Error('存储配额已满') },
    })
    store.upsertAction({ id: 'a-1', sessionId: store.sessionId, kind: 'import', label: '导入确认', status: 'pending' } as never)

    expect(logWrite).toHaveBeenCalledWith('warn', '全局助手确认卡持久化失败', 'global-assistant-store')
    await Promise.resolve()
  })

  it('loadActions：主进程实时卡覆盖同 id 持久化卡，重启后保留本会话终态卡并丢弃过期待确认卡', async () => {
    const map = stubLocalStorage()
    const sessionKey = C().globalAssistant.sessionStorageKey
    map.set(sessionKey, 'sess-merge')
    const persisted = [
      { id: 'a-old', sessionId: 'sess-merge', kind: 'createNovel', label: '旧终态', status: 'executed', params: {}, preview: [], createdAt: 'x' },
      { id: 'a-live', sessionId: 'sess-merge', kind: 'createNovel', label: '旧快照', status: 'executed', params: {}, preview: ['旧'], createdAt: 'x' },
      { id: 'a-pending', sessionId: 'sess-merge', kind: 'createNovel', label: '过期待确认', status: 'pending', params: {}, preview: [], createdAt: 'x' },
    ]
    map.set(`${sessionKey}:actions:sess-merge`, JSON.stringify(persisted))
    const { globalAssistant } = setupInkmindMock()
    globalAssistant.actionList.mockResolvedValue({
      actions: [{ id: 'a-live', sessionId: 'sess-merge', kind: 'createNovel', label: '实时', status: 'executed', params: {}, preview: ['实时'], createdAt: 'x' }],
    })
    const store = useGlobalAssistantStore()
    await store.loadActions()
    expect(store.actions.map(card => card.id)).toEqual(['a-live', 'a-old'])
    expect(store.actions[0].preview).toEqual(['实时'])
    const saved = JSON.parse(map.get(`${sessionKey}:actions:sess-merge`) ?? '[]') as GlobalActionCard[]
    expect(saved.map(card => card.id)).toEqual(['a-live', 'a-old'])
  })

  it('loadActions：本会话持久化槽 JSON 损坏时按无终态卡兜底，不阻断主进程清单装载', async () => {
    const map = stubLocalStorage()
    const sessionKey = C().globalAssistant.sessionStorageKey
    map.set(sessionKey, 'sess-corrupt')
    map.set(`${sessionKey}:actions:sess-corrupt`, '{not-json')
    const { globalAssistant } = setupInkmindMock()
    globalAssistant.actionList.mockResolvedValue({
      actions: [{ id: 'a-live', sessionId: 'sess-corrupt', kind: 'createNovel', label: '实时', status: 'pending', params: { name: '书', drafts: [] }, preview: [], createdAt: 'x' }],
    })
    const store = useGlobalAssistantStore()
    await store.loadActions()
    expect(store.actions.map(card => card.id)).toEqual(['a-live'])
    expect(store.actionsError).toBeNull()
  })

  it('会话无历史可清：clearHistoryAll 空转，不发起销毁 IPC', async () => {
    const { globalAssistant } = setupInkmindMock()
    const store = useGlobalAssistantStore()
    await store.loadAgents()

    store.clearHistoryAll()

    // 无历史条目 → 无对象可销毁：不发起 IPC
    expect(globalAssistant.clearSession).not.toHaveBeenCalled()
    expect(store.historyEntries).toEqual([])
  })
})
