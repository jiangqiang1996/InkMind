// DeepSeek Harness 桌面端 ui-chat 过程分组与活动摘要（对齐
// packages/client/ui-chat/src/client/conversation-nodes/process-groups.ts 与 process-activity.ts）。
// 纯派生逻辑：把 InkMind 消息时间线切成「过程组 ↔ 助手回复」行序列，按工具名分类计数并生成
// 运行中/已结束组标题。桌面端默认展示策略（standard）下：过程组头随执行实时更新，历史组可展开，
// 助手回复始终独立于过程组展示。
import type { ChatTimelineItem } from '@shared/types'
import { reasoningDisplayText } from './chat-cards'

/** 过程活动类别（与 Harness ProcessActivity 同名同序）。 */
export type ProcessActivity =
  | 'read' | 'readImage' | 'search' | 'write' | 'edit' | 'commands' | 'code'
  | 'webSearch' | 'webFetch' | 'subagents' | 'plan' | 'questions' | 'tools'

export interface ProcessCount {
  kind: ProcessActivity
  count: number
}

/** 过程组活动摘要：类别计数（次数降序、同数保持首次出现顺序）+ 实时类别与详情。 */
export interface ProcessActivitySummary {
  counts: readonly ProcessCount[]
  running: ProcessActivity | undefined
  runningDetail: string
}

export type ReasoningTimelineItem = Extract<ChatTimelineItem, { kind: 'reasoning' }>
export type ToolTimelineItem = Extract<ChatTimelineItem, { kind: 'tool' }>
export type SubTimelineItem = Extract<ChatTimelineItem, { kind: 'sub' }>

export type ProcessMember =
  | { kind: 'reasoning'; key: string; index: number; item: ReasoningTimelineItem }
  | { kind: 'tool'; key: string; index: number; item: ToolTimelineItem }
  | { kind: 'sub'; key: string; index: number; item: SubTimelineItem }

export interface ProcessGroupData {
  key: string
  /** true = 该组已被后续回复/分隔或整轮终态关闭；false = 仍在运行的尾组。 */
  closed: boolean
  members: readonly ProcessMember[]
  summary: ProcessActivitySummary
}

export type AssistantFlowRow =
  | { kind: 'process'; key: string; group: ProcessGroupData }
  | { kind: 'reply'; key: string; index: number; text: string }

/** Harness 中文文案真源（packages/client/ui-chat/src/client/locale.ts）。 */
export const PROCESS_RUNNING_LABELS: Readonly<Record<ProcessActivity, string>> = {
  read: '正在读取文件',
  readImage: '正在读取图片',
  search: '正在搜索代码',
  write: '正在写入文件',
  edit: '正在编辑文件',
  commands: '正在运行命令',
  code: '正在运行代码',
  webSearch: '正在搜索网页',
  webFetch: '正在访问网页',
  subagents: '正在协调子智能体',
  plan: '正在更新计划',
  questions: '等待你的操作',
  tools: '正在调用工具',
}

export const PROCESS_DONE_LABELS: Readonly<Record<ProcessActivity, string>> = {
  read: '已读取文件',
  readImage: '已读取图片',
  search: '已搜索代码',
  write: '已写入文件',
  edit: '修改了文件',
  commands: '执行了命令',
  code: '运行了代码',
  webSearch: '已搜索网页',
  webFetch: '已访问网页',
  subagents: '已协调子智能体',
  plan: '更新了计划',
  questions: '向用户提出了问题',
  tools: '已调用工具',
}

const PROCESS_ANALYZING_LABEL = '正在分析请求'
const PROCESS_DONE_ANALYZING_LABEL = '已完成分析'

/** 实时详情参数键优先级（Harness LIVE_TOOL_DETAIL_KEYS 逐项一致）。 */
const LIVE_DETAIL_KEYS = [
  'title', 'description', 'objective', 'task', 'task_name', 'name', 'question', 'questions', 'prompt', 'message',
  'command', 'cmd', 'queries', 'query', 'pattern', 'url', 'uri', 'file_path', 'path', 'target', 'action', 'status',
] as const

const LIVE_DETAIL_MAX_CHARS = 160
const detailSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/** 实时详情规范化：合并空白、去首尾、限制 160 个字素簇（截断省略号计入上限）。 */
export function normalizeProcessDetail(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length <= LIVE_DETAIL_MAX_CHARS) return normalized
  const chars: string[] = []
  for (const { segment } of detailSegmenter.segment(normalized)) {
    if (chars.length === LIVE_DETAIL_MAX_CHARS) {
      return `${chars.slice(0, LIVE_DETAIL_MAX_CHARS - 1).join('').trimEnd()}…`
    }
    chars.push(segment)
  }
  return normalized
}

function detailValueText(value: unknown): string {
  if (typeof value === 'string') return normalizeProcessDetail(value)
  if (Array.isArray(value) && value.every(item => typeof item === 'string')) {
    return normalizeProcessDetail(value.join(', '))
  }
  return ''
}

function questionDetail(value: unknown): string {
  if (!Array.isArray(value)) return ''
  for (const item of value) {
    if (item === null || typeof item !== 'object') continue
    const detail = detailValueText(Reflect.get(item, 'question'))
    if (detail !== '') return detail
  }
  return ''
}

/** 从工具参数对象按 Harness 优先级提取单行详情（questions 取首个非空 question）。 */
function detailFromArguments(value: unknown): string {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return ''
  const record = value as Record<string, unknown>
  for (const key of LIVE_DETAIL_KEYS) {
    if (!Object.hasOwn(record, key)) continue
    const detail = key === 'questions' ? questionDetail(record[key]) : detailValueText(record[key])
    if (detail !== '') return detail
  }
  return ''
}

/** 将主进程下发的 paramsSummary（裸详情值 / 历史 `key: value` 形态 / 原始 JSON 回退）
 * 归一为组头实时详情。空值回退工具名（对应 Harness 参数封存后的 name 兜底）。 */
export function toolDetailFromSummary(paramsSummary: string | undefined, toolName: string): string {
  const raw = paramsSummary?.trim() ?? ''
  if (!raw) return normalizeProcessDetail(toolName)
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      const extracted = detailFromArguments(JSON.parse(raw))
      if (extracted !== '') return extracted
    } catch {
      // 截断的原始 JSON 无法解析：按普通文本处理
    }
  }
  const prefix = /^([a-zA-Z_][\w]*):\s+([\s\S]*)$/.exec(raw)
  if (prefix && (LIVE_DETAIL_KEYS as readonly string[]).includes(prefix[1])) {
    return normalizeProcessDetail(prefix[2])
  }
  return normalizeProcessDetail(raw)
}

/** Harness 工具名 → 活动类别（精确名称表：不转大小写、不剥离命名空间、不按参数推断）。 */
export function processActivityOfTool(name: string): ProcessActivity {
  if (name === 'read') return 'read'
  if (name === 'read_image') return 'readImage'
  if (name === 'grep' || name === 'glob' || name.endsWith('_inspect')) return 'search'
  if (name === 'write') return 'write'
  if (name === 'edit' || name === 'apply_patch') return 'edit'
  if (['bash', 'pwsh', 'exec_command', 'write_stdin'].includes(name) || name.startsWith('terminal_')) return 'commands'
  if (name === 'run_code' || name === 'cua_run_code') return 'code'
  if (name === 'web_search') return 'webSearch'
  if (name === 'web_fetch') return 'webFetch'
  if (name === 'subagent' || name.startsWith('subagent_')) return 'subagents'
  if (['todo_write', 'create_goal', 'update_goal', 'get_goal'].includes(name)) return 'plan'
  if (name === 'ask_user_question' || name === 'request_user_input') return 'questions'
  return 'tools'
}

/** 无运行中工具时，实时详情取最近一个非空推理段落的最后一段（移除 **、合并空白、限 160 字素）。 */
function liveReasoningDetail(members: readonly ProcessMember[]): string {
  for (let i = members.length - 1; i >= 0; i--) {
    const member = members[i]
    if (member?.kind !== 'reasoning') continue
    const text = reasoningDisplayText(member.item.reasoning.content)
    const paragraphs = text.split(/\r?\n[\t ]*\r?\n/)
    for (let j = paragraphs.length - 1; j >= 0; j--) {
      const detail = normalizeProcessDetail((paragraphs[j] ?? '').replaceAll('**', ''))
      if (detail !== '') return detail
    }
  }
  return ''
}

/** 汇总一组过程成员：类别计数 + 实时活动（对齐 Harness processActivity）。 */
export function processActivity(members: readonly ProcessMember[]): ProcessActivitySummary {
  // 先收集按成员顺序出现的计数事件；子会话卡片仅在组内没有 subagent 工具调用时计入 subagents
  // （InkMind 的 sub 卡片与 subagent 工具调用是同一委派的两种投影，避免重复计数）。
  const toolEvents: ProcessActivity[] = []
  const subEvents: string[] = []
  const seenTools = new Set<string>()
  const seenSubs = new Set<string>()
  const counts = new Map<ProcessActivity, number>()
  let running: ProcessActivity | undefined
  let runningDetail = ''
  for (const member of members) {
    if (member.kind === 'tool') {
      const tool = member.item.tool
      if (seenTools.has(tool.id)) continue
      seenTools.add(tool.id)
      const kind = processActivityOfTool(tool.tool)
      toolEvents.push(kind)
      if (tool.loading) {
        // 成员按到达顺序排列：后遍历的仍运行调用覆盖前者（对应 Harness 最大 time 选择）。
        running = kind
        runningDetail = toolDetailFromSummary(tool.paramsSummary, tool.tool)
      }
    } else if (member.kind === 'sub') {
      const id = member.item.sub.subTaskId
      if (seenSubs.has(id)) continue
      seenSubs.add(id)
      subEvents.push(member.item.sub.subTaskId)
    }
  }
  for (const kind of toolEvents) counts.set(kind, (counts.get(kind) ?? 0) + 1)
  // 组内已记录 subagent 工具调用时以调用计数为准；否则由子会话卡片补位（同一委派只计一次）
  if (!counts.has('subagents') && subEvents.length > 0) counts.set('subagents', subEvents.length)
  if (running === undefined) runningDetail = liveReasoningDetail(members)
  return {
    counts: [...counts.entries()]
      .map(([kind, count]) => ({ kind, count }))
      .sort((a, b) => b.count - a.count),
    running,
    runningDetail,
  }
}

/** 已结束组标题：前三类文案按「并 / ， / 等」组合。 */
export function processTitle(summary: ProcessActivitySummary): string {
  const labels = summary.counts.slice(0, 3).map(({ kind }) => PROCESS_DONE_LABELS[kind])
  const first = labels[0]
  if (first === undefined) return PROCESS_DONE_ANALYZING_LABEL
  const second = labels[1]
  if (second === undefined) return first
  if (labels.length === 2) {
    const shared = first.startsWith('已') && second.startsWith('已')
    return `${first}并${shared ? second.slice(1) : second}`
  }
  const title = [first, ...labels.slice(1)].join('，')
  return summary.counts.length > 3 ? `${title}等` : title
}

/** 未结束组在没有运行中工具时的标题：零计数/仅上下文用分析文案，否则追加「正在思考下一步」。 */
export function thinkingTitle(summary: ProcessActivitySummary): string {
  const first = summary.counts[0]
  if (first === undefined) return PROCESS_ANALYZING_LABEL
  return `${processTitle(summary)}，正在思考下一步`
}

/** 过程组头标题：运行中展示实时活动/下一步分析；已结束展示类别摘要。
 *  桌面端 standard 策略 liveProcessDetail=true：有详情时以 ` · ` 追加。 */
export function processGroupTitle(summary: ProcessActivitySummary, closed: boolean, liveDetail = true): string {
  if (closed) return processTitle(summary)
  if (summary.running !== undefined) {
    const base = PROCESS_RUNNING_LABELS[summary.running]
    return liveDetail && summary.runningDetail ? `${base} · ${summary.runningDetail}` : base
  }
  const base = thinkingTitle(summary)
  return liveDetail && summary.runningDetail ? `${base} · ${summary.runningDetail}` : base
}

/** 组头图标类别：已结束取计数首位（无计数为 thinking），未结束取实时工具类别或 thinking。 */
export function processGroupActivity(summary: ProcessActivitySummary, closed: boolean): ProcessActivity | 'thinking' {
  if (!closed) return summary.running ?? 'thinking'
  return summary.counts[0]?.kind ?? 'thinking'
}

/** 把助手时间线切成「过程组 ↔ 独立回复」：思考/工具/子会话归组，非空白正文为回复并关闭前组。
 *  空白思考不生成成员；空白正文不拆组；尾组仅在整轮收尾（!streaming）时关闭。 */
export function buildAssistantFlow(items: readonly ChatTimelineItem[], streaming: boolean): AssistantFlowRow[] {
  const rows: AssistantFlowRow[] = []
  let pending: ProcessMember[] = []
  const flush = (closed: boolean): void => {
    const first = pending[0]
    if (first === undefined) return
    const summary = processActivity(pending)
    rows.push({
      kind: 'process',
      key: `process:${first.key}`,
      group: { key: `process:${first.key}`, closed, members: pending, summary },
    })
    pending = []
  }
  items.forEach((item, index) => {
    if (item.kind === 'reasoning') {
      if (item.reasoning.content.trim() === '') return
      pending.push({ kind: 'reasoning', key: `reasoning:${index}`, index, item })
    } else if (item.kind === 'tool') {
      pending.push({ kind: 'tool', key: `tool:${item.tool.id}`, index, item })
    } else if (item.kind === 'sub') {
      pending.push({ kind: 'sub', key: `sub:${item.sub.subTaskId}`, index, item })
    } else {
      if (item.text.trim() === '') return
      flush(true)
      rows.push({ kind: 'reply', key: `reply:${index}`, index, text: item.text })
    }
  })
  flush(!streaming)
  return rows
}

export interface AssistantTurnStats {
  messageCount: number
  toolCallCount: number
  subagentCount: number
}

/** 整轮控件计数（对齐 Harness TurnProcess 的 data 统计）：回复条数、普通工具调用、子代理委派。 */
export function assistantTurnStats(rows: readonly AssistantFlowRow[]): AssistantTurnStats {
  let messageCount = 0
  let toolCallCount = 0
  let subagentCount = 0
  for (const row of rows) {
    if (row.kind === 'reply') {
      messageCount += 1
      continue
    }
    for (const member of row.group.members) {
      if (member.kind === 'tool') {
        if (processActivityOfTool(member.item.tool.tool) === 'subagents') subagentCount += 1
        else toolCallCount += 1
      } else if (member.kind === 'sub') {
        subagentCount += 1
      }
    }
  }
  return { messageCount, toolCallCount, subagentCount }
}
