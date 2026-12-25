/**
 * 集成测试：代理引擎 IPC 全链路（registerAgentIpc + SessionManager + 真实工作空间配置）
 * 真实：fs 配置（models/bindings/auth/agent-presets/工具绑定/映射）、直写落盘车道、持久化版本、上下文收集。
 * Mock：dsh-runtime 会话事件序列、workspace 根。
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mockSdk = vi.hoisted(() => ({
  createDshSession: vi.fn(),
}))

// vi.hoisted：vi.mock 工厂被提升到文件顶部，handlers 必须提前声明（项目约定，消除对求值顺序的隐式依赖）
const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())

vi.mock('../../src/main/agent/dsh-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/dsh-runtime')>()
  return { ...actual, createDshSession: mockSdk.createDshSession }
})

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn)) },
  app: { getPath: vi.fn(() => 'C:/inkmind-fake-userdata') },
  safeStorage: { isEncryptionAvailable: vi.fn(() => false) },
}))

const mockRoot = vi.hoisted(() => ({ current: '' }))
vi.mock('../../src/main/fs/workspace-init', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/fs/workspace-init')>()
  return { ...actual, getWorkspaceRoot: vi.fn(async () => mockRoot.current) }
})

// 预热 dsh-runtime 模块图（真实模块冷加载在满 worker 并发下可达十余秒）：放进 hook 计时，
// 避免首个用例的首轮 waitUntil 15 秒预算被模块求值耗尽误判。
beforeAll(async () => {
  await import('../../src/main/agent/dsh-runtime')
}, 120_000)

import { registerAgentIpc } from '../../src/main/ipc/agent.js'
import { VersionRepository } from '../../src/main/agent/version-repository.js'
import { C } from '../../src/shared/app-config.js'
import type { DshSessionEvent } from '../../src/main/agent/dsh-stream.js'
import type { AgentFileCommit } from '../../src/main/agent/dsh-tools.js'
import { rmWithRetry } from '../helpers/cleanup'
// 出厂工具绑定真源（仓库 defaults/，集成测试允许直读）：全量文件夹具以其为基底覆盖被测条目
import { readBundledToolBindings } from '../../src/main/fs/builtin-defaults.js'

// IPC 通道名（与被测主进程同源 defaults/constants.json ipcChannels 段）
const IPC_CHANNELS = C().ipcChannels

let root: string
let novelDir: string

// 顶层 await 读取出厂基线（vitest ESM）：任何夹具写入前完成，避免每用例重复读盘
const factoryBindings = await readBundledToolBindings()

/** IPC 推送载荷最小形状：仅声明本文件断言消费的字段（各通道载荷结构不同，索引签名放宽其余字段） */
interface SentPayload {
  delta?: string
  tool?: string
  phase?: string
  callId?: string
  filePath?: string
  contradictions?: unknown[]
  diff?: { targetPath?: string; newContent?: string; originalContent?: string }
  sourcePath?: string
  finalContent?: string
  [key: string]: unknown
}
const sent: Array<{ channel: string; payload: SentPayload }> = []

/** mock WindowManager：方法名与返回形态对齐真实实现（getNovelCwd → string|null 等），整体以 as 强转满足类型 */
const mockWindowManager = {
  getNovelIdByWebContents: vi.fn(() => '小说A'),
  getNovelCwdByEvent: vi.fn(() => novelDir),
  getNovelCwd: vi.fn(() => novelDir),
  getWebContents: vi.fn(() => ({ send: (channel: string, payload: unknown) => sent.push({ channel, payload: payload as SentPayload }) })),
  onNovelWindowClosed: vi.fn(),
} as unknown as import('../../src/main/window-manager.js').WindowManager

const sender = { sender: {} }

/** mock 会话消费的最小选项形状：脚本使用 scope.taskId、onWrite 直写回调与 persona 身份段
 *  （其余装配参数与本测试无关）；persona 即官方 dsh-persona 行配置，宿主在会话装配期下发 */
interface MockSessionOptions {
  scope: { taskId: string }
  persona?: { prefix?: string; suffix?: string }
  onWrite?: (params: { relPath: string; content: string; agentId: string; taskId: string }) => Promise<void>
  /** 读取观察回报（官方 fs 读方法读成功后回报「模型读到了什么」） */
  onRead?: (params: { relPath: string; content: string }) => void
  /** 章节事务写入基线（观察台账） */
  getWriteBaseline?: (relPath: string) => Promise<string | null | undefined>
  /** 章节事务落盘后的文件变更记账 */
  onFileCommitted?: (params: AgentFileCommit) => void
}

/** 组装 dsh 会话 mock 的样板六件套（subscribe/prompt/abort/dispose/lastRunError/lastTurnEndReason），用例只提供差异部分 */
function makeSessionMock(script: {
  subscribe?: (cb: (event: DshSessionEvent) => void) => () => void
  prompt: (text: string) => Promise<{ text: string; interrupted: boolean }>
}) {
  return {
    subscribe: script.subscribe ?? ((): (() => void) => () => {}),
    prompt: script.prompt,
    abort: vi.fn(),
    // 待送达投递面（会话门面契约）：本套件不消费投递，仅保证 runChat 建会话后的对账不中断
    steer: vi.fn((text: string) => `dsh-steer-${text}`),
    followup: vi.fn((text: string) => `dsh-followup-${text}`),
    removePending: vi.fn(() => true),
    pending: vi.fn(() => ({ nextStep: [], nextTurn: [] })),
    dispose: vi.fn(async () => {}),
    // session-manager 在 dispose 前读取 lastRunError：mock 必须提供该方法（源码修复后契约）
    lastRunError: vi.fn(() => undefined),
    lastTurnEndReason: vi.fn(() => 'completed'),
    // fork 回退面（会话门面契约）：runChat 建会话后取一次日志长度记任务锚点；0 = 空会话无锚点
    sessionSeq: vi.fn(() => 0),
    forkSeedThrough: vi.fn(() => []),
    anchorSeqOfUserMessage: vi.fn(() => undefined),
  }
}

/** 组装 dsh 会话 mock：可编排 runChat 订阅到的事件序列与 prompt 返回文本 */
function scriptEvents(sequence: Array<(emit: (e: DshSessionEvent) => void) => void>, finalText = '') {
  let runSubscriber: ((event: DshSessionEvent) => void) | null = null
  mockSdk.createDshSession.mockImplementation(async () => makeSessionMock({
    subscribe: (cb) => { runSubscriber = cb; return () => {} },
    prompt: async () => {
      for (const step of sequence) step((e: DshSessionEvent) => runSubscriber?.(e))
      return { text: finalText, interrupted: false }
    },
  }))
}

const emitText = (delta: string) => (emit: (e: DshSessionEvent) => void) =>
  emit({ type: 'text_delta', delta })

beforeEach(async () => {
  handlers.clear()
  sent.length = 0
  mockSdk.createDshSession.mockReset()
  root = await mkdtemp(join(tmpdir(), 'inkmind-int-agent-'))
  mockRoot.current = root
  novelDir = join(root, '小说A')
  await mkdir(join(novelDir, '正文'), { recursive: true })
  await mkdir(join(root, '.inkmind', 'agents'), { recursive: true })
  await mkdir(join(root, '.inkmind', 'skills'), { recursive: true })
  // 凭据文件位于 .inkmind/local/（local-credentials.ts getAuthPath 新契约，无旧路径回退）
  await mkdir(join(root, '.inkmind', 'local'), { recursive: true })
  // 相互独立的种子配置写入统一并行（g3 异步规则，real-model.spec.ts 同模式）
  await Promise.all([
    writeFile(join(root, '.inkmind', 'model-bindings.json'), JSON.stringify({ defaultModelId: 'mock:test', bindings: [] }), 'utf-8'),
    writeFile(join(root, '.inkmind', 'models.json'), JSON.stringify({ providers: [{ id: 'mock', name: 'Mock', baseUrl: 'https://mock.local', api: 'openai-completions', models: [{ id: 'test' }] }] }), 'utf-8'),
    writeFile(join(root, '.inkmind', 'local', 'auth.json'), JSON.stringify({ mock: 'plain:key' }), 'utf-8'),
    // 工作空间真源（新契约）：工具绑定表 = 出厂基线覆盖被测条目后整体写入 tool-bindings.json；
    // 未写入的文件（skill-bindings.json、directory-mapping.json）缺失回退出厂捆绑。
    // 通用代理不出厂（走注册表全集豁免），故此处只落具体领域代理的绑定
    writeFile(join(root, '.inkmind', 'agents', 'tool-bindings.json'), JSON.stringify({
      bindings: {
        ...factoryBindings,
        'novel-writer': ['read', 'write', 'get_selection', 'chapter_begin', 'chapter_append', 'chapter_commit', 'chapter_abort'],
        'novel-worldview': ['read', 'write'],
      },
    }), 'utf-8'),
  ])
  registerAgentIpc(mockWindowManager)
})

afterEach(async () => {
  // 版本历史随临时工作区隔离（每用例新建 root），无需跨用例清理
  // Windows: 文件句柄可能未释放，统一走 rmWithRetry 处理 EBUSY/ENOTEMPTY
  await rmWithRetry(root)
})

/** 事件等待窗口：文件系统 + isomorphic-git 在满 worker 并行（本仓集成层 39 文件同时起 worker）下
 *  偶发秒级抖动——4s 会让「慢」误判成「悬挂」并随机红掉不同用例（同一用例单跑必过）。
 *  取 15s：仍远小于 vitest.integration.config.ts 的 testTimeout: 30_000，真悬挂时本诊断分支
 *  先于 vitest 超时触发并给出已收到通道列表。 */
const EVENT_WAIT_MS = 15_000

/** 等待目标通道到达（默认 DONE/ERROR 终态）；截止后拒绝并附已收到通道列表（链路悬挂时可定位，而非耗尽用例超时后不可诊断）。 */
function waitDone(channels: string[] = [IPC_CHANNELS.AGENT_DONE, IPC_CHANNELS.AGENT_ERROR], timeoutMs = EVENT_WAIT_MS): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  const deadline = Date.now() + timeoutMs
  const check = () => {
    if (sent.some(s => channels.includes(s.channel))) resolve()
    else if (Date.now() > deadline) reject(new Error(`等待通道 ${channels.join('/')} 超时；已收到通道: ${sent.map(s => s.channel).join(', ') || '（无）'}`))
    else setTimeout(check, 10)
  }
  check()
  return promise
}

describe('待送达消息全链路（插话/排队双通道与管理面）', () => {
  /** 轮询等待条件成立（脚本同步驱动，健康链路毫秒级；超时给出可诊断错误） */
  async function waitUntil(cond: () => boolean, timeoutMs = EVENT_WAIT_MS): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!cond()) {
      if (Date.now() > deadline) throw new Error(`等待条件超时；已收到通道: ${sent.map(s => s.channel).join(', ') || '（无）'}`)
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }

  /** 会话 mock 台架：首轮 prompt 受闸门占住（复刻「运行中」窗口），abort 提前放行并回报 interrupted；
   *  第二条起的 prompt 立即返回（复刻后继任务/新轮），逐次记录输入供断言 */
  function mountGatedSessions() {
    const gate = Promise.withResolvers<void>()
    const aborted = { hit: false }
    const prompts: string[] = []
    let session: ReturnType<typeof makeSessionMock> | undefined
    let subscriber: ((event: DshSessionEvent) => void) | undefined
    mockSdk.createDshSession.mockImplementation(async () => {
      session = makeSessionMock({
        subscribe: cb => { subscriber = cb; return () => { subscriber = undefined } },
        prompt: async (text: string) => {
          prompts.push(text)
          if (prompts.length > 1) return { text: `后继回复:${text}`, interrupted: false }
          await Promise.race([gate.promise, waitAbort(aborted)])
          return { text: '第一轮回复', interrupted: aborted.hit }
        },
      })
      session.abort.mockImplementation(() => { aborted.hit = true })
      return session
    })
    return {
      prompts,
      /** 最近一次建立的会话（等待会话出现后调用） */
      current: (): ReturnType<typeof makeSessionMock> => {
        if (!session) throw new Error('dsh 会话尚未建立')
        return session
      },
      emit: (event: DshSessionEvent): void => {
        if (!subscriber) throw new Error('会话订阅尚未建立')
        subscriber(event)
      },
      openGate: () => gate.resolve(),
    }
  }

  /** 中止信号出口：session.abort 命中即解除首轮 prompt 的等待（复刻驱动器被 cancel 后收口） */
  function waitAbort(aborted: { hit: boolean }): Promise<void> {
    return new Promise<void>(resolve => {
      const timer = setInterval(() => { if (aborted.hit) { clearInterval(timer); resolve() } }, 5)
    })
  }

  const pushOf = (channel: string) => sent.filter(item => item.channel === channel)
  const chat = (data: Record<string, unknown>) => handlers.get(IPC_CHANNELS.AGENT_CHAT)!(sender, { agentId: 'novel-writer', sessionId: 's1', ...data }) as Promise<{ taskId: string; pending?: string }>
  const pendingUpdate = (pendingId: string, action: string) => handlers.get(IPC_CHANNELS.AGENT_PENDING_UPDATE)!(sender, { pendingId, action })

  it('运行中默认插话：回执标投递方式、投 next-step，认领后只清徽标不新起气泡', async () => {
    const harness = mountGatedSessions()
    await chat({ text: '第一轮' })
    await waitUntil(() => harness.prompts.length === 1)
    const session = harness.current()

    // 运行中不带 delivery 再发：默认插话（next-step），回执带投递方式供渲染层挂「待插入」徽标
    const steer = await chat({ text: '插话纠偏' })
    expect(steer.pending).toBe('steer')
    await waitUntil(() => session.steer.mock.calls.length === 1)
    expect(session.steer).toHaveBeenCalledWith('插话纠偏')
    // 未认领前不得物化气泡：排队区与消息流都还不该有这条
    expect(pushOf(IPC_CHANNELS.AGENT_PENDING_DELIVERED)).toHaveLength(0)

    // 驱动在下一步边界认领：并入当前轮 → 只清徽标（asTurn 缺省），轮次归属仍是宿主任务
    harness.emit({ type: 'pending_claimed', messageId: 'dsh-steer-插话纠偏', turn: 1 })
    const delivered = pushOf(IPC_CHANNELS.AGENT_PENDING_DELIVERED)
    expect(delivered).toHaveLength(1)
    expect(delivered[0].payload).toMatchObject({ pendingId: steer.taskId, asTurn: false, text: '插话纠偏' })
    expect(delivered[0].payload.taskId).toBeUndefined()

    harness.openGate()
    await waitDone()
    expect(pushOf(IPC_CHANNELS.AGENT_DONE)).toHaveLength(1)
    // 认领后无残留条目：收尾不再自动续跑
    expect(mockSdk.createDshSession).toHaveBeenCalledTimes(1)
  })

  it('运行中显式排队：投 next-turn，第二轮被认领即独立成轮（asTurn + 条目任务 id）', async () => {
    const harness = mountGatedSessions()
    await chat({ text: '第一轮' })
    await waitUntil(() => harness.prompts.length === 1)
    const session = harness.current()

    const queued = await chat({ text: '排队追问', delivery: 'queue' })
    expect(queued.pending).toBe('queue')
    await waitUntil(() => session.followup.mock.calls.length === 1)
    expect(session.followup).toHaveBeenCalledWith('排队追问')

    // 新轮开启（先回落宿主任务）→ 驱动按 next-turn 认领该条目 → 本轮宿主切到条目 id
    harness.emit({ type: 'turn_start', turn: 2, seq: 0 })
    harness.emit({ type: 'pending_claimed', messageId: 'dsh-followup-排队追问', turn: 2 })
    const delivered = pushOf(IPC_CHANNELS.AGENT_PENDING_DELIVERED)
    expect(delivered).toHaveLength(1)
    expect(delivered[0].payload).toMatchObject({ pendingId: queued.taskId, asTurn: true, taskId: queued.taskId, text: '排队追问' })

    // 本轮流式输出归排队条目气泡（与宿主气泡并列），宿主任务 id 不出现在后续增量里
    harness.emit({ type: 'text_delta', delta: '排队轮正文' })
    expect(sent.filter(item => item.channel === IPC_CHANNELS.AGENT_TEXT_DELTA).at(-1)?.payload.taskId).toBe(queued.taskId)

    harness.openGate()
    await waitDone()
    expect(mockSdk.createDshSession).toHaveBeenCalledTimes(1)
  })

  it('排队 → 提升为插话：移除 next-turn 副本并改投 next-step（运行中不新起任务）', async () => {
    const harness = mountGatedSessions()
    await chat({ text: '第一轮' })
    await waitUntil(() => harness.prompts.length === 1)
    const session = harness.current()

    const queued = await chat({ text: '第二条', delivery: 'queue' })
    expect(queued.pending).toBe('queue')
    await waitUntil(() => session.followup.mock.calls.length === 1)

    expect(await pendingUpdate(queued.taskId, 'promote')).toEqual({ ok: true })
    expect(session.removePending).toHaveBeenCalledWith('dsh-followup-第二条')
    expect(session.steer).toHaveBeenCalledWith('第二条')

    harness.emit({ type: 'pending_claimed', messageId: 'dsh-steer-第二条', turn: 1 })
    harness.openGate()
    await waitDone()
    expect(pushOf(IPC_CHANNELS.AGENT_PENDING_DELIVERED)[0].payload).toMatchObject({ asTurn: false, pendingId: queued.taskId })
    expect(mockSdk.createDshSession).toHaveBeenCalledTimes(1)
  })

  it('插话 → 改为排队：移除 next-step 副本改投 next-turn；撤回后推送取消且台账清空', async () => {
    const harness = mountGatedSessions()
    await chat({ text: '第一轮' })
    await waitUntil(() => harness.prompts.length === 1)
    const session = harness.current()

    const steer = await chat({ text: '插话转排队' })
    expect(steer.pending).toBe('steer')
    await waitUntil(() => session.steer.mock.calls.length === 1)

    expect(await pendingUpdate(steer.taskId, 'demote')).toEqual({ ok: true })
    expect(session.removePending).toHaveBeenCalledWith('dsh-steer-插话转排队')
    expect(session.followup).toHaveBeenCalledWith('插话转排队')

    expect(await pendingUpdate(steer.taskId, 'cancel')).toEqual({ ok: true })
    expect(session.removePending).toHaveBeenCalledWith('dsh-followup-插话转排队')
    const cancelled = pushOf(IPC_CHANNELS.AGENT_PENDING_CANCELLED)
    expect(cancelled).toHaveLength(1)
    expect(cancelled[0].payload).toMatchObject({ pendingId: steer.taskId, cause: 'user', reason: C().uiMessages.pendingCancelled })

    harness.openGate()
    await waitDone()
    // 已撤回的条目不得再出现在收尾续跑里
    expect(mockSdk.createDshSession).toHaveBeenCalledTimes(1)
  })

  it('已送达的标识：管理面按「无法再调整」回绝（不误改台账）', async () => {
    const harness = mountGatedSessions()
    await chat({ text: '第一轮' })
    await waitUntil(() => harness.prompts.length === 1)

    const unknown = await pendingUpdate('不存在的待送达标识', 'promote')
    expect(unknown).toEqual({ ok: false, reason: C().uiMessages.pendingAlreadyDelivered })
    harness.openGate()
    await waitDone()
    expect(pushOf(IPC_CHANNELS.AGENT_PENDING_DELIVERED)).toHaveLength(0)
  })

  it('中止后插话自动续跑：以最早一条为输入启动后继任务并物化气泡', async () => {
    const harness = mountGatedSessions()
    const first = await chat({ text: '第一轮' })
    await waitUntil(() => harness.prompts.length === 1)
    const steer = await chat({ text: '停止后续跑' })
    expect(steer.pending).toBe('steer')

    await handlers.get(IPC_CHANNELS.AGENT_ABORT)!(sender, { taskId: first.taskId })
    // 后继任务即时建立：输入即那条插话文本，界面经 asTurn 物化正式轮
    await waitUntil(() => harness.prompts.length === 2)
    expect(harness.prompts[1]).toBe('停止后续跑')
    const resumed = pushOf(IPC_CHANNELS.AGENT_PENDING_DELIVERED)
    expect(resumed).toHaveLength(1)
    expect(resumed[0].payload).toMatchObject({ pendingId: steer.taskId, asTurn: true, text: '停止后续跑' })
    await waitUntil(() => pushOf(IPC_CHANNELS.AGENT_DONE).length >= 2)
    // 后继轮的流式输出归后继任务气泡
    expect(sent.filter(item => item.channel === IPC_CHANNELS.AGENT_TEXT_DELTA).at(-1)?.payload.taskId).toBe(resumed[0].payload.taskId)
  })

  it('中止后排队停放：不自动续跑，下一轮任务建会话时按台账补投', async () => {
    const harness = mountGatedSessions()
    const first = await chat({ text: '第一轮' })
    await waitUntil(() => harness.prompts.length === 1)
    const queued = await chat({ text: '排到下一轮', delivery: 'queue' })
    expect(queued.pending).toBe('queue')

    await handlers.get(IPC_CHANNELS.AGENT_ABORT)!(sender, { taskId: first.taskId })
    await waitDone()
    // 只有插话才自动续跑：排队条目停放待命，不被中止静默吞掉，也不凭空开任务
    expect(harness.prompts).toHaveLength(1)
    expect(pushOf(IPC_CHANNELS.AGENT_PENDING_DELIVERED)).toHaveLength(0)

    // 用户再发一轮 → 新会话建好后按台账把停放条目补投 next-turn
    await chat({ text: '新一轮' })
    await waitUntil(() => harness.prompts.length === 2)
    await waitUntil(() => harness.current().followup.mock.calls.length >= 1)
    expect(harness.current().followup).toHaveBeenCalledWith('排到下一轮')
    expect(mockSdk.createDshSession).toHaveBeenCalledTimes(2)
    await waitUntil(() => pushOf(IPC_CHANNELS.AGENT_DONE).length >= 2)
  })

  it('建会话窗口内入账的排队消息：补投后在首轮被认领，并入首轮输入不另起气泡', async () => {
    // 会话仍在建立时入账 → 条目无处投递先停放；建好后按台账补投 next-turn。
    // 认领轮次决定界面形态：turn>1 才独立成轮，turn=1 并入首轮输入（渲染层只清排队条目）
    const prompts: string[] = []
    const subscribers: Array<(event: DshSessionEvent) => void> = []
    const gate = Promise.withResolvers<void>()
    const buildGate = Promise.withResolvers<void>()
    mockSdk.createDshSession.mockImplementation(async () => {
      await buildGate.promise
      return makeSessionMock({
        subscribe: cb => { subscribers.push(cb); return () => {} },
        prompt: async (text: string) => {
          prompts.push(text)
          await gate.promise
          return { text: '首轮回复', interrupted: false }
        },
      })
    })

    const first = await chat({ text: '第一轮' })
    // 会话未就绪：排队条目入台账但此刻无处投递
    const queued = await chat({ text: '窗口内排队', delivery: 'queue' })
    expect(queued.pending).toBe('queue')
    buildGate.resolve()
    await waitUntil(() => subscribers.length === 1 && prompts.length === 1)

    // 补投后由驱动在首轮认领：并入首轮输入 → 渲染层只清排队条目，不新起气泡
    subscribers[0]({ type: 'pending_claimed', messageId: 'dsh-followup-窗口内排队', turn: 1 })
    const delivered = pushOf(IPC_CHANNELS.AGENT_PENDING_DELIVERED)
    expect(delivered).toHaveLength(1)
    expect(delivered[0].payload).toMatchObject({ pendingId: queued.taskId, asTurn: false, text: '窗口内排队' })

    gate.resolve()
    await waitDone()
    expect(mockSdk.createDshSession).toHaveBeenCalledTimes(1)
    expect(first.taskId).toBeTruthy()
  })
})

describe('agent:chat 全链路', () => {
  it('标准流式事件：delta/reasoning/tool → DONE', async () => {
    scriptEvents([
      emit => emit({ type: 'reasoning_delta', delta: '思考中' }),
      emitText('第一段'),
      emit => emit({ type: 'tool_start', tool: 'read', callId: 'call-1' }),
      emit => emit({ type: 'tool_end', tool: 'read', callId: 'call-1', success: true }),
    ])
    const { taskId } = await handlers.get(IPC_CHANNELS.AGENT_CHAT)!(sender, { agentId: 'novel-writer', text: '你好', sessionId: 's1' }) as { taskId: string }
    await waitDone()
    const done = sent.find(s => s.channel === IPC_CHANNELS.AGENT_DONE)
    expect(done).toBeTruthy()
    const reasoning = sent.find(s => s.channel === IPC_CHANNELS.AGENT_REASONING)
    expect(reasoning?.payload.delta).toBe('思考中')
    const toolStart = sent.find(s => s.channel === IPC_CHANNELS.AGENT_TOOL_EVENT && s.payload.tool === 'read' && s.payload.phase === 'start')
    expect(toolStart?.payload.callId).toBe('call-1')
    expect(taskId).toBeTruthy()
  })

  it('右侧普通生成请求允许直接写入（新建文件车道）', async () => {
    // 直写车道前置 CAS 契约：任务开始基线未覆盖的目标只允许创建「仍不存在」的文件，
    // 普通生成请求（未声明 sourcePath）直写新文件走这条车道
    let promptText = ''
    let personaText = ''
    mockSdk.createDshSession.mockImplementationOnce(async (options: MockSessionOptions) => {
      personaText = [options.persona?.prefix, options.persona?.suffix].filter(Boolean).join('\n\n')
      return makeSessionMock({
        prompt: async (text) => {
          promptText = text
          await options.onWrite?.({ relPath: '伏笔/新章.md', content: '右侧对话生成的正文', agentId: 'novel-writer', taskId: options.scope.taskId })
          return { text: '', interrupted: false }
        },
      })
    })

    await handlers.get(IPC_CHANNELS.AGENT_CHAT)!(sender, {
      agentId: 'novel-writer',
      text: '请生成第一章并写入 伏笔/新章.md',
      sessionId: 'right-chat-write',
    })
    await waitDone()

    expect(promptText).toContain('请生成第一章并写入 伏笔/新章.md')
    // 文件产出规则不再由会话层拼装：dsh-runtime 按会话实际工具面生成并注入（write 未授权时不注入）。
    // 本层只保证不双写；正路径断言在 file-output-instruction.spec 与 dsh-runtime-extra.spec。
    expect(personaText).not.toContain('【右侧对话文件产出规则】')
    expect(await readFile(join(novelDir, '伏笔', '新章.md'), 'utf-8')).toBe('右侧对话生成的正文')
    // 直写车道同步提交 ai 版本节点：产出可经版本历史回滚
    const versions = await new VersionRepository(novelDir, '小说A').listVersions()
    expect(versions.items.some(item => item.filePath === '伏笔/新章.md' && item.source === 'ai')).toBe(true)
    // 直写成功即推文件变更事件（渲染层文件树据此刷新）
    expect(sent.some(event => event.channel === IPC_CHANNELS.AGENT_FILE_CHANGE && event.payload.filePath === '伏笔/新章.md')).toBe(true)
  })

  it('章节事务落盘记账：onFileCommitted 计入文件变更并满足无正文收口', async () => {
    let observedBaseline: string | null | undefined
    mockSdk.createDshSession.mockImplementationOnce(async (options: MockSessionOptions) => makeSessionMock({
      prompt: async () => {
        observedBaseline = await options.getWriteBaseline?.('正文/第1章.txt')
        const fileChange = {
          versionId: 'version-1',
          filePath: '正文/第1章.txt',
          lineChanges: 1,
          operation: 'replace' as const,
          addedLines: 1,
          removedLines: 0,
          taskId: 'subagent-child-task',
        }
        options.onFileCommitted?.({
          relPath: '正文/第1章.txt',
          filePath: '正文/第1章.txt',
          cwd: novelDir,
          content: '第1章 起风\n\n　　第一段。\n',
          operation: 'create',
          fileChange,
        })
        return { text: '', interrupted: false }
      },
    }))

    const { taskId } = await handlers.get(IPC_CHANNELS.AGENT_CHAT)!(sender, {
      agentId: 'novel-writer',
      text: '写第一章',
      sessionId: 'chapter-account',
    }) as { taskId: string }
    await waitDone()

    expect(observedBaseline).toBeNull()
    // 章节事务自有写入也必须有文件变更卡，且归属到宿主对话任务（子代理键会被覆盖）
    const change = sent.find(event => event.channel === IPC_CHANNELS.AGENT_FILE_CHANGE)
    expect(change?.payload).toMatchObject({ filePath: '正文/第1章.txt', taskId })
    expect(sent.some(event => event.channel === IPC_CHANNELS.AGENT_ERROR)).toBe(false)
  })

  // 直写车道前置 CAS：任务开始未登记的目标按「本轮未观察到」裁决（baseline 缺项归一为 null），
  // 模型自造路径撞上磁盘上已存在的文件即判「未读到过」，绝不静默覆写用户内容
  it('直写车道前置 CAS：未声明目标覆写既有文件必须被拒', async () => {
    let writeError: unknown = null
    mockSdk.createDshSession.mockImplementationOnce(async (options: MockSessionOptions) => makeSessionMock({
      prompt: async () => {
        try {
          await options.onWrite?.({ relPath: '伏笔/已存在章.md', content: 'AI 覆写内容', agentId: 'novel-writer', taskId: options.scope.taskId })
        } catch (error) {
          writeError = error
        }
        return { text: '', interrupted: false }
      },
    }))
    await mkdir(join(novelDir, '伏笔'), { recursive: true })
    await writeFile(join(novelDir, '伏笔', '已存在章.md'), '原始正文', 'utf-8')
    await handlers.get(IPC_CHANNELS.AGENT_CHAT)!(sender, {
      agentId: 'novel-writer', text: '把已存在章覆写为 AI 内容', sessionId: 'cas-undeclared',
    })
    await waitDone()
    expect((writeError as Error | null)?.message).toBe(C().uiMessages.writeTargetNotObserved)
    expect(await readFile(join(novelDir, '伏笔', '已存在章.md'), 'utf-8')).toBe('原始正文')
    expect(sent.some(event => event.channel === IPC_CHANNELS.AGENT_FILE_CHANGE && event.payload.filePath === '伏笔/已存在章.md')).toBe(false)
  })

  it('直写车道前置 CAS：声明 sourcePath 后按任务开始基线放行覆写', async () => {
    // 覆写既有文件必须声明 sourcePath：任务开始捕获基线，快照一致才放行（漂移文案取 uiMessages 真源）
    await mkdir(join(novelDir, '伏笔'), { recursive: true })
    await writeFile(join(novelDir, '伏笔', '已存在章.md'), '原始正文', 'utf-8')
    mockSdk.createDshSession.mockImplementationOnce(async (options: MockSessionOptions) => makeSessionMock({
      prompt: async () => {
        await options.onWrite?.({ relPath: '伏笔/已存在章.md', content: 'AI 改写内容', agentId: 'novel-writer', taskId: options.scope.taskId })
        return { text: '', interrupted: false }
      },
    }))
    await handlers.get(IPC_CHANNELS.AGENT_CHAT)!(sender, {
      agentId: 'novel-writer', text: '改写已存在章', sessionId: 'cas-declared', sourcePath: '伏笔/已存在章.md',
    })
    await waitDone()
    expect(await readFile(join(novelDir, '伏笔', '已存在章.md'), 'utf-8')).toBe('AI 改写内容')
    expect(sent.some(event => event.channel === IPC_CHANNELS.AGENT_FILE_CHANGE && event.payload.filePath === '伏笔/已存在章.md')).toBe(true)
  })

  // 观察台账：模型读过既有文件后即可覆写（该文件既非编辑器打开的文件，也不在批量目标里）
  it('直写车道观察台账：读过的既有文件可覆写落盘并留 ai 版本节点', async () => {
    const target = '资料库/参考资料/题材.md'
    await mkdir(join(novelDir, '资料库', '参考资料'), { recursive: true })
    await writeFile(join(novelDir, '资料库', '参考资料', '题材.md'), '原始正文', 'utf-8')
    mockSdk.createDshSession.mockImplementationOnce(async (options: MockSessionOptions) => makeSessionMock({
      prompt: async () => {
        options.onRead?.({ relPath: target, content: '原始正文' })
        await options.onWrite?.({ relPath: target, content: 'AI 改写内容', agentId: 'novel-writer', taskId: options.scope.taskId })
        return { text: '', interrupted: false }
      },
    }))
    await handlers.get(IPC_CHANNELS.AGENT_CHAT)!(sender, {
      agentId: 'novel-writer', text: '改写题材档', sessionId: 'cas-observed',
    })
    await waitDone()
    expect(await readFile(join(novelDir, '资料库', '参考资料', '题材.md'), 'utf-8')).toBe('AI 改写内容')
    expect(sent.some(event => event.channel === IPC_CHANNELS.AGENT_FILE_CHANGE && event.payload.filePath === target)).toBe(true)
  })

  // 观察之后磁盘被外部改动：写入被拒（真并发保护），重新观察后恢复
  it('直写车道观察台账：观察后被外部改动的文件拒绝覆写，重读后恢复可写', async () => {
    const target = '资料库/参考资料/题材.md'
    await mkdir(join(novelDir, '资料库', '参考资料'), { recursive: true })
    await writeFile(join(novelDir, '资料库', '参考资料', '题材.md'), '原始正文', 'utf-8')
    let writeError: unknown = null
    mockSdk.createDshSession.mockImplementationOnce(async (options: MockSessionOptions) => makeSessionMock({
      prompt: async () => {
        options.onRead?.({ relPath: target, content: '原始正文' })
        // 用户在本轮任务期间改了同一文件
        await writeFile(join(novelDir, '资料库', '参考资料', '题材.md'), '用户改过的正文', 'utf-8')
        try {
          await options.onWrite?.({ relPath: target, content: 'AI 改写内容', agentId: 'novel-writer', taskId: options.scope.taskId })
        } catch (error) {
          writeError = error
        }
        // 模型按错误文案的指引重新读取：观察刷新为最新内容，写入恢复放行
        options.onRead?.({ relPath: target, content: '用户改过的正文' })
        await options.onWrite?.({ relPath: target, content: 'AI 改写内容', agentId: 'novel-writer', taskId: options.scope.taskId })
        return { text: '', interrupted: false }
      },
    }))
    await handlers.get(IPC_CHANNELS.AGENT_CHAT)!(sender, {
      agentId: 'novel-writer', text: '改写题材档', sessionId: 'cas-observed-drift',
    })
    await waitDone()
    expect((writeError as Error | null)?.message).toBe(C().uiMessages.writeConflictDetected)
    expect(await readFile(join(novelDir, '资料库', '参考资料', '题材.md'), 'utf-8')).toBe('AI 改写内容')
  })

  it('空 delta 流时 prompt 返回文本兜底提取', async () => {
    scriptEvents([], '兜底文本')
    await handlers.get(IPC_CHANNELS.AGENT_CHAT)!(sender, { agentId: 'novel-writer', text: '问', sessionId: 's2' })
    await waitDone()
    const done = sent.find(s => s.channel === IPC_CHANNELS.AGENT_DONE)
    expect(done).toBeTruthy()
    const delta = sent.find(s => s.channel === IPC_CHANNELS.AGENT_TEXT_DELTA)
    expect(delta?.payload.delta).toBe('兜底文本')
  })

  it('无任何文本 → AGENT_ERROR', async () => {
    scriptEvents([])
    await handlers.get(IPC_CHANNELS.AGENT_CHAT)!(sender, { agentId: 'novel-writer', text: '问', sessionId: 's3' })
    await waitDone()
    expect(sent.some(s => s.channel === IPC_CHANNELS.AGENT_ERROR)).toBe(true)
  })
  it('右侧对话内容改写走 write 单车道：模型调 write 即落盘并留 ai 版本节点', async () => {
    // 改写与普通写入同车道（写入一律直写）：目标取 伏笔/ 下的非正文文件，
    // 正文（正文/ 下的 .txt）由章节事务独占（本章断言语义是改写链路，不是正文装配）
    const target = '伏笔/第一章.md'
    let sessionOptions: unknown = null
    mockSdk.createDshSession.mockImplementation(async (options: MockSessionOptions) => {
      sessionOptions = options
      return makeSessionMock({
        prompt: async () => {
          await options.onWrite?.({ relPath: target, content: 'AI 改写内容', agentId: 'novel-writer', taskId: options.scope.taskId })
          return { text: '重写完成', interrupted: false }
        },
      })
    })
    await mkdir(join(novelDir, '伏笔'), { recursive: true })
    await writeFile(join(novelDir, '伏笔', '第一章.md'), '原始正文', 'utf-8')
    await handlers.get(IPC_CHANNELS.AGENT_CHAT)!(sender, {
      agentId: 'novel-writer', text: '重写第一章', sessionId: 's4',
      sourcePath: target, actionType: 'rewrite',
    })
    await waitDone()
    // 改写指令由宿主注入 persona 身份段（prefix）：锁定 write 单次调用 + 只输出替换文本，方法与格式不交给模型
    const captured = (): { persona?: { prefix?: string; suffix?: string }; allowedTargetPath?: string } | null =>
      sessionOptions as { persona?: { prefix?: string; suffix?: string }; allowedTargetPath?: string } | null
    expect(captured()?.persona?.prefix).toContain('直接给出一个最终改写结果')
    expect(captured()?.persona?.prefix).toContain('必须调用 write 工具落盘')
    expect(captured()?.persona?.prefix).toContain(`file_path 必须为 ${target}`)
    // 右侧对话非浮窗：目标不锁死（allowedTargetPath 仅浮窗传入）
    expect(captured()?.allowedTargetPath).toBeUndefined()
    // 直写落盘 + 版本快照 + 变更推送，无需任何确认步骤
    expect(await readFile(join(novelDir, '伏笔', '第一章.md'), 'utf-8')).toBe('AI 改写内容')
    const versions = await new VersionRepository(novelDir, '小说A').listVersions()
    expect(versions.items.some(item => item.filePath === target && item.source === 'ai')).toBe(true)
    expect(sent.some(event => event.channel === IPC_CHANNELS.AGENT_FILE_CHANGE && event.payload.filePath === target)).toBe(true)
  })

  it('右侧对话显式写入冲突保护：生成期间文件被改 → onWrite 基线校验拒绝覆盖', async () => {
    // 写入一律直写：冲突校验发生在落盘那一刻（writeAgentFile 的任务开始基线 CAS），
    // 基线校验是该车道唯一的防覆盖屏障
    let writeError: unknown = null
    mockSdk.createDshSession.mockImplementation(async (options: MockSessionOptions) => makeSessionMock({
      prompt: async () => {
        await writeFile(join(novelDir, '正文', '冲突章.txt'), '用户的新内容', 'utf-8')
        try {
          await options.onWrite?.({ relPath: '正文/冲突章.txt', content: 'AI 过期内容', agentId: 'novel-writer', taskId: options.scope.taskId })
        } catch (e) {
          writeError = e
        }
        return { text: '', interrupted: false }
      },
    }))
    await writeFile(join(novelDir, '正文', '冲突章.txt'), '初始内容', 'utf-8')
    await handlers.get(IPC_CHANNELS.AGENT_CHAT)!(sender, {
      agentId: 'novel-writer',
      text: '把冲突章写为 AI 内容',
      sessionId: 's4-conflict',
      sourcePath: '正文/冲突章.txt',
    })
    await waitDone()
    expect(writeError).toBeInstanceOf(Error)
    expect((writeError as Error).message).toBe(C().uiMessages.writeConflictDetected)
    expect(await readFile(join(novelDir, '正文', '冲突章.txt'), 'utf-8')).toBe('用户的新内容')
    expect(sent.some(event => event.channel === IPC_CHANNELS.AGENT_FILE_CHANGE && event.payload.filePath === '正文/冲突章.txt')).toBe(false)
  })

  it('floating 对话按目录映射锁定代理', async () => {
    scriptEvents([emitText('ok')])
    // 浮窗实际走 agent:chat（floating:true）：原浮动助手专用通道已删除
    const result = await handlers.get(IPC_CHANNELS.AGENT_CHAT)!(sender, {
      agentId: 'novel-general', text: '润色', sourcePath: '正文/第一章.txt', floating: true,
    }) as { taskId: string }
    expect(result.taskId).toBeTruthy()
    await waitDone()
    // floating 模式按目录映射把 general 锁定为 writer
    expect(mockSdk.createDshSession).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'novel-writer' }))
  })

  it('材料层无预算截断：超量内容全量注入且不推送任何溢出事件', async () => {
    // 总纲 一份大文件，远超任何预算口径；材料层无 token 预算裁决
    const big = '设定'.repeat(30000)
    await mkdir(join(novelDir, '总纲'), { recursive: true })
    await writeFile(join(novelDir, '总纲', '大设定.md'), big, 'utf-8')
    let promptText = ''
    mockSdk.createDshSession.mockImplementationOnce(async () => makeSessionMock({
      prompt: async (text) => {
        promptText = text
        return { text: 'ok', interrupted: false }
      },
    }))
    scriptEvents([emitText('ok')])
    await handlers.get(IPC_CHANNELS.AGENT_CHAT)!(sender, { agentId: 'novel-writer', text: '问', sessionId: 's6', sourcePath: '正文/0001-开端.txt' })
    await waitDone()
    expect(promptText).toContain('【mainOutline｜总纲/大设定.md】')
    expect(promptText).toContain(big)
  })

  it('材料恰好四件：前后两章正文注入，世界观与库内普通文件一律不进材料层', async () => {
    await Promise.all([
      mkdir(join(novelDir, '设计', '世界观'), { recursive: true }),
    ])
    await Promise.all([
      writeFile(join(novelDir, '正文', '0001-开端.txt'), '第一章正文', 'utf-8'),
      writeFile(join(novelDir, '正文', '0002-发展.txt'), '第二章正文', 'utf-8'),
      writeFile(join(novelDir, '正文', '0003-转折.txt'), '第三章正文', 'utf-8'),
      writeFile(join(novelDir, '设计', '世界观', '大设定.md'), '世界观不进材料层', 'utf-8'),
    ])
    let promptText = ''
    mockSdk.createDshSession.mockImplementationOnce(async () => makeSessionMock({
      prompt: async (text) => {
        promptText = text
        return { text: 'ok', interrupted: false }
      },
    }))
    await handlers.get(IPC_CHANNELS.AGENT_CHAT)!(sender, {
      agentId: 'novel-writer', text: '续写第三章', sessionId: 's-four', sourcePath: '正文/0003-转折.txt',
    })
    await waitDone()
    // 前后两章：章号严格小于 / 严格大于本章的最近已写章
    expect(promptText).toContain('【bodyNeighbors｜正文/0002-发展.txt】')
    expect(promptText).not.toContain('第一章正文')
    // 世界观不在材料层（材料恰好四件 + 宪章，目录树整树不注入）
    expect(promptText).not.toContain('世界观不进材料层')
  })
})

describe('batch / article-rewrite', () => {

  it('batch-generate 组装批量指令并落盘', async () => {
    let promptText = ''
    mockSdk.createDshSession.mockImplementationOnce(async (options: MockSessionOptions) => makeSessionMock({
      prompt: async (text) => {
        promptText = text
        await options.onWrite?.({ relPath: '设计/世界观/新.md', content: '批量内容', agentId: 'novel-worldview', taskId: options.scope.taskId })
        return { text: '批量完成', interrupted: false }
      },
    }))
    await mkdir(join(novelDir, '设计', '世界观'), { recursive: true })
    await handlers.get(IPC_CHANNELS.AGENT_BATCH_GENERATE)!(sender, {
      agentId: 'novel-worldview', instruction: '生成',
      targets: [{ path: '设计/世界观/新.md', description: '新设定' }],
    })
    await waitDone()
    expect(promptText).toContain('批量生成 1 个文件')
    expect(await readFile(join(novelDir, '设计', '世界观', '新.md'), 'utf-8')).toBe('批量内容')
    expect(sent.some(s => s.channel === IPC_CHANNELS.AGENT_FILE_CHANGE)).toBe(true)
  })

  it('article-rewrite 组装风格指令并按浮窗口径直写源文件（宿主装配正文格式）', async () => {
    // 章节文件名即章节身份：标题行由宿主按文件名装配（第1章 重写后的内容），模型的首行只作标题素材
    const source = '正文/0001-重写后的内容.txt'
    await writeFile(join(novelDir, source), '原始章节', 'utf-8')
    let promptText = ''
    let sessionOptions: unknown = null
    // 捕获 createDshSession 入参；赋值发生在 mock 回调内，TS 无法收窄外层变量，经访问器统一还原类型
    const capturedSessionOptions = (): { allowedTargetPath?: string; onWrite?: unknown } | null =>
      sessionOptions as { allowedTargetPath?: string; onWrite?: unknown } | null
    mockSdk.createDshSession.mockImplementation(async (options: MockSessionOptions & { allowedTargetPath?: string }) => {
      sessionOptions = options
      return makeSessionMock({
        prompt: async (text) => {
          promptText = text
          // 模型只输出替换片段，write 工具拿它调 onWrite（宿主按 cwd 围栏与基线 CAS 落盘）
          await options.onWrite?.({ relPath: source, content: '重写后的内容', agentId: 'novel-writer', taskId: options.scope.taskId })
          return { text: '', interrupted: false }
        },
      })
    })
    await handlers.get(IPC_CHANNELS.AGENT_ARTICLE_REWRITE)!(sender, {
      agentId: 'novel-writer', sourcePath: source,
      options: { style: 'ornate', perspective: 'third-person', tense: 'past', lengthControl: 'expand' },
    })
    await waitDone()
    expect(promptText).toContain('华丽优美')
    expect(promptText).toContain('第三人称')
    // 复用悬浮窗交互：写入目标锁定为源文件本身（越界目标被 write 工具拒绝）
    expect(capturedSessionOptions()?.allowedTargetPath).toBe(source)
    expect(capturedSessionOptions()?.onWrite).toBeTypeOf('function')
    // 写入一律直写：AI 版本节点 + 变更推送即时发生，用户在版本历史里对比与回滚
    const versions = await new VersionRepository(novelDir, '小说A').listVersions()
    expect(versions.items.some(item => item.filePath === source && item.source === 'ai')).toBe(true)
    expect(sent.some(event => event.channel === IPC_CHANNELS.AGENT_FILE_CHANGE && event.payload.filePath === source)).toBe(true)
    // 落盘内容由宿主装配（标题行 + 空行 + 段落缩进 + 尾随换行），模型不输出任何格式
    expect(await readFile(join(novelDir, source), 'utf-8')).toBe(`第1章 重写后的内容\n\n`)
  })
})

describe('版本历史与配置', () => {
  it('version-list / version-rollback 集成', async () => {
    // 先用 fs 写入回滚期望的 beforeContent，repo.write 真实写盘生成版本节点
    await writeFile(join(novelDir, '正文', '第一章.txt'), '旧', 'utf-8')
    const change = await new VersionRepository(novelDir, '小说A').write({ filePath: '正文/第一章.txt', content: '新', source: 'ai', agentId: 'novel-writer', taskId: 't1' })
    const list = (await handlers.get(IPC_CHANNELS.AGENT_VERSION_LIST)!(sender, undefined) as { items: unknown[] }).items
    expect(Array.isArray(list)).toBe(true)
    expect(list.length).toBeGreaterThan(0)
    const result = await handlers.get(IPC_CHANNELS.AGENT_VERSION_ROLLBACK)!(sender, { versionId: change!.versionId }) as { content: string }
    expect(result.content).toBe('旧')
    expect(await readFile(join(novelDir, '正文', '第一章.txt'), 'utf-8')).toBe('旧')
  })

  it('resolve-by-path / list（代理清单数据驱动契约）', async () => {
    const resolved = await handlers.get(IPC_CHANNELS.AGENT_RESOLVE_BY_PATH)!(sender, { path: '正文/第一章.txt' }) as { agentId: string }
    expect(resolved.agentId).toBe('novel-writer')
    const agents = await handlers.get(IPC_CHANNELS.AGENT_LIST)!(sender, undefined) as { agents: Array<{ agentId: string; label: string }> }
    expect(agents.agents.some((a) => a.agentId === 'novel-general')).toBe(true)
    // 代理清单与标签真源 defaults/constants.json agents.labels：大纲/写作代理均在场且带标签
    expect(agents.agents.find(a => a.agentId === 'novel-outline')!.label).toBeTruthy()
    expect(agents.agents.find(a => a.agentId === 'novel-writer')!.label).toBeTruthy()
  })

  it('abort 未运行的任务返回 aborted=false', async () => {
    const result = await handlers.get(IPC_CHANNELS.AGENT_ABORT)!(sender, { taskId: 'nonexistent' }) as { aborted: boolean }
    expect(result.aborted).toBe(false)
  })
})
