// 节点交接上下文与节点提示词组装（所有跨节点信息只经本模块渲染，不携带任何会话历史）
import { C } from '../app-config.js'
import { replacePlaceholder } from '../text-template.js'
import type {
  WorkflowEdgeWhen,
  WorkflowHandoff,
  WorkflowPromptNode,
  WorkflowReviewVerdict,
} from '../types/workflow.js'
import { formatReviewVerdict } from './review.js'

export function truncateText(text: string, max: number, suffix = '\n…（内容过长已截断）'): string {
  if (text.length <= max) return text
  if (max <= suffix.length) return text.slice(0, Math.max(0, max))
  const keep = Math.max(0, max - suffix.length)
  return `${text.slice(0, keep)}${suffix}`
}

export function summarizeOutput(output: string): string {
  return truncateText(output.trim(), C().workflow.outputSummaryMaxChars)
}

export function renderHandoff(handoff: WorkflowHandoff, options: { includeExcerpts?: boolean } = {}): string {
  const lines: string[] = [
    `节点：${handoff.title}（第 ${handoff.visit} 次访问，尝试 ${handoff.attempt}）`,
    `状态：${handoff.status === 'completed' ? '完成' : '失败'}`,
  ]
  if (handoff.outputSummary) lines.push(`摘要：\n${handoff.outputSummary}`)
  if (handoff.error) lines.push(`错误：${handoff.error}`)
  if (handoff.review) lines.push(`审查结论：\n${formatReviewVerdict(handoff.review)}`)
  if (handoff.artifacts.length > 0) {
    lines.push('产物：')
    for (const artifact of handoff.artifacts) {
      const facts = artifact.exists
        ? `存在${artifact.bytes !== undefined ? `，${artifact.bytes} 字节` : ''}${artifact.chars !== undefined ? `，${artifact.chars} 字符` : ''}`
        : '不存在'
      lines.push(`- ${artifact.path}（${facts}）`)
      if (options.includeExcerpts && artifact.excerpt) {
        lines.push(`  摘录：${artifact.excerpt.replace(/\n/g, '\n  ')}`)
      }
    }
  } else {
    lines.push('产物：（无声明产物）')
  }
  return lines.join('\n')
}

function fitSections(sections: Array<{ text: string; max?: number }>, maxChars: number): string {
  const out: string[] = []
  let used = 0
  for (const section of sections) {
    const text = section.text.trim()
    if (!text) continue
    const remaining = maxChars - used
    if (remaining <= 0) break
    const piece = text.length > remaining ? truncateText(text, remaining) : text
    out.push(piece)
    used += piece.length + 2
  }
  return out.join('\n\n')
}

export interface PromptIncomingContext {
  when: WorkflowEdgeWhen
  reviewTitle?: string
  verdict?: WorkflowReviewVerdict
  reviewedNodeTitle?: string
  reviewedHandoff?: WorkflowHandoff
  targetLastHandoff?: WorkflowHandoff
}

export interface PromptNodePromptInput {
  node: WorkflowPromptNode
  runInput?: string
  incoming?: PromptIncomingContext
}

const UNATTENDED_PROMPT_RULES = [
  '【无人值守执行规则】',
  '你正在工作流节点的独立会话中执行；当前会话不包含其他节点的对话历史，也不会被后续节点复用。',
  '不得向用户提问、请求确认或等待补充信息；按节点任务与交接上下文直接完成工作。',
  '若因信息不足或环境限制确实无法完成，请如实说明原因并结束本轮。',
].join('\n')

export function buildPromptNodePrompt(input: PromptNodePromptInput): string {
  const { node, incoming } = input
  const runInput = (input.runInput ?? '').trim()
  const instruction = replacePlaceholder(node.instruction, '{{input}}', runInput)

  const handoffSections: Array<{ text: string; max?: number }> = []
  if (incoming) {
    const whenText = incoming.when === 'pass' ? '上一节点审查通过' : incoming.when === 'fail' ? '上一节点审查未通过（回退修复）' : '上游节点交接'
    handoffSections.push({ text: `【进入本节点的方式】\n${whenText}${incoming.reviewTitle ? `（审查节点：${incoming.reviewTitle}）` : ''}` })
    if (incoming.verdict) {
      handoffSections.push({ text: `【审查结论】\n${formatReviewVerdict(incoming.verdict)}` })
    }
    if (incoming.reviewedHandoff) {
      handoffSections.push({ text: `【${incoming.reviewedNodeTitle ? `被审查节点「${incoming.reviewedNodeTitle}」` : '上游节点'}交接】\n${renderHandoff(incoming.reviewedHandoff)}` })
    }
    if (incoming.targetLastHandoff) {
      handoffSections.push({ text: `【本节点上次交接（供继续修复参考）】\n${renderHandoff(incoming.targetLastHandoff)}` })
    }
  }
  const handoffText = handoffSections.length > 0
    ? fitSections(handoffSections, C().workflow.handoffContextMaxChars)
    : '（这是工作流的起点节点，没有上游交接内容）'

  const outputRule = node.outputMode === 'write'
    ? `本节点为写入模式，允许写入的产物路径：${node.writes.join('、')}。必须按路径交付产物。`
    : '本节点为只读模式：只输出分析或结论，不修改工作区文件；你的最终回复将作为交接摘要。'

  return [
    UNATTENDED_PROMPT_RULES,
    `【节点】${node.title}`,
    `【执行目标】\n${instruction || node.instruction}`,
    `【任务输入｜本次运行补充要求】\n${runInput || '（无）'}`,
    `【交接上下文】\n${handoffText}`,
    `【交付要求】\n${outputRule}\n完成后用简洁文本给出交接摘要与遗留事项。`,
  ].join('\n\n')
}

export interface ReviewNodePromptInput {
  reviewTitle: string
  criteria: string
  reviewedPrompt: WorkflowPromptNode
  reviewedVisit: number
  reviewedHandoff?: WorkflowHandoff
  previousVerdicts?: WorkflowReviewVerdict[]
}

const UNATTENDED_REVIEW_RULES = [
  '【无人值守审查规则】',
  '你正在工作流审查节点的独立只读会话中执行；不得向用户提问、请求确认或等待补充信息。',
  '你只判断被审查节点的产出是否满足审查标准，不修改任何文件。',
].join('\n')

export function buildReviewNodePrompt(input: ReviewNodePromptInput): string {
  const { reviewedPrompt, reviewedHandoff } = input
  const handoffText = reviewedHandoff
    ? renderHandoff(reviewedHandoff, { includeExcerpts: true })
    : '（被审查节点没有可用交接内容）'
  const history = input.previousVerdicts && input.previousVerdicts.length > 0
    ? input.previousVerdicts.map((verdict, index) => `第 ${index + 1} 次审查：\n${formatReviewVerdict(verdict)}`).join('\n\n')
    : '（首次审查）'
  const schemaExample = '{"pass":true,"summary":"一句话审查结论","defects":[{"subject":"缺陷主题","detail":"具体问题","suggestion":"修复建议"}],"requiredFixes":["必须修复项"]}'
  return [
    UNATTENDED_REVIEW_RULES,
    `【审查节点】${input.reviewTitle}`,
    `【审查标准】\n${input.criteria}`,
    `【被审查节点】${reviewedPrompt.title}（第 ${input.reviewedVisit} 次访问）\n目标：\n${reviewedPrompt.instruction}`,
    `【被审查节点交接】\n${handoffText}`,
    `【历史审查意见】\n${history}`,
    `【输出格式】\n只输出一个 JSON 对象，不要输出 Markdown 代码块或任何其它文字。格式：${schemaExample}\n审查通过时 pass=true，defects 与 requiredFixes 可为空数组；审查未通过时 pass=false，必须在 defects 或 requiredFixes 中给出可执行的修复要求。`,
  ].join('\n\n')
}
