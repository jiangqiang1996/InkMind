// 16-global-assistant 全局助手 IPC 处理器（小说列表页对话窗）。
// 会话经 SessionManager 的伪小说会话 ID（globalAssistant.sessionId）承载：
// cwd = 工作空间根（历史/草稿落点），事件经 WindowManager.getWebContents 特判投递列表窗。
// 十三类全局变更（constants globalAssistant.confirmCardLabels 同源）由模型经全局工具创建确认卡，本模块的执行器在用户确认后落地——
// 模型永远无法静默改全局配置（与文件写入的安全姿态一致）。外部小说导入无确认卡：弹窗「确定导入」
// 只登记来源授权并把一条等价指令送进全局助手对话，导入全程由模型在对话内按流程走完
// （置备 → 识别书名 → 搬运正文 → 归纳设计层 → 收口）。
import { ipcMain } from 'electron'
import { dirname, join, isAbsolute, relative, resolve } from 'node:path'
import { copyFile, lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import type { WindowManager } from '../window-manager.js'
import { C } from '../../shared/app-config.js'
import { pathContains } from '../fs/path-fence.js'
import { CONSTANTS_FILE, INKMIND_DIR } from '../../shared/protocol.js'
import { replacePlaceholder } from '../../shared/text-template.js'
import { agentLabels } from '../../shared/types/agent.js'
import type { SubSessionEventPayload, DonePayload } from '../../shared/types/agent.js'
import type { PipelinePauseReason, PipelineRunStatus, PipelineUnitStatus } from '../../shared/types/pipeline.js'
import type { SubSessionInternalEvent } from '../agent/dsh-tools.js'
import type {
  GlobalActionConfirmResponse,
  GlobalActionDiscardResponse,
  GlobalActionListResponse,
  GlobalImportStartResponse,
  CreateNovelActionParams,
  ManageSkillsActionParams,
  UpdateMcpActionParams,
  UpdateSettingsActionParams,
  UpdateToolBindingsActionParams,
  CreatePipelineActionParams,
  RunPipelineActionParams,
  SetSettingActionParams,
  SaveCustomAgentActionParams,
  DeleteCustomAgentActionParams,
  InstallPluginActionParams,
  RemovePluginActionParams,
  RollbackVersionActionParams,
} from '../../shared/types/global-assistant.js'
import { capabilityOf } from '../agent/global-capability-tools.js'
import { requireRecord, requireString, requireStringArray, optionalHandoff, optionalModelRef, optionalPendingDelivery, optionalThinkingLevel } from './validation.js'
import { getAppConfigPath, readAppConfigStrict } from '../fs/workspace-init.js'
import { requireWorkspaceRoot } from './workspace-dir.js'
import { createNovel, getNovelRecord } from '../fs/novel-ops.js'
import { createPipelineFromTemplate } from '../pipeline/template-store.js'
import { assertBlockAgentsRegistered, assertPipelineRunInput, createAuthoringPlan, createPipeline, getPipeline, validatePipelineBlocks } from '../pipeline/definition-store.js'
import { compilePlan } from '../pipeline/compile.js'
import { hasActiveRun, liveRun } from '../pipeline/run-registry.js'
import { startPipeline } from '../pipeline/command-bus.js'
import { newRunId, readRun } from '../pipeline/records.js'
import { isImportRunning } from '../agent/import-staging.js'
import { resetWorkspaceToFactory } from '../fs/factory-reset.js'
import { applyFactoryResetRuntimeRefresh } from './factory-reset-common.js'
import { inspectPatchValuePaths, summarizePipelineRun } from '../agent/global-tools.js'
import { getActiveWindowManager } from '../active-window-manager.js'
import { runDelegatedNovelTask, abortDelegatedRun, attachGlobalDelegateWindowManager, registerDelegatedRun, releaseDelegatedRun } from '../agent/global-delegate.js'
import { draftsRootDir } from '../agent/global-mount-registry.js'
import { isSafeRelativePath } from '../../shared/rel-path.js'
import { isInkmindPathSegment } from '../fs/workspace-path-guard.js'
import {
  registerGlobalActionExecutor,
  onGlobalActionChanged,
  listGlobalActions,
  startGlobalAction,
  discardGlobalAction,
  clearGlobalActions,
} from '../agent/global-action-store.js'
import {
  resolveImportSources,
  attachImportStagingWindowManager,
} from '../agent/import-staging.js'
import { isMountedDir, registerMountedPaths, registerImportIntent, clearMountedPaths, clearAllMountedPaths } from '../agent/global-mount-registry.js'
import { getSessionManager } from './agent.js'
import { assertAgentScopeForList, listScopedAgents } from './agent-scope.js'
import { listCustomAgents } from '../fs/custom-agent-store.js'
import { persistSkillBindings } from '../fs/agent-config.js'
import { updateAgentToolBindings } from '../fs/tool-binding-edit.js'
import { isLoaderProtectedConfigPath, reloadAppConstants } from '../app-config.js'
import { writeJson } from '../fs/json-ops.js'
import { parseMcpConfig, saveMcpConfigText } from '../mcp/mcp-config.js'
import { installSkillsFromDirectory, uninstallSkill, loadSkillBindings, createSkill } from '../skills/skills-manager.js'
import { invalidateFlavorLexiconCache } from '../skills/body-inspect-context.js'
import { writeLog } from '../logger.js'
import { withSettingsFileLock, withConfigWriteLock } from '../settings/settings-write-queue.js'

import { describeError } from '../../shared/error-text.js'
function requireSessionManager() {
  const sessionManager = getSessionManager()
  if (!sessionManager) throw new Error('会话引擎未就绪')
  return sessionManager
}

type PipelineUiLabelKey = keyof ReturnType<typeof C>['pipeline']['ui']

const PIPELINE_UNIT_STATUS_ORDER: readonly PipelineUnitStatus[] = [
  'pending', 'running', 'completed', 'satisfied', 'failed', 'skipped', 'interrupted',
]
const PIPELINE_UNIT_STATUS_LABEL_KEYS: Record<PipelineUnitStatus, PipelineUiLabelKey> = {
  pending: 'statusPending',
  running: 'statusRunning',
  completed: 'statusCompleted',
  satisfied: 'statusSatisfied',
  failed: 'statusFailed',
  skipped: 'statusSkipped',
  interrupted: 'statusInterrupted',
}
const PIPELINE_PAUSE_REASON_LABEL_KEYS: Record<PipelinePauseReason, PipelineUiLabelKey> = {
  user: 'pauseUser',
  network: 'pauseNetwork',
  auth: 'pauseAuth',
  recovery: 'pauseRecovery',
}
const PIPELINE_RUN_OUTCOME_LABEL_KEYS: Record<PipelineRunStatus, PipelineUiLabelKey> = {
  pending: 'runPending',
  running: 'runRunning',
  paused: 'runPaused',
  completed: 'runCompleted',
  completed_with_warnings: 'runCompletedWithWarnings',
  partial: 'runPartial',
  failed: 'runFailed',
  aborted: 'runAborted',
  deadline: 'runDeadline',
}

function pipelineUnitStatusLabel(status: PipelineUnitStatus): string {
  return C().pipeline.ui[PIPELINE_UNIT_STATUS_LABEL_KEYS[status]]
}

function pipelinePauseReasonLabel(reason: PipelinePauseReason | undefined): string {
  return reason
    ? C().pipeline.ui[PIPELINE_PAUSE_REASON_LABEL_KEYS[reason]]
    : C().pipeline.ui.runPaused
}

function pipelineRunOutcomeLabel(status: PipelineRunStatus): string {
  return C().pipeline.ui[PIPELINE_RUN_OUTCOME_LABEL_KEYS[status]]
}

function formatPipelineRetryAt(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.valueOf()) ? value : date.toLocaleString('zh-CN')
}

/** 技能绑定目标代理的展示名：只接受内置代理（绑定矩阵的键面）。
 *  自定义代理的技能集在注册记录里维护，写进矩阵会静默无效——这里直接中文拒绝。 */
async function resolveSkillAgentLabel(agentDir: string, agentId: string): Promise<string> {
  const builtin = agentLabels()
  if (Object.hasOwn(builtin, agentId)) return builtin[agentId as keyof typeof builtin]
  const custom = (await listCustomAgents(agentDir)).find(agent => agent.id === agentId)
  if (custom) throw new Error(`自定义代理「${custom.name}」的技能集在「设置 → 自定义代理」中维护，技能绑定只支持内置代理`)
  throw new Error(`代理 ID 无效: ${agentId}`)
}

function globalSessionId(): string {
  return C().globalAssistant.sessionId
}
/** 确认卡委派进度中继（§五-2）：建书后置/导入经 runDelegatedNovelTask 后台执行时，
 * 子会话事件以合成父任务宿主进列表窗全局对话，进度以 SubAgentCard 呈现（原先只走日志）。
 * 合成父任务 ID 按确认卡 ID 稳定派生（真源 globalAssistant.delegateParentTaskPrefix），
 * 渲染层据此前缀建流式宿主消息并归属卡片；收尾经既有 AGENT_DONE/AGENT_ERROR 定格宿主。 */
function createDelegateRelay(windowManager: WindowManager, actionId: string, label: string) {
  const taskId = `${C().globalAssistant.delegateParentTaskPrefix}${actionId}`
  const sendSubSession = (payload: SubSessionEventPayload): void => {
    try {
      windowManager.getListWebContents()?.send(C().ipcChannels.AGENT_SUB_SESSION_EVENT, payload)
    } catch (err) {
      console.error(`[global-assistant] 委派进度转发失败 action=${actionId}:`, err)
    }
  }
  const relay = (subTaskId: string, subAgentId: string, event: SubSessionInternalEvent): void => {
    if (event.type === 'start') {
      sendSubSession({ taskId, subTaskId, agentId: subAgentId, phase: 'start', label, ...(typeof event.depth === 'number' ? { depth: event.depth } : {}) })
    } else if (event.type === 'text_delta') {
      sendSubSession({ taskId, subTaskId, agentId: subAgentId, phase: 'delta', delta: event.delta })
    } else if (event.type === 'reasoning_delta') {
      sendSubSession({ taskId, subTaskId, agentId: subAgentId, phase: 'reasoning', delta: event.delta })
    } else if (event.type === 'tool_start' || event.type === 'tool_end') {
      sendSubSession({
        taskId, subTaskId, agentId: subAgentId, phase: 'tool',
        tool: event.tool, toolPhase: event.type === 'tool_start' ? 'start' : 'end',
        ...(event.callId ? { callId: event.callId } : {}),
        ...(event.type === 'tool_start' && event.paramsSummary ? { paramsSummary: event.paramsSummary } : {}),
        ...(event.type === 'tool_end' && event.resultSummary ? { resultSummary: event.resultSummary } : {}),
        ...(event.type === 'tool_end' && typeof event.success === 'boolean' ? { success: event.success } : {}),
      })
    } else if (event.type === 'done') {
      sendSubSession({
        taskId, subTaskId, agentId: subAgentId, phase: 'done',
        ...(event.summary ? { summary: event.summary } : {}),
        })
    } else if (event.type === 'error') {
      sendSubSession({ taskId, subTaskId, agentId: subAgentId, phase: 'error', ...(event.error ? { error: event.error } : {}) })
    }
  }
  const settle = (ok: boolean, message: string): void => settleSyntheticHost(windowManager, actionId, ok, message)
  return { relay, settle }
}

/** 合成宿主收尾（子会话卡片中继与导入主通道中继共用）：AGENT_DONE/AGENT_ERROR 定格列表窗宿主消息 */
function settleSyntheticHost(windowManager: WindowManager, actionId: string, ok: boolean, message: string): void {
  const list = windowManager.getListWebContents()
  if (!list) return
  const taskId = `${C().globalAssistant.delegateParentTaskPrefix}${actionId}`
  try {
    if (ok) {
      const payload: DonePayload = { taskId, finishReason: 'stop' }
      list.send(C().ipcChannels.AGENT_DONE, payload)
    } else {
      list.send(C().ipcChannels.AGENT_ERROR, { taskId, error: { code: 'EAGENT_MODEL', message } })
    }
  } catch (err) {
    console.error(`[global-assistant] 委派收尾转发失败 action=${actionId}:`, err)
  }
}


/** 列表页代理解析（缺省回全局助手代理）：注册表口径校验（内置 labels 键集 ∪ 自定义代理 ID）
 *  + 作用域裁决（scope-matrix / custom-agents 真源）——novel 域代理在列表页一律拒绝 */
async function resolveListAgent(value: unknown): Promise<string> {
  let agentId: string
  if (value === undefined) {
    agentId = C().globalAssistant.agentId
  } else if (typeof value === 'string' && value.trim()) {
    agentId = value.trim()
  } else {
    throw new Error('全局助手代理无效')
  }
  const dir = join(await requireWorkspaceRoot(), INKMIND_DIR)
  const known = Object.hasOwn(agentLabels(), agentId)
    || (await listCustomAgents(dir)).some(item => item.id === agentId)
  if (!known) throw new Error('全局助手代理无效')
  await assertAgentScopeForList(agentId)
  return agentId
}

/** 文件范围 fail-closed：全局会话只接受外部绝对路径（相对路径可拼接出工作空间内容，一律拒绝） */
function requireAbsoluteContextFiles(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > C().limits.externalPickMaxFileCount) throw new Error('上下文文件参数无效')
  const files: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim()) throw new Error('上下文文件参数无效')
    const path = item.trim()
    if (!isAbsolute(path)) throw new Error('全局助手会话仅支持挂载外部文件（绝对路径）')
    files.push(path)
  }
  return files
}

// ── 确认卡执行器辅助 ──

/** 草稿源路径逐段拒绝链接，并在 realpath 维度确认仍位于 draftsRoot 内 */
async function assertDraftSourceInside(root: string, source: string): Promise<void> {
  let rootInfo
  try {
    rootInfo = await lstat(root)
    const rootReal = await realpath(root)
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
      throw new Error(C().globalAssistant.draftSourceInvalid)
    }
    const rel = relative(resolve(root), resolve(source))
    let current = resolve(root)
    for (const segment of rel.split(/[\\/]/).filter(Boolean)) {
      current = join(current, segment)
      try {
        const info = await lstat(current)
        if (info.isSymbolicLink()) throw new Error(C().globalAssistant.draftSourceInvalid)
        const real = await realpath(current)
        if (!pathContains(rootReal, real)) throw new Error(C().globalAssistant.draftSourceInvalid)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
        throw err
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(C().globalAssistant.draftSourceInvalid)
    throw err
  }
}

/** 草稿复制进新书：源路径逐段校验、源文件必须为草稿根内普通文件，目标路径做 .inkmind 与包含性复核。 */
async function copyDraftsIntoNovel(agentDir: string, novelPath: string, drafts: CreateNovelActionParams['drafts']): Promise<number> {
  const root = draftsRootDir(agentDir)
  let copied = 0
  for (const draft of drafts) {
    if (!isSafeRelativePath(draft.targetPath)) {
      // 模型提供的路径自由可控：占位符替换单源 replacePlaceholder（$& 等序列不被解释）
      throw new Error(replacePlaceholder(C().globalAssistant.draftTargetPathInvalid, '{path}', draft.targetPath))
    }
    // 配置目录黑名单（与写车道 enforceWritePermission 同口径）：建书草稿不得把 .inkmind/ 覆盖层
    // （constants.json、agents/tool-bindings.json、skills/<id>/SKILL.md 等）当作落点绕过宿主写纪律
    if (draft.targetPath.split(/[\\/]/).some(isInkmindPathSegment)) {
      throw new Error(replacePlaceholder(C().globalAssistant.draftTargetPathInvalid, '{path}', draft.targetPath))
    }
    if (!isSafeRelativePath(draft.draftName) || !isSafeRelativePath(draft.fileName)) {
      throw new Error(C().globalAssistant.draftPathInvalid)
    }
    const source = resolve(root, draft.draftName, draft.fileName)
    if (!pathContains(resolve(root), source)) throw new Error(C().globalAssistant.draftPathInvalid)
    await assertDraftSourceInside(root, source)
    let sourceInfo
    try {
      sourceInfo = await lstat(source)
      const realSource = await realpath(source)
      const realRoot = await realpath(root)
      if (sourceInfo.isSymbolicLink() || !sourceInfo.isFile() || !pathContains(realRoot, realSource)) {
        throw new Error(C().globalAssistant.draftSourceInvalid)
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(C().globalAssistant.draftSourceInvalid)
      throw err
    }
    const target = resolve(novelPath, draft.targetPath)
    if (!pathContains(resolve(novelPath), target)) throw new Error(C().globalAssistant.draftPathInvalid)
    await mkdir(dirname(target), { recursive: true })
    // mkdir 后复核源文件与目标父目录的 realpath 包含性，缩小检查到复制之间的链接替换窗口
    await assertDraftSourceInside(root, source)
    const realNovel = await realpath(novelPath)
    const realTargetParent = await realpath(dirname(target))
    if (!pathContains(realNovel, realTargetParent)) throw new Error(C().globalAssistant.draftPathInvalid)
    await copyFile(source, target)
    copied++
  }
  return copied
}

/** 严格读取 constants 覆盖层：仅 ENOENT 视为空配置，JSON/形状损坏先备份再拒绝写入。 */
async function readSettingsOverlayStrict(filePath: string): Promise<Record<string, unknown>> {
  let raw: string
  try {
    raw = await readFile(filePath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new Error(`${C().globalAssistant.settingsOverlayCorrupt}：${String(err)}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch (err) {
    try {
      await mkdir(dirname(filePath), { recursive: true })
      await writeFile(`${filePath}.bak`, raw, 'utf8')
      writeLog('warn', 'main', `设置覆盖层 JSON 损坏，已备份至 ${filePath}.bak，拒绝覆盖`)
    } catch (backupError) {
      writeLog('error', 'main', `设置覆盖层 JSON 损坏且备份失败，拒绝覆盖：${String(backupError)}`)
      throw new Error(C().globalAssistant.settingsOverlayBackupFailed)
    }
    throw new Error(`${C().globalAssistant.settingsOverlayCorrupt}：${describeError(err)}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    try {
      await mkdir(dirname(filePath), { recursive: true })
      await writeFile(`${filePath}.bak`, raw, 'utf8')
      writeLog('warn', 'main', `设置覆盖层形状非法，已备份至 ${filePath}.bak，拒绝覆盖`)
    } catch (backupError) {
      writeLog('error', 'main', `设置覆盖层形状非法且备份失败，拒绝覆盖：${String(backupError)}`)
      throw new Error(C().globalAssistant.settingsOverlayBackupFailed)
    }
    throw new Error(C().globalAssistant.settingsOverlayShapeInvalid)
  }
  return parsed as Record<string, unknown>
}

/** 设置覆盖层深写入：点路径逐段下钻（中间段非对象即抛，防止 patch 破坏既有结构）。
 *  原型污染防御：逐段拒绝危险键（与建卡侧 global-tools 同口径）——执行时刻的保护键复核
 *  仅覆盖 protectedConfigKeys，绕过保护清单的 Object.prototype 写入面必须在落盘入口拦截 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** 对象值按同层键深合并（保留覆盖层既有兄弟键），避免 patch 子对象时把先前保存的兄弟覆盖丢掉 */
function mergeObjectPatch(target: Record<string, unknown>, patch: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(patch)) {
    const existing = target[key]
    if (isPlainObject(existing) && isPlainObject(value)) mergeObjectPatch(existing, value)
    else target[key] = value
  }
}

function deepSetPatch(target: Record<string, unknown>, patch: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(patch)) {
    const segments = key.split('.')
    // 危险段防线：__proto__/constructor/prototype 任一命中即整键拒绝（错误文案与建卡侧一致）
    if (segments.some(segment => segment === '__proto__' || segment === 'constructor' || segment === 'prototype')) {
      throw new Error(`键 ${key} 含危险段（__proto__/constructor/prototype），拒绝修改`)
    }
    let node = target
    for (const segment of segments.slice(0, -1)) {
      const next = node[segment]
      if (next === undefined) node[segment] = {}
      else if (!next || typeof next !== 'object' || Array.isArray(next)) throw new Error(`设置键路径冲突（${segment} 不是对象）: ${key}`)
      node = node[segment] as Record<string, unknown>
    }
    const leaf = segments[segments.length - 1]
    const existing = node[leaf]
    if (isPlainObject(existing) && isPlainObject(value)) mergeObjectPatch(existing, value)
    else node[leaf] = value
  }
}
function requireGlobalWindow(windowManager: WindowManager, event: Electron.IpcMainInvokeEvent | null | undefined): void {
  // 全局通道（对话/会话控制/确认卡）只服务小说列表窗：正向校验 sender 必须是列表窗 webContents。
  // 此前为反向拒绝（仅挡小说窗口），设置窗等其他受信窗口可通过守卫执行建书/导入/改设置等
  // 高权限确认卡——白名单式归属校验（fail-closed）收敛到单一守卫供全部全局 handler 复用
  const listWebContents = windowManager.getListWebContents()
  if (!event?.sender || !listWebContents || event.sender !== listWebContents) {
    throw new Error('全局助手仅在小说列表窗口可用')
  }
}

/** 关窗钩子与确认卡创建订阅的挂载标记（两处订阅均为模块寿命，无退订时机，故只挂一次） */
let globalAssistantHooksMounted = false

export function registerGlobalAssistantIpc(windowManager: WindowManager): void {
  // 列表窗关闭 → SessionManager.dispose(GLOBAL_ID)（WindowManager.unregisterGlobalSession 触发）
  // 之外，本模块同步清理确认卡与挂载登记（内存态随会话生命周期释放）。
  // 挂载登记键随渲染层会话轮换派生（UUID sessionId，回落 agent:<id>），逐一枚举不可行：
  // 关窗即全局助手生命周期终点，全量释放防 Map 无界增长
  // 模块级布尔防重复挂载（与 ipc/image.ts imageWindowClosedHookMounted 同姿态）：
  // 两处订阅的退订函数无处安放，重复注册即在
  // EventEmitter 上净增监听器 → 单条事件被放大成 N 份清理与 N 份推送
  if (!globalAssistantHooksMounted) {
    globalAssistantHooksMounted = true
    // 委派执行器共享窗口路由（后台 cwd 登记/列表窗事件投递/广播）：注册一次，与订阅同寿命
    attachGlobalDelegateWindowManager(windowManager)
    attachImportStagingWindowManager(windowManager)
    windowManager.onNovelWindowClosed(novelId => {
      if (novelId !== globalSessionId()) return
      clearGlobalActions()
      clearAllMountedPaths()
    })

    onGlobalActionChanged(card => {
      const contents = windowManager.getListWebContents()
      if (!contents) return
      try {
        contents.send(C().ipcChannels.GLOBAL_ACTION_CHANGED, card)
      } catch (error) {
        // 窗口销毁窗口期的 send 抛错会从 saveGlobalAction 的发射器冒出去，打断确认卡落盘回执
        console.warn('[global-assistant] 确认卡状态广播失败（窗口已销毁）:', error)
      }
    })
  }

  // ── 对话与会话控制（薄委托 SessionManager；入口强制全局约束） ──

  ipcMain.handle(C().ipcChannels.GLOBAL_CHAT, async (event, data: unknown) => {
    requireGlobalWindow(windowManager, event)
    const input = requireRecord(data, '全局对话参数无效')
    // 列表窗归属校验由 requireGlobalWindow 统一执行。
    const root = await requireWorkspaceRoot()
    const agentId = await resolveListAgent(input.agentId)
    const text = requireString(input.text, '对话内容无效', C().validation.chatTextMaxLength)
    const userContextFiles = requireAbsoluteContextFiles(input.userContextFiles)
    const sessionId = input.sessionId === undefined
      ? undefined
      : requireString(input.sessionId, '会话 ID 无效', C().validation.sessionIdMaxLength)
    // 会话锚点惰性注册/刷新（工作空间迁移后 cwd 随下一次对话自动更新）
    windowManager.registerGlobalSession(root)
    // 挂载登记：键与 SessionManager 的 scope.sessionId 同口径（无 sessionId 回落 agent:<id>），
    // 全局工具的「已挂载路径」判定据此命中
    if (userContextFiles) registerMountedPaths(sessionId ?? `${C().paths.agentSessionPrefix}${agentId}`, userContextFiles)
    return requireSessionManager().chat(globalSessionId(), {
      agentId,
      text,
      ...(sessionId ? { sessionId } : {}),
      ...(userContextFiles ? { userContextFiles } : {}),
      // 本轮临时模型覆盖：缺省走生效绑定逻辑，会话键不变跨模型续聊
      ...(input.modelId === undefined ? {} : { modelId: optionalModelRef(input.modelId) }),
      // 本轮临时思考变体：优先级高于绑定级与目录默认档，不落盘（与小说窗 agent:chat 同口径）
      ...(input.thinkingLevel === undefined ? {} : { thinkingLevel: optionalThinkingLevel(input.thinkingLevel) }),
      // 运行中发送的投递方式：缺省插话（steer），排队（queue）显式传入
      ...(input.delivery === undefined ? {} : { delivery: optionalPendingDelivery(input.delivery) }),
      // 跨代理上下文接力（与小说窗 agent:chat 同口径）：本会话切过代理时首轮携带上轮文字稿
      ...(input.handoff === undefined ? {} : { handoff: optionalHandoff(input.handoff) }),
    })
  })

  // 待送达消息管理（列表窗）：提升为插话 / 改为排队 / 撤回（与小说窗共用 SessionManager 台账）
  ipcMain.handle(C().ipcChannels.GLOBAL_PENDING_UPDATE, async (event, data: unknown) => {
    requireGlobalWindow(windowManager, event)
    const input = requireRecord(data, '待送达操作参数无效')
    const pendingId = requireString(input.pendingId, '待送达标识无效', C().validation.taskIdMaxLength)
    if (input.action !== 'promote' && input.action !== 'demote' && input.action !== 'cancel') throw new Error('待送达操作无效')
    return requireSessionManager().updatePending(globalSessionId(), pendingId, input.action)
  })

  // 消息操作族（回退/编辑/重新生成/分支）：列表窗全局助手与右栏同一会话内核
  ipcMain.handle(C().ipcChannels.GLOBAL_FORK_SESSION, async (event, data: unknown) => {
    requireGlobalWindow(windowManager, event)
    const input = requireRecord(data, '回退参数无效')
    const targetId = requireString(input.targetId, C().uiMessages.forkNoTarget, C().validation.taskIdMaxLength)
    const sessionId = input.sessionId === undefined ? undefined : requireString(input.sessionId, '会话 ID 无效', C().validation.sessionIdMaxLength)
    const targetSessionId = input.targetSessionId === undefined
      ? undefined
      : requireString(input.targetSessionId, '分支目标会话 ID 无效', C().validation.sessionIdMaxLength)
    return requireSessionManager().forkSession(globalSessionId(), { ...(sessionId === undefined ? {} : { sessionId }), targetId, ...(targetSessionId === undefined ? {} : { targetSessionId }) })
  })

  ipcMain.handle(C().ipcChannels.GLOBAL_SWITCH_AGENT, async (event, data: unknown) => {
    requireGlobalWindow(windowManager, event)
    const input = requireRecord(data, '切换代理参数无效')
    const sessionId = input.sessionId === undefined ? undefined : requireString(input.sessionId, '会话 ID 无效', C().validation.sessionIdMaxLength)
    // 会话锚点与 GLOBAL_CHAT 同款惰性注册：首聊前切代理也须有 cwd——否则会话引擎按
    // 「窗口未打开」拒绝（幽灵防御），且旧路径建出的 state 是 cwd 缺失的半成品
    windowManager.registerGlobalSession(await requireWorkspaceRoot())
    return requireSessionManager().switchAgent(globalSessionId(), await resolveListAgent(input.agentId), sessionId)
  })
  ipcMain.handle(C().ipcChannels.GLOBAL_NEW_SESSION, async (event, data: unknown) => {
    requireGlobalWindow(windowManager, event)
    const input = data === undefined ? {} : requireRecord(data, '新会话参数无效')
    const agentId = input.agentId === undefined ? undefined : await resolveListAgent(input.agentId)
    const sessionId = input.sessionId === undefined ? undefined : requireString(input.sessionId, '会话 ID 无效', C().validation.sessionIdMaxLength)
    // 与 GLOBAL_SWITCH_AGENT 同款锚点惰性注册（首聊前新建会话同样需要 cwd）
    windowManager.registerGlobalSession(await requireWorkspaceRoot())
    // 拒绝路径零副作用契约：newSession 返回 rotated:false（task_running）时渲染层放弃轮换、
    // 保留本地状态——确认卡与挂载登记必须原样保留（确认卡无持久化，先行清空即静默丢失
    // 待确认项，且旧上下文仍在运行，卡上参数依然有效）。因此先问会话引擎能否轮换，
    // 仅在轮换成功后才执行清理。
    const result = await requireSessionManager().newSession(globalSessionId(), agentId, sessionId)
    // 新会话 = 上下文重置：确认卡与挂载登记一并清空（过期参数不得在新上下文被确认执行）。
    // 挂载键全量清空（clearAllMountedPaths）：登记键随渲染层会话轮换派生（UUID sessionId，
    // 回落 agent:<id>——含自定义代理），仅清默认代理的 agent:global 键会残留其余挂载登记，
    // 新上下文仍被全局工具判「已挂载」（与列表窗关闭钩子的全量释放同口径）
    if (result.rotated) {
      clearGlobalActions()
      clearAllMountedPaths()
    }
    return result
  })

  // 列表页代理清单（作用域裁决后的可见集）：渲染层 globalAssistant store 的唯一数据源，
  // 替代其本地镜像白名单逻辑；scope ∈ {list, both} 的内置代理入选，目录映射语义对列表页不存在
  ipcMain.handle(C().ipcChannels.GLOBAL_LIST_AGENTS, async (event) => {
    // 与全部全局 handler 同口径：sender 归属列表窗校验（fail-closed 统一姿态，只读通道不豁免）
    requireGlobalWindow(windowManager, event)
    // 列表页代理清单（作用域裁决后的可见集）：渲染层 globalAssistant store 的唯一数据源；
    // 内置 ∪ 自定义合并与作用域过滤经 agent-scope 单一实现，列表页无目录映射语义
    return {
      agents: await listScopedAgents(
        scope => scope === 'list' || scope === 'both',
        () => ({ directory: null, trigger: 'manual' }),
      ),
    }
  })

  ipcMain.handle(C().ipcChannels.GLOBAL_ABORT, async (event, data: unknown) => {
    requireGlobalWindow(windowManager, event)
    const input = data === undefined ? {} : requireRecord(data, '中止任务参数无效')
    const taskId = input.taskId === undefined ? undefined : requireString(input.taskId, '任务 ID 无效', C().validation.taskIdMaxLength)
    return requireSessionManager().abort(globalSessionId(), taskId)
  })
  ipcMain.handle(C().ipcChannels.GLOBAL_CLEAR_SESSION, async (event, data: unknown) => {
    requireGlobalWindow(windowManager, event)
    const input = requireRecord(data, '清除会话参数无效')
    // 会话销毁入口（历史条目删除/清空/容量淘汰）：支持单键与批量，批量免逐条往返
    const single = input.sessionId === undefined ? undefined : requireString(input.sessionId, '会话 ID 无效', C().validation.sessionIdMaxLength)
    const batch = input.sessionIds === undefined ? [] : requireStringArray(input.sessionIds, '会话 ID 列表无效', C().validation.sessionIdMaxLength, C().validation.maxSessionIdsPerDiscard)
    const sessionIds = single === undefined ? batch : [single, ...batch]
    if (sessionIds.length === 0) throw new Error('会话 ID 无效')
    // 拒绝路径零副作用（与 GLOBAL_NEW_SESSION 同口径）：discardSessions 在 task_running 时返回
    // { discarded: [] } 且不抛错——先清挂载登记会让在途任务模型后续 import_novel/manage_skills
    // 的挂载与导入授权判定全失配，误报「文件未在本会话挂载」。因此先问会话引擎能否销毁，
    // 仅在销毁成功后才释放对应会话的挂载登记。
    const result = await requireSessionManager().discardSessions(globalSessionId(), sessionIds)
    for (const sessionId of result.discarded) clearMountedPaths(sessionId)
    return result
  })
  // 导入外部小说（弹窗「确定导入」的唯一出口）：本频道只登记来源授权；对话轮由渲染层
  // store 随后经 GLOBAL_CHAT 发起（模板取自常量 novelImport.assistantTemplate，路径放在句末，
  // 避免「<路径> 小说」相邻被模型误读成路径的一部分）。导入本体（建匿名书 / 全量复制 / 识别书名 /
  // 搬运正文 / 归纳设计层 / 收口）由模型在对话内完成。
  ipcMain.handle(C().ipcChannels.GLOBAL_IMPORT_START, async (event, data: unknown): Promise<GlobalImportStartResponse> => {
    requireGlobalWindow(windowManager, event)
    const input = requireRecord(data, '导入参数无效')
    const sources = await resolveImportSources(input.sources)
    const agentId = await resolveListAgent(input.agentId)
    // 授权登记键与随后的对话轮同键（GLOBAL_CHAT：historyKey = sessionId ?? agent:<id>）：
    // 键不一致时 import_novel 的授权闸门找不到登记，导入第一步就会被拒
    const sessionId = input.sessionId === undefined
      ? `${C().paths.agentSessionPrefix}${agentId}`
      : requireString(input.sessionId, '会话 ID 无效', C().validation.sessionIdMaxLength)
    registerImportIntent(sessionId, sources)
    writeLog('info', 'main', `[global-assistant] 导入授权登记 源=${sources.length} agent=${agentId}`)
    return { started: true }
  })

  // ── 确认卡队列 ──

  ipcMain.handle(C().ipcChannels.GLOBAL_ACTION_LIST, async (event): Promise<GlobalActionListResponse> => {
    requireGlobalWindow(windowManager, event)
    return { actions: listGlobalActions() }
  })

  ipcMain.handle(C().ipcChannels.GLOBAL_ACTION_CONFIRM, async (event, data: unknown): Promise<GlobalActionConfirmResponse> => {
    requireGlobalWindow(windowManager, event)
    const input = requireRecord(data, '确认卡参数无效')
    const actionId = requireString(input.actionId, '确认卡 ID 无效')
    // 确认卡可改参数白名单已清空（导入卡移除后无任何卡支持覆盖），入参携带 overrides 直接拒绝
    if (input.overrides !== undefined) throw new Error('确认卡不支持修改参数')
    const action = startGlobalAction(actionId)
    if (!action) throw new Error('确认卡不存在、已放弃或正在执行')
    return { action }
  })

  ipcMain.handle(C().ipcChannels.GLOBAL_ACTION_DISCARD, async (event, data: unknown): Promise<GlobalActionDiscardResponse> => {
    requireGlobalWindow(windowManager, event)
    const input = requireRecord(data, '放弃确认卡参数无效')
    const actionId = requireString(input.actionId, '确认卡 ID 无效')
    // 执行中放弃同步中止其委派执行（建书后置/导入在途烧 token 写盘，卡片消失不得继续）
    abortDelegatedRun(actionId)
    return { discarded: discardGlobalAction(actionId) }
  })

  // ── 执行器注册（kind → 落地逻辑；确认时刻重跑全部预检） ──

  const executeCreateProject = async (card: Parameters<Parameters<typeof registerGlobalActionExecutor>[1]>[0]) => {
    const params = card.params as CreateNovelActionParams
    // 项目类型以确认卡种类为准（createScreenplay 恒为 screenplay；createNovel 兼容 params.kind 覆盖）
    const kind: 'novel' | 'screenplay' = card.kind === 'createScreenplay' || params.kind === 'screenplay'
      ? 'screenplay'
      : 'novel'
    const kindLabel = kind === 'screenplay' ? '剧本' : '小说'
    const listLabel = kind === 'screenplay' ? '剧本列表' : '小说列表'
    // 中止登记先于建项目（长耗时前置作业）：放弃卡片若已到达，控制器已被 abort，
    // runDelegatedNovelTask 复用同键控制器并在入口即中止（不再建会话/委派后置任务）
    registerDelegatedRun(card.id)
    try {
      if (!Array.isArray(params.drafts)) throw new Error('草稿列表参数无效')
      if (params.sourceNovelId !== undefined && typeof params.sourceNovelId !== 'string') throw new Error('来源作品参数无效')
      const root = await requireWorkspaceRoot()
      const agentDir = join(root, INKMIND_DIR)
      // 书名允许重复（书号解耦：目录名=随机 ID 天然隔离），无唯一性终检
      // sourceNovelId：跨类型参考来源，createNovel 只读源项目并把必要产物复制到新项目 资料库/来源小说|来源剧本
      const novel = await createNovel(root, {
        ...(params.name ? { name: params.name } : {}),
        ...(params.author ? { author: params.author } : {}),
        ...(kind === 'screenplay' ? { kind } : {}),
        ...(params.sourceNovelId ? { sourceNovelId: params.sourceNovelId } : {}),
      }, getAppConfigPath())
      const actionWord = kind === 'screenplay' ? '建剧本' : '建书'
      // 模板的唯一作用是快速初始化流水线的区块树；模板缺失或区块代理不可用时只记留痕，项目照常建
      if (params.templateId) {
        await createPipelineFromTemplate(novel.path, agentDir, novel.id, novel.name, params.templateId)
          .catch(err => writeLog('warn', 'main', `[global-assistant] ${actionWord}模板初始化失败 id=${novel.id} templateId=${params.templateId} detail=${describeError(err)}`))
      }
      windowManager.broadcastNovelsChanged()
      // 不再自动开窗：执行完毕告知书名，用户在对应列表手动点击进入
      let copied = 0
      try {
        copied = await copyDraftsIntoNovel(agentDir, novel.path, params.drafts)
      } catch (err) {
        // 建项目成功但草稿复制失败：项目保留（目录已播种，用户可手工整理），失败原因如实回卡
        throw new Error(`${kindLabel}已创建，但草稿复制失败：${describeError(err)}`)
      }
      writeLog('info', 'main', `[global-assistant] 对话${actionWord}完成 id=${novel.id} 草稿复制=${copied}${novel.derivedFrom ? ` 来源=${novel.derivedFrom.id}` : ''}`)
      const sourceNote = novel.derivedFrom
        ? `，来源${novel.derivedFrom.kind === 'novel' ? '小说' : '剧本'}《${novel.derivedFrom.name}》参考已复制到 资料库/${novel.derivedFrom.kind === 'novel' ? '来源小说' : '来源剧本'}/`
        : ''
      const createdMessage = `${kindLabel}「${novel.name}」已创建${sourceNote}${copied > 0 ? `，${copied} 个草稿文件已就位` : ''}；请在${listLabel}中点击进入`
      if (!params.initialTask) {
        return { ok: true, message: createdMessage, novelId: novel.id }
      }
      // 后置任务直做（作品域委派执行，不开窗；问答卡落列表窗，进度以子会话卡片回全局对话）
      const progress = createDelegateRelay(windowManager, card.id, `${actionWord}后置任务「${novel.name}」执行中`)
      try {
        const outcome = await runDelegatedNovelTask({
          novelId: novel.id,
          agentId: params.initialTask.agentId,
          task: params.initialTask.task,
          ...(params.initialTask.skillIds ? { skillIds: params.initialTask.skillIds } : {}),
          abortKey: card.id,
          onSubSessionEvent: progress.relay,
        })
        writeLog('info', 'main', `[global-assistant] ${actionWord}后置任务完成 id=${novel.id} 写入=${outcome.fileChanges.length}`)
        progress.settle(true, '')
        return {
          ok: true,
          message: `${kindLabel}「${novel.name}」已创建，后置任务已完成（写入 ${outcome.fileChanges.length} 个文件）；请在${listLabel}中点击进入`,
          novelId: novel.id,
        }
      } catch (err) {
        // 项目与草稿保留，后置失败如实回卡（用户进窗后续做）
        const message = `${kindLabel}已创建，但后置任务失败：${describeError(err)}；可在${listLabel}进入工作空间继续`
        progress.settle(false, message)
        throw new Error(message)
      }
    } finally {
      // 无论建项目/草稿/广播/委派哪个阶段失败，登记都由本执行器兜底摘除；委派执行器自身也做幂等摘除。
      releaseDelegatedRun(card.id)
    }
  }
  registerGlobalActionExecutor('createNovel', executeCreateProject)
  registerGlobalActionExecutor('createScreenplay', executeCreateProject)


  registerGlobalActionExecutor('updateSettings', async card => {
    const params = card.params as UpdateSettingsActionParams
    if (!params || !params.patch || typeof params.patch !== 'object' || Array.isArray(params.patch)) {
      throw new Error('设置覆盖层参数无效')
    }
    // 保护键执行时刻复核（卡片创建到确认之间存在时间窗，覆盖层可能被外部修改）：
    // 顶级段清单 + 装载期安全锚点清单两层都查（后者覆盖 agents.webToolNames 这类嵌套锚点）
    const protectedKeys = new Set(C().globalAssistant.protectedConfigKeys)
    for (const [key, value] of Object.entries(params.patch)) {
      if (!key || protectedKeys.has(key.split('.')[0]) || isLoaderProtectedConfigPath(key)) {
        throw new Error(`键 ${key} 属受保护配置，拒绝修改`)
      }
      const nestedIssue = inspectPatchValuePaths(value, key)
      if (nestedIssue?.kind === 'danger') throw new Error(`键 ${nestedIssue.key} 含危险段（__proto__/constructor/prototype），拒绝修改`)
      if (nestedIssue) throw new Error(`键 ${nestedIssue.key} 属受保护配置，拒绝修改`)
    }
    return withSettingsFileLock(async () => {
      const root = await requireWorkspaceRoot()
      const overlayPath = join(root, INKMIND_DIR, CONSTANTS_FILE)
      // 严格区分 ENOENT 与 JSON 损坏：损坏文件先留备份，任何解析/形状错误都拒绝覆盖。
      const overlay = await readSettingsOverlayStrict(overlayPath)
      deepSetPatch(overlay, params.patch)
      await writeJson(overlayPath, overlay)
      // 本进程快照重载 + 渲染层逐域广播（全量覆盖无法细分实际变更域，从宽刷新）
      reloadAppConstants()
      for (const kind of ['selectionActions', 'agentSuggestions', 'skillBindings', 'modelBindings', 'fontSizes'] as const) {
        windowManager.broadcastRendererConfigChanged({ kind })
      }
      writeLog('info', 'main', `[global-assistant] 设置覆盖层已更新 keys=${Object.keys(params.patch).join(',')}`)
      return { ok: true, message: `设置已更新（${Object.keys(params.patch).length} 个键），常量已热重载；界面文案类改动在窗口重建后全量生效` }
    })
  })

  registerGlobalActionExecutor('updateMcp', async card => {
    const params = card.params as UpdateMcpActionParams
    // 设置页 SETTINGS_GLOBAL_SAVE 同款校验（接受口径单一真源 parseMcpConfig）：
    // 合法 JSON 但形状错误（缺 servers/条目被剔除）意味着服务器永不启动，执行入口直接拒绝
    const raw = params.content.trim()
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (err) {
      throw new Error(`MCP 配置不是合法 JSON：${describeError(err)}`)
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('MCP 配置必须是 JSON 对象')
    const servers = (parsed as Record<string, unknown>).servers
    if (servers === undefined) throw new Error('MCP 配置缺少 servers 字段')
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error('MCP 配置 servers 必须是对象')
    const accepted = parseMcpConfig(raw)
    const dropped = Object.keys(servers as Record<string, unknown>).filter(name => !Object.hasOwn(accepted, name))
    if (dropped.length) throw new Error(`MCP 服务器 ${dropped.join('、')} 配置无效：stdio 型须含非空 command 字段，streamable-http 型须含 http(s) url 字段，disabled 须为布尔`)
    // 落 settings.yaml inkmind-mcp namespace；settings/updated 事件驱动 supervisor 热重载。
    // 与设置文件写队列共用工作空间根，避免迁移期间把旧根写入 MCP 配置。
    return withSettingsFileLock(async () => {
      await requireWorkspaceRoot()
      await saveMcpConfigText(raw)
      writeLog('info', 'main', `[global-assistant] MCP 配置已更新 servers=${Object.keys(accepted).join(',') || '（空）'}`)
      return { ok: true, message: `MCP 配置已写入并热重载（服务器：${Object.keys(accepted).join('、') || '无'}）` }
    })
  })

  registerGlobalActionExecutor('updateToolBindings', async card => {
    const params = card.params as UpdateToolBindingsActionParams
    if (!params || typeof params.agentId !== 'string' || !Array.isArray(params.toolNames)) {
      throw new Error('工具权限参数无效')
    }
    const root = await requireWorkspaceRoot()
    const agentDir = join(root, INKMIND_DIR)
    // 确认时刻重跑归一与落盘（与对外 MCP 能力同一编排器）：自定义代理写注册表记录、
    // 内置代理写绑定矩阵；建卡到确认之间注册表可能变化（工具下线、MCP 服务器停用）
    const updated = await updateAgentToolBindings(agentDir, params.agentId, params.toolNames)
    windowManager.broadcastRendererConfigChanged({ kind: updated.target === 'custom' ? 'customAgents' : 'skillBindings' })
    writeLog('info', 'main', `[global-assistant] 工具权限已更新 agent=${updated.agentId} tools=${updated.toolNames.length}`)
    return {
      ok: true,
      message: `代理「${updated.label}」的工具权限已更新（${updated.toolNames.length} 个工具可见；未勾选的工具对该代理完全不可见）`,
    }
  })

  registerGlobalActionExecutor('factoryReset', async card => {
    const root = await requireWorkspaceRoot()
    // 忙判定：流水线运行与导入在途一律拒绝（两者都在清盘中被抽掉配置）
    const config = await readAppConfigStrict()
    for (const novel of config.novels) {
      if (typeof novel.id !== 'string' || !novel.id) continue
      if (hasActiveRun(novel.id) || isImportRunning(novel.id)) {
        throw new Error(C().factoryReset.ui.busy)
      }
    }
    // 双文件锁内清盘（与设置页恢复出厂同锁序：settings → config 单向嵌套）
    const report = await withSettingsFileLock(() => withConfigWriteLock(async () => {
      // 关闭全部小说窗口：清盘会把小说工作区的会话上下文与产物索引一并清掉，
      // 在途窗口继续跑会把旧配置写回已清盘的工作空间
      await windowManager.closeAllNovelWindows(C().misc.migrationWindowCloseTimeoutMs)
      // 对话路径不重启应用：运行中的网关/受管服务/常驻运行时/对外 MCP 必须当场收口，
      // 否则「已恢复出厂」之后旧供应商与旧密钥仍继续服务
      const { releaseWorkspaceBoundServices } = await import('../workspace-teardown.js')
      await releaseWorkspaceBoundServices('factory-reset')
      return resetWorkspaceToFactory(root)
    }))
    // 清盘后的运行态对账（与设置页路径共用同一收口：常量重载 + 主题对账 + 技能目录失效与广播）
    await applyFactoryResetRuntimeRefresh(windowManager)
    writeLog('warn', 'main', `[global-assistant] 对话恢复出厂设置完成 id=${card.id} 清除=${report.removedEntries.length}`)
    return {
      ok: true,
      message: `已恢复出厂设置：清除 ${report.removedEntries.length} 项自定义设置并重置为出厂基线；`
        + '全部小说产物（正文、设定、章纲等）原样保留。'
        + '本次不重启应用，重启后完全生效。',
    }
  })

  registerGlobalActionExecutor('createPipeline', async card => {
    const params = card.params as CreatePipelineActionParams
    if (!params || typeof params.novelId !== 'string' || typeof params.name !== 'string' || params.blocks === undefined) {
      throw new Error('流水线创建参数无效')
    }
    const root = await requireWorkspaceRoot()
    const agentDir = join(root, INKMIND_DIR)
    const record = await getNovelRecord(root, params.novelId, getAppConfigPath())
    if (!record) throw new Error(`小说不存在：${params.novelId}`)
    // 确认时刻重跑校验（建卡到确认之间代理可被删除或改作用域）
    const blocks = validatePipelineBlocks(params.blocks, { allowEmpty: true })
    await assertBlockAgentsRegistered(agentDir, blocks)
    const pipeline = await createPipeline(record.path, {
      novelId: record.id,
      name: params.name,
      ...(params.description !== undefined ? { description: params.description } : {}),
      blocks,
      ...(params.authoring !== undefined ? { authoring: params.authoring } : {}),
    })
    writeLog('info', 'main', `[global-assistant] 流水线已创建 novel=${record.id} pipeline=${pipeline.id} blocks=${blocks.length}`)
    return {
      ok: true,
      message: pipeline.authoring
        ? `持续创作流水线「${pipeline.name}」已创建（ID：${pipeline.id}）；实际执行单元将按代次动态规划。`
        : `流水线「${pipeline.name}」已创建（${blocks.length} 个区块，ID：${pipeline.id}）；可在小说工作台的流水线抽屉里运行。`,
    }
  })

  registerGlobalActionExecutor('runPipeline', async card => {
    const params = card.params as RunPipelineActionParams
    if (!params || typeof params.novelId !== 'string' || typeof params.pipelineId !== 'string') {
      throw new Error('流水线运行参数无效')
    }
    const root = await requireWorkspaceRoot()
    const agentDir = join(root, INKMIND_DIR)
    const record = await getNovelRecord(root, params.novelId, getAppConfigPath())
    if (!record) throw new Error(`小说不存在：${params.novelId}`)
    const pipeline = await getPipeline(record.path, record.id, params.pipelineId)
    if (!pipeline) throw new Error('流水线不存在')
    // 运行启动前重新裁决代理成员资格与作用域（保存后被删除或改作用域的区块在此硬拒绝）
    await assertBlockAgentsRegistered(agentDir, pipeline.blocks)
    const runParams = {
      ...(params.input ? { input: params.input } : {}),
      ...(params.limit !== undefined ? { limit: params.limit } : {}),
      ...(params.from !== undefined ? { from: params.from } : {}),
      ...(params.only !== undefined ? { only: params.only } : {}),
    }
    if (pipeline.authoring) assertPipelineRunInput(runParams)
    const compiled = pipeline.authoring
      ? { plan: createAuthoringPlan() }
      : await compilePlan(pipeline, record.path, runParams, { agentDir })
    const runId = newRunId()
    const manager = getActiveWindowManager()
    if (!manager) throw new Error('窗口管理器未就绪，无法启动流水线运行')
    // 与 IPC / CLI / MCP 共用命令总线：活动运行、外来租约与暂停软锁都在入口裁决。
    const { handle } = await startPipeline(
      { windowManager: manager, cwd: record.path, novelId: record.id, agentDir },
      { runId, pipelineId: pipeline.id, pipelineName: pipeline.name, compiled, params: runParams, ...(pipeline.authoring ? { authoringDefinition: pipeline } : {}) },
    )
    writeLog('info', 'main', `[global-assistant] 流水线运行已启动 novel=${record.id} pipeline=${pipeline.id} run=${runId}`)
    // 等运行收口再回报结果：对话方要拿到执行结果（终态 + 各单元状态 + 产物清单）
    await handle.settled()
    const run = liveRun(record.id, runId) ?? await readRun(record.path, record.id, runId)
    if (!run) {
      return { ok: true, message: `流水线「${pipeline.name}」已启动（运行 ID：${runId}）；运行记录读取失败，请到流水线抽屉查看。` }
    }
    const summary = summarizePipelineRun(run)
    const units = summary.units as Array<{ key: string; status: string; files: string[]; error?: string }>
    const failed = units.filter(unit => unit.status === 'failed')
    const counts: Record<PipelineUnitStatus, number> = {
      pending: 0, running: 0, completed: 0, satisfied: 0, failed: 0, skipped: 0, interrupted: 0,
    }
    for (const unit of Object.values(run.units)) counts[unit.status] += 1
    // 只读单元的 reportPath 不在 fileChanges 里，也是本次运行实际产出的报告，必须进入回执。
    const produced = [...new Set(units.flatMap(unit => {
      const full = run.units[unit.key]
      const reportPath = full?.reportPath ?? full?.acceptance?.reportPath
      return reportPath ? [...unit.files, reportPath] : unit.files
    }))]
    const lines = [
      `流水线「${pipeline.name}」运行${pipelineRunOutcomeLabel(run.status)}`,
      `运行 ID：${runId}`,
      `单元：${units.length} 个（${PIPELINE_UNIT_STATUS_ORDER.map(status => `${pipelineUnitStatusLabel(status)} ${counts[status]}`).join('，')}）`,
    ]
    if (run.status === 'paused') {
      lines.push(`暂停原因：${pipelinePauseReasonLabel(run.pauseReason)}`)
      if (run.retryAt) lines.push(`下次重试：${formatPipelineRetryAt(run.retryAt)}`)
    }
    if (run.terminalReason) lines.push(`终止原因：${run.terminalReason}`)
    for (const unit of failed) lines.push(`失败单元：${unit.key}${unit.error ? `（${unit.error}）` : ''}`)
    if (produced.length) lines.push(`产物：${produced.join('、')}`)
    return { ok: run.status === 'completed' || run.status === 'completed_with_warnings', message: lines.join('\n') }
  })

  registerGlobalActionExecutor('setSetting', async card => {
    const params = card.params as SetSettingActionParams
    if (!params || typeof params.namespace !== 'string' || typeof params.section !== 'object' || params.section === null) {
      throw new Error('设置段参数无效')
    }
    const capability = capabilityOf('set_setting')
    if (!capability) throw new Error('能力清单缺少 set_setting')
    await capability.run({ namespace: params.namespace, section: params.section })
    return { ok: true, message: `设置段「${params.namespace}」已更新并热重载` }
  })

  registerGlobalActionExecutor('saveCustomAgent', async card => {
    const params = card.params as SaveCustomAgentActionParams
    if (!params || typeof params.id !== 'string' || typeof params.name !== 'string' || typeof params.instructions !== 'string') {
      throw new Error('自定义代理参数无效')
    }
    const capability = capabilityOf('save_custom_agent')
    if (!capability) throw new Error('能力清单缺少 save_custom_agent')
    const result = await capability.run({ ...params }) as { id?: string; name?: string }
    return { ok: true, message: `自定义代理「${result.name ?? params.name}」已保存（${result.id ?? params.id}）` }
  })

  registerGlobalActionExecutor('deleteCustomAgent', async card => {
    const params = card.params as DeleteCustomAgentActionParams
    if (!params || typeof params.id !== 'string') throw new Error('自定义代理 ID 无效')
    const capability = capabilityOf('delete_custom_agent')
    if (!capability) throw new Error('能力清单缺少 delete_custom_agent')
    await capability.run({ id: params.id })
    return { ok: true, message: `自定义代理「${params.id}」已删除` }
  })

  registerGlobalActionExecutor('installPlugin', async card => {
    const params = card.params as InstallPluginActionParams
    if (!params || typeof params.name !== 'string' || !Array.isArray(params.files)) throw new Error('插件安装参数无效')
    const capability = capabilityOf('install_plugin')
    if (!capability) throw new Error('能力清单缺少 install_plugin')
    await capability.run({ name: params.name, files: params.files })
    return { ok: true, message: `插件「${params.name}」已安装并触发运行时重引导` }
  })

  registerGlobalActionExecutor('removePlugin', async card => {
    const params = card.params as RemovePluginActionParams
    if (!params || typeof params.name !== 'string') throw new Error('插件名无效')
    const capability = capabilityOf('remove_plugin')
    if (!capability) throw new Error('能力清单缺少 remove_plugin')
    await capability.run({ name: params.name })
    return { ok: true, message: `插件「${params.name}」已移除并触发运行时重引导` }
  })

  registerGlobalActionExecutor('rollbackVersion', async card => {
    const params = card.params as RollbackVersionActionParams
    if (!params || typeof params.novelId !== 'string' || typeof params.versionId !== 'string' || !params.novelId || !params.versionId) {
      throw new Error('版本回滚参数无效')
    }
    const capability = capabilityOf('rollback_version')
    if (!capability) throw new Error('能力清单缺少 rollback_version')
    const result = await capability.run({
      novelId: params.novelId,
      versionId: params.versionId,
      ...(typeof params.content === 'string' ? { content: params.content } : {}),
    }) as { success?: boolean; filePath?: string; reason?: string }
    if (result?.success === false) {
      return { ok: false, message: `回滚未执行（${result.reason ?? '失败'}）：目标文件在查看版本后已被修改，请重新查看版本后再试` }
    }
    const suffix = result?.filePath ? `：${result.filePath}` : ''
    writeLog('info', 'main', `[global-assistant] 版本已回滚 novel=${params.novelId} version=${params.versionId}${suffix}`)
    return { ok: true, message: `版本已回滚${suffix}` }
  })

  registerGlobalActionExecutor('manageSkills', async card => {
    const params = card.params as ManageSkillsActionParams
    if (params.operation !== 'install' && params.operation !== 'uninstall' && params.operation !== 'bind' && params.operation !== 'create') {
      throw new Error('技能管理操作无效')
    }
    if (params.operation === 'install' && !params.sourceDir) throw new Error('缺少技能源目录')
    if (params.operation === 'uninstall' && !params.skillId) throw new Error('缺少技能 ID')
    if (params.operation === 'bind') {
      if (!params.agentId || !Array.isArray(params.skillIds)) throw new Error('缺少代理 ID 或技能列表')
      const root = await requireWorkspaceRoot()
      const agentDir = join(root, INKMIND_DIR)
      const agentId = params.agentId as string
      if (agentId === C().agents.generalId) throw new Error('通用代理的技能绑定不可配置（恒为全部技能）')
      const agentLabel = await resolveSkillAgentLabel(agentDir, agentId)
      // 绑定写入复用设置文件队列，避免与设置页/重种子交错；不走 skills-manager 的
      // saveSkillBindings：withSettingsFileLock 是 AsyncLocalStorage 可重入锁，此处直接持
      // settings 锁互斥即可（saveSkillBindings 的 skill→settings 锁序对纯绑定更新是多余一跳，
      // 且本路径只需要 settings 互斥——取舍是绕过 skill 写锁，绑定写入不经 withSkillWriteLock）。
      return withSettingsFileLock(async () => {
        const skillIds = params.skillIds as string[]
        const bindings = await loadSkillBindings(agentDir)
        const next: Record<string, string[]> = { ...bindings, [agentId]: [...new Set(skillIds.map(id => id.trim()).filter(Boolean))] }
        await persistSkillBindings(agentDir, next)
        windowManager.broadcastRendererConfigChanged({ kind: 'skillBindings' })
        writeLog('info', 'main', `[global-assistant] 技能绑定已更新 agent=${agentId} skills=${next[agentId].join(',') || '（空）'}`)
        return { ok: true, message: `代理「${agentLabel}」的技能绑定已更新` }
      })
    }
    if (params.operation === 'create') {
      if (!params.id || !params.content) throw new Error('缺少技能 ID 或正文')
      const root = await requireWorkspaceRoot()
      const agentDir = join(root, INKMIND_DIR)
      const bindAgentIds = Array.isArray(params.bindAgentIds) ? params.bindAgentIds : []
      // 确认时刻复核代理清单（内置 + 自定义）：建卡到确认之间自定义代理可被增删
      const boundLabels: string[] = []
      for (const agentId of bindAgentIds) {
        if (agentId === C().agents.generalId) throw new Error('通用代理的技能绑定不可配置（恒为全部技能）')
        boundLabels.push(await resolveSkillAgentLabel(agentDir, agentId))
      }
      // 创建与绑定在同一把 skill 写锁内完成（skill→settings 锁序，与 saveSkillBindings 同序）
      const created = await createSkill(agentDir, {
        id: params.id as string,
        ...(params.name !== undefined ? { name: params.name } : {}),
        ...(params.description !== undefined ? { description: params.description } : {}),
        content: params.content as string,
        ...(Array.isArray(params.files) && params.files.length > 0 ? { files: params.files } : {}),
        ...(bindAgentIds.length > 0 ? { bindAgentIds } : {}),
      })
      invalidateFlavorLexiconCache()
      windowManager.broadcastRendererConfigChanged({ kind: 'skillBindings' })
      writeLog('info', 'main', `[global-assistant] 技能已创建 id=${created.id} bound=${created.boundAgents.join(',') || '（无）'}`)
      return {
        ok: true,
        message: created.boundAgents.length > 0
          ? `技能「${created.id}」已创建并绑定到：${boundLabels.join('、')}`
          : `技能「${created.id}」已创建`,
      }
    }
    // 安装/卸载由 skills-manager 自带 skill 写锁；不在这条路径外层再取 settings 锁，
    // 避免与 skills-manager 的 skill→settings 锁序形成反向死锁。
    const root = await requireWorkspaceRoot()
    const agentDir = join(root, INKMIND_DIR)
    if (params.operation === 'install') {
      // 确认时刻重跑挂载授权复核（与建卡侧同一条判定）：建卡到确认之间的时间窗内，
      // 挂载登记可被丢弃历史条目/关窗清空，目录也可被换成符号链接或 junction——
      // 只复核一次等于把授权判定留给过去某个时刻的状态（TOCTOU）
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
      const sourceDir = params.sourceDir as string
      if (!sessionId || !isMountedDir(sessionId, sourceDir)) {
        writeLog('warn', 'agent', `[global-security] skill_source_denied_at_confirm session=${sessionId || '(缺失)'} path=${sourceDir}`)
        throw new Error('技能源目录的会话挂载授权已失效（挂载被清除或目录已变更），请重新选择该目录后再试')
      }
      await installSkillsFromDirectory(agentDir, sourceDir)
      invalidateFlavorLexiconCache()
      windowManager.broadcastRendererConfigChanged({ kind: 'skillBindings' })
      writeLog('info', 'main', `[global-assistant] 技能安装完成 source=${sourceDir}`)
      return { ok: true, message: `技能安装完成（来源：${sourceDir}）` }
    }
    await uninstallSkill(agentDir, params.skillId as string)
    invalidateFlavorLexiconCache()
    windowManager.broadcastRendererConfigChanged({ kind: 'skillBindings' })
    writeLog('info', 'main', `[global-assistant] 技能已卸载 id=${params.skillId}`)
    return { ok: true, message: `技能「${params.skillId}」已卸载` }
  })
}
