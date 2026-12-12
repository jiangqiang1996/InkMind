/**
 * MODEL_SAVE / MODEL_LIST 模型级协议补充覆盖。
 *
 * 回归背景：同供应商多协议（OpenCode Go 按官方端点表逐模型选线）要求模型条目可携带 api 覆盖：
 * MODEL_SAVE 白名单校验（合法 pi-ai 线协议才落盘，deepseek-native 供应商拒绝），
 * MODEL_LIST 原样下发显式覆盖（缺席=继承，渲染端徽标与对话框回填据此），
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// handler 返回类型不统一，测试中按需断言，故保留 any
const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => any>())

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    })
  },
  app: { getVersion: vi.fn(() => '0.0.0-test'), getPath: vi.fn(() => '/mock') },
  BrowserWindow: { getAllWindows: vi.fn(() => []), getFocusedWindow: vi.fn(() => null) },
  dialog: { showSaveDialog: vi.fn(), showOpenDialog: vi.fn(), showMessageBox: vi.fn() }
}))

const { mockGetWorkspaceRoot } = vi.hoisted(() => ({ mockGetWorkspaceRoot: vi.fn() }))
vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: mockGetWorkspaceRoot,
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

const { mockReadJson, mockWriteJson } = vi.hoisted(() => ({
  mockReadJson: vi.fn(),
  mockWriteJson: vi.fn()
}))
vi.mock('../../../src/main/fs/json-ops.js', () => ({
  readJson: mockReadJson,
  writeJson: mockWriteJson
}))

const { mockReloadWebTools } = vi.hoisted(() => ({
  mockReloadWebTools: vi.fn(),
}))
vi.mock('../../../src/main/agent/dsh-runtime.js', () => ({
  reloadWebTools: mockReloadWebTools,
}))

// Import after mocks
import { registerSettingsIpc } from '../../../src/main/ipc/settings.js'
import { C } from '../../../src/shared/app-config.js'
import type { WindowManager } from '../../../src/main/window-manager'

const mockWindowManager = {
  broadcastRendererConfigChanged: vi.fn(),
} as unknown as WindowManager

function getHandler(channel: string) {
  const h = handlers.get(channel)
  if (!h) throw new Error(`Handler not found for channel: ${channel}`)
  return h
}

function stubFiles(files: Record<string, unknown>): void {
  mockReadJson.mockImplementation(async (path: unknown, fallback: unknown) => {
    const normalized = String(path).replace(/\\/g, '/')
    for (const [suffix, value] of Object.entries(files)) {
      if (normalized.endsWith(`/${suffix}`)) return value
    }
    return fallback
  })
}

function writtenTo(suffix: string): any {
  const call = mockWriteJson.mock.calls.find((c: unknown[]) => String(c[0]).replace(/\\/g, '/').endsWith(`/${suffix}`))
  return call ? (call[1] as any) : undefined
}

const modelsSuffix = () => C().paths.modelsFile
const bindingsSuffix = () => C().paths.modelBindingsFile

beforeEach(() => {
  handlers.clear()
  vi.clearAllMocks()
  mockReadJson.mockReset()
  mockWriteJson.mockReset()
  mockReadJson.mockResolvedValue({})
  mockWriteJson.mockResolvedValue(undefined)
  mockGetWorkspaceRoot.mockResolvedValue('/mock/root')
  mockSafeStorageHelper.isAvailable.mockReturnValue(true)
  mockSafeStorageHelper.encrypt.mockReturnValue('encrypted-key')
  mockSafeStorageHelper.decrypt.mockReturnValue('decrypted-key')
  registerSettingsIpc(mockWindowManager)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

function seedProvider(provider: Record<string, unknown>): void {
  stubFiles({
    [modelsSuffix()]: { providers: [provider] },
    [bindingsSuffix()]: { defaultModelId: null, bindings: [] },
  })
}

describe('settings:model:save 模型级协议白名单', () => {
  it('合法 pi-ai 协议落盘（replace 与 append 同口径）', async () => {
    seedProvider({ id: 'p1', api: 'openai-completions', models: [] })
    const handler = getHandler(C().ipcChannels.SETTINGS_MODEL_SAVE)
    await handler({}, { providerId: 'p1', models: [{ id: 'm1', api: 'openai-responses' }] })
    expect(writtenTo(modelsSuffix()).providers[0].models).toEqual([
      expect.objectContaining({ id: 'm1', api: 'openai-responses' }),
    ])
  })

  it('非法协议拒绝落盘（中文错误）', async () => {
    seedProvider({ id: 'p1', api: 'openai-completions', models: [] })
    const handler = getHandler(C().ipcChannels.SETTINGS_MODEL_SAVE)
    await expect(handler({}, { providerId: 'p1', models: [{ id: 'm1', api: 'nope' }] }))
      .rejects.toThrow(`模型 m1 的${C().settings.form.apiTypeInvalid}`)
  })

  it('deepseek-native 供应商携带模型级协议即拒绝', async () => {
    seedProvider({ id: 'deepseek-official', api: 'deepseek-native', models: [] })
    const handler = getHandler(C().ipcChannels.SETTINGS_MODEL_SAVE)
    await expect(handler({}, { providerId: 'deepseek-official', models: [{ id: 'm1', api: 'openai-responses' }] }))
      .rejects.toThrow(`模型 m1 的${C().settings.form.apiTypeInvalid}`)
  })

  it('未携带 api 的模型不写 api 键（继承态可区分）', async () => {
    seedProvider({ id: 'p1', api: 'openai-completions', models: [] })
    const handler = getHandler(C().ipcChannels.SETTINGS_MODEL_SAVE)
    await handler({}, { providerId: 'p1', models: [{ id: 'm1' }] })
    const saved = writtenTo(modelsSuffix()).providers[0].models[0]
    expect(saved.id).toBe('m1')
    expect('api' in saved).toBe(false)
  })
})

describe('settings:model:list 协议覆盖下发', () => {
  const listModels = () => getHandler(C().ipcChannels.SETTINGS_MODEL_LIST)()
  it('显式覆盖原样下发，无覆盖不下发 api 键', async () => {
    stubFiles({
      [modelsSuffix()]: { providers: [{ id: 'p1', api: 'openai-completions', models: [{ id: 'm1', api: 'openai-responses' }, { id: 'm2' }] }] },
    })
    const result = await listModels()
    const byId = new Map<string, any>(result.models.map((m: any) => [m.id, m]))
    expect(byId.get('p1:m1').api).toBe('openai-responses')
    expect('api' in byId.get('p1:m2')).toBe(false)
  })

  it('手工改坏的非字符串 api 被剥离（渲染端按继承展示）', async () => {
    stubFiles({
      [modelsSuffix()]: { providers: [{ id: 'p1', api: 'openai-completions', models: [{ id: 'm1', api: 42 }] }] },
    })
    const result = await listModels()
    expect('api' in result.models[0]).toBe(false)
  })
})
