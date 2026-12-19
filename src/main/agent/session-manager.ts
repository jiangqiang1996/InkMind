// 会话管理器（DeepSeek Harness 唯一代理运行时）。
// 模型/工具/事件/子会话全部经 dsh-runtime.createDshSession 装配；
// 本文件只负责：会话状态机、上下文组装、IPC 事件转发、任务生命周期。
import type { WindowManager } from '../window-manager.js'
import { type AgentId, agentLabels, type AgentPersonaConfig, type AgentTurnResponse, type AgentListResponse, type AgentPendingAction, type PendingCancelCause, type AgentSwitchResponse, type AgentSessionPrunedPayload } from '../../shared/types/agent.js'
import { listScopedAgents } from '../ipc/agent-scope.js'
import { agentMatchesKind } from '../../shared/work-kind.js'
import type { BatchProgressPayload } from '../../shared/types/writing.js'
import type { FileChangeSummary, PendingDelivery } from '../../shared/types/index.js'
import type { VersionListRequest } from '../../shared/types/version.js'
import { getWorkspaceRoot } from '../fs/workspace-init.js'
import { join } from 'node:path'
import { buildAgentPersona } from './agent-presets.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { C } from '../../shared/app-config.js'
import { replacePlaceholder } from '../../shared/text-template.js'
import { readFile } from 'node:fs/promises'
import { anchorSeqInEvents, buildForkSeedFrom } from './session-events.js'
import { promptWithContinuation } from './session-prompt.js'
import { loadDshRuntime } from './dsh-runtime-loader.js'
import { listEntryNames, listOutlineFiles, listScriptFiles, listTextFiles } from '../fs/dir-listing.js'
import { canUseVirtualCwd, validatePath } from '../fs/path-fence.js'
import { resolveEntryAbsPath } from '../fs/file-ops.js'
import { filesystemPathKey } from '../fs/workspace-path-guard.js'
import { readTextIfExists } from '../fs/read-text.js'
import { effectiveDirectoryMapping, effectiveScopes, defaultScopeFor } from '../fs/agent-config.js'
import type { DshSession } from './dsh-runtime.js'
import type { DshSessionEvent } from './dsh-stream.js'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { loadVersionRepository } from './version-repository-loader.js'
import { discardDraftsForTask } from './chapter-draft.js'
import { describeModelFailure } from './model-failure-text.js'
import { isContentMutationRequest, type SelectionRange } from '../../shared/content-splice.js'
import { isSafeRelativePath, toPosixRelativePath } from '../../shared/rel-path.js'
import { isBodyPath } from '../../shared/body-format.js'
import { readSessionPersistLedger, writeSessionPersistLedger, type PersistLedger } from './session-persist-ledger.js'
import { createSessionWriteLane } from './session-write-lane.js'
import {
  contextPathKey,
  normalizeContextPath,
} from './workspace-context.js'
import { compareNaturalName } from '../../shared/natural-sort.js'
import { bodyChapterEntry, planWritingContext } from '../../shared/writing-context.js'
import { planScriptContext } from '../../shared/script-context.js'
import { isScriptOutlinePath, isScriptPath, parseScript, parseScriptUnitNumber } from '../../shared/script-format.js'
import { writeLog } from '../logger.js'
import { isInkmindPathSegment } from '../fs/workspace-path-guard.js'
import { describeErrorDetail } from '../../shared/error-text.js'
import { settleStagedImportsForTask } from './import-staging.js'
import { sendRendererEvent } from '../renderer-events.js'
import {
  clearTaskReadAuthorizationForNovel,
  createMountedSelectionGrant,
  createTaskReadGrant,
  revokeTaskReadGrant,
  type TaskReadGrant,
  type TaskReadSelection,
} from './task-read-grant.js'

import { describeError } from '../../shared/error-text.js'
/** 目录映射 = 工作空间副本读取（.inkmind/agents/directory-mapping.json，经 effectiveDirectoryMapping：
 *  缺失/损坏自动恢复出厂默认）：resolveByPath 按 sourcePath 的最长前缀映射在工作空间内定位代理，
 *  collectWriterContext 据此在代理读范围内收集工作空间内上下文文件；
 *  读取失败留痕按空映射处理（浮窗按客户端传值兜底、代理列表全部 manual 触发） */

/** dsh 持久会话 ID 契约单一来源 ./session-keys.ts（createDshSession persistentId / prunePersistedSession
 *  / 工作空间级 chat 能力共用）：`inkmind:${novelId}::${historyKey}`，historyKey 前缀真源 paths 段 */
import { persistentSessionId } from './session-keys.js'
import { currentSessionSandboxMode } from './sandbox-enforcement.js'
import { applySandboxModeToTrackedSessions } from './session-sandbox-registry.js'

/** 跨代理上下文交接块（文案真源 constants.agents.handoffBlockTemplate）。
 *  转录是用户/模型自由文本：占位符替换单源 replacePlaceholder（$&/$' 等序列不被二次解释）。 */
function buildHandoffBlock(fromAgentId: string, toAgentId: string, text: string): string {
  const labels = agentLabels()
  // 转录是用户/模型自由文本：占位符替换单源 replacePlaceholder（$&/$' 等序列不被二次解释）。
  // {text} 最后替换：交接正文可能含 {from}/{to} 字面占位符，不得被二次展开。
  return replacePlaceholder(
    replacePlaceholder(
      replacePlaceholder(
        C().agents.handoffBlockTemplate,
        '{from}', labels[fromAgentId as AgentId] ?? fromAgentId,
      ),
      '{to}', labels[toAgentId as AgentId] ?? toAgentId,
    ),
    '{text}', text,
  )
}

// 文件产出规则 chatFileOutputInstruction() 单一来源 ./file-output-instruction.ts，
// 由 dsh-runtime 按会话实际工具面生成并注入（未授权 write 时不注入）。
// （与 pipeline 的 pipelineFileOutputInstruction() 同源配置段，消除孪生文案双写）

/** 目录清单读取（listTextFiles / listEntryNames）单一来源 ../fs/dir-listing.ts：
 *  写作上下文四件推导、一致性检查范围枚举与任务结束建议共用同一套围栏与文本文件口径。 */

/** 任务 ID 生成（对话轮与一致性轮共用）：时间戳 + 随机后缀，避免同毫秒内前缀相同的任务碰撞 */
function makeTaskId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

/** 释放某会话键的空闲保留句柄（fork 回退句柄；state 缺失或键未保留时 no-op）。
 *  下一任务建会话（resume 同 id 拒绝存活 Agent）、历史销毁与窗口关闭都必须先释放；
 *  释放前冲刷日志（resume 读磁盘，尾段不落盘会让上下文连续性静默断裂） */
async function disposeRetainedEntry(state: SessionState | undefined, historyKey: string): Promise<void> {
  const retained = state?.retainedSessions.get(historyKey)
  if (!state || !retained) return
  // 先撤观察者再释放句柄：否则释放触发的 agent 取消会被观察者当成一轮 aborted 投帧
  state.goalWatches.get(historyKey)?.stop()
  state.retainedSessions.delete(historyKey)
  await flushSessionSafely(retained)
  await retained.dispose().catch((error: unknown) => {
    writeLog('warn', 'agent', `retained session dispose failed key=${historyKey}: ${describeError(error)}`)
  })
}

/** 保留/释放前的日志冲刷（会话门面契约；测试替身未实现 flush 时跳过并留痕）。
 *  失败只留痕：冲不出去最多损失一次 resume 的连续性，不该把任务收尾打成失败 */
async function flushSessionSafely(session: DshSession): Promise<void> {
  const flush = (session as { flush?: () => Promise<void> }).flush
  if (typeof flush !== 'function') return
  await flush.call(session).catch((error: unknown) => {
    writeLog('warn', 'agent', `会话落盘失败（继续，尾段日志可能缺失）: ${describeError(error)}`)
  })
}

/** 用量 feature 显式分派（嵌套三元拆解，各级各据实判定）：全局会话=global-assistant、
 *  文章重写=rewrite（会话键 rewrite: 前缀）、浮窗=floating、其余右侧对话/批量=chat */
function resolveUsageFeature(novelId: string, historyKey: string, floating: boolean | undefined): 'global-assistant' | 'floating' | 'rewrite' | 'chat' {
  if (novelId === C().globalAssistant.sessionId) return 'global-assistant'
  if (historyKey.startsWith(C().paths.rewriteSessionPrefix)) return 'rewrite'
  return floating ? 'floating' : 'chat'
}

/** turn 非正常结束（blocked/interrupted 等）且无任何可见产出时的明确错误文案：
 *  替代泛化的「未收到 AI 回复内容」，让用户据实排查（如 blocked 多为路径权限拦截）。
 *  completed/max-tokens/aborted/unknown 各有既有路径或无额外信息，回退通用文案。 */
function turnEndFailureMessage(reason: string | undefined): string {
  switch (reason) {
    case 'blocked':
      return '本轮被安全策略拦截，未产生回复：请检查代理读写范围与工具权限设置'
    case 'interrupted':
      return '本轮被中断，未产生回复：请重试'
    case 'error':
      return '模型运行出错，未产生回复：请重试或检查供应商配置'
    default:
      return '未收到 AI 回复内容'
  }
}

/** 空产出（无文本、无提案、无文件变更）时的错误文案：按优先级拆解嵌套三元——
 *  模型调用失败 > 输出截断 > turn 非正常结束（见 turnEndFailureMessage），每级各据实报告 */
function emptyOutputErrorMessage(
  runError: { message: string } | undefined,
  outputTruncated: boolean,
  lastTurnEndReason: string | undefined,
): string {
  if (runError) return `模型调用失败：${describeModelFailure(runError)}`
  // 整轮输出预算被耗尽（推理吃满/正文前截断）且续写仍无产出：如实上报截断，
  // 泛化的「未收到 AI 回复内容」会掩盖真实原因（模型其实回复了，只是产出全部落在被截断的思考里）
  if (outputTruncated) return '模型输出达到长度上限被截断，未产生可见回复：可在设置中调高该模型的 maxTokens 后重试'
  return turnEndFailureMessage(lastTurnEndReason)
}

/** 单个批量目标的状态判定（buildBatchProgress 的嵌套三元拆解）：
 *  已落盘 → done；终态时仍未落盘 → error；其余（运行中）→ pending。
 *  比对前按文件系统身份归一（markBatchWritten 记账同口径）：大小写不敏感平台上模型
 *  改拼写大小写写入的同一物理文件不得在终态帧里被标成 error */
function batchTargetStatus(
  path: string,
  writtenPaths: ReadonlySet<string>,
  settled: boolean,
): 'pending' | 'done' | 'error' {
  if (writtenPaths.has(path) || writtenPaths.has(filesystemPathKey(path))) return 'done'
  if (settled) return 'error'
  return 'pending'
}

/** 批量进度记账：批量目标在 chat 入口已归一为 POSIX，而模型调用 write 时给的是原始串
 *  （Windows 上可能带反斜杠）——两种形态都要记，否则已落盘的目标在终态帧里被标成 error，
 *  出现「已完成 3/5 但第 3 章明明在磁盘上」。大小写不敏感平台上模型还可能只改拼写的大小写
 *  （物理同文件、落盘成功），按文件系统身份归一后再记一份，终态比对同口径。 */
function markBatchWritten(writtenPaths: Set<string>, rawPath: string): void {
  writtenPaths.add(rawPath)
  const posix = toPosixRelativePath(rawPath)
  writtenPaths.add(posix)
  writtenPaths.add(filesystemPathKey(posix))
}

interface SessionState {
  novelId: string
  currentAgent: string | null
  sessionAgents: Map<string, string>
  /** 运行中的 dsh 会话句柄（historyKey → session）：AGENT_COMMAND_RUN 存活会话优先执行
   *  命令面斜杠命令；runChat 创建后登记，finally 摘除 */
  liveSessions: Map<string, DshSession>
  /** 正在收尾的会话键（prompt 已结算、finally 中退订/落盘/销毁之间）：
   *  此窗口内到达的待送达消息不直接投递——订阅已退订，投出去只会被驱动悄悄消费（幽灵轮），
   *  随后收尾又把同一台账条目按「未送达」续跑一次，造成同一条消息两次进模型上下文。
   *  跳过投递后条目留在台账，由 finishTask 的续跑/停放路径统一处置。 */
  finalizingSessions: Set<string>
  /** 任务 → 会话键（taskId → historyKey）：chat() 同步登记，先于存活 dsh 会话建立，
   *  使「建会话窗口内到达的追问」也能定位到宿主任务（连续两次发送不再被误拒）。
   *  有 fork 回退锚点的任务在收尾时保留该映射（锚点归属依据，锚点被裁剪/清空时一并摘除） */
  taskHistoryKeys: Map<string, string>
  activeTaskIds: Set<string>
  taskControllers: Map<string, AbortController>
  taskAbortSessions: Map<string, () => void>
  /** 每个会话键当前把「文件写入」记到哪个任务上的可变引用：
   *  runChat 建会话时登记（指向宿主任务），保留句柄上的 goal 续行轮由观察者改指到该轮
   *  taskId（`goal:<键>:<轮>`）。onWrite/recordCommitted 读取的是同一份引用，写入的版本元数据
   *  与文件变更卡才不会挂在已经结束的旧任务上。 */
  writeTaskRefs: Map<string, { taskId: string }>
  /** 待送达消息台账（先入先出）：运行中发送的插话/排队消息共用一条台账，驱动器认领或任务收尾时逐条结清。
   *  插话投官方 inbox 的 next-step（当前步骤收尾后的下一个步骤送达），排队投 next-turn（当前轮收尾后逐条送达） */
  pendingMessages: PendingMessage[]
  fileChanges: Map<string, FileChangeSummary[]>
  /** 每个会话键当前生效的持久会话键（跨代理接力时重铸，原键产物即弃即剪）：
   *  discardSessions 剪产物、runChat 建会话都用这一份，不再从 sessionId 反推 */
  activePersistKeys: Map<string, string>
  /** 每个会话键当前持久键是为哪个代理身份铸的：身份一变即重铸（不 resume 外人文案） */
  persistKeyAgent: Map<string, string>
  /** 持久键台账是否已从磁盘装载（重启后首轮建会话前装载一次） */
  persistLedgerLoaded: boolean
  /** 装载在途（并发首轮共享同一 promise，避免第二个会话在台账落地前回落稳定键） */
  persistLedgerLoading: Promise<void> | null
  /** fork 回退/分支：任务宿主轮的首条用户消息之前的会话序号（taskId → boundary seq；-1 = 空前缀）。
   *  归属会话键经 taskHistoryKeys 查得：回退裁剪只动本会话条目（分支会话回退不误删源会话锚点） */
  taskAnchors: Map<string, number>
  /** fork 回退：已投递消息的锚点（台账 id → { dsh 消息标识, 会话键 }；条目认领出账后仍可回退定位）。
   *  会话键供回退裁剪按会话过滤（分支不再裁剪源会话锚点） */
  messageAnchors: Map<string, { dshMessageId: string; historyKey: string }>
  /** fork 回退/分支：下一次建会话要消费的种子（historyKey → { 新持久键, 官方 buildForkSeed 产物, 原始前缀事件 }）。
   *  就地回退登记到本会话键，分支登记到新会话键；events 是链式回退的锚点解析源：
   *  回退后旧会话句柄即销毁，再回退只能读这里的前缀（官方 fork 语义：种子带 end-seed 标记，
   *  不可对种子二次 fork，必须以原始前缀重建）。空前缀（-1）时两者均为空数组。 */
  slotForks: Map<string, { persistKey: string; seed: readonly SessionEvent[]; events: readonly SessionEvent[] }>
  /** 空闲保留的最近会话句柄（historyKey → session）：fork 回退要读内存日志，
   *  下一任务建会话（resume 同 id 拒绝存活 Agent）与窗口关闭前必须先释放 */
  retainedSessions: Map<string, DshSession>
  /** goal 自动续行轮的宿主观察者（historyKey → 订阅）：保留句柄上的官方续行轮必须包成
   *  可见任务（流式上屏 / 可中止 / 文件变更归属 / 审批卡有主），否则整轮输出静默丢失。
   *  宿主自建对话任务开始前必须先撤掉它，避免两个写入方抢同一会话。 */
  goalWatches: Map<string, GoalRoundWatch>
  /** 上下文轮换（切换代理/新建会话）在途：非空表示正在冲刷并销毁空闲保留句柄。
   *  建任务与读会话句柄的入口（chat/fork/命令面）先 await 它——轮换的异步收尾期间
   *  不得落位新任务（见 rotateContext 注释） */
  rotating: Promise<void> | null
  /** 单会话 fork 在途（historyKey 集合）：fork 的读日志/销毁旧句柄跨越多个 await，
   *  期间同键 chat 若直接占位会拿到一份不含新轮次的种子（回退+立即发送 = 消息悄悄丢失）。 */
  forkingKeys: Set<string>
  cwd?: string
  closing: boolean
}

interface ChatRequestData {
  agentId: string
  text: string
  sessionId?: string
  /** 小说域任务级选择快照；全局助手保留旧的 userContextFiles 语义。 */
  selection?: TaskReadSelection
  userContextFiles?: string[]
  selectedText?: string
  selectionRange?: SelectionRange
  actionType?: string
  sourcePath?: string
  floating?: boolean
  /** 本轮临时模型（'provider:model' 完整引用）：透给 createDshSession 的 modelOverride，
   *  缺省走代理绑定/全局默认的生效逻辑；持久会话键不变，换模型续聊历史不断 */
  modelId?: string
  /** 本轮临时思考变体（pi-ai 档位 id / 'off' / 'auto'）：透给 createDshSession，
   *  优先级高于绑定级与目录默认档；不落盘（一次临时调整不改持久默认） */
  thinkingLevel?: string
  /** 批量生成目标文件列表：逐文件进度推送与 AI mask 的依据（与 sourcePath 单文件路径互斥使用） */
  batchTargets?: Array<{ path: string }>
  /** 跨代理上下文接力：本会话切换过代理身份时首轮携带上轮对话文字稿 */
  handoff?: { fromAgentId: string; text: string }
  /** 运行中发送的投递方式：缺省 steer（插话）；queue=排队 */
  delivery?: PendingDelivery
}

/** 待送达消息条目：id 是渲染层待送达条目标识（不等同任何任务 id），
 *  dshMessageId 是投进官方 inbox 的消息标识（撤回/改投递/认领匹配用，未投递时缺省）。
 *  ownerTaskId 标记当前宿主任务，'' = 已停放（等下一次正常收尾或用户提升） */
interface PendingMessage {
  id: string
  historyKey: string
  ownerTaskId: string
  delivery: PendingDelivery
  text: string
  /** 原请求数据（提升为独立任务/后继任务重放：代理、会话与选择票据基线） */
  data: ChatRequestData
  dshMessageId?: string
}

/** goal 自动续行轮的宿主观察者。
 *
 *  背景：官方 `dsh-goal-round-driver` 通过 `agent.followup()` 在同会话里自己续行，
 *  轮次与该会话的普通对话共用同一 Agent。不挂观察者时，这些轮次既不上屏、也不能被中止，
 *  写入还会沿用上一个任务的 taskId（变更徽章全堆在旧消息上）。
 *
 *  做法：把保留句柄上的官方轮次包成一个**可见任务**——每轮合成独立 taskId
 *  （`<goalTaskPrefix><historyKey>:<round>`），复用与 runChat 相同的事件转发口径，
 *  任务位 / 中止控制器 / 文件变更记账全部按该 taskId 登记，渲染层即按普通助手消息渲染。
 *
 *  生命周期：仅在保留句柄期间存活；宿主自建对话任务前必须先 `stop()`（撤掉观察者），
 *  否则同一个 Agent 会有两条车道同时转发与写盘。 */
interface GoalRoundWatch {
  stop: () => void
}
export class SessionManager {
  private sessions = new Map<string, SessionState>()
  /** 有在途任务时删除的历史会话（novelId → sessionIds）：任务收口后补剪，避免「UI 已删、产物永留」 */
  private pendingSessionDiscards = new Map<string, Set<string>>()

  constructor(private windowManager: WindowManager) {
    windowManager.onNovelWindowClosed(novelId => this.dispose(novelId))
  }


  // ────────────────────────────────────────────────────────────────────
  // 会话状态
  // ────────────────────────────────────────────────────────────────────

  /** 会话状态准入（全入口唯一建态点）。cwd 缺席只允许发生在「state 已存在」时——
   *  建态入口（chat/fork/命令槽/切代理/新会话）都先经幽灵防御确保 cwd 在场，
   *  不再有「无 cwd 的幽灵 state 靠后续调用补齐」的迟到路径（旧补齐分支已随该路径删除）。 */
  private getOrCreateState(novelId: string, cwd?: string): SessionState {
    let state = this.sessions.get(novelId)
    if (!state) {
      const created: SessionState = {
        novelId,
        currentAgent: null,
        sessionAgents: new Map(),
        liveSessions: new Map(),
        finalizingSessions: new Set(),
        taskHistoryKeys: new Map(),
        activeTaskIds: new Set(),
        taskControllers: new Map(),
        taskAbortSessions: new Map(),
        writeTaskRefs: new Map(),
        pendingMessages: [],
        fileChanges: new Map(),
        activePersistKeys: new Map(),
        persistKeyAgent: new Map(),
        persistLedgerLoaded: false,
        persistLedgerLoading: null,
        taskAnchors: new Map(),
        messageAnchors: new Map(),
        slotForks: new Map(),
        retainedSessions: new Map(),
        goalWatches: new Map(),
        rotating: null,
        forkingKeys: new Set(),
        cwd,
        closing: false,
      }
      this.sessions.set(novelId, created)
      state = created
    }
    return state
  }

  /** sourcePath 与 batchTargets 统一收口为 POSIX 工作空间相对路径。 */
  private normalizeAndValidateTargetPaths(cwd: string, data: ChatRequestData): void {
    const normalizeOne = (raw: unknown, label: string): string => {
      if (!isSafeRelativePath(raw)) {
        writeLog('warn', 'agent', `chat_target_path_rejected kind=${label} reason=unsafe_relative_path value=${String(raw)}`)
        throw new Error(`${label} 必须是工作空间内的相对路径`)
      }
      try {
        return validatePath(cwd, raw).normalizedRel
      } catch (error) {
        // 生产小说窗口的 cwd 恒存在；不存在只可能来自纯内存调度/测试替身。词法相对路径已完成
        // 严格拒绝，realpath 围栏在该场景无根可解析，保留 POSIX 归一后继续。
        if (canUseVirtualCwd(cwd)) return raw.replace(/\\/g, '/')
        writeLog('warn', 'agent', `chat_target_path_rejected kind=${label} path=${raw} reason=${describeError(error)}`)
        throw new Error('目标路径越出当前工作空间或包含不安全链接')
      }
    }
    if (data.sourcePath !== undefined) data.sourcePath = normalizeOne(data.sourcePath, 'sourcePath')
    if (data.batchTargets !== undefined) {
      if (!Array.isArray(data.batchTargets)) throw new Error('批量目标格式无效')
      data.batchTargets = data.batchTargets.map((target, index) => {
        if (!target || typeof target !== 'object') throw new Error('批量目标格式无效')
        return { ...target, path: normalizeOne(target.path, `batchTargets[${index}]`) }
      })
    }
  }

  // ────────────────────────────────────────────────────────────────────

  /** 待送达入账（运行中 chat 的插话/排队分支）：宿主任务在途且其会话键正是本会话键时入账并投官方 inbox。
   *  steer=插话（next-step：当前步骤收尾后的下一个步骤立即送达，不打断在途生成）；
   *  queue=排队（next-turn：当前轮收尾后由同一驱动器逐条送达）。
   *
   *  建会话窗口：chat() 同步登记任务后 runChat 才异步建 dsh 会话，两者之间到达的消息先入账，
   *  由 runChat 在登记存活会话后经 reconcilePending 补投，消除「连续两次 Enter 第二条被互斥拒绝」的竞态。 */
  /** 运行中可投递待送达消息的会话句柄：存活会话或空闲保留句柄（goal 续行轮跑在保留句柄上，
   *  不属于 liveSessions）。收尾窗口返回 undefined，由台账收尾路径兜底。 */
  private deliverableSession(state: SessionState, historyKey: string): DshSession | undefined {
    if (state.finalizingSessions.has(historyKey)) return undefined
    return state.liveSessions.get(historyKey) ?? state.retainedSessions.get(historyKey)
  }

  private enqueuePending(novelId: string, state: SessionState, historyKey: string, data: ChatRequestData): AgentTurnResponse {
    const ownerTaskId = [...state.activeTaskIds].find(id => state.taskHistoryKeys.get(id) === historyKey)
    const controller = ownerTaskId ? state.taskControllers.get(ownerTaskId) : undefined
    if (!ownerTaskId || !controller || controller.signal.aborted || state.closing) {
      throw new Error(C().uiMessages.aiMutexBusy)
    }
    if (state.pendingMessages.length >= C().limits.maxPendingMessages) {
      throw new Error(C().uiMessages.pendingQueueFull)
    }
    // 待送达消息的可用动作面与普通对话轮一致（直写落盘），但内容改写、批量与临时模型覆盖
    // 绑定宿主轮的会话状态，逐轮重放会污染基线：非纯文本请求退回互斥拒绝，由用户在本轮结束后重发
    const contentMutation = isContentMutationRequest(data.sourcePath, data.actionType)
    if (contentMutation || data.batchTargets?.length || data.modelId) {
      throw new Error(C().uiMessages.pendingNeedsIdle)
    }
    const delivery: PendingDelivery = data.delivery ?? 'steer'
    const id = makeTaskId('pending')
    const entry: PendingMessage = {
      id,
      historyKey,
      ownerTaskId,
      delivery,
      text: data.text,
      data: { ...data, delivery: undefined },
    }
    state.pendingMessages.push(entry)
    // 收尾窗口（prompt 已结算、会话即将退订/销毁）不直接投递：订阅已/将退订，
    // 投出去的轮次事件没人接收，收尾还会把同一台账条目当「未送达」再续跑一次
    const session = this.deliverableSession(state, historyKey)
    if (session) {
      try {
        entry.dshMessageId = this.deliverPendingEntry(state, session, entry)
      } catch (err) {
        state.pendingMessages.pop()
        throw new Error(`待送达消息投递失败：${describeError(err)}`)
      }
    }
    writeLog('info', 'agent', `chat_pending_admitted novel=${novelId} owner=${ownerTaskId} pending=${id} delivery=${delivery} depth=${state.pendingMessages.length} delivered=${Boolean(session)} chars=${data.text.length}`)
    console.log(`[agent:chat] pending admitted ownerTaskId=${ownerTaskId} pendingId=${id} delivery=${delivery} depth=${state.pendingMessages.length} delivered=${Boolean(session)}`)
    return { kind: 'chat', taskId: id, accepted: true, pending: delivery }
  }

  /** 投递一条待送达消息进官方 inbox：按投递方式选择边界，返回 dsh 消息标识（撤回/改投递/认领匹配用）。
   *  同时登记回退锚点映射（台账 id → dsh 消息标识 + 会话键）：条目被认领出账后仍可按消息定位日志序号，
   *  会话键供回退裁剪按会话过滤 */
  private deliverPendingEntry(state: SessionState, session: DshSession, entry: PendingMessage): string {
    entry.dshMessageId = entry.delivery === 'steer' ? session.steer(entry.text) : session.followup(entry.text)
    state.messageAnchors.set(entry.id, { dshMessageId: entry.dshMessageId, historyKey: entry.historyKey })
    return entry.dshMessageId
  }

  /** 建会话后补投与对账：把建会话窗口内入账、以及中止/失败后停放或改投递方式的待送达消息按当前意图
   *  投进官方 inbox；同时清掉 inbox 里已无台账对应（撤回/轮换/提升为任务输入后）的残留消息。 */
  private reconcilePending(state: SessionState, session: DshSession, taskId: string, historyKey: string): void {
    const inbox = session.pending()
    const inboxIds = new Set([...inbox.nextStep, ...inbox.nextTurn].map(item => item.id))
    // 本轮宿主消息此时可能仍在 inbox 里等驱动认领（prompt() 同步入队、认领在后续微任务）：
    // 它是本轮输入而非「无台账对应的残留」，移除会让整轮没有用户消息（空跑一轮）。
    const hostMessageId = session.promptMessageId?.()
    for (const entry of state.pendingMessages) {
      if (entry.historyKey !== historyKey) continue
      // 仍属别的在途任务的条目不越权接管；停放（''）、属主已收尾与本次任务自身的条目一律回归本次任务
      if (entry.ownerTaskId !== '' && entry.ownerTaskId !== taskId && state.activeTaskIds.has(entry.ownerTaskId)) continue
      entry.ownerTaskId = taskId
      if (entry.dshMessageId && inboxIds.has(entry.dshMessageId)) continue
      entry.dshMessageId = undefined
      try {
        this.deliverPendingEntry(state, session, entry)
      } catch (err) {
        writeLog('warn', 'agent', `pending_redeliver_failed pending=${entry.id}: ${describeError(err)}`)
      }
    }
    const byId = new Map<string, PendingMessage>()
    for (const entry of state.pendingMessages) {
      if (entry.dshMessageId) byId.set(entry.dshMessageId, entry)
    }
    // 投递方式与台账不符（停摆期间被改过）或台账已无对应（撤回/提升为任务输入）的消息一律移除；
    // 本轮宿主消息豁免（见上）
    for (const item of inbox.nextStep) {
      if (item.id === hostMessageId) continue
      if (byId.get(item.id)?.delivery === 'steer') continue
      session.removePending(item.id)
    }
    for (const item of inbox.nextTurn) {
      if (item.id === hostMessageId) continue
      if (byId.get(item.id)?.delivery === 'queue') continue
      session.removePending(item.id)
    }
  }

  // ────────────────────────────────────────────────────────────────────
  // IPC 入口
  // ────────────────────────────────────────────────────────────────────

  async chat(novelId: string, data: ChatRequestData): Promise<AgentTurnResponse> {
    const cwd = this.windowManager.getNovelCwd(novelId)
    if (!cwd) throw new Error('小说窗口未打开')
    // 任何目标路径先完成词法相对路径与 realpath 围栏校验，再进入上下文推导与写车道。
    // 尤其阻断 `正文/卷名/../../...` 经路径分段扩大目录扫描根的形态。
    this.normalizeAndValidateTargetPaths(cwd, data)
    if (novelId !== C().globalAssistant.sessionId && data.userContextFiles?.length) {
      throw new Error('上下文文件必须通过选择票据提交')
    }
    const state = this.getOrCreateState(novelId, cwd)
    const historyKey = data.sessionId || `${C().paths.agentSessionPrefix}${data.agentId}`
    // fork 在途（回退/分支正在读日志、销毁旧句柄）：同键新消息不得占位。否则它会以旧会话
    // 建任务，随后 fork 安装种子时把这一轮整个丢掉（渲染层气泡还在，模型上下文里没有）。
    if (state.forkingKeys.has(historyKey)) throw new Error(C().uiMessages.forkBusy)
    // 已有任务运行中：同一会话的补充消息排队（官方 dsh inbox 语义，当前轮收尾后逐轮消费）；
    // 不同会话键（浮窗/一致性/批量/改写）或任务已中止时仍按互斥拒绝
    if (state.activeTaskIds.size > 0) {
      return this.enqueuePending(novelId, state, historyKey, data)
    }
    // TOCTOU 收口：互斥检查与占位登记之间不得有 await，否则并发 chat() 可双任务并行——
    // 先同步占位登记（taskId + controller + 会话键），后续任一失败分支都释放占位
    const taskId = makeTaskId('task')
    state.activeTaskIds.add(taskId)
    const controller = new AbortController()
    state.taskControllers.set(taskId, controller)
    state.taskHistoryKeys.set(taskId, historyKey)
    // 导入已改为宿主侧无人值守流水线（import-staging 的 in-flight 登记），对话轮不再承载导入门禁
    console.log(`[agent:chat] taskId=${taskId} agentId=${data.agentId} actionType=${data.actionType ?? 'none'} floating=${data.floating ?? false} text="${data.text.slice(0, 60)}"`)
    // 建任务失败（票据物化等）必须把身份回滚到发起前：否则会话被「静默切代理」，
    // 后续无参 newSession/命令面会按一个从未成功启动过的身份解析持久键与工具面。
    const previousAgent = state.currentAgent
    const previousSessionAgent = data.sessionId ? state.sessionAgents.get(data.sessionId) : undefined
    state.currentAgent = data.agentId
    if (data.sessionId) state.sessionAgents.set(data.sessionId, data.agentId)
    // 上下文轮换（切换代理/新建会话）的异步收尾（冲刷并销毁空闲保留句柄）完成前不建会话。
    // 占位必须**先于**这次等待：轮换的同步清理段与占位是两个互斥的同步块——轮换先到则它已清理完
    //（state.rotating 非空，占位不会被抹掉），占位先到则轮换的忙判定按 task_running 拒绝；
    // 若反过来「先等轮换、后占位」，等待期间到达的轮换仍可能整体跑完并把占位抹掉（见 rotateContext）。
    // 等待本身只为旧句柄释放：否则建会话 resume/create 撞 SessionAlreadyOwned 或撞上半销毁句柄。
    await this.settleRotation(state)
    // 宿主自建任务开始前先撤 goal 续行轮观察者：保留句柄即将被 runChat 的 disposeRetainedEntry 释放，
    // 观察者若仍在，释放触发的取消会被它当成一轮 aborted 投帧（同会话出现幽灵气泡），
    // 且新任务与观察者会同时向渲染层转发同一 Agent 的事件。
    this.stopGoalRoundWatch(state, historyKey)

    // 批量生成：已落盘目标集合由 chat() 持有并传入 runChat——失败/中止兜底帧需按实际落盘区分 done/error
    const batchWrittenPaths = new Set<string>()
    let readGrant: TaskReadGrant | undefined
    // 票据物化整段兜底：占位已登记，任一分支抛出都必须释放——否则该小说的互斥位被永久占用，
    // 此后所有对话都被判成「AI 忙」，只有重启能恢复（异步分支同样有 IO，不能靠注释保证不抛）
    try {
      if (data.selection) {
        readGrant = createTaskReadGrant(taskId, data.selection)
      } else if (novelId === C().globalAssistant.sessionId && data.userContextFiles?.length) {
        // 列表窗无选择票据链（用户挂载的绝对路径即授权来源）：把挂载路径物化成同款任务级 grant，
        // 读取面与小说窗口一致。物化对失效挂载逐条跳过，外部参考缺失只是上下文少一块
        readGrant = await createMountedSelectionGrant(taskId, novelId, cwd, data.userContextFiles)
      }
    } catch (error) {
      state.activeTaskIds.delete(taskId)
      state.taskControllers.delete(taskId)
      state.taskHistoryKeys.delete(taskId)
      state.currentAgent = previousAgent
      if (data.sessionId) {
        if (previousSessionAgent === undefined) state.sessionAgents.delete(data.sessionId)
        else state.sessionAgents.set(data.sessionId, previousSessionAgent)
      }
      throw error
    }
    void this.runChat(novelId, cwd, taskId, state, data, controller, batchWrittenPaths, readGrant).catch(async error => {
      logAgentError(`chat_run_failed novel=${novelId} task=${taskId}`, error)
      const aborted = controller.signal.aborted
      if (data.batchTargets?.length) {
        // 中止/失败也推送 settled 进度，渲染层批量运行态不悬空；
        // 未落盘目标标 error、已落盘标 done（settled=true 且未落盘一律 error）。
        this.forward(novelId, C().ipcChannels.AGENT_BATCH_PROGRESS, this.buildBatchProgress(taskId, data.batchTargets, batchWrittenPaths, undefined, true))
      }
      // 终态边界：释放任务位与投帧的先后由 finishTask 统一保证（见其注释）
      this.finishTask(novelId, taskId, aborted
        ? { channel: C().ipcChannels.AGENT_DONE, payload: { taskId, finishReason: 'aborted' } }
        : { channel: C().ipcChannels.AGENT_ERROR, payload: { taskId, error: toAgentError(error) } }, aborted ? 'aborted' : 'error')
    })
    return { kind: 'chat', taskId, accepted: true }
  }

  // EP-003 agent:switch（D11：切换代理开新对话）
  // 只轮换对话上下文（渲染层换会话标识 + 旧会话沉淀进历史，可随时切回继续）；
  // 任务在途时拒绝：同持久会话并行会让在途轮次的流式事件与新身份争同一份 dsh 上下文
  async switchAgent(novelId: string, agentId: string, sessionId?: string): Promise<AgentSwitchResponse> {
    // 窗口/后台 cwd 都不在场且 state 已销毁：迟到的切换 IPC 不得经 getOrCreateState 重建幽灵 state
    // 永久滞留（与 abort/discardSessions 同口径；cwd 在场但 state 未建属合法首切，照旧建路）。
    // closing state = 窗口正在收尾：对它轮换上下文同样拒绝
    const existing = this.sessions.get(novelId)
    if (existing?.closing || (!existing && !this.windowManager.getNovelCwd(novelId))) throw new Error('小说窗口未打开')
    const state = this.getOrCreateState(novelId, this.windowManager.getNovelCwd(novelId) ?? undefined)
    // 并发轮换串行化：等上一轮收尾后再裁决空闲，两次切换不得交错清理同一份上下文
    await this.settleRotation(state)
    if (state.activeTaskIds.size > 0) {
      return { agentId, switched: false, reason: 'task_running' }
    }
    // 调用方给出的会话键：只清这一条对话的待送达消息。缺省（旧调用）：退回全量清退，
    // 生产入口一律传 sessionId（浮窗/一致性等其它会话键的停放消息不受主栏切换影响）。
    const purgeKey = sessionId?.trim() ?? ''
    // 切换代理即轮换对话上下文：旧会话的待送达消息一并清退（续投到新身份会让消息归属漂移）；
    // fork 回退锚点/种子与空闲保留句柄属旧上下文，一并作废（保留句柄不释放会挡住后续 resume）
    await this.rotateContext(state, () => {
      this.purgePending(novelId, state, entry => purgeKey === '' || entry.historyKey === purgeKey, 'switch-agent')
      state.slotForks.clear()
      state.taskAnchors.clear()
      state.messageAnchors.clear()
      // 锚点作废后其归属会话键一并摘除（收尾后的任务映射只为锚点归属而保留）
      state.taskHistoryKeys.clear()
      state.currentAgent = agentId
    })
    writeLog('info', 'agent', `session_switch_agent novelId=${novelId} agentId=${agentId}`)
    return { agentId, switched: true }
  }

  /** AGENT_NEW_SESSION：轮换会话标识的唯一后端闸门。**不再删除任何 dsh 持久会话产物**——
   *  「新建会话」把当前对话沉淀为历史条目（可切回续聊），上下文产物是该条目的续聊凭据，
   *  真正的删除发生在历史条目被删除/清空/容量淘汰时（clearSession/discardSessions）。
   *  保留的唯一职责是任务在途闸门：渲染层拿到 rotated=false 即保留原标识，不制造双身份。 */
  async newSession(novelId: string, agentId?: string, sessionId?: string): Promise<{ agentId: string | null; rotated: boolean; reason?: string }> {
    // 与 switchAgent 同口径：窗口已关且 state 已销毁时不得经 getOrCreateState 重建幽灵 state，
    // closing state（窗口正在收尾）同样拒绝轮换
    const existing = this.sessions.get(novelId)
    if (existing?.closing || (!existing && !this.windowManager.getNovelCwd(novelId))) throw new Error('小说窗口未打开')
    const state = this.getOrCreateState(novelId, this.windowManager.getNovelCwd(novelId) ?? undefined)
    // 与本轮轮换串行：目标代理取串行后的当前身份，不受上一轮清理中的临时态影响
    await this.settleRotation(state)
    const targetAgent = agentId ?? state.currentAgent ?? null
    if (state.activeTaskIds.size > 0) return { agentId: targetAgent, rotated: false, reason: 'task_running' }
    // 同 switchAgent：只清本次轮换的那条对话；缺省保留旧的全量清退语义供无会话键的调用方使用
    const purgeKey = sessionId?.trim() ?? ''
    // 新会话即新上下文：旧会话的待送达消息在此清退，不会续投到新会话；
    // fork 回退种子/锚点与空闲保留句柄同样作废
    await this.rotateContext(state, () => {
      this.purgePending(novelId, state, entry => purgeKey === '' || entry.historyKey === purgeKey, 'new-session')
      state.slotForks.clear()
      state.taskAnchors.clear()
      state.messageAnchors.clear()
      // 锚点作废后其归属会话键一并摘除（收尾后的任务映射只为锚点归属而保留）
      state.taskHistoryKeys.clear()
    })
    writeLog('info', 'agent', `session_rotate novelId=${novelId} agentId=${targetAgent ?? 'none'}`)
    return { agentId: targetAgent, rotated: true }
  }

  /**
   * AGENT_FORK_SESSION：消息操作族（回退/编辑/重新生成/分支）共用的 fork 入口（官方 session fork 语义的宿主封装）。
   * 两种落点（由 targetSessionId 决定）：
   * ①就地回退（缺省）：目标消息之前的日志序号为新会话种子，本会话键的下一次建会话消费它；
   *   渲染层随即将本地对话截断到该点（后续历史消失）。目标消息是日志首条事件时得到空前缀
   *   （boundary=-1，效果等同重置会话——首条消息的编辑/重新生成/回退落点）。
   * ②在新对话中分支（targetSessionId ≠ 源键）：种子登记到新会话键名下，源会话原样保留
   *   （不销毁句柄、不清待送达、不裁剪锚点）——原对话留在历史里可随时切回。
   * 空闲必需：在途任务期间 fork 会与流式事件争同一份会话。不动磁盘旧日志（旧上下文保留到历史条目被删）。
   */
  async forkSession(novelId: string, payload: { sessionId?: string; targetId?: string; targetSessionId?: string }): Promise<{ success: true; boundary: number }> {
    const cwd = this.windowManager.getNovelCwd(novelId)
    if (!cwd) throw new Error('小说窗口未打开')
    const state = this.getOrCreateState(novelId, cwd)
    // 轮换在途时不得读会话句柄：旧的保留句柄正在销毁（fork 读到半销毁会话会得到残缺日志）
    await this.settleRotation(state)
    const historyKey = payload.sessionId?.trim() || `${C().paths.agentSessionPrefix}${state.currentAgent ?? ''}`
    // 同键 fork 单飞：从占位到种子安装跨越多个 await，期间 chat 若占位会拿到不含新轮次的种子。
    // 同步登记，先于任何 await（调用方拿到 rejecting promise 之前状态已可见）。
    if (state.forkingKeys.has(historyKey)) throw new Error(C().uiMessages.forkBusy)
    state.forkingKeys.add(historyKey)
    try {
      return await this.forkSessionLocked(novelId, state, historyKey, payload)
    } finally {
      state.forkingKeys.delete(historyKey)
    }
  }

  /** fork 主体（调用方已持有 historyKey 单飞占位）。 */
  private async forkSessionLocked(
    novelId: string,
    state: SessionState,
    historyKey: string,
    payload: { sessionId?: string; targetId?: string; targetSessionId?: string },
  ): Promise<{ success: true; boundary: number }> {
    await this.ensurePersistLedger(state)
    // 忙判定按会话键收窄：同一小说的流水线/批量/浮窗任务与右栏对话共用 state，
    // 旧口径「本小说有任何在途任务即拒绝」会让右栏明明空闲也报「会话仍在生成」，
    // 且与渲染层 hasActiveChat 口径不一致（同一次点击两侧给出不同理由）。
    if (this.sessionHasActiveTask(state, historyKey)) throw new Error(C().uiMessages.forkBusy)
    const targetId = payload.targetId?.trim()
    if (!targetId) throw new Error(C().uiMessages.forkNoTarget)
    // 分支落点：目标会话键与源不同才走分支（缺省/相同 = 就地回退）
    const branchKey = payload.targetSessionId?.trim()
    const branching = Boolean(branchKey) && branchKey !== historyKey
    // 回退读内存日志，两个来源按优先级取：
    //  ① 存活/空闲保留句柄（任务刚收尾，日志最全）；
    //  ② 上一次回退留下的前缀事件（回退后旧句柄即销毁，链式回退据此继续切）。
    // 两者都没有 = 本会话尚无模型上下文（新建会话后没说过话 / 仅限渲染层可见转录）。
    const session = state.retainedSessions.get(historyKey) ?? state.liveSessions.get(historyKey)
    const slot = state.slotForks.get(historyKey)
    const source = session
      ? { kind: 'session' as const, session }
      : slot
        ? { kind: 'prefix' as const, events: slot.events }
        : null
    if (!source) {
      writeLog('warn', 'agent', `fork_session_missing novel=${novelId} key=${historyKey} payloadSession=${String(payload.sessionId)} retained=[${[...state.retainedSessions.keys()].join('|')}] live=[${[...state.liveSessions.keys()].join('|')}] slots=[${[...state.slotForks.keys()].join('|')}]`)
      throw new Error(C().uiMessages.forkNoHistory)
    }
    const length = source.kind === 'session' ? source.session.sessionSeq() : source.events.length
    const boundary = this.resolveRewindBoundary(state, source, targetId)
    if (boundary === null) {
      // 边界缺失的完整现场留痕（锚点表规模 + 会话长度）：排查「明明刚说过话却无可回退」必需
      writeLog('warn', 'agent', `fork_boundary_missing novel=${novelId} key=${historyKey} target=${targetId} taskAnchors=${state.taskAnchors.size} messageAnchors=${state.messageAnchors.size} len=${length}`)
      throw new Error(C().uiMessages.forkNoHistory)
    }
    // 空前缀（boundary=-1）：目标消息就是日志首条事件（首条消息的回退/编辑/重新生成 = 重置会话）。
    // 官方 buildForkSeed 不接受 -1，这里直接给空的种子与前缀——效果与「新会话」相同，
    // 仍经 slotForks 铸新持久键（旧持久会话不被 resume，上下文不会复活）。
    // 前缀与种子同源生成：种子供建会话（官方 end-seed 标记），前缀供下一次回退定位锚点。
    // 必须在旧会话销毁**之前**取：dispose 会清空会话内部状态，事后读不到日志
    const events = boundary < 0 ? [] : source.kind === 'session' ? source.session.snapshotPrefix(boundary) : source.events.slice(0, boundary + 1)
    const seed = boundary < 0
      ? []
      : source.kind === 'session'
        ? source.session.forkSeedThrough(boundary)
        : await buildForkSeedFrom(source.events, boundary)
    const forkPersistKey = `${persistentSessionId(novelId, branching ? (branchKey as string) : historyKey)}::fork-${Date.now().toString(36)}`
    if (branching) {
      // 分支：源会话、待送达台账与锚点表原样保留（原对话留在历史里，回退链路继续可用）；
      // 种子登记到新会话键名下，由新会话的首条消息消费（官方 fork 保留 [0, boundary] 前缀且序号连续）
      state.slotForks.set(branchKey as string, { persistKey: forkPersistKey, seed, events })
      writeLog('info', 'agent', `session_branch novel=${novelId} source=${historyKey} target=${branchKey as string} targetId=${targetId} boundary=${boundary} seedEvents=${seed.length}`)
      return { success: true, boundary }
    }
    // 就地回退：锚点按边界裁剪而非整表清空——官方 fork 保留 [0, boundary] 前缀且序号连续编址，
    // 故 ≤ boundary 的锚点在回退后的新会话里仍然有效（旧口径整体 clear 让回退只能用一次）；
    // 裁剪按会话键过滤：分支会话回退不得误删源会话的锚点（反之亦然）
    this.pruneForkAnchors(state, events, boundary, historyKey)
    // 旧会话句柄释放：同 persistentId 的 resume 拒绝存活 Agent，且回退后旧上下文不再续用。
    // 保留句柄走带簿记的释放（disposeRetainedEntry 同时摘除登记），避免同一句柄被拆两次
    if (session) {
      if (state.retainedSessions.get(historyKey) === session) {
        await disposeRetainedEntry(state, historyKey)
      } else {
        if (state.liveSessions.get(historyKey) === session) state.liveSessions.delete(historyKey)
        await session.dispose().catch((error: unknown) => {
          writeLog('warn', 'agent', `fork dispose old session failed key=${historyKey}: ${describeError(error)}`)
        })
      }
    }
    this.purgePending(novelId, state, entry => entry.historyKey === historyKey, C().uiMessages.forkPurgedPending)
    state.slotForks.set(historyKey, { persistKey: forkPersistKey, seed, events })
    writeLog('info', 'agent', `session_fork novel=${novelId} key=${historyKey} target=${targetId} boundary=${boundary} seedEvents=${seed.length} keptTaskAnchors=${state.taskAnchors.size} keptMessageAnchors=${state.messageAnchors.size}`)
    return { success: true, boundary }
  }

  /** 本会话键是否有在途任务（fork 忙判定的收窄口径：只挡同一条对话，不挡同小说的其它车道） */
  private sessionHasActiveTask(state: SessionState, historyKey: string): boolean {
    for (const taskId of state.activeTaskIds) {
      if (state.taskHistoryKeys.get(taskId) === historyKey) return true
    }
    return false
  }

  /** 同会话是否存在**非 goal 续行轮**的在途任务：命令面在允许 goal 轮并行时用它做互斥判据
   *  （goal 命令必须能在自动续行中执行——暂停/清除的意义就是叫停正在跑的这一轮） */
  private hasNonGoalActiveTask(state: SessionState, historyKey: string): boolean {
    for (const taskId of state.activeTaskIds) {
      if (state.taskHistoryKeys.get(taskId) !== historyKey) continue
      if (!taskId.startsWith(C().paths.goalTaskPrefix)) return true
    }
    return false
  }

  /** 回退边界裁决（null = 无可回退）：目标用户消息追加前的日志序号。
   *  台账消息经 dsh 消息标识定位（消息锚点优先），任务首条消息用任务锚点；
   *  消息就是日志首条事件时得到 -1 = 空前缀，效果等同重置会话——首条消息的回退/编辑/重新生成落点。
   *  一律做上下界校验：锚点非法或陈旧（≥ 当前长度）时官方 buildForkSeed 会抛内部中文异常，
   *  必须在此收敛为「无可回退」，由渲染层按业务文案提示。 */
  private resolveRewindBoundary(
    state: SessionState,
    source: { kind: 'session'; session: DshSession } | { kind: 'prefix'; events: readonly SessionEvent[] },
    targetId: string,
  ): number | null {
    const length = source.kind === 'session' ? source.session.sessionSeq() : source.events.length
    // 「之前」前缀边界多接受 -1：目标消息之前没有事件时是合法空前缀（重置），
    // 其余规则与普通上界校验相同（非法/陈旧锚点一律 null）
    const prefix = (seq: number | undefined): number | null =>
      seq !== undefined && Number.isInteger(seq) && seq >= -1 && seq < length ? seq : null
    // 台账消息（插话/排队/送达物化）优先按 dsh 消息标识在日志里精确定位；
    // 定位不到（消息还在 inbox 未成为日志事件）时按任务锚点回退到该任务首条消息之前
    const messageAnchor = state.messageAnchors.get(targetId)
    if (messageAnchor !== undefined) {
      const seq = source.kind === 'session'
        ? source.session.anchorSeqOfUserMessage(messageAnchor.dshMessageId)
        : anchorSeqInEvents(source.events, messageAnchor.dshMessageId)
      // seq - 1 = 该用户消息之前的最后一个事件；seq 为 0 时前缀为空（-1）
      if (seq !== undefined) return prefix(seq - 1)
    }
    return prefix(state.taskAnchors.get(targetId))
  }

  /** 回退后按边界裁剪锚点表：≤ boundary 的锚点在新会话里序号不变（官方种子自 boundary+1 续编），
   *  继续可用；> boundary 的锚点指向已被回退掉的日志段，一并摘除。
   *  裁剪**按会话键过滤**（D11）：只动本会话的条目，分支会话回退不得误删源会话锚点（反之亦然）。
   *  入参 events 是回退保留下来的 [0, boundary] 前缀：台账锚点在其中定位不到即已被回退掉。 */
  private pruneForkAnchors(state: SessionState, events: readonly SessionEvent[], boundary: number, historyKey: string): void {
    for (const [taskId, seq] of [...state.taskAnchors]) {
      const owner = state.taskHistoryKeys.get(taskId)
      if (owner !== undefined && owner !== historyKey) continue
      // 归属缺失（防御态）：按本会话处理并留痕——宁可摘掉可疑锚点，也不留一条必然失败的入口
      if (owner === undefined) {
        writeLog('warn', 'agent', `fork_anchor_owner_missing task=${taskId} key=${historyKey} boundary=${boundary}`)
      }
      // 空前缀重置（-1 = 本会话锚点全部作废）或锚点指向已被回退掉的日志段：一并摘除；
      // 有锚点的任务在收尾时保留了会话键映射（见 cleanupTask），锚点被摘即一并清理归属
      if (boundary < 0 || seq > boundary) {
        state.taskAnchors.delete(taskId)
        state.taskHistoryKeys.delete(taskId)
      }
    }
    for (const [pendingId, anchor] of [...state.messageAnchors]) {
      // 别的会话的台账锚点原样保留（分支源会话的待送达/已投递消息仍可回退）
      if (anchor.historyKey !== historyKey) continue
      // 定位不到（消息未进日志 / 已被回退掉）的锚点一律摘除：留着会让按钮可见却必然失败
      if (boundary < 0 || anchorSeqInEvents(events, anchor.dshMessageId) === undefined) state.messageAnchors.delete(pendingId)
    }
  }

  /** 释放全部空闲保留句柄（会话轮换/切换代理/历史销毁前调用） */
  private async disposeAllRetained(state: SessionState): Promise<void> {
    const keys = [...state.retainedSessions.keys()]
    for (const key of keys) await disposeRetainedEntry(state, key)
  }

  /** 等前置上下文轮换收尾（无轮换时一次微任务即返回）。
   *  while 而非 if：等待期间可能又起了一轮轮换，必须等到最后一轮收尾。 */
  private async settleRotation(state: SessionState): Promise<void> {
    while (state.rotating) await state.rotating
  }

  /**
   * 上下文轮换临界区（switchAgent/newSession 共用）：
   * 同步段一次做完全部上下文清理（清退待送达、作废 fork 种子与锚点、落定新身份），
   * 随后异步冲刷并销毁空闲保留句柄；全程经 state.rotating 对外可见。
   *
   * 为什么清理必须先于异步释放：旧口径「检查空闲 → await 销毁 → 清理」的异步窗口里到达的
   * chat() 会同步占位，随后清理面把刚登记的 taskHistoryKeys 抹掉（该会话的追问被判成别的会话、
   * 锚点归属丢失）、slotForks 被清（回退种子丢失）、currentAgent 被半路改写。
   * 现在清理与占位是两个互斥的同步块（谁先到谁生效，后到者看到对方的完整结果），
   * 只留一段「旧保留句柄尚未释放完」的异步尾巴；建任务（chat）同步占位后等这段尾巴收尾
   * 再建会话（否则撞 SessionAlreadyOwned / 半销毁句柄），fork 与命令面读句柄前同样先等。
   */
  private rotateContext(state: SessionState, reset: () => void): Promise<void> {
    reset()
    const rotating = this.disposeAllRetained(state)
    state.rotating = rotating
    return rotating.finally(() => {
      if (state.rotating === rotating) state.rotating = null
    })
  }

  /** 历史会话销毁（渲染层删除单条历史、清空历史、容量淘汰三条路径共用）：
   *  修剪 dsh 持久会话产物并逐键推送 AGENT_SESSION_PRUNED。
   *  当前会话不在删除面内（渲染层负责排除），传入当前键只做清理不留历史断裂。 */
  async discardSessions(novelId: string, sessionIds: readonly string[]): Promise<{ discarded: string[] }> {
    const keys = [...new Set(sessionIds.map(key => key.trim()).filter(Boolean))]
    if (keys.length === 0) return { discarded: [] }
    // 只查已存在的 state：窗口关闭后迟到的历史删除不得经 getOrCreateState 重建幽灵 state 永久滞留。
    // 内存登记为空（应用重启后）时产物仍在磁盘，仍须修剪，否则删除历史后模型上下文经 resume 复活
    const state = this.sessions.get(novelId)
    if (state) await this.ensurePersistLedger(state)
    if (state && state.activeTaskIds.size > 0) {
      // 有任务在跑时不能删会话产物（在途轮次仍持有句柄），但渲染层已把历史条目删掉了：
      // 直接丢弃会让产物永久滞留。登记到待剪表，任务全部收口后补剪。
      const queued = this.pendingSessionDiscards.get(novelId) ?? new Set<string>()
      for (const key of keys) queued.add(key)
      this.pendingSessionDiscards.set(novelId, queued)
      writeLog('info', 'agent', `history_discard_deferred novel=${novelId} keys=${keys.length} activeTasks=${state.activeTaskIds.size}`)
      // 契约：discarded 只含本次真正销毁的键；延后补剪的键不得回给调用方（调用方据此释放挂载授权，
      // 在途任务仍有挂载依赖）。补剪由 pendingSessionDiscards 在任务收口后完成。
      return { discarded: [] }
    }
    // 被销毁会话的待送达消息一并清退：模型上下文已被修剪，续投会造成归属漂移
    if (state) this.purgePending(novelId, state, entry => keys.includes(entry.historyKey), 'history-discard')
    // cwd 三级解析：state 登记值 → 窗口登记值 → 工作空间根推导（窗口恰在本 IPC 在途时关闭/
    // 被销毁的竞态兜底）。没有第三级时磁盘产物无从定位，被删历史会经 resume 复活——那不可接受；
    // 推导失败（工作空间未初始化）才如实返回未修剪。小说目录名 = 小说 id（书号解耦契约），
    // 全局助手会话的 cwd 就是工作空间根本身。
    const cwd = state?.cwd ?? this.windowManager.getNovelCwd(novelId) ?? await this.resolveDiscardFallbackCwd(novelId)
    if (!cwd) {
      writeLog('warn', 'agent', `session_prune skipped novelId=${novelId} reason=history-discard keys=${keys.length}（工作空间未初始化，产物未修剪）`)
      return { discarded: [] }
    }
    await this.pruneSessionKeys(novelId, cwd, state, keys, 'history-discard')
    return { discarded: keys }
  }

  /** discardSessions 的 cwd 兜底：窗口/会话登记都不可用时按工作空间根推导产物定位。 */
  private async resolveDiscardFallbackCwd(novelId: string): Promise<string | undefined> {
    const root = await getWorkspaceRoot()
    if (!root) return undefined
    return novelId === C().globalAssistant.sessionId ? root : join(root, novelId)
  }

  /** 安全调用中止/dispose 回调：同步抛错就地捕获，异步拒绝经 .catch 留痕——
   *  Promise.resolve(fn()) 的 fn() 在包装前同步求值，同步抛错会逃逸 .catch 中断 for 循环
   *  （后续任务不被中止、删除被跳过）。单回调失败不阻断循环其余项。
   *  时序保持：fn() 同步求值 + .catch 同步挂载，与既有 Promise.resolve(fn()).catch 的微任务序一致
   *  （async IIFE 的 thenable 采纳会多两拍微任务，推迟留痕到调用方断言之后）。 */
  private invokeAbortCallbackSafely(fn: (() => unknown) | undefined, label: string): void {
    let result: unknown
    try {
      result = fn?.()
    } catch (err) {
      console.warn(`[agent] ${label}:`, err)
      return
    }
    void Promise.resolve(result).catch(err => console.warn(`[agent] ${label}:`, err))
  }

  // EP-004 agent:abort
  async abort(novelId: string, taskId?: string): Promise<{ aborted: boolean; taskIds: string[] }> {
    // 只查已存在的 state：窗口关闭后迟到的 abort 不得经 getOrCreateState 重建幽灵 state 永久滞留
    const state = this.sessions.get(novelId)
    if (!state) return { aborted: false, taskIds: [] }
    const candidates = taskId ? [taskId] : [...state.activeTaskIds]
    const aborted: string[] = []
    for (const id of candidates) {
      if (!state.activeTaskIds.has(id)) continue
      const controller = state.taskControllers.get(id)
      // 命令执行窗的合成占位无控制器（不可中止，也不虚报已中止）：跳过，如实回 aborted=false
      if (!controller) continue
      controller.abort()
      revokeTaskReadGrant(id, 'aborted')
      // 回调异常独立留痕，不影响其余任务；runChat finally 负责最终会话表项清理。
      this.invokeAbortCallbackSafely(state.taskAbortSessions.get(id), `中止会话回调失败 taskId=${id}`)
      // 互斥、live session 与任务表项全部保留到 runChat 的 finally：
      // session.dispose、持久化与终态事件完成前，同 historyKey 禁止启动新任务。
      writeLog('info', 'agent', `session_abort_requested novel=${novelId} task=${id}`)
      aborted.push(id)
    }
    return { aborted: aborted.length > 0, taskIds: aborted }
  }

  /** AGENT_COMMAND_RUN：存活会话查询（runChat 运行期间登记的 dsh 会话句柄）：
   *  命中则命令直接在存活会话上执行，未命中由调用方建临时会话 resume 持久上下文 */
  getLiveSession(novelId: string, sessionId: string): DshSession | undefined {
    return this.sessions.get(novelId)?.liveSessions.get(sessionId)
  }

  /** 命令面临时会话（/compact、/goal）：与 runChat 同口径装配完整身份、工具域与直写车道——
   *  缺 scope/onWrite 时模型看不到身份，goal 自动续行轮的所有工具调用都会以 EAGENT_SESSION 失败。 */
  async createCommandSession(input: {
    novelId: string
    sessionId: string
    cwd: string
    agentId: string
    persistentId: string
    sandboxMode: string
    onGoalChanged?: (goal: import('./dsh-runtime.js').GoalProjectionView | null) => void
  }): Promise<DshSession> {
    const root = await getWorkspaceRoot()
    if (!root) throw new Error('工作空间未初始化')
    const agentDir = join(root, INKMIND_DIR)
    const state = this.getOrCreateState(input.novelId, input.cwd)
    const persona = await buildAgentPersona(agentDir, input.agentId)
    const observations = new Map<string, string | null>()
    const taskId = makeTaskId('command')
    const writeTaskRef = { taskId }
    const writeLane = createSessionWriteLane({
      novelId: input.novelId,
      cwd: input.cwd,
      observations,
      taskIdRef: writeTaskRef,
      aborted: () => state.closing,
      onRecorded: (fileChange) => {
        const ownerTaskId = writeTaskRef.taskId
        state.fileChanges.set(ownerTaskId, [...(state.fileChanges.get(ownerTaskId) ?? []), fileChange])
        this.forward(input.novelId, C().ipcChannels.AGENT_FILE_CHANGE, fileChange)
      },
    })
    const { createDshSession } = await loadDshRuntime()
    const session = await createDshSession({
      agentDir,
      cwd: input.cwd,
      agentId: input.agentId,
      persistentId: input.persistentId,
      sandboxMode: input.sandboxMode,
      trackSandboxMode: false,
      scope: {
        novelId: input.novelId,
        sessionId: input.sessionId,
        taskId,
        hostSurface: input.novelId === C().globalAssistant.sessionId ? 'list' : 'novel',
      },
      domain: 'novel',
      persona,
      feature: resolveUsageFeature(input.novelId, input.sessionId, false),
      onWrite: writeLane.onWrite,
      onRead: writeLane.onRead,
      getWriteBaseline: writeLane.getWriteBaseline,
      onFileCommitted: writeLane.recordCommitted,
      ...(input.onGoalChanged ? { onGoalChanged: input.onGoalChanged } : {}),
    })
    // 建会话成功后才登记写入归属：构建失败不留下悬空引用
    state.writeTaskRefs.set(input.sessionId, writeTaskRef)
    return session
  }

  /** 命令面临时会话销毁后的写入归属清理（goal 成功的保留会话不调用，由 goal 观察者接管该引用） */
  releaseCommandSessionState(novelId: string, sessionId: string): void {
    const state = this.sessions.get(novelId)
    if (!state) return
    state.writeTaskRefs.delete(sessionId)
  }

  /** 当前有会话状态的小说 id（权限模式切换时据此把沙箱档位广播到全部会话） */
  activeNovelIds(): string[] {
    return [...this.sessions.keys()]
  }

  /**
   * 把权限模式对应的沙箱档位应用到该小说的**全部在册会话**（活会话、空闲保留句柄、
   * 以及后续新建会话——新建时由 createDshSession 按当前模式写入）。
   *
   * 为什么要打到每个会话：官方 `sandbox/mode` 是**逐会话**事件，而模式是工作空间级偏好，
   * 用户切换时未必知道哪个会话正在跑。这里按小说广播一次让已存在的会话都跟上；
   * 返回成功应用的数量（0 表示该小说还没有任何会话，下次建会话时自动生效）。
   */
  applySandboxModeToNovel(novelId: string, sandboxMode: string): number {
    const state = this.sessions.get(novelId)
    if (!state) return 0
    let applied = 0
    const seen = new Set<DshSession>()
    for (const session of [...state.liveSessions.values(), ...state.retainedSessions.values()]) {
      if (seen.has(session)) continue
      seen.add(session)
      try {
        if (session.applySandboxMode(sandboxMode)) applied += 1
      } catch (error) {
        writeLog('warn', 'agent', `sandbox_mode_apply_failed novel=${novelId} mode=${sandboxMode}: ${describeError(error)}`)
      }
    }
    applied += applySandboxModeToTrackedSessions(novelId, sandboxMode)
    writeLog('info', 'agent', `sandbox_mode_broadcast novel=${novelId} mode=${sandboxMode} applied=${applied}`)
    return applied
  }

  /** 空闲保留句柄：goal 命令必须复用它，释放会取消官方 Goal Round 并把目标置 paused。 */
  getRetainedSession(novelId: string, sessionId: string): DshSession | undefined {
    return this.sessions.get(novelId)?.retainedSessions.get(sessionId)
  }

  /** 为保留句柄挂上 goal 续行轮观察者（幂等：同键已挂则不重复）。
   *
   *  官方 `dsh-goal-round-driver` 在 agent 空闲时通过 `followup()` 自己续行。保留句柄**不经过
   *  runChat**，因此默认既没有事件转发也没有任务位：轮次照跑、写入照落，但界面上什么都没有，
   *  写入还会归到上一个任务的 taskId 上。本观察者把这些轮次包成可见任务：
   *  - 每轮开轮（首个事件）合成 `<goalTaskPrefix><historyKey>:<round>` 并登记任务位与中止控制器；
   *  - 正文/思考/工具/子会话/压缩全部按该 taskId 转发（渲染层即按普通助手消息渲染）；
   *  - 轮次结束（turn_end 且无后续轮）时按该轮原因投终态帧并释放任务位；
   *  - 文件写入改道到该轮 taskId（activeTaskIdRef），不再污染旧消息的变更卡。
   *
   *  与官方驱动器的分工：驱动器负责**何时**再来一轮，本观察者只负责**这一轮在界面上是什么**。 */
  private startGoalRoundWatch(novelId: string, historyKey: string, session: DshSession, state: SessionState, ownerTaskId?: string): void {
    if (state.goalWatches.has(historyKey)) return
    /** 草稿归属的宿主任务 id：goal 续行轮沿用会话身份（identity.scope.taskId），
     *  轮任务 id 只是渲染层气泡；收轮时两者都要清，否则 goal 轮开始的章节草稿永久占位。 */
    const draftOwnerTaskId = ownerTaskId ?? state.writeTaskRefs.get(historyKey)?.taskId
    /** 当前在途的 goal 轮（null = 两轮之间，官方尚未开新轮） */
    let active: {
      taskId: string
      controller: AbortController
      text: string
      reasoning: number
      sawEvent: boolean
    } | null = null
    let roundSeq = 0
    let stopped = false
    /** 挂载时刻的会话日志长度：只有 seq 更大的事件才是挂载之后的新轮（收尾残留的 seq 更小） */
    const attachSeq = (() => {
      try {
        return session.sessionSeq()
      } catch {
        return 0
      }
    })()
    let seeded = false
    /** 排队消息被认领为本轮宿主时可预占本轮 taskId（官方先 claim 后 turn_start 的时序兜底） */
    let pendingTurnTaskId: string | null = null

    /** 收轮时结算本任务名下未送达的待送达条目：重置归属、插话续跑/排队停放（与 finishTask 同口径） */
    const settleRoundPending = (taskId: string, outcome: 'stop' | 'aborted' | 'error'): void => {
      for (const entry of state.pendingMessages) {
        if (entry.ownerTaskId !== taskId) continue
        entry.ownerTaskId = ''
        entry.dshMessageId = undefined
      }
      this.resumePendingAfterSettle(novelId, state, taskId, historyKey, outcome)
    }

    const finishRound = (reason: 'completed' | 'aborted' | 'error' | 'blocked' | 'interrupted' | 'max-tokens' | 'unknown'): void => {
      if (!active) return
      const round = active
      active = null
      // 文件变更必须先快照再清表：只写文件的 goal 轮同样有可见产出，清表后再判会误报「未回复」
      const fileChanges = state.fileChanges.get(round.taskId) ?? []
      // 章节草稿只有内存态：goal 轮收尾未提交的草稿必须释放，否则同一文件后续写入会被
      // 「draft in flight」永久拒绝。同时清会话宿主任务 id（identity.scope.taskId）。
      if (draftOwnerTaskId) discardDraftsForTask(draftOwnerTaskId)
      if (round.taskId !== draftOwnerTaskId) discardDraftsForTask(round.taskId)
      state.activeTaskIds.delete(round.taskId)
      state.taskControllers.delete(round.taskId)
      state.taskAbortSessions.delete(round.taskId)
      state.taskHistoryKeys.delete(round.taskId)
      state.fileChanges.delete(round.taskId)
      const outcome: 'stop' | 'aborted' | 'error' = reason === 'aborted' || reason === 'interrupted'
        ? 'aborted'
        : reason === 'error' || reason === 'blocked' || reason === 'unknown' ? 'error' : 'stop'
      // 审阅/拒绝/运行错误即使已有部分产出也必须按失败收口：伪装成 stop 会让失败轮次
      // 与正常完成无法区分；空产出且非中止同样报错，别让界面显示空壳「已完成」气泡。
      const hasOutput = round.text.trim().length > 0 || round.reasoning > 0 || fileChanges.length > 0
      if (reason === 'error' || reason === 'blocked' || (!hasOutput && reason !== 'aborted' && reason !== 'interrupted')) {
        const errorReason = reason === 'error' || reason === 'blocked' ? reason : 'unknown'
        this.forward(novelId, C().ipcChannels.AGENT_ERROR, {
          taskId: round.taskId,
          error: turnEndFailureMessage(errorReason === 'unknown' ? 'error' : errorReason),
        })
        settleRoundPending(round.taskId, outcome === 'error' ? 'error' : outcome)
        return
      }
      if (reason === 'aborted' || reason === 'interrupted') {
        this.forward(novelId, C().ipcChannels.AGENT_DONE, { taskId: round.taskId, finishReason: 'aborted' })
        settleRoundPending(round.taskId, 'aborted')
        return
      }
      this.forward(novelId, C().ipcChannels.AGENT_DONE, {
        taskId: round.taskId,
        finishReason: 'stop',
        ...(reason === 'max-tokens' ? { truncated: true } : {}),
      })
      settleRoundPending(round.taskId, 'stop')
    }

    const registerRound = (taskId: string, controller: AbortController): NonNullable<typeof active> => {
      state.activeTaskIds.add(taskId)
      state.taskControllers.set(taskId, controller)
      state.taskHistoryKeys.set(taskId, historyKey)
      // 文件写入归属改指到本轮：版本元数据与文件变更卡落在可见的续行气泡上，
      // 而不是已经收尾的上一轮宿主任务（onWrite 读的就是这同一份引用）。
      const writeRef = state.writeTaskRefs.get(historyKey)
      if (writeRef) writeRef.taskId = taskId
      state.taskAbortSessions.set(taskId, () => {
        // 中止语义 = 用户要求停下这一轮：先停 Agent，再让官方驱动器把目标置 paused
        // （驱动器在 turn_end(aborted) 且 attempt 已 claimed 时会 pause，与手动 /goal pause 同效）
        session.abort()
        controller.abort()
      })
      return { taskId, controller, text: '', reasoning: 0, sawEvent: false }
    }

    /** 排队消息被认领为本轮宿主：把本轮任务 id 改挂到该待送达条目上（渲染层按条目 id 物化气泡） */
    const rekeyRound = (round: NonNullable<typeof active>, nextTaskId: string): void => {
      if (round.taskId === nextTaskId) return
      state.activeTaskIds.delete(round.taskId)
      state.taskControllers.delete(round.taskId)
      state.taskAbortSessions.delete(round.taskId)
      state.taskHistoryKeys.delete(round.taskId)
      state.fileChanges.delete(round.taskId)
      round.taskId = nextTaskId
      state.activeTaskIds.add(nextTaskId)
      state.taskControllers.set(nextTaskId, round.controller)
      state.taskHistoryKeys.set(nextTaskId, historyKey)
      state.taskAbortSessions.set(nextTaskId, () => {
        session.abort()
        round.controller.abort()
      })
      const writeRef = state.writeTaskRefs.get(historyKey)
      if (writeRef) writeRef.taskId = nextTaskId
    }

    const beginRound = (): NonNullable<typeof active> => {
      roundSeq += 1
      const taskId = pendingTurnTaskId ?? `${C().paths.goalTaskPrefix}${historyKey}:${roundSeq}`
      pendingTurnTaskId = null
      const controller = new AbortController()
      const next = registerRound(taskId, controller)
      active = next
      writeLog('info', 'agent', `goal_round_started novel=${novelId} key=${historyKey} task=${taskId}`)
      return next
    }

    const unsubscribe = session.subscribe((event: DshSessionEvent) => {
      if (stopped) return
      // 待送达消息被官方驱动认领：从台账出账并通知渲染层物化/穿插气泡。
      // 插话并入当前轮（不换轮）；排队消息下一轮作为独立宿主轮（rekey 本轮任务 id）。
      if (event.type === 'pending_claimed') {
        const pendingIndex = state.pendingMessages.findIndex(item => item.dshMessageId === event.messageId)
        if (pendingIndex < 0) return
        const entry = state.pendingMessages[pendingIndex]
        state.pendingMessages.splice(pendingIndex, 1)
        const asTurn = entry.delivery === 'queue' && event.turn > 1
        if (asTurn) {
          if (active) rekeyRound(active, entry.id)
          else pendingTurnTaskId = entry.id
        }
        this.forward(novelId, C().ipcChannels.AGENT_PENDING_DELIVERED, {
          pendingId: entry.id,
          asTurn,
          ...(asTurn ? { taskId: entry.id } : {}),
          text: entry.text,
          sessionId: entry.historyKey,
        })
        writeLog('info', 'agent', `goal_pending_delivered novel=${novelId} key=${historyKey} pending=${entry.id} asTurn=${asTurn} turn=${event.turn}`)
        return
      }
      // 开轮判定：优先看官方 `turn_start`（驱动器每轮必发）；同时容忍「挂载后首个轮内事件
      // 即为正文/工具」的形态（官方驱动器在 followup 已入 inbox 时可能先发增量）。
      // 关键防重：**必须是一次新的轮**——收尾残留事件不能让观察者再开一轮，
      // 否则同一轮会被 runChat 与本观察者各转发一次（实测工具卡与正文各出现两份）。
      if (event.type === 'turn_start') {
        if (active) finishRound('completed')
        seeded = true
        beginRound()
      } else if (!active && !seeded) {
        // 挂载后第一条轮内事件：只有在它能证明「发生于挂载之后」时才认作新轮。
        // 收尾残留事件的 seq 小于挂载点 → 丢弃；seq 不可知（测试替身/无日志）时同样丢弃，
        // 交给紧随其后的 turn_start 开轮——宁可晚一拍，也不要把上一轮再转发一份。
        const seq = typeof (event as { seq?: unknown }).seq === 'number' ? (event as { seq: number }).seq : undefined
        if (seq === undefined || seq < attachSeq) return
        seeded = true
        beginRound()
      } else if (!active) {
        // 已开过轮且当前轮已收尾：这是下一轮的开头（官方驱动器续行时不必然重发 turn_start）
        beginRound()
      }
      const round = active
      if (!round) return
      round.sawEvent = true
      if (event.type === 'text_delta') {
        round.text += event.delta
        this.forwardTextDelta(novelId, round.taskId, event.delta, round.text.length)
      } else if (event.type === 'reasoning_delta') {
        round.reasoning += event.delta.length
        this.forwardReasoning(novelId, round.taskId, event.delta)
      } else if (event.type === 'context_usage') {
        this.forwardContextUsage(novelId, round.taskId, event)
      } else if (event.type === 'tool_start' || event.type === 'tool_end') {
        this.forwardToolEvent(novelId, round.taskId, event)
      } else if (event.type === 'sub_session') {
        this.forwardSubSession(novelId, round.taskId, event)
      } else if (event.type === 'compaction') {
        this.forwardCompaction(novelId, historyKey, round.taskId, event)
      } else if (event.type === 'turn_end') {
        finishRound(event.reason)
      }
    })

    const watch: GoalRoundWatch = {
      stop: () => {
        if (stopped) return
        stopped = true
        unsubscribe()
        // 在途轮按中止收口：观察者撤掉后没有人再为它投终态帧，留一条停在「生成中」的气泡
        if (active) {
          active.controller.abort()
          const round = active
          active = null
          if (draftOwnerTaskId) discardDraftsForTask(draftOwnerTaskId)
          if (round.taskId !== draftOwnerTaskId) discardDraftsForTask(round.taskId)
          state.activeTaskIds.delete(round.taskId)
          state.taskControllers.delete(round.taskId)
          state.taskAbortSessions.delete(round.taskId)
          state.taskHistoryKeys.delete(round.taskId)
          state.fileChanges.delete(round.taskId)
          this.forward(novelId, C().ipcChannels.AGENT_DONE, { taskId: round.taskId, finishReason: 'aborted' })
        }
        if (state.goalWatches.get(historyKey) === watch) state.goalWatches.delete(historyKey)
        writeLog('info', 'agent', `goal_watch_stopped novel=${novelId} key=${historyKey}`)
      },
    }
    state.goalWatches.set(historyKey, watch)
    writeLog('info', 'agent', `goal_watch_started novel=${novelId} key=${historyKey}`)
  }

  /** 撤掉某会话的 goal 续行轮观察者（宿主自建任务 / 释放保留句柄 / 会话销毁前必须调用） */
  private stopGoalRoundWatch(state: SessionState | undefined, historyKey: string): void {
    state?.goalWatches.get(historyKey)?.stop()
  }

  /** 中止该会话当前在途的 goal 续行轮（`/goal pause` / `/goal clear` 专用）。
   *
   *  官方驱动器只在 turn_end(aborted) 时才把目标置 paused，且中止的是**正在跑的这一轮**；
   *  不主动叫停的话，`/goal pause` 只是不再排下一轮，当前轮仍会跑完并继续写盘、继续vise审批卡——
   *  用户按下「暂停」后界面还在动，正是这条缺陷。
   *  返回是否确实中止了一个在途轮。 */
  abortGoalRounds(novelId: string, sessionId: string): boolean {
    const state = this.sessions.get(novelId)
    if (!state) return false
    let aborted = false
    for (const taskId of [...state.activeTaskIds]) {
      if (state.taskHistoryKeys.get(taskId) !== sessionId) continue
      if (!taskId.startsWith(C().paths.goalTaskPrefix)) continue
      const controller = state.taskControllers.get(taskId)
      // 已中止（abort 置位但观察者尚未收口）的不再重复结算：重复调用是幂等查询语义
      if (!controller || controller.signal.aborted) continue
      // 会话层的中止回调会 cancel Agent（驱动器据此把目标置 paused）；控制器同步置位，
      // 观察者的在途轮随即走 aborted 结算
      this.invokeAbortCallbackSafely(state.taskAbortSessions.get(taskId), `中止 goal 续行轮失败 task=${taskId}`)
      controller.abort()
      aborted = true
      writeLog('info', 'agent', `goal_round_aborted novel=${novelId} key=${sessionId} task=${taskId}`)
    }
    return aborted
  }

  /** 命令面执行完 `/goal` 后把临时会话转成**保留句柄**并挂上续行轮观察者。
   *
   *  为什么不能直接 dispose：goal 的 activation（armed）与 Goal Round 都是官方 Session 对象的
   *  **进程内**状态，句柄一销毁续行轮就再也不会跑——表现正是「目标建好了、状态条也在跳，但一行字都没有」。
   *  转入保留后：句柄沿用 runChat 的空闲保留语义（下一轮对话或切换代理时会照常释放），
   *  期间官方驱动器发起的每一轮都由观察者包成可见任务。 */
  retainGoalSession(novelId: string, historyKey: string, session: DshSession): void {
    const state = this.sessions.get(novelId)
    if (!state || state.closing) {
      void session.dispose().catch(() => {})
      return
    }
    const previous = state.retainedSessions.get(historyKey)
    state.retainedSessions.set(historyKey, session)
    this.startGoalRoundWatch(novelId, historyKey, session, state)
    if (previous && previous !== session) {
      void previous.dispose().catch((error: unknown) => {
        writeLog('warn', 'agent', `goal_retain_replaced_release_failed key=${historyKey}: ${describeError(error)}`)
      })
    }
    writeLog('info', 'agent', `goal_session_retained novel=${novelId} key=${historyKey}`)
  }

  /** 命令面临时会话建会话前的保留句柄释放：空闲保留句柄仍持有该持久会话 ID 的所有权，
   *  不释放即 resume 报 SessionAlreadyOwned、回退 create 又报 already exists（命令面带病静默失败）。
   *  与 runChat 建会话前的 disposeRetainedEntry 同一纪律；轮换在途时先等收尾——
   *  命令要 resume 的持久键与代理身份都在轮换中定稿，中途建会话会作用到旧上下文 */
  async releaseRetainedSession(novelId: string, sessionId: string): Promise<void> {
    const state = this.sessions.get(novelId)
    if (!state) return
    await this.settleRotation(state)
    await disposeRetainedEntry(state, sessionId)
  }

  /** 命令面（/compact、/goal）的执行窗占用：以合成任务位占住会话键的互斥台账。
   *  命令临时会话不登记 liveSessions，执行期间（/compact 是一次模型调用，可达数十秒）
   *  同键 chat() 若放行会对同一持久键并发 resume——失败被运行时按「回退新建」吞掉，
   *  表现为该条消息失忆（空会话）且两个句柄写同一份会话日志。占位后同键 chat 在
   *  enqueuePending 因无任务控制器按互斥拒绝，同键第二条命令与切代理/回退按 task_running 拒绝。
   *  同键已被在途任务（chat 或另一条命令）占用时返回 null，由调用方按忙拒绝；
   *  cwd 缺省/null（窗口已关）时不建状态、返回空释放函数——命令随后按窗口校验自行失败。
   *
   *  `allowGoalRounds`：goal 命令必须能在**自动续行轮运行中**执行——`/goal pause`、`/goal clear`
   *  的整个意义就是「叫停正在跑的这一轮」，把它们判成「忙」会让目标再也停不下来
   *  （此前缺陷：轮次跑起来后暂停按钮恒失败，状态条永远停在「进行中」）。
   *  只豁免由本会话 goal 观察者合成的任务，其它在途任务（chat/另一条命令）照旧互斥。 */
  acquireCommandSlot(novelId: string, sessionId: string, cwd?: string | null, allowGoalRounds = false): (() => void) | null {
    if (!cwd) return () => {}
    const state = this.getOrCreateState(novelId, cwd)
    if (!allowGoalRounds && this.sessionHasActiveTask(state, sessionId)) return null
    if (allowGoalRounds && this.hasNonGoalActiveTask(state, sessionId)) return null
    const taskId = makeTaskId('command')
    state.activeTaskIds.add(taskId)
    state.taskHistoryKeys.set(taskId, sessionId)
    writeLog('info', 'agent', `command_slot_acquired novel=${novelId} session=${sessionId} task=${taskId} goalRoundsAllowed=${allowGoalRounds}`)
    let released = false
    return () => {
      if (released) return
      released = true
      state.activeTaskIds.delete(taskId)
      state.taskHistoryKeys.delete(taskId)
      // 与 cleanupTask/startPendingTask 的释放回调同口径：命令收尾时若窗口已关（closing）
      // 且全部台账已空，必须就地释放幽灵 state——dispose 的二次收口不会再跑（命令槽无任务控制器），
      // 漏掉这一步会让空 state 永久滞留 sessions 表
      this.releaseDisposedStateIfIdle(state)
    }
  }

  /** 命令面临时会话的代理解析：会话键登记映射 → 当前代理 → 通用代理兜底 */
  resolveSessionAgent(novelId: string, sessionId: string): string {
    const state = this.sessions.get(novelId)
    return state?.sessionAgents.get(sessionId) ?? state?.currentAgent ?? C().agents.generalId
  }

  /** 首个交互就是会话命令时登记与普通对话同款的代理/持久键，避免之后切代理仍回退旧稳定键。 */
  registerCommandSession(novelId: string, sessionId: string, cwd: string, agentId: string): void {
    const state = this.getOrCreateState(novelId, cwd)
    state.sessionAgents.set(sessionId, agentId)
    if (!state.activePersistKeys.has(sessionId)) {
      const stable = persistentSessionId(novelId, sessionId)
      state.persistKeyAgent.set(sessionId, agentId)
      state.activePersistKeys.set(sessionId, stable)
    }
  }

  /** 会话键当前生效的持久会话键（切代理/回退/分支后与稳定键不同）：
   *  命令面（/compact、/goal）建临时会话必须 resume 这一份，而不是从 sessionId 反推稳定键——
   *  反推会把命令作用到旧身份/回退前的日志上（新工具面 resume 旧 tool_use 直接 400，
   *  或把压缩标记写进当前对话之外的会话文件）。 */
  async currentPersistKey(novelId: string, sessionId: string): Promise<string> {
    const state = this.sessions.get(novelId)
    if (state) await this.ensurePersistLedger(state)
    return state?.activePersistKeys.get(sessionId) ?? persistentSessionId(novelId, sessionId)
  }

  async resolveByPath(novelId: string, path: string): Promise<{ agentId: string | null; matchedPrefix: string | null }> {
    // 守卫语义：要求小说窗口已打开（目录映射读工作空间副本，与工作空间路径无关）
    if (!this.windowManager.getNovelCwd(novelId)) throw new Error('小说窗口未打开')
    if (!isSafeRelativePath(path)) throw new Error('路径必须是工作空间内的相对路径')
    path = path.replace(/\\/g, '/')
    const mapping = await this.directoryMapping()
    // 最长前缀匹配（03 api.md §2.2）
    let matchedPrefix: string | null = null
    let matchedAgent: string | null = null
    for (const [prefix, agentId] of Object.entries(mapping)) {
      const normalizedPrefix = prefix.replace(/\/$/, '')
      if (path === normalizedPrefix || path.startsWith(`${normalizedPrefix}/`)) {
        // 长度比较用归一形态：映射同时存在「a」与「a/」两形态键时，原始长度会把带斜杠键
        // 误判成更长（前缀身份其实是同一个），最长前缀的裁决必须 apples-to-apples
        if (!matchedPrefix || normalizedPrefix.length > matchedPrefix.replace(/\/$/, '').length) {
          matchedPrefix = prefix
          matchedAgent = agentId
        }
      }
    }
    return { agentId: matchedAgent, matchedPrefix }
  }

  /** 目录映射读取（工作空间副本真源，缺失/损坏回退出厂；失败留痕按空处理，调用方各自有兜底路径）。
   *  作用域防绕过：list 域代理条目剔除（浮窗自动绑定属小说域消费面，代理被改为 list 域后映射不得再自动绑它） */
  private async directoryMapping(): Promise<Record<string, AgentId>> {
    try {
      const root = await getWorkspaceRoot()
      if (!root) throw new Error('工作空间未初始化')
      const inkmindDir = join(root, INKMIND_DIR)
      const [mapping, scopes] = await Promise.all([effectiveDirectoryMapping(inkmindDir), effectiveScopes(inkmindDir)])
      const filtered: Record<string, AgentId> = {}
      for (const [prefix, agentId] of Object.entries(mapping)) {
        const scope = scopes[agentId] ?? defaultScopeFor(agentId)
        if (scope === 'list') continue
        filtered[prefix] = agentId
      }
      return filtered
    } catch (err) {
      console.warn('[agent] 目录映射读取失败（按空映射处理）:', err)
      return {}
    }
  }


  async listAgents(projectKind?: 'novel' | 'screenplay' | null): Promise<AgentListResponse> {
    const mapping = await this.directoryMapping()
    const mappedDirs = new Map<string, string>()
    for (const [prefix, agentId] of Object.entries(mapping)) mappedDirs.set(agentId, prefix.replace(/\/$/, ''))
    // 作用域过滤与内置/自定义合并经 agent-scope 单一实现：作品窗口选择器只收 scope ∈ {novel, both}，
    // 目录映射命中的内置代理 trigger=auto；自定义代理无目录映射语义（trigger 恒 manual）
    const agents = await listScopedAgents(
      scope => scope !== 'list',
      agentId => {
        const directory = mappedDirs.get(agentId) ?? null
        return { directory, trigger: directory === null ? 'manual' : 'auto' }
      },
    )
    // 作品类型隔离：小说项目只保留小说与公用代理，剧本项目只保留剧本与公用代理
    const scoped = projectKind ? agents.filter(agent => agentMatchesKind(agent.agentId, projectKind)) : agents
    return { agents: scoped }
  }

  // 窗口关闭时释放会话状态（ADR-013）：在途任务中止；持久会话产物保留，
  // 下次打开同一小说时经 dsh 持久会话（.inkmind/sessions/）resume 恢复。
  dispose(novelId: string): void {
    clearTaskReadAuthorizationForNovel(novelId, 'window_closed')
    const state = this.sessions.get(novelId)
    if (!state) return
    state.closing = true
    for (const controller of state.taskControllers.values()) controller.abort()
    for (const abortSession of state.taskAbortSessions.values()) {
      this.invokeAbortCallbackSafely(abortSession, 'dispose 中止会话回调失败')
    }
    // 空闲保留句柄（fork 回退用）随窗口关闭释放：不放会拖住 Agent 与持久会话文件句柄
    const retained = [...state.retainedSessions.values()]
    state.retainedSessions.clear()
    void Promise.allSettled(retained.map(item => item.dispose())).then(results => {
      // 逐条留痕：allSettled 不问结果等于把销毁失败吞掉，会话文件句柄泄漏事后无从定位
      results.forEach((result, index) => {
        if (result.status === 'rejected') {
          writeLog('warn', 'agent', `session_dispose_retained_failed novel=${novelId} index=${index} detail=${result.reason instanceof Error ? result.reason.message : String(result.reason)}`)
        }
      })
      this.releaseDisposedStateIfIdle(state)
    })
    // 任务 finally 会逐个移除 liveSessions；全部收尾后才删除 state。
    // 立即清表会让旧 runChat 失去 live session/dispose 归属，并释放同 historyKey 的新任务互斥。
    writeLog('info', 'agent', `session_dispose_requested novelId=${novelId} activeTasks=${state.activeTaskIds.size} liveSessions=${state.liveSessions.size}`)
    this.releaseDisposedStateIfIdle(state)
  }

  /** 是否存在在途 AI 任务（恢复出厂设置的前置忙判定）：activeTaskIds 是任务存活的唯一标记
   *  （chat() 同步登记、任务收尾删除）；空闲驻留的 liveSessions 不算忙。
   *  全小说状态 + 伪小说会话（__global__）一并裁决，调用方无需枚举小说。 */
  hasActiveTasks(): boolean {
    for (const state of this.sessions.values()) {
      if (state.activeTaskIds.size > 0) return true
    }
    return false
  }


  // ────────────────────────────────────────────────────────────────────
  // 聊天执行
  // ────────────────────────────────────────────────────────────────────

  private async runChat(novelId: string, cwd: string, taskId: string, state: SessionState, data: ChatRequestData, controller: AbortController, batchWrittenPaths: Set<string>, readGrant?: TaskReadGrant) {
    // runChat 也可能在测试/内部调度中直接进入；入口校验不能只依赖 chat()。
    this.normalizeAndValidateTargetPaths(cwd, data)
    const root = await getWorkspaceRoot()
    if (!root) throw new Error('工作空间未初始化')
    const agentDir = join(root, INKMIND_DIR)
    // 浮窗助手与当前文件强制绑定：按目录映射解析代理，客户端传值仅作映射失败时的兜底
    if (data.floating && data.sourcePath) {
      const resolved = await this.resolveByPath(novelId, data.sourcePath)
      if (resolved.agentId) {
        data.agentId = resolved.agentId
        // 同步 chat() 里按客户端传值记录的 currentAgent：会话键登记在下方以解析后的
        // data.agentId 统一覆盖（state.sessionAgents.set(historyKey, …)），此处只需纠偏 currentAgent
        state.currentAgent = resolved.agentId
      }
    }
    console.log(`[agent:runChat] taskId=${taskId} agentId=${data.agentId} modelOverride=${data.modelId ?? 'default'}`)
    // 代理 persona 生效：经官方 dsh-persona 行挂到会话作用域；每次直读工作空间文件，无缓存陈旧
    const persona = await buildAgentPersona(agentDir, data.agentId)
    const contentMutation = isContentMutationRequest(data.sourcePath, data.actionType)
    // 观察台账（写入基线单一真源）：按路径登记「模型最近一次观察到的内容」。
    //
    // 三类观察覆盖全部来源，后写的覆盖先写的（覆盖即最近一次胜出）：
    // 1. 任务开始时的已知目标（编辑器当前打开的文件 / 批量目标）——宿主替模型做的第一次观察，
    //    早于耗时的上下文收集；模型未必读过它们（写作上下文是注入的），这一份观察替它兜底；
    // 2. 官方 read 工具每读到一份内容即回报（官方 fs 读方法经 InkMindFileSystem 提供方实现）；
    // 3. 写成功后以实际落盘内容回填。
    //
    // 写入车道据此做 CAS：观察之后磁盘未变即放行，被改动即拒绝——绝不覆盖用户在任务期间
    // 对同一文件的编辑；从观察过的目标按「必须仍不存在」裁决（官方 FS_NOT_OBSERVED 同口径）。
    const observations = new Map<string, string | null>()
    // 台账键统一按文件系统身份归一（与直写队列 queueKey 同口径）：Windows/macOS 文件系统
    // 大小写不敏感，模型以不同大小写拼写读写同一文件时，原始串键会查不中基线、
    // 把「已观察」误判成「未观察」而拒写（FS_NOT_OBSERVED）
    const observationKey = (relPath: string): string => filesystemPathKey(relPath)
    const baselinePaths = new Set<string>()
    if (data.sourcePath) baselinePaths.add(data.sourcePath)
    for (const target of data.batchTargets ?? []) baselinePaths.add(target.path)
    for (const path of baselinePaths) {
      observations.set(observationKey(path), await readTextIfExists(
        join(cwd, path),
        error => logAgentError(`write_baseline_read_failed path=${path}`, error),
      ))
    }
    if (baselinePaths.size > 0) {
      writeLog('info', 'agent', `chat_write_baselines_captured novel=${novelId} task=${taskId} targets=${baselinePaths.size}`)
    }
    // 写作上下文只注入写作类代理（general/writer）：领域代理的默认读取域由系统提示词
    // 【读取范围】约束，宿主不再把总纲/章纲/正文预先塞进它们的上下文（否则「只读世界观」必被破坏）。
    // 当前文件 sourcePath 仍作为写作锚点与写入基线使用，但不等于跨代理读取授权。
    const writingContextAgentIds = C().agents.readPolicy?.writingContextAgentIds ?? []
    const scriptContextAgentIds = C().agents.readPolicy?.scriptContextAgentIds ?? []
    // 剧本锚点：正文 .script 或剧本/大纲 下的本集规划。写作上下文（正文四件）不在此触发，
    // 两者互斥——同一轮只注入一种材料包，避免总纲/章纲/正文与剧本材料混装。
    const sourcePath = data.sourcePath?.replace(/\\/g, '/')
    const scriptAnchor = sourcePath !== undefined && (isScriptPath(sourcePath) || isScriptOutlinePath(sourcePath))
    const context: { files: Array<{ path: string; category: string }>; fileContents: Map<string, string> } =
      scriptAnchor && scriptContextAgentIds.includes(data.agentId as AgentId)
        ? await this.collectScriptContext(cwd, sourcePath as string)
        : !scriptAnchor && writingContextAgentIds.includes(data.agentId as AgentId)
          ? await this.collectWriterContext(cwd, data.sourcePath)
          : { files: [], fileContents: new Map<string, string>() }
    const contextText = await this.buildContextText(cwd, context.files, context.fileContents, readGrant)
    const historyKey = data.sessionId || `${C().paths.agentSessionPrefix}${data.agentId}`
    // 会话 ID 与历史键是同一个值：浮窗/打字机/右侧面板均以 sessionId 为历史键，
    // 无 sessionId 时回落 agent:<id> 共享键（持久会话 ID 与历史键共用该键，消除双源漂移）
    const sessionId = historyKey
    // 会话键登记（含回落共享键）：switchAgent/newSession 的清理面枚举与命令面临时会话的代理解析共用
    state.sessionAgents.set(historyKey, data.agentId)
    // 跨代理上下文接力：身份在本会话内变过即重铸持久键（不 resume 上一身份的原始对话），
    // 上轮文字由交接块携带。
    // fork 回退：本会话键有待消费的种子（回退后的首条消息）——先释放空闲保留句柄
    //（resume 同 id 拒绝存活 Agent），再以 fork 的新持久键 + 种子建会话，不走常规键裁决
    const pendingFork = state.slotForks.get(historyKey)
    // 重启后的第一轮：先把磁盘台账装回内存，再决定 resume 哪个持久键
    await this.ensurePersistLedger(state)
    await disposeRetainedEntry(state, historyKey)
    const persistKey = pendingFork?.persistKey ?? this.resolveSessionPersistKey(novelId, state, historyKey, data)
    const handoffBlock = data.handoff
      ? buildHandoffBlock(data.handoff.fromAgentId, data.agentId, data.handoff.text)
      : ''
    const rewriteInstruction = this.buildRewriteInstruction(contentMutation, data)
    // 批量生成：本任务已落盘的目标文件集合（直写），驱动逐文件进度推送；
    // 由 chat() 持有传入——失败/中止兜底帧复用同一引用按实际落盘区分 done/error
    // 斜杠技能（/技能名 参数）不由主进程注入：官方 dsh-tool-skill 的手势监听器扫描本轮用户消息里的
    // 空白包围 `/name` token，经注册表（provider 的代理绑定门控在内）把技能正文以 `<skill_content>`
    // 形态注入当轮。产品侧只保证手势原样进入用户消息（渲染层 parseSlashSkill 把展示名归一为 id）。
    // 代理 persona（身份段）经官方行进入 system prompt；文件内容、选区和用户任务保留 user/data 通道。
    // 文件产出规则不在本层拼装：它按会话实际工具面在 dsh-runtime 生成与注入（见 file-output-instruction）。
    // 改写指令并进身份段（整篇/选区改写会话的额外契约，随 persona 下发）
    const sessionPersona: AgentPersonaConfig = rewriteInstruction
      ? { ...persona, prefix: [persona.prefix, rewriteInstruction].filter(Boolean).join('\n\n') }
      : persona
    // 选区不再拼进提示词：模型需要时调用 get_selection 读取（提示词零变量/零文本注入）。
    // selectedText 仍随身份下发，供 get_selection 工具读取；写入目标由 rewriteTargetPath 裁决，
    // 渲染层收到写回结果后再用同一份选区把替换文本拼回原文。
    const prompt = [handoffBlock, contextText, data.actionType ? `操作类型：${data.actionType}` : '', data.text].filter(Boolean).join('\n\n')
    // 文件写入的任务归属引用：runChat 内指向宿主任务；保留句柄上的 goal 续行轮由观察者
    // 改指到该轮 taskId（见 startGoalRoundWatch），版本元数据与文件变更卡随写入时刻的
    // 真实轮次走，不再挂在已经结束的旧任务上。
    const writeTaskRef = { taskId }
    state.writeTaskRefs.set(historyKey, writeTaskRef)
    // 直写车道与命令面临时会话共用同一实现（基线 CAS / 同目标串行 / 部分成功记账 / 观察回填）
    const writeLane = createSessionWriteLane({
      novelId,
      cwd,
      observations,
      taskIdRef: writeTaskRef,
      aborted: () => state.closing || controller.signal.aborted,
      onRecorded: (fileChange, notice, ownerTaskId) => {
        state.fileChanges.set(ownerTaskId, [...(state.fileChanges.get(ownerTaskId) ?? []), fileChange])
        this.forward(novelId, C().ipcChannels.AGENT_FILE_CHANGE, fileChange)
        if (data.batchTargets?.length) {
          markBatchWritten(batchWrittenPaths, notice.relPath)
          this.forward(novelId, C().ipcChannels.AGENT_BATCH_PROGRESS, this.buildBatchProgress(ownerTaskId, data.batchTargets, batchWrittenPaths, notice.relPath))
        }
      },
    })
    // 用量 feature 显式分派：全局会话=global-assistant、文章重写=rewrite（会话键 rewrite: 前缀）、
    // 浮窗=floating、其余右侧对话/批量=chat；identityFeature 兜底不再依赖 agentId 有无推断
    const usageFeature = resolveUsageFeature(novelId, historyKey, data.floating)
    // 运行时按需加载（启动热路径隔离，见 dsh-runtime-loader）：会话装配与续写同源取用一次，
    // promptWithContinuation 仍在本轮无额外 await 的窗口内调用（其同步段先投 inbox 的语义不变）
    const { createDshSession } = await loadDshRuntime()
    const session = await createDshSession({
      agentDir,
      cwd,
      agentId: data.agentId,
      // 权限模式的沙箱轴：新会话按当前档位诞生（缺省会落回部署默认，用户切了「仅可查看」却
      // 发现新会话照样能写）。模式是工作空间级偏好，故每次建会话现读一次。
      // 读失败不阻断建会话（fail-open 到部署默认）：档位是为安全加的一层，不该让一次
      // 设置读盘故障把「开不了会话」变成新的故障面。
      sandboxMode: await currentSessionSandboxMode(),
      trackSandboxMode: false,
      // 本轮临时模型覆盖：缺省走代理绑定/全局默认的生效逻辑；持久会话键不变，
      // 同一会话换模型续聊时历史经 resume 延续（agentOptions 按覆盖值装配）
      ...(data.modelId ? { modelOverride: data.modelId } : {}),
      ...(data.thinkingLevel ? { thinkingLevel: data.thinkingLevel } : {}),
      scope: { novelId, sessionId, taskId, hostSurface: novelId === C().globalAssistant.sessionId ? 'list' : 'novel' },
      allowedTargetPath: data.floating ? data.sourcePath : undefined,
      // 改写会话登记改写目标：文章重写/打字机/浮窗选区动作的落盘目标本就是某一章正文，
      // 正文路径据此对 write 放行（裁决见 dsh-tools refuseBodyPathWrite），其余会话照常改道到章节事务
      ...(contentMutation && data.sourcePath ? { rewriteTargetPath: data.sourcePath } : {}),
      // 选区随身份下发（浮窗快捷动作与右栏选区改写同口径）：模型经 get_selection 工具读取，
      // 提示词不再拼接选中文本。
      ...(data.selectedText ? { selection: { text: data.selectedText, range: data.selectionRange } } : {}),
      persona: sessionPersona,
      ...(readGrant ? { readGrant } : {}),
      feature: usageFeature,
      onWrite: writeLane.onWrite,
      // 章节事务（chapter_write / chapter_commit / chapter_patch）的基线取同一份观察台账；
      // 落盘后的记账走同一出口（文件变更卡 / 批量进度 / 观察回填），不重复写盘
      getWriteBaseline: writeLane.getWriteBaseline,
      onFileCommitted: writeLane.recordCommitted,
      // 「覆写既有文件前先读」提示只在本车道注入：对话直写车道的写入基线取模型最近一次观察到的
      // 内容（观察台账），没读过的既有文件会被拦下，提示词须与闸门同口径。改写类请求带自身
      // 契约（只输出替换片段）且其目标在任务开始已登记基线，不注入——否则模型会去读整篇并照抄原文。
      readBeforeWriteRule: !contentMutation,
      // 读取观察回报：官方 read 工具读到一份内容即登记为该路径的写入基线（观察台账），
      // 写既有文件不再被「本轮未登记 → 按新建处理」误拒，读后被改动仍拒。
      onRead: writeLane.onRead,
      // 模型上下文由 dsh 持久会话承担：稳定键命中磁盘产物时 resume 延续跨任务上下文，
      // 无产物/损坏时 dsh-runtime 回退新建（会话内多轮由 followup 天然延续）。
      // 本会话内代理身份变过时用 resolveSessionPersistKey 重铸的键（见其上注释）；
      // fork 回退带种子时以种子历史直接建会话（见 dsh-runtime seed 分支）
      persistentId: persistKey,
      ...(pendingFork ? { seed: pendingFork.seed } : {}),
      // goal 投影变更 → 渲染层状态条（GoalStatusBar 按 novelId+sessionId 隔离显示）
      onGoalChanged: goal => {
        this.forward(novelId, C().ipcChannels.AGENT_GOAL_CHANGED, { novelId, sessionId: historyKey, goal })
      },
    })
    // 种子消费只在会话真正建成后提交：建会话失败（模型/供应商/配置瞬时故障）时保留 slotForks，
    // 下一次发消息仍能带着回退/分支前缀重试；先消费会让分支前缀永久丢失。
    if (pendingFork) {
      state.slotForks.delete(historyKey)
      state.activePersistKeys.set(historyKey, pendingFork.persistKey)
      state.persistKeyAgent.set(historyKey, data.agentId)
      this.savePersistLedger(state)
    }
    // 存活会话登记：AGENT_COMMAND_RUN 优先复用运行中会话执行命令面斜杠命令（finally 摘除）
    state.liveSessions.set(historyKey, session)
    // fork 回退/分支锚点：本任务首条用户消息之前的日志序号（消息即将追加，取当前长度 - 1；
    // -1 = 空前缀（该消息就是新会话日志的首条事件）——「编辑首条消息」按重置会话落点，
    // 回退/分支入口由渲染层按「之前必须已有内容」隐藏，主进程照常登记供编辑重发使用）
    const taskAnchor = session.sessionSeq() - 1
    state.taskAnchors.set(taskId, taskAnchor)
    console.log(`[agent:runChat] taskId=${taskId} session created`)
    let assistantText = ''
    // 深度思考增量累计长度：reasoning 经 AGENT_REASONING 实时送达渲染层但不计入 assistantText，
    // 思考吃满 max-tokens 时 hasOutput 若只看正文会误判「无产出」触发续写，续写重复已送达的推理流
    let reasoningChars = 0
    // 本轮 turn 结束原因（dsh turn_end 事件）：blocked（权限拦截）/interrupted 等非 completed 原因
    // 在空产出报错时拼入消息，替代泛化的「未收到 AI 回复内容」（pipeline-executor 已消费同一事件）
    let lastTurnEndReason: string | undefined
    // 当前轮的归属任务 id：turn 1 是宿主任务本身；运行中追加的追问轮在 turn_start 换成本轮任务 id，
    // 使每轮的流式事件与终态帧归属各自的气泡（渲染层据此并列显示多轮对话）
    let turnTaskId = taskId
    /** 追问轮已产出的正文（空产出判定按轮独立：宿主轮的续写守卫只看宿主轮，追问轮无产出不拖垮整任务） */
    const turnTextByTask = new Map<string, string>()
    const abortSession = () => session.abort()
    state.taskAbortSessions.set(taskId, abortSession)
    // 注册覆盖 prompt 运行中到达的 abort（此时驱动器活跃，cancel 有效）；
    // 注册前已 aborted 的信号不再派发事件，且对空闲代理 cancel 是 no-op（dsh-agent-loop 空闲取消仅清 inbox），
    // 故不在此处调 abortSession，改由 prompt 前的信号检查直接抛出（见 try 块首行）
    const unsubscribe = session.subscribe(event => {
      if (event.type === 'context_usage') {
        this.forwardContextUsage(novelId, turnTaskId, event)
      } else if (event.type === 'turn_start') {
        // 新轮开启先回落到宿主任务：排队消息由 pending_claimed（下一条）按 next-turn 认领后才把
        // 本轮归属切到它的条目 id；max-tokens 续写轮无认领，输出留在宿主气泡（不另起气泡）
        if (event.turn > 1) turnTaskId = taskId
      } else if (event.type === 'pending_claimed') {
        const entry = state.pendingMessages.find(item => item.dshMessageId === event.messageId)
        if (!entry) return
        state.pendingMessages.splice(state.pendingMessages.indexOf(entry), 1)
        // 排队消息在 turn > 1 被认领即本轮宿主：切归属并通知渲染层物化气泡；
        // 插话（或首轮被并入的排队消息）并入当前轮上下文，只清待插入徽标，不新起气泡
        const asTurn = entry.delivery === 'queue' && event.turn > 1
        if (asTurn) {
          turnTaskId = entry.id
          writeLog('info', 'agent', `chat_pending_turn_started novel=${novelId} owner=${taskId} pending=${entry.id} turn=${event.turn} remaining=${state.pendingMessages.length}`)
        } else {
          writeLog('info', 'agent', `chat_pending_delivered novel=${novelId} owner=${taskId} pending=${entry.id} delivery=${entry.delivery} turn=${event.turn}`)
        }
        this.forward(novelId, C().ipcChannels.AGENT_PENDING_DELIVERED, {
          pendingId: entry.id,
          asTurn,
          ...(asTurn ? { taskId: entry.id } : {}),
          text: entry.text,
          // 归属会话键：渲染层按当前会话过滤（切走后的旧会话投递不物化进新会话视图）
          sessionId: entry.historyKey,
        })
      } else if (event.type === 'text_delta') {
        assistantText += event.delta
        turnTextByTask.set(turnTaskId, (turnTextByTask.get(turnTaskId) ?? '') + event.delta)
        this.forwardTextDelta(novelId, turnTaskId, event.delta, assistantText.length)
      } else if (event.type === 'reasoning_delta') {
        reasoningChars += event.delta.length
        this.forwardReasoning(novelId, turnTaskId, event.delta)
      } else if (event.type === 'tool_start' || event.type === 'tool_end') {
        this.forwardToolEvent(novelId, turnTaskId, event)
      } else if (event.type === 'sub_session') {
        this.forwardSubSession(novelId, turnTaskId, event)
      } else if (event.type === 'compaction') {
        // 上下文压缩检查点：按会话键归属（压缩发生在轮次 pre-step，可能早于本轮任务
        // 在渲染层登记 activeTaskId；taskId 仅作诊断字段）
        this.forwardCompaction(novelId, historyKey, turnTaskId, event)
      } else if (event.type === 'turn_end') {
        // 只记宿主轮的收尾原因：排队轮的原因会被后续轮覆盖，混进来会让空产出报错的归因指向错误的轮
        if (turnTaskId === taskId) lastTurnEndReason = event.reason
        // 排队轮收尾即向渲染层投递该轮的终态帧（气泡定格），归属回落宿主任务；
        // 宿主轮的 DONE 仍在任务末尾统一投递，携带截断标记。排队轮同样按该轮收尾原因
        // 携带截断标记（与宿主轮同口径：max-tokens 截断的产出不得报「已正常完成」）。
        // 排队轮失败不得伪装成功：blocked/interrupted/error 按该轮原因转 AGENT_ERROR
        //（文案与宿主轮空产出报错同源 turnEndFailureMessage），否则气泡定格为「正常完成」
        // 而错误只留在主进程日志，与宿主轮的失败上报不对称
        if (turnTaskId !== taskId) {
          if (event.reason === 'blocked' || event.reason === 'interrupted' || event.reason === 'error') {
            this.forward(novelId, C().ipcChannels.AGENT_ERROR, {
              taskId: turnTaskId,
              error: turnEndFailureMessage(event.reason),
            })
          } else {
            this.forward(novelId, C().ipcChannels.AGENT_DONE, {
              taskId: turnTaskId,
              finishReason: 'stop',
              ...(event.reason === 'max-tokens' ? { truncated: true } : {}),
            })
          }
          turnTaskId = taskId
        }
      }
    })
    // dispose 会清空会话内部状态：lastRunError 必须在 dispose 之前读取暂存
    let runError: { message: string; code?: string } | undefined
    let outputTruncated = false
    try {
      // 注册竞态兜底：abort 可能在 createDshSession 等 await 期间先行到达（此时 taskAbortSessions
      // 尚无本任务条目，且对空闲代理 cancel 无效）——prompt 前直接抛出，chat() 的 catch 按 aborted
      // 分支转发 AGENT_DONE，finally 照常 unsubscribe/dispose，避免整轮模型调用跑满浪费 token
      if (controller.signal.aborted) throw new Error('任务已中止')
      console.log(`[agent:runChat] taskId=${taskId} calling session.prompt`)
      // max-tokens 截断且无可见产出时同会话续写（推理吃满预算/正文前截断）：
      // 已有可见产出则保持既有截断标记路径，续写只会重复已送达内容
      const promptOutcome = promptWithContinuation(session, prompt, {
        hasOutput: () => assistantText.trim().length > 0
          || reasoningChars > 0
          || (state.fileChanges.get(taskId)?.length ?? 0) > 0,
        aborted: () => controller.signal.aborted,
      })
      // 建会话窗口内入账的待送达消息在**宿主消息入队之后**补投官方 inbox：
      // 1) 此时订阅已挂上，官方 pending_claimed 不会丢（丢认领会让台账永不清、收尾再续跑一次）；
      // 2) 宿主消息先入队，插话/排队才落在它之后（否则待送达消息会成为第 1 轮，回答归错气泡）。
      // promptWithContinuation 的同步段已把宿主消息 followup 进 inbox（首行 await 之前）。
      try {
        this.reconcilePending(state, session, taskId, historyKey)
      } catch (error) {
        // 补投失败不阻断宿主轮：台账仍持有条目，收尾后按停机/续跑路径处置
        writeLog('warn', 'agent', `chat_pending_reconcile_failed novel=${novelId} task=${taskId}: ${describeError(error)}`)
      }
      const outcome = await promptOutcome
      outputTruncated = outcome.truncated
      if (outcome.text && !assistantText.trim()) {
        assistantText = outcome.text
        this.forward(novelId, C().ipcChannels.AGENT_TEXT_DELTA, { taskId, delta: outcome.text, cumulativeOffset: assistantText.length })
      }
      console.log(`[agent:runChat] taskId=${taskId} session.prompt done, textLen=${assistantText.length} interrupted=${outcome.interrupted} truncated=${outputTruncated} continuations=${outcome.continuations}`)
    } finally {
      // 收尾窗口从退订这一刻开始：此后到达的待送达消息只入台账、不投给这个即将销毁的会话
      state.finalizingSessions.add(historyKey)
      unsubscribe()
      runError = session.lastRunError()
      // 会话键映射保留到 finishTask/cleanupTask：收尾窗口内到达的待送达消息由 resumePendingAfterSettle
      // 续接（插话续跑/排队停放），提前删键会让它定位不到宿主而被互斥拒绝
      // 章节事务暂存态随任务终态收口：未 commit 的草稿从未落盘（磁盘本就是上一版内容），
      // 丢弃它只是清掉内存里的悬空暂存，避免下次任务误用同 draftId 或无限累积。
      // 按任务归属清（discardDraftsForTask）：流水线单元可能在同小说并发，不清他方在途草稿
      discardDraftsForTask(taskId)
      // live session 直到 dispose 完成才摘除；命令面与同 historyKey 互斥不得观察到半销毁句柄。
      // fork 回退资格：对话/全局助手槽位空闲保留最近会话句柄（回退要读内存日志）；
      // 浮窗与改写会话不提供回退，按原语义直接销毁。窗口已请求关闭时一律不保留。
      const forkEligible = !historyKey.startsWith(C().paths.floatingSessionPrefix)
        && !historyKey.startsWith(C().paths.rewriteSessionPrefix)
        && !state.closing
      try {
        if (forkEligible) {
          // 冲刷先于保留：下一轮 resume 读磁盘，尾段不落盘会让上下文连续性静默断裂
          await flushSessionSafely(session)
          const previous = state.retainedSessions.get(historyKey)
          state.retainedSessions.set(historyKey, session)
          // 保留句柄上挂 goal 续行轮观察者：官方驱动器的后续轮次不再静默跑
          this.startGoalRoundWatch(novelId, historyKey, session, state, taskId)
          if (previous && previous !== session) {
            await previous.dispose().catch((err: unknown) => {
              console.warn(`[agent:runChat] taskId=${taskId} 旧保留会话释放失败（留痕）:`, err)
            })
          }
        } else {
          await session.dispose()
        }
      } catch (err) {
        // dispose 拒绝不得取代 try 结果；就地留痕后继续完成 live 摘除。
        console.warn(`[agent:runChat] taskId=${taskId} 会话 dispose 失败（留痕，不影响终态转发）:`, err)
      } finally {
        if (state.liveSessions.get(historyKey) === session) state.liveSessions.delete(historyKey)
        state.finalizingSessions.delete(historyKey)
        // 未送达的待送达消息不在此丢弃：台账是单一真源，由 finishTask 的收尾接管
        // （插话续跑为后继任务 / 排队停放待下一次正常收尾），避免「中止清空队列」的静默丢失
      }
    }
    if (controller.signal.aborted) throw new Error('任务已中止')
    const fileChanges = state.fileChanges.get(taskId) ?? []
    // 宿主轮空产出报错只判宿主轮自身：追问轮各自收尾（turn_end 已投递其 DONE），
    // 任一追问轮有正文即整任务有产出，不因某个追问轮沉默而误报失败
    const hostTurnText = turnTextByTask.get(taskId) ?? ''
    if (!hostTurnText.trim() && !assistantText.trim() && fileChanges.length === 0) {
      throw new Error(emptyOutputErrorMessage(runError, outputTruncated, lastTurnEndReason))
    }
    // 中止竞态前置判定：abort 若在最后一个 await 之后到达，不再转发 DONE
    //（「中止=废弃本轮」：半截流式文本不得再以终态帧收口）
    if (controller.signal.aborted) throw new Error('任务已中止')
    console.log(`[agent:runChat] taskId=${taskId} DONE, textLen=${assistantText.length} fileChanges=${fileChanges.length}`)
    if (data.batchTargets?.length) {
      // 终态收口：推送 settled 进度结束运行态。未落盘目标按 error 上报，
      // 与 chat() 失败兜底帧同口径，消除「已完成 N/N」与产出缺失的自相矛盾。
      this.forward(novelId, C().ipcChannels.AGENT_BATCH_PROGRESS, this.buildBatchProgress(taskId, data.batchTargets, batchWrittenPaths, undefined, true))
    }
    // 终态边界：释放任务位与投帧的先后由 finishTask 统一保证（见其注释）
    this.finishTask(novelId, taskId, {
      channel: C().ipcChannels.AGENT_DONE,
      payload: { taskId, finishReason: 'stop', ...(outputTruncated ? { truncated: true } : {}) },
    }, 'stop')
  }

  /** 内容改写请求的工具指令：改写一律走 write 工具单车道（浮窗与右侧对话同口径），选中片段由
   *  宿主按选区拼接规则回填，模型只输出替换片段。其它显式写入指令由 chatFileOutputInstruction()
   *  与流水线阶段指令承担 */
  private buildRewriteInstruction(contentMutation: boolean, data: ChatRequestData): string {
    if (!contentMutation) return ''
    if (data.selectedText) {
      return `这是针对源文件 ${data.sourcePath} 选中片段的内容改写请求。先调用 get_selection 读取用户当前选中的片段，只生成该片段的最终替换文本，不要解释、标题或 Markdown 围栏。调用 write 一次，file_path 必须为 ${data.sourcePath}，content 必须只是选中片段的替换文本（宿主会把片段拼回原选区，不要输出整篇内容）。`
    }
    return `这是针对源文件 ${data.sourcePath} 的内容写入请求。只生成最终替换文本，不要解释、标题或 Markdown 围栏。调用 write 一次，file_path 必须为 ${data.sourcePath}，content 必须是最终替换文本。`
  }

  /** 会话键批量销毁（历史条目删除/清空/容量淘汰共用）：删除内存登记、修剪 dsh 持久会话
   *  产物并逐键推送 AGENT_SESSION_PRUNED（渲染层 goal 状态删除与 toast 消费；去重防重复修剪）。
   *  无 cwd（窗口已关闭的幽灵 state）时跳过修剪仍推送事件：内存登记已删，渲染层状态不得悬空 */
  private async pruneSessionKeys(novelId: string, cwd: string | undefined, state: SessionState | undefined, keys: Iterable<string>, reason: AgentSessionPrunedPayload['reason']): Promise<void> {
    const uniqueKeys = [...new Set(keys)]
    // 破坏性销毁留痕（单点汇总；逐会话产物删除成功另有 prunePersistedSession 的销毁日志）：
    // 历史条目被删即对话上下文不可续聊，事后排查「这段对话为何消失」的唯一凭据
    if (uniqueKeys.length > 0) {
      writeLog('info', 'agent', `session_prune novelId=${novelId} reason=${reason} keys=${uniqueKeys.join(',')} pruned=${cwd ? 'yes' : 'no-cwd(仅内存)'}`)
    }
    // 重启后删除历史（无内存登记）：生效键以磁盘台账为准——切代理/回退重铸的 `::<agentId>`、
    // `::fork-*` 键不落在稳定键上，只按稳定键剪产物会剪空：真实产物残留，台账条目又被删掉，
    // 同键再聊时 resolveSessionPersistKey 确定性重铸出同一持久键把已删上下文 resume 回来。
    // 有内存登记时直接用登记值，不读盘。
    const ledgerEntries = state || !cwd ? null : await readSessionPersistLedger(cwd, novelId)
    for (const key of uniqueKeys) {
      state?.sessionAgents.delete(key)
      state?.liveSessions.delete(key)
      state?.persistKeyAgent.delete(key)
      state?.slotForks.delete(key)
      state?.writeTaskRefs.delete(key)
      // 空闲保留句柄属被销毁会话：一并释放，避免其继续占用持久会话文件
      await disposeRetainedEntry(state, key)
      // 跨代理接力会重铸持久键：剪产物必须剪当前生效的那把（默认键只是从未切换过的形态；
      // 重启后按台账生效键，见上）
      if (cwd) {
        const { prunePersistedSession } = await loadDshRuntime()
        const effectiveKey = state?.activePersistKeys.get(key)
          ?? ledgerEntries?.get(key)?.persistKey
          ?? persistentSessionId(novelId, key)
        await prunePersistedSession(effectiveKey, cwd)
      }
      state?.activePersistKeys.delete(key)
      this.forward(novelId, C().ipcChannels.AGENT_SESSION_PRUNED, { novelId, sessionId: key, reason })
    }
    // 锚点（回退/分支边界、待送达消息定位）按会话归属裁剪：**只清被销毁会话的那些**。
    // 全表清空会让「删掉一条无关的历史对话」连带废掉当前对话的消息操作（fork 报「没有可回退的历史」）。
    if (state) {
      const pruned = new Set(uniqueKeys)
      for (const [taskId] of [...state.taskAnchors]) {
        const owner = state.taskHistoryKeys.get(taskId)
        if (owner !== undefined && pruned.has(owner)) state.taskAnchors.delete(taskId)
      }
      for (const [pendingId, anchor] of [...state.messageAnchors]) {
        if (pruned.has(anchor.historyKey)) state.messageAnchors.delete(pendingId)
      }
      for (const [taskId, key] of [...state.taskHistoryKeys]) {
        if (pruned.has(key)) state.taskHistoryKeys.delete(taskId)
      }
      this.savePersistLedger(state)
    } else if (cwd && uniqueKeys.length > 0 && ledgerEntries) {
      // 重启后删除历史：产物已按台账生效键剪除（循环内），这里清掉台账条目——
      // 不删则下次启动 ensurePersistLedger 会把已删会话的持久键重新登记
      for (const key of uniqueKeys) ledgerEntries.delete(key)
      await writeSessionPersistLedger(cwd, ledgerEntries)
    }
  }

  /**
   * 首次需要「本会话该 resume 哪个持久键」前装载磁盘台账（进程重启后内存清空）：
   * 回退/分支的 fork 键、切代理重铸的 `::<agentId>` 键都靠它跨进程存活；
   * 不装载会回落稳定键，把回退前被丢弃的尾部上下文或上一身份的日志 resume 回来。
   */
  private async ensurePersistLedger(state: SessionState): Promise<void> {
    if (state.persistLedgerLoaded) return
    if (state.persistLedgerLoading) return state.persistLedgerLoading
    const loading = (async () => {
      if (!state.cwd) return
      const stored = await readSessionPersistLedger(state.cwd, state.novelId)
      for (const [key, entry] of stored) {
        if (!state.activePersistKeys.has(key)) state.activePersistKeys.set(key, entry.persistKey)
        if (!state.persistKeyAgent.has(key)) state.persistKeyAgent.set(key, entry.agentId)
      }
      if (stored.size > 0) {
        writeLog('info', 'agent', `session_persist_ledger_loaded novel=${state.novelId} entries=${stored.size}`)
      }
    })().finally(() => {
      state.persistLedgerLoaded = true
      if (state.persistLedgerLoading === loading) state.persistLedgerLoading = null
    })
    state.persistLedgerLoading = loading
    return loading
  }

  /** 当前生效键台账快照（只收同时有键与代理身份的条目） */
  private persistLedgerOf(state: SessionState): PersistLedger {
    const entries: PersistLedger = new Map()
    for (const [key, persistKey] of state.activePersistKeys) {
      const agentId = state.persistKeyAgent.get(key)
      if (agentId) entries.set(key, { persistKey, agentId })
    }
    return entries
  }

  /** 台账落盘（best-effort：下一次变更整体重写；失败不阻断会话建立） */
  private savePersistLedger(state: SessionState): void {
    if (!state.cwd) return
    void writeSessionPersistLedger(state.cwd, this.persistLedgerOf(state))
  }

  /**
   * 会话持久键裁决（跨代理接线的落点）：
   *  - 本会话内代理身份未变 → 复用稳定键，跨任务 resume 延续上下文（原语义）；
   *  - 身份变过（用户切了代理）→ 重铸 `<稳定键>::<agentId>`，新会话从零开始。
   *    刻意**不** resume 上一身份的原始对话：其中的工具调用块在新工具面下会让请求失配
   *    （anthropic-messages 对不在 tools 列表里的 tool_use 直接 400），整条会话会打死；
   *    上轮内容由渲染层生成的文字稿经交接块注入，实质不丢。
   *  被替换的旧键产物即弃即剪：切换一次只留一份会话文件，长期使用不堆积。
   */
  private resolveSessionPersistKey(novelId: string, state: SessionState, historyKey: string, data: ChatRequestData): string {
    const stable = persistentSessionId(novelId, historyKey)
    const mintedFor = state.persistKeyAgent.get(historyKey)
    const active = state.activePersistKeys.get(historyKey)
    // 首次使用该会话键：稳定键起步
    if (mintedFor === undefined || active === undefined) {
      state.persistKeyAgent.set(historyKey, data.agentId)
      state.activePersistKeys.set(historyKey, stable)
      this.savePersistLedger(state)
      return stable
    }
    // 身份未变：**继续用当前生效键**，不从 sessionId 反推稳定键。
    // 稳定键只是第一代的起点——切代理后是 `stable::<agentId>`、回退/分支后是 `stable::fork-*`；
    // 若这里无条件回落 stable，旋转只生效一轮：切代理后的第二条消息会 resume 已剪掉的旧键
    // （上下文断链）或旧身份的日志（工具面无 tool_use 直接 400），回退后的第二条消息则把
    // 已丢弃的尾部上下文整段复活，分支后的第二条消息直接变成空会话。
    if (mintedFor === data.agentId) return active
    // 身份变了：从**当前生效键**再铸一代（不从 stable 反推，连续切换才有正确的剪除对象）
    const rotated = `${stable}::${data.agentId}`
    state.persistKeyAgent.set(historyKey, data.agentId)
    state.activePersistKeys.set(historyKey, rotated)
    this.savePersistLedger(state)
    // 旧键已无任何会话引用（切换后恒走新键），立即剪除；失败只留痕，不阻断本轮
    const pruneCwd = state.cwd
    if (pruneCwd && !state.liveSessions.has(historyKey)) {
      void loadDshRuntime()
        .then(runtime => runtime.prunePersistedSession(active, pruneCwd))
        .catch((error: unknown) => {
          console.warn(`[agent] 旧会话产物修剪失败 key=${historyKey} persist=${active}:`, error)
        })
    }
    writeLog('info', 'agent', `session_persist_key_rotated novel=${novelId} key=${historyKey} from=${mintedFor} to=${data.agentId} persist=${rotated}`)
    return rotated
  }


  private cleanupTask(taskId: string, state: SessionState): void {
    revokeTaskReadGrant(taskId, 'task_finished')
    state.activeTaskIds.delete(taskId)
    state.taskControllers.delete(taskId)
    // fork 回退锚点不随任务清理：回退动作发生在任务收尾之后（空闲期），锚点要活到会话轮换/
    // 回退/历史销毁时才整体清空；键为任务 id、值为小整数，单会话量级可忽略。
    // 归属会话键只为锚点裁剪而保留（pruneForkAnchors 按会话过滤），无锚点的任务照常摘除
    if (!state.taskAnchors.has(taskId)) state.taskHistoryKeys.delete(taskId)
    state.taskAbortSessions.delete(taskId)
    state.fileChanges.delete(taskId)
    // 任务全部收口后补剪「运行期删除的历史会话」
    if (state.activeTaskIds.size === 0) this.flushPendingSessionDiscards(state)
    this.releaseDisposedStateIfIdle(state)
  }

  /** 补剪运行期删除的历史会话（清理语义幂等）：失败只留痕，下一轮删除/重启仍可再剪 */
  private flushPendingSessionDiscards(state: SessionState): void {
    const queued = this.pendingSessionDiscards.get(state.novelId)
    if (!queued || queued.size === 0) return
    this.pendingSessionDiscards.delete(state.novelId)
    const keys = [...queued]
    void this.discardSessions(state.novelId, keys).catch(error => {
      writeLog('warn', 'agent', `history_discard_flush_failed novel=${state.novelId} keys=${keys.length}: ${describeError(error)}`)
    })
  }

  /**
   * 任务终态边界（**唯一出口**）：先释放任务位，再投终态帧。
   *
   * 顺序不可颠倒。渲染层把终态帧（AGENT_DONE / AGENT_ERROR）当作「已空闲：可以切代理、可以
   * 再发」的依据，而切代理与一致性检查在主进程都要过「无活动任务」这道闸。先投帧后释放会留下
   * 一个窗口——渲染层已认为空闲、主进程仍持着任务位，此刻到达的 switchAgent 被按 task_running
   * 拒绝（用户只看到一条转瞬即逝的提示），紧随其后的发送就落到**旧代理**上。
   * 实测形态：上一个改写任务尚未收尾，测试/用户切到「一致性检查代理」被静默拒绝，于是那句
   * 「检查正文前后一致性」被当成普通对话发给通用代理，模型收到的是用户原话。
   *
   * 把释放放进本函数、置于投帧之前，该窗口按构造消失：渲染层看到终态帧时，主进程必然已空闲。
   * 所有任务终态帧都必须经本函数投递，不得再出现「先 forward 终态帧、后 cleanupTask」的写法。
   */
  private finishTask(novelId: string, taskId: string, event: { channel: string; payload: unknown }, outcome: 'stop' | 'aborted' | 'error' = 'stop'): void {
    const state = this.sessions.get(novelId)
    const historyKey = state?.taskHistoryKeys.get(taskId)
    if (state) this.cleanupTask(taskId, state)
    this.forward(novelId, event.channel, event.payload)
    // 任务结束即收口「本次任务发起但没调 import_finish」的导入：模型忘了收口 / 任务失败中止都不能
    // 让书永远停在「导入中」（记录态 + 在途登记双判据会让它既打不开、也不能迁移/恢复出厂）。
    void settleStagedImportsForTask(taskId).catch(error => {
      writeLog('warn', 'agent', `导入任务收尾归一失败 task=${taskId}: ${describeError(error)}`)
    })
    if (state && historyKey) this.resumePendingAfterSettle(novelId, state, taskId, historyKey, outcome)
  }

  /** 任务收尾后的待送达续接：
   *  - 插话：以最早一条为输入启动后继任务（其余插话随新会话补投），兑现「停止后插话自动续跑」；
   *  - 排队：停放（ownerTaskId='')，等下一次任务正常收尾或用户提升，不随中止被静默吞掉；
   *  - 异常收尾（模型/网络失败）不自动续跑：避免失败链上连环开任务，条目停放待用户处置。 */
  private resumePendingAfterSettle(novelId: string, state: SessionState, settledTaskId: string, historyKey: string, outcome: 'stop' | 'aborted' | 'error'): void {
    let firstSteer: PendingMessage | undefined
    for (const entry of state.pendingMessages) {
      if (entry.ownerTaskId !== settledTaskId) continue
      // 会话已销毁：inbox 副本一并消失，标识不再可信；台账继续持有文本与投递意图
      entry.ownerTaskId = ''
      entry.dshMessageId = undefined
      if (!firstSteer && entry.delivery === 'steer') firstSteer = entry
    }
    if (state.closing || !firstSteer || outcome === 'error') return
    writeLog('info', 'agent', `chat_pending_resume novel=${novelId} settled=${settledTaskId} pending=${firstSteer.id} outcome=${outcome} key=${historyKey}`)
    // 浮动调用挂兜底 catch（与本文件其余 fire-and-forget 同纪律）：startPendingTask 的
    // settleRotation await 在内部 try 块之外，未来引入可抛调用时拒绝不能成为 unhandled
    // rejection——「插话自动续跑」失效必须留痕而不是静默
    void this.startPendingTask(novelId, state, firstSteer, 'resume').catch(error => {
      writeLog('warn', 'agent', `chat_pending_resume_failed novel=${novelId} pending=${firstSteer.id}: ${describeError(error)}`)
    })
  }

  /** 以一条待送达消息为输入启动独立任务（插话续跑/空闲期提升为插话共用）：
   *  条目退出台账，渲染层经 AGENT_PENDING_DELIVERED(asTurn) 物化消息气泡，其余条目随新会话补投。
   *  返回是否真正起跑：fork 在途等暂缓路径返回 false（条目保留在台账等待补投）。 */
  private async startPendingTask(novelId: string, state: SessionState, entry: PendingMessage, reason: 'resume' | 'promote'): Promise<{ ok: boolean; reason?: string }> {
    const index = state.pendingMessages.indexOf(entry)
    if (index >= 0) state.pendingMessages.splice(index, 1)
    const cwd = this.windowManager.getNovelCwd(novelId)
    if (!cwd || state.closing) {
      this.cancelPendingEntry(novelId, entry, 'undeliverable', C().uiMessages.pendingResumeFailed)
      return { ok: false, reason: C().uiMessages.pendingResumeFailed }
    }
    // fork 在途（回退/分支正在装种子）：同键不得按常规持久键起跑——runChat 会在种子安装前
    // 读 slotForks 拿不到前缀，按旧键起跑让用户刚点的回退/分支对这条消息静默失效。
    // 条目按原位重新停放，等 fork 收尾后的下一次任务收口/发送经 reconcile 补投；
    // 提升路径把 forkBusy 如实回报（与 chat() 的 forkBusy 同一裁决，续跑是自动路径不抛错）。
    if (state.forkingKeys.has(entry.historyKey)) {
      state.pendingMessages.splice(index >= 0 ? index : state.pendingMessages.length, 0, entry)
      writeLog('info', 'agent', `chat_pending_deferred_fork novel=${novelId} pending=${entry.id} key=${entry.historyKey} reason=${reason}`)
      return { ok: false, reason: C().uiMessages.forkBusy }
    }
    const taskId = makeTaskId('task')
    const controller = new AbortController()
    // 同步登记任务位：这一步必须早于任何 await（授权票据物化要走真实 IO）。否则收尾帧已发、
    // 任务位还空着的窗口里，用户新发送会通过互斥检查另起一条同会话任务——两条 runChat 争同
    // 一份持久会话，后到者 resume 失败退回空会话（表现为某条消息「失忆」），liveSessions 互相覆盖。
    // 同时占位先于轮换等待：与 chat() 的「占位与轮换同步段互斥」同一纪律。
    state.activeTaskIds.add(taskId)
    state.taskControllers.set(taskId, controller)
    state.taskHistoryKeys.set(taskId, entry.historyKey)
    const previousAgent = state.sessionAgents.get(entry.historyKey)
    const previousCurrentAgent = state.currentAgent
    state.currentAgent = entry.data.agentId
    state.sessionAgents.set(entry.historyKey, entry.data.agentId)
    // 轮换（切换代理/新建会话）的异步尾巴（冲刷并销毁空闲保留句柄）完成前不得建会话：
    // 否则撞 SessionAlreadyOwned 或半销毁句柄。占位已挡住并发轮换的忙判定（task_running），
    // 这里只需等已发生在途的那一轮收尾。
    await this.settleRotation(state)
    const releaseClaim = (): void => {
      state.activeTaskIds.delete(taskId)
      state.taskControllers.delete(taskId)
      state.taskHistoryKeys.delete(taskId)
      // 授权票据物化失败 = 本次续跑从未发生：身份登记同样回滚，别让失败路径改写会话归属
      if (previousAgent === undefined) state.sessionAgents.delete(entry.historyKey)
      else state.sessionAgents.set(entry.historyKey, previousAgent)
      state.currentAgent = previousCurrentAgent
      this.releaseDisposedStateIfIdle(state)
    }
    let readGrant: TaskReadGrant | undefined
    try {
      if (entry.data.selection) {
        readGrant = createTaskReadGrant(taskId, entry.data.selection)
      } else if (novelId === C().globalAssistant.sessionId && entry.data.userContextFiles?.length) {
        readGrant = await createMountedSelectionGrant(taskId, novelId, cwd, entry.data.userContextFiles)
      }
    } catch (error) {
      releaseClaim()
      this.cancelPendingEntry(novelId, entry, 'undeliverable', describeError(error))
      return { ok: false, reason: describeError(error) }
    }
    if (state.closing || !this.windowManager.getNovelCwd(novelId)) {
      if (readGrant) revokeTaskReadGrant(taskId, 'window_closed')
      releaseClaim()
      this.cancelPendingEntry(novelId, entry, 'undeliverable', C().uiMessages.pendingResumeFailed)
      return { ok: false, reason: C().uiMessages.pendingResumeFailed }
    }
    const data: ChatRequestData = { ...entry.data, text: entry.text, delivery: undefined }
    writeLog('info', 'agent', `chat_pending_task_start novel=${novelId} reason=${reason} pending=${entry.id} task=${taskId} key=${entry.historyKey}`)
    this.forward(novelId, C().ipcChannels.AGENT_PENDING_DELIVERED, { pendingId: entry.id, asTurn: true, taskId, text: entry.text, sessionId: entry.historyKey })
    void this.runChat(novelId, cwd, taskId, state, data, controller, new Set<string>(), readGrant).catch(async error => {
      logAgentError(`chat_pending_run_failed novel=${novelId} task=${taskId}`, error)
      const aborted = controller.signal.aborted
      this.finishTask(novelId, taskId, aborted
        ? { channel: C().ipcChannels.AGENT_DONE, payload: { taskId, finishReason: 'aborted' } }
        : { channel: C().ipcChannels.AGENT_ERROR, payload: { taskId, error: toAgentError(error) } }, aborted ? 'aborted' : 'error')
    })
    return { ok: true }
  }

  /** 待送达消息管理（IPC）：提升为插话（运行中投 next-step；空闲时启动独立任务立即执行）、
   *  改为排队（投 next-turn）、撤回（从 inbox 与台账一并移除）。 */
  async updatePending(novelId: string, pendingId: string, action: AgentPendingAction): Promise<{ ok: boolean; reason?: string }> {
    const state = this.sessions.get(novelId)
    const index = state?.pendingMessages.findIndex(entry => entry.id === pendingId) ?? -1
    if (!state || index < 0) return { ok: false, reason: C().uiMessages.pendingAlreadyDelivered }
    const entry = state.pendingMessages[index]
    if (action === 'cancel') {
      state.pendingMessages.splice(index, 1)
      this.cancelPendingEntry(novelId, entry, 'user', C().uiMessages.pendingCancelled)
      return { ok: true }
    }
    if (action === 'demote') {
      if (entry.delivery === 'queue') return { ok: true }
      // 收尾窗口（prompt 已结算、订阅即将退订）与 enqueuePending 同口径：不得把消息投进
      // 无人订阅的轮次；已投出的副本无法安全撤回时如实回报「已送达」。
      const session = this.deliverableSession(state, entry.historyKey)
      if (entry.dshMessageId) {
        // 收尾窗口 ≠ 已送达：台账条目仍在，收尾后 reconcile 会按插话补投——如实回报「按原计划送达」，
        // 不误报「已送达」（那会让用户以为内容丢了）
        if (!session) return { ok: false, reason: C().uiMessages.pendingFinalizing }
        if (!session.removePending(entry.dshMessageId)) return { ok: false, reason: C().uiMessages.pendingAlreadyDelivered }
        entry.dshMessageId = undefined
      }
      entry.delivery = 'queue'
      if (session) {
        entry.dshMessageId = session.followup(entry.text)
        state.messageAnchors.set(entry.id, { dshMessageId: entry.dshMessageId, historyKey: entry.historyKey })
      }
      writeLog('info', 'agent', `chat_pending_demoted novel=${novelId} pending=${entry.id}`)
      return { ok: true }
    }
    if (entry.delivery === 'steer') return { ok: true }
    const activeTaskId = [...state.activeTaskIds].find(id => state.taskHistoryKeys.get(id) === entry.historyKey)
    if (!activeTaskId) {
      if (state.activeTaskIds.size > 0) return { ok: false, reason: C().uiMessages.pendingCrossSession }
      return this.startPendingTask(novelId, state, entry, 'promote')
    }
    const session = this.deliverableSession(state, entry.historyKey)
    if (entry.dshMessageId) {
      // 与 demote 同口径：收尾窗口 ≠ 已送达（收尾后按插话补投），不误报
      if (!session) return { ok: false, reason: C().uiMessages.pendingFinalizing }
      if (!session.removePending(entry.dshMessageId)) return { ok: false, reason: C().uiMessages.pendingAlreadyDelivered }
      entry.dshMessageId = undefined
    }
    entry.delivery = 'steer'
    entry.ownerTaskId = activeTaskId
    if (session) {
      entry.dshMessageId = session.steer(entry.text)
      state.messageAnchors.set(entry.id, { dshMessageId: entry.dshMessageId, historyKey: entry.historyKey })
    }
    writeLog('info', 'agent', `chat_pending_promoted novel=${novelId} pending=${entry.id} owner=${activeTaskId}`)
    return { ok: true }
  }

  /** 主进程侧移除一条待送达消息：摘除 inbox 副本、留痕并推送终态（渲染层清对应待送达状态） */
  private cancelPendingEntry(novelId: string, entry: PendingMessage, cause: PendingCancelCause, reason: string): void {
    const state = this.sessions.get(novelId)
    if (state && entry.dshMessageId) this.deliverableSession(state, entry.historyKey)?.removePending(entry.dshMessageId)
    writeLog('warn', 'agent', `chat_pending_cancelled novel=${novelId} pending=${entry.id} cause=${cause} reason=${reason}`)
    this.forward(novelId, C().ipcChannels.AGENT_PENDING_CANCELLED, { pendingId: entry.id, cause, reason, sessionId: entry.historyKey })
  }

  /** 待送达台账按条件清退（会话轮换/切换代理/历史会话销毁）：与 inbox 一并摘除并通知渲染层 */
  private purgePending(novelId: string, state: SessionState, match: (entry: PendingMessage) => boolean, reason: string): void {
    const removed = state.pendingMessages.filter(match)
    if (removed.length === 0) return
    state.pendingMessages = state.pendingMessages.filter(entry => !removed.includes(entry))
    for (const entry of removed) {
      state.messageAnchors.delete(entry.id)
      this.cancelPendingEntry(novelId, entry, 'purged', reason)
    }
  }

  /** 窗口关闭后的延迟释放闸门：活动任务、live session 或空闲保留句柄任一存在时保留全部状态。 */
  private releaseDisposedStateIfIdle(state: SessionState): void {
    if (!state.closing || state.activeTaskIds.size > 0 || state.liveSessions.size > 0 || state.retainedSessions.size > 0) return
    if (this.sessions.get(state.novelId) === state) this.sessions.delete(state.novelId)
    this.pendingSessionDiscards.delete(state.novelId)
    writeLog('info', 'agent', `session_dispose_completed novelId=${state.novelId}`)
  }

  /** 批量生成进度载荷：按目标文件列表对齐已落盘的文件；
   *  settled 终态帧下未落盘的目标标 error */
  private buildBatchProgress(taskId: string, targets: Array<{ path: string }>, writtenPaths: Set<string>, currentFile?: string, settled = false): BatchProgressPayload {
    const results = targets.map(target => ({
      path: target.path,
      status: batchTargetStatus(target.path, writtenPaths, settled),
    }))
    return {
      taskId,
      totalFiles: targets.length,
      completedFiles: results.filter(result => result.status === 'done').length,
      currentFile,
      results,
      ...(settled ? { settled: true } : {}),
    }
  }


  private async versionRepository(novelId: string) {
    const cwd = this.windowManager.getNovelCwd(novelId)
    if (!cwd) throw new Error('小说窗口未打开')
    const { getVersionRepository } = await loadVersionRepository()
    return getVersionRepository(cwd, novelId)
  }

  async listVersions(novelId: string, data?: VersionListRequest) {
    return (await this.versionRepository(novelId)).listVersions(data)
  }

  async getVersionDiff(novelId: string, versionId: string) {
    return (await this.versionRepository(novelId)).getVersionDiff(versionId)
  }

  async rollbackVersion(novelId: string, versionId: string, force = false, content?: string) {
    const result = await (await this.versionRepository(novelId)).rollbackVersion(versionId, force, content)
    if (result.success) this.forward(novelId, C().ipcChannels.AGENT_FILE_CHANGE, result.fileChange)
    return result
  }

  /** 事件转发单一出口：窗口销毁竞态下 send 可抛「Object has been destroyed」，
   *  错误上报路径（AGENT_DONE/AGENT_ERROR）自身不得再抛——否则 rejection 无人接管，
   *  渲染层任务态永久悬空（getWebContents 已带 isDestroyed 守卫，此处 try/catch 兜住残余竞态）。
   *  经 sendRendererEvent 走与 invoke 同一份授权裁决：授权在长任务运行期间失效时，
   *  流式增量与文件变更事件一并停投（门禁注释的「全局锁定」语义）。 */
  private forward(novelId: string, channel: string, payload: unknown) {
    try {
      sendRendererEvent(this.windowManager.getWebContents(novelId), channel, payload)
    } catch (error) {
      console.error(`[agent:forward] 事件发送失败 novelId=${novelId} channel=${channel}:`, error)
    }
  }

  /** context_usage 事件的转发载荷构造（runChat 复用，字段扩展只改一处） */
  private forwardContextUsage(novelId: string, taskId: string, event: Extract<DshSessionEvent, { type: 'context_usage' }>): void {
    const usage = event.usage
    this.forward(novelId, C().ipcChannels.AGENT_CONTEXT_USAGE, {
      taskId,
      ...(event.provider !== undefined ? { provider: event.provider } : {}),
      ...(event.providerName !== undefined ? { providerName: event.providerName } : {}),
      ...(event.model !== undefined ? { model: event.model } : {}),
      ...(event.contextWindow !== undefined ? { contextWindow: event.contextWindow } : {}),
      ...(usage ? {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
        ...(usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
        ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
      } : {}),
    })
  }

  /** 流式正文（runChat 与 goal 续行轮共用同一载荷形状） */
  private forwardTextDelta(novelId: string, taskId: string, delta: string, cumulativeOffset: number): void {
    this.forward(novelId, C().ipcChannels.AGENT_TEXT_DELTA, { taskId, delta, cumulativeOffset })
  }

  /** 思考增量 */
  private forwardReasoning(novelId: string, taskId: string, delta: string): void {
    this.forward(novelId, C().ipcChannels.AGENT_REASONING, { taskId, delta })
  }

  /** 工具开始/结束（success 缺失时省略字段而非伪造成功） */
  private forwardToolEvent(
    novelId: string,
    taskId: string,
    event: Extract<DshSessionEvent, { type: 'tool_start' | 'tool_end' }>,
  ): void {
    this.forward(novelId, C().ipcChannels.AGENT_TOOL_EVENT, {
      taskId,
      tool: event.tool,
      phase: event.type === 'tool_start' ? 'start' : 'end',
      ...(event.callId ? { callId: event.callId } : {}),
      ...(event.type === 'tool_start' && event.paramsSummary ? { paramsSummary: event.paramsSummary } : {}),
      ...(event.type === 'tool_end' && event.resultSummary ? { resultSummary: event.resultSummary } : {}),
      ...(event.type === 'tool_end' && typeof event.success === 'boolean' ? { success: event.success } : {}),
    })
  }

  /** 子代理事件（嵌套委派深度与直接父级透传） */
  private forwardSubSession(
    novelId: string,
    taskId: string,
    event: Extract<DshSessionEvent, { type: 'sub_session' }>,
  ): void {
    this.forward(novelId, C().ipcChannels.AGENT_SUB_SESSION_EVENT, {
      taskId,
      subTaskId: event.subTaskId,
      agentId: event.agentId,
      phase: event.phase,
      ...(typeof event.depth === 'number' ? { depth: event.depth } : {}),
      ...(event.parentSubTaskId ? { parentSubTaskId: event.parentSubTaskId } : {}),
      ...(event.phase === 'delta' && event.delta !== undefined ? { delta: event.delta } : {}),
      ...(event.phase === 'reasoning' && event.delta !== undefined ? { delta: event.delta } : {}),
      ...(event.phase === 'tool' ? {
        tool: event.tool,
        toolPhase: event.toolPhase,
        ...(event.callId ? { callId: event.callId } : {}),
        ...(event.paramsSummary ? { paramsSummary: event.paramsSummary } : {}),
        ...(event.resultSummary ? { resultSummary: event.resultSummary } : {}),
        ...(typeof event.success === 'boolean' ? { success: event.success } : {}),
      } : {}),
      ...(event.phase === 'done' ? { summary: event.summary } : {}),
      ...(event.phase === 'error' ? { error: event.error } : {}),
    })
  }

  /** 上下文压缩检查点（按会话键归属，taskId 仅作诊断） */
  private forwardCompaction(
    novelId: string,
    historyKey: string,
    taskId: string,
    event: Extract<DshSessionEvent, { type: 'compaction' }>,
  ): void {
    this.forward(novelId, C().ipcChannels.AGENT_COMPACTION, {
      sessionId: historyKey,
      taskId,
      compactionId: event.compactionId,
      shadowedCount: event.shadowedCount,
      shadowedTokens: event.shadowedTokens,
      provider: event.provider,
      model: event.model,
    })
  }

  // ────────────────────────────────────────────────────────────────────
  // 上下文收集
  // ────────────────────────────────────────────────────────────────────

  /** 上下文候选文件读取：经真实路径围栏解析后再读，阻断目录枚举后被替换成指向工作空间外
   *  或 .inkmind 的链接；测试替身的虚拟 cwd 才退回词法 join（与 collectScriptContext 原口径）。 */
  private async readContextCandidate(cwd: string, relPath: string): Promise<string | null> {
    try {
      let absolutePath: string
      try {
        absolutePath = resolveEntryAbsPath(cwd, relPath).absPath
      } catch (error) {
        if (!canUseVirtualCwd(cwd)) throw error
        absolutePath = join(cwd, relPath)
      }
      return await readFile(absolutePath, 'utf-8')
    } catch {
      return null
    }
  }

  private async collectWriterContext(cwd: string, currentFilePath?: string): Promise<{ files: Array<{ path: string; category: string }>; fileContents: Map<string, string> }> {
    // 二层防御：即便未来新增调用点绕过 chat 入口，四件推导也不得接收含 .. 的路径扩大扫描根。
    if (currentFilePath !== undefined && !isSafeRelativePath(currentFilePath)) throw new Error('当前文件路径必须是文件域内的相对路径')
    // 四件材料只在正文锚点上推导：当前打开的是世界观/角色/大纲等文件时，不得借锚点把
    // 总纲、卷纲、章纲与正文带进上下文（用户看到的「只读世界观却读了其他文件」的直接来源之一）。
    // 创作宪章是写作类代理的固定语言约束（文风、人称、时态、禁忌、事实优先级），与锚点无关：
    // 作者开着章纲说「接着写下一章」时同样必须生效，故非正文锚点也注入它。
    const bodyAnchor = currentFilePath === undefined || isBodyPath(currentFilePath.replace(/\\/g, '/'))
    // 注入材料一律来自文件域内的目录清单（listTextFiles/listOutlineFiles/listEntryNames 已过路径围栏），
    // 与 read 工具同源；是否注入由 chat 入口的 writingContextAgentIds 与正文锚点裁决，
    // 读取范围策略在系统提示词层，不改变工具权限。
    const candidates: Array<{ path: string; category: string }> = []
    // 创作宪章是所有写作任务的固定约束：读范围授权时才注入。
    // 它不属于「规划与正文材料四件」，是与四件并列的约束注入层。
    const charterPath = `${C().dirNames.design}/${C().dirNames.designCharterFile}`
    candidates.push({ path: charterPath, category: 'charter' })

    // 四件材料：完整总纲 / 本章所属卷纲 / 本章章纲 / 前后两章正文，由作者选中的正文文件纯路径推导。
    // 目录清单只读这三棵子树（不扫描 世界观/角色设计/卷纲整树/章纲整树），无预算截断、无摘要卡类注入窗口。
    // 大纲三目录必须走 listOutlineFiles（.md/.mind/.tl 同一扩展名表）：planWritingContext 的
    // 卷纲/章纲匹配本就认全部大纲扩展名，用文本口径枚举会让 .mind/.tl 章纲在 GUI 车道
    // 「缺章纲」而流水线车道正常注入（与 pipeline/inputs.ts 的同一推导口径分叉）。
    if (currentFilePath && bodyAnchor) {
      // 卷名先于推导算出：无卷形态下 卷纲/ 既不推导也不读盘（缺省与不适用是两回事）
      const hasVolume = bodyChapterEntry(currentFilePath).volume !== ''
      const volumeOutline = C().dirNames.volumeOutline
      const [bodyFiles, mainOutlineFiles, volumeOutlineFiles, volumeOutlineEntryNames, chapterOutlineFiles] = await Promise.all([
        listTextFiles(cwd, C().dirNames.mainText),
        listOutlineFiles(cwd, C().dirNames.mainOutline),
        hasVolume ? listOutlineFiles(cwd, volumeOutline) : Promise.resolve<string[]>([]),
        hasVolume ? listEntryNames(cwd, volumeOutline) : Promise.resolve<string[]>([]),
        listOutlineFiles(cwd, C().dirNames.chapterOutline),
      ])
      const plan = planWritingContext({ anchorRelPath: currentFilePath, bodyFiles, mainOutlineFiles, volumeOutlineFiles, volumeOutlineEntryNames, chapterOutlineFiles })
      // 缺省检测留痕（自动、仅日志）：四件各自的推导结果与落空原因
      writeLog('info', 'agent', `writing_context_planned anchor=${plan.anchorRelPath} chapter=${plan.anchorNumber ?? '-'} volume=${plan.volume || '-'} next=${plan.nextChapterNumber} items=${plan.items.map(item => `${item.kind}[${item.paths.length}] ${item.note}`).join(' | ')}`)
      for (const item of plan.items) {
        for (const path of item.paths) candidates.push({ path, category: item.kind })
      }
    }

    // 自然序与目录清单口径一致：候选按章节序号排序（第1章 优先于 第10章）
    const unique = Array.from(new Map(candidates.map(item => [item.path, item])).values()).sort((a, b) => compareNaturalName(a.path, b.path))
    const files: Array<{ path: string; category: string }> = []
    /** 保留文件 path → 内容（随结果带出，buildContextText 直接复用，避免每条消息二次读盘） */
    const fileContents = new Map<string, string>()
    const contents = await Promise.all(unique.map(async candidate => this.readContextCandidate(cwd, candidate.path)))
    for (let i = 0; i < unique.length; i++) {
      const content = contents[i]
      if (content === null) continue
      files.push(unique[i])
      fileContents.set(unique[i].path, content)
    }
    return { files, fileContents }
  }

  /**
   * 剧本上下文材料包（与 collectWriterContext 同构，只换推导表）：
   * 剧本设定 + 总纲 + 本集大纲 + 前后集 + 角色表/连续性台账 + 剧本头部声明的改编来源。
   * 只读取文件域内的相对路径；目录清单走 listScriptFiles/listOutlineFiles 的围栏口径。
   */
  private async collectScriptContext(cwd: string, currentFilePath: string): Promise<{ files: Array<{ path: string; category: string }>; fileContents: Map<string, string> }> {
    if (!isSafeRelativePath(currentFilePath)) throw new Error('当前文件路径必须是文件域内的相对路径')
    const d = C().dirNames
    const outlineDir = `${d.screenplay}/${d.screenplayOutline}`
    const bodyDir = `${d.screenplay}/${d.screenplayBody}`
    const characterRel = `${d.screenplay}/${d.screenplayCharacterFile}`
    const continuityRel = `${d.screenplay}/${d.screenplayContinuityFile}`
    const [mainOutlineFiles, outlineFiles, scriptFiles, characterContent, continuityContent] = await Promise.all([
      listOutlineFiles(cwd, d.mainOutline),
      listOutlineFiles(cwd, outlineDir),
      listScriptFiles(cwd, bodyDir),
      this.readContextCandidate(cwd, characterRel),
      this.readContextCandidate(cwd, continuityRel),
    ])
    // 来源声明在剧本正文头部；锚点是大纲时按同集号找对应的剧本正文
    const anchorBody = isScriptPath(currentFilePath)
      ? currentFilePath
      : (() => {
          const unit = parseScriptUnitNumber(currentFilePath.slice(currentFilePath.lastIndexOf('/') + 1))
          return unit === null ? null : scriptFiles.find(file => parseScriptUnitNumber(file.slice(file.lastIndexOf('/') + 1)) === unit) ?? null
        })()
    let sources: string[] = []
    if (anchorBody) {
      const content = await this.readContextCandidate(cwd, anchorBody)
      if (content !== null) {
        // 头部路径是模型可写的自由文本：只接受工作空间内的安全相对路径，拒绝越界与 .inkmind，
        // 否则后续 join(cwd, path) 会读到工作空间外或配置目录
        sources = parseScript(content, { fileName: anchorBody }).header.sources
          .map(source => source.path)
          .filter(path => isSafeRelativePath(path) && !path.split(/[\\/]/).some(isInkmindPathSegment))
      }
    }
    const plan = planScriptContext({
      anchorRelPath: currentFilePath,
      mainOutlineFiles,
      outlineFiles,
      scriptFiles,
      sources,
      hasCharacterFile: characterContent !== null,
      hasContinuityFile: continuityContent !== null,
    })
    writeLog('info', 'agent', `script_context_planned anchor=${plan.anchorRelPath} unit=${plan.unitNumber ?? '-'} items=${plan.items.map(item => `${item.kind}[${item.paths.length}] ${item.note}`).join(' | ')}`)
    const candidates: Array<{ path: string; category: string }> = []
    // 创作宪章是跨轨写作约束；剧本设定是剧本轨专属约束，两者同时注入
    candidates.push({ path: `${d.design}/${d.designCharterFile}`, category: 'charter' })
    for (const item of plan.items) {
      for (const path of item.paths) candidates.push({ path, category: item.kind })
    }
    const unique = Array.from(new Map(candidates.map(item => [item.path, item])).values()).sort((a, b) => compareNaturalName(a.path, b.path))
    const files: Array<{ path: string; category: string }> = []
    const fileContents = new Map<string, string>()
    const contents = await Promise.all(unique.map(async candidate => this.readContextCandidate(cwd, candidate.path)))
    for (let i = 0; i < unique.length; i++) {
      const content = contents[i]
      if (content === null) continue
      files.push(unique[i])
      fileContents.set(unique[i].path, content)
    }
    return { files, fileContents }
  }

  private async buildContextText(
    cwd: string,
    files: Array<{ path: string; category: string }>,
    fileContents: Map<string, string>,
    readGrant?: TaskReadGrant,
  ): Promise<string> {
    const chunks: string[] = []
    const seen = new Set([contextPathKey(cwd, C().paths.workspaceInstructionsFile)])
    for (const file of files) {
      const key = contextPathKey(cwd, file.path)
      if (seen.has(key)) continue
      seen.add(key)
      // 内容在 collectWriterContext 读盘时已随结果带出：直接复用，消除同一批文件每条消息双读
      const content = fileContents.get(file.path)
      if (content === undefined) continue // 类型收窄：files 与 fileContents 同循环同源产生，实际不会缺失
      chunks.push(`【${file.category}｜${normalizeContextPath(file.path)}】\n${content}`)
    }
    // 任务级 grant：显式选中的文件内容随快照注入；挂载的目录只给路径，
    // 目录内文件与子目录由模型按需 read（整棵预注入会随目录规模炸掉上下文）
    if (readGrant) {
      const grantedFiles = await readGrant.readSelectedFiles()
      for (const file of grantedFiles) {
        const key = contextPathKey(cwd, file.path)
        if (seen.has(key)) continue
        seen.add(key)
        chunks.push(`【用户选择｜${normalizeContextPath(file.path)}】\n${file.content}`)
      }
      for (const directory of await readGrant.readSelectedDirectories()) {
        chunks.push(`【用户选择的文件夹｜${normalizeContextPath(directory)}】\n其中的文件与子目录可按需读取。`)
      }
    }
    return chunks.length ? `写作上下文（仅供读取）：\n${chunks.join('\n\n')}` : ''
  }

}

function logAgentError(message: string, error: unknown): void {
  writeLog('error', 'agent', `${message}: ${describeErrorDetail(error)}`)
}

/** 错误 → EAGENT_* 编码结构（模块内 runChat/startPendingTask 自用；导出供单测直调） */
export function toAgentError(error: unknown, fallback: 'EAGENT_MODEL' | 'EAGENT_CONFIG' = 'EAGENT_MODEL') {
  const message = describeError(error)
  const codePatterns: Array<[RegExp, 'EAGENT_NO_KEY' | 'EAGENT_PERM' | 'EAGENT_PATH']> = [
    [/API Key|未配置/, 'EAGENT_NO_KEY'],
    [/权限/, 'EAGENT_PERM'],
    [/路径/, 'EAGENT_PATH'],
  ]
  const code = codePatterns.find(([pattern]) => pattern.test(message))?.[1] ?? fallback
  return { code, message }
}

