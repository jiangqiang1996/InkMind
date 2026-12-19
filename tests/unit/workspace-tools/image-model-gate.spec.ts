// 图像模型门禁：显式请求模型优先于默认模型（默认未设/悬空时仍可凭显式模型出图），且仍需端点与密钥。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { ModelsFile } from '../../../src/main/fs/models-config.js'

const mock = vi.hoisted(() => ({
  readModelsFile: vi.fn(),
  loadAuthMap: vi.fn(),
  getWorkspaceRoot: vi.fn(),
  readAppConfigStrict: vi.fn(),
}))

vi.mock('electron', () => ({
  safeStorage: { isEncryptionAvailable: vi.fn(() => true), encryptString: vi.fn(), decryptString: vi.fn() },
}))
vi.mock('ai', () => ({ generateImage: vi.fn() }))
vi.mock('@ai-sdk/openai', () => ({ createOpenAI: vi.fn() }))
vi.mock('@ai-sdk/google', () => ({ createGoogleGenerativeAI: vi.fn() }))
vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: mock.getWorkspaceRoot,
  readAppConfigStrict: mock.readAppConfigStrict,
}))
vi.mock('../../../src/main/fs/models-config.js', () => ({ readModelsFile: mock.readModelsFile }))
vi.mock('../../../src/main/fs/local-credentials.js', () => ({ loadAuthMap: mock.loadAuthMap }))
vi.mock('../../../src/main/safe-storage.js', () => ({
  SafeStorageHelper: { decrypt: vi.fn(), encrypt: vi.fn(), isAvailable: vi.fn(() => true) },
}))

const { hasImageModelConfigured } = await import('../../../src/main/image/image-service.js')

const models = (overrides: Partial<ModelsFile> = {}): ModelsFile => ({
  providers: [],
  imageProviders: [
    { id: 'p1', name: '甲', api: 'openai-images', baseUrl: 'https://api.example.com/v1', models: [{ id: 'm1' }] },
    { id: 'g1', name: '乙', api: 'google-generative-ai', models: [{ id: 'gemini-img' }] },
    { id: 'p2', name: '丙', api: 'openai-images', baseUrl: 'https://api.example.com/v2', models: [{ id: 'm2' }] },
  ],
  defaultImageModelId: 'p1:m1',
  ...overrides,
})

beforeEach(() => {
  mock.readModelsFile.mockReset().mockResolvedValue(models())
  mock.loadAuthMap.mockReset().mockResolvedValue({ 'image:p1': 'cipher-p1', 'image:g1': 'cipher-g1', 'image:p2': 'cipher-p2' })
})

describe('hasImageModelConfigured（显式请求模型）', () => {
  it('默认模型未设置或悬空时，显式传入已配置模型仍判定可用', async () => {
    mock.readModelsFile.mockResolvedValue(models({ defaultImageModelId: null }))
    await expect(hasImageModelConfigured('/agent')).resolves.toBe(false)
    await expect(hasImageModelConfigured('/agent', 'p1:m1')).resolves.toBe(true)
    await expect(hasImageModelConfigured('/agent', ' p2:m2 ')).resolves.toBe(true)

    mock.readModelsFile.mockResolvedValue(models({ defaultImageModelId: 'p1:ghost' }))
    await expect(hasImageModelConfigured('/agent')).resolves.toBe(false)
    await expect(hasImageModelConfigured('/agent', 'g1:gemini-img')).resolves.toBe(true)
  })

  it('显式请求的模型不存在、缺 Base URL 或缺该供应商 API Key 时不可用', async () => {
    await expect(hasImageModelConfigured('/agent', 'ghost:m1')).resolves.toBe(false)
    await expect(hasImageModelConfigured('/agent', 'p1:ghost')).resolves.toBe(false)

    mock.readModelsFile.mockResolvedValue(models({
      imageProviders: [{ id: 'p1', api: 'openai-images', models: [{ id: 'm1' }] }],
    }))
    await expect(hasImageModelConfigured('/agent', 'p1:m1')).resolves.toBe(false)

    mock.readModelsFile.mockResolvedValue(models())
    mock.loadAuthMap.mockResolvedValue({ 'image:p1': 'cipher-p1' })
    await expect(hasImageModelConfigured('/agent', 'p2:m2')).resolves.toBe(false)
  })
})
