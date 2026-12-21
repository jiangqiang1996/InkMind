// 会话卡片渲染模型：对齐 DeepSeek Harness ui-chat（ReasoningRow / 过程分组）的纯派生逻辑。
// - reasoningDisplayText：剥离模型推理中的 <signature> 包装（Harness reasoning-text.ts）
// - firstLine / latestCompletedParagraphFirstLine / thinkSummary：Think 行摘要规则
// - toolRowModel：工具行 state/summary/error 派生（paramsSummary 首行截断）
// - subAgentRowModel：子代理卡片状态/工具调用数/输出摘要
// - formatRunDuration：Harness 运行/完成时长文案（X小时Y分Z秒）
// 组件保持纯函数消费；此处不依赖 Vue 运行时，便于单测。
import { C } from '@shared/app-config'
import { replacePlaceholder } from '@shared/text-template'
import { truncateHead } from './text-truncate'

/** Harness reasoning-text.ts：模型推理展示文本准备。
 *  `<signature>` 包装块只保留闭合标签后的正文；仅前缀/未闭合时显示为空（避免签名乱码当思考）。 */
export function reasoningDisplayText(text: string): string {
  if (text[0] !== '<') return text
  const opening = '<signature>'
  if (opening.startsWith(text)) return ''
  if (!text.startsWith(opening)) return text
  const closing = '</signature>'
  const end = text.indexOf(closing, opening.length)
  if (end === -1) return ''
  let start = end + closing.length
  while (start < text.length) {
    if (text[start] === '\n') start++
    else if (text[start] === '\r' && text[start + 1] === '\n') start += 2
    else break
  }
  return text.slice(start)
}

/** Harness ReasoningRow.firstLine：摘要取首行（无换行即全文）。
 *  网关内联 think 块内容常以换行开头（标签后立即换行），跳过前导空行取首个非空行。 */
export function firstLine(text: string): string {
  // 剥前导空白行（含 CRLF：仅剥 \n 会让 "\r\n" 开头的 think 块首行返回孤立 "\r"）
  const body = text.replace(/^(?:[ \t]*\r?\n)+/, '')
  const nl = body.indexOf('\n')
  return (nl === -1 ? body : body.slice(0, nl)).replace(/\r$/, '')
}

/** Harness ReasoningRow.latestCompletedParagraphFirstLine：运行中只预览
 *  「首行以换行结束」的最近段落首行；尚未换行的单行不生成预览。 */
export function latestCompletedParagraphFirstLine(text: string): string {
  let summary = ''
  let paragraphStart = 0
  const separator = /\r?\n(?:[\t ]*\r?\n)+/g
  for (;;) {
    const nextParagraph = separator.exec(text)
    const paragraphEnd = nextParagraph === null ? text.length : nextParagraph.index + nextParagraph[0].indexOf('\n')
    const newline = text.indexOf('\n', paragraphStart)
    if (newline !== -1 && newline <= paragraphEnd) {
      const candidate = text.slice(paragraphStart, newline).trim()
      if (candidate !== '') summary = candidate
    }
    if (nextParagraph === null) return summary
    paragraphStart = nextParagraph.index + nextParagraph[0].length
  }
}

/** Think 行摘要（Harness ReasoningRow）：running 取最近已完成段落首行，settled 回首行。 */
export function thinkSummary(text: string, running: boolean): string {
  return running ? latestCompletedParagraphFirstLine(text) : firstLine(text)
}

/** 子会话视图计时阈值：超过 ui.turnStatusClockAfterMs 才展示时钟 */
export function turnStatusClockAfterMs(): number {
  return C().ui.turnStatusClockAfterMs
}

/** Harness formatRunDuration：时长文案（整秒；≥60 秒带分；≥1 小时带小时；无空格）。
 *  例如 5_000 → "5秒"，65_000 → "1分5秒"，3_665_000 → "1小时1分5秒"。 */
export function formatRunDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor(total / 60) % 60
  const seconds = total % 60
  let text = ''
  if (hours > 0) text += `${hours}小时`
  if (total >= 60) text += `${minutes}分`
  text += `${seconds}秒`
  return text
}

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  // 秒级时长格式（{seconds} 占位）：真源 defaults/constants.json ui.elapsedSecondsFormat
  return minutes > 0 ? `${minutes}:${String(seconds).padStart(2, '0')}` : replacePlaceholder(C().ui.elapsedSecondsFormat, '{seconds}', String(seconds))
}

type ToolRowState = 'running' | 'ok' | 'error'

/** 工具行模型：state 由 loading/success 推导，summary 优先取参数摘要 */
export interface ToolRowModel {
  state: ToolRowState
  title: string
  summary?: string
  output?: string
  errorSummary?: string
}

/** 从工具参数摘要派生单行摘要（dsh-web deriveSummary 语义）。
 *  主进程恒发 paramsSummary（TOOL_SUMMARY_MAX_CHARS 截断），无原始参数回退数据源——
 *  rawArgs/SUMMARY_KEYS 回退分支已删（ToolEventPayload 从不携带 input/output，孤儿死代码） */
function deriveToolSummary(paramsSummary?: string): string | undefined {
  return paramsSummary ? firstLine(paramsSummary) : undefined
}

/** 工具行完整模型：state/标题/摘要/输出/错误行（dsh-web toolRowModel 语义） */
export function toolRowModel(input: {
  tool: string
  loading: boolean
  success?: boolean
  paramsSummary?: string
  resultSummary?: string
}): ToolRowModel {
  let state: ToolRowState
  // 仅显式 success === true 判 ok：归约层对「未收到成功标记」一律先省略字段而非伪造成功
  // （dsh-stream tool_end 恒带 success，缺失即表示 end 事件从未到达——如用户中止，收尾只清 loading），
  // 若把该缺失当作成功，被中断的工具行会无扫光、无失败色地播报为「成功」
  if (input.loading) state = 'running'
  else if (input.success === true) state = 'ok'
  else state = 'error'
  const output = input.resultSummary
  return {
    state,
    // 标题消费 C().agents.toolLabels（与代理工具配置面板同一来源）；Object.hasOwn 原型键防护：
    // 病态工具名（如 'constructor'/'toString'）不得经原型链命中 Object.prototype 成员作为标题
    title: Object.hasOwn(C().agents.toolLabels, input.tool) ? C().agents.toolLabels[input.tool] : input.tool,
    summary: deriveToolSummary(input.paramsSummary),
    output,
    // 错误行取输出首行（dsh-web errorSummary 语义）
    errorSummary: state === 'error' && output ? firstLine(output) : undefined,
  }
}

type SubAgentState = 'running' | 'done' | 'error'

/** 子代理状态 → 展示标签（Record 保证穷尽所有状态；SubSessionView 面包屑同口径消费） */
export const STATE_LABELS: Record<SubAgentState, string> = {
  running: '执行中',
  done: '已完成',
  error: '失败',
}

/** 子代理卡片模型：状态标签 + 输出摘要 + 工具调用数 */
export interface SubAgentRowModel {
  state: SubAgentState
  stateLabel: string
  outputPreview?: string
  toolCount: number
}

/** 子代理输出预览截断阈值（字符）：真源 ui.subOutputPreviewMaxChars，调用点读取 */
function truncatePreview(text: string): string | undefined {
  if (!text) return undefined
  return truncateHead(text, C().ui.subOutputPreviewMaxChars)
}

export function subAgentRowModel(input: {
  status: SubAgentState
  text: string
  toolCount: number
}): SubAgentRowModel {
  const stateLabel = STATE_LABELS[input.status]
  return {
    state: input.status,
    stateLabel,
    outputPreview: truncatePreview(input.text),
      toolCount: input.toolCount,
  }
}
