/**
 * ipc/agent 作用域裁决补充单元测试（方案 §3.3 裁决点：AGENT_SWITCH/AGENT_CHAT）
 *
 * 覆盖点（assertAgentScopeForSender 走真实实现，错误文案真源 src/main/ipc/agent-scope.ts）：
 * - 工作空间矩阵把 global 收窄为 list 域 → 小说窗 AGENT_SWITCH/AGENT_CHAT 拒绝，
 *   文案「代理「全局助手」不可在小说工作台使用」，sessionManager 不被触达
 * - 小说窗 sender 传 novel 域代理（writer）→ 放行到后续逻辑（switchAgent/chat 被调用）
 * - 出厂作用域矩阵全 both（含 global）→ 小说窗放行 global（默认矩阵真源生效）
 *
 * mock 体系与 agent.spec.ts 同款（electron ipcMain.handle 捕获 + session-manager 桩）；
 * 作用域矩阵用真实临时文件系统（effectiveScopes 生产读取路径）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rmWithRetry } from '../../helpers/cleanup'
import type { WindowManager } from '../../../src/main/window-manager'
import { C } from '@shared/app-config'
import { INKMIND_DIR } from '../../../src/shared/protocol'

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())

vi.mock('electron', () => ({
  app: { isPackaged: false },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    })
  }
}))

const { mockSessionManager } = vi.hoisted(() => ({
  mockSessionManager: {
    chat: vi.fn(),
    switchAgent: vi.fn(),
    newSession: vi.fn(),
    clearSession: vi.fn(),
    abort: vi.fn(),
    resolveByPath: vi.fn(),
    listAgents: vi.fn(),
    listVersions: vi.fn(),
    getVersionDiff: vi.fn(),
    rollbackVersion: vi.fn(),
    getLiveSession: vi.fn(),
    resolveSessionAgent: vi.fn(),
    currentPersistKey: vi.fn((novelId: string, sessionId: string) => `inkmind:${novelId}::${sessionId}`)
  }
}))

vi.mock('../../../src/main/agent/session-manager.js', () => {
  const MockSessionManager = function MockSessionManager(this: unknown) {
    return mockSessionManager
  }
  return {
    SessionManager: MockSessionManager,
    persistentSessionId: (novelId: string, historyKey: string) => `inkmind:${novelId}::${historyKey}`
  }
})

const { mockDescribeEffectiveModel, mockGetWorkspaceRoot, mockCreateDshSession } = vi.hoisted(() => ({
  mockDescribeEffectiveModel: vi.fn(),
  mockGetWorkspaceRoot: vi.fn(),
  mockCreateDshSession: vi.fn(),
}))

vi.mock('../../../src/main/agent/dsh-runtime.js', () => ({
  describeEffectiveModel: mockDescribeEffectiveModel,
  createDshSession: mockCreateDshSession,
}))
vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getWorkspaceRoot: mockGetWorkspaceRoot,
}))

import { registerAgentIpc } from '../../../src/main/ipc/agent.js'

const getNovelIdByWebContents = vi.fn<() => string | null>()
const mockWindowManager = {
  getNovelIdByWebContents,
  getNovelCwd: () => '/novel',
  getWebContents: () => ({ send: vi.fn() }),
  onNovelWindowClosed: vi.fn(() => () => undefined)
} as unknown as WindowManager

function getHandler(channel: string) {
  const h = handlers.get(channel)
  if (!h) throw new Error(`Handler not found for channel: ${channel}`)
  return h
}

// 小说窗 sender（getNovelIdByWebContents 命中 = novel 域）
const novelWindowEvent = { sender: {} }
const GLOBAL_ID = C().globalAssistant.agentId
const DENY_MESSAGE = `代理「${C().agents.labels[GLOBAL_ID]}」不可在小说工作台使用`

let workspaceRoot: string

beforeEach(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'inkmind-ipc-agent-scope-'))
  handlers.clear()
  vi.clearAllMocks()
  getNovelIdByWebContents.mockReturnValue('novel-1')
  // 工作空间就绪但无矩阵副本：effectiveScopes 回退出厂捆绑（全部 both）
  mockGetWorkspaceRoot.mockResolvedValue(workspaceRoot)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  registerAgentIpc(mockWindowManager)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rmWithRetry(workspaceRoot)
})

/** 工作空间作用域矩阵落盘（.inkmind/agents/scope-matrix.json，persistScopes 同构扁平形状） */
async function seedScopeMatrix(matrix: Record<string, string>): Promise<void> {
  const dir = join(workspaceRoot, INKMIND_DIR, C().paths.agentDir)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, C().paths.scopeMatrixFile), JSON.stringify(matrix), 'utf-8')
}

describe('AGENT_SWITCH / AGENT_CHAT 作用域裁决（小说窗 sender）', () => {
  it('矩阵把 global 收窄为 list 域：AGENT_SWITCH 拒绝且不触达 switchAgent', async () => {
    await seedScopeMatrix({ [GLOBAL_ID]: 'list' })
    const handler = getHandler(C().ipcChannels.AGENT_SWITCH)
    await expect(handler(novelWindowEvent, { agentId: GLOBAL_ID })).rejects.toThrow(DENY_MESSAGE)
    expect(mockSessionManager.switchAgent).not.toHaveBeenCalled()
  })

  it('矩阵把 global 收窄为 list 域：AGENT_CHAT 拒绝且不触达 chat', async () => {
    await seedScopeMatrix({ [GLOBAL_ID]: 'list' })
    mockSessionManager.chat.mockResolvedValue({ accepted: true })
    const handler = getHandler(C().ipcChannels.AGENT_CHAT)
    await expect(handler(novelWindowEvent, { agentId: GLOBAL_ID, text: 'hello' })).rejects.toThrow(DENY_MESSAGE)
    expect(mockSessionManager.chat).not.toHaveBeenCalled()
  })

  it('矩阵把 writer 收窄为 list 域：小说窗同样拒绝（双向裁决同源）', async () => {
    await seedScopeMatrix({ writer: 'list' })
    const handler = getHandler(C().ipcChannels.AGENT_SWITCH)
    await expect(handler(novelWindowEvent, { agentId: 'writer' }))
      .rejects.toThrow(`代理「${C().agents.labels.writer}」不可在${C().agents.scopeLabels.novel}使用`)
    expect(mockSessionManager.switchAgent).not.toHaveBeenCalled()
  })

  it('AGENT_SWITCH 传 novel 域代理 writer：放行到 switchAgent', async () => {
    mockSessionManager.switchAgent.mockResolvedValue({ success: true })
    const handler = getHandler(C().ipcChannels.AGENT_SWITCH)
    const result = await handler(novelWindowEvent, { agentId: 'writer' })
    expect(result).toEqual({ success: true })
    expect(mockSessionManager.switchAgent).toHaveBeenCalledWith('novel-1', 'writer', undefined)
  })

  it('AGENT_CHAT 传 novel 域代理 writer：放行到 chat（不报作用域错）', async () => {
    mockSessionManager.chat.mockResolvedValue({ accepted: true })
    const handler = getHandler(C().ipcChannels.AGENT_CHAT)
    await handler(novelWindowEvent, { agentId: 'writer', text: 'hello' })
    expect(mockSessionManager.chat).toHaveBeenCalledWith('novel-1', expect.objectContaining({ agentId: 'writer' }))
  })

  it('出厂矩阵默认 list：小说窗 AGENT_SWITCH 拒 global（无工作空间副本时回退出厂）', async () => {
    const handler = getHandler(C().ipcChannels.AGENT_SWITCH)
    await expect(handler(novelWindowEvent, { agentId: GLOBAL_ID }))
      .rejects.toThrow(`代理「${C().agents.labels[C().globalAssistant.agentId as 'global'] ?? '全局助手'}」不可在${C().agents.scopeLabels.novel}使用`)
    expect(mockSessionManager.switchAgent).not.toHaveBeenCalled()
  })

  it('矩阵覆盖 global=both：小说窗 AGENT_SWITCH 放行 global（工作空间矩阵真源生效）', async () => {
    await seedScopeMatrix({ [GLOBAL_ID]: 'both' })
    mockSessionManager.switchAgent.mockResolvedValue({ success: true })
    const handler = getHandler(C().ipcChannels.AGENT_SWITCH)
    await handler(novelWindowEvent, { agentId: GLOBAL_ID })
    expect(mockSessionManager.switchAgent).toHaveBeenCalledWith('novel-1', GLOBAL_ID, undefined)
  })
})
