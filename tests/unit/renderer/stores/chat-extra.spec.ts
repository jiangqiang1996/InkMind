/**
 * chat store 补充分支测试
 *
 * 覆盖以下符号分支（行号易随源码演进漂移，故只引用符号名）:
 * loadSkillsForAgent、sendMessage（斜杠命令/fileScope/selectedText/
 * 会话失配中止/aiMode 互斥）、retryMessage、appendReasoning、appendToolEvent、
 * appendSubSessionEvent、markStreamingDone、markStreamingError、flushPendingEvents、
 * newSession、switchAgent（切代理保留上下文与 handoff 上送）、failureMessage
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { discreteMessage, discreteWarnThrottled } from '../../../../src/renderer/composables/discrete'
import { useAiModeStore } from '../../../../src/renderer/stores/aiMode'
import { useWritingStore } from '../../../../src/renderer/stores/writing'
import type { ChatMessage } from '../../../../src/shared/types'
import { C } from '../../../../src/shared/app-config'

// 互斥/中止提示文案（与被测 store 同源 defaults/constants.json uiMessages 段；setup 已填充出厂常量）
const AI_MUTEX_BUSY_MESSAGE = C().uiMessages.aiMutexBusy
const BATCH_RUNNING_ABORT_MESSAGE = C().uiMessages.batchRunningAbort

vi.mock('../../../../src/renderer/composables/discrete', () => ({
  discreteMessage: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn() },
  discreteWarnThrottled: vi.fn(),
}))

// overrides 覆盖 agent 命名空间内的任意方法桩，字段形状由各用例自定，故用宽松 unknown 值类型
async function freshChat(overrides: Record<string, unknown> = {}) {
  const inkmindMock = {
    agent: {
      list: vi.fn().mockResolvedValue({ agents: [{ agentId: 'novel-general', label: '通用代理', directory: null, trigger: 'manual' }] }),
      chat: vi.fn().mockResolvedValue({ kind: 'chat', taskId: 't1' }),
      switch: vi.fn().mockResolvedValue({ agentId: 'novel-writer', switched: true }),
      abort: vi.fn().mockResolvedValue({ aborted: true }),
      updatePending: vi.fn().mockResolvedValue({ ok: true }),
      newSession: vi.fn().mockResolvedValue({ rotated: true }),
      clearSession: vi.fn().mockImplementation(async (data: { sessionId?: string }) => ({ discarded: data.sessionId ? [data.sessionId] : [] })),
      effectiveModel: vi.fn().mockResolvedValue({ model: null }),
      ...overrides,
    },
    skills: {
      forAgent: vi.fn().mockResolvedValue({ skills: [{ id: 'novel-outline', name: '大纲', description: '' }] }),
    },
    workspace: {
      prepareContextSelection: vi.fn(async ({ paths }: { paths: string[] }) => ({ files: paths, skipped: [], selectionId: 'selection-1' })),
    },
    writing: {
      batchGenerate: vi.fn().mockResolvedValue({ taskId: 'batch-1', accepted: true }),
      onBatchProgress: vi.fn(() => () => {}),
      articleRewrite: vi.fn(),
    },
  }
  vi.stubGlobal('window', { inkmind: inkmindMock })
  const { useChatStore } = await import('../../../../src/renderer/stores/chat')
  const store = useChatStore()
  store.loadAgents()
  // 显式等待技能列表落定：loadSkillsForAgent 由 loadAgents 末尾 fire-and-forget 触发，
  // 斜杠命令用例依赖 parseSlashSkill 能读到 skillsForAgent，不等待则存在隐式时序依赖
  await vi.waitFor(() => {
    expect(store.agents.length).toBeGreaterThan(0)
    expect(store.currentAgent).not.toBeNull()
    expect(store.skillsForAgent.length).toBeGreaterThan(0)
  })
  return { store, inkmind: inkmindMock }
}

describe('chat store — 补充', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    // console spy 与 restoreAllMocks 生命周期对齐，避免 freshChat 内重复 spy 层层包装
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  // ── sendMessage 斜杠命令（官方 dsh-tool-skill 手势入口）────────────────
  it('sendMessage：斜杠命令命中技能，手势逐字保留（官方监听器据此注入正文）', async () => {
    const { store, inkmind } = await freshChat()
    await store.sendMessage('/novel-outline 写第三章大纲')
    expect(inkmind.agent.chat).toHaveBeenCalledWith(
      expect.objectContaining({ text: '/novel-outline 写第三章大纲' }),
    )
    expect(inkmind.agent.chat.mock.calls[0][0]).not.toHaveProperty('skillIds')
  })

  it('sendMessage：斜杠命令无参数时只发送手势本身', async () => {
    const { store, inkmind } = await freshChat()
    await store.sendMessage('/novel-outline')
    expect(inkmind.agent.chat).toHaveBeenCalledWith(
      expect.objectContaining({ text: '/novel-outline' }),
    )
  })

  it('sendMessage：斜杠命令不匹配任何技能时正常发送', async () => {
    const { store, inkmind } = await freshChat()
    await store.sendMessage('/nonexistent 参数')
    expect(inkmind.agent.chat).toHaveBeenCalledWith(
      expect.objectContaining({
        text: '/nonexistent 参数',
      }),
    )
    expect(inkmind.agent.chat.mock.calls[0][0]).not.toHaveProperty('skillIds')
  })

  it('sendMessage：斜杠命令大小写变体命中技能并归一为 manifest 精确 id', async () => {
    const { store, inkmind } = await freshChat()
    await store.sendMessage('/NOVEL-OUTLINE 写第三章大纲')
    expect(inkmind.agent.chat).toHaveBeenCalledWith(
      expect.objectContaining({ text: '/novel-outline 写第三章大纲' }),
    )
  })

  // ── sendMessage with fileScope ────────────────────────────────────────
  it('sendMessage：fileScope 先签发一次性票据，再只提交 selectionId', async () => {
    const { store, inkmind } = await freshChat()
    store.addFileScope([{ path: '正文/1.txt', source: 'workspace', kind: 'file', label: '1.txt' }])
    await store.sendMessage('改写这段')
    expect(inkmind.workspace.prepareContextSelection).toHaveBeenCalledWith({ paths: ['正文/1.txt'] })
    expect(inkmind.agent.chat).toHaveBeenCalledWith(
      expect.objectContaining({
        selectionId: 'selection-1',
      }),
    )
    expect(inkmind.agent.chat.mock.calls[0][0]).not.toHaveProperty('userContextFiles')
  })

  // ── sendMessage with selectedText ─────────────────────────────────────
  it('sendMessage：携带 selectedText 与 selectionRange', async () => {
    const { store, inkmind } = await freshChat()
    await store.sendMessage('改写', {
      actionType: 'rewrite',
      sourcePath: '正文/1.txt',
      selectedText: '选中文本',
      selectionRange: { startLine: 1, endLine: 3 },
    })
    expect(inkmind.agent.chat).toHaveBeenCalledWith(
      expect.objectContaining({
        selectedText: '选中文本',
        selectionRange: { startLine: 1, endLine: 3 },
      }),
    )
  })

  // ── sendMessage stale session abort ───────────────────────────────────
  it('sendMessage：chat 返回后 session 已变更则中止任务', async () => {
    const { store, inkmind } = await freshChat()
    // 在 chat 返回前轮换会话（sessionId 为内部状态，经 newSession 触发轮换）
    inkmind.agent.chat = vi.fn().mockImplementation(async () => {
      await store.newSession()
      return { kind: 'chat', taskId: 'stale-task', accepted: true }
    })
    await store.sendMessage('hi')
    expect(inkmind.agent.abort).toHaveBeenCalledWith({ taskId: 'stale-task' })
  })

  // ── sendMessage agentId 空守卫 ────────────────────────────────────────
  it('sendMessage：currentAgent 为 null 时不发送', async () => {
    const { store, inkmind } = await freshChat()
    store.currentAgent = null
    await store.sendMessage('hi')
    expect(inkmind.agent.chat).not.toHaveBeenCalled()
  })

  // ── sendMessage aiMode 互斥守卫 ───────────────────────────────────────
  it('sendMessage：其他面板模式占用中时拒绝发送并提示', async () => {
    const { store, inkmind } = await freshChat()
    const aiMode = useAiModeStore()
    // 模拟其他面板（悬浮助手）占用互斥槽位
    expect(aiMode.activate('assistant')).toBe(true)

    await store.sendMessage('hi')

    expect(inkmind.agent.chat).not.toHaveBeenCalled()
    expect(store.messages).toHaveLength(0)
    expect(discreteWarnThrottled).toHaveBeenCalledWith('aimode-busy', AI_MUTEX_BUSY_MESSAGE)

    // 释放后恢复正常发送
    aiMode.clear('assistant')
    await store.sendMessage('hi')
    expect(inkmind.agent.chat).toHaveBeenCalledTimes(1)
  })

  // ── sendMessage 运行中追加（插话/排队双通道） ────────────────────────
  it('sendMessage：流式期间再次发送默认插话，用户气泡标待插入、宿主轮状态不受影响', async () => {
    const { store, inkmind } = await freshChat()
    await store.sendMessage('第一条')
    expect(store.chatState).toBe('streaming')
    const ownerTaskId = store.activeTaskId

    // 输入框在流式期间不禁用（ChatInput），Enter 入口真实可达：第二次发送经主进程待送达分支（插话）
    inkmind.agent.chat.mockResolvedValue({ kind: 'chat', taskId: 'pending-1', accepted: true, pending: 'steer' })
    const accepted = await store.sendMessage('第二条')

    expect(accepted).toBe(true)
    expect(inkmind.agent.chat).toHaveBeenCalledTimes(2)
    // 宿主轮状态与互斥不动：插话消息留在消息流内标「待插入」，送达由推送清除
    expect(store.chatState).toBe('streaming')
    expect(store.activeTaskId).toBe(ownerTaskId)
    expect(store.messages).toHaveLength(3)
    expect(store.messages[2]).toMatchObject({ content: '第二条', role: 'user', pending: { id: 'pending-1', delivery: 'steer' } })
    expect(store.pendingQueue).toHaveLength(0)
    expect(discreteWarnThrottled).not.toHaveBeenCalledWith('chat-busy', expect.anything())
  })

  it('sendMessage：显式排队发送不进消息流，入排队区汇总条', async () => {
    const { store, inkmind } = await freshChat()
    await store.sendMessage('第一条')
    const ownerTaskId = store.activeTaskId

    inkmind.agent.chat.mockResolvedValue({ kind: 'chat', taskId: 'pending-2', accepted: true, pending: 'queue' })
    const accepted = await store.sendMessage('第二条', {}, undefined, false, 'queue')

    expect(accepted).toBe(true)
    expect(store.chatState).toBe('streaming')
    expect(store.activeTaskId).toBe(ownerTaskId)
    // 排队消息从消息流撤回，改入排队区
    expect(store.messages).toHaveLength(2)
    expect(store.pendingQueue).toHaveLength(1)
    expect(store.pendingQueue[0]).toMatchObject({ id: 'pending-2', text: '第二条' })
  })

  it('sendMessage：显式结束后发送不进消息流，入排队区并标 delivery=after', async () => {
    const { store, inkmind } = await freshChat()
    await store.sendMessage('第一条')
    const ownerTaskId = store.activeTaskId

    inkmind.agent.chat.mockResolvedValue({ kind: 'chat', taskId: 'pending-after', accepted: true, pending: 'after' })
    const accepted = await store.sendMessage('第二条', {}, undefined, false, 'after')

    expect(accepted).toBe(true)
    expect(store.chatState).toBe('streaming')
    expect(store.activeTaskId).toBe(ownerTaskId)
    expect(store.messages).toHaveLength(2)
    expect(store.pendingQueue).toHaveLength(1)
    expect(store.pendingQueue[0]).toMatchObject({ id: 'pending-after', text: '第二条', delivery: 'after' })
    expect(inkmind.agent.chat).toHaveBeenLastCalledWith(expect.objectContaining({ delivery: 'after' }))
  })

  it('sendMessage：响应到岸时宿主轮已收口（activeTaskId 空）——插话与排队都不把状态钉在 sending', async () => {
    const { store, inkmind } = await freshChat()
    await store.sendMessage('第一条')
    // 宿主轮在 IPC 往返期间收口：activeTaskId 清空、状态回 idle（模拟 markStreamingDone 的净效应）
    inkmind.agent.chat.mockImplementationOnce(async () => {
      store.activeTaskId = null
      store.chatState = 'idle'
      return { kind: 'chat', taskId: 'pending-late-1', accepted: true, pending: 'steer' }
    })
    const steerAccepted = await store.sendMessage('宿主轮后插话')

    expect(steerAccepted).toBe(true)
    // 无本地活动任务却回填 streaming 会让输入区永久显示中止钮；停在 sending 同理会挂全量中止钮
    expect(store.chatState).toBe('idle')
    // 插话仍按待插入徽标留在消息流内，等待送达推送驱动后续状态
    expect(store.messages.find(item => item.pending?.id === 'pending-late-1')).toBeTruthy()

    // 排队同口径：气泡撤回入队，状态回落 idle（此前会残留 sending，停止钮按全量中止语义误杀宿主任务）
    inkmind.agent.chat.mockImplementationOnce(async () => {
      store.activeTaskId = null
      store.chatState = 'idle'
      return { kind: 'chat', taskId: 'pending-late-2', accepted: true, pending: 'queue' }
    })
    const queueAccepted = await store.sendMessage('宿主轮后排队', {}, undefined, false, 'queue')

    expect(queueAccepted).toBe(true)
    expect(store.chatState).toBe('idle')
    expect(store.pendingQueue).toHaveLength(1)
    expect(store.pendingQueue[0]).toMatchObject({ id: 'pending-late-2', text: '宿主轮后排队' })
  })

  it('onPendingDelivered：插话送达按生效点穿插——该刻之前的执行记录定格完成段，气泡落到段间，续段承接后续输出', async () => {
    const { store, inkmind } = await freshChat()
    await store.sendMessage('第一条')
    const hostTaskId = store.activeTaskId
    // 宿主轮先产出可见内容（深度思考 + 正文），插话在此之后送达
    store.appendReasoning({ taskId: hostTaskId!, delta: '先想一想' })
    store.appendDelta('先答一半', hostTaskId!)

    inkmind.agent.chat.mockResolvedValueOnce({ kind: 'chat', taskId: 'pending-5', accepted: true, pending: 'steer' })
    await store.sendMessage('插话')
    const steerBubble = store.messages.find(item => item.pending?.id === 'pending-5')!
    expect(store.messages.map(item => item.role)).toEqual(['user', 'assistant', 'user'])

    store.onPendingDelivered({ pendingId: 'pending-5', asTurn: false, text: '插话', sessionId: store.sessionId })

    // 分段：完成段（原气泡、内容冻结在插话生效点）→ 插话气泡 → 在制续段（同 taskId）
    const roles = store.messages.map(item => `${item.role}:${item.streamState}`)
    expect(roles).toEqual(['user:done', 'assistant:done', 'user:done', 'assistant:streaming'])
    expect(store.messages[1].id).not.toBe(steerBubble.id)
    expect(store.messages[1].content).toBe('先答一半')
    expect(store.messages[2]).toBe(steerBubble)
    expect(store.messages[2].pending).toBeUndefined()
    expect(store.messages[3].taskId).toBe(hostTaskId)
    expect(store.messages[3].retryContext?.text).toBe('插话')

    // 后续流式事件只归在制续段：正文追加进续段，完成段不再增长
    store.appendDelta('再答后半', hostTaskId!)
    expect(store.messages[3].content).toBe('再答后半')
    expect(store.messages[1].content).toBe('先答一半')

    // 任务收口只定格续段；宿主轮没有空产出误报
    expect(store.markStreamingDone(hostTaskId!)).toBe(true)
    expect(store.messages.map(item => item.streamState)).toEqual(['done', 'done', 'done', 'done'])
  })

  it('onPendingDelivered：插话送达时宿主轮尚无可见产出——不建空段，气泡直接置于在制消息之前', async () => {
    const { store, inkmind } = await freshChat()
    await store.sendMessage('第一条')
    const hostTaskId = store.activeTaskId
    inkmind.agent.chat.mockResolvedValueOnce({ kind: 'chat', taskId: 'pending-6', accepted: true, pending: 'steer' })
    await store.sendMessage('插话')

    store.onPendingDelivered({ pendingId: 'pending-6', asTurn: false, text: '插话', sessionId: store.sessionId })

    // 无可见产出不切段：用户气泡前移到在制助手消息之前，整轮输出仍排在它后面
    expect(store.messages.map(item => `${item.role}:${item.streamState}`)).toEqual(['user:done', 'user:done', 'assistant:streaming'])
    expect(store.messages[2].taskId).toBe(hostTaskId)
    store.appendDelta('首轮唯一回复', hostTaskId!)
    expect(store.messages[2].content).toBe('首轮唯一回复')
  })

  it('markStreamingDone：插话分段后续段零产出——删除空续段，不误报「未收到 AI 回复内容」', async () => {
    const { store, inkmind } = await freshChat()
    await store.sendMessage('第一条')
    const hostTaskId = store.activeTaskId
    store.appendDelta('宿主轮已有回复', hostTaskId!)
    inkmind.agent.chat.mockResolvedValueOnce({ kind: 'chat', taskId: 'pending-7', accepted: true, pending: 'steer' })
    await store.sendMessage('插话')
    store.onPendingDelivered({ pendingId: 'pending-7', asTurn: false, text: '插话', sessionId: store.sessionId })
    expect(store.messages).toHaveLength(4)

    // 模型对插话只字未回即收尾：空续段被删除，失败语义归任务整体
    expect(store.markStreamingDone(hostTaskId!)).toBe(true)
    expect(store.messages).toHaveLength(3)
    expect(store.messages.at(-1)).toMatchObject({ role: 'user', content: '插话' })
    expect(store.messages.some(item => item.streamState === 'error')).toBe(false)
  })

  it('onPendingDelivered：排队送达物化 user+assistant 气泡并接续流式；插话送达清徽标', async () => {
    const { store, inkmind } = await freshChat()
    await store.sendMessage('第一条')
    inkmind.agent.chat.mockResolvedValueOnce({ kind: 'chat', taskId: 'pending-3', accepted: true, pending: 'steer' })
    await store.sendMessage('插话')
    expect(store.messages[2].pending).toBeDefined()

    // 插话被模型认领：仅清徽标，不新起气泡（输出并入当前轮）
    store.onPendingDelivered({ pendingId: 'pending-3', asTurn: false, text: '插话', sessionId: store.sessionId })
    expect(store.messages[2].pending).toBeUndefined()
    expect(store.messages).toHaveLength(3)

    // 排队送达：物化为正式轮（user + assistant 占位），活动任务切到该轮任务 id；
    // 宿主任务仍持互斥时同模式换轮必须同步登记 aiMode（先释放再登记）
    inkmind.agent.chat.mockResolvedValueOnce({ kind: 'chat', taskId: 'pending-4', accepted: true, pending: 'queue' })
    await store.sendMessage('排队', {}, undefined, false, 'queue')
    expect(store.pendingQueue).toHaveLength(1)
    store.onPendingDelivered({ pendingId: 'pending-4', asTurn: true, taskId: 'task-4', text: '排队', sessionId: store.sessionId })
    expect(store.pendingQueue).toHaveLength(0)
    expect(store.activeTaskId).toBe('task-4')
    expect(store.chatState).toBe('streaming')
    expect(store.messages.at(-1)).toMatchObject({ role: 'assistant', taskId: 'task-4', streamState: 'streaming' })
    // 换轮登记后的 aiMode 归属该轮：DONE 能收口释放互斥，跨模式可再占用
    const aiMode = useAiModeStore()
    expect(aiMode.taskId).toBe('task-4')
    store.markStreamingDone('task-4')
    expect(aiMode.taskId).toBeNull()
    expect(aiMode.activeMode).toBeNull()
    expect(aiMode.activate('batch')).toBe(true)
  })

  it('updatePending：改为排队把插话移入排队区；撤回删除气泡或排队条目', async () => {
    const { store, inkmind } = await freshChat()
    await store.sendMessage('第一条')
    inkmind.agent.chat.mockResolvedValueOnce({ kind: 'chat', taskId: 'pending-5', accepted: true, pending: 'steer' })
    await store.sendMessage('插话')
    inkmind.agent.updatePending.mockResolvedValueOnce({ ok: true })

    await store.updatePending('pending-5', 'demote')
    expect(store.messages.some(message => message.pending?.id === 'pending-5')).toBe(false)
    expect(store.pendingQueue[0]).toMatchObject({ id: 'pending-5', text: '插话' })

    inkmind.agent.updatePending.mockResolvedValueOnce({ ok: true })
    await store.updatePending('pending-5', 'cancel')
    expect(store.pendingQueue).toHaveLength(0)
  })

  it('sendMessage：排队被拒（主进程抛错）推失败气泡且不把宿主轮翻成 error', async () => {
    const { store, inkmind } = await freshChat()
    await store.sendMessage('第一条')
    inkmind.agent.chat.mockRejectedValueOnce(new Error('队列已满'))

    await store.sendMessage('第二条')

    expect(store.chatState).toBe('streaming')
    expect(store.messages.at(-1)).toMatchObject({ streamState: 'error' })
  })

  it('abortChat：sending 窗口期无任务时全量中止并转 aborted', async () => {
    const { store, inkmind } = await freshChat()
    store.chatState = 'sending'

    await store.abortChat()

    // 不带 taskId 的全量中止：停止按钮在 IPC 受理前也应真正取消在途请求
    expect(inkmind.agent.abort).toHaveBeenCalledWith({})
    expect(discreteMessage.info).not.toHaveBeenCalled()
    expect(store.chatState).toBe('aborted')
  })

  // ── 批量互斥（writing store 占用 aiMode 'batch' 槽位）─────────────────
  it('sendMessage：批量生成运行中时拒绝发送并弹互斥提示', async () => {
    const { store, inkmind } = await freshChat()
    const writing = useWritingStore()
    writing.batchTargets = [{ path: 'a.txt', checked: true }]
    await writing.startBatch('novel-writer', 'go')
    expect(writing.isBatchRunning).toBe(true)

    const accepted = await store.sendMessage('hi')

    expect(accepted).toBe(false)
    expect(inkmind.agent.chat).not.toHaveBeenCalled()
    expect(store.messages).toHaveLength(0)
    expect(discreteWarnThrottled).toHaveBeenCalledWith('aimode-busy', AI_MUTEX_BUSY_MESSAGE)
  })

  it('abortChat：sending 期批量运行中不发全量中止，仅提示先中止批量', async () => {
    const { store, inkmind } = await freshChat()
    const writing = useWritingStore()
    writing.batchTargets = [{ path: 'a.txt', checked: true }]
    await writing.startBatch('novel-writer', 'go')
    // 防御守卫窗口：批量占用互斥期间 chatState 不应为 sending，直接构造以钉住守卫行为
    store.chatState = 'sending'

    await store.abortChat()

    // 全量中止（不带 taskId）会误杀批量任务：不得发出
    expect(inkmind.agent.abort).not.toHaveBeenCalled()
    expect(discreteMessage.warning).toHaveBeenCalledWith(BATCH_RUNNING_ABORT_MESSAGE)
    expect(store.chatState).toBe('sending')
  })

  // ── retryMessage ──────────────────────────────────────────────────────
  it('retryMessage：使用重试上下文重新发送', async () => {
    const { store, inkmind } = await freshChat()
    await store.sendMessage('hello')
    const msg = store.messages.find(m => m.role === 'assistant')
    expect(msg?.retryContext).toBeDefined()
    // 模拟重试
    store.chatState = 'done'
    store.retryMessage(msg!)
    // waitFor 通过即蕴含「chat 被再次调用」，无需重复断言
    await vi.waitFor(() => {
      expect(inkmind.agent.chat.mock.calls.length).toBeGreaterThanOrEqual(2)
    })
  })

  // 「有活动任务时忽略重试」用例已删除：hasActiveChat 子句已从 retryMessage 移除——重试按钮仅错误终态可见，
  // 手动置 chatState='streaming' 属绕过 UI 的不可能状态；真实重入拦截由 sendMessage 内层守卫兜底

  it('retryMessage：无 retryContext 时忽略', async () => {
    const { store, inkmind } = await freshChat()
    const msg: ChatMessage = { id: 'x', role: 'assistant', content: 'hi', timestamp: new Date().toISOString(), streamState: 'done' }
    store.retryMessage(msg)
    // 无 retryContext 时守卫同步返回，chat 必然未被调用
    expect(inkmind.agent.chat).not.toHaveBeenCalled()
  })

  // ── appendReasoning ───────────────────────────────────────────────────
  it('appendReasoning：消息不存在时缓冲到 pending 并在消息创建后回放', async () => {
    const { store, inkmind } = await freshChat()
    // 先缓冲到未来 taskId（此时对应消息尚未创建）
    store.appendReasoning({ taskId: 'buf-task', delta: '缓冲思考' })
    // 让 chat mock 返回同名 taskId，使消息创建后冲刷该缓冲
    inkmind.agent.chat = vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'buf-task' })
    await store.sendMessage('hi')
    // 缓冲的 reasoning 应被回放到新创建的消息上
    const msg = store.messages.find(m => m.taskId === 'buf-task')
    expect(msg?.reasoning?.content).toBe('缓冲思考')
  })

  // ── appendToolEvent ───────────────────────────────────────────────────
  it('appendToolEvent：end 阶段通过 tool 名反向查找 loading 工具', async () => {
    const { store } = await freshChat()
    await store.sendMessage('hi')
    // start 不带 callId
    store.appendToolEvent({ taskId: 't1', tool: 'read', phase: 'start' })
    // end 不带 callId，应该反向查找 loading 的 read
    store.appendToolEvent({ taskId: 't1', tool: 'read', phase: 'end', success: true, resultSummary: 'ok' })
    const msg = store.messages.find(m => m.taskId === 't1')
    expect(msg?.toolEvents).toHaveLength(1)
    expect(msg?.toolEvents?.[0].loading).toBe(false)
    expect(msg?.toolEvents?.[0].resultSummary).toBe('ok')
  })

  it('appendToolEvent：消息不存在时缓冲到 pendingTools 并在消息创建后回放', async () => {
    const { store, inkmind } = await freshChat()
    // 先缓冲到未来 taskId（此时对应消息尚未创建）
    store.appendToolEvent({ taskId: 'buf-task', tool: 'write', phase: 'start' })
    // 让 chat mock 返回同名 taskId，使消息创建后冲刷该缓冲
    inkmind.agent.chat = vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'buf-task' })
    await store.sendMessage('hi')
    // 缓冲的工具事件应被回放到新创建的消息上
    const msg = store.messages.find(m => m.taskId === 'buf-task')
    expect(msg?.toolEvents).toHaveLength(1)
    expect(msg?.toolEvents?.[0].tool).toBe('write')
    expect(msg?.toolEvents?.[0].loading).toBe(true)
  })

  // ── appendSubSessionEvent ─────────────────────────────────────────────
  it('appendSubSessionEvent：delta 阶段追加文本', async () => {
    const { store } = await freshChat()
    await store.sendMessage('编排')
    store.appendSubSessionEvent({ taskId: 't1', subTaskId: 'sub1', agentId: 'novel-writer', phase: 'start' })
    store.appendSubSessionEvent({ taskId: 't1', subTaskId: 'sub1', agentId: 'novel-writer', phase: 'delta', delta: '章节内容' })
    store.appendSubSessionEvent({ taskId: 't1', subTaskId: 'sub1', agentId: 'novel-writer', phase: 'delta', delta: ' 续写' })
    const msg = store.messages.find(m => m.taskId === 't1')
    expect(msg?.subSessions?.[0].text).toBe('章节内容 续写')
  })

  it('appendSubSessionEvent：tool 阶段创建新工具条目', async () => {
    const { store } = await freshChat()
    await store.sendMessage('编排')
    store.appendSubSessionEvent({ taskId: 't1', subTaskId: 'sub1', agentId: 'novel-writer', phase: 'start' })
    store.appendSubSessionEvent({ taskId: 't1', subTaskId: 'sub1', agentId: 'novel-writer', phase: 'tool', tool: 'read', toolPhase: 'start' })
    const msg = store.messages.find(m => m.taskId === 't1')
    expect(msg?.subSessions?.[0].toolEvents).toHaveLength(1)
    expect(msg?.subSessions?.[0].toolEvents?.[0].loading).toBe(true)
  })

  it('appendSubSessionEvent：tool 阶段更新已有工具（end）', async () => {
    const { store } = await freshChat()
    await store.sendMessage('编排')
    store.appendSubSessionEvent({ taskId: 't1', subTaskId: 'sub1', agentId: 'novel-writer', phase: 'start' })
    store.appendSubSessionEvent({ taskId: 't1', subTaskId: 'sub1', agentId: 'novel-writer', phase: 'tool', tool: 'read', toolPhase: 'start' })
    store.appendSubSessionEvent({ taskId: 't1', subTaskId: 'sub1', agentId: 'novel-writer', phase: 'tool', tool: 'read', toolPhase: 'end' })
    const msg = store.messages.find(m => m.taskId === 't1')
    expect(msg?.subSessions?.[0].toolEvents?.[0].loading).toBe(false)
    expect(msg?.subSessions?.[0].toolEvents?.[0].phase).toBe('end')
  })

  it('appendSubSessionEvent：done 阶段设置状态与 summary 兜底', async () => {
    const { store } = await freshChat()
    await store.sendMessage('编排')
    store.appendSubSessionEvent({ taskId: 't1', subTaskId: 'sub1', agentId: 'novel-writer', phase: 'start' })
    store.appendSubSessionEvent({ taskId: 't1', subTaskId: 'sub1', agentId: 'novel-writer', phase: 'done', summary: '已完成摘要' })
    const sub = store.messages.find(m => m.taskId === 't1')?.subSessions?.[0]
    expect(sub?.status).toBe('done')
    expect(sub?.text).toBe('已完成摘要')
    // 提案车道退役：done 载荷与卡片均不再承载提案路径
    expect(sub).not.toHaveProperty('proposalPaths')
  })

  it('appendSubSessionEvent：error 阶段设置错误信息', async () => {
    const { store } = await freshChat()
    await store.sendMessage('编排')
    store.appendSubSessionEvent({ taskId: 't1', subTaskId: 'sub1', agentId: 'novel-writer', phase: 'start' })
    store.appendSubSessionEvent({ taskId: 't1', subTaskId: 'sub1', agentId: 'novel-writer', phase: 'error', error: '执行超时' })
    const sub = store.messages.find(m => m.taskId === 't1')?.subSessions?.[0]
    expect(sub?.status).toBe('error')
    expect(sub?.error).toBe('执行超时')
  })

  it('appendSubSessionEvent：消息不存在时缓冲到 pending 并在消息创建后回放', async () => {
    const { store, inkmind } = await freshChat()
    // 先缓冲到未来 taskId（此时对应消息尚未创建）
    store.appendSubSessionEvent({ taskId: 'buf-task', subTaskId: 'sub1', agentId: 'novel-writer', phase: 'start' })
    store.appendSubSessionEvent({ taskId: 'buf-task', subTaskId: 'sub1', agentId: 'novel-writer', phase: 'delta', delta: '缓冲子会话' })
    // 让 chat mock 返回同名 taskId，使消息创建后冲刷该缓冲
    inkmind.agent.chat = vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'buf-task' })
    await store.sendMessage('编排')
    // 缓冲的子会话事件应被回放到新创建的消息上
    const sub = store.messages.find(m => m.taskId === 'buf-task')?.subSessions?.[0]
    expect(sub?.text).toBe('缓冲子会话')
  })

  // ── markStreamingDone ─────────────────────────────────────────────────
  it('markStreamingDone：有内容时标记为 done', async () => {
    const { store } = await freshChat()
    await store.sendMessage('hi')
    store.appendDelta('回复内容', 't1')
    store.markStreamingDone('t1', 'stop')
    const msg = store.messages.find(m => m.taskId === 't1')
    expect(msg?.streamState).toBe('done')
    expect(store.chatState).toBe('done')
  })

  it('markStreamingDone：有 toolEvents 时即使无文本也标记 done', async () => {
    const { store } = await freshChat()
    await store.sendMessage('hi')
    store.appendToolEvent({ taskId: 't1', tool: 'read', phase: 'end', callId: 'c1', success: true })
    store.markStreamingDone('t1', 'stop')
    const msg = store.messages.find(m => m.taskId === 't1')
    expect(msg?.streamState).toBe('done')
  })

  // ── markStreamingError ────────────────────────────────────────────────
  it('markStreamingError：设置 error 状态与 failureReason', async () => {
    const { store } = await freshChat()
    await store.sendMessage('hi')
    store.markStreamingError('timeout: 请求超时', 't1')
    const msg = store.messages.find(m => m.taskId === 't1')
    expect(msg?.streamState).toBe('error')
    expect(msg?.failureReason).toContain('超时')
    expect(store.chatState).toBe('error')
  })

  it('markStreamingError：关闭 reasoning 和 toolEvents 的 loading', async () => {
    const { store } = await freshChat()
    await store.sendMessage('hi')
    store.appendReasoning({ taskId: 't1', delta: 'thinking' })
    store.appendToolEvent({ taskId: 't1', tool: 'read', phase: 'start' })
    store.markStreamingError('some error', 't1')
    const msg = store.messages.find(m => m.taskId === 't1')
    expect(msg?.reasoning?.loading).toBe(false)
    expect(msg?.toolEvents?.every(t => !t.loading)).toBe(true)
  })

  // ── flushPendingEvents ────────────────────────────────────────────────
  it('flushPendingEvents：回放缓冲的 delta、reasoning、tools', async () => {
    const { store, inkmind } = await freshChat()
    // 先缓冲事件（消息未创建）
    store.appendDelta('缓冲文本', 'future-task')
    store.appendReasoning({ taskId: 'future-task', delta: '缓冲思考' })
    store.appendToolEvent({ taskId: 'future-task', tool: 'read', phase: 'start' })
    // 设置 chat 为 future-task
    inkmind.agent.chat = vi.fn().mockResolvedValue({ kind: 'chat', taskId: 'future-task' })
    await store.sendMessage('hi')
    const msg = store.messages.find(m => m.taskId === 'future-task')
    expect(msg?.content).toContain('缓冲文本')
    expect(msg?.reasoning?.content).toBe('缓冲思考')
    expect(msg?.toolEvents?.length).toBeGreaterThanOrEqual(1)
  })

  // ── newSession with agentId ───────────────────────────────────────────
  it('newSession：传递 agentId 到后端', async () => {
    const { store, inkmind } = await freshChat()
    store.currentAgent = { agentId: 'novel-writer', label: '写作', directory: null, trigger: 'manual', kind: 'builtin' } as never
    await store.newSession()
    expect(inkmind.agent.newSession).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'novel-writer', sessionId: expect.any(String) }))
  })

  it('switchAgent：切换期间有活动任务先中止', async () => {
    const { store, inkmind } = await freshChat()
    await store.sendMessage('hi')
    expect(store.activeTaskId).not.toBeNull()
    await store.switchAgent('novel-writer')
    expect(inkmind.agent.abort).toHaveBeenCalled()
  })

  it('switchAgent：切代理不丢上下文——不轮换会话、不清消息，下一轮带 handoff 上送', async () => {
    const { store, inkmind } = await freshChat()
    await store.sendMessage('第一问')
    const sessionBefore = store.sessionId
    const messagesBefore = store.messages.length
    await store.switchAgent('novel-writer')

    // 跨代理上下文接力：会话标识不轮换、消息流不清空（主进程据 handoff 重铸持久会话键）
    expect(store.sessionId).toBe(sessionBefore)
    expect(store.messages).toHaveLength(messagesBefore)
    expect(store.currentAgent?.agentId).toBe('novel-general')

    // 下一轮发送把已有对话转成文字稿随 handoff 上送（一次性，发送后即清）
    await store.sendMessage('接着改')
    expect(inkmind.agent.chat).toHaveBeenLastCalledWith(expect.objectContaining({
      handoff: { fromAgentId: 'novel-general', text: expect.stringContaining('用户：第一问') },
    }))
  })

  it('switchAgent：空会话不产生 handoff（没有可交接的上下文）', async () => {
    const { store, inkmind } = await freshChat()
    await store.switchAgent('novel-writer')
    await store.sendMessage('新会话第一句')

    expect(inkmind.agent.chat).toHaveBeenCalledTimes(1)
    expect(inkmind.agent.chat.mock.calls[0][0]).not.toHaveProperty('handoff')
  })

  it('switchAgent：handoff 上送前脱离响应式——消息上的非可枚举脏值不随之跨 IPC', async () => {
    const { store, inkmind } = await freshChat()
    await store.sendMessage('第一问')
    await store.switchAgent('novel-writer')
    // 污染源：消息对象被挂上函数型非可枚举值后，浅引用会让 ipcRenderer 的
    // 结构化克隆整笔失败（渲染层报「对象无法克隆」）。上送前必须净化。
    const polluted = store.messages[0] as unknown as Record<string, unknown>
    Object.defineProperty(polluted, '__ipcPollution', { value: () => 'not cloneable', enumerable: false })
    Object.defineProperty(polluted, '__ipcSymbol', { value: Symbol('dirt'), enumerable: false })

    await store.sendMessage('接着改')

    const sent = inkmind.agent.chat.mock.calls.at(-1)?.[0] as { handoff: Record<string, unknown> }
    expect(sent).toHaveProperty('handoff')
    expect(Object.getOwnPropertyNames(sent.handoff).sort()).toEqual(['fromAgentId', 'text'])
    expect(sent.handoff.fromAgentId).toBe('novel-general')
    expect(String(sent.handoff.text)).toContain('用户：第一问')
    expect(JSON.parse(JSON.stringify(sent.handoff))).toEqual({ fromAgentId: 'novel-general', text: sent.handoff.text })
  })

  it('switchAgent：发送 IPC 失败时 handoff 放回原位，重试仍携带且成功后不再重复上送', async () => {
    const { store, inkmind } = await freshChat()
    await store.sendMessage('第一问')
    await store.switchAgent('novel-writer')
    inkmind.agent.chat.mockRejectedValueOnce(new Error('网络抖动'))
    await store.sendMessage('接着改')
    const failed = inkmind.agent.chat.mock.calls.at(-1)?.[0] as { handoff?: { fromAgentId: string; text: string } }
    expect(failed.handoff).toEqual({ fromAgentId: 'novel-general', text: expect.stringContaining('用户：第一问') })
    // 失败后接力块仍在：下一次发送继续携带同一份（不丢上下文）
    await store.sendMessage('重试一次')
    const retried = inkmind.agent.chat.mock.calls.at(-1)?.[0] as { handoff?: unknown }
    expect(retried.handoff).toEqual(failed.handoff)
    // 成功受理后一次性消费：再下一轮不再携带
    store.markStreamingDone(store.activeTaskId as string, 'stop')
    await store.sendMessage('第三轮')
    const third = inkmind.agent.chat.mock.calls.at(-1)?.[0] as Record<string, unknown>
    expect(third).not.toHaveProperty('handoff')
  })

  // ── failureMessage ────────────────────────────────────────────────────
  it('failureMessage：通过 markStreamingError 验证超时格式化', async () => {
    const { store } = await freshChat()
    await store.sendMessage('hi')
    store.markStreamingError('timeout occurred', 't1')
    const msg = store.messages.find(m => m.taskId === 't1')
    expect(msg?.failureReason).toContain('超时')
  })

  it('failureMessage：通过 markStreamingError 验证配置/API 格式化', async () => {
    const { store } = await freshChat()
    await store.sendMessage('hi')
    store.markStreamingError('api key 无效', 't1')
    const msg = store.messages.find(m => m.taskId === 't1')
    expect(msg?.failureReason).toContain('配置')
  })

  it('failureMessage：通过 sendMessage 错误验证默认格式化', async () => {
    const { store, inkmind } = await freshChat()
    inkmind.agent.chat = vi.fn().mockRejectedValue(new Error('unknown error'))
    await store.sendMessage('hi')
    const errMsg = store.messages.find(m => m.role === 'assistant' && m.streamState === 'error')
    expect(errMsg?.failureReason).toContain('请求失败')
  })

  // ── 技能加载（loadSkillsForAgent 为内部实现，经 loadAgents 触发观测） ──
  it('loadAgents：触发技能加载并设置 skillsForAgent', async () => {
    const { store, inkmind } = await freshChat()
    expect(inkmind.skills.forAgent).toHaveBeenCalledWith({ agentId: 'novel-general' })
    expect(store.skillsForAgent).toEqual([{ id: 'novel-outline', name: '大纲', description: '' }])
  })

  it('技能加载失败时置空数组', async () => {
    const { store } = await freshChat()
    // 覆盖 skills.forAgent 使其失败，再经 loadAgents 触发内部加载
    const skillsMock = { forAgent: vi.fn().mockRejectedValue(new Error('fail')) }
    ;(window as unknown as { inkmind: { skills: unknown } }).inkmind.skills = skillsMock
    await store.loadAgents()
    await vi.waitFor(() => {
      expect(store.skillsForAgent).toEqual([])
    })
  })


  // ── sendMessage 会话临时模型 ──────────────────────────────────────────
  it('未切换时不携带 modelId（走生效绑定逻辑）', async () => {
    const { store, inkmind } = await freshChat()
    await store.sendMessage('hi')
    const payload = inkmind.agent.chat.mock.calls[0][0] as Record<string, unknown>
    expect('modelId' in payload).toBe(false)
  })

  it('切换后发送携带覆盖模型', async () => {
    const { store, inkmind } = await freshChat()
    store.setSessionModelId('deepseek:deepseek-chat')
    await store.sendMessage('hi')
    expect(inkmind.agent.chat).toHaveBeenCalledWith(expect.objectContaining({ modelId: 'deepseek:deepseek-chat' }))
  })

  it('切换后清空上轮任务用量并刷新预览（用量条展示下轮生效模型）', async () => {
    const { store, inkmind } = await freshChat()
    // 归属守卫（floating/global 同口径）：事件须归属当前活动任务
    store.activeTaskId = 't-old'
    store.setContextUsage({ taskId: 't-old', provider: 'p1', model: 'm-a', inputTokens: 100 } as Parameters<typeof store.setContextUsage>[0])
    expect(store.contextUsage).not.toBeNull()
    store.setSessionModelId('p2:m-b')
    expect(store.contextUsage).toBeNull()
    await vi.waitFor(() => {
      expect(inkmind.agent.effectiveModel).toHaveBeenCalledWith({ agentId: 'novel-general', modelId: 'p2:m-b' })
    })
  })

  it('重试沿用原轮模型（切换后不跟随）', async () => {
    const { store, inkmind } = await freshChat()
    const failedMessage = {
      id: 'm-old',
      role: 'assistant',
      content: '旧错误',
      timestamp: new Date().toISOString(),
      streamState: 'error',
      taskId: 't-old',
      retryContext: {
        text: 'hi',
        agentId: 'novel-general',
        sessionId: store.sessionId,
        fileScope: [],
        options: { modelId: 'p1:m-a' },
      },
    } as unknown as ChatMessage
    // 真实入口只会对列表中可见的消息发起重试：先放入列表（retryMessage 对不在列表的目标直接拒绝）
    store.messages.push(failedMessage)
    store.setSessionModelId('p2:m-b')
    store.retryMessage(failedMessage)
    await vi.waitFor(() => {
      expect(inkmind.agent.chat).toHaveBeenCalled()
    })
    expect(inkmind.agent.chat).toHaveBeenCalledWith(expect.objectContaining({ modelId: 'p1:m-a' }))
  })

  it('newSession 清除模型覆盖', async () => {
    const { store } = await freshChat()
    store.setSessionModelId('p1:m-a')
    await store.newSession()
    expect(store.sessionModelId).toBeNull()
  })

  it('switchAgent 保留本会话覆盖：同一会话续聊，模型覆盖与消息流一并延续', async () => {
    // 切代理不再轮换会话（跨代理上下文接力）：会话级覆盖是「这个对话用什么模型」的选择，
    // 换的是执笔身份不是对话本身，覆盖随之延续；会话结束才清除（newSession 已单独钉住）
    const { store } = await freshChat()
    store.setSessionModelId('p1:m-a')
    await store.switchAgent('novel-writer')
    expect(store.sessionId).not.toBeNull()
    expect(store.sessionModelId).toBe('p1:m-a')

    await store.newSession()
    expect(store.sessionModelId).toBeNull()
  })

  // ── 待送达管理补充分支 ──
  it('onPendingCancelled：插话清徽标；排队条目移除', async () => {
    const { store, inkmind } = await freshChat()
    await store.sendMessage('第一条')
    inkmind.agent.chat.mockResolvedValueOnce({ kind: 'chat', taskId: 'pending-c1', accepted: true, pending: 'steer' })
    await store.sendMessage('插话')
    store.onPendingCancelled({ pendingId: 'pending-c1', cause: 'purged', reason: '会话轮换', sessionId: store.sessionId })
    expect(store.messages[2].pending).toBeUndefined()

    inkmind.agent.chat.mockResolvedValueOnce({ kind: 'chat', taskId: 'pending-c2', accepted: true, pending: 'queue' })
    await store.sendMessage('排队', {}, undefined, false, 'queue')
    expect(store.pendingQueue).toHaveLength(1)
    store.onPendingCancelled({ pendingId: 'pending-c2', cause: 'purged', reason: '会话轮换', sessionId: store.sessionId })
    expect(store.pendingQueue).toHaveLength(0)
  })

  it('onPendingCancelled：异会话推送不触碰当前会话本地状态（切换后旧会话取消被过滤）', async () => {
    const { store, inkmind } = await freshChat()
    await store.sendMessage('第一条')
    inkmind.agent.chat.mockResolvedValueOnce({ kind: 'chat', taskId: 'pending-x1', accepted: true, pending: 'steer' })
    await store.sendMessage('插话')
    store.onPendingCancelled({ pendingId: 'pending-x1', cause: 'user', reason: '已撤回待送达消息。', sessionId: 'other-session' })
    expect(store.messages.some(message => message.pending?.id === 'pending-x1')).toBe(true)
  })

  it('onPendingCancelled：user 归因移除气泡（撤回不留痕）；undeliverable 保留气泡只清徽标', async () => {
    const { store, inkmind } = await freshChat()
    await store.sendMessage('第一条')
    inkmind.agent.chat.mockResolvedValueOnce({ kind: 'chat', taskId: 'pending-u1', accepted: true, pending: 'steer' })
    await store.sendMessage('插话甲')
    expect(store.messages.some(message => message.pending?.id === 'pending-u1')).toBe(true)

    // 主进程在 invoke 返回前先推取消（撤回的真实到达顺序）：推送即完成移除，本地 cancel 分支幂等无副作用
    store.onPendingCancelled({ pendingId: 'pending-u1', cause: 'user', reason: '已撤回待送达消息。', sessionId: store.sessionId })
    expect(store.messages.some(message => message.pending?.id === 'pending-u1')).toBe(false)
    expect(store.messages.some(message => message.content === '插话甲')).toBe(false)
    inkmind.agent.updatePending.mockResolvedValueOnce({ ok: true })
    await expect(store.updatePending('pending-u1', 'cancel')).resolves.toBe(true)
    expect(store.messages.some(message => message.content === '插话甲')).toBe(false)

    // 无法续跑：消息已入转录但没投递 → 保留气泡，只摘徽标
    inkmind.agent.chat.mockResolvedValueOnce({ kind: 'chat', taskId: 'pending-u2', accepted: true, pending: 'steer' })
    await store.sendMessage('插话乙')
    store.onPendingCancelled({ pendingId: 'pending-u2', cause: 'undeliverable', reason: '无法恢复待送达消息', sessionId: store.sessionId })
    const kept = store.messages.find(message => message.content === '插话乙')
    expect(kept).toBeTruthy()
    expect(kept!.pending).toBeUndefined()
  })

  it('onPendingCancelled：本地空闲占用的陈旧互斥槽随撤回收回（批量/工作流不再被拒）', async () => {
    // 本地空闲发送（如窗口重载后宿主轮仍在跑）：占互斥槽且 taskId 未登记；
    // 主进程判 pending 入排队台账后，若该条被撤回，宿主轮终态在本地无消息锚点走孤儿
    // 丢弃、不触发 onTaskSettled 的 aiMode.clear——槽位无人释放会挡住本窗口的批量/工作流
    const { store, inkmind } = await freshChat()
    const aiMode = useAiModeStore()
    inkmind.agent.chat.mockResolvedValueOnce({ kind: 'chat', taskId: 'pending-slot', accepted: true, pending: 'queue' })
    await store.sendMessage('排队', {}, undefined, false, 'queue')
    expect(store.pendingQueue).toHaveLength(1)
    expect(aiMode.activeMode).toBe('chat')
    expect(aiMode.taskId).toBeNull()
    store.onPendingCancelled({ pendingId: 'pending-slot', cause: 'user', reason: '已撤回待送达消息。', sessionId: store.sessionId })
    expect(store.pendingQueue).toHaveLength(0)
    // 陈旧槽已回收（无任务归属的 chat 占位不得残留）
    expect(aiMode.activeMode).toBeNull()
    expect(aiMode.taskId).toBeNull()
    expect(store.chatState).not.toBe('sending')
  })

  it('onPendingCancelled：旧待送达取消不清后续新发送占用的 chat 槽，全部清空才回收', async () => {
    const { store, inkmind } = await freshChat()
    const aiMode = useAiModeStore()
    inkmind.agent.chat.mockResolvedValueOnce({ kind: 'chat', taskId: 'p-a', accepted: true, pending: 'queue' })
    await store.sendMessage('排队A', {}, undefined, false, 'queue')
    expect(aiMode.activeMode).toBe('chat')
    expect(aiMode.isBusy).toBe(true)

    // 第二个空闲发送复用同一 chat 受理槽并登记自己的待送达条目
    inkmind.agent.chat.mockResolvedValueOnce({ kind: 'chat', taskId: 'p-b', accepted: true, pending: 'queue' })
    await store.sendMessage('排队B', {}, undefined, false, 'queue')
    expect(store.pendingQueue.map(item => item.id)).toEqual(['p-a', 'p-b'])

    // 旧条目取消：仍有本槽登记的 p-b，不得清掉当前占用
    store.onPendingCancelled({ pendingId: 'p-a', cause: 'user', reason: '已撤回待送达消息', sessionId: store.sessionId })
    expect(store.pendingQueue.map(item => item.id)).toEqual(['p-b'])
    expect(aiMode.activeMode).toBe('chat')
    expect(aiMode.isBusy).toBe(true)

    // 最后一个登记条目取消后才回收陈旧槽
    store.onPendingCancelled({ pendingId: 'p-b', cause: 'user', reason: '已撤回待送达消息', sessionId: store.sessionId })
    expect(store.pendingQueue).toHaveLength(0)
    expect(aiMode.activeMode).toBeNull()
    expect(aiMode.taskId).toBeNull()
  })

  it('onPendingDelivered：空闲受理窗的插话送达回收 chat 槽位，不阻塞后续批量/工作流', async () => {
    const { store, inkmind } = await freshChat()
    const aiMode = useAiModeStore()
    inkmind.agent.chat.mockResolvedValueOnce({ kind: 'chat', taskId: 'pending-idle-steer', accepted: true, pending: 'steer' })
    await store.sendMessage('插话')
    // 空闲发送被主进程判为待送达：本地持 chat 槽位（taskId 未登记），等待送达收口
    expect(aiMode.activeMode).toBe('chat')
    expect(aiMode.taskId).toBeNull()
    expect(store.chatState).toBe('idle')

    store.onPendingDelivered({ pendingId: 'pending-idle-steer', asTurn: false, text: '插话', sessionId: store.sessionId })
    expect(aiMode.activeMode).toBeNull()
    expect(aiMode.taskId).toBeNull()
    expect(store.messages.find(item => item.content === '插话')?.pending).toBeUndefined()
  })

  it('onPendingDelivered：新发送处于 sending 窗口时陈旧待送达推送不得释放其 chat 槽位', async () => {
    const { store } = await freshChat()
    const aiMode = useAiModeStore()
    aiMode.activate('chat')
    store.chatState = 'sending'
    // 无任何待送达登记但处于新发送受理窗：释放守卫须保留槽位（否则新发送的 IPC 返回前互斥被击穿）
    store.onPendingDelivered({ pendingId: 'stale-pending', asTurn: false, text: '迟到', sessionId: store.sessionId })
    expect(aiMode.activeMode).toBe('chat')
    expect(store.chatState).toBe('sending')
  })

  it('newSession/切历史：旧会话待送达归属作废并释放空闲 chat 槽位', async () => {
    const { store, inkmind } = await freshChat()
    const aiMode = useAiModeStore()
    inkmind.agent.chat.mockResolvedValueOnce({ kind: 'chat', taskId: 'pending-rotate', accepted: true, pending: 'queue' })
    await store.sendMessage('排队', {}, undefined, false, 'queue')
    expect(store.pendingQueue).toHaveLength(1)
    expect(aiMode.activeMode).toBe('chat')

    const oldSession = store.sessionId
    await store.newSession()
    expect(store.sessionId).not.toBe(oldSession)
    expect(store.pendingQueue).toEqual([])
    expect(aiMode.activeMode).toBeNull()
  })

  it('onPendingDelivered：本地条目缺失（重载后迟到送达）按推送文本兜底物化', async () => {
    const { store } = await freshChat()
    // 文件范围非空：兜底重试上下文的 fileScope 派生走真实映射（否则空集不触达该函数体）
    store.addFileScope([{ path: '正文/a.txt', source: 'workspace', kind: 'file', label: 'a.txt' }])
    store.onPendingDelivered({ pendingId: 'pending-lost', asTurn: true, taskId: 'task-lost', text: '迟到消息', sessionId: store.sessionId })
    expect(store.messages.at(-2)).toMatchObject({ role: 'user', content: '迟到消息' })
    expect(store.messages.at(-1)).toMatchObject({ role: 'assistant', taskId: 'task-lost', streamState: 'streaming' })
    expect(store.messages.at(-1)!.retryContext?.fileScope).toHaveLength(1)
    expect(store.activeTaskId).toBe('task-lost')
    expect(store.chatState).toBe('streaming')
  })

  it('onPendingDelivered：异会话推送被过滤，不物化进当前会话视图', async () => {
    const { store } = await freshChat()
    store.onPendingDelivered({ pendingId: 'pending-other', asTurn: true, taskId: 'task-other', text: '旧会话消息', sessionId: 'other-session' })
    expect(store.messages).toHaveLength(0)
    expect(store.activeTaskId).toBeNull()
    expect(store.chatState).toBe('idle')
  })

  it('updatePending：主进程拒绝与 IPC 异常都不改本地状态并给出提示', async () => {
    const { store, inkmind } = await freshChat()
    await store.sendMessage('第一条')
    inkmind.agent.chat.mockResolvedValueOnce({ kind: 'chat', taskId: 'pending-f1', accepted: true, pending: 'steer' })
    await store.sendMessage('插话')

    inkmind.agent.updatePending.mockResolvedValueOnce({ ok: false, reason: '已送达' })
    await expect(store.updatePending('pending-f1', 'cancel')).resolves.toBe(false)
    expect(store.messages.some(message => message.pending?.id === 'pending-f1')).toBe(true)

    inkmind.agent.updatePending.mockRejectedValueOnce(new Error('IPC 失败'))
    await expect(store.updatePending('pending-f1', 'cancel')).resolves.toBe(false)
    expect(store.messages.some(message => message.pending?.id === 'pending-f1')).toBe(true)

    inkmind.agent.updatePending.mockResolvedValueOnce({ ok: true })
    await expect(store.updatePending('pending-f1', 'promote')).resolves.toBe(true)
    expect(store.messages.some(message => message.pending?.id === 'pending-f1')).toBe(true)
  })

  it('updatePending：插话撤回删除气泡；排队提升物化为待插入气泡', async () => {
    const { store, inkmind } = await freshChat()
    await store.sendMessage('第一条')
    inkmind.agent.chat.mockResolvedValueOnce({ kind: 'chat', taskId: 'pending-s1', accepted: true, pending: 'steer' })
    await store.sendMessage('插话')
    inkmind.agent.updatePending.mockResolvedValueOnce({ ok: true })
    await expect(store.updatePending('pending-s1', 'cancel')).resolves.toBe(true)
    expect(store.messages.some(message => message.pending?.id === 'pending-s1')).toBe(false)

    inkmind.agent.chat.mockResolvedValueOnce({ kind: 'chat', taskId: 'pending-q1', accepted: true, pending: 'queue' })
    await store.sendMessage('排队', {}, undefined, false, 'queue')
    inkmind.agent.updatePending.mockResolvedValueOnce({ ok: true })
    await expect(store.updatePending('pending-q1', 'promote')).resolves.toBe(true)
    expect(store.pendingQueue).toHaveLength(0)
    expect(store.messages.some(message => message.pending?.id === 'pending-q1')).toBe(true)
  })
})