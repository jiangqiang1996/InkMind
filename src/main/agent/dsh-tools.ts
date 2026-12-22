// DeepSeek Harness 工具层：InkMind 文件工具注册 + 代理身份注册表 + 绑定 guard。
// 工具通过 dsh ToolRuntime 分发，调用方代理身份由 ToolRunContext.agent 提供。
//
// 权限模型只有两个正交维度，本文件是它们的执法点：
// 1. 文件可达范围 = 会话 cwd（validatePath 围栏）+ 用户本轮选择的外部只读票据；
// 2. 工具可用性 = 代理的工具绑定清单（identity.allowedTools），未绑定即不可见也不可执行。
// 除会话级显式拒绝（toolsHidden/denyTools、非交互问答、图片未配置、技能未绑定）外，
// 不存在第三套按代理区分的路径或工具规则。
import { existsSync, realpathSync } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import type { Stats } from 'node:fs'
import { defineTool, type ToolExecution } from '@deepseek-ai/dsh-tools'
import { createGetSelectionTool } from './selection-tool.js'
import type { AgentError, AgentPersonaConfig } from '../../shared/types/agent.js'
import type { WorkflowSessionBinding } from '../../shared/types/workflow.js'
import type { FileChangeSummary } from '../../shared/types/index.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { describeError } from '../../shared/error-text.js'
import { validateImageRequestOptions } from '../../shared/image-options.js'
import { skillGateDeniedTools } from './skill-gates.js'
import { C, compiledRegex } from '../../shared/app-config.js'
import { replacePlaceholder } from '../../shared/text-template.js'
import { countWords } from '../../shared/word-count.js'
import { compareNaturalName } from '../../shared/natural-sort.js'
import { isSafeRelativePath } from '../../shared/rel-path.js'
import { inspectBody, type FlavorLexicon } from '../../shared/body-inspect.js'
import { resolveFlavorLexicons, traditionalCharSet } from '../skills/body-inspect-context.js'
import { pathIsWithin, toNativePosix, validatePath, WorkspaceBoundaryError, type FencedPath } from '../fs/path-fence.js'
import { checkChapterTitles, checkWorkspaceChapterTitles } from '../fs/chapter-title-check.js'
import type { ChapterTitleScope } from '../../shared/chapter-title-uniqueness.js'
import { writeLog } from '../logger.js'
import { resolveSkillDir, resolveSkillsForAgent } from '../skills/skills-manager.js'
import { runSkillScript, SkillScriptBoundaryError } from './skill-script-runner.js'
import { authorizeSkillScriptPath } from './skill-script-access.js'
import { resolveNovelTarget, novelProductPathRoot } from './novel-path.js'
import { currentSandboxPolicy, fallbackSandboxPolicy, sandboxWriteVerdict } from './sandbox-enforcement.js'
import { describeScriptRangeFailures, isScriptPath, parseScript, checkScriptRanges } from '../../shared/script-format.js'
import { isBodyPath } from '../../shared/body-format.js'
import { loadScreenplayProjectSettings } from './screenplay-settings.js'
import { isImageToolName, mcpServerOf, toolAllowedForDomain } from '../../shared/tool-catalog.js'
import { agentDomainOf, agentDomainMatches } from '../../shared/work-kind.js'
import { resolveChapterWordRange, resolveProjectWritingParams, resolveScriptRanges, buildProjectWritingParamsToolResult, buildGlobalWritingParamsToolResult } from '../settings/writing-params.js'
import { writeWholeScript, patchScript } from './script-write.js'
import { registerGlobalAssistantTools } from './global-tools.js'
import {
  appendChapterBlocks,
  beginChapterDraft,
  chapterDraftSnapshot,
  commitChapterDraft,
  discardChapterDraft,
  chapterDraftWriteTarget,
  patchChapterBody,
  writeWholeChapter,
  type ChapterDraftOwner,
  type ChapterPatchRange,
} from './chapter-draft.js'
import {
  generateImages,
  hasImageModelConfigured,
  getEffectiveNovelMeta,
  emitGeneratedImages,
} from '../image/image-service.js'
import { registerRenameTools } from './rename-tools.js'
import {
  isConfigPath,
  resolveReadableTarget,
  writePermissionViolation,
  type ReadableTarget,
  type ReadableTargetFailure,
  type WriteToolName,
} from './fs-access.js'
import { rememberCallIdentity } from './fs-context.js'
import type { TaskReadGrant } from './task-read-grant.js'

/** 会话作用域：事件转发与工具面归属的寻址键 */
export interface AgentToolScope {
  novelId: string
  sessionId: string
  taskId: string
  /**
   * 对话宿主面（对话类交互事件的投递目标，与 novelId 代表的文件域解耦）。
   *
   * 为什么需要它：全局助手（列表窗）以跨书委派执行器在小说域起会话（scope.novelId = 目标
   * 小说，文件读写都发生在该小说目录），而这段对话的宿主面始终是列表窗的全局助手面板。
   * 问答卡等对话交互按 novelId 路由会落到小说窗口——用户在列表窗发起的任务，提问却出现在
   * 目标小说的工作台右栏，对话被劈成两半（提问既看不见也答不了）。
   * hostSurface 让身份自带对话面：'list' → 列表窗，'novel' → 该小说窗口。
   */
  hostSurface: 'list' | 'novel'
}

export interface AgentWriteRequest {
  relPath: string
  content: string
  agentId: string
  taskId: string
  /**
   * 显式基线 CAS（调用方已按自己的闸门读盘取得基线时传入），
   * 由它裁决而不是任务起始快照。缺省 undefined = 按会话的任务起始快照裁决（对话直写、
   * 工作流单元、委派会话的常规口径）。
   */
  baseline?: string | null
}

export interface AgentWriteOutcome {
  filePath: string
}

/**
 * 章节事务已落盘后的宿主记账载荷（不重复写盘）。
 *
 * 章节事务自己完成格式装配、完整性闸门与版本快照，不走 writeAgentFile；但文件变更卡、
 * 工作流产物、委派结果与 MCP 任务结果都只认 onWrite 记账。这里把「已提交」这一事实交给
 * 会话装配方的同一记账出口，磁盘写入仍只有章节事务一条。
 */
export interface AgentFileCommit {
  /** 会话坐标系路径（与 onWrite 的 relPath 同口径，用于批量进度与观察台账） */
  relPath: string
  /** 实际落盘的小说相对路径（全局会话重键后的形态） */
  filePath: string
  /** 版本仓库所在小说目录 */
  cwd: string
  /** 实际落盘内容（回填观察台账） */
  content: string
  operation: 'create' | 'replace'
  fileChange: FileChangeSummary
}

/**
 * 模型读到的文件内容（观察回报：读即观察）。
 *
 * 官方 fs 契约的读方法（readText / streamText）由 InkMindFileSystem 提供方实现，
 * 读取成功后经本载荷回报宿主：宿主据此把「模型最近一次观察到的内容」登记为该路径的
 * 写入基线（观察台账）。写入车道据此做 CAS 裁决——观察后未被改动即放行，被改动即拒绝，
 * 绝不覆盖用户在任务期间对同一文件的编辑。
 *
 * 只承载 cwd 内的常规文件：外部授权文件（grant）与技能包资源都在 cwd 之外或 .inkmind 下，
 * 本就不可写，回报它们只会污染台账。
 */
export interface AgentReadObservation {
  /** 会话 cwd 相对路径（POSIX，与写入车道的 relPath 同口径） */
  relPath: string
  /** 读到的完整文件内容（空串 = 空文件；非空即模型看到的那一份） */
  content: string
}

/** 子会话内部事件（流式输出/深度思考/工具调用），供父会话观察者渲染内部会话 */
export interface SubSessionInternalEvent {
  type: 'text_delta' | 'reasoning_delta' | 'tool_start' | 'tool_end' | 'start' | 'done' | 'error'
  delta?: string
  tool?: string
  callId?: string
  paramsSummary?: string
  resultSummary?: string
  success?: boolean
  /** start 事件携带：本子代理嵌套深度（父代理 depth+1）与直接父级 subTaskId */
  depth?: number
  parentSubTaskId?: string
  /** done 事件携带 */
  summary?: string
  error?: string
}


/** 一个调用方代理在 InkMind 域内的完整身份；在代理创建窗口注册，随代理销毁 */
export interface AgentIdentity {
  agentId: string
  /** 当前作品类型（小说 / 剧本；列表页与设置页会话为 undefined）：技能、代理与提示词按类型隔离 */
  projectKind?: import('../../shared/work-kind.js').WorkKind
  /** 当前代理所属作品域（内置代理由 ID 推导，自定义代理取注册记录 domain；会话装配期已验证与 projectKind 匹配） */
  agentDomain?: import('../../shared/work-kind.js').WorkDomain
  /** 工作空间根（作品目录），路径解析边界 */
  cwd: string
  /** .inkmind 配置目录绝对路径：技能族定位已安装技能包（脚本执行与绑定解析） */
  agentDir: string
  scope: AgentToolScope
  /** 工具绑定裁决结果（绑定表 × 本次运行注册表）：未列入者既不注册给模型也不可执行 */
  allowedTools: readonly string[]
  /** 代理 persona（官方 @deepseek-ai/dsh-persona 行 config 形状）：会话装配期挂到本会话作用域，
   *  身份段/收尾段/完整接管/运行时上下文开关全部经官方行生效；子代理沿用父 persona */
  persona?: AgentPersonaConfig
  /** 根任务本轮选择读取 grant；子代理身份桥沿任务树继承 */
  readGrant?: TaskReadGrant
  /** 浮窗模式：仅允许操作当前打开的文件 */
  allowedTargetPath?: string
  /** 改写会话的目标文件（rewrite/generate 请求的 sourcePath）：本会话整体职责就是重写这一个文件，
   *  因此它是正文路径唯一被 write 放行的形态（见 refuseBodyPathWrite）。缺省即普通会话 */
  rewriteTargetPath?: string
  /** 选区改写上下文：write 工具把模型输出拼接回选区后再落盘（规则见 shared/content-splice） */
  selection?: { text: string; range?: { startLine: number; endLine: number } }
  /** 直写落盘回调（会话装配方提供）：写入经版本仓库留快照，回调抛错即写入失败 */
  onWrite?: (params: AgentWriteRequest) => Promise<AgentWriteOutcome>
  /** 读取观察回报回调（会话装配方提供）：官方 fs 读方法读成功后回报「模型读到了什么」，
   *  宿主据此登记写入基线（观察台账）。缺省即不回报，写入按「未观察」裁决。 */
  onRead?: (params: AgentReadObservation) => void
  /** 章节事务的写入基线（观察台账 / 车道自有基线）：缺省 undefined = 不做基线裁决。
   *  null = 目标在基线时不存在（必须仍不存在）；字符串 = 观察到的内容（CAS）。 */
  getWriteBaseline?: (relPath: string) => Promise<string | null | undefined>
  /** 章节事务已落盘后的记账回调（文件变更卡 / 工作流产物 / 委派结果）：不得再次写盘。 */
  onFileCommitted?: (params: AgentFileCommit) => void
  /** 子会话内部事件回调（文本/思考/工具调用），供父会话观察者渲染内部会话 */
  onSubSessionEvent?: (subTaskId: string, subAgentId: string, event: SubSessionInternalEvent) => void
  /** 文件产出规则文本（按本会话实际工具面生成；write 未授权为空）。子会话经身份桥继承同一份 */
  fileOutputInstructionText?: string
  /** 预构建的读取范围系统提示段（按代理默认域 + 会话交互性生成）。子会话经身份桥继承同一份 */
  readPolicyText?: string
  /** 预构建的任务范围系统提示段（按会话交互性生成）。子会话经身份桥继承同一份 */
  taskScopePolicyText?: string
  /** 预构建的目录指南文本（系统提示词注入；无文件能力时为 undefined） */
  directoryGuide?: string
  /** 预构建的章节字数硬约束文本（静态政策：区间由 count_words 与写入回执自动核对；
   *  仅当本会话绑定 count_words 时有值）。
   *  装配期算好后随身份下发：子代理身份桥是同步回调，父文本原样复用 */
  wordCountPolicyText?: string
  /** 嵌套委派深度（顶层代理=0；sub_session 事件 depth=代理 depth+1，即根会话直子=1） */
  depth?: number
  /** 该代理的采样温度（0~2；缺省 = 不向本会话的任何模型请求注入 temperature）。
   *  装配期一次性取自代理配置（model-bindings.json / custom-agents.json），子会话经身份桥继承；
   *  改设置对在途会话不生效，下一条消息重新装配时生效。合法性真源 @shared/model-temperature */
  temperature?: number
  /** 技能族可见性裁决（创建窗口预计算）：false = 本会话 restrict 隐藏 skill 工具，子会话经身份桥同步继承 */
  skillToolsVisible?: boolean
  /** 会话工具域（与对话宿主面 hostSurface 解耦）：列表窗里的跨书委派 / 外部 MCP 小说会话
   *  对话面是列表窗但文件域是目标小说，自动审批根与工具面必须按 toolDomain 而非 hostSurface 裁决 */
  toolDomain?: 'list' | 'novel'
  /** 问答工具可见性裁决（非交互会话预计算）：false = 本会话 restrict 隐藏 ask_user_question，子会话经身份桥同步继承 */
  questionsVisible?: boolean
  /** 审批豁免（无人值守会话：CLI / 工作流 / 纯模型会话）：manual 模式下不产生审批请求、直接放行 */
  approvalExempt?: boolean
  /** 只读会话（工作流只读审阅）：denyTools 之外再硬拒全部 MCP / shell / 技能脚本工具 */
  readonlySession?: boolean
  /** 纯模型/核验会话的整体工具隐藏裁决；子会话必须继承 */
  toolsHidden?: boolean
  /** 调用方传入的会话级显式 denyTools；子会话与 guard 双重继承 */
  denyTools?: readonly string[]
  /** 技能门控专用拒绝清单（显式 denyTools + 只读会话硬拒绝工具；不含图像/问答工具可见性门控） */
  skillDeniedTools?: readonly string[]
  /** setup 阶段汇总后的全部已注册隐藏工具名；子会话按此名单 restrict，guard 同步执法 */
  sessionDeniedTools?: readonly string[]
  /** generate_image 的会话级可见性裁决（绑定 + 图像模型配置 + 会话 deny 的合取） */
  imageToolsVisible?: boolean
  /** 工作流节点会话身份：非交互白名单与节点定位；存在即按工作流白名单硬执法 */
  workflowScope?: WorkflowSessionBinding
}

// 身份登记与读取的实现独立成模块（agent/agent-identity.ts）：注册方与读取方分属同一个
// 装配环的两端，独立后彼此不必互相 import（此处按原路径转出，调用方零改动）。
import { getAgentIdentity, setAgentIdentity } from './agent-identity.js'
export { setAgentIdentity, getAgentIdentity }

// ---------------------------------------------------------------------------
// 工具参数与可见错误文案
// ---------------------------------------------------------------------------

/** catch 到非 Error 抛出物时产出可读消息（统一 5 处工具的 catch 文案） */
function errorMessageOf(error: unknown): string {
  return describeError(error)
}


// ---------------------------------------------------------------------------
// 模型可见错误协议（沿用旧 AgentError JSON 文本约定）
// ---------------------------------------------------------------------------

// 协议语义标记：标识返回值是"模型可见的工具结果文本"（恒等透传，保留以明确协议边界）
export function result(text: string): string {
  return text
}

/** 模型可见错误文本（单一实现；global-tools 等模型侧工具面共用，code 由 AgentErrorCode 收窄） */
export function errorText(code: AgentError['code'], message: string, details?: AgentError['details']): string {
  const error: AgentError = { code, message, details }
  return result(JSON.stringify(error))
}


/**
 * dsh 工具 guard（单调拒绝、分发前置、fail-closed）：
 * 1. 未注册身份的调用一律拒绝（防匿名调用越权）；
 * 2. 会话级显式拒绝（整体隐藏 / denyTools / setup 汇总名单）之上是唯一的授权面——
 *    代理的工具绑定清单 identity.allowedTools。未列入者既不注册给模型，也在此拒绝执行，
 *    官方 spawn 新会话、工具注册竞态或直接调执行器都拿不到它。
 * 3. 三条与绑定正交的会话属性各自再拒一道：技能未绑定（skillToolsVisible）、
 *    非交互会话提问（questionsVisible）、未配置图像模型（imageToolsVisible）。
 *
 * 文件路径级裁决不在本层（guard 拿不到已解析的路径），由 read/write 工具内的
 * validatePath 围栏与 .inkmind 黑名单承担。
 */
/** 只读会话的硬拒绝工具族：写盘、出图、系统命令、技能脚本、外部 MCP、跨会话委派、workflow 编排。
 *  可见性过滤（dsh-runtime.collectSessionDeniedTools）与执行执法（本文件）共用这一判据。
 *  workflow 的 PTC 运行时是 danger-full-access（脚本内部可任意写盘），只读会话必须整工具收回，
 *  否则读写边界只覆盖工具面、不覆盖脚本面。
 *  技能加载器 `skill` 不在其列：只读审阅（一致性巡查、伏笔对账）仍要能读取技能正文，
 *  收回的是可写盘的 `run_skill_script`（skillScriptToolNames）。
 *  `edit` 与 `generate_image` 字面量 = 固定注册名（前者属官方 dsh-tool-fs、后者由本文件注册表固定），
 *  非可配置项；可配置的委派工具名一律走 C().agents.delegationToolName，常量改名后只读面照常命中。
 *  合并后的 `script` 不在名称级拒绝名单（其中 action=inspect 只读、只读审查单元仍需要）：
 *  write/patch 由 guard 按调用参数 action 拒绝（`readonlyScriptDenied`）。 */
export function readonlyDeniedTool(name: string): boolean {
  return mcpServerOf(name) !== null
    // 旧工作空间 constants 覆盖层可能仍把 `script` 列入 auditDenyToolNames（script_write/
    // script_patch 退役合并的残留）：名称级拒绝对 script 失效，改由 readonlyScriptDenied 按 action 裁决
    || (name !== 'script' && C().agents.auditDenyToolNames.includes(name))
    || C().agents.shellToolNames.includes(name)
    || C().agents.skillScriptToolNames.includes(name)
    || name === C().dsh.workflow.toolName
    || name === 'edit'
    || isImageToolName(name)
    || name === C().agents.delegationToolName
}

/** 只读会话对统一 `script` 工具的按动作裁决：inspect 只读放行，write/patch 与无效动作一律拒绝 */
function readonlyScriptDenied(name: string, args: unknown): boolean {
  if (name !== 'script') return false
  const action = args && typeof args === 'object' ? (args as { action?: unknown }).action : undefined
  return action !== 'inspect'
}

/** 工作流写入节点的产物白名单执法：写路径参数必须落在节点声明的产物清单内。
 *  只检查会落盘且携带 file_path 的工具；读取/浏览器/技能加载等不在此列。 */
const WORKFLOW_WRITE_PATH_TOOLS: ReadonlySet<string> = new Set([
  'write', 'edit', 'chapter_write', 'chapter_begin', 'chapter_patch', 'script',
])

function workflowUndeclaredWrite(identity: AgentIdentity, toolName: string, args: unknown): string | undefined {
  const scope = identity.workflowScope
  if (!scope || scope.profile !== 'prompt-write') return undefined
  if (!WORKFLOW_WRITE_PATH_TOOLS.has(toolName)) return undefined
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined
  const record = args as Record<string, unknown>
  if (toolName === 'script' && record.action === 'inspect') return undefined
  const raw = record.file_path ?? record.path ?? record.filePath
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  let normalized: string
  try {
    normalized = validatePath(identity.cwd, raw.trim()).normalizedRel
  } catch {
    normalized = raw.trim().replaceAll('\\', '/')
  }
  const allowed = scope.allowedWrites ?? []
  // 精确路径，或以 / 结尾的目录级声明（集纲等运行期才确定文件名的节点用，如 集纲/）
  const permitted = allowed.some(entry => {
    const declared = entry.replaceAll('\\', '/')
    return declared === normalized || (declared.endsWith('/') && normalized.startsWith(declared))
  })
  return permitted ? undefined : normalized
}

function permissionDenyReason(exec: Readonly<ToolExecution>): string | undefined {
  const identity = getAgentIdentity(exec.agent)
  if (!identity) return `EAGENT_SESSION: 会话未初始化（代理身份未注册），拒绝执行工具 ${exec.name}`
  if (identity.toolsHidden === true) {
    return `EAGENT_PERM: 当前会话已隐藏全部工具，拒绝执行 ${exec.name}`
  }
  if (identity.projectKind && !agentDomainMatches(identity.agentDomain ?? agentDomainOf(identity.agentId), identity.projectKind)) {
    return `EAGENT_PERM: 代理 ${identity.agentId} 不适用于当前作品类型`
  }
  if (identity.projectKind && !toolAllowedForDomain(exec.name, identity.projectKind)) {
    return `EAGENT_PERM: 工具 ${exec.name} 不适用于当前作品类型`
  }
  if (identity.denyTools?.includes(exec.name) || identity.sessionDeniedTools?.includes(exec.name)) {
    return `EAGENT_PERM: 当前会话已隐藏工具 ${exec.name}`
  }
  // 工作流会话先过 allowlist（最高优先级硬边界）：任何非本 profile 白名单工具
  // （含问答/委派/嵌套 workflow/MCP/全局 UI 工具）一律拒绝，绑定表与其它门控不能架空
  if (identity.workflowScope) {
    const tools = C().workflow.tools
    const allow = identity.workflowScope.profile === 'decision'
      ? tools.decision
      : identity.workflowScope.profile === 'prompt-readonly'
        ? tools.promptReadonly
        : tools.promptWrite
    if (exec.name === 'ask_user_question' || !allow.includes(exec.name)) {
      return `EWORKFLOW_TOOL_DENIED: 工作流会话禁止调用工具 ${exec.name}`
    }
    if (identity.workflowScope.profile === 'prompt-write') {
      const miss = workflowUndeclaredWrite(identity, exec.name, exec.arguments)
      if (miss !== undefined) return `EWORKFLOW_TOOL_DENIED: 工作流会话禁止写入未声明产物 ${miss}`
    }
  }
  // 只读会话的硬边界先于 MCP 早退：MCP（外部副作用不可枚举）、系统命令、技能脚本、
  // 会落盘的写作/编辑/出图工具与跨会话委派一律拒绝——它们都能绕过只读会话的写入执法（onWrite）。
  // 统一 `script` 工具按 action 分权：inspect 只读放行，write/patch 与其它动作拒绝。
  if (identity.readonlySession === true
    && (readonlyDeniedTool(exec.name) || readonlyScriptDenied(exec.name, exec.arguments))) {
    return `EAGENT_PERM: 只读会话无权使用工具 ${exec.name}`
  }
  // MCP 工具无权限配置面：外部 MCP（mcp__<服务器>__<工具>）的授权唯一来源就是代理工具绑定
  // 清单，没有「按工具配权限」的开关。下列闸门只针对 InkMind 自有工具族——让它们误伤
  // MCP 工具等于凭空造出一个用户无法配置的权限位。
  if (mcpServerOf(exec.name) !== null) {
    return identity.allowedTools.includes(exec.name) ? undefined : `EAGENT_PERM: 代理 ${identity.agentId} 未绑定工具 ${exec.name}`
  }
  if (identity.imageToolsVisible === false && isImageToolName(exec.name)) {
    return `EAGENT_PERM: 当前会话无权使用工具 ${exec.name}`
  }
  if (C().agents.skillToolNames.includes(exec.name) && identity.skillToolsVisible !== true) {
    return `EAGENT_PERM: 当前会话未授权技能工具，拒绝执行 ${exec.name}`
  }
  if (identity.questionsVisible === false && exec.name === 'ask_user_question') {
    return `EAGENT_PERM: 当前会话为非交互运行，无权使用工具 ${exec.name}`
  }
  if (!identity.allowedTools.includes(exec.name)) {
    return `EAGENT_PERM: 代理 ${identity.agentId} 未绑定工具 ${exec.name}`
  }
  return undefined
}

/** 组装并注册 InkMind 全局工具集（仅可在 harness 引导时调用一次：dsh register 对同名工具重复注册直接抛错） */
export function registerInkMindGlobalTools(ctx: {
  tools: {
    register: (definition: never) => () => void
    guard: (guard: (exec: Readonly<ToolExecution>) => string | undefined) => () => void
  }
}): () => void {
  const disposers: Array<() => void> = []

  // read / write / edit 为官方 @deepseek-ai/dsh-tool-fs 工具（dsh-runtime 挂载，dsh 半角
  // 命名空间直接注册）；宿主策略（读范围执法、写执法链、正文改道、直写车道）由
  // InkMindFileSystem 提供方在 fs 契约方法内执行（agent/inkmind-fs.ts + agent/fs-access.ts）
  // as never：InkMind defineTool 产出的定义与 SDK register 期望的 ToolDefinition 泛型不兼容（output schema 推断差异）
  // 章节事务动词：整篇写入（chapter_write）为主车道，分段车道（begin/append/commit）
  // 服务长章分块产出与残章恢复，修补（patch）与放弃（abort）各司其职
  disposers.push(ctx.tools.register(createChapterWriteTool() as never))
  disposers.push(ctx.tools.register(createChapterBeginTool() as never))
  disposers.push(ctx.tools.register(createChapterAppendTool() as never))
  disposers.push(ctx.tools.register(createChapterCommitTool() as never))
  disposers.push(ctx.tools.register(createChapterPatchTool() as never))
  disposers.push(ctx.tools.register(createChapterAbortTool() as never))
  // 剧本事务：整集写入 / 按行修补 / 体检；格式与场次由宿主归一，写盘共用版本历史
  disposers.push(ctx.tools.register(createScriptTool() as never))
  disposers.push(ctx.tools.register(createRunSkillScriptTool() as never))
  // 系统命令工具族（shell）由官方插件直注（dsh-pwsh-local/dsh-tool-pwsh 或 bash 对）：
  // 与官方 executor 同 ctx，模型可见性同样由代理绑定清单裁决
  disposers.push(ctx.tools.register(createGenerateImageTool() as never))
  disposers.push(ctx.tools.register(createGetSelectionTool() as never))
  // 写作参数直接读取工具：结构化 JSON 真源（项目覆盖 > 工作空间默认 > 出厂默认）；各校验工具仍自动读取同一数据
  disposers.push(ctx.tools.register(createGetWritingParamsTool() as never))
  disposers.push(ctx.tools.register(createCountWordsTool() as never))
  // 正文体检（格式 / AI 味）：与落盘闸门、程序化判定共用 shared/body-inspect
  disposers.push(ctx.tools.register(createInspectBodyTool() as never))
  // 章节标题查重：章纲/正文分域扫描，global 会话按工作空间小说记录逐书检查。
  disposers.push(ctx.tools.register(createCheckChapterTitlesTool() as never))
  // 角色改名只向模型注册扫描工具；实际替换由宿主确认 IPC 独占，工具矩阵同样只配置 rename_scan。
  disposers.push(registerRenameTools({ tools: { register: ctx.tools.register } }))
  // 工作空间级工具（建书/导入/委派/应用设置/技能管理）：与文件工具同点位注册一次，
  // 可用性只由代理绑定清单决定
  disposers.push(registerGlobalAssistantTools({ tools: { register: ctx.tools.register } }))

  // dsh 文件权限 guard：单调拒绝、分发前置、无人可翻案（fail-closed）；
  // 拒绝留痕到日志文件：代理能力被矩阵收窄时，模型侧只见工具错误文本，排查需主进程日志。
  // 顺带把本次调用的身份登记到调用上下文桥（fs-context）：InkMindFileSystem 提供方靠
  // exec.signal 回读调用方身份（官方 fs 方法签名不带 actor）
  disposers.push(ctx.tools.guard(exec => {
    rememberCallIdentity(exec.signal, getAgentIdentity(exec.agent))
    const reason = permissionDenyReason(exec)
    if (reason) console.warn(`[dsh-tools] 工具调用被 guard 拒绝: tool=${exec.name} reason=${reason}`)
    return reason
  }))

  return () => { for (const dispose of disposers) dispose() }
}

// ---------------------------------------------------------------------------
// read / write：官方 @deepseek-ai/dsh-tool-fs 工具（宿主策略见 agent/inkmind-fs.ts）
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// 写执法出口：结构化违规（fs-access 单一引擎，官方 write/edit 提供方共用）→ 模型可见文本
// ---------------------------------------------------------------------------

/**
 * 权限模式的沙箱轴在**自定义落盘工具**上的执法点（章节事务族 / 出图）。
 *
 * 官方 `write`/`edit` 的沙箱闸门在 `InkMindFileSystem.enforceWrite` 内（官方策略对象由
 * dsh-tool-fs 逐调用传入）。章节事务与出图走自己的落盘车道、不经官方 fs 契约，因此必须
 * 在这里用**同一个判据函数**再执法一次——权限模式是「这台机器上写不写得了」的档位，
 * 不是「某个工具类里管不管」的实现细节：只挡官方 fs 会让「仅可查看」挡住资料文件、
 * 却照样能写正文与封面。
 *
 * 档位取自官方 `ctx.sandboxPolicy.resolve({ session })`（会话日志里 `sandbox/mode` 事件的折叠），
 * 与官方 fs 闸门同一个源；策略服务未装配时 undefined → 判据按「不限制」放行
 * （与官方「无约束后端不声称约束」同口径）。
 */
async function sandboxWriteDenial(
  exec: Readonly<ToolExecution>,
  identity: AgentIdentity,
  absTarget: string,
): Promise<string | undefined> {
  // 官方策略服务缺席（插件未装配/升级失败）时按工作空间权限模式兜底，而不是当作「无限制」
  const policy = currentSandboxPolicy(exec.agent?.session) ?? await fallbackSandboxPolicy()
  const inside = pathIsWithin(identity.cwd, absTarget)
  const verdict = sandboxWriteVerdict(policy, inside)
  return verdict.allowed ? undefined : verdict.reason
}

/** 写执法（章节事务动词与 generate_image 共用出口）：violation → 模型可见错误协议文本 */
async function enforceWritePermission(
  identity: AgentIdentity,
  target: { normalizedRel: string; canonicalRel?: string },
  tool: WriteToolName,
  auditRoot?: string,
): Promise<string | undefined> {
  const violation = await writePermissionViolation(identity, target, tool, auditRoot)
  return violation ? errorText(violation.code, violation.message, violation.details) : undefined
}

/** 章节事务落盘后的记账通知：失败只留痕，不把已落盘的写入改判为失败。 */
function notifyFileCommitted(identity: AgentIdentity, params: AgentFileCommit): void {
  try {
    identity.onFileCommitted?.(params)
  } catch (error) {
    writeLog('warn', 'agent', `[dsh-tools] 章节事务文件变更记账失败（磁盘已落盘）: ${errorMessageOf(error)}`)
  }
}

/** 章节写入基线：无回调即不裁决（直接调用章节事务的测试/嵌入面），有回调则按宿主车道口径 CAS。 */
async function writeBaseline(identity: AgentIdentity, relPath: string): Promise<string | null | undefined> {
  return identity.getWriteBaseline ? await identity.getWriteBaseline(relPath) : undefined
}

// 章节事务动词：整章写入 chapter_write 为主车道；分段车道 chapter_begin / chapter_append /
// chapter_commit 与定向修补 chapter_patch、放弃 chapter_abort 服务长章分块与局部修复。
// 正文（正文/ 目录 .txt）只接受这一条写入车道。整文件写入是全有全无操作：模型单次
// 生成上千字时的字符级坏点会报废整章，且每次重试用退化内容覆盖可用内容。段落级提交
// 把损失压到单段，并让每次失败都返回带行列码位的可执行坐标。
//
// 格式规范由宿主装配（shared/body-format assembleBody）施加，模型不负责缩进与空行。
// 退化输出不回灌上下文：被拒块原文不进对话记录，模型只拿到结构化 findings。
// ---------------------------------------------------------------------------

/** 章节事务分段动词的入参（draft_id 与 blocks 的形状守卫） */
interface ChapterToolParams {
  draft_id?: unknown
  file_path?: unknown
  title?: unknown
  blocks?: unknown
}

function readDraftId(args: ChapterToolParams): string | null {
  return typeof args.draft_id === 'string' && args.draft_id.trim() !== '' ? args.draft_id : null
}

/** 章节草稿的归属 = 发起会话身份（不是目标小说）：
 *  append / commit / abort 必须由同一会话发起；全局助手会话为某本书起草时，
 *  发起方是全局会话、写入域是目标小说——拿写域当归属会让全局会话自己的后续动词全部失配，
 *  拿归属当写域则会把正文落进工作空间根。 */
function chapterOwnerOf(identity: AgentIdentity): ChapterDraftOwner {
  return { novelId: identity.scope.novelId, cwd: identity.cwd, ownerTaskId: identity.scope.taskId }
}

/**
 * 章节事务的落点解析（归属 + 写入域 + 写入域内路径 + 写执法审计目标）：
 *  - 小说域会话（cwd = 某本小说目录）→ 写入域 = 会话自身，行为与本工具族早期一致；
 *  - 全局域会话（cwd = 工作空间根，scope.novelId 是全局助手伪 id）→ 按路径首段命中
 *    小说记录，写入域重键入该书域（草稿索引、版本历史与落盘都在书里），
 *    与 agent-write.ts 的 resolveNovelTarget 同一把尺（`<小说目录>/正文/….txt` 因此可写）。
 *  未命中小说记录（根级路径如 临时/…）时写入域保持会话自身——正文路径判定由
 *  isBodyPath 在各自动词内继续把关，非正文路径照常拒绝。
 *
 *  审计目标始终在写入域坐标系内现算：写执法的文件锁按小说相对路径存键，
 *  拿工作空间相对路径去查小说域的锁表恒不命中（锁形同虚设）。
 */
/** 回执路径按调用者坐标系回显：全局助手会话的 file_path 是工作空间相对
 *  （<小说目录>/正文/…），写入域内路径却是小说相对（正文/…）；照写入域回显会让模型
 *  拿小说相对路径再调本族工具，命中不了小说记录就落到工作空间根的 正文/（书外落盘）。
 *  目标不在调用者 cwd 内时退回写入域相对路径（正常路径不会发生，回执仍可定位）。 */
function sessionPathOf(identity: AgentIdentity, cwd: string, normalizedRel: string): string {
  const absPath = join(cwd, normalizedRel)
  return pathIsWithin(identity.cwd, absPath) ? toNativePosix(relative(identity.cwd, absPath)) : normalizedRel
}

async function resolveChapterTarget(
  identity: AgentIdentity,
  relPath: string,
): Promise<{
  owner: ChapterDraftOwner
  writeDomain: { novelId: string; cwd: string }
  filePath: string
  displayPath: string
  auditTarget: FencedPath
}> {
  const globalSession = identity.scope.novelId === C().globalAssistant.sessionId
  const resolved = await resolveNovelTarget(identity.cwd, relPath, globalSession ? null : identity.scope.novelId)
  const owner = chapterOwnerOf(identity)
  if (!resolved) {
    // 列表页会话：小说产物写到工作空间根就是书外落盘，必须带 `<小说目录>/` 前缀
    if (globalSession && novelProductPathRoot(relPath)) throw new Error(C().uiMessages.novelPathNeedsPrefix)
    const fenced = validatePath(identity.cwd, relPath)
    return {
      owner,
      writeDomain: { novelId: identity.scope.novelId, cwd: identity.cwd },
      filePath: fenced.normalizedRel,
      displayPath: fenced.normalizedRel,
      auditTarget: fenced,
    }
  }
  const fenced = validatePath(resolved.cwd, resolved.relPath)
  return {
    owner,
    writeDomain: { novelId: resolved.novelId, cwd: resolved.cwd },
    filePath: fenced.normalizedRel,
    displayPath: sessionPathOf(identity, resolved.cwd, fenced.normalizedRel),
    auditTarget: fenced,
  }
}

/** chapter_write 的入参形态 */
interface ChapterWriteParams {
  file_path?: unknown
  content?: unknown
}

/**
 * 整章一次写入。写权限执法与其它章节动词同一条链（validatePath + enforceWritePermission），
 * 落盘走 writeWholeChapter 的整篇车道（一次原子写 + 一个版本快照）。
 */
export function createChapterWriteTool() {
  return defineTool({
    name: 'chapter_write',
    description: '整章正文一次写入（只接受 正文/ 目录下的 .txt 路径）。这是新写一章与整篇重写的主车道：file_path 按 章号-标题 命名（如 正文/0004-二十六.txt，章号四位零填充），content 给整章全文，第 1 行只写标题本身（不要写序号），其后每行一个自然段；序号与标题由宿主按文件名装配成「第N章 二十六」（序号形态按写作参数），再补标题后的唯一空行与段首缩进（段落之间不得出现空白行），你不要添加任何格式标记。段落数与篇幅不限，一章几千字一次给完即可。整章逐段过字符完整性闸门：任一段有问题则整篇不落盘（磁盘保持原样），请按返回的问题定位重写。已有未提交章节草稿时先提交或放弃草稿再整篇写入。局部修改（只改几处）请改用 chapter_patch 按行区间修补。返回 JSON 文本 { filePath, blocks, words, range, addedLines, removedLines }。',
    parameters: {
      file_path: { type: 'string', required: true, description: '章节文件路径（工作空间相对，命名 章号-标题，如 正文/0004-二十六.txt；列表页会话用 <小说目录>/正文/0004-二十六.txt）' },
      content: { type: 'string', required: true, description: '整章文本（第 1 行只写标题本身、不带序号，其后逐行自然段，不含缩进与空行）' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(args, exec) {
      const identity = getAgentIdentity(exec.agent)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      const input = { ...args } as ChapterWriteParams
      if (typeof input.file_path !== 'string' || input.file_path.trim() === '') return errorText('EAGENT_MODEL', '缺少 file_path 参数')
      if (typeof input.content !== 'string' || input.content.trim() === '') return errorText('EAGENT_MODEL', '缺少 content 参数（整章文本）')
      try {
        const { writeDomain, filePath, displayPath, auditTarget } = await resolveChapterTarget(identity, input.file_path)
        const sandboxDenied = await sandboxWriteDenial(exec, identity, auditTarget.absPath)
        if (sandboxDenied) return errorText('EAGENT_PERM', sandboxDenied, { path: displayPath, tool: 'chapter_write' })
        const denied = await enforceWritePermission(identity, auditTarget, 'chapter_write', writeDomain.cwd)
        if (denied) return denied
        // 章节字数区间：与分段车道的 chapter_commit 同一条硬约束口径
        const range = await readChapterWordsRange(writeDomain.cwd)
        const baseline = await writeBaseline(identity, displayPath)
        const written = await writeWholeChapter(writeDomain, filePath, input.content, {
          agentId: identity.agentId,
          taskId: identity.scope.taskId,
          range,
          baseline,
        })
        if (!written.ok) return errorText(written.reason === C().uiMessages.chapterDraftBeginRefused ? 'EAGENT_PATH' : 'EAGENT_MODEL', written.reason ?? '整章写入失败')
        if (written.fileChange) {
          notifyFileCommitted(identity, {
            relPath: displayPath,
            filePath: written.filePath ?? filePath,
            cwd: writeDomain.cwd,
            content: written.content ?? '',
            operation: written.operation ?? 'replace',
            fileChange: written.fileChange,
          })
        }
        const notes: string[] = []
        if (written.historyWarning) notes.push(written.historyWarning)
        if (written.range && !written.range.within) {
          notes.push(replacePlaceholder(
            replacePlaceholder(
              replacePlaceholder(C().uiMessages.chapterDraftCommitRangeMiss, '{words}', String(written.words ?? 0)),
              '{min}', String(written.range.min),
            ),
            '{max}', String(written.range.max),
          ))
        }
        return result(JSON.stringify({
          filePath: displayPath,
          blocks: written.blocks,
          words: written.words,
          range: written.range,
          addedLines: written.addedLines,
          removedLines: written.removedLines,
          ...(notes.length ? { notes } : {}),
        }))
      } catch (error) {
        // 路径围栏越界与落盘期异常转成模型可见的协议文本（与其它章节动词同一口径）
        if (error instanceof WorkspaceBoundaryError) {
          return errorText('EAGENT_PATH', `${error.message}。外部文件最多只读、无写权限，请把章节写入当前工作空间内的 正文/ 目录。`)
        }
        return errorText('EAGENT_MODEL', `整章写入失败: ${errorMessageOf(error)}`)
      }
    },
  })
}

export function createChapterBeginTool() {
  return defineTool({
    name: 'chapter_begin',
    description: '开始一章正文的段落级写作事务（只接受 正文/ 目录下的 .txt 路径，file_path 按 章号-标题 命名，如 正文/0004-二十六.txt）。返回 draftId，后续用同族的追加与提交动词完成落盘。提交之前磁盘上的文件保持原样，任何失败都不会破坏已有章节。同一任务重复对同一文件调用会重置自己未提交的草稿；该文件已有其他任务在途草稿时本次调用被拒绝，请等对方提交或放弃，或换一个章节文件。',
    parameters: {
      file_path: { type: 'string', required: true, description: '章节文件路径（工作空间相对，命名 章号-标题，如 正文/0004-二十六.txt；列表页会话用 <小说目录>/正文/0004-二十六.txt）' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(args, exec) {
      const identity = getAgentIdentity(exec.agent)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      try {
        const input = { ...args } as ChapterToolParams
        if (typeof input.file_path !== 'string') return errorText('EAGENT_MODEL', '缺少 file_path 参数')
        const { owner, writeDomain, filePath, displayPath, auditTarget } = await resolveChapterTarget(identity, input.file_path)
        // 写权限与 .inkmind 黑名单、文件锁在提交时逐块复核；此处先判路径与权限面，
        // 避免模型对着无权路径写完一整章才被拒
        const sandboxDenied = await sandboxWriteDenial(exec, identity, auditTarget.absPath)
        if (sandboxDenied) return errorText('EAGENT_PERM', sandboxDenied, { path: displayPath, tool: 'chapter_begin' })
        const denied = await enforceWritePermission(identity, auditTarget, 'chapter_begin', writeDomain.cwd)
        if (denied) return denied
        const begun = beginChapterDraft(owner, writeDomain, filePath)
        // 路径形态/围栏问题给 EAGENT_PATH；异任务在途草稿冲突不是路径问题，给 EAGENT_MODEL
        if (!begun.ok) return errorText(begun.kind === 'conflict' ? 'EAGENT_MODEL' : 'EAGENT_PATH', begun.reason)
        return result(JSON.stringify({ draftId: begun.draftId, filePath: displayPath }))
      } catch (error) {
        // 路径围栏越界与落盘期异常都要转成模型可见的协议文本：裸 throw 会让模型只看到
        // 栈信息而不知道该换哪个路径（与 write 同一口径）
        if (error instanceof WorkspaceBoundaryError) {
          return errorText('EAGENT_PATH', `${error.message}。外部文件最多只读、无写权限，请把章节写入当前工作空间内的 正文/ 目录。`)
        }
        return errorText('EAGENT_MODEL', `开始章节草稿失败: ${errorMessageOf(error)}`)
      }
    },
  })
}

export function createChapterAppendTool() {
  return defineTool({
    name: 'chapter_append',
    description: '向章节草稿提交若干段落（blocks 按段落顺序给出，不要自行添加缩进、空行或格式标记，宿主会装配）。第一个块只写章节标题本身（不要写序号——宿主按章号-标题 的文件名把第 1 行装配成「第N章 标题」）。一次给完整章即可，段数不限。逐块校验：含解码失败字符（替换字符、私用区字符、孤立代理对等）的段落被拒收并返回行列位置，其余段落正常入库——部分受理是常态，请只重写被拒的那些段。只有单个段落超过字数上限才拒收该段。注意：本车道只在整章超出单次输出能力时才需要；能一次写完请优先用 chapter_write。',
    parameters: {
      draft_id: { type: 'string', required: true, description: '建立草稿时返回的 draftId（只能用于本任务自己开始的草稿）' },
      blocks: { type: 'array', required: true, items: { type: 'string' }, description: '段落文本数组（按正文顺序，第一个元素是章节标题本身、不带序号，其后每个元素是一个自然段；不要带缩进与空行）' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(args, exec) {
      const identity = getAgentIdentity(exec.agent)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      const input = { ...args } as ChapterToolParams
      const draftId = readDraftId(input)
      if (!draftId) return errorText('EAGENT_MODEL', '缺少 draft_id 参数')
      if (!Array.isArray(input.blocks)) return errorText('EAGENT_MODEL', 'blocks 必须是段落数组')
      // 归属 = 发起会话身份（全局助手会话的写域是目标小说，归属仍是它自己）
      const outcome = appendChapterBlocks(draftId, input.blocks as string[], chapterOwnerOf(identity))
      if (!outcome.ok) {
        // 归属不符与普通拒收要分开报码：前者是模型拿了别人的草稿 id（该重开自己的草稿），
        // 后者是内容问题（该改写被拒的段）
        return errorText(outcome.reason === C().uiMessages.chapterDraftNotOwned ? 'EAGENT_PERM' : 'EAGENT_MODEL', outcome.reason)
      }
      const snapshot = chapterDraftSnapshot(draftId)
      // 硬停即终止本次提交：达上限说明模型在同一条路上反复产出坏段，继续接受只会让草稿
      // 与磁盘越差越大。仍受理了块的调用照常返回回执（部分成果不该丢），但必须带硬停提示
      if (outcome.hardStopped) {
        return result(JSON.stringify({
          accepted: outcome.acceptedCount,
          rejected: outcome.receipts.filter(r => !r.accepted).length,
          receipts: outcome.receipts,
          totalBlocks: snapshot?.blockCount ?? 0,
          hardStopped: true,
          notes: [replacePlaceholder(C().uiMessages.chapterDraftHardStop, '{count}', String(C().chapterDraft.maxConsecutiveRejections))],
        }))
      }
      return result(JSON.stringify({
        accepted: outcome.acceptedCount,
        rejected: outcome.receipts.filter(r => !r.accepted).length,
        receipts: outcome.receipts,
        totalBlocks: snapshot?.blockCount ?? 0,
        hardStopped: false,
      }))
    },
  })
}

export function createChapterCommitTool() {
  return defineTool({
    name: 'chapter_commit',
    description: '把章节草稿已受理的段落装配成正文并原子写入磁盘，同时记一个版本快照（可在版本历史里回滚）。允许提交残章：已受理的段落会正常落盘，未写成的部分不会出现在文件里。返回实际字数与目标区间的核对结果。',
    parameters: {
      draft_id: { type: 'string', required: true, description: '建立草稿时返回的 draftId' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(args, exec) {
      const identity = getAgentIdentity(exec.agent)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      const draftId = readDraftId(args as ChapterToolParams)
      if (!draftId) return errorText('EAGENT_MODEL', '缺少 draft_id 参数')
      const target = chapterDraftWriteTarget(draftId)
      if (!target) return errorText('EAGENT_MODEL', C().uiMessages.chapterDraftNotFound)
      // 写执法按草稿自身的写入域裁决，不是调用者的 cwd：审计对象必须等于写入对象，
      // 否则浮窗单文件锁、档案名与 .inkmind 黑名单都在错误的根目录下判。
      // 审计目标在提交时刻按写入域重新围栏：canonicalRel 现算（begin 之后目录被换成链接
      // 也能被 .inkmind 黑名单拦下），并复核目标仍在写入域内。
      let fenced: FencedPath
      try {
        fenced = validatePath(target.cwd, target.normalizedRel)
      } catch (error) {
        if (error instanceof WorkspaceBoundaryError) {
          return errorText('EAGENT_PATH', `${error.message}。外部文件最多只读、无写权限，请把章节写入当前工作空间内的 正文/ 目录。`)
        }
        return errorText('EAGENT_MODEL', `提交章节失败: ${errorMessageOf(error)}`)
      }
      const sandboxDenied = await sandboxWriteDenial(exec, identity, fenced.absPath)
      if (sandboxDenied) return errorText('EAGENT_PERM', sandboxDenied, { path: target.normalizedRel, tool: 'chapter_commit' })
      const denied = await enforceWritePermission(identity, fenced, 'chapter_commit', target.cwd)
      if (denied) return denied
      const displayPath = sessionPathOf(identity, target.cwd, target.normalizedRel)
      // 章节字数区间：写作参数设置的硬约束口径（与工作流/提示词同源）
      const range = await readChapterWordsRange(target.cwd)
      let committed: Awaited<ReturnType<typeof commitChapterDraft>>
      try {
        committed = await commitChapterDraft(draftId, {
          agentId: identity.agentId,
          taskId: identity.scope.taskId,
          range,
          // 归属 = 发起会话身份；写入域由草稿自身记录（全局助手会话提交自己为某本书起草的内容仍算自己）
          owner: chapterOwnerOf(identity),
        })
      } catch (error) {
        // 落盘期异常（EACCES / 磁盘满 / 完整性闸门）统一收口成模型可见文本：
        // 裸 throw 会丢掉错误码与中文前缀，破坏与其余章节动词同一的错误协议
        if (error instanceof WorkspaceBoundaryError) {
          return errorText('EAGENT_PATH', `${error.message}。外部文件最多只读、无写权限，请把章节写入当前工作空间内的 正文/ 目录。`)
        }
        return errorText('EAGENT_MODEL', `提交章节失败: ${errorMessageOf(error)}`)
      }
      if (!committed.ok) {
        return errorText(committed.reason === C().uiMessages.chapterDraftNotOwned ? 'EAGENT_PERM' : 'EAGENT_MODEL', committed.reason ?? '提交失败')
      }
      if (committed.fileChange) {
        notifyFileCommitted(identity, {
          relPath: displayPath,
          filePath: committed.filePath ?? target.normalizedRel,
          cwd: target.cwd,
          content: committed.content ?? '',
          operation: committed.operation ?? 'replace',
          fileChange: committed.fileChange,
        })
      }
      const notes: string[] = []
      if (committed.historyWarning) notes.push(committed.historyWarning)
      if (committed.range && !committed.range.within) {
        notes.push(replacePlaceholder(
          replacePlaceholder(
            replacePlaceholder(C().uiMessages.chapterDraftCommitRangeMiss, '{words}', String(committed.words ?? 0)),
            '{min}', String(committed.range.min),
          ),
          '{max}', String(committed.range.max),
        ))
      }
      return result(JSON.stringify({
        filePath: displayPath,
        words: committed.words,
        range: committed.range,
        addedLines: committed.addedLines,
        removedLines: committed.removedLines,
        ...(notes.length ? { notes } : {}),
      }))
    },
  })
}

/** chapter_patch 的入参守卫（形状不合即整次拒收，绝不按部分补丁落盘） */
interface ChapterPatchParams {
  file_path?: unknown
  patches?: unknown
}

/** 逐条读补丁项：行号必须是 1 起的整数、text 必须是非空字符串；任一不合即返回可读中文原因 */
function readPatchRanges(raw: unknown): { ok: true; ranges: ChapterPatchRange[] } | { ok: false; reason: string } {
  if (!Array.isArray(raw)) return { ok: false, reason: 'patches 必须是补丁数组' }
  const ranges: ChapterPatchRange[] = []
  for (const [index, item] of raw.entries()) {
    const entry = item as { start_line?: unknown; end_line?: unknown; text?: unknown }
    const startLine = entry.start_line
    const endLine = entry.end_line
    if (typeof startLine !== 'number' || typeof endLine !== 'number') {
      return { ok: false, reason: `第 ${index + 1} 个补丁缺 start_line / end_line（1 起行号，含端点）` }
    }
    if (typeof entry.text !== 'string') return { ok: false, reason: `第 ${index + 1} 个补丁缺 text` }
    ranges.push({ startLine, endLine, text: entry.text })
  }
  return { ok: true, ranges }
}

export function createChapterPatchTool() {
  return defineTool({
    name: 'chapter_patch',
    description: '按行区间定向修补已落盘正文的若干自然段（只改正文/ 目录下的 .txt，一次原子写并留版本快照，可在版本历史里回滚）。行号从 1 起、含端点，与正文体检返回的缺陷行号同一口径——第 1 行是章节标题、第 2 行是空行、其后每行一个自然段，因此补丁只能落在第 3 行及之后的自然段行上；多个补丁区间必须互不相交。区间数与替换文本长度不限，去味逐句改写可一次给全部命中处。适用场景是定向修复（去味、逐处改句），整章重写请改用 chapter_write。替换文本不要带缩进、空行与标题行，宿主会装配格式并做字符完整性校验；正文有未提交草稿时本工具拒绝执行，请先提交或放弃草稿。返回 JSON 文本 { filePath, patched, words, addedLines, removedLines }。',
    parameters: {
      file_path: { type: 'string', required: true, description: '章节文件路径（工作空间相对，如 正文/0004-二十六.txt；列表页会话用 <小说目录>/正文/0004-二十六.txt）' },
      patches: {
        type: 'array',
        required: true,
        description: '补丁数组，每项形如 { start_line: 5, end_line: 6, text: "替换后的段落文本" }；区间数不限',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            start_line: { type: 'number', description: '起始行号（1 起、含端点，必须是自然段行）' },
            end_line: { type: 'number', description: '结束行号（1 起、含端点，必须是自然段行）' },
            text: { type: 'string', description: '替换后的段落文本（不带缩进与空行）' },
          },
        },
      },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(args, exec) {
      const identity = getAgentIdentity(exec.agent)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      try {
        const input = { ...args } as ChapterPatchParams
        if (typeof input.file_path !== 'string') return errorText('EAGENT_MODEL', '缺少 file_path 参数')
        const parsed = readPatchRanges(input.patches)
        if (!parsed.ok) return errorText('EAGENT_MODEL', parsed.reason)
        const { writeDomain, filePath, displayPath, auditTarget } = await resolveChapterTarget(identity, input.file_path)
        const sandboxDenied = await sandboxWriteDenial(exec, identity, auditTarget.absPath)
        if (sandboxDenied) return errorText('EAGENT_PERM', sandboxDenied, { path: displayPath, tool: 'chapter_patch' })
        const denied = await enforceWritePermission(identity, auditTarget, 'chapter_patch', writeDomain.cwd)
        if (denied) return denied
        const baseline = await writeBaseline(identity, displayPath)
        const patched = await patchChapterBody(writeDomain, filePath, parsed.ranges, {
          agentId: identity.agentId,
          taskId: identity.scope.taskId,
          baseline,
        })
        if (!patched.ok) {
          return errorText(patched.reason === C().uiMessages.chapterDraftBeginRefused ? 'EAGENT_PATH' : 'EAGENT_MODEL', patched.reason ?? '修补失败')
        }
        if (patched.fileChange) {
          notifyFileCommitted(identity, {
            relPath: displayPath,
            filePath: patched.filePath ?? filePath,
            cwd: writeDomain.cwd,
            content: patched.content ?? '',
            operation: patched.operation ?? 'replace',
            fileChange: patched.fileChange,
          })
        }
        return result(JSON.stringify({
          filePath: displayPath,
          patched: patched.patched,
          words: patched.words,
          addedLines: patched.addedLines,
          removedLines: patched.removedLines,
          ...(patched.historyWarning ? { notes: [patched.historyWarning] } : {}),
        }))
      } catch (error) {
        if (error instanceof WorkspaceBoundaryError) {
          return errorText('EAGENT_PATH', `${error.message}。外部文件最多只读、无写权限，请把章节写入当前工作空间内的 正文/ 目录。`)
        }
        return errorText('EAGENT_MODEL', `修补章节失败: ${errorMessageOf(error)}`)
      }
    },
  })
}

export function createChapterAbortTool() {
  return defineTool({
    name: 'chapter_abort',
    description: '放弃本任务当前的章节草稿。磁盘上的文件保持原样（提交前的草稿内容从未落盘）。换策略重来时用它清理现场，再重新开始新的草稿。只能用于本任务自己用 chapter_begin 开始的草稿。',
    parameters: {
      draft_id: { type: 'string', required: true, description: '本任务建立草稿时返回的 draftId' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(args, exec) {
      const identity = getAgentIdentity(exec.agent)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      const draftId = readDraftId(args as ChapterToolParams)
      if (!draftId) return errorText('EAGENT_MODEL', '缺少 draft_id 参数')
      // 提交在途：放弃撤回不了已在写的磁盘变更，单独给原因，不与「不存在/不归属」混为一谈
      if (chapterDraftSnapshot(draftId)?.committing) {
        return errorText('EAGENT_MODEL', C().uiMessages.chapterDraftCommitting)
      }
      // 不存在与归属不符都拒绝且分流（与 commit/patch 同口径）：不存在=参数错（EAGENT_MODEL），
      // 归属不符=权限错（EAGENT_PERM）。两者都不静默回成功——草稿内容只在内存里，回成功文案
      // 会让模型以为已清理而重写，白丢已写段落（abort 掉别人的在途草稿更是不可恢复的数据丢失）
      if (!chapterDraftSnapshot(draftId)) {
        return errorText('EAGENT_MODEL', C().uiMessages.chapterDraftNotFound)
      }
      if (!discardChapterDraft(draftId, chapterOwnerOf(identity))) {
        return errorText('EAGENT_PERM', C().uiMessages.chapterDraftNotOwned)
      }
      return result('章节草稿已放弃，磁盘文件保持原样。')
    },
  })
}

// ---------------------------------------------------------------------------
// 剧本事务：script（action=write / patch / inspect）
// ---------------------------------------------------------------------------

/** 剧本区间（读结构化 JSON 写作参数；缺失/非法回退出厂默认值——硬约束区恒可用）。
 *  传入 cwd 时按「项目覆盖 > 工作空间默认 > 出厂默认」解析；不再从 00-剧本设定.md 读取时长。 */
async function readScriptRanges(cwd?: string) {
  return resolveScriptRanges(cwd)
}

/** 生效剧本写作时限（写稿前取口径专用）：唯一硬约束是单集总时长区间；单场时长仅估算展示不设门槛。
 *  数据真源 = 结构化 JSON 写作参数（项目覆盖 > 工作空间默认 > 出厂默认），与 get_writing_params 同源。 */
async function readScriptLimits(cwd: string): Promise<Record<string, unknown>> {
  const payload = await resolveProjectWritingParams(cwd, 'screenplay')
  const range = payload.effective['screenplay.episodeSeconds'] ?? { min: 0, max: C().writing.rangeMaxValue }
  return {
    episodeSeconds: { min: range.min, max: range.max },
    maxSeconds: range.max,
    source: payload.sources['screenplay.episodeSeconds'] ?? 'factory',
    revision: payload.revision,
    enforced: true,
    sceneSeconds: { enforced: false, note: '单场时长只按正文自动估算展示，用于节奏参考，不参与校验。' },
    note: '唯一硬约束是整集总时长区间（各场自动估算时长之和）；剧本字数、场数与单场时长不设门槛。',
  }
}

function scriptReceipt(written: Awaited<ReturnType<typeof writeWholeScript>>): Record<string, unknown> {
  const stats = written.stats
  const notes: string[] = []
  if (written.historyWarning) notes.push(written.historyWarning)
  const rangeFailures = written.range ? describeScriptRangeFailures(written.range) : []
  if (rangeFailures.length > 0) notes.push(...rangeFailures)
  return {
    filePath: written.filePath,
    scenes: stats?.scenes ?? 0,
    words: stats?.words ?? 0,
    dialogueWords: stats?.dialogueWords ?? 0,
    actionWords: stats?.actionWords ?? 0,
    estimatedSeconds: stats?.estimatedSeconds ?? 0,
    estimatedMinutes: stats?.estimatedMinutes ?? 0,
    sceneDurations: stats?.sceneDurations ?? [],
    characters: stats?.characters ?? [],
    locations: stats?.locations ?? [],
    range: written.range,
    rangeFailures,
    validation: { ok: written.range?.ok ?? true, formatOk: true, rangeOk: written.range?.ok ?? true, rangeFailures },
    addedLines: written.addedLines,
    removedLines: written.removedLines,
    ...(notes.length ? { notes } : {}),
  }
}

/** 统一 `script` 工具各动作共用的文本输出投影（三动作只由外层 defineTool 对外暴露，共用一份 render 避免重复未调用箭头） */
const SCRIPT_TEXT_OUTPUT = {
  schema: { type: 'string' as const },
  render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: String(value) }],
}

function createScriptWriteAction() {
  return defineTool({
    name: 'script',
    description: '剧本写入（只接受 剧本/ 目录下的 .script 路径）。默认逐场增量写作：先用本动作写入〔集〕头与场1（至少一场，file_path 按 集号-标题 命名，如 剧本/0001-夜雨.script），之后每场用 script inspect 取末场 endLine、用 script patch 把末尾空行替换为下一场全文来追加，不一口气写完整集；只有作者明确要求一次性整集交稿或整集结构大改时才用本动作整集写入/重写，content 给整集全文。剧本格式：首行〔集〕第N集 标题；场次头「场N [修饰] 内景/外景 地点 时间」（修饰可写闪回/回忆/梦境/幻觉/幻想/蒙太奇/空镜/插入/连续/同时）；人物：列本场有戏角色，可按需在角色名后括号附短身份（如「沈砚（修表学徒）」，对白仍只写角色名）；动作写「> 内容」，一段一个；对白为「角色（语气/发声提示/画外音）：台词」，只在语气/发声影响表演或理解处写具体可演的语气/发声描写（如大声说、轻声、压低声音、吼叫、冷笑、颤声），不逐句加形容词/副词，不写空泛情绪词；独立表演提示写「（提示）」；旁白/画外音写「旁白：内容」；字幕写「字幕：内容」；音效、音乐、镜头分别写「音效：内容」「音乐：内容」「镜头：内容」；转场写「-> 内容」（也认 切至：）。面向 AI 短剧制作：正文遵循必要性铁律（只写拍摄与角色扮演必须遵守的内容，删掉或替换不影响剧情走向/人物塑造/拍摄执行的内容与形容词/副词/修饰语一律不写，用户制作时可自行添加），不写分镜表、镜头清单或图像/视频生成提示词；每场写清场次信息，美术只写必要且简洁的空间/光线/关键陈设/氛围（同场景不复述），关键站位只写影响剧情处，动作行只写必要可见动作、神态与肢体行为，对白按需带语气/发声提示（只在必要处标，不逐句加形容词/副词），音效/环境音按需（不硬凑），每场有推进与单场落点/悬念；镜头只在关键处写简洁景别/机位/构图提示。宿主会重排场号、校验字符完整性并留版本快照；格式错误整集不落盘，请按返回的行号重写。局部修改请改用 script。台词与全部语言必须通俗易懂、口语自然，并符合剧本设定的时代语境与角色身份（古代剧本用符合古代设定的称谓与措辞，特殊角色说符合身份的话），不堆生僻词与解释腔。返回 JSON 文本 { filePath, scenes, words, dialogueWords, actionWords, estimatedSeconds, estimatedMinutes, sceneDurations, characters, locations, range, addedLines, removedLines }；range 只核对单集总时长（各场估算之和），单场时长仅展示不设门槛。',
    parameters: {
      file_path: { type: 'string', required: true, description: '剧本文件路径（小说相对，命名 NNNN-标题.script，如 剧本/0001-夜雨.script；列表页会话用 <小说目录>/剧本/0001-夜雨.script）' },
      content: { type: 'string', required: true, description: '首场或整集重写文本（含〔集〕头、场次头、人物、动作、对白、旁白、字幕、音效、音乐、镜头、转场；默认先只写场1，其余场次用 patch 追加；不要写 Markdown 代码围栏）' },
    },
    output: SCRIPT_TEXT_OUTPUT,
    async execute(args, exec) {
      const identity = getAgentIdentity(exec.agent)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      const input = { ...args } as { file_path?: unknown; content?: unknown }
      if (typeof input.file_path !== 'string' || input.file_path.trim() === '') return errorText('EAGENT_MODEL', '缺少 file_path 参数')
      if (typeof input.content !== 'string' || input.content.trim() === '') return errorText('EAGENT_MODEL', '缺少 content 参数（整集剧本）')
      try {
        const { writeDomain, filePath, displayPath, auditTarget } = await resolveChapterTarget(identity, input.file_path)
        if (!isScriptPath(filePath)) {
          return errorText('EAGENT_PATH', C().uiMessages.writeRefusesScriptPath, { path: displayPath, tool: 'script' })
        }
        const sandboxDenied = await sandboxWriteDenial(exec, identity, auditTarget.absPath)
        if (sandboxDenied) return errorText('EAGENT_PERM', sandboxDenied, { path: displayPath, tool: 'script' })
        const denied = await enforceWritePermission(identity, auditTarget, 'script', writeDomain.cwd)
        if (denied) return denied
        const ranges = await readScriptRanges(writeDomain.cwd)
        const baseline = await writeBaseline(identity, displayPath)
        const written = await writeWholeScript(writeDomain, filePath, input.content, {
          agentId: identity.agentId,
          taskId: identity.scope.taskId,
          ranges,
          baseline,
        })
        if (!written.ok) return errorText('EAGENT_MODEL', written.reason ?? '剧本写入失败')
        if (written.fileChange) {
          notifyFileCommitted(identity, {
            relPath: displayPath,
            filePath: written.filePath ?? filePath,
            cwd: writeDomain.cwd,
            content: written.content ?? '',
            operation: written.operation ?? 'replace',
            fileChange: written.fileChange,
          })
        }
        return result(JSON.stringify(scriptReceipt(written)))
      } catch (error) {
        if (error instanceof WorkspaceBoundaryError) {
          return errorText('EAGENT_PATH', `${error.message}。外部文件最多只读、无写权限，请把剧本写入当前工作空间内的 剧本/ 目录。`)
        }
        return errorText('EAGENT_MODEL', `剧本写入失败: ${errorMessageOf(error)}`)
      }
    },
  })
}

function createScriptPatchAction() {
  return defineTool({
    name: 'script',
    description: '按行区间定向修补或逐场追加已落盘剧本（只改 剧本/ 下的 .script，一次原子写并留版本快照）。行号从 1 起、含端点，与剧本体检返回的行号同一口径；多个补丁区间必须互不相交。默认逐场续写时，用 script inspect 取当前末场 endLine（文件末尾空行行号），把该行替换为下一场全文即可追加一场。替换文本按剧本行语法给出（人物可带短身份、场次头、> 动作、角色（语气/发声提示）：台词、旁白/字幕/音效/音乐/镜头：内容、-> 转场、〔注〕备注）；正文面向 AI 短剧制作并遵循必要性铁律（只写拍摄与角色扮演必须遵守的内容，删掉或替换不影响剧情走向/拍摄执行的内容与形容词/副词/修饰语一律不写，用户制作时可自行添加），不写分镜表、镜头清单或图像/视频生成提示词；每场写清场次信息与必要的 美术：（简短空间/光线/关键陈设/氛围，同场景不复述），关键站位只写影响剧情处，动作只写必要神态与肢体行为，**对白按需带语气/发声描写**（只在必要处写如大声说、轻声、吼叫、冷笑、颤声；不逐句加形容词/副词），音效/环境音按需，每场有推进与落点/悬念；镜头：只在关键处写简洁提示。台词与全部语言必须通俗易懂、口语自然，并符合剧本设定的时代语境与角色身份；修补后宿主仍会重排场号、过字符完整性闸门。整集重写请用 script。返回 JSON 文本 { filePath, scenes, words, estimatedSeconds, range, addedLines, removedLines }。',
    parameters: {
      file_path: { type: 'string', required: true, description: '剧本文件路径（小说相对，如 剧本/0001-夜雨.script）' },
      patches: {
        type: 'array',
        required: true,
        description: '补丁数组，每项形如 { start_line: 12, end_line: 13, text: "替换后的剧本行" }；区间数不限',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            start_line: { type: 'number', description: '起始行号（1 起、含端点）' },
            end_line: { type: 'number', description: '结束行号（1 起、含端点）' },
            text: { type: 'string', description: '替换后的剧本行/多行文本' },
          },
        },
      },
    },
    output: SCRIPT_TEXT_OUTPUT,
    async execute(args, exec) {
      const identity = getAgentIdentity(exec.agent)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      const input = { ...args } as ChapterPatchParams
      if (typeof input.file_path !== 'string') return errorText('EAGENT_MODEL', '缺少 file_path 参数')
      const parsed = readPatchRanges(input.patches)
      if (!parsed.ok) return errorText('EAGENT_MODEL', parsed.reason)
      try {
        const { writeDomain, filePath, displayPath, auditTarget } = await resolveChapterTarget(identity, input.file_path)
        if (!isScriptPath(filePath)) {
          return errorText('EAGENT_PATH', C().uiMessages.writeRefusesScriptPath, { path: displayPath, tool: 'script' })
        }
        const sandboxDenied = await sandboxWriteDenial(exec, identity, auditTarget.absPath)
        if (sandboxDenied) return errorText('EAGENT_PERM', sandboxDenied, { path: displayPath, tool: 'script' })
        const denied = await enforceWritePermission(identity, auditTarget, 'script', writeDomain.cwd)
        if (denied) return denied
        const ranges = await readScriptRanges(writeDomain.cwd)
        const baseline = await writeBaseline(identity, displayPath)
        const patched = await patchScript(writeDomain, filePath, parsed.ranges, {
          agentId: identity.agentId,
          taskId: identity.scope.taskId,
          ranges,
          baseline,
        })
        if (!patched.ok) return errorText('EAGENT_MODEL', patched.reason ?? '剧本修补失败')
        if (patched.fileChange) {
          notifyFileCommitted(identity, {
            relPath: displayPath,
            filePath: patched.filePath ?? filePath,
            cwd: writeDomain.cwd,
            content: patched.content ?? '',
            operation: 'replace',
            fileChange: patched.fileChange,
          })
        }
        return result(JSON.stringify(scriptReceipt(patched)))
      } catch (error) {
        if (error instanceof WorkspaceBoundaryError) {
          return errorText('EAGENT_PATH', `${error.message}。外部文件最多只读、无写权限，请把剧本写入当前工作空间内的 剧本/ 目录。`)
        }
        return errorText('EAGENT_MODEL', `剧本修补失败: ${errorMessageOf(error)}`)
      }
    },
  })
}

function createScriptInspectAction() {
  return defineTool({
    name: 'script',
    description: '剧本体检（只读）：解析 剧本/ 下的 .script，返回场数、字数、对白/动作字数、预计时长（整集与逐场，逐场含语音/停顿/动作/转场/字幕构成）、角色/地点清单、场次列表与格式问题（带行号）。唯一硬约束是单集总时长区间（各场估算之和）；单场时长只作节奏展示、不校验，字数与场数只统计不设门槛。paths 可用逗号分隔多个文件。写完或改完剧本后必须调用它复核，不要凭估算。返回 JSON 文本 { files: [{ path, ok, formatOk, rangeOk, scenes, words, estimatedSeconds, estimatedMinutes, sceneDurations, characters, locations, range, rangeFailures, validation, issues, sceneList }], range, ok }。',
    parameters: {
      paths: { type: 'string', required: true, description: '剧本文件路径，多个用逗号分隔（如 剧本/0001-夜雨.script）' },
    },
    output: SCRIPT_TEXT_OUTPUT,
    async execute(args, exec) {
      const identity = getAgentIdentity(exec.agent)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      const raw = args as { paths?: unknown }
      if (typeof raw.paths !== 'string' || raw.paths.trim() === '') return errorText('EAGENT_MODEL', '缺少 paths 参数')
      const paths = raw.paths.split(',').map(item => item.trim()).filter(item => item !== '')
      if (paths.length === 0) return errorText('EAGENT_MODEL', 'paths 为空')
      if (paths.length > 20) return errorText('EAGENT_MODEL', '单次最多检查 20 个剧本文件')
      let ranges = await readScriptRanges(identity.cwd)
      let projectSettings = await loadScreenplayProjectSettings(identity.cwd)
      let summaryFromProject = false
      let summaryProjectCwd = identity.cwd
      const globalSession = identity.scope.novelId === C().globalAssistant.sessionId
      const files: Array<Record<string, unknown>> = []
      let allValid = true
      for (const rawPath of paths) {
        const resolvedNovel = await resolveNovelTarget(identity.cwd, rawPath, globalSession ? null : identity.scope.novelId)
        const scriptRel = resolvedNovel?.relPath ?? rawPath
        if (!isScriptPath(scriptRel)) {
          allValid = false
          files.push({ path: rawPath, error: `只接受 ${C().dirNames.screenplayBody}/ 目录下的 .script 路径` })
          continue
        }
        const projectCwd = resolvedNovel?.cwd ?? identity.cwd
        if (projectCwd !== summaryProjectCwd) {
          summaryProjectCwd = projectCwd
          summaryFromProject = false
        }
        const targetRanges = await readScriptRanges(projectCwd)
        const targetProjectSettings = await loadScreenplayProjectSettings(projectCwd)
        if (!summaryFromProject) {
          ranges = targetRanges
          projectSettings = targetProjectSettings
          summaryFromProject = true
        }
        let target: Awaited<ReturnType<typeof resolveReadableTarget>>
        try {
          target = await resolveReadableTarget(identity, rawPath, 'script')
        } catch (error) {
          const message = error instanceof WorkspaceBoundaryError
            ? `${error.message}。外部文件最多只读，请把待检查剧本放在当前工作空间内。`
            : errorMessageOf(error)
          allValid = false
          files.push({ path: rawPath, error: message })
          continue
        }
        if ('error' in target) {
          allValid = false
          files.push({ path: rawPath, error: target.error.message })
          continue
        }
        const read = await readTextWithinLimits(identity, target, rawPath)
        if ('code' in read) {
          allValid = false
          files.push({ path: rawPath, error: read.message })
          continue
        }
        identity.onRead?.({ relPath: target.normalizedRel, content: read.content })
        const doc = parseScript(read.content, { fileName: scriptRel })
        const range = checkScriptRanges(doc.stats, targetRanges)
        const rangeFailures = describeScriptRangeFailures(range)
        const formatIssues = doc.issues.filter(issue => issue.severity === 'error')
        const formatOk = formatIssues.length === 0
        const valid = formatOk && range.ok
        if (!valid) allValid = false
        files.push({
          path: rawPath,
          ok: valid,
          formatOk,
          rangeOk: range.ok,
          scenes: doc.stats.scenes,
          words: doc.stats.words,
          dialogueWords: doc.stats.dialogueWords,
          actionWords: doc.stats.actionWords,
          estimatedSeconds: doc.stats.estimatedSeconds,
          estimatedMinutes: doc.stats.estimatedMinutes,
          sceneDurations: doc.stats.sceneDurations,
          characters: doc.stats.characters,
          locations: doc.stats.locations,
          interiorScenes: doc.stats.interiorScenes,
          exteriorScenes: doc.stats.exteriorScenes,
          range,
          rangeFailures,
          validation: { ok: valid, formatOk, rangeOk: range.ok, rangeFailures },
          issues: doc.issues,
          sceneList: doc.scenes.map(scene => ({
            number: scene.number,
            heading: scene.heading,
            cast: scene.cast,
            words: scene.words,
            estimatedSeconds: scene.estimatedSeconds,
            timing: scene.timing,
            startLine: scene.startLine,
            endLine: scene.endLine,
          })),
        })
      }
      return result(JSON.stringify({
        files,
        range: ranges,
        ok: allValid,
        ...(projectSettings
          ? {
              project: {
                form: projectSettings.form,
                aspect: projectSettings.aspect,
                seasons: projectSettings.seasons,
                episodeCount: projectSettings.episodeCount,
                outlineBatch: projectSettings.outlineBatch ?? 1,
                outlineFileMode: projectSettings.outlineFileMode ?? 'per-episode',
              },
            }
          : {}),
      }))
    },
  })
}

function createScriptLimitsAction() {
  return defineTool({
    name: 'script',
    description: '剧本时长口径（只读）：编写剧本前调用，获取当前项目生效的单集时长区间（唯一硬约束）、单集最长时长与生效来源；同时明确单场时长只自动估算展示、不校验，字数与场数不设门槛。返回 JSON 文本 { episodeSeconds: { min, max }, maxSeconds, source, enforced, sceneSeconds, note }。',
    parameters: {},
    output: SCRIPT_TEXT_OUTPUT,
    async execute(_args, exec) {
      const identity = getAgentIdentity(exec.agent)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      try {
        return result(JSON.stringify(await readScriptLimits(identity.cwd)))
      } catch (error) {
        return errorText('EAGENT_MODEL', `读取剧本时长口径失败: ${errorMessageOf(error)}`)
      }
    },
  })
}

/**
 * 统一剧本工具（script）：把整集写入 / 按行修补 / 只读体检 / 时长口径收敛为一个工具的四个 action。
 * 模型只需记住一个工具名，action 决定行为；执行复用既有事务实现（写执法链、格式闸门、版本快照与体检口径不变）。
 */
export function createScriptTool() {
  const actions = {
    write: createScriptWriteAction(),
    patch: createScriptPatchAction(),
    inspect: createScriptInspectAction(),
    limits: createScriptLimitsAction(),
  } as const
  return defineTool({
    name: 'script',
    description: '剧本事务工具（只接受 剧本/ 目录下的 .script 路径），用 action 选择动作：limits = 写稿前取当前项目生效的单集时长区间/最长时长（唯一硬约束；单场时长仅估算展示、不校验）；write = 首场写入或整集重写（file_path + content），默认逐场增量写作时先写入〔集〕头与场1；patch = 按行区间定向修补或把末尾空行替换为下一场全文以追加一场（file_path + patches，行号从 1 起含端点，多个区间互不相交）；inspect = 只读体检（paths，可逗号分隔多个文件，返回场数/字数/整集与逐场预计时长/角色地点/场次与带行号的格式问题，并核对单集总时长区间）。默认不一口气写完整集：先 limits 取时长口径，每追加一场后 inspect 复核整集当前估算与节奏，再写下一场；单场时长只展示不设门槛，字数与场数只统计。格式：首行〔集〕第N集 标题；场次头「场N [修饰] 内景/外景 地点 时间」；人物：列本场有戏角色（可按需附短身份，如「沈砚（修表学徒）」，对白仍只写角色名）；动作写「> 内容」；对白「角色（语气/发声提示/画外音）：台词」，只在语气/发声影响表演或理解处写具体可演的语气/发声描写（大声说、轻声、压低声音、吼叫、冷笑、颤声等），不逐句加形容词/副词，不写空泛情绪词；独立提示「（提示）」；旁白/字幕/音效/音乐/镜头分别写「旁白：」「字幕：」「音效：」「音乐：」「镜头：」；转场写「-> 内容」（也认 切至：）。面向 AI 短剧制作：正文遵循必要性铁律（只写拍摄与角色扮演必须遵守的内容，删掉或替换不影响剧情走向/人物塑造/拍摄执行的内容与形容词/副词/修饰语一律不写，用户制作时可自行添加），不写分镜表、镜头清单或图像/视频生成提示词；每场写清场次信息与必要的 美术：（简洁空间/光线/关键陈设/氛围，同场景不复述），关键站位只写影响剧情处，动作只写必要可见动作、神态与肢体行为，对白按需带语气/发声提示（只在必要处标，不逐句加形容词/副词），音效/环境音按需，每场有推进与单场落点/悬念；镜头只在关键处写简洁提示。宿主会重排场号、过字符完整性闸门并留版本快照。台词与全部语言必须通俗易懂、口语自然，并符合剧本设定的时代语境与角色身份（古代剧本用符合古代设定的称谓与措辞，特殊角色说符合身份的话），不堆生僻词与解释腔。返回 JSON 文本。',
    parameters: {
      action: { type: 'string', required: true, description: '动作：limits（取单集时长口径）/ write（首场写入或整集重写）/ patch（按行修补或逐场追加）/ inspect（只读体检）' },
      file_path: { type: 'string', description: 'write/patch：剧本文件路径（小说相对，命名 NNNN-标题.script，如 剧本/0001-夜雨.script；列表页会话用 <小说目录>/剧本/0001-夜雨.script）' },
      content: { type: 'string', description: 'write：首场或整集重写文本（含〔集〕头、场次头、人物、动作、对白、旁白、字幕、音效、音乐、镜头、转场；默认先只写场1，其余场次用 patch 追加；不要写 Markdown 代码围栏）' },
      patches: {
        type: 'array',
        description: 'patch：补丁数组，每项形如 { start_line: 12, end_line: 13, text: "替换后的剧本行" }；区间数不限',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            start_line: { type: 'number', description: '起始行号（1 起、含端点）' },
            end_line: { type: 'number', description: '结束行号（1 起、含端点）' },
            text: { type: 'string', description: '替换后的剧本行/多行文本' },
          },
        },
      },
      paths: { type: 'string', description: 'inspect：剧本文件路径，多个用逗号分隔（如 剧本/0001-夜雨.script）' },
    },
    output: SCRIPT_TEXT_OUTPUT,
    async execute(args, exec) {
      const action = (args as { action?: unknown }).action
      if (action === 'write') return await actions.write.execute(args as never, exec) as string
      if (action === 'patch') return await actions.patch.execute(args as never, exec) as string
      if (action === 'inspect') return await actions.inspect.execute(args as never, exec) as string
      if (action === 'limits') return await actions.limits.execute(args as never, exec) as string
      return errorText('EAGENT_MODEL', 'action 必须是 limits / write / patch / inspect')
    },
  })
}

/** 章节字数区间（读写作参数设置；落盘缺失/非法回退出厂默认值——硬约束区恒可用）。
 *  用户在「设置 → 模型工具 → 写作参数」调整区间后下一次提交即刻生效 */
async function readChapterWordsRange(cwd?: string): Promise<{ min: number; max: number }> {
  return resolveChapterWordRange(cwd)
}

// ---------------------------------------------------------------------------
// run_skill_script：执行已安装技能包内自带的 Node 脚本
// ---------------------------------------------------------------------------

export function createRunSkillScriptTool() {
  return defineTool({
    name: 'run_skill_script',
    description: '执行已安装技能包内自带的 Node 脚本（如正文格式自检、字数统计；只执行 skill.json 清单中声明的脚本）。由应用内置运行时执行，客户端无需安装 Node。脚本只能位于技能目录内，扩展名限 .mjs/.js/.cjs；工作目录为当前会话文件域根（小说窗口为小说目录，列表窗为工作空间根）。返回 JSON 文本 { exitCode, stdout, stderr }。',
    parameters: {
      skillId: { type: 'string', required: true, description: '技能 ID（已安装技能目录名）' },
      script: { type: 'string', required: true, description: '脚本在技能目录内的相对路径，如 scripts/ledger-check.mjs' },
      args: { type: 'array', items: { type: 'string' }, description: '传给脚本的命令行参数（工作空间相对路径等）' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      const identity = getAgentIdentity(exec.agent)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      try {
        const raw = args as { skillId?: unknown; script?: unknown; args?: unknown }
        // 必填参数 typeof 守卫：模型漏传/传非字符串时报中文协议错误，
        // 而非让下方 toLowerCase/resolveSkillDir 抛 TypeError 泛化成「技能脚本执行失败」
        if (typeof raw.skillId !== 'string' || !raw.skillId.trim()) return errorText('EAGENT_MODEL', '缺少 skillId 参数')
        if (typeof raw.script !== 'string' || !raw.script.trim()) return errorText('EAGENT_MODEL', '缺少 script 参数')
        const input = { skillId: raw.skillId, script: raw.script, args: raw.args }
        const skillDir = await resolveSkillDir(identity.agentDir, input.skillId)
        if (!skillDir) return errorText('EAGENT_PATH', `技能不存在或未安装: ${input.skillId}`)
        // 绑定门控（与 skill 工具可见性同源单一真源）：未绑定技能对该代理彻底不可用——
        // 目录不出现、skill 工具被 restrict 隐藏，脚本执行同样拒绝，杜绝「不可见却可执行」
        const bound = await resolveSkillsForAgent(identity.agentDir, identity.agentId, { deniedTools: skillGateDeniedTools(identity), allowedTools: identity.allowedTools, projectKind: identity.projectKind ?? null })
        if (!bound.some(skill => skill.id === input.skillId)) {
          return errorText('EAGENT_PERM', `代理 ${identity.agentId} 未绑定技能，无权执行其脚本: ${input.skillId}`)
        }
        // 扩展名白名单单一来源 limits.skillScriptExtensions（使用点读取 C()，避免模块顶层派生）
        if (!C().limits.skillScriptExtensions.some(ext => input.script.toLowerCase().endsWith(ext))) {
          return errorText('EAGENT_PATH', `仅支持执行 .mjs/.js/.cjs 脚本: ${input.script}`)
        }
        // 脚本路径必须落在技能目录内（realpath 包含性：防符号链接逃逸与 ../ 越界）
        const scriptPath = resolve(skillDir, input.script)
        const realSkillDir = realpathSync(skillDir)
        let realScript = scriptPath
        try { realScript = realpathSync(scriptPath) } catch { /* ENOENT 由下方 existsSync 报中文错误 */ }
        if (!existsSync(realScript) || !pathIsWithin(realSkillDir, realScript)) {
          return errorText('EAGENT_PATH', `脚本不存在或越出技能目录: ${input.script}`)
        }
        const scriptArgs = Array.isArray(input.args) ? input.args.filter(item => typeof item === 'string') : []
        const tunables = C().skillScript
        console.log(`[dsh-tools] run_skill_script skillId=${input.skillId} script=${input.script} args=${JSON.stringify(scriptArgs)}`)
        const outcome = await runSkillScript({
          scriptPath: realScript,
          args: scriptArgs,
          cwd: identity.cwd,
          timeoutMs: tunables.timeoutMs,
          maxOutputBytes: tunables.maxOutputBytes,
          // 权限域第三道执法：声明型路径参数按会话文件域围栏裁决（cwd 之外一律拒绝），
          // 并按清单声明区分读写：写模式参数与只读参数都拒绝 .inkmind 配置目录（脚本不能成为
          // 配置旁路），写模式另拒绝正文路径（正文只走章节事务，脚本直写会绕过装配器）。
          // 文件锁与版本快照无法在这里静态裁决——脚本内部 I/O 不受宿主写车道保护，
          // 边界已在 defaults/AGENTS.md 明示。
          authorizePathArg: (relativePath, mode) => authorizeSkillScriptPath(identity.cwd, relativePath, mode),
        })
        console.log(`[dsh-tools] run_skill_script 完成 skillId=${input.skillId} exitCode=${outcome.exitCode}`)
        return result(JSON.stringify(outcome))
      } catch (error) {
        // 路径参数被权限域第三道执法拒绝：与 write/read 工具同族错误码，details 带路径与代理，
        // 让模型据此自纠而不是把它当成脚本内部故障反复重试
        if (error instanceof SkillScriptBoundaryError) {
          return errorText('EAGENT_PERM', `技能脚本参数被拒绝: ${error.message}`, { agentId: identity.agentId, tool: 'run_skill_script' })
        }
        return errorText('EAGENT_MODEL', `技能脚本执行失败: ${errorMessageOf(error)}`)
      }
    },
  })
}

// ---------------------------------------------------------------------------
// generate_image：文生图、图生图与图片编辑（mode=image-edit）落盘工作空间
// ---------------------------------------------------------------------------

interface ImageToolArgs {
  prompt: string
  novel_id?: string
  mode?: string
  title?: string
  author?: string
  cover_text?: boolean
  model?: string
  size?: string
  n?: number
  seed?: number
  reference_images?: string[]
  mask_image?: string
  quality?: string
  style?: string
  background?: string
  output_format?: string
  output_compression?: number
  moderation?: string
  input_fidelity?: string
  user?: string
  output_dir?: string
}

const IMAGE_TOOL_MODE_VALUES = ['auto', 'text-to-image', 'image-to-image', 'image-edit']

/** 图像工具执行链（generate_image 统一入口；编辑模式由 mode=image-edit / mask_image 推导）：参数守卫 + 路径围栏 + 沙箱闸门 + 服务调用 + 事件推送 */
async function executeImageTool(rawInput: unknown, exec: CouldBeToolExec): Promise<string> {
  const toolName = 'generate_image'
  const identity = getAgentIdentity(exec.agent)
  if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
  try {
    const input = rawInput as ImageToolArgs
    // 与服务侧 resolveImageOperation 同一口径：显式 image-edit 或携带蒙版图都按编辑模式处理（cover_text 缺省 false）
    const isEdit = input.mode === 'image-edit' || (typeof input.mask_image === 'string' && input.mask_image.trim() !== '')
    if (typeof input.prompt !== 'string' || !input.prompt.trim()) return errorText('EAGENT_MODEL', '缺少 prompt 参数')
    if (input.prompt.length > C().misc.promptMaxLength) return errorText('EAGENT_MODEL', '图片提示词超长')
    // 目标小说：小说工作台会话恒为当前小说（显式 novel_id 只允许同书）；列表页会话必须显式指定。
    const globalSession = identity.scope.novelId === C().globalAssistant.sessionId
    const requestedNovelId = typeof input.novel_id === 'string' ? input.novel_id.trim() : ''
    if (!globalSession && requestedNovelId && requestedNovelId !== identity.scope.novelId) {
      return errorText('EAGENT_PERM', '小说工作台会话只能为当前作品生成图片')
    }
    if (globalSession && !requestedNovelId) {
      return errorText('EAGENT_MODEL', '列表页会话必须用 novel_id 指定目标作品（先用 list_novels 查 ID）')
    }
    const targetNovelId = globalSession ? requestedNovelId : identity.scope.novelId
    if (input.mode !== undefined && (typeof input.mode !== 'string' || !IMAGE_TOOL_MODE_VALUES.includes(input.mode))) {
      throw new Error(`图片模式参数无效（可选：${IMAGE_TOOL_MODE_VALUES.join('、')}）`)
    }
    validateImageRequestOptions({
      quality: input.quality,
      style: input.style,
      background: input.background,
      outputFormat: input.output_format,
      outputCompression: input.output_compression,
      moderation: input.moderation,
      inputFidelity: input.input_fidelity,
      user: input.user,
      coverText: input.cover_text,
    })
    // 参考图/蒙版图/输出目录一律经 validatePath 的 realpath 边界校验：生产环境 cwd 恒存在，
    // 合法的非存在叶子路径由 nearestExistingRealPath 上溯最近存在祖先解析成功。
    // 不得对 WorkspaceBoundaryError/IO 错误回退纯词法 normalize——那会让工作区内指向
    // 外部的符号链接绕过 realpath 围栏，使 reference_images 读到、output_dir 写到工作空间外；
    // 围栏拒绝由末尾统一 catch 转成 EAGENT_PATH（本函数不另设分支）。
    const resolveImagePath = (path: string): { normalizedRel: string; canonicalRel: string; absPath: string } => {
      const target = validatePath(identity.cwd, path)
      return { normalizedRel: target.normalizedRel, canonicalRel: target.canonicalRel, absPath: target.absPath }
    }
    let referencePaths: string[] | undefined
    if (input.reference_images !== undefined) {
      if (!Array.isArray(input.reference_images)) throw new Error('参考图路径参数无效')
      referencePaths = []
      for (const path of input.reference_images) {
        if (typeof path !== 'string') throw new Error('参考图路径参数无效')
        const target = resolveImagePath(path)
        if (isConfigPath(target.canonicalRel)) {
          return errorText('EAGENT_PERM', `${INKMIND_DIR} 配置目录不可读取: ${target.normalizedRel}`)
        }
        referencePaths.push(target.normalizedRel)
      }
    }
    let maskPath: string | undefined
    if (input.mask_image !== undefined) {
      if (typeof input.mask_image !== 'string' || !input.mask_image.trim()) throw new Error('蒙版图路径参数无效')
      const target = resolveImagePath(input.mask_image)
      if (isConfigPath(target.canonicalRel)) {
        return errorText('EAGENT_PERM', `${INKMIND_DIR} 配置目录不可读取: ${target.normalizedRel}`)
      }
      maskPath = target.normalizedRel
    }
    if (isEdit && (!referencePaths || referencePaths.length === 0)) {
      return errorText('EAGENT_MODEL', '图片编辑必须提供 reference_images 底图')
    }
    const requestedOutputDir = input.output_dir ?? C().imageGeneration.outputDir
    if (typeof requestedOutputDir !== 'string' || !requestedOutputDir.trim()) return errorText('EAGENT_MODEL', '输出目录参数无效')
    const outputTarget = resolveImagePath(requestedOutputDir)
    if (isConfigPath(outputTarget.canonicalRel)) {
      return errorText('EAGENT_PERM', `${INKMIND_DIR} 配置目录不可写入: ${outputTarget.normalizedRel}`)
    }
    const outputDir = outputTarget.normalizedRel
    // 出图也是「往磁盘写产物」：权限模式的沙箱轴对它与正文同一条尺，
    // 否则「仅可查看」下仍能生成图片文件
    const sandboxDenied = await sandboxWriteDenial(exec, identity, outputTarget.absPath)
    if (sandboxDenied) return errorText('EAGENT_PERM', sandboxDenied, { path: outputDir, tool: toolName })
    console.log(`[dsh-tools] ${toolName} novelId=${targetNovelId} model=${input.model ?? '(默认)'} mode=${input.mode ?? (isEdit ? 'image-edit' : 'auto')} size=${input.size ?? '(默认)'} n=${input.n ?? 1}`)
    const imageConfigured = input.model !== undefined
      ? await hasImageModelConfigured(identity.agentDir, input.model)
      : await hasImageModelConfigured(identity.agentDir)
    if (!imageConfigured) {
      return errorText('EAGENT_CONFIG', C().imageGeneration.notConfiguredMessage)
    }
    // 封面文字约束：generate_image 缺省按封面口径（自动补齐书名/作者名）；
    // cover_text=false 时按普通出图（角色/场景/道具等）处理，不强制作者名也不追加书名文字。
    // 图片编辑（mode=image-edit 或携带 mask_image）缺省按普通图片编辑（不追加书名文字），只有显式 cover_text=true 时才走封面口径。
    const coverText = isEdit
      ? input.cover_text === true
      : input.cover_text !== false
    let title = typeof input.title === 'string' && input.title.trim() ? input.title : undefined
    let author = typeof input.author === 'string' && input.author.trim() ? input.author : undefined
    if (coverText) {
      // 书名/作者名经单一解析点（记录展示名 + 两级作者名回退）：模型显式提供 title/author 时优先生效；
      // 作者名解析失败按空处理，由 generateImages 的门禁统一拒绝（authorRequiredMessage）
      const meta = await getEffectiveNovelMeta(targetNovelId).catch((error: unknown) => {
        console.warn(`[dsh-tools] ${toolName} 书名/作者名解析失败，按未提供处理:`, error)
        return null
      })
      title = title ?? meta?.title
      author = author ?? meta?.author ?? ''
    }
    const outcome = await generateImages({
      novelId: targetNovelId,
      prompt: input.prompt,
      ...(typeof input.mode === 'string' ? { mode: input.mode as never } : isEdit ? { mode: 'image-edit' as const } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(author !== undefined ? { author } : {}),
      ...(isEdit || input.cover_text !== undefined ? { coverText } : {}),
      modelId: input.model,
      size: input.size,
      n: input.n,
      seed: input.seed,
      referencePaths,
      ...(maskPath !== undefined ? { maskPath } : {}),
      ...(typeof input.quality === 'string' ? { quality: input.quality as never } : {}),
      ...(typeof input.style === 'string' ? { style: input.style as never } : {}),
      ...(typeof input.background === 'string' ? { background: input.background as never } : {}),
      ...(typeof input.output_format === 'string' ? { outputFormat: input.output_format as never } : {}),
      ...(typeof input.output_compression === 'number' ? { outputCompression: input.output_compression } : {}),
      ...(typeof input.moderation === 'string' ? { moderation: input.moderation as never } : {}),
      ...(typeof input.input_fidelity === 'string' ? { inputFidelity: input.input_fidelity as never } : {}),
      ...(typeof input.user === 'string' && input.user.trim() ? { user: input.user } : {}),
      outputDir,
      signal: exec.signal,
    })
    emitGeneratedImages(targetNovelId, outcome.files, outcome.model, 'tool')
    return result(JSON.stringify({ files: outcome.files, model: outcome.model, warnings: outcome.warnings }))
  } catch (error) {
    if (error instanceof WorkspaceBoundaryError) {
      return errorText('EAGENT_PATH', `${error.message}。参考图与输出目录必须在当前工作空间内。`)
    }
    const rawMessage = errorMessageOf(error)
    return errorText('EAGENT_MODEL', rawMessage.startsWith('图片生成失败') ? rawMessage : `图片生成失败: ${rawMessage}`)
  }
}

type CouldBeToolExec = Readonly<ToolExecution>

export function createGenerateImageTool() {
  return defineTool({
    name: 'generate_image',
    description: '按提示词生成或编辑图片并落盘到当前作品工作空间（统一的图像工具）。不传 reference_images 为文生图（/images/generations）；传 reference_images 为图生图/编辑（/images/edits），此时可传 mask_image 做局部重绘（透明区域为修改区域，PNG 且与底图同尺寸），编辑模式用 mode=image-edit（cover_text 缺省 false，不自动追加书名作者；需要给封面追加文字时传 cover_text=true）。prompt 必填；列表页会话（全局助手）必须用 novel_id 指定目标作品；封面图 title/author 提供时在画面中追加对应文字渲染约束；非封面图片（角色三视图、场景、道具等）请传 cover_text=false。可选 OpenAI 官方参数：mode（auto/text-to-image/image-to-image/image-edit）、quality、style、background、output_format、output_compression、moderation、input_fidelity；model 缺省用默认图像模型；size/n/seed/output_dir 缺省用配置默认值。返回 JSON 文本 { files, model, warnings }，files 为落盘文件清单（path 为工作空间相对路径）。',
    parameters: {
      prompt: { type: 'string', required: true, description: '图片描述提示词（最终提示词全文）' },
      novel_id: { type: 'string', description: '目标作品 ID（列表页会话必填；作品工作台会话可省，缺省用当前作品）' },
      mode: { type: 'string', description: '工作模式：auto（缺省，按输入推导）、text-to-image（文生图）、image-to-image（图生图/参考图）、image-edit（图片编辑，配合 reference_images；可带 mask_image）' },
      title: { type: 'string', description: '书名；提供则画面必须渲染书名文字（仅 cover_text 为真时生效）' },
      author: { type: 'string', description: '作者名；提供则画面必须渲染作者名文字（仅 cover_text 为真时生效）' },
      cover_text: { type: 'boolean', description: '是否按封面口径追加书名/作者名渲染约束；缺省 true。角色三视图、场景、道具等非封面图片请传 false' },
      model: { type: 'string', description: '图像模型引用 providerId:modelId，缺省用默认图像模型' },
      size: { type: 'string', description: '图片尺寸（宽x高或 auto，须在配置白名单内），缺省用默认尺寸' },
      n: { type: 'number', description: '生成候选张数（1..配置上限），缺省生成 1 张' },
      seed: { type: 'number', description: '随机种子（同种子可复现画面），缺省随机' },
      reference_images: { type: 'array', items: { type: 'string' }, description: '参考图/底图的工作空间相对路径清单（图生图或图片编辑；仅支持 png/jpg/webp/gif/bmp/ico/svg）' },
      mask_image: { type: 'string', description: '蒙版图的工作空间相对路径（image-edit 可选）：PNG，透明区域为要修改的区域，须与底图同尺寸' },
      quality: { type: 'string', description: 'OpenAI 图片质量：auto、low、medium、high、xhigh、max、standard、hd（模型支持为准）' },
      style: { type: 'string', description: 'OpenAI 图片风格（文生图，dall-e-3 等支持）：vivid、natural' },
      background: { type: 'string', description: 'OpenAI 背景：auto、transparent、opaque（transparent 需 png/webp）' },
      output_format: { type: 'string', description: 'OpenAI 输出格式：png、jpeg、webp' },
      output_compression: { type: 'number', description: 'OpenAI 输出压缩率 0-100（仅 jpeg/webp）' },
      moderation: { type: 'string', description: 'OpenAI 内容审核级别（文生图）：auto、low' },
      input_fidelity: { type: 'string', description: 'OpenAI 输入保真度（图生图/编辑）：high、low' },
      user: { type: 'string', description: 'OpenAI 用户标识（可选）' },
      output_dir: { type: 'string', description: '落盘目录（工作空间相对路径），缺省用默认封面设计目录' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    execute: (args, exec) => executeImageTool(args, exec),
  })
}

// ---------------------------------------------------------------------------
// get_writing_params：写作参数直接读取（结构化 JSON 真源；模型不读设定文档/配置文件）
// ---------------------------------------------------------------------------

/**
 * 写作参数读取工具：按当前会话身份直接取主进程解析结果（项目覆盖 > 工作空间默认 > 出厂默认），
 * 不经过文件域围栏（.inkmind 对模型文件工具不可读），不接受路径参数，无法越权读取其它项目。
 * 只读、无副作用；返回 JSON（数值区间 + 单位 + 来源），不返回需要模型解析的区间文本。
 */
export function createGetWritingParamsTool() {
  return defineTool({
    name: 'get_writing_params',
    description: '获取当前项目生效的写作参数（结构化数值、单位与来源），数据来自应用管理的固定 JSON 配置（项目覆盖 > 工作空间默认 > 出厂默认）。触发条件：撰写、改写或核对章节正文/剧本之前，作者询问当前字数/时长要求时，或作者刚修改过写作参数后，必须调用本工具取最新值；不要读取 00-剧本设定.md、AGENTS.md 或配置文件自行推断区间，也不要凭记忆使用旧值。返回 JSON 文本 { schemaVersion, scope, projectId?, kind, revision, params: { [key]: { min, max, unit, source } }, warnings }；小说字段为 novel.chapterWords（单位 word=字），剧本字段为 screenplay.episodeSeconds（单位 second=秒），source 为 project/global/factory。本工具只读，不修改参数（修改由作者在写作参数面板完成）；宿主校验工具（count_words、章节写入/提交回执、script action=inspect/limits）会自动按同一份 JSON 核对，写完仍需调用它们取真实统计。',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(_args, exec) {
      const identity = getAgentIdentity(exec.agent)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      try {
        const isGlobalSession = identity.scope.novelId === C().globalAssistant.sessionId
        if (isGlobalSession) {
          return result(JSON.stringify(await buildGlobalWritingParamsToolResult()))
        }
        const payload = await buildProjectWritingParamsToolResult(
          identity.cwd,
          identity.projectKind,
          identity.scope.novelId,
        )
        return result(JSON.stringify(payload))
      } catch (error) {
        return errorText('EAGENT_MODEL', `读取写作参数失败: ${errorMessageOf(error)}`)
      }
    },
  })
}

// ---------------------------------------------------------------------------
// count_words：字数统计（平台口径，与编辑器状态栏 / 目录树同一个实现）
// ---------------------------------------------------------------------------

/**
 * 按体积上限读文本，供 count_words / inspect_body 共用。
 *
 * 体积闸门前移到读取之前（调用方已 stat 时经 options.size 复用，避免第二次 IO 与竞态窗口）：
 * 工作空间里放大文件（导入原件 / 日志 / 备份）会让主进程与上下文双爆。
 * grant 目标走 readGrant 的读取通道（外部分段读取已在 grant 侧有界），不重复 stat。
 * 失败一律结构化返回（code + 中文 message），调用方决定是整次拒绝还是逐条目回填。
 */
async function readTextWithinLimits(
  identity: AgentIdentity,
  entry: ReadableTarget,
  displayPath: string,
  options: { maxBytes?: number; size?: number } = {},
): Promise<{ content: string } | ReadableTargetFailure> {
  const limit = options.maxBytes ?? C().limits.readMaxBytes
  try {
    if (entry.grantTarget !== null) {
      // grant 是外部授权读取：授权链只校验身份，不替本工具裁决业务体积上限
      const size = (await stat(entry.absPath)).size
      if (size > limit) {
        return { code: 'EAGENT_PATH', message: `${displayPath} 体积 ${size} 字节超过上限 ${limit} 字节，未读取` }
      }
      const content = await identity.readGrant!.readFileContent(entry.grantTarget)
      const bytes = Buffer.byteLength(content, 'utf8')
      if (bytes > limit) {
        return { code: 'EAGENT_PATH', message: `${displayPath} 体积 ${bytes} 字节超过上限 ${limit} 字节，未读取` }
      }
      return { content }
    }
    const size = options.size ?? (await stat(entry.absPath)).size
    if (size > limit) {
      return { code: 'EAGENT_PATH', message: `${displayPath} 体积 ${size} 字节超过上限 ${limit} 字节，未读取` }
    }
    return { content: await readFile(entry.absPath, 'utf-8') }
  } catch (error) {
    // 围栏已 realpath 过：ENOENT（读前被删）与其它 IO 失败都是「这一条读不到」，
    // 单条 return 按 OS 原因给出可读消息（不拆两处 ENOENT 口径），
    // 不让裸异常穿透到模型或中断整次统计
    const code = (error as NodeJS.ErrnoException).code
    return {
      code: 'EAGENT_PATH',
      message: code === 'ENOENT'
        ? `文件不存在: ${displayPath}`
        : `读取文件失败: ${displayPath}（${errorMessageOf(error)}）`,
    }
  }
}

// 读目标解析（read / count_words / inspect_body）与写执法出口统一由 agent/fs-access.ts 提供；
// 本文件只消费结构化违规并序列化为模型可见错误协议文本。

/** 读目标解析失败 → 模型可见错误文本（整次拒绝时的统一出口） */
function denyReadTarget(error: ReadableTargetFailure): string {
  return errorText(error.code, error.message, error.details)
}

/**
 * 字数统计（count_words）
 *
 * 解决的问题：模型此前要拿字数只有两条路——跑技能包内的统计脚本，或凭已落盘内容自己估。
 * 前者要求脚本在技能包里、绑定与路径参数声明都对齐，后者必然漂移；作者在平台后台看到的
 * 数字与模型说的数字对不上时，无从判断该改哪边。
 *
 * 口径单一真源 = shared/word-count 的 countWords，**全文含章节标题行**（与编辑器状态栏、
 * 目录树字数、底栏正文总字数、章节提交回执、工作流 word-count 判定同一个函数、同一个输入）。
 * 模型报出的数与作者在起点 / 番茄 / 七猫后台看到的数因此同源可比。
 *
 * 区间核对（min / max → within）由本工具独占：inspect_body 曾带一个 words 模式做同一件事，
 * 两者喂不同文本导致数字差一个标题行，已删除该模式（正文体检只保留 format 与 flavor）。
 *
 * 触发条件写进 description（与技能同一套做法）：用户问「这章多少字」「多少字了」「字数够
 * 不够 / 超了没」「全书多少字」，或模型自己在提交正文前后要核对字数区间时。
 *
 * 读范围与 read 工具同一执法：会话文件域围栏（validatePath）+ 本轮用户选择的外部授权
 * （identity.readGrant）。目录目标只展开一层内的文本文件（不给模型一条能扫全树的通道：
 * 逐目录调用即可，与 read 工具的目录导航同款）。
 */
export function createCountWordsTool() {
  return defineTool({
    name: 'count_words',
    description: '统计工作空间内文件或目录的字数，与编辑器状态栏显示的数字完全一致（口径：汉字与标点逐字各计 1 字，连续英文单词与连续数字串各整体计 1 字，空白不计，章节标题行计入——与起点/番茄/七猫等平台后台同口径）。path 传目录时统计其直属文本文件；直属文件数超过限额时按自然序取前若干统计，响应会带 truncated: true 与 omitted（未统计条数），此时不要直接采信 total，请按子目录分别统计。给 min/max 可同时核对字数区间（within）；对单个 正文/*.txt 未传 min/max 时会自动按当前章节字数区间核对并在回执中返回 range/within/autoRange。剧本/ 下 .script 只统计字数供参考，不按字数设门槛（剧本唯一硬约束是 script 核对的单集时长区间）。触发条件：用户问「这一章多少字」「写了多少字」「字数够不够/超了没」「全书多少字」，或你在写完、提交正文前后要自己核对字数是否达标时，必须调用本工具取真实数字，不要凭印象估算。返回 JSON 文本 { files, total, within, range }（自动核对时另有 autoRange；截断时另有 truncated 与 omitted）。',
    parameters: {
      path: { type: 'string', required: true, description: '文件域根下的相对路径；本轮用户选择范围可使用 grant 授权的绝对路径。目录按其直属文本文件统计' },
      min: { type: 'number', description: '字数下限，仅用于核对区间；省略即不限' },
      max: { type: 'number', description: '字数上限，仅用于核对区间；省略即不限' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(args, exec) {
      const identity = getAgentIdentity(exec.agent)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      const raw = args as { path?: unknown; min?: number; max?: number }
      if (typeof raw.path !== 'string' || !raw.path.trim()) return errorText('EAGENT_MODEL', '缺少 path 参数')
      // min / max 由参数 Schema 保证是有限数（SDK 拒非数值与 NaN / Infinity）；
      // 这里只判语义错误：区间反了时给出可执行原因，不产出恒假的 within
      const min = raw.min
      const max = raw.max
      if (min !== undefined && max !== undefined && min > max) {
        return errorText('EAGENT_MODEL', `字数区间反了：min=${min} 大于 max=${max}`)
      }
      try {
        // 读范围裁决与 read 工具同款：本轮 grant 优先（用户本轮选择的外部文件/目录），
        // 否则走 cwd 围栏；.inkmind 配置目录对任何代理都不可读
        const resolved = await resolveReadableTarget(identity, raw.path, 'count_words')
        if ('error' in resolved) return denyReadTarget(resolved.error)
        const { absPath, normalizedRel } = resolved
        // 目标是目录还是文件只能靠 stat 判；stat 不到（ENOENT / 权限 / 读前被删）一律整次拒绝并
        // 按 OS 原因给出可读消息——单文件目标没有「逐条目容错」的对象，静默回空清单会让模型
        // 以为路径对但内容为空（目录展开的容错在下面的循环里，那是另一层语义）。
        let stats: Stats
        try {
          stats = await stat(absPath)
        } catch (error) {
          const missing = (error as NodeJS.ErrnoException).code === 'ENOENT'
          return errorText('EAGENT_PATH', missing
            ? `文件不存在: ${normalizedRel}`
            : `目标无法访问: ${normalizedRel}（${errorMessageOf(error)}）`, { path: normalizedRel })
        }
        // 目录：只展开直属文本文件（.txt / .md / .script，口径真源 validation.contextTextFilePattern），
        // 与 read 工具的目录导航同款——不给一条能递归扫全树的通道，逐层调用即可。
        // 自然序排序（shared/natural-sort 的 compareNaturalName）：localeCompare 会把
        // 「第10章」排到「第2章」之前，章节类目录的统计顺序必须与目录树一致。
        const base = normalizedRel === '.' ? '' : `${normalizedRel}/`
        // 词法守卫只作用于条目名（与 dir-listing 的 listEntryNames 同款）：grant 挂载的
        // 外部目录其 normalizedRel 是绝对路径，拼上条目名后不是「工作空间相对路径」形态，
        // 用整段路径去过会把外部授权的目录统计全部滤空。
        const dirEntries = stats.isDirectory()
          ? (await readdir(absPath, { withFileTypes: true }))
            .filter(entry => entry.isFile() && !entry.name.startsWith('.') && isSafeRelativePath(entry.name))
            .filter(entry => compiledRegex(C().validation.contextTextFilePattern).test(entry.name))
            .map(entry => entry.name)
            .sort(compareNaturalName)
          : null
        // 目录直属文件超过统计上限时按自然序截断，丢弃条数在响应里如实回报（truncated/omitted）：
        // 静默截断会让「全书多少字」这类与平台后台同口径的业务数字偏小且无从察觉
        const omitted = dirEntries ? Math.max(0, dirEntries.length - C().limits.countWordsMaxDirEntries) : 0
        const candidates = dirEntries ? dirEntries.slice(0, C().limits.countWordsMaxDirEntries) : null
        // 文件目标读一份；目录目标逐条目重走同一读范围裁决（grant 目录的子项身份在读取时复核）。
        // 逐条目容错：一个坏条目（越界链接 / 读失败 / 超体积上限）只记一条 error，
        // 其余条目照常统计——「全书多少字」不能因为一个素材目录的坏链接就整体失败。
        const targets = candidates ?? [raw.path]
        const files: Array<{ path: string; words: number } | { path: string; error: string }> = []
        let total = 0
        for (const candidate of targets) {
          const path = candidates === null ? normalizedRel : `${base}${candidate}`
          const entry = candidates === null ? resolved : await resolveReadableTarget(identity, path, 'count_words')
          if ('error' in entry) {
            // 单个条目解析失败不终止整次统计：记 error 继续，其余条目照常统计
            files.push({ path, error: entry.error.message })
            continue
          }
          // 单文件目标复用外层 stat 的 size，避免同一路径第二次 IO（目录条目不预 stat，由读取面自取）
          const read = await readTextWithinLimits(identity, entry, path, candidates === null ? { size: stats.size } : {})
          if ('code' in read) {
            files.push({ path, error: read.message })
            continue
          }
          const words = countWords(read.content)
          total += words
          files.push({ path, words })
        }
        const counted = files.filter((item): item is { path: string; words: number } => 'words' in item)
        // 写作区间融入具体工具：未显式传 min/max 且目标为单个正文 .txt 或剧本 .script 时，
        // 自动读取当前 JSON 写作参数的章节字数区间并核对（规划写作前用 get_writing_params 直接读取）；剧本不按字数设门槛
        let autoRangeKind: 'chapter' | undefined
        let autoRange: { min: number; max: number } | undefined
        if (min === undefined && max === undefined && counted.length === 1 && candidates === null) {
          const globalSession = identity.scope.novelId === C().globalAssistant.sessionId
          const resolvedNovel = await resolveNovelTarget(identity.cwd, normalizedRel, globalSession ? null : identity.scope.novelId).catch(() => null)
          const projectCwd = resolvedNovel?.cwd ?? identity.cwd
          const rel = (resolvedNovel?.relPath ?? normalizedRel).replace(/\\/g, '/')
          if (isBodyPath(rel)) {
            autoRange = await readChapterWordsRange(projectCwd)
            autoRangeKind = 'chapter'
          }
        }
        const effectiveMin = min ?? autoRange?.min
        const effectiveMax = max ?? autoRange?.max
        const autoApplied = min === undefined && max === undefined && autoRange !== undefined
        // 区间核对：total 与 files 的量纲相同（都是字数），目录目标即全目录合计。
        // 回执只回显实际生效的边界：未给的一端不写成 Infinity（JSON 会变成 null，
        // 模型会把它误读成一个具体上限）。
        const lower = effectiveMin ?? 0
        const upper = effectiveMax ?? Number.POSITIVE_INFINITY
        const within = counted.length > 0 && total >= lower && total <= upper
        const range = {
          ...(effectiveMin !== undefined ? { min: effectiveMin } : {}),
          ...(effectiveMax !== undefined ? { max: effectiveMax } : {}),
        }
        console.log(`[dsh-tools] count_words novelId=${identity.scope.novelId} files=${counted.length} skipped=${files.length - counted.length} total=${total} omitted=${omitted} within=${within}`)
        return result(JSON.stringify({
          files,
          total,
          ...(omitted > 0 ? { truncated: true, omitted } : {}),
          within: effectiveMin === undefined && effectiveMax === undefined ? undefined : within,
          range: effectiveMin === undefined && effectiveMax === undefined ? undefined : range,
          ...(autoApplied ? { autoRange: autoRangeKind } : {}),
        }))
      } catch (error) {
        if (error instanceof WorkspaceBoundaryError) {
          return errorText('EAGENT_PATH', `${error.message}。外部文件由用户选择后自动注入上下文，无需通过 count_words 访问。`)
        }
        return errorText('EAGENT_MODEL', `字数统计失败: ${errorMessageOf(error)}`)
      }
    },
  })
}

/**
 * 正文体检（inspect_body）
 *
 * 解决的问题：正文的体检此前有三份实现——落盘闸门、工作流 `body-format` 与 `ai-flavor` 判定、
 * 以及技能包内自带脚本。三份各写一套，口径迟早漂移：技能脚本判过的结论和工作流判的不一样，
 * 作者看到的报告就自相矛盾。
 *
 * 求值面单一真源 = `shared/body-inspect.ts` 的 `inspectBody`（纯函数，无 Electron
 * 依赖），与落盘闸门、工作流判定同一个函数。本工具只做两件事：按 `read` 同一执法读文件、
 * 把纯函数需要的外部数据（AI 味词库 / 繁简字表）装配好——后者经
 * `main/skills/body-inspect-context.ts` 与工作流判定共用一份。
 *
 * 两个模式：
 *   - `format`：正文格式（标题行 / 空行 / 缩进 / 超长无标点行 / 繁体占比），blockers 阻断；
 *   - `flavor`：AI 味词库命中（千字命中率），词库缺失或技能被停用即按不可用放行并留痕。
 *
 * 字数模式已删除：它与 `count_words` 是同一件事，且两者喂不同文本（`bodyText` 剔除标题行）
 * 导致数字对不上编辑器状态栏。字数统计与区间核对统一走 `count_words`（全文含标题行）。
 *
 * 触发条件写进 description：模型在写完 / 提交正文前后要自检，或作者问「这章有没有格式问题
 * 「AI 味重不重」时。返回 JSON 文本，逐文件一段结论。
 */
export function createInspectBodyTool() {
  return defineTool({
    name: 'inspect_body',
    description: '对工作空间内的正文/剧本文件做体检，返回格式问题与 AI 味命中两类结论。mode=format 查正文格式（标题行、段间空行、段首缩进、超长无标点行、繁体占比；.script 按剧本结构解析并返回逐场时长/场景统计）；mode=flavor 按内置词库统计 AI 味命中率（.txt/.script 均可用）并列出命中词与改法。要数字数请用 count_words（本工具不做字数统计）。触发条件：你在写完或提交正文前后要自己核对格式，或作者问「这章格式有没有问题」「AI 味重不重」时，必须调用本工具取真实结论，不要凭印象判断。文件读不到会明确报错，不会静默跳过。返回 JSON 文本 { mode, files }。',
    parameters: {
      paths: { type: 'string', required: true, description: '文件域根下的相对路径，多个用逗号分隔；本轮用户选择范围可使用 grant 授权的绝对路径' },
      mode: { type: 'string', required: true, description: '体检模式：format（格式）/ flavor（AI 味）' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(args, exec) {
      const identity = getAgentIdentity(exec.agent)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      const raw = args as { paths?: unknown; mode?: unknown }
      if (typeof raw.paths !== 'string' || !raw.paths.trim()) return errorText('EAGENT_MODEL', '缺少 paths 参数')
      const mode = raw.mode
      if (mode !== 'format' && mode !== 'flavor') {
        return errorText('EAGENT_MODEL', 'mode 只能是 format / flavor（字数统计请用 count_words）')
      }
      const paths = raw.paths.split(',').map(item => item.trim()).filter(Boolean)
      if (paths.length === 0) return errorText('EAGENT_MODEL', 'paths 没有有效条目')
      const limit = C().bodyInspect.inspectMaxFiles
      if (paths.length > limit) return errorText('EAGENT_MODEL', `一次最多体检 ${limit} 个文件，当前 ${paths.length} 个，请分批调用`)
      try {
        // AI 味模式要先确认词库可用：技能被停用 / 词库缺失一律按不可用放行，
        // 与工作流 ai-flavor 判定的处置同款（停用技能不该连带让体检失败，也不该偷偷出结论）
        let lexicon: FlavorLexicon | undefined
        if (mode === 'flavor') {
          const lexicons = await resolveFlavorLexicons(identity.agentDir, [C().bodyInspect.aiFlavorLexiconPath])
          lexicon = lexicons.get(C().bodyInspect.aiFlavorLexiconPath)?.lexicon
          if (!lexicon) {
            return result(JSON.stringify({
              mode,
              unavailable: true,
              reason: 'AI 味词库不可用（技能已停用或词库缺失），本次不给出 AI 味结论',
              files: [],
            }))
          }
        }
        const traditionalChars = await traditionalCharSet()
        const files: Array<{ path: string; inspection: unknown; error?: string; screenplay?: unknown }> = []
        for (const path of paths) {
          // 读范围裁决与 read / count_words 同款：本轮 grant 优先，否则走 cwd 围栏
          const resolved = await resolveReadableTarget(identity, path, 'inspect_body')
          if ('error' in resolved) return denyReadTarget(resolved.error)
          // 体积闸门前移到 stat（readTextWithinLimits），不再读入后才判上限
          const read = await readTextWithinLimits(
            identity,
            resolved,
            resolved.normalizedRel,
            { maxBytes: C().bodyInspect.inspectMaxFileBytes },
          )
          if ('code' in read) {
            files.push({ path: resolved.normalizedRel, inspection: null, error: read.message })
            continue
          }
          identity.onRead?.({ relPath: resolved.normalizedRel, content: read.content })
          const globalSession = identity.scope.novelId === C().globalAssistant.sessionId
          const resolvedNovel = await resolveNovelTarget(identity.cwd, resolved.normalizedRel, globalSession ? null : identity.scope.novelId).catch(() => null)
          const projectCwd = resolvedNovel?.cwd ?? identity.cwd
          const rel = (resolvedNovel?.relPath ?? resolved.normalizedRel).replace(/\\/g, '/')
          const inspection = inspectBody(read.content, mode, {
            ...(mode === 'flavor' ? { lexicon } : {}),
            traditionalChars,
            path: rel,
          })
          let screenplay: Record<string, unknown> | undefined
          if (mode === 'format' && isScriptPath(rel)) {
            const doc = parseScript(read.content, { fileName: rel.slice(rel.lastIndexOf('/') + 1) })
            const range = checkScriptRanges(doc.stats, await readScriptRanges(projectCwd))
            screenplay = { range, rangeFailures: describeScriptRangeFailures(range), ok: range.ok }
          }
          files.push({ path: resolved.normalizedRel, inspection, ...(screenplay ? { screenplay } : {}) })
        }
        console.log(`[dsh-tools] inspect_body novelId=${identity.scope.novelId} mode=${mode} files=${files.length}`)
        return result(JSON.stringify({ mode, files }))
      } catch (error) {
        if (error instanceof WorkspaceBoundaryError) {
          return errorText('EAGENT_PATH', `${error.message}。外部文件由用户选择后自动注入上下文，无需通过 inspect_body 访问。`)
        }
        return errorText('EAGENT_MODEL', `正文体检失败: ${errorMessageOf(error)}`)
      }
    },
  })
}

/**
 * 章节标题查重（check_chapter_titles）
 *
 * 统计纯函数与扫描器各自单源：工具只校验 scope 并选择小说域/全局工作空间域，
 * 不自行遍历目录，也不复制标题归一规则。章纲与正文允许同章同名，因此 all 分域查重。
 */
export function createCheckChapterTitlesTool() {
  const messages = C().chapterTitleUniqueness
  return defineTool({
    name: 'check_chapter_titles',
    description: messages.toolDescription,
    parameters: {
      scope: { type: 'string', description: messages.scopeDescription },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(args, exec) {
      const identity = getAgentIdentity(exec.agent)
      if (!identity) return errorText('EAGENT_SESSION', '会话未初始化')
      const raw = args as { scope?: unknown }
      const scope = raw.scope === undefined ? 'all' : raw.scope
      if (scope !== 'outline' && scope !== 'body' && scope !== 'all') {
        return errorText('EAGENT_MODEL', messages.invalidScopeMessage)
      }
      try {
        const report = identity.scope.novelId === C().globalAssistant.sessionId
          ? await checkWorkspaceChapterTitles(identity.cwd, scope as ChapterTitleScope)
          : await checkChapterTitles(identity.cwd, scope as ChapterTitleScope)
        console.log(`[dsh-tools] check_chapter_titles novelId=${identity.scope.novelId} scope=${scope} total=${report.total} unique=${report.unique} duplicates=${report.duplicates.length}`)
        return result(JSON.stringify(report))
      } catch (error) {
        return errorText('EAGENT_MODEL', `${messages.failureMessage}: ${errorMessageOf(error)}`)
      }
    },
  })
}
