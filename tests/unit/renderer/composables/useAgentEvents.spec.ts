import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { useAgentEvents } from '@/renderer/composables/useAgentEvents'
import type { WorkspaceAgentEventHandlers } from '@/renderer/composables/useAgentEvents'

/** Remover function returned by each IPC subscription */
type Remover = () => void

/** Mock state for window.inkmind subscriptions */
interface InkmindMock {
  removers: Record<string, Remover>
  subscriptions: Record<string, (payload: unknown) => void>
  editorMock: {
    onTreeChanged: (handler: (payload: unknown) => void) => Remover
  }
  agentMock: {
    onTextDelta: (handler: (payload: unknown) => void) => Remover
    onReasoning: (handler: (payload: unknown) => void) => Remover
    onToolEvent: (handler: (payload: unknown) => void) => Remover
    onDone: (handler: (payload: unknown) => void) => Remover
    onError: (handler: (payload: unknown) => void) => Remover
    onContextUsage: (handler: (payload: unknown) => void) => Remover
    onFileChange: (handler: (payload: unknown) => void) => Remover
    onSubSessionEvent: (handler: (payload: unknown) => void) => Remover
    onCompaction: (handler: (payload: unknown) => void) => Remover
    onPendingDelivered: (handler: (payload: unknown) => void) => Remover
    onPendingCancelled: (handler: (payload: unknown) => void) => Remover
    onSessionPruned: (handler: (payload: unknown) => void) => Remover
  }
  /** 已退役的 agent 事件通道：桩仍挂在 agent 命名空间上（生产侧 IPC 频道同在 agent 域），
   *  用于钉住「事件流不再订阅它们」——只列不进 AGENT_CHANNELS */
  retiredAgentMock: {
    onProposalCreated: (handler: (payload: unknown) => void) => Remover
  }
  /** 实际挂到 window.inkmind.agent 上的对象（活通道 + 已退役通道）：
   *  通道形态漂移用例须在「桥真正读到的那份」上删键，故单列一份引用 */
  agentStub: Record<string, unknown>
}

/** 全部 IPC 事件通道清单：订阅/清理/重订断言共用，实现侧增删通道时仅需同步此处 */
const EDITOR_CHANNELS: ReadonlyArray<keyof InkmindMock['editorMock']> = ['onTreeChanged']
const AGENT_CHANNELS: ReadonlyArray<keyof InkmindMock['agentMock']> = [
  'onTextDelta', 'onReasoning', 'onToolEvent', 'onDone', 'onError',
  'onContextUsage', 'onFileChange',
  'onSubSessionEvent', 'onCompaction', 'onPendingDelivered', 'onPendingCancelled', 'onSessionPruned',
]

/** 文件日志桩：事件桥的降级留痕只走文件日志（e2e 渲染进程控制台红线：不经 console.error） */
const logWrite = vi.fn().mockResolvedValue(undefined)

/** Set up window.inkmind mock with per-subscription remover tracking */
function setupInkmindMock(): InkmindMock {
  const removers: Record<string, Remover> = {}
  const subscriptions: Record<string, (payload: unknown) => void> = {}

  function createSub(name: string) {
    const fn = vi.fn((handler: (payload: unknown) => void) => {
      subscriptions[name] = handler
      const remover = vi.fn(() => {})
      removers[name] = remover
      return remover
    })
    return fn
  }

  const editorMock = {
    onTreeChanged: createSub('onTreeChanged'),
  } satisfies InkmindMock['editorMock']

  const agentMock = {
    onTextDelta: createSub('onTextDelta'),
    onReasoning: createSub('onReasoning'),
    onToolEvent: createSub('onToolEvent'),
    onDone: createSub('onDone'),
    onError: createSub('onError'),
    onContextUsage: createSub('onContextUsage'),
    onFileChange: createSub('onFileChange'),
    onSubSessionEvent: createSub('onSubSessionEvent'),
    onCompaction: createSub('onCompaction'),
    onPendingDelivered: createSub('onPendingDelivered'),
    onPendingCancelled: createSub('onPendingCancelled'),
    onSessionPruned: createSub('onSessionPruned'),
  } satisfies InkmindMock['agentMock']

  const retiredAgentMock = {
    onProposalCreated: createSub('onProposalCreated'),
  } satisfies InkmindMock['retiredAgentMock']

  const agentStub: Record<string, unknown> = { ...agentMock, ...retiredAgentMock }

  vi.stubGlobal('window', {
    inkmind: { editor: editorMock, agent: agentStub, log: { write: logWrite } },
  })

  return { removers, subscriptions, editorMock, agentMock, retiredAgentMock, agentStub }
}

/** Create a fresh handlers spy object */
function createHandlers(): WorkspaceAgentEventHandlers {
  return {
    onTreeChanged: vi.fn(),
    onTextDelta: vi.fn(),
    onReasoning: vi.fn(),
    onToolEvent: vi.fn(),
    onDone: vi.fn(),
    onError: vi.fn(),
    onContextUsage: vi.fn(),
    onFileChange: vi.fn(),
    onSubSessionEvent: vi.fn(),
    onCompaction: vi.fn(),
    onPendingDelivered: vi.fn(),
    onPendingCancelled: vi.fn(),
    onSessionPruned: vi.fn(),
  }
}

describe('useAgentEvents', () => {
  let mocks: InkmindMock
  let handlers: WorkspaceAgentEventHandlers

  beforeEach(() => {
    mocks = setupInkmindMock()
    handlers = createHandlers()
    logWrite.mockClear()
  })

  // vitest.config 未开启 unstubGlobals：显式还原，防止桩 window 泄漏到同 worker 后续文件
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  // ——— default aiProgress state ———

  it('has default aiProgress with all zeros', () => {
    const bridge = useAgentEvents(handlers)
    expect(bridge.aiProgress).toEqual({ chars: 0, tools: 0, currentTool: '' })
  })

  // ——— aiProgressText ———

  it('aiProgressText is empty when all values are zero/empty', () => {
    const bridge = useAgentEvents(handlers)
    expect(bridge.aiProgressText.value).toBe('')
  })

  it('aiProgressText shows chars when chars > 0', () => {
    const bridge = useAgentEvents(handlers)
    bridge.aiProgress.chars = 42
    expect(bridge.aiProgressText.value).toBe('已输出 42 字')
  })

  it('aiProgressText shows tools when tools > 0', () => {
    const bridge = useAgentEvents(handlers)
    bridge.aiProgress.tools = 3
    expect(bridge.aiProgressText.value).toBe('已执行 3 次工具调用')
  })

  it('aiProgressText shows currentTool when set', () => {
    const bridge = useAgentEvents(handlers)
    bridge.aiProgress.currentTool = 'read'
    expect(bridge.aiProgressText.value).toBe('当前：read')
  })

  it('aiProgressText combines all three values', () => {
    const bridge = useAgentEvents(handlers)
    bridge.aiProgress.chars = 100
    bridge.aiProgress.tools = 5
    bridge.aiProgress.currentTool = 'write'
    expect(bridge.aiProgressText.value).toBe('已输出 100 字 · 已执行 5 次工具调用 · 当前：write')
  })

  // ——— noteChars ———

  it('noteChars 以累计值直接覆盖字数进度', () => {
    const bridge = useAgentEvents(handlers)
    bridge.aiProgress.chars = 17

    bridge.noteChars(100)
    expect(bridge.aiProgress.chars).toBe(100)

    // 覆盖语义（非累加）：cumulativeOffset 是累计值
    bridge.noteChars(42)
    expect(bridge.aiProgress.chars).toBe(42)
  })

  it('noteChars 不触碰工具计数与当前工具', () => {
    const bridge = useAgentEvents(handlers)
    bridge.noteToolStart('read')

    bridge.noteChars(10)

    expect(bridge.aiProgress.tools).toBe(1)
    expect(bridge.aiProgress.currentTool).toBe('read')
  })

  it('noteChars 忽略非法值（负数/NaN/Infinity）：进度不被异常载荷污染', () => {
    const bridge = useAgentEvents(handlers)
    bridge.noteChars(120)
    bridge.noteChars(-1)
    expect(bridge.aiProgress.chars).toBe(120)
    bridge.noteChars(Number.NaN)
    expect(bridge.aiProgress.chars).toBe(120)
    bridge.noteChars(Number.POSITIVE_INFINITY)
    expect(bridge.aiProgress.chars).toBe(120)
    bridge.noteChars(0)
    expect(bridge.aiProgress.chars).toBe(0)
  })

  // ——— start ———

  it('start subscribes to all editor and agent events', () => {
    const bridge = useAgentEvents(handlers)
    bridge.start()

    for (const name of EDITOR_CHANNELS) {
      expect(mocks.editorMock[name]).toHaveBeenCalledTimes(1)
    }
    for (const name of AGENT_CHANNELS) {
      expect(mocks.agentMock[name]).toHaveBeenCalledTimes(1)
    }
  })

  it('start clears previous subscriptions before re-subscribing', () => {
    const bridge = useAgentEvents(handlers)
    bridge.start()

    // Capture the first set of removers
    const firstRemovers = { ...mocks.removers }

    // Re-setup mocks so new subscriptions produce new removers
    const secondMocks = setupInkmindMock()
    bridge.start()

    // First removers should have been called
    for (const name of [...EDITOR_CHANNELS, ...AGENT_CHANNELS]) {
      expect(firstRemovers[name]).toHaveBeenCalledTimes(1)
    }

    // 「先清后订」的后半段：新 mock 的每个订阅函数也应各被调用一次
    //（若实现退化为「只清不订」，以下断言将失败）
    for (const name of EDITOR_CHANNELS) {
      expect(secondMocks.editorMock[name]).toHaveBeenCalledTimes(1)
    }
    for (const name of AGENT_CHANNELS) {
      expect(secondMocks.agentMock[name]).toHaveBeenCalledTimes(1)
    }
  })

  // ——— textDelta event ———

  it('textDelta event calls the handler without touching chars（C16：进度由宿主分流后更新）', () => {
    const bridge = useAgentEvents(handlers)
    bridge.start()

    const payload = { taskId: 't1', delta: 'hello', cumulativeOffset: 42 }
    mocks.subscriptions.onTextDelta(payload)

    // 桥接层无批量/打字机/浮窗分流信息，chars 一律由宿主（EditorLayout.handleTextDelta）
    // 在分流之后更新——桥接层不得累加，否则后台任务输出被误报为当前对话进度
    expect(bridge.aiProgress.chars).toBe(0)
    expect(handlers.onTextDelta).toHaveBeenCalledWith(payload)
  })

  // ——— contextUsage event ———

  it('contextUsage event calls the handler unchanged', () => {
    const bridge = useAgentEvents(handlers)
    bridge.start()

    const payload = { taskId: 't1', contextWindow: 128000, inputTokens: 3200, cacheReadTokens: 800 }
    mocks.subscriptions.onContextUsage(payload)

    expect(handlers.onContextUsage).toHaveBeenCalledWith(payload)
  })

  // ——— compaction event（上下文压缩检查点） ———

  it('compaction 事件原样转发（官方 compaction/summary 投影，不改写字段）', () => {
    const bridge = useAgentEvents(handlers)
    bridge.start()

    const payload = {
      sessionId: 's1',
      taskId: 't1',
      compactionId: 'c1',
      shadowedCount: 3,
      shadowedTokens: 1200,
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    }
    mocks.subscriptions.onCompaction(payload)

    expect(handlers.onCompaction).toHaveBeenCalledWith(payload)
  })

  // ——— sessionPruned event（持久会话修剪） ———

  it('sessionPruned 事件原样转发（历史上下文已释放，渲染层据此提示）', () => {
    const bridge = useAgentEvents(handlers)
    bridge.start()

    const payload = { novelId: 'nv-1', sessionId: 's1', reason: 'history-discard' }
    mocks.subscriptions.onSessionPruned(payload)

    expect(handlers.onSessionPruned).toHaveBeenCalledWith(payload)
  })

  // ——— toolEvent ———

  it('toolEvent 只转发宿主分流，进度计数改由 noteToolStart/noteToolEnd 承担', () => {
    // 进度文本绑定全局任务条：聊天/浮窗/批量任务的工具事件不得在桥内无条件累加，
    // 由宿主分流后调用 note* 计入
    const bridge = useAgentEvents(handlers)
    bridge.start()

    const startPayload = { taskId: 't1', tool: 'read', phase: 'start' as const }
    const endPayload = { taskId: 't1', tool: 'read', phase: 'end' as const }
    mocks.subscriptions.onToolEvent(startPayload)
    mocks.subscriptions.onToolEvent(endPayload)

    expect(bridge.aiProgress.tools).toBe(0)
    expect(bridge.aiProgress.currentTool).toBe('')
    expect(handlers.onToolEvent).toHaveBeenCalledWith(startPayload)
    expect(handlers.onToolEvent).toHaveBeenCalledWith(endPayload)
  })

  it('noteToolStart 计入工具数并置当前工具，noteToolEnd 按实例计数回退', () => {
    const bridge = useAgentEvents(handlers)
    bridge.start()

    bridge.noteToolStart('read')
    bridge.noteToolStart('write')
    expect(bridge.aiProgress.tools).toBe(2)
    expect(bridge.aiProgress.currentTool).toBe('write')

    // 并发工具序列：先启动的 read 未结束，后启动的 write 先结束——
    // currentTool 回退到最近仍在运行的 read（而非直接清空）
    bridge.noteToolEnd('write')
    expect(bridge.aiProgress.currentTool).toBe('read')
    bridge.noteToolEnd('read')
    expect(bridge.aiProgress.currentTool).toBe('')
  })

  it('noteToolStart 重复 callId 幂等（重放同一调用不重复计数）', () => {
    const bridge = useAgentEvents(handlers)
    bridge.noteToolStart('read', 'call-1')
    bridge.noteToolStart('read', 'call-1')
    expect(bridge.aiProgress.tools).toBe(1)
    expect(bridge.aiProgress.currentTool).toBe('read')
    bridge.noteToolEnd('read', 'call-1')
    expect(bridge.aiProgress.currentTool).toBe('')
  })

  it('noteToolEnd 携带 callId：同名并发工具按实例精确出队（不影响同名另一实例）', () => {
    const bridge = useAgentEvents(handlers)
    bridge.noteToolStart('read', 'call-1')
    bridge.noteToolStart('read', 'call-2')
    expect(bridge.aiProgress.tools).toBe(2)
    // callId 精确命中：先启动的 call-1 结束 → 回退到仍在运行的 call-2
    bridge.noteToolEnd('read', 'call-1')
    expect(bridge.aiProgress.currentTool).toBe('read')
    bridge.noteToolEnd('read', 'call-2')
    expect(bridge.aiProgress.currentTool).toBe('')
  })

  it('noteToolEnd 无 callId：按工具名出队最后一个同名实例；未知工具名为空操作', () => {
    const bridge = useAgentEvents(handlers)
    bridge.noteToolStart('read')
    bridge.noteToolStart('read')
    // tools 是本回合累计调用数（只由 resetProgress 归零），noteToolEnd 不回减
    expect(bridge.aiProgress.tools).toBe(2)
    bridge.noteToolEnd('read')
    expect(bridge.aiProgress.tools).toBe(2)
    expect(bridge.aiProgress.currentTool).toBe('read')
    // 未登记的工具名不改变当前工具（迟到 tool-end 不得清空真实进度）
    bridge.noteToolEnd('write')
    expect(bridge.aiProgress.currentTool).toBe('read')
  })

  it('noteToolEnd 携带未知 callId：视为未命中，不误出队同名其它实例', () => {
    const bridge = useAgentEvents(handlers)
    bridge.noteToolStart('read', 'call-1')
    bridge.noteToolEnd('read', 'call-unknown')
    expect(bridge.aiProgress.tools).toBe(1)
    expect(bridge.aiProgress.currentTool).toBe('read')
  })

  // ——— done event ———

  it('done event calls handler and resets progress', () => {
    const bridge = useAgentEvents(handlers)
    bridge.start()
    // 播种进度必须在 start() 之后：start() 首行调用 stop()，内部会重置进度，
    // 之前播种会被清零，导致后续「重置」断言恒真。
    bridge.aiProgress.chars = 100
    bridge.aiProgress.tools = 5
    bridge.aiProgress.currentTool = 'write'

    const payload = { taskId: 't1', finishReason: 'stop' as const }
    mocks.subscriptions.onDone(payload)

    expect(handlers.onDone).toHaveBeenCalledWith(payload)
    expect(bridge.aiProgress.chars).toBe(0)
    expect(bridge.aiProgress.tools).toBe(0)
    expect(bridge.aiProgress.currentTool).toBe('')
  })

  // ——— error event ———

  it('error event calls handler and resets progress', () => {
    const bridge = useAgentEvents(handlers)
    bridge.start()
    bridge.aiProgress.chars = 100
    bridge.aiProgress.tools = 5
    bridge.aiProgress.currentTool = 'write'

    const payload = { taskId: 't1', error: { code: 'ERR', message: 'fail' } }
    mocks.subscriptions.onError(payload)

    expect(handlers.onError).toHaveBeenCalledWith(payload)
    expect(bridge.aiProgress.chars).toBe(0)
    expect(bridge.aiProgress.tools).toBe(0)
    expect(bridge.aiProgress.currentTool).toBe('')
  })

  // ——— stop ———

  it('stop calls all remover functions and resets progress', () => {
    const bridge = useAgentEvents(handlers)
    bridge.start()
    bridge.aiProgress.chars = 100
    bridge.aiProgress.tools = 5
    bridge.aiProgress.currentTool = 'write'

    bridge.stop()

    for (const name of [...EDITOR_CHANNELS, ...AGENT_CHANNELS]) {
      expect(mocks.removers[name]).toHaveBeenCalledTimes(1)
    }
    // stop 的另一半契约：重置进度
    expect(bridge.aiProgress.chars).toBe(0)
    expect(bridge.aiProgress.tools).toBe(0)
    expect(bridge.aiProgress.currentTool).toBe('')
  })

  // ——— preload 注入缺失的降级 ———

  it('window.inkmind 缺失时 start 写文件日志降级：不订阅不抛错', () => {
    // 覆盖非 Electron 环境/preload 加载失败：window 存在但无 inkmind 注入
    vi.stubGlobal('window', { inkmind: { log: { write: logWrite } } })
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const bridge = useAgentEvents(handlers)

    expect(() => bridge.start()).not.toThrow()
    expect(logWrite).toHaveBeenCalledWith('error', 'useAgentEvents API 不可用，事件订阅已跳过', 'use-agent-events')
    expect(consoleError).not.toHaveBeenCalled()
    // 降级即「不注册任何订阅」：mocks 的订阅函数一次都未被触碰
    for (const name of EDITOR_CHANNELS) {
      expect(mocks.editorMock[name]).not.toHaveBeenCalled()
    }
    for (const name of AGENT_CHANNELS) {
      expect(mocks.agentMock[name]).not.toHaveBeenCalled()
    }
    consoleError.mockRestore()
  })

  it('inkmind 只有 editor 没有 agent 时同样降级', () => {
    // 守卫为 agent && editor 双条件：任一缺失即降级（半注入状态不得部分订阅）
    vi.stubGlobal('window', { inkmind: { editor: mocks.editorMock, log: { write: logWrite } } })
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const bridge = useAgentEvents(handlers)

    bridge.start()
    expect(logWrite).toHaveBeenCalledTimes(1)
    expect(mocks.editorMock.onTreeChanged).not.toHaveBeenCalled()
    expect(consoleError).not.toHaveBeenCalled()
    consoleError.mockRestore()
  })

  // ——— 注册中途抛错的回滚 ———

  it('注册中某通道抛错：清理已注册订阅并写文件日志留痕，不 rethrow（即发即弃契约）', () => {
    // onReasoning 是第 3 个注册通道：此前 onTreeChanged/onTextDelta 已注册成功
    const failure = new Error('ipc channel broken')
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    ;(mocks.agentMock.onReasoning as unknown as Mock<(handler: (payload: unknown) => void) => Remover>).mockImplementation(() => { throw failure })
    const bridge = useAgentEvents(handlers)

    // start() 为即发即弃：同步 rethrow 会成为调用方 onMounted 的未捕获异常，降级为留痕
    expect(() => bridge.start()).not.toThrow()
    expect(logWrite).toHaveBeenCalledWith('error', 'useAgentEvents 事件订阅注册失败，已回滚全部监听: ipc channel broken', 'use-agent-events')
    expect(errorSpy).not.toHaveBeenCalled()
    errorSpy.mockRestore()
    // 抛错前已注册的 remover 必须全部被调用（stop() 清理），不留半订阅泄漏
    expect(mocks.removers.onTreeChanged).toHaveBeenCalledTimes(1)
    expect(mocks.removers.onTextDelta).toHaveBeenCalledTimes(1)
    // 抛错通道之后的订阅不再注册
    expect(mocks.agentMock.onDone).not.toHaveBeenCalled()
    expect(mocks.agentMock.onSubSessionEvent).not.toHaveBeenCalled()
    // stop 的另一半契约：进度归零
    expect(bridge.aiProgress.chars).toBe(0)
  })

  it('清理时某个 remover 抛错不中断其余清理', () => {
    const bridge = useAgentEvents(handlers)
    bridge.start()
    // remover 由订阅过程注入，故须在 start 之后再改写其行为
    ;(mocks.removers.onTreeChanged as unknown as Mock<() => void>).mockImplementation(() => { throw new Error('remover broken') })

    expect(() => bridge.stop()).not.toThrow()
    // 首个 remover 抛错后仍继续清理剩余通道
    expect(mocks.removers.onTreeChanged).toHaveBeenCalledTimes(1)
    expect(mocks.removers.onTextDelta).toHaveBeenCalledTimes(1)
    expect(mocks.removers.onSubSessionEvent).toHaveBeenCalledTimes(1)
  })

  // ——— 订阅接口形态漂移（preload 契约破损）———

  it('订阅接口非函数（IPC 契约漂移）：按「事件订阅接口不可用」回滚全部监听并留痕', () => {
    // 通道存在但不是函数：守卫层（非注册层）须拦住，
    // 错误文案与注册层失败区分开，便于区分「桥损坏」与「通道报错」
    const brokenChannel = 'onContextUsage'
    delete mocks.agentStub[brokenChannel]
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const bridge = useAgentEvents(handlers)

    expect(() => bridge.start()).not.toThrow()
    expect(logWrite).toHaveBeenCalledWith(
      'error',
      'useAgentEvents 事件订阅注册失败，已回滚全部监听: 事件订阅接口不可用',
      'use-agent-events',
    )
    expect(errorSpy).not.toHaveBeenCalled()
    errorSpy.mockRestore()
    // 守卫拦下即不执行该通道的订阅调用（无 remover 产生）；
    // 此前已注册的通道随 stop 全部清理，其后的通道不再注册
    // 前后段由通道表自身推导（不写死下标）：通道清单增删时断言自动跟随
    const registered = [...EDITOR_CHANNELS, ...AGENT_CHANNELS]
    const brokenIndex = registered.indexOf(brokenChannel)
    const before = registered.slice(0, brokenIndex)
    const after = AGENT_CHANNELS.filter(name => registered.indexOf(name) > brokenIndex)
    expect(mocks.removers[brokenChannel]).toBeUndefined()
    for (const name of before) expect(mocks.removers[name]).toHaveBeenCalledTimes(1)
    for (const name of after) expect(mocks.agentMock[name]).not.toHaveBeenCalled()
    expect(bridge.aiProgress.chars).toBe(0)
  })

  // ——— 审阅提案事件退役 ———

  it('已退役通道（提案创建）：事件流不订阅，处理器集合也不再承载回调', () => {
    const bridge = useAgentEvents(handlers)
    bridge.start()

    // 提案车道整条退役（写入车道收敛为 writeAgentFile 直写），事件流不得再订阅该通道
    expect(mocks.agentMock).not.toHaveProperty('onProposalCreated')
    expect(mocks.retiredAgentMock.onProposalCreated).not.toHaveBeenCalled()
    expect(mocks.removers.onProposalCreated).toBeUndefined()
    expect(handlers).not.toHaveProperty('onProposalCreated')

    bridge.stop()
  })

  // ——— 日志桥自身失败（异步拒绝）———

  it('日志桥自身拒绝：降级留痕吞掉失败，不产生未处理 rejection', async () => {
    // 留痕 promise 的 catch 必须吞掉日志桥自身的失败，否则桥损坏会连带
    // 在渲染进程产生未捕获 rejection
    logWrite.mockRejectedValueOnce(new Error('日志落盘失败'))
    vi.stubGlobal('window', { inkmind: { log: { write: logWrite } } })
    const bridge = useAgentEvents(handlers)

    expect(() => bridge.start()).not.toThrow()
    expect(logWrite).toHaveBeenCalledWith('error', 'useAgentEvents API 不可用，事件订阅已跳过', 'use-agent-events')
    await Promise.resolve()
    // 降级即「不注册任何订阅」
    for (const name of AGENT_CHANNELS) {
      expect(mocks.agentMock[name]).not.toHaveBeenCalled()
    }
  })

  // ——— 组件生命周期集成（L142：setup 内调用时挂 onUnmounted）———
  // 见 useAgentEvents-extra.spec.ts（jsdom 环境挂载真实组件验证卸载即 stop）
})