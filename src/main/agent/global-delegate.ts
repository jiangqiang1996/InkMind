// 全局助手小说域委派执行器：把全局助手的建书后置任务 / 跨小说代办以小说域会话跑完
// 跨代理委派执行体（小说域会话 + 目标代理身份 + 直接落盘）。
// 两个作用域共用：列表页全局助手经 novelId 定位目标书，小说域代理（用户在工具绑定里
// 给它勾了 delegate_task）固定委派到当前书。委派权与其它工具同口径——绑定表授权即可用，
// 执行前由本模块做一次权威复核（宿主重读调用方工具面）。
// （后台 cwd 登记 + 小说代理能力 + 直接落盘）。官方 subagent 桥恒继承父会话
// scope（工作空间根）与父工具面，不具备小说域代理的能力/提示词/技能绑定——导入迁移已改由
// 全局会话自跑（导入=普通对话轮），本执行器服务建书后置与 delegate_task。
// 此处经 createDshSession 另起小说域会话（scope.novelId=目标小说），进度经调用方传入的
// onSubSessionEvent 以子会话卡片形态回全局对话。
//
// 对话宿主面（scope.hostSurface）恒为 'list'：这段对话发生在列表窗的全局助手面板，
// 文件读写却发生在目标小说目录。两者是不同语义——问答卡等对话交互按 hostSurface 投递到
// 列表窗，文件事件按 novelId 投递到小说窗口。缺了这个区分，列表窗发起的提问会被投到
// 目标小说的工作台右栏，用户在列表窗既看不到也答不了。
import { randomUUID } from 'node:crypto'
import { join, dirname } from 'node:path'
import { C } from '../../shared/app-config.js'
import { currentSessionSandboxMode } from './sandbox-enforcement.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import type { WindowManager } from '../window-manager.js'
import { getWorkspaceRoot, getAppConfigPath } from '../fs/workspace-init.js'
import { getNovelRecord } from '../fs/novel-ops.js'
import { resolveAgentAllowedTools } from './tool-binding.js'
import { loadDshRuntime } from './dsh-runtime-loader.js'
import { promptWithContinuation } from './session-prompt.js'
import { emptyOutputErrorMessage } from './model-failure-text.js'
import { buildAgentPersona } from './agent-presets.js'
import { resolveSkillsForAgent } from '../skills/skills-manager.js'
import type { DshSession } from './dsh-runtime.js'
import { isSafeRelativePath } from '../../shared/rel-path.js'
import { discardDraftsForTask } from './chapter-draft.js'
import type { AgentFileCommit, AgentWriteRequest, SubSessionInternalEvent } from './dsh-tools.js'
import { listScopedAgents } from '../ipc/agent-scope.js'
import { detectProjectKind } from '../fs/project-kind.js'
import { agentMatchesKind } from '../../shared/work-kind.js'
import { writeLog } from '../logger.js'
import { writeAgentFile, WriteOkHistoryFailedError } from './agent-write.js'
import { sendRendererEvent } from '../renderer-events.js'
import { assertCanonicalWorkspacePath, filesystemPathKey } from '../fs/workspace-path-guard.js'
import { readTextIfExists } from '../fs/read-text.js'
import { acquireBackgroundTaskLease, releaseBackgroundTaskLease } from '../fs/background-lease.js'

import { describeError } from '../../shared/error-text.js'

/** 写成功后的观察台账回填内容：回读实际落盘内容而非请求内容（session-manager 直写车道同口径）——
 *  正文路径经装配器改写、或未来放开改写例外时，用请求内容当基线会让同一文件的第二次写入
 *  被误判为漂移。回读失败（IO 故障）退回请求内容并留痕：下一次写入会因此保守拒绝（宁拒勿覆盖）。 */
async function observedContentAfterWrite(cwd: string, filePath: string, fallback: string): Promise<string> {
  try {
    return await readTextIfExists(join(cwd, filePath)) ?? fallback
  } catch (error) {
    writeLog('warn', 'agent', `delegate_write_backfill_read_failed path=${filePath} error=${describeError(error)}`)
    return fallback
  }
}

/** 窗口管理器注入（user-questions-host 同款：模块不依赖窗口装配顺序） */
let windowManager: WindowManager | null = null

export function attachGlobalDelegateWindowManager(manager: WindowManager): void {
  windowManager = manager
}

interface DelegatedNovelTaskInput {
  /** 目标小说 ID（列表页调用方必填：经 list_novels 定位；小说域调用方不得传） */
  novelId?: string
  /** 执行代理（须为小说域代理：scope novel/both） */
  agentId: string
  /** 任务正文（复用对话文本上限） */
  task: string
  /** 预载技能（按该代理绑定校验，未绑定跳过留痕；校验后以官方 `/name` 手势前缀并入任务正文） */
  skillIds?: string[]
  /** 父会话中继：对话内委派时接父身份 onSubSessionEvent；确认卡执行时接列表窗合成宿主中继 */
  onSubSessionEvent?: (subTaskId: string, subAgentId: string, event: SubSessionInternalEvent) => void
  /** 调用方中止信号（工具 exec.signal / 卡片放弃） */
  signal?: AbortSignal
  /** 中止登记键（确认卡 actionId；放弃卡片时经 abortDelegatedRun 中止在途执行） */
  abortKey?: string
  /** 调用方代理 ID（宿主确认卡路径缺省全局助手） */
  callerAgentId?: string
  /** 调用方会话域：list = 列表页全局助手（novelId 定位目标书）；novel = 小说工作台内（目标即当前书） */
  callerDomain?: 'list' | 'novel'
  /** 调用方小说 ID（callerDomain = novel 时必填：委派目标就是这本书） */
  callerNovelId?: string
  /** 调用方工具面快照：与宿主重新读取的调用方工具面取交集，仅作审计留痕 */
  callerTools?: readonly string[]
}

export interface DelegatedNovelTaskResult {
  text: string
  /** 实际执行的小说 ID（小说域调用方即其当前书；列表页调用方为定位到的目标书） */
  novelId: string
  fileChanges: Array<{ filePath: string; operation: 'create' | 'replace' }>
  truncated: boolean
}

const abortControllers = new Map<string, AbortController>()

/** 中止登记（幂等）：执行器在建书/书名识别等长耗时前置作业之前调用，使放弃请求在任意时刻
 *  都能命中在途运行；runDelegatedNovelTask 复用同键已登记的控制器，不新建也不丢弃早到的中止。
 *  前置作业失败未进入执行体时由调用方 releaseDelegatedRun 摘除登记（执行体 finally 亦自摘） */
export function registerDelegatedRun(key: string): AbortController {
  const existing = abortControllers.get(key)
  if (existing) return existing
  const controller = new AbortController()
  abortControllers.set(key, controller)
  return controller
}

/** 摘除中止登记（幂等）：与 registerDelegatedRun 成对，供未进入执行体的失败路径释放 */
export function releaseDelegatedRun(key: string): void {
  abortControllers.delete(key)
}

/** 放弃确认卡时中止其在途委派执行（无登记返回 false；执行体 finally 自摘） */
export function abortDelegatedRun(key: string): boolean {
  const controller = abortControllers.get(key)
  if (!controller) return false
  controller.abort()
  return true
}

/** 预载技能 → 官方手势前缀（与小说侧斜杠技能同一入口：dsh-tool-skill 的 `/name` 手势监听器）。
 *  委派任务的技能由全局助手模型选定而非用户手输，故在此把 id 还原成手势 token 拼到任务正文前，
 *  正文注入仍归官方监听器（`<skill_content>` 形态、绑定门控都走 provider）。
 *  绑定校验沿用可见性单一真源 resolveSkillsForAgent：未绑定/已停用 id 跳过并留痕。 */
async function buildSkillGesturePrefix(agentDir: string, agentId: string, skillIds: string[], projectKind: 'novel' | 'screenplay' | null): Promise<string> {
  const requested = skillIds.filter(id => typeof id === 'string' && id.trim()).map(id => id.trim())
  if (requested.length === 0) return ''
  try {
    const { runtimeToolNames } = await loadDshRuntime()
    const allowedTools = await resolveAgentAllowedTools(agentDir, agentId, runtimeToolNames(), 'novel')
    const bound = new Set((await resolveSkillsForAgent(agentDir, agentId, { allowedTools, projectKind })).map(skill => skill.id))
    return requested
      .filter(id => {
        if (bound.has(id)) return true
        writeLog('warn', 'agent', `delegate_skill_skipped agent=${agentId} skill=${id}（未绑定或不存在）`)
        return false
      })
      .map(id => `/${id}`)
      .join(' ')
  } catch (error) {
    writeLog('warn', 'agent', `delegate_skill_failed agent=${agentId}: ${describeError(error)}`)
    return ''
  }
}

export async function runDelegatedNovelTask(input: DelegatedNovelTaskInput): Promise<DelegatedNovelTaskResult> {
  const manager = windowManager
  if (!manager) throw new Error('委派执行器未就绪')
  const root = await getWorkspaceRoot()
  if (!root) throw new Error(C().uiMessages.workspaceNotReady)
  const domain = input.callerDomain ?? 'list'
  const callerAgentId = input.callerAgentId ?? C().globalAssistant.agentId
  const agentDir = join(root, INKMIND_DIR)
  // 委派权口径：与其它工具完全一致——绑定表授权即可用。这里做权威复核（宿主重读调用方
  // 工具面并要求 delegate_task 在内），防手改配置后仍按陈旧快照放行。
  let authoritativeCallerTools: readonly string[]
  try {
    const { runtimeToolNames } = await loadDshRuntime()
    authoritativeCallerTools = await resolveAgentAllowedTools(agentDir, callerAgentId, runtimeToolNames(), domain)
  } catch (error) {
    writeLog('error', 'agent', `[delegate-security] delegate_denied reason=caller_capability_error caller=${callerAgentId} target=${input.agentId}: ${describeError(error)}`)
    throw new Error('委派调用者能力读取失败，已拒绝执行')
  }
  if (!authoritativeCallerTools.includes(C().agents.delegationToolName)) {
    writeLog('warn', 'agent', `[delegate-security] delegate_denied reason=tool_unbound caller=${callerAgentId} target=${input.agentId}`)
    throw new Error('该代理未获得委派能力（在「设置 → 代理配置 → 工具绑定」里勾选后重试）')
  }
  // callerTools 仅作审计留痕（与权威读取取交集只为记录更窄的调用方快照）；
  // 工具面不下发到委派会话，目标代理实际可用的工具由它自己的绑定表决定（见下方装配处注释）。
  // 文件域不参与收窄——委派会话的 cwd 就是目标小说目录，写入面由 cwd 围栏决定。
  const callerTools = input.callerTools
    ? authoritativeCallerTools.filter(name => input.callerTools!.includes(name))
    : authoritativeCallerTools
  // 目标小说：列表页调用方经 novelId 定位；小说域调用方固定为当前书（传 novelId 一律拒绝，
  // 避免小说内会话借委派跨书改写别人的作品）
  let targetNovelId: string
  if (domain === 'novel') {
    if (input.novelId !== undefined) throw new Error('小说工作台内的委派不需要指定小说（目标就是当前书）')
    if (!input.callerNovelId) throw new Error('调用方小说上下文缺失，无法委派')
    targetNovelId = input.callerNovelId
  } else {
    if (!input.novelId) throw new Error('缺少 novelId 参数（先用 list_novels 查询）')
    targetNovelId = input.novelId
  }
  writeLog('info', 'agent', `[delegate-security] delegate_caller caller=${callerAgentId} domain=${domain} target=${input.agentId} novel=${targetNovelId} callerTools=${callerTools.length}`)
  const record = await getNovelRecord(root, targetNovelId, getAppConfigPath())
  if (!record) throw new Error(`小说不存在: ${targetNovelId}`)
  const novelAgents = await listScopedAgents(
    scope => scope === 'novel' || scope === 'both',
    () => ({ directory: null, trigger: 'manual' as const }),
  )
  if (!novelAgents.some(agent => agent.agentId === input.agentId)) {
    throw new Error(`代理「${input.agentId}」不可在小说工作台使用`)
  }
  const projectKind = detectProjectKind(record.path)
  if (projectKind && !agentMatchesKind(input.agentId, projectKind)) {
    throw new Error(`代理「${input.agentId}」不适用于当前${projectKind === 'screenplay' ? '剧本' : '小说'}项目`)
  }

  const cwd = record.path
  const sessionId = `${C().paths.agentSessionPrefix}delegate`
  const taskId = `delegate-${Date.now()}-${randomUUID().slice(0, 8)}`
  const subTaskId = `${C().agent.subagentTaskIdPrefix}${randomUUID().slice(0, 8)}`
  // 中止登记复用执行器前置登记的同键控制器（registerDelegatedRun）：早到的放弃请求不被新建控制器丢弃
  const controller = input.abortKey ? registerDelegatedRun(input.abortKey) : new AbortController()
  const onCallerAbort = (): void => controller.abort()
  // 传入的 signal 若已中止（如动态加载 global-delegate 期间用户已放弃），addEventListener 不会回溯触发
  if (input.signal?.aborted) controller.abort()
  input.signal?.addEventListener('abort', onCallerAbort, { once: true })
  writeLog('info', 'agent', `[delegate] start novel=${targetNovelId} agent=${input.agentId} task=${input.task.slice(0, 120)}`)

  manager.registerBackgroundCwd(targetNovelId, cwd)
  // 跨进程删除守卫信号：本进程内存登记（backgroundCwd）对另一进程（CLI novel delete）不可见，
  // 无租约时删盘会把已删目录逐段重建为孤儿目录。租约与流水线运行租约同一套存活判据
  // （PID + 心跳），finally 撤租约（与 unregisterBackgroundCwd 同收口）
  acquireBackgroundTaskLease(cwd, taskId)
  const relay = input.onSubSessionEvent
  const fileChanges: DelegatedNovelTaskResult['fileChanges'] = []
  // 观察台账（与对话车道 session-manager 同构）：写入基线 = 模型最近一次观察到的内容。
  // 来源两类：官方 read 工具每读到一份内容即回报（onRead）、写成功后以落盘内容回填。
  // 没有它，onWrite 的缺省基线会退化为「写入时刻现读盘」——CAS 拿写入前一微秒的磁盘跟
  // 自己比，构造上恒通过，用户在委派期间的并发编辑会被静默覆盖。台账缺失（模型本轮从未
  // 读过该目标）按 null 传下：未观察的既有文件被 writeAgentFile 拒绝，先读一次即可继续。
  const observations = new Map<string, string | null>()
  // 台账键统一按文件系统身份归一（session-manager 同款）：Windows 大小写不敏感文件系统上，
  // 模型以不同大小写拼写读写同一文件时，原始串键会把「已观察」误判成「未观察」而拒写
  const observationKey = (relPath: string): string => filesystemPathKey(relPath)
  let assistantText = ''
  let session: DshSession | undefined
  const recordCommitted = (notice: AgentFileCommit): void => {
    fileChanges.push({ filePath: notice.filePath, operation: notice.operation })
    // 写成功回填实际落盘内容：下一轮写同一文件的基线跟着磁盘走（正文装配改写不构成漂移）
    observations.set(observationKey(notice.relPath), notice.content)
    sendRendererEvent(manager.getWebContents(targetNovelId), C().ipcChannels.AGENT_FILE_CHANGE, notice.fileChange)
  }
  try {
    relay?.(subTaskId, input.agentId, { type: 'start', depth: 1 })
    // 前置登记期间（建书/书名识别）已被放弃：不建会话、不烧 token，直接以中止错误收口
    if (controller.signal.aborted) throw new Error('任务已中止')
    // 工具面以目标代理自身的绑定表为准，刻意不与调用方取交集：调用方的工具集表达的是
    // 「它自己这个会话能直接调什么」，与「它允许目标在小说域用什么」是两个维度（内置 global
    // 在列表窗从不直接写正文，其绑定表也不含章节事务动词，取交集会把目标写作代理集体写不进正文）。
    // 收窄两处：小说域过滤（全局族工具不可能出现在目标面里）+ 剔除委派族与问答工具
    // ——委派会话恒无再委派权，与官方 subagent 身份桥同一口径（防 global→general→global 环路）。
    const { runtimeToolNames } = await loadDshRuntime()
    const targetFace = await resolveAgentAllowedTools(agentDir, input.agentId, runtimeToolNames(), 'novel')
    const allowedTools = targetFace.filter(name => !C().agents.delegationToolNames.includes(name) && name !== 'ask_user_question')
    // effectiveTools 是「目标代理在委派会话里真正能看到的工具集」的唯一日志出口：
    // 此前只打 targetTools，委派工具面收窄的问题从日志无法定位（建书后置任务写不进
    // 文件这类故障因此长期无解）。工具面缺失 write 时日志必须能一眼看出。
    writeLog('info', 'agent', `[delegate-security] delegate_tool_face novel=${targetNovelId} target=${input.agentId} effectiveTools=${JSON.stringify(allowedTools)}`)
    const persona = await buildAgentPersona(agentDir, input.agentId)
    const skillGestures = await buildSkillGesturePrefix(agentDir, input.agentId, input.skillIds ?? [], projectKind ?? null)
    const prompt = skillGestures ? `${skillGestures}\n${input.task}` : input.task

    const onWrite = async (params: AgentWriteRequest): Promise<{ filePath: string }> => {
      if (controller.signal.aborted) throw new Error('任务已中止')
      if (!isSafeRelativePath(params.relPath)) throw new Error('写入目标路径无效')
      const safeRel = params.relPath.replace(/\\/g, '/')
      assertCanonicalWorkspacePath(cwd, safeRel, { allowMissing: true, blockConfig: true })
      // 父路径守卫由 canonical 校验统一裁决（父级是文件时直接抛「路径父级不是目录」）
      assertCanonicalWorkspacePath(cwd, dirname(safeRel), { allowRoot: true, allowMissing: true, blockConfig: true })
      // 版本写入前再次复核目标与父目录，阻断等待期间发生的链接替换。
      assertCanonicalWorkspacePath(cwd, safeRel, { allowMissing: true, blockConfig: true })
      // 基线来源二选一：调用方自带（已按自身闸门读盘）优先，
      // 否则取观察台账（缺失 = 未观察，按「必须仍不存在」裁决）
      const currentContent = params.baseline !== undefined ? params.baseline : observations.get(observationKey(safeRel)) ?? null
      assertCanonicalWorkspacePath(cwd, safeRel, { allowMissing: true, blockConfig: true })
      // 与对话/流水线/子会话/对外 MCP 共用唯一写入车道（writeAgentFile：空字符拒绝 + 归属重键 +
      // 基线 CAS + 版本仓库装配闸门）；本委派面额外保留的三重 assertCanonicalWorkspacePath
      // 在调用之前完成，链接替换防护不因统一车道而降级。
      try {
        const written = await writeAgentFile({
          cwd,
          novelId: targetNovelId,
          relPath: safeRel,
          content: params.content,
          agentId: input.agentId,
          taskId,
          baseline: currentContent,
        })
        recordCommitted({
          relPath: safeRel,
          filePath: written.filePath,
          cwd,
          content: await observedContentAfterWrite(cwd, written.filePath, params.content),
          operation: currentContent === null ? 'create' : 'replace',
          fileChange: written.fileChange,
        })
        return { filePath: written.filePath }
      } catch (error) {
        // 部分成功（文件已落盘、仅历史提交失败）：文件变更卡与委派结果必须按磁盘事实记账，
        // 否则界面报失败、模型重试造成二次写入
        if (error instanceof WriteOkHistoryFailedError) {
          recordCommitted({
            relPath: safeRel,
            filePath: error.fileChange.filePath,
            cwd: error.cwd,
            content: await observedContentAfterWrite(error.cwd, error.fileChange.filePath, params.content),
            operation: currentContent === null ? 'create' : 'replace',
            fileChange: error.fileChange,
          })
        }
        throw error
      }
    }

    const { createDshSession } = await loadDshRuntime()
    session = await createDshSession({
      agentDir,
      cwd,
      agentId: input.agentId,
      // 权限模式的沙箱轴：委派会话同样按当前档位诞生——否则用户切到「仅可查看」后，
      // 跨书委派仍能写盘（委派是独立建会话路径，不吃会话内既有档位）
      sandboxMode: await currentSessionSandboxMode(),
      // 对话面随调用方会话域：列表页全局助手委派 → 问答卡仍落列表窗（跨书委派的文件域是目标书、
      // 对话面是列表窗，按 novelId 取窗会把提问投到可能没打开的小说窗）；小说工作台内委派 → 落该书窗
      scope: { novelId: targetNovelId, sessionId, taskId, hostSurface: domain === 'novel' ? 'novel' : 'list' },
      // 工具域与目录指南始终按目标小说域：hostSurface 只决定对话面（列表窗委派提问仍落列表窗）
      domain: 'novel',
      allowedTools,
      persona,
      feature: 'global-assistant',
      onWrite,
      onRead: observation => {
        observations.set(observationKey(observation.relPath), observation.content)
      },
      // 章节事务与直写同口径：基线取观察台账（begin 前未读过 = null，既有章节文件按未观察裁决）
      getWriteBaseline: async relPath => observations.get(observationKey(relPath)) ?? null,
      onFileCommitted: recordCommitted,
    })
    const onSessionAbort = (): void => session?.abort()
    controller.signal.addEventListener('abort', onSessionAbort, { once: true })
    // 监听注册晚于会话创建：中止在「能力/提示词/技能正文加载 + 建会话」期间到达时事件已错过，
    // 此处补一次判定（{ once: true } 不会回溯触发）
    if (controller.signal.aborted) session.abort()
    // 累积（assistantText）与中继（relay 可选）解耦：relay 缺省时 hasOutput 恒 false
    // 会把文本类任务误判「未产生任何输出」抛错
    const unsubscribe = session.subscribe(event => {
      if (event.type === 'text_delta') {
        assistantText += event.delta
        relay?.(subTaskId, input.agentId, { type: 'text_delta', delta: event.delta })
      } else if (event.type === 'reasoning_delta') {
        relay?.(subTaskId, input.agentId, { type: 'reasoning_delta', delta: event.delta })
      } else if (event.type === 'tool_start' || event.type === 'tool_end') {
        relay?.(subTaskId, input.agentId, {
          type: event.type === 'tool_start' ? 'tool_start' : 'tool_end',
          ...(event.tool ? { tool: event.tool } : {}),
          ...(event.callId ? { callId: event.callId } : {}),
          ...(event.type === 'tool_start' && event.paramsSummary ? { paramsSummary: event.paramsSummary } : {}),
          ...(event.type === 'tool_end' && event.resultSummary ? { resultSummary: event.resultSummary } : {}),
          ...(event.type === 'tool_end' && typeof event.success === 'boolean' ? { success: event.success } : {}),
        })
      }
    })
    const outcome = await promptWithContinuation(session, prompt, {
      hasOutput: () => assistantText.trim().length > 0 || fileChanges.length > 0,
      aborted: () => controller.signal.aborted,
    }).finally(() => unsubscribe())

    const runError = session.lastRunError()
    if (outcome.text && !assistantText.trim()) {
      // 非流式/仅快照通道：最终消息文本同样算可见产出并回填中继卡片（与 session-manager 对齐）
      assistantText = outcome.text
      relay?.(subTaskId, input.agentId, { type: 'text_delta', delta: outcome.text })
    }
    // 空产出报错必须带有效工具面与真实原因（模型调用失败/截断/拦截/中止）：
    // 只报「未产生任何输出」会把供应商错误与权限错误伪装成模型沉默，故障现场无从定位
    if (!assistantText.trim() && fileChanges.length === 0) {
      if (outcome.interrupted || controller.signal.aborted) throw new Error('任务已中止')
      const reason = emptyOutputErrorMessage(runError, outcome.truncated, session.lastTurnEndReason())
      throw new Error(`委派任务未产生任何输出（有效工具集: ${allowedTools.join(',') || '空'}；正文写入须 chapter_* 事务工具或 write 授权）；${reason}`)
    }
    manager.broadcastNovelsChanged()
    writeLog(
      'info',
      'agent',
      `[delegate] done novel=${targetNovelId} agent=${input.agentId} writes=${fileChanges.length} chars=${assistantText.length}`,
    )
    relay?.(subTaskId, input.agentId, {
      type: 'done',
      summary: assistantText.slice(0, C().limits.toolSummaryMaxChars),
    })
    return { text: assistantText, novelId: targetNovelId, fileChanges, truncated: outcome.truncated }
  } catch (error) {
    const message = describeError(error)
    writeLog('warn', 'agent', `[delegate] failed novel=${targetNovelId} agent=${input.agentId}: ${message}`)
    relay?.(subTaskId, input.agentId, { type: 'error', error: message })
    throw error
  } finally {
    input.signal?.removeEventListener('abort', onCallerAbort)
    if (input.abortKey) abortControllers.delete(input.abortKey)
    // 任务终态收口：委派会话的工具面含章节事务（writer 等目标代理）时，未提交草稿必须随任务
    // 释放——残留条目会让该书该章在此后所有任务里拒绝整篇写入与打补丁，直到进程重启
    discardDraftsForTask(taskId)
    // dispose 失败留痕（子会话日志尾段可能缺失），不取代任务终态
    await session?.dispose().catch((err: unknown) => {
      writeLog('warn', 'agent', `[delegate] session dispose failed novel=${targetNovelId} agent=${input.agentId}: ${describeError(err)}`)
    })
    releaseBackgroundTaskLease(cwd, taskId)
    manager.unregisterBackgroundCwd(targetNovelId)
  }
}
