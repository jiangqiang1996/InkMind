// Pipeline 2.0 引擎：Forward-Only、暂停/恢复
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RUN_SCHEMA_VERSION, type PipelineRun, type PipelineUnitPlanSet } from '../../../src/shared/types/pipeline.js'
import { C, setAppConstants } from '../../../src/shared/app-config.js'

const runUnitMock = vi.hoisted(() => vi.fn())
// 预算判定桩：未指定 reason 时走真实 token 预算判定，聚合策略保持真实实现
const deadlineTrip = vi.hoisted(() => ({ reason: undefined as string | undefined }))
const deadlineProbe = vi.hoisted(() => ({ tokens: 0 }))
const usageSummary = vi.hoisted(() => ({ input: 0, output: 0, cacheRead: 0 }))
const usageRead = vi.hoisted(() => ({ calls: 0, deferCall: 0, release: undefined as (() => void) | undefined }))
// 编排启动模式：serial = 逐个起跑（既有用例语义）；parallel = 全部并发起跑（在途竞态用例需要多单元同时在途）；
// stall = 立即以非 error/completed 停止原因收口（模拟官方编排栈静默停止，残留单元不结算）；
// hang = 起跑单元后结果永不收口（取消/dispose 不响应时的有界收口用例）
const workflowLaunch = vi.hoisted(() => ({ mode: 'serial' as 'serial' | 'parallel' | 'stall' | 'hang', beforeB: Promise.resolve() }))
const workflowDispose = vi.hoisted(() => ({ hang: false }))
// 自动恢复行为注入：failOnce 置位时下一次 resumePipeline 抛错（模拟导入互斥/起跑锁被短暂持有），
// handles 记录真实恢复出的运行句柄，供用例等待续跑的收尾落盘（租约/摘要/启动锁释放）完成后再清理临时目录
const resumeBehavior = vi.hoisted(() => ({ failOnce: false, handles: [] as Array<{ settled: () => Promise<void> }> }))
const driverSession = {
  nativeAgent: { id: 'driver' },
  flush: async () => undefined,
  dispose: async () => undefined,
  abort: () => undefined,
}
const driverSessionOptions = vi.hoisted(() => [] as Array<Record<string, unknown>>)
const runtimeState = { engineAvailable: true, providerId: 'provider-a', describeCalls: [] as Array<{ agentId: string; providerId: string }> }
// 编排栈故障注入：置位后工作流在下一个单元边界抛异常（模拟官方编排栈运行期崩溃，
// 与「引擎栈整体缺失」的启动期故障分开——那条走 runtimeState.engineAvailable=false）
const workflowFail = vi.hoisted(() => ({ flag: false, message: '编排栈异常（测试）' }))
const runtime = {
  ctx: {
    get: (name: string) => {
      if (name === 'workflowEngine') return runtimeState.engineAvailable ? workflowEngine : undefined
      if (name === 'subagents') return subagents
      return undefined
    },
    on: () => () => undefined,
  },
}
const subagents = {
  registerProvider: (provider: unknown) => { registered = provider as typeof registered; return () => undefined },
}
let registered: { start: (request: { prompt: Array<{ type: 'text'; text: string }>; signal: AbortSignal }) => Promise<{ result: Promise<unknown> }> } | undefined
const workflowEngine = {
  start: (request: { signal: AbortSignal }) => {
    const local = new AbortController()
    const onAbort = (): void => local.abort()
    request.signal.addEventListener('abort', onAbort, { once: true })
    const runKey = async (key: string): Promise<void> => {
      const sub = await registered!.start({ prompt: [{ type: 'text', text: JSON.stringify({ k: key }) }], signal: local.signal })
      await sub.result
    }
    const result = (async () => {
      if (workflowLaunch.mode === 'stall') return { stopReason: 'stalled' }
      const keys = workflowLaunch.mode === 'hang' ? ['a'] : ['a', 'b']
      if (workflowLaunch.mode === 'hang') {
        await runKey('a')
        return { stopReason: 'completed' }
      }
      if (workflowLaunch.mode === 'parallel') {
        await Promise.all(keys.map(key => key === 'b' ? workflowLaunch.beforeB.then(() => runKey(key)) : runKey(key)))
        if (workflowFail.flag && !local.signal.aborted) throw new Error(workflowFail.message)
      } else {
        for (const key of keys) {
          if (local.signal.aborted) return { stopReason: 'cancelled' }
          await runKey(key)
          if (workflowFail.flag && !local.signal.aborted) throw new Error(workflowFail.message)
        }
      }
      if (local.signal.aborted) return { stopReason: 'cancelled' }
      return { stopReason: 'completed' }
    })()
    return {
      id: 'w1',
      result,
      cancel: () => local.abort(),
      dispose: async () => {
        if (workflowDispose.hang) await new Promise<void>(() => undefined)
      },
    }
  },
}

vi.mock('../../../src/main/agent/dsh-runtime-loader.js', () => ({
  loadDshRuntime: async () => ({
    peekDshRuntime: () => runtime,
    getDshRuntime: async () => runtime,
    createDshSession: async (options: Record<string, unknown>) => {
      driverSessionOptions.push(options)
      return driverSession
    },
    describeEffectiveModel: async (_agentDir: string, agentId: string) => {
      runtimeState.describeCalls.push({ agentId, providerId: runtimeState.providerId })
      return { providerId: runtimeState.providerId }
    },
    prunePersistedSession: async () => undefined,
  }),
}))
vi.mock('../../../src/shared/pipeline/policy.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/shared/pipeline/policy.js')>()
  return {
    ...actual,
    deadlineReason: (...args: Parameters<typeof actual.deadlineReason>) => {
      deadlineProbe.tokens = args[1].tokens
      return deadlineTrip.reason ?? actual.deadlineReason(...args)
    },
  }
})
vi.mock('../../../src/main/usage/usage-ledger.js', () => ({
  reduceUsageBySessionPrefix: async () => {
    usageRead.calls += 1
    if (usageRead.deferCall === usageRead.calls) {
      await new Promise<void>(resolve => { usageRead.release = resolve })
    }
    return { ...usageSummary }
  },
}))
vi.mock('../../../src/main/pipeline/unit-runner.js', () => ({ runUnit: runUnitMock }))
// 自动恢复入口拦截：默认原样透传（既有网络自动恢复用例走真实总线）；failOnce 时抛一次错
vi.mock('../../../src/main/pipeline/command-bus.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/pipeline/command-bus.js')>()
  return {
    ...actual,
    resumePipeline: async (...args: Parameters<typeof actual.resumePipeline>) => {
      if (resumeBehavior.failOnce) {
        resumeBehavior.failOnce = false
        throw new Error('起跑锁被短暂持有（测试）')
      }
      const handle = await actual.resumePipeline(...args)
      if (handle) resumeBehavior.handles.push(handle)
      return handle
    },
  }
})

const { Engine } = await import('../../../src/main/pipeline/engine.js')
const { readRun, readEvents, readUnitShard, appendEvent, flushEvents, writePlanSnapshot, writeUnitShard } = await import('../../../src/main/pipeline/records.js')
const { requestPipelineControl } = await import('../../../src/main/pipeline/control.js')
const { acquirePipelineStartLock, releasePipelineStartLock } = await import('../../../src/main/pipeline/start-lock.js')

const plan = (): PipelineUnitPlanSet => ({
  units: ['a', 'b'].map(key => ({
    key,
    blockPath: [key],
    task: { kind: 'task', id: key, goal: `做${key}`, agentId: 'writer', writes: [`资料库/${key}.md`] },
    agentId: 'writer',
    reads: [],
    inputs: [],
    acceptance: { hard: [], style: [], maxQualityRepairs: 1 },
    fingerprint: `fp-${key}`,
    writes: [`资料库/${key}.md`],
  })),
  edges: [['a', 'b']],
  warnings: [],
  estimate: { unitCount: 2, modelCallEstimate: 2, chapters: [] },
})

let cwd: string
const windowManager = {
  registerBackgroundCwd: () => undefined,
  unregisterBackgroundCwd: () => undefined,
  getWebContents: () => undefined,
} as never

function outcome(status: string, key: string) {
  return {
    status,
    modelCalls: 1,
    repairRounds: 0,
    result: {
      key,
      status,
      label: key,
      agentId: 'writer',
      blockPath: [key],
      ...(status === 'failed' ? { error: '硬门禁失败' } : {}),
    },
  }
}

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-engine-v2-'))
  registered = undefined
  runtimeState.engineAvailable = true
  runtimeState.providerId = 'provider-a'
  runtimeState.describeCalls.length = 0
  workflowFail.flag = false
  resumeBehavior.failOnce = false
  resumeBehavior.handles.length = 0
  runUnitMock.mockReset()
  deadlineTrip.reason = undefined
  deadlineProbe.tokens = 0
  usageSummary.input = 0
  usageSummary.output = 0
  usageSummary.cacheRead = 0
  usageRead.calls = 0
  usageRead.deferCall = 0
  usageRead.release = undefined
  workflowLaunch.mode = 'serial'
  workflowLaunch.beforeB = Promise.resolve()
  workflowDispose.hang = false
})
afterEach(async () => { await rm(cwd, { recursive: true, force: true }) })

function start(existingRun?: PipelineRun, planOverride?: PipelineUnitPlanSet, reuseFrom?: Record<string, import('../../../src/shared/types/pipeline.js').PipelineUnitResult>) {
  return Engine.begin({
    windowManager,
    cwd,
    novelId: 'n1',
    agentDir: join(cwd, '.inkmind'),
    runId: 'r1',
    pipelineId: 'p1',
    pipelineName: '测试',
    compiled: { plan: planOverride ?? plan() },
    params: {},
    ...(existingRun ? { existingRun } : {}),
    ...(reuseFrom ? { reuseFrom } : {}),
  })
}

function pausedPendingRun(activeMs: number): PipelineRun {
  return {
    runId: 'r1',
    pipelineId: 'p1',
    novelId: 'n1',
    pipelineName: '测试',
    status: 'paused',
    schemaVersion: RUN_SCHEMA_VERSION,
    startedAt: new Date().toISOString(),
    plannedUnitCount: 2,
    attempt: 1,
    resumeCount: 0,
    activeMs,
    stats: { tokens: { input: 0, output: 0, cacheRead: 0 }, modelCalls: 0, repairRounds: 0, failedUnits: 0 },
    units: {},
  } as unknown as PipelineRun
}

async function startResumedPending(activeMs: number) {
  const existing = pausedPendingRun(activeMs)
  // readRun 以事件重放为权威，恢复夹具必须先有 run-created，不能只造内存快照。
  await appendEvent(cwd, {
    at: existing.startedAt,
    type: 'run-created',
    runId: existing.runId,
    payload: {
      pipelineId: existing.pipelineId,
      unitCount: existing.plannedUnitCount,
      novelId: existing.novelId,
      pipelineName: existing.pipelineName,
      startedAt: existing.startedAt,
      plannedUnitCount: existing.plannedUnitCount,
    },
  })
  await flushEvents()
  return start(existing)
}

const tokenBudgetReason = 'token 消耗 10 达到上限 10（测试桩）'

describe('Engine 2.0', () => {
  it('单元失败不阻断后续：运行 partial，b 仍完成', async () => {
    runUnitMock.mockImplementation(async ({ unit }: { unit: { key: string } }) =>
      unit.key === 'a' ? outcome('failed', 'a') : outcome('completed', 'b'))
    const handle = start()
    await handle.settled()
    const run = await readRun(cwd, 'n1', 'r1')
    expect(run?.status).toBe('partial')
    expect(run?.units.a?.status).toBe('failed')
    expect(run?.units.b?.status).toBe('completed')
    // PTC 工作进程在 Windows 受限沙箱下无法初始化 DLL；驱动器会话必须 fixed danger-full-access
    expect(driverSessionOptions.at(-1)?.sandboxMode).toBe('danger-full-access')
  })

  it('强制暂停：在途单元 interrupted，运行 paused；恢复后继续', async () => {
    let release: (() => void) | undefined
    runUnitMock.mockImplementation(async ({ unit, signal }: { unit: { key: string }; signal: AbortSignal }) => {
      if (unit.key === 'a') {
        await new Promise<void>((resolve, reject) => {
          release = resolve
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
      return outcome('completed', unit.key)
    })
    const handle = start()
    await vi.waitFor(() => expect(runUnitMock).toHaveBeenCalledTimes(1))
    await handle.pause('force')
    await handle.settled()
    const pausedRun = await readRun(cwd, 'n1', 'r1')
    expect(pausedRun?.status).toBe('paused')
    expect(pausedRun?.units.a?.status).toBe('interrupted')

    runUnitMock.mockImplementation(async ({ unit }: { unit: { key: string } }) => outcome('completed', unit.key))
    const resumed = Engine.resume({
      windowManager,
      cwd,
      novelId: 'n1',
      agentDir: join(cwd, '.inkmind'),
      runId: 'r1',
      pipelineId: 'p1',
      pipelineName: '测试',
      compiled: { plan: plan() },
      params: {},
      existingRun: pausedRun!,
    })
    release?.()
    await resumed.settled()
    const final = await readRun(cwd, 'n1', 'r1')
    expect(final?.status).toBe('completed')
    expect(final?.units.a?.status).toBe('completed')
    expect(final?.units.b?.status).toBe('completed')
    expect(final?.resumeCount).toBe(1)
  })

  it('用户中止：运行 aborted，在途单元 interrupted', async () => {
    runUnitMock.mockImplementation(async ({ unit, signal }: { unit: { key: string }; signal: AbortSignal }) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      return outcome('interrupted', unit.key)
    })
    const handle = start()
    await vi.waitFor(() => expect(runUnitMock).toHaveBeenCalled())
    handle.abort()
    await handle.settled()
    const run = await readRun(cwd, 'n1', 'r1')
    expect(run?.status).toBe('aborted')
    expect(run?.units.a?.status).toBe('interrupted')
    expect(run?.units.b?.status).toBe('interrupted')
  })

  it('跨进程控制文件：外部进程投递的 pause 由运行进程消费', async () => {
    runUnitMock.mockImplementation(async ({ unit, signal }: { unit: { key: string }; signal: AbortSignal }) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      return outcome('interrupted', unit.key)
    })
    const handle = start()
    await vi.waitFor(() => expect(runUnitMock).toHaveBeenCalled())
    expect(requestPipelineControl(cwd, 'r1', 'pause', 'force')).toBe(true)
    await handle.settled()
    const run = await readRun(cwd, 'n1', 'r1')
    expect(run?.status).toBe('paused')
    expect(run?.units.a?.status).toBe('interrupted')
  })

  it('跨进程控制文件：abort 收口为 aborted', async () => {
    runUnitMock.mockImplementation(async ({ unit, signal }: { unit: { key: string }; signal: AbortSignal }) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      return outcome('interrupted', unit.key)
    })
    const handle = start()
    await vi.waitFor(() => expect(runUnitMock).toHaveBeenCalled())
    expect(requestPipelineControl(cwd, 'r1', 'abort')).toBe(true)
    await handle.settled()
    const run = await readRun(cwd, 'n1', 'r1')
    expect(run?.status).toBe('aborted')
    expect(run?.units.a?.status).toBe('interrupted')
  })

  it('起跑前的陈旧控制文件不作用于本次运行', async () => {
    // 上一轮暂停/旧进程遗留的 pause：本次 Engine 实例起跑时必须丢弃，不能刚恢复又被暂停
    expect(requestPipelineControl(cwd, 'r1', 'pause', 'force')).toBe(true)
    let release: (() => void) | undefined
    runUnitMock.mockImplementation(async ({ unit }: { unit: { key: string } }) => {
      if (unit.key === 'a') await new Promise<void>((resolve) => { release = resolve })
      return outcome('completed', unit.key)
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 5))
    const handle = start()
    await vi.waitFor(() => expect(runUnitMock).toHaveBeenCalled())
    await new Promise<void>((resolve) => setTimeout(resolve, 700))
    expect(handle.status()).toBe('running')
    release?.()
    await handle.settled()
    expect((await readRun(cwd, 'n1', 'r1'))?.status).toBe('completed')
  })

  it('恢复窗口内的控制意图属于本次起跑：锁获取时刻早于意图时起跑即消费', async () => {
    // 命令总线在取得启动锁后把锁获取时刻传给引擎（controlSinceMs）：恢复窗口内
    // （锁已取得、引擎尚未构造）投递的暂停/中止属于本次起跑，不得按「构造时刻」裁断成
    // 遗留丢弃——按构造时刻裁断会把窗口内写入的中止静默丢掉
    runUnitMock.mockImplementation(async ({ unit, signal }: { unit: { key: string }; signal: AbortSignal }) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      return outcome('interrupted', unit.key)
    })
    const controlSinceMs = Date.now() - 5000
    await new Promise<void>((resolve) => setTimeout(resolve, 5))
    expect(requestPipelineControl(cwd, 'r1', 'abort')).toBe(true)
    const handle = Engine.begin({
      windowManager,
      cwd,
      novelId: 'n1',
      agentDir: join(cwd, '.inkmind'),
      runId: 'r1',
      pipelineId: 'p1',
      pipelineName: '测试',
      compiled: { plan: plan() },
      params: {},
      controlSinceMs,
    })
    await handle.settled()
    expect((await readRun(cwd, 'n1', 'r1'))?.status).toBe('aborted')
  })

  it('静态查询与活动互斥；空计划直接完成', async () => {
    expect(Engine.hasActiveRun('n1')).toBe(false)
    expect(Engine.hasActiveRunForPipeline('n1', 'p1')).toBe(false)
    expect(Engine.liveRun('n1', 'r1')).toBeUndefined()
    const empty = { ...plan(), units: [] } as PipelineUnitPlanSet
    const handle = start(undefined, empty)
    await handle.settled()
    const run = await readRun(cwd, 'n1', 'r1')
    expect(run?.status).toBe('completed')
    await expect(handle.pause('graceful')).resolves.toBe(false)
    expect(Engine.active.size).toBe(0)
  })

  it('指纹复用：产物在场即 satisfied，不跑模型', async () => {
    await mkdir(join(cwd, '资料库'), { recursive: true })
    await writeFile(join(cwd, '资料库/a.md'), 'a', 'utf-8')
    await writeFile(join(cwd, '资料库/b.md'), 'b', 'utf-8')
    const reuseFrom = {
      a: { key: 'a', status: 'completed', label: 'a', agentId: 'writer', blockPath: ['a'], fingerprint: 'fp-a' },
      b: { key: 'b', status: 'completed', label: 'b', agentId: 'writer', blockPath: ['b'], fingerprint: 'fp-b' },
    } as unknown as Record<string, import('../../../src/shared/types/pipeline.js').PipelineUnitResult>
    const handle = start(undefined, undefined, reuseFrom)
    await handle.settled()
    const run = await readRun(cwd, 'n1', 'r1')
    expect(run?.status).toBe('completed')
    expect(run?.units.a?.status).toBe('satisfied')
    expect(run?.units.b?.status).toBe('satisfied')
    expect(runUnitMock).not.toHaveBeenCalled()
  })

  it('恢复既有运行时 completed/satisfied 单元产物缺失或空白都会重跑', async () => {
    runUnitMock.mockImplementation(async ({ unit }: { unit: { key: string } }) => outcome('completed', unit.key))
    const existing = {
      runId: 'r1',
      pipelineId: 'p1',
      novelId: 'n1',
      pipelineName: '测试',
      status: 'paused',
      schemaVersion: RUN_SCHEMA_VERSION,
      startedAt: new Date().toISOString(),
      plannedUnitCount: 2,
      attempt: 2,
      resumeCount: 0,
      activeMs: 0,
      stats: { tokens: { input: 0, output: 0, cacheRead: 0 }, modelCalls: 2, repairRounds: 0, failedUnits: 0 },
      units: {
        a: { key: 'a', status: 'completed', label: 'a', agentId: 'writer', blockPath: ['a'], fingerprint: 'fp-a' },
        b: { key: 'b', status: 'satisfied', label: 'b', agentId: 'writer', blockPath: ['b'], fingerprint: 'fp-b' },
      },
    } as unknown as PipelineRun
    // b 的产物存在但只有空白；a 的产物缺失——两者都不得按旧状态复用
    await mkdir(join(cwd, '资料库'), { recursive: true })
    await writeFile(join(cwd, '资料库/b.md'), '   \n', 'utf-8')
    const handle = start(existing)
    await handle.settled()
    expect(runUnitMock.mock.calls.map(call => call[0].unit.key).sort()).toEqual(['a', 'b'])
    expect(handle.status()).toBe('completed')
  })

  it('恢复时产物删空：重跑前写 unit-reset 并删除旧分片，历史事件仍保留', async () => {
    const existing = pausedPendingRun(0)
    existing.units = {
      a: { key: 'a', status: 'completed', label: 'a', agentId: 'writer', blockPath: ['a'], fingerprint: 'fp-a', output: '旧a' },
      b: { key: 'b', status: 'satisfied', label: 'b', agentId: 'writer', blockPath: ['b'], fingerprint: 'fp-b', output: '旧b' },
    }
    await writePlanSnapshot(cwd, 'r1', plan())
    await appendEvent(cwd, {
      at: existing.startedAt, type: 'run-created', runId: 'r1',
      payload: { pipelineId: 'p1', unitCount: 2, novelId: 'n1', pipelineName: '测试', startedAt: existing.startedAt },
    })
    for (const key of ['a', 'b']) {
      await appendEvent(cwd, { at: existing.startedAt, type: 'unit-started', runId: 'r1', unitKey: key })
      await appendEvent(cwd, { at: existing.startedAt, type: 'unit-settled', runId: 'r1', unitKey: key, payload: { status: existing.units[key]!.status, result: existing.units[key] } })
      await writeUnitShard(cwd, 'r1', { ...existing.units[key]!, conversation: [{ id: 'old', role: 'assistant', content: '旧对话', timestamp: existing.startedAt }] })
    }
    await appendEvent(cwd, {
      at: new Date().toISOString(), type: 'run-paused', runId: 'r1',
      payload: { pauseReason: 'user', pausedAt: new Date().toISOString(), attempt: 1, run: existing },
    })
    await flushEvents()
    await mkdir(join(cwd, '资料库'), { recursive: true })
    await writeFile(join(cwd, '资料库/b.md'), '   \n', 'utf-8')

    runUnitMock.mockImplementation(async ({ unit }: { unit: { key: string } }) => {
      const events = await readEvents(cwd, 'r1')
      expect(events.some(event => (event.type as string) === 'unit-reset' && event.unitKey === unit.key)).toBe(true)
      expect(await readUnitShard(cwd, 'r1', unit.key)).toBeNull()
      return outcome('completed', unit.key)
    })
    const handle = Engine.resume({
      windowManager, cwd, novelId: 'n1', agentDir: join(cwd, '.inkmind'), runId: 'r1', pipelineId: 'p1', pipelineName: '测试',
      compiled: { plan: plan() }, params: {}, existingRun: existing,
    })
    await handle.settled()
    const final = await readRun(cwd, 'n1', 'r1')
    expect(final?.status).toBe('completed')
    expect(runUnitMock.mock.calls.map(call => call[0].unit.key).sort()).toEqual(['a', 'b'])
    const events = await readEvents(cwd, 'r1')
    for (const key of ['a', 'b']) {
      const resetAt = events.findIndex(event => (event.type as string) === 'unit-reset' && event.unitKey === key)
      const restartedAt = events.findIndex((event, index) => index > resetAt && event.type === 'unit-started' && event.unitKey === key)
      expect(resetAt).toBeGreaterThanOrEqual(0)
      expect(restartedAt).toBeGreaterThan(resetAt)
    }
  })

  it('编排栈缺失按引擎故障收口 failed', async () => {
    runtimeState.engineAvailable = false
    const handle = start()
    await handle.settled()
    const run = await readRun(cwd, 'n1', 'r1')
    expect(run?.status).toBe('failed')
    expect(run?.terminalReason).toContain('编排栈未就绪')
    // 未起跑单元按 interrupted 结算（设计 §3.1：崩溃属中断，可恢复重跑；skipped 只留给
    // 空工作集/停用/截止）——retry-failed 才能在修复编排栈后找回这些单元
    expect(run?.units.a?.status).toBe('interrupted')
    expect(run?.units.b?.status).toBe('interrupted')
  })

  it('运行期编排栈抛错按引擎故障收口：未起跑单元 interrupted，可 retry-failed 找回', async () => {
    workflowFail.flag = true
    runUnitMock.mockImplementation(async ({ unit }: { unit: { key: string } }) => outcome('completed', unit.key))
    const handle = start()
    await handle.settled()
    const run = await readRun(cwd, 'n1', 'r1')
    expect(run?.status).toBe('failed')
    expect(run?.terminalReason).toContain('编排栈异常（测试）')
    expect(run?.units.a?.status).toBe('completed')
    expect(run?.units.b?.status).toBe('interrupted')
  })

  it('暂停窗口内编排栈抛错：单元 interrupted 不被标 skipped，恢复后重跑而非零工作假完成', async () => {
    // 此前缺陷：catch 无条件 markUnsettled('skipped')，暂停+异常的运行恢复后 pending 为空、
    // 全 skipped 被 aggregateRunStatus 判成 completed——零模型调用、零产物假完成
    let releaseA: (() => void) | undefined
    runUnitMock.mockImplementation(async ({ unit }: { unit: { key: string } }) => {
      if (unit.key === 'a') {
        await new Promise<void>(resolve => { releaseA = resolve })
      }
      return outcome('completed', unit.key)
    })
    const handle = start()
    await vi.waitFor(() => expect(runUnitMock).toHaveBeenCalledTimes(1))
    await handle.pause('graceful')
    workflowFail.flag = true
    releaseA?.()
    await handle.settled()
    const pausedRun = await readRun(cwd, 'n1', 'r1')
    expect(pausedRun?.status).toBe('paused')
    expect(pausedRun?.units.a?.status).toBe('completed')
    expect(pausedRun?.units.b?.status).toBe('interrupted')

    // 恢复：b 重跑（interrupted/pending 重跑），a 已完成不重跑；运行真完成而非假完成
    workflowFail.flag = false
    runUnitMock.mockImplementation(async ({ unit }: { unit: { key: string } }) => outcome('completed', unit.key))
    const resumed = Engine.resume({
      windowManager,
      cwd,
      novelId: 'n1',
      agentDir: join(cwd, '.inkmind'),
      runId: 'r1',
      pipelineId: 'p1',
      pipelineName: '测试',
      compiled: { plan: plan() },
      params: {},
      existingRun: pausedRun!,
    })
    await resumed.settled()
    const final = await readRun(cwd, 'n1', 'r1')
    expect(final?.status).toBe('completed')
    expect(final?.units.a?.status).toBe('completed')
    expect(final?.units.b?.status).toBe('completed')
  })

  it('凭据中断暂停 auth，不再跑后续单元', async () => {
    runUnitMock.mockResolvedValue({
      ...outcome('interrupted', 'a'),
      infraKind: 'auth',
      result: { key: 'a', status: 'interrupted', label: 'a', agentId: 'writer', blockPath: ['a'], error: '401 unauthorized' },
    })
    const handle = start()
    await handle.settled()
    const run = await readRun(cwd, 'n1', 'r1')
    expect(run?.status).toBe('paused')
    expect(run?.pauseReason).toBe('auth')
    expect(runUnitMock).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['network→auth', 'network', 'auth'],
    ['auth→network', 'auth', 'network'],
  ] as const)('并行中断最终原因优先级 %s：auth 优先且不自动恢复', async (_label, first, second) => {
    workflowLaunch.mode = 'parallel'
    const releases = new Map<string, (value: ReturnType<typeof outcome>) => void>()
    runUnitMock.mockImplementation(({ unit }: { unit: { key: string } }) => new Promise<ReturnType<typeof outcome>>(resolve => {
      releases.set(unit.key, resolve)
    }))
    const handle = start()
    await vi.waitFor(() => expect(runUnitMock).toHaveBeenCalledTimes(2))
    const infraOutcome = (kind: 'network' | 'auth', key: string): ReturnType<typeof outcome> & { infraKind: 'network' | 'auth' } => ({
      ...outcome('interrupted', key),
      infraKind: kind,
      result: { key, status: 'interrupted', label: key, agentId: 'writer', blockPath: [key], error: kind === 'auth' ? '401 unauthorized' : '网络中断（测试）' },
    })
    releases.get('a')!(infraOutcome(first, 'a'))
    await new Promise<void>(resolve => setTimeout(resolve, 10))
    releases.get('b')!(infraOutcome(second, 'b'))
    await handle.settled()
    const run = await readRun(cwd, 'n1', 'r1')
    expect(run?.status).toBe('paused')
    expect(run?.pauseReason).toBe('auth')
    expect(run?.retryAt).toBeUndefined()
    expect(run?.units.a?.status).toBe('interrupted')
    expect(run?.units.b?.status).toBe('interrupted')
  })

  it('优雅暂停：在途跑完，待执行不再起会话', async () => {
    let releaseA: (() => void) | undefined
    runUnitMock.mockImplementation(async ({ unit }: { unit: { key: string } }) => {
      if (unit.key === 'a') {
        await new Promise<void>(resolve => { releaseA = resolve })
      }
      return outcome('completed', unit.key)
    })
    const handle = start()
    await vi.waitFor(() => expect(runUnitMock).toHaveBeenCalledTimes(1))
    await handle.pause('graceful')
    releaseA?.()
    await handle.settled()
    const run = await readRun(cwd, 'n1', 'r1')
    expect(run?.status).toBe('paused')
    expect(run?.units.a?.status).toBe('completed')
    expect(runUnitMock).toHaveBeenCalledTimes(1)
  })

  it('用户优雅暂停期间网络中断：保持用户暂停语义，不覆盖不自动恢复', async () => {
    // 组合场景钉住 pauseFromNetwork 的守卫裁决：用户已请求暂停（pauseReason='user'）时，
    // 网络/凭据中断不得覆盖为 force、不得排 retryAt——否则「用户主动暂停被系统自动恢复」
    // 反直觉。本次失败单元按 interrupted 结算（恢复后照常重跑），运行以 paused(user) 收口。
    let releaseA: (() => void) | undefined
    runUnitMock.mockImplementation(async ({ unit }: { unit: { key: string } }) => {
      if (unit.key === 'a') {
        await new Promise<void>(resolve => { releaseA = resolve })
        return {
          ...outcome('interrupted', 'a'),
          infraKind: 'network',
          result: { key: 'a', status: 'interrupted', label: 'a', agentId: 'writer', blockPath: ['a'], error: '网络中断（测试）' },
        }
      }
      return outcome('completed', unit.key)
    })
    const handle = start()
    await vi.waitFor(() => expect(runUnitMock).toHaveBeenCalledTimes(1))
    await handle.pause('graceful')
    releaseA?.()
    await handle.settled()
    const run = await readRun(cwd, 'n1', 'r1')
    expect(run?.status).toBe('paused')
    expect(run?.pauseReason).toBe('user')
    expect(run?.units.a?.status).toBe('interrupted')
    expect(run?.retryAt).toBeUndefined()
    expect(runUnitMock).toHaveBeenCalledTimes(1)
  })

  it('中止优先于网络暂停：中断结果在 abort 之后送达时按 aborted 收口，不排自动恢复', async () => {
    // 真实交错：单元在失败时刻就完成 infraKind 分类（abort 尚未发出），随后 runUnit 的
    // 收尾 await 给中止留出插入窗口——结果送达时 pauseFromNetwork 若不查中止信号，会把
    // aborted 改写成 paused(network) 并排自动恢复定时器：中止被静默撤销、一个退避档后
    // 运行自行复活（跨进程控制文件中止与 CLI Ctrl+C 路径没有 command-bus 的补收口）
    let deliver: (() => void) | undefined
    runUnitMock.mockImplementation(async ({ unit }: { unit: { key: string } }) => {
      await new Promise<void>((resolve) => { deliver = resolve })
      return {
        ...outcome('interrupted', unit.key),
        infraKind: 'network',
        result: { key: unit.key, status: 'interrupted', label: unit.key, agentId: 'writer', blockPath: [unit.key], error: '网络中断（测试）' },
      }
    })
    const handle = start()
    await vi.waitFor(() => expect(runUnitMock).toHaveBeenCalled())
    handle.abort()
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    deliver?.()
    await handle.settled()
    const run = await readRun(cwd, 'n1', 'r1')
    expect(run?.status).toBe('aborted')
    expect(run?.units.a?.status).toBe('interrupted')
    expect(run?.retryAt).toBeUndefined()
  })

  it('运行中切换模型绑定：ProviderGate 按新配置指纹选新供应商，不沿用 agentId 旧缓存', async () => {
    const original = C()
    setAppConstants({
      ...original,
      pipeline: {
        ...original.pipeline,
        providerGate: { ...original.pipeline.providerGate, minConcurrency: 1, maxConcurrency: 1, slotPollMs: 1 },
      },
    })
    workflowLaunch.mode = 'parallel'
    let releaseB: (() => void) | undefined
    workflowLaunch.beforeB = new Promise<void>(resolve => { releaseB = resolve })
    let releaseA: ((value: ReturnType<typeof outcome>) => void) | undefined
    runUnitMock.mockImplementation(({ unit }: { unit: { key: string } }) => {
      if (unit.key === 'a') return new Promise<ReturnType<typeof outcome>>(resolve => { releaseA = resolve })
      return Promise.resolve(outcome('completed', 'b'))
    })
    try {
      const handle = start()
      await vi.waitFor(() => expect(runUnitMock).toHaveBeenCalledTimes(1))
      const agentDir = join(cwd, '.inkmind')
      await mkdir(agentDir, { recursive: true })
      await writeFile(join(agentDir, C().paths.modelBindingsFile), JSON.stringify({ defaultModelId: 'provider-b:model-b' }), 'utf-8')
      runtimeState.providerId = 'provider-b'
      releaseB?.()
      await vi.waitFor(() => {
        expect(runtimeState.describeCalls).toContainEqual({ agentId: 'writer', providerId: 'provider-b' })
        expect(runUnitMock).toHaveBeenCalledTimes(2)
      }, { timeout: 500 })
      releaseA?.(outcome('completed', 'a'))
      await handle.settled()
      expect((await readRun(cwd, 'n1', 'r1'))?.status).toBe('completed')
    } finally {
      releaseB?.()
      releaseA?.(outcome('completed', 'a'))
      setAppConstants(original)
    }
  })

  it('运行中修改 agents/custom-agents.json：配置指纹按真实子目录路径感知并刷新供应商缓存', async () => {
    const original = C()
    setAppConstants({
      ...original,
      pipeline: {
        ...original.pipeline,
        providerGate: { ...original.pipeline.providerGate, minConcurrency: 1, maxConcurrency: 1, slotPollMs: 1 },
      },
    })
    workflowLaunch.mode = 'parallel'
    let releaseB: (() => void) | undefined
    workflowLaunch.beforeB = new Promise<void>(resolve => { releaseB = resolve })
    let releaseA: ((value: ReturnType<typeof outcome>) => void) | undefined
    runUnitMock.mockImplementation(({ unit }: { unit: { key: string } }) => {
      if (unit.key === 'a') return new Promise<ReturnType<typeof outcome>>(resolve => { releaseA = resolve })
      return Promise.resolve(outcome('completed', 'b'))
    })
    try {
      const handle = start()
      await vi.waitFor(() => expect(runUnitMock).toHaveBeenCalledTimes(1))
      const agentDir = join(cwd, '.inkmind')
      const agentsDir = join(agentDir, C().paths.agentDir)
      await mkdir(agentsDir, { recursive: true })
      await writeFile(join(agentsDir, C().paths.customAgentsFile), JSON.stringify({ agents: [] }), 'utf-8')
      runtimeState.providerId = 'provider-custom'
      releaseB?.()
      await vi.waitFor(() => {
        expect(runtimeState.describeCalls).toContainEqual({ agentId: 'writer', providerId: 'provider-custom' })
        expect(runUnitMock).toHaveBeenCalledTimes(2)
      }, { timeout: 500 })
      releaseA?.(outcome('completed', 'a'))
      await handle.settled()
      expect((await readRun(cwd, 'n1', 'r1'))?.status).toBe('completed')
    } finally {
      releaseB?.()
      releaseA?.(outcome('completed', 'a'))
      setAppConstants(original)
    }
  })

  it('活动运行存在时拒绝第二次启动', async () => {
    let release: (() => void) | undefined
    runUnitMock.mockImplementation(async ({ unit }: { unit: { key: string } }) => {
      await new Promise<void>(resolve => { release = resolve })
      return outcome('completed', unit.key)
    })
    const first = start()
    await vi.waitFor(() => expect(runUnitMock).toHaveBeenCalled())
    expect(() => start()).toThrow('同时只允许一条')
    first.abort()
    release?.()
    await first.settled()
  })

  it('token 预算到点：在途单元按 interrupted 结算，未启动单元 skipped，运行 deadline', async () => {
    // 并发起跑让 a 结算时 b 正在途：deadline 触发（onUnitSettled 内同步判定）先取消编排，
    // b 被取消后上报 interrupted 落地；finish 的 drain 窗口保证迟到的上报不被 skipped 兜底吞掉
    workflowLaunch.mode = 'parallel'
    let releaseA: ((value: ReturnType<typeof outcome>) => void) | undefined
    runUnitMock.mockImplementation(({ unit, signal }: { unit: { key: string }; signal: AbortSignal }) => {
      if (unit.key === 'a') return new Promise<ReturnType<typeof outcome>>(resolve => { releaseA = resolve })
      return new Promise<ReturnType<typeof outcome>>(resolve => {
        signal.addEventListener('abort', () => resolve(outcome('interrupted', unit.key)), { once: true })
      })
    })
    const handle = start()
    await vi.waitFor(() => expect(runUnitMock).toHaveBeenCalledTimes(2))
    deadlineTrip.reason = tokenBudgetReason
    releaseA?.(outcome('completed', 'a'))
    await handle.settled()
    const run = await readRun(cwd, 'n1', 'r1')
    expect(run?.status).toBe('deadline')
    expect(run?.terminalReason).toBe(tokenBudgetReason)
    expect(run?.units.a?.status).toBe('completed')
    expect(run?.units.b?.status).toBe('interrupted')
  })

  it('token 预算到点且无在途：待执行单元 skipped，运行 deadline', async () => {
    runUnitMock.mockImplementation(async ({ unit }: { unit: { key: string } }) => {
      if (unit.key === 'a') deadlineTrip.reason = tokenBudgetReason
      return outcome('completed', unit.key)
    })
    const handle = start()
    await handle.settled()
    const run = await readRun(cwd, 'n1', 'r1')
    expect(run?.status).toBe('deadline')
    expect(run?.units.a?.status).toBe('completed')
    expect(run?.units.b?.status).toBe('skipped')
    expect(run?.units.b?.error).toBe(tokenBudgetReason)
  })

  it('最后一个单元跨预算：等待异步 usage 刷新完成后仍必须 deadline', async () => {
    const original = C()
    setAppConstants({ ...original, pipeline: { ...original.pipeline, budget: { maxTokens: 10 } } })
    // 第二次刷新对应最后一个单元的结算：让刷新 Promise 延迟到 workflow 已正常收口之后。
    usageRead.deferCall = 2
    try {
      runUnitMock.mockImplementation(async ({ unit }: { unit: { key: string } }) => {
        if (unit.key === 'b') usageSummary.input = 10
        return outcome('completed', unit.key)
      })
      const handle = start()
      await vi.waitFor(() => {
        expect(runUnitMock).toHaveBeenCalledTimes(2)
        expect(usageRead.calls).toBe(2)
      })
      await new Promise<void>(resolve => setTimeout(resolve, 20))
      usageRead.release?.()
      await handle.settled()
      const run = await readRun(cwd, 'n1', 'r1')
      expect(run?.status).toBe('deadline')
      expect(run?.terminalReason).toContain('token 消耗 10')
      expect(run?.units.a?.status).toBe('completed')
      expect(run?.units.b?.status).toBe('completed')
      expect(run?.stats.tokens.input).toBe(10)
    } finally {
      usageRead.release?.()
      setAppConstants(original)
    }
  })

  it('恢复时 token 预算已耗尽：起跑即 deadline，不再消耗模型调用', async () => {
    const original = C()
    usageSummary.input = 6
    usageSummary.output = 4
    setAppConstants({ ...original, pipeline: { ...original.pipeline, budget: { maxTokens: 10 } } })
    try {
      const handle = await startResumedPending(0)
      await handle.settled()
      const run = await readRun(cwd, 'n1', 'r1')
      expect(run?.status).toBe('deadline')
      expect(run?.terminalReason).toBe('token 消耗 10 达到上限 10')
      expect(run?.stats.tokens).toEqual({ input: 6, output: 4, cacheRead: 0 })
      expect(run?.units.a?.status).toBe('skipped')
      expect(run?.units.b?.status).toBe('skipped')
      expect(runUnitMock).not.toHaveBeenCalled()
    } finally {
      setAppConstants(original)
    }
  })

  it('超长 activeMs 不触发 deadline：运行继续完成并保留统计', async () => {
    const original = C()
    const longActiveMs = 24 * 60 * 60 * 1000
    setAppConstants({ ...original, pipeline: { ...original.pipeline, budget: { maxTokens: 0 } } })
    try {
      runUnitMock.mockImplementation(async ({ unit }: { unit: { key: string } }) => outcome('completed', unit.key))
      const handle = await startResumedPending(longActiveMs)
      await handle.settled()
      const run = await readRun(cwd, 'n1', 'r1')
      expect(run?.status).toBe('completed')
      expect(run?.terminalReason).toBeUndefined()
      expect(run?.activeMs).toBeGreaterThanOrEqual(longActiveMs)
      expect(run?.units.a?.status).toBe('completed')
      expect(run?.units.b?.status).toBe('completed')
      expect(runUnitMock).toHaveBeenCalledTimes(2)
      expect(deadlineProbe.tokens).toBe(0)
    } finally {
      setAppConstants(original)
    }
  })

  it('网络中断自动暂停并到点自动恢复（attempt+1 续跑至完成）', async () => {
    const original = C()
    setAppConstants({ ...original, pipeline: { ...original.pipeline, networkRetryBackoffMs: [20] } })
    try {
      let calls = 0
      runUnitMock.mockImplementation(async ({ unit }: { unit: { key: string } }) => {
        calls += 1
        if (unit.key === 'a' && calls === 1) {
          return {
            ...outcome('interrupted', 'a'),
            infraKind: 'network',
            result: { key: 'a', status: 'interrupted', label: 'a', agentId: 'writer', blockPath: ['a'], error: '网络中断（测试）' },
          }
        }
        return outcome('completed', unit.key)
      })
      const handle = start()
      await handle.settled()
      const paused = await readRun(cwd, 'n1', 'r1')
      expect(paused?.status).toBe('paused')
      expect(paused?.pauseReason).toBe('network')
      expect(paused?.retryAt).toBeTruthy()
      // 引擎内排定的自动恢复定时器到点：复核磁盘状态后经 command-bus 的 resumePipeline 起第二轮
      await vi.waitFor(async () => {
        const run = await readRun(cwd, 'n1', 'r1')
        expect(run?.status).toBe('completed')
      }, { timeout: 10_000 })
      await resumeBehavior.handles.at(-1)?.settled()
      const final = await readRun(cwd, 'n1', 'r1')
      expect(final?.attempt).toBe(2)
      expect(final?.resumeCount).toBe(1)
      expect(final?.units.a?.status).toBe('completed')
      expect(final?.units.b?.status).toBe('completed')
    } finally {
      setAppConstants(original)
    }
  })

  it('自动恢复尝试失败：按下一档退避重排后恢复成功，恢复预算不因失败吞掉', async () => {
    const original = C()
    // 两档退避：首拍恢复抛错 → failures=1 重排第二档 → 第二拍成功
    setAppConstants({ ...original, pipeline: { ...original.pipeline, networkRetryBackoffMs: [20, 20] } })
    resumeBehavior.failOnce = true
    try {
      let calls = 0
      runUnitMock.mockImplementation(async ({ unit }: { unit: { key: string } }) => {
        calls += 1
        if (unit.key === 'a' && calls === 1) {
          return {
            ...outcome('interrupted', 'a'),
            infraKind: 'network',
            result: { key: 'a', status: 'interrupted', label: 'a', agentId: 'writer', blockPath: ['a'], error: '网络中断（测试）' },
          }
        }
        return outcome('completed', unit.key)
      })
      const handle = start()
      await handle.settled()
      expect((await readRun(cwd, 'n1', 'r1'))?.status).toBe('paused')
      await vi.waitFor(async () => {
        const run = await readRun(cwd, 'n1', 'r1')
        expect(run?.status, JSON.stringify(run)).toBe('completed')
      }, { timeout: 10_000 })
      // 自动续跑没有外部 handle：等真实引擎 settled（含摘要/租约/启动锁释放）后再收尾，
      // 否则 afterEach 删除临时目录会和续跑收尾写盘在 Windows 上撞出 ENOTEMPTY
      await resumeBehavior.handles.at(-1)?.settled()
      const final = await readRun(cwd, 'n1', 'r1')
      expect(final?.attempt).toBe(2)
      expect(final?.resumeCount).toBe(1)
      expect(final?.units.a?.status).toBe('completed')
    } finally {
      resumeBehavior.failOnce = false
      setAppConstants(original)
    }
  })

  it('自动恢复退避表走完：停止自动重排，运行保持 paused 等待手动继续或下次启动扫描', async () => {
    const original = C()
    // 单档退避：首拍恢复失败即耗尽退避表，不得无限轮询也不得误标终态
    setAppConstants({ ...original, pipeline: { ...original.pipeline, networkRetryBackoffMs: [20] } })
    resumeBehavior.failOnce = true
    try {
      runUnitMock.mockImplementation(async ({ unit }: { unit: { key: string } }) => {
        if (unit.key === 'a') {
          return {
            ...outcome('interrupted', 'a'),
            infraKind: 'network',
            result: { key: 'a', status: 'interrupted', label: 'a', agentId: 'writer', blockPath: ['a'], error: '网络中断（测试）' },
          }
        }
        return outcome('completed', unit.key)
      })
      const handle = start()
      await handle.settled()
      expect((await readRun(cwd, 'n1', 'r1'))?.status).toBe('paused')
      // 首拍恢复失败 → 退避表耗尽：清空 retryAt 并持久化失败档位，重启扫描不得复活
      // 用 waitFor 而非固定睡眠：失败重排要落事件日志/摘要，Windows 并发写盘时固定 150ms 可能不够
      await vi.waitFor(async () => {
        const current = await readRun(cwd, 'n1', 'r1')
        expect(current?.retryAt).toBeUndefined()
        expect((current as PipelineRun & { networkResumeFailures?: number }).networkResumeFailures).toBe(1)
      }, { timeout: 5000 })
      const run = await readRun(cwd, 'n1', 'r1')
      expect(run?.status).toBe('paused')
      expect(run?.attempt).toBe(1)
    } finally {
      resumeBehavior.failOnce = false
      setAppConstants(original)
    }
  })

  it('编排栈静默停止（非 error 停止原因）：零单元执行按引擎故障 failed，残留单元 interrupted', async () => {
    workflowLaunch.mode = 'stall'
    runUnitMock.mockImplementation(async () => {
      throw new Error('不应起跑任何单元')
    })
    const handle = start()
    await handle.settled()
    const run = await readRun(cwd, 'n1', 'r1')
    expect(runUnitMock).not.toHaveBeenCalled()
    expect(run?.status).toBe('failed')
    expect(run?.units.a?.status).toBe('interrupted')
    expect(run?.units.b?.status).toBe('interrupted')
    expect(run?.terminalReason).toContain('编排未完成')
  })

  it('provider/workflow/dispose 不响应取消：有界收口并忽略迟到结算', async () => {
    const original = C()
    setAppConstants({ ...original, pipeline: { ...original.pipeline, runtime: { ...original.pipeline.runtime, abortDrainMs: 20 } } })
    workflowLaunch.mode = 'hang'
    workflowDispose.hang = true
    let release: ((value: ReturnType<typeof outcome>) => void) | undefined
    runUnitMock.mockImplementation(() => new Promise<ReturnType<typeof outcome>>(resolve => { release = resolve }))
    const unregisterBackgroundCwd = vi.fn()
    const manager = {
      registerBackgroundCwd: vi.fn(),
      unregisterBackgroundCwd,
      getWebContents: () => undefined,
    } as never
    let lockHeld = false
    try {
      expect(acquirePipelineStartLock(cwd, 'r1')).toBe(true)
      lockHeld = true
      const handle = Engine.begin({
        windowManager: manager, cwd, novelId: 'n1', agentDir: join(cwd, '.inkmind'), runId: 'r1', pipelineId: 'p1', pipelineName: '测试',
        compiled: { plan: plan() }, params: {},
      })
      void handle.settled().finally(() => {
        releasePipelineStartLock(cwd, 'r1')
        lockHeld = false
      })
      await vi.waitFor(() => expect(runUnitMock).toHaveBeenCalledTimes(1))
      handle.abort()
      await handle.settled()
      expect(unregisterBackgroundCwd).toHaveBeenCalledWith('n1')
      expect(Engine.active.size).toBe(0)
      await expect(stat(join(cwd, '.inkmind', C().paths.pipelineRunsDir, 'r1', 'lease.json'))).rejects.toThrow()
      await vi.waitFor(async () => {
        await expect(stat(join(cwd, '.inkmind', C().paths.pipelineRunsDir, '.start.lock'))).rejects.toThrow()
      })
      const settled = await readRun(cwd, 'n1', 'r1')
      expect(settled?.status).toBe('aborted')
      expect(settled?.units.a?.status).toBe('interrupted')

      release?.(outcome('completed', 'a'))
      await new Promise<void>(resolve => setTimeout(resolve, 30))
      const afterLate = await readRun(cwd, 'n1', 'r1')
      expect(afterLate?.status).toBe('aborted')
      expect(afterLate?.units.a?.status).toBe('interrupted')
      const events = await readEvents(cwd, 'r1')
      expect(events.filter(event => event.type === 'unit-settled' && event.unitKey === 'a')).toHaveLength(1)
    } finally {
      release?.(outcome('completed', 'a'))
      if (lockHeld) releasePipelineStartLock(cwd, 'r1')
      workflowDispose.hang = false
      setAppConstants(original)
    }
  }, 3_000)

  it('中止已发出后暂停不再受理（中止优先于暂停）', async () => {
    runUnitMock.mockImplementation(async ({ unit, signal }: { unit: { key: string }; signal: AbortSignal }) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      return outcome('interrupted', unit.key)
    })
    const handle = start()
    await vi.waitFor(() => expect(runUnitMock).toHaveBeenCalled())
    handle.abort()
    await expect(handle.pause('graceful')).resolves.toBe(false)
    await handle.settled()
    expect((await readRun(cwd, 'n1', 'r1'))?.status).toBe('aborted')
  })

  it('起跑窗口内的暂停：预登记意图，首拍收口 paused，不跑任何单元', async () => {
    runUnitMock.mockImplementation(async () => {
      throw new Error('不应起跑任何单元')
    })
    const handle = start()
    // start() 返回时 execute 还排在 setImmediate 下一拍：此刻 run 尚未建立，走预登记路径
    await expect(handle.pause('graceful')).resolves.toBe(true)
    await handle.settled()
    const run = await readRun(cwd, 'n1', 'r1')
    expect(run?.status).toBe('paused')
    expect(run?.pauseReason).toBe('user')
    expect(runUnitMock).not.toHaveBeenCalled()
  })
})
