/**
 * 对话转录持久化单测（src/renderer/utils/transcript.ts）
 *
 * 覆盖：存取往返、流式中消息回填归一（有内容落已中止、空占位丢弃）、
 * 损坏 JSON 与非法条目过滤、保留条数上限截尾、存储不可用不抛错。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { C, setAppConstants } from '@shared/app-config'
import type { ChatMessage, SubSessionCard } from '@shared/types'

function installLocalStorageStub() {
  const store = new Map<string, string>()
  ;(globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)) },
    removeItem: (k: string) => { store.delete(k) },
    clear: () => store.clear(),
  }
  ;(globalThis as Record<string, unknown>).window = { inkmindConstants: C() }
  return store
}

function uninstallLocalStorageStub() {
  delete (globalThis as Record<string, unknown>).localStorage
}

let store: Map<string, string>

beforeEach(async () => {
  store = installLocalStorageStub()
  vi.resetModules()
})

afterEach(() => {
  uninstallLocalStorageStub()
})

async function loadUtil() {
  return await import('../../../../src/renderer/utils/transcript.js')
}

function userMessage(id: string, content: string): ChatMessage {
  return { id, role: 'user', content, timestamp: '2026-09-23T00:00:00.000Z', streamState: 'done' }
}

describe('transcript', () => {
  it('存取往返保留消息', async () => {
    const { saveTranscript, loadTranscript } = await loadUtil()
    const messages = [userMessage('1', '第一章怎么写'), userMessage('2', '继续')]
    saveTranscript('k', messages)
    expect(loadTranscript('k')).toEqual(messages)
  })

  it('无记录返回 null', async () => {
    const { loadTranscript } = await loadUtil()
    expect(loadTranscript('missing')).toBeNull()
  })

  it('损坏 JSON 返回 null 且不抛错', async () => {
    const { loadTranscript } = await loadUtil()
    store.set('k', '{broken')
    expect(loadTranscript('k')).toBeNull()
  })

  it('流式中有内容的消息落为已中止终态', async () => {
    const { saveTranscript, loadTranscript } = await loadUtil()
    saveTranscript('k', [{ ...userMessage('1', '半截回复'), role: 'assistant', streamState: 'streaming' }])
    const restored = loadTranscript('k')
    expect(restored).toHaveLength(1)
    expect(restored?.[0].streamState).toBe('done')
    expect(restored?.[0].aborted).toBe(true)
    expect(restored?.[0].content).toBe('半截回复')
  })

  it('流式空占位消息直接丢弃', async () => {
    const { saveTranscript, loadTranscript } = await loadUtil()
    saveTranscript('k', [
      userMessage('0', '问'),
      { ...userMessage('1', ''), role: 'assistant', streamState: 'streaming' },
    ])
    const restored = loadTranscript('k')
    expect(restored?.map(m => m.id)).toEqual(['0'])
  })

  it('非法条目被过滤', async () => {
    const { loadTranscript } = await loadUtil()
    store.set('k', JSON.stringify({ version: 1, messages: [{ role: 'system', content: 'x' }, null, userMessage('1', 'ok')] }))
    expect(loadTranscript('k')?.map(m => m.id)).toEqual(['1'])
  })

  it('压缩检查点卡片（空正文 + compaction）往返后保留，不被空壳过滤误删', async () => {
    const { saveTranscript, loadTranscript } = await loadUtil()
    const compacted: ChatMessage = {
      id: 'cmp-1',
      role: 'assistant',
      content: '',
      timestamp: '2026-09-23T00:00:00.000Z',
      streamState: 'done',
      compaction: { compactionId: 'c1', shadowedCount: 4, shadowedTokens: 1200, provider: 'p1', model: 'm1' },
    }
    saveTranscript('k', [userMessage('u1', '问'), compacted, userMessage('u2', '续')])
    const restored = loadTranscript('k')
    expect(restored?.map(m => m.id)).toEqual(['u1', 'cmp-1', 'u2'])
    expect(restored?.[1].compaction).toEqual(compacted.compaction)
  })

  it('超出保留上限截尾', async () => {
    const { saveTranscript, loadTranscript } = await loadUtil()
    const max = C().ui.chatTranscriptRetainMax
    const messages = Array.from({ length: max + 10 }, (_, i) => userMessage(String(i), `m${i}`))
    saveTranscript('k', messages)
    const restored = loadTranscript('k')
    expect(restored).toHaveLength(max)
    expect(restored?.[0].id).toBe('10')
  })

  it('存储不可用时存取不抛错', async () => {
    uninstallLocalStorageStub()
    const { saveTranscript, loadTranscript, clearTranscript } = await loadUtil()
    expect(() => saveTranscript('k', [userMessage('1', 'x')])).not.toThrow()
    expect(loadTranscript('k')).toBeNull()
    expect(() => clearTranscript('k')).not.toThrow()
  })

  it('clearTranscript 丢弃已存转录', async () => {
    const { saveTranscript, loadTranscript, clearTranscript } = await loadUtil()
    saveTranscript('k', [userMessage('1', 'x')])
    clearTranscript('k')
    expect(loadTranscript('k')).toBeNull()
  })

  it('steer 插话分段（完成段 + 插话气泡 + 在制续段）往返后形态与顺序不变', async () => {
    // 运行中插话把一轮对话拆成同 taskId 的多条助手消息；重启/切历史后恢复必须原样保留穿插顺序，
    // 续段的流式残留按既有口径归一为已中止（有内容）——不得把完成段的内容并回续段或丢掉段间气泡
    const { saveTranscript, loadTranscript } = await loadUtil()
    saveTranscript('k', [
      userMessage('u1', '第一条'),
      { id: 'head', role: 'assistant', content: '先答一半', timestamp: 't1', taskId: 't1', streamState: 'done' },
      userMessage('steer', '插话'),
      { id: 'tail', role: 'assistant', content: '再答后半', timestamp: 't2', taskId: 't1', streamState: 'streaming' },
    ])
    const restored = loadTranscript('k')
    expect(restored?.map(m => `${m.role}:${m.id}`)).toEqual(['user:u1', 'assistant:head', 'user:steer', 'assistant:tail'])
    expect(restored?.[1].content).toBe('先答一半')
    expect(restored?.[3].streamState).toBe('done')
    expect(restored?.[3].aborted).toBe(true)
    expect(restored?.[3].content).toBe('再答后半')
    // 分段消息的 taskId 原样保留：渲染层据此把后续事件归到在制续段
    expect(restored?.[1].taskId).toBe('t1')
    expect(restored?.[3].taskId).toBe('t1')
  })

  it('steer 分段的空续段残留（零产出即被收尾的竞态）在恢复时丢弃，完成段与插话气泡保留', async () => {
    const { saveTranscript, loadTranscript } = await loadUtil()
    saveTranscript('k', [
      userMessage('u1', '第一条'),
      { id: 'head', role: 'assistant', content: '先答一半', timestamp: 't1', taskId: 't1', streamState: 'done' },
      userMessage('steer', '插话'),
      { id: 'tail', role: 'assistant', content: '', timestamp: 't2', taskId: 't1', streamState: 'streaming' },
    ])
    expect(loadTranscript('k')?.map(m => m.id)).toEqual(['u1', 'head', 'steer'])
  })
})

describe('transcript 配置缺陷与落盘形态漂移', () => {
  /** 出厂常量快照：注入非法上限后复原，避免污染同文件其它用例 */
  const original = C()

  afterEach(() => {
    setAppConstants(original)
  })

  it('保留条数上限配置非法（非正）：写不落盘、读归一 null，缺陷不外泄到 UI', async () => {
    // 本文件 loadUtil 经 vi.resetModules 重载模块：新实例的常量来源是 window.inkmindConstants 快照，
    // 故非法值须同时注入快照与持有者（两者口径一致，否则用例测的是出厂值）
    const broken = { ...original, ui: { ...original.ui, chatTranscriptRetainMax: 0 } }
    setAppConstants(broken)
    ;(globalThis as Record<string, unknown>).window = { inkmindConstants: broken }
    const { saveTranscript, loadTranscript } = await loadUtil()
    saveTranscript('k', [userMessage('1', 'x')])
    expect(store.has('k')).toBe(false)

    // 已有记录 + 非法上限：读取链抛错由调用点兜底（不静默按 v1 整串保留）
    store.set('k', JSON.stringify({ version: 1, messages: [userMessage('1', 'x')] }))
    expect(loadTranscript('k')).toBeNull()
  })

  it('落盘形态版本不符 / messages 非数组 / 载荷为 null：一律按不可解析丢弃', async () => {
    const { loadTranscript } = await loadUtil()
    store.set('v2', JSON.stringify({ version: 2, messages: [userMessage('1', 'x')] }))
    store.set('noVersion', JSON.stringify({ messages: [userMessage('1', 'x')] }))
    store.set('badMessages', JSON.stringify({ version: 1, messages: 'oops' }))
    store.set('nullPayload', 'null')
    expect(loadTranscript('v2')).toBeNull()
    expect(loadTranscript('noVersion')).toBeNull()
    expect(loadTranscript('badMessages')).toBeNull()
    expect(loadTranscript('nullPayload')).toBeNull()
  })
})

/**
 * 流式残留的「时间线内部状态」收口：hasRunningTimeline 的每一处判定来源
 * （顶层镜像字段 / 子会话 / 时间线条目）任一为在途，读取侧都必须走
 * finishMessageStream 整体收口，而非只改顶层 streamState。
 */
describe('transcript 流式残留的时间线内部收口', () => {
  function streaming(overrides: Partial<ChatMessage>): ChatMessage {
    return { ...userMessage('1', '半截正文'), role: 'assistant', streamState: 'streaming', ...overrides }
  }

  function sub(overrides: Partial<SubSessionCard> = {}): SubSessionCard {
    return { subTaskId: 'sub-1', taskId: 'subagent:sub-1', agentId: 'novel-general', status: 'done', text: '', toolEvents: [], ...overrides }
  }

  async function restore(message: ChatMessage): Promise<ChatMessage> {
    const { saveTranscript, loadTranscript } = await loadUtil()
    saveTranscript('k', [message])
    const restored = loadTranscript('k')
    expect(restored, '流式残留必须被保留以便观察收口结果').toHaveLength(1)
    return restored![0]
  }

  it('顶层推理镜像仍在思考：走整体收口，推理卡 loading 定格', async () => {
    const restored = await restore(streaming({ reasoning: { content: '想…', loading: true } }))
    expect(restored.streamState).toBe('done')
    expect(restored.aborted).toBe(true)
    expect(restored.reasoning?.loading).toBe(false)
  })

  it('顶层工具行仍在 loading：走整体收口，工具行 loading 定格', async () => {
    const restored = await restore(streaming({
      toolEvents: [{ id: 't1', tool: 'read', phase: 'start', loading: true }],
    }))
    expect(restored.streamState).toBe('done')
    expect(restored.aborted).toBe(true)
    expect(restored.toolEvents?.[0].loading).toBe(false)
  })

  it('子会话仍在 running：走整体收口，子会话收尾为 error 且工具行定格', async () => {
    const restored = await restore(streaming({
      subSessions: [{ ...sub({ status: 'running' }), toolEvents: [{ id: 't1', tool: 'read', phase: 'start', loading: true }] } as never],
    }))
    expect(restored.streamState).toBe('done')
    expect(restored.aborted).toBe(true)
    // 运行中的子会话不会再有 done 事件：收尾为 error（附中文原因），工具行 loading 一并清
    expect(restored.subSessions?.[0].status).toBe('error')
    expect(restored.subSessions?.[0].error).toBe('子会话随任务结束')
    expect((restored.subSessions?.[0] as { toolEvents?: Array<{ loading: boolean }> }).toolEvents?.[0].loading).toBe(false)
  })

  it('子会话已收尾但仍在思考：同样走整体收口（子推理卡 loading 定格）', async () => {
    const restored = await restore(streaming({
      subSessions: [sub({ reasoning: { content: '子代理想…', loading: true } }) as never],
    }))
    expect(restored.streamState).toBe('done')
    expect(restored.aborted).toBe(true)
    expect((restored.subSessions?.[0] as { reasoning?: { loading: boolean } }).reasoning?.loading).toBe(false)
  })

  it('子会话已收尾但仍有在途工具行：同样走整体收口', async () => {
    const restored = await restore(streaming({
      subSessions: [sub({ toolEvents: [{ id: 't9', tool: 'write', phase: 'start', loading: true }] }) as never],
    }))
    expect(restored.streamState).toBe('done')
    expect(restored.aborted).toBe(true)
    expect((restored.subSessions?.[0] as { toolEvents?: Array<{ loading: boolean }> }).toolEvents?.[0].loading).toBe(false)
  })

  it('时间线推理条目仍在思考：走整体收口', async () => {
    const restored = await restore(streaming({
      timeline: [{ kind: 'reasoning', reasoning: { content: '时间线思考', loading: true } }],
    }))
    expect(restored.streamState).toBe('done')
    expect(restored.aborted).toBe(true)
    const item = restored.timeline?.[0] as { reasoning: { loading: boolean } }
    expect(item.reasoning.loading).toBe(false)
  })

  it('时间线工具条目仍在 loading：走整体收口', async () => {
    const restored = await restore(streaming({
      timeline: [{ kind: 'tool', tool: { id: 't1', tool: 'read', phase: 'start', loading: true } }],
    }))
    expect(restored.streamState).toBe('done')
    expect(restored.aborted).toBe(true)
    const item = restored.timeline?.[0] as { tool: { loading: boolean } }
    expect(item.tool.loading).toBe(false)
  })

  it('时间线子会话条目仍在 running：走整体收口并收尾为 error', async () => {
    const restored = await restore(streaming({
      timeline: [{ kind: 'sub', sub: sub({ status: 'running' }) }],
    }))
    expect(restored.streamState).toBe('done')
    expect(restored.aborted).toBe(true)
    const item = restored.timeline?.[0] as { sub: { status: string; error?: string } }
    expect(item.sub.status).toBe('error')
    expect(item.sub.error).toBe('子会话随任务结束')
  })

  it('时间线子会话条目已收尾但仍在思考：走整体收口', async () => {
    const restored = await restore(streaming({
      timeline: [{ kind: 'sub', sub: sub({ reasoning: { content: '子思考', loading: true } }) }],
    }))
    expect(restored.streamState).toBe('done')
    expect(restored.aborted).toBe(true)
    const item = restored.timeline?.[0] as { sub: { reasoning?: { loading: boolean } } }
    expect(item.sub.reasoning?.loading).toBe(false)
  })

  it('时间线子会话条目已收尾但仍有在途工具行：走整体收口', async () => {
    const restored = await restore(streaming({
      timeline: [{ kind: 'sub', sub: sub({ toolEvents: [{ id: 't9', tool: 'write', phase: 'start', loading: true }] }) }],
    }))
    expect(restored.streamState).toBe('done')
    expect(restored.aborted).toBe(true)
    const item = restored.timeline?.[0] as { sub: { toolEvents?: Array<{ loading: boolean }> } }
    expect(item.sub.toolEvents?.[0].loading).toBe(false)
  })

  it('时间线只有正文条目（非在途）：按顶层归一为已中止终态，不走整体收口', async () => {
    const restored = await restore(streaming({ timeline: [{ kind: 'text', text: '已产出正文' }] }))
    expect(restored.streamState).toBe('done')
    expect(restored.aborted).toBe(true)
    // 整体收口不会改动正文条目：文本原样保留
    expect((restored.timeline?.[0] as { text: string }).text).toBe('已产出正文')
  })
})

/** 日志桥自身的失败（log.write 拒绝）不得让转录增强功能产生未处理 rejection */
describe('transcript 日志桥降级', () => {
  it('写入失败且日志桥拒绝：不抛错、不产生未处理 rejection，返回失败结果', async () => {
    const logWrite = vi.fn().mockRejectedValue(new Error('日志落盘失败'))
    ;(globalThis as Record<string, unknown>).window = { inkmindConstants: C(), inkmind: { log: { write: logWrite } } }
    const { saveTranscript, loadTranscript } = await loadUtil()
    uninstallLocalStorageStub()
    expect(saveTranscript('k', [userMessage('1', 'x')])).toEqual({ success: false, retainedCount: 0 })
    expect(loadTranscript('k')).toBeNull()
    await Promise.resolve()
    expect(logWrite).toHaveBeenCalledWith('warn', '对话转录写入失败 key=k', 'transcript')
  })
})
