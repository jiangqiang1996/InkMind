/**
 * message-stream 工具单元测试（src/renderer/utils/message-stream.ts）
 *
 * 覆盖：流式收尾时仍处于 running 的子会话必须被收尾（避免卡片永久「执行中」）；
 * finishMessageStream 的 aborted 中性终态语义；parseSlashSkill 大小写不敏感命中。
 */
import { describe, expect, it, vi } from 'vitest'
import {
  appendTextToMessage,
  applyReasoningToMessage,
  applySubSessionEventToMessage,
  applyToolEventToMessage,
  createStreamEventBuffers,
  dropEmptySegment,
  failMessageStream,
  failureMessage,
  finishMessageStream,
  interleaveSteerMessage,
  mergeContextUsage,
  parseSlashSkill,
} from '../../../../src/renderer/utils/message-stream'
import type { ChatMessage, SubSessionCard } from '@shared/types'
import type { SkillManifest } from '@shared/types/skills'

function messageWithRunningSub(): ChatMessage {
  return {
    id: 'm-1',
    role: 'assistant',
    content: '父回复',
    timestamp: new Date().toISOString(),
    streamState: 'streaming',
    subSessions: [
      { subTaskId: 's1', taskId: 'subagent:s1', agentId: 'novel-general', status: 'running', text: '' },
      { subTaskId: 's2', taskId: 'subagent:s2', agentId: 'novel-general', status: 'done', text: '完成' },
    ],
  }
}

describe('消息流收尾时子会话加载态清理', () => {
  it('running 子会话在任务正常结束时保持 running（后台子代理跨轮结算，完成后由 done/error 事件回写）', () => {
    const msg = messageWithRunningSub()
    finishMessageStream(msg, 'stop')
    expect(msg.subSessions?.[0].status).toBe('running')
    expect(msg.subSessions?.[0].error).toBeUndefined()
    expect(msg.subSessions?.[1].status).toBe('done')
  })

  it('running 子会话在任务中止时收尾为 error，避免卡片永久停在执行中', () => {
    const msg = messageWithRunningSub()
    finishMessageStream(msg, 'aborted')
    expect(msg.subSessions?.[0].status).toBe('error')
    expect(msg.subSessions?.[0].error).toBe('子会话随任务结束')
  })

  it('失败收尾同样清理子会话加载态', () => {
    const msg = messageWithRunningSub()
    failMessageStream(msg, '中止失败')
    expect(msg.streamState).toBe('error')
    expect(msg.subSessions?.every(sub => sub.status !== 'running')).toBe(true)
  })

  it('无子会话消息不受影响', () => {
    const msg: ChatMessage = {
      id: 'm-2',
      role: 'assistant',
      content: 'x',
      timestamp: new Date().toISOString(),
      streamState: 'streaming',
    }
    finishMessageStream(msg, 'stop')
    expect(msg.streamState).toBe('done')
    expect(msg.subSessions).toBeUndefined()
  })

  it('整轮委托子会话且无正文/工具/文件改动时不误报失败', () => {
    const msg: ChatMessage = {
      id: 'm-3',
      role: 'assistant',
      content: '',
      timestamp: new Date().toISOString(),
      streamState: 'streaming',
      subSessions: [{ subTaskId: 's1', taskId: 'subagent:s1', agentId: 'novel-general', status: 'done', text: '子代理完成' }],
    }
    finishMessageStream(msg, 'stop')
    expect(msg.streamState).toBe('done')
    expect(msg.failureReason).toBeUndefined()
  })
})

describe('finishMessageStream aborted 语义', () => {
  it('有内容 + aborted：done 终态并置 aborted 标记，不报失败', () => {
    const msg: ChatMessage = {
      id: 'm-a1',
      role: 'assistant',
      content: '已产出的部分正文',
      timestamp: new Date().toISOString(),
      streamState: 'streaming',
    }
    finishMessageStream(msg, 'aborted')
    expect(msg.streamState).toBe('done')
    expect(msg.aborted).toBe(true)
    expect(msg.failureReason).toBeUndefined()
  })

  it('空内容 + aborted：保持 done + aborted 标记，不再误报「未收到 AI 回复内容」', () => {
    const msg: ChatMessage = {
      id: 'm-a2',
      role: 'assistant',
      content: '',
      timestamp: new Date().toISOString(),
      streamState: 'streaming',
    }
    finishMessageStream(msg, 'aborted')
    expect(msg.streamState).toBe('done')
    expect(msg.aborted).toBe(true)
    expect(msg.failureReason).toBeUndefined()
  })

  it('stop 收尾不置 aborted 标记', () => {
    const msg: ChatMessage = {
      id: 'm-a3',
      role: 'assistant',
      content: '正常回复',
      timestamp: new Date().toISOString(),
      streamState: 'streaming',
    }
    finishMessageStream(msg, 'stop')
    expect(msg.aborted).toBeUndefined()
  })
})

describe('steer 插话送达时的消息流穿插', () => {
  /** 一轮对话的初始形态：user → 在制助手消息（taskId 宿主轮） → 队尾的插话 user 气泡 */
  function turn(hostOutput: string): ChatMessage[] {
    const host: ChatMessage = {
      id: 'host',
      role: 'assistant',
      content: hostOutput,
      timestamp: 't0',
      taskId: 't1',
      streamState: 'streaming',
    }
    if (hostOutput) host.timeline = [{ kind: 'text', text: hostOutput }]
    return [
      { id: 'u1', role: 'user', content: '第一条', timestamp: 't0', streamState: 'done' },
      host,
      { id: 'steer', role: 'user', content: '插话', timestamp: 't9', streamState: 'done', retryContext: { text: '插话', agentId: 'novel-general', sessionId: 's1', fileScope: [], options: {} } },
    ]
  }

  it('宿主轮有可见产出：切成 完成段 → 插话气泡 → 在制续段，并定格加载态', () => {
    const messages = turn('先答一半')
    messages[1].reasoning = { content: '先想一想', loading: true }
    expect(interleaveSteerMessage(messages, 'steer', 't1')).toBe(true)
    expect(messages.map(item => `${item.role}:${item.streamState}:${item.id}`)).toEqual([
      'user:done:u1',
      'assistant:done:host',
      'user:done:steer',
      'assistant:streaming:' + messages[3].id,
    ])
    // 完成段内容冻结在生效点，续段为空且同 taskId（事件归约取最后一条时落在续段上）
    expect(messages[1].content).toBe('先答一半')
    expect(messages[3].content).toBe('')
    expect(messages[3].taskId).toBe('t1')
    // 续段重试上下文取插话自身：重试/重新生成针对的是模型对这条提示词的反应
    expect(messages[3].retryContext?.text).toBe('插话')
    // 定格完成段的思考加载态（气泡不再停在「思考中」）
    expect(messages[1].reasoning?.loading).toBe(false)
  })

  it('宿主轮尚无可见产出：不建空段，插话气泡直接置于在制消息之前', () => {
    const messages = turn('')
    expect(interleaveSteerMessage(messages, 'steer', 't1')).toBe(false)
    expect(messages.map(item => `${item.role}:${item.streamState}`)).toEqual(['user:done', 'user:done', 'assistant:streaming'])
    expect(messages[2].id).toBe('host')
  })

  it('插话气泡无重试上下文（存量转录形态）时回落宿主轮上下文：续段仍可重试', () => {
    const messages = turn('先答一半')
    messages[1].retryContext = { text: '第一条', agentId: 'novel-general', sessionId: 's1', fileScope: [], options: {} }
    delete messages[2].retryContext
    expect(interleaveSteerMessage(messages, 'steer', 't1')).toBe(true)
    expect(messages[3].retryContext?.text).toBe('第一条')
  })

  it('宿主轮已收口（无在制消息）：气泡原位不动，退化为送达前形态', () => {
    const messages = turn('先答一半')
    messages[1].streamState = 'done'
    expect(interleaveSteerMessage(messages, 'steer', 't1')).toBe(false)
    expect(messages.map(item => item.id)).toEqual(['u1', 'host', 'steer'])
  })

  it('插话气泡不在列表内（重载后迟到推送）：no-op', () => {
    const messages = turn('先答一半')
    expect(interleaveSteerMessage(messages, 'missing', 't1')).toBe(false)
    expect(messages).toHaveLength(3)
  })
})

describe('空续段清理', () => {
  const tail = (): ChatMessage => ({
    id: 'tail',
    role: 'assistant',
    content: '',
    timestamp: 't9',
    taskId: 't1',
    streamState: 'done',
  })

  it('分段后续段零产出：删除空续段（同轮已有可见产出，失败语义归任务整体）', () => {
    const messages: ChatMessage[] = [
      { id: 'u1', role: 'user', content: '第一条', timestamp: 't0', streamState: 'done' },
      { id: 'host', role: 'assistant', content: '先答一半', timestamp: 't0', taskId: 't1', streamState: 'done' },
      { id: 'steer', role: 'user', content: '插话', timestamp: 't9', streamState: 'done' },
      tail(),
    ]
    dropEmptySegment(messages, 't1')
    expect(messages.map(item => item.id)).toEqual(['u1', 'host', 'steer'])
  })

  it('续段有产出：保留', () => {
    const messages: ChatMessage[] = [
      { id: 'host', role: 'assistant', content: '先答一半', timestamp: 't0', taskId: 't1', streamState: 'done' },
      { id: 'steer', role: 'user', content: '插话', timestamp: 't9', streamState: 'done' },
      { ...tail(), content: '再答后半' },
    ]
    dropEmptySegment(messages, 't1')
    expect(messages).toHaveLength(3)
  })

  it('无分段的单消息路径不受影响（任务级空产出失败照旧展示）', () => {
    const messages: ChatMessage[] = [
      { id: 'u1', role: 'user', content: '第一条', timestamp: 't0', streamState: 'done' },
      tail(),
    ]
    dropEmptySegment(messages, 't1')
    expect(messages).toHaveLength(2)
    expect(messages[1].streamState).toBe('done')
  })

  it('任务无助手消息：no-op', () => {
    const messages: ChatMessage[] = [{ id: 'u1', role: 'user', content: '第一条', timestamp: 't0', streamState: 'done' }]
    dropEmptySegment(messages, 't1')
    expect(messages).toHaveLength(1)
  })
})

describe('parseSlashSkill 保留官方手势并归一为精确 id', () => {
  const skills: SkillManifest[] = [
    { id: 'build-outline', name: '大纲', description: '' },
  ]
  // 官方 dsh-tool-skill 手势文法（源码 SKILL_GESTURE）：空白包围的 kebab-case `/name` token。
  // 产品侧文本必须命中它，官方监听器才会把技能正文注入当轮
  const GESTURE = /(^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/

  it('大小写变体命中：手势保留且命令词归一为 manifest 精确 id', () => {
    const result = parseSlashSkill('/build-outline 写第三章', skills)
    expect(result.text).toBe('/build-outline 写第三章')
    expect(result.unmatched).toBeUndefined()
  })

  it('全大写变体同样归一（官方手势只收小写 kebab）', () => {
    expect(parseSlashSkill('/BUILD-OUTLINE', skills).text).toBe('/build-outline')
  })

  it('展示名命中：改写为 id（官方注册表只认 id，展示名可为中文）', () => {
    expect(parseSlashSkill('/大纲 写第三章', skills).text).toBe('/build-outline 写第三章')
  })

  it('未命中技能时原样返回并置 unmatched（调用方给可见提示）', () => {
    const result = parseSlashSkill('/unknown 参数', skills)
    expect(result.text).toBe('/unknown 参数')
    expect(result.unmatched).toBe(true)
  })

  it('归一后的文本始终命中官方手势文法', () => {
    for (const input of ['/build-outline 写第三章', '/BUILD-OUTLINE', '/大纲', '/build-outline']) {
      expect({ input, matched: GESTURE.test(parseSlashSkill(input, skills).text) }).toEqual({ input, matched: true })
    }
  })
})

describe('时间线执行顺序', () => {
  it('思考→正文→工具→正文→子会话 严格按到达顺序交错', () => {
    const msg: ChatMessage = {
      id: 'm-3',
      role: 'assistant',
      content: '',
      timestamp: new Date().toISOString(),
      streamState: 'streaming',
    }
    applyReasoningToMessage(msg, { taskId: 't', delta: '思考一' })
    appendTextToMessage(msg, '正文A')
    applyToolEventToMessage(msg, { taskId: 't', tool: 'read', phase: 'start', callId: 'c1' })
    applyToolEventToMessage(msg, { taskId: 't', tool: 'read', phase: 'end', callId: 'c1', success: true })
    appendTextToMessage(msg, '正文B')
    applySubSessionEventToMessage(msg, { taskId: 't', subTaskId: 's1', agentId: 'novel-general', phase: 'start' })

    const kinds = (msg.timeline ?? []).map(item => item.kind)
    expect(kinds).toEqual(['reasoning', 'text', 'tool', 'text', 'sub'])
    // 正文镜像保持全文（兼容旧消费点）
    expect(msg.content).toBe('正文A正文B')
    // 工具状态就地更新且不新增条目
    expect(msg.timeline?.filter(item => item.kind === 'tool')).toHaveLength(1)
  })

  it('子会话内部同样按执行序交错', () => {
    const msg: ChatMessage = {
      id: 'm-4',
      role: 'assistant',
      content: '',
      timestamp: new Date().toISOString(),
      streamState: 'streaming',
    }
    applySubSessionEventToMessage(msg, { taskId: 't', subTaskId: 's1', agentId: 'novel-general', phase: 'start' })
    applySubSessionEventToMessage(msg, { taskId: 't', subTaskId: 's1', agentId: 'novel-general', phase: 'reasoning', delta: '先想' })
    applySubSessionEventToMessage(msg, { taskId: 't', subTaskId: 's1', agentId: 'novel-general', phase: 'tool', tool: 'read', toolPhase: 'start', callId: 'k1' })
    applySubSessionEventToMessage(msg, { taskId: 't', subTaskId: 's1', agentId: 'novel-general', phase: 'tool', tool: 'read', toolPhase: 'end', callId: 'k1' })
    applySubSessionEventToMessage(msg, { taskId: 't', subTaskId: 's1', agentId: 'novel-general', phase: 'delta', delta: '后说' })
    applySubSessionEventToMessage(msg, { taskId: 't', subTaskId: 's1', agentId: 'novel-general', phase: 'done', summary: '' })

    const subItem = msg.timeline?.find(item => item.kind === 'sub')
    expect(subItem?.kind).toBe('sub')
    // kind 断言已确认判别联合分支与非空前提，此处显式收窄取卡片
    const sub = (subItem as { kind: 'sub'; sub: SubSessionCard }).sub
    expect((sub.timeline ?? []).map(item => item.kind)).toEqual(['reasoning', 'tool', 'text'])
    expect(sub.status).toBe('done')
  })
})

describe('子会话事件可选字段缺省', () => {
  function freshMessage(): ChatMessage {
    return { id: 'm-sub', role: 'assistant', content: '', timestamp: '2026-01-01T00:00:00Z', streamState: 'streaming' }
  }
  function subOf(msg: ChatMessage): SubSessionCard {
    const item = msg.timeline?.find(entry => entry.kind === 'sub')
    if (!item || item.kind !== 'sub') throw new Error('时间线应含子会话卡片')
    return item.sub
  }

  it('思考增量缺省按空串追加，既有思考卡合并、无则新开', () => {
    const msg = freshMessage()
    applySubSessionEventToMessage(msg, { taskId: 't', subTaskId: 's1', agentId: 'novel-general', phase: 'reasoning' })
    applySubSessionEventToMessage(msg, { taskId: 't', subTaskId: 's1', agentId: 'novel-general', phase: 'reasoning', delta: '续' })
    const sub = subOf(msg)
    expect((sub.timeline ?? []).map(item => item.kind)).toEqual(['reasoning'])
    expect(sub.reasoning?.content).toBe('续')
  })

  it('正文增量缺省按空串追加，既有文本行合并、无则新开', () => {
    const msg = freshMessage()
    applySubSessionEventToMessage(msg, { taskId: 't', subTaskId: 's1', agentId: 'novel-general', phase: 'delta' })
    applySubSessionEventToMessage(msg, { taskId: 't', subTaskId: 's1', agentId: 'novel-general', phase: 'delta', delta: '有' })
    const sub = subOf(msg)
    expect(sub.text).toBe('有')
    expect((sub.timeline ?? []).filter(item => item.kind === 'text')).toHaveLength(1)
  })

  it('工具事件：toolPhase 缺省落 end 且非 loading，tool 缺省回退通用名', () => {
    const msg = freshMessage()
    applySubSessionEventToMessage(msg, { taskId: 't', subTaskId: 's1', agentId: 'novel-general', phase: 'tool' })
    const sub = subOf(msg)
    expect(sub.toolEvents).toHaveLength(1)
    expect(sub.toolEvents?.[0].phase).toBe('end')
    expect(sub.toolEvents?.[0].loading).toBe(false)
    expect(sub.toolEvents?.[0].tool).toBe('tool')
    // id 模板与 tool 字段同源兜底：tool 缺省时 id 用通用名 'tool'（与 L132 口径一致）
    expect(sub.toolEvents?.[0].id).toBe('s1-tool-0')
  })

  it('工具事件可选摘要字段：缺省不挂键、存在则落卡', () => {
    const msg = freshMessage()
    applySubSessionEventToMessage(msg, { taskId: 't', subTaskId: 's1', agentId: 'novel-general', phase: 'tool', tool: 'read', toolPhase: 'start', callId: 'k1' })
    applySubSessionEventToMessage(msg, {
      taskId: 't', subTaskId: 's1', agentId: 'novel-general', phase: 'tool', tool: 'read', toolPhase: 'end', callId: 'k1',
      paramsSummary: 'p', resultSummary: 'r', success: true,
    })
    const tool = subOf(msg).toolEvents?.[0]
    expect(tool?.paramsSummary).toBe('p')
    expect(tool?.resultSummary).toBe('r')
    expect(tool?.success).toBe(true)

    const bare = freshMessage()
    applySubSessionEventToMessage(bare, { taskId: 't', subTaskId: 's2', agentId: 'novel-general', phase: 'tool', tool: 'read', toolPhase: 'start', callId: 'k2' })
    const bareTool = subOf(bare).toolEvents?.[0]
    expect(bareTool?.paramsSummary).toBeUndefined()
    expect(bareTool?.resultSummary).toBeUndefined()
    expect(bareTool?.success).toBeUndefined()
  })

  it('error 相位错误文案缺省回退默认提示', () => {
    const msg = freshMessage()
    applySubSessionEventToMessage(msg, { taskId: 't', subTaskId: 's1', agentId: 'novel-general', phase: 'error' })
    expect(subOf(msg).error).toBe('子会话执行失败')
  })

  it('done 相位清除先前失败标记（中止收尾后子代理又正常完成）', () => {
    const msg = freshMessage()
    applySubSessionEventToMessage(msg, { taskId: 't', subTaskId: 's1', agentId: 'novel-general', phase: 'error', error: '子会话随任务结束' })
    applySubSessionEventToMessage(msg, { taskId: 't2', subTaskId: 's1', agentId: 'novel-general', phase: 'done', summary: '完成' })
    const sub = subOf(msg)
    expect(sub.status).toBe('done')
    expect(sub.error).toBeUndefined()
  })
})

describe('消息收尾的时间线子会话镜像', () => {
  it('仅时间线持有子会话（无 legacy 镜像）时中止收尾同样定格为 error', () => {
    const msg: ChatMessage = { id: 'm-tl', role: 'assistant', content: '正文', timestamp: '2026-01-01T00:00:00Z', streamState: 'streaming' }
    applySubSessionEventToMessage(msg, { taskId: 't', subTaskId: 's1', agentId: 'novel-general', phase: 'start' })
    // 卡片与 legacy 镜像共享引用：删除镜像后仅时间线一路可见
    delete msg.subSessions
    finishMessageStream(msg, 'aborted')
    const item = msg.timeline?.find(entry => entry.kind === 'sub')
    if (!item || item.kind !== 'sub') throw new Error('时间线应含子会话卡片')
    expect(item.sub.status).toBe('error')
    expect(item.sub.error).toBe('子会话随任务结束')
    expect(msg.streamState).toBe('done')
  })

  it('时间线含工具行时收尾一并清除 loading', () => {
    const msg: ChatMessage = { id: 'm-tl2', role: 'assistant', content: '正文', timestamp: '2026-01-01T00:00:00Z', streamState: 'streaming' }
    applyToolEventToMessage(msg, { taskId: 't', tool: 'read', phase: 'start', callId: 'c1' })
    finishMessageStream(msg, 'stop')
    const item = msg.timeline?.find(entry => entry.kind === 'tool')
    if (!item || item.kind !== 'tool') throw new Error('时间线应含工具行')
    expect(item.tool.loading).toBe(false)
  })

  it('legacy 镜像兜底：timeline 读取异常缺失时镜像回落空集合不抛错', () => {
    const msg: ChatMessage = { id: 'm-mirror', role: 'assistant', content: '', timestamp: '2026-01-01T00:00:00Z', streamState: 'streaming' }
    // 敌对载荷：timeline 属性写入被吞、读取恒为 undefined（跨进程对象形态不可信）
    Object.defineProperty(msg, 'timeline', { configurable: true, get: () => undefined, set: () => {} })
    applyToolEventToMessage(msg, { taskId: 't', tool: 'read', phase: 'start', callId: 'c1' })
    expect(msg.toolEvents).toEqual([])
    expect(msg.subSessions).toEqual([])
    expect(msg.reasoning).toBeUndefined()
  })
})

describe('mergeContextUsage 同任务合并', () => {
  it('不同任务直接覆盖为载荷副本', () => {
    const current = { taskId: 'a', inputTokens: 5 }
    const result = mergeContextUsage(current, { taskId: 'b', inputTokens: 9 })
    expect(result).toEqual({ taskId: 'b', inputTokens: 9 })
  })

  it('同任务合并：缺省字段保留旧值、存在字段覆盖', () => {
    const current = {
      taskId: 't', provider: 'p-old', providerName: '旧供应商', model: 'm-old', contextWindow: 100,
      inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, reasoningTokens: 5,
    }
    const result = mergeContextUsage(current, { taskId: 't', inputTokens: 10, reasoningTokens: 50 })
    expect(result).toEqual({
      taskId: 't', provider: 'p-old', providerName: '旧供应商', model: 'm-old', contextWindow: 100,
      inputTokens: 10, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, reasoningTokens: 50,
    })
  })

  it('同任务合并：互补字段组合（存在侧覆盖旧值、缺省侧不挂键）', () => {
    const current = {
      taskId: 't', provider: 'p-old', providerName: '旧供应商', model: 'm-old', contextWindow: 100,
      inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, reasoningTokens: 5,
    }
    const result = mergeContextUsage(current, {
      taskId: 't', provider: 'p-new', providerName: '新供应商', model: 'm-new', contextWindow: 200,
      outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40,
    })
    expect(result).toEqual({
      taskId: 't', provider: 'p-new', providerName: '新供应商', model: 'm-new', contextWindow: 200,
      inputTokens: 1, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40, reasoningTokens: 5,
    })
  })
})

describe('主消息归约细节', () => {
  function streaming(): ChatMessage {
    return { id: 'm-main', role: 'assistant', content: '', timestamp: '2026-01-01T00:00:00Z', streamState: 'streaming' }
  }

  it('连续思考增量并入同一卡片，legacy 镜像共享卡片引用', () => {
    const msg = streaming()
    applyReasoningToMessage(msg, { taskId: 't', delta: '思' })
    applyReasoningToMessage(msg, { taskId: 't', delta: '考' })
    expect(msg.timeline).toHaveLength(1)
    const item = msg.timeline?.[0]
    if (!item || item.kind !== 'reasoning') throw new Error('时间线应含思考卡')
    expect(item.reasoning.content).toBe('思考')
    expect(item.reasoning.loading).toBe(true)
    expect(msg.reasoning).toBe(item.reasoning)
  })

  it('工具 end 相位缺 callId：回退配对同工具名 running 行，不新增条目', () => {
    const msg = streaming()
    applyToolEventToMessage(msg, { taskId: 't', tool: 'read', phase: 'start', callId: 'c1' })
    applyToolEventToMessage(msg, { taskId: 't', tool: 'read', phase: 'end', success: true })
    expect(msg.timeline?.filter(entry => entry.kind === 'tool')).toHaveLength(1)
    const item = msg.timeline?.find(entry => entry.kind === 'tool')
    if (!item || item.kind !== 'tool') throw new Error('时间线应含工具行')
    expect(item.tool.phase).toBe('end')
    expect(item.tool.loading).toBe(false)
    expect(item.tool.success).toBe(true)
  })

  it('工具事件可选摘要存在时落卡：paramsSummary/resultSummary', () => {
    const msg = streaming()
    applyToolEventToMessage(msg, { taskId: 't', tool: 'read', phase: 'start', callId: 'c1', paramsSummary: 'p1' })
    applyToolEventToMessage(msg, { taskId: 't', tool: 'read', phase: 'end', callId: 'c1', resultSummary: 'r1' })
    const item = msg.timeline?.find(entry => entry.kind === 'tool')
    if (!item || item.kind !== 'tool') throw new Error('时间线应含工具行')
    expect(item.tool.paramsSummary).toBe('p1')
    expect(item.tool.resultSummary).toBe('r1')
  })
})

describe('子会话合并相位与收尾补齐', () => {
  function subMsg(): ChatMessage {
    return { id: 'm-sub2', role: 'assistant', content: '', timestamp: '2026-01-01T00:00:00Z', streamState: 'streaming' }
  }

  function subOf(msg: ChatMessage): SubSessionCard {
    const item = msg.timeline?.find(entry => entry.kind === 'sub')
    if (!item || item.kind !== 'sub') throw new Error('时间线应含子会话卡片')
    return item.sub
  }

  it('思考合并相位：增量缺省按空串追加', () => {
    const msg = subMsg()
    applySubSessionEventToMessage(msg, { taskId: 't', subTaskId: 's1', agentId: 'novel-general', phase: 'reasoning', delta: '先' })
    applySubSessionEventToMessage(msg, { taskId: 't', subTaskId: 's1', agentId: 'novel-general', phase: 'reasoning' })
    expect(subOf(msg).reasoning?.content).toBe('先')
  })

  it('正文合并相位：增量缺省按空串追加', () => {
    const msg = subMsg()
    applySubSessionEventToMessage(msg, { taskId: 't', subTaskId: 's1', agentId: 'novel-general', phase: 'delta', delta: '有' })
    applySubSessionEventToMessage(msg, { taskId: 't', subTaskId: 's1', agentId: 'novel-general', phase: 'delta' })
    expect(subOf(msg).text).toBe('有')
  })

  it('工具 end 缺 callId：回退配对子时间线同工具名 running 行', () => {
    const msg = subMsg()
    applySubSessionEventToMessage(msg, { taskId: 't', subTaskId: 's1', agentId: 'novel-general', phase: 'tool', tool: 'read', toolPhase: 'start', callId: 'k1' })
    applySubSessionEventToMessage(msg, { taskId: 't', subTaskId: 's1', agentId: 'novel-general', phase: 'tool', tool: 'read', success: true })
    const tools = subOf(msg).toolEvents ?? []
    expect(tools).toHaveLength(1)
    expect(tools[0].phase).toBe('end')
    expect(tools[0].loading).toBe(false)
    expect(tools[0].success).toBe(true)
  })

  it('done 相位空正文：summary 回填正文并入子时间线，done 载荷无需提案路径', () => {
    const bare = subMsg()
    applySubSessionEventToMessage(bare, { taskId: 't', subTaskId: 's1', agentId: 'novel-general', phase: 'start' })
    applySubSessionEventToMessage(bare, { taskId: 't', subTaskId: 's1', agentId: 'novel-general', phase: 'done', summary: '概要' })
    const bareSub = subOf(bare)
    expect(bareSub.text).toBe('概要')
    expect((bareSub.timeline ?? []).map(item => item.kind)).toEqual(['text'])
    // 提案车道退役：子会话卡片不再写提案路径字段
    expect(bareSub).not.toHaveProperty('proposalPaths')

    const withTimeline = subMsg()
    applySubSessionEventToMessage(withTimeline, { taskId: 't', subTaskId: 's2', agentId: 'novel-general', phase: 'reasoning', delta: '想' })
    applySubSessionEventToMessage(withTimeline, { taskId: 't', subTaskId: 's2', agentId: 'novel-general', phase: 'done', summary: '概要二' })
    const sub = subOf(withTimeline)
    expect(sub.text).toBe('概要二')
    expect((sub.timeline ?? []).map(item => item.kind)).toEqual(['reasoning', 'text'])
  })
})

describe('failureMessage 分类前缀', () => {
  it('超时特征加超时前缀', () => {
    expect(failureMessage('request timeout')).toBe('请求超时：request timeout')
    expect(failureMessage('模型超时')).toBe('请求超时：模型超时')
  })

  it('配置特征加配置前缀', () => {
    expect(failureMessage('api key 无效')).toBe('配置或 API 调用失败：api key 无效')
    expect(failureMessage('模型绑定缺失')).toBe('配置或 API 调用失败：模型绑定缺失')
  })

  it('其余错误加通用前缀', () => {
    expect(failureMessage('网络中断')).toBe('请求失败：网络中断')
  })
})

describe('parseSlashSkill 非技能输入', () => {
  it('不匹配技能语法：原样返回不挂 unmatched', () => {
    expect(parseSlashSkill('普通正文', [{ id: 'Outline', name: '大纲', description: '' }])).toEqual({ text: '普通正文' })
  })
})

describe('流事件缓冲 flush', () => {
  it('子会话早到事件入队后按 taskId 回放给 subSession 处理器', () => {
    const buffers = createStreamEventBuffers()
    const subSession = vi.fn()
    buffers.pushSubSession({ taskId: 't1', subTaskId: 's1', agentId: 'novel-general', phase: 'start' })
    buffers.flush('t1', { delta: vi.fn(), reasoning: vi.fn(), tool: vi.fn(), subSession })
    expect(subSession).toHaveBeenCalledWith(expect.objectContaining({ taskId: 't1', subTaskId: 's1', phase: 'start' }))
  })
})

describe('流事件缓冲 clear', () => {
  it('clear 后全部任务缓冲作废，flush 不再回放', () => {
    const buffers = createStreamEventBuffers()
    buffers.pushDelta('t1', 'a')
    buffers.pushDelta('t2', 'b')
    buffers.clear()
    const delta = vi.fn()
    buffers.flush('t1', { delta, reasoning: vi.fn(), tool: vi.fn(), subSession: vi.fn() })
    expect(delta).not.toHaveBeenCalled()
  })
})
