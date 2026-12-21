/**
 * 后台续行轮观察者单测（SessionManager.startBackgroundTurnWatch / stopBackgroundTurnWatch）。
 *
 * 背景：官方异步子代理结算通知会在空闲保留句柄上自行 followup 开新轮，不经 runChat；
 * 不挂观察者则整轮流式输出、工具卡与文件变更归属静默丢失。本文件钉住四条契约：
 *  1. 轮次可见：挂载后首个有效事件即合成 `background-turn:<键>:<轮>` 任务并转发正文/思考/工具/
 *     上下文用量/子会话/压缩事件到该 taskId；
 *  2. 归属正确：文件写入归属改指到该轮 taskId；收轮经 finishTask 投终态并释放任务位；
 *  3. 可取消：stop() 撤订阅、把在途轮按 aborted 收口并释放任务位；
 *  4. 不双跑：宿主开新任务前与释放保留句柄前都先 stop 观察者，窗口关闭清除全部观察者。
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
const NOVEL = 'bg-turn-novel'

const mockSdk = vi.hoisted(() => ({ createDshSession: vi.fn() }))
vi.mock('../../../src/main/agent/dsh-runtime-loader.js', () => ({
  loadDshRuntime: vi.fn(async () => ({ createDshSession: mockSdk.createDshSession })),
}))

import { SessionManager } from '../../../src/main/agent/session-manager.js'
import { C } from '../../../src/shared/app-config.js'
import type { WindowManager } from '../../../src/main/window-manager.js'

let root = ''
let novelDir = ''
let manager: SessionManager

const mockWindowManager = {
  getNovelCwd: (novelId: string) => (novelId === NOVEL ? novelDir : null),
  getWebContents: () => ({ send: (channel: string, payload: unknown) => sent.push({ channel, payload: payload as Record<string, unknown> }) }),
  onNovelWindowClosed: () => () => undefined,
} as unknown as WindowManager

/** 可被观察的会话句柄：subscribe 收集监听器，测试手动 emit 官方式事件 */
function installSession(): {
  handle: Record<string, unknown>
  emit: (event: { type: string; [key: string]: unknown }) => void
  emitRaw: (event: { type: string; [key: string]: unknown }) => void
  emitCount: () => number
  disposed: () => number
} {
  const subscribers = new Set<(event: { type: string; [key: string]: unknown }) => void>()
  const allSubscribers: Array<(event: { type: string; [key: string]: unknown }) => void> = []
  let disposeCount = 0
  const handle: Record<string, unknown> = {
    subscribe: (cb: (event: { type: string; [key: string]: unknown }) => void) => {
      subscribers.add(cb)
      allSubscribers.push(cb)
      return () => { subscribers.delete(cb) }
    },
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
  return {
    handle,
    emit: event => { for (const cb of [...subscribers]) cb(event) },
    emitRaw: event => { for (const cb of [...allSubscribers]) cb(event) },
    emitCount: () => subscribers.size,
    disposed: () => disposeCount,
  }
}

/** 取白盒 state 里的任务台账（断言任务位登记与释放） */
interface WhiteboxState {
  activeTaskIds: Set<string>
  taskControllers: Map<string, AbortController>
  taskHistoryKeys: Map<string, string>
  taskAbortSessions: Map<string, () => void>
  backgroundWatches: Map<string, { stop: () => void }>
  retainedSessions: Map<string, unknown>
  writeTaskRefs: Map<string, { taskId: string }>
  pendingMessages: Array<{
    id: string
    historyKey: string
    ownerTaskId: string
    delivery: 'steer' | 'queue'
    text: string
    dshMessageId?: string
    data?: { agentId: string; text: string }
  }>
  fileChanges: Map<string, unknown[]>
  closing: boolean
}
function whitebox(novelId: string): WhiteboxState {
  const sessions = (manager as unknown as { sessions: Map<string, WhiteboxState> }).sessions
  const state = sessions.get(novelId)
  if (!state) throw new Error(`会话状态不存在：${novelId}`)
  return state
}

/** 等任务终态帧（按 taskId 过滤，避免命中更早任务） */
async function waitForDone(taskId: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (sent.some(item => item.channel === C().ipcChannels.AGENT_DONE && item.payload.taskId === taskId)) return
    if (Date.now() > deadline) throw new Error(`等待任务终态超时：${taskId}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/** 跑一轮完整对话（runChat 真跑）：收尾后句柄进入保留面并自动挂上后台轮观察者 */
async function retainViaChat(historyKey: string): Promise<{
  session: ReturnType<typeof installSession>
  state: WhiteboxState
}> {
  const session = installSession()
  const task = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '先聊一下', sessionId: historyKey })
  await waitForDone((task as { taskId: string }).taskId)
  return { session, state: whitebox(NOVEL) }
}

function roundText(taskId: string): string {
  return sent
    .filter(item => item.channel === C().ipcChannels.AGENT_TEXT_DELTA && item.payload.taskId === taskId)
    .map(item => String(item.payload.delta ?? ''))
    .join('')
}

function roundId(historyKey: string, round: number): string {
  return `${C().paths.backgroundTurnTaskPrefix}${historyKey}:${round}`
}

beforeEach(async () => {
  fakeUserData.path = await mkdtemp(join(tmpdir(), 'inkmind-bgturn-ud-'))
  root = await mkdtemp(join(tmpdir(), 'inkmind-bgturn-'))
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
  await new Promise(resolve => setTimeout(resolve, 0))
  await rmWithRetry(root)
  await rmWithRetry(fakeUserData.path)
})

describe('后台续行轮观察者', () => {
  it('挂载后首个有效事件即开轮：正文/思考/工具/上下文用量/子会话/压缩按合成任务 id 转发', async () => {
    const { session, state } = await retainViaChat('slot-1')
    expect(session.emitCount()).toBe(1)

    session.emit({ type: 'turn_start', turn: 1, seq: 1 })
    session.emit({ type: 'text_delta', delta: '第一段' })
    const taskId = roundId('slot-1', 1)
    expect(roundText(taskId)).toBe('第一段')
    expect(state.activeTaskIds.has(taskId)).toBe(true)
    expect(state.taskControllers.has(taskId)).toBe(true)
    expect(state.writeTaskRefs.get('slot-1')?.taskId).toBe(taskId)

    session.emit({ type: 'reasoning_delta', delta: '想一下' })
    session.emit({ type: 'tool_start', tool: 'read', callId: 'c1' })
    session.emit({ type: 'tool_end', tool: 'read', callId: 'c1', success: true })
    session.emit({
      type: 'context_usage',
      provider: 'p1',
      providerName: '供应商',
      model: 'm1',
      contextWindow: 1000,
      usage: { inputTokens: 10, outputTokens: 2 },
    })
    session.emit({ type: 'sub_session', subTaskId: 'sub-1', agentId: 'novel-writer', phase: 'start', depth: 1 })
    session.emit({ type: 'compaction', compactionId: 'cmp-1', shadowedCount: 1, shadowedTokens: 5, provider: 'p1', model: 'm1' })

    expect(sent.some(item => item.channel === C().ipcChannels.AGENT_REASONING && item.payload.taskId === taskId)).toBe(true)
    expect(sent.some(item => item.channel === C().ipcChannels.AGENT_TOOL_EVENT && item.payload.taskId === taskId && item.payload.phase === 'start')).toBe(true)
    expect(sent.some(item => item.channel === C().ipcChannels.AGENT_TOOL_EVENT && item.payload.taskId === taskId && item.payload.phase === 'end')).toBe(true)
    expect(sent.some(item => item.channel === C().ipcChannels.AGENT_CONTEXT_USAGE && item.payload.taskId === taskId)).toBe(true)
    expect(sent.some(item => item.channel === C().ipcChannels.AGENT_SUB_SESSION_EVENT && item.payload.taskId === taskId)).toBe(true)
    expect(sent.some(item => item.channel === C().ipcChannels.AGENT_COMPACTION
      && item.payload.sessionId === 'slot-1' && item.payload.taskId === taskId)).toBe(true)

    // 中止回调同时中止官方会话与轮控制器
    const controller = state.taskControllers.get(taskId)!
    const controllerAbort = vi.spyOn(controller, 'abort')
    const sessionAbort = session.handle.abort as ReturnType<typeof vi.fn>
    state.taskAbortSessions.get(taskId)!()
    expect(sessionAbort).toHaveBeenCalled()
    expect(controllerAbort).toHaveBeenCalled()
  })

  it('收轮按原因投终态：completed / max-tokens / 仅文件产出 / blocked / error / aborted / 空产出', async () => {
    const { session, state } = await retainViaChat('slot-2')

    // completed → stop
    session.emit({ type: 'turn_start', turn: 1, seq: 1 })
    session.emit({ type: 'text_delta', delta: '产出' })
    session.emit({ type: 'turn_end', turn: 1, reason: 'completed', seq: 2 })
    const done1 = sent.find(item => item.channel === C().ipcChannels.AGENT_DONE && item.payload.taskId === roundId('slot-2', 1))
    expect(done1?.payload.finishReason).toBe('stop')
    expect(state.activeTaskIds.has(roundId('slot-2', 1))).toBe(false)

    // max-tokens → truncated
    session.emit({ type: 'turn_start', turn: 2, seq: 3 })
    session.emit({ type: 'text_delta', delta: '截断' })
    session.emit({ type: 'turn_end', turn: 2, reason: 'max-tokens', seq: 4 })
    const done2 = sent.find(item => item.channel === C().ipcChannels.AGENT_DONE && item.payload.taskId === roundId('slot-2', 2))
    expect(done2?.payload.truncated).toBe(true)

    // 仅文件产出（无正文）→ stop，不误报空产出
    state.fileChanges.set(roundId('slot-2', 3), [{ versionId: 'v1' }])
    session.emit({ type: 'turn_start', turn: 3, seq: 5 })
    session.emit({ type: 'turn_end', turn: 3, reason: 'completed', seq: 6 })
    expect(sent.some(item => item.channel === C().ipcChannels.AGENT_DONE && item.payload.taskId === roundId('slot-2', 3))).toBe(true)

    // blocked 且空产出 → ERROR 安全策略文案
    session.emit({ type: 'turn_start', turn: 4, seq: 7 })
    session.emit({ type: 'tool_start', tool: 'read' })
    session.emit({ type: 'turn_end', turn: 4, reason: 'blocked', seq: 8 })
    const blocked = sent.find(item => item.channel === C().ipcChannels.AGENT_ERROR && item.payload.taskId === roundId('slot-2', 4))
    expect(String(blocked?.payload.error)).toContain('安全策略')

    // error → ERROR 模型运行出错
    session.emit({ type: 'turn_start', turn: 5, seq: 9 })
    session.emit({ type: 'turn_end', turn: 5, reason: 'error', seq: 10 })
    const errored = sent.find(item => item.channel === C().ipcChannels.AGENT_ERROR && item.payload.taskId === roundId('slot-2', 5))
    expect(String(errored?.payload.error)).toContain('模型运行出错')

    // completed 但无文本/思考/文件 → 空产出 ERROR（走 unknown 归因）
    session.emit({ type: 'turn_start', turn: 6, seq: 11 })
    session.emit({ type: 'tool_start', tool: 'read' })
    session.emit({ type: 'turn_end', turn: 6, reason: 'completed', seq: 12 })
    const empty = sent.find(item => item.channel === C().ipcChannels.AGENT_ERROR && item.payload.taskId === roundId('slot-2', 6))
    expect(String(empty?.payload.error)).toContain('未收到')

    // aborted → DONE aborted
    session.emit({ type: 'turn_start', turn: 7, seq: 13 })
    session.emit({ type: 'text_delta', delta: '半截' })
    session.emit({ type: 'turn_end', turn: 7, reason: 'aborted', seq: 14 })
    const aborted = sent.find(item => item.channel === C().ipcChannels.AGENT_DONE && item.payload.taskId === roundId('slot-2', 7))
    expect(aborted?.payload.finishReason).toBe('aborted')

    // 思考产出也算可见产出
    session.emit({ type: 'turn_start', turn: 8, seq: 15 })
    session.emit({ type: 'reasoning_delta', delta: '推理' })
    session.emit({ type: 'turn_end', turn: 8, reason: 'completed', seq: 16 })
    expect(sent.some(item => item.channel === C().ipcChannels.AGENT_DONE && item.payload.taskId === roundId('slot-2', 8))).toBe(true)
  })

  it('turn_start 打断在途轮时先 completed 收口旧轮，再开新轮', async () => {
    const { session, state } = await retainViaChat('slot-restart')
    session.emit({ type: 'turn_start', turn: 1, seq: 1 })
    session.emit({ type: 'text_delta', delta: 'A' })
    session.emit({ type: 'turn_start', turn: 2, seq: 2 })
    session.emit({ type: 'text_delta', delta: 'B' })
    expect(sent.some(item => item.channel === C().ipcChannels.AGENT_DONE && item.payload.taskId === roundId('slot-restart', 1))).toBe(true)
    expect(roundText(roundId('slot-restart', 2))).toBe('B')
    expect(state.activeTaskIds.has(roundId('slot-restart', 1))).toBe(false)
    expect(state.activeTaskIds.has(roundId('slot-restart', 2))).toBe(true)
    session.emit({ type: 'turn_end', turn: 2, reason: 'completed', seq: 3 })
  })

  it('stop() 撤订阅并把在途轮按 aborted 收口；重复 stop 幂等', async () => {
    await manager.releaseRetainedSession('不存在的书', 'slot-missing')
    const { session, state } = await retainViaChat('slot-stop')
    session.emit({ type: 'turn_start', turn: 1, seq: 1 })
    session.emit({ type: 'text_delta', delta: '半截' })
    const taskId = roundId('slot-stop', 1)
    const watch = state.backgroundWatches.get('slot-stop')!
    expect(watch).toBeDefined()

    await manager.releaseRetainedSession(NOVEL, 'slot-stop')
    const done = sent.find(item => item.channel === C().ipcChannels.AGENT_DONE && item.payload.taskId === taskId)
    expect(done?.payload.finishReason).toBe('aborted')
    expect(state.activeTaskIds.has(taskId)).toBe(false)
    expect(state.backgroundWatches.has('slot-stop')).toBe(false)
    expect(session.disposed()).toBe(1)
    expect(session.emitCount()).toBe(0)

    // 重复 stop 幂等；已撤订阅的回调即使被误触发也不得转发（stopped 守卫）
    watch.stop()
    const before = roundText(taskId)
    session.emitRaw({ type: 'text_delta', delta: '撤销后' })
    expect(roundText(taskId)).toBe(before)
  })

  it('空闲观察者释放时不投伪造终态帧（无在途轮走非 active 分支）', async () => {
    const { session, state } = await retainViaChat('slot-idle-stop')
    session.emit({ type: 'turn_start', turn: 1, seq: 1 })
    session.emit({ type: 'text_delta', delta: 'A' })
    session.emit({ type: 'turn_end', turn: 1, reason: 'completed', seq: 2 })
    const before = sent.filter(item => item.channel === C().ipcChannels.AGENT_DONE).length
    await manager.releaseRetainedSession(NOVEL, 'slot-idle-stop')
    expect(sent.filter(item => item.channel === C().ipcChannels.AGENT_DONE)).toHaveLength(before)
    expect(state.backgroundWatches.has('slot-idle-stop')).toBe(false)
    expect(session.disposed()).toBe(1)
  })

  it('幂等：同键重复挂观察者不产生第二条订阅', async () => {
    const { session, state } = await retainViaChat('slot-idem')
    const start = (manager as unknown as {
      startBackgroundTurnWatch: (novelId: string, historyKey: string, handle: unknown, state: WhiteboxState) => void
    }).startBackgroundTurnWatch.bind(manager)
    start(NOVEL, 'slot-idem', session.handle, state)
    expect(session.emitCount()).toBe(1)
  })

  it('挂载前残留事件按 seq 丢弃；挂载后无 turn_start 的首个轮内事件与跨轮事件直接开轮', async () => {
    const session = installSession()
    let seqCalls = 0
    session.handle.sessionSeq = () => {
      seqCalls += 1
      // 第一次是 runChat 取任务锚点；第二次是观察者取 attachSeq，注入异常走兜底
      if (seqCalls === 1) return 0
      throw new Error('会话日志不可用')
    }
    const task = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '先聊', sessionId: 'slot-seq' })
    await waitForDone((task as { taskId: string }).taskId)

    // attachSeq 兜底 0：无 seq 的事件仍丢弃，带 seq 的正文直接开轮
    session.emit({ type: 'text_delta', delta: '无序号丢弃' })
    session.emit({ type: 'text_delta', delta: '直接开轮', seq: 3 })
    const firstId = roundId('slot-seq', 1)
    expect(roundText(firstId)).toBe('直接开轮')
    expect(whitebox(NOVEL).activeTaskIds.has(firstId)).toBe(true)

    session.emit({ type: 'turn_end', turn: 1, reason: 'completed', seq: 4 })
    // 已开过轮且当前轮已收尾：下一条非 turn_start 轮内事件开新一轮
    session.emit({ type: 'reasoning_delta', delta: '第二轮推理', seq: 5 })
    const secondId = roundId('slot-seq', 2)
    expect(whitebox(NOVEL).activeTaskIds.has(secondId)).toBe(true)
    session.emit({ type: 'turn_end', turn: 2, reason: 'completed', seq: 6 })
    expect(sent.some(item => item.channel === C().ipcChannels.AGENT_REASONING && item.payload.taskId === secondId)).toBe(true)
  })

  it('挂载后 seq 小于 attachSeq 的残留事件丢弃，后续事件正常开轮', async () => {
    const session = installSession()
    session.handle.sessionSeq = () => 5
    const task = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '先聊', sessionId: 'slot-seq-old' })
    await waitForDone((task as { taskId: string }).taskId)

    session.emit({ type: 'text_delta', delta: '残留', seq: 3 })
    expect(roundText(roundId('slot-seq-old', 1))).toBe('')
    expect(whitebox(NOVEL).activeTaskIds.size).toBe(0)

    session.emit({ type: 'text_delta', delta: '新轮', seq: 6 })
    expect(roundText(roundId('slot-seq-old', 1))).toBe('新轮')
    session.emit({ type: 'turn_end', turn: 1, reason: 'completed', seq: 7 })
  })

  it('宿主开新任务前先撤观察者并释放旧保留句柄', async () => {
    const { session, state } = await retainViaChat('slot-next')
    session.emit({ type: 'turn_start', turn: 1, seq: 1 })
    session.emit({ type: 'text_delta', delta: 'A' })
    session.emit({ type: 'turn_end', turn: 1, reason: 'completed', seq: 2 })
    expect(state.backgroundWatches.has('slot-next')).toBe(true)

    const nextSession = installSession()
    const task = await manager.chat(NOVEL, { agentId: C().agents.novelGeneralId, text: '下一轮', sessionId: 'slot-next' })
    await waitForDone((task as { taskId: string }).taskId)
    expect(session.disposed()).toBeGreaterThanOrEqual(1)
    expect(state.retainedSessions.get('slot-next')).toBe(nextSession.handle)
    expect(state.backgroundWatches.has('slot-next')).toBe(true)
    const framesAfterSwitch = sent.length
    session.emit({ type: 'text_delta', delta: '旧句柄残留' })
    expect(sent.length).toBe(framesAfterSwitch)
  })

  it('dispose 清除全部观察者并把在途轮按 aborted 收口', async () => {
    const { session, state } = await retainViaChat('slot-dispose')
    session.emit({ type: 'turn_start', turn: 1, seq: 1 })
    session.emit({ type: 'text_delta', delta: '在跑' })
    const taskId = roundId('slot-dispose', 1)
    manager.dispose(NOVEL)
    expect(state.backgroundWatches.size).toBe(0)
    expect(state.activeTaskIds.has(taskId)).toBe(false)
    expect(sent.some(item => item.channel === C().ipcChannels.AGENT_DONE
      && item.payload.taskId === taskId && item.payload.finishReason === 'aborted')).toBe(true)
    const before = sent.length
    session.emit({ type: 'text_delta', delta: '关闭后' })
    expect(sent.length).toBe(before)
    await new Promise(resolve => setTimeout(resolve, 0))
  })
})

describe('后台续行轮 · 待送达认领', () => {
  it('pending_claimed：未知消息忽略；插话通知不换轮；排队认领换挂条目 id 并更新写入归属与中止回调', async () => {
    const { session, state } = await retainViaChat('slot-pending')
    const pending = state.pendingMessages
    session.emit({ type: 'turn_start', turn: 1, seq: 1 })
    const firstTaskId = roundId('slot-pending', 1)
    expect(state.activeTaskIds.has(firstTaskId)).toBe(true)

    session.emit({ type: 'pending_claimed', messageId: 'unknown-id', turn: 2 })

    pending.push({ id: 'p-steer', historyKey: 'slot-pending', ownerTaskId: firstTaskId, delivery: 'steer', text: '插话', dshMessageId: 'dsh-steer' })
    session.emit({ type: 'pending_claimed', messageId: 'dsh-steer', turn: 1 })
    expect(sent.some(item => item.channel === C().ipcChannels.AGENT_PENDING_DELIVERED
      && item.payload.pendingId === 'p-steer' && item.payload.asTurn === false)).toBe(true)
    expect(state.activeTaskIds.has(firstTaskId)).toBe(true)
    expect(pending.some(item => item.id === 'p-steer')).toBe(false)

    // 认领条目标识恰与当前轮 taskId 相同：rekey 早退不重复改挂，认领通知仍正常转发
    pending.push({ id: firstTaskId, historyKey: 'slot-pending', ownerTaskId: firstTaskId, delivery: 'queue', text: '同号', dshMessageId: 'dsh-same' })
    session.emit({ type: 'pending_claimed', messageId: 'dsh-same', turn: 2 })
    expect(sent.some(item => item.channel === C().ipcChannels.AGENT_PENDING_DELIVERED
      && item.payload.pendingId === firstTaskId && item.payload.taskId === firstTaskId)).toBe(true)
    expect(state.activeTaskIds.has(firstTaskId)).toBe(true)

    pending.push({ id: 'p-queue', historyKey: 'slot-pending', ownerTaskId: firstTaskId, delivery: 'queue', text: '排队', dshMessageId: 'dsh-queue' })
    session.emit({ type: 'pending_claimed', messageId: 'dsh-queue', turn: 2 })
    expect(sent.some(item => item.channel === C().ipcChannels.AGENT_PENDING_DELIVERED
      && item.payload.pendingId === 'p-queue' && item.payload.asTurn === true && item.payload.taskId === 'p-queue')).toBe(true)
    expect(state.activeTaskIds.has(firstTaskId)).toBe(false)
    expect(state.activeTaskIds.has('p-queue')).toBe(true)
    expect(state.taskHistoryKeys.get('p-queue')).toBe('slot-pending')
    expect(state.writeTaskRefs.get('slot-pending')?.taskId).toBe('p-queue')

    const roundController = state.taskControllers.get('p-queue')!
    const controllerAbort = vi.spyOn(roundController, 'abort')
    const sessionAbort = session.handle.abort as ReturnType<typeof vi.fn>
    state.taskAbortSessions.get('p-queue')!()
    expect(sessionAbort).toHaveBeenCalled()
    expect(controllerAbort).toHaveBeenCalled()

    session.emit({ type: 'text_delta', delta: '续写' })
    session.emit({ type: 'turn_end', turn: 2, reason: 'completed', seq: 4 })
    expect(sent.some(item => item.channel === C().ipcChannels.AGENT_DONE && item.payload.taskId === 'p-queue')).toBe(true)
  })

  it('pending_claimed：轮间认领的排队条目预占下一轮 taskId', async () => {
    const { session, state } = await retainViaChat('slot-pending-turn')
    const pending = state.pendingMessages
    pending.push({ id: 'p-next', historyKey: 'slot-pending-turn', ownerTaskId: '', delivery: 'queue', text: '下一轮', dshMessageId: 'dsh-next' })

    session.emit({ type: 'pending_claimed', messageId: 'dsh-next', turn: 2 })
    expect(sent.some(item => item.channel === C().ipcChannels.AGENT_PENDING_DELIVERED
      && item.payload.pendingId === 'p-next' && item.payload.taskId === 'p-next')).toBe(true)

    session.emit({ type: 'turn_start', turn: 2, seq: 1 })
    expect(state.activeTaskIds.has('p-next')).toBe(true)
    expect(state.writeTaskRefs.get('slot-pending-turn')?.taskId).toBe('p-next')
    session.emit({ type: 'turn_end', turn: 2, reason: 'completed', seq: 2 })
  })
})
