/**
 * 设置文件共享串行写队列跨模块回归（settings/settings-write-queue.ts withSettingsFileLock）
 *
 * 覆盖（P1 并发数据丢失）：对话供应商保存（ipc/settings.ts PROVIDER_SAVE）与图像供应商保存
 *（ipc/image.ts SETTINGS_IMAGE_PROVIDER_SAVE）对同一对 models.json / local/auth.json 做读改写。
 * 历史上两模块各持独立队列（settingsFileQueue vs imageModelsFileQueue），两把锁互不相干：
 * 对话保存挂起期间图像保存交错执行，后写者以旧快照整档覆盖，另一方刚写入的供应商条目与
 * 刚加密写入的 API Key 条目被无声销毁（saveAuthMap 整体覆盖语义）。
 * 本文件以内存磁盘 + 可控门构造该交错时序：共享队列下图像保存必须排队等待，双方条目均落盘。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

// handler 返回类型不统一（各 IPC 结构不同），测试中按需断言，故保留 any（settings.spec.ts 同款）
const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => any>())

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    })
  },
  // settings.ts 顶层还解构 app/BrowserWindow/dialog/shell（导出/迁移等 handler 运行期消费，本文件不触发）
  app: { getVersion: vi.fn(() => '0.0.0-test'), getPath: vi.fn(() => '/mock') },
  BrowserWindow: { getAllWindows: vi.fn(() => []), getFocusedWindow: vi.fn(() => null) },
  dialog: { showSaveDialog: vi.fn(), showOpenDialog: vi.fn(), showMessageBox: vi.fn() },
  shell: { openPath: vi.fn() }
}))

const { mockGetWorkspaceRoot, mockReadAppConfig, mockReadAppConfigStrict, mockWriteAppConfig, mockMigrateWorkspace, mockGetAppConfigDir } = vi.hoisted(() => ({
  mockGetWorkspaceRoot: vi.fn(),
  mockReadAppConfig: vi.fn(),
  mockReadAppConfigStrict: vi.fn(),
  mockWriteAppConfig: vi.fn(),
  mockMigrateWorkspace: vi.fn(),
  mockGetAppConfigDir: vi.fn()
}))
vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: mockGetWorkspaceRoot,
  readAppConfig: mockReadAppConfig,
  readAppConfigStrict: mockReadAppConfigStrict,
  writeAppConfig: mockWriteAppConfig,
  migrateWorkspace: mockMigrateWorkspace,
  getAppConfigDir: mockGetAppConfigDir
}))

const { mockSafeStorageHelper } = vi.hoisted(() => ({
  mockSafeStorageHelper: { isAvailable: vi.fn(), encrypt: vi.fn(), decrypt: vi.fn() }
}))
vi.mock('../../../src/main/safe-storage.js', () => ({ SafeStorageHelper: mockSafeStorageHelper }))

// json-ops mock 为内存磁盘：readModelsFile/loadAuthMap/saveAuthMap（真实模块）与两侧 handler 的
// writeJson 全部落在同一份虚拟文件上——跨模块读改写交错对共享状态可观察
const { mockReadJson, mockWriteJson, mockWriteTextAtomically } = vi.hoisted(() => ({
  mockReadJson: vi.fn(),
  mockWriteJson: vi.fn(),
  mockWriteTextAtomically: vi.fn(),
}))
vi.mock('../../../src/main/fs/json-ops.js', () => ({
  readJson: mockReadJson,
  writeJson: mockWriteJson,
  writeTextAtomically: mockWriteTextAtomically,
  readJsonSync: vi.fn(),
  writeJsonSync: vi.fn()
}))

// image-service 整体 mock（生成执行不在本文件范围；imageAuthKey 与真实实现同口径）
vi.mock('../../../src/main/agent/provider-catalog.js', () => ({
  listCatalogProviders: vi.fn(() => []),
  getCatalogProvider: vi.fn(),
  catalogModelIds: vi.fn(() => new Set()),
  catalogProviderSelectable: vi.fn(() => false),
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
  collectImageModelRefs: (models: { imageProviders?: Array<{ id?: string; models?: Array<{ id?: string }> | undefined }> }) =>
    (models.imageProviders ?? []).flatMap(provider => (provider?.models ?? []).map(model => `${provider.id}:${model.id}`))
}))

import { C } from '@shared/app-config'
import { INKMIND_DIR } from '../../../src/shared/protocol'
import { registerSettingsIpc } from '../../../src/main/ipc/settings.js'
import { registerImageIpc } from '../../../src/main/ipc/image.js'
import type { WindowManager } from '../../../src/main/window-manager'

const mockWindowManager = {
  closeNovelWindow: vi.fn(),
  getWebContents: vi.fn(() => null),
  getNovelIdByWebContents: vi.fn(() => null),
  onNovelWindowClosed: vi.fn(),
  getListWebContents: vi.fn(() => ({ send: vi.fn() })),
  broadcastRendererConfigChanged: vi.fn()
} as unknown as WindowManager

function getHandler(channel: string) {
  const h = handlers.get(channel)
  if (!h) throw new Error(`Handler not found for channel: ${channel}`)
  return h
}

const ROOT = '/mock/root'
const inkmindDir = join(ROOT, INKMIND_DIR)
const modelsPath = join(inkmindDir, C().paths.modelsFile)
const authPath = join(inkmindDir, C().paths.localDir, C().paths.authFile)
const norm = (path: unknown) => String(path).replace(/\\/g, '/')
const clone = (value: unknown) => JSON.parse(JSON.stringify(value ?? null))

// 内存磁盘 + 可控门：首个 models.json 写入挂起在锁内，构造「对话保存挂起期间图像保存交错」时序
let disk = new Map<string, unknown>()
let gateEntered = false
let gate = Promise.withResolvers<void>()

function installDisk() {
  disk = new Map([[norm(modelsPath), { providers: [], imageProviders: [], defaultImageModelId: null }]])
  gateEntered = false
  gate = Promise.withResolvers<void>()
  mockReadJson.mockImplementation(async (path: string, fallback?: unknown) => {
    await Promise.resolve()
    const key = norm(path)
    return disk.has(key) ? clone(disk.get(key)) : (fallback ?? null)
  })
  mockWriteJson.mockImplementation(async (path: string, value: unknown) => {
    const key = norm(path)
    if (key === norm(modelsPath) && !gateEntered) {
      gateEntered = true
      await gate.promise
    }
    await Promise.resolve()
    disk.set(key, clone(value))
  })
}

beforeEach(() => {
  handlers.clear()
  vi.clearAllMocks()
  installDisk()
  mockGetWorkspaceRoot.mockResolvedValue(ROOT)
  mockGetAppConfigDir.mockReturnValue('/mock/cfg')
  mockSafeStorageHelper.isAvailable.mockReturnValue(true)
  // 密文可辨识来源（chat/img），供 auth.json 并存断言
  mockSafeStorageHelper.encrypt.mockImplementation((value: string) => `enc:${value}`)
  registerSettingsIpc(mockWindowManager)
  registerImageIpc(mockWindowManager)
})

afterEach(async () => {
  // 失败早退时也释放锁内门：共享设置写队列由全文件复用，悬挂任务会让后续用例全部超时
  gate.resolve()
  await new Promise(resolve => setTimeout(resolve, 0))
})

describe('对话与图像供应商保存共用同一条设置串行写队列', () => {
  it('对话供应商保存挂起期间图像供应商保存交错：两者条目均落盘，auth.json 两 Key 并存', async () => {
    const chatSave = getHandler(C().ipcChannels.SETTINGS_PROVIDER_SAVE)({}, {
      name: '对话供应商', apiKey: 'sk-chat', baseUrl: 'https://chat.example.com/v1', api: 'openai-completions'
    })
    // 对话保存已持共享锁并挂在 models.json 写入点（锁未释放）
    await vi.waitFor(() => expect(gateEntered).toBe(true), { timeout: 10_000 })

    const imageSave = getHandler(C().ipcChannels.SETTINGS_IMAGE_PROVIDER_SAVE)({}, {
      name: '图像供应商', api: 'openai-images', baseUrl: 'https://img.example.com/v1',
      models: [{ id: 'gpt-image-1' }], apiKey: 'sk-image'
    })
    // 图像保存经共享队列排队等待，不得抢跑读改写——修复前（独立 imageModelsFileQueue）它会
    // 立即发起第二次 models.json 读取。两侧现在都在锁内解析工作空间根，故排队状态由
    // 「models.json 仍只有对话侧锁内的一次读取、auth.json 未落盘」判定（工作空间根在
    // withSettingsFileLock 内解析，图像保存排队期间不会调用 getWorkspaceRoot）
    const settle1 = Promise.withResolvers<void>()
    setTimeout(settle1.resolve, 10)
    await settle1.promise
    expect(mockReadJson.mock.calls.filter(call => norm(call[0]) === norm(modelsPath))).toHaveLength(1)
    expect(disk.has(norm(authPath))).toBe(false)

    gate.resolve()
    await expect(chatSave).resolves.toMatchObject({ success: true })
    await expect(imageSave).resolves.toMatchObject({ success: true })

    // models.json：对话与图像供应商条目并存（后写者基于最新快照读改写，不以旧档整档覆盖）
    const models = disk.get(norm(modelsPath)) as {
      providers: Array<{ id: string; name: string }>
      imageProviders: Array<{ id: string; name: string }>
    }
    expect(models.providers.map(p => p.name)).toEqual(['对话供应商'])
    expect(models.imageProviders.map(p => p.name)).toEqual(['图像供应商'])
    // auth.json：saveAuthMap 整体覆盖语义下两 Key 仍并存——图像侧读到的 auth 已含对话 Key，
    // 修复前对话 Key 或图像 Key 必有一方被无声销毁
    const auth = disk.get(norm(authPath)) as Record<string, string>
    expect(Object.keys(auth)).toHaveLength(2)
    expect(auth[models.providers[0].id]).toBe('enc:sk-chat')
    expect(auth[`image:${models.imageProviders[0].id}`]).toBe('enc:sk-image')
  })

  it('图像供应商保存先行挂起时对话供应商保存同样排队（队列双向互斥）', async () => {
    const imageSave = getHandler(C().ipcChannels.SETTINGS_IMAGE_PROVIDER_SAVE)({}, {
      name: '图像供应商', api: 'openai-images', baseUrl: 'https://img.example.com/v1',
      models: [{ id: 'gpt-image-1' }], apiKey: 'sk-image'
    })
    await vi.waitFor(() => expect(gateEntered).toBe(true), { timeout: 10_000 })

    const chatSave = getHandler(C().ipcChannels.SETTINGS_PROVIDER_SAVE)({}, {
      name: '对话供应商', apiKey: 'sk-chat', baseUrl: 'https://chat.example.com/v1', api: 'openai-completions'
    })
    const settle2 = Promise.withResolvers<void>()
    setTimeout(settle2.resolve, 10)
    await settle2.promise
    // 对话保存未抢跑：models.json 仅有图像侧锁内的一次读取，auth.json 尚未落盘
    expect(mockReadJson.mock.calls.filter(call => norm(call[0]) === norm(modelsPath))).toHaveLength(1)
    expect(disk.has(norm(authPath))).toBe(false)

    gate.resolve()
    await expect(imageSave).resolves.toMatchObject({ success: true })
    await expect(chatSave).resolves.toMatchObject({ success: true })

    const models = disk.get(norm(modelsPath)) as {
      providers: Array<{ id: string; name: string }>
      imageProviders: Array<{ id: string; name: string }>
    }
    expect(models.providers.map(p => p.name)).toEqual(['对话供应商'])
    expect(models.imageProviders.map(p => p.name)).toEqual(['图像供应商'])
    const auth = disk.get(norm(authPath)) as Record<string, string>
    expect(Object.keys(auth)).toHaveLength(2)
    expect(auth[models.providers[0].id]).toBe('enc:sk-chat')
    expect(auth[`image:${models.imageProviders[0].id}`]).toBe('enc:sk-image')
  })
})

// provider-config-transaction 的快照/回滚走真实 node:fs（不经 json-ops 桩），
// 故本组用例改用真实临时工作空间：json-ops 桩改为透传真实 fs，双侧恢复可直接查盘核对。
describe('供应商配置双文件事务（真实文件系统）', () => {
  let wsRoot: string
  let realModelsPath: string
  let realAuthPath: string

  const realReadJson = async (path: string, fallback: unknown): Promise<unknown> => {
    try {
      return JSON.parse(await readFile(path, 'utf-8')) as unknown
    } catch {
      return fallback
    }
  }

  beforeEach(async () => {
    wsRoot = await mkdtemp(join(tmpdir(), 'inkmind-provider-tx-'))
    const inkmindDir = join(wsRoot, INKMIND_DIR)
    await mkdir(join(inkmindDir, 'local'), { recursive: true })
    realModelsPath = join(inkmindDir, C().paths.modelsFile)
    realAuthPath = join(inkmindDir, C().paths.localDir, C().paths.authFile)
    mockGetWorkspaceRoot.mockResolvedValue(wsRoot)
    mockReadJson.mockImplementation(realReadJson)
    mockWriteJson.mockImplementation(async (path: string, value: unknown) => {
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, JSON.stringify(value, null, 2), 'utf-8')
    })
    // 快照备份/回滚经 writeTextAtomically 落盘（与生产同一原子写通道）：本组透传真实 fs，
    // .bak 保留与恢复字节直接查盘核对
    mockWriteTextAtomically.mockImplementation(async (path: string, content: string) => {
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, content, 'utf-8')
    })
  })

  afterEach(async () => {
    await rm(wsRoot, { recursive: true, force: true })
  })

  it('auth.json 写入失败时恢复 models.json 原始字节（对话供应商保存）', async () => {
    const originalModels = { providers: [{ id: 'p-existing', name: '既有供应商' }] }
    await writeFile(realModelsPath, JSON.stringify(originalModels), 'utf-8')
    await writeFile(realAuthPath, JSON.stringify({ 'p-existing': 'enc:old' }), 'utf-8')
    // 只让 auth.json 写入失败：models.json 先已写成功，随后双侧恢复
    mockWriteJson.mockImplementation(async (path: string, value: unknown) => {
      if (norm(path) === norm(realAuthPath)) throw new Error('磁盘写入失败')
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, JSON.stringify(value, null, 2), 'utf-8')
    })

    await expect(getHandler(C().ipcChannels.SETTINGS_PROVIDER_SAVE)({}, {
      name: '新供应商', apiKey: 'sk-new', baseUrl: 'https://new.example.com/v1', api: 'openai-completions'
    })).rejects.toThrow('磁盘写入失败')

    // models.json 已回滚为原始字节（事务失败不留下半截新条目）
    expect(JSON.parse(await readFile(realModelsPath, 'utf-8'))).toEqual(originalModels)
    // auth.json 未被本次失败写入破坏
    expect(JSON.parse(await readFile(realAuthPath, 'utf-8'))).toEqual({ 'p-existing': 'enc:old' })
  })

  it('auth.json 写入失败时恢复 models.json 原始字节（图像供应商保存，返回 success:false）', async () => {
    const originalModels = { providers: [], imageProviders: [{ id: 'img-existing', name: '既有图像供应商', api: 'openai-images', models: [] }] }
    await writeFile(realModelsPath, JSON.stringify(originalModels), 'utf-8')
    await writeFile(realAuthPath, JSON.stringify({}), 'utf-8')
    mockWriteJson.mockImplementation(async (path: string, value: unknown) => {
      if (norm(path) === norm(realAuthPath)) throw new Error('磁盘写入失败')
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, JSON.stringify(value, null, 2), 'utf-8')
    })

    const result = await getHandler(C().ipcChannels.SETTINGS_IMAGE_PROVIDER_SAVE)({}, {
      name: '新图像供应商', api: 'openai-images', baseUrl: 'https://img.example.com/v1',
      models: [{ id: 'gpt-image-1' }], apiKey: 'sk-image'
    })

    expect(result).toMatchObject({ success: false })
    expect(JSON.parse(await readFile(realModelsPath, 'utf-8'))).toEqual(originalModels)
  })

  it('models.json 损坏时事务前置校验拒绝覆盖并保留 .bak', async () => {
    const corrupt = '{ 这不是合法 JSON'
    await writeFile(realModelsPath, corrupt, 'utf-8')

    await expect(getHandler(C().ipcChannels.SETTINGS_PROVIDER_SAVE)({}, {
      name: '新供应商', apiKey: 'sk-new', baseUrl: 'https://new.example.com/v1', api: 'openai-completions'
    })).rejects.toThrow(C().settings.form.transactionCorrupt.replace('{kind}', 'models.json'))

    expect(await readFile(realModelsPath, 'utf-8')).toBe(corrupt)
    expect(await readFile(`${realModelsPath}.bak`, 'utf-8')).toBe(corrupt)
  })

  it('models.json 结构损坏（字段形态非法）：供应商保存拒绝覆盖，原文件字节保留', async () => {
    const malformed = JSON.stringify({ providers: 'not-array' })
    await writeFile(realModelsPath, malformed, 'utf-8')
    await expect(getHandler(C().ipcChannels.SETTINGS_PROVIDER_SAVE)({}, {
      name: '新供应商', apiKey: 'sk-new', baseUrl: 'https://new.example.com/v1', api: 'openai-completions'
    })).rejects.toThrow('models.json 结构损坏')
    expect(await readFile(realModelsPath, 'utf-8')).toBe(malformed)

    const imageResult = await getHandler(C().ipcChannels.SETTINGS_IMAGE_PROVIDER_SAVE)({}, {
      name: '新图像供应商', api: 'openai-images', baseUrl: 'https://img.example.com/v1',
      models: [{ id: 'gpt-image-1' }]
    })
    expect(imageResult).toMatchObject({ success: false })
    expect(String(imageResult.reason)).toContain('models.json 结构损坏')
    expect(await readFile(realModelsPath, 'utf-8')).toBe(malformed)
  })

  it('safeStorage 不可用且带 Key 时两侧保存均拒绝，不落盘', async () => {
    await writeFile(realModelsPath, JSON.stringify({ providers: [] }), 'utf-8')
    mockSafeStorageHelper.isAvailable.mockReturnValue(false)

    const unavailable = C().settings.form.apiKeyStorageUnavailable
    await expect(getHandler(C().ipcChannels.SETTINGS_PROVIDER_SAVE)({}, {
      name: '新供应商', apiKey: 'sk-new', baseUrl: 'https://new.example.com/v1', api: 'openai-completions'
    })).rejects.toThrow(unavailable)
    await expect(getHandler(C().ipcChannels.SETTINGS_IMAGE_PROVIDER_SAVE)({}, {
      name: '新图像供应商', api: 'openai-images', baseUrl: 'https://img.example.com/v1',
      models: [{ id: 'gpt-image-1' }], apiKey: 'sk-image'
    })).resolves.toMatchObject({ success: false, reason: unavailable })

    // 明文降级通道已下线：auth.json 不产生任何文件
    await expect(readFile(realAuthPath, 'utf-8')).rejects.toThrow()
    expect(JSON.parse(await readFile(realModelsPath, 'utf-8'))).toEqual({ providers: [] })
  })

  it('safeStorage 不可用且不带 Key 时放行（编辑模式保留既有密文）', async () => {
    await writeFile(realModelsPath, JSON.stringify({
      providers: [{ id: 'p-existing', name: '旧名', baseUrl: 'https://old.example.com/v1', api: 'openai-completions' }]
    }), 'utf-8')
    await writeFile(realAuthPath, JSON.stringify({ 'p-existing': 'enc:old' }), 'utf-8')
    mockSafeStorageHelper.isAvailable.mockReturnValue(false)

    // 编辑模式 apiKey 留空 = 不修改（创建模式仍强制要求 Key）
    const result = await getHandler(C().ipcChannels.SETTINGS_PROVIDER_SAVE)({}, {
      id: 'p-existing', name: '新名', baseUrl: 'https://new.example.com/v1', api: 'openai-completions'
    })

    expect(result).toMatchObject({ success: true, id: 'p-existing' })
    // 既有密文原样保留：空 Key 不触发加密也不清条目
    expect(JSON.parse(await readFile(realAuthPath, 'utf-8'))).toEqual({ 'p-existing': 'enc:old' })
    expect(mockSafeStorageHelper.encrypt).not.toHaveBeenCalled()
  })
})
