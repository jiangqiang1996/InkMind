// 03-agent-engine IPC 处理器（EP-001~017）
import { ipcMain } from 'electron'
import { join } from 'node:path'
import { C } from '../../shared/app-config.js'
import { currentSessionSandboxMode } from '../agent/sandbox-enforcement.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { agentLabels, SESSION_COMMANDS } from '../../shared/types/agent.js'
import { listCustomAgents } from '../fs/custom-agent-store.js'
import type { SupportedActionType, PendingDelivery } from '../../shared/types/index.js'
import type { VersionListItem } from '../../shared/types/version.js'
import { SessionManager } from '../agent/session-manager.js'
import { clearCurrentFile, reportCurrentFile } from '../agent/current-file.js'
import { writeLog } from '../logger.js'
import { loadDshRuntime } from '../agent/dsh-runtime-loader.js'
import { getWorkspaceRoot } from '../fs/workspace-init.js'
import type { WindowManager } from '../window-manager.js'
import { requireRecord, requireString as validateString, requireStringArray, requireRelativePath, optionalHandoff, optionalModelRef, optionalPendingDelivery, optionalThinkingLevel } from './validation.js'
import { assertAgentScopeForSender } from './agent-scope.js'
import { requireVersionId, requireVersionPath } from '../agent/version-paths.js'
import {
  styleValues,
  perspectiveValues,
  tenseValues,
  lengthValues,
  customLengthMin,
  customLengthMax,
  customLengthDefault,
  buildArticleRewriteInstruction,
  type ArticleRewriteOptions,
} from '../../shared/article-rewrite.js'
import { attachUserQuestionsWindowManager, cancelQuestionsForNovel, pendingHostSurfaceOf, pendingNovelOf, resolveQuestion } from '../agent/user-questions-host.js'
import { attachApprovalWindowManager, cancelApprovalsForNovel, pendingApprovalHostSurfaceOf, pendingApprovalNovelOf, resolveApproval } from '../agent/approval-host.js'
import { consumeSelectionTicket, peekSelectionTicket, type TaskReadSelection } from '../agent/task-read-grant.js'
import { sendRendererEvent } from '../renderer-events.js'
import type { QuestionAnswerItem } from '../../shared/types/agent.js'

import { describeError } from '../../shared/error-text.js'
// 编译期防漂移：Record<SupportedActionType, true> 使 shared 联合新增成员时此处漏收即编译报错
const ACTION_TYPES: Record<SupportedActionType, true> = { rewrite: true, analyze: true, generate: true, check: true }
// 版本来源白名单：IPC 入参校验与 shared 联合类型同源（编译期防漂移）
const VERSION_SOURCES: readonly VersionListItem['source'][] = ['ai', 'user', 'rollback']

// 会话命令白名单（官方 dsh-commands 命令面注册的斜杠命令）：compact=压缩上下文、goal=长期目标控制；
// id 集合真源 = shared/types/agent 的 SESSION_COMMANDS（渲染层 ChatInput 内置命令表同源消费），
// 白名单外命令在 IPC 入口即拒
const SESSION_COMMAND_SET: ReadonlySet<string> = new Set(SESSION_COMMANDS)


/** 批量生成指令模板：instruction 为可选（BatchGenerateDialog 标注「生成指令（可选）」），空值不注入指令行。
 *  骨架真源 constants.batchGenerate（工作空间覆盖层可调整），占位 {count}/{path}/{description}/{instruction} */
function buildBatchGenerateInstruction(targets: Array<{ path: string; description?: string }>, instruction: string): string {
  const template = C().batchGenerate
  const header = template.instructionHeader.replace('{count}', () => String(targets.length))
  const lines = targets.map(target => {
    const description = target.description ?? ''
    return template.targetLine
      .replace('{path}', () => target.path)
      .replace('{description}', () => description ? template.targetDescription.replace('{description}', () => description) : '')
  })
  return `${header}\n${lines.join('\n')}\n\n${instruction ? `${template.instructionLine.replace('{instruction}', () => instruction)}\n\n` : ''}`
}

function optionalRecord(data: unknown, message: string): Record<string, unknown> | undefined {
  if (data === undefined) return undefined
  return requireRecord(data, message)
}

// validation.ts requireString 的薄包装：本文件缺省长度上限惰性读 C().validation.chatTextMaxLength
//（对话/指令类参数真源，此前硬编码 20_000 与其数值重合，调常量时会漂移），
// 其余校验语义（非空、\0 拒绝、trim）与共享实现一致
function requireString(value: unknown, message: string, maxLength = C().validation.chatTextMaxLength): string {
  return validateString(value, message, maxLength)
}

/** 代理 ID 校验（注册表口径）：内置 labels 键集 ∪ 工作空间自定义代理 ID。
 *  工作空间未就绪时按内置键集校验（对话入口自有工作空间守卫，此处不抢先抛） */
async function requireAgentId(value: unknown, message = '代理 ID 无效'): Promise<string> {
  const agentId = requireString(value, message, C().validation.agentIdMaxLength)
  if (Object.hasOwn(agentLabels(), agentId)) return agentId
  const root = await getWorkspaceRoot()
  if (root && (await listCustomAgents(join(root, INKMIND_DIR))).some(item => item.id === agentId)) return agentId
  throw new Error(message)
}

// 工作空间相对路径校验：单一来源 validation.ts requireRelativePath，agent 口径——
// '.' 段拒绝、结尾斜杠按空段拒绝（缺省），段内冒号拒绝（NTFS 备用数据流 'a.txt:stream'，
// 与 shared/rel-path 的 isSafeRelativePath、dsh-tools validatePath 同口径，堵住 ADS 旁路写入缺口）
function requireWorkspacePath(value: unknown, message: string): string {
  return requireRelativePath(value, message, { rejectColon: true })
}

function optionalString(value: unknown, message: string, maxLength = C().validation.chatTextMaxLength): string | undefined {
  if (value === undefined) return undefined
  return requireString(value, message, maxLength)
}

/** 选区原文按字面透传：不 trim、允许纯空白（选区缩进/换行须与磁盘切片逐字一致，供替换定位） */
function optionalSelectedText(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length === 0 || value.length > C().validation.chatTextMaxLength || value.includes('\0')) {
    throw new Error('选中文本无效')
  }
  return value
}

function optionalWorkspacePath(value: unknown, message: string): string | undefined {
  if (value === undefined) return undefined
  return requireWorkspacePath(value, message)
}

// 批量目标描述上限：真源 validation.batchDescriptionMaxLength

function optionalSelectionId(value: unknown): string | undefined {
  if (value === undefined) return undefined
  return requireString(value, '选择票据无效', C().validation.sessionIdMaxLength)
}

function rejectLegacyContextFiles(input: Record<string, unknown>): void {
  if (input.userContextFiles !== undefined) throw new Error('上下文文件必须通过选择票据提交')
}

/** 只校验不消费：会话受理失败（互斥/参数校验）时票据仍可重试，不能把用户的选区丢了 */
function peekContextSelection(event: Electron.IpcMainInvokeEvent, novelId: string, selectionId: string | undefined): TaskReadSelection | undefined {
  return selectionId === undefined ? undefined : peekSelectionTicket(selectionId, event.sender.id, novelId)
}

/** 会话已受理后才消费票据（单次使用语义保留到成功提交） */
function commitContextSelection(event: Electron.IpcMainInvokeEvent, novelId: string, selectionId: string | undefined): void {
  if (selectionId !== undefined) consumeSelectionTicket(selectionId, event.sender.id, novelId)
}

function optionalSelectionRange(value: unknown): { startLine: number; endLine: number } | undefined {
  if (value === undefined) return undefined
  const input = requireRecord(value, '选区范围无效')
  const startLine = input.startLine
  const endLine = input.endLine
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || (startLine as number) < 1 || (endLine as number) < (startLine as number)) {
    throw new Error('选区范围无效')
  }
  return { startLine: startLine as number, endLine: endLine as number }
}

function optionalActionType(value: unknown): SupportedActionType | undefined {
  if (value === undefined) return undefined
  // Object.hasOwn 防原型键（与 requireAgentId 同口径）；命中后 value 必属联合成员
  if (typeof value !== 'string' || !Object.hasOwn(ACTION_TYPES, value)) throw new Error('操作类型无效')
  return value as SupportedActionType
}

/** 枚举校验：allowed 为对应字面量联合的合法值集合（article-rewrite 标签映射键派生），
 *  校验通过后以调用方声明的联合类型返回（值集合与联合同源，断言安全） */
function requireEnum<T extends string>(value: unknown, allowed: ReadonlySet<string>, message: string): T {
  if (typeof value !== 'string' || !allowed.has(value)) throw new Error(message)
  return value as T
}

function requireNovelId(windowManager: WindowManager, event: Electron.IpcMainInvokeEvent): string {
  const novelId = windowManager.getNovelIdByWebContents(event.sender)
  if (!novelId) throw new Error('小说窗口未打开')
  return novelId
}

async function parseChatRequest(windowManager: WindowManager, event: Electron.IpcMainInvokeEvent, data: unknown): Promise<{
  agentId: string
  text: string
  sessionId?: string
  selectionId?: string
  selectedText?: string
  selectionRange?: { startLine: number; endLine: number }
  actionType?: SupportedActionType
  sourcePath?: string
  floating?: boolean
  modelId?: string
  thinkingLevel?: string
  handoff?: { fromAgentId: string; text: string }
  delivery?: PendingDelivery
}> {
  const input = requireRecord(data, '对话参数无效')
  rejectLegacyContextFiles(input)
  const sourcePath = optionalWorkspacePath(input.sourcePath, '源文件路径无效')
  const floating = input.floating
  if (floating !== undefined && typeof floating !== 'boolean') throw new Error('浮动助手参数无效')
  if (floating && !sourcePath) throw new Error('浮动助手必须指定源文件')
  const agentId = await requireAgentId(input.agentId)
  // 作用域裁决（scope-matrix 真源）：list 域代理不得在小说工作台对话
  await assertAgentScopeForSender(windowManager, event, agentId)
  return {
    agentId,
    text: requireString(input.text, '对话内容无效', C().validation.chatTextMaxLength),
    sessionId: optionalString(input.sessionId, '会话 ID 无效', C().validation.sessionIdMaxLength),
    selectionId: optionalSelectionId(input.selectionId),
    selectedText: optionalSelectedText(input.selectedText),
    selectionRange: optionalSelectionRange(input.selectionRange),
    actionType: optionalActionType(input.actionType),
    sourcePath,
    floating,
    modelId: optionalModelRef(input.modelId),
    thinkingLevel: optionalThinkingLevel(input.thinkingLevel),
    handoff: optionalHandoff(input.handoff),
    delivery: optionalPendingDelivery(input.delivery),
  }
}

// SessionManager 单例访问器：全局助手命令面等跨模块入口经模块级访问器取用（registerAgentIpc 绑定）
let sessionManagerSingleton: SessionManager | null = null
function setSessionManager(instance: SessionManager): void {
  sessionManagerSingleton = instance
}
export function getSessionManager(): SessionManager | null {
  return sessionManagerSingleton
}

export function registerAgentIpc(windowManager: WindowManager): void {
  const sessionManager = new SessionManager(windowManager)
  // SessionManager 在 registerAgentIpc 内构造，全局助手 IPC 等跨模块入口经模块级访问器取用
  setSessionManager(sessionManager)

  // 官方问答工具宿主桥接线（dsh-tool-ask-user）：窗口管理器挂接（提问推送归属路由）+
  // 关窗收口（在途问答按取消结算，工具侧走 ASK_ABORTED，问答卡不悬空）
  attachUserQuestionsWindowManager(windowManager)
  windowManager.onNovelWindowClosed(cancelQuestionsForNovel)
  // 官方审批宿主桥接线：审批请求按代理身份路由到归属窗口的交互坞；关窗按取消结算
  attachApprovalWindowManager(windowManager)
  windowManager.onNovelWindowClosed(cancelApprovalsForNovel)

  // 当前选中文件镜像随窗释放：窗口关掉后不存在「用户正在看哪个文件」，
  // 留着残值会让关窗期间在途的后台任务（委派/流水线）读到一条已无对应的选中项。
  // 重开窗口时渲染层 onMounted 会补报一次，值只来自新会话的真实操作。
  windowManager.onNovelWindowClosed(clearCurrentFile)

  // 问答卡作答回填：requestId 归属必须是发送方窗口对应小说（防跨窗代答他会话提问）
  ipcMain.handle(C().ipcChannels.AGENT_QUESTION_ANSWER, async (event, data: unknown) => {
    const input = requireRecord(data, '问答作答参数无效')
    const requestId = requireString(input.requestId, '问答请求 ID 无效', C().validation.taskIdMaxLength)
    const ownerNovelId = pendingNovelOf(requestId)
    const hostSurface = pendingHostSurfaceOf(requestId)
    // 归属裁决单一口径：推送与作答必须按同一个对话宿主面路由（getConversationHostWebContents
    // 把 hostSurface='list' 的跨书委派固定回列表窗），发送方 webContents 必须是该窗口同一实例
    const ownerWebContents = ownerNovelId && hostSurface
      ? windowManager.getConversationHostWebContents(ownerNovelId, hostSurface)
      : null
    if (!ownerNovelId || !hostSurface || ownerWebContents !== event.sender) {
      throw new Error('问答请求不属于当前窗口')
    }
    if (!Array.isArray(input.answers)) throw new Error('问答作答清单无效')
    const answers: QuestionAnswerItem[] = []
    for (const item of input.answers) {
      if (!item || typeof item !== 'object') throw new Error('问答作答条目无效')
      const entry = item as { id?: unknown; selected?: unknown; custom?: unknown }
      const id = requireString(entry.id, '问答作答 ID 无效', C().validation.taskIdMaxLength)
      const selected = Array.isArray(entry.selected)
        ? entry.selected.filter((label): label is string => typeof label === 'string')
        : []
      const custom = typeof entry.custom === 'string' ? entry.custom.trim().slice(0, C().validation.chatTextMaxLength) : undefined
      answers.push({ id, selected, ...(custom ? { custom } : {}) })
    }
    const resolved = resolveQuestion(requestId, answers)
    return { success: resolved }
  })

  // 审批作答回填：requestId 归属必须是发送方窗口对应小说（防跨窗代答他会话审批）
  ipcMain.handle(C().ipcChannels.AGENT_APPROVAL_RESPOND, async (event, data: unknown) => {
    const input = requireRecord(data, '审批作答参数无效')
    const requestId = requireString(input.requestId, '审批请求 ID 无效', C().validation.taskIdMaxLength)
    const ownerNovelId = pendingApprovalNovelOf(requestId)
    const hostSurface = pendingApprovalHostSurfaceOf(requestId)
    const ownerWebContents = ownerNovelId && hostSurface
      ? windowManager.getConversationHostWebContents(ownerNovelId, hostSurface)
      : null
    if (!ownerNovelId || !hostSurface || ownerWebContents !== event.sender) {
      throw new Error('审批请求不属于当前窗口')
    }
    if (input.decision !== 'allow' && input.decision !== 'reject') throw new Error('审批决定无效')
    return { success: resolveApproval(requestId, input.decision) }
  })

  ipcMain.handle(C().ipcChannels.AGENT_CHAT, async (event, data: unknown) => {
    const novelId = requireNovelId(windowManager, event)
    const request = await parseChatRequest(windowManager, event, data)
    const selectionId = request.selectionId
    const selection = peekContextSelection(event, novelId, selectionId)
    const requestData = { ...request }
    delete requestData.selectionId
    const response = await sessionManager.chat(novelId, { ...requestData, selection })
    commitContextSelection(event, novelId, selectionId)
    return response
  })

  ipcMain.handle(C().ipcChannels.AGENT_SWITCH, async (event, data: unknown) => {
    const input = requireRecord(data, '切换代理参数无效')
    const agentId = await requireAgentId(input.agentId)
    // 窗口归属是通道自身前置校验，先于作用域裁决（裁决只挡跨域借用，不替代窗口检查）
    const novelId = requireNovelId(windowManager, event)
    await assertAgentScopeForSender(windowManager, event, agentId)
    const sessionId = optionalString(input.sessionId, '会话 ID 无效', C().validation.sessionIdMaxLength)
    return sessionManager.switchAgent(novelId, agentId, sessionId)
  })

  ipcMain.handle(C().ipcChannels.AGENT_EFFECTIVE_MODEL, async (event, data: unknown) => {
    // 会话前用量条预览：生效模型解析与请求装配同源（resolveModelReference），
    // 未绑定且无全局默认模型时 model 为 null（渲染层清空预览）。
    // modelId 传入时预览该临时覆盖模型（渲染层会话模型选择器的预览数据源）。
    // 两侧共用通道：作用域按 sender 窗口裁决（列表页查 global 代理预览合法）
    const input = requireRecord(data, '生效模型查询参数无效')
    const agentId = await requireAgentId(input.agentId)
    await assertAgentScopeForSender(windowManager, event, agentId)
    const root = await getWorkspaceRoot()
    if (!root) throw new Error(C().uiMessages.workspaceNotReady)
    const { describeEffectiveModel } = await loadDshRuntime()
    const model = await describeEffectiveModel(join(root, INKMIND_DIR), agentId, optionalModelRef(input.modelId))
    return { model }
  })

  ipcMain.handle(C().ipcChannels.AGENT_NEW_SESSION, async (event, data: unknown) => {
    const input = optionalRecord(data, '新会话参数无效')
    const novelId = requireNovelId(windowManager, event)
    let agentId: string | undefined
    if (input?.agentId !== undefined) {
      agentId = await requireAgentId(input.agentId)
      await assertAgentScopeForSender(windowManager, event, agentId)
    }
    const sessionId = optionalString(input?.sessionId, '会话 ID 无效', C().validation.sessionIdMaxLength)
    return sessionManager.newSession(novelId, agentId, sessionId)
  })

  ipcMain.handle(C().ipcChannels.AGENT_CLEAR_SESSION, async (event, data: unknown) => {
    const input = requireRecord(data, '清除会话参数无效')
    // 会话销毁入口（历史条目删除/清空/容量淘汰）：支持单键与批量，批量免逐条往返
    const single = input.sessionId === undefined ? undefined : requireString(input.sessionId, '会话 ID 无效', C().validation.sessionIdMaxLength)
    const batch = input.sessionIds === undefined ? [] : requireStringArray(input.sessionIds, '会话 ID 列表无效', C().validation.sessionIdMaxLength, C().validation.maxSessionIdsPerDiscard)
    const sessionIds = single === undefined ? batch : [single, ...batch]
    if (sessionIds.length === 0) throw new Error('会话 ID 无效')
    return sessionManager.discardSessions(requireNovelId(windowManager, event), sessionIds)
  })

  ipcMain.handle(C().ipcChannels.AGENT_ABORT, async (event, data: unknown) => {
    const input = optionalRecord(data, '中止任务参数无效')
    const taskId = input?.taskId === undefined ? undefined : requireString(input.taskId, '任务 ID 无效', C().validation.taskIdMaxLength)
    return sessionManager.abort(requireNovelId(windowManager, event), taskId)
  })

  // 待送达消息管理（插话/排队）：提升为插话 / 改为排队 / 撤回
  ipcMain.handle(C().ipcChannels.AGENT_PENDING_UPDATE, async (event, data: unknown) => {
    const input = requireRecord(data, '待送达操作参数无效')
    const pendingId = requireString(input.pendingId, '待送达标识无效', C().validation.taskIdMaxLength)
    if (input.action !== 'promote' && input.action !== 'demote' && input.action !== 'cancel') throw new Error('待送达操作无效')
    return sessionManager.updatePending(requireNovelId(windowManager, event), pendingId, input.action)
  })

  // 消息操作族（回退/编辑/重新生成/分支）：targetId = 目标用户消息所属任务/台账 id；
  // targetSessionId = 在新对话中分支的新会话键（省略 = 就地回退、截断当前对话）
  ipcMain.handle(C().ipcChannels.AGENT_FORK_SESSION, async (event, data: unknown) => {
    const input = requireRecord(data, '回退参数无效')
    const targetId = requireString(input.targetId, C().uiMessages.forkNoTarget, C().validation.taskIdMaxLength)
    const sessionId = input.sessionId === undefined ? undefined : requireString(input.sessionId, '会话 ID 无效', C().validation.sessionIdMaxLength)
    const targetSessionId = input.targetSessionId === undefined
      ? undefined
      : requireString(input.targetSessionId, '分支目标会话 ID 无效', C().validation.sessionIdMaxLength)
    return sessionManager.forkSession(requireNovelId(windowManager, event), { ...(sessionId === undefined ? {} : { sessionId }), targetId, ...(targetSessionId === undefined ? {} : { targetSessionId }) })
  })

  // 会话命令面（/compact、/goal）：存活会话直接执行；无存活会话时以同一持久会话 ID
  // 建临时会话 resume 上下文执行后即弃（渲染层 GoalStatusBar/ChatInput 共用入口）
  ipcMain.handle(C().ipcChannels.AGENT_COMMAND_RUN, async (event, data: unknown) => {
    const input = requireRecord(data, '会话命令参数无效')
    const novelId = requireNovelId(windowManager, event)
    const sessionId = requireString(input.sessionId, '会话 ID 无效', C().validation.sessionIdMaxLength)
    const command = requireString(input.command, '命令名无效', C().validation.commandNameMaxLength)
    // 白名单外命令的提示文案由 SESSION_COMMANDS 键集派生：此前手写「/compact、/goal」与白名单双写，增删命令即漂移
    if (!SESSION_COMMAND_SET.has(command)) throw new Error(`不支持的会话命令：/${command}（仅支持 ${SESSION_COMMANDS.map(name => `/${name}`).join('、')}）`)
    const commandInput = optionalString(input.input, '命令输入无效')
    const cwd = windowManager.getNovelCwd(novelId)
    // 执行窗占用先行（先于任何 await，与 chat 的占位纪律同款）：同键在途任务（chat 任务或
    // 另一条命令）期间按忙拒绝——命令临时会话不登记 liveSessions，放行并发会让同键 chat
    // 对同一持久键 resume 失败后被运行时静默回退成空会话（消息失忆）且两个句柄写同一份会话日志。
    const releaseCommandSlot = sessionManager.acquireCommandSlot(novelId, sessionId, cwd, command === 'goal')
    if (releaseCommandSlot === null) {
      return { success: false, error: C().uiMessages.aiMutexBusy }
    }
    try {
      // pause / clear 必须真正叫停正在跑的那一轮：官方驱动器只在 turn_end(aborted) 时才把目标
      // 置 paused，不主动中止的话「暂停」只是不再排下一轮，当前轮仍会跑完并继续写盘/推审批卡。
      if (command === 'goal') {
        const control = commandInput?.trim().toLowerCase()
        if (control === 'pause' || control === 'clear') sessionManager.abortGoalRounds(novelId, sessionId)
      }
      // 存活会话优先：runChat 运行期间复用已登记的 dsh 会话，免二次建会话的 resume 开销
      const live = sessionManager.getLiveSession(novelId, sessionId)
      if (live) return await live.runCommand(command, commandInput)
      // goal 的 activation/Goal Round 是官方 Session 对象上的进程内状态：释放保留句柄会取消
      // 在途轮次并触发 pause，故 goal 命令必须直接复用空闲保留会话；compact 仍走临时会话释放路径。
      if (command === 'goal') {
        const retained = sessionManager.getRetainedSession(novelId, sessionId)
        if (retained) return await retained.runCommand(command, commandInput)
      }
      // 空闲保留句柄仍持有该持久会话 ID：先释放再建临时会话（否则 resume/create 同名冲突）
      await sessionManager.releaseRetainedSession(novelId, sessionId)
      if (!cwd) throw new Error('小说窗口未打开')
      const root = await getWorkspaceRoot()
      if (!root) throw new Error('工作空间未初始化')
      const agentId = sessionManager.resolveSessionAgent(novelId, sessionId)
      sessionManager.registerCommandSession(novelId, sessionId, cwd, agentId)
      // 当前生效持久键（切代理/回退/分支后并非稳定键）：命令必须作用在当前对话上
      const persistentId = await sessionManager.currentPersistKey(novelId, sessionId)
      writeLog('info', 'agent', `command_run_resume novel=${novelId} session=${sessionId} agent=${agentId} persistentId=${persistentId} command=${command}`)
      // 完整会话装配（scope/身份/直写车道）由 SessionManager 统一提供：缺身份会让 /goal
      // 自动续行轮的所有工具调用被 guard 以 EAGENT_SESSION 拒绝，整轮只剩对话。
      const session = await sessionManager.createCommandSession({
        novelId,
        sessionId,
        cwd,
        agentId,
        persistentId,
        // 命令面临时会话同样按当前模式写入沙箱档位（否则 /goal 等命令建的会话会落回部署默认）
        sandboxMode: await currentSessionSandboxMode(),
        onGoalChanged: goal => {
          // 与全部 main→renderer 事件同口径统一出口（sendRendererEvent）
          sendRendererEvent(windowManager.getWebContents(novelId), C().ipcChannels.AGENT_GOAL_CHANGED, { novelId, sessionId, goal })
        },
      })
      let retained = false
      try {
        const result = await session.runCommand(command, commandInput)
        // goal 命令可能刚把目标置为 armed：此处**不得** dispose。官方续行轮的 activation 与
        // Goal Round 是 Session 对象的进程内状态，句柄一销毁第 1 轮就永远不会跑（此前缺陷：
        // 目标建了、状态条显示了，却一行字都不产出）。改为按 runChat 同口径保留会话并挂上
        // 续行轮观察者，让后续轮次成为可见任务；非 goal / 命令失败仍按原语义即时销毁。
        if (command === 'goal' && result.success) {
          sessionManager.retainGoalSession(novelId, sessionId, session)
          retained = true
          return result
        }
        return result
      } finally {
        if (!retained) {
          await session.dispose().catch(() => {})
          sessionManager.releaseCommandSessionState(novelId, sessionId)
        }
      }
    } catch (error) {
      const message = describeError(error)
      console.warn(`[agent:command-run] 会话命令执行失败 novelId=${novelId} sessionId=${sessionId} command=${command}:`, error)
      return { success: false, error: message }
    } finally {
      releaseCommandSlot()
    }
  })

  ipcMain.handle(C().ipcChannels.AGENT_RESOLVE_BY_PATH, async (event, data: unknown) => {
    const input = requireRecord(data, '路径解析参数无效')
    return sessionManager.resolveByPath(requireNovelId(windowManager, event), requireWorkspacePath(input.path, '路径无效'))
  })

  // 当前选中文件上报：渲染层目录树选中变化时推一次（切标签 / 点树都会推）。
  // 形状非法时 accepted=false 且不覆盖既有值（脏上报不得清掉合法选中），
  // 渲染层据此留痕；不抛错——上报是背景同步，失败不该打断用户手上的编辑动作。
  ipcMain.handle(C().ipcChannels.AGENT_CURRENT_FILE_SET, (event, data: unknown) => {
    const novelId = requireNovelId(windowManager, event)
    const input = optionalRecord(data, '当前文件上报参数无效')
    const accepted = reportCurrentFile(novelId, input?.path ?? null)
    if (!accepted) writeLog('warn', 'main', `[agent] 当前选中文件上报被拒（路径形状非法）: novel=${novelId}`)
    return { accepted }
  })

  ipcMain.handle(C().ipcChannels.AGENT_LIST, async (event) => {
    const novelId = windowManager.getNovelIdByWebContents(event.sender)
    const cwd = novelId && typeof windowManager.getNovelCwd === 'function' ? windowManager.getNovelCwd(novelId) : null
    const { detectProjectKind } = await import('../fs/project-kind.js')
    const projectKind = cwd ? detectProjectKind(cwd) : undefined
    return sessionManager.listAgents(projectKind ?? null)
  })

  ipcMain.handle(C().ipcChannels.AGENT_VERSION_LIST, async (event, data: unknown) => {
    const input = data === undefined ? {} : requireRecord(data, '版本列表参数无效')
    const filePath = input.filePath === undefined ? undefined : requireVersionPath(requireString(input.filePath, '版本文件路径无效', C().validation.versionPathMaxLength))
    const cursor = input.cursor === undefined ? undefined : requireVersionId(requireString(input.cursor, '版本游标无效', C().validation.versionIdMaxLength))
    if (input.limit !== undefined && (typeof input.limit !== 'number' || !Number.isInteger(input.limit) || input.limit < 1)) throw new Error('版本分页大小无效')
    if (input.source !== undefined && (typeof input.source !== 'string' || !VERSION_SOURCES.includes(input.source as VersionListItem['source']))) throw new Error('版本来源筛选无效')
    return sessionManager.listVersions(requireNovelId(windowManager, event), { filePath, cursor, limit: input.limit as number | undefined, source: input.source as VersionListItem['source'] | undefined })
  })

  ipcMain.handle(C().ipcChannels.AGENT_VERSION_DIFF, async (event, data: unknown) => {
    const input = requireRecord(data, '版本差异参数无效')
    return sessionManager.getVersionDiff(requireNovelId(windowManager, event), requireVersionId(requireString(input.versionId, '版本标识无效', C().validation.versionIdMaxLength)))
  })

  ipcMain.handle(C().ipcChannels.AGENT_VERSION_ROLLBACK, async (event, data: unknown) => {
    const input = requireRecord(data, '版本恢复参数无效')
    if (input.force !== undefined && typeof input.force !== 'boolean') throw new Error('强制恢复参数无效')
    if (input.content !== undefined && typeof input.content !== 'string') throw new Error('恢复内容参数无效')
    return sessionManager.rollbackVersion(requireNovelId(windowManager, event), requireVersionId(requireString(input.versionId, '版本标识无效', C().validation.versionIdMaxLength)), input.force as boolean | undefined, input.content as string | undefined)
  })

  // 10-batch-generate 批量文件生成
  ipcMain.handle(C().ipcChannels.AGENT_BATCH_GENERATE, async (event, data: unknown) => {
    const input = requireRecord(data, '批量生成参数无效')
    rejectLegacyContextFiles(input)
    if (!Array.isArray(input.targets) || input.targets.length === 0 || input.targets.length > C().validation.maxBatchTargets) throw new Error('批量目标参数无效')
    const targets = input.targets.map(target => {
      const item = requireRecord(target, '批量目标参数无效')
      return {
        path: requireWorkspacePath(item.path, '批量目标路径无效'),
        description: optionalString(item.description, '批量目标描述无效', C().validation.batchDescriptionMaxLength),
      }
    })
    // 指令可选（UI 契约「生成指令（可选）」）：undefined/空串均合法；非空时校验类型与上限
    const instruction = input.instruction === undefined || input.instruction === ''
      ? ''
      : requireString(input.instruction, '批量生成指令无效', C().validation.chatTextMaxLength)
    const agentId = await requireAgentId(input.agentId)
    await assertAgentScopeForSender(windowManager, event, agentId)
    const selectionId = optionalSelectionId(input.selectionId)
    const novelId = requireNovelId(windowManager, event)
    const selection = peekContextSelection(event, novelId, selectionId)
    const batchInstruction = buildBatchGenerateInstruction(targets, instruction)
    // 不传 sourcePath：避免触发单文件改写语义（批量目标走 batchTargets，各目标独立捕获基线）。
    const response = await sessionManager.chat(novelId, {
      agentId,
      text: batchInstruction,
      selection,
      actionType: 'generate',
      batchTargets: targets.map(target => ({ path: target.path })),
    })
    commitContextSelection(event, novelId, selectionId)
    return response
  })

  // 12-article-rewrite 文章重写
  ipcMain.handle(C().ipcChannels.AGENT_ARTICLE_REWRITE, async (event, data: unknown) => {
    const input = requireRecord(data, '文章重写参数无效')
    rejectLegacyContextFiles(input)
    const options = requireRecord(input.options, '文章重写选项无效')
    const style = requireEnum<ArticleRewriteOptions['style']>(options.style, styleValues(), '文章重写选项无效')
    const perspective = requireEnum<ArticleRewriteOptions['perspective']>(options.perspective, perspectiveValues(), '文章重写选项无效')
    const tense = requireEnum<ArticleRewriteOptions['tense']>(options.tense, tenseValues(), '文章重写选项无效')
    const lengthControl = requireEnum<ArticleRewriteOptions['lengthControl']>(options.lengthControl, lengthValues(), '文章重写选项无效')
    const customLengthPercent = options.customLengthPercent === undefined ? customLengthDefault() : options.customLengthPercent
    if (typeof customLengthPercent !== 'number' || !Number.isFinite(customLengthPercent) || customLengthPercent < customLengthMin() || customLengthPercent > customLengthMax()) {
      throw new Error('自定义长度参数无效')
    }
    const rewriteInstruction = buildArticleRewriteInstruction({ style, perspective, tense, lengthControl, customLengthPercent })
    // 与悬浮窗助手同一写入车道：floating 模式下源文件单写，经 writeAgentFile 直写落盘并留版本快照。
    const sourcePath = requireWorkspacePath(input.sourcePath, '源文件路径无效')
    const rewriteAgentId = await requireAgentId(input.agentId)
    await assertAgentScopeForSender(windowManager, event, rewriteAgentId)
    const novelId = requireNovelId(windowManager, event)
    const selectionId = optionalSelectionId(input.selectionId)
    const selection = peekContextSelection(event, novelId, selectionId)
    const response = await sessionManager.chat(novelId, {
      agentId: rewriteAgentId,
      text: rewriteInstruction,
      // 会话键按源文件派生（与浮窗 floating:<path> 同口径）：消除回落共享 agent:<id> 历史键的跨文件上下文串扰与历史无限增长
      sessionId: `${C().paths.rewriteSessionPrefix}${sourcePath}`,
      sourcePath,
      actionType: 'rewrite',
      floating: true,
      selection,
    })
    commitContextSelection(event, novelId, selectionId)
    return response
  })
}