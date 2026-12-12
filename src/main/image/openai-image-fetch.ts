// OpenAI 兼容图像网关扩展：部分网关只返回 data[].url，而官方 AI SDK 的 schema 要求 b64_json。
// 在官方 fetch 扩展点把 URL 产物下载并归一为 base64，业务层仍只消费官方 generateImage 契约。
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { C } from '../../shared/app-config.js'

function privateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some(value => !Number.isInteger(value) || value < 0 || value > 255)) return true
  const [a, b] = parts
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0 && parts[2] === 0)
    || (a === 198 && (b === 18 || b === 19))
}

function privateIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase().replace(/^\[|\]$/g, '')
  if (normalized === '::' || normalized === '::1' || normalized.startsWith('fc') || normalized.startsWith('fd') || normalized.startsWith('fe8') || normalized.startsWith('fe9') || normalized.startsWith('fea') || normalized.startsWith('feb') || normalized.startsWith('ff')) return true
  if (normalized.startsWith('::ffff:')) {
    const mapped = normalized.slice('::ffff:'.length)
    return isIP(mapped) === 4 ? privateIpv4(mapped) : true
  }
  return false
}

async function assertPublicImageUrl(raw: string): Promise<URL> {
  const url = new URL(raw)
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('图像产物 URL 协议不受支持')
  if (url.username || url.password) throw new Error('图像产物 URL 不得携带凭据')
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const literal = isIP(host)
  if (literal ? (isIP(host) === 4 ? privateIpv4(host) : privateIpv6(host)) : false) {
    throw new Error('图像产物 URL 不得指向内网或本机地址')
  }
  if (!literal) {
    const addresses = await lookup(host, { all: true, verbatim: true })
    if (addresses.length === 0 || addresses.some(entry => isIP(entry.address) === 4 ? privateIpv4(entry.address) : privateIpv6(entry.address))) {
      throw new Error('图像产物 URL 解析到内网或本机地址')
    }
  }
  return url
}

async function downloadAsBase64(url: string, signal: AbortSignal | null | undefined, fetchImpl: typeof fetch): Promise<string> {
  const target = await assertPublicImageUrl(url)
  const response = await fetchImpl(target, { signal: signal ?? undefined, redirect: 'error' })
  if (!response.ok) throw new Error(`图像产物下载失败（HTTP ${response.status}）`)
  const declared = Number(response.headers.get('content-length') ?? '0')
  if (Number.isFinite(declared) && declared > C().limits.externalPickMaxFileSize) throw new Error('图像产物超出大小上限')
  if (!response.body) {
    const bytes = await response.arrayBuffer()
    if (bytes.byteLength > C().limits.externalPickMaxFileSize) throw new Error('图像产物超出大小上限')
    return Buffer.from(bytes).toString('base64')
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > C().limits.externalPickMaxFileSize) throw new Error('图像产物超出大小上限')
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  return Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString('base64')
}

function isImageGenerationRequest(input: RequestInfo | URL, init?: RequestInit): boolean {
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
  if (method !== 'POST') return false
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const path = new URL(raw).pathname.replace(/\/+$/, '')
  return path.endsWith('/images/generations') || path.endsWith('/images/edits')
}

/** 官方 createOpenAI 的 fetch 扩展点；非图像请求与原响应一律透传。 */
export function createOpenAiImageFetch(baseFetch: typeof fetch = fetch, downloadFetch: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const response = await baseFetch(input, init)
    if (!response.ok || !isImageGenerationRequest(input, init)) return response
    const contentType = response.headers.get('content-type') ?? ''
    if (!contentType.toLowerCase().includes('application/json')) return response
    const payload = await response.clone().json() as { data?: Array<Record<string, unknown>> }
    if (!Array.isArray(payload.data) || payload.data.length === 0) return response
    if (!payload.data.some(item => typeof item.url === 'string' && typeof item.b64_json !== 'string')) return response
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    const data = await Promise.all(payload.data.map(async item => {
      if (typeof item.b64_json === 'string') return item
      if (typeof item.url !== 'string') return item
      return { ...item, b64_json: await downloadAsBase64(item.url, signal, downloadFetch) }
    }))
    const headers = new Headers(response.headers)
    headers.delete('content-length')
    return new Response(JSON.stringify({ ...payload, data }), {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }
}
