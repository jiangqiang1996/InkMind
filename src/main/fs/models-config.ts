// models.json / model-bindings.json 的解析单一来源：
// settings IPC（写侧）与 dsh-runtime（消费侧）此前各持一份近似结构 + 宽容解析，
// 字段并集归一于此，文件名字面量统一经 C().paths.modelsFile/modelBindingsFile（defaults/constants.json 真源）。
import { existsSync } from 'node:fs'
import { readJson } from './json-ops.js'

/** models.json 的模型条目（pi-ai 官方结构；设置页添加模型/自动发现可携带，字段宽容可选。
 *  字段并集 = settings MODEL_SAVE 落盘白名单 ∪ dsh-runtime toProfile 消费口径） */
export interface ProviderModelEntry {
  id: string
  name?: string
  /** 渲染端展示名（MODEL_SAVE 白名单保留；dsh-runtime 不消费） */
  label?: string
  /** 模型级线协议覆盖（同供应商多协议，如 OpenCode Go 按官方端点表逐模型选线）：
   * 缺省/非法值继承供应商级 api；协议粒度 = pi-ai 路由键粒度，挂载侧按解析结果拆分 profile */
  api?: string
  /** 手写思考档位表（pi-ai 官方结构）：**能力声明**——该模型支持哪些档、每档 wire 拼写；
   *  dsh-runtime toProfile 消毒后透传。思考档位**选择**是另一个字段（thinkingLevel），两者不可混用 */
  reasoningEfforts?: unknown
  /** 模型级 pi-ai compat（thinkingFormat 等 wire 开关），覆盖路由级 compat */
  compat?: unknown
  contextWindow?: number
  maxTokens?: number
}

/** 模型生效协议解析纯函数已移至 shared/model-endpoint.ts resolveModelApi（单测桩 models-config 做 IO 隔离，
 * 纯逻辑放此处会随桩丢失；settings MODEL_LIST 与 dsh-runtime 挂载/路由映射经 shared 同源消费） */

/** models.json 供应商条目（渲染端与磁盘读取；字段宽容可选） */
export interface ProviderEntry {
  id: string
  name?: string
  baseUrl?: string
  /** pi-ai 线协议：openai-completions / anthropic-messages / ... */
  api?: string
  models?: ProviderModelEntry[]
  modelOverrides?: Record<string, { maxTokens?: number; contextWindow?: number }>
  headers?: Record<string, string>
  compat?: unknown
  /** 官方目录供应商（id = pi-ai 内置目录键）：端点/协议/模型目录/鉴权由目录实时提供，
   *  条目只承载显示名、凭据引用与附加环境值；baseUrl 可选（留空继承目录官方端点，
   *  requiresBaseUrl 如 Azure 时必填） */
  catalog?: boolean
  /** 目录供应商的附加环境值（如 CLOUDFLARE_ACCOUNT_ID）：经凭据缝按环境名解析，非密钥 */
  env?: Record<string, string>
  /** 停用开关（缺省启用）：false = 配置原样保留但不挂载、模型不出现在任何模型选择处；
   *  停用供应商的既有绑定不清理（重启用后原绑定直接可用），会话装配按专属中文错误拒绝 */
  enabled?: boolean
}

/** 图像生成供应商线协议（真源 imageGeneration.apiTypes；类型侧静态契约） */
export type ImageApiType = 'openai-images' | 'google-generative-ai'

/** DeepSeek 原生线协议标识（真源 app.apiTypes 清单项；代码内比较键，与 discovery 分流
 *  'anthropic-messages' 字面量同性质）：走官方 @deepseek-ai/dsh-llm-deepseek 适配器，
 *  不经 dsh-llm-pi-ai 的多协议 profile 层 */
export const DEEPSEEK_NATIVE_API = 'deepseek-native'
/** dsh-llm-deepseek 官方适配器硬编码的唯一路由 id（其 PROVIDER 常量，随包版本固定）：
 *  本协议供应商的 models.json 条目 id 必须等于它，模型绑定（provider:model）才能命中适配器路由 */
export const DEEPSEEK_NATIVE_ROUTE_ID = 'deepseek-official'

/** models.json 的图像模型条目 */
interface ImageProviderModelEntry {
  id: string
  label?: string
}

/** models.json 图像生成供应商条目（与文本 ProviderEntry 分段平行：协议/参数集/模型发现完全不同，
 *  混入 providers 会污染 dsh-runtime toProfile 与 /models 发现链路） */
export interface ImageProviderEntry {
  id: string
  name?: string
  /** openai-images 必填；google-generative-ai 可空（用官方端点） */
  baseUrl?: string
  api: ImageApiType
  models?: ImageProviderModelEntry[]
  headers?: Record<string, string>
}

/** models.json 顶层结构 */
export interface ModelsFile {
  providers: ProviderEntry[]
  /** 图像生成供应商（缺省/损坏归一为空数组；未配置时 generate_image 工具对文本对话不可见） */
  imageProviders?: ImageProviderEntry[]
  /** 默认图像模型引用（'providerId:modelId'；null=未设置） */
  defaultImageModelId?: string | null
}

/** model-bindings.json 的单个代理绑定条目（agentName 不落盘：展示名由 BINDING_GET 从 agentLabels() 单一真源重建） */
interface ModelBindingEntry {
  agentId: string
  modelId: string | null
  /** 该代理**自选模型**的思考变体偏好（pi-ai 档位 id / 'off'；缺省 = 跟随目录默认档）：
   *  仅在 modelId 非空时有意义——未自选模型的代理使用默认模型，其变体取
   *  ModelBindingsFile.defaultThinkingLevel（BINDING_SAVE 落盘时清掉悬空的代理级偏好） */
  thinkingLevel?: string
  /** 该代理的采样温度（0~2；缺省 = 不向该代理的任何请求注入 temperature）：
   *  与思考变体是并列的第二维度——**不随模型绑定变化**，换模型/清空 modelId 都不清除它。
   *  取值合法性真源 @shared/model-temperature normalizeAgentTemperature */
  temperature?: number
}

/** 代理模型绑定文件形态（model-bindings.json）：磁盘形态，bindings 可缺失（手工删键/旧版文件） */
interface ModelBindingsFile {
  defaultModelId?: string | null
  /** 默认模型的思考变体偏好（pi-ai 档位 id / 'off'；缺省 = 跟随目录默认档）：
   *  未单独绑定模型的代理使用默认模型，其变体取此处 */
  defaultThinkingLevel?: string
  bindings?: ModelBindingEntry[]
}

/** readBindingsFile 归一后的返回形态：bindings 恒为数组（缺失/非数组/含 null 元素均已自愈），
 *  消费方可直接 .map 而无需 ?? [] 兜底——类型层表达运行时不变量 */
interface NormalizedModelBindingsFile extends Omit<ModelBindingsFile, 'bindings'> {
  bindings: ModelBindingEntry[]
}

/** 读-改-写路径专用严格模式：结构损坏必须拒绝覆盖（宽容解析会把损坏字段归一为空并与新内容一起写回，
 *  原文件里的用户数据被静默销毁）。只读路径保持宽容自愈（界面/运行时消费方不得因坏文件抛英文 TypeError） */
export interface ReadModelsOptions {
  strict?: boolean
}

const MISSING_JSON = Symbol('missing-json')

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function shapeError(fileName: string, detail: string): Error {
  return new Error(`${fileName} 结构损坏，已拒绝覆盖：${detail}`)
}

function assertStringRecordShape(value: unknown, fileName: string, path: string): void {
  if (!isPlainRecord(value) || Object.values(value).some(entry => typeof entry !== 'string')) {
    throw shapeError(fileName, `${path} 必须是值全为字符串的对象`)
  }
}

function assertProviderListShape(value: unknown, fileName: string, section: string): void {
  if (!Array.isArray(value)) throw shapeError(fileName, `${section} 必须是数组`)
  for (const [index, provider] of value.entries()) {
    if (!isPlainRecord(provider)) throw shapeError(fileName, `${section}[${index}] 必须是对象`)
    if (provider.models !== undefined) {
      if (!Array.isArray(provider.models)) throw shapeError(fileName, `${section}[${index}].models 必须是数组`)
      for (const [modelIndex, model] of provider.models.entries()) {
        if (!isPlainRecord(model)) throw shapeError(fileName, `${section}[${index}].models[${modelIndex}] 必须是对象`)
      }
    }
    if (provider.headers !== undefined) assertStringRecordShape(provider.headers, fileName, `${section}[${index}].headers`)
  }
}

function assertModelsFileShape(parsed: unknown): asserts parsed is ModelsFile {
  if (!isPlainRecord(parsed)) throw shapeError('models.json', '顶层必须是对象')
  if (parsed.providers !== undefined) assertProviderListShape(parsed.providers, 'models.json', 'providers')
  if (parsed.imageProviders !== undefined) assertProviderListShape(parsed.imageProviders, 'models.json', 'imageProviders')
  if (parsed.defaultImageModelId !== undefined && parsed.defaultImageModelId !== null && typeof parsed.defaultImageModelId !== 'string') {
    throw shapeError('models.json', 'defaultImageModelId 必须是字符串或 null')
  }
}

/** 结构形状判定（写侧严格校验与启动修复共用同一真源）：true = 可作为 models.json 使用 */
export function isModelsFileShape(parsed: unknown): parsed is ModelsFile {
  try {
    assertModelsFileShape(parsed)
    return true
  } catch {
    return false
  }
}

function assertBindingsFileShape(parsed: unknown): asserts parsed is ModelBindingsFile {
  if (!isPlainRecord(parsed)) throw shapeError('model-bindings.json', '顶层必须是对象')
  if (parsed.defaultModelId !== undefined && parsed.defaultModelId !== null && typeof parsed.defaultModelId !== 'string') {
    throw shapeError('model-bindings.json', 'defaultModelId 必须是字符串或 null')
  }
  if (parsed.bindings !== undefined) {
    if (!Array.isArray(parsed.bindings)) throw shapeError('model-bindings.json', 'bindings 必须是数组')
    for (const [index, binding] of parsed.bindings.entries()) {
      if (!isPlainRecord(binding)) throw shapeError('model-bindings.json', `bindings[${index}] 必须是对象`)
    }
  }
}

/** 严格模式读取：readJson 对缺失与损坏都返回默认值，借哨兵 + existsSync 区分「文件不存在」与「文件存在但损坏」 */
async function readStrictJson(filePath: string, fileName: string, assertShape: (parsed: unknown) => void): Promise<unknown> {
  const parsed = await readJson<unknown>(filePath, MISSING_JSON)
  if (parsed === MISSING_JSON) {
    if (existsSync(filePath)) throw new Error(`${fileName} 损坏或无法读取，已拒绝覆盖`)
    return null
  }
  assertShape(parsed)
  return parsed
}

/** 读取 models.json 并自愈：文件缺失/损坏/顶层非对象或 providers 非数组时回退空数组；providers/models 元素级
 * 过滤、嵌套 models 非数组归一为缺省（与 readBindingsFile 声明的同口径）——该文件可被手工改坏，
 * 损坏元素/非数组值不得让各消费方的 .map/字段访问抛英文 TypeError。
 * strict=true（读-改-写路径）：结构损坏直接抛错，绝不以归一后的空数据回写覆盖原文件 */
export async function readModelsFile(modelsPath: string, options: ReadModelsOptions = {}): Promise<ModelsFile> {
  // 合法 JSON 标量/null 会让 readJson 原样返回（JSON.parse('123') 不抛错）：?? 只拦 null/undefined，
  // 标量上赋 .providers 在严格模式抛英文 TypeError——对象形态守卫统一兜底默认形状
  const parsed = options.strict === true
    ? await readStrictJson(modelsPath, 'models.json', assertModelsFileShape)
    : await readJson<unknown>(modelsPath, null)
  const models: ModelsFile = isPlainRecord(parsed)
    ? parsed as unknown as ModelsFile
    : { providers: [] }
  models.providers = Array.isArray(models.providers) ? models.providers.filter(provider => !!provider && typeof provider === 'object') : []
  // imageProviders 同口径元素级自愈（该文件可被手工改坏；缺省归一为空数组，消费方免 ?? 兜底）
  models.imageProviders = Array.isArray(models.imageProviders) ? models.imageProviders.filter(provider => !!provider && typeof provider === 'object') : []
  for (const provider of models.imageProviders) {
    provider.models = sanitizeProviderModels<ImageProviderModelEntry>(provider.models)
    provider.headers = sanitizeStringRecord(provider.headers)
  }
  if (typeof models.defaultImageModelId !== 'string' && models.defaultImageModelId !== null) models.defaultImageModelId = null
  for (const provider of models.providers) {
    provider.models = sanitizeProviderModels<ProviderModelEntry>(provider.models)
    provider.headers = sanitizeStringRecord(provider.headers)
  }
  return models
}

/** 嵌套 provider.models 归一（providers 与 imageProviders 两处共用单一实现）：
 *  非数组值（字符串/数字/对象）一律归一为 undefined——否则消费方 .map/for...of 抛英文 TypeError；
 *  数组则过滤非对象元素。口径与 readBindingsFile.bindings 的非数组归一一致 */
function sanitizeProviderModels<T extends object>(models: unknown): T[] | undefined {
  if (!Array.isArray(models)) return undefined
  return models.filter((model): model is T => !!model && typeof model === 'object')
}

/** 手工编辑的请求头按字符串对象归一；非法容器与坏值不进入 HTTP/SDK 消费方。 */
function sanitizeStringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const entries = Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

/** 读取 model-bindings.json 并自愈：文件缺失/JSON 损坏/顶层非对象回退默认结构；bindings 非数组回空数组、
 * 过滤 null 元素（与 readModelsFile 同口径——该文件可被手工改坏，损坏形态不得让后续
 * .map/字段访问抛英文 TypeError） */
export async function readBindingsFile(bindingPath: string, options: ReadModelsOptions = {}): Promise<NormalizedModelBindingsFile> {
  // 合法 JSON 标量/null 守卫与 readModelsFile 同口径：对象形态检查后回退默认形状
  const parsed = options.strict === true
    ? await readStrictJson(bindingPath, 'model-bindings.json', assertBindingsFileShape)
    : await readJson<unknown>(bindingPath, null)
  const file = (isPlainRecord(parsed)
    ? parsed
    : { defaultModelId: null }) as ModelBindingsFile
  // 归一 bindings：非数组/缺失回空数组，过滤 null 与非对象元素（损坏形态不得让消费方抛英文 TypeError）
  const bindings = Array.isArray(file.bindings) ? file.bindings.filter(binding => !!binding && typeof binding === 'object') : []
  const normalized: NormalizedModelBindingsFile = { ...file, bindings }
  // defaultModelId 同 readModelsFile.defaultImageModelId 口径归一：手工改坏成数字/对象时
  // 不得按 string|null 类型谎报给消费方（PROVIDER_DELETE 会原样回写持久化坏值）
  if (typeof normalized.defaultModelId !== 'string' && normalized.defaultModelId !== null) normalized.defaultModelId = null
  return normalized
}
