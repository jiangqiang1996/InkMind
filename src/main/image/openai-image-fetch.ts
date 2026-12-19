// OpenAI 兼容图像网关扩展：部分网关只返回 data[].url，而官方 AI SDK 的 schema 要求 b64_json。
// 在官方 fetch 扩展点把 URL 产物下载并归一为 base64，业务层仍只消费官方 generateImage 契约。
import { lookup } from 'node:dns/promises'
import { isIP, type LookupFunction } from 'node:net'
import { request as httpRequest, type IncomingMessage, type RequestOptions } from 'node:http'
import { request as httpsRequest } from 'node:https'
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

/** IPv6 解析为 16 字节（支持 :: 压缩；URL 序列化已把内嵌 IPv4 归一为十六进制分组）；非法返回 null */
function parseIpv6Bytes(ip: string): number[] | null {
  const normalized = ip.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]!
  const halves = normalized.split('::')
  if (halves.length > 2) return null
  const parsePart = (part: string): number[] | null => {
    if (part === '') return []
    const out: number[] = []
    const pieces = part.split(':')
    for (let index = 0; index < pieces.length; index += 1) {
      const piece = pieces[index]!
      if (piece === '') return null
      if (!/^[0-9a-f]{1,4}$/.test(piece)) return null
      const value = Number.parseInt(piece, 16)
      out.push((value >> 8) & 0xff, value & 0xff)
    }
    return out
  }
  const left = parsePart(halves[0] ?? '')
  const right = halves.length === 2 ? parsePart(halves[1] ?? '') : []
  if (!left || !right) return null
  if (halves.length === 1) return left.length === 16 ? left : null
  const missing = 16 - left.length - right.length
  if (missing < 1) return null
  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

/** 非公网 IPv6：只放行全球单播 2000::/3，并排除其中内嵌 IPv4/文档/基准等特殊段。
 *  IPv4 映射 ::ffff:a.b.c.d、IPv4 兼容 ::a.b.c.d、NAT64 64:ff9b::/96、6to4 2002::/16、
 *  Teredo 2001:0::/32 均不属 2000::/3 或显式拒绝，避免借 IPv6 字面量绕过内网拦截。 */
function privateIpv6(ip: string): boolean {
  const bytes = parseIpv6Bytes(ip)
  if (!bytes) return true
  // 2000::/3：首字节高 3 位 001
  if ((bytes[0]! & 0xe0) !== 0x20) return true
  // 2002::/16 6to4（内嵌 IPv4）
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return true
  // 2001:0000::/32 Teredo（内嵌 IPv4）
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0 && bytes[3] === 0) return true
  // 2001:db8::/32 文档地址
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) return true
  // 2001:2::/48 基准测试
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0 && bytes[3] === 0x02 && bytes[4] === 0 && bytes[5] === 0) return true
  return false
}

interface ResolvedPublicUrl {
  url: URL
  address: string
  family: 4 | 6
}

async function assertPublicImageUrl(raw: string): Promise<ResolvedPublicUrl> {
  const url = new URL(raw)
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('图像产物 URL 协议不受支持')
  if (url.username || url.password) throw new Error('图像产物 URL 不得携带凭据')
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const literal = isIP(host)
  if (literal !== 0) {
    if (literal === 4 ? privateIpv4(host) : privateIpv6(host)) {
      throw new Error('图像产物 URL 不得指向内网或本机地址')
    }
    return { url, address: host, family: literal === 4 ? 4 : 6 }
  }
  const addresses = await lookup(host, { all: true, verbatim: true })
  if (addresses.length === 0 || addresses.some(entry => isIP(entry.address) === 4 ? privateIpv4(entry.address) : privateIpv6(entry.address))) {
    throw new Error('图像产物 URL 解析到内网或本机地址')
  }
  const first = addresses[0]!
  return { url, address: first.address, family: first.family === 6 ? 6 : 4 }
}

/** 生产下载：连接阶段钉死已校验的公网地址，杜绝「校验解析一次、fetch 再解析一次」的 DNS
 *  重绑定；HTTP 3xx 不自动跟随，按失败收口。 */
/** 钉死解析地址的 LookupFunction：兼容 Node 20+ autoSelectFamily（options.all=true 时回调地址数组），
 *  否则 http/https 在真实网络路径会因把数组参数当标量地址而 ERR_INVALID_IP_ADDRESS。 */
export function createPinnedLookup(address: string, family: number): LookupFunction {
  return ((_hostname: string, options: unknown, callback: (err: NodeJS.ErrnoException | null, value: unknown, family?: number) => void) => {
    if (options && typeof options === 'object' && (options as { all?: unknown }).all === true) {
      callback(null, [{ address, family }])
      return
    }
    callback(null, address, family)
  }) as unknown as LookupFunction
}

function downloadPinned(resolved: ResolvedPublicUrl, signal: AbortSignal | null | undefined): Promise<string> {
  const { url, address, family } = resolved
  const maxBytes = C().limits.externalPickMaxFileSize
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('图像产物下载已中止')); return }
    const pinnedLookup = createPinnedLookup(address, family)
    const requestFn = url.protocol === 'https:' ? httpsRequest : httpRequest
    const request = requestFn({
      hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: { Host: url.host, Accept: 'image/*,*/*;q=0.8' },
      lookup: pinnedLookup,
      timeout: C().imageGeneration.timeoutMs,
    } as RequestOptions, (response: IncomingMessage) => {
      if (response.statusCode !== 200) {
        response.resume()
        reject(new Error(`图像产物下载失败（HTTP ${response.statusCode ?? 0}）`))
        return
      }
      const declared = Number(response.headers['content-length'] ?? '0')
      if (Number.isFinite(declared) && declared > maxBytes) {
        response.destroy()
        reject(new Error('图像产物超出大小上限'))
        return
      }
      const chunks: Buffer[] = []
      let total = 0
      response.on('data', (chunk: Buffer) => {
        total += chunk.length
        if (total > maxBytes) {
          response.destroy()
          reject(new Error('图像产物超出大小上限'))
          return
        }
        chunks.push(chunk)
      })
      response.on('error', reject)
      response.on('end', () => resolve(Buffer.concat(chunks).toString('base64')))
    })
    const onAbort = (): void => { request.destroy(new Error('图像产物下载已中止')) }
    signal?.addEventListener('abort', onAbort, { once: true })
    request.on('timeout', () => { request.destroy(new Error('图像产物下载超时')) })
    request.on('error', error => {
      signal?.removeEventListener('abort', onAbort)
      reject(error)
    })
    request.on('close', () => signal?.removeEventListener('abort', onAbort))
    request.end()
  })
}

async function downloadAsBase64(url: string, signal: AbortSignal | null | undefined, fetchImpl?: typeof fetch): Promise<string> {
  const resolved = await assertPublicImageUrl(url)
  if (!fetchImpl) return downloadPinned(resolved, signal)
  const response = await fetchImpl(resolved.url, { signal: signal ?? undefined, redirect: 'error' })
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
export function createOpenAiImageFetch(baseFetch: typeof fetch = fetch, downloadFetch?: typeof fetch): typeof fetch {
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
