// dsh 流式归一化纯函数簇（从 dsh-runtime 拆出）：门面事件类型 + chunk/session 事件归一 + 摘要截断。
// 无运行时引导依赖：SDK 类型仅经 import type 引入，常量经 C() 读取，单测可独立钉住归一口径。
import type * as dshLlm from '@deepseek-ai/dsh-llm'
import type * as dshSession from '@deepseek-ai/dsh-session'
import { C } from '../../shared/app-config.js'
import { ThinkTagSplitter, stripThinkTagLiterals } from './think-splitter.js'

/** 门面事件：旧 session.subscribe 回调的归一化子集 */
export type DshSessionEvent =
  | { type: 'context_usage'; provider?: string; providerName?: string; model?: string; contextWindow?: number; usage?: dshLlm.TokenUsage }
  | { type: 'text_delta'; delta: string }
  | { type: 'reasoning_delta'; delta: string }
  | { type: 'tool_start'; tool: string; callId?: string; paramsSummary?: string }
  | { type: 'tool_end'; tool: string; callId?: string; resultSummary?: string; success?: boolean }
  /** 新一轮 turn 开启（turn 1 = 本任务首轮；turn ≥ 2 = 运行中追加的追问轮）。
   *  seq = 该 turn/start 事件的会话序号（fork 回退锚点用） */
  | { type: 'turn_start'; turn: number; seq: number }
  | { type: 'turn_end'; turn: number; reason: 'completed' | 'max-tokens' | 'aborted' | 'error' | 'blocked' | 'interrupted' | 'unknown'; seq: number }
  /** 待送达消息被驱动器的某个 turn 认领（dsh agent/inbox/claimed）：
   *  messageId 为主进程投递时登记的消息标识，宿主据此把插话徽标转为已送达 */
  | { type: 'pending_claimed'; messageId: string; turn: number }
  /** 上下文压缩检查点（官方 dsh-compaction 的 compaction/summary）：较早历史被折叠成一条摘要，
   *  近期对话原样保留。摘要事件只进会话日志（不进表层），宿主据此在消息流里留痕 */
  | { type: 'compaction'; compactionId: string; shadowedCount: number; shadowedTokens: number; provider: string; model: string }
  | { type: 'sub_session'; subTaskId: string; agentId: string; phase: 'start' | 'delta' | 'reasoning' | 'tool' | 'done' | 'error'; delta?: string; tool?: string; toolPhase?: 'start' | 'end'; callId?: string; paramsSummary?: string; resultSummary?: string; summary?: string; error?: string; success?: boolean; depth?: number; parentSubTaskId?: string }
// 工具摘要/子会话摘要截断上限：limits.toolSummaryMaxChars / limits.subSessionSummaryMaxChars 单一来源（默认参数在调用时求值）

export function truncate(s: string, max: number = C().limits.toolSummaryMaxChars): string {
  return s.length > max ? `${s.slice(0, max)}…` : s
}

/** dsh turn 结束原因归一到门面枚举（未知扩展原因折叠为 unknown，保证消费方穷举安全） */
export function normalizeTurnEndReason(kind: string): 'completed' | 'max-tokens' | 'aborted' | 'error' | 'blocked' | 'interrupted' | 'unknown' {
  switch (kind) {
    case 'completed':
    case 'max-tokens':
    case 'aborted':
    case 'error':
    case 'blocked':
    case 'interrupted':
      return kind
    default:
      return 'unknown'
  }
}

/** 工具参数实时/摘要详情键优先级（对齐 DeepSeek Harness process-activity.ts LIVE_TOOL_DETAIL_KEYS）：
 *  首个非空且受支持的字段即单行详情（questions 取首个非空 question）；不按工具类别定制。 */
const TOOL_DETAIL_KEYS = [
  'title', 'description', 'objective', 'task', 'task_name', 'name', 'question', 'questions', 'prompt', 'message',
  'command', 'cmd', 'queries', 'query', 'pattern', 'url', 'uri', 'file_path', 'path', 'target', 'action', 'status',
] as const
const TOOL_DETAIL_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/** 合并空白并限制为字素簇上限（截断省略号计入上限）。 */
function normalizeToolDetail(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  const max = C().limits.toolSummaryMaxChars
  if (normalized.length <= max) return normalized
  const chars: string[] = []
  for (const { segment } of TOOL_DETAIL_SEGMENTER.segment(normalized)) {
    if (chars.length === max) return `${chars.slice(0, max - 1).join('').trimEnd()}…`
    chars.push(segment)
  }
  return normalized
}

function toolDetailText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.every(item => typeof item === 'string')) return value.join(', ')
  return ''
}

function toolQuestionDetail(value: unknown): string {
  if (!Array.isArray(value)) return ''
  for (const item of value) {
    if (item === null || typeof item !== 'object') continue
    const detail = toolDetailText(Reflect.get(item, 'question'))
    if (detail.trim() !== '') return detail
  }
  return ''
}

/** 从工具原始参数 JSON 中提取 Harness 口径的单行详情；无受支持字段/非 JSON 回退原文截断。 */
function summarizeToolArguments(raw: string): string | undefined {
  if (!raw) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>
      for (const key of TOOL_DETAIL_KEYS) {
        if (!Object.hasOwn(record, key)) continue
        const value = record[key]
        const text = key === 'questions' ? toolQuestionDetail(value) : toolDetailText(value)
        const detail = normalizeToolDetail(text)
        if (detail) return detail
      }
    }
    return truncate(raw)
  } catch {
    return truncate(raw)
  }
}

/** 从 tool/result 的内容块中提取结果摘要 */
function summarizeToolResult(content: readonly unknown[]): { summary?: string } {
  const text = contentBlockText(content)
  return { summary: text ? truncate(text) : undefined }
}

export function contentBlockText(content: readonly unknown[]): string {
  let text = ''
  for (const block of content) {
    if (block && typeof block === 'object' && 'type' in block) {
      const value = block as { type: string; text?: string }
      if (value.type === 'text' && value.text) text += value.text
    }
  }
  return text
}

/** 处理一个流式 chunk（agent/assistant-stream 帧的 chunk 成员）：text/reasoning 增量归一为门面事件。
 *  think 标签切分器跨 chunk 维持未闭合状态，与 processSessionEvent 的调用方各持一实例。 */
export function processStreamChunk(
  chunk: dshLlm.StreamChunk,
  splitter: ThinkTagSplitter,
  emit: (e: DshSessionEvent) => void,
): void {
  if (chunk.type === 'text-delta') {
    for (const piece of splitter.feed(chunk.text)) {
      if (piece.reasoning) {
        const cleaned = stripThinkTagLiterals(piece.text)
        if (cleaned) emit({ type: 'reasoning_delta', delta: cleaned })
        // 不变量：feed 两个 push 点（slice(0,at>0) 与 if(emit) 守卫）保证 piece.text 非空，空正文假支构造上不可达（防御保留）
        /* v8 ignore start */
      } else if (piece.text) {
        emit({ type: 'text_delta', delta: piece.text })
      }
      /* v8 ignore stop */
    }
  } else if (chunk.type === 'reasoning-delta') {
    const cleaned = stripThinkTagLiterals(chunk.text)
    if (cleaned) emit({ type: 'reasoning_delta', delta: cleaned })
  }
}

/** 流轮结束（turn/end）时冲刷 think 切分器的扣留残留：
 *  feed 把可能是标签前缀的尾部扣在 pending（如以 "<th" 结尾被截断），不冲刷则该段正文静默丢失；
 *  且续写轮复用同一 splitter 实例时，残留前缀会让续写首段被误判为思考块泄漏进 reasoning 流。
 *  归属按 flush() 的宽容收尾语义（残留归当前模式，未闭合思考块照常吐出） */
export function flushThinkSplitter(splitter: ThinkTagSplitter, emit: (e: DshSessionEvent) => void): void {
  for (const piece of splitter.flush()) {
    if (piece.reasoning) {
      const cleaned = stripThinkTagLiterals(piece.text)
      // 不变量：flush 残留恒为不完整标签前缀（feed hold）且空残留已提前返回，两个假支构造上不可达（防御保留）
      /* v8 ignore start */
      if (cleaned) emit({ type: 'reasoning_delta', delta: cleaned })
    } else if (piece.text) {
      emit({ type: 'text_delta', delta: piece.text })
    }
    /* v8 ignore stop */
  }
}

/** Shared event processor: normalize session events into DshSessionEvent stream.
 *  Used by both the parent session handler and the child relay bridge.
 *  流式增量（text-delta/reasoning-delta）不再走 session 事件，
 *  改经 agent/assistant-stream 帧（processStreamChunk 处理）。
 *  导出供单测直接钉住归一化行为（tool/result 多块摘要等）。 */
export function processSessionEvent(
  event: dshSession.SessionEvent,
  toolNames: Map<string, string>,
  emit: (e: DshSessionEvent) => void,
): void {
  if (event.type === 'turn/start') {
    emit({ type: 'turn_start', turn: event.data.turn, seq: Number(event.seq) })
  } else if (event.type === 'tool/call') {
    toolNames.set(event.data.callId, event.data.name)
    emit({
      type: 'tool_start',
      tool: event.data.name,
      callId: event.data.callId,
      paramsSummary: summarizeToolArguments(event.data.arguments),
    })
  } else if (event.type === 'tool/result') {
    const callId = event.data.message.source.callId
    const blocks = event.data.message.content
    // dsh 0.2 起工具结果是扁平 ContentBlock 列表（文本/图像/文件块同层），不再有 tool-result 块的
    // 嵌套 content：直接合并块内文本得摘要。失败判定取事件 error 与消息级 isError
    // （块的 isError 字段随扁平块模型一同退场）
    const { summary } = summarizeToolResult(blocks)
    const isError = event.data.error !== undefined || event.data.message.isError === true
    emit({
      type: 'tool_end',
      tool: toolNames.get(callId) ?? 'tool',
      callId,
      resultSummary: summary,
      success: !isError,
    })
  } else if (event.type === 'compaction/summary') {
    // 官方压缩检查点（日志事件，不入表层）：被折叠范围与估算 token 数都在事件上，
    // 摘要正文不随事件外发（它已作为一条替换型 user/message 进入模型可见历史）
    emit({
      type: 'compaction',
      compactionId: String(event.data.compactionId),
      shadowedCount: event.data.shadowedSeqs.length,
      shadowedTokens: event.data.shadowedTokenCount,
      provider: event.data.provider,
      model: event.data.model,
    })
  }
}
