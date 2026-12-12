// 流水线单元对话记录归约器（shared/pipeline-conversation.ts）单元契约
//
// 主进程（unit-runner）与渲染层（stores/pipeline）共用同一个归约器，
// 故「运行中实时累积」与「落盘后再读」看到的对话必须逐条一致。
// 本份钉的是几条容易在时序上走偏的分支：
//   1. 工具调用之后的文本增量另起一条助手消息（工具卡片不被挤到整段文本之后）
//   2. 程序留痕行（id 段含 :p）只承载展示文本，模型输出不并入其中
//   3. 工具结束事件无 callId 时回退配对到「同名工具最近一条 loading 行」
//   4. 同载荷并存的 toolEvent / fileChange / truncated 不因无助手消息而被静默丢弃（留痕可查）
import { describe, expect, it, vi } from 'vitest'
import {
  applyPipelineProgress,
  finalizePipelineConversation,
  taskInputBlock,
} from '../../../src/shared/pipeline-conversation'
import type { PipelineConversationMessage, PipelineProgressPayload } from '../../../src/shared/types/pipeline'
import { C } from '../../../src/shared/app-config'

const RUN = 'run-1'
const UNIT = 'unit-1'

/** 事件载荷（runId / unitKey / agentId 恒定，其余按用例给） */
function payload(extra: Partial<PipelineProgressPayload>): PipelineProgressPayload {
  return { runId: RUN, unitKey: UNIT, agentId: 'writer', ...extra }
}

function messages(): PipelineConversationMessage[] {
  return []
}

/** 助手消息列表（断言只关心助手侧） */
function assistants(list: PipelineConversationMessage[]): PipelineConversationMessage[] {
  return list.filter(item => item.role === 'assistant')
}

describe('工具调用后的文本增量另起助手消息', () => {
  it('工具卡片后到达的文本不再追加到同一行，按时间顺序切分成两条助手消息', () => {
    const list = messages()
    applyPipelineProgress(list, payload({ turn: { instruction: '写正文' } }))
    applyPipelineProgress(list, payload({ toolEvent: { tool: 'read', phase: 'start', callId: 'c1' } }))
    applyPipelineProgress(list, payload({ toolEvent: { tool: 'read', phase: 'end', callId: 'c1', resultSummary: '读了文件' } }))
    applyPipelineProgress(list, payload({ textDelta: '读完之后的正文' }))

    const rows = assistants(list)
    expect(rows).toHaveLength(2)
    // 首行承载工具卡片（渲染按 content → toolEvents 固定顺序）
    expect(rows[0].toolEvents).toHaveLength(1)
    expect(rows[0].content).toBe('')
    // 次行承载文本，不与工具卡片混成一段
    expect(rows[1].content).toBe('读完之后的正文')
    expect(rows[1].toolEvents).toBeUndefined()
    // 切分出的 id 按「第几个用户 turn / 第几段助手消息」编号，两条互不重号
    expect(rows[0].id).not.toBe(rows[1].id)
    expect(rows[1].id).toContain(':a1s2')
  })

  it('连续两段文本增量落在同一条助手消息上（不每段都新起一条）', () => {
    const list = messages()
    applyPipelineProgress(list, payload({ turn: { instruction: '写正文' } }))
    applyPipelineProgress(list, payload({ textDelta: '前半' }))
    applyPipelineProgress(list, payload({ reasoningDelta: '想一想' }))
    applyPipelineProgress(list, payload({ textDelta: '后半' }))

    const rows = assistants(list)
    expect(rows).toHaveLength(1)
    expect(rows[0].content).toBe('前半后半')
    expect(rows[0].reasoning).toEqual({ content: '想一想', loading: true })
  })

  it('程序留痕行之后的模型文本另起消息，不与留痕混成一段', () => {
    const list = messages()
    applyPipelineProgress(list, payload({ turn: { instruction: '写正文' } }))
    applyPipelineProgress(list, payload({ separator: '第一次判定未过，正在修复' }))
    applyPipelineProgress(list, payload({ textDelta: '修复后的正文' }))

    const rows = assistants(list)
    // turn 建的空助手行、留痕行、修复后的正文行依次分开，不合并
    expect(rows).toHaveLength(3)
    expect(rows[1].content).toBe('第一次判定未过，正在修复')
    expect(rows[1].id).toContain(':p')
    expect(rows[2].content).toBe('修复后的正文')
    expect(rows[2].id).not.toContain(':p')
  })

  it('无任何助手消息时文本增量无处可落：既不建消息也不报错（载荷其余部分照常处理）', () => {
    const list = messages()
    applyPipelineProgress(list, payload({ textDelta: '孤儿文本', truncated: true }))
    expect(list).toEqual([])
  })
})

describe('工具结束事件的无 callId 回退配对', () => {
  it('同一工具的结束事件回退到最近一条 loading 行，补上结果摘要与成功标记', () => {
    const list = messages()
    applyPipelineProgress(list, payload({ turn: { instruction: '写正文' } }))
    applyPipelineProgress(list, payload({ toolEvent: { tool: 'write', phase: 'start' } }))
    // 无 callId 的结束事件：按工具名回退到上一条 loading 行，而不是新建一条
    applyPipelineProgress(list, payload({ toolEvent: { tool: 'write', phase: 'end', resultSummary: '已落盘', success: true } }))

    const tools = assistants(list)[0].toolEvents!
    expect(tools).toHaveLength(1)
    expect(tools[0].phase).toBe('end')
    expect(tools[0].loading).toBe(false)
    expect(tools[0].resultSummary).toBe('已落盘')
    expect(tools[0].success).toBe(true)
  })

  it('同名工具但非 loading 行不参与回退：匹配不到即按新的一次调用入列', () => {
    const list = messages()
    applyPipelineProgress(list, payload({ turn: { instruction: '写正文' } }))
    applyPipelineProgress(list, payload({ toolEvent: { tool: 'read', phase: 'start', callId: 'c1' } }))
    applyPipelineProgress(list, payload({ toolEvent: { tool: 'read', phase: 'end', callId: 'c1' } }))
    // 又一次同名工具的结束事件（无 callId）：最近一条同名行已非 loading，不回退到它
    applyPipelineProgress(list, payload({ toolEvent: { tool: 'read', phase: 'end' } }))

    const tools = assistants(list)[0].toolEvents!
    expect(tools).toHaveLength(2)
    expect(tools[1].phase).toBe('end')
    expect(tools[1].loading).toBe(false)
  })

  it('无 callId 的结束事件在找不到任何 loading 行时按新调用入列（id 派生自所属助手消息）', () => {
    const list = messages()
    applyPipelineProgress(list, payload({ turn: { instruction: '写正文' } }))
    applyPipelineProgress(list, payload({ toolEvent: { tool: 'count_words', phase: 'end' } }))

    const tools = assistants(list)[0].toolEvents!
    expect(tools).toHaveLength(1)
    expect(tools[0].id).toContain('count_words')
  })
})

describe('无助手消息时的载荷不静默丢弃', () => {
  it('无归属的 toolEvent / fileChange / truncated 补调试日志留痕（数据层可查）', () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
    try {
      const list = messages()
      applyPipelineProgress(list, payload({ toolEvent: { tool: 'read', phase: 'start' } }))
      expect(debug).toHaveBeenCalledTimes(1)
      expect(String(debug.mock.calls[0][0])).toContain('丢弃无归属载荷')
      expect(debug.mock.calls[0].slice(1)).toEqual([RUN, UNIT])
      expect(list).toEqual([])
      // 纯留痕载荷（同载荷无 toolEvent/fileChange/truncated）不刷日志
      applyPipelineProgress(list, payload({ textDelta: '孤儿文本' }))
      expect(debug).toHaveBeenCalledTimes(1)
    } finally {
      debug.mockRestore()
    }
  })
})

describe('taskInputBlock 与收尾', () => {
  it('任务输入标注块：空输入返回空串（调用方整块省略）', () => {
    expect(taskInputBlock('')).toBe('')
    expect(taskInputBlock('一段灵感')).toBe(`${C().pipeline.taskInputBlockHeader}\n一段灵感`)
  })

  it('收尾停掉全部流式态并把失败原因挂到最新助手消息', () => {
    const list = messages()
    applyPipelineProgress(list, payload({ turn: { instruction: '写正文\n\n一段灵感' } }))
    applyPipelineProgress(list, payload({ reasoningDelta: '想一想' }))
    applyPipelineProgress(list, payload({ toolEvent: { tool: 'write', phase: 'start' } }))

    // 提示词全文（含任务输入块）按原文展示，不二次拼接
    expect(list[0].content).toContain('一段灵感')
    finalizePipelineConversation(list, '判定未过')
    expect(assistants(list)[0].reasoning!.loading).toBe(false)
    expect(assistants(list)[0].toolEvents![0].loading).toBe(false)
    expect(assistants(list)[0].failureReason).toBe('判定未过')
  })

  it('无助手消息时收尾不挂失败原因（不凭空造消息）', () => {
    const list: PipelineConversationMessage[] = [{ id: 'u1', role: 'user', content: '写正文', timestamp: '' }]
    finalizePipelineConversation(list, '判定未过')
    expect(list).toHaveLength(1)
    expect(list[0].failureReason).toBeUndefined()
  })
})
