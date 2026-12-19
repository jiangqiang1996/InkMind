/**
 * 图像产物 URL 归一器生产下载路径单测（src/main/image/openai-image-fetch.ts）：
 * - 域名先经 DNS 解析校验公网地址（空结果/私网混合拒绝），再钉死该地址发起 HTTP(S) 请求；
 * - 非 200、声明超限、流式超限、响应错误、请求超时/错误/中止、初始已中止全部拒绝；
 * - 成功把响应体拼成 base64，并正确清理 AbortSignal 监听。
 * 用 mock 替换 node:dns/promises lookup 与 node:http/https request，确定性覆盖各分支。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { C } from '../../../src/shared/app-config.js'

interface FakeResponse {
  statusCode: number
  headers: Record<string, string>
  resume: ReturnType<typeof vi.fn>
  destroy: ReturnType<typeof vi.fn>
  on: (event: string, cb: (...args: unknown[]) => void) => FakeResponse
  emit: (event: string, ...args: unknown[]) => void
}

function makeFakeResponse(statusCode = 200, headers: Record<string, string> = {}): FakeResponse {
  const handlers = new Map<string, Array<(...args: unknown[]) => void>>()
  const response: FakeResponse = {
    statusCode,
    headers,
    resume: vi.fn(),
    destroy: vi.fn(),
    on: (event, cb) => {
      const list = handlers.get(event) ?? []
      list.push(cb)
      handlers.set(event, list)
      return response
    },
    emit: (event, ...args) => {
      for (const cb of [...(handlers.get(event) ?? [])]) cb(...args)
    },
  }
  return response
}

const h = vi.hoisted(() => {
  interface RequestHandle {
    options: Record<string, unknown>
    callback: (response: unknown) => void
    request: {
      handlers: Map<string, Array<(...args: unknown[]) => void>>
      on: (event: string, cb: (...args: unknown[]) => void) => unknown
      emit: (event: string, ...args: unknown[]) => void
      end: ReturnType<typeof vi.fn>
      destroy: (error?: Error) => void
    }
  }
  const requests: RequestHandle[] = []
  const makeRequest = (options: Record<string, unknown>, callback: (response: unknown) => void) => {
    const handlers = new Map<string, Array<(...args: unknown[]) => void>>()
    const emit = (event: string, ...args: unknown[]): void => {
      for (const cb of [...(handlers.get(event) ?? [])]) cb(...args)
    }
    const request = {
      handlers,
      on: (event: string, cb: (...args: unknown[]) => void) => {
        const list = handlers.get(event) ?? []
        list.push(cb)
        handlers.set(event, list)
        return request
      },
      emit,
      end: vi.fn(),
      destroy: (error?: Error) => {
        if (error) emit('error', error)
        emit('close')
      },
    }
    requests.push({ options, callback, request })
    return request
  }
  return { requests, makeRequest, lookup: vi.fn() }
})

vi.mock('node:dns/promises', () => ({ lookup: h.lookup }))
vi.mock('node:http', async importOriginal => {
  const actual = await importOriginal<typeof import('node:http')>()
  return { ...actual, request: h.makeRequest }
})
vi.mock('node:https', async importOriginal => {
  const actual = await importOriginal<typeof import('node:https')>()
  return { ...actual, request: h.makeRequest }
})

import { createOpenAiImageFetch } from '../../../src/main/image/openai-image-fetch.js'

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47])

function gatewayFetch(url: string): typeof fetch {
  return vi.fn(async () => new Response(
    JSON.stringify({ created: 1, data: [{ url }] }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )) as unknown as typeof fetch
}

async function startDownload(url: string, init?: RequestInit): Promise<{ pending: Promise<Response> }> {
  const wrapped = createOpenAiImageFetch(gatewayFetch(url))
  const pending = wrapped('https://gateway.example/v1/images/generations', { method: 'POST', ...init })
  await vi.waitFor(() => expect(h.requests.length).toBeGreaterThan(0))
  return { pending }
}

beforeEach(() => {
  h.requests.length = 0
  h.lookup.mockReset()
  h.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4, ttl: 300 }])
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('createOpenAiImageFetch 生产下载（pinned lookup）', () => {
  it('域名解析到公网地址：钉死解析结果发起请求，成功响应拼 base64；回调返回指定 family', async () => {
    const { pending } = await startDownload('https://cdn.example.com/img/a.png?x=1')
    expect(h.lookup).toHaveBeenCalledWith('cdn.example.com', { all: true, verbatim: true })
    const handle = h.requests[0]!
    expect(handle.options).toMatchObject({
      hostname: 'cdn.example.com',
      port: 443,
      path: '/img/a.png?x=1',
      method: 'GET',
      timeout: C().imageGeneration.timeoutMs,
      headers: { Host: 'cdn.example.com', Accept: 'image/*,*/*;q=0.8' },
    })
    const lookupFn = handle.options.lookup as (host: string, options: unknown, cb: (...args: unknown[]) => void) => void
    const cb = vi.fn()
    lookupFn('other-host', {}, cb)
    expect(cb).toHaveBeenCalledWith(null, '93.184.216.34', 4)
    const allCb = vi.fn()
    lookupFn('other-host', { all: true }, allCb)
    expect(allCb).toHaveBeenCalledWith(null, [{ address: '93.184.216.34', family: 4 }])

    const response = makeFakeResponse(200, {})
    handle.callback(response)
    response.emit('data', Buffer.from(png))
    response.emit('end')
    const result = await pending
    const payload = await result.json() as { data: Array<{ b64_json: string }> }
    expect(Buffer.from(payload.data[0]!.b64_json, 'base64')).toEqual(Buffer.from(png))
  })

  it('http 协议回落 80 端口；IPv6 公网解析结果 family=6 透传', async () => {
    h.lookup.mockResolvedValueOnce([{ address: '2606:2800:220:1:248:1893:25c8:1946', family: 6, ttl: 300 }])
    const { pending } = await startDownload('http://cdn.example.com:8080/a.png')
    const options = h.requests[0]!.options
    expect(options.port).toBe('8080')
    const lookupFn = options.lookup as (host: string, options: unknown, cb: (err: null, address: string, family: number) => void) => void
    const cb = vi.fn()
    lookupFn('cdn.example.com', {}, cb)
    expect(cb).toHaveBeenCalledWith(null, '2606:2800:220:1:248:1893:25c8:1946', 6)
    const response = makeFakeResponse(200, {})
    h.requests[0]!.callback(response)
    response.emit('data', Buffer.from(png))
    response.emit('end')
    await expect(pending).resolves.toBeInstanceOf(Response)
  })

  it('DNS 空结果或任一私网地址（含 IPv6）拒绝下载', async () => {
    for (const records of [
      [],
      [{ address: '10.0.0.1', family: 4, ttl: 300 }],
      [{ address: '93.184.216.34', family: 4, ttl: 300 }, { address: '2001:db8::1', family: 6, ttl: 300 }],
    ]) {
      h.requests.length = 0
      h.lookup.mockResolvedValueOnce(records)
      const wrapped = createOpenAiImageFetch(gatewayFetch('https://cdn.example.com/a.png'))
      await expect(wrapped('https://gateway.example/v1/images/generations', { method: 'POST' }))
        .rejects.toThrow('解析到内网或本机地址')
      expect(h.requests).toHaveLength(0)
    }
  })

  it('响应非 200：resume 丢弃响应体并拒绝', async () => {
    const { pending } = await startDownload('https://cdn.example.com/a.png')
    const response = makeFakeResponse(302, {})
    h.requests[0]!.callback(response)
    await expect(pending).rejects.toThrow('HTTP 302')
    expect(response.resume).toHaveBeenCalled()
  })

  it('响应声明 content-length 超限：destroy 并拒绝', async () => {
    const { pending } = await startDownload('https://cdn.example.com/a.png')
    const response = makeFakeResponse(200, { 'content-length': String(C().limits.externalPickMaxFileSize + 1) })
    h.requests[0]!.callback(response)
    await expect(pending).rejects.toThrow('大小上限')
    expect(response.destroy).toHaveBeenCalled()
  })

  it('流式累计超限、响应 error 事件均拒绝', async () => {
    const { pending } = await startDownload('https://cdn.example.com/a.png')
    const response = makeFakeResponse(200, {})
    h.requests[0]!.callback(response)
    response.emit('data', Buffer.alloc(C().limits.externalPickMaxFileSize + 1))
    await expect(pending).rejects.toThrow('大小上限')
    expect(response.destroy).toHaveBeenCalled()

    h.requests.length = 0
    const { pending: pendingError } = await startDownload('https://cdn.example.com/b.png')
    const errorResponse = makeFakeResponse(200, {})
    h.requests[0]!.callback(errorResponse)
    errorResponse.emit('error', new Error('响应流失败'))
    await expect(pendingError).rejects.toThrow('响应流失败')
  })

  it('请求超时、连接错误、AbortSignal 中止与初始已中止均拒绝', async () => {
    const { pending: pendingTimeout } = await startDownload('https://cdn.example.com/a.png')
    h.requests[0]!.request.emit('timeout')
    await expect(pendingTimeout).rejects.toThrow('图像产物下载超时')

    h.requests.length = 0
    const { pending: pendingError } = await startDownload('https://cdn.example.com/b.png')
    h.requests[0]!.request.emit('error', new Error('连接断开'))
    await expect(pendingError).rejects.toThrow('连接断开')

    h.requests.length = 0
    const controller = new AbortController()
    const { pending: pendingAbort } = await startDownload('https://cdn.example.com/c.png', { signal: controller.signal })
    controller.abort()
    await expect(pendingAbort).rejects.toThrow('图像产物下载已中止')

    h.requests.length = 0
    const aborted = new AbortController()
    aborted.abort()
    const wrapped = createOpenAiImageFetch(gatewayFetch('https://cdn.example.com/d.png'))
    await expect(wrapped('https://gateway.example/v1/images/generations', { method: 'POST', signal: aborted.signal }))
      .rejects.toThrow('图像产物下载已中止')
    expect(h.requests).toHaveLength(0)
  })

  it('请求成功关闭后移除 abort 监听（不因迟到 abort 抛二次错误）', async () => {
    const controller = new AbortController()
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener')
    const { pending } = await startDownload('https://cdn.example.com/a.png', { signal: controller.signal })
    const response = makeFakeResponse(200, {})
    h.requests[0]!.callback(response)
    response.emit('data', Buffer.from(png))
    response.emit('end')
    await expect(pending).resolves.toBeInstanceOf(Response)
    h.requests[0]!.request.emit('close')
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function))
  })
})
