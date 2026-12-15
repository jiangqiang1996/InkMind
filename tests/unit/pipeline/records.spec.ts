// 运行记录与事件日志的持久层韧性：写盘失败只留痕不中断运行、损坏数据跳过不拖垮整表、修剪按保留策略裁剪
//
// 真源 src/main/pipeline/records.ts：落盘形态 `.inkmind/pipeline-runs/<runId>/`
// （events.jsonl 追加写 + plan.json 编译快照 + units/<unitKey>.json 单元分片 + run.json 终态摘要）。
// 基础落盘与读取路径由 definition-store.spec.ts 覆盖，本文件只钉故障面与损坏面。
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as FsPromises from 'node:fs/promises'
import type * as LoggerModule from '../../../src/main/logger.js'
import {
  abortPausedRun,
  alignPausedRunRetryAt,
  appendEvent,
  appendEventStrict,
  endRunLease,
  flushUnitShards,
  hasPausedRun,
  hasForeignLiveLease,
  isRunLeaseLive,
  listRuns,
  newRunId,
  pruneRunDirs,
  readAllUnitShards,
  readAuthoringState,
  readEvents,
  readPlanSnapshot,
  readRun,
  readRunUnit,
  readUnitShard,
  recoverInterruptedRuns,
  replayRun,
  runDir,
  startRunLease,
  touchRunLease,
  writePlanSnapshot,
  writeAuthoringState,
  writeRunSummary,
  writeUnitShard,
} from '../../../src/main/pipeline/records.js'
import { C } from '../../../src/shared/app-config.js'
import type { PipelineRun, PipelineUnitPlanSet, PipelineUnitResult } from '../../../src/shared/types/pipeline.js'
import type { AuthoringState } from '../../../src/main/pipeline/records.js'
import {
  acquirePipelineStartLock,
  releasePipelineStartLock,
} from '../../../src/main/pipeline/start-lock.js'

// ── 故障注入（stat / rm / append / 留痕通道）────────────────────────
const faults = vi.hoisted(() => ({
  statFailures: new Set<string>(),
  rmFailures: new Set<string>(),
  appendFailures: new Set<string>(),
  logThrows: false,
}))
const logs = vi.hoisted(() => [] as string[])

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  const nameOf = (target: string): string => String(target).split(/[\\/]/).pop() ?? ''
  return {
    ...actual,
    stat: (target: string) => (faults.statFailures.has(nameOf(target))
      ? Promise.reject(Object.assign(new Error('stat 故障注入'), { code: 'EACCES' }))
      : actual.stat(target)),
    rm: (target: string, options?: { recursive?: boolean; force?: boolean }) => (faults.rmFailures.has(nameOf(target))
      ? Promise.reject(Object.assign(new Error('rm 故障注入'), { code: 'EBUSY' }))
      : actual.rm(target, options)),
    appendFile: (target: string, data: string, options?: { encoding?: BufferEncoding }) => (faults.appendFailures.has(nameOf(target))
      ? Promise.reject(Object.assign(new Error('append 故障注入'), { code: 'ENOSPC' }))
      : actual.appendFile(target, data, options)),
  }
})

vi.mock('../../../src/main/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof LoggerModule>()
  return {
    ...actual,
    writeLog: (level: string, scope: string, message: string) => {
      logs.push(`${level}|${scope}|${message}`)
      if (faults.logThrows) throw new Error('日志通道故障注入')
    },
  }
})

// ── 夹具 ──────────────────────────────────────────────────────────
const runsRoot = (root: string): string => join(root, '.inkmind', C().paths.pipelineRunsDir)

const unit = (key: string): PipelineUnitResult => ({
  key,
  status: 'completed',
  label: key,
  agentId: 'writer',
  blockPath: ['写正文', key],
  startedAt: '2026-01-01T00:00:00.000Z',
  finishedAt: '2026-01-01T00:01:00.000Z',
})

const run = (runId: string, novelId = 'n1'): PipelineRun => ({
  runId,
  pipelineId: 'p1',
  novelId,
  status: 'completed',
  schemaVersion: 2,
  startedAt: '2026-01-01T00:00:00.000Z',
  finishedAt: '2026-01-01T00:10:00.000Z',
  pipelineName: '测试流水线',
  units: { a: unit('a'), b: unit('b') },
  plannedUnitCount: 2,
  attempt: 1,
  resumeCount: 0,
  activeMs: 0,
  stats: {
    tokens: { input: 0, output: 0, cacheRead: 0 },
    modelCalls: 2,
    repairRounds: 0,
    failedUnits: 0,
  },
})

const emptyPlan = (): PipelineUnitPlanSet => ({
  units: [],
  edges: [],
  warnings: [],
  estimate: { unitCount: 0, modelCallEstimate: 0, chapters: [] },
})

const authoringState = (): AuthoringState => ({
  generation: 2,
  definition: {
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
  },
  currentPlan: crashPlan(),
  history: [{
    generation: 1,
    plan: emptyPlan(),
    selectedStages: ['outline'],
    batchIndex: 0,
    inventoryHash: 'h1',
    assessment: { complete: false },
    noProgressCount: 0,
    settledAt: '2026-01-01T00:01:00.000Z',
  }],
  priorAssessment: { complete: false },
  noProgressCount: 0,
  selectedStages: ['body'],
  batchIndex: 1,
  inventoryHash: 'h2',
  completionRequested: false,
  completionVerificationPending: false,
})

/** 崩溃恢复用计划快照：a/b 两个单元的 key/标签/归属/块路径齐备（恢复器据此重建无分片的单元） */
const crashPlan = (): PipelineUnitPlanSet => ({
  units: ['a', 'b'].map(key => ({
    key,
    blockPath: ['写正文', key],
    agentId: 'writer',
    task: { kind: 'task', id: key, goal: `单元${key}`, agentId: 'writer' },
    reads: [],
    inputs: [],
    acceptance: { hard: [], style: [], maxQualityRepairs: 1 },
    fingerprint: `fp-${key}`,
    writes: [],
  })),
  edges: [],
  warnings: [],
  estimate: { unitCount: 2, modelCallEstimate: 0, chapters: [] },
})

/** 写入运行目录并显式给定 mtime（修剪顺序只认 mtime，同毫秒建目录无法稳定排序） */
const seedRunDirs = async (count: number, prefix = 'r'): Promise<string[]> => {
  const names: string[] = []
  for (let index = 0; index < count; index += 1) {
    const name = `${prefix}${String(index).padStart(3, '0')}`
    const dir = join(runsRoot(cwd), name)
    await mkdir(dir, { recursive: true })
    const when = new Date(Date.UTC(2026, 0, 1, 0, 0, index))
    await utimes(dir, when, when)
    names.push(name)
  }
  return names
}

let cwd: string

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'inkmind-records-'))
  await mkdir(join(cwd, '.inkmind'), { recursive: true })
  logs.length = 0
  faults.statFailures.clear()
  faults.rmFailures.clear()
  faults.appendFailures.clear()
  faults.logThrows = false
})

afterEach(async () => {
  faults.statFailures.clear()
  faults.rmFailures.clear()
  faults.appendFailures.clear()
  faults.logThrows = false
  await rm(cwd, { recursive: true, force: true })
})

describe('运行目录边界', () => {
  it('runId 只允许单个普通路径段，越界与内部锁名一律拒绝', () => {
    expect(runDir(cwd, 'r1')).toBe(join(cwd, '.inkmind', C().paths.pipelineRunsDir, 'r1'))
    for (const runId of ['', '.', '..', '../escape', 'r/child', 'r\\child', '.start.lock', '.hidden', 'C:\\escape', 'r:stream', 'r.']) {
      expect(() => runDir(cwd, runId), runId).toThrow('流水线运行 ID 无效')
    }
  })
})

describe('写盘失败只留痕不中断运行', () => {
  it('事件追加失败（运行目录被同路径文件占位）留痕且不抛错', async () => {
    await mkdir(runsRoot(cwd), { recursive: true })
    await writeFile(runDir(cwd, 'r-append'), '占位文件', 'utf-8')
    await expect(appendEvent(cwd, { runId: 'r-append', at: '2026-01-01T00:00:00.000Z', type: 'run-started' }))
      .resolves.toBeUndefined()
    expect(logs.join('\n')).toContain('records_append_event_failed')
    expect(await readEvents(cwd, 'r-append')).toEqual([])
  })

  it('关键事件确认落盘失败返回 false，普通追加仍保持不中断语义', async () => {
    faults.appendFailures.add('events.jsonl')
    await expect(appendEventStrict(cwd, {
      runId: 'r-append-strict',
      at: '2026-01-01T00:00:00.000Z',
      type: 'run-aborted',
    })).resolves.toBe(false)
    await expect(appendEvent(cwd, {
      runId: 'r-append-soft',
      at: '2026-01-01T00:00:00.000Z',
      type: 'run-started',
    })).resolves.toBeUndefined()
    expect(logs.join('\n')).toContain('records_append_event_failed')
  })

  it('事件读取遇到非缺失类失败（事件文件是目录）留痕并返回空列表', async () => {
    await mkdir(join(runDir(cwd, 'r-read'), 'events.jsonl'), { recursive: true })
    expect(await readEvents(cwd, 'r-read')).toEqual([])
    expect(logs.join('\n')).toContain('records_read_events_failed')
  })

  it('计划快照写入失败留痕并返回 false（引擎据此 fail-closed）', async () => {
    await mkdir(runsRoot(cwd), { recursive: true })
    await writeFile(runDir(cwd, 'r-plan'), '占位文件', 'utf-8')
    await expect(writePlanSnapshot(cwd, 'r-plan', emptyPlan())).resolves.toBe(false)
    expect(logs.join('\n')).toContain('records_write_plan_failed')
  })

  it.each([
    ['缺 task', { units: [{ key: 'a' }], edges: [], warnings: [], estimate: { unitCount: 1, modelCallEstimate: 1, chapters: [] } }],
    ['goal 非字符串', { units: [{ key: 'a', task: { kind: 'task', id: 'a', goal: 42, agentId: 'writer' } }], edges: [], warnings: [], estimate: { unitCount: 1, modelCallEstimate: 1, chapters: [] } }],
    ['edges 形状损坏', { units: [], edges: [['a']], warnings: [], estimate: { unitCount: 0, modelCallEstimate: 0, chapters: [] } }],
    ['estimate 缺 chapters', { units: [], edges: [], warnings: [], estimate: { unitCount: 0, modelCallEstimate: 0 } }],
  ])('恢复计划快照%s：返回 null 并留痕，不把损坏形状带入 recover/readRun', async (_label, value) => {
    const runId = 'r-plan-invalid'
    await mkdir(runDir(cwd, runId), { recursive: true })
    await writeFile(join(runDir(cwd, runId), 'plan.json'), JSON.stringify(value), 'utf-8')
    expect(await readPlanSnapshot(cwd, runId)).toBeNull()
    expect(logs.join('\n')).toContain('records_read_plan_invalid')
  })

  it('计划快照可回读，缺失或损坏都返回 null', async () => {
    await writePlanSnapshot(cwd, 'r-plan-ok', emptyPlan())
    expect(await readPlanSnapshot(cwd, 'r-plan-ok')).toEqual(emptyPlan())
    expect(await readPlanSnapshot(cwd, 'r-plan-none')).toBeNull()
    await mkdir(runDir(cwd, 'r-plan-bad'), { recursive: true })
    await writeFile(join(runDir(cwd, 'r-plan-bad'), 'plan.json'), '{ 坏 JSON', 'utf-8')
    expect(await readPlanSnapshot(cwd, 'r-plan-bad')).toBeNull()
  })

  it('计划快照支持剧本上下文与剧本格式判定（剧本流水线可恢复）', async () => {
    const plan = crashPlan()
    plan.units[0]!.reads = [{ of: 'script-context' }]
    plan.units[0]!.acceptance = {
      hard: [{ kind: 'script-format' }, { kind: 'script-format', path: '剧本/正文/0001-开端.script' }],
      style: [],
      maxQualityRepairs: 1,
    }
    await writePlanSnapshot(cwd, 'r-plan-script', plan)
    expect(await readPlanSnapshot(cwd, 'r-plan-script')).toEqual(plan)
    // path 非字符串属损坏形状：恢复侧 fail-closed
    const broken = crashPlan()
    broken.units[0]!.acceptance = { hard: [{ kind: 'script-format', path: 1 } as never], style: [], maxQualityRepairs: 1 }
    await mkdir(runDir(cwd, 'r-plan-script-bad'), { recursive: true })
    await writeFile(join(runDir(cwd, 'r-plan-script-bad'), 'plan.json'), JSON.stringify(broken), 'utf-8')
    expect(await readPlanSnapshot(cwd, 'r-plan-script-bad')).toBeNull()
  })

  it('计划快照的验收契约支持 chapter-title-unique（章纲标题唯一）判定项', async () => {
    const plan = crashPlan()
    plan.units[0]!.acceptance = {
      hard: [
        { kind: 'dir-nonempty', path: '章纲/', minEntries: 1 },
        { kind: 'chapter-title-unique', path: '章纲/' },
      ],
      style: [],
      maxQualityRepairs: 1,
    }
    await writePlanSnapshot(cwd, 'r-plan-unique', plan)
    expect(await readPlanSnapshot(cwd, 'r-plan-unique')).toEqual(plan)
    // 缺 path 的 chapter-title-unique 属损坏形状：恢复侧 fail-closed
    const broken = crashPlan()
    broken.units[0]!.acceptance = { hard: [{ kind: 'chapter-title-unique' } as never], style: [], maxQualityRepairs: 1 }
    await mkdir(runDir(cwd, 'r-plan-unique-bad'), { recursive: true })
    await writeFile(join(runDir(cwd, 'r-plan-unique-bad'), 'plan.json'), JSON.stringify(broken), 'utf-8')
    expect(await readPlanSnapshot(cwd, 'r-plan-unique-bad')).toBeNull()
  })

  it('自动创作状态写入 plan.json，并可回读完整状态与当前代计划', async () => {
    const state = authoringState()
    await expect(writeAuthoringState(cwd, 'r-authoring', state)).resolves.toBe(true)
    expect(await readAuthoringState(cwd, 'r-authoring')).toEqual(state)
    expect(await readPlanSnapshot(cwd, 'r-authoring')).toEqual(state.currentPlan)
    expect(await readAuthoringState(cwd, 'r-authoring-missing')).toBeNull()
    await mkdir(runDir(cwd, 'r-authoring-invalid'), { recursive: true })
    await writeFile(join(runDir(cwd, 'r-authoring-invalid'), 'plan.json'), JSON.stringify({ ...state, noProgressCount: -1 }), 'utf-8')
    expect(await readAuthoringState(cwd, 'r-authoring-invalid')).toBeNull()
    expect(await readPlanSnapshot(cwd, 'r-authoring-invalid')).toBeNull()
  })

  it('自动创作快照写入失败留痕并返回 false', async () => {
    await mkdir(runsRoot(cwd), { recursive: true })
    await writeFile(runDir(cwd, 'r-authoring-bad'), '占位文件', 'utf-8')
    await expect(writeAuthoringState(cwd, 'r-authoring-bad', authoringState())).resolves.toBe(false)
    expect(logs.join('\n')).toContain('records_write_authoring_state_failed')
  })

  it('运行摘要写入失败留痕且不抛错', async () => {
    await mkdir(runsRoot(cwd), { recursive: true })
    await writeFile(runDir(cwd, 'r-run'), '占位文件', 'utf-8')
    await expect(writeRunSummary(cwd, run('r-run'))).resolves.toBeUndefined()
    expect(logs.join('\n')).toContain('records_write_run_failed')
    expect(await readRun(cwd, 'n1', 'r-run')).toBeNull()
  })

  it('单元分片写入失败（units 路径被同路径文件占位）留痕且不抛错', async () => {
    await mkdir(runDir(cwd, 'r-unit'), { recursive: true })
    await writeFile(join(runDir(cwd, 'r-unit'), 'units'), '占位文件', 'utf-8')
    await expect(writeUnitShard(cwd, 'r-unit', unit('a'))).resolves.toBeUndefined()
    expect(logs.join('\n')).toContain('records_write_unit_failed')
    expect(await readUnitShard(cwd, 'r-unit', 'a')).toBeNull()
  })

  it('留痕通道自身抛错不污染写盘队列：同一单元的后续快照照常落盘', async () => {
    await mkdir(runDir(cwd, 'r-log'), { recursive: true })
    await writeFile(join(runDir(cwd, 'r-log'), 'units'), '占位文件', 'utf-8')
    faults.logThrows = true
    // 先让失败写入完整结算（日志通道抛错只被内部 catch 吞掉，写盘队列不得被污染）
    await expect(writeUnitShard(cwd, 'r-log', unit('a'))).resolves.toBeUndefined()
    faults.logThrows = false
    expect(logs.join('\n')).toContain('records_write_unit_failed')

    await rm(join(runDir(cwd, 'r-log'), 'units'))
    await expect(writeUnitShard(cwd, 'r-log', unit('a'))).resolves.toBeUndefined()
    expect((await readUnitShard(cwd, 'r-log', 'a'))?.key).toBe('a')
  })

  it('同 runId 的事件队列：一次入队失败不阻断后续事件追加', async () => {
    const broken = appendEvent(undefined as unknown as string, {
      runId: 'r-queue',
      at: '2026-01-01T00:00:00.000Z',
      type: 'run-started',
    })
    const recovered = appendEvent(cwd, {
      runId: 'r-queue',
      at: '2026-01-01T00:00:01.000Z',
      type: 'unit-started',
      unitKey: 'a',
    })
    const settled = await Promise.allSettled([broken, recovered])
    // 写盘失败只落在留痕面：返回的 promise 永不被拒，队列后续项照常执行
    expect(settled.map(item => item.status)).toEqual(['fulfilled', 'fulfilled'])
    expect(logs.join('\n')).toContain('records_append_event_failed')
    expect(await readEvents(cwd, 'r-queue')).toEqual([
      { runId: 'r-queue', at: '2026-01-01T00:00:01.000Z', type: 'unit-started', unitKey: 'a' },
    ])
  })
})

describe('损坏数据跳过不拖垮整表', () => {
  it('分片缺失、key 不匹配与 JSON 损坏都返回 null', async () => {
    await writeUnitShard(cwd, 'r-shard', unit('b'))
    expect(await readUnitShard(cwd, 'r-shard', 'a')).toBeNull()
    expect(await readUnitShard(cwd, 'r-shard', '不存在')).toBeNull()
    await writeFile(join(runDir(cwd, 'r-shard'), 'units', 'c.json'), '{ 坏 JSON', 'utf-8')
    expect(await readUnitShard(cwd, 'r-shard', 'c')).toBeNull()
  })

  it('分片目录缺失时整轮读取返回空表', async () => {
    expect(await readAllUnitShards(cwd, 'r-shard-none')).toEqual({})
  })

  it('run.json 内容不是对象时跳过，合法记录不受牵连', async () => {
    await writeRunSummary(cwd, run('r-ok'))
    await mkdir(runDir(cwd, 'r-null'), { recursive: true })
    await writeFile(join(runDir(cwd, 'r-null'), 'run.json'), 'null', 'utf-8')
    await mkdir(runDir(cwd, 'r-text'), { recursive: true })
    await writeFile(join(runDir(cwd, 'r-text'), 'run.json'), '"不是记录"', 'utf-8')
    expect((await listRuns(cwd, 'n1')).map(item => item.runId)).toEqual(['r-ok'])
  })

  it('缺少 run.json 的运行目录在列表里被跳过', async () => {
    await writeRunSummary(cwd, run('r-ok'))
    await mkdir(runDir(cwd, 'r-empty'), { recursive: true })
    expect((await listRuns(cwd, 'n1')).map(item => item.runId)).toEqual(['r-ok'])
  })

  it('运行根目录不可读时列表留痕并返回空列表', async () => {
    await writeFile(runsRoot(cwd), '占位文件', 'utf-8')
    expect(await listRuns(cwd, 'n1')).toEqual([])
    expect(logs.join('\n')).toContain('records_list_runs_failed')
  })

  it('运行详情按单元分片重建单元，摘要里的 units 不作数', async () => {
    await writeRunSummary(cwd, run('r-detail'))
    await writeUnitShard(cwd, 'r-detail', unit('a'))
    const detail = await readRun(cwd, 'n1', 'r-detail')
    expect(Object.keys(detail?.units ?? {})).toEqual(['a'])
    expect(detail?.status).toBe('completed')
  })

  it('摘要恒不带单元对话：对话只在分片里，单单元视图只读目标分片', async () => {
    const chatty = {
      ...unit('a'),
      conversation: [{ id: 'm1', role: 'assistant' as const, content: '很长的对话', timestamp: '2026-01-01T00:00:00.000Z' }],
    }
    await writeRunSummary(cwd, { ...run('r-slim'), units: { a: chatty } })
    const raw = JSON.parse(await readFile(join(runDir(cwd, 'r-slim'), 'run.json'), 'utf-8')) as {
      units: Record<string, { conversation?: unknown }>
    }
    expect(raw.units.a?.conversation).toBeUndefined()
    await writeUnitShard(cwd, 'r-slim', chatty)
    const detail = await readRunUnit(cwd, 'n1', 'r-slim', 'a')
    expect(detail?.unit?.conversation).toHaveLength(1)
    expect(detail?.run.units.a?.conversation).toHaveLength(1)
  })

  it('运行详情读取失败（run.json 是目录）留痕并返回 null', async () => {
    await mkdir(join(runDir(cwd, 'r-detail-bad'), 'run.json'), { recursive: true })
    expect(await readRun(cwd, 'n1', 'r-detail-bad')).toBeNull()
    expect(logs.join('\n')).toContain('records_read_run_failed')
  })
})

describe('运行目录保留策略', () => {
  it('mtime 取不到的运行目录按最旧计并被修剪', async () => {
    const keep = C().pipeline.runtime.runRetentionLimit
    const names = await seedRunDirs(keep + 1)
    const oldest = names[0]
    const noMtime = names[names.length - 1]
    faults.statFailures.add(noMtime)
    await pruneRunDirs(cwd)
    const remaining = await readdir(runsRoot(cwd))
    expect(remaining).not.toContain(noMtime)
    expect(remaining).toContain(oldest)
    expect(remaining.length).toBe(keep)
  })

  it('有事件日志但缺 run.json 的崩溃残留不按容量清理（可恢复优先）', async () => {
    const keep = C().pipeline.runtime.runRetentionLimit
    const names = await seedRunDirs(keep + 1)
    const crash = names[names.length - 1]!
    await writeFile(join(runDir(cwd, crash), 'events.jsonl'), '{"type":"run-created"}\n', 'utf-8')
    await pruneRunDirs(cwd)
    const remaining = await readdir(runsRoot(cwd))
    expect(remaining).toContain(crash)
    expect(remaining.length).toBe(keep)
  })

  it('单个运行目录删除失败不影响其它目录的修剪', async () => {
    const keep = C().pipeline.runtime.runRetentionLimit
    const names = await seedRunDirs(keep + 2)
    const failing = names[0]
    const removed = names[1]
    faults.rmFailures.add(failing)
    await pruneRunDirs(cwd)
    const remaining = await readdir(runsRoot(cwd))
    expect(remaining).toContain(failing)
    expect(remaining).not.toContain(removed)
    expect(remaining.length).toBe(keep + 1)
  })

  it('存活租约的运行目录不参与修剪（CLI 与桌面端可并存于同一工作空间）', async () => {
    const keep = C().pipeline.runtime.runRetentionLimit
    const names = await seedRunDirs(keep + 1)
    const live = names[0]
    startRunLease(cwd, live)
    try {
      await pruneRunDirs(cwd)
      const remaining = await readdir(runsRoot(cwd))
      expect(remaining).toContain(live)
      // 多删掉一个非活目录以维持保留数量（活运行占一个名额）
      expect(remaining).not.toContain(names[1])
      expect(remaining.length).toBe(keep)
    } finally {
      endRunLease(cwd, live)
    }
  })

  it('运行根目录不可读时修剪留痕且不抛错', async () => {
    await writeFile(runsRoot(cwd), '占位文件', 'utf-8')
    await expect(pruneRunDirs(cwd)).resolves.toBeUndefined()
    expect(logs.join('\n')).toContain('records_prune_runs_failed')
    expect(await stat(runsRoot(cwd))).toBeTruthy()
  })
})

describe('崩溃恢复（未收口运行凭事件日志复原）', () => {
  /** 构造一次「跑到 b 时进程退出」的现场：a 完成，b 启动后无终态 */
  const seedCrash = async (runId: string, meta: Record<string, unknown> = {}): Promise<void> => {
    await appendEvent(cwd, {
      runId,
      at: '2026-01-01T00:00:00.000Z',
      type: 'run-created',
      payload: {
        unitCount: 2,
        novelId: 'n1',
        pipelineId: 'p1',
        pipelineName: '测试流水线',
        startedAt: '2026-01-01T00:00:00.000Z',
        ...meta,
      },
    })
    // 计划快照存在时恢复器走「凭计划补标签/归属/块路径」的路径（真实运行在启动时即写 plan.json）
    await writePlanSnapshot(cwd, runId, crashPlan())
    await appendEvent(cwd, { runId, at: '2026-01-01T00:00:01.000Z', type: 'unit-started', unitKey: 'a' })
    await writeUnitShard(cwd, runId, unit('a'))
    await appendEvent(cwd, { runId, at: '2026-01-01T00:00:02.000Z', type: 'unit-settled', unitKey: 'a', payload: { status: 'completed' } })
    await appendEvent(cwd, { runId, at: '2026-01-01T00:00:03.000Z', type: 'unit-started', unitKey: 'b' })
  }

  it('列表前自动恢复：运行可见、在途单元归一 interrupted、附可读续跑原因', async () => {
    await seedCrash('r-crash')
    const runs = await listRuns(cwd, 'n1')
    const recovered = runs.find(item => item.runId === 'r-crash')
    expect(recovered?.status).toBe('paused')
    expect(recovered?.pauseReason).toBe('recovery')
    expect(recovered?.units.a?.status).toBe('completed')
    expect(recovered?.units.b?.status).toBe('interrupted')
    expect(recovered?.terminalReason).toContain('暂停')
    expect(logs.join('\n')).toContain('run_recovered')
    // 幂等：再次列举不重复恢复、记录不变
    const again = await listRuns(cwd, 'n1')
    expect(again.find(item => item.runId === 'r-crash')?.units.b?.status).toBe('interrupted')
  })

  it('终态事件写盘失败但 run.json 已收口：以摘要为准，不把已完成改判 paused', async () => {
    await seedCrash('r-terminal')
    await writeUnitShard(cwd, 'r-terminal', unit('b'))
    await writeRunSummary(cwd, run('r-terminal'))
    const detail = await readRun(cwd, 'n1', 'r-terminal')
    expect(detail?.status).toBe('completed')
    expect(detail?.units.b?.status).toBe('completed')
    const runs = await listRuns(cwd, 'n1')
    expect(runs.find(item => item.runId === 'r-terminal')?.status).toBe('completed')
  })

  it('事件重放：run-resumed 回到运行态并清空暂停字段（崩溃恢复不会误判为已暂停）', () => {
    const run = replayRun([
      { runId: 'r', at: '2026-01-01T00:00:00.000Z', type: 'run-created', payload: { pipelineId: 'p1', unitCount: 1, startedAt: '2026-01-01T00:00:00.000Z' } },
      { runId: 'r', at: '2026-01-01T00:00:01.000Z', type: 'run-paused', payload: { pauseReason: 'network', pausedAt: '2026-01-01T00:00:01.000Z', reason: '断网' } },
      { runId: 'r', at: '2026-01-01T00:00:02.000Z', type: 'run-resumed', payload: { attempt: 2 } },
    ], 'r', 'n1')
    expect(run?.status).toBe('running')
    expect(run?.attempt).toBe(2)
    expect(run?.resumeCount).toBe(1)
    expect(run?.pauseReason).toBeUndefined()
    expect(run?.pausedAt).toBeUndefined()
    expect(run?.retryAt).toBeUndefined()
    expect(run?.terminalReason).toBeUndefined()
    expect(run?.lastError).toBeUndefined()
  })

  it('跨进程租约：其它存活进程持有时拒绝启动；失效 PID 不阻断', async () => {
    await mkdir(runDir(cwd, 'r-live'), { recursive: true })
    await writeFile(join(runDir(cwd, 'r-live'), 'lease.json'), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), 'utf-8')
    // 自己的租约不算外部占用
    expect(await hasForeignLiveLease(cwd)).toBe(false)
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => undefined, 5000)'], { stdio: 'ignore' })
    try {
      await writeFile(join(runDir(cwd, 'r-live'), 'lease.json'), JSON.stringify({ pid: child.pid, at: new Date().toISOString() }), 'utf-8')
      expect(await hasForeignLiveLease(cwd)).toBe(true)
    } finally {
      child.kill()
    }
    await writeFile(join(runDir(cwd, 'r-live'), 'lease.json'), JSON.stringify({ pid: 999999, at: new Date().toISOString() }), 'utf-8')
    expect(await hasForeignLiveLease(cwd)).toBe(false)
  })

  it('readRun 对未收口运行先恢复再读取（续跑来源不依赖列表调用过）', async () => {    await seedCrash('r-crash-read')
    const detail = await readRun(cwd, 'n1', 'r-crash-read')
    expect(detail?.pipelineId).toBe('p1')
    expect(detail?.units.b?.status).toBe('interrupted')
  })

  it('无 run-created 目录遇当前新鲜启动锁：不得删除可能延迟写入的活租约', async () => {
    const runId = 'r-fresh-lock-no-created'
    await mkdir(runDir(cwd, runId), { recursive: true })
    await writeFile(join(runDir(cwd, runId), 'lease.json'), JSON.stringify({ pid: process.pid, at: '2026-01-01T00:00:00.000Z' }), 'utf-8')
    expect(acquirePipelineStartLock(cwd, runId)).toBe(true)
    try {
      expect(await recoverInterruptedRuns(cwd, 'n1')).toBe(0)
      await expect(stat(join(runDir(cwd, runId), 'lease.json'))).resolves.toBeTruthy()
      await expect(stat(join(cwd, '.inkmind', C().paths.pipelineRunsDir, '.start.lock'))).resolves.toBeTruthy()
    } finally {
      releasePipelineStartLock(cwd, runId)
    }
  })

  it('无 run-created 事件的目录不恢复（旧 schema 不迁移）', async () => {
    await mkdir(runDir(cwd, 'r-no-start'), { recursive: true })
    await appendEvent(cwd, { runId: 'r-no-start', at: '2026-01-01T00:00:00.000Z', type: 'unit-started', unitKey: 'a' })
    const runs = await listRuns(cwd, 'n1')
    expect(runs.map(item => item.runId)).toEqual([])
  })

  it('run-created 缺流水线标识（缺失或空串）的目录不恢复：归属不明不猜', async () => {
    await seedCrash('r-no-pipeline', { pipelineId: '' })
    await seedCrash('r-bad-pipeline', { pipelineId: 42 })
    expect((await listRuns(cwd, 'n1')).map(item => item.runId)).toEqual([])
  })

  it('事件带往期书号（导入换新书号）照常恢复并归一为当前小说', async () => {
    // 归属判据是运行记录所在目录（<小说>/.inkmind/pipeline-runs），不是事件里的书号：
    // 导出→导入必然换新书号，以书号归属会让导入后的运行历史整组不可见
    await seedCrash('r-imported', { novelId: 'n2' })
    const runs = await listRuns(cwd, 'n1')
    expect(runs.map(item => item.runId)).toEqual(['r-imported'])
    expect(runs[0].novelId).toBe('n1')
  })

  it('恢复器直接调用返回恢复条数（健康目录不计入）', async () => {
    await writeRunSummary(cwd, run('r-ok'))
    await seedCrash('r-crash-count')
    expect(await recoverInterruptedRuns(cwd, 'n1')).toBe(1)
    expect(await recoverInterruptedRuns(cwd, 'n1')).toBe(0)
  })

  it('崩溃残留的启动锁随恢复回收：陈旧元数据按 runId 回收，活内核锁与他 run 的锁不动', async () => {
    const lockPath = join(cwd, '.inkmind', C().paths.pipelineRunsDir, '.start.lock')
    await seedCrash('r-crash-lock')
    // PID 已被复用也只是元数据；内核锁释放后，恢复器可在锁内安全回收陈旧记录
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, runId: 'r-crash-lock', at: new Date(Date.now() - C().pipeline.runtime.startLockResumeGraceMs - 1_000).toISOString() }), 'utf-8')
    expect(await recoverInterruptedRuns(cwd, 'n1')).toBe(1)
    await expect(stat(lockPath)).rejects.toThrow()
    // 新鲜内核锁代表另一进程正在续跑，恢复器不得回收
    await seedCrash('r-crash-lock-3')
    expect(acquirePipelineStartLock(cwd, 'r-crash-lock-3')).toBe(true)
    await recoverInterruptedRuns(cwd, 'n1')
    await expect(stat(lockPath)).resolves.toBeTruthy()
    releasePipelineStartLock(cwd, 'r-crash-lock-3')
    // runId 不匹配的活锁属于另一个运行，恢复器不得误删
    await seedCrash('r-crash-lock-2')
    expect(acquirePipelineStartLock(cwd, 'r-other-live')).toBe(true)
    await recoverInterruptedRuns(cwd, 'n1')
    await expect(stat(lockPath)).resolves.toBeTruthy()
    releasePipelineStartLock(cwd, 'r-other-live')
  })

  it('活运行（租约由存活进程持有）不被恢复：运行中的中间态不是崩溃残留', async () => {
    await seedCrash('r-live')
    startRunLease(cwd, 'r-live')
    expect(await listRuns(cwd, 'n1')).toEqual([])
    // 事件是运行状态的权威：活运行没有 run.json 也能从事件读出 running
    expect((await readRun(cwd, 'n1', 'r-live'))?.status).toBe('running')
    // 活租约不得被恢复器清理
    await expect(stat(join(runDir(cwd, 'r-live'), 'lease.json'))).resolves.toBeTruthy()
    endRunLease(cwd, 'r-live')
  })

  it('活租约优先于陈旧终态投影：详情与列表都保持事件重放的 running', async () => {
    const runId = 'r-live-stale-terminal'
    await seedCrash(runId)
    startRunLease(cwd, runId)
    try {
      await writeRunSummary(cwd, run(runId))
      expect((await readRun(cwd, 'n1', runId))?.status).toBe('running')
      expect((await listRuns(cwd, 'n1')).find(item => item.runId === runId)?.status).toBe('running')
    } finally {
      endRunLease(cwd, runId)
    }
  })

  it('租约 pid 非法即失效（不因坏字段把运行当成活）', async () => {
    const runId = 'r-lease-bad-pid'
    await mkdir(runDir(cwd, runId), { recursive: true })
    await writeFile(join(runDir(cwd, runId), 'lease.json'), JSON.stringify({ pid: 0, at: new Date().toISOString() }), 'utf-8')
    expect(isRunLeaseLive(cwd, runId)).toBe(false)
  })

  it.each([
    ['缺失', {}],
    ['非法', { at: 'not-a-date' }],
    ['未来', { at: new Date(Date.now() + C().pipeline.leaseTtlMs * 2).toISOString() }],
  ])('租约时间戳%s时即使 PID 复用也判失效', async (_label, fields) => {
    const runId = `r-lease-${_label}`
    await mkdir(runDir(cwd, runId), { recursive: true })
    await writeFile(join(runDir(cwd, runId), 'lease.json'), JSON.stringify({ pid: process.pid, ...fields }), 'utf-8')
    expect(isRunLeaseLive(cwd, runId)).toBe(false)
  })

  it('租约内容不是对象时判失效，不抛错', async () => {
    const runId = 'r-lease-null'
    await mkdir(runDir(cwd, runId), { recursive: true })
    await writeFile(join(runDir(cwd, runId), 'lease.json'), 'null', 'utf-8')
    expect(isRunLeaseLive(cwd, runId)).toBe(false)
  })

  it('租约心跳过期即失效（PID 复用不锁死崩溃残留），心跳刷新后恢复存活', async () => {
    const runId = 'r-lease-ttl'
    await mkdir(runDir(cwd, runId), { recursive: true })
    const leasePath = join(runDir(cwd, runId), 'lease.json')
    await writeFile(leasePath, JSON.stringify({
      pid: process.pid,
      at: new Date(Date.now() - C().pipeline.leaseTtlMs - 1_000).toISOString(),
    }), 'utf-8')
    expect(isRunLeaseLive(cwd, runId)).toBe(false)
    touchRunLease(cwd, runId)
    expect(isRunLeaseLive(cwd, runId)).toBe(true)
  })

  it('租约心跳写盘失败（运行目录被同名文件占位）：留痕不抛，不中断运行', async () => {
    await mkdir(dirname(runDir(cwd, 'r-touch-fail')), { recursive: true })
    await writeFile(runDir(cwd, 'r-touch-fail'), '占位文件', 'utf-8')
    expect(() => touchRunLease(cwd, 'r-touch-fail')).not.toThrow()
    expect(logs.join('\n')).toContain('touch_lease')
  })

  it('起跑租约写盘失败（运行目录被同名文件占位）：留痕不抛，调用方照常起跑', async () => {
    await mkdir(dirname(runDir(cwd, 'r-lease-fail')), { recursive: true })
    await writeFile(runDir(cwd, 'r-lease-fail'), '占位文件', 'utf-8')
    expect(() => startRunLease(cwd, 'r-lease-fail')).not.toThrow()
    // 目录建不起来时事件追加走各自的 catch：租约是留痕面，不得中断运行
    await expect(appendEvent(cwd, { runId: 'r-lease-fail', at: '2026-01-01T00:00:00.000Z', type: 'run-started', payload: {} }))
      .resolves.toBeUndefined()
  })

  it('崩溃残留的租约按 PID 存活性失效：照常恢复并清掉租约', async () => {
    await seedCrash('r-stale-lease')
    await writeFile(
      join(runDir(cwd, 'r-stale-lease'), 'lease.json'),
      JSON.stringify({ pid: 2147483647, at: '2026-01-01T00:00:00.000Z' }),
      'utf-8',
    )
    const runs = await listRuns(cwd, 'n1')
    expect(runs.find(item => item.runId === 'r-stale-lease')?.status).toBe('paused')
    await expect(stat(join(runDir(cwd, 'r-stale-lease'), 'lease.json'))).rejects.toThrow()
  })

  it('unit-reset 删除旧 completed 台账；崩溃恢复不得保留旧状态与旧分片', async () => {
    const runId = 'r-reset-crash'
    await seedCrash(runId)
    await appendEvent(cwd, { runId, at: '2026-01-01T00:00:04.000Z', type: ('unit-reset' as never), unitKey: 'a', payload: { attempt: 2, previousStatus: 'completed' } })
    await appendEvent(cwd, { runId, at: '2026-01-01T00:00:05.000Z', type: 'run-resumed', payload: { attempt: 2 } })
    expect(await recoverInterruptedRuns(cwd, 'n1')).toBe(1)
    const recovered = await readRun(cwd, 'n1', runId)
    expect(recovered?.status).toBe('paused')
    expect(recovered?.pauseReason).toBe('recovery')
    expect(recovered?.units.a?.status).toBe('interrupted')
    expect(recovered?.units.b?.status).toBe('interrupted')
    expect((await readUnitShard(cwd, runId, 'a'))?.status).toBe('interrupted')
  })

  it('run-finished 事件已落盘：按事件终态恢复（不把已收口运行记成 aborted）', async () => {
    await seedCrash('r-finished-event')
    await appendEvent(cwd, { runId: 'r-finished-event', at: '2026-01-01T00:00:04.000Z', type: 'unit-settled', unitKey: 'b', payload: { status: 'completed' } })
    await appendEvent(cwd, { runId: 'r-finished-event', at: '2026-01-01T00:00:05.000Z', type: 'run-finished', payload: { status: 'completed', reason: '全部完成' } })
    const recovered = (await listRuns(cwd, 'n1')).find(item => item.runId === 'r-finished-event')
    expect(recovered?.status).toBe('completed')
    expect(recovered?.terminalReason).toBe('全部完成')
    expect(recovered?.units.b?.status).toBe('completed')
  })

  it('run-finished 的 partial 终态同样按事件恢复（聚合终态白名单不得漏项）', async () => {
    await seedCrash('r-finished-partial')
    await appendEvent(cwd, { runId: 'r-finished-partial', at: '2026-01-01T00:00:05.000Z', type: 'run-finished', payload: { status: 'partial', reason: '运行时长达到上限 10 分钟' } })
    const recovered = (await listRuns(cwd, 'n1')).find(item => item.runId === 'r-finished-partial')
    expect(recovered?.status).toBe('partial')
    expect(recovered?.terminalReason).toContain('运行时长')
  })

  it('unit-finished 无分片：凭计划快照重建单元（标签/归属/块路径不丢）', async () => {
    const runId = 'r-finished-no-shard'
    await appendEvent(cwd, {
      runId,
      at: '2026-01-01T00:00:00.000Z',
      type: 'run-created',
      payload: { unitCount: 1, novelId: 'n1', pipelineId: 'p1', pipelineName: '测试流水线', startedAt: '2026-01-01T00:00:00.000Z' },
    })
    await writePlanSnapshot(cwd, runId, crashPlan())
    await appendEvent(cwd, { runId, at: '2026-01-01T00:00:01.000Z', type: 'unit-started', unitKey: 'a' })
    await appendEvent(cwd, { runId, at: '2026-01-01T00:00:02.000Z', type: 'unit-settled', unitKey: 'a', payload: { status: 'completed' } })
    const runs = await listRuns(cwd, 'n1')
    expect(runs.find(item => item.runId === runId)?.units.a).toMatchObject({
      status: 'completed',
      agentId: 'writer',
      blockPath: ['写正文', 'a'],
    })
    expect(runs.find(item => item.runId === runId)?.units.a?.label).toContain('单元a')
  })

  it('flushUnitShards：等待在途分片队列写完再返回（run.json 不先于分片落盘）', async () => {
    await writeUnitShard(cwd, 'r-flush', unit('a'))
    await expect(flushUnitShards()).resolves.toBeUndefined()
    expect(await readUnitShard(cwd, 'r-flush', 'a')).toMatchObject({ key: 'a' })
  })
})
describe('事件重放与暂停运行', () => {
  const event = (type: string, payload?: unknown, extra: Record<string, unknown> = {}) => ({
    at: '2026-01-01T00:00:00.000Z', type, runId: 'r-event', ...(payload ? { payload } : {}), ...extra,
  }) as never

  const seedPaused = async (runId: string, pauseReason: 'user' | 'network', retryAt?: string): Promise<void> => {
    const paused = {
      ...run(runId),
      status: 'paused',
      units: {},
      pauseReason,
      pausedAt: '2026-01-01T00:00:01.000Z',
      ...(retryAt ? { retryAt } : {}),
    } as PipelineRun
    await mkdir(runDir(cwd, runId), { recursive: true })
    await writeFile(join(runDir(cwd, runId), 'events.jsonl'), [
      JSON.stringify({ at: '2026-01-01T00:00:00.000Z', type: 'run-created', runId, payload: { unitCount: 0, pipelineId: 'p1', startedAt: '2026-01-01T00:00:00.000Z' } }),
      JSON.stringify({ at: '2026-01-01T00:00:01.000Z', type: 'run-paused', runId, payload: { pauseReason, pausedAt: paused.pausedAt, ...(retryAt ? { retryAt } : {}), run: paused } }),
    ].join('\n'), 'utf-8')
    await writeRunSummary(cwd, paused)
  }

  it('run-resumed/run-paused/run-finished/run-aborted 按事件恢复', () => {
    const created = event('run-created', { unitCount: 1, pipelineId: 'p1', pipelineName: '测试', startedAt: '2026-01-01T00:00:00.000Z' })
    const settled = event('unit-settled', { status: 'completed', result: unit('a') }, { unitKey: 'a' })
    const resumed = event('run-resumed', { attempt: 3 })
    const paused = event('run-paused', {
      pauseReason: 'network', pausedAt: '2026-01-01T00:01:00.000Z', retryAt: '2026-01-01T00:02:00.000Z',
      run: { ...run('r-event'), status: 'paused', units: {}, attempt: 3, resumeCount: 2, activeMs: 1000 },
    })
    const pausedRun = replayRun([created, settled, resumed, paused], 'r-event', 'n1')!
    expect(pausedRun.status).toBe('paused')
    expect(pausedRun.attempt).toBe(3)
    expect(pausedRun.resumeCount).toBe(2)
    expect(pausedRun.pauseReason).toBe('network')
    expect(pausedRun.units.a?.status).toBe('completed')

    const finished = event('run-finished', { status: 'partial', reason: '部分失败', run: { ...run('r-event'), status: 'partial', units: {}, attempt: 3 } })
    const final = replayRun([created, settled, resumed, finished], 'r-event', 'n1')!
    expect(final.status).toBe('partial')
    expect(final.terminalReason).toBe('部分失败')

    const aborted = replayRun([created, settled, paused, event('run-aborted', { reason: '用户中止' })], 'r-event', 'n1')!
    expect(aborted.status).toBe('aborted')
    expect(aborted.pauseReason).toBeUndefined()
    expect(aborted.terminalReason).toBe('用户中止')
  })

  it('unit-reset 事件重放删除旧完成态，活运行详情不得从旧分片复活 completed', async () => {
    const created = event('run-created', { unitCount: 1, pipelineId: 'p1', startedAt: '2026-01-01T00:00:00.000Z' })
    const replayed = replayRun([
      created,
      event('unit-started', {}, { unitKey: 'a' }),
      event('unit-settled', { status: 'completed', result: unit('a') }, { unitKey: 'a' }),
      event('unit-reset', { attempt: 2, previousStatus: 'completed' }, { unitKey: 'a' }),
      event('run-resumed', { attempt: 2 }),
    ], 'r-event', 'n1', crashPlan())!
    expect(replayed.units.a).toBeUndefined()

    const runId = 'r-reset-live'
    await writePlanSnapshot(cwd, runId, crashPlan())
    await appendEvent(cwd, { runId, at: '2026-01-01T00:00:00.000Z', type: 'run-created', payload: { unitCount: 1, pipelineId: 'p1', startedAt: '2026-01-01T00:00:00.000Z' } })
    await appendEvent(cwd, { runId, at: '2026-01-01T00:00:01.000Z', type: 'unit-started', unitKey: 'a' })
    await appendEvent(cwd, { runId, at: '2026-01-01T00:00:02.000Z', type: 'unit-settled', unitKey: 'a', payload: { status: 'completed', result: unit('a') } })
    await appendEvent(cwd, { runId, at: '2026-01-01T00:00:03.000Z', type: ('unit-reset' as never), unitKey: 'a', payload: { attempt: 2 } })
    await appendEvent(cwd, { runId, at: '2026-01-01T00:00:04.000Z', type: 'run-resumed', payload: { attempt: 2 } })
    await writeUnitShard(cwd, runId, { ...unit('a'), conversation: [{ id: 'old', role: 'assistant', content: '旧对话', timestamp: '2026-01-01T00:00:02.000Z' }] })
    startRunLease(cwd, runId)
    try {
      const detail = await readRunUnit(cwd, 'n1', runId, 'a')
      expect(detail?.run.units.a?.status).toBe('pending')
      expect(detail?.unit).toBeNull()
    } finally {
      endRunLease(cwd, runId)
    }
  })

  it('自动创作代次事件恢复状态、历史计划数与旧代单元结算', () => {
    const created = event('run-created', { unitCount: 0, pipelineId: 'p1', pipelineName: '自动创作', startedAt: '2026-01-01T00:00:00.000Z' })
    const first = unit('g1::body')
    const state = authoringState()
    state.history[0]!.plan = crashPlan()
    const generation = event('authoring-generation', { state })
    const settled = event('unit-settled', { status: 'completed', result: unit('g2::body') }, { unitKey: 'g2::body' })
    const afterSettlement = authoringState()
    afterSettlement.generation = 3
    afterSettlement.currentPlan = emptyPlan()
    afterSettlement.history = [...state.history, {
      generation: 2,
      plan: crashPlan(),
      selectedStages: ['body'],
      batchIndex: 1,
      inventoryHash: 'h3',
      noProgressCount: 0,
      settledAt: '2026-01-01T00:03:00.000Z',
    }]
    const replayed = replayRun([
      created,
      event('unit-settled', { status: 'completed', result: first }, { unitKey: first.key }),
      generation,
      settled,
      event('authoring-settled', { state: afterSettlement }),
    ], 'r-event', 'n1')!
    const restored = (replayed as PipelineRun & { authoring?: AuthoringState }).authoring
    expect(restored).toEqual(afterSettlement)
    expect(replayed.plannedUnitCount).toBe(4)
    expect(replayed.units[first.key]?.status).toBe('completed')
    expect(replayed.units['g2::body']?.status).toBe('completed')
  })

  it('暂停运行可读、可中止；hasPausedRun 与 newRunId', async () => {
    const runId = 'r-paused-event'
    const dir = runDir(cwd, runId)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'events.jsonl'), [
      JSON.stringify({ at: '2026-01-01T00:00:00.000Z', type: 'run-created', runId, payload: { unitCount: 0, pipelineId: 'p1', startedAt: '2026-01-01T00:00:00.000Z' } }),
      JSON.stringify({ at: '2026-01-01T00:00:01.000Z', type: 'run-paused', runId, payload: { pauseReason: 'user', pausedAt: '2026-01-01T00:00:01.000Z', run: { ...run(runId), status: 'paused', units: {} } } }),
    ].join('\n'), 'utf-8')
    expect((await readRun(cwd, 'n1', runId))?.status).toBe('paused')
    expect(await hasPausedRun(cwd, 'n1')).toBe(true)
    expect(await abortPausedRun(cwd, 'n1', runId)).toBe(true)
    expect((await readRun(cwd, 'n1', runId))?.status).toBe('aborted')
    expect(await abortPausedRun(cwd, 'n1', 'missing')).toBe(false)
    expect(newRunId()).toMatch(/^pipeline-run-\d+-[0-9a-f]{8}$/)
  })

  it('展示面补占位：plan 快照声明、事件未结算的单元在读取面按 pending 呈现（终态不补）', async () => {
    // MCP/CLI/全局助手启动的运行在本窗口打开时，长运行初期时间线不再只剩已结算单元。
    // 占位只作用于读取面：事件仍是状态权威，落盘内容不因补占位而改变
    const runId = 'r-pending-seed'
    const dir = runDir(cwd, runId)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'events.jsonl'), [
      JSON.stringify({ at: '2026-01-01T00:00:00.000Z', type: 'run-created', runId, payload: { unitCount: 2, pipelineId: 'p1', startedAt: '2026-01-01T00:00:00.000Z' } }),
      JSON.stringify({ at: '2026-01-01T00:00:01.000Z', type: 'unit-settled', runId, unitKey: 'a', payload: { status: 'completed', result: unit('a') } }),
    ].join('\n'), 'utf-8')
    await writePlanSnapshot(cwd, runId, crashPlan())
    const seeded = await readRun(cwd, 'n1', runId)
    expect(seeded?.units.a?.status).toBe('completed')
    expect(seeded?.units.b).toMatchObject({ key: 'b', status: 'pending', label: '正文创作代理 · 单元b', agentId: 'writer', blockPath: ['写正文', 'b'] })
    // 同一运行落终态（残留单元按收口结算语义入事件）后不再补 pending
    await appendEvent(cwd, {
      runId,
      at: '2026-01-01T00:01:00.000Z',
      type: 'run-finished',
      payload: { status: 'partial', reason: '部分失败', run: { ...run(runId), status: 'partial', units: { a: unit('a') }, stats: { tokens: { input: 0, output: 0, cacheRead: 0 }, modelCalls: 1, repairRounds: 0, failedUnits: 1 } } },
    })
    const finished = await readRun(cwd, 'n1', runId)
    expect(finished?.status).toBe('partial')
    expect(finished?.units.b).toBeUndefined()
  })

  it('暂停运行仍有活租约时不得由外部写中止（另一进程可能刚恢复）', async () => {
    const runId = 'r-paused-live'
    const dir = runDir(cwd, runId)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'events.jsonl'), [
      JSON.stringify({ at: '2026-01-01T00:00:00.000Z', type: 'run-created', runId, payload: { unitCount: 0, pipelineId: 'p1', startedAt: '2026-01-01T00:00:00.000Z' } }),
      JSON.stringify({ at: '2026-01-01T00:00:01.000Z', type: 'run-paused', runId, payload: { pauseReason: 'user', pausedAt: '2026-01-01T00:00:01.000Z', run: { ...run(runId), status: 'paused', units: {} } } }),
    ].join('\n'), 'utf-8')
    startRunLease(cwd, runId)
    expect(await abortPausedRun(cwd, 'n1', runId)).toBe(false)
    expect((await readRun(cwd, 'n1', runId))?.status).toBe('paused')
  })

  it('启动锁被占时不得外部中止（与 resume 的临界区互斥；锁释放后照常中止）', async () => {
    const runId = 'r-paused-lock'
    const dir = runDir(cwd, runId)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'events.jsonl'), [
      JSON.stringify({ at: '2026-01-01T00:00:00.000Z', type: 'run-created', runId, payload: { unitCount: 0, pipelineId: 'p1', startedAt: '2026-01-01T00:00:00.000Z' } }),
      JSON.stringify({ at: '2026-01-01T00:00:01.000Z', type: 'run-paused', runId, payload: { pauseReason: 'user', pausedAt: '2026-01-01T00:00:01.000Z', run: { ...run(runId), status: 'paused', units: {} } } }),
    ].join('\n'), 'utf-8')
    // 启动锁被另一持有者取得：中止让位给正在起跑/续跑的持有者
    const lockPath = join(cwd, '.inkmind', C().paths.pipelineRunsDir, '.start.lock')
    expect(acquirePipelineStartLock(cwd, runId)).toBe(true)
    expect(await abortPausedRun(cwd, 'n1', runId)).toBe(false)
    expect((await readRun(cwd, 'n1', runId))?.status).toBe('paused')
    releasePipelineStartLock(cwd, runId)
    // 锁的持有者消失后中止临界区照常执行
    expect(await abortPausedRun(cwd, 'n1', runId)).toBe(true)
    expect((await readRun(cwd, 'n1', runId))?.status).toBe('aborted')
    // 中止完成后锁已释放（临界区 finally 收口）
    await expect(stat(lockPath)).rejects.toThrow()
  })

  it('陈旧终态投影不得覆盖暂停事件：详情/列表/暂停软锁同口径', async () => {
    const runId = 'r-stale-terminal-projection'
    await seedPaused(runId, 'user')
    await writeRunSummary(cwd, { ...run(runId), status: 'aborted' })
    expect((await readRun(cwd, 'n1', runId))?.status).toBe('paused')
    expect((await listRuns(cwd, 'n1')).find(item => item.runId === runId)?.status).toBe('paused')
    expect(await hasPausedRun(cwd, 'n1')).toBe(true)
    expect((JSON.parse(await readFile(join(runDir(cwd, runId), 'run.json'), 'utf-8')) as PipelineRun).status).toBe('paused')
  })

  it('中止事件追加失败时返回 false，详情/列表/暂停软锁仍一致保持 paused', async () => {
    const runId = 'r-abort-append-failed'
    await seedPaused(runId, 'user')
    faults.appendFailures.add('events.jsonl')
    expect(await abortPausedRun(cwd, 'n1', runId)).toBe(false)
    expect((await readRun(cwd, 'n1', runId))?.status).toBe('paused')
    expect((await listRuns(cwd, 'n1')).find(item => item.runId === runId)?.status).toBe('paused')
    expect(await hasPausedRun(cwd, 'n1')).toBe(true)
    expect((JSON.parse(await readFile(join(runDir(cwd, runId), 'run.json'), 'utf-8')) as PipelineRun).status).toBe('paused')
    expect((await readEvents(cwd, runId)).some(item => item.type === 'run-aborted')).toBe(false)
  })

  it('恢复失败重排：retryAt 对齐经 run-paused 事件落盘，readRun/listRuns 重放读到新档位', async () => {
    // 回归：对齐若只写 run.json 投影，会被事件重放（finish 落盘的旧档位）整体覆盖——
    // 面板与到点守卫（resumeNetworkRun 的 expectedRetryAt 复核）永远拿旧档位，恢复链静默断链
    const runId = 'r-align-retry'
    const dir = runDir(cwd, runId)
    await mkdir(dir, { recursive: true })
    const oldRetryAt = '2026-01-01T00:02:00.000Z'
    const pausedSnapshot = {
      ...run(runId), status: 'paused', units: {}, pauseReason: 'network',
      pausedAt: '2026-01-01T00:00:01.000Z', retryAt: oldRetryAt, lastError: '网络中断',
    } as unknown as PipelineRun
    await writeFile(join(dir, 'events.jsonl'), [
      JSON.stringify({ at: '2026-01-01T00:00:00.000Z', type: 'run-created', runId, payload: { unitCount: 0, pipelineId: 'p1', startedAt: '2026-01-01T00:00:00.000Z' } }),
      JSON.stringify({ at: '2026-01-01T00:00:01.000Z', type: 'run-paused', runId, payload: { pauseReason: 'network', pausedAt: '2026-01-01T00:00:01.000Z', retryAt: oldRetryAt, reason: '网络中断', run: pausedSnapshot } }),
    ].join('\n'), 'utf-8')
    const newRetryAt = '2026-01-01T00:05:00.000Z'
    expect(await alignPausedRunRetryAt(cwd, 'n1', runId, 1, newRetryAt)).toBe(true)
    // 详情（readRun）与列表（listRuns）都以重放为权威：新档位必须从两条读路径同时可见
    const detail = await readRun(cwd, 'n1', runId)
    expect(detail?.retryAt).toBe(newRetryAt)
    expect(detail?.pauseReason).toBe('network')
    expect(detail?.lastError).toBe('网络中断')
    expect((await listRuns(cwd, 'n1')).find(item => item.runId === runId)?.retryAt).toBe(newRetryAt)
    // 投影同步对齐（先事件后投影，两步都完成后两源一致）
    expect((JSON.parse(await readFile(join(dir, 'run.json'), 'utf-8')) as PipelineRun).retryAt).toBe(newRetryAt)
    // attempt 漂移（另一轮暂停/恢复已发生）即拒绝；同 attempt 重复对齐照常受理
    expect(await alignPausedRunRetryAt(cwd, 'n1', runId, 2, newRetryAt)).toBe(false)
    expect(await alignPausedRunRetryAt(cwd, 'n1', runId, 1, newRetryAt)).toBe(true)
  })

  it('自动恢复耗尽：清空 retryAt 并持久化失败档位，事件重放与投影同源', async () => {
    const runId = 'r-network-exhausted'
    await seedPaused(runId, 'network', '2026-01-01T00:02:00.000Z')
    expect(await alignPausedRunRetryAt(cwd, 'n1', runId, 1, undefined, 6)).toBe(true)
    for (const current of [await readRun(cwd, 'n1', runId), (await listRuns(cwd, 'n1')).find(item => item.runId === runId)]) {
      expect(current?.status).toBe('paused')
      expect(current?.pauseReason).toBe('network')
      expect(current?.retryAt).toBeUndefined()
      expect((current as PipelineRun & { networkResumeFailures?: number }).networkResumeFailures).toBe(6)
    }
    const raw = JSON.parse(await readFile(join(runDir(cwd, runId), 'run.json'), 'utf-8')) as PipelineRun & { networkResumeFailures?: number }
    expect(raw.retryAt).toBeUndefined()
    expect(raw.networkResumeFailures).toBe(6)
  })

  it('对齐事件追加失败时返回 false，三条读路径继续看到旧 retryAt', async () => {
    const runId = 'r-align-append-failed'
    const oldRetryAt = '2026-01-01T00:02:00.000Z'
    await seedPaused(runId, 'network', oldRetryAt)
    faults.appendFailures.add('events.jsonl')
    expect(await alignPausedRunRetryAt(cwd, 'n1', runId, 1, '2026-01-01T00:05:00.000Z')).toBe(false)
    expect((await readRun(cwd, 'n1', runId))?.retryAt).toBe(oldRetryAt)
    expect((await listRuns(cwd, 'n1')).find(item => item.runId === runId)?.retryAt).toBe(oldRetryAt)
    expect(await hasPausedRun(cwd, 'n1')).toBe(true)
    expect((JSON.parse(await readFile(join(runDir(cwd, runId), 'run.json'), 'utf-8')) as PipelineRun).retryAt).toBe(oldRetryAt)
  })

  it('事件读取过滤缺 at/非法时间/未知类型/串 runId/坏关键载荷', async () => {
    const runId = 'r-event-validation'
    await mkdir(runDir(cwd, runId), { recursive: true })
    const valid = { runId, at: '2026-01-01T00:00:00.000Z', type: 'run-created', payload: { pipelineId: 'p1', unitCount: 0 } }
    const lines = [
      valid,
      { runId, type: 'run-created', payload: { pipelineId: 'p1' } },
      { runId, at: 'not-a-date', type: 'run-created', payload: { pipelineId: 'p1' } },
      { runId, at: valid.at, type: 'unknown-event', payload: {} },
      { runId: 'other', at: valid.at, type: 'run-created', payload: { pipelineId: 'p1' } },
      { runId, at: valid.at, type: 'run-created', payload: {} },
      { runId, at: valid.at, type: 'unit-settled', payload: { status: 'completed' } },
      { runId, at: valid.at, type: 'run-resumed', payload: { attempt: '2' } },
      { runId, at: valid.at, type: 'run-paused', payload: { pauseReason: 'network', run: {} } },
    ]
    await writeFile(join(runDir(cwd, runId), 'events.jsonl'), lines.map(line => JSON.stringify(line)).join('\n'), 'utf-8')
    expect(await readEvents(cwd, runId)).toEqual([valid])
    expect(logs.join('\n')).toContain('records_event_invalid')
  })

  it('损坏事件行跳过；readRunUnit 无摘要返回 null', async () => {
    const runId = 'r-bad-event'
    const dir = runDir(cwd, runId)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'events.jsonl'), 'not-json\n', 'utf-8')
    await expect(readEvents(cwd, runId)).resolves.toEqual([])
    expect(logs.join('\n')).toContain('records_event_line_corrupt')
    expect(await readRunUnit(cwd, 'n1', runId, 'a')).toBeNull()
  })
})
