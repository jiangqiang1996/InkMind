/**
 * 17-image-generation IPC 处理器单元测试（ipc/image.ts）
 *
 * 覆盖（electron mock 捕获 ipcMain.handle，口径参考 ipc/agent.spec.ts）：
 * - SETTINGS_IMAGE_PROVIDER_SAVE：校验拒绝路径（api/baseUrl/apiKey/models/name/编辑不存在）
 *   + 成功落盘形状（models.json 白名单条目、auth[image:<id>] 密文、空串 apiKey 保留既有凭证）
 * - SETTINGS_IMAGE_PROVIDER_DELETE：删除条目 + auth 键 + defaultImageModelId 指向清理
 * - SETTINGS_IMAGE_PROVIDER_LIST：去密文映射与 hasKey 判定
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { WindowManager } from '../../../src/main/window-manager'
import { C } from '@shared/app-config'
import { INKMIND_DIR } from '../../../src/shared/protocol'
import { join } from 'node:path'
// handler 返回类型不统一（各 IPC 结构不同），测试中按需断言，故保留 any（settings.spec.ts 同款）
const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => any>())

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    })
  }
}))

const { mockGetWorkspaceRoot } = vi.hoisted(() => ({
  mockGetWorkspaceRoot: vi.fn()
}))
vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: mockGetWorkspaceRoot
}))

const { mockSafeStorageHelper } = vi.hoisted(() => ({
  mockSafeStorageHelper: {
    isAvailable: vi.fn(),
    encrypt: vi.fn(),
    decrypt: vi.fn()
  }
}))
vi.mock('../../../src/main/safe-storage.js', () => ({
  SafeStorageHelper: mockSafeStorageHelper
}))

const { mockWriteJson } = vi.hoisted(() => ({
  mockWriteJson: vi.fn()
}))
vi.mock('../../../src/main/fs/json-ops.js', () => ({
  writeJson: mockWriteJson
}))

const { mockLoadAuthMap, mockSaveAuthMap } = vi.hoisted(() => ({
  mockLoadAuthMap: vi.fn(),
  mockSaveAuthMap: vi.fn()
}))
vi.mock('../../../src/main/fs/local-credentials.js', () => ({
  loadAuthMap: mockLoadAuthMap,
  saveAuthMap: mockSaveAuthMap
}))

const { mockReadModelsFile } = vi.hoisted(() => ({
  mockReadModelsFile: vi.fn()
}))
vi.mock('../../../src/main/fs/models-config.js', () => ({
  readModelsFile: mockReadModelsFile
}))

// image-service 整体 mock（GENERATE/DEFAULT_SAVE 的执行与解析路径不在本文件范围；
// imageAuthKey 用与真实实现同口径的键名函数，供 auth 键断言）
vi.mock('../../../src/main/image/image-service.js', () => ({
  generateImages: vi.fn(),
  emitGeneratedImages: vi.fn(),
  attachImageWindowManager: vi.fn(),
  registerImageTask: vi.fn(),
  cancelImageTask: vi.fn(),
  unregisterImageTask: vi.fn(),
  resolveImageModelRef: vi.fn(),
  imageAuthKey: (providerId: string) => `image:${providerId}`,
  // 默认模型自动补位依赖的引用枚举：与真实实现同口径（遍历 imageProviders 逐模型拼 providerId:modelId）
  collectImageModelRefs: (models: { imageProviders?: Array<{ id?: string; models?: Array<{ id?: string }> | undefined }> }) =>
    (models.imageProviders ?? []).flatMap(provider => (provider?.models ?? []).map(model => `${provider.id}:${model.id}`))
}))

import { registerImageIpc } from '../../../src/main/ipc/image.js'

const mockWindowManager = {
  getWebContents: vi.fn(() => null),
  // TaskLifecycleFix 新增关窗钩子挂点（registerImageIpc 注册期一次性挂载）：mock 补齐防 TypeError
  onNovelWindowClosed: vi.fn(),
} as unknown as WindowManager

function getHandler(channel: string) {
  const h = handlers.get(channel)
  if (!h) throw new Error(`Handler not found for channel: ${channel}`)
  return h
}

const channels = C().ipcChannels

function resetAndRegister() {
  handlers.clear()
  vi.clearAllMocks()
  mockGetWorkspaceRoot.mockResolvedValue('/mock/root')
  mockReadModelsFile.mockResolvedValue({ providers: [], imageProviders: [], defaultImageModelId: null })
  mockLoadAuthMap.mockResolvedValue({})
  mockSaveAuthMap.mockResolvedValue(undefined)
  mockWriteJson.mockResolvedValue(undefined)
  mockSafeStorageHelper.isAvailable.mockReturnValue(true)
  mockSafeStorageHelper.encrypt.mockReturnValue('encrypted-key')
  registerImageIpc(mockWindowManager)
}

const inkmindDir = join('/mock/root', INKMIND_DIR)
const modelsPath = join(inkmindDir, C().paths.modelsFile)

describe('SETTINGS_IMAGE_PROVIDER_SAVE', () => {
  beforeEach(resetAndRegister)
  const save = (data: unknown) => getHandler(channels.SETTINGS_IMAGE_PROVIDER_SAVE)({}, data)

  const validInput = {
    name: '图像服务甲',
    api: 'openai-images',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test-key',
    models: [{ id: 'gpt-image-1', label: 'GPT 图像' }]
  }

  it('应该拒绝非对象入参', async () => {
    await expect(save(null)).resolves.toEqual({ success: false, reason: '供应商参数无效' })
  })

  it('应该拒绝空白供应商名称', async () => {
    await expect(save({ ...validInput, name: '   ' })).resolves.toEqual({ success: false, reason: '请输入供应商名称' })
  })

  it('应该拒绝 apiTypes 白名单外的协议', async () => {
    const result = await save({ ...validInput, api: 'stability-rest' })
    expect(result).toEqual({ success: false, reason: 'API 类型无效' })
  })

  it('openai-images 缺少 baseUrl 应该拒绝', async () => {
    const { baseUrl: _omitted, ...withoutBaseUrl } = validInput
    await expect(save(withoutBaseUrl)).resolves.toEqual({ success: false, reason: '请输入 Base URL' })
  })

  it('应该拒绝非法 URL 与非 http/https 协议', async () => {
    await expect(save({ ...validInput, baseUrl: 'not-a-url' })).resolves.toEqual({ success: false, reason: '图像服务地址无效' })
    await expect(save({ ...validInput, baseUrl: 'ftp://api.example.com/v1' })).resolves.toEqual({ success: false, reason: '图像服务地址无效' })
  })

  it('google-generative-ai 允许缺省 baseUrl（官方端点）', async () => {
    const { baseUrl: _omitted, ...withoutBaseUrl } = validInput
    const result = await save({ ...withoutBaseUrl, api: 'google-generative-ai' })
    expect(result.success).toBe(true)
  })

  it('应该拒绝超长 apiKey 与内嵌 \\0', async () => {
    const tooLong = 'k'.repeat(C().validation.providerApiKeyMaxLength + 1)
    await expect(save({ ...validInput, apiKey: tooLong })).resolves.toEqual({ success: false, reason: 'API Key 无效' })
    await expect(save({ ...validInput, apiKey: 'sk\0key' })).resolves.toEqual({ success: false, reason: 'API Key 无效' })
  })

  it('应该拒绝非数组/空数组/缺 id 的模型列表与首尾冒号的模型 ID', async () => {
    await expect(save({ ...validInput, models: 'gpt-image-1' })).resolves.toEqual({ success: false, reason: '模型列表参数无效' })
    await expect(save({ ...validInput, models: [] })).resolves.toEqual({ success: false, reason: '请至少填写一个模型 ID' })
    await expect(save({ ...validInput, models: [{ id: '  ' }] })).resolves.toEqual({ success: false, reason: '请输入模型 ID' })
    // 首/尾冒号会切出空模型段，落盘后引用永远解析失败
    await expect(save({ ...validInput, models: [{ id: ':free' }] })).resolves.toEqual({ success: false, reason: '模型 ID 不得以冒号开头或结尾' })
    await expect(save({ ...validInput, models: [{ id: 'abc:' }] })).resolves.toEqual({ success: false, reason: '模型 ID 不得以冒号开头或结尾' })
    // 模型段内的冒号合法：引用按首个冒号切分 provider/model，网关模型名常见 `xxx:free`
    await expect(save({ ...validInput, models: [{ id: 'vendor/name-v1.0:free' }] })).resolves.toMatchObject({ success: true })
  })

  it('含冒号的模型 ID 落盘后不被截断', async () => {
    // 保存白名单只重建字段、不改 id 字节：否则 resolveImageModelRef 按首个冒号切出的
    // 模型段会与落盘形态不一致（出图时找不到模型）
    const colonId = 'commandcode/recursive/flint-v1.0:free'
    await expect(save({ ...validInput, models: [{ id: colonId, label: 'Flint' }] })).resolves.toMatchObject({ success: true })
    // 新增模式的 provider id 由主进程生成（img-时间戳-随机），取本次写盘的最后一条
    const modelsArg = mockWriteJson.mock.calls.find((c: unknown[]) => String(c[0]).endsWith('models.json'))?.[1] as {
      imageProviders: Array<{ id: string; models: Array<{ id: string; label?: string }> }>
    } | undefined
    const entry = modelsArg?.imageProviders.at(-1)
    expect(entry?.models).toEqual([{ id: colonId, label: 'Flint' }])
    // 完整引用按首个冒号切分：provider 段不含冒号，模型段原样含冒号
    const ref = `${entry!.id}:${colonId}`
    expect(ref.slice(0, ref.indexOf(':'))).toBe(entry!.id)
    expect(ref.slice(ref.indexOf(':') + 1)).toBe(colonId)
  })

  it('多段斜杠与多冒号混合形态原样保留', async () => {
    const tricky = 'a/b/c-v1.0:free:beta'
    await expect(save({ ...validInput, models: [{ id: tricky }] })).resolves.toMatchObject({ success: true })
    const modelsArg = mockWriteJson.mock.calls.find((c: unknown[]) => String(c[0]).endsWith('models.json'))?.[1] as {
      imageProviders: Array<{ models: Array<{ id: string }> }>
    } | undefined
    expect(modelsArg?.imageProviders.at(-1)?.models.map(m => m.id)).toEqual([tricky])
  })

  it('应该拒绝值非字符串的 headers', async () => {
    await expect(save({ ...validInput, headers: { 'X-A': 1 } }))
      .resolves.toEqual({ success: false, reason: 'headers 必须是值全为字符串的对象' })
  })

  it('编辑不存在的供应商应该拒绝', async () => {
    await expect(save({ ...validInput, id: 'img-ghost' }))
      .resolves.toEqual({ success: false, reason: '供应商不存在: img-ghost' })
  })

  it('创建成功：生成 img- 前缀 id，models.json 落白名单条目，唯一模型补位为默认，auth 落 image:<id> 密文', async () => {
    const result = await save({ ...validInput, unexpected: 'drop-me' })
    expect(result.success).toBe(true)
    expect(result.id).toMatch(/^img-\d+-[0-9a-f]{8}$/)
    // 唯一图像模型直接设为默认（配好却无法出图的配置陷阱防护），响应带回补位标记供面板提示
    expect(result.defaultApplied).toBe(true)
    // models.json 落盘形状：白名单重建（多余键 unexpected 被丢弃）+ 默认指向唯一模型
    expect(mockWriteJson).toHaveBeenCalledWith(modelsPath, {
      providers: [],
      imageProviders: [{
        id: result.id,
        name: '图像服务甲',
        baseUrl: 'https://api.example.com/v1',
        api: 'openai-images',
        models: [{ id: 'gpt-image-1', label: 'GPT 图像' }]
      }],
      defaultImageModelId: `${result.id}:gpt-image-1`
    })
    // auth 落盘形状：键名 image:<id>，值为加密结果
    expect(mockSafeStorageHelper.encrypt).toHaveBeenCalledWith('sk-test-key')
    expect(mockSaveAuthMap).toHaveBeenCalledWith(inkmindDir, { [`image:${result.id}`]: 'encrypted-key' })
  })

  it('多模型时不自动设默认（不替用户做选择，交给面板星标）', async () => {
    const result = await save({ ...validInput, models: [{ id: 'm1' }, { id: 'm2' }] })
    expect(result.success).toBe(true)
    expect((result as { defaultApplied?: boolean }).defaultApplied).toBeUndefined()
    const [, written] = mockWriteJson.mock.calls.at(-1) as [string, { defaultImageModelId: string | null }]
    expect(written.defaultImageModelId).toBeNull()
  })

  it('已存在有效默认时保存其它供应商不动默认', async () => {
    mockReadModelsFile.mockResolvedValue({
      providers: [],
      imageProviders: [
        { id: 'img-1', name: '已有', api: 'openai-images', baseUrl: 'https://a.example/v1', models: [{ id: 'm1' }] },
        { id: 'img-2', name: '旧名', api: 'openai-images', baseUrl: 'https://b.example/v1', models: [{ id: 'm2' }] }
      ],
      defaultImageModelId: 'img-1:m1'
    })
    const result = await save({ id: 'img-2', name: '新名', api: 'openai-images', baseUrl: 'https://b.example/v1', apiKey: '', models: [{ id: 'm2' }] })
    expect(result.success).toBe(true)
    expect((result as { defaultApplied?: boolean }).defaultApplied).toBeUndefined()
    const [, written] = mockWriteJson.mock.calls.at(-1) as [string, { defaultImageModelId: string | null }]
    expect(written.defaultImageModelId).toBe('img-1:m1')
  })

  it('编辑移除默认模型后仅剩一个模型：悬空默认清理并补位到幸存模型', async () => {
    mockReadModelsFile.mockResolvedValue({
      providers: [],
      imageProviders: [
        { id: 'img-1', name: '甲', api: 'openai-images', baseUrl: 'https://a.example/v1', models: [{ id: 'm1' }] },
        { id: 'img-2', name: '旧名', api: 'openai-images', baseUrl: 'https://b.example/v1', models: [{ id: 'm2' }] }
      ],
      defaultImageModelId: 'img-2:m2'
    })
    const result = await save({ id: 'img-2', name: '新名', api: 'openai-images', baseUrl: 'https://b.example/v1', apiKey: '', models: [{ id: 'm3' }] })
    expect(result.success).toBe(true)
    // 全库共 2 个模型（img-1:m1 与 img-2:m3），不唯一 → 只清悬空、不补位
    expect((result as { defaultApplied?: boolean }).defaultApplied).toBeUndefined()
    const [, written] = mockWriteJson.mock.calls.at(-1) as [string, { defaultImageModelId: string | null }]
    expect(written.defaultImageModelId).toBeNull()
  })

  it('apiKey 空串保留既有密文不覆盖', async () => {
    mockReadModelsFile.mockResolvedValue({
      providers: [],
      imageProviders: [{ id: 'img-1', name: '旧名', api: 'openai-images', baseUrl: 'https://a.example/v1', models: [{ id: 'm1' }] }],
      defaultImageModelId: null
    })
    mockLoadAuthMap.mockResolvedValue({ 'image:img-1': 'existing-cipher' })
    const result = await save({ id: 'img-1', name: '新名', api: 'openai-images', baseUrl: 'https://a.example/v1', apiKey: '', models: [{ id: 'm1' }] })
    // 全库唯一模型且无有效默认 → 补位默认（响应带回标记）
    expect(result).toEqual({ success: true, id: 'img-1', defaultApplied: true })
    expect(mockSafeStorageHelper.encrypt).not.toHaveBeenCalled()
    expect(mockSaveAuthMap).toHaveBeenCalledWith(inkmindDir, { 'image:img-1': 'existing-cipher' })
    // 编辑模式整字段覆盖：name 已更新
    const written = mockWriteJson.mock.calls[0][1]
    expect(written.imageProviders).toEqual([{ id: 'img-1', name: '新名', baseUrl: 'https://a.example/v1', api: 'openai-images', models: [{ id: 'm1' }] }])
  })
})

describe('SETTINGS_IMAGE_PROVIDER_DELETE', () => {
  beforeEach(resetAndRegister)
  const remove = (data: unknown) => getHandler(channels.SETTINGS_IMAGE_PROVIDER_DELETE)({}, data)

  it('删除供应商：条目、auth 键与指向它的 defaultImageModelId 一并清理', async () => {
    mockReadModelsFile.mockResolvedValue({
      providers: [],
      imageProviders: [
        { id: 'p1', name: '甲', api: 'openai-images', baseUrl: 'https://a.example/v1', models: [{ id: 'm1' }] },
        { id: 'p2', name: '乙', api: 'google-generative-ai', models: [{ id: 'm2' }] }
      ],
      defaultImageModelId: 'p1:m1'
    })
    mockLoadAuthMap.mockResolvedValue({ 'image:p1': 'cipher-1', 'image:p2': 'cipher-2' })
    await expect(remove({ id: 'p1' })).resolves.toEqual({ success: true })
    const written = mockWriteJson.mock.calls[0][1]
    expect(written.imageProviders.map((p: { id: string }) => p.id)).toEqual(['p2'])
    expect(written.defaultImageModelId).toBeNull()
    expect(mockSaveAuthMap).toHaveBeenCalledWith(inkmindDir, { 'image:p2': 'cipher-2' })
  })

  it('默认模型指向其他供应商时不受影响', async () => {
    mockReadModelsFile.mockResolvedValue({
      providers: [],
      imageProviders: [
        { id: 'p1', api: 'openai-images', models: [{ id: 'm1' }] },
        { id: 'p2', api: 'google-generative-ai', models: [{ id: 'm2' }] }
      ],
      defaultImageModelId: 'p2:m2'
    })
    await expect(remove({ id: 'p1' })).resolves.toEqual({ success: true })
    expect(mockWriteJson.mock.calls[0][1].defaultImageModelId).toBe('p2:m2')
  })

  it('供应商不存在返回失败与中文原因', async () => {
    await expect(remove({ id: 'ghost' })).resolves.toEqual({ success: false, reason: '供应商不存在' })
    expect(mockWriteJson).not.toHaveBeenCalled()
  })

  it('应该拒绝缺 id 的入参', async () => {
    await expect(remove({})).resolves.toEqual({ success: false, reason: '供应商删除参数无效' })
  })
})

describe('SETTINGS_IMAGE_PROVIDER_LIST', () => {
  beforeEach(resetAndRegister)

  it('返回去密文供应商清单与 hasKey 判定', async () => {
    mockReadModelsFile.mockResolvedValue({
      providers: [],
      imageProviders: [
        { id: 'p1', name: '甲', api: 'openai-images', baseUrl: 'https://a.example/v1', models: [{ id: 'm1', label: '模型一' }], headers: { 'X-H': 'v' } },
        { id: 'p2', api: 'google-generative-ai', models: [] }
      ],
      defaultImageModelId: 'p1:m1'
    })
    mockLoadAuthMap.mockResolvedValue({ 'image:p1': 'cipher' })
    const result = await getHandler(channels.SETTINGS_IMAGE_PROVIDER_LIST)({})
    expect(result).toEqual({
      providers: [
        { id: 'p1', name: '甲', api: 'openai-images', baseUrl: 'https://a.example/v1', models: [{ id: 'm1', label: '模型一' }], headers: { 'X-H': 'v' }, hasKey: true },
        { id: 'p2', name: 'p2', api: 'google-generative-ai', baseUrl: '', models: [], hasKey: false }
      ],
      defaultImageModelId: 'p1:m1'
    })
  })

  it('畸形字段（name/api/baseUrl/label 非字符串）类型收窄为缺省，不抛英文 TypeError', async () => {
    mockReadModelsFile.mockResolvedValue({
      providers: [],
      imageProviders: [
        { id: 'p1', name: 42, api: 0, baseUrl: 7, models: [{ id: 'm1', label: 9 }] },
      ],
    })
    const result = await getHandler(channels.SETTINGS_IMAGE_PROVIDER_LIST)({})
    expect(result).toEqual({
      providers: [{ id: 'p1', name: 'p1', api: '', baseUrl: '', models: [{ id: 'm1' }], hasKey: false }],
      defaultImageModelId: null,
    })
  })

  it('工作空间未初始化统一抛错（settings PROVIDER_LIST 同口径）', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)
    await expect(getHandler(channels.SETTINGS_IMAGE_PROVIDER_LIST)({})).rejects.toThrow(C().uiMessages.workspaceNotReady)
  })
})
