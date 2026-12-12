/**
 * 模型网关 SETTINGS_MODEL_GATEWAY_GET / SET / ROTATE IPC 单元测试。
 * 网关服务与设置落盘全部桩化，仅验证处理器的工作空间守卫、入参校验、候选补全及调用契约。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WindowManager } from '../../../src/main/window-manager.js'
import { C } from '../../../src/shared/app-config.js'

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())

const {
  mockGetPath,
  mockGetWorkspaceRoot,
  mockModelGatewayState,
  mockModelGatewayOptions,
  mockApplyModelGateway,
  mockRotateModelGatewayKey,
  mockSaveModelGatewaySettings
} = vi.hoisted(() => ({
  mockGetPath: vi.fn(() => '/mock/user-data'),
  mockGetWorkspaceRoot: vi.fn(),
  mockModelGatewayState: vi.fn(),
  mockModelGatewayOptions: vi.fn(),
  mockApplyModelGateway: vi.fn(),
  mockRotateModelGatewayKey: vi.fn(),
  mockSaveModelGatewaySettings: vi.fn()
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    })
  },
  app: { getVersion: vi.fn(() => '0.0.0-test'), getPath: mockGetPath },
  BrowserWindow: { fromWebContents: vi.fn(() => null) },
  dialog: { showSaveDialog: vi.fn(), showOpenDialog: vi.fn() },
  shell: { openPath: vi.fn(async () => '') }
}))

vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: mockGetWorkspaceRoot,
  readAppConfigStrict: vi.fn(),
  readAppConfig: vi.fn(),
  writeAppConfig: vi.fn(),
  migrateWorkspace: vi.fn(),
  getAppConfigDir: vi.fn(() => '/mock/cfg')
}))

// registerSettingsIpc 的其余静态依赖：沿用 settings-coverage.spec.ts 的最小可求值 mock 集。
vi.mock('../../../src/main/fs/json-ops.js', () => ({
  readJson: vi.fn(),
  writeJson: vi.fn(),
  writeTextAtomically: vi.fn()
}))
vi.mock('../../../src/main/safe-storage.js', () => ({
  SafeStorageHelper: { isAvailable: vi.fn(), encrypt: vi.fn(), decrypt: vi.fn() }
}))
vi.mock('../../../src/main/fs/local-credentials.js', () => ({
  loadAuthMap: vi.fn(),
  saveAuthMap: vi.fn()
}))
vi.mock('../../../src/main/agent/dsh-runtime.js', () => ({
  reloadWebTools: vi.fn(),
  runtimeToolNames: vi.fn(),
  runtimeToolSchemas: vi.fn()
}))
vi.mock('../../../src/main/fs/custom-agent-store.js', () => ({
  listCustomAgents: vi.fn(),
  saveCustomAgent: vi.fn(),
  clearCustomAgentModelRefs: vi.fn()
}))
vi.mock('../../../src/main/settings/runtime-settings.js', () => ({
  PUBLIC_SETTINGS_SECTION_NAMES: ['writing', 'websearch', 'builtin-tools', 'mcp'] as const,
  onSettingsUpdated: vi.fn(() => () => {}),
  getMcpServers: vi.fn(),
  saveModelGatewaySettings: mockSaveModelGatewaySettings
}))
vi.mock('../../../src/main/agent/model-gateway.js', () => ({
  modelGatewayState: mockModelGatewayState,
  modelGatewayOptions: mockModelGatewayOptions,
  applyModelGateway: mockApplyModelGateway,
  rotateModelGatewayKey: mockRotateModelGatewayKey
}))
vi.mock('../../../src/main/mcp/mcp-config.js', () => ({
  readMcpConfigText: vi.fn(),
  parseMcpConfig: vi.fn(() => ({})),
  saveMcpConfigText: vi.fn(),
  mcpConfigPath: vi.fn(async () => '/mock/settings.yaml')
}))
vi.mock('../../../src/main/fs/transfer.js', () => ({
  exportSettingsArchive: vi.fn(),
  importSettingsArchive: vi.fn()
}))
vi.mock('../../../src/main/logger.js', () => ({
  writeLog: vi.fn(),
  reinitFileLogging: vi.fn(),
  resolveLogsDir: vi.fn(async () => '/mock/logs')
}))
vi.mock('../../../src/main/app-config.js', () => ({ reloadAppConstants: vi.fn() }))
vi.mock('../../../src/main/theme.js', () => ({
  applyThemeVariant: vi.fn(async () => undefined),
  getCurrentThemeVariant: vi.fn(() => 'light')
}))
vi.mock('../../../src/main/agent/workspace-context.js', () => ({
  readGlobalInstructions: vi.fn(async () => null)
}))

import { registerSettingsIpc } from '../../../src/main/ipc/settings.js'

const CH = () => C().ipcChannels
const WS_ROOT = '/mock/root'
const USER_DATA_DIR = '/mock/user-data'
const GATEWAY_OPTIONS = [
  { providerId: 'provider-a', modelId: 'model-a' },
  { providerId: 'provider-b', modelId: 'model-b' }
]
const CURRENT_STATE = {
  settings: {
    enabled: false,
    providerId: 'provider-a',
    modelId: 'model-a',
    requireAuth: true,
    lan: false,
    port: 3000
  }
}
const APPLY_RESULT = { running: true }
const ROTATE_RESULT = { rotated: true, keyVersion: 2 }

const mockWindowManager = {
  broadcastRendererConfigChanged: vi.fn(),
  broadcastThemeChange: vi.fn(),
  getWebContents: vi.fn(() => null),
  getListWebContents: vi.fn(() => ({ send: vi.fn() })),
  closeNovelWindow: vi.fn(() => null),
  waitForWindowClosed: vi.fn(async () => undefined)
} as unknown as WindowManager

function getHandler<T>(channel: string): (...args: unknown[]) => Promise<T> {
  const handler = handlers.get(channel)
  if (!handler) throw new Error(`Handler not found for channel: ${channel}`)
  return handler as (...args: unknown[]) => Promise<T>
}

const getGateway = () => getHandler<{ state: unknown; options: unknown }>(CH().SETTINGS_MODEL_GATEWAY_GET)
const setGateway = (data: unknown) => getHandler<unknown>(CH().SETTINGS_MODEL_GATEWAY_SET)({}, data)
const rotateGateway = () => getHandler<unknown>(CH().SETTINGS_MODEL_GATEWAY_ROTATE)({})

function expectNoWrites(): void {
  expect(mockSaveModelGatewaySettings).not.toHaveBeenCalled()
  expect(mockApplyModelGateway).not.toHaveBeenCalled()
}

beforeEach(() => {
  handlers.clear()
  vi.clearAllMocks()
  mockGetPath.mockReturnValue(USER_DATA_DIR)
  mockGetWorkspaceRoot.mockReset().mockResolvedValue(WS_ROOT)
  mockModelGatewayState.mockReset().mockResolvedValue(CURRENT_STATE)
  mockModelGatewayOptions.mockReset().mockResolvedValue(GATEWAY_OPTIONS)
  mockApplyModelGateway.mockReset().mockResolvedValue(APPLY_RESULT)
  mockRotateModelGatewayKey.mockReset().mockResolvedValue(ROTATE_RESULT)
  mockSaveModelGatewaySettings.mockReset().mockResolvedValue(undefined)
  registerSettingsIpc(mockWindowManager)
})

describe('SETTINGS_MODEL_GATEWAY_GET', () => {
  it('工作空间缺失时拒绝，且不读取网关服务', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)

    await expect(getGateway()()).rejects.toThrow(C().uiMessages.workspaceNotReady)
    expect(mockModelGatewayState).not.toHaveBeenCalled()
    expect(mockModelGatewayOptions).not.toHaveBeenCalled()
  })

  it('返回网关 state 与 options，并读取 userData 路径', async () => {
    await expect(getGateway()()).resolves.toEqual({ state: CURRENT_STATE, options: GATEWAY_OPTIONS })
    expect(mockModelGatewayState).toHaveBeenCalledExactlyOnceWith(USER_DATA_DIR)
    expect(mockModelGatewayOptions).toHaveBeenCalledExactlyOnceWith()
  })
})

describe('SETTINGS_MODEL_GATEWAY_SET 入参校验', () => {
  it.each([null, undefined, [], 'gateway', 42, true])('拒绝非对象参数 %s', async data => {
    await expect(setGateway(data)).rejects.toThrow('模型网关参数无效')
    expect(mockModelGatewayOptions).not.toHaveBeenCalled()
    expect(mockModelGatewayState).not.toHaveBeenCalled()
    expectNoWrites()
  })

  it.each(['enabled', 'requireAuth', 'lan'] as const)('拒绝非布尔字段 %s', async key => {
    await expect(setGateway({ [key]: 'true' })).rejects.toThrow('模型网关参数无效')
    expect(mockModelGatewayOptions).not.toHaveBeenCalled()
    expectNoWrites()
  })

  it.each(['providerId', 'modelId'] as const)('拒绝非字符串字段 %s', async key => {
    await expect(setGateway({ [key]: 123 })).rejects.toThrow('模型网关参数无效')
    expect(mockModelGatewayOptions).not.toHaveBeenCalled()
    expectNoWrites()
  })

  it.each([0, 65536, 3000.5, '3000', null])('拒绝无效端口 %s', async port => {
    await expect(setGateway({ port })).rejects.toThrow('模型网关端口无效')
    expect(mockModelGatewayOptions).not.toHaveBeenCalled()
    expectNoWrites()
  })

  it('合法输入在工作空间缺失时拒绝，且不读写网关', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)

    await expect(setGateway({ enabled: false })).rejects.toThrow(C().uiMessages.workspaceNotReady)
    expect(mockModelGatewayOptions).not.toHaveBeenCalled()
    expect(mockModelGatewayState).not.toHaveBeenCalled()
    expectNoWrites()
  })
})

describe('SETTINGS_MODEL_GATEWAY_SET 候选补全与保存', () => {
  it('未启用且未提供 provider/model 时允许，不读取当前候选', async () => {
    await expect(setGateway({})).resolves.toBe(APPLY_RESULT)

    expect(mockModelGatewayOptions).toHaveBeenCalledExactlyOnceWith()
    expect(mockModelGatewayState).not.toHaveBeenCalled()
    expect(mockSaveModelGatewaySettings).toHaveBeenCalledExactlyOnceWith({
      enabled: undefined,
      providerId: undefined,
      modelId: undefined,
      requireAuth: undefined,
      lan: undefined,
      port: undefined
    })
    expect(mockApplyModelGateway).toHaveBeenCalledExactlyOnceWith(USER_DATA_DIR)
  })

  it('enabled=false 且无 provider/model 时同样跳过候选校验', async () => {
    await expect(setGateway({ enabled: false })).resolves.toBe(APPLY_RESULT)

    expect(mockModelGatewayState).not.toHaveBeenCalled()
    expect(mockSaveModelGatewaySettings).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }))
    expect(mockApplyModelGateway).toHaveBeenCalledWith(USER_DATA_DIR)
  })

  it('enabled=true 时使用当前 provider/model 补全并校验候选', async () => {
    await expect(setGateway({ enabled: true })).resolves.toBe(APPLY_RESULT)

    expect(mockModelGatewayState).toHaveBeenCalledExactlyOnceWith(USER_DATA_DIR)
    expect(mockSaveModelGatewaySettings).toHaveBeenCalledWith(expect.objectContaining({
      enabled: true,
      providerId: undefined,
      modelId: undefined
    }))
  })

  it('仅提供 provider 时从当前设置补全 model', async () => {
    await expect(setGateway({ providerId: 'provider-a' })).resolves.toBe(APPLY_RESULT)

    expect(mockModelGatewayState).toHaveBeenCalledExactlyOnceWith(USER_DATA_DIR)
    expect(mockSaveModelGatewaySettings).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'provider-a',
      modelId: undefined
    }))
  })

  it('仅提供 model 时从当前设置补全 provider', async () => {
    await expect(setGateway({ modelId: 'model-a' })).resolves.toBe(APPLY_RESULT)

    expect(mockModelGatewayState).toHaveBeenCalledExactlyOnceWith(USER_DATA_DIR)
    expect(mockSaveModelGatewaySettings).toHaveBeenCalledWith(expect.objectContaining({
      providerId: undefined,
      modelId: 'model-a'
    }))
  })

  it('显式合法 pair 优先于当前设置，保存全部白名单字段后 apply', async () => {
    mockModelGatewayState.mockResolvedValue({
      settings: { ...CURRENT_STATE.settings, modelId: 'missing-current-model' }
    })
    const input = {
      enabled: true,
      providerId: 'provider-b',
      modelId: 'model-b',
      requireAuth: false,
      lan: true,
      port: 65535
    }

    await expect(setGateway(input)).resolves.toBe(APPLY_RESULT)
    expect(mockSaveModelGatewaySettings).toHaveBeenCalledExactlyOnceWith(input)
    expect(mockApplyModelGateway).toHaveBeenCalledExactlyOnceWith(USER_DATA_DIR)
    expect(mockSaveModelGatewaySettings.mock.invocationCallOrder[0])
      .toBeLessThan(mockApplyModelGateway.mock.invocationCallOrder[0]!)
  })

  it('enabled=true 但当前候选不成对时拒绝', async () => {
    mockModelGatewayState.mockResolvedValue({
      settings: { ...CURRENT_STATE.settings, providerId: 'provider-a', modelId: 'model-b' }
    })

    await expect(setGateway({ enabled: true })).rejects.toThrow(C().modelGateway.ui.modelRequired)
    expectNoWrites()
  })

  it('显式 provider/model 不匹配时拒绝', async () => {
    await expect(setGateway({ providerId: 'provider-a', modelId: 'model-b' }))
      .rejects.toThrow(C().modelGateway.ui.modelRequired)
    expectNoWrites()
  })

  it.each([
    { providerId: 'provider-b' },
    { modelId: 'model-b' }
  ])('单侧候选与当前设置补全后不成对时拒绝：%j', async input => {
    await expect(setGateway(input)).rejects.toThrow(C().modelGateway.ui.modelRequired)
    expectNoWrites()
  })
})

describe('SETTINGS_MODEL_GATEWAY_ROTATE', () => {
  it('工作空间缺失时拒绝，且不轮换密钥', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)

    await expect(rotateGateway()).rejects.toThrow(C().uiMessages.workspaceNotReady)
    expect(mockRotateModelGatewayKey).not.toHaveBeenCalled()
  })

  it('正常返回轮换结果，并传入 userData 路径', async () => {
    await expect(rotateGateway()).resolves.toBe(ROTATE_RESULT)
    expect(mockRotateModelGatewayKey).toHaveBeenCalledExactlyOnceWith(USER_DATA_DIR)
  })
})
