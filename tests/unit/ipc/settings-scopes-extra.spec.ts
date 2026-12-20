/**
 * 代理作用域矩阵保存（SETTINGS_SCOPES_SAVE）单元测试：
 * - 领域与作用域兼容性：小说/剧本领域代理只能 novel/both，全局代理只能 list/both；
 *   不兼容组合入口即拒，不落盘不广播（避免保存后在所有窗口被静默过滤）
 * - 合法保存：全量覆盖语义写盘、返回 { success, warnings } 并广播 customAgents
 * - 警示：既有矩阵中目录映射引用的代理被置为 list、以及矩阵无任何小说侧可用代理时返回对应文案
 * - 非法 scope 值拒绝且不落盘
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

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

const { mockGetWorkspaceRoot, mockReadAppConfig, mockReadAppConfigStrict, mockMigrateWorkspace, mockGetAppConfigDir } = vi.hoisted(() => ({
  mockGetWorkspaceRoot: vi.fn(),
  mockReadAppConfig: vi.fn(),
  mockReadAppConfigStrict: vi.fn(),
  mockMigrateWorkspace: vi.fn(),
  mockGetAppConfigDir: vi.fn()
}))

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

let workRoot = ''

beforeEach(async () => {
  handlers.clear()
  vi.clearAllMocks()
  workRoot = await mkdtemp(join(tmpdir(), 'inkmind-scopes-'))
  await mkdir(join(workRoot, '.inkmind'), { recursive: true })
  mockReadJson.mockReset()
  mockWriteJson.mockReset()
  mockReadJson.mockImplementation(async (_path: unknown, fallback: unknown) => fallback)
  mockWriteJson.mockResolvedValue(undefined)
  mockGetWorkspaceRoot.mockResolvedValue(workRoot)
  mockGetAppConfigDir.mockReturnValue(join(tmpdir(), 'inkmind-unit-cfg'))
  mockSafeStorageHelper.isAvailable.mockReturnValue(true)
  mockSafeStorageHelper.encrypt.mockReturnValue('encrypted-key')
  mockSafeStorageHelper.decrypt.mockReturnValue('decrypted-key')
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  registerSettingsIpc(mockWindowManager)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(workRoot, { recursive: true, force: true })
})

describe('settings:scopes:save（作用域矩阵）', () => {
  it('领域不兼容的组合入口即拒：小说/剧本代理不可设 list，全局助手不可设 novel；不落盘不广播', async () => {
    const handler = getHandler(C().ipcChannels.SETTINGS_SCOPES_SAVE)
    await expect(handler({}, { rows: [{ agentId: C().agents.novelWriterId, scope: 'list' }] }))
      .rejects.toThrow('作用域不能设为 list')
    await expect(handler({}, { rows: [{ agentId: 'screenplay-writer', scope: 'list' }] }))
      .rejects.toThrow('剧本领域')
    await expect(handler({}, { rows: [{ agentId: C().globalAssistant.agentId, scope: 'novel' }] }))
      .rejects.toThrow('作用域不能设为 novel')
    expect(mockWriteJson).not.toHaveBeenCalled()
    expect(mockWindowManager.broadcastRendererConfigChanged).not.toHaveBeenCalled()
  })

  it('合法保存：小说代理 novel/both、全局助手 list/both 均接受并广播', async () => {
    const handler = getHandler(C().ipcChannels.SETTINGS_SCOPES_SAVE)
    const result = await handler({}, {
      rows: [
        { agentId: C().agents.novelWriterId, scope: 'both' },
        { agentId: C().globalAssistant.agentId, scope: 'list' },
      ],
    })
    expect(result).toEqual({ success: true, warnings: [] })
    expect(mockWriteJson).toHaveBeenCalledWith(
      join(workRoot, '.inkmind', 'agents', C().paths.scopeMatrixFile),
      expect.objectContaining({ [C().agents.novelWriterId]: 'both', [C().globalAssistant.agentId]: 'list' }),
    )
    expect(mockWindowManager.broadcastRendererConfigChanged).toHaveBeenCalledWith({ kind: 'customAgents' })
  })

  it('既有矩阵遗留不兼容条目（全部 list）：保存合法行后仍返回目录映射与无小说代理警示', async () => {
    const legacy = Object.fromEntries([...agentIds()].map(agentId => [agentId, 'list']))
    await mkdir(join(workRoot, '.inkmind', 'agents'), { recursive: true })
    await writeFile(join(workRoot, '.inkmind', 'agents', C().paths.scopeMatrixFile), JSON.stringify(legacy), 'utf-8')
    const handler = getHandler(C().ipcChannels.SETTINGS_SCOPES_SAVE)
    const result = await handler({}, { rows: [{ agentId: C().globalAssistant.agentId, scope: 'list' }] })
    expect(result.success).toBe(true)
    expect(result.warnings.some((w: string) => w.includes(C().agents.labels[C().agents.novelWriterId]) && w.includes('目录映射'))).toBe(true)
    expect(result.warnings.some((w: string) => w.includes('小说工作台将无可用代理'))).toBe(true)
  })

  it('非法 scope 值拒绝且不落盘', async () => {
    const handler = getHandler(C().ipcChannels.SETTINGS_SCOPES_SAVE)
    await expect(handler({}, { rows: [{ agentId: 'novel-writer', scope: 'everywhere' }] }))
      .rejects.toThrow('作用域必须是 list/novel/both')
    expect(mockWriteJson).not.toHaveBeenCalled()
  })
})
