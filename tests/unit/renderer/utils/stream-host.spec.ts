/**
 * 流式消息宿主单测（src/renderer/utils/stream-host.ts）
 *
 * 覆盖编排层契约（归约细节归 message-stream.spec，此处用真实 buffers + 最小消息桩观察编排行为）：
 * - 事件分发：streaming 消息到达即归约；终态消息迟到事件丢弃；无归属消息早到事件入缓冲
 * - 缓冲生命周期：flushPendingEvents 按入队顺序跨类型回放；孤儿任务终态 discard 释放缓冲
 * - markStreamingDone：定格/truncated/aborted 迁移、终态守卫（迟到 DONE 不覆盖 error）、
 *   空产出置失败、releaseTask 各路径必达、活动任务状态迁移（done/aborted/error）
 * - markStreamingError：decorateError 装饰、终态守卫（迟到 AGENT_ERROR 不覆盖已终态）、返回值语义
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createStreamHost, findMessageWithSubSession, type StreamHostHooks } from '@renderer/utils/stream-host'
import { createStreamEventBuffers } from '@renderer/utils/message-stream'
import type { ChatMessage } from '@shared/types'
import type { ReasoningPayload, SubSessionEventPayload, ToolEventPayload } from '@shared/types/agent'

function streamingMessage(id = 'm1'): ChatMessage {
  return { id, role: 'assistant', content: '', timestamp: '2026-01-01T00:00:00Z', streamState: 'streaming' }
}

function reasoning(taskId: string, delta: string): ReasoningPayload {
  return { taskId, delta }
}

function toolEvent(taskId: string, overrides: Partial<ToolEventPayload> = {}): ToolEventPayload {
  return { taskId, tool: 'read', phase: 'start', ...overrides }
}

function subEvent(taskId: string, overrides: Partial<SubSessionEventPayload> = {}): SubSessionEventPayload {
  return { taskId, subTaskId: 'sub-1', agentId: 'novel-general', phase: 'delta', delta: '子会话增量', ...overrides }
}

interface Harness {
  host: ReturnType<typeof createStreamHost>
  buffers: ReturnType<typeof createStreamEventBuffers>
  messages: Map<string, ChatMessage>
  releaseTask: ReturnType<typeof vi.fn<(taskId: string) => void>>
  onTaskSettled: ReturnType<typeof vi.fn<(taskId: string, next: 'done' | 'error' | 'aborted') => void>>
  setActive(active: boolean): void
}

/** 装配宿主：真实缓冲 + Map 消息查找；activeTask 可切换，decorateError 按用例注入 */
function setup(options: { active?: boolean; decorateError?: (error: string) => string; logLabel?: string } = {}): Harness {
  const buffers = createStreamEventBuffers()
  const messages = new Map<string, ChatMessage>()
  let active = options.active ?? true
  const releaseTask = vi.fn<(taskId: string) => void>()
  const onTaskSettled = vi.fn<(taskId: string, next: 'done' | 'error' | 'aborted') => void>()
  const hooks: StreamHostHooks = {
    findMessage: taskId => messages.get(taskId),
    releaseTask,
    ...(options.decorateError ? { decorateError: options.decorateError } : {}),
    ...(options.logLabel ? { logLabel: options.logLabel } : {}),
    isActiveTask: () => active,
    onTaskSettled,
  }
  return {
    host: createStreamHost(buffers, hooks),
    buffers,
    messages,
    releaseTask,
    onTaskSettled,
    setActive: next => { active = next },
  }
}

beforeEach(() => {
  // DEV 构建逐事件诊断留痕会刷屏：静默 console.log（不干扰断言）
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

describe('事件分发', () => {
  it('streaming 消息在位：delta 立即归约进正文', () => {
    const h = setup()
    const msg = streamingMessage()
    h.messages.set('t1', msg)
    h.host.appendDelta('t1', '你好')
    h.host.appendDelta('t1', '，世界')
    expect(msg.content).toBe('你好，世界')
  })

  it('终态消息：迟到 delta/reasoning/tool/subSession 全部丢弃且不入缓冲', () => {
    const h = setup()
    const msg = streamingMessage()
    msg.streamState = 'done'
    h.messages.set('t1', msg)
    h.host.appendDelta('t1', '迟到正文')
    h.host.appendReasoning(reasoning('t1', '迟到思考'))
    h.host.appendToolEvent(toolEvent('t1'))
    h.host.appendSubSessionEvent(subEvent('t1'))
    expect(msg.content).toBe('')
    expect(msg.timeline ?? []).toEqual([])
    // 丢弃而非缓冲：换入一条全新 streaming 消息再冲刷，缓冲必须为空（迟到事件不得复活）
    h.messages.set('t1', streamingMessage())
    h.host.flushPendingEvents('t1')
    const fresh = h.messages.get('t1')!
    expect(fresh.content).toBe('')
    expect(fresh.timeline ?? []).toEqual([])
  })

  it('无归属消息（早到事件）：delta/reasoning/tool/subSession 均入缓冲', () => {
    const h = setup()
    h.host.appendDelta('t1', '早到正文')
    h.host.appendReasoning(reasoning('t1', '早到思考'))
    h.host.appendToolEvent(toolEvent('t1', { callId: 'c1' }))
    h.host.appendSubSessionEvent(subEvent('t1'))
    // 消息尚未创建：无任何归约目标，冲刷前内容保持初始
    const msg = streamingMessage()
    h.messages.set('t1', msg)
    h.host.flushPendingEvents('t1')
    expect(msg.content).toBe('早到正文')
    expect(msg.timeline?.map(item => item.kind)).toEqual(['text', 'reasoning', 'tool', 'sub'])
  })
})

describe('缓冲生命周期', () => {
  it('flushPendingEvents 严格按入队顺序跨类型回放（时间线语义）', () => {
    const h = setup()
    h.host.appendReasoning(reasoning('t1', '思考一'))
    h.host.appendDelta('t1', '正文一')
    h.host.appendReasoning(reasoning('t1', '思考二'))
    h.host.appendDelta('t1', '正文二')
    const msg = streamingMessage()
    h.messages.set('t1', msg)
    h.host.flushPendingEvents('t1')
    expect(msg.timeline?.map(item => item.kind)).toEqual(['reasoning', 'text', 'reasoning', 'text'])
    expect(msg.content).toBe('正文一正文二')
  })

  it('冲刷后缓冲清空：二次 flush 不重复回放', () => {
    const h = setup()
    h.host.appendDelta('t1', '一次')
    const msg = streamingMessage()
    h.messages.set('t1', msg)
    h.host.flushPendingEvents('t1')
    h.host.flushPendingEvents('t1')
    expect(msg.content).toBe('一次')
  })

  it('孤儿任务（无归属消息）终态：按 taskId 丢弃缓冲，不波及其它任务', () => {
    const h = setup()
    h.host.appendDelta('orphan', '孤儿正文')
    h.host.appendDelta('kept', '他人正文')
    h.host.markStreamingDone('orphan')
    // 孤儿任务的消息此后即使被创建，冲刷也拿不到已丢弃的事件
    const late = streamingMessage()
    h.messages.set('orphan', late)
    h.host.flushPendingEvents('orphan')
    expect(late.content).toBe('')
    // 其它任务的缓冲不受影响
    const keptMsg = streamingMessage()
    h.messages.set('kept', keptMsg)
    h.host.flushPendingEvents('kept')
    expect(keptMsg.content).toBe('他人正文')
  })

  it('markStreamingError 的孤儿路径同样丢弃缓冲', () => {
    const h = setup()
    h.host.appendDelta('orphan', '孤儿正文')
    h.host.markStreamingError('orphan', '失败')
    const late = streamingMessage()
    h.messages.set('orphan', late)
    h.host.flushPendingEvents('orphan')
    expect(late.content).toBe('')
  })
})

describe('markStreamingDone', () => {
  it('在制消息定格为 done：返回 true，releaseTask 到达，活动任务迁移 done', () => {
    const h = setup()
    const msg = streamingMessage()
    h.messages.set('t1', msg)
    h.host.appendDelta('t1', '有产出')
    expect(h.host.markStreamingDone('t1')).toBe(true)
    expect(msg.streamState).toBe('done')
    expect(h.releaseTask).toHaveBeenCalledWith('t1')
    expect(h.onTaskSettled).toHaveBeenCalledWith('t1', 'done')
  })

  it('truncated=true 置消息截断标记', () => {
    const h = setup()
    const msg = streamingMessage()
    h.messages.set('t1', msg)
    h.host.appendDelta('t1', '半截内容')
    h.host.markStreamingDone('t1', 'stop', true)
    expect(msg.truncated).toBe(true)
    expect(msg.durationMs).toBeUndefined()
    expect(h.onTaskSettled).toHaveBeenCalledWith('t1', 'done')
  })

  it('正常完成记录整轮耗时（最小 1 秒）；中止不写耗时', () => {
    const h = setup()
    const done = streamingMessage('m-done')
    h.messages.set('m-done', done)
    h.host.appendDelta('m-done', '完成')
    h.host.markStreamingDone('m-done')
    expect(done.durationMs).toBeGreaterThanOrEqual(1000)
    const aborted = streamingMessage('m-aborted')
    h.messages.set('m-aborted', aborted)
    h.messages.set('t1', aborted)
    h.host.appendDelta('t1', '部分')
    h.host.markStreamingDone('t1', 'aborted')
    expect(aborted.aborted).toBe(true)
    expect(aborted.durationMs).toBeUndefined()
  })

  it('aborted 收尾：消息置中止标记，活动任务迁移 aborted', () => {
    const h = setup()
    const msg = streamingMessage()
    h.messages.set('t1', msg)
    h.host.appendDelta('t1', '部分产出')
    expect(h.host.markStreamingDone('t1', 'aborted')).toBe(true)
    expect(msg.streamState).toBe('done')
    expect(msg.aborted).toBe(true)
    expect(h.onTaskSettled).toHaveBeenCalledWith('t1', 'aborted')
  })

  it('done 到达时无任何可见产出：消息置失败，活动任务迁移 error', () => {
    const h = setup()
    const msg = streamingMessage()
    h.messages.set('t1', msg)
    expect(h.host.markStreamingDone('t1')).toBe(true)
    expect(msg.streamState).toBe('error')
    expect(msg.failureReason).toBeTruthy()
    expect(h.onTaskSettled).toHaveBeenCalledWith('t1', 'error')
  })

  it('终态守卫：中止失败已置 error 后，迟到的 DONE 不得覆盖回 done', () => {
    const h = setup()
    const msg = streamingMessage()
    h.messages.set('t1', msg)
    h.host.appendDelta('t1', '有产出')
    h.host.markStreamingError('t1', '中止失败')
    expect(h.host.markStreamingDone('t1')).toBe(false)
    expect(msg.streamState).toBe('error')
    // 迟到 DONE 仍释放任务簿记，但不再迁移活动状态
    expect(h.releaseTask).toHaveBeenCalledWith('t1')
    expect(h.onTaskSettled).toHaveBeenCalledTimes(1)
  })

  it('非活动任务终态：不迁移宿主全局状态，簿记照常释放', () => {
    const h = setup({ active: false })
    const msg = streamingMessage()
    h.messages.set('t1', msg)
    h.host.appendDelta('t1', '后台产出')
    h.host.markStreamingDone('t1')
    expect(msg.streamState).toBe('done')
    expect(h.releaseTask).toHaveBeenCalledWith('t1')
    expect(h.onTaskSettled).not.toHaveBeenCalled()
  })

  it('孤儿 DONE：返回 false，活动任务仍按 stop 迁移 done', () => {
    const h = setup()
    expect(h.host.markStreamingDone('ghost')).toBe(false)
    expect(h.releaseTask).toHaveBeenCalledWith('ghost')
    expect(h.onTaskSettled).toHaveBeenCalledWith('ghost', 'done')
  })
})

describe('markStreamingError', () => {
  it('在制消息定格为 error：原始错误入 failureReason，活动任务迁移 error', () => {
    const h = setup()
    const msg = streamingMessage()
    h.messages.set('t1', msg)
    expect(h.host.markStreamingError('t1', '模型超时')).toBe(true)
    expect(msg.streamState).toBe('error')
    expect(msg.failureReason).toBe('模型超时')
    expect(h.releaseTask).toHaveBeenCalledWith('t1')
    expect(h.onTaskSettled).toHaveBeenCalledWith('t1', 'error')
  })

  it('decorateError 注入时错误文案经装饰后落消息', () => {
    const h = setup({ decorateError: error => `请求失败：${error}` })
    const msg = streamingMessage()
    h.messages.set('t1', msg)
    h.host.markStreamingError('t1', '模型超时')
    expect(msg.failureReason).toBe('请求失败：模型超时')
  })

  it('终态守卫：本地已置 done/aborted 后，迟到的 AGENT_ERROR 不覆盖、返回 false', () => {
    const h = setup()
    const msg = streamingMessage()
    h.messages.set('t1', msg)
    h.host.appendDelta('t1', '有产出')
    h.host.markStreamingDone('t1', 'aborted')
    expect(h.host.markStreamingError('t1', '迟到错误')).toBe(false)
    expect(msg.streamState).toBe('done')
    expect(msg.failureReason).toBeUndefined()
    expect(h.releaseTask).toHaveBeenCalledWith('t1')
  })

  it('孤儿错误：返回 false，簿记释放且活动任务迁移 error', () => {
    const h = setup()
    expect(h.host.markStreamingError('ghost', '失败')).toBe(false)
    expect(h.releaseTask).toHaveBeenCalledWith('ghost')
    expect(h.onTaskSettled).toHaveBeenCalledWith('ghost', 'error')
  })
})

describe('DEV 留痕门控', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('logLabel 注入：留痕前缀使用自定义标签', () => {
    const h = setup({ logLabel: '悬浮助手' })
    h.messages.set('t1', streamingMessage())
    vi.mocked(console.log).mockClear()
    h.host.appendDelta('t1', '你好')
    expect(vi.mocked(console.log).mock.calls[0]?.[0]).toContain('[悬浮助手]')
  })

  it('DEV=false：全部事件路径静默不留痕，编排行为不受门控影响', () => {
    vi.stubEnv('DEV', false)
    const h = setup()
    const msg = streamingMessage()
    h.messages.set('t1', msg)
    vi.mocked(console.log).mockClear()
    // streaming 在位：四类事件立即归约
    h.host.appendDelta('t1', '正文')
    h.host.appendReasoning(reasoning('t1', '思考'))
    h.host.appendToolEvent(toolEvent('t1'))
    h.host.appendSubSessionEvent(subEvent('t1'))
    // 无归属消息：早到事件入缓冲
    h.host.appendDelta('t2', '早到')
    h.host.appendReasoning(reasoning('t2', '早到'))
    h.host.appendToolEvent(toolEvent('t2'))
    h.host.appendSubSessionEvent(subEvent('t2'))
    // 终态消息：迟到事件丢弃
    expect(h.host.markStreamingDone('t1')).toBe(true)
    h.host.appendDelta('t1', '迟到')
    h.host.appendReasoning(reasoning('t1', '迟到'))
    h.host.appendToolEvent(toolEvent('t1'))
    h.host.appendSubSessionEvent(subEvent('t1'))
    // 缓冲回放与错误留痕同样静默；重复 DONE 走终态守卫
    h.messages.set('t2', streamingMessage('m2'))
    h.host.flushPendingEvents('t2')
    expect(h.host.markStreamingDone('t1')).toBe(false)
    expect(h.host.markStreamingError('t2', '失败')).toBe(true)
    expect(console.log).not.toHaveBeenCalled()
    // 编排行为与 DEV=true 同口径
    expect(msg.content).toBe('正文')
    expect(msg.streamState).toBe('done')
  })
})

describe('合成子会话宿主', () => {
  /** 带宿主创建钩子的装配：start 相到达即建流式消息（确认卡委派合成流口径） */
  function setupWithEnsure() {
    const h = setup()
    const ensured: Array<{ taskId: string; label?: string }> = []
    const hostWithEnsure = createStreamHost(h.buffers, {
      findMessage: taskId => h.messages.get(taskId),
      releaseTask: h.releaseTask,
      isActiveTask: () => true,
      onTaskSettled: h.onTaskSettled,
      ensureStreamingMessage: (taskId, label) => {
        ensured.push({ taskId, label })
        if (!h.messages.has(taskId)) h.messages.set(taskId, { ...streamingMessage(taskId), taskId })
      },
    })
    return { ...h, host: hostWithEnsure, ensured }
  }

  it('start 相无归属消息时建宿主并归约卡片', () => {
    const h = setupWithEnsure()
    h.host.appendSubSessionEvent(subEvent('t9', { phase: 'start', label: '导入执行中' }))
    expect(h.ensured).toEqual([{ taskId: 't9', label: '导入执行中' }])
    const msg = h.messages.get('t9')!
    expect(msg.streamState).toBe('streaming')
    expect(msg.subSessions?.map(card => card.subTaskId)).toEqual(['sub-1'])
  })

  it('父轮结束后的续行任务事件按 subTaskId 回写终态旧消息里的既有子会话卡（不另起/不丢弃）', () => {
    const h = setupWithEnsure()
    const old = streamingMessage('t1')
    h.messages.set('t1', old)
    h.host.appendSubSessionEvent(subEvent('t1', { phase: 'start' }))
    expect(h.host.markStreamingDone('t1')).toBe(true)
    expect(old.streamState).toBe('done')
    // 后台子代理在续行观察者任务下到达 done：承载消息已是终态，仍必须更新原卡片
    const hooks: StreamHostHooks = {
      findMessage: taskId => h.messages.get(taskId),
      findSubSessionMessage: subTaskId => findMessageWithSubSession([...h.messages.values()], subTaskId),
      isActiveTask: () => true,
      onTaskSettled: h.onTaskSettled,
    }
    const host2 = createStreamHost(h.buffers, hooks)
    host2.appendSubSessionEvent(subEvent('task:t1:1', { phase: 'done', summary: '后台完成' }))
    expect(old.subSessions?.[0].status).toBe('done')
    expect(old.subSessions?.[0].text).toBe('后台完成')
    expect(h.messages.has('task:t1:1')).toBe(false)
  })

  it('非 start 相无归属消息时仍入缓冲（钩子不触发）', () => {
    const h = setupWithEnsure()
    h.host.appendSubSessionEvent(subEvent('t9', { phase: 'delta' }))
    expect(h.ensured).toEqual([])
    expect(h.messages.has('t9')).toBe(false)
    // 后续 start 到达即建宿主，缓冲的 delta 按序回放不丢失
    h.host.appendSubSessionEvent(subEvent('t9', { phase: 'start' }))
    h.host.flushPendingEvents('t9')
    const msg = h.messages.get('t9')!
    expect(msg.subSessions?.map(card => card.subTaskId)).toEqual(['sub-1'])
  })
})
