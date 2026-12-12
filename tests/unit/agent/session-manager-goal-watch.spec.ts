/**
 * goal 自动续行轮观察者单测（SessionManager.startGoalRoundWatch / retainGoalSession / stopGoalRoundWatch）。
 *
 * 背景：官方 `dsh-goal-round-driver` 在保留句柄上通过 `agent.followup()` 自己续行，这些轮次
 * 不经过 runChat，默认**既不上屏也不能中止**，写入还会沿用上一个任务的 taskId。
 * 观察者把这些轮次包成可见任务。本文件钉住四条契约：
 *  1. 轮次可见：首个事件即合成 `goal:<键>:<轮>` 任务并转发正文/思考/工具到该 taskId；
 *  2. 归属正确：文件写入记到该轮 taskId，不污染别的任务；
 *  3. 可取消：stop() 撤订阅、把在途轮按 aborted 收口并释放任务位；
 *  4. 不双跑：宿主开新任务前 stop 掉观察者；保留句柄释放前也先 stop。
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
const NOVEL = 'goal-watch-novel'

const mockSdk = vi.hoisted(() => ({
  createDshSession: vi.fn(),
  sessions: [] as unknown[],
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

/** 造一个可被观察的会话句柄：subscribe 收集监听器，测试手动 emit 官方式事件 */
function installSession(): {
  handle: Record<string, unknown>
  emit: (event: { type: string; [key: string]: unknown }) => void
  emitCount: () => number
  disposed: () => number
} {
  const subscribers = new Set<(event: { type: string; [key: string]: unknown }) => void>()
  let disposeCount = 0
  const handle: Record<string, unknown> = {
    subscribe: (cb: (event: { type: string; [key: string]: unknown }) => void) => {
      subscribers.add(cb)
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
    // 权限模式的沙箱轴：建会话/切模式时宿主会写 `sandbox/mode`（官方事件）
    applySandboxMode: vi.fn(() => true),
    currentSandboxMode: vi.fn(() => 'danger-full-access'),
  }
  mockSdk.createDshSession.mockResolvedValue(handle)
  return {
    handle,
    emit: event => { for (const cb of [...subscribers]) cb(event) },
    emitCount: () => subscribers.size,
    disposed: () => disposeCount,
  }
}

/** 取白盒 state 里的任务台账（断言任务位登记与释放）。
 *  与 session-manager-fork.spec 同口径：只为断言私有台账，不对产品导出面加测试钩子。 */
interface WhiteboxState {
  activeTaskIds: Set<string>
  taskControllers: Map<string, AbortController>
  taskHistoryKeys: Map<string, string>
  goalWatches: Map<string, { stop: () => void }>
  retainedSessions: Map<string, unknown>
  writeTaskRefs: Map<string, { taskId: string }>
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

/** 造一份真实会话状态：跑一轮完整对话（runChat 真跑），任务收尾后句柄进入保留面，
 *  观察者自动挂上（与产品链路完全同路）。返回保留句柄与外层 emit 入口。 */
async function retainViaChat(historyKey: string): Promise<{
  session: ReturnType<typeof installSession>
  state: WhiteboxState
}> {
  // 首轮对话：让 runChat 建会话、收尾保留并挂观察者
  const session = installSession()
  const task = await manager.chat(NOVEL, { agentId: C().agents.generalId, text: '先聊一下', sessionId: historyKey })
  await waitForDone((task as { taskId: string }).taskId)
  // 收尾后该句柄进入 retainedSessions —— 观察者此时已挂上
  return { session, state: whitebox(NOVEL) }
}

function goalRoundText(taskId: string): string {
  return sent
    .filter(item => item.channel === C().ipcChannels.AGENT_TEXT_DELTA && item.payload.taskId === taskId)
    .map(item => String(item.payload.delta ?? ''))
    .join('')
}

beforeEach(async () => {
  fakeUserData.path = await mkdtemp(join(tmpdir(), 'inkmind-goalwatch-ud-'))
  root = await mkdtemp(join(tmpdir(), 'inkmind-goalwatch-'))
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
    const { session } = await retainViaChat('sb-1')
    expect(session).toBeDefined()
    // 建会话选项里带 sandboxMode（由权限模式映射而来；取值随落盘的当前模式，
    // 故按映射真源现算，不硬编码某一档）
    const approvalMode = await getApprovalMode()
    const options = mockSdk.createDshSession.mock.calls.at(-1)?.[0] as { sandboxMode?: string }
    expect(options?.sandboxMode).toBe(sandboxModeForApproval(
      approvalMode,
      C().approval.sandboxMode,
      C().dsh.sandbox.defaultMode,
    ))
  })

  it('切模式广播到该小说全部在册会话（活会话 + 保留句柄，去重）', async () => {
    const { session } = await retainViaChat('sb-2')
    const applied = manager.applySandboxModeToNovel(NOVEL, 'read-only')
    // 同一句柄同时存在于 retained 与 live 两张表时只写一次
    expect(applied).toBeGreaterThanOrEqual(1)
    expect(session.handle.applySandboxMode).toHaveBeenCalledWith('read-only')
  })

  it('某会话写入失败只留痕，不影响其余会话与该次广播', async () => {
    const { session } = await retainViaChat('sb-3')
    ;(session.handle.applySandboxMode as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      throw new Error('会话日志已关闭')
    })
    // 抛错不得冒泡（广播是尽力而为的扇出）
    expect(() => manager.applySandboxModeToNovel(NOVEL, 'workspace-write')).not.toThrow()
  })

  it('该小说没有在册会话时返回 0（下次建会话自动生效）', () => {
    expect(manager.applySandboxModeToNovel('不存在的书', 'read-only')).toBe(0)
  })

  it('activeNovelIds 反映当前在册小说（切模式据此扇出）', async () => {
    await retainViaChat('sb-4')
    expect(manager.activeNovelIds()).toContain(NOVEL)
  })

  it('getRetainedSession：无该小说状态时返回 undefined（不抛）', () => {
    expect(manager.getRetainedSession('不存在的书', 'x')).toBeUndefined()
  })
})
describe('goal 续行轮观察者', () => {
  it('首个事件即开轮：正文/思考/工具按合成的 goal 任务 id 转发', async () => {
    const { session, state } = await retainViaChat('slot-1')
    // 官方驱动器开轮的首个事件是 turn_start（观察者据此合成任务）
    session.emit({ type: 'turn_start', turn: 1, seq: 1 })
    session.emit({ type: 'text_delta', delta: '第一段' })
    const taskId = C().paths.goalTaskPrefix + 'slot-1:1'
    expect(goalRoundText(taskId)).toBe('第一段')
    // 任务位已登记（渲染层才认它是「在跑的任务」，中止钮才有效）
    expect(state.activeTaskIds.has(taskId)).toBe(true)
    expect(state.taskControllers.has(taskId)).toBe(true)
    // 文件写入归属改指到本轮：写入的版本元数据与文件变更卡落在续行气泡上，不挂旧任务
    expect(state.writeTaskRefs.get('slot-1')?.taskId).toBe(taskId)

    // 后续思考与工具事件沿用同一 taskId
    session.emit({ type: 'reasoning_delta', delta: '想一下' })
    session.emit({ type: 'tool_start', tool: 'read', callId: 'c1' })
    expect(sent.some(item => item.channel === C().ipcChannels.AGENT_REASONING && item.payload.taskId === taskId)).toBe(true)
    expect(sent.some(item => item.channel === C().ipcChannels.AGENT_TOOL_EVENT && item.payload.taskId === taskId)).toBe(true)
  })

  it('轮次结束投终态帧并释放任务位（不留「生成中」幽灵）', async () => {
    const { session, state } = await retainViaChat('slot-2')

    session.emit({ type: 'turn_start', turn: 1, seq: 1 })
    session.emit({ type: 'text_delta', delta: '产出' })
    session.emit({ type: 'turn_end', turn: 1, reason: 'completed', seq: 3 })
    const taskId = C().paths.goalTaskPrefix + 'slot-2:1'

    const done = sent.find(item => item.channel === C().ipcChannels.AGENT_DONE && item.payload.taskId === taskId)
    expect(done).toBeDefined()
    expect(done!.payload.finishReason).toBe('stop')
    expect(state.activeTaskIds.has(taskId)).toBe(false)
    expect(state.taskControllers.has(taskId)).toBe(false)
  })

  it('空产出轮如实报失败（不冒「已完成」）', async () => {
    const { session } = await retainViaChat('slot-3')

    // 只有开轮事件、没有任何正文/思考就收尾
    session.emit({ type: 'turn_start', turn: 1, seq: 1 })
    session.emit({ type: 'tool_start', tool: 'read', callId: 'c9' })
    session.emit({ type: 'turn_end', turn: 1, reason: 'blocked', seq: 2 })
    const taskId = C().paths.goalTaskPrefix + 'slot-3:1'
    const err = sent.find(item => item.channel === C().ipcChannels.AGENT_ERROR && item.payload.taskId === taskId)
    expect(err).toBeDefined()
    expect(String(err!.payload.error)).toContain('安全策略')
  })

  it('stop() 撤订阅并把在途轮按 aborted 收口（取消语义）', async () => {
    const { session, state } = await retainViaChat('slot-4')

    session.emit({ type: 'turn_start', turn: 1, seq: 1 })
    session.emit({ type: 'text_delta', delta: '半截' })
    const taskId = C().paths.goalTaskPrefix + 'slot-4:1'
    expect(state.goalWatches.has('slot-4')).toBe(true)

    // 取消路径：宿主释放保留句柄（先撤观察者）——在途轮必须按中止收口
    await manager.releaseRetainedSession(NOVEL, 'slot-4')

    const done = sent.find(item => item.channel === C().ipcChannels.AGENT_DONE && item.payload.taskId === taskId)
    expect(done?.payload.finishReason).toBe('aborted')
    expect(state.activeTaskIds.has(taskId)).toBe(false)
    // 订阅已撤销：后续事件不再转发
    const before = goalRoundText(taskId)
    session.emit({ type: 'text_delta', delta: '撤销后' })
    expect(goalRoundText(taskId)).toBe(before)
    expect(state.goalWatches.has('slot-4')).toBe(false)
  })

  it('第二轮使用新的任务 id（同一目标的多轮不挤在一条气泡上）', async () => {
    const { session } = await retainViaChat('slot-5')

    session.emit({ type: 'turn_start', turn: 1, seq: 1 })
    session.emit({ type: 'text_delta', delta: 'A' })
    session.emit({ type: 'turn_end', turn: 1, reason: 'completed', seq: 2 })
    session.emit({ type: 'turn_start', turn: 2, seq: 3 })
    session.emit({ type: 'text_delta', delta: 'B' })
    session.emit({ type: 'turn_end', turn: 2, reason: 'completed', seq: 4 })

    expect(goalRoundText(C().paths.goalTaskPrefix + 'slot-5:1')).toBe('A')
    expect(goalRoundText(C().paths.goalTaskPrefix + 'slot-5:2')).toBe('B')
  })

  it('幂等：同一会话重复挂观察者不产生第二条订阅', async () => {
    const { session } = await retainViaChat('slot-6')
    const first = session.emitCount()
    manager.retainGoalSession(NOVEL, 'slot-6', session.handle as never)
    expect(session.emitCount()).toBe(first)
  })

  it('宿主开新任务前撤观察者：保留句柄释放后订阅已撤，不再转发任何事件', async () => {
    const { session, state } = await retainViaChat('slot-7')
    session.emit({ type: 'turn_start', turn: 1, seq: 1 })
    session.emit({ type: 'text_delta', delta: '在跑' })
    const taskId = C().paths.goalTaskPrefix + 'slot-7:1'
    expect(state.activeTaskIds.has(taskId)).toBe(true)

    // chat() 会在建会话前 stop 观察者，再 disposeRetainedEntry 释放句柄。
    // 这里直接走公开释放入口，验证「先撤观察者」的纪律生效
    await manager.releaseRetainedSession(NOVEL, 'slot-7')
    expect(session.disposed()).toBe(1)
    // 撤观察者时在途轮按中止结算（取消语义，唯一一条终态帧），任务位必须已释放
    const roundFrames = sent.filter(item => String(item.payload.taskId ?? '').startsWith(C().paths.goalTaskPrefix))
    const terminals = roundFrames.filter(item => item.channel === C().ipcChannels.AGENT_DONE || item.channel === C().ipcChannels.AGENT_ERROR)
    expect(terminals).toHaveLength(1)
    expect(terminals[0]!.payload.finishReason).toBe('aborted')
    expect(state.activeTaskIds.has(taskId)).toBe(false)
    expect(state.goalWatches.has('slot-7')).toBe(false)

    // 释放后该会话的订阅已撤销：再发事件不再有任何新帧（无幽灵轮次）
    const before = sent.length
    session.emit({ type: 'text_delta', delta: '释放后' })
    session.emit({ type: 'turn_end', turn: 2, reason: 'completed', seq: 9 })
    expect(sent.length).toBe(before)
  })

  it('命令槽在 goal 轮运行中放行（否则暂停/清除永远被「忙」拒绝）', async () => {
    const { session, state } = await retainViaChat('slot-8')
    session.emit({ type: 'turn_start', turn: 1, seq: 1 })
    session.emit({ type: 'text_delta', delta: '在跑' })
    const roundTaskId = C().paths.goalTaskPrefix + 'slot-8:1'
    expect(state.activeTaskIds.has(roundTaskId)).toBe(true)

    // 默认（compact 等）仍严格互斥
    expect(manager.acquireCommandSlot(NOVEL, 'slot-8', novelDir)).toBeNull()
    // goal 命令豁免自身续行轮：暂停/清除必须能在轮次运行中执行
    const release = manager.acquireCommandSlot(NOVEL, 'slot-8', novelDir, true)
    expect(release).not.toBeNull()
    release!()
  })

  it('轮次被中止：按 aborted 收口（不留「生成中」幽灵，也不冒报失败）', async () => {
    const { session, state } = await retainViaChat('slot-end-abort')
    session.emit({ type: 'turn_start', turn: 1, seq: 1 })
    session.emit({ type: 'text_delta', delta: '半截' })
    session.emit({ type: 'turn_end', turn: 1, reason: 'aborted', seq: 2 })
    const taskId = C().paths.goalTaskPrefix + 'slot-end-abort:1'
    const done = sent.find(item => item.channel === C().ipcChannels.AGENT_DONE && item.payload.taskId === taskId)
    expect(done?.payload.finishReason).toBe('aborted')
    expect(state.activeTaskIds.has(taskId)).toBe(false)
  })

  it('max-tokens 收尾：终态帧带 truncated 标记（篇幅截断不能静默）', async () => {
    const { session } = await retainViaChat('slot-end-trunc')
    session.emit({ type: 'turn_start', turn: 1, seq: 1 })
    session.emit({ type: 'text_delta', delta: '被截断的正文' })
    session.emit({ type: 'turn_end', turn: 1, reason: 'max-tokens', seq: 2 })
    const taskId = C().paths.goalTaskPrefix + 'slot-end-trunc:1'
    const done = sent.find(item => item.channel === C().ipcChannels.AGENT_DONE && item.payload.taskId === taskId)
    expect(done?.payload.truncated).toBe(true)
  })

  it('goal 轮运行中仍有其它在途任务时，goal 命令同样按忙拒绝', async () => {
    const { session, state } = await retainViaChat('slot-9')
    session.emit({ type: 'turn_start', turn: 1, seq: 1 })
    session.emit({ type: 'text_delta', delta: '在跑' })
    // 模拟一条非 goal 的普通对话任务同时在途（同一会话键）
    state.activeTaskIds.add('task-chat-1')
    state.taskHistoryKeys.set('task-chat-1', 'slot-9')

    expect(manager.acquireCommandSlot(NOVEL, 'slot-9', novelDir, true)).toBeNull()
  })

  it('abortGoalRounds 只中止本会话的 goal 轮，不误伤其它任务', async () => {
    const { session, state } = await retainViaChat('slot-10')
    session.emit({ type: 'turn_start', turn: 1, seq: 1 })
    session.emit({ type: 'text_delta', delta: '在跑' })
    const roundTaskId = C().paths.goalTaskPrefix + 'slot-10:1'
    const controller = state.taskControllers.get(roundTaskId)!
    const abortSpy = vi.spyOn(controller, 'abort')

    // 另一个非 goal 任务不该被波及
    state.activeTaskIds.add('task-other')
    state.taskHistoryKeys.set('task-other', 'slot-10')

    expect(manager.abortGoalRounds(NOVEL, 'slot-10')).toBe(true)
    expect(abortSpy).toHaveBeenCalled()
    expect(state.activeTaskIds.has('task-other')).toBe(true)
    // 无在途 goal 轮时返回 false（幂等）
    expect(manager.abortGoalRounds(NOVEL, 'slot-10')).toBe(false)
  })
})
