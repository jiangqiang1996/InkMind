import { describe, expect, it, vi } from 'vitest'
import { C } from '../../../src/shared/app-config.js'
import { createOpenAiImageFetch } from '../../../src/main/image/openai-image-fetch.js'

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify({ created: 1, data }), { status: 200, headers: { 'content-type': 'application/json' } })
}

describe('OpenAI 图像 URL 响应归一化', () => {
  it('data[].url 下载为 base64，其余响应字段原样保留', async () => {
    const baseFetch = vi.fn(async () => jsonResponse([{ url: 'https://203.0.113.10/generated.png', revised_prompt: '蓝色圆形' }])) as unknown as typeof fetch
    const downloadFetch = vi.fn(async () => new Response(png, { status: 200, headers: { 'content-type': 'image/png' } })) as unknown as typeof fetch
    const wrapped = createOpenAiImageFetch(baseFetch, downloadFetch)
    const response = await wrapped('https://example.com/v1/images/generations', { method: 'POST' })
    const payload = await response.json() as { created: number; data: Array<{ b64_json: string; revised_prompt: string }> }
    expect(payload.created).toBe(1)
    expect(payload.data[0].revised_prompt).toBe('蓝色圆形')
    expect(Buffer.from(payload.data[0].b64_json, 'base64')).toEqual(Buffer.from(png))
    expect(downloadFetch).toHaveBeenCalledOnce()
  })

  it('已有 b64_json 与原协议非图像请求透传，不额外下载', async () => {
    const original = jsonResponse([{ b64_json: Buffer.from(png).toString('base64') }])
    const baseFetch = vi.fn(async () => original) as unknown as typeof fetch
    const downloadFetch = vi.fn() as unknown as typeof fetch
    const wrapped = createOpenAiImageFetch(baseFetch, downloadFetch)
    expect(await wrapped('https://example.com/v1/images/generations', { method: 'POST' })).toBe(original)
    expect(await wrapped('https://example.com/v1/chat/completions', { method: 'POST' })).toBe(original)
    expect(downloadFetch).not.toHaveBeenCalled()
  })

  it('内网与本机 URL 在下载前拒绝，SSRF 不进入 fetch', async () => {
    const baseFetch = vi.fn(async () => jsonResponse([{ url: 'http://127.0.0.1/secret.png' }])) as unknown as typeof fetch
    const downloadFetch = vi.fn() as unknown as typeof fetch
    const wrapped = createOpenAiImageFetch(baseFetch, downloadFetch)
    await expect(wrapped('https://example.com/v1/images/generations', { method: 'POST' })).rejects.toThrow('内网或本机')
    expect(downloadFetch).not.toHaveBeenCalled()
  })

  it('声明的产物体积超限时拒绝，不读取正文', async () => {
    const baseFetch = vi.fn(async () => jsonResponse([{ url: 'https://203.0.113.10/large.png' }])) as unknown as typeof fetch
    const downloadFetch = vi.fn(async () => new Response(png, { status: 200, headers: { 'content-length': String(C().limits.externalPickMaxFileSize + 1) } })) as unknown as typeof fetch
    const wrapped = createOpenAiImageFetch(baseFetch, downloadFetch)
    await expect(wrapped('https://example.com/v1/images/generations', { method: 'POST' })).rejects.toThrow('大小上限')
  })

  it('URL 校验：非 http(s)、携带凭据、私有/特殊 IPv6 字面量拒绝；公网 IPv6 放行', async () => {
    for (const url of [
      'ftp://203.0.113.10/a.png',
      'https://user:pass@203.0.113.10/a.png',
      'https://[::1]/a.png',
      'https://[2001:db8::1]/a.png',
      'https://[2002::1]/a.png',
      'https://[2001::1]/a.png',
      'https://[2001:2::1]/a.png',
      'https://[fe80::1]/a.png',
    ]) {
      const baseFetch = vi.fn(async () => jsonResponse([{ url }])) as unknown as typeof fetch
      const downloadFetch = vi.fn() as unknown as typeof fetch
      const wrapped = createOpenAiImageFetch(baseFetch, downloadFetch)
      await expect(wrapped('https://example.com/v1/images/generations', { method: 'POST' }), url).rejects.toThrow()
      expect(downloadFetch, url).not.toHaveBeenCalled()
    }
    const baseFetch = vi.fn(async () => jsonResponse([{ url: 'https://[2001:4860:4860:0000:0000:0000:0000:8888]/a.png' }])) as unknown as typeof fetch
    const downloadFetch = vi.fn(async () => new Response(png, { status: 200 })) as unknown as typeof fetch
    const wrapped = createOpenAiImageFetch(baseFetch, downloadFetch)
    const response = await wrapped('https://example.com/v1/images/generations', { method: 'POST' })
    const payload = await response.json() as { data: Array<{ b64_json: string }> }
    expect(Buffer.from(payload.data[0]!.b64_json, 'base64')).toEqual(Buffer.from(png))
  })

  it('downloadFetch：HTTP 失败拒绝、无响应体走 arrayBuffer、流式超限拒绝并取消读取', async () => {
    const baseFetch = vi.fn(async () => jsonResponse([{ url: 'https://203.0.113.10/x.png' }])) as unknown as typeof fetch
    const fail = createOpenAiImageFetch(baseFetch, vi.fn(async () => new Response('no', { status: 404 })) as unknown as typeof fetch)
    await expect(fail('https://example.com/v1/images/generations', { method: 'POST' })).rejects.toThrow('HTTP 404')

    const noBody = createOpenAiImageFetch(baseFetch, vi.fn(async () => ({
      ok: true, status: 200, headers: new Headers({ 'content-length': '2' }), body: null,
      arrayBuffer: async () => new Uint8Array([1, 2]).buffer,
    })) as unknown as typeof fetch)
    const okResponse = await noBody('https://example.com/v1/images/generations', { method: 'POST' })
    expect((await okResponse.json() as { data: Array<{ b64_json: string }> }).data[0]!.b64_json).toBe('AQI=')

    const cancel = vi.fn().mockRejectedValue(new Error('取消失败'))
    const reader = {
      read: vi.fn().mockResolvedValue({ done: false, value: new Uint8Array(C().limits.externalPickMaxFileSize + 1) }),
      cancel,
    }
    const tooLarge = createOpenAiImageFetch(baseFetch, vi.fn(async () => ({
      ok: true, status: 200, headers: new Headers(), body: { getReader: () => reader },
    })) as unknown as typeof fetch)
    await expect(tooLarge('https://example.com/v1/images/generations', { method: 'POST' })).rejects.toThrow('大小上限')
    expect(cancel).toHaveBeenCalled()
  })

  it('非图像/非 JSON/空数据/无 url 响应原样透传', async () => {
    const plain = new Response('plain', { status: 200, headers: { 'content-type': 'text/plain' } })
    const noUrl = jsonResponse([{ b64_json: Buffer.from(png).toString('base64') }])
    const empty = jsonResponse([])
    for (const [input, init, response] of [
      ['https://example.com/v1/images/generations', { method: 'GET' }, noUrl],
      ['https://example.com/v1/images/generations', { method: 'POST' }, plain],
      ['https://example.com/v1/images/generations', { method: 'POST' }, empty],
      [new URL('https://example.com/v1/images/edits'), { method: 'POST' }, noUrl],
    ] as const) {
      const baseFetch = vi.fn(async () => response) as unknown as typeof fetch
      const wrapped = createOpenAiImageFetch(baseFetch, vi.fn() as unknown as typeof fetch)
      expect(await wrapped(input as RequestInfo | URL, init)).toBe(response)
    }
  })
})
