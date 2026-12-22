// 工作流命令总线：启动受理/互斥/输入校验、中止、运行历史与详情、启动恢复续跑
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmWithRetry } from '../../helpers/cleanup.js'
import { C } from '../../../src/shared/app-config.js'
import type { WorkflowGraph, WorkflowPromptNode, WorkflowRun } from '../../../src/shared/types/workflow.js'
import type { WindowManager } from '../../../src/main/window-manager.js'

const mocks = vi.hoisted(() => ({
  engineStart: vi.fn(),
  isImportBusy: vi.fn(async () => false),
  writeLog: vi.fn(),
  entries: [] as Array<Record<string, any>>,
  pruneOldRuns: vi.fn(),
}))

vi.mock('../../../src/main/workflow/engine.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/workflow/engine.js')>()
  return {
    ...actual,
    WorkflowEngine: { start: mocks.engineStart },
  }
})
vi.mock('../../../src/main/workflow/run-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/workflow/run-store.js')>()
  mocks.pruneOldRuns.mockImplementation((cwd: string, keep?: number) => actual.pruneOldRuns(cwd, keep))
  return { ...actual, pruneOldRuns: mocks.pruneOldRuns }
})
vi.mock('../../../src/main/agent/import-staging.js', () => ({ isImportBusy: mocks.isImportBusy }))
vi.mock('../../../src/main/logger.js', () => ({ writeLog: mocks.writeLog }))

import {
  abortWorkflow,
  ensureWorkflowStartAllowed,
  getWorkflowAttemptDetail,
  getWorkflowRunDetail,
  listWorkflowRunsWithLive,
  resumeWorkflow,
  startWorkflow,
  workflowAgentDir,
} from '../../../src/main/workflow/command-bus.js'
import {
  createWorkflow,
  updateWorkflow,
  workflowsDir,
} from '../../../src/main/workflow/definition-store.js'
import {
  readRun,
  writeAttemptDetail,
  writeGraphSnapshot,
  writeRun,
} from '../../../src/main/workflow/run-store.js'
import {
  abortActiveWorkflow,
  activeWorkflowRunsForNovel,
  allActiveWorkflowRuns,
  hasActiveWorkflowRun,
  hasActiveWorkflowRunForWorkflow,
  registerWorkflowRun,
  unregisterWorkflowRun,
} from '../../../src/main/workflow/run-registry.js'
import { starterWorkflowGraph } from '../../../src/shared/workflow/graph.js'

const windowManager = {} as unknown as WindowManager
let root = ''
let cwd = ''
let agentDir = ''

function makeRun(runId: string, graph: WorkflowGraph, extra: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    schemaVersion: 2,
    runId,
    workflowId: 'wf-1',
    novelId: 'nv-1',
    workflowName: '测试工作流',
    status: 'pending',
    startedAt: '2026-01-01T00:00:00.000Z',
    currentNodeId: graph.entryNodeId,
    entryNodeId: graph.entryNodeId,
    nodeStates: {},
    transitions: [],
    loopStack: [],
    stats: { nodeRuns: 0, attempts: 0 },
    ...extra,
  }
}

function installFakeEngine(): void {
  mocks.engineStart.mockImplementation((input: { novelId: string; run: WorkflowRun }) => {
    const entry: Record<string, any> = {
      novelId: input.novelId,
      runId: input.run.runId,
      workflowId: input.run.workflowId,
      finished: false,
      aborted: 0,
      isFinished: () => entry.finished,
      run: () => input.run,
      abort: () => {
        entry.aborted += 1
        entry.finished = true
        unregisterWorkflowRun(entry as never)
      },
      settled: Promise.resolve(),
    }
    mocks.entries.push(entry)
    registerWorkflowRun(entry as never)
    return entry
  })
}

const context = () => ({ windowManager, cwd, novelId: 'nv-1', agentDir, projectKind: 'novel' as const })

beforeEach(async () => {
  vi.clearAllMocks()
  mocks.entries.length = 0
  for (const entry of allActiveWorkflowRuns()) unregisterWorkflowRun(entry)
  mocks.isImportBusy.mockResolvedValue(false)
  installFakeEngine()
  root = await mkdtemp(join(tmpdir(), 'inkmind-wf-bus-'))
  cwd = join(root, 'novel')
  agentDir = join(root, '.inkmind')
  await mkdir(join(cwd, '.inkmind'), { recursive: true })
  await mkdir(join(agentDir, 'agents'), { recursive: true })
})

afterEach(async () => {
  for (const entry of allActiveWorkflowRuns()) unregisterWorkflowRun(entry)
  await rmWithRetry(root)
})

describe('startWorkflow / ensureWorkflowStartAllowed', () => {
  it('正常启动：校验定义与代理、落图快照与运行记录、登记活动运行并裁剪入参', async () => {
    const created = await createWorkflow(cwd, { projectKind: 'novel', agentDir, novelId: 'nv-1', name: '工作流甲' })
    const started = await startWorkflow(context(), { workflowId: created.id, input: '  写雨夜第一章  ' })
    expect(started.runId).toMatch(/^run-/)
    expect(hasActiveWorkflowRun('nv-1')).toBe(true)
    expect(mocks.engineStart).toHaveBeenCalledTimes(1)
    const engineInput = mocks.engineStart.mock.calls[0]![0] as Record<string, any>
    expect(engineInput).toMatchObject({
      windowManager, cwd, novelId: 'nv-1', agentDir, fresh: true,
    })
    expect(engineInput.graph.nodes).toHaveLength(1)
    expect(engineInput.run).toMatchObject({
      runId: started.runId, workflowId: created.id, novelId: 'nv-1', workflowName: '工作流甲',
      input: '写雨夜第一章', status: 'pending', entryNodeId: created.graph.entryNodeId,
    })
    expect(engineInput.run.startedAt).toBeTruthy()
    expect(workflowAgentDir(root)).toBe(join(root, '.inkmind'))
    expect(mocks.writeLog).toHaveBeenCalledWith('info', 'workflow', expect.stringContaining('workflow_started'))
    // 活动运行互斥
    await expect(startWorkflow(context(), { workflowId: created.id })).rejects.toThrow(C().workflow.ui.activeRunHint)
    expect(mocks.engineStart).toHaveBeenCalledTimes(1)
  })

  it('运行参数：按定义补默认值并写入运行记录；未知键/必填缺失拒绝', async () => {
    const created = await createWorkflow(cwd, { projectKind: 'novel', agentDir, novelId: 'nv-1', name: '带参数流' })
    await updateWorkflow(cwd, {
      novelId: 'nv-1', workflowId: created.id,
      parameters: [
        { key: 'topic', label: '选题', required: true },
        { key: 'style', label: '风格', defaultValue: '克制' },
      ],
    })
    await expect(startWorkflow(context(), { workflowId: created.id })).rejects.toThrow('请填写必填参数：选题')
    await expect(startWorkflow(context(), { workflowId: created.id, params: { topic: 'x', ghost: 'y' } }))
      .rejects.toThrow('未知运行参数：ghost')
    const started = await startWorkflow(context(), { workflowId: created.id, params: { topic: '雨夜剑客' } })
    expect(started.runId).toBeTruthy()
    const engineInput = mocks.engineStart.mock.calls[0]![0] as { run: WorkflowRun }
    expect(engineInput.run.params).toEqual({ topic: '雨夜剑客', style: '克制' })
    for (const entry of allActiveWorkflowRuns()) unregisterWorkflowRun(entry)
  })

  it('空白输入归一为未提供；非法 workflowId/输入/不存在定义/导入中分别拒绝', async () => {
    const created = await createWorkflow(cwd, { projectKind: 'novel', agentDir, novelId: 'nv-1', name: '工作流乙' })
    const started = await startWorkflow(context(), { workflowId: created.id, input: '   ' })
    const engineInput = mocks.engineStart.mock.calls[0]![0] as { run: WorkflowRun }
    expect(engineInput.run).not.toHaveProperty('input')
    expect(started.runId).toBeTruthy()
    for (const entry of allActiveWorkflowRuns()) unregisterWorkflowRun(entry)

    await expect(startWorkflow(context(), { workflowId: '../bad' })).rejects.toThrow('工作流 ID 无效')
    await expect(startWorkflow(context(), { workflowId: created.id, input: 42 })).rejects.toThrow('任务输入无效')
    await expect(startWorkflow(context(), { workflowId: created.id, input: 'a'.repeat(C().workflow.inputMaxLength + 1) })).rejects.toThrow('任务输入无效')
    await expect(startWorkflow(context(), { workflowId: created.id, input: 'a\0b' })).rejects.toThrow('任务输入无效')
    await expect(startWorkflow(context(), { workflowId: 'missing-id' })).rejects.toThrow(C().workflow.ui.notFound)

    mocks.isImportBusy.mockResolvedValueOnce(true)
    await expect(startWorkflow(context(), { workflowId: created.id })).rejects.toThrow('导入完成后再启动工作流')
    expect(mocks.engineStart).toHaveBeenCalledTimes(1)

    mocks.isImportBusy.mockResolvedValueOnce(true)
    await expect(ensureWorkflowStartAllowed('nv-1')).rejects.toThrow('正在导入')
    await expect(ensureWorkflowStartAllowed('nv-1')).resolves.toBeUndefined()
  })

  it('未注册代理 / 仅列表页作用域代理在图校验后拒绝启动', async () => {
    const base = starterWorkflowGraph()
    const graph: WorkflowGraph = {
      ...base,
      nodes: [
        { ...(base.nodes[0] as WorkflowPromptNode), agentId: 'ghost-agent' },
      ],
    }
    const created = await createWorkflow(cwd, { projectKind: 'novel', agentDir, novelId: 'nv-1', name: '坏代理' })
    const now = new Date().toISOString()
    await writeFile(join(workflowsDir(cwd), `${created.id}.json`), JSON.stringify({
      ...created, graph, updatedAt: now,
    }), 'utf-8')
    await expect(startWorkflow(context(), { workflowId: created.id })).rejects.toThrow('的代理无效：ghost-agent')
    expect(mocks.engineStart).not.toHaveBeenCalled()
  })

  it('同书并发启动只放行一条（受理锁覆盖异步窗口）', async () => {
    const created = await createWorkflow(cwd, { projectKind: 'novel', agentDir, novelId: 'nv-1', name: '并发流' })
    const results = await Promise.allSettled([
      startWorkflow(context(), { workflowId: created.id }),
      startWorkflow(context(), { workflowId: created.id }),
    ])
    expect(results.filter(item => item.status === 'fulfilled')).toHaveLength(1)
    const rejected = results.find(item => item.status === 'rejected') as PromiseRejectedResult
    expect(String(rejected.reason)).toContain(C().workflow.ui.activeRunHint)
    expect(mocks.engineStart).toHaveBeenCalledTimes(1)
  })

  it('pruneOldRuns 失败写警告日志且不影响启动结果', async () => {
    const created = await createWorkflow(cwd, { projectKind: 'novel', agentDir, novelId: 'nv-1', name: '清理失败' })
    mocks.pruneOldRuns.mockRejectedValueOnce(new Error('磁盘只读'))
    const started = await startWorkflow(context(), { workflowId: created.id })
    expect(started.runId).toMatch(/^run-/)
    await vi.waitFor(() => expect(mocks.writeLog).toHaveBeenCalledWith(
      'warn', 'workflow', expect.stringContaining('prune_old_runs_failed detail=磁盘只读'),
    ))
    expect(mocks.engineStart).toHaveBeenCalledTimes(1)
  })
})

describe('run-registry：按工作流/小说查询与外部中止', () => {
  function registryEntry(params: { novelId: string; runId: string; workflowId?: string; finished?: boolean }): Record<string, any> {
    const entry: Record<string, any> = {
      novelId: params.novelId,
      runId: params.runId,
      workflowId: params.workflowId ?? 'wf-1',
      finished: params.finished ?? false,
      aborted: 0,
      isFinished: () => entry.finished,
      run: () => makeRun(params.runId, starterWorkflowGraph()),
      abort: () => { entry.aborted += 1 },
      settled: Promise.resolve(),
    }
    return entry
  }

  it('hasActiveWorkflowRunForWorkflow / activeWorkflowRunsForNovel 按小说与工作流过滤并忽略已结束条目', () => {
    const activeA = registryEntry({ novelId: 'nv-reg-a', runId: 'run-a', workflowId: 'wf-1' })
    const activeA2 = registryEntry({ novelId: 'nv-reg-a', runId: 'run-a2', workflowId: 'wf-2' })
    const finishedA = registryEntry({ novelId: 'nv-reg-a', runId: 'run-a-finished', workflowId: 'wf-1', finished: true })
    const activeB = registryEntry({ novelId: 'nv-reg-b', runId: 'run-b', workflowId: 'wf-1' })
    const entries = [activeA, activeA2, finishedA, activeB]
    for (const entry of entries) registerWorkflowRun(entry as never)
    try {
      expect(hasActiveWorkflowRunForWorkflow('nv-reg-a', 'wf-1')).toBe(true)
      expect(hasActiveWorkflowRunForWorkflow('nv-reg-a', 'wf-2')).toBe(true)
      expect(hasActiveWorkflowRunForWorkflow('nv-reg-a', 'wf-3')).toBe(false)
      expect(hasActiveWorkflowRunForWorkflow('nv-reg-b', 'wf-2')).toBe(false)
      expect(activeWorkflowRunsForNovel('nv-reg-a').map(entry => entry.runId).sort())
        .toEqual(['run-a', 'run-a-finished', 'run-a2'])
      expect(activeWorkflowRunsForNovel('nv-reg-missing')).toEqual([])
    } finally {
      for (const entry of entries) unregisterWorkflowRun(entry as never)
    }
  })

  it('abortActiveWorkflow 仅中止未结束活动条目，缺失/已结束/跨小说返回 false', () => {
    const active = registryEntry({ novelId: 'nv-reg-c', runId: 'run-c' })
    const finished = registryEntry({ novelId: 'nv-reg-c', runId: 'run-c-finished', finished: true })
    const otherNovel = registryEntry({ novelId: 'nv-reg-d', runId: 'run-c' })
    const entries = [active, finished, otherNovel]
    for (const entry of entries) registerWorkflowRun(entry as never)
    try {
      expect(abortActiveWorkflow('nv-reg-c', 'run-missing')).toBe(false)
      expect(abortActiveWorkflow('nv-reg-c', 'run-c-finished')).toBe(false)
      expect(finished.aborted).toBe(0)
      expect(abortActiveWorkflow('nv-reg-c', 'run-c')).toBe(true)
      expect(active.aborted).toBe(1)
      expect(abortActiveWorkflow('nv-reg-e', 'run-c')).toBe(false)
      expect(otherNovel.aborted).toBe(0)
    } finally {
      for (const entry of entries) unregisterWorkflowRun(entry as never)
    }
  })
})

describe('abortWorkflow / 实时运行查询', () => {
  it('中止活动运行返回 true 并调用 entry.abort；重复/未知/非法 ID 返回 false 或抛错', async () => {
    const created = await createWorkflow(cwd, { projectKind: 'novel', agentDir, novelId: 'nv-1', name: '待中止' })
    const { runId } = await startWorkflow(context(), { workflowId: created.id })
    const entry = mocks.entries[0]!
    expect(await abortWorkflow({ novelId: 'nv-1' }, runId)).toBe(true)
    expect(entry.aborted).toBe(1)
    expect(hasActiveWorkflowRun('nv-1')).toBe(false)
    expect(await abortWorkflow({ novelId: 'nv-1' }, runId)).toBe(false)
    expect(await abortWorkflow({ novelId: 'nv-1' }, 'run-unknown')).toBe(false)
    await expect(abortWorkflow({ novelId: 'nv-1' }, '../bad')).rejects.toThrow('运行 ID 无效')
  })

  it('中止等待引擎收口超时：返回已受理并留痕，不永久阻塞 IPC', async () => {
    const originalTimeout = C().workflow.abortTimeoutMs
    C().workflow.abortTimeoutMs = 10
    const entry = {
      novelId: 'nv-1', runId: 'run-stuck', workflowId: 'wf-1', isFinished: () => false,
      run: () => makeRun('run-stuck', starterWorkflowGraph()),
      abort: vi.fn(),
      settled: new Promise<void>(() => undefined),
    }
    registerWorkflowRun(entry)
    try {
      await expect(abortWorkflow({ novelId: 'nv-1' }, 'run-stuck')).resolves.toBe(true)
      expect(entry.abort).toHaveBeenCalledTimes(1)
      expect(mocks.writeLog).toHaveBeenCalledWith(
        'warn', 'workflow', expect.stringContaining('workflow_abort_timeout novel=nv-1 run=run-stuck'),
      )
    } finally {
      C().workflow.abortTimeoutMs = originalTimeout
      unregisterWorkflowRun(entry)
    }
  })

  it('listWorkflowRunsWithLive 合并磁盘与活动运行（活动态覆盖同 ID）并按时间倒序', async () => {
    const graph = starterWorkflowGraph()
    const diskOld = makeRun('run-old', graph, { startedAt: '2026-01-01T00:00:00.000Z', status: 'completed' })
    const diskActive = makeRun('run-active', graph, { startedAt: '2026-01-02T00:00:00.000Z', status: 'running' })
    await writeRun(cwd, diskOld)
    await writeRun(cwd, diskActive)
    const liveRun: WorkflowRun = { ...diskActive, stats: { nodeRuns: 2, attempts: 3 } }
    const entry = {
      novelId: 'nv-1', runId: 'run-active', workflowId: 'wf-1', isFinished: () => false,
      run: () => liveRun, abort: () => undefined, settled: Promise.resolve(),
    }
    registerWorkflowRun(entry)
    try {
      const merged = await listWorkflowRunsWithLive(cwd, 'nv-1')
      expect(merged.map(run => run.runId)).toEqual(['run-active', 'run-old'])
      expect(merged[0]!.stats).toEqual({ nodeRuns: 2, attempts: 3 })
      expect(await getWorkflowRunDetail(cwd, 'nv-1', 'run-active')).toEqual(liveRun)
      expect(await getWorkflowRunDetail(cwd, 'nv-1', 'run-old')).toEqual(diskOld)
      expect(await getWorkflowRunDetail(cwd, 'nv-1', 'run-missing')).toBeNull()
      await expect(getWorkflowRunDetail(cwd, 'nv-1', '../bad')).rejects.toThrow('运行 ID 无效')
    } finally {
      unregisterWorkflowRun(entry)
    }
    // 注销后读盘仍是磁盘态
    const after = await getWorkflowRunDetail(cwd, 'nv-1', 'run-active')
    expect(after!.stats).toEqual({ nodeRuns: 0, attempts: 0 })
  })

  it('getWorkflowAttemptDetail 校验参数并读取尝试详情', async () => {
    const detail = {
      runId: 'run-1', nodeId: 'p-1', kind: 'prompt' as const, title: '执行', visit: 2, attempt: 3,
      status: 'completed' as const, startedAt: 't', prompt: 'p', conversation: [], sessionKey: 'wf:key',
    }
    await writeAttemptDetail(cwd, detail)
    expect(await getWorkflowAttemptDetail(cwd, 'run-1', 'p-1', 2, 3)).toEqual(detail)
    expect(await getWorkflowAttemptDetail(cwd, 'run-1', 'p-1', 2, 4)).toBeNull()
    await expect(getWorkflowAttemptDetail(cwd, '../bad', 'p-1', 1, 1)).rejects.toThrow('运行 ID 无效')
    await expect(getWorkflowAttemptDetail(cwd, 'run-1', '../bad', 1, 1)).rejects.toThrow('节点 ID 无效')
    await expect(getWorkflowAttemptDetail(cwd, 'run-1', 'p-1', 0, 1)).rejects.toThrow('尝试定位参数无效')
    await expect(getWorkflowAttemptDetail(cwd, 'run-1', 'p-1', 1, 1.5)).rejects.toThrow('尝试定位参数无效')
  })
})

describe('resumeWorkflow', () => {
  it('运行不存在或已终态时返回 null；活动运行冲突抛错', async () => {
    const graph = starterWorkflowGraph()
    await expect(resumeWorkflow(context(), 'run-missing')).resolves.toBeNull()
    await writeRun(cwd, makeRun('run-done', graph, { status: 'completed', finishedAt: 't' }))
    await expect(resumeWorkflow(context(), 'run-done')).resolves.toBeNull()
    expect(mocks.engineStart).not.toHaveBeenCalled()
    await expect(resumeWorkflow(context(), '../bad')).rejects.toThrow('运行 ID 无效')
  })

  it('图快照缺失/非法：运行条目标记 failed 并写明原因，返回 null', async () => {
    const graph = starterWorkflowGraph()
    await writeRun(cwd, makeRun('run-no-snap', graph, { status: 'running' }))
    await expect(resumeWorkflow(context(), 'run-no-snap')).resolves.toBeNull()
    const failed = await readRun(cwd, 'nv-1', 'run-no-snap')
    expect(failed).toMatchObject({ status: 'failed', terminalReason: '运行图快照缺失，无法恢复' })
    expect(failed!.finishedAt).toBeTruthy()
    expect(failed!.currentNodeId).toBeUndefined()

    await writeRun(cwd, makeRun('run-bad-snap', graph, { status: 'running' }))
    await mkdir(join(cwd, '.inkmind', C().paths.workflowRunsDir, 'run-bad-snap'), { recursive: true })
    await writeFile(join(cwd, '.inkmind', C().paths.workflowRunsDir, 'run-bad-snap', 'graph.json'), JSON.stringify({
      entryNodeId: 'x', nodes: [], edges: [],
    }), 'utf-8')
    await expect(resumeWorkflow(context(), 'run-bad-snap')).resolves.toBeNull()
    const bad = await readRun(cwd, 'nv-1', 'run-bad-snap')
    expect(bad).toMatchObject({ status: 'failed' })
    expect(bad!.terminalReason).toContain('运行图快照无效：工作流至少需要一个节点')
    expect(mocks.engineStart).not.toHaveBeenCalled()
  })

  it('检查点续跑：不重启入口，保留 currentNodeId；缺失时回退入口，并以 fresh=false 启动', async () => {
    const graph = starterWorkflowGraph()
    await writeRun(cwd, makeRun('run-resume', graph, { status: 'running', currentNodeId: 'r-1' }))
    await writeGraphSnapshot(cwd, 'run-resume', graph)
    const entry = await resumeWorkflow(context(), 'run-resume')
    expect(entry).toBeTruthy()
    expect(mocks.engineStart).toHaveBeenCalledTimes(1)
    const input = mocks.engineStart.mock.calls[0]![0] as Record<string, any>
    expect(input.fresh).toBe(false)
    expect(input.run).toMatchObject({ runId: 'run-resume', status: 'running', currentNodeId: 'r-1' })

    for (const active of allActiveWorkflowRuns()) unregisterWorkflowRun(active)
    await writeRun(cwd, makeRun('run-resume-no-current', graph, { status: 'pending', currentNodeId: undefined }))
    await writeGraphSnapshot(cwd, 'run-resume-no-current', graph)
    await resumeWorkflow(context(), 'run-resume-no-current')
    const second = mocks.engineStart.mock.calls[1]![0] as Record<string, any>
    expect(second.run.currentNodeId).toBe(graph.entryNodeId)
  })

  it('活动运行冲突直接拒绝 resume', async () => {
    const graph = starterWorkflowGraph()
    await writeRun(cwd, makeRun('run-resume-active', graph, { status: 'running' }))
    await writeGraphSnapshot(cwd, 'run-resume-active', graph)
    const active = {
      novelId: 'nv-1', runId: 'run-other', workflowId: 'wf-1', isFinished: () => false,
      run: () => makeRun('run-other', graph), abort: () => undefined, settled: Promise.resolve(),
    }
    registerWorkflowRun(active)
    try {
      await expect(resumeWorkflow(context(), 'run-resume-active')).rejects.toThrow(C().workflow.ui.activeRunHint)
    } finally {
      unregisterWorkflowRun(active)
    }
  })

  it('快照图引用未注册代理时拒绝续跑', async () => {
    const base = starterWorkflowGraph()
    const graph: WorkflowGraph = {
      ...base,
      nodes: [
        { ...(base.nodes[0] as WorkflowPromptNode), agentId: 'ghost-agent' },
      ],
    }
    await writeRun(cwd, makeRun('run-ghost', graph, { status: 'running' }))
    await writeGraphSnapshot(cwd, 'run-ghost', graph)
    await expect(resumeWorkflow(context(), 'run-ghost')).rejects.toThrow('的代理无效：ghost-agent')
    expect(mocks.engineStart).not.toHaveBeenCalled()
  })
})
