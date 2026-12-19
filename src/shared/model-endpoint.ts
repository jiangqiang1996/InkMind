// OpenAI 兼容网关端点归一（跨进程纯逻辑：main 的 dsh-runtime toProfile、
// settings 模型发现、测试预检共用同一口径，禁止任一侧自写判定导致拼接漂移）。
// 无 Electron/Node 依赖，可直接单测。
//
// 背景：pi-ai 的 baseURL 语义是 API 根（如 https://api.example.com/v1），
// SDK 在请求时自行追加 wire 路径（openai-completions → /chat/completions）。
// 用户照文档复制完整端点（如 OpenCode Go 的
// https://opencode.ai/zen/go/v1/chat/completions）时，未归一会双拼为
// …/chat/completions/chat/completions → 404。归一后两种写法等价。
//
// 本模块同时承担「模型清单端点」的候选计算（modelListEndpointPlan）：
// 网关按线协议族分目录时，对话端点与模型清单不在同一条路径上，
// 清单候选必须含族根端点，否则获取模型恒 404 而模型其实可用。

/** OpenCode 会话头（Go 网关路由必需，缺失报 MissingSessionID 400） */
export const OPENCODE_SESSION_HEADER = 'x-opencode-session'

/** 各线协议误贴的完整 wire 路径后缀（模块级冻结表：免去每次调用的字面量分配） */
const WIRE_SUFFIXES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'openai-completions': Object.freeze(['/chat/completions']),
  'openai-responses': Object.freeze(['/responses']),
  'anthropic-messages': Object.freeze(['/messages']),
})

/**
 * 线协议族在 URL 路径中的目录名（网关按族分目录时用）。
 * 这类网关把「对话端点」放在族目录里（…/inference/go/openai/v1/chat/completions），
 * 而把「模型清单」挂在族根（…/inference/go/v1/models）——两条路径不是同一处，
 * 只探 {API 根}/models 会 404，用户看到「获取模型」报错而模型其实完全可用。
 */
const PROTOCOL_FAMILY_SEGMENTS: ReadonlySet<string> = new Set(['openai', 'anthropic', 'google'])

/** 版本段形态（v1 / v1beta / v2 …）：族目录的下一段 */
const VERSION_SEGMENT = /^v\d+[a-z]*$/

/**
 * 归一 pi-ai baseURL：去尾斜杠后按线协议剥离用户误贴的完整 wire 路径。
 * 未知/缺失 api 按 openai-completions 处理（与 toProfile 回退口径一致）。
 * 非字符串输入返回空串，调用方按「未配置」处理。
 */
export function normalizePiBaseUrl(baseUrl: unknown, api?: unknown): string {
  if (typeof baseUrl !== 'string') return ''
  let base = baseUrl.trim().replace(/\/+$/, '')
  if (!base) return ''
  // 自有属性判定：'constructor'/'toString' 等 Object.prototype 键名曾命中 `in` 原型链，
  // 取到继承函数后 for...of 抛英文 TypeError，破坏「未知 api 回退 openai」的承诺
  const keys = typeof api === 'string' && Object.hasOwn(WIRE_SUFFIXES, api) ? [api] : ['openai-completions']
  for (const key of keys) {
    for (const suffix of WIRE_SUFFIXES[key]) {
      if (base.length > suffix.length && base.endsWith(suffix)) {
        base = base.slice(0, -suffix.length).replace(/\/+$/, '')
      }
    }
  }
  return base
}

/**
 * 协议族目录剥离：把「族根 API 根」从「族目录 API 根」里取出来。
 * 例：https://host/inference/go/openai/v1 → https://host/inference/go/v1；
 * 路径不含「族目录 + 版本段」形态时返回空串（调用方按无族根候选处理）。
 */
export function stripProtocolFamilySegment(baseUrl: string): string {
  const trimmed = typeof baseUrl === 'string' ? baseUrl.trim().replace(/\/+$/, '') : ''
  if (!trimmed) return ''
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return ''
  }
  const segments = url.pathname.split('/').filter(segment => segment !== '')
  if (segments.length < 2) return ''
  const version = segments[segments.length - 1] as string
  const family = segments[segments.length - 2] as string
  if (!VERSION_SEGMENT.test(version)) return ''
  if (!PROTOCOL_FAMILY_SEGMENTS.has(family.toLowerCase())) return ''
  const kept = [...segments.slice(0, -2), version]
  return `${url.protocol}//${url.host}/${kept.join('/')}`
}

/** 模型清单端点方案（获取模型链路）：端点候选 + 清单元素字段 */
interface ModelListEndpointPlan {
  /** 端点候选（按序探测，命中首个可读清单者即用） */
  urls: string[]
  /** 清单元素所在字段（openai 族 'data'、google 族 'models'） */
  listKey: 'data' | 'models'
}

/** 去重并剔除空串（候选序列的收敛：同一条路径不重复探） */
function dedupeUrls(urls: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const url of urls) {
    if (!url || seen.has(url)) continue
    seen.add(url)
    out.push(url)
  }
  return out
}

/**
 * 模型清单端点候选计算（跨进程纯逻辑：main 的获取模型链路使用同一口径）。
 *
 * ① 协议族主端点：openai 族 {API 根}/models；anthropic {族根}/v1/models；google {根}/v1beta/models。
 * ② 族根清单端点：网关按线协议族分目录时，模型清单挂在族根（…/inference/go/v1/models），
 *    与族目录里的对话端点不是同一条路径——只探 ① 会 404，用户看到「获取模型」报错，
 *    而模型本身完全可用（这正是自定义供应商接入网关时的常见形态）。
 *
 * 候选按序探测：首个返回可读清单者即用；① 返回 404 只说明「这条路径没有清单端点」，
 * 换下一候选继续；401/403/429/5xx 属鉴权与上游故障，立即报错不做路径试探。
 */
export function modelListEndpointPlan(baseUrl: string, api?: unknown): ModelListEndpointPlan {
  const normalized = normalizePiBaseUrl(baseUrl, api)
  const base = (normalized || (typeof baseUrl === 'string' ? baseUrl : '')).trim().replace(/\/+$/, '')
  const familyRoot = stripProtocolFamilySegment(base)
  const familyCandidate = familyRoot ? `${familyRoot}/models` : ''
  if (api === 'anthropic-messages') {
    // 网关两种拼写并存（…/v1 与裸域）：pi-ai 上市 URL 口径只归一一段尾部 /v1，模型请求仍用配置原值
    const root = base.endsWith('/v1') ? base.slice(0, -3).replace(/\/+$/, '') : base
    return { urls: dedupeUrls([`${root}/v1/models`, familyCandidate]), listKey: 'data' }
  }
  if (api === 'google-generative-ai') {
    // 原生 Google 供应商的 baseURL 常已带版本段（…/v1beta）；再拼一次会得到
    // /v1beta/v1beta/models。与 anthropic 的 /v1 同口径：先剥掉已有版本段再拼主端点。
    const root = base.endsWith('/v1beta') ? base.slice(0, -'/v1beta'.length).replace(/\/+$/, '') : base
    return { urls: dedupeUrls([`${root}/v1beta/models`, familyCandidate]), listKey: 'models' }
  }
  return { urls: dedupeUrls([`${base}/models`, familyCandidate]), listKey: 'data' }
}

/**
 * 是否为 OpenCode 网关地址（hostname 全等或带点号边界的子域）。
 * 裸 endsWith 会把 evilopencode.ai 误判为官方域，令会话头外发到非预期后端。
 */
export function isOpenCodeHost(baseUrl: string): boolean {
  try {
    const { hostname } = new URL(baseUrl)
    return hostname === 'opencode.ai' || hostname.endsWith('.opencode.ai')
  } catch {
    return false
  }
}

/**
 * OpenCode Go 会话 ID（profile 级稳定值：同一供应商在各工作空间复用同一路由身份，
 * 满足网关「按会话优化路由与提示词缓存」语义；逐会话动态值需 dsh 上游透传，
 * 在官方 Discussion #5495 落地前静态值是兼容底线）。
 * 输出仅含 [A-Za-z0-9_-]，满足 Fetch 头值约束。
 */
export function stableOpenCodeSessionId(providerId: string): string {
  const cleaned = providerId.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 48) || 'provider'
  return `inkmind-${cleaned}`
}

/**
 * 按线协议拼接 chat 请求地址（测试预检/探针用，与 SDK 追加口径一致）：
 * base 已是完整 wire 路径时直接使用，避免双拼 404。
 */
export function chatCompletionsUrl(baseUrl: string, api?: unknown): string {
  const base = baseUrl.trim().replace(/\/+$/, '')
  if (typeof api === 'string' && api === 'openai-responses') {
    return base.endsWith('/responses') ? base : `${base}/responses`
  }
  if (typeof api === 'string' && api === 'anthropic-messages') {
    return base.endsWith('/messages') ? base : `${base}/messages`
  }
  return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`
}

/**
 * 模型生效协议解析（纯函数：settings MODEL_LIST 展示与 dsh-runtime 挂载拆分/路由映射同源）：
 * 模型级合法值优先，其次供应商级合法值，否则回退 openai-completions（与 toProfile 供应商级回退同口径）。
 * supported 由调用方传入 pi-ai 挂载口径（dshPiAi.supportedProtocols()），本模块不直引 dsh 依赖。
 * 同供应商多协议（如 OpenCode Go 按官方端点表逐模型选线）靠本函数逐模型裁决：
 * 缺省/非法模型级值继承供应商级，不建无意义的派生分组。
 */
export function resolveModelApi(modelApi: unknown, providerApi: unknown, supported: readonly string[]): string {
  if (typeof modelApi === 'string' && (supported as readonly string[]).includes(modelApi)) return modelApi
  if (typeof providerApi === 'string' && (supported as readonly string[]).includes(providerApi)) return providerApi
  return 'openai-completions'
}
