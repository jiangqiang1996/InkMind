/**
 * agent:approval:respond IPC：归属裁决 + 决定回填（审批宿主桥的窗口侧入口）。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { WindowManager } from '../../../src/main/window-manager'
import { C } from '../../../src/shared/app-config'

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())

vi.mock('electron', () => ({
  app: { isPackaged: false },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    }),
  },
}))

const { mockSessionManager } = vi.hoisted(() => ({
  mockSessionManager: {
    chat: vi.fn(), switchAgent: vi.fn(), newSession: vi.fn(), clearSession: vi.fn(), abort: vi.fn(),
    resolveByPath: vi.fn(), listAgents: vi.fn(), listVersions: vi.fn(), getVersionDiff: vi.fn(), rollbackVersion: vi.fn(),
  },
}))
vi.mock('../../../src/main/agent/session-manager.js', () => {
  const MockSessionManager = function MockSessionManager(this: unknown) { return mockSessionManager }
  return { SessionManager: MockSessionManager, persistentSessionId: (novelId: string, historyKey: string) => `inkmind:${novelId}::${historyKey}` }
})
vi.mock('../../../src/main/agent/dsh-runtime.js', () => ({ describeEffectiveModel: vi.fn(), createDshSession: vi.fn() }))
vi.mock('../../../src/main/fs/workspace-init.js', () => ({ getWorkspaceRoot: vi.fn(async () => null) }))

const { mockGetAgentIdentity } = vi.hoisted(() => ({ mockGetAgentIdentity: vi.fn() }))
vi.mock('../../../src/main/agent/dsh-tools.js', () => ({
  getAgentIdentity: mockGetAgentIdentity,
  setAgentIdentity: vi.fn(),
  registerInkMindGlobalTools: vi.fn(() => () => undefined),
}))
vi.mock('../../../src/main/renderer-events.js', () => ({
  sendRendererEvent: (target: { isDestroyed?: () => boolean; send: (channel: string, payload?: unknown) => void }, channel: string, payload?: unknown) => {
    if (!target || target.isDestroyed?.()) return false
    target.send(channel, payload)
    return true
  },
}))
vi.mock('../../../src/main/settings/runtime-settings.js', () => ({
  // 本用例只测「审批卡窗口侧应答桥」，与权限档位语义无关：取出厂缺省 workspace-write。
  // （read-only 下文件写入由沙箱直接拒绝、不再推卡，用 write 造卡会与那条产品口径冲突。）
  getApprovalMode: vi.fn(async () => 'workspace-write'),
  onSettingsUpdated: vi.fn(() => () => undefined),
}))

import { registerAgentIpc } from '../../../src/main/ipc/agent.js'
import { attachApprovalAnswerer } from '../../../src/main/agent/approval-host.js'

function fakeWebContents() {
  return { destroyed: false, sent: [] as Array<{ channel: string; payload: unknown }>, isDestroyed() { return this.destroyed }, send(channel: string, payload: unknown) { this.sent.push({ channel, payload }) } }
}

const novelWc = fakeWebContents()
const otherWc = fakeWebContents()
const windowManager = {
  getNovelIdByWebContents: vi.fn(() => 'novel-1'),
  getNovelCwd: vi.fn(() => '/novel'),
  getWebContents: vi.fn(() => novelWc),
  getConversationHostWebContents: vi.fn(() => novelWc),
  onNovelWindowClosed: vi.fn(() => () => undefined),
  isKnownRenderer: vi.fn(() => true),
  getNovelCwdByEvent: vi.fn(() => '/novel'),
} as unknown as WindowManager

let ask: ((request: unknown) => Promise<unknown>) | null = null

beforeEach(() => {
  handlers.clear()
  vi.clearAllMocks()
  novelWc.sent.length = 0
  const wm = windowManager as unknown as Record<string, ReturnType<typeof vi.fn>>
  wm.getConversationHostWebContents.mockReturnValue(novelWc)
  wm.getNovelIdByWebContents.mockReturnValue('novel-1')
  wm.getNovelCwd.mockReturnValue('/novel')
  wm.getWebContents.mockReturnValue(novelWc)
  wm.getNovelCwdByEvent.mockReturnValue('/novel')
  mockGetAgentIdentity.mockReturnValue({
    agentId: 'novel-writer',
    cwd: '/novel',
    agentDir: '/novel/.inkmind',
    scope: { novelId: 'novel-1', sessionId: 's1', taskId: 't1', hostSurface: 'novel' },
    allowedTools: ['write'],
  })
  const ctx = { on: (name: string, listener: (request: unknown) => Promise<unknown>) => { if (name === 'approval/request') ask = listener; return () => undefined } }
  attachApprovalAnswerer(ctx as never)
  registerAgentIpc(windowManager)
})

const respond = (event: unknown, data: unknown) => (handlers.get(C().ipcChannels.AGENT_APPROVAL_RESPOND)!)(event, data)

describe('agent:approval:respond', () => {
  it('归属窗口可作答；决定回填为 allowed-once', async () => {
    const pending = ask!({ agent: { __agent: true }, toolName: 'write' })
    await vi.waitFor(() => expect(novelWc.sent.some(item => item.channel === C().ipcChannels.AGENT_APPROVAL_ASKED)).toBe(true))
    const asked = novelWc.sent.find(item => item.channel === C().ipcChannels.AGENT_APPROVAL_ASKED)
    expect(asked).toBeTruthy()
    const requestId = (asked!.payload as { requestId: string }).requestId
    await expect(respond({ sender: novelWc }, { requestId, decision: 'allow' })).resolves.toEqual({ success: true })
    await expect(pending).resolves.toBe('allowed-once')
  })

  it('异窗口代答被拒；非法决定被拒；已结算请求返回 success:false', async () => {
    const pending = ask!({ agent: { __agent: true }, toolName: 'write' })
    await vi.waitFor(() => expect(novelWc.sent.some(item => item.channel === C().ipcChannels.AGENT_APPROVAL_ASKED)).toBe(true))
    const requestId = (novelWc.sent.find(item => item.channel === C().ipcChannels.AGENT_APPROVAL_ASKED)!.payload as { requestId: string }).requestId
    await expect(respond({ sender: otherWc }, { requestId, decision: 'allow' })).rejects.toThrow('审批请求不属于当前窗口')
    await expect(respond({ sender: novelWc }, { requestId, decision: 'maybe' })).rejects.toThrow('审批决定无效')
    await expect(respond({ sender: novelWc }, { requestId, decision: 'reject' })).resolves.toEqual({ success: true })
    await expect(pending).resolves.toBe('rejected')
    await expect(respond({ sender: novelWc }, { requestId, decision: 'allow' })).rejects.toThrow('审批请求不属于当前窗口')
  })
})
