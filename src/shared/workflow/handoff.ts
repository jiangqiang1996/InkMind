// 节点交接上下文与节点提示词组装（所有跨节点信息只经本模块渲染，不携带任何会话历史）
import { C } from '../app-config.js'
import { replacePlaceholder } from '../text-template.js'
import type {
  WorkflowDecisionNode,
  WorkflowDecisionVerdict,
  WorkflowEdgeWhen,
  WorkflowHandoff,
  WorkflowNodeKind,
  WorkflowPromptNode,
} from '../types/workflow.js'
import { formatDecisionVerdict } from './decision.js'

/** 截断位置若落在代理对中间则回退一位：落盘 JSON / 提示词里不得出现孤立代理项 */
function safeSliceEnd(text: string, end: number): number {
  if (end <= 0 || end >= text.length) return end
  const code = text.charCodeAt(end - 1)
  return code >= 0xd800 && code <= 0xdbff ? end - 1 : end
}

export function truncateText(text: string, max: number, suffix = '\n…（内容过长已截断）'): string {
  if (text.length <= max) return text
  if (max <= suffix.length) return text.slice(0, safeSliceEnd(text, Math.max(0, max)))
  const keep = safeSliceEnd(text, Math.max(0, max - suffix.length))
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
  if (handoff.loopItem) lines.push(`循环项：${handoff.loopItem}`)
  if (handoff.outputSummary) lines.push(`摘要：\n${handoff.outputSummary}`)
  if (handoff.error) lines.push(`错误：${handoff.error}`)
  if (handoff.verdict) lines.push(`判断结论：\n${formatDecisionVerdict(handoff.verdict)}`)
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

export interface NodeIncomingContext {
  when: WorkflowEdgeWhen
  sourceId?: string
  sourceTitle?: string
  sourceKind?: WorkflowNodeKind
  verdict?: WorkflowDecisionVerdict
  /** 上游节点最近一次完成的交接包 */
  sourceHandoff?: WorkflowHandoff
  /** 本节点上一次完成的交接包（重复访问/修复时提供） */
  targetLastHandoff?: WorkflowHandoff
  /** 当前循环项（进入循环体时由调度器提供） */
  loopItem?: string
  loopIndex?: number
  loopTotal?: number
}

export interface PromptNodePromptInput {
  node: WorkflowPromptNode
  runInput?: string
  params?: Record<string, string>
  incoming?: NodeIncomingContext
}

/** 运行参数段：只展示有值的参数（键与值都由定义/用户输入约束，按纯文本渲染）；无参数时整段省略 */
function renderRunParameters(params: Record<string, string> | undefined): string {
  const entries = Object.entries(params ?? {}).filter(([, value]) => value.trim() !== '')
  return entries.map(([key, value]) => `- ${key}：${value}`).join('\n')
}

const UNATTENDED_PROMPT_RULES = [
  '【无人值守执行规则】',
  '你正在工作流节点的独立会话中执行；当前会话不包含其他节点的对话历史，也不会被后续节点复用。',
  '不得向用户提问、请求确认或等待补充信息；按节点任务与交接上下文直接完成工作。',
  '若因信息不足或环境限制确实无法完成，请如实说明原因并结束本轮。',
].join('\n')

function describeEntrance(incoming: NodeIncomingContext): string {
  const source = incoming.sourceTitle ? `「${incoming.sourceTitle}」` : '上游节点'
  if (incoming.sourceKind === 'loop' && incoming.when === 'always') {
    const index = incoming.loopIndex !== undefined && incoming.loopTotal !== undefined
      ? `（第 ${incoming.loopIndex}/${incoming.loopTotal} 项：${incoming.loopItem ?? ''}）`
      : ''
    return `循环节点${source}开始新一项迭代${index}`
  }
  if (incoming.sourceKind === 'loop' && incoming.when === 'pass') return `循环节点${source}全部迭代完成，进入完成出口`
  if (incoming.sourceKind === 'decision' && incoming.when === 'pass') return `判断节点${source}判定为真（进入真分支）`
  if (incoming.sourceKind === 'decision' && incoming.when === 'fail') return `判断节点${source}判定为假（进入假分支/回退修复）`
  return `上游节点${source}执行完成`
}

function buildContextSections(incoming: NodeIncomingContext | undefined, includeExcerpts: boolean, emptyText: string): string {
  if (!incoming) return emptyText
  const sections: Array<{ text: string }> = [
    { text: `【进入本节点的方式】\n${describeEntrance(incoming)}` },
  ]
  if (incoming.loopItem && !(incoming.sourceKind === 'loop' && incoming.when === 'always')) {
    const position = incoming.loopIndex !== undefined && incoming.loopTotal !== undefined
      ? `（第 ${incoming.loopIndex}/${incoming.loopTotal} 项）`
      : ''
    sections.push({ text: `【当前循环项】\n${incoming.loopItem}${position}` })
  }
  if (incoming.verdict && !incoming.sourceHandoff?.verdict) {
    sections.push({ text: `【上游判断结论】\n${formatDecisionVerdict(incoming.verdict)}` })
  }
  if (incoming.sourceHandoff) {
    sections.push({ text: `【上游节点${incoming.sourceTitle ? `「${incoming.sourceTitle}」` : ''}交接】\n${renderHandoff(incoming.sourceHandoff, { includeExcerpts })}` })
  }
  if (incoming.targetLastHandoff) {
    sections.push({ text: `【本节点上次交接（供继续修复参考）】\n${renderHandoff(incoming.targetLastHandoff, { includeExcerpts })}` })
  }
  return fitSections(sections, C().workflow.handoffContextMaxChars)
}

export function buildPromptNodePrompt(input: PromptNodePromptInput): string {
  const { node, incoming } = input
  const runInput = (input.runInput ?? '').trim()
  const instruction = replacePlaceholder(node.instruction, '{{input}}', runInput)
  const paramsText = renderRunParameters(input.params)
  const contextText = buildContextSections(incoming, false, '（这是工作流的起点节点，没有上游交接内容。）')
  const outputRule = node.outputMode === 'write'
    ? `本节点为写入模式，允许写入的产物路径：${node.writes.join('、')}。必须按路径交付产物。`
    : '本节点为只读模式：只输出分析或结论，不修改工作区文件；你的最终回复将作为交接摘要。'

  return [
    UNATTENDED_PROMPT_RULES,
    `【节点：${node.title}】`,
    `【执行目标】\n${instruction || node.instruction}`,
    `【任务输入｜本次运行补充要求】\n${runInput || '（无）'}`,
    ...(paramsText ? [`【运行参数】\n${paramsText}`] : []),
    `【交接上下文】\n${contextText}`,
    `【交付要求】\n${outputRule}\n完成后用简洁文本给出交接摘要与遗留事项。`,
  ].join('\n\n')
}

export interface DecisionNodePromptInput {
  node: WorkflowDecisionNode
  runInput?: string
  params?: Record<string, string>
  incoming?: NodeIncomingContext
  previousVerdicts?: WorkflowDecisionVerdict[]
}

/** 判断历史只保留最近若干条，避免无限重试撑爆上下文 */
export function formatVerdictHistory(verdicts: readonly WorkflowDecisionVerdict[] | undefined, maxItems = 5): string {
  if (!verdicts || verdicts.length === 0) return '（首次判断）'
  return verdicts.slice(-maxItems).map((verdict, index) => `第 ${index + 1} 次判断：\n${formatDecisionVerdict(verdict)}`).join('\n\n')
}

const UNATTENDED_DECISION_RULES = [
  '【无人值守判断规则】',
  '你正在工作流判断节点的独立只读会话中执行；不得向用户提问、请求确认或等待补充信息。',
  '你只依据判断提示词、上游交接与可读取的工作区文件作出真/假结论，不修改任何文件。',
].join('\n')

export function buildDecisionNodePrompt(input: DecisionNodePromptInput): string {
  const { node, incoming } = input
  const runInput = (input.runInput ?? '').trim()
  const instruction = replacePlaceholder(node.instruction, '{{input}}', runInput)
  const paramsText = renderRunParameters(input.params)
  const contextText = buildContextSections(incoming, true, '（这是工作流的起点节点，没有上游交接内容。）')
  const history = truncateText(formatVerdictHistory(input.previousVerdicts), C().workflow.handoffContextMaxChars)
  const schemaExample = '{"pass":true,"summary":"一句话判断结论","defects":[{"subject":"缺陷主题","detail":"具体问题","suggestion":"修复建议"}],"requiredFixes":["必须修复"]}'
  return [
    UNATTENDED_DECISION_RULES,
    `【判断节点：${node.title}】`,
    `【判断提示词】\n${instruction || node.instruction}`,
    `【任务输入｜本次运行补充要求】\n${runInput || '（无）'}`,
    ...(paramsText ? [`【运行参数】\n${paramsText}`] : []),
    `【上下游上下文】\n${contextText}`,
    `【历史判断结论】\n${history}`,
    `【输出格式】\n只输出一个 JSON 对象，不要输出 Markdown 代码块或任何其它文字。格式：${schemaExample}\n判定为真时 pass=true，defects 与 requiredFixes 可为空数组；判定为假时 pass=false，必须在 defects 或 requiredFixes 中给出可执行的修复要求。`,
  ].join('\n\n')
}
