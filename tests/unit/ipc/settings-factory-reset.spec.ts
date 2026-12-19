/**
 * 07-settings IPC：全局恢复出厂设置两段式处理器单元测试
 *
 * 覆盖（执行段 SETTINGS_FACTORY_RESET / 重启段 SETTINGS_FACTORY_RESET_RESTART）：
 * - 前置拒绝：无工作空间 / 在途 AI 任务 / 流水线运行 / 导入进行中 / 执行中重入；
 * - 关窗中止：小说窗口未保存确认被取消（仍存活）→ 中文拒绝且不进入清盘；
 * - 成功路径：清盘 + 常量快照重载 + 主题内存态对账，返回 success；
 * - 重启段：未执行重置即重启 → 拒绝；测试会话不重启（restarted:false）；
 *   生产会话按 factoryReset.restartDelayMs 延迟调度 app.relaunch + app.quit，重复请求不重复调度。
 *
 * 清盘文件语义由 tests/unit/fs/factory-reset.spec.ts 覆盖；本文件只钉编排与守卫。
 * 用例依赖定义顺序（模块级「已执行」完成标记跨用例共享）：未执行前置校验用例置于最前。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

// handler 返回类型不统一，测试中按需断言，故保留 any（与 settings.spec.ts 同口径）
const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => any>())

const { mockAppRelaunch, mockAppQuit } = vi.hoisted(() => ({
  mockAppRelaunch: vi.fn(),
  mockAppQuit: vi.fn(),
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    }),
  },
  shell: { openPath: vi.fn() },
  app: { relaunch: mockAppRelaunch, quit: mockAppQuit },
}))

const {
  mockGetWorkspaceRoot,
  mockReadAppConfig,
  mockReadAppConfigStrict,
  mockWriteAppConfig,
  mockMigrateWorkspace,
  mockGetAppConfigDir,
} = vi.hoisted(() => ({
  mockGetWorkspaceRoot: vi.fn(),
  mockReadAppConfig: vi.fn(),
  mockReadAppConfigStrict: vi.fn(),
  mockWriteAppConfig: vi.fn(),
  mockMigrateWorkspace: vi.fn(),
  mockGetAppConfigDir: vi.fn(),
}))

// 工作空间读取全部桩化：本文件不落真实磁盘（清盘语义另有 fs 层用例）
vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: mockGetWorkspaceRoot,
  readAppConfig: mockReadAppConfig,
  readAppConfigStrict: mockReadAppConfigStrict,
  writeAppConfig: mockWriteAppConfig,
  migrateWorkspace: mockMigrateWorkspace,
  getAppConfigDir: mockGetAppConfigDir,
}))

const { mockResetWorkspaceToFactory } = vi.hoisted(() => ({ mockResetWorkspaceToFactory: vi.fn() }))
vi.mock('../../../src/main/fs/factory-reset.js', () => ({
  resetWorkspaceToFactory: mockResetWorkspaceToFactory,
}))

const { mockReloadAppConstants } = vi.hoisted(() => ({ mockReloadAppConstants: vi.fn() }))
vi.mock('../../../src/main/app-config.js', () => ({ reloadAppConstants: mockReloadAppConstants }))

const { mockInitThemeFromConfig } = vi.hoisted(() => ({ mockInitThemeFromConfig: vi.fn() }))
vi.mock('../../../src/main/theme.js', () => ({
  applyThemeVariant: vi.fn(),
  applyThemePalette: vi.fn(),
  getCurrentThemeVariant: vi.fn(() => 'light'),
  getCurrentThemePalette: vi.fn(() => 'ink'),
  initThemeFromConfig: mockInitThemeFromConfig,
}))

// 会话管理器单例（getSessionManager 每次读取可变引用：用例按需切忙/闲）
const sessionRef = vi.hoisted(() => ({ manager: null as null | { hasActiveTasks: () => boolean } }))
vi.mock('../../../src/main/ipc/agent.js', () => ({
  getSessionManager: () => sessionRef.manager,
}))

const { mockHasActiveRun } = vi.hoisted(() => ({ mockHasActiveRun: vi.fn() }))
vi.mock('../../../src/main/pipeline/run-registry.js', () => ({
  hasActiveRun: mockHasActiveRun,
  hasActiveRunForPipeline: vi.fn(() => false),
  activeRunHandle: vi.fn(() => undefined),
  liveRun: vi.fn(() => undefined),
}))

const { mockIsImportRunning } = vi.hoisted(() => ({ mockIsImportRunning: vi.fn() }))
vi.mock('../../../src/main/agent/import-staging.js', () => ({
  isImportRunning: mockIsImportRunning,
}))

const { mockHasForeignLiveLease } = vi.hoisted(() => ({ mockHasForeignLiveLease: vi.fn(async () => false) }))
vi.mock('../../../src/main/pipeline/records.js', () => ({
  hasForeignLiveLease: mockHasForeignLiveLease,
}))
const { mockHasForeignLiveTaskLease } = vi.hoisted(() => ({ mockHasForeignLiveTaskLease: vi.fn(() => false) }))
vi.mock('../../../src/main/fs/background-lease.js', () => ({
  hasForeignLiveTaskLease: mockHasForeignLiveTaskLease,
}))

// 运行时/目录类依赖桩化（与 settings.spec.ts 同口径：本文件不 boot 真实运行时与官方目录）
vi.mock('../../../src/main/agent/dsh-runtime.js', () => ({
  reloadWebTools: vi.fn(),
  runtimeToolNames: vi.fn(() => []),
  runtimeToolSchemas: vi.fn(() => []),
}))
vi.mock('../../../src/main/agent/provider-catalog.js', () => ({
  listCatalogProviders: vi.fn(() => []),
  getCatalogProvider: vi.fn(),
  catalogModelIds: vi.fn(() => new Set()),
  catalogProviderSelectable: vi.fn(() => false),
}))
vi.mock('../../../src/main/safe-storage.js', () => ({
  SafeStorageHelper: { isAvailable: vi.fn(() => true), encrypt: vi.fn(), decrypt: vi.fn() },
}))

import { registerSettingsIpc } from '../../../src/main/ipc/settings.js'
import { C } from '../../../src/shared/app-config.js'
import type { WindowManager } from '../../../src/main/window-manager'
import type { FactoryResetReport } from '../../../src/main/fs/factory-reset.js'

const FR_UI = C().factoryReset.ui

const REPORT: FactoryResetReport = { removedEntries: ['agent-presets.yml'], failures: [], agentsMdRemoved: true }

/**
 * WindowManager 替身：closeNovelWindow 返回窗口对象，waitForWindowClosed 兑现「关闭完成」——
 * 默认兑现后窗口进入已销毁态（用户正常关窗）；cancelClose=true 时窗口始终存活（未保存确认被取消）。
 */
function makeWindowManager(options: { cancelClose?: boolean } = {}) {
  let destroyed = false
  const win = { isDestroyed: () => destroyed, on: vi.fn() }
  const cancel = options.cancelClose === true
  return {
    listNovelWindowIds: vi.fn(() => ['n1']),
    closeNovelWindow: vi.fn(() => win),
    waitForWindowClosed: vi.fn(async () => { if (!cancel) destroyed = true }),
    // 真实实现（WindowManager.closeAllNovelWindows）：串行关闭并等 closed；窗口仍存活即中止清盘
    closeAllNovelWindows: vi.fn(async () => {
      if (!cancel) destroyed = true
      if (!destroyed) throw new Error(C().factoryReset.ui.closeWindowFailed)
    }),
    getWebContents: vi.fn(() => null),
    getListWebContents: vi.fn(() => null),
    broadcastRendererConfigChanged: vi.fn(),
    hasBackgroundCwd: vi.fn(() => false),
  } as unknown as WindowManager
}

function getHandler(channel: string) {
  const handler = handlers.get(channel)
  if (!handler) throw new Error(`Handler not found for channel: ${channel}`)
  return handler
}

const APPLY_CHANNEL = C().ipcChannels.SETTINGS_FACTORY_RESET
const RESTART_CHANNEL = C().ipcChannels.SETTINGS_FACTORY_RESET_RESTART

function resetCommonMocks() {
  handlers.clear()
  vi.clearAllMocks()
  sessionRef.manager = { hasActiveTasks: () => false }
  mockGetWorkspaceRoot.mockResolvedValue('/ws')
  mockReadAppConfigStrict.mockResolvedValue({ workspaceRoot: '/ws', novels: [{ id: 'n1', path: '/ws/n1' }], uiPreferences: {} })
  mockHasActiveRun.mockReturnValue(false)
  mockIsImportRunning.mockReturnValue(false)
  mockHasForeignLiveLease.mockResolvedValue(false)
  mockHasForeignLiveTaskLease.mockReturnValue(false)
  mockResetWorkspaceToFactory.mockResolvedValue(REPORT)
}

// ── 重启段前置校验必须发生在任何「已执行」用例之前（模块级完成标记跨用例共享，顺序敏感）──
describe('settings:factory-reset:restart（未执行重置即请求重启）', () => {
  it('拒绝并以中文原因返回', async () => {
    resetCommonMocks()
    registerSettingsIpc(makeWindowManager())
    await expect(getHandler(RESTART_CHANNEL)()).rejects.toThrow(FR_UI.restartWithoutReset)
    expect(mockAppRelaunch).not.toHaveBeenCalled()
    expect(mockAppQuit).not.toHaveBeenCalled()
  })
})

describe('settings:factory-reset（执行段）', () => {
  beforeEach(() => {
    resetCommonMocks()
    registerSettingsIpc(makeWindowManager())
  })

  it('无工作空间：中文拒绝且不触发清盘', async () => {
    mockGetWorkspaceRoot.mockResolvedValue(null)
    await expect(getHandler(APPLY_CHANNEL)()).rejects.toThrow(C().uiMessages.workspaceNotReady)
    expect(mockResetWorkspaceToFactory).not.toHaveBeenCalled()
  })

  it('有在途 AI 任务：忙拒', async () => {
    sessionRef.manager = { hasActiveTasks: () => true }
    await expect(getHandler(APPLY_CHANNEL)()).rejects.toThrow(FR_UI.busy)
    expect(mockResetWorkspaceToFactory).not.toHaveBeenCalled()
  })

  it('有流水线运行：忙拒', async () => {
    mockHasActiveRun.mockImplementation((novelId: string) => novelId === 'n1')
    await expect(getHandler(APPLY_CHANNEL)()).rejects.toThrow(FR_UI.busy)
    expect(mockResetWorkspaceToFactory).not.toHaveBeenCalled()
  })

  it('有导入进行中：忙拒', async () => {
    mockIsImportRunning.mockImplementation((novelId: string) => novelId === 'n1')
    await expect(getHandler(APPLY_CHANNEL)()).rejects.toThrow(FR_UI.busy)
    expect(mockResetWorkspaceToFactory).not.toHaveBeenCalled()
  })

  it('跨进程/后台车道忙拒：磁盘导入态 importing、流水线租约、后台任务租约与无窗后台会话', async () => {
    mockReadAppConfigStrict.mockResolvedValue({ workspaceRoot: '/ws', novels: [{ id: 'n1', path: '/ws/n1', importState: 'importing' }], uiPreferences: {} })
    await expect(getHandler(APPLY_CHANNEL)()).rejects.toThrow(FR_UI.busy)

    resetCommonMocks(); registerSettingsIpc(makeWindowManager())
    mockHasForeignLiveLease.mockResolvedValueOnce(true)
    await expect(getHandler(APPLY_CHANNEL)()).rejects.toThrow(FR_UI.busy)

    resetCommonMocks(); registerSettingsIpc(makeWindowManager())
    mockHasForeignLiveTaskLease.mockReturnValueOnce(true)
    await expect(getHandler(APPLY_CHANNEL)()).rejects.toThrow(FR_UI.busy)

    resetCommonMocks()
    const wm = makeWindowManager()
    ;(wm.hasBackgroundCwd as ReturnType<typeof vi.fn>).mockReturnValue(true)
    registerSettingsIpc(wm)
    await expect(getHandler(APPLY_CHANNEL)()).rejects.toThrow(FR_UI.busy)
    expect(mockResetWorkspaceToFactory).not.toHaveBeenCalled()
  })

  it('小说窗口关闭被取消（未保存确认）：中止并中文报因，不进入清盘', async () => {
    handlers.clear()
    registerSettingsIpc(makeWindowManager({ cancelClose: true }))
    await expect(getHandler(APPLY_CHANNEL)()).rejects.toThrow(FR_UI.closeWindowFailed)
    expect(mockResetWorkspaceToFactory).not.toHaveBeenCalled()
  })

  it('成功路径：清盘 + 常量重载 + 主题对账，返回 success 并置位完成标记', async () => {
    await expect(getHandler(APPLY_CHANNEL)()).resolves.toEqual({ success: true })
    expect(mockResetWorkspaceToFactory).toHaveBeenCalledWith('/ws')
    expect(mockReloadAppConstants).toHaveBeenCalled()
    expect(mockInitThemeFromConfig).toHaveBeenCalled()
  })

  it('执行中重入：并发第二次调用立即忙拒，第一次照常完成', async () => {
    const { promise, resolve } = Promise.withResolvers<FactoryResetReport>()
    mockResetWorkspaceToFactory.mockReturnValueOnce(promise)
    const first = getHandler(APPLY_CHANNEL)() as Promise<{ success: boolean }>
    await vi.waitFor(() => expect(mockResetWorkspaceToFactory).toHaveBeenCalled())
    await expect(getHandler(APPLY_CHANNEL)()).rejects.toThrow(FR_UI.busyRunning)
    resolve(REPORT)
    await expect(first).resolves.toEqual({ success: true })
  })
})

describe('settings:factory-reset:restart（重启段）', () => {
  beforeEach(async () => {
    resetCommonMocks()
    vi.stubEnv('NODE_ENV', 'test')
    registerSettingsIpc(makeWindowManager())
    // 自洽前置：本 describe 不依赖上方用例的执行顺序，先自行完成一次重置置位完成标记
    await getHandler(APPLY_CHANNEL)()
    vi.clearAllMocks()
  })

  it('测试会话：返回 restarted:false 且不调度重启', async () => {
    await expect(getHandler(RESTART_CHANNEL)()).resolves.toEqual({ success: true, restarted: false })
    expect(mockAppRelaunch).not.toHaveBeenCalled()
    expect(mockAppQuit).not.toHaveBeenCalled()
  })

  it('生产会话：按 restartDelayMs 延迟调度 relaunch + quit；重复请求不重复调度', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.useFakeTimers()
    // 运行期 dsh 引导会在主进程 env 上持久设置 ELECTRON_RUN_AS_NODE=1（agent/dsh-runtime.ts），
    // relaunch 继承当前进程环境：重启前必须清掉，否则新进程以 Node 语义执行入口、GUI 永不回来
    process.env.ELECTRON_RUN_AS_NODE = '1'
    try {
      await expect(getHandler(RESTART_CHANNEL)()).resolves.toEqual({ success: true, restarted: true })
      expect(mockAppRelaunch).not.toHaveBeenCalled()
      vi.advanceTimersByTime(C().factoryReset.restartDelayMs)
      expect(mockAppRelaunch).toHaveBeenCalledTimes(1)
      expect(mockAppQuit).toHaveBeenCalledTimes(1)
      expect(process.env.ELECTRON_RUN_AS_NODE).toBeUndefined()
      await getHandler(RESTART_CHANNEL)()
      vi.advanceTimersByTime(C().factoryReset.restartDelayMs)
      expect(mockAppRelaunch).toHaveBeenCalledTimes(1)
    } finally {
      delete process.env.ELECTRON_RUN_AS_NODE
      vi.useRealTimers()
      vi.unstubAllEnvs()
    }
  })
})
