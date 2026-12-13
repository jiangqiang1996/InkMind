// 代理 ID 枚举（03 api.md §4.1 AgentId 真源）
import { C } from '../app-config.js'
import type { PendingDelivery, SupportedActionType } from './index.js'

export type AgentId =
  | 'general'
  | 'worldview'
  | 'character'
  | 'outline'
  | 'writer'
  | 'screenwriter'
  | 'research'
  | 'publish'
  | 'global'

/** 代理展示标签（取值真源 defaults/constants.json agents.labels；冻结快照直读） */
export function agentLabels(): Readonly<Record<AgentId, string>> {
  return C().agents.labels as Readonly<Record<AgentId, string>>
}

let idsCache: { src: unknown; ids: ReadonlySet<string> } | null = null

/** 合法代理 ID 集合（单一来源）：从 labels 键派生；快照替换（工作空间覆盖重载）时自动失效 */
export function agentIds(): ReadonlySet<string> {
  const labels = C().agents.labels
  if (!idsCache || idsCache.src !== labels) idsCache = { src: labels, ids: new Set<string>(Object.keys(labels)) }
  return idsCache.ids
}

/** 代理作用域（scope-matrix.json / CustomAgentRecord.scope 取值域）：
 *  list = 仅小说列表页全局助手；novel = 仅小说工作台；both = 两侧均可 */
export type AgentScope = 'list' | 'novel' | 'both'

/** 作用域合法性判定（归一化/裁决点共用单源） */
export function isAgentScope(value: unknown): value is AgentScope {
  return value === 'list' || value === 'novel' || value === 'both'
}

/**
 * 代理 persona 配置（官方 @deepseek-ai/dsh-persona 行的 config 结构，逐字段同义）：
 * prefix = 身份段模板（渲染在系统提示词开头）；suffix = 收尾补充段（渲染在首方指导之后）；
 * complete = 仅用 prefix 作为完整系统提示词（屏蔽其余一切段落）；
 * includeRuntimeContext = 是否注入动态运行时上下文快照。
 * 存储真源 = 工作空间 .inkmind/agent-presets.yml（官方组合条目形态，见 defaults/agent-presets.yml）。
 */
export interface AgentPersonaConfig {
  prefix: string
  suffix: string
  complete: boolean
  includeRuntimeContext: boolean
}

export interface AgentMeta {
  /** 代理 ID：内置为 AgentId 联合成员，自定义代理为 custom-agents.json 注册的字符串 ID */
  agentId: string
  label: string
  directory: string | null
  trigger: 'auto' | 'manual'
  /** 代理来源：builtin=系统预设（不可删除），custom=用户自定义 */
  kind: 'builtin' | 'custom'
}

// 代理错误码枚举（03 api.md §4.1 AgentErrorCode）
export type AgentErrorCode =
  | 'EAGENT_PERM'
  | 'EAGENT_MODEL'
  | 'EAGENT_AUTH'
  | 'EAGENT_TIMEOUT'
  | 'EAGENT_PATH'
  | 'EAGENT_SESSION'
  | 'EAGENT_CONFIG'
  | 'EAGENT_ABORT'
  | 'EAGENT_NO_KEY'
  | 'EAGENT_BUDGET'

export interface AgentError {
  code: AgentErrorCode
  message: string
  details?: {
    path?: string
    agentId?: string
    tool?: string
    /** EAGENT_PERM（read）：当前代理有效读范围，供模型越权被拒后自纠 */
    read?: string[]
  }
}

// IPC 请求/响应类型（03 api.md §4.2~4.11）
export interface AgentChatRequest {
  agentId: string
  text: string
  /** 窗口级会话标识；同一标识的消息属于同一轮连续对话。 */
  sessionId?: string
  /** 主进程签发的一次性选择票据；聊天请求不携带裸文件路径。 */
  selectionId?: string
  selectedText?: string
  actionType?: SupportedActionType
  sourcePath?: string
  selectionRange?: { startLine: number; endLine: number }
  /** 浮窗助手调用：主进程按 sourcePath 的目录映射解析并锁定代理，忽略客户端 agentId */
  floating?: boolean
  /** 本轮临时模型（'provider:model' 完整引用）：缺省走代理绑定/全局默认的生效逻辑；
   *  持久会话键不变，同一会话换模型继续对话时历史经 resume 延续 */
  modelId?: string
  /** 本轮临时思考变体（pi-ai 档位 id / 'off' / 'auto'）：优先级高于代理绑定，
   *  缺省走绑定级与目录默认档；不落盘（一次临时调整不改持久默认） */
  thinkingLevel?: string
  /** 跨代理上下文接力：本会话切换过代理身份时，首轮携带上轮对话的文字稿
   *  （工具调用细节已省略）。主进程据此重铸持久会话键并注入交接块，
   *  模型因此不失忆，用户也不必手动转述上一段结论 */
  handoff?: { fromAgentId: string; text: string }
  /** 运行中发送的投递方式：缺省 steer（插话，下一个步骤边界送达，不打断当前生成）；
   *  queue（排队）等当前轮收尾后逐条送达。空闲时两者等价，均为普通发送 */
  delivery?: PendingDelivery
}

/**
 * 一轮对话的受理回执（可判别联合）：**由主进程声明它实际做了什么**，渲染层按 kind 分派。
 *
 * 只读检查轮与普通对话共用 `agent:chat` 一个入口，路由判据是请求里的 `audit` 字段
 * （轮次模式），不再是「当前选中了哪个代理」。检查轮与写作轮可以是同一个代理的
 * 相邻两轮——检查结论回灌进同一会话，下一轮直接修复，不必切代理。
 */
export type AgentTurnResponse =
  | { kind: 'chat'; taskId: string; accepted: true; pending?: PendingDelivery }

export interface AgentSwitchRequest {
  agentId: string
  /** 触发切换的会话键（只清这条对话的待送达消息；缺省保留旧的全量清退语义） */
  sessionId?: string
}

export interface AgentSwitchResponse {
  agentId: string
  switched: boolean
  /** 唯一可恢复的拒绝原因：任务在途（校验类拒绝在校验阶段抛错，不经此路径返回） */
  reason?: 'task_running'
}

export interface AgentNewSessionRequest {
  agentId?: string
  /** 要轮换掉的会话键（只清这条对话的待送达消息；缺省保留旧的全量清退语义） */
  sessionId?: string
}

export interface AgentNewSessionResponse {
  agentId: string | null
  /** 是否接受本次轮换（任务在途时为 false，渲染层须保留原会话标识） */
  rotated: boolean
  reason?: 'task_running'
}

export interface AgentAbortRequest {
  taskId?: string
}

export interface AgentAbortResponse {
  aborted: boolean
  taskIds: string[]
}

// ── 待送达消息管理（运行中发送的插话/排队消息：提升为插话、改为排队、撤回）──

/** 待送达消息操作：promote=队列中的消息提升为插话（立即加入当前或新一轮）；demote=插话改为排队；
 *  cancel=撤回（未送达前从待送达区移除） */
export type AgentPendingAction = 'promote' | 'demote' | 'cancel'

export interface AgentPendingUpdateRequest {
  pendingId: string
  action: AgentPendingAction
}

/** 操作回执：失败经 reason 携带中文原因（渲染层就地提示并保持原状态，不抛异常） */
export interface AgentPendingUpdateResponse {
  ok: boolean
  reason?: string
}

// ── 消息操作（回退 / 编辑 / 重新生成 / 分支：官方 session fork 语义的宿主封装）──

/** 消息操作请求：targetId = 目标消息所属任务 id 或待送达台账 id。
 *  边界恒为「目标用户消息之前」（该消息一并移除；首条消息得到空前缀 boundary=-1 = 重置）。
 *  targetSessionId = 「在新对话中分支」的新会话键：种子留给新会话消费、源会话原样保留；
 *  省略 = 原会话就地截断。 */
export interface AgentForkRequest {
  targetId: string
  sessionId?: string
  /** 分支目标会话键（分支到新对话时传；= 新对话的 historyKey） */
  targetSessionId?: string
}

/** 回退回执：成功即渲染层截断本地对话（就地回退）或切到新会话（分支）；失败抛异常（中文原因）。
 *  boundary = 官方 fork 保留的日志闭区间上界（[0, boundary]，-1 = 空前缀）：
 *  渲染层据此判定截断后仍留在视图里的消息是否还有可回退内容（连续回退的本地裁决依据）。 */
export interface AgentForkResponse {
  success: true
  boundary: number
}

/** AGENT_PENDING_DELIVERED 推送载荷：一条待送达消息被模型消费。
 *  asTurn=true 表示它成为新一轮的宿主：渲染层物化 user 气泡与 assistant 占位气泡（taskId 绑定该轮输出）；
 *  asTurn=false（插话）表示它并入当前轮上下文，仅清除待插入徽标 */
export interface PendingDeliveredPayload {
  pendingId: string
  asTurn: boolean
  taskId?: string
  /** 消息文本：渲染层本地条目缺失（重载后迟到送达）时按此物化，保证消息不静默丢失 */
  text: string
  /** 归属会话键：渲染层按当前会话过滤，切走后的旧会话投递不落进新会话视图 */
  sessionId: string
}

/** 待送达取消归因（渲染层据此决定气泡去留）：
 *  user = 用户主动撤回（消息永不投递，气泡一并移除）；
 *  purged = 会话轮换/切换代理/历史销毁（转录本身要留，只清徽标/排队条目）；
 *  undeliverable = 无法续跑（窗口或工作空间不可用等，保留气泡供用户重发，只清徽标） */
export type PendingCancelCause = 'user' | 'purged' | 'undeliverable'

/** AGENT_PENDING_CANCELLED 推送载荷：主进程侧条目被移除（用户撤回/会话轮换/历史销毁/无可续跑上下文），
 *  渲染层按 cause 清除对应待送达状态与（user 归因时）气泡 */
export interface PendingCancelledPayload {
  pendingId: string
  cause: PendingCancelCause
  reason: string
  /** 归属会话键：渲染层按当前会话过滤，切走后的旧会话取消不落进新会话视图 */
  sessionId: string
}

/** 会话销毁请求（历史条目删除/清空/容量淘汰）：单键与批量二选一，批量免逐条 IPC 往返 */
export interface AgentClearSessionRequest {
  sessionId?: string
  sessionIds?: string[]
}

export interface AgentClearSessionResponse {
  /** 实际销毁的会话 ID 清单（任务在途时恒为空：拒绝路径零副作用） */
  discarded: string[]
}

export interface ResolveByPathRequest {
  path: string
}

export interface ResolveByPathResponse {
  agentId: string | null
  matchedPrefix: string | null
}

/**
 * 渲染层上报当前选中项（小说窗口的目录树选中项）。
 *
 * path 为工作空间相对路径；目录以尾斜杠结尾（树节点口径）。
 * null 表示用户明确未选中任何条目——与「尚未上报过」区分，两者对工具的语义不同。
 */
export interface CurrentFileSetRequest {
  path: string | null
}

/** 上报是否被接受（形状非法时 accepted=false 且不覆盖既有值） */
export interface CurrentFileSetResponse {
  accepted: boolean
}

export interface AgentListResponse {
  agents: AgentMeta[]
}

// 流式输出事件载荷（03 api.md §5.3）
export interface TextDeltaPayload {
  taskId: string
  delta: string
  cumulativeOffset: number
}

export interface ReasoningPayload {
  taskId: string
  delta: string
}

export interface DonePayload {
  taskId: string
  /** 主进程仅产出 stop（正常结束，截断另由 truncated 标记）与 aborted（用户中止）两种终态 */
  finishReason: 'stop' | 'aborted'
  /** 本轮有 turn 因模型输出长度上限（max-tokens）被截断：渲染层据此提示产出可能不完整 */
  truncated?: boolean
}

export interface ToolEventPayload {
  taskId: string
  /** 工具名：与 ToolEventSummary 同口径（read/write 为 dsh-tools 注册名，'edit' 无注册来源已移除） */
  tool: 'read' | 'write' | (string & {})
  phase: 'start' | 'end'
  callId?: string
  /** 参数/结果摘要（TOOL_SUMMARY_MAX_CHARS 截断）：原始 input/output 从不过 IPC，类型不携带 */
  paramsSummary?: string
  resultSummary?: string
  success?: boolean
}

/**
 * 最新一次模型请求的上下文压力与 token accounting。
 * pressure = inputTokens + cacheReadTokens + cacheWriteTokens；输出 token 不计入占用比例。
 * dsh（DeepSeek Harness 运行时）尚未收到 provider usage 时，载荷可只携带 contextWindow。
 */
export interface ContextUsagePayload {
  taskId: string
  /** 供应商内部 id（provider-<timestamp> 形态） */
  provider?: string
  /** 供应商展示名（models.json name）；缺失时渲染层回退 provider */
  providerName?: string
  model?: string
  contextWindow?: number
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
}

/** 上下文压缩事件（agent:compaction 通道）：官方 dsh-compaction 的 compaction/summary 投影。
 *  sessionId 用于按会话归属过滤（压缩发生在轮次 pre-step，可能早于本轮任务被渲染层登记，
 *  故归属判据取会话键而不是 taskId）；taskId 仅供诊断。 */
export interface CompactionPayload {
  sessionId: string
  taskId: string
  compactionId: string
  /** 被折叠的表层节点数（官方 shadowedSeqs.length） */
  shadowedCount: number
  /** 被折叠内容的估算 token 数（官方 shadowedTokenCount） */
  shadowedTokens: number
  /** 写摘要的供应商与模型（官方事件字段；空对 = 跟随会话路由时即当前模型） */
  provider: string
  model: string
}

/** 代理生效模型（agent:effective-model 通道）：会话前用量条预览与档位选择器回显的数据源。
 *  model 为模型 id（与任务期 context_usage 的 model 同口径），供应商展示名经 providerName 携带 */
export interface EffectiveModelInfo {
  providerId: string
  providerName: string
  modelId: string
  contextWindow?: number
  /** 该代理最终生效的思考档位（请求装配同一条真值表 resolveThinkingLevel 解出，
   *  含绑定级偏好与目录默认档）：档位选择器据此回显「这个代理实际会发哪一档」。
   *  缺省 = 不注入（模型未声明档位能力 / 偏好为 off 但无关闭档），界面回显「默认」 */
  thinkingLevel?: string
}

/** 生效模型查询响应：代理未绑定且无全局默认模型时 model 为 null */
export interface EffectiveModelResponse {
  model: EffectiveModelInfo | null
}

export interface AgentErrorPayload {
  taskId: string
  error: AgentError
}

// DeepSeek Harness 官方 subagent 编排事件
export interface SubSessionEventPayload {
  /** 父任务 ID（对应一条聊天消息） */
  taskId: string
  subTaskId: string
  agentId: string
  /** start 相携带的宿主消息文案（确认卡委派等合成流建宿主用；对话内委派缺省） */
  label?: string
  /** 嵌套委派深度（根会话直接子代理为 1；A→B→C 时 C 为 2） */
  depth?: number
  /** 直接父级的 subTaskId（渲染层嵌套卡片缩进用；顶层会话直接子代理缺省） */
  parentSubTaskId?: string
  phase: 'start' | 'reasoning' | 'delta' | 'tool' | 'done' | 'error'
  delta?: string
  tool?: string
  toolPhase?: 'start' | 'end'
  /** tool 相位的调用 ID（start/end 配对键） */
  callId?: string
  /** tool start 相位的参数摘要（派生子代理工具行 IN） */
  paramsSummary?: string
  /** tool end 相位的结果摘要（派生子代理工具行 OUT） */
  resultSummary?: string
  /** tool end 相位的执行结果 */
  success?: boolean
  /** done 时的最终输出摘要 */
  summary?: string
  error?: string
}

// ── 官方问答工具宿主桥（dsh-user-questions seam + dsh-tool-ask-user，AGENT_QUESTION_* 三频道）──

/** 单个可选项（官方 AskUserQuestionOption 同构：label 为作答回传值，description 供 UI 补充说明） */
interface AskUserQuestionOption {
  label: string
  description?: string
}

/** 单个问题（官方 AskUserQuestionItem 同构；intent 字段宿主不消费，不透传） */
interface AskUserQuestionItem {
  id: string
  question: string
  detail?: string
  header?: string
  options?: AskUserQuestionOption[]
  multiSelect?: boolean
}

/** AGENT_QUESTION_ASKED 推送载荷：主进程 answerer 桥把工具提问路由到归属窗口渲染问答卡 */
export interface QuestionAskedPayload {
  /** 桥生成的请求 ID（作答/终态收口按此配对；非模型侧 callId） */
  requestId: string
  /** 发起提问的任务 ID（渲染层把问答卡挂到对应助手回合，任务终态即失效） */
  taskId: string
  agentId: string
  questions: AskUserQuestionItem[]
  /**
   * 对话宿主面（渲染层归属断言用）：主进程按此投递到列表窗或小说窗口。
   * 跨书委派会话的文件域是目标小说而对话面是列表窗，两者不同。
   * 渲染层收到与本窗 hostSurface 不符的推送即丢弃并留痕——防同类错路由静默重现
   */
  hostSurface: 'list' | 'novel'
  /** 提问所属会话的小说 id（跨书委派时与宿主窗口所属小说不同；归属断言与诊断用） */
  ownerNovelId: string
}

/** 单题作答（官方 AskUserQuestionAnswerItem 同构：selected 为选项 label，custom 为自由输入） */
export interface QuestionAnswerItem {
  id: string
  selected: string[]
  custom?: string
}

/** AGENT_QUESTION_ANSWER 调用载荷 */
export interface QuestionAnswerRequest {
  requestId: string
  answers: QuestionAnswerItem[]
}

/** AGENT_QUESTION_SETTLED 推送载荷：问答终态收口（answered=已作答回填，cancelled=任务中止/窗口关闭） */
export interface QuestionSettledPayload {
  requestId: string
  reason: 'answered' | 'cancelled'
}

// ── 会话命令面与 goal 投影（AGENT_COMMAND_RUN / AGENT_GOAL_CHANGED / AGENT_SESSION_PRUNED）──

/** 会话命令面命令 id 集合（官方 dsh-commands 注册的斜杠命令）：main 入口白名单与渲染层
 *  内置命令补全同源消费，新增命令只改这一处。 */
export const SESSION_COMMANDS = ['compact', 'goal'] as const
export type SessionCommand = (typeof SESSION_COMMANDS)[number]

/** 会话命令请求（渲染层 ChatInput 斜杠命令 / GoalStatusBar 解除按钮共用入口）：
 *  command 限官方命令面白名单（compact=压缩上下文、goal=长期目标控制）；
 *  novelId 不入契约——主进程按 sender 窗口归属裁决（requireNovelId），防跨窗越权操作他会话 */
export interface AgentRunCommandRequest {
  sessionId: string
  command: SessionCommand
  input?: string
}

/** 会话命令响应：失败经 error 携带中文消息（渲染层 toast 展示），不抛异常 */
export interface AgentRunCommandResponse {
  success: boolean
  output?: string
  error?: string
}

/** 长期目标投影（dsh-goal wire view 子集，主进程归一后推送；渲染层状态条消费）。
 *  与 dsh-runtime GoalProjectionView 同构（shared 不得反向导入 main，形状在此独立声明） */
export interface AgentGoalStatePayload {
  id: string
  objective: string
  /** 持久生命周期相位（active/paused/blocked/complete，主进程透传字符串） */
  phase: string
  /** 进程内续行许可（armed=自动续行开启 / disarmed=已解除）：paused 与 resumed/fork 后
   *  官方恒置 disarmed，状态条据此把「继续」按钮显为可用 */
  activation?: string
  roundsStarted: number
  maxGoalRounds: number
  blocker?: string
}

/** goal 投影变更推送：goal=null 表示目标结束/不可见（渲染层删除该会话的状态条目） */
export interface AgentGoalChangedPayload {
  novelId: string
  sessionId: string
  goal: AgentGoalStatePayload | null
}

/** 持久会话修剪推送（clearSession 销毁历史条目时清理留痕）：
 *  reason 只取实际产出值 'history-discard'（渲染层用固定中文文案呈现，不拼内部英文串） */
export interface AgentSessionPrunedPayload {
  novelId: string
  sessionId: string
  reason: 'history-discard'
}
