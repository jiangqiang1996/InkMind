import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { rmWithRetry } from '../../../helpers/cleanup'
import type { ProviderEntry } from '../../../../src/main/fs/models-config.js'
import type { ModelGatewaySettings } from '../../../../src/shared/types/model-gateway.js'
import { OPENCODE_SESSION_HEADER, stableOpenCodeSessionId } from '../../../../src/shared/model-endpoint.js'

const h = vi.hoisted(() => ({
  root: '',
  settings: {
    enabled: true,
    providerId: 'provider',
    modelId: 'model',
    requireAuth: true,
    lan: false,
    port: 0,
  } as ModelGatewaySettings,
  providers: [] as ProviderEntry[],
  apiKeys: new Map<string, string>(),
  failRoot: false,
  failSettings: false,
  failChmod: false,
  failLog: false,
  openCode: false,
  captureGatewayServer: false,
  gatewayServer: null as import('node:http').Server | null,
  gatewayHandler: null as ((request: IncomingMessage, response: ServerResponse) => void) | null,
  writeLog: vi.fn(),
}))

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    chmod: async (...args: Parameters<typeof actual.chmod>) => {
      if (h.failChmod) throw new Error('chmod failed')
      return actual.chmod(...args)
    },
  }
})

vi.mock('node:http', async importOriginal => {
  const actual = await importOriginal<typeof import('node:http')>()
  return {
    ...actual,
    createServer: (...args: Parameters<typeof actual.createServer>) => {
      const server = actual.createServer(...args)
      if (h.captureGatewayServer) {
        h.gatewayServer = server
        h.gatewayHandler = args[0] as (request: IncomingMessage, response: ServerResponse) => void
      }
      return server
    },
  }
})

vi.mock('node:os', async importOriginal => {
  const actual = await importOriginal<typeof import('node:os')>()
  return {
    ...actual,
    networkInterfaces: () => ({
      lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
      link: [{ address: '169.254.1.2', family: 'IPv4', internal: false }],
      zero: [{ address: '0.0.0.1', family: 'IPv4', internal: false }],
      multicast: [{ address: '224.0.0.1', family: 'IPv4', internal: false }],
      reserved: [{ address: '240.0.0.1', family: 'IPv4', internal: false }],
      v6: [{ address: '::1', family: 'IPv6', internal: true }],
      eth0: [
        { address: '192.168.1.10', family: 'IPv4', internal: false },
        { address: '10.0.0.2', family: 'IPv4', internal: false },
      ],
      empty: undefined,
    }),
  }
})

vi.mock('@deepseek-ai/dsh-llm-pi-ai', () => ({
  supportedProtocols: () => ['openai-completions', 'openai-responses', 'anthropic-messages'],
}))

vi.mock('../../../../src/shared/model-endpoint.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../../src/shared/model-endpoint.js')>()
  return { ...actual, isOpenCodeHost: () => h.openCode }
})

vi.mock('../../../../src/main/fs/models-config.js', () => ({
  readModelsFile: vi.fn(async () => ({ providers: h.providers })),
}))

vi.mock('../../../../src/main/fs/local-credentials.js', () => ({
  loadApiKeys: vi.fn(async () => h.apiKeys),
}))

vi.mock('../../../../src/main/ipc/workspace-dir.js', () => ({
  requireWorkspaceRoot: vi.fn(async () => {
    if (h.failRoot) throw new Error('工作空间未初始化')
    return h.root
  }),
}))

vi.mock('../../../../src/main/settings/runtime-settings.js', () => ({
  getModelGatewaySettings: vi.fn(async () => {
    if (h.failSettings) throw new Error('settings read failed')
    return { ...h.settings }
  }),
}))

vi.mock('../../../../src/main/logger.js', () => ({
  writeLog: (...args: unknown[]) => {
    if (h.failLog) throw new Error('log failed')
    return h.writeLog(...args)
  },
}))

import {
  applyModelGateway,
  lanIpv4AddressesOf,
  modelGatewayOptions,
  modelGatewayState,
  rotateModelGatewayKey,
  stopModelGateway,
} from '../../../../src/main/agent/model-gateway.js'
import { C, setAppConstants } from '@shared/app-config'
import type { AppConstants } from '@shared/app-constants'

const factoryConstants = JSON.parse(JSON.stringify(C())) as AppConstants
let userDataDir = ''
let gatewayPort = 0
let upstreamUrl = ''
let upstream: ReturnType<typeof createServer>
let upstreamHandler: (request: IncomingMessage, response: ServerResponse) => void
let upstreamRequests: Array<{ url: string; headers: IncomingMessage['headers']; body: string }> = []

async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))
  const port = (probe.address() as { port: number }).port
  await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()))
  return port
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8')
}

function endpoint(path: string): string {
  return `http://127.0.0.1:${gatewayPort}${path}`
}

function postRaw(path: string, headers: Record<string, string>, body: string): Promise<{ status: number; headers: IncomingMessage['headers']; body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(endpoint(path), { method: 'POST', headers }, response => {
      let text = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { text += chunk })
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: text }))
    })
    request.on('error', reject)
    request.end(body)
  })
}

async function start(): Promise<Awaited<ReturnType<typeof applyModelGateway>>> {
  const state = await applyModelGateway(userDataDir)
  expect(state.online, state.error).toBe(true)
  return state
}

beforeEach(async () => {
  setAppConstants(factoryConstants)
  h.root = await mkdtemp(join(tmpdir(), 'inkmind-gateway-ws-'))
  userDataDir = await mkdtemp(join(tmpdir(), 'inkmind-gateway-user-'))
  gatewayPort = await freePort()
  h.settings = { enabled: true, providerId: 'provider', modelId: 'model', requireAuth: true, lan: false, port: gatewayPort }
  h.apiKeys = new Map([['provider', 'provider-secret']])
  h.failRoot = false
  h.failSettings = false
  h.failChmod = false
  h.failLog = false
  h.openCode = false
  h.captureGatewayServer = false
  h.gatewayServer = null
  h.gatewayHandler = null
  h.writeLog.mockClear()
  upstreamRequests = []
  upstreamHandler = (_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: {"ok":true}\n\ndata: [DONE]\n\n')
  }
  upstream = createServer((request, response) => {
    void readBody(request).then(body => {
      upstreamRequests.push({ url: request.url ?? '', headers: request.headers, body })
      upstreamHandler(request, response)
    })
  })
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`
  h.providers = [{
    id: 'provider',
    name: 'Provider',
    baseUrl: upstreamUrl,
    api: 'openai-completions',
    models: [{ id: 'model', label: 'Model' }],
    headers: { 'x-custom': 'configured', 'x-api-key': 'provider-header-key', connection: 'keep-alive' },
  }]
})

afterEach(async () => {
  await stopModelGateway()
  await new Promise<void>(resolve => upstream.close(() => resolve()))
  setAppConstants(factoryConstants)
  await rmWithRetry(h.root)
  await rmWithRetry(userDataDir)
})

describe('模型网关生命周期', () => {
  it('启用即启动监听且健康检查可用', async () => {
    const state = await start()
    expect(state).toMatchObject({ online: true, reason: 'granted' })
    expect((await fetch(endpoint('/health'))).status).toBe(200)
  })

  it('停用不创建密钥；重复停机幂等并释放端口', async () => {
    h.settings.enabled = false
    expect(await applyModelGateway(userDataDir)).toMatchObject({ online: false, reason: 'disabled' })
    await expect(readFile(join(userDataDir, C().modelGateway.keyFileName))).rejects.toThrow()
    await stopModelGateway()
    await stopModelGateway()

    h.settings.enabled = true
    await start()
    await stopModelGateway()
    const replacement = createServer()
    await new Promise<void>((resolve, reject) => {
      replacement.once('error', reject)
      replacement.listen(gatewayPort, '127.0.0.1', resolve)
    })
    await new Promise<void>(resolve => replacement.close(() => resolve()))
  })

  it('端口被占用时报告监听失败且不残留在线态', async () => {
    const blocker = createServer()
    await new Promise<void>(resolve => blocker.listen(gatewayPort, '127.0.0.1', resolve))
    try {
      const state = await applyModelGateway(userDataDir)
      expect(state).toMatchObject({ online: false, reason: 'listen-failed' })
      expect(state.error).not.toBe('')
      expect(await modelGatewayState(userDataDir)).toMatchObject({ online: false, reason: 'listen-failed' })
    } finally {
      await new Promise<void>(resolve => blocker.close(() => resolve()))
    }
  })

  it('状态查询区分未应用、损坏配置和当前运行态', async () => {
    expect(await modelGatewayState(userDataDir)).toMatchObject({ online: false, reason: 'inactive', key: '' })
    await start()
    expect(await modelGatewayState(userDataDir)).toMatchObject({ online: true, reason: 'granted', model: { id: 'model', name: 'Model' } })

    h.settings.port = await freePort()
    expect(await modelGatewayState(userDataDir)).toMatchObject({ online: false, reason: 'inactive' })
    h.providers[0]!.models = []
    expect(await modelGatewayState(userDataDir)).toMatchObject({ online: false, reason: 'invalid' })
  })

  it('运行中磁盘后端指纹变化或现算配置失效：状态查询不伪报 online', async () => {
    await start()
    // 配置本身未变（sameSettings 命中运行态），但磁盘供应商后端指纹已变化：返回 inactive
    h.providers[0]!.baseUrl = 'https://changed.example/v1'
    expect(await modelGatewayState(userDataDir)).toMatchObject({ online: false, reason: 'inactive' })
    // 现算解析抛错（模型被删）：落 lastError 并返回 invalid
    h.providers[0]!.models = []
    const invalid = await modelGatewayState(userDataDir)
    expect(invalid).toMatchObject({ online: false, reason: 'invalid' })
    expect(invalid.error).not.toBe('')
  })

  it('配置变化后再次应用替换旧运行时', async () => {
    const first = await start()
    h.settings.port = await freePort()
    const second = await applyModelGateway(userDataDir)
    expect(second.port).not.toBe(first.port)
    await expect(fetch(endpoint('/health'))).rejects.toThrow()
    expect((await fetch(`http://127.0.0.1:${second.port}/health`)).status).toBe(200)
  })

  it('局域网地址过滤回环、链路本地、保留地址并稳定排序', () => {
    expect(lanIpv4AddressesOf()).toEqual(['10.0.0.2', '192.168.1.10'])
  })

  it('局域网模式返回全部可访问端点且仍可通过回环健康检查', async () => {
    h.settings.lan = true
    const state = await start()
    expect(state.host).toBe(C().modelGateway.lanHost)
    expect(state.endpoint).toBe(`http://${C().modelGateway.host}:${gatewayPort}/v1`)
    expect(state.lanEndpoints).toEqual(['10.0.0.2', '192.168.1.10'].map(address => `http://${address}:${gatewayPort}/v1`))
    expect((await fetch(endpoint('/health'))).status).toBe(200)
  })

  it('停用后状态查询直接回报 disabled（不解析供应商与模型）', async () => {
    h.settings.enabled = false
    expect(await modelGatewayState(userDataDir)).toMatchObject({ online: false, reason: 'disabled', key: '' })
  })

  it('密钥权限设置失败只留痕，不阻断网关启动', async () => {
    h.failChmod = true
    expect((await start()).online).toBe(true)
    expect(h.writeLog).toHaveBeenCalledWith('warn', 'model-gateway', expect.stringContaining('chmod failed'))
  })

  it('设置读取失败后串行链仍可恢复', async () => {
    h.failSettings = true
    await expect(applyModelGateway(userDataDir)).rejects.toThrow('settings read failed')
    h.failSettings = false
    expect((await start()).online).toBe(true)
  })

  it('停机失败后串行链仍可恢复', async () => {
    await start()
    h.failLog = true
    await expect(stopModelGateway()).rejects.toThrow('log failed')
    h.failLog = false
    await expect(stopModelGateway()).resolves.toBeUndefined()
  })

  it('停机超时兜底强制关闭连接并释放监听', async () => {
    h.captureGatewayServer = true
    await start()
    const server = h.gatewayServer!
    const originalClose = server.close.bind(server)
    const closeSpy = vi.spyOn(server, 'close').mockImplementation(() => server)
    const patched = JSON.parse(JSON.stringify(C())) as AppConstants
    patched.modelGateway.shutdownTimeoutMs = 5
    setAppConstants(patched)
    try {
      await stopModelGateway()
      expect(closeSpy).toHaveBeenCalled()
    } finally {
      closeSpy.mockRestore()
      await new Promise<void>((resolve, reject) => originalClose(error => error ? reject(error) : resolve()))
    }
  })

  it('停机后迟到的服务回调直接丢弃', async () => {
    h.captureGatewayServer = true
    await start()
    const handler = h.gatewayHandler!
    await stopModelGateway()
    expect(() => handler({} as IncomingMessage, {} as ServerResponse)).not.toThrow()
  })
})

describe('模型网关认证与 OpenAI 兼容协议', () => {
  it('健康检查公开；模型清单与对话要求 Bearer 或 x-api-key', async () => {
    const state = await start()
    expect((await fetch(endpoint('/health'))).status).toBe(200)
    expect((await fetch(endpoint('/v1/models'))).status).toBe(401)
    expect((await fetch(endpoint('/v1/models'), { headers: { authorization: `Bearer ${state.key}` } })).status).toBe(200)
    const models = await fetch(endpoint('/v1/models'), { headers: { 'x-api-key': state.key } }).then(response => response.json())
    expect(models).toMatchObject({ object: 'list', data: [{ id: 'model', object: 'model', created: 0, owned_by: 'inkmind' }] })
    expect((await fetch(endpoint('/v1/models'), { headers: { authorization: 'Bearer wrong' } })).status).toBe(401)
  })

  it('轮换密钥原子替换且旧密钥立即失效', async () => {
    const first = await start()
    const keyPath = join(userDataDir, C().modelGateway.keyFileName)
    expect(await readFile(keyPath, 'utf8')).toBe(first.key)
    if (process.platform !== 'win32') expect((await stat(keyPath)).mode & 0o777).toBe(0o600)

    const second = await rotateModelGatewayKey(userDataDir)
    expect(second.key).not.toBe(first.key)
    expect(await readFile(keyPath, 'utf8')).toBe(second.key)
    expect((await fetch(endpoint('/v1/models'), { headers: { authorization: `Bearer ${first.key}` } })).status).toBe(401)
    expect((await fetch(endpoint('/v1/models'), { headers: { authorization: `Bearer ${second.key}` } })).status).toBe(200)
  })

  it('再次启动复用现有密钥', async () => {
    const first = await start()
    const second = await applyModelGateway(userDataDir)
    expect(second.key).toBe(first.key)
  })

  it('关闭认证后无需密钥且不生成密钥文件', async () => {
    h.settings.requireAuth = false
    const state = await start()
    expect(state.key).toBe('')
    expect((await fetch(endpoint('/v1/models'))).status).toBe(200)
    await expect(readFile(join(userDataDir, C().modelGateway.keyFileName))).rejects.toThrow()
  })

  it('仅开放三个端点，其余路径与方法均返回 404', async () => {
    const state = await start()
    const headers = { authorization: `Bearer ${state.key}` }
    for (const [path, init] of [
      ['/', {}],
      ['/v1/embeddings', { method: 'POST', headers, body: '{}' }],
      ['/v1/models', { method: 'POST', headers, body: '{}' }],
      ['/v1/chat/completions', { method: 'GET', headers }],
    ] as const) {
      expect((await fetch(endpoint(path), init)).status).toBe(404)
    }
  })

  it('强制覆盖模型、剥离外部凭据与 hop-by-hop 头并保留供应商自定义认证头', async () => {
    const state = await start()
    const response = await postRaw('/v1/chat/completions', {
      authorization: `Bearer ${state.key}`,
      'content-type': 'application/json',
      'x-api-key': 'external-secret',
      'api-key': 'external-api-secret',
      'x-goog-api-key': 'external-google-secret',
      'x-custom': 'client-override',
      'x-request': 'inbound',
      connection: 'x-sensitive-hop',
      'x-sensitive-hop': 'must-not-pass',
    }, JSON.stringify({ model: 'attacker-model', messages: [{ role: 'user', content: 'hello' }], stream: true }))
    expect(response.status).toBe(200)
    expect(response.headers['content-type']).toBe('text/event-stream')
    expect(response.body).toBe('data: {"ok":true}\n\ndata: [DONE]\n\n')
    expect(upstreamRequests).toHaveLength(1)
    const forwarded = upstreamRequests[0]!
    expect(forwarded.url).toBe('/v1/chat/completions')
    expect(JSON.parse(forwarded.body)).toMatchObject({ model: 'model', messages: [{ role: 'user', content: 'hello' }], stream: true })
    expect(forwarded.headers.authorization).toBe('Bearer provider-secret')
    expect(forwarded.headers['x-api-key']).toBe('provider-header-key')
    expect(forwarded.headers['api-key']).toBeUndefined()
    expect(forwarded.headers['x-goog-api-key']).toBeUndefined()
    expect(forwarded.headers['x-custom']).toBe('configured')
    expect(forwarded.headers['x-request']).toBe('inbound')
    expect(forwarded.headers['x-sensitive-hop']).toBeUndefined()
    expect(forwarded.headers['content-length']).toBe(String(Buffer.byteLength(forwarded.body)))
  })

  it('无供应商密钥时删除入站授权头，不伪造认证', async () => {
    h.apiKeys.clear()
    h.providers[0]!.headers = { 'x-custom': 'configured' }
    const state = await start()
    await fetch(endpoint('/v1/chat/completions'), {
      method: 'POST',
      headers: { authorization: `Bearer ${state.key}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(upstreamRequests[0]!.headers.authorization).toBeUndefined()
  })

  it('无独立密钥时保留供应商自定义授权头且不透传客户端网关令牌', async () => {
    h.apiKeys.clear()
    h.providers[0]!.headers = { authorization: 'Bearer provider-header-secret' }
    const state = await start()
    const response = await postRaw('/v1/chat/completions', {
      authorization: `Bearer ${state.key}`,
      'content-type': 'application/json',
    }, '{}')
    expect(response.status).toBe(200)
    expect(upstreamRequests[0]!.headers.authorization).toBe('Bearer provider-header-secret')
  })

  it('上游 gzip 响应保留编码头并由客户端正确解压', async () => {
    const payload = JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: '压缩回复' }, finish_reason: 'stop' }] })
    const compressed = gzipSync(payload)
    upstreamHandler = (_request, response) => {
      response.writeHead(200, {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        'content-length': String(compressed.length),
      })
      response.end(compressed)
    }
    const state = await start()
    const response = await fetch(endpoint('/v1/chat/completions'), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${state.key}`,
        'content-type': 'application/json',
        'accept-encoding': 'gzip',
      },
      body: '{}',
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-encoding')).toBe('gzip')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual(JSON.parse(payload))
  })

  it('上游状态码与内容类型原样回传', async () => {
    const state = await start()
    upstreamHandler = (_request, response) => {
      response.writeHead(429, { 'content-type': 'application/problem+json' })
      response.end('{"error":"rate limited"}')
    }
    const response = await fetch(endpoint('/v1/chat/completions'), {
      method: 'POST',
      headers: { authorization: `Bearer ${state.key}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(response.status).toBe(429)
    expect(response.headers.get('content-type')).toBe('application/problem+json')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.text()).toBe('{"error":"rate limited"}')
  })

  it('OpenCode 上游自动携带稳定会话头', async () => {
    h.openCode = true
    const state = await start()
    await fetch(endpoint('/v1/chat/completions'), {
      method: 'POST',
      headers: { authorization: `Bearer ${state.key}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(upstreamRequests[0]!.headers[OPENCODE_SESSION_HEADER]).toBe(stableOpenCodeSessionId('provider'))
  })

  it('上游响应流中途失败时销毁客户端连接并留痕', async () => {
    const state = await start()
    upstreamHandler = (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('data: partial\n\n')
      setTimeout(() => response.destroy(), 10)
    }
    const response = await fetch(endpoint('/v1/chat/completions'), {
      method: 'POST',
      headers: { authorization: `Bearer ${state.key}`, 'content-type': 'application/json' },
      body: '{}',
    })
    await expect(response.text()).rejects.toThrow()
    expect(h.writeLog).toHaveBeenCalledWith('error', 'model-gateway', expect.stringContaining('上游响应流失败'))
  })

  it('上游响应头已发送后超时仍销毁客户端连接', async () => {
    const state = await start()
    upstreamHandler = (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.flushHeaders()
    }
    const patched = JSON.parse(JSON.stringify(C())) as AppConstants
    patched.modelGateway.upstreamTimeoutMs = 30
    setAppConstants(patched)
    await expect(fetch(endpoint('/v1/chat/completions'), {
      method: 'POST',
      headers: { authorization: `Bearer ${state.key}`, 'content-type': 'application/json' },
      body: '{}',
    })).rejects.toThrow()
    expect(h.writeLog).toHaveBeenCalledWith('error', 'model-gateway', expect.stringContaining('上游请求失败'))
  })

  it('请求处理在响应头发送后异常时销毁连接', async () => {
    h.captureGatewayServer = true
    await start()
    const destroy = vi.fn()
    const response = {
      headersSent: false,
      writeHead: () => {
        Object.defineProperty(response, 'headersSent', { value: true, configurable: true })
        throw new Error('response failed')
      },
      destroy,
    } as unknown as ServerResponse
    h.gatewayHandler!({ method: 'GET', url: '/health', headers: {} } as IncomingMessage, response)
    await vi.waitFor(() => expect(destroy).toHaveBeenCalled())
  })

  it('非法 JSON、非对象 JSON 与超大请求体返回中文 400', async () => {
    const state = await start()
    const headers = { authorization: `Bearer ${state.key}`, 'content-type': 'application/json' }
    for (const body of ['{', '[]', 'null']) {
      const response = await fetch(endpoint('/v1/chat/completions'), { method: 'POST', headers, body })
      expect(response.status).toBe(400)
      expect((await response.json()).error.message).toContain('JSON')
    }
    const patched = JSON.parse(JSON.stringify(C())) as AppConstants
    patched.modelGateway.maxRequestBodyBytes = 8
    setAppConstants(patched)
    const response = await fetch(endpoint('/v1/chat/completions'), { method: 'POST', headers, body: '{"text":"too large"}' })
    expect(response.status).toBe(400)
    expect((await response.json()).error.message).toBe('请求体超过大小上限')
  })

  it('上游连接失败返回 502；超时同样收口', async () => {
    const state = await start()
    upstreamHandler = (_request, response) => response.destroy()
    let response = await fetch(endpoint('/v1/chat/completions'), {
      method: 'POST', headers: { authorization: `Bearer ${state.key}`, 'content-type': 'application/json' }, body: '{}',
    })
    expect(response.status).toBe(502)
    expect(await response.json()).toMatchObject({ error: { message: C().modelGateway.ui.upstreamFailed, type: 'upstream_error' } })

    upstreamHandler = () => undefined
    const patched = JSON.parse(JSON.stringify(C())) as AppConstants
    patched.modelGateway.upstreamTimeoutMs = 30
    setAppConstants(patched)
    response = await fetch(endpoint('/v1/chat/completions'), {
      method: 'POST', headers: { authorization: `Bearer ${state.key}`, 'content-type': 'application/json' }, body: '{}',
    })
    expect(response.status).toBe(502)
  })

  it('客户端中断会销毁上游请求', async () => {
    const state = await start()
    let upstreamClosed = false
    upstreamHandler = (_request, response) => {
      response.on('close', () => { upstreamClosed = true })
    }
    const body = '{}'
    const request = httpRequest(endpoint('/v1/chat/completions'), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${state.key}`,
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(body)),
      },
    })
    request.on('error', () => undefined)
    request.write(body)
    await vi.waitFor(() => expect(upstreamRequests).toHaveLength(1))
    request.destroy()
    await vi.waitFor(() => expect(upstreamClosed).toBe(true))
  })
})

describe('模型网关配置边界', () => {
  const invalidCases: Array<[string, (provider: ProviderEntry) => void, string]> = [
    ['缺少供应商', () => { h.providers = [] }, C().modelGateway.ui.invalid],
    ['停用供应商', provider => { provider.enabled = false }, C().modelGateway.ui.invalid],
    ['目录供应商', provider => { provider.catalog = true }, C().modelGateway.ui.invalid],
    ['缺少模型', provider => { provider.models = [] }, C().modelGateway.ui.invalid],
    ['非 OpenAI 协议', provider => { provider.api = 'anthropic-messages' }, C().modelGateway.ui.modelHint],
    ['非法 URL', provider => { provider.baseUrl = 'ftp://example.test/v1' }, C().modelGateway.ui.invalid],
    ['无法解析的 URL', provider => { provider.baseUrl = 'not a url' }, C().modelGateway.ui.invalid],
    ['空 baseUrl', provider => { provider.baseUrl = '   ' }, C().modelGateway.ui.invalid],
    ['缺少 baseUrl', provider => { provider.baseUrl = undefined }, C().modelGateway.ui.invalid],
    ['非法头容器', provider => { provider.headers = [] as unknown as Record<string, string> }, C().modelGateway.ui.invalid],
    ['非法头名', provider => { provider.headers = { 'bad name': 'value' } }, C().modelGateway.ui.invalid],
    ['请求头换行', provider => { provider.headers = { 'x-test': 'a\r\nb' } }, C().modelGateway.ui.invalid],
  ]
  it.each(invalidCases)('%s时拒绝启动', async (_label, mutate, message) => {
    mutate(h.providers[0]!)
    expect(await applyModelGateway(userDataDir)).toMatchObject({ online: false, reason: 'invalid', error: message })
  })

  it('未选择模型时给出可操作提示', async () => {
    h.settings.modelId = ''
    expect(await applyModelGateway(userDataDir)).toMatchObject({ online: false, reason: 'invalid', error: C().modelGateway.ui.modelRequired })
  })

  it('候选模型过滤停用、目录、非法地址、非兼容协议与空模型 id', async () => {
    h.providers.push(
      { id: 'disabled', baseUrl: upstreamUrl, enabled: false, models: [{ id: 'x' }] },
      { id: 'catalog', baseUrl: upstreamUrl, catalog: true, models: [{ id: 'x' }] },
      { id: 'bad-url', baseUrl: 'not a url', models: [{ id: 'x' }] },
      { id: 'anthropic', baseUrl: upstreamUrl, api: 'anthropic-messages', models: [{ id: 'x' }] },
      { id: 'empty', baseUrl: upstreamUrl, models: [{ id: '' }] },
      { id: 'other', name: 'Other', baseUrl: upstreamUrl, models: [{ id: 'other-model', name: 'Other Model' }] },
    )
    expect(await modelGatewayOptions()).toEqual([
      { providerId: 'provider', providerName: 'Provider', modelId: 'model', modelName: 'Model' },
      { providerId: 'other', providerName: 'Other', modelId: 'other-model', modelName: 'Other Model' },
    ])
  })

  it('候选与运行按模型覆盖协议归一 baseUrl', async () => {
    h.providers[0]!.api = 'anthropic-messages'
    h.providers[0]!.baseUrl = `${upstreamUrl}/messages`
    h.providers[0]!.models = [{ id: 'model', api: 'openai-completions', label: 'Model' }]
    expect(await modelGatewayOptions()).toEqual([
      { providerId: 'provider', providerName: 'Provider', modelId: 'model', modelName: 'Model' },
    ])

    const state = await start()
    await fetch(endpoint('/v1/chat/completions'), {
      method: 'POST',
      headers: { authorization: `Bearer ${state.key}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(upstreamRequests[0]!.url).toBe('/v1/messages/chat/completions')
  })

  it('供应商请求头键值损坏时不进入候选面', async () => {
    h.providers[0]!.headers = { good: 'value', bad: 1 } as unknown as Record<string, string>
    expect(await modelGatewayOptions()).toEqual([])
    const state = await applyModelGateway(userDataDir)
    expect(state).toMatchObject({ online: false, reason: 'invalid' })
  })

  it('未配置供应商请求头时按空对象启动', async () => {
    h.providers[0]!.headers = undefined
    expect((await start()).online).toBe(true)
  })

  it('工作空间读取失败按配置无效收口且不抛出', async () => {
    h.failRoot = true
    const state = await applyModelGateway(userDataDir)
    expect(state).toMatchObject({ online: false, reason: 'invalid', error: '工作空间未初始化' })
  })
})
