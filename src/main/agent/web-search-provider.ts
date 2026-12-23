// 轻量免密联网搜索 provider（替代历史外部搜索插件的整套附加工具）：
// 只向官方 dsh-web seam 注册一个 WebSearchProvider，模型侧永远只有官方
// dsh-tool-web 暴露的两个基础工具：web_search / web_fetch。
// 不注册任何附加检索工具（平台/视频/天气/多源聚合/缓存/垂直检索等一律不提供），
// 复杂检索通过基础 web_search 多轮查询或 web_fetch 阅读原文完成。
//
// 引擎：Bing HTML（默认，本地化 market/lang）、DuckDuckGo Lite/HTML（回退）、
// 自建 SearXNG JSON 实例（配置 searxngInstances 时优先）。全链路零凭据。
import z from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import type { WebSearchProvider, WebSearchRequest, WebSearchResult, WebSearchSource } from '@deepseek-ai/dsh-web'

export const name = 'web-search-free'
export const inject = ['web']

export interface Config {
  /** 注册到 ctx.web 的 provider id（dsh-web 显式钉选） */
  id?: string
  /** 首选引擎：bing / ddg / searxng / auto */
  provider?: string
  /** Bing 本地化市场（如 zh-CN、en-US），并派生 Accept-Language；留空时按 lang 推导 */
  bingMarket?: string
  /** 语言短码（zh/en/ja/...）；未设 bingMarket 时用于选择 Bing 市场 */
  lang?: string
  /** 自建 SearXNG 实例基址（如 http://127.0.0.1:8080） */
  searxngInstances?: string[]
}

export const Config: z<Config> = z.object({
  id: z.string().default('ddg'),
  provider: z.string().default('bing'),
  bingMarket: z.string().default(''),
  lang: z.string().default('zh'),
  searxngInstances: z.array(z.string()).default([]),
})

const MAX_RESULTS = 10
const REQUEST_TIMEOUT_MS = 20_000
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

const LANG_MARKET: Record<string, string> = {
  zh: 'zh-CN',
  en: 'en-US',
  ja: 'ja-JP',
  ko: 'ko-KR',
  ru: 'ru-RU',
  de: 'de-DE',
  fr: 'fr-FR',
  es: 'es-ES',
}

/** HTML 实体解码（搜索摘要与标题里的常见实体） */
export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => safeCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => safeCodePoint(Number.parseInt(dec, 10)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&ensp;/g, ' ')
    .replace(/&emsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

function safeCodePoint(code: number): string {
  // parseInt 产出整数或 NaN；校验有限性与码点上限后 String.fromCodePoint 不会再抛 RangeError
  if (!Number.isFinite(code) || !Number.isInteger(code) || code < 0 || code > 0x10ffff) return ''
  return String.fromCodePoint(code)
}

function stripHtml(input: string): string {
  return decodeHtmlEntities(input.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()
}

function normalizeHref(raw: string, base = 'https://www.bing.com'): string | undefined {
  const href = decodeHtmlEntities(raw.trim())
  if (!href) return undefined
  try {
    const url = new URL(href, base)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    // Bing 跳转包装：/ck/a?...&u=a1<base64url(目标 URL)>
    if (/(\.|^)bing\.com$/i.test(url.hostname) && url.pathname.startsWith('/ck/a')) {
      const u = url.searchParams.get('u')
      if (u && u.startsWith('a1')) {
        const decoded = Buffer.from(u.slice(2).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
        if (/^https?:\/\//i.test(decoded)) return decoded
      }
    }
    return url.toString()
  } catch {
    return undefined
  }
}

/** 解析 Bing 搜索结果页（纯函数，便于离线单测） */
export function parseBingHtml(html: string): WebSearchSource[] {
  const sources: WebSearchSource[] = []
  const seen = new Set<string>()
  const heading = /<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>\s*<\/h2>/gi
  const matches = [...html.matchAll(heading)]
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index]!
    const url = normalizeHref(match[1] ?? '')
    const title = stripHtml(match[2] ?? '')
    if (!url || !title) continue
    if (seen.has(url)) continue
    seen.add(url)
    const nextStart = matches[index + 1]?.index ?? html.length
    const tail = html.slice((match.index ?? 0) + match[0].length, Math.min(nextStart, (match.index ?? 0) + match[0].length + 2400))
    const snippetMatch = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(tail)
    const snippet = snippetMatch ? stripHtml(snippetMatch[1] ?? '') : undefined
    sources.push({ url, title, ...(snippet ? { snippet } : {}) })
    if (sources.length >= MAX_RESULTS) break
  }
  return sources
}

/** 解析 DuckDuckGo HTML/Lite 结果页（纯函数） */
export function parseDuckDuckGoHtml(html: string): WebSearchSource[] {
  const sources: WebSearchSource[] = []
  const seen = new Set<string>()
  const link = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
  const matches = [...html.matchAll(link)]
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index]!
    let raw = decodeHtmlEntities(match[1] ?? '').trim()
    if (raw.startsWith('//')) raw = `https:${raw}`
    try {
      const parsed = new URL(raw, 'https://duckduckgo.com')
      const uddg = parsed.searchParams.get('uddg')
      if (uddg) raw = uddg
    } catch {
      // 交给 normalizeHref 判定
    }
    const url = normalizeHref(raw, 'https://duckduckgo.com')
    const title = stripHtml(match[2] ?? '')
    if (!url || !title || /duckduckgo\.com$/i.test(new URL(url).hostname)) continue
    if (seen.has(url)) continue
    seen.add(url)
    const nextStart = matches[index + 1]?.index ?? html.length
    const tail = html.slice((match.index ?? 0) + match[0].length, Math.min(nextStart, (match.index ?? 0) + match[0].length + 2000))
    const snippetMatch = /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|td)>/i.exec(tail)
    const snippet = snippetMatch ? stripHtml(snippetMatch[1] ?? '') : undefined
    sources.push({ url, title, ...(snippet ? { snippet } : {}) })
    if (sources.length >= MAX_RESULTS) break
  }
  return sources
}

/** 解析 SearXNG JSON 搜索响应（纯函数） */
export function parseSearxngJson(payload: unknown): WebSearchSource[] {
  const results = payload && typeof payload === 'object'
    ? (payload as { results?: unknown }).results
    : undefined
  if (!Array.isArray(results)) return []
  const sources: WebSearchSource[] = []
  const seen = new Set<string>()
  for (const item of results) {
    if (!item || typeof item !== 'object') continue
    const record = item as { url?: unknown; title?: unknown; content?: unknown; publishedDate?: unknown }
    if (typeof record.url !== 'string' || typeof record.title !== 'string') continue
    const url = normalizeHref(record.url)
    const title = record.title.trim()
    if (!url || !title || seen.has(url)) continue
    seen.add(url)
    const snippet = typeof record.content === 'string' ? record.content.trim() : undefined
    const publishedAt = typeof record.publishedDate === 'string' && record.publishedDate.trim() ? record.publishedDate.trim() : undefined
    sources.push({
      url,
      title,
      ...(snippet ? { snippet } : {}),
      ...(publishedAt ? { publishedAt } : {}),
    })
    if (sources.length >= MAX_RESULTS) break
  }
  return sources
}

/** 解析实际使用的 Bing 市场：显式市场优先，否则按语言短码映射，缺省 zh-CN */
function resolveBingMarket(bingMarket: string | undefined, lang: string | undefined): string {
  const explicit = bingMarket?.trim()
  if (explicit) return explicit
  const code = lang?.trim().toLowerCase() ?? ''
  return LANG_MARKET[code] || 'zh-CN'
}

function acceptLanguageOf(market: string): string {
  return `${market},${market.split('-')[0] ?? 'zh'};q=0.9,en;q=0.8`
}

async function fetchText(url: string, init: RequestInit, signal: AbortSignal | undefined): Promise<string> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  const response = await fetch(url, { ...init, signal: combined })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return await response.text()
}

async function searchBing(query: string, config: Config, signal?: AbortSignal): Promise<WebSearchSource[]> {
  const market = resolveBingMarket(config.bingMarket, config.lang)
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&mkt=${encodeURIComponent(market)}&setlang=${encodeURIComponent(market.split('-')[0] ?? 'zh')}`
  const html = await fetchText(url, {
    headers: {
      'user-agent': USER_AGENT,
      'accept-language': acceptLanguageOf(market),
      accept: 'text/html,application/xhtml+xml',
    },
  }, signal)
  return parseBingHtml(html)
}

async function searchDuckDuckGo(query: string, config: Config, signal?: AbortSignal): Promise<WebSearchSource[]> {
  const market = resolveBingMarket(config.bingMarket, config.lang)
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`
  const html = await fetchText(url, {
    headers: {
      'user-agent': USER_AGENT,
      'accept-language': acceptLanguageOf(market),
      accept: 'text/html',
    },
  }, signal)
  return parseDuckDuckGoHtml(html)
}

async function searchSearxng(instances: readonly string[], query: string, signal?: AbortSignal): Promise<WebSearchSource[]> {
  let lastError: unknown
  for (const instance of instances) {
    try {
      const base = instance.replace(/\/+$/, '')
      const url = `${base}/search?q=${encodeURIComponent(query)}&format=json`
      const text = await fetchText(url, { headers: { 'user-agent': USER_AGENT, accept: 'application/json' } }, signal)
      const parsed = parseSearxngJson(JSON.parse(text) as unknown)
      if (parsed.length > 0) return parsed
    } catch (error) {
      lastError = error
    }
  }
  if (lastError) throw lastError
  return []
}

/** 构造 provider 实例（单测可直接构造） */
export function createFreeWebSearchProvider(rawConfig: Config): WebSearchProvider {
  const config: Config = {
    id: rawConfig.id ?? 'ddg',
    provider: rawConfig.provider ?? 'bing',
    bingMarket: rawConfig.bingMarket ?? '',
    lang: rawConfig.lang ?? 'zh',
    searxngInstances: rawConfig.searxngInstances ?? [],
  }
  return {
    id: config.id ?? 'ddg',
    title: '免密联网搜索（Bing / DuckDuckGo / SearXNG）',
    available: () => true,
    async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
      const query = request.query.trim()
      if (!query) return { sources: [], truncated: false }
      const maxResults = Math.max(1, Math.min(request.maxResults ?? 8, MAX_RESULTS))
      const preferred = (config.provider ?? 'bing').toLowerCase()
      const engines: Array<() => Promise<WebSearchSource[]>> = []
      const instances = config.searxngInstances ?? []
      if (preferred === 'searxng' && instances.length === 0) {
        // 显式首选 SearXNG 却未配置实例：明确报配置错误，不静默回退到公共引擎
        throw new Error('联网搜索配置错误：provider 为 searxng 但未配置 searxngInstances（自建 SearXNG 实例地址）')
      }
      // 配置了实例即优先走 SearXNG（不要求同时把 provider 设为 searxng）
      if (instances.length > 0) {
        engines.push(() => searchSearxng(instances, query, signal))
      }
      if (preferred === 'ddg' || preferred === 'ddg-lite' || preferred === 'auto') {
        engines.push(() => searchDuckDuckGo(query, config, signal))
        engines.push(() => searchBing(query, config, signal))
      } else if (preferred === 'searxng') {
        engines.push(() => searchBing(query, config, signal))
      } else {
        engines.push(() => searchBing(query, config, signal))
        engines.push(() => searchDuckDuckGo(query, config, signal))
      }
      const failures: string[] = []
      for (const run of engines) {
        if (signal?.aborted) throw signal.reason ?? new Error('搜索已取消')
        try {
          const sources = await run()
          if (sources.length > 0) {
            return { sources: sources.slice(0, maxResults), truncated: false }
          }
        } catch (error) {
          failures.push(error instanceof Error ? error.message : String(error))
        }
      }
      if (failures.length === engines.length) {
        throw new Error(`联网搜索失败：${failures.join('；')}`)
      }
      return { sources: [], truncated: false }
    },
  }
}

export function apply(ctx: Context, config: Config): void {
  const provider = createFreeWebSearchProvider(config)
  ctx.web.registerSearchProvider(provider)
}
