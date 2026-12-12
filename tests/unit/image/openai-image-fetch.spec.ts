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
})
