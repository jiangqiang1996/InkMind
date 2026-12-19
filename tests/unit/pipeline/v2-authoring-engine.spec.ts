import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  PipelineAuthoringDefinition,
  PipelineAuthoringPhase,
  PipelineRun,
  PipelineUnitPlan,
  PipelineUnitPlanSet,
  PipelineUnitResult,
} from '../../../src/shared/types/pipeline.js'
import { C } from '../../../src/shared/app-config.js'

const runUnitMock = vi.hoisted(() => vi.fn())
const plannerMock = vi.hoisted(() => ({
  prepare: vi.fn(),
  inventory: vi.fn(),
  parse: vi.fn(),
}))
const workflowBatches = vi.hoisted(() => [] as string[][])
const workflowRequests = vi.hoisted(() => [] as Array<{ maxTotalAgents?: number }>)
const workflowStall = vi.hoisted(() => ({ flag: false }))

const driverSession = {
  nativeAgent: { id: 'driver' },
  flush: async () => undefined,
  dispose: async () => undefined,
  abort: () => undefined,
}
let registered: { start: (request: { prompt: Array<{ type: 'text'; text: string }>; signal: AbortSignal }) => Promise<{ result: Promise<unknown> }> } | undefined
const workflowEngine = {
  start: (request: { script: string; signal: AbortSignal; maxTotalAgents?: number }) => {
    workflowRequests.push({ maxTotalAgents: request.maxTotalAgents })
    if (workflowStall.flag) {
      return {
        id: 'w1',
        result: Promise.resolve({ stopReason: 'stalled' }),
        cancel: () => undefined,
        dispose: async () => undefined,
      }
    }
    const keys = [...request.script.matchAll(/\\"k\\":\\"([^\\"]+)\\"/g)].map(match => match[1]!)
    workflowBatches.push(keys)
    const local = new AbortController()
    const onAbort = (): void => local.abort()
    request.signal.addEventListener('abort', onAbort, { once: true })
    const runKey = async (key: string): Promise<void> => {
      const sub = await registered!.start({ prompt: [{ type: 'text', text: JSON.stringify({ k: key }) }], signal: local.signal })
      await sub.result
    }
    const result = (async () => {
      for (const key of keys) {
        if (local.signal.aborted) return { stopReason: 'cancelled' }
        await runKey(key)
      }
      return local.signal.aborted ? { stopReason: 'cancelled' } : { stopReason: 'completed' }
    })()
    return { id: 'w1', result, cancel: () => local.abort(), dispose: async () => undefined }
  },
}
const runtime = {
  ctx: {
    get: (name: string) => name === 'workflowEngine' ? workflowEngine : name === 'subagents' ? subagents : undefined,
    on: () => () => undefined,
  },
}
const subagents = {
  registerProvider: (provider: unknown) => { registered = provider as typeof registered; return () => undefined },
}

vi.mock('../../../src/main/agent/dsh-runtime-loader.js', () => ({
  loadDshRuntime: async () => ({
    peekDshRuntime: () => runtime,
    getDshRuntime: async () => runtime,
    createDshSession: async () => driverSession,
    prunePersistedSession: async () => undefined,
  }),
}))
vi.mock('../../../src/main/usage/usage-ledger.js', () => ({
  reduceUsageBySessionPrefix: async () => ({ input: 0, output: 0, cacheRead: 0 }),
}))
vi.mock('../../../src/main/pipeline/unit-runner.js', () => ({ runUnit: runUnitMock }))
vi.mock('../../../src/main/pipeline/command-bus.js', () => ({ resumePipeline: vi.fn() }))

const { Engine } = await import('../../../src/main/pipeline/engine.js')
const { flushEvents, readAuthoringState, readRun } = await import('../../../src/main/pipeline/records.js')

const definition = (overrides: { maxGenerations?: number; noProgressLimit?: number } = {}): PipelineAuthoringDefinition => ({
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
    maxGenerations: overrides.maxGenerations ?? 5,
    noProgressLimit: overrides.noProgressLimit ?? 2,
  },
})

const unitPlan = (key: string, readonly = false): PipelineUnitPlan => {
  const authoringReceipt = key.endsWith('::assessment') ? 'assessment' as const : key.endsWith('::completion') ? 'completion' as const : undefined
  return {
    key,
    blockPath: [key],
    task: {
      kind: 'task',
      id: key,
      goal: key,
      agentId: readonly ? 'reviewer' : 'writer',
      ...(readonly ? { mode: 'readonly' as const } : {}),
    },
    agentId: readonly ? 'reviewer' : 'writer',
    reads: [],
    inputs: [],
    acceptance: { hard: [], style: [], maxQualityRepairs: 1 },
    fingerprint: `fp-${key}`,
    writes: [],
    ...(readonly ? { readonly: true } : {}),
    ...(authoringReceipt ? { authoringReceipt } : {}),
  }
}

const generationPlan = (units: PipelineUnitPlan[]): PipelineUnitPlanSet => ({
  units,
  edges: units.slice(1).map((unit, index) => [units[index]!.key, unit.key] as [string, string]),
  warnings: [],
  estimate: { unitCount: units.length, modelCallEstimate: units.length, chapters: [] },
})

const prepared = (
  units: PipelineUnitPlan[],
  options: { selectedStages?: PipelineAuthoringPhase[]; batchIndex?: number; inventoryHash?: string; completionRequested?: boolean } = {},
) => ({
  plan: generationPlan(units),
  selectedStages: options.selectedStages ?? ['body'],
  batchIndex: options.batchIndex ?? 0,
  inventoryHash: options.inventoryHash ?? 'initial',
  completionRequested: options.completionRequested ?? false,
})

const outcome = (unit: PipelineUnitPlan, output = unit.key): { status: string; modelCalls: number; repairRounds: number; result: PipelineUnitResult } => ({
  status: 'completed',
  modelCalls: 1,
  repairRounds: 0,
  result: {
    key: unit.key,
    status: 'completed',
    label: unit.key,
    agentId: unit.agentId,
    blockPath: unit.blockPath,
    output,
  },
})

let cwd: string
const windowManager = {
  registerBackgroundCwd: () => undefined,
  unregisterBackgroundCwd: () => undefined,
  getWebContents: () => undefined,
} as never

const startAuthoring = (
  authoringDefinition = definition(),
  existingRun?: PipelineRun,
  options: { runId?: string; reuseFrom?: Record<string, PipelineUnitResult>; reuseAuthoring?: PipelineRun['authoring'] } = {},
) => Engine.begin({
  windowManager,
  cwd,
  novelId: 'n1',
  agentDir: join(cwd, '.inkmind'),
  runId: options.runId ?? 'r1',
  pipelineId: 'p-authoring',
  pipelineName: '自动创作',
  compiled: { plan: generationPlan([]) },
  authoringDefinition,
  authoringPlanner: {
    prepareAuthoringGeneration: plannerMock.prepare,
    authoringInventoryHash: plannerMock.inventory,
    authoringUnitPrefix: (generation: number) => `g${generation}::`,
    parseAuthoringReceipt: plannerMock.parse,
  },
  params: {},
  ...(options.reuseFrom ? { reuseFrom: options.reuseFrom } : {}),
  ...(options.reuseAuthoring ? { reuseAuthoring: options.reuseAuthoring } : {}),
  ...(existingRun ? { existingRun } : {}),
})

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-authoring-engine-'))
  registered = undefined
  workflowBatches.length = 0
  workflowRequests.length = 0
  workflowStall.flag = false
  plannerMock.prepare.mockReset()
  plannerMock.inventory.mockReset()
  plannerMock.parse.mockReset()
  plannerMock.inventory.mockResolvedValue('initial')
  plannerMock.parse.mockImplementation(async (_cwd: string, result: PipelineUnitResult) => JSON.parse(result.output ?? 'null'))
  runUnitMock.mockReset()
  runUnitMock.mockImplementation(async ({ unit }: { unit: PipelineUnitPlan }) => outcome(unit))
})

afterEach(async () => {
  await flushEvents()
  await rm(cwd, { recursive: true, force: true })
})

describe('自动创作代次循环', () => {
  it('多代自动续跑：每代重新规划、key 隔离，完成回执经再次核验后收口', async () => {
    const assessment = { complete: false, next: 'body' }
    const completion = { complete: true }
    plannerMock.prepare
      .mockResolvedValueOnce(prepared([unitPlan('g1::outline'), unitPlan('g1::assessment', true)], { selectedStages: ['outline'] }))
      .mockResolvedValueOnce(prepared([unitPlan('g2::body'), unitPlan('g2::completion', true)], { selectedStages: ['body'], batchIndex: 1, inventoryHash: 'after-outline', completionRequested: true }))
      .mockResolvedValueOnce(prepared([unitPlan('g3::completion', true)], { selectedStages: ['review'], completionRequested: true }))
      .mockResolvedValueOnce(prepared([unitPlan('g4::completion', true)], { completionRequested: false }))
    plannerMock.inventory
      .mockResolvedValueOnce('after-outline')
      .mockResolvedValueOnce('after-body')
      .mockResolvedValue('after-review')
    runUnitMock.mockImplementation(async ({ unit }: { unit: PipelineUnitPlan }) => outcome(
      unit,
      unit.key === 'g1::assessment' ? JSON.stringify(assessment) : unit.key === 'g2::completion' || unit.key === 'g3::completion' ? JSON.stringify(completion) : unit.key,
    ))

    const handle = startAuthoring()
    await handle.settled()

    expect(workflowBatches).toEqual([
      ['g1::outline', 'g1::assessment'],
      ['g2::body', 'g2::completion'],
      ['g3::completion'],
    ])
    expect(plannerMock.prepare).toHaveBeenCalledTimes(4)
    expect(plannerMock.prepare.mock.calls[1]?.[4]).toEqual(assessment)
    expect(plannerMock.prepare.mock.calls[3]?.[5]).toEqual(completion)
    expect(workflowRequests.every(request => request.maxTotalAgents === C().dsh.workflow.maxTotalAgents)).toBe(true)
    const run = await readRun(cwd, 'n1', 'r1')
    expect(run?.status).toBe('completed')
    expect(Object.keys(run?.units ?? {}).sort()).toEqual(['g1::assessment', 'g1::outline', 'g2::body', 'g2::completion', 'g3::completion'])
    const state = await readAuthoringState(cwd, 'r1')
    expect(state?.generation).toBe(3)
    expect(state?.completionVerificationPending).toBe(false)
    expect(state?.history.map(item => item.generation)).toEqual([1, 2, 3])
    expect(state?.currentPlan.units).toEqual([])
  })

  it('项目首次读取即已完成：空计划直接收口且代次归零', async () => {
    plannerMock.prepare.mockResolvedValue({
      plan: generationPlan([]),
      selectedStages: [],
      batchIndex: 0,
      inventoryHash: 'complete',
      completionRequested: false,
    })

    const handle = startAuthoring()
    await handle.settled()

    expect(workflowBatches).toEqual([])
    expect(runUnitMock).not.toHaveBeenCalled()
    expect((await readRun(cwd, 'n1', 'r1'))?.status).toBe('completed')
    const state = await readAuthoringState(cwd, 'r1')
    expect(state?.generation).toBe(0)
    expect(state?.completionVerificationPending).toBe(false)
  })

  it('多阶段计划执行全部阶段，随后完成核验', async () => {
    plannerMock.prepare
      .mockResolvedValueOnce(prepared(
        [unitPlan('g1::characters'), unitPlan('g1::body'), unitPlan('g1::completion', true)],
        { selectedStages: ['characters', 'body'], completionRequested: true },
      ))
      .mockResolvedValueOnce(prepared([unitPlan('g2::completion', true)]))
    runUnitMock.mockImplementation(async ({ unit }: { unit: PipelineUnitPlan }) => outcome(
      unit,
      unit.authoringReceipt ? JSON.stringify({ complete: true }) : unit.key,
    ))

    const handle = startAuthoring()
    await handle.settled()

    expect(workflowBatches).toEqual([['g1::characters', 'g1::body', 'g1::completion']])
    expect((await readRun(cwd, 'n1', 'r1'))?.status).toBe('completed')
    expect((await readAuthoringState(cwd, 'r1'))?.history[0]?.selectedStages).toEqual(['characters', 'body'])
  })

  it('重试继承来源代次与回执，成功单元按指纹复用且失败单元重跑', async () => {
    const priorAssessment = { storyComplete: false }
    const priorCompletion = { complete: false, unresolved: ['第三章正文截断'] }
    const reuseAuthoring: NonNullable<PipelineRun['authoring']> = {
      generation: 2,
      definition: definition(),
      currentPlan: generationPlan([unitPlan('g2::done'), unitPlan('g2::failed')]),
      history: [{ generation: 1, plan: generationPlan([]), selectedStages: [], batchIndex: 0, inventoryHash: 'h0', noProgressCount: 0, settledAt: '2026-01-01T00:00:00.000Z' }],
      priorAssessment,
      priorCompletion,
      noProgressCount: 0,
      selectedStages: ['body'],
      batchIndex: 1,
      inventoryHash: 'h1',
      completionRequested: false,
      completionVerificationPending: false,
    }
    const done = unitPlan('g2::done')
    const failed = unitPlan('g2::failed')
    const reuseFrom = {
      [done.key]: { ...outcome(done).result, fingerprint: done.fingerprint },
      [failed.key]: { ...outcome(failed).result, status: 'failed' as const, fingerprint: failed.fingerprint },
    }
    plannerMock.prepare
      .mockResolvedValueOnce(prepared([done, failed, unitPlan('g2::completion', true)], { completionRequested: true }))
      .mockResolvedValueOnce(prepared([unitPlan('g3::completion', true)]))
    runUnitMock.mockImplementation(async ({ unit }: { unit: PipelineUnitPlan }) => outcome(
      unit,
      unit.authoringReceipt ? JSON.stringify({ complete: true }) : unit.key,
    ))

    const handle = startAuthoring(definition(), undefined, { runId: 'r2', reuseFrom, reuseAuthoring })
    await handle.settled()

    expect(plannerMock.prepare.mock.calls[0]?.slice(4)).toEqual([priorAssessment, priorCompletion, 2])
    expect(runUnitMock.mock.calls.map(([input]) => input.unit.key)).toEqual(['g2::failed', 'g2::completion'])
    expect(workflowBatches).toEqual([['g2::failed', 'g2::completion']])
    const run = await readRun(cwd, 'n1', 'r2')
    expect(run?.status).toBe('completed')
    expect(run?.units['g2::done']?.status).toBe('satisfied')
    expect((await readAuthoringState(cwd, 'r2'))?.history.map(item => item.generation)).toEqual([1, 2])
  })

  it('完成核验后的再次确认期间暂停，恢复后不重跑已核验单元', async () => {
    let releaseVerification: ((value: ReturnType<typeof prepared>) => void) | undefined
    plannerMock.prepare
      .mockResolvedValueOnce(prepared([unitPlan('g1::completion', true)], { completionRequested: true }))
      .mockImplementationOnce(() => new Promise<ReturnType<typeof prepared>>(resolve => { releaseVerification = resolve }))
      .mockResolvedValueOnce(prepared([]))
    runUnitMock.mockImplementation(async ({ unit }: { unit: PipelineUnitPlan }) => outcome(unit, JSON.stringify({ complete: true })))

    const first = startAuthoring()
    await vi.waitFor(() => expect(plannerMock.prepare).toHaveBeenCalledTimes(2), { timeout: 5_000 })
    await expect(first.pause('graceful')).resolves.toBe(true)
    releaseVerification!(prepared([unitPlan('g2::completion', true)]))
    await first.settled()
    const paused = await readRun(cwd, 'n1', 'r1')
    expect(paused?.status).toBe('paused')

    const resumed = Engine.resume({
      windowManager,
      cwd,
      novelId: 'n1',
      agentDir: join(cwd, '.inkmind'),
      runId: 'r1',
      pipelineId: 'p-authoring',
      pipelineName: '自动创作',
      compiled: { plan: generationPlan([]) },
      authoringPlanner: {
        prepareAuthoringGeneration: plannerMock.prepare,
        authoringInventoryHash: plannerMock.inventory,
        authoringUnitPrefix: (generation: number) => `g${generation}::`,
        parseAuthoringReceipt: plannerMock.parse,
      },
      params: {},
      existingRun: paused!,
    })
    await resumed.settled()

    expect(runUnitMock.mock.calls.map(([input]) => input.unit.key)).toEqual(['g1::completion'])
    expect((await readRun(cwd, 'n1', 'r1'))?.status).toBe('completed')
    expect((await readAuthoringState(cwd, 'r1'))?.generation).toBe(1)
  })

  it('完成核验要求继续创作时，直接执行核验返回的下一代计划', async () => {
    const completion = { complete: true }
    plannerMock.prepare
      .mockResolvedValueOnce(prepared([unitPlan('g1::completion', true)], { completionRequested: true }))
      .mockResolvedValueOnce(prepared(
        [unitPlan('g2::body'), unitPlan('g2::completion', true)],
        { completionRequested: true, inventoryHash: 'after-review' },
      ))
      .mockResolvedValueOnce(prepared([unitPlan('g3::completion', true)], { completionRequested: false }))
    plannerMock.inventory
      .mockResolvedValueOnce('after-review')
      .mockResolvedValueOnce('after-body')
      .mockResolvedValue('after-final-review')
    runUnitMock.mockImplementation(async ({ unit }: { unit: PipelineUnitPlan }) => outcome(
      unit,
      unit.key.endsWith('::completion') ? JSON.stringify(completion) : unit.key,
    ))

    const handle = startAuthoring()
    await handle.settled()

    expect(workflowBatches).toEqual([
      ['g1::completion'],
      ['g2::body', 'g2::completion'],
    ])
    expect(plannerMock.prepare).toHaveBeenCalledTimes(3)
    expect(plannerMock.prepare.mock.calls[1]?.[5]).toEqual(completion)
    expect((await readRun(cwd, 'n1', 'r1'))?.status).toBe('completed')
  })

  it('完成核验期间中止优先于完成收口', async () => {
    let releaseVerification: ((value: ReturnType<typeof prepared>) => void) | undefined
    plannerMock.prepare
      .mockResolvedValueOnce(prepared([unitPlan('g1::completion', true)], { completionRequested: true }))
      .mockImplementationOnce(() => new Promise<ReturnType<typeof prepared>>(resolve => { releaseVerification = resolve }))
    runUnitMock.mockImplementation(async ({ unit }: { unit: PipelineUnitPlan }) => outcome(unit, JSON.stringify({ complete: true })))

    const handle = startAuthoring()
    await vi.waitFor(() => expect(plannerMock.prepare).toHaveBeenCalledTimes(2), { timeout: 5_000 })
    handle.abort()
    releaseVerification!(prepared([unitPlan('g2::completion', true)], { completionRequested: false }))
    await handle.settled()

    const run = await readRun(cwd, 'n1', 'r1')
    expect(run?.status).toBe('aborted')
    expect(run?.units['g1::completion']?.status).toBe('completed')
  })

  it('编排静默停止不能在没有完成回执时报告 completed', async () => {
    workflowStall.flag = true
    plannerMock.prepare.mockResolvedValue(prepared([unitPlan('g1::body')]))

    const handle = startAuthoring()
    await handle.settled()

    const run = await readRun(cwd, 'n1', 'r1')
    expect(run?.status).toBe('failed')
    expect(run?.terminalReason).toContain('编排未完成')
    expect(plannerMock.parse).not.toHaveBeenCalled()
    expect(runUnitMock).not.toHaveBeenCalled()
  })

  it('暂停恢复不重跑同代已完成单元，只执行剩余单元后继续下一代', async () => {
    plannerMock.prepare
      .mockResolvedValueOnce(prepared([unitPlan('g1::a'), unitPlan('g1::b'), unitPlan('g1::assessment', true)]))
      .mockResolvedValueOnce(prepared([unitPlan('g2::completion', true)], { completionRequested: true }))
      .mockResolvedValueOnce(prepared([unitPlan('g3::completion', true)], { completionRequested: false }))
    let blockFirstBodyAttempt = true
    runUnitMock.mockImplementation(async ({ unit, signal }: { unit: PipelineUnitPlan; signal: AbortSignal }) => {
      if (unit.key === 'g1::b' && blockFirstBodyAttempt) {
        blockFirstBodyAttempt = false
        await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
      }
      return outcome(unit, unit.key === 'g1::assessment' ? JSON.stringify({ complete: false }) : unit.key === 'g2::completion' ? JSON.stringify({ complete: true }) : unit.key)
    })

    const first = startAuthoring()
    await vi.waitFor(() => expect(runUnitMock).toHaveBeenCalledTimes(2), { timeout: 5_000 })
    await first.pause('force')
    await first.settled()
    const paused = await readRun(cwd, 'n1', 'r1')
    expect(paused?.status).toBe('paused')
    expect(paused?.units['g1::a']?.status).toBe('completed')
    expect(paused?.units['g1::b']?.status).toBe('interrupted')

    const resumed = Engine.resume({
      windowManager,
      cwd,
      novelId: 'n1',
      agentDir: join(cwd, '.inkmind'),
      runId: 'r1',
      pipelineId: 'p-authoring',
      pipelineName: '自动创作',
      compiled: { plan: generationPlan([]) },
      authoringPlanner: {
        prepareAuthoringGeneration: plannerMock.prepare,
        authoringInventoryHash: plannerMock.inventory,
        authoringUnitPrefix: (generation: number) => `g${generation}::`,
        parseAuthoringReceipt: plannerMock.parse,
      },
      params: {},
      existingRun: paused!,
    })
    await resumed.settled()

    expect(workflowBatches).toEqual([
      ['g1::a', 'g1::b', 'g1::assessment'],
      ['g1::b', 'g1::assessment'],
      ['g2::completion'],
    ])
    expect(runUnitMock.mock.calls.filter(([input]) => input.unit.key === 'g1::a')).toHaveLength(1)
    expect(runUnitMock.mock.calls.filter(([input]) => input.unit.key === 'g1::b')).toHaveLength(2)
    expect(plannerMock.prepare).toHaveBeenCalledTimes(3)
    expect((await readRun(cwd, 'n1', 'r1'))?.status).toBe('completed')
  })

  it('新重试运行重新执行来源运行中的失败、中断与跳过单元', async () => {
    const units = [unitPlan('g1::a'), unitPlan('g1::b'), unitPlan('g1::c')]
    const reuseFrom = Object.fromEntries(units.map((unit, index) => [unit.key, {
      ...outcome(unit).result,
      status: (['failed', 'interrupted', 'skipped'] as const)[index]!,
      fingerprint: unit.fingerprint,
    }]))
    plannerMock.prepare
      .mockResolvedValueOnce(prepared([...units, unitPlan('g1::assessment', true)]))
      .mockResolvedValueOnce(prepared([unitPlan('g2::completion', true)], { completionRequested: true }))
      .mockResolvedValueOnce(prepared([unitPlan('g3::completion', true)], { completionRequested: false }))
    runUnitMock.mockImplementation(async ({ unit }: { unit: PipelineUnitPlan }) => outcome(
      unit,
      unit.authoringReceipt ? JSON.stringify({ complete: true }) : unit.key,
    ))

    const handle = startAuthoring(definition(), undefined, { runId: 'r2', reuseFrom })
    await handle.settled()

    expect(runUnitMock.mock.calls.map(([input]) => input.unit.key)).toEqual(['g1::a', 'g1::b', 'g1::c', 'g1::assessment', 'g2::completion'])
    const run = await readRun(cwd, 'n1', 'r2')
    expect(run?.units['g1::a']?.status).toBe('completed')
    expect(run?.units['g1::b']?.status).toBe('completed')
    expect(run?.units['g1::c']?.status).toBe('completed')
  })

  it('非法 assessment receipt 立即失败，不进入下一代', async () => {
    plannerMock.prepare.mockResolvedValue(prepared([unitPlan('g1::assessment', true)]))
    runUnitMock.mockImplementation(async ({ unit }: { unit: PipelineUnitPlan }) => outcome(unit, '{bad-json'))

    const handle = startAuthoring()
    await handle.settled()

    const run = await readRun(cwd, 'n1', 'r1')
    expect(run?.status).toBe('failed')
    expect(run?.terminalReason).toContain('第 1 代回执无效')
    expect(run?.units['g1::assessment']?.status).toBe('failed')
    expect(run?.units['g1::assessment']?.error).toContain('回执无效')
    expect(run?.units['g1::assessment']?.output).toBe('{bad-json')
    expect(run?.units['g1::assessment']?.acceptance?.disposition).toBe('failed')
    expect(plannerMock.prepare).toHaveBeenCalledTimes(1)
    expect(workflowBatches).toEqual([['g1::assessment']])
    expect((await readAuthoringState(cwd, 'r1'))?.history).toEqual([])
  })

  it('非法 completion 回执只把对应回执单元改 failed，保留同代已完成产物与历史', async () => {
    plannerMock.prepare.mockResolvedValue(prepared(
      [unitPlan('g1::body'), unitPlan('g1::completion', true)],
      { completionRequested: true },
    ))
    runUnitMock.mockImplementation(async ({ unit }: { unit: PipelineUnitPlan }) => outcome(
      unit,
      unit.authoringReceipt ? '{bad-json' : unit.key,
    ))
    const handle = startAuthoring()
    await handle.settled()
    const run = await readRun(cwd, 'n1', 'r1')
    expect(run?.status).toBe('failed')
    expect(run?.units['g1::body']?.status).toBe('completed')
    expect(run?.units['g1::completion']?.status).toBe('failed')
    expect(run?.units['g1::completion']?.output).toBe('{bad-json')
    expect((await readAuthoringState(cwd, 'r1'))?.history).toEqual([])
  })

  it('普通单元失败不终止持续创作：下一代替换该单元并继续，直到结构完整', async () => {
    // 第 1 代：a 失败（模型偶发无产出）；b 与评估成功 → 不能就此整轮收口
    const plan1 = prepared([unitPlan('g1::a'), unitPlan('g1::b'), unitPlan('g1::assessment', true)], { inventoryHash: 'h1' })
    const plan2 = prepared([unitPlan('g2::body'), unitPlan('g2::assessment', true)], { inventoryHash: 'h2' })
    const plan3 = prepared([unitPlan('g3::completion', true)], { completionRequested: true })
    const plan4 = prepared([], { completionRequested: false })
    plannerMock.prepare
      .mockResolvedValueOnce(plan1)
      .mockResolvedValueOnce(plan2)
      .mockResolvedValueOnce(plan3)
      .mockResolvedValueOnce(plan4)
    // 无进展保护按真实磁盘指纹判定：夹具逐代真实写盘（同一内容重写不算进展，必须换内容）
    plannerMock.inventory.mockImplementation(async () => {
      const files = await readdir(cwd).catch(() => [] as string[])
      return files.sort().join('|')
    })
    const failed = (unit: PipelineUnitPlan): { status: string; modelCalls: number; repairRounds: number; result: PipelineUnitResult } => {
      const base = outcome(unit)
      return { ...base, status: 'failed', result: { ...base.result, status: 'failed', error: '模型本次没有产出' } }
    }
    let failedOnce = false
    let generation = 0
    runUnitMock.mockImplementation(async ({ unit }: { unit: PipelineUnitPlan }) => {
      if (unit.authoringReceipt === 'assessment') {
        generation += 1
        await writeFile(join(cwd, `进展-${generation}.md`), `第 ${generation} 代进展`, 'utf-8')
        return outcome(unit, JSON.stringify({ complete: false }))
      }
      if (unit.authoringReceipt === 'completion') {
        await writeFile(join(cwd, '完成.md'), '结构已就绪', 'utf-8')
        return outcome(unit, JSON.stringify({ complete: true }))
      }
      if (unit.key === 'g1::a' && !failedOnce) { failedOnce = true; return failed(unit) }
      if (!unit.key.startsWith('g2::body')) await writeFile(join(cwd, `${unit.key.replace(/::/g, '-')}.md`), unit.key, 'utf-8')
      return outcome(unit)
    })

    const handle = startAuthoring()
    await handle.settled()

    expect(runUnitMock.mock.calls.map(([input]) => input.unit.key)).toEqual([
      'g1::a', 'g1::b', 'g1::assessment', 'g2::body', 'g2::assessment', 'g3::completion',
    ])
    const run = await readRun(cwd, 'n1', 'r1')
    expect(run?.status).toBe('completed')
    expect(run?.units['g1::a']?.status).toBe('failed')
  })

  it('回执单元失败时仍按失败收口（没有回执无法规划下一代）', async () => {
    plannerMock.prepare.mockResolvedValue(prepared([unitPlan('g1::body'), unitPlan('g1::assessment', true)]))
    runUnitMock.mockImplementation(async ({ unit }: { unit: PipelineUnitPlan }) => {
      const base = outcome(unit)
      return unit.authoringReceipt === 'assessment'
        ? { ...base, status: 'failed', result: { ...base.result, status: 'failed', error: '评估回执单元失败' } }
        : base
    })

    const handle = startAuthoring()
    await handle.settled()

    const run = await readRun(cwd, 'n1', 'r1')
    expect(run?.status).toBe('failed')
    expect(run?.terminalReason).toContain('回执单元未达成')
  })

  it('写作代连续无磁盘进展达到上限后失败', async () => {
    let generation = 0
    plannerMock.prepare.mockImplementation(async () => {
      generation += 1
      return prepared(
        [unitPlan(`g${generation}::body`), unitPlan(`g${generation}::assessment`, true)],
        { inventoryHash: 'same' },
      )
    })
    plannerMock.inventory.mockResolvedValue('same')
    runUnitMock.mockImplementation(async ({ unit }: { unit: PipelineUnitPlan }) => outcome(
      unit,
      unit.key.endsWith('::assessment') ? JSON.stringify({ complete: false }) : unit.key,
    ))

    const handle = startAuthoring(definition({ noProgressLimit: 2 }))
    await handle.settled()

    const run = await readRun(cwd, 'n1', 'r1')
    expect(run?.status).toBe('failed')
    expect(run?.terminalReason).toContain('连续 2 代无磁盘进展')
    expect(plannerMock.prepare).toHaveBeenCalledTimes(2)
    expect((await readAuthoringState(cwd, 'r1'))?.history).toHaveLength(1)
  })

  it('纯审阅与完成核验代不计入无进展保护', async () => {
    plannerMock.prepare
      .mockResolvedValueOnce(prepared([unitPlan('g1::assessment', true)], { inventoryHash: 'same' }))
      .mockResolvedValueOnce(prepared([unitPlan('g2::completion', true)], { completionRequested: true }))
      .mockResolvedValueOnce(prepared([unitPlan('g3::completion', true)], { completionRequested: false }))
    plannerMock.inventory.mockResolvedValue('same')
    runUnitMock.mockImplementation(async ({ unit }: { unit: PipelineUnitPlan }) => outcome(unit, JSON.stringify({ complete: true })))

    const handle = startAuthoring(definition({ noProgressLimit: 1 }))
    await handle.settled()

    expect((await readRun(cwd, 'n1', 'r1'))?.status).toBe('completed')
    expect(plannerMock.prepare).toHaveBeenCalledTimes(3)
  })

  it('完成回执仍被 Planner 判为未完成时，不把结构完成报成 completed', async () => {
    plannerMock.prepare
      .mockResolvedValueOnce(prepared([unitPlan('g1::completion', true)], { completionRequested: true }))
      .mockResolvedValueOnce(prepared([unitPlan('g2::completion', true)], { completionRequested: true }))
    runUnitMock.mockImplementation(async ({ unit }: { unit: PipelineUnitPlan }) => outcome(unit, JSON.stringify({ complete: true })))

    const handle = startAuthoring(definition({ maxGenerations: 1 }))
    await handle.settled()

    const run = await readRun(cwd, 'n1', 'r1')
    expect(run?.status).toBe('failed')
    expect(run?.terminalReason).toContain('达到代次上限 1')
    expect(plannerMock.prepare).toHaveBeenCalledTimes(2)
  })

  it('计划超过 workflow 单元上限时失败，不绕过上限执行', async () => {
    plannerMock.prepare.mockResolvedValue(prepared(
      Array.from({ length: C().dsh.workflow.maxTotalAgents + 1 }, (_, index) => unitPlan(`g1::body-${index}`)),
    ))

    const handle = startAuthoring()
    await handle.settled()

    const run = await readRun(cwd, 'n1', 'r1')
    expect(run?.status).toBe('failed')
    expect(run?.terminalReason).toContain(`超过 workflow 上限 ${C().dsh.workflow.maxTotalAgents}`)
    expect(workflowBatches).toEqual([])
    expect(runUnitMock).not.toHaveBeenCalled()
  })

  it('计划缺少当前代次前缀时失败，避免复用旧代结算', async () => {
    plannerMock.prepare.mockResolvedValue(prepared([unitPlan('body')]))

    const handle = startAuthoring()
    await handle.settled()

    const run = await readRun(cwd, 'n1', 'r1')
    expect(run?.status).toBe('failed')
    expect(run?.terminalReason).toContain('单元键缺少代次前缀 g1::')
    expect(workflowBatches).toEqual([])
    expect(runUnitMock).not.toHaveBeenCalled()
  })

  it('普通流水线仍只执行编译计划一轮，不调用自动创作 Planner', async () => {
    const plan = generationPlan([unitPlan('a'), unitPlan('b')])
    runUnitMock.mockImplementation(async ({ unit }: { unit: PipelineUnitPlan }) => outcome(unit))
    const handle = Engine.begin({
      windowManager,
      cwd,
      novelId: 'n1',
      agentDir: join(cwd, '.inkmind'),
      runId: 'r1',
      pipelineId: 'p1',
      pipelineName: '普通流水线',
      compiled: { plan },
      params: {},
    })
    await handle.settled()

    expect((await readRun(cwd, 'n1', 'r1'))?.status).toBe('completed')
    expect(workflowBatches).toEqual([['a', 'b']])
    expect(plannerMock.prepare).not.toHaveBeenCalled()
    expect(await readAuthoringState(cwd, 'r1')).toBeNull()
  })
})
