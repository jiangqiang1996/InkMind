/**
 * 07-settings 代理作用域矩阵保存警示单元测试（方案 §3.3 目录映射防绕过 + §六风险表）
 *
 * 覆盖 SETTINGS_SCOPES_SAVE 返回 { success, warnings }（文案模板真源 C().agents.scopeWarnings）：
 * - 目录映射引用 writer（出厂 正文/ → writer）且提交 writer=list →
 *   warnings 含 writer 中文名与目录映射文案
 * - 全部代理提交 list → warnings 含「小说工作台将无可用代理」文案
 * - 正常提交（writer=novel）→ warnings 为空
 * - 非法 scope 值拒绝（不落盘）
 *
 * mock 体系与 settings-matrix-extra.spec.ts 同款（electron/workspace-init/safe-storage/json-ops 桩）；
 * 工作空间矩阵与目录映射文件缺失 → effectiveScopes/effectiveDirectoryMapping 回退真实出厂捆绑
 * （builtin-defaults 直读 defaults/，与生产「未种子工作空间」同口径）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// handler 返回类型不统一（各 IPC 结构不同），测试中按需断言，故保留 any
const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => any>())

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    })
  },
  // settings.ts 顶层还解构 app/BrowserWindow/dialog（导出/导入等 handler 运行期消费，本文件不触发）
  app: { getVersion: vi.fn(() => '0.0.0-test'), getPath: vi.fn(() => '/mock') },
  BrowserWindow: { getAllWindows: vi.fn(() => []), getFocusedWindow: vi.fn(() => null) },
  dialog: { showSaveDialog: vi.fn(), showOpenDialog: vi.fn(), showMessageBox: vi.fn() }
}))

const { mockGetWorkspaceRoot, mockReadAppConfig, mockReadAppConfigStrict, mockMigrateWorkspace, mockGetAppConfigDir } = vi.hoisted(() => ({
  mockGetWorkspaceRoot: vi.fn(),
  mockReadAppConfig: vi.fn(),
  mockReadAppConfigStrict: vi.fn(),
  mockMigrateWorkspace: vi.fn(),
  mockGetAppConfigDir: vi.fn()
}))

// 与 settings-matrix-extra.spec.ts 同款：迁移入口走严格读取，宽容版由 theme.ts 只读路径导入，两者均需提供
vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: mockGetWorkspaceRoot,
  readAppConfig: mockReadAppConfig,
  readAppConfigStrict: mockReadAppConfigStrict,
  migrateWorkspace: mockMigrateWorkspace,
  getAppConfigDir: mockGetAppConfigDir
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

// Import after mocks
import { registerSettingsIpc } from '../../../src/main/ipc/settings.js'
import { C } from '../../../src/shared/app-config.js'
import { agentIds } from '../../../src/shared/types/agent.js'
import type { WindowManager } from '../../../src/main/window-manager'

const mockWindowManager = {
  closeNovelWindow: vi.fn(),
  getWebContents: vi.fn(() => null),
  getListWebContents: vi.fn(() => ({ send: vi.fn() })),
  broadcastRendererConfigChanged: vi.fn(),
} as unknown as WindowManager

function getHandler(channel: string) {
  const h = handlers.get(channel)
  if (!h) throw new Error(`Handler not found for channel: ${channel}`)
  return h
}

beforeEach(() => {
  handlers.clear()
  vi.clearAllMocks()
  mockReadJson.mockReset()
  mockWriteJson.mockReset()
  // 全路径回退调用方默认值：scope-matrix/directory-mapping 均按缺失处理 → 回退真实出厂捆绑
  mockReadJson.mockImplementation(async (_path: unknown, fallback: unknown) => fallback)
  mockWriteJson.mockResolvedValue(undefined)
  mockGetWorkspaceRoot.mockResolvedValue('/mock/root')
  mockGetAppConfigDir.mockReturnValue(join(tmpdir(), 'inkmind-unit-cfg'))
  mockSafeStorageHelper.isAvailable.mockReturnValue(true)
  mockSafeStorageHelper.encrypt.mockReturnValue('encrypted-key')
  mockSafeStorageHelper.decrypt.mockReturnValue('decrypted-key')
  // 出厂捆绑读取与回退路径均有 console.warn 留痕；静音防污染（行为经返回值断言）
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  registerSettingsIpc(mockWindowManager)
})

afterEach(() => {
  vi.restoreAllMocks()
})

/** 全部代理提交 list（§六风险表「scope 配置改坏」形态） */
function allListRows(): Array<{ agentId: string; scope: string }> {
  return [...agentIds()].map(agentId => ({ agentId, scope: 'list' }))
}

describe('settings:scopes:save 警示（warnings）', () => {
  it('目录映射引用 writer 且提交 writer=list：warnings 含 writer 中文名与目录映射文案', async () => {
    const handler = getHandler(C().ipcChannels.SETTINGS_SCOPES_SAVE)
    const result = await handler({}, { rows: [{ agentId: C().agents.novelWriterId, scope: 'list' }] })
    expect(result.success).toBe(true)
    // 契约：warnings 为字符串数组（渲染层 store 直读 result.warnings ?? []）
    expect(Array.isArray(result.warnings)).toBe(true)
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toContain(C().agents.labels[C().agents.novelWriterId])
    expect(result.warnings[0]).toContain('目录映射')
    // 作用域影响各窗口代理选择器：保存即广播（不依赖配置目录监听是否存活）
    expect(mockWindowManager.broadcastRendererConfigChanged).toHaveBeenCalledWith({ kind: 'customAgents' })
  })

  it('全部代理提交 list：warnings 含「小说工作台将无可用代理」文案', async () => {
    const handler = getHandler(C().ipcChannels.SETTINGS_SCOPES_SAVE)
    const result = await handler({}, { rows: allListRows() })
    expect(result.success).toBe(true)
    expect(Array.isArray(result.warnings)).toBe(true)
    expect(result.warnings.some((w: string) => w.includes('小说工作台将无可用代理'))).toBe(true)
  })

  it('正常提交（writer 保持 novel 域）：warnings 为空', async () => {
    const handler = getHandler(C().ipcChannels.SETTINGS_SCOPES_SAVE)
    const result = await handler({}, { rows: [{ agentId: C().agents.novelWriterId, scope: 'novel' }] })
    expect(result.success).toBe(true)
    expect(Array.isArray(result.warnings)).toBe(true)
    expect(result.warnings).toEqual([])
  })

  it('非法 scope 值拒绝且不落盘', async () => {
    const handler = getHandler(C().ipcChannels.SETTINGS_SCOPES_SAVE)
    await expect(handler({}, { rows: [{ agentId: 'novel-writer', scope: 'everywhere' }] }))
      .rejects.toThrow('作用域必须是 list/novel/both')
    expect(mockWriteJson).not.toHaveBeenCalled()
  })
})
