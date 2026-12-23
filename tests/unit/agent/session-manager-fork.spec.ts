/**
 * 消息操作族（回退/编辑/重新生成/分支）fork 的 SessionManager 契约单测：边界裁决、种子消费、保留句柄与清理。
 *
 * 覆盖：
 * - 就地回退：任务锚点（回退后首条消息建会话须带官方 fork 种子与新持久键；旧保留句柄先释放）；
 * - branch（在新对话中分支）：种子登记到新会话键，源会话/待送达台账/锚点原样保留，分支首条消息消费种子；
 * - 空前缀（boundary=-1）：首条消息的回退/编辑/重新生成按重置落点（空种子 + 新持久键，锚点整体作废），
 *   分支落点同样支持空前缀（分支首条消息）；
 * - 锚点按会话键过滤（D11）：分支会话就地回退不裁剪源会话锚点，反之亦然；归属缺失按本会话处理并留痕；
 * - 拒绝面：在途任务（forkBusy）/ 缺目标标识 / 无可用会话 / 目标无可回退锚点（均中文原因，不落盘）；
 * - 清理面：新建会话/切换代理清空种子与保留句柄并释放句柄；浮窗与改写会话不进入保留面；
 * - 异常面：缺 cwd / 会话落盘失败 / 保留句柄释放失败只留痕；收尾前中断的泄漏句柄走 liveSessions 释放分支；
 * - 消息锚点：已投递消息经 dsh 消息标识定位边界并清退该会话待送达条目；收尾替换旧保留句柄失败只留痕。
 *
 * 依赖边界：mock dsh-runtime 的 createDshSession（其余导出保留真实，promptWithContinuation 真跑）；
 * workspace 根与 electron 最小桩；session-manager 全流程真跑。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, readFile } from 'node:fs/promises'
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

interface SessionMockScript {
  /** 每轮 prompt 前/后的事件序号推进与事件发射 */
  onPrompt?: (emit: (event: { type: string; [key: string]: unknown }) => void, call: number) => number
  /** 本 mock 的当前日志长度（runChat 记锚点用） */
  seqAtCreate?: () => number
}

const mockSdk = vi.hoisted(() => ({ createDshSession: vi.fn(), sessions: [] as Array<Record<string, unknown>> }))

vi.mock('../../../src/main/agent/dsh-runtime.js', () => ({
  createDshSession: mockSdk.createDshSession,
  prunePersistedSession: vi.fn(async () => undefined),
}))

import { SessionManager } from '../../../src/main/agent/session-manager.js'
import { C } from '../../../src/shared/app-config.js'
import type { WindowManager } from '../../../src/main/window-manager.js'

const NOVEL = '回退契约小说'
let root = ''
let novelDir = ''
let manager: SessionManager
const sent: Array<{ channel: string; payload: Record<string, unknown> }> = []

const mockWindowManager = {
  getNovelCwd: (novelId: string) => (novelId === NOVEL ? novelDir : null),
  getWebContents: () => ({ send: (channel: string, payload: unknown) => sent.push({ channel, payload: payload as Record<string, unknown> }) }),
  onNovelWindowClosed: () => () => undefined,
} as unknown as WindowManager

/** 播种最小工作空间（技能/提示词均可缺省回退出厂） */
async function seedWorkspace(): Promise<void> {
  await mkdir(join(novelDir, '正文'), { recursive: true })
  await mkdir(join(root, '.inkmind', 'agents'), { recursive: true })
}

/** 组装会话 mock 并登记到 mockSdk.sessions（用例末尾逐句柄断言 dispose） */
function installSession(script: SessionMockScript = {}): {
  handle: Record<string, unknown>
  readonly disposed: () => number
  readonly seedCalls: number[]
} {
  let subscriber: ((event: { type: string; [key: string]: unknown }) => void) | null = null
  let seq = script.seqAtCreate?.() ?? 0
  let call = 0
  let disposeCount = 0
  const seedCalls: number[] = []
  const prefixCalls: number[] = []
  const handle: Record<string, unknown> = {
    subscribe: (cb: (event: { type: string; [key: string]: unknown }) => void) => { subscriber = cb; return () => { subscriber = null } },
    prompt: async () => {
      call += 1
      seq = script.onPrompt?.((event) => subscriber?.(event), call) ?? seq + 1
      return { text: 'ok', interrupted: false }
    },
    abort: vi.fn(),
    steer: vi.fn((text: string) => `dsh-steer-${text}`),
    followup: vi.fn((text: string) => `dsh-followup-${text}`),
    removePending: vi.fn(() => true),
    pending: vi.fn(() => ({ nextStep: [], nextTurn: [] })),
    dispose: vi.fn(async () => { disposeCount += 1 }),
    lastRunError: vi.fn(() => undefined),
    lastTurnEndReason: vi.fn(() => 'completed'),
    sessionSeq: () => seq,
    forkSeedThrough: (boundary: number) => { seedCalls.push(boundary); return [{ type: 'seed', boundary }] },
    snapshotPrefix: (boundary: number) => { prefixCalls.push(boundary); return [{ type: 'prefix', boundary }] },
    anchorSeqOfUserMessage: () => undefined,
  }
  mockSdk.createDshSession.mockImplementation(async (options: Record<string, unknown>) => {
    const seed = (options as { seed?: unknown }).seed
    if (Array.isArray(seed)) seedCalls.push(-1)
    return handle
  })
  mockSdk.sessions.push(handle)
  return { handle, disposed: () => disposeCount, seedCalls }
}

/** 等某任务自己的终态帧（同通道多任务并存：按 payload.taskId 过滤，避免命中更早任务的 DONE） */
async function waitForDone(taskId: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const hit = sent.some(item => item.channel === C().ipcChannels.AGENT_DONE && item.payload.taskId === taskId)
    if (hit) return
    if (Date.now() > deadline) throw new Error(`等待任务终态超时：${taskId}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/** 等某任务的错误终态帧（runChat 在建会话后中断的收口路径） */
async function waitForError(taskId: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const hit = sent.some(item => item.channel === C().ipcChannels.AGENT_ERROR && item.payload.taskId === taskId)
    if (hit) return
    if (Date.now() > deadline) throw new Error(`等待任务错误终态超时：${taskId}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/** 白盒访问私有会话状态：仅用于构造公开 API 不可达的防御分支前置态（逐处注释理由） */
interface WhiteboxState {
  retainedSessions: Map<string, { dispose: () => Promise<void> }>
  liveSessions: Map<string, unknown>
  taskAnchors: Map<string, number>
  messageAnchors: Map<string, { dshMessageId: string; historyKey: string }>
  slotForks: Map<string, unknown>
  pendingMessages: Array<{ id: string }>
  activeTaskIds: Set<string>
  taskHistoryKeys: Map<string, string>
  currentAgent: string | null
  forkingKeys: Set<string>
}
function whiteboxState(novelId: string): WhiteboxState {
  const sessions = (manager as unknown as { sessions: Map<string, WhiteboxState> }).sessions
  const state = sessions.get(novelId)
  if (!state) throw new Error(`会话状态不存在：${novelId}`)
  return state
}

beforeEach(async () => {
  fakeUserData.path = await mkdtemp(join(tmpdir(), 'inkmind-fork-ud-'))
  root = await mkdtemp(join(tmpdir(), 'inkmind-fork-'))
  mockRoot.current = root
  novelDir = join(root, NOVEL)
  await seedWorkspace()
  sent.length = 0
  mockSdk.sessions.length = 0
  mockSdk.createDshSession.mockReset()
  manager = new SessionManager(mockWindowManager)
})

afterEach(async () => {
  manager?.dispose(NOVEL)
  await rmWithRetry(root)
  await rmWithRetry(fakeUserData.path)
})

describe('forkSession 边界与种子消费', () => {
  it('回退后的连续消息继续使用同一 fork 持久键（旋转不能只生效一轮）', async () => {
    installSession({ seqAtCreate: () => 5, onPrompt: emit => { emit({ type: 'turn_start', turn: 1, seq: 6 }); emit({ type: 'text_delta', delta: '答' }); emit({ type: 'turn_end', turn: 1, reason: 'completed', seq: 8 }); return 9 } })
    const task = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '第一问', sessionId: 'slot-keep' })
    await waitForDone((task as { taskId: string }).taskId)
    await manager.forkSession(NOVEL, { sessionId: 'slot-keep', targetId: (task as { taskId: string }).taskId })

    installSession({ seqAtCreate: () => 1 })
    const second = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '第二问', sessionId: 'slot-keep' })
    await waitForDone((second as { taskId: string }).taskId)
    const forkKey = (mockSdk.createDshSession.mock.calls.at(-1)?.[0] as { persistentId?: string }).persistentId
    expect(forkKey).toContain('::fork-')

    // 第二次发送没有新种子：仍须续用同一 fork 键；回落稳定键会把回退前的完整日志整段复活
    installSession({ seqAtCreate: () => 1 })
    const third = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '第三问', sessionId: 'slot-keep' })
    await waitForDone((third as { taskId: string }).taskId)
    const options = mockSdk.createDshSession.mock.calls.at(-1)?.[0] as { seed?: unknown; persistentId?: string }
    expect(options.persistentId).toBe(forkKey)
    expect(options.seed).toBeUndefined()
  })

  it('就地回退：任务锚点作边界，回退后首条消息以新持久键 + 官方种子建会话（旧保留句柄先释放）', async () => {
    // 会话创建时即有历史长度 5（模拟 resume 的既有会话）：任务锚点 = 5 - 1 = 4
    const first = installSession({ seqAtCreate: () => 5, onPrompt: emit => { emit({ type: 'turn_start', turn: 1, seq: 6 }); emit({ type: 'text_delta', delta: '答' }); emit({ type: 'turn_end', turn: 1, reason: 'completed', seq: 8 }); return 9 } })
    const task = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '第一问', sessionId: 'slot-1' })
    expect(task).toMatchObject({ accepted: true })
    const taskId = (task as { taskId: string }).taskId
    await waitForDone(taskId)
    // 空闲保留：任务收尾不 dispose（fork 要读内存日志）
    expect(first.disposed()).toBe(0)

    await manager.forkSession(NOVEL, { sessionId: 'slot-1', targetId: taskId })
    expect(first.seedCalls).toEqual([4])
    // 回退本身释放旧句柄；下一次建会话消费种子（seed 数组来自 mock 的 forkSeedThrough）
    expect(first.disposed()).toBe(1)

    sent.length = 0
    installSession({ seqAtCreate: () => 1 })
    const secondTask = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '第二问', sessionId: 'slot-1' })
    await waitForDone((secondTask as { taskId: string }).taskId)
    const options = mockSdk.createDshSession.mock.calls.at(-1)?.[0] as { seed?: unknown; persistentId?: string }
    expect(options.seed).toEqual([{ type: 'seed', boundary: 4 }])
    expect(options.persistentId).toContain('::fork-')
  })

  it('建会话失败不消费 fork 种子：下一次发消息仍以该前缀建会话', async () => {
    installSession({ seqAtCreate: () => 5, onPrompt: emit => { emit({ type: 'turn_start', turn: 1, seq: 6 }); emit({ type: 'text_delta', delta: '答' }); emit({ type: 'turn_end', turn: 1, reason: 'completed', seq: 8 }); return 9 } })
    const task = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '第一问', sessionId: 'slot-retry' })
    const taskId = (task as { taskId: string }).taskId
    await waitForDone(taskId)
    await manager.forkSession(NOVEL, { sessionId: 'slot-retry', targetId: taskId })

    // 建会话失败（模型配置瞬时故障）：种子必须留在 slotForks，下一次发送仍能重试
    mockSdk.createDshSession.mockRejectedValueOnce(new Error('模型未绑定'))
    const failed = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '重试前', sessionId: 'slot-retry' })
    await waitForError((failed as { taskId: string }).taskId)
    const state = (manager as unknown as {
      sessions: Map<string, { slotForks: Map<string, unknown> }>
    }).sessions.get(NOVEL)!
    expect(state.slotForks.has('slot-retry')).toBe(true)

    installSession({ seqAtCreate: () => 1 })
    const retry = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '重试', sessionId: 'slot-retry' })
    await waitForDone((retry as { taskId: string }).taskId)
    const options = mockSdk.createDshSession.mock.calls.at(-1)?.[0] as { seed?: unknown; persistentId?: string }
    expect(options.seed).toEqual([{ type: 'seed', boundary: 4 }])
    expect(options.persistentId).toContain('::fork-')
  })

  it('重启后仍用切代理重铸的持久键（台账跨进程）', async () => {
    installSession({ seqAtCreate: () => 5, onPrompt: emit => { emit({ type: 'turn_start', turn: 1, seq: 6 }); emit({ type: 'text_delta', delta: '答' }); emit({ type: 'turn_end', turn: 1, reason: 'completed', seq: 8 }); return 9 } })
    const first = await manager.chat(NOVEL, { agentId: C().agents.novelWriterId, text: '第一问', sessionId: 'restart-key' })
    await waitForDone((first as { taskId: string }).taskId)
    installSession({ seqAtCreate: () => 1 })
    const second = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '切代理', sessionId: 'restart-key' })
    await waitForDone((second as { taskId: string }).taskId)
    expect((mockSdk.createDshSession.mock.calls.at(-1)?.[0] as { persistentId?: string }).persistentId)
      .toContain('::novel-general')
    await vi.waitFor(async () => {
      const raw = JSON.parse(await readFile(join(novelDir, '.inkmind', C().paths.sessionPersistLedgerFile), 'utf-8')) as Record<string, { persistKey?: string }>
      expect(raw['restart-key']?.persistKey).toBe(`inkmind:${NOVEL}::restart-key::novel-general`)
    }, { timeout: 45_000 })

    // 模拟进程重启：新的 SessionManager 从磁盘台账恢复当前生效键，而不是回落稳定键
    installSession({ seqAtCreate: () => 1 })
    const restarted = new SessionManager(mockWindowManager)
    const third = await restarted.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '重启后继续', sessionId: 'restart-key' })
    await waitForDone((third as { taskId: string }).taskId)
    const options = mockSdk.createDshSession.mock.calls.at(-1)?.[0] as { persistentId?: string }
    expect(options.persistentId).toBe(`inkmind:${NOVEL}::restart-key::novel-general`)
    restarted.dispose(NOVEL)
  }, 60_000)

  it('branch：种子登记到新会话键、源会话与待送达台账原样保留；分支首条消息以新键 + 种子建会话', async () => {
    const source = installSession({ seqAtCreate: () => 5, onPrompt: emit => { emit({ type: 'turn_start', turn: 1, seq: 6 }); emit({ type: 'text_delta', delta: '答' }); emit({ type: 'turn_end', turn: 1, reason: 'completed', seq: 8 }); return 9 } })
    const host = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '宿主问', sessionId: 'slot-branch' })
    const hostTaskId = (host as { taskId: string }).taskId
    // 运行中入账的排队条目：分支不得清退（原对话继续保留可回）
    const queued = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '排队问', sessionId: 'slot-branch', delivery: 'queue' })
    const pendingId = (queued as { taskId: string }).taskId
    await waitForDone(hostTaskId)
    sent.length = 0

    const result = await manager.forkSession(NOVEL, { sessionId: 'slot-branch', targetId: hostTaskId, targetSessionId: 'slot-child' })

    expect(result).toEqual({ success: true, boundary: 4 })
    expect(source.seedCalls).toEqual([4])
    // 分支是复制不是移动：源会话句柄不被销毁、待送达条目不清退
    expect(source.disposed()).toBe(0)
    expect(sent.some(item => item.channel === C().ipcChannels.AGENT_PENDING_CANCELLED && item.payload.pendingId === pendingId)).toBe(false)

    // 分支首条消息：以新会话键消费种子（新持久键 + 官方种子）
    sent.length = 0
    installSession({ seqAtCreate: () => 1 })
    const branchTask = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '分支首问', sessionId: 'slot-child' })
    await waitForDone((branchTask as { taskId: string }).taskId)
    const options = mockSdk.createDshSession.mock.calls.at(-1)?.[0] as { seed?: unknown; persistentId?: string }
    expect(options.seed).toEqual([{ type: 'seed', boundary: 4 }])
    expect(options.persistentId).toContain('::fork-')
    expect(options.persistentId).toContain('slot-child')
    // 源会话句柄仍在（分支不消费源会话）
    expect(source.disposed()).toBe(0)
    // 分支边界自身也保留：源对话里目标消息之前的回退锚点不被裁剪（锚点表是全小说共享的）
    expect(whiteboxState(NOVEL).taskAnchors.get(hostTaskId)).toBe(4)
  })

  it('空前缀（boundary=-1）：首条消息的回退按重置登记空种子，下一次建会话以空种子 + 新持久键', async () => {
    const first = installSession({ seqAtCreate: () => 0, onPrompt: emit => { emit({ type: 'turn_start', turn: 1, seq: 1 }); emit({ type: 'text_delta', delta: '答' }); emit({ type: 'turn_end', turn: 1, reason: 'completed', seq: 2 }); return 3 } })
    const task = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '首问', sessionId: 'slot-empty' })
    const taskId = (task as { taskId: string }).taskId
    await waitForDone(taskId)
    sent.length = 0

    const result = await manager.forkSession(NOVEL, { sessionId: 'slot-empty', targetId: taskId })

    expect(result).toEqual({ success: true, boundary: -1 })
    // 空前缀不调用官方 buildForkSeed（不接受 -1），旧句柄释放、锚点全部作废（重置）
    expect(first.seedCalls).toEqual([])
    expect(first.disposed()).toBe(1)
    expect(whiteboxState(NOVEL).taskAnchors.size).toBe(0)

    installSession({ seqAtCreate: () => 1 })
    const secondTask = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '重来', sessionId: 'slot-empty' })
    await waitForDone((secondTask as { taskId: string }).taskId)
    const options = mockSdk.createDshSession.mock.calls.at(-1)?.[0] as { seed?: unknown; persistentId?: string }
    expect(options.seed).toEqual([])
    expect(options.persistentId).toContain('::fork-')
  })

  it('分支 + 空前缀：分支首条消息按重置登记空种子，目标会话以空种子 + 新持久键建会话', async () => {
    installSession({ seqAtCreate: () => 0, onPrompt: emit => { emit({ type: 'turn_start', turn: 1, seq: 1 }); emit({ type: 'text_delta', delta: '答' }); emit({ type: 'turn_end', turn: 1, reason: 'completed', seq: 2 }); return 3 } })
    const task = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '首问', sessionId: 'slot-branch-empty' })
    const taskId = (task as { taskId: string }).taskId
    await waitForDone(taskId)
    sent.length = 0

    const result = await manager.forkSession(NOVEL, { sessionId: 'slot-branch-empty', targetId: taskId, targetSessionId: 'slot-branch-child' })

    expect(result).toEqual({ success: true, boundary: -1 })
    // 空前缀分支：目标会话首次发送时以空种子 + 新持久键建会话（源会话产物不被 resume）
    installSession({ seqAtCreate: () => 1 })
    const branchTask = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '分支重来', sessionId: 'slot-branch-child' })
    await waitForDone((branchTask as { taskId: string }).taskId)
    const options = mockSdk.createDshSession.mock.calls.at(-1)?.[0] as { seed?: unknown; persistentId?: string }
    expect(options.seed).toEqual([])
    expect(options.persistentId).toContain('::fork-')
    expect(options.persistentId).toContain('slot-branch-child')
  })

  it('锚点按会话键过滤：分支会话就地回退不裁剪源会话锚点（D11）', async () => {
    // 源会话任务：锚点 = 5 - 1 = 4
    installSession({ seqAtCreate: () => 5, onPrompt: emit => { emit({ type: 'turn_start', turn: 1, seq: 6 }); emit({ type: 'text_delta', delta: '答' }); emit({ type: 'turn_end', turn: 1, reason: 'completed', seq: 8 }); return 9 } })
    const sourceTask = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '源问', sessionId: 'slot-src' })
    const sourceTaskId = (sourceTask as { taskId: string }).taskId
    await waitForDone(sourceTaskId)
    await manager.forkSession(NOVEL, { sessionId: 'slot-src', targetId: sourceTaskId, targetSessionId: 'slot-child' })

    // 分支会话自己的两个任务：锚点 2 与 5（回退到首个任务后，第二个任务的锚点应被裁剪）
    installSession({ seqAtCreate: () => 3, onPrompt: emit => { emit({ type: 'turn_start', turn: 1, seq: 4 }); emit({ type: 'text_delta', delta: '答' }); emit({ type: 'turn_end', turn: 1, reason: 'completed', seq: 5 }); return 6 } })
    const childFirst = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '分支一', sessionId: 'slot-child' })
    const childFirstId = (childFirst as { taskId: string }).taskId
    await waitForDone(childFirstId)
    installSession({ seqAtCreate: () => 6, onPrompt: emit => { emit({ type: 'turn_start', turn: 1, seq: 7 }); emit({ type: 'text_delta', delta: '答' }); emit({ type: 'turn_end', turn: 1, reason: 'completed', seq: 8 }); return 9 } })
    const childSecond = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '分支二', sessionId: 'slot-child' })
    const childSecondId = (childSecond as { taskId: string }).taskId
    await waitForDone(childSecondId)

    // 回退到分支会话的首个任务：只裁本会话中指向被回退日志段的锚点，源会话锚点原样保留
    const rewind = await manager.forkSession(NOVEL, { sessionId: 'slot-child', targetId: childFirstId })

    expect(rewind).toEqual({ success: true, boundary: 2 })
    const state = whiteboxState(NOVEL)
    expect(state.taskAnchors.get(sourceTaskId)).toBe(4)
    expect(state.taskAnchors.get(childFirstId)).toBe(2)
    expect(state.taskAnchors.has(childSecondId)).toBe(false)
  })

  it('锚点按会话键过滤：源会话就地回退不裁剪分支会话锚点（D11 反向）', async () => {
    // 源会话两个任务：锚点 4 与 8；回退到 4 时本会话的 8 被裁，分支会话锚点不受影响
    installSession({ seqAtCreate: () => 5, onPrompt: emit => { emit({ type: 'turn_start', turn: 1, seq: 6 }); emit({ type: 'text_delta', delta: '答' }); emit({ type: 'turn_end', turn: 1, reason: 'completed', seq: 8 }); return 9 } })
    const sourceFirst = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '源一', sessionId: 'slot-src' })
    const sourceFirstId = (sourceFirst as { taskId: string }).taskId
    await waitForDone(sourceFirstId)
    installSession({ seqAtCreate: () => 9, onPrompt: emit => { emit({ type: 'turn_start', turn: 1, seq: 10 }); emit({ type: 'text_delta', delta: '答' }); emit({ type: 'turn_end', turn: 1, reason: 'completed', seq: 11 }); return 12 } })
    const sourceSecond = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '源二', sessionId: 'slot-src' })
    const sourceSecondId = (sourceSecond as { taskId: string }).taskId
    await waitForDone(sourceSecondId)

    // 以第二个任务为边界分支；分支会话再跑一个任务（锚点 2）
    await manager.forkSession(NOVEL, { sessionId: 'slot-src', targetId: sourceSecondId, targetSessionId: 'slot-child' })
    installSession({ seqAtCreate: () => 3 })
    const childTask = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '分支问', sessionId: 'slot-child' })
    const childTaskId = (childTask as { taskId: string }).taskId
    await waitForDone(childTaskId)

    // 源会话就地回退到首个任务：本会话第二个任务的锚点被裁，分支会话锚点保留
    const rewind = await manager.forkSession(NOVEL, { sessionId: 'slot-src', targetId: sourceFirstId })

    expect(rewind).toEqual({ success: true, boundary: 4 })
    const state = whiteboxState(NOVEL)
    expect(state.taskAnchors.get(sourceFirstId)).toBe(4)
    expect(state.taskAnchors.has(sourceSecondId)).toBe(false)
    expect(state.taskAnchors.get(childTaskId)).toBe(2)
  })

  it('锚点归属缺失：按本会话处理并留痕（保守：宁删勿留错锚）', async () => {
    installSession({ seqAtCreate: () => 5, onPrompt: emit => { emit({ type: 'turn_start', turn: 1, seq: 6 }); emit({ type: 'text_delta', delta: '答' }); emit({ type: 'turn_end', turn: 1, reason: 'completed', seq: 8 }); return 9 } })
    const task = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '问', sessionId: 'slot-orphan' })
    const taskId = (task as { taskId: string }).taskId
    await waitForDone(taskId)
    // 白盒注入无归属锚点（公开 API 下锚点与归属同源写入，此形态只可能来自状态损坏）
    const state = whiteboxState(NOVEL)
    state.taskAnchors.set('orphan-task', 99)

    await manager.forkSession(NOVEL, { sessionId: 'slot-orphan', targetId: taskId })

    // 归属缺失按本会话处理：边界 4 之后的孤儿锚点被摘除，本会话自身的锚点按边界保留
    expect(state.taskAnchors.has('orphan-task')).toBe(false)
    expect(state.taskAnchors.get(taskId)).toBe(4)
  })

  it('拒绝面：在途任务 / 缺目标 / 无会话 / 目标无可回退锚点（中文原因，不产生种子）', async () => {
    // 在途任务：prompt 永不结算
    const hanging = installSession({ seqAtCreate: () => 3 })
    hanging.handle.prompt = () => new Promise(() => {})
    await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '慢', sessionId: 'slot-3' })
    await expect(manager.forkSession(NOVEL, { sessionId: 'slot-3', targetId: 'task-x' })).rejects.toThrow(C().uiMessages.forkBusy)
    manager.dispose(NOVEL)

    // 重置管理器，进入空闲态做其余拒绝面
    manager = new SessionManager(mockWindowManager)
    await expect(manager.forkSession(NOVEL, { sessionId: 'slot-4', targetId: '' })).rejects.toThrow(C().uiMessages.forkNoTarget)
    await expect(manager.forkSession(NOVEL, { sessionId: 'slot-4', targetId: 'task-x' })).rejects.toThrow(C().uiMessages.forkNoHistory)

    installSession({ seqAtCreate: () => 0 })
    const anonymous = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '问', sessionId: 'slot-4' })
    await waitForDone((anonymous as { taskId: string }).taskId)
    // 未知目标标识没有对应锚点 → 无可回退
    await expect(manager.forkSession(NOVEL, { sessionId: 'slot-4', targetId: 'task-unknown' })).rejects.toThrow(C().uiMessages.forkNoHistory)
  })

  it('清理面：新建会话清空种子与保留句柄并释放句柄；浮窗会话不进入保留面', async () => {
    const floating = installSession({ seqAtCreate: () => 0 })
    const floatingTask = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '浮窗', sessionId: `${C().paths.floatingSessionPrefix}正文/0001.txt:u1`, floating: true })
    await waitForDone((floatingTask as { taskId: string }).taskId)
    // 浮窗不提供回退：任务收尾即销毁句柄
    expect(floating.disposed()).toBe(1)

    const slot = installSession({ seqAtCreate: () => 2 })
    const slotTask = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '对话', sessionId: 'slot-5' })
    await waitForDone((slotTask as { taskId: string }).taskId)
    expect(slot.disposed()).toBe(0)
    const rotated = await manager.newSession(NOVEL)
    expect(rotated.rotated).toBe(true)
    expect(slot.disposed()).toBe(1)
    // 种子随会话轮换清空：下一次建会话不吃旧种子
    sent.length = 0
    installSession({ seqAtCreate: () => 1 })
    const nextTask = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '新会话', sessionId: 'slot-5' })
    await waitForDone((nextTask as { taskId: string }).taskId)
    const options = mockSdk.createDshSession.mock.calls.at(-1)?.[0] as { seed?: unknown }
    expect(options.seed).toBeUndefined()
  })

  it('按会话键轮换：只清该对话的种子/锚点与保留句柄，其它对话停放态不受影响', async () => {
    const other = installSession({ seqAtCreate: () => 2 })
    const otherTask = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '别的对话', sessionId: 'slot-other' })
    await waitForDone((otherTask as { taskId: string }).taskId)
    const state = whiteboxState(NOVEL)
    // 直接铺停放态：本次只验证轮换清理面，不重复 fork 主链
    state.slotForks.set('slot-other', { persistKey: 'k-other', seed: [], events: [] })
    state.slotForks.set('slot-a', { persistKey: 'k-a', seed: [], events: [] })
    state.taskAnchors.set('task-other', 3)
    state.taskAnchors.set('task-a', 1)
    state.taskHistoryKeys.set('task-other', 'slot-other')
    state.taskHistoryKeys.set('task-a', 'slot-a')
    state.messageAnchors.set('pending-other', { dshMessageId: 'm-other', historyKey: 'slot-other' })
    state.messageAnchors.set('pending-a', { dshMessageId: 'm-a', historyKey: 'slot-a' })

    const rotated = await manager.newSession(NOVEL, C().agents.novelGeneralId, 'slot-a')

    expect(rotated.rotated).toBe(true)
    expect(state.slotForks.has('slot-other')).toBe(true)
    expect(state.slotForks.has('slot-a')).toBe(false)
    expect(state.taskAnchors.has('task-other')).toBe(true)
    expect(state.taskAnchors.has('task-a')).toBe(false)
    expect(state.messageAnchors.has('pending-other')).toBe(true)
    expect(state.messageAnchors.has('pending-a')).toBe(false)
    expect(state.taskHistoryKeys.get('task-other')).toBe('slot-other')
    expect(state.taskHistoryKeys.has('task-a')).toBe(false)
    // 别的对话的空闲保留句柄不随本次轮换释放
    expect(other.disposed()).toBe(0)
  })

  it('回退边界按会话归属过滤：别的会话的任务锚点不能截断本会话', async () => {
    installSession({ seqAtCreate: () => 2 })
    const task = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '问', sessionId: 'slot-owner' })
    await waitForDone((task as { taskId: string }).taskId)
    const state = whiteboxState(NOVEL)
    state.taskAnchors.set('task-foreign', 0)
    state.taskHistoryKeys.set('task-foreign', 'slot-foreign')
    await expect(manager.forkSession(NOVEL, { sessionId: 'slot-owner', targetId: 'task-foreign' }))
      .rejects.toThrow(C().uiMessages.forkNoHistory)
  })

  it('命令面释放：releaseRetainedSession 释放同键保留句柄（临时会话建会话前防同名冲突）', async () => {    const slot = installSession({ seqAtCreate: () => 2 })
    const task = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '对话', sessionId: 'slot-release' })
    await waitForDone((task as { taskId: string }).taskId)
    // 空闲保留（任务收尾不销毁；命令面若直接 resume/create 会同名冲突 SessionAlreadyOwned → already exists）
    expect(slot.disposed()).toBe(0)
    await manager.releaseRetainedSession(NOVEL, 'slot-release')
    expect(slot.disposed()).toBe(1)
    // 幂等：无保留条目 / 未登记小说都安全返回
    await expect(manager.releaseRetainedSession(NOVEL, 'slot-release')).resolves.toBeUndefined()
    await expect(manager.releaseRetainedSession('别的小说', 'slot-release')).resolves.toBeUndefined()
  })

  it('轮换在途：新任务同步占位但等保留句柄释放完再建会话（不撞同一持久会话）', async () => {
    const first = installSession({ seqAtCreate: () => 2 })
    const task = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '问', sessionId: 'slot-rot' })
    await waitForDone((task as { taskId: string }).taskId)
    expect(first.disposed()).toBe(0)

    const release = Promise.withResolvers<void>()
    ;(first.handle as Record<string, unknown>).dispose = vi.fn(() => release.promise)
    const rotating = manager.newSession(NOVEL)
    // 让轮换的同步清理段跑完、卡在保留句柄释放上：这才是「轮换在途」的真实形态
    await new Promise(resolve => setTimeout(resolve, 10))

    // 轮换的异步尾巴（冲刷并销毁保留句柄）里到达：占位同步完成（不会被随后的清理面抹掉），
    // 但 chat 要等轮换收尾才返回、才建会话
    const pendingChat = manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '轮换中', sessionId: 'slot-rot' })
    let settled = false
    void pendingChat.then(() => { settled = true })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(settled).toBe(false)
    const state = whiteboxState(NOVEL)
    expect(state.activeTaskIds.size).toBe(1)
    const claimed = [...state.taskHistoryKeys.values()]
    expect(claimed).toEqual(['slot-rot'])
    // 旧句柄仍持有该持久会话：此刻建会话会撞 SessionAlreadyOwned
    expect(mockSdk.createDshSession).toHaveBeenCalledTimes(1)

    // 轮换收尾后建的会话：掐住 prompt，让任务停在运行态以验证同会话归属仍在
    const secondSess = installSession({ seqAtCreate: () => 1 })
    const promptGate = Promise.withResolvers<void>()
    ;(secondSess.handle as Record<string, unknown>).prompt = vi.fn(async () => {
      await promptGate.promise
      return { text: 'ok', interrupted: false }
    })

    release.resolve()
    expect(await rotating).toMatchObject({ rotated: true })
    const second = await pendingChat
    expect(second).toMatchObject({ accepted: true })
    const secondTaskId = (second as { taskId: string }).taskId
    // 占位归属未被清理面抹掉：同会话追问仍按「运行中发送」入台账，而不是被判成跨会话互斥
    const followUp = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '继续', sessionId: 'slot-rot', delivery: 'queue' })
    expect(followUp).toMatchObject({ accepted: true, pending: 'queue' })

    promptGate.resolve()
    await waitForDone(secondTaskId)
    expect(mockSdk.createDshSession).toHaveBeenCalledTimes(2)
  })

  it('轮换在途时切换代理：等轮换收尾后看到已占位的任务，按 task_running 拒绝且不改写身份', async () => {
    const first = installSession({ seqAtCreate: () => 2 })
    const task = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '问', sessionId: 'slot-switch-gate' })
    await waitForDone((task as { taskId: string }).taskId)

    const release = Promise.withResolvers<void>()
    ;(first.handle as Record<string, unknown>).dispose = vi.fn(() => release.promise)
    const rotating = manager.newSession(NOVEL)
    // 等轮换进入异步尾巴（同步清理已完成、保留句柄未释放完）
    await new Promise(resolve => setTimeout(resolve, 10))
    const pendingChat = manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '轮换中', sessionId: 'slot-switch-gate' })
    const switching = manager.switchAgent(NOVEL, C().agents.novelWriterId)

    release.resolve()
    expect(await rotating).toMatchObject({ rotated: true })
    // 轮换先收尾、任务占位已生效：切换必须按 task_running 拒绝，不得并发清理这份新上下文
    expect(await switching).toMatchObject({ switched: false, reason: 'task_running' })
    const second = await pendingChat
    expect(second).toMatchObject({ accepted: true })
    await waitForDone((second as { taskId: string }).taskId)
    expect(whiteboxState(NOVEL).currentAgent).toBe(C().agents.novelGeneralId)
  })

  it('同键 fork 在途：新消息按 forkBusy 拒绝（不得以旧上下文占位）', async () => {
    const slot = installSession({ seqAtCreate: () => 0 })
    const task = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '先说话', sessionId: 'slot-fork-guard' })
    await waitForDone((task as { taskId: string }).taskId)
    const state = whiteboxState(NOVEL)
    state.forkingKeys.add('slot-fork-guard')
    try {
      await expect(manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '并发消息', sessionId: 'slot-fork-guard' }))
        .rejects.toThrow(C().uiMessages.forkBusy)
      expect(mockSdk.createDshSession).toHaveBeenCalledTimes(1)
    } finally {
      state.forkingKeys.delete('slot-fork-guard')
    }
    void slot
  })

  it('同键 fork 在途：待送达提升暂缓停放（条目保留台账按 forkBusy 回报，不以旧键起跑）', async () => {
    installSession({ seqAtCreate: () => 0 })
    const task = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '先说话', sessionId: 'slot-pending-fork' })
    const hostTaskId = (task as { taskId: string }).taskId
    // 宿主任务运行中排队一条待送达；收尾后条目停放台账等待提升
    const queued = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '排队消息', sessionId: 'slot-pending-fork', delivery: 'queue' })
    const pendingId = (queued as { taskId: string }).taskId
    await waitForDone(hostTaskId)
    const state = whiteboxState(NOVEL)
    expect(state.pendingMessages.some(entry => (entry as { id?: string }).id === pendingId)).toBe(true)
    state.forkingKeys.add('slot-pending-fork')
    try {
      await expect(manager.updatePending(NOVEL, pendingId, 'promote')).resolves.toEqual({ ok: false, reason: C().uiMessages.forkBusy })
      // 条目按原位重新停放：不取消、不送达、不建新任务（fork 种子安装期间 runChat 会拿不到前缀）
      expect(state.pendingMessages.some(entry => (entry as { id?: string }).id === pendingId)).toBe(true)
      expect(sent.some(item => (item.channel === C().ipcChannels.AGENT_PENDING_CANCELLED || item.channel === C().ipcChannels.AGENT_PENDING_DELIVERED)
        && item.payload.pendingId === pendingId)).toBe(false)
    } finally {
      state.forkingKeys.delete('slot-pending-fork')
    }
  })

  it('同键 fork 已在途：再次 fork 直接拒绝（不得并发读同一份会话日志）', async () => {
    installSession({ seqAtCreate: () => 0 })
    const task = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '先说话', sessionId: 'slot-double' })
    await waitForDone((task as { taskId: string }).taskId)
    const state = whiteboxState(NOVEL)
    state.forkingKeys.add('slot-double')
    try {
      await expect(manager.forkSession(NOVEL, { sessionId: 'slot-double', targetId: (task as { taskId: string }).taskId }))
        .rejects.toThrow(C().uiMessages.forkBusy)
    } finally {
      state.forkingKeys.delete('slot-double')
    }
  })

  it('fork 缺 cwd：小说窗口未打开（不解析会话、不落种子）', async () => {
    await expect(manager.forkSession('别的小说', { sessionId: 'slot-x', targetId: 'task-x' }))
      .rejects.toThrow('小说窗口未打开')
    expect(mockSdk.createDshSession).not.toHaveBeenCalled()
  })

  it('会话落盘失败只留痕：保留句柄的冲刷与释放、fork 释放照常完成', async () => {
    // flush 拒绝：flushSessionSafely 吞掉（冲不出去最多损失一次 resume 连续性，不得把任务收尾打成失败）
    const first = installSession({ seqAtCreate: () => 5, onPrompt: emit => { emit({ type: 'turn_start', turn: 1, seq: 6 }); emit({ type: 'text_delta', delta: '答' }); emit({ type: 'turn_end', turn: 1, reason: 'completed', seq: 8 }); return 9 } })
    ;(first.handle as Record<string, unknown>).flush = () => Promise.reject(new Error('落盘失败'))
    const task = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '问', sessionId: 'slot-flush' })
    await waitForDone((task as { taskId: string }).taskId)
    // 收尾冲刷失败被吞，保留照常
    expect(first.disposed()).toBe(0)

    await manager.forkSession(NOVEL, { sessionId: 'slot-flush', targetId: (task as { taskId: string }).taskId })
    // 释放保留句柄前的冲刷同样吞掉失败，句柄仍被释放
    expect(first.disposed()).toBe(1)
  })

  it('retained dispose 失败只留痕：登记先行摘除，轮换照常返回', async () => {
    const first = installSession({ seqAtCreate: () => 2 })
    const task = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '问', sessionId: 'slot-dispose' })
    await waitForDone((task as { taskId: string }).taskId)
    ;(first.handle as Record<string, unknown>).dispose = vi.fn(async () => { throw new Error('释放失败') })

    const rotated = await manager.newSession(NOVEL)
    expect(rotated.rotated).toBe(true)
  })

  it('fork：句柄仅存在于 liveSessions（收尾前中断的泄漏窗口）走在途释放分支，dispose 失败被吞', async () => {
    // session.subscribe 同步抛错：runChat 在建会话后、try/finally 之前中断，
    // chat 兜底释放任务位但 liveSessions 仍持句柄（finally 未执行）——fork 应能从 liveSessions 取到并释放
    const broken = installSession({ seqAtCreate: () => 5 })
    ;(broken.handle as Record<string, unknown>).subscribe = vi.fn(() => { throw new Error('订阅失败') })
    const task = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '问', sessionId: 'slot-live' })
    const taskId = (task as { taskId: string }).taskId
    await waitForError(taskId)
    ;(broken.handle as Record<string, unknown>).dispose = vi.fn(async () => { throw new Error('在途释放失败') })

    const result = await manager.forkSession(NOVEL, { sessionId: 'slot-live', targetId: taskId })

    // 回退回执带回官方 fork 的闭区间上界（渲染层据此判定截断后是否还有可回退内容）
    expect(result).toEqual({ success: true, boundary: 4 })
    expect(broken.seedCalls).toContain(4)
    expect(whiteboxState(NOVEL).liveSessions.has('slot-live')).toBe(false)
  })

  it('消息锚点：已投递消息经 dsh 消息标识定位边界，fork 一并清退该会话的待送达条目', async () => {
    const session = installSession({ seqAtCreate: () => 3, onPrompt: emit => { emit({ type: 'turn_start', turn: 1, seq: 4 }); emit({ type: 'text_delta', delta: '宿主' }); emit({ type: 'turn_end', turn: 1, reason: 'completed', seq: 6 }); return 7 } })
    const host = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '宿主问', sessionId: 'slot-msg' })
    const hostTaskId = (host as { taskId: string }).taskId
    // 运行中入账（队列投递）：条目认领/停放出账后仍按 dsh 消息标识保留回退锚点
    const queued = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '排队问', sessionId: 'slot-msg', delivery: 'queue' })
    const pendingId = (queued as { taskId: string }).taskId
    await waitForDone(hostTaskId)
    // 已停放的排队条目：fork 时用其 dsh 消息标识定位日志序号
    ;(session.handle as Record<string, unknown>).anchorSeqOfUserMessage = vi.fn(() => 6)
    sent.length = 0

    await manager.forkSession(NOVEL, { sessionId: 'slot-msg', targetId: pendingId })

    // 边界 = dsh 消息序号 - 1；种子按该边界截取
    expect(session.seedCalls).toEqual([5])
    // 清退推送：待送达条目连同 inbox 副本一并移除（forkPurgedPending）
    expect(sent.some(item => item.channel === C().ipcChannels.AGENT_PENDING_CANCELLED
      && item.payload.pendingId === pendingId)).toBe(true)
    expect(session.disposed()).toBe(1)
  })

  it('收尾替换旧保留句柄：旧句柄释放失败只留痕，新句柄照常保留（白盒构造防御前置态）', async () => {
    // 公开 API 下同键任务互斥（在途时进入排队而非并行），正常流不可能在任务在途时存在同键旧保留句柄；
    // 白盒注入构造「状态损坏/竞态」的收尾替换分支前置态
    const stale = { dispose: vi.fn(async () => { throw new Error('旧句柄释放失败') }) }
    const current = installSession({
      seqAtCreate: () => 2,
      onPrompt: () => {
        whiteboxState(NOVEL).retainedSessions.set('slot-replace', stale)
        return 3
      },
    })
    const task = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '问', sessionId: 'slot-replace' })
    await waitForDone((task as { taskId: string }).taskId)

    expect(stale.dispose).toHaveBeenCalledTimes(1)
    // 新句柄保留（可继续 fork），旧句柄的失败被吞
    expect(current.disposed()).toBe(0)
  })
})
