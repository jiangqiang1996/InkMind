// 工作空间级能力清单（对外 MCP 与内置全局助手共用的单一真源）。
//
// 为什么是清单而不是两份实现：对外 MCP 暴露 33 个工作空间级能力，内置全局助手必须能做同样的事
// （产品口径：MCP 能做的，全局助手默认全都能做——出厂绑定表默认给全局助手开满）。两份实现必然漂移，
// 故把「工具名 + 描述 + 参数规格 + 执行体」收敛到本清单，两套界面各自注册同一份：
//   · 对外 MCP：参数规格转 zod（main/mcp-server/tools.ts）
//   · 内置全局助手：参数规格直用（main/agent/global-capability-tools.ts）
// 变更类能力（mutation='confirm'）在全局助手侧先建确认卡，用户确认后由执行器调用同一执行体；
// MCP 侧无卡片面，直接执行（外部接入本身即显式授权）。
//
// 参数规格形态 = dsh 的 ParameterSchemaSpec（隐式对象根，逐属性 `required: true` 标注），
// 与 dsh-tools 的 defineTool 同形，故两套界面共用同一份声明。
import { join } from 'node:path'
import { readFile, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { C } from '../../shared/app-config.js'
import { currentSessionSandboxMode } from '../agent/sandbox-enforcement.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { agentLabels } from '../../shared/types/agent.js'
import type { PipelineRunParams } from '../../shared/types/pipeline.js'
import { assertCanonicalWorkspacePath, filesystemPathKey, isInkmindPathSegment } from '../fs/workspace-path-guard.js'
import { listEntryNames, listTextFiles } from '../fs/dir-listing.js'
import { isSafeRelativePath } from '../../shared/rel-path.js'
import { writeAgentFile, WriteOkHistoryFailedError } from '../agent/agent-write.js'
import { persistentSessionId } from '../agent/session-keys.js'
import type { AgentFileCommit } from '../agent/dsh-tools.js'
import { resolveNovelTarget } from '../agent/novel-path.js'
import { isBodyPath } from '../../shared/body-format.js'
import { isScriptPath } from '../../shared/script-format.js'
import { discardDraftsForTask } from '../agent/chapter-draft.js'
import { acquireBackgroundTaskLease, releaseBackgroundTaskLease } from '../fs/background-lease.js'
import { loadVersionRepository } from '../agent/version-repository-loader.js'
import { resolveAgentAllowedTools } from '../agent/tool-binding.js'
import { buildAgentPersona } from '../agent/agent-presets.js'
import { listScopedAgents } from '../ipc/agent-scope.js'
import { detectProjectKind } from '../fs/project-kind.js'
import { agentMatchesKind } from '../../shared/work-kind.js'
import { requireSafeId } from '../ipc/validation.js'
import { sendRendererEvent } from '../renderer-events.js'
import {
  listPipelines,
  getPipeline,
  createPipeline,
  assertBlockAgentsRegistered,
  assertPipelineRunInput,
  createAuthoringPlan,
  validatePipelineBlocks,
} from '../pipeline/definition-store.js'
import { validateAuthoringConfig } from '../pipeline/authoring-config.js'
import { newRunId, readRun, stripRunConversations } from '../pipeline/records.js'
import { listRunsWithLive } from '../pipeline/run-query.js'
import { abortPipeline, ensurePipelineStartAllowed, pausePipeline, resumePipeline, startPipeline } from '../pipeline/command-bus.js'
import { PUBLIC_SETTINGS_SECTION_NAMES, getPublicSettingsSection, savePublicSettingsSection } from '../settings/runtime-settings.js'
import { listCustomAgents, saveCustomAgent, deleteCustomAgent } from '../fs/custom-agent-store.js'
import { updateAgentToolBindings } from '../fs/tool-binding-edit.js'
import {
  createSkill,
  listSkillFiles,
  listSkillTree,
  readSkillFileText,
  loadDisabledSkills,
  resolveSkillEnableState,
} from '../skills/skills-manager.js'
import { listInstalledPlugins, pluginRootDir, installPluginPackage, removePluginPackage, startPluginWatch } from '../agent/plugin-loader.js'
import { invalidateFlavorLexiconCache } from '../skills/body-inspect-context.js'
import { broadcastConfigChanged } from '../mcp-server/broadcast.js'
import { getWorkspaceWindowManager } from './window-manager.js'
import { newMcpTaskId } from '../mcp-server/task-id.js'
import { compilePlan } from '../pipeline/compile.js'
import { writeLog } from '../logger.js'
import type { ToolCapability } from './capability-types.js'
import { createNovelRecord, listNovelSummaries, novelContext, requireWorkspace } from './basic-ops.js'
import { internalAuthoringCapabilities } from './authoring-capabilities.js'
import { governanceCapabilities } from './governance-capabilities.js'
import { externalImportCapabilities } from '../mcp-server/external/capabilities.js'

import { describeError } from '../../shared/error-text.js'
import { summarizePipelineRun } from './pipeline-summary.js'
// 回执文本的单一实现已移到 workspace-tools/result-text.ts（内部/外部共用）。
// 这里保留再导出，既有消费方（global-capability-tools）的引用口径不变。
export { capabilityResultText } from './result-text.js'

/**
 * 引擎与 dsh 运行时一律动态 import（装配环）：
 * dsh-runtime → dsh-tools → 全局工具 → 本清单；静态引入会绕成环，
 * 且模块求值期一旦触碰绑定就是 TDZ 崩溃。调用都在函数体内，动态 import 把环限制在调用时刻。
 */
async function engineModule(): Promise<typeof import('../pipeline/engine.js')> {
  return import('../pipeline/engine.js')
}

async function dshRuntimeModule(): Promise<typeof import('../agent/dsh-runtime.js')> {
  return import('../agent/dsh-runtime.js')
}

/** 能力清单条目（与外部驱动模式共用同一工具形状） */
export type WorkspaceCapability = ToolCapability

function describe(error: unknown): string {
  return describeError(error)
}

// ── 对话任务登记（chat / chat_status / chat_abort 共用同一份运行态）────────────

interface WorkspaceChatTask {
  taskId: string
  novelId: string
  agentId: string
  status: 'running' | 'done' | 'aborted' | 'error'
  text: string
  fileChanges: Array<{ filePath: string; operation: 'create' | 'replace' }>
  error?: string
  finishedAt?: string
  /** 本任务绑定的持久会话键（chat 能力的「同值 sessionId 续聊」并发闸按它判重；内部簿记，不对外） */
  sessionKey?: string
}

const chatTasks = new Map<string, WorkspaceChatTask>()
const chatControllers = new Map<string, AbortController>()

/** 容量修剪：只淘汰终态任务（done/aborted/error），运行中的任务被裁掉会让调用方
 *  失去 abort/status 控制面而模型仍在烧 token；淘汰按插入序从最旧开始。 */
function trimChatTasks(): void {
  const retention = Math.max(0, C().mcpServer.chatTaskRetentionLimit)
  let overflow = chatTasks.size - retention
  if (overflow <= 0) return
  for (const [key, entry] of chatTasks) {
    if (overflow <= 0) break
    if (entry.status === 'running') continue
    chatTasks.delete(key)
    chatControllers.delete(key)
    overflow -= 1
  }
}

/** 对话任务查询（chat_status 与设置面板共用同一份运行态） */
export function getWorkspaceChatTask(taskId: string): WorkspaceChatTask | undefined {
  return chatTasks.get(taskId)
}

/** 对话任务中止（调用方主动收回） */
export function abortWorkspaceChatTask(taskId: string): boolean {
  const controller = chatControllers.get(taskId)
  if (!controller) return false
  controller.abort()
  return true
}

/** 生成任务 id（对话任务的长任务回执键；与对外 MCP 共用同一生成器） */
function newWorkspaceTaskId(): string {
  return newMcpTaskId()
}

/**
 * 跑一轮小说域对话（与产品内右侧对话同一条链路：绑定表工具面 + 系统提示词 + 直写车道 + 版本快照）。
 * 任务在后台跑，函数返回即带 taskId；文本与写入清单经 getWorkspaceChatTask 取。
 */
async function startWorkspaceChat(input: { novelId: string; agentId: string; text: string; sessionId?: string }): Promise<WorkspaceChatTask> {
  const { novelId, cwd } = await novelContext(input.novelId)
  const root = await requireWorkspace().then(v => v.root)
  const agentDir = join(root, INKMIND_DIR)
  const agents = await listScopedAgents(
    scope => scope === 'novel' || scope === 'both',
    () => ({ directory: null, trigger: 'manual' as const }),
  )
  if (!agents.some(agent => agent.agentId === input.agentId)) {
    throw new Error(`代理「${input.agentId}」不可在小说工作台使用`)
  }
  const projectKind = detectProjectKind(cwd)
  if (projectKind && !agentMatchesKind(input.agentId, projectKind)) {
    throw new Error(`代理「${input.agentId}」不适用于当前${projectKind === 'screenplay' ? '剧本' : '小说'}项目`)
  }
  const historyKey = input.sessionId ?? `${C().paths.agentSessionPrefix}${input.agentId}`
  // 「同一 sessionId 续聊同一上下文」的落地：持久会话键 = session-manager 同源派生（session-keys 单一来源）
  // + chat 能力专属前缀。独立前缀是刻意的——调用方自选的 sessionId 不得与渲染层会话键家族
  // （agent:/floating:/rewrite:）撞键，否则两条互不相干的车道会 resume 到同一份上下文。
  const sessionKey = persistentSessionId(novelId, `${C().paths.chatCapabilitySessionPrefix}${historyKey}`)
  // 并发闸：dsh 持久会话同一时刻只容一个存活 Agent resume，同键并跑会让两轮对话互相踩踏。
  // 命中在途任务时直接中文拒绝，调用方等待或 chat_abort 后再发。
  for (const existing of chatTasks.values()) {
    if (existing.status === 'running' && existing.sessionKey === sessionKey) {
      throw new Error(`同一会话（sessionId=${input.sessionId ?? '默认'}）已有在途对话任务（${existing.taskId}），请等待完成或先中止后再发起`)
    }
  }
  const taskId = newWorkspaceTaskId()
  const task: WorkspaceChatTask = { taskId, novelId, agentId: input.agentId, status: 'running', text: '', fileChanges: [], sessionKey }
  chatTasks.set(taskId, task)
  // 与对话/全局委派同款观察台账：官方 read 回报即建立基线，未观察既有文件不得直接覆盖。
  const observations = new Map<string, string | null>()
  const controller = new AbortController()
  // 任务期限：供应商挂起/网络半开时没有兜底，任务会永远 running（内存表、会话与后台 cwd 引用一起泄漏）。
  // 到点按超时中止，并在终态原因里与用户主动中止区分开。
  const chatTimeoutMs = C().mcpServer.chatTimeoutMs
  let timedOut = false
  // 超时终态文案单一实现（两条结算路径各写一份会在口径调整时漂移）
  const chatTimeoutText = `任务超过 ${Math.round(chatTimeoutMs / 60_000)} 分钟未完成，已自动中止`
  const timer = chatTimeoutMs > 0
    ? setTimeout(() => {
      timedOut = true
      controller.abort()
    }, chatTimeoutMs)
    : undefined
  timer?.unref?.()
  chatControllers.set(taskId, controller)
  trimChatTasks()
  const manager = getWorkspaceWindowManager()
  if (manager) manager.registerBackgroundCwd(novelId, cwd)
  // 跨进程删除守卫信号（与 global-delegate 同款）：本进程内存登记对 CLI 等其它进程不可见。
  // 租约只依赖 cwd，不随 manager 可用性分流（外部调用面同样在写小说目录）
  acquireBackgroundTaskLease(cwd, taskId)
  void (async () => {
    let session: Awaited<ReturnType<typeof import('../agent/dsh-runtime.js').createDshSession>> | undefined
    try {
      const dsh = await dshRuntimeModule()
      const allowedTools = await resolveAgentAllowedTools(agentDir, input.agentId, dsh.runtimeToolNames(), 'novel')
      // 中止判定必须落在首个 await 之后：调用方拿到 taskId 才能调 chat_abort，
      // 放在 await 之前时信号必然为 false，那行判定是永不触发的死代码。
      if (controller.signal.aborted) throw new Error('任务已中止')
      writeLog('info', 'mcp-server', `chat_start novel=${novelId} agent=${input.agentId} tools=${allowedTools.length}`)
      const persona = await buildAgentPersona(agentDir, input.agentId)
      const recordCommitted = (notice: AgentFileCommit): void => {
        // 普通写入与章节事务共用回填：下一次写同一文件以实际落盘内容为观察基线。
        observations.set(filesystemPathKey(notice.relPath), notice.content)
        // 版本仓库的 operation 值为 replace/append/rollback；外部回执只需区分「新建文件」与「覆盖既有文件」
        task.fileChanges.push({ filePath: notice.filePath, operation: notice.operation })
        // 与全部 main→renderer 事件同口径过授权门禁与销毁守卫（sendRendererEvent）：
        // 裸 webContents.send 会在授权收回瞬间仍推送、窗口销毁窗口期把发送异常冒进写入回调
        sendRendererEvent(manager?.getWebContents(novelId), C().ipcChannels.AGENT_FILE_CHANGE, notice.fileChange)
      }
      session = await dsh.createDshSession({
        agentDir,
        cwd,
        agentId: input.agentId,
        // 权限模式的沙箱轴：外部 MCP 驱动会话同样按当前档位诞生（与产品内对话同一把尺）
        sandboxMode: await currentSessionSandboxMode(),
        // 外部 MCP 对话没有小说窗转录面：审批/问答统一路由到列表窗，避免无窗后台会话
        // 回退列表窗后仍携带 novel 宿主面，被渲染层丢弃而永久等待。
        scope: { novelId, sessionId: historyKey, taskId, hostSurface: 'list' },
        // 对话面在列表窗（无小说窗转录面），工具域与目录指南仍属目标小说
        domain: 'novel',
        feature: 'global-assistant',
        persona,
        // 持久会话：同值 sessionId 的后续调用经 dsh 持久化层 resume 同一份模型上下文；
        // dispose 不清理持久会话产物（dsh-runtime 只对无 persistentId 的瞬态会话自清理）
        persistentId: sessionKey,
        onWrite: async params => {
          // 写入前探一次存在性：外部回执只报新建/覆盖，操作形态本身由版本仓库裁决
          const existedBefore = existsSync(join(cwd, params.relPath))
          const baseline = params.baseline !== undefined
            ? params.baseline
            : observations.get(filesystemPathKey(params.relPath)) ?? null
          try {
            const result = await writeAgentFile({
              cwd,
              novelId,
              relPath: params.relPath,
              content: params.content,
              agentId: input.agentId,
              taskId,
              baseline,
            })
            recordCommitted({
              relPath: params.relPath,
              filePath: result.filePath,
              cwd,
              content: params.content,
              operation: existedBefore ? 'replace' : 'create',
              fileChange: result.fileChange,
            })
            return { filePath: result.filePath }
          } catch (error) {
            // 部分成功（磁盘已落新内容、仅版本历史失败）：仍按落盘事实记账再上抛，
            // 否则文件变更卡与 chat_status 会报「写入失败」而磁盘其实已经变了
            if (error instanceof WriteOkHistoryFailedError) {
              recordCommitted({
                relPath: params.relPath,
                filePath: error.fileChange.filePath,
                cwd: error.cwd,
                content: params.content,
                operation: existedBefore ? 'replace' : 'create',
                fileChange: error.fileChange,
              })
            }
            throw error
          }
        },
        // 章节事务与普通写入共用同一份观察基线；未观察的既有正文同样必须先 read。
        getWriteBaseline: async relPath => observations.get(filesystemPathKey(relPath)) ?? null,
        onRead: observation => {
          observations.set(filesystemPathKey(observation.relPath), observation.content)
        },
        onFileCommitted: recordCommitted,
      })
      const unsubscribe = session.subscribe(event => {
        if (event.type === 'text_delta') task.text += event.delta
      })
      // 中止信号必须真正中止在途轮次：promptWithContinuation 只在两轮之间检查 aborted，
      // 模型调用挂起时只设标志不会返回（chat_abort 形同虚设、超时也收不了尾）。
      const abortInFlight = (): void => {
        try {
          session?.abort()
        } catch (error) {
          writeLog('warn', 'mcp-server', `chat_abort_failed task=${taskId}: ${describeError(error)}`)
        }
      }
      controller.signal.addEventListener('abort', abortInFlight, { once: true })
      if (controller.signal.aborted) abortInFlight()
      try {
        await dsh.promptWithContinuation(session, input.text, {
          hasOutput: () => task.text.trim().length > 0 || task.fileChanges.length > 0,
          aborted: () => controller.signal.aborted,
        })
      } finally {
        controller.signal.removeEventListener('abort', abortInFlight)
        unsubscribe()
      }
      task.status = timedOut ? 'error' : controller.signal.aborted ? 'aborted' : 'done'
      if (timedOut) task.error = chatTimeoutText
    } catch (error) {
      task.status = timedOut ? 'error' : controller.signal.aborted ? 'aborted' : 'error'
      task.error = timedOut ? chatTimeoutText : describe(error)
      writeLog('warn', 'mcp-server', `chat_failed novel=${novelId} agent=${input.agentId}: ${task.error}`)
    } finally {
      if (timer) clearTimeout(timer)
      task.finishedAt = new Date().toISOString()
      // 任务终态收口：调用方驱动的章节事务草稿随任务释放（残留会让该章此后整篇写入被拒）
      discardDraftsForTask(taskId)
      await session?.dispose().catch(() => undefined)
      releaseBackgroundTaskLease(cwd, taskId)
      if (manager) manager.unregisterBackgroundCwd(novelId)
      chatControllers.delete(taskId)
      // 终态后再修剪一次（任务运行期间表可能暂时超过保留上限（运行中的条目不可淘汰）
      trimChatTasks()
    }
  })()
  return task
}

// ── 能力清单 ────────────────────────────────────────────────────────────────

/** 参数规格简写：必填字符串 */
function req(name: string, description: string): Record<string, { type: 'string'; required: true; description: string }> {
  return { [name]: { type: 'string', required: true, description } }
}

/** 参数规格简写：可选字符串 */
function opt(name: string, description: string): Record<string, { type: 'string'; description: string }> {
  return { [name]: { type: 'string', description } }
}

/** 参数规格简写：可选数字（整数语义由 run 侧校验） */
function optNumber(name: string, description: string): Record<string, { type: 'number'; description: string }> {
  return { [name]: { type: 'number', description } }
}

/** 能力清单（顺序 = 对外 MCP 的暴露顺序；全局助手侧同序注册） */
export const workspaceCapabilities: readonly WorkspaceCapability[] = [
  {
    name: 'list_novels',
    title: '列出作品',
    description: '列出工作空间全部作品（小说/剧本：id、名称、作者、类型、目录）。id 用于其它作品级工具。',
    parameters: {},
    mutation: 'direct',
    run: async () => listNovelSummaries(),
  },
  {
    name: 'list_files',
    title: '列出目录内容',
    description: '按工作空间相对路径列出该目录的条目名（目录逐层下钻；path 缺省为工作空间根）。',
    parameters: { ...opt('path', '工作空间相对路径（缺省为工作空间根）') },
    mutation: 'direct',
    run: async (args) => {
      const root = await requireWorkspace().then(v => v.root)
      const path = typeof args.path === 'string' ? args.path : ''
      const rel = path === '' ? '.' : path
      const target = assertCanonicalWorkspacePath(root, rel, { allowRoot: true, blockConfig: true })
      if (target.exists && !target.isDirectory) throw new Error(`${rel} 不是目录`)
      const entries = (await listEntryNames(root, rel)).filter(entry => !isInkmindPathSegment(entry))
      return { path: rel, entries }
    },
  },
  {
    name: 'list_novel_files',
    title: '列出作品文件',
    description: '列出某部作品的全部文本文件（自然序，相对该作品目录）。',
    parameters: { ...req('novelId', '作品 ID') },
    mutation: 'direct',
    run: async (args) => {
      const { cwd } = await novelContext(String(args.novelId))
      const files = (await listTextFiles(cwd, '.')).filter(rel => !rel.split('/').some(isInkmindPathSegment))
      return { files }
    },
  },
  {
    name: 'read_file',
    title: '读取文件',
    description: '读取工作空间内的一个文本文件（路径为工作空间相对路径）。',
    parameters: { ...req('path', '工作空间相对路径') },
    mutation: 'direct',
    run: async (args) => {
      const root = await requireWorkspace().then(v => v.root)
      const path = String(args.path)
      if (!isSafeRelativePath(path)) throw new Error('路径无效')
      const target = assertCanonicalWorkspacePath(root, path, { blockConfig: true })
      if (!target.exists || !target.isFile) throw new Error(`文件不存在：${path}`)
      // 大小闸门：与桌面端 read 工具同一常量，避免外部客户端让主进程整读超大文件
      const info = await stat(target.absPath)
      const maxBytes = C().limits.readMaxBytes
      if (info.size > maxBytes) throw new Error(`文件过大（${info.size} 字节，上限 ${maxBytes} 字节）`)
      const content = await readFile(target.absPath, 'utf-8')
      return { path, content }
    },
  },
  {
    name: 'write_file',
    title: '写入文件',
    description: '把文本写入工作空间内的一个文件并留版本快照（可在版本历史对比与回滚；作品目录内的文件归入该作品的版本历史）。',
    parameters: { ...req('path', '工作空间相对路径'), ...req('content', '文件全文') },
    mutation: 'direct',
    run: async (args) => {
      const root = await requireWorkspace().then(v => v.root)
      const path = String(args.path)
      const content = String(args.content)
      // 档案闸门：按直写车道的同一条重键规则解析落点（小说目录首段剥离后判定），
      // 「n1/设计/角色设计/x.json」与「设计/角色设计/x.json」命中同一闸门，不给外部接入留下覆盖档案的旁路。
      // 正文同理：`<小说目录>/正文/…` 重键后即正文路径，必须改道章节事务（write_file 不提供改写例外）。
      const resolved = await resolveNovelTarget(root, path, null)
      if (isBodyPath(resolved?.relPath ?? path)) throw new Error(C().uiMessages.writeRefusesBodyPath)
      if (isScriptPath(resolved?.relPath ?? path)) throw new Error(C().uiMessages.writeRefusesScriptPath)
      const result = await writeAgentFile({
        cwd: root,
        novelId: C().globalAssistant.sessionId,
        relPath: path,
        content,
        agentId: C().globalAssistant.agentId,
        taskId: newWorkspaceTaskId(),
      })
      return { filePath: result.filePath, versionId: result.fileChange.versionId }
    },
  },
  {
    name: 'list_agents',
    title: '列出代理',
    description: '列出可在作品工作台调用的代理（id、名称）。chat 工具的 agentId 取自此处；传 novelId 时按该作品类型（小说/剧本）过滤代理。',
    parameters: {
      novelId: { type: 'string', description: '目标作品 ID（可选；传入时按该作品类型过滤代理，不传返回全部工作台代理）' },
    },
    mutation: 'direct',
    run: async (args) => {
      let agents = await listScopedAgents(
        scope => scope === 'novel' || scope === 'both',
        () => ({ directory: null, trigger: 'manual' as const }),
      )
      const novelId = typeof args.novelId === 'string' ? args.novelId.trim() : ''
      if (novelId) {
        const { cwd } = await novelContext(novelId)
        const kind = detectProjectKind(cwd)
        if (kind) agents = agents.filter(agent => agentMatchesKind(agent.agentId, kind))
      }
      return agents.map(agent => ({ id: agent.agentId, label: agent.label }))
    },
  },
  {
    name: 'chat',
    title: '与代理对话',
    description: '向作品内指定代理发起一轮对话（与产品内对话同一链路：绑定工具面 + 代理人设 + 直写车道 + 版本快照）。'
      + '长任务立即返回 taskId，用 chat_status 取文本与写入清单，chat_abort 中止。同一 sessionId 续聊同一上下文。',
    parameters: {
      ...req('novelId', '作品 ID'),
      ...req('agentId', '代理 ID（取自 list_agents）'),
      ...req('text', '本轮指令'),
      ...opt('sessionId', '会话 ID（缺省按代理取默认会话；同值续聊同一上下文）'),
    },
    mutation: 'direct',
    run: async (args) => {
      const task = await startWorkspaceChat({
        novelId: String(args.novelId),
        agentId: String(args.agentId),
        text: String(args.text),
        ...(typeof args.sessionId === 'string' && args.sessionId ? { sessionId: args.sessionId } : {}),
      })
      return { taskId: task.taskId, status: task.status }
    },
  },
  {
    name: 'chat_status',
    title: '查询对话进度',
    description: '按 taskId 查询对话任务的文本产出、写入清单与终态。',
    parameters: { ...req('taskId', '对话任务 ID') },
    mutation: 'direct',
    run: async (args) => {
      const task = getWorkspaceChatTask(String(args.taskId))
      if (!task) throw new Error(`任务不存在或已过期：${String(args.taskId)}`)
      return task
    },
  },
  {
    name: 'chat_abort',
    title: '中止对话',
    description: '中止指定 taskId 的在途对话。',
    parameters: { ...req('taskId', '对话任务 ID') },
    mutation: 'direct',
    run: async (args) => ({ aborted: abortWorkspaceChatTask(String(args.taskId)) }),
  },
  {
    name: 'list_pipelines',
    title: '列出流水线',
    description: '列出某部作品的流水线定义（id、名称、说明）。',
    parameters: { ...req('novelId', '作品 ID') },
    mutation: 'direct',
    run: async (args) => {
      const { cwd } = await novelContext(String(args.novelId))
      const pipelines = await listPipelines(cwd, String(args.novelId))
      return pipelines.map(pipeline => ({
        id: pipeline.id,
        name: pipeline.name,
        description: pipeline.description ?? '',
        blockCount: pipeline.blocks.length,
        ...(pipeline.authoring ? { authoring: pipeline.authoring } : {}),
      }))
    },
  },
  {
    name: 'create_pipeline',
    title: '创建流水线',
    description: '在某部作品里新建流水线（区块树编排：task 任务 / loop 循环 / group 分组）。'
      + 'blocks 为区块树数组；空数组是合法的「还没编排」中间态。'
      + 'authoring 可选，用于持续创作；实际执行单元由规划器按代次生成。'
      + '区块 id 只允许字母数字与下划线连字符；agentId 必须是可用于当前作品域的代理。',
    parameters: {
      ...req('novelId', '作品 ID'),
      ...req('name', '流水线名称'),
      ...opt('description', '流水线说明'),
      blocks: { type: 'array', items: { type: 'json' }, description: '区块树数组（task / loop / group）' },
      authoring: { type: 'json', description: '持续创作配置（可选）：阶段、评估/完成核验区块与代次上限' },
    },
    mutation: 'direct',
    run: async (args) => {
      const { cwd } = await novelContext(String(args.novelId))
      const { agentDir } = await requireWorkspace()
      const parsed = validatePipelineBlocks(args.blocks, { allowEmpty: true })
      const authoring = validateAuthoringConfig(args.authoring, parsed)
      await assertBlockAgentsRegistered(agentDir, parsed)
      const pipeline = await createPipeline(cwd, {
        novelId: String(args.novelId),
        name: String(args.name),
        ...(typeof args.description === 'string' ? { description: args.description } : {}),
        blocks: parsed,
        ...(authoring ? { authoring } : {}),
      })
      broadcastConfigChanged()
      return { id: pipeline.id, name: pipeline.name, blockCount: pipeline.blocks.length, ...(pipeline.authoring ? { authoring: pipeline.authoring } : {}) }
    },
  },
  {
    name: 'run_pipeline',
    title: '运行流水线',
    description: '启动某部作品的流水线运行（无人值守：产物直写 + 版本快照）。'
      + '返回 runId，用 pipeline_status 查询进度、pipeline_abort 中止。',
    parameters: {
      ...req('novelId', '作品 ID'),
      ...req('pipelineId', '流水线 ID'),
      ...opt('input', '本次运行的补充构想/要求'),
      limit: { type: 'number', description: '范围数量：前 N 项 / 后 N 项 / 第 M–N 项的项数' },
      from: { type: 'number', description: '范围起点：第 M 项起（1 基）；只给 from 不给 limit 时 = 后 N 项' },
      only: { type: 'string', description: '范围覆盖：all（全部）/ missing（仅缺失项，续写）/ unsatisfied（仅验收不过项，返工）' },
    },
    mutation: 'direct',
    run: async (args) => {
      const { cwd, novelId } = await novelContext(String(args.novelId))
      const { agentDir } = await requireWorkspace()
      await ensurePipelineStartAllowed(cwd, novelId)
      const pipeline = await getPipeline(cwd, novelId, requireSafeId(String(args.pipelineId), '流水线 ID 无效'))
      if (!pipeline) throw new Error('流水线不存在')
      // 参数先裁决再组装（与 IPC 入口同序）：收窄与校验分离，演化中不易漏拦
      if (typeof args.limit === 'number' && (!Number.isInteger(args.limit) || args.limit < 0)) {
        throw new Error('limit 必须为非负整数')
      }
      if (typeof args.from === 'number' && (!Number.isInteger(args.from) || args.from < 1)) {
        throw new Error('from 必须为正整数')
      }
      if (args.only !== undefined && args.only !== 'all' && args.only !== 'missing' && args.only !== 'unsatisfied') {
        throw new Error('only 必须为 all / missing / unsatisfied')
      }
      const params = {
        ...(typeof args.input === 'string' && args.input
          // 超长/非法输入由 compilePlan 统一硬拒（三端同口径，不再静默截断）
          ? { input: args.input }
          : {}),
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        ...(typeof args.from === 'number' ? { from: args.from } : {}),
        ...(typeof args.only === 'string' ? { only: args.only as PipelineRunParams['only'] } : {}),
      }
      if (pipeline.authoring) {
        await assertBlockAgentsRegistered(agentDir, pipeline.blocks)
        assertPipelineRunInput(params)
      }
      const compiled = pipeline.authoring
        ? { plan: createAuthoringPlan() }
        : await compilePlan(pipeline, cwd, params, { agentDir })
      const runId = newRunId()
      const manager = getWorkspaceWindowManager()
      if (!manager) throw new Error('窗口管理器未就绪')
      const started = await startPipeline({ windowManager: manager, cwd, novelId, agentDir }, {
        runId,
        pipelineId: pipeline.id,
        pipelineName: pipeline.name,
        compiled,
        params,
        ...(pipeline.authoring ? { authoringDefinition: pipeline } : {}),
      })
      writeLog('info', 'mcp-server', `pipeline_run_started novel=${novelId} pipeline=${pipeline.id} run=${runId}`)
      return { runId, unitKeys: started.unitKeys }
    },
  },
  {
    name: 'pause_pipeline',
    title: '暂停流水线',
    description: '暂停某部作品的在途流水线运行。mode=graceful 等待当前单元收尾，mode=force 立即中止在途单元。',
    parameters: {
      ...req('novelId', '作品 ID'),
      ...req('runId', '运行 ID'),
      mode: { type: 'string', description: 'graceful（默认）/ force' },
    },
    mutation: 'direct',
    run: async (args) => {
      const { cwd, novelId } = await novelContext(String(args.novelId))
      if (args.mode !== undefined && args.mode !== 'force' && args.mode !== 'graceful') throw new Error('暂停模式无效')
      const mode = args.mode === 'force' ? 'force' as const : 'graceful' as const
      return { paused: await pausePipeline(cwd, novelId, requireSafeId(String(args.runId), '运行 ID 无效'), mode) }
    },
  },
  {
    name: 'resume_pipeline',
    title: '继续流水线',
    description: '继续一条已暂停的运行（同一 runId）。已完成单元不重跑，中断/待执行单元继续。',
    parameters: { ...req('novelId', '作品 ID'), ...req('runId', '运行 ID') },
    mutation: 'direct',
    run: async (args) => {
      const { cwd, novelId } = await novelContext(String(args.novelId))
      const { agentDir } = await requireWorkspace()
      const manager = getWorkspaceWindowManager()
      if (!manager) throw new Error('窗口管理器未就绪')
      const handle = await resumePipeline({ windowManager: manager, cwd, novelId, agentDir }, requireSafeId(String(args.runId), '运行 ID 无效'))
      return { resumed: handle !== null }
    },
  },
  {
    name: 'pipeline_status',
    title: '查询流水线运行',
    description: '按 runId 查询运行状态与单元终态（运行中读内存态，终态读运行记录）。',
    parameters: { ...req('novelId', '作品 ID'), ...req('runId', '运行 ID') },
    mutation: 'direct',
    run: async (args) => {
      const { cwd, novelId } = await novelContext(String(args.novelId))
      const { Engine } = await engineModule()
      const runId = requireSafeId(String(args.runId), '运行 ID 无效')
      const live = Engine.liveRun(novelId, runId)
      // 工具结果直接进模型上下文：返回紧凑摘要，整轮对话与验收台账绝不随状态查询透出。
      if (live) return summarizePipelineRun(stripRunConversations(live))
      const run = await readRun(cwd, novelId, runId)
      return run ? summarizePipelineRun(run) : { found: false, runId }
    },
  },
  {
    name: 'pipeline_abort',
    title: '中止流水线',
    description: '中止某部作品的在途流水线运行。',
    parameters: { ...req('novelId', '作品 ID'), ...req('runId', '运行 ID') },
    mutation: 'direct',
    run: async (args) => {
      const { cwd, novelId } = await novelContext(String(args.novelId))
      const runId = requireSafeId(String(args.runId), '运行 ID 无效')
      const aborted = await abortPipeline(cwd, novelId, runId)
      if (aborted) writeLog('info', 'mcp-server', `pipeline_aborted novel=${novelId} run=${runId}`)
      return { aborted }
    },
  },
  {
    name: 'list_pipeline_runs',
    title: '列出运行历史',
    description: '列出某部作品最近的流水线运行记录。',
    parameters: { ...req('novelId', '作品 ID') },
    mutation: 'direct',
    run: async (args) => {
      const { cwd, novelId } = await novelContext(String(args.novelId))
      const runs = await listRunsWithLive(cwd, novelId)
      return runs.map(run => ({
        runId: run.runId,
        pipelineId: run.pipelineId,
        status: run.status,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt ?? null,
        terminalReason: run.terminalReason ?? null,
        pauseReason: run.pauseReason ?? null,
        retryAt: run.retryAt ?? null,
        lastError: run.lastError ?? null,
      }))
    },
  },
  {
    name: 'list_versions',
    title: '列出版本历史',
    description: '列出某部作品的版本历史（版本 id、文件、操作、来源、时间）。',
    parameters: { ...req('novelId', '作品 ID'), ...optNumber('limit', '返回条数上限（正整数）') },
    mutation: 'direct',
    run: async (args) => {
      const { cwd, novelId } = await novelContext(String(args.novelId))
      const { getVersionRepository } = await loadVersionRepository()
      // 非法值回退默认上限（不把 NaN / 非正整数传进仓库层）
      const raw = args.limit
      const limit = typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : C().mcpServer.versionListDefaultLimit
      const response = await getVersionRepository(cwd, novelId).listVersions({ limit })
      return response.items
    },
  },
  {
    name: 'read_version_diff',
    title: '查看版本差异',
    description: '取某版本的完整内容与写入前后内容（用于外部 AI 软件对比与回滚决策）。',
    parameters: { ...req('novelId', '作品 ID'), ...req('versionId', '版本 ID') },
    mutation: 'direct',
    run: async (args) => {
      const { cwd, novelId } = await novelContext(String(args.novelId))
      const { getVersionRepository } = await loadVersionRepository()
      return getVersionRepository(cwd, novelId).getVersionDiff(String(args.versionId))
    },
  },
  {
    name: 'rollback_version',
    title: '回滚到某版本',
    description: '把某文件回滚到指定版本（回滚本身也记一条版本，历史永久保留）。',
    parameters: {
      ...req('novelId', '作品 ID'),
      ...req('versionId', '版本 ID'),
      ...opt('content', '回滚后的内容（缺省取该版本内容）'),
    },
    mutation: 'confirm',
    run: async (args) => {
      const { cwd, novelId } = await novelContext(String(args.novelId))
      const { getVersionRepository } = await loadVersionRepository()
      return getVersionRepository(cwd, novelId).rollbackVersion(
        String(args.versionId),
        false,
        typeof args.content === 'string' ? args.content : undefined,
      )
    },
  },
  {
    name: 'get_settings',
    title: '读取软件设置',
    description: '读取工作空间设置的分段内容（写作参数、联网搜索、内置工具开关、MCP 服务器）。'
      + '返回的是真实落盘内容（写作段含 chapterWords/episodeSeconds/episodeWords/sceneCount，内置工具段含 enabled，MCP 段含 servers）。'
      + '写作区间的生效值由 count_words、章节写入/提交回执与 script（action=inspect）等具体工具自动核对；密钥类设置不在此暴露（加密存储，永不回传明文），MCP 服务器的 headers/env 同样不回传，经 set_setting 写回时省略这两个字段会保留既有值。',
    parameters: {
      namespace: {
        type: 'string',
        // 公开段名单单一真源 runtime-settings.PUBLIC_SETTINGS_SECTION_NAMES（与 set_setting 枚举、
        // 全量读取循环、映射层四方同源，新增段漏改一处即枚举与实现漂移）
        enum: [...PUBLIC_SETTINGS_SECTION_NAMES],
        description: '设置段（缺省返回全部段）',
      },
    },
    mutation: 'direct',
    run: async (args) => {
      const namespace = typeof args.namespace === 'string' ? args.namespace : undefined
      if (namespace) return getPublicSettingsSection(namespace)
      const sections: Record<string, unknown> = {}
      for (const item of PUBLIC_SETTINGS_SECTION_NAMES) {
        sections[item] = await getPublicSettingsSection(item).catch(() => ({}))
      }
      return sections
    },
  },
  {
    name: 'set_setting',
    title: '修改软件设置',
    description: '按段写入工作空间设置：writing 段接受 chapterWords / episodeSeconds / episodeWords / sceneCount（均为「下限-上限」区间，如 2000-3000，缺省不改）；'
      + 'builtin-tools 段接受 enabled（工具 id → 布尔开关）；websearch 段接受 provider / bingMarket / lang / searxngInstances；'
      + 'mcp 段接受 servers（与设置页同源的条目校验，非法条目整单拒绝）。未知键与非法值一律拒绝，不静默落盘。',
    parameters: {
      namespace: { type: 'string', enum: [...PUBLIC_SETTINGS_SECTION_NAMES], required: true, description: '设置段' },
      section: { type: 'object', additionalProperties: true, required: true, description: '该段的内容（只接受该段允许的键）' },
    },
    mutation: 'confirm',
    run: async (args) => {
      const namespace = String(args.namespace)
      await savePublicSettingsSection(namespace, (args.section ?? {}) as Record<string, unknown>)
      broadcastConfigChanged()
      return { success: true, namespace }
    },
  },
  {
    name: 'list_custom_agents',
    title: '列出自定义代理',
    description: '列出工作空间里用户自定义的代理（id、名称、说明、绑定工具与技能、作用域）。',
    parameters: {},
    mutation: 'direct',
    run: async () => {
      const { agentDir } = await requireWorkspace()
      return (await listCustomAgents(agentDir)).map(agent => ({
        id: agent.id,
        name: agent.name,
        description: agent.description,
        tools: agent.tools,
        skills: agent.skills,
        scope: agent.scope ?? 'novel',
      }))
    },
  },
  {
    name: 'save_custom_agent',
    title: '创建或更新自定义代理',
    description: '创建新的自定义代理，或用 originalId 指定既有代理做更新（重命名/改指令/改绑定）。',
    parameters: {
      ...req('id', '代理 ID'),
      ...req('name', '代理名称'),
      ...opt('description', '代理说明'),
      ...req('instructions', '代理指令正文'),
      tools: { type: 'array', items: { type: 'string' }, description: '该代理可见的工具清单（留空表示不绑定）' },
      skills: { type: 'array', items: { type: 'string' }, description: '该代理绑定的技能清单' },
      scope: { type: 'string', enum: ['list', 'novel', 'both'], description: '作用域（缺省 novel）' },
      ...opt('originalId', '更新既有代理时指定其原 ID（不填=新建）'),
    },
    mutation: 'confirm',
    run: async (args) => {
      const { agentDir } = await requireWorkspace()
      const record = await saveCustomAgent(
        agentDir,
        {
          id: String(args.id),
          name: String(args.name),
          ...(args.description !== undefined ? { description: String(args.description) } : {}),
          instructions: String(args.instructions),
          ...(Array.isArray(args.tools) ? { tools: args.tools.map(String) } : {}),
          ...(Array.isArray(args.skills) ? { skills: args.skills.map(String) } : {}),
          ...(args.scope !== undefined ? { scope: args.scope as 'list' | 'novel' | 'both' } : {}),
        },
        typeof args.originalId === 'string' && args.originalId ? args.originalId : undefined,
      )
      broadcastConfigChanged('customAgents')
      return { id: record.id, name: record.name }
    },
  },
  {
    name: 'delete_custom_agent',
    title: '删除自定义代理',
    description: '按 id 删除一个自定义代理（内置代理不可删）。',
    parameters: { ...req('id', '自定义代理 ID') },
    mutation: 'confirm',
    run: async (args) => {
      const { agentDir } = await requireWorkspace()
      await deleteCustomAgent(agentDir, String(args.id))
      broadcastConfigChanged('customAgents')
      return { success: true, id: String(args.id) }
    },
  },
  {
    name: 'list_skills',
    title: '列出技能',
    description: '列出工作空间技能（含用户手动放进技能目录的技能包），可带文件树查看内部文件清单。停用的技能对模型不可见（与技能加载器同口径）。',
    parameters: { withTree: { type: 'boolean', description: '是否返回文件树' } },
    mutation: 'direct',
    run: async (args) => {
      const { agentDir } = await requireWorkspace()
      const disabled = new Set(await loadDisabledSkills(agentDir))
      if (!args.withTree) {
        return (await listSkillFiles(agentDir))
          .filter(skill => !disabled.has(skill.id))
          .map(skill => ({
            id: skill.id,
            name: skill.name,
            description: skill.description,
          }))
      }
      const tree = await listSkillTree(agentDir)
      return {
        ...tree,
        // 列表页/全局助手的模型面与设置页不同：停用技能必须整包不可见（AGENTS §0.20），
        // 目录树读取入口不能成为绕过停用门控的旁路。
        skills: tree.skills.filter(node => node.skill?.disabledState !== 'off'),
      }
    },
  },
  {
    name: 'read_skill_file',
    title: '读取技能文件',
    description: '读取技能包内某个文本文件的全文（只读；停用技能、越界、链接、非文本、超限一律拒绝）。',
    parameters: { ...req('skillId', '技能 ID'), ...req('path', '技能包内相对路径') },
    mutation: 'direct',
    run: async (args) => {
      const { agentDir } = await requireWorkspace()
      const skillId = String(args.skillId)
      const state = await resolveSkillEnableState(agentDir, skillId)
      if (state && !state.enabled) throw new Error(`技能「${skillId}」已停用，不可读取其包内文件`)
      return { content: await readSkillFileText(agentDir, skillId, String(args.path)) }
    },
  },
  {
    name: 'create_skill',
    title: '创建技能',
    description: '按 id + 正文新建一个技能包（工作空间技能目录，标准 SKILL.md + skill.json 形态），'
      + 'files 可写入 references/、scripts/ 等附加文件形成多文件结构（SKILL.md 与 skill.json 由宿主生成，'
      + 'scripts/ 下的 .mjs/.js/.cjs 自动登记为可执行脚本）；可同时把新技能绑定给若干代理——一次完成「建技能 + 绑定」。',
    parameters: {
      ...req('id', '技能 ID（kebab-case）'),
      ...opt('name', '技能展示名'),
      ...req('description', '技能描述（写清什么情况下应使用该技能）'),
      ...req('content', 'SKILL.md 正文（不含 frontmatter）'),
      files: {
        type: 'array',
        description: '技能包内附加文件（多文件结构，如 references/清单.md、scripts/check.mjs）',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', required: true, description: '技能包内相对路径' },
            content: { type: 'string', required: true, description: '文件全文（UTF-8 文本）' },
          },
        },
      },
      bindAgentIds: { type: 'array', items: { type: 'string' }, description: '创建后要绑定的代理 ID 列表' },
    },
    mutation: 'direct',
    run: async (args) => {
      const { agentDir } = await requireWorkspace()
      const binds = [...new Set((Array.isArray(args.bindAgentIds) ? args.bindAgentIds : []).map(agentId => String(agentId).trim()).filter(Boolean))]
      const builtin = agentLabels()
      for (const agentId of binds) {
        if (agentId === C().agents.generalId) throw new Error('通用代理的技能绑定不可配置（恒为全部技能）')
        if (Object.hasOwn(builtin, agentId)) continue
        const custom = (await listCustomAgents(agentDir)).find(agent => agent.id === agentId)
        if (custom) throw new Error(`自定义代理「${custom.name}」的技能集在「设置 → 自定义代理」中维护，创建技能时只能绑定内置代理`)
        throw new Error(`代理 ID 无效: ${agentId}`)
      }
      const created = await createSkill(agentDir, {
        id: String(args.id),
        ...(args.name !== undefined ? { name: String(args.name) } : {}),
        ...(args.description !== undefined ? { description: String(args.description) } : {}),
        content: String(args.content),
        ...(Array.isArray(args.files) && args.files.length > 0 ? { files: args.files as Array<{ path: string; content: string }> } : {}),
        ...(binds.length > 0 ? { bindAgentIds: binds } : {}),
      })
      // 新技能可能携带 AI 味词库（同 id 覆盖）：缓存必须失效，否则判定仍读旧包内容
      invalidateFlavorLexiconCache()
      broadcastConfigChanged()
      return { id: created.id, path: created.path, boundAgents: created.boundAgents }
    },
  },
  {
    name: 'list_plugins',
    title: '列出已装 dsh 插件',
    description: '列出插件目录里的 dsh 官方插件（目录形态自动生效：放进去即被装载）。',
    parameters: {},
    mutation: 'direct',
    run: async () => ({ pluginDir: pluginRootDir(), plugins: await listInstalledPlugins() }),
  },
  {
    name: 'install_plugin',
    title: '安装 dsh 插件',
    description: '把一个标准 npm 包形态的 dsh 插件写入插件目录（目录形态自动生效：写入后运行时重引导）。'
      + 'files 为包内相对路径与文本内容（至少含 package.json 与 package.json main 指向的入口文件）；'
      + '同名插件已存在时拒绝（先 remove_plugin 再装）。',
    parameters: {
      ...req('name', '插件目录名'),
      files: {
        type: 'array',
        description: '包内文件（相对路径 + 文本内容）',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', required: true, description: '包内相对路径' },
            content: { type: 'string', required: true, description: '文件全文' },
          },
        },
      },
    },
    mutation: 'confirm',
    run: async (args) => {
      const installed = await installPluginPackage(String(args.name), args.files as Array<{ path: string; content: string }>)
      // 目录监听外的兜底：监听关闭/从未启动时也立即生效（已驻留运行时才重建；
      // rebuildRuntimeForPlugins 契约 = 内部收口、永不拒绝，故不再叠加 catch）
      startPluginWatch()
      const { rebuildRuntimeForPlugins } = await import('../agent/dsh-runtime.js')
      await rebuildRuntimeForPlugins()
      broadcastConfigChanged()
      return installed
    },
  },
  {
    name: 'remove_plugin',
    title: '移除 dsh 插件',
    description: '按目录名移除一个已安装的 dsh 插件（删除后运行时重引导，插件能力立即下线）。',
    parameters: { ...req('name', '插件目录名') },
    mutation: 'confirm',
    run: async (args) => {
      await removePluginPackage(String(args.name))
      startPluginWatch()
      const { rebuildRuntimeForPlugins } = await import('../agent/dsh-runtime.js')
      await rebuildRuntimeForPlugins()
      broadcastConfigChanged()
      return { success: true, name: String(args.name) }
    },
  },
  {
    name: 'create_novel',
    title: '创建作品（小说/剧本）',
    description: '在工作空间创建一个新作品项目（生成标准目录结构并登记到作品列表；返回 id、名称、类型与目录）。'
      + 'kind 可选 novel（缺省，小说项目）或 screenplay（剧本项目，等同 create_screenplay）；'
      + 'name 为书名/剧本名，author 为作者名（都可留空）；'
      + 'sourceNovelId 可选，为另一类型项目的 ID（新建剧本可基于已有小说，新建小说可基于已有剧本）：系统只读源项目并把必要产物复制到新项目 资料库/来源小说/ 或 资料库/来源剧本/ 作为参考，绝不修改源项目；同类型来源会被拒绝。',
    parameters: {
      ...opt('name', '书名/剧本名'),
      ...opt('author', '作者名'),
      kind: { type: 'string', enum: ['novel', 'screenplay'], description: '作品类型（缺省 novel；screenplay = 剧本项目）' },
      ...opt('sourceNovelId', '跨类型参考来源作品 ID（新建剧本可基于已有小说；新建小说可基于已有剧本；源只读）'),
    },
    mutation: 'direct',
    run: async (args) => {
      const kind = args.kind === 'screenplay' ? 'screenplay' : args.kind === 'novel' ? 'novel' : undefined
      if (args.kind !== undefined && kind === undefined) throw new Error('kind 只能是 novel 或 screenplay')
      const sourceNovelId = typeof args.sourceNovelId === 'string' && args.sourceNovelId.trim() ? args.sourceNovelId.trim() : undefined
      const novel = await createNovelRecord({
        ...(typeof args.name === 'string' && args.name ? { name: args.name } : {}),
        ...(typeof args.author === 'string' && args.author ? { author: args.author } : {}),
        ...(kind ? { kind } : {}),
        ...(sourceNovelId ? { sourceNovelId } : {}),
      })
      return { id: novel.id, name: novel.name, path: novel.path, kind: novel.kind ?? kind ?? 'novel' }
    },
  },
  {
    name: 'create_screenplay',
    title: '创建剧本',
    description: '在工作空间创建一部新剧本项目（短剧/剧集/电影/舞台剧；目录与小说同构（设计/总纲/集纲/正文/伏笔/资料库，无顶层 剧本/），生成标准目录结构并登记到作品列表；返回 id、名称、类型与目录）。'
      + 'name 为剧本名，author 为作者名（都可留空）；'
      + 'sourceNovelId 可选，为已有【小说项目】ID（把已有小说转换为剧本 / 基于小说改编时填）：系统新建剧本项目并把来源小说的设计、总纲、卷纲、章纲、正文、伏笔复制到新项目 资料库/来源小说/ 作为只读参考，绝不修改原小说；传入剧本项目 ID 会被拒绝。',
    parameters: {
      ...opt('name', '剧本名'),
      ...opt('author', '作者名'),
      ...opt('sourceNovelId', '来源小说项目 ID（可选；把已有小说转为剧本时填，复制到 资料库/来源小说/，不修改原小说）'),
    },
    mutation: 'direct',
    run: async (args) => {
      const sourceNovelId = typeof args.sourceNovelId === 'string' && args.sourceNovelId.trim() ? args.sourceNovelId.trim() : undefined
      const novel = await createNovelRecord({
        ...(typeof args.name === 'string' && args.name ? { name: args.name } : {}),
        ...(typeof args.author === 'string' && args.author ? { author: args.author } : {}),
        kind: 'screenplay',
        ...(sourceNovelId ? { sourceNovelId } : {}),
      })
      return { id: novel.id, name: novel.name, path: novel.path, kind: 'screenplay' as const }
    },
  },
  {
    name: 'update_tool_bindings',
    title: '配置工具权限',
    description: '配置某个代理可见的工具清单（工具绑定表的唯一真源）。'
      + 'agentId 为内置或自定义代理 ID；toolNames 为完整清单（全量替换：未列入的工具对该代理完全不可见）。'
      + 'toolNames 为空数组表示该代理零工具。',
    parameters: {
      ...req('agentId', '代理 ID'),
      toolNames: { type: 'array', items: { type: 'string' }, required: true, description: '工具名完整清单（全量替换）' },
    },
    mutation: 'direct',
    run: async (args) => {
      const { agentDir } = await requireWorkspace()
      // 缺清单不是「零工具」：空数组是全量替换的合法输入，缺字段/形态不对则拒绝，
      // 否则一次畸形调用会把该代理的绑定整行清空（授权配置的静默销毁）
      const entries = args.toolNames
      if (!Array.isArray(entries) || entries.some(entry => typeof entry !== 'string')) {
        throw new Error('工具名清单无效: toolNames 必须是字符串数组（全量替换，空数组表示零工具）')
      }
      // 归一 + 作用域裁决 + 落盘走单一编排器：自定义代理写注册表记录、内置代理写绑定矩阵
      const updated = await updateAgentToolBindings(agentDir, String(args.agentId), entries)
      broadcastConfigChanged(updated.target === 'custom' ? 'customAgents' : 'skillBindings')
      return { agentId: updated.agentId, toolNames: updated.toolNames }
    },
  },
  // 内置创作事务能力的 MCP 暴露（script / 章节事务 / 图像生成 / count_words / inspect_body /
  // check_chapter_titles / save_draft / run_skill_script）：与内置工具同名同能力
  ...internalAuthoringCapabilities,
  // 导入编排三步能力（与外部驱动模式共用同一份执行体）
  ...externalImportCapabilities,
  // 全局治理类内部工具（设置覆盖层 / MCP 配置 / 技能管理）
  ...governanceCapabilities,
]

/** 按名取能力（全局助手侧与 MCP 侧共用同一份清单） */
export function capabilityOf(name: string): WorkspaceCapability | undefined {
  return workspaceCapabilities.find(capability => capability.name === name)
}
