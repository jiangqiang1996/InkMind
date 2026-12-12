/**
 * floatingAssistant store —— 选区快捷动作与「开始一次新的使用」契约
 *
 * 产品契约（0.9.2 悬浮窗交互优化）：
 * - 选区快捷动作（润色/扩写/缩句/重写…）= 一次全自动使用：打开悬浮窗 → 带上选区提交提示词 → 开始对话。
 * - 一轮快捷动作 = 一次全新的使用：上一轮的对话记录与状态展示（用量读数/运行标记/临时模型与档位）
 *   一律不得残留到新一轮。
 * - 清空必须发生在发送之前：清空会轮换会话键，若落在发送之后，在途请求会被判定为
 *   「会话已轮换」而中止、刚推入的用户气泡也会被抹掉（用户看到的是空浮窗 + 没有反应）。
 * - 有在途任务时不发起新一轮（互斥），也不清空：重开浮窗只为查看进度与中止。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setTimeout as delay } from 'node:timers/promises'
import { setActivePinia, createPinia } from 'pinia'
import { useFloatingAssistantStore } from '@/renderer/stores/floatingAssistant'
import { useAiModeStore } from '@/renderer/stores/aiMode'
import type { EditorSelection } from '@shared/types'
import { C } from '@shared/app-config'

vi.mock('@/renderer/composables/discrete', () => ({
  discreteMessage: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn() },
  discreteWarnThrottled: vi.fn(),
}))

const PATH_A = '正文/第一章.txt'
const PATH_B = '正文/第二章.txt'
const SESSION_PREFIX = C().paths.floatingSessionPrefix

/** 选区夹具（行号为 0 基，与编辑器 captureSelection 同口径） */
const SELECTION: EditorSelection = { text: '第二段：他独自走在回家的路上。', startLine: 2, endLine: 2 }

function setupInkmindMock(overrides: Record<string, unknown> = {}) {
  const agent = {
    chat: vi.fn().mockResolvedValue({ taskId: 'f-1' }),
    abort: vi.fn().mockResolvedValue({ aborted: true, taskIds: [] }),
    resolveByPath: vi.fn().mockResolvedValue({ agentId: C().agents.writerId, matchedPrefix: '正文/' }),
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

/** chat 调用载荷 */
function chatPayload(agent: { chat: { mock: { calls: unknown[][] } } }, index = 0): Record<string, unknown> {
  const payload = agent.chat.mock.calls[index]?.[0]
  if (!payload || typeof payload !== 'object') throw new Error('chat 调用载荷缺失')
  return payload as Record<string, unknown>
}

/** clearSession 调用载荷里的会话键 */
function sessionIdOf(payload: unknown): string {
  if (payload && typeof payload === 'object' && 'sessionId' in payload && typeof payload.sessionId === 'string') {
    return payload.sessionId
  }
  throw new Error('clearSession 调用载荷缺少 sessionId')
}

describe('floatingAssistant store —— 选区快捷动作（一次全新的全自动使用）', () => {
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

  it('runSelectionAction：自动打开浮窗并提交提示词，随请求带上选区与 rewrite 动作', async () => {
    const { agent } = setupInkmindMock()
    const store = useFloatingAssistantStore()
    await store.bindToTab(PATH_A)
    expect(store.open).toBe(false)

    const accepted = await store.runSelectionAction('润色以下内容：\n\n第二段：他独自走在回家的路上。', SELECTION)

    expect(accepted).toBe(true)
    // 全自动：浮窗自己开起来
    expect(store.open).toBe(true)
    // 提示词已提交，携带选区与改写动作（选区行号 1 基，与主进程改写指令口径一致）
    expect(agent.chat).toHaveBeenCalledTimes(1)
    const payload = chatPayload(agent)
    expect(payload.floating).toBe(true)
    expect(payload.sourcePath).toBe(PATH_A)
    expect(payload.text).toContain('润色以下内容')
    expect(payload.selectedText).toBe(SELECTION.text)
    expect(payload.selectionRange).toEqual({ startLine: 3, endLine: 3 })
    expect(payload.actionType).toBe('rewrite')
    // 受理后选区清空（避免后续追问被误判为改写）
    expect(store.selection).toBeNull()
  })

  it('runSelectionAction：开窗与发送同拍完成——在途请求不被延后的清空打成「会话已轮换」', async () => {
    const { agent } = setupInkmindMock()
    const store = useFloatingAssistantStore()
    await store.bindToTab(PATH_A)

    await store.runSelectionAction('润色以下内容：\n\n选中文字', SELECTION)
    // 让出微任务与宏任务：任何「延后到下一拍才执行的清空」都会在此暴露
    await delay(0)
    await delay(0)

    // 旧实现把「开窗」与「清空」拆成两处（开窗沿的 watch 延后到微任务才清空）：
    // 清空落在发送之后 → 会话键被轮换 → 在途请求被判会话已轮换而中止、用户气泡被抹掉
    expect(agent.abort).not.toHaveBeenCalled()
    expect(store.chatState).toBe('streaming')
    expect(store.messages).toHaveLength(2)
    expect(store.messages[0]?.role).toBe('user')
    expect(store.messages[1]?.role).toBe('assistant')
  })

  it('runSelectionAction：上一轮对话与状态展示一律不残留到新一轮', async () => {
    const { agent } = setupInkmindMock()
    const store = useFloatingAssistantStore()
    await store.bindToTab(PATH_A)

    // 上一轮：一次完整对话 + 任务用量读数 + 临时模型与档位覆盖
    await store.send('第一轮')
    const firstTaskId = store.activeTaskId as string
    store.setContextUsage({ taskId: firstTaskId, contextWindow: 100, inputTokens: 50 })
    store.setSessionModelId('p1:m1')
    store.setSessionThinkingLevel('high')
    store.markStreamingDone(firstTaskId, 'stop')
    expect(store.messages).toHaveLength(2)
    expect(store.sessionModelId).toBe('p1:m1')
    const firstSessionId = chatPayload(agent).sessionId as string

    await store.runSelectionAction('润色以下内容：\n\n选中文字', SELECTION)
    await delay(0)

    // 新一轮只保留本轮消息，上一轮的对话记录不再展示
    expect(store.messages).toHaveLength(2)
    expect(store.messages[0]?.content).toContain('润色以下内容')
    expect(store.messages.some(message => message.content === '第一轮')).toBe(false)
    // 状态展示归零：用量读数、临时模型与档位覆盖
    expect(store.contextUsage).toBeNull()
    expect(store.sessionModelId).toBeNull()
    expect(store.sessionThinkingLevel).toBeNull()
    // 会话键已轮换：新一轮不复用上一轮的会话（旧 dsh 产物经 clearSession 清理）
    const secondSessionId = chatPayload(agent, 1).sessionId as string
    expect(secondSessionId).not.toBe(firstSessionId)
    const cleared = agent.clearSession.mock.calls.map(call => sessionIdOf(call[0]))
    expect(cleared).toContain(firstSessionId)
  })

  it('runSelectionAction：有在途任务时拒绝发起新一轮，且不清空上一轮', async () => {
    const { agent } = setupInkmindMock()
    const store = useFloatingAssistantStore()
    await store.bindToTab(PATH_A)
    await store.send('第一轮')
    const before = store.messages.length
    expect(store.hasActiveTask).toBe(true)

    const accepted = await store.runSelectionAction('润色以下内容：\n\n选中文字', SELECTION)

    expect(accepted).toBe(false)
    expect(agent.chat).toHaveBeenCalledTimes(1)
    expect(store.messages).toHaveLength(before)
    expect(store.hasActiveTask).toBe(true)
  })

  it('runSelectionAction：绑定解析在途时拒绝发起新一轮，且不清空上一轮', async () => {
    const { agent } = setupInkmindMock()
    const store = useFloatingAssistantStore()
    await store.bindToTab(PATH_A)
    await store.send('第一轮')

    // 切到另一个文件：resolveByPath 迟迟不回，绑定世代不一致（此刻发出会「新文件 + 旧代理」失配）
    agent.resolveByPath.mockImplementation(() => new Promise(() => { /* 永不结算：模拟解析在途 */ }))
    void store.bindToTab(PATH_B)

    const accepted = await store.runSelectionAction('润色以下内容：\n\n选中文字', SELECTION)

    expect(accepted).toBe(false)
    expect(agent.chat).toHaveBeenCalledTimes(1)
    // 拒绝时不得清空上一轮（清空会轮换会话键、抹掉上一轮对话）
    expect(agent.clearSession).not.toHaveBeenCalled()
    // 拒绝时不开窗：用户原样停在编辑器里，选区入口不被顶掉
    expect(store.open).toBe(false)
  })

  it('runSelectionAction：互斥槽位被别宿主面占用时拒绝发起新一轮，且不清空上一轮', async () => {
    const { agent } = setupInkmindMock()
    const store = useFloatingAssistantStore()
    await store.bindToTab(PATH_A)
    await store.send('第一轮')
    store.markStreamingDone(store.activeTaskId as string, 'stop')
    const before = store.messages.length
    // 右侧 AI 面板占槽（全局单任务互斥）
    expect(useAiModeStore().activate('chat')).toBe(true)

    const accepted = await store.runSelectionAction('润色以下内容：\n\n选中文字', SELECTION)

    expect(accepted).toBe(false)
    expect(agent.chat).toHaveBeenCalledTimes(1)
    expect(store.messages).toHaveLength(before)
  })

  it('runSelectionAction：空提示词拒绝发起（无谓清空上一轮）', async () => {
    const { agent } = setupInkmindMock()
    const store = useFloatingAssistantStore()
    await store.bindToTab(PATH_A)
    await store.send('第一轮')
    const before = store.messages.length

    const accepted = await store.runSelectionAction('   ', SELECTION)

    expect(accepted).toBe(false)
    expect(agent.chat).toHaveBeenCalledTimes(1)
    expect(store.messages).toHaveLength(before)
  })

  it('runSelectionAction：未绑定文件时拒绝发起（浮窗无宿主文件可改写）', async () => {
    const { agent } = setupInkmindMock()
    const store = useFloatingAssistantStore()

    const accepted = await store.runSelectionAction('润色以下内容：\n\n选中文字', SELECTION)

    expect(accepted).toBe(false)
    expect(agent.chat).not.toHaveBeenCalled()
    expect(store.open).toBe(false)
  })
})

describe('floatingAssistant store —— 浮窗开关与「开始一次新的使用」', () => {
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

  it('openDock：打开即开始一次新的使用（清空上一轮对话与状态展示）', async () => {
    const { agent } = setupInkmindMock()
    const store = useFloatingAssistantStore()
    await store.bindToTab(PATH_A)
    await store.send('第一轮')
    store.markStreamingDone(store.activeTaskId as string, 'stop')
    const firstSessionId = chatPayload(agent).sessionId as string

    store.openDock()
    await delay(0)

    expect(store.open).toBe(true)
    expect(store.messages).toEqual([])
    expect(store.contextUsage).toBeNull()
    const cleared = agent.clearSession.mock.calls.map(call => sessionIdOf(call[0]))
    expect(cleared).toContain(firstSessionId)
  })

  it('openDock：有在途任务时不清空（重开只为查看进度与中止）', async () => {
    const { agent } = setupInkmindMock()
    const store = useFloatingAssistantStore()
    await store.bindToTab(PATH_A)
    await store.send('第一轮')
    const before = store.messages.length

    store.openDock()

    expect(store.open).toBe(true)
    // 在途流式不得落进空会话：进度与停止入口都要留住
    expect(store.messages).toHaveLength(before)
    expect(store.chatState).toBe('streaming')
    expect(agent.clearSession).not.toHaveBeenCalled()
  })

  it('beginUse：有在途任务时不清空（与 openDock 同口径）', async () => {
    const { agent } = setupInkmindMock()
    const store = useFloatingAssistantStore()
    await store.bindToTab(PATH_A)
    await store.send('第一轮')
    const before = store.messages.length

    store.beginUse()

    expect(store.messages).toHaveLength(before)
    expect(store.chatState).toBe('streaming')
  })

  it('closeDock / toggleDock：关闭只隐藏视图，不中止在途任务', async () => {
    const { agent } = setupInkmindMock()
    const store = useFloatingAssistantStore()
    await store.bindToTab(PATH_A)

    store.openDock()
    expect(store.open).toBe(true)
    store.closeDock()
    expect(store.open).toBe(false)
    // 关闭不中止任务：互斥与运行态保持
    expect(agent.abort).not.toHaveBeenCalled()

    store.toggleDock()
    expect(store.open).toBe(true)
    store.toggleDock()
    expect(store.open).toBe(false)
  })
})

describe('floatingAssistant store —— adoptTask 互斥槽位守卫', () => {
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

  it('异模式槽位占用时拒绝采纳且不清他任务槽位；assistant 残留槽照常收编', async () => {
    const store = useFloatingAssistantStore()
    await store.bindToTab(PATH_A)
    const aiMode = useAiModeStore()
    // 提交→采纳窗口内右栏对话/流水线合法占槽（ArticleRewriteDialog 预检只覆盖提交前一刻）：
    // 拒绝采纳，槽位原样保留——无参 clear 会抹掉在跑任务的互斥（chat store 同纪律）
    aiMode.activate('pipeline', 'pipe-task-1')
    expect(store.adoptTask('task-a', '提示词')).toBe(false)
    expect(aiMode.activeMode).toBe('pipeline')
    expect(aiMode.taskId).toBe('pipe-task-1')
    // assistant 陈旧槽（受理窗口残留）：定向清理后照常收编新任务
    aiMode.clear()
    aiMode.activate('assistant', 'stale-task')
    expect(store.adoptTask('task-b', '提示词')).toBe(true)
    expect(aiMode.activeMode).toBe('assistant')
    expect(aiMode.taskId).toBe('task-b')
  })
})
