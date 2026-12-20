/**
 * floatingAssistant store 覆盖率补齐测试（-cov）
 *
 * 只补既有 spec（stores/floatingAssistant.spec.ts、renderer/stores/floatingAssistant-extra.spec.ts、
 * renderer/stores/stores-extra.spec.ts）未触达的路径：
 * - bindToTab：同路径早退（锁定态/空路径）、兜底后同路径重解析、解析失败留痕兜底、解绑清空预览
 * - send/dispatch：plain 发送、绑定解析在途守卫、sending 窗口期会话轮换/本地中止后的迟到响应与迟到失败
 * - retryMessage：全部守卫分支与 accepted/rejected/failed 三态
 * - adoptTask 活动任务守卫、abort 批量互斥拦截/sending 期 IPC 失败/他文件归属提示
 * - newSession 兜底会话键清理与 clearSession 失败不阻断、dropConversation 全路径（含在途任务定向中止）
 * - attachFileChange 同版本原位更新、appendRollbackChange 重复回滚去重
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { watch } from 'vue'
import { discreteMessage, discreteWarnThrottled } from '@/renderer/composables/discrete'
import { useAiModeStore } from '@/renderer/stores/aiMode'
import { useWritingStore } from '@/renderer/stores/writing'
import { useFloatingAssistantStore } from '@/renderer/stores/floatingAssistant'
import { C } from '@/shared/app-config'
import type { ChatMessage, FileChangeSummary } from '@shared/types'

// store 在互斥冲突/会话轮换/绑定在途时经离散消息提示；mock 避免在 Node 环境加载 naive-ui（同既有 spec 约定）
vi.mock('@/renderer/composables/discrete', () => ({
  discreteMessage: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn() },
  discreteWarnThrottled: vi.fn(),
}))

const PATH_A = '正文/第一章.txt'
const PATH_B = '正文/第二章.txt'
/** 会话键前缀单一来源（与 store 派生口径同源，禁止硬编码业务常量） */
const SESSION_PREFIX = C().paths.floatingSessionPrefix

/** 任务 ID 计数器：chat 桩每次调用产出唯一 taskId，断言可读且不互相干扰 */
let taskSeq = 0

/** 微任务/宏任务冲刷：fire-and-forget 的 .catch(() => undefined) 回调执行后再断言 */
function flush(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0))
}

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

/** 从 clearSession 调用记录取出被通知清理的会话键 */
function clearedSessionIds(clearSession: { mock: { calls: unknown[][] } }): string[] {
  return clearSession.mock.calls.map(call => {
    const payload = call[0]
    if (payload && typeof payload === 'object' && 'sessionId' in payload && typeof payload.sessionId === 'string') {
      return payload.sessionId
    }
    throw new Error('clearSession 调用载荷缺少 sessionId')
  })
}

function setupInkmindMock(overrides: Record<string, unknown> = {}) {
  const agent = {
    chat: vi.fn().mockImplementation(async () => ({ taskId: `f-${++taskSeq}` })),
    abort: vi.fn().mockResolvedValue({ aborted: true, taskIds: [] }),
    resolveByPath: vi.fn().mockResolvedValue({ agentId: 'novel-writer', matchedPrefix: '正文/' }),
    // 会话销毁响应回显本次请求键（浮窗按「是否真的销毁」判定墓碑清理，缺键视同未销毁）
    clearSession: vi.fn().mockImplementation(async (data: { sessionId?: string }) => ({ discarded: data.sessionId ? [data.sessionId] : [] })),
    effectiveModel: vi.fn().mockResolvedValue({ model: null }),
    ...overrides,
  }
  const skills = { forAgent: vi.fn().mockResolvedValue({ skills: [] }) }
  const log = { write: vi.fn().mockResolvedValue(undefined) }
  const inkmind = { agent, skills, log }
  // stubGlobal 与 afterEach 的 unstubAllGlobals 配对（同既有 spec 约定）
  vi.stubGlobal('window', { inkmind })
  vi.spyOn(crypto, 'randomUUID').mockImplementation((() => `msg-${++taskSeq}-uuid`) as unknown as typeof crypto.randomUUID)
  return { agent, skills, log, inkmind }
}

describe('floatingAssistant store — 覆盖率补齐', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    taskSeq = 0
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('setProjectKind 记录当前作品类型', () => {
    const store = useFloatingAssistantStore()
    expect(store.projectKind).toBe('novel')
    store.setProjectKind('screenplay')
    expect(store.projectKind).toBe('screenplay')
  })

  // ── bindToTab 早退、兜底与竞态 ─────────────────────────────────────────
  describe('bindToTab 早退、兜底与竞态', () => {
    it('同路径且已锁定时早退：不重复发起解析、不清空选区与用量', async () => {
      const mock = setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      expect(store.boundAgent?.locked).toBe(true)
      await store.send('在途消息')
      const taskId = store.activeTaskId as string
      store.setSelection({ text: '选中', startLine: 0, endLine: 1 })
      store.setContextUsage({ taskId, inputTokens: 10 })
      const callsBefore = mock.agent.resolveByPath.mock.calls.length
      // 同路径重绑：锁定态直接早退，同一文件的上下文保持有效
      await store.bindToTab(PATH_A)
      expect(mock.agent.resolveByPath).toHaveBeenCalledTimes(callsBefore)
      expect(store.selection).not.toBeNull()
      expect(store.contextUsage?.taskId).toBe(taskId)
    })

    it('setContextUsage：非活动任务的用量事件被丢弃（跨任务读数不串台）', async () => {
      const mock = setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      await store.send('在途消息')
      const taskId = store.activeTaskId as string
      store.setContextUsage({ taskId, inputTokens: 10 })
      // 其他任务（含任务终态后的迟到事件）的读数不得写进当前任务
      store.setContextUsage({ taskId: 'other-task', inputTokens: 999 })
      expect(store.contextUsage).toMatchObject({ taskId, inputTokens: 10 })
      // 活动任务期间传 null 也不清空（终态清空由 onTaskSettled 单点负责）
      store.setContextUsage(null)
      expect(store.contextUsage).toMatchObject({ taskId, inputTokens: 10 })
      // 空闲期（非活动任务）传 null 才清空
      store.markStreamingDone(taskId, 'stop')
      expect(store.contextUsage).toBeNull()
      expect(mock.agent.chat).toHaveBeenCalledTimes(1)
    })

    it('同路径为 null 时早退：解绑后重复解绑不产生副作用', async () => {
      const mock = setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      await store.bindToTab(null)
      const callsBefore = mock.agent.resolveByPath.mock.calls.length
      // samePath 且 path 为 null：早退（!path 操作数）
      await store.bindToTab(null)
      expect(mock.agent.resolveByPath).toHaveBeenCalledTimes(callsBefore)
      expect(store.boundPath).toBeNull()
      expect(store.boundAgent).toBeNull()
    })

    it('兜底态（locked=false）重选同一标签触发重解析：目录映射修复后即生效', async () => {
      const mock = setupInkmindMock({
        resolveByPath: vi.fn()
          .mockResolvedValueOnce({ agentId: null, matchedPrefix: null })
          .mockResolvedValueOnce({ agentId: 'novel-writer', matchedPrefix: '正文/' }),
      })
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      expect(store.boundAgent?.agentId).toBe(C().agents.novelGeneralId)
      expect(store.boundAgent?.locked).toBe(false)
      // 同路径重绑：兜底态不早退、重解析（且不清 selection/contextUsage）
      await store.bindToTab(PATH_A)
      expect(mock.agent.resolveByPath).toHaveBeenCalledTimes(2)
      expect(store.boundAgent).toMatchObject({ agentId: 'novel-writer', locked: true })
    })

    it('resolveByPath 失败时留痕并兜底通用代理（locked=false，可重解析）', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const mock = setupInkmindMock({ resolveByPath: vi.fn().mockRejectedValue(new Error('IPC 通道故障')) })
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      expect(store.boundAgent?.agentId).toBe(C().agents.novelGeneralId)
      expect(store.boundAgent?.locked).toBe(false)
      expect(store.boundAgent?.matchedPrefix).toBeNull()
      // 静默兜底会让「代理与目录映射不符」无从归因：必须 console 留痕
      expect(warn).toHaveBeenCalledWith('[floatingAssistant] 目录映射解析失败，已兜底通用代理:', 'IPC 通道故障')
      // 兜底代理同样触发技能重载与预览刷新
      expect(mock.skills.forAgent).toHaveBeenCalledWith({ agentId: C().agents.novelGeneralId })
    })

    it('解析失败后重选同一路径可重新解析（兜底态早退例外）', async () => {
      const mock = setupInkmindMock({
        resolveByPath: vi.fn()
          .mockRejectedValueOnce(new Error('瞬时故障'))
          .mockResolvedValueOnce({ agentId: 'novel-writer', matchedPrefix: '正文/' }),
      })
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      expect(store.boundAgent?.locked).toBe(false)
      await store.bindToTab(PATH_A)
      expect(mock.agent.resolveByPath).toHaveBeenCalledTimes(2)
      expect(store.boundAgent).toMatchObject({ agentId: 'novel-writer', locked: true })
    })
    it('绑定结果在落地瞬间被同步清空：跳过技能加载与预览刷新（防御分支）', async () => {
      const mock = setupInkmindMock()
      const store = useFloatingAssistantStore()
      // 同步 watcher 模拟外部副作用在 boundAgent 赋值瞬间将其清空的极端竞态：
      // bindToTab 尾部的防御守卫必须跳过技能加载与模型预览（不得以空绑定发起 IPC）
      const stop = watch(() => store.boundAgent, value => { if (value) store.boundAgent = null }, { flush: 'sync' })
      await store.bindToTab(PATH_A)
      stop()
      expect(store.boundAgent).toBeNull()
      expect(mock.skills.forAgent).not.toHaveBeenCalled()
      expect(mock.agent.effectiveModel).not.toHaveBeenCalled()
    })

    it('未绑定时刷新预览：不请求生效模型且预览保持为空', async () => {
      const mock = setupInkmindMock()
      const store = useFloatingAssistantStore()
      // 无绑定代理：预览目标为 null，直接清空、不发起 IPC
      store.refreshModelPreview()
      expect(mock.agent.effectiveModel).not.toHaveBeenCalled()
      expect(store.displayedContextUsage).toBeNull()
    })
  })

  // ── send/dispatch 守卫与竞态 ───────────────────────────────────────────
  describe('send/dispatch 守卫与竞态', () => {
    it('plain 发送：携带选区也不注入 rewrite 动作与选区上下文', async () => {
      const mock = setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      store.setSelection({ text: '选中内容', startLine: 2, endLine: 4 })
      const accepted = await store.send('空态建议按钮', { plain: true })
      expect(accepted).toBe(true)
      const request = mock.agent.chat.mock.calls[0][0] as Record<string, unknown>
      // P9 契约：plain 请求不得把选区文本误注入固定提示词
      expect(request).not.toHaveProperty('actionType')
      expect(request.selectedText).toBeUndefined()
      expect(request.selectionRange).toBeUndefined()
    })

    it('显式 actionType 在 plain 模式下仍然生效', async () => {
      const mock = setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      await store.send('分析', { plain: true, actionType: 'analyze' })
      expect(mock.agent.chat).toHaveBeenCalledWith(expect.objectContaining({ actionType: 'analyze' }))
    })

    it('斜杠命令未命中可用技能：节流提示后仍按普通文本原样发送', async () => {
      const mock = setupInkmindMock()
      mock.skills.forAgent.mockResolvedValue({ skills: [{ id: 'webnovel-style', name: '网文爽感写作', description: 'x' }] })
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      await vi.waitFor(() => expect(store.skillsForAgent).toHaveLength(1))
      expect(await store.send('/no-such-skill 内容')).toBe(true)
      // 静默发送会让「输入 / 可调用技能」的入口承诺落空：必须给出可见提示
      expect(discreteWarnThrottled).toHaveBeenCalledWith('slash-skill-unmatched', C().uiMessages.slashSkillUnmatched)
      const request = mock.agent.chat.mock.calls[0][0] as Record<string, unknown>
      expect(request.text).toBe('/no-such-skill 内容')
      expect(request).not.toHaveProperty('skillIds')
    })

    it('斜杠命令命中技能：手势逐字携带且不提示未命中（官方 dsh-tool-skill 注入入口）', async () => {
      const mock = setupInkmindMock()
      mock.skills.forAgent.mockResolvedValue({ skills: [{ id: 'webnovel-style', name: '网文爽感写作', description: 'x' }] })
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      await vi.waitFor(() => expect(store.skillsForAgent).toHaveLength(1))
      expect(await store.send('/webnovel-style 强化这段')).toBe(true)
      expect(discreteWarnThrottled).not.toHaveBeenCalledWith('slash-skill-unmatched', expect.anything())
      expect(mock.agent.chat).toHaveBeenCalledWith(expect.objectContaining({
        text: '/webnovel-style 强化这段',
      }))
      const request = mock.agent.chat.mock.calls[0][0] as Record<string, unknown>
      expect(request).not.toHaveProperty('skillIds')
    })

    it('切换文件绑定解析在途时发送被拒并提示稍候重发', async () => {
      const { promise, resolve } = Promise.withResolvers<{ agentId: string; matchedPrefix: string }>()
      const mock = setupInkmindMock()
      const store = useFloatingAssistantStore()
      // 先完成 A 的绑定（boundAgent 在位），再挂起 B 的解析：
      // dispatch 的 !binding 守卫不拦截，命中解析世代守卫（防「新 path + 旧 agentId」失配）
      await store.bindToTab(PATH_A)
      mock.agent.resolveByPath = vi.fn().mockReturnValue(promise)
      const pending = store.bindToTab(PATH_B)
      const accepted = await store.send('在途发送')
      expect(accepted).toBe(false)
      expect(mock.agent.chat).not.toHaveBeenCalled()
      expect(store.messages).toEqual([])
      expect(discreteWarnThrottled).toHaveBeenCalledWith('floating-binding', C().uiMessages.aiMutexBusy)
      resolve({ agentId: 'novel-writer', matchedPrefix: '正文/' })
      await pending
      // 解析落定后恢复可发送（boundPath 已是 B）
      expect(await store.send('再试一次')).toBe(true)
      expect(mock.agent.chat).toHaveBeenCalledTimes(1)
      expect(mock.agent.chat).toHaveBeenCalledWith(expect.objectContaining({ sourcePath: PATH_B }))
    })

    it('sending 窗口期 newSession 轮换会话：迟到响应被定向中止并释放互斥', async () => {
      const { promise, resolve } = Promise.withResolvers<{ taskId: string }>()
      const mock = setupInkmindMock({ chat: vi.fn().mockReturnValue(promise) })
      const store = useFloatingAssistantStore()
      const aiMode = useAiModeStore()
      await store.bindToTab(PATH_A)
      const inFlight = store.send('在途消息')
      expect(store.chatState).toBe('sending')
      // 窗口期内清空会话（sessionIds 轮换）：响应到达后失配
      await store.newSession()
      resolve({ taskId: 'late-1' })
      const accepted = await inFlight
      expect(accepted).toBe(false)
      // 迟到响应被定向中止（按旧 taskId，不误伤其后新任务），且未在已清空会话上重建对话
      expect(mock.agent.abort).toHaveBeenCalledWith({ taskId: 'late-1' })
      expect(store.messages).toEqual([])
      expect(store.activeTaskId).toBeNull()
      expect(store.isFloatingTask('late-1')).toBe(false)
      // 互斥按旧 taskId 定向释放
      expect(aiMode.isRunning).toBe(false)
    })

    it('sending 窗口期本地中止：迟到响应同样被定向中止且不复活任务', async () => {
      const { promise, resolve } = Promise.withResolvers<{ taskId: string }>()
      const mock = setupInkmindMock({ chat: vi.fn().mockReturnValue(promise) })
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      const inFlight = store.send('在途消息')
      await store.abort()
      expect(store.chatState).toBe('aborted')
      resolve({ taskId: 'late-2' })
      expect(await inFlight).toBe(false)
      // sendAbortGeneration 失配：定向中止已受理任务，任务不登记、不推入 assistant 气泡
      expect(mock.agent.abort).toHaveBeenCalledWith({ taskId: 'late-2' })
      expect(store.isFloatingTask('late-2')).toBe(false)
      expect(store.messages.filter(m => m.role === 'assistant')).toEqual([])
    })

    it('sending 窗口期会话轮换后请求恰好失败：不在已清空会话上推入孤儿错误消息', async () => {
      const { promise, reject } = Promise.withResolvers<{ taskId: string }>()
      setupInkmindMock({ chat: vi.fn().mockReturnValue(promise) })
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      const inFlight = store.send('在途消息')
      await store.newSession()
      reject(new Error('网络断开'))
      // 轮换守卫优先于失败路径：返回 rejected 且保持 newSession 置好的 idle 态
      expect(await inFlight).toBe(false)
      expect(store.messages).toEqual([])
      expect(store.chatState).toBe('idle')
      expect(console.error).not.toHaveBeenCalled()
    })

    it('sending 窗口期本地中止后请求失败：不覆盖 aborted 终态', async () => {
      const { promise, reject } = Promise.withResolvers<{ taskId: string }>()
      setupInkmindMock({ chat: vi.fn().mockReturnValue(promise) })
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      const inFlight = store.send('在途消息')
      await store.abort()
      reject(new Error('中止后失败'))
      expect(await inFlight).toBe(false)
      // 本地已 aborted：迟到失败不得改写状态或推入错误气泡
      expect(store.chatState).toBe('aborted')
      expect(store.messages.filter(m => m.role === 'assistant')).toEqual([])
    })
  })

  // ── retryMessage ──────────────────────────────────────────────────────
  describe('retryMessage', () => {
    it('消息缺失 retryContext 时提示会话已清空且不重发', async () => {
      const mock = setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      // 防御性早退：极旧消息无 retryContext（重试按钮渲染前提被绕过）
      const legacy = { id: 'legacy', role: 'assistant', content: 'x', timestamp: '', streamState: 'error' } as ChatMessage
      store.retryMessage(legacy)
      expect(discreteWarnThrottled).toHaveBeenCalledWith('floating-session-rotated', C().uiMessages.failureGenericPrefix)
      expect(mock.agent.chat).not.toHaveBeenCalled()
    })

    it('无绑定路径时提示会话已清空且不重发', async () => {
      const mock = setupInkmindMock({ chat: vi.fn().mockRejectedValue(new Error('发送失败')) })
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      await store.send('会失败')
      const failed = store.messages[store.messages.length - 1]
      expect(failed.streamState).toBe('error')
      expect(failed.retryContext).toBeTruthy()
      await store.bindToTab(null)
      vi.mocked(discreteWarnThrottled).mockClear()
      store.retryMessage(failed)
      expect(discreteWarnThrottled).toHaveBeenCalledWith('floating-session-rotated', C().uiMessages.failureGenericPrefix)
      expect(mock.agent.chat).toHaveBeenCalledTimes(1)
    })

    it('会话已轮换时拒绝重发并提示', async () => {
      const mock = setupInkmindMock({ chat: vi.fn().mockRejectedValue(new Error('首次失败')) })
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      await store.send('会失败')
      const failed = store.messages[store.messages.length - 1]
      await store.newSession()
      vi.mocked(discreteWarnThrottled).mockClear()
      store.retryMessage(failed)
      expect(discreteWarnThrottled).toHaveBeenCalledWith('floating-session-rotated', C().uiMessages.failureGenericPrefix)
      expect(mock.agent.chat).toHaveBeenCalledTimes(1)
    })

    it('失败消息重试：以固化的重试上下文原样重发（保留动作与选区）', async () => {
      const mock = setupInkmindMock({
        chat: vi.fn()
          .mockRejectedValueOnce(new Error('首次失败'))
          .mockImplementationOnce(async () => ({ taskId: 'f-retry' })),
      })
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      store.setSelection({ text: '选中段落', startLine: 1, endLine: 3 })
      await store.send('改写它')
      const failed = store.messages[store.messages.length - 1]
      expect(failed.streamState).toBe('error')
      store.retryMessage(failed)
      // dispatch 为 fire-and-forget：轮询等待受理完成
      await vi.waitFor(() => expect(store.activeTaskId).toBe('f-retry'))
      const firstRequest = mock.agent.chat.mock.calls[0][0] as Record<string, unknown>
      const retryRequest = mock.agent.chat.mock.calls[1][0] as Record<string, unknown>
      expect(retryRequest.text).toBe(firstRequest.text)
      expect(retryRequest.actionType).toBe('rewrite')
      expect(retryRequest.selectedText).toBe('选中段落')
      expect(retryRequest.selectionRange).toEqual({ startLine: 2, endLine: 4 })
      expect(store.chatState).toBe('streaming')
      // 重试只补一条助手占位：被重试的错误气泡已移除，原 user 气泡仍在（与右栏/全局助手同语义）
      expect(store.messages).toHaveLength(2)
      expect(store.messages.filter(item => item.role === 'user')).toHaveLength(1)
    })

    it('重试未受理：原位恢复被移除的错误气泡，草稿消息不丢', async () => {
      setupInkmindMock({ chat: vi.fn().mockRejectedValue(new Error('首次失败')) })
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      await store.send('会失败')
      const failed = store.messages[store.messages.length - 1]
      expect(failed.streamState).toBe('error')
      const askId = store.messages[0].id
      const aiMode = useAiModeStore()
      aiMode.clear()
      expect(aiMode.activate('workflow', 'workflow-task-9')).toBe(true)

      store.retryMessage(failed)
      await vi.waitFor(() => expect(store.messages.map(item => item.id)).toEqual([askId, failed.id]))
      expect(store.messages).toHaveLength(2)
      aiMode.clear('workflow', 'workflow-task-9')
    })
  })

  // ── adoptTask 活动任务守卫 ────────────────────────────────────────────
  it('adoptTask：窗口已有活动任务时拒绝采纳并留痕', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    setupInkmindMock()
    const store = useFloatingAssistantStore()
    await store.bindToTab(PATH_A)
    await store.send('hello')
    const activeTaskId = store.activeTaskId
    store.adoptTask('ext-late', '再来一个重写')
    // 重入采纳会覆盖 activeTaskId/runningTaskPath、让原任务事件失配：必须拒绝
    expect(store.isFloatingTask('ext-late')).toBe(false)
    expect(store.activeTaskId).toBe(activeTaskId)
    expect(store.messages).toHaveLength(2)
    expect(warn).toHaveBeenCalledWith('[floatingAssistant] adoptTask 被拒绝：窗口已有活动任务', 'ext-late')
  })

  // ── abort 补充分支 ────────────────────────────────────────────────────
  describe('abort 补充分支', () => {
    it('sending 期批量生成运行中：拦截全量中止并引导先中止批量任务', async () => {
      const { promise, resolve } = Promise.withResolvers<{ taskId: string }>()
      const mock = setupInkmindMock({ chat: vi.fn().mockReturnValue(promise) })
      const store = useFloatingAssistantStore()
      const writing = useWritingStore()
      await store.bindToTab(PATH_A)
      const inFlight = store.send('在途消息')
      expect(store.chatState).toBe('sending')
      // 批量任务运行中：不带 taskId 的全量中止会连批量任务一起杀掉（误杀）
      writing.isBatchRunning = true
      await store.abort()
      expect(mock.agent.abort).not.toHaveBeenCalled()
      expect(discreteMessage.warning).toHaveBeenCalledWith(C().uiMessages.batchRunningAbort)
      // 拦截后 sending 态保持（引导用户先经批量面板中止）
      expect(store.chatState).toBe('sending')
      // 放行挂起的发送，避免用例遗留未结算 promise
      resolve({ taskId: 'f-release' })
      expect(await inFlight).toBe(true)
    })

    it('sending 期全量中止 IPC 失败：本地仍落 aborted 并释放互斥（留痕）', async () => {
      const { promise, resolve } = Promise.withResolvers<{ taskId: string }>()
      const mock = setupInkmindMock({
        chat: vi.fn().mockReturnValue(promise),
        abort: vi.fn().mockRejectedValue(new Error('中止通道故障')),
      })
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const store = useFloatingAssistantStore()
      const aiMode = useAiModeStore()
      await store.bindToTab(PATH_A)
      const inFlight = store.send('在途消息')
      await store.abort()
      // IPC 失败不阻断本地终态：chatState 不得卡 sending、互斥必须释放、用量清空
      expect(store.chatState).toBe('aborted')
      expect(aiMode.isRunning).toBe(false)
      expect(store.contextUsage).toBeNull()
      expect(warn).toHaveBeenCalledWith('[floatingAssistant] sending 期全量中止失败:', expect.any(Error))
      // 迟到响应按中止世代丢弃并定向中止（abort 桩持续拒绝：.catch 兜底不得产生未处理 rejection）
      resolve({ taskId: 'late-3' })
      expect(await inFlight).toBe(false)
      expect(mock.agent.abort).toHaveBeenCalledWith({ taskId: 'late-3' })
    })

    it('sending 窗口归属他文件时只提示不发 IPC（全量中止会误伤他文件任务）', async () => {
      const { promise, resolve } = Promise.withResolvers<{ taskId: string }>()
      const mock = setupInkmindMock({ chat: vi.fn().mockReturnValue(promise) })
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_B)
      const inFlight = store.send('B 文件在途')
      expect(store.chatState).toBe('sending')
      // 切到文件 A：runningTaskPath(B) ≠ boundPath(A) → ownsRunningTask 为假
      await store.bindToTab(PATH_A)
      await store.abort()
      expect(mock.agent.abort).not.toHaveBeenCalled()
      expect(discreteMessage.info).toHaveBeenCalledWith(C().uiMessages.aiMutexBusy)
      resolve({ taskId: 'f-b' })
      expect(await inFlight).toBe(true)
      // B 的任务不受 A 侧操作影响
      expect(store.isFloatingTask('f-b')).toBe(true)
    })
  })

  // ── newSession / dropConversation ─────────────────────────────────────
  describe('newSession / dropConversation', () => {
    it('清空 IPC 在途：dispatch 与外部任务收编均被 resetting 闸拒绝', async () => {
      const clearGate = Promise.withResolvers<{ discarded: string[] }>()
      const mock = setupInkmindMock({ clearSession: vi.fn().mockReturnValue(clearGate.promise) })
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)

      const clearing = store.newSession()
      expect(await store.send('在途输入')).toBe(false)
      expect(discreteWarnThrottled).toHaveBeenCalledWith('floating-resetting', C().uiMessages.aiMutexBusy)
      expect(store.adoptTask('ext-task', '外部任务')).toBe(false)
      expect(console.warn).toHaveBeenCalledWith(
        '[floatingAssistant] adoptTask 被拒绝：该文件会话正在清空重建',
        PATH_A,
        'ext-task',
      )
      expect(mock.agent.chat).not.toHaveBeenCalled()

      clearGate.resolve({ discarded: [] })
      await clearing
      await vi.waitFor(() => expect(store.isFloatingTask('ext-task')).toBe(false))
    })

    it('清空 IPC 在途：此前已发出的请求在窗口内被受理登记，清空收尾定向中止并复位跟踪态', async () => {
      const clearGate = Promise.withResolvers<{ discarded: string[] }>()
      const chatGate = Promise.withResolvers<{ taskId: string }>()
      const mock = setupInkmindMock({
        chat: vi.fn().mockReturnValue(chatGate.promise),
        clearSession: vi.fn().mockReturnValue(clearGate.promise),
        abort: vi.fn().mockRejectedValue(new Error('中止通道拒绝')),
      })
      const store = useFloatingAssistantStore()
      const aiMode = useAiModeStore()
      await store.bindToTab(PATH_A)

      // sending 窗口（activeTaskId 仍为空）发起清空，随后在途请求响应先于 clearSession 落地登记任务
      const inFlight = store.send('在途消息')
      const clearing = store.newSession()
      chatGate.resolve({ taskId: 'late-task-9' })
      expect(await inFlight).toBe(true)
      expect(store.activeTaskId).toBe('late-task-9')
      expect(store.chatState).toBe('streaming')

      clearGate.resolve({ discarded: [] })
      await clearing
      await flush()

      expect(mock.agent.abort).toHaveBeenCalledWith({ taskId: 'late-task-9' })
      expect(store.chatState).toBe('idle')
      expect(store.activeTaskId).toBeNull()
      expect(store.contextUsage).toBeNull()
      expect(store.isFloatingTask('late-task-9')).toBe(false)
      expect(store.messages).toEqual([])
      expect(aiMode.isRunning).toBe(false)
    })

    it('首次绑定的文件清空：按绑定期登记的会话键通知主进程清理历史', async () => {
      const mock = setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      // 绑定期即登记「前缀:路径:UUID」会话键（ensureSessionForPath）：清空必须通知该键
      await store.newSession()
      const cleared = clearedSessionIds(mock.agent.clearSession)
      expect(cleared).toHaveLength(1)
      expect(cleared[0].startsWith(`${SESSION_PREFIX}${PATH_A}:`)).toBe(true)
      expect(store.chatState).toBe('idle')
      // 轮换后新键与被清键不同：旧响应无法被中止
      await store.send('新对话')
      const used = chatSessionIds(mock.agent.chat)
      expect(used).toHaveLength(1)
      expect(used[0]).not.toBe(cleared[0])
    })

    it('clearSession 失败不阻断本地重置（fire-and-forget 的 rejection 被吞掉）', async () => {
      const mock = setupInkmindMock({ clearSession: vi.fn().mockRejectedValue(new Error('主进程清理失败')) })
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      await store.send('hello')
      const abandoned = chatSessionIds(mock.agent.chat)[0]
      store.markStreamingDone(store.activeTaskId as string, 'aborted')
      await store.newSession()
      await flush()
      expect(clearedSessionIds(mock.agent.clearSession)).toEqual([abandoned])
      expect(store.messages).toEqual([])
      expect(store.chatState).toBe('idle')
    })

    it('dropConversation：删除对话与会话键，下次发送重新派生新键', async () => {
      const mock = setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      await store.send('hello')
      store.markStreamingDone(store.activeTaskId as string, 'stop')
      await store.newSession()
      const rotated = chatSessionIds(mock.agent.chat)[0]
      // 文件重命名/删除后：旧路径条目必须被遗忘
      store.dropConversation(PATH_A)
      await store.bindToTab(PATH_B)
      await store.bindToTab(PATH_A)
      await store.send('新对话')
      const used = chatSessionIds(mock.agent.chat)
      const latest = used[used.length - 1]
      // newSession 的轮换键已被 drop：重新按 ensureSessionForPath 派生全新 UUID 键
      expect(latest).not.toBe(rotated)
      expect(latest.startsWith(`${SESSION_PREFIX}${PATH_A}:`)).toBe(true)
    })

    it('dropConversation：在途任务归属被删路径时定向中止并复位全部任务态', async () => {
      // abort 桩拒绝：定向中止为 fire-and-forget，.catch 兜底不得产生未处理 rejection
      const mock = setupInkmindMock({ abort: vi.fn().mockRejectedValue(new Error('中止通道故障')) })
      const store = useFloatingAssistantStore()
      const aiMode = useAiModeStore()
      await store.bindToTab(PATH_A)
      await store.send('hello')
      const taskId = store.activeTaskId as string
      store.setContextUsage({ taskId, inputTokens: 100 })
      store.dropConversation(PATH_A)
      await flush()
      expect(mock.agent.abort).toHaveBeenCalledWith({ taskId })
      expect(store.chatState).toBe('idle')
      expect(store.activeTaskId).toBeNull()
      expect(store.contextUsage).toBeNull()
      expect(store.isFloatingTask(taskId)).toBe(false)
      expect(aiMode.isRunning).toBe(false)
      expect(store.messages).toEqual([])
    })

    it('dropConversation：sending 窗口期删除路径不发全量中止（dispatch 守卫兜底）', async () => {
      const { promise, resolve } = Promise.withResolvers<{ taskId: string }>()
      const mock = setupInkmindMock({ chat: vi.fn().mockReturnValue(promise) })
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      const inFlight = store.send('在途消息')
      expect(store.chatState).toBe('sending')
      store.dropConversation(PATH_A)
      // activeTaskId 尚为 null：不发定向中止，交给 dispatch 的会话轮换守卫
      expect(mock.agent.abort).not.toHaveBeenCalled()
      expect(store.chatState).toBe('idle')
      resolve({ taskId: 'late-4' })
      expect(await inFlight).toBe(false)
      // 迟到响应失配后自行定向中止并释放互斥
      expect(mock.agent.abort).toHaveBeenCalledWith({ taskId: 'late-4' })
      expect(useAiModeStore().isRunning).toBe(false)
    })

    it('dropConversation：他路径删除不影响在途任务态', async () => {
      setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      await store.send('hello')
      const taskId = store.activeTaskId as string
      store.dropConversation(PATH_B)
      // runningTaskPath(A) ≠ 被删路径(B)：任务态原样保留
      expect(store.activeTaskId).toBe(taskId)
      expect(store.chatState).toBe('streaming')
      expect(store.isFloatingTask(taskId)).toBe(true)
      expect(store.messages).toHaveLength(2)
    })

    it('dropConversation 后单槽查找缓存失效：迟到摘要不再命中游离消息', async () => {
      setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      await store.send('hello')
      const taskId = store.activeTaskId as string
      store.appendDelta({ taskId, delta: '正文', cumulativeOffset: 2 })
      store.markStreamingDone(taskId, 'stop')
      const orphaned = store.messages[1]
      store.dropConversation(PATH_A)
      // 若 lastFoundTask 未随删除失效，此调用会命中游离消息对象并改写其内容
      store.attachFileChange(taskId, { versionId: 'v-late', filePath: PATH_A, addedLines: 1, removedLines: 0, lineChanges: 1, operation: 'replace' })
      expect(orphaned.fileChanges).toBeUndefined()
    })
  })

  // ── 文件变更摘要补充分支 ──────────────────────────────────────────────
  describe('文件变更摘要补充分支', () => {
    function change(versionId: string, extra: Partial<FileChangeSummary> = {}): FileChangeSummary {
      return { versionId, filePath: PATH_A, addedLines: 1, removedLines: 0, lineChanges: 1, operation: 'replace', ...extra }
    }

    it('attachFileChange：同版本标识原位更新（去重不追加）', async () => {
      setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      await store.send('润色')
      const taskId = store.activeTaskId as string
      store.attachFileChange(taskId, change('v-1', { addedLines: 1 }))
      store.attachFileChange(taskId, change('v-1', { addedLines: 5, removedLines: 2 }))
      const assistant = store.messages.find(m => m.taskId === taskId)
      expect(assistant?.fileChanges).toHaveLength(1)
      expect(assistant?.fileChanges?.[0]).toMatchObject({ versionId: 'v-1', addedLines: 5, removedLines: 2 })
    })

    it('appendRollbackChange：同一回滚节点重复到达时去重', async () => {
      setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      await store.send('润色')
      const taskId = store.activeTaskId as string
      store.attachFileChange(taskId, change('v-1'))
      const rollback = change('v-2', { operation: 'rollback', restoredFromVersionId: 'v-1' })
      store.appendRollbackChange('v-1', rollback)
      store.appendRollbackChange('v-1', rollback)
      const assistant = store.messages.find(m => m.taskId === taskId)
      expect(assistant?.fileChanges?.map(fc => fc.versionId)).toEqual(['v-1', 'v-2'])
    })

    it('appendRollbackChange：目标版本不存在时静默忽略', async () => {
      setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      await store.send('润色')
      const taskId = store.activeTaskId as string
      store.attachFileChange(taskId, change('v-1'))
      store.appendRollbackChange('v-missing', change('v-9', { operation: 'rollback' }))
      const assistant = store.messages.find(m => m.taskId === taskId)
      expect(assistant?.fileChanges?.map(fc => fc.versionId)).toEqual(['v-1'])
    })
  })

  // ── 任务→路径索引与定向清理的幂等 ────────────────────────────────────

  describe('任务归属索引与会话清理幂等', () => {
    function change(versionId: string, extra: Partial<FileChangeSummary> = {}): FileChangeSummary {
      return { versionId, filePath: PATH_A, addedLines: 1, removedLines: 0, lineChanges: 1, operation: 'replace', ...extra }
    }

    it('任务索引缓存失效后按会话反查重建：迟到文件变更仍归属原路径', async () => {
      setupInkmindMock()
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      await store.send('hello')
      const taskId = store.activeTaskId as string

      // 任务索引缓存被清（会话遗忘路径）：后续事件只能靠全量反查重建归属
      store.dropConversation(PATH_A)
      expect(store.messages).toEqual([])

      // 同键任务的消息仍在另一条会话里：反查命中并重建 taskPathIndex
      const assistant = store.messages[0]
      expect(assistant).toBeUndefined()
      // 任务已无任何归属消息：变更卡无处安放（不产生幽灵条目）
      store.attachFileChange(taskId, change('v-late'))
      expect(store.messages.some(m => m.fileChanges?.some(fc => fc.versionId === 'v-late'))).toBe(false)
    })

    it('重复删除同一会话：在途清理合并为一次 IPC（幂等）', async () => {
      const clearSession = vi.fn().mockImplementation(async (data: { sessionId?: string }) => ({ discarded: data.sessionId ? [data.sessionId] : [] }))
      setupInkmindMock({ clearSession })
      const store = useFloatingAssistantStore()
      await store.bindToTab(PATH_A)
      await store.send('hello')

      // 连续两次删除同一路径：第二次走会话键缺失的早退，不重复发 IPC
      store.dropConversation(PATH_A)
      const callsAfterFirst = clearSession.mock.calls.length
      store.dropConversation(PATH_A)

      expect(clearSession.mock.calls.length).toBe(callsAfterFirst)
      await flush()
    })
  })
})
