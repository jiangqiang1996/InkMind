/** 图像模型发现 IPC（SETTINGS_IMAGE_DISCOVER）：草稿态/已保存供应商/密钥回退与参数校验。 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { C } from '@shared/app-config'

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => any>())

vi.mock('electron', () => ({
  app: { isPackaged: false },
  ipcMain: { handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler)) }
}))

const { mockGetWorkspaceRoot } = vi.hoisted(() => ({ mockGetWorkspaceRoot: vi.fn() }))
vi.mock('../../../src/main/fs/workspace-init.js', () => ({ getWorkspaceRoot: mockGetWorkspaceRoot }))

const { mockSafeStorageHelper } = vi.hoisted(() => ({
  mockSafeStorageHelper: { isAvailable: vi.fn(() => true), encrypt: vi.fn(), decrypt: vi.fn() }
}))
vi.mock('../../../src/main/safe-storage.js', () => ({ SafeStorageHelper: mockSafeStorageHelper }))

vi.mock('../../../src/main/fs/json-ops.js', () => ({ writeJson: vi.fn() }))
const { mockLoadAuthMap, mockSaveAuthMap } = vi.hoisted(() => ({ mockLoadAuthMap: vi.fn(), mockSaveAuthMap: vi.fn() }))
vi.mock('../../../src/main/fs/local-credentials.js', () => ({ loadAuthMap: mockLoadAuthMap, saveAuthMap: mockSaveAuthMap }))
const { mockReadModelsFile } = vi.hoisted(() => ({ mockReadModelsFile: vi.fn() }))
vi.mock('../../../src/main/fs/models-config.js', () => ({ readModelsFile: mockReadModelsFile }))
vi.mock('node:fs/promises', async importOriginal => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  readFile: vi.fn()
}))
vi.mock('../../../src/main/image/image-service.js', () => ({
  generateImages: vi.fn(),
  emitGeneratedImages: vi.fn(),
  attachImageWindowManager: vi.fn(),
  registerImageTask: vi.fn(),
  cancelImageTask: vi.fn(),
  unregisterImageTask: vi.fn(),
  resolveImageModelRef: vi.fn(),
  imageAuthKey: (providerId: string) => `image:${providerId}`,
  collectImageModelRefs: () => []
}))

import { registerImageIpc } from '../../../src/main/ipc/image.js'

const channels = C().ipcChannels
const jsonResponse = (payload: unknown, ok = true, status = 200) => ({
  ok,
  status,
  text: async () => JSON.stringify(payload)
})

function register() {
  handlers.clear()
  registerImageIpc({
    getWebContents: vi.fn(),
    getNovelIdByWebContents: vi.fn(() => null),
    onNovelWindowClosed: vi.fn()
  } as never)
}

describe('SETTINGS_IMAGE_DISCOVER', () => {
  const mockFetch = vi.fn()
  beforeEach(() => {
    register()
    mockFetch.mockReset()
    mockGetWorkspaceRoot.mockResolvedValue('C:/ws')
    mockSafeStorageHelper.decrypt.mockReset().mockReturnValue('saved-key')
    mockLoadAuthMap.mockReset().mockResolvedValue({})
    mockReadModelsFile.mockReset().mockResolvedValue({ providers: [], imageProviders: [] })
    vi.stubGlobal('fetch', mockFetch)
  })
  const discover = (data: unknown) => handlers.get(channels.SETTINGS_IMAGE_DISCOVER)!({}, data)

  it('草稿态 OpenAI 兼容协议：无需保存供应商即可获取模型列表并归一 name', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ data: [{ id: 'gpt-image-2.6-r2' }, { id: 'm2', name: '图片模型二' }, { id: '' }, null] }))
    const result = await discover({
      api: 'openai-images',
      baseUrl: 'https://img.example/v1',
      apiKey: 'sk-draft',
      headers: { 'X-Custom': 'v' }
    })
    expect(result).toEqual({ success: true, models: [{ id: 'gpt-image-2.6-r2', name: 'gpt-image-2.6-r2' }, { id: 'm2', name: '图片模型二' }] })
    const [url, init] = mockFetch.mock.calls[0]
    expect(url).toBe('https://img.example/v1/models')
    expect(init.headers).toEqual({ Accept: 'application/json', Authorization: 'Bearer sk-draft', 'X-Custom': 'v' })
    expect(init.redirect).toBe('error')
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(mockSafeStorageHelper.decrypt).not.toHaveBeenCalled()
  })

  it('已保存供应商：providerId 回退已保存密钥与配置，草稿字段可覆盖', async () => {
    mockReadModelsFile.mockResolvedValue({
      providers: [],
      imageProviders: [{ id: 'p1', api: 'openai-images', baseUrl: 'https://saved.example/v1', headers: { 'X-Saved': '1' } }]
    })
    mockLoadAuthMap.mockResolvedValue({ 'image:p1': 'cipher-p1' })
    mockFetch.mockResolvedValue(jsonResponse({ data: [{ id: 'm1' }] }))
    await expect(discover({ providerId: 'p1' })).resolves.toEqual({ success: true, models: [{ id: 'm1', name: 'm1' }] })
    expect(mockSafeStorageHelper.decrypt).toHaveBeenCalledWith('cipher-p1')
    expect(mockFetch.mock.calls[0][0]).toBe('https://saved.example/v1/models')
    expect(mockFetch.mock.calls[0][1].headers).toEqual({ Accept: 'application/json', Authorization: 'Bearer saved-key', 'X-Saved': '1' })

    mockFetch.mockClear()
    await discover({ providerId: 'p1', baseUrl: 'https://draft.example/v1', apiKey: 'draft-key', headers: { 'X-Draft': '2' } })
    expect(mockFetch.mock.calls[0][0]).toBe('https://draft.example/v1/models')
    expect(mockFetch.mock.calls[0][1].headers).toEqual({ Accept: 'application/json', Authorization: 'Bearer draft-key', 'X-Draft': '2' })
  })

  it('空密钥匿名探测：OpenAI 不带 Bearer/Google 不带 ?key=，本地免密图像端点可用', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ data: [{ id: 'local-model' }] }))
    await expect(discover({ api: 'openai-images', baseUrl: 'http://127.0.0.1:8080/v1', apiKey: '' }))
      .resolves.toEqual({ success: true, models: [{ id: 'local-model', name: 'local-model' }] })
    expect(mockFetch.mock.calls[0][1].headers).toEqual({ Accept: 'application/json' })

    mockFetch.mockReset().mockResolvedValue(jsonResponse({ models: [{ name: 'models/gemini-img', displayName: 'Gemini Img' }] }))
    await expect(discover({ api: 'google-generative-ai' }))
      .resolves.toEqual({ success: true, models: [{ id: 'gemini-img', name: 'Gemini Img' }] })
    expect(mockFetch.mock.calls[0][0]).toBe('https://generativelanguage.googleapis.com/v1beta/models')
    expect(mockFetch.mock.calls[0][1].headers).toEqual({ Accept: 'application/json' })
  })

  it('参数/配置校验失败返回中文 reason 且不发网络请求', async () => {
    await expect(discover(null)).resolves.toEqual({ success: false, reason: '模型发现参数无效' })
    await expect(discover({ providerId: 3 })).resolves.toEqual({ success: false, reason: '模型发现参数无效' })
    await expect(discover({ providerId: 'ghost', api: 'openai-images', baseUrl: 'https://a.example/v1' })).resolves.toEqual({ success: false, reason: '供应商不存在' })
    await expect(discover({ api: 'bad-api', baseUrl: 'https://a.example/v1' })).resolves.toEqual({ success: false, reason: 'API 类型无效' })
    await expect(discover({ api: 'openai-images' })).resolves.toEqual({ success: false, reason: '图像服务地址无效' })
    await expect(discover({ api: 'openai-images', baseUrl: 'ftp://a.example' })).resolves.toEqual({ success: false, reason: '图像服务地址无效' })
    await expect(discover({ api: 'openai-images', baseUrl: 123 })).resolves.toEqual({ success: false, reason: '图像服务地址无效' })
    await expect(discover({ api: 'openai-images', baseUrl: `https://a.example/${'x'.repeat(C().validation.providerUrlMaxLength)}` }))
      .resolves.toEqual({ success: false, reason: '图像服务地址无效' })
    await expect(discover({ api: 'openai-images', baseUrl: 'https://a.example/\0v1' })).resolves.toEqual({ success: false, reason: '图像服务地址无效' })
    await expect(discover({ api: 'openai-images', baseUrl: 'https://a.example/v1', headers: { A: 1 } })).resolves.toEqual({ success: false, reason: 'headers 必须是值全为字符串的对象' })
    await expect(discover({ api: 'openai-images', baseUrl: 'https://a.example/v1', apiKey: 42 })).resolves.toEqual({ success: false, reason: 'API Key 无效' })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('上游 HTTP 错误/非 JSON/超时走统一失败响应', async () => {
    mockReadModelsFile.mockResolvedValue({
      providers: [],
      imageProviders: [{ id: 'p1', api: 'openai-images', baseUrl: 'https://a.example/v1' }]
    })
    mockLoadAuthMap.mockResolvedValue({ 'image:p1': 'cipher' })
    mockFetch.mockResolvedValueOnce(jsonResponse({}, false, 401))
    await expect(discover({ providerId: 'p1' })).resolves.toEqual({ success: false, reason: '图像服务请求失败（HTTP 401）' })
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, text: async () => '<html>bad</html>' })
    await expect(discover({ providerId: 'p1' })).resolves.toEqual({ success: false, reason: '图像服务响应不是合法 JSON' })
    mockFetch.mockRejectedValueOnce(Object.assign(new Error('timeout'), { name: 'TimeoutError' }))
    await expect(discover({ providerId: 'p1' })).resolves.toEqual({
      success: false,
      reason: `图像服务请求超时（${Math.round(C().imageGeneration.testConnectionTimeoutMs / 1000)} 秒）`
    })
  })
})
