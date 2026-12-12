// 官方 pi-ai 内置目录（供应商 × 模型）的主进程唯一读取面：
// InkMind 不持有任何供应商/模型 id 清单，全量目录来自与 dsh-llm-pi-ai 同版本的
// @earendil-works/pi-ai（package.json 精确钉版，版本漂移由单测对账）。
//
// 目录供应商（catalog 路由）的 profile 只携带 apiKeyEnv 引用，端点/协议/模型目录/鉴权
// 由 dsh 桥的 reuseCatalogProvider 原样复用目录 provider——本模块只负责：
//   1) 设置页供应商选择器所需元数据（名称、模型数、认证方式、额外环境字段）；
//   2) MODEL_LIST/BINDING_SAVE 的合法模型集合与只读模型清单；
//   3) dsh-runtime 挂载/路由门对 catalog 条目的合法性校验。
//
// 额外字段与提示（哪些 Key 可留空、哪些要自定义端点、哪些要环境变量）无法从 pi-ai
// 的 auth 结构推导，真源 = constants.json settings.catalogProviders（文件可覆盖，禁硬编码）。
// 覆盖层逐次读取（不随静态缓存冻结）：工作空间常量热重载后元数据即时生效。
import { builtinProviders, getBuiltinModels, type BuiltinProvider } from '@earendil-works/pi-ai/providers/all'
import type { Model, Api } from '@earendil-works/pi-ai'
import { C } from '../../shared/app-config.js'

/** 目录供应商的附加环境字段（如 Cloudflare 账户 ID）：名称即环境变量名，值经凭据缝按名解析 */
interface CatalogEnvField {
  name: string
  label: string
  placeholder?: string
}

/** 目录模型 → 设置页只读清单的最小元数据（能力徽标与绑定门控的数据源） */
interface CatalogModelInfo {
  id: string
  name: string
  api: string
  reasoning: boolean
  contextWindow: number
  maxTokens: number
  /** pi-ai 档位语义（thinkingLevelMap）→ InkMind 档位表：键=可用档位，值=wire 拼写（仅 off 允许 null）。
   *  只读模型的思考切换门控（off 是否存在）与徽标展示由此驱动 */
  reasoningEfforts?: Record<string, string | null>
}

/** 一个官方目录供应商的完整元数据（静态部分 + constants 覆盖层合并结果） */
export interface CatalogProviderInfo {
  id: string
  name: string
  baseUrl?: string
  models: readonly CatalogModelInfo[]
  /** 目录声明了 apiKey 认证方法（可在设置页填入 API Key） */
  keySupported: boolean
  /** 目录声明了 OAuth 登录流 */
  oauthSupported: boolean
  /** Key 可留空（云凭据链/ADC 等 ambient 认证；constants 覆盖层声明） */
  keyOptional: boolean
  /** 必须自定义端点（如 Azure 的资源地址；constants 覆盖层声明） */
  requiresBaseUrl: boolean
  /** 需要随请求解析的附加环境字段（constants 覆盖层声明） */
  envFields: readonly CatalogEnvField[]
  /** Key 获取入口（constants 覆盖层声明，可缺省） */
  helpUrl?: string
}

/** pi-ai 静态部分：进程内构建一次（覆盖层字段不在此缓存） */
interface CatalogStatic {
  id: string
  name: string
  baseUrl?: string
  models: readonly CatalogModelInfo[]
  keySupported: boolean
  oauthSupported: boolean
}

let catalogCache: Map<string, CatalogStatic> | null = null

/** constants.json settings.catalogProviders 覆盖层（惰性读取：main 禁止模块顶层 C()） */
function catalogOverlay(): {
  keyOptional?: unknown
  requiresBaseUrl?: unknown
  envFields?: unknown
  helpUrls?: unknown
} {
  return C().settings.catalogProviders
}

function stringSet(value: unknown): Set<string> {
  if (!Array.isArray(value)) return new Set()
  return new Set(value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0))
}

/** 覆盖层的环境字段表：{ providerId: [{ name, label, placeholder? }] }，逐条消毒（坏条目丢弃） */
function envFieldsOf(providerId: string): CatalogEnvField[] {
  const table = catalogOverlay().envFields
  if (!table || typeof table !== 'object' || Array.isArray(table)) return []
  const raw = (table as Record<string, unknown>)[providerId]
  if (!Array.isArray(raw)) return []
  const fields: CatalogEnvField[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const record = entry as Record<string, unknown>
    if (typeof record.name !== 'string' || !record.name) continue
    fields.push({
      name: record.name,
      label: typeof record.label === 'string' && record.label ? record.label : record.name,
      ...(typeof record.placeholder === 'string' ? { placeholder: record.placeholder } : {}),
    })
  }
  return fields
}

function helpUrlOf(providerId: string): string | undefined {
  const table = catalogOverlay().helpUrls
  if (!table || typeof table !== 'object' || Array.isArray(table)) return undefined
  const url = (table as Record<string, unknown>)[providerId]
  return typeof url === 'string' && url ? url : undefined
}

/** pi-ai 档位梯子（与 pi-ai getSupportedThinkingLevels 的 EXTENDED_THINKING_LEVELS 同序） */
const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

/**
 * pi-ai thinkingLevelMap → InkMind 档位表（与 pi-ai getSupportedThinkingLevels 同语义）：
 * - null 档位 = 不支持（剔除）；xhigh/max 需显式声明才存在；其余档位缺省即支持；
 * - 值 = wire 拼写，缺省时沿档位名；off 无拼写时置 null（支持且不发参数）。
 * 无推理能力的模型不产出档位表（调用方按未声明处理）。
 */
function toReasoningEfforts(model: Model<Api>): Record<string, string | null> | undefined {
  if (model.reasoning !== true) return undefined
  const map = model.thinkingLevelMap as Partial<Record<(typeof THINKING_LEVELS)[number], string | null>> | undefined
  const efforts: Record<string, string | null> = {}
  for (const level of THINKING_LEVELS) {
    const mapped = map?.[level]
    if (mapped === null) continue
    if ((level === 'xhigh' || level === 'max') && mapped === undefined) continue
    if (level === 'off') {
      efforts.off = typeof mapped === 'string' ? mapped : null
    } else {
      efforts[level] = typeof mapped === 'string' ? mapped : level
    }
  }
  return efforts
}

/** 单个目录模型 → 只读清单元数据（字段缺失回退 0：pi-ai 目录模型恒有正整数容量） */
function toModelInfo(model: Model<Api>): CatalogModelInfo {
  const reasoningEfforts = toReasoningEfforts(model)
  return {
    id: model.id,
    name: typeof model.name === 'string' && model.name ? model.name : model.id,
    api: String(model.api),
    reasoning: model.reasoning === true,
    contextWindow: Number.isInteger(model.contextWindow) && model.contextWindow > 0 ? model.contextWindow : 0,
    maxTokens: Number.isInteger(model.maxTokens) && model.maxTokens > 0 ? model.maxTokens : 0,
    ...(reasoningEfforts === undefined ? {} : { reasoningEfforts }),
  }
}

function buildStatic(): Map<string, CatalogStatic> {
  const map = new Map<string, CatalogStatic>()
  for (const provider of builtinProviders()) {
    map.set(provider.id, {
      id: provider.id,
      name: typeof provider.name === 'string' && provider.name ? provider.name : provider.id,
      ...(typeof provider.baseUrl === 'string' && provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
      models: getBuiltinModels(provider.id as BuiltinProvider).map(toModelInfo),
      keySupported: provider.auth.apiKey !== undefined,
      oauthSupported: provider.auth.oauth !== undefined,
    })
  }
  return map
}

function staticCatalog(): Map<string, CatalogStatic> {
  catalogCache ??= buildStatic()
  return catalogCache
}

/** 静态条目 + constants 覆盖层合并（列表、单条查询与后续新增入口的唯一实现：
 *  新增覆盖字段只改这一处，杜绝两个入口结果漂移） */
function mergeOverlay(base: CatalogStatic): CatalogProviderInfo {
  const keyOptional = stringSet(catalogOverlay().keyOptional)
  const requiresBaseUrl = stringSet(catalogOverlay().requiresBaseUrl)
  const helpUrl = helpUrlOf(base.id)
  return {
    ...base,
    keyOptional: keyOptional.has(base.id),
    requiresBaseUrl: requiresBaseUrl.has(base.id),
    envFields: envFieldsOf(base.id),
    ...(helpUrl === undefined ? {} : { helpUrl }),
  }
}

/** 目录全量（合并 constants 覆盖层；顺序 = pi-ai builtin 注册顺序，稳定） */
export function listCatalogProviders(): readonly CatalogProviderInfo[] {
  return [...staticCatalog().values()].map(base => mergeOverlay(base))
}

/** 单供应商查询（未知名返回 undefined） */
export function getCatalogProvider(providerId: string): CatalogProviderInfo | undefined {
  const base = staticCatalog().get(providerId)
  return base ? mergeOverlay(base) : undefined
}

/**
 * 可选性（设置页选择器与保存入口共用同一判据，保证「可选即可用」）：
 * 目录声明了 apiKey 认证（OAuth-only 供应商尚无登录通道，一概不展示也不允许保存）
 * 且目录自带至少一个模型（零模型条目选中后无从下笔）。
 * 当前版本据此排除 `openai-codex`；pi-ai 升级新增 OAuth-only 条目时自动同步排除。
 */
export function catalogProviderSelectable(provider: CatalogProviderInfo): boolean {
  return provider.keySupported && provider.models.length > 0
}

/** 目录模型的合法 id 集合（BINDING_SAVE 合法性并集用） */
export function catalogModelIds(providerId: string): ReadonlySet<string> {
  const provider = staticCatalog().get(providerId)
  return new Set((provider?.models ?? []).map(model => model.id))
}

/** 目录模型是否存在（会话门与绑定校验共用） */
export function catalogHasModel(providerId: string, modelId: string): boolean {
  const provider = staticCatalog().get(providerId)
  if (!provider) return false
  return provider.models.some(model => model.id === modelId)
}
