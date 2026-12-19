// 07-settings IPC 处理器
import { ipcMain, BrowserWindow, dialog, shell, app } from 'electron'
import { randomUUID } from 'node:crypto'
import { C } from '../../shared/app-config.js'
import { replacePlaceholder } from '../../shared/text-template.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { agentIds, agentLabels, isAgentScope, type AgentId } from '../../shared/types/agent.js'
import type { WindowManager } from '../window-manager.js'
import { reloadAppConstants } from '../app-config.js'
import { getWorkspaceRoot, readAppConfigStrict, writeAppConfig, migrateWorkspace } from '../fs/workspace-init.js'
import { resetWorkspaceToFactory } from '../fs/factory-reset.js'
import { applyThemeVariant, applyThemePalette, getCurrentThemeVariant, getCurrentThemePalette } from '../theme.js'
import { applyFactoryResetRuntimeRefresh } from './factory-reset-common.js'
import { SafeStorageHelper } from '../safe-storage.js'
import { readJson, writeJson, writeTextAtomically } from '../fs/json-ops.js'
import { loadAuthMap, saveAuthMap } from '../fs/local-credentials.js'
import {
  readAgentPresetsFile,
  writeAgentPresetsFile,
} from '../agent/agent-presets.js'
import {
  defaultPersona,
  type AgentPresetsConfig,
} from '../fs/agent-presets-format.js'
import { saveTemplate, deleteTemplate, resetTemplatesToDefaults, mergeFactoryTemplates, listAllTemplates } from '../pipeline/template-store.js'
import { hasActiveRun } from '../pipeline/run-registry.js'
import { isImportRunning } from '../agent/import-staging.js'
import { applySandboxModeToAllTrackedSessions } from '../agent/session-sandbox-registry.js'
import { getSessionManager } from './agent.js'
import { effectiveToolBindings, effectiveScopes, effectiveDirectoryMapping, defaultScopeFor, persistToolBindings, persistScopes, type ScopeMatrix } from '../fs/agent-config.js'
import { normalizeToolBindingEntries } from '../fs/tool-binding-edit.js'
import { readBundledToolBindings } from '../fs/builtin-defaults.js'
import { reseedAgentConfig } from '../fs/workspace-seed.js'
import { join, resolve, normalize, parse } from 'node:path'
import { copyFile, readFile } from 'node:fs/promises'
import { pathContains } from '../fs/path-fence.js'
import { existsSync, statSync } from 'node:fs'
import { normalizeSelectionActions } from '../../shared/selection-actions.js'
import { isAdvancedObject, isReasoningEffortsShape } from '../../shared/provider-advanced.js'
import { PREFERENCE_LEVELS, THINKING_LEVELS, sanitizeModelReasoningEfforts, validateReasoningEffortsDeclaration } from '../../shared/reasoning-efforts.js'
import { THINKING_AUTO } from '../../shared/model-thinking.js'
import { normalizeAgentTemperature } from '../../shared/model-temperature.js'

/** 思考档位偏好词表（@shared/reasoning-efforts PREFERENCE_LEVELS：pi-ai 协议档位；
 *  绑定偏好与模型声明共用同一份取值域） */
const THINKING_LEVEL_IDS = PREFERENCE_LEVELS as readonly string[]

/** 档位偏好归一：'auto' 与非法值一律归到 undefined（=「默认」/ 跟随目录默认档），
 *  避免把 auto 当成一个具体档位在文件与 IPC 之间来回搬运。
 *  只归一取值，键名由调用方决定（代理级 thinkingLevel / 默认级 defaultThinkingLevel） */
function normalizeThinkingLevel(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || value === THINKING_AUTO || !THINKING_LEVEL_IDS.includes(value)) return undefined
  return value
}
import { modelListEndpointPlan } from '../../shared/model-endpoint.js'
import { normalizeDiscoveredModelEntry, type DiscoveredModelEntry } from '../../shared/model-discovery.js'
import { normalizeAgentSuggestionsMap } from '../../shared/agent-suggestions.js'
import { normalizeFontSizes } from '../../shared/font-sizes.js'
import { assertToolsAllowedForScope } from '../../shared/tool-catalog.js'
import { resolveAllowedTools } from '../agent/tool-binding.js'
import { mcpServerOf, mcpWildcardOf, toolGroupOf, toolLabelOf } from '../../shared/tool-catalog.js'
import { mkdir, rm } from 'node:fs/promises'
import { withWorkspaceMutationLock } from '../fs/workspace-path-guard.js'
import { readGlobalInstructions } from '../agent/workspace-context.js'
import { reinitFileLogging, resolveLogsDir, writeLog } from '../logger.js'
import { getMcpServers, saveBuiltinToolIntent, getBuiltinToolIntents, getCompactionSummarizer, saveCompactionSummarizer, getApprovalMode, saveApprovalMode, getTraySettings, saveTraySettings, saveModelGatewaySettings } from '../settings/runtime-settings.js'
import { applyModelGateway, modelGatewayOptions, modelGatewayState, rotateModelGatewayKey } from '../agent/model-gateway.js'
import { builtinToolDef, builtinToolDefs, builtinToolStatuses, saveBuiltinToolKey, saveBuiltinToolVariables, validateBuiltinToolVariables } from '../tools/builtin-tools.js'
import { loadDshRuntime } from '../agent/dsh-runtime-loader.js'
import { readModelsFile, readBindingsFile, DEEPSEEK_NATIVE_API, DEEPSEEK_NATIVE_ROUTE_ID, type ModelsFile, type ProviderEntry, type ProviderModelEntry } from '../fs/models-config.js'
/** 官方目录供应商按需加载（连到 pi-ai 供应商目录，模块求值 ~0.6s，不得进入入口 chunk） */
const loadProviderCatalog = (): Promise<typeof import('../agent/provider-catalog.js')> =>
  import('../agent/provider-catalog.js')
import { requireRecord as validateRecord, requireString as validateString } from './validation.js'
import { invalidConfigInput as invalidSettingsInput, requireInkmindDir, assertValidHttpUrl, readLimitedJsonResponse } from './provider-validation.js'
import { requireWorkspaceRoot } from './workspace-dir.js'
import { exportSettingsArchive, importSettingsArchive } from '../fs/transfer.js'
import { buildDiagnosticsArchive } from '../diagnostics/export.js'
import type { DiagnosticsExportMode, DiagnosticsExportResponse } from '../../shared/types/diagnostics.js'
import { clearCustomAgentModelRefs, listCustomAgents } from '../fs/custom-agent-store.js'
import type { ToolBindingAgentRow, ToolBindingMcpRow, ToolBindingToolRow } from '../../shared/types/plan-features.js'
import { withConfigWriteLock, withSettingsFileLock } from '../settings/settings-write-queue.js'

import { withProviderConfigTransaction, writeProviderConfigPair } from '../settings/provider-config-transaction.js'
import { resolveAppVersion } from '../app-version.js'
import { sendRendererEvent } from '../renderer-events.js'

import { describeError } from '../../shared/error-text.js'
import { isApprovalMode, sandboxModeForApproval } from '../../shared/types/approval.js'
/** 默认代理绑定骨架（agentId + 中文名）：从 agents.labels（agentLabels()）派生（单一真源，消除 12 对字面量双写）；
 *  键序即展示序（general 居首），消费方经 .map(([agentId, agentName]) => …) 解构。
 *  惰性函数（main 禁止模块顶层 C()）：调用点均在 IPC handler 内，常量已装载 */
export function defaultAgentBindings(): Array<[AgentId, string]> {
  return Object.entries(agentLabels()) as Array<[AgentId, string]>
}

// ── 设置页「测试连接」的本次运行期结果（主进程内存态，不落 models.json）──
// 结果只对当前进程有效：重启应用清空；改供应商配置、编辑/删除模型时作废，避免把过期绿点当现状。
interface ModelTestResult {
  status: 'passed' | 'failed'
  reason?: string
}

const modelTestResults = new Map<string, ModelTestResult>()
/** 供应商测试结果代际：作废结果时递增；在途测试晚到只回执不写回，避免过期结果复活/泄漏条目 */
const modelTestEpochs = new Map<string, number>()

/** 测试结果键：模型段归一为不带 provider 前缀的裸 ID（MODEL_LIST 按同一形态查找） */
function modelTestKey(providerId: string, modelId: string): string {
  const prefix = `${providerId}:`
  const bare = modelId.startsWith(prefix) ? modelId.slice(prefix.length) : modelId
  return `${providerId}:${bare}`
}

function setModelTestResult(providerId: string, modelId: string, status: ModelTestResult['status'], reason?: string): void {
  modelTestResults.set(modelTestKey(providerId, modelId), {
    status,
    ...(reason ? { reason } : {}),
  })
}

/** 作废某供应商下全部测试结果（供应商端点/Key/模型集变更后调用） */
function clearModelTestResults(providerId: string): void {
  modelTestEpochs.set(providerId, (modelTestEpochs.get(providerId) ?? 0) + 1)
  const prefix = `${providerId}:`
  for (const key of modelTestResults.keys()) {
    if (key.startsWith(prefix)) modelTestResults.delete(key)
  }
}

async function refreshModelGateway(): Promise<void> {
  await applyModelGateway(app.getPath('userData')).catch(error => {
    writeLog('warn', 'settings', `模型配置变更后网关重算失败: ${describeError(error)}`)
  })
}

/** 作用域保存后的警示（§3.3 目录映射防绕过 + §六风险表「小说窗无可用代理」）：
 *  保存已生效，警示仅作事后提示——目录映射条目在运行时由 effectiveDirectoryMapping 消费点
 *  过滤 scope=list（该目录回落手动触发），无需阻断保存 */
async function scopeSaveWarnings(inkmindDir: string, matrix: ScopeMatrix): Promise<string[]> {
  const warnings: string[] = []
  try {
    const labels = agentLabels()
    const mapping = await effectiveDirectoryMapping(inkmindDir)
    const mapped = [...new Set(Object.values(mapping))]
      .filter(agentId => (matrix[agentId] ?? defaultScopeFor(agentId)) === 'list')
      .map(agentId => labels[agentId as AgentId] ?? agentId)
    if (mapped.length > 0) warnings.push(replacePlaceholder(C().agents.scopeWarnings.directoryMapped, '{names}', mapped.join('、')))
    const anyNovelSide = Object.keys(labels).some(agentId => {
      const scope = matrix[agentId] ?? defaultScopeFor(agentId)
      return scope === 'novel' || scope === 'both'
    })
    if (!anyNovelSide) warnings.push(C().agents.scopeWarnings.noNovelAgent)
  } catch (err) {
    // 警示是附加信息：读取失败不阻断保存成功回执（消费点运行时另有过滤兜底）
    console.warn('[settings] 作用域保存警示计算失败:', err)
  }
  return warnings
}

// 可调参数真源 defaults/constants.json 的 misc 段（C().misc 同步直读，引导期已装载）；
// 工具全集真源是本次运行的 dsh 注册表（runtimeToolNames），新增工具无需人工同步本文件

// ipc/validation.ts 的薄包装：本文件错误统一携带 EAGENT_CONFIG 编码（渲染端据此归类展示），
// 校验语义（非空、trim、\0 拒绝、缺省长度上限）与共享实现同源（validation.requireStringDefaultMaxLength）
function requireRecord(data: unknown, message: string): Record<string, unknown> {
  return validateRecord(data, message, invalidSettingsInput)
}

function requireString(data: Record<string, unknown>, key: string, message: string): string {
  return validateString(data[key], message, C().validation.requireStringDefaultMaxLength, invalidSettingsInput)
}

// 设置文件读改写串行锁（PROVIDER_SAVE/PROVIDER_DELETE/MODEL_SAVE/BINDING_SAVE 等共用一条队列）：
// 并发 IPC 对 models.json/model-bindings.json/local/auth.json/权限矩阵等的读-改-写无锁会互相覆盖丢写入。
// 队列本体收敛到 settings/settings-write-queue.ts 共享模块 withSettingsFileLock：ipc/image.ts 的
// 图像供应商写路径（同样读改写 models.json/auth.json）并入同一条队列——两模块各持一把锁时
// 互斥承诺落空，对话供应商保存与图像供应商保存并发交错会后写者以旧快照整档覆盖（auth.json 的
// API Key 条目被无声销毁）。注意本队列只覆盖 .inkmind 下的设置文件；config.json（应用配置）
// 的写路径走同模块的 withConfigWriteLock 共享锁（AUTHOR_SAVE/THEME_SET/WORKSPACE_MIGRATE 三方共用）。
// 队尾恒 settle 以延续队列，rejection 语义保留给调用方

/** 工作空间守卫单一入口：未初始化统一抛「工作空间未初始化」（全部依赖工作空间的 SETTINGS_* 通道同口径）。
 *  静默返回空值会让渲染端落入空态误导用户以为配置丢失；抛错后 store 的 catch 展示错误与选择工作空间引导 */
// 工作空间迁移重入互斥：迁移入口有两处（设置窗口/列表窗口的「选择目录」），并发触发会让两个
// 调用交错执行关窗循环与 migrateWorkspace 的 moveDirectory/回滚，产生半搬迁状态。二次进入直接拒绝。
let workspaceMigrating = false

// 恢复出厂设置：执行段重入互斥 + 本会话完成标记（重启入口的前置校验）。
// 执行段会关闭全部小说窗口并清盘，二次进入必须直接拒绝；重启只应在完成重置后触发。
let factoryResetRunning = false
let factoryResetApplied = false
let factoryResetRestartScheduled = false

/** 工作空间迁移前置忙判定：与恢复出厂同源（在途 AI 任务 / 流水线 / 导入都在写旧根目录） */
async function assertWorkspaceMigrationIdle(): Promise<void> {
  if (getSessionManager()?.hasActiveTasks()) throw invalidSettingsInput('有 AI 任务、流水线或导入正在进行，请等待完成或中止后再迁移工作空间')
  const config = await readAppConfigStrict()
  for (const novel of config.novels) {
    if (typeof novel.id !== 'string' || !novel.id) continue
    if (hasActiveRun(novel.id) || isImportRunning(novel.id)) {
      throw invalidSettingsInput('有 AI 任务、流水线或导入正在进行，请等待完成或中止后再迁移工作空间')
    }
  }
}

/** 恢复出厂设置前置忙判定：在途 AI 任务 / 流水线运行 / 导入均拒绝——三者都在重置中被抽掉
 *  配置（关窗只能中止会话，不能保证后台任务/失败写盘收口）。会话侧经 SessionManager 全量裁决
 *  （含列表页 __global__ 会话），流水线与导入逐书枚举。 */
async function assertFactoryResetIdle(): Promise<void> {
  if (getSessionManager()?.hasActiveTasks()) throw invalidSettingsInput(C().factoryReset.ui.busy)
  const config = await readAppConfigStrict()
  for (const novel of config.novels) {
    if (typeof novel.id !== 'string' || !novel.id) continue
    if (hasActiveRun(novel.id) || isImportRunning(novel.id)) throw invalidSettingsInput(C().factoryReset.ui.busy)
  }
}

/** 已注册自定义代理 id 集合（代理快捷建议表键域裁剪：清单损坏/缺失按空集处理，只留内置键） */
async function registeredCustomAgentIds(root: string): Promise<ReadonlySet<string>> {
  const records = await listCustomAgents(join(root, INKMIND_DIR))
  return new Set(records.map(record => record.id))
}

/** 收集供应商的完整模型 ID（providerId:modelId）；onlyEnabled 用于新增/改绑，保留旧绑定时须取全集 */
function collectModelIds(models: ModelsFile, onlyEnabled = false): Set<string> {
  return new Set(models.providers
    .filter(provider => !onlyEnabled || provider.enabled !== false)
    .flatMap(provider => (provider.models ?? []).map(model => `${provider.id}:${model.id}`)))
}

/** 官方目录供应商模型并入合法性集合；目录条目同样受供应商启停约束 */
function addCatalogProviderIds(
  modelIds: Set<string>,
  models: ModelsFile,
  catalog: typeof import('../agent/provider-catalog.js'),
  onlyEnabled = false,
): void {
  for (const provider of models.providers) {
    if (provider.catalog !== true || (onlyEnabled && provider.enabled === false)) continue
    for (const modelId of catalog.catalogModelIds(provider.id)) modelIds.add(`${provider.id}:${modelId}`)
  }
}

/** 设置包导入后的模型引用清洗：导入包只带绑定表，不带供应商/模型（models.json 明确排除）。
 *  跨设备导入的绑定必然指向本机不存在的 provider/model；BINDING_SAVE 会因悬空引用拒绝**整笔**
 *  提交，于是用户连温度/思考档位都改不了（唯一出路是手改文件或恢复出厂）。
 *  这里按 BINDING_SAVE 的同一合法集（models.json ∪ 官方目录）清洗一次：
 *  悬空引用置空、变体随模型清空、温度保留（代理级配置与模型无关）。返回被清掉的引用数。 */
async function sanitizeImportedModelBindings(root: string): Promise<number> {
  const inkmindDir = join(root, INKMIND_DIR)
  const bindingPath = join(inkmindDir, C().paths.modelBindingsFile)
  const current = await readBindingsFile(bindingPath)
  const models = await readModelsFile(join(inkmindDir, C().paths.modelsFile))
  const modelIds = collectModelIds(models)
  addCatalogProviderIds(modelIds, models, await loadProviderCatalog())
  const keepRef = (value: unknown): string | null => (typeof value === 'string' && modelIds.has(value) ? value : null)
  const nextDefault = keepRef(current.defaultModelId)
  let cleared = 0
  // 代理键域也按本机内置代理收窄：导入包可能来自删过/改过代理的安装，悬空 agentId 或重复行
  // 会让 BINDING_SAVE 的整笔校验失败（重复 agentId 显式报错、未知代理直接拒绝）
  const kept = new Map<string, (typeof current.bindings)[number]>()
  for (const binding of current.bindings) {
    if (typeof binding.agentId !== 'string' || !agentIds().has(binding.agentId)) {
      cleared += 1
      continue
    }
    kept.set(binding.agentId, binding)
  }
  const bindings = [...kept.values()].map(binding => {
    // 请求里显式给了新模型但本机没有 → 与「未绑定」同义（BINDING_SAVE 的悬空拒绝口径）
    if (binding.modelId !== null && binding.modelId !== undefined && keepRef(binding.modelId) === null) cleared += 1
    const modelId = keepRef(binding.modelId)
    const level = modelId === null ? undefined : normalizeThinkingLevel(binding.thinkingLevel)
    const temperature = normalizeAgentTemperature(binding.temperature)
    return {
      agentId: binding.agentId,
      modelId,
      ...(level === undefined ? {} : { thinkingLevel: level }),
      ...(temperature === undefined ? {} : { temperature }),
    }
  })
  const defaultChanged = (current.defaultModelId ?? null) !== nextDefault
  if (defaultChanged && current.defaultModelId) cleared += 1
  if (cleared === 0 && !defaultChanged) return 0
  const defaultThinkingLevel = nextDefault === null ? undefined : normalizeThinkingLevel(current.defaultThinkingLevel)
  await writeJson(bindingPath, {
    defaultModelId: nextDefault,
    ...(defaultThinkingLevel === undefined ? {} : { defaultThinkingLevel }),
    bindings,
  })
  writeLog('warn', 'settings', `设置导入后清洗悬空模型引用 清除=${cleared}`)
  return cleared
}


/** 目录供应商环境值消毒（白名单重建：仅保留非空字符串条目，空表归一为 undefined） */
function sanitizeCatalogEnv(value: unknown): Record<string, string> | undefined {
  if (!isAdvancedObject(value)) return undefined
  const env: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (!key || typeof entry !== 'string' || !entry) continue
    env[key] = entry
  }
  return Object.keys(env).length > 0 ? env : undefined
}


/** 目录条目专属字段校验（两条入口共用：validateProvider 的目录分支 + 锁内编辑存量目录条目）：
 *  校验面以条目类型为准而非输入标志——绕过渲染层直调 IPC 提交不携带 catalog 标志时，
 *  锁内按存量条目补跑本函数，modelOverrides/env/端点不得因标志缺席而跳过校验。
 *  api/models 由目录提供，不接受渲染端提交，故此处不校验它们 */
function validateCatalogFields(
  data: Record<string, unknown>,
  catalog: NonNullable<ReturnType<typeof import('../agent/provider-catalog.js').getCatalogProvider>>,
  catalogModule: typeof import('../agent/provider-catalog.js'),
): void {
  const form = C().settings.form
  // 「可选即可用」：不可选条目（仅 OAuth、无 Key 通道）既不出现在选择器，也不接受保存
  if (!catalogModule.catalogProviderSelectable(catalog)) throw invalidSettingsInput(form.catalogUnsupported)
  // 端点仅 requiresBaseUrl（Azure）必填
  const baseUrlRaw = data.baseUrl
  const baseUrl = typeof baseUrlRaw === 'string' ? baseUrlRaw.trim() : ''
  if (baseUrlRaw !== undefined && typeof baseUrlRaw !== 'string') throw invalidSettingsInput(form.baseUrlRequired)
  if (typeof baseUrlRaw === 'string' && (baseUrlRaw.length > C().validation.providerUrlMaxLength || baseUrlRaw.includes('\0'))) throw invalidSettingsInput(form.baseUrlRequired)
  if (catalog.requiresBaseUrl && !baseUrl) throw invalidSettingsInput(form.catalogBaseUrlRequired)
  if (baseUrl) {
    try {
      const url = new URL(baseUrl)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error()
    } catch { throw invalidSettingsInput(form.urlInvalid) }
  }
  if (data.env !== undefined) {
    const invalidEnv = !isAdvancedObject(data.env) || Object.entries(data.env).some(([key, value]) =>
      !key
      || key.length > C().validation.providerNameMaxLength
      || typeof value !== 'string'
      || value.length > C().validation.providerNameMaxLength
      || value.includes('\0'))
    if (invalidEnv) throw invalidSettingsInput(form.envInvalid)
  }
  // 覆盖键必须命中目录模型：pi-ai 对未知模型 id 的覆盖是严格写入拒绝，
  // 放行会让整层供应商挂载失败（其余自建供应商一并失效）。
  // 形状非对象时留给公共块的 modelOverridesInvalid 报错（本函数在 validateProvider 目录分支先于公共块运行）
  if (data.modelOverrides !== undefined && isAdvancedObject(data.modelOverrides)) {
    const allowed = catalogModule.catalogModelIds(catalog.id)
    const stale = Object.keys(data.modelOverrides).find(modelId => !allowed.has(modelId))
    if (stale) throw invalidSettingsInput(form.catalogOverrideUnknown)
  }
}

// 供应商字符串字段上限（name/baseUrl/apiKey）与作者名上限一律经 C().validation 读取
// （真源 defaults/constants.json），超长串与内嵌 \0 不得直落 models.json/auth.json/config.json
function validateProvider(
  data: Record<string, unknown>,
  catalogModule: typeof import('../agent/provider-catalog.js'),
): void {
  // 文案与渲染端 ProviderFormDialog 校验同键（C().settings.form，真源 defaults/constants.json settings.form）：
  // 同一违规在字段内联与顶部 alert 两条路径展示逐字一致
  const form = C().settings.form
  if (typeof data.name !== 'string' || !data.name.trim() || data.name.length > C().validation.providerNameMaxLength || data.name.includes('\0')) throw invalidSettingsInput(form.nameRequired)
  if (typeof data.apiKey === 'string' && (data.apiKey.length > C().validation.providerApiKeyMaxLength || data.apiKey.includes('\0'))) throw invalidSettingsInput(form.apiKeyInvalid)

  if (data.catalog === true) {
    // 官方目录供应商：id 必须命中当前目录（目录随依赖版本漂移，陈旧 id 拒绝落盘）；
    // 端点/环境值/覆盖键见 validateCatalogFields。创建期的 Key 必填在锁内按条目是否存在裁决
    //（目录创建同样携带 id，此处无法区分创建与编辑）
    const catalogId = typeof data.id === 'string' ? data.id : ''
    const catalog = catalogId ? catalogModule.getCatalogProvider(catalogId) : undefined
    if (!catalog) throw invalidSettingsInput(form.catalogUnknown)
    validateCatalogFields(data, catalog, catalogModule)
  } else {
    if (typeof data.baseUrl !== 'string' || data.baseUrl.length > C().validation.providerUrlMaxLength || data.baseUrl.includes('\0')) throw invalidSettingsInput(form.baseUrlRequired)
    try {
      const url = new URL(data.baseUrl)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error()
    } catch { throw invalidSettingsInput(form.urlInvalid) }
    if (typeof data.api !== 'string' || !C().app.apiTypes.includes(data.api)) throw invalidSettingsInput(form.apiTypeInvalid)
    // deepseek-native 走官方 dsh-llm-deepseek 适配器，其硬编码唯一路由 id（deepseek-official）是
    //  模型绑定命中的前提：自由 id 会让 provider:model 前缀永远落空，保存入口即钉死
    if (data.api === DEEPSEEK_NATIVE_API && data.id !== undefined && data.id !== DEEPSEEK_NATIVE_ROUTE_ID) throw invalidSettingsInput(form.apiTypeInvalid)
  }
  // 高级字段深度形状校验（与渲染侧 ProviderFormDialog.validateAdvancedShape 同口径）：
  // 消费侧 dsh-runtime toProfile 对坏值静默剔除，用户配置会无声失效——保存入口必须拦截
  if (data.headers !== undefined) {
    if (!isAdvancedObject(data.headers) || Object.values(data.headers).some(v => typeof v !== 'string')) {
      throw invalidSettingsInput(form.headersInvalid)
    }
  }
  if (data.compat !== undefined && !isAdvancedObject(data.compat)) throw invalidSettingsInput(form.compatInvalid)
  if (data.modelOverrides !== undefined) {
    if (!isAdvancedObject(data.modelOverrides) || Object.values(data.modelOverrides).some(v => !isAdvancedObject(v))) {
      throw invalidSettingsInput(form.modelOverridesInvalid)
    }
    // dsh-runtime 按数字消费 maxTokens/contextWindow：类型错误放行会延迟到运行期才暴露；
    // 主进程口径在渲染侧即时反馈（ProviderFormDialog.validateAdvancedShape 仅查数字）之上收紧为正整数：
    // 0/负数/小数无 token 容量语义，一律中文报错拒绝落盘
    const badOverride = Object.values(data.modelOverrides).some(v => {
      const override = v as Record<string, unknown>
      return ['maxTokens', 'contextWindow'].some(field => override[field] !== undefined && (!Number.isInteger(override[field]) || (override[field] as number) <= 0))
    })
    if (badOverride) throw invalidSettingsInput(form.modelOverridesNumbersInvalid)
  }
}

function normalizeModelId(providerId: string, value: unknown): string {
  if (typeof value !== 'string') throw invalidSettingsInput('请输入模型 ID')
  const raw = value.trim()
  const id = raw.startsWith(`${providerId}:`) ? raw.slice(providerId.length + 1) : raw
  // 模型段允许含冒号（如 OpenCode 网关的 `commandcode/recursive/flint-v1.0:free`）：
  // 引用解析（dsh-runtime parseModelRef / 渲染层 modelReferenceId / 会话模型解析）一律按
  // 首个冒号切分 provider 与 model，供应商 id 本身不含冒号，故模型段内的冒号不会产生歧义。
  // 只拒绝首尾冒号——那会让「providerId:」前缀被切成空模型段，落盘后绑定永远解析失败。
  if (!id || id.length > C().validation.providerNameMaxLength || id.includes('\0')
    || id.startsWith(':') || id.endsWith(':')) {
    throw invalidSettingsInput('请输入模型 ID')
  }
  return id
}

/** MODEL_SAVE 落盘白名单重建（BINDING_SAVE 同款口径）：仅保留已校验字段，丢弃请求携带的多余字段——
 *  展开原样透传会让渲染端/手工构造的任意键进入 models.json 并随 dsh-runtime toProfile 流向 pi-ai。
 *  数字字段收紧为正整数（0/负数/小数无 token 容量语义，validateProvider modelOverrides 同口径）。 */
function rebuildSavedModel(
  model: Record<string, unknown>,
  modelId: string,
  providerApi: unknown,
  supportedProtocols: readonly string[],
): ProviderModelEntry {
  const positiveNumber = (value: unknown, field: string): number | undefined => {
    if (value === undefined) return undefined
    if (!Number.isInteger(value) || (value as number) <= 0) throw invalidSettingsInput(`模型 ${field} 必须是正整数`)
    return value as number
  }
  // 模型级协议覆盖（同供应商多协议）：合法 pi-ai 线协议才落盘（挂载口径 dshPiAi.supportedProtocols()，
  // 与 dsh-runtime resolveModelApi 同源）；deepseek-native 供应商走官方适配器独立路由，模型级协议无意义，出现即拒绝
  if (providerApi === DEEPSEEK_NATIVE_API && model.api !== undefined) throw invalidSettingsInput(`模型 ${modelId} 的${C().settings.form.apiTypeInvalid}`)
  let api: string | undefined
  if (model.api !== undefined) {
    if (typeof model.api !== 'string' || !supportedProtocols.includes(model.api)) throw invalidSettingsInput(`模型 ${modelId} 的${C().settings.form.apiTypeInvalid}`)
    api = model.api
  }
  // 透传字段形状校验（validateProvider 供应商级 headers/compat 同口径）：dsh-runtime toProfile
  // 对坏值静默剔除，用户配置会无声失效——保存入口必须拦截，不得让脏值落盘 models.json。
  // 思考档位声明另按官方桥契约校验（词表只认 pi-ai 七档、至少一个思考档）：桥拒绝的声明
  // 运行期不可能执行，落盘只会让界面给出选不动的档位（选中即整轮 UNSUPPORTED_REASONING_EFFORT）。
  let reasoningEfforts: Record<string, string | null> | undefined
  if (model.reasoningEfforts !== undefined) {
    const declared = model.reasoningEfforts
    if (!isAdvancedObject(declared) || !isReasoningEffortsShape(declared)) {
      throw invalidSettingsInput('reasoningEfforts 必须是 { "档位": "wire 拼写或 null" } 形式的对象')
    }
    const validation = validateReasoningEffortsDeclaration(declared)
    if (!validation.ok) {
      if (validation.problem === 'unknown-level') throw invalidSettingsInput(`模型 ${modelId} 的思考档位 ${validation.level} 无效（只支持 ${THINKING_LEVELS.join(' / ')}）`)
      if (validation.problem === 'missing-wire') throw invalidSettingsInput(`模型 ${modelId} 的思考档位 ${validation.level} 必须填写该档实际发送的参数（off 留空表示不发送参数）`)
      throw invalidSettingsInput(`模型 ${modelId} 的思考档位声明至少需要一个「不思考」以外的档位；不需要思考请留空`)
    }
    if (Object.keys(validation.table).length > 0) reasoningEfforts = validation.table
  }
  if (model.compat !== undefined && !isAdvancedObject(model.compat)) throw invalidSettingsInput('compat 必须是 JSON 对象')
  const contextWindow = positiveNumber(model.contextWindow, 'contextWindow')
  const maxTokens = positiveNumber(model.maxTokens, 'maxTokens')
  const displayName = model.name !== undefined ? model.name : model.label
  if (displayName !== undefined && (typeof displayName !== 'string' || displayName.length > C().validation.providerNameMaxLength || displayName.includes('\0'))) {
    throw invalidSettingsInput(`模型 ${modelId} 的显示名无效`)
  }
  if (model.label !== undefined && (typeof model.label !== 'string' || model.label.length > C().validation.providerNameMaxLength || model.label.includes('\0'))) {
    throw invalidSettingsInput(`模型 ${modelId} 的显示名无效`)
  }
  return {
    id: modelId,
    name: typeof displayName === 'string' && displayName.trim() ? displayName.trim() : modelId,
    ...(api === undefined ? {} : { api }),
    ...(typeof model.label === 'string' ? { label: model.label } : {}),
    ...(reasoningEfforts === undefined ? {} : { reasoningEfforts }),
    ...(model.compat !== undefined ? { compat: model.compat } : {}),
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
  }
}

// anthropic 模型发现端点的版本头（Anthropic Messages API 契约：/v1/models 要求携带 anthropic-version；
// 取值 '2023-06-01' 为 Anthropic 官方首个稳定版本日期标识，非本产品版本号）
const ANTHROPIC_API_VERSION = '2023-06-01'
/** 发现端点按线协议分流：openai 系（openai-completions/openai-responses）与 deepseek-native 同走默认
 * 分支 GET {baseUrl}/models + Authorization: Bearer；anthropic GET /v1/models + x-api-key；
 * google-generative-ai GET /v1beta/models + x-goog-api-key，响应为 models[]、元素
 * { name: 'models/<id>', displayName }，由 normalizeDiscoveredEntry 归一为 { id, name }
 * （google 不在 app.apiTypes 内，该分支仅对手工改坏的 models.json 生效）；
 * bedrock 需 SigV4 签名 POST，无法用简单 GET 发现，抛明确中文错误提示手动填写模型 ID。
 * api 缺失/被手工改坏时回退 openai 协议，与 dsh-runtime toProfile 同口径；
 * extraHeaders 为透传的 provider.headers（用户自定义值优先）；未配置 Key 时省略鉴权头（匿名探测）。
 * 端点候选由 shared/model-endpoint 统一计算（modelListEndpointPlan）：含网关按协议族分目录时的
 * 族根清单端点——只探 {API 根}/models 会 404，用户看到「获取模型」报错而模型其实可用。 */
function discoveryEndpointFor(api: unknown, baseUrl: string, apiKey: string, extraHeaders: Record<string, string>): { urls: string[]; headers: Record<string, string>; listKey: 'data' | 'models' } {
  const plan = modelListEndpointPlan(baseUrl, api)
  // Key 非必填：未配置密钥时不携带任何鉴权头（空 Bearer 是畸形请求，本地免密端点也会拒收）；
  // 需要密钥的端点对匿名请求回 401/403，由状态语义文案给出可执行提示。
  // extraHeaders（provider.headers 透传）与鉴权无关，有无 Key 都随行
  const auth = (headers: Record<string, string>): Record<string, string> => ({ ...headers, ...extraHeaders })
  switch (api) {
    case 'anthropic-messages':
      return { urls: plan.urls, headers: auth(apiKey === '' ? { 'anthropic-version': ANTHROPIC_API_VERSION, Accept: 'application/json' } : { 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_API_VERSION, Accept: 'application/json' }), listKey: plan.listKey }
    case 'google-generative-ai':
      return { urls: plan.urls, headers: auth(apiKey === '' ? { Accept: 'application/json' } : { 'x-goog-api-key': apiKey, Accept: 'application/json' }), listKey: plan.listKey }
    case 'bedrock-converse-stream':
      throw new Error('该供应商类型不支持自动发现，请手动填写模型 ID')
    default:
      return { urls: plan.urls, headers: auth(apiKey === '' ? { Accept: 'application/json' } : { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' }), listKey: plan.listKey }
  }
}

/** 模型服务 HTTP 状态中文语义（获取模型链路共用：用户看到"Key 错了"而非裸 401） */
function describeModelServiceStatus(status: number): string {
  if (status === 401) return '身份验证失败（HTTP 401）：API Key 无效或已过期，请检查后重试'
  if (status === 403) return '访问被拒绝（HTTP 403）：Key 无权访问该地址，或额度用尽服务停用'
  if (status === 404) return '地址无效（HTTP 404）：Base URL 或线协议路径有误，或该网关不提供模型清单端点（可手动填写模型 ID）'
  if (status === 429) return '请求被限流（HTTP 429）：稍后重试，或降低发现频率'
  if (status >= 500) return `模型服务异常（HTTP ${status}）：供应商侧故障，稍后重试`
  return `模型服务返回 HTTP ${status}`
}

// 工作空间迁移目标路径校验：拒绝路径遍历（..）、NUL 字节与文件系统根目录。
// 迁移目标通常为绝对路径，故不拒绝绝对路径本身（参考 agent/dsh-tools.ts validatePath）。
// currentRoot 非空时另做双向嵌套守卫（目标在旧根内 / 旧根在目标内都拒绝）：
// 前者会把整个工作空间嵌进旧根遗留的目录壳——迁移「成功」但旧根目录仍是数据唯一副本的
// 父目录，用户事后清理「旧目录」会整份删掉工作空间；后者会在新根里残留旧根整层陌生目录。
function validateMigrationPath(toPath: string, currentRoot?: string | null): void {
  // 空值/空白串/内嵌 NUL 已由 SETTINGS_WORKSPACE_MIGRATE handler 入口的 requireString 拒绝
  // （validation.ts requireString 与共享实现同口径），此处不重复校验
  // 拒绝路径遍历：任意 .. 段都可能逃出预期边界
  if (toPath.split(/[\\/]/).includes('..')) throw invalidSettingsInput('工作空间迁移路径不得包含路径遍历（..）')
  // 拒绝指向文件系统根目录的路径（盘符根、POSIX 根、UNC 共享根与设备定义根），避免误迁移到根
  const resolved = normalize(resolve(toPath))
  if (parse(resolved).root === resolved) throw invalidSettingsInput('工作空间迁移路径不得指向根目录')
  if (currentRoot) {
    if (pathContains(currentRoot, toPath)) {
      throw invalidSettingsInput('工作空间迁移目标不能位于当前工作空间内部：迁移会把数据嵌进旧目录，请选择旧工作空间之外的目录')
    }
    if (pathContains(toPath, currentRoot)) {
      throw invalidSettingsInput('工作空间迁移目标不能是当前工作空间的上级目录：迁移后旧目录会残留成新工作空间内的一层陌生目录，请选择与旧工作空间无包含关系的目录')
    }
  }
}

export function registerSettingsIpc(windowManager: WindowManager): void {
  ipcMain.handle(C().ipcChannels.SETTINGS_MODEL_GATEWAY_GET, async () => {
    await requireWorkspaceRoot()
    const userDataDir = app.getPath('userData')
    const [state, options] = await Promise.all([modelGatewayState(userDataDir), modelGatewayOptions()])
    return { state, options }
  })

  ipcMain.handle(C().ipcChannels.SETTINGS_MODEL_GATEWAY_SET, async (_event, data) => {
    const input = requireRecord(data, '模型网关参数无效')
    for (const key of ['enabled', 'requireAuth', 'lan']) {
      if (input[key] !== undefined && typeof input[key] !== 'boolean') throw invalidSettingsInput('模型网关参数无效')
    }
    for (const key of ['providerId', 'modelId']) {
      if (input[key] !== undefined && typeof input[key] !== 'string') throw invalidSettingsInput('模型网关参数无效')
    }
    if (input.port !== undefined && (typeof input.port !== 'number' || !Number.isInteger(input.port) || input.port < 1 || input.port > 65535)) {
      throw invalidSettingsInput('模型网关端口无效')
    }
    return withSettingsFileLock(async () => {
      await requireWorkspaceRoot()
      const options = await modelGatewayOptions()
      const providerId = typeof input.providerId === 'string' ? input.providerId : undefined
      const modelId = typeof input.modelId === 'string' ? input.modelId : undefined
      if (providerId !== undefined || modelId !== undefined || input.enabled === true) {
        const current = await modelGatewayState(app.getPath('userData'))
        const selectedProvider = providerId ?? current.settings.providerId
        const selectedModel = modelId ?? current.settings.modelId
        if (!options.some(option => option.providerId === selectedProvider && option.modelId === selectedModel)) {
          throw invalidSettingsInput(C().modelGateway.ui.modelRequired)
        }
      }
      await saveModelGatewaySettings({
        enabled: input.enabled as boolean | undefined,
        providerId: providerId as string | undefined,
        modelId: modelId as string | undefined,
        requireAuth: input.requireAuth as boolean | undefined,
        lan: input.lan as boolean | undefined,
        port: input.port as number | undefined,
      })
      return applyModelGateway(app.getPath('userData'))
    })
  })

  ipcMain.handle(C().ipcChannels.SETTINGS_MODEL_GATEWAY_ROTATE, async () => {
    await requireWorkspaceRoot()
    return withSettingsFileLock(() => rotateModelGatewayKey(app.getPath('userData')))
  })

  // EP-07-provider-list：获取供应商列表
  ipcMain.handle(C().ipcChannels.SETTINGS_PROVIDER_LIST, async () => {
    const catalog = await loadProviderCatalog()
    // 不变式：全部依赖工作空间的 SETTINGS_* 通道统一抛「工作空间未初始化」（与 PERMISSION_GET 同款口径）。
    // 静默返回空数组会让渲染端落入「暂无供应商」空态，误导用户以为配置丢失；
    // 抛错后 store.loadProviders 的 catch 置 providersState='error'，面板展示错误与选择工作空间引导
    const root = await requireWorkspaceRoot()
    const modelsPath = join(root, INKMIND_DIR, C().paths.modelsFile)
    const models = await readModelsFile(modelsPath)
    // 检查每个供应商是否有 API Key（local/auth.json，含旧路径迁移）
    const auth = await loadAuthMap(join(root, INKMIND_DIR))
    const providers: Array<ProviderEntry & { hasApiKey: boolean; keyOptional?: boolean }> = models.providers
      .filter(p => p.id)
      .map(p => {
        // 目录条目的 Key 可选性随卡下发：未填 Key 时卡片显示「免 Key」而非误导性的「未配置」
        const keyOptional = p.catalog === true ? catalog.getCatalogProvider(p.id)?.keyOptional : undefined
        return {
          ...p,
          // 目录条目可无端点：渲染端 Provider 契约要求字符串，统一归一为空串（ProviderCard 空值不渲染地址行）
          baseUrl: typeof p.baseUrl === 'string' ? p.baseUrl : '',
          hasApiKey: !!auth[p.id],
          ...(keyOptional === undefined ? {} : { keyOptional }),
        }
      })
    return providers
  })

  // EP-07-provider-catalog：官方目录供应商清单（设置页选择器数据源）。
  // 全量目录实时读取（pi-ai 内置目录，模型 id 零写死）；configured 标记已配置条目避免重复添加。
  ipcMain.handle(C().ipcChannels.SETTINGS_PROVIDER_CATALOG, async () => {
    const catalog = await loadProviderCatalog()
    const root = await requireWorkspaceRoot()
    const models = await readModelsFile(join(root, INKMIND_DIR, C().paths.modelsFile))
    const configured = new Set(models.providers.filter(p => p.catalog === true).map(p => p.id))
    return {
      providers: catalog.listCatalogProviders().filter(catalog.catalogProviderSelectable).map(provider => ({
        id: provider.id,
        name: provider.name,
        modelCount: provider.models.length,
        keySupported: provider.keySupported,
        oauthSupported: provider.oauthSupported,
        keyOptional: provider.keyOptional,
        requiresBaseUrl: provider.requiresBaseUrl,
        envFields: provider.envFields.map(field => ({ ...field })),
        ...(provider.helpUrl === undefined ? {} : { helpUrl: provider.helpUrl }),
        configured: configured.has(provider.id),
      })),
    }
  })

  // EP-07-provider-save：创建/更新供应商（含 API Key 加密）
  ipcMain.handle(C().ipcChannels.SETTINGS_PROVIDER_SAVE, async (_event, data) => {
    requireRecord(data, '供应商参数无效')
    // 纯校验先行（锁外）：非法入参不占用串行队列槽位
    const catalog = await loadProviderCatalog()
    validateProvider(data, catalog)
    const hasKey = typeof data.apiKey === 'string' && !!data.apiKey.trim()
    if (hasKey && !SafeStorageHelper.isAvailable()) {
      throw invalidSettingsInput(C().settings.form.apiKeyStorageUnavailable)
    }
    // 读改写段经串行锁：进入锁后才重新取得工作空间，迁移期间不会把旧根重新写活。
    return withSettingsFileLock(async () => {
      const root = await requireWorkspaceRoot()
      const inkmindDir = join(root, INKMIND_DIR)
      const modelsPath = join(inkmindDir, C().paths.modelsFile)
      return withProviderConfigTransaction(inkmindDir, async transaction => {
        const models = await readModelsFile(modelsPath)
        const auth = await loadAuthMap(inkmindDir)

        // 创建 / 编辑的裁决依据 = 条目是否已存在：目录创建同样携带 id（目录键），
        // 不能以「有 id 即编辑」分流（否则目录创建恒落入编辑分支报「供应商不存在」）。
        // 手工条目携带未登记的 id 仍是「编辑不存在」错误；目录条目按存在性进入创建或编辑。
        const existingIdx = typeof data.id === 'string' ? models.providers.findIndex(p => p.id === data.id) : -1
        if (typeof data.id === 'string' && (existingIdx >= 0 || data.catalog !== true)) {
          // 编辑模式：条目必须已存在
          if (existingIdx < 0) {
            throw new Error(`供应商不存在: ${data.id}`)
          }
          const existing = models.providers[existingIdx]
          if (data.catalog === true || existing.catalog === true) {
            // 目录条目编辑：显示名/端点（Azure 等 requiresBaseUrl）/环境值/高级字段可改；
            // 类型不可互换（手工条目与目录条目各走各的挂载路径），api/models 由目录提供不接受提交
            if (existing.catalog !== true) throw invalidSettingsInput(C().settings.form.catalogImmutable)
            // 校验面以存量条目为准重新裁决：提交未携带 catalog 标志时锁外只跑了手工条目分支，
            // 目录专属校验（覆盖键命中/环境值/端点）在此补跑，输入标志不得决定校验面
            const catalogEntry = catalog.getCatalogProvider(existing.id)
            if (!catalogEntry) throw invalidSettingsInput(C().settings.form.catalogUnknown)
            validateCatalogFields(data, catalogEntry, catalog)
            const baseUrl = typeof data.baseUrl === 'string' ? data.baseUrl.trim() : ''
            const env = sanitizeCatalogEnv(data.env)
            const next: ProviderEntry = {
              ...existing,
              id: existing.id,
              catalog: true,
              name: data.name.trim(),
              headers: data.headers,
              compat: data.compat,
              modelOverrides: data.modelOverrides,
            }
            if (baseUrl) next.baseUrl = baseUrl
            else delete next.baseUrl
            if (env) next.env = env
            else delete next.env
            models.providers[existingIdx] = next
          } else {
            // 编辑模式整字段覆盖为契约：渲染端编辑表单恒全量回传（headers/compat/modelOverrides 未配置时显式传 undefined），
            // 高级字段被清除即用户意图；部分字段回传的调用方不存在（ProviderCard 表单为唯一写入口）
            models.providers[existingIdx] = { ...existing, id: data.id, name: data.name.trim(), baseUrl: data.baseUrl.trim(), api: data.api, headers: data.headers, compat: data.compat, modelOverrides: data.modelOverrides }
          }
        } else if (data.catalog === true) {
          // 创建模式（官方目录）：id 即目录键（validateProvider 已校验命中当前目录），不走随机 id 分支。
          // Key 必填按目录声明在锁内裁决：创建（含同 id 覆盖）时目录要求 Key 而本次未提供即拒绝
          //（validateProvider 以 !data.id 判创建，目录创建恒有 id，无法在锁外得知条目是否已存在）
          const catalogId = data.id
          const catalogEntry = catalog.getCatalogProvider(catalogId)!
          if (!catalogEntry.keyOptional && !hasKey) throw invalidSettingsInput(C().settings.form.catalogKeyRequired)
          const baseUrl = typeof data.baseUrl === 'string' ? data.baseUrl.trim() : ''
          const env = sanitizeCatalogEnv(data.env)
          models.providers.push({
            id: catalogId,
            name: data.name.trim(),
            catalog: true,
            ...(baseUrl ? { baseUrl } : {}),
            ...(env ? { env } : {}),
            headers: data.headers,
            compat: data.compat,
            modelOverrides: data.modelOverrides,
          })
          data.id = catalogId
        } else if (data.api === DEEPSEEK_NATIVE_API) {
          // 创建模式（deepseek-native）：id 固定为适配器路由 id，重复创建覆盖既有条目
          const idx = models.providers.findIndex(p => p.id === DEEPSEEK_NATIVE_ROUTE_ID)
          const entry = { id: DEEPSEEK_NATIVE_ROUTE_ID, name: data.name.trim(), baseUrl: data.baseUrl.trim(), api: data.api, headers: data.headers, compat: data.compat, modelOverrides: data.modelOverrides, models: [] }
          if (idx >= 0) models.providers[idx] = { ...models.providers[idx], ...entry, models: models.providers[idx].models ?? [] }
          else models.providers.push(entry)
          data.id = DEEPSEEK_NATIVE_ROUTE_ID
        } else {
          // 创建模式：时间戳 + 随机后缀（pipeline-executor runId 同款），同毫秒并发创建不得碰撞 id
          const id = `provider-${Date.now()}-${randomUUID().slice(0, 8)}`
          models.providers.push({ id, name: data.name.trim(), baseUrl: data.baseUrl.trim(), api: data.api, headers: data.headers, compat: data.compat, modelOverrides: data.modelOverrides, models: [] })
          data.id = id
        }

        // API Key 加密存储：safeStorage 不可用时入口已拒绝带 Key 保存；空值保留既有密文。
        if (hasKey) auth[data.id] = SafeStorageHelper.encrypt(data.apiKey.trim())

        await writeProviderConfigPair(transaction, inkmindDir, modelsPath, models, auth)
        // 端点/协议/Key/模型集可能随本次保存变化：此前测试出的绿点/红点全部作废
        clearModelTestResults(data.id)
        // 凭据写入/覆盖留痕（销毁留痕约束）：只记供应商 id 与是否携带 Key，绝不记 Key 内容
        writeLog('info', 'settings', `供应商已保存 id=${data.id} keyWritten=${hasKey ? 'yes' : 'no'}`)
        // W-1 断链修复：联网搜索后端凭据派生自第一个已配置 Key 的对话供应商（dsh-runtime resolveSearchBackendOptions），
        // Key 新增/覆盖即搜索后端配置变更，需热重挂 web 工具栈——dsh-runtime reloadWebTools 注释承诺的
        // 「设置保存 IPC 与凭据更新路径调用点」在此落地；运行时未引导时它是 no-op，无需额外守卫。
        // 失败不阻断保存成功回执：void + catch 留痕（下次引导按新凭据挂载，最终一致）
        void loadDshRuntime()
          .then(runtime => runtime.reloadWebTools())
          .catch(err => writeLog('warn', 'settings', `供应商保存后联网搜索工具热重挂失败: ${String(err)}`))
        await refreshModelGateway()
        windowManager.broadcastRendererConfigChanged({ kind: 'modelBindings' })
        return { success: true, id: data.id }
      })
    })
  })

  // EP-07-provider-delete：删除供应商
  ipcMain.handle(C().ipcChannels.SETTINGS_PROVIDER_DELETE, async (_event, data) => {
    // 纯校验先行（锁外）：非法入参不占用串行队列槽位
    const providerId = requireString(requireRecord(data, '供应商删除参数无效'), 'id', '供应商删除参数无效')
    // 读改写段经串行锁：进入锁后才重新取得工作空间，迁移期间不会把旧根重新写活。
    return withSettingsFileLock(async () => {
      const inkmindDir = await requireInkmindDir()
      const modelsPath = join(inkmindDir, C().paths.modelsFile)
      const bindingPath = join(inkmindDir, C().paths.modelBindingsFile)
      return withProviderConfigTransaction(inkmindDir, async transaction => {
        const models = await readModelsFile(modelsPath)
        const auth = await loadAuthMap(inkmindDir)

        const deletedProvider = models.providers.find(provider => provider.id === providerId)
        if (!deletedProvider) throw invalidSettingsInput('供应商不存在')
        const catalog = await loadProviderCatalog()
        const deletedIds = new Set<string>([
          ...(deletedProvider.models ?? []).map(model => `${providerId}:${model.id}`),
          // 官方目录供应商的模型不在 models.json 里（models 字段缺省、由官方目录实时给出）：
          // 只按记录里的 models 计算会漏掉整组引用，删除后 BINDING_SAVE 会因悬空引用拒绝整笔提交。
          ...(deletedProvider.catalog === true ? [...catalog.catalogModelIds(providerId)].map(modelId => `${providerId}:${modelId}`) : []),
        ])
        models.providers = models.providers.filter(p => p.id !== providerId)
        delete auth[providerId]
        const bindings = await readBindingsFile(bindingPath)
        // 默认模型被删（清空）即无默认可继承变体：defaultThinkingLevel 悬空同清；默认模型幸存则按现值保留
        const nextDefaultModelId = deletedIds.has(bindings.defaultModelId || '') ? null : bindings.defaultModelId ?? null
        const nextDefaultLevel = nextDefaultModelId === null ? undefined : normalizeThinkingLevel(bindings.defaultThinkingLevel)

        // 绑定文件也纳入同一可恢复事务：models/auth 成功后绑定写失败时恢复双侧原始字节。
        await transaction.write(async () => {
          await writeJson(modelsPath, models)
          await saveAuthMap(inkmindDir, auth)
          await writeJson(bindingPath, {
            defaultModelId: nextDefaultModelId,
            ...(nextDefaultLevel === undefined ? {} : { defaultThinkingLevel: nextDefaultLevel }),
            // 白名单重建（与 MODEL_SAVE/BINDING_SAVE 同口径）：条目字段逐项保留，
            // 被解绑（modelId 归 null）的条目同步清掉悬空变体偏好。
            // 温度不随模型绑定变化：删供应商与解绑都不该抹掉代理的采样配置，原值透传
            bindings: bindings.bindings.map(binding => {
              const modelId = binding.modelId && !deletedIds.has(binding.modelId) ? binding.modelId : null
              const level = modelId === null ? undefined : normalizeThinkingLevel(binding.thinkingLevel)
              const temperature = normalizeAgentTemperature(binding.temperature)
              return {
                agentId: binding.agentId,
                modelId,
                ...(level === undefined ? {} : { thinkingLevel: level }),
                ...(temperature === undefined ? {} : { temperature }),
              }
            })
          })
        })
        // 测试结果随供应商删除一并作废（内存态，不留在设置页面上）
        clearModelTestResults(providerId)
        // 凭据销毁留痕只在双侧事务与绑定文件均成功后记录，避免失败日志宣称已删除。
        writeLog('info', 'settings', `供应商已删除 id=${providerId}（含凭据条目销毁）`)
        // C-1 断链修复：自定义代理记录内嵌 model.id（provider:model 引用）是 model-bindings.json 之外的
        // 第二处模型绑定真源（dsh-runtime resolveModelReference 的 customRef 回退路径），供应商删除后
        // 悬空引用会让代理运行时报「供应商不存在」。与上方 model-bindings 置 null 同口径：
        // model.id 置 null 回退全局默认绑定；写入走 custom-agent-store 的串行化清理入口
        //（clearCustomAgentModelRefs 在写锁内重读，不覆盖并发编辑）。清理失败不阻断删除成功回执。
        let clearedCustomAgents = 0
        try {
          const prefix = `${providerId}:`
          clearedCustomAgents = await clearCustomAgentModelRefs(inkmindDir, modelId => modelId.startsWith(prefix))
          if (clearedCustomAgents > 0) {
            writeLog('info', 'settings', `供应商删除联动清理自定义代理悬空模型绑定 provider=${providerId} 受影响代理数=${clearedCustomAgents}`)
          }
        } catch (err) {
          writeLog('warn', 'settings', `供应商删除后自定义代理悬空绑定清理失败 provider=${providerId}: ${String(err)}`)
        }
        // W-1 断链修复：Key 删除同样构成搜索后端凭据变更（后端派生自第一个已配 Key 的对话供应商），
        // 热重挂 web 工具栈；运行时未引导时为 no-op，失败不阻断删除成功回执（void + catch 留痕）
        void loadDshRuntime()
          .then(runtime => runtime.reloadWebTools())
          .catch(err => writeLog('warn', 'settings', `供应商删除后联网搜索工具热重挂失败: ${String(err)}`))
        await refreshModelGateway()
        windowManager.broadcastRendererConfigChanged({ kind: 'modelBindings' })
        // 联动清理改写了自定义代理记录（B32）：customAgents kind 补广播，否则已挂载面板/内存 store
        // 与磁盘脱节（CustomAgentsPanel 以 customAgents kind 驱动 store.load）
        if (clearedCustomAgents > 0) windowManager.broadcastRendererConfigChanged({ kind: 'customAgents' })
        return { success: true, customAgentsCleared: clearedCustomAgents }
      })
    })
  })

  // EP-provider-enabled：供应商停用开关（models.json enabled 字段，缺省启用）。
  // 停用 = 配置原样保留但不挂载、模型从所有模型选择处消失；既有绑定不清理（重启用即恢复），
  // 悬空绑定由会话门按「供应商已停用」专属文案拒绝。通道路由不适用（通道卡有自己的开关）。
  ipcMain.handle(C().ipcChannels.SETTINGS_PROVIDER_ENABLED_SET, async (_event, data) => {
    const input = requireRecord(data, '供应商停用参数无效')
    const providerId = requireString(input, 'id', '供应商停用参数无效')
    if (typeof input.enabled !== 'boolean') throw invalidSettingsInput('供应商停用参数无效')
    return withSettingsFileLock(async () => {
      const inkmindDir = await requireInkmindDir()
      const modelsPath = join(inkmindDir, C().paths.modelsFile)
      return withProviderConfigTransaction(inkmindDir, async transaction => {
        const models = await readModelsFile(modelsPath)
        const provider = models.providers.find(p => p.id === providerId)
        if (!provider) throw invalidSettingsInput('供应商不存在')
        if ((provider.enabled ?? true) === input.enabled) return { success: true, enabled: input.enabled }
        if (input.enabled) delete provider.enabled
        else provider.enabled = false
        await transaction.write(async () => {
          await writeJson(modelsPath, models)
        })
        writeLog('info', 'settings', `供应商已${input.enabled ? '启用' : '停用'} id=${providerId}`)
        await refreshModelGateway()
        // 停用改变模型清单本身（整组消失/恢复）：所有窗口的会话模型下拉以 modelList 广播刷新
        windowManager.broadcastRendererConfigChanged({ kind: 'modelList' })
        return { success: true, enabled: input.enabled }
      })
    })
  })

  ipcMain.handle(C().ipcChannels.SETTINGS_MODEL_LIST, async () => {
    const catalog = await loadProviderCatalog()
    // 与 PROVIDER_LIST/PERMISSION_GET 统一抛错口径：工作空间未初始化不再静默返回空列表
    const root = await requireWorkspaceRoot()
    const modelsPath = join(root, INKMIND_DIR, C().paths.modelsFile)
    const models = await readModelsFile(modelsPath)
    return {
      models: [
        // 停用供应商（models.json enabled=false）的模型整组缺席：保留配置但不可选（会话门同口径拒绝）
        ...models.providers
          .filter(provider => provider.enabled !== false)
          .flatMap(provider => (provider.models ?? []).map(model => {
            // 模型级协议覆盖原文下发：非字符串脏值（手工改坏）剥离，渲染端按继承展示；
            // 缺席=继承供应商（对话框回填可清除的覆盖态）；生效解析与挂载拆分同源 resolveModelApi
            const { api, reasoningEfforts: declaredEfforts, ...rest } = model
            // 档位能力按运行期同一份消毒结果下发（pi-ai 七档、至少一个思考档）：手改坏的声明
            // 若原样下发，界面会给出运行期不可能执行的档位（选中即整轮被拒）
            const reasoningEfforts = sanitizeModelReasoningEfforts(declaredEfforts)
            // 本次运行期的测试结果（主进程内存态，不落 models.json）：设置页模型标签的绿点/红点
            const test = modelTestResults.get(`${provider.id}:${model.id}`)
            return {
              ...rest,
              ...(typeof api === 'string' ? { api } : {}),
              ...(reasoningEfforts === undefined ? {} : { reasoningEfforts }),
              ...(test === undefined ? {} : {
                testStatus: test.status,
                ...(test.reason === undefined ? {} : { testReason: test.reason }),
              }),
              id: `${provider.id}:${model.id}`,
              providerId: provider.id,
              label: model.name || model.id
            }
          })),
        // 官方目录供应商模型（实时目录只读清单；reasoningEfforts 由 thinkingLevelMap 同语义派生，
        // 驱动能力徽标与绑定开关门控）：目录条目模型不受 MODEL_SAVE 管辖，仅此一处合成
        ...models.providers
          .filter(provider => provider.catalog === true && provider.enabled !== false)
          .flatMap(provider => (catalog.getCatalogProvider(provider.id)?.models ?? []).map(model => ({
            id: `${provider.id}:${model.id}`,
            providerId: provider.id,
            label: model.name || model.id,
            name: model.name,
            readonly: true,
            // 只下发能力（档位表）：变体选择是代理绑定与对话输入区的事，模型条目不承载偏好
            ...(model.reasoningEfforts === undefined ? {} : { reasoningEfforts: model.reasoningEfforts }),
          }))),
      ]
    }
  })

  // EP-07-api-key-status：查询 safeStorage 可用性（全局状态，与具体供应商无关）。
  // 不可用时带 Key 的保存请求会被主进程拒绝，供应商面板据此展示安全警示。
  // 供应商是否已配置 Key 由 PROVIDER_LIST 的 hasApiKey 字段携带，本通道不再重复判定
  ipcMain.handle(C().ipcChannels.SETTINGS_APIKEY_STATUS, async () => {
    return { storageAvailable: SafeStorageHelper.isAvailable() }
  })

  // 工具绑定（tool-bindings.json 真源）：每个内置代理一份勾选清单，未勾选对该代理完全不可见。
  // 工具全集来自本次运行的注册表（dsh tools.schemas()）：内置工具、官方栈、免密后端与 MCP
  // 服务器注入的工具一视同仁，用户不需要知道它们来自哪一族。
  // 全部内置代理（含通用代理）逐项可配、可取消出厂绑定——绑定表是能力的唯一真源，无豁免旁路。
  // MCP 服务器按整台勾选（mcp__<服务器>__* 通配项）：服务器工具清单由外部进程决定，
  // 逐工具登记会随版本漂移即失配。自定义代理的勾选清单在其注册表记录内（CustomAgentsPanel 编辑），
  // 与技能绑定的分工同款：出厂代理走矩阵、用户代理走注册表。
  ipcMain.handle(C().ipcChannels.SETTINGS_TOOLBINDINGS_GET, async () => {
    const inkmindDir = await requireInkmindDir()
    // 工具目录来自本次运行的注册表：设置窗可能先于任何会话打开（列表窗助手面板按需挂载后不再
    // 顺带触发运行时引导），此时必须先按需引导一次，否则目录为空、绑定面板无工具可勾。
    const dsh = await loadDshRuntime()
    if (dsh.peekDshRuntime(inkmindDir) === null) {
      await dsh.getDshRuntime(inkmindDir).catch(error => {
        writeLog('warn', 'settings', `工具绑定表读取前引导运行时失败（按空目录继续）: ${describeError(error)}`)
      })
    }
    const registered = dsh.runtimeToolNames()
    const effective = await effectiveToolBindings(inkmindDir)
    const factory = await readBundledToolBindings()
    const configured = new Set(Object.keys(await getMcpServers()))
    // MCP 服务器目录行：已配置即出行（未连通时工具集为空，勾选仍可保存——运行期注册表为空即自然不可见）
    const mcpServers: ToolBindingMcpRow[] = [...configured].sort().map(name => {
      const tools = registered.filter(tool => mcpServerOf(tool) === name)
      return { name, wildcard: mcpWildcardOf(name), tools, connected: tools.length > 0 }
    })
    const tools: ToolBindingToolRow[] = dsh.runtimeToolSchemas().map(schema => ({
      name: schema.name,
      label: toolLabelOf(schema.name),
      group: toolGroupOf(schema.name),
      description: schema.description ?? '',
      mcp: mcpServerOf(schema.name) !== null,
      ...(mcpServerOf(schema.name) === null ? {} : { mcpServer: mcpServerOf(schema.name) as string }),
    }))
    const agents: ToolBindingAgentRow[] = defaultAgentBindings().map(([agentId, agentName]) => {
      const bindings = [...(effective[agentId] ?? [])]
      return {
        agentId,
        agentName,
        factoryBindings: [...(factory[agentId] ?? [])],
        bindings,
        allowedTools: resolveAllowedTools(bindings, registered),
      }
    })
    return {
      tools,
      mcpServers,
      // 下发 id → 中文组名映射：面板与 store 均按 groups[id] 取标签（直接下发数组会恒回落到裸 id）
      groups: Object.fromEntries(C().agents.toolGroups.map(group => [group.id, group.label])),
      // 列表页专用分组（小说域代理不可绑定）：面板据此整组隐藏并给说明
      listOnlyGroups: [...C().agents.listOnlyToolGroups],
      bindingNote: C().agents.bindingNote,
      bindingNoteShell: C().agents.bindingNoteShell,
      bindingNoteListOnly: C().agents.bindingNoteListOnly,
      agents,
    }
  })

  ipcMain.handle(C().ipcChannels.SETTINGS_TOOLBINDINGS_SAVE, async (_event, data) => {
    const input = requireRecord(data, '工具绑定参数无效')
    if (!Array.isArray(input.rows)) throw invalidSettingsInput('工具绑定参数无效')
    const rows = input.rows as Array<Record<string, unknown>>
    // 读改写段经串行锁：进入锁后才重新取得工作空间，迁移期间不会把旧根重新写活。
    return withSettingsFileLock(async () => {
      const inkmindDir = await requireInkmindDir()
      const current = await effectiveToolBindings(inkmindDir, { strict: true })
      const { runtimeToolNames } = await loadDshRuntime()
      const registered = new Set(runtimeToolNames())
      const servers = new Set(Object.keys(await getMcpServers()))
      // 已知内置工具名（降得快 / 朱雀检测）：未注册时（无密钥/关闭）其精确名不在注册表，
      // 但出厂绑定与用户意图都必须可保存——密钥配齐后自然生效，故单独放行（不按 MCP 服务器裁决）
      const builtinToolNames = new Set(builtinToolDefs().map(def => def.toolName).filter(name => name !== ''))
      // 已连通服务器（注册表里有它的工具）：连通中却拿不出该精确工具名 = 拼写不存在，按未注册拒绝；
      // 未连通服务器（工具集为空）无法判拼写，凡已知服务器一律放行（运行期自然不可见）
      const connectedServers = new Set<string>()
      for (const name of registered) {
        const server = mcpServerOf(name)
        if (server !== null) connectedServers.add(server)
      }
      // 作用域硬闸（保存侧）：列表页专用工具组只能授予作用域含 list 的代理。
      // 小说工作台内的代理拿不到这些工具（装配期按会话域再滤一遍），这里直接拒绝，
      // 避免用户以为勾上就能用。裁决与对话执行器、对外 MCP 能力同一实现。
      const scopes = await effectiveScopes(inkmindDir)
      for (const row of rows) {
        if (!row || typeof row !== 'object' || typeof row.agentId !== 'string' || !agentIds().has(row.agentId)) throw invalidSettingsInput('工具绑定参数无效')
        const agentId = row.agentId
        // 形态硬校验：缺 bindings / 非数组不是「零工具」——静默当空数组会把该代理的
        // 绑定整行清空（授权配置的静默销毁），必须拒绝整次保存
        if (!Array.isArray(row.bindings)) throw invalidSettingsInput('工具绑定参数无效')
        const bindings = row.bindings
        // 形态校验：精确工具名必须命中本次注册的清单（配置指向不存在的工具会让用户误信已授权）；
        // MCP 名（通配 `mcp__<服务器>__*` 或精确 `mcp__<服务器>__<工具>`）的服务器必须在已知清单内
        // （用户已配置 或 内置服务定义）——服务器未连通/未挂载时工具不在注册表，但其绑定必须可保存，
        // 运行期注册表为空即自然不可见（通配分支的历史口径，精确名同权）。
        // 系统命令工具族平台双名（pwsh/bash）按出厂语义保留本平台对侧名：设置包跨平台导入导出时
        // 目标平台工具名不会丢，运行期求交自然忽略不可用的那个。存量废弃条目（例如已退役的自研
        // shell：旧工作空间绑定快照里还留着它）保存时静默剔除，不阻断整行保存；
        // 本次新出现的未注册名仍整行拒绝。归一细则与对话驱动的工具权限配置同源
        // （fs/tool-binding-edit 的单一实现）。
        const normalized: string[] = normalizeToolBindingEntries(bindings, {
          registered,
          connectedServers,
          knownServers: servers,
          builtinToolNames,
          existing: current[agentId] ?? [],
          platformToolNames: C().agents.shellToolNames,
          optionalToolNames: C().agents.officialOptionalToolNames,
          // 运行时未引导时注册表为空：这不是「所有工具都退役」，存量绑定必须原样保留。
          // 少了这道口径，设置页在引导完成前保存会把 read/write/chapter_* 全清掉（数据丢失）。
          registryUnavailable: registered.size === 0,
        })
        // 归一之后再做作用域裁决（此前归一会先把非字符串条目拒掉，错误原因更准确）
        try {
          assertToolsAllowedForScope(scopes[agentId] ?? defaultScopeFor(agentId), normalized)
        } catch (error) {
          throw invalidSettingsInput(describeError(error))
        }
        current[agentId] = normalized
      }
      await persistToolBindings(inkmindDir, current)
      // 技能可见性依赖工具绑定（依赖工具闸门）：授权/收回工具后目录缓存必须失效，
      // 否则技能目录直到重启或下一次技能域变更才刷新。
      const { invalidateSkillCatalog } = await import('../skills/skill-provider.js')
      invalidateSkillCatalog()
      windowManager.broadcastRendererConfigChanged({ kind: 'skillBindings' })
      return { success: true }
    })
  })

  // 代理作用域矩阵（scope-matrix.json 真源）：每个代理的可用域（list=列表页 / novel=小说工作台 / both）
  ipcMain.handle(C().ipcChannels.SETTINGS_SCOPES_GET, async () => {
    const root = await requireWorkspaceRoot()
    const matrix = await effectiveScopes(join(root, INKMIND_DIR))
    const rows = defaultAgentBindings().map(([agentId, agentName]) => ({
      agentId,
      agentName,
      scope: matrix[agentId] ?? defaultScopeFor(agentId)
    }))
    return { rows }
  })

  ipcMain.handle(C().ipcChannels.SETTINGS_SCOPES_SAVE, async (_event, data) => {
    const input = requireRecord(data, '作用域参数无效')
    const rows = input.rows
    if (!Array.isArray(rows)) throw invalidSettingsInput('作用域参数无效')
    return withSettingsFileLock(async () => {
      const inkmindDir = await requireInkmindDir()
      // 全量覆盖语义（persistToolBindings 同款）：从生效绑定表起步逐行覆盖，未提交的代理保持现值
      const current: ScopeMatrix = await effectiveScopes(inkmindDir, { strict: true })
      for (const row of rows) {
        if (!row || typeof row !== 'object' || !('agentId' in row) || typeof row.agentId !== 'string' || !agentIds().has(row.agentId)) throw invalidSettingsInput('作用域参数无效')
        const scope = 'scope' in row ? row.scope : undefined
        if (!isAgentScope(scope)) throw invalidSettingsInput(`代理 ${row.agentId} 的作用域必须是 list/novel/both`)
        current[row.agentId] = scope
      }
      await persistScopes(inkmindDir, current)
      // 作用域改变的是「各窗口的代理选择器可用集」：直接广播（watcher 可能被关闭/出错，
      // 且窗口刷新不该依赖外部监听的存活）。customAgents 是各宿主重载代理清单的既有信号。
      windowManager.broadcastRendererConfigChanged({ kind: 'customAgents' })
      return { success: true, warnings: await scopeSaveWarnings(inkmindDir, current) }
    })
  })

  // 选区快捷操作配置：get 返回归一化列表（未配置/损坏回退默认），save 校验后落盘
  ipcMain.handle(C().ipcChannels.SETTINGS_SELECTION_ACTIONS_GET, async () => {
    // 与 SAVE 及其余 SETTINGS_* 通道同口径抛「工作空间未初始化」：此前静默回默认会让设置面板
    // 可编辑但保存必失败（死路交互），且渲染层把默认值当已加载不再重试。
    // 小说窗口/浮窗侧 load 已有 catch 降级默认（selectionActions store），不受影响
    const root = await requireWorkspaceRoot()
    // readJson 自愈：文件不存在/损坏时返回 undefined → 归一化回退默认
    const raw = await readJson<unknown>(join(root, INKMIND_DIR, C().paths.selectionActionsFile), undefined)
    return { actions: normalizeSelectionActions(raw) }
  })

  ipcMain.handle(C().ipcChannels.SETTINGS_SELECTION_ACTIONS_SAVE, async (_event, data) => {
    if (!data || typeof data !== 'object' || !Array.isArray((data as { actions?: unknown }).actions)) {
      throw invalidSettingsInput('快捷操作参数无效')
    }
    const actions = normalizeSelectionActions((data as { actions: unknown[] }).actions)
    return withSettingsFileLock(async () => {
      const root = await requireWorkspaceRoot()
      await writeJson(join(root, INKMIND_DIR, C().paths.selectionActionsFile), actions)
      // 保存成功即跨窗口广播（含发起窗口：重复加载幂等，见 broadcastRendererConfigChanged 注释）
      windowManager.broadcastRendererConfigChanged({ kind: 'selectionActions' })
      return { success: true, actions }
    })
  })

  // 代理空态快捷建议配置：get 返回整表归一化结果（未配置/损坏逐代理回退默认），save 校验后落盘。
  // 键域 = 内置代理 ∪ 已注册自定义代理：读/写两侧同口径裁剪，代理删除后残留键不再进入响应与磁盘
  ipcMain.handle(C().ipcChannels.SETTINGS_AGENT_SUGGESTIONS_GET, async () => {
    // 与 SELECTION_ACTIONS_GET 同口径：未初始化抛错而非静默回默认（消除「可编辑不可保存」死路交互）；
    // 渲染层 store catch 已有降级默认逻辑
    const root = await requireWorkspaceRoot()
    // readJson 自愈：文件不存在/损坏时返回 undefined → 归一化逐代理回退默认
    const raw = await readJson<unknown>(join(root, INKMIND_DIR, C().paths.agentSuggestionsFile), undefined)
    return { suggestions: normalizeAgentSuggestionsMap(raw, await registeredCustomAgentIds(root)) }
  })

  ipcMain.handle(C().ipcChannels.SETTINGS_AGENT_SUGGESTIONS_SAVE, async (_event, data) => {
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw invalidSettingsInput('代理快捷建议参数无效')
    const suggestionsRaw = (data as { suggestions?: unknown }).suggestions
    // suggestions 必须为对象表：数组/null 等畸形载荷会让 normalizeAgentSuggestionsMap 静默回退全默认并落盘，推翻用户配置
    if (!suggestionsRaw || typeof suggestionsRaw !== 'object' || Array.isArray(suggestionsRaw)) {
      throw invalidSettingsInput('代理快捷建议参数无效')
    }
    return withSettingsFileLock(async () => {
      const root = await requireWorkspaceRoot()
      const suggestions = normalizeAgentSuggestionsMap(suggestionsRaw, await registeredCustomAgentIds(root))
      await writeJson(join(root, INKMIND_DIR, C().paths.agentSuggestionsFile), suggestions)
      windowManager.broadcastRendererConfigChanged({ kind: 'agentSuggestions' })
      return { success: true, suggestions }
    })
  })

  // 三区域字号（左树/编辑区/底部时间轴）：get 归一化读取（缺失/损坏回退默认），save 校验钳制后落盘并广播
  ipcMain.handle(C().ipcChannels.SETTINGS_FONT_SIZES_GET, async () => {
    // 与 SELECTION_ACTIONS_GET 同口径：未初始化抛错而非静默回默认（消除「可编辑不可保存」死路交互）
    const root = await requireWorkspaceRoot()
    // readJson 自愈：文件不存在/损坏时返回 undefined → normalizeFontSizes 逐区域回退出厂默认
    const raw = await readJson<unknown>(join(root, INKMIND_DIR, C().paths.fontSizesFile), undefined)
    return { fontSizes: normalizeFontSizes(raw) }
  })

  ipcMain.handle(C().ipcChannels.SETTINGS_FONT_SIZES_SAVE, async (_event, data) => {
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw invalidSettingsInput('字号参数无效')
    const payload = data as { fontSizes?: unknown }
    if (!payload.fontSizes || typeof payload.fontSizes !== 'object' || Array.isArray(payload.fontSizes)) {
      throw invalidSettingsInput('字号参数无效')
    }
    // 三键齐全校验：部分键缺失的载荷会让 normalizeFontSizes 把缺失区域静默回退默认并落盘，推翻用户既有配置
    const raw = payload.fontSizes as Record<string, unknown>
    for (const area of ['sidebar', 'editor', 'timeline'] as const) {
      if (typeof raw[area] !== 'number' || !Number.isFinite(raw[area])) throw invalidSettingsInput('字号参数无效')
    }
    const fontSizes = normalizeFontSizes(raw)
    return withSettingsFileLock(async () => {
      const root = await requireWorkspaceRoot()
      await writeJson(join(root, INKMIND_DIR, C().paths.fontSizesFile), fontSizes)
      // 保存成功即跨窗口广播（含发起窗口：重复加载幂等，见 broadcastRendererConfigChanged 注释）
      windowManager.broadcastRendererConfigChanged({ kind: 'fontSizes' })
      return { success: true, fontSizes }
    })
  })
  ipcMain.handle(C().ipcChannels.SETTINGS_MODEL_DISCOVER, async (_event, data) => {
    const root = await requireWorkspaceRoot()
    const providerId = requireString(requireRecord(data, '模型发现参数无效'), 'providerId', '模型发现参数无效')
    const modelsPath = join(root, INKMIND_DIR, C().paths.modelsFile)
    const models = await readModelsFile(modelsPath)
    const auth = await loadAuthMap(join(root, INKMIND_DIR))
    const provider = models.providers.find(p => p.id === providerId)
    if (provider?.catalog === true) throw new Error(C().settings.ui.catalogDiscoverUnsupported)
    if (!provider) throw new Error('供应商不存在')
    // Key 非必填：未配置密钥的供应商按匿名请求探测（本地 Ollama / LM Studio 等无需密钥的端点可测）；
    // 需要密钥的端点会以 401/403 的中文语义回错（describeModelServiceStatus）
    const encryptedKey = auth[provider.id]
    // provider.headers 透传（对齐 dsh-runtime toProfile 尊重 headers 的口径）：非对象形态与非字符串值逐键剔除
    const extraHeaders: Record<string, string> = {}
    if (provider.headers && typeof provider.headers === 'object' && !Array.isArray(provider.headers)) {
      for (const [key, value] of Object.entries(provider.headers)) {
        if (typeof value === 'string') extraHeaders[key] = value
      }
    }
    const apiKey = encryptedKey ? SafeStorageHelper.decrypt(encryptedKey) : ''
    // 端点分流先于地址校验：不支持自动发现的类型（bedrock）直接抛中文错误，不发生任何网络副作用
    const endpoint = discoveryEndpointFor(provider.api, String(provider.baseUrl), apiKey, extraHeaders)
    // baseUrl 允许内网/本地地址（Ollama、LM Studio、vLLM 等合法接入目标）：仅校验 URL 语法与协议，
    // 拦截 models.json 被手工改坏的地址（保存入口 validateProvider 已同款校验，此处覆盖绕过保存入口
    // 直接改文件的路径），坏地址在 fetch 前抛中文错误而非英文 TypeError
    assertValidHttpUrl(provider.baseUrl, '模型服务地址无效')
    // 超时参数在 fetch try 之外读取：constants.json 本地故障原样上抛，
    // 不被下方 catch 误包装为「模型服务请求失败」（远端服务故障话术）
    const { modelDiscoveryTimeoutMs } = C().misc
    // 端点候选按序探测，命中首个返回可读清单者即用：
    // 404 只说明「这条路径没有清单端点」（网关按协议族分目录时清单挂在族根）→ 换下一候选；
    // 401/403/429/5xx 属鉴权与上游故障，立即报错不做路径试探。
    let response: Response | null = null
    let lastStatus = 0
    for (const url of endpoint.urls) {
      let candidate: Response
      try {
        candidate = await fetch(url, {
          headers: endpoint.headers,
          // 发现接口不跟随重定向：30x 跳转会把 Authorization/x-api-key 随行带到跳转目标，泄露鉴权头
          redirect: 'error',
          signal: AbortSignal.timeout(modelDiscoveryTimeoutMs),
        })
      } catch (error) {
        if (error instanceof Error && error.name === 'TimeoutError') throw new Error('模型服务响应超时')
        // redirect: 'error' 触发的重定向单独提示（安全策略拒绝，而非地址无效）
        if (error instanceof TypeError && String((error as Error).cause ?? '').includes('redirect')) {
          throw new Error('模型服务发生了重定向，已出于安全考虑拒绝')
        }
        // 连接拒绝/TLS 失败等附带底层原因：地址可能有效，仅服务未启动，避免误导排查方向
        const cause = (error as Error).cause
        throw new Error(`模型服务请求失败：${cause instanceof Error ? cause.message : (error as Error).message}`)
      }
      if (candidate.ok) {
        response = candidate
        break
      }
      lastStatus = candidate.status
      // 未消费的响应体会把底层连接保持到超时到点（错误体虽小，规则统一）：取消失败不影响发现结果
      try {
        await candidate.body?.cancel()
      } catch {
        // 响应体本就要丢弃，取消失败无需阻断
      }
      if (candidate.status !== 404) throw new Error(describeModelServiceStatus(candidate.status))
    }
    if (!response) throw new Error(describeModelServiceStatus(lastStatus))
    // 响应体字节上限：网关异常/恶意返回超大 body 时 json() 全量读入会撑爆主进程内存。
    // 以 content-length 预检（正常网关均声明）；分块传输无该头时无法预知大小，
    // 由 modelDiscoveryTimeoutMs 兜底时长（发现为低频手动操作，风险可接受）
    const declaredBytes = Number(response.headers?.get?.('content-length') ?? Number.NaN)
    if (Number.isFinite(declaredBytes) && declaredBytes > C().misc.modelDiscoveryMaxResponseBytes) {
      throw new Error('模型服务响应体过大，已拒绝解析')
    }
    // 网关 HTML 错误页等非 JSON 响应：转换为中文错误，避免英文 SyntaxError 直达渲染端；
    // 合法 JSON 的畸形结构（null/原始值 body、data 含 null/原始值元素）同口径防御，
    // 否则下方字段访问抛英文 TypeError 直达渲染端，违反本文件手写校验守卫抛中文错误的约定
    const body: unknown = await readLimitedJsonResponse(response, C().misc.modelDiscoveryMaxResponseBytes, {
      oversize: '模型服务响应体过大，已拒绝解析',
      invalidJson: '模型服务返回了非 JSON 响应',
    })
    if (!body || typeof body !== 'object') throw new Error('模型服务返回数据格式无效')
    const bodyRecord = body as Record<string, unknown>
    const rawList = bodyRecord[endpoint.listKey]
    if (rawList !== undefined && !Array.isArray(rawList)) throw new Error('模型服务返回数据格式无效')
    // 与 inkmind-api.d.ts 声明的 { models: Model[] } 契约对齐（渲染端消费 response.models）。
    // 元数据归一单源 @shared/model-discovery：上下文缺失回退 defaultContextWindow（出厂 1M），
    // 上游给了 max_output_tokens / supported_reasoning_levels 等就随条目落盘，取不到不猜。
    const discovered = (rawList ?? [])
      .map((entry: unknown) => normalizeDiscoveredModelEntry(
        entry,
        endpoint.listKey,
        C().settings.modelDiscovery.defaultContextWindow,
      ))
      .filter((model): model is DiscoveredModelEntry => model !== null)
      .map(model => ({
        ...model,
        id: `${provider.id}:${model.id}`,
        providerId: provider.id,
        label: model.name,
        name: model.name,
      }))
    return { models: discovered }
  })

  // 设置页「测试连接」：对单个已保存模型发起一次最小对话请求（不是拉取 /models 列表）。
  // 一次一个模型：渲染层「测试连接」按钮逐个调用并汇总，单模型失败不阻断其余模型。
  // 结果存本次进程内存（models.json 不落盘），MODEL_LIST 随条目下发 testStatus/testReason。
  ipcMain.handle(C().ipcChannels.SETTINGS_MODEL_TEST, async (_event, data) => {
    const record = requireRecord(data, '模型测试参数无效')
    const providerId = requireString(record, 'providerId', '模型测试参数无效')
    const modelId = requireString(record, 'modelId', '模型测试参数无效')
    const root = await requireWorkspaceRoot()
    const epoch = modelTestEpochs.get(providerId) ?? 0
    const commitResult = (status: ModelTestResult['status'], reason?: string): void => {
      if ((modelTestEpochs.get(providerId) ?? 0) !== epoch) return
      setModelTestResult(providerId, modelId, status, reason)
    }
    try {
      const runtime = await loadDshRuntime()
      // 运行时约定 agentDir = 工作空间的 .inkmind 目录（models.json / auth.json 都在其下）
      const text = await runtime.testModelConnection(join(root, INKMIND_DIR), providerId, modelId)
      commitResult('passed')
      return { success: true, text }
    } catch (error) {
      const reason = describeError(error)
      commitResult('failed', reason)
      writeLog('warn', 'settings', `模型测试失败 provider=${providerId} model=${modelId}: ${reason.slice(0, 300)}`)
      return { success: false, reason }
    }
  })

  // EP-07-model-save：保存模型列表
  ipcMain.handle(C().ipcChannels.SETTINGS_MODEL_SAVE, async (_event, data) => {
    requireRecord(data, '模型保存参数无效')
    if (typeof data.providerId !== 'string' || !Array.isArray(data.models)) throw invalidSettingsInput('模型保存参数无效')
    // 元素级校验：null/原始值会让下方 model.id 访问抛英文 TypeError
    if (!data.models.every((model: unknown) => !!model && typeof model === 'object' && !Array.isArray(model))) throw invalidSettingsInput('模型保存参数无效')
    // 读改写段经串行锁：进入锁后才重新取得工作空间，迁移期间不会把旧根重新写活。
    return withSettingsFileLock(async () => {
      const root = await requireWorkspaceRoot()
      const inkmindDir = join(root, INKMIND_DIR)
      const modelsPath = join(inkmindDir, C().paths.modelsFile)
      const bindingPath = join(inkmindDir, C().paths.modelBindingsFile)
      const models = await readModelsFile(modelsPath)
      // 官方目录供应商的模型清单由目录实时提供：MODEL_SAVE 拒绝（增删改随目录自动更新，无手动维护面）
      if (models.providers.some(p => p.id === data.providerId && p.catalog === true)) throw invalidSettingsInput(C().settings.form.catalogModelManaged)
      let idx = models.providers.findIndex(p => p.id === data.providerId)
      if (idx < 0) throw new Error('供应商不存在')
      const existing = models.providers[idx].models ?? []
      // 官方桥支持的线协议白名单：随 pi-ai 版本漂移，运行时读取（保存路径才需要，不进启动热路径）
      const piAi = await import('@deepseek-ai/dsh-llm-pi-ai')
      const supported = piAi.supportedProtocols()
      let removedModelIds = new Set<string>()
      if (data.replace === true) {
        const modelIds = new Set<string>()
        models.providers[idx].models = data.models.map((model: Record<string, unknown>) => {
          const modelId = normalizeModelId(data.providerId, model.id ?? model.label)
          if (modelIds.has(modelId)) throw new Error('该模型 ID 已存在')
          modelIds.add(modelId)
          return rebuildSavedModel(model, modelId, models.providers[idx].api, supported)
        })
        const nextIds = new Set((models.providers[idx].models ?? []).map(model => `${data.providerId}:${model.id}`))
        removedModelIds = new Set(existing.map(model => `${data.providerId}:${model.id}`).filter(id => !nextIds.has(id)))
      } else {
        const merged = new Map(existing.map(model => [model.id, model] as const))
        const batchIds = new Set<string>()
        for (const model of data.models) {
          const modelId = normalizeModelId(data.providerId, model.id ?? model.label)
          // 区分批次内重复与撞库既有模型：合并语义为「仅追加」，既有模型更新请走 replace 分支
          if (batchIds.has(modelId)) throw new Error('该模型 ID 在本次提交中重复')
          if (merged.has(modelId)) throw new Error('该模型 ID 已存在')
          batchIds.add(modelId)
          merged.set(modelId, rebuildSavedModel(model, modelId, models.providers[idx].api, supported))
        }
        models.providers[idx].models = Array.from(merged.values())
      }
      const bindingConfig = await readBindingsFile(bindingPath)
      const firstModelId = models.providers[idx].models?.[0]?.id
      let bindingPayload: {
        defaultModelId: string | null
        defaultThinkingLevel?: string
        bindings: Array<{ agentId: string; modelId: string | null; thinkingLevel?: string; temperature?: number }>
      }
      if (!bindingConfig.defaultModelId && !bindingConfig.bindings?.length && firstModelId) {
        // 首个模型自动补位默认：磁盘既无默认模型也无绑定，此时不存在可继承的默认级变体（悬空偏好不搬运）
        bindingPayload = {
          defaultModelId: `${data.providerId}:${firstModelId}`,
          bindings: defaultAgentBindings().map(([agentId]) => ({ agentId, modelId: null }))
        }
      } else {
        const modelIds = collectModelIds(models)
        // 官方目录供应商模型不在文件快照必含集：普通保存的合法性集合并集实时目录
        addCatalogProviderIds(modelIds, models, await loadProviderCatalog())
        const defaultModelId = bindingConfig.defaultModelId && modelIds.has(bindingConfig.defaultModelId) ? bindingConfig.defaultModelId : null
        // 默认模型的变体偏好随默认模型保留（归一后落盘，手工改坏值不回写）；
        // 默认模型被清空（悬空）即无默认可继承变体，一并清除
        const defaultLevel = defaultModelId === null ? undefined : normalizeThinkingLevel(bindingConfig.defaultThinkingLevel)
        const bindings = bindingConfig.bindings.map(binding => {
          const modelId = binding.modelId && modelIds.has(binding.modelId) ? binding.modelId : null
          const level = modelId === null ? undefined : normalizeThinkingLevel(binding.thinkingLevel)
          // 温度不随模型绑定变化：模型增删不清代理的采样配置，原值透传
          const temperature = normalizeAgentTemperature(binding.temperature)
          return {
            agentId: binding.agentId,
            modelId,
            ...(level === undefined ? {} : { thinkingLevel: level }),
            ...(temperature === undefined ? {} : { temperature }),
          }
        })
        bindingPayload = {
          defaultModelId,
          ...(defaultLevel === undefined ? {} : { defaultThinkingLevel: defaultLevel }),
          bindings,
        }
      }
      // models.json 与 model-bindings.json 同一可恢复提交单元（provider-config-transaction 的附属文件模式）：
      // models 写成功而绑定清理写失败时双侧原始字节一并恢复，磁盘不残留指向已删模型的绑定
      await withProviderConfigTransaction(inkmindDir, async transaction => {
        await transaction.write(async () => {
          await writeJson(modelsPath, models)
          await writeJson(bindingPath, bindingPayload)
        })
      })
      // replace 分支（编辑/删除/重命名）：模型的协议/容量/思考声明可能变化，旧测试结果作废；
      // 合并分支（追加模型）不改既有模型，保留它们的绿点/红点。
      if (data.replace === true) clearModelTestResults(data.providerId)
      if (removedModelIds.size > 0) {
        let clearedCustomAgents = 0
        try {
          clearedCustomAgents = await clearCustomAgentModelRefs(join(root, INKMIND_DIR), modelId => removedModelIds.has(modelId))
          if (clearedCustomAgents > 0) {
            writeLog('info', 'settings', `模型删除联动清理自定义代理绑定 provider=${data.providerId} 受影响代理数=${clearedCustomAgents}`)
            windowManager.broadcastRendererConfigChanged({ kind: 'customAgents' })
          }
        } catch (err) {
          writeLog('warn', 'settings', `模型删除后自定义代理绑定清理失败 provider=${data.providerId}: ${String(err)}`)
        }
      }
      // 搜索后端模型取首个有 Key 供应商的首个模型；模型列表保存后立即重挂 web fiber，
      // 避免下一轮对话仍使用已删除/替换前的旧模型。
      void Promise.resolve()
        .then(() => loadDshRuntime())
        .then(runtime => runtime.reloadWebTools())
        .catch(err => writeLog('warn', 'settings', `模型保存后联网搜索工具热重挂失败: ${String(err)}`))
      await refreshModelGateway()
      windowManager.broadcastRendererConfigChanged({ kind: 'modelBindings' })
      return { success: true }
    })
  })

  // EP-07-binding-get：获取代理模型绑定
  ipcMain.handle(C().ipcChannels.SETTINGS_BINDING_GET, async () => {
    const root = await requireWorkspaceRoot()
    const bindingPath = join(root, INKMIND_DIR, C().paths.modelBindingsFile)
    const bindings = await readBindingsFile(bindingPath)
    const persisted = new Map(bindings.bindings.map(binding => [binding.agentId, binding]))
    return {
      defaultModelId: bindings.defaultModelId ?? null,
      // 默认模型的变体偏好：缺省/损坏归一到「跟随目录默认档」（键省略）
      ...(normalizeThinkingLevel(bindings.defaultThinkingLevel) === undefined ? {} : { defaultThinkingLevel: normalizeThinkingLevel(bindings.defaultThinkingLevel) }),
      bindings: defaultAgentBindings().map(([agentId, agentName]) => {
        // 思考档位偏好：缺省/损坏归一到「跟随目录默认」（与 dsh-runtime resolveAgentModelCall 同口径）
        const level = normalizeThinkingLevel(persisted.get(agentId)?.thinkingLevel)
        // 温度：缺省/越界一律不回传（键省略 = 界面显示未设置），与 main 装配同一归一函数
        const temperature = normalizeAgentTemperature(persisted.get(agentId)?.temperature)
        return {
          agentId,
          agentName,
          modelId: persisted.get(agentId)?.modelId ?? null,
          ...(level === undefined ? {} : { thinkingLevel: level }),
          ...(temperature === undefined ? {} : { temperature }),
        }
      })
    }
  })

  // EP-07-binding-save：保存代理模型绑定
  ipcMain.handle(C().ipcChannels.SETTINGS_BINDING_SAVE, async (_event, data) => {
    requireRecord(data, '模型绑定参数无效')
    if (!Array.isArray(data.bindings)) throw invalidSettingsInput('模型绑定参数无效')
    // 读改写段经串行锁：进入锁后才重新取得工作空间，迁移期间不会把旧根重新写活。
    return withSettingsFileLock(async () => {
      const root = await requireWorkspaceRoot()
      const bindingPath = join(root, INKMIND_DIR, C().paths.modelBindingsFile)
      // 读改写路径严格解析：宽容 readJson 会把损坏/不可读文件折成默认结构再整档覆写，
      // 未提交的既有绑定与可恢复原件会被静默抹掉。损坏先留 .bak 再拒绝；仅缺失按空结构起步。
      let current: { defaultModelId?: string | null; defaultThinkingLevel?: unknown; bindings?: unknown[] }
      try {
        const raw = await readFile(bindingPath, 'utf-8')
        let parsed: unknown
        try {
          parsed = JSON.parse(raw)
        } catch (parseError) {
          await copyFile(bindingPath, `${bindingPath}.bak`).catch(() => undefined)
          throw new Error(`模型绑定文件损坏，已保留备份并拒绝覆盖：${describeError(parseError)}`)
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('模型绑定文件形态无效（须为 JSON 对象），拒绝覆盖')
        }
        const record = parsed as Record<string, unknown>
        if (record.defaultModelId !== undefined && record.defaultModelId !== null && typeof record.defaultModelId !== 'string') {
          throw new Error('模型绑定文件 defaultModelId 形态无效，拒绝覆盖')
        }
        if (record.bindings !== undefined && !Array.isArray(record.bindings)) {
          throw new Error('模型绑定文件 bindings 形态无效（须为数组），拒绝覆盖')
        }
        current = record as { defaultModelId?: string | null; defaultThinkingLevel?: unknown; bindings?: unknown[] }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          current = { defaultModelId: null, bindings: [] }
        } else {
          throw error
        }
      }
      const models = await readModelsFile(join(root, INKMIND_DIR, C().paths.modelsFile))
      const modelIds = collectModelIds(models)
      // 官方目录供应商模型不在 models.json：绑定/默认模型合法性并集实时目录（与 MODEL_LIST 合成同源）
      addCatalogProviderIds(modelIds, models, await loadProviderCatalog())
      const selectableModelIds = collectModelIds(models, true)
      addCatalogProviderIds(selectableModelIds, models, await loadProviderCatalog(), true)
      const previousBindings = new Map((current.bindings ?? []).flatMap(binding => {
        if (!binding || typeof binding !== 'object' || !('agentId' in binding) || typeof binding.agentId !== 'string') return []
        return [[binding.agentId, 'modelId' in binding && typeof binding.modelId === 'string' ? binding.modelId : null] as const]
      }))
      // 渲染端显式传 null（清除默认模型）必须落盘：仅字段缺省时回退磁盘旧值。
      // Object.hasOwn 判定（与本文件 GLOBAL_SAVE 防御口径统一）：原型污染键经 in 运算符会被误判为显式传值
      const defaultModelId = Object.hasOwn(data, 'defaultModelId') ? (data.defaultModelId ?? null) : (current.defaultModelId ?? null)
      if (defaultModelId && !modelIds.has(defaultModelId)) throw new Error('默认模型不存在')
      if (defaultModelId && defaultModelId !== current.defaultModelId && !selectableModelIds.has(defaultModelId)) {
        throw invalidSettingsInput(C().settings.form.modelProviderDisabled)
      }
      // 默认模型的变体偏好：取值域同绑定级（词表 + 'auto'）；缺省沿用磁盘旧值
      const rawDefaultLevel = Object.hasOwn(data, 'defaultThinkingLevel') ? data.defaultThinkingLevel : (current as { defaultThinkingLevel?: unknown }).defaultThinkingLevel
      if (rawDefaultLevel !== undefined && rawDefaultLevel !== null && typeof rawDefaultLevel !== 'string') {
        throw new Error('默认模型思考档位设置无效')
      }
      if (typeof rawDefaultLevel === 'string' && !(rawDefaultLevel === THINKING_AUTO || THINKING_LEVEL_IDS.includes(rawDefaultLevel))) {
        throw new Error('默认模型思考档位设置无效')
      }
      // 批次内 agentId 重复显式报错（与 MODEL_SAVE 的重复模型 ID 口径一致）：读取侧 new Map 静默取最后一行，双行落盘即数据歧义
      const seenAgentIds = new Set<string>()
      for (const binding of data.bindings) {
        if (!binding || !agentIds().has(binding.agentId) || (binding.modelId && !modelIds.has(binding.modelId))) throw new Error('代理模型绑定无效')
        if (binding.modelId && binding.modelId !== previousBindings.get(binding.agentId) && !selectableModelIds.has(binding.modelId)) {
          throw invalidSettingsInput(C().settings.form.modelProviderDisabled)
        }
        // 档位偏好取值域 = pi-ai 档位词表 + 'auto'；非法值落盘会变成向模型发未知档位（dsh-llm 拒整轮）
        if (Object.hasOwn(binding, 'thinkingLevel') && typeof binding.thinkingLevel === 'string'
          && !(binding.thinkingLevel === THINKING_AUTO || THINKING_LEVEL_IDS.includes(binding.thinkingLevel))) {
          throw new Error('思考档位设置无效')
        }
        if (seenAgentIds.has(binding.agentId)) throw new Error('代理模型绑定存在重复条目')
        seenAgentIds.add(binding.agentId)
        // 温度：显式传值（含 null = 清除）才校验；越界/非有限数一律拒绝落盘。
        // 归一函数同时是取值域真源（constants agents.temperature），与装配侧同一实现
        if (binding.temperature !== undefined && binding.temperature !== null
          && normalizeAgentTemperature(binding.temperature) === undefined) {
          throw new Error(C().settings.ui.temperatureInvalid)
        }
      }
      await writeJson(bindingPath, {
        defaultModelId,
        ...(normalizeThinkingLevel(rawDefaultLevel) === undefined ? {} : { defaultThinkingLevel: normalizeThinkingLevel(rawDefaultLevel) }),
        // 白名单重建：仅落盘已校验字段，丢弃请求携带的多余字段。
        // 代理级变体只在自选模型时保留：未自选（modelId=null）即随默认模型的变体，悬空偏好落盘即清。
        // 温度与变体解耦：未自选模型同样保留（它是代理级采样配置，不随模型绑定变化）
        bindings: data.bindings.map((binding: { agentId: string; modelId?: unknown; thinkingLevel?: unknown; temperature?: unknown }) => {
          const modelId = typeof binding.modelId === 'string' ? binding.modelId : null
          const level = modelId === null ? undefined : normalizeThinkingLevel(binding.thinkingLevel)
          const temperature = normalizeAgentTemperature(binding.temperature)
          return {
            agentId: binding.agentId,
            modelId,
            ...(level === undefined ? {} : { thinkingLevel: level }),
            ...(temperature === undefined ? {} : { temperature }),
          }
        })
      })
      windowManager.broadcastRendererConfigChanged({ kind: 'modelBindings' })
      return { success: true }
    })
  })

  ipcMain.handle(C().ipcChannels.SETTINGS_WORKSPACE_GET, async () => ({ path: await getWorkspaceRoot() }))
  // 打开运行日志目录（设置页「小说存放目录」面板）：目录解析与 logger 写入口径单一真源
  //（resolveLogsDir：工作空间根/logs，未配置工作空间回退应用配置目录/logs）。
  // mkdir 保底覆盖日志初始化失败/目录被外部删除的场景；openPath 失败以软失败返回
  //（reason 携带系统错误串），成功留痕日志便于事后核对用户实际打开的目录
  ipcMain.handle(C().ipcChannels.SETTINGS_OPEN_LOGS_DIR, async () => {
    const dir = await resolveLogsDir()
    await mkdir(dir, { recursive: true })
    const openError = await shell.openPath(dir)
    if (openError) {
      writeLog('error', 'main', `[settings] 打开日志目录失败 dir=${dir}: ${openError}`)
      return { success: false, reason: `打开日志目录失败：${openError}` }
    }
    writeLog('info', 'main', `[settings] 已打开日志目录: ${dir}`)
    return { success: true, path: dir }
  })
  // 导出诊断包（纯程序化本地打包，不调用模型/网络）：完整诊断默认包含完整对话原文与完整日志，
  // 精简诊断仅保留脱敏日志/结构化事件/配置摘要；auth.json 永不导出、已配置密钥明文替换为 ***。
  ipcMain.handle(C().ipcChannels.SETTINGS_EXPORT_DIAGNOSTICS, async (event, data: unknown): Promise<DiagnosticsExportResponse> => {
    let mode: DiagnosticsExportMode = 'full'
    if (data !== undefined && data !== null) {
      const record = validateRecord(data, '诊断导出参数无效', invalidSettingsInput)
      if (record.mode !== undefined && record.mode !== null) {
        if (record.mode !== 'full' && record.mode !== 'minimal') throw invalidSettingsInput('诊断导出参数无效')
        mode = record.mode
      }
    }
    const now = new Date()
    const pad = (value: number, len = 2) => String(value).padStart(len, '0')
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
    const options: Electron.SaveDialogOptions = {
      title: '导出诊断包',
      defaultPath: `InkMind-诊断包-${stamp}.zip`,
      filters: [{ name: '墨灵诊断包', extensions: ['zip'] }]
    }
    const parent = BrowserWindow.fromWebContents(event.sender)
    const save = parent && !parent.isDestroyed()
      ? await dialog.showSaveDialog(parent, options)
      : await dialog.showSaveDialog(options)
    if (save.canceled || !save.filePath) return { canceled: true }
    const result = await buildDiagnosticsArchive(save.filePath, { mode })
    writeLog('info', 'main', `诊断包已导出 mode=${mode} files=${result.fileCount} bytes=${result.totalBytes} skipped=${result.skippedFiles} path=${save.filePath}`)
    return {
      canceled: false,
      success: true,
      path: save.filePath,
      mode,
      fileCount: result.fileCount,
      totalBytes: result.totalBytes,
      skippedFiles: result.skippedFiles
    }
  })

  ipcMain.handle(C().ipcChannels.SETTINGS_WORKSPACE_MIGRATE, async (event, data) => {
    const toPath = requireString(requireRecord(data, '工作空间迁移参数无效'), 'toPath', '工作空间迁移参数无效')
    // fail-fast：窗口关闭与搬迁编排之前先按当前工作空间根做全量校验（含双向嵌套守卫）
    validateMigrationPath(toPath, await getWorkspaceRoot())
    if (!existsSync(toPath)) throw invalidSettingsInput('工作空间迁移目标目录不存在')
    let isDirectory = false
    try { isDirectory = statSync(toPath).isDirectory() } catch { /* handled below */ }
    if (!isDirectory) throw invalidSettingsInput('工作空间迁移目标必须是目录')
    // 重入互斥：关窗循环 + moveDirectory 全程不可交错（见 workspaceMigrating 声明处注释）
    if (workspaceMigrating) throw invalidSettingsInput('工作空间迁移进行中，请稍候')
    workspaceMigrating = true
    try {
      // config.json 读-改-写段经共享写锁（settings-write-queue.ts）：与 THEME_SET（theme.ts）/
      // AUTHOR_SAVE 同一条队列——迁移的 readAppConfigStrict→migrateWorkspace 落盘期间，
      // 并发的主题/作者名保存不得基于旧快照覆盖 workspaceRoot（历史上迁移仅自互斥，锁不互通）。
      // 外层再串 settings 文件队列：moveDirectory 搬迁 .inkmind 期间，并发的 SETTINGS_* 读-改-写
      // 若读在搬迁前、写在搬迁后，writeTextAtomically 的 mkdir recursive 会把旧目录复活成孤儿半截目录
      // （锁序 settings→config 单向：两队列各自的任务体均不跨取对方锁，无死锁）
      const fromPath = await withSettingsFileLock(() => withConfigWriteLock(async () => {
        // 迁移入口是读-改-写路径：必须严格读取（readAppConfigStrict 契约点名本入口），
        // 瞬时读取失败/损坏时抛错中止迁移，绝不带默认值继续落盘清空 novels
        const current = await readAppConfigStrict()
        // 权威复核：fail-fast 之后配置可能已变（或 getWorkspaceRoot 缓存缺失），按本次读到的
        // 工作空间根再走一遍同一校验（含双向嵌套守卫），以配置文件为准
        validateMigrationPath(toPath, current.workspaceRoot)
        // 迁移前忙判定（与恢复出厂同源）：在途会话/流水线/导入都在往旧根写盘，搬目录会与它们竞态
        await assertWorkspaceMigrationIdle()
        // 常驻服务必须先于目录搬迁收口：受管服务/网关/内嵌插件/运行时都绑定旧根的 DSH_HOME，
        // 搬迁期间仍持有文件句柄与异步写。放下面的关窗之后再做就晚了。
        const { stopModelGateway } = await import('../agent/model-gateway.js')
        await stopModelGateway().catch(error => {
          writeLog('warn', 'settings', `工作空间迁移前模型网关停止失败（继续迁移）: ${describeError(error)}`)
        })
        const { releaseDshRuntimeForWorkspaceChange } = await loadDshRuntime()
        await releaseDshRuntimeForWorkspaceChange().catch(error => {
          writeLog('warn', 'settings', `工作空间迁移前运行时释放失败（继续迁移）: ${describeError(error)}`)
        })
        // 等待窗口关闭的超时上限：constants.json 真源（AGENTS.md 规则 3：常量必须从文件读取）
        const { migrationWindowCloseTimeoutMs } = C().misc
        // 迁移前必须等全部小说窗口真正关闭（win.close 尊重渲染层 beforeunload 的未保存确认）：
        // 不等待即 moveDirectory 时，残留窗口的自动保存经 writeFile 的 mkdir recursive
        // 会把已迁走的旧目录「复活」成半截孤儿目录（与 WORKSPACE_DELETE_NOVELS 同款竞态）。
        // 用户在确认对话框选择取消则窗口保持打开：超时后检测到仍存活即中止迁移，绝不带窗口硬迁
        // 串行关窗为有意 UX：每个窗口的 beforeunload 确认框逐个弹出，Promise.all 并发关闭会让多个模态确认框叠置
        for (const novel of current.novels) {
          const webContents = windowManager.getWebContents(novel.id)
          // getWebContents 的事件投递契约对「只有后台 cwd 登记」的小说会回退到列表窗：
          // 必须复核归属，否则迁移会关掉列表窗（中止正在进行的导入，甚至销毁 IPC sender）
          const owned = Boolean(webContents && !webContents!.isDestroyed()
            && windowManager.getNovelIdByWebContents(webContents!) === novel.id)
          const win = owned ? BrowserWindow.fromWebContents(webContents!) : null
          if (win && !win.isDestroyed()) {
            const closed = windowManager.waitForWindowClosed(win, migrationWindowCloseTimeoutMs)
            win.close()
            await closed
            if (!win.isDestroyed()) throw invalidSettingsInput('小说窗口未能关闭（可能存在未保存的修改），迁移已中止；请保存或放弃修改后重试')
          } else {
            // 窗口不存在/webContents 已销毁：兜底走统一关闭路径（WindowManager 内部幂等），
            // 与 if 分支同口径等待 closed——注册表中仍有窗口实例时 close() 是异步完成的，
            // 不等待即搬目录会与其 teardown 写入竞态
            const fallbackWin = windowManager.closeNovelWindow(novel.id)
            if (fallbackWin && !fallbackWin.isDestroyed()) {
              await windowManager.waitForWindowClosed(fallbackWin, migrationWindowCloseTimeoutMs)
            }
          }
        }
        // 迁移前停掉绑定旧根的目录监听：Windows 上子目录句柄会让 .inkmind/plugins 的 rename
        // 直接 EPERM（本次实测：.inkmind → 新根失败）；失败路径再挂回旧根。
        const [{ stopWorkspaceConfigWatch }, { stopPluginWatch, startPluginWatch }, { stopNetworkRunResumes }] = await Promise.all([
          import('../settings/workspace-config-watch.js'),
          import('../agent/plugin-loader.js'),
          import('../pipeline/startup-auto-resume.js'),
        ])
        stopWorkspaceConfigWatch()
        stopPluginWatch()
        // 网络自动恢复定时器按旧根的运行记录排程；迁移期间不得触发，成功/失败后按对应根重排
        stopNetworkRunResumes()
        const oldRoot = current.workspaceRoot
        try {
          await migrateWorkspace(current.workspaceRoot, toPath)
        } catch (error) {
          void import('../settings/workspace-config-watch.js')
            .then(module => module.restartWorkspaceConfigWatch())
            .catch(restartError => writeLog('warn', 'settings', `迁移失败后配置目录监听重挂失败: ${describeError(restartError)}`))
          if (oldRoot) {
            void import('../pipeline/startup-auto-resume.js')
              .then(module => module.scheduleNetworkRunResumes({
                windowManager,
                workspaceRoot: oldRoot,
                agentDir: join(oldRoot, INKMIND_DIR),
              }))
              .catch(restartError => writeLog('warn', 'settings', `迁移失败后网络自动恢复重排失败: ${describeError(restartError)}`))
          }
          startPluginWatch()
          await refreshModelGateway()
          throw error
        }
        // DSH_HOME 必须随新根重钉：插件目录与用户覆写 profile 在重启运行时都按它解析，
        // 仍指旧根会在旧目录重建 plugins 和 profile。
        const { pinDshHome } = await import('../agent/dsh-home.js')
        pinDshHome(toPath)
        return current.workspaceRoot
      }))
      // 迁移成功留痕：事后据 from→to 定位数据落点（搬迁属破坏性路径，必须可追溯）
      writeLog('info', 'settings', `工作空间迁移完成 from=${fromPath} to=${toPath}`)
      // 常量覆盖层随工作空间迁移切换：新根的 .inkmind/constants.json 成为覆盖真源，
      // 本进程快照必须重载（窗口随后关闭重建，preload 会取到新快照；不重载则残留引用持旧覆盖值）
      reloadAppConstants()
      // 网络暂停运行的自动恢复定时器按新根重排（旧根定时器已在迁移前停止；运行记录已随 .inkmind 搬迁）
      void import('../pipeline/startup-auto-resume.js')
        .then(module => module.scheduleNetworkRunResumes({
          windowManager,
          workspaceRoot: toPath,
          agentDir: join(toPath, INKMIND_DIR),
        }))
        .catch(err => writeLog('warn', 'settings', `网络自动恢复迁移重排失败: ${describeError(err)}`))
      // 工作空间配置目录监听随根切换重挂（技能/代理矩阵热更新继续指向新根）；失败只留痕
      void import('../settings/workspace-config-watch.js')
        .then(module => module.restartWorkspaceConfigWatch())
        .catch(err => writeLog('warn', 'settings', `配置目录监听迁移重挂失败: ${describeError(err)}`))
      // 插件目录监听随工作空间迁移改挂（新根 <DSH_HOME>/plugins）：旧根的监听会继续触发重引导，
      // 新根放入插件则无人监听。监听器按「根变化即重挂」实现，这里必须显式调一次。
      void import('../agent/plugin-loader.js')
        .then(module => module.startPluginWatch())
        .catch(err => writeLog('warn', 'settings', `插件目录监听迁移重挂失败: ${describeError(err)}`))
      // 迁移成功后日志目录随新根重定向：否则后续日志持续写入旧工作空间 logs/，无从在新根定位问题
      void reinitFileLogging()
      // 模型网关同样按新根的设置与模型配置重起；旧根服务已在搬迁前停止。
      await refreshModelGateway()
      // 对外 MCP 服务随工作空间切换：启停意图的真源在新根的 settings.yaml，故先停（旧根的意图
      // 不该带进新工作空间，也不该让旧端口继续对外服务），再按新根的意图决定是否重起。
      // 失败只留痕：迁移本身已成功，不因外部接入服务的启停而回滚用户裁决的工作空间。
      await applyMcpServerEnabledAfterWorkspaceChange()
      // 迁移成功后推送刷新：列表窗口的 AppHeader 路径与小说列表、设置窗口 WorkspacePanel 的路径显示
      // 均会停留旧工作空间数据直到窗口重建（窗口不存在/已销毁时跳过）。
      // event.sender = 迁移发起窗口（设置窗口或列表窗口的「选择目录」入口）：与列表窗口同源时去重
      const listWebContents = windowManager.getListWebContents()
      sendRendererEvent(listWebContents, C().ipcChannels.SETTINGS_WORKSPACE_CHANGED)
      const sender = event.sender
      if (sender && !sender.isDestroyed() && sender !== listWebContents) {
        sendRendererEvent(sender, C().ipcChannels.SETTINGS_WORKSPACE_CHANGED)
      }
      return { success: true }
    } finally {
      workspaceMigrating = false
    }
  })

  // 恢复出厂设置（执行段）：清盘 .inkmind 自定义设置 + 出厂重种子 + 复位界面偏好，全程不碰
  // 小说产物。忙则拒（AI 任务/流水线/导入）→ 关闭全部小说窗口（未保存确认被取消即
  // 中止）→ 双文件锁内清盘（与迁移同锁序，期间并发设置写不落到清盘后的旧快照上）。
  // 重启不在此处触发：渲染层收到成功回执后先清空 localStorage，再调 RESTART 频道（两段式——
  // 一步到位会在响应送达前杀死窗口，清理代码永远跑不到）。
  ipcMain.handle(C().ipcChannels.SETTINGS_FACTORY_RESET, async () => {
    if (factoryResetRunning) throw invalidSettingsInput(C().factoryReset.ui.busyRunning)
    factoryResetRunning = true
    try {
      await requireWorkspaceRoot()
      const report = await withSettingsFileLock(() => withConfigWriteLock(async () => {
        const root = await requireWorkspaceRoot()
        // 忙判定先于关窗：在途任务直接拒绝，避免关窗把任务静默中止在半途
        await assertFactoryResetIdle()
        await windowManager.closeAllNovelWindows(C().misc.migrationWindowCloseTimeoutMs)
        // 清盘前收口绑定旧根的后台服务（网关/受管服务/常驻运行时/对外 MCP）：
        // 意图文档即将被删除，监听不能带着旧配置继续对外服务
        const { releaseWorkspaceBoundServices } = await import('../workspace-teardown.js')
        await releaseWorkspaceBoundServices('factory-reset')
        return resetWorkspaceToFactory(root)
      }))
      // 清盘后的运行态对账（与对话路径共用同一收口：常量重载 + 主题对账 + 技能目录失效与广播——
      // 本路径在重启被跳过/失败的会话里不再带陈旧技能目录继续运行）
      await applyFactoryResetRuntimeRefresh(windowManager)
      factoryResetApplied = true
      writeLog('warn', 'settings', `[factory-reset] 执行完成: 清除 ${report.removedEntries.length} 项，失败 ${report.failures.length} 项`)
      return { success: true }
    } finally {
      factoryResetRunning = false
    }
  })

  // 恢复出厂设置（重启段）：渲染层清空 localStorage 与草稿脏标记后调用。先落 relaunch 再走
  // 优雅退出链（before-quit 清理：destroy 窗口不触发 beforeunload、MCP 子进程收口、授权水位
  // flushSeen、日志冲刷）；延迟调度同时给本响应送达与渲染层存储提交留出余量。
  // 测试会话不重启（e2e 需在断言重置结果后保持进程存活），返回 restarted:false 供 UI 换个提示。
  ipcMain.handle(C().ipcChannels.SETTINGS_FACTORY_RESET_RESTART, async () => {
    if (!factoryResetApplied) throw invalidSettingsInput(C().factoryReset.ui.restartWithoutReset)
    if (process.env.NODE_ENV === 'test') {
      writeLog('info', 'settings', '[factory-reset] 测试会话不重启应用')
      return { success: true, restarted: false }
    }
    if (!factoryResetRestartScheduled) {
      factoryResetRestartScheduled = true
      const { restartDelayMs } = C().factoryReset
      writeLog('info', 'settings', `[factory-reset] 应用将在 ${restartDelayMs}ms 后重启`)
      setTimeout(() => {
        // 运行期 dsh 引导会在主进程 process.env 上持久设置 ELECTRON_RUN_AS_NODE=1
        // （agent/dsh-runtime.ts：官方 subprocess runner 需要 electron.exe 以 Node 语义执行，
        // 官方包每次 spawn 动态读父进程环境，该变量须常驻）。relaunch 继承当前进程环境：
        // 不清掉它，重启后的 electron.exe 会把应用入口当纯 Node 脚本执行，启动即崩、GUI 永不回来。
        // 重启语义是「回到 GUI 应用」，必须以干净环境重启。
        delete process.env.ELECTRON_RUN_AS_NODE
        app.relaunch()
        app.quit()
      }, restartDelayMs)
    }
    return { success: true, restarted: true }
  })

  // 主题偏好：渲染进程切换主题（外观 + 配色两轴）时持久化，主进程据此匹配新窗口背景色；
  // 同时广播其余窗口跟随切换（多窗口各自持有独立 theme 状态，不广播则列表/工作台主题分裂）
  ipcMain.handle(C().ipcChannels.SETTINGS_THEME_SET, async (event, data) => {
    const input = requireRecord(data, '主题参数无效')
    const variant = requireString(input, 'variant', '主题参数无效')
    if (variant !== 'light' && variant !== 'dark') throw invalidSettingsInput('主题取值无效')
    const palette = input.palette === undefined ? undefined : requireString(input, 'palette', '配色参数无效')
    if (palette !== undefined && !C().theme.palettes.includes(palette)) throw invalidSettingsInput('配色取值无效')
    await applyThemeVariant(variant)
    if (palette !== undefined) await applyThemePalette(palette)
    // 广播载荷取本次实际生效的两轴（palette 未给出时回读主进程当前配色）
    windowManager.broadcastThemeChange({ variant, palette: palette ?? getCurrentThemePalette() }, event.sender)
    return { success: true }
  })

  // 主题读取：渲染层启动时与主进程持久化值对账（localStorage 被清/跨窗口分叉时以 config.json 为权威）
  ipcMain.handle(C().ipcChannels.SETTINGS_THEME_GET, async () => {
    return { variant: getCurrentThemeVariant(), palette: getCurrentThemePalette() }
  })

  // 代理配置：读取（工作空间 .inkmind/agent-presets.yml，官方 dsh 组合条目形态；全部内置代理含 general 同文件）
  ipcMain.handle(C().ipcChannels.SETTINGS_AGENT_PRESETS_GET, async () => {
    const inkmindDir = await requireInkmindDir()
    const config = await readAgentPresetsFile(inkmindDir)
    // 提示词长度上限随读取响应下发：UI maxlength 与下方保存校验同源
    // （defaults/constants.json），消除渲染侧硬编码 20000 与真源漂移
    const { promptMaxLength } = C().misc
    return { base: config.base, agents: config.agents, promptMaxLength }
  })

  // 代理配置：保存（可选字段分别落盘；persona 逐字段校验，键面为内置 AgentId）
  ipcMain.handle(C().ipcChannels.SETTINGS_AGENT_PRESETS_SAVE, async (_event, data) => {
    const input = requireRecord(data, '代理配置参数无效')
    // 读改写段经串行锁：进入锁后才重新取得工作空间，迁移期间不会把旧根重新写活。
    return withSettingsFileLock(async () => {
      const inkmindDir = await requireInkmindDir()
      // trim 口径（base 与 persona 两处统一）：纯空白经 trim 判空拒绝，
      // 长度上限与落盘值均按原始文本计（保留用户格式）——校验对象与持久化对象一致
      if (input.base !== undefined || input.agents !== undefined) {
        const current = await readAgentPresetsFile(inkmindDir)
        const next: AgentPresetsConfig = { base: current.base, agents: { ...current.agents } }
        if (input.base !== undefined) {
          if (typeof input.base !== 'string' || !input.base.trim()) throw invalidSettingsInput('全局基础提示词不能为空')
          const { promptMaxLength } = C().misc
          if (input.base.length > promptMaxLength) throw invalidSettingsInput('全局基础提示词超出长度上限')
          next.base = input.base
        }
        if (input.agents !== undefined) {
          if (!input.agents || typeof input.agents !== 'object' || Array.isArray(input.agents)) throw invalidSettingsInput('代理 persona 必须为对象')
          const agents = input.agents as Record<string, unknown>
          const normalized: Record<string, ReturnType<typeof defaultPersona>> = {}
          for (const [agentId, rawPersona] of Object.entries(agents)) {
            if (!rawPersona || typeof rawPersona !== 'object' || Array.isArray(rawPersona)) throw invalidSettingsInput(`代理 persona 必须为对象：${agentId}`)
            if (!agentIds().has(agentId)) throw invalidSettingsInput(`未知代理：${agentId}`)
            const persona = rawPersona as Record<string, unknown>
            for (const field of ['prefix', 'suffix'] as const) {
              if (persona[field] !== undefined && typeof persona[field] !== 'string') throw invalidSettingsInput(`代理 persona.${field} 必须为字符串：${agentId}`)
            }
            for (const field of ['complete', 'includeRuntimeContext'] as const) {
              if (persona[field] !== undefined && typeof persona[field] !== 'boolean') throw invalidSettingsInput(`代理 persona.${field} 必须为布尔：${agentId}`)
            }
            const prefix = typeof persona.prefix === 'string' ? persona.prefix : ''
            const suffix = typeof persona.suffix === 'string' ? persona.suffix : ''
            const { promptMaxLength } = C().misc
            if (prefix.length > promptMaxLength) throw invalidSettingsInput(`代理身份段超出长度上限：${agentId}`)
            if (suffix.length > promptMaxLength) throw invalidSettingsInput(`代理收尾段超出长度上限：${agentId}`)
            // prefix 空白 = 该代理仅保留全局基础（合法，不拒绝）；两个开关缺省取官方缺省值
            normalized[agentId] = {
              prefix,
              suffix,
              complete: persona.complete === true,
              includeRuntimeContext: persona.includeRuntimeContext !== false,
            }
          }
          next.agents = normalized
        }
        await writeAgentPresetsFile(inkmindDir, next)
      }
      return { success: true }
    })
  })

  // 流水线模板：新增/更新（工作空间共享配置文件，可迁移）
  ipcMain.handle(C().ipcChannels.SETTINGS_TEMPLATE_SAVE, async (_event, data) => {
    return withSettingsFileLock(async () => {
      const root = await requireWorkspaceRoot()
      const template = await saveTemplate(join(root, INKMIND_DIR), data)
      // 失败一律 throw（settings 域统一约定），响应不携带恒真 success（类型已收窄）
      return { template }
    })
  })

  // 流水线模板：删除（至少保留一个模板）
  ipcMain.handle(C().ipcChannels.SETTINGS_TEMPLATE_DELETE, async (_event, data) => {
    const input = requireRecord(data, '模板删除参数无效')
    const id = requireString(input, 'id', '模板删除参数无效')
    return withSettingsFileLock(async () => {
      const root = await requireWorkspaceRoot()
      return deleteTemplate(join(root, INKMIND_DIR), id)
    })
  })

  // 代理配置恢复默认：从出厂捆绑重新种子代理矩阵/提示词/流水线模板（覆盖工作空间副本）。
  // 入 settings 文件队列：同批文件的其他保存路径均入队，脱离队列的整档覆盖会销毁并发保存结果
  ipcMain.handle(C().ipcChannels.SETTINGS_AGENT_DEFAULTS_RESET, async () => {
    await withSettingsFileLock(async () => {
      const root = await requireWorkspaceRoot()
      await reseedAgentConfig(join(root, INKMIND_DIR))
    })
    return { success: true }
  })

  // 流水线模板恢复默认：以内置模板全量重建模板文件
  ipcMain.handle(C().ipcChannels.SETTINGS_TEMPLATE_DEFAULTS_RESET, async () => {
    return withSettingsFileLock(async () => {
      const root = await requireWorkspaceRoot()
      const templates = await resetTemplatesToDefaults(join(root, INKMIND_DIR))
      return { success: true, templates }
    })
  })

  // 流水线模板增量补齐：把出厂新增的模板追加进工作空间模板文件（已有条目一律不动）。
  // 与「恢复出厂模板」分工：后者是全量覆盖（会连用户自建模板一起没），本通道只做加法。
  ipcMain.handle(C().ipcChannels.SETTINGS_TEMPLATE_FACTORY_MERGE, async () => {
    return withSettingsFileLock(async () => {
      const root = await requireWorkspaceRoot()
      const added = await mergeFactoryTemplates(join(root, INKMIND_DIR))
      const templates = await listAllTemplates(join(root, INKMIND_DIR))
      return { success: true, templates, added: added.map(item => item.id) }
    })
  })

  // 工作空间级设置：代理指令 AGENTS.md（工作空间根）+ MCP 服务器配置（.inkmind/settings.yaml inkmind-mcp 段）。
  // 历史全局层（用户配置目录）已收编入工作空间，与其他 SETTINGS_* 通道同口径要求工作空间已初始化。
  ipcMain.handle(C().ipcChannels.SETTINGS_GLOBAL_GET, async () => {
    return withSettingsFileLock(async () => {
      const root = await requireWorkspaceRoot()
      // MCP 配置模块带 yaml 解析器（~190ms）：只在设置页真正读取时加载，不进入入口 chunk
      const mcpConfig = await import('../mcp/mcp-config.js')
      const [instructions, mcp] = await Promise.all([readGlobalInstructions(), mcpConfig.readMcpConfigText()])
      return {
        instructions: instructions ?? '',
        mcp,
        instructionsPath: join(root, C().paths.workspaceInstructionsFile),
        mcpPath: await mcpConfig.mcpConfigPath(),
      }
    })
  })

  // 全局设置保存：instructions/mcp 均可选；mcp 必须是合法 JSON 才落盘，保存后经 settings 事件热重载 MCP 服务器。
  // 全部校验先于任何落盘：否则 mcp 非法时 instructions 已写盘但 UI 报「保存失败」，部分保存与反馈不一致
  ipcMain.handle(C().ipcChannels.SETTINGS_GLOBAL_SAVE, async (_event, data) => {
    const input = requireRecord(data, '全局设置参数无效')
    const hasInstructions = typeof input.instructions === 'string'
    const hasMcp = typeof input.mcp === 'string'
    if (!hasInstructions && !hasMcp) throw invalidSettingsInput('无保存内容')
    const mcpRaw = hasMcp ? (input.mcp as string).trim() : ''
    if (mcpRaw) {
      // 条目级校验复用 mcp-config.parseMcpConfig（接受口径单一真源，消除本文件手写校验与解析器漂移）：
      // 合法 JSON 但形状错误的配置（缺 servers 对象、条目被解析器剔除）意味着服务器永不启动——
      // 保存入口直接拒绝，错误即时反馈替代延迟到 MCP 加载日志
      let parsed: unknown
      try {
        parsed = JSON.parse(mcpRaw)
      } catch (e) {
        throw invalidSettingsInput(`MCP 配置不是合法 JSON：${e instanceof Error ? e.message : '解析失败'}`)
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalidSettingsInput('MCP 配置必须是 JSON 对象')
      const servers = (parsed as Record<string, unknown>).servers
      if (servers === undefined) throw invalidSettingsInput('MCP 配置缺少 servers 字段')
      if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw invalidSettingsInput('MCP 配置 servers 必须是对象')
      // 被 parseMcpConfig 剔除的条目（非对象/缺非空 command）点名拒绝落盘；Object.hasOwn 判定
      // 规避原型链键（如 toString）经 in 运算符被误判为已接受
      const { parseMcpConfig } = await import('../mcp/mcp-config.js')
      const accepted = parseMcpConfig(mcpRaw)
      const dropped = Object.keys(servers as Record<string, unknown>).filter(name => !Object.hasOwn(accepted, name))
      if (dropped.length) throw invalidSettingsInput(`MCP 服务器 ${dropped.join('、')} 配置无效：stdio 型须含非空 command 字段，streamable-http 型须含 http(s) url 字段，disabled 须为布尔`)
    }
    // 校验全部通过后才开始落盘；工作空间根在锁内重新读取，避免迁移期间写回旧根。
    return withSettingsFileLock(async () => {
      const root = await requireWorkspaceRoot()
      await mkdir(join(root, INKMIND_DIR), { recursive: true })
      if (hasInstructions) {
        const instructionsRelPath = C().paths.workspaceInstructionsFile
        const instructionsAbsPath = join(root, instructionsRelPath)
        const content = (input.instructions as string).trim()
        // 与官方 agent-instructions 的装载预算同源：超限时插件会先丢更宽的全局文件，
        // 不能让用户「保存成功」却在下次会话静默丢失整份工作空间指令。
        const maxBytes = C().agentInstructions.maxBytes
        const contentBytes = Buffer.byteLength(content, 'utf8')
        if (contentBytes > maxBytes) {
          throw invalidSettingsInput(`代理指令 ${contentBytes} 字节，超过注入上限 ${maxBytes} 字节；请精简后再保存`)
        }
        // AGENTS.md 写入/删除纳入工作空间变更锁（与模型写车道同锁串行）：全局助手会话
        // （cwd=工作空间根）可并发写同一文件，绕开锁就失去「先比较再写」的覆盖保护。
        // CAS 基线 = 设置页装载时刻的磁盘原文（渲染层随保存回传）；装载时文件缺失/为空
        // （基线 ''）不做比较——用户显式保存的初始指令不应被「文件随后才出现」的并发写误伤。
        await withWorkspaceMutationLock(root, instructionsRelPath, async () => {
          // CAS 比较覆盖写入与清空两条路径：清空不得绕过基线删除保存期间被并发写入的指令。
          if (typeof input.expectedInstructions === 'string' && input.expectedInstructions.length > 0) {
            const current = await readFile(instructionsAbsPath, 'utf-8').catch((e: NodeJS.ErrnoException) => {
              if (e.code === 'ENOENT') return null
              throw e
            })
            if (current !== input.expectedInstructions) throw new Error(C().uiMessages.writeConflictDetected)
          }
          // 空内容删除文件：agent-instructions 插件把缺失/空文件归一为不注入，删除保持目录整洁
          if (content) await writeTextAtomically(instructionsAbsPath, `${content}\n`)
          else await rm(instructionsAbsPath, { force: true })
        })
      }
      if (hasMcp) {
        // 空文本 = 清空配置（servers 空对象落 settings.yaml）；保存成功即触发 settings/updated
        // → MCP supervisor diff 热重载（旧 mcp.json 文件写盘 + reloadFromDisk 链路已由官方直注替代）
        const { saveMcpConfigText } = await import('../mcp/mcp-config.js')
        await saveMcpConfigText(mcpRaw)
      }
      return { success: true }
    })
  })

  // 内置工具（降得快 humanize_text / 朱雀检测 detect_ai_text）：开关意图 + 密钥。
  // get 返回逐服务状态（开关/密钥是否已配置/对应工具名），面板据此渲染卡片；
  // save 支持三态载荷：只改开关、只改密钥、两者同改——密钥写入 auth.json（safeStorage），
  // 开关写 settings.yaml；开关段每次都重写以驱动内置工具重挂（只改密钥也要重挂）。
  ipcMain.handle(C().ipcChannels.SETTINGS_BUILTIN_TOOLS_GET, async () => {
    await requireWorkspaceRoot()
    return { tools: await builtinToolStatuses() }
  })

  ipcMain.handle(C().ipcChannels.SETTINGS_BUILTIN_TOOLS_SAVE, async (_event, data) => {
    const input = requireRecord(data, C().builtinTools.ui.saveFailed)
    const id = requireString(input, 'id', C().builtinTools.ui.saveFailed)
    const def = builtinToolDef(id)
    if (!def) throw invalidSettingsInput(C().builtinTools.ui.saveFailed)
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
      throw invalidSettingsInput(C().builtinTools.ui.saveFailed)
    }
    if (input.apiKey !== undefined && typeof input.apiKey !== 'string') {
      throw invalidSettingsInput(C().builtinTools.ui.saveFailed)
    }
    if (input.variables !== undefined && (typeof input.variables !== 'object' || input.variables === null || Array.isArray(input.variables))) {
      throw invalidSettingsInput(C().builtinTools.ui.saveFailed)
    }
    if (def.alwaysEnabled === true && input.enabled === false) {
      throw invalidSettingsInput(`${def.displayName}是常驻工具，不能关闭`)
    }
    // 凭据/变量/开关三段写入与迁移、恢复出厂共用设置写锁：避免写完 auth.json 后工作空间
    // 被迁走，剩余 settings.yaml 写入在旧根重建孤儿配置，或半套配置跨两个根。
    return await withSettingsFileLock(async () => {
      const agentDir = await requireInkmindDir()
      // 先校验变量再写任何文件：否则非法变量会在密钥已落盘后才报错，UI 显示「保存失败」而凭据已变
      if (input.variables !== undefined) {
        validateBuiltinToolVariables(id, input.variables as Record<string, unknown>)
      }
      if (typeof input.apiKey === 'string') {
        await saveBuiltinToolKey(agentDir, id, input.apiKey)
      }
      if (input.variables !== undefined) {
        await saveBuiltinToolVariables(id, input.variables as Record<string, unknown>)
      }
      const intents = await getBuiltinToolIntents()
      const enabled = def.alwaysEnabled === true
        ? true
        : typeof input.enabled === 'boolean' ? input.enabled : (intents[id] ?? C().builtinTools.defaultEnabled)
      // 开关段恒重写：密钥变更也要经 settings 广播驱动 supervisor 重挂（否则新密钥要等下次引导）
      await saveBuiltinToolIntent(id, enabled)
      return { success: true, tools: await builtinToolStatuses() }
    })
  })

  // 审批模式：manual 逐次确认；auto 工作空间内放行；full 完全访问。
  // 落盘 settings.yaml 的 inkmind-approval 段；主进程审批闸的缓存由 settings 变更监听失效。
  ipcMain.handle(C().ipcChannels.SETTINGS_APPROVAL_GET, async () => {
    await requireWorkspaceRoot()
    return { mode: await getApprovalMode() }
  })

  ipcMain.handle(C().ipcChannels.SETTINGS_APPROVAL_SET, async (_event, data) => {
    const input = requireRecord(data, C().approval.ui.saveFailed)
    const mode = input.mode
    if (!isApprovalMode(mode, C().approval.modes)) throw invalidSettingsInput(C().approval.ui.saveFailed)
    await withSettingsFileLock(async () => {
      await requireWorkspaceRoot()
      await saveApprovalMode(mode)
    })
    // 沙箱轴：把档位写给该小说的全部在册会话（官方 sandbox/mode 是逐会话事件）。
    // 先广播到会话再回报成功——否则用户切到「仅可查看」后，正在跑的会话仍能写盘。
    const sandboxMode = sandboxModeForApproval(mode, C().approval.sandboxMode, C().dsh.sandbox.defaultMode)
    const manager = getSessionManager()
    if (manager) {
      for (const novelId of manager.activeNovelIds()) {
        manager.applySandboxModeToNovel(novelId, sandboxMode)
      }
    }
    // 跨书委派 / 对外 MCP / 流水线单元会话不归 SessionManager 的 live/retained 表，统一由
    // 运行时登记表广播；否则切到「仅可查看」后这些在跑会话仍按旧档位写盘。
    applySandboxModeToAllTrackedSessions(sandboxMode)
    windowManager.broadcastRendererConfigChanged({ kind: 'approvalMode' })
    return { success: true, mode }
  })

  // 托盘（最小化到托盘）：意图读改写 settings.yaml 托盘段；托盘图标与关窗拦截的启停由
  // tray-manager 的 settings 订阅收敛（updateSection 写盘即广播，此处不重复同步）
  ipcMain.handle(C().ipcChannels.SETTINGS_TRAY_GET, async () => {
    await requireWorkspaceRoot()
    return getTraySettings()
  })

  ipcMain.handle(C().ipcChannels.SETTINGS_TRAY_SET, async (_event, data) => {
    const input = requireRecord(data, C().tray.ui.saveFailed)
    const enabled = input.enabled
    if (typeof enabled !== 'boolean') throw invalidSettingsInput(C().tray.ui.saveFailed)
    await withSettingsFileLock(async () => {
      await requireWorkspaceRoot()
      await saveTraySettings({ enabled })
    })
    return { success: true, enabled }
  })

  // 上下文压缩摘要模型（官方 dsh-compaction-basic 的 summarizationProvider/Model 对）：
  // get 恒返回生效目标（空对 = 跟随会话路由，官方默认）；save 校验成对语义（两项要么同空、
  // 要么同非空），落盘后若运行时已驻留则经官方 fiber.update 热重载压缩引擎，下一次对话即生效。
  ipcMain.handle(C().ipcChannels.SETTINGS_COMPACTION_GET, async () => {
    await requireWorkspaceRoot()
    return getCompactionSummarizer()
  })

  ipcMain.handle(C().ipcChannels.SETTINGS_COMPACTION_SAVE, async (_event, data) => {
    const UI = C().compaction.ui
    const input = requireRecord(data, UI.saveFailed)
    // 字段类型先于配对校验：数字/对象等非法载荷不得因「都归一成空串」被当成恢复跟随路由静默落盘
    if (input.provider !== undefined && typeof input.provider !== 'string') throw invalidSettingsInput(UI.saveFailed)
    if (input.model !== undefined && typeof input.model !== 'string') throw invalidSettingsInput(UI.saveFailed)
    const provider = (input.provider ?? '').trim()
    const model = (input.model ?? '').trim()
    if ((provider === '') !== (model === '')) throw invalidSettingsInput(UI.needModel)
    await withSettingsFileLock(async () => {
      await requireWorkspaceRoot()
      await saveCompactionSummarizer(provider, model)
    })
    // 重载失败不回滚设置（下次引导仍会读到）：reloaded=false 由渲染层提示「重启后生效」
    let reloaded = true
    try {
      const agentDir = await requireInkmindDir()
      const { peekDshRuntime } = await loadDshRuntime()
      const runtime = peekDshRuntime(agentDir)
      if (runtime) await runtime.reloadCompaction()
    } catch (error) {
      reloaded = false
      writeLog('error', 'main', `[settings] 上下文压缩配置热重载失败（设置已保存，重启后生效）：${describeError(error)}`)
    }
    return { provider, model, reloaded }
  })

  ipcMain.handle(C().ipcChannels.SETTINGS_EXPORT, async event => {
    const parent = BrowserWindow.fromWebContents(event.sender)
    // 默认文件名带日期（前缀真源 settingsDefaultNamePrefix）：多次导出不互相覆盖
    const datePart = new Date().toISOString().slice(0, 10)
    const save = parent && !parent.isDestroyed()
      ? await dialog.showSaveDialog(parent, saveDialogOptions(datePart))
      : await dialog.showSaveDialog(saveDialogOptions(datePart))
    if (save.canceled || !save.filePath) return { canceled: true }
    return withSettingsFileLock(async () => {
      const root = await requireWorkspaceRoot()
      const config = await readAppConfigStrict()
      const result = await exportSettingsArchive(root, save.filePath, config.uiPreferences, resolveAppVersion())
      return { canceled: false, success: true, path: save.filePath, fileCount: result.fileCount }
    })
  })

  // 设置导入：归档先经 manifest/路径/大小/重复条目校验，再按安全白名单写入。
  // settings.yaml、skills、权限矩阵、模型端点、AGENTS/提示词等条目只计入跳过结果，
  // 绝不写入运行环境，也不会触发 MCP 或联网搜索热重载。
  ipcMain.handle(C().ipcChannels.SETTINGS_IMPORT, async event => {
    const parent = BrowserWindow.fromWebContents(event.sender)
    const openOptions: Electron.OpenDialogOptions = {
      title: '导入设置',
      properties: ['openFile'],
      filters: [{ name: C().transfer.settingsFilterName, extensions: [C().transfer.archiveExtension.replace(/^\./, '')] }]
    }
    const pick = parent && !parent.isDestroyed()
      ? await dialog.showOpenDialog(parent, openOptions)
      : await dialog.showOpenDialog(openOptions)
    if (pick.canceled || pick.filePaths.length === 0) return { canceled: true }
    // 整档回写并入设置文件写队列，且工作空间根在锁内重新读取。
    const result = await withSettingsFileLock(async () => {
      const root = await requireWorkspaceRoot()
      const imported = await importSettingsArchive(pick.filePaths[0], root)
      // 绑定表是导入包里唯一与「本机模型」强耦合的数据：清洗到本机合法集，
      // 否则跨设备导入后 BINDING_SAVE 会被悬空引用整笔拒绝（用户无法再改任何绑定）。
      // 只在包内确实带了绑定表时才做（避免纯偏好包也去读模型/通道目录）。
      const importedBindings = (imported.writtenRelPaths ?? [])
        .some(relPath => relPath.replace(/\\/g, '/').toLowerCase() === C().paths.modelBindingsFile.toLowerCase())
      if (importedBindings) {
        await sanitizeImportedModelBindings(root).catch(error => {
          writeLog('warn', 'settings', `设置导入后绑定清洗失败（保留导入原文）: ${describeError(error)}`)
        })
      }
      return imported
    })
    // 主题偏好是 manifest 中唯一允许跨设备迁移的运行时偏好；非法值不应用。
    const variant = result.uiPreferences?.themeVariant
    const palette = result.uiPreferences?.themePalette
    if (variant === 'dark' || variant === 'light') {
      const validPalette = typeof palette === 'string' && C().theme.palettes.includes(palette) ? palette : undefined
      await applyThemeVariant(variant)
      if (validPalette) await applyThemePalette(validPalette)
      // 广播载荷取本次实际生效的两轴（包内未带/非法配色时回读主进程当前配色）
      windowManager.broadcastThemeChange({ variant, palette: validPalette ?? getCurrentThemePalette() }, event.sender)
    }
    // 仅刷新白名单覆盖的 UI/模型绑定缓存。
    for (const kind of ['selectionActions', 'agentSuggestions', 'modelBindings', 'fontSizes'] as const) {
      windowManager.broadcastRendererConfigChanged({ kind })
    }
    const fileCount = Number.isInteger(result.fileCount) ? result.fileCount : 0
    const skippedCount = Number.isInteger(result.skippedCount) ? result.skippedCount : 0
    const skippedUnsafeCount = Number.isInteger(result.skippedUnsafeCount) ? result.skippedUnsafeCount : 0
    const skippedExcludedCount = Number.isInteger(result.skippedExcludedCount) ? result.skippedExcludedCount : 0
    const summary = fileCount === 0
      ? replacePlaceholder(C().settings.ui.importNoSafeData, '{count}', String(skippedCount))
      : replacePlaceholder(C().settings.ui.importSkippedSummary, '{count}', String(skippedCount))
    writeLog('info', 'settings', `设置导入完成 写入=${fileCount} 跳过=${skippedCount} 不安全=${skippedUnsafeCount} 排除=${skippedExcludedCount}`)
    return {
      canceled: false,
      success: true,
      fileCount,
      skippedCount,
      skippedUnsafeCount,
      skippedExcludedCount,
      message: summary,
    }
  })

  // EP-07-author-get/save：全局默认作者名（config.json defaultAuthorName）。
  // 有效作者名解析单一来源在 image-service.getEffectiveNovelMeta（单本 author 优先，此处只管全局层）
  ipcMain.handle(C().ipcChannels.SETTINGS_AUTHOR_GET, async () => {
    const config = await readAppConfigStrict()
    return { authorName: config.defaultAuthorName?.trim() ?? '' }
  })

  ipcMain.handle(C().ipcChannels.SETTINGS_AUTHOR_SAVE, async (_event, data) => {
    const input = requireRecord(data, '作者名参数无效')
    const raw = input.authorName
    // 空串合法（trim 后落盘 = 清除全局默认）；超长与内嵌 \0 不得进 config.json
    if (typeof raw !== 'string' || raw.length > C().validation.authorNameMaxLength || raw.includes('\0')) throw invalidSettingsInput('作者名无效')
    // config.json 读改写段经共享写锁（settings-write-queue.ts）：与 THEME_SET（theme.ts）/
    // WORKSPACE_MIGRATE 同一条队列，并发写入同文件不互相覆盖
    return withConfigWriteLock(async () => {
      const config = await readAppConfigStrict()
      await writeAppConfig({ ...config, defaultAuthorName: raw.trim() })
      return { success: true }
    })
  })
}

// 应用版本解析已收编 src/main/app-version.ts（resolveAppVersion，settings 导出与 workspace
// 小说导出共用单一实现），本文件经顶部 import 消费

/** 对外 MCP 服务随工作空间迁移重新收敛（幂等；失败只留痕不回滚已成功的迁移） */
async function applyMcpServerEnabledAfterWorkspaceChange(): Promise<void> {
  try {
    // 整段包 try：userData 取址与模块载入的同步抛错同样不得外泄（迁移已成功，不能被外部接入服务拖回失败）
    const { syncMcpServerEnabledWithWorkspace } = await import('../mcp-server/index.js')
    await syncMcpServerEnabledWithWorkspace(app.getPath('userData'))
  } catch (err) {
    writeLog('warn', 'settings', `对外 MCP 服务启停收敛失败（按未运行处理）: ${describeError(err)}`)
  }
}

/** 设置导出保存对话框参数（有/无父窗口两分支共用） */
function saveDialogOptions(datePart: string): Electron.SaveDialogOptions {
  return {
    title: '导出设置',
    defaultPath: `${C().transfer.settingsDefaultNamePrefix}-${datePart}${C().transfer.archiveExtension}`,
    filters: [{ name: C().transfer.settingsFilterName, extensions: [C().transfer.archiveExtension.replace(/^\./, '')] }]
  }
}
