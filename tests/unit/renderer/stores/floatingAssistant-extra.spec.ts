/**
 * floatingAssistant store 补充分支测试
 *
 * 覆盖：bindToTab 竞态与兜底绑定、isFloatingTask、send 守卫（活动任务/无绑定/aiMode 互斥）、
 * appendDelta/appendReasoning/appendToolEvent 缓冲、appendSubSessionEvent tool 阶段、
 * flushPendingEvents 回放、markStreamingDone/markStreamingError 收尾、abort 错误路径、
 * newSession 无绑定守卫、setSelection、adoptTask、setContextUsage
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { discreteWarnThrottled } from '@/renderer/composables/discrete'
import { useAiModeStore } from '@/renderer/stores/aiMode'
import { C } from '@/shared/app-config'
import type { EffectiveModelResponse, ResolveByPathResponse } from '@/shared/types/agent'

// 互斥提示文案（与被测 store 同源 defaults/constants.json uiMessages 段；setup 已填充出厂常量）
const AI_MUTEX_BUSY_MESSAGE = C().uiMessages.aiMutexBusy
/** 会话键前缀单一来源（与 store 派生口径同源，禁止硬编码业务常量） */
const SESSION_PREFIX = C().paths.floatingSessionPrefix

// store 在 aiMode 冲突时经离散消息提示；mock 避免在 Node 环境加载 naive-ui（依赖 document）
vi.mock('@/renderer/composables/discrete', () => ({
  discreteMessage: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn() },
  discreteWarnThrottled: vi.fn(),
}))

/** 从 chat 调用记录取出各轮实际使用的会话键（mock 参数为 unknown，in 守卫收窄后读取） */
function chatSessionIds(chat: { mock: { calls: unknown[][] } }): string[] {
  return chat.mock.calls.map(call => {
    const payload = call[0]
    if (payload && typeof payload === 'object' && 'sessionId' in payload && typeof payload.sessionId === 'string') {
      return payload.sessionId
    }
    throw new Error('chat 调用载荷缺少 sessionId')
  })
}

/** agent 命名空间的 IPC mock 形状；overrides 按方法级覆盖默认桩（契约类型与 inkmind-api 同源） */
interface AgentIpcMock {
  chat: Mock<(data: unknown) => Promise<{ taskId: string }>>
  abort: Mock<(data: unknown) => Promise<{ aborted: boolean }>>
  resolveByPath: Mock<(data: unknown) => Promise<ResolveByPathResponse>>
  clearSession: Mock<(data: unknown) => Promise<{ cleared: boolean }>>
  effectiveModel: Mock<(data: { agentId: string }) => Promise<EffectiveModelResponse>>
  updatePending: Mock<(data: unknown) => Promise<{ updated: boolean }>>
}

async function fresh(agentOverrides: Partial<AgentIpcMock> = {}, opts: { bindPath?: string | null } = {}) {
  const agent: AgentIpcMock = {
    chat: vi.fn().mockResolvedValue({ taskId: 'f1' }),
    abort: vi.fn().mockResolvedValue({ aborted: true }),
    resolveByPath: vi.fn().mockResolvedValue({ agentId: 'novel-writer', matchedPrefix: '正文/' }),
    clearSession: vi.fn().mockImplementation(async (data: { sessionId?: string }) => ({ discarded: data.sessionId ? [data.sessionId] : [] })),
    effectiveModel: vi.fn().mockResolvedValue({ model: null }),
    updatePending: vi.fn().mockResolvedValue({ updated: true }),
    ...agentOverrides,
  }
  const inkmindMock = {
    agent,
    skills: { forAgent: vi.fn().mockResolvedValue({ skills: [] }) },
  }
  // stubGlobal 与 afterEach 的 unstubAllGlobals 配对，避免伪造 window 泄漏
  vi.stubGlobal('window', { inkmind: inkmindMock })
  // 动态 import：store 动作在调用期读取 window.inkmind，stubGlobal 需在动作执行前就位（模块加载期不读取）
  const { useFloatingAssistantStore } = await import('@/renderer/stores/floatingAssistant')
  const store = useFloatingAssistantStore()
  // bindPath 传 null 表示不绑定标签页（覆盖无绑定守卫分支）
  const bindPath = opts.bindPath === undefined ? '正文/第一章.txt' : opts.bindPath
  if (bindPath !== null) await store.bindToTab(bindPath)
  return { store, inkmind: inkmindMock }
}

describe('floatingAssistant store — 补充', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    // console spy 与 restoreAllMocks 生命周期对齐
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  // ── bindToTab 竞态保护 ─────────────────────────────────────────────────
  it('bindToTab：解析期间切走标签页，晚到结果被丢弃（catch 路径）', async () => {
    const { store, inkmind } = await fresh(
      { resolveByPath: vi.fn().mockRejectedValue(new Error('timeout')) },
      { bindPath: null },
    )
    const pending = store.bindToTab('正文/第一章.txt')
    // 在 pending 期间切走
    await store.bindToTab(null)
    await pending
    expect(store.boundPath).toBeNull()
    // catch 路径的可观测结果：晚到的 reject 不产生任何绑定
    expect(store.boundAgent).toBeNull()
    expect(inkmind.agent.resolveByPath).toHaveBeenCalledWith({ path: '正文/第一章.txt' })
  })

  it('bindToTab：resolveByPath 返回 null agentId 时兜底为 general', async () => {
    const { store } = await fresh({
      resolveByPath: vi.fn().mockResolvedValue({ agentId: null, matchedPrefix: null }),
    })
    await store.bindToTab('正文/无匹配.txt')
    expect(store.boundAgent?.agentId).toBe('novel-general')
    expect(store.boundAgent?.locked).toBe(false)
  })

  // ── isFloatingTask ─────────────────────────────────────────────────────
  it('isFloatingTask：判断任务是否在浮动集合中', async () => {
    const { store } = await fresh()
    await store.send('hello')
    expect(store.isFloatingTask('f1')).toBe(true)
    expect(store.isFloatingTask('unknown')).toBe(false)
  })

  // ── send 守卫 ──────────────────────────────────────────────────────────
  it('send：有活动任务时拒绝发送', async () => {
    const { store, inkmind } = await fresh()
    await store.send('hello')
    expect(store.hasActiveTask).toBe(true)
    await store.send('second')
    // 第二次应被忽略，chat 只被调用一次
    const chatCalls = inkmind.agent.chat.mock.calls.length
    expect(chatCalls).toBe(1)
  })

  it('send：无绑定路径时拒绝发送', async () => {
    const { store, inkmind } = await fresh({}, { bindPath: null })
    // 不绑定标签页，直接发送
    await store.send('hello')
    expect(inkmind.agent.chat).not.toHaveBeenCalled()
  })

  it('send：aiMode 互斥槽位被其他面板占用时拒绝发送并提示', async () => {
    const { store, inkmind } = await fresh()
    const aiMode = useAiModeStore()
    // 模拟其他面板（右侧对话）占用互斥槽位
    expect(aiMode.activate('chat')).toBe(true)

    await store.send('hello')

    expect(inkmind.agent.chat).not.toHaveBeenCalled()
    expect(store.messages).toHaveLength(0)
    expect(discreteWarnThrottled).toHaveBeenCalledWith('aimode-busy', AI_MUTEX_BUSY_MESSAGE)

    // 释放后恢复正常发送
    aiMode.clear('chat')
    await store.send('hello')
    expect(inkmind.agent.chat).toHaveBeenCalledTimes(1)
  })

  // ── appendDelta 缓冲 ───────────────────────────────────────────────────
  it('appendDelta：消息创建前到达的 delta 缓冲并在创建后冲刷', async () => {
    const { store, inkmind } = await fresh()
    // 早到事件：对应消息尚未创建，先入缓冲
    store.appendDelta({ taskId: 'early-task', delta: 'early', cumulativeOffset: 0 })
    // 让 chat 返回同名 taskId，消息创建后冲刷缓冲
    inkmind.agent.chat = vi.fn().mockResolvedValue({ taskId: 'early-task' })
    await store.send('hello')
    const msg = store.messages.find(m => m.taskId === 'early-task')
    expect(msg?.content).toBe('early')
  })

  it('appendDelta：消息在 streaming 时直接追加', async () => {
    const { store } = await fresh()
    await store.send('hello')
    store.appendDelta({ taskId: 'f1', delta: '你好', cumulativeOffset: 2 })
    store.appendDelta({ taskId: 'f1', delta: '世界', cumulativeOffset: 4 })
    const msg = store.messages.find(m => m.taskId === 'f1')
    expect(msg?.content).toBe('你好世界')
  })

  // ── appendReasoning ────────────────────────────────────────────────────
  it('appendReasoning：消息创建前到达的推理事件缓冲并在创建后冲刷', async () => {
    const { store, inkmind } = await fresh()
    store.appendReasoning({ taskId: 'early-task', delta: 'think' })
    inkmind.agent.chat = vi.fn().mockResolvedValue({ taskId: 'early-task' })
    await store.send('hello')
    const msg = store.messages.find(m => m.taskId === 'early-task')
    expect(msg?.reasoning?.content).toBe('think')
  })

  it('appendReasoning：连续增量追加到同一张思考卡', async () => {
    const { store } = await fresh()
    await store.send('hello')
    store.appendReasoning({ taskId: 'f1', delta: 'raw思考' })
    store.appendReasoning({ taskId: 'f1', delta: ' 追加' })
    const msg = store.messages.find(m => m.taskId === 'f1')
    expect(msg?.reasoning?.content).toBe('raw思考 追加')
  })

  // ── appendToolEvent ────────────────────────────────────────────────────
  it('appendToolEvent：消息创建前到达的工具事件缓冲并在创建后冲刷', async () => {
    const { store, inkmind } = await fresh()
    store.appendToolEvent({ taskId: 'early-task', tool: 'read', phase: 'start' })
    inkmind.agent.chat = vi.fn().mockResolvedValue({ taskId: 'early-task' })
    await store.send('hello')
    const msg = store.messages.find(m => m.taskId === 'early-task')
    expect(msg?.toolEvents).toHaveLength(1)
    expect(msg?.toolEvents?.[0]).toMatchObject({ tool: 'read', phase: 'start', loading: true })
  })

  it('appendToolEvent：通过 callId 精确匹配', async () => {
    const { store } = await fresh()
    await store.send('hello')
    store.appendToolEvent({ taskId: 'f1', tool: 'read', phase: 'start', callId: 'c1' })
    store.appendToolEvent({ taskId: 'f1', tool: 'read', phase: 'end', callId: 'c1', success: true })
    const msg = store.messages.find(m => m.taskId === 'f1')
    expect(msg?.toolEvents).toHaveLength(1)
    expect(msg?.toolEvents?.[0].loading).toBe(false)
  })

  it('appendToolEvent：end 阶段反向查找 loading 工具', async () => {
    const { store } = await fresh()
    await store.send('hello')
    store.appendToolEvent({ taskId: 'f1', tool: 'write', phase: 'start' })
    store.appendToolEvent({ taskId: 'f1', tool: 'write', phase: 'end', success: true, resultSummary: 'ok' })
    const msg = store.messages.find(m => m.taskId === 'f1')
    expect(msg?.toolEvents).toHaveLength(1)
    expect(msg?.toolEvents?.[0].resultSummary).toBe('ok')
  })

  it('appendToolEvent：全新工具创建', async () => {
    const { store } = await fresh()
    await store.send('hello')
    // C18：payload.input/output 归并已删（主进程从不携带），摘要数据源仅 paramsSummary
    store.appendToolEvent({ taskId: 'f1', tool: 'search', phase: 'start', paramsSummary: 'query' })
    const msg = store.messages.find(m => m.taskId === 'f1')
    expect(msg?.toolEvents).toHaveLength(1)
    expect(msg?.toolEvents?.[0].tool).toBe('search')
    expect(msg?.toolEvents?.[0].paramsSummary).toBe('query')
  })

  // ── appendSubSessionEvent tool 阶段 ────────────────────────────────────
  it('appendSubSessionEvent：tool 阶段创建新工具', async () => {
    const { store } = await fresh()
    await store.send('编排')
    store.appendSubSessionEvent({ taskId: 'f1', subTaskId: 'sub1', agentId: 'novel-writer', phase: 'start' })
    store.appendSubSessionEvent({ taskId: 'f1', subTaskId: 'sub1', agentId: 'novel-writer', phase: 'tool', tool: 'read', toolPhase: 'start' })
    const sub = store.messages.find(m => m.taskId === 'f1')?.subSessions?.[0]
    expect(sub?.toolEvents).toHaveLength(1)
    expect(sub?.toolEvents?.[0].loading).toBe(true)
  })

  it('appendSubSessionEvent：tool 阶段更新已有工具为 end', async () => {
    const { store } = await fresh()
    await store.send('编排')
    store.appendSubSessionEvent({ taskId: 'f1', subTaskId: 'sub1', agentId: 'novel-writer', phase: 'start' })
    store.appendSubSessionEvent({ taskId: 'f1', subTaskId: 'sub1', agentId: 'novel-writer', phase: 'tool', tool: 'read', toolPhase: 'start' })
    store.appendSubSessionEvent({ taskId: 'f1', subTaskId: 'sub1', agentId: 'novel-writer', phase: 'tool', tool: 'read', toolPhase: 'end' })
    const sub = store.messages.find(m => m.taskId === 'f1')?.subSessions?.[0]
    expect(sub?.toolEvents?.[0].loading).toBe(false)
    expect(sub?.toolEvents?.[0].phase).toBe('end')
  })

  // ── flushPendingEvents ─────────────────────────────────────────────────
  it('flushPendingEvents：回放缓冲的 delta、reasoning、tools', async () => {
    // chat 返回 future-task：先缓冲的事件在消息创建后统一回放
    const { store, inkmind } = await fresh({
      chat: vi.fn().mockResolvedValue({ taskId: 'future-task' }),
    })
    // 先缓冲事件
    store.appendDelta({ taskId: 'future-task', delta: '缓冲', cumulativeOffset: 0 })
    store.appendReasoning({ taskId: 'future-task', delta: '思考' })
    store.appendToolEvent({ taskId: 'future-task', tool: 'read', phase: 'start' })
    await store.send('hi')
    const msg = store.messages.find(m => m.taskId === 'future-task')
    expect(msg?.content).toContain('缓冲')
    expect(msg?.reasoning?.content).toBe('思考')
    expect(msg?.toolEvents?.length).toBeGreaterThanOrEqual(1)
    expect(inkmind.agent.chat).toHaveBeenCalledTimes(1)
  })

  // ── markStreamingDone ──────────────────────────────────────────────────
  it('markStreamingDone：关闭 reasoning 和 toolEvents 的 loading', async () => {
    const { store } = await fresh()
    await store.send('hello')
    store.appendReasoning({ taskId: 'f1', delta: 'thinking' })
    store.appendToolEvent({ taskId: 'f1', tool: 'read', phase: 'start' })
    store.markStreamingDone('f1', 'stop')
    const msg = store.messages.find(m => m.taskId === 'f1')
    expect(msg?.reasoning?.loading).toBe(false)
    expect(msg?.toolEvents?.every(t => !t.loading)).toBe(true)
  })

  // ── markStreamingError ─────────────────────────────────────────────────
  it('主进程把本轮判成待送达（pending）：撤回台账条目并拒绝，不进入永远收不到事件的 streaming', async () => {
    const { store, inkmind } = await fresh({
      chat: vi.fn().mockResolvedValue({ taskId: 'pending-1', pending: 'steer' }),
    })
    const result = await store.send('hello')

    expect(result).toBe(false)
    expect(inkmind.agent.updatePending).toHaveBeenCalledWith({ pendingId: 'pending-1', action: 'cancel' })
    expect(store.activeTaskId).toBeNull()
    expect(store.chatState).toBe('idle')
    expect(store.messages).toEqual([])
  })

  it('主进程把本轮判成待送达且撤回失败：仍拒绝并复位（catch 不掀翻发送路径）', async () => {
    const { store } = await fresh({
      chat: vi.fn().mockResolvedValue({ taskId: 'pending-2', pending: 'queue' }),
      updatePending: vi.fn().mockRejectedValue(new Error('台账已失效')),
    })
    expect(await store.send('hello')).toBe(false)
    expect(store.activeTaskId).toBeNull()
    expect(store.chatState).toBe('idle')
    expect(store.messages).toEqual([])
  })

  it('markStreamingError：设置 error 状态与 failureReason', async () => {
    const { store } = await fresh()
    await store.send('hello')
    store.markStreamingError('网络错误', 'f1')
    const msg = store.messages.find(m => m.taskId === 'f1')
    expect(msg?.streamState).toBe('error')
    // AGENT_ERROR 与 dispatch 失败走同一分类前缀（generic 兜底），不再出现裸错误串
    expect(msg?.failureReason).toBe(`${C().uiMessages.failureGenericPrefix}：网络错误`)
    expect(store.chatState).toBe('error')
  })

  it('markStreamingError：关闭 reasoning 和 toolEvents loading', async () => {
    const { store } = await fresh()
    await store.send('hello')
    store.appendReasoning({ taskId: 'f1', delta: 'thinking' })
    store.appendToolEvent({ taskId: 'f1', tool: 'read', phase: 'start' })
    store.markStreamingError('error', 'f1')
    const msg = store.messages.find(m => m.taskId === 'f1')
    expect(msg?.reasoning?.loading).toBe(false)
    expect(msg?.toolEvents?.every(t => !t.loading)).toBe(true)
  })

  it('markStreamingError：taskId 不匹配时无任何副作用', async () => {
    const { store } = await fresh()
    await store.send('hello')
    store.markStreamingError('other error', 'other-task')
    // chatState 应该不变（因为 activeTaskId 是 f1，不是 other-task）
    expect(store.chatState).toBe('streaming')
    // 「不匹配 taskId 无副作用」的完整契约：活动任务与原消息流式态均不得被改写
    expect(store.activeTaskId).toBe('f1')
    const msg = store.messages.find(m => m.taskId === 'f1')
    expect(msg?.streamState).toBe('streaming')
    expect(msg?.failureReason).toBeUndefined()
  })

  // ── abort 错误路径 ─────────────────────────────────────────────────────
  it('abort：IPC 失败仍保持本地 aborted 终态（不回滚 error）', async () => {
    const { store, inkmind } = await fresh()
    await store.send('hello')
    // 模拟 abort IPC 失败
    inkmind.agent.abort = vi.fn().mockRejectedValue(new Error('abort failed'))
    await store.abort()
    // 新契约：本地终态先行，IPC 失败只留痕——消息保持 aborted、无失败原因
    await vi.waitFor(() => {
      const msg = store.messages.find(m => m.taskId === 'f1')
      expect(msg?.aborted).toBe(true)
      expect(msg?.failureReason).toBeUndefined()
    })
  })

  // ── newSession 无路径保护 ──────────────────────────────────────────────
  it('newSession：无绑定路径时直接返回', async () => {
    const { store, inkmind } = await fresh({}, { bindPath: null })
    // 不绑定，直接 newSession
    await store.newSession()
    expect(inkmind.agent.abort).not.toHaveBeenCalled()
  })

  // ── newSession 跨文件任务保护（C23）──────────────────────────────────────
  it('newSession：他文件任务在跑时只清本文件对话，全局任务态/互斥保留', async () => {
    const { store, inkmind } = await fresh({
      chat: vi.fn()
        .mockResolvedValueOnce({ taskId: 'fA' })
        .mockResolvedValueOnce({ taskId: 'fB' }),
    })
    // 文件 A 完成一轮对话（留下历史，验证「只清本文件」）
    await store.send('a-msg')
    store.markStreamingDone('fA')
    // 文件 B 发起流式任务且不终结
    await store.bindToTab('正文/第二章.txt')
    await store.send('b-msg')
    // 给 B 的助手消息写入正文：finishMessageStream 对空内容 stop 会标记失败（未收到 AI 回复内容）
    store.appendDelta({ taskId: 'fB', delta: '正文', cumulativeOffset: 2 })
    expect(store.activeTaskId).toBe('fB')
    expect(store.isFloatingTask('fB')).toBe(true)
    // 切回 A 清空：清空按钮 disabled 只查 ownsRunningTask，B 任务在跑时可点
    await store.bindToTab('正文/第一章.txt')
    expect(store.ownsRunningTask).toBe(false)
    await store.newSession()
    // A 本地对话已清、旧会话键历史已通知主进程
    expect(store.messages).toEqual([])
    // 被通知的正是 A 首轮实际使用的「前缀:路径:UUID」键（B 的键不得混入本次清理）
    const used = chatSessionIds(inkmind.agent.chat)
    expect(inkmind.agent.clearSession).toHaveBeenCalledTimes(1)
    expect((inkmind.agent.clearSession.mock.calls[0][0] as { sessionId: string }).sessionId).toBe(used[0])
    expect(used[0].startsWith(`${SESSION_PREFIX}正文/第一章.txt:`)).toBe(true)
    // B 任务的全局跟踪态与互斥不受影响（旧实现会全部误清，B 的 DONE 事件随之失配）
    expect(store.activeTaskId).toBe('fB')
    expect(store.chatState).toBe('streaming')
    expect(store.isFloatingTask('fB')).toBe(true)
    expect(useAiModeStore().isRunning).toBe(true)
    // 他文件任务用量不得被本文件清空顺手抹掉（旧实现无条件 contextUsage = null）
    store.setContextUsage({ taskId: 'fB', inputTokens: 77 })
    await store.newSession()
    expect(store.contextUsage).toMatchObject({ taskId: 'fB', inputTokens: 77 })
    // B 任务收尾仍正常：DONE 转移状态并释放互斥（旧实现误清 activeTaskId 后此转移不会发生）
    store.markStreamingDone('fB')
    expect(store.chatState).toBe('done')
    expect(store.activeTaskId).toBeNull()
    expect(useAiModeStore().isRunning).toBe(false)
  })

  // ── setSelection ──────────────────────────────────────────────────────
  it('setSelection：更新选区', async () => {
    const { store } = await fresh()
    const sel = { text: '选中', startLine: 0, endLine: 1 }
    store.setSelection(sel)
    expect(store.selection).toEqual(sel)
    store.setSelection(null)
    expect(store.selection).toBeNull()
  })

  // ── adoptTask（外部发起的任务复用悬浮窗交互）──────────────────────────
  it('adoptTask：登记任务为悬浮任务并推入对话消息', async () => {
    const { store } = await fresh()
    store.adoptTask('ext-task-1', '请重写当前文章')

    expect(store.isFloatingTask('ext-task-1')).toBe(true)
    expect(store.activeTaskId).toBe('ext-task-1')
    expect(store.chatState).toBe('streaming')
    const msgs = store.messages
    expect(msgs).toHaveLength(2)
    expect(msgs[0].role).toBe('user')
    expect(msgs[0].content).toBe('请重写当前文章')
    expect(msgs[1].role).toBe('assistant')
    expect(msgs[1].taskId).toBe('ext-task-1')
    expect(msgs[1].streamState).toBe('streaming')
  })

  it('adoptTask：无绑定路径时不登记', async () => {
    const { store } = await fresh({}, { bindPath: null })
    store.adoptTask('ext-task-2', '提示')
    expect(store.isFloatingTask('ext-task-2')).toBe(false)
    expect(store.messages).toHaveLength(0)
  })

  it('adoptTask 的任务完成后走悬浮窗结束流程', async () => {
    const { store } = await fresh()
    store.adoptTask('ext-task-3', '提示')
    store.appendDelta({ taskId: 'ext-task-3', delta: '重写结果', cumulativeOffset: 4 })
    store.markStreamingDone('ext-task-3', 'stop')
    expect(store.chatState).toBe('done')
    expect(store.activeTaskId).toBeNull()
    expect(store.isFloatingTask('ext-task-3')).toBe(false)
    expect(store.messages[1].streamState).toBe('done')
    expect(store.messages[1].content).toBe('重写结果')
  })

  it('expectTaskAdoption / adoptPendingTask：早到事件按预期收编，早到终态可正常收口', async () => {
    const { store } = await fresh()
    // 无预期时未知任务不被收编
    expect(store.adoptPendingTask('early-0')).toBe(false)
    // 登记路径与当前绑定不一致：不误收编
    store.expectTaskAdoption('正文/第二章.txt', '提示')
    expect(store.adoptPendingTask('early-1')).toBe(false)
    // 正确路径：首个早到事件即收编并消费预期
    store.expectTaskAdoption('正文/第一章.txt', '请重写当前文章')
    expect(store.adoptPendingTask('early-2')).toBe(true)
    expect(store.isFloatingTask('early-2')).toBe(true)
    expect(store.activeTaskId).toBe('early-2')
    expect(store.messages[0]).toMatchObject({ role: 'user', content: '请重写当前文章' })
    expect(store.messages[1]).toMatchObject({ role: 'assistant', taskId: 'early-2', streamState: 'streaming' })
    // 预期一次性消费：后续未知任务不再被旧预期收编
    expect(store.adoptPendingTask('early-3')).toBe(false)
    store.appendDelta({ taskId: 'early-2', delta: '重写结果', cumulativeOffset: 4 })
    store.markStreamingDone('early-2', 'stop')
    expect(store.chatState).toBe('done')
    expect(store.isFloatingTask('early-2')).toBe(false)
  })

  it('cancelExpectedAdoption：撤销预期后不再收编未知任务', async () => {
    const { store } = await fresh()
    store.expectTaskAdoption('正文/第一章.txt', '提示')
    store.cancelExpectedAdoption()
    expect(store.adoptPendingTask('early-cancel')).toBe(false)
    expect(store.isFloatingTask('early-cancel')).toBe(false)
  })

  it('adoptPendingTask：收编守卫拒绝（异模式槽位占用）时返回 false 并消费预期', async () => {
    const { store } = await fresh()
    const aiMode = useAiModeStore()
    aiMode.activate('workflow', 'pipe-1')
    store.expectTaskAdoption('正文/第一章.txt', '提示')
    expect(store.adoptPendingTask('early-blocked')).toBe(false)
    expect(store.isFloatingTask('early-blocked')).toBe(false)
  })

  // ── setContextUsage（token 占比）──────────────────────────────────────
  it('setContextUsage：活动任务多段事件合并，游离任务的事件被丢弃', async () => {
    const { store } = await fresh()
    await store.send('hello')
    const taskId = store.activeTaskId as string
    store.setContextUsage({ taskId, contextWindow: 100000 })
    store.setContextUsage({ taskId, inputTokens: 2000, outputTokens: 100 })
    expect(store.contextUsage).toEqual({ taskId, contextWindow: 100000, inputTokens: 2000, outputTokens: 100 })
    // 活动任务归属守卫：其他任务（含任务终态后的迟到事件）读数不得串台
    store.setContextUsage({ taskId: 'other-task', inputTokens: 999, contextWindow: 100000 })
    expect(store.contextUsage).toEqual({ taskId, contextWindow: 100000, inputTokens: 2000, outputTokens: 100 })
  })

  it('setContextUsage：活动任务期间传 null 不清空，任务终态后传 null 清空', async () => {
    const { store } = await fresh()
    await store.send('hello')
    const taskId = store.activeTaskId as string
    store.setContextUsage({ taskId, inputTokens: 100 })
    // 活动任务期间 null 被忽略：清空只在任务终态单点发生，避免切文件/切任务窗口丢读数
    store.setContextUsage(null)
    expect(store.contextUsage).toMatchObject({ taskId, inputTokens: 100 })
    store.markStreamingDone(taskId, 'stop')
    expect(store.contextUsage).toBeNull()
    // 空闲期 null 为幂等清空
    store.setContextUsage(null)
    expect(store.contextUsage).toBeNull()
  })

  it('setContextUsage：空闲期收到用量事件不落库（无活动任务归属）', async () => {
    const { store } = await fresh()
    store.setContextUsage({ taskId: 't1', inputTokens: 100 })
    store.setContextUsage(null)
    expect(store.contextUsage).toBeNull()
  })

  it('任务结束时清空 contextUsage', async () => {
    const { store } = await fresh()
    store.adoptTask('t-use', '提示')
    store.setContextUsage({ taskId: 't-use', inputTokens: 50 })
    store.appendDelta({ taskId: 't-use', delta: 'x', cumulativeOffset: 1 })
    store.markStreamingDone('t-use', 'stop')
    expect(store.contextUsage).toBeNull()
  })
  /** 会话前预览的生效模型桩（默认桩返回 model:null，预览用例需自带非空模型） */
  function previewModelMock() {
    return vi.fn().mockResolvedValue({
      model: { providerId: 'provider-1', providerName: '深度求索', modelId: 'deepseek-chat', contextWindow: 128000 },
    })
  }

  // ── 会话前模型预览 ──────────────────────────────────────────────────
  it('bindToTab 后按生效模型填充预览（展示源供用量条空闲期使用）', async () => {
    const effectiveModel = previewModelMock()
    const { store } = await fresh({ effectiveModel })
    await vi.waitFor(() => expect(store.displayedContextUsage).not.toBeNull())
    expect(effectiveModel).toHaveBeenCalledWith({ agentId: 'novel-writer' })
    expect(store.displayedContextUsage).toEqual({
      taskId: 'model-preview',
      provider: 'provider-1',
      providerName: '深度求索',
      model: 'deepseek-chat',
      contextWindow: 128000,
    })
  })

  it('解绑标签页时清空预览', async () => {
    const { store } = await fresh({ effectiveModel: previewModelMock() })
    await vi.waitFor(() => expect(store.displayedContextUsage).not.toBeNull())
    await store.bindToTab(null)
    expect(store.displayedContextUsage).toBeNull()
  })

  it('任务用量到达后展示源让位给任务快照', async () => {
    const { store } = await fresh({ effectiveModel: previewModelMock() })
    await vi.waitFor(() => expect(store.displayedContextUsage?.taskId).toBe('model-preview'))
    await store.send('hello')
    const taskId = store.activeTaskId as string
    store.setContextUsage({ taskId, provider: 'provider-1', providerName: '深度求索', model: 'deepseek-chat', inputTokens: 300 })
    expect(store.displayedContextUsage?.taskId).toBe(taskId)
    expect(store.displayedContextUsage?.inputTokens).toBe(300)
    // 任务终态清空读数：展示源回落到会话前模型预览
    store.markStreamingDone(taskId, 'stop')
    expect(store.displayedContextUsage?.taskId).toBe('model-preview')
  })
})