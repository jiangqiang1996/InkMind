// 流水线命令总线：三个入口共用的启动/暂停/继续/中止裁决
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CompiledPlan } from '../../../src/main/pipeline/compile.js'
import type { AuthoringState } from '../../../src/main/pipeline/records.js'
import type { PipelineDefinition, PipelineRun, PipelineUnitPlanSet, PipelineUnitResult } from '../../../src/shared/types/pipeline.js'

const state = vi.hoisted(() => ({
  active: false,
  handle: undefined as { status: () => string; abort: () => void; pause: (mode: string) => Promise<boolean>; settled: () => Promise<void>; runId: string } | undefined,
  paused: false,
  abortCalls: 0,
  begin: [] as Array<Record<string, unknown>>,
  resume: [] as Array<Record<string, unknown>>,
  abortedPaused: false,
  liveLease: false,
  controlWrite: true,
  controls: [] as Array<{ cwd: string; runId: string; action: string; mode?: string }>,
  startLock: true,
  beginThrows: false,
  resumeThrows: false,
  releases: [] as string[],
  leases: [] as Array<[string, string]>,
  callOrder: [] as string[],
  run: null as PipelineRun | null,
  live: null as PipelineRun | null,
  plan: { units: [], edges: [], warnings: [], estimate: { unitCount: 0, modelCallEstimate: 0, chapters: [] } } as PipelineUnitPlanSet | null,
  authoring: null as AuthoringState | null,
  importRunning: false,
  importChecks: 0,
  importBusyAt: 0,
  pausedChecks: 0,
  pausedAt: 0,
  leaseAt: 0,
}))

vi.mock('../../../src/main/pipeline/run-registry.js', () => ({
  hasActiveRun: () => state.active,
  activeRunHandle: () => state.handle,
}))
vi.mock('../../../src/main/pipeline/records.js', () => ({
  hasPausedRun: async () => {
    state.pausedChecks += 1
    return state.paused || state.pausedAt === state.pausedChecks
  },
  hasForeignLiveLease: async () => false,
  isRunLeaseLive: () => state.liveLease,
  abortPausedRun: async () => { state.abortCalls += 1; return state.abortedPaused },
  readRun: async () => { state.callOrder.push('readRun'); return state.run },
  readAuthoringState: async () => state.authoring,
  readPlanSnapshot: async () => state.plan,
  startRunLease: (_cwd: string, runId: string) => { state.callOrder.push('lease'); state.leaseAt = Date.now(); state.leases.push(['start', runId]) },
  endRunLease: (_cwd: string, runId: string) => { state.leases.push(['end', runId]) },
}))
vi.mock('../../../src/main/pipeline/control.js', () => ({
  requestPipelineControl: (cwd: string, runId: string, action: string, mode?: string) => {
    state.controls.push({ cwd, runId, action, ...(mode ? { mode } : {}) })
    return state.controlWrite
  },
}))
vi.mock('../../../src/main/pipeline/start-lock.js', () => ({
  acquirePipelineStartLock: () => state.startLock,
  releasePipelineStartLock: (_cwd: string, runId: string) => { state.releases.push(runId) },
}))
vi.mock('../../../src/main/pipeline/engine.js', () => ({
  cancelPipelineAutoResume: () => undefined,
  Engine: {
    begin: (input: Record<string, unknown>) => {
      state.begin.push(input)
      if (state.beginThrows) throw new Error('起跑失败')
      return { runId: input.runId, abort: () => undefined, pause: async () => true, status: () => 'running', settled: async () => undefined }
    },
    resume: (input: Record<string, unknown>) => {
      state.resume.push(input)
      if (state.resumeThrows) throw new Error('恢复失败')
      return { runId: input.runId, abort: () => undefined, pause: async () => true, status: () => 'running', settled: async () => undefined }
    },
    liveRun: () => state.live,
  },
}))
vi.mock('../../../src/main/logger.js', () => ({ writeLog: vi.fn() }))
vi.mock('../../../src/main/agent/import-staging.js', () => ({
  isImportRunning: () => state.importRunning,
  isImportBusy: async () => {
    state.importChecks += 1
    return state.importRunning || state.importBusyAt === state.importChecks
  },
}))

const { abortPipeline, ensurePipelineStartAllowed, pausePipeline, resumePipeline, startPipeline } = await import('../../../src/main/pipeline/command-bus.js')

const context = { windowManager: {} as never, cwd: '/ws/n1', novelId: 'n1', agentDir: '/ws/.inkmind' }
const compiled = {
  plan: { units: [{ key: 'a' }, { key: 'b' }], edges: [], warnings: [], estimate: { unitCount: 2, modelCallEstimate: 2, chapters: [] } },
} as unknown as CompiledPlan
const authoringDefinition = {
  id: 'p-authoring',
  novelId: 'n1',
  name: '自动创作',
  blocks: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  authoring: {
    version: 1,
    mode: 'continuous',
    assessmentBlockId: 'assessment',
    assessmentAgentId: 'reviewer',
    completionBlockId: 'completion',
    completionAgentId: 'reviewer',
    stages: [{ phase: 'body', blockIds: ['body'], batchSize: 1 }],
    maxGenerations: 5,
    noProgressLimit: 2,
  },
} as PipelineDefinition

beforeEach(() => {
  state.active = false
  state.handle = undefined
  state.paused = false
  state.begin = []
  state.resume = []
  state.abortedPaused = false
  state.abortCalls = 0
  state.run = null
  state.authoring = null
  state.plan = { units: [], edges: [], warnings: [], estimate: { unitCount: 0, modelCallEstimate: 0, chapters: [] } }
  state.importRunning = false
  state.importChecks = 0
  state.importBusyAt = 0
  state.pausedChecks = 0
  state.pausedAt = 0
  state.leaseAt = 0
  state.live = null
  state.liveLease = false
  state.controlWrite = true
  state.controls = []
  state.startLock = true
  state.beginThrows = false
  state.resumeThrows = false
  state.releases = []
  state.leases = []
  state.callOrder = []
})

describe('command-bus', () => {
  it('启动前置裁决：活动运行/暂停软锁', async () => {
    await expect(ensurePipelineStartAllowed('/ws/n1', 'n1')).resolves.toBeUndefined()
    state.active = true
    await expect(ensurePipelineStartAllowed('/ws/n1', 'n1')).rejects.toThrow('同时只允许一条')
    state.active = false
    state.paused = true
    await expect(ensurePipelineStartAllowed('/ws/n1', 'n1')).rejects.toThrow('暂停中的运行')
  })

  it('导入进行中：启动与恢复都拒绝，不碰起跑锁与引擎', async () => {
    state.importRunning = true
    await expect(ensurePipelineStartAllowed('/ws/n1', 'n1')).rejects.toThrow('正在导入')
    await expect(startPipeline(context, {
      runId: 'r1', pipelineId: 'p1', pipelineName: '测试', compiled, params: {},
    })).rejects.toThrow('正在导入')
    state.run = { runId: 'r1', status: 'paused', pipelineId: 'p1', attempt: 2 } as PipelineRun
    await expect(resumePipeline(context, 'r1')).rejects.toThrow('正在导入')
    expect(state.begin).toHaveLength(0)
    expect(state.resume).toHaveLength(0)
  })

  it('取得启动锁后复检导入态，锁内才发现导入则释放锁且不起跑', async () => {
    state.importBusyAt = 2
    await expect(startPipeline(context, {
      runId: 'r1', pipelineId: 'p1', pipelineName: '测试', compiled, params: {},
    })).rejects.toThrow('正在导入')
    expect(state.releases).toEqual(['r1'])
    expect(state.begin).toHaveLength(0)
  })

  it('取得启动锁后复检暂停软锁：锁内出现暂停运行则释放锁且不起跑', async () => {
    state.pausedAt = 2
    await expect(startPipeline(context, {
      runId: 'r1', pipelineId: 'p1', pipelineName: '测试', compiled, params: {},
    })).rejects.toThrow('暂停中的运行')
    expect(state.releases).toEqual(['r1'])
    expect(state.begin).toHaveLength(0)
  })

  it('继续取得启动锁后复检导入态：锁内才发现导入则释放锁且不写租约', async () => {
    state.run = { runId: 'r1', status: 'paused', pipelineId: 'p1', attempt: 2 } as PipelineRun
    state.plan = { units: [], edges: [], warnings: [], estimate: { unitCount: 0, modelCallEstimate: 0, chapters: [] } }
    state.importBusyAt = 2
    await expect(resumePipeline(context, 'r1')).rejects.toThrow('正在导入')
    expect(state.releases).toEqual(['r1'])
    expect(state.leases).toEqual([])
    expect(state.resume).toHaveLength(0)
  })

  it('启动返回权威单元键与句柄', async () => {
    const result = await startPipeline(context, {
      runId: 'r1', pipelineId: 'p1', pipelineName: '测试', compiled, params: {},
    })
    expect(result.runId).toBe('r1')
    expect(result.unitKeys).toEqual(['a', 'b'])
    expect(result.handle).toBeTruthy()
    expect(state.begin[0]).toMatchObject({ novelId: 'n1', runId: 'r1', pipelineId: 'p1' })
    // 控制时效下限 = 锁获取时刻：起跑窗口内写入的控制意图属于本次起跑
    expect(state.begin[0]!.controlSinceMs).toEqual(expect.any(Number))
  })

  it('启动自动创作时把作者定义交给引擎，空启动计划返回空 unitKeys', async () => {
    const emptyCompiled = { plan: { units: [], edges: [], warnings: [], estimate: { unitCount: 0, modelCallEstimate: 0, chapters: [] } } } as CompiledPlan
    const result = await startPipeline(context, {
      runId: 'r1', pipelineId: 'p1', pipelineName: '自动创作', compiled: emptyCompiled, params: {}, authoringDefinition,
    })
    expect(state.begin[0]).toMatchObject({ authoringDefinition, compiled: emptyCompiled, runId: 'r1' })
    expect(result.unitKeys).toEqual([])
    expect(result.handle).toBeTruthy()
  })

  it('持续创作重试把来源单元与代次历史一起交给引擎', async () => {
    const reuseAuthoring: AuthoringState = {
      generation: 2,
      definition: authoringDefinition as AuthoringState['definition'],
      currentPlan: compiled.plan,
      history: [],
      priorAssessment: { storyComplete: false },
      noProgressCount: 0,
      selectedStages: ['body'],
      batchIndex: 1,
      inventoryHash: 'h1',
      completionRequested: false,
      completionVerificationPending: false,
    }
    const reuseFrom: Record<string, PipelineUnitResult> = { a: { key: 'a', status: 'completed', label: 'a', agentId: 'writer', blockPath: ['a'] } }
    await startPipeline(context, {
      runId: 'r2', pipelineId: 'p-authoring', pipelineName: '自动创作', compiled, params: {}, authoringDefinition, reuseFrom, reuseAuthoring,
    })
    expect(state.begin[0]).toMatchObject({ reuseFrom, reuseAuthoring })
  })

  it('启动锁被其它进程持有时拒绝，且不进入 Engine.begin', async () => {
    state.startLock = false
    await expect(startPipeline(context, {
      runId: 'r1', pipelineId: 'p1', pipelineName: '测试', compiled, params: {},
    })).rejects.toThrow('其它进程')
    expect(state.begin).toHaveLength(0)
  })

  it('Engine.begin 抛错时释放启动锁', async () => {
    state.beginThrows = true
    await expect(startPipeline(context, {
      runId: 'r1', pipelineId: 'p1', pipelineName: '测试', compiled, params: {},
    })).rejects.toThrow('起跑失败')
    expect(state.releases).toEqual(['r1'])
  })

  it('暂停无句柄 false，有句柄把模式交给句柄，跨进程租约投递控制文件', async () => {
    expect(await pausePipeline('/ws/n1', 'n1', 'r1', 'force')).toBe(false)
    const pause = vi.fn(async () => false)
    state.handle = { runId: 'r1', status: () => 'running', abort: () => undefined, pause, settled: async () => undefined }
    expect(await pausePipeline('/ws/n1', 'n1', 'r1', 'force')).toBe(false)
    pause.mockResolvedValue(true)
    expect(await pausePipeline('/ws/n1', 'n1', 'r1', 'force')).toBe(true)
    expect(pause).toHaveBeenCalledWith('force')
    state.handle = undefined
    state.liveLease = true
    expect(await pausePipeline('/ws/n1', 'n1', 'r1', 'graceful')).toBe(true)
    expect(state.controls.at(-1)).toEqual({ cwd: '/ws/n1', runId: 'r1', action: 'pause', mode: 'graceful' })
  })

  it('中止活动运行/暂停记录', async () => {
    let aborted = false
    state.handle = { runId: 'r1', status: () => 'running', abort: () => { aborted = true }, pause: async () => true, settled: async () => undefined }
    expect(await abortPipeline('/ws/n1', 'n1', 'r1')).toBe(true)
    expect(aborted).toBe(true)
    // 引擎自己收口（终态非 paused）时不重复记账
    expect(state.abortCalls).toBe(0)
    state.handle = undefined
    state.abortedPaused = true
    expect(await abortPipeline('/ws/n1', 'n1', 'r1')).toBe(true)
    state.abortedPaused = false
    expect(await abortPipeline('/ws/n1', 'n1', 'r1')).toBe(false)
    state.liveLease = true
    expect(await abortPipeline('/ws/n1', 'n1', 'r1')).toBe(true)
    expect(state.controls.at(-1)).toEqual({ cwd: '/ws/n1', runId: 'r1', action: 'abort' })
  })

  it('中止与暂停竞态：暂停先收口时补记中止，不把运行留在暂停软锁里', async () => {
    // 引擎在 abort 信号到达前已按暂停收口：settled 后状态是 paused，必须补 abortPausedRun
    let status = 'running'
    state.abortedPaused = true
    state.handle = {
      runId: 'r1',
      status: () => status,
      abort: () => { status = 'paused' },
      pause: async () => true,
      settled: async () => undefined,
    }
    expect(await abortPipeline('/ws/n1', 'n1', 'r1')).toBe(true)
    expect(state.abortCalls).toBe(1)
  })

  it('继续：非暂停 null，缺计划抛错，暂停则恢复同一 runId', async () => {
    expect(await resumePipeline(context, 'r1')).toBeNull()
    state.run = { runId: 'r1', status: 'paused', pipelineId: 'p1', attempt: 2 } as PipelineRun
    state.plan = null as never
    await expect(resumePipeline(context, 'r1')).rejects.toThrow('快照缺失')
    state.plan = { units: [], edges: [], warnings: [], estimate: { unitCount: 0, modelCallEstimate: 0, chapters: [] } }
    const handle = await resumePipeline(context, 'r1')
    expect(handle).toBeTruthy()
    expect(state.resume[0]).toMatchObject({ runId: 'r1', pipelineId: 'p1', existingRun: state.run })
  })

  it('恢复自动创作时以持久化状态覆盖当前计划和作者定义', async () => {
    state.run = { runId: 'r1', status: 'paused', pipelineId: 'p1', attempt: 2 } as PipelineRun
    const currentPlan = { ...compiled.plan, units: [{ key: 'g2::body' }] } as CompiledPlan['plan']
    state.authoring = {
      generation: 2,
      definition: authoringDefinition as AuthoringState['definition'],
      currentPlan,
      history: [],
      noProgressCount: 0,
      selectedStages: ['body'],
      batchIndex: 1,
      inventoryHash: 'h1',
      completionRequested: false,
      completionVerificationPending: false,
    }
    state.plan = compiled.plan
    await expect(resumePipeline(context, 'r1')).resolves.toBeTruthy()
    expect(state.resume[0]).toMatchObject({
      runId: 'r1',
      compiled: { plan: currentPlan },
      authoringDefinition,
      existingRun: state.run,
    })
  })

  it('恢复时 Engine.resume 抛错释放启动锁；非暂停运行释放后返回 null', async () => {
    state.run = { runId: 'r1', status: 'paused', pipelineId: 'p1', attempt: 2 } as PipelineRun
    state.resumeThrows = true
    await expect(resumePipeline(context, 'r1')).rejects.toThrow('恢复失败')
    expect(state.releases).toEqual(['r1'])
    // 让位路径必须撤掉租约先行写入的运行租约（残留租约无害但留痕面要干净）
    expect(state.leases).toEqual([['start', 'r1'], ['end', 'r1']])
    state.resumeThrows = false
    state.run = { runId: 'r1', status: 'completed', pipelineId: 'p1', attempt: 2 } as PipelineRun
    expect(await resumePipeline(context, 'r1')).toBeNull()
    expect(state.releases).toEqual(['r1', 'r1'])
    expect(state.leases).toEqual([['start', 'r1'], ['end', 'r1'], ['start', 'r1'], ['end', 'r1']])
  })

  it('恢复租约先于锁内读盘：租约先行让恢复器在重放窗口看到活租约，不误回收启动锁', async () => {
    // recoverInterruptedRuns 以「租约死 ⇒ 锁持有者已崩溃」判定崩溃残留并回收启动锁：
    // 恢复路径取得锁后、Engine.init 起租约前有一段锁内慢步骤（readRun 事件重放等），
    // 租约必须先行落盘，否则这段窗口里恢复器会删掉活续跑刚取得的锁
    state.run = { runId: 'r1', status: 'paused', pipelineId: 'p1', attempt: 2 } as PipelineRun
    const handle = await resumePipeline(context, 'r1')
    expect(handle).toBeTruthy()
    expect(state.callOrder).toEqual(['lease', 'readRun'])
    // 恢复窗口内写入的控制意图属于本次恢复：锁获取时刻传给引擎作控制时效下限
    expect(state.resume[0]!.controlSinceMs).toEqual(expect.any(Number))
    expect(state.resume[0]!.controlSinceMs).toBeLessThanOrEqual(state.leaseAt)
  })

})
