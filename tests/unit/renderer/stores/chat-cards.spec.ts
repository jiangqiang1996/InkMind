/**
 * 会话卡片 store 行为单测：深度思考/工具调用/子代理调用卡片的数据流与导航。
 *
 * 覆盖：
 * - 子会话 reasoning 事件累积为内部会话 Think 数据（dsh-web 范式）
 * - 工具事件 callId 配对（start/end 合并为单卡片）与摘要回填
 * - done/error 终态清理 loading 态
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useChatStore } from '../../../../src/renderer/stores/chat'
import type { SubSessionEventPayload, ToolEventPayload } from '../../../../src/shared/types/agent'

/** 构造一条带 streaming assistant 消息的初始状态（taskId 固定为 'task-1'，事件构造经 subEvent 共用） */
function seedStreamingTask(store: ReturnType<typeof useChatStore>): void {
  const messages = store.messages
  messages.push({
    id: 'msg-1',
    role: 'assistant',
    content: '',
    timestamp: new Date().toISOString(),
    taskId: 'task-1',
    streamState: 'streaming',
  })
}

function subEvent(phase: SubSessionEventPayload['phase'], extra: Partial<SubSessionEventPayload> = {}): SubSessionEventPayload {
  return { taskId: 'task-1', subTaskId: 'sub-1', agentId: 'novel-writer', phase, ...extra }
}

describe('会话卡片 store：子代理内部会话数据流', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.spyOn(console, 'error').mockImplementation(() => {})
    globalThis.window = { inkmind: { agent: {} } } as unknown as Window & typeof globalThis
  })

  afterEach(() => {
    vi.restoreAllMocks()
    Reflect.deleteProperty(globalThis, 'window')
  })

  it('reasoning 事件按 subTaskId 累积为内部思考数据', () => {
    const store = useChatStore()
    seedStreamingTask(store)

    store.appendSubSessionEvent(subEvent('reasoning', { delta: '先分析章节结构…' }))
    store.appendSubSessionEvent(subEvent('reasoning', { delta: '再检索设定冲突…' }))

    const sub = store.messages[0].subSessions?.[0]
    expect(sub).toBeTruthy()
    expect(sub!.reasoning?.content).toBe('先分析章节结构…再检索设定冲突…')
    expect(sub!.reasoning?.loading).toBe(true)
  })

  it('tool 事件以 callId 配对：start/end 合并为单卡片并携带摘要', () => {
    const store = useChatStore()
    seedStreamingTask(store)

    store.appendSubSessionEvent(subEvent('tool', {
      tool: 'read', toolPhase: 'start', callId: 'call-9', paramsSummary: '正文/第一章.txt',
    }))
    store.appendSubSessionEvent(subEvent('tool', {
      tool: 'read', toolPhase: 'end', callId: 'call-9', resultSummary: '文件内容…',
    }))

    const tools = store.messages[0].subSessions?.[0]?.toolEvents
    expect(tools).toHaveLength(1)
    expect(tools![0].id).toBe('call-9')
    expect(tools![0].paramsSummary).toBe('正文/第一章.txt')
    expect(tools![0].resultSummary).toBe('文件内容…')
    expect(tools![0].loading).toBe(false)
  })

  it('delta 流累积子代理输出，done 收口并清理 loading', () => {
    const store = useChatStore()
    seedStreamingTask(store)

    store.appendSubSessionEvent(subEvent('delta', { delta: '第一章草稿' }))
    store.appendSubSessionEvent(subEvent('reasoning', { delta: '思考' }))
    store.appendSubSessionEvent(subEvent('tool', { tool: 'write', toolPhase: 'start', callId: 'c1' }))
    store.appendSubSessionEvent(subEvent('done', {
      summary: '已完成第一章草稿',
    }))

    const sub = store.messages[0].subSessions?.[0]
    expect(sub!.status).toBe('done')
    expect(sub!.text).toBe('第一章草稿')
    expect(sub!.reasoning?.loading).toBe(false)
    expect(sub!.toolEvents![0].loading).toBe(false)
    // 提案车道退役：子会话卡片不再承载提案路径
    expect(sub).not.toHaveProperty('proposalPaths')
  })

  it('error 相位标记失败并保留已有输出', () => {
    const store = useChatStore()
    seedStreamingTask(store)

    store.appendSubSessionEvent(subEvent('delta', { delta: '部分输出' }))
    store.appendSubSessionEvent(subEvent('error', { error: '模型请求失败' }))

    const sub = store.messages[0].subSessions?.[0]
    expect(sub!.status).toBe('error')
    expect(sub!.error).toBe('模型请求失败')
    expect(sub!.text).toBe('部分输出')
  })
})

describe('会话卡片 store：主消息工具卡片 callId 配对', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    globalThis.window = { inkmind: { agent: {} } } as unknown as Window & typeof globalThis
  })

  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'window')
  })

  it('同 callId 的 start/end 更新同一卡片', () => {
    const store = useChatStore()
    seedStreamingTask(store)

    const start: ToolEventPayload = { taskId: 'task-1', tool: 'read', phase: 'start', callId: 'call-A', paramsSummary: '总纲/00.md' }
    const end: ToolEventPayload = { taskId: 'task-1', tool: 'read', phase: 'end', callId: 'call-A', resultSummary: '已读取', success: true }
    store.appendToolEvent(start)
    store.appendToolEvent(end)

    expect(store.messages[0].toolEvents).toHaveLength(1)
    expect(store.messages[0].toolEvents![0]).toMatchObject({
      id: 'call-A', paramsSummary: '总纲/00.md', resultSummary: '已读取', success: true, loading: false,
    })
  })
})

describe('会话卡片 store：上下文压缩检查点', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    globalThis.window = { inkmind: { agent: {} } } as unknown as Window & typeof globalThis
  })

  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'window')
  })

  it('同会话的 compaction 事件追加一条空正文卡片消息（官方字段逐项透传）', () => {
    const store = useChatStore()
    store.appendCompaction({
      sessionId: store.sessionId,
      taskId: 'task-1',
      compactionId: 'cmp-1',
      shadowedCount: 4,
      shadowedTokens: 1200,
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    })

    expect(store.messages).toHaveLength(1)
    expect(store.messages[0]).toMatchObject({
      role: 'assistant',
      content: '',
      streamState: 'done',
      compaction: {
        compactionId: 'cmp-1',
        shadowedCount: 4,
        shadowedTokens: 1200,
        provider: 'deepseek-official',
        model: 'deepseek-chat',
      },
    })
  })

  it('压缩发生在在制回复之前：卡片插在流式消息前，压缩后的正文留在卡片下方', () => {
    const store = useChatStore()
    const streaming = {
      id: 'streaming-1',
      role: 'assistant' as const,
      content: '',
      timestamp: new Date().toISOString(),
      streamState: 'streaming' as const,
      taskId: 'task-1',
    }
    store.messages.push(streaming)
    store.appendCompaction({
      sessionId: store.sessionId,
      taskId: 'task-1',
      compactionId: 'cmp-1',
      shadowedCount: 4,
      shadowedTokens: 1200,
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    })

    expect(store.messages).toHaveLength(2)
    expect(store.messages[0].compaction?.compactionId).toBe('cmp-1')
    expect(store.messages[1].id).toBe('streaming-1')
  })

  it('其它会话的 compaction 事件被忽略（归属判据取会话键）', () => {
    const store = useChatStore()
    store.appendCompaction({
      sessionId: 'other-session',
      taskId: 'task-1',
      compactionId: 'cmp-1',
      shadowedCount: 4,
      shadowedTokens: 1200,
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    })
    expect(store.messages).toHaveLength(0)
  })
})
