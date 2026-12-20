/**
 * globalAssistant store 覆盖率补齐测试（-cov，对齐磁盘最新源码）
 *
 * 只补既有 spec（renderer/stores/globalAssistant.spec.ts）未触达的路径：
 * - 会话标识持久化：localStorage 命中/读取抛错/写入抛错（初始化与轮换两处）
 * - loadAgents：默认代理不在清单回落首个、清单为空置 null、重复加载保持选中
 * - sendMessage：无代理/空白文本守卫、斜杠手势透传、retryContextOverride 文件范围与会话键、
 *   skipUserMessage、失败/流式消息携带 retryContext、迟到响应（轮换/中止世代）双路径
 * - retryMessage：不在列表/非 assistant/会话轮换/缺失上下文四守卫 + 成功重试 + 守卫拒绝原位恢复
 * - abortChat：空闲空操作、sending 期成功与 IPC 失败、定向中止失败（消息在/不在）
 * - newSession：clearSession 失败留痕、task_running 早退不轮换、后端失败仍本地新建、无代理 agentId undefined
 * - switchAgent：同代理早退、后端失败报错留痕且不本地切换（会话/技能保持）、流式中先中止、清单命中更新 currentAgent
 * - addExternalFiles：去重/标签派生（含分隔符兜底）/五类 skipped 提示/选择器失败
 * - removeFileScope / confirmAction（单参提交、忙碌守卫、终态迁移文案含兜底、终态不回退、IPC 失败重载）/
 *   discardAction（忙碌守卫、成功移除、失败保留）/ setPanelOpen
 * - 事件处理器：reasoning/tool/subSession/error/done(aborted,truncated)
 * - 消息操作（回退 / 编辑 / 重新生成 / 分支 / 文件影响面板）：统一入口 requestUserAction 的
 *   拒绝面与忙判定、planDiscardedFiles 逆序执行序与聚合、面板挂起/确认/取消与回滚执行器注入、
 *   会话切换清空面板、prefill 通道单次消费语义（seq 递增）、首条消息全部动作可用
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { nextTick } from 'vue'
import { setActivePinia, createPinia } from 'pinia'
import { useGlobalAssistantStore } from '@/renderer/stores/globalAssistant'
import { discreteMessage, discreteWarnThrottled } from '@/renderer/composables/discrete'
import { C, setAppConstants } from '@/shared/app-config'
import type { AgentId } from '@/shared/types/agent'
import type { GlobalActionCard } from '@shared/types/global-assistant'
import type { ChatMessage } from '@shared/types'

vi.mock('@/renderer/composables/discrete', () => ({
  discreteMessage: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn() },
  discreteWarnThrottled: vi.fn(),
}))

/** 出厂常量引用：定制白名单用例改完后必须还原（afterEach） */
const FACTORY = C()

function setupInkmindMock(overrides: Record<string, unknown> = {}) {
  const globalAssistant = {
    chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'g-1', accepted: true }),
    switchAgent: vi.fn().mockResolvedValue({ agentId: 'novel-writer', switched: true }),
    newSession: vi.fn().mockResolvedValue({ rotated: true }),
    forkSession: vi.fn().mockResolvedValue({ success: true, boundary: 0 }),
    abort: vi.fn().mockResolvedValue({ aborted: true, taskIds: [] }),
    updatePending: vi.fn().mockResolvedValue({ ok: true }),
    clearSession: vi.fn().mockImplementation(async (data: { sessionId?: string }) => ({ discarded: data.sessionId ? [data.sessionId] : [] })),
    actionList: vi.fn().mockResolvedValue({ actions: [] }),
    actionConfirm: vi.fn().mockResolvedValue({ success: true, action: null }),
    actionDiscard: vi.fn().mockResolvedValue({ discarded: true }),
    ...overrides,
  }
  const skills = { forAgent: vi.fn().mockResolvedValue({ skills: [] }) }
  const workspace = { pickExternalFiles: vi.fn().mockResolvedValue({ files: [], skipped: [] }) }
  vi.stubGlobal('window', { inkmind: { globalAssistant, skills, workspace } })
  return { globalAssistant, skills, workspace }
}

interface StorageStub {
  getItem: Mock<(key: string) => string | null>
  setItem: Mock<(key: string, value: string) => void>
}

/** localStorage 桩：store 创建（setup 期）即读取，必须在 useGlobalAssistantStore 前就位 */
function stubLocalStorage(mode: 'hit' | 'miss' | 'get-throws' | 'set-throws' = 'miss'): StorageStub {
  const stub: StorageStub = {
    getItem: vi.fn(() => (mode === 'hit' ? 'persisted-session' : null)),
    setItem: vi.fn(),
  }
  if (mode === 'get-throws') stub.getItem = vi.fn(() => { throw new Error('隐私模式禁用') })
  if (mode === 'set-throws') stub.setItem = vi.fn(() => { throw new Error('配额已满') })
  vi.stubGlobal('localStorage', stub)
  return stub
}

function novelCard(
  id: string,
  status: GlobalActionCard['status'] = 'pending',
  result?: { ok: boolean; message: string },
  sessionId: string = useGlobalAssistantStore().sessionId,
): GlobalActionCard {
  return {
    id,
    sessionId,
    kind: 'createNovel',
    label: C().globalAssistant.confirmCardLabels.createNovel,
    status,
    params: { name: '书', drafts: [] },
    preview: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    ...(result ? { result } : {}),
  }
}

/** 辅助函数消费的 store 最小契约（结构化命名类型；store 模块未导出实例类型，禁止 ReturnType<typeof> 发布契约） */
interface AgentLoadingStore {
  loadAgents(): Promise<void>
  sendMessage(text: string): Promise<boolean>
  messages: ChatMessage[]
}

/** 成功发送并进入 streaming 的助手消息（事件处理器用例的前置态） */
async function sendStreaming(store: AgentLoadingStore, text = '你好'): Promise<ChatMessage> {
  await store.loadAgents()
  await store.sendMessage(text)
  return store.messages[store.messages.length - 1]
}

describe('globalAssistant store — 覆盖率补齐', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    setAppConstants(FACTORY)
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  // ── 会话标识持久化 ────────────────────────────────────────────────────
  describe('会话标识持久化', () => {
    it('localStorage 已有会话标识时直接沿用（跨重启延续）', () => {
      setupInkmindMock()
      const storage = stubLocalStorage('hit')
      const store = useGlobalAssistantStore()
      expect(storage.getItem).toHaveBeenCalledWith(C().globalAssistant.sessionStorageKey)
      expect(store.sessionId).toBe('persisted-session')
      // 命中持久化值不再生成新 UUID 回写
      expect(storage.setItem).not.toHaveBeenCalled()
    })

    it('localStorage 无值时生成新标识并回写', () => {
      setupInkmindMock()
      const storage = stubLocalStorage('miss')
      const store = useGlobalAssistantStore()
      expect(store.sessionId).toBeTruthy()
      expect(storage.setItem).toHaveBeenCalledWith(C().globalAssistant.sessionStorageKey, store.sessionId)
    })

    it('localStorage 读取抛错时回退新 UUID（不中断初始化）', () => {
      setupInkmindMock()
      stubLocalStorage('get-throws')
      const store = useGlobalAssistantStore()
      expect(store.sessionId).toBeTruthy()
    })

    it('localStorage 写入抛错时静默忽略（初始化与轮换两处）', async () => {      setupInkmindMock()
      const storage = stubLocalStorage('set-throws')
      const store = useGlobalAssistantStore()
      // 初始化写入失败：仍返回新 UUID
      expect(store.sessionId).toBeTruthy()
      // 轮换写入失败：newSession 仍完成本地重置
      const before = store.sessionId
      await store.newSession()
      expect(store.sessionId).not.toBe(before)
      expect(store.chatState).toBe('idle')
      // 写入失败全程静默（初始化/轮换/转录与确认卡持久化均不抛）：不断言精确次数，只断言尝试过写入
      expect(storage.setItem).toHaveBeenCalled()
    })

    it('转录落盘失败：保留脏标记但不重排定时器（不形成每 800ms 重试的死循环）', () => {
      vi.useFakeTimers()
      try {
        setupInkmindMock()
        const storage = stubLocalStorage('set-throws')
        const store = useGlobalAssistantStore()
        store.messages = [{ id: 'm-1', role: 'user', content: '内容', timestamp: new Date().toISOString(), streamState: 'done' }]
        // 首次显式 flush 落盘失败：保留脏标记但不重排防抖定时器（不形成每 800ms 重试死循环）
        store.flushPersistTranscript()
        storage.setItem.mockClear()
        vi.advanceTimersByTime(5_000)
        expect(storage.setItem).not.toHaveBeenCalled()
        // 脏标记仍在：后续再次显式 flush（关窗/切换）会重试落盘
        store.flushPersistTranscript()
        expect(storage.setItem).toHaveBeenCalledTimes(1)
      } finally {
        vi.useRealTimers()
      }
    })
  })

  // ── loadAgents 回落分支 ───────────────────────────────────────────────
  describe('loadAgents 回落分支', () => {
    it('配置的默认代理不在清单时回落首个清单代理', async () => {
      setupInkmindMock({
        listAgents: vi.fn().mockResolvedValue({
          agents: [{ agentId: 'global', label: '全局助手', directory: null, trigger: 'manual' }],
        }),
      })
      setAppConstants({
        ...FACTORY,
        globalAssistant: { ...FACTORY.globalAssistant, agentId: 'novel-writer' as AgentId },
      })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      // 清单仍为出厂作用域可见集 ['global']：find 落空 → agents[0]
      expect(store.agents.map(a => a.agentId)).toEqual(['global'])
      expect(store.currentAgent?.agentId).toBe('global')
    })

    it('清单为空时代理列表为空且 currentAgent 置 null、不加载技能', async () => {
      const mock = setupInkmindMock({ listAgents: vi.fn().mockResolvedValue({ agents: [] }) })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      expect(store.agents).toEqual([])
      expect(store.currentAgent).toBeNull()
      expect(mock.skills.forAgent).not.toHaveBeenCalled()
    })

    it('清单形态漂移（agents 非数组）：按加载失败回落缺省全局代理并给出错误行', async () => {
      setupInkmindMock({ listAgents: vi.fn().mockResolvedValue({ agents: null }) })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      expect(store.agents.map(a => a.agentId)).toEqual([C().globalAssistant.agentId])
      expect(store.currentAgent?.agentId).toBe(C().globalAssistant.agentId)
      expect(store.agentsError).toBeTruthy()
    })

    it('重复加载保持已选代理（不重置用户切换结果）', async () => {
      const mock = setupInkmindMock()
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      const first = store.currentAgent
      await store.loadAgents()
      expect(store.currentAgent).toEqual(first)
      expect(mock.skills.forAgent).toHaveBeenCalledTimes(2)
    })

    it('已选代理仍在清单内时复核通过：不回落（已选身份不会被后到清单顶掉）', async () => {
      setupInkmindMock({
        listAgents: vi.fn().mockResolvedValue({
          agents: [
            { agentId: C().globalAssistant.agentId, label: C().agents.labels.global, directory: null, trigger: 'manual' },
            { agentId: 'novel-writer', label: C().agents.labels['novel-writer'], directory: null, trigger: 'manual' },
          ],
        }),
      })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      await store.switchAgent('novel-writer')
      expect(store.currentAgent?.agentId).toBe('novel-writer')

      // 第二次加载：清单仍含 writer → 成员复核命中，保持用户选择不动
      await store.loadAgents()

      expect(store.currentAgent?.agentId).toBe('novel-writer')
    })

    it('已选代理已从清单移除时回落默认代理（复核失配即裁决）', async () => {
      setupInkmindMock({
        listAgents: vi.fn().mockResolvedValue({
          agents: [
            { agentId: C().globalAssistant.agentId, label: C().agents.labels.global, directory: null, trigger: 'manual' },
            { agentId: 'novel-writer', label: C().agents.labels['novel-writer'], directory: null, trigger: 'manual' },
          ],
        }),
      })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      await store.switchAgent('novel-writer')
      expect(store.currentAgent?.agentId).toBe('novel-writer')

      // 清单刷新后 writer 被删除：旧身份不得残留，回落到配置的默认代理
      const listAgents = window.inkmind.globalAssistant.listAgents as ReturnType<typeof vi.fn>
      listAgents.mockResolvedValue({
        agents: [{ agentId: C().globalAssistant.agentId, label: C().agents.labels.global, directory: null, trigger: 'manual' }],
      })
      await store.loadAgents()

      expect(store.agents.map(a => a.agentId)).toEqual([C().globalAssistant.agentId])
      expect(store.currentAgent?.agentId).toBe(C().globalAssistant.agentId)
    })
  })

  // ── sendMessage 守卫与请求装配 ────────────────────────────────────────
  describe('sendMessage 守卫与请求装配', () => {
    it('未加载代理（currentAgent 为 null）时拒发', async () => {
      const mock = setupInkmindMock()
      const store = useGlobalAssistantStore()
      expect(await store.sendMessage('你好')).toBe(false)
      expect(mock.globalAssistant.chat).not.toHaveBeenCalled()
    })

    it('空白文本不发送、不推气泡', async () => {
      const mock = setupInkmindMock()
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      expect(await store.sendMessage('   ')).toBe(false)
      expect(mock.globalAssistant.chat).not.toHaveBeenCalled()
      expect(store.messages).toEqual([])
    })

    it('普通请求：正文与上下文固化进 retryContext（会话键/代理/文件范围）', async () => {
      const mock = setupInkmindMock()
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      expect(await store.sendMessage('导入这本书')).toBe(true)
      expect(mock.globalAssistant.chat).toHaveBeenCalledWith(expect.objectContaining({
        text: '导入这本书',
      }))
      const request = mock.globalAssistant.chat.mock.calls[0][0] as Record<string, unknown>
      expect(request).not.toHaveProperty('skillIds')
      const assistant = store.messages[1]
      expect(assistant.retryContext?.text).toBe('导入这本书')
      expect(assistant.retryContext?.sessionId).toBe(store.sessionId)
      expect(assistant.retryContext?.agentId).toBe(C().globalAssistant.agentId)
    })

    it('斜杠命令未命中可用技能：节流提示后仍按普通文本原样发送', async () => {
      const mock = setupInkmindMock()
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      // 技能列表为空（默认桩）：任何斜杠命令都未命中
      expect(await store.sendMessage('/no-such-skill 导入这本书')).toBe(true)
      // 静默发送会让 placeholder「/技能名 调用技能」的承诺落空：必须给出可见提示
      expect(discreteWarnThrottled).toHaveBeenCalledWith('slash-skill-unmatched', C().uiMessages.slashSkillUnmatched)
      const request = mock.globalAssistant.chat.mock.calls[0][0] as Record<string, unknown>
      expect(request.text).toBe('/no-such-skill 导入这本书')
      expect(request).not.toHaveProperty('skillIds')
    })

    it('斜杠命令命中技能：手势逐字携带且不提示未命中（官方 dsh-tool-skill 注入入口）', async () => {
      const mock = setupInkmindMock()
      mock.skills.forAgent.mockResolvedValue({ skills: [{ id: 'import-novel', name: '外部小说导入', description: 'x' }] })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      await vi.waitFor(() => expect(store.skillsForAgent).toHaveLength(1))
      expect(await store.sendMessage('/import-novel 导入这本书')).toBe(true)
      expect(discreteWarnThrottled).not.toHaveBeenCalledWith('slash-skill-unmatched', expect.anything())
      expect(mock.globalAssistant.chat).toHaveBeenCalledWith(expect.objectContaining({
        text: '/import-novel 导入这本书',
      }))
      const request = mock.globalAssistant.chat.mock.calls[0][0] as Record<string, unknown>
      expect(request).not.toHaveProperty('skillIds')
      // 重试上下文固化的是归一后的正文（手势在内），重发不再依赖可变的技能列表
      expect(store.messages[1].retryContext?.text).toBe('/import-novel 导入这本书')
    })

    it('文件范围随请求携带并固化进 retryContext.fileScope（标签取文件名，空文件名兜底全路径）', async () => {
      const mock = setupInkmindMock()
      mock.workspace.pickExternalFiles = vi.fn().mockResolvedValue({
        files: ['/ext/a.txt', '\\win\\b.md', '/'],
        skipped: [],
      })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      await store.addExternalFiles()
      expect(await store.sendMessage('导入')).toBe(true)
      expect(mock.globalAssistant.chat).toHaveBeenCalledWith(expect.objectContaining({
        userContextFiles: ['/ext/a.txt', '\\win\\b.md', '/'],
      }))
      const ctx = store.messages[1].retryContext
      expect(ctx?.fileScope).toEqual([
        { path: '/ext/a.txt', source: 'external', kind: 'file', label: 'a.txt' },
        { path: '\\win\\b.md', source: 'external', kind: 'file', label: 'b.md' },
        // '/' 拆分后文件名为空串：label 兜底为全路径（与 addExternalFiles 同口径）
        { path: '/', source: 'external', kind: 'file', label: '/' },
      ])
    })

    it('skipUserMessage：不重复推入 user 气泡（retryMessage 重发口径）', async () => {
      const mock = setupInkmindMock()
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      await store.sendMessage('重发正文', {
        text: '重发正文',
        agentId: C().globalAssistant.agentId,
        sessionId: store.sessionId,
        fileScope: [],
      }, true)
      expect(mock.globalAssistant.chat).toHaveBeenCalledTimes(1)
      // 仅 assistant 气泡（skipUserMessage=true）
      expect(store.messages).toHaveLength(1)
      expect(store.messages[0].role).toBe('assistant')
    })

    it('retryContextOverride：会话键与文件范围取自覆盖上下文而非当前状态', async () => {
      const mock = setupInkmindMock()
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      // 覆盖上下文的会话键须与当前会话一致（不一致时 sendMessage 前置守卫直接拒绝，见下一用例）
      await store.sendMessage('导入', {
        text: '导入',
        agentId: C().globalAssistant.agentId,
        sessionId: store.sessionId,
        fileScope: [{ path: '/ext/x.txt', source: 'external', kind: 'file', label: 'x.txt' }],
      }, true)
      expect(mock.globalAssistant.chat).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: store.sessionId,
        userContextFiles: ['/ext/x.txt'],
      }))
    })

    it('retryContextOverride 会话键与当前会话不一致：前置拒绝，不发起 chat', async () => {
      const mock = setupInkmindMock()
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      // 守卫早于用户气泡推入：不受理即不留下模型从未处理的 user 气泡
      await expect(store.sendMessage('导入', {
        text: '导入',
        agentId: C().globalAssistant.agentId,
        sessionId: 'fixed-session',
        fileScope: [{ path: '/ext/x.txt', source: 'external', kind: 'file', label: 'x.txt' }],
      }, true)).resolves.toBe(false)
      expect(discreteMessage.warning).toHaveBeenCalledWith(C().uiMessages.sessionRotatedRetry)
      expect(mock.globalAssistant.chat).not.toHaveBeenCalled()
      expect(store.messages).toHaveLength(0)
    })

    it('请求失败时错误气泡携带重试上下文（可再次重试）', async () => {
      setupInkmindMock({ chat: vi.fn().mockRejectedValue(new Error('模型绑定缺失')) })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      await store.sendMessage('会失败')
      const error = store.messages[store.messages.length - 1]
      expect(error.streamState).toBe('error')
      expect(error.failureReason).toBe('配置或 API 调用失败：模型绑定缺失')
      expect(error.retryContext?.text).toBe('会失败')
      expect(error.retryContext?.sessionId).toBe(store.sessionId)
    })

    it('迟到响应（会话已轮换）：定向中止且不重建助手气泡', async () => {
      const { promise, resolve } = Promise.withResolvers<{ kind: 'chat'; taskId: string; accepted: true }>()
      // abort 恒拒绝：abortChat 的 sending 分支留痕、迟到响应的 .catch(() => undefined) 吞掉
      const mock = setupInkmindMock({
        chat: vi.fn().mockReturnValue(promise),
        abort: vi.fn().mockRejectedValue(new Error('中止通道故障')),
      })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      const inFlight = store.sendMessage('在途消息')
      expect(store.chatState).toBe('sending')
      // newSession 先中止 sending 窗口（世代递增）再轮换会话键
      await store.newSession()
      const rotated = store.sessionId
      resolve({ kind: 'chat', taskId: 'late-1', accepted: true })
      expect(await inFlight).toBe(false)
      // 失配守卫：定向中止已受理任务，不在已清空会话上推入 assistant
      expect(mock.globalAssistant.abort).toHaveBeenCalledWith({ taskId: 'late-1' })
      expect(store.messages).toEqual([])
      expect(store.sessionId).toBe(rotated)
      expect(store.chatState).toBe('idle')
    })

    it('迟到失败（会话已轮换）：不推入孤儿错误消息、保持 idle', async () => {
      const { promise, reject } = Promise.withResolvers<{ kind: 'chat'; taskId: string; accepted: true }>()
      const mock = setupInkmindMock({ chat: vi.fn().mockReturnValue(promise) })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      const inFlight = store.sendMessage('在途消息')
      await store.newSession()
      reject(new Error('网络断开'))
      expect(await inFlight).toBe(false)
      // 轮换守卫优先于失败路径：user 气泡也已被 newSession 清空
      expect(store.messages).toEqual([])
      expect(store.chatState).toBe('idle')
      expect(mock.globalAssistant.abort).not.toHaveBeenCalledWith({ taskId: expect.anything() })
    })

    it('迟到响应（本地已中止、会话未轮换）：按未受理返回 false、撤销 user 气泡并定向中止', async () => {
      const { promise, resolve } = Promise.withResolvers<{ kind: 'chat'; taskId: string; accepted: true }>()
      const mock = setupInkmindMock({ chat: vi.fn().mockReturnValue(promise) })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      const inFlight = store.sendMessage('在途消息')
      expect(store.chatState).toBe('sending')
      // sending 期中止：sendAbortGeneration 递增但会话键不变
      await store.abortChat()
      expect(store.chatState).toBe('aborted')
      const before = store.sessionId
      resolve({ kind: 'chat', taskId: 'late-2', accepted: true })
      expect(await inFlight).toBe(false)
      expect(store.sessionId).toBe(before)
      expect(mock.globalAssistant.abort).toHaveBeenCalledWith({ taskId: 'late-2' })
      expect(store.messages.filter(m => m.role === 'assistant')).toEqual([])
      // 本地中止 = 本次发送未被受理：user 气泡撤销（调用方保留输入，retryMessage 原位恢复成立）
      expect(store.messages.filter(m => m.role === 'user')).toEqual([])
      expect(store.activeTaskId).toBeNull()
    })

    it('迟到失败（本地已中止、会话未轮换）：按未受理返回 false、不推错误消息、保持 aborted', async () => {
      const { promise, reject } = Promise.withResolvers<{ kind: 'chat'; taskId: string; accepted: true }>()
      setupInkmindMock({ chat: vi.fn().mockReturnValue(promise) })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      const inFlight = store.sendMessage('在途消息')
      await store.abortChat()
      reject(new Error('中止后失败'))
      expect(await inFlight).toBe(false)
      // 中止世代失配优先于失败路径：不改写 aborted、不推错误气泡，user 气泡随未受理撤销
      expect(store.chatState).toBe('aborted')
      expect(store.messages.filter(m => m.role === 'assistant')).toEqual([])
      expect(store.messages.filter(m => m.role === 'user')).toEqual([])
    })
  })

  // ── retryMessage ──────────────────────────────────────────────────────
  describe('retryMessage', () => {
    it('消息不在列表或非 assistant 角色时返回 false', async () => {
      const mock = setupInkmindMock({ chat: vi.fn().mockRejectedValue(new Error('失败')) })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      await store.sendMessage('会失败')
      const error = store.messages[store.messages.length - 1]
      // 不在列表中的克隆消息
      expect(await store.retryMessage({ ...error, id: 'ghost' })).toBe(false)
      // user 角色消息
      expect(await store.retryMessage(store.messages[0])).toBe(false)
      expect(mock.globalAssistant.chat).toHaveBeenCalledTimes(1)
      expect(store.messages).toHaveLength(2)
    })

    it('retryContext 会话键已轮换时提示并拒绝重发', async () => {
      const mock = setupInkmindMock({ chat: vi.fn().mockRejectedValue(new Error('失败')) })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      await store.sendMessage('会失败')
      const error = store.messages[store.messages.length - 1]
      const stale = { ...error, retryContext: { ...error.retryContext!, sessionId: 'rotated-old' } } as ChatMessage
      expect(await store.retryMessage(stale)).toBe(false)
      expect(discreteMessage.warning).toHaveBeenCalledWith(C().uiMessages.sessionRotatedRetry)
      expect(mock.globalAssistant.chat).toHaveBeenCalledTimes(1)
    })

    it('会话忙时拒绝重试并保留错误气泡（运行中重发会被主进程归为插话）', async () => {
      const mock = setupInkmindMock({ chat: vi.fn().mockRejectedValue(new Error('失败')) })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      await store.sendMessage('会失败')
      const error = store.messages[store.messages.length - 1]
      store.chatState = 'streaming'
      expect(await store.retryMessage(error)).toBe(false)
      expect(discreteWarnThrottled).toHaveBeenCalledWith('chat-busy', C().uiMessages.aiMutexBusy)
      expect(mock.globalAssistant.chat).toHaveBeenCalledTimes(1)
      expect(store.messages[store.messages.length - 1]?.id).toBe(error.id)
    })

    it('缺失 retryContext 时静默拒绝（防御性早退）', async () => {
      const mock = setupInkmindMock()
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      await store.sendMessage('正常')
      const assistant = store.messages[1]
      const legacy = { ...assistant, retryContext: undefined } as ChatMessage
      store.messages[1] = legacy
      expect(await store.retryMessage(legacy)).toBe(false)
      expect(mock.globalAssistant.chat).toHaveBeenCalledTimes(1)
      expect(store.messages).toHaveLength(2)
    })

    it('成功重试：移除错误气泡、skipUserMessage 重发、user 气泡不重复', async () => {
      const mock = setupInkmindMock({
        chat: vi.fn()
          .mockRejectedValueOnce(new Error('首次失败'))
          .mockResolvedValueOnce({ kind: 'chat', taskId: 'g-retry', accepted: true }),
      })
      mock.workspace.pickExternalFiles = vi.fn().mockResolvedValue({ files: ['/ext/a.txt'], skipped: [] })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      await store.addExternalFiles()
      await store.sendMessage('/import-novel 导入这本书')
      const error = store.messages[store.messages.length - 1]
      expect(error.streamState).toBe('error')
      expect(await store.retryMessage(error)).toBe(true)
      // 错误气泡被移除；skipUserMessage=true 不重推 user；新 assistant 进入流式
      expect(store.messages).toHaveLength(2)
      expect(store.messages[0].role).toBe('user')
      expect(store.messages[1]).toMatchObject({ role: 'assistant', taskId: 'g-retry', streamState: 'streaming' })
      // 重发按固化上下文：手势正文/会话键/文件范围与首轮一致（手势不因重试丢失）
      const retryRequest = mock.globalAssistant.chat.mock.calls[1][0] as Record<string, unknown>
      expect(retryRequest.text).toBe('/import-novel 导入这本书')
      expect(retryRequest.sessionId).toBe(store.sessionId)
      expect(retryRequest.userContextFiles).toEqual(['/ext/a.txt'])
    })

    it('重发被守卫拒绝（空白正文）时原位恢复被删消息', async () => {
      setupInkmindMock()
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      // 构造一条正文为空白的错误消息：retryMessage 移除后 sendMessage 的空白守卫拒发
      const crafted = {
        id: 'crafted-error',
        role: 'assistant' as const,
        content: 'x',
        timestamp: new Date().toISOString(),
        streamState: 'error' as const,
        retryContext: {
          text: '   ',
          agentId: C().globalAssistant.agentId,
          sessionId: store.sessionId,
          fileScope: [],
        },
      }
      store.messages.push(crafted)
      expect(await store.retryMessage(crafted)).toBe(false)
      // 守卫拒绝未推入任何新消息：被删消息原位恢复
      expect(store.messages).toHaveLength(1)
      expect(store.messages[0].id).toBe('crafted-error')
    })
  })

  // ── abortChat ─────────────────────────────────────────────────────────
  describe('abortChat', () => {
    it('空闲时中止为空操作（不发 IPC、状态不变）', async () => {
      const mock = setupInkmindMock()
      const store = useGlobalAssistantStore()
      await store.abortChat()
      expect(mock.globalAssistant.abort).not.toHaveBeenCalled()
      expect(store.chatState).toBe('idle')
    })

    it('sending 窗口期中止：全量中止并落 aborted', async () => {
      const { promise } = Promise.withResolvers<{ kind: 'chat'; taskId: string; accepted: true }>()
      const mock = setupInkmindMock({ chat: vi.fn().mockReturnValue(promise) })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      const inFlight = store.sendMessage('在途')
      await store.abortChat()
      expect(mock.globalAssistant.abort).toHaveBeenCalledWith({})
      expect(store.chatState).toBe('aborted')
      void inFlight
    })

    it('sending 期中止 IPC 失败：留痕且本地仍落 aborted', async () => {
      const { promise } = Promise.withResolvers<{ kind: 'chat'; taskId: string; accepted: true }>()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      setupInkmindMock({
        chat: vi.fn().mockReturnValue(promise),
        abort: vi.fn().mockRejectedValue(new Error('中止通道故障')),
      })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      const inFlight = store.sendMessage('在途')
      await store.abortChat()
      expect(warn).toHaveBeenCalledWith('[global-assistant] sending 期中止失败:', expect.any(Error))
      expect(store.chatState).toBe('aborted')
      void inFlight
    })

    it('定向中止 IPC 失败：本地终态先行落 aborted 且清空活动任务', async () => {
      const mock = setupInkmindMock({ abort: vi.fn().mockRejectedValue(new Error('任务已消失')) })
      const store = useGlobalAssistantStore()
      const assistant = await sendStreaming(store)
      await store.abortChat()
      expect(mock.globalAssistant.abort).toHaveBeenCalledWith({ taskId: 'g-1' })
      // 新契约：本地终态先行（点击即落 aborted），IPC 失败只留痕、不回滚 error 态
      await vi.waitFor(() => {
        expect(assistant.aborted).toBe(true)
        expect(assistant.failureReason).toBeUndefined()
        expect(store.chatState).toBe('aborted')
        expect(store.activeTaskId).toBeNull()
      })
    })

    it('定向中止 IPC 失败且归属消息已不在列表：仅复位任务态', async () => {
      setupInkmindMock({ abort: vi.fn().mockRejectedValue(new Error('任务已消失')) })
      const store = useGlobalAssistantStore()
      await sendStreaming(store)
      // 防御分支：消息列表已被外部清空（如竞态轮换）后中止
      store.messages = []
      await store.abortChat()
      await vi.waitFor(() => {
        expect(store.chatState).toBe('aborted')
        expect(store.activeTaskId).toBeNull()
      })
    })
  })

  // ── newSession ────────────────────────────────────────────────────────
  describe('newSession', () => {
    it('轮换闸门通过即换会话标识；旧会话沉淀为历史，dsh 持久产物不删除', async () => {
      const mock = setupInkmindMock()
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      const before = store.sessionId
      await store.newSession()
      expect(mock.globalAssistant.newSession).toHaveBeenCalledWith(expect.objectContaining({ agentId: C().globalAssistant.agentId, sessionId: expect.any(String) }))
      // 轮换不销毁任何会话产物：旧会话可切回续聊（销毁只发生在历史条目删除/清空/淘汰）
      expect(mock.globalAssistant.clearSession).not.toHaveBeenCalled()
      expect(store.sessionId).not.toBe(before)
    })

    it('轮换闸门调用失败留痕且不阻断本地新建', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      setupInkmindMock({ newSession: vi.fn().mockRejectedValue(new Error('后端不可用')) })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      const before = store.sessionId
      await store.newSession()
      expect(warn).toHaveBeenCalledWith('[global-assistant] 会话轮换闸门失败，继续本地新建:', expect.any(Error))
      expect(store.chatState).toBe('idle')
      expect(store.sessionId).not.toBe(before)
    })

    it('主进程报 task_running：提示稍后重试且不轮换不清空', async () => {
      setupInkmindMock({
        newSession: vi.fn().mockResolvedValue({ rotated: false, reason: 'task_running' }),
      })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      await store.sendMessage('保留我')
      store.handleDone({ taskId: 'g-1', finishReason: 'stop' })
      const before = store.sessionId
      await store.newSession()
      expect(discreteMessage.warning).toHaveBeenCalledWith(C().uiMessages.aiMutexBusy)
      // 早退：会话键与消息原样保留（静默轮换会让刚中止的任务凭空消失）
      expect(store.sessionId).toBe(before)
      expect(store.messages).toHaveLength(2)
    })

    it('rotated:false 且原因非 task_running：提示并放弃轮换（凡拒绝一律可见）', async () => {
      setupInkmindMock({ newSession: vi.fn().mockResolvedValue({ rotated: false }) })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      const before = store.sessionId
      await store.newSession()
      // 主进程拒绝后本地不得静默轮换：旧会话滞留主进程，轮换会与后端历史键断裂
      expect(store.sessionId).toBe(before)
      // 文案单一真源（aiMutexBusy）：task_running 与契约漂移原因同款提示
      expect(discreteMessage.warning).toHaveBeenCalledWith(C().uiMessages.aiMutexBusy)
    })

    it('未加载代理时后端轮换请求 agentId 为 undefined', async () => {
      const mock = setupInkmindMock()
      const store = useGlobalAssistantStore()
      await store.newSession()
      expect(mock.globalAssistant.newSession).toHaveBeenCalledWith(expect.objectContaining({ agentId: undefined, sessionId: expect.any(String) }))
    })

    it('newSession 在途：发送与切换代理被轮换闸拒绝并提示', async () => {
      const { promise, resolve } = Promise.withResolvers<{ rotated: boolean }>()
      const mock = setupInkmindMock({ newSession: vi.fn().mockReturnValue(promise) })
      const store = useGlobalAssistantStore()
      await store.loadAgents()

      const clearing = store.newSession()
      expect(await store.sendMessage('在途输入')).toBe(false)
      await store.switchAgent('novel-writer')

      expect(discreteWarnThrottled).toHaveBeenCalledWith('chat-rotating', C().uiMessages.aiMutexBusy)
      expect(mock.globalAssistant.chat).not.toHaveBeenCalled()
      expect(mock.globalAssistant.switchAgent).not.toHaveBeenCalled()

      resolve({ rotated: true })
      await clearing
    })
  })

  // ── switchAgent ───────────────────────────────────────────────────────
  describe('switchAgent', () => {
    it('切换到当前代理：空操作（不发 IPC、不轮换会话）', async () => {
      const mock = setupInkmindMock()
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      const before = store.sessionId
      await store.switchAgent(C().globalAssistant.agentId)
      expect(mock.globalAssistant.switchAgent).not.toHaveBeenCalled()
      expect(store.sessionId).toBe(before)
    })

    it('后端切换失败：报错留痕且不本地切换（会话不轮换、技能不重载）', async () => {
      const mock = setupInkmindMock({ switchAgent: vi.fn().mockRejectedValue(new Error('任务运行中')) })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      await store.sendMessage('旧代理消息')
      const before = store.sessionId
      await store.switchAgent('novel-writer')

      // 主进程未完成切换即失败：本地不得强切（后端会话未轮换，本地清空会与历史键断裂）
      expect(discreteMessage.error).toHaveBeenCalledWith('切换代理失败：任务运行中')
      expect(console.error).toHaveBeenCalledWith('[global-assistant] 切换代理失败:', expect.any(Error))
      expect(store.sessionId).toBe(before)
      // 消息现场保持（在途流已定向中止，历史仍属原代理上下文）
      expect(store.messages).toHaveLength(2)
      expect(store.messages[0]).toMatchObject({ role: 'user', content: '旧代理消息' })
      expect(store.chatState).toBe('aborted')
      expect(store.currentAgent?.agentId).toBe(C().globalAssistant.agentId)
      expect(mock.skills.forAgent).not.toHaveBeenCalledWith({ agentId: 'novel-writer' })
    })

    it('流式进行中切换：先定向中止活动任务（消息现场保留给交接）', async () => {
      const mock = setupInkmindMock()
      const store = useGlobalAssistantStore()
      await sendStreaming(store)
      await store.switchAgent('novel-writer')
      expect(mock.globalAssistant.abort).toHaveBeenCalledWith({ taskId: 'g-1' })
      expect(store.activeTaskId).toBeNull()
      // 切代理保留上下文：消息流不清空（下一轮转成 handoff 文字稿上送）
      expect(store.messages).toHaveLength(2)
      expect(store.messages[0]).toMatchObject({ role: 'user', content: '你好' })
    })

    it('切换不轮换会话：消息现场与代理身份就地更新（跨代理上下文接力）', async () => {
      setupInkmindMock({
        listAgents: vi.fn().mockResolvedValue({
          agents: [
            { agentId: C().globalAssistant.agentId, label: C().agents.labels.global, directory: null, trigger: 'manual' },
            { agentId: 'novel-writer', label: C().agents.labels['novel-writer'], directory: null, trigger: 'manual' },
          ],
        }),
      })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      await store.sendMessage('第一问')
      store.handleDone({ taskId: 'g-1', finishReason: 'stop' })
      const before = store.sessionId

      await store.switchAgent('novel-writer')

      // 会话标识不轮换、消息不清空：主进程据此把交接块注入新身份首轮
      expect(store.sessionId).toBe(before)
      expect(store.messages).toHaveLength(2)
      expect(store.currentAgent?.agentId).toBe('novel-writer')
    })

    it('目标代理在清单内时 currentAgent 更新为其元数据', async () => {
      setupInkmindMock({
        listAgents: vi.fn().mockResolvedValue({
          agents: [
            { agentId: 'global', label: C().agents.labels.global, directory: null, trigger: 'manual' },
            { agentId: 'novel-writer', label: C().agents.labels['novel-writer'], directory: null, trigger: 'manual' },
          ],
        }),
      })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      expect(store.agents.map(a => a.agentId)).toEqual(['global', 'novel-writer'])
      await store.switchAgent('novel-writer')
      expect(store.currentAgent).toEqual({
        agentId: 'novel-writer',
        label: C().agents.labels['novel-writer'],
        directory: null,
        trigger: 'manual',
      })
    })
  })

  // ── addExternalFiles / removeFileScope ────────────────────────────────
  describe('addExternalFiles / removeFileScope', () => {
    it('重复选择同一路径去重；标签取文件名且分隔符路径兜底全路径', async () => {
      const mock = setupInkmindMock()
      mock.workspace.pickExternalFiles = vi.fn()
        .mockResolvedValueOnce({ files: ['/ext/a.txt', '/'], skipped: [] })
        .mockResolvedValueOnce({ files: ['/ext/a.txt', '\\win\\b.md'], skipped: [] })
      const store = useGlobalAssistantStore()
      await store.addExternalFiles()
      // '/' 拆分后文件名为空串：label 兜底为全路径
      expect(store.fileScope).toEqual([
        { path: '/ext/a.txt', source: 'external', kind: 'file', label: 'a.txt' },
        { path: '/', source: 'external', kind: 'file', label: '/' },
      ])
      await store.addExternalFiles()
      // 已存在路径跳过，仅追加新路径
      expect(store.fileScope.map(f => f.path)).toEqual(['/ext/a.txt', '/', '\\win\\b.md'])
      expect(store.fileScope[2].label).toBe('b.md')
    })

    it('单文件口径：走 pick=file，三类可能原因分别提示；无跳过不提示', async () => {
      const mock = setupInkmindMock()
      mock.workspace.pickExternalFiles = vi.fn().mockResolvedValue({
        files: [],
        skipped: [
          { path: '/big', reason: 'size_exceed' },
          { path: '/locked', reason: 'unreadable' },
          { path: '/link', reason: 'unsupported_type' },
        ],
      })
      const store = useGlobalAssistantStore()
      await store.addExternalFiles()
      // 单文件无子树无批量，depth_exceed / count_exceed 在本调用点不再产生
      expect(mock.workspace.pickExternalFiles).toHaveBeenCalledWith({ pick: 'file' })
      expect(discreteMessage.warning).toHaveBeenCalledWith('所选文件过大，已跳过。')
      expect(discreteMessage.warning).toHaveBeenCalledWith('所选文件无法读取，已跳过。')
      expect(discreteMessage.warning).toHaveBeenCalledWith('不支持的文件类型，已跳过。')
      // 无 skipped 的选择不再追加提示
      vi.mocked(discreteMessage.warning).mockClear()
      mock.workspace.pickExternalFiles = vi.fn().mockResolvedValue({ files: ['/ext/c.txt'], skipped: [] })
      await store.addExternalFiles()
      expect(discreteMessage.warning).not.toHaveBeenCalled()
    })

    it('选择器失败：error 提示且不改动文件范围', async () => {
      const mock = setupInkmindMock()
      mock.workspace.pickExternalFiles = vi.fn().mockRejectedValue(new Error('对话框崩溃'))
      const store = useGlobalAssistantStore()
      await store.addExternalFiles()
      expect(discreteMessage.error).toHaveBeenCalledWith('对话框崩溃')
      expect(store.fileScope).toEqual([])
    })

    it('removeFileScope：命中移除、未命中原样保留', async () => {
      const mock = setupInkmindMock()
      mock.workspace.pickExternalFiles = vi.fn().mockResolvedValue({ files: ['/ext/a.txt', '/ext/b.txt'], skipped: [] })
      const store = useGlobalAssistantStore()
      await store.addExternalFiles()
      store.removeFileScope('/ext/a.txt')
      expect(store.fileScope.map(f => f.path)).toEqual(['/ext/b.txt'])
      store.removeFileScope('/ext/missing.txt')
      expect(store.fileScope.map(f => f.path)).toEqual(['/ext/b.txt'])
    })
  })

  // ── addExternalDirectory ────────────────────────────────────────────────
  describe('addExternalDirectory', () => {
    it('目录挂载：一枚 chip 就是整个目录（label 只取末段名），重复路径去重', async () => {
      const mock = setupInkmindMock()
      mock.workspace.pickExternalFiles = vi.fn()
        .mockResolvedValueOnce({ files: [], directories: ['/ext/参考稿', '/ext/'], skipped: [] })
        .mockResolvedValueOnce({ files: [], directories: ['/ext/参考稿', '/ext/卷二'], skipped: [] })
      const store = useGlobalAssistantStore()
      await store.addExternalDirectory()
      expect(mock.workspace.pickExternalFiles).toHaveBeenCalledWith({ pick: 'directories' })
      expect(store.fileScope).toEqual([
        { path: '/ext/参考稿', source: 'external', kind: 'directory', label: '参考稿' },
        { path: '/ext/', source: 'external', kind: 'directory', label: '/ext/' },
      ])
      await store.addExternalDirectory()
      expect(store.fileScope.map(f => f.path)).toEqual(['/ext/参考稿', '/ext/', '/ext/卷二'])
    })

    it('目录不可读时提示；选择器失败报 error 且不改动文件范围', async () => {
      const mock = setupInkmindMock()
      mock.workspace.pickExternalFiles = vi.fn().mockResolvedValue({
        files: [],
        directories: [],
        skipped: [{ path: '/ext/锁住', reason: 'unreadable' }],
      })
      const store = useGlobalAssistantStore()
      await store.addExternalDirectory()
      expect(discreteMessage.warning).toHaveBeenCalledWith('所选文件夹无法读取，已跳过。')

      mock.workspace.pickExternalFiles = vi.fn().mockRejectedValue(new Error('对话框崩溃'))
      await store.addExternalDirectory()
      expect(discreteMessage.error).toHaveBeenCalledWith('对话框崩溃')
      expect(store.fileScope).toEqual([])
    })
  })

  // ── confirmAction / discardAction ─────────────────────────────────────
  describe('confirmAction / discardAction', () => {
    it('请求携带 actionId 与当前会话 ID；成功无结果文案用兜底', async () => {
      const mock = setupInkmindMock({
        actionConfirm: vi.fn().mockResolvedValue({ success: true, action: null }),
      })
      const store = useGlobalAssistantStore()
      mock.globalAssistant.actionConfirm.mockResolvedValue({ success: true, action: novelCard('a1', 'executed') })
      store.upsertAction(novelCard('a1'))
      await store.confirmAction('a1')
      expect(mock.globalAssistant.actionConfirm).toHaveBeenCalledWith({ actionId: 'a1', sessionId: store.sessionId })
      expect(discreteMessage.success).toHaveBeenCalledWith(C().uiMessages.actionCompleted)
      expect(store.actions[0].status).toBe('executed')
      expect(store.actionBusyId).toBeNull()
    })

    it('执行失败：非终态卡迁入 failed 时弹结果文案（含缺失时兜底），终态不回退不再弹', async () => {
      setupInkmindMock({
        actionConfirm: vi.fn()
          .mockResolvedValueOnce({ success: false, action: novelCard('a1', 'failed', { ok: false, message: '目标路径已存在' }) })
          .mockResolvedValueOnce({ success: false, action: novelCard('a2', 'failed') })
          .mockResolvedValueOnce({ success: false, action: novelCard('a1', 'failed') }),
      })
      const store = useGlobalAssistantStore()
      store.upsertAction(novelCard('a1'))
      await store.confirmAction('a1')
      expect(discreteMessage.error).toHaveBeenCalledWith('目标路径已存在')
      // 结果文案缺失：兜底文案（不留空 toast）
      store.upsertAction(novelCard('a2'))
      await store.confirmAction('a2')
      expect(discreteMessage.error).toHaveBeenCalledWith(C().uiMessages.failureGenericPrefix)
      expect(store.actionBusyId).toBeNull()
      // 终态不回退：已 failed 的卡再收同态快照，既不弹重复 toast 也不改写状态
      vi.mocked(discreteMessage.error).mockClear()
      await store.confirmAction('a1')
      expect(discreteMessage.error).not.toHaveBeenCalled()
      expect(store.actions.find(card => card.id === 'a1')?.status).toBe('failed')
    })

    it('确认忙碌窗口期重入：直接返回不发 IPC', async () => {
      const { promise, resolve } = Promise.withResolvers<{ success: boolean; action: GlobalActionCard }>()
      const mock = setupInkmindMock({ actionConfirm: vi.fn().mockReturnValue(promise) })
      const store = useGlobalAssistantStore()
      store.upsertAction(novelCard('a1'))
      const inFlight = store.confirmAction('a1')
      expect(store.actionBusyId).toBe('a1')
      await store.confirmAction('a1')
      expect(mock.globalAssistant.actionConfirm).toHaveBeenCalledTimes(1)
      resolve({ success: true, action: novelCard('a1', 'executed') })
      await inFlight
      expect(store.actionBusyId).toBeNull()
    })

    it('确认 IPC 失败：error 提示并重载确认卡列表', async () => {
      const mock = setupInkmindMock({
        actionConfirm: vi.fn().mockRejectedValue(new Error('IPC 中断')),
        actionList: vi.fn().mockResolvedValue({ actions: [novelCard('fresh', 'pending')] }),
      })
      const store = useGlobalAssistantStore()
      store.upsertAction(novelCard('stale'))
      await store.confirmAction('stale')
      expect(discreteMessage.error).toHaveBeenCalledWith('IPC 中断')
      // 失败后以主进程为准重载队列（本地卡状态可能已过期）
      expect(mock.globalAssistant.actionList).toHaveBeenCalled()
      expect(store.actions.map(c => c.id)).toEqual(['fresh'])
      expect(store.actionBusyId).toBeNull()
    })

    it('loadActions：非数组载荷兜底为空、失败留痕不抛出', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      setupInkmindMock({
        actionList: vi.fn()
          .mockResolvedValueOnce({ actions: [novelCard('a1'), novelCard('a2')] })
          .mockResolvedValueOnce({ actions: 'corrupted' })
          .mockRejectedValueOnce(new Error('读取失败'))
          .mockResolvedValueOnce({ actions: [novelCard('late')] }),
      })
      const store = useGlobalAssistantStore()
      await store.loadActions()
      expect(store.actions.map(c => c.id)).toEqual(['a1', 'a2'])
      expect(store.actionsError).toBeNull()
      // 跨进程载荷不可信：非数组兜底为空列表
      await store.loadActions()
      expect(store.actions).toEqual([])
      store.upsertAction(novelCard('keep'))
      await store.loadActions()
      expect(warn).toHaveBeenCalledWith('[global-assistant] 确认卡列表加载失败:', expect.any(Error))
      // 失败不清空本地队列
      expect(store.actions.map(c => c.id)).toEqual(['keep'])
      // 失败必须用户可见：actionsError 承载原因（面板渲染错误行与重试入口）
      expect(store.actionsError).toContain('读取失败')
      // 重试成功即清空错误态
      await store.loadActions()
      expect(store.actionsError).toBeNull()
      expect(store.actions.map(c => c.id)).toEqual(['late'])
    })

    it('discardAction 成功：卡片从队列移除、忙碌标记复位', async () => {
      const mock = setupInkmindMock()
      const store = useGlobalAssistantStore()
      store.upsertAction(novelCard('a1'))
      store.upsertAction(novelCard('a2'))
      await store.discardAction('a1')
      expect(mock.globalAssistant.actionDiscard).toHaveBeenCalledWith({ actionId: 'a1', sessionId: store.sessionId })
      expect(store.actions.map(c => c.id)).toEqual(['a2'])
      expect(store.actionBusyId).toBeNull()
    })

    it('discardAction 忙碌窗口期重入：直接返回不发 IPC', async () => {
      const { promise, resolve } = Promise.withResolvers<{ discarded: boolean }>()
      const mock = setupInkmindMock({ actionDiscard: vi.fn().mockReturnValue(promise) })
      const store = useGlobalAssistantStore()
      store.upsertAction(novelCard('a1'))
      const inFlight = store.discardAction('a1')
      expect(store.actionBusyId).toBe('a1')
      // 双击「放弃」：第二次对忙碌守卫早退（否则主进程拒绝后弹误导性错误 toast）
      await store.discardAction('a1')
      expect(mock.globalAssistant.actionDiscard).toHaveBeenCalledTimes(1)
      resolve({ discarded: true })
      await inFlight
      expect(store.actions).toEqual([])
      expect(store.actionBusyId).toBeNull()
    })

    it('discardAction 失败：error 提示且卡片保留', async () => {
      setupInkmindMock({ actionDiscard: vi.fn().mockRejectedValue(new Error('卡已执行')) })
      const store = useGlobalAssistantStore()
      store.upsertAction(novelCard('a1'))
      await store.discardAction('a1')
      expect(discreteMessage.error).toHaveBeenCalledWith('卡已执行')
      expect(store.actions.map(c => c.id)).toEqual(['a1'])
      expect(store.actionBusyId).toBeNull()
    })
  })

  // ── setPanelOpen ──────────────────────────────────────────────────────
  it('setPanelOpen：面板开合状态切换', () => {
    setupInkmindMock()
    const store = useGlobalAssistantStore()
    expect(store.panelOpen).toBe(false)
    store.setPanelOpen(true)
    expect(store.panelOpen).toBe(true)
    store.setPanelOpen(false)
    expect(store.panelOpen).toBe(false)
  })

  // ── 事件处理器 ────────────────────────────────────────────────────────
  describe('事件处理器', () => {
    it('handleReasoning / handleToolEvent / handleSubSessionEvent 归并进流式消息', async () => {
      setupInkmindMock()
      const store = useGlobalAssistantStore()
      await sendStreaming(store)
      store.handleReasoning({ taskId: 'g-1', delta: '思考中' })
      store.handleToolEvent({ taskId: 'g-1', tool: 'read', phase: 'start', paramsSummary: 'a.txt' })
      store.handleToolEvent({ taskId: 'g-1', tool: 'read', phase: 'end', success: true, resultSummary: 'ok' })
      store.handleSubSessionEvent({ taskId: 'g-1', subTaskId: 'sub-1', agentId: 'global', phase: 'start' })
      store.handleSubSessionEvent({ taskId: 'g-1', subTaskId: 'sub-1', agentId: 'global', phase: 'delta', delta: '子输出' })
      store.handleSubSessionEvent({ taskId: 'g-1', subTaskId: 'sub-1', agentId: 'global', phase: 'done' })
      const msg = store.messages[1]
      expect(msg.reasoning?.content).toBe('思考中')
      expect(msg.toolEvents).toHaveLength(1)
      expect(msg.toolEvents?.[0]).toMatchObject({ tool: 'read', phase: 'end', loading: false })
      expect(msg.subSessions?.[0]).toMatchObject({ subTaskId: 'sub-1', status: 'done', text: '子输出' })
    })

    it('handleError：错误经 failureMessage 分类定格并释放活动任务', async () => {
      setupInkmindMock()
      const store = useGlobalAssistantStore()
      await sendStreaming(store)
      store.handleError({ taskId: 'g-1', error: { code: 'EAGENT_MODEL', message: '模型过载' } })
      const msg = store.messages[1]
      expect(msg.streamState).toBe('error')
      expect(msg.failureReason).toBe('请求失败：模型过载')
      expect(store.chatState).toBe('error')
      expect(store.activeTaskId).toBeNull()
    })

    it('handleDone：aborted 终态置中止标记、truncated 标记透传', async () => {
      setupInkmindMock({
        chat: vi.fn()
          .mockResolvedValueOnce({ kind: 'chat', taskId: 'g-a', accepted: true })
          .mockResolvedValueOnce({ kind: 'chat', taskId: 'g-b', accepted: true }),
      })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      await store.sendMessage('第一条')
      store.handleTextDelta({ taskId: 'g-a', delta: '部分产出', cumulativeOffset: 4 })
      store.handleDone({ taskId: 'g-a', finishReason: 'aborted' })
      expect(store.messages[1]).toMatchObject({ streamState: 'done', aborted: true })
      expect(store.chatState).toBe('aborted')
      // truncated：stop 终态携带截断标记
      await store.sendMessage('第二条')
      store.handleTextDelta({ taskId: 'g-b', delta: '被截断的输出', cumulativeOffset: 6 })
      store.handleDone({ taskId: 'g-b', finishReason: 'stop', truncated: true })
      expect(store.messages[3]).toMatchObject({ streamState: 'done', truncated: true })
      expect(store.chatState).toBe('done')
    })

    it('待送达管理：取消清状态、迟到送达兜底物化、提升/撤回失败保持原状态', async () => {
      const { globalAssistant } = setupInkmindMock()
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      await store.sendMessage('第一条')
      // 插话：取消推送清徽标
      globalAssistant.chat.mockResolvedValueOnce({ kind: 'chat', taskId: 'p-c1', accepted: true, pending: 'steer' })
      await store.sendMessage('插话')
      store.handlePendingCancelled({ pendingId: 'p-c1', cause: 'purged', reason: '会话轮换', sessionId: store.sessionId })
      expect(store.messages.at(-1)!.pending).toBeUndefined()
      // 排队：取消推送移除条目
      globalAssistant.chat.mockResolvedValueOnce({ kind: 'chat', taskId: 'p-c2', accepted: true, pending: 'queue' })
      await store.sendMessage('排队', undefined, false, 'queue')
      expect(store.pendingQueue).toHaveLength(1)
      store.handlePendingCancelled({ pendingId: 'p-c2', cause: 'purged', reason: '会话轮换', sessionId: store.sessionId })
      expect(store.pendingQueue).toHaveLength(0)
      // user 归因（用户撤回）：气泡一并移除（主进程先推取消、本地 cancel 分支后到的真实顺序）
      globalAssistant.chat.mockResolvedValueOnce({ kind: 'chat', taskId: 'p-c3', accepted: true, pending: 'steer' })
      await store.sendMessage('插话三')
      store.handlePendingCancelled({ pendingId: 'p-c3', cause: 'user', reason: '已撤回待送达消息。', sessionId: store.sessionId })
      expect(store.messages.some(message => message.content === '插话三')).toBe(false)
      globalAssistant.updatePending.mockResolvedValueOnce({ ok: true })
      await expect(store.updatePending('p-c3', 'cancel')).resolves.toBe(true)
      expect(store.messages.some(message => message.content === '插话三')).toBe(false)
      // 迟到送达（本地条目缺失）：按推送文本物化 user+assistant（文件范围非空以触达 fileScope 映射）
      store.fileScope.push({ path: 'D:/ext/ref.txt', source: 'external', kind: 'file', label: 'ref.txt' })
      store.handlePendingDelivered({ pendingId: 'p-lost', asTurn: true, taskId: 'g-lost', text: '迟到消息', sessionId: store.sessionId })
      expect(store.messages.at(-2)).toMatchObject({ role: 'user', content: '迟到消息' })
      expect(store.messages.at(-1)).toMatchObject({ role: 'assistant', taskId: 'g-lost', streamState: 'streaming' })
      expect(store.messages.at(-1)!.retryContext?.fileScope).toHaveLength(1)
      // 提升/撤回：主进程拒绝与 IPC 异常都不改本地状态
      globalAssistant.chat.mockResolvedValueOnce({ kind: 'chat', taskId: 'p-f1', accepted: true, pending: 'steer' })
      await store.sendMessage('插话二')
      globalAssistant.updatePending.mockResolvedValueOnce({ ok: false, reason: '已送达' })
      await expect(store.updatePending('p-f1', 'cancel')).resolves.toBe(false)
      expect(store.messages.some(message => message.pending?.id === 'p-f1')).toBe(true)
      globalAssistant.updatePending.mockRejectedValueOnce(new Error('IPC 失败'))
      await expect(store.updatePending('p-f1', 'demote')).resolves.toBe(false)
      expect(store.messages.some(message => message.pending?.id === 'p-f1')).toBe(true)
    })

    it('待送达动作同 id 在途去重：双击只发一次 IPC，第二次直接返回 false', async () => {
      const { globalAssistant } = setupInkmindMock()
      const store = useGlobalAssistantStore()
      let releaseFirst: ((value: { ok: boolean }) => void) | undefined
      globalAssistant.updatePending.mockImplementationOnce(() => new Promise(resolve => { releaseFirst = resolve }))
      const first = store.updatePending('p-dup', 'cancel')
      await expect(store.updatePending('p-dup', 'cancel')).resolves.toBe(false)
      releaseFirst?.({ ok: true })
      await expect(first).resolves.toBe(true)
      expect(globalAssistant.updatePending).toHaveBeenCalledTimes(1)
    })

    it('待送达推送按会话归属过滤：异会话（切走后旧会话）的送达/取消不触碰当前会话状态', async () => {
      const { globalAssistant } = setupInkmindMock()
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      await store.sendMessage('第一条')
      globalAssistant.chat.mockResolvedValueOnce({ kind: 'chat', taskId: 'p-other', accepted: true, pending: 'steer' })
      await store.sendMessage('插话')
      const messagesBefore = store.messages.length
      const activeBefore = store.activeTaskId

      // 取消与送达都带旧会话键：整段忽略（徽标、气泡、活动任务均不动）
      store.handlePendingCancelled({ pendingId: 'p-other', cause: 'user', reason: '已撤回待送达消息。', sessionId: 'other-session' })
      expect(store.messages.some(message => message.pending?.id === 'p-other')).toBe(true)
      store.handlePendingDelivered({ pendingId: 'p-other', asTurn: true, taskId: 'task-other', text: '旧会话消息', sessionId: 'other-session' })
      expect(store.messages).toHaveLength(messagesBefore)
      expect(store.messages.some(message => message.taskId === 'task-other')).toBe(false)
      expect(store.activeTaskId).toBe(activeBefore)
    })

    it('待送达管理成功分支：撤回插话/撤回排队/改排队/提升', async () => {
      const { globalAssistant } = setupInkmindMock()
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      await store.sendMessage('第一条')
      // 插话撤回（消息路径）
      globalAssistant.chat.mockResolvedValueOnce({ kind: 'chat', taskId: 'p-s1', accepted: true, pending: 'steer' })
      await store.sendMessage('插话')
      globalAssistant.updatePending.mockResolvedValueOnce({ ok: true })
      await expect(store.updatePending('p-s1', 'cancel')).resolves.toBe(true)
      expect(store.messages.some(message => message.pending?.id === 'p-s1')).toBe(false)
      // 排队撤回（排队区路径）
      globalAssistant.chat.mockResolvedValueOnce({ kind: 'chat', taskId: 'p-q1', accepted: true, pending: 'queue' })
      await store.sendMessage('排队', undefined, false, 'queue')
      globalAssistant.updatePending.mockResolvedValueOnce({ ok: true })
      await expect(store.updatePending('p-q1', 'cancel')).resolves.toBe(true)
      expect(store.pendingQueue).toHaveLength(0)
      // 插话改排队
      globalAssistant.chat.mockResolvedValueOnce({ kind: 'chat', taskId: 'p-s2', accepted: true, pending: 'steer' })
      await store.sendMessage('插话二')
      globalAssistant.updatePending.mockResolvedValueOnce({ ok: true })
      await expect(store.updatePending('p-s2', 'demote')).resolves.toBe(true)
      expect(store.pendingQueue.some(item => item.id === 'p-s2')).toBe(true)
      // 排队提升
      globalAssistant.updatePending.mockResolvedValueOnce({ ok: true })
      await expect(store.updatePending('p-s2', 'promote')).resolves.toBe(true)
      expect(store.messages.some(message => message.pending?.id === 'p-s2')).toBe(true)
    })
  })

  // ── 回退 / 编辑重发 / 分支 ─────────────────────────────────────────────
  describe('消息操作（回退 / 编辑 / 重新生成 / 分支 / 文件影响面板）', () => {
    let gmSeq = 0
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

    function message(role: ChatMessage['role'], content: string, extra: Partial<ChatMessage> = {}): ChatMessage {
      return { id: `gm-${++gmSeq}`, role, content, timestamp: new Date().toISOString(), streamState: 'done', ...extra }
    }

    /** 版本化写入条目：planDiscardedFiles 只统计 versionId 非空项 */
    function fileChange(versionId: string, filePath: string, added = 1, removed = 0) {
      return {
        versionId,
        filePath,
        lineChanges: added + removed,
        operation: 'replace' as const,
        addedLines: added,
        removedLines: removed,
      }
    }

    beforeEach(() => {
      vi.clearAllMocks()
      // 本块需要真实的读写语义（历史索引/转录槽），用带内存映射的 localStorage 桩
      stubStorageWithMap()
    })

    /** 内存映射版 localStorage 桩：历史索引与转录槽需要真实往返（模块级 stubLocalStorage 是空操作桩） */
    function stubStorageWithMap(): Map<string, string> {
      const map = new Map<string, string>()
      vi.stubGlobal('localStorage', {
        getItem: vi.fn((key: string) => map.get(key) ?? null),
        setItem: vi.fn((key: string, value: string) => { map.set(key, String(value)) }),
        removeItem: vi.fn((key: string) => { map.delete(key) }),
      })
      return map
    }

    it('回退：截断到目标之前 + 提示词回填输入框（prefillRequest）+ rewindDone', async () => {
      // 执行期间忙标记为真（UI 据此置灰全部动作入口）
      let inFlightDuringFork: boolean | null = null
      const forkSession = vi.fn(async () => {
        inFlightDuringFork = store.actionInFlight
        return { success: true, boundary: 1 }
      })
      const { globalAssistant } = setupInkmindMock({ forkSession })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      const first = message('user', '旧问题', { forkTargetId: 'p-old' })
      const answer = message('assistant', '旧回答', { taskId: 't-old' })
      const second = message('user', '后续提问', { forkTargetId: 'p-new' })
      store.messages = [first, answer, second]
      store.pendingQueue.push({
        id: 'q-1',
        text: '排队',
        createdAt: new Date().toISOString(),
        retryContext: { text: '排队', agentId: 'global', sessionId: store.sessionId, fileScope: [] },
      })

      await store.requestUserAction('rewind', second)

      expect(store.pendingImpact).toBeNull()
      expect(globalAssistant.forkSession).toHaveBeenCalledWith({ targetId: 'p-new', sessionId: store.sessionId })
      expect(store.messages.map(m => m.id)).toEqual([first.id, answer.id])
      expect(store.pendingQueue).toEqual([])
      expect(store.prefillRequest).toMatchObject({ text: '后续提问' })
      expect(discreteMessage.success).toHaveBeenCalledWith(C().ui.chatMessageActions.rewindDone)
      // 直接流：执行期间忙标记为真，结束回落
      expect(inFlightDuringFork).toBe(true)
      expect(store.actionInFlight).toBe(false)
    })

    it('回退（首条）：空前缀截到空对话 + 回填原文；prefill 通道按 seq 单次消费', async () => {
      const { globalAssistant } = setupInkmindMock({ forkSession: vi.fn().mockResolvedValue({ success: true, boundary: -1 }) })
      const store = useGlobalAssistantStore()
      const first = message('user', '首条', { forkTargetId: 'p-1' })
      const answer = message('assistant', '首答', { taskId: 't-1' })
      store.messages = [first, answer]

      await store.requestUserAction('rewind', first)

      expect(globalAssistant.forkSession).toHaveBeenCalledWith({ targetId: 'p-1', sessionId: store.sessionId })
      expect(store.messages).toEqual([])
      expect(store.prefillRequest?.text).toBe('首条')

      // seq 递增区分同文本重复请求（消费方按 seq 触发），clearPrefill 置回 null
      const firstRequest = store.prefillRequest
      store.requestPrefill('首条')
      expect(store.prefillRequest?.seq).toBe((firstRequest?.seq ?? 0) + 1)
      store.clearPrefill()
      expect(store.prefillRequest).toBeNull()
    })

    it('编辑：以内联新文本重发（trim 后），旧对话被截掉', async () => {
      const { globalAssistant } = setupInkmindMock({ forkSession: vi.fn().mockResolvedValue({ success: true, boundary: 0 }) })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      const first = message('user', '旧文本', { forkTargetId: 'p-1' })
      const answer = message('assistant', '旧回答', { taskId: 't-old' })
      store.messages = [first, answer]

      await store.requestUserAction('edit', first, '  新文本  ')

      expect(globalAssistant.forkSession).toHaveBeenCalledWith({ targetId: 'p-1', sessionId: store.sessionId })
      expect(store.messages.map(m => m.content)).toEqual(['新文本', ''])
      expect(globalAssistant.chat).toHaveBeenCalledWith(expect.objectContaining({ agentId: C().globalAssistant.agentId, text: '新文本' }))
    })

    it('编辑：空文本 / 仅空白拒绝（零副作用，不触达 fork）', async () => {
      const { globalAssistant } = setupInkmindMock({ forkSession: vi.fn() })
      const store = useGlobalAssistantStore()
      const target = message('user', '原文', { forkTargetId: 'p-1' })
      store.messages = [target]

      await store.requestUserAction('edit', target)
      await store.requestUserAction('edit', target, '   ')

      expect(globalAssistant.forkSession).not.toHaveBeenCalled()
      expect(store.messages.map(m => m.id)).toEqual([target.id])
      expect(store.pendingImpact).toBeNull()
    })

    it('编辑：发送未受理（无当前代理）时恢复被截掉的原对话', async () => {
      const { globalAssistant } = setupInkmindMock({ forkSession: vi.fn().mockResolvedValue({ success: true }) })
      const store = useGlobalAssistantStore()
      const first = message('user', '问一', { forkTargetId: 'p-1' })
      const answer = message('assistant', '答一', { taskId: 't-1' })
      const second = message('user', '问二', { forkTargetId: 'p-2' })
      store.messages = [first, answer, second]

      // 未加载代理（currentAgent 为空）→ sendMessage 拒绝受理 → 恢复原对话，编辑文本未落地不静默丢失
      await store.requestUserAction('edit', second, '新文本二')

      expect(globalAssistant.forkSession).toHaveBeenCalled()
      expect(store.messages.map(m => m.id)).toEqual([first.id, answer.id, second.id])
      expect(globalAssistant.chat).not.toHaveBeenCalled()
    })

    it('重新生成：以原文（不 trim）自动重发，用户消息只保留一条', async () => {
      const { globalAssistant } = setupInkmindMock({ forkSession: vi.fn().mockResolvedValue({ success: true, boundary: -1 }) })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      const first = message('user', '原  文', { forkTargetId: 'p-1' })
      const answer = message('assistant', '旧回答', { taskId: 't-old' })
      store.messages = [first, answer]

      await store.requestUserAction('regenerate', first)

      expect(globalAssistant.forkSession).toHaveBeenCalledWith({ targetId: 'p-1', sessionId: store.sessionId })
      expect((globalAssistant.chat.mock.calls[0][0] as { text: string }).text).toBe('原  文')
      expect(store.messages.filter(m => m.role === 'user').map(m => m.content)).toEqual(['原  文'])
      // 重新生成不占用输入框：不产生回填
      expect(store.prefillRequest).toBeNull()
    })

    it('分支：切到新会话 + 前缀转录 + 新会话输入框回填 + 历史索引刷新 + branchDone', async () => {
      const { globalAssistant } = setupInkmindMock({ forkSession: vi.fn().mockResolvedValue({ success: true, boundary: 2 }) })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      const first = message('user', '问一', { forkTargetId: 'p-1' })
      const answer1 = message('assistant', '答一', { taskId: 't-1' })
      const second = message('user', '问二', { forkTargetId: 'p-2' })
      store.messages = [first, answer1, second]
      // 分支是换会话键：先经切代理产生一次性接线段，再确认分支后不把接线段/临时模型/档位/确认卡带进新会话
      await store.switchAgent('novel-writer')
      store.sessionModelId = 'p1:m1'
      store.sessionThinkingLevel = 'high'
      store.actions = [{ id: 'a-old', kind: 'create-novel', label: '旧卡', preview: [], status: 'pending' } as never]
      // 立即落盘源会话（防抖脏标记）：分支是复制而非移动，源条目必须留在历史索引里
      await nextTick()
      store.flushPersistTranscript()
      const oldSession = store.sessionId

      await store.requestUserAction('branch', second)

      expect(store.sessionModelId).toBeNull()
      expect(store.sessionThinkingLevel).toBeNull()
      expect(store.actions).toEqual([])
      const call = globalAssistant.forkSession.mock.calls[0][0] as { targetId: string; sessionId: string; targetSessionId: string }
      expect(call.targetId).toBe('p-2')
      expect(call.sessionId).toBe(oldSession)
      expect(call.targetSessionId).toMatch(UUID_RE)
      expect(call.targetSessionId).not.toBe(oldSession)
      expect(store.sessionId).toBe(call.targetSessionId)
      expect(store.messages.map(m => m.id)).toEqual([first.id, answer1.id])
      expect(store.prefillRequest?.text).toBe('问二')
      expect(store.historyEntries.some(entry => entry.sessionId === call.targetSessionId)).toBe(true)
      expect(store.historyEntries.some(entry => entry.sessionId === oldSession)).toBe(true)
      expect(discreteMessage.success).toHaveBeenCalledWith(C().ui.chatMessageActions.branchDone)
      // 接线段是内部一次性状态：经下一轮请求验证未随分支泄漏
      await store.sendMessage('分支后第一轮')
      const nextPayload = globalAssistant.chat.mock.calls.at(-1)?.[0] as { handoff?: unknown }
      expect(nextPayload.handoff).toBeUndefined()
    })

    it('发送 IPC 失败时 handoff 放回原位，重试仍携带且成功后一次性消费', async () => {
      const { globalAssistant } = setupInkmindMock({
        listAgents: vi.fn().mockResolvedValue({
          agents: [
            { agentId: C().globalAssistant.agentId, label: C().agents.labels.global, directory: null, trigger: 'manual' },
            { agentId: 'novel-writer', label: C().agents.labels['novel-writer'], directory: null, trigger: 'manual' },
          ],
        }),
        chat: vi.fn()
          .mockResolvedValueOnce({ kind: 'chat', taskId: 'g-1', accepted: true })
          .mockRejectedValueOnce(new Error('网络抖动'))
          .mockResolvedValue({ kind: 'chat', taskId: 'g-2', accepted: true }),
      })
      const store = useGlobalAssistantStore()
      await store.loadAgents()
      await store.sendMessage('第一问')
      store.handleDone({ taskId: 'g-1', finishReason: 'stop' })
      await store.switchAgent('novel-writer')

      await store.sendMessage('接着改')
      const failed = globalAssistant.chat.mock.calls[1]?.[0] as { handoff?: { fromAgentId: string; text: string } }
      expect(failed.handoff).toEqual({
        fromAgentId: C().globalAssistant.agentId,
        text: expect.stringContaining('第一问'),
      })

      await store.sendMessage('重试')
      const retried = globalAssistant.chat.mock.calls[2]?.[0] as { handoff?: unknown }
      expect(retried.handoff).toEqual(failed.handoff)
      // 成功受理后一次性消费：再下一轮不再携带
      store.handleDone({ taskId: 'g-2', finishReason: 'stop' })
      await store.sendMessage('第三轮')
      const third = globalAssistant.chat.mock.calls[3]?.[0] as Record<string, unknown>
      expect(third).not.toHaveProperty('handoff')
    })

    it('分支（首条）：空前缀 = 新空会话（不占历史索引条目）+ 回填原文', async () => {
      setupInkmindMock({ forkSession: vi.fn().mockResolvedValue({ success: true, boundary: -1 }) })
      const store = useGlobalAssistantStore()
      const first = message('user', '首条', { forkTargetId: 'p-1' })
      store.messages = [first]
      const oldSession = store.sessionId

      await store.requestUserAction('branch', first)

      expect(store.messages).toEqual([])
      expect(store.sessionId).not.toBe(oldSession)
      expect(store.prefillRequest?.text).toBe('首条')
      expect(store.historyEntries.some(entry => entry.sessionId === store.sessionId)).toBe(false)
    })

    it('拒绝面：非 user / 目标不在列表 / 缺锚点 / 待送达 / 在途均零副作用', async () => {
      const { globalAssistant } = setupInkmindMock({ forkSession: vi.fn() })
      const store = useGlobalAssistantStore()
      const target = message('user', '在列表里', { forkTargetId: 'p-1' })
      const anchorless = message('user', '无锚点')
      const pendingOne = message('user', '待送达', { forkTargetId: 'p-y', pending: { id: 'p-y', delivery: 'steer' } })
      store.messages = [target, anchorless, pendingOne]

      // 非 user：静默忽略（动作只从用户消息发起）
      await store.requestUserAction('rewind', message('assistant', '助手', { taskId: 't-1' }))
      // 目标不在列表 / 缺锚点 / 待送达：无可定位的历史边界，警告后拒绝
      await store.requestUserAction('rewind', message('user', '不在列表', { forkTargetId: 'p-x' }))
      await store.requestUserAction('rewind', anchorless)
      await store.requestUserAction('rewind', pendingOne)
      expect(discreteMessage.warning).toHaveBeenCalledWith(C().uiMessages.forkNoHistory)

      // 会话在途：忙守卫拒绝（列表窗无命令面，只有这一态）
      store.chatState = 'streaming'
      await store.requestUserAction('rewind', target)
      expect(discreteWarnThrottled).toHaveBeenCalledWith('chat-busy', C().uiMessages.aiMutexBusy)

      expect(globalAssistant.forkSession).not.toHaveBeenCalled()
      expect(store.messages.map(m => m.id)).toEqual([target.id, anchorless.id, pendingOne.id])
      expect(store.pendingImpact).toBeNull()
    })

    it('fork IPC 拒绝：错误 toast 且本地视图不动', async () => {
      setupInkmindMock({ forkSession: vi.fn().mockRejectedValue(new Error('目标消息无可回退锚点')) })
      const store = useGlobalAssistantStore()
      const first = message('user', '问一', { forkTargetId: 'p-1' })
      const second = message('user', '问二', { forkTargetId: 'p-2' })
      store.messages = [first, second]

      await store.requestUserAction('rewind', second)

      expect(store.messages.map(m => m.id)).toEqual([first.id, second.id])
      expect(store.prefillRequest).toBeNull()
      expect(discreteMessage.error).toHaveBeenCalledWith('目标消息无可回退锚点')
    })

    it('planDiscardedFiles：范围与条数、逆时间执行序（同消息内逆序）、按路径聚合（首次出现序）', async () => {
      setupInkmindMock()
      const store = useGlobalAssistantStore()
      const m1 = message('user', '问一', { forkTargetId: 'p-1' })
      const m2 = message('assistant', '答一', {
        taskId: 't-1',
        fileChanges: [fileChange('v-a1', '正文/0001-开端.txt', 10, 1), fileChange('v-b', '设计/角色设计/林霄.md', 2, 0)],
      })
      const m3 = message('user', '问二', { forkTargetId: 'p-2' })
      const m4 = message('assistant', '答二', {
        taskId: 't-2',
        fileChanges: [fileChange('v-a2', '正文/0001-开端.txt', 5, 3)],
      })
      store.messages = [m1, m2, m3, m4]

      const plan = store.planDiscardedFiles(m1)

      expect(plan.messageCount).toBe(4)
      expect(plan.entries.map(entry => entry.versionId)).toEqual(['v-a2', 'v-b', 'v-a1'])
      expect(plan.files).toEqual([
        { path: '正文/0001-开端.txt', added: 15, removed: 4 },
        { path: '设计/角色设计/林霄.md', added: 2, removed: 0 },
      ])
      expect(store.planDiscardedFiles(m3).messageCount).toBe(2)
      expect(store.planDiscardedFiles(message('user', '不在列表'))).toEqual({ messageCount: 0, entries: [], files: [] })
    })

    it('文件影响面板：有版本化写入 → 挂起且不截断；面板独占；取消零副作用', async () => {
      const { globalAssistant } = setupInkmindMock({ forkSession: vi.fn().mockResolvedValue({ success: true }) })
      const store = useGlobalAssistantStore()
      const first = message('user', '问一', { forkTargetId: 'p-1' })
      const answer = message('assistant', '答一', { taskId: 't-1', fileChanges: [fileChange('v-1', '正文/0001-开端.txt', 120, 8)] })
      store.messages = [first, answer]

      await store.requestUserAction('rewind', first)

      expect(store.pendingImpact?.kind).toBe('rewind')
      expect(store.pendingImpact?.plan.files).toEqual([{ path: '正文/0001-开端.txt', added: 120, removed: 8 }])
      expect(globalAssistant.forkSession).not.toHaveBeenCalled()
      expect(store.messages).toHaveLength(2)
      // 面板独占：第二次动作请求被忽略（不覆盖挂起项）
      await store.requestUserAction('edit', first, '新文本')
      expect(store.pendingImpact?.kind).toBe('rewind')

      store.cancelPendingImpact()

      expect(store.pendingImpact).toBeNull()
      expect(globalAssistant.forkSession).not.toHaveBeenCalled()
      expect(store.messages.map(m => m.id)).toEqual([first.id, answer.id])
      expect(store.actionInFlight).toBe(false)
    })

    it('面板确认（回滚）：执行器收到逆序 entries → 动作执行（执行期间 actionInFlight 为真）', async () => {
      let inFlightDuringFork: boolean | null = null
      const forkSession = vi.fn(async () => {
        inFlightDuringFork = store.actionInFlight
        return { success: true, boundary: -1 }
      })
      const executor = vi.fn().mockResolvedValue(true)
      const { globalAssistant } = setupInkmindMock({ forkSession })
      const store = useGlobalAssistantStore()
      store.setFileRollbackExecutor(executor)
      expect(store.fileRollbackAvailable).toBe(true)
      const first = message('user', '问一', { forkTargetId: 'p-1' })
      const answer = message('assistant', '答一', {
        taskId: 't-1',
        fileChanges: [fileChange('v-1', '正文/0001-开端.txt', 3, 1), fileChange('v-2', '总纲/总纲.md', 1, 0)],
      })
      store.messages = [first, answer]

      await store.requestUserAction('rewind', first)
      await store.resolvePendingImpact(true)

      expect(executor).toHaveBeenCalledWith([
        { versionId: 'v-2', filePath: '总纲/总纲.md', addedLines: 1, removedLines: 0 },
        { versionId: 'v-1', filePath: '正文/0001-开端.txt', addedLines: 3, removedLines: 1 },
      ])
      expect(inFlightDuringFork).toBe(true)
      expect(store.messages).toEqual([])
      expect(store.prefillRequest?.text).toBe('问一')
      expect(store.pendingImpact).toBeNull()
      expect(store.actionInFlight).toBe(false)
      expect(discreteMessage.info).not.toHaveBeenCalled()
      expect(globalAssistant.forkSession).toHaveBeenCalled()
    })

    it('面板确认（保留文件）：不调用执行器 + impactKeptFiles 提示 + 动作照常执行', async () => {
      const executor = vi.fn().mockResolvedValue(true)
      const { globalAssistant } = setupInkmindMock({ forkSession: vi.fn().mockResolvedValue({ success: true, boundary: -1 }) })
      const store = useGlobalAssistantStore()
      store.setFileRollbackExecutor(executor)
      const first = message('user', '问一', { forkTargetId: 'p-1' })
      const answer = message('assistant', '答一', { taskId: 't-1', fileChanges: [fileChange('v-1', '正文/1.txt', 2, 1)] })
      store.messages = [first, answer]

      await store.requestUserAction('rewind', first)
      await store.resolvePendingImpact(false)

      expect(executor).not.toHaveBeenCalled()
      expect(globalAssistant.forkSession).toHaveBeenCalled()
      expect(discreteMessage.info).toHaveBeenCalledWith(
        C().ui.chatMessageActions.impactKeptFiles.replaceAll('{files}', '1'),
      )
    })

    it('回滚执行器异常 / 部分失败：动作仍执行（独立结算）', async () => {
      const throwing = vi.fn().mockRejectedValue(new Error('回滚通道断开'))
      const { globalAssistant } = setupInkmindMock({ forkSession: vi.fn().mockResolvedValue({ success: true, boundary: -1 }) })
      const store = useGlobalAssistantStore()
      store.setFileRollbackExecutor(throwing)
      const first = message('user', '问一', { forkTargetId: 'p-1' })
      const answer = message('assistant', '答一', { taskId: 't-1', fileChanges: [fileChange('v-1', '正文/1.txt')] })
      store.messages = [first, answer]

      await store.requestUserAction('rewind', first)
      await store.resolvePendingImpact(true)

      expect(discreteMessage.error).toHaveBeenCalledWith('文件回滚失败：回滚通道断开')
      expect(globalAssistant.forkSession).toHaveBeenCalledTimes(1)

      // 部分失败（返回 false）：留痕 + 动作仍执行，不误报保留提示
      vi.clearAllMocks()
      const partial = vi.fn().mockResolvedValue(false)
      store.setFileRollbackExecutor(partial)
      store.messages = [
        message('user', '再问', { forkTargetId: 'p-9' }),
        message('assistant', '再答', { taskId: 't-9', fileChanges: [fileChange('v-9', '正文/2.txt')] }),
      ]
      await store.requestUserAction('rewind', store.messages[0])
      await store.resolvePendingImpact(true)

      expect(console.warn).toHaveBeenCalledWith('[global-assistant] 文件回滚部分失败，继续执行对话动作')
      expect(discreteMessage.info).not.toHaveBeenCalled()
      expect(globalAssistant.forkSession).toHaveBeenCalled()
    })

    it('无回滚执行器时选择回滚：按保留处理并留痕 + impactKeptFiles', async () => {
      const { globalAssistant } = setupInkmindMock({ forkSession: vi.fn().mockResolvedValue({ success: true, boundary: -1 }) })
      const store = useGlobalAssistantStore()
      const first = message('user', '问一', { forkTargetId: 'p-1' })
      const answer = message('assistant', '答一', { taskId: 't-1', fileChanges: [fileChange('v-1', '正文/1.txt')] })
      store.messages = [first, answer]

      await store.requestUserAction('rewind', first)
      await store.resolvePendingImpact(true)

      expect(store.fileRollbackAvailable).toBe(false)
      expect(console.warn).toHaveBeenCalledWith('[global-assistant] 未注册文件回滚执行器，按保留文件处理')
      expect(discreteMessage.info).toHaveBeenCalledWith(
        C().ui.chatMessageActions.impactKeptFiles.replaceAll('{files}', '1'),
      )
      expect(globalAssistant.forkSession).toHaveBeenCalled()
    })

    it('resolvePendingImpact：无挂起项时为 no-op；setFileRollbackExecutor 置 null 清除可用位', async () => {
      setupInkmindMock()
      const store = useGlobalAssistantStore()
      await store.resolvePendingImpact(true)
      expect(store.actionInFlight).toBe(false)

      const executor = vi.fn().mockResolvedValue(true)
      store.setFileRollbackExecutor(executor)
      expect(store.fileRollbackAvailable).toBe(true)
      store.setFileRollbackExecutor(null)
      expect(store.fileRollbackAvailable).toBe(false)
    })

    it('actionBlocked：执行期间为真；会话在途同样为真', async () => {
      let blockedDuringExec: boolean | null = null
      const executor = vi.fn(async () => {
        blockedDuringExec = store.actionBlocked
        return true
      })
      const { globalAssistant } = setupInkmindMock({ forkSession: vi.fn().mockResolvedValue({ success: true, boundary: -1 }) })
      const store = useGlobalAssistantStore()
      expect(store.actionBlocked).toBe(false)

      store.setFileRollbackExecutor(executor)
      const first = message('user', '问一', { forkTargetId: 'p-1' })
      const answer = message('assistant', '答一', { taskId: 't-1', fileChanges: [fileChange('v-1', '正文/1.txt')] })
      store.messages = [first, answer]
      await store.requestUserAction('rewind', first)
      await store.resolvePendingImpact(true)
      expect(blockedDuringExec).toBe(true)
      expect(store.actionBlocked).toBe(false)

      store.chatState = 'streaming'
      expect(store.actionBlocked).toBe(true)
      expect(globalAssistant.forkSession).toHaveBeenCalled()
    })

    it('会话切换（newSession / switchHistorySession）清空挂起面板', async () => {
      setupInkmindMock()
      const store = useGlobalAssistantStore()
      await store.loadAgents()

      function seedPending(): Promise<void> {
        const first = message('user', '问一', { forkTargetId: 'p-1' })
        const answer = message('assistant', '答一', { taskId: 't-1', fileChanges: [fileChange('v-1', '正文/1.txt')] })
        store.messages = [first, answer]
        return store.requestUserAction('rewind', first)
      }

      // newSession：轮换会话即换对话现场
      await seedPending()
      expect(store.pendingImpact).not.toBeNull()
      await store.newSession()
      expect(store.pendingImpact).toBeNull()

      // switchHistorySession：先沉淀一条历史条目再切回去
      store.messages = [message('user', '要沉淀的对话')]
      await nextTick()
      store.flushPersistTranscript()
      const historyId = store.sessionId
      await store.newSession()
      store.openHistory()
      await seedPending()
      expect(store.pendingImpact).not.toBeNull()
      await store.switchHistorySession(historyId)
      expect(store.pendingImpact).toBeNull()
    })
  })
})

describe('globalAssistant store · 消息操作在途发送闸门', () => {
  it('动作执行中（回退/编辑/重新生成/文件回滚）外部发送被拒且不发起 IPC', async () => {
    const { globalAssistant } = setupInkmindMock()
    stubLocalStorage('miss')
    setActivePinia(createPinia())
    const store = useGlobalAssistantStore()
    await store.loadAgents()
    store.actionInFlight = true
    try {
      await expect(store.sendMessage('动作进行中的新消息')).resolves.toBe(false)
      expect(globalAssistant.chat).not.toHaveBeenCalled()
    } finally {
      store.actionInFlight = false
    }
  })
})
