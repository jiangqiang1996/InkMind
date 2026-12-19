// 渲染端流水线 Store：加载世代守卫、事件归约、终态守卫、单元详情修订守卫、AI 互斥
//
// 三条并发纪律由本组钉住：迟到的 IPC 响应不得覆盖更新的数据；终态运行不再接受任何单元事件；
// 详情 IPC 在途期间到达的事件不得被旧快照回退。
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { C } from '../../../../src/shared/app-config.js'
import type { PipelineAuthoringState, PipelineBlock, PipelineDefinition, PipelineRun, PipelineUnitResult } from '../../../../src/shared/types/pipeline.js'

interface Stub {
  list: ReturnType<typeof vi.fn>
  create: ReturnType<typeof vi.fn>
  update: ReturnType<typeof vi.fn>
  delete: ReturnType<typeof vi.fn>
  templates: ReturnType<typeof vi.fn>
  runs: ReturnType<typeof vi.fn>
  plan: ReturnType<typeof vi.fn>
  run: ReturnType<typeof vi.fn>
  abort: ReturnType<typeof vi.fn>
  pause: ReturnType<typeof vi.fn>
  resume: ReturnType<typeof vi.fn>
  runDetail: ReturnType<typeof vi.fn>
  templateSave: ReturnType<typeof vi.fn>
  templateDelete: ReturnType<typeof vi.fn>
  listeners: Record<string, Array<(data: unknown) => void>>
}

const stub: Stub = {
  list: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn(),
  templates: vi.fn(), runs: vi.fn(), plan: vi.fn(), run: vi.fn(),
  abort: vi.fn(), pause: vi.fn(), resume: vi.fn(), runDetail: vi.fn(),
  templateSave: vi.fn(), templateDelete: vi.fn(), listeners: {},
}

const logWrite = vi.fn(async () => undefined)
const notify = vi.fn()

/** 订阅法：记录回调，供用例直接推事件（模拟主进程推送） */
function subscribe(channel: string): (callback: (data: unknown) => void) => () => void {
  return (callback: (data: unknown) => void) => {
    ;(stub.listeners[channel] ??= []).push(callback)
    return () => {
      stub.listeners[channel] = (stub.listeners[channel] ?? []).filter(item => item !== callback)
    }
  }
}

vi.mock('../../../../src/renderer/composables/useNotifications', () => ({ notify: (...args: unknown[]) => notify(...args) }))

const aiModeState = {
  busy: new Set<string>(),
  activeMode: null as string | null,
  task: null as string | null,
  activated: [] as string[],
  cleared: [] as string[],
}
vi.mock('../../../../src/renderer/stores/aiMode', () => ({
  useAiModeStore: () => ({
    get isBusy() { return aiModeState.busy.size > 0 },
    activate: (mode: string, nextTaskId?: string) => {
      if (aiModeState.activeMode && aiModeState.activeMode !== mode) return false
      if (nextTaskId && aiModeState.task && aiModeState.task !== nextTaskId) return false
      aiModeState.activeMode = mode
      aiModeState.busy.add(mode)
      if (nextTaskId) aiModeState.task = nextTaskId
      aiModeState.activated.push(mode)
      return true
    },
    setTask: (id: string, mode?: string) => {
      if (mode && aiModeState.activeMode && aiModeState.activeMode !== mode) return
      if (aiModeState.task && aiModeState.task !== id) return
      aiModeState.task = id
    },
    clear: (mode?: string, expectedTaskId?: string) => {
      if (mode && aiModeState.activeMode && aiModeState.activeMode !== mode) return
      if (expectedTaskId && aiModeState.task !== null && aiModeState.task !== expectedTaskId) return
      if (mode) aiModeState.busy.delete(mode)
      aiModeState.task = null
      aiModeState.activeMode = null
      aiModeState.cleared.push(mode ?? 'all')
    },
  }),
}))

globalThis.window = globalThis.window ?? ({} as Window & typeof globalThis)
;(globalThis.window as unknown as Record<string, unknown>).inkmind = {
  log: { write: logWrite },
  pipeline: {
    list: stub.list,
    create: stub.create,
    update: stub.update,
    delete: stub.delete,
    plan: stub.plan,
    run: stub.run,
    abort: stub.abort,
    pause: stub.pause,
    resume: stub.resume,
    templates: stub.templates,
    runs: stub.runs,
    runDetail: stub.runDetail,
    onUnitStart: subscribe('unit-start'),
    onUnitDone: subscribe('unit-done'),
    onUnitError: subscribe('unit-error'),
    onAuthoringState: subscribe('authoring-state'),
    onComplete: subscribe('complete'),
    onProgress: subscribe('progress'),
  },
  settings: { templateSave: stub.templateSave, templateDelete: stub.templateDelete },
}

const { usePipelineStore } = await import('../../../../src/renderer/stores/pipeline.js')

function definition(id = 'p1'): PipelineDefinition {
  return {
    id, novelId: 'n1', name: '写章', blocks: [
      { kind: 'task', id: 'a', goal: '写', agentId: 'writer' },
    ] as PipelineBlock[],
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

function run(runId: string, overrides: Partial<PipelineRun> = {}): PipelineRun {
  return {
    runId, pipelineId: 'p1', novelId: 'n1', status: 'running', schemaVersion: 1,
    startedAt: '2026-01-01T00:00:00.000Z',
    units: {},
    plannedUnitCount: 1,
    attempt: 1,
    resumeCount: 0,
    activeMs: 0,
    stats: { tokens: { input: 0, output: 0, cacheRead: 0 }, modelCalls: 0, repairRounds: 0, failedUnits: 0 },
    ...overrides,
  }
}

function authoringState(generation = 1): PipelineAuthoringState {
  const base = definition()
  return {
    generation,
    definition: {
      ...base,
      authoring: {
        version: 1,
        mode: 'continuous',
        assessmentBlockId: 'assessment',
        assessmentAgentId: 'general',
        completionBlockId: 'completion',
        completionAgentId: 'general',
        stages: [
          { phase: 'worldview', blockIds: ['a'], batchSize: 20 },
          { phase: 'characters', blockIds: ['a'], batchSize: 20 },
          { phase: 'outline', blockIds: ['a'], batchSize: 20 },
          { phase: 'body', blockIds: ['a'], batchSize: 20 },
          { phase: 'review', blockIds: ['a'], batchSize: 20 },
          { phase: 'publish', blockIds: ['a'], batchSize: 20 },
        ],
        maxGenerations: 500,
        noProgressLimit: 3,
      },
    },
    currentPlan: { units: [], edges: [], warnings: [], estimate: { unitCount: 0, modelCallEstimate: 0, chapters: [] }, generation },
    history: [],
    noProgressCount: 0,
    selectedStages: ['worldview'],
    batchIndex: 0,
    inventoryHash: 'hash',
    completionRequested: false,
    completionVerificationPending: false,
  }
}

const unit = (key: string, status: PipelineUnitResult['status'] = 'completed'): PipelineUnitResult => ({
  key, status, label: key, agentId: 'writer', blockPath: ['a'],
})

/** 推进一个运行到 running 并返回 store */
async function startRun(pipelineId = 'p1'): Promise<ReturnType<typeof usePipelineStore>> {
  const store = usePipelineStore()
  stub.run.mockResolvedValueOnce({ runId: 'r1', accepted: true, unitKeys: ['a'] })
  await store.runPipeline('n1', pipelineId, {})
  return store
}

const emit = (channel: string, data: unknown): void => {
  for (const listener of stub.listeners[channel] ?? []) listener(data)
}

beforeEach(() => {
  setActivePinia(createPinia())
  aiModeState.busy.clear()
  aiModeState.activeMode = null
  aiModeState.activated = []
  aiModeState.cleared = []
  aiModeState.task = null
  stub.listeners = {}
  logWrite.mockClear()
  notify.mockClear()
  stub.list.mockResolvedValue({ pipelines: [definition()] })
  stub.create.mockResolvedValue({ pipeline: definition() })
  stub.update.mockResolvedValue({ pipeline: definition() })
  stub.delete.mockResolvedValue({ deleted: true })
  stub.templates.mockResolvedValue({ templates: [] })
  stub.runs.mockResolvedValue({ runs: [] })
  stub.templateSave.mockResolvedValue({ template: { id: 't1', name: '甲', description: '', blocks: [] } })
  stub.templateDelete.mockResolvedValue({ deleted: true })
  stub.abort.mockResolvedValue({ aborted: true })
  stub.pause.mockResolvedValue({ paused: true })
  stub.resume.mockResolvedValue({ resumed: true })
  stub.runDetail.mockResolvedValue({ run: null })
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('加载世代守卫', () => {
  it('列表加载写入 store', async () => {
    const store = usePipelineStore()
    await store.loadPipelines('n1')
    expect(store.pipelines).toHaveLength(1)
    expect(store.loading).toBe(false)
  })

  it('迟到的列表响应不得覆盖更新的数据', async () => {
    const store = usePipelineStore()
    let release: (value: unknown) => void = () => undefined
    stub.list.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    const slow = store.loadPipelines('n1')
    stub.list.mockResolvedValueOnce({ pipelines: [] })
    await store.loadPipelines('n1')
    release({ pipelines: [definition()] })
    await slow
    // 后一次加载的世代号更高，先发起的响应被丢弃
    expect(store.pipelines).toEqual([])
  })

  it('加载失败写入 error 且不抛（面板展示错误行）', async () => {
    const store = usePipelineStore()
    stub.list.mockRejectedValueOnce(new Error('读盘失败'))
    await store.loadPipelines('n1')
    expect(store.error).toContain('读盘失败')
  })

  it('切书清空上一本的运行态与 AI 占槽', async () => {
    const store = usePipelineStore()
    stub.run.mockResolvedValueOnce({ runId: 'r1', accepted: true, unitKeys: ['a'] })
    await store.runPipeline('n1', 'p1', {})
    expect(store.hasActiveRun).toBe(true)
    stub.list.mockResolvedValueOnce({ pipelines: [] })
    await store.loadPipelines('n2')
    expect(store.activeRun).toBeNull()
    expect(store.pipelines).toEqual([])
    expect(aiModeState.busy.has('pipeline')).toBe(false)
  })
})

describe('运行受理', () => {
  it('受理后落 pending→running 的活对象并按权威单元键序种子', async () => {
    stub.run.mockResolvedValueOnce({ runId: 'r1', accepted: true, unitKeys: ['a', 'b'] })
    const store = usePipelineStore()
    await store.runPipeline('n1', 'p1', {})
    expect(store.hasActiveRun).toBe(true)
    expect(Object.keys(store.activeRun?.units ?? {})).toEqual(['a', 'b'])
    expect(store.activeRun?.status).toBe('running')
    expect(store.unitProgress).toEqual({ current: 0, total: 2 })
  })

  it('受理被拒即报错并释放 AI 占槽', async () => {
    const store = usePipelineStore()
    stub.run.mockResolvedValueOnce({ runId: '', accepted: false, unitKeys: [] })
    await expect(store.runPipeline('n1', 'p1', {})).rejects.toThrow()
    expect(store.hasActiveRun).toBe(false)
  })

  it('runId 缺失即视为未受理（不生成空运行记录）', async () => {
    const store = usePipelineStore()
    stub.run.mockResolvedValueOnce({ accepted: true, unitKeys: [] })
    await expect(store.runPipeline('n1', 'p1', {})).rejects.toThrow()
    expect(store.activeRun).toBeNull()
  })

  it('启动抛错即释放 AI 占槽', async () => {
    const store = usePipelineStore()
    stub.run.mockRejectedValueOnce(new Error('引擎不可用'))
    await expect(store.runPipeline('n1', 'p1', {})).rejects.toThrow(/引擎不可用/)
    expect(store.hasActiveRun).toBe(false)
  })

  it('续跑复用的单元终态直接种子（时间线不闪 pending）', async () => {
    stub.run.mockResolvedValueOnce({
      runId: 'r1', accepted: true, unitKeys: ['a', 'b'], reused: [{ key: 'a', status: 'completed' }],
    })
    const store = usePipelineStore()
    await store.runPipeline('n1', 'p1', {}, 'r0')
    expect(store.activeRun?.units.a.status).toBe('completed')
    expect(store.activeRun?.units.b.status).toBe('pending')
  })

  it('UNIT_START 先于 run 回执到达：响应不重置活单元，也不留重复运行', async () => {
    const store = usePipelineStore()
    await store.loadPipelines('n1')
    store.subscribePipelineEvents('n1')
    let release: (value: unknown) => void = () => undefined
    stub.run.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    const pending = store.runPipeline('n1', 'p1', {})
    emit('unit-start', { runId: 'r1', pipelineId: 'p1', unitKey: 'a', label: '写作', agentId: 'writer', blockPath: ['a'] })
    emit('progress', { runId: 'r1', unitKey: 'a', agentId: 'writer', textDelta: '已开写' })
    release({ runId: 'r1', accepted: true, unitKeys: ['a'] })
    await expect(pending).resolves.toBe('r1')
    expect(store.runs.filter(item => item.runId === 'r1')).toHaveLength(1)
    expect(store.activeRun?.units.a.status).toBe('running')
    expect(store.activeRun?.units.a.output).toBe('已开写')
  })

  it('运行参数与来源 runId 透传', async () => {
    const store = usePipelineStore()
    stub.run.mockResolvedValueOnce({ runId: 'r1', accepted: true, unitKeys: [] })
    await store.runPipeline('n1', 'p1', { input: '灵感', limit: 3 }, 'r0')
    expect(stub.run).toHaveBeenCalledWith({ novelId: 'n1', pipelineId: 'p1', params: { input: '灵感', limit: 3 }, resumeFromRunId: 'r0' })
  })
})

describe('事件归约', () => {
  it('authoring-state 把宿主代次规划同步到活动运行', async () => {
    const store = await startRun()
    store.subscribePipelineEvents('n1')
    expect(store.activeRun?.authoring).toBeUndefined()
    const authoring = authoringState()
    emit('authoring-state', { runId: 'r1', pipelineId: 'p1', authoring })
    expect(store.activeRun?.authoring).toEqual(authoring)
  })

  it('authoring-state 不得改写已终态运行', async () => {
    const store = await startRun()
    store.subscribePipelineEvents('n1')
    emit('complete', {
      runId: 'r1', status: 'completed', finishedAt: '2026-01-01T00:10:00.000Z',
      stats: { tokens: { input: 1, output: 2, cacheRead: 0 }, modelCalls: 1, repairRounds: 0, failedUnits: 0 },
    })
    emit('authoring-state', { runId: 'r1', pipelineId: 'p1', authoring: authoringState() })
    expect(store.activeRun?.authoring).toBeUndefined()
  })

  it('unit-start 把 pending 单元转 running', async () => {
    const store = await startRun()
    store.subscribePipelineEvents('n1')
    emit('unit-start', { runId: 'r1', pipelineId: 'p1', unitKey: 'a', agentId: 'writer', blockPath: ['a'], label: 'a' })
    expect(store.activeRun?.units.a.status).toBe('running')
  })

  it('unit-done 合并结果并推进进度', async () => {
    const store = await startRun()
    store.subscribePipelineEvents('n1')
    emit('unit-start', { runId: 'r1', pipelineId: 'p1', unitKey: 'a', agentId: 'writer', blockPath: ['a'], label: 'a' })
    emit('unit-done', { runId: 'r1', pipelineId: 'p1', result: unit('a', 'completed') })
    expect(store.activeRun?.units.a.status).toBe('completed')
    expect(store.unitProgress).toEqual({ current: 1, total: 1 })
  })

  it('progress 先于 UNIT_START 到达时补建 running 单元并归约增量', async () => {
    const store = await startRun()
    store.subscribePipelineEvents('n1')
    emit('progress', {
      runId: 'r1', unitKey: 'z', agentId: 'writer',
      turn: { instruction: '补写单元' }, textDelta: '增量正文',
    })
    expect(store.activeRun?.units.z.status).toBe('running')
    expect(store.activeRun?.units.z.output).toBe('增量正文')
  })

  it('progress 只在 running 单元上归约（不复活已终态单元）', async () => {
    const store = await startRun()
    store.subscribePipelineEvents('n1')
    emit('unit-start', { runId: 'r1', pipelineId: 'p1', unitKey: 'a', agentId: 'writer', blockPath: ['a'], label: 'a' })
    emit('unit-done', { runId: 'r1', pipelineId: 'p1', result: unit('a', 'completed') })
    emit('progress', { runId: 'r1', unitKey: 'a', agentId: 'writer', textDelta: '迟到增量' })
    expect(store.activeRun?.units.a.output ?? '').not.toContain('迟到增量')
  })

  it('unit-error 合并而非整体替换（保留 startedAt 与已累积 output）', async () => {
    const store = await startRun()
    store.subscribePipelineEvents('n1')
    emit('unit-start', { runId: 'r1', pipelineId: 'p1', unitKey: 'a', agentId: 'writer', blockPath: ['a'], label: 'a' })
    emit('progress', { runId: 'r1', unitKey: 'a', agentId: 'writer', textDelta: '写了半章' })
    const startedAt = store.activeRun?.units.a.startedAt
    emit('unit-error', { runId: 'r1', unitKey: 'a', unitStatus: 'failed', error: '模型不可用' })
    const result = store.activeRun?.units.a
    expect(result?.status).toBe('failed')
    expect(result?.error).toBe('模型不可用')
    expect(result?.startedAt).toBe(startedAt)
    expect(result?.output).toContain('写了半章')
  })

  it('终态运行不再接受任何单元事件（已定格面板不被残留增量改写）', async () => {
    const store = await startRun()
    store.subscribePipelineEvents('n1')
    emit('complete', {
      runId: 'r1', status: 'completed', finishedAt: '2026-01-01T00:10:00.000Z',
      stats: { tokens: { input: 1, output: 2, cacheRead: 0 }, modelCalls: 1, repairRounds: 0, failedUnits: 0 },
    })
    expect(store.activeRun?.status).toBe('completed')
    emit('unit-start', { runId: 'r1', pipelineId: 'p1', unitKey: 'a', agentId: 'writer', blockPath: ['a'], label: 'a' })
    emit('unit-done', { runId: 'r1', pipelineId: 'p1', result: unit('a', 'completed') })
    expect(store.activeRun?.status).toBe('completed')
    expect(store.activeRun?.units.a.status).not.toBe('completed')
  })

  it('complete 终态推送 toast 并释放 AI 占槽', async () => {
    const store = await startRun()
    store.subscribePipelineEvents('n1')
    emit('complete', {
      runId: 'r1', status: 'completed', finishedAt: '2026-01-01T00:10:00.000Z',
      stats: { tokens: { input: 0, output: 0, cacheRead: 0 }, modelCalls: 0, repairRounds: 0, failedUnits: 0 },
    })
    expect(notify).toHaveBeenCalled()
    expect(aiModeState.cleared).toContain('pipeline')
    expect(store.hasActiveRun).toBe(false)
  })

  it('重复 complete 幂等（不复活已出队卡）', async () => {
    const store = await startRun()
    store.subscribePipelineEvents('n1')
    const payload = {
      runId: 'r1', status: 'completed' as const, finishedAt: '2026-01-01T00:10:00.000Z',
      stats: { tokens: { input: 0, output: 0, cacheRead: 0 }, modelCalls: 0, repairRounds: 0, failedUnits: 0 },
    }
    emit('complete', payload)
    emit('complete', payload)
    expect(notify).toHaveBeenCalledTimes(1)
  })

  it('重复 unit-start 原样保留（运行中单元不被重置）', async () => {
    const store = await startRun()
    store.subscribePipelineEvents('n1')
    const payload = { runId: 'r1', pipelineId: 'p1', unitKey: 'a', agentId: 'writer', blockPath: ['a'], label: 'a' }
    emit('unit-start', payload)
    const startedAt = store.activeRun?.units.a.startedAt
    emit('unit-start', payload)
    expect(store.activeRun?.units.a.status).toBe('running')
    expect(store.activeRun?.units.a.startedAt).toBe(startedAt)
  })

  it('失败与中止的 complete 各自推送对应通知', async () => {
    const stats = { tokens: { input: 0, output: 0, cacheRead: 0 }, modelCalls: 0, repairRounds: 0, failedUnits: 1 }
    const store = await startRun()
    store.subscribePipelineEvents('n1')
    emit('complete', { runId: 'r1', status: 'failed', finishedAt: '2026-01-01T00:10:00.000Z', stats })
    expect(notify).toHaveBeenCalledWith(C().app.name, C().uiMessages.pipelineRunFailed)
    notify.mockClear()
    stub.run.mockResolvedValueOnce({ runId: 'r2', accepted: true, unitKeys: ['a'] })
    await store.runPipeline('n1', 'p1', {})
    store.subscribePipelineEvents('n1')
    emit('complete', { runId: 'r2', status: 'aborted', finishedAt: '2026-01-01T00:10:00.000Z', stats })
    expect(notify).toHaveBeenCalledWith(C().app.name, C().uiMessages.pipelineRunAborted)
  })

  it('退订后不再收事件', async () => {
    const store = await startRun()
    const off = store.subscribePipelineEvents('n1')
    off()
    emit('unit-done', { runId: 'r1', pipelineId: 'p1', result: unit('a', 'completed') })
    expect(store.activeRun?.units.a.status).toBe('pending')
  })

  it('重复订阅只保留最后一套监听（不重复消费）', async () => {
    const store = await startRun()
    store.subscribePipelineEvents('n1')
    const first = stub.listeners['unit-done'].length
    store.subscribePipelineEvents('n1')
    expect(stub.listeners['unit-done'].length).toBe(first)
  })
})

describe('中止', () => {
  it('中止被拒即抛错（不静默吞掉）', async () => {
    const store = await startRun()
    stub.abort.mockResolvedValueOnce({ aborted: false })
    await expect(store.abortRun('n1', 'r1')).rejects.toThrow()
  })

  it('中止暂停记录成功后重读运行历史并释放活动引用（面板软锁解除）', async () => {
    const store = await startRun()
    store.activeRun!.status = 'paused'
    await store.abortRun('n1', 'r1')
    expect(stub.abort).toHaveBeenCalledWith({ novelId: 'n1', runId: 'r1' })
    expect(store.activeRun).toBeNull()
    expect(stub.runs).toHaveBeenCalledWith({ novelId: 'n1' })
    expect(aiModeState.cleared).toContain('pipeline')
  })
})

describe('运行事件归约', () => {
  it('paused 运行收到 unit-start 即视为自动恢复：置 running、清暂停字段、占用 AI 槽', async () => {
    const store = await startRun()
    store.subscribePipelineEvents('n1')
    const active = store.activeRun!
    active.status = 'paused'
    active.pauseReason = 'network'
    active.pausedAt = '2026-01-01T00:00:00.000Z'
    active.retryAt = '2026-01-01T00:01:00.000Z'
    active.terminalReason = '断网'
    // 恢复前残留的上一轮元数据：自动恢复与手动继续/引擎 init 恢复同口径翻新
    const attemptBefore = active.attempt
    const resumeCountBefore = active.resumeCount
    active.lastError = '网络中断'
    emit('unit-start', { runId: 'r1', pipelineId: 'p1', unitKey: 'a', label: '写第一章', agentId: 'writer', blockPath: ['a'] })
    expect(active.status).toBe('running')
    expect(active.pauseReason).toBeUndefined()
    expect(active.pausedAt).toBeUndefined()
    expect(active.retryAt).toBeUndefined()
    expect(active.terminalReason).toBeUndefined()
    expect(active.attempt).toBe(attemptBefore + 1)
    expect(active.resumeCount).toBe(resumeCountBefore + 1)
    expect(active.lastError).toBeUndefined()
    expect(active.units.a.label).toBe('写第一章')
    expect(aiModeState.task).toBe('r1')
  })

  it('UNIT_ERROR 带完整 result：按主进程事实覆盖单元字段', async () => {
    const store = await startRun()
    store.subscribePipelineEvents('n1')
    emit('unit-error', {
      runId: 'r1', pipelineId: 'p1', unitKey: 'a', error: '硬门禁失败', unitStatus: 'failed',
      result: {
        ...unit('a', 'failed'),
        startedAt: '2026-01-01T00:00:00.000Z',
        attempts: [{ attempt: 1, status: 'failed' }],
        acceptance: { hard: [], style: [], repairs: [], inputs: [], outputs: [], disposition: 'failed' },
      },
    })
    const saved = store.activeRun!.units.a
    expect(saved.attempts).toHaveLength(1)
    expect(saved.acceptance?.disposition).toBe('failed')
    expect(saved.error).toBe('硬门禁失败')
  })

  it('外部入口的 UNIT_START 立即播种活动运行，可暂停/中止', async () => {
    const store = usePipelineStore()
    await store.loadPipelines('n1')
    store.subscribePipelineEvents('n1')
    emit('unit-start', {
      runId: 'external-run', pipelineId: 'p1', unitKey: 'a', label: '外部写作', agentId: 'writer', blockPath: ['a'],
    })
    expect(store.activeRun?.runId).toBe('external-run')
    expect(store.activeRun?.status).toBe('running')
    expect(store.activeRun?.units.a.status).toBe('running')
    expect(store.hasActiveRun).toBe(true)
    expect(aiModeState.task).toBe('external-run')
    await store.pauseRun('n1', 'external-run')
    expect(stub.pause).toHaveBeenCalledWith({ novelId: 'n1', runId: 'external-run', mode: 'graceful' })
    await store.abortRun('n1', 'external-run')
    expect(stub.abort).toHaveBeenCalledWith({ novelId: 'n1', runId: 'external-run' })
  })

  it('外部入口错过 UNIT_START 时 PROGRESS 触发实时历史读取并补放增量', async () => {
    const store = usePipelineStore()
    await store.loadPipelines('n1')
    stub.runs.mockResolvedValueOnce({ runs: [run('external-run', { status: 'running', units: { a: unit('a', 'pending') } })] })
    store.subscribePipelineEvents('n1')
    emit('progress', {
      runId: 'external-run', unitKey: 'a', agentId: 'writer',
      turn: { instruction: '按章纲写正文' }, textDelta: '外部',
    })
    emit('progress', { runId: 'external-run', unitKey: 'a', agentId: 'writer', textDelta: '正文' })
    await vi.waitFor(() => expect(store.activeRun?.runId).toBe('external-run'))
    expect(store.activeRun?.units.a.status).toBe('running')
    expect(store.activeRun?.units.a.output).toBe('外部正文')
    expect(store.activeRun?.units.a.conversation?.map(message => message.role)).toEqual(['user', 'assistant'])
    expect(aiModeState.task).toBe('external-run')
  })

  it('未知运行的 COMPLETE：刷新历史，运行终态仍可见', async () => {
    const store = await startRun()
    store.subscribePipelineEvents('n1')
    stub.runs.mockClear()
    emit('complete', {
      runId: 'external-run', pipelineId: 'p1', status: 'completed',
      stats: { tokens: { input: 0, output: 0, cacheRead: 0 }, modelCalls: 0, repairRounds: 0, failedUnits: 0 },
    })
    expect(stub.runs).toHaveBeenCalledWith({ novelId: 'n1' })
    // 未知 run 的完成事件不得清掉本窗另一条运行的互斥槽（expectedTaskId 守卫）。
    expect(aiModeState.task).toBe('r1')
    expect(aiModeState.cleared).not.toContain('pipeline')
  })
})

describe('暂停与继续', () => {
  it('暂停受理/拒绝', async () => {
    const store = await startRun()
    await store.pauseRun('n1', 'r1', 'force')
    expect(stub.pause).toHaveBeenCalledWith({ novelId: 'n1', runId: 'r1', mode: 'force' })
    stub.pause.mockResolvedValueOnce({ paused: false })
    await expect(store.pauseRun('n1', 'r1')).rejects.toThrow()
  })

  it('继续把运行改回 running 并推进 attempt/resumeCount', async () => {
    const store = await startRun()
    const target = store.activeRun!
    target.status = 'paused'
    target.pauseReason = 'user'
    target.attempt = 2
    target.resumeCount = 1
    store.runs = [target]
    // 模拟「新窗口恢复 paused 运行」：槽已被清空（切书/重开窗口后从未占槽）
    aiModeState.busy.clear()
    aiModeState.activated = []
    await store.resumeRun('n1', 'r1')
    expect(stub.resume).toHaveBeenCalledWith({ novelId: 'n1', runId: 'r1' })
    expect(store.activeRun?.status).toBe('running')
    expect(store.activeRun?.attempt).toBe(3)
    expect(store.activeRun?.resumeCount).toBe(2)
    expect(store.activeRun?.pauseReason).toBeUndefined()
    // 恢复即真跑：必须 activate 占槽（setTask 对空槽早退，运行会从此在任务条上不可见）
    expect(aiModeState.activated).toContain('pipeline')
  })

  it('paused 运行收到 unit-start（网络自动恢复）即补占互斥槽', async () => {
    const store = await startRun()
    store.subscribePipelineEvents('n1')
    const target = store.activeRun!
    target.status = 'paused'
    target.pauseReason = 'network'
    aiModeState.busy.clear()
    aiModeState.activated = []
    emit('unit-start', { runId: 'r1', pipelineId: 'p1', unitKey: 'a', agentId: 'writer', blockPath: ['a'], label: 'a' })
    expect(store.activeRun?.status).toBe('running')
    expect(store.activeRun?.pauseReason).toBeUndefined()
    expect(aiModeState.activated).toContain('pipeline')
  })

  it('继续被拒抛错', async () => {
    const store = await startRun()
    stub.resume.mockResolvedValueOnce({ resumed: false })
    await expect(store.resumeRun('n1', 'r1')).rejects.toThrow()
  })

  it('完成事件 paused 写暂停字段且不写 finishedAt', async () => {
    const store = await startRun()
    store.subscribePipelineEvents('n1')
    emit('complete', {
      runId: 'r1', status: 'paused',
      stats: { tokens: { input: 0, output: 0, cacheRead: 0 }, modelCalls: 0, repairRounds: 0, failedUnits: 0 },
      pauseReason: 'user', pausedAt: '2026-01-01T00:00:00.000Z',
    })
    expect(store.activeRun?.status).toBe('paused')
    expect(store.activeRun?.pauseReason).toBe('user')
    expect(store.activeRun?.finishedAt).toBeUndefined()
  })
})

describe('单元详情修订守卫', () => {
  it('活动运行直接取内存活对象（不额外 IPC）', async () => {
    const store = await startRun()
    store.subscribePipelineEvents('n1')
    emit('unit-start', { runId: 'r1', pipelineId: 'p1', unitKey: 'a', agentId: 'writer', blockPath: ['a'], label: 'a' })
    emit('progress', { runId: 'r1', unitKey: 'a', agentId: 'writer', turn: { instruction: '按章纲写正文' } })
    emit('progress', { runId: 'r1', unitKey: 'a', agentId: 'writer', textDelta: '正文开头' })
    const detail = await store.loadUnitDetail('n1', 'r1', 'a')
    expect(detail?.conversation?.map(message => message.role)).toEqual(['user', 'assistant'])
    expect(detail?.conversation?.[1].content).toContain('正文开头')
    expect(stub.runDetail).not.toHaveBeenCalled()
  })

  it('历史运行读分片并合入运行记录', async () => {
    const store = usePipelineStore()
    stub.runs.mockResolvedValueOnce({ runs: [run('r0', { status: 'completed', units: { a: unit('a') } })] })
    await store.loadRuns('n1')
    stub.runDetail.mockResolvedValueOnce({ run: null, unit: unit('a', 'completed') })
    const detail = await store.loadUnitDetail('n1', 'r0', 'a')
    expect(detail?.status).toBe('completed')
  })

  it('详情 IPC 在途期间到达的事件不得被旧快照回退', async () => {
    const store = await startRun()
    store.subscribePipelineEvents('n1')
    emit('unit-start', { runId: 'r1', pipelineId: 'p1', unitKey: 'a', agentId: 'writer', blockPath: ['a'], label: 'a' })
    let release: (value: unknown) => void = () => undefined
    stub.runDetail.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    const pending = store.loadUnitDetail('n1', 'r1', 'a')
    emit('unit-done', { runId: 'r1', pipelineId: 'p1', result: unit('a', 'completed') })
    release({ run: null, unit: unit('a', 'failed') })
    const detail = await pending
    expect(store.activeRun?.units.a.status).toBe('completed')
    // 返回给调用方的也必须是事件后的当前对象，不能是 await 前捕获的旧引用
    expect(detail?.status).toBe('completed')
  })

  it('分片缺失返回 null（面板给空态，不当错误）', async () => {
    const store = usePipelineStore()
    stub.runs.mockResolvedValueOnce({ runs: [run('r0', { status: 'completed' })] })
    await store.loadRuns('n1')
    stub.runDetail.mockResolvedValueOnce({ run: null })
    expect(await store.loadUnitDetail('n1', 'r0', 'a')).toBeNull()
  })
})

describe('运行历史', () => {
  it('活动运行引用统一（内存态覆盖磁盘快照）', async () => {
    const store = await startRun()
    stub.runs.mockResolvedValueOnce({ runs: [run('r1', { status: 'pending' })] })
    await store.loadRuns('n1')
    expect(store.runs[0].status).toBe('running')
  })

  it('加载历史时把磁盘作者状态补进尚无状态的活对象', async () => {
    const store = await startRun()
    const authoring = authoringState()
    stub.runs.mockResolvedValueOnce({ runs: [run('r1', { status: 'pending', authoring })] })
    await store.loadRuns('n1')
    expect(store.activeRun?.authoring).toEqual(authoring)
    expect(store.runs[0].authoring).toEqual(authoring)
  })

  it('加载历史时较新的活动作者状态不被磁盘旧代次覆盖', async () => {
    const store = await startRun()
    const current = authoringState(2)
    const stale = authoringState(1)
    store.activeRun!.authoring = current
    stub.runs.mockResolvedValueOnce({ runs: [run('r1', { status: 'pending', authoring: stale })] })
    await store.loadRuns('n1')
    expect(store.activeRun?.authoring).toEqual(current)
    expect(store.runs[0].authoring).toEqual(current)
  })

  it('历史里没有活动运行时补进首位', async () => {
    const store = await startRun()
    stub.runs.mockResolvedValueOnce({ runs: [run('r0', { status: 'completed' })] })
    await store.loadRuns('n1')
    expect(store.runs.map(item => item.runId)).toContain('r1')
  })

  it('实时历史里的新外部运行可取代已定格的旧活动引用', async () => {
    const store = usePipelineStore()
    store.activeRun = run('r0', { status: 'completed' })
    stub.runs.mockResolvedValueOnce({ runs: [run('r0', { status: 'completed' }), run('r1', { status: 'running' })] })
    await store.loadRuns('n1')
    expect(store.activeRun?.runId).toBe('r1')
    expect(store.hasActiveRun).toBe(true)
    expect(aiModeState.task).toBe('r1')
  })

  it('加载历史时认领到运行中的运行（面板切书回来仍在计时）', async () => {
    const store = usePipelineStore()
    stub.runs.mockResolvedValueOnce({ runs: [run('r1', { status: 'running' })] })
    await store.loadRuns('n1')
    expect(store.activeRun?.runId).toBe('r1')
    expect(store.hasActiveRun).toBe(true)
  })

  it('runsLoaded 逐书记账（运行弹窗预填的时序门）', async () => {
    const store = usePipelineStore()
    expect(store.runsLoadedFor('n1')).toBe(false)
    await store.loadRuns('n1')
    expect(store.runsLoadedFor('n1')).toBe(true)
  })
})

describe('CRUD 与模板', () => {
  it('创建后置顶', async () => {
    const store = usePipelineStore()
    await store.loadPipelines('n1')
    const created = await store.createPipeline('n1', '新流水线', undefined, [])
    expect(store.pipelines[0].id).toBe(created.id)
  })

  it('删除后从列表移除', async () => {
    const store = usePipelineStore()
    await store.loadPipelines('n1')
    await store.deletePipeline('n1', 'p1')
    expect(store.pipelines).toEqual([])
  })

  it('删除回执为 false 时拒绝且保留条目（不得提示成功）', async () => {
    const store = usePipelineStore()
    await store.loadPipelines('n1')
    stub.delete.mockResolvedValueOnce({ deleted: false })
    await expect(store.deletePipeline('n1', 'p1')).rejects.toThrow('流水线不存在或已被删除')
    expect(store.pipelines.map(item => item.id)).toEqual(['p1'])
  })

  it('更新后替换原条目（不追加）', async () => {
    const store = usePipelineStore()
    await store.loadPipelines('n1')
    await store.updatePipeline('n1', 'p1', { name: '改名' })
    expect(store.pipelines).toHaveLength(1)
  })

  it('模板保存与删除后重新加载', async () => {
    const store = usePipelineStore()
    stub.templates.mockResolvedValueOnce({ templates: [{ id: 't1', name: '甲', description: '', blocks: [] }] })
    await store.loadTemplates()
    expect(store.templates).toHaveLength(1)
    stub.templates.mockResolvedValueOnce({ templates: [] })
    await store.saveTemplate({ id: 't1', name: '甲', description: '', blocks: [] })
    expect(store.templates).toEqual([])
  })

  it('模板删除回执为 false 时拒绝且保留原条目', async () => {
    const store = usePipelineStore()
    stub.templates.mockResolvedValueOnce({ templates: [{ id: 't1', name: '甲', description: '', blocks: [] }] })
    await store.loadTemplates()
    stub.templateDelete.mockResolvedValueOnce({ deleted: false })
    await expect(store.deleteTemplate('t1')).rejects.toThrow('模板不存在或已被删除')
    expect(store.templates.map(item => item.id)).toEqual(['t1'])
  })

  it('出厂差集随模板清单一并读回（面板据此提示补齐）', async () => {
    const store = usePipelineStore()
    stub.templates.mockResolvedValueOnce({
      templates: [{ id: 't1', name: '甲', description: '', blocks: [] }],
      factoryMissing: [{ id: 't2', name: '乙', description: '', blocks: [] }],
    })
    await store.loadTemplates()
    expect(store.factoryMissingTemplates.map(item => item.id)).toEqual(['t2'])
    stub.templates.mockResolvedValueOnce({ templates: [] })
    await store.loadTemplates()
    expect(store.factoryMissingTemplates).toEqual([])
  })

  it('补齐出厂模板：走 IPC 后重读清单并回报新增条目', async () => {
    const store = usePipelineStore()
    const merge = vi.fn(async () => ({ success: true, templates: [], added: ['t2'] }))
    ;(globalThis.window as unknown as { inkmind: { settings: Record<string, unknown> } }).inkmind.settings.templateFactoryMerge = merge
    stub.templates.mockResolvedValueOnce({ templates: [{ id: 't2', name: '乙', description: '', blocks: [] }] })
    await expect(store.mergeFactoryTemplates()).resolves.toEqual(['t2'])
    expect(store.templates.map(item => item.id)).toEqual(['t2'])
  })
})

describe('面板开关', () => {
  it('toggle 与 setPanelOpen 同一条状态', () => {
    const store = usePipelineStore()
    expect(store.panelOpen).toBe(false)
    store.togglePanel()
    expect(store.panelOpen).toBe(true)
    store.setPanelOpen(false)
    expect(store.panelOpen).toBe(false)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 覆盖率补齐面：竞态留痕、派生读数、启动守卫、事件归约的次生分支、订阅回滚。
// 断言口径：只看可观察状态与 IPC 契约（留痕文案、终态定格、拒发 IPC 等），不碰实现细节。
// ─────────────────────────────────────────────────────────────────────────────

/** 运行统计载荷（complete 事件的 stats 必填项，缺字段会被下游面板读到 undefined） */
const STATS = { tokens: { input: 0, output: 0, cacheRead: 0 }, modelCalls: 0, repairRounds: 0, failedUnits: 0 }

const UNIT_START = { runId: 'r1', pipelineId: 'p1', unitKey: 'a', agentId: 'writer', blockPath: ['a'], label: 'a' }

/** 让第一次 loadRuns 悬挂，返回释放句柄（用于构造迟到响应） */
function hangFirstRuns(): () => void {
  let release: (value: unknown) => void = () => undefined
  stub.runs.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  return () => release({ runs: [] })
}

/** window.inkmind.pipeline 的可改通道（订阅面测试临时换 subscribe 实现） */
function pipelineBridge(): Record<string, unknown> {
  return (globalThis.window as unknown as { inkmind: { pipeline: Record<string, unknown> } }).inkmind.pipeline
}

describe('竞态留痕（日志桥不阻断状态机）', () => {
  it('丢弃过期运行历史响应时写一条 warn 留痕（含 runId 与世代号）', async () => {
    const store = usePipelineStore()
    const release = hangFirstRuns()
    const slow = store.loadRuns('n1')
    await store.loadRuns('n1')
    logWrite.mockClear()
    release()
    await slow
    expect(logWrite).toHaveBeenCalledTimes(1)
    const [level, text] = logWrite.mock.calls[0] as unknown as [string, string, string]
    expect(level).toBe('warn')
    expect(text).toContain('丢弃过期运行历史响应')
  })

  it('日志桥写失败不影响运行受理（catch 吞掉桥异常）', async () => {
    logWrite.mockRejectedValueOnce(new Error('日志盘不可写'))
    const store = await startRun()
    expect(store.hasActiveRun).toBe(true)
  })

  it('无 window 环境（模块被非渲染侧加载）直接跳过日志桥', async () => {
    const store = usePipelineStore()
    const release = hangFirstRuns()
    const slow = store.loadRuns('n1')
    await store.loadRuns('n1')
    const host = globalThis as unknown as { window?: unknown }
    const saved = host.window
    host.window = undefined
    logWrite.mockClear()
    try {
      release()
      await expect(slow).resolves.toBeUndefined()
    } finally {
      host.window = saved
    }
    expect(logWrite).not.toHaveBeenCalled()
    // 留痕缺失但历史照常落库（守卫在写日志之后）
    expect(store.runsLoadedFor('n1')).toBe(true)
  })
})

describe('派生读数（面板展示面）', () => {
  it('activePipeline：无活动运行为 null；有活动运行按 pipelineId 关联定义', async () => {
    const store = usePipelineStore()
    await store.loadPipelines('n1')
    expect(store.activePipeline).toBeNull()
    stub.run.mockResolvedValueOnce({ runId: 'r1', accepted: true, unitKeys: ['a'] })
    await store.runPipeline('n1', 'p1', {})
    expect(store.activePipeline?.name).toBe('写章')
  })

  it('unitProgress：无活动运行为 0/0（首屏不画进度条）', () => {
    const store = usePipelineStore()
    expect(store.unitProgress).toEqual({ current: 0, total: 0 })
  })

  it('unitElapsed：无活动运行 0；起手时间非法 0；运行中按秒累计；定格后按 finishedAt 结算', async () => {
    const store = usePipelineStore()
    expect(store.unitElapsed).toBe(0)
    stub.run.mockResolvedValueOnce({ runId: 'r1', accepted: true, unitKeys: [] })
    await store.runPipeline('n1', 'p1', {})
    const active = store.activeRun!
    active.startedAt = '不是时间'
    store.refreshElapsed()
    expect(store.unitElapsed).toBe(0)
    active.startedAt = new Date(Date.now() - 5000).toISOString()
    store.refreshElapsed()
    expect(store.unitElapsed).toBeGreaterThanOrEqual(4)
    active.finishedAt = active.startedAt
    store.refreshElapsed()
    // 定格后按 finishedAt 结算（计时不再随墙钟增长）
    expect(store.unitElapsed).toBe(0)
  })
})

describe('运行启动与中止守卫', () => {
  it('AI 互斥槽被占即抛中文原因（不发 run IPC）', async () => {
    const store = usePipelineStore()
    await store.loadPipelines('n1')
    aiModeState.busy.add('pipeline')
    await expect(store.runPipeline('n1', 'p1', {})).rejects.toThrow(C().uiMessages.aiMutexBusy)
    expect(stub.run).not.toHaveBeenCalled()
  })

  it('切书守卫：旧 run IPC 迟到失败不得清掉新书的 AI 互斥槽', async () => {
    const store = usePipelineStore()
    await store.loadPipelines('n1')
    let fail: (reason: unknown) => void = () => undefined
    stub.run.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject }))
    const pending = store.runPipeline('n1', 'p1', {})
    stub.list.mockResolvedValueOnce({ pipelines: [] })
    await store.loadPipelines('n2')
    stub.run.mockResolvedValueOnce({ runId: 'r2', accepted: true, unitKeys: ['b'] })
    await store.runPipeline('n2', 'p1', {})
    fail(new Error('旧书请求失败'))
    await expect(pending).rejects.toThrow('旧书请求失败')
    expect(store.activeRun?.runId).toBe('r2')
    expect(store.activeRun?.novelId).toBe('n2')
    expect(store.runs.map(item => item.runId)).toEqual(['r2'])
    expect(aiModeState.busy.has('pipeline')).toBe(true)
    expect(aiModeState.task).toBe('r2')
  })

  it('切书守卫：旧 run IPC 迟到成功只返回 runId，不注入新书 store', async () => {
    const store = usePipelineStore()
    await store.loadPipelines('n1')
    let release: (value: unknown) => void = () => undefined
    stub.run.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    const pending = store.runPipeline('n1', 'p1', {})
    stub.list.mockResolvedValueOnce({ pipelines: [] })
    await store.loadPipelines('n2')
    release({ runId: 'r1', accepted: true, unitKeys: ['a'] })
    await expect(pending).resolves.toBe('r1')
    expect(store.activeRun).toBeNull()
    expect(store.runs).toEqual([])
  })

  it('abortRun：非当前小说直接返回（不发中止 IPC）', async () => {
    const store = usePipelineStore()
    await store.loadPipelines('n1')
    await store.abortRun('n2', 'r1')
    expect(stub.abort).not.toHaveBeenCalled()
  })

  it('运行历史读取失败置 error（面板显示错误行，不抛）', async () => {
    const store = usePipelineStore()
    stub.runs.mockRejectedValueOnce(new Error('运行目录不可读'))
    await store.loadRuns('n1')
    expect(store.error).toContain('运行目录不可读')
  })

  it('模板读取失败置 error（模板面板显示错误行）', async () => {
    const store = usePipelineStore()
    stub.templates.mockRejectedValueOnce(new Error('模板文件损坏'))
    await store.loadTemplates()
    expect(store.error).toContain('模板文件损坏')
  })

  it('deleteTemplate 透传 id 后重载模板列表', async () => {
    const store = usePipelineStore()
    stub.templates.mockResolvedValueOnce({ templates: [{ id: 't1', name: '甲', description: '', blocks: [] }] })
    await store.loadTemplates()
    expect(store.templates).toHaveLength(1)
    const settings = (globalThis.window as unknown as { inkmind: { settings: Record<string, ReturnType<typeof vi.fn>> } }).inkmind.settings
    const original = settings.templateDelete
    const templateDelete = vi.fn(async () => ({ deleted: true }))
    settings.templateDelete = templateDelete
    try {
      stub.templates.mockResolvedValueOnce({ templates: [] })
      await store.deleteTemplate('t1')
      expect(templateDelete).toHaveBeenCalledWith({ id: 't1' })
      expect(store.templates).toEqual([])
    } finally {
      settings.templateDelete = original
    }
  })
})

describe('事件归约补面', () => {
  it('unit-start 为计划外的单元键补一条 running 条目（时间线照常呈现该单元）', async () => {
    const store = await startRun()
    store.subscribePipelineEvents('n1')
    emit('unit-start', { ...UNIT_START, unitKey: 'z', label: 'z', blockPath: ['z'] })
    expect(store.activeRun?.units.z.status).toBe('running')
    // 分母取计划数与实际条目数的较大者：补进来的单元也要计入
    expect(store.unitProgress).toEqual({ current: 0, total: 2 })
  })

  it('unit-start 把 pending 运行推进为 running（pending 同属活动运行）', async () => {
    const store = usePipelineStore()
    stub.runs.mockResolvedValueOnce({ runs: [run('r1', { status: 'pending' })] })
    await store.loadRuns('n1')
    expect(store.activeRun?.status).toBe('pending')
    store.subscribePipelineEvents('n1')
    emit('unit-start', UNIT_START)
    expect(store.activeRun?.status).toBe('running')
    expect(store.activeRun?.units.a.status).toBe('running')
  })

  it('unit-start 对重跑单元复位为 running（清旧终态与 finishedAt，流式进度照常归约）', async () => {
    const store = await startRun()
    store.subscribePipelineEvents('n1')
    emit('unit-start', UNIT_START)
    emit('unit-done', {
      runId: 'r1', pipelineId: 'p1',
      result: { ...unit('a', 'completed'), finishedAt: '2026-01-01T00:00:10.000Z', output: '初稿' },
    })
    expect(store.activeRun?.units.a.status).toBe('completed')
    expect(store.unitProgress).toEqual({ current: 1, total: 1 })
    // 人工闸「重跑本单元」：同一单元再次收到 unit-start，必须整体复位
    emit('unit-start', UNIT_START)
    expect(store.activeRun?.units.a.status).toBe('running')
    expect(store.activeRun?.units.a.finishedAt).toBeUndefined()
    expect(store.activeRun?.units.a.output).toBeUndefined()
    expect(store.unitProgress).toEqual({ current: 0, total: 1 })
    emit('progress', { runId: 'r1', unitKey: 'a', agentId: 'writer', textDelta: '重跑中' })
    expect(store.activeRun?.units.a.output).toContain('重跑中')
  })

  it('同 runId 的历史条目也随事件归约（时间线列表不落后于活动态）', async () => {
    const store = await startRun()
    store.subscribePipelineEvents('n1')
    // 活动运行之外再挂一条同 runId 的历史条目（列表按 runs 渲染，与活动对象不同源）
    store.runs = [{ ...store.runs[0], units: {} }, ...store.runs.slice(1)]
    emit('unit-start', UNIT_START)
    expect(store.runs[0].units.a?.status).toBe('running')
  })

  it('终态运行不再接受 unit-error 与 progress（已定格面板不被残留增量改写）', async () => {
    const store = await startRun()
    store.subscribePipelineEvents('n1')
    emit('unit-start', UNIT_START)
    emit('complete', { runId: 'r1', status: 'completed', finishedAt: '2026-01-01T00:10:00.000Z', stats: STATS })
    emit('unit-error', { runId: 'r1', unitKey: 'a', unitStatus: 'failed', error: '迟到的失败' })
    emit('progress', { runId: 'r1', unitKey: 'a', agentId: 'writer', textDelta: '迟到的增量' })
    expect(store.activeRun?.units.a.status).toBe('running')
    expect(store.activeRun?.units.a.error).toBeUndefined()
    expect(store.activeRun?.units.a.output).toBeUndefined()
  })

  it('complete 失败终态：弹失败 toast 并带熔断原因', async () => {
    const store = await startRun()
    store.subscribePipelineEvents('n1')
    notify.mockClear()
    emit('complete', {
      runId: 'r1', status: 'failed', finishedAt: '2026-01-01T00:10:00.000Z', stats: STATS,
      terminalReason: '失败单元占比超阈值',
    })
    expect(notify).toHaveBeenCalledWith(C().app.name, C().uiMessages.pipelineRunFailed)
    expect(store.activeRun?.status).toBe('failed')
    expect(store.activeRun?.terminalReason).toBe('失败单元占比超阈值')
  })

  it('complete 只定格活动运行：已定格的同 runId 历史条目不被改写', async () => {
    const store = await startRun()
    store.subscribePipelineEvents('n1')
    const settledAt = '2026-01-01T00:00:00.000Z'
    store.runs = [{ ...store.runs[0], status: 'completed', finishedAt: settledAt }, ...store.runs.slice(1)]
    emit('complete', { runId: 'r1', status: 'completed', finishedAt: '2026-01-01T00:10:00.000Z', stats: STATS })
    expect(store.activeRun?.status).toBe('completed')
    expect(store.runs[0].finishedAt).toBe(settledAt)
  })

  it('progress 为无对话记录的运行中单元补建对话记录（历史运行恢复后增量照常归约）', async () => {
    const store = usePipelineStore()
    stub.runs.mockResolvedValueOnce({ runs: [run('r0', { status: 'running', units: { a: unit('a', 'running') } })] })
    await store.loadRuns('n1')
    store.subscribePipelineEvents('n1')
    emit('progress', { runId: 'r0', unitKey: 'a', agentId: 'writer', turn: { instruction: '按章纲写正文' } })
    emit('progress', { runId: 'r0', unitKey: 'a', agentId: 'writer', textDelta: '续写正文' })
    expect(store.activeRun?.units.a?.conversation?.map(message => message.role)).toEqual(['user', 'assistant'])
    expect(store.activeRun?.units.a.output).toContain('续写正文')
  })

  it('订阅失败即回滚已注册监听并提示（不落半套订阅）', () => {
    const store = usePipelineStore()
    const bridge = pipelineBridge()
    const saved = { ...bridge }
    const unsubscribe = vi.fn(() => { throw new Error('退订失败') })
    bridge.onUnitStart = vi.fn(() => unsubscribe)
    bridge.onUnitDone = vi.fn(() => vi.fn())
    bridge.onUnitError = vi.fn(() => { throw new Error('订阅通道不可用') })
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      store.subscribePipelineEvents('n1')
      expect(unsubscribe).toHaveBeenCalled()
      expect(consoleSpy).toHaveBeenCalled()
      expect(notify).toHaveBeenCalledWith(C().app.name, C().uiMessages.pipelineSubscribeFailed)
      // 首个失败后不再注册其余监听（终态不是半套订阅）
      expect(bridge.onComplete).toBe(saved.onComplete)
      expect(bridge.onProgress).toBe(saved.onProgress)
    } finally {
      Object.assign(bridge, saved)
      consoleSpy.mockRestore()
    }
  })
})