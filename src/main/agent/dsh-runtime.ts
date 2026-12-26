// DeepSeek Harness 运行时（dsh）唯一装配边界：Cordis 插件树 + pi-ai 多供应商模型层。
// 模型/会话/子代理/官方文件工具全部由 dsh 插件树提供；InkMind 侧在本文件内装配：
// (1) 凭据服务（local/auth.json + safeStorage）；(2) 工具层与宿主策略（dsh-tools.ts +
// InkMindFileSystem 提供方 + 调用上下文桥 rememberCallIdentity）；(3) 代理装配（人设挂载
// mountAgentPersona、温度 waterfall installAgentTemperature）；(4) 供应商层热重载 reloadProviders。
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { readdir, rm } from 'node:fs/promises'
import { Context, type Fiber } from '@deepseek-ai/cordis'
import * as dshLlm from '@deepseek-ai/dsh-llm'
import * as dshSession from '@deepseek-ai/dsh-session'
import * as dshSessionStore from '@deepseek-ai/dsh-session-store'
import * as dshSessionDataPersisted from '@deepseek-ai/dsh-session-data-persisted'
import * as dshSessionProjection from '@deepseek-ai/dsh-session-projection'
import * as dshToolRegistryNative from '@deepseek-ai/dsh-tool-registry-native'
import * as dshWorkingDirectory from '@deepseek-ai/dsh-working-directory'
import * as dshAgent from '@deepseek-ai/dsh-agent'
import * as dshAgentLoop from '@deepseek-ai/dsh-agent-loop'
import * as dshPrompt from '@deepseek-ai/dsh-system-prompt'
import * as dshPersona from '@deepseek-ai/dsh-persona'
import * as dshSubagent from '@deepseek-ai/dsh-subagent'
import * as dshSubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as dshSubagentFork from '@deepseek-ai/dsh-subagent-fork-in-process'
import * as dshToolSubagent from '@deepseek-ai/dsh-tool-subagent'
import * as dshCredentials from '@deepseek-ai/dsh-credentials'
import * as dshTools from '@deepseek-ai/dsh-tools'
import * as dshToolFs from '@deepseek-ai/dsh-tool-fs'
import * as dshToolCallTimeoutPolicy from '@deepseek-ai/dsh-tool-call-timeout-policy'
import * as dshPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import * as dshDeepseek from '@deepseek-ai/dsh-llm-deepseek'
import { appendUsage } from '../usage/usage-ledger.js'
import type { UsageFeature } from '../../shared/types/usage.js'
import * as dshAgentInstructions from '@deepseek-ai/dsh-agent-instructions'
import { InkMindFileSystem } from './inkmind-fs.js'
import { rememberCallIdentity } from './fs-context.js'
import { readModelsFile, readBindingsFile, DEEPSEEK_NATIVE_API, DEEPSEEK_NATIVE_ROUTE_ID, type ProviderEntry, type ProviderModelEntry } from '../fs/models-config.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { C } from '../../shared/app-config.js'
import { normalizeAgentTemperature, clampTemperatureForApi } from '../../shared/model-temperature.js'
import { installAgentTemperature } from './agent-temperature.js'
import type { TaskReadGrant } from './task-read-grant.js'
import { loadApiKeys } from '../fs/local-credentials.js'
import { findCustomAgent } from '../fs/custom-agent-store.js'
import { createSerialQueue } from '../fs/serial-queue.js'
import { resolveAgentAllowedTools } from './tool-binding.js'
import { filterToolsForDomain, IMAGE_TOOL_NAMES, type ToolDomain } from '../../shared/tool-catalog.js'
import { agentDomainMatches, agentDomainOf } from '../../shared/work-kind.js'
import { detectProjectKind } from '../fs/project-kind.js'
import { stripThinkTags, ThinkTagSplitter } from './think-splitter.js'
import { installReadToolLimitClamp } from './read-limit.js'
import { anchorSeqInEvents } from './session-events.js'
import type { AgentPersonaConfig, EffectiveModelInfo } from '../../shared/types/agent.js'
import { processStreamChunk, processSessionEvent, flushThinkSplitter, normalizeTurnEndReason, truncate, contentBlockText, type DshSessionEvent } from './dsh-stream.js'
import {
  setAgentIdentity,
  getAgentIdentity,
  registerInkMindGlobalTools,
  readonlyDeniedTool,
  type AgentIdentity,
  type AgentToolScope,
  type AgentWriteRequest,
  type AgentWriteOutcome,
  type AgentReadObservation,
  type AgentFileCommit,
  type SubSessionInternalEvent,
} from './dsh-tools.js'
import { discardDraftsForTask } from './chapter-draft.js'
import { bootHarnessTree } from './harness-profile.js'
import { buildWordCountPolicy, injectDirectoryGuide, injectReadPolicy, injectTaskScopePolicy, injectWordCountPolicy, injectWritingPolicy } from './workspace-context.js'
import { literalizePromptVariables } from './prompt-literal.js'
import { isRecord } from '../../shared/record.js'
import { buildReadPolicyText } from './read-policy.js'
import { buildTaskScopePolicyText } from './task-scope-policy.js'
import { fileOutputInstructionFor } from './file-output-instruction.js'
import type { WorkflowSessionBinding } from '../../shared/types/workflow.js'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import { attachMcpSupervisor, disposeMcpSupervisor, mcpSupervisorGeneration } from '../mcp/mcp-supervisor.js'
import { attachBuiltinTools, disposeBuiltinTools, type BuiltinToolsAttachment } from '../tools/builtin-tools.js'
import { onSkillsChanged, resolveSkillsForAgent, type SkillFile } from '../skills/skills-manager.js'
import { invalidateSkillCatalog, createInkMindSkillProvider } from '../skills/skill-provider.js'
import { buildDirectoryGuide } from './directory-guide.js'
import { readFreeSearchSettings, type FreeSearchOverrides } from '../settings/runtime-settings.js'
import { getCompactionSummarizer } from '../settings/runtime-settings.js'

import * as dshCompactionBasic from '@deepseek-ai/dsh-compaction-basic'
import * as dshCompactionPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import * as dshCompactionImageOffload from '@deepseek-ai/dsh-compaction-image-offload'
import * as dshCommands from '@deepseek-ai/dsh-commands'
import * as dshCommandCompact from '@deepseek-ai/dsh-command-compact'
import * as dshTokenMeter from '@deepseek-ai/dsh-token-meter'
import * as dshJobsLocal from '@deepseek-ai/dsh-jobs-local'
import * as dshSpillLocal from '@deepseek-ai/dsh-spill-local'
import * as dshSpillPolicy from '@deepseek-ai/dsh-spill-policy'
import * as dshAttachmentLocal from '@deepseek-ai/dsh-attachment-local'
import { ElectronSubprocessRuntime } from './electron-subprocess-runtime.js'
import * as dshShellEnv from '@deepseek-ai/dsh-shell-env'
import * as dshPwshLocal from '@deepseek-ai/dsh-pwsh-local'
import * as dshToolPwsh from '@deepseek-ai/dsh-tool-pwsh'
import * as dshBashLocal from '@deepseek-ai/dsh-bash-local'
import * as dshToolBash from '@deepseek-ai/dsh-tool-bash'
import * as dshSkill from '@deepseek-ai/dsh-skill'
import * as dshToolSkill from '@deepseek-ai/dsh-tool-skill'
import * as dshToolWeb from '@deepseek-ai/dsh-tool-web'
import * as dshWeb from '@deepseek-ai/dsh-web'
import * as dshWebFetchHttp from '@deepseek-ai/dsh-web-fetch-http'
import * as dshWebSearchFree from './web-search-provider.js'
import type { Config as FreeSearchConfig } from './web-search-provider.js'
import * as dshLlmRetry from '@deepseek-ai/dsh-llm-retry'
import * as dshSessionPersistenceJsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as dshUserQuestions from '@deepseek-ai/dsh-user-questions'
import * as dshUserApproval from '@deepseek-ai/dsh-user-approval'
import * as dshToolAskUser from '@deepseek-ai/dsh-tool-ask-user'
import { attachUserQuestionsAnswerer } from './user-questions-host.js'
import { attachApprovalAnswerer } from './approval-host.js'
import { attachReviewRouteResolver } from './auto-review.js'
import { attachSandboxRuntimeContext } from './sandbox-enforcement.js'
import { registerSandboxModeSession } from './session-sandbox-registry.js'
import * as dshSandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import LocalSandbox from '@deepseek-ai/dsh-sandbox-local'
import * as dshPtcRuntimeNode from '@deepseek-ai/dsh-ptc-runtime-node'
import * as dshWorkflowPtc from '@deepseek-ai/dsh-workflow-ptc'
import * as dshToolWorkflow from '@deepseek-ai/dsh-tool-workflow'
import { resolveNodeExecutable, resolvePtcBootstrapPath } from './node-executable.js'
import { loadPlugins, pluginSetFingerprint } from './plugin-loader.js'
import { hasImageModelConfigured, getEffectiveNovelMeta } from '../image/image-service.js'
import { catalogHasModel, getCatalogProvider, type CatalogProviderInfo } from './provider-catalog.js'
import { writeLog } from '../logger.js'
import { describeErrorDetail } from '../../shared/error-text.js'

function logRuntimeError(message: string, error: unknown): void {
  writeLog('error', 'agent', `${message}: ${describeErrorDetail(error)}`)
}

/** web 工具栈 fiber（tool-web + fetch + 搜索后端）：免密后端配置变更时整体重挂 */
let webFibers: Fiber[] = []
/** web 栈重挂串行链：dispose 旧 fiber 再逐个挂载是不可分割的临界区——bootstrap 首次挂载
 *  与设置保存的热重挂若并发进入，两路 dispose/mount 会交替（一方清掉另一方刚挂的 fiber）。
 *  串行队列共享件 createSerialQueue 单一实现（链尾恒 settle，rejection 语义保留给调用方） */
const webToolsQueue = createSerialQueue()
/** bootstrap 捕获的宿主 ctx：会话装配期据此读取本次运行的注册工具清单（工具绑定求交） */
let webHostCtx: Context | null = null
/** 技能目录失效订阅退订函数（运行时 dispose 时解除） */
let skillsChangeUnsubscribe: (() => void) | null = null

/** models.json 供应商条目：结构单一来源 fs/models-config.ts（settings IPC 写侧同源） */
type ProviderConfig = ProviderEntry

/** pi-ai profile（providers dict 的 value）：与 dsh-llm-pi-ai Config 对齐。
 *  官方目录路由只填 displayName/apiKeyEnv：端点/协议/模型目录由目录 provider 原样复用 */
interface DshProviderProfile {
  displayName: string
  apiKeyEnv?: string
  api?: string
  baseURL?: string
  headers?: Record<string, string>
  compat?: Record<string, unknown>
  /** 自定义路由未声明容量时的官方桥路由默认值（模型条目/目录未给容量时由它兜底） */
  defaultMaxTokens?: number
  /** 目录路由的目录模型覆盖（pi-ai 官方结构：按模型 id 重塑容量等；键必须命中目录模型） */
  modelOverrides?: Record<string, Record<string, unknown>>
  models?: Array<{
    id: string
    name?: string
    contextWindow?: number
    maxTokens?: number
    /** pi-ai 官方结构：思考档位 → wire 拼写（off 允许 null=支持且不发参数）。声明后模型才具备推理能力元数据 */
    reasoningEfforts?: Record<string, string | null>
    /** 模型级 pi-ai compat（thinkingFormat 等 wire 开关），覆盖路由级 compat 与 baseURL 自动探测 */
    compat?: Record<string, unknown>
  }>
}

interface DshRuntimeErrorMessages {
  missingModel?: string
  invalidModelReference?: string
  missingProvider?: (providerId: string) => string
  missingApiKey?: (providerId: string) => string
  providerDisabled?: (providerId: string) => string
}

const DEFAULT_ERROR_MESSAGES: Required<DshRuntimeErrorMessages> = {
  missingModel: '当前代理未绑定模型，请在设置中配置模型绑定',
  invalidModelReference: '模型绑定格式无效（应为 provider:model）',
  missingProvider: providerId => `供应商 ${providerId} 配置缺失`,
  missingApiKey: providerId => `供应商 ${providerId} 的 API Key 未配置`,
  providerDisabled: providerId => `供应商 ${providerId} 已停用，请在设置的供应商配置页启用后再使用`,
}

/** provider id → 凭据引用名（合法 POSIX 标识符，满足 credentialRef 语法）。导出供单测钉住环境名/供应商名两类引用推导 */
export function credentialRefFor(providerId: string): string {
  const cleaned = providerId.toUpperCase().replace(/[^A-Z0-9_]/g, '_').replace(/^([0-9])/, 'P$1')
  // 清洗非单射（'a-b' 与 'a_b'、大小写变体会同名）：追加原始 id 短哈希保证可逆，
  // 防止 resolve 按插入顺序把 A 供应商的 Key 注入 B 供应商的请求
  const tag = createHash('sha256').update(providerId).digest('hex').slice(0, 6).toUpperCase()
  return `INKMIND_KEY_${cleaned || 'X'}_${tag}`
}

function resolveErrorMessages(overrides?: DshRuntimeErrorMessages): Required<DshRuntimeErrorMessages> {
  // 剔除值为 undefined 的键再合并：Partial 允许显式 undefined 字段，直接展开会用 undefined
  // 覆盖默认中文文案（Required 形同虚设，调用方抛空错误）。as 断言依据：filter 只删键不改值类型
  const defined = Object.fromEntries(
    Object.entries(overrides ?? {}).filter(([, value]) => value !== undefined),
  ) as DshRuntimeErrorMessages
  return { ...DEFAULT_ERROR_MESSAGES, ...defined }
}

/** 当前进程的 dsh 根上下文与桥接核心服务（惰性单例；Electron 主进程生命周期内常驻） */
interface DshRuntime {
  ctx: Context
  /** 桥接插件解析出的核心服务（llm/agents/sessions/tools/systemPrompt/subagents） */
  core: {
    llm: dshLlm.LlmRuntime
    agents: dshAgent.AgentRegistry
    sessions: dshSession.SessionStore
    tools: import('@deepseek-ai/dsh-tools').ToolRuntime
    systemPrompt: dshPrompt.SystemPrompt
    subagents: import('@deepseek-ai/dsh-subagent').SubagentRuntime
  }
  /** 重新挂载 pi-ai 供应商（models.json / auth.json 变更后热重载；配置指纹一致时为 no-op） */
  reloadProviders: () => Promise<void>
  /** 上下文压缩配置热重载（摘要模型设置变更后调用）：官方 fiber.update 重启压缩 fiber，
   *  下一次对话即生效；未驻留运行时（或已过期代）不会调用此处 */
  reloadCompaction: () => Promise<void>
  /** 当前已挂载供应商层的配置指纹（createDshSession 据此检测磁盘配置漂移，漂移即热重载） */
  mountedConfigFingerprint: () => string
  dispose: () => Promise<void>
}

let runtimePromise: Promise<DshRuntime> | null = null
let currentAgentDir: string | null = null
/** 已解析运行时实例快照（引导成功置位、当前代 dispose/引导失败清空）：
 *  只读查询经 peekDshRuntime 取用，绝不因读清单触发引导 */
let liveRuntime: DshRuntime | null = null
/** 引导代数：dispose 仅在自己仍是当前代时清空模块级缓存，防止旧运行时的异步 dispose 误清新引用 */
let runtimeGeneration = 0

/** 子会话任务键（前缀真源 agent.subagentTaskIdPrefix）：
 *  官方子代理身份桥的 relay 与父会话 subagent/start|end 事件共用同一格式——渲染端
 *  message-stream 按 subTaskId 精确建卡/寻卡，格式漂移会使同一子会话裂卡 */
const subagentTaskId = (id: unknown): string => `${C().agent.subagentTaskIdPrefix}${String(id)}`

/** subagent/end 结局归一（身份桥 relay 与 setupAgent 顶层直子两处共用单一实现）：
 *  completed → done（摘要剥离 think 标签并截断）；max-tokens / 其他 → error（明确文案，摘要不上报） */
function subagentEndOutcome(
  info: { stopReason: string; lastAssistantMessage?: readonly unknown[] },
): { kind: 'done'; summary: string } | { kind: 'error'; error: string } {
  if (info.stopReason !== 'completed') {
    // max-tokens 与普通失败区分：子代理已有产出但被上限截断，上报明确的截断文案而非泛化「子会话结束」
    return info.stopReason === 'max-tokens'
      ? { kind: 'error', error: '子代理输出达到 token 上限，产出可能被截断' }
      : { kind: 'error', error: `子会话结束：${info.stopReason}` }
  }
  // 最终消息可能仍含内联 think 块（网关混入）：摘要落盘前剥离，避免字面标签泄漏到 UI（R2 合同）；
  // 截断补「…」尾标（truncate 同口径），提示消费方摘要非全文
  const summary = truncate(stripThinkTags(contentBlockText(info.lastAssistantMessage ?? [])), C().limits.subSessionSummaryMaxChars)
  return { kind: 'done', summary }
}

import { positiveInt } from '../../shared/number-guard.js'

// 思考档位消毒单一来源在 shared/reasoning-efforts.ts（渲染层 BindingPanel 的能力提示同口径消费）。
// pi-ai 对整个 dict 强校验（非 off 档 null 值、空串 wire、
// 空 dict、「仅 off」均抛英文错并连坐全部供应商挂载）：消毒把损坏影响限制在单条目内
import { sanitizeModelReasoningEfforts } from '../../shared/reasoning-efforts.js'
import {
  THINKING_AUTO,
  normalizeThinkingPreference,
  resolveThinkingLevel,
} from '../../shared/model-thinking.js'
import { normalizePiBaseUrl, isOpenCodeHost, stableOpenCodeSessionId, OPENCODE_SESSION_HEADER, resolveModelApi } from '../../shared/model-endpoint.js'

import { describeError } from '../../shared/error-text.js'
/** 供应商层配置指纹：models.json 供应商与解密后 API Key 的摘要（仅内存比对，不落日志） */
function providerConfigFingerprint(providers: Map<string, ProviderConfig>, apiKeys: Map<string, string>): string {
  let canonical: string
  try {
    canonical = JSON.stringify([
      [...providers.keys()].sort().map(id => [id, providers.get(id)]),
      [...apiKeys.keys()].sort().map(id => [id, apiKeys.get(id)]),
    ])
  } catch (error) {
    // models.json 被手工改成含 BigInt/循环引用等 JSON 非法形状时 stringify 抛英文 TypeError：
    // 包装为中文错误（本次重载失败留痕，已挂载供应商层不受影响）
    throw new Error(`供应商配置序列化失败: ${describeError(error)}`)
  }
  return createHash('sha256').update(canonical).digest('hex')
}

/** 读取并归一 models.json 的 providers（宽容解析单一来源 readModelsFile：文件缺失/损坏回退空数组；
 * 非对象条目已被过滤，此处再剔除缺字符串 id 的条目）。 */
async function loadProviderConfigs(agentDir: string): Promise<Map<string, ProviderConfig>> {
  const models = await readModelsFile(join(agentDir, C().paths.modelsFile))
  const map = new Map<string, ProviderConfig>()
  for (const provider of models.providers) {
    if (typeof provider.id !== 'string' || !provider.id) continue
    map.set(provider.id, provider)
  }
  return map
}

/** 凭据解析面：local/auth.json 的密文 Key。 */
async function loadRuntimeApiKeys(agentDir: string): Promise<Map<string, string>> {
  return loadApiKeys(agentDir)
}

/** models.json 条目形状校验：用户可手工改文件，非对象或缺字符串 id 的条目剔除 */
function isValidModelEntry(model: unknown): model is { id: string; name?: string } {
  return typeof model === 'object' && model !== null
    && typeof (model as { id?: unknown }).id === 'string'
    && (model as { id: string }).id.length > 0
}

/**
 * provider.headers 消毒（两处 profile 构建共用单一实现）：逐键剔除非字符串值——
 * pi-ai 对 headers 是 z.dict(z.string())，非字符串值过不了校验会连坐整层挂载；
 * 全空返回 undefined，调用方按未配置处理（不写空 dict）
 */
function sanitizeStringHeaders(provider: ProviderConfig): Record<string, string> | undefined {
  if (!isRecord(provider.headers)) return undefined
  const headers: Record<string, string> = {}
  for (const [key, value] of Object.entries(provider.headers)) {
    if (typeof value === 'string') headers[key] = value
  }
  return Object.keys(headers).length > 0 ? headers : undefined
}

/**
 * 官方目录路由的最小 profile（dsh 桥 reuseCatalogProvider 复用目录 provider，端点/协议/模型目录全继承）：
 * - apiKeyEnv 仅在已配置 Key 时写入：引用未配置会让桥在请求前抛 MISSING_CREDENTIAL，
 *   把 OAuth 记录与云凭据链/ADC 的认证路径整体挡住；Key 可否留空由目录覆盖层声明。
 * - baseURL 仅用户显式配置时写入（留空继承目录官方端点；requiresBaseUrl 供应商在保存入口已要求填写）。
 * - headers/compat/modelOverrides 与手写路由同口径消毒透传（目录路由的 modelOverrides 作用于目录模型）。
 */
function buildCatalogProfile(providerId: string, provider: ProviderConfig, catalog: CatalogProviderInfo, hasKey: boolean): DshProviderProfile {
  const displayName = typeof provider.name === 'string' && provider.name ? provider.name : catalog.name
  const profile: DshProviderProfile = { displayName }
  if (hasKey) profile.apiKeyEnv = credentialRefFor(providerId)
  const baseURL = normalizePiBaseUrl(provider.baseUrl)
  if (baseURL) profile.baseURL = baseURL
  const sanitizedHeaders = sanitizeStringHeaders(provider)
  if (sanitizedHeaders) profile.headers = sanitizedHeaders
  if (isRecord(provider.modelOverrides)) {
    const sanitizedOverrides: Record<string, Record<string, unknown>> = {}
    for (const [modelId, rawOverride] of Object.entries(provider.modelOverrides)) {
      if (!isRecord(rawOverride)) continue
      const rawMaxTokens = positiveInt(rawOverride.maxTokens)
      if (rawMaxTokens === undefined) {
        sanitizedOverrides[modelId] = rawOverride
        continue
      }
      const catalogModel = catalog.models.find(model => model.id === modelId)
      const contextWindow = positiveInt(rawOverride.contextWindow) ?? positiveInt(catalogModel?.contextWindow)
      const maxTokens = normalizeModelMaxTokens(contextWindow, rawMaxTokens)
      sanitizedOverrides[modelId] = maxTokens === rawMaxTokens
        ? rawOverride
        : { ...rawOverride, maxTokens }
    }
    profile.modelOverrides = sanitizedOverrides
  }
  if (isRecord(provider.compat)) profile.compat = { ...provider.compat }
  return profile
}

/**
 * 把 InkMind models.json 供应商转成 pi-ai profile（模型列表、覆盖与默认能力）。
 * 文件可被手工改坏，而 pi-ai 对 profile 是整层强校验（zod + resolveProfiles/resolveRouteModels），
 * 任一非法值都会同步抛英文错并连坐全部供应商挂载——故逐条做形状剔除 + 值域消毒，
 * 非法值一律回退缺省或剔除该条目，把损坏影响限制在单条目内、错误留在中文契约里。
 * hasKey 决定目录路由是否写 apiKeyEnv（挂载调用方传入真实凭据状态；单测缺省 true 保持历史口径）。
 */
/** 导出供单测钉住容量继承口径（省略 entry 字段 → catalog/路由默认，显式配置 → 请求上限） */
export function toProfile(providerId: string, provider: ProviderConfig): DshProviderProfile | null {
  // 单协议供应商（无模型级覆盖）恰好一组且键为供应商 id：与历史行为逐字节一致；
  // 多协议供应商返回供应商级协议组（其余组经 toProfiles 挂载，路由映射见 profileKeyForRoute）
  return toProfiles(providerId, provider).find(group => group.key === providerId)?.profile ?? null
}

/** 挂载期拆分条目：pi-ai 路由键（含派生键）+ 其 profile */
interface SplitProviderProfile {
  key: string
  profile: DshProviderProfile
}

/** 派生 profile 路由键分隔符（冒号禁用：parseModelRef 按首个冒号切分路由，键含冒号会撕裂绑定前缀；
 * 与既有供应商 id 撞键时挂载侧跳过该组、门侧中文报错，见 syncProviders/checkProviderRoute） */
const DERIVED_PROFILE_KEY_SEP = '__'

/**
 * 把 InkMind models.json 供应商按生效协议拆成 pi-ai profile 组（同供应商多协议，如 OpenCode Go
 * 按官方端点表逐模型选线：模型级 api 覆盖优先，其次供应商级 api，见 models-config resolveModelApi）。
 * pi-ai 的协议粒度 = 路由键粒度（模型条目无 api 字段），故一组一键一协议：
 * 供应商级协议组沿用供应商 id 作键（零漂移），其余组键为 `${providerId}__${api}`。
 * 派生组与默认组共享凭据引用（同一供应商同一 Key）、展示名（派生组缀协议后缀便于日志辨认）与请求头注入。
 * 文件损坏口径与 toProfile 历史行为一致：非法条目剔除、空组不产出 profile。
 */
export function toProfiles(providerId: string, provider: ProviderConfig, hasKey = true): SplitProviderProfile[] {
  // 官方目录路由：不装配端点/协议/模型，只产出最小 profile 交给 dsh 桥复用目录 provider。
  // 未知目录 id（依赖降版/手工改坏）静默剔除不挂载：保存入口已按目录拦截，挂载层保持单条目失败隔离
  if (provider.catalog === true) {
    const catalog = getCatalogProvider(providerId)
    if (!catalog) return []
    return [{ key: providerId, profile: buildCatalogProfile(providerId, provider, catalog, hasKey) }]
  }
  // DeepSeek 原生协议由官方 dsh-llm-deepseek 适配器独立挂载（settings namespace 段），
  // 不进 pi-ai profile 层：其 api 不在 supportedProtocols 内，pi-ai zod 会整层拒收
  if (provider.api === DEEPSEEK_NATIVE_API) return []
  const supported = dshPiAi.supportedProtocols()
  const defaultApi = resolveModelApi(undefined, provider.api, supported)
  // 全路径容错：用户照文档复制完整端点（如 OpenCode Go 的 …/v1/chat/completions）时剥离 wire 后缀，
  // 与 pi-ai SDK 追加口径对齐，否则双拼 …/chat/completions/chat/completions → 404
  const baseURL = normalizePiBaseUrl(provider.baseUrl, defaultApi)
  if (!baseURL) return []
  // models 可能被手工改成非数组（如对象/字符串）：归一为空数组，`??` 只挡 null/undefined；
  // 重复 id 触发 pi-ai「lists model more than once」整层抛错：按 id 去重保留首条（跨组亦然，首见分组获胜）
  const seenModelIds = new Set<string>()
  const groups = new Map<string, ProviderModelEntry[]>()
  for (const model of Array.isArray(provider.models) ? provider.models : []) {
    if (!isValidModelEntry(model) || seenModelIds.has(model.id)) continue
    seenModelIds.add(model.id)
    const api = resolveModelApi(model.api, provider.api, supported)
    const entries = groups.get(api)
    if (entries) entries.push(model)
    else groups.set(api, [model])
  }
  const displayName = typeof provider.name === 'string' && provider.name ? provider.name : providerId
  const result: SplitProviderProfile[] = []
  for (const [api, entries] of groups) {
    // groups 的每组由上面的入表保证非空，buildProfileEntries 对每条输入无条件产出条目，
    // 故此处恒有 profileEntries，无需「空则跳过」的死分支（「可维护性与成本」禁孤儿分支）
    const profileEntries = buildProfileEntries(provider, entries)
    const key = api === defaultApi ? providerId : `${providerId}${DERIVED_PROFILE_KEY_SEP}${api}`
    result.push({
      key,
      profile: buildProviderProfile(providerId, provider, displayName, api, baseURL, profileEntries, key !== providerId ? ` (${api})` : '', hasKey),
    })
  }
  return result
}

/**
 * 路由绑定前缀 → 实际挂载的 profile 路由键（请求装配唯一映射点：installModelSelection、
 * agents.create/resume 的 agentOptions、resolveModelInfo 能力/窗口查询共用）。
 * 绑定串永远是原始 `provider:model`（models.json/绑定文件/用量台账/展示名全链路不变），
 * 只有交给 dsh core 的 provider 字段才换成派生键；未知供应商/未知模型回退供应商 id（门侧中文报错先行）。
 */
export function profileKeyForRoute(providers: Map<string, ProviderConfig>, providerId: string, modelId: string): string {
  const provider = providers.get(providerId)
  // 目录路由恒定供应商 id 单键（不拆分派生协议组）；deepseek 原生同口径回退原 id
  if (!provider || provider.api === DEEPSEEK_NATIVE_API || provider.catalog === true) return providerId
  const supported = dshPiAi.supportedProtocols()
  const models = Array.isArray(provider.models) ? provider.models : []
  const entry = models.find(model => isValidModelEntry(model) && model.id === modelId)
  if (!entry) return providerId
  const api = resolveModelApi(entry.api, provider.api, supported)
  const defaultApi = resolveModelApi(undefined, provider.api, supported)
  return api === defaultApi ? providerId : `${providerId}${DERIVED_PROFILE_KEY_SEP}${api}`
}
/**
 * 显式输出上限是否能与目标模型窗口共存于默认压缩策略下。
 *
 * dsh-compaction-basic 在模型切换的 pre-step 按「contextWindow - 输出预留 - headroomTokens」
 * 计算压力预算；reservedCompletionTokens 取请求头 maxTokens，缺省取模型配置的 maxTokens。
 * 上游模型发现可能把 max_output_tokens 报成与 context_window 等值（如 4194304/4194304），
 * 原样作为 pi-ai entry.maxTokens 会让切模检查恒抛 TargetPressureConfigError（包装为
 * MODEL_SWITCH_COMPACTION_FAILED），而普通步骤压力路径吞掉同一错误、新建会话仍能对话。
 * @param contextWindow - 目标模型有效上下文窗口。
 * @param maxTokens - 配置的显式单次输出上限。
 * @returns 是否无需收敛即可通过默认压缩预算校验。
 */
function fitsCompactionWindow(contextWindow: number, maxTokens: number): boolean {
  const compaction = C().dsh.compaction
  const messageBudget = contextWindow - maxTokens
  const pressureBudget = messageBudget - compaction.headroomTokens
  if (messageBudget <= 0 || pressureBudget <= 0) return false
  const thresholdTokens = Math.floor(Math.min(contextWindow * compaction.thresholdRatio, pressureBudget))
  if (thresholdTokens <= 0) return false
  const retainTokens = compaction.retainRatio !== null
    ? Math.floor(messageBudget * compaction.retainRatio)
    : compaction.retainTokens
  return retainTokens < thresholdTokens
}

/**
 * 收敛无效的显式 maxTokens，避免模型切换被官方压缩检查判死。
 *
 * 只修复无法在窗口内同时容纳输入/输出/压缩余量的配置（如发现值 maxTokens === contextWindow）；
 * 合法显式上限原样保留。收敛值取路由默认输出上限与四分之一可用窗口的较小值，保证默认
 * 压缩策略下 pressureBudget > 0 且保留尾部仍低于阈值。
 * @param contextWindow - 模型声明的上下文窗口；缺省按官方路由默认上下文。
 * @param maxTokens - 经类型消毒后的显式输出上限。
 * @returns 可进入 pi-ai profile 的 maxTokens（未配置时保持 undefined）。
 */
function normalizeModelMaxTokens(contextWindow: number | undefined, maxTokens: number | undefined): number | undefined {
  if (maxTokens === undefined) return undefined
  const effectiveContext = contextWindow
    ?? positiveInt(C().settings.modelDiscovery.defaultContextWindow)
    ?? 1_000_000
  if (fitsCompactionWindow(effectiveContext, maxTokens)) return maxTokens
  const fallbackMaxTokens = positiveInt(C().settings.modelDiscovery.defaultMaxTokens) ?? 65536
  const headroom = positiveInt(C().dsh.compaction.headroomTokens) ?? 0
  const safeBudget = Math.max(1, effectiveContext - headroom)
  return Math.max(1, Math.min(maxTokens, fallbackMaxTokens, Math.floor(safeBudget / 4)))
}

/** 组内模型条目构建（原 toProfile 条目循环逐字迁移：容量继承、思考档位、compat 消毒口径不变） */
function buildProfileEntries(provider: ProviderConfig, entries: ProviderModelEntry[]): DshProviderProfile['models'] {
  const models: DshProviderProfile['models'] = []
  const overrides = isRecord(provider.modelOverrides) ? provider.modelOverrides : undefined
  for (const model of entries) {
    const override = overrides?.[model.id]
    // pi-ai 要求 contextWindow/maxTokens 为正整数（resolveRouteModels）：0/负数/非整数/字符串等损坏值按未配置处理。
    // 取值优先级：provider.modelOverrides（设置页高级覆盖）> 模型条目自身字段（models.json 持久化的
    // pi-ai 官方结构，设置页添加模型/自动发现可携带）；两级均损坏/缺省时不写字段，走 catalog/路由默认继承
    const contextWindow = positiveInt(override?.contextWindow) ?? positiveInt(model.contextWindow)
    const maxTokens = normalizeModelMaxTokens(contextWindow, positiveInt(override?.maxTokens) ?? positiveInt(model.maxTokens))
    // 容量字段仅在用户显式配置时写入 entry：硬编码回退值会盖住 pi-ai 的继承链
    // （resolveRouteModels：entry → 已安装 catalog → 路由默认）。路由默认由 profile.defaultMaxTokens 统一收口，
    // 自定义路由缺省 65536（constants.settings.modelDiscovery.defaultMaxTokens），而不是官方桥内置的 128000；
    // 显式 maxTokens 会被桥接层记入 configuredMaxTokens 并物化为单次请求输出上限（dsh-llm resolveCallWithInfo），
    // 长产出回合按 max-tokens 截断。entry 省略时仍由 catalog/路由默认继承，供应商上限更低时在模型容量中配置。
    // 深度思考能力声明（pi-ai 官方结构）：只认模型条目声明的档位表（settings 的档位编辑器写入），
    // 消毒后透传；未声明即视为无推理能力元数据——请求不带任何思考参数（档位不可知不注入，
    // 见 @shared/model-thinking resolveThinkingLevel）。能力不由偏好反推：偏好只决定用哪档，
    // 不制造能力。展开成新对象：constants 快照是冻结的，dsh 配置 schema 归一化 dict 时要写入派生对象，
    // 冻结引用会被判为形状不合法 → 整个 provider 层挂载失败（工作空间内模型全部不可用）
    // 模型条目声明只认 pi-ai 七档键：生态档位键会被官方桥的 profile schema 拒绝并连坐整条供应商路由
    const reasoningEfforts = sanitizeModelReasoningEfforts(model.reasoningEfforts)
    models.push({
      id: model.id,
      // 非字符串 name 过不了 pi-ai modelProfile 的 z.string()：与空串同口径回退 id
      name: typeof model.name === 'string' && model.name ? model.name : model.id,
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
      ...(reasoningEfforts === undefined ? {} : { reasoningEfforts }),
      // 模型级 compat（thinkingFormat 等）：非对象形态按未配置处理（与 provider 级 compat 同口径）
      ...(isRecord(model.compat) ? { compat: { ...model.compat } } : {}),
    })
  }
  return models
}

/** 组 profile 组装（原 toProfile 后半逐字迁移：displayName 回退、凭据引用、headers 消毒、OpenCode 头注入、compat 透传） */
function buildProviderProfile(providerId: string, provider: ProviderConfig, displayName: string, api: string, baseURL: string, entries: DshProviderProfile['models'], nameSuffix: string, hasKey: boolean): DshProviderProfile {
  const fallbackMaxTokens = positiveInt(C().settings.modelDiscovery.defaultMaxTokens)
  const profile: DshProviderProfile = {
    // pi-ai 对空 displayName 抛「empty displayName」：空串/非字符串回退供应商 id（`??` 只挡 null/undefined）
    displayName: `${displayName}${nameSuffix}`,
    // Key 非必填（手工供应商免密：本地 Ollama / LM Studio 等匿名端点）：未配置 Key 不写凭据引用，
    // 否则 pi-ai 在请求前以 MISSING_CREDENTIAL 拒绝整轮——免密供应商应当真正发起匿名请求
    ...(hasKey ? { apiKeyEnv: credentialRefFor(providerId) } : {}),
    api,
    baseURL,
    // 自定义路由未配置模型容量时的路由默认输出上限：官方桥缺省 128000，超过部分供应商上限（如 65536）会直接 400。
    // 统一由出厂常量给出保守默认值；显式模型/覆盖容量仍优先（resolveRouteModels: entry → 路由默认）。
    ...(fallbackMaxTokens === undefined ? {} : { defaultMaxTokens: fallbackMaxTokens }),
    models: entries,
  }
  // headers/compat 可能被手工改成非对象（如字符串）：Object.keys/展开会产生索引垃圾键，按缺省处理；
  // header 值非字符串过不了 pi-ai 的 z.dict(z.string())：与目录路由共用 sanitizeStringHeaders 统一消毒
  const sanitizedHeaders = sanitizeStringHeaders(provider)
  // 免密供应商（Key 非必填）：pi-ai 的 openai-completions 在「无凭据引用且 profile 无 authorization 头」
  // 时于请求前拒绝（getClientApiKey）。匿名端点（本地 Ollama / LM Studio / 本机网关）因此需要占位鉴权头
  // ——官方逃逸通道正是 profile 级 authorization 头（检测到即按「客户端已带鉴权」放行），占位值随请求
  // 出网，免密端点一律忽略 Authorization。用户手写的同名头优先保留。
  if (!hasKey) {
    const headers = { ...(sanitizedHeaders ?? {}) }
    if (!Object.keys(headers).some(key => key.toLowerCase() === 'authorization')) {
      headers.authorization = 'Bearer unused'
    }
    profile.headers = headers
  } else if (sanitizedHeaders) {
    profile.headers = sanitizedHeaders
  }
  // 提供商专属兼容（URL 识别按需生效，其他供应商零影响）：
  // 某些网关要求特定请求头/参数（如 OpenCode Go 的会话头与客户端自报 UA），缺失会被网关拒绝或限流。
  // 这类兼容必须收敛在 URL 判定分支内（isOpenCodeHost 等域名判定，见 shared/model-endpoint.ts），
  // 只改写命中供应商的 profile.headers——判定之外的供应商走不到本块，profile 与历史行为逐字节一致。
  // 后续其他供应商遇到同类问题时，在本块追加同构分支（URL 判定 + 缺省注入 + 用户手写优先），并在
  // tests/unit/agent/dsh-runtime-opencode-extra.spec.ts 同款位置补三组单测（注入生效/手写优先/非命中零注入）。
  // OpenCode Go 兼容：网关缺 x-opencode-session 报 MissingSessionID 400（官方要求逐会话稳定值；
  // profile 为静态配置，在 dsh 上游透传逐请求会话头之前注入供应商级稳定值保底，用户手写同名头优先保留）；
  // 网关用量治理同时要求客户端自报身份（own user agent 而非通用 SDK 名，见 opencode.ai/docs/go），同口径注入
  if (isOpenCodeHost(baseURL)) {
    const headers = { ...(profile.headers ?? {}) }
    if (!Object.keys(headers).some(key => key.toLowerCase() === OPENCODE_SESSION_HEADER)) {
      headers[OPENCODE_SESSION_HEADER] = stableOpenCodeSessionId(providerId)
    }
    const userAgent = C().app.openCode.userAgent
    if (typeof userAgent === 'string' && userAgent && !Object.keys(headers).some(key => key.toLowerCase() === 'user-agent')) {
      headers['user-agent'] = userAgent
    }
    profile.headers = headers
  }
  if (isRecord(provider.compat)) profile.compat = { ...provider.compat }
  // 未配置 key 的供应商以匿名请求出网（占位鉴权头见上方免密分支），认证失败由端点侧报具体原因
  return profile
}

/** deepseek-native 条目 → 官方 dsh-llm-deepseek 适配器配置（settings namespace 段，逐请求读取）。
 *  适配器硬编码唯一路由 id deepseek-official：models.json 条目 id 必须等于它，模型绑定
 *  （provider:model 前缀）才能命中适配器路由，不等即损坏条目跳过；baseUrl 非字符串/空串
 *  无端点，与 pi-ai 层同口径跳过。凭据引用复用 credentialRefFor（local/auth.json + credentials
 *  seam 与 pi-ai 层同源）；模型清单透传 models.json 有效条目，空则走适配器出厂目录。 */
export function toDeepseekConfig(providerId: string, provider: ProviderConfig): Record<string, unknown> | null {
  if (providerId !== DEEPSEEK_NATIVE_ROUTE_ID) return null
  const baseURL = typeof provider.baseUrl === 'string' ? provider.baseUrl : ''
  if (!baseURL) return null
  // 重复 id 触发适配器目录校验抛错：按 id 去重保留首条（toProfile 同口径）
  const seenModelIds = new Set<string>()
  const models: Array<Record<string, unknown>> = []
  for (const model of Array.isArray(provider.models) ? provider.models : []) {
    if (!isValidModelEntry(model) || seenModelIds.has(model.id)) continue
    seenModelIds.add(model.id)
    const contextWindow = positiveInt(model.contextWindow)
    models.push({
      id: model.id,
      // 适配器对空串 name 抛错：与 toProfile 同口径回退 id
      name: typeof model.name === 'string' && model.name ? model.name : model.id,
      ...(contextWindow === undefined ? {} : { contextWindow }),
    })
  }
  return {
    apiKeyEnv: credentialRefFor(providerId),
    baseURL,
    ...(models.length > 0 ? { models } : {}),
  }
}

/** 会话创建供应商门（单一真源）：deepseek-native 不进 pi-ai profile 层（toProfile 对该 api 短路 null），
 *  门必须按协议分支——否则任何 deepseek-official:<model> 绑定在创建阶段恒抛「供应商配置缺失」，
 *  适配器挂载正常而整条原生对话链路死锁在门口。deepseek 分支经 toDeepseekConfig 校验（与挂载侧
 *  syncProviders 同口径：条目 id 须等于 deepseek-official、baseUrl 非空），模型清单透传 models.json
 *  有效条目、空则走适配器出厂目录——模型存在性门随之放宽（仅透传清单时校验）。
 *  返回中文错误消息，通过返回 null */
export function checkProviderRoute(providerId: string, providerConfig: ProviderConfig, modelId: string, missingProvider: (id: string) => string): string | null {
  // 官方目录路由：id 与模型都必须命中当前目录（目录随依赖版本漂移，陈旧绑定在此中文拦截）
  if (providerConfig.catalog === true) {
    const catalog = getCatalogProvider(providerId)
    if (!catalog) return missingProvider(providerId)
    if (!catalogHasModel(providerId, modelId)) {
      return `模型 ${modelId} 未在供应商 ${providerId} 的模型列表中配置`
    }
    return null
  }
  if (providerConfig.api === DEEPSEEK_NATIVE_API) {
    const deepseekConfig = toDeepseekConfig(providerId, providerConfig)
    if (!deepseekConfig) return missingProvider(providerId)
    const deepseekModels = deepseekConfig.models
    if (Array.isArray(deepseekModels) && !deepseekModels.some(model => typeof model.id === 'string' && model.id === modelId)) {
      return `模型 ${modelId} 未在供应商 ${providerId} 的模型列表中配置`
    }
    return null
  }
  // 与 pi-ai 挂载侧（toProfiles 拆分）同口径：baseUrl 为空或无有效 models 的条目会被静默剔除不挂载，
  // 仅校验原始条目存在会让损坏配置放行到请求阶段才以泛化英文错误失败，绕过中文错误契约
  const groups = toProfiles(providerId, providerConfig)
  if (groups.length === 0) return missingProvider(providerId)
  // 模型引用须在任一协议组的消毒后模型列表内：toProfiles 会剔除非法条目（缺 id/重复 id），
  // 只查原始 providerConfig.models 会让被剔除的模型放行到请求阶段才以英文错误失败
  if (!groups.some(group => (group.profile.models ?? []).some(model => model.id === modelId))) {
    return `模型 ${modelId} 未在供应商 ${providerId} 的模型列表中配置`
  }
  return null
}

/**
 * 设置页「测试连接」：对单个已保存模型发起一次最小对话请求。
 *
 * 走与正式对话相同的挂载路径（models.json → pi-ai profile → llm.stream），验证的是
 * **模型本身**能否完成一次请求，而不是只拉取 /models 清单。不建会话、不落历史、不带工具；
 * 单次调用超时/失败抛中文原因，由 IPC 层汇总成测试结果。
 *
 * 供应商停用时直接拒绝（运行时按 enabled=false 不挂载该供应商，测试请求必然无路由）。
 * 返回模型产出的文本；模型只产出思考/空文本但请求正常完成也算通过（能力已连通）。
 */
export async function testModelConnection(agentDir: string, providerId: string, modelId: string): Promise<string> {
  const providers = await loadProviderConfigs(agentDir)
  const provider = providers.get(providerId)
  if (!provider) throw new Error('供应商不存在')
  if (provider.enabled === false) throw new Error('供应商已停用，启用后再测试')
  const prefix = `${providerId}:`
  const bareModelId = modelId.startsWith(prefix) ? modelId.slice(prefix.length) : modelId
  if (!bareModelId) throw new Error('模型 ID 无效')
  const routeError = checkProviderRoute(providerId, provider, bareModelId, id => `供应商不存在：${id}`)
  if (routeError) throw new Error(routeError)
  // 常驻运行时可能落后于磁盘（设置页刚保存模型/换 Key）：测试前按最新配置热重挂，
  // 否则测到的可能是上一次挂载的供应商层（新模型查不到 → 误报失败）
  const apiKeys = await loadRuntimeApiKeys(agentDir)
  const runtime = await getDshRuntime(agentDir)
  if (runtime.mountedConfigFingerprint() !== providerConfigFingerprint(providers, apiKeys)) {
    await runtime.reloadProviders()
  }
  const requestProvider = profileKeyForRoute(providers, providerId, bareModelId)
  const { prompt, maxTokens, timeoutMs } = C().settings.modelTest
  let finish: { kind: string; failure?: { message?: string } } | undefined
  let text = ''
  try {
    const stream = runtime.core.llm.stream({
      provider: requestProvider,
      model: bareModelId,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      maxTokens,
      signal: AbortSignal.timeout(timeoutMs),
    })
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'finish') finish = chunk.reason as { kind: string; failure?: { message?: string } }
    }
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') throw new Error(`模型测试超时（${timeoutMs} ms）`)
    throw new Error(`模型测试失败：${describeError(error)}`)
  }
  if (finish?.kind === 'error' || finish?.kind === 'aborted') {
    const detail = finish.failure?.message?.trim()
    throw new Error(`模型测试失败：${detail || (finish.kind === 'aborted' ? '请求被中止' : '供应商返回错误')}`)
  }
  return text
}

/** 目录供应商附加环境值收集（provider.env → 环境名映射；仅目录条目与字符串值参与）。
 *  dsh 桥 authContextFrom 先经凭据缝按 credentialRef(envName) 解析，再回退启动环境快照——
 *  这里登记的值即 pi-ai 目录 provider 自行发现的环境变量（CLOUDFLARE_ACCOUNT_ID 等）。 */
export function collectCatalogEnvValues(providers: Map<string, ProviderConfig>): Map<string, string> {
  const values = new Map<string, string>()
  for (const provider of providers.values()) {
    if (provider.catalog !== true || !isRecord(provider.env)) continue
    for (const [name, value] of Object.entries(provider.env)) {
      if (!name || typeof value !== 'string' || !value) continue
      values.set(name, value)
    }
  }
  return values
}

/** InkMind 凭据服务：local/auth.json（safeStorage 加密）→ dsh credentials seam；
 *  目录附加环境值（非密钥）按环境名登记，供目录 provider 的 ambient 发现解析。
 *  导出供单测直接构造（引用推导与解析分流两条纯逻辑不必经整套引导）。 */
export class InkMindCredentialProvider extends dshCredentials.CredentialProvider {
  private apiKeys = new Map<string, string>()
  private envRefs = new Map<string, string>()

  update(apiKeys: Map<string, string>, envValues: Map<string, string> = new Map()): void {
    this.apiKeys = apiKeys
    const refs = new Map<string, string>()
    for (const [name, value] of envValues) {
      if (typeof name !== 'string' || !name || typeof value !== 'string' || !value) continue
      refs.set(credentialRefFor(name), value)
    }
    this.envRefs = refs
  }

  override async resolve(ref: string): Promise<{ value: string; source: string } | undefined> {
    for (const [providerId, key] of this.apiKeys) {
      if (credentialRefFor(providerId) === ref) return { value: key, source: 'inkmind-auth' }
    }
    const envValue = this.envRefs.get(ref)
    if (envValue !== undefined) return { value: envValue, source: 'inkmind-catalog-env' }
    return undefined
  }

  override async describe(ref: string): Promise<{ configured: boolean; writable: false }> {
    const configured = [...this.apiKeys.keys()].some(id => credentialRefFor(id) === ref) || this.envRefs.has(ref)
    return { configured, writable: false }
  }

  override async set(): Promise<void> { throw new Error('InkMind 凭据源只读，请通过设置界面更新 API Key') }
  override async unset(): Promise<void> { throw new Error('InkMind 凭据源只读，请通过设置界面更新 API Key') }
  override async readRecord(): Promise<undefined> { return undefined }
  override async describeRecord(): Promise<{ configured: false; writable: false }> { return { configured: false, writable: false } }
  override async listRecords(): Promise<readonly []> { return [] }
  override async modifyRecord(_key: never, mutate: (current: undefined) => Promise<undefined>): Promise<undefined> { return mutate(undefined) }
  override async deleteRecord(): Promise<void> { /* no stored records */ }
}

/**
 * 引导 dsh 运行时（幂等；agentDir 变化时重建 pi-ai 供应商层）。
 * 主进程首次对话时调用，之后常驻直到应用退出。
 * 导出供单测对当前代运行时直接调 dispose（钉住代数守卫真分支契约）。
 */
/** 上次引导时的插件集合指纹（目录增删/入口变化即重引导；空 = 无插件） */
let mountedPluginFingerprint = ''
/** 在途引导的目标指纹：引导完成前 mountedPluginFingerprint 还是上一代的值，
 *  不记录在途目标会让同指纹的并发调用各自再起一棵树（boot storm：多棵 harness 同时挂载、
 *  抢同一插件数据目录与转发端口，先收尾的那棵还会删掉共享宿主桥）。 */
let bootingPluginFingerprint: string | null = null

export function getDshRuntime(agentDir: string): Promise<DshRuntime> {
  if (runtimePromise && currentAgentDir === agentDir) {
    const cached = runtimePromise
    return pluginSetFingerprint()
      .then(fingerprint => {
        // 引导在途：cached 是进入 .then 之前的快照，可能正被 rebootstrap 销毁；
        // 一律复用当前在途的新引导（booting 非空即意味着 runtimePromise 已被替换为新代）。
        if (bootingPluginFingerprint !== null) return runtimePromise!
        if (fingerprint === mountedPluginFingerprint) return cached
        writeLog('info', 'agent', `plugin_set_changed rebuild (${mountedPluginFingerprint || '空'} → ${fingerprint || '空'})`)
        return rebootstrap(agentDir, fingerprint)
      }, () => cached)
  }
  return pluginSetFingerprint()
    .catch(() => undefined)
    .then(fingerprint => {
      // 首次引导的并发窗口：两个调用都看到 runtimePromise=null，先到的已同步进入 rebootstrap；
      // 后到的必须复用同一在途树，不能再起一棵（多棵树会抢插件数据目录与转发端口）。
      if (runtimePromise && currentAgentDir === agentDir && fingerprint === bootingPluginFingerprint) {
        return runtimePromise
      }
      return rebootstrap(agentDir, fingerprint)
    })
}

/** 工作空间迁移：收口当前目录的常驻运行时（不预先引导新目录）。
 *  运行时的 DSH_HOME、插件数据目录与 MCP 子进程都绑定旧工作空间根；
 *  迁移只改配置不重建运行时，会让旧目录中的后台任务继续运行。
 *  这里摘掉模块引用并 dispose 当前代：dispose 的代际守卫与常规重引导同一语义，下一次 getDshRuntime 按新根重建。 */
export async function releaseDshRuntimeForWorkspaceChange(): Promise<void> {
  const pending = runtimePromise
  // 先推进代际：旧代 dispose 在 await 期间若新代已开始引导，旧代不得把新代的共享态
  // （内置工具注册、web fiber 宿主、运行时缓存）误拆或清空。
  runtimeGeneration += 1
  // 先摘引用再 await dispose：迁移窗口内任何 peek/调用都不得命中旧根运行时
  liveRuntime = null
  runtimePromise = null
  currentAgentDir = null
  bootingPluginFingerprint = null
  if (!pending) return
  try {
    const runtime = await pending
    await runtime.dispose()
  } catch {
    // 引导失败 / 已 dispose：迁移已成功，旧运行时的收口失败只影响资源释放，不阻断切换
  }
}

/** 插件目录变更后的运行时重建入口（供应用启动处的目录监听调用）：
 *  已驻留运行时才重建（未引导时不提前引导——插件变更不该替用户触发首次引导）；
 *  失败只留痕：下一次会话创建会再走常规引导路径。 */
export async function rebuildRuntimeForPlugins(): Promise<void> {
  const agentDir = currentAgentDir
  if (!runtimePromise || !agentDir) return
  try {
    const fingerprint = await pluginSetFingerprint().catch(() => '')
    // 同一指纹的引导已在途：与 getDshRuntime 共用同一在途树，不得再起第二棵
    // （两棵树会抢插件数据目录与转发端口，先收尾的那棵还会删掉共享宿主桥）
    if (bootingPluginFingerprint !== null && bootingPluginFingerprint === fingerprint) {
      await runtimePromise.catch(() => undefined)
      return
    }
    await rebootstrap(agentDir, fingerprint)
    writeLog('info', 'agent', 'plugin_change_rebuilt')
  } catch (error) {
    logRuntimeError('[dsh-runtime] 插件变更后运行时重建失败', error)
  }
}

/** 强制重引导（agentDir 切换或插件集合变更共用）：旧运行时 dispose 后按新代重建 */
function rebootstrap(agentDir: string, pluginFingerprint?: string): Promise<DshRuntime> {
  if (runtimePromise) {
    // 工作空间迁移后目录变化：丢弃旧运行时重新引导
    void runtimePromise.then(rt => rt.dispose()).catch(() => undefined)
  }
  currentAgentDir = agentDir
  bootingPluginFingerprint = pluginFingerprint ?? null
  // 迁移窗口内旧运行时不得再被 peek 命中：liveRuntime 仍指向上一个 agentDir 的运行时
  // （旧代 dispose 受代际守卫保护不会清空它），而 currentAgentDir 已切到新目录——
  // 不清空会让 peekDshRuntime(新目录) 返回旧目录运行时（其 fiber 常已 dispose → listModels 抛错
  // → 生态目录回退空清单），正是 peek 契约要消除的跨工作空间首读分叉
  liveRuntime = null
  const generation = ++runtimeGeneration
  const p = bootstrap(agentDir, generation, pluginFingerprint)
  // 引导失败时清空缓存：故障（如配置损坏）修复后下次调用可重新引导，
  // 而非永久持有被拒绝的 promise 直到重启应用；调用方拿到的仍是同样的拒绝
  const tracked = p
    .then(runtime => {
      // 代际守卫：工作空间迁移窗口期旧代引导晚到时不得把已 dispose 的旧目录运行时
      // 写进模块级快照（peekDshRuntime 契约：agentDir 与当前代不符即 null）
      if (runtimePromise === tracked) liveRuntime = runtime
      return runtime
    })
    .catch(err => {
      if (runtimePromise === tracked) {
        runtimePromise = null
        currentAgentDir = null
        liveRuntime = null
      }
      // 失败后清空「在途指纹」：修复配置/插件后下一次调用必须重新比较并允许重引导
      if (generation === runtimeGeneration) bootingPluginFingerprint = null
      throw err
    })
  runtimePromise = tracked
  return tracked
}

/** 已驻留运行时只读快照（未引导/引导中/已 dispose 返回 null，不触发引导）：
 *  agentDir 与当前代不符（工作空间迁移窗口期）同口径返回 null，避免跨工作空间读到旧目录的适配器 */
export function peekDshRuntime(agentDir: string): DshRuntime | null {
  return liveRuntime !== null && currentAgentDir === agentDir ? liveRuntime : null
}

async function bootstrap(agentDir: string, generation: number, pluginFingerprint?: string): Promise<DshRuntime> {
  // 官方 profile 引导（工作空间内 profiles/desktop + inkmind.bundle 组合包，见 harness-profile）：
  // 组合与运行时构建全部发生在 inkmind-harness 条目插件的作用域内（bootstrapRuntime 即构建器）。
  // 整树释放句柄要等 boot 返回才可用，用晚绑定闭包交付给运行时 dispose 链；
  // 引导失败由 boot 内部释放已装配的树（含组合作用域），此处无需再清 Context。
  let disposeHarness: (() => Promise<void>) | null = null
  const booted = await bootHarnessTree<DshRuntime>({
    dshHome: dirname(agentDir),
    buildRuntime: hostCtx => bootstrapRuntime(
      hostCtx,
      agentDir,
      generation,
      async () => { await disposeHarness?.() },
    ),
  })
  disposeHarness = booted.dispose
  // 记录本次引导的插件集合指纹：目录变更时 getDshRuntime 据此判定需要重引导。
  // 传入了目标指纹就用它（与在途判定同源）；未传（其它内部调用）现取一次。
  if (generation === runtimeGeneration) {
    mountedPluginFingerprint = pluginFingerprint ?? await pluginSetFingerprint().catch(() => '')
    bootingPluginFingerprint = null
  }
  return booted.runtime
}

/** coreReady 加超时兜底：超时抛中文错误进入 bootstrapRuntime 的失败路径
 *  （外层 catch 负责注销已注册工具并 dispose fiber）；成功/失败均清理定时器。
 *  超时上限来自 constants.json dsh.coreReadyTimeoutMs（dsh 插件版本不匹配导致 inject 失败时
 *  apply 永不执行，coreReady 恒挂起——无超时会让首次会话引导静默卡死） */
function awaitCoreReady(coreReady: Promise<DshRuntime['core']>, timeoutMs: number): Promise<DshRuntime['core']> {
  const { promise, resolve, reject } = Promise.withResolvers<DshRuntime['core']>()
  const timer = setTimeout(() => reject(new Error(`等待 dsh 核心服务就绪超时（${timeoutMs}ms），请重启应用重试`)), timeoutMs)
  coreReady.then(
    core => { clearTimeout(timer); resolve(core) },
    (err: unknown) => { clearTimeout(timer); reject(err) },
  )
  return promise
}

/**
 * 平台系统命令工具族选择（纯函数，引导装配与单测共用）：Windows = 官方 PowerShell
 * 执行器 + pwsh 工具；其余平台 = 官方 Bash 执行器 + bash 工具。执行器提供 ctx.shell
 * 服务，工具是其模型侧消费方（官方包固定工具名，故工具名随平台）。
 */
export function shellToolPlugins(platform: NodeJS.Platform): { executor: unknown; tool: unknown } {
  return platform === 'win32'
    ? { executor: dshPwshLocal, tool: dshToolPwsh }
    : { executor: dshBashLocal, tool: dshToolBash }
}

async function bootstrapRuntime(ctx: Context, agentDir: string, generation: number, disposeHarness: () => Promise<void>): Promise<DshRuntime> {

  // ---------------------------------------------------------------------------
  // 环境隔离（独立软件要求）：空启动环境快照由 harness 引导钩子（harness-profile 的
  // prepare：条目装载前 provide）提供——dsh-launch-environment 不会把 process.env 当
  // 可信层，ambient 凭据发现（OPENAI_API_KEY 等）永远 miss，凭据只能来自 InkMind 自己的
  // InkMindCredentialProvider（local/auth.json + safeStorage）。
  // ---------------------------------------------------------------------------

  // as never：dsh 子包以命名空间导入（default 与命名导出双形状），与 cordis ctx.plugin
  // 的 Plugin 形参类型无重叠；运行期恒为解析出 .default 的合法插件对象（见下一行）
  const mount = (plugin: unknown, config?: unknown) => {
    const resolved = (plugin as { default?: unknown } | null)?.default ?? plugin
    return ctx.plugin(resolved as never, config as never) as Fiber
  }
  mount(dshSessionStore)
  mount(dshSessionDataPersisted)
  // dsh 的 agent-loop / tool-subagent / agent-instructions / subagent 均注入 sessionProjections，
  // 注册表由 dsh-session-projection 提供，缺失时这些插件永不 apply（agents.create 报 no agent factory）
  mount(dshSessionProjection)
  mount(dshLlm)
  mount(dshPrompt, { includeHarnessIdentity: false })
  mount(dshTools)
  mount(dshToolRegistryNative)
  // 官方文件工具套件（read / write / edit；read_image 仅在 attachments 挂载时注册）：
  // 工具代码不落本仓，宿主策略（读范围执法、写执法链、正文改道、直写车道）由
  // InkMindFileSystem 提供方在 fs 契约方法内执行；读取上限取自出厂常量
  mount(dshToolFs, {
    readLimit: C().limits.readLimit,
    readMaxLineLength: C().limits.readMaxLineLength,
    readMaxBytes: C().limits.readMaxBytes,
    readStreamMinSize: C().limits.readStreamMinSize,
  })
  // 模型传入超过 readLimit 的正整数 limit 时钳到出厂上限（官方 read 注册完成后经 tools/change 就地包装）
  installReadToolLimitClamp(ctx)
  // 工具分发前把调用方身份登记到 fs 调用上下文桥（提供方方法签名不带 actor；
  // guard 是同义的第一道登记，本挂钩覆盖信号被超时策略包装替换的形态）
  ctx.on('tools/execute', (exec, next) => {
    rememberCallIdentity(exec?.signal, getAgentIdentity(exec?.agent))
    return next()
  })
  // 官方工具调用超时策略：读取工具定义 timeoutMs 并将超时归一为 TOOL_TIMEOUT
  mount(dshToolCallTimeoutPolicy)
  mount(dshAgent)
  mount(dshAgentLoop, { agents: [] })
  mount(dshSubagent)
  mount(dshSubagentSpawn, { providerName: 'spawn' })
  mount(dshSubagentFork, { providerName: 'fork' })
  // 官方 dsh-tool-subagent：前台 one-shot，子代理不再由 InkMind 自建运行器驱动。
  // maxDepth 经 constants（dsh.subagent.maxDepth）放开多层嵌套（A→B→C）；子代理保留
  // subagent/fork 工具由 maxDepth 封顶递归，不再用 toolFilter 一刀切禁绝。
  const subagentTunables = C().dsh.subagent
  mount(dshToolSubagent, {
    provider: 'spawn',
    // spawn 工具名与 fork 同走常量（dsh.subagent.toolName）：只放 fork 放 spawn 会出现
    // 「fork 改得动、spawn 改不动」的半软半硬
    toolName: subagentTunables.toolName,
    enableRunInBackground: false,
    backgroundMode: subagentTunables.backgroundMode,
    maxDepth: subagentTunables.maxDepth,
    modelSelectionSettings: subagentTunables.modelSelectionSettings,
  })
  mount(dshToolSubagent, {
    provider: 'fork',
    toolName: subagentTunables.forkToolName,
    enableRunInBackground: false,
    backgroundMode: subagentTunables.backgroundMode,
    maxDepth: subagentTunables.maxDepth,
    modelSelectionSettings: subagentTunables.modelSelectionSettings,
  })

  // ---------------------------------------------------------------------------
  // 官方生态插件栈（dsh 0.2）：会话持久化 / 压缩 / 命令面 / 目标 /
  // 编排 / 后台任务 / 溢出 / 附件 / 子进程 / 技能 / web / 重试。全部 tunables 取自
  // defaults/constants.json 的 dsh 段（装配配置唯一常量真源），挂载顺序由 cordis
  // inject 依赖图解析，此处按语义分组书写。
  // ---------------------------------------------------------------------------
  const dshTunables = C().dsh

  // 设置面：dsh 0.2 起 ctx.settings 是 Config 表单服务（SettingsForms，按 Loader profile 条目寻址），
  // 官方文件提供方（dsh-settings-file）没有 0.2 版本，故此处不挂任何 settings 服务。本产品的用户设置
  // 真源仍是工作空间 .inkmind/settings.yaml（namespace → section），由 settings/runtime-settings.ts 的
  // 文件通道单点读写：MCP / 联网搜索 / 免密搜索覆盖段都在引导前后可用，无需 dsh 侧提供方。
  // 插件各自的 Config 由本文件装配时从该文件读出后传入（见 mountWebTools 与 MCP supervisor）。

  // 会话持久化（JSONL+zstd 事件溯源）：root 工作空间级，逐小说分离由后端 logPath
  // 按会话 cwd 编码承担（locate() 同口径）；resume 经 session-manager 的稳定 sessionId
  mount(dshSessionPersistenceJsonl, {
    root: join(agentDir, C().paths.sessionsDir),
    compression: dshTunables.sessionPersistence.compression,
  })

  // 上下文压缩：basic 引擎（CompactionEngine 子类，独占 'compaction' 服务名）+ 工具结果剪枝器。
  // dsh-compaction 只提供抽象基类（类型面），不得作为插件挂载：基类实例会占住
  // 'compaction' 服务名，使 ctx.compaction 缺失 compactNow（/compact 命令面报 not a function）
  // token 测量 seam：dsh-compaction-basic 的引擎依赖（缺挂则 basic fiber 永不装配，
  // ctx.compaction.compactNow 缺失使 /compact 命令面报错）
  mount(dshTokenMeter)
  const compactionConfigOf = async (): Promise<Record<string, unknown>> => {
    const tunables = C().dsh.compaction
    // 摘要目标（官方 summarizationProvider/Model 对）：工作空间设置优先于出厂常量；
    // 空对 = 跟随会话路由（官方默认），两项必须成对（getCompactionSummarizer 已归一非法形状）。
    // 读失败（settings.yaml 损坏）不得带崩运行时引导：回退出厂常量对并留痕
    let summarizer: { provider: string; model: string }
    try {
      summarizer = await getCompactionSummarizer()
    } catch (error) {
      writeLog('error', 'main', `[compaction] 摘要模型设置读取失败，按出厂常量装配：${describeError(error)}`)
      summarizer = {
        provider: tunables.summarizationProvider,
        model: tunables.summarizationModel,
      }
    }
    // 交给 dsh core 前按请求装配同一映射归一为运行时路由键：派生协议组
    //（如 opencode-go__anthropic-messages）只以派生键注册，原供应商 id 查不到适配器。
    // 映射失败只留痕并按原值下发：摘要失败只影响压缩辅助调用，不得带崩运行时引导
    try {
      if (summarizer.provider !== '' && summarizer.model !== '') {
        const providers = await loadProviderConfigs(agentDir)
        summarizer = {
          ...summarizer,
          provider: profileKeyForRoute(providers, summarizer.provider, summarizer.model),
        }
      }
    } catch (error) {
      writeLog('warn', 'main', `[compaction] 摘要模型路由映射失败，按原值下发：${describeError(error)}`)
    }
    // retainRatio 与 retainTokens 互斥（引擎强校验，两者同在下发直接抛错使 compaction fiber 装配失败）：
    // retainRatio 非 null 时摘除 retainTokens；retainRatio 为 null 时整键省略（引擎把 null 当非法取值）
    const config: Record<string, unknown> = {
      auto: tunables.auto,
      thresholdRatio: tunables.thresholdRatio,
      headroomTokens: tunables.headroomTokens,
      retainTokens: tunables.retainTokens,
      summarizationProvider: summarizer.provider,
      summarizationModel: summarizer.model,
      maxTokens: tunables.maxTokens,
      compactionRetries: tunables.compactionRetries,
      maxOverflowRetries: tunables.maxOverflowRetries,
      modelPolicies: tunables.modelPolicies,
    }
    if (tunables.retainRatio !== null) {
      delete config.retainTokens
      config.retainRatio = tunables.retainRatio
    }
    return config
  }
  const compactionFiber = mount(dshCompactionBasic, await compactionConfigOf())
  mount(dshCompactionPruner, {
    thresholdChars: dshTunables.compaction.prunerThresholdChars,
    headChars: dshTunables.compaction.prunerHeadChars,
    tailChars: dshTunables.compaction.prunerTailChars,
  })
  // 图片省略执行器（官方基础组合默认挂载）：路由对历史图片报 IMAGE_OFFLOAD_REQUIRED 时，
  // 把最早的图片永久换成占位文本（注明附件只读路径）后重试——不吃提供方重试预算，
  // 选择随会话日志持久化（后续切换路由/恢复/回放都保留）。无配置项。
  mount(dshCompactionImageOffload)

  // 命令面：/compact 斜杠命令
  mount(dshCommands)
  mount(dshCommandCompact)

  // ---------------------------------------------------------------------------
  // 官方 workflow 编排栈（模型侧 workflow 工具 + 工作流执行引擎）：
  //   sandbox-policy（策略真源）→ sandbox-local（平台隔离提供方：win ACL / mac seatbelt / linux bwrap）
  //   → ptc-runtime-node（Node 进程执行体）→ workflow-ptc（引擎，占 'workflowEngine'）
  //   → tool-workflow（模型侧工具）。dsh-workflow 是抽象 seam 不得挂载（基类占服务名）。
  // Node 可执行文件经 resolveNodeExecutable 解析：PTC 子进程环境显式剥离
  // ELECTRON_RUN_AS_NODE，electron.exe 不能被当作 Node 用（见 node-executable.ts 头注）。
  // 解析不到（无 Node 可用）时整栈跳过并留痕：workflow 工具不可用，其余能力不受影响。
  // ---------------------------------------------------------------------------
  // 沙箱模式缺省 danger-full-access（constants `dsh.sandbox.defaultMode`）：编排脚本进程与宿主应用同权
  // （被委派的子代理本就持有这些权限，再包一层进程隔离收益边际），而平台隔离器（Windows ACL / Linux bwrap）
  // 在缺权限或探测失败时 fail-closed 会直接废掉 workflow 工具。需要强隔离就改该常量（策略服务已常驻，切换即生效）。
  // 整栈一个 try：任一环节失败（沙箱提供方探测不过 / 插件版本不匹配 / Node 缺失）
  // 只下线 workflow 能力并留痕，绝不让它把整个运行时引导带崩——对话、文件、工作流之外的
  // 全部能力与该栈无关。
  const workflowTunables = dshTunables.workflow
  const nodeExecutable = resolveNodeExecutable()
  // ---------------------------------------------------------------------------
  // 文件沙箱策略服务（沙箱轴的真源，四档权限模式的一半靠它落地）：
  //   独立 try：它是一个可选增强——挂载失败（插件版本不匹配等）只离线沙箱档位，
  //   **绝不**把整个运行时带崩。挂载失败时 InkMindFileSystem 不会声明 sandboxMode
  //   （见其 getter 的 fail-closed 处理），所以失败面是「档位不生效」而不是「应用起不来」。
  //   部署默认取 danger-full-access：既有行为不变（写入限制仍由宿主围栏承担），
  //   逐会话档位由权限模式切换经 `sandbox/mode` 事件写进会话日志、resolve 时折叠。
  // ---------------------------------------------------------------------------
  try {
    mount(dshSandboxPolicy, { mode: dshTunables.sandbox.defaultMode })
    // 自定义落盘工具（章节事务族 / 出图）不经官方 fs 契约，必须显式拿到同一个策略服务，
    // 否则「仅可查看」只挡住官方 write/edit，正文与封面照样落盘。登记 ctx 而非服务实例：
    // `sandboxPolicy` 带 inject，挂载这一刻尚未就绪，取用方逐次现取。
    attachSandboxRuntimeContext(ctx)
  } catch (error) {
    logRuntimeError('[dsh-runtime] 文件沙箱策略挂载失败（已降级：权限模式的沙箱轴不生效）', error)
  }
  // 打包态必须把 PTC 工作进程入口指到 asar 外的真实文件：Node 子进程没有 asar 补丁，
  // 缺省 `import.meta.url` 落在 app.asar 内时启动即 MODULE_NOT_FOUND（编排整条失败）。
  // 开发态返回 null，交给官方缺省解析（node_modules 真实文件）。
  const ptcBootstrapPath = resolvePtcBootstrapPath()
  // 打包态（有 resourcesPath 且非 defaultApp）却找不到解包入口：产物会以 worker-exit 失败，
  // 这条 warn 是打包链路之外唯一能在运行日志里定位「asarUnpack 漏配」的线索。
  if (!process.defaultApp && (process as { resourcesPath?: string }).resourcesPath && !ptcBootstrapPath) {
    writeLog('warn', 'agent', 'ptc_bootstrap_unpacked_missing: 打包产物未找到 app.asar.unpacked 下的 PTC process.js，工作流会在 worker-exit 阶段失败（检查 electron-builder.yml 的 asarUnpack）')
  }
  if (!nodeExecutable) {
    writeLog('warn', 'agent', 'workflow_stack_skipped: 未找到可用 Node 可执行文件，workflow 工具与工作流引擎不可用')
  } else {
    try {
      // 策略服务已在上方常驻挂载（沙箱轴共用），这里只补进程隔离提供方与编排栈
      mount(LocalSandbox, {})
      mount(dshPtcRuntimeNode, {
        nodeExecutable,
        ...(ptcBootstrapPath ? { bootstrapPath: ptcBootstrapPath } : {}),
        timeoutMs: workflowTunables.ptcTimeoutMs,
        maxTimeoutMs: workflowTunables.ptcMaxTimeoutMs,
        maxOutputBytes: workflowTunables.ptcMaxOutputBytes,
        maxOldGenerationSizeMb: workflowTunables.ptcMaxOldGenerationSizeMb,
        maxMessageBytes: workflowTunables.ptcMaxMessageBytes,
        maxPendingCalls: workflowTunables.ptcMaxPendingCalls,
        graceMs: workflowTunables.ptcGraceMs,
      })
      mount(dshWorkflowPtc, {
        maxConcurrentAgents: workflowTunables.maxConcurrentAgents,
        maxTotalAgents: workflowTunables.maxTotalAgents,
        maxItemsPerCall: workflowTunables.maxItemsPerCall,
        syncTimeoutMs: workflowTunables.syncTimeoutMs,
      })
      // 模型侧工具恒挂载：可见性与可用性完全交给代理工具绑定表（勾选即用、未勾选即隐藏，
      // 与其它工具同一把尺）。官方 dsh-tool-workflow 挂载时向全部会话注册 `tool:<工具名>`
      // 系统提示段，未绑定该工具的代理由 mountAgentWorkflowHint 在会话作用域用空段遮蔽——
      // 作用域内同名段遮蔽是官方 systemPrompt 语义，工具面与提示面因此严格同面，
      // 不再需要独立设置开关（历史「实测回归」由遮蔽机制消除）。
      mount(dshToolWorkflow, {
        toolName: workflowTunables.toolName,
        maxResultChars: workflowTunables.maxResultChars,
        enableRunInBackground: workflowTunables.enableRunInBackground,
      })
      writeLog('info', 'agent', `workflow_tool_mounted name=${workflowTunables.toolName}`)
      writeLog('info', 'agent', `workflow_stack_mounted engine=on node=${nodeExecutable} bootstrap=${ptcBootstrapPath ?? 'default'}`)
    } catch (error) {
      logRuntimeError('[dsh-runtime] workflow 编排栈挂载失败（已降级：workflow 工具与工作流引擎不可用）', error)
    }
  }

  // 后台任务：本地注册表
  // dsh-jobs 抽象 seam 不得挂载（seam 自报抽象错误）：LocalJobRegistry 独占 'jobs'
  mount(dshJobsLocal, { maxConcurrentJobsPerOwner: dshTunables.jobs.maxConcurrentJobsPerOwner })

  // 超大结果溢出：本地存储 + 内联字节策略
  // dsh-spill 抽象 seam 不得挂载：基类占住 'spillStore' 服务名使 LocalSpillStore FAILED
  mount(dshSpillLocal, {
    root: join(agentDir, C().paths.spillDir),
    cleanupPeriodDays: dshTunables.spill.cleanupPeriodDays,
  })
  mount(dshSpillPolicy, { maxInlineTokens: dshTunables.spill.maxInlineTokens })

  // 附件内容寻址存储（图片消息）：dshHome 下 attachments/v1
  mount(dshAttachmentLocal, { dshHome: dirname(agentDir) })

  // 子进程抽象（技能脚本等沙箱执行底座）
  // dsh-subprocess 抽象 seam 不得挂载：LocalSubprocessRuntime 已在根 ctx 注册 'subprocess'
  // Electron 主进程的 process.execPath 是 electron.exe，而官方 runner 以 [execPath, runner.js]
  // 拉起子进程：不带 ELECTRON_RUN_AS_NODE 时子进程会被当作新的 Electron 应用启动而不是执行
  // runner，句柄永不收口（真实模型验收实测 pwsh 工具调用卡死 20 分钟、执行器超时也救不回）。
  // 该变量只在 spawn 的同步窗口内设置（electron-subprocess-runtime.ts）：常驻主进程环境会让
  // Chromium 惰性拉起的 utility 子进程（打印合成器）继承它并以 exit 9 崩溃，printToPDF 永不返回。
  new ElectronSubprocessRuntime(ctx)

  // 系统命令工具族（官方 shell 栈）：dsh-shell 抽象 seam 不得挂载（基类占住 'shell'
  // 服务名）——按平台挂具体执行器，executor 经 ctx.subprocess 管理进程（输出预算、
  // 溢写、进程组终止），dsh-shell-env 提供每次调用的受管 DSH_* 环境，官方工具是模型侧
  // 消费方。工具名随平台（Windows=pwsh / 其余=bash），出厂绑定表平台双名并存，运行期
  // 与注册表求交自动取本平台那个；后台任务控制族未挂载故关闭 run_in_background。
  const shellTunables = C().shell
  const shellPlugins = shellToolPlugins(process.platform)
  mount(dshShellEnv, { dshHome: dirname(agentDir) })
  mount(shellPlugins.executor, {
    timeoutMs: shellTunables.timeoutMs,
    maxTimeoutMs: shellTunables.maxTimeoutMs,
    maxOutputBytes: shellTunables.maxOutputBytes,
    maxSpillBytes: shellTunables.maxSpillBytes,
    graceMs: shellTunables.graceMs,
  })
  mount(shellPlugins.tool, { enableRunInBackground: shellTunables.runInBackground })

  // 技能栈：官方注册表 + InkMind 提供方（按代理绑定的可见性过滤）+ skill 工具
  mount(dshSkill)
  ctx.plugin({
    name: 'inkmind-skill-provider',
    inject: ['skills'],
    apply(core: { skills: { registerProvider(create: (control: { invalidate(): void }) => unknown): unknown } }) {
      core.skills.registerProvider(createInkMindSkillProvider)
    },
  })
  // 绑定/安装/卸载变更 → 官方注册表目录缓存失效（模型下一轮即见新目录）；本地引用供引导
  // 失败路径按代际守卫退订（模块级引用可能被新代覆盖，盲退订会拆新代订阅）
  let skillSub: (() => void) | null = null
  skillSub = onSkillsChanged(() => invalidateSkillCatalog())
  skillsChangeUnsubscribe = skillSub
  mount(dshToolSkill, { catalogDescriptionMaxLength: dshTunables.skillCatalog.descriptionMaxLength })

  // 官方问答栈（interaction 组）：dsh-user-questions 提供 ctx.userQuestions seam，
  // dsh-tool-ask-user 注册模型侧 ask_user_question 工具（暂停等待人类作答后作为普通
  // 工具结果回到回合）。InkMind answerer（user-questions-host）把提问按代理身份路由到
  // 归属窗口的对话流问答卡；作答经 AGENT_QUESTION_ANSWER 回填。工具可见性由代理的
  // 工具绑定清单管辖（绑定表 × 本次运行注册表求交 + setup 的 collectSessionDeniedTools
  // 合流门控）；子代理经官方 seam 的 DELEGATED_CALLER 守卫天然拒绝（提问只对根会话合法），
  // 无需身份桥特判
  mount(dshUserQuestions)
  attachUserQuestionsAnswerer(ctx)
  mount(dshToolAskUser)

  // 官方审批 seam（@deepseek-ai/dsh-user-approval）：policy 恒为 ask——auto/manual 的差异
  // 由宿主应答者与派发前闸门实现（manual 注入 ask、auto 不注入；无人值守会话豁免），
  // 官方服务负责一次性授权词汇、会话日志审计与 abort 收口。
  mount(dshUserApproval, { policy: 'ask' })
  attachApprovalAnswerer(ctx)
  // `auto`（自动审查）档需要「与当前代理同一模型」做一次性审查。路由**逐次现算**：
  // 读当前 model-bindings.json（与建会话同源 resolveAgentModelCall），用户换模型/换绑定后
  // 审查立刻跟随；解析不出即 fail-closed 转人工（绝不猜一个模型）。不能在引导期缓存快照：
  // 首次引导可能早于绑定播种，快照会让 auto 档静默退化成一律转人工。
  attachReviewRouteResolver(resolveReviewRouteForAgent.bind(null, agentDir))

  // LLM 重试策略层（供应商级 retryPolicy 生效）
  mount(dshLlmRetry)

  // ---------------------------------------------------------------------------
  // dsh 官方插件目录（<dsh 主目录>/plugins）：放进去的插件在此统一挂载。
  // 单插件失败隔离（坏插件不废运行时）；集合指纹参与运行时缓存键，
  // 变更即重引导（见 getDshRuntime 的 fingerprint 比对）。
  // ---------------------------------------------------------------------------
  const plugins = await loadPlugins()
  for (const item of plugins) {
    try {
      mount(item.plugin)
      writeLog('info', 'agent', `plugin_mounted name=${item.name}`)
    } catch (error) {
      logRuntimeError(`[dsh-runtime] 插件挂载失败（已跳过） name=${item.name}`, error)
    }
  }
  if (plugins.length === 0) {
    writeLog('info', 'agent', 'plugin_none (插件目录为空或均不可装载)')
  }

  // web 工具栈（tool-web + fetch 传输 + 搜索后端）按联网搜索设置动态挂载，见 mountWebTools

  // ---------------------------------------------------------------------------
  // 官方 AGENTS.md 指令插件（@deepseek-ai/dsh-agent-instructions）：
  // 代理指令固定读 dshHome/AGENTS.md（= 工作空间根，设置页「代理指令」维护；历史全局层
  // 已并入工作空间，不再存在独立全局来源）；项目指令从 session cwd 向上找 projectRootMarkers
  // 定位根（小说目录无 .git，以 .inkmind 为标记），基线以持久 user 角色 <system-reminder>
  // 消息注入首轮请求，模板内明示「更具体的指令优先于更宽泛的指令」。嵌套目录 AGENTS.md
  // 动态发现依赖工具名 read/write/edit 且参数名 file_path——官方 dsh-tool-fs 工具
  // （本运行时的 read/write/edit）参数即为 file_path，插件的 touch 检测
  // （FILE_TOUCH_TOOL_NAMES + filePathFromExecution）直接命中，嵌套发现与变更刷新随之生效。
  // 插件读文件走可选 ctx.fs，挂载 InkMindFileSystem 提供方后生效（非工具调用无 actor，
  // 提供方按系统调用原样委派本机后端）。
  // ---------------------------------------------------------------------------
  mount(InkMindFileSystem)
  // dsh 0.3：会话工作目录服务（fs + sessionProjections）是 subagent/agent-instructions/fs 工具等
  // 多个插件的 inject 依赖；未挂载时这些插件永不激活，核心桥等待超时。
  mount(dshWorkingDirectory)
  const instructionTunables = C().agentInstructions
  mount(dshAgentInstructions, {
    dshHome: dirname(agentDir),
    projectRootMarkers: [INKMIND_DIR],
    maxBytes: instructionTunables.maxBytes,
    maxSourceBytes: instructionTunables.maxSourceBytes,
  })
  console.info('[dsh-runtime] AGENTS.md 指令插件已挂载:', { dshHome: dirname(agentDir), ...instructionTunables })

  // CredentialProvider extends Service：构造器已向 ctx 注册 'credentials' 服务，
  // 不得再作为 plugin mount（ctx.plugin 只接受函数或含 apply 的对象）。
  const credentials = new InkMindCredentialProvider(ctx)

  // InkMind 注册文件工具；subagent/MCP/技能/web 工具全部由官方插件直注 registry。
  let disposeTools: (() => void) | undefined
  let piAiFiber: Fiber | undefined
  let deepseekFiber: Fiber | undefined

  /** provider fiber 必须完成 apply/config 校验后才算挂载成功：启动失败即拆除并上抛。
   *  刻意不调 fiber.update：官方 Loader 树下 active fiber 的 update 会重启整条 fiber
   *  （apply 重跑），造成不必要的二次装配；cordis 在 fiber 启动前按 static Config 校验配置，失败由
   *  fiber.await() 收口（fail-closed 语义与 update 校验等价）。 */
  const mountProviderReady = async (plugin: unknown, config?: unknown): Promise<Fiber> => {
    const resolved = (plugin as { default?: unknown } | null)?.default ?? plugin
    const fiber = ctx.plugin(resolved as never, config as never) as Fiber
    try {
      // await 等待异步 apply 完成并重抛启动错误；单测替身可能未实现，故可选调用兼容形状。
      const settle = (fiber as { await?: () => Promise<unknown> }).await
      if (settle) await settle.call(fiber)
      return fiber
    } catch (error) {
      await fiber.dispose().catch(disposeError => {
        logRuntimeError('[dsh-runtime] provider 失败回滚拆除异常', disposeError)
      })
      throw error
    }
  }

  // 桥接插件：等全部核心服务可用后 resolve（避免在服务未就绪时读取 ctx.llm 等）
  let resolveCore: (core: DshRuntime['core']) => void
  const coreReady = new Promise<DshRuntime['core']>(resolve => { resolveCore = resolve })
  /** 提示词变量字面量化监听（最外层 waterfall：等全部贡献方装配完再扫最终 assembly） */
  let disposePromptLiteral: (() => void) | undefined
  ctx.plugin({
    name: 'inkmind-bridge',
    inject: ['llm', 'sessions', 'agents', 'tools', 'systemPrompt', 'subagents'],
    apply(host: DshRuntime['core']) {
      disposePromptLiteral = ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
        const finalAssembly = await next()
        literalizePromptVariables(finalAssembly)
        return finalAssembly
      })
      disposeTools = registerInkMindGlobalTools({
        tools: {
          register: host.tools.register.bind(host.tools),
          guard: (guard: (exec: import('@deepseek-ai/dsh-tools').ToolExecution) => string | undefined) =>
            host.tools.guard(guard as never),
        },
      })
      resolveCore(host)
    },
  })

  /** MCP supervisor 代际号（attach 后同步捕获；引导失败路径回传 dispose 识别过期调用方） */
  let mcpGeneration: number | undefined
  /** 本代内置工具附件句柄：dispose 只拆自己这代，新代已接管则 no-op */
  let builtinAttachment: BuiltinToolsAttachment | undefined
  try {
    const core = await awaitCoreReady(coreReady, C().dsh.coreReadyTimeoutMs)

    /** 当前已挂载供应商层的配置指纹：与磁盘一致时跳过重挂，避免每次会话都 dispose/重建 pi-ai 层 */
    let mountedFingerprint = ''
    /** 并发重载串行化链：避免两次重挂交错 dispose 导致已挂载 fiber 泄漏
     *  （串行队列共享件 createSerialQueue 单一实现） */
    const reloadProvidersQueue = createSerialQueue()
    const syncProviders = async (): Promise<void> => {
      const [providers, apiKeys] = await Promise.all([
        loadProviderConfigs(agentDir),
        loadRuntimeApiKeys(agentDir),
      ])
      const fingerprint = providerConfigFingerprint(providers, apiKeys)
      if (fingerprint === mountedFingerprint) return
      const profiles: Record<string, DshProviderProfile> = {}
      let deepseekConfig: Record<string, unknown> | undefined
      for (const [providerId, provider] of providers) {
        // 停用供应商不挂载（models.json enabled=false，缺省启用）：配置原样保留，
        // 重新启用即随下一次指纹重挂恢复；模型不出现在挂载层，绑定引用由会话门按停用文案拒绝
        if (provider.enabled === false) continue
        // deepseek-native 条目转官方适配器配置（models.json 可手工改坏：损坏条目跳过该适配器，
        // 其余供应商照常挂载，与 pi-ai profile 层的单条目剔除同口径）
        if (provider.api === DEEPSEEK_NATIVE_API) {
          const cfg = toDeepseekConfig(providerId, provider)
          if (cfg) deepseekConfig = cfg
          continue
        }
        // 同供应商多协议：按生效协议拆成多个 pi-ai profile 挂载（pi-ai 协议粒度 = 路由键粒度；
        // 供应商级协议组沿用供应商 id，其余组挂派生键，请求装配经 profileKeyForRoute 映射）；
        // hasKey 决定目录路由是否写 apiKeyEnv：Key 已配置走显式引用，未配置留给 OAuth/云凭据链/ADC
        for (const group of toProfiles(providerId, provider, apiKeys.has(providerId))) {
          // 派生键与既有供应商 id 撞键：真实供应商条目优先，跳过该组并留痕；
          // 受影响模型在 checkProviderRoute 门侧中文报错，不会静默走错线
          if (group.key !== providerId && (providers.has(group.key) || Object.hasOwn(profiles, group.key))) {
            console.warn('[dsh-runtime] 协议分组路由键与既有供应商 ID 冲突，已跳过挂载:', group.key)
            continue
          }
          profiles[group.key] = group.profile
        }
      }
      if (deepseekFiber) {
        await deepseekFiber.dispose().catch(error => {
          logRuntimeError('[dsh-runtime] 旧 deepseek provider 拆除失败', error)
          throw error
        })
        deepseekFiber = undefined
      }
      if (piAiFiber) {
        await piAiFiber.dispose().catch(error => {
          logRuntimeError('[dsh-runtime] 旧 pi-ai provider 拆除失败', error)
          throw error
        })
        piAiFiber = undefined
      }
      // 拆旧即失配：先作废已提交指纹；新 fiber 全部完成 update/config 校验后才提交新指纹。
      mountedFingerprint = ''
      try {
        if (deepseekConfig) deepseekFiber = await mountProviderReady(dshDeepseek, deepseekConfig)
        if (Object.keys(profiles).length > 0) {
          piAiFiber = await mountProviderReady(dshPiAi, { providers: profiles })
        }
      } catch (error) {
        // 半挂载状态同样不得提交指纹；拆除本次新层后让 reloadChain 的下一次调用完整重放。
        // 只拆 deepseek 一层：pi-ai 的 mountProviderReady 抛错时其 dispose 已由该函数自身完成
        // （807-823 内部先 dispose 再 throw），此处再拆就是对同一 fiber 的二次拆除；
        // 且 `piAiFiber = await …` 抛错时赋值不发生，模块态仍是 888-894 已置空的 undefined。
        if (deepseekFiber) {
          await deepseekFiber.dispose().catch(disposeError => logRuntimeError('[dsh-runtime] 失败 deepseek provider 拆除异常', disposeError))
          deepseekFiber = undefined
        }
        logRuntimeError(`[dsh-runtime] provider 热挂载失败 fingerprint=${fingerprint}`, error)
        throw error
      }
      credentials.update(apiKeys, collectCatalogEnvValues(providers))
      // 不变量：mountedFingerprint 非空 ⇔ 本次全部 provider fiber 已完成 Cordis update 与配置校验。
      mountedFingerprint = fingerprint
      writeLog('info', 'agent', `[dsh-runtime] provider 热挂载完成 fingerprint=${fingerprint} pi=${piAiFiber !== undefined} deepseek=${deepseekFiber !== undefined}`)
    }
    /** 读取配置并重挂 pi-ai 插件（provider 集合变化时替换整层注册；指纹一致时跳过；并发调用串行执行） */
    const reloadProviders = (): Promise<void> => reloadProvidersQueue.run(syncProviders)
    await reloadProviders()
    installOfficialSubagentIdentityBridge(ctx)
    // MCP supervisor：settings.yaml inkmind-mcp namespace → 每服务器一个官方 dsh-mcp-client
    // 插件实例（工具直注 registry）；写盘后的监听者广播驱动 diff 热重载。
    // 代际号同步捕获：dispose 回传识别「调用方自身已过期」，旧代失败路径不得拆新代挂载
    const mcpAttach = attachMcpSupervisor(ctx)
    mcpGeneration = mcpSupervisorGeneration()
    // 内置工具（降得快 humanize_text / 朱雀检测 detect_ai_text）：宿主自实现的官方工具，
    // 与 MCP 服务器两条互不重叠的通道。注册面在官方 tools 注册表，可用性 =
    // 开关意图 × 密钥齐备（设置保存即热重挂），与 MCP supervisor 同点位引导。
    builtinAttachment = await attachBuiltinTools({ register: (definition: never) => core.tools.register(definition) })
    await mcpAttach
    // web 工具栈按联网搜索设置挂载（开关变更经 reloadWebTools 热重挂）
    webHostCtx = ctx
    await mountWebTools(ctx)

    return {
      ctx,
      core,
      reloadProviders,
      reloadCompaction: async () => {
        // 官方 fiber.update 语义：重启该条 fiber（dispose 旧引擎后按新配置重跑 apply），
        // 不触碰其它插件与会话；noSave=true 因为持久化真源是 settings.yaml，不是 loader 配置。
        // 必须 await：update 返回异步重启 Promise，不等待会把拒绝吞成假成功（IPC 误报热重载完成）
        await compactionFiber.update(await compactionConfigOf(), true)
        writeLog('info', 'agent', '[dsh-runtime] 上下文压缩配置已热重载')
      },
      mountedConfigFingerprint: () => mountedFingerprint,
      async dispose() {
        disposePromptLiteral?.()
        disposeTools?.()
        // 代际守卫：在途 dispose 可能跨越新代引导，每个 await 之后都必须重新核对代际，
        // 不得沿用入口快照把新代已接管的共享态拆除。
        const isCurrentGeneration = (): boolean => generation === runtimeGeneration
        // 共享态按「所有权」清理而非代际守卫（迁移/插件重引导先推进代际再 dispose 旧代，
        // 若因此跳过共享清理，旧 web/MCP/内置工具会永久残留在已销毁的旧 ctx 上）：
        // webHostCtx 同步复位（先于任何 await）：排队中的 web 重挂（reloadWebTools 已取到本代
        // ctx）在微任务里执行时必须立刻视为过期调用——延后复位会让它在拆除窗口内重挂死栈
        if (webHostCtx === ctx) {
          webHostCtx = null
          // 串行链上清理：在途旧 mountWebToolsNow 可能仍在 await 挂载，待其收口后统一拆除防残留 fiber
          await webToolsQueue.run(() => disposeWebFibers())
        }
        // MCP 句柄自带代际校验：新代已 attach 时旧代传回旧代际号自动 no-op，未接管时照常拆除
        if (mcpGeneration !== undefined) {
          await disposeMcpSupervisor(mcpGeneration).catch(error => {
            console.warn('[dsh-runtime] MCP supervisor 拆除失败（继续释放其余资源）:', error)
          })
        }
        // 内置工具附件句柄只拆本代注册；新代 attach 已接管时 no-op
        builtinAttachment?.dispose()
        // 技能订阅是本次引导的闭包私有引用：每一代只退订自己注册的那一个。
        // 旧代 dispose 晚于新代引导时，模块级引用已指向新代订阅——按引用恒等判定，
        // 只拆自己的，既不误拆新代，也不把旧闭包永久留在监听表里。
        if (skillSub) {
          skillSub()
          if (skillsChangeUnsubscribe === skillSub) skillsChangeUnsubscribe = null
          skillSub = null
        }
        // piAiFiber/deepseekFiber 是本次引导的闭包私有引用：任何代都只拆自己挂载的供应商层
        await deepseekFiber?.dispose().catch(error => logRuntimeError('[dsh-runtime] deepseek provider 销毁失败', error))
        deepseekFiber = undefined
        await piAiFiber?.dispose().catch(error => logRuntimeError('[dsh-runtime] pi-ai provider 销毁失败', error))
        piAiFiber = undefined
        if (isCurrentGeneration()) {
          runtimePromise = null
          currentAgentDir = null
          liveRuntime = null
        }
        await disposeHarness()
      },
    }
  } catch (err) {
    // 引导中途失败（如 reloadProviders 对手工改坏的 models.json 强校验）：工具注册的注销闭包
    // 不挂在 Cordis fiber 树上，外层 bootstrap 的 ctx.fiber.dispose() 不会代为执行，
    // 必须在 fiber dispose 前显式调用（若桥接插件已注册），否则每次重试都泄漏一层全局工具注册
    disposePromptLiteral?.()
    disposeTools?.()
    // 内置工具不在 Cordis fiber 树上：引导失败若不注销，模块级 live 仍指向已销毁 ctx，
    // 下一次成功引导会因同名工具已在册而不再注册（humanize_text / detect_ai_text 永久缺席）
    if (generation === runtimeGeneration) disposeBuiltinTools()
    // 技能订阅不挂在 Cordis fiber 树上（外层 ctx.fiber.dispose 不代退订）：引导失败即拆除本次
    // 引导的订阅，否则重试循环每次覆盖模块级引用、旧回调永久泄漏。代际守卫：仅当模块级引用
    // 仍指向本次引导的退订函数时拆除（新代引导已接管时不得误拆新代订阅）
    if (skillSub && skillsChangeUnsubscribe === skillSub) {
      skillSub()
      skillsChangeUnsubscribe = null
    }
    if (mcpGeneration !== undefined) {
      // 引导失败路径同样不得产生未处理拒绝（disposeMcpSupervisor 内部会调订阅退订函数，
      // 其抛错会变成主进程噪音日志/终止）：与同文件其余 fiber 拆除一律 .catch 留痕同口径
      void disposeMcpSupervisor(mcpGeneration).catch(err => {
        console.warn('[dsh-runtime] 引导失败后 MCP 拆除失败:', err)
      })
    }
    // web 栈共享态回滚：本次 ctx 即将由外层 bootstrap 整体 dispose，模块级宿主 ctx 与
    // fiber 列表必须同步复位——否则 runtimeToolNames/runtimeToolSchemas 会读已销毁的
    // Context（违背「引导未完成返回空数组」契约），reloadWebTools 也会继续往死 ctx 挂插件。
    // 仅当宿主仍指向本次 ctx 时复位（新代引导已接管时不得误拆新代的 web 栈）
    if (webHostCtx === ctx) {
      await disposeWebFibers()
      webHostCtx = null
    }
    throw err
  }
}

/**
 * 会话工具可见性门控清单（单一真源）：代理的工具绑定表 × 本次运行注册表求交后，
 * 未列入者对模型隐藏——「可见却必拒」会诱导模型浪费回合重试，guard 作第二道执法兜底。
 * 三条与绑定正交的会话属性各自再收一道：技能未绑定、非交互会话、未配置图像模型。
 * 结果只含当前已注册名（未注册名进 restrict 会被 SDK 拒绝），同一名字只发布一次。
 */
function collectSessionDeniedTools(input: {
  registeredNames: readonly string[]
  allowedTools: readonly string[]
  imageToolsVisible: boolean
  skillToolsVisible: boolean
  toolsHidden: boolean
  questionsVisible: boolean
  readonlySession: boolean
  denyTools: readonly string[]
}): string[] {
  const registered = new Set(input.registeredNames)
  const allowed = new Set(input.allowedTools)
  const denied = new Set<string>()
  const add = (names: readonly string[]): void => {
    for (const name of names) if (registered.has(name)) denied.add(name)
  }
  if (input.toolsHidden) add(input.registeredNames)
  add(input.registeredNames.filter(name => !allowed.has(name)))
  if (!input.imageToolsVisible) add(IMAGE_TOOL_NAMES)
  if (!input.skillToolsVisible) add(C().agents.skillToolNames)
  if (!input.questionsVisible) add(['ask_user_question'])
  // 只读会话：写盘/出图/系统命令/技能脚本/外部 MCP/跨会话委派一律不发布给模型，
  // 与 guard 的只读硬拒绝同一判据（可见却必拒只会诱导模型白烧回合）。
  if (input.readonlySession) add(input.registeredNames.filter(name => readonlyDeniedTool(name)))
  add(input.denyTools)
  return input.registeredNames.filter(name => denied.has(name))
}

/** 把官方 dsh-persona 行挂到会话作用域（顶层会话与子会话同口径）。
 *  persona 的 prefix/suffix 经官方段注册进入系统提示词（prefix 在段序开头、suffix 在首方指导之后）；
 *  complete=true 时仅 prefix 作为完整系统提示词；includeRuntimeContext=false 时抑制本作用域的
 *  动态运行时上下文快照。作用域内注册同名段遮蔽部署级默认（官方行语义），与根挂载不冲突。 */
function mountAgentPersona(agentCtx: Context, persona: AgentPersonaConfig | undefined): void {
  if (!persona) return
  const resolved = (dshPersona as { default?: unknown }).default ?? dshPersona
  agentCtx.plugin(resolved as never, {
    prefix: persona.prefix,
    suffix: persona.suffix,
    complete: persona.complete,
    includeRuntimeContext: persona.includeRuntimeContext,
  } as never)
}

/** 代理作用域的 write 引导段：遮蔽官方 dsh-tool-fs 注册的全局 'tool:write' 段（其文案声称
 *  「默认 fs-observation-policy 要求先读后写」——本产品未挂该策略，宿主语义是直写车道 +
 *  任务基线 CAS），换成真实口径；作用域内同名段遮蔽部署级默认（官方 systemPrompt 行语义）。
 *  write 不在本会话工具面时整段不挂：提示词提及其未授权工具与「工具不可见」硬契约相悖
 *  （纯模型/只读单元/工具面被收窄的会话尤其明显）。 */
function mountAgentWriteHint(agentCtx: Context, allowedTools: readonly string[]): void {
  const order = agentCtx.systemPrompt.getSectionOrder('TOOL_WRITE')
  if (!allowedTools.includes('write')) {
    // 与 workflow 引导同一手法：用空段遮蔽官方全局段（空文本段装配期被丢弃），
    // 既不让「未授权工具」的名字进入提示词，也不把官方误导文案留在只读会话里。
    agentCtx.systemPrompt.section({ name: 'tool:write', order, text: '' })
    return
  }
  const readHint = allowedTools.includes('read') ? '覆盖已有文件前先 read 查看现状；' : ''
  const chapterHint = allowedTools.some(name => name.startsWith('chapter_')) ? '（正文/ 目录的章节请走章节事务动词）' : ''
  agentCtx.systemPrompt.section({
    name: 'tool:write',
    order,
    // 图格式（.mind/.tl/.rel）是独立存储格式：写它们时保持既有 JSON 结构与键名，
    // 不要混入 Markdown 语法或注释——结构坏了文件就打不开
    text: `${readHint}本会话只能写文件域内的路径${chapterHint}。写入 .mind/.tl/.rel 这类图格式文件时保持其既有 JSON 结构与键名，不要混入 Markdown 语法或注释。`,
  })
}

/** 代理作用域的 workflow 引导段门控：官方 dsh-tool-workflow 挂载即向全部会话注册
 *  `tool:<工具名>` 系统提示段（哪怕该代理没有绑定该工具）。未绑定该工具的代理在此用空段
 *  遮蔽部署级默认段——作用域内同名段遮蔽是官方 systemPrompt 语义，空文本段在装配期被丢弃；
 *  绑定该工具的代理不作遮蔽，照常获得官方使用指引。工具面（绑定表 × 注册表）与提示面
 *  由此严格同面。 */
function mountAgentWorkflowHint(agentCtx: Context, allowedTools: readonly string[]): void {
  const toolName = C().dsh.workflow.toolName
  if (allowedTools.includes(toolName)) return
  agentCtx.systemPrompt.section({
    name: `tool:${toolName}`,
    order: agentCtx.systemPrompt.getSectionOrder('TOOL_WORKFLOW'),
    text: '',
  })
}

/** 把 InkMind 的文件工具身份桥接到官方子代理创建的子会话上。 */
function installOfficialSubagentIdentityBridge(ctx: Context): void {
  ctx.on('agent/created', ({ agent }) => {
    const parentSessionId = agent.session.header.parentSession
    if (!parentSessionId) return
    // 同 hostTools 纪律：组合作用域 ctx 读服务一律 ctx.get（属性访问的 fiber 链解析在
    // 条目作用域下不成立），遥测缺失时按无父身份处理
    const parent = (ctx.get('agents') as { get(id: string): dshAgent.Agent | undefined } | undefined)?.get(parentSessionId)
    const parentIdentity = getAgentIdentity(parent)
    // getAgentIdentity 仅在 agent 为 undefined 或身份未注册时返回 undefined（见 dsh-tools.ts getAgentIdentity），
    // parentIdentity 为真即蕴含 parent 非空，无需重复判 parent
    if (!parentIdentity) return
    // 先捕获直写回调：子身份对象的 onWrite 在闭包里引用同一个函数（属性收窄不跨回调边界）
    const parentWrite = parentIdentity.onWrite

    const childTaskId = subagentTaskId(agent.id)
    const childCwd = agent.session.header.cwd ?? parentIdentity.cwd
    // 子代理工具面 = 父工具面减去递归委派与问答工具；本轮只读 grant 随任务树继承。
    // 委派族取 constants delegationToolNames 单一真源（子代理恒无再委派权），
    // workflow 是普通工具随父面继承；问答工具名无对应配置段，随处内联。
    const childTools = parentIdentity.allowedTools.filter(
      tool => !C().agents.delegationToolNames.includes(tool) && tool !== 'ask_user_question',
    )
    // 子会话提示词可见面：父会话的会话级收窄（toolsHidden/denyTools/只读硬拒绝）同样生效，
    // 不能只看 allow 列表——否则被隐藏的 write/count_words 仍会出现在子会话的提示文案里。
    const childPromptTools = (parentIdentity.toolsHidden === true ? [] : childTools)
      .filter(name => !(parentIdentity.denyTools ?? []).includes(name))
      .filter(name => !(parentIdentity.readonlySession === true && readonlyDeniedTool(name)))
    // AGENTS.md 指令（全局 + 项目级）由 agent-instructions 插件按 agent/pre-step 统一注入，
    // 子代理会话同样命中该生命周期，此处只补 InkMind 专属的目录指南与技能可见性门控
    injectTaskScopePolicy(agent.ctx.systemPrompt, childPromptTools.length > 0 ? parentIdentity.taskScopePolicyText ?? null : null)
    injectReadPolicy(agent.ctx.systemPrompt, childPromptTools.length > 0 ? parentIdentity.readPolicyText ?? null : null)
    injectDirectoryGuide(agent.ctx.systemPrompt, parentIdentity.directoryGuide ?? null)
    // 代理 persona 经官方行挂到子会话作用域（官方 spawn 只建 agent，作用域段必须由宿主自己挂）
    mountAgentPersona(agent.ctx, parentIdentity.persona)
    mountAgentWriteHint(agent.ctx, childPromptTools)
    mountAgentWorkflowHint(agent.ctx, childPromptTools)
    // 章节字数硬约束随父代理身份注入（子代理执行父代理的写作委派，字数口径必须一致）：
    // 父会话装配期已算好的文本直接复用，agent/created 是同步回调不能再读 settings.yaml；
    // 子会话没有 count_words 时整段不注入（提示词不得提不可见工具）。
    injectWordCountPolicy(agent.ctx.systemPrompt, childPromptTools.includes('count_words')
      ? parentIdentity.wordCountPolicyText ?? null
      : null)
    // 文件产出规则同款继承：父会话按实际工具面生成，子会话工具面是父面的子集（删委派族），
    // write / chapter_write 不在删除名单内，文本仍然成立且不含子会话看不到的工具名
    if (parentIdentity.fileOutputInstructionText && childPromptTools.includes('write')) {
      agent.ctx.systemPrompt.context({ name: 'inkmind:file-output', order: C().limits.fileOutputOrder, text: parentIdentity.fileOutputInstructionText })
    }
    const registeredChildNames = agent.ctx.tools.getAll().map(tool => tool.name)
    // 技能族可见性门控（子代理同口径，父会话创建窗口已裁决）：父身份 skillToolsVisible=false
    // → skill 与 run_skill_script 工具对子代理同步隐藏，官方 dsh-tool-skill 目录预步经
    // tools.get('skill', agent) 判可见，隐藏即目录亦不发布；同步裁决杜绝与子会话首个 pre-step 的竞态
    if (parentIdentity.skillToolsVisible === false) {
      const childSkillDeny = C().agents.skillToolNames.filter(name => agent.ctx.tools.get(name, agent))
      if (childSkillDeny.length > 0) agent.ctx.tools.restrict({ deny: childSkillDeny })
    }
    // 问答工具可见性门控（子代理同口径，父会话创建窗口已裁决）：父身份 questionsVisible=false
    // → ask_user_question 对子代理同步隐藏；官方 seam 的 DELEGATED_CALLER 仍为兜底，隐藏避免模型浪费回合
    if (parentIdentity.questionsVisible === false) {
      if (agent.ctx.tools.get('ask_user_question', agent)) agent.ctx.tools.restrict({ deny: ['ask_user_question'] })
    }
    // 子代理工具面同口径收敛：父绑定清单之外的工具对子会话模型目录同样不出现
    const childUnboundDeny = registeredChildNames.filter(name => !childTools.includes(name))
    if (childUnboundDeny.length > 0) agent.ctx.tools.restrict({ deny: childUnboundDeny })

    // 父会话显式 toolsHidden/denyTools 与 setup 汇总门控必须先于子会话首轮 pre-step 生效。
    // 官方 spawn 会创建新的 agent scope，restrict 只施加在父代理时不会自动传播；这里按子代理
    // 当前可见注册名过滤后同步 restrict，身份字段再供 permission guard 做第二道执法。
    const inheritedSessionDeny = [
      ...(parentIdentity.toolsHidden === true ? registeredChildNames : []),
      ...(parentIdentity.denyTools ?? []),
      ...(parentIdentity.sessionDeniedTools ?? []),
      ...(parentIdentity.imageToolsVisible === false ? [...IMAGE_TOOL_NAMES] : []),
    ]
    const inheritedSessionVisibleDeny = [...new Set(inheritedSessionDeny)].filter(name => agent.ctx.tools.get(name, agent))
    if (inheritedSessionVisibleDeny.length > 0) agent.ctx.tools.restrict({ deny: inheritedSessionVisibleDeny })

    const relay = parentIdentity.onSubSessionEvent
    if (relay) {
      const childSplitter = new ThinkTagSplitter()
      const childToolNames = new Map<string, string>()
      // 流式增量走 agent/assistant-stream 帧（dsh 起 chunk 不再进 session 日志）
      agent.ctx.on('agent/assistant-stream', ({ frame }: { frame: dshAgent.AssistantStreamFrame }) => {
        if (frame.type !== 'chunk') return
        processStreamChunk(frame.chunk, childSplitter, (e) => {
          relay(childTaskId, parentIdentity.agentId, e as SubSessionInternalEvent)
        })
      })
      agent.ctx.on('session/event', (session: dshSession.Session, event: dshSession.SessionEvent) => {
        if (session !== agent.session) return
        // 子代理流轮结束同样冲刷扣留残留（与父会话 turn/end 同口径）：
        // 子代理输出以不完整标签前缀结尾时，残留段不得静默丢失或泄漏进后续轮
        if (event.type === 'turn/end') {
          flushThinkSplitter(childSplitter, e => relay(childTaskId, parentIdentity.agentId, e as SubSessionInternalEvent))
        }
        processSessionEvent(event, childToolNames, (e) => {
          relay(childTaskId, parentIdentity.agentId, e as SubSessionInternalEvent)
        })
      })
    }
    // 本代理（父为子代理）的孙代理建卡/收尾帧由身份桥在其 ctx 上发出：顶层直子的
    // start/end 由 setupAgent 的 subagent/start|end 监听承担，两层各管一层不重复
    const childDepth = (parentIdentity.depth ?? 0) + 1
    agent.ctx.on('subagent/start', info => {
      relay?.(subagentTaskId(info.id), parentIdentity.agentId, {
        type: 'start',
        depth: childDepth + 1,
        parentSubTaskId: childTaskId,
      })
    })
    agent.ctx.on('subagent/end', info => {
      // 子会话终态即其任务终态：释放该子任务名下的在途章节草稿（自定义代理可同时拥有
      // 子代理与章节事务工具面，残留草稿会让该章在此后所有任务里拒绝整篇写入）
      const subTaskId = subagentTaskId(info.id)
      discardDraftsForTask(subTaskId)
      if (!relay) return
      const outcome = subagentEndOutcome(info)
      if (outcome.kind === 'done') {
        relay(subTaskId, parentIdentity.agentId, { type: 'done', summary: outcome.summary })
      } else {
        relay(subTaskId, parentIdentity.agentId, { type: 'error', error: outcome.error })
      }
    })

    // 子会话的采样温度 waterfall 与父会话同口径安装（子会话不经 createDshSession/setupAgent，
    // 官方 spawn 只建 agent，请求配置必须由宿主自己挂）
    installAgentTemperature(agent.ctx, parentIdentity.temperature)

    setAgentIdentity(agent, {
      agentId: parentIdentity.agentId,
      ...(parentIdentity.projectKind ? { projectKind: parentIdentity.projectKind } : {}),
      ...(parentIdentity.agentDomain ? { agentDomain: parentIdentity.agentDomain } : {}),
      cwd: childCwd,
      agentDir: parentIdentity.agentDir,
      ...(parentIdentity.persona ? { persona: parentIdentity.persona } : {}),
      scope: {
        novelId: parentIdentity.scope.novelId,
        sessionId: parentIdentity.scope.sessionId,
        taskId: childTaskId,
        // 对话面随父会话继承：子会话的提问（若发生）投到与父对话相同的宿主面
        hostSurface: parentIdentity.scope.hostSurface,
      },
      allowedTools: childTools,
      // 本轮用户明确选择的只读票据属于整棵任务树；子代理沿用同一不可变 grant 视图。
      ...(parentIdentity.readGrant ? { readGrant: parentIdentity.readGrant } : {}),
      // 浮窗/选区会话的目标约束与选区上下文随委托下沉：子代理不得越出父会话的文件与选区边界
      ...(parentIdentity.allowedTargetPath ? { allowedTargetPath: parentIdentity.allowedTargetPath } : {}),
      ...(parentIdentity.rewriteTargetPath ? { rewriteTargetPath: parentIdentity.rewriteTargetPath } : {}),
      ...(parentIdentity.selection ? { selection: parentIdentity.selection } : {}),
      ...(parentIdentity.onRead ? { onRead: parentIdentity.onRead } : {}),
      ...(parentIdentity.getWriteBaseline ? { getWriteBaseline: parentIdentity.getWriteBaseline } : {}),
      ...(parentIdentity.onFileCommitted ? { onFileCommitted: parentIdentity.onFileCommitted } : {}),
      ...(parentIdentity.taskScopePolicyText ? { taskScopePolicyText: parentIdentity.taskScopePolicyText } : {}),
      ...(parentIdentity.readPolicyText ? { readPolicyText: parentIdentity.readPolicyText } : {}),
      // 技能族可见性随父继承：子代理不获得父所无的技能工具面
      skillToolsVisible: parentIdentity.skillToolsVisible,
      toolDomain: parentIdentity.toolDomain,
      // 采样温度随父继承：子会话的 agentId 就是父代理 id（同一代理的子任务），
      // 温度是代理级配置，与工具面一样整棵树一致
      ...(parentIdentity.temperature === undefined ? {} : { temperature: parentIdentity.temperature }),
      // 问答工具可见性随父继承：非交互父会话的子代理同样看不到问答工具
      questionsVisible: parentIdentity.questionsVisible,
      // 审批豁免随父继承：无人值守会话的子代理同样不得产生审批请求
      approvalExempt: parentIdentity.approvalExempt,
      // 只读会话硬边界随父继承：子代理也不得借 MCP/shell/技能脚本绕过写入执法
      readonlySession: parentIdentity.readonlySession,
      ...(parentIdentity.workflowScope ? { workflowScope: parentIdentity.workflowScope } : {}),
      // 会话级 deny/全量隐藏/图像门控随父继承；sessionDeniedTools 继续作为 guard 数据源。
      ...(parentIdentity.toolsHidden !== undefined ? { toolsHidden: parentIdentity.toolsHidden } : {}),
      ...(parentIdentity.denyTools ? { denyTools: [...parentIdentity.denyTools] } : {}),
      ...(parentIdentity.skillDeniedTools ? { skillDeniedTools: [...parentIdentity.skillDeniedTools] } : {}),
      ...(parentIdentity.sessionDeniedTools ? { sessionDeniedTools: [...new Set(inheritedSessionDeny)] } : {}),
      ...(parentIdentity.imageToolsVisible !== undefined ? { imageToolsVisible: parentIdentity.imageToolsVisible } : {}),
      // 子代理继承父会话的直写车道：子代理工具面是父面的子集（write/edit 仍在其中，只因委派族与
      // 问答工具被剔除），工具可见即必须可执行。写入记在父任务名下——文件变更卡、批量进度与
      // 观察台账都归属发起委派的那一轮对话，而不是子会话卡片。
      ...(parentWrite
        ? {
            onWrite: (params: Parameters<typeof parentWrite>[0]) =>
              parentWrite({
                ...params,
                agentId: parentIdentity.agentId,
                taskId: parentIdentity.scope.taskId,
              }),
          }
        : {}),
      // 嵌套 relay：孙代理事件经子代理身份上抛时补直接父级 subTaskId（卡片归属链）
      onSubSessionEvent: relay
        ? (subTaskId, subAgentId, event) => relay(subTaskId, subAgentId, { ...event, parentSubTaskId: event.parentSubTaskId ?? childTaskId })
        : undefined,
      directoryGuide: parentIdentity.directoryGuide,
      ...(parentIdentity.fileOutputInstructionText ? { fileOutputInstructionText: parentIdentity.fileOutputInstructionText } : {}),
      ...(parentIdentity.wordCountPolicyText ? { wordCountPolicyText: parentIdentity.wordCountPolicyText } : {}),
      depth: childDepth,
    })
  })
}

// ---------------------------------------------------------------------------
// 联网搜索工具栈（官方 dsh-web 生态 + 宿主内置免密搜索 provider）：tool-web（web_search/web_fetch）+
// web-fetch-http 传输 + web-search-provider 搜索后端。后端为免密引擎（Bing/DuckDuckGo/SearXNG 公共检索面），
// 零凭据、零订阅、与对话供应商完全解耦；开关变更经 reloadWebTools 整体重挂。
// ---------------------------------------------------------------------------

/** 卸载当前 web 工具栈 fiber（开关变更时整体重挂）：相互独立无拆除顺序依赖，并行拆除。
 *  逐 fiber try/catch 包住 dispose：cordis fiber 的 dispose 在部分状态下可能同步抛错或不返回
 *  可等待对象（`.dispose().catch` 形态会退化成「reading 'catch' of undefined」并吞掉真正原因）；
 *  先清空列表再拆除，避免并发 dispose 对同一 fiber 重复拆除。 */
async function disposeWebFibers(): Promise<void> {
  const fibers = webFibers
  webFibers = []
  await Promise.all(fibers.map(async fiber => {
    try {
      await fiber.dispose()
    } catch (error) {
      console.warn('[dsh-runtime] web fiber 拆除失败（忽略，继续拆其余）:', error)
    }
  }))
}

/** web 工具栈挂载入口（串行化）：bootstrap 首次挂载与设置保存的热重挂共用同一条链，
 *  dispose 旧 fiber 再逐个挂载的临界区因此不被并发进入（并发会让两路 dispose/mount 交替，
 *  一方清掉另一方刚挂的 fiber，或对同一插件重复挂载）。链上失败只影响本次调用，不阻断后续。 */
function mountWebTools(ctx: Context): Promise<void> {
  return webToolsQueue.run((): Promise<void> => mountWebToolsNow(ctx))
}

/** 挂载 web 工具栈（官方 dsh-web 生态 + 第三方开源免密后端）。
 *  常驻挂载：联网与读写工具同等对待，可见性由代理的工具绑定清单逐项裁决，没有全局总开关。
 *  搜索引擎/语言/市场/自建实例的读取失败按出厂值降级并留痕——那是检索后端的选择问题，
 *  不该掀翻整条会话引导。 */
async function mountWebToolsNow(ctx: Context): Promise<void> {
  // 过期调用丢弃：排队期间运行时可能已被 dispose（webHostCtx 已复位为 null）或迁移到新代
  // （webHostCtx 已指向新 ctx），往旧 Context 上挂载只会留下失配的 web 栈
  if (webHostCtx !== ctx) return
  await disposeWebFibers()
  const constants = C()
  // 等待 fiber 装配收口：apply 可能异步（web 栈注册工具），不等待会让工具停在 pending
  // （模型不可见）。不再用 fiber.update 收口：官方 Loader 树下 active fiber 的 update 会
  // 重启整条 fiber（apply 重跑），以 fiber.await() 等启动完成为准
  const mount = async (plugin: unknown, config?: unknown) => {
    const resolved = (plugin as { default?: unknown } | null)?.default ?? plugin
    const fiber = ctx.plugin(resolved as never, config as never) as Fiber
    const settle = (fiber as { await?: () => Promise<unknown> }).await
    if (settle) await settle.call(fiber)
    return fiber
  }
  // web 能力 seam（ctx.web）：dsh-tool-web 与搜索后端均 inject(['web'])，
  // seam 缺挂会让整栈 fiber 停留待装配（模型永远看不到 web_search/web_fetch）
  // searchProvider 显式钉住：seam 在「多个可用 provider 且未钉选」时报 WEB_PROVIDER_AMBIGUOUS，
  // 选择语义由官方 dsh-web 在调用时裁决，与插件注册顺序无关
  // fetchProvider 与 searchProvider 同款显式钉住：官方 dsh-web-fetch-http 提供 fetch provider，
  // 钉选避免后续再挂其它抓取提供方时官方按歧义拒绝（WEB_PROVIDER_AMBIGUOUS）。抓取传输恒归
  // 官方 dsh-web-fetch-http（SSRF 守卫与体积闸门在他那里）
  webFibers.push(await mount(dshWeb, {
    searchProvider: constants.websearch.freeSearch.providerId,
    fetchProvider: constants.websearch.fetchProviderId,
  }))
  webFibers.push(await mount(dshToolWeb, {
    search: true,
    fetch: true,
    searchMaxResults: constants.websearch.maxResults,
    searchMaxQueries: constants.websearch.maxQueries,
    searchTimeoutMs: constants.websearch.searchTimeoutMs,
    fetchTimeoutMs: constants.websearch.fetchTimeoutMs,
    fetchMaxOutputChars: constants.websearch.fetchMaxOutputChars,
  }))
  webFibers.push(await mount(dshWebFetchHttp, {
    maxResponseBytes: constants.dsh.webTools.fetchMaxResponseBytes,
    maxBodyChars: constants.dsh.webTools.fetchMaxBodyChars,
    timeoutMs: constants.websearch.fetchTimeoutMs,
    maxRedirects: constants.dsh.webTools.fetchMaxRedirects,
  }))
  // 唯一搜索后端：宿主内置 web-search-provider 的免密引擎（公共检索面直连，零凭据零订阅）。
  // 引擎/语言/市场出厂值取自 constants websearch.freeSearch；工作空间 settings.yaml 的 free-search
  // 段（namespace 名真源 constants websearch.freeSearch.settingsNamespace）覆盖引擎与 searxng 实例地址
  // ——dsh 0.2 起插件配置只经 Config 传入，该段由 runtime-settings 的文件通道读出后并入下方 Config
  // 覆盖段读取失败只降级为出厂值，不掀翻运行时引导：联网栈常驻挂载（无总开关），
  // 这条读是引导路径上的固定一步，而 settings.yaml 可能尚未存在（首启未选工作空间）
  // 或已损坏（数据层 fail-closed 抛错）。姿态与 MCP supervisor 的 syncChain 同款：
  // 可选配置读不到即按未配置处理并留痕，联网工具本身照常可用。
  let freeSearchSection: FreeSearchOverrides = {}
  try {
    freeSearchSection = await readFreeSearchSettings()
  } catch (error) {
    writeLog('error', 'main', `[web] 免密搜索覆盖段读取失败，已按出厂值降级：${describeError(error)}`)
  }
  const freeSearchLang = freeSearchSection.lang ?? constants.websearch.freeSearch.lang
  // 显式 bingMarket 优先；只覆盖 lang 时不把出厂默认市场硬塞进去，否则 lang 推导的市场被默认 zh-CN 压住
  const freeSearchMarket = freeSearchSection.bingMarket
    ?? (freeSearchSection.lang === undefined ? constants.websearch.freeSearch.bingMarket : undefined)
  const freeSearch: FreeSearchConfig = {
    provider: freeSearchSection.provider ?? constants.websearch.freeSearch.engine,
    ...(freeSearchMarket === undefined ? {} : { bingMarket: freeSearchMarket }),
    lang: freeSearchLang,
    ...(freeSearchSection.searxngInstances ? { searxngInstances: freeSearchSection.searxngInstances } : {}),
  }
  webFibers.push(await mount(dshWebSearchFree, { ...freeSearch, id: constants.websearch.freeSearch.providerId }))
  // cordis 装配时序留痕：fiber 状态用于排障（0=待装配 4=已装配/错误态见 cordis 定义）
  console.info(`[dsh-runtime] web fiber 状态: ${webFibers.map(f => String(f.state)).join(',')}`)
  console.info(`[dsh-runtime] 联网搜索工具栈已挂载（免密搜索后端 engine=${freeSearch.provider} provider=${constants.websearch.freeSearch.providerId}）`)
  writeLog('info', 'agent', `websearch_stack_mounted engine=${freeSearch.provider} provider=${constants.websearch.freeSearch.providerId} market=${freeSearch.bingMarket}`)
}

/** 宿主侧工具服务读取：经 ctx.get（隔离键全局解析）而非属性访问。属性访问沿 fiber 链解析
 *  服务，webHostCtx 是 harness 条目插件的作用域（链上没有 tools 的提供者或注入者）——
 *  旧结构的根 ctx 是 runtime-less fiber 会走全局回退，Loader 原生化后该回退不成立，
 *  属性访问会以 "cannot get property tools without inject" 抛出。Loader 纪律：
 *  宿主持有的组合作用域 ctx 读服务一律 ctx.get。 */
function hostTools(): { getAll(): Array<{ name: string; description?: string }> } | null {
  const ctx = webHostCtx
  if (!ctx) return null
  const tools = ctx.get('tools') as { getAll?: () => Array<{ name: string; description?: string }> } | undefined
  return typeof tools?.getAll === 'function'
    ? tools as { getAll(): Array<{ name: string; description?: string }> }
    : null
}

/**
 * 本次运行真实注册的工具名清单（会话装配期与设置页共用的注册面单一出口）。
 * 引导未完成时返回空数组：调用方按「零工具」处理而非放行全集。
 */
export function runtimeToolNames(): string[] {
  return hostTools()?.getAll().map(tool => tool.name) ?? []
}

/** 本次运行注册工具的 schema（含 description）：设置页工具目录的展示面。
 *  引导未完成时返回空数组，与 runtimeToolNames 同口径。 */
export function runtimeToolSchemas(): Array<{ name: string; description?: string }> {
  return hostTools()?.getAll().map(tool => ({ name: tool.name, description: tool.description })) ?? []
}

/** 免密搜索后端设置变更后的热重挂入口（设置保存 IPC 调用） */
export async function reloadWebTools(): Promise<void> {
  const ctx = webHostCtx
  if (!ctx) return
  await mountWebTools(ctx)
}

// ---------------------------------------------------------------------------
// 会话门面：dsh 会话 API（SessionManager / 工作流引擎使用）
// ---------------------------------------------------------------------------

/** 模型引用解析（'provider:model'，首个冒号分割；绑定文件条目与会话临时覆盖共用单一入口）。
 * 形态非法抛 invalidModelReference（调用方错误文案经 errors 覆盖） */
export function parseModelRef(modelRef: string, errors?: DshRuntimeErrorMessages): { provider: string; model: string } {
  const messages = resolveErrorMessages(errors)
  const trimmed = modelRef.trim()
  const separator = trimmed.indexOf(':')
  if (separator <= 0 || separator === trimmed.length - 1) throw new Error(messages.invalidModelReference)
  return { provider: trimmed.slice(0, separator), model: trimmed.slice(separator + 1) }
}

/**
 * 解析代理的 provider/model 引用、思考档位偏好与采样温度（errors 覆盖默认错误文案）。
 *  modelOverride 传入时跳过绑定文件直用覆盖值（临时切换模型入口）：档位按「跟随目录默认」处理
 *  （临时换模型的用户没同时选档，让目录默认档生效比沿用上一个模型的档更可预期）；
 *  温度属于代理本身、与模型无关，覆盖形态同样取该代理的温度（临时换模型不改采样配置）。 */
async function resolveAgentModelCall(agentDir: string, agentId?: string, errors?: DshRuntimeErrorMessages, modelOverride?: string): Promise<{ provider: string; model: string; thinkingLevel?: string; temperature?: number }> {
  if (modelOverride !== undefined) {
    const route = parseModelRef(modelOverride, errors)
    // 覆盖形态不读绑定文件解析模型，但温度仍从代理配置取（温度属于代理、与模型无关）；
    // 两个来源都是宽容读取，缺失/损坏自然归到未设置
    const binding = await readBindingsFile(join(agentDir, C().paths.modelBindingsFile))
    const entry = agentId ? (binding.bindings ?? []).find(item => item?.agentId === agentId) : undefined
    const custom = agentId && entry === undefined ? await findCustomAgent(agentDir, agentId) : null
    const temperature = normalizeAgentTemperature(entry?.temperature ?? custom?.temperature)
    return { ...route, ...(temperature === undefined ? {} : { temperature }) }
  }
  const messages = resolveErrorMessages(errors)
  // 宽容解析单一来源 readBindingsFile：文件可能被手工改成 null / bindings 非数组，一律按未配置处理
  const binding = await readBindingsFile(join(agentDir, C().paths.modelBindingsFile))
  const bindings = binding.bindings ?? []
  const entry = agentId ? bindings.find(item => item?.agentId === agentId) : undefined
  const nonEmptyRef = (value: unknown): string | null =>
    typeof value === 'string' && value.trim() ? value.trim() : null
  const defaultRef = nonEmptyRef(binding.defaultModelId)
  // 自定义代理：绑定文件未命中时回退记录内 model.id（provider:model 引用），再回退全局默认。
  // 记录只读一次：模型引用与温度同出该记录（自定义代理不在 model-bindings.json 落条目）
  const custom = agentId && entry === undefined
    ? await findCustomAgent(agentDir, agentId).catch(() => null)
    : null
  const customRef = nonEmptyRef(custom?.model.id)
  // 空串/空白绑定视同未设置（手工改坏文件与保存入口同口径，不得盖掉默认模型）
  const ownModelRef = nonEmptyRef(entry?.modelId) ?? customRef
  const modelRef = ownModelRef ?? defaultRef
  if (!modelRef) throw new Error(messages.missingModel)
  const route = parseModelRef(modelRef, errors)
  // 变体偏好随生效模型：自选模型 → 该代理的绑定级变体；未自选（含自定义代理无模型）
  // → 默认模型的变体（defaultThinkingLevel，绑定面板默认模型行右侧的单选）
  const rawPreference = ownModelRef === null ? binding.defaultThinkingLevel : entry?.thinkingLevel
  const thinkingLevel = normalizeThinkingPreference(rawPreference)
  // 温度与变体是并列维度：只认代理自身配置（内置取绑定条目，自定义取记录），不随生效模型回落。
  // 越界/非有限数（只可能是手工改坏文件）静默按未设置处理——与 normalizeThinkingPreference
  // 对非法档位的口径一致；保存入口已对越界值中文拒绝，面板又钳在取值域内
  const temperature = normalizeAgentTemperature(entry?.temperature ?? custom?.temperature)
  // 'auto' 是缺省语义，落盘与返回都归一到「未设置」，避免下游把 auto 当成一个具体档位
  return {
    ...route,
    ...(thinkingLevel === THINKING_AUTO ? {} : { thinkingLevel }),
    ...(temperature === undefined ? {} : { temperature }),
  }
}

/**
 * `auto`（自动审查）档的审查模型路由（agentId → 当前生效的 provider/model）。
 *
 * **逐次现算**：每次审查都读当前 `model-bindings.json`（与建会话同源 resolveAgentModelCall），
 * 用户换模型/换绑定后立刻跟随。代理无自有绑定时回落全局默认模型（与建会话回落同源）；
 * 两者都没有返回 undefined，审查器按 fail-closed 转人工（绝不猜一个模型）。
 * 不得在引导期缓存快照：首次引导可能早于绑定播种，快照会让 auto 档静默退化成一律转人工。
 */
export async function resolveReviewRouteForAgent(
  agentDir: string,
  agentId: string,
): Promise<{ provider: string, model: string } | undefined> {
  // 交给 llm.stream 的 provider 必须是运行时挂载键（多协议供应商的非默认协议组挂在派生键下，
  // 原供应商 id 查不到该模型）；与 compaction summarization / createDshSession 同一映射点。
  const resolveMapped = async (id?: string): Promise<{ provider: string, model: string }> => {
    const route = await resolveAgentModelCall(agentDir, id)
    const providers = await loadProviderConfigs(agentDir)
    return { provider: profileKeyForRoute(providers, route.provider, route.model), model: route.model }
  }
  try {
    return await resolveMapped(agentId)
  } catch {
    try {
      return await resolveMapped(undefined)
    } catch {
      writeLog('warn', 'agent', `[auto-review] 代理 ${agentId} 无可用审查模型（绑定与默认模型均未配置）`)
      return undefined
    }
  }
}

/**
 * 解析代理的生效模型展示元数据（上下文用量条会话前预览 + 档位选择器回显的数据源）。
 * 生效引用逻辑与 createDshSession 的请求装配逐字同源（resolveAgentModelCall）：
 * 代理绑定条目优先，未绑定回退全局默认模型；两者皆无返回 null。
 * modelOverride 传入时预览该覆盖模型（临时切换入口；形态非法按未绑定处理并留痕）——
 * 与装配同口径，该形态不携带绑定级档位偏好，档位只解出目录默认档（温度不在预览字段内，
 * 装配侧的温度仍取自代理配置）。
 * contextWindow 取值与 toProfile 注入 pi-ai 的口径一致：显式配置优先，
 * 未配置时经运行时 resolveModelInfo 解析（与请求装配读同一 catalog/路由默认）。
 * thinkingLevel 与请求装配走同一条真值表（resolveThinkingLevel + 同一次能力查询）：
 * 预览回答「这个代理不显式选档时最终会发哪一档」——会话级临时偏好不参与解算，
 * 只解出绑定级偏好与目录默认档，界面所见即实际发出。
 */
export async function describeEffectiveModel(agentDir: string, agentId?: string, modelOverride?: string): Promise<EffectiveModelInfo | null> {
  // 未绑定/未配置默认模型属正常空态（返回 null）；其余故障（绑定文件读取失败等）留痕后同样降级 null，
  // 但不得与「未绑定」静默混同——此前 .catch(() => null) 会把 IO 错误一并吞掉无从排查
  const messages = resolveErrorMessages()
  const modelCall = await resolveAgentModelCall(agentDir, agentId, undefined, modelOverride).catch((err: unknown) => {
    if (err instanceof Error && err.message !== messages.missingModel) {
      console.warn('[dsh-runtime] 生效模型绑定读取失败（按未绑定处理）:', err)
    }
    return null
  })
  if (!modelCall) return null
  const providers = await loadProviderConfigs(agentDir)
  const providerConfig = providers.get(modelCall.provider)
  if (!providerConfig) return null
  const rawModels = providerConfig?.models
  const modelEntry = (Array.isArray(rawModels) ? rawModels : [])
    .find(model => isValidModelEntry(model) && model.id === modelCall.model)
  const rawOverrides = providerConfig?.modelOverrides
  const overrides = isRecord(rawOverrides) ? rawOverrides : undefined
  const configuredWindow = positiveInt(overrides?.[modelCall.model]?.contextWindow) ?? positiveInt(modelEntry?.contextWindow)
  // 容量与档位同源同查：查注册后的 profile（非默认协议组挂派生键，原供应商 id 查不到，
  // 与请求装配同映射）；运行时不可用（引导失败）时两项一并按「未提供」处理并留痕。
  // 派生协议组按请求装配同映射（原 id 查不到默认协议组时换派生键）
  const requestProvider = profileKeyForRoute(providers, modelCall.provider, modelCall.model)
  const runtime = await getDshRuntime(agentDir).catch((error: unknown) => {
    console.warn('[dsh-runtime] 生效模型元数据解析失败（容量与档位按未提供处理）:', modelCall.provider, modelCall.model, error)
    return undefined
  })
  if (runtime) {
    // 常驻运行时可能落后于磁盘（设置页新增模型/改 Key 只写 models.json，不触碰运行时）：
    // 重载是幂等的（指纹一致即整体跳过，与 createDshSession 的漂移检查同一条实现），
    // 漂移时热重挂供应商层。少了这一步，预览读到的是上一次挂载的层——新模型查不到
    // 思考能力与容量（resolveModelInfo 按未知模型失败），容量与档位两项同时缺省
    await runtime.reloadProviders().catch((error: unknown) => {
      console.warn('[dsh-runtime] 生效模型预览期供应商层重载失败（按已挂载内容继续）:', error)
    })
  }
  let resolvedWindow = configuredWindow
  if (runtime && resolvedWindow === undefined) {
    resolvedWindow = await runtime.core.llm.resolveModelInfo(requestProvider, modelCall.model)
      .then(info => positiveInt(info.context?.contextWindow))
      .catch((error: unknown) => {
        console.warn('[dsh-runtime] 生效模型上下文窗口解析失败，按未提供处理:', modelCall.provider, modelCall.model, error)
        return undefined
      })
  }
  // 档位偏好随生效模型（resolveAgentModelCall 已裁决并归一）：代理自选模型 → 该代理绑定级变体；
  // 未自选（含自定义代理无模型）→ 默认模型的变体。预览不代入会话级临时档位——它回答的是
  // 「不显式选档时会发哪一档」，与请求装配共用 resolveThinkingLevel 同一真值表
  const reasoningCapability = runtime
    ? await resolveReasoningCapability(runtime, requestProvider, modelCall.model)
    : undefined
  const thinking = resolveThinkingLevel({
    levels: reasoningCapability?.efforts.map(effort => effort.id),
    defaultEffort: reasoningCapability?.defaultEffort,
    bindingPreference: modelCall.thinkingLevel,
  })
  // 展示名：用户配置名优先，空串/非字符串回退供应商 id（与 toProfile displayName 同口径）
  const providerName = typeof providerConfig?.name === 'string' && providerConfig.name ? providerConfig.name : modelCall.provider
  return {
    providerId: modelCall.provider,
    providerName,
    modelId: modelCall.model,
    ...(resolvedWindow === undefined ? {} : { contextWindow: resolvedWindow }),
    ...(thinking.effort === undefined ? {} : { thinkingLevel: thinking.effort }),
  }
}

/** 模型推理能力元数据（dsh-llm LlmResolvedModelInfo.reasoning 的形状子集；branded id 为 string 子类型） */
interface ReasoningCapability {
  efforts: ReadonlyArray<{ id: string }>
  defaultEffort?: string
}

/**
 * 查询已挂载供应商层的模型推理能力（会话装配与生效模型预览共用同一查询）：
 * 能力是**目录事实**——dsh-llm 的 resolveModelInfo 给出的是 pi-ai 解析后的真实模型
 * （models.json 条目声明 + 已安装 catalog 合并后的档位表），不是文件里声明的键集合。
 * 查询失败按「档位不可知」降级（装配侧一律不注入档位、预览侧回显「默认」）并留痕，
 * 不阻塞调用方——与目录指南降级同口径。
 */
async function resolveReasoningCapability(runtime: DshRuntime, requestProvider: string, model: string): Promise<ReasoningCapability | undefined> {
  return runtime.core.llm.resolveModelInfo(requestProvider, model)
    .then(info => info.reasoning as ReasoningCapability | undefined)
    .catch((error: unknown) => {
      console.warn('[dsh-runtime] 模型推理能力查询失败，按档位不可知处理:', requestProvider, model, error)
      return undefined
    })
}

function identityFeature(agentId?: string): UsageFeature {
  return agentId ? 'chat' : 'global-assistant'
}
interface DshSessionOptions {
  agentDir: string
  cwd: string
  agentId?: string
  errors?: DshRuntimeErrorMessages
  /** 本轮临时模型（'provider:model' 完整引用）：传入时跳过绑定文件直用覆盖值，
   *  持久会话键不变，同一会话换模型继续对话时历史经 resume 延续 */
  modelOverride?: string
  /** 本轮临时思考档位（pi-ai 档位 id / 'off' 不思考 / 'auto' 跟随默认）：优先级高于
   *  模型级与绑定级偏好，不落盘（一次临时调整不改持久默认） */
  thinkingLevel?: string
  scope?: AgentToolScope
  /** 工具面/目录指南域：与对话宿主面 hostSurface 解耦（跨书委派 / 外部 MCP 小说会话对话面在列表窗，文件域仍是目标小说）。
   *  缺省按 scope.hostSurface 推导：list → list，否则 novel */
  domain?: ToolDomain
  allowedTargetPath?: string
  /** 改写会话的目标文件（rewrite/generate 的 sourcePath）：正文路径据此对 write 放行，
   *  语义与裁决见 dsh-tools 的 refuseBodyPathWrite */
  rewriteTargetPath?: string
  /** 选区改写上下文（浮窗选区动作）：write 据此把模型输出拼接回选区 */
  selection?: { text: string; range?: { startLine: number; endLine: number } }
  onWrite?: (params: AgentWriteRequest) => Promise<AgentWriteOutcome>
  /** 章节事务的写入基线（观察台账 / 车道自有基线）：见 AgentIdentity.getWriteBaseline */
  getWriteBaseline?: (relPath: string) => Promise<string | null | undefined>
  /** 章节事务落盘后的记账出口（不重复写盘）：见 AgentIdentity.onFileCommitted */
  onFileCommitted?: (params: AgentFileCommit) => void
  /** 读取观察回报（官方 fs 读方法读成功后回报「模型读到了什么」）：
   *  宿主据此把该路径的写入基线更新为模型最近一次观察到的内容 */
  onRead?: (params: AgentReadObservation) => void
  /** 本会话的写入基线取「模型最近一次观察到的内容」（观察台账闸门真实存在）：
   *  为真时追加「覆写既有文件前先读」提示——改写类请求带自身契约（只输出替换片段），
   *  且其目标在任务开始已登记基线，调用方据此不传该开关 */
  readBeforeWriteRule?: boolean
  /** 工具可见性覆盖：调用方已算出绑定结果时传入（核验会话等自行裁决工具面的场景）；
   *  缺省按代理绑定表 × 本次运行注册表现算 */
  allowedTools?: readonly string[]
  /** 代理 persona（官方 @deepseek-ai/dsh-persona 行 config 形状）：装配期挂到本会话作用域，
   *  身份段/收尾段/完整接管/运行时上下文开关全部经官方行生效，独立于用户任务消息 */
  persona?: AgentPersonaConfig
  /** 当前根任务的选择读取 grant；子代理身份桥不复制此字段 */
  readGrant?: TaskReadGrant
  /** 持久会话 ID（稳定键）：同一 historyKey 的后续会话经 dsh 持久化层 resume，模型上下文跨任务延续 */
  persistentId?: string
  /** fork 回退种子（官方 buildForkSeed 产物）：传 seed 时不走 resume，直接以种子历史 create */
  seed?: readonly dshSession.SessionEvent[]
  /** 建会话时写入的沙箱档位（权限模式 → 官方 SandboxMode；缺省则不写，落回部署默认） */
  sandboxMode?: string
  /** 纯模型会话（识别/一致性检查等）：隐藏全部全局工具面——无身份会话一切工具调用被 guard fail-closed 拒绝，可见却必拒会诱导模型浪费回合并产出脱契约散文 */
  toolsHidden?: boolean
  /** 是否登记进模式切换广播表（默认 true；SessionManager 自管 live/retained 会话时传 false 防重复应用） */
  trackSandboxMode?: boolean
  /** 会话级工具隐藏名单（按已注册名过滤后 restrict）：核验任务只读——隐藏 write，
   *  写入面由 onWrite 抛错作第二道执法 */
  denyTools?: readonly string[]
  /** 用量记账 feature（UsageFeature 七值枚举）：缺省按会话归属推导（全局会话 global-assistant、有代理 chat）；
     *  浮窗/重写/一致性校验/工作流/图谱识别等派生会话由调用方显式传入，feature 维度统计才不失真 */
  feature?: UsageFeature
  /** 无人值守会话（CLI / 工作流节点 / 纯模型核验）：manual 审批模式下不产生审批请求、直接放行 */
  approvalExempt?: boolean
  /** 只读会话（工作流只读审阅）：除 denyTools 外硬拒 MCP / shell / 技能脚本（它们能绕过写入执法） */
  readonlySession?: boolean
  /** 工作流节点会话身份：每次尝试唯一，启用非交互白名单与无人值守语义 */
  workflow?: WorkflowSessionBinding
}

/** dsh-commands 服务的执行面（同上：命名形状一次声明） */
interface CommandsServiceShape {
  execute(agent: unknown, line: string, attachments: readonly unknown[], signal: AbortSignal): Promise<{ result: { kind: string; text?: string } } | undefined>
}
/** 一次对话会话：创建代理、订阅事件、驱动单轮 prompt、收集最终输出 */
export interface DshSession {
  /** 官方 Agent 句柄（workflow 引擎 start() 的 parent 参数唯一来源：工作流编排路径消费，
   *  其余路径不得直接触碰官方 agent——会话生命周期仍由本门面的 dispose 收口） */
  readonly nativeAgent: unknown
  /** 单轮驱动：发送 prompt 并等待代理回到空闲（运行中追加的追问轮一并在此期间跑完） */
  prompt(text: string): Promise<{ text: string; interrupted: boolean }>
  /** 最近一次 prompt() 入官方 inbox 的消息标识：宿主补投对账时据此排除本轮宿主消息
   *  （否则「清掉无台账对应残留」会把宿主消息当孤儿移除，整轮无输入）。 */
  promptMessageId?(): string | undefined
  /** 插话（官方 dsh inbox 语义 agent.steer，next-step 边界）：运行中提交在当前步骤收尾后的
   *  下一个步骤立即送达，不打断在途生成；空闲时唤醒并开新一轮。返回 dsh 消息标识（撤回/改投递用） */
  steer(text: string): string
  /** 排队（官方 dsh inbox 语义 agent.followup，next-turn 边界）：运行中提交在当前轮收尾后
   *  由同一驱动器逐条开启下一轮消费；空闲时立即开轮。返回 dsh 消息标识 */
  followup(text: string): string
  /** 从官方 inbox 移除一条仍未送达的消息（提升/改投递/撤回的前置）。已送达则返回 false */
  removePending(messageId: string): boolean
  /** 官方 inbox 当前仍未送达的消息（会话 resume 后用于与宿主待送达台账对账） */
  pending(): { nextStep: Array<{ id: string; text: string }>; nextTurn: Array<{ id: string; text: string }> }
  /** 订阅归一化事件流（返回退订函数） */
  subscribe(listener: (event: DshSessionEvent) => void): () => void
  /** 中止当前轮（Agent.cancel，保留 inbox 待送达消息） */
  abort(): void
  /** 销毁代理（AgentHandle.dispose） */
  dispose(): Promise<void>
  /** 最近一次运行时错误（agent/error）：dsh 驱动层吞掉的模型/网络错误在此留痕 */
  lastRunError(): { message: string; code?: string } | undefined
  /** 最近一个 turn 的结束原因（'completed'/'max-tokens'/'aborted'/…）：
   * 调用方据此区分「整轮截断」与「工具循环中间轮截断」，避免静默丢产出 */
  lastTurnEndReason(): string
  /** 会话落盘（官方 session/flush 唯一入口）：把内存日志冲刷到持久层。
   *  dispose 前与「空闲保留」前调用——保留句柄让会话在下一轮 resume 之前驻留内存，
   *  不显式冲刷时磁盘上没有本轮日志，resume 会落空并回退新建（上下文连续性被静默破坏）。 */
  flush(): Promise<void>
  /** 执行官方命令面斜杠命令（/compact 等；需会话存活） */
  runCommand(command: string, input?: string): Promise<{ success: boolean; output?: string; error?: string }>
  /** 把权限模式对应的沙箱档位写入本会话日志（官方 `sandbox/mode` 事件）。
   *  官方策略服务 resolve 时按影子投影折叠，下一次受限调用即按新档位执法；
   *  返回 false 表示运行时未装配策略服务（无沙箱轴，调用方可留痕继续）。 */
  applySandboxMode(mode: string): boolean
  /** 本会话当前生效的沙箱档位（无覆盖时返回部署默认值；策略服务缺失时 undefined） */
  currentSandboxMode(): string | undefined
  /** 当前会话日志长度（下一 seq）：回退边界校验与锚点记录用 */
  sessionSeq(): number
  /** 生成 [0, boundary] 前缀的官方 fork 种子（buildForkSeed：闭合未完成的 step/turn） */
  forkSeedThrough(boundary: number): dshSession.SessionEvent[]
  /** 导出 [0, boundary] 前缀的**原始**日志事件（不含 fork 收尾标记）：链式回退的锚点解析源。
   *  与 forkSeedThrough 的区别：种子带官方 `session/end-seed` 标记用于建会话，
   *  再对其二次 fork 会让标记叠加；链式回退必须以无标记的原始前缀为源重新生成种子。 */
  snapshotPrefix(boundary: number): dshSession.SessionEvent[]
  /** 某条 user 消息追加事件的 seq（插话/排队消息的回退锚点；未找到 undefined） */
  anchorSeqOfUserMessage(messageId: string): number | undefined
}

/** fork 种子的继承切点（最后一个 `session/end-seed { inherited: true }` 标记的 seq）。
 *  种子的 header.isSeeded 与 inheritedEventCount 是一对：建会话必须回传这个恰好的值，
 *  否则持久层按 unseeded 写 header（isSeeded:false），而种子里带着 inherited 标记——
 *  下一轮 resume 会被官方校验以「unseeded Session contains an inherited end-seed marker」拒绝。
 *  取最后一个标记：链式回退的前缀里可能已有祖先 fork 的标记，当前切点是新追加的那个。 */
export function inheritedCutOfSeed(seed: readonly dshSession.SessionEvent[]): number | undefined {
  for (let index = seed.length - 1; index >= 0; index -= 1) {
    const event = seed[index]
    if (event?.type === 'session/end-seed' && event.data.inherited === true) return index
  }
  return undefined
}

/** 官方 fork 种子构造的轻量实现见 session-events，本处再导出保持运行时内部口径 */
export { buildForkSeedFrom } from './session-events.js'

/** 在给定事件序列里定位某条 user 消息的 seq（纯函数实现见 session-events，本处再导出保持运行时内部口径） */
export { anchorSeqInEvents } from './session-events.js'

/**
 * 创建一个 dsh 会话。
 * 无 scope 时为纯模型会话（一致性检查等）；有 scope 时按代理能力装配工具身份。
 */
export async function createDshSession(options: DshSessionOptions): Promise<DshSession> {
  const messages = resolveErrorMessages(options.errors)
  const { agentDir, cwd, agentId, scope } = options
  if (scope && !agentId) throw new Error('带工具的会话必须指定代理')
  const projectKind = detectProjectKind(cwd)
  const builtinDomain = agentId ? agentDomainOf(agentId) : undefined
  // 自定义代理不在内置域表里，需取注册记录 domain 才能按作品类型校验并写入会话身份
  const customDomain = projectKind && agentId && !builtinDomain
    ? (await findCustomAgent(agentDir, agentId))?.domain
    : undefined
  const agentDomain = builtinDomain ?? customDomain
  if (projectKind && agentId && !agentDomainMatches(agentDomain, projectKind)) {
    throw new Error(`代理「${agentId}」不适用于当前${projectKind === 'screenplay' ? '剧本' : '小说'}项目`)
  }
  const modelCall = await resolveAgentModelCall(agentDir, agentId, options.errors, options.modelOverride)
  const providers = await loadProviderConfigs(agentDir)
  // 与 pi-ai 挂载侧（toProfile）同口径：baseUrl 为空或无有效 models 的条目会被静默剔除不挂载，
  // 仅校验原始条目存在会让损坏配置放行到请求阶段才以泛化英文错误失败，绕过上面的中文错误契约
  const providerConfig = providers.get(modelCall.provider)
  // 展示名与 toProfile displayName 同口径（空串/非字符串回退 id）：
  // context_usage 事件携带，渲染层用量条据此显示供应商名字而非内部 id
  const providerDisplayName = typeof providerConfig?.name === 'string' && providerConfig.name ? providerConfig.name : null
  const apiKeys = await loadRuntimeApiKeys(agentDir)
  // 供应商门按协议分支（deepseek-native 不经 pi-ai profile 层）：单一真源 checkProviderRoute，
  // 仅校验原始条目存在会让损坏配置放行到请求阶段才以泛化英文错误失败，绕过中文错误契约。
  if (!providerConfig) {
    throw new Error(messages.missingProvider(modelCall.provider))
  }
  // 停用供应商的悬空绑定（绑定不随停用清理）：专属中文拒绝，启用后原绑定直接可用
  if (providerConfig.enabled === false) {
    throw new Error(messages.providerDisabled(modelCall.provider))
  }
  const gateError = checkProviderRoute(modelCall.provider, providerConfig, modelCall.model, messages.missingProvider)
  if (gateError) throw new Error(gateError)
  // 采样温度的协议上限（Anthropic 只接受 ≤1）：手改坏文件越界时在此钳制并留痕。
  // 保存入口与设置界面已先行拦截，这里是必然 400 的值到达上游前的最后一道防线
  const requestApi = resolveModelApi(
    (Array.isArray(providerConfig.models) ? providerConfig.models : [])
      .find(model => isValidModelEntry(model) && model.id === modelCall.model)?.api,
    providerConfig.api,
    C().app.apiTypes,
  )
  const temperature = clampTemperatureForApi(modelCall.temperature, requestApi)
  if (temperature !== modelCall.temperature) {
    console.warn(`[dsh-runtime] 代理温度 ${modelCall.temperature} 超出 ${requestApi} 协议上限，已钳制为 ${temperature}`)
  }
  if (!apiKeys.has(modelCall.provider)) {
    // Key 非必填：官方目录供应商的 Key 可缺省（OAuth 记录 / 云凭据链 / ADC 等认证不走 auth.json），
    // 手工供应商同样允许匿名请求（本地 Ollama / LM Studio 等无需密钥的端点）——
    // 认证失败由请求侧报具体原因，门口不再以「未配置 Key」先行拦截；
    // 仅目录声明「必有 Key 才可用」的条目（keySupported 且非 keyOptional）仍按缺 Key 中文拦截
    const catalog = providerConfig.catalog === true ? getCatalogProvider(modelCall.provider) : undefined
    if (catalog !== undefined && catalog.keySupported && !catalog.keyOptional) {
      throw new Error(messages.missingApiKey(modelCall.provider))
    }
    // 仅 OAuth 目录（无 apiKey 认证，如 openai-codex 订阅）：登录通道尚未接入，
    // 明确中文拒绝优于请求期泛化英文认证失败（接入 dsh-authorization 后此处改为查登录记录）
    if (catalog !== undefined && !catalog.keySupported) throw new Error(C().settings.ui.catalogOauthOnlyHint)
  }
  // 同供应商多协议：绑定串保持原始 `provider:model`（门/凭据/用量/展示全链路不变），
  // 只有交给 dsh core 的 provider 字段才换成挂载期派生键（profileKeyForRoute，默认组恒回供应商 id）
  const requestProvider = profileKeyForRoute(providers, modelCall.provider, modelCall.model)
  // 派生键与既有供应商 id 撞键时挂载侧跳过该组：门已放行但无对应路由，请求阶段会报英文 NO_ADAPTER，
  // 在此中文拦截（改名任一方 id 即可解）
  if (requestProvider !== modelCall.provider && providers.has(requestProvider)) {
    throw new Error(`模型 ${modelCall.model} 的协议分组路由与供应商 ${requestProvider} 的 ID 冲突，请修改后者 ID`)
  }

  const runtime = await getDshRuntime(agentDir)
  // 常驻运行时可能落后于磁盘（设置页新增供应商/改 baseUrl/换 API Key 只写盘、不触碰运行时）：
  // 用校验已加载的最新配置比对指纹，漂移即热重载供应商层，
  // 消除「校验用新配置、请求走旧 profile/旧 Key」的割裂（无需重启应用）
  if (runtime.mountedConfigFingerprint() !== providerConfigFingerprint(providers, apiKeys)) {
    await runtime.reloadProviders()
  }
  // 持久会话 ID：options.persistentId（稳定 historyKey 派生）存在时复用，跨任务 resume
  const sessionId = dshSession.SessionId(options.persistentId ?? `inkmind-${randomUUID()}`)
  const recordedUsage = new Set<string>()
  const recordFinalUsage = (usage: dshLlm.TokenUsage | undefined, turn: number, step: number): void => {
    if (!usage) return
    const finite = (value: number | undefined): number => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
    // TokenUsage 契约键为 inputTokens/outputTokens/cacheReadTokens（dsh-llm types.d.ts）：
    // 按 input/output 短键读取会全部落 0，台账出现「请求数增长、token 列全零」。
    // cacheWrite/reasoning 不入统计：openai-completions 线协议无 cacheWrite 源，
    // reasoning 被 pi-ai 折进 outputTokens（mapUsage 注释），独立列恒零无统计意义
    const numbers = [finite(usage.inputTokens), finite(usage.outputTokens), finite(usage.cacheReadTokens)]
    // 指纹掺入 turn/step（assistant/message 事件自带）：纯 token 三元组去重会让同会话
    // 两次真实请求 token 全同时第二次静默丢弃（台账少记）；同一事件重复派发仍被去重
    const fingerprint = `${numbers.join(',')}@${turn}:${step}`
    if (recordedUsage.has(fingerprint)) return
    recordedUsage.add(fingerprint)
    void appendUsage({
      id: `${sessionId}:usage:${fingerprint}`,
      at: Date.now(),
      feature: options.feature ?? identityFeature(agentId),
      agentId: agentId ? String(agentId) : null,
      parentAgentId: null,
      delegatedByAgentId: null,
      novelId: scope?.novelId ?? null,
      workspaceId: cwd,
      sessionId: String(sessionId),
      taskId: null,
      provider: modelCall.provider,
      model: modelCall.model,
      usage: { input: numbers[0], output: numbers[1], cacheRead: numbers[2] },
      source: 'provider',
    }).catch(error => console.warn('[dsh-runtime] 用量记录失败:', error))
  }

  // 工具面裁决先行：文件产出规则与字数指令是否注入取决于本会话真实可见的工具面。
  // 「未授权工具对代理完全不可见」是硬契约——提示词里提及其名字同样算感知，故一律按名单过滤。
  // 作用域硬闸随会话域生效：小说域会话剔除列表页专用工具组（建书/导入/全局设置），
  // 绑定表怎么写都拿不到——「小说内的代理不能创建新书」在这一层收口。
  const sessionDomain: ToolDomain = options.domain ?? (options.scope?.hostSurface === 'list' ? 'list' : 'novel')
  const resolvedAllowedTools: string[] = options.allowedTools
    ? filterToolsForDomain([...options.allowedTools], sessionDomain, projectKind ?? null)
    : agentId
      ? await resolveAgentAllowedTools(agentDir, agentId, runtimeToolNames(), sessionDomain, projectKind ?? null).catch((error: unknown) => {
        console.warn('[dsh-runtime] 工具绑定解析失败，按零工具处理:', error)
        return [] as string[]
      })
      : []
  if (options.workflow) {
    const tools = C().workflow.tools
    const allow = new Set(options.workflow.profile === 'decision'
      ? tools.decision
      : options.workflow.profile === 'prompt-readonly'
        ? tools.promptReadonly
        : tools.promptWrite)
    for (let i = resolvedAllowedTools.length - 1; i >= 0; i -= 1) {
      if (!allow.has(resolvedAllowedTools[i]!)) resolvedAllowedTools.splice(i, 1)
    }
  }
  // 提示词可见工具面：绑定结果再叠加会话级收窄（toolsHidden / denyTools / 只读硬拒绝）。
  // 系统提示中的工具性文案只认这份名单——否则「提示词里出现未授权工具」会诱导模型
  // 调用它根本看不见的工具（与「未绑定即不可见」硬契约相悖，纯模型/只读会话尤其明显）。
  const promptTools = (options.toolsHidden === true ? [] : resolvedAllowedTools)
    .filter(name => !(options.denyTools ?? []).includes(name))
    .filter(name => !(options.readonlySession === true && readonlyDeniedTool(name)))
  // 读取范围（系统提示词硬边界）：按代理默认域 + 用户当轮点名规则生成。
  // 无人值守会话（工作流/核验等无法向用户确认的场景）改用无人值守变体，避免把
  // 「先说明并等用户确认」注入到无人应答的回合里。工具权限不因此改变。
  const unattended = options.feature === 'workflow'
    || options.workflow !== undefined
    || options.toolsHidden === true
    || options.denyTools?.includes('ask_user_question') === true
    || options.approvalExempt === true
  const readPolicyText = agentId && promptTools.length > 0
    ? buildReadPolicyText(agentId, { interactive: !unattended })
    : null
  const taskScopePolicyText = agentId && promptTools.length > 0
    ? buildTaskScopePolicyText({ interactive: !unattended })
    : null
  // 章节字数硬约束：count_words 未授权时注入点收 null（原文案会教授工具用法，
  // 属越权感知）。文本本身恒组装（调用形状稳定，便于诊断与测试），是否进系统提示由工具面裁决。
  const rawWordCountPolicy = buildWordCountPolicy(projectKind ?? null)
  const wordCountPolicyText = promptTools.includes('count_words')
    ? rawWordCountPolicy
    : null
  // 文件产出规则：write 未授权为空串；chapter_write 已授权时含整篇正文写入规则
  const fileOutputInstructionText = fileOutputInstructionFor(
    options.feature ?? identityFeature(agentId),
    promptTools,
    { readBeforeWrite: options.readBeforeWriteRule === true, rewriteMode: options.rewriteTargetPath !== undefined },
  )
  // 目录指南：工具面已裁决完毕，指南里提到的定位手段（shell/read/write）按真实可见性裁剪，
  // 不向只读会话或已收回 shell 的代理讲授它调不动的工具。构建失败为有意降级（warn 留痕）。
  const directoryGuide = await buildDirectoryGuide(cwd, {
    allowedTools: promptTools,
    surface: sessionDomain === 'list' ? 'list' : 'novel',
    ...(projectKind ? { projectKind } : {}),
  })
    .catch((error: unknown) => {
      console.warn('[dsh-runtime] 目录指南构建失败，会话将以无目录指南继续:', error)
      return null
    })

  const identity: AgentIdentity | undefined = scope
    ? {
      agentId: agentId ?? '',
      ...(projectKind ? { projectKind } : {}),
      ...(agentDomain ? { agentDomain } : {}),
      cwd,
      agentDir,
      scope,
      allowedTools: resolvedAllowedTools,
      ...(options.persona ? { persona: options.persona } : {}),
      ...(options.readGrant ? { readGrant: options.readGrant } : {}),
      allowedTargetPath: options.allowedTargetPath,
      ...(options.rewriteTargetPath ? { rewriteTargetPath: options.rewriteTargetPath } : {}),
      ...(options.selection ? { selection: options.selection } : {}),
      onWrite: options.onWrite,
      onRead: options.onRead,
      ...(options.getWriteBaseline ? { getWriteBaseline: options.getWriteBaseline } : {}),
      ...(options.onFileCommitted ? { onFileCommitted: options.onFileCommitted } : {}),
      toolsHidden: options.toolsHidden === true,
      denyTools: options.denyTools ? [...options.denyTools] : [],
      ...(options.readonlySession === true ? { readonlySession: true } : {}),
      ...(options.workflow ? { workflowScope: options.workflow } : {}),
      directoryGuide: directoryGuide ?? undefined,
      toolDomain: sessionDomain,
      ...(taskScopePolicyText ? { taskScopePolicyText } : {}),
      ...(readPolicyText ? { readPolicyText } : {}),
      // 代理采样温度：随身份下发，子代理身份桥同步继承（同一 agentId 的委派会话同温度）
      ...(temperature === undefined ? {} : { temperature }),
      // 章节字数硬约束文本：静态政策（区间由 count_words / 写入回执自动核对），随身份下发供子代理同步复用
      ...(wordCountPolicyText ? { wordCountPolicyText } : {}),
      ...(fileOutputInstructionText ? { fileOutputInstructionText } : {}),
      depth: 0,
    }
    : undefined
  if (identity) {
    writeLog('info', 'agent', `session_tool_binding agent=${identity.agentId} allowed=${identity.allowedTools.length} tools=${identity.allowedTools.join(',')}`)
    writeLog('info', 'agent', `session_read_policy agent=${identity.agentId} mode=${unattended ? 'unattended' : 'interactive'}`)
  }
  // generate_image 会话级可见性门控数据：未配置图像模型 → setup 内 restrict 移除该工具，
  // 模型工具清单不含它、文本对话完全不受影响（矩阵执法的第二道见 permissionDenyReason）。
  // 查询失败按未配置处理（fail-closed），warn 留痕不阻塞会话。技能可见性也要吃这份裁决：
  // 依赖 generate_image 的技能在工具不可见时不得进入目录（否则正文会让模型反复调不可见工具）。
  const imageConfigured = await hasImageModelConfigured(agentDir).catch((error: unknown) => {
    console.warn('[dsh-runtime] 图像模型配置查询失败，按未配置处理 generate_image 工具:', error)
    return false
  })
  // 技能族可见性门控数据（绑定单一真源）：绑定清单为空的代理看不到 skill 工具——
  // 官方 dsh-tool-skill 的目录消息与 skill 加载工具同源于注册表 provider（按绑定过滤），
  // restrict 隐藏工具后目录预步（tools.get('skill', agent) 判可见）亦不发布，模型无从发起必然被拒的调用。
  // 会话级 deny 同口径参与裁决：只读工作流单元看不到依赖 write/chapter_*/run_skill_script 的技能，
  // 但技能加载器本身保留——只读一致性巡查仍要读取技能正文。只读会话的硬拒绝族按同一判据并入，
  // 否则「工具已隐藏、技能却仍可见」会让模型反复调用不可见工具。
  // 图像模型未配置不参与技能门控——依赖 generate_image 的技能正文自带「只交付提示词」降级路径
  // （封面技能），整包隐藏会让无图像模型的工作空间连提示词也拿不到。工具本体的可见性仍由
  // imageToolsVisible 单独裁决。查询失败按无绑定处理（fail-closed），warn 留痕不阻塞会话。
  const readonlySkillDenied = options.readonlySession === true
    ? runtimeToolNames().filter(name => readonlyDeniedTool(name))
    : []
  const sessionSkillDenied = [...(options.denyTools ?? []), ...readonlySkillDenied]
  const boundSkills = identity
    ? (await resolveSkillsForAgent(agentDir, identity.agentId, { deniedTools: sessionSkillDenied, allowedTools: promptTools, projectKind: projectKind ?? null }).catch((error: unknown) => {
      console.warn('[dsh-runtime] 技能绑定查询失败，按无绑定隐藏 skill 工具:', error)
      return [] as SkillFile[]
    }))
    : []
  // 子会话事件由官方子代理生命周期桥接中继（身份桥把它汇入本会话的 sub_session 事件流）
  if (identity) identity.onSubSessionEvent = (subTaskId, subAgentId, event) => {
    if (event.type === 'text_delta') {
      emit({ type: 'sub_session', subTaskId, agentId: subAgentId, phase: 'delta', delta: event.delta, ...(typeof event.depth === 'number' ? { depth: event.depth } : {}), ...(event.parentSubTaskId ? { parentSubTaskId: event.parentSubTaskId } : {}) })
    } else if (event.type === 'reasoning_delta') {
      emit({ type: 'sub_session', subTaskId, agentId: subAgentId, phase: 'reasoning', delta: event.delta, ...(typeof event.depth === 'number' ? { depth: event.depth } : {}), ...(event.parentSubTaskId ? { parentSubTaskId: event.parentSubTaskId } : {}) })
    } else if (event.type === 'tool_start' || event.type === 'tool_end') {
      emit({
        type: 'sub_session',
        subTaskId,
        agentId: subAgentId,
        phase: 'tool',
        tool: event.tool,
        toolPhase: event.type === 'tool_start' ? 'start' : 'end',
        ...(event.callId ? { callId: event.callId } : {}),
        ...(event.type === 'tool_start' && event.paramsSummary ? { paramsSummary: event.paramsSummary } : {}),
        ...(event.type === 'tool_end' && event.resultSummary ? { resultSummary: event.resultSummary } : {}),
        ...(event.type === 'tool_end' && typeof event.success === 'boolean' ? { success: event.success } : {}),
        ...(typeof event.depth === 'number' ? { depth: event.depth } : {}),
        ...(event.parentSubTaskId ? { parentSubTaskId: event.parentSubTaskId } : {}),
      })
    } else if (event.type === 'start') {
      emit({ type: 'sub_session', subTaskId, agentId: subAgentId, phase: 'start', ...(typeof event.depth === 'number' ? { depth: event.depth } : {}), ...(event.parentSubTaskId ? { parentSubTaskId: event.parentSubTaskId } : {}) })
    } else if (event.type === 'done') {
      emit({ type: 'sub_session', subTaskId, agentId: subAgentId, phase: 'done', ...(event.summary ? { summary: event.summary } : {}), ...(typeof event.depth === 'number' ? { depth: event.depth } : {}), ...(event.parentSubTaskId ? { parentSubTaskId: event.parentSubTaskId } : {}) })
    } else if (event.type === 'error') {
      emit({ type: 'sub_session', subTaskId, agentId: subAgentId, phase: 'error', ...(event.error ? { error: event.error } : {}), ...(typeof event.depth === 'number' ? { depth: event.depth } : {}), ...(event.parentSubTaskId ? { parentSubTaskId: event.parentSubTaskId } : {}) })
    }
  }
  // 裁决结果随身份登记：子会话经身份桥同步继承同一可见性（见 installOfficialSubagentIdentityBridge）
  if (identity) identity.skillToolsVisible = boundSkills.length > 0
  if (identity) identity.skillDeniedTools = sessionSkillDenied
  if (identity) {
    identity.imageToolsVisible = imageConfigured
      && !IMAGE_TOOL_NAMES.some(name => identity.denyTools?.includes(name))
      && identity.toolsHidden !== true
  }
  // 问答工具可见性随身份登记：非交互会话（denyTools 含 ask_user_question 或 toolsHidden）对模型不可见，子会话经身份桥同步继承
  if (identity) identity.questionsVisible = options.toolsHidden === true || options.workflow !== undefined || options.denyTools?.includes('ask_user_question') === true ? false : undefined
  // 审批豁免随身份登记：CLI/工作流/纯模型会话没有可应答的人，manual 模式不得把它们挂起
  if (identity) identity.approvalExempt = options.approvalExempt === true || options.toolsHidden === true || options.workflow !== undefined

  // 工具面裁决（单一真源）在身份构建前完成（见 resolvedAllowedTools）：调用方给了覆盖就用覆盖，
  // 否则按代理绑定表 × 本次运行注册表现算。注册表此刻由 bootstrap 装配完毕（MCP / web / 官方工具均已挂载），
  // 求交结果与 guard 执法同源，且已用于过滤系统提示中的工具性文案。

  const listeners = new Set<(event: DshSessionEvent) => void>()
  /** 最近一次 prompt 入队的官方消息标识（宿主补投对账排除宿主消息用；见 DshSession.promptMessageId） */
  let lastPromptMessageId: string | undefined


  function emit(event: DshSessionEvent): void {
    for (const listener of listeners) {
      // listener 失败不中断会话，但必须留痕：吞错会让渲染端桥接缺陷（事件转发/建卡失败）无从排查
      try { listener(event) } catch (err) { console.warn('[dsh-runtime] 会话事件监听器执行失败（不中断会话）:', err) }
    }
  }

  /** 本轮各 turn 的结束原因：max-tokens 截断需向调用方暴露（否则静默丢产出） */
  const turnEndReasons: string[] = []
  let requestContext: { provider: string; model: string; contextWindow?: number } | undefined
  /** 最近一次 agent/error（模型/网络运行时错误；dsh 驱动层吞掉后由此留痕） */
  let runError: { message: string; code?: string } | undefined
  const emitContextUsage = (usage?: dshLlm.TokenUsage) => {
    if (!requestContext && !usage) return
    emit({
      type: 'context_usage',
      ...(requestContext ?? {}),
      ...(providerDisplayName ? { providerName: providerDisplayName } : {}),
      ...(usage ? { usage } : {}),
    })
  }
  const toolCallNames = new Map<string, string>()
  // 每个会话一个切分器实例：跨 delta 维持 think 标签的未闭合状态
  const thinkSplitter = new ThinkTagSplitter()
  // 思考档位装配（真值表见 @shared/model-thinking resolveThinkingLevel）：能力查询失败按
  // 「档位不可知」降级（不注入任何档），warn 留痕、不阻塞会话（与目录指南降级同口径）；
  // 查询须在 reloadProviders 之后，读到的是刚挂载的供应商层能力元数据
  const reasoningCapability = await resolveReasoningCapability(runtime, requestProvider, modelCall.model)
  // 偏好优先级：会话临时（对话输入区，不落盘） > 代理绑定（模型绑定页） > 目录默认档。
  // 能力（有哪些变体）只认目录事实；选择只决定用哪个变体，不制造能力
  const thinking = resolveThinkingLevel({
    levels: reasoningCapability?.efforts.map(effort => effort.id),
    defaultEffort: reasoningCapability?.defaultEffort,
    sessionPreference: options.thinkingLevel,
    bindingPreference: modelCall.thinkingLevel,
  })
  const reasoningEffort = thinking.effort
  // dsh 0.3：模型路由与推理档位作为 Agent 初始选项下发（selection 由 Agent 自身持久化）
  const sessionAgentOptions = {
    provider: requestProvider,
    model: modelCall.model,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort: dshLlm.ReasoningEffortId(reasoningEffort) }),
  }
  console.log(`[dsh-runtime] 会话思考档位：provider=${modelCall.provider} model=${modelCall.model} 档位能力=${reasoningCapability !== undefined} 偏好来源=${thinking.source} 绑定级=${modelCall.thinkingLevel ?? '(未设)'} 会话级=${options.thinkingLevel ?? '(未设)'} effort=${reasoningEffort ?? '(不注入)'}${thinking.degradedFrom ? ` 偏好漂移=${thinking.degradedFrom}` : ''}${thinking.cannotDisable ? ' 该模型无关闭档' : ''}`)
  // 代理采样温度：装配期一次性取自代理配置（resolveAgentModelCall 已归一，并按协议上限钳制），
  // 随身份下发；未设置即不注入（请求里不出现 temperature 键），上游不采信的场景由供应商自行处理
  console.log(`[dsh-runtime] 会话采样温度：provider=${modelCall.provider} model=${modelCall.model} 温度=${temperature ?? '(不注入)'}`)
  // 书名/作者名系统提示注入（封面图须把书名与作者文字渲染进画面）：书名/作者名经
  // getEffectiveNovelMeta 单一解析点（记录展示名 + 两级作者名回退；书号解耦后目录名是随机 ID，
  // 不得再用作书名）。全局会话/记录缺失返回 null = 显式跳过注入；失败为有意降级，warn 留痕
  const novelMetaText = identity
    ? await getEffectiveNovelMeta(identity.scope.novelId)
      .then(meta => meta ? `书名：${meta.title}\n作者名：${meta.author || '（未设置）'}` : null)
      .catch((error: unknown) => {
        console.warn('[dsh-runtime] 书名/作者名提示注入构建失败，会话将以无该上下文继续:', error)
        return null
      })
    : null
  const setupAgent: dshAgent.AgentSetup = (agentCtx, agent) => {
        // 代理身份登记（guard 与工具执行共用的 WeakMap）：未登记则 permissionDenyReason
        // 对一切工具调用 fail-closed 拒绝（含官方 subagent/skill 工具）
        if (identity) setAgentIdentity(agent, identity)
        // 官方 selection seam：把本会话档位写入每次模型请求配置（agent/request waterfall）。
        // effort 为 undefined 时 selection 不带 reasoningEffort——清掉任何继承档位，
        // 请求沿用供应商默认（模型不支持深度思考时即历史行为）
        dshAgent.installModelSelection(agentCtx)
        // 代理采样温度（官方 agent/request waterfall，与上面 selection 同一模式）：
        // 每次模型请求都把本代理的温度写进 call config；未设置时删键，保证
        // 「不设置不传入」对 resume 后的持久会话同样成立
        installAgentTemperature(agentCtx, temperature)
        agentCtx.on('agent/error', payload => {
          const err = payload.error as { message?: unknown; code?: unknown } | null
          let message: string
          if (err instanceof Error) message = err.message
          else if (typeof err?.message === 'string') message = err.message
          else message = String(payload.error)
          const rawCode = (payload.error as { code?: unknown } | null)?.code
          const code = typeof rawCode === 'string' ? rawCode : undefined
          runError = { message, ...(code ? { code } : {}) }
        })
        // 任务范围与读取范围先行：persona 之后、目录指南与工具段之前的硬边界；工具权限不变
        injectTaskScopePolicy(agentCtx.systemPrompt, taskScopePolicyText)
        injectReadPolicy(agentCtx.systemPrompt, readPolicyText)
        // 正文格式与产物冲突优先级：宿主常量承载的硬规则，覆盖存量工作空间（AGENTS.md 不再随包更新）
        injectWritingPolicy(agentCtx.systemPrompt, projectKind ?? null)
        // AGENTS.md 指令（全局 + 项目级）由 agent-instructions 插件注入（agent/pre-step 基线），
        // session.header.cwd（agents.create 的 meta.cwd）即插件的项目根定位起点
        injectDirectoryGuide(agentCtx.systemPrompt, directoryGuide)
        // 代理 persona 经官方 dsh-persona 行进入系统提示词；用户任务与外部资料保持 user/data 通道
        mountAgentPersona(agentCtx, identity?.persona)
        mountAgentWriteHint(agentCtx, promptTools)
        mountAgentWorkflowHint(agentCtx, promptTools)
        // 章节字数硬约束（静态政策，区间由 count_words / 写入回执自动核对）：按 count_words
        // 绑定裁决（未授权时注入点收 null，原文案会教授工具用法，见 workspace-context.buildWordCountPolicy）
        injectWordCountPolicy(agentCtx.systemPrompt, wordCountPolicyText)
        // 文件产出规则：按本会话实际工具面生成（write 未授权为空 → 不注入，模型无从感知该工具）
        if (fileOutputInstructionText) {
          agentCtx.systemPrompt.context({ name: 'inkmind:file-output', order: C().limits.fileOutputOrder, text: fileOutputInstructionText })
        }
        // 剧本正文代理专属：写稿前先调用 get_writing_params 取当前生效的单集时长口径（结构化 JSON 真源）
        if (identity?.agentId === C().agents.screenplayWriterId
          && promptTools.includes('get_writing_params')
          && C().writing.screenplayTimingInstruction) {
          agentCtx.systemPrompt.context({
            name: 'inkmind:screenplay-timing',
            order: C().limits.screenplayTimingPolicyOrder,
            text: C().writing.screenplayTimingInstruction,
          })
        }
        // 会话门控一次合流：绑定清单之外的工具、图像、技能、问答、toolsHidden 与调用方
        // denyTools 全部进入同一份 restrict + identity 名单，官方子代理桥据此逐层继承。
        // setup 时刻的注册表是最终形态（装配期已算好的绑定清单在此与它复核一次，
        // 让「装配期注册表尚未齐全」不会造成工具漏授权）。
        const registeredNames = agentCtx.tools.getAll().map(tool => tool.name)
        const sessionDeniedTools = identity
          ? collectSessionDeniedTools({
            registeredNames,
            allowedTools: identity.allowedTools,
            imageToolsVisible: identity.imageToolsVisible === true,
            skillToolsVisible: identity.skillToolsVisible === true,
            toolsHidden: identity.toolsHidden === true,
            questionsVisible: identity.questionsVisible !== false,
            readonlySession: identity.readonlySession === true,
            denyTools: identity.denyTools ?? [],
          })
          // 无身份会话（纯模型/预检/核验）：不得因为「没有身份」就退化成全量可见——resolvedAllowedTools
          // 已按 options.allowedTools 或零工具裁决（无 agentId 即空），复用同一份合流门控；
          // 图像/技能/问答门控也按显式 allowedTools 是否包含对应工具决定，只读会话继续收窄。
          // 此前这里只看 toolsHidden，模型能看见全部注册工具却每个调用都被 guard 以
          // EAGENT_SESSION 拒绝（白烧回合，且与「未绑定即不可见」的硬契约相悖）。
          : collectSessionDeniedTools({
            registeredNames,
            allowedTools: resolvedAllowedTools,
            imageToolsVisible: imageConfigured && resolvedAllowedTools.includes('generate_image'),
            skillToolsVisible: C().agents.skillToolNames.every(tool => resolvedAllowedTools.includes(tool)),
            toolsHidden: options.toolsHidden === true,
            questionsVisible: options.toolsHidden !== true && !(options.denyTools ?? []).includes('ask_user_question'),
            readonlySession: options.readonlySession === true,
            denyTools: options.denyTools ?? [],
          })
        if (identity) identity.sessionDeniedTools = sessionDeniedTools
        if (sessionDeniedTools.length > 0) agentCtx.tools.restrict({ deny: sessionDeniedTools })
        // 书名/作者名块：order imageGeneration.metaContextOrder（97）排在目录指南（95）与
        // 字数政策（96）之后（systemPrompt.context 按 order 升序排版，本块最后出现；
        // 改动任一侧须核对相对顺序）
        if (identity && novelMetaText) {
          agentCtx.systemPrompt.context({ name: 'inkmind:novel-meta', order: C().imageGeneration.metaContextOrder, text: novelMetaText })
        }
        if (identity) {
          agentCtx.on('subagent/start', info => {
            // 键格式与身份桥 relay 的 childTaskId（subagent:<id>）统一：渲染端 message-stream
            // 按 subTaskId 精确匹配建卡/寻卡，裸 id 会使同一子会话裂成两张卡片
            emit({ type: 'sub_session', subTaskId: subagentTaskId(info.id), agentId: identity.agentId, phase: 'start', depth: (identity.depth ?? 0) + 1 })
          })
          agentCtx.on('subagent/end', info => {
            const subTaskId = subagentTaskId(info.id)
            // 子会话终态即其任务终态：释放该子任务名下的在途章节草稿（与身份桥孙代理收口同口径）
            discardDraftsForTask(subTaskId)
            const outcome = subagentEndOutcome(info)
            if (outcome.kind === 'done') {
              emit({ type: 'sub_session', subTaskId, agentId: identity.agentId, phase: 'done', summary: outcome.summary })
            } else {
              emit({ type: 'sub_session', subTaskId, agentId: identity.agentId, phase: 'error', error: outcome.error })
            }
          })
        }
        // 流式增量与 usage chunk 走 agent/assistant-stream 帧（dsh 起 assistant/chunk 会话事件已移除，
        // 落盘的 assistant/message 内嵌紧凑 stream 仅供持久化，实时打字机效果依赖瞬时帧）
        agentCtx.on('agent/assistant-stream', ({ frame }: { frame: dshAgent.AssistantStreamFrame }) => {
          if (frame.type !== 'chunk') return
          if (frame.chunk.type === 'usage') {
            emitContextUsage(frame.chunk.usage)
          } else {
            processStreamChunk(frame.chunk, thinkSplitter, emit)
          }
        })
        agentCtx.on('session/event', (session: dshSession.Session, event: dshSession.SessionEvent) => {
          if (session.id !== sessionId) return
          if (event.type === 'request/context') {
            // core 回传的 provider 是派生键：展示层（用量条供应商名经 providerName 已稳定）与
            // 绑定前缀比对都认原始 id，映射回原始路由再发射
            requestContext = { ...event.data, provider: modelCall.provider, model: modelCall.model }
            emitContextUsage()
          } else if (event.type === 'assistant/message') {
            recordFinalUsage(event.data.usage, event.data.turn, event.data.step)
            emitContextUsage(event.data.usage)
          } else if (event.type === 'turn/end') {
            const reason = event.data.reason?.kind ?? 'unknown'
            turnEndReasons.push(reason)
            // 本轮流式增量已全部到达：先冲刷 think 切分器扣留的标签前缀残留（按当前模式归属），
            // 再发 turn_end——顺序保证订阅方先收到完整正文再进入终态处理（续写轮不携带残留）
            flushThinkSplitter(thinkSplitter, emit)
            emit({ type: 'turn_end', turn: event.data.turn, reason: normalizeTurnEndReason(reason), seq: Number(event.seq) })
          } else {
            processSessionEvent(event, toolCallNames, emit)
          }
        })
  }
  // fork 种子的继承切点：有标记即按 seeded 建会话（header 与继承长度必须成对回传）；
  // 空前缀种子（重置会话）没有标记，按普通新会话建（isSeeded 缺省 = false）
  const inheritedEventCount = options.seed ? inheritedCutOfSeed(options.seed) : undefined
  let restoredFromPersistence = false
  const handle: AgentHandle = options.persistentId
    ? (options.seed
      // fork 回退：以种子历史直接建会话（seed 连续自 seq 0），不复用磁盘日志
      ? await runtime.core.agents.create({
        sessionId,
        meta: inheritedEventCount === undefined ? { cwd } : { cwd, isSeeded: true },
        ...(inheritedEventCount === undefined ? {} : { inheritedEventCount: dshSession.SessionLogOffset(inheritedEventCount) }),
        seed: [...options.seed],
        agentOptions: sessionAgentOptions,
        setup: setupAgent,
      })
      : await runtime.core.agents.resume({
        resumeSessionId: dshSession.SessionId(options.persistentId),
        agentOptions: sessionAgentOptions,
        setup: setupAgent,
      }).then((resumed) => {
        restoredFromPersistence = true
        return resumed
      }).catch(async (err: unknown) => {
        // 无持久化产物（首次对话）或日志损坏：回退新建（复用本次 sessionId：持久会话由
        // persistentId 稳定派生，后续轮次仍可 resume 到同一 id；瞬态会话则是 inkmind-<uuid>），warn 留痕
        console.warn('[dsh-runtime] 持久会话 resume 失败，回退新建会话:', err)
        return runtime.core.agents.create({
          sessionId,
          meta: { cwd },
          agentOptions: sessionAgentOptions,
          setup: setupAgent,
        })
      }))
    : await runtime.core.agents.create({
      sessionId,
      meta: { cwd },
      agentOptions: sessionAgentOptions,
      setup: setupAgent,
    })

  const agent = handle.agent
  // dsh 0.3 的模型选择持久化在会话日志（modelSelection 投影）：resume 或 fork 种子都带着历史日志，
  // agentOptions 只是「尚无选择时的回退」，不会覆盖历史记录的旧选择。当前绑定/本次显式切换的模型
  // 与思考档位必须经官方 agent.model.select() 落一条 model/selection 事件，下一次请求（及模型
  // 切换提示）才跟随新路由；全新空会话没有历史，agentOptions 直接生效，无需补。
  if (restoredFromPersistence || (options.seed?.length ?? 0) > 0) {
    const model = (agent as unknown as { model?: { select?: (selection: { provider: string; model: string; reasoningEffort?: dshLlm.ReasoningEffortId }) => void } }).model
    if (typeof model?.select === 'function') model.select(sessionAgentOptions)
  }
  // 本会话已投进官方 inbox 的待送达消息（id → 消息）：removePending 需要原消息对象，
  // 且是「宿主台账 ↔ 驱动 inbox」对账的凭据（id 在 append/splice 间稳定）
  const pendingByDshId = new Map<string, ReturnType<typeof dshLlm.createUserMessage>>()
  // 待送达消息被驱动器认领的观察点（steer=next-step / followup=next-turn 共用）：
  // 渲染层据此把「待插入」徽标转为已送达。消息标识在投递时由本会话登记
  agent.ctx.on('agent/inbox/claimed', (payload: { message: { id: unknown }; turn: number }) => {
    const claimedId = String(payload.message.id)
    // 已认领的消息不可能再被撤回：从宿主台账摘除，避免长会话每插话/排队一次就永久
    // 留一份消息对象（含全文）到会话销毁为止。
    pendingByDshId.delete(claimedId)
    emit({ type: 'pending_claimed', messageId: claimedId, turn: payload.turn })
  })
  try {
    // 代理建会话异步收尾（setup 发布、持久层挂载）在此 settle：失败即建会话失败
    await agent.whenIdle()
    // 权限模式的沙箱轴：建会话时按当前模式写一条 `sandbox/mode` 事件。
    // 官方策略是逐会话状态，新会话若不写就会落回部署默认（danger-full-access），
    // 用户选了「仅可查看」却发现新会话照样能写——档位必须随会话诞生就生效。
    const initialSandboxMode = options.sandboxMode
    if (initialSandboxMode) {
      try {
        dshSandboxPolicy.setSandboxMode(agent.session, initialSandboxMode as never)
      } catch (error) {
        writeLog('warn', 'agent', `sandbox_mode_seed_failed mode=${initialSandboxMode}: ${describeError(error)}`)
      }
    }
  } catch (err) {
    // 建会话失败时销毁句柄，避免半建会话泄漏
    await handle.dispose().catch(() => {})
    throw err
  }

  let unregisterSandbox: (() => void) | undefined
  const facade: DshSession = {
    nativeAgent: agent,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    promptMessageId() {
      return lastPromptMessageId
    },
    abort() {
      // 停止清空官方 inbox（默认语义）：在途生成停下；未送达消息由宿主台账持有，
      // 收尾后按投递意图重新投递（插话续跑为后继任务 / 排队停放待下一次正常收尾），不静默丢失
      agent.cancel({ kind: 'user' })
    },
    steer(text) {
      // 官方 dsh inbox 的 next-step 边界：当前步骤收尾后的下一个步骤立即送达，不打断在途生成
      const message = dshLlm.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
      pendingByDshId.set(String(message.id), message)
      agent.steer(message)
      return String(message.id)
    },
    followup(text) {
      // 官方 dsh inbox 的 next-turn 边界：运行中提交排在当前轮收尾之后，空闲时立即开轮
      const message = dshLlm.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
      pendingByDshId.set(String(message.id), message)
      agent.followup(message)
      return String(message.id)
    },
    removePending(messageId) {
      const message = pendingByDshId.get(messageId)
      if (!message) return false
      const removed = agent.inbox.remove(message.id)
      if (removed) pendingByDshId.delete(messageId)
      return removed
    },
    pending() {
      const project = (message: { id: unknown; content: readonly unknown[] }) => ({
        id: String(message.id),
        text: contentBlockText(message.content),
      })
      return {
        nextStep: agent.inbox.nextStep.map(project),
        nextTurn: agent.inbox.nextTurn.map(project),
      }
    },
    async prompt(text) {
      // 每轮清空上一轮错误：lastRunError 是「本轮失败原因」的读取面，残留旧错误会让
      // 本轮空产出被误报成上一轮的供应商错误，也会让限流退避按旧错误触发。
      runError = undefined
      const seqBefore = agent.session.seq
      const message = dshLlm.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
      lastPromptMessageId = String(message.id)
      agent.followup(message)
      await agent.whenIdle()
      let output = ''
      let interrupted = false
      // dsh 起 session.events 移除，snapshotEvents(fromSeq) 直接给出本轮新增事件（含起点）
      for (const event of agent.session.snapshotEvents(seqBefore)) {
        if (event.type === 'assistant/message') {
          // 覆盖而非累积：工具循环每步各产生一条 assistant/message，返回值代表最终回复；
          // 中间过渡文本已由流式 text_delta 送达订阅方
          output = stripThinkTags(event.data.message.content.filter(block => block.type === 'text').map(block => block.text).join(''))
          if (event.data.interrupted) interrupted = true
        }
      }
      return { text: output, interrupted }
    },
    async dispose() {
      unregisterSandbox?.()
      unregisterSandbox = undefined
      // 持久会话先冲刷再销毁：dispose 会移除会话并释放句柄，未冲刷的尾段日志将不可恢复。
      // flush 是会话门面契约的可选能力（测试替身的 core.sessions 未必实现）：缺失即跳过
      const sessionStore = runtime.core.sessions as { flush?: (session: unknown) => Promise<unknown> }
      if (typeof sessionStore.flush === 'function') {
        await sessionStore.flush(agent.session).catch((error: unknown) => {
          writeLog('warn', 'agent', `会话落盘失败（销毁继续，尾段日志可能缺失）: ${describeError(error)}`)
        })
      }
      await handle.dispose()
      // 瞬态会话（无 persistentId：一致性/工作流/委派等一次性会话）jsonl 产物自清理：
      // 持久化后端对每个会话落盘，瞬态 ID 为随机 UUID 无 prune 入口，不清理则
      // .inkmind/sessions/ 随使用次数无界增长；prune 失败留痕不抛（清理语义非 dispose 前置条件）
      if (!options.persistentId) await prunePersistedSession(String(sessionId), options.cwd)
    },
    lastRunError() {
      return runError
    },
    lastTurnEndReason() {
      return turnEndReasons[turnEndReasons.length - 1] ?? 'unknown'
    },
    sessionSeq() {
      return Number(agent.session.seq)
    },
    async flush() {
      const sessionStore = runtime.core.sessions as { flush?: (session: unknown) => Promise<unknown> }
      if (typeof sessionStore.flush === 'function') await sessionStore.flush(agent.session)
    },
    forkSeedThrough(boundary) {
      const seq = Number(agent.session.seq)
      if (!Number.isInteger(boundary) || boundary < 0 || boundary >= seq) {
        throw new Error(`回退边界无效：${boundary}（当前会话长度 ${seq}）`)
      }
      return dshSession.buildForkSeed(
        agent.session.snapshotEvents(dshSession.SessionLogOffset(0), dshSession.SessionLogOffset(boundary + 1)),
        dshSession.SessionSeq(boundary),
      )
    },
    snapshotPrefix(boundary) {
      const seq = Number(agent.session.seq)
      if (!Number.isInteger(boundary) || boundary < 0 || boundary >= seq) {
        throw new Error(`回退边界无效：${boundary}（当前会话长度 ${seq}）`)
      }
      return [...agent.session.snapshotEvents(dshSession.SessionLogOffset(0), dshSession.SessionLogOffset(boundary + 1))]
    },
    anchorSeqOfUserMessage(messageId) {
      return anchorSeqInEvents(agent.session.snapshotEvents(), messageId)
    },
    async runCommand(command, input) {
      const commands = runtime.ctx.get('commands' as never) as CommandsServiceShape | undefined
      if (!commands) throw new Error('命令面未装配（dsh-commands 未挂载）')
      const line = input?.trim() ? `/${command} ${input.trim()}` : `/${command}`
      const settled = await commands.execute(agent, line, [], new AbortController().signal)

      if (!settled) return { success: false, error: `未知命令 /${command}` }
      // 官方命令面的 error 文本即用户可读原因（如无可压缩历史）：经 error 透出，
      // 渲染层 toast 直接展示，避免「执行失败」空消息无从排障
      return settled.result.kind === 'success'
        ? { success: true, ...(settled.result.text ? { output: settled.result.text } : {}) }
        : { success: false, error: settled.result.text || `命令 /${command} 执行失败` }
    },
    applySandboxMode(mode) {
      // 官方写路径：切换**就是**一条 `sandbox/mode` 事件，没有带外改状态。
      // 事件经会话日志持久化，重启回放后档位仍生效；下一次受限调用（文件写）即按新档位裁决。
      const policy = runtime.ctx.get('sandboxPolicy' as never) as { resolve?: unknown } | undefined
      if (!policy) return false
      try {
        // setSandboxMode 是官方导出的唯一写入函数（lib/index.js 尾部导出）
        dshSandboxPolicy.setSandboxMode(agent.session, mode as never)
        writeLog('info', 'agent', `sandbox_mode_applied mode=${mode} agent=${agent.id}`)
        return true
      } catch (error) {
        writeLog('warn', 'agent', `sandbox_mode_apply_failed mode=${mode}: ${describeError(error)}`)
        return false
      }
    },
    currentSandboxMode() {
      const policy = runtime.ctx.get('sandboxPolicy' as never) as {
        resolve?: (request: { session?: unknown }) => { mode?: string } | undefined
      } | undefined
      if (!policy?.resolve) return undefined
      try {
        return policy.resolve({ session: agent.session })?.mode
      } catch {
        return undefined
      }
    },
  }
  // 权限模式切换广播：SessionManager 自管句柄之外的在跑会话（跨书委派 / 对外 MCP / 工作流单元）
  // 也必须跟随工作空间档位；dispose 同步注销，防长驻进程持有旧句柄。
  if (identity && scope && options.trackSandboxMode !== false) {
    unregisterSandbox = registerSandboxModeSession(scope.novelId, facade)
  }
  return facade
}

/** 与官方 JSONL 后端 encodeSegment 同构的会话目录段编码（运行时未引导时定位磁盘产物用） */
function encodeSessionDirSegment(raw: string): string {
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

/** 运行时未引导时的持久会话产物清理：从 cwd 向上找 `.inkmind/sessions`，按编码后的会话目录名
 *  在所有项目目录下删除。产物目录布局由官方 JSONL 后端固定（project/session），不依赖运行时服务。 */
async function prunePersistedArtifactsWithoutRuntime(persistentId: string, cwd: string): Promise<void> {
  const roots: string[] = []
  let cursor = resolve(cwd)
  for (;;) {
    const candidate = join(cursor, INKMIND_DIR, C().paths.sessionsDir)
    if (!roots.includes(candidate)) roots.push(candidate)
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  const segment = encodeSessionDirSegment(persistentId)
  for (const root of roots) {
    if (!existsSync(root)) continue
    const projects = await readdir(root, { withFileTypes: true })
    for (const project of projects) {
      if (!project.isDirectory() || project.isSymbolicLink()) continue
      const projectDir = join(root, project.name)
      const entries = await readdir(projectDir, { withFileTypes: true })
      const match = entries.find(entry => entry.name === segment && entry.isDirectory() && !entry.isSymbolicLink())
      if (!match) continue
      const sessionDir = join(projectDir, match.name)
      await rm(sessionDir, { recursive: true, force: true })
      writeLog('info', 'agent', `prune_persisted_session id=${persistentId} dir=${sessionDir}`)
    }
  }
}

/** 删除持久会话产物（clearSession/newSession 语义）：经持久化后端 locate 定位目录后整目录删除。
 *  运行时未引导（重启后删除历史/瞬态会话清理）时走磁盘布局直定位，不得静默 no-op 留下可被 resume 复活的产物；
 *  删除失败留痕不抛（清理语义非会话前置条件）。 */
export async function prunePersistedSession(persistentId: string, cwd: string): Promise<void> {
  const runtime = runtimePromise ? await runtimePromise.catch(() => null) : null
  if (!runtime) {
    if (!persistentId) return
    try {
      await prunePersistedArtifactsWithoutRuntime(persistentId, cwd)
    } catch (err) {
      console.warn(`[dsh-runtime] 持久会话产物定位失败 id=${persistentId} cwd=${cwd}:`, err)
    }
    return
  }
  // 经公开 API resolveCurrentLog 定位会话当前代产物（此前 as never 调 TS-private locate()，
  // 升级改名即静默破坏 prune）：返回 undefined = 会话未落盘（无产物可删），no-op 安全。
  // cwd 仅用于早期日志说明（产物目录由持久化后端按会话 ID 编码，不含调用方 cwd）
  const persistence = runtime.ctx.get('sessionPersistence' as never) as {
    resolveCurrentLog?(id: unknown, signal?: AbortSignal): Promise<string | undefined>
  } | undefined
  let logPath: string | undefined
  try {
    logPath = await persistence?.resolveCurrentLog?.(dshSession.SessionId(persistentId))
  } catch (err) {
    console.warn(`[dsh-runtime] 持久会话产物定位失败 id=${persistentId} cwd=${cwd}:`, err)
    return
  }
  if (!logPath) return
  const sessionDir = dirname(logPath)
  try {
    await rm(sessionDir, { recursive: true, force: true })
    // 销毁留痕（递归删除会话整目录不可逆，事后排查唯一凭据）
    writeLog('info', 'agent', `prune_persisted_session id=${persistentId} dir=${sessionDir}`)
  } catch (err) {
    console.warn(`[dsh-runtime] 持久会话产物删除失败 id=${persistentId} dir=${sessionDir}:`, err)
  }
}

/** max-tokens 续写（提示词与次数上限）真源 defaults/constants.json：
 *  limits.outputContinuationPrompt / agentContext.maxOutputContinuations，promptWithContinuation 内直读 C() */

/**
 * 驱动一次 prompt 并在 max-tokens 截断时自动续写。
 *
 * 推理模型单轮输出预算可能被思考全部消耗（或产出在可见正文前被截断）：turn 以 max-tokens 结束且正文为空，
 * 调用方若按「未收到回复内容」处理会丢弃已流式送达的推理并误报失败。此处对「上一轮截断且尚无任何可见产出」
 * 在同会话内补发续写提示让模型接着写完；已有可见产出（正文文本/文件写入）时保持既有截断标记路径，不续写。
 *
 * @param guards.hasOutput 本任务是否已有可见产出（正文文本/文件写入）；为真则无需续写
 * @param guards.aborted 调用方中止信号：两轮 prompt 之间检查，避免中止后继续烧 token
 */
/** 会话续写策略的轻量实现见 session-prompt，本处再导出保持运行时内部口径 */
export { promptWithContinuation } from './session-prompt.js'

