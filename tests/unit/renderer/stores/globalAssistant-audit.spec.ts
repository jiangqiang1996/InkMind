/**
 * globalAssistant store 审计缺陷回归（确定性单测）：
 * - 跨代理接力块经 clonePlain 脱离响应式代理再跨 IPC；
 * - 本地中止迟到响应时接力块放回待用位；
 * - retryMessage 沿用 retryContext.agentId（不被当前代理顶替）；
 * - switchHistorySession 遵守轮换在途闸门；
 * - 水合恢复的过期确认卡交代气泡退出水合后补记脏并落盘。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { isProxy } from 'vue'
import { setActivePinia, createPinia } from 'pinia'
import { useGlobalAssistantStore } from '@/renderer/stores/globalAssistant'
import { discreteMessage, discreteWarnThrottled } from '@/renderer/composables/discrete'
import { C } from '@/shared/app-config'

vi.mock('@/renderer/composables/discrete', () => ({
  discreteMessage: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn() },
  discreteWarnThrottled: vi.fn(),
}))

const GLOBAL_AGENT = C().globalAssistant.agentId
const BASE = C().globalAssistant.sessionStorageKey

function setupEnv(seed: Record<string, string> = {}) {
  const storage = new Map<string, string>(Object.entries(seed))
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, String(value)) },
    removeItem: (key: string) => { storage.delete(key) },
  })
  const globalAssistant = {
    chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 't-1', accepted: true }),
    switchAgent: vi.fn().mockResolvedValue({ agentId: 'novel-writer', switched: true }),
    listAgents: vi.fn().mockResolvedValue({
      agents: [
        { agentId: GLOBAL_AGENT, label: '全局助手', directory: null, trigger: 'manual', kind: 'builtin' },
        { agentId: 'novel-writer', label: '正文创作代理', directory: null, trigger: 'manual', kind: 'builtin' },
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
  return { globalAssistant, storage }
}

let activeStore: ReturnType<typeof useGlobalAssistantStore> | null = null

describe('globalAssistant store — 审计缺陷回归', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    activeStore?.flushPersistTranscript()
    activeStore = null
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  function createStore(): ReturnType<typeof useGlobalAssistantStore> {
    const store = useGlobalAssistantStore()
    activeStore = store
    return store
  }

  it('sendMessage：跨代理接力块经 clonePlain 脱离响应式代理跨 IPC', async () => {
    const { globalAssistant } = setupEnv()
    const store = createStore()
    await store.loadAgents()
    store.messages.push({ id: 'u-old', role: 'user', content: '旧消息', timestamp: '2026-01-01T00:00:00.000Z', streamState: 'done' })
    await store.switchAgent('novel-writer')

    expect(await store.sendMessage('下一轮')).toBe(true)
    const request = globalAssistant.chat.mock.calls[0]?.[0] as { handoff?: { fromAgentId: string; text: string } }
    expect(request.handoff).toEqual({ fromAgentId: GLOBAL_AGENT, text: expect.stringContaining('旧消息') })
    expect(isProxy(request.handoff)).toBe(false)
    // 真实 IPC 走结构化克隆：Proxy 会直接抛 DataCloneError
    expect(() => structuredClone(request.handoff)).not.toThrow()
  })

  it('sendMessage：本地中止后迟到响应作废时接力块放回待用位', async () => {
    const { globalAssistant } = setupEnv()
    const store = createStore()
    await store.loadAgents()
    store.messages.push({ id: 'u-old', role: 'user', content: '旧消息', timestamp: '2026-01-01T00:00:00.000Z', streamState: 'done' })
    await store.switchAgent('novel-writer')

    const gate = Promise.withResolvers<{ kind: 'chat'; taskId: string; accepted: true }>()
    globalAssistant.chat
      .mockReturnValueOnce(gate.promise)
      .mockResolvedValueOnce({ kind: 'chat', taskId: 't-2', accepted: true })

    const first = store.sendMessage('会中止')
    expect(store.chatState).toBe('sending')
    await store.abortChat()
    gate.resolve({ kind: 'chat', taskId: 'late-task', accepted: true })
    expect(await first).toBe(false)
    expect(globalAssistant.abort).toHaveBeenCalledWith({ taskId: 'late-task' })

    expect(await store.sendMessage('再次发送')).toBe(true)
    const second = globalAssistant.chat.mock.calls[1]?.[0] as { handoff?: { fromAgentId: string; text: string } }
    expect(second.handoff).toEqual({ fromAgentId: GLOBAL_AGENT, text: expect.stringContaining('旧消息') })
  })

  it('retryMessage：沿用原轮固化的 retryContext.agentId，不被当前代理顶替', async () => {
    const { globalAssistant } = setupEnv()
    const store = createStore()
    await store.loadAgents()
    store.messages.push({
      id: 'err-1',
      role: 'assistant',
      content: '失败',
      timestamp: '2026-01-01T00:00:00.000Z',
      streamState: 'error',
      retryContext: { text: '原文', agentId: 'novel-writer', sessionId: store.sessionId, fileScope: [] },
    })
    globalAssistant.chat.mockResolvedValueOnce({ kind: 'chat', taskId: 't-r', accepted: true })

    expect(await store.retryMessage(store.messages[0])).toBe(true)
    expect(globalAssistant.chat).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'novel-writer', text: '原文' }))
    expect(store.messages[0]?.retryContext?.agentId).toBe('novel-writer')
  })

  it('switchHistorySession：轮换在途时拒绝切换并提示互斥', async () => {
    const { globalAssistant } = setupEnv()
    const store = createStore()
    await store.loadAgents()
    const gate = Promise.withResolvers<{ rotated: boolean }>()
    globalAssistant.newSession.mockReturnValueOnce(gate.promise)

    const rotating = store.newSession()
    expect(await store.switchHistorySession('some-session')).toBe(false)
    expect(discreteWarnThrottled).toHaveBeenCalledWith('chat-rotating', C().uiMessages.aiMutexBusy)

    gate.resolve({ rotated: true })
    await rotating
  })

  it('startImport：动作/轮换在途时拒绝登记来源授权并给出可见警告', async () => {
    const { globalAssistant } = setupEnv()
    const store = createStore()
    store.markPanelReady()
    await store.loadAgents()
    store.actionInFlight = true

    expect(await store.startImport(['C:\\稿\\散章.txt'])).toBe(false)
    expect(globalAssistant.startImport).not.toHaveBeenCalled()
    expect(discreteMessage.warning).toHaveBeenCalledWith(C().novelImport.importDialog.notStarted)
  })

  it('startImport：授权登记后对话轮受理失败仍给可见警告并返回 false', async () => {
    const { globalAssistant } = setupEnv()
    const store = createStore()
    store.markPanelReady()
    await store.loadAgents()
    // 授权 IPC 往返期间动作进入互斥窗口 → sendMessage 守卫拒绝
    globalAssistant.startImport.mockImplementation(async () => { store.actionInFlight = true })

    expect(await store.startImport(['C:\\稿\\散章.txt'])).toBe(false)
    expect(globalAssistant.startImport).toHaveBeenCalledTimes(1)
    expect(globalAssistant.chat).not.toHaveBeenCalled()
    expect(discreteMessage.warning).toHaveBeenCalledWith(C().novelImport.importDialog.notStarted)
  })

  it('switchHistorySession：清空旧视图不删除目标历史会话的持久化确认卡槽', async () => {
    const { storage } = setupEnv()
    const store = createStore()
    await store.loadAgents()
    store.messages.push({ id: 'm-old', role: 'user', content: '旧会话', timestamp: '2026-01-01T00:00:00.000Z', streamState: 'done' })
    const oldSessionId = store.sessionId
    await store.newSession()
    const card = {
      id: 'card-history',
      sessionId: oldSessionId,
      kind: 'createNovel' as const,
      label: '建书',
      status: 'executed' as const,
      params: { name: '历史书', drafts: [] },
      preview: [],
      createdAt: '2026-01-01T00:00:00.000Z',
    }
    storage.set(`${BASE}:actions:${oldSessionId}`, JSON.stringify([card]))
    store.upsertAction({
      id: 'card-current',
      sessionId: store.sessionId,
      kind: 'createNovel',
      label: '建书',
      status: 'pending',
      params: { name: '当前', drafts: [] },
      preview: [],
      createdAt: '2026-01-01T00:00:00.000Z',
    })
    store.openHistory()
    await expect(store.switchHistorySession(oldSessionId)).resolves.toBe(true)
    expect(store.actions.map(item => item.id)).toContain('card-history')
    expect(storage.get(`${BASE}:actions:${oldSessionId}`)).toContain('card-history')
  })

  it('restorePersistedState：过期确认卡交代气泡退出水合后标脏并落盘', async () => {
    const sessionId = 'sess-hint'
    const pendingCard = {
      id: 'a-1',
      sessionId,
      kind: 'createNovel',
      label: '建书',
      status: 'pending',
      params: { name: '书', drafts: [] },
      preview: [],
      createdAt: '2026-01-01T00:00:00.000Z',
    }
    const { storage } = setupEnv({
      [BASE]: sessionId,
      [`${BASE}:actions:${sessionId}`]: JSON.stringify([pendingCard]),
    })
    const store = createStore()
    const hint = C().globalAssistant.actionExpiredHint
    expect(store.messages.some(message => message.content === hint)).toBe(true)
    expect(store.actions).toEqual([])

    store.flushPersistTranscript()
    expect([...storage.values()].some(value => value.includes(hint))).toBe(true)
  })
})
