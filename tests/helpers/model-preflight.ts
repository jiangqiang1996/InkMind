/**
 * 真实模型预检与目标解析（集成测试/e2e 共享）：**所有用模型的测试的公共模块**——
 * 「模型从哪来」与「怎么判可服务」的唯一真源，切换目标只改一个环境变量、用例代码零改动。
 *
 * 统一开关 `INKMIND_TEST_MODEL_TARGET`：
 * - provider：任意 OpenAI 兼容协议供应商（env 注入：INKMIND_TEST_LLM_BASE_URL / _MODEL_ID
 *   两项必填，_API_KEY 可留空——本机 OpenCode Go 网关等免密端点按匿名请求；
 *   _API 覆盖线协议，_HEADERS 是 JSON 对象（端点要求额外头时用））；凭据只从环境变量读，禁落仓。
 * - mock：脚本化 mock 引擎（tests/helpers/mock-model.ts，用例自起本机服务器）。
 * 真实模型测试只使用 provider 与 mock 两条车道；缺省 provider。
 *
 * 可服务判定（provider）：按线协议 POST 对话面最小冒烟（1 token；Responses 按上游下限为 16）+ 流式；非 2xx 或异常即判否。
 * 判否 → 调用方整组 skip（常规运行不假设联网、不假设已配凭据；服务恢复后用例自动恢复执行）。
 *
 * 取舍：探针逐次发起（不做进程级缓存）。探针成本极低（1 token），而真实模型套件跨分钟级执行，
 * 通道可能在跑到一半时限流或下线，逐次探测才能让「不可用」退化为跳过而非失败。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chatCompletionsUrl } from '../../src/shared/model-endpoint.js'

/** provider 车道供应商 id（工作空间内固定标识，与用户自建条目同形；仅测试夹具使用） */
export const REAL_TEST_PROVIDER_ID = 'real-test'

/** 真实模型测试车道：provider=环境注入的 OpenAI 兼容供应商；mock=脚本化 mock 引擎 */
export type RealModelLane = 'provider' | 'mock'

/** 模型接缝车道（统一口径）：provider/mock 两车道 */
export type TestModelLane = RealModelLane

/** 模型目标种类（统一开关的取值域） */
export type ModelTargetKind = 'provider' | 'mock'

/** mock 车道的供应商 id 与默认模型 id（写进 models.json / model-bindings.json 的固定标识） */
export const MOCK_PROVIDER_ID = 'mock'
export const MOCK_MODEL_ID = 'test'

/** 车道开关（统一封装）：车道由 resolveModelTargetKind 派生 */
export function resolveTestModelLane(): TestModelLane {
  return resolveModelTargetKind()
}

/**
 * **模型目标统一开关（公共模块的唯一入口）**：`INKMIND_TEST_MODEL_TARGET`。
 * - `provider`：env 注入的 OpenAI 兼容模型（BASE_URL/MODEL_ID 必填，Key 可留空）
 * - `mock`：脚本化 mock 引擎（用例自起本机服务器）
 * 缺省规则：provider 两项齐备（地址+模型，Key 可留空）→ provider；否则 mock。
 * 旧开关（兼容）：`INKMIND_TEST_MODEL_LANE=mock|provider` 仍生效。
 */
function resolveModelTargetKind(): ModelTargetKind {
  const raw = (process.env.INKMIND_TEST_MODEL_TARGET ?? '').trim().toLowerCase()
  if (raw === 'provider' || raw === 'mock') return raw
  if (raw) console.warn(`[test-model] INKMIND_TEST_MODEL_TARGET=${raw} 不是 provider|mock，按缺省规则回落`)
  const lane = (process.env.INKMIND_TEST_MODEL_LANE ?? '').trim().toLowerCase()
  if (lane === 'mock') return 'mock'
  if (lane === 'provider') return 'provider'
  if (lane) console.warn(`[test-model] INKMIND_TEST_MODEL_LANE=${lane} 不是 mock|provider，按缺省规则回落`)
  return readEnvProviderConfig() ? 'provider' : 'mock'
}

/**
 * 解析 provider 车道的附加请求头（env `INKMIND_TEST_LLM_HEADERS`，JSON 对象）。
 * 有些 OpenAI 兼容端点要求额外头（opencode go 的 `x-opencode-session`：缺头直接 400
 * 「Request is missing x-opencode-session」），产品侧由供应商条目的 headers 字段承载，
 * 测试接缝需同口径注入。格式非法即报错（半配置的静默失败最难查）。
 */
function parseProviderHeaders(raw: string): Record<string, string> {
  const text = raw.trim()
  if (!text) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`INKMIND_TEST_LLM_HEADERS 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('INKMIND_TEST_LLM_HEADERS 必须是 JSON 对象（键值均为字符串）')
  }
  const headers: Record<string, string> = {}
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== 'string') throw new Error(`INKMIND_TEST_LLM_HEADERS 的 ${key} 必须是字符串`)
    headers[key] = value
  }
  return headers
}

/**
 * 读取环境注入的供应商档位（**通用档位读取器**：变量名前缀由调用方指定，
 * 供多档供应商并存——如默认的 provider 车道与「自定义供应商」档位各占一组变量名）。
 * 变量名口径：`<prefix>BASE_URL` / `<prefix>API_KEY` / `<prefix>MODEL_ID` /
 * `<prefix>API`（缺省 openai-completions） / `<prefix>HEADERS`（JSON 对象，缺省空）。
 * 地址与模型名两项齐备才算配置完整（密钥可留空：免密端点按匿名请求），否则返回 null
 * （调用方按环境不可用整组跳过）。
 */
export function readEnvProviderProfile(prefix: string): EnvProviderConfig | null {
  const baseUrl = (process.env[`${prefix}BASE_URL`] ?? '').trim()
  const apiKey = (process.env[`${prefix}API_KEY`] ?? '').trim()
  const modelId = (process.env[`${prefix}MODEL_ID`] ?? '').trim()
  if (!baseUrl || !modelId) return null
  return {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    apiKey,
    modelId,
    api: (process.env[`${prefix}API`] ?? '').trim() || 'openai-completions',
    headers: parseProviderHeaders(process.env[`${prefix}HEADERS`] ?? ''),
  }
}

/** provider 车道档位（统一接缝的历史变量名：INKMIND_TEST_LLM_*） */
function readEnvProviderConfig(): EnvProviderConfig | null {
  return readEnvProviderProfile('INKMIND_TEST_LLM_')
}

/** 读 body 前缀（限流/门禁响应体很短，截断防上游异常大 body 拖住预检） */
async function readBodyPrefix(res: Response, maxBytes: number): Promise<string> {
  const reader = res.body?.getReader()
  if (!reader) return ''
  const decoder = new TextDecoder()
  let text = ''
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      text += decoder.decode(value, { stream: true })
      total += value.byteLength
      if (total >= maxBytes) break
    }
  } catch {
    // 读取中断不影响裁决：状态码与已读前缀足够定性
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  return text
}

/**
 * 限流定性：429 状态码直接判限流；否则看响应体是否带限流标记——上游各家的错误体形态不一
 * （回 `FreeUsageLimitError`、中文「速率限制」、200 内联错误体包装等），只靠状态码会把限流
 * 误报成不可达，跳过原因也说不准。
 */
function looksRateLimited(status: number, body: string): boolean {
  if (status === 429) return true
  const lower = body.toLowerCase()
  return lower.includes('freeusagelimiterror')
    || lower.includes('rate limit')
    || lower.includes('rate_limit')
    || lower.includes('速率限制')
    || lower.includes('限流')
    || lower.includes('too many requests')
    // 免密端点的真实限流措辞（上游回执原文）：'Free usage limit reached. Subscribe to OpenCode Go to keep going'
    || lower.includes('usage limit')
}

/**
 * 最小流式冒烟请求（纯函数）：URL 复用产品真源，body/鉴权头按 pi-ai 的实际线协议构造。
 * Responses 的 max_output_tokens 下限为 16（pi-ai 的 OPENAI_RESPONSES_MIN_OUTPUT_TOKENS）；
 * Anthropic 普通 API Key 由 SDK 发为 x-api-key，并带 anthropic-version: 2023-06-01。
 * 空 Key 不注入鉴权头；供应商附加头最后合并，可覆盖同名默认头。
 */
export function providerSmokeInit(config: EnvProviderConfig): RequestInit {
  let body: Record<string, unknown>
  if (config.api === 'openai-responses') {
    body = {
      model: config.modelId,
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'ping' }] }],
      max_output_tokens: 16,
      stream: true,
      store: false,
    }
  } else if (config.api === 'anthropic-messages') {
    body = {
      model: config.modelId,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
      max_tokens: 1,
      stream: true,
    }
  } else {
    body = {
      model: config.modelId,
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 1,
      stream: true,
    }
  }

  const headers = new Headers({ 'content-type': 'application/json', accept: 'text/event-stream' })
  if (config.apiKey) {
    headers.set(config.api === 'anthropic-messages' ? 'x-api-key' : 'authorization',
      config.api === 'anthropic-messages' ? config.apiKey : `Bearer ${config.apiKey}`)
  }
  if (config.api === 'anthropic-messages') headers.set('anthropic-version', '2023-06-01')
  for (const [key, value] of Object.entries(config.headers)) headers.set(key, value)
  return { method: 'POST', headers, body: JSON.stringify(body) }
}

type LaneVerdict = 'ok' | 'limited' | 'unavailable'

/** 真实模型通道探测结论：ready=可服务（对话面冒烟 200）；reason=不可用的中文原因（限流与不可达分开） */
export interface RealModelProbe {
  ready: boolean
  reason: string
}

/** 环境变量注入的供应商配置（BASE_URL/MODEL_ID 必填，API_KEY 可留空） */
export interface EnvProviderConfig {
  baseUrl: string
  apiKey: string
  modelId: string
  api: string
  headers: Record<string, string>
}

/**
 * 真实模型目标（一次解析、全组共享）：绑定串 + 供应商条目 + 凭据明文。
 * credential 只在 provider 车道且已配置 Key 时有值，且只来自环境变量注入——测试产物落临时目录，仓库不留存。
 */
export interface RealModelTarget {
  /** 目标种类（provider / mock） */
  kind: ModelTargetKind
  /** 车道（kind 的粗粒度视图） */
  lane: TestModelLane
  /** 上游模型 id（provider 为注入的模型名） */
  modelId: string
  /** model-bindings.json 的绑定串：`<供应商 id>:<modelId>` */
  bindingModelId: string
  /** provider 车道：models.json 供应商条目；mock 车道为 mock 条目 */
  supplier: Record<string, unknown> | null
  /** provider 车道：凭据明文（供应商 id + 密钥）；免密/恒 null */
  credential: { providerId: string, plain: string } | null
}

/** 对话面冒烟裁决：200 即 ok；非 200 按 429/FreeUsageLimitError 归 limited，其余归 unavailable */
async function probeChatCompletions(url: string, init: RequestInit, timeoutMs: number): Promise<LaneVerdict> {
  let res: Response
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  } catch {
    return 'unavailable'
  }
  if (res.status === 200) {
    // 冒烟只需状态定性，正文流立即断开（未消费的流会把连接保持到超时到点）
    await res.body?.cancel().catch(() => undefined)
    return 'ok'
  }
  const body = await readBodyPrefix(res, 4096)
  if (looksRateLimited(res.status, body)) return 'limited'
  return 'unavailable'
}

/** provider 车道冒烟：按协议构造请求体与鉴权头（Key 留空时不携带鉴权头） */
async function resolveProviderLaneVerdict(config: EnvProviderConfig, timeoutMs: number): Promise<LaneVerdict> {
  const url = chatCompletionsUrl(config.baseUrl, config.api)
  return probeChatCompletions(url, providerSmokeInit(config), timeoutMs)
}

/** 裁决 → 调用方结论（跳过文案按车道与限流/关闸/不可达分开，凭日志可定位） */
function toProbe(lane: RealModelLane, verdict: LaneVerdict): RealModelProbe {
  if (verdict === 'ok') return { ready: true, reason: '' }
  const source = lane === 'provider' ? '注入的模型供应商' : '脚本化模型服务'
  if (verdict === 'limited') return { ready: false, reason: `${source}当前限流（免费额度速率上限）` }
  return {
    ready: false,
    reason: lane === 'provider'
      ? '注入的模型供应商不可用（地址、凭据或网络故障）'
      : '脚本化模型服务不可用',
  }
}

/** provider 车道目标：models.json 供应商条目 + 凭据明文 + 绑定串（纯 env 读取，零网络） */
function buildProviderLaneTarget(config: EnvProviderConfig, providerId: string = REAL_TEST_PROVIDER_ID): RealModelTarget {
  return {
    kind: 'provider',
    lane: 'provider',
    modelId: config.modelId,
    bindingModelId: `${providerId}:${config.modelId}`,
    supplier: {
      id: providerId,
      name: '真实测试供应商',
      api: config.api,
      baseUrl: config.baseUrl,
      // 供应商级附加头（端点要求额外头时必填：opencode go 要 x-opencode-session；
      // 产品侧同一字段经 pi-ai profile 的 headers 落到真实请求上）
      ...(Object.keys(config.headers).length > 0 ? { headers: { ...config.headers } } : {}),
      models: [{ id: config.modelId, label: config.modelId }],
    },
    // Key 留空 = 免密供应商：不播种凭据（auth.json 无条目），会话门按手工供应商匿名放行
    //（产品「供应商密钥非必填」同口径）；认证失败由请求侧报具体原因
    ...(config.apiKey ? { credential: { providerId, plain: config.apiKey } } : { credential: null }),
  }
}

/**
 * 由环境档位构造 provider 车道目标（自定义供应商档位的统一入口）：
 * 档位 → 供应商条目 + 凭据 + 绑定串，零网络。用例只调本函数，不自行拼 models.json 形状。
 */
export function providerProfileTarget(config: EnvProviderConfig, providerId: string = REAL_TEST_PROVIDER_ID): RealModelTarget {
  return buildProviderLaneTarget(config, providerId)
}

/**
 * mock 车道目标：供应商指向用例自起的脚本化 mock 服务器（tests/helpers/mock-model.ts）。
 * 与 provider 车道同形（都要写 models.json + auth.json），只是地址是本机回环、密钥是固定占位——
 * 于是 mock 与 provider 两条车道在播种、绑定、会话装配三处的代码路径完全一致。
 */
export function mockModelTarget(serverUrl: string, modelId: string = MOCK_MODEL_ID): RealModelTarget {
  return {
    kind: 'mock',
    lane: 'mock',
    modelId,
    bindingModelId: `${MOCK_PROVIDER_ID}:${modelId}`,
    supplier: {
      id: MOCK_PROVIDER_ID,
      name: 'Mock',
      api: 'openai-completions',
      baseUrl: serverUrl.replace(/\/+$/, ''),
      models: [{ id: modelId, label: `Mock ${modelId}` }],
    },
    credential: { providerId: MOCK_PROVIDER_ID, plain: 'mock-key' },
  }
}

/**
 * 回合错误文案是否属限流（免费额度速率上限）：429 / FreeUsageLimitError / 速率限制 / rate limit。
 * 用途：真实模型回合在整组运行途中命中限流时按「跳过」处理（环境问题，不是缺陷）；
 * 其余错误（凭据失效、地址错误、协议不符）照常判失败——那类是真实问题，掩盖不得。
 */
/**
 * 统一目标解析（模型接缝唯一入口）：按 resolveModelTargetKind 分派。
 * - provider：env 两项齐备即可（缺失即 null，调用方整组跳过）
 * - mock：必须由调用方给出 mock 服务器地址（`options.mockServerUrl`），否则 null
 */
export async function resolveTestModelTarget(
  options: { mockServerUrl?: string; mockModelId?: string } = {},
): Promise<RealModelTarget | null> {
  const kind = resolveModelTargetKind()
  if (kind === 'mock') {
    return options.mockServerUrl ? mockModelTarget(options.mockServerUrl, options.mockModelId ?? MOCK_MODEL_ID) : null
  }
  const config = readEnvProviderConfig()
  return config ? buildProviderLaneTarget(config) : null
}

/** 统一播种（模型接缝唯一入口）：绑定 +（provider）供应商条目与凭据 */
export async function seedTestModel(
  inkmindDir: string,
  target: RealModelTarget,
  encryptPlain: (plain: string) => string | Promise<string>,
  opts: { agentIds?: string[] } = {},
): Promise<void> {
  await writeRealModelBindings(inkmindDir, target, opts)
  await seedRealModelProvider(inkmindDir, target, encryptPlain)
}

/**
 * 真实模型目标（按统一开关解析）：provider 车道优先，未注入回落 mock（null 由调用方按跳过处理）。
 */
export async function resolveRealModelTarget(): Promise<RealModelTarget | null> {
  const kind = resolveModelTargetKind()
  if (kind === 'provider') {
    const config = readEnvProviderConfig()
    return config ? buildProviderLaneTarget(config) : null
  }
  return null
}

/**
 * 当前生效目标的可服务探测结论（与目标解析同源——探测与绑定必须是同一个目标）。
 * 默认超时 60s：上游偶发 30s+ 排队延迟，30s 阈值会把可用通道误判为不可达从而整组跳过。
 */
export async function probeRealModel(
  options: { timeoutMs?: number; target?: RealModelTarget | null } = {},
): Promise<RealModelProbe> {
  const timeoutMs = options.timeoutMs ?? 60_000
  if (probeCache && Date.now() - probeCache.at < PROBE_CACHE_TTL_MS) return probeCache.probe
  let probe: RealModelProbe
  try {
    const kind = resolveModelTargetKind()
    if (kind === 'mock') return { ready: true, reason: '' }
    const envProvider = readEnvProviderConfig()
    if (!envProvider) {
      probe = { ready: false, reason: '注入的模型供应商配置缺失（INKMIND_TEST_LLM_BASE_URL/_MODEL_ID）' }
    } else {
      probe = toProbe('provider', await resolveVerdictWithBackoff(() => resolveProviderLaneVerdict(envProvider, timeoutMs)))
    }
  } catch {
    probe = { ready: false, reason: '真实模型通道预检异常' }
  }
  probeCache = { at: Date.now(), probe }
  return probe
}

/**
 * 供应商档位的可服务探测（对话面最小流式冒烟，请求形态按 pi-ai 线协议构造）。
 */
export async function probeEnvProviderProfile(profile: EnvProviderConfig, timeoutMs = 60_000): Promise<RealModelProbe> {
  try {
    return toProbe('provider', await resolveVerdictWithBackoff(() => resolveProviderLaneVerdict(profile, timeoutMs)))
  } catch {
    return { ready: false, reason: '注入的模型供应商预检异常' }
  }
}

/** 限流后的重试退避表（毫秒）：命中 429 后等一小段即可恢复；连续退避到末档仍限流才判否。 */
const LIMITED_BACKOFF_MS: readonly number[] = [2_000, 5_000, 10_000]

/** 带退避重试的裁决：limited 态按退避表重试（末档仍限流即判否），unavailable/ok 直出。 */
async function resolveVerdictWithBackoff(
  resolve: () => Promise<LaneVerdict>,
): Promise<LaneVerdict> {
  let verdict = await resolve()
  for (const delay of LIMITED_BACKOFF_MS) {
    if (verdict !== 'limited') return verdict
    await new Promise(done => setTimeout(done, delay))
    verdict = await resolve()
  }
  return verdict
}

/** 探测结论短时缓存：逐用例预检与用例自身的模型调用争抢限流窗口，TTL 内复用结论。 */
const PROBE_CACHE_TTL_MS = 20_000
let probeCache: { at: number, probe: RealModelProbe } | null = null

/**
 * 会话级探测：按产品同款链路起一个真实会话发一句最小 prompt，从回合结果判定通道是否可服务。
 * 免费车道已退役；provider 车道裸 HTTP 冒烟即可判定，但部分调用方需要「真会话」权威判据，
 * 本函数保留（依赖调用方已完成播种——agentDir 里已有目标模型的绑定）。
 */
export async function probeModelViaSession(input: { agentDir: string; cwd: string; prompt?: string; channelLabel?: string; modelRef?: string }): Promise<RealModelProbe> {
  const channel = input.channelLabel ?? '注入的模型供应商'
  try {
    const { createDshSession } = await import('../../src/main/agent/dsh-runtime.js')
    const session = await createDshSession({
      agentDir: input.agentDir,
      cwd: input.cwd,
      ...(input.modelRef ? { modelOverride: input.modelRef } : {}),
    })
    try {
      const outcome = await session.prompt(input.prompt ?? '只回答一个字：好')
      if (outcome.text.trim()) return { ready: true, reason: '' }
      const error = session.lastRunError()
      const message = error?.message ?? ''
      if (isRateLimitErrorText(message)) return { ready: false, reason: `${channel}当前限流（速率上限）` }
      return { ready: false, reason: `${channel}不可服务：${message || '回合未产出文本'}` }
    } finally {
      await session.dispose().catch(() => undefined)
    }
  } catch (error) {
    return { ready: false, reason: `${channel}不可服务（会话装配失败）：${error instanceof Error ? error.message : String(error)}` }
  }
}

export function isRateLimitErrorText(text: string): boolean {
  const lower = text.toLowerCase()
  return lower.includes('429')
    || lower.includes('freeusagelimiterror')
    || lower.includes('rate limit')
    || lower.includes('rate_limit')
    || lower.includes('too many requests')
    // 免密端点的真实限流措辞（上游回执原文）："Free usage limit reached. Subscribe to OpenCode Go to keep going"
    // （既不含 429、也不含 "rate limit"——漏判会把额度用尽判成产品回归）
    || lower.includes('usage limit')
    || lower.includes('速率限制')
    || lower.includes('限流')
    || lower.includes('额度已用尽')
    || lower.includes('额度用尽')
}

/**
 * 回合错误文案是否属「上游出口策略拦截」（环境问题，不是缺陷）：
 * 共享出口 IP 被上游按滥用流量/地区策略拒绝时，错误文案来自上游而非本仓。
 * 典型形态：OpenCode 免费模型按出口 IP 封禁（"aren't available from your current network"）、
 * 按地区拒绝（"not available in your region" / "此服务在您所在地区不可用"）。
 * 与限流同口径：命中即按「跳过」处理并留因，不判失败——否则会把一次出口策略变化
 * 误报成产品回归。
 */
export function isUpstreamPolicyBlockText(text: string): boolean {
  const lower = text.toLowerCase()
  return lower.includes("aren't available from your current network")
    || lower.includes("isn't available from your current network")
    || lower.includes('not available from your current network')
    || lower.includes('abusive traffic from this ip')
    || lower.includes('not available in your region')
    || lower.includes('not available in this region')
    || lower.includes('not available in your country')
    || lower.includes('not available in this country')
    || lower.includes('service is not available in your region')
    || lower.includes('this service is not available in your region')
    || lower.includes('not supported in your region')
    || lower.includes('此服务在您所在地区不可用')
    || lower.includes('所在地区不可用')
    || lower.includes('地区不可用')
}

/** 环境类失败（限流 / 出口策略拦截）：按「跳过」处理，不判失败 */
export function isEnvironmentModelFailureText(text: string): boolean {
  const lower = text.toLowerCase()
  // 模型目录实时轮换：上游把某个模型下线后，旧绑定会以 "Model is unavailable" / "model not found"
  // 返回。这是清单漂移而不是产品回归，按环境类处理并让调用方换下一个候选。
  const modelRetired = lower.includes('model is unavailable') || lower.includes('model not found')
  return modelRetired || isRateLimitErrorText(text) || isUpstreamPolicyBlockText(text)
}

/**
 * 种子标记（测试接缝的说明性出口）：模型接缝的三车道与 mock 引擎统一从这里取，
 * 用例只 import 本模块即可（`import { resolveTestModelLane, createScriptedModelServer } from '../helpers/model-preflight'`）。
 */
export { createScriptedModelServer, mockContentText, mockInstructionPaths, mockToolResults, mockToolResultJson, type MockModelRequest, type MockModelScript, type ScriptedModelServer, type ScriptedReply } from './mock-model'

/**
 * 会话写车道（测试用「真宿主写入」接线）：把 dsh 会话的 onWrite 接到产品同款 writeAgentFile
 * （版本快照 + 正文装配闸门 + 归属重键全走真代码），这样模型侧 `write` / 章节事务动词在测试里
 * 与真实会话行为一致；不接则 `write` 工具按只读会话拒绝（「当前会话为只读会话，无权写入文件」）。
 * novelId 传全局会话 id 时按列表域口径重键（`<小说目录>/...` 路径归该书版本历史）。
 */
export function createTestWriteLane(input: {
  workspaceRoot: string
  /** 会话归属：列表域传 C().globalAssistant.sessionId（与产品全局会话同口径） */
  novelId: string
  agentId: string
  taskId: string
}): (params: { relPath: string; content: string; agentId: string; taskId: string; baseline?: string | null }) => Promise<{ filePath: string }> {
  return async params => {
    const { writeAgentFile } = await import('../../src/main/agent/agent-write.js')
    const result = await writeAgentFile({
      cwd: input.workspaceRoot,
      novelId: input.novelId,
      relPath: params.relPath,
      content: params.content,
      agentId: params.agentId || input.agentId,
      taskId: params.taskId || input.taskId,
      ...(params.baseline !== undefined ? { baseline: params.baseline } : {}),
    })
    return { filePath: result.filePath }
  }
}

/**
 * 播种目标模型的模型绑定：写 `<inkmindDir>/model-bindings.json`（defaultModelId + 逐代理绑定）。
 * provider 车道还需 seedRealModelProvider 补供应商条目与凭据。
 */
export async function writeRealModelBindings(
  inkmindDir: string,
  target: RealModelTarget,
  opts: { agentIds?: string[] } = {},
): Promise<string | null> {
  const bindingModelId = target.bindingModelId
  if (!bindingModelId) return null
  const bindings = (opts.agentIds ?? []).map(agentId => ({ agentId, modelId: bindingModelId }))
  await mkdir(inkmindDir, { recursive: true })
  await writeFile(join(inkmindDir, 'model-bindings.json'), JSON.stringify({
    defaultModelId: bindingModelId,
    bindings,
  }), 'utf-8')
  return bindingModelId
}

/**
 * Identity 密文桩（集成测试专用）：vitest 侧 electron mock 无真 safeStorage，用
 * `Buffer(明文) → base64` 保持与主进程 safeStorage 同形（base64 密文、无冒号），
 * 使产品 SafeStorageHelper 的 encrypt→decrypt 往返在夹具里真实跑通。
 * e2e 侧禁用它，须走 `tests/e2e/helpers/mock-credentials` 的主进程真密文。
 */
export function identityCipher(plain: string): string {
  return Buffer.from(plain, 'utf-8').toString('base64')
}

/** 读 JSON 对象（文件缺失或损坏一律回空对象，交由调用方按缺省形状重建） */
async function readJsonObject(path: string): Promise<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf-8')) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch {
    // 缺失（首次播种）或损坏（测试临时目录，手工改坏）都按空形状重建
  }
  return {}
}

/**
 * 播种 provider 车道的供应商条目与凭据：
 * - models.json：只替换本供应商条目，保留调用方已写的其余键（imageProviders 等）
 * - local/auth.json：只替换本供应商键，密文由 encryptPlain 提供（e2e 走主进程 safeStorage 真密文，
 *   集成测试走 identity 密文桩；产品 SafeStorageHelper.decrypt 对明文前缀 fail-closed，两者同形）
 */
export async function seedRealModelProvider(
  inkmindDir: string,
  target: RealModelTarget,
  encryptPlain: (plain: string) => string | Promise<string>,
): Promise<void> {
  const { supplier, credential } = target
  // 免密供应商（Key 留空）：供应商条目照常落盘（会话门按手工供应商匿名放行），只跳过凭据段
  if (!supplier) return
  const models = await readJsonObject(join(inkmindDir, 'models.json'))
  const providers = Array.isArray(models.providers) ? models.providers : []
  models.providers = [...providers.filter(entry => {
    const id = (entry && typeof entry === 'object' ? (entry as { id?: unknown }).id : undefined)
    return id !== (credential?.providerId ?? supplier.id)
  }), supplier]
  await mkdir(inkmindDir, { recursive: true })
  await writeFile(join(inkmindDir, 'models.json'), JSON.stringify(models, null, 2), 'utf-8')
  if (!credential) return

  const auth = await readJsonObject(join(inkmindDir, 'local', 'auth.json'))
  const nextAuth: Record<string, string> = Object.fromEntries(
    Object.entries(auth).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  )
  nextAuth[credential.providerId] = await encryptPlain(credential.plain)
  const localDir = join(inkmindDir, 'local')
  await mkdir(localDir, { recursive: true })
  await writeFile(join(localDir, 'auth.json'), JSON.stringify(nextAuth, null, 2), 'utf-8')
}
