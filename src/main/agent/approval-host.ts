// 权限模式四档（官方 ui-permission-presets 同款）：沙箱轴 + 审批轴。
// 沙箱轴由 InkMindFileSystem 在写入口执法（sandbox-enforcement.ts），本模块只管审批轴：
// - read-only           写入被沙箱挡死，审批面基本不会触发（正文工具等仍按常规闸门）；
// - workspace-write     会话工作区内的写由沙箱放行，其余副作用照常询问；
// - danger-full-access  全部放行，不推审批卡；
// - auto                每次需审批的原生工具调用前由同一模型审查（auto-review.ts），
//                       审查拒绝的调用再交用户批准；需审批面 = MCP / 工作流 / approval.manualToolNames
//                       与官方「每次原生调用」的差异见 needsApproval：只读/无副作用工具不审查。
// 无人值守会话（CLI/工作流/纯模型）带 approvalExempt。
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { C } from '../../shared/app-config.js'
import type { ApprovalAskedPayload, ApprovalDecision, ApprovalMode, ApprovalSettledPayload } from '../../shared/types/approval.js'
import { getAgentIdentity } from './dsh-tools.js'
import type { AgentIdentity } from './dsh-tools.js'
import { autoApprovesToolCall, approvalWorkspaceRoot, isFileWriteTool } from './approval-access.js'
import { reviewToolCall } from './auto-review.js'
import { getApprovalMode, onSettingsUpdated } from '../settings/runtime-settings.js'
import { writeLog } from '../logger.js'
import type { WindowManager } from '../window-manager.js'
import { sendRendererEvent } from '../renderer-events.js'
import { describeError } from '../../shared/error-text.js'

/** 官方审批结果词汇（wire-safe，按官方 types.d.ts 声明形状消费） */
type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/** 官方 ApprovalRequestEvent 的宿主消费子集 */
interface ApprovalRequestLike {
  agent?: Agent
  toolName: string
  callId?: string
  reason?: string
  displayReason?: { en: string; [locale: string]: string }
  signal?: AbortSignal
}

/** tools/pre-execute 的宿主消费子集 */
interface ToolExecutionLike {
  name: string
  agent?: Agent
  callId?: string
  arguments?: unknown
  /** 工具调用的中止信号（任务中止/超时）；auto 档审查必须跟随同一信号，不能留下孤儿请求 */
  signal?: AbortSignal
}

interface PendingApproval {
  novelId: string
  hostSurface: 'list' | 'novel'
  resolve: (outcome: ApprovalOutcome) => void
  signal?: AbortSignal
  onAbort?: () => void
}

let windowManager: WindowManager | null = null
/** 运行时 ctx（auto 档要给审查器取 llm 服务）：attachApprovalAnswerer 时登记 */
let runtimeContext: Context | undefined
/** 设置监听的退订函数：每次引导都会重新 attach，必须退订上一代，否则监听器随引导次数累积 */
let settingsUnsubscribe: (() => void) | undefined
const pending = new Map<string, PendingApproval>()
/** 模式缓存：审批在工具派发热路径上，不能每次读盘；settings.yaml 变更即失效 */
let cachedMode: ApprovalMode | undefined
/** 读取世代：设置变更发生在读盘途中时，迟到的旧结果不得重新写回缓存 */
let modeGeneration = 0

async function currentMode(): Promise<ApprovalMode> {
  if (cachedMode !== undefined) return cachedMode
  const generation = modeGeneration
  const mode = await getApprovalMode()
  if (generation === modeGeneration) cachedMode = mode
  return mode
}

/** 设置文件被外部清空（恢复出厂）时，与 settings.yaml 写监听走同一失效链。 */
export function invalidateApprovalModeCache(): void {
  modeGeneration += 1
  cachedMode = undefined
}

export function attachApprovalWindowManager(manager: WindowManager): void {
  windowManager = manager
}

/** 窗口关闭收口：该小说的在途审批按取消结算（模型侧收到 cancelled 拒绝，不悬挂） */
export function cancelApprovalsForNovel(novelId: string): void {
  for (const [requestId, entry] of [...pending]) {
    // 小说窗关闭只取消宿主在该小说窗的请求；列表窗全局助手的跨书任务仍在运行，
    // 其审批卡宿主是列表窗，不能因目标书窗口恰好关闭而被误杀。
    if (entry.novelId !== novelId || entry.hostSurface !== 'novel') continue
    settle(requestId, 'cancelled')
    entry.resolve('cancelled')
  }
}

function settle(requestId: string, reason: ApprovalSettledPayload['reason']): PendingApproval | undefined {
  const entry = pending.get(requestId)
  if (!entry) return undefined
  pending.delete(requestId)
  if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort)
  const target = windowManager?.getConversationHostWebContents(entry.novelId, entry.hostSurface) ?? null
  if (target) {
    sendRendererEvent(target, C().ipcChannels.AGENT_APPROVAL_SETTLED, { requestId, reason } satisfies ApprovalSettledPayload)
  }
  return entry
}

export function pendingApprovalNovelOf(requestId: string): string | null {
  return pending.get(requestId)?.novelId ?? null
}

export function pendingApprovalHostSurfaceOf(requestId: string): 'list' | 'novel' | null {
  return pending.get(requestId)?.hostSurface ?? null
}

/** 用户决定回填：allow = allowed-once（官方唯一授权词汇），reject = rejected */
export function resolveApproval(requestId: string, decision: ApprovalDecision): boolean {
  const entry = pending.get(requestId)
  if (!entry) return false
  pending.delete(requestId)
  if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort)
  entry.resolve(decision === 'allow' ? 'allowed-once' : 'rejected')
  return true
}

/** 2.0 起剧本写入/修补统一在 `script` 工具的 action 里：只有 write/patch 是落盘写，inspect 只读。 */
function scriptMutation(toolName: string, args: unknown): boolean {
  if (toolName !== 'script' || !args || typeof args !== 'object') return false
  const action = (args as { action?: unknown }).action
  return action === 'write' || action === 'patch'
}

function needsApproval(toolName: string, args: unknown): boolean {
  const approval = C().approval
  if (toolName.startsWith(C().mcp.toolNamePrefix)) return true
  if (toolName === C().dsh.workflow.toolName) return true
  // 统一 script 工具按 action 分权，不依赖工作空间 constants 覆盖层（旧工作空间仍可能带
  // script_write/script_patch 或 script 伪名）：write/patch 恒按写入口进入审批面，inspect 免审。
  if (toolName === 'script') return scriptMutation(toolName, args)
  return approval.manualToolNames.includes(toolName)
}

/** auto 档无需模型审查的只读/纯交互工具：其余原生工具（含 delegate/import/保存草稿等
 *  非 manualToolNames 的写入口）一律逐调用审查，避免「文档说每次原生调用、实现只查一小撮」。
 *  `script` 按 action 分权（不在固定白名单里）：inspect 只读免审，write/patch 按写入口审查。 */
const AUTO_REVIEW_EXEMPT_TOOLS: ReadonlySet<string> = new Set([
  'read', 'read_image', 'count_words', 'get_writing_params', 'check_chapter_titles', 'inspect_body',
  'get_selection',
  'web_search', 'web_fetch',
  'detect_ai_text', 'humanize_text', 'rename_scan',
  'skill', 'ask_user_question',
  'list_novels', 'resolve_novel', 'get_novel_layout', 'get_instructions', 'get_format_spec',
  'validate_file', 'book_stats', 'check_body_text', 'plan_chapter',
  'list_novel_files', 'list_files', 'list_agents',
  'list_versions', 'read_version_diff', 'list_skills', 'read_skill_file', 'list_custom_agents',
  'list_plugins', 'get_settings', 'chat_status',
])

function autoReviewRequired(toolName: string, args: unknown): boolean {
  if (toolName === 'script') return scriptMutation(toolName, args)
  return !AUTO_REVIEW_EXEMPT_TOOLS.has(toolName)
}

/** 该会话是否进入审批面：有身份、非无人值守、工具已绑定（模式差异由应答者处理） */
function shouldAsk(agent: Agent | undefined, toolName: string): boolean {
  if (!agent) return false
  const identity = getAgentIdentity(agent)
  if (!identity) return false
  if (identity.approvalExempt === true || identity.workflowScope !== undefined) return false
  // 未授权/被会话隐藏的工具交给单调 guard 拒绝，不为一次注定失败的调用打扰用户
  if (identity.toolsHidden === true) return false
  if (identity.denyTools?.includes(toolName) || identity.sessionDeniedTools?.includes(toolName)) return false
  return identity.allowedTools.includes(toolName)
}

type PreExecuteApproval = {
  kind: 'ask'
  reason: string
  displayReason: { en: string; zh: string }
  /** 来由：普通副作用工具，或 auto 档模型审查拒绝（卡片文案据此区分） */
  origin?: 'tool' | 'auto-review'
} | { kind: 'deny'; reason: string }

/** 会话当前模型路由（含临时切换）：dsh 的 selection 投影优先于初始路由；
 *  形状不可用时返回 undefined，由审查器按绑定现算，不猜。 */
function currentAgentRoute(agent: Agent | undefined): { provider: string, model: string } | undefined {
  const model = (agent as unknown as {
    model?: { current?: () => { provider?: unknown, model?: unknown } | undefined }
  } | undefined)?.model
  const current = typeof model?.current === 'function' ? model.current() : undefined
  if (!current || typeof current.provider !== 'string' || typeof current.model !== 'string') return undefined
  return { provider: current.provider, model: current.model }
}

/** 工具派发前：按四档权限模式裁决（沙箱轴已由文件系统写入口执法，这里只管审批轴）。 */
async function preExecuteApproval(exec: ToolExecutionLike): Promise<PreExecuteApproval | null> {
  const manual = needsApproval(exec.name, exec.arguments)
  // 非 manual 工具只有 auto 档才进入审查面；先按工具名快速排除，再判会话资格。
  // 顺序很重要：无人值守/未授权会话不该为一次注定不审查的调用去读权限设置（读盘故障会被当成裁决失败）。
  if (!manual && !autoReviewRequired(exec.name, exec.arguments)) return null
  if (!await shouldAsk(exec.agent, exec.name)) return null
  const mode = await currentMode()
  if (!manual && mode !== 'auto') return null
  const identity = getAgentIdentity(exec.agent)!
  // 完全权限：一律放行，不推审批卡
  if (mode === 'danger-full-access') return null
  // 仅可查看：文件写入由沙箱在落盘入口无条件拒绝，审批面不再重复询问
  //（与「被隐藏的工具不打扰用户」同一条纪律——弹一张只会被拒的卡只会拖慢模型）
  if (mode === 'read-only' && isFileWriteTool(exec.name)) return null
  // 自动审查：先让同一模型审一次；审查放行即执行，拒绝才转人工
  if (mode === 'auto') {
    const paramsSummary = summarizeToolArgs(exec.arguments)
    const timeout = AbortSignal.timeout(C().approval.autoReviewTimeoutMs)
    const signal = exec.signal ? AbortSignal.any([exec.signal, timeout]) : timeout
    const route = currentAgentRoute(exec.agent)
    const verdict = await reviewToolCall(runtimeContext, {
      toolName: exec.name,
      ...(paramsSummary ? { paramsSummary } : {}),
      workspaceRoot: approvalWorkspaceRoot(identity),
      agentId: identity.agentId,
      ...(route ? { model: route } : {}),
      signal,
    })
    if (verdict === 'allow') {
      writeLog('info', 'agent', `[approval] 自动审查放行 tool=${exec.name} agent=${identity.agentId}`)
      return null
    }
    return approvalAsk(exec, 'auto-review')
  }
  // 工作区内修改：会话工作区内的文件操作由沙箱放行后不再重复询问；
  // 其余副作用（shell/MCP/工作区外写入/提权）照常询问
  if (mode === 'workspace-write' && autoApprovesToolCall(identity, exec.name, exec.arguments)) {
    writeLog('info', 'agent', `[approval] 工作区内自动批准 tool=${exec.name} agent=${identity.agentId} root=${approvalWorkspaceRoot(identity)}`)
    return null
  }
  // 其余副作用（shell / MCP / 技能脚本 / 提权）：一律询问。
  // 不因为「档位看起来更严」就静默拒绝——沙箱轴对它们没有裁决权，用户仍可能愿意逐次授权
  return approvalAsk(exec, 'tool')
}

/** 参数摘要（审查提示词用）：只取短标量字段，避免把大块内容灌进审查调用 */
function summarizeToolArgs(args: unknown): string {
  if (!args || typeof args !== 'object') return ''
  const parts: string[] = []
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    if (typeof value === 'string') parts.push(`${key}=${value.length > 200 ? `${value.slice(0, 200)}…` : value}`)
    else if (typeof value === 'number' || typeof value === 'boolean') parts.push(`${key}=${String(value)}`)
    if (parts.length >= 8) break
  }
  return parts.join(' ')
}

function approvalAsk(exec: ToolExecutionLike, origin: 'tool' | 'auto-review'): PreExecuteApproval {
  const labels = C().agents.toolLabels as Record<string, string>
  const label = labels[exec.name] ?? exec.name
  return {
    kind: 'ask',
    reason: origin === 'auto-review'
      ? `自动审查未放行工具 ${exec.name}，需要你的确认`
      : `工具 ${exec.name} 会修改数据，需要审批`,
    displayReason: {
      en: origin === 'auto-review'
        ? `Auto review did not clear "${exec.name}"; your confirmation is required.`
        : `Tool "${exec.name}" modifies data and requires approval.`,
      zh: origin === 'auto-review'
        ? `自动审查未放行「${label}」，需要你的确认。`
        : `「${label}」会修改数据，需要你的批准。`,
    },
    origin,
  }
}

/** 把一次需要人工决定的审批推给用户并等待决定（其余副作用照常询问；auto 档区分审查来由） */
async function requestUserDecision(
  identity: AgentIdentity,
  request: ApprovalRequestLike,
  origin: 'tool' | 'auto-review' = 'tool',
): Promise<ApprovalOutcome> {
  const novelId = identity.scope.novelId || C().globalAssistant.sessionId
  const hostSurface = identity.scope.hostSurface ?? (novelId === C().globalAssistant.sessionId ? 'list' : 'novel')
  const target = windowManager?.getConversationHostWebContents(novelId, hostSurface) ?? null
  if (!target) {
    // fail-closed：没有可应答的窗口就不放行（与官方 unavailable 语义一致）
    writeLog('warn', 'agent', `[approval] 审批请求无归属窗口，按不可用拒绝 tool=${request.toolName} novel=${novelId} host=${hostSurface}`)
    return 'unavailable'
  }
  if (request.signal?.aborted) return 'cancelled'

  const requestId = randomUUID()
  const labels = C().agents.toolLabels as Record<string, string>
  const payload: ApprovalAskedPayload = {
    requestId,
    taskId: identity.scope.taskId ?? '',
    agentId: identity.agentId,
    hostSurface,
    ownerNovelId: novelId,
    toolName: request.toolName,
    reason: request.reason ?? '',
    displayReason: request.displayReason?.zh ?? request.displayReason?.en ?? labels[request.toolName] ?? request.toolName,
    origin,
  }
  return await new Promise<ApprovalOutcome>(resolve => {
    const entry: PendingApproval = { novelId, hostSurface, resolve }
    const onAbort = (): void => {
      const settled = settle(requestId, 'cancelled')
      settled?.resolve('cancelled')
    }
    entry.signal = request.signal
    entry.onAbort = onAbort
    pending.set(requestId, entry)
    request.signal?.addEventListener('abort', onAbort, { once: true })
    if (!sendRendererEvent(target, C().ipcChannels.AGENT_APPROVAL_ASKED, payload)) {
      writeLog('warn', 'agent', `[approval] 审批请求推送失败 requestId=${requestId} tool=${request.toolName}`)
      settle(requestId, 'cancelled')
      resolve('cancelled')
      return
    }
    writeLog('info', 'agent', `[approval] 审批请求已推送 requestId=${requestId} tool=${request.toolName} novel=${novelId} task=${payload.taskId}`)
  })
}

/** 注册官方审批应答者与派发前审批闸（dsh-runtime 引导期调用一次） */
export function attachApprovalAnswerer(ctx: Context): void {
  runtimeContext = ctx
  ctx.on('approval/request', async (request: ApprovalRequestLike): Promise<ApprovalOutcome> => {
    const agent = request.agent
    if (!agent) return 'unavailable'
    const identity = getAgentIdentity(agent)
    if (!identity) {
      writeLog('warn', 'agent', `[approval] 审批请求缺少代理身份，按不可用拒绝 tool=${request.toolName}`)
      return 'unavailable'
    }
    if (identity.approvalExempt === true || identity.workflowScope !== undefined) return 'allowed-once'
    if (request.signal?.aborted) return 'cancelled'

    const mode = await currentMode()
    if (mode === 'danger-full-access') return 'allowed-once'
    // 仅可查看：文件写入由沙箱无条件拒绝；这条链路剩下的「文件写入请求」只有一种——
    // 模型带 `sandbox_permissions` 的一次性提权（官方工具会为受限后端广告该字段）。
    // 既不询问也不放行，直接拒绝：用户选的就是「写不进」，再弹一张「允许本次用 workspace-write
    // 写一次」的卡等于把硬档位降级成逐次确认，且 `preExecuteApproval` 已明确不为该类调用打扰用户。
    if (mode === 'read-only' && isFileWriteTool(request.toolName)) {
      writeLog('info', 'agent', `[approval] 仅可查看：拒绝文件写入的权限提升 tool=${request.toolName} agent=${identity.agentId}`)
      return 'rejected'
    }
    // 工作区内修改：越界/提权请求交用户；完全放行档已在上面返回
    if (mode === 'workspace-write') {
      writeLog('info', 'agent', `[approval] 工作空间外操作转人工确认 tool=${request.toolName} agent=${identity.agentId}`)
    }
    return await requestUserDecision(identity, request, mode === 'auto' ? 'auto-review' : 'tool')
  })

  ctx.on('tools/pre-execute', async (exec, next) => {
    try {
      const ask = await preExecuteApproval(exec)
      if (ask) return ask
    } catch (error) {
      // 审批闸自身故障不得放行（fail-closed）：把异常交给上层按工具错误结算
      writeLog('error', 'agent', `[approval] 派发前审批裁决失败 tool=${exec.name}: ${describeError(error)}`)
      return { kind: 'deny', reason: '审批裁决失败，已拒绝本次工具调用' }
    }
    return next()
  })

  settingsUnsubscribe?.()
  settingsUnsubscribe = onSettingsUpdated(namespace => {
    if (namespace === C().approval.settingsNamespace) invalidateApprovalModeCache()
  })
}

/** 测试复位（模块级单例状态隔离） */
export function resetApprovalHostForTests(): void {
  windowManager = null
  pending.clear()
  settingsUnsubscribe?.()
  settingsUnsubscribe = undefined
  invalidateApprovalModeCache()
}
