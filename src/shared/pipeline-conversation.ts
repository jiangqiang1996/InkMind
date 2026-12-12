// 流水线单元对话记录归约器（主进程与渲染进程共享）
//
// 主进程（unit-runner）用它从 PIPELINE_PROGRESS 事件构建物化快照；渲染进程（stores/pipeline）
// 用它实时累积，保证「运行中查看」与「完成后查看」完全一致。
//
// 本文件只做归约，不做截断：单元快照按 unitKey 分片，一个单元的对话量有界
// （一次会话 + 若干修复回合），落盘与 IPC 载荷不再需要整套截断补丁。
import type { PipelineConversationMessage, PipelineProgressPayload } from './types/pipeline.js'
import type { ToolEventSummary } from './types/index.js'
import { C } from './app-config.js'

function lastAssistant(messages: PipelineConversationMessage[]): PipelineConversationMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant') return messages[i]
  }
  return undefined
}

/** 任务输入标注块（执行器 prompt 注入与归约器 turn 拼接共享的单一来源）：
 *  空输入返回空串，调用方整块省略；标题真源 constants pipeline.taskInputBlockHeader */
export function taskInputBlock(input: string): string {
  return input ? `${C().pipeline.taskInputBlockHeader}\n${input}` : ''
}

/**
 * 文本/思考增量的归属消息：模型一次响应内的工具调用会记入当前助手消息的 toolEvents，
 * 工具结束后的文本属于模型的新一轮响应——继续追加会把工具卡片挤到整段文本之后（渲染按
 * content → toolEvents 固定顺序），故此时切分出新助手消息，保持对话按时间顺序渲染。
 */
function textTarget(messages: PipelineConversationMessage[], payload: PipelineProgressPayload): PipelineConversationMessage | undefined {
  const last = messages.length ? messages[messages.length - 1] : undefined
  // 程序留痕行（id 含 `:p`）只承载展示文本，模型输出不得并入其中（否则留痕与正文混成一段）
  if (last && last.role === 'assistant' && !last.toolEvents?.length && !isSeparatorMessage(last)) return last
  const previous = lastAssistant(messages)
  if (!previous) return undefined
  const turnIndex = messages.filter(m => m.role === 'user').length
  const segment = messages.filter(m => m.role === 'assistant').length + 1
  const fresh: PipelineConversationMessage = {
    id: `${payload.runId}:${payload.unitKey}:a${turnIndex}s${segment}`,
    role: 'assistant',
    content: '',
    timestamp: new Date().toISOString(),
  }
  messages.push(fresh)
  return fresh
}

/** 程序留痕消息判定（id 段标记 `:p`，与渲染层的展示态判定同源） */
function isSeparatorMessage(message: PipelineConversationMessage): boolean {
  return message.id.includes(':p')
}

/**
 * 工具事件配对：自最后一条助手消息向前回溯（callId 命中优先，其次同名工具的最近 loading 行）。
 * 一次响应内 tool_start 之后若仍有文本/思考增量，切分会把随后的 tool_end 落到新助手消息上——
 * 只查「当前助手消息」会配对失败：同一工具在记录里呈两行（旧行 phase 恒为 start、拿不到
 * resultSummary/success），故配对范围必须跨消息回溯。
 */
function findToolEvent(
  messages: PipelineConversationMessage[],
  event: NonNullable<PipelineProgressPayload['toolEvent']>,
): ToolEventSummary | undefined {
  let fallback: ToolEventSummary | undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role !== 'assistant') continue
    const tools = message.toolEvents
    if (!tools?.length) continue
    for (let j = tools.length - 1; j >= 0; j--) {
      const tool = tools[j]
      if (event.callId && tool.id === event.callId) return tool
      // 回退只认最近一条同名 loading 行：仅工具结束事件需要回退配对
      if (event.phase === 'end' && !fallback && tool.tool === event.tool && tool.loading) fallback = tool
    }
  }
  return fallback
}

/**
 * 将一条进度事件归约进对话记录：
 * - turn → 追加用户消息 + 新的流式助手消息
 * - textDelta / reasoningDelta → 追加到当前响应的助手消息（工具事件之后切分新消息）
 * - toolEvent → 跨助手消息回溯配对（callId 优先，无 callId 时回退同名工具最近 loading 行）
 * - separator → 程序留痕行，追加为独立助手消息（只进展示层，绝不进模型 prompt）
 * - fileChange → 追加到最新助手消息的 fileChanges
 */
export function applyPipelineProgress(messages: PipelineConversationMessage[], payload: PipelineProgressPayload): void {
  // 程序留痕先入列：同一载荷里后续的 turn 会在其后另起用户/助手消息，模型输出不与留痕混段
  if (payload.separator) {
    messages.push({
      id: `${payload.runId}:${payload.unitKey}:p${messages.length}`,
      role: 'assistant',
      content: payload.separator,
      timestamp: new Date().toISOString(),
    })
  }
  if (payload.turn) {
    const index = messages.filter(m => m.role === 'user').length + 1
    const timestamp = new Date().toISOString()
    messages.push({
      id: `${payload.runId}:${payload.unitKey}:u${index}`,
      role: 'user',
      // 单元提示词已由运行器拼好（含任务输入块）：详情所见即模型所见，不再二次拼接
      content: payload.turn.instruction,
      timestamp,
    })
    messages.push({
      id: `${payload.runId}:${payload.unitKey}:a${index}`,
      role: 'assistant',
      content: '',
      timestamp,
    })
  }
  if (payload.textDelta || payload.reasoningDelta) {
    const target = textTarget(messages, payload)
    // 无文本目标仅跳过文本追加：同载荷并存的 toolEvent/fileChange/truncated 照常处理
    if (target) {
      if (payload.textDelta) target.content += payload.textDelta
      if (payload.reasoningDelta) {
        if (!target.reasoning) target.reasoning = { content: '', loading: true }
        target.reasoning.content += payload.reasoningDelta
      }
    }
  }
  const assistant = lastAssistant(messages)
  if (!assistant) {
    // 无助手消息即返回会静默丢弃同载荷的 toolEvent/fileChange/truncated：补调试日志留痕
    if (payload.toolEvent || payload.fileChange || payload.truncated) {
      console.debug('[pipeline-conversation] 丢弃无归属载荷（无助手消息）:', payload.runId, payload.unitKey)
    }
    return
  }
  if (payload.toolEvent) {
    const event = payload.toolEvent
    let tool = findToolEvent(messages, event)
    if (!tool) {
      const tools = assistant.toolEvents ?? (assistant.toolEvents = [])
      tool = {
        id: event.callId || `${assistant.id}-${event.tool}-${tools.length}`,
        tool: event.tool,
        phase: event.phase,
        loading: event.phase === 'start',
      }
      tools.push(tool)
    }
    tool.phase = event.phase
    tool.loading = event.phase === 'start'
    if (event.paramsSummary !== undefined) tool.paramsSummary = event.paramsSummary
    if (event.resultSummary !== undefined) tool.resultSummary = event.resultSummary
    if (event.success !== undefined) tool.success = event.success
  }
  if (payload.fileChange) {
    const changes = assistant.fileChanges ?? (assistant.fileChanges = [])
    changes.push({ ...payload.fileChange })
  }
  if (payload.truncated) assistant.truncated = true
}

/** 单元结束时收尾：停止全部助手消息的流式态；失败时把原因挂到最新助手消息 */
export function finalizePipelineConversation(messages: PipelineConversationMessage[], error?: string): void {
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    if (message.reasoning) message.reasoning.loading = false
    message.toolEvents?.forEach(tool => { tool.loading = false })
  }
  const assistant = lastAssistant(messages)
  if (error && assistant) assistant.failureReason = error
}