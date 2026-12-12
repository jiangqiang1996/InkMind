// 启动期网络自动恢复：从运行记录恢复 retryAt 定时器，调用与手动继续同一入口
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PipelineRun } from '../../../src/shared/types/pipeline.js'

const state = vi.hoisted(() => ({
  novels: [{ id: 'n1', path: '/ws/n1' }],
  runs: [] as PipelineRun[],
  resumes: [] as Array<Record<string, unknown>>,
  fetchRuns: [] as Array<{ cwd: string; novelId: string }>,
  listRunsError: null as Error | null,
  resumeError: null as Error | null,
  readRunError: null as Error | null,
  runAfterFailure: null as PipelineRun[] | null,
  readRunWait: null as Promise<void> | null,
  resumeWait: null as Promise<void> | null,
  abortedRuns: [] as string[],
  aligns: [] as Array<{ runId: string; attempt: number; retryAt: string | undefined; failures: number }>,
  alignResult: true,
}))

vi.mock('../../../src/main/fs/workspace-init.js', () => ({
  getAppConfigPath: () => '/ws/.inkmind/config.json',
}))
vi.mock('../../../src/main/fs/novel-ops.js', () => ({
  listNovelRecords: async () => state.novels,
}))
vi.mock('../../../src/main/pipeline/records.js', () => ({
  listRuns: async (cwd: string, novelId: string) => {
    state.fetchRuns.push({ cwd, novelId })
    if (state.listRunsError) throw state.listRunsError
    return state.runs
  },
  readRun: async (_cwd: string, _novelId: string, runId: string) => {
    // 持续性读盘故障（每次读都抛）：让「重排路径自身的读盘失败」可被构造（catch 只留痕）
    if (state.readRunError) throw state.readRunError
    if (state.readRunWait) await state.readRunWait
    return state.runs.find(run => run.runId === runId) ?? null
  },
  // 对齐 = 真实实现里启动锁内经 run-paused 事件落盘（readRun 重放权威随之更新，records.spec
  // 已钉真实路径）：这里按语义把运行记录的 retryAt 推进到新档位，让「重排后的恢复以新
  // retryAt 为预期」的判据可被断言；alignResult=false 模拟锁被占让位
  alignPausedRunRetryAt: async (_cwd: string, _novelId: string, runId: string, attempt: number, retryAt: string | undefined, failures = 0) => {
    if (!state.alignResult) return false
    state.aligns.push({ runId, attempt, retryAt, failures })
    const run = state.runs.find(item => item.runId === runId)
    if (run) {
      run.retryAt = retryAt
      ;(run as PipelineRun & { networkResumeFailures?: number }).networkResumeFailures = failures
    }
    return true
  },
}))
vi.mock('../../../src/main/pipeline/command-bus.js', () => ({
  resumePipeline: async (context: Record<string, unknown>, runId: string) => {
    state.resumes.push({ context, runId })
    if (state.resumeWait) await state.resumeWait
    if (state.resumeError) {
      const err = state.resumeError
      state.resumeError = null
      // 失败的同时可改写运行记录：模拟「恢复失败期间另一进程已收口/中止该运行」
      if (state.runAfterFailure) state.runs = state.runAfterFailure
      throw err
    }
    return { runId, abort: () => { state.abortedRuns.push(runId) } }
  },
}))
vi.mock('../../../src/main/logger.js', () => ({ writeLog: vi.fn() }))

const { scheduleNetworkRunResumes, stopNetworkRunResumes } = await import('../../../src/main/pipeline/startup-auto-resume.js')

const windowManager = {} as never
const input = { windowManager, workspaceRoot: '/ws', agentDir: '/ws/.inkmind' }

function paused(overrides: Partial<PipelineRun> = {}): PipelineRun {
  return {
    runId: 'r1',
    pipelineId: 'p1',
    novelId: 'n1',
    status: 'paused',
    pauseReason: 'network',
    retryAt: new Date(Date.now() + 60_000).toISOString(),
    resumeCount: 0,
    attempt: 1,
    ...overrides,
  } as PipelineRun
}

beforeEach(() => {
  vi.useFakeTimers()
  state.novels = [{ id: 'n1', path: '/ws/n1' }]
  state.runs = []
  state.resumes = []
  state.fetchRuns = []
  state.listRunsError = null
  state.resumeError = null
  state.readRunError = null
  state.runAfterFailure = null
  state.readRunWait = null
  state.resumeWait = null
  state.abortedRuns = []
  state.aligns = []
  state.alignResult = true
})

afterEach(() => {
  stopNetworkRunResumes()
  vi.useRealTimers()
})

describe('启动期网络自动恢复', () => {
  it('按 retryAt 排程，到点调用 resumePipeline 并保留小说上下文', async () => {
    state.runs = [paused()]
    await scheduleNetworkRunResumes(input)
    expect(state.fetchRuns).toEqual([{ cwd: '/ws/n1', novelId: 'n1' }])
    expect(state.resumes).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(state.resumes).toHaveLength(1)
    expect(state.resumes[0]).toMatchObject({
      runId: 'r1',
      context: { cwd: '/ws/n1', novelId: 'n1', agentDir: '/ws/.inkmind' },
    })
  })

  it('只排程网络暂停且在自动恢复上限内；其它状态与超限不排程', async () => {
    state.runs = [
      paused({ runId: 'user', pauseReason: 'user' }),
      paused({ runId: 'auth', pauseReason: 'auth' }),
      paused({ runId: 'limit', resumeCount: 20 }),
      paused({ runId: 'done', status: 'completed', pauseReason: undefined }),
      paused({ runId: 'missing-at', retryAt: undefined }),
    ]
    await scheduleNetworkRunResumes(input)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(state.resumes).toHaveLength(0)
  })

  it('持久化失败档位已耗尽时即使残留 retryAt 也不排程，并清空承诺', async () => {
    const { C } = await import('../../../src/shared/app-config.js')
    state.runs = [paused({ networkResumeFailures: C().pipeline.networkRetryBackoffMs.length } as Partial<PipelineRun>)]
    await scheduleNetworkRunResumes(input)
    await vi.advanceTimersByTimeAsync(600_000)
    expect(state.resumes).toHaveLength(0)
    expect(state.aligns).toHaveLength(1)
    expect(state.aligns[0]).toMatchObject({ retryAt: undefined, failures: C().pipeline.networkRetryBackoffMs.length })
    expect(state.runs[0]?.retryAt).toBeUndefined()
  })

  it('恢复失败到耗尽：失败档位持久化并清空 retryAt，再次扫描不复活', async () => {
    const { C } = await import('../../../src/shared/app-config.js')
    state.runs = [paused({ networkResumeFailures: C().pipeline.networkRetryBackoffMs.length - 1 } as Partial<PipelineRun>)]
    state.resumeError = new Error('恢复失败')
    await scheduleNetworkRunResumes(input)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(state.resumes).toHaveLength(1)
    expect(state.aligns[0]).toMatchObject({ retryAt: undefined, failures: C().pipeline.networkRetryBackoffMs.length })
    await scheduleNetworkRunResumes(input)
    await vi.advanceTimersByTimeAsync(600_000)
    expect(state.resumes).toHaveLength(1)
  })

  it('同一次扫描不重复登记同一 run；停止时清空全部定时器', async () => {
    state.runs = [paused()]
    await scheduleNetworkRunResumes(input)
    await scheduleNetworkRunResumes(input)
    stopNetworkRunResumes()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(state.resumes).toHaveLength(0)
  })

  it('stop 使已触发但卡在 readRun 的旧回调失效，不再调用 resumePipeline', async () => {
    let releaseRead: (() => void) | undefined
    state.readRunWait = new Promise<void>(resolve => { releaseRead = resolve })
    state.runs = [paused()]
    await scheduleNetworkRunResumes(input)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(state.resumes).toHaveLength(0)
    stopNetworkRunResumes()
    releaseRead?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(state.resumes).toHaveLength(0)
  })

  it('stop 使卡在 resumePipeline 的旧回调失效，并中止迟到的起跑句柄', async () => {
    let releaseResume: (() => void) | undefined
    state.resumeWait = new Promise<void>(resolve => { releaseResume = resolve })
    state.runs = [paused()]
    await scheduleNetworkRunResumes(input)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(state.resumes).toHaveLength(1)
    stopNetworkRunResumes()
    releaseResume?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(state.abortedRuns).toEqual(['r1'])
  })

  it('扫描或恢复失败只留痕，不抛出', async () => {
    state.listRunsError = new Error('记录不可读')
    await expect(scheduleNetworkRunResumes(input)).resolves.toBeUndefined()
    state.listRunsError = null
    state.runs = [paused()]
    state.resumeError = new Error('恢复失败')
    await scheduleNetworkRunResumes(input)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(state.resumes).toHaveLength(1)
  })

  it('到点时 retryAt 已被新一轮暂停改写则丢弃本次恢复', async () => {
    state.runs = [paused()]
    await scheduleNetworkRunResumes(input)
    state.runs = [paused({ retryAt: new Date(Date.now() + 120_000).toISOString() })]
    await vi.advanceTimersByTimeAsync(60_000)
    expect(state.resumes).toHaveLength(0)
  })

  it('恢复尝试失败：按下一档退避重排并把磁盘 retryAt 对齐，到点再次尝试', async () => {
    // 一次瞬时失败（起跑锁被短暂持有/导入互斥）不等于放弃：与进程内引擎的失败重排
    // 同一判据按下一档重排——否则重启后一次失败就让运行永远停在「retryAt 已过、无人排程」
    state.runs = [paused({ retryAt: new Date(Date.now() + 60_000).toISOString() })]
    state.resumeError = new Error('起跑锁被短暂持有（测试）')
    await scheduleNetworkRunResumes(input)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(state.resumes).toHaveLength(1)
    // retryAt 对齐到下一档（backoff[resumeCount+1]），面板承诺与真实定时器同源
    expect(state.aligns).toHaveLength(1)
    expect(state.aligns[0]).toMatchObject({ runId: 'r1', attempt: 1 })
    const alignedAt = state.aligns[0]!.retryAt
    expect(state.runs[0]!.retryAt).toBe(alignedAt)
    // 重排定时器到点：预期 retryAt 已是对齐后的新值，恢复照常受理（本次放行成功）
    state.resumeError = null
    await vi.advanceTimersByTimeAsync(120_000)
    expect(state.resumes).toHaveLength(2)
    expect(state.resumes[1]).toMatchObject({ runId: 'r1' })
  })

  it('对齐让位（锁被其它进程持有）或退避走完：不再重排', async () => {
    state.runs = [paused()]
    state.resumeError = new Error('恢复失败')
    state.alignResult = false
    await scheduleNetworkRunResumes(input)
    await vi.advanceTimersByTimeAsync(600_000)
    expect(state.resumes).toHaveLength(1)
    expect(state.aligns).toHaveLength(0)
    // 退避表走完（resumeCount+nextFailures 不小于档位数）同样不重排，但要把耗尽状态与
    // 空 retryAt 持久化，避免下次扫描按残留承诺复活。
    state.alignResult = true
    state.resumeError = new Error('恢复失败')
    state.runs = [paused({ runId: 'r2', resumeCount: 5 })]
    await scheduleNetworkRunResumes(input)
    await vi.advanceTimersByTimeAsync(600_000)
    expect(state.resumes).toHaveLength(2)
    expect(state.aligns).toHaveLength(1)
    expect(state.aligns[0]).toMatchObject({ runId: 'r2', retryAt: undefined })
  })

  it('重排前运行已漂移出暂停态（失败期间被另一进程中止/收口）：不重排不写盘', async () => {
    // 恢复失败到重排复核之间隔着真实异步（读盘/对齐），运行可能已被另一进程收口——
    // 重排必须复核持久化事实，漂移即让位，否则旧暂停的定时器复活已结束的运行
    state.runs = [paused()]
    state.resumeError = new Error('起跑锁被短暂持有（测试）')
    state.runAfterFailure = [{ ...paused(), status: 'aborted', pauseReason: undefined, retryAt: undefined } as PipelineRun]
    await scheduleNetworkRunResumes(input)
    await vi.advanceTimersByTimeAsync(600_000)
    expect(state.resumes).toHaveLength(1)
    expect(state.aligns).toHaveLength(0)
  })

  it('重排路径自身读盘失败：只留痕不抛出，不写对齐', async () => {
    // 读盘故障跨「到点复核 → 失败 → 重排复核」两段持续：重排的读盘同样失败，
    // catch 只留痕（重排是恢复纵深，自身故障不得掀翻进程）
    state.runs = [paused()]
    state.readRunError = new Error('记录不可读（测试）')
    await scheduleNetworkRunResumes(input)
    await vi.advanceTimersByTimeAsync(600_000)
    expect(state.resumes).toHaveLength(0)
    expect(state.aligns).toHaveLength(0)
  })
})
