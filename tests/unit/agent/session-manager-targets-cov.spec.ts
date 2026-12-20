/**
 * SessionManager 目标覆盖补充：
 * 1. 建会话窗口内入账的「结束后发送」（delivery=after）条目在 reconcilePending 中不投 inbox：
 *    清掉可能残留的 dshMessageId 并继续保留台账，整轮收尾后启动独立下一轮；
 * 2. 进程重启后的新 SessionManager 从磁盘台账加载 activePersistKeys / persistKeyAgent，
 *    以切代理重铸后的持久键 resume（ensurePersistLedger 加载与日志路径）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Mock } from 'vitest'
import type { AgentId } from '../../../src/shared/types/agent'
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
  onPrompt?: (emit: (event: { type: string; [key: string]: unknown }) => void, call: number) => number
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

const NOVEL = '台账与对账契约小说'
const GENERAL = C().agents.novelGeneralId as AgentId
const WRITER = C().agents.novelWriterId as AgentId
let root = ''
let novelDir = ''
let manager: SessionManager
const sent: Array<{ channel: string; payload: Record<string, unknown> }> = []

const mockWindowManager = {
  getNovelCwd: (novelId: string) => (novelId === NOVEL ? novelDir : null),
  getWebContents: () => ({ send: (channel: string, payload: unknown) => sent.push({ channel, payload: payload as Record<string, unknown> }) }),
  onNovelWindowClosed: () => () => undefined,
} as unknown as WindowManager

async function seedWorkspace(): Promise<void> {
  await mkdir(join(novelDir, '正文'), { recursive: true })
  await mkdir(join(novelDir, '.inkmind'), { recursive: true })
  await mkdir(join(root, '.inkmind', 'agents'), { recursive: true })
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/** 组装模拟 dsh 会话并登记到 mockSdk.sessions（默认每次 createDshSession 返回该句柄） */
function installSession(script: SessionMockScript = {}): {
  handle: Record<string, unknown>
  disposed: () => number
} {
  let subscriber: ((event: { type: string; [key: string]: unknown }) => void) | null = null
  let seq = script.seqAtCreate?.() ?? 0
  let call = 0
  let disposeCount = 0
  const handle: Record<string, unknown> = {
    subscribe: (cb: (event: { type: string; [key: string]: unknown }) => void) => {
      subscriber = cb
      return () => { subscriber = null }
    },
    prompt: vi.fn(async () => {
      call += 1
      seq = script.onPrompt?.((event) => subscriber?.(event), call) ?? seq + 1
      return { text: 'ok', interrupted: false }
    }),
    abort: vi.fn(),
    steer: vi.fn((text: string) => `dsh-steer-${text}`),
    followup: vi.fn((text: string) => `dsh-followup-${text}`),
    removePending: vi.fn(() => true),
    pending: vi.fn(() => ({ nextStep: [], nextTurn: [] })),
    dispose: vi.fn(async () => { disposeCount += 1 }),
    lastRunError: vi.fn(() => undefined),
    lastTurnEndReason: vi.fn(() => 'completed'),
    sessionSeq: () => seq,
    forkSeedThrough: (boundary: number) => [{ type: 'seed', boundary }],
    snapshotPrefix: (boundary: number) => [{ type: 'prefix', boundary }],
    anchorSeqOfUserMessage: () => undefined,
  }
  mockSdk.createDshSession.mockImplementation(async () => handle)
  mockSdk.sessions.push(handle)
  return { handle, disposed: () => disposeCount }
}

async function waitForDone(taskId: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const hit = sent.some(item => item.channel === C().ipcChannels.AGENT_DONE && item.payload.taskId === taskId)
    if (hit) return
    if (Date.now() > deadline) throw new Error(`等待任务终态超时：${taskId}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

interface WhiteboxState {
  pendingMessages: Array<{
    id: string
    historyKey: string
    ownerTaskId: string
    delivery: string
    dshMessageId?: string
    text: string
  }>
}

function whiteboxState(novelId: string): WhiteboxState {
  const sessions = (manager as unknown as { sessions: Map<string, WhiteboxState> }).sessions
  const state = sessions.get(novelId)
  if (!state) throw new Error(`会话状态不存在：${novelId}`)
  return state
}

beforeEach(async () => {
  fakeUserData.path = await mkdtemp(join(tmpdir(), 'inkmind-session-targets-ud-'))
  root = await mkdtemp(join(tmpdir(), 'inkmind-session-targets-'))
  mockRoot.current = root
  novelDir = join(root, NOVEL)
  await seedWorkspace()
  sent.length = 0
  mockSdk.sessions.length = 0
  mockSdk.createDshSession.mockReset()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
  manager = new SessionManager(mockWindowManager)
})

afterEach(async () => {
  manager?.dispose(NOVEL)
  vi.restoreAllMocks()
  await rmWithRetry(root)
  await rmWithRetry(fakeUserData.path)
})

describe('SessionManager 目标覆盖', () => {
  it('建会话窗口内入账的 delivery=after：对账清 dshMessageId 且不投 inbox，收尾后启动独立下一轮', async () => {
    const createGate = deferred<void>()
    const promptGate = deferred<{ text: string; interrupted: boolean }>()
    const first = installSession({ seqAtCreate: () => 1 })
    ;(first.handle as { prompt: Mock }).prompt = vi.fn(async () => promptGate.promise)
    mockSdk.createDshSession.mockImplementationOnce(async () => {
      await createGate.promise
      return first.handle
    })

    const firstTask = await manager.chat(NOVEL, { agentId: GENERAL, text: 'first', sessionId: 'slot-after-window' })
    const firstTaskId = (firstTask as { taskId: string }).taskId
    await vi.waitFor(() => expect(mockSdk.createDshSession).toHaveBeenCalledTimes(1), { timeout: 5000 })

    // 建会话窗口内第二次发送：宿主任务在途、live session 尚未建立，delivery=after 入台账不投 inbox
    const pending = await manager.chat(NOVEL, {
      agentId: GENERAL,
      text: 'after-turn',
      sessionId: 'slot-after-window',
      delivery: 'after',
    })
    expect(pending).toMatchObject({ accepted: true, pending: 'after' })
    const pendingId = (pending as { taskId: string }).taskId
    const entry = whiteboxState(NOVEL).pendingMessages.find(item => item.id === pendingId)!
    expect(entry).toBeTruthy()
    expect(entry.delivery).toBe('after')
    // 白盒注入残留标识：reconcilePending 必须清掉它并 continue（不得走投递分支）
    entry.dshMessageId = 'stale-after-message'
    expect(first.handle.steer).not.toHaveBeenCalled()
    expect(first.handle.followup).not.toHaveBeenCalled()

    createGate.resolve()
    await vi.waitFor(() => expect(first.handle.prompt).toHaveBeenCalled(), { timeout: 5000 })
    // 对账后：条目仍归当前任务持有，dshMessageId 已清空，不投 inbox
    await vi.waitFor(() => expect(entry.dshMessageId).toBeUndefined(), { timeout: 5000 })
    expect(entry.ownerTaskId).toBe(firstTaskId)
    expect(whiteboxState(NOVEL).pendingMessages.some(item => item.id === pendingId)).toBe(true)
    expect(first.handle.steer).not.toHaveBeenCalled()
    expect(first.handle.followup).not.toHaveBeenCalled()
    expect(sent.some(item => item.channel === C().ipcChannels.AGENT_PENDING_DELIVERED && item.payload.pendingId === pendingId)).toBe(false)

    const second = installSession({ seqAtCreate: () => 1 })
    promptGate.resolve({ text: 'first done', interrupted: false })
    await waitForDone(firstTaskId)

    // 整轮收尾后以该 after 条目启动独立下一轮（同一会话键 resume）
    await vi.waitFor(() => expect(second.handle.prompt).toHaveBeenCalled(), { timeout: 10_000 })
    expect(String((second.handle.prompt as Mock).mock.calls[0]![0])).toContain('after-turn')
    await vi.waitFor(() => {
      expect(sent.some(item => item.channel === C().ipcChannels.AGENT_PENDING_DELIVERED
        && item.payload.pendingId === pendingId && item.payload.asTurn === true)).toBe(true)
    }, { timeout: 5000 })
    await vi.waitFor(() => {
      expect(sent.some(item => item.channel === C().ipcChannels.AGENT_DONE && item.payload.taskId !== firstTaskId)).toBe(true)
    }, { timeout: 10_000 })
  })

  it('重启后的新 manager 从磁盘台账加载生效键与代理身份：以切代理重铸键 resume 且日志留痕', async () => {
    const ledgerFile = join(novelDir, '.inkmind', C().paths.sessionPersistLedgerFile)
    const readLedger = async (): Promise<Record<string, { persistKey?: string; agentId?: string }>> =>
      JSON.parse(await readFile(ledgerFile, 'utf-8')) as Record<string, { persistKey?: string; agentId?: string }>

    installSession({ seqAtCreate: () => 5 })
    const first = await manager.chat(NOVEL, { agentId: WRITER, text: '第一问', sessionId: 'restart-key' })
    await waitForDone((first as { taskId: string }).taskId)
    // 台账落盘是 best-effort 异步写：先等首轮稳定键落定，避免与第二次重铸写竞争
    await vi.waitFor(async () => {
      const raw = await readLedger()
      expect(raw['restart-key']).toEqual({ persistKey: `inkmind:${NOVEL}::restart-key`, agentId: WRITER })
    }, { timeout: 10_000 })

    installSession({ seqAtCreate: () => 1 })
    const second = await manager.chat(NOVEL, { agentId: GENERAL, text: '切代理', sessionId: 'restart-key' })
    await waitForDone((second as { taskId: string }).taskId)
    expect((mockSdk.createDshSession.mock.calls.at(-1)?.[0] as { persistentId?: string }).persistentId)
      .toContain('::novel-general')

    await vi.waitFor(async () => {
      const raw = await readLedger()
      expect(raw['restart-key']?.persistKey).toBe(`inkmind:${NOVEL}::restart-key::novel-general`)
      expect(raw['restart-key']?.agentId).toBe(GENERAL)
    }, { timeout: 10_000 })

    // 模拟进程重启：新 manager 内存登记为空，ensurePersistLedger 从磁盘台账恢复
    installSession({ seqAtCreate: () => 1 })
    const restarted = new SessionManager(mockWindowManager)
    try {
      const third = await restarted.chat(NOVEL, { agentId: GENERAL, text: '重启后继续', sessionId: 'restart-key' })
      await waitForDone((third as { taskId: string }).taskId)
      const options = mockSdk.createDshSession.mock.calls.at(-1)?.[0] as { persistentId?: string }
      expect(options.persistentId).toBe(`inkmind:${NOVEL}::restart-key::novel-general`)
    } finally {
      restarted.dispose(NOVEL)
    }
  })
})
