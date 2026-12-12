// 流式消息归约：右侧对话面板与悬浮写作助手共用的纯逻辑。
// 两个会话容器的事件归约（推理/工具/子会话/上下文用量）此前各自复制一份并已出现漂移，
// 统一收敛到此；组件侧仅保留各自的「消息查找 + 状态迁移」编排。
// 本模块不依赖 Vue/Pinia，便于单测。
import type { ChatMessage, ChatTimelineItem, CompactionCard as CompactionCardData, ReasoningCard, SubSessionCard, ToolEventSummary } from '@shared/types'
import type {
  ContextUsagePayload,
  ReasoningPayload,
  SubSessionEventPayload,
  ToolEventPayload,
} from '@shared/types/agent'
import { agentLabels } from '@shared/types/agent'
import { C, compiledRegex } from '@shared/app-config'
import type { SkillManifest } from '@shared/types/skills'

/** 确保时间线存在；渲染与归约共用的唯一顺序真源 */
function ensureTimeline(msg: ChatMessage): ChatTimelineItem[] {
  return msg.timeline ?? (msg.timeline = [])
}

/** 思考阶段结束定格：正文/工具/子会话事件到达，或新思考卡开启时，把时间线中所有推理卡的
 *  loading 置 false（徽标定格「已完成」、回合状态行脱离「深度思考中」）。
 *  消除「推理卡与回合状态行永久停留思考中」缺陷——此前 loading 仅由消息终态的 clearMessageLoading 清除，
 *  整个正文流式期间思考卡持续扫光、turnStatusText 因 reasoningActive 优先恒显「深度思考中」。
 *  同一张卡若仍在接收思考增量，会在后续 reasoning delta 的合并分支重新置 loading=true。 */
function settleReasoningInTimeline(timeline: ChatTimelineItem[]): void {
  for (const item of timeline) {
    if (item.kind === 'reasoning') item.reasoning.loading = false
  }
}

/** 派生镜像字段同步：状态行/watch 签名/流水线历史映射等扁平消费点与 timeline 共享对象引用 */
function syncMirrorViews(msg: ChatMessage): void {
  const timeline = msg.timeline ?? []
  const reasoningItems = timeline.filter(item => item.kind === 'reasoning')
  msg.reasoning = reasoningItems.length
    ? (reasoningItems[reasoningItems.length - 1] as { reasoning: ReasoningCard }).reasoning
    : undefined
  msg.toolEvents = timeline.filter(item => item.kind === 'tool').map(item => (item as { tool: ToolEventSummary }).tool)
  msg.subSessions = timeline.filter(item => item.kind === 'sub').map(item => (item as { sub: SubSessionCard }).sub)
}

/** 深度思考增量：主进程恒发 source:'raw' 的思考增量流（dsh-runtime 透传），首帧新开卡、后续帧追加。
 *  时间线语义：与上一条推理卡紧邻时并入同一折叠卡，否则新开一张卡——
 *  思考/正文/工具/子会话严格按执行顺序交错。
 *  （summary→raw 升级与 replace 整段替换分支已删：主进程无生产者，属渲染层孤儿死代码） */
export function applyReasoningToMessage(msg: ChatMessage, payload: ReasoningPayload): void {
  const timeline = ensureTimeline(msg)
  const last = timeline[timeline.length - 1]
  if (last?.kind === 'reasoning') {
    const card = last.reasoning
    card.content += payload.delta
    card.loading = true
    // 并入已有卡片仅原地变异内容：镜像字段只需引用赋值，
    // 避免高频 delta 下 syncMirrorViews 对整条 timeline 反复 filter/重建数组
    msg.reasoning = card
    return
  }
  // 新开思考卡：先定格时间线中既有思考卡，避免多张卡同时「思考中」
  settleReasoningInTimeline(timeline)
  const card: ReasoningCard = { content: payload.delta, loading: true }
  timeline.push({ kind: 'reasoning', reasoning: card })
  syncMirrorViews(msg)
}

/** 正文增量：与上一条文本段合并，否则新开段（被工具/思考打断即分段） */
export function appendTextToMessage(msg: ChatMessage, delta: string): void {
  const timeline = ensureTimeline(msg)
  // 正文增量到达即思考阶段结束：定格既有思考卡（回合状态行随之切到「正在对话」）
  settleReasoningInTimeline(timeline)
  const last = timeline[timeline.length - 1]
  if (last?.kind === 'text') last.text += delta
  else timeline.push({ kind: 'text', text: delta })
  msg.content += delta
}

/** 工具行归并（主消息与子会话两路径的统一实现，消除约 20 行结构性重复）：
 *  callId 优先配对；仅 end 相位回退到同工具名最近 running 行（无 callId 的连续 start
 *  若也回退，会把第二次调用并进上一条 running 行导致时间线丢失一次工具记录）；
 *  无配对则新建行（id 兜底 = `<任务/子任务前缀>-<工具名>-<既有工具行数>`）。
 *  phase 由调用方解析后传入：主消息路径 = payload.phase（恒在场）；
 *  子会话路径 = payload.toolPhase ?? 'end'（外层 phase 是事件相位 'tool'，不可混用） */
function mergeToolEntry(timeline: ChatTimelineItem[], payload: {
  callId?: string
  tool?: string
  paramsSummary?: string
  resultSummary?: string
  success?: boolean
}, phase: 'start' | 'end', idPrefix: string): void {
  const toolName = payload.tool ?? 'tool'
  const toolItems = timeline.filter(item => item.kind === 'tool') as Array<{ kind: 'tool'; tool: ToolEventSummary }>
  let entry = payload.callId ? toolItems.find(item => item.tool.id === payload.callId) : undefined
  if (!entry && phase === 'end') entry = [...toolItems].reverse().find(item => item.tool.tool === toolName && item.tool.loading)
  if (!entry) {
    const summary: ToolEventSummary = {
      id: payload.callId || `${idPrefix}-${toolName}-${toolItems.length}`,
      tool: toolName,
      phase,
      loading: phase === 'start',
    }
    timeline.push({ kind: 'tool', tool: summary })
    entry = timeline[timeline.length - 1] as { kind: 'tool'; tool: ToolEventSummary }
  }
  Object.assign(entry.tool, {
    phase,
    loading: phase === 'start',
    ...(payload.paramsSummary !== undefined ? { paramsSummary: payload.paramsSummary } : {}),
    ...(payload.resultSummary !== undefined ? { resultSummary: payload.resultSummary } : {}),
    ...(payload.success !== undefined ? { success: payload.success } : {}),
  })
}

/** 工具调用事件：callId 优先配对；无 callId 时回退到同工具名的最近 running 行 */
export function applyToolEventToMessage(msg: ChatMessage, payload: ToolEventPayload): void {
  const timeline = ensureTimeline(msg)
  // 工具事件到达即思考阶段结束：定格既有思考卡（回合状态行随之切到「正在调用工具」）
  settleReasoningInTimeline(timeline)
  mergeToolEntry(timeline, payload, payload.phase, payload.taskId)
  syncMirrorViews(msg)
}

/** 子会话内部：思考/正文/工具同样按执行顺序入子时间线 */
function applySubInternalEvent(sub: SubSessionCard, payload: SubSessionEventPayload): void {
  const timeline = sub.timeline ?? (sub.timeline = [])
  const last = timeline[timeline.length - 1]
  // 子会话内部：非思考相位（正文/工具）到达即定格子时间线既有思考卡，与主消息口径一致
  if (payload.phase !== 'reasoning') settleReasoningInTimeline(timeline)
  if (payload.phase === 'reasoning') {
    if (last?.kind === 'reasoning') {
      last.reasoning.content += payload.delta ?? ''
      last.reasoning.loading = true
    } else {
      timeline.push({ kind: 'reasoning', reasoning: { content: payload.delta ?? '', loading: true } })
    }
    sub.reasoning = (timeline[timeline.length - 1] as { reasoning: ReasoningCard }).reasoning
  } else if (payload.phase === 'delta') {
    if (last?.kind === 'text') last.text += payload.delta ?? ''
    else timeline.push({ kind: 'text', text: payload.delta ?? '' })
    sub.text += payload.delta ?? ''
    /* v8 ignore start */
    // 不变量：applySubInternalEvent 仅经 applySubSessionEventToMessage 的 reasoning/delta/tool
    // 三 case 调入（'done'/'error' 在外层 switch 处理），第四相位在本函数内不可达；
    // SubSessionEventPayload 类型层保留全部相位，故本 else-if 臂不可删除
  } else if (payload.phase === 'tool') {
    /* v8 ignore stop */
    mergeToolEntry(timeline, payload, payload.toolPhase ?? 'end', payload.subTaskId)
    sub.toolEvents = timeline.filter(item => item.kind === 'tool').map(item => (item as { tool: ToolEventSummary }).tool)
  }
}

/** 子会话编排事件 → 折叠进消息时间线的子会话卡片（位置 = subagent 调用发生处）。
 *  镜像字段（msg.subSessions）仅在新建卡片时重建一次：卡片对象与时间线共享引用，
 *  后续 reasoning/delta/done/error 全部原地变异，高频 delta 不再反复
 *  filter/map 重建整条 timeline 的派生数组（与 applyReasoningToMessage 合并分支同口径）。
 *  tool 相位除外：新增/更新工具行需 filter/map 重建 sub.toolEvents 镜像（工具事件低频，重建成本可忽略）。 */
export function applySubSessionEventToMessage(msg: ChatMessage, payload: SubSessionEventPayload): void {
  const timeline = ensureTimeline(msg)
  // 子会话编排事件到达即主消息思考阶段结束：定格主时间线既有思考卡
  settleReasoningInTimeline(timeline)
  const entry = timeline.find(item => item.kind === 'sub' && item.sub.subTaskId === payload.subTaskId) as
    | { kind: 'sub'; sub: SubSessionCard }
    | undefined
  let sub: SubSessionCard
  if (entry) {
    sub = entry.sub
  } else {
    // depth 归一：类型注释承诺「缺省按 1」（主进程两生产者口径不一，一处恒 ≥1、一处可缺省），
    // 直接透传 undefined 会让缩进计算 NaN 化——建卡时 ?? 1 兜底
    // Object.hasOwn 防原型键（'constructor' 等方括号查表返回函数对象，?? 兜底失效会渲染函数源码；
    // 与主进程 agent.ts optionalActionType 同口径）
    const labels = agentLabels() as Readonly<Record<string, string | undefined>>
    sub = { subTaskId: payload.subTaskId, taskId: payload.subTaskId, agentId: payload.agentId, agentLabel: Object.hasOwn(labels, payload.agentId) ? labels[payload.agentId] ?? payload.agentId : payload.agentId, depth: payload.depth ?? 1, status: 'running', text: '', toolEvents: [] }
    timeline.push({ kind: 'sub', sub })
    syncMirrorViews(msg)
  }
  switch (payload.phase) {
    case 'reasoning':
    case 'delta':
    case 'tool':
      applySubInternalEvent(sub, payload)
      break
    case 'done':
      sub.status = 'done'
      if (!sub.text && payload.summary) {
        sub.text = payload.summary
        sub.timeline ?? (sub.timeline = [])
        sub.timeline.push({ kind: 'text', text: payload.summary })
      }
      clearSubLoading(sub)
      break
    case 'error':
      sub.status = 'error'
      clearSubLoading(sub)
      sub.error = payload.error ?? '子会话执行失败'
      break
  }
}

/** 清除子会话卡片内部的流式加载态（推理/工具行，含子时间线）。
 *  双路清除（镜像 + 子时间线）为防御性冗余（注释固化）：二者通常共享同一批对象引用、清一路即生效；
 *  但 tool 相位 filter/map 重建后 sub.toolEvents 为新数组，极端时序下引用可能分叉，双路清除防漏清导致 loading 扫光残留 */
function clearSubLoading(sub: SubSessionCard): void {
  if (sub.reasoning) sub.reasoning.loading = false
  sub.toolEvents?.forEach(tool => { tool.loading = false })
  sub.timeline?.forEach(item => {
    if (item.kind === 'reasoning') item.reasoning.loading = false
    else if (item.kind === 'tool') item.tool.loading = false
  })
}

function finalizeSub(sub: SubSessionCard): void {
  if (sub.status === 'running') {
    // 主任务结束（完成/中止/失败）时仍为 running 的子会话不会再来 done 事件：
    // 收尾为 error，避免子会话卡片永久停在「执行中」
    sub.status = 'error'
    sub.error = sub.error ?? '子会话随任务结束'
  }
  clearSubLoading(sub)
}

/** 清除消息上的流式加载态（推理/工具行/子会话，含时间线内部） */
function clearMessageLoading(msg: ChatMessage): void {
  for (const item of msg.timeline ?? []) {
    if (item.kind === 'reasoning') item.reasoning.loading = false
    else if (item.kind === 'tool') item.tool.loading = false
    else if (item.kind === 'sub') finalizeSub(item.sub)
  }
  if (msg.reasoning) msg.reasoning.loading = false
  msg.toolEvents?.forEach(tool => { tool.loading = false })
  msg.subSessions?.forEach(finalizeSub)
}

/** 终止消息流式：aborted 置中性中止标记（空内容也不报失败，保留已产出部分）；
 *  stop 且无正文/工具/文件改动/子会话 → 标记失败并提供重试入口（整轮委托子会话时不误报） */
export function finishMessageStream(msg: ChatMessage, finishReason: 'stop' | 'aborted'): void {
  if (finishReason === 'aborted') msg.aborted = true
  if (!msg.content && !msg.toolEvents?.length && !msg.fileChanges?.length && !msg.subSessions?.length && finishReason === 'stop') {
    msg.streamState = 'error'
    msg.failureReason = '未收到 AI 回复内容'
  } else {
    msg.streamState = 'done'
  }
  clearMessageLoading(msg)
}

/** 标记消息流式失败 */
export function failMessageStream(msg: ChatMessage, reason: string): void {
  msg.streamState = 'error'
  msg.failureReason = reason
  clearMessageLoading(msg)
}

/** 消息是否带有任何可见产出（正文/工具/文件变更/子会话）：与 finishMessageStream 的
 *  空产出判定同口径（思考卡不算——只思考不产出等价于无输出） */
function hasVisibleOutput(msg: ChatMessage): boolean {
  return Boolean(msg.content || msg.toolEvents?.length || msg.fileChanges?.length || msg.subSessions?.length)
}

/**
 * steer 插话送达时的消息流穿插（运行中发送的核心渲染契约）：
 * 用户提示词的生效点把宿主轮的在制消息切成两段——该刻之前的执行记录定格为完成段，
 * 用户气泡落到段间，此后的模型反应（思考/工具/正文）落入新开的续段。
 * 由此「用户提示词 ↔ 模型据此的执行记录」按生效顺序穿插渲染，而不是插话气泡被甩到对话尾部
 * （送达前它暂挂「待插入」徽标停队在尾，模型认领的瞬间即归位）。
 *
 * 宿主轮尚无可见产出时不建空段：用户气泡直接置于在制消息之前（整轮输出本就得排在它后面）。
 * 宿主轮已收口（IPC 往返期间结束）时无从分段：气泡留在原处，退化为送达前形态。
 *
 * 返回是否发生了分段（调用方据此决定转录落盘/脏标记）。
 */
export function interleaveSteerMessage(messages: ChatMessage[], steerMessageId: string, hostTaskId: string): boolean {
  const from = messages.findIndex(item => item.id === steerMessageId)
  if (from < 0) return false
  const steer = messages[from]
  // 宿主轮在制消息：同 taskId 可能出现多条（此前插话已定格的分段在更前），取最后一条
  let host: ChatMessage | undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i]
    if (item.role === 'assistant' && item.taskId === hostTaskId && item.streamState === 'streaming') {
      host = item
      break
    }
  }
  // 无从分段（宿主轮已收口）：气泡原位不动，徽标已由调用方清除，视觉上仍是送达前形态
  if (!host) return false
  messages.splice(from, 1)
  const hostAt = messages.indexOf(host)
  if (!hasVisibleOutput(host)) {
    // 尚无可见产出：不建空段，用户气泡直接插到在制消息之前
    messages.splice(hostAt, 0, steer)
    return false
  }
  // 定格该刻之前的执行记录（含思考/工具/子会话加载态），此后的反应全部落入续段
  host.streamState = 'done'
  clearMessageLoading(host)
  // 续段重试上下文取插话自身的（缺省回落宿主轮）：重试/重新生成针对的是模型对这条
  // 提示词的反应，而非宿主轮开头的原始提问
  const tail: ChatMessage = {
    id: crypto.randomUUID(),
    role: 'assistant',
    content: '',
    timestamp: new Date().toISOString(),
    taskId: hostTaskId,
    streamState: 'streaming',
    retryContext: steer.retryContext ?? host.retryContext,
  }
  messages.splice(hostAt + 1, 0, steer, tail)
  return true
}

/**
 * 上下文压缩检查点入列（两个会话容器共用）：
 * 压缩发生在轮次 pre-step（模型请求之前），因此卡片必须排在**当前在制助手消息之前**。
 * 直接 push 到末尾会让卡片成为最后一条：此后到达的正文全部写在卡片上方，自动滚动钉在卡片，
 * 用户看到「压缩完就没回复了」；插入在制消息之前后，压缩后的输出天然落在卡片下方。
 * 无在制消息（两轮之间触发）时按时间顺序追加。
 */
export function insertCompactionMessage(messages: ChatMessage[], card: CompactionCardData): void {
  const message: ChatMessage = {
    id: crypto.randomUUID(),
    role: 'assistant',
    content: '',
    timestamp: new Date().toISOString(),
    streamState: 'done',
    compaction: card,
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i]
    if (item.role === 'assistant' && item.streamState === 'streaming') {
      messages.splice(i, 0, message)
      return
    }
  }
  messages.push(message)
}

/**
 * 空续段清理（steer 分段的收尾配套）：模型对插话只字未回（无正文/工具/文件/子会话产出）
 * 即收尾时，续段无任何可见产出。失败/中止语义归任务整体而非分段——删除空续段，
 * 避免「未收到 AI 回复内容」误报在一轮已有可见产出的对话尾部。
 * 无分段的单消息路径不受影响（同 taskId 仅一条）：任务级空产出失败提示照旧。
 */
export function dropEmptySegment(messages: ChatMessage[], taskId: string): void {
  let lastIndex = -1
  let segments = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i]
    if (item.role !== 'assistant' || item.taskId !== taskId) continue
    if (lastIndex < 0) lastIndex = i
    segments += 1
  }
  if (lastIndex < 0 || segments < 2) return
  if (hasVisibleOutput(messages[lastIndex])) return
  messages.splice(lastIndex, 1)
}

/** 失败消息分类（右侧对话面板与悬浮写作助手共用的单一来源）：
 *  按错误特征给出中文分类前缀，用户可一眼区分超时/配置问题/其他失败，原始错误细节保留在冒号后。
 *  分类正则源真源 defaults/constants.json validation.failureTimeoutPattern/failureConfigPattern（经 compiledRegex 惰性编译），
 *  前缀文案真源 uiMessages.failure*Prefix */
export function failureMessage(message: string): string {
  if (compiledRegex(C().validation.failureTimeoutPattern).test(message)) return `${C().uiMessages.failureTimeoutPrefix}：${message}`
  if (compiledRegex(C().validation.failureConfigPattern).test(message)) return `${C().uiMessages.failureConfigPrefix}：${message}`
  return `${C().uiMessages.failureGenericPrefix}：${message}`
}

/** 上下文用量：同一任务的多段事件合并；不同任务直接覆盖 */
export function mergeContextUsage(current: ContextUsagePayload | null, payload: ContextUsagePayload): ContextUsagePayload {
  if (!current || current.taskId !== payload.taskId) return { ...payload }
  return {
    ...current,
    taskId: payload.taskId,
    ...(payload.provider !== undefined ? { provider: payload.provider } : {}),
    ...(payload.providerName !== undefined ? { providerName: payload.providerName } : {}),
    ...(payload.model !== undefined ? { model: payload.model } : {}),
    ...(payload.contextWindow !== undefined ? { contextWindow: payload.contextWindow } : {}),
    ...(payload.inputTokens !== undefined ? { inputTokens: payload.inputTokens } : {}),
    ...(payload.outputTokens !== undefined ? { outputTokens: payload.outputTokens } : {}),
    ...(payload.cacheReadTokens !== undefined ? { cacheReadTokens: payload.cacheReadTokens } : {}),
    ...(payload.cacheWriteTokens !== undefined ? { cacheWriteTokens: payload.cacheWriteTokens } : {}),
    ...(payload.reasoningTokens !== undefined ? { reasoningTokens: payload.reasoningTokens } : {}),
  }
}

// 斜杠技能正则：取值真源 defaults/constants.json validation.slashSkillPattern（惰性编译，禁止模块顶层 new RegExp）

/**
 * 斜杠技能解析：`/技能名 [参数]` → 保留 `/技能名` 手势的规范文本。
 *
 * 技能调用由官方 dsh-tool-skill 注入，本函数只做两件渲染层的事：
 *   ① 归一：命中判定为大小写不敏感的精确匹配（与 ChatInput.vue 菜单过滤同口径）；
 *      按展示名命中时改写为 manifest 的精确 id——官方手势文法只收 kebab-case ASCII 名
 *      （dsh-tool-skill 的 SKILL_GESTURE），展示名多为中文，原样发出去不会触发注入。
 *   ② 提示：形如 `/xxx` 但未命中任何可用技能时置 unmatched，调用方须给出可见提示，
 *      静默按普通文本发送会让「输入 / 可调用技能」的入口承诺落空（打错技能名无反馈）。
 *
 * `/技能名` 手势必须原样进入用户消息：官方监听器只扫描已认领用户消息里的空白包围
 * `/name` token，据此把该技能正文以 `<skill_content>` 形态注入当轮（与 `skill` 工具结果
 * 同一渲染）。产品侧剥掉手势等于亲手关掉官方注入通道，模型只收到裸参数，
 * 于是「敲了技能却像没敲」。
 */
export function parseSlashSkill(text: string, skills: SkillManifest[]): { text: string; unmatched?: boolean } {
  const match = text.match(compiledRegex(C().validation.slashSkillPattern))
  if (!match) return { text }
  const token = match[1].toLowerCase()
  // id 精确匹配优先；补 name 大小写不敏感精确匹配兜底——ChatInput 菜单按 id/name 子串过滤，
  // 仅按 id 匹配时「按 name 选中技能」的路径会被误判 unmatched。
  // 两路都查：SkillManifest.id 才是官方手势文法（kebab-case）要发的形态，name 是中文展示名。
  const skill = skills.find(item => item.id.toLowerCase() === token)
    ?? skills.find(item => item.name.toLowerCase() === token)
  if (!skill) return { text, unmatched: true }
  // 手势段保留用户原始形态（前后空白一并保留，手势的空白包围由它自己满足）；
  // 仅在 token 非精确 id 时改写命令词，参数段逐字不动
  const gesture = match[0].slice(0, match[0].length - (match[2] ?? '').length)
  return { text: `${gesture.replace(match[1], () => skill.id)}${match[2] ?? ''}` }
}

/**
 * 早到事件缓冲：消息对象尚未推入列表前到达的增量先入队，消息创建后统一冲刷。
 * 两个会话容器共用同一套缓冲语义，避免各自维护。
 */
type BufferedStreamEvent =
  | { type: 'delta'; payload: string }
  | { type: 'reasoning'; payload: ReasoningPayload }
  | { type: 'tool'; payload: ToolEventPayload }
  | { type: 'subSession'; payload: SubSessionEventPayload }

export interface StreamEventBuffers {
  pushDelta(taskId: string, delta: string): void
  pushReasoning(payload: ReasoningPayload): void
  pushTool(payload: ToolEventPayload): void
  pushSubSession(payload: SubSessionEventPayload): void
  /** 冲刷指定任务的全部缓冲事件；严格按入队顺序回放，保持跨类型事件的到达时序 */
  flush(
    taskId: string,
    apply: {
      delta: (delta: string) => void
      reasoning: (payload: ReasoningPayload) => void
      tool: (payload: ToolEventPayload) => void
      subSession: (payload: SubSessionEventPayload) => void
    },
  ): void
  /** 丢弃指定任务的全部缓冲事件（不回放）：孤儿任务（无归属消息且永不会创建）终态时释放缓冲 */
  discard(taskId: string): void
  clear(): void
}

export function createStreamEventBuffers(): StreamEventBuffers {
  // 单一有序队列：delta/reasoning/tool/subSession 按到达顺序交错回放（时间线语义）；
  // 就地追加，避免高频 delta 下扩展运算符整段复制造成的 O(n²) 分配
  const queues = new Map<string, BufferedStreamEvent[]>()
  function push(taskId: string, event: BufferedStreamEvent): void {
    let queue = queues.get(taskId)
    if (!queue) {
      queue = []
      queues.set(taskId, queue)
    }
    queue.push(event)
  }
  return {
    pushDelta(taskId, delta) {
      push(taskId, { type: 'delta', payload: delta })
    },
    pushReasoning(payload) {
      push(payload.taskId, { type: 'reasoning', payload })
    },
    pushTool(payload) {
      push(payload.taskId, { type: 'tool', payload })
    },
    pushSubSession(payload) {
      push(payload.taskId, { type: 'subSession', payload })
    },
    flush(taskId, apply) {
      const queue = queues.get(taskId)
      queues.delete(taskId)
      if (!queue) return
      for (const event of queue) {
        if (event.type === 'delta') apply.delta(event.payload)
        else if (event.type === 'reasoning') apply.reasoning(event.payload)
        else if (event.type === 'tool') apply.tool(event.payload)
        else apply.subSession(event.payload)
      }
    },
    discard(taskId) {
      queues.delete(taskId)
    },
    clear() {
      queues.clear()
    },
  }
}
