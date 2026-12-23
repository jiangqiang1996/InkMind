/**
 * SessionManager 保留句柄与命令面临时会话单测。
 *
 * 覆盖：权限模式沙箱档位写入与广播、聊天收尾后的空闲保留句柄、保留句柄释放失败留痕、
 * `createCommandSession` 完整装配与直写车道归属清理、`listAgents` 作品类型过滤、
 * 待送达补投对账失败降级与事件转发异常兜底。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../../helpers/cleanup'

const fakeUserData = vi.hoisted(() => ({ path: '' }))
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  app: { getPath: vi.fn(() => fakeUserData.path), getVersion: vi.fn(() => '0.0.0-test') },
  safeStorage: { isEncryptionAvailable: vi.fn(() => false) },
}))

const mockRoot = vi.hoisted(() => ({ current: '' }))
vi.mock('../../../src/main/fs/workspace-init.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/main/fs/workspace-init.js')>()
  return { ...actual, getWorkspaceRoot: vi.fn(async () => mockRoot.current) }
})

const sent = vi.hoisted(() => [] as Array<{ channel: string; payload: Record<string, unknown> }>)
const NOVEL = 'retained-session-novel'

const mockSdk = vi.hoisted(() => ({
  createDshSession: vi.fn(),
}))
vi.mock('../../../src/main/agent/dsh-runtime.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/main/agent/dsh-runtime.js')>()
  return {
    ...actual,
    loadDshRuntime: vi.fn(async () => ({ createDshSession: mockSdk.createDshSession })),
    createDshSession: mockSdk.createDshSession,
  }
})

import { SessionManager } from '../../../src/main/agent/session-manager.js'
import { C } from '../../../src/shared/app-config.js'
import { sandboxModeForApproval } from '../../../src/shared/types/approval.js'
import { getApprovalMode } from '../../../src/main/settings/runtime-settings.js'
import type { WindowManager } from '../../../src/main/window-manager.js'

let root = ''
let novelDir = ''
let manager: SessionManager

const mockWindowManager = {
  getNovelCwd: (novelId: string) => (novelId === NOVEL ? novelDir : null),
  getWebContents: () => ({ send: (channel: string, payload: unknown) => sent.push({ channel, payload: payload as Record<string, unknown> }) }),
  onNovelWindowClosed: () => () => undefined,
} as unknown as WindowManager

function installSession(): {
  handle: Record<string, unknown>
  disposed: () => number
} {
  let disposeCount = 0
  const handle: Record<string, unknown> = {
    subscribe: () => () => {},
    prompt: async () => ({ text: 'ok', interrupted: false }),
    abort: vi.fn(),
    steer: vi.fn(() => 'dsh-steer'),
    followup: vi.fn(() => 'dsh-followup'),
    removePending: vi.fn(() => true),
    pending: vi.fn(() => ({ nextStep: [], nextTurn: [] })),
    dispose: vi.fn(async () => { disposeCount += 1 }),
    lastRunError: vi.fn(() => undefined),
    lastTurnEndReason: vi.fn(() => 'completed'),
    sessionSeq: () => 0,
    forkSeedThrough: () => [],
    snapshotPrefix: () => [],
    anchorSeqOfUserMessage: () => undefined,
    runCommand: vi.fn(async () => ({ success: true })),
    applySandboxMode: vi.fn(() => true),
    currentSandboxMode: vi.fn(() => 'danger-full-access'),
  }
  mockSdk.createDshSession.mockResolvedValue(handle)
  return { handle, disposed: () => disposeCount }
}

interface WhiteboxState {
  retainedSessions: Map<string, unknown>
  writeTaskRefs: Map<string, { taskId: string }>
  fileChanges: Map<string, unknown[]>
}
function whitebox(novelId: string): WhiteboxState {
  const sessions = (manager as unknown as { sessions: Map<string, WhiteboxState> }).sessions
  const state = sessions.get(novelId)
  if (!state) throw new Error(`会话状态不存在：${novelId}`)
  return state
}

async function waitForDone(taskId: string, timeoutMs = 45000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (sent.some(item => item.channel === C().ipcChannels.AGENT_DONE && item.payload.taskId === taskId)) return
    if (Date.now() > deadline) throw new Error(`等待任务终态超时：${taskId}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/** 跑一轮完整对话（runChat 真跑），任务收尾后句柄进入空闲保留面 */
async function chatOnce(historyKey: string): Promise<{
  session: ReturnType<typeof installSession>
  state: WhiteboxState
}> {
  const session = installSession()
  const task = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '先聊一下', sessionId: historyKey })
  await waitForDone((task as { taskId: string }).taskId)
  return { session, state: whitebox(NOVEL) }
}

beforeEach(async () => {
  fakeUserData.path = await mkdtemp(join(tmpdir(), 'inkmind-retained-ud-'))
  root = await mkdtemp(join(tmpdir(), 'inkmind-retained-'))
  mockRoot.current = root
  novelDir = join(root, NOVEL)
  await mkdir(join(novelDir, '正文'), { recursive: true })
  await mkdir(join(root, '.inkmind', 'agents'), { recursive: true })
  sent.length = 0
  mockSdk.createDshSession.mockReset()
  manager = new SessionManager(mockWindowManager)
})

afterEach(async () => {
  manager?.dispose(NOVEL)
  await rmWithRetry(root)
  await rmWithRetry(fakeUserData.path)
})

describe('权限模式的沙箱轴广播', () => {
  it('建会话时按当前权限模式写入沙箱档位', async () => {
    const { session } = await chatOnce('sb-1')
    expect(session).toBeDefined()
    const approvalMode = await getApprovalMode()
    const options = mockSdk.createDshSession.mock.calls.at(-1)?.[0] as { sandboxMode?: string }
    expect(options?.sandboxMode).toBe(sandboxModeForApproval(
      approvalMode,
      C().approval.sandboxMode,
      C().dsh.sandbox.defaultMode,
    ))
  })

  it('切模式广播到该小说全部在册会话（活会话 + 保留句柄，去重）', async () => {
    const { session } = await chatOnce('sb-2')
    const applied = manager.applySandboxModeToNovel(NOVEL, 'read-only')
    expect(applied).toBeGreaterThanOrEqual(1)
    expect(session.handle.applySandboxMode).toHaveBeenCalledWith('read-only')
  })

  it('某会话写入失败只留痕，不影响其余会话与该次广播', async () => {
    const { session } = await chatOnce('sb-3')
    ;(session.handle.applySandboxMode as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      throw new Error('会话日志已关闭')
    })
    expect(() => manager.applySandboxModeToNovel(NOVEL, 'workspace-write')).not.toThrow()
  })

  it('该小说没有在册会话时返回 0（下次建会话自动生效）', () => {
    expect(manager.applySandboxModeToNovel('不存在的书', 'read-only')).toBe(0)
  })

  it('activeNovelIds 反映当前在册小说（切模式据此扇出）', async () => {
    await chatOnce('sb-4')
    expect(manager.activeNovelIds()).toContain(NOVEL)
  })
})

describe('空闲保留句柄与命令面临时会话', () => {
  it('对话收尾保留句柄；窗口关闭时保留句柄释放失败只留痕', async () => {
    const { session, state } = await chatOnce('slot-retain')
    expect(state.retainedSessions.get('slot-retain')).toBe(session.handle)

    ;(session.handle.dispose as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('保留句柄销毁失败'))
    manager.dispose(NOVEL)
    await vi.waitFor(() => expect(session.handle.dispose).toHaveBeenCalled())
    // 等 allSettled 的 catch 收口，确认无未处理拒绝
    await new Promise(resolve => setTimeout(resolve, 0))
  })

  it('listAgents 传入项目类型时按代理作品类型过滤', async () => {
    const result = await manager.listAgents('novel')
    expect(Array.isArray(result.agents)).toBe(true)
    expect(result.agents.length).toBeGreaterThan(0)
    expect(result.agents.some(agent => agent.agentId === C().agents.novelGeneralId)).toBe(true)
  })

  it('createCommandSession：未初始化空间拒绝；完整装配 scope/直写车道并登记归属，释放清理引用', async () => {
    mockRoot.current = ''
    await expect(manager.createCommandSession({
      novelId: NOVEL,
      sessionId: 'cmd-no-root',
      cwd: novelDir,
      agentId: C().agents.novelGeneralId,
      persistentId: 'persist-0',
      sandboxMode: 'workspace-write',
    })).rejects.toThrow('工作空间未初始化')
    expect(mockSdk.createDshSession).not.toHaveBeenCalled()

    mockRoot.current = root
    const session = installSession()
    const created = await manager.createCommandSession({
      novelId: NOVEL,
      sessionId: 'cmd-session-1',
      cwd: novelDir,
      agentId: C().agents.novelGeneralId,
      persistentId: 'persist-1',
      sandboxMode: 'workspace-write',
      // 命令临时会话与普通对话同口径：会话临时模型/档位透传到建会话
      modelId: 'mock:model-b',
      thinkingLevel: 'high',
    })
    expect(created).toBe(session.handle)
    const options = mockSdk.createDshSession.mock.calls.at(-1)![0] as {
      agentDir: string
      cwd: string
      agentId: string
      persistentId: string
      sandboxMode: string
      trackSandboxMode: boolean
      domain: string
      scope: { novelId: string; sessionId: string; taskId: string; hostSurface: string }
      onWrite: (req: { relPath: string; content: string; agentId: string }) => Promise<{ filePath: string }>
      onRead: (obs: { relPath: string; content: string }) => void
      getWriteBaseline: (relPath: string) => Promise<string | null | undefined>
      onFileCommitted: (notice: never) => void
    }
    expect(options).toMatchObject({
      agentDir: join(root, '.inkmind'),
      cwd: novelDir,
      agentId: C().agents.novelGeneralId,
      persistentId: 'persist-1',
      sandboxMode: 'workspace-write',
      trackSandboxMode: false,
      modelOverride: 'mock:model-b',
      thinkingLevel: 'high',
      domain: 'novel',
      scope: { novelId: NOVEL, sessionId: 'cmd-session-1', taskId: expect.any(String), hostSurface: 'novel' },
    })
    expect(options.onWrite).toBeTypeOf('function')
    expect(options.onRead).toBeTypeOf('function')
    expect(options.getWriteBaseline).toBeTypeOf('function')
    expect(options.onFileCommitted).toBeTypeOf('function')

    const state = whitebox(NOVEL)
    const taskId = options.scope.taskId
    expect(state.writeTaskRefs.get('cmd-session-1')?.taskId).toBe(taskId)

    const writeResult = await options.onWrite({
      relPath: '角色/命令会话.md',
      content: '# 角色\n\n命令会话写入。\n',
      agentId: C().agents.novelGeneralId,
    })
    expect(writeResult.filePath).toContain('角色/命令会话.md')
    expect(state.fileChanges.get(taskId)?.length).toBeGreaterThan(0)
    expect(sent.some(item => item.channel === C().ipcChannels.AGENT_FILE_CHANGE && item.payload.taskId === taskId)).toBe(true)
    expect(await options.getWriteBaseline('角色/命令会话.md')).toBe('# 角色\n\n命令会话写入。\n')
    options.onRead({ relPath: '角色/命令会话.md', content: '观察内容' })
    expect(await options.getWriteBaseline('角色/命令会话.md')).toBe('观察内容')

    manager.releaseCommandSessionState('不存在', 'cmd-session-1')
    manager.releaseCommandSessionState(NOVEL, 'cmd-session-1')
    expect(state.writeTaskRefs.has('cmd-session-1')).toBe(false)
  })

  it('runChat 补投待送达对账失败：只留痕，不阻断宿主轮与任务终态', async () => {
    const session = installSession()
    ;(session.handle.pending as ReturnType<typeof vi.fn>).mockImplementation(() => { throw new Error('inbox 读取失败') })
    const task = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '你好', sessionId: 'slot-reconcile-fail' })
    await waitForDone((task as { taskId: string }).taskId)
    expect(sent.some(item => item.channel === C().ipcChannels.AGENT_DONE && item.payload.taskId === (task as { taskId: string }).taskId)).toBe(true)
  })

  it('事件转发出口异常兜底：窗口销毁竞态不向上抛出', () => {
    const throwingManager = {
      getNovelCwd: () => novelDir,
      getWebContents: () => { throw new Error('Object has been destroyed') },
      onNovelWindowClosed: () => () => undefined,
    } as unknown as WindowManager
    const isolated = new SessionManager(throwingManager)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const forward = (isolated as unknown as { forward(novelId: string, channel: string, payload: unknown): void }).forward.bind(isolated)
      expect(() => forward(NOVEL, 'test-channel', { ok: true })).not.toThrow()
      expect(errorSpy).toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
    }
  })
})
