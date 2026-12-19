import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { chmod, readFile, rename, writeFile } from 'node:fs/promises'
import { supportedProtocols } from '@deepseek-ai/dsh-llm-pi-ai'
import { C } from '../../shared/app-config.js'
import { INKMIND_DIR } from '../../shared/protocol.js'
import { chatCompletionsUrl, isOpenCodeHost, normalizePiBaseUrl, resolveModelApi, stableOpenCodeSessionId, OPENCODE_SESSION_HEADER } from '../../shared/model-endpoint.js'
import type { ModelGatewayReason, ModelGatewaySettings, ModelGatewayState } from '../../shared/types/model-gateway.js'
import { readModelsFile } from '../fs/models-config.js'
import { loadApiKeys } from '../fs/local-credentials.js'
import { requireWorkspaceRoot } from '../ipc/workspace-dir.js'
import { writeLog } from '../logger.js'
import { getModelGatewaySettings } from '../settings/runtime-settings.js'
import { describeError } from '../../shared/error-text.js'

interface Backend {
  providerId: string
  modelId: string
  modelName: string
  url: string
  apiKey: string
  headers: Record<string, string>
}

interface Runtime {
  server: ReturnType<typeof createServer>
  sockets: Set<import('node:net').Socket>
  backend: Backend
  backendFingerprint: string
  settings: ModelGatewaySettings
  key: string
  host: string
  generation: number
}

/** 后端解析结果指纹：供应商端点/协议/模型/凭据/附加头任一变化都必须重建运行态；
 *  仅比 settings（enabled/providerId/modelId）会让改 Key 或停用供应商后的旧后端继续服务。 */
function backendFingerprint(backend: Backend): string {
  return createHash('sha256').update(JSON.stringify([
    backend.providerId,
    backend.modelId,
    backend.modelName,
    backend.url,
    backend.apiKey,
    backend.headers,
  ])).digest('hex')
}

let runtime: Runtime | null = null
let generation = 0
let convergeChain: Promise<unknown> = Promise.resolve()
let lastError = ''

function keyPath(userDataDir: string): string {
  return join(userDataDir, C().modelGateway.keyFileName)
}

async function ensureKey(userDataDir: string, rotate: boolean): Promise<string> {
  const path = keyPath(userDataDir)
  if (!rotate) {
    const existing = await readFile(path, 'utf8').then(value => value.trim(), () => '')
    if (existing) return existing
  }
  const key = randomBytes(C().modelGateway.keyBytes).toString('hex')
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  await writeFile(temporary, key, { encoding: 'utf8', mode: 0o600 })
  await rename(temporary, path)
  await chmod(path, 0o600).catch(error => writeLog('warn', 'model-gateway', `密钥文件权限设置失败：${describeError(error)}`))
  return key
}

function keyMatches(presented: string, expected: string): boolean {
  if (!presented || !expected) return false
  return timingSafeEqual(createHash('sha256').update(presented).digest(), createHash('sha256').update(expected).digest())
}

function presentedKey(request: IncomingMessage): string {
  const authorization = request.headers.authorization
  if (typeof authorization === 'string' && authorization.startsWith('Bearer ')) return authorization.slice(7).trim()
  const apiKey = request.headers['x-api-key']
  return typeof apiKey === 'string' ? apiKey.trim() : ''
}

export function lanIpv4AddressesOf(): string[] {
  const addresses = new Set<string>()
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      const address = entry.address
      if (entry.family !== 'IPv4' || /^127\./.test(address) || /^169\.254\./.test(address)) continue
      if (/^0\./.test(address) || /^224\./.test(address) || /^240\./.test(address)) continue
      addresses.add(address)
    }
  }
  return [...addresses].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
}

async function resolveBackend(settings: ModelGatewaySettings): Promise<Backend> {
  if (!settings.providerId || !settings.modelId) throw new Error(C().modelGateway.ui.modelRequired)
  const root = await requireWorkspaceRoot()
  const models = await readModelsFile(join(root, INKMIND_DIR, C().paths.modelsFile))
  const provider = models.providers.find(item => item.id === settings.providerId)
  if (!provider || provider.enabled === false || provider.catalog === true || typeof provider.baseUrl !== 'string') {
    throw new Error(C().modelGateway.ui.invalid)
  }
  const model = provider.models?.find(item => item.id === settings.modelId)
  if (!model) throw new Error(C().modelGateway.ui.invalid)
  const api = resolveModelApi(model.api, provider.api, supportedProtocols())
  if (api !== 'openai-completions') throw new Error(C().modelGateway.ui.modelHint)
  const baseUrl = validBaseUrl(provider.baseUrl, api)
  if (!baseUrl) throw new Error(C().modelGateway.ui.invalid)
  const apiKeys = await loadApiKeys(join(root, INKMIND_DIR))
  return {
    providerId: provider.id,
    modelId: model.id,
    modelName: (typeof model.label === 'string' && model.label) || (typeof model.name === 'string' && model.name) || model.id,
    url: chatCompletionsUrl(baseUrl, api),
    apiKey: apiKeys.get(provider.id) ?? '',
    headers: validHeaders(provider.headers),
  }
}

function validBaseUrl(value: string, api?: unknown): string {
  const normalized = normalizePiBaseUrl(value, api)
  if (!normalized) return ''
  try {
    const parsed = new URL(normalized)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? normalized : ''
  } catch {
    return ''
  }
}

function validHeaders(value: unknown): Record<string, string> {
  if (value === undefined) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(C().modelGateway.ui.invalid)
  const headers: Record<string, string> = {}
  for (const [name, headerValue] of Object.entries(value)) {
    if (typeof headerValue !== 'string' || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) || /[\r\n]/.test(headerValue)) {
      throw new Error(C().modelGateway.ui.invalid)
    }
    headers[name] = headerValue
  }
  return headers
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(body))
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > C().modelGateway.maxRequestBodyBytes) throw new Error('请求体超过大小上限')
    chunks.push(buffer)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  } catch {
    throw new Error('请求体必须是合法 JSON 对象')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('请求体必须是 JSON 对象')
  return parsed as Record<string, unknown>
}

const HOP_BY_HOP_HEADERS = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length'])
const INBOUND_BLOCKED_HEADERS = new Set([...HOP_BY_HOP_HEADERS, 'authorization', 'x-api-key', 'api-key', 'x-goog-api-key'])

function connectionHeaders(value: string | string[] | undefined): string[] {
  return (Array.isArray(value) ? value.join(',') : value ?? '').split(',').map(name => name.trim().toLowerCase()).filter(Boolean)
}

function upstreamHeaders(current: Runtime, request: IncomingMessage, body: string): Record<string, string> {
  const backendBlocked = new Set([...HOP_BY_HOP_HEADERS, ...connectionHeaders(current.backend.headers.connection)])
  const headers: Record<string, string> = Object.fromEntries(Object.entries(current.backend.headers).filter(([name]) => !backendBlocked.has(name.toLowerCase())))
  const inboundBlocked = new Set([
    ...INBOUND_BLOCKED_HEADERS,
    ...connectionHeaders(request.headers.connection),
    ...Object.keys(current.backend.headers).map(name => name.toLowerCase()),
  ])
  for (const [name, value] of Object.entries(request.headers)) {
    if (inboundBlocked.has(name.toLowerCase())) continue
    if (value !== undefined) headers[name.toLowerCase()] = Array.isArray(value) ? value.join(',') : value
  }
  delete headers['content-length']
  delete headers['transfer-encoding']
  headers['content-type'] = 'application/json'
  headers['content-length'] = String(Buffer.byteLength(body))
  if (current.backend.apiKey) headers.authorization = `Bearer ${current.backend.apiKey}`
  if (isOpenCodeHost(current.backend.url)) headers[OPENCODE_SESSION_HEADER] = stableOpenCodeSessionId(current.backend.providerId)
  return headers
}

function proxyChat(current: Runtime, request: IncomingMessage, response: ServerResponse, body: string): void {
  const target = new URL(current.backend.url)
  const send = target.protocol === 'https:' ? httpsRequest : httpRequest
  const upstream = send({
    hostname: target.hostname,
    port: target.port || (target.protocol === 'https:' ? 443 : 80),
    path: `${target.pathname}${target.search}`,
    method: 'POST',
    headers: upstreamHeaders(current, request, body),
  }, upstreamResponse => {
    const headers: Record<string, string> = {
      'content-type': upstreamResponse.headers['content-type'] ?? 'application/json',
      'cache-control': 'no-store',
    }
    if (upstreamResponse.headers['content-encoding']) headers['content-encoding'] = upstreamResponse.headers['content-encoding']
    response.writeHead(upstreamResponse.statusCode ?? 502, headers)
    upstreamResponse.on('error', error => {
      writeLog('error', 'model-gateway', `上游响应流失败：${describeError(error)}`)
      response.destroy()
    })
    upstreamResponse.pipe(response)
  })
  const timer = setTimeout(() => upstream.destroy(new Error('上游请求超时')), C().modelGateway.upstreamTimeoutMs)
  upstream.on('error', error => {
    clearTimeout(timer)
    writeLog('error', 'model-gateway', `上游请求失败：${describeError(error)}`)
    if (!response.headersSent) json(response, 502, { error: { message: C().modelGateway.ui.upstreamFailed, type: 'upstream_error' } })
    else response.destroy()
  })
  upstream.on('close', () => clearTimeout(timer))
  response.on('close', () => upstream.destroy(new Error('响应已关闭')))
  upstream.end(body)
}

async function handleRequest(current: Runtime, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const target = new URL(request.url ?? '/', 'http://localhost')
  if (request.method === 'GET' && target.pathname === '/health') {
    json(response, 200, { status: 'ok', model: current.backend.modelId })
    return
  }
  if (target.pathname !== '/v1' && !target.pathname.startsWith('/v1/')) {
    json(response, 404, { error: { message: 'Not Found', type: 'invalid_request_error' } })
    return
  }
  if (current.settings.requireAuth && !keyMatches(presentedKey(request), current.key)) {
    json(response, 401, { error: { message: 'Unauthorized', type: 'authentication_error' } })
    return
  }
  if (request.method === 'GET' && target.pathname === '/v1/models') {
    json(response, 200, { object: 'list', data: [{ id: current.backend.modelId, object: 'model', created: 0, owned_by: 'inkmind' }] })
    return
  }
  if (request.method !== 'POST' || target.pathname !== '/v1/chat/completions') {
    json(response, 404, { error: { message: 'Not Found', type: 'invalid_request_error' } })
    return
  }
  const body = await readJson(request)
  proxyChat(current, request, response, JSON.stringify({ ...body, model: current.backend.modelId }))
}

async function stopRuntime(): Promise<void> {
  generation++
  lastError = ''
  const current = runtime
  runtime = null
  if (!current) return
  for (const socket of current.sockets) socket.destroy()
  await new Promise<void>(resolve => {
    const timer = setTimeout(() => {
      current.server.closeAllConnections()
      resolve()
    }, C().modelGateway.shutdownTimeoutMs)
    current.server.close(() => {
      clearTimeout(timer)
      resolve()
    })
  })
  writeLog('info', 'model-gateway', '模型网关已停止，监听端口已释放')
}

async function startOnce(userDataDir: string, rotate: boolean): Promise<ModelGatewayState> {
  const settings = await getModelGatewaySettings()
  if (!settings.enabled) {
    await stopRuntime()
    return stateOf(settings, null, '')
  }
  let backend: Backend
  try {
    backend = await resolveBackend(settings)
  } catch (error) {
    await stopRuntime()
    lastError = describeError(error)
    return stateOf(settings, null, '', 'invalid')
  }
  await stopRuntime()
  try {
    const key = settings.requireAuth ? await ensureKey(userDataDir, rotate) : ''
    const currentGeneration = ++generation
    const server = createServer((request, response) => {
      const current = runtime
      if (!current) return
      void handleRequest(current, request, response).catch(error => {
        writeLog('error', 'model-gateway', `请求处理失败：${describeError(error)}`)
        if (!response.headersSent) json(response, 400, { error: { message: describeError(error), type: 'invalid_request_error' } })
        else response.destroy()
      })
    })
    const sockets = new Set<import('node:net').Socket>()
    server.on('connection', socket => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
    })
    server.on('error', error => writeLog('error', 'model-gateway', `服务运行错误：${describeError(error)}`))
    const host = settings.lan ? C().modelGateway.lanHost : C().modelGateway.host
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(settings.port, host, () => {
        server.off('error', reject)
        resolve()
      })
    })
    runtime = { server, sockets, backend, backendFingerprint: backendFingerprint(backend), settings, key, host, generation: currentGeneration }
    lastError = ''
    writeLog('info', 'model-gateway', `模型网关已启动 provider=${backend.providerId} model=${backend.modelId} address=${host}:${settings.port}`)
    return stateOf(settings, runtime, key)
  } catch (error) {
    await stopRuntime()
    lastError = describeError(error)
    writeLog('error', 'model-gateway', `模型网关启动失败：${lastError}`)
    return stateOf(settings, null, '', 'listen-failed')
  }
}

function sameSettings(a: ModelGatewaySettings, b: ModelGatewaySettings): boolean {
  return a.enabled === b.enabled && a.providerId === b.providerId && a.modelId === b.modelId
    && a.requireAuth === b.requireAuth && a.lan === b.lan && a.port === b.port
}

function stateOf(settings: ModelGatewaySettings, current: Runtime | null, key: string, forced?: ModelGatewayReason): ModelGatewayState {
  const host = settings.lan ? C().modelGateway.lanHost : C().modelGateway.host
  const publicHost = settings.lan ? C().modelGateway.host : host
  const reason = forced ?? (settings.enabled ? (current ? 'granted' : 'listen-failed') : 'disabled')
  return {
    settings,
    reason,
    online: current !== null,
    host,
    port: settings.port,
    endpoint: `http://${publicHost}:${settings.port}/v1`,
    lanEndpoints: settings.lan ? lanIpv4AddressesOf().map(address => `http://${address}:${settings.port}/v1`) : [],
    key,
    model: current ? { id: current.backend.modelId, name: current.backend.modelName } : null,
    error: lastError,
  }
}

export function applyModelGateway(userDataDir: string, rotate = false): Promise<ModelGatewayState> {
  const run = convergeChain.then(() => startOnce(userDataDir, rotate))
  convergeChain = run.catch(() => undefined)
  return run
}

export async function stopModelGateway(): Promise<void> {
  const run = convergeChain.then(stopRuntime)
  convergeChain = run.catch(() => undefined)
  await run
}

export async function rotateModelGatewayKey(userDataDir: string): Promise<ModelGatewayState> {
  return applyModelGateway(userDataDir, true)
}

export async function modelGatewayState(userDataDir: string): Promise<ModelGatewayState> {
  const settings = await getModelGatewaySettings()
  const current = runtime && sameSettings(runtime.settings, settings) ? runtime : null
  const key = current?.key ?? (settings.requireAuth ? await readFile(keyPath(userDataDir), 'utf8').then(value => value.trim(), () => '') : '')
  if (!settings.enabled) return stateOf(settings, null, key)
  if (!current) {
    try {
      await resolveBackend(settings)
      return stateOf(settings, null, key, lastError ? 'listen-failed' : 'inactive')
    } catch (error) {
      lastError = describeError(error)
      return stateOf(settings, null, key, 'invalid')
    }
  }
  // 后端现算核对：磁盘上的 models/auth 可能已改（本进程 IPC 之外的编辑或上一次重挂失败），
  // 不得继续对外声称 online 或代理使用已撤销的凭据。
  try {
    const fresh = await resolveBackend(settings)
    if (backendFingerprint(fresh) !== current.backendFingerprint) {
      return stateOf(settings, null, key, 'inactive')
    }
  } catch (error) {
    lastError = describeError(error)
    return stateOf(settings, null, key, 'invalid')
  }
  return stateOf(settings, current, key)
}

export async function modelGatewayOptions(): Promise<Array<{ providerId: string; providerName: string; modelId: string; modelName: string }>> {
  const root = await requireWorkspaceRoot()
  const models = await readModelsFile(join(root, INKMIND_DIR, C().paths.modelsFile))
  const supported = supportedProtocols()
  return models.providers.flatMap(provider => {
    if (typeof provider.id !== 'string' || !provider.id || provider.enabled === false || provider.catalog === true || typeof provider.baseUrl !== 'string') return []
    const providerBaseUrl = provider.baseUrl
    try {
      validHeaders(provider.headers)
    } catch {
      return []
    }
    return (provider.models ?? []).flatMap(model => {
      if (typeof model.id !== 'string' || !model.id) return []
      const api = resolveModelApi(model.api, provider.api, supported)
      const baseUrl = validBaseUrl(providerBaseUrl, api)
      if (api !== 'openai-completions' || !baseUrl) return []
      const modelName = (typeof model.label === 'string' && model.label) || (typeof model.name === 'string' && model.name) || model.id
      return [{ providerId: provider.id, providerName: (typeof provider.name === 'string' && provider.name) || provider.id, modelId: model.id, modelName }]
    })
  })
}
